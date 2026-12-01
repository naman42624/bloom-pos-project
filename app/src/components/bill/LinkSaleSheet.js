/**
 * LinkSaleSheet — puts a spare bill number on a sale of that day (owner).
 *
 *   Link a sale to B4INV/2627/0003        [x]
 *   Sales on 27 Nov without a bill
 *   [ Search name, phone or order no. ]
 *   S-1042  Asha            ₹450  3:10 pm  >
 *   ...
 * Tap a sale -> customer name (filled), "Add business details", [Link].
 * Props: visible, spare ({ id, invoice_number, for_date }), onClose(),
 * onDone(result) (after it worked, so the list behind can refresh).
 */
import React, { useEffect, useRef, useState } from 'react';
import { Modal, View, Text, TextInput, TouchableOpacity, ActivityIndicator, KeyboardAvoidingView, Platform, FlatList, ScrollView, Pressable } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import api from '../../services/api';
import { cleanGstin } from '../../utils/billRules';
import { dayMon, rupees } from '../../utils/spareRules';
import { formatTime } from '../../utils/datetime';
import useSubmitGuard from '../../hooks/useSubmitGuard';
import { bumpActivity } from '../../hooks/useIdleLock';
import { Colors, FontSize, Spacing, BorderRadius } from '../../constants/theme';

const inputStyle = {
  minHeight: 52, borderWidth: 1, borderColor: Colors.border, borderRadius: BorderRadius.md,
  paddingHorizontal: Spacing.md, fontSize: FontSize.md, color: Colors.text, backgroundColor: Colors.surface,
};
const labelStyle = { fontSize: FontSize.sm, color: Colors.textSecondary, marginTop: Spacing.md, marginBottom: 4 };

