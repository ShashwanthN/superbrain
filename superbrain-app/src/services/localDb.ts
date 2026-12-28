/**
 * Local SQLite database for SuperBrain (expo-sqlite).
 *
 * Stores posts on the device file system at:
 *   /data/data/<package>/databases/superbrain_local.db
 *
 * This replaces the old AsyncStorage-based cache and has:
 *  • No storage limit (only device disk)
 *  • Instant reads (no JSON parse overhead)
 *  • Proper SQL queries (search, filter, sort)
 *  • Persistence across app restarts — no re-fetch needed
 */

import * as SQLite from 'expo-sqlite';
import { Post } from '../types';
import {
  Group,
  GroupMember,
  GroupPost,
  GroupPostContentType,
  GroupPostRecord,
  GroupPostStatus,
  GroupRequest,
  HubGroupRecord,
  HubRequestRecord,
  Person,
  PostSharer,
} from './hubTypes';
import type { ChangesPlan } from './groupLogic';

const DB_NAME = 'superbrain_local.db';

let _db: Promise<SQLite.SQLiteDatabase> | null = null;

// ─── Database lifecycle ────────────────────────────────────────────

async function openDb(): Promise<SQLite.SQLiteDatabase> {
  const db = await SQLite.openDatabaseAsync(DB_NAME);
  await db.execAsync('PRAGMA journal_mode = WAL;');
  await createTables(db);
  return db;
}

/**
 * Opened once, however many callers ask at the same time. A second handle would share the
 * native connection, and close it for everyone when it is garbage collected.
 */
function getDb(): Promise<SQLite.SQLiteDatabase> {
  if (!_db) {
    _db = openDb().catch(error => {
      _db = null; // try again next time
      throw error;
    });
  }
  return _db;
}

let lastTransaction: Promise<unknown> = Promise.resolve();

/** One at a time: every caller shares one connection, and SQLite can't nest transactions. */
function inTransaction(db: SQLite.SQLiteDatabase, work: () => Promise<void>): Promise<void> {
  const run = lastTransaction.then(() => db.withTransactionAsync(work));
  lastTransaction = run.catch(() => {});
  return run;
}

async function createTables(db: SQLite.SQLiteDatabase): Promise<void> {
  await db.execAsync(`
    CREATE TABLE IF NOT EXISTS posts (
      shortcode     TEXT PRIMARY KEY,
      url           TEXT,
      username      TEXT,
      content_type  TEXT DEFAULT 'instagram',
      analyzed_at   TEXT,
      updated_at    TEXT,
      post_date     TEXT,
      likes         INTEGER DEFAULT 0,
      thumbnail     TEXT DEFAULT '',
      title         TEXT,
      summary       TEXT,
      tags          TEXT DEFAULT '[]',
      music         TEXT,
      category      TEXT
    );

    CREATE TABLE IF NOT EXISTS sync_meta (
      key   TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_posts_analyzed_at ON posts(analyzed_at DESC);
    CREATE INDEX IF NOT EXISTS idx_posts_category    ON posts(category);
    CREATE INDEX IF NOT EXISTS idx_posts_updated_at  ON posts(updated_at);

    CREATE TABLE IF NOT EXISTS hub_groups (
      hub_origin   TEXT NOT NULL,
      group_id     TEXT NOT NULL,
      name         TEXT NOT NULL,
      photo_url    TEXT,
      role         TEXT NOT NULL,
      member_count INTEGER NOT NULL DEFAULT 0,
      owner_json   TEXT NOT NULL,
      created_at   TEXT NOT NULL,
      updated_at   TEXT NOT NULL,
      PRIMARY KEY (hub_origin, group_id)
    );

    CREATE TABLE IF NOT EXISTS hub_group_members (
      hub_origin   TEXT NOT NULL,
      group_id     TEXT NOT NULL,
      user_id      TEXT NOT NULL,
      handle       TEXT,
      name         TEXT NOT NULL,
      photo_url    TEXT,
      role         TEXT NOT NULL,
      joined_at    TEXT NOT NULL,
      PRIMARY KEY (hub_origin, group_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS hub_requests (
      hub_origin   TEXT NOT NULL,
      request_id   TEXT NOT NULL,
      direction    TEXT NOT NULL,
      data_json    TEXT NOT NULL,
      expires_at   TEXT NOT NULL,
      PRIMARY KEY (hub_origin, request_id)
    );

    CREATE TABLE IF NOT EXISTS hub_group_posts (
      hub_origin    TEXT NOT NULL,
      group_id      TEXT NOT NULL,
      post_id       TEXT NOT NULL,
      link_id       TEXT NOT NULL,
      url           TEXT NOT NULL,
      title         TEXT,
      summary       TEXT,
      tags_json     TEXT NOT NULL DEFAULT '[]',
      category      TEXT,
      content_type  TEXT NOT NULL DEFAULT 'webpage',
      thumbnail_url TEXT,
      status        TEXT NOT NULL DEFAULT 'waiting',
      analysed_by   TEXT,
      sharers_json  TEXT NOT NULL DEFAULT '[]',
      created_at    TEXT NOT NULL,
      updated_at    TEXT NOT NULL,
      PRIMARY KEY (hub_origin, group_id, post_id)
    );

    CREATE TABLE IF NOT EXISTS hub_group_cursors (
      hub_origin TEXT NOT NULL,
      group_id   TEXT NOT NULL,
      cursor     INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (hub_origin, group_id)
    );

    CREATE INDEX IF NOT EXISTS idx_hub_groups_origin ON hub_groups(hub_origin);
    CREATE INDEX IF NOT EXISTS idx_hub_requests_dir  ON hub_requests(direction);
    CREATE INDEX IF NOT EXISTS idx_hub_group_posts_group ON hub_group_posts(hub_origin, group_id, created_at DESC);
  `);
}

