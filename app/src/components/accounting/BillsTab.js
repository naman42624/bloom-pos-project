/* Bills tab of Accounting (owner only, bills PR 3, 2026-11-30).
 *
 * Every number in the range and shop the top bar picked, in number order
 * (bills, paper bills, credit notes, empty and Not used spares), from
 * GET /accounting/numbers. A search box (number, name or GSTIN) and kind
 * chips filter on the server.
 *
 * A tap opens what the row is, the same way Sale Details does:
 *   - a bill: the A4 bill (print or save as PDF), printSaleBill;
 *   - a credit note: printCreditNote;
 *   - an empty spare: onOpenSpare(row), which shows its sheet on the Spares tab.
 *
 * Props: from, to, locationId (null = all shops; the screen never mounts
 * this while it is undefined), reloadKey, header (top bar and tabs, scrolled
 * with the list), onRefresh (reload the locks), onOpenSpare(row), filter
 * { q, kind } and onFilter(next) (kept by the screen, so a trip to the
 * Spares tab and back keeps the search).
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { View, Text, StyleSheet, FlatList, TextInput, TouchableOpacity, Pressable, ActivityIndicator, RefreshControl } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { Ionicons } from '@expo/vector-icons';
import api from '../../services/api';
import { useAuth } from '../../context/AuthContext';
import useSubmitGuard from '../../hooks/useSubmitGuard';
import { printSaleBill, printCreditNote } from '../../utils/printHelpers';
import { numberLabel, numberAction } from '../../utils/accountingRules';
import { dayMon } from '../../utils/spareRules';
import { rupees } from '../../utils/helperCash';
import { Colors, FontSize, Spacing, BorderRadius } from '../../constants/theme';

const KINDS = [
  { key: '', label: 'All' },
  { key: 'bill', label: 'Bills' },
  { key: 'credit_note', label: 'Credit notes' },
  { key: 'spare', label: 'Spares' },
  { key: 'not_used', label: 'Not used' },
];

// Colour plus an icon plus the words: never colour alone
const TONES = {
  issued: { bg: Colors.successLight, fg: Colors.success, icon: 'checkmark-circle' },
  credit: { bg: Colors.infoLight, fg: Colors.info, icon: 'return-down-back' },
  cancelled: { bg: Colors.errorLight, fg: Colors.error, icon: 'close-circle' },
  empty: { bg: Colors.warningLight, fg: Colors.textSecondary, icon: 'ellipse-outline' },
  not_used: { bg: Colors.surfaceAlt, fg: Colors.textSecondary, icon: 'remove-circle-outline' },
};

const LOAD_ERROR = "Couldn't load the bills. Check the internet and try again.";

export default function BillsTab({ from, to, locationId, reloadKey = 0, header = null, onRefresh, onOpenSpare, filter, onFilter }) {
  const { locked } = useAuth();
  const guard = useSubmitGuard();
  const reqId = useRef(0);
  const [q, setQ] = useState(filter?.q || '');
  const [qSent, setQSent] = useState((filter?.q || '').trim());
  const [kind, setKind] = useState(filter?.kind || '');
  useEffect(() => { if (onFilter) onFilter({ q, kind }); }, [q, kind]); // eslint-disable-line react-hooks/exhaustive-deps
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [opening, setOpening] = useState(null); // the number being opened

  // Search waits for a pause in typing
  useEffect(() => {
    const t = setTimeout(() => setQSent(q.trim()), 300);
    return () => clearTimeout(t);
  }, [q]);

  const load = useCallback(async (isRefresh) => {
    if (locationId === undefined || !from || !to) return;
    const id = ++reqId.current;
    if (isRefresh) setRefreshing(true); else setLoading(true);
    setError('');
    try {
      const res = await api.getAccountingNumbers({ from, to, location_id: locationId, q: qSent, kind });
      if (id !== reqId.current) return; // an older answer: drop it
      setRows(res?.data?.rows || []);
    } catch (err) {
      if (id === reqId.current) setError(LOAD_ERROR);
    } finally {
      if (id === reqId.current) { setLoading(false); setRefreshing(false); }
    }
  }, [from, to, locationId, qSent, kind]);

  // On focus and whenever the range, shop, search or kind change
  useFocusEffect(useCallback(() => { load(false); }, [load]));
  // After a lock change in the top bar (it can mark spares Not used)
  const firstReload = useRef(true);
  useEffect(() => {
    if (firstReload.current) { firstReload.current = false; return; }
    load(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reloadKey]);
  // The lock screen no longer blurs this screen, so refetch when it closes
  const wasLocked = useRef(locked);
  useEffect(() => {
    if (wasLocked.current && !locked) load(true);
    wasLocked.current = locked;
  }, [locked, load]);

  const openRow = guard(async (row) => {
    const what = numberAction(row);
    if (what === 'spare') { onOpenSpare && onOpenSpare(row); return; }
    if (!what) return;
    setOpening(row.number);
    try {
      if (what === 'bill') await printSaleBill(row.sale_id, { a4: true });
      else await printCreditNote(row.sale_id);
    } finally {
      setOpening(null);
    }
  });

  const renderRow = ({ item: row }) => {
    const label = numberLabel(row);
    const tone = TONES[label.tone] || TONES.not_used;
    const action = numberAction(row);
    const busy = opening === row.number;
    const who = row.business || row.customer || '—';
    return (
      <Pressable
        onPress={() => openRow(row)}
        disabled={!action || !!opening}
        accessibilityRole="button"
        accessibilityLabel={`${label.title} ${row.number}, ${dayMon(row.day)}, ${who}${row.total != null ? `, ${rupees(row.total)}` : ''}, ${label.status}`}
        accessibilityState={{ disabled: !action, busy }}
        style={({ pressed }) => [styles.row, pressed && action && { opacity: 0.6 }]}
      >
        <View style={styles.rowMain}>
          <View style={styles.rowTop}>
            <Text style={styles.number}>{row.number}</Text>
            {row.total != null ? <Text style={styles.total}>{rupees(row.total)}</Text> : null}
          </View>
          <Text style={styles.sub}>
            {label.title} · {dayMon(row.day)}{locationId == null && row.shop ? ` · ${row.shop}` : ''}
          </Text>
          <Text style={styles.who}>{who}{row.gstin ? ` · ${row.gstin}` : ''}</Text>
          <View style={[styles.chip, { backgroundColor: tone.bg }]}>
            <Ionicons name={tone.icon} size={16} color={tone.fg} />
            <Text style={styles.chipText}>{label.status}</Text>
          </View>
        </View>
        {busy ? <ActivityIndicator color={Colors.primary} /> : (action ? <Ionicons name="chevron-forward" size={22} color={Colors.textSecondary} /> : null)}
      </Pressable>
    );
  };

  const listHeader = (
    <View>
      {header}
      <Text style={styles.label}>Find a bill</Text>
      <View style={styles.searchBox}>
        <Ionicons name="search" size={20} color={Colors.textSecondary} />
        <TextInput
          style={styles.searchInput}
          value={q}
          onChangeText={setQ}
          placeholder="Number, name or GSTIN"
          placeholderTextColor={Colors.textLight}
          autoCapitalize="none"
          autoCorrect={false}
          accessibilityLabel="Find a bill by number, name or GSTIN"
          returnKeyType="search"
        />
        {q ? (
          <TouchableOpacity onPress={() => setQ('')} style={styles.clearBtn} accessibilityRole="button" accessibilityLabel="Clear the search">
            <Ionicons name="close-circle" size={22} color={Colors.textSecondary} />
          </TouchableOpacity>
        ) : null}
      </View>
      <View style={styles.chips} accessibilityRole="radiogroup">
        {KINDS.map((k) => {
          const on = k.key === kind;
          return (
            <TouchableOpacity
              key={k.key || 'all'}
              onPress={() => setKind(k.key)}
              style={[styles.kind, on && styles.kindOn]}
              accessibilityRole="radio"
              accessibilityState={{ selected: on }}
            >
              <Text style={[styles.kindText, on && styles.kindTextOn]}>{k.label}</Text>
            </TouchableOpacity>
          );
        })}
      </View>
      {!loading && !error && rows.length > 0 ? (
        <Text style={styles.count}>{rows.length} number{rows.length === 1 ? '' : 's'}</Text>
      ) : null}
    </View>
  );

  return (
    <FlatList
      data={loading || error ? [] : rows}
      keyExtractor={(r) => `${r.kind}|${r.number}`}
      renderItem={renderRow}
      contentContainerStyle={styles.content}
      ListHeaderComponent={listHeader}
      keyboardShouldPersistTaps="handled"
      initialNumToRender={20}
      windowSize={11}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { load(true); if (onRefresh) onRefresh(); }} />}
      ListEmptyComponent={
        loading ? (
          <ActivityIndicator size="large" color={Colors.primary} style={{ marginTop: Spacing.xl }} />
        ) : error ? (
          <View style={styles.errorBox} accessibilityLiveRegion="polite">
            <Text style={styles.errorText}>{error}</Text>
            <TouchableOpacity onPress={() => load(false)} style={styles.retryBtn} accessibilityRole="button">
              <Text style={styles.retryText}>Try again</Text>
            </TouchableOpacity>
          </View>
        ) : (
          <Text style={styles.empty}>
            {qSent || kind ? 'Nothing matches. Clear the search or tap All.' : 'No bills in this range.'}
          </Text>
        )
      }
    />
  );
}

const styles = StyleSheet.create({
  content: { padding: Spacing.md, paddingBottom: Spacing.xxl, width: '100%', maxWidth: 800, alignSelf: 'center' },
  label: { fontSize: FontSize.sm, color: Colors.textSecondary, marginBottom: Spacing.xs },
  searchBox: {
    flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, minHeight: 52, paddingLeft: Spacing.md,
    borderWidth: 1, borderColor: Colors.border, borderRadius: BorderRadius.md, backgroundColor: Colors.surface,
  },
  searchInput: { flex: 1, minHeight: 50, fontSize: FontSize.md, color: Colors.text },
  clearBtn: { minWidth: 48, minHeight: 48, alignItems: 'center', justifyContent: 'center' },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.sm, marginTop: Spacing.sm, marginBottom: Spacing.md },
  kind: {
    minHeight: 44, paddingHorizontal: Spacing.md, borderRadius: BorderRadius.full, borderWidth: 1,
    borderColor: Colors.border, backgroundColor: Colors.surface, alignItems: 'center', justifyContent: 'center',
  },
  kindOn: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  kindText: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  kindTextOn: { color: Colors.white },
  count: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text, marginBottom: Spacing.sm },
  row: {
    flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, minHeight: 72, padding: Spacing.md, marginBottom: Spacing.sm,
    backgroundColor: Colors.surface, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border,
  },
  rowMain: { flex: 1, gap: 2 },
  rowTop: { flexDirection: 'row', alignItems: 'baseline', gap: Spacing.sm },
  number: { flex: 1, fontSize: FontSize.md, fontWeight: '800', color: Colors.text, fontVariant: ['tabular-nums'] },
  total: { fontSize: FontSize.lg, fontWeight: '800', color: Colors.text, fontVariant: ['tabular-nums'] },
  sub: { fontSize: FontSize.md, color: Colors.textSecondary },
  who: { fontSize: FontSize.md, color: Colors.text },
  chip: {
    flexDirection: 'row', alignItems: 'center', gap: 4, alignSelf: 'flex-start', marginTop: Spacing.xs,
    borderRadius: BorderRadius.xl, paddingHorizontal: Spacing.sm, paddingVertical: Spacing.xs, maxWidth: '100%',
  },
  chipText: { fontSize: FontSize.sm, fontWeight: '700', color: Colors.text, flexShrink: 1 },
  empty: { fontSize: FontSize.md, color: Colors.textSecondary, textAlign: 'center', marginTop: Spacing.lg },
  errorBox: { alignItems: 'center', gap: Spacing.sm, backgroundColor: Colors.surface, borderWidth: 1, borderColor: Colors.error, borderRadius: BorderRadius.md, padding: Spacing.md, marginTop: Spacing.md },
  errorText: { color: Colors.text, fontSize: FontSize.md, textAlign: 'center' },
  retryBtn: { minHeight: 48, minWidth: 120, paddingHorizontal: Spacing.md, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.primary, alignItems: 'center', justifyContent: 'center' },
  retryText: { color: Colors.primary, fontSize: FontSize.md, fontWeight: '700' },
});
