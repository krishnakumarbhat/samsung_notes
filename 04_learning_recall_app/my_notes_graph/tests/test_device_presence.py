"""Device receipts must not silently overwrite a pending phone's last success."""
from pathlib import Path
from unittest.mock import patch

from engine.device_presence import heartbeat


def test_devices_and_pending_receipts(tmp_path: Path) -> None:
    db = str(tmp_path / "recall.sqlite")
    with patch("engine.device_presence.time.time", side_effect=[100, 102, 150]):
        assert heartbeat("a", "Phone", 3, path=db)["devices"][0]["last_synced"] is None
        heartbeat("b", "Tablet", 0, path=db)
        rows = heartbeat("b", "Tablet", 1, path=db)["devices"]
        assert rows[0] == {"device_id": "b", "device_label": "Tablet", "pending": 1,
                           "last_seen": 150, "last_synced": 102}
        assert len(rows) == 2