// ─── Post CRUD ─────────────────────────────────────────────────────

/** Convert a raw DB row into the Post type used by the UI. */
function rowToPost(row: any): Post {
  const post: Post = {
    shortcode: row.shortcode,
    url: row.url ?? '',
    username: row.username ?? '',
    title: row.title ?? '',
    summary: row.summary ?? '',
    tags: [],
    music: row.music ?? '',
    category: row.category ?? '',
    content_type: row.content_type ?? 'instagram',
    thumbnail: row.thumbnail ?? '',
    thumbnail_url: row.thumbnail ?? '',
    likes: row.likes ?? 0,
    post_date: row.post_date ?? undefined,
    analyzed_at: row.analyzed_at ?? undefined,
  };
  // Parse JSON tags
  if (row.tags) {
    try {
      post.tags = typeof row.tags === 'string' ? JSON.parse(row.tags) : row.tags;
    } catch {
      post.tags = [];
    }
  }
  return post;
}

/** Bulk upsert posts from backend sync. */
async function upsertPosts(posts: Post[]): Promise<void> {
  if (posts.length === 0) return;
  const db = await getDb();
  // Use a single transaction for performance
  await inTransaction(db, async () => {
    for (const p of posts) {
      const tagsJson = Array.isArray(p.tags) ? JSON.stringify(p.tags) : (p.tags || '[]');
      await db.runAsync(
        `INSERT OR REPLACE INTO posts
          (shortcode, url, username, content_type, analyzed_at, updated_at,
           post_date, likes, thumbnail, title, summary, tags, music, category)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          p.shortcode,
          p.url ?? '',
          p.username ?? '',
          p.content_type ?? 'instagram',
          p.analyzed_at ?? null,
          (p as any).updated_at ?? null,
          p.post_date ?? null,
          p.likes ?? 0,
          p.thumbnail_url || p.thumbnail || '',
          p.title ?? '',
          p.summary ?? '',
          tagsJson,
          p.music ?? '',
          p.category ?? '',
        ]
      );
    }
  });
}

/** Get all posts ordered by analyzed_at DESC. */
async function getAllPosts(): Promise<Post[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<any>(
    'SELECT * FROM posts ORDER BY analyzed_at DESC'
  );
  return rows.map(rowToPost);
}

/** Get posts by category. */
async function getPostsByCategory(category: string): Promise<Post[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<any>(
    'SELECT * FROM posts WHERE category = ? ORDER BY analyzed_at DESC',
    [category]
  );
  return rows.map(rowToPost);
}

/** Search posts across title, summary, tags. */
async function searchPosts(query: string): Promise<Post[]> {
  const db = await getDb();
  const like = `%${query}%`;
  const rows = await db.getAllAsync<any>(
    `SELECT * FROM posts
     WHERE LOWER(title) LIKE LOWER(?)
        OR LOWER(summary) LIKE LOWER(?)
        OR LOWER(tags) LIKE LOWER(?)
     ORDER BY analyzed_at DESC`,
    [like, like, like]
  );
  return rows.map(rowToPost);
}

/** Delete a single post from local DB. */
async function deletePost(shortcode: string): Promise<void> {
  const db = await getDb();
  await db.runAsync('DELETE FROM posts WHERE shortcode = ?', [shortcode]);
}

/** Delete multiple posts by shortcode. */
async function deletePosts(shortcodes: string[]): Promise<void> {
  if (shortcodes.length === 0) return;
  const db = await getDb();
  await inTransaction(db, async () => {
    for (const sc of shortcodes) {
      await db.runAsync('DELETE FROM posts WHERE shortcode = ?', [sc]);
    }
  });
}

/** Get total post count. */
async function getPostCount(): Promise<number> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ cnt: number }>(
    'SELECT COUNT(*) as cnt FROM posts'
  );
  return row?.cnt ?? 0;
}

/** Get a single post by shortcode. */
async function getPost(shortcode: string): Promise<Post | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<any>(
    'SELECT * FROM posts WHERE shortcode = ?',
    [shortcode]
  );
  return row ? rowToPost(row) : null;
}

/** Update specific fields on a post. */
async function updatePost(
  shortcode: string,
  updates: Partial<Pick<Post, 'title' | 'summary' | 'category'>>
): Promise<void> {
  const db = await getDb();
  const sets: string[] = [];
  const vals: any[] = [];
  if (updates.title !== undefined) { sets.push('title = ?'); vals.push(updates.title); }
  if (updates.summary !== undefined) { sets.push('summary = ?'); vals.push(updates.summary); }
  if (updates.category !== undefined) { sets.push('category = ?'); vals.push(updates.category); }
  if (sets.length === 0) return;
  vals.push(shortcode);
  await db.runAsync(
    `UPDATE posts SET ${sets.join(', ')} WHERE shortcode = ?`,
    vals
  );
}

// ─── Sync metadata ─────────────────────────────────────────────────

async function getLastSyncTime(): Promise<string | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ value: string }>(
    "SELECT value FROM sync_meta WHERE key = 'last_synced_at'"
  );
  return row?.value ?? null;
}

async function setLastSyncTime(isoTimestamp: string): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    "INSERT OR REPLACE INTO sync_meta (key, value) VALUES ('last_synced_at', ?)",
    [isoTimestamp]
  );
}

async function getSyncMeta(key: string): Promise<string | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ value: string }>(
    'SELECT value FROM sync_meta WHERE key = ?',
    [key]
  );
  return row?.value ?? null;
}

async function setSyncMeta(key: string, value: string): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    'INSERT OR REPLACE INTO sync_meta (key, value) VALUES (?, ?)',
    [key, value]
  );
}

// ─── Hub groups, members, and requests ─────────────────────────────

function rowToHubGroup(row: any): HubGroupRecord {
  let owner: Person = { id: '', handle: null, name: 'Unknown', photo_url: null };
  try {
    if (row.owner_json) owner = JSON.parse(row.owner_json);
  } catch {
    // keep fallback
  }
  return {
    hub_origin: row.hub_origin,
    id: row.group_id,
    name: row.name,
    photo_url: row.photo_url ?? null,
    role: row.role === 'owner' ? 'owner' : 'member',
    member_count: Number(row.member_count ?? 0),
    owner,
    created_at: row.created_at ?? '',
  };
}

/** Upsert a list of groups for one hub without deleting others. */
async function upsertHubGroups(hubOrigin: string, groups: Group[]): Promise<void> {
  if (groups.length === 0) return;
  const db = await getDb();
  const now = new Date().toISOString();
  await inTransaction(db, async () => {
    for (const g of groups) {
      await db.runAsync(
        `INSERT OR REPLACE INTO hub_groups
          (hub_origin, group_id, name, photo_url, role, member_count, owner_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          hubOrigin,
          g.id,
          g.name,
          g.photo_url ?? null,
          g.role,
          g.member_count,
          JSON.stringify(g.owner),
          g.created_at,
          now,
        ],
      );
    }
  });
}

