# Backend Codemap

**Last Updated:** 2026-12-28
**Location:** `backend/`

## Architecture

```
┌────────────────────────────────────────────────────────────────────────────┐
│                        FASTAPI BACKEND                                     │
├────────────────────────────────────────────────────────────────────────────┤
│                                                                            │
│  ┌────────────────────────────────────────────────────────────────────┐   │
│  │                    API Endpoints (api.py - 2457 lines)             │   │
│  │  /connect  /analyze  /caption  /cache  /recent  /stats  /collections│   │
│  │  /queue  /post  /settings  /import  /export  /reset  /library       │   │
│  │  + groups/routes.py: /host/*  /g/v1/*  /i                          │   │
│  └────────────────────────────────────────────────────────────────────┘   │
│                              │                                             │
│          ┌───────────────────┼───────────────────┐                        │
│          ▼                   ▼                    ▼                        │
│  ┌─────────────┐     ┌─────────────┐     ┌─────────────┐                 │
│  │  superbrain │     │    Queue    │     │  groups.db  │                 │
│  │  (SQLite)   │     │  Manager    │     │  & HostSync │                 │
│  └─────────────┘     └─────────────┘     └─────────────┘                 │
│                              │                                           │
│                              ▼                                           │
│  ┌────────────────────────────────────────────────────────────────────┐   │
│  │              Main Orchestrator (main.py)                           │   │
│  │  1. Download → 2. Visual → 3. Audio → 4. Music+Text              │   │
│  └────────────────────────────────────────────────────────────────────┘   │
│                              │                                           │
│          ┌───────────────────┼───────────────────┐                        │
│          ▼                   ▼                    ▼                        │
│  ┌─────────────┐     ┌─────────────┐     ┌─────────────┐                 │
│  │  Instagram  │     │   YouTube   │     │   Webpage   │                 │
│  │  Downloader │     │   Analyzer  │     │   Analyzer  │                 │
│  └─────────────┘     └─────────────┘     └─────────────┘                 │
│                                                                            │
└────────────────────────────────────────────────────────────────────────────┘
```

## Key Modules

### Core Modules

| Module | Purpose | Location |
|--------|---------|----------|
| `api.py` | FastAPI REST endpoints (43 routes) + queue worker | Root (2457 lines) |
| `main.py` | Content analysis orchestrator | Root |
| `database.py` | SQLite operations (`superbrain.db`) | `core/` |
| `link_checker.py` | URL validation & type detection | `core/` |
| `url_guard.py` | `safe_get`: downloads untrusted URLs, public addresses only | `core/` |
| `model_router.py` | AI model routing | `core/` |
| `opencode.py` | OpenCode provider | `core/` |
| `thumbnails.py` | Small thumbnail copies for groups and `/library` | `core/` |
| `process_lock.py` | Locks between server processes | `core/` |
| `parent_watch.py` | Stops an analysis when its parent server process dies | `core/` |
| `token_file.py` | Reads and writes the shared Access Token file | `core/` |
| `category_manager.py` | Category management | `core/` |

### Groups Hosting (`backend/groups/`)

| Module | Purpose |
|--------|---------|
| `config.py` | Server Ed25519 key (`config/server.key`), name, public address (`config/public_address`), daily limit |
| `records.py` | Ed25519 keys, signatures, origin normalization, record shape validation |
| `links.py` | Offline link IDs and URL checks matching `link_checker.py` without network access |
| `state.py` | Pure functions deriving group membership, hosts, posts, and profiles from records |
| `store.py` | `groups.db` SQLite storage, views, blobs, cursors, rate limits, pending records |
| `images.py` | Group photo and thumbnail validation and WebP encoding |
| `net.py` | Signed requests to peer hosts (public addresses only unless `GROUPS_ALLOW_LOCAL=1`) |
| `sync.py` | `Hosting` and `HostService` background threads for peer record and blob replication |
| `analysis.py` | `Analyser`: turns waiting group links into `group_jobs` and signs `summary` or `failed` records |
| `routes.py` | `Signatures` middleware, `/g/v1/*`, `/i`, and `/host/*` routes |

