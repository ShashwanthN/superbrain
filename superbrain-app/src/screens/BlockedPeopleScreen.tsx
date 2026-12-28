import React, { useState, useEffect } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
  StatusBar,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { NativeStackScreenProps } from '@react-navigation/native-stack';
import { RootStackParamList } from '../../App';
import { colors } from '../theme/colors';
import localDb from '../services/localDb';
import groupPrefsService from '../services/groupPrefs';
import { BlockedPerson } from '../services/groupTypes';
import { formatRelativeTime } from '../services/groupFormat';
import GroupAvatar from '../components/GroupAvatar';
import CustomToast from '../components/CustomToast';

type Props = NativeStackScreenProps<RootStackParamList, 'BlockedPeople'>;

const BlockedPeopleScreen = ({ navigation }: Props) => {
  const [people, setPeople] = useState<BlockedPerson[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [toast, setToast] = useState({
    visible: false,
    message: '',
    type: 'info' as 'success' | 'error' | 'warning' | 'info',
  });

  const load = async () => {
    try {
      setLoading(true);
      const list = await localDb.getBlockedPeople();
      setPeople(list);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const handleUnblock = async (person: BlockedPerson) => {
    setBusyId(person.id);
    try {
      await localDb.unblockPerson(person.id);
      await groupPrefsService.syncNativePreferences();
      setPeople(prev => prev.filter(p => p.id !== person.id));
      setToast({
        visible: true,
        message: `Unblocked ${person.name}.`,
        type: 'success',
      });
    } finally {
      setBusyId(null);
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
        <Text style={styles.headerTitle}>Blocked people</Text>
      </View>

      <ScrollView contentContainerStyle={styles.content}>
        {loading ? (
          <View style={styles.center}>
            <ActivityIndicator size="large" color={colors.primary} />
          </View>
        ) : people.length === 0 ? (
          <View style={styles.emptyCard}>
            <Ionicons name="ban-outline" size={34} color={colors.textMuted} />
            <Text style={styles.emptyTitle}>Nobody blocked</Text>
            <Text style={styles.emptyText}>
              Requests from people you block are hidden on this phone.
            </Text>
          </View>
        ) : (
          <View style={styles.card}>
            {people.map((person, idx) => (
              <View
                key={person.id}
                style={[styles.row, idx < people.length - 1 && styles.divider]}
              >
                <GroupAvatar name={person.name} size={42} />
                <View style={styles.info}>
                  <Text style={styles.name} numberOfLines={1}>
                    {person.name}
                  </Text>
                  <Text style={styles.meta}>
                    Blocked {formatRelativeTime(person.blocked_at)}
                  </Text>
                </View>
                <TouchableOpacity
                  style={styles.unblockButton}
                  onPress={() => handleUnblock(person)}
                  disabled={busyId === person.id}
                  accessibilityRole="button"
                  accessibilityLabel={`Unblock ${person.name}`}
                >
                  {busyId === person.id ? (
                    <ActivityIndicator size="small" color={colors.primaryLight} />
                  ) : (
                    <Text style={styles.unblockText}>Unblock</Text>
                  )}
                </TouchableOpacity>
              </View>
            ))}
          </View>
        )}
      </ScrollView>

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
  content: {
    paddingHorizontal: 20,
    paddingBottom: 48,
  },
  center: {
    paddingTop: 64,
    alignItems: 'center',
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
    borderRadius: 16,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: 14,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 12,
  },
  divider: {
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  info: {
    flex: 1,
  },
  name: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.text,
  },
  meta: {
    fontSize: 12,
    color: colors.textMuted,
    marginTop: 2,
  },
  unblockButton: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 8,
    backgroundColor: `${colors.primary}20`,
    borderWidth: 1,
    borderColor: `${colors.primary}45`,
  },
  unblockText: {
    color: colors.primaryLight,
    fontSize: 13,
    fontWeight: '600',
  },
});

export default BlockedPeopleScreen;
