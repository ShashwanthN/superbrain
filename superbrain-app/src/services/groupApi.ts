/**
 * Client for group hosts (/g/v1/*) via nativeOutbox.
 *
 * All host traffic goes through nativeOutbox.request so requests and replies
 * are Ed25519-signed and verified by native code. Never uses fetch or axios.
 */

import * as nativeOutbox from './nativeOutbox';
import {
  ChangesReply,
  CharterData,
  GroupApiError,
  HostRef,
  InvitePreview,
  RecordSubmitResult,
  RecordsReply,
} from './groupTypes';

export interface WireRecord {
  p: string;
  s: string;
}

function toWire(rec: nativeOutbox.SignedRecord): WireRecord {
  return { p: rec.p, s: rec.s };
}

function parseJsonBody<T>(raw: string, status: number): T {
  if (!raw) {
    throw new GroupApiError({
      status,
      code: 'invalid_response',
      message: 'The host sent an empty response.',
    });
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new GroupApiError({
      status,
      code: 'invalid_response',
      message: 'The host sent an unexpected response.',
    });
  }
}

function parseHostError(status: number, rawBody: string): GroupApiError {
  let code = status === 401 ? 'unauthorized' : status === 429 ? 'slow_down' : 'failed';
  let message = `Request failed (${status})`;
  let details: Record<string, unknown> | undefined;
  let retryAfter: number | undefined;

  if (rawBody) {
    try {
      const parsed = JSON.parse(rawBody);
      const errObj = parsed?.error;
      if (errObj && typeof errObj === 'object') {
        if (typeof errObj.code === 'string') code = errObj.code;
        if (typeof errObj.message === 'string' && errObj.message.trim()) {
          message = errObj.message;
        }
        if (typeof errObj.retry_after === 'number') retryAfter = errObj.retry_after;
        details = errObj;
      }
    } catch {
      // ignore non-JSON error bodies
    }
  }

  return new GroupApiError({ status, code, message, retryAfter, details });
}

function normalizeNativeError(err: unknown): GroupApiError {
  if (err instanceof GroupApiError) return err;
  const code = (err as { code?: string } | null)?.code || 'failed';
  const message =
    err instanceof Error && err.message ? err.message : 'Request to group host failed.';
  return new GroupApiError({ status: 0, code, message });
}

function reachableHosts(hosts: HostRef[]): HostRef[] {
  return hosts.filter(h => Boolean(h.address));
}

/**
 * Send one signed request to a single host and parse its JSON reply.
 */
async function requestSingleHost<T>(params: {
  host: HostRef;
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  body?: unknown;
  inviteSecret?: string;
}): Promise<{ hostId: string; data: T }> {
  let reply: nativeOutbox.HostReply;
  try {
    reply = await nativeOutbox.request({
      hosts: [params.host],
      method: params.method,
      path: params.path,
      body: params.body !== undefined ? JSON.stringify(params.body) : undefined,
      inviteSecret: params.inviteSecret,
    });
  } catch (err) {
    throw normalizeNativeError(err);
  }

  if (reply.status < 200 || reply.status >= 300) {
    throw parseHostError(reply.status, reply.body);
  }

  return {
    hostId: reply.hostId,
    data: parseJsonBody<T>(reply.body, reply.status),
  };
}

/**
 * Try hosts one by one until one gives a definitive answer (advancing past
 * unreachable hosts, 503 catching_up, and optionally 404 codes in `retryCodes`).
 */
async function requestWithFallback<T>(params: {
  hosts: HostRef[];
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  body?: unknown;
  inviteSecret?: string;
  retryOnCodes?: Set<string>;
}): Promise<{ hostId: string; data: T }> {
  const candidates = reachableHosts(params.hosts);
  if (candidates.length === 0) {
    throw new GroupApiError({
      status: 0,
      code: 'no_host',
      message: 'No reachable host for this group.',
    });
  }

  let lastError: GroupApiError | null = null;
  for (const host of candidates) {
    try {
      return await requestSingleHost<T>({
        host,
        method: params.method,
        path: params.path,
        body: params.body,
        inviteSecret: params.inviteSecret,
      });
    } catch (err) {
      const apiErr = normalizeNativeError(err);
      lastError = apiErr;
      const shouldRetry =
        apiErr.code === 'no_host' ||
        apiErr.code === 'catching_up' ||
        apiErr.status === 503 ||
        (params.retryOnCodes?.has(apiErr.code) ?? false);
      if (!shouldRetry) {
        throw apiErr;
      }
    }
  }

  throw (
    lastError ??
    new GroupApiError({
      status: 0,
      code: 'no_host',
      message: 'Nobody hosting this group is online.',
    })
  );
}

