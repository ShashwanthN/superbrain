import React, { useState, useEffect, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
  RefreshControl,
  Modal,
  TextInput,
  KeyboardAvoidingView,
  StatusBar,
  Image,
  Linking,
  Switch,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { NativeStackScreenProps } from '@react-navigation/native-stack';
import { RootStackParamList } from '../../App';
import { colors } from '../theme/colors';
import groupsService from '../services/groups';
import * as groupApi from '../services/groupApi';
import localDb from '../services/localDb';
import apiService from '../services/api';
import groupSyncService from '../services/groupSync';
import groupPrefsService from '../services/groupPrefs';
import outboxBridge from '../services/outboxBridge';
import postsCache from '../services/postsCache';
import * as nativeOutbox from '../services/nativeOutbox';
import {
  displayHost,
  isLocalOrPrivateAddress,
  isSafeGroupBlobUrl,
  resolveGroupBlobUrl,
} from '../services/groupAddress';
import {
  formatAnalysedBy,
  formatPostSharers,
  isSafeOpenUrl,
} from '../services/groupLogic';
import { parseLink } from '../services/linkId';
import { GroupMember, GroupPost, LocalGroupRecord } from '../services/groupTypes';
import {
  formatClockTime,
  formatGroupError,
  isOtherHostsUnreachable,
  formatRelativeTime,
  pickGroupPhoto,
} from '../services/groupFormat';
import { Post } from '../types';
import GroupAvatar from '../components/GroupAvatar';
import ConfirmDialog from '../components/ConfirmDialog';
import CustomToast from '../components/CustomToast';

type Props = NativeStackScreenProps<RootStackParamList, 'GroupDetail'>;

const POSTS_PER_PAGE = 30;

const GroupDetailScreen = ({ navigation, route }: Props) => {
  const { groupId } = route.params;

  const [group, setGroup] = useState<LocalGroupRecord | null>(null);
  const [posts, setPosts] = useState<GroupPost[]>([]);
  const [myId, setMyId] = useState<string | null>(null);
  const [hasServer, setHasServer] = useState(false);
  const [ownServerId, setOwnServerId] = useState<string | null>(null);

  const [isPinned, setIsPinned] = useState(false);
  const [isMuted, setIsMuted] = useState(false);

  const [visiblePosts, setVisiblePosts] = useState(POSTS_PER_PAGE);
  const [selectedPost, setSelectedPost] = useState<GroupPost | null>(null);
  const [savingToBrainId, setSavingToBrainId] = useState<string | null>(null);
  const [retryingLinkId, setRetryingLinkId] = useState<string | null>(null);
  const [removePostTarget, setRemovePostTarget] = useState<GroupPost | null>(null);

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [unreachable, setUnreachable] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [showRenameModal, setShowRenameModal] = useState(false);
  const [renameText, setRenameText] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);

  const [uploadingPhoto, setUploadingPhoto] = useState(false);
  const [hostToggleBusy, setHostToggleBusy] = useState(false);
  const [showStopHostingConfirm, setShowStopHostingConfirm] = useState(false);
  const [otherHostsUnreachable, setOtherHostsUnreachable] = useState(false);

  const [removeTarget, setRemoveTarget] = useState<GroupMember | null>(null);
  const [handOverTarget, setHandOverTarget] = useState<GroupMember | null>(null);
  const [showLeaveModal, setShowLeaveModal] = useState(false);
  const [alsoDeleteShares, setAlsoDeleteShares] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [showDropConfirm, setShowDropConfirm] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);

  const [toast, setToast] = useState({
    visible: false,
    message: '',
    type: 'info' as 'success' | 'error' | 'warning' | 'info',
  });

  const busyRef = useRef(false);

  const showToast = (message: string, type: 'success' | 'error' | 'warning' | 'info') => {
    setToast({ visible: true, message, type });
  };

  const loadData = async (isRefresh = false) => {
    try {
      if (isRefresh) setRefreshing(true);
      setLoadError(null);

      const [identity, cachedGroup, cachedPosts, groupPref] = await Promise.all([
        groupsService.getIdentity(),
        localDb.getGroup(groupId),
        localDb.getGroupPosts(groupId),
        groupPrefsService.getGroupPref(groupId),
      ]);

      setMyId(identity?.id ?? null);
      setHasServer(Boolean(apiService.getCurrentServerConfig()));
      setOwnServerId(groupsService.getServerHostInfoSync()?.id ?? null);
      setIsPinned(Boolean(groupPref.pinned));
      setIsMuted(Boolean(groupPref.muted));

      if (cachedGroup) {
        setGroup(cachedGroup);
        setUnreachable(cachedGroup.unreachable);
        setLoading(false);
      }
      setPosts(cachedPosts);

      // Refresh own server host ID quietly if server is configured
      if (apiService.getCurrentServerConfig() && !groupsService.getServerHostInfoSync()) {
        groupsService
          .refreshServerHostInfo(4000)
          .then(info => setOwnServerId(info?.id ?? null))
          .catch(() => {});
      }

      // Sync group from its hosts
      const summary = await groupSyncService.syncGroups([groupId]);
      if (summary.removedGroupIds.includes(groupId)) {
        setGroup(null);
        setPosts([]);
        setLoadError('This group is no longer available.');
        return;
      }

      const [freshGroup, freshPosts] = await Promise.all([
        localDb.getGroup(groupId),
        localDb.getGroupPosts(groupId),
      ]);

      if (!freshGroup) {
        setGroup(null);
        setPosts([]);
        setLoadError('This group is no longer available.');
        return;
      }

      setGroup(freshGroup);
      setPosts(freshPosts);
      setUnreachable(
        freshGroup.unreachable || summary.unreachableGroupIds.includes(groupId),
      );
      setSelectedPost(prev =>
        prev ? freshPosts.find(p => p.link_id === prev.link_id) ?? null : null,
      );
    } catch (err) {
      setLoadError(formatGroupError(err, 'Could not load this group.'));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  };

  useEffect(() => {
    loadData(false);
    const unsub = navigation.addListener('focus', () => {
      loadData(false);
    });
    return unsub;
  }, [navigation, groupId]);

  const isOwner = Boolean(group && myId && group.owner === myId);
  const memberNamesById: Record<string, string> = {};
  if (group) {
    for (const m of group.members) {
      memberNamesById[m.id] = m.name;
    }
  }

  const isMyServerHosting = Boolean(
    group && ownServerId && group.hosts.some(h => h.id === ownServerId && (!myId || h.person === myId)),
  );

  const isMyServerLastReachableHost = (() => {
    if (!group || !ownServerId) return false;
    const myHost = group.hosts.find(h => h.id === ownServerId && Boolean(h.address));
    if (!myHost) return false;
    const otherReachable = group.hosts.filter(h => h.id !== ownServerId && Boolean(h.address));
    return otherReachable.length === 0;
  })();

  const handleToggleHosting = async (next: boolean) => {
    if (!group || hostToggleBusy) return;
    if (!next) {
      setShowStopHostingConfirm(true);
      return;
    }
    setHostToggleBusy(true);
    try {
      const added = await groupsService.startHostingGroup(group);
      setOwnServerId(added.id);
      const fresh = await localDb.getGroup(groupId);
      if (fresh) setGroup(fresh);
      showToast('Your server is now hosting this group.', 'success');
    } catch (err) {
      showToast(formatGroupError(err, 'Could not start hosting this group.'), 'error');
    } finally {
      setHostToggleBusy(false);
    }
  };

  const closeStopHosting = () => {
    setShowStopHostingConfirm(false);
    setOtherHostsUnreachable(false);
  };

  const cancelStopHosting = () => {
    const stopped = otherHostsUnreachable; // the server was already told, so host again
    closeStopHosting();
    if (stopped) handleToggleHosting(true);
  };

  const confirmStopHosting = async () => {
    if (!group || hostToggleBusy) return;
    setHostToggleBusy(true);
    try {
      await groupsService.stopHostingGroup(group, otherHostsUnreachable);
      closeStopHosting();
      const fresh = await localDb.getGroup(groupId);
      if (fresh) setGroup(fresh);
      showToast('Stopped hosting this group.', 'info');
    } catch (err) {
      if (isOtherHostsUnreachable(err) && !otherHostsUnreachable) {
        setOtherHostsUnreachable(true);  // the dialog stays and offers to stop anyway
        return;
      }
      closeStopHosting();
      showToast(formatGroupError(err, 'Could not stop hosting this group.'), 'error');
    } finally {
      setHostToggleBusy(false);
    }
  };

  const handleRename = async () => {
    if (busyRef.current || !group) return;
    const trimmed = renameText.trim();
    if (trimmed.length < 1 || trimmed.length > 50) {
      setRenameError('Group name must be 1 to 50 characters.');
      return;
    }
    busyRef.current = true;
    setRenaming(true);
    setRenameError(null);
    try {
      await groupsService.submitCharterUpdate({ group, name: trimmed });
      const fresh = await localDb.getGroup(groupId);
      if (fresh) setGroup(fresh);
      setShowRenameModal(false);
      showToast('Group renamed.', 'success');
    } catch (err) {
      setRenameError(formatGroupError(err, 'Could not rename group.'));
    } finally {
      setRenaming(false);
      busyRef.current = false;
    }
  };

  const handlePickPhoto = async () => {
    if (busyRef.current || !group) return;
    try {
      const picked = await pickGroupPhoto();
      if (!picked) return;
      busyRef.current = true;
      setUploadingPhoto(true);
      const hosts = await groupsService.getOrderedHosts(group);
      const { hash } = await groupApi.uploadGroupPhoto(hosts, picked.uri);
      await groupsService.submitCharterUpdate({ group, photo: hash });
      const fresh = await localDb.getGroup(groupId);
      if (fresh) setGroup(fresh);
      showToast('Group photo updated.', 'success');
    } catch (err) {
      showToast(formatGroupError(err, 'Could not update photo.'), 'error');
    } finally {
      setUploadingPhoto(false);
      busyRef.current = false;
    }
  };

  const handleRemovePhoto = async () => {
    if (busyRef.current || !group) return;
    busyRef.current = true;
    setUploadingPhoto(true);
    try {
      await groupsService.submitCharterUpdate({ group, photo: null });
      const fresh = await localDb.getGroup(groupId);
      if (fresh) setGroup(fresh);
      showToast('Group photo removed.', 'success');
    } catch (err) {
      showToast(formatGroupError(err, 'Could not remove photo.'), 'error');
    } finally {
      setUploadingPhoto(false);
      busyRef.current = false;
    }
  };

  const confirmRemoveMember = async () => {
    if (!removeTarget || !group || busyRef.current) return;
    busyRef.current = true;
    setActionBusy(true);
    try {
      await groupsService.submitCharterUpdate({ group, removeMemberId: removeTarget.id });
      const fresh = await localDb.getGroup(groupId);
      if (fresh) setGroup(fresh);
      setRemoveTarget(null);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      showToast('Member removed. All invite links stopped working.', 'success');
    } catch (err) {
      showToast(formatGroupError(err, 'Could not remove member.'), 'error');
    } finally {
      setActionBusy(false);
      busyRef.current = false;
    }
  };

  const confirmHandOver = async () => {
    if (!handOverTarget || !group || busyRef.current) return;
    busyRef.current = true;
    setActionBusy(true);
    try {
      await groupsService.submitCharterUpdate({ group, owner: handOverTarget.id });
      const fresh = await localDb.getGroup(groupId);
      if (fresh) setGroup(fresh);
      setHandOverTarget(null);
      showToast(`${handOverTarget.name} is now the owner.`, 'success');
    } catch (err) {
      showToast(formatGroupError(err, 'Could not hand over group.'), 'error');
    } finally {
      setActionBusy(false);
      busyRef.current = false;
    }
  };

  const confirmDropGroup = async () => {
    if (!group || busyRef.current) return;
    busyRef.current = true;
    try {
      await groupsService.dropGroup(group);
      setShowDropConfirm(false);
      navigation.goBack();
    } finally {
      busyRef.current = false;
    }
  };

  const confirmLeaveGroup = async () => {
    if (!group || busyRef.current) return;
    busyRef.current = true;
    setActionBusy(true);
    try {
      await groupsService.leaveGroup(group, alsoDeleteShares);
      setShowLeaveModal(false);
      navigation.goBack();
    } catch (err) {
      setShowLeaveModal(false);
      showToast(formatGroupError(err, 'Could not leave group.'), 'error');
    } finally {
      setActionBusy(false);
      busyRef.current = false;
    }
  };

  const confirmDeleteGroup = async () => {
    if (!group || busyRef.current) return;
    busyRef.current = true;
    setActionBusy(true);
    try {
      await groupsService.submitCharterUpdate({ group, deleted: true });
      setShowDeleteConfirm(false);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      navigation.goBack();
    } catch (err) {
      setShowDeleteConfirm(false);
      showToast(formatGroupError(err, 'Could not delete group.'), 'error');
    } finally {
      setActionBusy(false);
      busyRef.current = false;
    }
  };

  const handleTogglePin = async (next: boolean) => {
    setIsPinned(next);
    await groupPrefsService.setPinned(groupId, next);
    showToast(next ? 'Pinned to quick groups.' : 'Unpinned.', 'info');
  };

  const handleToggleMute = async (next: boolean) => {
    setIsMuted(next);
    await groupPrefsService.setMuted(groupId, next);
    showToast(next ? 'Alerts muted for this group.' : 'Alerts turned on.', 'info');
  };

  const handleRetryPost = async (post: GroupPost) => {
    if (!group || retryingLinkId) return;
    setRetryingLinkId(post.link_id);
    try {
      const rec = await groupApi.signRetry(group.id, post.link_id);
      const hosts = await groupsService.getOrderedHosts(group);
      const { hostId } = await groupApi.sendRecords(hosts, [rec]);
      await localDb.setGroupLastWorkingHost(group.id, hostId);
      const updated: GroupPost = { ...post, status: 'waiting' };
      await localDb.upsertGroupPost(updated);
      setPosts(prev => prev.map(p => (p.link_id === post.link_id ? updated : p)));
      setSelectedPost(prev => (prev?.link_id === post.link_id ? updated : prev));
      showToast('Retrying summary.', 'info');
    } catch (err) {
      showToast(formatGroupError(err, 'Could not retry this post.'), 'error');
    } finally {
      setRetryingLinkId(null);
    }
  };

  const handleOpenPostLink = async (post: GroupPost) => {
    if (!isSafeOpenUrl(post.url)) {
      showToast('Only web links (http or https) can be opened.', 'warning');
      return;
    }
    try {
      await Linking.openURL(post.url);
    } catch {
      showToast('Could not open link.', 'error');
    }
  };

  const thumbUrlFor = (hash: string | null): string | null => {
    if (!group || !hash) return null;
    const hosts = groupsService.hostsOf(group);
    const candidate = resolveGroupBlobUrl(hash, hosts, group.last_working_host_id);
    return isSafeGroupBlobUrl(candidate, hosts) ? candidate : null;
  };

  const handleSaveToBrain = async (post: GroupPost) => {
    if (savingToBrainId) return;
    const serverCfg = apiService.getCurrentServerConfig();
    if (!serverCfg) {
      showToast('Set up your server in Settings to save to your brain.', 'warning');
      return;
    }
    if (!isSafeOpenUrl(post.url)) {
      showToast("This link can't be saved.", 'error');
      return;
    }
    setSavingToBrainId(post.link_id);
    try {
      if (post.status === 'ready') {
        const safeThumb = thumbUrlFor(post.thumbnail);
        const result = await apiService.addToLibrary({
          url: post.url,
          title: post.title,
          summary: post.summary,
          tags: post.tags,
          category: post.category,
          content_type: post.content_type,
          thumbnail_url: safeThumb,
        });
        const localPost: Post = {
          shortcode: result.shortcode,
          url: post.url,
          username: memberNamesById[post.shares[0]?.person] || '',
          title: post.title || post.url,
          summary: post.summary || '',
          tags: post.tags || [],
          music: '',
          category: post.category || 'other',
          content_type: post.content_type,
          thumbnail: safeThumb || '',
          thumbnail_url: safeThumb || undefined,
          analyzed_at: new Date().toISOString(),
        };
        if (!(result.already_saved && (await localDb.getPost(result.shortcode)))) {
          await localDb.upsertPosts([localPost]);
        }
        showToast(
          result.already_saved ? 'Already in your brain.' : 'Saved to your brain.',
          result.already_saved ? 'info' : 'success',
        );
      } else {
        const parsed = parseLink(post.url);
        const shortcode = parsed.shortcode || post.link_id;
        const existingLocal = await localDb.getPost(shortcode);
        const hadBefore = existingLocal !== null;
        if (!hadBefore) {
          await postsCache.savePosts([
            {
              shortcode,
              url: post.url,
              username: '',
              title: post.title || post.url,
              summary: '',
              tags: [],
              music: '',
              category: 'other',
              content_type: post.content_type,
              processing: true,
            },
          ]);
        }
        await postsCache.removeFailed(shortcode);
        await postsCache.markAsAnalyzing(shortcode);

        if (nativeOutbox.isAvailable) {
          await outboxBridge.enqueueSave({
            url: post.url,
            shortcode,
            title: post.title || undefined,
            contentType: post.content_type,
            personal: true,
            hadBefore,
            groupIds: [],
          });
        } else {
          await postsCache.enqueuePendingAnalysis({
            url: post.url,
            shortcode,
            title: post.title || '',
            content_type: post.content_type,
            queuedAt: new Date().toISOString(),
          });
          postsCache.sendPendingAnalysis(shortcode);
        }
        showToast('Saved to your brain.', 'success');
      }
    } catch (err: any) {
      showToast(formatGroupError(err, 'Could not save to your brain.'), 'error');
    } finally {
      setSavingToBrainId(null);
    }
  };

  const canRemovePost = (post: GroupPost) => {
    if (isOwner) return true;
    return Boolean(myId && post.shares.some(s => s.person === myId));
  };

  const confirmRemovePost = async () => {
    if (!removePostTarget || !group || busyRef.current) return;
    busyRef.current = true;
    setActionBusy(true);
    try {
      const shareIds = isOwner
        ? removePostTarget.shares.map(s => s.id)
        : removePostTarget.shares.filter(s => s.person === myId).map(s => s.id);
      if (shareIds.length > 0) {
        const rec = await groupApi.signUndo(group.id, shareIds);
        const hosts = await groupsService.getOrderedHosts(group);
        await groupApi.sendRecords(hosts, [rec]);
        await localDb.addUndoneShares(group.id, shareIds);
      }
      setRemovePostTarget(null);
      setSelectedPost(null);
      await groupSyncService.syncGroups([group.id]).catch(() => {});
      const freshPosts = await localDb.getGroupPosts(group.id);
      setPosts(freshPosts);
      showToast(isOwner ? 'Post removed for everyone.' : 'Your share was removed.', 'success');
    } catch (err) {
      setRemovePostTarget(null);
      showToast(formatGroupError(err, 'Could not remove post.'), 'error');
    } finally {
      setActionBusy(false);
      busyRef.current = false;
    }
  };

  if (loading && !group) {
    return (
      <View style={styles.loadingContainer}>
        <ActivityIndicator size="large" color={colors.primary} />
      </View>
    );
  }

  const groupPhotoUrl = group ? thumbUrlFor(group.photo) : null;
  const offlineTime = formatClockTime(group?.last_synced_at);
  const offlineMessage = offlineTime
    ? `Nobody hosting this group is online. Showing what you had at ${offlineTime}.`
    : 'Nobody hosting this group is online.';

  return (
    <View style={styles.container}>
      <StatusBar barStyle="light-content" backgroundColor={colors.background} />
      <ScrollView
        contentContainerStyle={styles.content}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => loadData(true)}
            tintColor={colors.primary}
            colors={[colors.primary]}
          />
        }
      >
        <View style={styles.header}>
          <TouchableOpacity
            onPress={() => navigation.goBack()}
            style={styles.backButton}
            accessibilityRole="button"
            accessibilityLabel="Go back"
          >
            <Ionicons name="chevron-back" size={24} color={colors.text} />
          </TouchableOpacity>
          <View style={styles.headerTextWrap}>
            <Text style={styles.headerTitle} numberOfLines={1}>
              {group?.name || 'Group'}
            </Text>
          </View>
        </View>

        {unreachable && group && (
          <View style={styles.bannerWarning}>
            <Ionicons name="cloud-offline-outline" size={18} color={colors.warning} />
            <Text style={styles.bannerText}>{offlineMessage}</Text>
          </View>
        )}

        {loadError && (
          <View style={styles.bannerError}>
            <Ionicons name="alert-circle" size={18} color={colors.error} />
            <Text style={styles.bannerErrorText}>{loadError}</Text>
          </View>
        )}

        {group && (
          <>
            {/* Group header card */}
            <View style={styles.profileCard}>
              <GroupAvatar name={group.name} photoUrl={groupPhotoUrl} size={72} />
              <View style={styles.profileInfo}>
                <Text style={styles.groupName}>{group.name}</Text>
                <Text style={styles.groupMeta}>
                  {group.members.length} {group.members.length === 1 ? 'member' : 'members'}
                  {isOwner ? ' · You’re the owner' : ''}
                </Text>
                {isOwner && (
                  <View style={styles.ownerPhotoRow}>
                    <TouchableOpacity
                      style={styles.smallChip}
                      onPress={() => {
                        setRenameText(group.name);
                        setRenameError(null);
                        setShowRenameModal(true);
                      }}
                      accessibilityRole="button"
                      accessibilityLabel="Rename group"
                    >
                      <Ionicons name="pencil-outline" size={14} color={colors.primaryLight} />
                      <Text style={styles.smallChipText}>Rename</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={styles.smallChip}
                      onPress={handlePickPhoto}
                      disabled={uploadingPhoto}
                      accessibilityRole="button"
                      accessibilityLabel="Change group photo"
                    >
                      {uploadingPhoto ? (
                        <ActivityIndicator size="small" color={colors.primaryLight} />
                      ) : (
                        <>
                          <Ionicons name="image-outline" size={14} color={colors.primaryLight} />
                          <Text style={styles.smallChipText}>
                            {group.photo ? 'Change photo' : 'Photo'}
                          </Text>
                        </>
                      )}
                    </TouchableOpacity>
                    {group.photo && (
                      <TouchableOpacity
                        style={[styles.smallChip, styles.smallChipDanger]}
                        onPress={handleRemovePhoto}
                        disabled={uploadingPhoto}
                        accessibilityRole="button"
                        accessibilityLabel="Remove group photo"
                      >
                        <Text style={styles.smallChipDangerText}>Remove photo</Text>
                      </TouchableOpacity>
                    )}
                  </View>
                )}
              </View>
            </View>

            {/* Group feed */}
            <View style={styles.section}>
              <Text style={styles.sectionTitle}>
                Shared posts{posts.length > 0 ? ` (${posts.length})` : ''}
              </Text>
              {posts.length === 0 ? (
                <View style={styles.feedEmpty}>
                  <Ionicons name="albums-outline" size={22} color={colors.textMuted} />
                  <Text style={styles.feedEmptyText}>
                    No shared posts yet. Share a link to this group from any app.
                  </Text>
                </View>
              ) : (
                posts.slice(0, visiblePosts).map(post => {
                  const safeThumb = thumbUrlFor(post.thumbnail);
                  const firstShareTime = post.shares[0]?.t ?? post.updated;
                  return (
                    <TouchableOpacity
                      key={post.link_id}
                      style={styles.postCard}
                      onPress={() => setSelectedPost(post)}
                      activeOpacity={0.85}
                    >
                      <View style={styles.postRow}>
                        {safeThumb ? (
                          <Image
                            source={{ uri: safeThumb }}
                            style={styles.postThumb}
                            resizeMode="cover"
                          />
                        ) : (
                          <View style={[styles.postThumb, styles.postThumbFallback]}>
                            <Ionicons
                              name={
                                post.content_type === 'youtube'
                                  ? 'logo-youtube'
                                  : post.content_type === 'instagram'
                                    ? 'logo-instagram'
                                    : 'globe-outline'
                              }
                              size={22}
                              color={colors.textMuted}
                            />
                          </View>
                        )}
                        <View style={styles.postBody}>
                          <Text style={styles.postTitle} numberOfLines={2}>
                            {post.title || post.url}
                          </Text>
                          <Text style={styles.postMeta} numberOfLines={1}>
                            {formatPostSharers(post.shares, memberNamesById)}
                            {firstShareTime ? ` · ${formatRelativeTime(firstShareTime)}` : ''}
                          </Text>
                          {post.status === 'ready' && post.summary ? (
                            <Text style={styles.postSummary} numberOfLines={2}>
                              {post.summary}
                            </Text>
                          ) : post.status === 'waiting' ? (
                            <Text style={styles.postStatusWaiting}>Waiting for a summary</Text>
                          ) : post.status === 'failed' ? (
                            <View style={styles.postFailedRow}>
                              <Text style={styles.postStatusFailed}>Couldn't summarise</Text>
                              <TouchableOpacity
                                style={styles.retryChip}
                                onPress={() => handleRetryPost(post)}
                                disabled={retryingLinkId === post.link_id}
                              >
                                {retryingLinkId === post.link_id ? (
                                  <ActivityIndicator size="small" color={colors.primaryLight} />
                                ) : (
                                  <Text style={styles.retryChipText}>Try again</Text>
                                )}
                              </TouchableOpacity>
                            </View>
                          ) : null}
                        </View>
                      </View>
                    </TouchableOpacity>
                  );
                })
              )}
              {posts.length > visiblePosts && (
                <TouchableOpacity
                  style={styles.detailSecondaryBtn}
                  onPress={() => setVisiblePosts(n => n + POSTS_PER_PAGE)}
                  accessibilityRole="button"
                >
                  <Text style={styles.detailSecondaryText}>Show older posts</Text>
                </TouchableOpacity>
              )}
            </View>

            {/* Quick preferences */}
            <View style={styles.prefsCard}>
              <View style={styles.prefRow}>
                <View style={styles.prefTextWrap}>
                  <Text style={styles.prefTitle}>Pin group</Text>
                  <Text style={styles.prefSubtitle}>Keep in quick share and the share sheet</Text>
                </View>
                <Switch
                  value={isPinned}
                  onValueChange={handleTogglePin}
                  trackColor={{ false: colors.border, true: colors.primary }}
                  thumbColor="#fff"
                  accessibilityLabel="Pin group"
                />
              </View>
              <View style={styles.prefDivider} />
              <View style={styles.prefRow}>
                <View style={styles.prefTextWrap}>
                  <Text style={styles.prefTitle}>Mute alerts</Text>
                  <Text style={styles.prefSubtitle}>Stop notifications for new posts</Text>
                </View>
                <Switch
                  value={isMuted}
                  onValueChange={handleToggleMute}
                  trackColor={{ false: colors.border, true: colors.primary }}
                  thumbColor="#fff"
                  accessibilityLabel="Mute alerts"
                />
              </View>
            </View>

            {/* Add people button */}
            <TouchableOpacity
              style={styles.addPeopleButton}
              onPress={() =>
                navigation.navigate('AddPeople', {
                  groupId,
                  groupName: group.name,
                })
              }
              accessibilityRole="button"
            >
              <Ionicons name="person-add-outline" size={20} color="#fff" />
              <Text style={styles.addPeopleText}>Add people</Text>
            </TouchableOpacity>

            {/* Hosts */}
            <View style={styles.section}>
              <Text style={styles.sectionTitle}>
                Hosts ({group.hosts.length})
              </Text>
              <View style={styles.card}>
                {hasServer && (
                  <View style={[styles.hostToggleRow, group.hosts.length > 0 && styles.memberDivider]}>
                    <View style={styles.prefTextWrap}>
                      <Text style={styles.prefTitle}>Host this group</Text>
                      <Text style={styles.prefSubtitle}>
                        Keep a copy and write summaries on your server
                      </Text>
                    </View>
                    {hostToggleBusy ? (
                      <ActivityIndicator size="small" color={colors.primary} />
                    ) : (
                      <Switch
                        value={isMyServerHosting}
                        onValueChange={handleToggleHosting}
                        disabled={hostToggleBusy}
                        trackColor={{ false: colors.border, true: colors.primary }}
                        thumbColor="#fff"
                        accessibilityLabel="Host this group"
                      />
                    )}
                  </View>
                )}

                {group.hosts.length === 0 ? (
                  <Text style={styles.emptyText}>No hosts listed yet.</Text>
                ) : (
                  group.hosts.map((host, idx) => {
                    const personName = memberNamesById[host.person] || 'Member';
                    const isLocalOnly = host.address
                      ? isLocalOrPrivateAddress(host.address)
                      : true;
                    return (
                      <View
                        key={`${host.id}-${host.person}`}
                        style={[
                          styles.hostRow,
                          idx < group.hosts.length - 1 && styles.memberDivider,
                        ]}
                      >
                        <View style={styles.hostIcon}>
                          <Ionicons
                            name={host.address ? 'server-outline' : 'copy-outline'}
                            size={18}
                            color={host.address && !isLocalOnly ? colors.success : colors.textMuted}
                          />
                        </View>
                        <View style={styles.memberInfo}>
                          <Text style={styles.memberName} numberOfLines={1}>
                            {host.name || `${personName}'s server`}
                          </Text>
                          <Text style={styles.memberHandle} numberOfLines={1}>
                            {personName} ·{' '}
                            {host.address ? displayHost(host.address) : 'keeps a copy'}
                          </Text>
                        </View>
                      </View>
                    );
                  })
                )}
              </View>
            </View>

            {/* Members */}
            <View style={styles.section}>
              <Text style={styles.sectionTitle}>
                Members ({group.members.length})
              </Text>
              <View style={styles.card}>
                {group.members.length === 0 ? (
                  <Text style={styles.emptyText}>No members loaded yet.</Text>
                ) : (
                  group.members.map((member, idx) => {
                    const isSelf = member.id === myId;
                    const memberIsOwner = member.id === group.owner;
                    return (
                      <View
                        key={member.id}
                        style={[
                          styles.memberRow,
                          idx < group.members.length - 1 && styles.memberDivider,
                        ]}
                      >
                        <GroupAvatar
                          name={member.name}
                          photoUrl={thumbUrlFor(member.photo)}
                          size={42}
                        />
                        <View style={styles.memberInfo}>
                          <View style={styles.memberTitleRow}>
                            <Text style={styles.memberName} numberOfLines={1}>
                              {member.name}
                              {isSelf ? ' (you)' : ''}
                            </Text>
                            {memberIsOwner && (
                              <View style={styles.ownerBadge}>
                                <Text style={styles.ownerBadgeText}>Owner</Text>
                              </View>
                            )}
                          </View>
                        </View>

                        {isOwner && !isSelf && (
                          <View style={styles.memberActions}>
                            <TouchableOpacity
                              style={styles.iconActionButton}
                              onPress={() => setHandOverTarget(member)}
                              accessibilityRole="button"
                              accessibilityLabel={`Hand over ownership to ${member.name}`}
                            >
                              <Ionicons name="ribbon-outline" size={18} color={colors.primaryLight} />
                            </TouchableOpacity>
                            <TouchableOpacity
                              style={[styles.iconActionButton, styles.iconActionDanger]}
                              onPress={() => setRemoveTarget(member)}
                              accessibilityRole="button"
                              accessibilityLabel={`Remove ${member.name} from group`}
                            >
                              <Ionicons name="person-remove-outline" size={18} color={colors.error} />
                            </TouchableOpacity>
                          </View>
                        )}
                      </View>
                    );
                  })
                )}
              </View>
            </View>

            {/* Danger zone */}
            <View style={styles.section}>
              <Text style={styles.sectionTitle}>Manage</Text>
              {unreachable && (
                <TouchableOpacity
                  style={styles.dangerRow}
                  onPress={() => setShowDropConfirm(true)}
                  accessibilityRole="button"
                >
                  <Ionicons name="phone-portrait-outline" size={20} color={colors.error} />
                  <Text style={styles.dangerRowText}>Remove from this phone</Text>
                </TouchableOpacity>
              )}
              {isOwner ? (
                <TouchableOpacity
                  style={styles.dangerRow}
                  onPress={() => setShowDeleteConfirm(true)}
                  accessibilityRole="button"
                >
                  <Ionicons name="trash-outline" size={20} color={colors.error} />
                  <Text style={styles.dangerRowText}>Delete group</Text>
                </TouchableOpacity>
              ) : (
                <TouchableOpacity
                  style={styles.dangerRow}
                  onPress={() => {
                    setAlsoDeleteShares(false);
                    setShowLeaveModal(true);
                  }}
                  accessibilityRole="button"
                >
                  <Ionicons name="exit-outline" size={20} color={colors.error} />
                  <Text style={styles.dangerRowText}>Leave group</Text>
                </TouchableOpacity>
              )}
            </View>
          </>
        )}
      </ScrollView>

      {/* Rename Modal */}
      <Modal
        visible={showRenameModal}
        transparent
        animationType="fade"
        onRequestClose={() => !renaming && setShowRenameModal(false)}
      >
        <KeyboardAvoidingView
          style={styles.modalOverlay}
          behavior="padding"
        >
          <View style={styles.modalContent}>
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle}>Rename group</Text>
              <TouchableOpacity
                onPress={() => setShowRenameModal(false)}
                disabled={renaming}
                accessibilityRole="button"
                accessibilityLabel="Close rename dialog"
              >
                <Ionicons name="close" size={24} color={colors.textMuted} />
              </TouchableOpacity>
            </View>
            <TextInput
              style={styles.modalInput}
              value={renameText}
              onChangeText={text => {
                setRenameText(text);
                if (renameError) setRenameError(null);
              }}
              placeholder="Group name"
              placeholderTextColor={colors.textMuted}
              maxLength={50}
              autoFocus
              editable={!renaming}
            />
            {renameError && <Text style={styles.modalError}>{renameError}</Text>}
            <View style={styles.modalButtons}>
              <TouchableOpacity
                style={styles.modalCancel}
                onPress={() => setShowRenameModal(false)}
                disabled={renaming}
              >
                <Text style={styles.modalCancelText}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.modalSave, renaming && styles.buttonDisabled]}
                onPress={handleRename}
                disabled={renaming}
              >
                {renaming ? (
                  <ActivityIndicator color="#fff" size="small" />
                ) : (
                  <Text style={styles.modalSaveText}>Save</Text>
                )}
              </TouchableOpacity>
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      {/* Leave Group Modal (with "Also delete what I shared") */}
      <Modal
        visible={showLeaveModal}
        transparent
        animationType="fade"
        onRequestClose={() => !actionBusy && setShowLeaveModal(false)}
      >
        <View style={styles.modalOverlay}>
          <View style={styles.modalContent}>
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle}>Leave “{group?.name ?? 'group'}”?</Text>
              <TouchableOpacity
                onPress={() => setShowLeaveModal(false)}
                disabled={actionBusy}
                accessibilityRole="button"
                accessibilityLabel="Close leave dialog"
              >
                <Ionicons name="close" size={24} color={colors.textMuted} />
              </TouchableOpacity>
            </View>
            <Text style={styles.leaveMessage}>
              You will lose access to this group on this phone. Posts you saved to your own brain stay there.
            </Text>
            {group && myId && group.members.length > 1 && group.hosts.every(h => h.person === myId) && (
              <Text style={[styles.leaveMessage, { color: colors.warning }]}>
                Only your server hosts this group. If you leave, it is gone for everyone. Ask a friend to host it first to keep it.
              </Text>
            )}
            <TouchableOpacity
              style={styles.checkRow}
              onPress={() => setAlsoDeleteShares(prev => !prev)}
              accessibilityRole="checkbox"
              accessibilityState={{ checked: alsoDeleteShares }}
            >
              <Ionicons
                name={alsoDeleteShares ? 'checkbox' : 'square-outline'}
                size={22}
                color={alsoDeleteShares ? colors.primaryLight : colors.textMuted}
              />
              <Text style={styles.checkRowText}>Also delete what I shared</Text>
            </TouchableOpacity>
            <View style={styles.modalButtons}>
              <TouchableOpacity
                style={styles.modalCancel}
                onPress={() => setShowLeaveModal(false)}
                disabled={actionBusy}
              >
                <Text style={styles.modalCancelText}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.modalDanger, actionBusy && styles.buttonDisabled]}
                onPress={confirmLeaveGroup}
                disabled={actionBusy}
              >
                {actionBusy ? (
                  <ActivityIndicator color="#fff" size="small" />
                ) : (
                  <Text style={styles.modalSaveText}>Leave</Text>
                )}
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      {/* Post detail modal */}
      <Modal
        visible={selectedPost !== null}
        transparent
        animationType="slide"
        onRequestClose={() => setSelectedPost(null)}
      >
        <View style={styles.detailOverlay}>
          <View style={styles.detailSheet}>
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle} numberOfLines={1}>
                Shared post
              </Text>
              <TouchableOpacity
                onPress={() => setSelectedPost(null)}
                accessibilityRole="button"
                accessibilityLabel="Close post details"
              >
                <Ionicons name="close" size={24} color={colors.textMuted} />
              </TouchableOpacity>
            </View>

            {selectedPost && (
              <ScrollView style={styles.detailScroll}>
                {thumbUrlFor(selectedPost.thumbnail) && (
                  <Image
                    source={{ uri: thumbUrlFor(selectedPost.thumbnail)! }}
                    style={styles.detailImage}
                    resizeMode="cover"
                  />
                )}
                <Text style={styles.detailTitle}>{selectedPost.title || selectedPost.url}</Text>
                <Text style={styles.detailMeta}>
                  Shared by {formatPostSharers(selectedPost.shares, memberNamesById)}
                  {selectedPost.shares[0]?.t
                    ? ` · ${formatRelativeTime(selectedPost.shares[0].t)}`
                    : ''}
                </Text>
                {selectedPost.analysed_by && (
                  <Text style={styles.detailAnalysedBy}>
                    Analysed by {formatAnalysedBy(selectedPost.analysed_by, group)}
                  </Text>
                )}

                {selectedPost.status === 'ready' && selectedPost.summary ? (
                  <Text style={styles.detailSummary}>{selectedPost.summary}</Text>
                ) : selectedPost.status === 'waiting' ? (
                  <Text style={styles.detailStatusBox}>Waiting for a summary</Text>
                ) : selectedPost.status === 'failed' ? (
                  <View style={styles.detailFailedBox}>
                    <Text style={styles.detailFailedText}>Couldn't summarise</Text>
                    <TouchableOpacity
                      style={styles.retryChip}
                      onPress={() => handleRetryPost(selectedPost)}
                      disabled={retryingLinkId === selectedPost.link_id}
                    >
                      {retryingLinkId === selectedPost.link_id ? (
                        <ActivityIndicator size="small" color={colors.primaryLight} />
                      ) : (
                        <Text style={styles.retryChipText}>Try again</Text>
                      )}
                    </TouchableOpacity>
                  </View>
                ) : null}

                {selectedPost.tags && selectedPost.tags.length > 0 && (
                  <View style={styles.tagsWrap}>
                    {selectedPost.tags.map((tag, i) => (
                      <View key={`${tag}-${i}`} style={styles.tagChip}>
                        <Text style={styles.tagText}>{tag}</Text>
                      </View>
                    ))}
                  </View>
                )}

                <View style={styles.detailActions}>
                  {isSafeOpenUrl(selectedPost.url) && (
                    <TouchableOpacity
                      style={styles.detailSecondaryBtn}
                      onPress={() => handleOpenPostLink(selectedPost)}
                    >
                      <Ionicons name="open-outline" size={18} color={colors.text} />
                      <Text style={styles.detailSecondaryText}>Open link</Text>
                    </TouchableOpacity>
                  )}
                  <TouchableOpacity
                    style={[
                      styles.detailPrimaryBtn,
                      savingToBrainId === selectedPost.link_id && styles.buttonDisabled,
                    ]}
                    onPress={() => handleSaveToBrain(selectedPost)}
                    disabled={savingToBrainId === selectedPost.link_id}
                  >
                    {savingToBrainId === selectedPost.link_id ? (
                      <ActivityIndicator size="small" color="#fff" />
                    ) : (
                      <>
                        <Ionicons name="bookmark-outline" size={18} color="#fff" />
                        <Text style={styles.detailPrimaryText}>Save to my brain</Text>
                      </>
                    )}
                  </TouchableOpacity>
                  {canRemovePost(selectedPost) && (
                    <TouchableOpacity
                      style={styles.detailDangerBtn}
                      onPress={() => setRemovePostTarget(selectedPost)}
                    >
                      <Ionicons name="trash-outline" size={18} color={colors.error} />
                      <Text style={styles.detailDangerText}>Remove</Text>
                    </TouchableOpacity>
                  )}
                </View>
              </ScrollView>
            )}
          </View>
        </View>
      </Modal>

      <ConfirmDialog
        visible={showStopHostingConfirm}
        title="Stop hosting this group?"
        message={
          otherHostsUnreachable
            ? 'None of the other hosts answers right now. If you stop anyway, posts they haven’t received yet are lost.'
            : group?.hosts.length === 1
            ? 'Your server is the only host. If you stop hosting, the group and its posts are gone for everyone. Ask a friend to host it first to keep it.'
            : isMyServerLastReachableHost
            ? 'Your server is the last host with an address. If you stop hosting, nobody else will be able to reach this group until another host has an address.'
            : 'Your server will send anything missing to the other hosts and delete its copy of this group.'
        }
        confirmText={otherHostsUnreachable ? 'Stop anyway' : 'Stop hosting'}
        destructive
        loading={hostToggleBusy}
        icon="server-outline"
        onCancel={cancelStopHosting}
        onConfirm={confirmStopHosting}
      />

      <ConfirmDialog
        visible={removePostTarget !== null}
        title={isOwner ? 'Remove post for everyone?' : 'Remove your share?'}
        message={
          isOwner
            ? 'This removes the post for every member of the group.'
            : 'This removes your share from the group. If nobody else shared it, the post is removed.'
        }
        confirmText="Remove"
        destructive
        loading={actionBusy}
        icon="trash-outline"
        onCancel={() => setRemovePostTarget(null)}
        onConfirm={confirmRemovePost}
      />

      <ConfirmDialog
        visible={removeTarget !== null}
        title="Remove member?"
        message={`Remove ${removeTarget?.name ?? 'this member'} from “${group?.name ?? 'this group'}”? All invite links for this group will stop working, and they can only come back if you invite them again.`}
        confirmText="Remove"
        destructive
        loading={actionBusy}
        icon="person-remove-outline"
        onCancel={() => setRemoveTarget(null)}
        onConfirm={confirmRemoveMember}
      />

      <ConfirmDialog
        visible={handOverTarget !== null}
        title="Hand over ownership?"
        message={`Make ${handOverTarget?.name ?? 'this member'} the owner of “${group?.name ?? 'this group'}”? You will become a regular member.`}
        confirmText="Hand over"
        loading={actionBusy}
        icon="ribbon-outline"
        onCancel={() => setHandOverTarget(null)}
        onConfirm={confirmHandOver}
      />

      <ConfirmDialog
        visible={showDeleteConfirm}
        title={`Delete “${group?.name ?? 'group'}”?`}
        message={`This permanently deletes “${group?.name ?? 'this group'}” and removes all ${group?.members.length ?? 0} members and its shared posts. This cannot be undone.`}
        confirmText="Delete group"
        destructive
        loading={actionBusy}
        icon="trash-outline"
        onCancel={() => setShowDeleteConfirm(false)}
        onConfirm={confirmDeleteGroup}
      />

      <ConfirmDialog
        visible={showDropConfirm}
        title={`Remove “${group?.name ?? 'group'}” from this phone?`}
        message="Nobody hosting it can be reached, so the others won't see that you left. You can come back with an invite link."
        confirmText="Remove"
        destructive
        icon="phone-portrait-outline"
        onCancel={() => setShowDropConfirm(false)}
        onConfirm={confirmDropGroup}
      />

      <CustomToast
        visible={toast.visible}
        message={toast.message}
        type={toast.type}
        onHide={() => setToast(prev => ({ ...prev, visible: false }))}
      />
    </View>
  );
};

