# Technical Reference

Implementation details, repository layout, authentication, notifications, and the complete HTTP API reference for SuperBrain.

## Repository layout

```text
superbrain/
├── backend/
│   ├── start.py                  # Interactive setup wizard & server launcher
│   ├── reset.py                  # Selective reset / clean utility
│   ├── api.py                    # FastAPI REST API + queue worker
│   ├── main.py                   # Analysis orchestrator (parallel processing)
│   ├── core/
│   │   ├── model_router.py       # Multi-provider AI router with EMA ranking
│   │   ├── opencode.py           # OpenCode provider: model list, saved choice, requests
│   │   ├── database.py           # SQLite (WAL): posts, queue, collections, group_jobs, share_links, deleted_log
│   │   ├── link_checker.py       # URL validator (Instagram / YouTube / web)
│   │   ├── url_guard.py          # Blocks outbound downloads from private network addresses
│   │   ├── thumbnails.py         # Small copies of thumbnails for groups and /library
│   │   ├── process_lock.py       # Locks between server processes
│   │   ├── parent_watch.py       # Stops an analysis if its server process dies
│   │   ├── token_file.py         # Shared Access Token file reader/writer
│   │   └── category_manager.py   # Category normalization & deduplication
│   ├── groups/                   # Peer-hosted groups (SQLite groups.db)
│   │   ├── config.py             # Server key, name, public address, daily limit
│   │   ├── records.py            # Ed25519 keys, signatures, record validation
│   │   ├── links.py              # Offline link IDs and URL checks
│   │   ├── state.py              # Pure group state from signed records
│   │   ├── store.py              # groups.db storage, views, blobs, rate limits
│   │   ├── images.py             # Group photo and thumbnail encoding
│   │   ├── net.py                # Signed requests to other hosts
│   │   ├── sync.py               # Copying records and blobs between hosts
│   │   ├── analysis.py           # Summaries for shared links via the local queue
│   │   └── routes.py             # /g/v1, /i, and /host endpoints
│   ├── analyzers/
│   │   ├── visual_analyze.py     # Vision analysis (frame extraction + AI)
│   │   ├── audio_transcribe.py   # Groq Whisper → local Whisper fallback
│   │   ├── music_identifier.py   # Shazamio multi-segment recognition
│   │   ├── text_analyzer.py      # Caption / metadata AI analysis
│   │   ├── caption.py            # Instagram caption extractor
│   │   ├── youtube_analyzer.py   # Gemini native YouTube understanding
│   │   └── webpage_analyzer.py   # Multi-strategy web scraper + AI summary
│   ├── instagram/
│   │   ├── instagram_downloader.py  # Instaloader engine (auth/anonymous)
│   │   └── instagram_login.py       # One-time session setup with 2FA
│   ├── scripts/
│   │   └── check_api.py          # Manual probe against a running server
│   ├── utils/
│   │   ├── db_stats.py           # Database statistics
│   │   └── manage_token.py       # API token management
│   ├── config/
│   │   ├── .api_keys.example     # Template for API keys
│   │   ├── openrouter_free_models.json
│   │   └── model_rankings.json   # Persisted provider performance data
│   ├── tests/
│   ├── Dockerfile                # Multi-stage Python 3.12 image
│   ├── docker-compose.yml        # Source build compose config (service: superbrain-api)
│   └── requirements.txt
│
├── shared/
│   ├── group_records.json        # Example signed records tested by server and Android
│   ├── link_ids.json             # Example links that all parts must give the same ID
│   └── make_group_records.py     # Generator for group_records.json
│
├── superbrain-app/               # React Native (Expo SDK 54)
│   ├── App.tsx                   # Navigation + notification handlers
│   ├── scripts/
│   │   └── check-link-ids.mjs    # Verifies JS link IDs against shared/link_ids.json
│   ├── src/
│   │   ├── screens/              # 20 screens (personal, settings, and Groups)
│   │   ├── services/             # api.ts, localDb.ts, groups.ts, groupApi.ts, nativeOutbox.ts, etc.
│   │   ├── components/           # BottomNav, ConfirmDialog, CustomToast, GroupAvatar, OpenCodeSettings, QrCode, UILibrary
│   │   ├── constants/            # categories.ts, icons.ts
│   │   ├── types/index.ts
│   │   └── theme/                # index.ts, colors.ts
│   └── android/                  # Hand-maintained Gradle project (do not run expo prebuild)
│       └── app/src/main/java/com/superbrain/mobile/outbox/
│
├── superbrain-cli/               # Local launcher built from backend/ (no npm package for this fork)
│   ├── bin/superbrain.js
│   └── scripts/build.js
│
└── superbrain-extension/         # Browser extension
```

