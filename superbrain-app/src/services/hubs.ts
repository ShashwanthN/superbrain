/**
 * Registry of hubs the phone is signed in to (multiple hubs supported).
 *
 * Keeps hub keys strictly separate from src/services/api.ts and stores each key
 * behind the HubKeyStore interface so it can later move to Android Keystore.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';
import { HubClient, probeHub } from './hubApi';
import {
  normalizeHubOrigin,
  parseInviteLink,
  isShareDeepLink,
  isInviteDeepLink,
  parseDeepLink,
} from './hubAddress';
import {
  Group,
  HubGroupRecord,
  HubInfo,
  HubRequestRecord,
  Me,
  SavedHub,
} from './hubTypes';
import localDb from './localDb';
import apiService from './api';
import * as nativeOutbox from './nativeOutbox';
import groupPrefsService from './groupPrefs';
import { unlinkOwnServerFromHub } from './groupLogic';

export {
  normalizeHubOrigin,
  parseInviteLink,
  isShareDeepLink,
  isInviteDeepLink,
  parseDeepLink,
};

const HUBS_LIST_KEY = '@superbrain_hubs_v1';
const HUB_KEY_PREFIX = '@superbrain_hub_key_v1:';

/**
 * Storage boundary for hub bearer keys (`sbu_...`).
 *
 * TODO: Replace the AsyncStorage implementation below with the Android Keystore-backed
 * native module once that module is ready.
 */
export interface HubKeyStore {
  getKey(origin: string): Promise<string | null>;
  setKey(origin: string, key: string, userId?: string): Promise<void>;
  deleteKey(origin: string): Promise<void>;
}

const asyncStorageKeyStore: HubKeyStore = {
  async getKey(origin: string): Promise<string | null> {
    return AsyncStorage.getItem(`${HUB_KEY_PREFIX}${origin}`);
  },
  async setKey(origin: string, key: string): Promise<void> {
    await AsyncStorage.setItem(`${HUB_KEY_PREFIX}${origin}`, key);
  },
  async deleteKey(origin: string): Promise<void> {
    await AsyncStorage.removeItem(`${HUB_KEY_PREFIX}${origin}`);
  },
};

const nativeKeyStore: HubKeyStore = {
  async getKey(origin: string): Promise<string | null> {
    return nativeOutbox.getHubKey(origin);
  },
  async setKey(origin: string, key: string, userId?: string): Promise<void> {
    if (!userId) {
      throw new Error('Missing user ID for native hub key storage.');
    }
    await nativeOutbox.setHub({ origin, key, userId });
    // If an old AsyncStorage copy exists, remove it only after confirming native read-back
    const legacyKey = await AsyncStorage.getItem(`${HUB_KEY_PREFIX}${origin}`);
    if (legacyKey !== null) {
      const readBack = await nativeOutbox.getHubKey(origin);
      if (readBack === key) {
        await AsyncStorage.removeItem(`${HUB_KEY_PREFIX}${origin}`);
      }
    }
  },
  async deleteKey(origin: string): Promise<void> {
    await nativeOutbox.removeHub(origin);
    await AsyncStorage.removeItem(`${HUB_KEY_PREFIX}${origin}`);
  },
};

export type HubsChangeEvent = {
  hubs: SavedHub[];
  signedOutHub?: { origin: string; name: string; reason: 'unauthorized' | 'manual' | 'deleted' };
};

type HubsListener = (event: HubsChangeEvent) => void;

class HubsService {
  private keyStore: HubKeyStore = nativeOutbox.isAvailable ? nativeKeyStore : asyncStorageKeyStore;
  private hubs: SavedHub[] = [];
  private loaded = false;
  private loadingPromise: Promise<SavedHub[]> | null = null;
  private clients = new Map<string, HubClient>();
  private listeners = new Set<HubsListener>();
  private pendingSignOutNotice: { origin: string; name: string } | null = null;

  /** Allow swapping in the native Keystore-backed store at startup. */
  public setKeyStore(store: HubKeyStore): void {
    this.keyStore = store;
    this.clients.clear();
  }

