/**
 * Remembers the raw share deep link, before anything has decoded it.
 *
 * The listener is added at import time, so it runs before the listeners that
 * navigate to the share screen.
 */

import * as Linking from 'expo-linking';
import { isInstagramShare, parseLink, sharedTextFromDeepLink, type ParsedLink } from './linkId';

let lastShared: string | null = null;

Linking.addEventListener('url', ({ url }) => {
  lastShared = sharedTextFromDeepLink(url) ?? lastShared;
});

/**
 * Call with the link the app was opened by, whenever it opens. Android can keep this code
 * running after the app closes, so what is remembered here may be from the share before.
 */
export function noteOpenedBy(url: string | null): void {
  lastShared = url ? sharedTextFromDeepLink(url) : null;
}

/**
 * The link in shared text. An Instagram share link is opened to find the post it leads to;
 * without an answer in time it stays as it is, and the server opens it later.
 */
export async function readLink(text: string, waitMs = 4000): Promise<ParsedLink> {
  const link = parseLink(text);
  if (!isInstagramShare(link.url)) return link;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), waitMs);
  try {
    const { url } = await fetch(link.url, { method: 'HEAD', signal: abort.signal });
    const post = parseLink(url.split('?')[0]);
    return post.contentType === 'instagram' && post.shortcode ? post : link;
  } catch {
    return link;
  } finally {
    clearTimeout(timer);
  }
}

/** The text of the most recent share, or null if the app was not opened by one. */
export async function latestSharedText(): Promise<string | null> {
  if (lastShared) return lastShared;
  const initialUrl = await Linking.getInitialURL();
  return lastShared ?? (initialUrl ? sharedTextFromDeepLink(initialUrl) : null);
}
