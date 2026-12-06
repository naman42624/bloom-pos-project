// Customers hub, Insights tab (owner and manager). Plain numbers first, then simple one-colour bars.
// Bars follow the dataviz rules: one hue, thin marks that sit on the baseline, the value shown for the tallest bar and for any bar you tap,
// text in the normal text colours, and every bar carries a spoken label so colour is never the only carrier.
import React, { useState, useCallback, useRef } from 'react';
import { View, Text, TouchableOpacity, ScrollView, StyleSheet, ActivityIndicator, RefreshControl } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect } from '@react-navigation/native';
import api from '../../services/api';
import { friendlyMessage } from '../../utils/friendlyError';
import { makeLatest } from '../../utils/reminderLoad';
import { occasionByKey } from '../../utils/occasions';
import { Colors, FontSize, Spacing, BorderRadius, TouchTarget } from '../../constants/theme';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const FULL_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const BAR_AREA = 120;
const rupees = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
const occName = (k) => (occasionByKey(k) || {}).label || k;
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

function Tile({ value, label }) {
  return (
    <View style={styles.tile} accessible accessibilityLabel={`${label}: ${value}`}>
      <Text style={styles.tileValue}>{value}</Text>
      <Text style={styles.tileLabel}>{label}</Text>
    </View>
  );
}

function MonthBars({ data }) {
  const [picked, setPicked] = useState(null);
  const max = Math.max(1, ...data);
  const peak = data.indexOf(Math.max(...data));
  const total = data.reduce((a, b) => a + b, 0);
  if (total === 0) return <Text style={styles.muted}>No dated orders with an occasion yet.</Text>;
  const shownIdx = picked == null ? peak : picked;
  return (
    <View>
      <Text style={styles.summary} accessibilityLiveRegion="polite">
        {FULL_MONTHS[shownIdx]}: {plural(data[shownIdx], 'order')}{picked == null ? ' (busiest month)' : ''}
      </Text>
      <View style={styles.barsRow}>
        {data.map((n, i) => (
          <TouchableOpacity key={MONTHS[i]} style={styles.barCol} onPress={() => setPicked(picked === i ? null : i)}
            accessibilityRole="button" accessibilityLabel={`${FULL_MONTHS[i]}: ${plural(n, 'order')}`} accessibilityState={{ selected: shownIdx === i }}>
            <View style={styles.barSlot}>
              {n > 0 ? <View style={[styles.bar, { height: Math.max(4, Math.round((n / max) * BAR_AREA)) }, shownIdx !== i && styles.barDim]} /> : <View style={styles.zeroTick} />}
            </View>
            <Text style={[styles.barLabel, shownIdx === i && styles.barLabelOn]}>{MONTHS[i]}</Text>
          </TouchableOpacity>
        ))}
      </View>
    </View>
  );
}

function MixBars({ mix }) {
  const top = mix.slice(0, 6);
  const rest = mix.slice(6).reduce((a, m) => a + m.count, 0);
  const rows = rest ? [...top, { occasion: '__other', count: rest }] : top;
  const max = Math.max(1, ...rows.map((r) => r.count));
  const total = mix.reduce((a, m) => a + m.count, 0);
  if (!rows.length) return <Text style={styles.muted}>No occasions saved yet. Pick an occasion on new orders and slips.</Text>;
  return (
    <View>
      {rows.map((r) => (
        <View key={r.occasion} style={styles.hRow} accessible accessibilityLabel={`${r.occasion === '__other' ? 'Other occasions' : occName(r.occasion)}: ${plural(r.count, 'order')}, ${Math.round((r.count / total) * 100)} percent`}>
          <Text style={styles.hLabel} numberOfLines={1}>{r.occasion === '__other' ? 'Other' : occName(r.occasion)}</Text>
          <View style={styles.hTrack}><View style={[styles.hBar, { width: `${Math.max(2, (r.count / max) * 100)}%` }]} /></View>
          <Text style={styles.hValue}>{r.count}</Text>
        </View>
      ))}
    </View>
  );
}

