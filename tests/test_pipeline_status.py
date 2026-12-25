"""The status command must report real state, stay short and hide note titles."""
from __future__ import annotations

import json
import sqlite3
from collections import namedtuple
from pathlib import Path

import pytest

from scripts import pipeline_status

Usage = namedtuple("Usage", "total used free")


@pytest.fixture(name="workspace")
def fixture_workspace(tmp_path: Path) -> Path:
    """Build a tiny workspace with one good, one failed and one unread note."""
    history = tmp_path / pipeline_status.HISTORY
    history.mkdir(parents=True)
    notes = tmp_path / pipeline_status.NOTES / "folder"
    notes.mkdir(parents=True)
    (notes / "a.pdf").write_bytes(b"x" * 1000)
    (history / "incremental_report.json").write_text(json.dumps({
        "generated_at": "2026-12-08T10:29:17Z", "active": 3, "planned": 2,
        "updated": [{"title": "Secret title"}],
        "failed": [{"title": "Secret title",
                    "reason": "manifest has 47 pages but CLI sees 48 visible pages"}],
        "skipped_failed": [{"title": "Secret title", "reason": "dark canvas remains"}],
    }))
    (history / "incremental.log").write_text(
        "Active=3 changed/new/missing=1\nEXPORT old\np 1: inserted 9 text regions\nFAILED old: x\n"
        "Active=3 changed/new/missing=2\nEXPORT good\np 1: inserted 5 text regions\n"
        "EXPORT Secret title\np 1: inserted 4 text regions\np 2: inserted 7 text regions\n"
        "FAILED Secret title: dark canvas\n")
    connection = sqlite3.connect(history / "incremental_state.sqlite")
    connection.execute("CREATE TABLE exports(uuid TEXT)")
    connection.execute("INSERT INTO exports VALUES('u')")
    connection.commit()
    connection.close()
    return tmp_path


def set_free(monkeypatch: pytest.MonkeyPatch, free: int) -> None:
    """Pretend the volume has ``free`` bytes left."""
    monkeypatch.setattr(pipeline_status.shutil, "disk_usage", lambda _: Usage(1, 1, free))


def test_blocked_when_below_floor(workspace, monkeypatch, capsys):
    """Below 15 GiB the runner refuses, so the command must return 1."""
    set_free(monkeypatch, pipeline_status.FREE_FLOOR - 1)
    assert pipeline_status.main(["--root", str(workspace)]) == 1
    assert "BLOCKED" in capsys.readouterr().out


def test_ready_report_is_short_and_private(workspace, monkeypatch, capsys):
    """Counts come from the last run only and no title is printed."""
    set_free(monkeypatch, pipeline_status.FREE_FLOOR)
    assert pipeline_status.main(["--root", str(workspace)]) == 0
    output = capsys.readouterr().out
    assert len(output.splitlines()) < 30
    assert "Secret" not in output
    assert "page count differs=1" in output
    assert "failed=2 (skipped as known: 1)" in output
    assert "dark canvas=1" in output
    assert "thrown away in the last run: 2" in output
    assert "rows=1 known_empty=None" in output
    assert "1 files" in output


def test_empty_workspace_does_not_crash(tmp_path, monkeypatch):
    """A fresh clone has no report, database or VM disk."""
    set_free(monkeypatch, pipeline_status.FREE_FLOOR)
    lines, ready = pipeline_status.collect(tmp_path)
    assert ready
    assert any("MISSING" in line for line in lines)
