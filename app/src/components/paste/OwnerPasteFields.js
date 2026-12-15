import React, { useState } from 'react';
import { View, Text, StyleSheet, TextInput, TouchableOpacity, ActivityIndicator, Switch } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import api from '../../services/api';
import { appAlert } from '../../utils/alert';
import { Colors, FontSize, Spacing, BorderRadius } from '../../constants/theme';

// Owner-only fields shared by Log Order and Quick Checkout. The screen decides
// WHEN to show them (owner only); these components only draw and edit.

// Vendor picker plus "Their order no.". The vendor list lives in the screen
// (it also needs it to name a vendor chosen by id from a paste).
export function VendorFields({ vendors, setVendors, vendorId, setVendorId, vendorName, setVendorName, vendorOrderRef, setVendorOrderRef }) {
  const [vendorSearch, setVendorSearch] = useState('');
  const [newVendorOpen, setNewVendorOpen] = useState(false);
  const [newVendorName, setNewVendorName] = useState('');
  const [addingVendor, setAddingVendor] = useState(false);

  const pickVendor = (v) => {
    setVendorId(v.id);
    setVendorName(v.name || '');
    setVendorSearch('');
    setNewVendorOpen(false);
  };

  const clearVendor = () => {
    setVendorId(null);
    setVendorName('');
  };

  const addNewVendor = async () => {
    const name = newVendorName.trim();
    if (!name || addingVendor) return;
    setAddingVendor(true);
    try {
      const res = await api.createVendor({ name });
      const v = res.data;
      if (v && v.id) {
        setVendors((prev) => [...prev, v].sort((a, b) => String(a.name).localeCompare(String(b.name))));
        pickVendor(v);
        setNewVendorName('');
      }
    } catch (err) {
      const msg = /already exists/i.test(err.message || '')
        ? 'A vendor with that name is already saved. Type the name in the vendor search and pick it.'
        : 'Could not add the vendor. Check the name and try again.';
      appAlert('Vendor not added', msg);
    } finally {
      setAddingVendor(false);
    }
  };

  return (
    <View style={styles.field}>
      <Text style={styles.label}>Vendor (optional)</Text>
      {vendorId ? (
        <View style={styles.chipRow}>
          <TouchableOpacity
            style={[styles.chip, styles.chipSelected]}
            onPress={clearVendor}
            accessibilityRole="button"
            accessibilityLabel={`Vendor ${vendorName || ''}. Tap to remove`}
          >
            <Ionicons name="storefront-outline" size={18} color={Colors.white} />
            <Text style={[styles.chipText, styles.chipTextSelected]}>{vendorName || 'Vendor'}</Text>
            <Ionicons name="close" size={18} color={Colors.white} />
          </TouchableOpacity>
        </View>
      ) : (
        <View>
          {vendors.length > 0 && (
            <TextInput
              style={styles.input}
              value={vendorSearch}
              onChangeText={setVendorSearch}
              placeholder="Find a vendor"
              placeholderTextColor={Colors.textLight}
            />
          )}
          <View style={styles.chipRow}>
            {vendors
              .filter((v) => !vendorSearch.trim() || String(v.name).toLowerCase().includes(vendorSearch.trim().toLowerCase()))
              .slice(0, 8)
              .map((v) => (
                <TouchableOpacity key={v.id} style={styles.chip} onPress={() => pickVendor(v)} accessibilityRole="button">
                  <Text style={styles.chipText}>{v.name}</Text>
                </TouchableOpacity>
              ))}
            <TouchableOpacity
              style={styles.chip}
              onPress={() => { setNewVendorOpen(true); setNewVendorName(vendorSearch.trim()); }}
              accessibilityRole="button"
            >
              <Ionicons name="add" size={18} color={Colors.text} />
              <Text style={styles.chipText}>New vendor</Text>
            </TouchableOpacity>
          </View>
          {newVendorOpen && (
            <View style={[styles.customItemRow, { marginTop: Spacing.sm }]}>
              <TextInput
                style={[styles.input, styles.customItemInput]}
                value={newVendorName}
                onChangeText={setNewVendorName}
                placeholder="New vendor's name"
                placeholderTextColor={Colors.textLight}
                autoFocus
              />
              <TouchableOpacity
                style={[styles.smallActionButton, (!newVendorName.trim() || addingVendor) && styles.saveButtonDisabled]}
                onPress={addNewVendor}
                disabled={!newVendorName.trim() || addingVendor}
                accessibilityRole="button"
              >
                {addingVendor ? <ActivityIndicator color={Colors.white} /> : <Text style={styles.smallActionButtonText}>Add</Text>}
              </TouchableOpacity>
            </View>
          )}
        </View>
      )}
      {(vendorId || vendorOrderRef) ? (
        <View style={{ marginTop: Spacing.sm }}>
          <Text style={styles.label}>Their order no. (optional)</Text>
          <TextInput
            style={styles.input}
            value={vendorOrderRef}
            onChangeText={setVendorOrderRef}
            placeholder="e.g. 1234"
            placeholderTextColor={Colors.textLight}
          />
        </View>
      ) : null}
    </View>
  );
}

