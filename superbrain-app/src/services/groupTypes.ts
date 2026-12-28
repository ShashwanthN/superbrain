/**
 * Types for the Groups protocol v1 (see docs/GROUPS_PROTOCOL.md).
 * Pure TypeScript: no React Native imports.
 */

export interface HostRef {
  id: string;
  /** null means the server can't be reached from outside; it can still host and copy. */
  address: string | null;
}

export interface Person {
  id: string;
  name: string;
  /** Blob hash (base64url SHA-256), or null. */
  photo: string | null;
}

export interface GroupHost {
  id: string;
  name: string;
  address: string | null;
  person: string;
}

export interface GroupMember extends Person {
  joined_at: number;
}

export interface GroupInvite {
  key: string;
  by: string;
  to: string | null;
  expires: number;
}

export interface GroupBase {
  prev: string;
  members: string[];
  past: Record<string, [number, 0 | 1]>;
  /** The same two as of now, for a charter that removes someone. */
  next: { members: string[]; past: Record<string, [number, 0 | 1]> };
}

export interface Group {
  id: string;
  name: string;
  photo: string | null;
  owner: string;
  version: number;
  epoch: number;
  created_at: number;
  members: GroupMember[];
  hosts: GroupHost[];
  invites: GroupInvite[];
  /** Present for the owner: what the next charter starts from. */
  base?: GroupBase | null;
}

export interface LocalGroupRecord extends Group {
  last_working_host_id: string | null;
  last_synced_at: number | null;
  unreachable: boolean;
}

export type GroupPostStatus = 'waiting' | 'ready' | 'failed';
export type GroupPostContentType = 'instagram' | 'youtube' | 'webpage';

export interface PostShare {
  id: string;
  person: string;
  t: number;
}

export interface PostAnalysedBy {
  server: string;
  person: string;
}

export interface GroupPost {
  group_id: string;
  link_id: string;
  url: string;
  content_type: GroupPostContentType;
  title: string | null;
  summary: string | null;
  tags: string[];
  category: string | null;
  /** Blob hash, or null. */
  thumbnail: string | null;
  status: GroupPostStatus;
  analysed_by: PostAnalysedBy | null;
  shares: PostShare[];
  updated: number;
}

export type GroupOutReason = 'removed' | 'left' | 'deleted';

export interface GroupOutInfo {
  version: number;
  reason: GroupOutReason;
}

export interface GroupAsk {
  id: string;
  from: Person;
  group: string;
  name: string;
  key: string;
  hosts: HostRef[];
  expires: number;
}

export interface ChangesReply {
  in: string[];
  groups: Group[];
  posts: GroupPost[];
  undone: Record<string, string[]>;
  out: Record<string, GroupOutInfo>;
  not_here: string[];
  cursors: Record<string, string>;
  more: boolean;
  asks: GroupAsk[];
}

export interface InvitePayload {
  v: 1;
  /** Group ID. */
  g: string;
  /** Invite secret: b64(16 random bytes). */
  s: string;
  /** Up to 3 reachable hosts: [serverId, address]. */
  h: Array<[string, string]>;
}

export interface InvitePreview {
  name: string;
  photo: string | null;
  member_count: number;
  invited_by: string;
  expires: number;
  version: number;
  hosts: GroupHost[];
}

export interface RecordSubmitResult {
  id: string;
  status: 'new' | 'known' | 'refused';
  code?: string;
}

export interface RecordsReply {
  results: RecordSubmitResult[];
}

export interface CharterData {
  version: number;
  prev: string | null;
  nonce: string | null;
  owner: string;
  name: string;
  photo: string | null;
  epoch: number;
  members: string[];
  past: Record<string, [number, 0 | 1]>;
  deleted: boolean;
}

export interface BlockedPerson {
  id: string;
  name: string;
  photo: string | null;
  blocked_at: number;
}

// ── Own server (/host routes) ────────────────────────────────────────

export interface HostedGroupSummary {
  id: string;
  name: string;
  members: number;
  hosts: number;
  synced_at: number | null;
}

export interface ServerHostInfo {
  id: string;
  name: string;
  address: string | null;
  daily_limit: number;
  groups: HostedGroupSummary[];
}

export interface ServerHostProof {
  server: string;
  name: string;
  address: string | null;
  proof: string;
}

export interface AddToLibraryRequest {
  url: string;
  title?: string | null;
  summary?: string | null;
  tags?: string[] | null;
  category?: string | null;
  content_type?: GroupPostContentType | null;
  thumbnail_url?: string | null;
}

export interface AddToLibraryResponse {
  shortcode: string;
  already_saved: boolean;
}

// ── Local profile & preferences ──────────────────────────────────────

export interface LocalProfile {
  name: string;
  /** The chosen photo, kept on this phone. Every group gets its own upload. */
  localPhotoUri: string | null;
  /** Restored on a new phone: the groups may have a photo that this phone doesn't. */
  photoUnknown?: boolean;
  /** Groups that don't have this name and photo yet, because no host answered. */
  pending?: string[];
}

export interface GroupPreferenceEntry {
  pinned?: boolean;
  muted?: boolean;
  lastUsedAt?: number;
}

export type GroupPreferencesMap = Record<string, GroupPreferenceEntry>;

// ── Errors ───────────────────────────────────────────────────────────

export type GroupErrorCode =
  | 'no_identity'
  | 'bad_code'
  | 'bad_image'
  | 'no_host'
  | 'unauthorized'
  | 'clock'
  | 'not_here'
  | 'stale'
  | 'group_deleted'
  | 'invalid'
  | 'link_not_allowed'
  | 'removed'
  | 'group_full'
  | 'too_many_hosts'
  | 'invite_invalid'
  | 'slow_down'
  | 'catching_up'
  | 'unreachable'
  | 'invalid_response'
  | 'failed';

export class GroupApiError extends Error {
  public readonly status: number;
  public readonly code: GroupErrorCode | string;
  public readonly retryAfter?: number;
  public readonly details?: Record<string, unknown>;

  constructor(params: {
    status: number;
    code: GroupErrorCode | string;
    message: string;
    retryAfter?: number;
    details?: Record<string, unknown>;
  }) {
    super(params.message);
    this.name = 'GroupApiError';
    this.status = params.status;
    this.code = params.code;
    this.retryAfter = params.retryAfter;
    this.details = params.details;
  }
}

export function isGroupApiError(err: unknown): err is GroupApiError {
  return err instanceof GroupApiError;
}
