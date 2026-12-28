/**
 * Posts cache service — now backed by localDb (SQLite) instead of AsyncStorage.
 *
 * Post data (the main feed) is stored in the local SQLite database for:
 *   • No storage limits
 *   • Instant offline reads
 *   • No re-parsing from JSON on every launch
 *
 * Lightweight metadata (analyzing posts, failed posts, pending mutations)
 * remains in AsyncStorage since they are small and transient.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { Post, FailedPost } from '../types';
import apiService from './api';
import localDb from './localDb';
import { collectionsService } from './collections';
import { decideSave } from './saveOutcome';
import * as nativeOutbox from './nativeOutbox';
import { LegacyPendingItem } from './groupLogic';

const ANALYZING_POSTS_KEY = '@superbrain_analyzing_posts';
const FAILED_POSTS_KEY = '@superbrain_failed_posts';
const PENDING_MUTATIONS_KEY = '@superbrain_pending_post_mutations';
const PENDING_ANALYSES_KEY  = '@superbrain_pending_analyses';

type PendingPostMutation =
  | { type: 'delete'; shortcode: string }
  | { type: 'update'; shortcode: string; updates: Record<string, string> };

export type PendingAnalysis = {
  url:           string;
  shortcode:     string;
  title:         string;
  thumbnail_url?: string;
  content_type?: string;
  queuedAt:      string;
};

class PostsCacheService {
  private analyzingPosts: Set<string> = new Set();

  // ── In-memory caches for lightweight metadata ─────────────────────
  private failedPosts: FailedPost[] = [];
  // Offline mutation queue — flushed next time online
  private pendingMutationsList: PendingPostMutation[] = [];
  // Links the server has not confirmed yet, resent until it does
  private pendingAnalysesList: PendingAnalysis[] = [];

  // Tail of the chain of writes; starts with the initial load
  private writes: Promise<unknown>;
  private sending = new Map<string, Promise<void>>();
  private flushing: Promise<boolean> | null = null;

  constructor() {
    this.writes = this.preWarm();
  }

  /** Run a read-modify-write after the initial load and after earlier ones. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writes.then(fn);
    this.writes = run.catch(() => {});
    return run;
  }

  private async preWarm(): Promise<void> {
    try {
      const [analyzingRaw, failedRaw, pendingRaw, pendingAnalysesRaw] = await Promise.all([
        AsyncStorage.getItem(ANALYZING_POSTS_KEY),
        AsyncStorage.getItem(FAILED_POSTS_KEY),
        AsyncStorage.getItem(PENDING_MUTATIONS_KEY),
        AsyncStorage.getItem(PENDING_ANALYSES_KEY),
      ]);
      if (analyzingRaw) this.analyzingPosts = new Set(JSON.parse(analyzingRaw));
      if (failedRaw) this.failedPosts = JSON.parse(failedRaw);
      if (pendingRaw) this.pendingMutationsList = JSON.parse(pendingRaw);
      if (pendingAnalysesRaw) this.pendingAnalysesList = JSON.parse(pendingAnalysesRaw);
    } catch (e) {
      console.error('PostsCache preWarm error:', e);
    }
  }

  private async store(key: string, value: unknown): Promise<void> {
    try {
      await AsyncStorage.setItem(key, JSON.stringify(value));
    } catch (error) {
      console.error(`Error saving ${key}:`, error);
    }
  }

  // ─── Pending post mutations (offline delete/update) ───────────────

  /** Queue a post delete/update to be flushed when online. */
  async enqueuePendingMutation(m: PendingPostMutation): Promise<void> {
    await this.exclusive(async () => {
      // De-duplicate: replace older entry with same type+shortcode
      this.pendingMutationsList = this.pendingMutationsList.filter(
        x => !(x.type === m.type && x.shortcode === m.shortcode)
      );
      this.pendingMutationsList.push(m);
      await this.store(PENDING_MUTATIONS_KEY, this.pendingMutationsList);
    });
  }

  /** Replay queued post mutations. Removes ones that succeed or get 4xx. Keeps network failures. */
  async flushPendingPostMutations(): Promise<void> {
    const queued = await this.exclusive(async () => [...this.pendingMutationsList]);
    if (queued.length === 0) return;
    const done = new Set<PendingPostMutation>();
    for (const m of queued) {
      try {
        if (m.type === 'delete') {
          await apiService.deletePost(m.shortcode);
        } else if (m.type === 'update') {
          await apiService.updatePost(m.shortcode, m.updates);
        }
        done.add(m);
      } catch (e: any) {
        if (e?.response) done.add(m); // HTTP error (4xx/5xx) = discard
        // network error — retry next time
      }
    }
    await this.exclusive(async () => {
      this.pendingMutationsList = this.pendingMutationsList.filter(m => !done.has(m));
      await this.store(PENDING_MUTATIONS_KEY, this.pendingMutationsList);
    });
  }

  hasPendingMutations(): boolean {
    return this.pendingMutationsList.length > 0;
  }

  // ─── Pending analysis queue (share → resent until the server has it) ────

  async readLegacyPendingAnalyses(): Promise<LegacyPendingItem[]> {
    return this.exclusive(async () => [...this.pendingAnalysesList]);
  }

  /** Remove one item from the old pending queue without altering analyzing state (used after outbox handover). */
  async removeLegacyPendingItemOnly(item: LegacyPendingItem): Promise<void> {
    await this.exclusive(async () => {
      const before = this.pendingAnalysesList.length;
      this.pendingAnalysesList = this.pendingAnalysesList.filter(
        x => !(x.shortcode === item.shortcode && x.queuedAt === item.queuedAt && x.url === item.url),
      );
      if (this.pendingAnalysesList.length !== before) {
        await this.store(PENDING_ANALYSES_KEY, this.pendingAnalysesList);
      }
    });
  }

  /** Queue a link and mark it as analyzing. Await this before sending it. */
  async enqueuePendingAnalysis(a: PendingAnalysis): Promise<void> {
    if (!nativeOutbox.isAvailable) {
      await this.exclusive(async () => {
        // De-duplicate by shortcode
        this.pendingAnalysesList = this.pendingAnalysesList.filter(x => x.shortcode !== a.shortcode);
        this.pendingAnalysesList.push(a);
        await this.store(PENDING_ANALYSES_KEY, this.pendingAnalysesList);
      });
    }
    // A failed entry would make HomeScreen remove the new placeholder
    await this.removeFailed(a.shortcode);
    await this.markAsAnalyzing(a.shortcode);
  }

  /** Drop a link from the queue (deleted by the user). Returns true if it was queued. */
  async removePendingAnalysis(shortcode: string): Promise<boolean> {
    const removed = await this.exclusive(async () => {
      const before = this.pendingAnalysesList.length;
      this.pendingAnalysesList = this.pendingAnalysesList.filter(x => x.shortcode !== shortcode);
      if (this.pendingAnalysesList.length === before) return false;
      await this.store(PENDING_ANALYSES_KEY, this.pendingAnalysesList);
      return true;
    });
    if (removed) await this.markAnalysisComplete(shortcode);
    return removed;
  }

  /** Send one queued link. `force` asks the server to redo an earlier analysis. */
  sendPendingAnalysis(shortcode: string, force = false): Promise<void> {
    if (nativeOutbox.isAvailable) {
      // On Android the native outbox is the sole sender of new saves
      return nativeOutbox.sendNow();
    }
    let sending = this.sending.get(shortcode);
    if (!sending) {
      sending = this.send(shortcode, force)
        .catch(error => console.error('Error sending queued analysis:', error))
        .finally(() => this.sending.delete(shortcode));
      this.sending.set(shortcode, sending);
    }
    return sending;
  }

  private async send(shortcode: string, force: boolean): Promise<void> {
    const find = () => this.pendingAnalysesList.find(x => x.shortcode === shortcode);
    await this.exclusive(async () => {});
    const queued = find();
    if (!queued) return;

    const reply = await apiService.submitForAnalysis(queued.url, force);
    const outcome = decideSave(reply);
    const entry = find();
    if (!entry) return; // deleted while it was being sent
    // Shared again meanwhile: a failure of the earlier request doesn't count for this one
    if (outcome.action === 'failed' && entry !== queued) return;

    const id = outcome.serverShortcode || shortcode;
    if (id !== shortcode) await this.moveShortcode(shortcode, id);

    if (outcome.action === 'pending') return;

    if (outcome.action === 'failed') {
      await this.markAsFailed(id, entry.url, entry.title, entry.thumbnail_url, entry.content_type);
    } else if (!outcome.keepPlaceholder) {
      const fresh = await apiService.getRecentPosts(50);
      await this.savePosts(fresh);
      // An older cached post may not be among the recent ones
      if (reply?.data && !fresh.some(p => p.shortcode === id)) {
        const local = await localDb.getPost(id);
        await this.savePosts([{ ...local, ...reply.data, shortcode: id }]);
      }
    }

    await this.removePendingAnalysis(id);
    if (outcome.keepPlaceholder) await this.markAsAnalyzing(id);
  }

  /** The server knows a link under another ID (short links): move everything to it. */
  async moveShortcode(from: string, to: string): Promise<void> {
    const placeholder = await localDb.getPost(from);
    if (placeholder) {
      if (!(await localDb.getPost(to))) await this.savePosts([{ ...placeholder, shortcode: to }]);
      await this.removePostFromCache(from);
    }
    await this.exclusive(async () => {
      this.pendingAnalysesList = this.pendingAnalysesList
        .filter(x => x.shortcode !== to)
        .map(x => (x.shortcode === from ? { ...x, shortcode: to } : x));
      await this.store(PENDING_ANALYSES_KEY, this.pendingAnalysesList);
      if (this.analyzingPosts.delete(from)) this.analyzingPosts.add(to);
      await this.store(ANALYZING_POSTS_KEY, Array.from(this.analyzingPosts));
    });
    await this.removeFailed(from);
    await collectionsService.replacePostIds(new Map([[from, to]]));
  }

  /**
   * Resend every queued link, one at a time. Only one flush runs at once.
   * Resolves to true if any link left the queue. Can take minutes: don't block on it.
   */
  flushPendingAnalyses(): Promise<boolean> {
    if (nativeOutbox.isAvailable) {
      // Never send from JS when the native outbox is active
      return Promise.resolve(false);
    }
    if (!this.flushing) {
      this.flushing = this.runFlush().finally(() => {
        this.flushing = null;
      });
    }
    return this.flushing;
  }

  private async runFlush(): Promise<boolean> {
    await this.exclusive(async () => {});
    const tried = new Set<string>();
    let resolved = false;
    for (;;) {
      // Re-read each time: links can be added or removed during a flush
      const next = this.pendingAnalysesList.find(a => !tried.has(a.shortcode));
      if (!next) return resolved;
      tried.add(next.shortcode);
      await this.sendPendingAnalysis(next.shortcode);
      if (!this.isPendingAnalysis(next.shortcode)) resolved = true;
    }
  }

  /** Fail the placeholders of links the server accepted but then gave up on. */
  async failAbandonedAnalyses(skipShortcodes?: Set<string>): Promise<void> {
    await this.exclusive(async () => {});
    for (const shortcode of this.getAnalyzingPosts()) {
      if (this.isPendingAnalysis(shortcode)) continue;
      if (skipShortcodes?.has(shortcode)) continue;
      if (!(await apiService.isAnalysisGone(shortcode))) continue;
      // Shared again or deleted while we were asking
      if (this.isPendingAnalysis(shortcode) || !this.isAnalyzing(shortcode)) continue;
      if (skipShortcodes?.has(shortcode)) continue;
      const post = await localDb.getPost(shortcode);
      if (post && !post.analyzed_at) {
        await this.markAsFailed(shortcode, post.url, post.title, post.thumbnail_url, post.content_type);
      }
      await this.markAnalysisComplete(shortcode);
    }
  }

  hasPendingAnalyses(): boolean {
    return this.pendingAnalysesList.length > 0;
  }

  isPendingAnalysis(shortcode: string): boolean {
    return this.pendingAnalysesList.some(a => a.shortcode === shortcode);
  }

  // ─── Analyzing posts tracking ─────────────────────────────────────

  /**
   * Mark a post as currently being analyzed
   */
  async markAsAnalyzing(shortcode: string): Promise<void> {
    await this.exclusive(async () => {
      this.analyzingPosts.add(shortcode);
      await this.store(ANALYZING_POSTS_KEY, Array.from(this.analyzingPosts));
    });
  }

  /**
   * Mark a post as analysis complete
   */
  async markAnalysisComplete(shortcode: string): Promise<void> {
    await this.exclusive(async () => {
      this.analyzingPosts.delete(shortcode);
      await this.store(ANALYZING_POSTS_KEY, Array.from(this.analyzingPosts));
    });
  }

  /**
   * Check if a post is currently being analyzed
   */
  isAnalyzing(shortcode: string): boolean {
    return this.analyzingPosts.has(shortcode);
  }

  /**
   * Get all analyzing posts
   */
  getAnalyzingPosts(): string[] {
    return Array.from(this.analyzingPosts);
  }

  // ─── Post storage — delegated to localDb ──────────────────────────

  /**
   * Save posts to local SQLite database.
   */
  async savePosts(posts: Post[]): Promise<void> {
    try {
      await localDb.upsertPosts(posts);
    } catch (error) {
      console.error('Error saving posts to local DB:', error);
    }
  }

  /**
   * Get all posts from local SQLite database (instant, no network).
   */
  async getCachedPosts(): Promise<Post[] | null> {
    try {
      const posts = await localDb.getAllPosts();
      return posts.length > 0 ? posts : null;
    } catch (error) {
      console.error('Error reading posts from local DB:', error);
      return null;
    }
  }

  /**
   * Check if local DB has data — always "valid" since it's persistent.
   */
  isCacheValid(): boolean {
    // Local DB is always valid — its data persists. Sync happens in background.
    return true;
  }

  /**
   * @deprecated Use isCacheValid() (sync) instead.
   */
  async isCacheValidAsync(): Promise<boolean> {
    return this.isCacheValid();
  }

  /**
   * Get posts from local DB (always returns data if DB has posts).
   */
  async getValidCachedPosts(): Promise<Post[] | null> {
    return this.getCachedPosts();
  }

  /**
   * Clear the local database.
   */
  async clearCache(): Promise<void> {
    // Queued links would otherwise bring posts back
    await this.exclusive(async () => {
      this.pendingAnalysesList = [];
      this.analyzingPosts.clear();
      await this.store(PENDING_ANALYSES_KEY, []);
      await this.store(ANALYZING_POSTS_KEY, []);
    });
    try {
      await localDb.clearAll();
    } catch (error) {
      console.error('Error clearing local DB:', error);
    }
  }

  /**
   * Update a single post in local DB.
   */
  async updatePostInCache(updatedPost: Post): Promise<void> {
    try {
      await localDb.upsertPosts([updatedPost]);
    } catch (error) {
      console.error('Error updating post in local DB:', error);
    }
  }

  /**
   * Remove a post from local DB.
   */
  async removePostFromCache(shortcode: string): Promise<void> {
    try {
      await localDb.deletePost(shortcode);
    } catch (error) {
      console.error('Error removing post from local DB:', error);
    }
  }

  // ─── Failed posts ────────────────────────────────────────────────

  /** Returns failed posts from memory, once loaded. */
  async getFailedPosts(): Promise<FailedPost[]> {
    return this.exclusive(async () => this.failedPosts);
  }

  async markAsFailed(
    shortcode: string,
    url: string,
    title: string,
    thumbnail_url?: string,
    content_type?: string,
  ): Promise<void> {
    await this.exclusive(async () => {
      const entry: FailedPost = { shortcode, url, title: title || url, thumbnail_url, content_type, failedAt: new Date().toISOString() };
      this.failedPosts = [entry, ...this.failedPosts.filter(p => p.shortcode !== shortcode)];
      await this.store(FAILED_POSTS_KEY, this.failedPosts);
    });
    await this.removePostFromCache(shortcode);
  }

  async removeFailed(shortcode: string): Promise<void> {
    await this.exclusive(async () => {
      this.failedPosts = this.failedPosts.filter(p => p.shortcode !== shortcode);
      await this.store(FAILED_POSTS_KEY, this.failedPosts);
    });
  }
}

export default new PostsCacheService();
