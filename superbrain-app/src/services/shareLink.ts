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

/**
 * Call with the link the app was opened by, whenever it opens. Android can keep this code
 * running after the app closes, so what is remembered here may be from the share before.
 */
export function noteOpenedBy(url: string | null): void {
  lastShared = url ? sharedTextFromDeepLink(url) : null;
}

/** The text of the most recent share, or null if the app was not opened by one. */
export async function latestSharedText(): Promise<string | null> {
  if (lastShared) return lastShared;
  const initialUrl = await Linking.getInitialURL();
  return lastShared ?? (initialUrl ? sharedTextFromDeepLink(initialUrl) : null);
}
