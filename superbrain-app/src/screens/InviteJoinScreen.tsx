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
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { NativeStackScreenProps } from '@react-navigation/native-stack';
import { RootStackParamList } from '../../App';
import { colors } from '../theme/colors';
import groupsService from '../services/groups';
import * as groupApi from '../services/groupApi';
import groupSyncService from '../services/groupSync';
import localDb from '../services/localDb';
import {
  ParsedInviteLink,
  parseInviteLink,
  resolveGroupBlobUrl,
} from '../services/groupAddress';
import { mergeHostsFromInvite } from '../services/groupLogic';
import { HostRef, InvitePreview, LocalGroupRecord } from '../services/groupTypes';
import { formatExpiry, formatGroupError } from '../services/groupFormat';
import { requestGroupNotificationPermissionOnce } from '../services/notificationService';
import GroupAvatar from '../components/GroupAvatar';
import ConfirmDialog from '../components/ConfirmDialog';
import CustomToast from '../components/CustomToast';

type Props = NativeStackScreenProps<RootStackParamList, 'InviteJoin'>;

const InviteJoinScreen = ({ navigation, route }: Props) => {
  const [pasteText, setPasteText] = useState(route.params?.rawLink ?? '');
  const [rawLink, setRawLink] = useState<string | null>(route.params?.rawLink ?? null);
  const [parsed, setParsed] = useState<ParsedInviteLink | null>(null);
  const [preview, setPreview] = useState<InvitePreview | null>(null);
  const [alreadyMember, setAlreadyMember] = useState(false);
  // New addresses a link has for a group of this person that can't be reached
  const [moved, setMoved] = useState<{ group: LocalGroupRecord; hosts: HostRef[] } | null>(null);
  /** Name of the group this link would find at other servers than the ones we know */
  const [replacing, setReplacing] = useState<string | null>(null);
  const [askReplace, setAskReplace] = useState(false);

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

  const openGroup = (groupId: string) => {
    setTimeout(() => navigation.replace('GroupDetail', { groupId }), 300);
  };

  const closeMoved = async (accept: boolean) => {
    if (!moved) return;
    const { group, hosts } = moved;
    setMoved(null);
    if (accept) {
      await groupsService.updateGroupHostsFromInvite(group.id, hosts);
      groupSyncService.syncGroups([group.id]).catch(() => {});
    }
    openGroup(group.id);
  };

  const movedAddresses = moved
    ? mergeHostsFromInvite(moved.group.hosts, moved.hosts)
        .hosts.filter(h => h.address !== moved.group.hosts.find(o => o.id === h.id)?.address)
        .map(h => `${h.name || 'A server'}: ${h.address}`)
        .join('\n')
    : '';

  const inspectLink = async (link: string) => {
    setError(null);
    setPreview(null);
    setAlreadyMember(false);

    const invite = parseInviteLink(link);
    if (!invite) {
      setError('Paste a valid invite link (https://…/i#… or superbrain://invite#…).');
      setParsed(null);
      return;
    }

    setRawLink(link.trim());
    setParsed(invite);
    const hosts: HostRef[] = invite.payload.h.map(([id, address]) => ({ id, address }));

    // Someone already in this group just gets to see it. Anyone can write a link, so it may
    // only change where the group is found if that is needed, and only with the person's yes
    let existing = await localDb.getGroup(invite.payload.g);
    if (existing) {
      setLoading(true);
      await groupSyncService.syncGroups([existing.id]).catch(() => {});
      setLoading(false);
      existing = (await localDb.getGroup(invite.payload.g)) ?? null;
    }
    // When none of the hosts we know answers any more, a new invite is a way back in
    const wayBack = existing?.unreachable && !existing.hosts.some(h => hosts.some(n => n.id === h.id));
    setReplacing(wayBack && existing ? existing.name : null);
    if (existing && !wayBack) {
      setAlreadyMember(true);
      if (existing.unreachable && mergeHostsFromInvite(existing.hosts, hosts).changed) {
        setMoved({ group: existing, hosts });
        return;
      }
      showToast(`You’re already in “${existing.name}”.`, 'info');
      openGroup(existing.id);
      return;
    }

    if (hosts.length === 0) {
      setError('This invite link has no server addresses.');
      return;
    }

    setLoading(true);
    try {
      const { preview: invPreview } = await groupApi.previewInvite(
        hosts,
        invite.payload.g,
        invite.payload.s,
      );
      setPreview(invPreview);
    } catch (err) {
      setError(formatGroupError(err, 'Could not load this invite.'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (route.params?.rawLink) {
      setPasteText(route.params.rawLink);
      inspectLink(route.params.rawLink);
    }
  }, [route.params?.rawLink]);

  const handleConfirmJoin = async (sure = false) => {
    if (busyRef.current || !parsed || !preview) return;
    if (replacing && !sure) {
      setAskReplace(true);
      return;
    }

    if (!(await groupsService.isReady())) {
      navigation.navigate('Profile', {
        mode: 'setup',
        nextScreen: 'InviteJoin',
        inviteRawLink: rawLink ?? pasteText.trim(),
      });
      return;
    }

    const hostMap = new Map<string, HostRef>();
    for (const [id, address] of parsed.payload.h) {
      hostMap.set(id, { id, address });
    }
    for (const h of preview.hosts ?? []) {
      if (h.address) hostMap.set(h.id, { id: h.id, address: h.address });
    }
    const hosts = Array.from(hostMap.values());

    busyRef.current = true;
    setJoining(true);
    setError(null);
    try {
      await groupsService.joinByInviteSecret({
        groupId: parsed.payload.g,
        inviteSecret: parsed.payload.s,
        hosts,
        preview: { name: preview.name, photo: preview.photo ?? null, hosts: preview.hosts ?? [] },
      });
      await groupSyncService.syncGroups([parsed.payload.g]).catch(() => {});
      requestGroupNotificationPermissionOnce().catch(() => {});
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      navigation.replace('GroupDetail', { groupId: parsed.payload.g });
    } catch (err) {
      const msg = formatGroupError(err, 'Could not join this group.');
      setError(msg);
      showToast(msg, 'error');
    } finally {
      setJoining(false);
      busyRef.current = false;
    }
  };

  const handleReset = () => {
    setRawLink(null);
    setParsed(null);
    setPreview(null);
    setError(null);
    setAlreadyMember(false);
  };

  const previewPhotoUrl = preview
    ? resolveGroupBlobUrl(
        preview.photo,
        preview.hosts?.length
          ? preview.hosts
          : parsed?.payload.h.map(([id, address]) => ({ id, address })) ?? [],
      )
    : null;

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
          <Text style={styles.headerTitle}>Group invite</Text>
        </View>

        {!parsed || alreadyMember ? (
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
              placeholder="https://server.example.com/i#…"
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
              onPress={() => inspectLink(pasteText)}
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
            <Text style={styles.loadingText}>Checking invite…</Text>
          </View>
        ) : error && !preview ? (
          <View style={styles.card}>
            <View style={styles.errorIconWrap}>
              <Ionicons name="link-outline" size={34} color={colors.error} />
            </View>
            <Text style={styles.errorTitle}>Invite unavailable</Text>
            <Text style={styles.cardDescription}>{error}</Text>
            <TouchableOpacity style={styles.primaryButton} onPress={handleReset}>
              <Text style={styles.primaryButtonText}>Try another link</Text>
            </TouchableOpacity>
          </View>
        ) : preview ? (
          <View style={styles.card}>
            <View style={styles.previewCenter}>
              <GroupAvatar
                name={preview.name}
                photoUrl={previewPhotoUrl}
                size={76}
              />
              <Text style={styles.groupName}>{preview.name}</Text>
              <Text style={styles.groupMeta}>
                {preview.member_count}{' '}
                {preview.member_count === 1 ? 'member' : 'members'} ·{' '}
                {formatExpiry(preview.expires)}
              </Text>
            </View>

            <View style={styles.detailRow}>
              <Ionicons name="person-outline" size={18} color={colors.textMuted} />
              <Text style={styles.detailText}>
                Invited by <Text style={styles.bold}>{preview.invited_by}</Text>
              </Text>
            </View>

            {error && (
              <View style={[styles.errorBox, { marginTop: 12 }]}>
                <Ionicons name="alert-circle" size={18} color={colors.error} />
                <Text style={styles.errorText}>{error}</Text>
              </View>
            )}

            <TouchableOpacity
              style={[styles.primaryButton, { marginTop: 18 }, joining && styles.buttonDisabled]}
              onPress={() => handleConfirmJoin()}
              disabled={joining}
              accessibilityRole="button"
            >
              {joining ? (
                <ActivityIndicator color="#fff" />
              ) : (
                <Text style={styles.primaryButtonText}>Join {preview.name}</Text>
              )}
            </TouchableOpacity>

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

      <ConfirmDialog
        visible={moved !== null}
        title="Use new addresses?"
        message={`None of the servers of “${moved?.group.name}” answers. This link says they moved to:\n\n${movedAddresses}\n\nWhat you share will be sent there, so only accept a link from someone you trust.`}
        confirmText="Use them"
        icon="swap-horizontal-outline"
        onCancel={() => closeMoved(false)}
        onConfirm={() => closeMoved(true)}
      />

      <ConfirmDialog
        visible={askReplace}
        title="Use different servers?"
        message={`You’re already in “${replacing}”, but none of its servers answers. This link leads to others:\n\n${parsed?.payload.h.map(([, address]) => address).join('\n') ?? ''}\n\nWhat you share will be sent there, so only accept a link from someone you trust.`}
        confirmText="Use them"
        icon="swap-horizontal-outline"
        onCancel={() => setAskReplace(false)}
        onConfirm={() => {
          setAskReplace(false);
          handleConfirmJoin(true);
        }}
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
    marginBottom: 8,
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
    alignItems: 'center',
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
