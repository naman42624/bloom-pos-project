/* Threw away (stock by variant). Wilted flowers, a broken vase: kept apart
 * from sales so the owner sees waste. Owner, manager, counter and florist.
 * The picker opens straight away: Threw away → tap the item → type how many
 * → Save = 3 taps plus the number. */
import React, { useEffect, useRef, useState } from 'react';
import { View, Text, StyleSheet, ScrollView, TextInput, TouchableOpacity } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useAuth } from '../context/AuthContext';
import api from '../services/api';
import Button from '../components/Button';
import StockPicker from '../components/stock/StockPicker';
import useSubmitGuard from '../hooks/useSubmitGuard';
import { showConfirm } from '../utils/alert';
import { fmtQty, variantName } from '../utils/stockRules';
import { Colors, FontSize, Spacing, BorderRadius, Shadows } from '../constants/theme';

const REASONS = ['Wilted', 'Broken', 'Damaged in delivery'];

export default function StockThrownAwayScreen({ navigation, route }) {
  const { activeLocation } = useAuth();
  const locationId = route?.params?.locationId || activeLocation?.id;
  const [picked, setPicked] = useState(null);
  const [picking, setPicking] = useState(true);
  const [qty, setQty] = useState('');
  const [reason, setReason] = useState('');
  const [problem, setProblem] = useState('');
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState('');
  const guard = useSubmitGuard();
  const leavingRef = useRef(false);
  const askingRef = useRef(false); // a tab tap sends two actions; ask once
  const dirty = useRef(false);
  dirty.current = !!(picked && qty);

  useEffect(() => navigation.addListener('beforeRemove', (e) => {
    if (leavingRef.current) return; // already said Leave: the re-sent action must not ask again
    if (!dirty.current) return;
    e.preventDefault();
    if (askingRef.current) return;
    askingRef.current = true;
    showConfirm('Leave without saving?', 'What you typed here will be lost.', () => { askingRef.current = false; leavingRef.current = true; navigation.dispatch(e.data.action); }, { confirmLabel: 'Leave', cancelLabel: 'Stay', destructive: true, onCancel: () => { askingRef.current = false; } });
  }), [navigation]);

  const onPick = (p) => { setPicked(p); setPicking(false); setDone(''); setProblem(''); };
  // Closing the first, automatic picker with nothing picked leaves the screen
  const closePicker = () => { setPicking(false); if (!picked && !done) navigation.goBack(); };

  const save = guard(async () => {
    const n = Number(String(qty).trim());
    if (!qty || !Number.isFinite(n) || n <= 0) { setProblem('Type how many were thrown away.'); return; }
    setSaving(true); setProblem('');
    try {
      const res = await api.recordThrownAway({ location_id: locationId, variant_id: picked.variant.id, quantity: n, reason: reason || null });
      setDone(`Saved: ${fmtQty(n)} ${variantName(picked.item, picked.variant)} thrown away. ${fmtQty(res?.data?.qty)} left.`);
      setPicked(null); setQty(''); setReason('');
    } catch (e) {
      setProblem(e?.message || "Couldn't save. Check the internet and tap Save again.");
    } finally { setSaving(false); }
  });

  return (
    <View style={styles.container}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        {done ? (
          <View style={styles.done} accessibilityLiveRegion="polite">
            <Ionicons name="checkmark-circle" size={24} color={Colors.success} />
            <Text style={styles.doneText}>{done}</Text>
          </View>
        ) : null}

        {picked ? (
          <View style={styles.card}>
            <Text style={styles.label}>What</Text>
            <TouchableOpacity style={styles.pickedRow} onPress={() => setPicking(true)} accessibilityRole="button" accessibilityLabel={`${variantName(picked.item, picked.variant)}. Tap to pick something else`}>
              <Text style={styles.pickedName}>{variantName(picked.item, picked.variant)}</Text>
              <Text style={styles.change}>Change</Text>
            </TouchableOpacity>
            <Text style={styles.hint}>{fmtQty(picked.variant.qty)} in stock now</Text>

            <Text style={styles.label}>How many were thrown away</Text>
            <TextInput
              style={[styles.bigInput, problem && styles.inputBad]}
              value={qty}
              onChangeText={(t) => { setQty(t); setProblem(''); }}
              keyboardType="decimal-pad"
              autoFocus
              placeholder="0"
              placeholderTextColor={Colors.textLight}
              accessibilityLabel="How many were thrown away"
            />
            {problem ? <Text style={styles.problem}>{problem}</Text> : null}

            <Text style={styles.label}>Why (you can skip this)</Text>
            <View style={styles.chips}>
              {REASONS.map((r) => (
                <TouchableOpacity key={r} style={[styles.chip, reason === r && styles.chipActive]} onPress={() => setReason(reason === r ? '' : r)} accessibilityRole="button" accessibilityState={{ selected: reason === r }}>
                  <Text style={[styles.chipText, reason === r && styles.chipTextActive]}>{r}</Text>
                </TouchableOpacity>
              ))}
            </View>
          </View>
        ) : (
          <TouchableOpacity style={styles.add} onPress={() => setPicking(true)} accessibilityRole="button">
            <Ionicons name="add-circle" size={26} color={Colors.primary} />
            <Text style={styles.addText}>{done ? 'Throw away something else' : 'Pick what was thrown away'}</Text>
          </TouchableOpacity>
        )}
      </ScrollView>

      {picked && (
        <View style={styles.footer}><View style={styles.footerInner}>
          <Button title="Save" onPress={save} loading={saving} size="lg" />
        </View>
        </View>
      )}
      <StockPicker visible={picking} locationId={locationId} title="What was thrown away?" onPick={onPick} onClose={closePicker} />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background },
  content: { padding: Spacing.md, paddingBottom: Spacing.xxl * 2, maxWidth: 800, width: '100%', alignSelf: 'center' },
  card: { backgroundColor: Colors.surface, borderRadius: BorderRadius.lg, padding: Spacing.md, ...Shadows.sm },
  label: { fontSize: FontSize.md, fontWeight: '600', color: Colors.textSecondary, marginTop: Spacing.md, marginBottom: Spacing.xs },
  pickedRow: { flexDirection: 'row', alignItems: 'center', minHeight: 52, gap: Spacing.sm },
  pickedName: { flex: 1, fontSize: FontSize.lg, fontWeight: '700', color: Colors.text },
  change: { fontSize: FontSize.md, fontWeight: '700', color: Colors.primary },
  hint: { fontSize: FontSize.md, color: Colors.textSecondary },
  bigInput: { minHeight: 56, fontSize: FontSize.xl, fontWeight: '700', color: Colors.text, borderWidth: 1, borderColor: Colors.border, borderRadius: BorderRadius.md, paddingHorizontal: Spacing.md, backgroundColor: Colors.surface },
  inputBad: { borderColor: Colors.error, borderWidth: 2 },
  problem: { color: Colors.error, fontSize: FontSize.md, marginTop: Spacing.xs },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.sm },
  chip: { minHeight: 44, justifyContent: 'center', paddingHorizontal: Spacing.md, borderRadius: BorderRadius.full, borderWidth: 1, borderColor: Colors.border, backgroundColor: Colors.surface },
  chipActive: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  chipText: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  chipTextActive: { color: Colors.white },
  add: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: Spacing.sm, minHeight: 60, borderRadius: BorderRadius.lg, borderWidth: 2, borderStyle: 'dashed', borderColor: Colors.primaryLight, backgroundColor: Colors.primaryGlow },
  addText: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.primary },
  done: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, padding: Spacing.md, borderRadius: BorderRadius.md, backgroundColor: Colors.successLight, marginBottom: Spacing.md },
  doneText: { flex: 1, fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  footer: { padding: Spacing.md, borderTopWidth: 1, borderTopColor: Colors.border, backgroundColor: Colors.surface },
  footerInner: { width: '100%', maxWidth: 800, alignSelf: 'center' },
});
