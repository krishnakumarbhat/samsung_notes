"""Mobile sync bridge: bundle a deck out, accept review logs back.

The payload is deliberately self-contained: a phone that downloaded a deck can
grade offline, show the explanation, and upload the log later.  Nothing in the
deck needs a second request, and every upload is idempotent through the
``client_id`` the device generates per review.
"""
from __future__ import annotations

import hashlib
import json
import time
from datetime import datetime, timezone

from . import db, elo, flow_scheduler, fsrs_bridge, interleaving

MAX_DECK_BYTES = 2_000_000
MAX_BATCH_BYTES = 1_500_000
DEFAULT_DECK_LIMIT = 100
ERROR_CATEGORIES = {"ALGEBRAIC_SLIP", "CONCEPTUAL_GAP", "TRAP_OVERLOOKED", "NONE", None}


def _question_payload(row) -> dict:
    try:
        options = json.loads(row["options_json"])
    except Exception:
        options = []
    return {
        "id": int(row["id"]),
        "concept_id": row["concept_id"],
        "topic_folder": row["topic_folder"],
        "source_pdf": row["source_pdf"],
        "page_num": int(row["page_num"]),
        "evidence_quote": row["evidence_quote"] if "evidence_quote" in row.keys() else None,
        "cognitive_type": row["cognitive_type"],
        "requires_scratchpad": int(row["requires_scratchpad"]),
        "difficulty_tier": int(row["difficulty_tier"]),
        "question_md": row["question_md"],
        "options": options,
        "correct_index": int(row["correct_index"]),
        "explanation_md": row["explanation_md"],
    }


def _deck_bytes(payload: dict) -> int:
    return len(json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode())


def _offline_snapshot(after_id: int, limit: int, moment: float, path: str | None) -> dict:
    """Return a read-only page for offline practice, independent of live leases."""
    connection = db.open_database(path)
    try:
        rows = connection.execute(
            """SELECT q.*, e.evidence_quote FROM quiz_bank q
               LEFT JOIN quiz_evidence e ON e.quiz_id=q.id
               WHERE q.id>? AND (q.status IN ('STAGED','SYNCED_TO_MOBILE')
                                 OR (q.status='POSTPONED' AND q.postponed_until<=?))
                 AND (q.postponed_until IS NULL OR q.postponed_until<=?)
               ORDER BY q.id LIMIT ?""", (after_id, moment, moment, limit + 1),
        ).fetchall()
        questions = [_question_payload(row) for row in rows[:limit]]
        while questions and _deck_bytes({"questions": questions}) >= MAX_BATCH_BYTES - 128:
            questions.pop()
        if rows and not questions:
            raise ValueError("An individual Bank card exceeds the offline storage limit")
        next_id = questions[-1]["id"] if len(rows) > len(questions) else None
        return {"questions": questions, "next_after_id": next_id}
    finally:
        connection.close()


