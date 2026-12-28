import React, { useState, useEffect, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TextInput,
  TouchableOpacity,
  ActivityIndicator,
  Share,
  Clipboard,
  KeyboardAvoidingView,
  Platform,
  StatusBar,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { NativeStackScreenProps } from '@react-navigation/native-stack';
import { RootStackParamList } from '../../App';
import { colors } from '../theme/colors';
import hubsService from '../services/hubs';
import { CreatedInvite, GroupInvite, Person } from '../services/hubTypes';
import { formatExpiry, formatHubError } from '../services/hubFormat';
import HubAvatar from '../components/HubAvatar';
import QrCode from '../components/QrCode';
import ConfirmDialog from '../components/ConfirmDialog';
import CustomToast from '../components/CustomToast';

type Props = NativeStackScreenProps<RootStackParamList, 'AddPeople'>;
type Tab = 'search' | 'invite';

const AddPeopleScreen = ({ navigation, route }: Props) => {
  const { hubOrigin, groupId, groupName } = route.params;
  const [tab, setTab] = useState<Tab>('search');

  // Search state
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState<Person[]>([]);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [sentIds, setSentIds] = useState<Set<string>>(new Set());
  const [sendingId, setSendingId] = useState<string | null>(null);
  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  // Invite link state
  const [createdInvite, setCreatedInvite] = useState<CreatedInvite | null>(null);
  const [creatingInvite, setCreatingInvite] = useState(false);
  const [invites, setInvites] = useState<GroupInvite[]>([]);
  const [loadingInvites, setLoadingInvites] = useState(false);
  const [invitesError, setInvitesError] = useState<string | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<GroupInvite | null>(null);
  const [revoking, setRevoking] = useState(false);

  const [toast, setToast] = useState({
    visible: false,
    message: '',
    type: 'info' as 'success' | 'error' | 'warning' | 'info',
  });

  const showToast = (message: string, type: 'success' | 'error' | 'warning' | 'info') => {
    setToast({ visible: true, message, type });
  };

  // Debounced handle search (wait 350ms, require >= 3 letters, ignore out-of-order replies)
  useEffect(() => {
    const trimmed = query.trim().toLowerCase();
    abortRef.current?.abort();
    abortRef.current = null;

    if (trimmed.length < 3) {
      requestSeqRef.current += 1;
      setResults([]);
      setSearching(false);
      setSearchError(null);
      return;
    }

    const seq = ++requestSeqRef.current;
    setSearching(true);
    setSearchError(null);

    const timer = setTimeout(async () => {
      const controller = new AbortController();
      abortRef.current = controller;
      try {
        const found = await hubsService.getClient(hubOrigin).searchPeople(trimmed, controller.signal);
        if (seq !== requestSeqRef.current) return; // stale reply — ignore
        setResults(found);
      } catch (err: any) {
        if (err?.name === 'AbortError' || seq !== requestSeqRef.current) return;
        setSearchError(formatHubError(err, 'Could not search people.'));
        setResults([]);
      } finally {
        if (seq === requestSeqRef.current) {
          setSearching(false);
        }
      }
    }, 350);

    return () => {
      clearTimeout(timer);
      abortRef.current?.abort();
    };
  }, [query, hubOrigin]);

  const loadInvites = async () => {
    setLoadingInvites(true);
    setInvitesError(null);
    try {
      const list = await hubsService.getClient(hubOrigin).listInvites(groupId);
      setInvites(list);
    } catch (err) {
      setInvitesError(formatHubError(err, 'Could not load active invites.'));
    } finally {
      setLoadingInvites(false);
    }
  };

  useEffect(() => {
    if (tab === 'invite') {
      loadInvites();
    }
  }, [tab, hubOrigin, groupId]);

  const handleSendRequest = async (person: Person) => {
    if (sendingId || sentIds.has(person.id)) return;
    setSendingId(person.id);
    try {
      await hubsService.getClient(hubOrigin).sendGroupRequest(groupId, person.id);
      setSentIds(prev => new Set(prev).add(person.id));
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      showToast(`Request sent to ${person.name}.`, 'success');
    } catch (err) {
      showToast(formatHubError(err, 'Could not send request.'), 'error');
    } finally {
      setSendingId(null);
    }
  };

  const handleCreateInvite = async () => {
    if (creatingInvite) return;
    setCreatingInvite(true);
    setInvitesError(null);
    try {
      const invite = await hubsService.getClient(hubOrigin).createInvite(groupId);
      setCreatedInvite(invite);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      await loadInvites();
    } catch (err) {
      showToast(formatHubError(err, 'Could not create invite link.'), 'error');
    } finally {
      setCreatingInvite(false);
    }
  };

  const handleCopyInvite = () => {
    if (!createdInvite) return;
    Clipboard.setString(createdInvite.url);
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    showToast('Invite link copied.', 'success');
  };

  const handleShareInvite = async () => {
    if (!createdInvite) return;
    try {
      await Share.share({
        message: `Join "${groupName}" on SuperBrain:\n${createdInvite.url}`,
        url: createdInvite.url,
      });
    } catch {
      // user cancelled or share sheet failed
    }
  };

  const confirmRevokeInvite = async () => {
    if (!revokeTarget || revoking) return;
    setRevoking(true);
    try {
      await hubsService.getClient(hubOrigin).revokeInvite(groupId, revokeTarget.id);
      setInvites(prev => prev.filter(i => i.id !== revokeTarget.id));
      if (createdInvite?.id === revokeTarget.id) {
        setCreatedInvite(null);
      }
      setRevokeTarget(null);
      showToast('Invite cancelled.', 'success');
    } catch (err) {
      showToast(formatHubError(err, 'Could not cancel invite.'), 'error');
    } finally {
      setRevoking(false);
    }
  };

  return (
    <KeyboardAvoidingView
      style={styles.container}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
    >
      <StatusBar barStyle="light-content" backgroundColor={colors.background} />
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
          <Text style={styles.headerTitle}>Add people</Text>
          <Text style={styles.headerSubtitle} numberOfLines={1}>
            {groupName}
          </Text>
        </View>
      </View>

      <View style={styles.tabs}>
        <TouchableOpacity
          style={[styles.tab, tab === 'search' && styles.tabActive]}
          onPress={() => setTab('search')}
          accessibilityRole="tab"
        >
          <Ionicons
            name="search-outline"
            size={16}
            color={tab === 'search' ? '#fff' : colors.textMuted}
          />
          <Text style={[styles.tabText, tab === 'search' && styles.tabTextActive]}>
            By handle
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.tab, tab === 'invite' && styles.tabActive]}
          onPress={() => setTab('invite')}
          accessibilityRole="tab"
        >
          <Ionicons
            name="qr-code-outline"
            size={16}
            color={tab === 'invite' ? '#fff' : colors.textMuted}
          />
          <Text style={[styles.tabText, tab === 'invite' && styles.tabTextActive]}>
            Invite link & QR
          </Text>
        </TouchableOpacity>
      </View>

      <ScrollView
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
      >
        {tab === 'search' ? (
          <View>
            <View style={styles.searchBox}>
              <Ionicons name="at" size={18} color={colors.textMuted} />
              <TextInput
                style={styles.searchInput}
                value={query}
                onChangeText={t => setQuery(t.toLowerCase().replace(/[^a-z0-9_]/g, ''))}
                placeholder="Search public handle (3+ letters)"
                placeholderTextColor={colors.textMuted}
                autoCapitalize="none"
                autoCorrect={false}
                maxLength={20}
              />
              {query.length > 0 && (
                <TouchableOpacity
                  onPress={() => setQuery('')}
                  accessibilityRole="button"
                  accessibilityLabel="Clear search"
                >
                  <Ionicons name="close-circle" size={18} color={colors.textMuted} />
                </TouchableOpacity>
              )}
            </View>

            {searchError && (
              <View style={styles.errorBox}>
                <Ionicons name="alert-circle" size={18} color={colors.error} />
                <Text style={styles.errorText}>{searchError}</Text>
              </View>
            )}

            {query.trim().length < 3 ? (
              <View style={styles.emptyCard}>
                <Ionicons name="people-outline" size={32} color={colors.textMuted} />
                <Text style={styles.emptyTitle}>Find people on this hub</Text>
                <Text style={styles.emptyText}>
                  Type at least 3 characters of someone’s handle. Only public profiles appear here — for private profiles, use an invite link.
                </Text>
              </View>
            ) : searching ? (
              <View style={styles.loadingCard}>
                <ActivityIndicator color={colors.primary} />
                <Text style={styles.emptyText}>Searching…</Text>
              </View>
            ) : results.length === 0 ? (
              <View style={styles.emptyCard}>
                <Text style={styles.emptyTitle}>No matches</Text>
                <Text style={styles.emptyText}>
                  No public profile starts with @{query.trim()}. You can still invite them with a link.
                </Text>
              </View>
            ) : (
              <View style={styles.card}>
                {results.map((person, idx) => {
                  const isSent = sentIds.has(person.id);
                  const isSending = sendingId === person.id;
                  return (
                    <View
                      key={person.id}
                      style={[
                        styles.personRow,
                        idx < results.length - 1 && styles.divider,
                      ]}
                    >
                      <HubAvatar name={person.name} photoUrl={person.photo_url} size={42} />
                      <View style={styles.personInfo}>
                        <Text style={styles.personName} numberOfLines={1}>
                          {person.name}
                        </Text>
                        {person.handle && (
                          <Text style={styles.personHandle}>@{person.handle}</Text>
                        )}
                      </View>
                      <TouchableOpacity
                        style={[
                          styles.sendButton,
                          isSent && styles.sentButton,
                          isSending && styles.buttonDisabled,
                        ]}
                        onPress={() => handleSendRequest(person)}
                        disabled={isSent || isSending}
                        accessibilityRole="button"
                        accessibilityLabel={
                          isSent ? `Request sent to ${person.name}` : `Invite ${person.name}`
                        }
                      >
                        {isSending ? (
                          <ActivityIndicator size="small" color="#fff" />
                        ) : (
                          <Text style={[styles.sendButtonText, isSent && styles.sentButtonText]}>
                            {isSent ? 'Sent' : 'Invite'}
                          </Text>
                        )}
                      </TouchableOpacity>
                    </View>
                  );
                })}
              </View>
            )}
          </View>
        ) : (
          <View>
            <View style={styles.card}>
              <Text style={styles.cardTitle}>Invite with a link</Text>
              <Text style={styles.cardDescription}>
                Anyone with the link can join this group after confirming. Links expire after 7 days and stop working if you leave.
              </Text>

              <TouchableOpacity
                style={[styles.primaryButton, creatingInvite && styles.buttonDisabled]}
                onPress={handleCreateInvite}
                disabled={creatingInvite}
                accessibilityRole="button"
              >
                {creatingInvite ? (
                  <ActivityIndicator color="#fff" />
                ) : (
                  <>
                    <Ionicons name="link-outline" size={18} color="#fff" />
                    <Text style={styles.primaryButtonText}>
                      {createdInvite ? 'Create another link' : 'Create invite link'}
                    </Text>
                  </>
                )}
              </TouchableOpacity>

              {createdInvite && (
                <View style={styles.inviteCreatedBox}>
                  <View style={styles.qrWrap}>
                    <QrCode
                      value={createdInvite.url}
                      size={220}
                      accessibilityLabel={`QR code to join ${groupName}`}
                    />
                  </View>
                  <Text style={styles.inviteUrl} selectable>
                    {createdInvite.url}
                  </Text>
                  <Text style={styles.inviteExpiry}>
                    {formatExpiry(createdInvite.expires_at)} · The link is only shown once, so copy or share it now.
                  </Text>
                  <View style={styles.inviteActions}>
                    <TouchableOpacity
                      style={styles.secondaryButton}
                      onPress={handleCopyInvite}
                      accessibilityRole="button"
                      accessibilityLabel="Copy invite link"
                    >
                      <Ionicons name="copy-outline" size={16} color={colors.primaryLight} />
                      <Text style={styles.secondaryButtonText}>Copy</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={styles.shareButton}
                      onPress={handleShareInvite}
                      accessibilityRole="button"
                      accessibilityLabel="Share invite link"
                    >
                      <Ionicons name="share-outline" size={16} color="#fff" />
                      <Text style={styles.shareButtonText}>Share</Text>
                    </TouchableOpacity>
                  </View>
                </View>
              )}
            </View>

            <View style={styles.section}>
              <Text style={styles.sectionTitle}>Active invites</Text>
              {invitesError && (
                <View style={styles.errorBox}>
                  <Ionicons name="alert-circle" size={18} color={colors.error} />
                  <Text style={styles.errorText}>{invitesError}</Text>
                </View>
              )}
              <View style={styles.card}>
                {loadingInvites ? (
                  <ActivityIndicator color={colors.primary} style={{ paddingVertical: 16 }} />
                ) : invites.length === 0 ? (
                  <Text style={styles.emptyListText}>No active invite links.</Text>
                ) : (
                  invites.map((inv, idx) => (
                    <View
                      key={inv.id}
                      style={[
                        styles.inviteRow,
                        idx < invites.length - 1 && styles.divider,
                      ]}
                    >
                      <View style={styles.inviteRowInfo}>
                        <Text style={styles.inviteCreator}>
                          Created by {inv.created_by.name}
                        </Text>
                        <Text style={styles.inviteMeta}>{formatExpiry(inv.expires_at)}</Text>
                      </View>
                      <TouchableOpacity
                        style={styles.cancelInviteButton}
                        onPress={() => setRevokeTarget(inv)}
                        accessibilityRole="button"
                        accessibilityLabel={`Cancel invite created by ${inv.created_by.name}`}
                      >
                        <Text style={styles.cancelInviteText}>Cancel</Text>
                      </TouchableOpacity>
                    </View>
                  ))
                )}
              </View>
            </View>
          </View>
        )}
      </ScrollView>

      <ConfirmDialog
        visible={revokeTarget !== null}
        title="Cancel invite link?"
        message="Anyone who tries to open this link or QR code after you cancel it won’t be able to join."
        confirmText="Cancel invite"
        destructive
        loading={revoking}
        icon="close-circle-outline"
        onCancel={() => setRevokeTarget(null)}
        onConfirm={confirmRevokeInvite}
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
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 20,
    paddingTop: 60,
    paddingBottom: 14,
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
    fontSize: 13,
    color: colors.textMuted,
    marginTop: 2,
  },
  tabs: {
    flexDirection: 'row',
    marginHorizontal: 20,
    marginBottom: 16,
    backgroundColor: colors.backgroundCard,
    borderRadius: 12,
    padding: 4,
    borderWidth: 1,
    borderColor: colors.border,
  },
  tab: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 10,
    borderRadius: 9,
  },
  tabActive: {
    backgroundColor: colors.primary,
  },
  tabText: {
    color: colors.textMuted,
    fontSize: 14,
    fontWeight: '600',
  },
  tabTextActive: {
    color: '#fff',
  },
  content: {
    paddingHorizontal: 20,
    paddingBottom: 48,
  },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.backgroundCard,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 8,
    marginBottom: 14,
  },
  searchInput: {
    flex: 1,
    color: colors.text,
    fontSize: 16,
  },
  card: {
    backgroundColor: colors.backgroundCard,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 16,
  },
  cardTitle: {
    fontSize: 18,
    fontWeight: '700',
    color: colors.text,
    marginBottom: 6,
  },
  cardDescription: {
    fontSize: 13,
    color: colors.textSecondary,
    lineHeight: 19,
    marginBottom: 14,
  },
  emptyCard: {
    backgroundColor: colors.backgroundCard,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 28,
    alignItems: 'center',
    gap: 8,
  },
  loadingCard: {
    padding: 28,
    alignItems: 'center',
    gap: 10,
  },
  emptyTitle: {
    fontSize: 16,
    fontWeight: '600',
    color: colors.text,
  },
  emptyText: {
    fontSize: 13,
    color: colors.textMuted,
    textAlign: 'center',
    lineHeight: 19,
  },
  emptyListText: {
    fontSize: 14,
    color: colors.textMuted,
    textAlign: 'center',
    paddingVertical: 10,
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
  personRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 10,
  },
  divider: {
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  personInfo: {
    flex: 1,
  },
  personName: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.text,
  },
  personHandle: {
    fontSize: 12,
    color: colors.textMuted,
    marginTop: 2,
  },
  sendButton: {
    backgroundColor: colors.primary,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 8,
    minWidth: 72,
    alignItems: 'center',
  },
  sentButton: {
    backgroundColor: `${colors.success}25`,
    borderWidth: 1,
    borderColor: `${colors.success}50`,
  },
  sendButtonText: {
    color: '#fff',
    fontSize: 13,
    fontWeight: '600',
  },
  sentButtonText: {
    color: colors.success,
  },
  primaryButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    backgroundColor: colors.primary,
    paddingVertical: 13,
    borderRadius: 10,
    minHeight: 46,
  },
  primaryButtonText: {
    color: '#fff',
    fontSize: 15,
    fontWeight: '600',
  },
  buttonDisabled: {
    opacity: 0.6,
  },
  inviteCreatedBox: {
    marginTop: 18,
    paddingTop: 18,
    borderTopWidth: 1,
    borderTopColor: colors.border,
    alignItems: 'center',
  },
  qrWrap: {
    marginBottom: 14,
    borderRadius: 14,
    overflow: 'hidden',
  },
  inviteUrl: {
    fontSize: 13,
    color: colors.text,
    backgroundColor: colors.background,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    width: '100%',
    textAlign: 'center',
    marginBottom: 8,
  },
  inviteExpiry: {
    fontSize: 12,
    color: colors.textMuted,
    textAlign: 'center',
    lineHeight: 17,
    marginBottom: 14,
  },
  inviteActions: {
    flexDirection: 'row',
    gap: 10,
    width: '100%',
  },
  secondaryButton: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 12,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: `${colors.primary}55`,
    backgroundColor: `${colors.primary}18`,
  },
  secondaryButtonText: {
    color: colors.primaryLight,
    fontSize: 14,
    fontWeight: '600',
  },
  shareButton: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 12,
    borderRadius: 10,
    backgroundColor: colors.primary,
  },
  shareButtonText: {
    color: '#fff',
    fontSize: 14,
    fontWeight: '600',
  },
  section: {
    marginTop: 20,
  },
  sectionTitle: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.textMuted,
    marginBottom: 10,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  inviteRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 10,
    gap: 10,
  },
  inviteRowInfo: {
    flex: 1,
  },
  inviteCreator: {
    fontSize: 14,
    fontWeight: '600',
    color: colors.text,
  },
  inviteMeta: {
    fontSize: 12,
    color: colors.textMuted,
    marginTop: 2,
  },
  cancelInviteButton: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: `${colors.error}20`,
  },
  cancelInviteText: {
    color: colors.error,
    fontSize: 12,
    fontWeight: '600',
  },
});

export default AddPeopleScreen;
