"""Today screen: daily plan, focus minutes, night log and the Sunday review.

One row per calendar day (the device's local date).  Phones may be offline for
days, so every field carries its own edit time and the newest edit of that field
wins: a tick made offline never erases tasks typed on the laptop.  Focus blocks
are separate rows keyed by ``client_id``, so a retried upload is counted once.
"""
from __future__ import annotations

import json
from datetime import date, datetime, timedelta, timezone

from . import db

TICKS = ("puja", "exercise", "deep_work", "screens_off", "drill")
WEEK_TARGETS = {"deep_minutes": 15 * 60, "puja": 7, "screens_off": 7, "energy": 7.0,
                "exercise": 2, "pickups": 60, "social_minutes": 30}
MAX_FUTURE = timedelta(days=1)


def _day(value: str) -> date:
    """Parse an ISO day and refuse one the calendar has not reached."""
    day = date.fromisoformat(value)
    if day > datetime.now(timezone.utc).date() + MAX_FUTURE:
        raise ValueError("day is in the future")
    return day


def _load(row, column: str) -> dict:
    return json.loads(row[column]) if row else {}


def save_day(day: str, entry: dict, times: dict, *, path: str | None = None) -> dict:
    """Merge a device's fields into the day; return the names that were newer."""
    key = _day(day).isoformat()
    latest = (datetime.now(timezone.utc) + MAX_FUTURE).timestamp()
    connection = db.open_database(path)
    try:
        connection.execute("BEGIN IMMEDIATE")
        row = connection.execute("SELECT * FROM daily_log WHERE day=?", (key,)).fetchone()
        saved, saved_times = _load(row, "entry_json"), _load(row, "times_json")
        newer = sorted(name for name in entry.keys() & times.keys()
                       if min(times[name], latest) > saved_times.get(name, 0))
        for name in newer:
            saved[name], saved_times[name] = entry[name], min(times[name], latest)
        if newer:
            connection.execute(
                """INSERT INTO daily_log(day,entry_json,times_json) VALUES(?,?,?)
                ON CONFLICT(day) DO UPDATE SET entry_json=excluded.entry_json,
                    times_json=excluded.times_json""",
                (key, json.dumps(saved), json.dumps(saved_times)))
        connection.commit()
        return {"stored": newer, "day": key}
    finally:
        connection.close()


def add_focus(day: str, minutes: int, client_id: str, *, path: str | None = None) -> dict:
    """Add one finished focus block; repeating ``client_id`` changes nothing."""
    key = _day(day).isoformat()
    connection = db.open_database(path)
    try:
        cursor = connection.execute(
            "INSERT OR IGNORE INTO focus_sessions(client_id,day,minutes) VALUES(?,?,?)",
            (client_id, key, minutes))
        connection.commit()
        return {"stored": bool(cursor.rowcount), "day": key}
    finally:
        connection.close()


def _mean(values: list) -> float | None:
    return round(sum(values) / len(values), 1) if values else None


def overview(day: str, *, path: str | None = None) -> dict:
    """The requested day plus totals for its Monday-to-Sunday week."""
    today = _day(day)
    monday = today - timedelta(days=today.weekday())
    span = (monday.isoformat(), (monday + timedelta(days=6)).isoformat())
    connection = db.open_database(path)
    try:
        rows = {row["day"]: row for row in connection.execute(
            "SELECT * FROM daily_log WHERE day BETWEEN ? AND ?", span)}
        focus = {row["day"]: int(row["total"]) for row in connection.execute(
            """SELECT day, SUM(minutes) AS total FROM focus_sessions
            WHERE day BETWEEN ? AND ? GROUP BY day""", span)}
        due = int(connection.execute(
            "SELECT COUNT(*) FROM fsrs_cards WHERE due <= ?",
            (datetime.now(timezone.utc).timestamp(),)).fetchone()[0])
    finally:
        connection.close()
    entries = [_load(row, "entry_json") for row in rows.values()]

    def numbers(field: str) -> list:
        return [entry[field] for entry in entries if entry.get(field) is not None]

    week = {tick: sum(bool(entry.get(tick)) for entry in entries)
            for tick in TICKS}
    week |= {"start": span[0], "end": span[1], "days_logged": len(entries),
             "deep_minutes": sum(focus.values()), "energy": _mean(numbers("energy")),
             "clarity": _mean(numbers("clarity")), "pickups": _mean(numbers("pickups")),
             "social_minutes": _mean(numbers("social_minutes"))}
    current = rows.get(today.isoformat())
    return {"day": today.isoformat(), "entry": _load(current, "entry_json"),
            "times": _load(current, "times_json"),
            "focus_minutes": focus.get(today.isoformat(), 0), "due": due,
            "week": week, "targets": WEEK_TARGETS}
