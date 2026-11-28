/**
 * MyPayScreen — a staff member's own payslip (PR 4, Task 9). Read-only.
 *
 * Shows only the signed-in person's pay (the server builds it from their own
 * login, never from an id sent by the app). The month arrows move between the
 * person's own months only. No buttons that change anything.
 *
 * Common path: Profile -> My pay = 2 taps to the Due line.
 */
import React, { useCallback, useRef, useState } from 'react';
import { View, Text, StyleSheet, ScrollView, TouchableOpacity, RefreshControl, ActivityIndicator } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect } from '@react-navigation/native';
import api from '../services/api';
import { Colors, FontSize, Spacing, BorderRadius, Shadows } from '../constants/theme';
import { extractShopDateKey } from '../utils/datetime';
import {
  shortDay, cycleLabel, dueLine, breakdownRows, daysToShow, dayRowLabel, dayName,
  payslipNeighbours, rowSignText, serverWords, loanLeftTotal,
} from '../utils/payAccount';

const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
// Plain-words captions under some breakdown labels.
const CAPTIONS = {
  Carried: 'Left from last month',
  Given: 'Money you already took',
  Corrections: 'Changes the owner made',
  'Rider km': 'Your km money',
  'Loan cut': 'Paid back from your pay',
  'Leave pay': 'Pay for leave you did not take',
};
const TONE_COLOR = { due: Colors.primaryDark, zero: Colors.secondaryDark, over: Colors.info };

