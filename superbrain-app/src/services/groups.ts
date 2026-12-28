/**
 * High-level Groups service: identity & local profile, group creation,
 * hosting toggles, invites, joins, leaving, forgetting shares, and own-server /host cache.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { File, Paths } from 'expo-file-system';
import * as nativeOutbox from './nativeOutbox';
import apiService from './api';
import localDb from './localDb';
import * as groupApi from './groupApi';
import groupPrefsService from './groupPrefs';
import {
  buildFirstCharter,
  buildNextCharter,
  classifyServerHostError,
  mergeHostsFromInvite,
  orderHostsForGroup,
} from './groupLogic';
import {
  buildInviteLink,
  isLocalOrPrivateAddress,
  parseRecoveryCodeInput,
  selectInviteHosts,
} from './groupAddress';
import {
  Group,
  GroupApiError,
  GroupAsk,
  GroupHost,
  GroupInvite,
  HostRef,
  LocalGroupRecord,
  LocalProfile,
  ServerHostInfo,
} from './groupTypes';

const LOCAL_PROFILE_KEY = '@superbrain_group_profile_v1';
const SERVER_HOST_KEY = '@superbrain_server_host_v1';
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type GroupsChangeEvent = {
  identity: nativeOutbox.Identity | null;
  profile: LocalProfile | null;
  serverHostInfo: ServerHostInfo | null;
  serverNeedsUpdate: boolean;
};

type GroupsListener = (event: GroupsChangeEvent) => void;

/** The picker's copy is in the cache, which Android may empty. */
function keepPhoto(uri: string): string {
  const kept = new File(Paths.document, `profile-photo-${Date.now()}`);
  new File(uri).copy(kept);
  return kept.uri;
}

function dropPhoto(uri: string | null | undefined): void {
  if (!uri) return;
  try {
    new File(uri).delete();
  } catch {
    // already gone
  }
}

class GroupsService {
  private identity: nativeOutbox.Identity | null = null;
  private profile: LocalProfile | null = null;
  private serverHostInfo: ServerHostInfo | null = null;
  /** The server that `serverHostInfo` is about. */
  private serverHostUrl: string | null = null;
  private serverNeedsUpdate = false;
  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  private listeners = new Set<GroupsListener>();

