/* Summary tab of Accounting (owner only, bills PR 3, 2026-11-30).
 *
 * Plain cards from GET /accounting/summary for the range and shop the top
 * bar picked: all / billed / not billed sales, one card per GSTIN (B2C by
 * rate, business bills, old bills, credit notes, total of all sales), money
 * by day (newest first), expenses, and the bill number series. Every amount
 * is the server's; nothing is worked out here except adding up the business
 * bills line (in paise). No charts.
 *
 * Props: from, to, locationId (null = all shops; never undefined here),
 * reloadKey, header (top bar and tabs), onRefresh (reload the locks).
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { View, Text, StyleSheet, FlatList, TouchableOpacity, ActivityIndicator, RefreshControl } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import api from '../../services/api';
import { useAuth } from '../../context/AuthContext';
import { dayMoneyLines, daysNewestFirst, b2bTotals } from '../../utils/accountingRules';
import { dayMon } from '../../utils/spareRules';
import { rupees } from '../../utils/helperCash';
import { Colors, FontSize, Spacing, BorderRadius } from '../../constants/theme';

const LOAD_ERROR = "Couldn't load the summary. Check the internet and try again.";
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const dayTitle = (day) => {
  const [y, m, d] = String(day).split('-').map(Number);
  return `${WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]} ${dayMon(day)}`;
};
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

function Line({ label, value, strong, sub }) {
  return (
    <View style={styles.line}>
      <Text style={[styles.lineLabel, strong && styles.strong, sub && styles.subLabel]}>{label}</Text>
      <Text style={[styles.lineValue, strong && styles.strong, sub && styles.subLabel]}>{value}</Text>
    </View>
  );
}

const taxLine = (x) => `Taxable ${rupees(x.taxable)} · CGST ${rupees(x.cgst)} · SGST ${rupees(x.sgst)}`;

export default function SummaryTab({ from, to, locationId, reloadKey = 0, header = null, onRefresh }) {
  const { locked } = useAuth();
  const reqId = useRef(0);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async (isRefresh) => {
    if (locationId === undefined || !from || !to) return;
    const id = ++reqId.current;
    if (isRefresh) setRefreshing(true); else setLoading(true);
    setError('');
    try {
      const res = await api.getAccountingSummary({ from, to, location_id: locationId });
      if (id !== reqId.current) return;
      setData(res?.data || null);
    } catch (err) {
      if (id === reqId.current) setError(LOAD_ERROR);
    } finally {
      if (id === reqId.current) { setLoading(false); setRefreshing(false); }
    }
  }, [from, to, locationId]);

  useFocusEffect(useCallback(() => { load(false); }, [load]));
  const firstReload = useRef(true);
  useEffect(() => {
    if (firstReload.current) { firstReload.current = false; return; }
    load(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reloadKey]);
  const wasLocked = useRef(locked);
  useEffect(() => {
    if (wasLocked.current && !locked) load(true);
    wasLocked.current = locked;
  }, [locked, load]);

  const days = useMemo(() => daysNewestFirst(data?.days), [data]);
  const expenseDays = useMemo(() => daysNewestFirst(data?.expenses?.by_day), [data]);
  const show = !loading && !error && !!data;

  const salesCard = show && (
    <View style={styles.card}>
      <Text style={styles.cardTitle}>Sales</Text>
      {[['All sales', data.sales.all], ['Billed', data.sales.billed], ['Not billed', data.sales.unbilled]].map(([label, x], i) => (
        <Line key={label} label={`${label} · ${x.count}`} value={rupees(x.total)} strong={i === 0} />
      ))}
    </View>
  );

  const gstCards = show && (data.gst || []).map((b) => {
    const biz = b2bTotals(b.b2b);
    return (
      <View key={b.gstin || 'none'} style={styles.card}>
        <Text style={styles.cardTitle}>{b.heading}</Text>
        {b.shops && b.shops.length ? <Text style={styles.note}>{b.shops.join(', ')}</Text> : null}
        {(b.b2c || []).map((r) => (
          <View key={`rate${r.rate}`} style={styles.block}>
            <Line label={`GST ${Number(r.rate)}%`} value={rupees(r.total)} />
            <Text style={styles.taxText}>{taxLine(r)}</Text>
          </View>
        ))}
        {biz.count > 0 ? (
          <View style={styles.block}>
            <Line label={`Business bills · ${biz.count}`} value={rupees(biz.total)} />
            <Text style={styles.taxText}>{taxLine(biz)}</Text>
          </View>
        ) : null}
        {b.old_bills && b.old_bills.count > 0 ? (
          <View style={styles.block}>
            <Line label={`Old bills (no GST split) · ${b.old_bills.count}`} value={rupees(b.old_bills.total)} />
          </View>
        ) : null}
        {b.credit_notes && b.credit_notes.count > 0 ? (
          <View style={styles.block}>
            <Line label={`Credit notes · ${b.credit_notes.count}`} value={`− ${rupees(b.credit_notes.amount)}`} />
            <Text style={styles.taxText}>{taxLine(b.credit_notes)}</Text>
          </View>
        ) : null}
        <View style={styles.totalRow}>
          <Line label="Total (all sales)" value={rupees(b.total)} strong />
        </View>
      </View>
    );
  });

  const listHeader = (
    <View>
      {header}
      {salesCard}
      {gstCards}
      {show ? (
        <View style={styles.sectionHead}>
          <Text style={styles.sectionTitle}>Money by day</Text>
          <Text style={styles.note}>Each sale is counted on its bill day.</Text>
        </View>
      ) : null}
    </View>
  );

  const footer = show ? (
    <View>
      <View style={styles.card}>
        <Text style={styles.cardTitle}>Expenses by head</Text>
        {data.expenses.by_head.length
          ? data.expenses.by_head.map((x) => <Line key={x.head} label={x.head} value={rupees(x.amount)} />)
          : <Text style={styles.note}>No expenses in this range.</Text>}
      </View>
      {expenseDays.length ? (
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Expenses by day</Text>
          {expenseDays.map((x) => <Line key={x.day} label={dayTitle(x.day)} value={rupees(x.amount)} />)}
        </View>
      ) : null}
      <View style={styles.card}>
        <Text style={styles.cardTitle}>Bill numbers</Text>
        {data.ranges.length ? data.ranges.map((g) => (
          <View key={g.prefix || 'none'} style={styles.block}>
            <Text style={styles.lineLabel}>{g.prefix || 'Other numbers'}</Text>
            <Text style={styles.taxText}>{g.first === g.last ? g.first : `${g.first} – ${g.last}`}</Text>
            <Text style={styles.taxText}>
              {plural(g.count, 'number', 'numbers')} · Not used {g.not_used} · Cancelled {g.cancelled}
            </Text>
          </View>
        )) : <Text style={styles.note}>No bill numbers in this range.</Text>}
      </View>
    </View>
  ) : null;

  return (
    <FlatList
      data={show ? days : []}
      keyExtractor={(d) => d.day}
      contentContainerStyle={styles.content}
      ListHeaderComponent={listHeader}
      ListFooterComponent={footer}
      initialNumToRender={15}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { load(true); if (onRefresh) onRefresh(); }} />}
      renderItem={({ item: d }) => (
        <View style={styles.dayCard}>
          <Line label={`${dayTitle(d.day)} · ${plural(d.count, 'sale', 'sales')}`} value="" strong />
          {dayMoneyLines(d).map((l) => (
            <Line key={l.key} label={l.label} value={l.key === 'refunds' ? `− ${rupees(l.amount)}` : rupees(l.amount)} />
          ))}
        </View>
      )}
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
          <Text style={[styles.note, styles.dayCard]}>No sales in this range.</Text>
        )
      }
    />
  );
}

const styles = StyleSheet.create({
  content: { padding: Spacing.md, paddingBottom: Spacing.xxl, width: '100%', maxWidth: 800, alignSelf: 'center' },
  card: { backgroundColor: Colors.surface, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border, padding: Spacing.md, marginBottom: Spacing.md },
  cardTitle: { fontSize: FontSize.lg, fontWeight: '800', color: Colors.text, marginBottom: Spacing.xs },
  sectionHead: { marginTop: Spacing.xs, marginBottom: Spacing.sm },
  sectionTitle: { fontSize: FontSize.lg, fontWeight: '800', color: Colors.text },
  note: { fontSize: FontSize.md, color: Colors.textSecondary },
  block: { borderTopWidth: 1, borderTopColor: Colors.border, paddingVertical: Spacing.sm },
  line: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', gap: Spacing.sm, paddingVertical: 2 },
  lineLabel: { flexShrink: 1, fontSize: FontSize.md, color: Colors.text },
  lineValue: { fontSize: FontSize.md, color: Colors.text, fontVariant: ['tabular-nums'], textAlign: 'right' },
  strong: { fontWeight: '800' },
  subLabel: { color: Colors.textSecondary },
  taxText: { fontSize: FontSize.md, color: Colors.textSecondary, fontVariant: ['tabular-nums'], marginTop: 2 },
  totalRow: { borderTopWidth: 2, borderTopColor: Colors.text, paddingTop: Spacing.sm, marginTop: Spacing.xs },
  dayCard: { backgroundColor: Colors.surface, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border, padding: Spacing.md, marginBottom: Spacing.sm },
  errorBox: { alignItems: 'center', gap: Spacing.sm, backgroundColor: Colors.surface, borderWidth: 1, borderColor: Colors.error, borderRadius: BorderRadius.md, padding: Spacing.md, marginTop: Spacing.md },
  errorText: { color: Colors.text, fontSize: FontSize.md, textAlign: 'center' },
  retryBtn: { minHeight: 48, minWidth: 120, paddingHorizontal: Spacing.md, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.primary, alignItems: 'center', justifyContent: 'center' },
  retryText: { color: Colors.primary, fontSize: FontSize.md, fontWeight: '700' },
});
