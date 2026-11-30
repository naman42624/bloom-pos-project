/* Spare bills panel: the Spares tab of Accounting (owner only, bills PR 2,
 * moved into Accounting in PR 3, 2026-11-30).
 *
 * Every shop day keeps a few bill numbers free. Here the owner sees them by
 * day for the range and shop the Accounting top bar picked (shop null = all
 * shops), and taps one to:
 *   - link it to a sale of that day (LinkSaleSheet),
 *   - type in a paper bill (HandBillScreen),
 *   - mark it Not used, or take a link back.
 * Lock month lives in the top bar (AccountingScreen); this panel gets the
 * locks from it and only reads them. The server (routes/bill-spares.js)
 * decides everything; its refusals are shown in its own words.
 *
 * Props: from, to, locationId (null = all shops), shops, locks, reloadKey
 * (bumped after a lock change), onRefresh (reload the locks), onJump({ month,
 * locationId }) for the older-spares hint, notice { text, key } (from the
 * paper-bill form), header (the top bar and tabs, scrolled with the list),
 * initialDay (marked).
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { View, Text, StyleSheet, FlatList, TouchableOpacity, Pressable, ActivityIndicator, RefreshControl, Modal, TextInput, KeyboardAvoidingView, Platform } from 'react-native';
import { useFocusEffect, useNavigation } from '@react-navigation/native';
import { Ionicons } from '@expo/vector-icons';
import api from '../../services/api';
import { useAuth } from '../../context/AuthContext';
import LinkSaleSheet from '../bill/LinkSaleSheet';
import useSubmitGuard from '../../hooks/useSubmitGuard';
import { bumpActivity } from '../../hooks/useIdleLock';
import { showAlert } from '../../utils/alert';
import { getShopTodayStr } from '../../utils/datetime';
import { spareActions, spareChip, dayMon, monthLabel, monthOf, lockFor, olderHint } from '../../utils/spareRules';
import { rangeLabel, monthOfRange } from '../../utils/accountingRules';
import { Colors, FontSize, Spacing, BorderRadius, Shadows } from '../../constants/theme';

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const weekday = (day) => {
  const [y, m, d] = String(day).split('-').map(Number);
  return WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
};

const ACTION_LABELS = {
  link: { label: 'Link a sale from that day', icon: 'link-outline' },
  hand: { label: 'Type in a paper bill', icon: 'create-outline' },
  open_sale: { label: 'Open the sale', icon: 'receipt-outline' },
  edit_hand: { label: 'Change the paper bill', icon: 'create-outline' },
  unlink: { label: 'Take the number back', icon: 'arrow-undo-outline' },
  not_used: { label: 'Mark Not used', icon: 'close-circle-outline' },
};

const TONES = {
  empty: { bg: Colors.warningLight, fg: '#92400E', icon: 'ellipse-outline' },
  used: { bg: Colors.successLight, fg: '#1B5E20', icon: 'checkmark-circle' },
  not_used: { bg: Colors.surfaceAlt, fg: Colors.textSecondary, icon: 'remove-circle-outline' },
};

export default function SpareBillsPanel({ from, to, locationId, shops = [], locks = [], reloadKey = 0, onRefresh, onJump, notice, header = null, initialDay = null }) {
  const navigation = useNavigation();
  const { locked } = useAuth();
  const guard = useSubmitGuard();
  const reqId = useRef(0);
  const today = getShopTodayStr();
  const [days, setDays] = useState([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [notice_, setNotice] = useState('');
  const [sheet, setSheet] = useState(null); // { spare, step: 'menu' | 'not_used' | 'unlink' }
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [sheetError, setSheetError] = useState('');
  const [linking, setLinking] = useState(null);
  const noticeTimer = useRef(null);
  const [summary, setSummary] = useState(null);
  // The range on screen: a whole month ('2026-11') or any dates (null)
  const month = monthOfRange({ from, to });
  const label = rangeLabel({ from, to });

  const load = useCallback(async (isRefresh) => {
    if (!from || !to) return;
    const id = ++reqId.current;
    if (isRefresh) setRefreshing(true); else setLoading(true);
    setLoadError('');
    try {
      // Never ask past today (same as PR 2's month range)
      const params = { from, to: to > today ? today : to };
      if (locationId != null) params.location_id = locationId;
      const [sp, sm] = await Promise.all([
        api.getBillSpares(params),
        api.getBillSpareSummary().catch(() => null),
        isRefresh && onRefresh ? Promise.resolve(onRefresh()).catch(() => null) : null,
      ]);
      if (id !== reqId.current) return;
      setDays(sp?.data?.days || []);
      if (sm?.data) setSummary(sm.data);
    } catch (err) {
      if (id === reqId.current) setLoadError(err?.message || "Couldn't load the spare bills. Check the connection and try again.");
    } finally {
      if (id === reqId.current) { setLoading(false); setRefreshing(false); }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locationId, from, to, today]);

  useFocusEffect(useCallback(() => { load(false); }, [load]));
  // A lock change in the top bar can mark spares Not used: load again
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
  useEffect(() => () => { if (noticeTimer.current) clearTimeout(noticeTimer.current); }, []);

  const say = (text) => {
    setNotice(text);
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(''), 5000);
  };

  // Back from the paper-bill form with what it saved
  useEffect(() => {
    if (notice?.key && notice?.text) say(notice.text);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [notice?.key]);

  // Each spare's own lock: its shop's or the all-shops one, for its month
  const lockOf = useCallback((spare) => lockFor(locks, spare.location_id, monthOf(spare.for_date)), [locks]);
  const shopName = locationId == null ? '' : (shops.find((l) => Number(l.id) === Number(locationId)) || {}).name || '';
  const showOlder = () => {
    if (!summary || !summary.oldest || !onJump) return;
    onJump({
      month: monthOf(summary.oldest),
      locationId: summary.oldest_location_id != null ? Number(summary.oldest_location_id) : locationId,
    });
  };
  const emptyCount = useMemo(
    () => days.reduce((n, d) => n + d.spares.filter((s) => s.status === 'open').length, 0),
    [days]
  );
  // All shops matches any shop; any dates holding the oldest count as its month
  const oldestInView = summary && summary.oldest && summary.oldest >= from && summary.oldest <= to;
  const hint = olderHint(summary, {
    month: month || (oldestInView ? monthOf(summary.oldest) : monthOf(from)),
    locationId: locationId == null && summary ? summary.oldest_location_id : locationId,
    emptyCount,
    shops,
  });

  // A locked month can still open its sales, nothing else
  const actionsFor = (spare) => (lockOf(spare) ? spareActions(spare).filter((k) => k === 'open_sale') : spareActions(spare));

  const openSheet = (spare) => {
    if (!actionsFor(spare).length) {
      if (lockOf(spare) && spareActions(spare).length) {
        const m = monthLabel(monthOf(spare.for_date));
        showAlert(`${m} is locked`, `Unlock it at the top of Accounting to change ${spare.invoice_number}.`);
      }
      return;
    }
    setNote('');
    setSheetError('');
    setSheet({ spare, step: 'menu' });
  };
  const closeSheet = () => { if (!busy) setSheet(null); };

  const doAction = (key) => {
    const spare = sheet.spare;
    if (key === 'link') { setSheet(null); setLinking(spare); return; }
    if (key === 'hand' || key === 'edit_hand') {
      setSheet(null);
      navigation.navigate('HandBill', { spare, saleId: key === 'edit_hand' ? spare.sale_id : null });
      return;
    }
    if (key === 'open_sale') { setSheet(null); navigation.navigate('SaleDetail', { saleId: spare.sale_id }); return; }
    setSheetError('');
    setSheet({ spare, step: key });
  };

  const confirmStep = guard(async () => {
    const { spare, step } = sheet;
    setBusy(true);
    setSheetError('');
    try {
      if (step === 'not_used') {
        await api.markSpareNotUsed(spare.id, note.trim());
        say(`${spare.invoice_number} is marked Not used.`);
      } else if (step === 'unlink') {
        await api.unlinkSpare(spare.id);
        say(`${spare.invoice_number} is empty again.`);
      }
      setSheet(null);
      load(true);
    } catch (err) {
      setSheetError(err?.message || 'That did not work. Check the connection and try again.');
    } finally {
      setBusy(false);
    }
  });

  const renderSpare = (s) => {
    const chip = spareChip(s);
    const tone = TONES[chip.tone];
    const actionable = spareActions(s).length > 0;
    const canAct = actionsFor(s).length > 0;
    return (
      <Pressable
        key={s.id}
        onPress={() => openSheet(s)}
        disabled={!actionable}
        accessibilityRole="button"
        accessibilityLabel={`${s.invoice_number}, ${chip.label}`}
        accessibilityState={{ disabled: !actionable }}
        style={({ pressed }) => [styles.spareRow, pressed && { opacity: 0.6 }]}
      >
        <View style={styles.spareLeft}>
          <Text style={styles.spareNo}>{s.invoice_number}</Text>
          {s.status === 'used' && s.entry_mode === 'spare' ? <Text style={styles.spareSub}>Paper bill</Text> : null}
          {s.status === 'used' && s.entry_mode !== 'spare' && s.sale_number ? <Text style={styles.spareSub}>{s.sale_number}</Text> : null}
          {s.status === 'not_used' && s.note ? <Text style={styles.spareSub}>{s.note}</Text> : null}
        </View>
        <View style={styles.chipWrap}>
          <View style={[styles.chip, { backgroundColor: tone.bg }]}>
            <Ionicons name={tone.icon} size={16} color={tone.fg} />
            <Text style={[styles.chipText, { color: tone.fg }]}>{chip.label}</Text>
          </View>
        </View>
        {canAct ? <Ionicons name="chevron-forward" size={20} color={Colors.textSecondary} /> : null}
        {!canAct && actionable && lockOf(s) ? <Ionicons name="lock-closed" size={18} color={Colors.textSecondary} /> : null}
      </Pressable>
    );
  };

  const listHeader = (
    <View>
      {header}

      {!loading && !loadError ? (
        <Text style={styles.countText}>
          {emptyCount ? `${emptyCount} empty spare bill${emptyCount === 1 ? '' : 's'}` : 'No empty spare bills'} in {label}
        </Text>
      ) : null}

      {!loading && !loadError && hint ? (
        <View style={styles.hintBox}>
          <Ionicons name="information-circle-outline" size={22} color={Colors.textSecondary} />
          <Text style={styles.hintText}>{hint}</Text>
          <TouchableOpacity onPress={showOlder} style={styles.lockBtn} accessibilityRole="button" accessibilityLabel="Show the oldest empty spare bills">
            <Text style={styles.lockBtnText}>Show them</Text>
          </TouchableOpacity>
        </View>
      ) : null}

    </View>
  );

  const sheetSpare = sheet?.spare;
  const isPaper = sheetSpare && sheetSpare.status === 'used' && sheetSpare.entry_mode === 'spare';

  return (
    <View style={styles.container}>
      <FlatList
        data={loading || loadError ? [] : days}
        keyExtractor={(d) => `${d.for_date}|${d.location_id}`}
        contentContainerStyle={styles.content}
        ListHeaderComponent={listHeader}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => load(true)} />}
        renderItem={({ item: d }) => (
          <View style={[styles.dayCard, initialDay && d.for_date === initialDay && styles.dayCardMarked]}>
            <Text style={styles.dayTitle}>
              {weekday(d.for_date)} {dayMon(d.for_date)}{locationId == null && d.location_name ? ` · ${d.location_name}` : ''}
            </Text>
            {d.spares.map((s) => renderSpare({ ...s, for_date: d.for_date, location_id: d.location_id }))}
          </View>
        )}
        ListEmptyComponent={
          loading ? (
            <ActivityIndicator size="large" color={Colors.primary} style={{ marginTop: Spacing.xl }} />
          ) : loadError ? (
            <View style={styles.center}>
              <Text style={styles.body}>{loadError}</Text>
              <TouchableOpacity onPress={() => load(false)} style={styles.retry} accessibilityRole="button">
                <Text style={styles.retryText}>Try again</Text>
              </TouchableOpacity>
            </View>
          ) : (
            <Text style={styles.empty}>
              No spare bills in {label}{shopName ? ` at ${shopName}` : ''}. A shop with a GSTIN keeps spare bill numbers at the end of each day it sells.
            </Text>
          )
        }
      />

      <Modal visible={!!sheet} transparent animationType="slide" onRequestClose={closeSheet}>
        <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={styles.backdrop}>
          <View onTouchStart={bumpActivity} style={styles.sheet}>
            {sheetSpare && (
              <View>
                <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.sheetTitle}>{sheetSpare.invoice_number}</Text>
                    <Text style={styles.sheetSub}>{dayMon(sheetSpare.for_date)} · {spareChip(sheetSpare).label}</Text>
                  </View>
                  <TouchableOpacity onPress={closeSheet} accessibilityRole="button" accessibilityLabel="Close" style={styles.closeBtn}>
                    <Ionicons name="close" size={26} color={Colors.textSecondary} />
                  </TouchableOpacity>
                </View>

                {sheet.step === 'menu' && lockOf(sheetSpare) ? (
                  <Text style={[styles.sheetSub, { marginTop: Spacing.sm }]}>{monthLabel(monthOf(sheetSpare.for_date))} is locked. Unlock it at the top of Accounting to change this bill.</Text>
                ) : null}
                {sheet.step === 'menu' && actionsFor(sheetSpare).map((key) => {
                  const a = ACTION_LABELS[key];
                  const danger = key === 'not_used' || key === 'unlink';
                  return (
                    <TouchableOpacity
                      key={key}
                      onPress={() => doAction(key)}
                      style={[styles.actionBtn, danger && styles.actionBtnDanger]}
                      accessibilityRole="button"
                    >
                      <Ionicons name={a.icon} size={22} color={danger ? Colors.error : Colors.primary} />
                      <Text style={[styles.actionText, danger && { color: Colors.error }]}>{a.label}</Text>
                    </TouchableOpacity>
                  );
                })}

                {sheet.step !== 'menu' && (
                  <View>
                    <Text style={styles.confirmText}>
                      {sheet.step === 'unlink'
                        ? `${sheetSpare.invoice_number} comes off ${sheetSpare.sale_number || 'the sale'} and is empty again. The sale keeps no bill.`
                        : isPaper
                          ? `The paper bill is cancelled and ${sheetSpare.invoice_number} stays in the series as Not used. Any money booked at close goes back to it.`
                          : `${sheetSpare.invoice_number} stays in the series as Not used. It can't be filled after this.`}
                    </Text>
                    {sheet.step === 'not_used' && (
                      <>
                        <Text style={styles.label}>Reason</Text>
                        <TextInput
                          style={styles.input} value={note} onChangeText={setNote}
                          placeholder="Optional, like: No sale that day" placeholderTextColor={Colors.textLight}
                          accessibilityLabel="Reason it was not used" maxLength={500}
                        />
                      </>
                    )}
                    {!!sheetError && (
                      <View style={styles.errorBox} accessibilityLiveRegion="polite">
                        <Text style={styles.errorText}>{sheetError}</Text>
                      </View>
                    )}
                    <TouchableOpacity
                      onPress={confirmStep}
                      disabled={busy}
                      style={[styles.dangerBtn, busy && { opacity: 0.7 }]}
                      accessibilityRole="button"
                      accessibilityState={{ disabled: busy }}
                    >
                      {busy ? <ActivityIndicator color={Colors.white} /> : (
                        <Text style={styles.dangerBtnText}>{sheet.step === 'unlink' ? 'Take the number back' : 'Mark Not used'}</Text>
                      )}
                    </TouchableOpacity>
                    <TouchableOpacity onPress={() => setSheet({ spare: sheetSpare, step: 'menu' })} disabled={busy} style={styles.backBtn} accessibilityRole="button">
                      <Text style={styles.backBtnText}>Go back</Text>
                    </TouchableOpacity>
                  </View>
                )}
              </View>
            )}
          </View>
        </KeyboardAvoidingView>
      </Modal>

      <LinkSaleSheet
        visible={!!linking}
        spare={linking}
        onClose={() => setLinking(null)}
        onDone={(r) => {
          const no = linking?.invoice_number;
          setLinking(null);
          say(`Bill no. ${r?.invoice_number || no} is on ${r?.sale_number || 'the sale'}.`);
          load(true);
        }}
      />

      {!!notice_ && (
        <View style={styles.notice} pointerEvents="none" accessibilityLiveRegion="polite">
          <Ionicons name="checkmark-circle" size={20} color={Colors.success} />
          <Text style={styles.noticeText}>{notice_}</Text>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background },
  content: { padding: Spacing.md, paddingBottom: Spacing.xxl, width: '100%', maxWidth: 800, alignSelf: 'center' },
  center: { alignItems: 'center', justifyContent: 'center', padding: Spacing.lg },
  body: { fontSize: FontSize.md, color: Colors.text, textAlign: 'center' },
  empty: { fontSize: FontSize.md, color: Colors.textSecondary, textAlign: 'center', marginTop: Spacing.lg, lineHeight: 22 },
  retry: { minHeight: 48, justifyContent: 'center', paddingHorizontal: Spacing.lg, marginTop: Spacing.sm },
  retryText: { color: Colors.primary, fontSize: FontSize.md, fontWeight: '700' },
  hintBox: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, backgroundColor: Colors.warningLight, borderRadius: BorderRadius.md, padding: Spacing.md, marginBottom: Spacing.md },
  hintText: { flex: 1, fontSize: FontSize.md, color: Colors.text },
  lockBtn: { minHeight: 44, minWidth: 88, paddingHorizontal: Spacing.md, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.primary, alignItems: 'center', justifyContent: 'center' },
  lockBtnText: { color: Colors.primary, fontSize: FontSize.md, fontWeight: '700' },
  notice: { position: 'absolute', left: Spacing.md, right: Spacing.md, bottom: Spacing.md, maxWidth: 560, alignSelf: 'center', flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, backgroundColor: Colors.successLight, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.success, padding: Spacing.md, ...Shadows.md },
  noticeText: { flex: 1, fontSize: FontSize.md, color: Colors.text },
  dayCard: { backgroundColor: Colors.surface, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border, paddingHorizontal: Spacing.md, paddingTop: Spacing.sm, marginBottom: Spacing.sm },
  dayCardMarked: { borderColor: Colors.primary, borderWidth: 2 },
  countText: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text, marginBottom: Spacing.sm },
  dayTitle: { fontSize: FontSize.md, fontWeight: '800', color: Colors.text, paddingVertical: Spacing.xs },
  spareRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, minHeight: 60, borderTopWidth: 1, borderTopColor: Colors.border, paddingVertical: Spacing.sm },
  spareNo: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text, fontVariant: ['tabular-nums'] },
  spareSub: { fontSize: FontSize.sm, color: Colors.textSecondary, marginTop: 2 },
  spareLeft: { flexShrink: 0 },
  chipWrap: { flex: 1, alignItems: 'flex-end' },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 4, borderRadius: BorderRadius.xl, paddingHorizontal: Spacing.sm, paddingVertical: Spacing.xs, maxWidth: '100%' },
  chipText: { fontSize: FontSize.sm, fontWeight: '700', flexShrink: 1 },
  backdrop: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.4)' },
  sheet: {
    backgroundColor: Colors.surface, borderTopLeftRadius: BorderRadius.lg, borderTopRightRadius: BorderRadius.lg,
    padding: Spacing.lg, paddingBottom: Spacing.xl, width: '100%', maxWidth: 560, alignSelf: 'center',
  },
  sheetTitle: { fontSize: FontSize.lg, fontWeight: '800', color: Colors.text },
  sheetSub: { fontSize: FontSize.md, color: Colors.textSecondary, marginTop: 2 },
  closeBtn: { minWidth: 44, minHeight: 44, alignItems: 'flex-end', justifyContent: 'center' },
  actionBtn: {
    flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, minHeight: 56, paddingHorizontal: Spacing.md, marginTop: Spacing.sm,
    borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.primary,
  },
  actionBtnDanger: { borderColor: Colors.error, marginTop: Spacing.lg },
  actionText: { fontSize: FontSize.md, fontWeight: '700', color: Colors.primary },
  confirmText: { fontSize: FontSize.md, color: Colors.text, marginTop: Spacing.md, lineHeight: 22 },
  label: { fontSize: FontSize.sm, color: Colors.textSecondary, marginTop: Spacing.md, marginBottom: 4 },
  input: {
    minHeight: 52, borderWidth: 1, borderColor: Colors.border, borderRadius: BorderRadius.md,
    paddingHorizontal: Spacing.md, fontSize: FontSize.md, color: Colors.text, backgroundColor: Colors.surface,
  },
  errorBox: { backgroundColor: Colors.errorLight, padding: Spacing.md, borderRadius: BorderRadius.md, marginTop: Spacing.md },
  errorText: { color: Colors.error, fontSize: FontSize.md },
  dangerBtn: { marginTop: Spacing.lg, minHeight: 56, borderRadius: BorderRadius.md, alignItems: 'center', justifyContent: 'center', backgroundColor: Colors.error },
  dangerBtnText: { color: Colors.white, fontSize: FontSize.lg, fontWeight: '800' },
  backBtn: { minHeight: 48, alignItems: 'center', justifyContent: 'center', marginTop: Spacing.sm },
  backBtnText: { color: Colors.textSecondary, fontSize: FontSize.md, fontWeight: '700' },
});
