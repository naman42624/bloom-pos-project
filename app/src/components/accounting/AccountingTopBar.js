/* Accounting's top bar (owner only, bills PR 3, 2026-11-30): the range
 * (‹ month › or "Any dates" with two date fields), the shop (All shops or
 * one) and Lock month. Lock month shows only when the range is one whole
 * month; the screen (AccountingScreen) does the lock calls and confirms.
 *
 * Props: range { from, to }, onRange(range), locationId (null = all shops),
 * onLocation(id|null), shops, lock (the lock covering this month, or null),
 * lockBusy, lockEnabled (false while the screen is still loading: the
 * button stays, greyed, with the same label), onLock(), onUnlock(), today
 * ('YYYY-MM-DD').
 */
import React, { useEffect, useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, ActivityIndicator } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import DateTimePickerModal from '../DateTimePickerModal';
import { monthBounds, monthOfRange, rangeLabel, validRange } from '../../utils/accountingRules';
import { monthLabel, monthOf, shiftMonth, dayMon } from '../../utils/spareRules';
import { Colors, FontSize, Spacing, BorderRadius } from '../../constants/theme';

const pad = (n) => String(n).padStart(2, '0');
const toDay = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
// A local Date for a 'YYYY-MM-DD' (never parsed as UTC)
const toDate = (day) => {
  const [y, m, d] = String(day).split('-').map(Number);
  return new Date(y, m - 1, d);
};