export default function LinkSaleSheet({ visible, spare, onClose, onDone }) {
  const guard = useSubmitGuard();
  const reqId = useRef(0);
  const timer = useRef(null);
  const [q, setQ] = useState('');
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [picked, setPicked] = useState(null);
  const [name, setName] = useState('');
  const [showBiz, setShowBiz] = useState(false);
  const [legalName, setLegalName] = useState('');
  const [gstin, setGstin] = useState('');
  const [address, setAddress] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const load = async (text) => {
    if (!spare) return;
    const id = ++reqId.current;
    setLoading(true);
    setLoadError('');
    try {
      const res = await api.getSpareCandidates(spare.id, text.trim());
      if (id === reqId.current) setRows(res?.data || []);
    } catch (err) {
      if (id === reqId.current) setLoadError(err?.message || "Couldn't load the sales. Check the connection and try again.");
    } finally {
      if (id === reqId.current) setLoading(false);
    }
  };

  useEffect(() => {
    if (!visible) return;
    setQ(''); setRows([]); setPicked(null); setError(''); setSaving(false);
    setShowBiz(false); setLegalName(''); setGstin(''); setAddress('');
    load('');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, spare?.id]);

  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  const onSearch = (text) => {
    setQ(text);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => load(text), 300);
  };

  const pick = (sale) => {
    setPicked(sale);
    setName(sale.customer_name || '');
    setError('');
  };

  const link = guard(async () => {
    setSaving(true);
    setError('');
    try {
      const body = { sale_id: picked.id, buyer_name: name.trim() };
      if (legalName.trim()) body.buyer_legal_name = legalName.trim();
      if (gstin.trim()) body.buyer_gstin = gstin.trim();
      if (address.trim()) body.buyer_address = address.trim();
      const res = await api.linkSpare(spare.id, body);
      onDone && onDone({ ...(res?.data || {}), sale_number: picked.sale_number });
    } catch (err) {
      // The server's own words say what to do next
      setError(err?.message || 'The bill was not linked. Check the connection and tap Link again.');
    } finally {
      setSaving(false);
    }
  });

  if (!spare) return null;
  const day = dayMon(spare.for_date);

  const renderRow = ({ item }) => (
    <Pressable
      onPress={() => pick(item)}
      accessibilityRole="button"
      accessibilityLabel={`${item.sale_number}, ${item.customer_name || 'no name'}, ${rupees(item.grand_total)}`}
      style={({ pressed }) => ({
        minHeight: 64, flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, paddingVertical: Spacing.sm,
        borderBottomWidth: 1, borderBottomColor: Colors.border, opacity: pressed ? 0.6 : 1,
      })}
    >
      <View style={{ flex: 1 }}>
        <Text style={{ fontSize: FontSize.md, fontWeight: '700', color: Colors.text }}>{item.customer_name || 'No name'}</Text>
        <Text style={{ fontSize: FontSize.sm, color: Colors.textSecondary, marginTop: 2 }}>
          {item.sale_number}{item.created_at ? ` · ${formatTime(item.created_at)}` : ''}
        </Text>
      </View>
      <Text style={{ fontSize: FontSize.md, fontWeight: '700', color: Colors.text, fontVariant: ['tabular-nums'] }}>{rupees(item.grand_total)}</Text>
      <Ionicons name="chevron-forward" size={20} color={Colors.textSecondary} />
    </Pressable>
  );

  return (
    <Modal visible={!!visible} transparent animationType="slide" onRequestClose={onClose}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.4)' }}>
        <View onTouchStart={bumpActivity} style={{
          backgroundColor: Colors.surface, borderTopLeftRadius: BorderRadius.lg, borderTopRightRadius: BorderRadius.lg,
          padding: Spacing.md, paddingBottom: Spacing.lg, width: '100%', maxWidth: 560, alignSelf: 'center', height: '88%',
        }}>
          <View style={{ flexDirection: 'row', alignItems: 'center' }}>
            {picked ? (
              <TouchableOpacity onPress={() => setPicked(null)} accessibilityRole="button" accessibilityLabel="Back to the list of sales" style={{ minWidth: 44, minHeight: 44, justifyContent: 'center' }}>
                <Ionicons name="arrow-back" size={24} color={Colors.text} />
              </TouchableOpacity>
            ) : null}
            <Text style={{ fontSize: FontSize.lg, fontWeight: '800', color: Colors.text, flex: 1 }}>
              Link a sale to {spare.invoice_number}
            </Text>
            <TouchableOpacity onPress={onClose} accessibilityRole="button" accessibilityLabel="Close" style={{ minWidth: 44, minHeight: 44, alignItems: 'flex-end', justifyContent: 'center' }}>
              <Ionicons name="close" size={26} color={Colors.textSecondary} />
            </TouchableOpacity>
          </View>

          {!picked ? (
            <View style={{ flex: 1 }}>
              <Text style={{ fontSize: FontSize.md, color: Colors.textSecondary, marginBottom: Spacing.sm }}>
                Sales on {day} without a bill
              </Text>
              <TextInput
                style={inputStyle} value={q} onChangeText={onSearch}
                placeholder="Search name, phone or order no." placeholderTextColor={Colors.textLight}
                accessibilityLabel="Search the sales of that day" autoCorrect={false}
              />
              {loading && rows.length === 0 ? (
                <ActivityIndicator color={Colors.primary} style={{ marginTop: Spacing.lg }} />
              ) : loadError ? (
                <View style={{ marginTop: Spacing.lg, alignItems: 'center' }}>
                  <Text style={{ fontSize: FontSize.md, color: Colors.error, textAlign: 'center' }}>{loadError}</Text>
                  <TouchableOpacity onPress={() => load(q)} accessibilityRole="button" style={{ minHeight: 48, justifyContent: 'center', paddingHorizontal: Spacing.lg }}>
                    <Text style={{ color: Colors.primary, fontSize: FontSize.md, fontWeight: '700' }}>Try again</Text>
                  </TouchableOpacity>
                </View>
              ) : (
                <FlatList
                  data={rows}
                  keyExtractor={(s) => String(s.id)}
                  renderItem={renderRow}
                  keyboardShouldPersistTaps="handled"
                  style={{ marginTop: Spacing.sm }}
                  ListEmptyComponent={(
                    <Text style={{ fontSize: FontSize.md, color: Colors.textSecondary, textAlign: 'center', marginTop: Spacing.lg }}>
                      {q.trim()
                        ? 'No sale matches. Check the spelling, or clear the search.'
                        : `No sale from ${day} is waiting for a bill. Type in the paper bill instead.`}
                    </Text>
                  )}
                />
              )}
            </View>
          ) : (
            <ScrollView keyboardShouldPersistTaps="handled">
              <View style={{ backgroundColor: Colors.surfaceAlt, borderRadius: BorderRadius.md, padding: Spacing.md, marginTop: Spacing.sm }}>
                <Text style={{ fontSize: FontSize.md, fontWeight: '700', color: Colors.text }}>{picked.sale_number} · {rupees(picked.grand_total)}</Text>
                <Text style={{ fontSize: FontSize.md, color: Colors.textSecondary, marginTop: 2 }}>
                  {picked.customer_name || 'No name'}{picked.customer_phone ? ` · ${picked.customer_phone}` : ''}
                </Text>
              </View>
              <Text style={labelStyle}>Customer name on the bill</Text>
              <TextInput style={inputStyle} value={name} onChangeText={setName} placeholder="Optional" placeholderTextColor={Colors.textLight} accessibilityLabel="Customer name on the bill" />
              {!showBiz ? (
                <TouchableOpacity onPress={() => setShowBiz(true)} accessibilityRole="button" style={{ minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: Spacing.sm }}>
                  <Ionicons name="add-circle-outline" size={22} color={Colors.primary} />
                  <Text style={{ color: Colors.primary, fontSize: FontSize.md, fontWeight: '700' }}>Add business details</Text>
                </TouchableOpacity>
              ) : (
                <View>
                  <Text style={labelStyle}>Business name</Text>
                  <TextInput style={inputStyle} value={legalName} onChangeText={setLegalName} placeholder="Optional" placeholderTextColor={Colors.textLight} accessibilityLabel="Business name" />
                  <Text style={labelStyle}>GSTIN</Text>
                  <TextInput
                    style={inputStyle} value={gstin} onChangeText={(t) => setGstin(cleanGstin(t))}
                    placeholder="Optional, 15 letters and numbers" placeholderTextColor={Colors.textLight}
                    autoCapitalize="characters" autoCorrect={false} maxLength={15} accessibilityLabel="Customer GSTIN"
                  />
                  <Text style={labelStyle}>Address</Text>
                  <TextInput style={[inputStyle, { minHeight: 76, textAlignVertical: 'top', paddingTop: 12 }]} value={address} onChangeText={setAddress} placeholder="Optional" placeholderTextColor={Colors.textLight} multiline accessibilityLabel="Business address" />
                </View>
              )}
              {!!error && (
                <View style={{ backgroundColor: Colors.errorLight, padding: Spacing.md, borderRadius: BorderRadius.md, marginTop: Spacing.md }} accessibilityLiveRegion="polite">
                  <Text style={{ color: Colors.error, fontSize: FontSize.md }}>{error}</Text>
                </View>
              )}
              <TouchableOpacity
                onPress={link}
                disabled={saving}
                accessibilityRole="button"
                accessibilityState={{ disabled: saving }}
                style={{ marginTop: Spacing.lg, minHeight: 56, borderRadius: BorderRadius.md, alignItems: 'center', justifyContent: 'center', backgroundColor: Colors.success, opacity: saving ? 0.7 : 1 }}
              >
                {saving ? <ActivityIndicator color={Colors.white} /> : <Text style={{ color: Colors.white, fontSize: FontSize.lg, fontWeight: '800' }}>Link</Text>}
              </TouchableOpacity>
              <Text style={{ fontSize: FontSize.sm, color: Colors.textSecondary, textAlign: 'center', marginTop: Spacing.sm }}>
                This sale gets bill no. {spare.invoice_number}, dated {day}.
              </Text>
            </ScrollView>
          )}
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}
