"""Flow-state scheduler: interleaving, travel filtering and difficulty adaptation.

The queue is built from the *bank*, not from the FSRS card list, so a question
can be served while its concept card keeps its own memory schedule.  Three
behaviours are enforced here:

* no two consecutive questions share a cognitive type;
* travel mode serves only desk-free questions and pushes paper calculations a
  day forward without recording a lapse;
* session momentum nudges the requested difficulty tier up or down.
"""
from __future__ import annotations

import json
import random
import time
import zlib
from datetime import datetime, timezone

from . import db, elo, fsrs_bridge, graph, interleaving, quality

ROTATION = ("INTUITION", "CALCULATION_STEP", "ADVERSARIAL_TRAP", "SYSTEM_APPLICATION")
FLOW_DELTA = {1: 1.5, 2: 0.5, 3: 0.0, 4: -0.5, 5: -1.5}
MOMENTUM_DECAY = 0.7
MOMENTUM_GAIN = 0.3
UP_THRESHOLD = 1.0
DOWN_THRESHOLD = -1.0
BASE_TIER = 3
TRAVEL_POSTPONE_HOURS = 24.0
# Randomised ranking (only when a seed is supplied; the unseeded order is the
# original deterministic one).  Weights are on a common 0..1 scale per term.
W_BOOSTED = 3.0
W_OVERDUE = 2.0
W_ELO_MATCH = 1.0
W_TIER = 0.5
W_RECYCLED = -0.75
W_WEAK = 1.5         # concepts recently answered wrong come back sooner
W_GIVEAWAY = 0.6     # cards whose right answer is obviously the longest come later
TEMPERATURE = 0.45
RECYCLE_REST_HOURS = 20.0
DEVICE_LEASE_SECONDS = 900
DEVICE_QUEUE_CAP = 25
DEVICE_OFFLINE_CAP = 50


def daily_seed(session_id: str = "default", path: str | None = None,
               now: float | None = None) -> int:
    """Seed that is stable while a batch is being answered and new afterwards.

    It mixes the UTC day, the session and the number of logged reviews, so a
    page refresh keeps the order, the next batch gets a new one, and no two
    days repeat a sequence.
    """
    moment = time.time() if now is None else float(now)
    day = datetime.fromtimestamp(moment, timezone.utc).strftime("%Y-%m-%d")
    connection = db.open_database(path)
    try:
        reviews = int(connection.execute("SELECT COUNT(*) FROM flow_review_logs").fetchone()[0])
    finally:
        connection.close()
    return zlib.crc32(f"{day}|{session_id}|{reviews}".encode())


def flow_delta(flow_rating: int) -> float:
    """Convert the five-point subjective rating into momentum change.

    Booleans and numeric strings are rejected instead of coerced: a rating is
    a deliberate UI choice, and a silent ``int("3")`` would hide a client bug.
    """
    if isinstance(flow_rating, bool) or not isinstance(flow_rating, int):
        raise ValueError("flow_rating must be an integer between 1 and 5")
    try:
        return FLOW_DELTA[flow_rating]
    except KeyError:
        raise ValueError("flow_rating must be an integer between 1 and 5") from None


def next_momentum(previous: float, flow_rating: int) -> float:
    """M(t+1) = 0.7·M(t) + 0.3·Δflow, the mission's DDA update rule."""
    return round(MOMENTUM_DECAY * float(previous) + MOMENTUM_GAIN * flow_delta(flow_rating), 4)


def tier_for_momentum(momentum: float, current: int = BASE_TIER) -> int:
    """Raise the target tier when the learner coasts, lower it when they drown."""
    if momentum > UP_THRESHOLD:
        return min(5, max(1, int(current) + 1))
    if momentum < DOWN_THRESHOLD:
        return max(1, min(5, int(current) - 1))
    return BASE_TIER if current not in range(1, 6) else int(current)


def _session(connection, session_id: str) -> dict:
    row = connection.execute(
        "SELECT session_id,momentum,target_tier,context_mode,answered FROM flow_state WHERE session_id=?",
        (session_id,),
    ).fetchone()
    if row:
        return dict(row)
    connection.execute(
        "INSERT INTO flow_state(session_id,momentum,target_tier,context_mode,answered) VALUES(?,0.0,3,'DESK_STANDARD',0)",
        (session_id,),
    )
    connection.commit()
    return {"session_id": session_id, "momentum": 0.0, "target_tier": BASE_TIER,
            "context_mode": "DESK_STANDARD", "answered": 0}


