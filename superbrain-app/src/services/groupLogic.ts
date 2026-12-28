/**
 * Pure decision logic for Groups.
 *
 * Pure TypeScript: NO React Native imports so it runs cleanly in Node tests.
 */

import {
  ChangesReply,
  CharterData,
  Group,
  GroupBase,
  GroupAsk,
  GroupHost,
  GroupOutInfo,
  GroupPost,
  GroupPreferencesMap,
  HostRef,
  LocalGroupRecord,
  PostShare,
} from './groupTypes';
import { normalizeHostAddress } from './groupAddress';
import { parseLink } from './linkId';
import { deterministicUuidFromString } from './uuid';

export const MAX_GROUPS_PER_SHARE = 2;
export const QUICK_GROUPS_LIMIT = 3;

// ── Structural mirrors of nativeOutbox.ts (avoids importing react-native) ──

export type DestinationStateLike = 'waiting' | 'sending' | 'sent' | 'failed' | 'cancelled';

export interface DestinationLike {
  kind: 'server' | 'group';
  groupId: string | null;
  shareId: string | null;
  state: DestinationStateLike;
  undoPending: boolean;
  error: string | null;
  signedOut: boolean;
  shortcode: string | null;
  saveState: 'complete' | 'processing' | 'queued' | 'retry' | 'failed' | null;
  hadBefore: boolean | null;
}

export interface OutboxEntryLike {
  id: string;
  url: string;
  title: string | null;
  createdAt: number;
  oneTap: boolean;
  undone: boolean;
  destinations: DestinationLike[];
}

export interface EnqueueEntryLike {
  id: string;
  url: string;
  title?: string;
  personal: { hadBefore: boolean } | null;
  groupIds: string[];
}

export interface LegacyPendingItem {
  url: string;
  shortcode: string;
  title: string;
  thumbnail_url?: string;
  content_type?: string;
  queuedAt: string;
  outboxId?: string;
}

// ── Quick groups & sharing helpers ───────────────────────────────────

export function pickQuickGroups<T extends Pick<Group, 'id' | 'name'>>(
  groups: T[],
  prefs: GroupPreferencesMap,
  limit = QUICK_GROUPS_LIMIT,
): T[] {
  const scored = groups.map(group => {
    const pref = prefs[group.id];
    return {
      group,
      pinned: Boolean(pref?.pinned),
      lastUsedAt: typeof pref?.lastUsedAt === 'number' ? pref.lastUsedAt : 0,
    };
  });

  scored.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (a.lastUsedAt !== b.lastUsedAt) return b.lastUsedAt - a.lastUsedAt;
    return a.group.name.localeCompare(b.group.name);
  });

  return scored.slice(0, Math.max(0, limit)).map(item => item.group);
}

export function formatSaveButtonLabel(params: {
  selectedNames: string[];
  groupOnly: boolean;
  hasServer: boolean;
}): string {
  const { selectedNames, groupOnly, hasServer } = params;
  const personalLabel = hasServer ? 'my brain' : 'this phone';

  if (selectedNames.length === 0) {
    return `Save to ${personalLabel}`;
  }
  const joinedGroups = selectedNames.join(', ');
  if (groupOnly) {
    return `Share to ${joinedGroups}`;
  }
  return `Save to ${personalLabel} + ${joinedGroups}`;
}

