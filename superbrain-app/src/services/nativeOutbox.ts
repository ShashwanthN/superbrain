/**
 * The native Android side (android/app/src/main/java/com/superbrain/mobile/outbox).
 *
 * It holds the person's key and signs with it, talks to group hosts, and sends saved links to
 * the user's server and to groups, also while the app is closed. It offers groups in the system
 * share sheet and checks them for new posts. The protocol is docs/GROUPS_PROTOCOL.md.
 *
 * On platforms without the module, `isAvailable` is false, calls that return nothing do nothing,
 * lists are empty, `getIdentity` is null and everything else rejects. Groups need the module.
 *
 * Rejections have a `code`: "no_identity", "bad_code" (a recovery code), "bad_image", "no_host"
 * (nobody answered) or "failed".
 */

import { NativeEventEmitter, NativeModules, Platform } from 'react-native';

// ── The person ───────────────────────────────────────────────────────

/** `id` is the public key. The secret never reaches JavaScript, except as a recovery code. */
export type Identity = { id: string };

// ── Groups ───────────────────────────────────────────────────────────

/** address null: it can't be reached from outside. */
export type HostRef = { id: string; address: string | null };

/** What native code has to know of a group to share to it and check it. */
export type NativeGroup = {
  id: string;
  name: string;
  /** Full URL of a picture on a host. */
  photoUrl?: string;
  /** All hosts, best first. Native code moves the last one that worked to the front itself. */
  hosts: HostRef[];
  /** Raises no alerts. */
  muted?: boolean;
};

export type RecordKind =
  | 'charter' | 'invite' | 'cancel' | 'join' | 'leave' | 'profile'
  | 'share' | 'undo' | 'retry' | 'host' | 'ask' | 'forget';

/** As it is sent: p is the payload text, s the signature. */
export type SignedRecord = { id: string; p: string; s: string };

export type HostRequest = {
  /** Tried in this order until one gives a signed answer. Those without an address are skipped. */
  hosts: HostRef[];
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  /** Starts with /g/v1 */
  path: string;
  /** JSON text. */
  body?: string;
  /** Sign with this invite's key instead of the person's: its secret from the link. */
  inviteSecret?: string;
};

export type HostReply = {
  /** Which host answered. */
  hostId: string;
  /** Also 4xx and 5xx: a signed refusal is an answer. Only 503 makes it try the next host. */
  status: number;
  /** JSON text. */
  body: string;
};

// ── The outbox ───────────────────────────────────────────────────────

export type ServerSettings = {
  /** The server's base URL, for example "http://192.168.1.5:5000". */
  url: string;
  /** Sent as X-API-Key. Stored encrypted. */
  token: string;
  /** Its ID as a group host, if it is one: groups it hosts are then reached at `url` first. */
  hostId?: string;
};

export type Preferences = {
  /** A one-tap share goes to the group only, not also to the user's library. */
  groupOnly?: boolean;
  /** Person IDs whose requests to join a group are not announced; replaces the previous list. */
  blocked?: string[];
};

export type EnqueueEntry = {
  /** A new UUID. Enqueuing an ID again does nothing. */
  id: string;
  url: string;
  title?: string;
  /** null: don't save to the user's own server. `hadBefore`: the user already had this link,
   * so an undo must leave the server's copy alone. */
  personal: { hadBefore: boolean } | null;
  /** Up to 2. The share records are made and signed now, so that they keep their IDs. */
  groupIds: string[];
};

export type DestinationState = 'waiting' | 'sending' | 'sent' | 'failed' | 'cancelled';

