/**
 * Pure URL and encoding rules for host addresses, invite links, blobs, and deep links.
 * Pure TypeScript: no React Native imports.
 */

import { GroupHost, HostRef, InvitePayload } from './groupTypes';
import { utf8Bytes } from './linkId';

export type NormalizedAddressResult =
  | { address: string }
  | { error: string };

export interface ParsedInviteLink {
  payload: InvitePayload;
  rawPayload: string;
  /** The host address from the URL origin, if the link was an https(s)://.../i# link. */
  linkOrigin: string | null;
}

export type ParsedDeepLink =
  | { type: 'share'; url: string | null }
  | { type: 'invite'; rawLink: string; invite: ParsedInviteLink }
  | { type: 'invite_invalid'; reason: string }
  | { type: 'group'; groupId: string }
  | { type: 'group_invalid'; reason: string }
  | { type: 'requests' }
  | { type: 'other' };

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const B64URL_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64URL_LOOKUP = new Uint8Array(128).fill(255);
for (let i = 0; i < B64URL_CHARS.length; i++) {
  B64URL_LOOKUP[B64URL_CHARS.charCodeAt(i)] = i;
}

export const MAX_INVITE_HOSTS = 3;
export const MAX_QR_BYTES = 412;

export function base64UrlEncodeBytes(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1] : 0;
    const b2 = has2 ? bytes[i + 2] : 0;

    out += B64URL_CHARS[b0 >> 2];
    out += B64URL_CHARS[((b0 & 0x03) << 4) | (b1 >> 4)];
    if (has1) out += B64URL_CHARS[((b1 & 0x0f) << 2) | (b2 >> 6)];
    if (has2) out += B64URL_CHARS[b2 & 0x3f];
  }
  return out;
}

export function base64UrlDecodeBytes(input: string): Uint8Array | null {
  if (!input || !B64URL_RE.test(input)) return null;
  if (input.length % 4 === 1) return null;

  const outLen = Math.floor((input.length * 3) / 4);
  const out = new Uint8Array(outLen);
  let idx = 0;

  for (let i = 0; i < input.length; i += 4) {
    const c0 = B64URL_LOOKUP[input.charCodeAt(i)];
    const c1 = B64URL_LOOKUP[input.charCodeAt(i + 1)];
    const c2 = i + 2 < input.length ? B64URL_LOOKUP[input.charCodeAt(i + 2)] : -1;
    const c3 = i + 3 < input.length ? B64URL_LOOKUP[input.charCodeAt(i + 3)] : -1;
    if (c0 === 255 || c1 === 255 || c2 === 255 || c3 === 255) return null;

    out[idx++] = (c0 << 2) | (c1 >> 4);
    if (c2 >= 0) out[idx++] = ((c1 & 0x0f) << 4) | (c2 >> 2);
    if (c3 >= 0) out[idx++] = ((c2 & 0x03) << 6) | c3;
  }

  return out;
}

export function base64UrlEncodeString(text: string): string {
  return base64UrlEncodeBytes(Uint8Array.from(utf8Bytes(text)));
}

function decodeUtf8(bytes: Uint8Array): string | null {
  if (typeof TextDecoder === 'function') {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return null;
    }
  }
  let out = '';
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i++];
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
    } else if ((b0 & 0xe0) === 0xc0) {
      if (i >= bytes.length) return null;
      const b1 = bytes[i++];
      if ((b1 & 0xc0) !== 0x80) return null;
      out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
    } else if ((b0 & 0xf0) === 0xe0) {
      if (i + 1 >= bytes.length) return null;
      const b1 = bytes[i++];
      const b2 = bytes[i++];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) return null;
      out += String.fromCharCode(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f));
    } else if ((b0 & 0xf8) === 0xf0) {
      if (i + 2 >= bytes.length) return null;
      const b1 = bytes[i++];
      const b2 = bytes[i++];
      const b3 = bytes[i++];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) return null;
      const cp =
        ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
      if (cp > 0x10ffff) return null;
      const adj = cp - 0x10000;
      out += String.fromCharCode(0xd800 + (adj >> 10), 0xdc00 + (adj & 0x3ff));
    } else {
      return null;
    }
  }
  return out;
}