def offline_deck(*, after_id: int = 0, limit: int = 100, path: str | None = None,
                device_id: str | None = None, now: float | None = None) -> dict:
    """Page through the whole currently eligible bank without marking reviews or cards.

    If ``device_id`` is provided, atomically reserve up to ``limit`` questions
    for that device under a bounded lease so concurrent devices receive disjoint
    sets.  The lease is returned as ``lease_until`` (epoch seconds) and attached
    to each question.  A device may hold at most ``DEVICE_OFFLINE_CAP`` leases in
    total across pages; at the cap its existing leases are reused (idempotent
    refresh) rather than allocating new ones.  Pagination via ``after_id`` always
    advances past examined rows, including rows leased to other devices, so a
    device cannot stall or reserve the whole pool by paging.
    """
    moment = time.time() if now is None else float(now)
    limit = max(1, min(int(limit), 200))
    if not device_id:
        return _offline_snapshot(after_id, limit, moment, path)
    cap = flow_scheduler.DEVICE_OFFLINE_CAP
    limit = min(limit, cap)
    connection = db.open_database(path)
    try:
        connection.execute("BEGIN IMMEDIATE")
        flow_scheduler._clean_expired_reservations(connection, moment)
        # Drop stale leases for questions no longer eligible (answered or
        # postponed into the future) so reservations never strand the pool.
        connection.execute(
            """DELETE FROM device_reservations
               WHERE lease_until>?
                 AND quiz_id NOT IN (
                     SELECT id FROM quiz_bank
                     WHERE status IN ('STAGED','SYNCED_TO_MOBILE')
                       AND (postponed_until IS NULL OR postponed_until<=?)
                 )""",
            (moment, moment),
        )
        # This device's live leases and the global cap (inside the same lock).
        own_leased = {int(r["quiz_id"]): float(r["lease_until"]) for r in connection.execute(
            "SELECT quiz_id, lease_until FROM device_reservations WHERE device_id=? AND lease_until>?",
            (device_id, moment)).fetchall()}
        new_allowance = max(0, cap - len(own_leased))
        # Rows leased to other devices (live) are skipped but the cursor still
        # advances past them so pagination never stalls.
        taken_others = {int(r["quiz_id"]) for r in connection.execute(
            "SELECT quiz_id FROM device_reservations WHERE lease_until>? AND device_id!=?",
            (moment, device_id)).fetchall()}
        # Over-fetch so skipped leased-to-others rows don't shrink the page.
        fetch_limit = limit + 250
        rows = connection.execute("""
            SELECT q.*, e.evidence_quote FROM quiz_bank q LEFT JOIN quiz_evidence e ON e.quiz_id=q.id
            WHERE q.id>? AND (q.status IN ('STAGED','SYNCED_TO_MOBILE')
                              OR (q.status='POSTPONED' AND q.postponed_until<=?))
              AND (q.postponed_until IS NULL OR q.postponed_until<=?)
            ORDER BY q.id LIMIT ?
        """, (after_id, moment, moment, fetch_limit)).fetchall()
        # Stale-lease sweep for rows outside this window already done above via
        # the NOT-IN eligible delete; no further cleanup needed here.
        filtered = [row for row in rows if int(row["id"]) not in taken_others]
        # Reuse this device's own leases first (idempotent refresh at cap), then
        # allocate new unleased rows only within the remaining allowance.
        own_in_window = [row for row in filtered if int(row["id"]) in own_leased]
        new_in_window = [row for row in filtered if int(row["id"]) not in own_leased]
        chosen = own_in_window[:limit]
        remaining = limit - len(chosen)
        if remaining > 0 and new_allowance > 0:
            chosen += new_in_window[:min(remaining, new_allowance)]
        questions = [_question_payload(row) for row in chosen]
        while questions and _deck_bytes({"questions": questions}) >= MAX_BATCH_BYTES - 128:
            questions.pop()
        if chosen and not questions:
            raise ValueError("An individual Bank card exceeds the offline storage limit")
        new_ids = [int(q["id"]) for q in questions if int(q["id"]) not in own_leased]
        if new_ids:
            expiry = moment + float(flow_scheduler.DEVICE_LEASE_SECONDS)
            for qid in new_ids:
                connection.execute(
                    """INSERT INTO device_reservations(quiz_id, device_id, mode, scope_key, reserved_at, lease_until)
                       VALUES(?,?,?,?,?,?)
                       ON CONFLICT(quiz_id) DO UPDATE SET
                         device_id=excluded.device_id, mode=excluded.mode,
                         scope_key=excluded.scope_key, reserved_at=excluded.reserved_at,
                         lease_until=excluded.lease_until""",
                    (qid, str(device_id), "all", "", moment, expiry),
                )
                own_leased[qid] = expiry
        connection.commit()
        # Cursor always advances past the last examined row when more may exist.
        next_after = None
        if rows and len(rows) == fetch_limit:
            next_after = int(rows[-1]["id"])
        for q in questions:
            q["lease_until"] = own_leased[int(q["id"])]
        return {"questions": questions, "next_after_id": next_after,
                "at_cap": len(own_leased) >= cap,
                "lease_until": min((q["lease_until"] for q in questions), default=None)}
    except Exception:
        connection.rollback()
        raise
    finally:
        connection.close()


def pull_deck(limit: int = DEFAULT_DECK_LIMIT, mode: str = "all", *,
              path: str | None = None, mark: bool = True,
              include_synced: bool = False, max_bytes: int = MAX_DECK_BYTES) -> dict:
    """Bundle up to ``limit`` staged questions, staying under the size ceiling.

    ``include_synced`` rebuilds a deck a device has already received (for
    example after clearing its browser storage) without touching the status of
    answered questions.
    """
    if mode not in ("all", "travel"):
        raise ValueError("mode must be 'all' or 'travel'")
    limit = max(1, min(int(limit), 500))
    postponed = flow_scheduler.apply_travel_postponement(path) if mode == "travel" else 0
    connection = db.open_database(path)
    try:
        statuses = "('STAGED','SYNCED_TO_MOBILE')" if include_synced else "('STAGED')"
        clause = f"status IN {statuses} AND (postponed_until IS NULL OR postponed_until<=?)"
        params: list[object] = [time.time()]
        if mode == "travel":
            clause += " AND requires_scratchpad=0"
        rows = connection.execute(
            f"""SELECT quiz_bank.*, e.evidence_quote FROM quiz_bank
                LEFT JOIN quiz_evidence e ON e.quiz_id=quiz_bank.id WHERE {clause}
                ORDER BY difficulty_tier ASC, id ASC LIMIT ?""",
            [*params, limit],
        ).fetchall()
        questions = [_question_payload(row) for row in rows]
        payload = {
            "deck_id": "",
            "generated_at": datetime.now(timezone.utc).isoformat(),
            "mode": mode,
            "count": len(questions),
            "questions": questions,
        }
        # Keep the whole deck under the transport ceiling; a question is atomic.
        while questions and _deck_bytes(payload) > max_bytes:
            questions.pop()
            payload["questions"] = questions
            payload["count"] = len(questions)
        digest = hashlib.sha256(
            json.dumps([question["id"] for question in questions]).encode()
            + payload["generated_at"].encode()).hexdigest()[:16]
        payload["deck_id"] = digest
        if mark and questions:
            connection.executemany(
                "UPDATE quiz_bank SET status='SYNCED_TO_MOBILE' WHERE id=?",
                [(question["id"],) for question in questions],
            )
            connection.commit()
        payload["bytes"] = _deck_bytes(payload)
        payload["postponed"] = postponed
        return payload
    finally:
        connection.close()


