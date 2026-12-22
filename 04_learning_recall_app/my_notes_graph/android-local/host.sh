#!/usr/bin/env bash
# Encrypted Android endpoint. Keep LAN auth enabled and never trust proxy headers.
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")/.."
source ../../00_orchestrator/runtime.sh
private="$HOME/.config/sam_win/mobile"
export RECALL_LAN_AUTH=1
# Android drops the USB tunnel on every unplug or restart, so keep putting it back.
# Only uses an adb server that is already running; never starts one.
keep_usb_tunnel() {
  local d
  while sleep 20; do
    pgrep -x adb >/dev/null || continue
    for d in $(timeout 4 adb devices 2>/dev/null | awk '$2=="device"{print $1}'); do
      timeout 4 adb -s "$d" reverse --list 2>/dev/null | grep -q 'tcp:18789' && continue
      timeout 4 adb -s "$d" reverse tcp:18789 tcp:18789 >/dev/null 2>&1 || true
    done
  done
}
keep_usb_tunnel &
exec "$OPENCODE_PYTHON" -m uvicorn 00_main:app --no-proxy-headers --no-access-log --host 0.0.0.0 --port 18789 --ssl-certfile "$private/host.crt" --ssl-keyfile "$private/host.key"