export function base64UrlDecodeString(input: string): string | null {
  const bytes = base64UrlDecodeBytes(input);
  if (!bytes) return null;
  return decodeUtf8(bytes);
}

// ── IP & host address rules ──────────────────────────────────────────

function parseIpv4(host: string): number[] | null {
  const match = host.match(IPV4_RE);
  if (!match) return null;
  const octets = match.slice(1).map(s => {
    if (s.length > 1 && s.startsWith('0')) return -1;
    return Number(s);
  });
  if (octets.some(o => Number.isNaN(o) || o < 0 || o > 255)) return null;
  return octets;
}

function isLocalOrPrivateHost(rawHostname: string): boolean {
  let host = rawHostname.toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  if (host.endsWith('.')) {
    host = host.slice(0, -1);
  }
  if (!host) return false;

  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.endsWith('.local') && host.length > '.local'.length) return true;

  const v4 = parseIpv4(host);
  if (v4) {
    const [a, b] = v4;
    if (a === 127) return true;
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // Tailscale, which encrypts what it carries
    return false;
  }

  if (host.includes(':')) {
    const mappedV4 = host.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
    if (mappedV4) return isLocalOrPrivateHost(mappedV4[1]);
    const mappedHex = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      const lo = parseInt(mappedHex[2], 16);
      const ip = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isLocalOrPrivateHost(ip);
    }

    if (host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
    const firstGroupMatch = host.match(/^([0-9a-f]{1,4}):/);
    if (firstGroupMatch) {
      const first = parseInt(firstGroupMatch[1], 16);
      if (first >= 0xfc00 && first <= 0xfdff) return true;
      if (first >= 0xfe80 && first <= 0xfebf) return true;
    }
  }

  return false;
}