/**
 * POST /g/v1/records. Checks per-record results and throws on `refused` when
 * `throwOnRefused` is true (default).
 */
export async function sendRecords(
  hosts: HostRef[],
  records: nativeOutbox.SignedRecord[],
  options?: { throwOnRefused?: boolean },
): Promise<{ hostId: string; results: RecordSubmitResult[] }> {
  const throwOnRefused = options?.throwOnRefused ?? true;
  const { hostId, data } = await requestWithFallback<RecordsReply>({
    hosts,
    method: 'POST',
    path: '/g/v1/records',
    body: { records: records.map(toWire) },
    retryOnCodes: new Set(['not_here']),
  });

  const results = Array.isArray(data.results) ? data.results : [];
  if (throwOnRefused) {
    const refused = results.find(r => r.status === 'refused');
    if (refused) {
      const code = refused.code || 'invalid';
      throw new GroupApiError({
        status: code === 'stale' ? 409 : code === 'group_deleted' ? 410 : 422,
        code,
        message: `Record refused (${code}).`,
      });
    }
  }

  return { hostId, results };
}

/**
 * POST /g/v1/changes to ONE specific host.
 */
export async function fetchChangesFromHost(
  host: HostRef,
  groups: Record<string, string | null>,
): Promise<ChangesReply> {
  const { data } = await requestSingleHost<ChangesReply>({
    host,
    method: 'POST',
    path: '/g/v1/changes',
    body: { groups },
  });
  return data;
}

/**
 * POST /g/v1/preview signed with the invite key secret from the link.
 */
export async function previewInvite(
  hosts: HostRef[],
  groupId: string,
  inviteSecret: string,
): Promise<{ hostId: string; preview: InvitePreview }> {
  const { hostId, data } = await requestWithFallback<InvitePreview>({
    hosts,
    method: 'POST',
    path: '/g/v1/preview',
    body: { group: groupId },
    inviteSecret,
    retryOnCodes: new Set(['invite_invalid', 'not_here']),
  });
  return { hostId, preview: data };
}

/**
 * Upload a JPEG, PNG, or WebP picture to a host and receive its blob hash.
 */
export async function uploadGroupPhoto(
  hosts: HostRef[],
  uri: string,
): Promise<{ hash: string; hostId: string }> {
  const candidates = reachableHosts(hosts);
  if (candidates.length === 0) {
    throw new GroupApiError({
      status: 0,
      code: 'no_host',
      message: 'No reachable host available to upload the photo.',
    });
  }
  try {
    return await nativeOutbox.uploadPhoto(candidates, uri);
  } catch (err) {
    throw normalizeNativeError(err);
  }
}

// ── Record signing helpers ───────────────────────────────────────────

export function signCharter(groupId: string, data: CharterData) {
  return nativeOutbox.signRecord(groupId, 'charter', data);
}

export function signProfile(groupId: string, name: string, photo: string | null) {
  return nativeOutbox.signRecord(groupId, 'profile', {
    name: name.trim(),
    photo,
  });
}

export function signHost(
  groupId: string,
  payload: {
    server: string;
    name: string;
    address: string | null;
    on: boolean;
    proof: string;
  },
) {
  return nativeOutbox.signRecord(groupId, 'host', payload);
}

export function signInvite(
  groupId: string,
  payload: {
    key: string;
    to: string | null;
    epoch: number;
    expires: number;
  },
) {
  return nativeOutbox.signRecord(groupId, 'invite', payload);
}

export function signCancelInvite(groupId: string, key: string) {
  return nativeOutbox.signRecord(groupId, 'cancel', { key });
}

export function signJoin(groupId: string, key: string, proof: string | null) {
  return nativeOutbox.signRecord(groupId, 'join', { key, proof });
}

export function signLeave(groupId: string) {
  return nativeOutbox.signRecord(groupId, 'leave', {});
}

export function signUndo(groupId: string, shareIds: string[]) {
  return nativeOutbox.signRecord(groupId, 'undo', { shares: shareIds });
}

export function signRetry(groupId: string, linkId: string) {
  return nativeOutbox.signRecord(groupId, 'retry', { link_id: linkId });
}

export function signAsk(
  commonGroupId: string,
  payload: {
    to: string;
    group: string;
    name: string;
    key: string;
    hosts: HostRef[];
    expires: number;
  },
) {
  return nativeOutbox.signRecord(commonGroupId, 'ask', payload);
}

export function signForget(groupId: string) {
  return nativeOutbox.signRecord(groupId, 'forget', {});
}
