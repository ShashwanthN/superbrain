/**
 * Multi-host group synchronization via POST /g/v1/changes.
 *
 * - Per group, picks ONE host (own server first if it hosts it, then the last
 *   host that worked, then other reachable hosts). Now and then any of them, so
 *   that a phone can't get stuck with a host that is out of date.
 * - Sends ONE request per host covering all groups asked there.
 * - Falls back to the next untried host on `not_here`, missing from `in`, or no answer.
 * - Marks a group unreachable only when no reachable host answered for it.
 */

import * as groupApi from './groupApi';
import groupsService from './groups';
import groupPrefsService from './groupPrefs';
import localDb from './localDb';
import {
  MergeChangesState,
  cursorStateKey,
  mergeChangesReply,
  planHostSyncBatches,
  postStateKey,
} from './groupLogic';
import { Group, GroupAsk, GroupPost, HostRef } from './groupTypes';

const MAX_PAGES_PER_HOST = 25;
/** How often a sync asks any host instead of the last one that worked, which may be out of date */
const LOOK_AROUND_CHANCE = 0.1;

export interface SyncSummary {
  answeredGroupIds: string[];
  unreachableGroupIds: string[];
  removedGroupIds: string[];
  incomingAsks: GroupAsk[];
}

class GroupSyncService {
  private inFlight: Promise<SyncSummary> | null = null;
  private inFlightAll = false;

  /**
   * Sync all known groups (or a specific subset) across their hosts.
   * Serialized so concurrent refreshes never race on cursors or state.
   */
  public syncGroups(onlyGroupIds?: string[]): Promise<SyncSummary> {
    // A sync of everything can share the one that runs. Asked for certain groups, something
    // about them just changed, so the running one may have read the state before
    if (this.inFlight && this.inFlightAll && !onlyGroupIds) {
      return this.inFlight;
    }
    const run = this.enqueue(() => this.runSync(onlyGroupIds));
    this.inFlightAll = !onlyGroupIds;
    return run;
  }

  /**
   * Fetch every group the person is in on these hosts, known to this phone or not.
   * Used after restoring a recovery code. Returns how many hosts answered.
   */
  public async syncFromHosts(hosts: HostRef[]): Promise<number> {
    let answered = 0;
    await this.enqueue(async () => {
      const state = await this.loadState();
      await Promise.all(
        hosts.map(async host => {
          try {
            const asked = new Set<string>();
            for (let page = 0; page < MAX_PAGES_PER_HOST; page++) {
              const cursors: Record<string, string | null> = {};
              for (const gid of asked) {
                cursors[gid] = state.cursors.get(cursorStateKey(host.id, gid)) ?? null;
              }
              const reply = await groupApi.fetchChangesFromHost(host, cursors);
              const merged = mergeChangesReply({
                serverId: host.id,
                askedGroupIds: [...asked],
                reply,
                state,
                trusted: 'new',
              });
              await localDb.applyMergedChanges(merged, { workingHostId: host.id, syncedAt: Date.now() });
              if (page === 0) answered += 1;
              for (const c of merged.cursorsToSet) asked.add(c.groupId);
              if (!merged.more) break;
            }
          } catch {
            // Another host may know the same groups
          }
        }),
      );
      await groupPrefsService.syncNativeGroups();
      await groupPrefsService.publishShareTargets();
      return this.runSync();
    });
    return answered;
  }

  private enqueue(work: () => Promise<SyncSummary>): Promise<SyncSummary> {
    const before = this.inFlight ?? Promise.resolve();
    const run: Promise<SyncSummary> = before
      .then(work, work)
      .finally(() => {
        if (this.inFlight === run) this.inFlight = null;
      });
    this.inFlight = run;
    this.inFlightAll = false;
    return run;
  }

  private async loadState(): Promise<MergeChangesState> {
    const [groups, posts, undoneShares, cursors, ignoredAskIds, blocked, asks, outVersions] =
      await Promise.all([
        localDb.getGroups(),
        localDb.getAllGroupPosts(),
        localDb.getAllUndoneShares(),
        localDb.getAllGroupCursors(),
        localDb.getIgnoredAskIds(),
        localDb.getBlockedPeople(),
        localDb.getGroupAsks(),
        localDb.getGroupOuts(),
      ]);
    return {
      groups: new Map<string, Group>(groups.map(g => [g.id, g])),
      posts: new Map<string, GroupPost>(posts.map(p => [postStateKey(p.group_id, p.link_id), p])),
      undoneShares,
      cursors,
      asks: new Map<string, GroupAsk>(asks.map(a => [a.id, a])),
      ignoredAskIds,
      blockedPersonIds: new Set(blocked.map(b => b.id)),
      outVersions,
    };
  }

