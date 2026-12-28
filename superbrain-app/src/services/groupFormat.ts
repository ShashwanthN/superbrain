/**
 * Small helpers for Group UI screens (image picking, friendly errors, dates).
 */

import * as DocumentPicker from 'expo-document-picker';
import { isGroupApiError } from './groupTypes';

export const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
export const ALLOWED_PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;

export interface PickedPhoto {
  uri: string;
  name: string;
  type: string;
  size?: number;
}

/** The person's own server answered, but could not reach the group's other hosts. */
export function isOtherHostsUnreachable(err: unknown): boolean {
  return (err as { response?: { status?: number } } | null)?.response?.status === 502;
}

export function formatGroupError(err: unknown, fallback = 'Something went wrong.'): string {
  const code = isGroupApiError(err)
    ? err.code
    : (err as { code?: string } | null)?.code;

  if (code) {
    switch (code) {
      case 'no_identity':
        return 'Set up your profile first.';
      case 'bad_code':
        return 'That recovery code looks wrong. Check the letters and dashes and try again.';
      case 'bad_image':
        return 'Choose a JPEG, PNG, or WebP image under 5 MB.';
      case 'no_host':
        return 'Nobody hosting this group is online right now. Try again later.';
      case 'unauthorized':
        return 'Your request could not be checked by the host. Try again.';
      case 'clock':
        return 'Your phone clock is out of sync with this host.';
      case 'not_here':
        return 'This host does not have this group, or you are no longer a member.';
      case 'stale':
        return 'Someone else changed the group just now. Refresh and try again.';
      case 'group_deleted':
        return 'This group was deleted.';
      case 'link_not_allowed':
        return 'This link can’t be shared to groups.';
      case 'removed':
        return 'You were removed from this group. Ask the owner to invite you again.';
      case 'group_full':
        return 'This group has reached its limit of 100 members.';
      case 'too_many_hosts':
        return 'This group already has 10 hosts.';
      case 'invite_invalid':
        return 'This invite link is invalid, expired, or has been cancelled.';
      case 'slow_down':
        return isGroupApiError(err) && err.retryAfter
          ? `Too many requests. Wait ${err.retryAfter}s and try again.`
          : 'Too many requests. Wait a moment and try again.';
      case 'catching_up':
        return 'This host is catching up with the others. Try again in a moment.';
      case 'unreachable':
        return 'Could not reach any host for this group.';
      default:
        break;
    }
  }

  const responseStatus = (err as { response?: { status?: number } } | null)?.response?.status;
  if (responseStatus === 404) return 'Update your server to use this feature.';
  if (responseStatus === 502) return 'Your server could not reach the other hosts.';

  const detail = (err as { response?: { data?: { detail?: string; error?: { message?: string } } } } | null)
    ?.response?.data;
  if (detail?.error?.message) return detail.error.message;
  if (typeof detail?.detail === 'string') return detail.detail;

  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

export function isUnreachableGroupError(err: unknown): boolean {
  const code = isGroupApiError(err)
    ? err.code
    : (err as { code?: string } | null)?.code;
  return code === 'no_host' || code === 'catching_up' || code === 'unreachable';
}

export function formatRelativeTime(timestampMs: number | null | undefined): string {
  if (!timestampMs || !Number.isFinite(timestampMs)) return '';
  const diffSec = Math.round((Date.now() - timestampMs) / 1000);
  if (diffSec < 60) return 'just now';
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.round(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d ago`;
  return new Date(timestampMs).toLocaleDateString();
}

export function formatClockTime(timestampMs: number | null | undefined): string {
  if (!timestampMs || !Number.isFinite(timestampMs)) return '';
  const d = new Date(timestampMs);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function formatExpiry(expiresMs: number | null | undefined): string {
  if (!expiresMs || !Number.isFinite(expiresMs)) return '';
  const diffMs = expiresMs - Date.now();
  if (diffMs <= 0) return 'Expired';
  const diffHr = Math.floor(diffMs / (1000 * 60 * 60));
  if (diffHr < 1) {
    const mins = Math.max(1, Math.floor(diffMs / (1000 * 60)));
    return `Expires in ${mins}m`;
  }
  if (diffHr < 24) return `Expires in ${diffHr}h`;
  const days = Math.ceil(diffHr / 24);
  return `Expires in ${days}d`;
}

export function getInitials(name: string | null | undefined): string {
  const cleaned = (name || '').trim();
  if (!cleaned) return '?';
  const parts = cleaned.split(/\s+/);
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function inferImageMime(name: string, mimeType?: string | null): string | null {
  const lowerMime = (mimeType || '').toLowerCase();
  if ((ALLOWED_PHOTO_TYPES as readonly string[]).includes(lowerMime)) return lowerMime;
  if (lowerMime === 'image/jpg') return 'image/jpeg';
  const lowerName = (name || '').toLowerCase();
  if (lowerName.endsWith('.jpg') || lowerName.endsWith('.jpeg')) return 'image/jpeg';
  if (lowerName.endsWith('.png')) return 'image/png';
  if (lowerName.endsWith('.webp')) return 'image/webp';
  return null;
}

/**
 * Pick a JPEG, PNG, or WebP photo using the already-installed expo-document-picker.
 */
export async function pickGroupPhoto(): Promise<PickedPhoto | null> {
  const result = await DocumentPicker.getDocumentAsync({
    type: ['image/jpeg', 'image/png', 'image/webp'],
    copyToCacheDirectory: true,
    multiple: false,
  });

  if (result.canceled || !result.assets || result.assets.length === 0) {
    return null;
  }

  const asset = result.assets[0];
  const name = asset.name || 'photo.jpg';
  const mime = inferImageMime(name, asset.mimeType);
  if (!mime) {
    throw new Error('Choose a JPEG, PNG, or WebP image.');
  }
  if (typeof asset.size === 'number' && asset.size > MAX_PHOTO_BYTES) {
    throw new Error('Image must be 5 MB or smaller.');
  }

  return {
    uri: asset.uri,
    name,
    type: mime,
    size: asset.size,
  };
}
