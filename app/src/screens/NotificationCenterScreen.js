import React, { useState, useCallback, useEffect, useRef, useMemo } from 'react';
import {
  View, Text, StyleSheet, FlatList, TouchableOpacity,
  ActivityIndicator, RefreshControl,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect } from '@react-navigation/native';
import useLiveRefresh from '../hooks/useLiveRefresh';
import api from '../services/api';
import { useAuth } from '../context/AuthContext';
import { useLive } from '../context/LiveContext';
import { useAlerts } from '../context/AlertContext';
import { notificationTarget } from '../utils/notificationTarget';
import { openTarget } from '../navigation/navigationRef';
import { ALERT_ROLES } from '../utils/alertRules';
import { makeReloadGate } from '../utils/alertGate';
import {
  PAGE_SIZE, buildItems, markKeyRead, markIdRead, markRoutineRead, routineUnread,
  addPage, reloadLimit, hasMore, keysSince, dropRaised,
} from '../utils/notificationList';
import { Colors, FontSize, Spacing, BorderRadius } from '../constants/theme';
import { parseServerDate, formatDate } from '../utils/datetime';

const TYPE_ICONS = {
  new_order: { name: 'cart', color: Colors.primary },
  order_status: { name: 'bag-check', color: Colors.success },
  delivery: { name: 'bicycle', color: '#2196F3' },
  production: { name: 'construct', color: '#9C27B0' },
  low_stock: { name: 'warning', color: '#FF9800' },
  attendance: { name: 'time', color: '#00BCD4' },
  bill_spares: { name: 'documents', color: '#607D8B' },
  general: { name: 'notifications', color: Colors.textSecondary },
};

function timeAgo(dateStr) {
  const d = parseServerDate(dateStr);
  if (!d) return '';
  const mins = Math.floor((Date.now() - d.getTime()) / 60000);
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 7) return `${days}d ago`;
  return formatDate(dateStr);
}

