# Quick Reference

Compact lookup for the SuperBrain stack, databases, endpoints, AI routing, and dev commands. For full details, see [TECHNICAL_REFERENCE.md](TECHNICAL_REFERENCE.md).

## Stack

| Layer | Technology |
|---|---|
| Backend | Python 3.12 (Docker) / 3.10+ (local), FastAPI, Uvicorn |
| Databases | SQLite (WAL mode): `superbrain.db` and `groups.db` |
| Mobile | React Native 0.81.5, React 19.1, Expo SDK 54, TypeScript 5.9 |
| Native Android | Kotlin outbox (`android/app/src/main/java/com/superbrain/mobile/outbox/`), app ID `com.superbrain.groups` |
| AI Providers | Groq, Gemini, OpenRouter, OpenCode (Zen/Go), Ollama |
| Media & Web | OpenCV, Pillow, Shazamio, Whisper (Groq API / local), Instaloader, Instagrapi, BeautifulSoup4, Trafilatura, Newspaper4k |
| Crypto (Groups) | Ed25519 via `cryptography` (server) and native Android code (app) |

## Authentication

- **Personal & owner routes:** 8-character alphanumeric Access Token in `backend/token.txt` (or `TOKEN_FILE`, `/app/config/token.txt` in Docker). Send in `X-API-Key` header or `?token=` query param.
- **Groups protocol routes (`/g/v1/*`):** Ed25519 signatures via `X-SB-Key`, `X-SB-Time`, `X-SB-Sign` (except unsigned `GET /g/v1`, `GET /g/v1/blobs/{name}`, `GET /i`). See [GROUPS_PROTOCOL.md](GROUPS_PROTOCOL.md).
- **`/connect-info`:** Unauthenticated, returns `{url, version, name}` only (no token).
- **`POST /connect`:** Deprecated (`410 Gone`).

## Databases

### `superbrain.db` (`backend/core/database.py`)

| Table | Purpose |
|---|---|
| `analyses` | Saved posts (`shortcode` PK, `url`, `content_type`, `title`, `summary`, `tags`, `music`, `category`, `is_hidden`, `in_library`, `ai_original`, `private_source`) |
| `processing_queue` | Background jobs (`queued`, `processing`, `retry`, `claim`, `force`, `group_only`, `anonymous`, `original_only`) |
| `collections` | Folders with JSON `post_ids` (default: `default_watch_later`) |
| `group_jobs` | Links awaiting analysis for hosted groups |
| `share_links` | Cached resolution for `instagram.com/share/...` URLs |
| `deleted_log` | Soft-delete timestamps for `/sync/deleted` |

Indexes: `idx_analyses_category`, `idx_analyses_analyzed_at`, `idx_analyses_content_type`, `idx_queue_status`, `idx_queue_position`, `idx_queue_retry`, `idx_deleted_log_at`.

### `groups.db` (`backend/groups/store.py`)

Tables: `meta`, `groups`, `records`, `undos`, `dropped`, `undone`, `posts`, `blobs`, `blob_refs`, `peers`, `pending`, `hits`, `runs`, `skips`. See [CODEMAPS/DATABASE.md](CODEMAPS/DATABASE.md).

## Link ID format

| Type | Format |
|---|---|
| Instagram | Original shortcode |
| YouTube | `YT_<11-char video id>` |
| Web page | `WP_<sha256(url)[:16]>` |

Shared test vectors: `shared/link_ids.json`.

## Key endpoints

Full table in [TECHNICAL_REFERENCE.md](TECHNICAL_REFERENCE.md#complete-http-api-reference).

- Public: `GET /`, `GET /ping`, `GET /status`, `GET /connect-info`
- Analysis: `POST /analyze`, `GET /analysis-status/{shortcode}`, `GET /caption`, `GET /cache/{shortcode}`
- Reading/sync: `GET /recent`, `GET /sync`, `GET /sync/deleted`, `GET /stats`, `GET /categories`, `GET /category/{category}`, `GET /search?tags=...`
- Posts/collections: `PUT/DELETE /post/{shortcode}`, `POST /library`, `GET/POST /collections`, `PUT /collections/{id}/posts`, `DELETE /collections/{id}`
- Queue: `GET /queue-status`, `GET /queue/retry`, `POST /queue/retry/flush`, `DELETE /queue/{shortcode}`
- Settings/data: `/settings/ai-providers`, `/settings/opencode`, `/settings/instagram`, `GET /export`, `POST /import`, `POST /import/file`, `POST /reset/api-token`, `POST /reset/database`
- Groups (owner): `GET/PUT /host`, `POST /host/proof`, `PUT/DELETE /host/groups/{gid}`
- Groups (protocol): `GET /g/v1`, `GET /g/v1/blobs/{name}`, `PUT /g/v1/blobs`, `POST /g/v1/preview`, `POST /g/v1/records`, `POST /g/v1/changes`, `POST /g/v1/sync`, `GET /i`

## AI Model Router (`backend/core/model_router.py`)

- **Text:** (OpenCode if chosen) → Groq → Gemini → OpenRouter → Ollama
- **Vision:** (OpenCode if chosen) → Gemini → Groq → OpenRouter → Ollama
- **Transcription:** Groq Whisper API → Local OpenAI Whisper
- **YouTube:** Gemini native URL understanding
- **EMA smoothing:** `α = 0.3`
- **Cooldowns:** 5 min (generic error), 30 min (HTTP 429)
- **OpenRouter free model refresh:** every 6 hours
- **Queue limits:** `max_concurrent = 1`, `ANALYSIS_LIMIT = 20 min`, `MAX_ATTEMPTS = 3`

## Common commands

```bash
# Run prebuilt Docker image
docker run -d --name superbrain --restart unless-stopped \
  -p 5000:5000 \
  -v superbrain-data:/app/data -v superbrain-config:/app/config \
  -v superbrain-static:/app/static \
  -e GEMINI_API_KEY=your_key_here \
  ghcr.io/shashwanthn/superbrain-server:latest
docker exec superbrain cat /app/config/token.txt

# Build & run from source with Compose
cd backend && cp .env.example .env && docker compose up -d --build

# Run CLI launcher from clone (no npm package for this fork)
cd superbrain-cli && npm run build && node bin/superbrain.js

# Backend tests (one file at a time; skip test_backend.py)
cd backend && .venv/bin/python -m pytest tests/<file> -q

# App type check and link ID check
cd superbrain-app && npx tsc --noEmit && node scripts/check-link-ids.mjs

# Android unit tests and release APK (JDK 17; never run expo prebuild)
cd superbrain-app/android && ./gradlew :app:testDebugUnitTest :app:assembleRelease
```

## Links

- Fork: [ShashwanthN/superbrain](https://github.com/ShashwanthN/superbrain)
- Releases / APK: [releases](https://github.com/ShashwanthN/superbrain/releases)
- Security advisories: [report privately](https://github.com/ShashwanthN/superbrain/security/advisories/new)
- Docs index: [README.md](README.md)
