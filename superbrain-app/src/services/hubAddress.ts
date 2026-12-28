/**
 * Pure URL rules for hub addresses, invites, and deep links.
 * Pure TypeScript: no React Native imports.
 */

export type NormalizedHubOriginResult =
  | { origin: string }
  | { error: string };

export interface ParsedInviteLink {
  hubOrigin: string;
  code: string;
}

export type ParsedDeepLink =
  | { type: 'share'; url: string | null }
  | { type: 'invite'; hubOrigin: string; code: string }
  | { type: 'invite_invalid'; reason: string }
  | { type: 'group'; hubOrigin: string; groupId: string }
  | { type: 'group_invalid'; reason: string }
  | { type: 'requests' }
  | { type: 'other' };

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const INVITE_CODE_RE = /^[A-Za-z0-9_-]{1,128}$/;
const GROUP_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function parseIpv4(host: string): number[] | null {
  const match = host.match(IPV4_RE);
  if (!match) return null;
  const octets = match.slice(1).map(s => {
    // Reject leading zeroes like 010.0.0.1 to avoid octal ambiguity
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

  // IPv4 checks
  const v4 = parseIpv4(host);
  if (v4) {
    const [a, b] = v4;
    if (a === 127) return true; // loopback
    if (a === 10) return true; // RFC 1918
    if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918
    if (a === 192 && b === 168) return true; // RFC 1918
    if (a === 169 && b === 254) return true; // link-local
    return false;
  }

  // IPv6 checks
  if (host.includes(':')) {
    // IPv4-mapped IPv6 address (::ffff:192.168.1.1 or ::ffff:c0a8:0101)
    const mappedV4 = host.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
    if (mappedV4) return isLocalOrPrivateHost(mappedV4[1]);
    const mappedHex = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      const lo = parseInt(mappedHex[2], 16);
      const ip = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isLocalOrPrivateHost(ip);
    }

    if (host === '::1' || host === '0:0:0:0:0:0:0:1') return true; // loopback
    const firstGroupMatch = host.match(/^([0-9a-f]{1,4}):/);
    if (firstGroupMatch) {
      const first = parseInt(firstGroupMatch[1], 16);
      if (first >= 0xfc00 && first <= 0xfdff) return true; // ULA fc00::/7
      if (first >= 0xfe80 && first <= 0xfebf) return true; // link-local fe80::/10
    }
  }

  return false;
}

export function isLocalOrPrivateOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    return isLocalOrPrivateHost(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Normalise a user-entered hub address to an origin ("https://hub.example.com").
 * Requires https except for localhost, .local names, and private/loopback network addresses.
 */
export function normalizeHubOrigin(input: string): NormalizedHubOriginResult {
  const trimmed = (input || '').trim();
  if (!trimmed) {
    return { error: 'Enter a hub address.' };
  }
  if (/\s/.test(trimmed)) {
    return { error: 'Hub address cannot contain spaces.' };
  }

  const hasScheme = /^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed);
  if (trimmed.startsWith('//')) {
    return { error: 'Enter a valid hub address (for example, hub.example.com).' };
  }

  const candidate = hasScheme ? trimmed : `https://${trimmed}`;

  // Reject bare decimal/hex single-number IP obfuscations before URL() normalises them
  // (e.g. http://2130706433:8000 -> http://127.0.0.1:8000)
  const rawAuthority = candidate.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//, '').split(/[/?#]/)[0] || '';
  const rawHostPort = rawAuthority.includes('@') ? rawAuthority.slice(rawAuthority.lastIndexOf('@') + 1) : rawAuthority;
  const rawHost = rawHostPort.startsWith('[') ? rawHostPort : rawHostPort.split(':')[0];
  if (/^\d+$/.test(rawHost) || /^0x[0-9a-f]+$/i.test(rawHost)) {
    return { error: 'Enter a normal domain name or IP address.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return { error: 'Enter a valid hub address (for example, hub.example.com).' };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { error: 'Hub address must use https (or http on a local network).' };
  }

  if (parsed.username || parsed.password) {
    return { error: 'Hub address cannot include a username or password.' };
  }

  if (!parsed.hostname) {
    return { error: 'Enter a valid hub address.' };
  }

  // Reject decimal/hex single-number IP obfuscations like http://2130706433
  if (/^\d+$/.test(parsed.hostname) || /^0x[0-9a-f]+$/i.test(parsed.hostname)) {
    return { error: 'Enter a normal domain name or IP address.' };
  }

  if (parsed.search || parsed.hash) {
    return { error: 'Enter only the hub address without query parameters.' };
  }

  if (parsed.pathname && parsed.pathname !== '/') {
    return { error: 'Enter only the hub address without a path (for example, https://hub.example.com).' };
  }

  if (parsed.protocol === 'http:' && !isLocalOrPrivateHost(parsed.hostname)) {
    return {
      error: 'HTTPS is required for public hubs. HTTP is only allowed for localhost, .local names, and private network addresses.',
    };
  }

  return { origin: parsed.origin };
}

/**
 * Parse an invite link in either supported format:
 *   1. superbrain://invite?hub=<origin>&code=<code>
 *   2. https://<host>[:port]/i/<code> (or http:// on local/private hosts)
 */
export function parseInviteLink(raw: string): ParsedInviteLink | null {
  const trimmed = (raw || '').trim();
  if (!trimmed || /\s/.test(trimmed)) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol === 'superbrain:') {
    const isInviteHost = parsed.hostname.toLowerCase() === 'invite' && (parsed.pathname === '' || parsed.pathname === '/');
    const isInvitePath = parsed.hostname === '' && /^\/invite\/?$/i.test(parsed.pathname);
    if (!isInviteHost && !isInvitePath) return null;

    const hubParam = parsed.searchParams.get('hub');
    const codeParam = parsed.searchParams.get('code');
    if (!hubParam || !codeParam) return null;

    const normalized = normalizeHubOrigin(hubParam);
    if ('error' in normalized) return null;
    if (!INVITE_CODE_RE.test(codeParam)) return null;

    return { hubOrigin: normalized.origin, code: codeParam };
  }

  if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
    const match = parsed.pathname.match(/^\/i\/([^/?#]+)\/?$/);
    if (!match) return null;

    let code: string;
    try {
      code = decodeURIComponent(match[1]);
    } catch {
      return null;
    }
    if (!INVITE_CODE_RE.test(code)) return null;

    const normalized = normalizeHubOrigin(parsed.origin);
    if ('error' in normalized) return null;

    return { hubOrigin: normalized.origin, code };
  }

  return null;
}

function matchSuperbrainRoute(raw: string, routeName: string): URL | null {
  try {
    const parsed = new URL((raw || '').trim());
    if (parsed.protocol !== 'superbrain:') return null;
    const isHostMatch =
      parsed.hostname.toLowerCase() === routeName && (parsed.pathname === '' || parsed.pathname === '/');
    const isPathMatch =
      parsed.hostname === '' && new RegExp(`^/${routeName}/?$`, 'i').test(parsed.pathname);
    return isHostMatch || isPathMatch ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Exact match for superbrain://share (never substring matching).
 */
export function isShareDeepLink(raw: string): boolean {
  return matchSuperbrainRoute(raw, 'share') !== null;
}

/**
 * Exact match for superbrain://invite (never substring matching).
 */
export function isInviteDeepLink(raw: string): boolean {
  return matchSuperbrainRoute(raw, 'invite') !== null;
}

/**
 * Exact match for superbrain://group (never substring matching).
 */
export function isGroupDeepLink(raw: string): boolean {
  return matchSuperbrainRoute(raw, 'group') !== null;
}

/**
 * Exact match for superbrain://requests (never substring matching).
 */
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

/**
 * Strictly classify an incoming app URL (cold start or live event).
 * An invite URL can never trigger ShareHandler.
 */
export function parseDeepLink(raw: string): ParsedDeepLink {
  const trimmed = (raw || '').trim();
  if (!trimmed) return { type: 'other' };

  if (isInviteDeepLink(trimmed)) {
    const parsedInvite = parseInviteLink(trimmed);
    if (!parsedInvite) {
      return { type: 'invite_invalid', reason: 'This invite link is missing a valid hub address or code.' };
    }
    return { type: 'invite', hubOrigin: parsedInvite.hubOrigin, code: parsedInvite.code };
  }

  if (isShareDeepLink(trimmed)) {
    return { type: 'share', url: extractShareUrlParam(trimmed) };
  }

  const groupUrl = matchSuperbrainRoute(trimmed, 'group');
  if (groupUrl) {
    const hubParam = groupUrl.searchParams.get('hub');
    const idParam = groupUrl.searchParams.get('id');
    if (!hubParam || !idParam || !GROUP_ID_RE.test(idParam)) {
      return { type: 'group_invalid', reason: 'This group link is missing a valid hub address or group ID.' };
    }
    const normalized = normalizeHubOrigin(hubParam);
    if ('error' in normalized) {
      return { type: 'group_invalid', reason: normalized.error };
    }
    return { type: 'group', hubOrigin: normalized.origin, groupId: idParam };
  }

  if (isRequestsDeepLink(trimmed)) {
    return { type: 'requests' };
  }

  // Direct https://<hub>/i/<code> deep link (if ever opened into the app)
  const webInvite = parseInviteLink(trimmed);
  if (webInvite) {
    return { type: 'invite', hubOrigin: webInvite.hubOrigin, code: webInvite.code };
  }

  return { type: 'other' };
}

/**
 * Validate a hub image URL (no credentials needed, must be http(s) and same-origin
 * or under /v1/images/ with safe scheme).
 */
export function isSafeHubImageUrl(url: string | null | undefined, hubOrigin?: string): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    if (parsed.protocol === 'http:' && !isLocalOrPrivateHost(parsed.hostname)) return false;
    if (hubOrigin && parsed.origin !== hubOrigin) return false;
    return parsed.pathname.startsWith('/v1/images/');
  } catch {
    return false;
  }
}

export function validateHandle(handle: string): string | null {
  if (!handle) return null;
  if (!/^[a-z0-9_]{3,20}$/.test(handle)) {
    return 'Handle must be 3–20 characters using lowercase letters, numbers, or underscores.';
  }
  return null;
}

export function isValidEmail(email: string): boolean {
  const trimmed = email.trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed);
}
