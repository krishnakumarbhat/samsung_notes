#!/usr/bin/env bash
# Local-only build: reuse the host certificate and signing key on future updates.
set -euo pipefail
umask 077
here=$(cd "$(dirname "$(readlink -f "$0")")" && pwd)
private="$HOME/.config/sam_win/mobile"; mkdir -p "$private"
sdk=${ANDROID_HOME:-$HOME/.local/android-sdk}; tools="$sdk/build-tools/36.0.0"; jar="$sdk/platforms/android-36/android.jar"
wifi=${RECALL_WIFI_IP:-$(ip -4 route get 1.1.1.1 | awk '{for(i=1;i<=NF;i++)if($i=="src")print $(i+1)}')}
[[ $wifi =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]
if [[ ! -f $private/host.key && ! -f $private/host.crt ]]; then
  openssl req -x509 -newkey rsa:3072 -nodes -days 1825 -keyout "$private/host.key" -out "$private/host.crt" -subj '/CN=Recall Laptop' -addext 'subjectAltName=DNS:localhost,IP:127.0.0.1' >/dev/null 2>&1
fi
if [[ ! -f $private/app.p12 ]]; then
  openssl rand -hex 32 > "$private/signing.pass"
  keytool -genkeypair -keystore "$private/app.p12" -storetype PKCS12 -storepass:file "$private/signing.pass" -alias recall -keyalg RSA -keysize 3072 -validity 10000 -dname 'CN=Local Recall Study' >/dev/null
fi
b=$(mktemp -d /tmp/opencode/recall-android.XXXXXX); trap 'rm -rf "$b"' EXIT
mkdir -p "$b"/{assets,res/drawable,classes}; cp "$private/host.crt" "$b/assets"; printf '%s\n' "$wifi" > "$b/assets/wifi.txt"
printf '%s.local\n' "$(hostname -s)" > "$b/assets/name.txt"
# Tailscale reach: same tailnet works on a different Wi-Fi. Empty when the
# laptop is not on a tailnet, which Bridge treats as "no extra fallback".
ts_ip=""; ts_name=""
if command -v tailscale >/dev/null 2>&1; then
  mapfile -t ts < <(tailscale status --json 2>/dev/null | python3 -c '
import json, sys
try:
    self_ = json.load(sys.stdin).get("Self") or {}
    ipv4 = [ip for ip in (self_.get("TailscaleIPs") or []) if ":" not in ip]
    print(ipv4[0] if ipv4 else "")
    print((self_.get("DNSName") or "").rstrip("."))
except Exception:
    print(""); print("")
' 2>/dev/null || true)
  ts_ip=${ts[0]:-}; ts_name=${ts[1]:-}
fi
[[ $ts_ip =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || ts_ip=""
printf '%s\n%s\n' "$ts_ip" "$ts_name" > "$b/assets/tailnet.txt"
cp "$here/../static/icon-192.png" "$b/res/drawable/recall.png"
"$tools/aapt2" compile --dir "$b/res" -o "$b/res.zip"
"$tools/aapt2" link -I "$jar" --manifest "$here/AndroidManifest.xml" -A "$b/assets" -o "$b/base.apk" "$b/res.zip"
javac --release 8 -cp "$jar" -d "$b/classes" "$here"/*.java
(cd "$b/classes" && jar cf "$b/classes.jar" .)
"$tools/d8" --min-api 24 --lib "$jar" --output "$b" "$b/classes.jar"
(cd "$b" && zip -q base.apk classes.dex)
"$tools/zipalign" -f 4 "$b/base.apk" "$b/aligned.apk"
"$tools/apksigner" sign --ks "$private/app.p12" --ks-pass "file:$private/signing.pass" --out "$private/RecallStudy.apk" "$b/aligned.apk"
"$tools/apksigner" verify "$private/RecallStudy.apk"
units="$HOME/.config/systemd/user"; mkdir -p "$units"
printf '[Unit]\nDescription=Recall encrypted mobile host\n[Service]\nExecStart=/bin/bash "%s/host.sh"\nRestart=on-failure\nRestartSec=5\nUMask=0077\n[Install]\nWantedBy=default.target\n' "$here" > "$units/recall-mobile-host.service"
systemctl --user daemon-reload; systemctl --user enable --now recall-mobile-host.service
for i in {1..20}; do curl --cacert "$private/host.crt" -fsS --max-time 2 https://127.0.0.1:18789/api/health >/dev/null 2>&1 && break; sleep 1; done
curl --cacert "$private/host.crt" -fsS --max-time 5 https://127.0.0.1:18789/api/health >/dev/null
mapfile -t devices < <(adb devices | awk '$2=="device"{print $1}')
((${#devices[@]})) || { echo 'No authorized Android devices.' >&2; exit 2; }
deploy() {
  local d=$1
  adb -s "$d" reverse tcp:18789 tcp:18789
  adb -s "$d" push "$private/RecallStudy.apk" /sdcard/Download/RecallStudy.apk
  adb -s "$d" install -r "$private/RecallStudy.apk"
  adb -s "$d" shell am start -n com.recall.study/.Study
}
pids=(); for d in "${devices[@]}"; do deploy "$d" & pids+=("$!"); done
status=0; for pid in "${pids[@]}"; do wait "$pid" || status=1; done; exit "$status"
