/**
 * Pure decision logic for Groups stage C/D/E.
 *
 * Pure TypeScript: NO React Native imports so it runs cleanly in Node tests.
 */

import {
  ChangesResponse,
  CreatedHubServer,
  DeletedGroupPost,
  Group,
  GroupPost,
  GroupPreferencesMap,
  HubGroupRecord,
  OwnServerHubLink,
  PostSharer,
  groupPrefKey,
} from './hubTypes';
import { parseLink } from './linkId';
import { deterministicUuidFromString } from './uuid';

export const MAX_GROUPS_PER_SHARE = 2;
export const QUICK_GROUPS_LIMIT = 3;

// ── Structural mirrors of nativeOutbox.ts (avoids importing react-native) ──

export type DestinationStateLike = 'waiting' | 'sending' | 'sent' | 'failed' | 'cancelled';

export interface DestinationLike {
  kind: 'server' | 'hub';
  origin: string | null;
  groupIds: string[];
  state: DestinationStateLike;
  undoPending: boolean;
  signedOut: boolean;
  shortcode: string | null;
  saveState: 'complete' | 'processing' | 'queued' | 'retry' | 'failed' | null;
  skippedGroupIds: string[];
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
  hubs: { origin: string; groupIds: string[] }[];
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

export function pickQuickGroups(
  groups: HubGroupRecord[],
  prefs: GroupPreferencesMap,
  limit = QUICK_GROUPS_LIMIT,
): HubGroupRecord[] {
  const scored = groups.map(group => {
    const pref = prefs[groupPrefKey(group.hub_origin, group.id)];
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

export interface SelectedGroupRef {
  origin: string;
  groupId: string;
}

export function buildHubShareItems(
  selected: SelectedGroupRef[],
): { origin: string; groupIds: string[] }[] {
  const byOrigin = new Map<string, string[]>();
  const seen = new Set<string>();
  let total = 0;

  for (const item of selected) {
    const key = groupPrefKey(item.origin, item.groupId);
    if (seen.has(key)) continue;
    if (total >= MAX_GROUPS_PER_SHARE) {
      throw new Error(`You can pick up to ${MAX_GROUPS_PER_SHARE} groups at a time.`);
    }
    seen.add(key);
    total += 1;
    const existing = byOrigin.get(item.origin);
    if (existing) {
      existing.push(item.groupId);
    } else {
      byOrigin.set(item.origin, [item.groupId]);
    }
  }

  return Array.from(byOrigin.entries()).map(([origin, groupIds]) => ({
    origin,
    groupIds,
  }));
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

export function formatSharers(sharers: PostSharer[]): string {
  if (!sharers || sharers.length === 0) return 'Unknown';
  const names = sharers.map(s => s.person?.name || 'Someone');
  if (names.length === 1) return names[0];
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  const rest = names.length - 2;
  return `${names[0]}, ${names[1]} and ${rest} ${rest === 1 ? 'other' : 'others'}`;
}

// ── Legacy queue hand-over ───────────────────────────────────────────

/**
 * Derive a fixed UUID for a legacy pending item so a crash between
 * outbox.enqueue() and removing the old queue entry is completely idempotent.
 */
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

/**
 * Hand every pending item from the old AsyncStorage queue to the native outbox.
 * Removes an item from the old queue ONLY after enqueue() succeeded.
 * Safe to interrupt and re-run at any point.
 */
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
        hubs: [],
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
  /** The outbox bridge added this link's placeholder (a one-tap share). */
  madePlaceholder?: boolean;
}

export interface LocalPostSummary {
  shortcode: string;
  analyzed_at?: string;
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
  skippedGroups: Array<{ origin: string; groupIds: string[] }>;
  signedOutOrigins: string[];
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

  const skippedGroups: Array<{ origin: string; groupIds: string[] }> = [];
  const signedOutOrigins: string[] = [];

  for (const dest of entry.destinations) {
    if (dest.kind === 'hub') {
      if (dest.skippedGroupIds.length > 0 && dest.origin) {
        skippedGroups.push({ origin: dest.origin, groupIds: [...dest.skippedGroupIds] });
      }
      if (dest.signedOut && dest.origin && !signedOutOrigins.includes(dest.origin)) {
        signedOutOrigins.push(dest.origin);
      }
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

    // Only a placeholder this share made goes away with it, never an earlier save's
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
          // Server owns the post and either explicitly finished or is an older server (200 without header)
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
    skippedGroups,
    signedOutOrigins,
    canForget: canForgetEntry(entry),
  };
}

// ── Applying a POST /changes reply ───────────────────────────────────

export interface ChangesPlan {
  groups: Group[];
  droppedGroupIds: string[];
  resetGroupIds: string[];
  postsToUpsert: GroupPost[];
  postsToDelete: DeletedGroupPost[];
  nextCursors: Record<string, number>;
  shouldContinue: boolean;
  incomingRequests: number;
}

export function planChangesReply(
  reply: ChangesResponse,
  existingGroupIds: string[],
  existingCursors: Record<string, number>,
): ChangesPlan {
  const groups = Array.isArray(reply.groups) ? reply.groups : [];
  const activeGroupIds = new Set(groups.map(g => g.id));

  const droppedGroupIds = existingGroupIds.filter(id => !activeGroupIds.has(id));
  const resetGroupIds = (Array.isArray(reply.reset) ? reply.reset : []).filter(id =>
    activeGroupIds.has(id),
  );
  const postsToUpsert = (Array.isArray(reply.posts) ? reply.posts : []).filter(p =>
    activeGroupIds.has(p.group_id),
  );
  const postsToDelete = (Array.isArray(reply.deleted) ? reply.deleted : []).filter(d =>
    activeGroupIds.has(d.group_id),
  );

  // Start from existing cursors, drop removed groups and reset groups, then apply returned cursors
  const nextCursors: Record<string, number> = {};
  for (const [groupId, cursor] of Object.entries(existingCursors)) {
    if (activeGroupIds.has(groupId) && !resetGroupIds.includes(groupId)) {
      nextCursors[groupId] = cursor;
    }
  }
  if (reply.cursors && typeof reply.cursors === 'object') {
    for (const [groupId, cursor] of Object.entries(reply.cursors)) {
      if (activeGroupIds.has(groupId) && typeof cursor === 'number' && Number.isFinite(cursor)) {
        nextCursors[groupId] = cursor;
      }
    }
  }

  return {
    groups,
    droppedGroupIds,
    resetGroupIds,
    postsToUpsert,
    postsToDelete,
    nextCursors,
    shouldContinue: Boolean(reply.more),
    incomingRequests:
      typeof reply.incoming_requests === 'number' && Number.isFinite(reply.incoming_requests)
        ? reply.incoming_requests
        : 0,
  };
}

// ── Linking your own SuperBrain server to a hub ──────────────────────

export function classifyOwnServerHubsError(err: unknown): 'needs_update' | 'other' {
  const status = (err as { response?: { status?: number }; status?: number })?.response?.status ??
    (err as { status?: number })?.status;
  if (status === 404) return 'needs_update';
  return 'other';
}

export async function linkOwnServerToHub(deps: {
  origin: string;
  serverName: string;
  createHubServer: (name: string) => Promise<CreatedHubServer>;
  putOwnServerHub: (payload: {
    origin: string;
    name: string;
    server_id: string;
    key: string;
  }) => Promise<OwnServerHubLink>;
  deleteHubServer: (serverId: string) => Promise<void>;
}): Promise<OwnServerHubLink> {
  const created = await deps.createHubServer(deps.serverName);
  try {
    return await deps.putOwnServerHub({
      origin: deps.origin,
      name: created.name,
      server_id: created.id,
      key: created.key,
    });
  } catch (err) {
    // Clean up the newly created hub server registration if the own server failed to accept it
    await deps.deleteHubServer(created.id).catch(() => {});
    throw err;
  }
}

export async function unlinkOwnServerFromHub(deps: {
  origin: string;
  serverId: string | null;
  deleteOwnServerHub: (origin: string) => Promise<void>;
  deleteHubServer: (serverId: string) => Promise<void>;
}): Promise<void> {
  await deps.deleteOwnServerHub(deps.origin);
  if (deps.serverId) {
    await deps.deleteHubServer(deps.serverId).catch(() => {});
  }
}
