/**
 * GenerateBillSheet — gives a sale its bill number.
 *
 *   Make a bill                     [x]
 *   Customer name  [ Asha          ]
 *   + Add business details          (business name, GSTIN, address)
 *   [ Make bill ]
 *   This gives the sale a bill number. It can't be undone.
 *
 * After it works the sheet shows "Bill no. X" with Print and Share as PDF.
 * Props: visible, saleId, sale (optional, used to fill the name; loaded when
 * not given), onClose(), onDone() (called once the bill exists, so the screen
 * behind can refresh).
 */
import React, { useEffect, useState } from 'react';
import { Modal, View, Text, TextInput, TouchableOpacity, ActivityIndicator, KeyboardAvoidingView, Platform, ScrollView } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import api from '../../services/api';
import { printSaleBill } from '../../utils/printHelpers';
import { cleanGstin } from '../../utils/billRules';
import useSubmitGuard from '../../hooks/useSubmitGuard';
import { bumpActivity } from '../../hooks/useIdleLock';
import { Colors, FontSize, Spacing, BorderRadius } from '../../constants/theme';

const inputStyle = {
  minHeight: 52, borderWidth: 1, borderColor: Colors.border, borderRadius: BorderRadius.md,
  paddingHorizontal: Spacing.md, fontSize: FontSize.md, color: Colors.text, backgroundColor: Colors.surface,
};
const labelStyle = { fontSize: FontSize.sm, color: Colors.textSecondary, marginTop: Spacing.md, marginBottom: 4 };

export default function GenerateBillSheet({ visible, saleId, sale, onClose, onDone }) {
  const guard = useSubmitGuard();
  const [name, setName] = useState('');
  const [showBiz, setShowBiz] = useState(false);
  const [legalName, setLegalName] = useState('');
  const [gstin, setGstin] = useState('');
  const [address, setAddress] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [billNo, setBillNo] = useState('');

  useEffect(() => {
    if (!visible) return undefined;
    let alive = true;
    setShowBiz(false); setLegalName(''); setGstin(''); setAddress('');
    setSaving(false); setError(''); setBillNo('');
    const fill = (s) => setName(s?.customer_name || s?.customer_display_name || '');
    if (sale) fill(sale);
    else {
      setName('');
      api.getSale(saleId).then((r) => { if (alive) fill(r?.data); }).catch(() => {});
    }
    return () => { alive = false; };
  }, [visible, saleId]);

  const make = guard(async () => {
    setSaving(true);
    setError('');
    try {
      const body = { buyer_name: name.trim() };
      if (legalName.trim()) body.buyer_legal_name = legalName.trim();
      if (gstin.trim()) body.buyer_gstin = gstin.trim();
      if (address.trim()) body.buyer_address = address.trim();
      const res = await api.generateBill(saleId, body);
      setBillNo(res?.data?.invoice_number || '');
      onDone && onDone();
    } catch (err) {
      // The server says what to do next, in plain words
      setError(err?.message || 'The bill was not made. Check the connection and tap Make bill again.');
    } finally {
      setSaving(false);
    }
  });

  const done = !!billNo;

  return (
    <Modal visible={!!visible} transparent animationType="slide" onRequestClose={onClose}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.4)' }}>
        <View onTouchStart={bumpActivity} style={{
          backgroundColor: Colors.surface, borderTopLeftRadius: BorderRadius.lg, borderTopRightRadius: BorderRadius.lg,
          padding: Spacing.lg, paddingBottom: Spacing.xl, width: '100%', maxWidth: 560, alignSelf: 'center', maxHeight: '92%',
        }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
            <Text style={{ fontSize: FontSize.lg, fontWeight: '800', color: Colors.text, flex: 1 }}>
              {done ? 'Bill made' : 'Make a bill'}
            </Text>
            <TouchableOpacity onPress={onClose} accessibilityRole="button" accessibilityLabel="Close" style={{ minWidth: 44, minHeight: 44, alignItems: 'flex-end', justifyContent: 'center' }}>
              <Ionicons name="close" size={26} color={Colors.textSecondary} />
            </TouchableOpacity>
          </View>

          {done ? (
            <View>
              <Text style={{ fontSize: FontSize.xl, fontWeight: '800', color: Colors.text, marginTop: Spacing.sm }}>Bill no. {billNo}</Text>
              <TouchableOpacity
                onPress={() => printSaleBill(saleId)}
                accessibilityRole="button"
                style={{ marginTop: Spacing.lg, minHeight: 56, borderRadius: BorderRadius.md, backgroundColor: Colors.primary, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 }}
              >
                <Ionicons name="print-outline" size={22} color={Colors.white} />
                <Text style={{ color: Colors.white, fontSize: FontSize.lg, fontWeight: '800' }}>Print</Text>
              </TouchableOpacity>
              <TouchableOpacity
                onPress={() => printSaleBill(saleId, { a4: true })}
                accessibilityRole="button"
                style={{ marginTop: Spacing.sm, minHeight: 56, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.primary, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 }}
              >
                <Ionicons name="share-outline" size={22} color={Colors.primary} />
                <Text style={{ color: Colors.primary, fontSize: FontSize.lg, fontWeight: '700' }}>Share as PDF</Text>
              </TouchableOpacity>
            </View>
          ) : (
            <ScrollView keyboardShouldPersistTaps="handled">
              <Text style={labelStyle}>Customer name</Text>
              <TextInput
                style={inputStyle} value={name} onChangeText={setName}
                placeholder="Optional" placeholderTextColor={Colors.textLight}
                accessibilityLabel="Customer name on the bill"
              />

              {!showBiz ? (
                <TouchableOpacity
                  onPress={() => setShowBiz(true)}
                  accessibilityRole="button"
                  style={{ minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: Spacing.sm }}
                >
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
                <View style={{ backgroundColor: Colors.error + '15', padding: Spacing.md, borderRadius: BorderRadius.md, marginTop: Spacing.md }} accessibilityLiveRegion="polite">
                  <Text style={{ color: Colors.error, fontSize: FontSize.md }}>{error}</Text>
                </View>
              )}

              <TouchableOpacity
                onPress={make}
                disabled={saving}
                accessibilityRole="button"
                accessibilityState={{ disabled: saving }}
                style={{ marginTop: Spacing.lg, minHeight: 56, borderRadius: BorderRadius.md, alignItems: 'center', justifyContent: 'center', backgroundColor: Colors.success }}
              >
                {saving ? <ActivityIndicator color={Colors.white} /> : <Text style={{ color: Colors.white, fontSize: FontSize.lg, fontWeight: '800' }}>Make bill</Text>}
              </TouchableOpacity>
              <Text style={{ fontSize: FontSize.sm, color: Colors.textSecondary, textAlign: 'center', marginTop: Spacing.sm }}>
                This gives the sale a bill number. It can't be undone.
              </Text>
            </ScrollView>
          )}
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}
