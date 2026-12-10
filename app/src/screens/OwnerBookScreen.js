import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  View, Text, StyleSheet, SectionList, ScrollView, TouchableOpacity, TextInput,
  ActivityIndicator, RefreshControl, Modal,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect } from '@react-navigation/native';
import * as Clipboard from 'expo-clipboard';
import api from '../services/api';
import { useAuth } from '../context/AuthContext';
import useSubmitGuard from '../hooks/useSubmitGuard';
import useLiveRefresh from '../hooks/useLiveRefresh';
import { bumpActivity } from '../hooks/useIdleLock';
import DateTimePickerModal from '../components/DateTimePickerModal';
import { Colors, Spacing, FontSize, BorderRadius, TouchTarget } from '../constants/theme';
import { appAlert, showConfirm } from '../utils/alert';
import { getShopTodayStr, extractShopDateKey } from '../utils/datetime';
import { dayStr } from '../utils/staffSalesFormat';
import { printHtml } from '../utils/printHelpers';
import {
  financialYear, previousFinancialYear, financialYearLabel, formatRupees, shortDate, longDate,
  orderNo, statementHtml, statementText, statementParams, selectedDue, markPaidMessage,
} from '../utils/ownerBook';

// Owner's order book (spec section 7). Owner only: the routes are
// authorize('owner') and this screen renders nothing for anyone else.

const TABS = [
  { key: 'unpaid', label: 'Not paid' },
  { key: 'check', label: 'Check' },
  { key: 'paid', label: 'Paid' },
];

const EMPTY_COPY = {
  unpaid: 'Nothing is waiting to be paid in these dates.',
  check: 'No one has said an order was paid to you. Nothing to check.',
  paid: 'No paid orders in these dates yet.',
};

const FALLBACK_SHOP_NAME = 'Flower Point';

function Money({ label, value, strong }) {
  return (
    <View style={styles.moneyCell}>
      <Text style={styles.moneyLabel}>{label}</Text>
      <Text style={[styles.moneyValue, strong && styles.moneyStrong]}>{formatRupees(value)}</Text>
    </View>
  );
}

