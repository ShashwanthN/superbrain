/**
 * UUID v4 helpers (pure TypeScript, no React Native imports, no extra dependencies).
 *
 * Uses globalThis.crypto.randomUUID / getRandomValues when available. On bare
 * Hermes without a crypto polyfill, mixes Math.random(), timestamps, and a
 * monotonic counter through SHA-256 to avoid collisions and format a valid v4 UUID.
 */

import { sha256Hex, utf8Bytes } from './linkId';

let counter = 0;

function formatUuidV4(bytes: number[]): string {
  const b = bytes.slice(0, 16);
  b[6] = (b[6] & 0x0f) | 0x40; // version 4
  b[8] = (b[8] & 0x3f) | 0x80; // RFC 4122 variant 1
  const hex = b.map(n => (n & 0xff).toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function hexToBytes(hex: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < hex.length; i += 2) {
    out.push(parseInt(hex.slice(i, i + 2), 16));
  }
  return out;
}

export function randomUuidV4(): string {
  const cryptoObj = (globalThis as { crypto?: { randomUUID?: () => string; getRandomValues?: (arr: Uint8Array) => Uint8Array } }).crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID();
  }
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    const arr = new Uint8Array(16);
    cryptoObj.getRandomValues(arr);
    return formatUuidV4(Array.from(arr));
  }

  counter = (counter + 1) | 0;
  const now = Date.now();
  const perf =
    typeof (globalThis as { performance?: { now?: () => number } }).performance?.now === 'function'
      ? (globalThis as { performance: { now: () => number } }).performance.now()
      : 0;
  const randomParts: string[] = [];
  for (let i = 0; i < 8; i++) {
    randomParts.push(Math.floor(Math.random() * 0x100000000).toString(16));
  }
  const seed = `${now}:${perf}:${counter}:${randomParts.join(':')}`;
  return formatUuidV4(hexToBytes(sha256Hex(utf8Bytes(seed))));
}

/** Deterministic RFC 4122-shaped UUID derived from a stable string (used for idempotent hand-over). */
export function deterministicUuidFromString(input: string): string {
  return formatUuidV4(hexToBytes(sha256Hex(utf8Bytes(input))));
}

export function isValidUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}