export function isSafeOpenUrl(raw: string | null | undefined): boolean {
  if (!raw || typeof raw !== 'string') return false;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function formatPostSharers(
  shares: PostShare[],
  memberNamesById: Record<string, string>,
): string {
  if (!shares || shares.length === 0) return 'Unknown';
  const seen = new Set<string>();
  const names: string[] = [];
  for (const s of shares) {
    if (seen.has(s.person)) continue;
    seen.add(s.person);
    names.push(memberNamesById[s.person] || 'Former member');
  }
  if (names.length === 0) return 'Unknown';
  if (names.length === 1) return names[0];
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  const rest = names.length - 2;
  return `${names[0]}, ${names[1]} and ${rest} ${rest === 1 ? 'other' : 'others'}`;
}

export function formatAnalysedBy(
  analysedBy: GroupPost['analysed_by'],
  group: Pick<Group, 'members' | 'hosts'> | null | undefined,
): string | null {
  if (!analysedBy) return null;
  const member = group?.members.find(m => m.id === analysedBy.person);
  if (member?.name) return `${member.name}'s server`;
  const host = group?.hosts.find(h => h.id === analysedBy.server);
  if (host?.name) return host.name;
  return 'A group host';
}

// ── Charter construction (protocol section 4) ────────────────────────

export function buildFirstCharter(params: {
  ownerId: string;
  name: string;
  photo?: string | null;
  /** b64 of 16 random bytes. */
  nonce: string;
}): CharterData {
  return {
    version: 1,
    prev: null,
    nonce: params.nonce,
    owner: params.ownerId,
    name: params.name.trim(),
    photo: params.photo ?? null,
    epoch: 1,
    members: [params.ownerId],
    past: {},
    deleted: false,
  };
}

/** How far another clock may be ahead of this one (the hosts allow the same). */
const CLOCK_AHEAD_MS = 10 * 60 * 1000;

/**
 * Whether what a host says about former members can follow from the charter in force: it may
 * add people who left since then, but not change who was removed or when.
 */
function isPlausiblePast(base: GroupBase, shown: Set<string>, createdAt: number, now: number): boolean {
  const next = base.next.past;
  for (const id of Object.keys(base.past)) {
    if (!(id in next) && !shown.has(id)) return false;
  }
  return Object.entries(next).every(([id, [t, removed]]) => {
    const before = base.past[id];
    if (shown.has(id)) return false;
    if (before && before[0] === t && before[1] === removed) return true;
    // Someone who came back and left again, or left for the first time
    return removed === 0 && t > (before?.[0] ?? createdAt) && t <= now + CLOCK_AHEAD_MS;
  });
}

/**
 * Build the next charter from `group.base`.
 * Keeps `epoch`, `members`, and `past` of the current one UNLESS `removeMemberId` is provided.
 */
export function buildNextCharter(params: {
  group: Group;
  name?: string;
  photo?: string | null;
  owner?: string;
  deleted?: boolean;
  removeMemberId?: string;
  nowMs?: number;
}): CharterData {
  const { group } = params;
  const base = group.base;
  if (!base) {
    throw new Error('Only the group owner can change group settings.');
  }

  const nextName = (params.name !== undefined ? params.name : group.name).trim();
  const nextPhoto = params.photo !== undefined ? params.photo : group.photo;
  const nextOwner = params.owner !== undefined ? params.owner : group.owner;
  const deleted = Boolean(params.deleted);

  if (!params.removeMemberId) {
    // Keep epoch, members, and past byte-for-byte identical to base
    return {
      version: group.version + 1,
      prev: base.prev,
      nonce: null,
      owner: nextOwner,
      name: nextName,
      photo: nextPhoto,
      epoch: group.epoch,
      members: [...base.members],
      past: { ...base.past },
      deleted,
    };
  }

  const targetId = params.removeMemberId;
  // `base` comes from a host. What gets signed has to be the members the owner sees
  const shown = new Set(group.members.map(m => m.id));
  if (base.next.members.length !== shown.size || base.next.members.some(id => !shown.has(id))) {
    throw new Error('The member list doesn’t add up. Refresh and try again.');
  }
  if (targetId === nextOwner) {
    throw new Error('Hand over the group before removing the owner.');
  }

  const now = params.nowMs ?? Date.now();
  const nextMembers = base.next.members.filter(id => id !== targetId);
  if (!isPlausiblePast(base, shown, group.created_at, now)) {
    throw new Error('The list of former members doesn’t add up. Refresh and try again.');
  }
  const nextPast: Record<string, [number, 0 | 1]> = { ...base.next.past, [targetId]: [now, 1] };

  return {
    version: group.version + 1,
    prev: base.prev,
    nonce: null,
    owner: nextOwner,
    name: nextName,
    photo: nextPhoto,
    epoch: group.epoch + 1,
    members: nextMembers,
    past: nextPast,
    deleted,
  };
}

// ── Host selection & batching ────────────────────────────────────────

export interface OwnServerRef {
  id: string;
  url: string;
}

/**
 * Order a group's candidate hosts for requests:
 *   1. Own server first (using its local `url`) if it hosts the group
 *   2. Last host that worked for this group
 *   3. Remaining reachable hosts (with non-null address)
 *   4. Excluding any server IDs in `excludeIds`
 */
export function orderHostsForGroup(
  hosts: Array<Pick<HostRef | GroupHost, 'id' | 'address'>>,
  options?: {
    ownServer?: OwnServerRef | null;
    lastWorkingHostId?: string | null;
    excludeIds?: Set<string>;
  },
): HostRef[] {
  const own = options?.ownServer ?? null;
  const lastId = options?.lastWorkingHostId ?? null;
  const exclude = options?.excludeIds;

  const byId = new Map<string, HostRef>();
  for (const h of hosts) {
    if (exclude?.has(h.id)) continue;
    const isOwn = own && h.id === own.id;
    const addr = isOwn ? own.url : h.address;
    if (!addr) continue;
    const norm = normalizeHostAddress(addr);
    if ('error' in norm) continue;
    if (!byId.has(h.id)) {
      byId.set(h.id, { id: h.id, address: norm.address });
    }
  }

  const ordered: HostRef[] = [];
  const pushIfPresent = (id: string | null | undefined) => {
    if (!id) return;
    const ref = byId.get(id);
    if (ref) {
      ordered.push(ref);
      byId.delete(id);
    }
  };

  pushIfPresent(own?.id);
  pushIfPresent(lastId);
  for (const ref of byId.values()) {
    ordered.push(ref);
  }
  return ordered;
}

export interface HostSyncBatch {
  host: HostRef;
  groupIds: string[];
}

/**
 * Group a set of groups into one batch per host:
 * for each group pick its single best untried host (own server first, then last
 * that worked, then others), and coalesce groups sharing that host.
 */
export function planHostSyncBatches(
  groups: Array<Pick<LocalGroupRecord, 'id' | 'hosts' | 'last_working_host_id'>>,
  options?: {
    ownServer?: OwnServerRef | null;
    triedByGroup?: Map<string, Set<string>>;
  },
): { batches: HostSyncBatch[]; exhaustedGroupIds: string[] } {
  const hostMap = new Map<string, HostSyncBatch>();
  const exhaustedGroupIds: string[] = [];

  for (const g of groups) {
    const exclude = options?.triedByGroup?.get(g.id);
    const ordered = orderHostsForGroup(g.hosts, {
      ownServer: options?.ownServer,
      lastWorkingHostId: g.last_working_host_id,
      excludeIds: exclude,
    });
    if (ordered.length === 0) {
      exhaustedGroupIds.push(g.id);
      continue;
    }
    const chosen = ordered[0];
    // By address too: what one group says about where a server is doesn't count for another
    const place = `${chosen.id}\n${chosen.address}`;
    const existing = hostMap.get(place);
    if (existing) {
      existing.groupIds.push(g.id);
    } else {
      hostMap.set(place, { host: chosen, groupIds: [g.id] });
    }
  }

  return {
    batches: Array.from(hostMap.values()),
    exhaustedGroupIds,
  };
}

/**
 * Take new addresses of a group's hosts from an invite link. Servers the group doesn't
 * list are left out: anyone can write a link, so it proves nothing about them.
 */
export function mergeHostsFromInvite(
  existingHosts: GroupHost[],
  inviteHosts: HostRef[],
): { hosts: GroupHost[]; changed: boolean } {
  let changed = false;
  const hosts = existingHosts.map(host => {
    const address = inviteHosts.find(h => h.id === host.id)?.address;
    const norm = address ? normalizeHostAddress(address) : null;
    if (!norm || 'error' in norm || norm.address === host.address) return host;
    changed = true;
    return { ...host, address: norm.address };
  });
  return { hosts, changed };
}

// ── Merging POST /g/v1/changes replies (protocol section 5) ──────────

export interface MergeChangesState {
  groups: Map<string, Group>;
  /** Key: `${groupId}\n${linkId}` */
  posts: Map<string, GroupPost>;
  /** Key: groupId -> Set of undone share IDs */
  undoneShares: Map<string, Set<string>>;
  /** Key: `${serverId}\n${groupId}` -> cursor string */
  cursors: Map<string, string>;
  /** Open asks keyed by ask ID */
  asks: Map<string, GroupAsk>;
  ignoredAskIds: Set<string>;
  blockedPersonIds: Set<string>;
  /** Key: groupId -> highest confirmed `out.version` (prevents lagging hosts from resurrecting removed groups) */
  outVersions?: Map<string, number>;
}

export interface MergeChangesResult {
  /** Groups whose stored state should be upserted */
  groupsToUpsert: Group[];
  /** Groups where we are confirmed out (removed / left / deleted) */
  groupsOut: Record<string, GroupOutInfo>;
  /** Posts to upsert (keyed by `${group_id}\n${link_id}`) */
  postsToUpsert: GroupPost[];
  /** Posts to remove because every share is now undone */
  postsToDelete: Array<{ groupId: string; linkId: string }>;
  /** New undone share IDs learned from this reply */
  newUndoneShares: Array<{ groupId: string; shareId: string }>;
  /** Updated cursors for `serverId` */
  cursorsToSet: Array<{ serverId: string; groupId: string; cursor: string }>;
  /** Group IDs this host couldn't answer for (explicit `not_here`, or asked but missing from `in`) */
  retryGroupIds: string[];
  /** Group IDs this host positively answered for */
  answeredGroupIds: string[];
  /** Asks that survived filtering */
  asksToUpsert: GroupAsk[];
  /** Whether to page again on this host */
  more: boolean;
}

export function postStateKey(groupId: string, linkId: string): string {
  return `${groupId}\n${linkId}`;
}

export function cursorStateKey(serverId: string, groupId: string): string {
  return `${serverId}\n${groupId}`;
}

function mergeShares(
  existing: PostShare[],
  incoming: PostShare[],
  undoneSet: Set<string>,
): PostShare[] {
  const byId = new Map<string, PostShare>();
  for (const s of existing) {
    if (!undoneSet.has(s.id)) byId.set(s.id, s);
  }
  for (const s of incoming) {
    if (!undoneSet.has(s.id)) byId.set(s.id, s);
  }
  return Array.from(byId.values()).sort((a, b) => {
    if (a.t !== b.t) return a.t - b.t;
    return a.id.localeCompare(b.id);
  });
}

function mergeOnePost(
  existing: GroupPost | undefined,
  incoming: GroupPost,
  undoneSet: Set<string>,
): GroupPost | null {
  const shares = mergeShares(existing?.shares ?? [], incoming.shares ?? [], undoneSet);
  if (shares.length === 0) {
    return null;
  }

  if (!existing) {
    return {
      ...incoming,
      tags: Array.isArray(incoming.tags) ? incoming.tags : [],
      shares,
    };
  }

  // A `ready` post never goes back to `waiting` or `failed`.
  const keepExistingSummary =
    existing.status === 'ready' && incoming.status !== 'ready';
  const takeIncomingSummary =
    incoming.status === 'ready' ||
    (!keepExistingSummary && incoming.updated >= existing.updated);

  if (takeIncomingSummary) {
    return {
      group_id: existing.group_id,
      link_id: existing.link_id,
      url: incoming.url || existing.url,
      content_type: incoming.content_type || existing.content_type,
      title: incoming.title ?? existing.title,
      summary: incoming.summary ?? existing.summary,
      tags: Array.isArray(incoming.tags) ? incoming.tags : existing.tags,
      category: incoming.category ?? existing.category,
      thumbnail: incoming.thumbnail ?? existing.thumbnail,
      status: incoming.status,
      analysed_by: incoming.analysed_by ?? existing.analysed_by,
      shares,
      updated: Math.max(existing.updated, incoming.updated),
    };
  }

  return {
    ...existing,
    shares,
    updated: Math.max(existing.updated, incoming.updated),
  };
}

/**
 * `base.prev` is the hash of the charter in force. While it stays the same, so do the members
 * and past in that charter, whatever a host says now.
 */
function keepCharter(existing: Group | undefined, incoming: Group): Group {
  const before = existing?.base;
  if (!before || !incoming.base || before.prev !== incoming.base.prev) return incoming;
  return { ...incoming, base: { ...incoming.base, members: before.members, past: before.past } };
}

/**
 * Pure merge implementing docs/GROUPS_PROTOCOL.md section 5 "How a phone merges".
 */
export function mergeChangesReply(params: {
  serverId: string;
  askedGroupIds: string[];
  reply: ChangesReply;
  state: MergeChangesState;
  /** Whether this server may tell of any group: the person's own does, or any while restoring */
  trusted?: 'all' | 'new';
}): MergeChangesResult {
  const { serverId, askedGroupIds, reply, state } = params;
  // A server only has a say about groups it hosts, going by what was known before this reply
  const known = new Set(state.groups.keys());
  const hosted = new Set<string>();
  for (const g of state.groups.values()) {
    if (g.hosts.some(h => h.id === serverId)) hosted.add(g.id);
  }
  const maySpeakFor = (groupId: string) =>
    params.trusted === 'all' || hosted.has(groupId) || (params.trusted === 'new' && !known.has(groupId));

  const inSet = new Set(Array.isArray(reply.in) ? reply.in : []);
  const notHereSet = new Set(Array.isArray(reply.not_here) ? reply.not_here : []);

  const groupsToUpsert: Group[] = [];
  const groupsOut: Record<string, GroupOutInfo> = {};
  const postsToUpsertMap = new Map<string, GroupPost>();
  const postsToDeleteMap = new Map<string, { groupId: string; linkId: string }>();
  const newUndoneShares: Array<{ groupId: string; shareId: string }> = [];
  const cursorsToSet: Array<{ serverId: string; groupId: string; cursor: string }> = [];
  const activeGroupIds = new Set<string>(state.groups.keys());

  // 1. Groups: replace unless version is lower (or already marked out at same/higher version)
  if (Array.isArray(reply.groups)) {
    for (const incoming of reply.groups) {
      if (!incoming?.id || !maySpeakFor(incoming.id)) continue;
      const outVer = state.outVersions?.get(incoming.id);
      if (outVer !== undefined && incoming.version <= outVer) {
        continue;
      }
      const existing = state.groups.get(incoming.id);
      if (!existing || incoming.version >= existing.version) {
        const group = keepCharter(existing, incoming);
        groupsToUpsert.push(group);
        state.groups.set(group.id, group);
      }
      if (outVer !== undefined && incoming.version > outVer) {
        state.outVersions?.delete(incoming.id);
      }
      activeGroupIds.add(incoming.id);
    }
  }

  // 2. Out: counts unless version is lower than stored group's version
  if (reply.out && typeof reply.out === 'object') {
    for (const [groupId, outInfo] of Object.entries(reply.out)) {
      if (!outInfo || typeof outInfo.version !== 'number' || !maySpeakFor(groupId)) continue;
      const stored = state.groups.get(groupId);
      if (!stored || outInfo.version >= stored.version) {
        groupsOut[groupId] = outInfo;
        activeGroupIds.delete(groupId);
        state.groups.delete(groupId);
        if (state.outVersions) {
          const prevOut = state.outVersions.get(groupId) ?? -1;
          if (outInfo.version > prevOut) {
            state.outVersions.set(groupId, outInfo.version);
          }
        }
      }
    }
  }

  // 3. Undone shares: always remember every undone share ID we were told.
  // From here on, a group we are not in (any more) is skipped, whatever this host still says about it
  const touchedGroupsForUndone = new Set<string>();
  if (reply.undone && typeof reply.undone === 'object') {
    for (const [groupId, shareIds] of Object.entries(reply.undone)) {
      if (!Array.isArray(shareIds) || shareIds.length === 0) continue;
      if (!activeGroupIds.has(groupId) || !maySpeakFor(groupId)) continue;
      touchedGroupsForUndone.add(groupId);
      let set = state.undoneShares.get(groupId);
      if (!set) {
        set = new Set<string>();
        state.undoneShares.set(groupId, set);
      }
      for (const shareId of shareIds) {
        if (typeof shareId !== 'string' || !shareId) continue;
        if (!set.has(shareId)) {
          set.add(shareId);
          newUndoneShares.push({ groupId, shareId });
        }
      }
    }
  }

  // Apply undone shares to existing cached posts even if the post itself wasn't resent
  if (touchedGroupsForUndone.size > 0) {
    for (const [key, existingPost] of state.posts.entries()) {
      if (!touchedGroupsForUndone.has(existingPost.group_id)) continue;
      const undoneSet = state.undoneShares.get(existingPost.group_id) ?? new Set<string>();
      const remainingShares = existingPost.shares.filter(s => !undoneSet.has(s.id));
      if (remainingShares.length !== existingPost.shares.length) {
        if (remainingShares.length === 0) {
          state.posts.delete(key);
          postsToDeleteMap.set(key, {
            groupId: existingPost.group_id,
            linkId: existingPost.link_id,
          });
        } else {
          const updatedPost: GroupPost = { ...existingPost, shares: remainingShares };
          state.posts.set(key, updatedPost);
          postsToUpsertMap.set(key, updatedPost);
        }
      }
    }
  }

  // 4. Posts: merge shares (union minus undone) and protect ready posts
  if (Array.isArray(reply.posts)) {
    for (const incoming of reply.posts) {
      if (!incoming?.group_id || !incoming?.link_id) continue;
      if (!activeGroupIds.has(incoming.group_id) || !maySpeakFor(incoming.group_id)) continue;
      const key = postStateKey(incoming.group_id, incoming.link_id);
      const undoneSet = state.undoneShares.get(incoming.group_id) ?? new Set<string>();
      const merged = mergeOnePost(state.posts.get(key), incoming, undoneSet);
      if (merged === null) {
        state.posts.delete(key);
        postsToUpsertMap.delete(key);
        postsToDeleteMap.set(key, {
          groupId: incoming.group_id,
          linkId: incoming.link_id,
        });
      } else {
        state.posts.set(key, merged);
        postsToDeleteMap.delete(key);
        postsToUpsertMap.set(key, merged);
      }
    }
  }

  // 5. Cursors (scoped to this serverId)
  if (reply.cursors && typeof reply.cursors === 'object') {
    for (const [groupId, cursor] of Object.entries(reply.cursors)) {
      if (typeof cursor !== 'string') continue;
      if (!activeGroupIds.has(groupId) || !maySpeakFor(groupId)) continue;
      cursorsToSet.push({ serverId, groupId, cursor });
      state.cursors.set(cursorStateKey(serverId, groupId), cursor);
    }
  }

  // 6. Determine which asked groups this host answered vs needs retry on another host
  const answeredGroupIds: string[] = [];
  const retryGroupIds: string[] = [];
  for (const gid of askedGroupIds) {
    if (gid in groupsOut) {
      answeredGroupIds.push(gid);
    } else if (notHereSet.has(gid) || !inSet.has(gid)) {
      retryGroupIds.push(gid);
    } else {
      answeredGroupIds.push(gid);
    }
  }

  // 7. Asks: hide once user is in group, ignored it, or blocked its sender
  const asksToUpsert: GroupAsk[] = [];
  if (Array.isArray(reply.asks)) {
    for (const ask of reply.asks) {
      if (!ask?.id || !ask?.group || !ask?.from?.id) continue;
      if (activeGroupIds.has(ask.group)) continue;
      if (state.ignoredAskIds.has(ask.id)) continue;
      if (state.blockedPersonIds.has(ask.from.id)) continue;
      // It has to come from someone in a group this server hosts, by the name known there
      const sender = [...state.groups.values()]
        .filter(g => maySpeakFor(g.id))
        .flatMap(g => g.members)
        .find(m => m.id === ask.from.id);
      if (!sender) continue;
      const checked: GroupAsk = {
        ...ask,
        from: { id: sender.id, name: sender.name, photo: sender.photo },
      };
      asksToUpsert.push(checked);
      state.asks.set(checked.id, checked);
    }
  }

  return {
    groupsToUpsert,
    groupsOut,
    postsToUpsert: Array.from(postsToUpsertMap.values()),
    postsToDelete: Array.from(postsToDeleteMap.values()),
    newUndoneShares,
    cursorsToSet,
    retryGroupIds,
    answeredGroupIds,
    asksToUpsert,
    more: Boolean(reply.more),
  };
}

// ── People you share other groups with (for asking to join) ──────────

export interface MutualContact {
  person: { id: string; name: string; photo: string | null };
  commonGroupId: string;
  commonGroupName: string;
}

export function findMutualContactsForGroup(params: {
  groups: Group[];
  targetGroupId: string;
  myId: string;
  blockedPersonIds?: Set<string>;
}): MutualContact[] {
  const { groups, targetGroupId, myId, blockedPersonIds } = params;
  const target = groups.find(g => g.id === targetGroupId);
  const alreadyInTarget = new Set(target?.members.map(m => m.id) ?? []);
  const seen = new Set<string>();
  const out: MutualContact[] = [];

  for (const g of groups) {
    if (g.id === targetGroupId) continue;
    for (const m of g.members) {
      if (m.id === myId) continue;
      if (alreadyInTarget.has(m.id)) continue;
      if (blockedPersonIds?.has(m.id)) continue;
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      out.push({
        person: { id: m.id, name: m.name, photo: m.photo },
        commonGroupId: g.id,
        commonGroupName: g.name,
      });
    }
  }

  out.sort((a, b) => a.person.name.localeCompare(b.person.name));
  return out;
}

// ── Legacy queue hand-over ───────────────────────────────────────────

export function legacyHandoverId(item: LegacyPendingItem): string {
  if (item.outboxId) return item.outboxId;
  return deterministicUuidFromString(`legacy-pending|${item.shortcode}|${item.queuedAt}|${item.url}`);
}

export interface LegacyHandoverDeps {
  readLegacy(): Promise<LegacyPendingItem[]>;
  hasAnalyzedLocal(shortcode: string): Promise<boolean>;
  enqueue(entry: EnqueueEntryLike): Promise<void>;
  removeLegacy(item: LegacyPendingItem): Promise<void>;
  recordHandover?(entryId: string, item: LegacyPendingItem): Promise<void>;
}

export interface LegacyHandoverResult {
  handedOver: number;
  failed: number;
}

export async function handOverLegacyQueue(deps: LegacyHandoverDeps): Promise<LegacyHandoverResult> {
  const items = await deps.readLegacy();
  let handedOver = 0;
  let failed = 0;

  for (const item of items) {
    try {
      const id = legacyHandoverId(item);
      const hadBefore = await deps.hasAnalyzedLocal(item.shortcode);
      if (deps.recordHandover) {
        await deps.recordHandover(id, item);
      }
      await deps.enqueue({
        id,
        url: item.url,
        title: item.title || undefined,
        personal: { hadBefore },
        groupIds: [],
      });
      await deps.removeLegacy(item);
      handedOver += 1;
    } catch {
      failed += 1;
    }
  }

  return { handedOver, failed };
}

// ── Outbox result application ────────────────────────────────────────

export interface KnownOutboxMeta {
  shortcode?: string;
  hadBefore?: boolean;
  thumbnailUrl?: string;
  contentType?: 'instagram' | 'youtube' | 'webpage';
  madePlaceholder?: boolean;
}

export interface OutboxEntryEffects {
  baseShortcode: string | null;
  effectiveShortcode: string | null;
  moveShortcode?: { from: string; to: string };
  ensurePlaceholder?: {
    shortcode: string;
    url: string;
    title: string;
    thumbnailUrl?: string;
    contentType: 'instagram' | 'youtube' | 'webpage';
  };
  markAnalyzing?: string;
  markComplete?: { shortcode: string; fetchFromServer: boolean };
  markFailed?: {
    shortcode: string;
    url: string;
    title: string;
    thumbnailUrl?: string;
    contentType?: string;
  };
  removePlaceholder?: string;
  removeAnalyzing?: string;
  failedGroupErrors: Array<{ groupId: string; error: string }>;
  canForget: boolean;
}

export function canForgetEntry(entry: OutboxEntryLike): boolean {
  for (const dest of entry.destinations) {
    if (dest.state === 'waiting' || dest.state === 'sending') return false;
    if (dest.undoPending) return false;
    if (dest.signedOut) return false;
  }
  return true;
}

export function planOutboxEntryEffects(
  entry: OutboxEntryLike,
  ctx: {
    meta?: KnownOutboxMeta;
    hasLocalAnalyzed: (shortcode: string) => boolean;
    hasLocalAny: (shortcode: string) => boolean;
  },
): OutboxEntryEffects {
  const parsed = parseLink(entry.url);
  const baseShortcode = ctx.meta?.shortcode || parsed.shortcode;
  const serverDest = entry.destinations.find(d => d.kind === 'server') ?? null;

  const failedGroupErrors: Array<{ groupId: string; error: string }> = [];
  for (const dest of entry.destinations) {
    if (dest.kind === 'group' && dest.groupId && dest.state === 'failed' && dest.error) {
      failedGroupErrors.push({ groupId: dest.groupId, error: dest.error });
    }
  }

  let effectiveShortcode = baseShortcode;
  let moveShortcode: OutboxEntryEffects['moveShortcode'];
  let ensurePlaceholder: OutboxEntryEffects['ensurePlaceholder'];
  let markAnalyzing: string | undefined;
  let markComplete: OutboxEntryEffects['markComplete'];
  let markFailed: OutboxEntryEffects['markFailed'];
  let removePlaceholder: string | undefined;
  let removeAnalyzing: string | undefined;

  if (serverDest) {
    if (serverDest.shortcode && baseShortcode && serverDest.shortcode !== baseShortcode) {
      effectiveShortcode = serverDest.shortcode;
      moveShortcode = { from: baseShortcode, to: serverDest.shortcode };
    } else if (serverDest.shortcode) {
      effectiveShortcode = serverDest.shortcode;
    }

    const hadBefore =
      serverDest.hadBefore !== null && serverDest.hadBefore !== undefined
        ? serverDest.hadBefore
        : ctx.meta?.hadBefore ?? null;

    const alreadyAnalyzed = effectiveShortcode
      ? ctx.hasLocalAnalyzed(effectiveShortcode) || (baseShortcode ? ctx.hasLocalAnalyzed(baseShortcode) : false)
      : false;

    const isOurs = hadBefore === false || (hadBefore === null && ctx.meta?.madePlaceholder === true);

    if (entry.undone) {
      if (effectiveShortcode && isOurs) {
        removeAnalyzing = effectiveShortcode;
        if (!alreadyAnalyzed) removePlaceholder = effectiveShortcode;
      }
    } else {
      const contentType = ctx.meta?.contentType ?? parsed.contentType;
      const title = entry.title || entry.url;
      const thumbnailUrl = ctx.meta?.thumbnailUrl;

      if (serverDest.state === 'failed' || serverDest.saveState === 'failed') {
        if (effectiveShortcode && !alreadyAnalyzed) {
          markFailed = {
            shortcode: effectiveShortcode,
            url: entry.url,
            title,
            thumbnailUrl,
            contentType,
          };
          removeAnalyzing = effectiveShortcode;
        }
      } else if (serverDest.state === 'cancelled') {
        if (effectiveShortcode && isOurs) {
          removeAnalyzing = effectiveShortcode;
          if (!alreadyAnalyzed) removePlaceholder = effectiveShortcode;
        }
      } else if (serverDest.state === 'waiting' || serverDest.state === 'sending') {
        if (effectiveShortcode && !alreadyAnalyzed) {
          if (!ctx.hasLocalAny(effectiveShortcode)) {
            ensurePlaceholder = {
              shortcode: effectiveShortcode,
              url: entry.url,
              title,
              thumbnailUrl,
              contentType,
            };
          }
          markAnalyzing = effectiveShortcode;
        }
      } else if (serverDest.state === 'sent') {
        if (
          serverDest.saveState === 'processing' ||
          serverDest.saveState === 'queued' ||
          serverDest.saveState === 'retry'
        ) {
          if (effectiveShortcode && !alreadyAnalyzed) {
            if (!ctx.hasLocalAny(effectiveShortcode)) {
              ensurePlaceholder = {
                shortcode: effectiveShortcode,
                url: entry.url,
                title,
                thumbnailUrl,
                contentType,
              };
            }
            markAnalyzing = effectiveShortcode;
          }
        } else if (serverDest.saveState === 'complete' || serverDest.saveState === null) {
          if (effectiveShortcode) {
            markComplete = { shortcode: effectiveShortcode, fetchFromServer: true };
          }
        }
      }
    }
  }

  return {
    baseShortcode,
    effectiveShortcode,
    moveShortcode,
    ensurePlaceholder,
    markAnalyzing,
    markComplete,
    markFailed,
    removePlaceholder,
    removeAnalyzing,
    failedGroupErrors,
    canForget: canForgetEntry(entry),
  };
}

export function classifyServerHostError(err: unknown): 'needs_update' | 'unreachable' | 'other' {
  const status =
    (err as { response?: { status?: number }; status?: number })?.response?.status ??
    (err as { status?: number })?.status;
  if (status === 404) return 'needs_update';
  if (status === 502) return 'unreachable';
  return 'other';
}
