"""Per-device sync receipts. A contact with pending writes is not a successful sync."""
import time

from engine import db


def heartbeat(device_id: str, device_label: str, pending: int, *, path: str | None = None) -> dict:
    """Record an authenticated client's reconciliation and return recent device status."""
    now = int(time.time())
    connection = db.connect(path)
    try:
        connection.execute("""CREATE TABLE IF NOT EXISTS device_presence(
            device_id TEXT PRIMARY KEY, device_label TEXT NOT NULL, last_seen INTEGER NOT NULL,
            last_synced INTEGER, pending INTEGER NOT NULL)""")
        connection.execute("""INSERT INTO device_presence VALUES(?,?,?,?,?)
            ON CONFLICT(device_id) DO UPDATE SET device_label=excluded.device_label,
            last_seen=excluded.last_seen, last_synced=COALESCE(excluded.last_synced,device_presence.last_synced),
            pending=excluded.pending""", (device_id, device_label, now, None if pending else now, pending))
        connection.execute("DELETE FROM device_presence WHERE last_seen < ?", (now - 90 * 86400,))
        rows = connection.execute("SELECT * FROM device_presence ORDER BY last_seen DESC LIMIT 20").fetchall()
        connection.commit()
        return {"devices": [dict(row) for row in rows]}
    finally:
        connection.close()
