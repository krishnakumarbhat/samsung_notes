"""Weak questions are repaired or set aside reversibly, and never served."""
from __future__ import annotations

import json
import sqlite3

import pytest

from engine import flow_scheduler, games, interleaving, quality, quiz_factory, sync_bridge
from src import learning, memory
from tests.bank_fixtures import add_question, make_db

OPTIONS = ["first", "second", "third", "fourth"]


def rows(path) -> list[tuple]:
    """Everything the clean-up may touch, for exact before/after comparison."""
    with sqlite3.connect(path) as connection:
        return connection.execute("SELECT id,question_md,options_json,explanation_md,status,postponed_until "
                                  "FROM quiz_bank ORDER BY id").fetchall()


@pytest.mark.parametrize("broken, fixed", [
    ("$1000\text{ kg}$", r"$1000\text{ kg}$"),
    ("$7 \times 10$", r"$7 \times 10$"),
    ("Basic $ ightarrow$ PhD", r"Basic $\rightarrow$ PhD"),
    ("$ rac{a}{b}$ and $ egin{matrix}$", r"$\frac{a}{b}$ and $\begin{matrix}$"),
    (r"$a \to b$, a tab	here", r"$a \to b$, a tab	here"),
])
def test_lost_latex_backslashes_come_back(broken, fixed) -> None:
    assert quality.repair_math(broken) == fixed


@pytest.mark.parametrize("before, after", [
    ("Using the formula from the notes, find $x$.", "Using the formula, find $x$."),
    ("What does SGD risk, based on the notes?", "What does SGD risk?"),
    ("What is the Vocoder mentioned in the notes?", "What is the Vocoder?"),
])
def test_note_wording_is_removed(before, after) -> None:
    assert quality.stand_alone(before) == after


def test_option_letters_become_option_text() -> None:
    assert quality.name_options("Option B is false; choice (D) is true.", OPTIONS) == \
        "“second” is false; “fourth” is true."


@pytest.mark.parametrize("question, reason", [
    ("Let $Y$ be the publication year of the book ($1999$). Compute $Y-1$.", "book"),
    ("Which claim does the excerpt support?", "not shown"),
    ("Which text file stores the hosts table?", None),
    ("According to the excerpt, which claim is right?", "not shown"),
    ("What is the default virtual memory page size?", None),
])
def test_only_unanswerable_or_trivia_questions_are_flagged(question, reason) -> None:
    found = quality.problems(question, OPTIONS, "Because.")
    assert (reason in found[0]) if reason else not found


def test_audit_sets_cards_aside_everywhere_and_restore_is_exact(tmp_path) -> None:
    path = make_db(tmp_path)
    good = add_question(path, concept="Rank", text="What is rank from the notes?", cognitive="ADVERSARIAL_TRAP",
                        scratchpad=0, folder="maths", explanation="Option A fits, as rank counts pivots.")
    bad = add_question(path, concept="Book", text="What is the ISBN of this title?", cognitive="ADVERSARIAL_TRAP",
                       scratchpad=0, folder="maths", explanation="Printed on the back of the cover.")
    before = rows(path)
    quality.audit(path)
    assert rows(path) == before, "a dry run must not write"
    report = quality.audit(path, apply=True)
    assert list(report["retired"]) == [bad]
    assert rows(path)[0][1] == "What is rank?"
    assert [item["id"] for item in flow_scheduler.candidates(path=path)] == [good]
    assert [item["id"] for item in sync_bridge.offline_deck(path=path)["questions"]] == [good]
    assert bad in sync_bridge.state(path=path)["postponed_ids"], "phones must drop their saved copy"
    assert flow_scheduler.stats(path)["bank_total"] == 1
    assert flow_scheduler.catalog(path)["count"] == 1
    assert [row["id"] for row in games.trap_hunt(path=path)["questions"]] == [good]
    assert interleaving.register_weakness("s", good, path=path).get("question") is None
    assert not quality.audit(path, apply=True)["retired"], "a second run finds nothing new"
    quality.restore(path)
    assert rows(path) == before


def test_quiz_fallback_moves_the_right_answer_around(tmp_path, monkeypatch) -> None:
    path = make_db(tmp_path)
    for number in range(40):
        add_question(path, concept=f"C{number}", text=f"Question {number} about ranks?", correct=0,
                     options=["right", "b", "c", "d"], explanation="Because it is.")
    monkeypatch.setattr(memory, "DB", path)
    picked = learning.bank_questions([], 40, [])
    assert len(picked) == 40
    assert all(item["options"][item["correct_index"]] == "right" for item in picked)
    assert len({item["correct_index"] for item in picked}) == 4


def factory_item(**changes) -> dict:
    """One valid cited question."""
    return {"cognitive_type": "INTUITION", "difficulty_tier": 2,
            "question_md": "Why does the matrix rank equal the number of pivots?",
            "options": ["Pivots mark independent columns", "Pivots mark zero columns",
                        "Pivots count the free variables", "Pivots repeat dependent rows"],
            "correct_index": 0, "explanation_md": "Each pivot marks an independent column, so rank counts them.",
            "excerpt_index": 1, "evidence_quote": "pivots mark the independent columns of a matrix", **changes}


@pytest.mark.parametrize("changes, message", [
    ({}, None),
    ({"explanation_md": "Each pivot marks an independent column, so option A is right."}, "position"),
    ({"question_md": "According to the text, why does rank equal the number of pivots?"}, "not shown"),
    ({"options": ["Pivots mark independent columns, and because every other column is a combination of them",
                  "Zero columns", "Free variables", "Dependent rows"]}, "longer"),
    ({"options": ["Pivots mark independent columns", "Pivots mark zero columns", "All of the above",
                  "Pivots repeat rows"]}, "above"),
])
def test_new_questions_must_pass_the_same_checks(changes, message) -> None:
    target = quiz_factory.Target("Rank", "maths", "a.pdf")
    excerpts = [quiz_factory.Excerpt("a.pdf", 2, "Note: pivots mark the independent columns of a matrix.")]
    payload = json.loads(json.dumps({"questions": [factory_item(**changes)]}))
    if message is None:
        assert quiz_factory.validate_questions(payload, target, ["INTUITION"], excerpts)
        return
    with pytest.raises(quiz_factory.QuizSchemaError, match=message):
        quiz_factory.validate_questions(payload, target, ["INTUITION"], excerpts)
