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
  Platform,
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
import hubsService from '../services/hubs';
import localDb from '../services/localDb';
import apiService from '../services/api';
import groupSyncService from '../services/groupSync';
import groupPrefsService from '../services/groupPrefs';
import outboxBridge from '../services/outboxBridge';
import postsCache from '../services/postsCache';
import * as nativeOutbox from '../services/nativeOutbox';
import { isSafeHubImageUrl } from '../services/hubAddress';
import { formatSharers, isSafeOpenUrl } from '../services/groupLogic';
import { parseLink } from '../services/linkId';
import { Group, GroupMember, GroupPostRecord, isHubApiError } from '../services/hubTypes';
import {
  formatHubError,
  formatRelativeTime,
  isOfflineHubError,
  pickHubPhoto,
} from '../services/hubFormat';
import { Post } from '../types';
import HubAvatar from '../components/HubAvatar';
import ConfirmDialog from '../components/ConfirmDialog';
import CustomToast from '../components/CustomToast';

type Props = NativeStackScreenProps<RootStackParamList, 'GroupDetail'>;

const POSTS_PER_PAGE = 30;

const GroupDetailScreen = ({ navigation, route }: Props) => {
  const { hubOrigin, groupId } = route.params;

  const [group, setGroup] = useState<Group | null>(null);
  const [members, setMembers] = useState<GroupMember[]>([]);
  const [posts, setPosts] = useState<GroupPostRecord[]>([]);
  const [myUserId, setMyUserId] = useState<string | null>(null);
  const [hubName, setHubName] = useState<string | null>(null);
  const [showHubLabel, setShowHubLabel] = useState(false);

  const [isPinned, setIsPinned] = useState(false);
  const [isMuted, setIsMuted] = useState(false);

  const [visiblePosts, setVisiblePosts] = useState(POSTS_PER_PAGE);
  const [selectedPost, setSelectedPost] = useState<GroupPostRecord | null>(null);
  const [savingToBrainId, setSavingToBrainId] = useState<string | null>(null);
  const [retryingPostId, setRetryingPostId] = useState<string | null>(null);
  const [removePostTarget, setRemovePostTarget] = useState<GroupPostRecord | null>(null);

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [offline, setOffline] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [showRenameModal, setShowRenameModal] = useState(false);
  const [renameText, setRenameText] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);

  const [uploadingPhoto, setUploadingPhoto] = useState(false);

  const [removeTarget, setRemoveTarget] = useState<GroupMember | null>(null);
  const [handOverTarget, setHandOverTarget] = useState<GroupMember | null>(null);
  const [showLeaveConfirm, setShowLeaveConfirm] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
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
      setOffline(false);

      const allHubs = await hubsService.loadHubs();
      setShowHubLabel(allHubs.length > 1);
      const savedHub = allHubs.find(h => h.origin === hubOrigin);
      if (savedHub) {
        setMyUserId(savedHub.me.id);
        setHubName(savedHub.name);
      }

      // Show cached data immediately (works offline)
      const [cachedGroup, cachedMembers, cachedPosts, groupPref] = await Promise.all([
        localDb.getHubGroup(hubOrigin, groupId),
        localDb.getHubGroupMembers(hubOrigin, groupId),
        localDb.getHubGroupPosts(hubOrigin, groupId),
        groupPrefsService.getGroupPref(hubOrigin, groupId),
      ]);
      setIsPinned(Boolean(groupPref.pinned));
      setIsMuted(Boolean(groupPref.muted));
      if (cachedGroup) {
        setGroup(cachedGroup);
        setLoading(false);
      }
      if (cachedMembers.length > 0) {
        setMembers(cachedMembers);
      }
      setPosts(cachedPosts);

      const client = hubsService.getClient(hubOrigin);
      const [freshGroup, freshMembers] = await Promise.all([
        client.getGroup(groupId),
        client.listMembers(groupId),
        groupSyncService.syncHubChanges(hubOrigin).catch(err => {
          if (isOfflineHubError(err)) {
            setOffline(true);
          }
          return false;
        }),
      ]);
      setGroup(freshGroup);
      setMembers(freshMembers);
      await Promise.all([
        localDb.upsertHubGroups(hubOrigin, [freshGroup]),
        localDb.replaceHubGroupMembers(hubOrigin, groupId, freshMembers),
      ]);

      // Re-check group after /changes (may have been dropped, posts updated/reset/deleted)
      const [stillInGroup, freshPosts] = await Promise.all([
        localDb.getHubGroup(hubOrigin, groupId),
        localDb.getHubGroupPosts(hubOrigin, groupId),
      ]);
      if (!stillInGroup) {
        setLoadError('This group is no longer available.');
        setGroup(null);
        setPosts([]);
        setMembers([]);
        return;
      }
      setPosts(freshPosts);
      setSelectedPost(prev => (prev ? freshPosts.find(p => p.id === prev.id) ?? null : null));
    } catch (err) {
      if (isHubApiError(err) && err.code === 'unauthorized') {
        navigation.goBack();
        return;
      }
      if (isHubApiError(err) && err.status === 404) {
        await localDb.deleteHubGroup(hubOrigin, groupId).catch(() => {});
        setLoadError('This group is no longer available.');
        setGroup(null);
      } else if (isOfflineHubError(err)) {
        setOffline(true);
      } else {
        setLoadError(formatHubError(err, 'Could not load this group.'));
      }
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
  }, [navigation, hubOrigin, groupId]);

  const isOwner = group?.role === 'owner';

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
      const updated = await hubsService.getClient(hubOrigin).renameGroup(groupId, trimmed);
      setGroup(updated);
      await localDb.upsertHubGroups(hubOrigin, [updated]);
      await groupPrefsService.publishShareTargets();
      setShowRenameModal(false);
      showToast('Group renamed.', 'success');
    } catch (err) {
      setRenameError(formatHubError(err, 'Could not rename group.'));
    } finally {
      setRenaming(false);
      busyRef.current = false;
    }
  };

  const handlePickPhoto = async () => {
    if (busyRef.current || !group) return;
    try {
      const photo = await pickHubPhoto();
      if (!photo) return;
      busyRef.current = true;
      setUploadingPhoto(true);
      const updated = await hubsService.getClient(hubOrigin).uploadGroupPhoto(groupId, photo);
      setGroup(updated);
      await localDb.upsertHubGroups(hubOrigin, [updated]);
      showToast('Group photo updated.', 'success');
    } catch (err) {
      showToast(formatHubError(err, 'Could not update photo.'), 'error');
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
      const updated = await hubsService.getClient(hubOrigin).deleteGroupPhoto(groupId);
      setGroup(updated);
      await localDb.upsertHubGroups(hubOrigin, [updated]);
      showToast('Group photo removed.', 'success');
    } catch (err) {
      showToast(formatHubError(err, 'Could not remove photo.'), 'error');
    } finally {
      setUploadingPhoto(false);
      busyRef.current = false;
    }
  };

  const confirmRemoveMember = async () => {
    if (!removeTarget || busyRef.current) return;
    busyRef.current = true;
    setActionBusy(true);
    try {
      await hubsService.getClient(hubOrigin).removeMember(groupId, removeTarget.person.id);
      const nextMembers = members.filter(m => m.person.id !== removeTarget.person.id);
      setMembers(nextMembers);
      if (group) {
        const nextGroup = { ...group, member_count: Math.max(0, group.member_count - 1) };
        setGroup(nextGroup);
        await localDb.upsertHubGroups(hubOrigin, [nextGroup]);
      }
      await localDb.replaceHubGroupMembers(hubOrigin, groupId, nextMembers);
      setRemoveTarget(null);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      showToast('Member removed.', 'success');
    } catch (err) {
      showToast(formatHubError(err, 'Could not remove member.'), 'error');
    } finally {
      setActionBusy(false);
      busyRef.current = false;
    }
  };

  const confirmHandOver = async () => {
    if (!handOverTarget || busyRef.current) return;
    busyRef.current = true;
    setActionBusy(true);
    try {
      const updated = await hubsService
        .getClient(hubOrigin)
        .handOverGroup(groupId, handOverTarget.person.id);
      setGroup(updated);
      await localDb.upsertHubGroups(hubOrigin, [updated]);
      const freshMembers = await hubsService.getClient(hubOrigin).listMembers(groupId);
      setMembers(freshMembers);
      await localDb.replaceHubGroupMembers(hubOrigin, groupId, freshMembers);
      setHandOverTarget(null);
      showToast(`${handOverTarget.person.name} is now the owner.`, 'success');
    } catch (err) {
      showToast(formatHubError(err, 'Could not hand over group.'), 'error');
    } finally {
      setActionBusy(false);
      busyRef.current = false;
    }
  };

  const confirmLeaveGroup = async () => {
    if (!myUserId || busyRef.current) return;
    busyRef.current = true;
    setActionBusy(true);
    try {
      await hubsService.getClient(hubOrigin).removeMember(groupId, myUserId);
      await localDb.deleteHubGroup(hubOrigin, groupId);
      await groupPrefsService.removeGroupPref(hubOrigin, groupId);
      setShowLeaveConfirm(false);
      navigation.goBack();
    } catch (err) {
      setShowLeaveConfirm(false);
      showToast(formatHubError(err, 'Could not leave group.'), 'error');
    } finally {
      setActionBusy(false);
      busyRef.current = false;
    }
  };

  const confirmDeleteGroup = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setActionBusy(true);
    try {
      await hubsService.getClient(hubOrigin).deleteGroup(groupId);
      await localDb.deleteHubGroup(hubOrigin, groupId);
      await groupPrefsService.removeGroupPref(hubOrigin, groupId);
      setShowDeleteConfirm(false);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      navigation.goBack();
    } catch (err) {
      setShowDeleteConfirm(false);
      showToast(formatHubError(err, 'Could not delete group.'), 'error');
    } finally {
      setActionBusy(false);
      busyRef.current = false;
    }
  };

  const handleTogglePin = async (next: boolean) => {
    setIsPinned(next);
    await groupPrefsService.setPinned(hubOrigin, groupId, next);
    showToast(next ? 'Pinned to quick groups.' : 'Unpinned.', 'info');
  };

  const handleToggleMute = async (next: boolean) => {
    setIsMuted(next);
    await groupPrefsService.setMuted(hubOrigin, groupId, next);
    showToast(next ? 'Alerts muted for this group.' : 'Alerts turned on.', 'info');
  };

  const handleRetryPost = async (post: GroupPostRecord) => {
    if (retryingPostId) return;
    setRetryingPostId(post.id);
    try {
      const updated = await hubsService.getClient(hubOrigin).retryPost(post.id);
      await localDb.upsertHubGroupPost(hubOrigin, updated);
      const record: GroupPostRecord = { ...updated, hub_origin: hubOrigin };
      setPosts(prev => prev.map(p => (p.id === post.id ? record : p)));
      setSelectedPost(prev => (prev?.id === post.id ? record : prev));
      showToast('Retrying summary.', 'info');
    } catch (err) {
      showToast(formatHubError(err, 'Could not retry this post.'), 'error');
    } finally {
      setRetryingPostId(null);
    }
  };

  const handleOpenPostLink = async (post: GroupPostRecord) => {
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

  const handleSaveToBrain = async (post: GroupPostRecord) => {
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
    setSavingToBrainId(post.id);
    try {
      if (post.status === 'ready') {
        const safeThumb = isSafeHubImageUrl(post.thumbnail_url, hubOrigin)
          ? post.thumbnail_url
          : null;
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
          username: post.sharers[0]?.person?.name || '',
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
        // Never over the user's own title and notes
        if (!(result.already_saved && (await localDb.getPost(result.shortcode)))) {
          await localDb.upsertPosts([localPost]);
        }
        showToast(
          result.already_saved ? 'Already in your brain.' : 'Saved to your brain.',
          result.already_saved ? 'info' : 'success',
        );
      } else {
        // Not ready yet: do a normal personal save instead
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
            hubs: [],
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
      const msg =
        err?.response?.data?.detail ||
        (err instanceof Error ? err.message : 'Could not save to your brain.');
      showToast(msg, 'error');
    } finally {
      setSavingToBrainId(null);
    }
  };

  const canRemovePost = (post: GroupPostRecord) => {
    if (isOwner) return true;
    return Boolean(myUserId && post.sharers.some(s => s.person?.id === myUserId));
  };

  const confirmRemovePost = async () => {
    if (!removePostTarget || busyRef.current) return;
    busyRef.current = true;
    setActionBusy(true);
    try {
      await hubsService.getClient(hubOrigin).deletePost(removePostTarget.id);
      const target = removePostTarget;
      setRemovePostTarget(null);
      setSelectedPost(null);
      if (isOwner || target.sharers.length <= 1) {
        await localDb.deleteHubGroupPost(hubOrigin, groupId, target.id);
        setPosts(prev => prev.filter(p => p.id !== target.id));
      }
      // Always sync via /changes so remaining sharers or removals match the hub
      await groupSyncService.syncHubChanges(hubOrigin).catch(() => {});
      const freshPosts = await localDb.getHubGroupPosts(hubOrigin, groupId);
      setPosts(freshPosts);
      showToast(isOwner ? 'Post removed for everyone.' : 'Your share was removed.', 'success');
    } catch (err) {
      setRemovePostTarget(null);
      showToast(formatHubError(err, 'Could not remove post.'), 'error');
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
            {showHubLabel && hubName && (
              <Text style={styles.headerSubtitle} numberOfLines={1}>
                {hubName}
              </Text>
            )}
          </View>
        </View>

        {offline && (
          <View style={styles.bannerWarning}>
            <Ionicons name="cloud-offline-outline" size={18} color={colors.warning} />
            <Text style={styles.bannerText}>You’re offline. Showing saved group details.</Text>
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
              <HubAvatar name={group.name} photoUrl={group.photo_url} size={72} />
              <View style={styles.profileInfo}>
                <Text style={styles.groupName}>{group.name}</Text>
                <Text style={styles.groupMeta}>
                  {group.member_count} {group.member_count === 1 ? 'member' : 'members'}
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
                            {group.photo_url ? 'Change photo' : 'Photo'}
                          </Text>
                        </>
                      )}
                    </TouchableOpacity>
                    {group.photo_url && (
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
                  const safeThumb = isSafeHubImageUrl(post.thumbnail_url, hubOrigin)
                    ? post.thumbnail_url
                    : null;
                  return (
                    <TouchableOpacity
                      key={post.id}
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
                            {formatSharers(post.sharers)}
                            {post.created_at ? ` · ${formatRelativeTime(post.created_at)}` : ''}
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
                                disabled={retryingPostId === post.id}
                              >
                                {retryingPostId === post.id ? (
                                  <ActivityIndicator size="small" color={colors.primaryLight} />
                                ) : (
                                  <Text style={styles.retryChipText}>Retry</Text>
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
                  <Text style={styles.prefSubtitle}>Stop notifications for new posts in this group</Text>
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

            {/* Add people button (available to every member) */}
            <TouchableOpacity
              style={styles.addPeopleButton}
              onPress={() =>
                navigation.navigate('AddPeople', {
                  hubOrigin,
                  groupId,
                  groupName: group.name,
                })
              }
              accessibilityRole="button"
            >
              <Ionicons name="person-add-outline" size={20} color="#fff" />
              <Text style={styles.addPeopleText}>Add people</Text>
            </TouchableOpacity>

            {/* Members */}
            <View style={styles.section}>
              <Text style={styles.sectionTitle}>
                Members ({members.length || group.member_count})
              </Text>
              <View style={styles.card}>
                {members.length === 0 ? (
                  <Text style={styles.emptyText}>
                    {offline ? 'Connect to load the member list.' : 'No members loaded yet.'}
                  </Text>
                ) : (
                  members.map((member, idx) => {
                    const isSelf = member.person.id === myUserId;
                    const memberIsOwner = member.role === 'owner';
                    return (
                      <View
                        key={member.person.id}
                        style={[
                          styles.memberRow,
                          idx < members.length - 1 && styles.memberDivider,
                        ]}
                      >
                        <HubAvatar
                          name={member.person.name}
                          photoUrl={member.person.photo_url}
                          size={42}
                        />
                        <View style={styles.memberInfo}>
                          <View style={styles.memberTitleRow}>
                            <Text style={styles.memberName} numberOfLines={1}>
                              {member.person.name}
                              {isSelf ? ' (you)' : ''}
                            </Text>
                            {memberIsOwner && (
                              <View style={styles.ownerBadge}>
                                <Text style={styles.ownerBadgeText}>Owner</Text>
                              </View>
                            )}
                          </View>
                          {member.person.handle && (
                            <Text style={styles.memberHandle}>@{member.person.handle}</Text>
                          )}
                        </View>

                        {isOwner && !isSelf && (
                          <View style={styles.memberActions}>
                            <TouchableOpacity
                              style={styles.iconActionButton}
                              onPress={() => setHandOverTarget(member)}
                              accessibilityRole="button"
                              accessibilityLabel={`Hand over ownership to ${member.person.name}`}
                            >
                              <Ionicons name="ribbon-outline" size={18} color={colors.primaryLight} />
                            </TouchableOpacity>
                            <TouchableOpacity
                              style={[styles.iconActionButton, styles.iconActionDanger]}
                              onPress={() => setRemoveTarget(member)}
                              accessibilityRole="button"
                              accessibilityLabel={`Remove ${member.person.name} from group`}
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
                  onPress={() => setShowLeaveConfirm(true)}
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
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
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
                {isSafeHubImageUrl(selectedPost.thumbnail_url, hubOrigin) && (
                  <Image
                    source={{ uri: selectedPost.thumbnail_url! }}
                    style={styles.detailImage}
                    resizeMode="cover"
                  />
                )}
                <Text style={styles.detailTitle}>{selectedPost.title || selectedPost.url}</Text>
                <Text style={styles.detailMeta}>
                  Shared by {formatSharers(selectedPost.sharers)}
                  {selectedPost.created_at
                    ? ` · ${formatRelativeTime(selectedPost.created_at)}`
                    : ''}
                </Text>
                {selectedPost.analysed_by && (
                  <Text style={styles.detailAnalysedBy}>
                    Analysed by {selectedPost.analysed_by}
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
                      disabled={retryingPostId === selectedPost.id}
                    >
                      {retryingPostId === selectedPost.id ? (
                        <ActivityIndicator size="small" color={colors.primaryLight} />
                      ) : (
                        <Text style={styles.retryChipText}>Retry</Text>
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
                      savingToBrainId === selectedPost.id && styles.buttonDisabled,
                    ]}
                    onPress={() => handleSaveToBrain(selectedPost)}
                    disabled={savingToBrainId === selectedPost.id}
                  >
                    {savingToBrainId === selectedPost.id ? (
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
        message={`Remove ${removeTarget?.person.name ?? 'this member'} from "${group?.name ?? 'this group'}"? They will lose access and can only come back if you send them a request. All invite links for this group stop working.`}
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
        message={`Make ${handOverTarget?.person.name ?? 'this member'} the owner of "${group?.name ?? 'this group'}"? You will become a regular member and will no longer be able to rename, delete, or remove others.`}
        confirmText="Hand over"
        loading={actionBusy}
        icon="ribbon-outline"
        onCancel={() => setHandOverTarget(null)}
        onConfirm={confirmHandOver}
      />

      <ConfirmDialog
        visible={showLeaveConfirm}
        title={`Leave "${group?.name ?? 'group'}"?`}
        message="You will lose access to this group’s feed on this phone. Posts you already saved to your own brain stay there."
        confirmText="Leave"
        destructive
        loading={actionBusy}
        icon="exit-outline"
        onCancel={() => setShowLeaveConfirm(false)}
        onConfirm={confirmLeaveGroup}
      />

      <ConfirmDialog
        visible={showDeleteConfirm}
        title={`Delete "${group?.name ?? 'group'}"?`}
        message={`This permanently deletes "${group?.name ?? 'this group'}" and removes all ${group?.member_count ?? 0} members and its shared posts. This cannot be undone.`}
        confirmText="Delete group"
        destructive
        loading={actionBusy}
        icon="trash-outline"
        onCancel={() => setShowDeleteConfirm(false)}
        onConfirm={confirmDeleteGroup}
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
  headerSubtitle: {
    fontSize: 12,
    color: colors.textMuted,
    marginTop: 2,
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
  feedSlot: {
    backgroundColor: colors.backgroundCard,
    borderRadius: 14,
    borderWidth: 1,
    borderStyle: 'dashed',
    borderColor: colors.borderLight,
    padding: 18,
    marginBottom: 16,
    minHeight: 112,
    justifyContent: 'center',
  },
  feedSlotHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginBottom: 6,
  },
  feedSlotTitle: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.text,
  },
  feedSlotText: {
    fontSize: 13,
    color: colors.textMuted,
    lineHeight: 19,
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
    marginBottom: 12,
    backgroundColor: colors.backgroundTertiary,
  },
  detailTitle: {
    fontSize: 18,
    fontWeight: '700',
    color: colors.text,
    marginBottom: 4,
  },
  detailMeta: {
    fontSize: 13,
    color: colors.textMuted,
    marginBottom: 4,
  },
  detailAnalysedBy: {
    fontSize: 12,
    color: colors.textSecondary,
    marginBottom: 10,
  },
  detailSummary: {
    fontSize: 14,
    color: colors.textSecondary,
    lineHeight: 21,
    marginVertical: 10,
  },
  detailStatusBox: {
    fontSize: 13,
    color: colors.warning,
    marginVertical: 10,
  },
  detailFailedBox: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginVertical: 10,
    padding: 12,
    borderRadius: 10,
    backgroundColor: `${colors.error}18`,
    borderWidth: 1,
    borderColor: `${colors.error}40`,
  },
  detailFailedText: {
    fontSize: 13,
    color: colors.error,
    fontWeight: '600',
  },
  tagsWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    marginTop: 4,
    marginBottom: 12,
  },
  tagChip: {
    backgroundColor: colors.backgroundTertiary,
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderWidth: 1,
    borderColor: colors.border,
  },
  tagText: {
    fontSize: 12,
    color: colors.textSecondary,
  },
  detailActions: {
    gap: 10,
    marginTop: 12,
    paddingBottom: 12,
  },
  detailPrimaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    backgroundColor: colors.primary,
    borderRadius: 12,
    paddingVertical: 13,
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
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.border,
    paddingVertical: 13,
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
    backgroundColor: `${colors.error}18`,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: `${colors.error}40`,
    paddingVertical: 13,
  },
  detailDangerText: {
    color: colors.error,
    fontSize: 15,
    fontWeight: '600',
  },
});

export default GroupDetailScreen;
