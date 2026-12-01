/* Spare bills (owner only, bills PR 2, 2026-11-30).
 *
 * Every shop day keeps a few bill numbers free. Here the owner sees them by
 * day for one shop and month, and taps one to:
 *   - link it to a sale of that day (LinkSaleSheet),
 *   - type in a paper bill (HandBillScreen),
 *   - mark it Not used, or take a link back,
 * and locks or unlocks the month. The server (routes/bill-spares.js) decides
 * everything; its refusals are shown in its own words.
 * Opened from Reports, the dashboard row, the morning reminder, and Sale
 * Details' "Paper bill" line (params { locationId, day }).
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { View, Text, StyleSheet, FlatList, TouchableOpacity, Pressable, ActivityIndicator, RefreshControl, Modal, TextInput, KeyboardAvoidingView, Platform } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { Ionicons } from '@expo/vector-icons';
import api from '../services/api';
import { useAuth } from '../context/AuthContext';
import LinkSaleSheet from '../components/bill/LinkSaleSheet';
import useSubmitGuard from '../hooks/useSubmitGuard';
import { bumpActivity } from '../hooks/useIdleLock';
import { showAlert, showConfirm } from '../utils/alert';
import { getShopTodayStr } from '../utils/datetime';
import { spareActions, spareChip, dayMon, monthLabel, monthOf, shiftMonth, monthRange, lockFor, startView, olderHint } from '../utils/spareRules';
import { Colors, FontSize, Spacing, BorderRadius, Shadows } from '../constants/theme';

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

export default function SpareBillsScreen({ navigation, route }) {
  const { user, activeLocation, locked } = useAuth();
  const guard = useSubmitGuard();
  const reqId = useRef(0);
  const today = getShopTodayStr();
  const [shops, setShops] = useState([]);
  const [locationId, setLocationId] = useState(route?.params?.locationId || null);
  const [month, setMonth] = useState(route?.params?.day ? monthOf(route.params.day) : monthOf(today));
  const [days, setDays] = useState([]);
  const [locks, setLocks] = useState([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [notice, setNotice] = useState('');
  const [sheet, setSheet] = useState(null); // { spare, step: 'menu' | 'not_used' | 'unlink' }
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [sheetError, setSheetError] = useState('');
  const [linking, setLinking] = useState(null);
  const [lockBusy, setLockBusy] = useState(false);
  const noticeTimer = useRef(null);
  const [summary, setSummary] = useState(null);
  // Opened with no day (dashboard, Reports, a reminder): start on the oldest
  // empty spare's month and shop, so it never opens on an empty month
  const [startReady, setStartReady] = useState(!!route?.params?.day);
  useEffect(() => {
    if (route?.params?.day) return;
    let live = true;
    api.getBillSpareSummary()
      .then((r) => {
        if (!live) return;
        const sum = r?.data || null;
        setSummary(sum);
        if (sum && Number(sum.open_older) > 0) {
          const v = startView(sum, today, null);
          setMonth(v.month);
          if (v.locationId) setLocationId(v.locationId);
        }
      })
      .catch(() => {})
      .finally(() => { if (live) setStartReady(true); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Opened again with a day (Sale Details' paper bill line): jump to it
  useEffect(() => {
    if (route?.params?.day) setMonth(monthOf(route.params.day));
    if (route?.params?.locationId) setLocationId(route.params.locationId);
  }, [route?.params?.day, route?.params?.locationId]);

  useEffect(() => {
    api.getLocations().then((r) => {
      const list = (r?.data?.locations || r?.data || []).filter((l) => l.type === 'shop' && l.is_active);
      setShops(list);
      setLocationId((cur) => {
        if (cur && list.some((l) => Number(l.id) === Number(cur))) return cur;
        const mine = list.find((l) => Number(l.id) === Number(activeLocation?.id));
        return (mine || list[0] || {}).id || null;
      });
    }).catch(() => setLoadError("Couldn't load the shops. Check the connection and try again."));
  }, [activeLocation?.id]);

  const load = useCallback(async (isRefresh) => {
    if (!locationId || !startReady) return;
    const id = ++reqId.current;
    if (isRefresh) setRefreshing(true); else setLoading(true);
    setLoadError('');
    try {
      const { from, to } = monthRange(month, today);
      const [sp, lk, sm] = await Promise.all([
        api.getBillSpares({ location_id: locationId, from, to }),
        api.getBillLocks(),
        api.getBillSpareSummary().catch(() => null),
      ]);
      if (id !== reqId.current) return;
      setDays(sp?.data?.days || []);
      setLocks(lk?.data || []);
      if (sm?.data) setSummary(sm.data);
    } catch (err) {
      if (id === reqId.current) setLoadError(err?.message || "Couldn't load the spare bills. Check the connection and try again.");
    } finally {
      if (id === reqId.current) { setLoading(false); setRefreshing(false); }
    }
  }, [locationId, month, today, startReady]);

  useFocusEffect(useCallback(() => { load(false); }, [load]));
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
    if (route?.params?.noticeKey && route?.params?.notice) say(route.params.notice);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route?.params?.noticeKey]);

  const lock = useMemo(() => lockFor(locks, locationId, month), [locks, locationId, month]);
  const shopName = (shops.find((l) => Number(l.id) === Number(locationId)) || {}).name || '';
  const canNext = month < monthOf(today);
  const showOlder = () => {
    const v = startView(summary, today, locationId);
    setMonth(v.month);
    if (v.locationId) setLocationId(v.locationId);
  };
  const emptyCount = useMemo(
    () => days.reduce((n, d) => n + d.spares.filter((s) => s.status === 'open').length, 0),
    [days]
  );
  const hint = olderHint(summary, { month, locationId, emptyCount, shops });

  // A locked month can still open its sales, nothing else
  const actionsFor = (spare) => (lock ? spareActions(spare).filter((k) => k === 'open_sale') : spareActions(spare));

  const openSheet = (spare) => {
    if (!actionsFor(spare).length) {
      if (lock && spareActions(spare).length) {
        showAlert(`${monthLabel(month)} is locked`, `Unlock it at the top of this screen to change ${spare.invoice_number}.`);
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

  const sendLock = async (confirm) => {
    setLockBusy(true);
    try {
      const res = await api.lockBillMonth({ location_id: locationId, month, ...(confirm ? { confirm: true } : {}) });
      const closed = Number(res?.data?.closed) || 0;
      say(`${monthLabel(month)} is locked.${closed ? ` ${closed} empty spare bill${closed === 1 ? ' was' : 's were'} marked Not used.` : ''}`);
      load(true);
    } catch (err) {
      if (err?.code === 'OPEN_SPARES' && !confirm) {
        showConfirm(`Lock ${monthLabel(month)}?`, err.message, () => sendLock(true), { confirmLabel: 'Mark Not used and lock', destructive: true });
      } else {
        showAlert('Not locked', err?.message || 'The month was not locked. Check the connection and try again.');
      }
    } finally {
      setLockBusy(false);
    }
  };

  const askLock = () => {
    showConfirm(
      `Lock ${monthLabel(month)}?`,
      `No bill dated in ${monthLabel(month)} can be made or changed at ${shopName || 'this shop'} until you unlock it.`,
      () => sendLock(false),
      { confirmLabel: 'Lock' }
    );
  };

  const unlock = async () => {
    setLockBusy(true);
    try {
      await api.unlockBillMonth(lock.id);
      say(`${monthLabel(month)} is unlocked.`);
      load(true);
    } catch (err) {
      showAlert('Not unlocked', err?.message || 'The month was not unlocked. Check the connection and try again.');
      load(true);
    } finally {
      setLockBusy(false);
    }
  };

  if (user?.role !== 'owner') {
    return <View style={styles.center}><Text style={styles.body}>Only the owner can see spare bills.</Text></View>;
  }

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
        {!canAct && actionable && lock ? <Ionicons name="lock-closed" size={18} color={Colors.textSecondary} /> : null}
      </Pressable>
    );
  };

  const header = (
    <View>
      {shops.length > 1 && (
        <View style={styles.chipRow}>
          {shops.map((l) => {
            const on = Number(l.id) === Number(locationId);
            return (
              <TouchableOpacity
                key={l.id}
                onPress={() => setLocationId(l.id)}
                style={[styles.shopChip, on && styles.shopChipOn]}
                accessibilityRole="button"
                accessibilityState={{ selected: on }}
              >
                <Text style={[styles.shopChipText, on && styles.shopChipTextOn]}>{l.name}</Text>
              </TouchableOpacity>
            );
          })}
        </View>
      )}

      <View style={styles.monthBar}>
        <TouchableOpacity onPress={() => setMonth(shiftMonth(month, -1))} style={styles.arrow} accessibilityRole="button" accessibilityLabel="Month before">
          <Ionicons name="chevron-back" size={26} color={Colors.text} />
        </TouchableOpacity>
        <Text style={styles.monthText}>{monthLabel(month)}</Text>
        <TouchableOpacity
          onPress={() => canNext && setMonth(shiftMonth(month, 1))}
          disabled={!canNext}
          style={[styles.arrow, !canNext && { opacity: 0.3 }]}
          accessibilityRole="button"
          accessibilityLabel="Month after"
          accessibilityState={{ disabled: !canNext }}
        >
          <Ionicons name="chevron-forward" size={26} color={Colors.text} />
        </TouchableOpacity>
      </View>

      {lock ? (
        <View style={styles.lockBox}>
          <Ionicons name="lock-closed" size={22} color={Colors.textSecondary} />
          <View style={{ flex: 1 }}>
            <Text style={styles.lockTitle}>{monthLabel(month)} is locked{lock.location_id == null ? ' for every shop' : ''}</Text>
            <Text style={styles.lockSub}>Bills dated in it can't be made or changed.</Text>
          </View>
          <TouchableOpacity onPress={unlock} disabled={lockBusy} style={styles.lockBtn} accessibilityRole="button" accessibilityLabel={`Unlock ${monthLabel(month)}`}>
            {lockBusy ? <ActivityIndicator color={Colors.primary} /> : <Text style={styles.lockBtnText}>Unlock</Text>}
          </TouchableOpacity>
        </View>
      ) : (
        <View style={styles.lockBox}>
          <Ionicons name="lock-open-outline" size={22} color={Colors.textSecondary} />
          <View style={{ flex: 1 }}>
            <Text style={styles.lockTitle}>
              {emptyCount ? `${emptyCount} empty spare bill${emptyCount === 1 ? '' : 's'}` : 'No empty spare bills'}
            </Text>
            <Text style={styles.lockSub}>Lock the month once the accountant has it.</Text>
          </View>
          <TouchableOpacity onPress={askLock} disabled={lockBusy || !locationId} style={styles.lockBtn} accessibilityRole="button" accessibilityLabel={`Lock ${monthLabel(month)}`}>
            {lockBusy ? <ActivityIndicator color={Colors.primary} /> : <Text style={styles.lockBtnText}>Lock month</Text>}
          </TouchableOpacity>
        </View>
      )}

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
        ListHeaderComponent={header}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => load(true)} />}
        renderItem={({ item: d }) => (
          <View style={styles.dayCard}>
            <Text style={styles.dayTitle}>{weekday(d.for_date)} {dayMon(d.for_date)}</Text>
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
              No spare bills in {monthLabel(month)}{shopName ? ` at ${shopName}` : ''}. A shop with a GSTIN keeps spare bill numbers at the end of each day it sells.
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

                {sheet.step === 'menu' && lock ? (
                  <Text style={[styles.sheetSub, { marginTop: Spacing.sm }]}>{monthLabel(month)} is locked. Unlock it to change this bill.</Text>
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

      {!!notice && (
        <View style={styles.notice} pointerEvents="none" accessibilityLiveRegion="polite">
          <Ionicons name="checkmark-circle" size={20} color={Colors.success} />
          <Text style={styles.noticeText}>{notice}</Text>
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
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.sm, marginBottom: Spacing.sm },
  shopChip: { minHeight: 44, paddingHorizontal: Spacing.md, borderRadius: BorderRadius.xl, borderWidth: 1, borderColor: Colors.border, backgroundColor: Colors.surface, justifyContent: 'center' },
  shopChipOn: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  shopChipText: { fontSize: FontSize.md, color: Colors.text, fontWeight: '600' },
  shopChipTextOn: { color: Colors.white },
  monthBar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: Spacing.sm },
  arrow: { minWidth: 48, minHeight: 48, alignItems: 'center', justifyContent: 'center' },
  monthText: { fontSize: FontSize.lg, fontWeight: '800', color: Colors.text },
  lockBox: {
    flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, backgroundColor: Colors.surface, borderRadius: BorderRadius.md,
    borderWidth: 1, borderColor: Colors.border, padding: Spacing.md, marginBottom: Spacing.md,
  },
  lockTitle: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text },
  lockSub: { fontSize: FontSize.sm, color: Colors.textSecondary, marginTop: 2 },
  hintBox: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, backgroundColor: Colors.warningLight, borderRadius: BorderRadius.md, padding: Spacing.md, marginBottom: Spacing.md },
  hintText: { flex: 1, fontSize: FontSize.md, color: Colors.text },
  lockBtn: { minHeight: 44, minWidth: 88, paddingHorizontal: Spacing.md, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.primary, alignItems: 'center', justifyContent: 'center' },
  lockBtnText: { color: Colors.primary, fontSize: FontSize.md, fontWeight: '700' },
  notice: { position: 'absolute', left: Spacing.md, right: Spacing.md, bottom: Spacing.md, maxWidth: 560, alignSelf: 'center', flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, backgroundColor: Colors.successLight, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.success, padding: Spacing.md, ...Shadows.md },
  noticeText: { flex: 1, fontSize: FontSize.md, color: Colors.text },
  dayCard: { backgroundColor: Colors.surface, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border, paddingHorizontal: Spacing.md, paddingTop: Spacing.sm, marginBottom: Spacing.sm },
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