export default function NotificationCenterScreen() {
  const { user } = useAuth();
  const { subscribeNotifications } = useLive();
  const { markSeen, saving, error: seenError, cleared } = useAlerts();
  const alertRole = ALERT_ROLES.includes(user?.role);

  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false); // nothing to show and the first load failed
  const [staleNote, setStaleNote] = useState(false); // a quiet reload failed; old rows kept
  const [refreshing, setRefreshing] = useState(false);
  const [more, setMore] = useState(false);
  const [moreBusy, setMoreBusy] = useState(false);
  const [moreFailed, setMoreFailed] = useState(false);
  const [routineBusy, setRoutineBusy] = useState(false);
  const [note, setNote] = useState('');

  const rowsRef = useRef([]);
  const alive = useRef(true);
  const userId = useRef(user?.id);
  userId.current = user?.id;
  const version = useRef(0); // goes up on every local change
  const askedRef = useRef(PAGE_SIZE);
  const clearedKeys = useRef(new Set()); // answered here, so a late page cannot bring them back
  const clearedSeq = useRef(cleared ? cleared.seq : 0); // older answers are already in what the server sends
  const moreRef = useRef(false);

  const put = useCallback((next) => {
    if (next === rowsRef.current) return;
    rowsRef.current = next;
    setRows(next);
  }, []);
  const change = useCallback((fn) => {
    version.current += 1;
    put(fn(rowsRef.current));
  }, [put]);

  const gateRef = useRef(null);
  if (!gateRef.current) {
    gateRef.current = makeReloadGate({
      fetchList: () => {
        askedRef.current = reloadLimit(rowsRef.current.length);
        return api.getNotifications({ limit: askedRef.current, offset: 0 });
      },
      session: () => (alive.current && userId.current ? userId.current : null),
      version: () => version.current,
      onAnswer: (res, fresh) => {
        if (!fresh) return; // something changed here meanwhile: the gate asks again
        const got = (res && res.data && res.data.notifications) || [];
        dropRaised(clearedKeys.current, got);
        put(got);
        setMore(hasMore(got.length, askedRef.current));
        moreRef.current = hasMore(got.length, askedRef.current);
        setLoading(false);
        setLoadError(false);
        setStaleNote(false);
        setRefreshing(false);
      },
      onFail: () => {
        setLoading(false);
        setRefreshing(false);
        // A failed quiet reload keeps the old rows.
        if (rowsRef.current.length === 0) setLoadError(true); else setStaleNote(true);
      },
    });
  }
  const reload = gateRef.current.reload;
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; gateRef.current.stop(); };
  }, []);

  useFocusEffect(useCallback(() => { reload(); }, [reload]));
  useLiveRefresh(['order', 'delivery', 'order_request', 'production'], reload);
  // A new alert or a read elsewhere: fetch again, nothing on screen resets.
  useEffect(() => subscribeNotifications((msg) => {
    if (msg && msg.id) dropRaised(clearedKeys.current, [msg]);
    if (msg && (msg.refresh || msg.id)) reload();
  }), [subscribeNotifications, reload]);

  // An alert answered here (banner or list) or on another device.
  useEffect(() => {
    if (!cleared) return;
    const keys = keysSince(cleared, clearedSeq.current);
    clearedSeq.current = cleared.seq;
    if (keys.length === 0) return;
    keys.forEach((k) => clearedKeys.current.add(k));
    change((r) => keys.reduce((acc, k) => markKeyRead(acc, k), r));
  }, [cleared && cleared.seq]); // eslint-disable-line react-hooks/exhaustive-deps

  const loadMore = async () => {
    if (moreRef.current === false || moreBusy) return;
    setMoreBusy(true);
    setMoreFailed(false);
    try {
      const res = await api.getNotifications({ limit: PAGE_SIZE, offset: rowsRef.current.length });
      if (!alive.current) return;
      const got = (res && res.data && res.data.notifications) || [];
      const seen = [...clearedKeys.current].reduce((acc, k) => markKeyRead(acc, k), got);
      put(addPage(rowsRef.current, seen));
      moreRef.current = hasMore(got.length, PAGE_SIZE);
      setMore(moreRef.current);
    } catch {
      if (alive.current) setMoreFailed(true);
    } finally {
      if (alive.current) setMoreBusy(false);
    }
  };

  const unreadOf = (n) => Number(n.is_read) !== 1;

  // Marks one row read for this person. Urgent ones go through the banner's
  // own queue, so the banner and the list never disagree.
  const markRow = async (n) => {
    if (!unreadOf(n)) return;
    if (n.priority === 'urgent') { markSeen([n]); return; }
    try {
      await api.markNotificationRead(n.id);
      if (alive.current) change((r) => markIdRead(r, n.id));
    } catch (err) {
      // Already gone: nothing left to mark.
      if (err && err.status === 404) { if (alive.current) change((r) => markIdRead(r, n.id)); return; }
      if (alive.current) setNote("Couldn't mark it as read. Check your connection and try again.");
    }
  };

  const openRow = (n) => {
    setNote('');
    const target = notificationTarget(n.data, user && user.role);
    if (target && !openTarget(target)) {
      setNote("That can't be opened from here. Try again from the home screen.");
      return;
    }
    markRow(n);
  };

  const markRoutine = async () => {
    if (routineBusy) return;
    setRoutineBusy(true);
    setNote('');
    try {
      await api.markAllNotificationsRead(alertRole ? 'normal' : undefined);
      if (!alive.current) return;
      change(markRoutineRead);
      reload();
    } catch {
      if (alive.current) setNote("Couldn't mark them as read. Check your connection and try again.");
    } finally {
      if (alive.current) setRoutineBusy(false);
    }
  };

  const items = useMemo(() => buildItems(rows, alertRole), [rows, alertRole]);
  const routineCount = routineUnread(rows);

  const renderItem = ({ item }) => {
    if (item.kind === 'header') return <Text style={styles.header} accessibilityRole="header">{item.title}</Text>;
    if (item.kind === 'note') return <Text style={styles.noneNote}>{item.text}</Text>;
    const n = item.row;
    const unread = unreadOf(n);
    const urgent = unread && n.priority === 'urgent';
    const iconInfo = TYPE_ICONS[n.type] || TYPE_ICONS.general;
    return (
      <View style={[styles.card, unread && styles.cardUnread, urgent && styles.cardUrgent]}>
        <TouchableOpacity style={styles.cardMain} onPress={() => openRow(n)} activeOpacity={0.7} accessibilityRole="button">
          <View style={[styles.iconCircle, { backgroundColor: iconInfo.color + '15' }]}>
            <Ionicons name={iconInfo.name} size={22} color={iconInfo.color} />
          </View>
          <View style={styles.content}>
            <View style={styles.titleRow}>
              <Text style={[styles.title, unread && styles.titleUnread]}>{n.title}</Text>
              <Text style={styles.time}>{timeAgo(n.created_at)}</Text>
            </View>
            <Text style={styles.body}>{n.body}</Text>
          </View>
          {unread && !urgent && <View style={styles.unreadDot} />}
        </TouchableOpacity>
        {urgent && (
          <TouchableOpacity
            style={[styles.seenBtn, saving && styles.busy]}
            onPress={() => { setNote(''); markSeen([n]); }}
            disabled={saving}
            activeOpacity={0.7}
            accessibilityRole="button"
            accessibilityState={{ disabled: saving, busy: saving }}
          >
            {saving ? <ActivityIndicator color={Colors.text} /> : <Text style={styles.seenText}>Seen</Text>}
          </TouchableOpacity>
        )}
      </View>
    );
  };

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator size="large" color={Colors.primary} />
      </View>
    );
  }

  if (loadError) {
    return (
      <View style={styles.center}>
        <Text style={styles.emptyTitle}>Couldn't load your notifications</Text>
        <Text style={styles.emptyDesc}>Check your connection, then tap Try again.</Text>
        <TouchableOpacity style={styles.primaryBtn} onPress={() => { setLoading(true); setLoadError(false); reload(); }} accessibilityRole="button">
          <Text style={styles.primaryText}>Try again</Text>
        </TouchableOpacity>
      </View>
    );
  }

  const message = seenError || note || (staleNote ? "Couldn't refresh just now. Showing what was here before." : '');

  return (
    <View style={styles.container}>
      {routineCount > 0 && (
        <TouchableOpacity style={[styles.markAllBtn, routineBusy && styles.busy]} onPress={markRoutine} disabled={routineBusy} accessibilityRole="button">
          {routineBusy ? <ActivityIndicator color={Colors.primary} /> : <Ionicons name="checkmark-done" size={22} color={Colors.primary} />}
          <Text style={styles.markAllText}>{alertRole ? 'Mark routine as read' : 'Mark all as read'}</Text>
        </TouchableOpacity>
      )}
      {message ? <Text style={styles.message} accessibilityRole="alert">{message}</Text> : null}

      <FlatList
        data={items}
        keyExtractor={(item) => item.key}
        renderItem={renderItem}
        contentContainerStyle={items.length === 0 ? styles.emptyContainer : styles.list}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); reload(); }} colors={[Colors.primary]} />
        }
        ListFooterComponent={more ? (
          <View style={styles.footer}>
            {moreFailed ? <Text style={styles.message}>Couldn't load older ones.</Text> : null}
            <TouchableOpacity style={[styles.moreBtn, moreBusy && styles.busy]} onPress={loadMore} disabled={moreBusy} accessibilityRole="button">
              {moreBusy ? <ActivityIndicator color={Colors.primary} /> : <Text style={styles.markAllText}>{moreFailed ? 'Try again' : 'Show older'}</Text>}
            </TouchableOpacity>
          </View>
        ) : null}
        ListEmptyComponent={
          <View style={styles.empty}>
            <Ionicons name="notifications-off-outline" size={48} color={Colors.textLight} />
            <Text style={styles.emptyTitle}>No notifications yet</Text>
            <Text style={styles.emptyDesc}>You'll receive updates about orders, deliveries, and more</Text>
          </View>
        }
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background },
  center: { flex: 1, justifyContent: 'center', alignItems: 'center', padding: Spacing.lg, gap: Spacing.sm },
  list: { paddingVertical: Spacing.xs },
  emptyContainer: { flex: 1 },
  header: { fontSize: FontSize.lg, fontWeight: '800', color: Colors.text, paddingHorizontal: Spacing.md, paddingTop: Spacing.md, paddingBottom: Spacing.sm },
  noneNote: { fontSize: FontSize.md, color: Colors.textSecondary, paddingHorizontal: Spacing.md, paddingBottom: Spacing.sm },
  markAllBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8,
    minHeight: 48, paddingHorizontal: Spacing.lg,
    borderBottomWidth: 1, borderBottomColor: Colors.border,
    backgroundColor: Colors.surface,
  },
  markAllText: { fontSize: FontSize.md, color: Colors.primary, fontWeight: '700' },
  message: { fontSize: FontSize.md, color: Colors.error, paddingHorizontal: Spacing.md, paddingVertical: Spacing.sm, backgroundColor: Colors.errorLight },
  busy: { opacity: 0.6 },
  card: {
    borderBottomWidth: 1, borderBottomColor: Colors.border,
    backgroundColor: Colors.surface,
  },
  cardMain: {
    flexDirection: 'row', alignItems: 'center', gap: Spacing.md,
    paddingHorizontal: Spacing.md, paddingVertical: Spacing.md, minHeight: 64,
  },
  cardUnread: { backgroundColor: Colors.primary + '06' },
  cardUrgent: { borderLeftWidth: 5, borderLeftColor: Colors.primaryDark },
  iconCircle: { width: 44, height: 44, borderRadius: 22, justifyContent: 'center', alignItems: 'center' },
  content: { flex: 1 },
  titleRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 2, gap: Spacing.sm },
  title: { fontSize: FontSize.md, fontWeight: '500', color: Colors.text, flex: 1 },
  titleUnread: { fontWeight: '700' },
  time: { fontSize: FontSize.sm, color: Colors.textSecondary },
  body: { fontSize: FontSize.md, color: Colors.textSecondary, lineHeight: 22 },
  unreadDot: { width: 10, height: 10, borderRadius: 5, backgroundColor: Colors.primary },
  seenBtn: {
    minHeight: 48, marginHorizontal: Spacing.md, marginBottom: Spacing.md,
    borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border,
    alignItems: 'center', justifyContent: 'center', backgroundColor: Colors.surface,
  },
  seenText: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text },
  footer: { padding: Spacing.md, gap: Spacing.sm },
  moreBtn: { minHeight: 48, alignItems: 'center', justifyContent: 'center', borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.primary },
  primaryBtn: { minHeight: 48, minWidth: 160, alignItems: 'center', justifyContent: 'center', borderRadius: BorderRadius.md, backgroundColor: Colors.primary, marginTop: Spacing.sm },
  primaryText: { fontSize: FontSize.md, fontWeight: '700', color: '#fff' },
  empty: { flex: 1, justifyContent: 'center', alignItems: 'center', paddingHorizontal: Spacing.xl, gap: Spacing.sm },
  emptyTitle: { fontSize: FontSize.lg, fontWeight: '600', color: Colors.text, textAlign: 'center' },
  emptyDesc: { fontSize: FontSize.md, color: Colors.textSecondary, textAlign: 'center' },
});
