/**
 * Link parsing — a mirror of the server's validate_link (backend/core/link_checker.py),
 * so that the phone and the server give the same link the same ID.
 *
 * Pure TypeScript: no React Native imports.
 *
 * Short links (bit.ly etc., and Instagram's share links) have to be opened to know
 * what they lead to, so their ID here may differ from the server's.
 */

export type ContentType = 'instagram' | 'youtube' | 'webpage';

export type ParsedLink = {
  /** The cleaned URL, as validate_link returns it. */
  url: string;
  contentType: ContentType;
  /** null when the link is not valid. */
  shortcode: string | null;
  videoId: string | null;
};

// What Python treats as whitespace (str.strip and \s); differs slightly from JavaScript's.
const PY_SPACE =
  '\\t\\n\\x0b\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
const STRIP_RE = new RegExp(`^[${PY_SPACE}]+|[${PY_SPACE}]+$`, 'g');
const SPACE_RE = new RegExp(`[${PY_SPACE}]`);
const URL_IN_TEXT_RE = new RegExp(`https?://[^${PY_SPACE}"<>]+`, 'i');

const INSTAGRAM_DOMAINS = ['instagram.com', 'www.instagram.com', 'instagr.am', 'www.instagr.am'];
// The code isn't the post's ID: Instagram redirects to the post
const INSTAGRAM_SHARE_RE = /^\/share\/(?:(?:p|reel|reels|tv)\/)?[A-Za-z0-9_-]+\/?$/;
const YOUTUBE_DOMAINS = [
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtu.be',
  'www.youtu.be',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com',
];