  private async runSync(onlyGroupIds?: string[]): Promise<SyncSummary> {
    const identity = await groupsService.getIdentity();
    if (!identity) {
      return {
        answeredGroupIds: [],
        unreachableGroupIds: [],
        removedGroupIds: [],
        incomingAsks: [],
      };
    }

    const [allGroups, state] = await Promise.all([localDb.getGroups(), this.loadState()]);

    const groupFilter = onlyGroupIds ? new Set(onlyGroupIds) : null;
    const pendingGroups = groupFilter
      ? allGroups.filter(g => groupFilter.has(g.id))
      : allGroups;

    if (pendingGroups.length === 0) {
      return {
        answeredGroupIds: [],
        unreachableGroupIds: [],
        removedGroupIds: [],
        incomingAsks: await localDb.getVisibleGroupAsks(),
      };
    }

    const ownServer = groupsService.getOwnServerRef();
    const triedByGroup = new Map<string, Set<string>>();
    const lookAround = Math.random() < LOOK_AROUND_CHANCE;
    const pendingById = new Map(
      pendingGroups.map(g => [
        g.id,
        lookAround
          ? { ...g, last_working_host_id: null, hosts: [...g.hosts].sort(() => Math.random() - 0.5) }
          : g,
      ]),
    );
    const answeredSet = new Set<string>();
    const unreachableSet = new Set<string>();
    const removedSet = new Set<string>();
    let nativeGroupsDirty = false;
    const now = Date.now();

    while (pendingById.size > 0) {
      const { batches, exhaustedGroupIds } = planHostSyncBatches(
        Array.from(pendingById.values()),
        { ownServer, triedByGroup },
      );

      for (const gid of exhaustedGroupIds) {
        pendingById.delete(gid);
        if (!answeredSet.has(gid) && !removedSet.has(gid)) {
          unreachableSet.add(gid);
        }
      }

      if (batches.length === 0) break;

      await Promise.all(
        batches.map(async batch => {
          const { host } = batch;
          let activeGroupIds = [...batch.groupIds];
          for (const gid of activeGroupIds) {
            let set = triedByGroup.get(gid);
            if (!set) {
              set = new Set<string>();
              triedByGroup.set(gid, set);
            }
            set.add(host.id);
          }

          try {
            for (let page = 0; page < MAX_PAGES_PER_HOST && activeGroupIds.length > 0; page++) {
              const reqGroups: Record<string, string | null> = {};
              for (const gid of activeGroupIds) {
                reqGroups[gid] = state.cursors.get(cursorStateKey(host.id, gid)) ?? null;
              }

              const reply = await groupApi.fetchChangesFromHost(host, reqGroups);
              const merged = mergeChangesReply({
                serverId: host.id,
                askedGroupIds: activeGroupIds,
                reply,
                state,
                trusted: host.id === ownServer?.id ? 'all' : undefined,
              });

              await localDb.applyMergedChanges(merged, {
                workingHostId: host.id,
                syncedAt: now,
              });

              if (merged.groupsToUpsert.length > 0 || Object.keys(merged.groupsOut).length > 0) {
                nativeGroupsDirty = true;
              }

              for (const gid of Object.keys(merged.groupsOut)) {
                removedSet.add(gid);
                pendingById.delete(gid);
                unreachableSet.delete(gid);
              }

              for (const gid of merged.answeredGroupIds) {
                answeredSet.add(gid);
                pendingById.delete(gid);
                unreachableSet.delete(gid);
              }

              // Keep groups that this host couldn't answer in `pendingById` so next iteration tries another host
              activeGroupIds = activeGroupIds.filter(
                gid => !merged.retryGroupIds.includes(gid) && !(gid in merged.groupsOut),
              );

              if (!merged.more) break;
            }
          } catch {
            // Host failed to answer: leave its groups in `pendingById` so we try the next host
          }
        }),
      );
    }

    // Persist unreachable status on groups that no host could answer for
    const unreachableGroupIds = Array.from(unreachableSet);
    if (unreachableGroupIds.length > 0) {
      await localDb.markGroupsUnreachable(unreachableGroupIds, true);
    }
    const answeredGroupIds = Array.from(answeredSet);
    if (answeredGroupIds.length > 0) {
      await localDb.markGroupsUnreachable(answeredGroupIds, false);
    }

    if (nativeGroupsDirty) {
      await Promise.all([
        groupPrefsService.syncNativeGroups(),
        groupPrefsService.publishShareTargets(),
      ]);
    }

    // A new name or photo that couldn't be sent before
    if (answeredGroupIds.length > 0) {
      groupsService.sendPendingProfile(answeredGroupIds).catch(() => {});
    }

    const incomingAsks = await localDb.getVisibleGroupAsks();
    return {
      answeredGroupIds,
      unreachableGroupIds,
      removedGroupIds: Array.from(removedSet),
      incomingAsks,
    };
  }
}

const groupSyncService = new GroupSyncService();
export default groupSyncService;