  public subscribe(listener: HubsListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(signedOutHub?: HubsChangeEvent['signedOutHub']): void {
    const snapshot = [...this.hubs];
    for (const listener of this.listeners) {
      try {
        listener({ hubs: snapshot, signedOutHub });
      } catch (e) {
        console.warn('hubs listener error:', e);
      }
    }
  }

  public consumePendingSignOutNotice(): { origin: string; name: string } | null {
    const notice = this.pendingSignOutNotice;
    this.pendingSignOutNotice = null;
    return notice;
  }

  private async persist(): Promise<void> {
    await AsyncStorage.setItem(HUBS_LIST_KEY, JSON.stringify(this.hubs));
  }

  public async loadHubs(): Promise<SavedHub[]> {
    if (this.loaded) return [...this.hubs];
    if (!this.loadingPromise) {
      this.loadingPromise = (async () => {
        try {
          const raw = await AsyncStorage.getItem(HUBS_LIST_KEY);
          if (raw) {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) {
              const valid: SavedHub[] = [];
              const lost: { origin: string; name: string }[] = [];
              for (const item of parsed) {
                if (!item || typeof item.origin !== 'string' || !item.me) continue;
                const norm = normalizeHubOrigin(item.origin);
                if ('error' in norm) continue;
                const me = item.me as Me;
                let key = await this.keyStore.getKey(norm.origin);
                // One-time migration from AsyncStorage into the native Keystore module
                if (nativeOutbox.isAvailable) {
                  const legacyStorageKey = `${HUB_KEY_PREFIX}${norm.origin}`;
                  const legacyKey = await AsyncStorage.getItem(legacyStorageKey);
                  if (!key && legacyKey) {
                    await nativeOutbox.setHub({
                      origin: norm.origin,
                      key: legacyKey,
                      userId: me.id,
                    });
                    const readBack = await nativeOutbox.getHubKey(norm.origin);
                    if (readBack === legacyKey) {
                      await AsyncStorage.removeItem(legacyStorageKey);
                    }
                    key = readBack;
                  } else if (key && legacyKey) {
                    // Already migrated earlier, remove the leftover copy after verifying read-back
                    if (key === legacyKey) {
                      await AsyncStorage.removeItem(legacyStorageKey);
                    }
                  } else if (key) {
                    // Tell native outbox about signed-in hub on startup (ensures alerts/targets are active)
                    await nativeOutbox.setHub({
                      origin: norm.origin,
                      key,
                      userId: me.id,
                    }).catch(() => {});
                  }
                }
                const name = typeof item.name === 'string' && item.name ? item.name : norm.origin;
                if (!key) {
                  lost.push({ origin: norm.origin, name });
                  continue;
                }
                valid.push({
                  origin: norm.origin,
                  name,
                  signup: item.signup === 'open' ? 'open' : 'closed',
                  me,
                  addedAt: typeof item.addedAt === 'string' ? item.addedAt : new Date().toISOString(),
                });
              }
              this.hubs = valid;
              // The hub refused the key while the app was closed, or the phone lost it
              for (const hub of lost) {
                await this.keyStore.deleteKey(hub.origin);
                await localDb.clearHubData(hub.origin);
                await groupPrefsService.removeHubPrefs(hub.origin);
                this.pendingSignOutNotice = hub;
              }
              if (lost.length > 0) await this.persist();
            }
          }
        } catch (e) {
          console.warn('Failed to load hubs:', e);
          this.hubs = [];
        } finally {
          this.loaded = true;
          this.loadingPromise = null;
        }
        return [...this.hubs];
      })();
    }
    return this.loadingPromise;
  }

  public getHubsSync(): SavedHub[] {
    return [...this.hubs];
  }

  public async getHub(origin: string): Promise<SavedHub | null> {
    const norm = normalizeHubOrigin(origin);
    if ('error' in norm) return null;
    await this.loadHubs();
    return this.hubs.find(h => h.origin === norm.origin) ?? null;
  }

