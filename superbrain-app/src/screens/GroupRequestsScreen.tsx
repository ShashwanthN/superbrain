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
import groupsService from '../services/groups';
import groupSyncService from '../services/groupSync';
import groupPrefsService from '../services/groupPrefs';
import localDb from '../services/localDb';
import { GroupAsk } from '../services/groupTypes';
import { formatExpiry, formatGroupError } from '../services/groupFormat';
import { resolveGroupBlobUrl } from '../services/groupAddress';
import { requestGroupNotificationPermissionOnce } from '../services/notificationService';
import GroupAvatar from '../components/GroupAvatar';
import ConfirmDialog from '../components/ConfirmDialog';
import CustomToast from '../components/CustomToast';

type Props = NativeStackScreenProps<RootStackParamList, 'GroupRequests'>;

const GroupRequestsScreen = ({ navigation }: Props) => {
  const [asks, setAsks] = useState<GroupAsk[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [blockTarget, setBlockTarget] = useState<GroupAsk | null>(null);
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

  const loadAsks = async (isRefresh = false) => {
    try {
      if (isRefresh) setRefreshing(true);
      setLoadError(null);

      const cached = await localDb.getVisibleGroupAsks();
      setAsks(cached);
      if (cached.length > 0) setLoading(false);

      await groupSyncService.syncGroups();
      const fresh = await localDb.getVisibleGroupAsks();
      setAsks(fresh);
    } catch (err) {
      setLoadError(formatGroupError(err, 'Could not load requests.'));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  };

  useEffect(() => {
    loadAsks(false);
  }, []);

  const handleAccept = async (ask: GroupAsk) => {
    if (busyRef.current) return;
    if (!(await groupsService.isReady())) {
      navigation.navigate('Profile', {
        mode: 'setup',
        nextScreen: 'GroupRequests',
      });
      return;
    }

    busyRef.current = true;
    setBusyId(ask.id);
    try {
      await groupsService.acceptAsk(ask);
      setAsks(prev => prev.filter(a => a.id !== ask.id));
      await groupSyncService.syncGroups([ask.group]).catch(() => {});
      requestGroupNotificationPermissionOnce().catch(() => {});
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      showToast(`Joined “${ask.name}”.`, 'success');
    } catch (err) {
      showToast(formatGroupError(err, 'Could not accept request.'), 'error');
    } finally {
      setBusyId(null);
      busyRef.current = false;
    }
  };

  const handleIgnore = async (ask: GroupAsk) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusyId(ask.id);
    try {
      await localDb.ignoreAsk(ask.id);
      setAsks(prev => prev.filter(a => a.id !== ask.id));
      showToast('Request ignored.', 'info');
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
      await localDb.blockPerson({
        id: blockTarget.from.id,
        name: blockTarget.from.name,
        photo: blockTarget.from.photo,
      });
      await groupPrefsService.syncNativePreferences();
      setAsks(prev => prev.filter(a => a.from.id !== blockTarget.from.id));
      const blockedName = blockTarget.from.name;
      setBlockTarget(null);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      showToast(`Blocked ${blockedName}.`, 'success');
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

      <ScrollView
        contentContainerStyle={styles.content}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => loadAsks(true)}
            tintColor={colors.primary}
            colors={[colors.primary]}
          />
        }
      >
        {loadError && (
          <View style={styles.bannerError}>
            <Ionicons name="alert-circle" size={18} color={colors.error} />
            <Text style={styles.bannerErrorText}>{loadError}</Text>
          </View>
        )}

        {loading && asks.length === 0 ? (
          <View style={styles.center}>
            <ActivityIndicator size="large" color={colors.primary} />
          </View>
        ) : asks.length === 0 ? (
          <View style={styles.emptyCard}>
            <Ionicons name="mail-outline" size={36} color={colors.textMuted} />
            <Text style={styles.emptyTitle}>No open requests</Text>
            <Text style={styles.emptyText}>
              When someone from one of your groups asks you to join another group, it shows up here.
            </Text>
          </View>
        ) : (
          asks.map(ask => {
            const isBusy = busyId === ask.id;
            const photoUrl = resolveGroupBlobUrl(ask.from.photo, ask.hosts);
            return (
              <View key={ask.id} style={styles.card}>
                <View style={styles.cardTop}>
                  <GroupAvatar
                    name={ask.name}
                    photoUrl={photoUrl}
                    size={48}
                  />
                  <View style={styles.cardInfo}>
                    <Text style={styles.groupName} numberOfLines={1}>
                      {ask.name}
                    </Text>
                    <Text style={styles.metaText}>
                      From {ask.from.name}
                    </Text>
                    <Text style={styles.subMetaText}>
                      {formatExpiry(ask.expires)}
                    </Text>
                  </View>
                </View>

                <View style={styles.actionsRow}>
                  <TouchableOpacity
                    style={[styles.acceptButton, isBusy && styles.buttonDisabled]}
                    onPress={() => handleAccept(ask)}
                    disabled={isBusy}
                    accessibilityRole="button"
                    accessibilityLabel={`Accept invite to ${ask.name}`}
                  >
                    {isBusy ? (
                      <ActivityIndicator size="small" color="#fff" />
                    ) : (
                      <Text style={styles.acceptText}>Accept</Text>
                    )}
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={[styles.declineButton, isBusy && styles.buttonDisabled]}
                    onPress={() => handleIgnore(ask)}
                    disabled={isBusy}
                    accessibilityRole="button"
                    accessibilityLabel={`Ignore invite to ${ask.name}`}
                  >
                    <Text style={styles.declineText}>Ignore</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={[styles.blockButton, isBusy && styles.buttonDisabled]}
                    onPress={() => setBlockTarget(ask)}
                    disabled={isBusy}
                    accessibilityRole="button"
                    accessibilityLabel={`Block ${ask.from.name}`}
                  >
                    <Ionicons name="ban-outline" size={16} color={colors.error} />
                  </TouchableOpacity>
                </View>
              </View>
            );
          })
        )}
      </ScrollView>

      <ConfirmDialog
        visible={blockTarget !== null}
        title={`Block ${blockTarget?.from.name ?? 'this person'}?`}
        message="Requests from them will be hidden on this phone. You can unblock them in Settings."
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
  content: {
    paddingHorizontal: 20,
    paddingBottom: 48,
  },
  center: {
    paddingTop: 64,
    alignItems: 'center',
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
  buttonDisabled: {
    opacity: 0.6,
  },
});

export default GroupRequestsScreen;