def record_rating(session_id: str = "default", flow_rating: int = 3,
                  *, context_mode: str | None = None, path: str | None = None) -> dict:
    """Update and persist session momentum after one answered question."""
    connection = db.open_database(path)
    try:
        state = _session(connection, session_id)
        momentum = next_momentum(state["momentum"], flow_rating)
        tier = tier_for_momentum(momentum, int(state["target_tier"]))
        connection.execute(
            """UPDATE flow_state SET momentum=?, target_tier=?, context_mode=?,
               answered=answered+1, updated_at=? WHERE session_id=?""",
            (momentum, tier,
             context_mode or state["context_mode"],
             datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
             session_id),
        )
        connection.commit()
        return {"session_id": session_id, "momentum": momentum, "target_tier": tier,
                "previous_tier": int(state["target_tier"]),
                "flow_rating": int(flow_rating),
                "answered": int(state["answered"]) + 1,
                "directive": ("raise difficulty" if tier > int(state["target_tier"])
                              else "lower difficulty" if tier < int(state["target_tier"])
                              else "hold difficulty")}
    finally:
        connection.close()


def session_state(session_id: str = "default", path: str | None = None) -> dict:
    """Read the persisted momentum/tier of a session."""
    connection = db.open_database(path)
    try:
        return _session(connection, session_id)
    finally:
        connection.close()


def revive_postponed(*, path: str | None = None, now: float | None = None) -> int:
    """Return questions whose postponement has expired to the servable pool."""
    moment = time.time() if now is None else float(now)
    connection = db.open_database(path)
    try:
        cursor = connection.execute(
            """UPDATE quiz_bank SET status='STAGED', postponed_until=NULL
               WHERE status='POSTPONED' AND COALESCE(postponed_until,0)<=?""",
            (moment,),
        )
        connection.commit()
        return int(cursor.rowcount)
    finally:
        connection.close()


def _due_of(connection, concept_id: str, now: float) -> float:
    row = connection.execute("SELECT due FROM fsrs_cards WHERE topic=?", (concept_id,)).fetchone()
    return float(row["due"]) if row else now


