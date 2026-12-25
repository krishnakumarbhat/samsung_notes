"""Print the state of every pipeline stage in under 30 lines.

Read-only: it never starts the VM, never writes and never prints note titles.
It reads file sizes, the last export report, the state database and the last
index summary. Exit code 0 means a sync can start, 1 means it is blocked.
"""
from __future__ import annotations

import argparse
import json
import re
import shutil
import sqlite3
from collections import Counter
from pathlib import Path

FREE_FLOOR = 15 * 1024**3
HISTORY = Path("02_extracted_notes_pdf/ai_agend_history")
NOTES = Path("02_extracted_notes_pdf/notes/compressed")
DISK = Path("01_vm_windows_sync/vm/notes.qcow2")
INDEX = Path("04_learning_recall_app/my_notes_graph/data/local_index.sqlite")
REASONS = (
    ("page count differs", "manifest has"),
    ("embedded PDF paper", "embedded PDF paper"),
    ("dark canvas", "dark canvas"),
    ("disk guard", "headroom"),
)


def read_json(path: Path) -> dict:
    """Return a JSON object, or an empty one when it is missing or broken."""
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def failure_class(reason: str) -> str:
    """Map a long failure text to a short class without private paths."""
    return next((name for name, mark in REASONS if mark in reason), "other")


def count_rows(database: Path, table: str) -> int | None:
    """Count rows read-only; None when the database cannot be read."""
    if not database.is_file():
        return None
    try:
        connection = sqlite3.connect(f"{database.resolve().as_uri()}?mode=ro", uri=True)
        try:
            return int(connection.execute(f'SELECT COUNT(*) FROM "{table}"').fetchone()[0])
        finally:
            connection.close()
    except sqlite3.Error:
        return None


def wasted_ocr_pages(log: Path) -> int:
    """Count pages that got OCR in the last run inside notes that then failed."""
    pages = wasted = 0
    try:
        lines = log.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return 0
    for line in lines:
        if line.startswith("Active="):
            pages = wasted = 0
        elif line.startswith("EXPORT "):
            pages = 0
        elif re.search(r": inserted \d+ text regions", line):
            pages += 1
        elif line.startswith("FAILED "):
            wasted += pages
            pages = 0
    return wasted


def collect(root: Path) -> tuple[list[str], bool]:
    """Return the report lines and whether a sync may start."""
    history = root / HISTORY
    free = shutil.disk_usage(root).free
    ready = free >= FREE_FLOOR
    report = read_json(history / "incremental_report.json")
    skipped = report.get("skipped_failed", [])
    failed = report.get("failed", []) + skipped
    classes = Counter(failure_class(str(item.get("reason", ""))) for item in failed)
    pdfs = [path for path in (root / NOTES).rglob("*.pdf") if path.is_file()]
    size = sum(path.stat().st_size for path in pdfs)
    index = read_json(history / "stage2_local_index_run.json")
    disk = root / DISK
    disk_text = f"{disk.stat().st_size / 1e9:.1f} GB" if disk.is_file() else "MISSING"
    lines = [
        f"disk    {'OK' if ready else 'BLOCKED'}: {free / 1024**3:.1f} GiB free, floor 15 GiB",
        f"vm      disk image {disk_text}",
        f"export  last {report.get('generated_at', 'never')}: active={report.get('active', 0)} "
        f"planned={report.get('planned', 0)} updated={len(report.get('updated', []))} "
        f"failed={len(failed)} (skipped as known: {len(skipped)})",
        "failed  " + (", ".join(f"{name}={n}" for name, n in sorted(classes.items())) or "none"),
        f"ocr     pages read and then thrown away in the last run: "
        f"{wasted_ocr_pages(history / 'incremental.log')}",
        f"state   rows={count_rows(history / 'incremental_state.sqlite', 'exports')} "
        f"known_empty={count_rows(history / 'incremental_state.sqlite', 'empty_sources')}",
        f"pdf     {len(pdfs)} files, {size / 1e9:.2f} GB",
        f"index   processed={index.get('processed')} changed={index.get('indexed')} "
        f"unreadable={index.get('unreadable')} sources={count_rows(root / INDEX, 'sources')}",
        "next    " + ("bash 00_orchestrator/sync_and_export_notes.sh" if ready
                      else "free disk space first; the runner would refuse"),
    ]
    return lines, ready


def main(argv: list[str] | None = None) -> int:
    """Command-line entry point."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1])
    args = parser.parse_args(argv)
    lines, ready = collect(args.root)
    print("\n".join(lines))
    return 0 if ready else 1


if __name__ == "__main__":
    raise SystemExit(main())
