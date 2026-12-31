/* Stock arrived (stock by variant). What came in, how many, and optionally
 * what was paid and the selling price. Owner, manager and counter.
 *
 * Repeat line (same item as last time): Stock arrived → Add what came in →
 * tap it under "Used lately" → type how many (keyboard opens by itself) →
 * Save = 4 taps plus the number. */
import React, { useEffect, useRef, useState } from 'react';
import { View, Text, StyleSheet, ScrollView, TextInput, TouchableOpacity } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useAuth } from '../context/AuthContext';
import api from '../services/api';
import Button from '../components/Button';
import StockPicker from '../components/stock/StockPicker';
import useSubmitGuard from '../hooks/useSubmitGuard';
import { showConfirm } from '../utils/alert';
import { fmtQty, piecesFrom, perPiece, variantName } from '../utils/stockRules';
import { Colors, FontSize, Spacing, BorderRadius, Shadows } from '../constants/theme';

let nextKey = 1;

export default function StockArrivedScreen({ navigation, route }) {
  const { activeLocation } = useAuth();
  const locationId = route?.params?.locationId || activeLocation?.id;
  const [lines, setLines] = useState([]);
  const [picking, setPicking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const [showMore, setShowMore] = useState({});
  const guard = useSubmitGuard();
  const leavingRef = useRef(false);
  const askingRef = useRef(false); // a tab tap sends two actions; ask once
  const linesRef = useRef(lines);
  linesRef.current = lines;

  // Leaving with lines not saved asks first
  useEffect(() => navigation.addListener('beforeRemove', (e) => {
    if (leavingRef.current) return; // already said Leave: the re-sent action must not ask again
    if (!linesRef.current.length) return;
    e.preventDefault();
    if (askingRef.current) return;
    askingRef.current = true;
    showConfirm('Leave without saving?', 'What you typed here will be lost.', () => { askingRef.current = false; leavingRef.current = true; navigation.dispatch(e.data.action); }, { confirmLabel: 'Leave', cancelLabel: 'Stay', destructive: true, onCancel: () => { askingRef.current = false; } });
  }), [navigation]);

  const addLine = ({ item, variant }) => {
    setPicking(false);
    setDone('');
    setLines((ls) => [...ls, {
      key: nextKey++, item, variant, packs: '',
      packSize: String(variant.pack_size || 1), pricePack: '', sell: '',
    }]);
  };
  const setField = (key, field) => (val) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, [field]: val, problem: '' } : l)));
  const removeLine = (key) => setLines((ls) => ls.filter((l) => l.key !== key));

  const save = guard(async () => {
    setError('');
    let bad = false;
    const checked = lines.map((l) => {
      const pieces = piecesFrom(l.packs, l.packSize);
      if (pieces == null) { bad = true; return { ...l, problem: 'Type how many came in.' }; }
      return l;
    });
    if (bad) { setLines(checked); setError('Fix the lines marked in red, then tap Save.'); return; }
    setSaving(true);
    try {
      const res = await api.recordStockArrival({
        location_id: locationId,
        lines: lines.map((l) => ({
          variant_id: l.variant.id, packs: Number(l.packs), pack_size: Number(l.packSize) || 1,
          price_per_pack: l.pricePack === '' ? null : Number(l.pricePack),
          selling_price: l.sell === '' ? null : Number(l.sell),
        })),
      });
      const saved = res?.data?.lines || [];
      setDone(saved.length === 1 ? `Saved. ${variantName(lines[0].item, lines[0].variant)} now ${fmtQty(saved[0].qty)}.` : `Saved ${saved.length} lines.`);
      setLines([]);
      setShowMore({});
    } catch (e) {
      setError(e?.message ? `${e.message}` : "Couldn't save. Check the internet and tap Save again.");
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

        {lines.map((l, i) => {
          const pieces = piecesFrom(l.packs, l.packSize);
          const size = Number(l.packSize) || 1;
          const each = perPiece(l.pricePack, l.packSize);
          const more = showMore[l.key] || size > 1;
          return (
            <View key={l.key} style={styles.line}>
              <View style={styles.lineHead}>
                <Text style={styles.lineName}>{variantName(l.item, l.variant)}</Text>
                <TouchableOpacity onPress={() => removeLine(l.key)} style={styles.remove} accessibilityRole="button" accessibilityLabel={`Remove ${variantName(l.item, l.variant)}`}>
                  <Ionicons name="close-circle-outline" size={26} color={Colors.textSecondary} />
                </TouchableOpacity>
              </View>
              <Text style={styles.label}>{size > 1 ? `How many ${l.variant.pack_label || 'packs'} came in` : 'How many came in'}</Text>
              <TextInput
                style={[styles.bigInput, l.problem && styles.inputBad]}
                value={l.packs}
                onChangeText={setField(l.key, 'packs')}
                keyboardType="decimal-pad"
                autoFocus={i === lines.length - 1}
                placeholder="0"
                placeholderTextColor={Colors.textLight}
                accessibilityLabel={`How many ${variantName(l.item, l.variant)} came in`}
              />
              {l.problem ? <Text style={styles.problem}>{l.problem}</Text> : null}

              {more ? (
                <>
                  <Text style={styles.label}>Pieces in each {l.variant.pack_label || 'pack'}</Text>
                  <TextInput style={styles.input} value={l.packSize} onChangeText={setField(l.key, 'packSize')} keyboardType="decimal-pad" accessibilityLabel="Pieces in each pack" />
                </>
              ) : null}
              {pieces != null && size !== 1 ? <Text style={styles.hint}>= {fmtQty(pieces)} pieces</Text> : null}

              <Text style={styles.label}>Price paid {size > 1 ? `for each ${l.variant.pack_label || 'pack'}` : 'for each'} (if you know it)</Text>
              <TextInput style={styles.input} value={l.pricePack} onChangeText={setField(l.key, 'pricePack')} keyboardType="decimal-pad" placeholder="₹" placeholderTextColor={Colors.textLight} accessibilityLabel="Price paid" />
              {each != null && size !== 1 ? <Text style={styles.hint}>= ₹{each} a piece</Text> : null}

              <Text style={styles.label}>Selling price (leave empty to keep {l.variant.selling_price != null ? `₹${l.variant.selling_price}` : 'it as it is'})</Text>
              <TextInput style={styles.input} value={l.sell} onChangeText={setField(l.key, 'sell')} keyboardType="decimal-pad" placeholder="₹" placeholderTextColor={Colors.textLight} accessibilityLabel="Selling price" />

              {!more ? (
                <TouchableOpacity onPress={() => setShowMore((m) => ({ ...m, [l.key]: true }))} style={styles.moreLink} accessibilityRole="button">
                  <Text style={styles.moreLinkText}>Came in bunches or boxes?</Text>
                </TouchableOpacity>
              ) : null}
            </View>
          );
        })}

        <TouchableOpacity style={styles.add} onPress={() => setPicking(true)} accessibilityRole="button">
          <Ionicons name="add-circle" size={26} color={Colors.primary} />
          <Text style={styles.addText}>{lines.length ? 'Add another' : 'Add what came in'}</Text>
        </TouchableOpacity>
        <Text style={styles.note}>Not in the list? Go back and tap "New item" first.</Text>
      </ScrollView>

      {lines.length > 0 && (
        <View style={styles.footer}><View style={styles.footerInner}>
          {error ? <Text style={styles.problem}>{error}</Text> : null}
          <Button title={lines.length === 1 ? 'Save' : `Save ${lines.length} lines`} onPress={save} loading={saving} size="lg" />
        </View>
        </View>
      )}

      <StockPicker visible={picking} locationId={locationId} title="What came in?" onPick={addLine} onClose={() => setPicking(false)} />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background },
  content: { padding: Spacing.md, paddingBottom: Spacing.xxl * 3, maxWidth: 800, width: '100%', alignSelf: 'center' },
  done: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, padding: Spacing.md, borderRadius: BorderRadius.md, backgroundColor: Colors.successLight, marginBottom: Spacing.md },
  doneText: { flex: 1, fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  line: { backgroundColor: Colors.surface, borderRadius: BorderRadius.lg, padding: Spacing.md, marginBottom: Spacing.md, ...Shadows.sm },
  lineHead: { flexDirection: 'row', alignItems: 'center' },
  lineName: { flex: 1, fontSize: FontSize.lg, fontWeight: '700', color: Colors.text },
  remove: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
  label: { fontSize: FontSize.md, fontWeight: '600', color: Colors.textSecondary, marginTop: Spacing.md, marginBottom: Spacing.xs },
  bigInput: { minHeight: 56, fontSize: FontSize.xl, fontWeight: '700', color: Colors.text, borderWidth: 1, borderColor: Colors.border, borderRadius: BorderRadius.md, paddingHorizontal: Spacing.md, backgroundColor: Colors.surface },
  input: { minHeight: 48, fontSize: FontSize.md, color: Colors.text, borderWidth: 1, borderColor: Colors.border, borderRadius: BorderRadius.md, paddingHorizontal: Spacing.md, backgroundColor: Colors.surface },
  inputBad: { borderColor: Colors.error, borderWidth: 2 },
  problem: { color: Colors.error, fontSize: FontSize.md, marginTop: Spacing.xs },
  hint: { fontSize: FontSize.md, color: Colors.textSecondary, marginTop: Spacing.xs },
  moreLink: { minHeight: 44, justifyContent: 'center', marginTop: Spacing.sm },
  moreLinkText: { fontSize: FontSize.md, color: Colors.primary, fontWeight: '600' },
  add: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: Spacing.sm, minHeight: 60, borderRadius: BorderRadius.lg, borderWidth: 2, borderStyle: 'dashed', borderColor: Colors.primaryLight, backgroundColor: Colors.primaryGlow },
  addText: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.primary },
  note: { fontSize: FontSize.md, color: Colors.textSecondary, textAlign: 'center', marginTop: Spacing.sm },
  footer: { padding: Spacing.md, borderTopWidth: 1, borderTopColor: Colors.border, backgroundColor: Colors.surface },
  footerInner: { width: '100%', maxWidth: 800, alignSelf: 'center' },
});
