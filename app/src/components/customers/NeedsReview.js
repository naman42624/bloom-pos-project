// Needs review: name clashes, slips without a phone, and customers who may be the same person.
import React, { useState, useCallback, useRef } from 'react';
import { View, Text, TextInput, TouchableOpacity, StyleSheet, ScrollView, ActivityIndicator } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import api from '../../services/api';
import { makeLatest } from '../../utils/reminderLoad';
import { Colors, FontSize, Spacing, BorderRadius, TouchTarget } from '../../constants/theme';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dayText = (iso) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
  if (!m) return 'No date';
  return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]}${m[1] === '2000' ? '' : ` ${m[1]}`}`;
};

function Btn({ title, onPress, disabled, tone }) {
  return (
    <TouchableOpacity style={[styles.btn, tone === 'main' && styles.btnMain, disabled && { opacity: 0.5 }]} onPress={onPress} disabled={disabled}
      accessibilityRole="button" accessibilityLabel={title}>
      <Text style={[styles.btnText, tone === 'main' && { color: Colors.white }]} numberOfLines={2}>{title}</Text>
    </TouchableOpacity>
  );
}

function ClashCard({ slip, party, busy, onChoose }) {
  const slipName = slip[`${party}_name`] || '';
  const saved = slip[`${party}_customer_name`] || '';
  const phone = slip[`${party}_phone_raw`] || '';
  return (
    <View style={styles.card}>
      <Text style={styles.cardTitle}>{party === 'sender' ? 'Sender' : 'Receiver'}: slip says "{slipName}"</Text>
      <Text style={styles.meta}>{phone ? `Phone ${phone} is saved as "${saved}".` : `Saved as "${saved}".`} Slip dated {dayText(slip.slip_date)}.</Text>
      <Text style={styles.ask}>Are they the same person?</Text>
      <Btn title={`Same person, keep "${saved}"`} disabled={busy} onPress={() => onChoose('keep')} />
      <Btn title={`Same person, rename to "${slipName}"`} disabled={busy} onPress={() => onChoose('rename')} />
      <Btn title="Shared phone (family or office)" disabled={busy} onPress={() => onChoose('shared')} />
    </View>
  );
}

function UnlinkedCard({ slip, busy, onLink }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [found, setFound] = useState([]);
  const [msg, setMsg] = useState('');
  const latest = useRef(makeLatest()).current;
  const search = (t) => {
    setQ(t);
    const id = latest.next();
    if (t.trim().length < 2) { setFound([]); setMsg(''); return; }
    api.customerSearch(t.trim()).then((res) => {
      if (!latest.isCurrent(id)) return;
      const list = ((res && res.data) || []).filter((c) => c.id);
      setFound(list.slice(0, 8));
      setMsg(list.length ? '' : 'No customer found. Try a different name or number.');
    }).catch((e) => { if (latest.isCurrent(id)) { setFound([]); setMsg(e.message || 'The search did not work. Try again.'); } });
  };
  return (
    <View style={styles.card}>
      <Text style={styles.cardTitle}>{slip.sender_name || 'No sender name'} → {slip.receiver_name || 'No receiver name'}</Text>
      <Text style={styles.meta}>{dayText(slip.slip_date)}{slip.address ? ` · ${slip.address}` : ''}</Text>
      {(slip.suggestions || []).length ? <Text style={styles.ask}>Is the sender one of these?</Text> : null}
      {(slip.suggestions || []).map((s) => (
        <Btn key={s.customer_id} tone="main" disabled={busy} onPress={() => onLink(s.customer_id)}
          title={`Link to ${s.name}${s.phone ? ` · ${s.phone}` : ''} (${s.why})`} />
      ))}
      {open ? (
        <View>
          <TextInput style={styles.input} value={q} onChangeText={search} placeholder="Type a name or phone number" placeholderTextColor={Colors.textLight}
            autoFocus accessibilityLabel="Search a customer" />
          {msg ? <Text style={styles.meta}>{msg}</Text> : null}
          {found.map((c) => (
            <Btn key={c.id} disabled={busy} onPress={() => onLink(c.id)} title={`Link to ${c.name}${c.phone ? ` · ${c.phone}` : ''}`} />
          ))}
        </View>
      ) : <Btn title="Search a customer" onPress={() => setOpen(true)} />}
    </View>
  );
}

export default function NeedsReview({ navigation, onChanged, onBack }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [busyKey, setBusyKey] = useState(null);
  const lock = useRef(new Set()).current;
  const latest = useRef(makeLatest()).current;

  const load = useCallback(async () => {
    const id = latest.next();
    try {
      const res = await api.getSlipReview();
      if (!latest.isCurrent(id)) return;
      setData(res.data || { clashes: [], unlinked: [], possible_same: [] });
      setError('');
      if (onChanged) onChanged(res.data);
    } catch (e) {
      if (!latest.isCurrent(id)) return;
      setData((d) => d || { clashes: [], unlinked: [], possible_same: [] });
      setError(e.message || 'The list did not load. Check your connection and open Needs review again.');
    }
  }, [latest, onChanged]);
  useFocusEffect(useCallback(() => { load(); }, [load]));

  const run = async (key, fn, okNote) => {
    if (lock.has(key)) return;
    lock.add(key); setBusyKey(key); setNote(''); setError('');
    try { const r = await fn(); setNote(typeof okNote === 'function' ? okNote(r) : okNote); await load(); }
    catch (e) { setError(e.message || 'That did not work. Check your connection and tap it again.'); }
    finally { lock.delete(key); setBusyKey(null); }
  };

  if (!data) return <View style={styles.center}><ActivityIndicator color={Colors.primary} /></View>;
  const empty = !data.clashes.length && !data.unlinked.length && !data.possible_same.length;

  return (
    <ScrollView contentContainerStyle={styles.pad}>
      <View style={styles.col}>
        <TouchableOpacity style={styles.back} onPress={onBack} accessibilityRole="button" accessibilityLabel="Back to customers">
          <Text style={styles.backText}>‹ Back to customers</Text>
        </TouchableOpacity>
        <Text style={styles.title}>Needs review</Text>
        {error ? <Text style={styles.error} accessibilityRole="alert">{error}</Text> : null}
        {note ? <Text style={styles.done} accessibilityLiveRegion="polite">{note}</Text> : null}
        {empty && !error ? <Text style={styles.empty}>Nothing to review. All slips are matched.</Text> : null}

        {data.clashes.length ? <Text style={styles.section}>Name clashes ({data.clashes.length})</Text> : null}
        {data.clashes.map((s) => ['sender', 'receiver'].filter((p) => Number(s[`${p}_clash`])).map((p) => (
          <ClashCard key={`${s.id}-${p}`} slip={s} party={p} busy={busyKey === `c${s.id}${p}`}
            onChoose={(choice) => run(`c${s.id}${p}`, () => api.resolveSlip(s.id, p, choice), 'Done. That slip is sorted.')} />
        )))}

        {data.unlinked.length ? <Text style={styles.section}>Slips without a phone ({data.unlinked.length})</Text> : null}
        {data.unlinked.map((s) => (
          <UnlinkedCard key={s.id} slip={s} busy={busyKey === `u${s.id}`}
            onLink={(cid) => run(`u${s.id}`, () => api.linkSlip(s.id, cid),
              (r) => (r && r.data && r.data.review_status === 'name_clash' ? 'Linked. The name differs from the saved one, so it moved to Name clashes.' : 'Linked.'))} />
        ))}

        {data.possible_same.length ? <Text style={styles.section}>Possibly the same person ({data.possible_same.length})</Text> : null}
        {data.possible_same.map((g) => (
          <View key={g.key} style={styles.card}>
            <Text style={styles.ask}>These profiles have the same phone number. Open each to compare.</Text>
            <View style={styles.sideBySide}>
              {g.customers.map((c) => (
                <TouchableOpacity key={c.id} style={styles.profile} onPress={() => navigation && navigation.navigate('CustomerDetail', { customerId: c.id })}
                  accessibilityRole="button" accessibilityLabel={`Open ${c.name}`}>
                  <Text style={styles.cardTitle} numberOfLines={2}>{c.name}</Text>
                  <Text style={styles.meta}>{c.phone}</Text>
                  <Text style={styles.open}>Open profile ›</Text>
                </TouchableOpacity>
              ))}
            </View>
          </View>
        ))}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  pad: { padding: Spacing.md, paddingBottom: 80 },
  col: { width: '100%', maxWidth: 640, alignSelf: 'center' },
  back: { minHeight: TouchTarget.minHeight, justifyContent: 'center' },
  backText: { fontSize: FontSize.md, fontWeight: '700', color: Colors.primary },
  title: { fontSize: FontSize.lg, fontWeight: '800', color: Colors.text, marginBottom: Spacing.sm },
  section: { fontSize: FontSize.md, fontWeight: '800', color: Colors.text, marginTop: Spacing.md, marginBottom: Spacing.sm },
  card: { backgroundColor: Colors.white, borderWidth: 1, borderColor: Colors.border, borderRadius: BorderRadius.md, padding: Spacing.md, marginBottom: Spacing.sm },
  cardTitle: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text },
  meta: { fontSize: FontSize.sm, color: Colors.textSecondary, marginTop: 2, marginBottom: 4 },
  ask: { fontSize: FontSize.sm, fontWeight: '700', color: Colors.textSecondary, marginTop: 6, marginBottom: 6 },
  btn: { minHeight: TouchTarget.minHeight, justifyContent: 'center', paddingHorizontal: Spacing.md, paddingVertical: 8, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border, backgroundColor: Colors.white, marginBottom: Spacing.sm },
  btnMain: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  btnText: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  input: { minHeight: TouchTarget.minHeight, borderWidth: 1, borderColor: Colors.border, borderRadius: BorderRadius.md, paddingHorizontal: Spacing.md, fontSize: FontSize.md, color: Colors.text, backgroundColor: Colors.white, marginBottom: Spacing.sm },
  sideBySide: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.sm },
  profile: { flex: 1, minWidth: 140, minHeight: TouchTarget.minHeight, padding: Spacing.sm, borderRadius: BorderRadius.md, backgroundColor: Colors.surfaceAlt, borderWidth: 1, borderColor: Colors.border },
  open: { fontSize: FontSize.sm, fontWeight: '700', color: Colors.primary },
  error: { fontSize: FontSize.md, color: Colors.error, fontWeight: '600', marginBottom: Spacing.sm },
  done: { fontSize: FontSize.md, color: Colors.success, fontWeight: '700', marginBottom: Spacing.sm },
  empty: { fontSize: FontSize.md, color: Colors.textLight, textAlign: 'center', marginTop: Spacing.lg },
});