def candidates(*, mode: str = "all", session_id: str = "default",
               path: str | None = None, now: float | None = None,
               seed: int | None = None, recycle: bool = False,
               folder: str = "", concept_id: str = "", grounded_only: bool = False,
                device_id: str | None = None) -> list[dict]:
    """Return servable questions ordered by urgency and tier distance.

    With ``seed`` the order is a seeded sample instead of a fixed sort: each
    question gets a score (failed-twice boost, FSRS overdue, how close its
    predicted success is to the session's target, tier distance) plus Gumbel
    noise, which samples without replacement in proportion to
    ``exp(score / TEMPERATURE)``.  Urgent material still comes first on
    average, but two sessions never see the same sequence.

    With ``recycle`` an already answered question returns once its concept is
    due again and it has rested ``RECYCLE_REST_HOURS``; otherwise a small bank
    runs dry and due concepts have nothing to be tested with.
    """
    moment = time.time() if now is None else float(now)
    revive_postponed(path=path, now=moment)
    connection = db.open_database(path)
    try:
        pass
    except Exception:
        pass
    try:
        state = _session(connection, session_id)
        tier = int(state["target_tier"])
        clause = "q.status IN ('STAGED','SYNCED_TO_MOBILE') AND (q.postponed_until IS NULL OR q.postponed_until<=?)"
        params: list[object] = [moment]
        if device_id:
            clause += (" AND (NOT EXISTS (SELECT 1 FROM device_reservations dr "
                       "WHERE dr.quiz_id=q.id AND dr.lease_until>?) "
                       "OR EXISTS (SELECT 1 FROM device_reservations dr "
                       "WHERE dr.quiz_id=q.id AND dr.device_id=? AND dr.lease_until>?))")
            params.extend([moment, str(device_id), moment])
        else:
            clause += " AND NOT EXISTS (SELECT 1 FROM device_reservations dr WHERE dr.quiz_id=q.id AND dr.lease_until>? )"
            params.append(moment)
        if mode == "travel":
            clause += " AND q.requires_scratchpad=0"
        scope, scope_params = scope_filter(folder, concept_id)
        if grounded_only:
            scope += " AND e.quiz_id IS NOT NULL"
        rows = connection.execute(
            f"""SELECT q.*, e.evidence_quote, COALESCE(f.due, ?) AS concept_due
                FROM quiz_bank q LEFT JOIN fsrs_cards f ON f.topic=q.concept_id
                LEFT JOIN quiz_evidence e ON e.quiz_id=q.id
                WHERE {clause}{scope}""",
            [moment, *params, *scope_params],
        ).fetchall()
        items = [dict(row) for row in rows]
        if recycle:
            travel = " AND q.requires_scratchpad=0" if mode == "travel" else ""
            if device_id:
                travel += (" AND (NOT EXISTS (SELECT 1 FROM device_reservations dr WHERE dr.quiz_id=q.id AND dr.lease_until>?)"
                           " OR EXISTS (SELECT 1 FROM device_reservations dr WHERE dr.quiz_id=q.id AND dr.device_id=? AND dr.lease_until>?))")
            else:
                travel += " AND NOT EXISTS (SELECT 1 FROM device_reservations dr WHERE dr.quiz_id=q.id AND dr.lease_until>?)"
            rested = moment - RECYCLE_REST_HOURS * 3600.0
            recycle_params: list[object] = [moment]
            if device_id:
                recycle_params.extend([moment, str(device_id), moment])
            else:
                recycle_params.append(moment)
            recycle_params.extend(scope_params)
            recycle_params.append(rested)
            for row in connection.execute(
                    f"""SELECT q.*, e.evidence_quote, f.due AS concept_due
                        FROM quiz_bank q JOIN fsrs_cards f ON f.topic=q.concept_id
                        LEFT JOIN quiz_evidence e ON e.quiz_id=q.id
                        WHERE q.status='ANSWERED' AND f.due<=?{travel}{scope}
                          AND NOT EXISTS (
                              SELECT 1 FROM flow_review_logs r WHERE r.quiz_id=q.id
                              AND (julianday(r.reviewed_at)-2440587.5)*86400.0>?)""",
                    tuple(recycle_params)):
                item = dict(row)
                item["recycled"] = True
                items.append(item)
        for item in items:
            # The HTTP queue mirrors the deck payload: options are a list, not
            # a JSON string, so the browser never has to parse storage details.
            try:
                item["options"] = json.loads(item.pop("options_json", "[]") or "[]")
            except (TypeError, ValueError):
                item["options"] = []
        weak = graph.weak_concepts(connection)
        boosted = {str(row["concept_id"]) for row in connection.execute(
            """SELECT DISTINCT concept_id FROM session_weakness
               WHERE priority=1 AND resolved=1""")}
        if seed is None:
            items.sort(key=lambda item: (
                not item["evidence_quote"],
                str(item["concept_id"]) not in boosted,
                item["concept_due"] > moment,
                float(item["concept_due"]),
                abs(int(item["difficulty_tier"]) - tier),
                int(item["id"]),
            ))
            return items
        generator = random.Random(int(seed))
        learned = elo.question_ratings(connection)
        target = elo.success_target(tier)
        learners: dict[str, float] = {}
        items.sort(key=lambda item: int(item["id"]))  # fixed draw order per seed
        for item in items:
            domain = interleaving.domain_of(str(item.get("topic_folder", "")))
            if domain not in learners:
                learners[domain] = elo.rating_for_domain(connection, domain, moment)
            rating = learned.get(int(item["id"]), elo.tier_rating(int(item["difficulty_tier"])))
            chance = elo.expected(learners[domain], rating)
            item["elo"] = round(rating)
            item["predicted_success"] = round(chance, 3)
            item["_score"] = (
                2.0 * bool(item["evidence_quote"])
                + W_BOOSTED * (str(item["concept_id"]) in boosted)
                + W_OVERDUE * (float(item["concept_due"]) <= moment)
                + W_WEAK * weak.get(str(item["concept_id"]), 0.0)
                - W_GIVEAWAY * (len(item["options"]) == 4
                                and quality.giveaway(item["options"], int(item["correct_index"])))
                + W_ELO_MATCH * elo.match_score(chance, target)
                + W_TIER * (1.0 - abs(int(item["difficulty_tier"]) - tier) / 4.0)
                + W_RECYCLED * bool(item.get("recycled"))
                + TEMPERATURE * elo.gumbel(generator.random())
            )
        items.sort(key=lambda item: (-item["_score"], int(item["id"])))
        for item in items:
            del item["_score"]
        return items
    finally:
        connection.close()


