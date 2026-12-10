import React, { useState, useEffect } from 'react';
import { View, Text, StyleSheet, TextInput, TouchableOpacity, ActivityIndicator, ScrollView, Platform } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import api from '../services/api';
import { Colors, FontSize, Spacing, BorderRadius } from '../constants/theme';
import useRegisterStatus from '../hooks/useRegisterStatus';
import RegisterStatusBanner from '../components/RegisterStatusBanner';
import { appAlert } from '../utils/alert';

const REFUND_METHODS = [
  { key: 'cash', label: 'Cash', icon: 'cash' },
  { key: 'card', label: 'Card', icon: 'card' },
  { key: 'upi', label: 'UPI', icon: 'phone-portrait' },
];

export default function RefundSaleScreen({ route, navigation }) {
  const { saleId, grandTotal, locationId, ownerShare } = route.params;
  // ownerShare: the owner giving back money paid to them, after a refund
  // already exists. Capped at that amount; it never touches the register.
  const cap = ownerShare != null ? Number(ownerShare) : Number(grandTotal || 0);
  const [amount, setAmount] = useState(String(cap || 0));
  const [reason, setReason] = useState('');
  const [method, setMethod] = useState('cash');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);

  // Same confirmed gap as ExpensesScreen — a cash refund hard-requires an
  // open register server-side (POST /:id/refund) but this screen had no
  // awareness of that at all before submitting (2026-09-04 audit).
  const registerStatus = useRegisterStatus(locationId);
  useEffect(() => {
    if (ownerShare == null && !registerStatus.loading && !registerStatus.isOpen && method === 'cash') {
      setMethod('card');
    }
  }, [registerStatus.loading, registerStatus.isOpen, method, ownerShare]);

  const handleRefund = async () => {
    setError(null);
    const refundAmt = parseFloat(amount);
    if (!refundAmt || refundAmt <= 0 || refundAmt > cap + 0.001) {
      setError(`Amount must be between ₹1 and ₹${cap}`);
      return;
    }
    if (!reason.trim()) {
      setError('Please provide a reason for the refund');
      return;
    }

    setSubmitting(true);
    try {
      const res = await api.refundSale(saleId, {
        amount: refundAmt,
        reason: reason.trim(),
        refund_method: method,
      });
      if (res.success) {
        appAlert('Refunded', `₹${Number(refundAmt).toFixed(2)} refunded successfully`);
      
        navigation.goBack();
      } else {
        setError(res.message || 'Refund failed');
      }
    } catch (err) {
      setError(err.message || 'Something went wrong');
    } finally { 
      setSubmitting(false); 
    }
  };

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content}>
      <View style={styles.card}>
        <Text style={styles.title}>{ownerShare != null ? 'Give back owner share' : 'Process Refund'}</Text>
        <Text style={styles.hint}>
          {ownerShare != null
            ? `Paid to you and not given back yet: ₹${cap.toFixed(2)}. The cash register is not touched.`
            : `Sale total: ₹${Number(grandTotal || 0).toFixed(2)}`}
        </Text>

        {ownerShare == null && !registerStatus.loading && (
          <RegisterStatusBanner
            isOpen={registerStatus.isOpen}
            isStale={registerStatus.isStale}
            register={registerStatus.register}
            onPress={() => navigation.navigate('CashRegister', { locationId })}
            closedMessage="Cash refunds need it open — Card/UPI still work either way."
          />
        )}

        {error ? (
          <View style={{ backgroundColor: Colors.error + '20', padding: 12, borderRadius: 8, marginBottom: 16 }}>
            <Text style={{ color: Colors.error, fontSize: FontSize.sm }}>{error}</Text>
          </View>
        ) : null}

        <Text style={styles.label}>Refund Amount</Text>
        <TextInput
          style={styles.input}
          value={amount}
          onChangeText={setAmount}
          keyboardType="numeric"
          placeholder="₹ 0.00"
          placeholderTextColor={Colors.textLight}
        />

        <Text style={styles.label}>Reason</Text>
        <TextInput
          style={[styles.input, { minHeight: 80 }]}
          value={reason}
          onChangeText={setReason}
          placeholder="Why is this being refunded?"
          placeholderTextColor={Colors.textLight}
          multiline
        />

        <Text style={styles.label}>Refund Method</Text>
        <View style={styles.chipRow}>
          {REFUND_METHODS.map((m) => {
            const disabled = m.key === 'cash' && !registerStatus.loading && !registerStatus.isOpen;
            const active = method === m.key;
            return (
              <TouchableOpacity
                key={m.key}
                style={[styles.chip, active && styles.chipActive, disabled && styles.chipDisabled]}
                onPress={() => setMethod(m.key)}
                disabled={disabled}
              >
                <Ionicons name={m.icon} size={16} color={active ? Colors.white : disabled ? Colors.textLight : Colors.textSecondary} />
                <Text style={[styles.chipText, active && styles.chipTextActive, disabled && { color: Colors.textLight }]}>{m.label}</Text>
              </TouchableOpacity>
            );
          })}
        </View>
        {!registerStatus.loading && !registerStatus.isOpen && (
          <Text style={styles.hintSmall}>Open the register to refund in cash.</Text>
        )}

        <TouchableOpacity style={[styles.btn, submitting && { opacity: 0.6 }]} onPress={handleRefund} disabled={submitting}>
          {submitting ? <ActivityIndicator color={Colors.white} /> : (
            <>
              <Ionicons name="return-down-back" size={18} color={Colors.white} />
              <Text style={styles.btnText}>Process Refund</Text>
            </>
          )}
        </TouchableOpacity>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background },
  content: { padding: Spacing.md },
  card: {
    backgroundColor: Colors.surface, borderRadius: BorderRadius.md,
    borderWidth: 1, borderColor: Colors.border, padding: Spacing.md,
  },
  title: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text },
  hint: { fontSize: FontSize.sm, color: Colors.textSecondary, marginTop: 2, marginBottom: Spacing.md },
  label: { fontSize: FontSize.sm, color: Colors.textSecondary, marginTop: Spacing.md, marginBottom: Spacing.xs },
  input: {
    backgroundColor: Colors.background, borderRadius: BorderRadius.md,
    borderWidth: 1, borderColor: Colors.border,
    paddingHorizontal: Spacing.sm, paddingVertical: Spacing.sm,
    fontSize: FontSize.sm, color: Colors.text,
  },
  chipRow: { flexDirection: 'row', gap: Spacing.xs },
  chip: {
    flexDirection: 'row', alignItems: 'center', gap: 4,
    paddingHorizontal: Spacing.md, paddingVertical: Spacing.xs + 2,
    borderRadius: BorderRadius.full, backgroundColor: Colors.background,
    borderWidth: 1, borderColor: Colors.border,
  },
  chipActive: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  chipDisabled: { backgroundColor: Colors.surfaceAlt, borderColor: Colors.border, opacity: 0.6 },
  chipText: { fontSize: FontSize.xs, color: Colors.textSecondary },
  chipTextActive: { color: Colors.white, fontWeight: '600' },
  hintSmall: { fontSize: FontSize.xs, color: Colors.textLight, marginTop: Spacing.xs, fontStyle: 'italic' },
  btn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: Spacing.xs,
    backgroundColor: Colors.error, borderRadius: BorderRadius.md,
    paddingVertical: Spacing.md, marginTop: Spacing.lg,
  },
  btnText: { color: Colors.white, fontWeight: '600', fontSize: FontSize.sm },
});
