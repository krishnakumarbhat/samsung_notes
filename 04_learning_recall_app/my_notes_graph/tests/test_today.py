"""Today screen contract: newest edit wins, focus counts once, week totals add up."""
from __future__ import annotations

from datetime import date, timedelta

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from engine.routes import router
from tests.bank_fixtures import add_card, make_db

MONDAY = "2026-12-14"


@pytest.fixture()
def api(tmp_path, monkeypatch):
    """The real routes on a throwaway database."""
    path = make_db(tmp_path)
    monkeypatch.setenv("RECALL_DB_PATH", str(path))
    application = FastAPI()
    application.include_router(router)
    with TestClient(application) as client:
        yield client, path


def save(client, day, at, **entry):
    body = {"day": day, "entry": entry, "times": dict.fromkeys(entry, at)}
    response = client.post("/api/today", json=body)
    assert response.status_code == 200, response.text
    return response.json()["stored"]


def view(client, day=MONDAY):
    response = client.get("/api/today", params={"day": day})
    assert response.status_code == 200, response.text
    return response.json()


def test_an_older_edit_of_a_field_never_replaces_a_newer_one(api) -> None:
    client, _ = api
    assert save(client, MONDAY, 200, tasks=["write paper"]) == ["tasks"]
    assert save(client, MONDAY, 100, tasks=["old plan"]) == []
    assert view(client)["entry"]["tasks"] == ["write paper"]
    assert save(client, MONDAY, 300, tasks=["final"]) == ["tasks"]
    assert view(client)["entry"]["tasks"] == ["final"]


def test_a_later_tick_from_another_device_keeps_the_laptop_tasks(api) -> None:
    client, _ = api
    save(client, MONDAY, 200, tasks=["write paper"], energy=8)
    save(client, MONDAY, 900, puja=True)
    entry = view(client)["entry"]
    assert (entry["tasks"], entry["energy"], entry["puja"]) == (["write paper"], 8, True)


def test_a_wrong_phone_clock_cannot_lock_the_day(api) -> None:
    client, _ = api
    save(client, MONDAY, 9e12, note="clock far ahead")
    assert view(client)["times"]["note"] < 9e12


def test_focus_blocks_add_up_and_a_retry_counts_once(api) -> None:
    client, _ = api
    block = {"day": MONDAY, "minutes": 50, "client_id": "phone-1"}
    assert client.post("/api/today/focus", json=block).json()["stored"]
    assert not client.post("/api/today/focus", json=block).json()["stored"]
    client.post("/api/today/focus", json={**block, "minutes": 20, "client_id": "laptop-1"})
    assert view(client)["focus_minutes"] == 70


def test_week_covers_monday_to_sunday_only(api) -> None:
    client, _ = api
    start = date.fromisoformat(MONDAY)
    for offset in (-1, 0, 6, 7):
        day = (start + timedelta(days=offset)).isoformat()
        save(client, day, 100, puja=True, energy=6 if offset else 9, pickups=50)
        client.post("/api/today/focus", json={"day": day, "minutes": 30, "client_id": day})
    week = view(client, "2026-12-16")["week"]
    assert (week["start"], week["end"]) == (MONDAY, "2026-12-20")
    assert (week["puja"], week["deep_minutes"], week["energy"]) == (2, 60, 7.5)
    assert week["pickups"] == 50 and week["clarity"] is None and week["exercise"] == 0


def test_due_count_ignores_cards_that_are_not_due(api) -> None:
    client, path = api
    add_card(path, "Rank", due_in_hours=-2)
    add_card(path, "Eigenvalues", due_in_hours=48)
    assert view(client)["due"] == 1


@pytest.mark.parametrize("body", [
    {"day": "2026-13-40", "times": {}, "entry": {}},
    {"day": "2999-01-01", "times": {}, "entry": {}},
    {"day": MONDAY, "times": {}, "entry": {"energy": 11}},
    {"day": MONDAY, "times": {}, "entry": {"tasks": ["a", "b", "c", "d"]}},
])
def test_bad_days_and_values_are_refused(api, body) -> None:
    client, _ = api
    assert client.post("/api/today", json=body).status_code == 422
