/* Count (stock by variant). Type what is on the shelf for any kinds; blank
 * boxes are left alone. Owner, manager and counter. A big difference tells
 * the owner (server side). Count 3 teddies: Count → type in the Teddy box →
 * Save = 2 taps plus the number. */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { View, Text, StyleSheet, FlatList, TextInput, ActivityIndicator, TouchableOpacity } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useAuth } from '../context/AuthContext';
import api from '../services/api';
import Button from '../components/Button';
import useSubmitGuard from '../hooks/useSubmitGuard';
import { showConfirm } from '../utils/alert';
import { fmtQty, variantName, countLines, countProblem, diffWords } from '../utils/stockRules';
import { Colors, FontSize, Spacing, BorderRadius } from '../constants/theme';

export default function StockCountScreen({ navigation, route }) {
  const { activeLocation } = useAuth();
  const locationId = route?.params?.locationId || activeLocation?.id;
  const [items, setItems] = useState([]);
  const [typed, setTyped] = useState({});
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);
  const guard = useSubmitGuard();
  const leavingRef = useRef(false);
  const askingRef = useRef(false); // a tab tap sends two actions; ask once
  const typedRef = useRef(typed);
  typedRef.current = typed;

  const load = useCallback(async () => {
    setLoading(true); setLoadError('');
    try {
      const res = await api.getStockItems({ location_id: locationId });
      setItems(res?.data || []);
    } catch {
      setLoadError("Couldn't load the stock list. Check the internet and tap Try again.");
    } finally { setLoading(false); }
  }, [locationId]);
  useEffect(() => { load(); }, [load]);

  useEffect(() => navigation.addListener('beforeRemove', (e) => {
    if (leavingRef.current) return; // already said Leave: the re-sent action must not ask again
    if (!countLines(typedRef.current).length) return;
    e.preventDefault();
    if (askingRef.current) return;
    askingRef.current = true;
    showConfirm('Leave without saving?', 'The numbers you typed will be lost.', () => { askingRef.current = false; leavingRef.current = true; navigation.dispatch(e.data.action); }, { confirmLabel: 'Leave', cancelLabel: 'Stay', destructive: true, onCancel: () => { askingRef.current = false; } });
  }), [navigation]);

  // One row per kind; Standard shows only when it is the item's only kind
  // or has stock booked on it
  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    const out = [];
    for (const item of items) {
      const hasKinds = item.variants.some((v) => !v.is_default);
      for (const v of item.variants) {
        if (v.is_default && hasKinds && Number(v.qty) === 0) continue;
        const title = variantName(item, v) + (v.is_default && hasKinds ? ' (not sorted)' : '');
        if (q && !title.toLowerCase().includes(q)) continue;
        out.push({ id: v.id, title, qty: v.qty });
      }
    }
    return out;
  }, [items, search]);

  const lines = countLines(typed);
  const anyProblem = Object.values(typed).some((t) => countProblem(t));

  const save = guard(async () => {
    setError('');
    if (anyProblem) { setError('Fix the boxes marked in red, then tap Save.'); return; }
    setSaving(true);
    try {
      const res = await api.saveStockCount({ location_id: locationId, lines });
      const byId = Object.fromEntries(rows.map((r) => [r.id, r.title]));
      setResult((res?.data?.lines || []).map((l) => ({ ...l, title: byId[l.variant_id] || l.label })));
      setTyped({});
      load();
    } catch (e) {
      setError(e?.message || "Couldn't save. Check the internet and tap Save again.");
    } finally { setSaving(false); }
  });

  if (result) {
    return (
      <View style={styles.container}>
        <FlatList
          data={result}
          keyExtractor={(l) => String(l.variant_id)}
          contentContainerStyle={styles.content}
          ListHeaderComponent={(
            <View style={styles.done}>
              <Ionicons name="checkmark-circle" size={24} color={Colors.success} />
              <Text style={styles.doneText}>Count saved. The app now shows what you counted.</Text>
            </View>
          )}
          renderItem={({ item: l }) => (
            <View style={styles.row}>
              <View style={{ flex: 1 }}>
                <Text style={styles.rowTitle}>{l.title}</Text>
                <Text style={[styles.rowMeta, l.diff < 0 && { color: Colors.error }]}>{diffWords(l.diff)}</Text>
              </View>
              <Text style={styles.qty}>{fmtQty(l.after)}</Text>
            </View>
          )}
          ListFooterComponent={(
            <View style={{ gap: Spacing.sm, marginTop: Spacing.lg }}>
              <Button title="Done" onPress={() => navigation.goBack()} size="lg" />
              <Button title="Count more" variant="outline" onPress={() => setResult(null)} />
            </View>
          )}
        />
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <View style={styles.searchBox}>
        <Ionicons name="search" size={20} color={Colors.textSecondary} />
        <TextInput style={styles.search} value={search} onChangeText={setSearch} placeholder="Find an item, colour or design" placeholderTextColor={Colors.textLight} autoCorrect={false} accessibilityLabel="Find in stock" />
      </View>
      <Text style={styles.help}>Type what is on the shelf. Leave a box empty if you didn't count it.</Text>
      {loading ? <ActivityIndicator style={{ marginTop: Spacing.xl }} color={Colors.primary} /> : loadError ? (
        <View style={styles.empty}>
          <Text style={styles.emptyText}>{loadError}</Text>
          <Button title="Try again" onPress={load} style={{ marginTop: Spacing.md }} />
        </View>
      ) : (
        <FlatList
          data={rows}
          keyExtractor={(r) => String(r.id)}
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
          ListEmptyComponent={<View style={styles.empty}><Text style={styles.emptyText}>{search ? `Nothing called "${search}".` : 'No stock items yet. Add one with "New item" on the Stock screen.'}</Text></View>}
          renderItem={({ item: r }) => {
            const problem = countProblem(typed[r.id]);
            return (
              <View style={styles.row}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.rowTitle}>{r.title}</Text>
                  <Text style={styles.rowMeta}>App has {fmtQty(r.qty)}</Text>
                  {problem ? <Text style={styles.problem}>{problem}</Text> : null}
                </View>
                <TextInput
                  style={[styles.box, problem && styles.boxBad, typed[r.id] ? styles.boxTyped : null]}
                  value={typed[r.id] || ''}
                  onChangeText={(t) => setTyped((x) => ({ ...x, [r.id]: t }))}
                  keyboardType="decimal-pad"
                  placeholder="–"
                  placeholderTextColor={Colors.textLight}
                  accessibilityLabel={`On the shelf: ${r.title}`}
                />
              </View>
            );
          }}
        />
      )}
      {lines.length > 0 && (
        <View style={styles.footer}><View style={styles.footerInner}>
          {error ? <Text style={styles.problem}>{error}</Text> : null}
          <Button title={lines.length === 1 ? 'Save count' : `Save ${lines.length} counts`} onPress={save} loading={saving} size="lg" />
          <TouchableOpacity onPress={() => setTyped({})} style={styles.clear} accessibilityRole="button"><Text style={styles.clearText}>Clear what I typed</Text></TouchableOpacity>
        </View>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background },
  content: { padding: Spacing.md, paddingBottom: Spacing.xxl * 2, maxWidth: 800, width: '100%', alignSelf: 'center' },
  searchBox: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, margin: Spacing.md, marginBottom: 0, minHeight: 48, paddingHorizontal: Spacing.md, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border, backgroundColor: Colors.surface },
  search: { flex: 1, fontSize: FontSize.md, color: Colors.text, minHeight: 44 },
  help: { fontSize: FontSize.md, color: Colors.textSecondary, paddingHorizontal: Spacing.md, paddingTop: Spacing.sm },
  row: { flexDirection: 'row', alignItems: 'center', gap: Spacing.md, minHeight: 64, paddingVertical: Spacing.sm, borderBottomWidth: 1, borderBottomColor: Colors.border },
  rowTitle: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text },
  rowMeta: { fontSize: FontSize.md, color: Colors.textSecondary, marginTop: 2 },
  qty: { fontSize: FontSize.xl, fontWeight: '700', color: Colors.text, fontVariant: ['tabular-nums'] },
  box: { width: 96, minHeight: 52, fontSize: FontSize.lg, fontWeight: '700', textAlign: 'center', color: Colors.text, borderWidth: 1, borderColor: Colors.border, borderRadius: BorderRadius.md, backgroundColor: Colors.surface },
  boxTyped: { borderColor: Colors.primary, borderWidth: 2 },
  boxBad: { borderColor: Colors.error, borderWidth: 2 },
  problem: { color: Colors.error, fontSize: FontSize.md, marginTop: Spacing.xs },
  footer: { padding: Spacing.md, borderTopWidth: 1, borderTopColor: Colors.border, backgroundColor: Colors.surface },
  footerInner: { width: '100%', maxWidth: 800, alignSelf: 'center' },
  clear: { minHeight: 44, alignItems: 'center', justifyContent: 'center', marginTop: Spacing.xs },
  clearText: { fontSize: FontSize.md, color: Colors.textSecondary, fontWeight: '600' },
  done: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, padding: Spacing.md, borderRadius: BorderRadius.md, backgroundColor: Colors.successLight, marginBottom: Spacing.md },
  doneText: { flex: 1, fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  empty: { padding: Spacing.lg, alignItems: 'center' },
  emptyText: { fontSize: FontSize.md, color: Colors.textSecondary, textAlign: 'center' },
});
