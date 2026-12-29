# Database Codemap

**Last Updated:** 2026-12-28
**Database:** SQLite (file-based, self-hosted)

## Database Files

- **Library database:** `backend/superbrain.db` (override with `DATABASE_PATH`)
- **Groups database:** `backend/groups.db` (override with `GROUPS_DB_PATH`; defaults to the same directory as `superbrain.db`)
- **Type:** SQLite with WAL mode for concurrent reads
- **Features:** Foreign keys enabled on `superbrain.db`, `PRAGMA secure_delete=ON` on `groups.db`, automatic schema creation and migrations

## Library Database Tables (`superbrain.db`)

### 1. Analyses Table

Stores analyzed content from Instagram, YouTube, and webpages.

```sql
CREATE TABLE analyses (
    shortcode           TEXT PRIMARY KEY,
    url                 TEXT,
    username            TEXT,
    content_type        TEXT DEFAULT 'instagram',
    analyzed_at         TEXT,
    updated_at          TEXT,
    post_date           TEXT,
    likes               INTEGER DEFAULT 0,
    thumbnail           TEXT DEFAULT '',
    title               TEXT,
    summary             TEXT,
    tags                TEXT,          -- JSON array
    music               TEXT,
    category            TEXT,
    visual_analysis     TEXT,
    audio_transcription TEXT,
    text_analysis       TEXT,
    is_hidden           INTEGER DEFAULT 0, -- soft delete
    in_library          INTEGER DEFAULT 1, -- 0: analysed only for a group
    ai_original         TEXT,          -- AI text before the owner's edits ('': unknown)
    private_source      INTEGER        -- 1: may contain login-only content; NULL: unknown
);
```

**Indexes:**
- `idx_analyses_category` - Category lookups
- `idx_analyses_analyzed_at` - Recent posts sorting
- `idx_analyses_content_type` - Content type filtering

### 2. Processing Queue Table

Manages pending and processing analyses.

```sql
CREATE TABLE processing_queue (
    shortcode   TEXT PRIMARY KEY,
    url         TEXT,
    status      TEXT DEFAULT 'queued',  -- queued, processing, retry
    position    INTEGER,
    added_at    TEXT,
    started_at  TEXT,
    updated_at  TEXT,
    retry_after TEXT,     -- for retry items
    attempts    INTEGER DEFAULT 0,
    reason      TEXT,     -- why retry is needed
    content_type TEXT,
    claim         TEXT,                -- which process is analysing it
    force         INTEGER DEFAULT 0,   -- redo a post that already has a result
    group_only    INTEGER DEFAULT 0,   -- 1: only a group asked for it
    anonymous     INTEGER DEFAULT 0,   -- 1: run without the owner's logins
    original_only INTEGER DEFAULT 0    -- 1: keep owner's text, save ai_original only
);
```

**Indexes:**
- `idx_queue_status` - Status filtering
- `idx_queue_position` - Queue ordering
- `idx_queue_retry` - Retry scheduling

### 3. Collections Table

User-created collections for organizing saved posts.

```sql
CREATE TABLE collections (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    icon        TEXT DEFAULT '📁',
    post_ids    TEXT DEFAULT '[]',  -- JSON array of shortcodes
    created_at  TEXT,
    updated_at  TEXT
);
```

**Default Collection:**
- `default_watch_later` - Auto-created "Watch Later" collection

### 4. Group Jobs Table

Links that groups hosted by this server need analysed (managed by `backend/groups/analysis.py`).

```sql
CREATE TABLE group_jobs (
    gid         TEXT,
    link_id     TEXT,
    url         TEXT,
    shortcode   TEXT,
    own         INTEGER DEFAULT 0,
    fail_reason TEXT,
    transient   INTEGER DEFAULT 0,
    retry_after INTEGER,
    PRIMARY KEY (gid, link_id)
);
```

### 5. Share Links Table

Which post an Instagram share link (`instagram.com/share/…`) leads to, so that Instagram is asked only once.

```sql
CREATE TABLE share_links (
    url  TEXT PRIMARY KEY,
    post TEXT NOT NULL
);
```

### 6. Deleted Log Table

Tracks when personal posts are soft-deleted so the mobile app can sync deletions via `/sync/deleted`.

```sql
CREATE TABLE deleted_log (
    shortcode   TEXT PRIMARY KEY,
    deleted_at  TEXT
);
```

**Index:**
- `idx_deleted_log_at` - Deletion timestamp sorting

## Groups Database Tables (`groups.db`)

Managed by `backend/groups/store.py` (`SCHEMA`). Stored records are kept verbatim as received.

