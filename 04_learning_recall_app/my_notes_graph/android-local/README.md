# Recall Study on this laptop, phone and tablet

Open **Recall Study → Bank** on each device. The native app uses the same local
storage whether it reaches the laptop over USB, LAN or Tailscale. Before a
trip, use **Bank → Sync → Save Bank for Offline** and check the saved count.
The saved Bank is available in airplane mode, even after live reservations
expire. Offline practice does not hold a reservation on the server.

Foreground sync pushes queued reviews on reconnect, on focus, and periodically.
Android also schedules a persisted background job about once an hour on any
network; it only opens the page if the laptop answers first. Android controls
when it actually runs; Doze and force-stop can delay it. The laptop must be awake and its user service running. The app header
shows sync time and pending reviews. Old browser installations have their own
outboxes: open the original browser origin once to upload old pending reviews.
Never clear app storage or uninstall the app to fix a sync problem.

Version 2 keeps the page through rotation, opens notes as page images (Android's
WebView cannot show PDFs) and handles the Back button. The host re-creates the
USB tunnel within about 20 seconds while ADB is running. When the phone is itself
the hotspot, the app also looks for the laptop among its own hotspot clients; that
path has not been tried on a real hotspot yet. A quiz waits at most 20 seconds for
newly written questions, then fills up from the saved bank.

## Maintenance

- `bash android-local/install.sh` rebuilds and updates all authorized ADB devices
  without clearing their data, places a copy of the APK in Downloads, and starts
  the laptop's `recall-mobile-host.service` user unit. Requires local Android SDK
  platform 36/build-tools 36, a JDK, and ADB. On first install launch with USB
  connected for automatic pairing. Android's normal installation approval applies.
- The laptop's Wi-Fi interface must allow TCP 18789 from the trusted local subnet.
  Do not forward this port on the router. A dedicated TLS listener requires Recall
  pairing off-loopback. The app tunnels through a certificate-checked TLS socket:
  only the laptop's public certificate is in the APK. No pairing or signing secret
  is embedded. The private key and APK signing identity are stored under
  `~/.config/sam_win/mobile/` outside the repository. Preserve them for updates.
- Offline: the WebView origin stays `http://127.0.0.1:18787`. The service worker
  launches the screen from its cached shell, and IndexedDB supplies the saved
  Bank and queued reviews.
  Reviews upload on the next reconnect; the outbox lives in IndexedDB, so never
  clear app storage or uninstall to "fix" sync.
- Tailscale: with both devices on the same tailnet, Recall keeps working on a
  different Wi-Fi. The installer reads `tailscale status --json` and embeds the
  laptop's tailnet IPv4 plus MagicDNS name in `assets/tailnet.txt`; the bridge
  tries the tailnet IP before falling back to the LAN address or DNS. Keep `tailscaled`
  running and allow TCP 18789 on the `tailscale0` interface (the listener already
  binds every interface). A phone that joined only over Tailscale still needs one
  USB install/first launch so the pairing cookie can be written; the cookie then
  covers both transports. Rerun the installer after the tailnet address changes.
- Wi-Fi uses the installation-time LAN address, with the laptop's `.local` name
  as fallback. A DHCP reservation is preferable. If the private LAN changes and
  multicast DNS isn't supported, rerun the installer on USB.
- `systemctl --user status recall-mobile-host.service` shows laptop availability.
  `loginctl enable-linger "$USER"` allows the enabled service to start before
  login, provided the project drive is mounted at boot. The desktop app uses
  `http://127.0.0.1:8787/` and shares the same learner DB.
