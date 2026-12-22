"""The knowledge map follows real answers, and weak concepts are asked sooner."""
from __future__ import annotations

import importlib
import json
import time

import pytest
from fastapi.testclient import TestClient

from engine import db, flow_scheduler, graph
from tests.bank_fixtures import add_question, make_db


def answer(path, quiz_id: int, correct: bool, when: str = "2026-12-20T10:00:00+00:00") -> None:
    """Log one Bank review."""
    with db.open_database(path) as connection:
        connection.execute("""INSERT INTO flow_review_logs(quiz_id,user_selection,is_correct,time_spent_seconds,
            flow_rating,fsrs_grade,reviewed_at) VALUES(?,0,?,5,3,3,?)""", (quiz_id, int(correct), when))


@pytest.fixture
def bank(tmp_path):
    """Three notes; one exists twice because its folder was renamed."""
    path = make_db(tmp_path)
    uuid = "__c8860b15-10b6-5391-0000-019e6907a467"
    ids = [
        add_question(path, concept="Rank", folder="maths/03. Algebra", text="Pivots and eigenvalues of a matrix?"),
        add_question(path, concept="Rank" + uuid, folder="Eng_Research/Algebra", text="Matrix pivots and eigenvalues?"),
        add_question(path, concept="Spectra", folder="maths/Signals", text="Eigenvalues with pivots of a matrix?"),
        add_question(path, concept="Travel", folder="Life/Trips", text="Which mountain pass opens earliest?"),
    ]
    return path, ids


def test_copies_of_a_note_are_one_dot_and_related_notes_are_linked(bank) -> None:
    path, _ = bank
    result = graph.build(path)
    dots = {node["label"]: node for node in result["nodes"]}
    assert set(dots) == {"Rank", "Spectra", "Travel"}
    assert dots["Rank"]["hub"] == "Algebra" and len(dots["Rank"]["members"]) == 2
    pairs = {frozenset((link["a"], link["b"])) for link in result["links"]}
    assert frozenset((dots["Rank"]["id"], dots["Spectra"]["id"])) in pairs
    assert not any(dots["Travel"]["id"] in pair for pair in pairs)


def test_bank_and_test_answers_both_change_the_map(bank) -> None:
    path, ids = bank
    answer(path, ids[0], False)
    with db.open_database(path) as connection:
        connection.execute("""CREATE TABLE learning_events(id INTEGER PRIMARY KEY, session_id TEXT, ts REAL,
            topic TEXT, correct INTEGER, error_tag TEXT, data TEXT)""")
        for chosen, correct in ((1, 1), (None, 0)):
            data = {"selected": chosen, "source": {"source": "maths/03. Algebra/x.pdf"}}
            connection.execute("INSERT INTO learning_events(session_id,ts,topic,correct,data) VALUES('e',?,?,?,?)",
                               (time.time(), "Rank", correct, json.dumps(data)))
    dot = next(node for node in graph.build(path)["nodes"] if node["label"] == "Rank")
    assert dot["recent"] == [0, 1], "skipped test questions are not answers"


def test_weak_concepts_come_back_sooner(tmp_path) -> None:
    path = make_db(tmp_path)
    ids = {name: [add_question(path, concept=name, text=f"{name} question {n}?") for n in range(4)]
           for name in ("Solid", "Shaky")}
    for name, correct in (("Solid", True), ("Shaky", False)):
        answer(path, ids[name][0], correct)
    first = [flow_scheduler.candidates(path=path, seed=seed)[0]["concept_id"] for seed in range(120)]
    assert first.count("Shaky") > 1.6 * first.count("Solid")


def test_api_text_is_compressed_but_pdf_ranges_stay_exact(tmp_path, monkeypatch) -> None:
    main = importlib.import_module("00_main")
    vault = tmp_path / "vault"
    vault.mkdir()
    (vault / "note.md").write_text("abc " * 2000)
    monkeypatch.setattr(main, "VAULT", vault)
    client = TestClient(main.app, base_url="http://127.0.0.1", client=("127.0.0.1", 50000))
    script = client.get("/static/flow.js")
    assert script.headers["content-encoding"] == "gzip"
    part = client.get("/api/vault/note.md", headers={"Range": "bytes=0-1999"})
    assert part.status_code == 206 and "content-encoding" not in part.headers
    assert len(part.content) == 2000