export function isLocalOrPrivateAddress(address: string): boolean {
  try {
    const parsed = new URL(address);
    return isLocalOrPrivateHost(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Normalise a host address to an origin ("https://server.example.com").
 * Requires https except for localhost, .local names, and private/loopback addresses.
 */
export function normalizeHostAddress(input: string): NormalizedAddressResult {
  const trimmed = (input || '').trim();
  if (!trimmed) {
    return { error: 'Enter a server address.' };
  }
  if (/\s/.test(trimmed)) {
    return { error: 'Server address cannot contain spaces.' };
  }

  const hasScheme = /^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed);
  if (trimmed.startsWith('//')) {
    return { error: 'Enter a valid server address (for example, server.example.com).' };
  }

  const candidate = hasScheme ? trimmed : `https://${trimmed}`;

  const rawAuthority =
    candidate.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//, '').split(/[/?#]/)[0] || '';
  const rawHostPort = rawAuthority.includes('@')
    ? rawAuthority.slice(rawAuthority.lastIndexOf('@') + 1)
    : rawAuthority;
  const rawHost = rawHostPort.startsWith('[') ? rawHostPort : rawHostPort.split(':')[0];
  if (/^\d+$/.test(rawHost) || /^0x[0-9a-f]+$/i.test(rawHost)) {
    return { error: 'Enter a normal domain name or IP address.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return { error: 'Enter a valid server address (for example, server.example.com).' };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { error: 'Server address must use https (or http on a local network).' };
  }

  if (parsed.username || parsed.password) {
    return { error: 'Server address cannot include a username or password.' };
  }

  if (!parsed.hostname) {
    return { error: 'Enter a valid server address.' };
  }

  if (/^\d+$/.test(parsed.hostname) || /^0x[0-9a-f]+$/i.test(parsed.hostname)) {
    return { error: 'Enter a normal domain name or IP address.' };
  }

  if (parsed.search || parsed.hash) {
    return { error: 'Enter only the server address without query parameters.' };
  }

  if (parsed.pathname && parsed.pathname !== '/') {
    return {
      error: 'Enter only the server address without a path (for example, https://server.example.com).',
    };
  }

  if (parsed.protocol === 'http:' && !isLocalOrPrivateHost(parsed.hostname)) {
    return {
      error: 'HTTPS is required for public addresses. HTTP is only allowed for localhost, .local names, and private network addresses.',
    };
  }

  return { address: parsed.origin };
}

/** Format a server address for compact UI display (host only). */
export function displayHost(address: string | null | undefined): string {
  if (!address) return '';
  try {
    return new URL(address).host;
  } catch {
    return address;
  }
}

// ── Invite payload & links (protocol section 8) ──────────────────────

export function encodeInvitePayload(payload: InvitePayload): string {
  return base64UrlEncodeString(JSON.stringify(payload));
}

export function decodeInvitePayload(encoded: string): InvitePayload | null {
  const json = base64UrlDecodeString((encoded || '').trim());
  if (!json) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== 'object') return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.v !== 1) return null;
  if (typeof obj.g !== 'string' || !ID_RE.test(obj.g)) return null;
  if (typeof obj.s !== 'string' || !B64URL_RE.test(obj.s) || obj.s.length < 16) return null;
  if (!Array.isArray(obj.h)) return null;

  const hosts: Array<[string, string]> = [];
  const seen = new Set<string>();
  for (const entry of obj.h) {
    if (!Array.isArray(entry) || entry.length !== 2) return null;
    const [id, addr] = entry;
    if (typeof id !== 'string' || !ID_RE.test(id)) return null;
    if (typeof addr !== 'string') return null;
    const norm = normalizeHostAddress(addr);
    if ('error' in norm) return null;
    if (seen.has(id)) continue;
    seen.add(id);
    hosts.push([id, norm.address]);
    if (hosts.length >= MAX_INVITE_HOSTS) break;
  }

  return {
    v: 1,
    g: obj.g,
    s: obj.s,
    h: hosts,
  };
}

/**
 * Pick up to `maxHosts` reachable hosts with valid addresses, preferring `preferredHostId` first.
 */
export function selectInviteHosts(
  hosts: Array<Pick<HostRef, 'id' | 'address'>>,
  preferredHostId?: string | null,
  maxHosts = MAX_INVITE_HOSTS,
): Array<[string, string]> {
  const candidates: Array<[string, string]> = [];
  const seen = new Set<string>();

  const ordered = [...hosts].sort((a, b) => {
    const aPref = preferredHostId && a.id === preferredHostId ? 0 : 1;
    const bPref = preferredHostId && b.id === preferredHostId ? 0 : 1;
    if (aPref !== bPref) return aPref - bPref;
    // Prefer public https hosts over local http ones when sharing invite links
    const aLocal = a.address ? (isLocalOrPrivateAddress(a.address) ? 1 : 0) : 2;
    const bLocal = b.address ? (isLocalOrPrivateAddress(b.address) ? 1 : 0) : 2;
    return aLocal - bLocal;
  });

  for (const h of ordered) {
    if (!h.address || seen.has(h.id)) continue;
    const norm = normalizeHostAddress(h.address);
    if ('error' in norm) continue;
    seen.add(h.id);
    candidates.push([h.id, norm.address]);
    if (candidates.length >= maxHosts) break;
  }

  return candidates;
}

export function buildInviteLink(params: {
  groupId: string;
  inviteSecret: string;
  hosts: Array<Pick<HostRef, 'id' | 'address'>>;
  preferredHostId?: string | null;
  maxHosts?: number;
}): { link: string; payload: InvitePayload; encoded: string } {
  const selectedHosts = selectInviteHosts(
    params.hosts,
    params.preferredHostId,
    params.maxHosts ?? MAX_INVITE_HOSTS,
  );
  const payload: InvitePayload = {
    v: 1,
    g: params.groupId,
    s: params.inviteSecret,
    h: selectedHosts,
  };
  const encoded = encodeInvitePayload(payload);
  const link =
    selectedHosts.length > 0
      ? `${selectedHosts[0][1]}/i#${encoded}`
      : `superbrain://invite#${encoded}`;
  return { link, payload, encoded };
}

/**
 * Build an invite link guaranteed to fit in the QR generator's 412-byte limit (V15-M).
 * Keeps as many hosts as fit (3 -> 2 -> 1).
 */
export function buildInviteQrLink(params: {
  groupId: string;
  inviteSecret: string;
  hosts: Array<Pick<HostRef, 'id' | 'address'>>;
  preferredHostId?: string | null;
}): { link: string; hostCount: number; fits: boolean } {
  for (const count of [MAX_INVITE_HOSTS, 2, 1]) {
    const built = buildInviteLink({ ...params, maxHosts: count });
    if (utf8Bytes(built.link).length <= MAX_QR_BYTES) {
      return { link: built.link, hostCount: built.payload.h.length, fits: true };
    }
  }
  const single = buildInviteLink({ ...params, maxHosts: 1 });
  const appLink = `superbrain://invite#${single.encoded}`;
  return {
    link: appLink,
    hostCount: single.payload.h.length,
    fits: utf8Bytes(appLink).length <= MAX_QR_BYTES,
  };
}

/**
 * Parse an invite link in either protocol format:
 *   1. https://<host>[:port]/i#<payload> (or http:// on local/private hosts)
 *   2. superbrain://invite#<payload>
 */
export function parseInviteLink(raw: string): ParsedInviteLink | null {
  const trimmed = (raw || '').trim();
  if (!trimmed || /\s/.test(trimmed)) return null;

  const hashIdx = trimmed.indexOf('#');
  if (hashIdx < 0) return null;
  const beforeHash = trimmed.slice(0, hashIdx);
  const fragment = trimmed.slice(hashIdx + 1);
  if (!fragment) return null;

  let parsed: URL;
  try {
    parsed = new URL(beforeHash);
  } catch {
    return null;
  }

  let linkOrigin: string | null = null;
  if (parsed.protocol === 'superbrain:') {
    const isInviteHost =
      parsed.hostname.toLowerCase() === 'invite' &&
      (parsed.pathname === '' || parsed.pathname === '/');
    const isInvitePath = parsed.hostname === '' && /^\/invite\/?$/i.test(parsed.pathname);
    if (!isInviteHost && !isInvitePath) return null;
  } else if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
    if (!/^\/i\/?$/.test(parsed.pathname)) return null;
    const norm = normalizeHostAddress(parsed.origin);
    if ('error' in norm) return null;
    linkOrigin = norm.address;
  } else {
    return null;
  }

  const payload = decodeInvitePayload(fragment);
  if (!payload) return null;

  return {
    payload,
    rawPayload: fragment,
    linkOrigin,
  };
}