/** The parts of Python's urlparse that validate_link relies on. */
function splitUrl(url: string) {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matches urlparse
  let rest = url.replace(/^[\x00-\x20]+/, '').replace(/[\t\r\n]/g, '');
  let scheme = '';
  let netloc = '';
  let query = '';

  const schemeMatch = rest.match(/^([A-Za-z][A-Za-z0-9+.-]*):/);
  if (schemeMatch) {
    scheme = schemeMatch[1].toLowerCase();
    rest = rest.slice(schemeMatch[0].length);
  }
  if (rest.startsWith('//')) {
    netloc = rest.slice(2).match(/^[^/?#]*/)![0];
    rest = rest.slice(2 + netloc.length);
  }
  rest = rest.split('#')[0];
  const q = rest.indexOf('?');
  if (q >= 0) {
    query = rest.slice(q + 1);
    rest = rest.slice(0, q);
  }
  // ";params" on the last path segment is not part of the path
  const semi = rest.indexOf(';', Math.max(rest.lastIndexOf('/'), 0));
  const path = semi >= 0 ? rest.slice(0, semi) : rest;

  return { scheme, netloc, path, query };
}

function percentDecode(s: string): string {
  return s.replace(/(?:%[0-9A-Fa-f]{2})+/g, run => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
}

/** First non-blank value of a query parameter (Python's parse_qs). */
function queryValue(query: string, name: string): string | null {
  for (const pair of query.split('&')) {
    const eq = pair.indexOf('=');
    if (eq < 0 || eq === pair.length - 1) continue;
    if (percentDecode(pair.slice(0, eq).replace(/\+/g, ' ')) === name) {
      return percentDecode(pair.slice(eq + 1).replace(/\+/g, ' '));
    }
  }
  return null;
}

function youtubeId(netloc: string, path: string, query: string): string | null {
  const host = netloc.toLowerCase();
  if (!YOUTUBE_DOMAINS.includes(host)) return null;
  if (host.includes('youtu.be')) {
    return path.match(/^\/([A-Za-z0-9_-]{11})/)?.[1] ?? null;
  }
  if (path.includes('/watch')) {
    const v = queryValue(query, 'v');
    if (v !== null) return v;
  }
  return path.match(/^\/(?:shorts|embed|v|live|e)\/([A-Za-z0-9_-]{11})/)?.[1] ?? null;
}

/** Whether a URL is an "instagram.com/share/…" link. */
export function isInstagramShare(url: string): boolean {
  const { netloc, path } = splitUrl(url);
  return INSTAGRAM_DOMAINS.includes(netloc) && INSTAGRAM_SHARE_RE.test(path);
}

export function parseLink(text: string): ParsedLink {
  let url = (text || '').replace(STRIP_RE, '');

  // Text with a URL in it, before or after words: take the URL out of it
  const quick = splitUrl(url).scheme;
  if ((quick !== 'http' && quick !== 'https') || SPACE_RE.test(url)) {
    const match = url.match(URL_IN_TEXT_RE);
    if (match) url = match[0].replace(/[.,);]+$/, '');
  }

  const { scheme, netloc, path, query } = splitUrl(url);
  const invalid = (contentType: ContentType): ParsedLink => ({
    url,
    contentType,
    shortcode: null,
    videoId: null,
  });

  // urlparse rejects an unmatched IPv6 bracket
  if (netloc.includes('[') !== netloc.includes(']')) return invalid('webpage');

  if (INSTAGRAM_DOMAINS.includes(netloc) && !INSTAGRAM_SHARE_RE.test(path)) {
    const match = path.match(/\/(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/);
    if (!match) return invalid('instagram');
    return { url, contentType: 'instagram', shortcode: match[1], videoId: null };
  }

  const videoId = youtubeId(netloc, path, query);
  if (videoId !== null) {
    return {
      url: `https://www.youtube.com/watch?v=${videoId}`,
      contentType: 'youtube',
      shortcode: `YT_${videoId}`,
      videoId,
    };
  }

  if ((scheme !== 'http' && scheme !== 'https') || !netloc) return invalid('webpage');
  return { url, contentType: 'webpage', shortcode: webPageId(url), videoId: null };
}

/** WP_ + the first 16 hex chars of SHA-256 of the UTF-8 URL (_make_page_id). */
export function webPageId(url: string): string {
  return `WP_${sha256Hex(utf8Bytes(url)).slice(0, 16)}`;
}

/**
 * The web page ID older app versions made (FNV-1a over the lowercased URL).
 * Only used to repair collections that still hold these IDs.
 */
export function legacyWebPageId(url: string): string {
  const clean = url.toLowerCase().replace(/\/$/, '');
  let h = 2166136261;
  for (let i = 0; i < clean.length; i++) {
    h ^= clean.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  let h2 = h ^ 0xdeadbeef;
  h2 = Math.imul(h2, 16777619) >>> 0;
  return `WP_${h.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

/**
 * The shared text carried by a "superbrain://share?url=…" deep link, decoded exactly
 * once. Linking.parse and the navigation config both decode more than once, which
 * turns a "%20" inside the shared URL into a space.
 */
export function sharedTextFromDeepLink(deepLink: string): string | null {
  const query = deepLink.match(/^(?!https?:)[^?#]*\/share\/?\?([^#]*)/i)?.[1];
  if (!query) return null;
  const params = query.split('&');
  for (const name of ['url', 'text']) {
    const value = params.find(p => p.startsWith(`${name}=`))?.slice(name.length + 1);
    if (value) return percentDecode(value);
  }
  return null;
}

// ─── UTF-8 and SHA-256 ─────────────────────────────────────────────

export function utf8Bytes(s: string): number[] {
  const bytes: number[] = [];
  for (const char of s) {
    let c = char.codePointAt(0)!;
    if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd; // lone surrogate
    if (c < 0x80) {
      bytes.push(c);
    } else if (c < 0x800) {
      bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    } else if (c < 0x10000) {
      bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    } else {
      bytes.push(
        0xf0 | (c >> 18),
        0x80 | ((c >> 12) & 0x3f),
        0x80 | ((c >> 6) & 0x3f),
        0x80 | (c & 0x3f),
      );
    }
  }
  return bytes;
}

const K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

export function sha256Hex(message: number[]): string {
  const data = [...message, 0x80];
  while (data.length % 64 !== 56) data.push(0);
  const bits = message.length * 8;
  for (const word of [Math.floor(bits / 0x100000000), bits >>> 0]) {
    data.push((word >>> 24) & 0xff, (word >>> 16) & 0xff, (word >>> 8) & 0xff, word & 0xff);
  }

  const hash = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ];
  const w = new Array<number>(64);
  for (let start = 0; start < data.length; start += 64) {
    for (let i = 0; i < 16; i++) {
      const j = start + i * 4;
      w[i] = (data[j] << 24) | (data[j + 1] << 16) | (data[j + 2] << 8) | data[j + 3];
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }

    let [a, b, c, d, e, f, g, h] = hash;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const t1 = (h + S1 + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const t2 = (S0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }
    [a, b, c, d, e, f, g, h].forEach((v, i) => {
      hash[i] = (hash[i] + v) | 0;
    });
  }
  return hash.map(v => (v >>> 0).toString(16).padStart(8, '0')).join('');
}
