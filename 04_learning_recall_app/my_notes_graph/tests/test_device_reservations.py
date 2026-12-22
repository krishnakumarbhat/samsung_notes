"""Device-specific Bank reservation leases."""
from __future__ import annotations

import threading
import time
from pathlib import Path

from tests.bank_fixtures import make_db, add_card, bulk_questions, add_question

import engine.flow_scheduler as fs
import engine.sync_bridge as sb


def _bank(tmp_path, n=12):
    path = make_db(tmp_path)
    add_card(path)
    bulk_questions(path, n)
    return path


def test_queue_devices_do_not_share_cards(tmp_path):
    path = _bank(tmp_path)
    a = fs.build_queue(limit=5, device_id="phone-a", path=str(path))
    b = fs.build_queue(limit=5, device_id="phone-b", path=str(path))
    ids_a = {q["id"] for q in a["questions"]}
    ids_b = {q["id"] for q in b["questions"]}
    assert not (ids_a & ids_b)
    assert a["lease_until"] is not None and a["lease_until"] > time.time()
    assert b["lease_until"] is not None


def test_queue_idempotent_repeat(tmp_path):
    path = _bank(tmp_path)
    first = fs.build_queue(limit=4, device_id="phone-a", path=str(path))
    second = fs.build_queue(limit=4, device_id="phone-a", path=str(path))
    assert [q["id"] for q in first["questions"]] == [q["id"] for q in second["questions"]]


def test_expired_lease_is_reused(tmp_path):
    path = _bank(tmp_path, 6)
    first = fs.build_queue(limit=3, device_id="phone-a", path=str(path), now=1000.0)
    # expire leases
    import engine.db as db
    conn = db.open_database(str(path))
    conn.execute("UPDATE device_reservations SET lease_until=0")
    conn.commit()
    conn.close()
    second = fs.build_queue(limit=3, device_id="phone-b", path=str(path), now=2000.0)
    assert {q["id"] for q in second["questions"]} == {q["id"] for q in first["questions"]}


def test_filtered_scope_reservations(tmp_path):
    path = make_db(tmp_path)
    add_card(path)
    add_question(path, folder="Math", concept="A", text="q1")
    add_question(path, folder="Math", concept="B", text="q2")
    add_question(path, folder="Bio", concept="C", text="q3")
    a = fs.build_queue(limit=5, device_id="phone-a", folder="Math", path=str(path))
    b = fs.build_queue(limit=5, device_id="phone-b", folder="Math", path=str(path))
    assert all(q["topic_folder"] == "Math" for q in a["questions"] + b["questions"])
    ids = {q["id"] for q in a["questions"]} | {q["id"] for q in b["questions"]}
    assert len(ids) == len(a["questions"]) + len(b["questions"])


def test_device_queue_cap(tmp_path):
    path = _bank(tmp_path, 40)
    q = fs.build_queue(limit=100, device_id="phone-a", path=str(path))
    assert len(q["questions"]) <= fs.DEVICE_QUEUE_CAP


def test_offline_deck_cap_and_lease(tmp_path):
    path = _bank(tmp_path, 80)
    d = sb.offline_deck(limit=100, device_id="phone-a", path=str(path))
    assert len(d["questions"]) <= sb.DEVICE_OFFLINE_CAP if hasattr(sb, "DEVICE_OFFLINE_CAP") else len(d["questions"]) <= fs.DEVICE_OFFLINE_CAP
    assert d["lease_until"] is not None
    for card in d["questions"]:
        assert card["lease_until"] == d["lease_until"]


def test_offline_deck_devices_disjoint(tmp_path):
    path = _bank(tmp_path, 20)
    a = sb.offline_deck(limit=5, device_id="phone-a", path=str(path))
    b = sb.offline_deck(limit=5, device_id="phone-b", path=str(path))
    ids_a = {c["id"] for c in a["questions"]}
    ids_b = {c["id"] for c in b["questions"]}
    assert not (ids_a & ids_b)


def test_offline_snapshot_includes_leased_cards_without_claiming_them(tmp_path):
    path = _bank(tmp_path, 72)
    reserved = sb.offline_deck(limit=3, device_id="phone-a", path=str(path), now=1000)
    cursor, ids = 0, []
    while cursor is not None:
        page = sb.offline_deck(after_id=cursor, limit=17, path=str(path), now=1001)
        ids.extend(q["id"] for q in page["questions"])
        assert all("lease_until" not in q for q in page["questions"])
        cursor = page["next_after_id"]
    assert len(set(ids)) == len(ids) == 72
    reread = sb.offline_deck(limit=3, device_id="phone-a", path=str(path), now=1002)
    assert reread["questions"] == reserved["questions"]


def test_device_queue_excludes_recycled(tmp_path):
    path = _bank(tmp_path, 3)
    # mark all as answered
    import engine.db as db
    conn = db.open_database(str(path))
    conn.execute("UPDATE quiz_bank SET status='ANSWERED'")
    conn.commit()
    conn.close()
    q = fs.build_queue(limit=5, device_id="phone-a", recycle=True, path=str(path))
    assert all(not item.get("recycled") for item in q["questions"])


def test_concurrent_threads_no_overlap(tmp_path):
    path = _bank(tmp_path, 30)
    results = {}
    def worker(dev):
        results[dev] = fs.build_queue(limit=5, device_id=dev, path=str(path))
    ts = [threading.Thread(target=worker, args=(f"dev{i}",)) for i in range(4)]
    for t in ts: t.start()
    for t in ts: t.join()
    id_sets = [{q["id"] for q in r["questions"]} for r in results.values()]
    for i in range(len(id_sets)):
        for j in range(i + 1, len(id_sets)):
            assert not (id_sets[i] & id_sets[j])
