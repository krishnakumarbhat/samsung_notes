"""Find, repair and set aside weak multiple-choice cards.

Nothing is ever deleted.  Each text repair keeps the previous value in
``quiz_edits``.  A card that cannot be repaired is listed in ``quiz_retired``
and postponed to the year 2100, so every queue, deck and phone already skips
it.  ``restore`` puts everything back.
"""
from __future__ import annotations

import argparse
import json
import re
import time

from . import db

RETIRED_UNTIL = 4102444800.0  # 2100-01-01
SHOWN = f"COALESCE(postponed_until,0)<{RETIRED_UNTIL}"

SCHEMA = """
CREATE TABLE IF NOT EXISTS quiz_edits(
    id INTEGER PRIMARY KEY AUTOINCREMENT, quiz_id INTEGER NOT NULL, field TEXT NOT NULL,
    before TEXT NOT NULL, after TEXT NOT NULL, edited_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS quiz_retired(
    quiz_id INTEGER PRIMARY KEY, reason TEXT NOT NULL, previous_status TEXT NOT NULL,
    previous_postponed REAL, retired_at REAL NOT NULL);
"""

MATH = re.compile(r"\$\$.*?\$\$|\$[^$]*\$", re.S)
# JSON turned "\t", "\r", "\f", "\b" and "\n" of LaTeX commands into control characters.
LOST = [
    (re.compile(r"\t(?=(?:ext|imes|heta|au|o|op|frac|an|ilde|riangle)(?![a-z]))"), r"\\t"),
    (re.compile(r"[\r ]?(?<![A-Za-z\\])ightarrow"), r"\\rightarrow"),
    (re.compile(r"[\f ]?(?<![A-Za-z\\])rac\{"), r"\\frac{"),
    (re.compile(r"[\b ]?(?<![A-Za-z\\])(egin|oldsymbol)\{"), r"\\b\1{"),
    (re.compile(r"\n(?=(?:eq|abla)(?![a-z]))"), r"\\n"),
]
BROKEN = re.compile(r"(?<![A-Za-z\\])(?:ightarrow|rac\{|egin\{|imes\b|ext\{|heta\b)|\t")

NOTE_PHRASE = re.compile(
    r",?\s*\b(?:(?:based on|according to)|(?:as\s+)?(?:(?:described|shown|provided|presented|referenced|mentioned"
    r"|given|stated|seen|outlined)\s+)?(?:in|from))\s+(?:the|your)\s+(?:architectural\s+)?notes\b", re.I)
NOTE_OPENING = re.compile(r"^(?:according to|based on)\s+(?:the|your)\s+notes,?\s+(\w)", re.I)
NOTE_REFERENCE = re.compile(
    r"\b(?:according to|based on|referring to|aligning with|considering|from|in|by|does|of)\s+(?:the|this|your)\s+"
    r"(?:\w+\s+){0,2}(?:notes?|excerpts?|passage|source text|text)\b(?!\s+(?:string|file|editor|field|box|data|input))"
    r"|\bthe notes? (?:dictates?|says?|states?|mentions?)\b", re.I)
TRIVIA = re.compile(
    r"\b(?:publication year|publisher'?s address|isbn|copyright (?:notice|page)|published book|factual metadata"
    r"|table of contents|the book'?s|in part [ivx]+|according to the (?:guide|hand)?book|todo section)\b|\bbook \*", re.I)
LETTER = re.compile(r"\b(?:option|choice)\s+\(?([A-D])\)?(?![\w'])", re.I)
POSITION = re.compile(r"\b(?:options?|choices?)\s+\(?(?:[A-D]\b|[0-4]\b)", re.I)
ABSOLUTE = re.compile(r"\b(?:all|none) of the above\b", re.I)


def repair_math(text: str) -> str:
    """Put back the backslashes that JSON decoding swallowed inside formulas."""
    def fix(match: re.Match) -> str:
        part = match[0]
        for pattern, replacement in LOST:
            part = pattern.sub(replacement, part)
        return part
    return MATH.sub(fix, text)


def stand_alone(question: str) -> str:
    """Drop "from the notes" style wording that a learner cannot act on."""
    text = NOTE_OPENING.sub(lambda match: match[1].upper(), question)
    return re.sub(r" {2,}", " ", NOTE_PHRASE.sub("", text)).strip()


def name_options(explanation: str, options: list[str]) -> str:
    """Replace "Option B" by its text: options are shown in shuffled order."""
    def quote(match: re.Match) -> str:
        text = options["ABCD".index(match[1].upper())]
        if len(text) > 90:
            words = MATH.sub("…", text).split()[:8]
            text = " ".join(words) + " …"
        return f"“{text}”"
    return LETTER.sub(quote, explanation)