export default function MyPayScreen() {
  const [view, setView] = useState(null);
  const [error, setError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const shownStart = useRef(undefined);

  const load = useCallback(async (start) => {
    try {
      setError('');
      const res = await api.getMyPay(start);
      shownStart.current = res.data && res.data.cycle ? res.data.cycle.start : undefined;
      setView(res.data || { on_account: false });
    } catch (e) {
      setError(serverWords(e, 'Could not load your pay. Check your internet and try again.'));
    } finally {
      setRefreshing(false);
    }
  }, []);
  useFocusEffect(useCallback(() => { load(shownStart.current); }, [load]));

  if (!view) {
    return (
      <View style={styles.center}>
        {error
          ? <ErrorBox text={error} onRetry={() => load(shownStart.current)} />
          : <ActivityIndicator size="large" color={Colors.primary} />}
      </View>
    );
  }
  if (!view.on_account) {
    return (
      <View style={styles.center}>
        <Text style={styles.hint}>Your pay is not on this page yet. Ask the owner.</Text>
      </View>
    );
  }

  const r = view.result || {};
  const locked = !!view.locked;
  const due = dueLine(r.due);
  const { prev, next } = payslipNeighbours(view.cycles, view.cycle.start);
  // Paid leave days that covered days off (full month only; a part month has none).
  const leaveUsed = r.stay && r.stay.full ? Math.min(Number(r.days_off) || 0, Number(r.paid_leave_available) || 0) : 0;
  const days = daysToShow(r.days, showAll);
  const goTo = (start) => { if (start) { setShowAll(false); load(start); } };

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); load(shownStart.current); }} colors={[Colors.primary]} />}
    >
      <View style={styles.monthRow}>
        <TouchableOpacity
          style={[styles.monthBtn, !prev && styles.disabled]}
          disabled={!prev}
          onPress={() => goTo(prev)}
          accessibilityRole="button"
          accessibilityLabel="Month before"
          accessibilityState={{ disabled: !prev }}
        >
          <Ionicons name="chevron-back" size={26} color={Colors.text} />
        </TouchableOpacity>
        <View style={{ flex: 1, alignItems: 'center' }}>
          <Text style={styles.monthLabel}>{cycleLabel(view.cycle)}</Text>
          {!!view.payday && !locked && <Text style={styles.meta}>Payday {shortDay(view.payday)}</Text>}
        </View>
        <TouchableOpacity
          style={[styles.monthBtn, !next && styles.disabled]}
          disabled={!next}
          onPress={() => goTo(next)}
          accessibilityRole="button"
          accessibilityLabel="Next month"
          accessibilityState={{ disabled: !next }}
        >
          <Ionicons name="chevron-forward" size={26} color={Colors.text} />
        </TouchableOpacity>
      </View>

      {!!error && <ErrorBox text={error} onRetry={() => load(shownStart.current)} />}

      <View style={styles.dueCard}>
        <Text style={styles.dueLabel}>Due</Text>
        <Text style={[styles.dueText, { color: TONE_COLOR[due.tone] }]}>{due.text}</Text>
        {locked && (
          <View style={styles.closedChip}>
            <Ionicons name="lock-closed" size={16} color={Colors.textSecondary} />
            <Text style={styles.closedText}>{view.closed_on ? `Closed on ${shortDay(view.closed_on)}` : 'Month closed'}</Text>
          </View>
        )}
      </View>

      <View style={styles.card}>
        <Text style={styles.cardTitle}>How this is worked out</Text>
        {breakdownRows(r).map((row) => (
          <View key={row.label} style={[styles.bRow, row.sign === '=' && styles.bRowTotal]}>
            <View style={{ flex: 1 }}>
              <Text style={[styles.bLabel, row.sign === '=' && styles.bStrong]}>{row.label}</Text>
              {!!CAPTIONS[row.label] && <Text style={styles.caption}>{CAPTIONS[row.label]}</Text>}
            </View>
            <Text style={[styles.bValue, row.sign === '=' && styles.bStrong]}>{rowSignText(row, r.due)}{inr(row.amount)}</Text>
          </View>
        ))}
        {Number(r.days_cut) > 0 && (
          <Text style={styles.hint}>{r.days_cut} {Number(r.days_cut) === 1 ? 'day' : 'days'} cut</Text>
        )}
        {(r.loan_cuts || []).length > 0 && (
          <Text style={styles.hint}>Loan left {inr(loanLeftTotal(r))}</Text>
        )}
        {leaveUsed > 0 && (
          <Text style={styles.hint}>{leaveUsed} paid leave {leaveUsed === 1 ? 'day' : 'days'} used</Text>
        )}
      </View>

      <View style={styles.card}>
        <Text style={styles.cardTitle}>Days</Text>
        {days.length === 0 && <Text style={styles.hint}>No days off this month.</Text>}
        {days.map((d) => (
          <View key={d.date} style={styles.dayRow} accessible accessibilityLabel={`${dayName(d.date)}, ${dayRowLabel(d)}`}>
            <Text style={styles.dayDate}>{dayName(d.date)}</Text>
            <Text style={[styles.dayKind, (d.kind === 'off' || d.kind === 'half') && { color: Colors.primaryDark }]}>{dayRowLabel(d)}</Text>
          </View>
        ))}
        <TouchableOpacity style={styles.linkRow} onPress={() => setShowAll((v) => !v)} accessibilityRole="button">
          <Text style={styles.linkText}>{showAll ? 'Show days off only' : 'Show all days'}</Text>
        </TouchableOpacity>
      </View>

      {(r.given || []).length > 0 && (
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Given this month</Text>
          {r.given.map((g) => (
            <View key={g.id} style={styles.listRow}>
              <View style={{ flex: 1 }}>
                <Text style={styles.listMain}>{g.label}</Text>
                <Text style={styles.meta}>{shortDay(g.date)}</Text>
              </View>
              <Text style={styles.listAmount}>{inr(g.amount)}</Text>
            </View>
          ))}
        </View>
      )}

      {(r.paid || []).length > 0 && (
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Paid this month</Text>
          {r.paid.map((p) => (
            <View key={p.id} style={styles.listRow}>
              <Text style={[styles.listMain, { flex: 1 }]}>
                {[shortDay(extractShopDateKey(p.created_at)), p.method ? p.method.toUpperCase() : 'Paid'].filter(Boolean).join(' · ')}
              </Text>
              <Text style={styles.listAmount}>{inr(p.amount)}</Text>
            </View>
          ))}
        </View>
      )}
    </ScrollView>
  );
}

