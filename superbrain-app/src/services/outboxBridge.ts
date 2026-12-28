/**
 * Connects the React Native app to the native Android outbox (nativeOutbox.ts).
 *
 * When nativeOutbox.isAvailable is true:
 *  - Keeps setServer() synced with apiService at startup and on every URL/token change.
 *  - Listens to onHubSignedOut and signs out locally.
 *  - Hands over any legacy items still sitting in AsyncStorage (@superbrain_pending_analyses)
 *    with a fixed deterministic UUID per item, removing from the old queue only after enqueue().
 *  - Applies outbox results (oneTap shares, shortcode moves, analyzing/complete/failed, undo)
 *    on startup and on onOutboxChanged, then forgets finished entries.
 *
 * When nativeOutbox.isAvailable is false, everything falls back cleanly to JS sending.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import apiService from './api';
import hubsService from './hubs';
import localDb from './localDb';
import postsCache from './postsCache';
import groupPrefsService from './groupPrefs';
import * as nativeOutbox from './nativeOutbox';
import {
  KnownOutboxMeta,
  handOverLegacyQueue,
  planOutboxEntryEffects,
} from './groupLogic';
import { randomUuidV4 } from './uuid';
import { Post } from '../types';

const OUTBOX_META_KEY = '@superbrain_outbox_meta_v1';

export type OutboxUpdateEvent = {
  postsChanged: boolean;
  needsServerSync: boolean;
  activeShortcodes: string[];
};

type OutboxListener = (event: OutboxUpdateEvent) => void;

class OutboxBridge {
  private started = false;
  private initPromise: Promise<void> | null = null;
  private meta: Record<string, KnownOutboxMeta> = {};
  private metaLoaded = false;
  private activeShortcodes = new Set<string>();
  private listeners = new Set<OutboxListener>();
  private syncQueue: Promise<OutboxUpdateEvent> = Promise.resolve({
    postsChanged: false,
    needsServerSync: false,
    activeShortcodes: [],
  });
  private subscriptions: nativeOutbox.Subscription[] = [];
  private unsubscribeServerConfig: (() => void) | null = null;

  public subscribe(listener: OutboxListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public getActiveShortcodes(): Set<string> {
    return new Set(this.activeShortcodes);
  }

  private emit(event: OutboxUpdateEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (e) {
        console.warn('outboxBridge listener error:', e);
      }
    }
  }

  private async loadMeta(): Promise<void> {
    if (this.metaLoaded) return;
    try {
      const raw = await AsyncStorage.getItem(OUTBOX_META_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          this.meta = parsed as Record<string, KnownOutboxMeta>;
        }
      }
    } catch {
      this.meta = {};
    } finally {
      this.metaLoaded = true;
    }
  }

  private async saveMeta(): Promise<void> {
    try {
      await AsyncStorage.setItem(OUTBOX_META_KEY, JSON.stringify(this.meta));
    } catch (e) {
      console.warn('Failed to persist outbox meta:', e);
    }
  }

  public async initialize(): Promise<void> {
    if (!nativeOutbox.isAvailable) return;
    if (this.started) return;
    if (!this.initPromise) {
      this.initPromise = (async () => {
        await this.loadMeta();

        // 1. Keep server settings synced
        const pushServer = async (config: { url: string; token: string } | null) => {
          try {
            await nativeOutbox.setServer(config);
          } catch (e) {
            console.warn('Failed to sync server config to native outbox:', e);
          }
        };
        await pushServer(apiService.getCurrentServerConfig());
        this.unsubscribeServerConfig = apiService.subscribeServerConfig(cfg => {
          pushServer(cfg);
        });

        // 2. Sync preferences & share targets
        await groupPrefsService.syncNativePreferences();
        await groupPrefsService.publishShareTargets();

        // 3. Listen to native events
        this.subscriptions.push(
          nativeOutbox.onOutboxChanged(() => {
            this.syncFromNative().catch(() => {});
          }),
        );
        this.subscriptions.push(
          nativeOutbox.onHubSignedOut(origin => {
            hubsService.handleNativeSignedOut(origin).catch(() => {});
          }),
        );

        await hubsService.signOutHubsWithoutKey().catch(() => {});

        // 4. Hand over any legacy pending items once (idempotent via fixed deterministic UUID)
        await handOverLegacyQueue({
          readLegacy: () => postsCache.readLegacyPendingAnalyses(),
          hasAnalyzedLocal: async shortcode => {
            const existing = await localDb.getPost(shortcode);
            return Boolean(existing?.analyzed_at && !existing.processing);
          },
          recordHandover: async (entryId, item) => {
            this.meta[entryId] = {
              shortcode: item.shortcode,
              thumbnailUrl: item.thumbnail_url,
              contentType:
                item.content_type === 'instagram' ||
                item.content_type === 'youtube' ||
                item.content_type === 'webpage'
                  ? item.content_type
                  : undefined,
            };
            await this.saveMeta();
          },
          enqueue: entry => nativeOutbox.enqueue(entry),
          removeLegacy: item => postsCache.removeLegacyPendingItemOnly(item),
        });

        // 5. Apply any results produced while JS was not running
        await this.syncFromNative();

        this.started = true;
      })().finally(() => {
        this.initPromise = null;
      });
    }
    return this.initPromise;
  }

  /**
   * Queue a new save (personal, groups, or both) through the native outbox.
   * Returns the entry ID so Undo can reference it.
   */
  public async enqueueSave(params: {
    url: string;
    shortcode: string;
    title?: string;
    thumbnailUrl?: string;
    contentType?: 'instagram' | 'youtube' | 'webpage';
    personal: boolean;
    hadBefore: boolean;
    hubs: { origin: string; groupIds: string[] }[];
  }): Promise<string> {
    await this.loadMeta();
    const id = randomUuidV4();
    this.meta[id] = {
      shortcode: params.shortcode,
      hadBefore: params.hadBefore,
      thumbnailUrl: params.thumbnailUrl,
      contentType: params.contentType,
    };
    await this.saveMeta();

    if (params.personal) {
      this.activeShortcodes.add(params.shortcode);
    }

    await nativeOutbox.enqueue({
      id,
      url: params.url,
      title: params.title || undefined,
      personal: params.personal ? { hadBefore: params.hadBefore } : null,
      hubs: params.hubs,
    });
    nativeOutbox.sendNow().catch(() => {});
    return id;
  }

  public async undoSave(entryId: string): Promise<void> {
    if (!nativeOutbox.isAvailable) return;
    await nativeOutbox.undo(entryId);
    await this.syncFromNative();
  }

  /**
   * Read nativeOutbox.list(), apply every result to localDb / postsCache / collections,
   * and forget finished entries. Serialized so concurrent events never race.
   */
  public syncFromNative(): Promise<OutboxUpdateEvent> {
    if (!nativeOutbox.isAvailable) {
      return Promise.resolve({ postsChanged: false, needsServerSync: false, activeShortcodes: [] });
    }
    const run = this.syncQueue.then(() => this.runSyncFromNative());
    this.syncQueue = run.catch(() => ({
      postsChanged: false,
      needsServerSync: false,
      activeShortcodes: Array.from(this.activeShortcodes),
    }));
    return run;
  }

  private async runSyncFromNative(): Promise<OutboxUpdateEvent> {
    await this.loadMeta();
    const entries = await nativeOutbox.list();
    if (entries.length === 0) {
      this.activeShortcodes.clear();
      return { postsChanged: false, needsServerSync: false, activeShortcodes: [] };
    }

    const localPosts = await localDb.getAllPosts();
    const localByShortcode = new Map<string, Post>(localPosts.map(p => [p.shortcode, p]));

    const nextActive = new Set<string>();
    const toForget: string[] = [];
    const hubsToRefresh = new Set<string>();
    let postsChanged = false;
    let needsServerSync = false;
    let metaDirty = false;

    for (const entry of entries) {
      const meta = this.meta[entry.id];
      const effects = planOutboxEntryEffects(entry, {
        meta,
        hasLocalAnalyzed: sc => {
          const p = localByShortcode.get(sc);
          return Boolean(p?.analyzed_at && !p.processing);
        },
        hasLocalAny: sc => localByShortcode.has(sc),
      });

      if (effects.moveShortcode) {
        const { from, to } = effects.moveShortcode;
        await postsCache.moveShortcode(from, to);
        const existing = localByShortcode.get(from);
        if (existing) {
          if (!localByShortcode.has(to)) {
            localByShortcode.set(to, { ...existing, shortcode: to });
          }
          localByShortcode.delete(from);
        }
        this.meta[entry.id] = { ...(this.meta[entry.id] ?? {}), shortcode: to };
        metaDirty = true;
        postsChanged = true;
      }

      if (effects.removePlaceholder) {
        await postsCache.removePostFromCache(effects.removePlaceholder);
        localByShortcode.delete(effects.removePlaceholder);
        postsChanged = true;
      }

      if (effects.ensurePlaceholder) {
        const ph = effects.ensurePlaceholder;
        const placeholder: Post = {
          shortcode: ph.shortcode,
          url: ph.url,
          username: '',
          title: ph.title,
          summary: '',
          tags: [],
          music: '',
          category: 'other',
          content_type: ph.contentType,
          thumbnail_url: ph.thumbnailUrl,
          processing: true,
        };
        await postsCache.savePosts([placeholder]);
        localByShortcode.set(ph.shortcode, placeholder);
        this.meta[entry.id] = { ...this.meta[entry.id], madePlaceholder: true };
        metaDirty = true;
        postsChanged = true;
      }

      if (effects.markFailed) {
        const f = effects.markFailed;
        await postsCache.markAsFailed(f.shortcode, f.url, f.title, f.thumbnailUrl, f.contentType);
        localByShortcode.delete(f.shortcode);
        postsChanged = true;
      }

      if (effects.removeAnalyzing) {
        if (postsCache.isAnalyzing(effects.removeAnalyzing)) {
          await postsCache.markAnalysisComplete(effects.removeAnalyzing);
          postsChanged = true;
        }
      }

      if (effects.markAnalyzing) {
        await postsCache.removeFailed(effects.markAnalyzing);
        if (!postsCache.isAnalyzing(effects.markAnalyzing)) {
          await postsCache.markAsAnalyzing(effects.markAnalyzing);
          postsChanged = true;
        }
        nextActive.add(effects.markAnalyzing);
      }

      if (effects.markComplete) {
        if (postsCache.isAnalyzing(effects.markComplete.shortcode)) {
          await postsCache.markAnalysisComplete(effects.markComplete.shortcode);
          postsChanged = true;
        }
        if (effects.markComplete.fetchFromServer) {
          needsServerSync = true;
        }
      }

      for (const skipped of effects.skippedGroups) {
        hubsToRefresh.add(skipped.origin);
      }

      if (effects.canForget) {
        toForget.push(entry.id);
      } else if (effects.effectiveShortcode && entry.destinations.some(d => d.kind === 'server' && d.state !== 'cancelled' && d.state !== 'failed')) {
        nextActive.add(effects.effectiveShortcode);
      }
    }

    if (toForget.length > 0) {
      const forgotten = await nativeOutbox.forget(toForget);
      for (const id of forgotten) {
        if (id in this.meta) {
          delete this.meta[id];
          metaDirty = true;
        }
      }
    }

    if (metaDirty) {
      await this.saveMeta();
    }

    for (const origin of hubsToRefresh) {
      hubsService.refreshHubGroups(origin).catch(() => {});
    }

    this.activeShortcodes = nextActive;

    const event: OutboxUpdateEvent = {
      postsChanged,
      needsServerSync,
      activeShortcodes: Array.from(nextActive),
    };
    if (postsChanged || needsServerSync) {
      this.emit(event);
    }
    return event;
  }

  public dispose(): void {
    for (const sub of this.subscriptions) sub.remove();
    this.subscriptions = [];
    this.unsubscribeServerConfig?.();
    this.unsubscribeServerConfig = null;
    this.started = false;
  }
}

const outboxBridge = new OutboxBridge();
export default outboxBridge;
