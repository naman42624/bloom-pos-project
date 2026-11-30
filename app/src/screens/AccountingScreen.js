/* Accounting (owner only, bills PR 3, 2026-11-30).
 *
 * One place for the accountant's month: a top bar (range, shop, Lock month)
 * and three tabs — Bills, Spares (PR 2's Spare bills, moved in) and Summary.
 * Bills (every number in the range) and Summary (the figures) are their
 * own components; a tap on an empty spare in Bills opens its sheet on Spares.
 *
 * Route params: { tab?: 'bills'|'spares'|'summary', day?, locationId?,
 * notice?, noticeKey? }.
 *   - none: Bills, this month, the active shop;
 *   - tab 'spares' with no day or shop: the oldest empty spare's month and
 *     shop (PR 2's start), else this month;
 *   - day / locationId: that day's month, that shop.
 * The old SpareBills route replaces itself with this one (tab 'spares').
 *
 * Under the top bar, on every tab: "Excel for accountant" and "All bills as
 * PDF" (utils/accountingFiles.js), for the range and shop picked above.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { View, Text, StyleSheet, ScrollView, TouchableOpacity, ActivityIndicator, RefreshControl, Platform } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { Ionicons } from '@expo/vector-icons';
import api from '../services/api';
import { useAuth } from '../context/AuthContext';
import AccountingTopBar from '../components/accounting/AccountingTopBar';
import SpareBillsPanel from '../components/accounting/SpareBillsPanel';
import BillsTab from '../components/accounting/BillsTab';
import SummaryTab from '../components/accounting/SummaryTab';
import { showAlert, showConfirm } from '../utils/alert';
import { getShopTodayStr } from '../utils/datetime';
import { monthLabel, monthOf, lockFor, startView } from '../utils/spareRules';
import { monthBounds, monthOfRange, canLock, validRange, rangeLabel, excelFileName } from '../utils/accountingRules';
import {
  downloadExcel, openPrintWindow, printInWindow, shareBillsPdf, fetchAllBills, buildBillsPdfHtml,
  isBigRange, bigRangeMessage, pdfFileTitle, FILE_ERROR, PRINT_HINT, POPUP_BLOCKED,
} from '../utils/accountingFiles';
import useSubmitGuard from '../hooks/useSubmitGuard';
import { Colors, FontSize, Spacing, BorderRadius, Shadows } from '../constants/theme';

const TABS = [
  { key: 'bills', label: 'Bills' },
  { key: 'spares', label: 'Spares' },
  { key: 'summary', label: 'Summary' },
];
const tabOf = (t) => (TABS.some((x) => x.key === t) ? t : 'bills');

export default function AccountingScreen({ route }) {
  const { user, activeLocation } = useAuth();
  const today = getShopTodayStr();
  const p = route?.params || {};
  const [tab, setTab] = useState(tabOf(p.tab));
  const [range, setRange] = useState(() => monthBounds(monthOf(p.day || today)));
  // undefined = not picked yet (waits for the shops); null = all shops
  const [locationId, setLocationId] = useState(p.locationId != null ? Number(p.locationId) : undefined);
  const [shops, setShops] = useState([]);
  const [shopsError, setShopsError] = useState('');
  const [locks, setLocks] = useState([]);
  const [locksLoaded, setLocksLoaded] = useState(false);
  const [shopsLoading, setShopsLoading] = useState(false);
  const [lockBusy, setLockBusy] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  // An empty spare tapped on the Bills tab: { id, day } until its sheet opens
  const [openSpare, setOpenSpare] = useState(null);
  const [billsFilter, setBillsFilter] = useState({ q: '', kind: '' });
  const [notice, setNotice] = useState('');
  const noticeTimer = useRef(null);
  // PR 2's start: wait for where the oldest empty spare is before listing
  const wantsOldest = (q) => tabOf(q.tab) === 'spares' && !q.day && q.locationId == null;
  const [startReady, setStartReady] = useState(!wantsOldest(p));
  const startReq = useRef(0);
  // The two downloads: 'excel' | 'pdf' while one is being made
  const [fileBusy, setFileBusy] = useState(null);
  const guardFile = useSubmitGuard();

  const startOnOldest = useCallback(() => {
    const id = ++startReq.current;
    setStartReady(false);
    api.getBillSpareSummary()
      .then((r) => {
        if (id !== startReq.current) return;
        const sum = r?.data || null;
        if (sum && Number(sum.open_older) > 0) {
          const v = startView(sum, today, null);
          setRange(monthBounds(v.month));
          if (v.locationId) setLocationId(v.locationId);
        }
      })
      .catch(() => {})
      .finally(() => { if (id === startReq.current) setStartReady(true); });
  }, [today]);

  // Opened (or opened again) with params: go where they say
  const tabRef = useRef(tab);
  tabRef.current = tab;
  const firstParams = useRef(true);
  useEffect(() => {
    const first = firstParams.current;
    firstParams.current = false;
    if (first) {
      if (wantsOldest(p)) startOnOldest();
      return;
    }
    const wasSpares = tabRef.current === 'spares';
    if (p.tab) setTab(tabOf(p.tab));
    if (p.day) setRange(monthBounds(monthOf(p.day)));
    if (p.locationId != null) setLocationId(Number(p.locationId));
    // Back from the paper-bill form (already on Spares) never jumps away
    if (wantsOldest(p) && !wasSpares) startOnOldest();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.tab, p.day, p.locationId]);

  // The shop list. If it fails, the shop stays not picked (never All
  // shops by accident) and Lock month stays off until it loads.
  const loadShops = useCallback(async () => {
    setShopsLoading(true);
    try {
      const r = await api.getLocations();
      const list = (r?.data?.locations || r?.data || []).filter((l) => l.type === 'shop' && l.is_active);
      setShops(list);
      setShopsError('');
      setLocationId((cur) => {
        if (cur === null) return null;
        if (cur != null && list.some((l) => Number(l.id) === Number(cur))) return cur;
        const mine = list.find((l) => Number(l.id) === Number(activeLocation?.id));
        return (mine || list[0] || {}).id ?? null;
      });
    } catch (e) {
      setShopsError("Couldn't load the shops. Pull down or tap Try again.");
    } finally {
      setShopsLoading(false);
    }
  }, [activeLocation?.id]);
  useEffect(() => { loadShops(); }, [loadShops]);

  const loadLocks = useCallback(async () => {
    try {
      const lk = await api.getBillLocks();
      setLocks(lk?.data || []);
      setLocksLoaded(true);
    } catch (e) { /* the lock row keeps what it had */ }
  }, []);
  useFocusEffect(useCallback(() => { loadLocks(); }, [loadLocks]));
  useEffect(() => () => { if (noticeTimer.current) clearTimeout(noticeTimer.current); }, []);

  // The one toast on this screen; the Spares panel uses it too
  const say = useCallback((text) => {
    setNotice(text);
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(''), 5000);
  }, []);

  // Back from the paper-bill form with what it saved
  useEffect(() => {
    if (p.noticeKey && p.notice) say(p.notice);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.noticeKey]);

  // ─── Lock month (moved from PR 2's Spare bills screen) ───────
  const month = monthOfRange(range);
  const lock = useMemo(() => (month && locationId !== undefined ? lockFor(locks, locationId, month) : null), [locks, locationId, month]);
  const shopName = locationId == null ? '' : (shops.find((l) => Number(l.id) === Number(locationId)) || {}).name || '';
  // Locks are fetched once here; the panel reloads only its spares
  const afterLockChange = () => { loadLocks(); setReloadKey((k) => k + 1); };
  const lockEnabled = canLock({ locationId, shopsLoaded: shops.length > 0, startReady, locksLoaded, range });

  const sendLock = async (confirm) => {
    setLockBusy(true);
    try {
      const res = await api.lockBillMonth({ location_id: locationId, month, ...(confirm ? { confirm: true } : {}) });
      const closed = Number(res?.data?.closed) || 0;
      say(`${monthLabel(month)} is locked.${closed ? ` ${closed} empty spare bill${closed === 1 ? ' was' : 's were'} marked Not used.` : ''}`);
      afterLockChange();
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
    if (!lockEnabled) return;
    showConfirm(
      `Lock ${monthLabel(month)}?`,
      `No bill dated in ${monthLabel(month)} can be made or changed at ${locationId == null ? 'any shop' : shopName || 'this shop'} until you unlock it.`,
      () => sendLock(false),
      { confirmLabel: 'Lock' }
    );
  };

  const unlock = async () => {
    if (!lockEnabled || !lock) return;
    setLockBusy(true);
    try {
      await api.unlockBillMonth(lock.id);
      say(`${monthLabel(month)} is unlocked.`);
      afterLockChange();
    } catch (err) {
      showAlert('Not unlocked', err?.message || 'The month was not unlocked. Check the connection and try again.');
      afterLockChange();
    } finally {
      setLockBusy(false);
    }
  };

  // ─── The two downloads ───────────────────────────────────────
  const filesOn = locationId !== undefined && !validRange(range);
  // A failed request: the server's plain words, or the "check the internet" copy
  const fileMessage = (err) => (err && err.status !== 0 && err.message) || FILE_ERROR;

  const makeExcel = async () => {
    if (!filesOn) return;
    setFileBusy('excel');
    try {
      const fileName = excelFileName({ shopName, locationId, from: range.from, to: range.to });
      await downloadExcel({
        url: api.accountingExportUrl({ from: range.from, to: range.to, location_id: locationId }),
        token: api.getAuthToken(),
        fileName,
      });
      if (Platform.OS === 'web') say(`Excel saved to your downloads: ${fileName}`);
    } catch (err) {
      showAlert('Excel for accountant', err?.message || FILE_ERROR);
    } finally {
      setFileBusy(null);
    }
  };

  const makePdf = async () => {
    if (!filesOn) return;
    const web = Platform.OS === 'web';
    // On web the window opens inside the tap, before any await, or it is blocked
    let win = web ? openPrintWindow() : null;
    if (web && !win) {
      showAlert('All bills as PDF', POPUP_BLOCKED);
      return;
    }
    if (web) say(PRINT_HINT);
    setFileBusy('pdf');
    const q = { from: range.from, to: range.to, location_id: locationId };
    const label = rangeLabel(range);
    const shop = shopName;
    // A big range asks first. On web the window is shut while asking and
    // opened again by the Go ahead tap.
    const askBig = (total) => new Promise((resolve) => {
      if (win) { win.close(); win = null; }
      showConfirm('All bills as PDF', bigRangeMessage(total), () => {
        if (web) {
          win = openPrintWindow();
          if (!win) { showAlert('All bills as PDF', POPUP_BLOCKED); resolve(false); return; }
          say(PRINT_HINT);
        }
        resolve(true);
      }, { confirmLabel: 'Go ahead', onCancel: () => resolve(false) });
    });
    try {
      const all = await fetchAllBills(
        async (offset, limit) => (await api.getAccountingBills({ ...q, offset, limit }))?.data || {},
        { onFirst: (total) => (isBigRange(total) ? askBig(total) : true) },
      );
      if (!all) return;
      const html = buildBillsPdfHtml({
        items: all.items, notUsed: all.notUsed, rangeLabel: label, shopName: shop, locationId,
        title: pdfFileTitle({ shopName: shop, locationId, from: q.from, to: q.to }),
      });
      if (web) printInWindow(win, html);
      else await shareBillsPdf(html);
    } catch (err) {
      if (win && !win.closed) win.close();
      showAlert('All bills as PDF', fileMessage(err));
    } finally {
      setFileBusy(null);
    }
  };

  if (user?.role !== 'owner') {
    return <View style={styles.center}><Text style={styles.body}>Only the owner can see Accounting.</Text></View>;
  }

  const header = (
    <View>
      {!!shopsError && (
        <View style={styles.errorBox} accessibilityLiveRegion="polite">
          <Text style={styles.errorText}>{shopsError}</Text>
          <TouchableOpacity onPress={loadShops} disabled={shopsLoading} style={styles.retryBtn} accessibilityRole="button">
            {shopsLoading ? <ActivityIndicator color={Colors.primary} /> : <Text style={styles.retryText}>Try again</Text>}
          </TouchableOpacity>
        </View>
      )}
      <AccountingTopBar
        range={range}
        onRange={setRange}
        locationId={locationId}
        onLocation={setLocationId}
        shops={shops}
        lock={lock}
        lockBusy={lockBusy}
        lockEnabled={lockEnabled}
        onLock={askLock}
        onUnlock={unlock}
        today={today}
      />
      <View style={styles.files}>
        {[
          { key: 'excel', label: 'Excel for accountant', icon: 'grid-outline', run: makeExcel },
          { key: 'pdf', label: 'All bills as PDF', icon: 'document-text-outline', run: makePdf },
        ].map((b) => {
          const busy = fileBusy === b.key;
          const off = !filesOn || !!fileBusy;
          return (
            <TouchableOpacity
              key={b.key}
              onPress={guardFile(b.run)}
              disabled={off}
              style={[styles.fileBtn, off && !busy && styles.fileBtnOff]}
              accessibilityRole="button"
              accessibilityLabel={busy ? `${b.label}: making the file` : b.label}
              accessibilityState={{ disabled: off, busy }}
            >
              {busy ? <ActivityIndicator color={Colors.primary} /> : <Ionicons name={b.icon} size={22} color={Colors.primary} />}
              <Text style={styles.fileBtnText}>{busy ? 'Making the file…' : b.label}</Text>
            </TouchableOpacity>
          );
        })}
      </View>
      <View style={styles.tabs} accessibilityRole="tablist">
        {TABS.map((t) => {
          const on = t.key === tab;
          return (
            <TouchableOpacity
              key={t.key}
              onPress={() => setTab(t.key)}
              style={[styles.tab, on && styles.tabOn]}
              accessibilityRole="tab"
              accessibilityState={{ selected: on }}
            >
              <Text style={[styles.tabText, on && styles.tabTextOn]}>{t.label}</Text>
            </TouchableOpacity>
          );
        })}
      </View>
    </View>
  );

  const ready = startReady && locationId !== undefined;

  return (
    <View style={styles.container}>
      {tab === 'spares' && ready ? (
        <SpareBillsPanel
          from={range.from}
          to={range.to}
          locationId={locationId}
          shops={shops}
          locks={locks}
          reloadKey={reloadKey}
          onRefresh={loadLocks}
          onJump={({ month: m, locationId: loc }) => {
            setRange(monthBounds(m));
            if (loc != null) setLocationId(loc);
          }}
          say={say}
          header={header}
          initialDay={openSpare?.day || p.day || null}
          openSpareId={openSpare?.id ?? null}
          onSpareOpened={() => setOpenSpare(null)}
        />
      ) : tab === 'bills' && ready ? (
        <BillsTab
          from={range.from}
          to={range.to}
          locationId={locationId}
          reloadKey={reloadKey}
          header={header}
          onRefresh={loadLocks}
          filter={billsFilter}
          onFilter={setBillsFilter}
          onOpenSpare={(row) => { setOpenSpare({ id: row.spare_id, day: row.day }); setTab('spares'); }}
        />
      ) : tab === 'summary' && ready ? (
        <SummaryTab
          from={range.from}
          to={range.to}
          locationId={locationId}
          reloadKey={reloadKey}
          header={header}
          onRefresh={loadLocks}
        />
      ) : (
        <ScrollView
          contentContainerStyle={styles.content}
          refreshControl={<RefreshControl refreshing={shopsLoading} onRefresh={() => { loadShops(); loadLocks(); }} />}
        >
          {header}
          {shopsError ? null : <ActivityIndicator size="large" color={Colors.primary} style={{ marginTop: Spacing.xl }} />}
        </ScrollView>
      )}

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
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: Spacing.lg },
  body: { fontSize: FontSize.md, color: Colors.text, textAlign: 'center' },
  errorBox: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, backgroundColor: Colors.surface, borderWidth: 1, borderColor: Colors.error, borderRadius: BorderRadius.md, padding: Spacing.md, marginBottom: Spacing.md },
  errorText: { flex: 1, color: Colors.text, fontSize: FontSize.md },
  retryBtn: { minHeight: 44, minWidth: 88, paddingHorizontal: Spacing.md, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.primary, alignItems: 'center', justifyContent: 'center' },
  retryText: { color: Colors.primary, fontSize: FontSize.md, fontWeight: '700' },
  files: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.sm, marginBottom: Spacing.md },
  fileBtn: { flex: 1, minWidth: 150, minHeight: 56, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: Spacing.sm, paddingHorizontal: Spacing.md, paddingVertical: Spacing.sm, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.primary, backgroundColor: Colors.surface },
  fileBtnOff: { opacity: 0.4 },
  fileBtnText: { flexShrink: 1, color: Colors.primary, fontSize: FontSize.md, fontWeight: '700', textAlign: 'center' },
  tabs: { flexDirection: 'row', gap: Spacing.xs, backgroundColor: Colors.surface, borderWidth: 1, borderColor: Colors.border, borderRadius: BorderRadius.md, padding: Spacing.xs, marginBottom: Spacing.md },
  tab: { flex: 1, minHeight: 48, borderRadius: BorderRadius.sm, alignItems: 'center', justifyContent: 'center' },
  tabOn: { backgroundColor: Colors.primary },
  tabText: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text },
  tabTextOn: { color: Colors.white },
  notice: { position: 'absolute', left: Spacing.md, right: Spacing.md, bottom: Spacing.md, maxWidth: 560, alignSelf: 'center', flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, backgroundColor: Colors.successLight, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.success, padding: Spacing.md, ...Shadows.md },
  noticeText: { flex: 1, fontSize: FontSize.md, color: Colors.text },
});