def interleave(items: list[dict], limit: int) -> list[dict]:
    """Order questions so no two consecutive items share a cognitive type.

    Within a type the caller's urgency order is preserved while the type order
    follows the INTUITION -> CALCULATION -> TRAP -> SYSTEM rotation, resuming
    just after the previous type and skipping types with nothing left.  A type
    that is the only one remaining is eventually served rather than starved.
    """
    buckets: dict[str, list[dict]] = {name: [] for name in ROTATION}
    for item in items:
        buckets.setdefault(str(item["cognitive_type"]), []).append(item)
    queue: list[dict] = []
    position = 0
    last = ""
    while len(queue) < limit and any(buckets.values()):
        choice = ""
        for step in range(len(ROTATION)):
            name = ROTATION[(position + step) % len(ROTATION)]
            if name != last and buckets.get(name):
                choice = name
                position = (position + step + 1) % len(ROTATION)
                break
        if not choice:
            # Only the previous type is left: take one to avoid starving it.
            choice = next(name for name in ROTATION if buckets.get(name))
            position = (ROTATION.index(choice) + 1) % len(ROTATION)
        queue.append(buckets[choice].pop(0))
        last = choice
    return queue


def apply_travel_postponement(path: str | None = None, *, hours: float = TRAVEL_POSTPONE_HOURS,
                              now: datetime | None = None) -> int:
    """Postpone every due paper-calculation question by ``hours``.

    No FSRS lapse is recorded: a card keeps its stability and difficulty. Its due
    time moves (once) only if the concept has no desk-free question to serve.
    Returns the number of questions postponed.
    """
    moment = now or datetime.now(timezone.utc)
    stamp = moment.timestamp()
    connection = db.open_database(path)
    try:
        rows = connection.execute(
            """SELECT id,concept_id FROM quiz_bank
               WHERE requires_scratchpad=1
                 AND status IN ('STAGED','SYNCED_TO_MOBILE')
                 AND (postponed_until IS NULL OR postponed_until<=?)""",
            (stamp,),
        ).fetchall()
        for row in rows:
            connection.execute(
                "UPDATE quiz_bank SET status='POSTPONED', postponed_until=? WHERE id=?",
                (stamp + hours * 3600.0, row["id"]),
            )
        connection.commit()
        # The concept's card moves only when travel mode has nothing left to ask
        # about it, and only once however many paper questions it has (it used
        # to move 24 h per question).
        concepts = []
        for concept in dict.fromkeys(str(row["concept_id"]) for row in rows):
            desk_free = connection.execute(
                """SELECT 1 FROM quiz_bank WHERE concept_id=? AND requires_scratchpad=0
                   AND status IN ('STAGED','SYNCED_TO_MOBILE','ANSWERED')
                   AND (postponed_until IS NULL OR postponed_until<=?) LIMIT 1""",
                (concept, stamp)).fetchone()
            if not desk_free:
                concepts.append(concept)
    finally:
        connection.close()
    for concept in concepts:
        fsrs_bridge.postpone(concept, hours, path=path, now=moment)
    return len(rows)


def postpone_quiz(quiz_id: int, *, hours: float = TRAVEL_POSTPONE_HOURS,
                  path: str | None = None, record_lapse: bool = False) -> dict:
    """Defer one question (and its concept card) to the next desk session."""
    moment = datetime.now(timezone.utc)
    connection = db.open_database(path)
    try:
        row = connection.execute(
            "SELECT id,concept_id,status FROM quiz_bank WHERE id=?", (int(quiz_id),)).fetchone()
        if not row:
            raise ValueError("unknown quiz id")
        connection.execute(
            "UPDATE quiz_bank SET status='POSTPONED', postponed_until=? WHERE id=?",
            (moment.timestamp() + hours * 3600.0, int(quiz_id)),
        )
        connection.commit()
        concept = str(row["concept_id"])
    finally:
        connection.close()
    card = fsrs_bridge.postpone(concept, hours, path=path, now=moment) if not record_lapse else None
    return {"quiz_id": int(quiz_id), "concept_id": concept, "postponed_hours": hours,
            "due": card["due"] if card else None}


