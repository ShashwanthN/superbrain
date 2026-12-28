import React, { useState, useEffect, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
  RefreshControl,
  StatusBar,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { NativeStackScreenProps } from '@react-navigation/native-stack';
import { RootStackParamList } from '../../App';
import { colors } from '../theme/colors';
import hubsService from '../services/hubs';
import localDb from '../services/localDb';
import { HubRequestRecord, SavedHub } from '../services/hubTypes';
import { formatExpiry, formatHubError, isOfflineHubError } from '../services/hubFormat';
import groupPrefsService from '../services/groupPrefs';
import { requestGroupNotificationPermissionOnce } from '../services/notificationService';
import HubAvatar from '../components/HubAvatar';
import ConfirmDialog from '../components/ConfirmDialog';
import CustomToast from '../components/CustomToast';

type Props = NativeStackScreenProps<RootStackParamList, 'GroupRequests'>;
type Tab = 'incoming' | 'sent';

const GroupRequestsScreen = ({ navigation }: Props) => {
  const [tab, setTab] = useState<Tab>('incoming');
  const [hubs, setHubs] = useState<SavedHub[]>([]);
  const [requests, setRequests] = useState<HubRequestRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [offline, setOffline] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [blockTarget, setBlockTarget] = useState<HubRequestRecord | null>(null);
  const [blocking, setBlocking] = useState(false);
  const [toast, setToast] = useState({
    visible: false,
    message: '',
    type: 'info' as 'success' | 'error' | 'warning' | 'info',
  });
  const busyRef = useRef(false);

  const showToast = (message: string, type: 'success' | 'error' | 'warning' | 'info') => {
    setToast({ visible: true, message, type });
  };

  const loadRequests = async (isRefresh = false) => {
    try {
      if (isRefresh) setRefreshing(true);
      setLoadError(null);
      setOffline(false);

      const loadedHubs = await hubsService.loadHubs();
      setHubs(loadedHubs);

      // Instant cached paint
      const cached = await hubsService.getCachedRequests();
      if (cached.requests.length > 0) {
        setRequests(cached.requests);
        setLoading(false);
      }

      if (loadedHubs.length === 0) {
        setRequests([]);
        setLoading(false);
        return;
      }

      const fresh = await hubsService.refreshAllRequests();
      setRequests(fresh.requests);
      if (fresh.errors.length > 0) {
        const allOffline = fresh.errors.every(e => isOfflineHubError(e.error));
        if (allOffline) setOffline(true);
        else setLoadError(formatHubError(fresh.errors[0].error, 'Some requests could not be refreshed.'));
      }
    } catch (err) {
      if (isOfflineHubError(err)) setOffline(true);
      else setLoadError(formatHubError(err, 'Could not load requests.'));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  };

  useEffect(() => {
    loadRequests(false);
  }, []);

  const hubNameFor = (origin: string) => hubs.find(h => h.origin === origin)?.name ?? origin;
  const showHubName = hubs.length > 1;

  const incoming = requests.filter(r => r.direction === 'incoming');
  const sent = requests.filter(r => r.direction === 'sent');
  const visible = tab === 'incoming' ? incoming : sent;

  const removeLocalRequest = async (req: HubRequestRecord) => {
    const next = requests.filter(r => !(r.hub_origin === req.hub_origin && r.id === req.id));
    setRequests(next);
    const hubInc = next.filter(r => r.hub_origin === req.hub_origin && r.direction === 'incoming');
    const hubSent = next.filter(r => r.hub_origin === req.hub_origin && r.direction === 'sent');
    await localDb.replaceHubRequests(req.hub_origin, hubInc, hubSent);
  };

  const handleAccept = async (req: HubRequestRecord) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusyId(req.id);
    try {
      const group = await hubsService.getClient(req.hub_origin).acceptRequest(req.id);
      await localDb.upsertHubGroups(req.hub_origin, [group]);
      await groupPrefsService.publishShareTargets();
      requestGroupNotificationPermissionOnce().catch(() => {});
      await removeLocalRequest(req);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      showToast(`Joined "${group.name}".`, 'success');
    } catch (err) {
      showToast(formatHubError(err, 'Could not accept request.'), 'error');
    } finally {
      setBusyId(null);
      busyRef.current = false;
    }
  };

  const handleDecline = async (req: HubRequestRecord) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusyId(req.id);
    try {
      await hubsService.getClient(req.hub_origin).declineRequest(req.id);
      await removeLocalRequest(req);
      showToast('Request declined.', 'info');
    } catch (err) {
      showToast(formatHubError(err, 'Could not decline request.'), 'error');
    } finally {
      setBusyId(null);
      busyRef.current = false;
    }
  };

  const handleCancelSent = async (req: HubRequestRecord) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusyId(req.id);
    try {
      await hubsService.getClient(req.hub_origin).cancelRequest(req.id);
      await removeLocalRequest(req);
      showToast('Request cancelled.', 'info');
    } catch (err) {
      showToast(formatHubError(err, 'Could not cancel request.'), 'error');
    } finally {
      setBusyId(null);
      busyRef.current = false;
    }
  };

  const confirmBlock = async () => {
    if (!blockTarget || busyRef.current) return;
    busyRef.current = true;
    setBlocking(true);
    try {
      await hubsService.getClient(blockTarget.hub_origin).blockUser(blockTarget.from.id);
      // Blocking closes all open requests between the two users on that hub.
      const next = requests.filter(
        r =>
          !(
            r.hub_origin === blockTarget.hub_origin &&
            (r.from.id === blockTarget.from.id || r.to.id === blockTarget.from.id)
          ),
      );
      setRequests(next);
      const hubInc = next.filter(r => r.hub_origin === blockTarget.hub_origin && r.direction === 'incoming');
      const hubSent = next.filter(r => r.hub_origin === blockTarget.hub_origin && r.direction === 'sent');
      await localDb.replaceHubRequests(blockTarget.hub_origin, hubInc, hubSent);
      setBlockTarget(null);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      showToast(`Blocked ${blockTarget.from.name}.`, 'success');
    } catch (err) {
      showToast(formatHubError(err, 'Could not block user.'), 'error');
    } finally {
      setBlocking(false);
      busyRef.current = false;
    }
  };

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
        <Text style={styles.headerTitle}>Group requests</Text>
      </View>

      <View style={styles.tabs}>
        <TouchableOpacity
          style={[styles.tab, tab === 'incoming' && styles.tabActive]}
          onPress={() => setTab('incoming')}
          accessibilityRole="tab"
        >
          <Text style={[styles.tabText, tab === 'incoming' && styles.tabTextActive]}>
            Incoming{incoming.length > 0 ? ` (${incoming.length})` : ''}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.tab, tab === 'sent' && styles.tabActive]}
          onPress={() => setTab('sent')}
          accessibilityRole="tab"
        >
          <Text style={[styles.tabText, tab === 'sent' && styles.tabTextActive]}>
            Sent{sent.length > 0 ? ` (${sent.length})` : ''}
          </Text>
        </TouchableOpacity>
      </View>

      <ScrollView
        contentContainerStyle={styles.content}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => loadRequests(true)}
            tintColor={colors.primary}
            colors={[colors.primary]}
          />
        }
      >
        {offline && (
          <View style={styles.bannerWarning}>
            <Ionicons name="cloud-offline-outline" size={18} color={colors.warning} />
            <Text style={styles.bannerText}>You’re offline. Showing saved requests.</Text>
          </View>
        )}

        {loadError && (
          <View style={styles.bannerError}>
            <Ionicons name="alert-circle" size={18} color={colors.error} />
            <Text style={styles.bannerErrorText}>{loadError}</Text>
          </View>
        )}

        {loading && requests.length === 0 ? (
          <View style={styles.center}>
            <ActivityIndicator size="large" color={colors.primary} />
          </View>
        ) : visible.length === 0 ? (
          <View style={styles.emptyCard}>
            <Ionicons
              name={tab === 'incoming' ? 'mail-outline' : 'paper-plane-outline'}
              size={36}
              color={colors.textMuted}
            />
            <Text style={styles.emptyTitle}>
              {tab === 'incoming' ? 'No incoming requests' : 'No sent requests'}
            </Text>
            <Text style={styles.emptyText}>
              {tab === 'incoming'
                ? 'When someone invites you to a group by handle, it shows up here.'
                : 'Requests you send from a group’s Add people screen appear here until they’re answered.'}
            </Text>
          </View>
        ) : (
          visible.map(req => {
            const isBusy = busyId === req.id;
            return (
              <View key={`${req.hub_origin}-${req.id}`} style={styles.card}>
                <View style={styles.cardTop}>
                  <HubAvatar
                    name={req.group.name}
                    photoUrl={req.group.photo_url}
                    size={48}
                  />
                  <View style={styles.cardInfo}>
                    <Text style={styles.groupName} numberOfLines={1}>
                      {req.group.name}
                    </Text>
                    <Text style={styles.metaText}>
                      {tab === 'incoming'
                        ? `From ${req.from.name}${req.from.handle ? ` (@${req.from.handle})` : ''}`
                        : `To ${req.to.name}${req.to.handle ? ` (@${req.to.handle})` : ''}`}
                    </Text>
                    <Text style={styles.subMetaText}>
                      {req.group.member_count}{' '}
                      {req.group.member_count === 1 ? 'member' : 'members'} ·{' '}
                      {formatExpiry(req.expires_at)}
                      {showHubName ? ` · ${hubNameFor(req.hub_origin)}` : ''}
                    </Text>
                  </View>
                </View>

                {tab === 'incoming' ? (
                  <View style={styles.actionsRow}>
                    <TouchableOpacity
                      style={[styles.acceptButton, isBusy && styles.buttonDisabled]}
                      onPress={() => handleAccept(req)}
                      disabled={isBusy}
                      accessibilityRole="button"
                      accessibilityLabel={`Accept invite to ${req.group.name}`}
                    >
                      {isBusy ? (
                        <ActivityIndicator size="small" color="#fff" />
                      ) : (
                        <Text style={styles.acceptText}>Accept</Text>
                      )}
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={[styles.declineButton, isBusy && styles.buttonDisabled]}
                      onPress={() => handleDecline(req)}
                      disabled={isBusy}
                      accessibilityRole="button"
                      accessibilityLabel={`Decline invite to ${req.group.name}`}
                    >
                      <Text style={styles.declineText}>Decline</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={[styles.blockButton, isBusy && styles.buttonDisabled]}
                      onPress={() => setBlockTarget(req)}
                      disabled={isBusy}
                      accessibilityRole="button"
                      accessibilityLabel={`Block ${req.from.name}`}
                    >
                      <Ionicons name="ban-outline" size={16} color={colors.error} />
                    </TouchableOpacity>
                  </View>
                ) : (
                  <TouchableOpacity
                    style={[styles.cancelSentButton, isBusy && styles.buttonDisabled]}
                    onPress={() => handleCancelSent(req)}
                    disabled={isBusy}
                    accessibilityRole="button"
                  >
                    {isBusy ? (
                      <ActivityIndicator size="small" color={colors.error} />
                    ) : (
                      <Text style={styles.cancelSentText}>Cancel request</Text>
                    )}
                  </TouchableOpacity>
                )}
              </View>
            );
          })
        )}
      </ScrollView>

      <ConfirmDialog
        visible={blockTarget !== null}
        title={`Block ${blockTarget?.from.name ?? 'this person'}?`}
        message={`They won’t be able to find you or send you requests on ${blockTarget ? hubNameFor(blockTarget.hub_origin) : 'this hub'}, and open requests between you will be closed.`}
        confirmText="Block"
        destructive
        loading={blocking}
        icon="ban-outline"
        onCancel={() => setBlockTarget(null)}
        onConfirm={confirmBlock}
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
  headerTitle: {
    fontSize: 28,
    fontWeight: '700',
    color: colors.text,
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
    paddingVertical: 10,
    borderRadius: 9,
    alignItems: 'center',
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
  center: {
    paddingTop: 64,
    alignItems: 'center',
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
  emptyCard: {
    backgroundColor: colors.backgroundCard,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 32,
    alignItems: 'center',
    gap: 10,
  },
  emptyTitle: {
    fontSize: 17,
    fontWeight: '600',
    color: colors.text,
  },
  emptyText: {
    fontSize: 13,
    color: colors.textMuted,
    textAlign: 'center',
    lineHeight: 19,
  },
  card: {
    backgroundColor: colors.backgroundCard,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 16,
    marginBottom: 12,
  },
  cardTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    marginBottom: 14,
  },
  cardInfo: {
    flex: 1,
  },
  groupName: {
    fontSize: 17,
    fontWeight: '700',
    color: colors.text,
  },
  metaText: {
    fontSize: 13,
    color: colors.textSecondary,
    marginTop: 2,
  },
  subMetaText: {
    fontSize: 12,
    color: colors.textMuted,
    marginTop: 2,
  },
  actionsRow: {
    flexDirection: 'row',
    gap: 8,
  },
  acceptButton: {
    flex: 1,
    backgroundColor: colors.primary,
    paddingVertical: 11,
    borderRadius: 10,
    alignItems: 'center',
  },
  acceptText: {
    color: '#fff',
    fontSize: 14,
    fontWeight: '600',
  },
  declineButton: {
    flex: 1,
    backgroundColor: colors.background,
    borderWidth: 1,
    borderColor: colors.border,
    paddingVertical: 11,
    borderRadius: 10,
    alignItems: 'center',
  },
  declineText: {
    color: colors.textSecondary,
    fontSize: 14,
    fontWeight: '600',
  },
  blockButton: {
    width: 44,
    backgroundColor: `${colors.error}18`,
    borderWidth: 1,
    borderColor: `${colors.error}45`,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cancelSentButton: {
    backgroundColor: `${colors.error}16`,
    borderWidth: 1,
    borderColor: `${colors.error}40`,
    paddingVertical: 10,
    borderRadius: 10,
    alignItems: 'center',
  },
  cancelSentText: {
    color: colors.error,
    fontSize: 14,
    fontWeight: '600',
  },
  buttonDisabled: {
    opacity: 0.6,
  },
});

export default GroupRequestsScreen;
