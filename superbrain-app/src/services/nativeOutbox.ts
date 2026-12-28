/**
 * The native Android outbox (android/app/src/main/java/com/superbrain/mobile/outbox).
 *
 * It sends saved links to the user's server and to groups on hubs, also while the app is
 * closed; offers groups in the system share sheet; and checks hubs for new group posts.
 *
 * On platforms without the module, `isAvailable` is false, every call resolves without doing
 * anything and `list()` is empty. Check `isAvailable` before handing a link to the outbox.
 */

import { NativeEventEmitter, NativeModules, Platform } from 'react-native';

export type ServerSettings = {
  /** The server's base URL, for example "http://192.168.1.5:5000". */
  url: string;
  /** Sent as X-API-Key. Stored encrypted. */
  token: string;
};

export type HubSettings = {
  /** For example "https://hub.example.com". */
  origin: string;
  /** The phone's "sbu_" key. Stored encrypted. */
  key: string;
  /** The signed-in user's ID: their own shares are not announced, and another account on the
   * same hub never sends what this one queued. */
  userId: string;
};

export type GroupRef = { origin: string; groupId: string };

export type Preferences = {
  /** A one-tap share goes to the group only, not also to the user's library. */
  groupOnly?: boolean;
  /** Groups that raise no alerts. Replaces the previous list. */
  mutedGroups?: GroupRef[];
};

export type EnqueueEntry = {
  /** A new UUID. It is the hub's share_id. Enqueuing an ID again does nothing. */
  id: string;
  url: string;
  title?: string;
  /** null: don't save to the user's own server. `hadBefore`: the user already had this link,
   * so an undo must leave the server's copy alone. */
  personal: { hadBefore: boolean } | null;
  /** One item per hub, each with 1 or 2 groups. */
  hubs: { origin: string; groupIds: string[] }[];
};

export type DestinationState = 'waiting' | 'sending' | 'sent' | 'failed' | 'cancelled';

export type Destination = {
  kind: 'server' | 'hub';
  /** null for the server. */
  origin: string | null;
  /** Empty for the server. */
  groupIds: string[];
  state: DestinationState;
  /** Undone, but the DELETE has not gone through yet. It is retried until it does. */
  undoPending: boolean;
  /** Waiting until setServer or setHub supplies a working key. */
  signedOut: boolean;
  /** From the server's X-SuperBrain-Shortcode header. */
  shortcode: string | null;
  /** From X-SuperBrain-Save-State, when the server sent one. */
  saveState: 'complete' | 'processing' | 'queued' | 'retry' | 'failed' | null;
  /** Groups the hub did not post to because the user is no longer in them. */
  skippedGroupIds: string[];
  /** Server only; null while unknown (a one-tap share the server has not answered). */
  hadBefore: boolean | null;
};

export type OutboxEntry = {
  id: string;
  url: string;
  title: string | null;
  /** Milliseconds since 1970. */
  createdAt: number;
  /** Made by tapping a group in the share sheet, so JavaScript has not seen it yet. */
  oneTap: boolean;
  /** Undo was pressed. A destination that keeps the user's earlier copy still says "sent". */
  undone: boolean;
  destinations: Destination[];
};

export type ShareTarget = {
  origin: string;
  groupId: string;
  name: string;
  photoUrl?: string;
};

export type Subscription = { remove(): void };

type NativeOutbox = {
  setServer(server: ServerSettings | null): Promise<null>;
  setHub(hub: HubSettings): Promise<null>;
  getHubKey(origin: string): Promise<string | null>;
  removeHub(origin: string): Promise<null>;
  setPreferences(preferences: Preferences): Promise<null>;
  enqueue(entry: EnqueueEntry): Promise<null>;
  undo(id: string): Promise<null>;
  list(): Promise<OutboxEntry[]>;
  forget(ids: string[]): Promise<string[]>;
  sendNow(): Promise<null>;
  setShareTargets(targets: ShareTarget[]): Promise<null>;
  addListener(event: string): void;
  removeListeners(count: number): void;
};

const native: NativeOutbox | undefined =
  Platform.OS === 'android' ? NativeModules.SuperBrainOutbox : undefined;

export const isAvailable = native !== undefined;

const emitter = native ? new NativeEventEmitter(native) : undefined;

const done = async (call: Promise<null> | undefined): Promise<void> => {
  await call;
};

/** The user's own server, or null when none is set up. */
export const setServer = (server: ServerSettings | null) => done(native?.setServer(server));

/** Signed in to a hub, or its key changed. Starts its alerts check and resends what waited. */
export const setHub = (hub: HubSettings) => done(native?.setHub(hub));

/** The hub's key, for the app's own requests: this is the only copy, so don't store another.
 * null when signed out of the hub, or when the key can no longer be read. */
export const getHubKey = async (origin: string): Promise<string | null> =>
  (await native?.getHubKey(origin)) ?? null;

/** Signed out of a hub: removes its share targets and alerts. Queued shares are kept. */
export const removeHub = (origin: string) => done(native?.removeHub(origin));

export const setPreferences = (preferences: Preferences) =>
  done(native?.setPreferences(preferences));

export const enqueue = (entry: EnqueueEntry) => done(native?.enqueue(entry));

/** Drops what is not sent yet and deletes what is. Safe to call twice. */
export const undo = (id: string) => done(native?.undo(id));

export const list = async (): Promise<OutboxEntry[]> => (await native?.list()) ?? [];

/** Removes entries JavaScript has finished with. One that still owes a request is kept;
 * resolves to the IDs actually removed. */
export const forget = async (ids: string[]): Promise<string[]> =>
  (await native?.forget(ids)) ?? [];

/** Retries everything waiting now instead of after its backoff. */
export const sendNow = () => done(native?.sendNow());

/** The groups for the system share sheet, best first. Only the first 3 of signed-in hubs are
 * published; an empty list removes them. */
export const setShareTargets = (targets: ShareTarget[]) => done(native?.setShareTargets(targets));

const listen = (event: string, listener: (value: string) => void): Subscription =>
  emitter?.addListener(event, listener) ?? { remove() {} };

/** Called with the ID of an entry that changed. Read list() for its state. Changes made while
 * JavaScript was not running are not replayed, so also call list() at startup. */
export const onOutboxChanged = (listener: (id: string) => void) =>
  listen('superbrainOutboxChanged', listener);

/** Called with the origin of a hub that refused the key, or whose key can no longer be read. */
export const onHubSignedOut = (listener: (origin: string) => void) =>
  listen('superbrainHubSignedOut', listener);