const styles = StyleSheet.create({
  loadingContainer: {
    flex: 1,
    backgroundColor: colors.background,
    justifyContent: 'center',
    alignItems: 'center',
  },
  container: {
    flex: 1,
    backgroundColor: colors.background,
  },
  content: {
    paddingHorizontal: 20,
    paddingBottom: 48,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingTop: 60,
    paddingBottom: 18,
  },
  backButton: {
    padding: 8,
    marginRight: 8,
    marginLeft: -8,
  },
  headerTextWrap: {
    flex: 1,
  },
  headerTitle: {
    fontSize: 26,
    fontWeight: '700',
    color: colors.text,
  },
  bannerWarning: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: `${colors.warning}1A`,
    borderWidth: 1,
    borderColor: `${colors.warning}40`,
    borderRadius: 12,
    padding: 12,
    marginBottom: 14,
  },
  bannerText: {
    flex: 1,
    color: colors.textSecondary,
    fontSize: 13,
    lineHeight: 18,
  },
  bannerError: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: `${colors.error}1A`,
    borderWidth: 1,
    borderColor: `${colors.error}40`,
    borderRadius: 12,
    padding: 12,
    marginBottom: 14,
  },
  bannerErrorText: {
    flex: 1,
    color: '#fca5a5',
    fontSize: 13,
  },
  profileCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 16,
    backgroundColor: colors.backgroundCard,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 18,
    marginBottom: 16,
  },
  profileInfo: {
    flex: 1,
  },
  groupName: {
    fontSize: 20,
    fontWeight: '700',
    color: colors.text,
  },
  groupMeta: {
    fontSize: 13,
    color: colors.textMuted,
    marginTop: 4,
  },
  ownerPhotoRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 10,
  },
  smallChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: `${colors.primary}20`,
    borderWidth: 1,
    borderColor: `${colors.primary}40`,
  },
  smallChipText: {
    color: colors.primaryLight,
    fontSize: 12,
    fontWeight: '600',
  },
  smallChipDanger: {
    backgroundColor: `${colors.error}18`,
    borderColor: `${colors.error}40`,
  },
  smallChipDangerText: {
    color: colors.error,
    fontSize: 12,
    fontWeight: '600',
  },
  addPeopleButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    backgroundColor: colors.primary,
    paddingVertical: 14,
    borderRadius: 12,
    marginBottom: 22,
  },
  addPeopleText: {
    color: '#fff',
    fontSize: 16,
    fontWeight: '600',
  },
  section: {
    marginBottom: 20,
  },
  sectionTitle: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.textMuted,
    marginBottom: 10,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  card: {
    backgroundColor: colors.backgroundCard,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: 14,
    paddingVertical: 4,
  },
  emptyText: {
    color: colors.textMuted,
    fontSize: 14,
    textAlign: 'center',
    paddingVertical: 18,
  },
  hostToggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 12,
    gap: 12,
  },
  hostRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 12,
    gap: 12,
  },
  hostIcon: {
    width: 36,
    height: 36,
    borderRadius: 10,
    backgroundColor: colors.background,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  memberRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 12,
    gap: 12,
  },
  memberDivider: {
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  memberInfo: {
    flex: 1,
  },
  memberTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  memberName: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.text,
    flexShrink: 1,
  },
  ownerBadge: {
    backgroundColor: `${colors.primary}28`,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 6,
  },
  ownerBadgeText: {
    color: colors.primaryLight,
    fontSize: 10,
    fontWeight: '700',
  },
  memberHandle: {
    fontSize: 12,
    color: colors.textMuted,
    marginTop: 2,
  },
  memberActions: {
    flexDirection: 'row',
    gap: 8,
  },
  iconActionButton: {
    width: 34,
    height: 34,
    borderRadius: 8,
    backgroundColor: `${colors.primary}1E`,
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconActionDanger: {
    backgroundColor: `${colors.error}1E`,
  },
  dangerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    backgroundColor: `${colors.error}16`,
    borderWidth: 1,
    borderColor: `${colors.error}45`,
    borderRadius: 12,
    paddingVertical: 14,
  },
  dangerRowText: {
    color: colors.error,
    fontSize: 15,
    fontWeight: '600',
  },
  modalOverlay: {
    flex: 1,
    backgroundColor: colors.overlay,
    justifyContent: 'center',
    padding: 20,
  },
  modalContent: {
    backgroundColor: colors.backgroundCard,
    borderRadius: 16,
    padding: 20,
    borderWidth: 1,
    borderColor: colors.border,
  },
  modalHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 14,
  },
  modalTitle: {
    fontSize: 20,
    fontWeight: '700',
    color: colors.text,
  },
  modalInput: {
    backgroundColor: colors.background,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: 16,
    color: colors.text,
    marginBottom: 8,
  },
  modalError: {
    color: '#fca5a5',
    fontSize: 13,
    marginBottom: 10,
  },
  leaveMessage: {
    fontSize: 14,
    color: colors.textSecondary,
    lineHeight: 20,
    marginBottom: 14,
  },
  checkRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 10,
    marginBottom: 8,
  },
  checkRowText: {
    fontSize: 15,
    color: colors.text,
    fontWeight: '500',
  },
  modalButtons: {
    flexDirection: 'row',
    gap: 12,
    marginTop: 8,
  },
  modalCancel: {
    flex: 1,
    paddingVertical: 13,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
  },
  modalCancelText: {
    color: colors.textSecondary,
    fontSize: 15,
    fontWeight: '600',
  },
  modalSave: {
    flex: 1,
    paddingVertical: 13,
    borderRadius: 10,
    backgroundColor: colors.primary,
    alignItems: 'center',
  },
  modalDanger: {
    flex: 1,
    paddingVertical: 13,
    borderRadius: 10,
    backgroundColor: colors.error,
    alignItems: 'center',
  },
  modalSaveText: {
    color: '#fff',
    fontSize: 15,
    fontWeight: '600',
  },
  buttonDisabled: {
    opacity: 0.6,
  },
  feedEmpty: {
    backgroundColor: colors.backgroundCard,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 16,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  feedEmptyText: {
    flex: 1,
    fontSize: 13,
    color: colors.textMuted,
    lineHeight: 19,
  },
  postCard: {
    backgroundColor: colors.backgroundCard,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 12,
    marginBottom: 10,
  },
  postRow: {
    flexDirection: 'row',
    gap: 12,
  },
  postThumb: {
    width: 64,
    height: 64,
    borderRadius: 8,
    backgroundColor: colors.backgroundTertiary,
  },
  postThumbFallback: {
    justifyContent: 'center',
    alignItems: 'center',
  },
  postBody: {
    flex: 1,
    gap: 3,
  },
  postTitle: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.text,
  },
  postMeta: {
    fontSize: 12,
    color: colors.textMuted,
  },
  postSummary: {
    fontSize: 13,
    color: colors.textSecondary,
    lineHeight: 18,
    marginTop: 2,
  },
  postStatusWaiting: {
    fontSize: 12,
    color: colors.warning,
    marginTop: 2,
  },
  postFailedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 2,
  },
  postStatusFailed: {
    fontSize: 12,
    color: colors.error,
  },
  retryChip: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 8,
    backgroundColor: `${colors.primary}20`,
    borderWidth: 1,
    borderColor: `${colors.primary}45`,
  },
  retryChipText: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.primaryLight,
  },
  prefsCard: {
    backgroundColor: colors.backgroundCard,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: 14,
    marginBottom: 16,
  },
  prefRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 12,
    gap: 12,
  },
  prefTextWrap: {
    flex: 1,
  },
  prefTitle: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.text,
  },
  prefSubtitle: {
    fontSize: 12,
    color: colors.textMuted,
    marginTop: 2,
  },
  prefDivider: {
    height: 1,
    backgroundColor: colors.border,
  },
  detailOverlay: {
    flex: 1,
    backgroundColor: colors.overlay,
    justifyContent: 'flex-end',
  },
  detailSheet: {
    backgroundColor: colors.backgroundCard,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    padding: 20,
    maxHeight: '82%',
    borderTopWidth: 1,
    borderColor: colors.border,
  },
  detailScroll: {
    flexGrow: 0,
  },
  detailImage: {
    width: '100%',
    height: 180,
    borderRadius: 12,
    marginBottom: 14,
    backgroundColor: colors.backgroundTertiary,
  },
  detailTitle: {
    fontSize: 19,
    fontWeight: '700',
    color: colors.text,
    marginBottom: 6,
  },
  detailMeta: {
    fontSize: 13,
    color: colors.textMuted,
    marginBottom: 4,
  },
  detailAnalysedBy: {
    fontSize: 12,
    color: colors.primaryLight,
    marginBottom: 12,
  },
  detailSummary: {
    fontSize: 15,
    color: colors.textSecondary,
    lineHeight: 22,
    marginBottom: 14,
  },
  detailStatusBox: {
    fontSize: 14,
    color: colors.warning,
    backgroundColor: `${colors.warning}16`,
    padding: 12,
    borderRadius: 10,
    marginBottom: 14,
  },
  detailFailedBox: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: `${colors.error}16`,
    padding: 12,
    borderRadius: 10,
    marginBottom: 14,
  },
  detailFailedText: {
    fontSize: 14,
    color: colors.error,
  },
  tagsWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 16,
  },
  tagChip: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 8,
    backgroundColor: colors.background,
    borderWidth: 1,
    borderColor: colors.border,
  },
  tagText: {
    fontSize: 12,
    color: colors.textSecondary,
  },
  detailActions: {
    gap: 10,
    paddingBottom: 12,
  },
  detailPrimaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    backgroundColor: colors.primary,
    paddingVertical: 14,
    borderRadius: 12,
  },
  detailPrimaryText: {
    color: '#fff',
    fontSize: 15,
    fontWeight: '600',
  },
  detailSecondaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    backgroundColor: colors.background,
    borderWidth: 1,
    borderColor: colors.border,
    paddingVertical: 13,
    borderRadius: 12,
  },
  detailSecondaryText: {
    color: colors.text,
    fontSize: 15,
    fontWeight: '600',
  },
  detailDangerBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    backgroundColor: `${colors.error}16`,
    borderWidth: 1,
    borderColor: `${colors.error}45`,
    paddingVertical: 13,
    borderRadius: 12,
  },
  detailDangerText: {
    color: colors.error,
    fontSize: 15,
    fontWeight: '600',
  },
});

export default GroupDetailScreen;