/** Replace the full group list for one hub (drops groups you are no longer in). */
async function replaceHubGroups(hubOrigin: string, groups: Group[]): Promise<void> {
  const db = await getDb();
  const now = new Date().toISOString();
  await inTransaction(db, async () => {
    if (groups.length === 0) {
      await db.runAsync('DELETE FROM hub_groups WHERE hub_origin = ?', [hubOrigin]);
      await db.runAsync('DELETE FROM hub_group_members WHERE hub_origin = ?', [hubOrigin]);
      await db.runAsync('DELETE FROM hub_group_posts WHERE hub_origin = ?', [hubOrigin]);
      await db.runAsync('DELETE FROM hub_group_cursors WHERE hub_origin = ?', [hubOrigin]);
      return;
    }
    const ids = new Set(groups.map(g => g.id));
    const existing = await db.getAllAsync<{ group_id: string }>(
      'SELECT group_id FROM hub_groups WHERE hub_origin = ?',
      [hubOrigin],
    );
    for (const row of existing) {
      if (!ids.has(row.group_id)) {
        await db.runAsync(
          'DELETE FROM hub_groups WHERE hub_origin = ? AND group_id = ?',
          [hubOrigin, row.group_id],
        );
        await db.runAsync(
          'DELETE FROM hub_group_members WHERE hub_origin = ? AND group_id = ?',
          [hubOrigin, row.group_id],
        );
        await db.runAsync(
          'DELETE FROM hub_group_posts WHERE hub_origin = ? AND group_id = ?',
          [hubOrigin, row.group_id],
        );
        await db.runAsync(
          'DELETE FROM hub_group_cursors WHERE hub_origin = ? AND group_id = ?',
          [hubOrigin, row.group_id],
        );
      }
    }
    for (const g of groups) {
      await db.runAsync(
        `INSERT OR REPLACE INTO hub_groups
          (hub_origin, group_id, name, photo_url, role, member_count, owner_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          hubOrigin,
          g.id,
          g.name,
          g.photo_url ?? null,
          g.role,
          g.member_count,
          JSON.stringify(g.owner),
          g.created_at,
          now,
        ],
      );
    }
  });
}

async function getHubGroups(hubOrigin?: string): Promise<HubGroupRecord[]> {
  const db = await getDb();
  const rows = hubOrigin
    ? await db.getAllAsync<any>(
        'SELECT * FROM hub_groups WHERE hub_origin = ? ORDER BY LOWER(name) ASC',
        [hubOrigin],
      )
    : await db.getAllAsync<any>(
        'SELECT * FROM hub_groups ORDER BY LOWER(name) ASC',
      );
  return rows.map(rowToHubGroup);
}

async function getHubGroup(hubOrigin: string, groupId: string): Promise<HubGroupRecord | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<any>(
    'SELECT * FROM hub_groups WHERE hub_origin = ? AND group_id = ?',
    [hubOrigin, groupId],
  );
  return row ? rowToHubGroup(row) : null;
}

async function deleteHubGroup(hubOrigin: string, groupId: string): Promise<void> {
  const db = await getDb();
  await inTransaction(db, async () => {
    await db.runAsync(
      'DELETE FROM hub_groups WHERE hub_origin = ? AND group_id = ?',
      [hubOrigin, groupId],
    );
    await db.runAsync(
      'DELETE FROM hub_group_members WHERE hub_origin = ? AND group_id = ?',
      [hubOrigin, groupId],
    );
    await db.runAsync(
      'DELETE FROM hub_group_posts WHERE hub_origin = ? AND group_id = ?',
      [hubOrigin, groupId],
    );
    await db.runAsync(
      'DELETE FROM hub_group_cursors WHERE hub_origin = ? AND group_id = ?',
      [hubOrigin, groupId],
    );
  });
}

async function replaceHubGroupMembers(
  hubOrigin: string,
  groupId: string,
  members: GroupMember[],
): Promise<void> {
  const db = await getDb();
  await inTransaction(db, async () => {
    await db.runAsync(
      'DELETE FROM hub_group_members WHERE hub_origin = ? AND group_id = ?',
      [hubOrigin, groupId],
    );
    for (const m of members) {
      await db.runAsync(
        `INSERT OR REPLACE INTO hub_group_members
          (hub_origin, group_id, user_id, handle, name, photo_url, role, joined_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          hubOrigin,
          groupId,
          m.person.id,
          m.person.handle ?? null,
          m.person.name,
          m.person.photo_url ?? null,
          m.role,
          m.joined_at,
        ],
      );
    }
  });
}