| Table | Purpose |
|---|---|
| `meta` | Key-value settings (`instance`, `seq`, `name`, `address`, `daily_limit`) |
| `groups` | Hosted groups (`gid`, `version`, `sig`, cached `view`, `view_seq`, `deleted`, `count`, `caught_up`, `synced_at`) |
| `records` | Valid signed records (`gid`, `id`, `kind`, `author`, `t`, `link`, `p`, `s`, `seq`, `source`) |
| `undos` | Links `share` IDs to `undo` record IDs per group |
| `dropped` | Record IDs permanently dropped (author's own undo or `forget`), refused if seen again |
| `undone` | Shares marked undone with change sequence (`gid`, `share`, `seq`) |
| `posts` | Derived post view per link (`gid`, `link`, `body`, `status`, `seq`, `updated`, `waiting_since`) |
| `blobs` | Group pictures and thumbnails (`hash`, `data`, `added`) |
| `blob_refs` | Maps group records to referenced blob hashes (`gid`, `record`, `hash`) |
| `peers` | Per-group replication state for each peer host (`pulled`, `pushed`, `taken`, `working`, `heard`) |
| `pending` | Records from peer hosts dated more than 10 minutes in the future (held up to a day) |
| `hits` | Rate-limit counters (`bucket`, `count`, `ends`) |
| `runs` | Timestamps of analyses started for other members' links (daily limit) |
| `skips` | Temporary cooldowns for links that failed transiently or came from private sources |

**Indexes:**
- `idx_records_seq`, `idx_records_kind`, `idx_records_link`, `idx_records_author` on `records`
- `idx_undone_seq` on `undone`
- `idx_posts_seq` on `posts`
- `idx_blob_refs` on `blob_refs`

## Database Operations

### Analyses

```python
# Save analysis
db.save_analysis(
    shortcode, url, username, title, summary,
    tags, music, category, visual_analysis,
    audio_transcription, text_analysis, content_type,
    thumbnail, post_date, likes
)

# Check cache
db.check_cache(shortcode) -> dict or None

# Get recent
db.get_recent(limit) -> List[dict]

# Get by category
db.get_by_category(category, limit) -> List[dict]

# Search by tags
db.search_tags(tags, limit) -> List[dict]

# Get stats
db.get_stats() -> {document_count, storage_mb, categories, capacity_used}

# Delete (soft)
db.delete_post(shortcode) -> bool

# Restore soft-deleted
db.restore_post(shortcode) -> bool

# Update post
db.update_post(shortcode, updates) -> bool
```

### Queue Operations

```python
# Add to queue
db.add_to_queue(shortcode, url, force=False) -> position

# Get queue
db.get_queue() -> List[dict]

# Get processing
db.get_processing() -> List[str]

# Claim a processing slot (None if none is free). The claim is needed to save or retry
db.mark_processing(shortcode, url, max_concurrent=1, force=False, queued_only=False) -> str | None

# Get one row, whatever its status
db.get_queue_item(shortcode) -> dict | None

# Remove from queue
db.remove_from_queue(shortcode, claim=None)

# Get retry queue
db.get_retry_queue() -> List[dict]

# Queue for retry
db.queue_for_retry(shortcode, url, content_type, reason, retry_hours)

# Get retry-ready
db.get_retry_ready() -> List[dict]

# Recover interrupted
db.recover_interrupted_items() -> count
```

### Group Jobs (`superbrain.db`)

```python
db.group_jobs() -> List[dict]
db.add_group_job(gid, link_id, url, own)
db.update_group_job(gid, link_id, **fields)
db.remove_group_job(gid, link_id)
db.drop_group_jobs(gid)
db.add_group_row(gid, link_id, shortcode, url)
db.mark_anonymous_group_rows()
db.fail_group_row(shortcode, reason, retry_after, claim=None, transient=False) -> bool
db.fail_group_jobs(shortcode, reason, retry_after, transient=False)
db.drop_orphan_group_rows(running=False)
db.group_content(shortcode) -> dict | None
db.ai_content(shortcode) -> dict | None
```

### Collections

```python
# Get all collections
db.get_collections() -> List[Collection]

# Get single collection
db.get_collection(collection_id) -> Collection or None

# Upsert collection
db.upsert_collection(id, name, icon, post_ids, created_at, updated_at) -> Collection

# Update collection posts
db.update_collection_posts(collection_id, post_ids) -> bool

# Delete collection
db.delete_collection(collection_id) -> bool
```

## Database Connection

```python
# From core/database.py
from core.database import get_db

db = get_db()

# Check connection
if db.is_connected():
    # Perform operations
```

### Connection Parameters
- Database: SQLite (file-based)
- Location: `backend/superbrain.db`
- Mode: WAL (Write-Ahead Logging) for better concurrency
- Thread-safe: Yes (via `check_same_thread=False`)

## Migrations

The library database (`superbrain.db`) applies automatic migrations on startup:

1. **content_type column** - Added for content type support
2. **thumbnail column** - Added for thumbnail storage
3. **retry and group columns** - Added to `processing_queue` (`retry_after`, `attempts`, `reason`, `content_type`, `claim`, `force`, `group_only`, `anonymous`, `original_only`)
4. **is_hidden, in_library, ai_original, private_source columns** - Added to `analyses`
5. **group_jobs and deleted_log tables** - Created if missing; legacy unreleased group tables are dropped and renamed on startup

## Data Flow

```
API Request
    │
    ▼
┌─────────────────┐
│  Check Cache   │ ◄─── Analyses Table
└────────┬────────┘
         │
    ┌────┴────┐
    │         │
    │ Cache   │ No Analysis Needed
    │ Found   │    │
    ▼         ▼    ▼
Return Data  ┌─────────────────┐
              │  Not in Cache   │
              └────────┬────────┘
                       │
                       ▼
              ┌─────────────────┐
              │   Add to Queue │
              │ (processing_queue) │
              └────────┬────────┘
                       │
                       ▼
              ┌─────────────────┐
              │ Background      │
              │ Worker Thread   │
              └────────┬────────┘
                       │
                       ▼
              ┌─────────────────┐
              │ Run Analysis    │
              │ (main.py)       │
              └────────┬────────┘
                       │
                       ▼
              ┌─────────────────┐
              │ Save to Cache   │
              │ (analyses table)│
              └─────────────────┘
```

## Storage Information

- **File Location:** `backend/superbrain.db`
- **Storage Format:** SQLite with WAL mode
- **Capacity:** Limited by disk space (no cloud limits)
- **Backup:** Export via `/export` endpoint to JSON or ZIP

## Related Areas

- [INDEX.md](INDEX.md) - Overall architecture
- [FRONTEND.md](FRONTEND.md) - Frontend details
- [BACKEND.md](BACKEND.md) - Backend details