  public subscribe(listener: GroupsListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const event: GroupsChangeEvent = {
      identity: this.identity,
      profile: this.profile ? { ...this.profile } : null,
      serverHostInfo: this.serverHostInfo,
      serverNeedsUpdate: this.serverNeedsUpdate,
    };
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (e) {
        console.warn('groups listener error:', e);
      }
    }
  }

  public async load(): Promise<void> {
    if (this.loaded) return;
    if (!this.loadPromise) {
      this.loadPromise = (async () => {
        try {
          const [id, profileRaw, hostRaw] = await Promise.all([
            nativeOutbox.getIdentity().catch(() => null),
            AsyncStorage.getItem(LOCAL_PROFILE_KEY).catch(() => null),
            AsyncStorage.getItem(SERVER_HOST_KEY).catch(() => null),
          ]);
          this.identity = id;
          if (hostRaw) {
            const { url, info } = JSON.parse(hostRaw);
            this.serverHostUrl = url;
            this.serverHostInfo = info;
          }
          if (profileRaw) {
            const parsed = JSON.parse(profileRaw);
            if (parsed && typeof parsed.name === 'string') {
              this.profile = {
                name: parsed.name,
                localPhotoUri:
                  typeof parsed.localPhotoUri === 'string' ? parsed.localPhotoUri : null,
                photoUnknown: Boolean(parsed.photoUnknown),
                pending: Array.isArray(parsed.pending) ? parsed.pending : [],
              };
            }
          }
        } catch {
          this.identity = null;
          this.profile = null;
        } finally {
          this.loaded = true;
          this.loadPromise = null;
        }
      })();
    }
    return this.loadPromise;
  }

  public getIdentitySync(): nativeOutbox.Identity | null {
    return this.identity;
  }

  public async getIdentity(): Promise<nativeOutbox.Identity | null> {
    await this.load();
    try {
      const fresh = await nativeOutbox.getIdentity();
      this.identity = fresh;
      return fresh;
    } catch {
      return this.identity;
    }
  }

  public async getProfile(): Promise<LocalProfile | null> {
    await this.load();
    return this.profile ? { ...this.profile } : null;
  }

  /** A key and a name, which is what joining and creating need. */
  public async isReady(): Promise<boolean> {
    return Boolean((await this.getIdentity()) && this.profile?.name);
  }

  private async saveProfileLocal(profile: LocalProfile): Promise<void> {
    this.profile = { ...profile };
    await AsyncStorage.setItem(LOCAL_PROFILE_KEY, JSON.stringify(this.profile));
    this.emit();
  }

  /**
   * Create the person's identity key and store their initial name/photo locally.
   */
  public async createIdentityWithProfile(
    name: string,
    localPhotoUri?: string | null,
  ): Promise<{ identity: nativeOutbox.Identity; profile: LocalProfile }> {
    const trimmed = name.trim();
    if (trimmed.length < 1 || trimmed.length > 50) {
      throw new Error('Name must be 1 to 50 characters.');
    }
    const identity = await nativeOutbox.createIdentity();
    this.identity = identity;
    const profile: LocalProfile = {
      name: trimmed,
      localPhotoUri: localPhotoUri ? keepPhoto(localPhotoUri) : null,
    };
    await this.saveProfileLocal(profile);
    return { identity, profile };
  }

  /**
   * Restore an identity from a recovery code (which may carry "@addr1,addr2").
   * Returns any host addresses carried by the code.
   */
  public async restoreIdentityFromCode(rawInput: string): Promise<{
    identity: nativeOutbox.Identity;
    addresses: string[];
  }> {
    const { code, addresses } = parseRecoveryCodeInput(rawInput);
    if (!code) {
      throw new GroupApiError({
        status: 0,
        code: 'bad_code',
        message: 'Enter a recovery code.',
      });
    }
    const identity = await nativeOutbox.restoreIdentity(rawInput.trim());
    this.identity = identity;
    // Groups and name of whoever used this phone before don't belong to this person
    this.profile = null;
    await AsyncStorage.removeItem(LOCAL_PROFILE_KEY);
    await localDb.clearAllGroupData();
    await groupPrefsService.clearAllGroupPrefs();
    this.emit();
    return { identity, addresses };
  }

  /** Servers to ask for the person's groups after restoring a code: those it names, and their own. */
  public async getHostsAfterRestore(addresses: string[]): Promise<HostRef[]> {
    const [found] = await Promise.all([
      addresses.length > 0 ? nativeOutbox.findHosts(addresses).catch(() => []) : [],
      this.refreshServerHostInfo().catch(() => null),
    ]);
    const own = this.getOwnServerRef();
    return own ? [{ id: own.id, address: own.url }, ...found.filter(h => h.id !== own.id)] : found;
  }

  /** Take back the name that the person's groups know them by. Returns whether there was one. */
  public async adoptProfileFromGroups(): Promise<boolean> {
    const me = this.identity?.id;
    for (const group of await localDb.getGroups()) {
      const name = group.members.find(m => m.id === me)?.name;
      if (name) {
        await this.saveProfileLocal({ name, localPhotoUri: null, photoUnknown: true });
        return true;
      }
    }
    return false;
  }

  /**
   * The recovery code, followed by up to 3 addresses that together know as many
   * of the person's groups as possible. Those on a home network only work there, so they
   * come after equally good ones.
   */
  public async getRecoveryCode(): Promise<string> {
    const code = await nativeOutbox.getRecoveryCode();
    const known = new Map<string, Set<string>>();
    for (const group of await localDb.getGroups()) {
      for (const { address } of group.hosts) {
        if (!address) continue;
        known.set(address, (known.get(address) ?? new Set()).add(group.id));
      }
    }
    const chosen: string[] = [];
    const covered = new Set<string>();
    while (chosen.length < 3) {
      const gain = (ids: Set<string>) => [...ids].filter(id => !covered.has(id)).length;
      const local = (address: string) => Number(isLocalOrPrivateAddress(address));
      const best = [...known.entries()].sort(
        (a, b) => gain(b[1]) - gain(a[1]) || local(a[0]) - local(b[0]),
      )[0];
      if (!best || gain(best[1]) === 0) break;
      chosen.push(best[0]);
      best[1].forEach(id => covered.add(id));
    }
    return chosen.length > 0 ? `${code}@${chosen.join(',')}` : code;
  }

  /**
   * Update the user's name and/or photo across every group they are in.
   * Groups without a reachable host get it later (sendPendingProfile).
   */
  public async updateProfile(params: {
    name: string;
    /** A newly picked photo, null to remove it, undefined to leave it as it is. */
    photoUri?: string | null;
  }): Promise<{ failedGroups: string[] }> {
    const trimmed = params.name.trim();
    if (trimmed.length < 1 || trimmed.length > 50) {
      throw new Error('Name must be 1 to 50 characters.');
    }
    await this.load();
    const prev = this.profile;
    const groups = await localDb.getGroups();
    const next: LocalProfile = {
      name: trimmed,
      localPhotoUri: prev?.localPhotoUri ?? null,
      photoUnknown: params.photoUri === undefined && Boolean(prev?.photoUnknown),
      pending: groups.map(g => g.id),
    };
    if (params.photoUri !== undefined) {
      next.localPhotoUri = params.photoUri ? keepPhoto(params.photoUri) : null;
      dropPhoto(prev?.localPhotoUri);
    }
    await this.saveProfileLocal(next);
    await this.sendPendingProfile();
    const pending = new Set(this.profile?.pending);
    return { failedGroups: groups.filter(g => pending.has(g.id)).map(g => g.name) };
  }

  private profileSending: Promise<void> = Promise.resolve();

  /** Send name and photo to the groups that don't have them yet. */
  public sendPendingProfile(onlyGroupIds?: string[]): Promise<void> {
    const run = this.profileSending.then(async () => {
      await this.load();
      for (const groupId of this.profile?.pending ?? []) {
        if (onlyGroupIds && !onlyGroupIds.includes(groupId)) continue;
        const group = await localDb.getGroup(groupId);
        const sent = this.profile;
        if (!sent) return;
        if (group) {
          try {
            const hosts = await this.getOrderedHosts(group);
            const photo = sent.localPhotoUri
              ? (await groupApi.uploadGroupPhoto(hosts, sent.localPhotoUri)).hash
              : sent.photoUnknown
                ? (group.members.find(m => m.id === this.identity?.id)?.photo ?? null)
                : null;
            const rec = await groupApi.signProfile(groupId, sent.name, photo);
            await groupApi.sendRecords(hosts, [rec]);
          } catch {
            continue;
          }
        }
        const now: LocalProfile | null = this.profile;
        if (!now) return;
        // Changed again meanwhile: this group needs the newer one
        if (group && (now.name !== sent.name || now.localPhotoUri !== sent.localPhotoUri)) continue;
        await this.saveProfileLocal({ ...now, pending: now.pending?.filter(id => id !== groupId) });
      }
    });
    this.profileSending = run.catch(() => {});
    return run;
  }

  private async profileIsPendingFor(groupId: string): Promise<void> {
    if (!this.profile) return;
    const pending = new Set(this.profile.pending).add(groupId);
    await this.saveProfileLocal({ ...this.profile, pending: [...pending] });
  }

  /**
   * Send a `forget` record to one group or every group so hosts delete this
   * person's shares and profile up to now.
   */
  public async forgetShares(groupId?: string): Promise<{
    sentCount: number;
    failedGroups: string[];
  }> {
    const groups = groupId
      ? [await localDb.getGroup(groupId)].filter((g): g is LocalGroupRecord => g !== null)
      : await localDb.getGroups();
    const ownRef = this.getOwnServerRef();
    let sentCount = 0;
    const failedGroups: string[] = [];

    for (const g of groups) {
      const ordered = orderHostsForGroup(g.hosts, {
        ownServer: ownRef,
        lastWorkingHostId: g.last_working_host_id,
      });
      if (ordered.length === 0) {
        failedGroups.push(g.name);
        continue;
      }
      try {
        const rec = await groupApi.signForget(g.id);
        await groupApi.sendRecords(ordered, [rec]);
        sentCount += 1;
      } catch {
        failedGroups.push(g.name);
      }
    }
    return { sentCount, failedGroups };
  }

  /**
   * Remove identity from this phone: clears native key, local group DB, prefs, and profile.
   */
  public async removeIdentity(): Promise<void> {
    await nativeOutbox.removeIdentity();
    dropPhoto(this.profile?.localPhotoUri);
    this.identity = null;
    this.profile = null;
    await AsyncStorage.removeItem(LOCAL_PROFILE_KEY);
    await localDb.clearAllGroupData();
    await groupPrefsService.clearAllGroupPrefs();
    this.emit();
  }

  // ── Own server hosting state (/host) ───────────────────────────────

  public getOwnServerRef(): { id: string; url: string } | null {
    const cfg = apiService.getCurrentServerConfig();
    if (!cfg || !this.serverHostInfo?.id || cfg.url !== this.serverHostUrl) return null;
    return { id: this.serverHostInfo.id, url: cfg.url };
  }

  public getServerHostInfoSync(): ServerHostInfo | null {
    return this.serverHostInfo;
  }

  public getServerNeedsUpdateSync(): boolean {
    return this.serverNeedsUpdate;
  }

  /**
   * Fetch GET /host from the user's own server (if configured).
   * Sets `serverNeedsUpdate = true` when an older server answers 404.
   */
  public async refreshServerHostInfo(timeoutMs = 8000): Promise<ServerHostInfo | null> {
    await this.load();
    const cfg = apiService.getCurrentServerConfig();
    if (cfg?.url !== this.serverHostUrl) {
      this.serverHostInfo = null;
      this.serverHostUrl = null;
      groupPrefsService.setOwnServerHostId(null);
    }
    if (!cfg) {
      this.serverNeedsUpdate = false;
      this.emit();
      return null;
    }
    try {
      const info = await apiService.getHostInfo(timeoutMs);
      this.serverHostInfo = info;
      this.serverHostUrl = cfg.url;
      this.serverNeedsUpdate = false;
      groupPrefsService.setOwnServerHostId(info.id);
      await AsyncStorage.setItem(SERVER_HOST_KEY, JSON.stringify({ url: cfg.url, info }));
      this.emit();
      return info;
    } catch (err) {
      const kind = classifyServerHostError(err);
      if (kind === 'needs_update') {
        this.serverHostInfo = null;
        this.serverNeedsUpdate = true;
        this.emit();
        return null;
      }
      throw err;
    }
  }

  // ── Group creation & management ────────────────────────────────────

  /**
   * Create a new group hosted on the user's own server:
   *   1. Sign first charter (groupId '')
   *   2. POST /host/proof
   *   3. Sign profile and host records
   *   4. PUT /host/groups/{id}
   */
  public async createGroup(name: string): Promise<LocalGroupRecord> {
    const trimmed = name.trim();
    if (trimmed.length < 1 || trimmed.length > 50) {
      throw new Error('Group name must be 1 to 50 characters.');
    }
    const cfg = apiService.getCurrentServerConfig();
    if (!cfg) {
      throw new Error('Connect your own server first to create a group.');
    }
    const identity = await this.getIdentity();
    if (!identity) {
      throw new GroupApiError({
        status: 0,
        code: 'no_identity',
        message: 'Set up your profile first.',
      });
    }
    const myName = this.requireName();

    // Ensure we know our server's host ID (also detects older servers returning 404)
    const hostInfo = await this.refreshServerHostInfo();
    if (!hostInfo) {
      throw new Error('Update your server to create and host groups.');
    }

    const charterData = buildFirstCharter({
      ownerId: identity.id,
      name: trimmed,
      nonce: (await nativeOutbox.newInvite()).secret, // 16 random bytes
    });
    const charterRec = await groupApi.signCharter('', charterData);
    const groupId = charterRec.id;

    const proofRes = await apiService.getHostProof(groupId, identity.id);

    // The photo follows, once there is a host to upload it to
    const profileRec = await groupApi.signProfile(groupId, myName, null);
    const hostRec = await groupApi.signHost(groupId, {
      server: proofRes.server,
      name: proofRes.name,
      address: proofRes.address ?? null,
      on: true,
      proof: proofRes.proof,
    });

    await apiService.startHostingGroup(groupId, {
      records: [
        { p: charterRec.p, s: charterRec.s },
        { p: profileRec.p, s: profileRec.s },
        { p: hostRec.p, s: hostRec.s },
      ],
      peers: [],
    });

    const now = Date.now();
    const newGroup: LocalGroupRecord = {
      id: groupId,
      name: trimmed,
      photo: null,
      owner: identity.id,
      version: 1,
      epoch: 1,
      created_at: now,
      members: [{ id: identity.id, name: myName, photo: null, joined_at: now }],
      hosts: [
        {
          id: proofRes.server,
          name: proofRes.name,
          address: proofRes.address ?? null,
          person: identity.id,
        },
      ],
      invites: [],
      base: {
        prev: groupId,
        members: [identity.id],
        past: {},
        next: { members: [identity.id], past: {} },
      },
      last_working_host_id: proofRes.server,
      last_synced_at: now,
      unreachable: false,
    };

    await localDb.upsertGroup(newGroup);
    await groupPrefsService.syncNativeGroups();
    await groupPrefsService.publishShareTargets();

    this.sendPhotoTo(groupId);
    this.refreshServerHostInfo().catch(() => {});
    return newGroup;
  }

  private requireName(): string {
    if (!this.profile?.name) {
      throw new GroupApiError({ status: 0, code: 'no_identity', message: 'Set up your profile first.' });
    }
    return this.profile.name;
  }

  /** After creating or joining, which send the name only. */
  private sendPhotoTo(groupId: string): void {
    if (!this.profile?.localPhotoUri) return;
    this.profileIsPendingFor(groupId)
      .then(() => this.sendPendingProfile([groupId]))
      .catch(() => {});
  }

  /**
   * Turn hosting ON for an existing group on the person's own server.
   */
  public async startHostingGroup(group: LocalGroupRecord): Promise<GroupHost> {
    const cfg = apiService.getCurrentServerConfig();
    if (!cfg) {
      throw new Error('Connect your own server first.');
    }
    const identity = await this.getIdentity();
    if (!identity) {
      throw new GroupApiError({
        status: 0,
        code: 'no_identity',
        message: 'Set up your profile first.',
      });
    }
    const hostInfo = await this.refreshServerHostInfo();
    if (!hostInfo) {
      throw new Error('Update your server to host groups.');
    }

    const proofRes = await apiService.getHostProof(group.id, identity.id);
    const hostRec = await groupApi.signHost(group.id, {
      server: proofRes.server,
      name: proofRes.name,
      address: proofRes.address ?? null,
      on: true,
      proof: proofRes.proof,
    });

    const peers = group.hosts
      .filter(h => h.id !== proofRes.server && h.address)
      .map(h => ({ id: h.id, address: h.address }));

    await apiService.startHostingGroup(group.id, {
      records: [{ p: hostRec.p, s: hostRec.s }],
      peers,
    });

    // Also inform existing reachable hosts about our new host record
    const otherHosts = orderHostsForGroup(group.hosts, {
      excludeIds: new Set([proofRes.server]),
    });
    if (otherHosts.length > 0) {
      await groupApi.sendRecords(otherHosts, [hostRec]).catch(() => {});
    }

    const addedHost: GroupHost = {
      id: proofRes.server,
      name: proofRes.name,
      address: proofRes.address ?? null,
      person: identity.id,
    };
    const nextHosts = [
      ...group.hosts.filter(h => !(h.id === proofRes.server && h.person === identity.id)),
      addedHost,
    ];
    await localDb.upsertGroup({ ...group, hosts: nextHosts, last_working_host_id: proofRes.server });
    await groupPrefsService.syncNativeGroups();
    this.refreshServerHostInfo().catch(() => {});
    return addedHost;
  }

  /**
   * Turn hosting OFF for a group on the person's own server:
   * sign `host` with `on: false` first, send to the group, then DELETE /host/groups/{id}.
   */
  public async stopHostingGroup(group: LocalGroupRecord, force = false): Promise<void> {
    const cfg = apiService.getCurrentServerConfig();
    if (!cfg) throw new Error('Connect your own server first.');
    const identity = await this.getIdentity();
    if (!identity) {
      throw new GroupApiError({
        status: 0,
        code: 'no_identity',
        message: 'Set up your profile first.',
      });
    }
    const hostInfo = await this.refreshServerHostInfo();
    if (!hostInfo) {
      throw new Error('Update your server to manage group hosting.');
    }

    const proofRes = await apiService.getHostProof(group.id, identity.id);
    const hostRec = await groupApi.signHost(group.id, {
      server: proofRes.server,
      name: proofRes.name,
      address: proofRes.address ?? null,
      on: false,
      proof: proofRes.proof,
    });

    const ordered = orderHostsForGroup(group.hosts, {
      ownServer: { id: hostInfo.id, url: cfg.url },
      lastWorkingHostId: group.last_working_host_id,
    });
    if (ordered.length > 0) {
      await groupApi.sendRecords(ordered, [hostRec]);
    }
    await apiService.stopHostingGroup(group.id, force);

    const nextHosts = group.hosts.filter(h => !(h.id === hostInfo.id && h.person === identity.id));
    await localDb.upsertGroup({ ...group, hosts: nextHosts });
    await groupPrefsService.syncNativeGroups();
    this.refreshServerHostInfo().catch(() => {});
  }

  public async getOrderedHosts(group: LocalGroupRecord): Promise<HostRef[]> {
    return this.hostsOf(group);
  }

  /** The group's hosts with the address this phone uses for each, the person's own server first. */
  public hostsOf(group: LocalGroupRecord): HostRef[] {
    return orderHostsForGroup(group.hosts, {
      ownServer: this.getOwnServerRef(),
      lastWorkingHostId: group.last_working_host_id,
    });
  }

  public async submitCharterUpdate(params: {
    group: LocalGroupRecord;
    name?: string;
    photo?: string | null;
    owner?: string;
    deleted?: boolean;
    removeMemberId?: string;
  }): Promise<Group> {
    // Someone's own server isn't asked to pass on that they were removed
    const hostsLeft = params.removeMemberId
      ? params.group.hosts.filter(h => h.person !== params.removeMemberId)
      : params.group.hosts;
    if (hostsLeft.length === 0) {
      throw new Error('Only their server hosts this group. Let someone else host it first.');
    }
    const charterData = buildNextCharter(params);
    const rec = await groupApi.signCharter(params.group.id, charterData);
    const hosts = await this.getOrderedHosts({ ...params.group, hosts: hostsLeft });
    const { hostId } = await groupApi.sendRecords(hosts, [rec]);
    await localDb.setGroupLastWorkingHost(params.group.id, hostId);

    if (params.deleted) {
      await localDb.deleteGroup(params.group.id, charterData.version);
      await groupPrefsService.removeGroupPref(params.group.id);
      return { ...params.group, version: charterData.version };
    }

    const updated: LocalGroupRecord = {
      ...params.group,
      name: charterData.name,
      photo: charterData.photo,
      owner: charterData.owner,
      version: charterData.version,
      epoch: charterData.epoch,
      members: params.removeMemberId
        ? params.group.members.filter(m => m.id !== params.removeMemberId)
        : params.group.members,
      hosts: hostsLeft,
      invites: params.removeMemberId ? [] : params.group.invites,
      base:
        charterData.owner === params.group.owner
          ? {
              prev: rec.id,
              members: charterData.members,
              past: charterData.past,
              next: params.removeMemberId
                ? { members: charterData.members, past: charterData.past }
                : params.group.base!.next,
            }
          : null,
      last_working_host_id: hostId,
    };
    await localDb.upsertGroup(updated);
    await groupPrefsService.syncNativeGroups();
    await groupPrefsService.publishShareTargets();
    return updated;
  }

  public async createInviteLink(group: LocalGroupRecord): Promise<{
    key: string;
    link: string;
    secret: string;
    expires: number;
  }> {
    if (selectInviteHosts(group.hosts).length === 0) {
      throw new Error('Friends need an address to reach this group. Set one in Settings, Server hosting.');
    }
    const { secret, key } = await nativeOutbox.newInvite();
    const expires = Date.now() + INVITE_TTL_MS;
    const rec = await groupApi.signInvite(group.id, {
      key,
      to: null,
      epoch: group.epoch,
      expires,
    });
    const hosts = await this.getOrderedHosts(group);
    const { hostId } = await groupApi.sendRecords(hosts, [rec]);
    await localDb.setGroupLastWorkingHost(group.id, hostId);
    await this.rememberInvite(group.id, { key, to: null, expires });

    const { link } = buildInviteLink({
      groupId: group.id,
      inviteSecret: secret,
      hosts: group.hosts,
      preferredHostId: hostId,
    });
    return { key, link, secret, expires };
  }

  public async cancelInvite(group: LocalGroupRecord, inviteKey: string): Promise<void> {
    const rec = await groupApi.signCancelInvite(group.id, inviteKey);
    const hosts = await this.getOrderedHosts(group);
    const { hostId } = await groupApi.sendRecords(hosts, [rec]);
    await localDb.setGroupLastWorkingHost(group.id, hostId);
    await localDb.changeGroupInvites(group.id, list => list.filter(i => i.key !== inviteKey));
  }

  private async rememberInvite(groupId: string, invite: Omit<GroupInvite, 'by'>): Promise<void> {
    const me = await this.getIdentity();
    if (!me) return;
    await localDb.changeGroupInvites(groupId, list => [
      ...list.filter(i => i.key !== invite.key),
      { ...invite, by: me.id },
    ]);
  }

  /**
   * Ask someone from a common group to join `targetGroup`:
   *   1. Sign `invite` with `to` in `targetGroup`
   *   2. Sign `ask` in `commonGroup`
   */
  public async askPersonToJoin(params: {
    targetGroup: LocalGroupRecord;
    commonGroup: LocalGroupRecord;
    toPersonId: string;
  }): Promise<void> {
    const { key } = await nativeOutbox.newInvite();
    const expires = Date.now() + INVITE_TTL_MS;
    const inviteHosts = selectInviteHosts(params.targetGroup.hosts, params.targetGroup.last_working_host_id).map(
      ([id, address]) => ({ id, address }),
    );
    if (inviteHosts.length === 0) {
      throw new Error('This group needs at least one host with a reachable address before inviting people.');
    }

    const inviteRec = await groupApi.signInvite(params.targetGroup.id, {
      key,
      to: params.toPersonId,
      epoch: params.targetGroup.epoch,
      expires,
    });
    const targetHosts = await this.getOrderedHosts(params.targetGroup);
    await groupApi.sendRecords(targetHosts, [inviteRec]);
    await this.rememberInvite(params.targetGroup.id, { key, to: params.toPersonId, expires });

    const askRec = await groupApi.signAsk(params.commonGroup.id, {
      to: params.toPersonId,
      group: params.targetGroup.id,
      name: params.targetGroup.name,
      key,
      hosts: inviteHosts,
      expires,
    });
    const commonHosts = await this.getOrderedHosts(params.commonGroup);
    await groupApi.sendRecords(commonHosts, [askRec]);
  }

  /** Join with the secret in an invite link. */
  public async joinByInviteSecret(params: {
    groupId: string;
    inviteSecret: string;
    hosts: HostRef[];
    preview: { name: string; photo: string | null; hosts: GroupHost[] };
  }): Promise<void> {
    const { key, proof } = await nativeOutbox.joinProof(params.inviteSecret, params.groupId);
    await this.join(params.groupId, key, proof, params.hosts, params.preview);
  }

  /** Accept a request, which names an invite made for this person, so no proof is needed. */
  public async acceptAsk(ask: GroupAsk): Promise<void> {
    await this.join(ask.group, ask.key, null, ask.hosts, {
      name: ask.name,
      photo: null,
      hosts: ask.hosts.map(h => ({ ...h, name: '', person: '' })),
    });
    await localDb.deleteAsk(ask.id);
  }

  private async join(
    groupId: string,
    key: string,
    proof: string | null,
    hosts: HostRef[],
    preview: { name: string; photo: string | null; hosts: GroupHost[] },
  ): Promise<void> {
    await this.getIdentity();
    const myName = this.requireName();
    const joinRec = await groupApi.signJoin(groupId, key, proof);
    const profileRec = await groupApi.signProfile(groupId, myName, null);
    let hostId: string;
    try {
      ({ hostId } = await groupApi.sendRecords(hosts, [joinRec, profileRec]));
    } catch (err) {
      if (err instanceof GroupApiError && ['invalid', 'stale', 'not_here'].includes(err.code)) {
        throw new GroupApiError({ status: 422, code: 'invite_invalid', message: 'This invite no longer works.' });
      }
      throw err;
    }

    // Enough for the next sync to know whom to ask; version 0 is older than any real one
    await localDb.clearGroupOut(groupId);
    await localDb.upsertGroup({
      id: groupId,
      name: preview.name,
      photo: preview.photo,
      owner: '',
      version: 0,
      epoch: 1,
      created_at: Date.now(),
      members: [],
      hosts: preview.hosts,
      invites: [],
      base: null,
      last_working_host_id: hostId,
      last_synced_at: null,
      unreachable: false,
    });
    this.sendPhotoTo(groupId);
  }

  /**
   * Update an existing group's hosts from an invite link without re-joining.
   */
  public async updateGroupHostsFromInvite(
    groupId: string,
    inviteHosts: HostRef[],
  ): Promise<{ updated: boolean; group: LocalGroupRecord | null }> {
    const existing = await localDb.getGroup(groupId);
    if (!existing) return { updated: false, group: null };
    const merged = mergeHostsFromInvite(existing.hosts, inviteHosts);
    if (merged.changed) {
      const next: LocalGroupRecord = { ...existing, hosts: merged.hosts };
      await localDb.upsertGroup(next);
      await groupPrefsService.syncNativeGroups();
      return { updated: true, group: next };
    }
    return { updated: false, group: existing };
  }

  public async leaveGroup(group: LocalGroupRecord, alsoDeleteShares: boolean): Promise<void> {
    const hosts = await this.getOrderedHosts(group);
    const records: nativeOutbox.SignedRecord[] = [];
    if (alsoDeleteShares) {
      records.push(await groupApi.signForget(group.id));
    }
    records.push(await groupApi.signLeave(group.id));
    await groupApi.sendRecords(hosts, records);
    await this.dropGroup(group);
  }

  /** Forget a group on this phone only, for one that no host answers for any more. */
  public async dropGroup(group: LocalGroupRecord): Promise<void> {
    await localDb.deleteGroup(group.id, group.version);
    await groupPrefsService.removeGroupPref(group.id);
  }
}

const groupsService = new GroupsService();
export default groupsService;
