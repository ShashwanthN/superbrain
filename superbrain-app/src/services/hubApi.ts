/**
 * Typed HTTP client for Hub API v1 (see hub/API.md).
 *
 * Completely separate from src/services/api.ts so a hub key can never be sent
 * to another hub or to the user's SuperBrain server.
 *
 * Pure TypeScript: no React Native imports.
 */

import { isSafeHubImageUrl, normalizeHubOrigin } from './hubAddress';
import {
  AuthVerifyResponse,
  ChangesResponse,
  CreatedHubServer,
  CreatedInvite,
  Device,
  Group,
  GroupInvite,
  GroupMember,
  GroupPost,
  GroupRequest,
  HubApiError,
  HubInfo,
  HubPhotoUpload,
  HubServer,
  InvitePreview,
  Me,
  OwningGroupSummary,
  Person,
  RequestsListResponse,
  ShareResult,
} from './hubTypes';

export const DEFAULT_HUB_TIMEOUT_MS = 15000;
export const UPLOAD_HUB_TIMEOUT_MS = 30000;
export const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
export const ALLOWED_PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;

export interface HubClientOptions {
  /** Reads the bearer key for this exact hub origin only. */
  getKey: () => Promise<string | null>;
  /** Called once when an authenticated request gets 401. */
  onUnauthorized?: (origin: string) => void | Promise<void>;
  /** Optional custom fetch implementation (useful in tests). */
  fetchImpl?: typeof fetch;
  /** Default request timeout in milliseconds. */
  timeoutMs?: number;
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  formData?: FormData;
  auth?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** If true, a 401 triggers onUnauthorized (default: auth === true). */
  signOutOn401?: boolean;
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.ceil(seconds);
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, Math.ceil((dateMs - Date.now()) / 1000));
  }
  return undefined;
}

function combineSignals(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void; didTimeout: () => boolean } {
  const controller = new AbortController();
  let timedOut = false;

  const onCallerAbort = () => {
    controller.abort(callerSignal?.reason);
  };
  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason);
    } else {
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const cleanup = () => {
    clearTimeout(timer);
    if (callerSignal) {
      callerSignal.removeEventListener('abort', onCallerAbort);
    }
  };

  return { signal: controller.signal, cleanup, didTimeout: () => timedOut };
}

function validatePhotoUpload(photo: HubPhotoUpload): void {
  const mime = (photo.type || '').toLowerCase();
  if (!(ALLOWED_PHOTO_TYPES as readonly string[]).includes(mime)) {
    throw new HubApiError({
      status: 422,
      code: 'invalid',
      message: 'Choose a JPEG, PNG, or WebP image.',
    });
  }
  if (typeof photo.size === 'number' && photo.size > MAX_PHOTO_BYTES) {
    throw new HubApiError({
      status: 422,
      code: 'invalid',
      message: 'Image must be 5 MB or smaller.',
    });
  }
}

function buildPhotoFormData(photo: HubPhotoUpload): FormData {
  validatePhotoUpload(photo);
  const form = new FormData();
  if ('blob' in photo) {
    form.append('file', photo.blob, photo.name);
  } else {
    // React Native FormData accepts { uri, name, type }
    form.append('file', {
      uri: photo.uri,
      name: photo.name,
      type: photo.type,
    } as unknown as Blob);
  }
  return form;
}

function enc(segment: string): string {
  return encodeURIComponent(segment);
}

/**
 * Unauthenticated helper to inspect a hub's `/v1/hub` metadata before adding it.
 * Never attaches any bearer key.
 */