### Analyzers

| Module | Purpose | AI Service |
|--------|---------|------------|
| `visual_analyze.py` | Video/image analysis | Gemini Vision |
| `audio_transcribe.py` | Audio transcription | Whisper |
| `music_identifier.py` | Music detection | Shazam API |
| `text_analyzer.py` | Text/metadata analysis | Gemini |
| `youtube_analyzer.py` | YouTube video analysis | Gemini |
| `webpage_analyzer.py` | Webpage content extraction | Gemini |
| `caption.py` | Instagram caption fetching | Instaloader |

### Instagram Integration

| Module | Purpose |
|--------|---------|
| `instagram_downloader.py` | Download posts from Instagram |
| `instagram_login.py` | Instagram authentication |

### Utilities

| Module | Purpose |
|--------|---------|
| `utils/manage_token.py` | Token management utilities |
| `utils/db_stats.py` | Database statistics utilities |

## API Endpoints

### Connection & Authentication

```
POST /connect
  - Deprecated; returns 410 Gone

GET /connect-info
  - Unauthenticated: returns { url, version, name } (never returns the Access Token)

POST /reset/api-token
  - Reset API token (requires auth)
  - Returns: { success, new_token, message }
  - Auth: X-API-Key header
```

### Analysis Endpoints

```
POST /analyze
  - Analyze content from URL
  - Body: { url: string, force?: boolean, wait?: boolean }
  - force keeps the old result until the new one is saved
  - wait: false queues the link and answers at once (202, or 200 if cached)
  - Auth: X-API-Key header
  - Returns: { success, cached, data, processing_time }
  - Status codes: 200 (success), 202 (queued for retry), 400 (error), 409 (already processing), 503 (queued)

GET /caption
  - Quick caption fetch
  - Query: { url: string }
  - Auth: X-API-Key header

GET /cache/{shortcode}
  - Check if post is cached
  - Auth: X-API-Key header
```

### Data Retrieval

```
GET /recent
  - Get recent analyses
  - Query: limit (default: 50, max: 1000), offset (default: 0)
  - Auth: X-API-Key header

GET /sync
  - Delta sync since ISO timestamp
  - Query: since, limit (default: 500, max: 1000), offset (default: 0)
  - Auth: X-API-Key header

GET /sync/deleted
  - Soft-deleted posts since ISO timestamp
  - Query: since
  - Auth: X-API-Key header

GET /analysis-status/{shortcode}
  - Returns complete, processing, queued, retry, or not_found (authoritative: true)
  - Auth: X-API-Key header

GET /router-status
  - Live ModelRouter rankings, EMA latency, cooldowns, fallback order
  - Auth: X-API-Key header

GET /stats
  - Database statistics
  - Auth: X-API-Key header

GET /categories
  - Get all categories with post counts
  - Auth: X-API-Key header

GET /category/{category}
  - Get posts by category
  - Query: limit (default: 20)
  - Auth: X-API-Key header

GET /search
  - Search by tags
  - Query: tags (comma-separated), limit
  - Auth: X-API-Key header
```

### Queue Management

```
GET /queue-status
  - Current queue and processing status
  - Auth: X-API-Key header

GET /queue/retry
  - Items scheduled for automatic retry
  - Auth: X-API-Key header

POST /queue/retry/flush
  - Immediately promote retry-ready items
  - Auth: X-API-Key header

DELETE /queue/{shortcode}
  - Remove a queued, processing, or retry item
  - Auth: X-API-Key header
```

### Collections

