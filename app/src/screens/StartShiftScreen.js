// Start shift (spec 2026-12-23 §4.3): scan the code on the counter screen,
// or type the 6-digit number under it. Opened from the Off shift card.
// Taps: open app (card shown) → Start shift → scan = 2 taps + scan.
import React, { useCallback, useRef, useState } from 'react';
import {
  View, Text, StyleSheet, ScrollView, TextInput, TouchableOpacity, ActivityIndicator, Platform,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useIsFocused } from '@react-navigation/native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import ProductScanner from '../components/scan/ProductScanner';
import { useAuth } from '../context/AuthContext';
import api from '../services/api';
import { parseShiftQr, cleanTypedCode, OFF_WIFI_VPN_HINT } from '../utils/shiftGate';
import { Colors, FontSize, Spacing, BorderRadius } from '../constants/theme';

const NOT_SHIFT_CODE = "That isn't the Start shift code. Scan the code on the counter screen.";
const NO_SHOP = 'Pick your shop first: log out, then log in again at the shop.';
const SCANNER_COPY = {
  noCamera: 'No camera found on this device. Type the 6-digit number under the code instead.',
  unsupported: 'This browser cannot open the camera here. Type the 6-digit number under the code instead.',
};

export default function StartShiftScreen() {
  const { activeLocation, locations, getDeviceLocationId, shiftStarted, refreshShift } = useAuth();
  const insets = useSafeAreaInsets();
  const focused = useIsFocused();
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const busyRef = useRef(false);

  // The phone's active shop, else the one this device remembers, else the first linked shop.
  const typedLocationId = useCallback(async () => {
    if (activeLocation?.id) return Number(activeLocation.id);
    try {
      const saved = Number(await getDeviceLocationId());
      if (saved > 0) return saved;
    } catch (e) { /* fall through */ }
    return locations && locations[0] ? Number(locations[0].id) : null;
  }, [activeLocation, locations, getDeviceLocationId]);

  const start = useCallback(async (locationId, code) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await api.startShift(locationId, code);
      // The card closes and the app opens. A second look confirms it.
      shiftStarted();
      refreshShift();
    } catch (err) {
      setError({ message: err.message, wifi: err.code === 'OFF_WIFI' });
      setTyped('');
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [shiftStarted, refreshShift]);

  const handleCode = useCallback((raw) => {
    if (busyRef.current) return;
    const parsed = parseShiftQr(raw);
    if (!parsed) { setError({ message: NOT_SHIFT_CODE }); return; }
    start(parsed.locationId, parsed.code);
  }, [start]);

  const submitTyped = useCallback(async (value) => {
    const code = cleanTypedCode(value);
    if (code.length !== 6) { setError({ message: 'Type all 6 numbers shown under the code.' }); return; }
    const locationId = await typedLocationId();
    if (!locationId) { setError({ message: NO_SHOP }); return; }
    start(locationId, code);
  }, [typedLocationId, start]);

  const onType = (text) => {
    const code = cleanTypedCode(text);
    setTyped(code);
    if (error) setError(null);
    // The 6th number starts the shift: no extra tap.
    if (code.length === 6) submitTyped(code);
  };

  return (
    <ScrollView
      style={styles.screen}
      contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + Spacing.xl }]}
      keyboardShouldPersistTaps="handled"
    >
      <View style={styles.column}>
        <Text style={styles.lead}>Point the camera at the code on the counter screen.</Text>

        <View style={styles.cameraBox}>
          <ProductScanner onCode={handleCode} paused={busy || !focused} copy={SCANNER_COPY}>
            {busy ? (
              <View style={styles.overlay} pointerEvents="none">
                <View style={styles.pill}>
                  <ActivityIndicator color={Colors.white} />
                  <Text style={styles.pillText}>Starting your shift{'…'}</Text>
                </View>
              </View>
            ) : null}
          </ProductScanner>
        </View>

        {error ? (
          <View style={styles.errorBox} accessibilityLiveRegion="assertive">
            <Ionicons name="alert-circle" size={24} color={Colors.error} />
            <View style={styles.errorTextWrap}>
              <Text style={styles.errorText}>{error.message}</Text>
              {error.wifi ? <Text style={styles.errorHint}>{OFF_WIFI_VPN_HINT}</Text> : null}
            </View>
          </View>
        ) : null}

        <Text style={styles.label} nativeID="typedCodeLabel">Camera not working? Type the 6-digit number under the code</Text>
        <View style={styles.typeRow}>
          <TextInput
            style={styles.input}
            value={typed}
            onChangeText={onType}
            keyboardType="number-pad"
            inputMode="numeric"
            maxLength={Platform.OS === 'web' ? 12 : 6}
            placeholder="6 numbers"
            placeholderTextColor={Colors.textLight}
            editable={!busy}
            accessibilityLabel="6-digit Start shift number"
            accessibilityLabelledBy="typedCodeLabel"
            autoComplete="one-time-code"
            textContentType="oneTimeCode"
          />
          <TouchableOpacity
            style={[styles.goButton, (busy || typed.length !== 6) && styles.goDisabled]}
            onPress={() => submitTyped(typed)}
            disabled={busy || typed.length !== 6}
            accessibilityRole="button"
            accessibilityLabel="Start shift"
            accessibilityState={{ disabled: busy || typed.length !== 6, busy }}
          >
            {busy ? <ActivityIndicator color={Colors.white} /> : <Text style={styles.goText}>Start shift</Text>}
          </TouchableOpacity>
        </View>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: Colors.background },
  content: { padding: Spacing.md, alignItems: 'center' },
  column: { width: '100%', maxWidth: 520 },
  lead: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text, marginBottom: Spacing.md, textAlign: 'center' },
  cameraBox: { width: '100%', aspectRatio: 1, maxHeight: 420, borderRadius: BorderRadius.lg, overflow: 'hidden', backgroundColor: Colors.black },
  overlay: { ...StyleSheet.absoluteFillObject, alignItems: 'center', justifyContent: 'center' },
  pill: {
    flexDirection: 'row', alignItems: 'center', gap: Spacing.sm,
    backgroundColor: 'rgba(0,0,0,0.7)', borderRadius: BorderRadius.md, padding: Spacing.md,
  },
  pillText: { color: Colors.white, fontSize: FontSize.md, fontWeight: '600' },
  errorBox: {
    flexDirection: 'row', gap: Spacing.sm, alignItems: 'flex-start', marginTop: Spacing.md,
    backgroundColor: Colors.errorLight, borderRadius: BorderRadius.md, padding: Spacing.md,
  },
  errorTextWrap: { flex: 1, gap: Spacing.xs },
  errorText: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text, lineHeight: 22 },
  errorHint: { fontSize: FontSize.sm, color: Colors.textSecondary },
  label: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text, marginTop: Spacing.lg, marginBottom: Spacing.sm },
  typeRow: { flexDirection: 'row', gap: Spacing.sm, alignItems: 'stretch' },
  input: {
    flex: 1, minWidth: 0, minHeight: 56, borderWidth: 2, borderColor: Colors.border, borderRadius: BorderRadius.md,
    backgroundColor: Colors.surface, paddingHorizontal: Spacing.md, fontSize: FontSize.xl, fontWeight: '700',
    letterSpacing: 4, color: Colors.text, fontVariant: ['tabular-nums'],
  },
  goButton: {
    minHeight: 56, paddingHorizontal: Spacing.md, borderRadius: BorderRadius.md,
    backgroundColor: Colors.primary, alignItems: 'center', justifyContent: 'center',
  },
  goDisabled: { opacity: 0.45 },
  goText: { color: Colors.white, fontSize: FontSize.md, fontWeight: '700' },
});
