import React, { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { useFocusEffect } from '@react-navigation/native';
import {
  View, Text, StyleSheet, ScrollView, TouchableOpacity, ActivityIndicator, RefreshControl, Modal, Linking,
} from 'react-native';
import api from '../../services/api';
import Button from '../Button';
import { waLink } from '../../utils/contact';
import { fillTemplate, DEFAULT_TEMPLATES } from '../../utils/reminderMessages';
import { makeLatest, safeParty, missingYear } from '../../utils/reminderLoad';
import { occasionByKey } from '../../utils/occasions';
import { Colors, FontSize, Spacing, BorderRadius } from '../../constants/theme';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const EMOJI = {
  birthday: '🎂', anniversary: '💑', valentines: '❤️', mothers_day: '🌷', karwa_chauth: '🌙', rakhi: '🧿',
  diwali: '🪔', new_year: '🎉', sympathy: '🕊️', get_well: '💐', congratulations: '🎊', new_baby: '👶', other: '🌸',
};
const GROUPS = [['today', 'Today'], ['week', 'This week'], ['later', 'Later']];

// '2026-12-11' -> '11 Dec', or '11 Dec 2024' when withYear.
export function dayText(iso, withYear) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
  if (!m) return '';
  const base = `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]}`;
  return withYear ? `${base} ${m[1]}` : base;
}

const occasionName = (it) => (it.occasion === 'other' && it.occasion_label) || occasionByKey(it.occasion)?.label || 'occasion';
const festivalName = (k) => occasionByKey(k)?.label || k;
const rupees = (n) => `₹${Number(n).toLocaleString('en-IN')}`;

function groupOf(it) {
  if (it.days_away <= 0) return 'today';
  return it.days_away <= 7 ? 'week' : 'later';
}

function sentLine(it) {
  const who = it.sender.name || 'They';
  if (!it.times.length) return null;
  const dates = it.times.map((d) => dayText(d, true)).join(', ');
  return `${who} sent flowers on ${dates}${it.last_amount ? ` · usually ${rupees(it.last_amount)}` : ''}`;
}

