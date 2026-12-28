import React, { useState, useEffect, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TextInput,
  TouchableOpacity,
  ActivityIndicator,
  KeyboardAvoidingView,
  StatusBar,
  Share,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { NativeStackScreenProps } from '@react-navigation/native-stack';
import { RootStackParamList } from '../../App';
import { colors } from '../theme/colors';
import groupsService from '../services/groups';
import { copySecret } from '../services/nativeOutbox';
import localDb from '../services/localDb';
import { LocalGroupRecord } from '../services/groupTypes';
import { formatGroupError, pickGroupPhoto } from '../services/groupFormat';
import { resolveGroupBlobUrl } from '../services/groupAddress';
import groupSyncService from '../services/groupSync';
import GroupAvatar from '../components/GroupAvatar';
import ConfirmDialog from '../components/ConfirmDialog';
import CustomToast from '../components/CustomToast';

type Props = NativeStackScreenProps<RootStackParamList, 'Profile'>;

const ProfileScreen = ({ navigation, route }: Props) => {
  const mode = route.params?.mode ?? 'edit';
  const nextScreen = route.params?.nextScreen;
  const inviteRawLink = route.params?.inviteRawLink;

  const [hasIdentity, setHasIdentity] = useState<boolean>(mode !== 'setup');
  const [name, setName] = useState('');
  /** What the picture shows: the photo on this phone, or the one the groups have. */
  const [localPhotoUri, setLocalPhotoUri] = useState<string | null>(null);
  const [photoChanged, setPhotoChanged] = useState(false);
  const [groups, setGroups] = useState<LocalGroupRecord[]>([]);

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Recovery code
  const [recoveryCode, setRecoveryCode] = useState<string | null>(null);
  const [showRecoveryCode, setShowRecoveryCode] = useState(false);
  const [loadingCode, setLoadingCode] = useState(false);

  // Restore from code
  const [showRestoreBox, setShowRestoreBox] = useState(false);
  const [restoreInput, setRestoreInput] = useState('');
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);

  // Delete shares / remove identity
  const [forgetTarget, setForgetTarget] = useState<{ groupId?: string; label: string } | null>(null);
  const [forgetting, setForgetting] = useState(false);
  const [showRemoveConfirm, setShowRemoveConfirm] = useState(false);
  const [removingIdentity, setRemovingIdentity] = useState(false);

  const [toast, setToast] = useState({
    visible: false,
    message: '',
    type: 'info' as 'success' | 'error' | 'warning' | 'info',
  });

  const busyRef = useRef(false);

  const showToast = (message: string, type: 'success' | 'error' | 'warning' | 'info') => {
    setToast({ visible: true, message, type });
  };

  const loadState = async () => {
    try {
      setLoading(true);
      const [id, profile, groupList] = await Promise.all([
        groupsService.getIdentity(),
        groupsService.getProfile(),
        localDb.getGroups(),
      ]);
      setHasIdentity(Boolean(id));
      if (profile) {
        setName(profile.name);
        setPhotoChanged(false);
        const withPhoto = profile.photoUnknown
          ? groupList.find(g => g.members.some(m => m.id === id?.id && m.photo))
          : undefined;
        setLocalPhotoUri(
          withPhoto
            ? resolveGroupBlobUrl(
                withPhoto.members.find(m => m.id === id?.id)?.photo,
                groupsService.hostsOf(withPhoto),
                withPhoto.last_working_host_id,
              )
            : profile.localPhotoUri,
        );
      }
      setGroups(groupList);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadState();
  }, []);

  const handlePickPhoto = async () => {
    try {
      const picked = await pickGroupPhoto();
      if (!picked) return;
      setLocalPhotoUri(picked.uri);
      setPhotoChanged(true);
    } catch (err) {
      showToast(formatGroupError(err, 'Could not pick photo.'), 'error');
    }
  };

  /** Back to what needed a profile. */
  const goNext = (): boolean => {
    if (nextScreen === 'InviteJoin' && inviteRawLink) {
      navigation.replace('InviteJoin', { rawLink: inviteRawLink });
    } else if (nextScreen === 'Library' || nextScreen === 'GroupRequests') {
      navigation.replace(nextScreen);
    } else {
      return false;
    }
    return true;
  };

  const handleCreateIdentity = async () => {
    if (busyRef.current) return;
    const trimmed = name.trim();
    if (trimmed.length < 1 || trimmed.length > 50) {
      setError('Enter a name between 1 and 50 characters.');
      return;
    }
    busyRef.current = true;
    setSaving(true);
    setError(null);
    try {
      await groupsService.createIdentityWithProfile(trimmed, localPhotoUri);
      setHasIdentity(true);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setPhotoChanged(false);
      if (!goNext()) showToast('Profile ready.', 'success');
    } catch (err) {
      setError(formatGroupError(err, 'Could not create your profile.'));
    } finally {
      setSaving(false);
      busyRef.current = false;
    }
  };

  const handleSaveProfile = async () => {
    if (busyRef.current) return;
    const trimmed = name.trim();
    if (trimmed.length < 1 || trimmed.length > 50) {
      setError('Enter a name between 1 and 50 characters.');
      return;
    }
    busyRef.current = true;
    setSaving(true);
    setError(null);
    try {
      const { failedGroups } = await groupsService.updateProfile({
        name: trimmed,
        photoUri: photoChanged ? localPhotoUri : undefined,
      });
      setPhotoChanged(false);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      if (failedGroups.length > 0) {
        showToast(
          `Saved. ${failedGroups.join(', ')} will get it when a host is online.`,
          'info',
        );
      } else if (!goNext()) {
        showToast('Profile saved.', 'success');
      }
    } catch (err) {
      setError(formatGroupError(err, 'Could not save your profile.'));
    } finally {
      setSaving(false);
      busyRef.current = false;
    }
  };

  const handleToggleRecoveryCode = async () => {
    if (showRecoveryCode) {
      setShowRecoveryCode(false);
      return;
    }
    if (recoveryCode) {
      setShowRecoveryCode(true);
      return;
    }
    setLoadingCode(true);
    try {
      const code = await groupsService.getRecoveryCode();
      setRecoveryCode(code);
      setShowRecoveryCode(true);
    } catch (err) {
      showToast(formatGroupError(err, 'Could not read your recovery code.'), 'error');
    } finally {
      setLoadingCode(false);
    }
  };

  const handleCopyCode = async () => {
    if (!recoveryCode) return;
    try {
      await copySecret(recoveryCode);
    } catch (err) {
      showToast(formatGroupError(err, 'Could not copy your recovery code.'), 'error');
      return;
    }
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    showToast('Recovery code copied.', 'success');
  };

  const handleShareCode = async () => {
    if (!recoveryCode) return;
    try {
      await Share.share({ message: recoveryCode });
    } catch {
      // cancelled
    }
  };

  const handleRestore = async () => {
    if (busyRef.current) return;
    const raw = restoreInput.trim();
    if (!raw) {
      setRestoreError('Paste your recovery code.');
      return;
    }
    busyRef.current = true;
    setRestoring(true);
    setRestoreError(null);
    try {
      const { addresses } = await groupsService.restoreIdentityFromCode(raw);
      setHasIdentity(true);
      setShowRestoreBox(false);
      setRestoreInput('');
      setRecoveryCode(null);
      setShowRecoveryCode(false);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setName('');
      setLocalPhotoUri(null);
      const hosts = await groupsService.getHostsAfterRestore(addresses);
      const answered = await groupSyncService.syncFromHosts(hosts);
      const found = (await localDb.getGroups()).length;
      const named = await groupsService.adoptProfileFromGroups();
      showToast(
        found > 0
          ? `Restored with ${found} ${found === 1 ? 'group' : 'groups'}.`
          : answered > 0 || hosts.length === 0
            ? 'Restored. Open an invite link to get back into your groups.'
            : 'Restored, but no host answered. Try again later or open an invite link.',
        found > 0 ? 'success' : 'info',
      );
      if (!named) setError('Enter your name.');
      await loadState();
    } catch (err) {
      setRestoreError(formatGroupError(err, 'Could not restore that recovery code.'));
    } finally {
      setRestoring(false);
      busyRef.current = false;
    }
  };

  const confirmForgetShares = async () => {
    if (!forgetTarget || busyRef.current) return;
    busyRef.current = true;
    setForgetting(true);
    try {
      const { sentCount, failedGroups } = await groupsService.forgetShares(forgetTarget.groupId);
      setForgetTarget(null);
      if (failedGroups.length > 0) {
        showToast(
          `Deleted in ${sentCount} group(s). Could not reach: ${failedGroups.join(', ')}.`,
          'warning',
        );
      } else {
        showToast('Your shares were deleted.', 'success');
      }
    } catch (err) {
      setForgetTarget(null);
      showToast(formatGroupError(err, 'Could not delete your shares.'), 'error');
    } finally {
      setForgetting(false);
      busyRef.current = false;
    }
  };

  const confirmRemoveIdentity = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setRemovingIdentity(true);
    try {
      await groupsService.removeIdentity();
      setShowRemoveConfirm(false);
      setHasIdentity(false);
      setName('');
      setLocalPhotoUri(null);
      setRecoveryCode(null);
      setShowRecoveryCode(false);
      setGroups([]);
      showToast('Profile removed from this phone.', 'info');
    } finally {
      setRemovingIdentity(false);
      busyRef.current = false;
    }
  };

  if (loading) {
    return (
      <View style={styles.loadingContainer}>
        <ActivityIndicator size="large" color={colors.primary} />
      </View>
    );
  }

  return (
    <KeyboardAvoidingView
      style={styles.container}
      behavior="padding"
    >
      <StatusBar barStyle="light-content" backgroundColor={colors.background} />
      <ScrollView
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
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
          <Text style={styles.headerTitle}>
            {hasIdentity ? 'Your profile' : 'Set up your profile'}
          </Text>
        </View>

        <View style={styles.card}>
          {!hasIdentity && (
            <Text style={styles.introText}>
              Choose how friends see you in groups. There is no email or password.
            </Text>
          )}

          <View style={styles.photoRow}>
            <GroupAvatar
              name={name || 'You'}
              photoUrl={localPhotoUri}
              size={68}
            />
            <View style={styles.photoActions}>
              <TouchableOpacity
                style={styles.photoButton}
                onPress={handlePickPhoto}
                accessibilityRole="button"
                accessibilityLabel="Choose profile photo"
              >
                <Ionicons name="image-outline" size={16} color="#fff" />
                <Text style={styles.photoButtonText}>
                  {localPhotoUri ? 'Change photo' : 'Add photo'}
                </Text>
              </TouchableOpacity>
              {localPhotoUri && (
                <TouchableOpacity
                  style={styles.removePhotoBtn}
                  onPress={() => {
                    setLocalPhotoUri(null);
                    setPhotoChanged(true);
                  }}
                  accessibilityRole="button"
                  accessibilityLabel="Remove profile photo"
                >
                  <Text style={styles.removePhotoText}>Remove</Text>
                </TouchableOpacity>
              )}
              <Text style={styles.hint}>Optional · JPEG, PNG, or WebP</Text>
            </View>
          </View>

          <Text style={styles.inputLabel}>Name</Text>
          <TextInput
            style={styles.input}
            value={name}
            onChangeText={t => {
              setName(t);
              if (error) setError(null);
            }}
            placeholder="Your name"
            placeholderTextColor={colors.textMuted}
            maxLength={50}
            editable={!saving}
          />

          {error && (
            <View style={styles.errorBox}>
              <Ionicons name="alert-circle" size={18} color={colors.error} />
              <Text style={styles.errorText}>{error}</Text>
            </View>
          )}

          <TouchableOpacity
            style={[styles.primaryButton, saving && styles.buttonDisabled]}
            onPress={hasIdentity ? handleSaveProfile : handleCreateIdentity}
            disabled={saving}
            accessibilityRole="button"
          >
            {saving ? (
              <ActivityIndicator color="#fff" />
            ) : (
              <Text style={styles.primaryButtonText}>
                {hasIdentity ? 'Save profile' : 'Continue'}
              </Text>
            )}
          </TouchableOpacity>
        </View>

        {/* Recovery code (existing identity) */}
        {hasIdentity && (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>Recovery code</Text>
            <View style={styles.card}>
              <Text style={styles.cardDescription}>
                Whoever has this code can act as you, and without it a new phone needs a new invite.{recoveryCode?.includes('@') ? ' The addresses after the @ help a new phone find your groups.' : ''}
              </Text>

              {showRecoveryCode && recoveryCode && (
                <View style={styles.codeBox}>
                  <Text style={styles.codeText} selectable>
                    {recoveryCode}
                  </Text>
                  <View style={styles.codeActions}>
                    <TouchableOpacity
                      style={styles.secondaryButton}
                      onPress={handleCopyCode}
                      accessibilityRole="button"
                      accessibilityLabel="Copy recovery code"
                    >
                      <Ionicons name="copy-outline" size={16} color={colors.primaryLight} />
                      <Text style={styles.secondaryButtonText}>Copy</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={styles.secondaryButton}
                      onPress={handleShareCode}
                      accessibilityRole="button"
                      accessibilityLabel="Share recovery code"
                    >
                      <Ionicons name="share-outline" size={16} color={colors.primaryLight} />
                      <Text style={styles.secondaryButtonText}>Share</Text>
                    </TouchableOpacity>
                  </View>
                </View>
              )}

              <TouchableOpacity
                style={styles.outlineButton}
                onPress={handleToggleRecoveryCode}
                disabled={loadingCode}
                accessibilityRole="button"
              >
                {loadingCode ? (
                  <ActivityIndicator size="small" color={colors.primaryLight} />
                ) : (
                  <>
                    <Ionicons
                      name={showRecoveryCode ? 'eye-off-outline' : 'eye-outline'}
                      size={18}
                      color={colors.primaryLight}
                    />
                    <Text style={styles.outlineButtonText}>
                      {showRecoveryCode ? 'Hide recovery code' : 'Show recovery code'}
                    </Text>
                  </>
                )}
              </TouchableOpacity>
            </View>
          </View>
        )}

        {/* Restore from recovery code */}
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Restore</Text>
          <View style={styles.card}>
            {!showRestoreBox ? (
              <TouchableOpacity
                style={styles.outlineButton}
                onPress={() => setShowRestoreBox(true)}
                accessibilityRole="button"
              >
                <Ionicons name="refresh-outline" size={18} color={colors.primaryLight} />
                <Text style={styles.outlineButtonText}>Restore from recovery code</Text>
              </TouchableOpacity>
            ) : (
              <>
                <Text style={styles.cardDescription}>
                  Paste a saved recovery code. It can include server addresses after @.
                </Text>
                <TextInput
                  style={[styles.input, styles.codeInput]}
                  value={restoreInput}
                  onChangeText={t => {
                    setRestoreInput(t);
                    if (restoreError) setRestoreError(null);
                  }}
                  placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"
                  placeholderTextColor={colors.textMuted}
                  autoCapitalize="characters"
                  autoCorrect={false}
                  multiline
                />
                {restoreError && (
                  <View style={styles.errorBox}>
                    <Ionicons name="alert-circle" size={18} color={colors.error} />
                    <Text style={styles.errorText}>{restoreError}</Text>
                  </View>
                )}
                <View style={styles.rowButtons}>
                  <TouchableOpacity
                    style={styles.cancelBtn}
                    onPress={() => {
                      setShowRestoreBox(false);
                      setRestoreError(null);
                    }}
                    disabled={restoring}
                  >
                    <Text style={styles.cancelBtnText}>Cancel</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={[styles.restoreBtn, restoring && styles.buttonDisabled]}
                    onPress={handleRestore}
                    disabled={restoring}
                  >
                    {restoring ? (
                      <ActivityIndicator color="#fff" size="small" />
                    ) : (
                      <Text style={styles.restoreBtnText}>Restore</Text>
                    )}
                  </TouchableOpacity>
                </View>
              </>
            )}
          </View>
        </View>

        {/* Delete shares & remove profile */}
        {hasIdentity && (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>Your data</Text>

            {groups.length > 0 && (
              <View style={[styles.card, { marginBottom: 12 }]}>
                <Text style={styles.cardDescription}>
                  Ask hosts to delete what you shared so far.
                </Text>
                <TouchableOpacity
                  style={styles.dangerOutlineRow}
                  onPress={() =>
                    setForgetTarget({ label: 'all groups' })
                  }
                  accessibilityRole="button"
                >
                  <Ionicons name="trash-outline" size={18} color={colors.warning} />
                  <Text style={styles.warningOutlineText}>Delete my shares from all groups</Text>
                </TouchableOpacity>
                {groups.map(g => (
                  <TouchableOpacity
                    key={g.id}
                    style={styles.groupForgetRow}
                    onPress={() =>
                      setForgetTarget({ groupId: g.id, label: `"${g.name}"` })
                    }
                    accessibilityRole="button"
                  >
                    <Text style={styles.groupForgetName} numberOfLines={1}>
                      {g.name}
                    </Text>
                    <Text style={styles.groupForgetAction}>Delete my shares</Text>
                  </TouchableOpacity>
                ))}
              </View>
            )}

            <TouchableOpacity
              style={styles.dangerRow}
              onPress={() => setShowRemoveConfirm(true)}
              accessibilityRole="button"
            >
              <Ionicons name="person-remove-outline" size={20} color={colors.error} />
              <Text style={styles.dangerRowText}>Remove my profile from this phone</Text>
            </TouchableOpacity>
          </View>
        )}
      </ScrollView>

      <ConfirmDialog
        visible={forgetTarget !== null}
        title="Delete your shares?"
        message={`Hosts will delete everything you shared in ${forgetTarget?.label ?? 'this group'} up to now.`}
        confirmText="Delete shares"
        destructive
        loading={forgetting}
        icon="trash-outline"
        onCancel={() => setForgetTarget(null)}
        onConfirm={confirmForgetShares}
      />

      <ConfirmDialog
        visible={showRemoveConfirm}
        title="Remove your profile?"
        message="This deletes your recovery code, groups, and unsent shares from this phone. Save your recovery code first if you want to return later."
        confirmText="Remove"
        destructive
        loading={removingIdentity}
        icon="person-remove-outline"
        onCancel={() => setShowRemoveConfirm(false)}
        onConfirm={confirmRemoveIdentity}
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
  headerTitle: {
    fontSize: 26,
    fontWeight: '700',
    color: colors.text,
  },
  section: {
    marginTop: 22,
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
    borderRadius: 16,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 18,
  },
  introText: {
    fontSize: 14,
    color: colors.textSecondary,
    lineHeight: 20,
    marginBottom: 16,
  },
  cardDescription: {
    fontSize: 13,
    color: colors.textSecondary,
    lineHeight: 19,
    marginBottom: 14,
  },
  photoRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 16,
    marginBottom: 18,
  },
  photoActions: {
    flex: 1,
    alignItems: 'flex-start',
    gap: 6,
  },
  photoButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: colors.primary,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 8,
  },
  photoButtonText: {
    color: '#fff',
    fontSize: 14,
    fontWeight: '600',
  },
  removePhotoBtn: {
    paddingVertical: 2,
  },
  removePhotoText: {
    color: colors.error,
    fontSize: 13,
    fontWeight: '600',
  },
  hint: {
    fontSize: 12,
    color: colors.textMuted,
  },
  inputLabel: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.textSecondary,
    marginBottom: 6,
  },
  input: {
    backgroundColor: colors.background,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: 16,
    color: colors.text,
    marginBottom: 12,
  },
  codeInput: {
    fontSize: 14,
    minHeight: 68,
    textAlignVertical: 'top',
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
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 48,
  },
  primaryButtonText: {
    color: '#fff',
    fontSize: 16,
    fontWeight: '600',
  },
  buttonDisabled: {
    opacity: 0.6,
  },
  codeBox: {
    backgroundColor: colors.background,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 14,
    marginBottom: 12,
  },
  codeText: {
    color: colors.text,
    fontSize: 15,
    fontWeight: '700',
    letterSpacing: 0.8,
    textAlign: 'center',
    marginBottom: 12,
  },
  codeActions: {
    flexDirection: 'row',
    gap: 10,
  },
  secondaryButton: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 10,
    borderRadius: 8,
    backgroundColor: `${colors.primary}18`,
    borderWidth: 1,
    borderColor: `${colors.primary}45`,
  },
  secondaryButtonText: {
    color: colors.primaryLight,
    fontSize: 14,
    fontWeight: '600',
  },
  outlineButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 12,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: `${colors.primary}50`,
    backgroundColor: `${colors.primary}12`,
  },
  outlineButtonText: {
    color: colors.primaryLight,
    fontSize: 14,
    fontWeight: '600',
  },
  rowButtons: {
    flexDirection: 'row',
    gap: 10,
  },
  cancelBtn: {
    flex: 1,
    paddingVertical: 12,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
  },
  cancelBtnText: {
    color: colors.textSecondary,
    fontSize: 14,
    fontWeight: '600',
  },
  restoreBtn: {
    flex: 1,
    paddingVertical: 12,
    borderRadius: 10,
    backgroundColor: colors.primary,
    alignItems: 'center',
  },
  restoreBtnText: {
    color: '#fff',
    fontSize: 14,
    fontWeight: '600',
  },
  dangerOutlineRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 12,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: `${colors.warning}45`,
    backgroundColor: `${colors.warning}14`,
    marginBottom: 8,
  },
  warningOutlineText: {
    color: colors.warning,
    fontSize: 14,
    fontWeight: '600',
  },
  groupForgetRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 11,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  groupForgetName: {
    flex: 1,
    fontSize: 14,
    color: colors.text,
    marginRight: 10,
  },
  groupForgetAction: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.warning,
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
});

export default ProfileScreen;