## Authentication

Personal and server-owner endpoints use an 8-character alphanumeric **Access Token** stored in `TOKEN_FILE` (default: `backend/token.txt`, or `/app/config/token.txt` in Docker).

- Pass the token in the `X-API-Key` header (or as the `?token=` query parameter).
- `verify_token()` compares the token in constant time using `secrets.compare_digest` against `current_token()`, which re-reads `TOKEN_FILE` so token resets take effect across all worker processes.
- `POST /reset/api-token` generates a new token and atomically replaces `TOKEN_FILE`.
- `GET /connect-info` is unauthenticated and returns only `{url, version, name}`. It never returns the Access Token.
- `POST /connect` is deprecated and returns `410 Gone`.

Group protocol routes (`/g/v1/*`) use Ed25519 request and response signatures (`X-SB-Key`, `X-SB-Time`, `X-SB-Sign`) instead of the Access Token. See [GROUPS_PROTOCOL.md](GROUPS_PROTOCOL.md).

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_PATH` | `backend/superbrain.db` | Path to library SQLite database (`/app/data/superbrain.db` in Docker) |
| `GROUPS_DB_PATH` | `<db dir>/groups.db` | Path to groups SQLite database |
| `TOKEN_FILE` | `backend/token.txt` | Path to shared Access Token file (`/app/config/token.txt` in Docker) |
| `GROUPS_KEY_FILE` | `backend/config/server.key` | Ed25519 server identity key for Groups |
| `PUBLIC_ADDRESS_FILE` | `backend/config/public_address` | Public URL written by `start.py` when a tunnel opens |
| `GROUPS_ALLOW_LOCAL` | unset | Set to `1` to allow group hosts to contact private/local addresses (for testing) |
| `ALLOWED_ORIGINS` | empty (`*`) | Comma-separated CORS origins |
| `WORKERS` | `2` (Dockerfile) / `4` (Compose) | Uvicorn worker count |
| `GROQ_API_KEY` | — | Groq API key (also loaded from `config/.api_keys`) |
| `GEMINI_API_KEY` | — | Gemini API key (`GOOGLE_API_KEY` accepted as fallback alias) |
| `OPENROUTER_API_KEY` | — | OpenRouter API key |
| `OPENROUTER_BASE_URL` | `https://openrouter.ai/api/v1` | Override OpenRouter base URL |
| `OPENROUTER_MODEL_OVERRIDE` | — | Override OpenRouter model selection |
| `OPENCODE_API_KEY` | — | OpenCode API key (Zen or Go; choose a model in the app before use) |
| `INSTAGRAM_USERNAME` | — | Optional Instagram account username |
| `INSTAGRAM_PASSWORD` | — | Optional Instagram account password |

The app reads `EXPO_PUBLIC_API_URL` if set; otherwise `superbrain-app/src/services/api.ts` falls back to `http://localhost:5000` until configured in Settings.

> Note: `backend/config_settings.py` exists in the repository but is not imported by `api.py`.

## Complete HTTP API reference

Interactive docs are also served at `http://localhost:5000/docs` (Swagger UI) and `/redoc`.

### Public & health

| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `GET` | `/` | No | API info and metadata |
| `GET` | `/ping` | No | Lightweight liveness check (no DB) |
| `GET` | `/status` | No | Server online status and version |
| `GET` | `/connect-info` | No | `{url, version, name}` for QR setup (never returns the Access Token) |
| `POST` | `/connect` | No | Deprecated; returns `410 Gone` |
| `GET` | `/health` | `X-API-Key` | Health check with database connectivity and document count |
| `GET` | `/router-status` | `X-API-Key` | Live ModelRouter rankings, EMA latency, cooldowns, and fallback order |

### Analysis & retrieval

Posts analyzed only for a group (`in_library = 0`) are excluded from lists, search, stats, and export.

| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `POST` | `/analyze` | `X-API-Key` | Analyze `{url, force?, wait?}`. With `"wait": false`, queues and responds immediately. Private/local URLs are refused. Response includes `X-SuperBrain-Shortcode`, `X-SuperBrain-Save-State`, and `X-SuperBrain-Already-Saved` headers |
| `GET` | `/analysis-status/{shortcode}` | `X-API-Key` | Returns `complete`, `processing`, `queued`, `retry`, or `not_found` (with `authoritative: true` when dropped) |
| `GET` | `/caption` | `X-API-Key` | Extract Instagram caption and metadata (`?url=...`) |
| `GET` | `/cache/{shortcode}` | `X-API-Key` | Retrieve a cached analysis |
| `GET` | `/recent` | `X-API-Key` | List recent analyses (`limit` 1–1000 default 50, `offset` default 0) |
| `GET` | `/sync` | `X-API-Key` | Delta sync (`since` ISO timestamp, `limit` 1–1000 default 500, `offset` default 0) |
| `GET` | `/sync/deleted` | `X-API-Key` | Posts deleted after `since` ISO timestamp |
| `GET` | `/stats` | `X-API-Key` | Database statistics |
| `GET` | `/categories` | `X-API-Key` | All categories with post counts |
| `GET` | `/category/{category}` | `X-API-Key` | Posts in a category (`limit` 1–100 default 20) |
| `GET` | `/search` | `X-API-Key` | Search by comma-separated tags (`tags`, `limit` 1–100 default 20) |
| `PUT` | `/post/{shortcode}` | `X-API-Key` | Update post fields (`category`, `title`, `summary`) |
| `DELETE` | `/post/{shortcode}` | `X-API-Key` | Soft-delete a post and stop any active analysis for it |
| `POST` | `/library` | `X-API-Key` | Save a group post to the personal library without re-running AI |

### Queue

| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `GET` | `/queue-status` | `X-API-Key` | Currently processing items, waiting queue, and available slots (`max_concurrent = 1`) |
| `GET` | `/queue/retry` | `X-API-Key` | Items scheduled for automatic retry |
| `POST` | `/queue/retry/flush` | `X-API-Key` | Promote retry items back to the active queue |
| `DELETE` | `/queue/{shortcode}` | `X-API-Key` | Remove a queued, processing, or retry item (stops active analysis) |

### Collections

| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `GET` | `/collections` | `X-API-Key` | List all collections |
| `POST` | `/collections` | `X-API-Key` | Create or update a collection |
| `PUT` | `/collections/{collection_id}/posts` | `X-API-Key` | Replace a collection's `post_ids` list |
| `DELETE` | `/collections/{collection_id}` | `X-API-Key` | Delete a collection |

### Settings, import/export, and reset

| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `GET` | `/settings/ai-providers` | `X-API-Key` | List configured AI providers |
| `POST` | `/settings/ai-providers` | `X-API-Key` | Set an AI provider API key |
| `DELETE` | `/settings/ai-providers/{provider}` | `X-API-Key` | Delete an AI provider API key |
| `GET` | `/settings/opencode` | `X-API-Key` | OpenCode catalog and current selection (`?plan=zen\|go`, `?refresh=true`) |
| `PUT` | `/settings/opencode` | `X-API-Key` | Choose OpenCode plan, text/vision models, and thinking levels (`text_effort`, `vision_effort`) |
| `GET` | `/settings/instagram` | `X-API-Key` | Get Instagram login status |
| `POST` | `/settings/instagram` | `X-API-Key` | Save Instagram credentials or session ID |
| `DELETE` | `/settings/instagram` | `X-API-Key` | Remove Instagram credentials |
| `GET` | `/export` | `X-API-Key` | Export library (`limit` 1–50000 default 10000, `offset` default 0, `format=json\|zip`) |
| `POST` | `/import` | `X-API-Key` | Import JSON payload (`mode=merge\|replace`) |
| `POST` | `/import/file` | `X-API-Key` | Import JSON or ZIP file upload (`mode=merge\|replace`) |
| `POST` | `/reset/api-token` | `X-API-Key` | Generate a new Access Token in `TOKEN_FILE` |
| `POST` | `/reset/database` | `X-API-Key` | Delete all database data (body must confirm `DELETE_ALL`) |

### Groups (server owner routes)

| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `GET` | `/host` | `X-API-Key` | Server ID, name, address, daily limit, and hosted groups |
| `PUT` | `/host` | `X-API-Key` | Update name, address (empty/null reverts to tunnel address), or `daily_limit` (0–1000) |
| `POST` | `/host/proof` | `X-API-Key` | Sign proof for a member's `host` record (`{group, person}`) |
| `PUT` | `/host/groups/{gid}` | `X-API-Key` | Start hosting a group |
| `DELETE` | `/host/groups/{gid}` | `X-API-Key` | Push pending records to peers and remove local group data (`?force=1` skips peer check) |

### Groups (protocol routes)

Full contract: [GROUPS_PROTOCOL.md](GROUPS_PROTOCOL.md).

| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `GET` | `/g/v1` | None | `{id, name, protocol: 1, time}` |
| `GET` | `/g/v1/blobs/{name}` | None | WebP blob by SHA-256 hash |
| `GET` | `/i` | None | Invite landing page (fragment stays client-side) |
| `POST` | `/g/v1/preview` | Ed25519 (invite key) | Preview group metadata and hosts |
| `POST` | `/g/v1/records` | Ed25519 | Submit 1–50 signed records |
| `PUT` | `/g/v1/blobs` | Ed25519 | Upload a group picture or thumbnail |
| `POST` | `/g/v1/changes` | Ed25519 | Multi-host incremental sync for the phone app |
| `POST` | `/g/v1/sync` | Ed25519 (peer host) | Host-to-host replication (long poll up to 25 s) |

## Queue and analysis behavior

- `max_concurrent = 1` per server; additional requests are queued in `processing_queue`.
- Each analysis has a 20-minute timeout (`ANALYSIS_LIMIT = 20 * 60`).
- Failed queued items retry in 1 hour, up to `MAX_ATTEMPTS = 3` total attempts before being dropped.
- A parent-process watcher (`core/parent_watch.py`) stops child analyses if the parent server dies; deleting a post or queue entry kills the active analysis process.
- Instagram image, speech, music, and text analysis run in parallel.

## Notifications

SuperBrain uses Android notification channels (`superbrain-app/src/services/notificationService.ts` and native `outbox/Notices.kt`).

### Watch Later

Adding a post to the **Watch Later** collection triggers:

| Notification | When | Channel / details |
|---|---|---|
| Instant confirmation | Immediately | `watch-later-urgent` |
| Daily reminder | Once per day, deterministic slot per post (8:00 AM – 9:30 PM, 28 half-hour slots) | `watch-later` |
| Urgent morning alert | 9:00–9:14 AM | `watch-later-urgent`, for deadline-sensitive content |

Reminders include a **Mark as Watched** action button to remove the post from Watch Later and cancel future reminders.

### Other collections

Saving to a non-Watch Later collection posts a confirmation on the `analysis-complete` channel.

### Groups

| Notification | When |
|---|---|
| Saved to a group | After a one-tap share from the Android share sheet, with an **Undo** button |
| New posts and requests | Checked in the background roughly every 15 minutes (via WorkManager, without Firebase) |

Each group can be muted on its detail screen.

## AI Model Router

`backend/core/model_router.py` selects models using an exponential moving average (`EMA_ALPHA = 0.3`) of response latency:

- **Text fallback:** Groq → Gemini → OpenRouter → Ollama
- **Vision fallback:** Gemini → Groq → OpenRouter → Ollama
- **OpenCode:** When a model is selected for text or vision, it is tried first (`OPENCODE_BASE_PRIORITY = -100`) and falls back to the chain above. If a chosen text model fails, the chosen image model writes the summary before falling back further.
- **Cooldowns:** `300 s` (5 min) on generic errors; `1800 s` (30 min) on HTTP 429 rate limits.
- **Dynamic discovery:** OpenRouter free models refresh every 6 hours into `config/openrouter_free_models.json`. They are scored by context length, capabilities, recency and provider trust.
- **Persistence:** Rankings persist in `config/model_rankings.json`.

## Adding an analyzer

1. Create `backend/analyzers/<name>_analyzer.py` returning structured output and calling `get_router()` from `core.model_router`.
2. Wire it into `backend/main.py` and the URL routing logic in `backend/core/link_checker.py` (plus `backend/groups/links.py`, `superbrain-app/src/services/linkId.ts`, and Android `LinkParser.kt` if it introduces a new link ID format; update `shared/link_ids.json`).
3. Handle it in `POST /analyze` inside `backend/api.py`.

## Development checks and tests

Backend tests (run one file at a time; `tests/test_db.py` contains no tests so exit code 5 there is expected; skip `backend/test_backend.py`, which requires a live server):

```bash
cd backend
.venv/bin/python -m pytest tests/test_group_state.py -q
```

Frontend type check and link ID vectors:

```bash
cd superbrain-app
npx tsc --noEmit
node scripts/check-link-ids.mjs
```

Android unit tests and release APK (JDK 17):

```bash
cd superbrain-app/android
./gradlew :app:testDebugUnitTest :app:assembleRelease
```

Formatting/linting for the app uses Biome (`npx biome check`). `superbrain-app/package.json` does not define `lint` or `test` scripts.

## Related documentation

- [QUICKSTART.md](QUICKSTART.md)
- [DEPLOYMENT.md](DEPLOYMENT.md)
- [GROUPS_DESIGN.md](GROUPS_DESIGN.md)
- [GROUPS_PROTOCOL.md](GROUPS_PROTOCOL.md)
- [CODEMAPS/INDEX.md](CODEMAPS/INDEX.md)
- [ARCHITECTURE_DIAGRAMS.md](ARCHITECTURE_DIAGRAMS.md)