```
GET /collections
  - Get all collections
  - Auth: X-API-Key header

POST /collections
  - Create/update collection
  - Body: { id, name, icon, post_ids, created_at, updated_at }
  - Auth: X-API-Key header

PUT /collections/{collection_id}/posts
  - Update collection posts
  - Body: { post_ids: string[] }
  - Auth: X-API-Key header

DELETE /collections/{collection_id}
  - Delete collection
  - Auth: X-API-Key header
```

### Posts Management

```
DELETE /post/{shortcode}
  - Delete a post
  - Kills active analysis if running
  - Auth: X-API-Key header

PUT /post/{shortcode}
  - Update post metadata
  - Body: { category?, title?, summary? }
  - Auth: X-API-Key header
```

### Groups

Owner routes (require `X-API-Key`):

```
GET /host
  - This server's ID, name, address, daily limit, and hosted groups

PUT /host
  - Update name, address (empty/null falls back to tunnel address), or daily_limit (0-1000)

POST /host/proof
  - Sign proof for a member's `host` record: { group, person }

PUT /host/groups/{gid}
  - Start hosting a group (new group records, or fetch existing group from peers)

DELETE /host/groups/{gid}
  - Push pending records to peers, then delete local group data (`?force=1` skips peer check)

POST /library
  - Save a group's post into the personal library without running the AI
```

Protocol routes (Ed25519-signed via `X-SB-Key`, `X-SB-Time`, `X-SB-Sign` with signed replies, except the three unsigned routes noted):

```
GET /g/v1
  - Unsigned: { id, name, protocol: 1, time }

GET /g/v1/blobs/{name}
  - Unsigned: WebP picture by hash

GET /i
  - Unsigned: invite landing page (fragment stays client-side)

POST /g/v1/preview
  - Signed with invite key: preview group metadata and hosts

POST /g/v1/records
  - Submit 1 to 50 signed records (person's own, or any author from a peer host)

PUT /g/v1/blobs
  - Upload a picture (members: JPEG/PNG/WebP up to 5 MB, re-encoded to 512 px WebP;
    hosts: WebP up to 1 MB and 1024 px stored unchanged)

POST /g/v1/changes
  - Fetch updated groups, posts (up to 200), undone shares, departures, and asks

POST /g/v1/sync
  - Host-to-host replication (long poll up to 25 s, up to 500 records or 2 MB)
```

Details: [../GROUPS_PROTOCOL.md](../GROUPS_PROTOCOL.md)

### Settings Endpoints

```
GET /settings/ai-providers
  - Get configured AI providers
  - Auth: X-API-Key header

POST /settings/ai-providers
  - Set AI provider API key
  - Body: { provider: string, api_key: string }
  - Auth: X-API-Key header

DELETE /settings/ai-providers/{provider}
  - Delete AI provider key
  - Auth: X-API-Key header

GET /settings/opencode
  - OpenCode catalog and current selection (?plan=zen|go, ?refresh=true)
  - Auth: X-API-Key header

PUT /settings/opencode
  - Choose OpenCode plan, text/vision models, and thinking levels
  - Auth: X-API-Key header

GET /settings/instagram
  - Get Instagram credentials status
  - Auth: X-API-Key header

POST /settings/instagram
  - Set Instagram credentials
  - Body: { username: string, password: string }
  - Auth: X-API-Key header

DELETE /settings/instagram
  - Delete Instagram credentials
  - Auth: X-API-Key header
```

### Import/Export

```
GET /export
  - Export data as JSON or ZIP
  - Query: limit, offset, format (json/zip)
  - Auth: X-API-Key header
  - Returns: JSON or ZIP file

POST /import
  - Import data from JSON
  - Query: mode (merge/replace)
  - Body: { version?, posts[], collections[] }
  - Auth: X-API-Key header

POST /import/file
  - Import data from file (JSON or ZIP)
  - Query: mode (merge/replace)
  - Auth: X-API-Key header
```

### Reset Endpoints