def build_queue(*, limit: int = 25, mode: str = "all", session_id: str = "default",
                path: str | None = None, postpone_travel: bool = True,
                seed: int | None = None, recycle: bool = False,
                folder: str = "", concept_id: str = "", grounded_only: bool = False,
                device_id: str | None = None, now: float | None = None) -> dict:
    """Return the interleaved queue plus the session state that shaped it."""
    if mode not in ("all", "travel"):
        raise ValueError("mode must be 'all' or 'travel'")
    moment = time.time() if now is None else float(now)
    postponed = apply_travel_postponement(path) if mode == "travel" and postpone_travel else 0
    state = session_state(session_id, path)
    device_recycle = False if device_id else recycle
    items = candidates(mode=mode, session_id=session_id, path=path, now=moment,
                       seed=seed, recycle=device_recycle, folder=folder, concept_id=concept_id,
                       grounded_only=grounded_only, device_id=device_id)
    available_count = len(items)
    lease_until = None
    if device_id:
        limit = min(int(limit), DEVICE_QUEUE_CAP)
        chosen_items, lease_until = reserve_quiz_items(
            device_id=device_id, items=items, limit=max(1, int(limit)),
            mode=mode, scope_key=f"{folder}|{concept_id}|{grounded_only}",
            path=path, now=moment)
        items = chosen_items
    queue = interleaving.build_session(items, max(1, int(limit)))
    return {
        "mode": mode,
        "scope": {"folder": folder, "concept_id": concept_id},
        "seed": seed,
        "recycled": sum(1 for item in queue if item.get("recycled")),
        "session": state,
        "available": available_count,
        "postponed": postponed,
        "count": len(queue),
        "lease_until": lease_until,
        "domains": interleaving.domain_counts(queue),
        "questions": queue,
    }


def scope_filter(folder: str, concept_id: str) -> tuple[str, list[str]]:
    """Use a literal path segment prefix, not wildcards in folder names."""
    sql, values = "", []
    if folder:
        sql += " AND (q.topic_folder=? OR instr(q.topic_folder, ?)=1)"
        values.extend((folder, folder + "/"))
    if concept_id:
        sql += " AND q.concept_id=?"
        values.append(concept_id)
    return sql, values


def catalog(path: str | None = None) -> dict:
    """Describe local bank coverage, including cards already reviewed."""
    connection = db.open_database(path)
    try:
        rows = connection.execute("""
            SELECT topic_folder,concept_id,COUNT(*) AS count,
                   SUM(requires_scratchpad=0) AS travel_count,
                   COUNT(e.quiz_id) AS grounded_count,
                   SUM(requires_scratchpad=0 AND e.quiz_id IS NOT NULL) AS grounded_travel_count
            FROM quiz_bank q LEFT JOIN quiz_evidence e ON e.quiz_id=q.id
            WHERE """ + quality.SHOWN + """
            GROUP BY topic_folder,concept_id
            ORDER BY topic_folder COLLATE NOCASE, concept_id COLLATE NOCASE
        """).fetchall()
    finally:
        connection.close()
    groups: dict[str, dict] = {}
    counts = ("count", "travel_count", "grounded_count", "grounded_travel_count")
    for row in rows:
        folder = row["topic_folder"]
        group = groups.setdefault(folder, {"folder": folder, "concepts": [], **dict.fromkeys(counts, 0)})
        group["concepts"].append({key: row[key] for key in ("concept_id", *counts)})
        for key in counts:
            group[key] += row[key]
    return {"folders": list(groups.values()),
            **{key: sum(group[key] for group in groups.values()) for key in counts}}


def stats(path: str | None = None) -> dict:
    """Question-bank and review counts for the sync modal."""
    connection = db.open_database(path)
    try:
        by_status = {row["status"]: row["n"] for row in connection.execute(
            f"SELECT status, COUNT(*) AS n FROM quiz_bank WHERE {quality.SHOWN} GROUP BY status")}
        by_type = {row["cognitive_type"]: row["n"] for row in connection.execute(
            f"SELECT cognitive_type, COUNT(*) AS n FROM quiz_bank WHERE {quality.SHOWN} GROUP BY cognitive_type")}
        reviews = int(connection.execute("SELECT COUNT(*) FROM flow_review_logs").fetchone()[0])
        today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        reviewed_today = int(connection.execute(
            "SELECT COUNT(*) FROM flow_review_logs WHERE substr(reviewed_at,1,10)=?",
            (today,)).fetchone()[0])
        travel_free = int(connection.execute(
            "SELECT COUNT(*) FROM quiz_bank WHERE requires_scratchpad=0 AND status IN ('STAGED','SYNCED_TO_MOBILE')"
        ).fetchone()[0])
        return {
            "bank_total": sum(by_status.values()),
            "available": by_status.get("STAGED", 0),
            "synced_to_device": by_status.get("SYNCED_TO_MOBILE", 0),
            "completed": by_status.get("ANSWERED", 0),
            "postponed": by_status.get("POSTPONED", 0),
            "reviews_logged": reviews,
            "reviews_today": reviewed_today,
            "travel_ready": travel_free,
            "leeches": int(connection.execute("SELECT COUNT(*) FROM concept_leech").fetchone()[0]),
            "leeches_needing_simpler_card": int(connection.execute(
                "SELECT COUNT(*) FROM concept_leech WHERE needs_simplified=1").fetchone()[0]),
            "by_type": by_type,
        }
    finally:
        connection.close()


