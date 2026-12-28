/**
 * What the reply to POST /analyze means for a link waiting to be saved.
 *
 * Pure TypeScript: no React Native imports.
 */

export type SaveReply = {
  status: number;
  /** Header names lowercased, as axios gives them. */
  headers?: Record<string, unknown>;
};

export type SaveOutcome = {
  /** accepted: the server owns the link. pending: send it again later. */
  action: 'accepted' | 'failed' | 'pending';
  /** Whether the "analyzing" placeholder stays. */
  keepPlaceholder: boolean;
  /** The server's ID for the link, when it sent one. */
  serverShortcode?: string;
};

/** Pass undefined when there was no response at all. */
export function decideSave(reply: SaveReply | undefined): SaveOutcome {
  if (!reply) return { action: 'pending', keepPlaceholder: true };

  const header = reply.headers?.['x-superbrain-shortcode'];
  const serverShortcode = typeof header === 'string' && header ? header : undefined;
  const outcome = (action: SaveOutcome['action'], keepPlaceholder: boolean): SaveOutcome => ({
    action,
    keepPlaceholder,
    serverShortcode,
  });

  switch (reply.headers?.['x-superbrain-save-state']) {
    case 'complete':
      return outcome('accepted', false);
    case 'processing':
    case 'queued':
    case 'retry':
      return outcome('accepted', true);
    case 'failed':
      return outcome('failed', false);
  }

  // No state header: an older server, or a reply made before the link was validated
  if (reply.status === 200) return outcome('accepted', false);
  if (reply.status === 202 || reply.status === 409) return outcome('accepted', true);
  if (reply.status === 400 || reply.status === 422) return outcome('failed', false);
  return outcome('pending', true);
}