  public async isSignedInTo(origin: string): Promise<boolean> {
    const hub = await this.getHub(origin);
    if (!hub) return false;
    const key = await this.keyStore.getKey(hub.origin);
    return Boolean(key);
  }

  /**
   * Returns a dedicated HubClient for one exact normalized origin.
   * Never shares keys across origins.
   */
  public getClient(origin: string): HubClient {
    const norm = normalizeHubOrigin(origin);
    if ('error' in norm) {
      throw new Error(norm.error);
    }
    const existing = this.clients.get(norm.origin);
    if (existing) return existing;

    const client = new HubClient(norm.origin, {
      getKey: () => this.keyStore.getKey(norm.origin),
      onUnauthorized: async () => {
        await this.handleUnauthorized(norm.origin);
      },
    });
    this.clients.set(norm.origin, client);
    return client;
  }

  /** Normalise and verify a hub address via GET /v1/hub. */
  public checkHub(input: string): Promise<{ origin: string; info: HubInfo }> {
    return probeHub(input);
  }

  public getDeviceName(): string {
    const os = Platform.OS === 'ios' ? 'iPhone' : Platform.OS === 'android' ? 'Android phone' : 'Device';
    return `SuperBrain (${os})`;
  }

  /** Persist a hub account immediately after POST /auth/verify succeeds. */
  public async saveAuthenticatedHub(
    origin: string,
    info: HubInfo,
    key: string,
    me: Me,
  ): Promise<SavedHub> {
    const norm = normalizeHubOrigin(origin);
    if ('error' in norm) throw new Error(norm.error);
    await this.loadHubs();

    await this.keyStore.setKey(norm.origin, key, me.id);
    const saved: SavedHub = {
      origin: norm.origin,
      name: info.name,
      signup: info.signup,
      me,
      addedAt: new Date().toISOString(),
    };
    const idx = this.hubs.findIndex(h => h.origin === norm.origin);
    if (idx >= 0) {
      saved.addedAt = this.hubs[idx].addedAt;
      this.hubs[idx] = saved;
    } else {
      this.hubs.push(saved);
    }
    await this.persist();
    this.emit();
    return saved;
  }

  public async updateHubMe(origin: string, me: Me): Promise<void> {
    const norm = normalizeHubOrigin(origin);
    if ('error' in norm) return;
    await this.loadHubs();
    const idx = this.hubs.findIndex(h => h.origin === norm.origin);
    if (idx < 0) return;
    this.hubs[idx] = { ...this.hubs[idx], me };
    await this.persist();
    this.emit();
  }

  public async refreshMe(origin: string): Promise<Me> {
    const client = this.getClient(origin);
    const me = await client.getMe();
    await this.updateHubMe(origin, me);
    return me;
  }

  /** Native code may have been refused before anything here was listening. */
  public async signOutHubsWithoutKey(): Promise<void> {
    for (const hub of await this.loadHubs()) {
      if (!(await this.keyStore.getKey(hub.origin))) await this.handleUnauthorized(hub.origin);
    }
  }

  public async handleNativeSignedOut(origin: string): Promise<void> {
    const norm = normalizeHubOrigin(origin);
    if ('error' in norm) return;
    await this.handleUnauthorized(norm.origin);
  }

  private async handleUnauthorized(origin: string): Promise<void> {
    await this.loadHubs();
    const existing = this.hubs.find(h => h.origin === origin);
    const name = existing?.name || origin;
    this.pendingSignOutNotice = { origin, name };
    await this.clearLocalHub(origin, 'unauthorized');
  }

  private async clearLocalHub(
    origin: string,
    reason: 'unauthorized' | 'manual' | 'deleted',
  ): Promise<void> {
    await this.loadHubs();
    const existing = this.hubs.find(h => h.origin === origin);
    const name = existing?.name || origin;

    await this.keyStore.deleteKey(origin);
    this.clients.delete(origin);
    this.hubs = this.hubs.filter(h => h.origin !== origin);
    await this.persist();
    await localDb.clearHubData(origin);
    await groupPrefsService.removeHubPrefs(origin);

    this.emit({ origin, name, reason });
  }