// ── Recovery code parsing ────────────────────────────────────────────

/**
 * Split a recovery code that may carry "@address1,address2" after the code.
 */
export function parseRecoveryCodeInput(raw: string): {
  code: string;
  addresses: string[];
} {
  const trimmed = (raw || '').trim();
  const atIdx = trimmed.indexOf('@');
  if (atIdx < 0) {
    return { code: trimmed, addresses: [] };
  }
  const code = trimmed.slice(0, atIdx).trim();
  const addrPart = trimmed.slice(atIdx + 1).trim();
  const addresses: string[] = [];
  if (addrPart) {
    for (const part of addrPart.split(',')) {
      const norm = normalizeHostAddress(part);
      if (!('error' in norm) && !addresses.includes(norm.address)) {
        addresses.push(norm.address);
      }
      if (addresses.length >= MAX_INVITE_HOSTS) break;
    }
  }
  return { code, addresses };
}

// ── Deep links ───────────────────────────────────────────────────────

function matchSuperbrainRoute(raw: string, routeName: string): URL | null {
  try {
    const parsed = new URL((raw || '').trim());
    if (parsed.protocol !== 'superbrain:') return null;
    const isHostMatch =
      parsed.hostname.toLowerCase() === routeName &&
      (parsed.pathname === '' || parsed.pathname === '/');
    const isPathMatch =
      parsed.hostname === '' && new RegExp(`^/${routeName}/?$`, 'i').test(parsed.pathname);
    return isHostMatch || isPathMatch ? parsed : null;
  } catch {
    return null;
  }
}

export function isShareDeepLink(raw: string): boolean {
  return matchSuperbrainRoute(raw, 'share') !== null;
}

export function isInviteDeepLink(raw: string): boolean {
  return matchSuperbrainRoute(raw, 'invite') !== null;
}

