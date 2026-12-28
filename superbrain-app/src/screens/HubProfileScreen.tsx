import React, { useState, useEffect, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TextInput,
  TouchableOpacity,
  ActivityIndicator,
  Switch,
  KeyboardAvoidingView,
  Platform,
  StatusBar,
  RefreshControl,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { NativeStackScreenProps } from '@react-navigation/native-stack';
import { RootStackParamList } from '../../App';
import { colors } from '../theme/colors';
import hubsService from '../services/hubs';
import apiService from '../services/api';
import {
  classifyOwnServerHubsError,
  linkOwnServerToHub,
  unlinkOwnServerFromHub,
} from '../services/groupLogic';
import {
  Device,
  OwnServerHubLink,
  isHubApiError,
  Me,
  OwningGroupSummary,
  SavedHub,
} from '../services/hubTypes';
import {
  formatHubError,
  formatRelativeTime,
  isOfflineHubError,
  pickHubPhoto,
} from '../services/hubFormat';
import { isLocalOrPrivateOrigin, validateHandle } from '../services/hubAddress';
import HubAvatar from '../components/HubAvatar';
import ConfirmDialog from '../components/ConfirmDialog';
import CustomToast from '../components/CustomToast';

type Props = NativeStackScreenProps<RootStackParamList, 'HubProfile'>;

const HubProfileScreen = ({ navigation, route }: Props) => {
  const { hubOrigin } = route.params;

  const [hub, setHub] = useState<SavedHub | null>(null);
  const [me, setMe] = useState<Me | null>(null);
  const [name, setName] = useState('');
  const [handle, setHandle] = useState('');
  const [isPublic, setIsPublic] = useState(false);
  const [devices, setDevices] = useState<Device[]>([]);

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [offline, setOffline] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [saving, setSaving] = useState(false);
  const [uploadingPhoto, setUploadingPhoto] = useState(false);
  const [profileError, setProfileError] = useState<string | null>(null);

  const [revokeTarget, setRevokeTarget] = useState<Device | null>(null);
  const [revoking, setRevoking] = useState(false);

  const [showSignOutConfirm, setShowSignOutConfirm] = useState(false);
  const [signingOut, setSigningOut] = useState(false);

  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [deletingAccount, setDeletingAccount] = useState(false);
  const [blockingGroups, setBlockingGroups] = useState<OwningGroupSummary[]>([]);

  // Own-server summary linking
  const [hasOwnServer, setHasOwnServer] = useState(false);
  const [serverLink, setServerLink] = useState<OwnServerHubLink | null>(null);
  const [serverNeedsUpdate, setServerNeedsUpdate] = useState(false);
  const [serverLinkBusy, setServerLinkBusy] = useState(false);
  const [serverLinkError, setServerLinkError] = useState<string | null>(null);

  const [toast, setToast] = useState({
    visible: false,
    message: '',
    type: 'info' as 'success' | 'error' | 'warning' | 'info',
  });

  const busyRef = useRef(false);

  const showToast = (message: string, type: 'success' | 'error' | 'warning' | 'info') => {
    setToast({ visible: true, message, type });
  };

  const applyMe = (profile: Me) => {
    setMe(profile);
    setName(profile.name ?? '');
    setHandle(profile.handle ?? '');
    setIsPublic(Boolean(profile.is_public));
  };

  const loadData = async (isRefresh = false) => {
    try {
      if (isRefresh) setRefreshing(true);
      else setLoading(true);
      setLoadError(null);
      setOffline(false);

      const saved = await hubsService.getHub(hubOrigin);
      if (!saved) {
        navigation.goBack();
        return;
      }
      setHub(saved);
      applyMe(saved.me);

      const client = hubsService.getClient(hubOrigin);
      const [freshMe, deviceList] = await Promise.all([
        client.getMe(),
        client.getMyDevices(),
      ]);
      applyMe(freshMe);
      setDevices(deviceList);
      await hubsService.updateHubMe(hubOrigin, freshMe);

      // Load own server link status (never fails the profile load)
      await loadServerLinkState();
    } catch (err) {
      if (isHubApiError(err) && err.code === 'unauthorized') {
        showToast('Signed out because your session expired.', 'warning');
        navigation.goBack();
        return;
      }
      if (isOfflineHubError(err)) {
        setOffline(true);
      } else {
        setLoadError(formatHubError(err, 'Could not load your profile.'));
      }
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  };

  useEffect(() => {
    loadData(false);
  }, [hubOrigin]);

  const loadServerLinkState = async () => {
    setServerLinkError(null);
    setServerNeedsUpdate(false);
    const serverCfg = apiService.getCurrentServerConfig();
    if (!serverCfg) {
      setHasOwnServer(false);
      setServerLink(null);
      return;
    }
    setHasOwnServer(true);
    try {
      const linked = await apiService.getLinkedHubs();
      const match = linked.find(h => h.origin === hubOrigin) ?? null;
      setServerLink(match);
    } catch (err) {
      if (classifyOwnServerHubsError(err) === 'needs_update') {
        setServerNeedsUpdate(true);
        setServerLink(null);
      } else {
        setServerLinkError('Could not check your server.');
      }
    }
  };

  const handleToggleServerLink = async (next: boolean) => {
    if (serverLinkBusy || !hasOwnServer || serverNeedsUpdate) return;
    setServerLinkBusy(true);
    setServerLinkError(null);
    try {
      if (next) {
        const result = await linkOwnServerToHub({
          origin: hubOrigin,
          serverName: 'SuperBrain server',
          createHubServer: serverName => hubsService.getClient(hubOrigin).createServer(serverName),
          putOwnServerHub: payload => apiService.putLinkedHub(payload),
          deleteHubServer: serverId => hubsService.getClient(hubOrigin).deleteServer(serverId),
        });
        setServerLink(result);
        showToast('Server linked for summaries.', 'success');
      } else {
        await unlinkOwnServerFromHub({
          origin: hubOrigin,
          serverId: serverLink?.server_id ?? null,
          deleteOwnServerHub: o => apiService.deleteLinkedHub(o),
          deleteHubServer: serverId => hubsService.getClient(hubOrigin).deleteServer(serverId),
        });
        setServerLink(null);
        showToast('Server unlinked.', 'info');
      }
    } catch (err) {
      if (classifyOwnServerHubsError(err) === 'needs_update') {
        setServerNeedsUpdate(true);
        setServerLinkError('Update your server to link it to a hub.');
      } else {
        setServerLinkError(formatHubError(err, 'Could not update server link.'));
      }
    } finally {
      setServerLinkBusy(false);
    }
  };

  const handleSaveProfile = async () => {
    if (busyRef.current || !me) return;
    setProfileError(null);

    const trimmedName = name.trim();
    const trimmedHandle = handle.trim().toLowerCase();

    if (!trimmedName) {
      setProfileError('Enter a display name.');
      return;
    }
    if (trimmedHandle) {
      const handleIssue = validateHandle(trimmedHandle);
      if (handleIssue) {
        setProfileError(handleIssue);
        return;
      }
    }
    if (isPublic && !trimmedHandle) {
      setProfileError('Choose a handle before making your profile public.');
      return;
    }

    busyRef.current = true;
    setSaving(true);
    try {
      const patch: { name?: string; handle?: string; is_public?: boolean } = {
        name: trimmedName,
        is_public: isPublic,
      };
      if (trimmedHandle && trimmedHandle !== (me.handle ?? '')) {
        patch.handle = trimmedHandle;
      }
      const updated = await hubsService.getClient(hubOrigin).updateMe(patch);
      applyMe(updated);
      await hubsService.updateHubMe(hubOrigin, updated);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      showToast('Profile saved.', 'success');
    } catch (err) {
      if (isHubApiError(err) && err.code === 'unauthorized') {
        navigation.goBack();
        return;
      }
      setProfileError(formatHubError(err, 'Could not save your profile.'));
    } finally {
      setSaving(false);
      busyRef.current = false;
    }
  };

  const handleTogglePublic = (next: boolean) => {
    if (next && !handle.trim()) {
      setProfileError('Choose a handle before making your profile public.');
      return;
    }
    setProfileError(null);
    setIsPublic(next);
  };

  const handlePickPhoto = async () => {
    if (busyRef.current) return;
    try {
      const photo = await pickHubPhoto();
      if (!photo) return;
      busyRef.current = true;
      setUploadingPhoto(true);
      const updated = await hubsService.getClient(hubOrigin).uploadMyPhoto(photo);
      applyMe(updated);
      await hubsService.updateHubMe(hubOrigin, updated);
      showToast('Photo updated.', 'success');
    } catch (err) {
      showToast(formatHubError(err, 'Could not update photo.'), 'error');
    } finally {
      setUploadingPhoto(false);
      busyRef.current = false;
    }
  };

  const handleRemovePhoto = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setUploadingPhoto(true);
    try {
      const updated = await hubsService.getClient(hubOrigin).deleteMyPhoto();
      applyMe(updated);
      await hubsService.updateHubMe(hubOrigin, updated);
      showToast('Photo removed.', 'success');
    } catch (err) {
      showToast(formatHubError(err, 'Could not remove photo.'), 'error');
    } finally {
      setUploadingPhoto(false);
      busyRef.current = false;
    }
  };

  const confirmRevokeDevice = async () => {
    if (!revokeTarget || busyRef.current) return;
    busyRef.current = true;
    setRevoking(true);
    try {
      await hubsService.getClient(hubOrigin).revokeDevice(revokeTarget.id);
      setDevices(prev => prev.filter(d => d.id !== revokeTarget.id));
      setRevokeTarget(null);
      showToast('Device signed out.', 'success');
    } catch (err) {
      showToast(formatHubError(err, 'Could not sign out that device.'), 'error');
    } finally {
      setRevoking(false);
      busyRef.current = false;
    }
  };

  const confirmSignOut = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setSigningOut(true);
    try {
      await hubsService.signOut(hubOrigin);
      setShowSignOutConfirm(false);
      navigation.goBack();
    } finally {
      setSigningOut(false);
      busyRef.current = false;
    }
  };

  const confirmDeleteAccount = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setDeletingAccount(true);
    setBlockingGroups([]);
    try {
      await hubsService.getClient(hubOrigin).deleteAccount();
      await hubsService.finishAccountDeleted(hubOrigin);
      setShowDeleteConfirm(false);
      navigation.goBack();
    } catch (err) {
      setShowDeleteConfirm(false);
      if (isHubApiError(err) && err.code === 'owns_groups') {
        setBlockingGroups(err.groups ?? []);
        showToast('Hand over or delete your groups before deleting your account.', 'warning');
      } else {
        showToast(formatHubError(err, 'Could not delete account.'), 'error');
      }
    } finally {
      setDeletingAccount(false);
      busyRef.current = false;
    }
  };

  if (loading && !me) {
    return (
      <View style={styles.loadingContainer}>
        <ActivityIndicator size="large" color={colors.primary} />
      </View>
    );
  }

  return (
    <KeyboardAvoidingView
      style={styles.container}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
    >
      <StatusBar barStyle="light-content" backgroundColor={colors.background} />
      <ScrollView
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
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
              {hub?.name || 'Hub Profile'}
            </Text>
            <Text style={styles.headerSubtitle} numberOfLines={1}>
              {hubOrigin}
            </Text>
          </View>
        </View>

        {offline && (
          <View style={styles.bannerWarning}>
            <Ionicons name="cloud-offline-outline" size={18} color={colors.warning} />
            <Text style={styles.bannerText}>
              You’re offline. Showing your last saved profile.
            </Text>
          </View>
        )}

        {loadError && (
          <View style={styles.bannerError}>
            <Ionicons name="alert-circle" size={18} color={colors.error} />
            <Text style={styles.bannerErrorText}>{loadError}</Text>
          </View>
        )}

        {blockingGroups.length > 0 && (
          <View style={styles.blockingCard}>
            <Text style={styles.blockingTitle}>Hand over or delete these groups first</Text>
            <Text style={styles.blockingText}>
              You own groups that still have other members. Open each one to hand it over or delete it, then try deleting your account again:
            </Text>
            {blockingGroups.map(g => (
              <TouchableOpacity
                key={g.id}
                style={styles.blockingGroupRow}
                onPress={() => navigation.navigate('GroupDetail', { hubOrigin, groupId: g.id })}
              >
                <Text style={styles.blockingGroupName}>{g.name}</Text>
                <Ionicons name="chevron-forward" size={18} color={colors.textMuted} />
              </TouchableOpacity>
            ))}
          </View>
        )}

        {/* Photo */}
        <View style={styles.card}>
          <View style={styles.photoRow}>
            <HubAvatar name={name || me?.name || '?'} photoUrl={me?.photo_url} size={68} />
            <View style={styles.photoActions}>
              <TouchableOpacity
                style={[styles.photoButton, uploadingPhoto && styles.buttonDisabled]}
                onPress={handlePickPhoto}
                disabled={uploadingPhoto}
                accessibilityRole="button"
                accessibilityLabel="Change profile photo"
              >
                {uploadingPhoto ? (
                  <ActivityIndicator size="small" color="#fff" />
                ) : (
                  <>
                    <Ionicons name="image-outline" size={16} color="#fff" />
                    <Text style={styles.photoButtonText}>
                      {me?.photo_url ? 'Change photo' : 'Upload photo'}
                    </Text>
                  </>
                )}
              </TouchableOpacity>
              {me?.photo_url && (
                <TouchableOpacity
                  style={styles.photoRemoveButton}
                  onPress={handleRemovePhoto}
                  disabled={uploadingPhoto}
                  accessibilityRole="button"
                  accessibilityLabel="Remove profile photo"
                >
                  <Text style={styles.photoRemoveText}>Remove</Text>
                </TouchableOpacity>
              )}
              <Text style={styles.photoHint}>JPEG, PNG, or WebP · max 5 MB</Text>
            </View>
          </View>

          <Text style={styles.inputLabel}>Email (only visible to you)</Text>
          <Text style={styles.readOnlyValue}>{me?.email || ''}</Text>

          <Text style={styles.inputLabel}>Display name</Text>
          <TextInput
            style={styles.input}
            value={name}
            onChangeText={setName}
            placeholder="Your name"
            placeholderTextColor={colors.textMuted}
            maxLength={60}
            editable={!saving}
          />

          <Text style={styles.inputLabel}>Handle</Text>
          <TextInput
            style={styles.input}
            value={handle}
            onChangeText={text => {
              setHandle(text.toLowerCase().replace(/[^a-z0-9_]/g, ''));
              if (profileError) setProfileError(null);
            }}
            placeholder="your_handle"
            placeholderTextColor={colors.textMuted}
            autoCapitalize="none"
            autoCorrect={false}
            maxLength={20}
            editable={!saving}
          />
          <Text style={styles.hint}>3–20 lowercase letters, numbers, or underscores.</Text>

          <View style={styles.switchRow}>
            <View style={styles.switchTextWrap}>
              <Text style={styles.switchTitle}>Public profile</Text>
              <Text style={styles.switchSubtitle}>
                When on, people on this hub can find you by your handle and send you group requests.
              </Text>
            </View>
            <Switch
              value={isPublic}
              onValueChange={handleTogglePublic}
              disabled={saving}
              trackColor={{ false: colors.border, true: colors.primary }}
              thumbColor="#fff"
              accessibilityLabel="Public profile"
            />
          </View>

          {profileError && (
            <View style={styles.errorBox}>
              <Ionicons name="alert-circle" size={18} color={colors.error} />
              <Text style={styles.errorText}>{profileError}</Text>
            </View>
          )}

          <TouchableOpacity
            style={[styles.primaryButton, saving && styles.buttonDisabled]}
            onPress={handleSaveProfile}
            disabled={saving}
            accessibilityRole="button"
          >
            {saving ? (
              <ActivityIndicator color="#fff" />
            ) : (
              <Text style={styles.primaryButtonText}>Save profile</Text>
            )}
          </TouchableOpacity>
        </View>

        {/* Use my server for summaries */}
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Summaries</Text>
          <View style={styles.card}>
            <View style={[styles.switchRow, { borderTopWidth: 0, paddingTop: 0, marginBottom: 4 }]}>
              <View style={styles.switchTextWrap}>
                <Text style={styles.switchTitle}>Use my server for summaries</Text>
                <Text style={styles.switchSubtitle}>
                  Links you share are analysed by your server, and only the summary and picture are sent. Whoever runs this hub could check if a link is in your library, so use this only with a hub you trust.
                </Text>
              </View>
              {serverLinkBusy ? (
                <ActivityIndicator size="small" color={colors.primary} />
              ) : (
                <Switch
                  value={Boolean(serverLink)}
                  onValueChange={handleToggleServerLink}
                  disabled={!hasOwnServer || serverNeedsUpdate || serverLinkBusy}
                  trackColor={{ false: colors.border, true: colors.primary }}
                  thumbColor="#fff"
                  accessibilityLabel="Use my server for summaries"
                />
              )}
            </View>

            {!hasOwnServer && (
              <Text style={styles.serverStatusText}>
                Set up your server in Settings to link it.
              </Text>
            )}
            {serverNeedsUpdate && (
              <Text style={styles.serverStatusWarning}>
                Update your server to use this feature.
              </Text>
            )}
            {serverLink && (
              <Text
                style={
                  serverLink.status === 'ok'
                    ? styles.serverStatusOk
                    : styles.serverStatusWarning
                }
              >
                {serverLink.status === 'ok'
                  ? 'Working'
                  : serverLink.status === 'unreachable'
                    ? "Can't reach the hub"
                    : 'Needs linking again'}
              </Text>
            )}
            {isLocalOrPrivateOrigin(hubOrigin) && hasOwnServer && !serverNeedsUpdate && (
              <Text style={styles.serverStatusText}>
                This hub uses a local or private address, so your server may not be able to reach it.
              </Text>
            )}
            {serverLinkError && (
              <Text style={styles.serverStatusError}>{serverLinkError}</Text>
            )}
          </View>
        </View>

        {/* Signed-in phones */}
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Signed-in phones</Text>
          <View style={styles.card}>
            {devices.length === 0 ? (
              <Text style={styles.emptyText}>
                {offline ? 'Connect to see your signed-in phones.' : 'No devices found.'}
              </Text>
            ) : (
              devices.map((device, idx) => (
                <View
                  key={device.id}
                  style={[
                    styles.deviceRow,
                    idx < devices.length - 1 && styles.deviceDivider,
                  ]}
                >
                  <View style={styles.deviceIcon}>
                    <Ionicons
                      name="phone-portrait-outline"
                      size={20}
                      color={device.current ? colors.primaryLight : colors.textMuted}
                    />
                  </View>
                  <View style={styles.deviceInfo}>
                    <View style={styles.deviceTitleRow}>
                      <Text style={styles.deviceName} numberOfLines={1}>
                        {device.name}
                      </Text>
                      {device.current && (
                        <View style={styles.currentBadge}>
                          <Text style={styles.currentBadgeText}>This phone</Text>
                        </View>
                      )}
                    </View>
                    <Text style={styles.deviceMeta}>
                      Last seen {formatRelativeTime(device.last_seen) || 'recently'}
                    </Text>
                  </View>
                  {!device.current && (
                    <TouchableOpacity
                      style={styles.revokeButton}
                      onPress={() => setRevokeTarget(device)}
                      accessibilityRole="button"
                      accessibilityLabel={`Sign out ${device.name}`}
                    >
                      <Text style={styles.revokeText}>Sign out</Text>
                    </TouchableOpacity>
                  )}
                </View>
              ))
            )}
          </View>
        </View>

        {/* Account actions */}
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Account</Text>

          <TouchableOpacity
            style={styles.actionRow}
            onPress={() => setShowSignOutConfirm(true)}
            accessibilityRole="button"
          >
            <View style={[styles.actionIcon, { backgroundColor: `${colors.warning}20` }]}>
              <Ionicons name="log-out-outline" size={20} color={colors.warning} />
            </View>
            <View style={styles.actionInfo}>
              <Text style={styles.actionTitle}>Sign out</Text>
              <Text style={styles.actionSubtitle}>
                Clear this hub’s groups and key from this phone
              </Text>
            </View>
            <Ionicons name="chevron-forward" size={18} color={colors.textMuted} />
          </TouchableOpacity>

          <TouchableOpacity
            style={styles.actionRow}
            onPress={() => setShowDeleteConfirm(true)}
            accessibilityRole="button"
          >
            <View style={[styles.actionIcon, { backgroundColor: `${colors.error}20` }]}>
              <Ionicons name="trash-outline" size={20} color={colors.error} />
            </View>
            <View style={styles.actionInfo}>
              <Text style={[styles.actionTitle, { color: colors.error }]}>Delete account</Text>
              <Text style={styles.actionSubtitle}>
                Permanently remove your profile and memberships on this hub
              </Text>
            </View>
            <Ionicons name="chevron-forward" size={18} color={colors.textMuted} />
          </TouchableOpacity>
        </View>
      </ScrollView>

      <ConfirmDialog
        visible={revokeTarget !== null}
        title="Sign out this phone?"
        message={`"${revokeTarget?.name ?? 'This device'}" will lose access to ${hub?.name ?? hubOrigin} until it signs in again with a new email code. If it linked a server for summaries, that link ends too.`}
        confirmText="Sign out"
        destructive
        loading={revoking}
        icon="phone-portrait-outline"
        onCancel={() => setRevokeTarget(null)}
        onConfirm={confirmRevokeDevice}
      />

      <ConfirmDialog
        visible={showSignOutConfirm}
        title={`Sign out of ${hub?.name ?? 'this hub'}?`}
        message={`This phone will remove its key and cached groups for ${hubOrigin}. You can sign back in anytime with your email.`}
        confirmText="Sign out"
        destructive
        loading={signingOut}
        icon="log-out-outline"
        onCancel={() => setShowSignOutConfirm(false)}
        onConfirm={confirmSignOut}
      />

      <ConfirmDialog
        visible={showDeleteConfirm}
        title="Delete your hub account?"
        message={`Your profile, photo, handle, and memberships on ${hub?.name ?? hubOrigin} will be permanently deleted. Any groups where you are the only member will also be deleted. This cannot be undone.`}
        confirmText="Delete account"
        destructive
        loading={deletingAccount}
        icon="trash-outline"
        onCancel={() => setShowDeleteConfirm(false)}
        onConfirm={confirmDeleteAccount}
      />

      <CustomToast
        visible={toast.visible}
        message={toast.message}
        type={toast.type}
        onHide={() => setToast(prev => ({ ...prev, visible: false }))}
      />
    </KeyboardAvoidingView>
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
    paddingBottom: 20,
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
  blockingCard: {
    backgroundColor: `${colors.warning}14`,
    borderWidth: 1,
    borderColor: `${colors.warning}50`,
    borderRadius: 14,
    padding: 16,
    marginBottom: 16,
  },
  blockingTitle: {
    fontSize: 15,
    fontWeight: '700',
    color: colors.warning,
    marginBottom: 6,
  },
  blockingText: {
    fontSize: 13,
    color: colors.textSecondary,
    lineHeight: 19,
    marginBottom: 10,
  },
  blockingGroupRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: colors.backgroundCard,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 10,
    marginTop: 6,
  },
  blockingGroupName: {
    color: colors.text,
    fontSize: 14,
    fontWeight: '600',
  },
  card: {
    backgroundColor: colors.backgroundCard,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 18,
    marginBottom: 16,
  },
  photoRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 16,
    marginBottom: 18,
  },
  photoActions: {
    flex: 1,
    gap: 6,
  },
  photoButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    backgroundColor: colors.primary,
    paddingVertical: 9,
    paddingHorizontal: 14,
    borderRadius: 10,
    alignSelf: 'flex-start',
    minWidth: 126,
  },
  photoButtonText: {
    color: '#fff',
    fontSize: 13,
    fontWeight: '600',
  },
  photoRemoveButton: {
    alignSelf: 'flex-start',
    paddingVertical: 2,
  },
  photoRemoveText: {
    color: colors.error,
    fontSize: 13,
    fontWeight: '600',
  },
  photoHint: {
    color: colors.textMuted,
    fontSize: 11,
  },
  inputLabel: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.textSecondary,
    marginBottom: 6,
  },
  readOnlyValue: {
    fontSize: 14,
    color: colors.textMuted,
    marginBottom: 14,
  },
  input: {
    backgroundColor: colors.background,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 12,
    fontSize: 15,
    color: colors.text,
    marginBottom: 10,
  },
  hint: {
    fontSize: 12,
    color: colors.textMuted,
    marginBottom: 14,
    marginTop: -4,
  },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 12,
    borderTopWidth: 1,
    borderTopColor: colors.border,
    marginBottom: 12,
  },
  switchTextWrap: {
    flex: 1,
  },
  switchTitle: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.text,
    marginBottom: 2,
  },
  switchSubtitle: {
    fontSize: 12,
    color: colors.textMuted,
    lineHeight: 17,
  },
  errorBox: {
    flexDirection: 'row',
    gap: 8,
    alignItems: 'center',
    backgroundColor: `${colors.error}18`,
    borderColor: `${colors.error}45`,
    borderWidth: 1,
    borderRadius: 10,
    padding: 10,
    marginBottom: 12,
  },
  errorText: {
    flex: 1,
    fontSize: 13,
    color: '#fca5a5',
  },
  primaryButton: {
    backgroundColor: colors.primary,
    paddingVertical: 14,
    borderRadius: 10,
    alignItems: 'center',
    minHeight: 46,
    justifyContent: 'center',
  },
  buttonDisabled: {
    opacity: 0.6,
  },
  primaryButtonText: {
    color: '#fff',
    fontSize: 15,
    fontWeight: '600',
  },
  section: {
    marginTop: 8,
  },
  sectionTitle: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.textMuted,
    marginBottom: 10,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  emptyText: {
    color: colors.textMuted,
    fontSize: 14,
    textAlign: 'center',
    paddingVertical: 8,
  },
  deviceRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 10,
    gap: 12,
  },
  deviceDivider: {
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  deviceIcon: {
    width: 36,
    height: 36,
    borderRadius: 10,
    backgroundColor: colors.background,
    justifyContent: 'center',
    alignItems: 'center',
  },
  deviceInfo: {
    flex: 1,
  },
  deviceTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  deviceName: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.text,
    flexShrink: 1,
  },
  currentBadge: {
    backgroundColor: `${colors.primary}28`,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 6,
  },
  currentBadgeText: {
    color: colors.primaryLight,
    fontSize: 10,
    fontWeight: '700',
  },
  deviceMeta: {
    fontSize: 12,
    color: colors.textMuted,
    marginTop: 2,
  },
  revokeButton: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: `${colors.error}20`,
  },
  revokeText: {
    color: colors.error,
    fontSize: 12,
    fontWeight: '600',
  },
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.backgroundCard,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 14,
    marginBottom: 10,
    gap: 12,
  },
  actionIcon: {
    width: 38,
    height: 38,
    borderRadius: 10,
    justifyContent: 'center',
    alignItems: 'center',
  },
  actionInfo: {
    flex: 1,
  },
  actionTitle: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.text,
  },
  actionSubtitle: {
    fontSize: 12,
    color: colors.textMuted,
    marginTop: 2,
  },
  serverStatusText: {
    fontSize: 12,
    color: colors.textMuted,
    marginTop: 6,
  },
  serverStatusOk: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.success,
    marginTop: 6,
  },
  serverStatusWarning: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.warning,
    marginTop: 6,
  },
  serverStatusError: {
    fontSize: 12,
    color: colors.error,
    marginTop: 6,
  },
});

export default HubProfileScreen;
