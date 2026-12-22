# Recall and learning app

The local FastAPI application combines spaced repetition (FSRS), quizzes,
study planning and offline hybrid retrieval. Its source, tests and static
assets are tracked; the SQLite index, notes mirror and study history are
local-only.

## Install and start

From the repository root:

```bash
bash scripts/bootstrap.sh --app
# Optional semantic search (CPU BGE model and weights):
bash scripts/bootstrap.sh --app --semantic --models
bash 04_learning_recall_app/my_notes_graph/run_app.sh
```

The default server listens only on loopback. Open `http://127.0.0.1:8787`.
If local-network access was previously enabled, set `RECALL_HOST=127.0.0.1`
when starting the server to override it.
Stop it with:

```bash
bash 04_learning_recall_app/my_notes_graph/run_app.sh --stop
```

The root `.env` is optional for local study features. Gemini-powered tutoring
requires `GEMINI_API_KEY` or `GOOGLE_API_KEY`; without a key, local study and
retrieval features remain available. Never put API keys in source or reports.

## Away from home or offline

On Android, use the [Recall Study APK](android-local/README.md). Sign in to
Tailscale on the phone and laptop. Cellular data or another Wi-Fi network is
enough for sync while the laptop is awake and `recall-mobile-host.service` is
running. No router port forwarding or public Funnel is needed.

Before a trip, open **Bank → Sync → Save Bank for Offline** and wait for the
saved count. Recall also refreshes this copy automatically when it can reach
the host. In airplane mode, **Bank** shows the questions and topics actually
saved on that installation, including cards whose short online reservation
expired. **Travel** filters out questions that need scratch paper; turn it off
to see those too. Ratings are kept locally and uploaded when the host returns.
Offline practice copies do not reserve the live question pool: two disconnected
devices can practice the same saved question. Live Bank queues still use
device-specific reservations. New question generation, Tutor, and starting a
server-backed Exam require a connection; some previously loaded game boards
can be replayed offline.

For a browser install instead of the APK, a raw `http://100.x.x.x` address is
not a secure browser origin and cannot install the offline service worker.
With MagicDNS and HTTPS enabled, an administrator can opt in to private
Tailscale Serve with `sudo tailscale serve --bg 8787` after starting the
loopback app. Use the HTTPS URL it prints, pair at `/pair`, and save the Bank
on that origin. Keep Recall pairing enabled and limit tailnet access to the
devices you trust. Browser origins and Android APK storage are separate; do
not clear or uninstall the old app while it has pending reviews.

## Local corpus index

Restore the private corpus first, then rebuild the index entirely offline:

```bash
bash 04_learning_recall_app/my_notes_graph/rebuild_index_offline.sh
curl -fsS http://127.0.0.1:8787/api/health
```

Semantic dependencies and model weights are optional. If unavailable, the
indexer uses deterministic lexical hashing; it makes no remote embedding
requests. The existing user database should be backed up before moving or
rebuilding a machine. Unit tests are in `tests/`; run the complete documented
test matrix with `python3 scripts/run_tests.py` from the repository root.