def pull_batch(count: int = 100, mode: str = "all", *, path: str | None = None,
               mark: bool = True) -> dict:
    """LAN-friendly batch: at most 1.5 MB, sized for one phone request."""
    return pull_deck(limit=count, mode=mode, path=path, mark=mark,
                     max_bytes=MAX_BATCH_BYTES)


def _validate_review(item: dict) -> dict:
    if not isinstance(item, dict):
        raise ValueError("review must be an object")
    quiz_id = int(item.get("quiz_id", 0))
    if quiz_id <= 0:
        raise ValueError("quiz_id is required")
    selection = item.get("user_selection")
    if selection is not None and (not isinstance(selection, int) or not 0 <= selection <= 3):
        raise ValueError("user_selection must be 0-3")
    rating = item.get("flow_rating")
    if not isinstance(rating, int) or not 1 <= rating <= 5:
        raise ValueError("flow_rating must be 1-5")
    spent = item.get("time_spent_seconds", 0)
    if not isinstance(spent, int) or spent < 0 or spent > 86400:
        raise ValueError("time_spent_seconds must be 0-86400")
    context = str(item.get("context_mode", "DESK_STANDARD"))
    if context not in ("DESK_STANDARD", "COMMUTE_TRAVEL"):
        raise ValueError("context_mode must be DESK_STANDARD or COMMUTE_TRAVEL")
    category = item.get("error_category")
    if category not in ERROR_CATEGORIES:
        raise ValueError("error_category is not recognised")
    client_id = item.get("client_id")
    if client_id is not None and (not isinstance(client_id, str) or len(client_id) > 120):
        raise ValueError("client_id must be a short string")
    reviewed_at = item.get("reviewed_at") or datetime.now(timezone.utc).isoformat()
    try:
        moment = datetime.fromisoformat(str(reviewed_at).replace("Z", "+00:00"))
    except ValueError:
        raise ValueError("reviewed_at must be ISO-8601") from None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return {
        "quiz_id": quiz_id,
        "user_selection": selection,
        "time_spent_seconds": int(spent),
        "flow_rating": int(rating),
        "fsrs_grade": fsrs_bridge.grade_for_flow(rating),
        "context_mode": context,
        "error_category": category,
        "client_id": client_id,
        "reviewed_at": moment,
    }