export default function OwnerBookScreen({ navigation }) {
  const { user } = useAuth();
  const isOwner = user?.role === 'owner';
  const guard = useSubmitGuard();
  const reqId = useRef(0);
  const today = getShopTodayStr();

  const [tab, setTab] = useState('unpaid');
  const [rangeKey, setRangeKey] = useState('this'); // this | last | custom
  const [custom, setCustom] = useState(null); // { from, to }
  const [picking, setPicking] = useState(null); // null | 'from' | 'to' | 'paidOn'
  const [pendingFrom, setPendingFrom] = useState(null);
  const [query, setQuery] = useState('');
  const [q, setQ] = useState('');
  const [book, setBook] = useState({ unpaid: null, check: null, paid: null });
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState(false);
  const [collapsed, setCollapsed] = useState(() => new Set());
  const [selectKey, setSelectKey] = useState(null); // group key in select mode
  const [selected, setSelected] = useState(() => new Set());
  const [paidOn, setPaidOn] = useState(today);
  const [busyId, setBusyId] = useState(null); // order id or 'bulk' while a save runs
  const [toast, setToast] = useState('');
  const [statement, setStatement] = useState(null); // { group, loading, data, error }
  const toastTimer = useRef(null);

  const thisFy = useMemo(() => financialYear(today), [today]);
  const lastFy = useMemo(() => previousFinancialYear(today), [today]);
  const range = rangeKey === 'custom' && custom ? custom : rangeKey === 'last' ? lastFy : thisFy;

  // Search waits for typing to pause.
  useEffect(() => {
    const t = setTimeout(() => setQ(query.trim()), 350);
    return () => clearTimeout(t);
  }, [query]);

  useEffect(() => () => { if (toastTimer.current) clearTimeout(toastTimer.current); }, []);

  const showToast = (text) => {
    setToast(text);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(''), 3500);
  };

  // All three tabs load together so every tab shows its count.
  const load = useCallback(async (isRefresh) => {
    if (!isOwner) return;
    const id = ++reqId.current;
    if (isRefresh) setRefreshing(true);
    setError(false);
    try {
      const base = { from: range.from, to: range.to };
      if (q) base.q = q;
      const [unpaid, check, paid] = await Promise.all(
        TABS.map((t) => api.getOwnerBook({ ...base, tab: t.key }))
      );
      if (id !== reqId.current) return;
      setBook({ unpaid: unpaid.data, check: check.data, paid: paid.data });
    } catch (e) {
      if (id === reqId.current) setError(true);
    } finally {
      if (id === reqId.current) { setLoading(false); setRefreshing(false); }
    }
  }, [isOwner, range.from, range.to, q]);

  useEffect(() => { load(false); }, [load]);

  // Back from Sale Details (an Undo there changes the book).
  const loadRef = useRef(load);
  loadRef.current = load;
  const firstFocus = useRef(true);
  useFocusEffect(useCallback(() => {
    if (firstFocus.current) { firstFocus.current = false; return; }
    loadRef.current(false);
  }, []));
  useLiveRefresh(['order', 'delivery'], () => load(false), { enabled: !statement && !selectKey });

  const current = book[tab];
  const groups = current?.groups || [];
  const sections = useMemo(() => groups.map((g) => ({
    key: g.key,
    group: g,
    data: collapsed.has(g.key) ? [] : g.orders,
  })), [groups, collapsed]);

  const selectGroup = selectKey ? groups.find((g) => g.key === selectKey) : null;
  const selectedTotal = selectGroup ? selectedDue(selectGroup.orders, [...selected]) : 0;

  // Leaving select mode drops a back-dated Paid on date, so a later one-tap
  // Mark paid never inherits it.
  const leaveSelect = () => { setSelectKey(null); setSelected(new Set()); setPaidOn(getShopTodayStr()); };

  const onTab = (key) => { leaveSelect(); setTab(key); };

  const onRange = (key) => {
    leaveSelect();
    if (key === 'custom') { setPendingFrom(null); setPicking('from'); return; }
    setRangeKey(key);
  };

  const onPicked = (d) => {
    if (picking === 'paidOn') {
      setPicking(null);
      const s = dayStr(d);
      const nowToday = getShopTodayStr();
      setPaidOn(s > nowToday ? nowToday : s);
      return;
    }
    if (picking === 'from') { setPendingFrom(d); setPicking('to'); return; }
    let a = pendingFrom, b = d;
    if (a && b < a) [a, b] = [b, a];
    setPicking(null);
    setCustom({ from: dayStr(a || b), to: dayStr(b) });
    setRangeKey('custom');
  };

  const toggleCollapsed = (key) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  };

  // Select mode starts with every order in the group that still has money left picked.
  const startSelect = (g) => {
    setCollapsed((prev) => { const n = new Set(prev); n.delete(g.key); return n; });
    setSelectKey(g.key);
    setSelected(new Set(g.orders.filter((o) => Number(o.left) > 0).map((o) => o.id)));
  };

  const toggleSelected = (id) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const paidOnLabel = paidOn >= getShopTodayStr() ? 'Today' : longDate(paidOn);

  // A one-tap Mark paid (outside select mode) is always today, read fresh;
  // only select mode uses the picked Paid on date.
  const markPaid = (ids, amount, busyKey) => {
    const n = ids.length;
    const nowToday = getShopTodayStr();
    const day = selectKey && paidOn < nowToday ? paidOn : null;
    showConfirm(
      `Mark ${n} order${n === 1 ? '' : 's'} paid, ${formatRupees(amount)}?`,
      `Paid to you ${day ? `on ${longDate(day)}` : 'today'}. This does not touch the cash register. You can undo it from the order.`,
      guard(async () => {
        setBusyId(busyKey);
        try {
          const res = await api.ownerBookMarkPaid(ids, day || undefined);
          showToast(markPaidMessage(res.data));
          leaveSelect();
          await load(false);
        } catch (e) {
          appAlert('Could not mark paid', e.message || 'Check the internet and try again.');
        } finally {
          setBusyId(null);
        }
      }),
      { confirmLabel: 'Mark paid' }
    );
  };

  const onClaim = (o, action) => {
    const confirm = action === 'confirm';
    showConfirm(
      confirm ? `Confirm ${formatRupees(o.left)} was paid to you?` : 'Keep this order as not paid?',
      confirm
        ? 'The order will show as paid. This does not touch the cash register.'
        : `${formatRupees(o.left)} stays due on this order and it moves back to Not paid.`,
      guard(async () => {
        setBusyId(o.id);
        try {
          const res = await api.ownerBookClaim(o.id, action);
          const d = res?.data || {};
          showToast(confirm
            ? (Number(d.marked) > 0 ? `Marked paid, ${formatRupees(d.amount)}.` : 'Nothing was left to pay on this order.')
            : 'Moved back to Not paid.');
          await load(false);
        } catch (e) {
          appAlert('Could not save', e.message || 'Check the internet and try again.');
        } finally {
          setBusyId(null);
        }
      }),
      { confirmLabel: confirm ? 'Confirm paid' : 'Not paid', destructive: !confirm }
    );
  };

  const openStatement = async (g) => {
    const params = statementParams(g);
    if (!params) return;
    setStatement({ group: g, loading: true, data: null, error: false });
    try {
      const res = await api.getOwnerBookStatement({ ...params, from: range.from, to: range.to });
      setStatement((s) => (s && s.group.key === g.key ? { ...s, loading: false, data: res.data } : s));
    } catch (e) {
      setStatement((s) => (s && s.group.key === g.key ? { ...s, loading: false, error: true } : s));
    }
  };

  const printStatement = guard(async () => {
    if (!statement?.data) return;
    let shopName = FALLBACK_SHOP_NAME;
    try {
      const shop = await api.getShopInfo();
      shopName = shop?.data?.shop_name || FALLBACK_SHOP_NAME;
    } catch (e) { /* print with the fallback name */ }
    await printHtml(statementHtml(statement.data, shopName), `Statement ${statement.data.party?.name || ''}`.trim());
  });

  const copyStatement = async () => {
    if (!statement?.data) return;
    try {
      await Clipboard.setStringAsync(statementText(statement.data));
      showToast('Copied. Paste it into the WhatsApp chat.');
    } catch (e) {
      appAlert('Could not copy', 'Try again, or use Print / Save PDF instead.');
    }
  };

  if (!isOwner) return null;

  const chip = (label, active, onPress, key, a11y) => (
    <TouchableOpacity
      key={key || label}
      style={[styles.chip, active && styles.chipActive]}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={a11y || label}
      accessibilityState={{ selected: active }}
    >
      <Text style={[styles.chipText, active && styles.chipTextActive]}>{label}</Text>
    </TouchableOpacity>
  );

  const header = (
    <View>
      <View style={styles.tabs}>
        {TABS.map((t) => {
          const active = tab === t.key;
          const count = book[t.key]?.totals?.count;
          return (
            <TouchableOpacity
              key={t.key}
              style={[styles.tab, active && styles.tabActive]}
              onPress={() => onTab(t.key)}
              accessibilityRole="tab"
              accessibilityState={{ selected: active }}
            >
              <Text style={[styles.tabText, active && styles.tabTextActive]}>
                {t.label}{count != null ? ` (${count})` : ''}
              </Text>
            </TouchableOpacity>
          );
        })}
      </View>

      <View style={styles.chipRow}>
        {chip(`This year ${financialYearLabel(thisFy)}`, rangeKey === 'this', () => onRange('this'), 'this')}
        {chip(`Last year ${financialYearLabel(lastFy)}`, rangeKey === 'last', () => onRange('last'), 'last')}
        {chip(rangeKey === 'custom' && custom ? `${shortDate(custom.from)} to ${shortDate(custom.to)}` : 'Pick dates', rangeKey === 'custom', () => onRange('custom'), 'custom')}
      </View>

      <View style={styles.searchBox}>
        <Ionicons name="search" size={20} color={Colors.textSecondary} />
        <TextInput
          style={styles.searchInput}
          value={query}
          onChangeText={setQuery}
          placeholder="Search order no., their no., name, phone, item"
          placeholderTextColor={Colors.textLight}
          accessibilityLabel="Search the order book"
          autoCorrect={false}
          returnKeyType="search"
        />
        {query ? (
          <TouchableOpacity onPress={() => setQuery('')} style={styles.clearBtn} accessibilityRole="button" accessibilityLabel="Clear search">
            <Ionicons name="close-circle" size={22} color={Colors.textSecondary} />
          </TouchableOpacity>
        ) : null}
      </View>

      <Text style={styles.rangeText}>{longDate(range.from)} to {longDate(range.to)}</Text>
      {current && tab !== 'paid' && (
        <Text style={styles.totalDue}>Total due {formatRupees(current.totals?.due)}</Text>
      )}
    </View>
  );

  const renderGroup = ({ section }) => {
    const g = section.group;
    const isCollapsed = collapsed.has(g.key);
    const selecting = selectKey === g.key;
    const canStatement = !!statementParams(g);
    const canSelect = tab === 'unpaid' && g.orders.some((o) => Number(o.left) > 0);
    return (
      <View style={styles.groupHead}>
        <TouchableOpacity
          style={styles.groupTitleRow}
          onPress={() => toggleCollapsed(g.key)}
          accessibilityRole="button"
          accessibilityLabel={`${g.name}, ${g.orders.length} orders, due ${formatRupees(g.due)}`}
          accessibilityState={{ expanded: !isCollapsed }}
        >
          <Ionicons name={isCollapsed ? 'chevron-forward' : 'chevron-down'} size={22} color={Colors.text} />
          <View style={{ flex: 1, marginLeft: Spacing.sm }}>
            <Text style={styles.groupName}>{g.name}</Text>
            <Text style={styles.groupMeta}>
              {g.kind === 'vendor' ? 'Vendor' : 'Customer'} · {g.orders.length} order{g.orders.length === 1 ? '' : 's'}
            </Text>
          </View>
          {tab !== 'paid' && <Text style={styles.groupDue}>Due {formatRupees(g.due)}</Text>}
        </TouchableOpacity>
        {!isCollapsed && (canSelect || canStatement) && (
          <View style={styles.groupActions}>
            {canSelect && (
              selecting ? (
                <TouchableOpacity style={styles.smallBtn} onPress={leaveSelect} accessibilityRole="button">
                  <Text style={styles.smallBtnText}>Stop picking</Text>
                </TouchableOpacity>
              ) : (
                <TouchableOpacity style={styles.smallBtn} onPress={() => startSelect(g)} accessibilityRole="button" accessibilityLabel={`Pick orders of ${g.name} to mark paid`}>
                  <Ionicons name="checkbox-outline" size={18} color={Colors.primary} />
                  <Text style={styles.smallBtnText}>Pick to mark paid</Text>
                </TouchableOpacity>
              )
            )}
            {canStatement && (
              <TouchableOpacity style={styles.smallBtn} onPress={() => openStatement(g)} accessibilityRole="button" accessibilityLabel={`Statement for ${g.name}`}>
                <Ionicons name="document-text-outline" size={18} color={Colors.primary} />
                <Text style={styles.smallBtnText}>Statement</Text>
              </TouchableOpacity>
            )}
          </View>
        )}
      </View>
    );
  };

  const renderOrder = ({ item: o, section }) => {
    const selecting = selectKey === section.key;
    const picked = selecting && selected.has(o.id);
    const busy = busyId === o.id;
    const date = shortDate(extractShopDateKey(o.created_at));
    const no = orderNo(o);
    const hasLeft = Number(o.left) > 0;
    return (
      <View style={[styles.row, picked && styles.rowPicked]}>
        <TouchableOpacity
          onPress={() => (selecting ? (hasLeft && toggleSelected(o.id)) : navigation.navigate('SaleDetail', { saleId: o.id }))}
          accessibilityRole={selecting ? 'checkbox' : 'button'}
          accessibilityState={selecting ? { checked: picked, disabled: !hasLeft } : undefined}
          accessibilityLabel={`${date}, order ${no}, left ${formatRupees(o.left)}${selecting ? '' : ', open order'}`}
          style={styles.rowMain}
        >
          <View style={styles.rowTop}>
            {selecting && (
              <Ionicons
                name={picked ? 'checkbox' : 'square-outline'}
                size={24}
                color={hasLeft ? Colors.primary : Colors.textLight}
                style={{ marginRight: Spacing.sm }}
              />
            )}
            <Text style={styles.rowTitle}>
              {date}{no ? ` · #${no}` : ''}{o.vendor_order_ref ? ` · their ${o.vendor_order_ref}` : ''}
            </Text>
            {!selecting && <Ionicons name="chevron-forward" size={18} color={Colors.textSecondary} />}
          </View>
          {o.items_short ? <Text style={styles.rowItems}>{o.items_short}</Text> : null}
          <View style={styles.moneyRow}>
            <Money label="Total" value={o.grand_total} />
            <Money label="To you" value={o.owner_received} />
            <Money label="To shop" value={o.shop_received} />
            <Money label="Left" value={o.left} strong />
          </View>
          {tab === 'check' && o.claim_at ? (
            <Text style={styles.claimNote}>Shop says the customer paid you</Text>
          ) : null}
        </TouchableOpacity>

        {tab === 'unpaid' && !selectKey && hasLeft && (
          <View style={styles.rowActions}>
            <TouchableOpacity
              style={[styles.actionBtn, styles.actionPrimary]}
              onPress={() => markPaid([o.id], Math.max(0, Number(o.left) || 0), o.id)}
              disabled={busy}
              accessibilityRole="button"
              accessibilityLabel={`Mark order ${no} paid`}
            >
              {busy ? <ActivityIndicator color={Colors.white} /> : <Text style={styles.actionPrimaryText}>Mark paid</Text>}
            </TouchableOpacity>
          </View>
        )}

        {tab === 'check' && (
          <View style={styles.rowActions}>
            <TouchableOpacity
              style={[styles.actionBtn, styles.actionPrimary]}
              onPress={() => onClaim(o, 'confirm')}
              disabled={busy}
              accessibilityRole="button"
            >
              {busy ? <ActivityIndicator color={Colors.white} /> : <Text style={styles.actionPrimaryText}>Confirm paid</Text>}
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.actionBtn, styles.actionSecondary]}
              onPress={() => onClaim(o, 'reject')}
              disabled={busy}
              accessibilityRole="button"
            >
              <Text style={styles.actionSecondaryText}>Not paid</Text>
            </TouchableOpacity>
          </View>
        )}
      </View>
    );
  };

  let body = null;
  if (loading) {
    body = <ActivityIndicator size="large" color={Colors.primary} style={{ marginTop: Spacing.xl }} />;
  } else if (error && !current) {
    body = (
      <View style={styles.center}>
        <Text style={styles.message}>Could not load the order book. Check the internet and try again.</Text>
        <TouchableOpacity style={styles.retry} onPress={() => { setLoading(true); load(false); }} accessibilityRole="button">
          <Text style={styles.retryText}>Try again</Text>
        </TouchableOpacity>
      </View>
    );
  }

  const st = statement?.data;

  return (
    <View style={styles.container}>
      <SectionList
        style={styles.list}
        contentContainerStyle={[styles.content, selectKey && { paddingBottom: 180 }]}
        sections={body ? [] : sections}
        keyExtractor={(o) => String(o.id)}
        renderSectionHeader={renderGroup}
        renderItem={renderOrder}
        stickySectionHeadersEnabled={false}
        ListHeaderComponent={<View style={styles.column}>{header}</View>}
        ListEmptyComponent={body || (
          <Text style={styles.message}>{q ? `Nothing matches "${q}" in these dates.` : EMPTY_COPY[tab]}</Text>
        )}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => load(true)} />}
        keyboardShouldPersistTaps="handled"
      />

      {error && current ? (
        <TouchableOpacity style={styles.staleBar} onPress={() => load(false)} accessibilityRole="button">
          <Text style={styles.staleText}>Could not refresh. Tap to try again.</Text>
        </TouchableOpacity>
      ) : null}

      {selectGroup && (
        <View style={styles.selectBar}>
          <Text style={styles.selectSummary}>
            {selected.size} picked · {formatRupees(selectedTotal)}
          </Text>
          <View style={styles.selectRow}>
            <TouchableOpacity style={styles.dateChip} onPress={() => setPicking('paidOn')} accessibilityRole="button" accessibilityLabel={`Paid on ${paidOnLabel}, change date`}>
              <Ionicons name="calendar-outline" size={18} color={Colors.text} />
              <Text style={styles.dateChipText}>Paid on: {paidOnLabel}</Text>
            </TouchableOpacity>
            <TouchableOpacity style={[styles.actionBtn, styles.actionSecondary]} onPress={leaveSelect} accessibilityRole="button">
              <Text style={styles.actionSecondaryText}>Cancel</Text>
            </TouchableOpacity>
          </View>
          <TouchableOpacity
            style={[styles.bigBtn, (selected.size === 0 || busyId === 'bulk') && styles.disabled]}
            disabled={selected.size === 0 || busyId === 'bulk'}
            onPress={() => markPaid([...selected], selectedTotal, 'bulk')}
            accessibilityRole="button"
            accessibilityState={{ disabled: selected.size === 0 || busyId === 'bulk' }}
          >
            {busyId === 'bulk'
              ? <ActivityIndicator color={Colors.white} />
              : <Text style={styles.bigBtnText}>{selected.size === 0 ? 'Tick the orders that were paid' : `Mark ${selected.size} paid`}</Text>}
          </TouchableOpacity>
        </View>
      )}

      {toast ? (
        <View style={[styles.toast, selectKey && { bottom: 190 }]} pointerEvents="none" accessibilityLiveRegion="polite">
          <Text style={styles.toastText}>{toast}</Text>
        </View>
      ) : null}

      <Modal visible={!!statement} transparent animationType="fade" onRequestClose={() => setStatement(null)}>
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard} onTouchStart={bumpActivity}>
            <View style={styles.modalHead}>
              <Text style={styles.modalTitle}>Statement: {statement?.group?.name}</Text>
              <TouchableOpacity onPress={() => setStatement(null)} style={styles.closeBtn} accessibilityRole="button" accessibilityLabel="Close statement">
                <Ionicons name="close" size={24} color={Colors.text} />
              </TouchableOpacity>
            </View>
            <Text style={styles.rangeText}>{longDate(range.from)} to {longDate(range.to)}</Text>
            {statement?.loading ? (
              <ActivityIndicator size="large" color={Colors.primary} style={{ marginVertical: Spacing.xl }} />
            ) : statement?.error ? (
              <View style={styles.center}>
                <Text style={styles.message}>Could not load the statement. Check the internet and try again.</Text>
                <TouchableOpacity style={styles.retry} onPress={() => openStatement(statement.group)} accessibilityRole="button">
                  <Text style={styles.retryText}>Try again</Text>
                </TouchableOpacity>
              </View>
            ) : st ? (
              <>
                <ScrollView style={styles.stList}>
                  {(st.rows || []).length === 0 ? (
                    <Text style={styles.message}>No orders in these dates.</Text>
                  ) : st.rows.map((r) => (
                    <View key={r.sale_id} style={styles.stRow}>
                      <Text style={styles.stTitle}>
                        {shortDate(r.date)}{orderNo(r) ? ` · #${orderNo(r)}` : ''}{r.vendor_order_ref ? ` · their ${r.vendor_order_ref}` : ''}
                      </Text>
                      {r.items_short ? <Text style={styles.rowItems}>{r.items_short}</Text> : null}
                      <View style={styles.moneyRow}>
                        <Money label="Amount" value={r.total} />
                        <Money label="Paid" value={r.paid} />
                        <Money label="Left" value={r.left} strong />
                      </View>
                    </View>
                  ))}
                </ScrollView>
                <View style={styles.stTotals}>
                  <Money label="Total" value={st.totals?.total} />
                  <Money label="Paid" value={st.totals?.paid} />
                  <Money label="Left" value={st.totals?.left} strong />
                </View>
                <View style={styles.stActions}>
                  <TouchableOpacity style={[styles.actionBtn, styles.actionPrimary, { flex: 1 }]} onPress={printStatement} accessibilityRole="button">
                    <Ionicons name="print-outline" size={18} color={Colors.white} />
                    <Text style={[styles.actionPrimaryText, { marginLeft: Spacing.xs }]}>Print / Save PDF</Text>
                  </TouchableOpacity>
                  <TouchableOpacity style={[styles.actionBtn, styles.actionSecondary, { flex: 1 }]} onPress={copyStatement} accessibilityRole="button">
                    <Ionicons name="copy-outline" size={18} color={Colors.primary} />
                    <Text style={[styles.actionSecondaryText, { marginLeft: Spacing.xs }]}>Copy summary</Text>
                  </TouchableOpacity>
                </View>
              </>
            ) : null}
          </View>
          {toast ? (
            <View style={styles.toast} pointerEvents="none">
              <Text style={styles.toastText}>{toast}</Text>
            </View>
          ) : null}
        </View>
      </Modal>

      <DateTimePickerModal
        visible={!!picking}
        mode="date"
        value={picking === 'paidOn' ? new Date(`${paidOn}T12:00:00`) : picking === 'to' ? (pendingFrom || new Date()) : new Date()}
        maximumDate={picking === 'paidOn' ? new Date() : undefined}
        title={picking === 'paidOn' ? 'Paid on which day?' : picking === 'to' ? 'To which day?' : 'From which day?'}
        onCancel={() => setPicking(null)}
        onConfirm={onPicked}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background },
  list: { flex: 1 },
  content: { padding: Spacing.md, paddingBottom: Spacing.xl, width: '100%', maxWidth: 800, alignSelf: 'center' },
  column: { width: '100%' },
  tabs: { flexDirection: 'row', backgroundColor: Colors.surface, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border, marginBottom: Spacing.sm },
  tab: { flex: 1, minHeight: TouchTarget.minHeight, alignItems: 'center', justifyContent: 'center', borderRadius: BorderRadius.md },
  tabActive: { backgroundColor: Colors.primary },
  tabText: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  tabTextActive: { color: Colors.white },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', marginBottom: Spacing.sm },
  chip: {
    minHeight: TouchTarget.minHeight, justifyContent: 'center', paddingHorizontal: Spacing.md, marginRight: Spacing.sm, marginBottom: Spacing.sm,
    borderRadius: BorderRadius.full, borderWidth: 1, borderColor: Colors.border, backgroundColor: Colors.surface,
  },
  chipActive: { backgroundColor: Colors.primaryGlow, borderColor: Colors.primary },
  chipText: { fontSize: FontSize.md, color: Colors.text },
  chipTextActive: { color: Colors.primaryDark, fontWeight: '700' },
  searchBox: {
    flexDirection: 'row', alignItems: 'center', backgroundColor: Colors.surface, borderWidth: 1, borderColor: Colors.border,
    borderRadius: BorderRadius.md, paddingHorizontal: Spacing.sm, minHeight: TouchTarget.minHeight, marginBottom: Spacing.sm,
  },
  searchInput: { flex: 1, fontSize: FontSize.md, color: Colors.text, paddingVertical: Spacing.sm, marginLeft: Spacing.sm },
  clearBtn: { minWidth: TouchTarget.minWidth, minHeight: TouchTarget.minHeight, alignItems: 'center', justifyContent: 'center' },
  rangeText: { fontSize: FontSize.sm, color: Colors.textSecondary, marginBottom: Spacing.xs },
  totalDue: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text, marginBottom: Spacing.sm },
  groupHead: { backgroundColor: Colors.surface, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border, marginTop: Spacing.md, padding: Spacing.sm },
  groupTitleRow: { flexDirection: 'row', alignItems: 'center', minHeight: TouchTarget.minHeight },
  groupName: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text },
  groupMeta: { fontSize: FontSize.sm, color: Colors.textSecondary },
  groupDue: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.warning, fontVariant: ['tabular-nums'] },
  groupActions: { flexDirection: 'row', flexWrap: 'wrap', marginTop: Spacing.xs },
  smallBtn: {
    flexDirection: 'row', alignItems: 'center', minHeight: TouchTarget.minHeight, paddingHorizontal: Spacing.md, marginRight: Spacing.sm,
    marginTop: Spacing.xs, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.primary,
  },
  smallBtnText: { fontSize: FontSize.md, color: Colors.primary, fontWeight: '600', marginLeft: Spacing.xs },
  row: { backgroundColor: Colors.surface, borderLeftWidth: 1, borderRightWidth: 1, borderBottomWidth: 1, borderColor: Colors.border, padding: Spacing.sm },
  rowPicked: { backgroundColor: Colors.primaryGlow },
  rowMain: { minHeight: TouchTarget.minHeight },
  rowTop: { flexDirection: 'row', alignItems: 'center' },
  rowTitle: { flex: 1, fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  rowItems: { fontSize: FontSize.md, color: Colors.textSecondary, marginTop: 2 },
  moneyRow: { flexDirection: 'row', flexWrap: 'wrap', marginTop: Spacing.xs },
  moneyCell: { minWidth: 80, marginRight: Spacing.md, marginTop: 2 },
  moneyLabel: { fontSize: FontSize.sm, color: Colors.textSecondary },
  moneyValue: { fontSize: FontSize.md, color: Colors.text, fontVariant: ['tabular-nums'] },
  moneyStrong: { fontWeight: '700' },
  claimNote: { fontSize: FontSize.sm, color: Colors.info, marginTop: Spacing.xs, fontWeight: '600' },
  rowActions: { flexDirection: 'row', marginTop: Spacing.sm },
  actionBtn: {
    minHeight: TouchTarget.minHeight, paddingHorizontal: Spacing.md, borderRadius: BorderRadius.md,
    alignItems: 'center', justifyContent: 'center', flexDirection: 'row', marginRight: Spacing.sm,
  },
  actionPrimary: { backgroundColor: Colors.primary },
  actionPrimaryText: { color: Colors.white, fontSize: FontSize.md, fontWeight: '700' },
  actionSecondary: { borderWidth: 1, borderColor: Colors.primary, backgroundColor: Colors.surface },
  actionSecondaryText: { color: Colors.primary, fontSize: FontSize.md, fontWeight: '600' },
  center: { alignItems: 'center', padding: Spacing.lg },
  message: { fontSize: FontSize.md, color: Colors.textSecondary, textAlign: 'center', marginTop: Spacing.lg },
  retry: { marginTop: Spacing.md, minHeight: TouchTarget.minHeight, paddingHorizontal: Spacing.lg, justifyContent: 'center', borderRadius: BorderRadius.md, backgroundColor: Colors.primary },
  retryText: { color: Colors.white, fontSize: FontSize.md, fontWeight: '700' },
  staleBar: { backgroundColor: Colors.warningLight, padding: Spacing.sm, alignItems: 'center', minHeight: TouchTarget.minHeight, justifyContent: 'center' },
  staleText: { fontSize: FontSize.md, color: Colors.text },
  selectBar: {
    position: 'absolute', left: 0, right: 0, bottom: 0, backgroundColor: Colors.surface, borderTopWidth: 1, borderColor: Colors.border,
    padding: Spacing.md, alignItems: 'stretch',
  },
  selectSummary: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text, marginBottom: Spacing.sm },
  selectRow: { flexDirection: 'row', alignItems: 'center', marginBottom: Spacing.sm },
  dateChip: {
    flex: 1, flexDirection: 'row', alignItems: 'center', minHeight: TouchTarget.minHeight, paddingHorizontal: Spacing.md, marginRight: Spacing.sm,
    borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border, backgroundColor: Colors.surfaceAlt,
  },
  dateChipText: { fontSize: FontSize.md, color: Colors.text, marginLeft: Spacing.xs, fontWeight: '600' },
  bigBtn: { minHeight: 52, borderRadius: BorderRadius.md, backgroundColor: Colors.primary, alignItems: 'center', justifyContent: 'center' },
  bigBtnText: { color: Colors.white, fontSize: FontSize.lg, fontWeight: '700' },
  disabled: { opacity: 0.45 },
  toast: {
    position: 'absolute', left: Spacing.md, right: Spacing.md, bottom: Spacing.lg, backgroundColor: Colors.text,
    borderRadius: BorderRadius.md, padding: Spacing.md, alignItems: 'center',
  },
  toastText: { color: Colors.white, fontSize: FontSize.md, textAlign: 'center' },
  modalBackdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.4)', justifyContent: 'center', alignItems: 'center', padding: Spacing.md },
  modalCard: { width: '100%', maxWidth: 640, maxHeight: '90%', backgroundColor: Colors.surface, borderRadius: BorderRadius.lg, padding: Spacing.md },
  modalHead: { flexDirection: 'row', alignItems: 'center' },
  modalTitle: { flex: 1, fontSize: FontSize.lg, fontWeight: '700', color: Colors.text },
  closeBtn: { minWidth: TouchTarget.minWidth, minHeight: TouchTarget.minHeight, alignItems: 'center', justifyContent: 'center' },
  stList: { maxHeight: 420, marginTop: Spacing.sm },
  stRow: { paddingVertical: Spacing.sm, borderBottomWidth: 1, borderColor: Colors.border },
  stTitle: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  stTotals: { flexDirection: 'row', flexWrap: 'wrap', paddingTop: Spacing.sm, borderTopWidth: 2, borderColor: Colors.text, marginTop: Spacing.xs },
  stActions: { flexDirection: 'row', marginTop: Spacing.md },
});