  /** Sign out of one hub (turns off own-server summary linking, revokes key, clears key + local rows). */
  public async signOut(origin: string): Promise<void> {
    const norm = normalizeHubOrigin(origin);
    if ('error' in norm) return;
    // Best-effort unlink "Use my server for summaries" before revoking the hub key
    try {
      const serverCfg = apiService.getCurrentServerConfig();
      if (serverCfg) {
        const linked = await apiService.getLinkedHubs(4000).catch(() => []);
        const match = linked.find(h => h.origin === norm.origin);
        if (match) {
          await unlinkOwnServerFromHub({
            origin: norm.origin,
            serverId: match.server_id,
            deleteOwnServerHub: o => apiService.deleteLinkedHub(o, 4000),
            deleteHubServer: id => this.getClient(norm.origin).deleteServer(id),
          });
        }
      }
    } catch {
      // Best effort: server might be offline or too old
    }
    try {
      await this.getClient(norm.origin).signOut();
    } catch {
      // Best effort: if offline or already revoked, still clear local session
    }
    await this.clearLocalHub(norm.origin, 'manual');
  }

  /** Called after DELETE /v1/me succeeds. */
  public async finishAccountDeleted(origin: string): Promise<void> {
    const norm = normalizeHubOrigin(origin);
    if ('error' in norm) return;
    await this.clearLocalHub(norm.origin, 'deleted');
  }

  /** Cached groups across all hubs (instant, offline-safe). */
  public async getCachedGroups(origin?: string): Promise<HubGroupRecord[]> {
    return localDb.getHubGroups(origin);
  }

  /** Refresh groups for one hub and update localDb + share targets. */
  public async refreshHubGroups(origin: string): Promise<Group[]> {
    const client = this.getClient(origin);
    const groups = await client.listGroups();
    await localDb.replaceHubGroups(client.origin, groups);
    await groupPrefsService.publishShareTargets();
    return groups;
  }

  /** Refresh groups across every connected hub. Errors per hub are returned alongside results. */
  public async refreshAllGroups(): Promise<{
    groups: HubGroupRecord[];
    errors: Array<{ origin: string; name: string; error: unknown }>;
  }> {
    const hubs = await this.loadHubs();
    const errors: Array<{ origin: string; name: string; error: unknown }> = [];

    await Promise.all(
      hubs.map(async hub => {
        try {
          await this.refreshHubGroups(hub.origin);
        } catch (error) {
          errors.push({ origin: hub.origin, name: hub.name, error });
        }
      }),
    );

    const groups = await localDb.getHubGroups();
    return { groups, errors };
  }

  /** Refresh requests across every connected hub and update localDb. */
  public async refreshAllRequests(): Promise<{
    requests: HubRequestRecord[];
    incomingCount: number;
    errors: Array<{ origin: string; name: string; error: unknown }>;
  }> {
    const hubs = await this.loadHubs();
    const errors: Array<{ origin: string; name: string; error: unknown }> = [];

    await Promise.all(
      hubs.map(async hub => {
        try {
          const res = await this.getClient(hub.origin).listRequests();
          await localDb.replaceHubRequests(hub.origin, res.incoming ?? [], res.sent ?? []);
        } catch (error) {
          errors.push({ origin: hub.origin, name: hub.name, error });
        }
      }),
    );

    const requests = await localDb.getHubRequests();
    const incomingCount = requests.filter(r => r.direction === 'incoming').length;
    return { requests, incomingCount, errors };
  }

  public async getCachedRequests(): Promise<{
    requests: HubRequestRecord[];
    incomingCount: number;
  }> {
    const requests = await localDb.getHubRequests();
    const incomingCount = requests.filter(r => r.direction === 'incoming').length;
    return { requests, incomingCount };
  }
}

const hubsService = new HubsService();
export default hubsService;
