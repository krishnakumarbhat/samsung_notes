"""The learner's knowledge map: subjects, concepts, links and current strength.

Subjects come from the notes folders.  The same subject under two top folders
(notes were reorganised) is one hub, and copies of one note are one dot.  Two
concepts are linked when their questions share distinctive vocabulary (TF-IDF
cosine), so no model call or embedding is needed.
"""
from __future__ import annotations

import math
import re
import time
from collections import Counter, defaultdict

from . import db, quality

LINKS_PER_NODE = 3
MIN_LINK = 0.12
STOP = {"which", "what", "that", "this", "with", "from", "have", "will", "when", "would", "following", "step",
        "text", "frac", "correct", "answer", "because", "therefore", "using", "given", "value", "into", "their",
        "than", "each", "does", "must", "between", "while", "these", "your", "only", "derivation", "intuition",
        "shortcut", "option", "times", "mathbf", "right", "left", "calculate", "where", "they", "then", "more"}
_CACHE: dict[tuple, list[tuple[str, str, float]]] = {}


def label_of(concept_id: str) -> str:
    """A readable name: no file ids, timestamps or underscores."""
    text = re.sub(r"__[0-9a-f]{8}-[0-9a-f-]{20,}$", "", str(concept_id), flags=re.I)
    text = re.sub(r"_\d{9}_\d{4}$", "", text)
    text = re.sub(r"\d{2}_\d{2}_\d{4}_\d+_[AP]M$", "", text)
    text = re.sub(r"-\d{10}$|_?compressed$", "", text)
    text = re.sub(r"[_\s]+", " ", text).strip(" .")
    return (text[:1].upper() + text[1:]) or "Untitled note"


def hub_of(folder: str) -> str:
    """The subject a folder belongs to: its second level, or the first when alone."""
    parts = [part for part in str(folder or "").split("/") if part]
    name = parts[1] if len(parts) > 1 else parts[0] if parts and parts[0] != "Uncategorized" else "Unfiled"
    name = re.sub(r"^[\d.]+\s*", "", name)
    return re.sub(r"\s+", " ", name[:1].upper() + name[1:])


def _links(texts: dict[str, str], stamp: tuple) -> list[tuple[str, str, float]]:
    if stamp in _CACHE:
        return _CACHE[stamp]
    counts = {key: Counter(word for word in re.findall(r"[a-z]{4,}", text.lower()) if word not in STOP)
              for key, text in texts.items()}
    seen_in = Counter(word for words in counts.values() for word in words)
    postings: dict[str, list[tuple[str, float]]] = defaultdict(list)
    for key, words in counts.items():
        weights = {word: (1 + math.log(n)) * math.log(len(counts) / seen_in[word])
                   for word, n in words.items() if 1 < seen_in[word] <= max(2, len(counts) // 3)}
        norm = math.sqrt(sum(weight * weight for weight in weights.values())) or 1.0
        for word, weight in weights.items():
            postings[word].append((key, weight / norm))
    score: dict[tuple[str, str], float] = defaultdict(float)
    for entries in postings.values():
        for index, (first, a) in enumerate(entries):
            for second, b in entries[index + 1:]:
                score[min(first, second), max(first, second)] += a * b
    used: Counter = Counter()
    links = []
    for (first, second), value in sorted(score.items(), key=lambda item: (-item[1], item[0])):
        if value < MIN_LINK:
            break
        if used[first] < LINKS_PER_NODE and used[second] < LINKS_PER_NODE:
            used[first] += 1
            used[second] += 1
            links.append((first, second, round(value, 2)))
    _CACHE.clear()
    _CACHE[stamp] = links
    return links


def _results(connection) -> list[dict]:
    """Every answered question, oldest first: Bank reviews and finished tests."""
    rows = [dict(row) for row in connection.execute(
        """SELECT q.concept_id,q.topic_folder,q.source_pdf,l.is_correct,
                  (julianday(l.reviewed_at)-2440587.5)*86400.0 AS at
           FROM flow_review_logs l JOIN quiz_bank q ON q.id=l.quiz_id""")]
    if connection.execute("SELECT 1 FROM sqlite_master WHERE name='learning_events'").fetchone():
        for row in connection.execute(
                """SELECT topic,correct,ts,json_extract(data,'$.source.source') AS pdf FROM learning_events
                   WHERE correct IS NOT NULL AND json_extract(data,'$.selected') IS NOT NULL"""):
            pdf = str(row["pdf"] or "")
            rows.append({"concept_id": row["topic"], "topic_folder": pdf.rpartition("/")[0],
                         "source_pdf": pdf, "is_correct": row["correct"], "at": row["ts"]})
    return sorted(rows, key=lambda row: row["at"] or 0.0)


def build(path: str | None = None, now: float | None = None) -> dict:
    """Nodes (one per concept), subject hubs and links, with live results."""
    moment = time.time() if now is None else now
    connection = db.open_database(path)
    try:
        bank = connection.execute(
            f"""SELECT id,concept_id,topic_folder,source_pdf,question_md,explanation_md
                FROM quiz_bank WHERE {quality.SHOWN} ORDER BY id""").fetchall()
        answers = _results(connection)
        due = {row["topic"]: float(row["due"]) for row in connection.execute(
            "SELECT topic,due FROM fsrs_cards")}
    finally:
        connection.close()
    nodes: dict[str, dict] = {}
    texts: dict[str, list[str]] = defaultdict(list)
    sizes: Counter = Counter()

    def key_of(row) -> str:
        return f"{hub_of(row['topic_folder'])}/{label_of(row['concept_id'])}".casefold()

    for row in bank:
        key, member = key_of(row), (row["topic_folder"], row["concept_id"])
        node = nodes.setdefault(key, {
            "id": key, "label": label_of(row["concept_id"]), "hub": hub_of(row["topic_folder"]),
            "questions": 0, "recent": [], "answered": 0, "due": None, "members": []})
        node["questions"] += 1
        sizes[key, member] += 1
        if member not in node["members"]:
            node["members"].append(member)
        node.setdefault("source", row["source_pdf"])
        texts[key].append(f"{row['question_md']} {row['explanation_md']}")
    by_note = {node["source"]: node for node in nodes.values()}
    for row in answers:
        # Freshly written test questions name their own topic; their note still places them.
        if node := nodes.get(key_of(row)) or by_note.get(row["source_pdf"]):
            node["answered"] += 1
            node["recent"] = [*node["recent"], int(row["is_correct"])][-8:]
    for key, node in nodes.items():
        dates = [due[concept] for _, concept in node["members"] if concept in due]
        node["due"] = min(dates) if dates and node["answered"] else None
        node["members"] = [{"folder": folder, "concept_id": concept} for folder, concept in
                           sorted(node["members"], key=lambda member: -sizes[key, member])]
    stamp = (path, len(bank), bank[-1]["id"] if bank else 0)
    links = _links({key: " ".join(parts) for key, parts in texts.items()}, stamp)
    return {"server_time": moment, "nodes": list(nodes.values()),
            "links": [{"a": a, "b": b, "w": weight} for a, b, weight in links]}


def weak_concepts(connection) -> dict[str, float]:
    """How shaky each answered concept is (0 solid, 1 always wrong), newest answers first."""
    history: dict[str, list[int]] = defaultdict(list)
    for row in _results(connection):
        history[row["concept_id"]].append(int(row["is_correct"]))
    # One imaginary success keeps a single slip from dominating the session.
    return {concept: marks[-6:].count(0) / (len(marks[-6:]) + 1) for concept, marks in history.items()}