async function getHubGroupMembers(hubOrigin: string, groupId: string): Promise<GroupMember[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<any>(
    `SELECT * FROM hub_group_members
     WHERE hub_origin = ? AND group_id = ?
     ORDER BY CASE WHEN role = 'owner' THEN 0 ELSE 1 END, LOWER(name) ASC`,
    [hubOrigin, groupId],
  );
  return rows.map(row => ({
    person: {
      id: row.user_id,
      handle: row.handle ?? null,
      name: row.name,
      photo_url: row.photo_url ?? null,
    },
    role: row.role === 'owner' ? 'owner' : 'member',
    joined_at: row.joined_at,
  }));
}

async function replaceHubRequests(
  hubOrigin: string,
  incoming: GroupRequest[],
  sent: GroupRequest[],
): Promise<void> {
  const db = await getDb();
  await inTransaction(db, async () => {
    await db.runAsync('DELETE FROM hub_requests WHERE hub_origin = ?', [hubOrigin]);
    for (const r of incoming) {
      await db.runAsync(
        `INSERT OR REPLACE INTO hub_requests
          (hub_origin, request_id, direction, data_json, expires_at)
         VALUES (?, ?, 'incoming', ?, ?)`,
        [hubOrigin, r.id, JSON.stringify(r), r.expires_at],
      );
    }
    for (const r of sent) {
      await db.runAsync(
        `INSERT OR REPLACE INTO hub_requests
          (hub_origin, request_id, direction, data_json, expires_at)
         VALUES (?, ?, 'sent', ?, ?)`,
        [hubOrigin, r.id, JSON.stringify(r), r.expires_at],
      );
    }
  });
}

