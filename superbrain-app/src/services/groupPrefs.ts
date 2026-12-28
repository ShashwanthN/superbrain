/**
 * Local preferences for Groups: "Group only" default, per-group pin, mute, and last-used time.
 * Keeps the native Android outbox preferences and share targets in sync.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  GroupPreferenceEntry,
  GroupPreferencesMap,
  HubGroupRecord,
  groupPrefKey,
} from './hubTypes';
import { pickQuickGroups } from './groupLogic';
import localDb from './localDb';
import * as nativeOutbox from './nativeOutbox';

const GROUP_PREFS_KEY = '@superbrain_group_prefs_v1';
const GROUP_ONLY_DEFAULT_KEY = '@superbrain_group_only_default_v1';

class GroupPrefsService {
  private prefs: GroupPreferencesMap = {};
  private groupOnlyDefault = false;
  private loaded = false;
  private loadPromise: Promise<void> | null = null;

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

  public async getGroupPref(origin: string, groupId: string): Promise<GroupPreferenceEntry> {
    await this.load();
    return { ...(this.prefs[groupPrefKey(origin, groupId)] ?? {}) };
  }

  public async setPinned(origin: string, groupId: string, pinned: boolean): Promise<void> {
    await this.load();
    const key = groupPrefKey(origin, groupId);
    this.prefs[key] = { ...(this.prefs[key] ?? {}), pinned };
    await this.persistPrefs();
    await this.publishShareTargets();
  }

  public async setMuted(origin: string, groupId: string, muted: boolean): Promise<void> {
    await this.load();
    const key = groupPrefKey(origin, groupId);
    this.prefs[key] = { ...(this.prefs[key] ?? {}), muted };
    await this.persistPrefs();
    await this.syncNativePreferences();
  }

  public async markGroupsUsed(refs: Array<{ origin: string; groupId: string }>): Promise<void> {
    if (refs.length === 0) return;
    await this.load();
    const now = Date.now();
    for (const ref of refs) {
      const key = groupPrefKey(ref.origin, ref.groupId);
      this.prefs[key] = { ...(this.prefs[key] ?? {}), lastUsedAt: now };
    }
    await this.persistPrefs();
    await this.publishShareTargets();
  }

  public async removeHubPrefs(origin: string): Promise<void> {
    await this.load();
    const prefix = `${origin}\n`;
    let changed = false;
    for (const key of Object.keys(this.prefs)) {
      if (key.startsWith(prefix)) {
        delete this.prefs[key];
        changed = true;
      }
    }
    if (changed) {
      await this.persistPrefs();
    }
    await this.syncNativePreferences();
    await this.publishShareTargets();
  }

  public async removeGroupPref(origin: string, groupId: string): Promise<void> {
    await this.load();
    const key = groupPrefKey(origin, groupId);
    if (key in this.prefs) {
      delete this.prefs[key];
      await this.persistPrefs();
      await this.syncNativePreferences();
    }
    await this.publishShareTargets();
  }

  public async getQuickGroups(groups: HubGroupRecord[], limit = 3): Promise<HubGroupRecord[]> {
    await this.load();
    return pickQuickGroups(groups, this.prefs, limit);
  }

  private async persistPrefs(): Promise<void> {
    await AsyncStorage.setItem(GROUP_PREFS_KEY, JSON.stringify(this.prefs));
  }

  public async syncNativePreferences(): Promise<void> {
    if (!nativeOutbox.isAvailable) return;
    await this.load();
    const mutedGroups: nativeOutbox.GroupRef[] = [];
    for (const [key, entry] of Object.entries(this.prefs)) {
      if (!entry?.muted) continue;
      const sep = key.indexOf('\n');
      if (sep <= 0) continue;
      mutedGroups.push({
        origin: key.slice(0, sep),
        groupId: key.slice(sep + 1),
      });
    }
    try {
      await nativeOutbox.setPreferences({
        groupOnly: this.groupOnlyDefault,
        mutedGroups,
      });
    } catch (e) {
      console.warn('Failed to sync native outbox preferences:', e);
    }
  }

  public async publishShareTargets(): Promise<void> {
    if (!nativeOutbox.isAvailable) return;
    try {
      await this.load();
      const allGroups = await localDb.getHubGroups();
      const best = pickQuickGroups(allGroups, this.prefs, 3);
      const targets: nativeOutbox.ShareTarget[] = best.map(g => ({
        origin: g.hub_origin,
        groupId: g.id,
        name: g.name,
        photoUrl: g.photo_url ?? undefined,
      }));
      await nativeOutbox.setShareTargets(targets);
    } catch (e) {
      console.warn('Failed to publish share targets:', e);
    }
  }
}

const groupPrefsService = new GroupPrefsService();
export default groupPrefsService;
