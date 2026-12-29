import axios, { AxiosError } from 'axios';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Post, ApiResponse, QueueStatus, DatabaseStats, RetryQueueItem, Collection, OpenCodePlan, OpenCodeSettings } from '../types';
import { TaxonomyPayload } from './taxonomySupport';
import { SaveReply } from './saveOutcome';
import {
  AddToLibraryRequest,
  AddToLibraryResponse,
  HostRef,
  ServerHostInfo,
  ServerHostProof,
} from './groupTypes';

export type AnalyzeReply = SaveReply & { data?: Post };

const ACCESS_TOKEN_LENGTH = 8;

// Request timeouts
const DEFAULT_TIMEOUT = 10000; // 10s for reads
const ANALYSIS_TIMEOUT = 60000; // 60s for analysis (subprocess)
const OPENCODE_TIMEOUT = 30000; // 30s: the server may fetch the model list first
const MAX_RETRIES = 2;
const RETRY_BASE_DELAY = 1000; // 1s, doubles each retry

function normalizeAccessToken(token: string | null): string | null {
  if (!token) {
    return null;
  }
  const sanitized = token.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
  if (sanitized.length !== ACCESS_TOKEN_LENGTH) {
    return null;
  }
  return sanitized;
}

/** Normalise a raw API post so that thumbnail_url always resolves to an image. */
function normalizePost(p: any): Post {
  const post = { ...p } as Post;
  // Backend sends `thumbnail`; frontend UI uses `thumbnail_url`
  if (!post.thumbnail_url && post.thumbnail) {
    post.thumbnail_url = post.thumbnail;
  }
  return post;
}

class ApiService {
  private apiToken: string | null = null;
  // Default only for development/fallback; user must explicitly configure for production use
  private apiUrl: string = '';
  private serverConfigListeners = new Set<(config: { url: string; token: string } | null) => void>();

  public subscribeServerConfig(
    listener: (config: { url: string; token: string } | null) => void,
  ): () => void {
    this.serverConfigListeners.add(listener);
    return () => {
      this.serverConfigListeners.delete(listener);
    };
  }

  private emitServerConfig(): void {
    const config = this.apiUrl && this.apiToken
      ? { url: this.apiUrl, token: this.apiToken }
      : null;
    for (const listener of this.serverConfigListeners) {
      try {
        listener(config);
      } catch (e) {
        console.warn('serverConfig listener error:', e);
      }
    }
  }

  public getCurrentServerConfig(): { url: string; token: string } | null {
    return this.apiUrl && this.apiToken
      ? { url: this.apiUrl, token: this.apiToken }
      : null;
  }

  async initialize() {
    const storedToken = await AsyncStorage.getItem('apiToken');
    const normalizedToken = normalizeAccessToken(storedToken);
    this.apiToken = normalizedToken;
    if (storedToken && !normalizedToken) {
      await AsyncStorage.removeItem('apiToken');
    }
    const savedUrl = await AsyncStorage.getItem('apiUrl');
    if (savedUrl) {
      this.apiUrl = savedUrl;
    } else {
      // Use env var if set, otherwise empty for first-time setup
      this.apiUrl = process.env.EXPO_PUBLIC_API_URL || '';
    }
    this.emitServerConfig();
  }

  public get currentApiUrl(): string {
    return this.apiUrl || process.env.EXPO_PUBLIC_API_URL || 'http://localhost:8000';
  }

  async setApiToken(token: string) {
    const normalizedToken = normalizeAccessToken(token);
    if (!normalizedToken) {
      throw new Error('Access Token must be 8 alphanumeric characters');
    }
    this.apiToken = normalizedToken;
    await AsyncStorage.setItem('apiToken', normalizedToken);
    this.emitServerConfig();
  }

  async setApiUrl(url: string) {
    this.apiUrl = url;
    await AsyncStorage.setItem('apiUrl', url);
    this.emitServerConfig();
  }