async function getHubRequests(hubOrigin?: string): Promise<HubRequestRecord[]> {
  const db = await getDb();
  const rows = hubOrigin
    ? await db.getAllAsync<any>(
        'SELECT * FROM hub_requests WHERE hub_origin = ? ORDER BY expires_at ASC',
        [hubOrigin],
      )
    : await db.getAllAsync<any>(
        'SELECT * FROM hub_requests ORDER BY expires_at ASC',
      );
  const out: HubRequestRecord[] = [];
  for (const row of rows) {
    try {
      const data = JSON.parse(row.data_json) as GroupRequest;
      out.push({
        ...data,
        hub_origin: row.hub_origin,
        direction: row.direction === 'sent' ? 'sent' : 'incoming',
      });
    } catch {
      // skip corrupt row
    }
  }
  return out;
}

async function getIncomingRequestCount(hubOrigin?: string): Promise<number> {
  const db = await getDb();
  const row = hubOrigin
    ? await db.getFirstAsync<{ cnt: number }>(
        "SELECT COUNT(*) as cnt FROM hub_requests WHERE hub_origin = ? AND direction = 'incoming'",
        [hubOrigin],
      )
    : await db.getFirstAsync<{ cnt: number }>(
        "SELECT COUNT(*) as cnt FROM hub_requests WHERE direction = 'incoming'",
      );
  return row?.cnt ?? 0;
}

/** Clear all locally cached rows belonging to one hub (used on sign-out). */
async function clearHubData(hubOrigin: string): Promise<void> {
  const db = await getDb();
  await inTransaction(db, async () => {
    await db.runAsync('DELETE FROM hub_groups WHERE hub_origin = ?', [hubOrigin]);
    await db.runAsync('DELETE FROM hub_group_members WHERE hub_origin = ?', [hubOrigin]);
    await db.runAsync('DELETE FROM hub_group_posts WHERE hub_origin = ?', [hubOrigin]);
    await db.runAsync('DELETE FROM hub_group_cursors WHERE hub_origin = ?', [hubOrigin]);
    await db.runAsync('DELETE FROM hub_requests WHERE hub_origin = ?', [hubOrigin]);
  });
}