export default function InsightsTab({ navigation }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const latest = useRef(makeLatest()).current;

  const load = useCallback(async () => {
    const id = latest.next();
    setError('');
    try {
      const res = await api.getHistoryInsights();
      if (!latest.isCurrent(id)) return;
      setData(res.data || null);
    } catch (e) {
      if (!latest.isCurrent(id)) return;
      setError(friendlyMessage(e));
    } finally {
      if (latest.isCurrent(id)) { setLoading(false); setRefreshing(false); }
    }
  }, [latest]);
  useFocusEffect(useCallback(() => { load(); }, [load]));

  if (loading) return <View style={styles.center}><ActivityIndicator size="large" color={Colors.primary} /></View>;
  if (!data) {
    return (
      <View style={styles.center}>
        <Text style={styles.muted}>{error || 'Insights are not available right now.'}</Text>
        <TouchableOpacity style={styles.retry} onPress={() => { setLoading(true); load(); }} accessibilityRole="button"><Text style={styles.retryText}>Try again</Text></TouchableOpacity>
      </View>
    );
  }
  const t = data.totals || {};
  const rr = data.reminder_results || {};
  return (
    <ScrollView contentContainerStyle={styles.wrap} refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); load(); }} colors={[Colors.primary]} />}>
      <View style={styles.col}>
        {error ? <Text style={styles.error} accessibilityRole="alert">{error}</Text> : null}
        <View style={styles.tiles}>
          <Tile value={t.people ?? 0} label="Customers" />
          <Tile value={t.came_back ?? 0} label="Came back (2+ orders)" />
          <Tile value={t.quiet ?? 0} label="Gone quiet" />
        </View>

        <View style={styles.card}>
          <Text style={styles.cardTitle} accessibilityRole="header">Orders by month</Text>
          <Text style={styles.cardSub}>Orders with an occasion, all years together. Tap a bar for its number.</Text>
          <MonthBars data={(data.by_month || []).length === 12 ? data.by_month : Array(12).fill(0)} />
        </View>

        <View style={styles.card}>
          <Text style={styles.cardTitle} accessibilityRole="header">What the flowers are for</Text>
          <MixBars mix={data.occasion_mix || []} />
        </View>

        <View style={styles.card}>
          <Text style={styles.cardTitle} accessibilityRole="header">Best customers</Text>
          {(data.best || []).length === 0 ? <Text style={styles.muted}>No orders yet.</Text> : data.best.map((b, i) => (
            <TouchableOpacity key={b.customer_id} style={styles.bestRow} onPress={() => navigation.navigate('CustomerDetail', { customerId: b.customer_id })}
              accessibilityRole="button" accessibilityLabel={`${b.name}, ${plural(b.orders, 'order')}. Open.`}>
              <Text style={styles.rank}>{i + 1}</Text>
              <View style={{ flex: 1 }}>
                <Text style={styles.bestName}>{b.name || 'No name'}</Text>
                <Text style={styles.muted}>{plural(b.orders, 'order')}{b.spent_sales > 0 ? ` · ${rupees(b.spent_sales)} in sales` : ''}</Text>
              </View>
              <Ionicons name="chevron-forward" size={18} color={Colors.textLight} />
            </TouchableOpacity>
          ))}
        </View>

        <View style={styles.card}>
          <Text style={styles.cardTitle} accessibilityRole="header">Did the reminders work?</Text>
          {rr.messaged > 0 ? (
            <Text style={styles.bigLine}>You messaged {plural(rr.messaged, 'customer')} in the last 90 days. {rr.ordered_within_14_days} of them ordered within 14 days.</Text>
          ) : <Text style={styles.muted}>No reminders sent in the last 90 days. Open the Reminders tab and tap Message on a reminder.</Text>}
        </View>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  wrap: { padding: Spacing.md, paddingBottom: 80 },
  col: { width: '100%', maxWidth: 640, alignSelf: 'center' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: Spacing.lg },
  tiles: { flexDirection: 'row', gap: Spacing.sm, marginBottom: Spacing.md },
  tile: { flex: 1, padding: Spacing.md, backgroundColor: Colors.surface, borderRadius: BorderRadius.lg, borderWidth: 1, borderColor: Colors.border, alignItems: 'center' },
  tileValue: { fontSize: FontSize.xl, fontWeight: '800', color: Colors.text, fontVariant: ['tabular-nums'] },
  tileLabel: { fontSize: FontSize.sm, color: Colors.textSecondary, textAlign: 'center', marginTop: 2 },
  card: { padding: Spacing.md, backgroundColor: Colors.surface, borderRadius: BorderRadius.lg, borderWidth: 1, borderColor: Colors.border, marginBottom: Spacing.md },
  cardTitle: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text },
  cardSub: { fontSize: FontSize.sm, color: Colors.textSecondary, marginTop: 2, marginBottom: Spacing.sm },
  summary: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text, marginBottom: Spacing.sm },
  barsRow: { flexDirection: 'row', alignItems: 'flex-end', gap: 2 },
  barCol: { flex: 1, alignItems: 'center', minHeight: TouchTarget.minHeight },
  barSlot: { height: BAR_AREA, width: '100%', alignItems: 'center', justifyContent: 'flex-end', borderBottomWidth: 1, borderBottomColor: Colors.border },
  bar: { width: '60%', maxWidth: 22, backgroundColor: Colors.primary, borderTopLeftRadius: 4, borderTopRightRadius: 4 },
  barDim: { opacity: 0.45 },
  zeroTick: { width: '60%', maxWidth: 22, height: 2, backgroundColor: Colors.border },
  barLabel: { fontSize: FontSize.xs, color: Colors.textSecondary, marginTop: 4 },
  barLabelOn: { color: Colors.text, fontWeight: '800' },
  hRow: { flexDirection: 'row', alignItems: 'center', minHeight: 36, gap: Spacing.sm },
  hLabel: { width: 110, fontSize: FontSize.sm, color: Colors.text },
  hTrack: { flex: 1, height: 10 },
  hBar: { height: 10, backgroundColor: Colors.primary, borderTopRightRadius: 4, borderBottomRightRadius: 4 },
  hValue: { width: 36, textAlign: 'right', fontSize: FontSize.sm, fontWeight: '700', color: Colors.text, fontVariant: ['tabular-nums'] },
  bestRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.md, minHeight: TouchTarget.minHeight, paddingVertical: Spacing.xs },
  rank: { width: 24, fontSize: FontSize.md, fontWeight: '800', color: Colors.textSecondary, textAlign: 'center' },
  bestName: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  bigLine: { fontSize: FontSize.md, color: Colors.text, marginTop: Spacing.xs, lineHeight: 22 },
  muted: { fontSize: FontSize.sm, color: Colors.textSecondary, marginTop: 2 },
  error: { fontSize: FontSize.md, color: Colors.error, fontWeight: '600', marginBottom: Spacing.sm },
  retry: { marginTop: Spacing.md, minHeight: TouchTarget.minHeight, paddingHorizontal: Spacing.lg, justifyContent: 'center', borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.primary },
  retryText: { fontSize: FontSize.md, fontWeight: '700', color: Colors.primary },
});