export function isGroupDeepLink(raw: string): boolean {
  return matchSuperbrainRoute(raw, 'group') !== null;
}

export function isRequestsDeepLink(raw: string): boolean {
  return matchSuperbrainRoute(raw, 'requests') !== null;
}

function percentDecodeOnce(value: string): string {
  return value.replace(/(?:%[0-9A-Fa-f]{2})+/g, run => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
}

function extractShareUrlParam(raw: string): string | null {
  const qIndex = raw.indexOf('?');
  if (qIndex < 0) return null;
  const hashIndex = raw.indexOf('#', qIndex);
  const query = raw.slice(qIndex + 1, hashIndex >= 0 ? hashIndex : undefined);
  const params = query.split('&');
  for (const name of ['url', 'text']) {
    const entry = params.find(p => p.startsWith(`${name}=`));
    if (entry) {
      const val = entry.slice(name.length + 1);
      if (val) return percentDecodeOnce(val);
    }
  }
  return null;
}

export function parseDeepLink(raw: string): ParsedDeepLink {
  const trimmed = (raw || '').trim();
  if (!trimmed) return { type: 'other' };

  if (isInviteDeepLink(trimmed)) {
    const parsedInvite = parseInviteLink(trimmed);
    if (!parsedInvite) {
      return { type: 'invite_invalid', reason: 'This invite link is missing a valid group or host address.' };
    }
    return { type: 'invite', rawLink: trimmed, invite: parsedInvite };
  }

  if (isShareDeepLink(trimmed)) {
    return { type: 'share', url: extractShareUrlParam(trimmed) };
  }

  const groupUrl = matchSuperbrainRoute(trimmed, 'group');
  if (groupUrl) {
    const idParam = groupUrl.searchParams.get('id');
    if (!idParam || !ID_RE.test(idParam)) {
      return { type: 'group_invalid', reason: 'This group link is missing a valid group ID.' };
    }
    return { type: 'group', groupId: idParam };
  }

  if (isRequestsDeepLink(trimmed)) {
    return { type: 'requests' };
  }

  const webInvite = parseInviteLink(trimmed);
  if (webInvite) {
    return { type: 'invite', rawLink: trimmed, invite: webInvite };
  }

  return { type: 'other' };
}

// ── Blob URLs (/g/v1/blobs/<hash>) ───────────────────────────────────

/**
 * Resolve a blob hash to its URL on a reachable host of the group.
 * Prefers `preferredHostId` if it has a valid address.
 */
export function resolveGroupBlobUrl(
  hash: string | null | undefined,
  hosts: Array<Pick<HostRef | GroupHost, 'id' | 'address'>>,
  preferredHostId?: string | null,
): string | null {
  if (!hash || !ID_RE.test(hash)) return null;
  if (preferredHostId) {
    const preferred = hosts.find(h => h.id === preferredHostId && h.address);
    if (preferred?.address) {
      const norm = normalizeHostAddress(preferred.address);
      if (!('error' in norm)) {
        return `${norm.address}/g/v1/blobs/${encodeURIComponent(hash)}`;
      }
    }
  }
  for (const h of hosts) {
    if (!h.address) continue;
    const norm = normalizeHostAddress(h.address);
    if (!('error' in norm)) {
      return `${norm.address}/g/v1/blobs/${encodeURIComponent(hash)}`;
    }
  }
  return null;
}

/**
 * Validate that a full image URL points to /g/v1/blobs/ on one of the group's hosts.
 */
export function isSafeGroupBlobUrl(
  url: string | null | undefined,
  hosts: Array<Pick<HostRef | GroupHost, 'address'>>,
): boolean {
  if (!url) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  if (parsed.protocol === 'http:' && !isLocalOrPrivateHost(parsed.hostname)) return false;
  if (!parsed.pathname.startsWith('/g/v1/blobs/')) return false;
  if (parsed.pathname.length <= '/g/v1/blobs/'.length) return false;

  const allowedOrigins = new Set<string>();
  for (const h of hosts) {
    if (!h.address) continue;
    const norm = normalizeHostAddress(h.address);
    if (!('error' in norm)) allowedOrigins.add(norm.address);
  }
  return allowedOrigins.has(parsed.origin);
}
