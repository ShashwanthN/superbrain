/**
 * Local preferences for Groups: "Group only" default, per-group pin, mute, and last-used time.
 * Keeps native Android outbox groups, preferences, and share targets in sync.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { GroupPreferenceEntry, GroupPreferencesMap } from './groupTypes';
import { orderHostsForGroup, pickQuickGroups } from './groupLogic';
import { resolveGroupBlobUrl } from './groupAddress';
import localDb from './localDb';
import apiService from './api';
import * as nativeOutbox from './nativeOutbox';

const GROUP_PREFS_KEY = '@superbrain_group_prefs_v2';
const GROUP_ONLY_DEFAULT_KEY = '@superbrain_group_only_default_v1';

class GroupPrefsService {
  private prefs: GroupPreferencesMap = {};
  private groupOnlyDefault = false;
  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  private ownServerHostId: string | null = null;

  public setOwnServerHostId(hostId: string | null): void {
    this.ownServerHostId = hostId;
  }

  public async load(): Promise<void> {
    if (this.loaded) return;
    if (!this.loadPromise) {
      this.loadPromise = (async () => {
        try {
          const [prefsRaw, groupOnlyRaw] = await Promise.all([
            AsyncStorage.getItem(GROUP_PREFS_KEY),
            AsyncStorage.getItem(GROUP_ONLY_DEFAULT_KEY),
          ]);
          if (prefsRaw) {
            const parsed = JSON.parse(prefsRaw);
            if (parsed && typeof parsed === 'object') {
              this.prefs = parsed as GroupPreferencesMap;
            }
          }
          this.groupOnlyDefault = groupOnlyRaw === '1';
        } catch {
          this.prefs = {};
          this.groupOnlyDefault = false;
        } finally {
          this.loaded = true;
          this.loadPromise = null;
        }
      })();
    }
    return this.loadPromise;
  }

  public async getGroupOnlyDefault(): Promise<boolean> {
    await this.load();
    return this.groupOnlyDefault;
  }

  public async setGroupOnlyDefault(enabled: boolean): Promise<void> {
    await this.load();
    this.groupOnlyDefault = enabled;
    await AsyncStorage.setItem(GROUP_ONLY_DEFAULT_KEY, enabled ? '1' : '0');
    await this.syncNativePreferences();
  }

  public async getPrefs(): Promise<GroupPreferencesMap> {
    await this.load();
    return { ...this.prefs };
  }

  public async getGroupPref(groupId: string): Promise<GroupPreferenceEntry> {
    await this.load();
    return { ...(this.prefs[groupId] ?? {}) };
  }

  public async setPinned(groupId: string, pinned: boolean): Promise<void> {
    await this.load();
    this.prefs[groupId] = { ...(this.prefs[groupId] ?? {}), pinned };
    await this.persistPrefs();
    await this.publishShareTargets();
  }

  public async setMuted(groupId: string, muted: boolean): Promise<void> {
    await this.load();
    this.prefs[groupId] = { ...(this.prefs[groupId] ?? {}), muted };
    await this.persistPrefs();
    await this.syncNativeGroups();
  }

  public async markGroupsUsed(groupIds: string[]): Promise<void> {
    if (groupIds.length === 0) return;
    await this.load();
    const now = Date.now();
    for (const id of groupIds) {
      this.prefs[id] = { ...(this.prefs[id] ?? {}), lastUsedAt: now };
    }
    await this.persistPrefs();
    await this.publishShareTargets();
  }

  public async removeGroupPref(groupId: string): Promise<void> {
    await this.load();
    if (groupId in this.prefs) {
      delete this.prefs[groupId];
      await this.persistPrefs();
    }
    await this.syncNativeGroups();
    await this.publishShareTargets();
  }

  public async clearAllGroupPrefs(): Promise<void> {
    await this.load();
    this.prefs = {};
    await this.persistPrefs();
    await this.syncNativeGroups();
    await this.publishShareTargets();
  }

  private async persistPrefs(): Promise<void> {
    await AsyncStorage.setItem(GROUP_PREFS_KEY, JSON.stringify(this.prefs));
  }

  public async syncNativePreferences(): Promise<void> {
    if (!nativeOutbox.isAvailable) return;
    await this.load();
    try {
      const blocked = await localDb.getBlockedPeople();
      await nativeOutbox.setPreferences({
        groupOnly: this.groupOnlyDefault,
        blocked: blocked.map(person => person.id),
      });
    } catch (e) {
      console.warn('Failed to sync native outbox preferences:', e);
    }
  }

  /**
   * Call nativeOutbox.setGroups whenever groups, hosts, names, photos, or mutes change.
   */
  public async syncNativeGroups(): Promise<void> {
    if (!nativeOutbox.isAvailable) return;
    try {
      await this.load();
      const allGroups = await localDb.getGroups();
      const serverCfg = apiService.getCurrentServerConfig();
      const ownServer =
        serverCfg && this.ownServerHostId
          ? { id: this.ownServerHostId, url: serverCfg.url }
          : null;

      const nativeGroups: nativeOutbox.NativeGroup[] = allGroups.map(g => {
        const ordered = orderHostsForGroup(g.hosts, {
          ownServer,
          lastWorkingHostId: g.last_working_host_id,
        });
        const photoUrl = resolveGroupBlobUrl(g.photo, ordered, g.last_working_host_id);
        return {
          id: g.id,
          name: g.name,
          photoUrl: photoUrl ?? undefined,
          hosts: ordered,
          muted: Boolean(this.prefs[g.id]?.muted),
        };
      });
      await nativeOutbox.setGroups(nativeGroups);
    } catch (e) {
      console.warn('Failed to sync native groups:', e);
    }
  }

  public async publishShareTargets(): Promise<void> {
    if (!nativeOutbox.isAvailable) return;
    try {
      await this.load();
      const allGroups = await localDb.getGroups();
      const best = pickQuickGroups(allGroups, this.prefs, 3);
      await nativeOutbox.setShareTargets(best.map(g => g.id));
    } catch (e) {
      console.warn('Failed to publish share targets:', e);
    }
  }
}

const groupPrefsService = new GroupPrefsService();
export default groupPrefsService;
