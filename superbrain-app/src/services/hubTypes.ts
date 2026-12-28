/**
 * Types for the Hub API v1 contract (see hub/API.md).
 * Pure TypeScript: no React Native imports.
 */

export type HubSignupMode = 'closed' | 'open';

export interface HubInfo {
  name: string;
  api_version: number;
  signup: HubSignupMode;
}

export interface Person {
  id: string;
  handle: string | null;
  name: string;
  photo_url: string | null;
}

export interface Me extends Person {
  email: string;
  is_public: boolean;
  created_at: string;
}

export interface AuthVerifyResponse {
  key: string;
  user: Me;
  is_new: boolean;
}

export interface Device {
  id: string;
  name: string;
  current: boolean;
  last_seen: string;
}

export type GroupRole = 'owner' | 'member';

export interface Group {
  id: string;
  name: string;
  photo_url: string | null;
  role: GroupRole;
  member_count: number;
  owner: Person;
  created_at: string;
}

export interface GroupMember {
  person: Person;
  role: GroupRole;
  joined_at: string;
}

export interface RequestGroupSummary {
  id: string;
  name: string;
  photo_url: string | null;
  member_count: number;
}

export interface GroupRequest {
  id: string;
  group: RequestGroupSummary;
  from: Person;
  to: Person;
  created_at: string;
  expires_at: string;
}

export interface RequestsListResponse {
  incoming: GroupRequest[];
  sent: GroupRequest[];
}

export interface CreatedInvite {
  id: string;
  code: string;
  url: string;
  expires_at: string;
}

export interface GroupInvite {
  id: string;
  created_by: Person;
  expires_at: string;
}

export interface InvitePreview {
  group: {
    name: string;
    photo_url: string | null;
    member_count: number;
  };
  invited_by: {
    name: string;
  };
  expires_at: string;
}

export interface OwningGroupSummary {
  id: string;
  name: string;
}

export interface SavedHub {
  origin: string;
  name: string;
  signup: HubSignupMode;
  me: Me;
  addedAt: string;
}

export interface HubGroupRecord extends Group {
  hub_origin: string;
}

export interface HubRequestRecord extends GroupRequest {
  hub_origin: string;
  direction: 'incoming' | 'sent';
}

export type HubPhotoUpload =
  | {
      uri: string;
      name: string;
      type: string;
      size?: number;
    }
  | {
      blob: Blob;
      name: string;
      type: string;
      size?: number;
    };

export type HubErrorCode =
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'invalid'
  | 'slow_down'
  | 'code_invalid'
  | 'handle_taken'
  | 'handle_required'
  | 'owns_groups'
  | 'owner_must_hand_over'
  | 'group_full'
  | 'too_many_groups'
  | 'too_many_servers'
  | 'already_member'
  | 'invite_invalid'
  | 'removed_from_group'
  | 'link_not_allowed'
  | 'lease_lost'
  | 'network'
  | 'timeout'
  | 'bad_redirect'
  | 'invalid_response'
  | 'http_error';

// ── Sharing, group feed, changes, and servers ────────────────────────

export type GroupPostStatus = 'waiting' | 'ready' | 'failed';
export type GroupPostContentType = 'instagram' | 'youtube' | 'webpage';

export interface PostSharer {
  person: Person;
  shared_at: string;
}

export interface GroupPost {
  id: string;
  group_id: string;
  link_id: string;
  url: string;
  title: string | null;
  summary: string | null;
  tags: string[];
  category: string | null;
  content_type: GroupPostContentType;
  thumbnail_url: string | null;
  status: GroupPostStatus;
  analysed_by: string | null;
  sharers: PostSharer[];
  created_at: string;
  updated_at: string;
}

export interface GroupPostRecord extends GroupPost {
  hub_origin: string;
}

export interface ShareResult {
  posts: GroupPost[];
  skipped: string[];
}

export interface DeletedGroupPost {
  group_id: string;
  post_id: string;
}

export interface ChangesResponse {
  groups: Group[];
  reset: string[];
  posts: GroupPost[];
  deleted: DeletedGroupPost[];
  cursors: Record<string, number>;
  more: boolean;
  incoming_requests: number;
}

export interface HubServer {
  id: string;
  name: string;
  last_seen: string | null;
}

export interface CreatedHubServer {
  id: string;
  name: string;
  key: string;
}

// ── Your own SuperBrain server (/hubs and /library) ──────────────────

export type OwnServerHubStatus = 'ok' | 'unreachable' | 'revoked';

export interface OwnServerHubLink {
  origin: string;
  name: string;
  server_id: string;
  status: OwnServerHubStatus;
  last_contact: string | null;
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

// ── Per-group local preferences ──────────────────────────────────────

export interface GroupPreferenceEntry {
  pinned?: boolean;
  muted?: boolean;
  lastUsedAt?: number;
}

export type GroupPreferencesMap = Record<string, GroupPreferenceEntry>;

export function groupPrefKey(origin: string, groupId: string): string {
  return `${origin}\n${groupId}`;
}

export class HubApiError extends Error {
  public readonly status: number;
  public readonly code: HubErrorCode | string;
  public readonly retryAfter?: number;
  public readonly groups?: OwningGroupSummary[];
  public readonly details?: Record<string, unknown>;

  constructor(params: {
    status: number;
    code: HubErrorCode | string;
    message: string;
    retryAfter?: number;
    groups?: OwningGroupSummary[];
    details?: Record<string, unknown>;
  }) {
    super(params.message);
    this.name = 'HubApiError';
    this.status = params.status;
    this.code = params.code;
    this.retryAfter = params.retryAfter;
    this.groups = params.groups;
    this.details = params.details;
  }
}

export function isHubApiError(err: unknown): err is HubApiError {
  return err instanceof HubApiError;
}