export type Destination = {
  kind: 'server' | 'group';
  /** null for the server. */
  groupId: string | null;
  /** The share record's ID; null for the server. */
  shareId: string | null;
  state: DestinationState;
  /** Undone, but the request has not gone through yet. It is retried until it does. */
  undoPending: boolean;
  /** Why it failed: 'link_not_allowed', 'removed', 'group_deleted' or another protocol code. */
  error: string | null;
  /** Server only: waiting until setServer supplies a working token. */
  signedOut: boolean;
  /** Server only: from X-SuperBrain-Shortcode. */
  shortcode: string | null;
  /** Server only: from X-SuperBrain-Save-State, when the server sent one. */
  saveState: 'complete' | 'processing' | 'queued' | 'retry' | 'failed' | null;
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

export type Subscription = { remove(): void };

type NativeOutbox = {
  getIdentity(): Promise<Identity | null>;
  createIdentity(): Promise<Identity>;
  restoreIdentity(code: string): Promise<Identity>;
  getRecoveryCode(): Promise<string>;
  copySecret(text: string): Promise<null>;
  removeIdentity(): Promise<null>;
  signRecord(groupId: string, kind: string, data: string): Promise<SignedRecord>;
  newInvite(): Promise<{ secret: string; key: string }>;
  joinProof(inviteSecret: string, groupId: string): Promise<{ key: string; proof: string }>;
  request(request: HostRequest): Promise<HostReply>;
  redirect(url: string): Promise<string | null>;
  uploadPhoto(hosts: HostRef[], uri: string): Promise<{ hash: string; hostId: string }>;
  findHosts(addresses: string[]): Promise<HostRef[]>;
  setGroups(groups: NativeGroup[]): Promise<null>;
  setShareTargets(groupIds: string[]): Promise<null>;
  setServer(server: ServerSettings | null): Promise<null>;
  setPreferences(preferences: Preferences): Promise<null>;
  enqueue(entry: EnqueueEntry): Promise<null>;
  undo(id: string): Promise<null>;
  list(): Promise<OutboxEntry[]>;
  forget(ids: string[]): Promise<string[]>;
  sendNow(): Promise<null>;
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

const need = (): NativeOutbox => {
  if (!native) throw Object.assign(new Error('Groups work only on Android'), { code: 'failed' });
  return native;
};

// ── The person ───────────────────────────────────────────────────────

export const getIdentity = async (): Promise<Identity | null> =>
  (await native?.getIdentity()) ?? null;

/** Makes a key, or returns the one there is. */
export const createIdentity = async () => need().createIdentity();

/** Replaces the key. Takes the code with or without its "@addresses" part. */
export const restoreIdentity = async (code: string) => need().restoreIdentity(code);

/** 8 groups of 4 characters. Whoever has it can act as this person. */
export const getRecoveryCode = async () => need().getRecoveryCode();

/** Copies text that the clipboard's preview should hide. */
export const copySecret = async (text: string) => need().copySecret(text);

/** Forgets the key, all groups and everything not sent to them yet. */
export const removeIdentity = () => done(native?.removeIdentity());

// ── Signing and requests ─────────────────────────────────────────────

/** Signs a record as the person, with the time now. Sending it is up to the caller.
 * groupId is '' for a group's first charter. */
export const signRecord = async (groupId: string, kind: RecordKind, data: object) =>
  need().signRecord(groupId, kind, JSON.stringify(data));

/** A new invite's secret, for the link, and its public key, for the record. */
export const newInvite = async () => need().newInvite();

/** What a `join` record needs, from the secret in an invite link. */
export const joinProof = async (inviteSecret: string, groupId: string) =>
  need().joinProof(inviteSecret, groupId);

/** A signed request to a group's hosts, whose answer's signature was checked. */
export const request = async (options: HostRequest) => need().request(options);

/** Where a link leads, without going there. null when it doesn't redirect or gives no answer
 * within 4 seconds. */
export const redirect = async (url: string): Promise<string | null> =>
  (await native?.redirect(url)) ?? null;

/** Uploads a picture (content:// or file://) and gives the hash that records name it by. */
export const uploadPhoto = async (hosts: HostRef[], uri: string) => need().uploadPhoto(hosts, uri);

/** Asks unknown addresses which server is there (GET /g/v1, not signed). Leaves out those that
 * don't answer. Used after a recovery code, which carries addresses only. */
export const findHosts = async (addresses: string[]) => need().findHosts(addresses);

// ── What native code should know ─────────────────────────────────────

/** All groups the person is in; replaces the previous list. Starts or stops the alerts check. */
export const setGroups = (groups: NativeGroup[]) => done(native?.setGroups(groups));

/** The groups for the system share sheet, best first. The first 3 are published. */
export const setShareTargets = (groupIds: string[]) => done(native?.setShareTargets(groupIds));

/** The user's own server, or null when none is set up. */
export const setServer = (server: ServerSettings | null) => done(native?.setServer(server));

export const setPreferences = (preferences: Preferences) =>
  done(native?.setPreferences(preferences));

// ── The outbox ───────────────────────────────────────────────────────

export const enqueue = (entry: EnqueueEntry) => done(native?.enqueue(entry));

/** Drops what is not sent yet and takes back what is. Safe to call twice. */
export const undo = (id: string) => done(native?.undo(id));

export const list = async (): Promise<OutboxEntry[]> => (await native?.list()) ?? [];

/** Removes entries JavaScript has finished with. One that still owes a request is kept;
 * resolves to the IDs actually removed. */
export const forget = async (ids: string[]): Promise<string[]> =>
  (await native?.forget(ids)) ?? [];

/** Retries everything waiting now instead of after its backoff. */
export const sendNow = () => done(native?.sendNow());

/** Called with the ID of an entry that changed. Read list() for its state. Changes made while
 * JavaScript was not running are not replayed, so also call list() at startup. */
export const onOutboxChanged = (listener: (id: string) => void): Subscription =>
  emitter?.addListener('superbrainOutboxChanged', listener) ?? { remove() {} };
