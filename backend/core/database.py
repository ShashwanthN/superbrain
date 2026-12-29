#!/usr/bin/env python3
"""
SQLite Database Manager for SuperBrain
Handles caching and retrieval of Instagram analysis results
Self-hosted, zero-config, file-based database
"""

import sqlite3
import json
import os
from pathlib import Path
from datetime import datetime

from core.process_lock import ProcessLock, claim_is_alive, lock_dir, new_claim

# What the owner sees. Posts analysed only for a group are not in the library.
VISIBLE = "in_library = 1 AND (is_hidden IS NULL OR is_hidden = 0)"

# Database file path can be overridden for Docker deployments
DB_PATH = Path(os.getenv("DATABASE_PATH", str(Path(__file__).resolve().parent.parent / 'superbrain.db')))


class Database:
    """SQLite database manager with caching functionality"""

    def __init__(self):
        self.db_path = DB_PATH
        self._conn = None
        # Set in an analysis process: it may only write while it holds this claim
        self.claim = None
        self._connect()

    def _connect(self):
        try:
            self._locks = lock_dir(self.db_path)
            # Server processes start together; one at a time creates or migrates
            with ProcessLock(self._locks / "schema.lock"):
                self._conn = sqlite3.connect(str(self.db_path), check_same_thread=False, timeout=30)
                self._conn.row_factory = sqlite3.Row
                # WAL mode for better concurrent read performance
                self._conn.execute("PRAGMA journal_mode=WAL")
                self._conn.execute("PRAGMA foreign_keys=ON")
                self._create_tables()
            print(f"[OK] Connected to SQLite database: {self.db_path}")
        except Exception as e:
            print(f"[WARNING] SQLite connection failed: {e}")
            self._conn = None

    def _create_tables(self):
        self._conn.executescript("""
            CREATE TABLE IF NOT EXISTS analyses (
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
                tags                TEXT,
                music               TEXT,
                category            TEXT,
                visual_analysis     TEXT,
                audio_transcription TEXT,
                text_analysis       TEXT
            );

            CREATE TABLE IF NOT EXISTS processing_queue (
                shortcode   TEXT PRIMARY KEY,
                url         TEXT,
                status      TEXT DEFAULT 'queued',
                position    INTEGER,
                added_at    TEXT,
                started_at  TEXT,
                updated_at  TEXT
            );

            CREATE INDEX IF NOT EXISTS idx_analyses_category    ON analyses (category);
            CREATE INDEX IF NOT EXISTS idx_analyses_analyzed_at ON analyses (analyzed_at DESC);
            CREATE INDEX IF NOT EXISTS idx_queue_status         ON processing_queue (status);
            CREATE INDEX IF NOT EXISTS idx_queue_position       ON processing_queue (position);
        """)
        self._conn.commit()

        # Migration: add content_type to databases that predate this column
        try:
            self._conn.execute("ALTER TABLE analyses ADD COLUMN content_type TEXT DEFAULT 'instagram'")
            self._conn.commit()
        except sqlite3.OperationalError:
            pass  # Column already exists – expected on most runs

        # Migration: add thumbnail column
        try:
            self._conn.execute("ALTER TABLE analyses ADD COLUMN thumbnail TEXT DEFAULT ''")
            self._conn.commit()
        except sqlite3.OperationalError:
            pass

        # Migration: the separate hub is gone; groups are hosted by this server
        self._drop_hub_link()

        # Migration: add retry columns to processing_queue
        for _col, _dflt in [
            ("retry_after",  "TEXT"),
            ("attempts",     "INTEGER DEFAULT 0"),
            ("reason",       "TEXT"),
            ("content_type", "TEXT"),
            ("claim",        "TEXT"),                # who is analysing it
            ("force",        "INTEGER DEFAULT 0"),   # redo a cached post
            ("group_only",   "INTEGER DEFAULT 0"),   # only a group asked for it
            ("anonymous",    "INTEGER DEFAULT 0"),   # without the owner's logins
            ("original_only", "INTEGER DEFAULT 0"),  # keep the owner's text, save ai_original
        ]:
            try:
                self._conn.execute(
                    f"ALTER TABLE processing_queue ADD COLUMN {_col} {_dflt}"
                )
                self._conn.commit()
            except sqlite3.OperationalError:
                pass  # already exists

        try:
            self._conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_queue_retry ON processing_queue (status, retry_after)"
            )
            self._conn.commit()
        except sqlite3.OperationalError:
            pass

        # Create content_type index only after the column is guaranteed to exist
        try:
            self._conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_analyses_content_type ON analyses (content_type)"
            )
            self._conn.commit()
        except sqlite3.OperationalError:
            pass

        # Migration: add is_hidden for soft-delete support
        try:
            self._conn.execute("ALTER TABLE analyses ADD COLUMN is_hidden INTEGER DEFAULT 0")
            self._conn.commit()
        except sqlite3.OperationalError:
            pass

        # Migration: "in my library". Everything saved so far is.
        try:
            self._conn.execute("ALTER TABLE analyses ADD COLUMN in_library INTEGER DEFAULT 1")
            self._conn.commit()
        except sqlite3.OperationalError:
            pass

        # Migration: the AI's text as it was before the owner edited it.
        # NULL: never edited. '': edited before it was kept, so unknown.
        columns = {r["name"] for r in self._conn.execute("PRAGMA table_info(analyses)")}
        if "ai_original" not in columns:
            # One transaction: a crash must not leave the column without the marks
            self._conn.execute("BEGIN IMMEDIATE")
            self._conn.execute("ALTER TABLE analyses ADD COLUMN ai_original TEXT")
            self._conn.execute("UPDATE analyses SET ai_original = '' WHERE updated_at > analyzed_at")
            self._conn.commit()

        # Where Instagram's share links lead, which only Instagram knows
        self._conn.execute("""
            CREATE TABLE IF NOT EXISTS share_links (
                url  TEXT PRIMARY KEY,
                post TEXT NOT NULL
            )
        """)
        self._conn.commit()

        # Links the groups hosted here want analysed (groups/analysis.py)
        self._conn.executescript("""
            CREATE TABLE IF NOT EXISTS group_jobs (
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
        """)
        self._conn.commit()

        # Migration: whether an analysis may hold what only the owner's login
        # can see, or came from elsewhere. NULL: from before this was noted.
        try:
            self._conn.execute("ALTER TABLE analyses ADD COLUMN private_source INTEGER")
            self._conn.commit()
        except sqlite3.OperationalError:
            pass

        # Collections table
        self._conn.executescript("""
            CREATE TABLE IF NOT EXISTS collections (
                id          TEXT PRIMARY KEY,
                name        TEXT NOT NULL,
                icon        TEXT DEFAULT '📁',
                post_ids    TEXT DEFAULT '[]',
                created_at  TEXT,
                updated_at  TEXT
            );
        """)
        self._conn.commit()
        # Seed default Watch Later if missing
        cur = self._conn.cursor()
        cur.execute("SELECT id FROM collections WHERE id = 'default_watch_later'")
        if cur.fetchone() is None:
            now = datetime.utcnow().isoformat()
            self._conn.execute(
                "INSERT INTO collections (id, name, icon, post_ids, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
                ('default_watch_later', 'Watch Later', 'time', '[]', now, now)
            )
            self._conn.commit()

        # Migration: normalize Watch Later icon to Ionicons-safe name
        try:
            self._conn.execute(
                "UPDATE collections SET icon = 'time' WHERE id = 'default_watch_later' AND (icon IS NULL OR icon = '' OR icon = '⏰' OR icon = 'clock')"
            )
            self._conn.commit()
        except sqlite3.OperationalError:
            pass

        # Deleted-log table — tracks when posts are soft-deleted so the
        # mobile app can sync deletions via /sync/deleted.
        self._conn.executescript("""
            CREATE TABLE IF NOT EXISTS deleted_log (
                shortcode   TEXT PRIMARY KEY,
                deleted_at  TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_deleted_log_at ON deleted_log (deleted_at);
        """)
        self._conn.commit()

    def _drop_hub_link(self):
        """Rename what stays, and drop the hub's keys and jobs."""
        columns = {r["name"] for r in self._conn.execute("PRAGMA table_info(processing_queue)")}
        if "hub_only" not in columns:
            return
        self._conn.execute("PRAGMA secure_delete = ON")  # the hubs' keys
        self._conn.execute("BEGIN IMMEDIATE")
        self._conn.execute("DELETE FROM processing_queue WHERE hub_only = 1")
        self._conn.execute("ALTER TABLE processing_queue RENAME COLUMN hub_only TO group_only")
        self._conn.execute("DROP TABLE IF EXISTS hub_links")
        self._conn.execute("DROP TABLE IF EXISTS hub_jobs")
        self._conn.commit()

    # ------------------------------------------------------------------
    # Helpers
    # ------------------------------------------------------------------

    # Columns safe to send to the mobile app (excludes heavy analysis blobs)
    LIGHT_COLUMNS = (
        "shortcode, url, username, content_type, analyzed_at, updated_at, "
        "post_date, likes, thumbnail, title, summary, tags, music, category, is_hidden"
    )

    def _row_to_dict(self, row):
        if row is None:
            return None
        d = dict(row)
        if d.get('tags'):
            try:
                d['tags'] = json.loads(d['tags'])
            except Exception:
                d['tags'] = []
        else:
            d['tags'] = []
        return d

    def _public_rows(self, rows):
        """Rows for an API reply, without the bookkeeping columns."""
        posts = [self._row_to_dict(r) for r in rows]
        for post in posts:
            post.pop("in_library", None)
            post.pop("ai_original", None)
            post.pop("private_source", None)
        return posts
    
    # ------------------------------------------------------------------
    # Connection
    # ------------------------------------------------------------------

    def is_connected(self):
        return self._conn is not None

    # ------------------------------------------------------------------
    # Cache / Analyses
    # ------------------------------------------------------------------

    def check_cache(self, shortcode):
        """Return cached analysis dict or None."""
        if not self.is_connected():
            return None
        try:
            cur = self._conn.cursor()
            cur.execute("SELECT * FROM analyses WHERE shortcode = ?", (shortcode,))
            return self._row_to_dict(cur.fetchone())
        except Exception as e:
            print(f"[WARNING]  Cache lookup error: {e}")
            return None

    def save_analysis(self, shortcode, url, username, title, summary, tags, music, category,
                      visual_analysis="", audio_transcription="", text_analysis="",
                      likes=0, post_date=None, content_type="instagram", thumbnail="",
                      ai_original=None):
        """Insert or update an analysis record. Returns True on success.

        With self.claim set, nothing is saved once the claim is lost (the post
        was deleted or the link handed to another process).

        A new record is in the library unless only a group asked for it. A redo
        made to learn the AI's original text only fills in ai_original.
        """
        if not self.is_connected():
            print("[WARNING] Database not connected. Analysis not saved.")
            return False
        try:
            print(f"📝 Saving to database with shortcode: {shortcode}")
            now = datetime.utcnow().isoformat()
            tags_json = json.dumps(tags if isinstance(tags, list) else tags.split())
            # Only Instagram is fetched with a login
            private = int(content_type == "instagram" and os.environ.get("SUPERBRAIN_ANONYMOUS") != "1")

            written = self._conn.execute("""
                UPDATE analyses SET ai_original = ?, private_source = ?
                WHERE shortcode = ? AND EXISTS (SELECT 1 FROM processing_queue
                    WHERE shortcode = ? AND original_only = 1 AND claim = ?)
            """, (json.dumps({"title": title, "summary": summary, "tags": tags_json,
                              "category": category}),
                  private, shortcode, shortcode, self.claim)).rowcount
            written = written or self._conn.execute("""
                INSERT INTO analyses
                    (shortcode, url, username, content_type, analyzed_at, updated_at, post_date, likes,
                     thumbnail, title, summary, tags, music, category,
                     visual_analysis, audio_transcription, text_analysis, ai_original, private_source,
                     in_library)
                SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                    NOT EXISTS (SELECT 1 FROM processing_queue WHERE shortcode = ? AND group_only = 1)
                WHERE ? IS NULL OR EXISTS
                    (SELECT 1 FROM processing_queue WHERE shortcode = ? AND claim = ?)
                ON CONFLICT(shortcode) DO UPDATE SET
                    url                 = excluded.url,
                    username            = excluded.username,
                    content_type        = excluded.content_type,
                    analyzed_at         = excluded.analyzed_at,
                    updated_at          = excluded.updated_at,
                    post_date           = excluded.post_date,
                    likes               = excluded.likes,
                    thumbnail           = excluded.thumbnail,
                    title               = excluded.title,
                    summary             = excluded.summary,
                    tags                = excluded.tags,
                    music               = excluded.music,
                    category            = excluded.category,
                    visual_analysis     = excluded.visual_analysis,
                    audio_transcription = excluded.audio_transcription,
                    text_analysis       = excluded.text_analysis,
                    ai_original         = excluded.ai_original,
                    private_source      = excluded.private_source,
                    in_library          = MAX(analyses.in_library, excluded.in_library)
            """, (shortcode, url, username, content_type, now, now, post_date, likes,
                  thumbnail, title, summary, tags_json, music, category,
                  visual_analysis, audio_transcription, text_analysis, ai_original, private,
                  shortcode, self.claim, shortcode, self.claim)).rowcount
            if written and self.claim:
                # The redo is done, even if this process stops before the row is removed
                self._conn.execute(
                    "UPDATE processing_queue SET force = 0 WHERE shortcode = ? AND claim = ?",
                    (shortcode, self.claim)
                )
            self._conn.commit()
            if not written:
                print(f"[WARNING]  Analysis was cancelled, not saved ({shortcode})")
                return False
            print(f"[OK] Analysis saved to database ({shortcode})")
            return True
        except Exception as e:
            print(f"[WARNING]  Error saving to database: {e}")
            import traceback
            traceback.print_exc()
            return False
    
    def get_recent(self, limit=10):
        """Return the most recently analysed posts (excludes soft-deleted)."""
        if not self.is_connected():
            return []
        try:
            cur = self._conn.cursor()
            cur.execute(
                f"SELECT * FROM analyses WHERE {VISIBLE} ORDER BY analyzed_at DESC LIMIT ?", (limit,)
            )
            return self._public_rows(cur.fetchall())
        except Exception as e:
            print(f"[WARNING]  Error retrieving recent: {e}")
            return []

    def get_recent_light(self, limit=50, offset=0):
        """Return recent posts with only UI-essential fields (no analysis blobs)."""
        if not self.is_connected():
            return []
        try:
            cur = self._conn.cursor()
            cur.execute(
                f"SELECT {self.LIGHT_COLUMNS} FROM analyses "
                f"WHERE {VISIBLE} "
                "ORDER BY analyzed_at DESC LIMIT ? OFFSET ?",
                (limit, offset)
            )
            return [self._row_to_dict(r) for r in cur.fetchall()]
        except Exception as e:
            print(f"[WARNING]  Error retrieving recent (light): {e}")
            return []

    def get_posts_since(self, updated_after: str, limit=1000, offset=0):
        """Return posts updated after the given ISO timestamp (delta sync).
        Includes soft-deleted posts so the app knows to hide them."""
        if not self.is_connected():
            return []
        try:
            cur = self._conn.cursor()
            cur.execute(
                f"SELECT {self.LIGHT_COLUMNS} FROM analyses "
                "WHERE updated_at > ? AND in_library = 1 "
                "ORDER BY updated_at ASC, shortcode ASC LIMIT ? OFFSET ?",
                (updated_after, limit, offset)
            )
            return [self._row_to_dict(r) for r in cur.fetchall()]
        except Exception as e:
            print(f"[WARNING]  Error getting posts since {updated_after}: {e}")
            return []

    def get_deleted_since(self, since: str):
        """Return shortcodes of posts deleted after the given ISO timestamp."""
        if not self.is_connected():
            return []
        try:
            cur = self._conn.cursor()
            cur.execute(
                "SELECT shortcode, deleted_at FROM deleted_log WHERE deleted_at > ? ORDER BY deleted_at ASC",
                (since,)
            )
            return [{"shortcode": r["shortcode"], "deleted_at": r["deleted_at"]} for r in cur.fetchall()]
        except Exception as e:
            print(f"[WARNING]  Error getting deleted since {since}: {e}")
            return []

    def get_total_count(self):
        """Return total number of visible (non-hidden) posts."""
        if not self.is_connected():
            return 0
        try:
            cur = self._conn.cursor()
            cur.execute(f"SELECT COUNT(*) FROM analyses WHERE {VISIBLE}")
            return cur.fetchone()[0]
        except Exception as e:
            print(f"[WARNING]  Error getting total count: {e}")
            return 0

    def get_by_category(self, category, limit=20):
        """Return all analyses for a given category (excludes soft-deleted)."""
        if not self.is_connected():
            return []
        try:
            cur = self._conn.cursor()
            cur.execute(
                f"SELECT * FROM analyses WHERE category = ? AND {VISIBLE} ORDER BY analyzed_at DESC LIMIT ?",
                (category, limit)
            )
            return self._public_rows(cur.fetchall())
        except Exception as e:
            print(f"[WARNING]  Error retrieving by category: {e}")
            return []

    def search_tags(self, tags, limit=20):
        """
        Search analyses by one or more tags (case-insensitive substring match
        against the JSON-encoded tags column).

        Args:
            tags: str or list[str]
            limit: int
        """
        if not self.is_connected():
            return []
        try:
            if isinstance(tags, str):
                tags = [tags]
            cur = self._conn.cursor()
            conditions = " OR ".join(["LOWER(tags) LIKE ?" for _ in tags])
            params = [f"%{t.lower()}%" for t in tags] + [limit]
            cur.execute(
                f"SELECT * FROM analyses WHERE ({conditions}) AND {VISIBLE} ORDER BY analyzed_at DESC LIMIT ?",
                params
            )
            return self._public_rows(cur.fetchall())
        except Exception as e:
            print(f"[WARNING]  Error searching tags: {e}")
            return []

    def get_stats(self):
        """Return basic statistics about the database."""
        if not self.is_connected():
            return {
                "document_count": 0,
                "total_posts": 0,
                "total_collections": 0,
                "storage_mb": 0,
                "categories": {},
                "capacity_used": "N/A",
            }
        try:
            cur = self._conn.cursor()

            cur.execute(f"SELECT COUNT(*) FROM analyses WHERE {VISIBLE}")
            total = cur.fetchone()[0]

            cur.execute("SELECT COUNT(*) FROM collections")
            total_collections = cur.fetchone()[0]

            cur.execute(
                "SELECT COALESCE(category,'Uncategorized') as cat, COUNT(*) as cnt "
                f"FROM analyses WHERE {VISIBLE} GROUP BY cat"
            )
            category_counts = {r["cat"]: r["cnt"] for r in cur.fetchall()}

            storage_bytes = self.db_path.stat().st_size if self.db_path.exists() else 0
            storage_mb = round(storage_bytes / (1024 * 1024), 2)

            return {
                "document_count": total,
                "total_posts": total,
                "total_collections": total_collections,
                "storage_mb": storage_mb,
                "categories": category_counts,
                "capacity_used": "N/A (local SQLite)"
            }
        except Exception as e:
            print(f"[WARNING]  Error getting stats: {e}")
            return {
                "document_count": 0,
                "total_posts": 0,
                "total_collections": 0,
                "storage_mb": 0,
                "categories": {},
                "capacity_used": "N/A",
            }

    def get_all_posts(self, limit: int = 50000, offset: int = 0) -> list:
        """Return all posts for export (excludes soft-deleted)."""
        if not self.is_connected():
            return []
        try:
            cur = self._conn.cursor()
            cur.execute(
                f"SELECT * FROM analyses WHERE {VISIBLE} ORDER BY analyzed_at DESC LIMIT ? OFFSET ?",
                (limit, offset)
            )
            posts = [self._row_to_dict(r) for r in cur.fetchall()]
            for post in posts:
                post.pop("in_library", None)  # ai_original stays, so import keeps edits known
                post.pop("private_source", None)
            return posts
        except Exception as e:
            print(f"[WARNING]  Error getting all posts for export: {e}")
            return []

    def get_all_collections(self) -> list:
        """Return all collections for export."""
        if not self.is_connected():
            return []
        try:
            cur = self._conn.cursor()
            cur.execute("SELECT * FROM collections ORDER BY created_at DESC")
            return [self._row_to_dict(r) for r in cur.fetchall()]
        except Exception as e:
            print(f"[WARNING]  Error getting collections for export: {e}")
            return []

    def close(self):
        if self._conn:
            self._conn.close()
            self._conn = None
    
    # ==================== RETRY QUEUE ====================

    def queue_for_retry(self, shortcode: str, url: str, content_type: str,
                        reason: str, retry_hours: float = 24.0, claim: str = None) -> bool:
        """
        Schedule an item to be retried after `retry_hours` from now.
        Sets status='retry' and populates retry_after, reason, content_type.
        With a claim (or self.claim), does nothing once that claim is lost.
        Returns True on success.
        """
        if not self.is_connected():
            return False
        claim = claim or self.claim
        try:
            from datetime import timezone, timedelta
            now      = datetime.utcnow()
            retry_at = (now + timedelta(hours=retry_hours)).isoformat()
            now_str  = now.isoformat()

            # Get current attempts count
            cur = self._conn.cursor()
            cur.execute(
                "SELECT attempts FROM processing_queue WHERE shortcode = ?", (shortcode,)
            )
            row = cur.fetchone()
            attempts = (row["attempts"] or 0) + 1 if row else 1

            written = self._conn.execute("""
                INSERT INTO processing_queue
                    (shortcode, url, content_type, status, position,
                     added_at, updated_at, retry_after, attempts, reason)
                SELECT ?, ?, ?, 'retry', 0, ?, ?, ?, ?, ?
                WHERE ? IS NULL OR EXISTS
                    (SELECT 1 FROM processing_queue WHERE shortcode = ? AND claim = ?)
                ON CONFLICT(shortcode) DO UPDATE SET
                    url          = excluded.url,
                    content_type = excluded.content_type,
                    status       = 'retry',
                    updated_at   = excluded.updated_at,
                    retry_after  = excluded.retry_after,
                    attempts     = excluded.attempts,
                    reason       = excluded.reason
            """, (shortcode, url, content_type, now_str, now_str,
                  retry_at, attempts, reason, claim, shortcode, claim)).rowcount
            self._conn.commit()
            if not written:
                return False
            print(f"⏰ Queued for retry in {retry_hours:.0f}h: {shortcode} ({reason})")
            return True
        except Exception as e:
            print(f"[WARNING]  Error queuing for retry: {e}")
            return False

    def get_retry_ready(self):
        """Return retry items whose retry_after time has passed."""
        if not self.is_connected():
            return []
        try:
            now = datetime.utcnow().isoformat()
            cur = self._conn.cursor()
            cur.execute("""
                SELECT shortcode, url, content_type, reason, attempts, retry_after
                FROM processing_queue
                WHERE status = 'retry' AND retry_after <= ? AND group_only = 0
                ORDER BY retry_after
            """, (now,))
            return [
                {
                    "shortcode":    r["shortcode"],
                    "url":          r["url"],
                    "content_type": r["content_type"],
                    "reason":       r["reason"],
                    "attempts":     r["attempts"],
                    "retry_after":  r["retry_after"],
                }
                for r in cur.fetchall()
            ]
        except Exception as e:
            print(f"[WARNING]  Error getting retry-ready items: {e}")
            return []

    def get_retry_queue(self):
        """Return all items currently awaiting retry (status='retry')."""
        if not self.is_connected():
            return []
        try:
            cur = self._conn.cursor()
            cur.execute("""
                SELECT shortcode, url, content_type, reason, attempts,
                       retry_after, added_at
                FROM processing_queue
                WHERE status = 'retry' AND group_only = 0
                ORDER BY retry_after
            """)
            return [dict(r) for r in cur.fetchall()]
        except Exception as e:
            print(f"[WARNING]  Error getting retry queue: {e}")
            return []

    # ==================== QUEUE MANAGEMENT ====================

    def add_to_queue(self, shortcode, url, force=False):
        """Add a personal save to the processing queue. Returns its position (1-based), or -1 on error."""
        if not self.is_connected():
            return -1
        try:
            self.claim_for_owner(shortcode, force)
            cur = self._conn.cursor()
            cur.execute(
                "SELECT status, position FROM processing_queue WHERE shortcode = ?", (shortcode,)
            )
            existing = cur.fetchone()
            if existing:
                if existing["status"] == "queued":
                    if force:
                        self.require_reanalysis(shortcode)
                    return existing["position"]
                if existing["status"] == "processing":
                    return 0

            now = datetime.utcnow().isoformat()
            written = self._conn.execute("""
                INSERT INTO processing_queue
                    (shortcode, url, status, position, added_at, updated_at, force)
                VALUES (?, ?, 'queued',
                    (SELECT COALESCE(MAX(position), 0) + 1 FROM processing_queue
                     WHERE status = 'queued' AND group_only = 0),
                    ?, ?, ?)
                ON CONFLICT(shortcode) DO UPDATE SET
                    url        = excluded.url,
                    status     = 'queued',
                    position   = excluded.position,
                    updated_at = excluded.updated_at,
                    claim      = NULL,
                    force      = MAX(processing_queue.force, excluded.force),
                    group_only = 0,
                    anonymous  = 0,
                    original_only = 0
                WHERE processing_queue.status != 'processing'
            """, (shortcode, url, now, now, int(force))).rowcount
            self._conn.commit()
            if not written:
                return 0
            return self.get_queue_item(shortcode)["position"]
        except Exception as e:
            print(f"[WARNING]  Error adding to queue: {e}")
            return -1

    def next_queued(self):
        """The item to analyse next, or None. Personal saves, then own group links, then others'."""
        if not self.is_connected():
            return None
        try:
            row = self._conn.execute(
                "SELECT shortcode, url FROM processing_queue "
                "WHERE status = 'queued' ORDER BY group_only, anonymous, position LIMIT 1"
            ).fetchone()
            return dict(row) if row else None
        except Exception as e:
            print(f"[WARNING]  Error getting the next item: {e}")
            return None

    def get_queue(self):
        """Return the owner's queued items ordered by position."""
        if not self.is_connected():
            return []
        try:
            cur = self._conn.cursor()
            cur.execute(
                "SELECT shortcode, url, position FROM processing_queue "
                "WHERE status = 'queued' AND group_only = 0 ORDER BY position"
            )
            return [
                {"shortcode": r["shortcode"], "url": r["url"], "position": r["position"]}
                for r in cur.fetchall()
            ]
        except Exception as e:
            print(f"[WARNING]  Error getting queue: {e}")
            return []

    def get_processing(self, include_group=False):
        """Return list of shortcodes currently being processed."""
        if not self.is_connected():
            return []
        try:
            cur = self._conn.cursor()
            cur.execute(
                "SELECT shortcode FROM processing_queue WHERE status = 'processing' AND (? OR group_only = 0)",
                (int(include_group),)
            )
            return [r["shortcode"] for r in cur.fetchall()]
        except Exception as e:
            print(f"[WARNING]  Error getting processing items: {e}")
            return []

    def require_reanalysis(self, shortcode):
        """Make a waiting item redo the analysis even though a result is cached."""
        self._conn.execute(
            "UPDATE processing_queue SET force = 1 WHERE shortcode = ? AND status != 'processing'",
            (shortcode,)
        )
        self._conn.commit()

    def mark_processing(self, shortcode, url, max_concurrent=1, force=False, queued_only=False):
        """
        Atomically claim a processing slot for `shortcode`, creating the row if
        it was never queued (unless `queued_only`). Returns the claim string, or
        None if all slots are taken (including when this shortcode already holds
        one). Without `queued_only` it is a personal save claiming it.
        """
        if not self.is_connected():
            return None
        try:
            now = datetime.utcnow().isoformat()
            claim = new_claim(self._locks)
            # A single statement, so the capacity check and the claim can't be
            # split by another thread or process.
            claimed = self._conn.execute("""
                INSERT INTO processing_queue
                    (shortcode, url, status, position, added_at, started_at, updated_at, claim, force)
                SELECT ?, ?, 'processing', 0, ?, ?, ?, ?, ?
                WHERE (SELECT COUNT(*) FROM processing_queue WHERE status = 'processing') < ?
                  AND (NOT ? OR EXISTS
                      (SELECT 1 FROM processing_queue WHERE shortcode = ? AND status = 'queued'))
                ON CONFLICT(shortcode) DO UPDATE SET
                    status     = 'processing',
                    started_at = excluded.started_at,
                    updated_at = excluded.updated_at,
                    claim      = excluded.claim,
                    force      = MAX(processing_queue.force, excluded.force),
                    group_only = CASE WHEN ? THEN processing_queue.group_only ELSE 0 END,
                    anonymous  = CASE WHEN ? THEN processing_queue.anonymous ELSE 0 END,
                    original_only = CASE WHEN ? THEN processing_queue.original_only ELSE 0 END
                WHERE processing_queue.status != 'processing'
            """, (shortcode, url, now, now, now, claim, int(force), max_concurrent,
                  int(queued_only), shortcode, int(queued_only), int(queued_only),
                  int(queued_only))).rowcount
            self._conn.commit()
            return claim if claimed > 0 else None
        except Exception as e:
            print(f"[WARNING]  Error marking as processing: {e}")
            return None

    def holds_claim(self, shortcode, claim):
        """False once the row is gone or claimed afresh."""
        try:
            return self._conn.execute(
                "SELECT 1 FROM processing_queue WHERE shortcode = ? AND claim = ?",
                (shortcode, claim)
            ).fetchone() is not None
        except Exception as e:
            print(f"[WARNING]  Error checking claim: {e}")
            return True  # don't stop an analysis over a passing database error

    def get_queue_item(self, shortcode):
        """Return the queue row for `shortcode` (any status), or None."""
        if not self.is_connected():
            return None
        try:
            cur = self._conn.cursor()
            cur.execute("SELECT * FROM processing_queue WHERE shortcode = ?", (shortcode,))
            row = cur.fetchone()
            return dict(row) if row else None
        except Exception as e:
            print(f"[WARNING]  Error getting queue item: {e}")
            return None

    def remove_from_queue(self, shortcode, claim=None):
        """Remove an item from the queue and compact positions.

        With a claim, only the row that claim still holds is removed.
        """
        if not self.is_connected():
            return False
        try:
            self._conn.execute(
                "DELETE FROM processing_queue WHERE shortcode = ? AND (? IS NULL OR claim = ?)",
                (shortcode, claim, claim)
            )
            self._conn.commit()

            self._renumber_queue("position")
            return True
        except Exception as e:
            print(f"[WARNING]  Error removing from queue: {e}")
            return False

    def recover_interrupted_items(self):
        """
        Move items stuck in 'processing' back to 'queued' when the process that
        claimed them is gone (e.g. after a crash).
        Returns the number of items recovered.
        """
        if not self.is_connected():
            return 0
        try:
            now = datetime.utcnow().isoformat()
            cur = self._conn.cursor()
            cur.execute("SELECT shortcode, claim FROM processing_queue WHERE status = 'processing'")
            count = 0
            for row in cur.fetchall():
                if claim_is_alive(self._locks, row["claim"]):
                    continue
                count += self._conn.execute("""
                    UPDATE processing_queue
                    SET status = 'queued', claim = NULL, updated_at = ?
                    WHERE shortcode = ? AND status = 'processing' AND claim IS ?
                """, (now, row["shortcode"], row["claim"])).rowcount
            self._conn.commit()
            if not count:
                return 0

            self._renumber_queue("added_at")

            print(f"[RECOVERED] Recovered {count} interrupted items")
            return count
        except Exception as e:
            print(f"[WARNING]  Error recovering items: {e}")
            return 0
    
    def _renumber_queue(self, order):
        """Count positions from 1, personal saves and group links each on their own."""
        for group_only in (0, 1):
            rows = self._conn.execute(
                "SELECT shortcode FROM processing_queue "
                f"WHERE status = 'queued' AND group_only = ? ORDER BY {order}", (group_only,)
            ).fetchall()
            for idx, item in enumerate(rows, 1):
                self._conn.execute(
                    "UPDATE processing_queue SET position = ? WHERE shortcode = ?",
                    (idx, item["shortcode"])
                )
        self._conn.commit()

    # ------------------------------------------------------------------
    # My library
    # ------------------------------------------------------------------

    def claim_for_owner(self, shortcode, force=False):
        """The owner wants this link: a waiting or running group row for it becomes theirs.

        A running redo that only learns the AI's original is left alone unless
        the owner forces a new analysis, so it can't replace their edited text.
        """
        with self._conn:
            self._conn.execute("""
                UPDATE processing_queue SET
                    position = CASE WHEN group_only = 1 AND status = 'queued'
                        THEN (SELECT COALESCE(MAX(position), 0) + 1 FROM processing_queue
                              WHERE status = 'queued' AND group_only = 0)
                        ELSE position END,
                    force = CASE WHEN ? AND (status != 'processing' OR group_only = 1)
                        THEN 1 ELSE force END,
                    group_only = 0,
                    anonymous = 0,
                    original_only = 0
                WHERE shortcode = ? AND (? OR original_only = 0
                    OR NOT EXISTS (SELECT 1 FROM analyses WHERE shortcode = ?))
            """, (int(force), shortcode, int(force), shortcode))

    def is_saved(self, shortcode):
        """Whether the owner has this link: in the library, or still being analysed for it."""
        return self._conn.execute(
            "SELECT EXISTS (SELECT 1 FROM analyses "
            "               WHERE shortcode = ? AND in_library = 1 AND is_hidden = 0) "
            "OR EXISTS (SELECT 1 FROM processing_queue WHERE shortcode = ? AND group_only = 0)",
            (shortcode, shortcode)
        ).fetchone()[0] == 1

    def save_to_library(self, shortcode, force=False):
        """A personal save: claim any group row, and mark an analysis we already have."""
        self.claim_for_owner(shortcode, force)  # first, so a result saved now is marked too
        now = datetime.utcnow().isoformat()
        with self._conn:
            # analyzed_at too: the feed lists newest first, and this is new to it
            self._conn.execute(
                "UPDATE analyses SET in_library = 1, analyzed_at = ?, updated_at = ? "
                "WHERE shortcode = ? AND in_library = 0", (now, now, shortcode)
            )

    def add_library_post(self, shortcode, url, title, summary, tags, category,
                         content_type, thumbnail):
        """Add a post that needs no analysis. False if the server already has it."""
        now = datetime.utcnow().isoformat()
        unknown = not summary  # a group post that was never analysed
        with self._conn:
            added = self._conn.execute("""
                INSERT INTO analyses
                    (shortcode, url, username, content_type, analyzed_at, updated_at, thumbnail,
                     title, summary, tags, music, category, visual_analysis,
                     audio_transcription, text_analysis, ai_original, private_source, in_library)
                VALUES (?, ?, '', ?, ?, ?, ?, ?, ?, ?, '', ?, '', '', '', ?, 1, 1)
                ON CONFLICT(shortcode) DO NOTHING
            """, (shortcode, url, content_type, now, now, thumbnail, title, summary,
                  json.dumps(tags), category, "" if unknown else None)).rowcount
            if added:
                # A group row already waiting or running must not replace this text
                self._conn.execute(
                    "UPDATE processing_queue SET original_only = 1, "
                    "force = CASE WHEN ? THEN 1 ELSE force END "
                    "WHERE shortcode = ? AND group_only = 1", (int(unknown), shortcode)
                )
                self._conn.execute("DELETE FROM deleted_log WHERE shortcode = ?", (shortcode,))
        return bool(added)

    # ------------------------------------------------------------------
    # Groups hosted here: links to analyse. These raise on database errors.
    # ------------------------------------------------------------------

    def opened_share(self, url):
        """The post a share link was found to lead to, or None if it was never opened."""
        row = self._conn.execute("SELECT post FROM share_links WHERE url = ?", (url,)).fetchone()
        return row["post"] if row else None

    def remember_share(self, url, post):
        with self._conn:
            self._conn.execute("INSERT OR REPLACE INTO share_links VALUES (?, ?)", (url, post))

    def group_jobs(self):
        return [dict(r) for r in self._conn.execute("SELECT * FROM group_jobs ORDER BY gid, link_id")]

    def add_group_job(self, gid, link_id, url, own):
        with self._conn:
            self._conn.execute("INSERT OR IGNORE INTO group_jobs (gid, link_id, url, own) VALUES (?, ?, ?, ?)",
                               (gid, link_id, url, int(own)))

    def update_group_job(self, gid, link_id, **fields):
        names = ", ".join(f"{k} = ?" for k in fields)
        with self._conn:
            self._conn.execute(f"UPDATE group_jobs SET {names} WHERE gid = ? AND link_id = ?",
                               (*fields.values(), gid, link_id))

    def remove_group_job(self, gid, link_id):
        with self._conn:
            self._conn.execute("DELETE FROM group_jobs WHERE gid = ? AND link_id = ?", (gid, link_id))

    def drop_group_jobs(self, gid):
        """Forget a group's jobs and stop the analyses nobody else wants."""
        with self._conn:
            self._conn.execute("DELETE FROM group_jobs WHERE gid = ?", (gid,))
        self.drop_orphan_group_rows(running=True)

    def queue_is_idle(self):
        return self._conn.execute(
            "SELECT 1 FROM processing_queue WHERE status IN ('queued', 'processing') LIMIT 1"
        ).fetchone() is None

    def add_group_row(self, gid, link_id, shortcode, url):
        """Queue a group's link, unless it is queued already, has failed or needs no analysis.

        With a cached post whose original text is unknown, the run only learns it.
        """
        now = datetime.utcnow().isoformat()
        with self._conn:
            self._conn.execute("""
                INSERT INTO processing_queue
                    (shortcode, url, status, position, added_at, updated_at,
                     group_only, anonymous, original_only, force)
                SELECT ?, ?, 'queued',
                    (SELECT COALESCE(MAX(position), 0) + 1 FROM processing_queue
                     WHERE status = 'queued' AND group_only = 1),
                    ?, ?, 1,
                    NOT EXISTS (SELECT 1 FROM group_jobs WHERE shortcode = ? AND own = 1),
                    had, had
                FROM (SELECT EXISTS (SELECT 1 FROM analyses WHERE shortcode = ?) AS had)
                WHERE EXISTS (SELECT 1 FROM group_jobs
                        WHERE gid = ? AND link_id = ? AND fail_reason IS NULL)
                  AND NOT EXISTS (SELECT 1 FROM analyses
                        WHERE shortcode = ? AND ai_original IS NOT '')
                ON CONFLICT(shortcode) DO NOTHING
            """, (shortcode, url, now, now, shortcode, shortcode, gid, link_id, shortcode))

    def mark_anonymous_group_rows(self):
        """The owner's logins are only for links the owner shared."""
        with self._conn:
            self._conn.execute("""
                UPDATE processing_queue SET anonymous = NOT EXISTS
                    (SELECT 1 FROM group_jobs j WHERE j.shortcode = processing_queue.shortcode AND j.own = 1)
                WHERE group_only = 1 AND status != 'processing'
            """)

    def fail_group_row(self, shortcode, reason, retry_after, claim=None, transient=False):
        """A group-only analysis failed: it leaves the queue, its jobs carry the failure.

        False if the row is not group-only (the owner saved the link meanwhile)
        or no longer held by `claim`.
        """
        with self._conn:
            if not self._conn.execute(
                "DELETE FROM processing_queue WHERE shortcode = ? AND group_only = 1 "
                "AND (? IS NULL OR claim = ?)", (shortcode, claim, claim)
            ).rowcount:
                return False
            self._set_group_failure(shortcode, reason, retry_after, transient)
        return True

    def fail_group_jobs(self, shortcode, reason, retry_after, transient=False):
        """The owner's own analysis failed. Only their links are marked failed in a group."""
        with self._conn:
            self._conn.execute(
                "UPDATE group_jobs SET fail_reason = ?, retry_after = ?, transient = (? OR own = 0) "
                "WHERE shortcode = ?", (reason, retry_after, int(transient), shortcode))

    def _set_group_failure(self, shortcode, reason, retry_after, transient):
        self._conn.execute(
            "UPDATE group_jobs SET fail_reason = ?, retry_after = ?, transient = ? WHERE shortcode = ?",
            (reason, retry_after, int(transient), shortcode))

    def drop_orphan_group_rows(self, running=False):
        """Remove group-only rows whose job is gone. Running ones finish, unless `running`."""
        orphans = ("group_only = 1 AND NOT EXISTS "
                   "(SELECT 1 FROM group_jobs j WHERE j.shortcode = processing_queue.shortcode)")
        if not running:
            orphans += " AND status != 'processing'"
        if self._conn.execute(f"SELECT 1 FROM processing_queue WHERE {orphans}").fetchone():
            with self._conn:
                self._conn.execute(f"DELETE FROM processing_queue WHERE {orphans}")

    def group_content(self, shortcode):
        """The AI's text for a group, and whether it is only for the owner's own links."""
        content = self.ai_content(shortcode)
        if content:
            post = self.check_cache(shortcode)
            private = post["private_source"]
            content["private"] = private == 1 or (private is None and content["content_type"] == "instagram")
        return content

    def ai_content(self, shortcode):
        """The AI's own text for a post, which is all a group may see, or None if unknown."""
        post = self.check_cache(shortcode)
        if not post:
            return None
        original = post.get("ai_original")
        text = post
        if original is not None:  # edited since, or unknown
            try:
                text = json.loads(original)
                if isinstance(text.get("tags"), str):
                    text["tags"] = json.loads(text["tags"] or "[]")
            except (ValueError, AttributeError):
                return None
        return {
            "title": text.get("title") or "",
            "summary": text.get("summary") or "",
            "tags": [str(t) for t in text.get("tags") or []],
            "category": text.get("category") or "other",
            "content_type": post.get("content_type") or "instagram",
            "thumbnail": post.get("thumbnail") or "",
        }

    # ------------------------------------------------------------------
    # Post management
    # ------------------------------------------------------------------

    def delete_post(self, shortcode):
        """Soft-delete a post (is_hidden=1). Data kept for re-add reuse. Returns True if updated."""
        if not self.is_connected():
            return False
        try:
            now = datetime.utcnow().isoformat()
            cur = self._conn.execute(
                "UPDATE analyses SET is_hidden = 1, updated_at = ? WHERE shortcode = ? AND in_library = 1",
                (now, shortcode)
            )
            if cur.rowcount > 0:
                # Record in deleted_log so mobile app can sync deletions
                self._conn.execute(
                    "INSERT OR REPLACE INTO deleted_log (shortcode, deleted_at) VALUES (?, ?)",
                    (shortcode, now)
                )
            self._conn.commit()
            return cur.rowcount > 0
        except Exception as e:
            print(f"[WARNING]  Error soft-deleting post: {e}")
            return False

    def restore_post(self, shortcode):
        """Restore a soft-deleted post (is_hidden=0). Returns True if updated."""
        if not self.is_connected():
            return False
        try:
            cur = self._conn.execute(
                "UPDATE analyses SET is_hidden = 0, updated_at = ? WHERE shortcode = ?",
                (datetime.utcnow().isoformat(), shortcode)
            )
            # Or a phone that had not synced the deletion would still apply it
            self._conn.execute("DELETE FROM deleted_log WHERE shortcode = ?", (shortcode,))
            self._conn.commit()
            return cur.rowcount > 0
        except Exception as e:
            print(f"[WARNING]  Error restoring post: {e}")
            return False

    def update_post(self, shortcode, updates):
        """
        Update specific fields of a post.

        Args:
            shortcode: Instagram post shortcode
            updates: dict of allowed fields (category, title, summary)

        Returns:
            bool: True if updated
        """
        if not self.is_connected():
            return False
        try:
            updates["updated_at"] = datetime.utcnow().isoformat()
            set_clause = ", ".join(f"{k} = ?" for k in updates)
            values = list(updates.values()) + [shortcode]
            cur = self._conn.execute(
                # The right-hand sides see the row as it was: keep the AI's text once
                "UPDATE analyses SET ai_original = COALESCE(ai_original, json_object("
                "'title', title, 'summary', summary, 'tags', tags, 'category', category)), "
                f"{set_clause} WHERE shortcode = ? AND in_library = 1", values
            )
            self._conn.commit()
            if cur.rowcount == 0:
                print(f"[WARNING]  Post not found: {shortcode}")
                return False
            print(f"[OK] Updated post: {shortcode}")
            return True
        except Exception as e:
            print(f"[WARNING]  Error updating post: {e}")
            return False

    # ------------------------------------------------------------------
    # Collections
    # ------------------------------------------------------------------

    def _collection_row_to_dict(self, row):
        if row is None:
            return None
        d = dict(row)
        try:
            d['post_ids'] = json.loads(d.get('post_ids') or '[]')
        except Exception:
            d['post_ids'] = []
        return d

    def get_collections(self):
        """Return all collections ordered by created_at."""
        if not self.is_connected():
            return []
        try:
            cur = self._conn.cursor()
            cur.execute("SELECT * FROM collections ORDER BY created_at ASC")
            return [self._collection_row_to_dict(r) for r in cur.fetchall()]
        except Exception as e:
            print(f"[WARNING]  Error getting collections: {e}")
            return []

    def get_collection(self, collection_id):
        """Return a single collection by id."""
        if not self.is_connected():
            return None
        try:
            cur = self._conn.cursor()
            cur.execute("SELECT * FROM collections WHERE id = ?", (collection_id,))
            return self._collection_row_to_dict(cur.fetchone())
        except Exception as e:
            print(f"[WARNING]  Error getting collection: {e}")
            return None

    def upsert_collection(self, collection_id, name, icon, post_ids, created_at=None, updated_at=None):
        """Insert or fully replace a collection. Returns the saved dict."""
        if not self.is_connected():
            return None
        try:
            now = datetime.utcnow().isoformat()
            self._conn.execute("""
                INSERT INTO collections (id, name, icon, post_ids, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    name       = excluded.name,
                    icon       = excluded.icon,
                    post_ids   = excluded.post_ids,
                    updated_at = excluded.updated_at
            """, (
                collection_id, name, icon,
                json.dumps(post_ids if isinstance(post_ids, list) else []),
                created_at or now, updated_at or now
            ))
            self._conn.commit()
            return self.get_collection(collection_id)
        except Exception as e:
            print(f"[WARNING]  Error upserting collection: {e}")
            return None

    def update_collection_posts(self, collection_id, post_ids):
        """Replace the post_ids list for a collection."""
        if not self.is_connected():
            return False
        try:
            now = datetime.utcnow().isoformat()
            cur = self._conn.execute(
                "UPDATE collections SET post_ids = ?, updated_at = ? WHERE id = ?",
                (json.dumps(post_ids), now, collection_id)
            )
            self._conn.commit()
            return cur.rowcount > 0
        except Exception as e:
            print(f"[WARNING]  Error updating collection posts: {e}")
            return False

    def delete_collection(self, collection_id):
        """Delete a collection. Returns True if deleted."""
        if not self.is_connected():
            return False
        try:
            cur = self._conn.execute("DELETE FROM collections WHERE id = ?", (collection_id,))
            self._conn.commit()
            return cur.rowcount > 0
        except Exception as e:
            print(f"[WARNING]  Error deleting collection: {e}")
            return False


# ------------------------------------------------------------------
# Singleton accessor
# ------------------------------------------------------------------

_db_instance = None


def get_db():
    """Get or create the shared Database instance."""
    global _db_instance
    if _db_instance is None:
        _db_instance = Database()
    return _db_instance
