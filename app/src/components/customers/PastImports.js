// Past imports with counts and (owner only, within 30 days) Undo behind a confirm dialog.
import React, { useState, useCallback, useEffect } from 'react';
import { View, Text, StyleSheet, ScrollView, TouchableOpacity, ActivityIndicator } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import api from '../../services/api';
import useSubmitGuard from '../../hooks/useSubmitGuard';
import { showConfirm } from '../../utils/alert';
import { Colors, FontSize, Spacing, BorderRadius, TouchTarget } from '../../constants/theme';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function when(ts) {
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? '' : `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}

export default function PastImports({ isOwner, refreshKey, active = true }) {
  const guard = useSubmitGuard();
  const [rows, setRows] = useState(null);
  const [error, setError] = useState('');
  const [busyId, setBusyId] = useState(null);
  const [result, setResult] = useState(null);

  const load = useCallback(async () => {
    setError('');
    try { setRows((await api.listSlipImports()).data || []); }
    catch (e) { setRows([]); setError(e.message || 'The list did not load. Check your connection and open this tab again.'); }
  }, []);
  // Reload whenever this part is shown again (it stays mounted while hidden).
  useEffect(() => { if (active) load(); }, [active, load, refreshKey]);
  useFocusEffect(useCallback(() => { if (active) load(); }, [load, active]));

  const undo = guard(async (imp) => {
    setBusyId(imp.id); setError('');
    try {
      const res = await api.undoSlipImport(imp.id);
      setResult({ file: imp.file_name, ...res.data });
      await load();
    } catch (e) { setError(e.message || 'Undo did not work. Check your connection and try again.'); } finally { setBusyId(null); }
  });

  const askUndo = (imp) => showConfirm(
    'Undo this import?',
    `This removes the ${(imp.counts && imp.counts.saved) || 0} slips from "${imp.file_name}", puts back any names it changed, and removes customers it created if nothing else uses them.`,
    () => undo(imp), { confirmLabel: 'Yes, undo it', cancelLabel: 'No, keep it', destructive: true });

  if (!rows) return <View style={styles.center}><ActivityIndicator color={Colors.primary} /></View>;

  return (
    <ScrollView contentContainerStyle={styles.pad}>
      <View style={styles.col}>
        <Text style={styles.title}>Past imports</Text>
        {error ? <Text style={styles.error} accessibilityRole="alert">{error}</Text> : null}
        {result ? (
          <View style={styles.result} accessibilityLiveRegion="polite">
            <Text style={styles.resultTitle}>Undone: {result.file}</Text>
            <Text style={styles.line}>{result.slips_removed} slips removed. {result.customers_removed} customers removed. {result.names_restored} names put back.</Text>
            {(result.customers_kept || []).length ? <Text style={styles.line}>Kept because they are used elsewhere:</Text> : null}
            {(result.customers_kept || []).map((k) => <Text key={k.id} style={styles.kept}>• {k.name}: {k.reason}</Text>)}
          </View>
        ) : null}
        {rows.length === 0 && !error ? <Text style={styles.empty}>Nothing imported yet.</Text> : null}
        {rows.map((r) => {
          const c = r.counts || {};
          return (
            <View key={r.id} style={styles.card}>
              <Text style={styles.name} numberOfLines={1}>{r.file_name}</Text>
              <Text style={styles.meta}>{when(r.committed_at || r.created_at)}{r.imported_by ? ` · by ${r.imported_by}` : ''}{r.status === 'undone' ? ' · Undone' : ''}</Text>
              <Text style={styles.line}>{c.saved || 0} saved · {c.duplicate || 0} skipped as already imported · {c.bad || 0} unreadable · {(c.clash || 0) + (c.no_phone || 0)} sent to review</Text>
              {isOwner && r.can_undo ? (
                <TouchableOpacity style={styles.undo} disabled={busyId === r.id} onPress={() => askUndo(r)} accessibilityRole="button" accessibilityLabel={`Undo import ${r.file_name}`}>
                  <Text style={styles.undoText}>{busyId === r.id ? 'Undoing…' : 'Undo this import'}</Text>
                </TouchableOpacity>
              ) : null}
            </View>
          );
        })}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  pad: { padding: Spacing.md, paddingBottom: 80 },
  col: { width: '100%', maxWidth: 640, alignSelf: 'center' },
  title: { fontSize: FontSize.lg, fontWeight: '800', color: Colors.text, marginBottom: Spacing.sm },
  card: { backgroundColor: Colors.white, borderWidth: 1, borderColor: Colors.border, borderRadius: BorderRadius.md, padding: Spacing.md, marginBottom: Spacing.sm },
  name: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text },
  meta: { fontSize: FontSize.xs, color: Colors.textLight, marginVertical: 2 },
  line: { fontSize: FontSize.sm, color: Colors.textSecondary },
  kept: { fontSize: FontSize.sm, color: Colors.textSecondary, marginLeft: Spacing.sm },
  undo: { minHeight: TouchTarget.minHeight, alignItems: 'center', justifyContent: 'center', marginTop: Spacing.sm, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.error },
  undoText: { fontSize: FontSize.md, fontWeight: '700', color: Colors.error },
  result: { backgroundColor: Colors.successLight, borderRadius: BorderRadius.md, padding: Spacing.md, marginBottom: Spacing.md },
  resultTitle: { fontSize: FontSize.md, fontWeight: '800', color: Colors.text, marginBottom: 4 },
  empty: { fontSize: FontSize.md, color: Colors.textLight, textAlign: 'center', marginTop: Spacing.lg },
  error: { fontSize: FontSize.md, color: Colors.error, fontWeight: '600', marginBottom: Spacing.sm },
});