function ErrorBox({ text, onRetry }) {
  return (
    <View style={styles.errorBox}>
      <Text style={styles.errorBoxText}>{text}</Text>
      <TouchableOpacity style={styles.retryBtn} onPress={() => onRetry()} accessibilityRole="button">
        <Text style={styles.retryText}>Try again</Text>
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background },
  content: { padding: Spacing.md, paddingBottom: Spacing.xxl, width: '100%', maxWidth: 720, alignSelf: 'center' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: Spacing.md, backgroundColor: Colors.background },
  hint: { fontSize: FontSize.md, color: Colors.textSecondary, marginTop: Spacing.xs, marginBottom: Spacing.sm, lineHeight: 22 },
  meta: { fontSize: FontSize.sm, color: Colors.textSecondary, marginTop: 2 },
  disabled: { opacity: 0.4 },
  monthRow: { flexDirection: 'row', alignItems: 'center', marginBottom: Spacing.md },
  monthBtn: { width: 56, height: 56, alignItems: 'center', justifyContent: 'center', borderRadius: BorderRadius.md, backgroundColor: Colors.surface },
  monthLabel: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text },
  dueCard: { backgroundColor: Colors.surface, borderRadius: BorderRadius.lg, padding: Spacing.lg, marginBottom: Spacing.md, alignItems: 'center', ...Shadows.md },
  dueLabel: { fontSize: FontSize.md, color: Colors.textSecondary, fontWeight: '600' },
  dueText: { fontSize: FontSize.xxl, fontWeight: '800', textAlign: 'center', marginTop: Spacing.xs, fontVariant: ['tabular-nums'] },
  closedChip: {
    flexDirection: 'row', alignItems: 'center', gap: Spacing.xs, marginTop: Spacing.md, paddingVertical: Spacing.xs,
    paddingHorizontal: Spacing.sm, backgroundColor: Colors.surfaceAlt, borderRadius: BorderRadius.full,
  },
  closedText: { fontSize: FontSize.sm, color: Colors.textSecondary, fontWeight: '600' },
  card: { backgroundColor: Colors.surface, borderRadius: BorderRadius.md, padding: Spacing.md, marginTop: Spacing.md, ...Shadows.sm },
  cardTitle: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text, marginBottom: Spacing.sm },
  bRow: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: Spacing.xs },
  bRowTotal: { borderTopWidth: 1, borderTopColor: Colors.border, marginTop: Spacing.xs, paddingTop: Spacing.sm },
  caption: { fontSize: FontSize.sm, color: Colors.textSecondary, marginTop: 2 },
  bLabel: { fontSize: FontSize.md, color: Colors.textSecondary },
  bValue: { fontSize: FontSize.md, color: Colors.text, fontVariant: ['tabular-nums'] },
  bStrong: { fontWeight: '800', color: Colors.text },
  dayRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, minHeight: 48, paddingVertical: Spacing.sm, borderBottomWidth: 1, borderBottomColor: Colors.border },
  dayDate: { width: 104, fontSize: FontSize.md, color: Colors.text, fontWeight: '600' },
  dayKind: { flex: 1, fontSize: FontSize.md, color: Colors.textSecondary },
  linkRow: { minHeight: 48, justifyContent: 'center' },
  linkText: { fontSize: FontSize.md, color: Colors.primary, fontWeight: '700' },
  listRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, minHeight: 48, paddingVertical: Spacing.xs, borderBottomWidth: 1, borderBottomColor: Colors.border },
  listMain: { fontSize: FontSize.md, color: Colors.text },
  listAmount: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text, fontVariant: ['tabular-nums'] },
  errorBox: { backgroundColor: Colors.errorLight, borderRadius: BorderRadius.md, padding: Spacing.md, marginBottom: Spacing.md, width: '100%', maxWidth: 560 },
  errorBoxText: { fontSize: FontSize.md, color: Colors.text },
  retryBtn: { minHeight: 48, alignItems: 'center', justifyContent: 'center', marginTop: Spacing.sm, borderWidth: 2, borderColor: Colors.primary, borderRadius: BorderRadius.md, backgroundColor: Colors.surface },
  retryText: { color: Colors.primary, fontSize: FontSize.md, fontWeight: '700' },
});
