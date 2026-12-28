import React, { useState, useEffect, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  Modal,
  TouchableOpacity,
  Image,
  ActivityIndicator,
  ScrollView,
  BackHandler,
  Switch,
  TextInput,
  KeyboardAvoidingView,
  Platform,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as Linking from 'expo-linking';
import { NativeStackScreenProps } from '@react-navigation/native-stack';
import { RootStackParamList } from '../../App';
import { colors } from '../theme/colors';
import apiService from '../services/api';
import postsCache from '../services/postsCache';
import localDb from '../services/localDb';
import hubsService from '../services/hubs';
import groupPrefsService from '../services/groupPrefs';
import outboxBridge from '../services/outboxBridge';
import * as nativeOutbox from '../services/nativeOutbox';
import { parseLink } from '../services/linkId';
import { latestSharedText } from '../services/shareLink';
import { collectionsService } from '../services/collections';
import {
  sendImmediateWatchLaterNotification,
  sendImmediateSavedNotification,
  requestGroupNotificationPermissionOnce,
} from '../services/notificationService';
import {
  MAX_GROUPS_PER_SHARE,
  buildHubShareItems,
  formatSaveButtonLabel,
  pickQuickGroups,
} from '../services/groupLogic';
import {
  GroupPreferencesMap,
  HubGroupRecord,
  SavedHub,
  groupPrefKey,
} from '../services/hubTypes';
import { formatHubError } from '../services/hubFormat';
import { randomUuidV4 } from '../services/uuid';
import { Post, Collection } from '../types';
import HubAvatar from '../components/HubAvatar';
import CustomToast from '../components/CustomToast';
import { getCollectionIconName, getCollectionIconColor } from '../constants/icons';

type Props = NativeStackScreenProps<RootStackParamList, 'ShareHandler'>;

type SelectedGroup = {
  origin: string;
  groupId: string;
  name: string;
};

type SavedConfirmation = {
  message: string;
  entryId: string | null;
  legacyHubShares: { origin: string; shareId: string }[];
  shortcode: string;
  hadBefore: boolean;
  addedCollectionId: string | null;
  personalSaved: boolean;
  undone: boolean;
};

const ShareHandlerScreen = ({ route, navigation }: Props) => {
  const [url, setUrl] = useState<string | null>(null);
  const [shareId, setShareId] = useState(0); // reprocess even if the same URL arrives
  const [processing, setProcessing] = useState(true);
  const [post, setPost] = useState<Post | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [collections, setCollections] = useState<Collection[]>([]);
  const [showCollections, setShowCollections] = useState(false);
  const [loadingCollections, setLoadingCollections] = useState(false);
  const [selectedCollectionId, setSelectedCollectionId] = useState<string | null>(null);

  // Groups state
  const [hubs, setHubs] = useState<SavedHub[]>([]);
  const [groups, setGroups] = useState<HubGroupRecord[]>([]);
  const [groupPrefs, setGroupPrefs] = useState<GroupPreferencesMap>({});
  const [selectedGroups, setSelectedGroups] = useState<SelectedGroup[]>([]);
  const [groupOnly, setGroupOnly] = useState(false);
  const [hasServer, setHasServer] = useState(false);

  // All groups modal
  const [showAllGroups, setShowAllGroups] = useState(false);
  const [groupSearch, setGroupSearch] = useState('');
  const [creatingGroup, setCreatingGroup] = useState(false);
  const [showNewGroupRow, setShowNewGroupRow] = useState(false);
  const [newGroupName, setNewGroupName] = useState('');
  const [newGroupHubOrigin, setNewGroupHubOrigin] = useState('');
  const [newGroupError, setNewGroupError] = useState<string | null>(null);

  const [isSaving, setIsSaving] = useState(false);
  const [confirmation, setConfirmation] = useState<SavedConfirmation | null>(null);
  const [undoBusy, setUndoBusy] = useState(false);
  const exitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [toast, setToast] = useState({
    visible: false,
    message: '',
    type: 'info' as 'success' | 'error' | 'warning' | 'info',
  });

  const clearExitTimer = () => {
    if (exitTimerRef.current) {
      clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
  };

  useEffect(() => {
    return () => clearExitTimer();
  }, []);

  useEffect(() => {
    getSharedUrl();
  }, [route.params?.url, route.params?.share]);

  const getSharedUrl = async () => {
    clearExitTimer();
    try {
      setProcessing(true);
      setPost(null);
      setError(null);
      setIsSaving(false);
      setShowCollections(false);
      setSelectedGroups([]);
      setSelectedCollectionId(null);
      setConfirmation(null);

      // The raw deep link first: route params have been URL-decoded more than once
      const shared =
        (await latestSharedText()) || route.params?.url || (await Linking.getInitialURL());

      if (shared) {
        setUrl(shared);
        setShareId(id => id + 1);
      } else {
        console.error('ShareHandler - No URL found');
        setError('No URL to process');
        setProcessing(false);
      }
    } catch (err) {
      console.error('Error getting shared URL:', err);
      setError('Failed to get shared URL');
      setProcessing(false);
    }
  };

  useEffect(() => {
    if (url) {
      handleUrl();
    }
  }, [url, shareId]);

  const loadGroupsContext = async () => {
    try {
      const [loadedHubs, cachedGroups, prefs, defaultGroupOnly, token, baseUrl] =
        await Promise.all([
          hubsService.loadHubs(),
          hubsService.getCachedGroups(),
          groupPrefsService.getPrefs(),
          groupPrefsService.getGroupOnlyDefault(),
          apiService.getApiToken(),
          apiService.getBaseUrl(),
        ]);
      setHubs(loadedHubs);
      setGroups(cachedGroups);
      setGroupPrefs(prefs);
      setGroupOnly(defaultGroupOnly);
      setHasServer(Boolean(token && baseUrl));
      if (loadedHubs.length > 0) {
        setNewGroupHubOrigin(loadedHubs[0].origin);
      }
    } catch {
      // Non-fatal: share sheet still works for personal saves
    }
  };

  // ── URL type helpers ──────────────────────────────────────────────────────

  const buildThumbnailUrl = (
    type: string,
    shortcode: string,
    ytId: string | null,
    sourceUrl: string,
  ): string => {
    if (type === 'youtube' && ytId) {
      return `https://img.youtube.com/vi/${ytId}/hqdefault.jpg`;
    }
    if (type === 'instagram') {
      return `https://www.instagram.com/p/${shortcode}/media/?size=m`;
    }
    if (type === 'webpage' && sourceUrl) {
      try {
        const origin = new URL(sourceUrl).origin;
        return `https://www.google.com/s2/favicons?sz=128&domain_url=${origin}`;
      } catch {
        return '';
      }
    }
    return '';
  };

  const fetchInstagramCaption = async (shortcode: string): Promise<string> => {
    try {
      const caption = await apiService.getPostInfo(`https://www.instagram.com/p/${shortcode}/`);
      if (caption && caption.title && caption.title !== 'Instagram Post') {
        return caption.title;
      }
    } catch {
      // Fall back to default title
    }
    return 'Instagram Post';
  };

  const handleUrl = async () => {
    if (!url) return;

    try {
      setError(null);

      const link = parseLink(url);
      const { shortcode, contentType: urlType } = link;

      if (!shortcode) {
        setError('Could not parse this URL');
        setProcessing(false);
        return;
      }

      const thumbnailUrl = buildThumbnailUrl(urlType, shortcode, link.videoId, link.url);
      const defaultTitle =
        urlType === 'youtube'
          ? 'YouTube Video'
          : urlType === 'webpage'
            ? 'Website'
            : 'Instagram Post';

      const tempPost: Post = {
        shortcode,
        url: link.url,
        username: '',
        title: 'Loading...',
        summary: '',
        tags: [],
        music: '',
        category: 'other',
        content_type: urlType,
        thumbnail_url: thumbnailUrl || undefined,
      };

      setPost(tempPost);
      setProcessing(false);

      loadCollections();
      loadGroupsContext();
      setShowCollections(true);

      if (urlType === 'instagram') {
        fetchInstagramCaption(shortcode)
          .then(caption => {
            setPost(prev => (prev ? { ...prev, title: caption } : null));
          })
          .catch(() => {
            setPost(prev => (prev ? { ...prev, title: defaultTitle } : null));
          });
      } else if (urlType === 'webpage') {
        fetch(link.url)
          .then(res => res.text())
          .then(html => {
            const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/im);
            const fetchedTitle = titleMatch ? titleMatch[1].trim() : defaultTitle;
            setPost(prev => (prev ? { ...prev, title: fetchedTitle } : null));
          })
          .catch(() => {
            setPost(prev => (prev ? { ...prev, title: defaultTitle } : null));
          });
      } else {
        setPost(prev => (prev ? { ...prev, title: defaultTitle } : null));
      }
    } catch (err) {
      console.error('ShareHandler - Error processing URL:', err);
      setError('Failed to process this URL');
      setProcessing(false);
    }
  };

  const showToast = (message: string, type: 'success' | 'error' | 'warning' | 'info') => {
    setToast({ visible: true, message, type });
  };

  const loadCollections = async () => {
    try {
      setLoadingCollections(true);
      const data = await collectionsService.getCollections();
      const userCollections = data.filter(
        c =>
          c.name &&
          c.id &&
          c.name !== 'All Posts' &&
          c.name !== 'Instagram Post' &&
          c.name !== 'Instagram Posts',
      );
      setCollections(userCollections);
    } catch (err) {
      console.error('Error loading collections:', err);
      showToast('Failed to load collections', 'error');
    } finally {
      setLoadingCollections(false);
    }
  };

  useEffect(() => {
    if (showCollections) {
      loadCollections();
    }
  }, [showCollections]);

  const isGroupSelected = (origin: string, groupId: string) =>
    selectedGroups.some(g => g.origin === origin && g.groupId === groupId);

  const toggleGroup = (group: HubGroupRecord) => {
    if (isSaving || confirmation) return;
    if (isGroupSelected(group.hub_origin, group.id)) {
      setSelectedGroups(prev =>
        prev.filter(g => !(g.origin === group.hub_origin && g.groupId === group.id)),
      );
      return;
    }
    if (selectedGroups.length >= MAX_GROUPS_PER_SHARE) {
      showToast(`You can pick up to ${MAX_GROUPS_PER_SHARE} groups at a time.`, 'warning');
      return;
    }
    setSelectedGroups(prev => [
      ...prev,
      { origin: group.hub_origin, groupId: group.id, name: group.name },
    ]);
  };

  const handleCreateGroupInline = async () => {
    if (creatingGroup) return;
    const trimmed = newGroupName.trim();
    if (trimmed.length < 1 || trimmed.length > 50) {
      setNewGroupError('Group name must be 1 to 50 characters.');
      return;
    }
    const targetOrigin = newGroupHubOrigin || hubs[0]?.origin;
    if (!targetOrigin) return;

    setCreatingGroup(true);
    setNewGroupError(null);
    try {
      const created = await hubsService.getClient(targetOrigin).createGroup(trimmed);
      await localDb.upsertHubGroups(targetOrigin, [created]);
      const updatedGroups = await hubsService.getCachedGroups();
      setGroups(updatedGroups);
      setNewGroupName('');
      setShowNewGroupRow(false);
      await groupPrefsService.publishShareTargets();
      requestGroupNotificationPermissionOnce().catch(() => {});

      const record: HubGroupRecord = { ...created, hub_origin: targetOrigin };
      if (selectedGroups.length < MAX_GROUPS_PER_SHARE) {
        setSelectedGroups(prev => [
          ...prev,
          { origin: record.hub_origin, groupId: record.id, name: record.name },
        ]);
      }
      showToast('Group created.', 'success');
    } catch (err) {
      setNewGroupError(formatHubError(err, 'Could not create group.'));
    } finally {
      setCreatingGroup(false);
    }
  };

  const hasGroupsSection = hubs.length > 0 || groups.length > 0;
  const effectiveGroupOnly = selectedGroups.length > 0 && groupOnly;
  const collectionsDisabled = effectiveGroupOnly;

  const quickGroups = pickQuickGroups(groups, groupPrefs, 3);
  const selectedNames = selectedGroups.map(g => g.name);
  const hubNameByOrigin = new Map(hubs.map(h => [h.origin, h.name]));

  const filteredAllGroups = groups.filter(
    g => groupSearch === '' || g.name.toLowerCase().includes(groupSearch.trim().toLowerCase()),
  );

  const performSave = async (collectionOverride?: string | null) => {
    if (!post || isSaving) return;
    setIsSaving(true);
    clearExitTimer();

    try {
      const { shortcode } = post;
      const cleanTitle = post.title === 'Loading...' ? '' : post.title;
      const savePersonal = !effectiveGroupOnly;
      const chosenCollection = savePersonal
        ? (collectionOverride !== undefined ? collectionOverride : selectedCollectionId)
        : null;

      // A placeholder counts: it is an earlier save, still being analysed. If the phone's
      // copy can't be read, assume so: undo must never delete an earlier save.
      const existingLocal = await localDb.getPost(shortcode).catch(() => undefined);
      const hadBefore = existingLocal !== null;

      let addedCollectionId: string | null = null;
      const placeholderPost: Post = { ...post, processing: true };

      if (savePersonal) {
        try {
          if (!hadBefore) {
            await postsCache.savePosts([placeholderPost]);
          }
          await postsCache.removeFailed(shortcode);
          await postsCache.markAsAnalyzing(shortcode);

          if (chosenCollection) {
            const existingIds = await collectionsService.getCollectionPosts(chosenCollection);
            if (!existingIds.includes(shortcode)) {
              await collectionsService.addPostToCollection(chosenCollection, shortcode);
              addedCollectionId = chosenCollection;
            }
            if (chosenCollection === 'default_watch_later') {
              sendImmediateWatchLaterNotification(placeholderPost).catch(() => {});
            }
          }
        } catch (err) {
          // What the phone shows meanwhile: never a reason not to send the link
          console.error('Error adding the placeholder:', err);
        }
      }

      const hubItems = buildHubShareItems(selectedGroups);
      let entryId: string | null = null;
      const legacyHubShares: { origin: string; shareId: string }[] = [];

      if (nativeOutbox.isAvailable) {
        entryId = await outboxBridge.enqueueSave({
          url: post.url,
          shortcode,
          title: cleanTitle || undefined,
          thumbnailUrl: post.thumbnail_url,
          contentType: post.content_type,
          personal: savePersonal,
          hadBefore,
          hubs: hubItems,
        });
      } else {
        // Fallback when native Android module is unavailable
        if (savePersonal) {
          await postsCache.enqueuePendingAnalysis({
            url: post.url,
            shortcode,
            title: cleanTitle,
            thumbnail_url: post.thumbnail_url,
            content_type: post.content_type,
            queuedAt: new Date().toISOString(),
          });
          postsCache.sendPendingAnalysis(shortcode);
        }
        for (const item of hubItems) {
          const newShareId = randomUuidV4();
          legacyHubShares.push({ origin: item.origin, shareId: newShareId });
          hubsService
            .getClient(item.origin)
            .shareToGroups(newShareId, {
              url: post.url,
              title: cleanTitle || undefined,
              group_ids: item.groupIds,
            })
            .catch(err => {
              console.warn('Direct group share failed:', err);
            });
        }
      }

      if (selectedGroups.length > 0) {
        await groupPrefsService.markGroupsUsed(selectedGroups);
      }

      if (savePersonal) {
        sendImmediateSavedNotification(post).catch(() => {});
      }

      // Build confirmation text
      const message =
        selectedGroups.length === 0
          ? hasServer
            ? 'Saved to my brain'
            : 'Saved on this phone'
          : effectiveGroupOnly
            ? `Shared to ${selectedNames.join(', ')}`
            : `Saved to ${hasServer ? 'my brain' : 'this phone'} + ${selectedNames.join(', ')}`;

      setConfirmation({
        message,
        entryId,
        legacyHubShares,
        shortcode,
        hadBefore,
        addedCollectionId,
        personalSaved: savePersonal,
        undone: false,
      });

      const delayMs = hasGroupsSection || selectedGroups.length > 0 ? 5000 : 600;
      exitTimerRef.current = setTimeout(() => {
        BackHandler.exitApp();
      }, delayMs);
    } catch (err) {
      console.error('Error saving shared link:', err);
      showToast('Failed to save', 'error');
      setIsSaving(false);
    }
  };

  const handleUndo = async () => {
    if (!confirmation || confirmation.undone || undoBusy) return;
    clearExitTimer();
    setUndoBusy(true);

    try {
      if (confirmation.entryId) {
        await outboxBridge.undoSave(confirmation.entryId);
      } else {
        // Non-native fallback undo
        if (confirmation.personalSaved && !confirmation.hadBefore) {
          await postsCache.removePendingAnalysis(confirmation.shortcode);
        }
        await Promise.all(
          confirmation.legacyHubShares.map(s =>
            hubsService.getClient(s.origin).undoShare(s.shareId).catch(() => {}),
          ),
        );
      }

      // Always remove a newly created placeholder, NEVER a post the user already had
      if (confirmation.personalSaved && !confirmation.hadBefore) {
        const current = await localDb.getPost(confirmation.shortcode);
        if (current && !current.analyzed_at) {
          await postsCache.removePostFromCache(confirmation.shortcode);
        }
        await postsCache.markAnalysisComplete(confirmation.shortcode);
        if (confirmation.addedCollectionId) {
          await collectionsService.removePostFromCollection(
            confirmation.addedCollectionId,
            confirmation.shortcode,
          );
        }
      }

      setConfirmation(prev => (prev ? { ...prev, undone: true } : null));
      setIsSaving(false);
      showToast('Save undone.', 'info');
    } catch (err) {
      console.error('Undo failed:', err);
      showToast('Could not undo save.', 'error');
    } finally {
      setUndoBusy(false);
    }
  };

  const handleCollectionPress = (collectionId: string) => {
    if (isSaving || collectionsDisabled || confirmation) return;
    if (selectedGroups.length > 0) {
      // Multi-destination mode: toggle collection selection and confirm via main button
      setSelectedCollectionId(prev => (prev === collectionId ? null : collectionId));
      return;
    }
    // Classic single-tap behavior when no groups are picked
    performSave(collectionId);
  };

  const saveButtonText = isSaving
    ? 'Saving...'
    : hasGroupsSection
      ? formatSaveButtonLabel({
          selectedNames,
          groupOnly: effectiveGroupOnly,
          hasServer,
        })
      : 'Done';

  if (!url && processing) {
    return (
      <View style={styles.overlayContainer}>
        <View style={styles.backdrop}>
          <View style={styles.logoContainer}>
            <Text style={styles.logoText}>🧠</Text>
            <Text style={styles.appName}>SuperBrain</Text>
            <Text style={styles.tagline}>Save it. See it. Do it.</Text>
          </View>
        </View>
        <View style={styles.bottomSheet}>
          <View style={styles.loadingContainer}>
            <ActivityIndicator size="large" color={colors.primary} />
            <Text style={styles.loadingText}>Loading...</Text>
          </View>
        </View>
      </View>
    );
  }

  if (error) {
    return (
      <View style={styles.overlayContainer}>
        <View style={styles.backdrop}>
          <View style={styles.logoContainer}>
            <Text style={styles.logoText}>🧠</Text>
            <Text style={styles.appName}>SuperBrain</Text>
            <Text style={styles.tagline}>Save it. See it. Do it.</Text>
          </View>
        </View>
        <View style={styles.bottomSheet}>
          <View style={styles.errorContainer}>
            <Text style={styles.errorIcon}>⚠️</Text>
            <Text style={styles.errorTitle}>Error</Text>
            <Text style={styles.errorMessage}>{error}</Text>
            <TouchableOpacity style={styles.closeButton} onPress={() => navigation.replace('Home')}>
              <Text style={styles.closeButtonText}>Close</Text>
            </TouchableOpacity>
          </View>
        </View>
      </View>
    );
  }

  return (
    <View style={styles.overlayContainer}>
      <View style={styles.backdrop}>
        <View style={styles.logoContainer}>
          <Text style={styles.logoText}>🧠</Text>
          <Text style={styles.appName}>SuperBrain</Text>
          <Text style={styles.tagline}>Save it. See it. Do it.</Text>
        </View>
      </View>

      <View style={styles.bottomSheet}>
        <View style={styles.handleBar} />

        {/* Post preview */}
        {post && (
          <View style={styles.postPreview}>
            {post.content_type === 'webpage' ? (
              post.thumbnail_url ? (
                <Image
                  source={{ uri: post.thumbnail_url }}
                  style={[styles.thumbnail, { backgroundColor: colors.backgroundSecondary }]}
                  resizeMode="cover"
                />
              ) : (
                <View
                  style={[
                    styles.thumbnail,
                    {
                      backgroundColor: colors.backgroundSecondary,
                      justifyContent: 'center',
                      alignItems: 'center',
                    },
                  ]}
                >
                  <Ionicons name="document-text-outline" size={32} color={colors.textSecondary} />
                </View>
              )
            ) : (
              <Image
                source={{ uri: post.thumbnail_url }}
                style={styles.thumbnail}
                resizeMode="cover"
              />
            )}
            <View style={styles.postInfo}>
              <Text style={styles.postUrl} numberOfLines={1}>
                {url}
              </Text>
              <Text style={styles.postTitle} numberOfLines={2}>
                {post.title || 'Website'}
              </Text>
            </View>
          </View>
        )}

        {confirmation ? (
          <View style={styles.confirmationBox}>
            <View style={styles.confirmationTextWrap}>
              <Ionicons
                name={confirmation.undone ? 'arrow-undo-outline' : 'checkmark-circle'}
                size={22}
                color={confirmation.undone ? colors.textSecondary : colors.success}
              />
              <Text style={styles.confirmationTitle}>
                {confirmation.undone ? 'Undone' : confirmation.message}
              </Text>
            </View>
            <View style={styles.confirmationActions}>
              {!confirmation.undone ? (
                <>
                  <TouchableOpacity
                    style={styles.undoButton}
                    onPress={handleUndo}
                    disabled={undoBusy}
                    accessibilityRole="button"
                  >
                    {undoBusy ? (
                      <ActivityIndicator size="small" color={colors.text} />
                    ) : (
                      <Text style={styles.undoButtonText}>Undo</Text>
                    )}
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={styles.dismissButton}
                    onPress={() => {
                      clearExitTimer();
                      BackHandler.exitApp();
                    }}
                    accessibilityRole="button"
                  >
                    <Text style={styles.dismissButtonText}>Close</Text>
                  </TouchableOpacity>
                </>
              ) : (
                <>
                  <TouchableOpacity
                    style={styles.undoButton}
                    onPress={() => setConfirmation(null)}
                    accessibilityRole="button"
                  >
                    <Text style={styles.undoButtonText}>Share again</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={styles.dismissButton}
                    onPress={() => {
                      clearExitTimer();
                      BackHandler.exitApp();
                    }}
                    accessibilityRole="button"
                  >
                    <Text style={styles.dismissButtonText}>Close</Text>
                  </TouchableOpacity>
                </>
              )}
            </View>
          </View>
        ) : (
          <>
            {/* Quick groups (only shown when signed in to a hub or cached groups exist) */}
            {hasGroupsSection && (
              <View style={styles.groupsSection}>
                <View style={styles.groupsHeader}>
                  <Text style={styles.sectionTitleCompact}>Share to groups</Text>
                  <TouchableOpacity
                    onPress={() => {
                      setGroupSearch('');
                      setShowNewGroupRow(false);
                      setNewGroupError(null);
                      setShowAllGroups(true);
                    }}
                    accessibilityRole="button"
                  >
                    <Text style={styles.allGroupsLink}>All groups</Text>
                  </TouchableOpacity>
                </View>

                {quickGroups.length === 0 ? (
                  <TouchableOpacity
                    style={styles.createFirstGroupRow}
                    onPress={() => {
                      setGroupSearch('');
                      setShowNewGroupRow(true);
                      setNewGroupError(null);
                      setShowAllGroups(true);
                    }}
                    accessibilityRole="button"
                  >
                    <Ionicons name="add-circle-outline" size={18} color={colors.primaryLight} />
                    <Text style={styles.createFirstGroupText}>Create a group</Text>
                  </TouchableOpacity>
                ) : (
                  <ScrollView
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    contentContainerStyle={styles.quickGroupsRow}
                  >
                    {quickGroups.map(group => {
                      const selected = isGroupSelected(group.hub_origin, group.id);
                      const pinned = Boolean(
                        groupPrefs[groupPrefKey(group.hub_origin, group.id)]?.pinned,
                      );
                      return (
                        <TouchableOpacity
                          key={groupPrefKey(group.hub_origin, group.id)}
                          style={[
                            styles.quickGroupChip,
                            selected && styles.quickGroupChipSelected,
                          ]}
                          onPress={() => toggleGroup(group)}
                          disabled={isSaving}
                          accessibilityRole="button"
                          accessibilityState={{ selected }}
                        >
                          <HubAvatar name={group.name} photoUrl={group.photo_url} size={28} />
                          <Text
                            style={[
                              styles.quickGroupName,
                              selected && styles.quickGroupNameSelected,
                            ]}
                            numberOfLines={1}
                          >
                            {group.name}
                          </Text>
                          {selected ? (
                            <Ionicons name="checkmark-circle" size={18} color={colors.primaryLight} />
                          ) : pinned ? (
                            <Ionicons name="pin" size={13} color={colors.textMuted} />
                          ) : null}
                        </TouchableOpacity>
                      );
                    })}
                  </ScrollView>
                )}

                {selectedGroups.length > 0 && (
                  <View style={styles.groupOnlyRow}>
                    <View style={styles.groupOnlyTextWrap}>
                      <Text style={styles.groupOnlyTitle}>Group only</Text>
                      <Text style={styles.groupOnlySubtitle}>
                        Skip saving to your own library
                      </Text>
                    </View>
                    <Switch
                      value={groupOnly}
                      onValueChange={setGroupOnly}
                      disabled={isSaving}
                      trackColor={{ false: colors.border, true: colors.primary }}
                      thumbColor="#fff"
                      accessibilityLabel="Group only"
                    />
                  </View>
                )}
              </View>
            )}

            <View style={styles.collectionsHeader}>
              <Text style={styles.sectionTitleCompact}>Select Collection</Text>
              {collectionsDisabled && (
                <Text style={styles.collectionsDisabledNote}>Off for group-only saves</Text>
              )}
            </View>

            {loadingCollections ? (
              <View style={styles.collectionsLoading}>
                <ActivityIndicator size="small" color={colors.primary} />
              </View>
            ) : collections.length === 0 ? (
              <View style={styles.emptyCollections}>
                <Text style={styles.emptyText}>No collections yet</Text>
                <Text style={styles.emptySubtext}>Create one in the Library tab</Text>
              </View>
            ) : (
              <ScrollView
                horizontal
                style={[styles.collectionsScroll, collectionsDisabled && styles.sectionDisabled]}
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.collectionsContent}
              >
                {collections.map(collection => {
                  const isSelected = !collectionsDisabled && selectedCollectionId === collection.id;
                  return (
                    <TouchableOpacity
                      key={collection.id}
                      style={[
                        styles.collectionCard,
                        isSelected && styles.collectionCardSelected,
                        (isSaving || collectionsDisabled) && styles.collectionCardDisabled,
                      ]}
                      onPress={() => handleCollectionPress(collection.id)}
                      disabled={isSaving || collectionsDisabled}
                    >
                      <Ionicons
                        name={getCollectionIconName(collection.id, collection.icon) as any}
                        size={28}
                        color={getCollectionIconColor(collection.id, collection.icon)}
                      />
                      <Text style={styles.collectionCardName} numberOfLines={2}>
                        {collection.name}
                      </Text>
                      <Text style={styles.collectionCardCount}>
                        {collection.postIds.length}{' '}
                        {collection.postIds.length === 1 ? 'post' : 'posts'}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </ScrollView>
            )}

            <TouchableOpacity
              style={[styles.doneButton, isSaving && styles.doneButtonDisabled]}
              onPress={() => performSave()}
              disabled={isSaving}
            >
              <Text style={styles.doneButtonText}>{saveButtonText}</Text>
            </TouchableOpacity>
          </>
        )}
      </View>

      {/* All groups modal */}
      <Modal
        visible={showAllGroups}
        transparent
        animationType="slide"
        onRequestClose={() => setShowAllGroups(false)}
      >
        <KeyboardAvoidingView
          style={styles.modalOverlay}
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        >
          <View style={styles.modalSheet}>
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle}>All groups</Text>
              <TouchableOpacity
                onPress={() => setShowAllGroups(false)}
                accessibilityRole="button"
                accessibilityLabel="Close groups list"
              >
                <Ionicons name="close" size={24} color={colors.textMuted} />
              </TouchableOpacity>
            </View>

            <Text style={styles.modalHint}>
              Pick up to {MAX_GROUPS_PER_SHARE} groups ({selectedGroups.length}/{MAX_GROUPS_PER_SHARE} selected).
            </Text>

            <View style={styles.searchBar}>
              <Ionicons name="search" size={18} color={colors.textMuted} />
              <TextInput
                style={styles.searchInput}
                value={groupSearch}
                onChangeText={setGroupSearch}
                placeholder="Search groups"
                placeholderTextColor={colors.textMuted}
              />
              {groupSearch !== '' && (
                <TouchableOpacity onPress={() => setGroupSearch('')}>
                  <Ionicons name="close-circle" size={18} color={colors.textMuted} />
                </TouchableOpacity>
              )}
            </View>

            <ScrollView style={styles.modalList}>
              {filteredAllGroups.length === 0 ? (
                <Text style={styles.modalEmptyText}>
                  {groupSearch ? 'No matching groups.' : 'No groups yet.'}
                </Text>
              ) : (
                filteredAllGroups.map(group => {
                  const selected = isGroupSelected(group.hub_origin, group.id);
                  const pinned = Boolean(
                    groupPrefs[groupPrefKey(group.hub_origin, group.id)]?.pinned,
                  );
                  return (
                    <TouchableOpacity
                      key={groupPrefKey(group.hub_origin, group.id)}
                      style={[styles.groupRow, selected && styles.groupRowSelected]}
                      onPress={() => toggleGroup(group)}
                    >
                      <HubAvatar name={group.name} photoUrl={group.photo_url} size={38} />
                      <View style={styles.groupRowInfo}>
                        <Text style={styles.groupRowName} numberOfLines={1}>
                          {group.name}
                        </Text>
                        <Text style={styles.groupRowMeta} numberOfLines={1}>
                          {group.member_count} {group.member_count === 1 ? 'member' : 'members'}
                          {hubs.length > 1
                            ? ` · ${hubNameByOrigin.get(group.hub_origin) ?? group.hub_origin}`
                            : ''}
                          {pinned ? ' · Pinned' : ''}
                        </Text>
                      </View>
                      <Ionicons
                        name={selected ? 'checkbox' : 'square-outline'}
                        size={22}
                        color={selected ? colors.primaryLight : colors.textMuted}
                      />
                    </TouchableOpacity>
                  );
                })
              )}
            </ScrollView>

            {showNewGroupRow ? (
              <View style={styles.newGroupBox}>
                {hubs.length > 1 && (
                  <ScrollView
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    style={styles.hubPickerRow}
                  >
                    {hubs.map(h => (
                      <TouchableOpacity
                        key={h.origin}
                        style={[
                          styles.hubPickerChip,
                          newGroupHubOrigin === h.origin && styles.hubPickerChipActive,
                        ]}
                        onPress={() => setNewGroupHubOrigin(h.origin)}
                      >
                        <Text
                          style={[
                            styles.hubPickerChipText,
                            newGroupHubOrigin === h.origin && styles.hubPickerChipTextActive,
                          ]}
                        >
                          {h.name}
                        </Text>
                      </TouchableOpacity>
                    ))}
                  </ScrollView>
                )}
                <View style={styles.newGroupInputRow}>
                  <TextInput
                    style={styles.newGroupInput}
                    value={newGroupName}
                    onChangeText={t => {
                      setNewGroupName(t);
                      if (newGroupError) setNewGroupError(null);
                    }}
                    placeholder="Group name"
                    placeholderTextColor={colors.textMuted}
                    maxLength={50}
                    autoFocus
                  />
                  <TouchableOpacity
                    style={[styles.newGroupCreateBtn, creatingGroup && styles.doneButtonDisabled]}
                    onPress={handleCreateGroupInline}
                    disabled={creatingGroup}
                  >
                    {creatingGroup ? (
                      <ActivityIndicator size="small" color="#fff" />
                    ) : (
                      <Text style={styles.newGroupCreateText}>Create</Text>
                    )}
                  </TouchableOpacity>
                </View>
                {newGroupError && <Text style={styles.newGroupError}>{newGroupError}</Text>}
              </View>
            ) : (
              <View style={styles.modalFooter}>
                <TouchableOpacity
                  style={styles.newGroupTrigger}
                  onPress={() => setShowNewGroupRow(true)}
                  disabled={hubs.length === 0}
                >
                  <Ionicons name="add-circle-outline" size={20} color={colors.primaryLight} />
                  <Text style={styles.newGroupTriggerText}>New group</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={styles.modalDoneBtn}
                  onPress={() => setShowAllGroups(false)}
                >
                  <Text style={styles.modalDoneText}>Done</Text>
                </TouchableOpacity>
              </View>
            )}
          </View>
        </KeyboardAvoidingView>
      </Modal>

      <CustomToast
        visible={toast.visible}
        message={toast.message}
        type={toast.type}
        onHide={() => setToast({ ...toast, visible: false })}
      />
    </View>
  );
};

const styles = StyleSheet.create({
  overlayContainer: {
    flex: 1,
    justifyContent: 'flex-end',
    backgroundColor: colors.background,
  },
  backdrop: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: colors.background,
    justifyContent: 'center',
    alignItems: 'center',
    paddingBottom: 200,
  },
  logoContainer: {
    alignItems: 'center',
  },
  logoText: {
    fontSize: 80,
    marginBottom: 16,
  },
  appName: {
    fontSize: 32,
    fontWeight: '700',
    color: colors.text,
    letterSpacing: 1,
    marginBottom: 8,
  },
  tagline: {
    fontSize: 18,
    fontWeight: '500',
    color: colors.textMuted,
    letterSpacing: 0.5,
  },
  bottomSheet: {
    backgroundColor: colors.background,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    paddingTop: 8,
    paddingHorizontal: 20,
    paddingBottom: 36,
    maxHeight: '72%',
  },
  handleBar: {
    width: 40,
    height: 4,
    backgroundColor: colors.border,
    borderRadius: 2,
    alignSelf: 'center',
    marginBottom: 14,
  },
  postPreview: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.backgroundCard,
    padding: 10,
    borderRadius: 12,
    marginBottom: 14,
    borderWidth: 1,
    borderColor: colors.border,
  },
  thumbnail: {
    width: 56,
    height: 56,
    borderRadius: 8,
    marginRight: 12,
  },
  postInfo: {
    flex: 1,
  },
  postUrl: {
    fontSize: 11,
    color: colors.textMuted,
    marginBottom: 4,
  },
  postTitle: {
    fontSize: 14,
    fontWeight: '600',
    color: colors.text,
  },
  groupsSection: {
    marginBottom: 12,
  },
  groupsHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 8,
  },
  sectionTitleCompact: {
    fontSize: 15,
    fontWeight: '700',
    color: colors.text,
  },
  allGroupsLink: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.primaryLight,
  },
  quickGroupsRow: {
    gap: 8,
    paddingRight: 12,
  },
  quickGroupChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: colors.backgroundCard,
    borderRadius: 20,
    paddingVertical: 6,
    paddingLeft: 6,
    paddingRight: 12,
    borderWidth: 1,
    borderColor: colors.border,
    maxWidth: 170,
  },
  quickGroupChipSelected: {
    borderColor: colors.primary,
    backgroundColor: `${colors.primary}20`,
  },
  quickGroupName: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.text,
    flexShrink: 1,
  },
  quickGroupNameSelected: {
    color: colors.primaryLight,
  },
  createFirstGroupRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 10,
    paddingHorizontal: 12,
    borderRadius: 10,
    backgroundColor: colors.backgroundCard,
    borderWidth: 1,
    borderColor: colors.border,
  },
  createFirstGroupText: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.primaryLight,
  },
  groupOnlyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 10,
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 10,
    backgroundColor: colors.backgroundCard,
    borderWidth: 1,
    borderColor: colors.border,
  },
  groupOnlyTextWrap: {
    flex: 1,
    marginRight: 12,
  },
  groupOnlyTitle: {
    fontSize: 14,
    fontWeight: '600',
    color: colors.text,
  },
  groupOnlySubtitle: {
    fontSize: 12,
    color: colors.textMuted,
    marginTop: 1,
  },
  collectionsHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 10,
  },
  collectionsDisabledNote: {
    fontSize: 12,
    color: colors.textMuted,
  },
  sectionDisabled: {
    opacity: 0.45,
  },
  collectionsLoading: {
    padding: 16,
    alignItems: 'center',
  },
  collectionsScroll: {
    marginBottom: 14,
    maxHeight: 112,
  },
  collectionsContent: {
    paddingRight: 20,
  },
  collectionCard: {
    width: 106,
    backgroundColor: colors.backgroundCard,
    borderRadius: 12,
    padding: 10,
    marginRight: 10,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
  },
  collectionCardSelected: {
    borderColor: colors.primary,
    backgroundColor: `${colors.primary}20`,
  },
  collectionCardName: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.text,
    textAlign: 'center',
    marginTop: 4,
    marginBottom: 2,
  },
  collectionCardCount: {
    fontSize: 11,
    color: colors.textMuted,
  },
  collectionCardDisabled: {
    opacity: 0.5,
  },
  emptyCollections: {
    padding: 16,
    alignItems: 'center',
  },
  emptyText: {
    fontSize: 14,
    color: colors.textSecondary,
    marginBottom: 4,
  },
  emptySubtext: {
    fontSize: 12,
    color: colors.textMuted,
  },
  doneButton: {
    paddingVertical: 15,
    borderRadius: 12,
    backgroundColor: colors.primary,
    alignItems: 'center',
  },
  doneButtonDisabled: {
    backgroundColor: colors.textMuted,
    opacity: 0.6,
  },
  doneButtonText: {
    fontSize: 15,
    fontWeight: '600',
    color: '#fff',
  },
  confirmationBox: {
    backgroundColor: colors.backgroundCard,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 16,
    gap: 14,
  },
  confirmationTextWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  confirmationTitle: {
    flex: 1,
    fontSize: 15,
    fontWeight: '600',
    color: colors.text,
  },
  confirmationActions: {
    flexDirection: 'row',
    gap: 10,
  },
  undoButton: {
    flex: 1,
    paddingVertical: 12,
    borderRadius: 10,
    backgroundColor: colors.backgroundTertiary,
    borderWidth: 1,
    borderColor: colors.borderLight,
    alignItems: 'center',
  },
  undoButtonText: {
    fontSize: 14,
    fontWeight: '600',
    color: colors.text,
  },
  dismissButton: {
    flex: 1,
    paddingVertical: 12,
    borderRadius: 10,
    backgroundColor: colors.primary,
    alignItems: 'center',
  },
  dismissButtonText: {
    fontSize: 14,
    fontWeight: '600',
    color: '#fff',
  },
  modalOverlay: {
    flex: 1,
    backgroundColor: colors.overlay,
    justifyContent: 'flex-end',
  },
  modalSheet: {
    backgroundColor: colors.backgroundCard,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    padding: 20,
    maxHeight: '78%',
    borderTopWidth: 1,
    borderColor: colors.border,
  },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 4,
  },
  modalTitle: {
    fontSize: 19,
    fontWeight: '700',
    color: colors.text,
  },
  modalHint: {
    fontSize: 12,
    color: colors.textMuted,
    marginBottom: 12,
  },
  searchBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: colors.background,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: 12,
    marginBottom: 12,
  },
  searchInput: {
    flex: 1,
    color: colors.text,
    fontSize: 14,
    paddingVertical: 10,
  },
  modalList: {
    maxHeight: 280,
    marginBottom: 12,
  },
  modalEmptyText: {
    textAlign: 'center',
    color: colors.textMuted,
    fontSize: 14,
    paddingVertical: 24,
  },
  groupRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 10,
    paddingHorizontal: 10,
    borderRadius: 10,
    marginBottom: 6,
    borderWidth: 1,
    borderColor: 'transparent',
  },
  groupRowSelected: {
    backgroundColor: `${colors.primary}18`,
    borderColor: `${colors.primary}50`,
  },
  groupRowInfo: {
    flex: 1,
  },
  groupRowName: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.text,
  },
  groupRowMeta: {
    fontSize: 12,
    color: colors.textMuted,
    marginTop: 2,
  },
  modalFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    paddingTop: 8,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  newGroupTrigger: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 10,
  },
  newGroupTriggerText: {
    fontSize: 14,
    fontWeight: '600',
    color: colors.primaryLight,
  },
  modalDoneBtn: {
    backgroundColor: colors.primary,
    paddingHorizontal: 20,
    paddingVertical: 10,
    borderRadius: 10,
  },
  modalDoneText: {
    color: '#fff',
    fontWeight: '600',
    fontSize: 14,
  },
  newGroupBox: {
    paddingTop: 10,
    borderTopWidth: 1,
    borderTopColor: colors.border,
    gap: 8,
  },
  hubPickerRow: {
    marginBottom: 4,
  },
  hubPickerChip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: colors.background,
    borderWidth: 1,
    borderColor: colors.border,
    marginRight: 8,
  },
  hubPickerChipActive: {
    borderColor: colors.primary,
    backgroundColor: `${colors.primary}20`,
  },
  hubPickerChipText: {
    color: colors.textSecondary,
    fontSize: 12,
    fontWeight: '600',
  },
  hubPickerChipTextActive: {
    color: colors.primaryLight,
  },
  newGroupInputRow: {
    flexDirection: 'row',
    gap: 8,
  },
  newGroupInput: {
    flex: 1,
    backgroundColor: colors.background,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    color: colors.text,
    fontSize: 14,
  },
  newGroupCreateBtn: {
    backgroundColor: colors.primary,
    borderRadius: 10,
    paddingHorizontal: 16,
    justifyContent: 'center',
    alignItems: 'center',
  },
  newGroupCreateText: {
    color: '#fff',
    fontWeight: '600',
    fontSize: 14,
  },
  newGroupError: {
    color: '#fca5a5',
    fontSize: 12,
  },
  loadingContainer: {
    padding: 40,
    alignItems: 'center',
  },
  loadingText: {
    color: colors.text,
    fontSize: 16,
    marginTop: 16,
  },
  errorContainer: {
    padding: 40,
    alignItems: 'center',
  },
  errorIcon: {
    fontSize: 48,
    marginBottom: 16,
  },
  errorTitle: {
    fontSize: 24,
    fontWeight: '700',
    color: colors.text,
    marginBottom: 12,
  },
  errorMessage: {
    fontSize: 16,
    color: colors.textSecondary,
    textAlign: 'center',
    marginBottom: 24,
  },
  closeButton: {
    paddingVertical: 16,
    paddingHorizontal: 32,
    backgroundColor: colors.primary,
    borderRadius: 12,
    alignItems: 'center',
  },
  closeButtonText: {
    fontSize: 16,
    fontWeight: '600',
    color: '#fff',
  },
});

export default ShareHandlerScreen;