export default function AccountingTopBar({ range, onRange, locationId, onLocation, shops = [], lock, lockBusy, lockEnabled = true, onLock, onUnlock, today }) {
  const month = monthOfRange(range);
  const base = month || monthOf(range.from);
  const canNext = base < monthOf(today);
  const [anyDates, setAnyDates] = useState(!month);
  const [draft, setDraft] = useState(range);
  const [picking, setPicking] = useState(null); // 'from' | 'to'
  const [rangeError, setRangeError] = useState('');

  // A month picked elsewhere (the hint, a reminder) closes the date fields
  useEffect(() => {
    setDraft(range);
    setRangeError('');
    if (monthOfRange(range)) setAnyDates(false);
  }, [range.from, range.to]); // eslint-disable-line react-hooks/exhaustive-deps

  const goMonth = (n) => onRange(monthBounds(shiftMonth(base, n)));

  const toggleAnyDates = () => {
    if (anyDates) {
      // Back to whole months: the month the range starts in
      setAnyDates(false);
      if (!month) onRange(monthBounds(base));
      return;
    }
    setDraft(range);
    setRangeError('');
    setAnyDates(true);
  };

  const pick = (date) => {
    const next = { ...draft, [picking]: toDay(date) };
    setPicking(null);
    setDraft(next);
    const problem = validRange(next);
    setRangeError(problem || '');
    if (!problem) onRange(next);
  };

  const lockLabel = month ? monthLabel(month) : '';

  return (
    <View>
      {shops.length > 1 && (
        <View style={styles.chipRow}>
          {[{ id: null, name: 'All shops' }, ...shops].map((l) => {
            const on = l.id == null ? locationId == null : Number(l.id) === Number(locationId);
            return (
              <TouchableOpacity
                key={l.id == null ? 'all' : l.id}
                onPress={() => onLocation(l.id == null ? null : l.id)}
                style={[styles.chip, on && styles.chipOn]}
                accessibilityRole="button"
                accessibilityState={{ selected: on }}
              >
                <Text style={[styles.chipText, on && styles.chipTextOn]}>{l.name}</Text>
              </TouchableOpacity>
            );
          })}
        </View>
      )}

      <View style={styles.monthBar}>
        <TouchableOpacity onPress={() => goMonth(-1)} style={styles.arrow} accessibilityRole="button" accessibilityLabel="Month before">
          <Ionicons name="chevron-back" size={26} color={Colors.text} />
        </TouchableOpacity>
        <Text style={styles.monthText} accessibilityRole="header">{rangeLabel(range)}</Text>
        <TouchableOpacity
          onPress={() => canNext && goMonth(1)}
          disabled={!canNext}
          style={[styles.arrow, !canNext && { opacity: 0.3 }]}
          accessibilityRole="button"
          accessibilityLabel="Month after"
          accessibilityState={{ disabled: !canNext }}
        >
          <Ionicons name="chevron-forward" size={26} color={Colors.text} />
        </TouchableOpacity>
      </View>

      <TouchableOpacity
        onPress={toggleAnyDates}
        style={[styles.chip, styles.anyDates, anyDates && styles.chipOn]}
        accessibilityRole="button"
        accessibilityState={{ selected: anyDates }}
      >
        <Ionicons name="calendar-outline" size={18} color={anyDates ? Colors.white : Colors.text} />
        <Text style={[styles.chipText, anyDates && styles.chipTextOn]}>{anyDates ? 'Whole months' : 'Any dates'}</Text>
      </TouchableOpacity>

      {anyDates && (
        <View style={styles.datesBox}>
          <View style={styles.dateRow}>
            {['from', 'to'].map((k) => (
              <TouchableOpacity
                key={k}
                onPress={() => setPicking(k)}
                style={styles.dateField}
                accessibilityRole="button"
                accessibilityLabel={`${k === 'from' ? 'From' : 'To'} ${draft[k] ? dayMon(draft[k]) : ''}`}
              >
                <Text style={styles.dateLabel}>{k === 'from' ? 'From' : 'To'}</Text>
                <Text style={styles.dateValue}>{draft[k] ? `${dayMon(draft[k])} ${draft[k].slice(0, 4)}` : 'Pick'}</Text>
              </TouchableOpacity>
            ))}
          </View>
          {!!rangeError && <Text style={styles.errorText} accessibilityLiveRegion="polite">{rangeError}</Text>}
        </View>
      )}

      {month ? (
        <View style={styles.lockBox}>
          <Ionicons name={lock ? 'lock-closed' : 'lock-open-outline'} size={22} color={Colors.textSecondary} />
          <View style={styles.lockTextWrap}>
            <Text style={styles.lockTitle}>
              {lock ? `${lockLabel} is locked${lock.location_id == null ? ' for every shop' : ''}` : `${lockLabel} is open`}
            </Text>
            <Text style={styles.lockSub}>{lock ? "Bills dated in it can't be made or changed." : 'Lock the month once the accountant has it.'}</Text>
          </View>
          <TouchableOpacity
            onPress={lock ? onUnlock : onLock}
            disabled={lockBusy || !lockEnabled}
            style={[styles.lockBtn, (lockBusy || !lockEnabled) && styles.lockBtnOff]}
            accessibilityRole="button"
            accessibilityState={{ disabled: !!lockBusy || !lockEnabled }}
          >
            {lockBusy ? <ActivityIndicator color={Colors.primary} /> : (
              <Text style={styles.lockBtnText}>{lock ? `Unlock ${lockLabel}` : 'Lock month'}</Text>
            )}
          </TouchableOpacity>
        </View>
      ) : null}

      <DateTimePickerModal
        visible={!!picking}
        mode="date"
        value={picking && draft[picking] ? toDate(draft[picking]) : toDate(today)}
        maximumDate={toDate(today)}
        title={picking === 'to' ? 'To' : 'From'}
        onConfirm={pick}
        onCancel={() => setPicking(null)}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.sm, marginBottom: Spacing.sm },
  chip: { minHeight: 44, paddingHorizontal: Spacing.md, borderRadius: BorderRadius.xl, borderWidth: 1, borderColor: Colors.border, backgroundColor: Colors.surface, justifyContent: 'center' },
  chipOn: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  chipText: { fontSize: FontSize.md, color: Colors.text, fontWeight: '600' },
  chipTextOn: { color: Colors.white },
  anyDates: { flexDirection: 'row', alignItems: 'center', gap: Spacing.xs, alignSelf: 'center', marginBottom: Spacing.sm },
  monthBar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: Spacing.xs },
  arrow: { minWidth: 48, minHeight: 48, alignItems: 'center', justifyContent: 'center' },
  monthText: { flex: 1, textAlign: 'center', fontSize: FontSize.lg, fontWeight: '800', color: Colors.text },
  datesBox: { marginBottom: Spacing.sm },
  dateRow: { flexDirection: 'row', gap: Spacing.sm },
  dateField: { flex: 1, minHeight: 56, borderWidth: 1, borderColor: Colors.border, borderRadius: BorderRadius.md, backgroundColor: Colors.surface, paddingHorizontal: Spacing.md, justifyContent: 'center' },
  dateLabel: { fontSize: FontSize.sm, color: Colors.textSecondary },
  dateValue: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text },
  errorText: { color: Colors.error, fontSize: FontSize.md, marginTop: Spacing.xs },
  lockBox: {
    flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: Spacing.sm, backgroundColor: Colors.surface, borderRadius: BorderRadius.md,
    borderWidth: 1, borderColor: Colors.border, padding: Spacing.md, marginBottom: Spacing.md,
  },
  lockTextWrap: { flex: 1, minWidth: 160 },
  lockTitle: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text },
  lockSub: { fontSize: FontSize.sm, color: Colors.textSecondary, marginTop: 2 },
  lockBtn: { minHeight: 44, minWidth: 88, paddingHorizontal: Spacing.md, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.primary, alignItems: 'center', justifyContent: 'center' },
  lockBtnOff: { opacity: 0.4 },
  lockBtnText: { color: Colors.primary, fontSize: FontSize.md, fontWeight: '700' },
});