def giveaway(options: list[str], correct: int) -> bool:
    """True when the right answer stands out just by being much longer."""
    others = [len(option) for index, option in enumerate(options) if index != correct]
    return len(options[correct]) > max(40, 1.35 * max(others, default=0))


def problems(question: str, options: list[str], explanation: str, page: int = 0) -> list[str]:
    """Reasons a card should not be asked, after any repair has been tried."""
    found = []
    everything = "\n".join([question, *options, explanation])
    if BROKEN.search(" ".join(MATH.findall(everything))) or any(
            text.count("$") % 2 for text in (question, *options)):
        found.append("broken formula")
    if TRIVIA.search(question):
        found.append("asks about the book, not the subject")
    if not page and NOTE_REFERENCE.search(question):
        found.append("needs a note that is not shown")
    if ABSOLUTE.search(" ".join(options)):
        found.append("all/none of the above")
    if len({option.strip().lower() for option in options}) != len(options):
        found.append("two identical options")
    return found


def repair(row) -> dict[str, str]:
    """Changed fields of one bank row; empty when it is already fine."""
    options = [repair_math(str(option)) for option in json.loads(row["options_json"])]
    fixed = {
        "question_md": stand_alone(repair_math(row["question_md"])),
        "options_json": json.dumps(options, ensure_ascii=False),
        "explanation_md": name_options(repair_math(row["explanation_md"]), options),
    }
    if options == json.loads(row["options_json"]):
        del fixed["options_json"]
    return {field: value for field, value in fixed.items() if value != row[field]}


def audit(path: str | None = None, *, apply: bool = False) -> dict:
    """Repair what can be repaired and set the rest aside; dry run by default."""
    connection = db.open_database(path)
    try:
        connection.executescript(SCHEMA)
        done = {row[0] for row in connection.execute("SELECT quiz_id FROM quiz_retired")}
        repaired, retired, now = {}, {}, time.time()
        for row in connection.execute("SELECT * FROM quiz_bank").fetchall():
            if row["id"] in done:
                continue
            changes = repair(row)
            card = {**dict(row), **changes}
            reasons = problems(card["question_md"], json.loads(card["options_json"]),
                               card["explanation_md"], int(card["page_num"] or 0))
            if changes:
                repaired[row["id"]] = changes
            if reasons:
                retired[row["id"]] = reasons
            if not apply:
                continue
            for field, value in changes.items():
                connection.execute(
                    "INSERT INTO quiz_edits(quiz_id,field,before,after,edited_at) VALUES(?,?,?,?,?)",
                    (row["id"], field, row[field], value, now))
                connection.execute(f"UPDATE quiz_bank SET {field}=? WHERE id=?", (value, row["id"]))
            if reasons:
                connection.execute("INSERT INTO quiz_retired VALUES(?,?,?,?,?)", (
                    row["id"], "; ".join(reasons), row["status"], row["postponed_until"], now))
                connection.execute(
                    "UPDATE quiz_bank SET status='POSTPONED', postponed_until=? WHERE id=?",
                    (RETIRED_UNTIL, row["id"]))
        connection.commit()
        return {"repaired": repaired, "retired": retired}
    finally:
        connection.close()


def restore(path: str | None = None) -> int:
    """Undo every repair and bring every set-aside card back."""
    connection = db.open_database(path)
    try:
        connection.executescript(SCHEMA)
        edits = connection.execute("SELECT * FROM quiz_edits ORDER BY id DESC").fetchall()
        for edit in edits:
            connection.execute(f"UPDATE quiz_bank SET {edit['field']}=? WHERE id=?",
                               (edit["before"], edit["quiz_id"]))
        cards = connection.execute("SELECT * FROM quiz_retired").fetchall()
        for card in cards:
            connection.execute("UPDATE quiz_bank SET status=?, postponed_until=? WHERE id=?",
                               (card["previous_status"], card["previous_postponed"], card["quiz_id"]))
        connection.execute("DELETE FROM quiz_edits")
        connection.execute("DELETE FROM quiz_retired")
        connection.commit()
        return len(edits) + len(cards)
    finally:
        connection.close()


def main(argv: list[str] | None = None) -> int:
    """CLI: ``python3 -m engine.quality [--apply | --restore] [--path DB]``."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--restore", action="store_true")
    parser.add_argument("--path")
    options = parser.parse_args(argv)
    if options.restore:
        print(f"restored {restore(options.path)} change(s)")
        return 0
    report = audit(options.path, apply=options.apply)
    print(f"repaired {len(report['repaired'])}, set aside {len(report['retired'])}"
          + ("" if options.apply else " (dry run)"))
    for quiz_id, reasons in report["retired"].items():
        print(f"  {quiz_id}: {'; '.join(reasons)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