```
POST /reset/database
  - Clear all database data
  - Body: { confirm: "DELETE_ALL" }
  - Auth: X-API-Key header
  - Returns: { success, deleted_count, message }
```

### Health Checks

```
GET /ping
  - Lightweight liveness check (no auth, no DB)
  - Returns: { status: "ok", timestamp }

GET /status
  - Server status (no auth)
  - Returns: { status: "online", version, message }

GET /health
  - Health check with DB connectivity (requires auth)
  - Returns: { status, database, documents, timestamp }

GET /
  - API information (no auth)
  - Returns API metadata and endpoint list
```

## Analysis Pipeline

```
URL Input
    │
    ▼
┌─────────────────┐
│  Link Validator │
│ (link_checker)  │
└────────┬────────┘
         │
    ┌────┴────┐
    │         │
    ▼         ▼
Instagram  YouTube/Webpage
    │         │
    ▼         ▼
Download  Direct Analysis
    │         │
    ▼         ▼
┌─────────────────────────┐
│   Parallel Analysis     │
│                         │
│  • Visual (Gemini)      │──► Images/Videos
│  • Audio (Whisper)      │──► Audio files
│  • Music (Shazam)       │──► Audio files
│  • Text (metadata)      │──► info.txt
└────────────┬────────────┘
             │
             ▼
┌─────────────────────────┐
│  Summary Generation    │
│   (Model Router)       │
└────────────┬────────────┘
             │
             ▼
┌─────────────────────────┐
│   SQLite Cache          │
│   (database.py)         │
└─────────────────────────┘
```

## Access Token System

Personal and owner routes authenticate with an 8-character alphanumeric Access Token:

1. Stored in `TOKEN_FILE` (default `backend/token.txt`, or `/app/config/token.txt` in Docker).
2. Read and written atomically via `core/token_file.py` with `ProcessLock` so multiple workers stay in sync.
3. Sent in the `X-API-Key` header (or `?token=` query parameter) and compared with `secrets.compare_digest`.
4. `POST /reset/api-token` replaces `TOKEN_FILE` across all server processes.

## Queue System

- Single leader queue worker across processes (`core/process_lock.py`)
- `max_concurrent = 1`
- `ANALYSIS_LIMIT = 20 * 60` seconds per analysis
- Failed queued items retry after 1 hour, up to `MAX_ATTEMPTS = 3` total attempts
- Retry-queue drain runs periodically

## Configuration

### Environment Variables
- `DATABASE_PATH` - Path to `superbrain.db` (defaults to `backend/superbrain.db`)
- `GROUPS_DB_PATH` - Path to `groups.db` (defaults to next to `superbrain.db`)
- `TOKEN_FILE` - Path to Access Token file (defaults to `backend/token.txt`; `/app/config/token.txt` in Docker)
- `GROUPS_KEY_FILE` - Path to Ed25519 server key (defaults to `backend/config/server.key`)
- `PUBLIC_ADDRESS_FILE` - Path written by `start.py` with the tunnel's public URL (defaults to `backend/config/public_address`)
- `ALLOWED_ORIGINS` - Comma-separated CORS origins (empty defaults to `*`)
- `GROUPS_ALLOW_LOCAL=1` - Allows contacting private/local host addresses for testing
- API keys via config / `.env` (`GROQ_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `OPENCODE_API_KEY`)

### Key Dependencies
```
fastapi
uvicorn
cryptography
Pillow
requests
instaloader
python-dotenv
pydantic
```

## Authentication

- Token-based authentication via `X-API-Key` header (or `?token=` query parameter)
- Token stored in `TOKEN_FILE` (`backend/token.txt` or `/app/config/token.txt` in Docker)
- Verified in `verify_token()` using constant-time comparison against `current_token()`

## Related Areas

- [INDEX.md](INDEX.md) - Overall architecture
- [FRONTEND.md](FRONTEND.md) - Frontend details
- [DATABASE.md](DATABASE.md) - Data storage