// ─── Hub group posts & cursors ─────────────────────────────────────

function rowToHubGroupPost(row: any): GroupPostRecord {
  let tags: string[] = [];
  let sharers: PostSharer[] = [];
  try {
    const parsedTags = JSON.parse(row.tags_json || '[]');
    if (Array.isArray(parsedTags)) tags = parsedTags;
  } catch {
    tags = [];
  }
  try {
    const parsedSharers = JSON.parse(row.sharers_json || '[]');
    if (Array.isArray(parsedSharers)) sharers = parsedSharers;
  } catch {
    sharers = [];
  }
  const status: GroupPostStatus =
    row.status === 'ready' || row.status === 'failed' ? row.status : 'waiting';
  const contentType: GroupPostContentType =
    row.content_type === 'instagram' || row.content_type === 'youtube'
      ? row.content_type
      : 'webpage';
  return {
    hub_origin: row.hub_origin,
    id: row.post_id,
    group_id: row.group_id,
    link_id: row.link_id,
    url: row.url,
    title: row.title ?? null,
    summary: row.summary ?? null,
    tags,
    category: row.category ?? null,
    content_type: contentType,
    thumbnail_url: row.thumbnail_url ?? null,
    status,
    analysed_by: row.analysed_by ?? null,
    sharers,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function getHubGroupCursors(hubOrigin: string): Promise<Record<string, number>> {
  const db = await getDb();
  const rows = await db.getAllAsync<{ group_id: string; cursor: number }>(
    'SELECT group_id, cursor FROM hub_group_cursors WHERE hub_origin = ?',
    [hubOrigin],
  );
  const out: Record<string, number> = {};
  for (const row of rows) {
    if (typeof row.cursor === 'number' && Number.isFinite(row.cursor)) {
      out[row.group_id] = row.cursor;
    }
  }
  return out;
}

async function getHubGroupPosts(hubOrigin: string, groupId: string): Promise<GroupPostRecord[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<any>(
    `SELECT * FROM hub_group_posts
     WHERE hub_origin = ? AND group_id = ?
     ORDER BY created_at DESC, updated_at DESC`,
    [hubOrigin, groupId],
  );
  return rows.map(rowToHubGroupPost);
}

async function upsertHubGroupPost(hubOrigin: string, p: GroupPost): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `INSERT OR REPLACE INTO hub_group_posts
      (hub_origin, group_id, post_id, link_id, url, title, summary, tags_json,
       category, content_type, thumbnail_url, status, analysed_by, sharers_json,
       created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      hubOrigin,
      p.group_id,
      p.id,
      p.link_id,
      p.url,
      p.title ?? null,
      p.summary ?? null,
      JSON.stringify(Array.isArray(p.tags) ? p.tags : []),
      p.category ?? null,
      p.content_type || 'webpage',
      p.thumbnail_url ?? null,
      p.status || 'waiting',
      p.analysed_by ?? null,
      JSON.stringify(Array.isArray(p.sharers) ? p.sharers : []),
      p.created_at,
      p.updated_at,
    ],
  );
}

async function deleteHubGroupPost(hubOrigin: string, groupId: string, postId: string): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    'DELETE FROM hub_group_posts WHERE hub_origin = ? AND group_id = ? AND post_id = ?',
    [hubOrigin, groupId, postId],
  );
}

/**
 * Apply one POST /changes page atomically: groups, dropped groups, resets,
 * post upserts, deletions, and cursors in a single SQLite transaction.
 */
async function applyHubChangesPage(hubOrigin: string, plan: ChangesPlan): Promise<void> {
  const db = await getDb();
  const now = new Date().toISOString();
  await inTransaction(db, async () => {
    for (const g of plan.groups) {
      await db.runAsync(
        `INSERT OR REPLACE INTO hub_groups
          (hub_origin, group_id, name, photo_url, role, member_count, owner_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          hubOrigin,
          g.id,
          g.name,
          g.photo_url ?? null,
          g.role,
          g.member_count,
          JSON.stringify(g.owner),
          g.created_at,
          now,
        ],
      );
    }

    for (const groupId of plan.droppedGroupIds) {
      await db.runAsync(
        'DELETE FROM hub_groups WHERE hub_origin = ? AND group_id = ?',
        [hubOrigin, groupId],
      );
      await db.runAsync(
        'DELETE FROM hub_group_members WHERE hub_origin = ? AND group_id = ?',
        [hubOrigin, groupId],
      );
      await db.runAsync(
        'DELETE FROM hub_group_posts WHERE hub_origin = ? AND group_id = ?',
        [hubOrigin, groupId],
      );
      await db.runAsync(
        'DELETE FROM hub_group_cursors WHERE hub_origin = ? AND group_id = ?',
        [hubOrigin, groupId],
      );
    }

    for (const groupId of plan.resetGroupIds) {
      await db.runAsync(
        'DELETE FROM hub_group_posts WHERE hub_origin = ? AND group_id = ?',
        [hubOrigin, groupId],
      );
      await db.runAsync(
        'DELETE FROM hub_group_cursors WHERE hub_origin = ? AND group_id = ?',
        [hubOrigin, groupId],
      );
    }

    for (const p of plan.postsToUpsert) {
      await db.runAsync(
        `INSERT OR REPLACE INTO hub_group_posts
          (hub_origin, group_id, post_id, link_id, url, title, summary, tags_json,
           category, content_type, thumbnail_url, status, analysed_by, sharers_json,
           created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          hubOrigin,
          p.group_id,
          p.id,
          p.link_id,
          p.url,
          p.title ?? null,
          p.summary ?? null,
          JSON.stringify(Array.isArray(p.tags) ? p.tags : []),
          p.category ?? null,
          p.content_type || 'webpage',
          p.thumbnail_url ?? null,
          p.status || 'waiting',
          p.analysed_by ?? null,
          JSON.stringify(Array.isArray(p.sharers) ? p.sharers : []),
          p.created_at,
          p.updated_at,
        ],
      );
    }

    for (const d of plan.postsToDelete) {
      await db.runAsync(
        'DELETE FROM hub_group_posts WHERE hub_origin = ? AND group_id = ? AND post_id = ?',
        [hubOrigin, d.group_id, d.post_id],
      );
    }

    await db.runAsync('DELETE FROM hub_group_cursors WHERE hub_origin = ?', [hubOrigin]);
    for (const [groupId, cursor] of Object.entries(plan.nextCursors)) {
      await db.runAsync(
        `INSERT OR REPLACE INTO hub_group_cursors (hub_origin, group_id, cursor)
         VALUES (?, ?, ?)`,
        [hubOrigin, groupId, cursor],
      );
    }
  });
}

// ─── Utilities ─────────────────────────────────────────────────────

/** Drop all personal server data — used for hard reset. Hub data is kept. */
async function clearAll(): Promise<void> {
  const db = await getDb();
  await db.execAsync('DELETE FROM posts; DELETE FROM sync_meta;');
}

/** Check if the local DB has any posts at all. */
async function isEmpty(): Promise<boolean> {
  return (await getPostCount()) === 0;
}

// ─── Export ────────────────────────────────────────────────────────

const localDb = {
  getDb,
  upsertPosts,
  getAllPosts,
  getPostsByCategory,
  searchPosts,
  deletePost,
  deletePosts,
  getPostCount,
  getPost,
  updatePost,
  getLastSyncTime,
  setLastSyncTime,
  getSyncMeta,
  setSyncMeta,
  upsertHubGroups,
  replaceHubGroups,
  getHubGroups,
  getHubGroup,
  deleteHubGroup,
  replaceHubGroupMembers,
  getHubGroupMembers,
  replaceHubRequests,
  getHubRequests,
  getIncomingRequestCount,
  getHubGroupCursors,
  getHubGroupPosts,
  upsertHubGroupPost,
  deleteHubGroupPost,
  applyHubChangesPage,
  clearHubData,
  clearAll,
  isEmpty,
};

export default localDb;