def push_reviews(reviews: list[dict], *, path: str | None = None,
                 session_id: str = "default") -> dict:
    """Persist device reviews, update FSRS cards, and advance the flow state."""
    accepted = duplicates = 0
    errors: list[str] = []
    fsrs: list[dict] = []
    results: list[dict] = []
    rating: dict | None = None
    momentum: dict | None = None
    connection = db.open_database(path)
    try:
        for index, raw in enumerate(reviews):
            try:
                review = _validate_review(raw)
            except (ValueError, TypeError) as error:
                errors.append(f"review {index}: {error}")
                results.append({"client_id": raw.get("client_id") if isinstance(raw, dict) else None,
                                "status": "rejected"})
                continue
            question = connection.execute(
                """SELECT id,concept_id,topic_folder,correct_index,status,difficulty_tier,
                          cognitive_type,requires_scratchpad
                   FROM quiz_bank WHERE id=?""", (review["quiz_id"],)).fetchone()
            if not question:
                errors.append(f"review {index}: unknown quiz_id {review['quiz_id']}")
                results.append({"client_id": review["client_id"], "status": "rejected"})
                continue
            correct = int(review["user_selection"] == int(question["correct_index"])) \
                if review["user_selection"] is not None else 0
            # The outcome, not only the feeling, decides the memory grade.
            review["fsrs_grade"] = fsrs_bridge.grade_for_review(
                review["flow_rating"], bool(correct))
            cursor = connection.execute(
                """INSERT OR IGNORE INTO flow_review_logs
                (quiz_id,user_selection,is_correct,time_spent_seconds,flow_rating,
                 fsrs_grade,context_mode,error_category,synced_from_client,
                 reviewed_at,client_id)
                VALUES(?,?,?,?,?,?,?,?,1,?,?)""",
                (review["quiz_id"], review["user_selection"], correct,
                 review["time_spent_seconds"], review["flow_rating"],
                 review["fsrs_grade"], review["context_mode"],
                 review["error_category"], review["reviewed_at"].isoformat(),
                 review["client_id"]),
            )
            if cursor.rowcount == 0:
                duplicates += 1
                results.append({"client_id": review["client_id"], "status": "duplicate"})
                continue
            connection.commit()
            try:
                result = fsrs_bridge.apply_review(
                    str(question["concept_id"]), review["fsrs_grade"],
                    folder=str(question["topic_folder"] or ""),
                    mistake_pattern=str(review["error_category"] or ""),
                    reviewed_at=review["reviewed_at"], path=path)
            except Exception as error:
                # Roll the log back so the device can retry the same client_id:
                # a stored review whose card never advanced would be lost work.
                connection.execute("DELETE FROM flow_review_logs WHERE id=?",
                                   (cursor.lastrowid,))
                connection.commit()
                errors.append(f"review {index}: fsrs update failed ({type(error).__name__})")
                results.append({"client_id": review["client_id"], "status": "retry"})
                continue
            fsrs.append(result)
            accepted += 1
            results.append({"client_id": review["client_id"], "status": "accepted"})
            try:
                rating = elo.record(
                    connection, quiz_id=review["quiz_id"],
                    topic_folder=str(question["topic_folder"] or ""),
                    difficulty_tier=int(question["difficulty_tier"]),
                    correct=bool(correct), when=review["reviewed_at"],
                    time_spent_seconds=review["time_spent_seconds"],
                    cognitive_type=str(question["cognitive_type"]),
                    requires_scratchpad=bool(question["requires_scratchpad"]))
                connection.commit()
            except Exception:
                # Ratings are derived data; never lose an accepted review for them.
                connection.rollback()
            try:
                interleaving.resolve_weakness(review["quiz_id"], bool(correct), path=path)
            except Exception:
                # Reinforcement bookkeeping must never lose an accepted review.
                pass
            connection.execute(
                "UPDATE quiz_bank SET status='ANSWERED' WHERE id=? AND status<>'ANSWERED'",
                (review["quiz_id"],))
            connection.commit()
            momentum = flow_scheduler.record_rating(
                session_id, review["flow_rating"],
                context_mode=review["context_mode"], path=path)
    finally:
        connection.close()
    return {
        "accepted": accepted,
        "duplicates": duplicates,
        "rejected": len(errors),
        "errors": errors[:5],
        "fsrs": fsrs[-5:],
        "session": momentum,
        "results": results,
        "elo": rating,
    }


def deck_for_download(limit: int = DEFAULT_DECK_LIMIT, mode: str = "all",
                      path: str | None = None) -> dict:
    """Build a complete deck without changing any status (manual file export)."""
    return pull_deck(limit, mode, path=path, mark=False, include_synced=True)


def state(*, path: str | None = None, since: float = 0.0) -> dict:
    """What a device needs to reconcile with the host.

    ``answered_ids`` lets a phone drop questions that were answered on another
    device; ``recycled_ids`` are answered questions that are due again and may
    be served; ``elo`` is the rating snapshot shown on the dashboard.
    """
    moment = time.time()
    connection = db.open_database(path)
    try:
        answered = [int(row["id"]) for row in connection.execute(
            "SELECT id FROM quiz_bank WHERE status='ANSWERED' ORDER BY id")]
        postponed = [int(row["id"]) for row in connection.execute(
            "SELECT id FROM quiz_bank WHERE status='POSTPONED' AND COALESCE(postponed_until,0)>?",
            (moment,))]
        reviews = int(connection.execute("SELECT COUNT(*) FROM flow_review_logs").fetchone()[0])
    finally:
        connection.close()
    due_again = [int(item["id"]) for item in flow_scheduler.candidates(
        path=path, now=moment, recycle=True) if item.get("recycled")]
    return {
        "server_time": datetime.fromtimestamp(moment, timezone.utc).isoformat(),
        "answered_ids": answered,
        "postponed_ids": postponed,
        "recycled_ids": due_again,
        "reviews_logged": reviews,
        "elo": elo.snapshot(path, moment),
    }
