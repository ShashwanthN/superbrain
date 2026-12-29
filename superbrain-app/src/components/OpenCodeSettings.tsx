import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TextInput,
  TouchableOpacity,
  ActivityIndicator,
  FlatList,
  Modal,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { colors } from '../theme/colors';
import apiService from '../services/api';
import { OpenCodeModel, OpenCodePlan, OpenCodeSettings as Settings } from '../types';

type Slot = 'text' | 'vision';

interface Props {
  onMessage: (message: string, type: 'success' | 'error') => void;
}

const PLANS: { id: OpenCodePlan; label: string; note: string }[] = [
  { id: 'zen', label: 'Zen', note: 'Pay as you go, from your OpenCode credits.' },
  {
    id: 'go',
    label: 'Go',
    note: 'Monthly subscription. OpenCode intends Go for coding agents and monitors traffic, so other use may be limited.',
  },
];

const SLOTS: { id: Slot; label: string; icon: 'document-text-outline' | 'image-outline' }[] = [
  { id: 'text', label: 'Summaries and tags', icon: 'document-text-outline' },
  { id: 'vision', label: 'Images and video frames', icon: 'image-outline' },
];

type Choice = { model: string | null; effort: string | null };

const EFFORT_LABELS: Record<string, string> = {
  none: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
};

const choiceOf = (settings: Settings, slot: Slot): Choice =>
  slot === 'text'
    ? { model: settings.text_model, effort: settings.text_effort ?? null }
    : { model: settings.vision_model, effort: settings.vision_effort ?? null };

const errorText = (error: any, fallback: string): string => {
  const detail = error?.response?.data?.detail;
  return typeof detail === 'string' ? detail : fallback;
};

const formatPrice = (model: OpenCodeModel): string => {
  if (model.input_price == null || model.output_price == null) return 'Price not listed';
  if (model.input_price === 0 && model.output_price === 0) return 'Free';
  return `$${model.input_price} in · $${model.output_price} out per 1M tokens`;
};

