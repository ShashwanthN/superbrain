/**
 * Small helpers for Hub UI screens (image picking, friendly errors, dates).
 */

import * as DocumentPicker from 'expo-document-picker';
import { ALLOWED_PHOTO_TYPES, MAX_PHOTO_BYTES } from './hubApi';
import { HubPhotoUpload, isHubApiError } from './hubTypes';

export function formatHubError(err: unknown, fallback = 'Something went wrong.'): string {
  if (isHubApiError(err)) {
    switch (err.code) {
      case 'unauthorized':
        return 'Your session expired. Sign in again.';
      case 'code_invalid':
        return 'That code didn’t match or has expired. Check it or request a new one.';
      case 'handle_taken':
        return 'That handle is already taken on this hub.';
      case 'handle_required':
        return 'Choose a handle before making your profile public.';
      case 'owner_must_hand_over':
        return 'Hand over the group to another member before leaving.';
      case 'group_full':
        return 'This group has reached its limit of 100 members.';
      case 'too_many_groups':
        return 'You’ve reached the limit of 50 groups on this hub.';
      case 'too_many_servers':
        return 'You’ve reached the limit of 10 linked servers on this hub.';
      case 'link_not_allowed':
        return 'This link can’t be shared to groups.';
      case 'lease_lost':
        return 'The job lease expired. Try again.';
      case 'already_member':
        return 'This person is already a member of the group.';
      case 'invite_invalid':
        return 'This invite link is invalid, expired, or has been cancelled.';
      case 'removed_from_group':
        return 'You were removed from this group and need a request from the owner to rejoin.';
      case 'slow_down':
        return err.retryAfter
          ? `Too many requests. Wait ${err.retryAfter}s and try again.`
          : 'Too many requests. Wait a moment and try again.';
      case 'not_found':
        return err.message || 'Not found.';
      case 'forbidden':
        return err.message || 'You don’t have permission to do that.';
      case 'timeout':
        return 'The hub took too long to respond. Try again.';
      case 'network':
        return 'You appear to be offline or the hub can’t be reached.';
      default:
        return err.message || fallback;
    }
  }
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

export function isOfflineHubError(err: unknown): boolean {
  return isHubApiError(err) && (err.code === 'network' || err.code === 'timeout');
}

export function hubDisplayHost(origin: string): string {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

export function formatRelativeTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  const diffSec = Math.round((Date.now() - ts) / 1000);
  if (diffSec < 60) return 'just now';
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.round(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d ago`;
  return new Date(ts).toLocaleDateString();
}

export function formatExpiry(iso: string | null | undefined): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  const diffMs = ts - Date.now();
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
 * Returns null if cancelled, or throws an Error with a user-facing message.
 */
export async function pickHubPhoto(): Promise<HubPhotoUpload | null> {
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