// The advance the owner took personally. Collapsed to a link until `expanded`.
// Pass `paidInFull` + `onPaidInFullChange` (Quick Checkout) to show the
// "Paid in full to me" switch; with it on the amount box is replaced by the total.
export function AdvanceFields({ expanded, onExpand, amount, setAmount, method, setMethod, paidInFull, onPaidInFullChange, total }) {
  if (!expanded) {
    return (
      <TouchableOpacity onPress={onExpand} style={styles.linkButton} accessibilityRole="button">
        <Text style={styles.linkButtonText}>+ Advance you received</Text>
      </TouchableOpacity>
    );
  }
  const hasSwitch = typeof onPaidInFullChange === 'function';
  const full = hasSwitch && !!paidInFull;
  return (
    <View style={{ marginTop: Spacing.sm }}>
      <Text style={styles.label}>Advance you received (optional)</Text>
      {hasSwitch && (
        <View style={styles.switchRow}>
          <Text style={styles.switchLabel}>Paid in full to me</Text>
          <Switch value={full} onValueChange={onPaidInFullChange} accessibilityLabel="Paid in full to me" />
        </View>
      )}
      <View style={styles.customItemRow}>
        {full ? (
          <Text style={[styles.fullAmount, styles.priceInput]}>Paid in full to me — ₹{Math.round(Number(total) || 0)}</Text>
        ) : (
          <TextInput
            style={[styles.input, styles.priceInput]}
            placeholder="₹ amount"
            placeholderTextColor={Colors.textLight}
            keyboardType="numeric"
            value={amount}
            onChangeText={setAmount}
          />
        )}
        {[{ key: 'cash', label: 'Cash' }, { key: 'upi', label: 'UPI' }].map((m) => (
          <TouchableOpacity
            key={m.key}
            style={[styles.chip, styles.advanceChip, method === m.key && styles.chipSelected]}
            onPress={() => setMethod(m.key)}
            accessibilityRole="button"
            accessibilityState={{ selected: method === m.key }}
          >
            <Text style={[styles.chipText, method === m.key && styles.chipTextSelected]}>{m.label}</Text>
          </TouchableOpacity>
        ))}
      </View>
      <Text style={styles.paymentNote}>Money you took yourself. It does not go in the cash register.</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  field: { marginBottom: Spacing.md },
  label: { fontSize: FontSize.sm, fontWeight: '700', color: Colors.textSecondary, marginBottom: 4 },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingVertical: 10, paddingHorizontal: 14, borderRadius: BorderRadius.lg, backgroundColor: Colors.surface, borderWidth: 1, borderColor: Colors.border, minHeight: 44 },
  chipSelected: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  chipText: { fontSize: FontSize.md, color: Colors.text, fontWeight: '600' },
  chipTextSelected: { color: Colors.white },
  input: { backgroundColor: Colors.surface, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border, padding: 12, fontSize: FontSize.md, marginBottom: Spacing.sm },
  customItemRow: { flexDirection: 'row', gap: 8, alignItems: 'center' },
  customItemInput: { flex: 2 },
  priceInput: { flex: 1 },
  saveButtonDisabled: { backgroundColor: Colors.border },
  smallActionButton: { backgroundColor: Colors.primary, borderRadius: BorderRadius.md, minWidth: 72, height: 48, paddingHorizontal: Spacing.md, justifyContent: 'center', alignItems: 'center', marginBottom: Spacing.sm },
  smallActionButtonText: { color: Colors.white, fontSize: FontSize.md, fontWeight: '700' },
  advanceChip: { marginBottom: Spacing.sm },
  linkButton: { minHeight: 44, justifyContent: 'center', alignSelf: 'flex-start', marginTop: Spacing.xs },
  linkButtonText: { fontSize: FontSize.md, fontWeight: '600', color: Colors.primary },
  paymentNote: { fontSize: FontSize.xs, color: Colors.textLight, marginBottom: Spacing.sm },
  switchRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 44, marginBottom: Spacing.xs },
  switchLabel: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  fullAmount: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text, marginBottom: Spacing.sm },
});