/** Plan, model list refresh and model choice for the OpenCode provider. */
const OpenCodeSettings: React.FC<Props> = ({ onMessage }) => {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [pickerSlot, setPickerSlot] = useState<Slot | null>(null);
  const [search, setSearch] = useState('');

  const load = useCallback(async (plan?: OpenCodePlan, refresh = false) => {
    setBusy(true);
    try {
      const next = await apiService.getOpenCodeSettings(plan, refresh);
      setSettings(next);
      setLoadError(null);
      if (refresh) onMessage(`${next.models.length} models available`, 'success');
    } catch (error) {
      const message = errorText(error, 'Could not load OpenCode models');
      if (refresh || plan) onMessage(message, 'error');
      else setLoadError(message);
    } finally {
      setBusy(false);
    }
    // onMessage only shows a toast, so a new function identity must not trigger a reload.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const save = async (plan: OpenCodePlan, text: Choice, vision: Choice) => {
    setBusy(true);
    try {
      await apiService.setOpenCodeSettings(plan, text.model, vision.model, text.effort, vision.effort);
      setSettings(await apiService.getOpenCodeSettings(plan));
      onMessage('OpenCode settings saved', 'success');
    } catch (error) {
      onMessage(errorText(error, 'Could not save OpenCode settings'), 'error');
    } finally {
      setBusy(false);
    }
  };

  const choosePlan = async (plan: OpenCodePlan) => {
    if (!settings || plan === settings.plan) return;
    setBusy(true);
    try {
      const next = await apiService.getOpenCodeSettings(plan);
      await save(plan, choiceOf(next, 'text'), choiceOf(next, 'vision'));
    } catch (error) {
      onMessage(errorText(error, 'Could not switch plan'), 'error');
      setBusy(false);
    }
  };

  const chooseModel = (modelId: string | null) => {
    if (!settings || !pickerSlot) return;
    const slot = pickerSlot;
    closePicker();
    if (modelId === choiceOf(settings, slot).model) return;
    // Models have different levels, so a new one starts on automatic
    saveSlot(slot, { model: modelId, effort: null });
  };

  const saveSlot = (slot: Slot, choice: Choice) => {
    if (!settings) return;
    save(
      settings.plan,
      slot === 'text' ? choice : choiceOf(settings, 'text'),
      slot === 'vision' ? choice : choiceOf(settings, 'vision')
    );
  };

  const closePicker = () => {
    setPickerSlot(null);
    setSearch('');
  };

  const pickerModels = useMemo(() => {
    if (!settings || !pickerSlot) return [];
    const query = search.trim().toLowerCase();
    return settings.models.filter(
      m =>
        (pickerSlot === 'text' || m.vision) &&
        (!query || m.name.toLowerCase().includes(query) || m.id.toLowerCase().includes(query))
    );
  }, [settings, pickerSlot, search]);

  if (!settings) {
    return (
      <View style={styles.card}>
        {busy ? (
          <ActivityIndicator color={colors.primary} />
        ) : (
          <>
            <Text style={styles.errorText}>{loadError}</Text>
            <TouchableOpacity style={styles.retryButton} onPress={() => load()}>
              <Text style={styles.linkText}>Try again</Text>
            </TouchableOpacity>
          </>
        )}
      </View>
    );
  }

  const selectedFor = (slot: Slot) => choiceOf(settings, slot).model;
  const errorFor = (slot: Slot) => (slot === 'text' ? settings.text_error : settings.vision_error);
  const currentPick = pickerSlot ? selectedFor(pickerSlot) : null;

  return (
    <View style={styles.card}>
      <View style={styles.planRow}>
        {PLANS.map(plan => {
          const active = plan.id === settings.plan;
          return (
            <TouchableOpacity
              key={plan.id}
              style={[styles.planButton, active && styles.planButtonActive]}
              onPress={() => choosePlan(plan.id)}
              disabled={busy}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
            >
              <Text style={[styles.planText, active && styles.planTextActive]}>{plan.label}</Text>
            </TouchableOpacity>
          );
        })}
      </View>
      <Text style={styles.note}>{PLANS.find(p => p.id === settings.plan)?.note}</Text>

      {SLOTS.map(slot => {
        const modelId = selectedFor(slot.id);
        const model = settings.models.find(m => m.id === modelId);
        const error = errorFor(slot.id);
        const effort = choiceOf(settings, slot.id).effort;
        const levels = model?.effort ?? [];
        return (
          <View key={slot.id} style={styles.slot}>
            <TouchableOpacity
              style={styles.slotRow}
              onPress={() => setPickerSlot(slot.id)}
              disabled={busy}
              accessibilityRole="button"
            >
              <Ionicons name={slot.icon} size={20} color={colors.textMuted} />
              <View style={styles.slotInfo}>
                <Text style={styles.slotLabel}>{slot.label}</Text>
                <Text style={styles.slotValue}>
                  {modelId ? model?.name || modelId : 'Off (other providers are used)'}
                </Text>
                {modelId && !model && <Text style={styles.errorText}>No longer available. Choose another.</Text>}
                {modelId && error && (
                  <Text style={styles.errorText} numberOfLines={3}>
                    Last attempt failed: {error}
                  </Text>
                )}
              </View>
              <Ionicons name="chevron-forward" size={18} color={colors.textMuted} />
            </TouchableOpacity>
            {levels.length > 0 && (
              <View style={styles.effort}>
                <Text style={styles.slotLabel}>Thinking level</Text>
                <View style={styles.effortRow}>
                  {[null, ...levels].map(level => {
                    const active = level === effort;
                    const label = level === null ? 'Auto' : EFFORT_LABELS[level] ?? level;
                    return (
                      <TouchableOpacity
                        key={level ?? 'auto'}
                        style={[styles.effortChip, active && styles.planButtonActive]}
                        onPress={() => !active && saveSlot(slot.id, { model: modelId, effort: level })}
                        disabled={busy}
                        accessibilityRole="button"
                        accessibilityLabel={`${slot.label}, thinking level ${label}`}
                        accessibilityState={{ selected: active }}
                      >
                        <Text style={[styles.effortText, active && styles.planTextActive]}>{label}</Text>
                      </TouchableOpacity>
                    );
                  })}
                </View>
              </View>
            )}
          </View>
        );
      })}

      <Text style={styles.note}>
        Auto thinks as little as the model allows. Higher levels are slower and use more of your OpenCode plan or credits.
      </Text>

      <View style={styles.footer}>
        <Text style={styles.footerText}>
          {settings.models.length} models · updated {new Date(settings.fetched_at * 1000).toLocaleString()}
        </Text>
        <TouchableOpacity
          style={styles.refreshButton}
          onPress={() => load(settings.plan, true)}
          disabled={busy}
          accessibilityRole="button"
          accessibilityLabel="Refresh models"
        >
          {busy ? (
            <ActivityIndicator size="small" color={colors.primaryLight} />
          ) : (
            <Ionicons name="refresh" size={16} color={colors.primaryLight} />
          )}
          <Text style={styles.linkText}>Refresh</Text>
        </TouchableOpacity>
      </View>

      <Modal visible={!!pickerSlot} animationType="slide" transparent onRequestClose={closePicker}>
        <View style={styles.modalOverlay}>
          <View style={styles.modalContent}>
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle}>{SLOTS.find(s => s.id === pickerSlot)?.label}</Text>
              <TouchableOpacity onPress={closePicker} accessibilityRole="button" accessibilityLabel="Close">
                <Ionicons name="close" size={24} color={colors.text} />
              </TouchableOpacity>
            </View>
            <TextInput
              style={styles.search}
              value={search}
              onChangeText={setSearch}
              placeholder="Search models"
              placeholderTextColor={colors.textMuted}
              autoCapitalize="none"
              autoCorrect={false}
            />
            <FlatList
              data={pickerModels}
              keyExtractor={m => m.id}
              keyboardShouldPersistTaps="handled"
              ListHeaderComponent={
                <TouchableOpacity style={styles.modelRow} onPress={() => chooseModel(null)}>
                  <View style={styles.slotInfo}>
                    <Text style={styles.modelName}>Off</Text>
                    <Text style={styles.modelMeta}>Use the other providers for this</Text>
                  </View>
                  {!currentPick && <Ionicons name="checkmark" size={20} color={colors.primaryLight} />}
                </TouchableOpacity>
              }
              ListEmptyComponent={<Text style={styles.empty}>No models match your search.</Text>}
              renderItem={({ item }) => (
                <TouchableOpacity style={styles.modelRow} onPress={() => chooseModel(item.id)}>
                  <View style={styles.slotInfo}>
                    <Text style={styles.modelName}>{item.name}</Text>
                    <Text style={styles.modelMeta}>{formatPrice(item)}</Text>
                    {item.trains_on_data && (
                      <Text style={styles.warningText}>Your content may be used for training</Text>
                    )}
                  </View>
                  {item.id === currentPick && (
                    <Ionicons name="checkmark" size={20} color={colors.primaryLight} />
                  )}
                </TouchableOpacity>
              )}
            />
          </View>
        </View>
      </Modal>
    </View>
  );
};

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.backgroundCard,
    borderRadius: 12,
    padding: 16,
    borderWidth: 1,
    borderColor: colors.border,
  },
  planRow: {
    flexDirection: 'row',
    gap: 8,
  },
  planButton: {
    flex: 1,
    paddingVertical: 10,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
  },
  planButtonActive: {
    backgroundColor: colors.primary,
    borderColor: colors.primary,
  },
  planText: {
    fontSize: 14,
    fontWeight: '600',
    color: colors.textSecondary,
  },
  planTextActive: {
    color: colors.textOnPrimary,
  },
  note: {
    fontSize: 12,
    lineHeight: 18,
    color: colors.textMuted,
    marginTop: 8,
    marginBottom: 4,
  },
  slotRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 14,
  },
  slot: {
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  effort: {
    paddingLeft: 32,
    paddingBottom: 14,
  },
  effortRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 4,
  },
  effortChip: {
    minHeight: 36,
    justifyContent: 'center',
    paddingHorizontal: 12,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: colors.border,
  },
  effortText: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.textSecondary,
  },
  slotInfo: {
    flex: 1,
  },
  slotLabel: {
    fontSize: 12,
    color: colors.textMuted,
    marginBottom: 2,
  },
  slotValue: {
    fontSize: 15,
    fontWeight: '500',
    color: colors.text,
  },
  footer: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    marginTop: 12,
  },
  footerText: {
    flex: 1,
    fontSize: 12,
    color: colors.textMuted,
  },
  refreshButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 6,
  },
  retryButton: {
    marginTop: 12,
  },
  linkText: {
    fontSize: 14,
    fontWeight: '600',
    color: colors.primaryLight,
  },
  errorText: {
    fontSize: 12,
    lineHeight: 17,
    color: colors.error,
    marginTop: 4,
  },
  warningText: {
    fontSize: 12,
    color: colors.warning,
    marginTop: 2,
  },
  modalOverlay: {
    flex: 1,
    backgroundColor: colors.overlay,
    justifyContent: 'flex-end',
  },
  modalContent: {
    height: '80%',
    backgroundColor: colors.background,
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    paddingHorizontal: 20,
    paddingTop: 20,
  },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 16,
  },
  modalTitle: {
    fontSize: 18,
    fontWeight: '700',
    color: colors.text,
  },
  search: {
    backgroundColor: colors.backgroundCard,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
    fontSize: 15,
    color: colors.text,
    marginBottom: 8,
  },
  modelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  modelName: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.text,
  },
  modelMeta: {
    fontSize: 12,
    color: colors.textMuted,
    marginTop: 2,
  },
  empty: {
    fontSize: 14,
    color: colors.textMuted,
    textAlign: 'center',
    paddingVertical: 24,
  },
});

export default OpenCodeSettings;
