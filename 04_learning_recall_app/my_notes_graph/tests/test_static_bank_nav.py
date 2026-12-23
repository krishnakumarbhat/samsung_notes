"""Static frontend contract for the scoped question-bank rail.

These checks use only the shipped assets, so they fail fast when a markup or
fetch contract drifts before a browser/Playwright run needs a live server.
"""
from __future__ import annotations

from pathlib import Path

STATIC = Path(__file__).resolve().parents[1] / "static"


def read(name: str) -> str:
    """Return one static asset as text."""
    return (STATIC / name).read_text(encoding="utf-8")


def test_bank_pane_ships_a_visible_scope_rail() -> None:
    html = read("index.html")
    for marker in ('id="bankside"', 'id="banknav"', 'id="banknavsearch"',
                   'id="bankscope"', 'id="bankgrounded"', 'class="banklegacynote"'):
        assert marker in html
    assert "bank.clearScope()" in html
    assert "bank.refreshCatalog()" in html


def test_queue_requests_carry_catalog_and_grounded_contract() -> None:
    flow = read("flow.js")
    assert "/api/quiz/catalog" in flow
    assert "&folder=" in flow and "&concept_id=" in flow
    assert "&grounded_only=true" in flow
    assert "function matchesScope" in flow
    assert "evidence_quote" in flow
    assert "questions = await cachedQueue(displayLimit)" in flow
    assert "refreshCatalog, clearScope, selectScope" in flow


def test_legacy_page_zero_is_never_linked_as_a_fragment() -> None:
    flow = read("flow.js")
    workstation = read("workstation.js")
    assert "Page not verified" in flow
    assert "Page not verified" in workstation
    assert "(page > 0 ? '#page=' + page : '')" in flow
    assert "verified ? '#page=' + num(page) : ''" in workstation


def test_offline_bank_pages_through_the_cursor_without_touching_reviews() -> None:
    flow = read("flow.js")
    html = read("index.html")
    assert "/api/quiz/offline_deck?after_id=" in flow
    assert "next_after_id" in flow
    assert "saveBankOffline" in html
    assert "saveBankOffline" in flow
    assert "idbWrite('deck', rows, false)" in flow
    assert "idbWrite('reviews'" not in flow.split("async function saveBankOffline")[1].split("async function downloadDeck")[0]


def test_shell_assets_are_versioned_for_atomic_service_worker_upgrade() -> None:
    html = read("index.html")
    worker = read("sw.js")
    for asset in ("workstation.css", "workstation.js", "flow.js", "games.js", "today.js"):
        assert f"/static/{asset}?v=16" in html
        assert f"/static/{asset}?v=16" in worker
    assert "recall-v16" in worker


def test_offline_bank_does_not_reference_an_undeclared_seen_set() -> None:
    flow = read("flow.js")
    assert "seen." not in flow
    assert "displayConcept" in flow
    assert "concept: concept.concept_id" in flow


def test_service_worker_leaves_bank_to_indexed_db_and_bumps_version() -> None:
    worker = read("sw.js")
    assert "recall-v16" in worker
    assert "catalog" not in worker.split("CACHEABLE_API")[1].split(";")[0]
    assert "quiz/(stats|queue" not in worker
    assert "offline_deck" not in worker.split("CACHEABLE_API")[1].split(";")[0]


def test_frontend_device_leases_and_auto_sync_contract() -> None:
    """Live queues use leases; offline reviews are retained until confirmation."""
    flow = read("flow.js")
    html = read("index.html")
    worker = read("sw.js")
    for marker in ("recall.device_id", "&device_id=", "lease_until",
                   "function usableItem", "function pruneQueue",
                   "async function autoSync(reloadQueue, download", "restoreSyncStatus",
                   "sendHeartbeat", "syncpresence"):
        assert marker in flow or marker in html
    assert 'id="syncstatus"' in html.split("</header>")[0]
    assert "status === 'accepted' || r.status === 'duplicate'" in flow
    assert "if (B.offline) return isLocalCopy(item);" in flow
    assert "quiz/(stats|queue" not in worker
    assert "offline_deck" not in worker.split("CACHEABLE_API")[1].split(";")[0]
