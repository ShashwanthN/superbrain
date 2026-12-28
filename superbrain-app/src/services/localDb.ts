/**
 * Local SQLite database for SuperBrain (expo-sqlite).
 *
 * Stores personal posts and group data in separate tables on the device.
 */

import * as SQLite from 'expo-sqlite';
import { Post } from '../types';
import {
  BlockedPerson,
  Group,
  GroupAsk,
  GroupBase,
  GroupHost,
  GroupInvite,
  GroupMember,
  GroupPost,
  GroupPostContentType,
  GroupPostStatus,
  HostRef,
  LocalGroupRecord,
  PostAnalysedBy,
  PostShare,
} from './groupTypes';
import type { MergeChangesResult } from './groupLogic';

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
      _db = null;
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

    -- Drop legacy unreleased tables
    DROP TABLE IF EXISTS hub_groups;
    DROP TABLE IF EXISTS hub_group_members;
    DROP TABLE IF EXISTS hub_requests;
    DROP TABLE IF EXISTS hub_group_posts;
    DROP TABLE IF EXISTS hub_group_cursors;

    CREATE TABLE IF NOT EXISTS groups (
      group_id             TEXT PRIMARY KEY,
      name                 TEXT NOT NULL,
      photo_hash           TEXT,
      owner_id             TEXT NOT NULL,
      version              INTEGER NOT NULL DEFAULT 1,
      epoch                INTEGER NOT NULL DEFAULT 1,
      created_at           INTEGER NOT NULL DEFAULT 0,
      members_json         TEXT NOT NULL DEFAULT '[]',
      hosts_json           TEXT NOT NULL DEFAULT '[]',
      invites_json         TEXT NOT NULL DEFAULT '[]',
      base_json            TEXT,
      last_working_host_id TEXT,
      last_synced_at       INTEGER,
      unreachable          INTEGER NOT NULL DEFAULT 0,
      updated_at           INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS group_posts (
      group_id           TEXT NOT NULL,
      link_id            TEXT NOT NULL,
      url                TEXT NOT NULL,
      content_type       TEXT NOT NULL DEFAULT 'webpage',
      title              TEXT,
      summary            TEXT,
      tags_json          TEXT NOT NULL DEFAULT '[]',
      category           TEXT,
      thumbnail_hash     TEXT,
      status             TEXT NOT NULL DEFAULT 'waiting',
      analysed_by_server TEXT,
      analysed_by_person TEXT,
      shares_json        TEXT NOT NULL DEFAULT '[]',
      updated_at         INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (group_id, link_id)
    );

    CREATE TABLE IF NOT EXISTS undone_shares (
      group_id TEXT NOT NULL,
      share_id TEXT NOT NULL,
      PRIMARY KEY (group_id, share_id)
    );

    CREATE TABLE IF NOT EXISTS group_cursors (
      server_id TEXT NOT NULL,
      group_id  TEXT NOT NULL,
      cursor    TEXT NOT NULL,
      PRIMARY KEY (server_id, group_id)
    );

    CREATE TABLE IF NOT EXISTS group_outs (
      group_id TEXT PRIMARY KEY,
      version  INTEGER NOT NULL,
      at       INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS group_asks (
      ask_id      TEXT PRIMARY KEY,
      from_id     TEXT NOT NULL,
      from_name   TEXT NOT NULL,
      from_photo  TEXT,
      group_id    TEXT NOT NULL,
      group_name  TEXT NOT NULL,
      invite_key  TEXT NOT NULL,
      hosts_json  TEXT NOT NULL DEFAULT '[]',
      expires_at  INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ignored_asks (
      ask_id     TEXT PRIMARY KEY,
      ignored_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS blocked_people (
      person_id  TEXT PRIMARY KEY,
      name       TEXT NOT NULL,
      photo_hash TEXT,
      blocked_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_group_posts_group ON group_posts(group_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_group_asks_expires ON group_asks(expires_at ASC);
  `);
}

// ─── Post CRUD ─────────────────────────────────────────────────────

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
  if (row.tags) {
    try {
      post.tags = typeof row.tags === 'string' ? JSON.parse(row.tags) : row.tags;
    } catch {
      post.tags = [];
    }
  }
  return post;
}

async function upsertPosts(posts: Post[]): Promise<void> {
  if (posts.length === 0) return;
  const db = await getDb();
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
        ],
      );
    }
  });
}

async function getAllPosts(): Promise<Post[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<any>('SELECT * FROM posts ORDER BY analyzed_at DESC');
  return rows.map(rowToPost);
}

async function getPostsByCategory(category: string): Promise<Post[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<any>(
    'SELECT * FROM posts WHERE category = ? ORDER BY analyzed_at DESC',
    [category],
  );
  return rows.map(rowToPost);
}

async function searchPosts(query: string): Promise<Post[]> {
  const db = await getDb();
  const like = `%${query}%`;
  const rows = await db.getAllAsync<any>(
    `SELECT * FROM posts
     WHERE LOWER(title) LIKE LOWER(?)
        OR LOWER(summary) LIKE LOWER(?)
        OR LOWER(tags) LIKE LOWER(?)
     ORDER BY analyzed_at DESC`,
    [like, like, like],
  );
  return rows.map(rowToPost);
}

async function deletePost(shortcode: string): Promise<void> {
  const db = await getDb();
  await db.runAsync('DELETE FROM posts WHERE shortcode = ?', [shortcode]);
}

async function deletePosts(shortcodes: string[]): Promise<void> {
  if (shortcodes.length === 0) return;
  const db = await getDb();
  await inTransaction(db, async () => {
    for (const sc of shortcodes) {
      await db.runAsync('DELETE FROM posts WHERE shortcode = ?', [sc]);
    }
  });
}

async function getPostCount(): Promise<number> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ cnt: number }>('SELECT COUNT(*) as cnt FROM posts');
  return row?.cnt ?? 0;
}

async function getPost(shortcode: string): Promise<Post | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<any>('SELECT * FROM posts WHERE shortcode = ?', [shortcode]);
  return row ? rowToPost(row) : null;
}

async function updatePost(
  shortcode: string,
  updates: Partial<Pick<Post, 'title' | 'summary' | 'category'>>,
): Promise<void> {
  const db = await getDb();
  const sets: string[] = [];
  const vals: any[] = [];
  if (updates.title !== undefined) {
    sets.push('title = ?');
    vals.push(updates.title);
  }
  if (updates.summary !== undefined) {
    sets.push('summary = ?');
    vals.push(updates.summary);
  }
  if (updates.category !== undefined) {
    sets.push('category = ?');
    vals.push(updates.category);
  }
  if (sets.length === 0) return;
  vals.push(shortcode);
  await db.runAsync(`UPDATE posts SET ${sets.join(', ')} WHERE shortcode = ?`, vals);
}

// ─── Sync metadata ─────────────────────────────────────────────────

async function getLastSyncTime(): Promise<string | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ value: string }>(
    "SELECT value FROM sync_meta WHERE key = 'last_synced_at'",
  );
  return row?.value ?? null;
}

async function setLastSyncTime(isoTimestamp: string): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    "INSERT OR REPLACE INTO sync_meta (key, value) VALUES ('last_synced_at', ?)",
    [isoTimestamp],
  );
}

async function getSyncMeta(key: string): Promise<string | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ value: string }>(
    'SELECT value FROM sync_meta WHERE key = ?',
    [key],
  );
  return row?.value ?? null;
}

async function setSyncMeta(key: string, value: string): Promise<void> {
  const db = await getDb();
  await db.runAsync('INSERT OR REPLACE INTO sync_meta (key, value) VALUES (?, ?)', [key, value]);
}

// ─── Groups ────────────────────────────────────────────────────────

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function rowToGroup(row: any): LocalGroupRecord {
  return {
    id: row.group_id,
    name: row.name,
    photo: row.photo_hash ?? null,
    owner: row.owner_id,
    version: Number(row.version ?? 1),
    epoch: Number(row.epoch ?? 1),
    created_at: Number(row.created_at ?? 0),
    members: parseJson<GroupMember[]>(row.members_json, []),
    hosts: parseJson<GroupHost[]>(row.hosts_json, []),
    invites: parseJson<GroupInvite[]>(row.invites_json, []),
    base: row.base_json ? parseJson<GroupBase | null>(row.base_json, null) : null,
    last_working_host_id: row.last_working_host_id ?? null,
    last_synced_at:
      typeof row.last_synced_at === 'number' && Number.isFinite(row.last_synced_at)
        ? row.last_synced_at
        : null,
    unreachable: Boolean(row.unreachable),
  };
}

async function getGroups(): Promise<LocalGroupRecord[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<any>('SELECT * FROM groups ORDER BY LOWER(name) ASC');
  return rows.map(rowToGroup);
}

async function getGroup(groupId: string): Promise<LocalGroupRecord | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<any>('SELECT * FROM groups WHERE group_id = ?', [groupId]);
  return row ? rowToGroup(row) : null;
}

async function upsertGroup(group: LocalGroupRecord): Promise<void> {
  const db = await getDb();
  const now = Date.now();
  await db.runAsync(
    `INSERT OR REPLACE INTO groups
      (group_id, name, photo_hash, owner_id, version, epoch, created_at,
       members_json, hosts_json, invites_json, base_json,
       last_working_host_id, last_synced_at, unreachable, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      group.id,
      group.name,
      group.photo ?? null,
      group.owner,
      group.version,
      group.epoch,
      group.created_at,
      JSON.stringify(group.members ?? []),
      JSON.stringify(group.hosts ?? []),
      JSON.stringify(group.invites ?? []),
      group.base ? JSON.stringify(group.base) : null,
      group.last_working_host_id ?? null,
      group.last_synced_at ?? null,
      group.unreachable ? 1 : 0,
      now,
    ],
  );
}

async function setGroupLastWorkingHost(groupId: string, hostId: string): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    'UPDATE groups SET last_working_host_id = ?, last_synced_at = ?, unreachable = 0 WHERE group_id = ?',
    [hostId, Date.now(), groupId],
  );
}

/** Change a group's open invites right away; the next sync brings the hosts' list. */
async function changeGroupInvites(
  groupId: string,
  change: (invites: GroupInvite[]) => GroupInvite[],
): Promise<void> {
  const group = await getGroup(groupId);
  if (!group) return;
  const db = await getDb();
  await db.runAsync('UPDATE groups SET invites_json = ? WHERE group_id = ?', [
    JSON.stringify(change(group.invites)),
    groupId,
  ]);
}

async function markGroupsUnreachable(groupIds: string[], unreachable: boolean): Promise<void> {
  if (groupIds.length === 0) return;
  const db = await getDb();
  await inTransaction(db, async () => {
    for (const id of groupIds) {
      await db.runAsync('UPDATE groups SET unreachable = ? WHERE group_id = ?', [
        unreachable ? 1 : 0,
        id,
      ]);
    }
  });
}

/** How long a host that is behind can't bring back a group the person is out of. */
const OUT_MS = 24 * 60 * 60 * 1000;

async function readGroupOuts(db: SQLite.SQLiteDatabase): Promise<Map<string, number>> {
  const rows = await db.getAllAsync<{ group_id: string; version: number }>(
    'SELECT group_id, version FROM group_outs WHERE at > ?',
    [Date.now() - OUT_MS],
  );
  return new Map(rows.map(r => [r.group_id, r.version]));
}

async function getGroupOuts(): Promise<Map<string, number>> {
  return readGroupOuts(await getDb());
}

/** The person joins (again), so what was true before doesn't count. */
async function clearGroupOut(groupId: string): Promise<void> {
  const db = await getDb();
  await db.runAsync('DELETE FROM group_outs WHERE group_id = ?', [groupId]);
}

async function dropGroup(db: SQLite.SQLiteDatabase, groupId: string, version: number): Promise<void> {
  for (const table of ['groups', 'group_posts', 'undone_shares', 'group_cursors']) {
    await db.runAsync(`DELETE FROM ${table} WHERE group_id = ?`, [groupId]);
  }
  await db.runAsync('INSERT OR REPLACE INTO group_outs (group_id, version, at) VALUES (?, ?, ?)', [
    groupId,
    version,
    Date.now(),
  ]);
}

/** `version` is the group's when the person got out of it. */
async function deleteGroup(groupId: string, version: number): Promise<void> {
  const db = await getDb();
  await inTransaction(db, () => dropGroup(db, groupId, version));
}

// ─── Group posts, undone shares, cursors ───────────────────────────

function rowToGroupPost(row: any): GroupPost {
  const status: GroupPostStatus =
    row.status === 'ready' || row.status === 'failed' ? row.status : 'waiting';
  const contentType: GroupPostContentType =
    row.content_type === 'instagram' || row.content_type === 'youtube'
      ? row.content_type
      : 'webpage';
  const analysedBy: PostAnalysedBy | null = row.analysed_by_server
    ? {
        server: row.analysed_by_server,
        person: row.analysed_by_person || '',
      }
    : null;
  return {
    group_id: row.group_id,
    link_id: row.link_id,
    url: row.url,
    content_type: contentType,
    title: row.title ?? null,
    summary: row.summary ?? null,
    tags: parseJson<string[]>(row.tags_json, []),
    category: row.category ?? null,
    thumbnail: row.thumbnail_hash ?? null,
    status,
    analysed_by: analysedBy,
    shares: parseJson<PostShare[]>(row.shares_json, []),
    updated: Number(row.updated_at ?? 0),
  };
}

async function getGroupPosts(groupId: string): Promise<GroupPost[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<any>(
    'SELECT * FROM group_posts WHERE group_id = ?',
    [groupId],
  );
  const newest = (p: GroupPost) => Math.max(0, ...p.shares.map(share => share.t));
  return rows.map(rowToGroupPost).sort((a, b) => newest(b) - newest(a));
}

async function getAllGroupPosts(): Promise<GroupPost[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<any>('SELECT * FROM group_posts');
  return rows.map(rowToGroupPost);
}

async function upsertGroupPost(p: GroupPost): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `INSERT OR REPLACE INTO group_posts
      (group_id, link_id, url, content_type, title, summary, tags_json,
       category, thumbnail_hash, status, analysed_by_server, analysed_by_person,
       shares_json, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      p.group_id,
      p.link_id,
      p.url,
      p.content_type || 'webpage',
      p.title ?? null,
      p.summary ?? null,
      JSON.stringify(Array.isArray(p.tags) ? p.tags : []),
      p.category ?? null,
      p.thumbnail ?? null,
      p.status || 'waiting',
      p.analysed_by?.server ?? null,
      p.analysed_by?.person ?? null,
      JSON.stringify(Array.isArray(p.shares) ? p.shares : []),
      p.updated ?? Date.now(),
    ],
  );
}

async function readUndoneShares(db: SQLite.SQLiteDatabase): Promise<Map<string, Set<string>>> {
  const rows = await db.getAllAsync<{ group_id: string; share_id: string }>(
    'SELECT group_id, share_id FROM undone_shares',
  );
  const out = new Map<string, Set<string>>();
  for (const row of rows) {
    let set = out.get(row.group_id);
    if (!set) {
      set = new Set<string>();
      out.set(row.group_id, set);
    }
    set.add(row.share_id);
  }
  return out;
}

async function getAllUndoneShares(): Promise<Map<string, Set<string>>> {
  return readUndoneShares(await getDb());
}

/** Remembers undone shares and takes them out of the posts at once. */
async function addUndoneShares(groupId: string, shareIds: string[]): Promise<void> {
  if (shareIds.length === 0) return;
  const db = await getDb();
  const gone = new Set(shareIds);
  await inTransaction(db, async () => {
    for (const shareId of shareIds) {
      await db.runAsync(
        'INSERT OR IGNORE INTO undone_shares (group_id, share_id) VALUES (?, ?)',
        [groupId, shareId],
      );
    }
    const rows = await db.getAllAsync<{ link_id: string; shares_json: string }>(
      'SELECT link_id, shares_json FROM group_posts WHERE group_id = ?',
      [groupId],
    );
    for (const row of rows) {
      const shares = parseJson<PostShare[]>(row.shares_json, []);
      const left = shares.filter(s => !gone.has(s.id));
      if (left.length === shares.length) continue;
      if (left.length === 0) {
        await db.runAsync('DELETE FROM group_posts WHERE group_id = ? AND link_id = ?', [groupId, row.link_id]);
      } else {
        await db.runAsync('UPDATE group_posts SET shares_json = ? WHERE group_id = ? AND link_id = ?', [
          JSON.stringify(left),
          groupId,
          row.link_id,
        ]);
      }
    }
  });
}

async function getAllGroupCursors(): Promise<Map<string, string>> {
  const db = await getDb();
  const rows = await db.getAllAsync<{ server_id: string; group_id: string; cursor: string }>(
    'SELECT server_id, group_id, cursor FROM group_cursors',
  );
  const out = new Map<string, string>();
  for (const row of rows) {
    out.set(`${row.server_id}\n${row.group_id}`, row.cursor);
  }
  return out;
}

// ─── Asks, ignored asks, blocked people ────────────────────────────

function rowToAsk(row: any): GroupAsk {
  return {
    id: row.ask_id,
    from: {
      id: row.from_id,
      name: row.from_name,
      photo: row.from_photo ?? null,
    },
    group: row.group_id,
    name: row.group_name,
    key: row.invite_key,
    hosts: parseJson<HostRef[]>(row.hosts_json, []),
    expires: Number(row.expires_at ?? 0),
  };
}

async function getGroupAsks(): Promise<GroupAsk[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<any>('SELECT * FROM group_asks ORDER BY expires_at ASC');
  return rows.map(rowToAsk);
}

async function getVisibleGroupAsks(): Promise<GroupAsk[]> {
  const db = await getDb();
  const now = Date.now();
  const rows = await db.getAllAsync<any>(
    `SELECT a.* FROM group_asks a
     WHERE a.expires_at > ?
       AND NOT EXISTS (SELECT 1 FROM groups g WHERE g.group_id = a.group_id)
       AND NOT EXISTS (SELECT 1 FROM ignored_asks i WHERE i.ask_id = a.ask_id)
       AND NOT EXISTS (SELECT 1 FROM blocked_people b WHERE b.person_id = a.from_id)
     ORDER BY a.expires_at ASC`,
    [now],
  );
  return rows.map(rowToAsk);
}

async function getVisibleAskCount(): Promise<number> {
  const db = await getDb();
  const now = Date.now();
  const row = await db.getFirstAsync<{ cnt: number }>(
    `SELECT COUNT(*) as cnt FROM group_asks a
     WHERE a.expires_at > ?
       AND NOT EXISTS (SELECT 1 FROM groups g WHERE g.group_id = a.group_id)
       AND NOT EXISTS (SELECT 1 FROM ignored_asks i WHERE i.ask_id = a.ask_id)
       AND NOT EXISTS (SELECT 1 FROM blocked_people b WHERE b.person_id = a.from_id)`,
    [now],
  );
  return row?.cnt ?? 0;
}

async function deleteAsk(askId: string): Promise<void> {
  const db = await getDb();
  await db.runAsync('DELETE FROM group_asks WHERE ask_id = ?', [askId]);
}

async function getIgnoredAskIds(): Promise<Set<string>> {
  const db = await getDb();
  const rows = await db.getAllAsync<{ ask_id: string }>('SELECT ask_id FROM ignored_asks');
  return new Set(rows.map(r => r.ask_id));
}

async function ignoreAsk(askId: string): Promise<void> {
  const db = await getDb();
  await inTransaction(db, async () => {
    await db.runAsync(
      'INSERT OR REPLACE INTO ignored_asks (ask_id, ignored_at) VALUES (?, ?)',
      [askId, Date.now()],
    );
    await db.runAsync('DELETE FROM group_asks WHERE ask_id = ?', [askId]);
  });
}

async function getBlockedPeople(): Promise<BlockedPerson[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<any>(
    'SELECT * FROM blocked_people ORDER BY blocked_at DESC',
  );
  return rows.map(row => ({
    id: row.person_id,
    name: row.name,
    photo: row.photo_hash ?? null,
    blocked_at: Number(row.blocked_at ?? 0),
  }));
}

async function blockPerson(person: {
  id: string;
  name: string;
  photo?: string | null;
}): Promise<void> {
  const db = await getDb();
  await inTransaction(db, async () => {
    await db.runAsync(
      'INSERT OR REPLACE INTO blocked_people (person_id, name, photo_hash, blocked_at) VALUES (?, ?, ?, ?)',
      [person.id, person.name, person.photo ?? null, Date.now()],
    );
    await db.runAsync('DELETE FROM group_asks WHERE from_id = ?', [person.id]);
  });
}

async function unblockPerson(personId: string): Promise<void> {
  const db = await getDb();
  await db.runAsync('DELETE FROM blocked_people WHERE person_id = ?', [personId]);
}

// ─── Atomic apply of a merged POST /g/v1/changes reply ─────────────

async function applyMergedChanges(
  merged: MergeChangesResult,
  meta: { workingHostId: string; syncedAt: number },
): Promise<void> {
  const db = await getDb();
  await inTransaction(db, async () => {
    // The person may have renamed or left a group, or removed a post, while the hosts were answering
    const outs = await readGroupOuts(db);
    for (const g of merged.groupsToUpsert) {
      const existing = await db.getFirstAsync<{ version: number; last_working_host_id: string | null }>(
        'SELECT version, last_working_host_id FROM groups WHERE group_id = ?',
        [g.id],
      );
      if (existing ? existing.version > g.version : (outs.get(g.id) ?? -1) >= g.version) continue;
      const isAnsweredHere = merged.answeredGroupIds.includes(g.id);
      const workingHost = isAnsweredHere
        ? meta.workingHostId
        : (existing?.last_working_host_id ?? meta.workingHostId);
      await db.runAsync(
        `INSERT OR REPLACE INTO groups
          (group_id, name, photo_hash, owner_id, version, epoch, created_at,
           members_json, hosts_json, invites_json, base_json,
           last_working_host_id, last_synced_at, unreachable, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
        [
          g.id,
          g.name,
          g.photo ?? null,
          g.owner,
          g.version,
          g.epoch,
          g.created_at,
          JSON.stringify(g.members ?? []),
          JSON.stringify(g.hosts ?? []),
          JSON.stringify(g.invites ?? []),
          g.base ? JSON.stringify(g.base) : null,
          workingHost,
          meta.syncedAt,
          meta.syncedAt,
        ],
      );
    }

    for (const gid of merged.answeredGroupIds) {
      await db.runAsync(
        'UPDATE groups SET last_working_host_id = ?, last_synced_at = ?, unreachable = 0 WHERE group_id = ?',
        [meta.workingHostId, meta.syncedAt, gid],
      );
    }

    for (const [gid, out] of Object.entries(merged.groupsOut)) {
      await dropGroup(db, gid, out.version);
    }

    const here = new Set(
      (await db.getAllAsync<{ group_id: string }>('SELECT group_id FROM groups')).map(r => r.group_id),
    );
    for (const u of merged.newUndoneShares) {
      if (!here.has(u.groupId)) continue;
      await db.runAsync(
        'INSERT OR IGNORE INTO undone_shares (group_id, share_id) VALUES (?, ?)',
        [u.groupId, u.shareId],
      );
    }

    const undone = await readUndoneShares(db);
    for (const p of merged.postsToUpsert) {
      if (!here.has(p.group_id)) continue;
      const shares = p.shares.filter(s => !undone.get(p.group_id)?.has(s.id));
      if (shares.length === 0) continue;
      await db.runAsync(
        `INSERT OR REPLACE INTO group_posts
          (group_id, link_id, url, content_type, title, summary, tags_json,
           category, thumbnail_hash, status, analysed_by_server, analysed_by_person,
           shares_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          p.group_id,
          p.link_id,
          p.url,
          p.content_type || 'webpage',
          p.title ?? null,
          p.summary ?? null,
          JSON.stringify(Array.isArray(p.tags) ? p.tags : []),
          p.category ?? null,
          p.thumbnail ?? null,
          p.status || 'waiting',
          p.analysed_by?.server ?? null,
          p.analysed_by?.person ?? null,
          JSON.stringify(shares),
          p.updated ?? meta.syncedAt,
        ],
      );
    }

    for (const d of merged.postsToDelete) {
      await db.runAsync(
        'DELETE FROM group_posts WHERE group_id = ? AND link_id = ?',
        [d.groupId, d.linkId],
      );
    }

    for (const c of merged.cursorsToSet) {
      if (!here.has(c.groupId)) continue;
      await db.runAsync(
        'INSERT OR REPLACE INTO group_cursors (server_id, group_id, cursor) VALUES (?, ?, ?)',
        [c.serverId, c.groupId, c.cursor],
      );
    }

    for (const ask of merged.asksToUpsert) {
      await db.runAsync(
        `INSERT OR REPLACE INTO group_asks
          (ask_id, from_id, from_name, from_photo, group_id, group_name, invite_key, hosts_json, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          ask.id,
          ask.from.id,
          ask.from.name,
          ask.from.photo ?? null,
          ask.group,
          ask.name,
          ask.key,
          JSON.stringify(ask.hosts ?? []),
          ask.expires,
        ],
      );
    }
  });
}