  async clearServerConfig() {
    this.apiUrl = '';
    this.apiToken = null;
    await AsyncStorage.multiRemove(['apiUrl', 'apiToken']);
    this.emitServerConfig();
  }

  async getApiToken(): Promise<string | null> {
    if (!this.apiToken) {
      const storedToken = await AsyncStorage.getItem('apiToken');
      const normalizedToken = normalizeAccessToken(storedToken);
      this.apiToken = normalizedToken;
      if (storedToken && !normalizedToken) {
        await AsyncStorage.removeItem('apiToken');
      }
    }
    return this.apiToken;
  }

  async getBaseUrl(): Promise<string> {
    // Use in-memory cached URL if available to avoid redundant AsyncStorage reads
    if (this.apiUrl) return this.apiUrl;
    const savedUrl = await AsyncStorage.getItem('apiUrl');
    if (savedUrl) {
      this.apiUrl = savedUrl;
    }
    return this.apiUrl;
  }

  /**
   * Retry helper: retries transient network failures with exponential backoff.
   * Only retries on timeout, network error, or 5xx — never on 4xx or auth errors.
   */
  private async withRetry<T>(fn: () => Promise<T>, retries = MAX_RETRIES): Promise<T> {
    let lastError: any;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        return await fn();
      } catch (error: any) {
        lastError = error;
        const isRetryable =
          error.code === 'ECONNABORTED' || // timeout
          error.code === 'ERR_NETWORK' || // network unreachable
          (error.response?.status && error.response.status >= 500);
        if (!isRetryable || attempt >= retries) break;
        await new Promise(r => setTimeout(r, RETRY_BASE_DELAY * Math.pow(2, attempt)));
      }
    }
    throw lastError;
  }

  private async getHeaders() {
    const token = await this.getApiToken();
    if (!token) {
      throw new Error('Access Token not configured');
    }
    return {
      'X-API-Key': token,
      'Content-Type': 'application/json',
    };
  }

  async reanalyzePost(url: string): Promise<ApiResponse> {
    try {
      const headers = await this.getHeaders();
      const baseUrl = await this.getBaseUrl();
      const response = await axios.post<ApiResponse>(
        `${baseUrl}/analyze`,
        { url, force: true },
        { headers, timeout: ANALYSIS_TIMEOUT }
      );
      return response.data;
    } catch (error: any) {
      if (error.response?.status === 503) {
        return {
          success: false,
          cached: false,
          error: error.response.data.detail || 'Request queued',
        };
      }
      throw error;
    }
  }

  async analyzePost(url: string): Promise<ApiResponse> {
    try {
      const headers = await this.getHeaders();
      const baseUrl = await this.getBaseUrl();
      const response = await axios.post<ApiResponse>(
        `${baseUrl}/analyze`,
        { url },
        { headers, timeout: ANALYSIS_TIMEOUT }
      );
      return response.data;
    } catch (error: any) {
      if (error.response?.status === 503) {
        // Queued - return special response
        return {
          success: false,
          cached: false,
          error: error.response.data.detail || 'Request queued',
        };
      }
      throw error;
    }
  }

  async getPostInfo(url: string): Promise<{ shortcode: string; username: string; title: string; full_caption: string }> {
    try {
      const headers = await this.getHeaders();
      const baseUrl = await this.getBaseUrl();
      const response = await axios.get(
        `${baseUrl}/caption`,
        { 
          headers,
          params: { url }
        }
      );
      
      if (response.data.success) {
        return {
          shortcode: response.data.shortcode || '',
          username: response.data.username || '',
          title: response.data.title || 'Instagram Post',
          full_caption: ''
        };
      }
      
      return {
        shortcode: '',
        username: '',
        title: 'Instagram Post',
        full_caption: ''
      };
    } catch (error: any) {
      console.error('Error fetching post caption:', error);
      return {
        shortcode: '',
        username: '',
        title: 'Instagram Post',
        full_caption: ''
      };
    }
  }

  /**
   * Send a link to be saved and return the server's reply whatever its status
   * (see decideSave). Returns undefined when there was no response at all.
   */
  async submitForAnalysis(url: string, force = false): Promise<AnalyzeReply | undefined> {
    try {
      const headers = await this.getHeaders();
      const baseUrl = await this.getBaseUrl();
      const response = await axios.post<ApiResponse>(
        `${baseUrl}/analyze`,
        force ? { url, force } : { url },
        // Axios would otherwise treat 202 ("queued for retry") as a normal success
        // and everything else as an error.
        { headers, timeout: ANALYSIS_TIMEOUT, validateStatus: () => true }
      );
      if (response.status >= 300) {
        console.warn('Analyze replied', response.status, response.data);
      }
      return {
        status: response.status,
        headers: response.headers as Record<string, unknown>,
        data: response.data?.data ? normalizePost(response.data.data) : undefined,
      };
    } catch (error: any) {
      console.warn('Analyze got no response:', error.message);
      return undefined;
    }
  }

  /**
   * Whether the server has given up on (or never had) a link it once accepted.
   * False when unsure: offline, or a server too old to know.
   */
  async isAnalysisGone(shortcode: string): Promise<boolean> {
    try {
      const headers = await this.getHeaders();
      const baseUrl = await this.getBaseUrl();
      const response = await axios.get(
        `${baseUrl}/analysis-status/${encodeURIComponent(shortcode)}`,
        { headers, timeout: DEFAULT_TIMEOUT }
      );
      return response.data?.status === 'not_found' && response.data.authoritative === true;
    } catch {
      return false;
    }
  }

  async getPosts(): Promise<Post[]> {
    try {
      const headers = await this.getHeaders();
      const baseUrl = await this.getBaseUrl();
      const response = await axios.get<{ success: boolean; data: Post[] }>(
        `${baseUrl}/recent?limit=200`,
        { headers, timeout: DEFAULT_TIMEOUT }
      );
      return (response.data.data || []).map(normalizePost);
    } catch (error: any) {
      console.error('Error fetching all posts:', error.response?.data?.detail || error.message);
      return [];
    }
  }

  async getRecentPosts(limit: number = 50): Promise<Post[]> {
    try {
      const headers = await this.getHeaders();
      const baseUrl = await this.getBaseUrl();
      return await this.withRetry(async () => {
        const response = await axios.get<{ success: boolean; data: Post[] }>(
          `${baseUrl}/recent?limit=${limit}`,
          { headers, timeout: DEFAULT_TIMEOUT }
        );
        return (response.data.data || []).map(normalizePost);
      });
    } catch (error: any) {
      console.error('Error fetching posts:', error.response?.data?.detail || error.message);
      return [];
    }
  }

  /**
   * Paginated fetch — returns { data, total, offset } for batch-syncing all posts.
   */
  async getRecentPostsPaginated(
    limit: number = 200,
    offset: number = 0
  ): Promise<{ data: Post[]; total: number; offset: number }> {
    try {
      const headers = await this.getHeaders();
      const baseUrl = await this.getBaseUrl();
      const response = await axios.get<{
        success: boolean; data: Post[]; total: number; offset: number
      }>(
        `${baseUrl}/recent?limit=${limit}&offset=${offset}`,
        { headers, timeout: 30000 }
      );
      return {
        data: (response.data.data || []).map(normalizePost),
        total: response.data.total ?? 0,
        offset: response.data.offset ?? offset,
      };
    } catch (error: any) {
      console.error('Error fetching paginated posts:', error.response?.data?.detail || error.message);
      return { data: [], total: 0, offset };
    }
  }

  /**
   * Delta sync — returns posts modified after the given ISO timestamp.
   */
  async syncPosts(
    since: string,
    limit: number = 200,
    offset: number = 0,
  ): Promise<{ data: Post[]; hasMore: boolean; failed?: boolean }> {
    try {
      const headers = await this.getHeaders();
      const baseUrl = await this.getBaseUrl();
      const response = await axios.get<{
        success: boolean; data: Post[]; has_more?: boolean
      }>(
        `${baseUrl}/sync?since=${encodeURIComponent(since)}&limit=${limit}&offset=${offset}`,
        { headers, timeout: 30000 }
      );
      const data = (response.data.data || []).map(normalizePost);
      return {
        data,
        hasMore: response.data.has_more ?? data.length === limit,
      };
    } catch (error: any) {
      console.error('Error syncing posts:', error.response?.data?.detail || error.message);
      // `failed: true` distinguishes a transient fetch error from a legitimate
      // empty/final page — callers must not treat this as "sync complete".
      return { data: [], hasMore: false, failed: true };
    }
  }

  /**
   * Deleted sync — returns shortcodes of posts deleted after the given timestamp.
   */
  async getSyncDeleted(since: string): Promise<Array<{ shortcode: string; deleted_at: string }>> {
    try {
      const headers = await this.getHeaders();
      const baseUrl = await this.getBaseUrl();
      const response = await axios.get<{
        success: boolean; data: Array<{ shortcode: string; deleted_at: string }>
      }>(
        `${baseUrl}/sync/deleted?since=${encodeURIComponent(since)}`,
        { headers, timeout: DEFAULT_TIMEOUT }
      );
      return response.data.data || [];
    } catch (error: any) {
      console.error('Error fetching sync deleted:', error.response?.data?.detail || error.message);
      return [];
    }
  }

  async getPostsByCategory(category: string, limit: number = 20): Promise<Post[]> {
    try {
      const headers = await this.getHeaders();
      const baseUrl = await this.getBaseUrl();
      const response = await axios.get<{ success: boolean; data: Post[] }>(
        `${baseUrl}/category/${category}?limit=${limit}`,
        { headers, timeout: DEFAULT_TIMEOUT }
      );
      return response.data.data || [];
    } catch (error) {
      console.error('Error fetching posts by category:', error);
      return [];
    }
  }

  async searchByTags(tags: string[], limit: number = 20): Promise<Post[]> {
    try {
      const headers = await this.getHeaders();
      const baseUrl = await this.getBaseUrl();
      const tagsString = tags.join(',');
      const response = await axios.get<{ success: boolean; data: Post[] }>(
        `${baseUrl}/search?tags=${tagsString}&limit=${limit}`,
        { headers, timeout: DEFAULT_TIMEOUT }
      );
      return response.data.data || [];
    } catch (error) {
      console.error('Error searching posts:', error);
      return [];
    }
  }

  async getQueueStatus(): Promise<QueueStatus | null> {
    try {
      const headers = await this.getHeaders();
      const baseUrl = await this.getBaseUrl();
      const response = await axios.get<QueueStatus>(
        `${baseUrl}/queue-status`,
        { headers, timeout: DEFAULT_TIMEOUT }
      );
      return response.data;
    } catch (error) {
      console.error('Error fetching queue status:', error);
      return null;
    }
  }

  async getCategories(): Promise<Array<{ id: string; name: string; count: number }>> {
    try {
      const headers = await this.getHeaders();
      const baseUrl = await this.getBaseUrl();
      const response = await axios.get<{
        success: boolean;
        categories: Array<{ id: string; name: string; count: number }>;
      }>(
        `${baseUrl}/categories`,
        { headers, timeout: DEFAULT_TIMEOUT }
      );
      return response.data.categories || [];
    } catch (error) {
      console.error('Error fetching categories:', error);
      return [];
    }
  }

  async getTaxonomy(): Promise<TaxonomyPayload | null> {
    try {
      const headers = await this.getHeaders();
      const baseUrl = await this.getBaseUrl();
      const response = await axios.get<{
        success: boolean;
        categories: Array<{ id: string; name: string; precedence?: number; guidance?: string }>;
        allow_multiple_categories: boolean;
        fallback_category: string;
        use_default_categories: boolean;
        taxonomy_version?: string;
      }>(
        `${baseUrl}/taxonomy`,
        { headers, timeout: DEFAULT_TIMEOUT }
      );
      if (!response.data?.success) return null;
      return {
        categories: response.data.categories || [],
        allow_multiple_categories: !!response.data.allow_multiple_categories,
        fallback_category: response.data.fallback_category || 'Other',
        use_default_categories: !!response.data.use_default_categories,
        taxonomy_version: response.data.taxonomy_version || '',
      };
    } catch (error: any) {
      // 404 = upstream / pre-taxonomy servers — silent by design
      if (error?.response?.status !== 404) {
        console.error('Error fetching taxonomy:', error);
      }
      return null;
    }
  }

  async checkCache(shortcode: string): Promise<Post | null> {
    try {
      const headers = await this.getHeaders();
      const baseUrl = await this.getBaseUrl();
      const response = await axios.get<{ success: boolean; data: Post }>(
        `${baseUrl}/cache/${shortcode}`,
        { headers, timeout: DEFAULT_TIMEOUT }
      );
      return response.data.data;
    } catch (error) {
      return null;
    }
  }

  async getStats(): Promise<DatabaseStats | null> {
    try {
      const headers = await this.getHeaders();
      const baseUrl = await this.getBaseUrl();
      const response = await axios.get<{ success: boolean; data: DatabaseStats }>(
        `${baseUrl}/stats`,
        { headers, timeout: DEFAULT_TIMEOUT }
      );
      return response.data.data;
    } catch (error: any) {
      console.error('Error fetching stats:', error.response?.status, error.response?.data || error.message);
      return null;
    }
  }

  async testConnection(): Promise<boolean> {
    try {
      const baseUrl = await this.getBaseUrl();
      const response = await axios.get(
        `${baseUrl}/ping`,
        { timeout: 8000 }
      );
      return response.status === 200;
    } catch (error) {
      return false;
    }
  }


  async getRetryQueue(): Promise<RetryQueueItem[]> {
    try {
      const headers = await this.getHeaders();
      const baseUrl = await this.getBaseUrl();
      const response = await axios.get<{ retry_queue: RetryQueueItem[]; count: number }>(
        `${baseUrl}/queue/retry`,
        { headers, timeout: DEFAULT_TIMEOUT }
      );
      return response.data.retry_queue || [];
    } catch (error) {
      console.error('Error fetching retry queue:', error);
      return [];
    }
  }

  async flushRetryQueue(): Promise<{ flushed: number; items: string[] }> {
    try {
      const headers = await this.getHeaders();
      const baseUrl = await this.getBaseUrl();
      const response = await axios.post<{ flushed: number; items: string[] }>(
        `${baseUrl}/queue/retry/flush`,
        {},
        { headers, timeout: DEFAULT_TIMEOUT }
      );
      return response.data;
    } catch (error) {
      console.error('Error flushing retry queue:', error);
      throw error;
    }
  }

  async resetApiToken(): Promise<{ success: boolean; new_token: string; message: string }> {
    try {
      const headers = await this.getHeaders();
      const baseUrl = await this.getBaseUrl();
      const response = await axios.post<{ success: boolean; new_token: string; message: string }>(
        `${baseUrl}/reset/api-token`,
        {},
        { headers, timeout: DEFAULT_TIMEOUT }
      );
      if (response.data.new_token) {
        await this.setApiToken(response.data.new_token);
      }
      return response.data;
    } catch (error) {
      console.error('Error resetting API token:', error);
      throw error;
    }
  }

  async resetDatabase(): Promise<{ success: boolean; deleted_count: number; message: string }> {
    try {
      const headers = await this.getHeaders();
      const baseUrl = await this.getBaseUrl();
      const response = await axios.post<{ success: boolean; deleted_count: number; message: string }>(
        `${baseUrl}/reset/database`,
        { confirm: 'DELETE_ALL' },
        { headers, timeout: DEFAULT_TIMEOUT }
      );
      return response.data;
    } catch (error) {
      console.error('Error resetting database:', error);
      throw error;
    }
  }

  /** Returns true if the backend is reachable (even a 4xx means it's up). */
  async isReachable(): Promise<boolean> {
    try {
      const headers = await this.getHeaders();
      const baseUrl = await this.getBaseUrl();
      await axios.get(`${baseUrl}/queue-status`, { headers, timeout: 4000 });
      return true;
    } catch (e: any) {
      if (e?.response) {
        // 4xx = server is up (e.g. wrong token) — treat as reachable
        // 5xx = backend crashed / proxy returning 502/503 — treat as down
        return e.response.status < 500;
      }
      // Network-level failure (ECONNREFUSED, timeout, etc.) — not reachable
      return false;
    }
  }

  async deletePost(shortcode: string): Promise<void> {
    try {
      const headers = await this.getHeaders();
      const baseUrl = await this.getBaseUrl();
      await axios.delete(
        `${baseUrl}/post/${shortcode}`,
        { headers, timeout: DEFAULT_TIMEOUT }
      );
    } catch (error) {
      console.error('Error deleting post:', error);
      throw error;
    }
  }

  async updatePost(shortcode: string, updates: { category?: string; title?: string; summary?: string }): Promise<void> {
    try {
      const headers = await this.getHeaders();
      const baseUrl = await this.getBaseUrl();
      await axios.put(
        `${baseUrl}/post/${shortcode}`,
        updates,
        { headers, timeout: DEFAULT_TIMEOUT }
      );
    } catch (error) {
      console.error('Error updating post:', error);
      throw error;
    }
  }

  // ── Collections API ──────────────────────────────────────────────

  async getCollections(): Promise<Collection[]> {
    const headers = await this.getHeaders();
    const baseUrl = await this.getBaseUrl();
    const res = await axios.get<{ success: boolean; data: any[] }>(
      `${baseUrl}/collections`, { headers, timeout: 10000 }
    );
    // normalise snake_case → camelCase
    return res.data.data.map((c: any) => ({
      id: c.id,
      name: c.name,
      icon: c.icon,
      postIds: c.post_ids ?? [],
      createdAt: c.created_at,
      updatedAt: c.updated_at,
    }));
  }

  async upsertCollection(collection: Collection): Promise<Collection> {
    const headers = await this.getHeaders();
    const baseUrl = await this.getBaseUrl();
    const res = await axios.post<{ success: boolean; data: any }>(
      `${baseUrl}/collections`,
      {
        id: collection.id,
        name: collection.name,
        icon: collection.icon,
        post_ids: collection.postIds,
        created_at: collection.createdAt,
        updated_at: collection.updatedAt,
      },
      { headers, timeout: 10000 }
    );
    const c = res.data.data;
    return { id: c.id, name: c.name, icon: c.icon, postIds: c.post_ids ?? [], createdAt: c.created_at, updatedAt: c.updated_at };
  }

  async updateCollectionPosts(collectionId: string, postIds: string[]): Promise<Collection> {
    const headers = await this.getHeaders();
    const baseUrl = await this.getBaseUrl();
    const res = await axios.put<{ success: boolean; data: any }>(
      `${baseUrl}/collections/${collectionId}/posts`,
      { post_ids: postIds },
      { headers, timeout: 10000 }
    );
    const c = res.data.data;
    return { id: c.id, name: c.name, icon: c.icon, postIds: c.post_ids ?? [], createdAt: c.created_at, updatedAt: c.updated_at };
  }

  async deleteCollection(collectionId: string): Promise<void> {
    const headers = await this.getHeaders();
    const baseUrl = await this.getBaseUrl();
    await axios.delete(`${baseUrl}/collections/${collectionId}`, { headers, timeout: 10000 });
  }

  // ── Settings API ──────────────────────────────────────────────

  async getAiProviders(): Promise<any> {
    try {
      const headers = await this.getHeaders();
      const baseUrl = await this.getBaseUrl();
      const response = await axios.get(
        `${baseUrl}/settings/ai-providers`,
        { headers, timeout: DEFAULT_TIMEOUT }
      );
      return response.data;
    } catch (error) {
      console.error('Error fetching AI providers:', error);
      throw error;
    }
  }

  async setAiProviderKey(provider: string, apiKey: string): Promise<any> {
    try {
      const headers = await this.getHeaders();
      const baseUrl = await this.getBaseUrl();
      const response = await axios.post(
        `${baseUrl}/settings/ai-providers`,
        { provider, api_key: apiKey },
        { headers, timeout: DEFAULT_TIMEOUT }
      );
      return response.data;
    } catch (error) {
      console.error('Error setting AI provider key:', error);
      throw error;
    }
  }

  async deleteAiProviderKey(provider: string): Promise<any> {
    try {
      const headers = await this.getHeaders();
      const baseUrl = await this.getBaseUrl();
      const response = await axios.delete(
        `${baseUrl}/settings/ai-providers/${provider}`,
        { headers, timeout: DEFAULT_TIMEOUT }
      );
      return response.data;
    } catch (error) {
      console.error('Error deleting AI provider key:', error);
      throw error;
    }
  }

  /** Models available on an OpenCode plan (the saved one by default) and the current choice. */
  async getOpenCodeSettings(plan?: OpenCodePlan, refresh = false): Promise<OpenCodeSettings> {
    const headers = await this.getHeaders();
    const baseUrl = await this.getBaseUrl();
    const response = await axios.get<OpenCodeSettings>(`${baseUrl}/settings/opencode`, {
      headers,
      params: { plan, refresh },
      timeout: OPENCODE_TIMEOUT,
    });
    return response.data;
  }

  /**
   * Choose the OpenCode plan, models and thinking levels. A null model leaves that
   * task to the other providers, a null level is picked by the server.
   */
  async setOpenCodeSettings(
    plan: OpenCodePlan,
    textModel: string | null,
    visionModel: string | null,
    textEffort: string | null,
    visionEffort: string | null
  ): Promise<void> {
    const headers = await this.getHeaders();
    const baseUrl = await this.getBaseUrl();
    await axios.put(
      `${baseUrl}/settings/opencode`,
      {
        plan,
        text_model: textModel,
        vision_model: visionModel,
        text_effort: textEffort,
        vision_effort: visionEffort,
      },
      { headers, timeout: OPENCODE_TIMEOUT }
    );
  }

  async getInstagramCredentials(): Promise<any> {
    try {
      const headers = await this.getHeaders();
      const baseUrl = await this.getBaseUrl();
      const response = await axios.get(
        `${baseUrl}/settings/instagram`,
        { headers, timeout: DEFAULT_TIMEOUT }
      );
      return response.data;
    } catch (error) {
      console.error('Error fetching Instagram credentials:', error);
      throw error;
    }
  }

  async setInstagramCredentials(username: string, password?: string, sessionid?: string): Promise<any> {
    try {
      const headers = await this.getHeaders();
      const baseUrl = await this.getBaseUrl();
      const response = await axios.post(
        `${baseUrl}/settings/instagram`,
        { username, password, sessionid },
        { headers, timeout: DEFAULT_TIMEOUT }
      );
      return response.data;
    } catch (error) {
      console.error('Error setting Instagram credentials:', error);
      throw error;
    }
  }

  async deleteInstagramCredentials(): Promise<any> {
    try {
      const headers = await this.getHeaders();
      const baseUrl = await this.getBaseUrl();
      const response = await axios.delete(
        `${baseUrl}/settings/instagram`,
        { headers, timeout: DEFAULT_TIMEOUT }
      );
      return response.data;
    } catch (error) {
      console.error('Error deleting Instagram credentials:', error);
      throw error;
    }
  }

  async importData(file: any, mode: 'merge' | 'replace' = 'merge'): Promise<any> {
    try {
      const headers = await this.getHeaders();
      const baseUrl = await this.getBaseUrl();
      
      const formData = new FormData();
      formData.append('file', file);
      
      const response = await axios.post(
        `${baseUrl}/import/file?mode=${mode}`,
        formData,
        { 
          headers: {
            ...headers,
            'Content-Type': 'multipart/form-data'
          }
        }
      );
      return response.data;
    } catch (error) {
      console.error('Error importing data:', error);
      throw error;
    }
  }

  async getExportHeaders(): Promise<Headers> {
    const token = await this.getApiToken();
    return new Headers({
      'X-API-Key': token || '',
    });
  }

  getExportUrl(format: 'json' | 'zip' = 'json'): Promise<string> {
    return this.getBaseUrl().then(baseUrl => {
      return `${baseUrl}/export?format=${format}`;
    });
  }

  async removeQueueItem(shortcode: string): Promise<void> {
    const headers = await this.getHeaders();
    const baseUrl = await this.getBaseUrl();
    await axios.delete(`${baseUrl}/queue/${shortcode}`, { headers });
  }

  // ── Own server hosting (/host) & group library copy ─────────────

  async getHostInfo(timeoutMs = DEFAULT_TIMEOUT): Promise<ServerHostInfo> {
    const headers = await this.getHeaders();
    const baseUrl = await this.getBaseUrl();
    const response = await axios.get<ServerHostInfo>(
      `${baseUrl}/host`,
      { headers, timeout: timeoutMs },
    );
    return response.data;
  }

  async updateHostInfo(patch: {
    name?: string;
    address?: string | null;
    daily_limit?: number;
  }): Promise<ServerHostInfo> {
    const headers = await this.getHeaders();
    const baseUrl = await this.getBaseUrl();
    const response = await axios.put<ServerHostInfo>(
      `${baseUrl}/host`,
      patch,
      { headers, timeout: DEFAULT_TIMEOUT },
    );
    return response.data;
  }

  async getHostProof(group: string, person: string): Promise<ServerHostProof> {
    const headers = await this.getHeaders();
    const baseUrl = await this.getBaseUrl();
    const response = await axios.post<ServerHostProof>(
      `${baseUrl}/host/proof`,
      { group, person },
      { headers, timeout: DEFAULT_TIMEOUT },
    );
    return response.data;
  }

  async startHostingGroup(
    groupId: string,
    payload: {
      records: Array<{ p: string; s: string }>;
      peers: HostRef[];
    },
  ): Promise<void> {
    const headers = await this.getHeaders();
    const baseUrl = await this.getBaseUrl();
    await axios.put(
      `${baseUrl}/host/groups/${encodeURIComponent(groupId)}`,
      payload,
      { headers, timeout: 30000 },
    );
  }

  /** Answers 502 when no other host could be reached, unless `force`. */
  async stopHostingGroup(groupId: string, force = false): Promise<void> {
    const headers = await this.getHeaders();
    const baseUrl = await this.getBaseUrl();
    await axios.delete(
      `${baseUrl}/host/groups/${encodeURIComponent(groupId)}`,
      { headers, timeout: 30000, params: force ? { force: true } : undefined },
    );
  }

  async addToLibrary(payload: AddToLibraryRequest): Promise<AddToLibraryResponse> {
    const headers = await this.getHeaders();
    const baseUrl = await this.getBaseUrl();
    const response = await axios.post<AddToLibraryResponse>(
      `${baseUrl}/library`,
      payload,
      { headers, timeout: 30000 },
    );
    return response.data;
  }
}

export default new ApiService();