export default function RemindersTab({ isOwner, navigation }) {
  const [range, setRange] = useState('7'); // '7' | '30' | 'quiet'
  const [items, setItems] = useState([]);
  const [missing, setMissing] = useState([]);
  const [missingYears, setMissingYears] = useState({});
  const latest = useRef(makeLatest()).current;
  const sending = useRef(new Set()).current;
  const rangeRef = useRef(range);
  const [templates, setTemplates] = useState(DEFAULT_TEMPLATES);
  const [shop, setShop] = useState('');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [menuFor, setMenuFor] = useState(null);
  const [busyKey, setBusyKey] = useState(null);

  const load = useCallback(async (r, isRefresh) => {
    const id = latest.next();
    if (!isRefresh) setLoading(true);
    setError('');
    try {
      const res = r === 'quiet' ? await api.getQuietCustomers() : await api.getReminders(r === '30' ? 30 : 7);
      if (!latest.isCurrent(id)) return;
      const d = res.data || {};
      setItems(d.items || []);
      setMissingYears(d.missing_years || {});
      setMissing(r === 'quiet' ? [] : (d.missing_festivals || []));
      if (d.templates) setTemplates({ ...DEFAULT_TEMPLATES, ...d.templates });
      setShop(d.shop_name || '');
    } catch (e) {
      if (!latest.isCurrent(id)) return;
      setItems([]);
      setError(e.message || 'The list did not load. Check your connection and tap Try again.');
    } finally {
      if (latest.isCurrent(id)) { setLoading(false); setRefreshing(false); }
    }
  }, [latest]);

  // Items from another chip must never be drawn under this one.
  const switchRange = (k) => { setItems([]); setRange(k); };
  useEffect(() => { rangeRef.current = range; load(range); }, [range, load]);
  // Back from Customer reminders (or any other screen): fetch again.
  useFocusEffect(useCallback(() => { load(rangeRef.current, true); }, [load]));

  const removeLocal = (key) => setItems((prev) => prev.filter((x) => (x.key || `q${x.customer_id}`) !== key));

  const openWhatsApp = (phone, text) => {
    Linking.openURL(waLink(phone, text)).catch(() => {});
  };

  // Open WhatsApp with the message, then record it. A failed record never loses the list.
  const message = async (it, who) => {
    const lock = `${it.key}|${who}`;
    if (sending.has(lock)) return;
    sending.add(lock);
    setActionError('');
    const vars = {
      sender: it.sender.name, receiver: it.receiver.name, relation: it.receiver.relation || '',
      occasion: occasionName(it), date: dayText(it.date), shop,
    };
    const toSender = who === 'sender';
    const text = fillTemplate(toSender ? templates.sender : templates.receiver, vars);
    openWhatsApp(toSender ? it.sender.phone : it.receiver.phone, text);
    try {
      await api.reminderAction(it.key, it.year, toSender ? 'messaged_sender' : 'wished_receiver');
      const done = { ...it.done, [toSender ? 'messaged_sender' : 'wished_receiver']: true };
      const senderDone = done.messaged_sender || !it.sender.phone;
      const receiverDone = done.wished_receiver || !it.receiver.phone;
      if (senderDone && receiverDone) removeLocal(it.key);
      else setItems((prev) => prev.map((x) => (x.key === it.key ? { ...x, done } : x)));
    } catch (e) {
      setActionError(`WhatsApp opened, but we couldn't mark this as messaged. Tap Done ▾ → Ordered or Skip this year when you are finished, or pull down to try again. ${e.message || ''}`.trim());
    } finally {
      sending.delete(lock);
    }
  };

  const markDone = async (it, action) => {
    setMenuFor(null);
    setActionError('');
    setBusyKey(it.key);
    try {
      await api.reminderAction(it.key, it.year, action);
      removeLocal(it.key);
    } catch (e) {
      setActionError(e.message || 'That did not save. Tap it again.');
    } finally {
      setBusyKey(null);
    }
  };

  const messageQuiet = async (c) => {
    const lock = `q${c.customer_id}|wa`;
    if (sending.has(lock)) return;
    sending.add(lock);
    setActionError('');
    openWhatsApp(c.phone, fillTemplate(templates.quiet, { sender: c.name, shop }));
    try {
      await api.quietAction(c.customer_id, 'quiet_messaged');
      removeLocal(`q${c.customer_id}`);
    } catch (e) {
      setActionError(`WhatsApp opened, but we couldn't mark this as messaged. Tap Don't remind when you are finished, or pull down to try again. ${e.message || ''}`.trim());
    } finally {
      sending.delete(lock);
    }
  };

  const dontRemind = async (c) => {
    setActionError('');
    setBusyKey(`q${c.customer_id}`);
    try {
      await api.quietAction(c.customer_id, 'quiet_never');
      removeLocal(`q${c.customer_id}`);
    } catch (e) {
      setActionError(e.message || 'That did not save. Tap it again.');
    } finally {
      setBusyKey(null);
    }
  };

  const grouped = useMemo(() => {
    const g = { today: [], week: [], later: [] };
    if (range !== 'quiet') for (const it of items) g[groupOf(it)].push(it);
    return g;
  }, [items, range]);

  const chip = (key, label) => (
    <TouchableOpacity
      key={key}
      style={[styles.chip, range === key && styles.chipOn]}
      onPress={() => switchRange(key)}
      accessibilityRole="button"
      accessibilityState={{ selected: range === key }}
    >
      <Text style={[styles.chipText, range === key && styles.chipTextOn]}>{label}</Text>
    </TouchableOpacity>
  );

  const renderCard = (raw) => {
    const it = { ...raw, sender: safeParty(raw.sender), receiver: safeParty(raw.receiver), times: raw.times || [], done: raw.done || {} };
    const name = occasionName(it);
    const sent = sentLine(it);
    const forWhom = it.receiver.name ? `for ${it.receiver.name}` : (it.receiver.phone ? 'for the receiver' : '');
    return (
      <View key={it.key} style={styles.card}>
        <Text style={styles.cardTitle}>{EMOJI[it.occasion] || '🌸'} {name}{it.days_away <= 0 ? ' · today' : ''}</Text>
        <Text style={styles.cardSub}>{[forWhom, dayText(it.date)].filter(Boolean).join(' · ')}</Text>
        {sent ? <Text style={styles.cardMeta}>{sent}</Text> : null}
        <View style={styles.btnRow}>
          {it.sender.phone && !it.done.messaged_sender ? (
            <TouchableOpacity style={[styles.btn, styles.btnGreen]} onPress={() => message(it, 'sender')} accessibilityRole="button" accessibilityLabel={`WhatsApp ${it.sender.name || 'sender'}`}>
              <Text style={styles.btnGreenText} numberOfLines={1}>WhatsApp {it.sender.name || 'sender'}</Text>
            </TouchableOpacity>
          ) : null}
          {it.receiver.phone && !it.done.wished_receiver ? (
            <TouchableOpacity style={[styles.btn, styles.btnLine]} onPress={() => message(it, 'receiver')} accessibilityRole="button" accessibilityLabel={`Wish ${it.receiver.name || 'receiver'}`}>
              <Text style={styles.btnLineText} numberOfLines={1}>Wish {it.receiver.name || 'receiver'}</Text>
            </TouchableOpacity>
          ) : null}
          <TouchableOpacity style={[styles.btn, styles.btnLine]} onPress={() => setMenuFor(it)} disabled={busyKey === it.key} accessibilityRole="button" accessibilityLabel="Done options">
            <Text style={styles.btnLineText}>Done ▾</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  };

  const renderQuiet = (c) => (
    <View key={c.customer_id} style={styles.card}>
      <Text style={styles.cardTitle}>{c.name || 'Customer'}</Text>
      <Text style={styles.cardMeta}>{c.orders} orders · last order {dayText(c.last_order, true)}</Text>
      <View style={styles.btnRow}>
        {c.phone ? (
          <TouchableOpacity style={[styles.btn, styles.btnGreen]} onPress={() => messageQuiet(c)} accessibilityRole="button" accessibilityLabel={`WhatsApp ${c.name}`}>
            <Text style={styles.btnGreenText} numberOfLines={1}>WhatsApp {c.name}</Text>
          </TouchableOpacity>
        ) : null}
        <TouchableOpacity style={[styles.btn, styles.btnLine]} onPress={() => dontRemind(c)} disabled={busyKey === `q${c.customer_id}`} accessibilityRole="button" accessibilityLabel={`Don't remind about ${c.name}`}>
          <Text style={styles.btnLineText}>Don't remind</Text>
        </TouchableOpacity>
      </View>
    </View>
  );

  const quietItems = range === 'quiet' ? items.map((c) => ({ ...c, key: `q${c.customer_id}` })) : [];
  const empty = !loading && !error && items.length === 0;

  return (
    <View style={{ flex: 1 }}>
      <View style={styles.chipRow}>
        {chip('7', 'Next 7 days')}
        {chip('30', '30 days')}
        {chip('quiet', 'Gone quiet')}
      </View>

      {loading ? (
        <View style={styles.center}><ActivityIndicator size="large" color={Colors.primary} /></View>
      ) : error ? (
        <View style={styles.center}>
          <Text style={styles.body}>{error}</Text>
          <Button title="Try again" onPress={() => load(range)} style={{ marginTop: Spacing.md }} />
        </View>
      ) : (
        <ScrollView
          contentContainerStyle={styles.content}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); load(range, true); }} colors={[Colors.primary]} />}
        >
          {actionError ? <Text style={styles.errorBox} accessibilityLiveRegion="polite">{actionError}</Text> : null}

          {missing.map((k) => (
            <View key={k} style={styles.banner}>
              <Text style={styles.bannerText}>Add the {missingYear(missingYears, k, new Date().getFullYear())} date for {festivalName(k)} in Settings → Customer reminders to see its reminders.</Text>
              {isOwner ? (
                <TouchableOpacity style={styles.bannerBtn} onPress={() => navigation.navigate('ReminderSettings')} accessibilityRole="button">
                  <Text style={styles.bannerBtnText}>Open Customer reminders</Text>
                </TouchableOpacity>
              ) : null}
            </View>
          ))}

          {empty ? (
            <Text style={styles.emptyText}>
              {range === 'quiet' ? 'Nobody has gone quiet.' : `No reminders in the next ${range} days.`}
            </Text>
          ) : null}

          {range === 'quiet'
            ? quietItems.map(renderQuiet)
            : GROUPS.map(([k, label]) => (grouped[k].length ? (
              <View key={k}>
                <Text style={styles.groupHead}>{label}</Text>
                {grouped[k].map(renderCard)}
              </View>
            ) : null))}
        </ScrollView>
      )}

      <Modal visible={!!menuFor} transparent animationType="fade" onRequestClose={() => setMenuFor(null)}>
        <TouchableOpacity style={styles.backdrop} activeOpacity={1} onPress={() => setMenuFor(null)}>
          <TouchableOpacity activeOpacity={1} style={styles.sheet} onPress={() => {}}>
            <Text style={styles.sheetTitle}>Done with this reminder?</Text>
            {[
              ['ordered', 'Ordered', 'They already ordered.'],
              ['skip', 'Skip this year', 'Hide it for this year only.'],
              ['never', 'Never remind', 'Stop reminding for this occasion.'],
            ].map(([a, label, hint]) => (
              <TouchableOpacity key={a} style={styles.sheetRow} onPress={() => markDone(menuFor, a)} accessibilityRole="button" accessibilityLabel={label}>
                <Text style={styles.sheetLabel}>{label}</Text>
                <Text style={styles.sheetHint}>{hint}</Text>
              </TouchableOpacity>
            ))}
            <TouchableOpacity style={styles.sheetCancel} onPress={() => setMenuFor(null)} accessibilityRole="button">
              <Text style={styles.sheetCancelText}>Cancel</Text>
            </TouchableOpacity>
          </TouchableOpacity>
        </TouchableOpacity>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  chipRow: { flexDirection: 'row', gap: Spacing.sm, padding: Spacing.md, paddingBottom: Spacing.sm, flexWrap: 'wrap' },
  chip: { minHeight: 44, paddingHorizontal: Spacing.md, borderRadius: BorderRadius.full, borderWidth: 1, borderColor: Colors.border, backgroundColor: Colors.surface, justifyContent: 'center' },
  chipOn: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  chipText: { fontSize: FontSize.md, color: Colors.textSecondary, fontWeight: '600' },
  chipTextOn: { color: Colors.white, fontWeight: '800' },
  content: { padding: Spacing.md, paddingTop: Spacing.xs, paddingBottom: 100, width: '100%', maxWidth: 800, alignSelf: 'center' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: Spacing.lg },
  body: { fontSize: FontSize.md, color: Colors.text, textAlign: 'center' },
  groupHead: { fontSize: FontSize.sm, fontWeight: '800', color: Colors.textSecondary, textTransform: 'uppercase', marginTop: Spacing.md, marginBottom: Spacing.sm },
  card: { backgroundColor: Colors.surface, borderRadius: BorderRadius.lg, borderWidth: 1, borderColor: Colors.border, padding: Spacing.md, marginBottom: Spacing.sm },
  cardTitle: { fontSize: FontSize.lg, fontWeight: '800', color: Colors.text },
  cardSub: { fontSize: FontSize.md, color: Colors.text, marginTop: 2 },
  cardMeta: { fontSize: FontSize.md, color: Colors.textSecondary, marginTop: 4 },
  btnRow: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.sm, marginTop: Spacing.md },
  btn: { minHeight: 48, paddingHorizontal: Spacing.md, borderRadius: BorderRadius.md, alignItems: 'center', justifyContent: 'center', maxWidth: '100%' },
  btnGreen: { backgroundColor: '#2E7D32' },
  btnGreenText: { color: Colors.white, fontSize: FontSize.md, fontWeight: '800' },
  btnLine: { borderWidth: 1, borderColor: Colors.border, backgroundColor: Colors.background },
  btnLineText: { color: Colors.text, fontSize: FontSize.md, fontWeight: '700' },
  emptyText: { fontSize: FontSize.md, color: Colors.textSecondary, textAlign: 'center', marginTop: Spacing.xl },
  errorBox: { backgroundColor: Colors.error + '15', color: Colors.error, padding: Spacing.sm, borderRadius: BorderRadius.md, marginBottom: Spacing.sm, fontSize: FontSize.md },
  banner: { backgroundColor: Colors.primary + '10', borderRadius: BorderRadius.md, padding: Spacing.md, marginBottom: Spacing.sm, borderWidth: 1, borderColor: Colors.primary + '30' },
  bannerText: { fontSize: FontSize.md, color: Colors.text },
  bannerBtn: { minHeight: 48, justifyContent: 'center', marginTop: Spacing.xs },
  bannerBtnText: { color: Colors.primary, fontWeight: '800', fontSize: FontSize.md },
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.4)', justifyContent: 'center', alignItems: 'center', padding: Spacing.md },
  sheet: { width: '100%', maxWidth: 420, backgroundColor: Colors.surface, borderRadius: BorderRadius.lg, padding: Spacing.md },
  sheetTitle: { fontSize: FontSize.lg, fontWeight: '800', color: Colors.text, marginBottom: Spacing.sm },
  sheetRow: { minHeight: 56, justifyContent: 'center', paddingVertical: Spacing.sm, borderTopWidth: 1, borderTopColor: Colors.border },
  sheetLabel: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text },
  sheetHint: { fontSize: FontSize.sm, color: Colors.textSecondary },
  sheetCancel: { minHeight: 48, alignItems: 'center', justifyContent: 'center', borderTopWidth: 1, borderTopColor: Colors.border },
  sheetCancelText: { fontSize: FontSize.md, color: Colors.textSecondary, fontWeight: '700' },
});
