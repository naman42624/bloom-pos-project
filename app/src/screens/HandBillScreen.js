/* Paper bill (owner only, bills PR 2, 2026-11-30): types a bill written by
 * hand at the counter into a spare bill number, or changes one typed in
 * before. The bill is a real sale on the spare's day; it never changes what
 * any register shows (server/utils/hand-bill.js).
 *
 *   Paper bill for 27 Nov · B4INV/2627/0003
 *   Customer name / phone, + Add business details
 *   Items: search a product or type a name; quantity, price, GST
 *   Total ₹X (never rounded off: it must match the paper)
 *   Cash | UPI;  Where is the money?;  Time (optional)
 *   [ Save paper bill ]
 * Params: spare ({ id, invoice_number, for_date, location_id }), saleId
 * (set when changing an existing paper bill).
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { View, Text, StyleSheet, ScrollView, TextInput, TouchableOpacity, ActivityIndicator, Platform, KeyboardAvoidingView } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import api from '../services/api';
import { useAuth } from '../context/AuthContext';
import useBillSettings from '../hooks/useBillSettings';
import useSubmitGuard from '../hooks/useSubmitGuard';
import { showConfirm } from '../utils/alert';
import { cleanGstin } from '../utils/billRules';
import { dayMon, rupees, moneyPlaceOptions, handBillTotal, handBillBody, placeFromRef, prefillLine, prefillTime, hasTopupMoney } from '../utils/spareRules';
import { Colors, FontSize, Spacing, BorderRadius } from '../constants/theme';

const RATES = [0, 5, 12, 18];
let nextKey = 1;
const newLine = (p) => ({ key: nextKey++, ...p });
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const priceText = (n) => {
  const p = Math.round(num(n) * 100);
  return p % 100 === 0 ? String(p / 100) : (p / 100).toFixed(2);
};

export default function HandBillScreen({ navigation, route }) {
  const { user } = useAuth();
  const cfg = useBillSettings();
  const guard = useSubmitGuard();
  const spare = route?.params?.spare || {};
  const saleId = route?.params?.saleId || null;
  const editing = !!saleId;

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [topups, setTopups] = useState([]);
  const [current, setCurrent] = useState(null); // edit: { topupSaleId, amount }
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [showBiz, setShowBiz] = useState(false);
  const [legalName, setLegalName] = useState('');
  const [gstin, setGstin] = useState('');
  const [address, setAddress] = useState('');
  const [note, setNote] = useState('');
  const [lines, setLines] = useState([]);
  const [search, setSearch] = useState('');
  const [suggestions, setSuggestions] = useState([]);
  const [method, setMethod] = useState('cash');
  const [place, setPlace] = useState('owner');
  const [time, setTime] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [nameError, setNameError] = useState('');
  const dirty = useRef(false);
  const saved = useRef(false);
  const searchTimer = useRef(null);
  const scrollRef = useRef(null);

  const touch = (fn) => (...a) => { dirty.current = true; setError(''); fn(...a); };

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const [tp, sale] = await Promise.all([
        api.getSpareTopups(spare.id),
        editing ? api.getSale(saleId) : Promise.resolve(null),
      ]);
      setTopups(tp?.data || []);
      const s = sale?.data;
      if (s) {
        setName(s.customer_name || '');
        setPhone(s.customer_phone || '');
        setLegalName(s.buyer_legal_name || '');
        setGstin(s.buyer_gstin || '');
        setAddress(s.buyer_address || '');
        setShowBiz(!!(s.buyer_legal_name || s.buyer_gstin || s.buyer_address));
        setNote(s.special_instructions || '');
        setLines((s.items || []).map((it) => {
          // Price each that saves back to the same amount (never 33.33 × 3)
          const { quantity, price } = prefillLine(num(it.gross_amount), num(it.quantity));
          return newLine({
            product_id: it.product_id || null,
            product_name: it.product_name || '',
            quantity,
            price,
            tax_rate: num(it.tax_rate),
          });
        }));
        const pay = (s.payments || [])[0] || {};
        setMethod(pay.method === 'upi' ? 'upi' : 'cash');
        const pl = placeFromRef(pay.reference_number);
        setPlace(pl ? pl.key : 'owner');
        setCurrent(pl && pl.topupSaleId ? { topupSaleId: pl.topupSaleId, amount: num(s.grand_total) } : null);
        setTime(prefillTime(s.scheduled_time));
      }
    } catch (err) {
      setLoadError(err?.message || "Couldn't load this paper bill. Check the connection and try again.");
    } finally {
      setLoading(false);
    }
  }, [spare.id, saleId, editing]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => () => { if (searchTimer.current) clearTimeout(searchTimer.current); }, []);

  // Typed something and pressed back: ask first (a lost draft hurts)
  useEffect(() => navigation.addListener('beforeRemove', (e) => {
    if (!dirty.current || saved.current) return;
    e.preventDefault();
    showConfirm('Leave this paper bill?', 'What you typed here will be lost.', () => navigation.dispatch(e.data.action), { confirmLabel: 'Leave', cancelLabel: 'Stay', destructive: true });
  }), [navigation]);

  const total = useMemo(() => handBillTotal(lines, cfg), [lines, cfg]);
  const options = useMemo(() => moneyPlaceOptions(topups, { method, current }), [topups, method, current]);
  const chosen = options.find((o) => o.key === place) || options[0];
  const topupShort = chosen && chosen.topupSaleId && total.payableP > Math.round(chosen.amountLeft * 100);

  // UPI can't come from the cash booked at close
  useEffect(() => {
    if (!options.some((o) => o.key === place)) setPlace('owner');
  }, [options, place]);

  const onSearch = (text) => {
    setSearch(text);
    if (searchTimer.current) clearTimeout(searchTimer.current);
    if (text.trim().length < 2) { setSuggestions([]); return; }
    searchTimer.current = setTimeout(async () => {
      try {
        const res = await api.getProducts({ search: text.trim(), limit: 8 });
        setSuggestions(Array.isArray(res?.data) ? res.data : []);
      } catch (e) { setSuggestions([]); }
    }, 300);
  };

  const addProduct = touch((p) => {
    setLines((ls) => [...ls, newLine({
      product_id: p.id, product_name: p.name, quantity: '1',
      price: p.selling_price != null ? priceText(p.selling_price) : '',
      tax_rate: p.tax_percentage != null ? num(p.tax_percentage) : 0,
    })]);
    setSearch(''); setSuggestions([]);
  });
  const addTyped = touch(() => {
    const n = search.trim();
    if (!n) return;
    setLines((ls) => [...ls, newLine({ product_id: null, product_name: n, quantity: '1', price: '', tax_rate: num(cfg.default_rate) })]);
    setSearch(''); setSuggestions([]);
  });
  const setLine = (key, patch) => { dirty.current = true; setError(''); setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l))); };
  const removeLine = touch((key) => setLines((ls) => ls.filter((l) => l.key !== key)));

  const save = guard(async () => {
    setError('');
    setNameError('');
    if (!name.trim()) {
      setNameError("Type the customer's name.");
      if (scrollRef.current) scrollRef.current.scrollTo({ y: 0, animated: true });
      return;
    }
    if (!lines.length) { setError('Add at least one item.'); return; }
    if (total.payableP <= 0) { setError('The bill total must be more than ₹0.'); return; }
    setSaving(true);
    try {
      const body = handBillBody({ customerName: name, customerPhone: phone, legalName, gstin, address, note, lines, method, place, time });
      const res = await api.saveHandBill(spare.id, body, editing);
      saved.current = true;
      const no = res?.data?.invoice_number || spare.invoice_number;
      // Back to Accounting's Spares tab with what was saved. popTo, not
      // navigate: in React Navigation 7 navigate pushes a second copy.
      navigation.popTo(
        'Accounting',
        { tab: 'spares', notice: editing ? `Paper bill ${no} is changed.` : `Paper bill ${no} is saved, ${rupees(res?.data?.grand_total)}.`, noticeKey: Date.now() },
        { merge: true },
      );
    } catch (err) {
      // The server says what to fix, in its own words
      setError(err?.message || 'The paper bill was not saved. Check the connection and tap Save again.');
    } finally {
      setSaving(false);
    }
  });

  if (user?.role !== 'owner') {
    return <View style={styles.center}><Text style={styles.body}>Only the owner can type in paper bills.</Text></View>;
  }
  if (loading) return <View style={styles.center}><ActivityIndicator size="large" color={Colors.primary} /></View>;
  if (loadError) {
    return (
      <View style={styles.center}>
        <Text style={styles.body}>{loadError}</Text>
        <TouchableOpacity onPress={load} style={styles.retry} accessibilityRole="button">
          <Text style={styles.retryText}>Try again</Text>
        </TouchableOpacity>
      </View>
    );
  }

  const rateChips = (l) => {
    const list = RATES.includes(l.tax_rate) ? RATES : [...RATES, l.tax_rate].sort((a, b) => a - b);
    return (
      <View style={styles.rateRow}>
        <Text style={styles.rateLabel}>GST</Text>
        {list.map((r) => {
          const on = r === l.tax_rate;
          return (
            <TouchableOpacity
              key={r}
              onPress={() => setLine(l.key, { tax_rate: r })}
              style={[styles.rateChip, on && styles.rateChipOn]}
              accessibilityRole="button"
              accessibilityLabel={`GST ${r} percent`}
              accessibilityState={{ selected: on }}
            >
              <Text style={[styles.rateText, on && styles.rateTextOn]}>{r}%</Text>
            </TouchableOpacity>
          );
        })}
      </View>
    );
  };

  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView ref={scrollRef} style={styles.container} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Text style={styles.title}>Paper bill for {dayMon(spare.for_date)} · {spare.invoice_number}</Text>
        <Text style={styles.desc}>Copy it from the paper. The total is not rounded off.</Text>

        <Text style={styles.section}>Customer</Text>
        <Text style={styles.label}>Customer name</Text>
        <TextInput
          style={[styles.input, !!nameError && { borderColor: Colors.error }]} value={name}
          onChangeText={touch((t) => { setName(t); setNameError(''); })}
          placeholder="As written on the paper bill" placeholderTextColor={Colors.textLight}
          accessibilityLabel="Customer name" maxLength={150}
        />
        {!!nameError && <Text style={styles.fieldError}>{nameError}</Text>}
        <Text style={styles.label}>Phone</Text>
        <TextInput
          style={styles.input} value={phone} onChangeText={touch(setPhone)}
          placeholder="Optional" placeholderTextColor={Colors.textLight}
          keyboardType="phone-pad" accessibilityLabel="Customer phone" maxLength={20}
        />
        {!showBiz ? (
          <TouchableOpacity onPress={() => setShowBiz(true)} style={styles.linkBtn} accessibilityRole="button">
            <Ionicons name="add-circle-outline" size={22} color={Colors.primary} />
            <Text style={styles.linkText}>Add business details</Text>
          </TouchableOpacity>
        ) : (
          <View>
            <Text style={styles.label}>Business name</Text>
            <TextInput style={styles.input} value={legalName} onChangeText={touch(setLegalName)} placeholder="Optional" placeholderTextColor={Colors.textLight} accessibilityLabel="Business name" maxLength={150} />
            <Text style={styles.label}>GSTIN</Text>
            <TextInput
              style={styles.input} value={gstin} onChangeText={touch((t) => setGstin(cleanGstin(t)))}
              placeholder="Optional, 15 letters and numbers" placeholderTextColor={Colors.textLight}
              autoCapitalize="characters" autoCorrect={false} maxLength={15} accessibilityLabel="Customer GSTIN"
            />
            <Text style={styles.label}>Address</Text>
            <TextInput style={[styles.input, styles.multi]} value={address} onChangeText={touch(setAddress)} placeholder="Optional" placeholderTextColor={Colors.textLight} multiline accessibilityLabel="Business address" maxLength={500} />
          </View>
        )}

        <Text style={styles.section}>Items</Text>
        {lines.map((l) => {
          const amountP = Math.round(Math.round(num(l.price) * 100) * num(l.quantity));
          return (
            <View key={l.key} style={styles.lineCard}>
              <View style={styles.lineTop}>
                <TextInput
                  style={[styles.input, { flex: 1 }]} value={l.product_name}
                  onChangeText={(t) => setLine(l.key, { product_name: t })}
                  placeholder="Item name" placeholderTextColor={Colors.textLight}
                  accessibilityLabel="Item name" maxLength={200}
                />
                <TouchableOpacity onPress={() => removeLine(l.key)} style={styles.removeBtn} accessibilityRole="button" accessibilityLabel={`Remove ${l.product_name || 'this item'}`}>
                  <Ionicons name="trash-outline" size={22} color={Colors.error} />
                </TouchableOpacity>
              </View>
              <View style={styles.lineRow}>
                <View style={{ width: 88 }}>
                  <Text style={styles.label}>Quantity</Text>
                  <TextInput
                    style={styles.input} value={l.quantity} onChangeText={(t) => setLine(l.key, { quantity: t.replace(/[^0-9.]/g, '') })}
                    keyboardType="decimal-pad" accessibilityLabel="Quantity" maxLength={7}
                  />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={styles.label}>Price each, with GST</Text>
                  <TextInput
                    style={styles.input} value={l.price} onChangeText={(t) => setLine(l.key, { price: t.replace(/[^0-9.]/g, '') })}
                    keyboardType="decimal-pad" placeholder="₹" placeholderTextColor={Colors.textLight}
                    accessibilityLabel="Price each, with GST" maxLength={10}
                  />
                </View>
              </View>
              {rateChips(l)}
              <Text style={styles.lineAmount}>{rupees(amountP / 100)}</Text>
            </View>
          );
        })}

        <Text style={styles.label}>{lines.length ? 'Add another item' : 'Add an item'}</Text>
        <TextInput
          style={styles.input} value={search} onChangeText={onSearch}
          placeholder="Search a product or type a name" placeholderTextColor={Colors.textLight}
          accessibilityLabel="Search a product or type a name" autoCorrect={false}
          onSubmitEditing={addTyped} returnKeyType="done"
        />
        {!!search.trim() && (
          <View style={styles.suggestBox}>
            {suggestions.map((p) => (
              <TouchableOpacity key={p.id} onPress={() => addProduct(p)} style={styles.suggestRow} accessibilityRole="button">
                <Text style={styles.suggestName}>{p.name}</Text>
                <Text style={styles.suggestPrice}>{p.selling_price != null ? rupees(p.selling_price) : ''}</Text>
              </TouchableOpacity>
            ))}
            <TouchableOpacity onPress={addTyped} style={styles.suggestRow} accessibilityRole="button">
              <Ionicons name="add" size={20} color={Colors.primary} />
              <Text style={[styles.suggestName, { color: Colors.primary }]}>Add “{search.trim()}” as written</Text>
            </TouchableOpacity>
          </View>
        )}

        <View style={styles.totalBox}>
          <Text style={styles.totalLabel}>Total</Text>
          <Text style={styles.totalValue}>{rupees(total.payableP / 100)}</Text>
        </View>
        {total.taxP > 0 && <Text style={styles.totalSub}>Includes GST {rupees(total.taxP / 100)}</Text>}

        <Text style={styles.section}>Paid by</Text>
        <View style={styles.methodRow}>
          {[['cash', 'Cash', 'cash-outline'], ['upi', 'UPI', 'phone-portrait-outline']].map(([k, label, icon]) => {
            const on = method === k;
            return (
              <TouchableOpacity
                key={k} onPress={touch(() => setMethod(k))}
                style={[styles.methodBtn, on && styles.methodBtnOn]}
                accessibilityRole="button" accessibilityState={{ selected: on }}
              >
                <Ionicons name={icon} size={22} color={on ? Colors.white : Colors.text} />
                <Text style={[styles.methodText, on && { color: Colors.white }]}>{label}</Text>
              </TouchableOpacity>
            );
          })}
        </View>

        <Text style={styles.section}>Where is the money?</Text>
        {options.map((o) => {
          const on = o.key === place;
          return (
            <TouchableOpacity
              key={o.key} onPress={touch(() => setPlace(o.key))}
              style={[styles.placeRow, on && styles.placeRowOn]}
              accessibilityRole="radio" accessibilityState={{ checked: on }}
            >
              <Ionicons name={on ? 'radio-button-on' : 'radio-button-off'} size={24} color={on ? Colors.primary : Colors.textSecondary} />
              <Text style={styles.placeText}>{o.label}</Text>
            </TouchableOpacity>
          );
        })}
        {topupShort && (
          <Text style={styles.fieldError}>That's more than the {rupees(chosen.amountLeft)} left from the amount booked at close.</Text>
        )}
        {method === 'upi' && hasTopupMoney(topups, current) && (
          <Text style={styles.desc}>The amount booked at close is cash, so it can't hold a UPI bill.</Text>
        )}

        <Text style={styles.label}>Time on the paper bill</Text>
        <TextInput
          style={styles.input} value={time} onChangeText={touch((t) => setTime(t.replace(/[^0-9:]/g, '').slice(0, 5)))}
          placeholder="Optional, like 14:30 (blank = 12:00 noon)" placeholderTextColor={Colors.textLight}
          keyboardType="numbers-and-punctuation" accessibilityLabel="Time on the paper bill, optional" maxLength={5}
        />

        {!!error && (
          <View style={styles.errorBox} accessibilityLiveRegion="polite">
            <Text style={styles.errorText}>{error}</Text>
          </View>
        )}
        <TouchableOpacity
          onPress={save}
          disabled={saving}
          style={[styles.saveBtn, saving && { opacity: 0.7 }]}
          accessibilityRole="button"
          accessibilityState={{ disabled: saving }}
        >
          {saving ? <ActivityIndicator color={Colors.white} /> : <Text style={styles.saveText}>{editing ? 'Save changes' : 'Save paper bill'}</Text>}
        </TouchableOpacity>
        <Text style={styles.footNote}>No register changes. The bill is dated {dayMon(spare.for_date)}.</Text>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background },
  content: { padding: Spacing.md, paddingBottom: Spacing.xxl, width: '100%', maxWidth: 800, alignSelf: 'center' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: Spacing.lg, backgroundColor: Colors.background },
  body: { fontSize: FontSize.md, color: Colors.text, textAlign: 'center' },
  retry: { minHeight: 48, justifyContent: 'center', paddingHorizontal: Spacing.lg, marginTop: Spacing.sm },
  retryText: { color: Colors.primary, fontSize: FontSize.md, fontWeight: '700' },
  title: { fontSize: FontSize.lg, fontWeight: '800', color: Colors.text },
  desc: { fontSize: FontSize.sm, color: Colors.textSecondary, marginTop: 4 },
  section: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text, marginTop: Spacing.lg, marginBottom: Spacing.xs },
  label: { fontSize: FontSize.sm, color: Colors.textSecondary, marginTop: Spacing.md, marginBottom: 4 },
  input: {
    minHeight: 52, borderWidth: 1, borderColor: Colors.border, borderRadius: BorderRadius.md,
    paddingHorizontal: Spacing.md, fontSize: FontSize.md, color: Colors.text, backgroundColor: Colors.surface,
  },
  multi: { minHeight: 76, textAlignVertical: 'top', paddingTop: 12 },
  fieldError: { color: Colors.error, fontSize: FontSize.md, marginTop: 4, fontWeight: '600' },
  linkBtn: { minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: Spacing.sm },
  linkText: { color: Colors.primary, fontSize: FontSize.md, fontWeight: '700' },
  lineCard: { backgroundColor: Colors.surface, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border, padding: Spacing.md, marginTop: Spacing.sm },
  lineTop: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm },
  removeBtn: { minWidth: 48, minHeight: 48, alignItems: 'center', justifyContent: 'center' },
  lineRow: { flexDirection: 'row', gap: Spacing.sm },
  rateRow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: Spacing.sm, marginTop: Spacing.sm },
  rateLabel: { fontSize: FontSize.sm, color: Colors.textSecondary, marginRight: 4 },
  rateChip: { minHeight: 44, minWidth: 52, paddingHorizontal: Spacing.sm, borderRadius: BorderRadius.xl, borderWidth: 1, borderColor: Colors.border, alignItems: 'center', justifyContent: 'center', backgroundColor: Colors.surface },
  rateChipOn: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  rateText: { fontSize: FontSize.md, color: Colors.text, fontWeight: '600' },
  rateTextOn: { color: Colors.white },
  lineAmount: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text, textAlign: 'right', marginTop: Spacing.sm, fontVariant: ['tabular-nums'] },
  suggestBox: { backgroundColor: Colors.surface, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border, marginTop: 4 },
  suggestRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, minHeight: 52, paddingHorizontal: Spacing.md, borderBottomWidth: 1, borderBottomColor: Colors.border },
  suggestName: { flex: 1, fontSize: FontSize.md, color: Colors.text },
  suggestPrice: { fontSize: FontSize.md, color: Colors.textSecondary, fontVariant: ['tabular-nums'] },
  totalBox: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: Spacing.lg, paddingTop: Spacing.md, borderTopWidth: 1, borderTopColor: Colors.border },
  totalLabel: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text },
  totalValue: { fontSize: FontSize.xl, fontWeight: '800', color: Colors.text, fontVariant: ['tabular-nums'] },
  totalSub: { fontSize: FontSize.sm, color: Colors.textSecondary, textAlign: 'right' },
  methodRow: { flexDirection: 'row', gap: Spacing.sm },
  methodBtn: { flex: 1, minHeight: 56, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, backgroundColor: Colors.surface },
  methodBtnOn: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  methodText: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text },
  placeRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, minHeight: 56, paddingHorizontal: Spacing.md, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border, backgroundColor: Colors.surface, marginTop: Spacing.sm },
  placeRowOn: { borderColor: Colors.primary, backgroundColor: Colors.primaryGlow },
  placeText: { flex: 1, fontSize: FontSize.md, color: Colors.text },
  errorBox: { backgroundColor: Colors.errorLight, padding: Spacing.md, borderRadius: BorderRadius.md, marginTop: Spacing.lg },
  errorText: { color: Colors.error, fontSize: FontSize.md },
  saveBtn: { marginTop: Spacing.lg, minHeight: 56, borderRadius: BorderRadius.md, alignItems: 'center', justifyContent: 'center', backgroundColor: Colors.success },
  saveText: { color: Colors.white, fontSize: FontSize.lg, fontWeight: '800' },
  footNote: { fontSize: FontSize.sm, color: Colors.textSecondary, textAlign: 'center', marginTop: Spacing.sm },
});