async function clearAllGroupData(): Promise<void> {
  const db = await getDb();
  await inTransaction(db, async () => {
    await db.execAsync(`
      DELETE FROM groups;
      DELETE FROM group_posts;
      DELETE FROM undone_shares;
      DELETE FROM group_cursors;
      DELETE FROM group_outs;
      DELETE FROM group_asks;
      DELETE FROM ignored_asks;
      DELETE FROM blocked_people;
    `);
  });
}

// ─── Utilities ─────────────────────────────────────────────────────

/** Drop all personal server data — used for hard reset. Group data is kept. */
async function clearAll(): Promise<void> {
  const db = await getDb();
  await db.execAsync('DELETE FROM posts; DELETE FROM sync_meta;');
}

async function isEmpty(): Promise<boolean> {
  return (await getPostCount()) === 0;
}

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
  getGroups,
  getGroup,
  upsertGroup,
  setGroupLastWorkingHost,
  changeGroupInvites,
  markGroupsUnreachable,
  deleteGroup,
  getGroupOuts,
  clearGroupOut,
  getGroupPosts,
  getAllGroupPosts,
  upsertGroupPost,
  getAllUndoneShares,
  addUndoneShares,
  getAllGroupCursors,
  getGroupAsks,
  getVisibleGroupAsks,
  getVisibleAskCount,
  deleteAsk,
  getIgnoredAskIds,
  ignoreAsk,
  getBlockedPeople,
  blockPerson,
  unblockPerson,
  applyMergedChanges,
  clearAllGroupData,
  clearAll,
  isEmpty,
};

export default localDb;