export async function probeHub(
  rawOrigin: string,
  options?: { fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<{ origin: string; info: HubInfo }> {
  const normalized = normalizeHubOrigin(rawOrigin);
  if ('error' in normalized) {
    throw new HubApiError({
      status: 0,
      code: 'invalid',
      message: normalized.error,
    });
  }
  const client = new HubClient(normalized.origin, {
    getKey: async () => null,
    fetchImpl: options?.fetchImpl,
    timeoutMs: options?.timeoutMs,
  });
  const info = await client.getHub();
  if (
    !info ||
    typeof info.name !== 'string' ||
    info.api_version !== 1 ||
    (info.signup !== 'open' && info.signup !== 'closed')
  ) {
    throw new HubApiError({
      status: 0,
      code: 'invalid_response',
      message: 'This server did not respond like a compatible SuperBrain hub.',
    });
  }
  return { origin: normalized.origin, info };
}

/**
 * One client per hub origin.
 */
export class HubClient {
  public readonly origin: string;
  private readonly getKey: () => Promise<string | null>;
  private readonly onUnauthorized?: (origin: string) => void | Promise<void>;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(origin: string, options: HubClientOptions) {
    const normalized = normalizeHubOrigin(origin);
    if ('error' in normalized) {
      throw new Error(`Invalid hub origin: ${normalized.error}`);
    }
    this.origin = normalized.origin;
    this.getKey = options.getKey;
    this.onUnauthorized = options.onUnauthorized;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_HUB_TIMEOUT_MS;
  }

  public isImageUrl(url: string | null | undefined): boolean {
    return isSafeHubImageUrl(url, this.origin);
  }

  private async request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
    if (!path.startsWith('/') || path.startsWith('//')) {
      throw new Error(`Refusing non-relative hub API path: ${path}`);
    }

    const url = `${this.origin}/v1${path}`;
    // Defense-in-depth: verify final URL origin matches this client's origin
    const parsedUrl = new URL(url);
    if (parsedUrl.origin !== this.origin) {
      throw new HubApiError({
        status: 0,
        code: 'bad_redirect',
        message: 'Refusing to send request to a different origin.',
      });
    }

    const auth = opts.auth ?? true;
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };

    if (auth) {
      const key = await this.getKey();
      if (!key) {
        throw new HubApiError({
          status: 401,
          code: 'unauthorized',
          message: 'Not signed in to this hub.',
        });
      }
      headers.Authorization = `Bearer ${key}`;
    }

    let body: BodyInit | undefined;
    if (opts.formData) {
      body = opts.formData;
      // Do NOT set Content-Type manually for FormData so the boundary is generated.
    } else if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(opts.body);
    }

    const timeoutMs = opts.timeoutMs ?? this.timeoutMs;
    const { signal, cleanup, didTimeout } = combineSignals(opts.signal, timeoutMs);

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: opts.method ?? 'GET',
        headers,
        body,
        redirect: 'manual',
        signal,
      });
    } catch (err: any) {
      cleanup();
      if (didTimeout()) {
        throw new HubApiError({
          status: 0,
          code: 'timeout',
          message: 'The hub took too long to respond. Try again.',
        });
      }
      if (err?.name === 'AbortError') {
        throw err;
      }
      throw new HubApiError({
        status: 0,
        code: 'network',
        message: 'Could not reach the hub. Check your connection and try again.',
      });
    }

    cleanup();

    // Refuse any redirect (especially cross-origin) so a bearer key never leaks.
    if (
      response.type === 'opaqueredirect' ||
      (response.status >= 300 && response.status < 400)
    ) {
      throw new HubApiError({
        status: response.status || 302,
        code: 'bad_redirect',
        message: 'The hub returned a redirect, which is not allowed for security reasons.',
      });
    }

    // Defense-in-depth if a runtime ignored redirect: 'manual'
    if (response.url) {
      try {
        if (new URL(response.url).origin !== this.origin) {
          throw new HubApiError({
            status: response.status,
            code: 'bad_redirect',
            message: 'The hub redirected to a different address, which was blocked.',
          });
        }
      } catch (e) {
        if (e instanceof HubApiError) throw e;
      }
    }

    if (response.status === 204) {
      return undefined as T;
    }

    const rawText = await response.text();
    let parsed: any = undefined;
    if (rawText) {
      try {
        // Pictures only ever come from the hub itself, so it can't make the phone
        // load addresses on the home network.
        parsed = JSON.parse(rawText, (name, value) =>
          (name === 'photo_url' || name === 'thumbnail_url') &&
          !isSafeHubImageUrl(value, this.origin)
            ? null
            : value,
        );
      } catch {
        if (response.ok) {
          throw new HubApiError({
            status: response.status,
            code: 'invalid_response',
            message: 'The hub sent an unexpected response.',
          });
        }
      }
    }

    if (!response.ok) {
      const errorObj = parsed?.error && typeof parsed.error === 'object' ? parsed.error : undefined;
      const code = typeof errorObj?.code === 'string'
        ? errorObj.code
        : response.status === 401
          ? 'unauthorized'
          : response.status === 429
            ? 'slow_down'
            : 'http_error';
      const message = typeof errorObj?.message === 'string' && errorObj.message.trim()
        ? errorObj.message
        : `Request failed (${response.status})`;
      const retryAfter = response.status === 429
        ? parseRetryAfter(response.headers.get('Retry-After'))
        : undefined;
      const groups: OwningGroupSummary[] | undefined = Array.isArray(errorObj?.groups)
        ? errorObj.groups
        : undefined;

      const apiError = new HubApiError({
        status: response.status,
        code,
        message,
        retryAfter,
        groups,
        details: errorObj,
      });

      const shouldSignOut = opts.signOutOn401 ?? auth;
      if (response.status === 401 && shouldSignOut && this.onUnauthorized) {
        await this.onUnauthorized(this.origin);
      }

      throw apiError;
    }

    return parsed as T;
  }

  // ── Hub ──────────────────────────────────────────────────────────────

  public getHub(signal?: AbortSignal): Promise<HubInfo> {
    return this.request<HubInfo>('/hub', { method: 'GET', auth: false, signal });
  }

  // ── Sign-in ──────────────────────────────────────────────────────────

  /** Returns the request's ID, which verifyLoginCode needs. */
  public async requestLoginCode(email: string, invite?: string): Promise<string> {
    const body: { email: string; invite?: string } = { email: email.trim() };
    if (invite) body.invite = invite;
    const reply = await this.request<{ request_id: string }>('/auth/code', {
      method: 'POST',
      auth: false,
      body,
    });
    return reply.request_id;
  }

  public verifyLoginCode(
    email: string,
    requestId: string,
    code: string,
    deviceName: string,
    invite?: string,
  ): Promise<AuthVerifyResponse> {
    const body: {
      email: string;
      request_id: string;
      code: string;
      device_name: string;
      invite?: string;
    } = {
      email: email.trim(),
      request_id: requestId,
      code: code.trim(),
      device_name: deviceName,
    };
    if (invite) body.invite = invite;
    return this.request<AuthVerifyResponse>('/auth/verify', {
      method: 'POST',
      auth: false,
      body,
      signOutOn401: false,
    });
  }

  public async signOut(): Promise<void> {
    await this.request<void>('/auth/session', { method: 'DELETE' });
  }

  // ── Me ───────────────────────────────────────────────────────────────

  public getMe(): Promise<Me> {
    return this.request<Me>('/me', { method: 'GET' });
  }

  public updateMe(patch: { handle?: string; name?: string; is_public?: boolean }): Promise<Me> {
    return this.request<Me>('/me', { method: 'PATCH', body: patch });
  }

  public async uploadMyPhoto(photo: HubPhotoUpload): Promise<Me> {
    return this.request<Me>('/me/photo', {
      method: 'PUT',
      formData: buildPhotoFormData(photo),
      timeoutMs: UPLOAD_HUB_TIMEOUT_MS,
    });
  }

  public deleteMyPhoto(): Promise<Me> {
    return this.request<Me>('/me/photo', { method: 'DELETE' });
  }

  public async getMyDevices(): Promise<Device[]> {
    const data = await this.request<{ devices: Device[] }>('/me/devices', { method: 'GET' });
    return data?.devices ?? [];
  }

  public async revokeDevice(deviceId: string): Promise<void> {
    await this.request<void>(`/me/devices/${enc(deviceId)}`, { method: 'DELETE' });
  }

  public exportMyData(): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>('/me/export', { method: 'GET' });
  }

  public async deleteAccount(): Promise<void> {
    await this.request<void>('/me', {
      method: 'DELETE',
      body: { confirm: 'DELETE' },
    });
  }

  // ── People ───────────────────────────────────────────────────────────

  public async searchPeople(handlePrefix: string, signal?: AbortSignal): Promise<Person[]> {
    const q = handlePrefix.trim().toLowerCase();
    const data = await this.request<{ people: Person[] }>(
      `/people?handle=${enc(q)}`,
      { method: 'GET', signal },
    );
    return data?.people ?? [];
  }

  public async getBlocks(): Promise<Person[]> {
    const data = await this.request<{ people: Person[] }>('/blocks', { method: 'GET' });
    return data?.people ?? [];
  }

  public async blockUser(userId: string): Promise<void> {
    await this.request<void>(`/blocks/${enc(userId)}`, { method: 'PUT' });
  }

  public async unblockUser(userId: string): Promise<void> {
    await this.request<void>(`/blocks/${enc(userId)}`, { method: 'DELETE' });
  }

  // ── Groups ───────────────────────────────────────────────────────────

  public createGroup(name: string): Promise<Group> {
    return this.request<Group>('/groups', {
      method: 'POST',
      body: { name: name.trim() },
    });
  }

  public async listGroups(): Promise<Group[]> {
    const data = await this.request<{ groups: Group[] }>('/groups', { method: 'GET' });
    return data?.groups ?? [];
  }

  public getGroup(groupId: string): Promise<Group> {
    return this.request<Group>(`/groups/${enc(groupId)}`, { method: 'GET' });
  }

  public renameGroup(groupId: string, name: string): Promise<Group> {
    return this.request<Group>(`/groups/${enc(groupId)}`, {
      method: 'PATCH',
      body: { name: name.trim() },
    });
  }

  public async uploadGroupPhoto(groupId: string, photo: HubPhotoUpload): Promise<Group> {
    return this.request<Group>(`/groups/${enc(groupId)}/photo`, {
      method: 'PUT',
      formData: buildPhotoFormData(photo),
      timeoutMs: UPLOAD_HUB_TIMEOUT_MS,
    });
  }

  public deleteGroupPhoto(groupId: string): Promise<Group> {
    return this.request<Group>(`/groups/${enc(groupId)}/photo`, { method: 'DELETE' });
  }

  public async deleteGroup(groupId: string): Promise<void> {
    await this.request<void>(`/groups/${enc(groupId)}`, { method: 'DELETE' });
  }

  public async listMembers(groupId: string): Promise<GroupMember[]> {
    const data = await this.request<{ members: GroupMember[] }>(
      `/groups/${enc(groupId)}/members`,
      { method: 'GET' },
    );
    return data?.members ?? [];
  }

  public async removeMember(groupId: string, userId: string): Promise<void> {
    await this.request<void>(`/groups/${enc(groupId)}/members/${enc(userId)}`, {
      method: 'DELETE',
    });
  }

  public handOverGroup(groupId: string, userId: string): Promise<Group> {
    return this.request<Group>(`/groups/${enc(groupId)}/owner`, {
      method: 'POST',
      body: { user_id: userId },
    });
  }

  // ── Joining ──────────────────────────────────────────────────────────

  public sendGroupRequest(groupId: string, userId: string): Promise<GroupRequest> {
    return this.request<GroupRequest>(`/groups/${enc(groupId)}/requests`, {
      method: 'POST',
      body: { user_id: userId },
    });
  }

  public listRequests(): Promise<RequestsListResponse> {
    return this.request<RequestsListResponse>('/requests', { method: 'GET' });
  }

  public acceptRequest(requestId: string): Promise<Group> {
    return this.request<Group>(`/requests/${enc(requestId)}/accept`, { method: 'POST' });
  }

  public async declineRequest(requestId: string): Promise<void> {
    await this.request<void>(`/requests/${enc(requestId)}/decline`, { method: 'POST' });
  }

  public async cancelRequest(requestId: string): Promise<void> {
    await this.request<void>(`/requests/${enc(requestId)}`, { method: 'DELETE' });
  }

  public createInvite(groupId: string): Promise<CreatedInvite> {
    return this.request<CreatedInvite>(`/groups/${enc(groupId)}/invites`, { method: 'POST' });
  }

  public async listInvites(groupId: string): Promise<GroupInvite[]> {
    const data = await this.request<{ invites: GroupInvite[] }>(
      `/groups/${enc(groupId)}/invites`,
      { method: 'GET' },
    );
    return data?.invites ?? [];
  }

  public async revokeInvite(groupId: string, inviteId: string): Promise<void> {
    await this.request<void>(`/groups/${enc(groupId)}/invites/${enc(inviteId)}`, {
      method: 'DELETE',
    });
  }

  public getInvitePreview(code: string): Promise<InvitePreview> {
    return this.request<InvitePreview>(`/invites/${enc(code)}`, {
      method: 'GET',
      auth: false,
    });
  }

  public joinByInvite(code: string): Promise<Group> {
    return this.request<Group>(`/invites/${enc(code)}/join`, { method: 'POST' });
  }

  // ── Sharing ──────────────────────────────────────────────────────────

  public shareToGroups(
    shareId: string,
    payload: { url: string; title?: string; group_ids: string[] },
  ): Promise<ShareResult> {
    const body: { url: string; title?: string; group_ids: string[] } = {
      url: payload.url,
      group_ids: payload.group_ids,
    };
    if (payload.title) body.title = payload.title;
    return this.request<ShareResult>(`/shares/${enc(shareId)}`, {
      method: 'PUT',
      body,
    });
  }

  public async undoShare(shareId: string): Promise<void> {
    await this.request<void>(`/shares/${enc(shareId)}`, { method: 'DELETE' });
  }

  public async deletePost(postId: string): Promise<void> {
    await this.request<void>(`/posts/${enc(postId)}`, { method: 'DELETE' });
  }

  public retryPost(postId: string): Promise<GroupPost> {
    return this.request<GroupPost>(`/posts/${enc(postId)}/retry`, { method: 'POST' });
  }

  // ── Changes ──────────────────────────────────────────────────────────

  public getChanges(cursors: Record<string, number>): Promise<ChangesResponse> {
    return this.request<ChangesResponse>('/changes', {
      method: 'POST',
      body: { cursors },
    });
  }

  // ── Servers ──────────────────────────────────────────────────────────

  public createServer(name: string): Promise<CreatedHubServer> {
    return this.request<CreatedHubServer>('/servers', {
      method: 'POST',
      body: { name: name.trim() },
    });
  }

  public async listServers(): Promise<HubServer[]> {
    const data = await this.request<{ servers: HubServer[] }>('/servers', { method: 'GET' });
    return data?.servers ?? [];
  }

  public async deleteServer(serverId: string): Promise<void> {
    await this.request<void>(`/servers/${enc(serverId)}`, { method: 'DELETE' });
  }
}
