// Type an old paper slip. Built for speed: Save & next slip keeps the date and occasion and clears the rest.
import React, { useState, useRef, useEffect, useCallback } from 'react';
import { View, Text, TextInput, TouchableOpacity, StyleSheet, ScrollView, KeyboardAvoidingView, Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import api from '../../services/api';
import Button from '../Button';
import OccasionPicker from '../OccasionPicker';
import SavedAsNote from '../SavedAsNote';
import SlipDateField from './SlipDateField';
import useSubmitGuard from '../../hooks/useSubmitGuard';
import { appAlert, showConfirm } from '../../utils/alert';
import { savedAsText } from '../../utils/customerNames';
import { slipFormProblem, slipPayload, carryOver, emptySlip, slipToForm, lookupKey, slipDayText, RELATIONS,
  swapParties, fillFromLastSlip, lastSlipLabel, shiftSlipDay, nameAfterMatch } from '../../utils/slipForm';
import { makeLatest } from '../../utils/reminderLoad';
import { Colors, FontSize, Spacing, BorderRadius, TouchTarget } from '../../constants/theme';

const COUNT_KEY = '@slips_added_today';
const localToday = () => { const d = new Date(); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; };

const CHOICES = [['keep', 'Keep'], ['rename', 'Rename to'], ['shared', 'Shared phone']];

function Chip({ label, on, onPress, hint }) {
  return (
    <TouchableOpacity style={[styles.chip, on && styles.chipOn]} onPress={onPress} accessibilityRole="button"
      accessibilityState={{ selected: !!on }} accessibilityLabel={hint || label}>
      <Text style={[styles.chipText, on && styles.chipTextOn]}>{label}</Text>
    </TouchableOpacity>
  );
}

// A row of tap-to-fill suggestions. Values equal to what is already typed are left out.
function Suggestions({ values, current, onPick, label, disabled }) {
  const cur = String(current || '').trim().toLowerCase();
  const list = (values || []).filter((v) => v && v.trim().toLowerCase() !== cur);
  if (!list.length || disabled) return null;
  return (
    <View style={styles.row} accessibilityLabel={label}>
      {list.map((v) => (
        <TouchableOpacity key={v} style={styles.sug} onPress={() => onPick(v)} accessibilityRole="button" accessibilityLabel={`Fill: ${v}`}>
          <Text style={styles.sugText} numberOfLines={1}>{v}</Text>
        </TouchableOpacity>
      ))}
    </View>
  );
}

// One phone box with the live "already a customer" match and the three name choices.
function PartyBlock({ title, phoneLabel, nameLabel, phone, name, match, choice, onPhone, onName, onChoice, phoneRef, nameRef, onNameSubmit, disabled }) {
  const differs = !!(match && savedAsText(match.name, name));
  return (
    <View>
      <Text style={styles.label}>{phoneLabel}</Text>
      <TextInput ref={phoneRef} editable={!disabled} style={styles.input} value={phone} onChangeText={onPhone} placeholder="10-digit mobile number"
        placeholderTextColor={Colors.textLight} keyboardType="phone-pad" accessibilityLabel={phoneLabel}
        returnKeyType="next" blurOnSubmit={false} onSubmitEditing={() => nameRef && nameRef.current && nameRef.current.focus()} />
      {match ? (
        <TouchableOpacity style={styles.match} onPress={() => onName(match.name)} accessibilityRole="button"
          accessibilityLabel={`${match.name}, ${match.order_count} orders. Tap to fill the name.`}>
          <Text style={styles.matchText}>✓ {match.name} · {match.order_count} order{match.order_count === 1 ? '' : 's'}{String(name || '').trim() === match.name ? '' : ' — tap to fill name'}</Text>
        </TouchableOpacity>
      ) : null}
      <Text style={styles.label}>{nameLabel}</Text>
      <TextInput ref={nameRef} editable={!disabled} style={styles.input} value={name} onChangeText={onName} placeholder="Name as written on the slip"
        placeholderTextColor={Colors.textLight} accessibilityLabel={nameLabel} returnKeyType="next" blurOnSubmit={false} onSubmitEditing={onNameSubmit} />
      {match ? <SavedAsNote savedName={match.name} typedName={name} /> : null}
      {differs ? (
        <View style={styles.choiceRow}>
          {CHOICES.map(([k, t]) => (
            <Chip key={k} on={choice === k}
              label={k === 'keep' ? `Keep "${match.name}"` : k === 'rename' ? `Rename to "${name.trim()}"` : t}
              hint={`${title}: ${k === 'keep' ? `keep ${match.name}` : k === 'rename' ? `rename to ${name.trim()}` : 'shared phone'}`}
              onPress={() => onChoice(k)} />
          ))}
        </View>
      ) : null}
    </View>
  );
}

// slip: edit that saved slip instead of typing a new one. onDone runs after a save or delete; onCancel closes without saving.
export default function SlipForm({ active = true, slip = null, onDone, onCancel }) {
  const guard = useSubmitGuard();
  const editing = !!slip;
  const [f, setF] = useState(() => (slip ? slipToForm(slip) : emptySlip()));
  const [match, setMatch] = useState({ sender: null, receiver: null });
  const [choice, setChoice] = useState({ sender: 'keep', receiver: 'keep' });
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const [added, setAdded] = useState({ day: '', n: 0 });
  // Recomputed on every render, so the number drops to 0 when the date changes.
  const today = added.day === localToday() ? added.n : 0;
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const firstRef = useRef(null);
  const refs = { senderName: useRef(null), receiverPhone: useRef(null), receiverName: useRef(null), address: useRef(null), items: useRef(null), amount: useRef(null) };
  const focus = (r) => () => { if (r.current && r.current.focus) r.current.focus(); };
  const latest = useRef({ sender: makeLatest(), receiver: makeLatest(), address: makeLatest() }).current;
  const [addrSug, setAddrSug] = useState([]);
  // The name each phone match filled in, so a corrected phone can replace it (typed names are never touched).
  const autoName = useRef({ sender: '', receiver: '' });
  const addrTimer = useRef(null);
  const [recents, setRecents] = useState({ items: [], card_messages: [] });
  const set = (k) => (v) => setF((p) => ({ ...p, [k]: v }));

  useEffect(() => {
    AsyncStorage.getItem(COUNT_KEY).then((raw) => {
      try { const o = JSON.parse(raw); if (o && o.day) setAdded({ day: o.day, n: Number(o.n) || 0 }); } catch (e) { /* none yet */ }
    }).catch(() => {});
  }, []);

  const loadRecents = useCallback(() => {
    api.slipRecents().then((res) => {
      const d = (res && res.data) || {};
      setRecents({ items: Array.isArray(d.items) ? d.items : [], card_messages: Array.isArray(d.card_messages) ? d.card_messages : [] });
    }).catch(() => {});
  }, []);
  useEffect(() => { if (active) loadRecents(); }, [active, loadRecents]);
  useEffect(() => () => { if (addrTimer.current) clearTimeout(addrTimer.current); }, []);

  // Live match: when a phone has 10 digits, ask who it is. A late answer for an older number is ignored.
  const applyName = useCallback((party, found) => {
    setF((p) => {
      const r = nameAfterMatch(p[`${party}_name`], autoName.current[party], found);
      autoName.current[party] = r.auto;
      return r.name === p[`${party}_name`] ? p : { ...p, [`${party}_name`]: r.name };
    });
  }, []);

  const lookup = useCallback((party, phone) => {
    const key = lookupKey(phone);
    const id = latest[party].next();
    if (!key) { setMatch((m) => ({ ...m, [party]: null })); applyName(party, null); return; }
    api.phoneMatch(key).then((res) => {
      if (!latest[party].isCurrent(id)) return;
      const d = res && res.data;
      const found = d && d.name ? {
        name: d.name, order_count: Number(d.order_count || 0),
        addresses: Array.isArray(d.addresses) ? d.addresses : [], last_slip: d.last_slip || null,
      } : null;
      setMatch((m) => ({ ...m, [party]: found }));
      setChoice((c) => ({ ...c, [party]: 'keep' }));
      // A known number fills an empty name box; a typed name is never replaced.
      applyName(party, found);
    }).catch(() => { if (latest[party].isCurrent(id)) { setMatch((m) => ({ ...m, [party]: null })); applyName(party, null); } });
  }, [latest, applyName]);

  const onPhone = (party) => (v) => { set(`${party}_phone`)(v); lookup(party, v); };

  // Address typeahead: asks after a short pause; an answer for older text is ignored.
  const onAddress = (v) => {
    set('address')(v);
    if (addrTimer.current) clearTimeout(addrTimer.current);
    const id = latest.address.next();
    const q = String(v || '').trim();
    if (q.length < 3) { setAddrSug([]); return; }
    addrTimer.current = setTimeout(() => {
      api.addressSuggest(q).then((res) => {
        if (latest.address.isCurrent(id)) setAddrSug(Array.isArray(res && res.data) ? res.data : []);
      }).catch(() => { if (latest.address.isCurrent(id)) setAddrSug([]); });
    }, 250);
  };
  const pickAddress = (v) => { latest.address.next(); setAddrSug([]); set('address')(v); };

  // The receiver's saved addresses; with no receiver number typed, the sender's.
  const savedAddrs = lookupKey(f.receiver_phone)
    ? ((match.receiver && match.receiver.addresses) || [])
    : ((match.sender && match.sender.addresses) || []);
  const curAddr = String(f.address || '').trim().toLowerCase();
  const typed = addrSug.filter((a) => a.toLowerCase() !== curAddr && !savedAddrs.some((x) => x.toLowerCase() === a.toLowerCase()));

  const lastSlip = match.sender && match.sender.last_slip;
  const lastFill = lastSlip ? fillFromLastSlip(f, lastSlip) : null;
  const lastUseful = !!lastFill && ['receiver_name', 'receiver_phone', 'relation', 'address'].some((k) => lastFill[k] !== f[k]);
  const useLastSlip = () => {
    if (!lastFill) return;
    const phoneChanged = lastFill.receiver_phone !== f.receiver_phone;
    setF(lastFill);
    if (phoneChanged) lookup('receiver', lastFill.receiver_phone);
  };

  const swap = () => {
    const a = autoName.current;
    autoName.current = { sender: a.receiver, receiver: a.sender };
    setF((p) => swapParties(p));
    setMatch((m) => ({ sender: m.receiver, receiver: m.sender }));
    setChoice((c) => ({ sender: c.receiver, receiver: c.sender }));
    // A lookup still on its way belongs to the old side: cancel it and ask again for both swapped numbers.
    latest.sender.next(); latest.receiver.next();
    if (lookupKey(f.receiver_phone)) lookup('sender', f.receiver_phone);
    if (lookupKey(f.sender_phone)) lookup('receiver', f.sender_phone);
  };

  const buildResolve = () => {
    const r = {};
    for (const p of ['sender', 'receiver']) {
      if (match[p] && savedAsText(match[p].name, f[`${p}_name`])) r[p] = choice[p];
    }
    return r;
  };

  const doSave = async (body, summary) => {
    if (saving.current) return;
    saving.current = true;
    setBusy(true);
    try {
      if (editing) {
        await api.updateSlip(slip.id, { ...body, note: slip.note || '' });
        if (onDone) onDone();
        return;
      }
      const res = await api.createSlip(body);
      const st = res && res.data && res.data.review_status;
      setDone(st === 'name_clash' ? `Saved ${summary}. The name differs from the saved one, so it is waiting in Needs review.`
        : st === 'unlinked' ? `Saved ${summary}. It has no phone number, so you can link it later in Needs review.`
          : `Saved ${summary}.`);
      const n = today + 1;
      setAdded({ day: localToday(), n });
      AsyncStorage.setItem(COUNT_KEY, JSON.stringify({ day: localToday(), n })).catch(() => {});
      setF((cur) => ({ ...emptySlip(), ...carryOver(cur) }));
      setMatch({ sender: null, receiver: null });
      setChoice({ sender: 'keep', receiver: 'keep' });
      latest.address.next(); latest.sender.next(); latest.receiver.next();
      autoName.current = { sender: '', receiver: '' };
      setAddrSug([]);
      loadRecents();
      setError('');
      setTimeout(() => { if (firstRef.current && firstRef.current.focus) firstRef.current.focus(); }, 120);
    } catch (e) {
      setDone('');
      setError(e.message || `This slip was not saved. Check your connection and tap ${editing ? 'Save changes' : 'Save & next slip'} again.`);
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };

  const handleSave = guard(async () => {
    setDone('');
    const problem = slipFormProblem(f);
    if (problem) { setError(problem); return; }
    setBusy(true);
    setError('');
    const body = slipPayload(f, buildResolve());
    const summary = `${f.sender_name.trim() || f.sender_phone.trim() || 'sender'} → ${f.receiver_name.trim() || f.receiver_phone.trim() || 'receiver'}`;
    let dupId = null;
    if (!editing) try { dupId = ((await api.checkSlipDuplicate(slipPayload(f))).data || {}).duplicate_of; } catch (e) { dupId = null; }
    if (dupId) {
      let line = '';
      try {
        const s = (await api.getSlip(dupId)).data || {};
        line = ` (${[slipDayText(s.slip_date), `${s.sender_name || 'Sender'} → ${s.receiver_name || 'Receiver'}`].filter(Boolean).join(', ')})`;
      } catch (e) { line = ''; }
      setBusy(false);
      appAlert('Possible duplicate', `This looks like a slip you already added${line}. Save anyway?`, [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Save anyway', onPress: () => doSave(body, summary) },
      ]);
      return;
    }
    await doSave(body, summary);
  });

  const handleDelete = () => showConfirm('Delete this slip?', 'It will be removed from this customer. This cannot be undone.', async () => {
    try { await api.deleteSlip(slip.id); if (onDone) onDone(); } catch (e) { setError(e.message || 'This slip was not deleted. Check your connection and try again.'); }
  }, { confirmLabel: 'Delete', destructive: true });

  const toggleNoDate = () => setF((p) => ({ ...p, no_date: !p.no_date, year_unknown: p.no_date ? p.year_unknown : false }));

  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView contentContainerStyle={styles.wrap} keyboardShouldPersistTaps="handled">
        <View style={styles.col}>
          <View style={styles.topRow}>
            <Text style={styles.title}>{editing ? 'Edit this old slip' : 'Type an old slip'}</Text>
            {editing ? null : <View style={styles.counter} accessibilityLabel={`Added today: ${today}`}><Text style={styles.counterText}>Added today: {today}</Text></View>}
          </View>

          <PartyBlock title="Sender" phoneLabel="Sender phone" nameLabel="Sender name" phone={f.sender_phone} name={f.sender_name}
            match={match.sender} choice={choice.sender} phoneRef={firstRef} nameRef={refs.senderName} onNameSubmit={focus(refs.receiverPhone)} disabled={busy}
            onPhone={onPhone('sender')} onName={set('sender_name')} onChoice={(k) => setChoice((c) => ({ ...c, sender: k }))} />
          {lastUseful && !busy ? (
            <TouchableOpacity style={styles.last} onPress={useLastSlip} accessibilityRole="button"
              accessibilityLabel={`${lastSlipLabel(lastSlip)}. Tap to fill the receiver, relation and address.`}>
              <Text style={styles.lastText} numberOfLines={2}>↺ {lastSlipLabel(lastSlip)}</Text>
            </TouchableOpacity>
          ) : null}

          <TouchableOpacity style={styles.swap} onPress={swap} disabled={busy} accessibilityRole="button"
            accessibilityLabel="Swap sender and receiver">
            <Text style={styles.swapText}>⇅ Swap sender ↔ receiver</Text>
          </TouchableOpacity>

          <PartyBlock title="Receiver" phoneLabel="Receiver phone" nameLabel="Receiver name" phone={f.receiver_phone} name={f.receiver_name}
            match={match.receiver} choice={choice.receiver} phoneRef={refs.receiverPhone} nameRef={refs.receiverName} onNameSubmit={focus(refs.address)} disabled={busy}
            onPhone={onPhone('receiver')} onName={set('receiver_name')} onChoice={(k) => setChoice((c) => ({ ...c, receiver: k }))} />

          <Text style={styles.label}>Address</Text>
          <Suggestions values={savedAddrs} current={f.address} onPick={pickAddress} label="Saved addresses" disabled={busy} />
          <TextInput ref={refs.address} editable={!busy} style={[styles.input, styles.multi]} value={f.address} onChangeText={onAddress} multiline
            placeholder="Where it was delivered" placeholderTextColor={Colors.textLight} accessibilityLabel="Address" />
          {typed.length > 0 && !busy ? (
            <View style={styles.drop} accessibilityLabel="Matching addresses">
              {typed.map((a) => (
                <TouchableOpacity key={a} style={styles.dropRow} onPress={() => pickAddress(a)} accessibilityRole="button" accessibilityLabel={`Fill: ${a}`}>
                  <Text style={styles.dropText} numberOfLines={2}>{a}</Text>
                </TouchableOpacity>
              ))}
            </View>
          ) : null}

          <Text style={styles.label}>Receiver is the sender's</Text>
          <View style={styles.row}>
            {RELATIONS.map((r) => <Chip key={r} label={r} on={f.relation === r} onPress={() => set('relation')(f.relation === r ? '' : r)} />)}
          </View>
          <TextInput editable={!busy} style={styles.input} value={RELATIONS.includes(f.relation) ? '' : f.relation} onChangeText={set('relation')}
            placeholder="Someone else? Type here (for example, Boss)" placeholderTextColor={Colors.textLight} accessibilityLabel="Other relation" />

          <Text style={styles.label}>What was it for?</Text>
          <OccasionPicker fullList value={{ occasion: f.occasion, occasion_label: f.occasion_label, occasion_yearly: f.occasion_yearly }}
            onChange={(o) => setF((p) => ({ ...p, ...o }))} />

          <Text style={styles.label}>Date on the slip</Text>
          <SlipDateField value={f.slip_date} onChange={set('slip_date')} disabled={f.no_date || busy}
            onShift={(d) => setF((p) => ({ ...p, slip_date: shiftSlipDay(p.slip_date, d) || p.slip_date }))} />
          <View style={styles.row}>
            <Chip label="Year unknown" on={f.year_unknown} onPress={() => setF((p) => ({ ...p, year_unknown: !p.year_unknown, no_date: false }))}
              hint="Year unknown. Only the day and month will be saved." />
            <Chip label="No date" on={f.no_date} onPress={toggleNoDate} hint="No date on this slip" />
          </View>

          <Text style={styles.label}>Card message</Text>
          <TextInput editable={!busy} style={[styles.input, styles.multi]} value={f.card_message} onChangeText={set('card_message')} multiline
            placeholder="What the card said" placeholderTextColor={Colors.textLight} accessibilityLabel="Card message" />
          <Suggestions values={recents.card_messages} current={f.card_message} onPick={set('card_message')} label="Recent card messages" disabled={busy} />

          <Text style={styles.label}>Items</Text>
          <TextInput ref={refs.items} editable={!busy} style={styles.input} value={f.items_text} onChangeText={set('items_text')} placeholder="For example, Red roses bouquet"
            placeholderTextColor={Colors.textLight} accessibilityLabel="Items" returnKeyType="next" blurOnSubmit={false} onSubmitEditing={focus(refs.amount)} />
          <Suggestions values={recents.items} current={f.items_text} onPick={set('items_text')} label="Recent items" disabled={busy} />

          <Text style={styles.label}>Amount (₹)</Text>
          <TextInput ref={refs.amount} editable={!busy} style={styles.input} value={f.amount} onChangeText={set('amount')} keyboardType="numeric" placeholder="Optional"
            placeholderTextColor={Colors.textLight} accessibilityLabel="Amount in rupees" />

          {error ? <Text style={styles.error} accessibilityRole="alert">{error}</Text> : null}
          {done ? <Text style={styles.done} accessibilityLiveRegion="polite">{done}</Text> : null}

          <Button title={editing ? 'Save changes' : 'Save & next slip'} size="lg" onPress={handleSave} loading={busy} />
          {editing ? (
            <View style={{ marginTop: Spacing.md }}>
              <Button title="Cancel" variant="outline" onPress={onCancel} disabled={busy} />
              <View style={{ height: Spacing.lg }} />
              <Button title="Delete this slip" variant="danger" onPress={handleDelete} disabled={busy} />
            </View>
          ) : <Text style={styles.hint}>The date and occasion stay for the next slip.</Text>}
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  wrap: { padding: Spacing.md, paddingBottom: 80 },
  col: { width: '100%', maxWidth: 640, alignSelf: 'center' },
  topRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: Spacing.sm },
  title: { fontSize: FontSize.lg, fontWeight: '800', color: Colors.text },
  counter: { backgroundColor: Colors.primaryGlow, paddingHorizontal: Spacing.md, paddingVertical: 6, borderRadius: BorderRadius.full },
  counterText: { fontSize: FontSize.sm, fontWeight: '700', color: Colors.primary },
  label: { fontSize: FontSize.sm, fontWeight: '700', color: Colors.textSecondary, marginTop: Spacing.sm, marginBottom: 4 },
  input: { minHeight: TouchTarget.minHeight, borderWidth: 1, borderColor: Colors.border, borderRadius: BorderRadius.md, paddingHorizontal: Spacing.md, fontSize: FontSize.md, color: Colors.text, backgroundColor: Colors.white, marginBottom: Spacing.xs },
  inputOff: { backgroundColor: Colors.surfaceAlt },
  multi: { minHeight: 72, paddingTop: 10, textAlignVertical: 'top' },
  row: { flexDirection: 'row', flexWrap: 'wrap', marginBottom: Spacing.xs },
  choiceRow: { flexDirection: 'row', flexWrap: 'wrap', marginBottom: Spacing.xs },
  chip: { minHeight: TouchTarget.minHeight, paddingHorizontal: Spacing.md, alignItems: 'center', justifyContent: 'center', borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border, backgroundColor: Colors.white, marginRight: Spacing.sm, marginBottom: Spacing.sm },
  chipOn: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  chipText: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  chipTextOn: { color: Colors.white },
  match: { minHeight: TouchTarget.minHeight, justifyContent: 'center', paddingHorizontal: Spacing.md, borderRadius: BorderRadius.md, backgroundColor: Colors.successLight, marginBottom: Spacing.xs },
  matchText: { fontSize: FontSize.sm, fontWeight: '700', color: Colors.text },
  error: { fontSize: FontSize.md, color: Colors.error, fontWeight: '600', marginVertical: Spacing.sm },
  done: { fontSize: FontSize.md, color: Colors.success, fontWeight: '700', marginVertical: Spacing.sm },
  sug: { minHeight: TouchTarget.minHeight, maxWidth: '100%', paddingHorizontal: Spacing.md, justifyContent: 'center', borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.primary, backgroundColor: Colors.primaryGlow, marginRight: Spacing.sm, marginBottom: Spacing.sm },
  sugText: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  drop: { borderWidth: 1, borderColor: Colors.border, borderRadius: BorderRadius.md, backgroundColor: Colors.white, marginBottom: Spacing.sm, overflow: 'hidden' },
  dropRow: { minHeight: TouchTarget.minHeight, justifyContent: 'center', paddingHorizontal: Spacing.md, paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: Colors.border },
  dropText: { fontSize: FontSize.md, color: Colors.text },
  last: { minHeight: TouchTarget.minHeight, justifyContent: 'center', paddingHorizontal: Spacing.md, paddingVertical: 6, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.primary, backgroundColor: Colors.primaryGlow, marginTop: Spacing.xs, marginBottom: Spacing.xs },
  lastText: { fontSize: FontSize.md, fontWeight: '700', color: Colors.primary },
  swap: { minHeight: TouchTarget.minHeight, justifyContent: 'center', alignSelf: 'flex-start', paddingHorizontal: Spacing.sm, marginTop: Spacing.xs },
  swapText: { fontSize: FontSize.md, fontWeight: '700', color: Colors.primary },
  hint: { fontSize: FontSize.xs, color: Colors.textLight, textAlign: 'center', marginTop: Spacing.sm },
});
