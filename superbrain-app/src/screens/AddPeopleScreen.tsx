import React, { useState, useEffect } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
  Share,
  Clipboard,
  StatusBar,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { NativeStackScreenProps } from '@react-navigation/native-stack';
import { RootStackParamList } from '../../App';
import { colors } from '../theme/colors';
import groupsService from '../services/groups';
import localDb from '../services/localDb';
import { buildInviteQrLink, resolveGroupBlobUrl } from '../services/groupAddress';
import { MutualContact, findMutualContactsForGroup } from '../services/groupLogic';
import { GroupInvite, LocalGroupRecord } from '../services/groupTypes';
import { formatExpiry, formatGroupError } from '../services/groupFormat';
import GroupAvatar from '../components/GroupAvatar';
import QrCode from '../components/QrCode';
import ConfirmDialog from '../components/ConfirmDialog';
import CustomToast from '../components/CustomToast';

type Props = NativeStackScreenProps<RootStackParamList, 'AddPeople'>;
type Tab = 'invite' | 'contacts';

const AddPeopleScreen = ({ navigation, route }: Props) => {
  const { groupId, groupName } = route.params;
  const [tab, setTab] = useState<Tab>('invite');

  const [group, setGroup] = useState<LocalGroupRecord | null>(null);
  const [allGroups, setAllGroups] = useState<LocalGroupRecord[]>([]);
  const [contacts, setContacts] = useState<MutualContact[]>([]);
  const [loading, setLoading] = useState(true);

  // Invite link state
  const [createdInvite, setCreatedInvite] = useState<{
    key: string;
    link: string;
    qrLink: string;
    qrFits: boolean;
    expires: number;
  } | null>(null);
  const [creatingInvite, setCreatingInvite] = useState(false);
  const [invitesError, setInvitesError] = useState<string | null>(null);
  const [cancelTarget, setCancelTarget] = useState<GroupInvite | null>(null);
  const [cancelling, setCancelling] = useState(false);

  // Ask contacts state
  const [askedIds, setAskedIds] = useState<Set<string>>(new Set());
  const [askingId, setAskingId] = useState<string | null>(null);

  const [toast, setToast] = useState({
    visible: false,
    message: '',
    type: 'info' as 'success' | 'error' | 'warning' | 'info',
  });

  const showToast = (message: string, type: 'success' | 'error' | 'warning' | 'info') => {
    setToast({ visible: true, message, type });
  };

  const loadData = async () => {
    try {
      setLoading(true);
      const [identity, list, blocked] = await Promise.all([
        groupsService.getIdentity(),
        localDb.getGroups(),
        localDb.getBlockedPeople(),
      ]);
      setAllGroups(list);
      const target = list.find(g => g.id === groupId) ?? null;
      setGroup(target);
      if (identity) {
        setContacts(
          findMutualContactsForGroup({
            groups: list,
            targetGroupId: groupId,
            myId: identity.id,
            blockedPersonIds: new Set(blocked.map(b => b.id)),
          }),
        );
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, [groupId]);

  const memberNamesById: Record<string, string> = {};
  if (group) {
    for (const m of group.members) {
      memberNamesById[m.id] = m.name;
    }
  }

  const handleCreateInvite = async () => {
    if (!group || creatingInvite) return;
    setCreatingInvite(true);
    setInvitesError(null);
    try {
      const created = await groupsService.createInviteLink(group);
      const qr = buildInviteQrLink({
        groupId: group.id,
        inviteSecret: created.secret,
        hosts: group.hosts,
        preferredHostId: group.last_working_host_id,
      });
      setCreatedInvite({
        key: created.key,
        link: created.link,
        qrLink: qr.link,
        qrFits: qr.fits,
        expires: created.expires,
      });
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      const fresh = await localDb.getGroup(groupId);
      if (fresh) setGroup(fresh);
    } catch (err) {
      const msg = formatGroupError(err, 'Could not create invite link.');
      setInvitesError(msg);
      showToast(msg, 'error');
    } finally {
      setCreatingInvite(false);
    }
  };

  const handleCopyInvite = () => {
    if (!createdInvite) return;
    Clipboard.setString(createdInvite.link);
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    showToast('Invite link copied.', 'success');
  };

  const handleShareInvite = async () => {
    if (!createdInvite) return;
    try {
      await Share.share({
        message: `Join “${groupName}” on SuperBrain:\n${createdInvite.link}`,
        url: createdInvite.link,
      });
    } catch {
      // cancelled
    }
  };

  const confirmCancelInvite = async () => {
    if (!cancelTarget || !group || cancelling) return;
    setCancelling(true);
    try {
      await groupsService.cancelInvite(group, cancelTarget.key);
      if (createdInvite?.key === cancelTarget.key) {
        setCreatedInvite(null);
      }
      const fresh = await localDb.getGroup(groupId);
      if (fresh) setGroup(fresh);
      setCancelTarget(null);
      showToast('Invite cancelled.', 'success');
    } catch (err) {
      showToast(formatGroupError(err, 'Could not cancel invite.'), 'error');
    } finally {
      setCancelling(false);
    }
  };

  const handleAskContact = async (contact: MutualContact) => {
    if (!group || askingId || askedIds.has(contact.person.id)) return;
    const commonGroup = allGroups.find(g => g.id === contact.commonGroupId);
    if (!commonGroup) return;

    setAskingId(contact.person.id);
    try {
      await groupsService.askPersonToJoin({
        targetGroup: group,
        commonGroup,
        toPersonId: contact.person.id,
      });
      setAskedIds(prev => new Set(prev).add(contact.person.id));
      const fresh = await localDb.getGroup(groupId);
      if (fresh) setGroup(fresh);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      showToast(`Invited ${contact.person.name}.`, 'success');
    } catch (err) {
      showToast(formatGroupError(err, 'Could not send invite.'), 'error');
    } finally {
      setAskingId(null);
    }
  };

  const hasReachableHost = Boolean(group?.hosts.some(h => Boolean(h.address)));

  return (
    <View style={styles.container}>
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
        <TouchableOpacity
          style={[styles.tab, tab === 'contacts' && styles.tabActive]}
          onPress={() => setTab('contacts')}
          accessibilityRole="tab"
        >
          <Ionicons
            name="people-outline"
            size={16}
            color={tab === 'contacts' ? '#fff' : colors.textMuted}
          />
          <Text style={[styles.tabText, tab === 'contacts' && styles.tabTextActive]}>
            From your groups
          </Text>
        </TouchableOpacity>
      </View>

      <ScrollView contentContainerStyle={styles.content}>
        {loading ? (
          <View style={styles.loadingBox}>
            <ActivityIndicator color={colors.primary} />
          </View>
        ) : tab === 'invite' ? (
          <View>
            {!hasReachableHost && (
              <View style={styles.warningBox}>
                <Ionicons name="warning-outline" size={18} color={colors.warning} />
                <Text style={styles.warningText}>
                  No host has a reachable address yet. Friends outside your home network won’t be able to open the link until one does.
                </Text>
              </View>
            )}

            <View style={styles.card}>
              <Text style={styles.cardTitle}>Invite with a link</Text>
              <Text style={styles.cardDescription}>
                Anyone with the link can join after confirming. Links expire after 7 days and stop working if someone is removed.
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

              {invitesError && (
                <View style={styles.errorBox}>
                  <Ionicons name="alert-circle" size={18} color={colors.error} />
                  <Text style={styles.errorText}>{invitesError}</Text>
                </View>
              )}

              {createdInvite && (
                <View style={styles.inviteCreatedBox}>
                  {createdInvite.qrFits && (
                    <View style={styles.qrWrap}>
                      <QrCode
                        value={createdInvite.qrLink}
                        size={220}
                        accessibilityLabel={`QR code to join ${groupName}`}
                      />
                    </View>
                  )}
                  <Text style={styles.inviteUrl} selectable>
                    {createdInvite.link}
                  </Text>
                  <Text style={styles.inviteExpiry}>
                    {formatExpiry(createdInvite.expires)} · Shown only once, so copy or share it now.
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
              <Text style={styles.sectionTitle}>Open invites</Text>
              <View style={styles.card}>
                {!group || group.invites.length === 0 ? (
                  <Text style={styles.emptyListText}>No open invites.</Text>
                ) : (
                  group.invites.map((inv, idx) => (
                    <View
                      key={inv.key}
                      style={[
                        styles.inviteRow,
                        idx < group.invites.length - 1 && styles.divider,
                      ]}
                    >
                      <View style={styles.inviteRowInfo}>
                        <Text style={styles.inviteCreator}>
                          {inv.to
                            ? `For ${memberNamesById[inv.to] || 'someone you asked'}`
                            : `Created by ${memberNamesById[inv.by] || 'a member'}`}
                        </Text>
                        <Text style={styles.inviteMeta}>{formatExpiry(inv.expires)}</Text>
                      </View>
                      <TouchableOpacity
                        style={styles.cancelInviteButton}
                        onPress={() => setCancelTarget(inv)}
                        accessibilityRole="button"
                        accessibilityLabel="Cancel invite"
                      >
                        <Text style={styles.cancelInviteText}>Cancel</Text>
                      </TouchableOpacity>
                    </View>
                  ))
                )}
              </View>
            </View>
          </View>
        ) : (
          <View>
            {contacts.length === 0 ? (
              <View style={styles.emptyCard}>
                <Ionicons name="people-outline" size={32} color={colors.textMuted} />
                <Text style={styles.emptyTitle}>Nobody else to ask yet</Text>
                <Text style={styles.emptyText}>
                  People from your other groups appear here so you can invite them without sending a link.
                </Text>
              </View>
            ) : (
              <View style={styles.card}>
                {contacts.map((contact, idx) => {
                  const isAsked = askedIds.has(contact.person.id);
                  const isAsking = askingId === contact.person.id;
                  const commonGroup = allGroups.find(g => g.id === contact.commonGroupId);
                  const avatarUrl = commonGroup
                    ? resolveGroupBlobUrl(
                        contact.person.photo,
                        groupsService.hostsOf(commonGroup),
                        commonGroup.last_working_host_id,
                      )
                    : null;
                  return (
                    <View
                      key={contact.person.id}
                      style={[
                        styles.personRow,
                        idx < contacts.length - 1 && styles.divider,
                      ]}
                    >
                      <GroupAvatar
                        name={contact.person.name}
                        photoUrl={avatarUrl}
                        size={42}
                      />
                      <View style={styles.personInfo}>
                        <Text style={styles.personName} numberOfLines={1}>
                          {contact.person.name}
                        </Text>
                        <Text style={styles.personMeta} numberOfLines={1}>
                          In {contact.commonGroupName}
                        </Text>
                      </View>
                      <TouchableOpacity
                        style={[
                          styles.sendButton,
                          isAsked && styles.sentButton,
                          isAsking && styles.buttonDisabled,
                        ]}
                        onPress={() => handleAskContact(contact)}
                        disabled={isAsked || isAsking}
                        accessibilityRole="button"
                        accessibilityLabel={
                          isAsked ? `Invited ${contact.person.name}` : `Ask ${contact.person.name}`
                        }
                      >
                        {isAsking ? (
                          <ActivityIndicator size="small" color="#fff" />
                        ) : (
                          <Text style={[styles.sendButtonText, isAsked && styles.sentButtonText]}>
                            {isAsked ? 'Asked' : 'Ask'}
                          </Text>
                        )}
                      </TouchableOpacity>
                    </View>
                  );
                })}
              </View>
            )}
          </View>
        )}
      </ScrollView>

      <ConfirmDialog
        visible={cancelTarget !== null}
        title="Cancel invite?"
        message="Anyone who tries to use this invite after you cancel it won’t be able to join."
        confirmText="Cancel invite"
        destructive
        loading={cancelling}
        icon="close-circle-outline"
        onCancel={() => setCancelTarget(null)}
        onConfirm={confirmCancelInvite}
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
  loadingBox: {
    paddingTop: 48,
    alignItems: 'center',
  },
  warningBox: {
    flexDirection: 'row',
    gap: 8,
    alignItems: 'center',
    backgroundColor: `${colors.warning}1A`,
    borderWidth: 1,
    borderColor: `${colors.warning}40`,
    borderRadius: 12,
    padding: 12,
    marginBottom: 14,
  },
  warningText: {
    flex: 1,
    fontSize: 13,
    color: colors.textSecondary,
    lineHeight: 18,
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
    marginTop: 12,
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
  personMeta: {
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
    fontSize: 13,
    fontWeight: '600',
  },
});

export default AddPeopleScreen;
