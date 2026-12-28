/**
 * Remembers the raw share deep link, before anything has decoded it.
 *
 * The listener is added at import time, so it runs before the listeners that
 * navigate to the share screen.
 */

import * as Linking from 'expo-linking';
import { sharedTextFromDeepLink } from './linkId';

let lastShared: string | null = null;

Linking.addEventListener('url', ({ url }) => {
  lastShared = sharedTextFromDeepLink(url) ?? lastShared;
});

/** The text of the most recent share, or null if the app was not opened by one. */
export async function latestSharedText(): Promise<string | null> {
  if (lastShared) return lastShared;
  const initialUrl = await Linking.getInitialURL();
  return lastShared ?? (initialUrl ? sharedTextFromDeepLink(initialUrl) : null);
}
