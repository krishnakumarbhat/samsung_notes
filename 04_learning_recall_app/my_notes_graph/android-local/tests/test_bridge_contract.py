"""Contract tests for the Recall Android native bridge.

These run on the laptop with no device or SDK. They only pin the behaviours that
make Recall work over Tailscale and with no network, so a future edit that
silently drops the tailnet target, the fast offline fail, or the network-state
permission is caught here. Compile with the SDK separately:

    javac --release 8 -cp "$ANDROID_HOME/platforms/android-36/android.jar" \
        -d /tmp/opencode/android-check android-local/*.java
"""
from __future__ import annotations

from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BRIDGE = (ROOT / "Bridge.java").read_text(encoding="utf-8")
STUDY = (ROOT / "Study.java").read_text(encoding="utf-8")
SYNC = (ROOT / "SyncJob.java").read_text(encoding="utf-8")
MANIFEST = (ROOT / "AndroidManifest.xml").read_text(encoding="utf-8")
INSTALL = (ROOT / "install.sh").read_text(encoding="utf-8")


def test_single_loopback_origin_and_no_public_bind() -> None:
    assert 'ORIGIN = "http://127.0.0.1:18787"' in BRIDGE
    assert 'getByName("127.0.0.1")' in BRIDGE
    # The device must never open a listener on every interface.
    assert "0.0.0.0" not in BRIDGE


def test_tailnet_targets_are_embedded_and_tried() -> None:
    assert 'open("tailnet.txt")' in BRIDGE
    assert "tailnet.txt" in INSTALL
    assert "tailscale status --json" in INSTALL
    # MagicDNS name is the second line of the generated asset.
    assert 'r.readLine()' in BRIDGE


def test_offline_fails_fast_instead_of_stalling() -> None:
    assert "coolingUntil" in BRIDGE
    assert "COOLDOWN" in BRIDGE
    assert "private boolean online()" in BRIDGE
    assert "getActiveNetwork()" in BRIDGE


def test_network_state_permission_present() -> None:
    assert "android.permission.ACCESS_NETWORK_STATE" in MANIFEST
    assert "android.permission.INTERNET" in MANIFEST


def test_background_job_skips_offline_and_retries_when_interrupted() -> None:
    assert "private static boolean online(Context context)" in SYNC
    assert "if(!online(this))" in SYNC
    assert "return unfinished;" in SYNC


def test_pairing_only_when_no_cookie() -> None:
    # Startup must not block on a USB probe when a cookie already exists.
    assert "getCookie(Bridge.ORIGIN)" in STUDY
    assert "recall_token=" in STUDY
    assert "setAcceptThirdPartyCookies" in STUDY


if __name__ == "__main__":
    tests = [value for name, value in sorted(globals().items())
             if name.startswith("test_") and callable(value)]
    for check in tests:
        check()
        print(f"ok  {check.__name__}")
    print(f"{len(tests)} contract checks passed")
