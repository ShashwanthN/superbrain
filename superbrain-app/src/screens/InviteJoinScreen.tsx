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
  Platform,
  StatusBar,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { NativeStackScreenProps } from '@react-navigation/native-stack';
import { RootStackParamList } from '../../App';
import { colors } from '../theme/colors';
import hubsService, { parseInviteLink } from '../services/hubs';
import { InvitePreview } from '../services/hubTypes';
import { formatExpiry, formatHubError } from '../services/hubFormat';
import { requestGroupNotificationPermissionOnce } from '../services/notificationService';
import HubAvatar from '../components/HubAvatar';
import CustomToast from '../components/CustomToast';

type Props = NativeStackScreenProps<RootStackParamList, 'InviteJoin'>;

const InviteJoinScreen = ({ navigation, route }: Props) => {
  const initialOrigin = route.params?.hubOrigin;
  const initialCode = route.params?.code;

  const [pasteText, setPasteText] = useState(route.params?.rawLink ?? '');
  const [hubOrigin, setHubOrigin] = useState<string | null>(initialOrigin ?? null);
  const [code, setCode] = useState<string | null>(initialCode ?? null);

  const [preview, setPreview] = useState<InvitePreview | null>(null);
  const [hubName, setHubName] = useState<string | null>(null);
  const [signedIn, setSignedIn] = useState(false);

  const [loading, setLoading] = useState(false);
  const [joining, setJoining] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [toast, setToast] = useState({
    visible: false,
    message: '',
    type: 'info' as 'success' | 'error' | 'warning' | 'info',
  });

  const busyRef = useRef(false);

  const showToast = (message: string, type: 'success' | 'error' | 'warning' | 'info') => {
    setToast({ visible: true, message, type });
  };

  const loadInvite = async (origin: string, inviteCode: string) => {
    setLoading(true);
    setError(null);
    setPreview(null);
    try {
      const [isAuthed, hubResult, invitePreview] = await Promise.all([
        hubsService.isSignedInTo(origin),
        hubsService.checkHub(origin).catch(() => null),
        hubsService.getClient(origin).getInvitePreview(inviteCode),
      ]);
      setSignedIn(isAuthed);
      setHubName(hubResult?.info.name ?? origin);
      setPreview(invitePreview);
    } catch (err) {
      setError(formatHubError(err, 'Could not load this invite.'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (route.params?.hubOrigin && route.params?.code) {
      setHubOrigin(route.params.hubOrigin);
      setCode(route.params.code);
      loadInvite(route.params.hubOrigin, route.params.code);
    }
  }, [route.params?.hubOrigin, route.params?.code]);

  // Update signed-in status if the user returns here after signing in.
  useEffect(() => {
    const unsub = navigation.addListener('focus', () => {
      if (hubOrigin) {
        hubsService.isSignedInTo(hubOrigin).then(setSignedIn).catch(() => {});
      }
    });
    return unsub;
  }, [navigation, hubOrigin]);

  const handleOpenPastedLink = () => {
    setError(null);
    const parsed = parseInviteLink(pasteText);
    if (!parsed) {
      setError('Paste a valid invite link (https://…/i/… or superbrain://invite?…).');
      return;
    }
    setHubOrigin(parsed.hubOrigin);
    setCode(parsed.code);
    loadInvite(parsed.hubOrigin, parsed.code);
  };

  const handleSignInFirst = () => {
    if (!hubOrigin || !code) return;
    navigation.navigate('AddHub', {
      prefillOrigin: hubOrigin,
      inviteCode: code,
      returnToInvite: true,
    });
  };

  const handleConfirmJoin = async () => {
    if (busyRef.current || !hubOrigin || !code) return;
    busyRef.current = true;
    setJoining(true);
    setError(null);
    try {
      const group = await hubsService.getClient(hubOrigin).joinByInvite(code);
      await hubsService.refreshHubGroups(hubOrigin).catch(() => {});
      requestGroupNotificationPermissionOnce().catch(() => {});
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      navigation.replace('GroupDetail', { hubOrigin, groupId: group.id });
    } catch (err) {
      setError(formatHubError(err, 'Could not join this group.'));
      showToast(formatHubError(err, 'Could not join this group.'), 'error');
    } finally {
      setJoining(false);
      busyRef.current = false;
    }
  };

  const handleReset = () => {
    setHubOrigin(null);
    setCode(null);
    setPreview(null);
    setError(null);
  };

  return (
    <KeyboardAvoidingView
      style={styles.container}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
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
          <Text style={styles.headerTitle}>Group invite</Text>
        </View>

        {!hubOrigin || !code ? (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Paste an invite link</Text>
            <Text style={styles.cardDescription}>
              Paste a group invite link you received, or scan its QR code. Nothing joins until you confirm.
            </Text>

            <TextInput
              style={styles.input}
              value={pasteText}
              onChangeText={t => {
                setPasteText(t);
                if (error) setError(null);
              }}
              placeholder="https://hub.example.com/i/…"
              placeholderTextColor={colors.textMuted}
              autoCapitalize="none"
              autoCorrect={false}
              multiline
            />

            {error && (
              <View style={styles.errorBox}>
                <Ionicons name="alert-circle" size={18} color={colors.error} />
                <Text style={styles.errorText}>{error}</Text>
              </View>
            )}

            <TouchableOpacity
              style={styles.primaryButton}
              onPress={handleOpenPastedLink}
              accessibilityRole="button"
            >
              <Text style={styles.primaryButtonText}>Check invite</Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={styles.secondaryButton}
              onPress={() => navigation.navigate('QRScanner')}
              accessibilityRole="button"
            >
              <Ionicons name="qr-code-outline" size={18} color={colors.primaryLight} />
              <Text style={styles.secondaryButtonText}>Scan QR code</Text>
            </TouchableOpacity>
          </View>
        ) : loading ? (
          <View style={styles.loadingCard}>
            <ActivityIndicator size="large" color={colors.primary} />
            <Text style={styles.loadingText}>Checking invite on {hubOrigin}…</Text>
          </View>
        ) : error && !preview ? (
          <View style={styles.card}>
            <View style={styles.errorIconWrap}>
              <Ionicons name="link-outline" size={34} color={colors.error} />
            </View>
            <Text style={styles.errorTitle}>Invite unavailable</Text>
            <Text style={styles.hubAddressText}>{hubOrigin}</Text>
            <Text style={styles.cardDescription}>{error}</Text>
            <TouchableOpacity style={styles.primaryButton} onPress={handleReset}>
              <Text style={styles.primaryButtonText}>Try another link</Text>
            </TouchableOpacity>
          </View>
        ) : preview ? (
          <View style={styles.card}>
            <View style={styles.previewCenter}>
              <HubAvatar
                name={preview.group.name}
                photoUrl={preview.group.photo_url}
                size={76}
              />
              <Text style={styles.groupName}>{preview.group.name}</Text>
              <Text style={styles.groupMeta}>
                {preview.group.member_count}{' '}
                {preview.group.member_count === 1 ? 'member' : 'members'} ·{' '}
                {formatExpiry(preview.expires_at)}
              </Text>
            </View>

            <View style={styles.detailRow}>
              <Ionicons name="person-outline" size={18} color={colors.textMuted} />
              <Text style={styles.detailText}>
                Invited by <Text style={styles.bold}>{preview.invited_by.name}</Text>
              </Text>
            </View>

            <View style={styles.detailRow}>
              <Ionicons name="globe-outline" size={18} color={colors.textMuted} />
              <View style={{ flex: 1 }}>
                <Text style={styles.detailText}>
                  Hub: <Text style={styles.bold}>{hubName || hubOrigin}</Text>
                </Text>
                <Text style={styles.hubAddressSmall}>{hubOrigin}</Text>
              </View>
            </View>

            {error && (
              <View style={[styles.errorBox, { marginTop: 12 }]}>
                <Ionicons name="alert-circle" size={18} color={colors.error} />
                <Text style={styles.errorText}>{error}</Text>
              </View>
            )}

            {signedIn ? (
              <TouchableOpacity
                style={[styles.primaryButton, { marginTop: 18 }, joining && styles.buttonDisabled]}
                onPress={handleConfirmJoin}
                disabled={joining}
                accessibilityRole="button"
              >
                {joining ? (
                  <ActivityIndicator color="#fff" />
                ) : (
                  <Text style={styles.primaryButtonText}>Join {preview.group.name}</Text>
                )}
              </TouchableOpacity>
            ) : (
              <View style={{ marginTop: 18 }}>
                <Text style={styles.signInNote}>
                  Sign in to this hub first. You’ll come back here to confirm joining.
                </Text>
                <TouchableOpacity
                  style={styles.primaryButton}
                  onPress={handleSignInFirst}
                  accessibilityRole="button"
                >
                  <Text style={styles.primaryButtonText}>
                    Sign in to {hubName || 'this hub'}
                  </Text>
                </TouchableOpacity>
              </View>
            )}

            <TouchableOpacity
              style={styles.cancelLink}
              onPress={() => navigation.goBack()}
              accessibilityRole="button"
            >
              <Text style={styles.cancelLinkText}>Cancel</Text>
            </TouchableOpacity>
          </View>
        ) : null}
      </ScrollView>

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
    fontSize: 28,
    fontWeight: '700',
    color: colors.text,
  },
  card: {
    backgroundColor: colors.backgroundCard,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 20,
  },
  loadingCard: {
    backgroundColor: colors.backgroundCard,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 36,
    alignItems: 'center',
    gap: 14,
  },
  loadingText: {
    color: colors.textSecondary,
    fontSize: 14,
    textAlign: 'center',
  },
  cardTitle: {
    fontSize: 19,
    fontWeight: '700',
    color: colors.text,
    marginBottom: 6,
  },
  cardDescription: {
    fontSize: 14,
    color: colors.textSecondary,
    lineHeight: 20,
    marginBottom: 16,
    textAlign: 'left',
  },
  input: {
    backgroundColor: colors.background,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: 15,
    color: colors.text,
    marginBottom: 14,
    minHeight: 72,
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
    marginBottom: 14,
  },
  errorText: {
    flex: 1,
    fontSize: 13,
    color: '#fca5a5',
  },
  errorIconWrap: {
    width: 64,
    height: 64,
    borderRadius: 32,
    backgroundColor: `${colors.error}20`,
    alignItems: 'center',
    justifyContent: 'center',
    alignSelf: 'center',
    marginBottom: 12,
  },
  errorTitle: {
    fontSize: 19,
    fontWeight: '700',
    color: colors.text,
    textAlign: 'center',
    marginBottom: 4,
  },
  hubAddressText: {
    fontSize: 12,
    color: colors.textMuted,
    textAlign: 'center',
    marginBottom: 12,
  },
  previewCenter: {
    alignItems: 'center',
    marginBottom: 18,
  },
  groupName: {
    fontSize: 22,
    fontWeight: '700',
    color: colors.text,
    marginTop: 12,
    textAlign: 'center',
  },
  groupMeta: {
    fontSize: 13,
    color: colors.textMuted,
    marginTop: 4,
  },
  detailRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    backgroundColor: colors.background,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 12,
    marginBottom: 10,
  },
  detailText: {
    fontSize: 14,
    color: colors.textSecondary,
    lineHeight: 20,
  },
  bold: {
    color: colors.text,
    fontWeight: '600',
  },
  hubAddressSmall: {
    fontSize: 12,
    color: colors.textMuted,
    marginTop: 2,
  },
  signInNote: {
    fontSize: 13,
    color: colors.textSecondary,
    textAlign: 'center',
    marginBottom: 12,
    lineHeight: 18,
  },
  primaryButton: {
    backgroundColor: colors.primary,
    paddingVertical: 14,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 48,
  },
  buttonDisabled: {
    opacity: 0.6,
  },
  primaryButtonText: {
    color: '#fff',
    fontSize: 16,
    fontWeight: '600',
  },
  secondaryButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    marginTop: 12,
    paddingVertical: 12,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: `${colors.primary}55`,
    backgroundColor: `${colors.primary}12`,
  },
  secondaryButtonText: {
    color: colors.primaryLight,
    fontSize: 15,
    fontWeight: '600',
  },
  cancelLink: {
    paddingVertical: 12,
    alignItems: 'center',
    marginTop: 6,
  },
  cancelLinkText: {
    color: colors.textMuted,
    fontSize: 14,
    fontWeight: '600',
  },
});

export default InviteJoinScreen;