def _clean_expired_reservations(connection, now: float) -> None:
    connection.execute("DELETE FROM device_reservations WHERE lease_until<=?", (float(now),))


def reserve_quiz_items(*, device_id: str, items: list[dict], limit: int,
                      mode: str = "all", scope_key: str = "",
                      path: str | None = None, now: float | None = None,
                      lease_seconds: int = DEVICE_LEASE_SECONDS) -> tuple[list[dict], float]:
    """Atomically reserve up to ``limit`` quiz rows for one device.

    Returns the reserved subset of ``items`` and the lease expiry (epoch
    seconds).  The same device's live leases are renewed and returned first, so
    a repeated request is idempotent; rows leased to another device are skipped
    until their lease expires.
    """
    moment = time.time() if now is None else float(now)
    expiry = moment + float(lease_seconds)
    connection = db.open_database(path)
    try:
        connection.execute("BEGIN IMMEDIATE")
        _clean_expired_reservations(connection, moment)
        # map item id -> item (the eligible, unanswered candidate set)
        by_id = {int(item["id"]): item for item in items}
        eligible_ids = set(by_id.keys())
        # Drop stale leases: questions no longer eligible (answered, postponed,
        # or filtered out by scope) release their reservation so the pool is not
        # stranded.  Scoped to this device's own leases plus any lease on an
        # ineligible row held by anyone.
        stale = [r["quiz_id"] for r in connection.execute(
            """SELECT dr.quiz_id FROM device_reservations dr
               LEFT JOIN quiz_bank q ON q.id=dr.quiz_id
               WHERE dr.lease_until>?
                 AND (q.id IS NULL OR q.status NOT IN ('STAGED','SYNCED_TO_MOBILE')
                      OR COALESCE(q.postponed_until,0)>?)""",
            (moment, moment)).fetchall()]
        for qid in stale:
            connection.execute("DELETE FROM device_reservations WHERE quiz_id=?", (int(qid),))
        # rows currently leased to this device and still eligible
        own = {int(r["quiz_id"]) for r in connection.execute(
            "SELECT quiz_id FROM device_reservations WHERE device_id=? AND lease_until>?",
            (str(device_id), moment)).fetchall()}
        own_eligible = sorted(own & eligible_ids)
        # rows leased to anyone else that are still live
        taken = {int(r["quiz_id"]) for r in connection.execute(
            "SELECT quiz_id FROM device_reservations WHERE lease_until>?",
            (moment,)).fetchall()}
        chosen_ids: list[int] = []
        # 1. Reuse this device's own live leases first (idempotent repeat), even
        #    when the device is at its global cap.
        for qid in own_eligible:
            if len(chosen_ids) >= limit:
                break
            chosen_ids.append(qid)
        # 2. Allocate new unleased rows only while under the cap.
        if len(chosen_ids) < limit:
            for item in items:
                qid = int(item["id"])
                if qid in chosen_ids or qid in taken:
                    continue
                chosen_ids.append(qid)
                if len(chosen_ids) >= limit:
                    break
        # upsert leases for everything we hand out
        for qid in chosen_ids:
            connection.execute(
                """INSERT INTO device_reservations(quiz_id, device_id, mode, scope_key, reserved_at, lease_until)
                   VALUES(?,?,?,?,?,?)
                   ON CONFLICT(quiz_id) DO UPDATE SET
                     device_id=excluded.device_id, mode=excluded.mode,
                     scope_key=excluded.scope_key, reserved_at=excluded.reserved_at,
                     lease_until=excluded.lease_until""",
                (qid, str(device_id), str(mode), str(scope_key), moment, expiry),
            )
        connection.commit()
        chosen_items = [by_id[qid] for qid in chosen_ids if qid in by_id]
        return chosen_items, expiry
    except Exception:
        connection.rollback()
        raise
    finally:
        connection.close()
