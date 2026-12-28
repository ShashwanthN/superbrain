import React, { useState, useEffect } from 'react';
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
  RefreshControl,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { NativeStackScreenProps } from '@react-navigation/native-stack';
import { RootStackParamList } from '../../App';
import { colors } from '../theme/colors';
import apiService from '../services/api';
import groupsService from '../services/groups';
import outboxBridge from '../services/outboxBridge';
import { ServerHostInfo } from '../services/groupTypes';
import { isLocalOrPrivateAddress, normalizeHostAddress } from '../services/groupAddress';
import { classifyServerHostError } from '../services/groupLogic';
import { formatGroupError, formatRelativeTime } from '../services/groupFormat';
import CustomToast from '../components/CustomToast';

type Props = NativeStackScreenProps<RootStackParamList, 'ServerHosting'>;

const ServerHostingScreen = ({ navigation }: Props) => {
  const [info, setInfo] = useState<ServerHostInfo | null>(null);
  const [address, setAddress] = useState('');
  const [dailyLimit, setDailyLimit] = useState('30');
  const [serverName, setServerName] = useState('');

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [needsUpdate, setNeedsUpdate] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const [toast, setToast] = useState({
    visible: false,
    message: '',
    type: 'info' as 'success' | 'error' | 'warning' | 'info',
  });

  const showToast = (message: string, type: 'success' | 'error' | 'warning' | 'info') => {
    setToast({ visible: true, message, type });
  };

  const applyInfo = (data: ServerHostInfo) => {
    setInfo(data);
    setServerName(data.name ?? '');
    setAddress(data.address ?? '');
    setDailyLimit(String(data.daily_limit ?? 30));
  };

  const loadInfo = async (isRefresh = false) => {
    try {
      if (isRefresh) setRefreshing(true);
      else setLoading(true);
      setLoadError(null);
      setNeedsUpdate(false);

      const data = await groupsService.refreshServerHostInfo();
      if (!data) {
        if (groupsService.getServerNeedsUpdateSync()) {
          setNeedsUpdate(true);
        } else {
          setLoadError('Connect your server in Settings first.');
        }
        return;
      }
      applyInfo(data);
    } catch (err) {
      if (classifyServerHostError(err) === 'needs_update') {
        setNeedsUpdate(true);
      } else {
        setLoadError(formatGroupError(err, 'Could not reach your server.'));
      }
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  };

  useEffect(() => {
    loadInfo(false);
  }, []);

  const handleSave = async () => {
    if (saving || !info) return;
    setFormError(null);

    let normalizedAddress: string | null = null;
    const trimmedAddr = address.trim();
    if (trimmedAddr.length > 0) {
      const norm = normalizeHostAddress(trimmedAddr);
      if ('error' in norm) {
        setFormError(norm.error);
        return;
      }
      normalizedAddress = norm.address;
    }

    const parsedLimit = Number(dailyLimit.trim());
    if (!Number.isInteger(parsedLimit) || parsedLimit < 0 || parsedLimit > 500) {
      setFormError('Daily limit must be a whole number from 0 to 500.');
      return;
    }

    setSaving(true);
    try {
      const updated = await apiService.updateHostInfo({
        name: serverName.trim() || undefined,
        address: normalizedAddress,
        daily_limit: parsedLimit,
      });
      applyInfo(updated);
      await outboxBridge.pushServerConfig(apiService.getCurrentServerConfig());
      showToast('Hosting settings saved.', 'success');
    } catch (err) {
      if (classifyServerHostError(err) === 'needs_update') {
        setNeedsUpdate(true);
      } else {
        setFormError(formatGroupError(err, 'Could not save hosting settings.'));
      }
    } finally {
      setSaving(false);
    }
  };

  const hasExternalAddress = Boolean(
    info?.address && !isLocalOrPrivateAddress(info.address),
  );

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
            onRefresh={() => loadInfo(true)}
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
          <Text style={styles.headerTitle}>Server hosting</Text>
        </View>

        {loading && !info ? (
          <View style={styles.center}>
            <ActivityIndicator size="large" color={colors.primary} />
          </View>
        ) : needsUpdate ? (
          <View style={styles.card}>
            <Ionicons name="cloud-upload-outline" size={32} color={colors.warning} style={{ marginBottom: 10 }} />
            <Text style={styles.cardTitle}>Update your server</Text>
            <Text style={styles.cardDescription}>
              Your server is running an older version that can’t host groups yet. Update your server and try again.
            </Text>
          </View>
        ) : loadError ? (
          <View style={styles.card}>
            <Text style={styles.errorText}>{loadError}</Text>
            <TouchableOpacity style={styles.primaryButton} onPress={() => loadInfo(false)}>
              <Text style={styles.primaryButtonText}>Try again</Text>
            </TouchableOpacity>
          </View>
        ) : info ? (
          <>
            {!hasExternalAddress && (
              <View style={styles.warningBanner}>
                <Ionicons name="warning-outline" size={18} color={colors.warning} />
                <Text style={styles.warningText}>
                  {info.address
                    ? 'This address only works on your home network. Friends outside can’t join yet.'
                    : 'No public address set. Friends outside your home network can’t join yet.'}
                </Text>
              </View>
            )}

            <View style={styles.card}>
              <Text style={styles.inputLabel}>Server name</Text>
              <TextInput
                style={styles.input}
                value={serverName}
                onChangeText={setServerName}
                placeholder="My SuperBrain server"
                placeholderTextColor={colors.textMuted}
                maxLength={60}
                editable={!saving}
              />

              <Text style={styles.inputLabel}>Address friends use</Text>
              <TextInput
                style={styles.input}
                value={address}
                onChangeText={t => {
                  setAddress(t);
                  if (formError) setFormError(null);
                }}
                placeholder="https://your-server.example.com"
                placeholderTextColor={colors.textMuted}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                editable={!saving}
              />
              <Text style={styles.hint}>
                Leave blank if your server only keeps a copy on your home network.
              </Text>

              <Text style={styles.inputLabel}>Links per day for others</Text>
              <TextInput
                style={styles.input}
                value={dailyLimit}
                onChangeText={t => {
                  setDailyLimit(t.replace(/\D/g, ''));
                  if (formError) setFormError(null);
                }}
                placeholder="30"
                placeholderTextColor={colors.textMuted}
                keyboardType="number-pad"
                maxLength={3}
                editable={!saving}
              />
              <Text style={styles.hint}>
                How many links your server summarises each day for other group members. Set to 0 to turn off.
              </Text>

              {formError && (
                <View style={styles.errorBox}>
                  <Ionicons name="alert-circle" size={18} color={colors.error} />
                  <Text style={styles.errorText}>{formError}</Text>
                </View>
              )}

              <TouchableOpacity
                style={[styles.primaryButton, saving && styles.buttonDisabled]}
                onPress={handleSave}
                disabled={saving}
                accessibilityRole="button"
              >
                {saving ? (
                  <ActivityIndicator color="#fff" />
                ) : (
                  <Text style={styles.primaryButtonText}>Save settings</Text>
                )}
              </TouchableOpacity>
            </View>

            <View style={styles.section}>
              <Text style={styles.sectionTitle}>
                Hosted groups ({info.groups.length})
              </Text>
              <View style={styles.card}>
                {info.groups.length === 0 ? (
                  <Text style={styles.emptyText}>
                    Your server isn’t hosting any groups yet.
                  </Text>
                ) : (
                  info.groups.map((g, idx) => (
                    <TouchableOpacity
                      key={g.id}
                      style={[
                        styles.groupRow,
                        idx < info.groups.length - 1 && styles.divider,
                      ]}
                      onPress={() => navigation.navigate('GroupDetail', { groupId: g.id })}
                    >
                      <View style={{ flex: 1 }}>
                        <Text style={styles.groupName} numberOfLines={1}>
                          {g.name}
                        </Text>
                        <Text style={styles.groupMeta}>
                          {g.members} {g.members === 1 ? 'member' : 'members'} · {g.hosts}{' '}
                          {g.hosts === 1 ? 'host' : 'hosts'}
                          {g.synced_at ? ` · Updated ${formatRelativeTime(g.synced_at)}` : ''}
                        </Text>
                      </View>
                      <Ionicons name="chevron-forward" size={18} color={colors.textMuted} />
                    </TouchableOpacity>
                  ))
                )}
              </View>
            </View>
          </>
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
    fontSize: 26,
    fontWeight: '700',
    color: colors.text,
  },
  center: {
    paddingTop: 64,
    alignItems: 'center',
  },
  warningBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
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
    borderRadius: 16,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 18,
  },
  cardTitle: {
    fontSize: 18,
    fontWeight: '700',
    color: colors.text,
    marginBottom: 6,
  },
  cardDescription: {
    fontSize: 14,
    color: colors.textSecondary,
    lineHeight: 20,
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
    fontSize: 15,
    color: colors.text,
    marginBottom: 6,
  },
  hint: {
    fontSize: 12,
    color: colors.textMuted,
    lineHeight: 17,
    marginBottom: 16,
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
    marginBottom: 4,
  },
  primaryButton: {
    backgroundColor: colors.primary,
    paddingVertical: 14,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 48,
    marginTop: 4,
  },
  primaryButtonText: {
    color: '#fff',
    fontSize: 16,
    fontWeight: '600',
  },
  buttonDisabled: {
    opacity: 0.6,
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
  emptyText: {
    color: colors.textMuted,
    fontSize: 14,
    textAlign: 'center',
    paddingVertical: 12,
  },
  groupRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 12,
    gap: 10,
  },
  divider: {
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  groupName: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.text,
  },
  groupMeta: {
    fontSize: 12,
    color: colors.textMuted,
    marginTop: 2,
  },
});

export default ServerHostingScreen;
