// Full-screen Off shift / Off Wi-Fi card (spec 2026-12-23 §4.6). Shown by
// RootNavigator over the app when the shift gate refuses this person; the
// first screen of the shift overlay stack (Start shift, My attendance, My pay).
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { View, Text, StyleSheet, ScrollView, TouchableOpacity, ActivityIndicator } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useAuth } from '../context/AuthContext';
import useSubmitGuard from '../hooks/useSubmitGuard';
import { formatTime } from '../utils/datetime';
import {
  OFF_SHIFT_TITLE, OFF_SHIFT_BODY, OFF_WIFI_TITLE, OFF_WIFI_VPN_HINT, OFF_WIFI_MANAGER_HINT,
  shiftEndedLine, showWifiManagerHint,
} from '../utils/shiftGate';
import { Colors, FontSize, Spacing, BorderRadius, Shadows } from '../constants/theme';

// While the Off Wi-Fi card is up, check quietly every so often: walking back
// into the shop clears it without a tap.
const WIFI_RECHECK_MS = 15000;

// "10:00 PM" in shop time, or null when the time can't be read.
function shopClock(value) {
  const t = formatTime(value, 'en-IN', { hour: 'numeric', minute: '2-digit', hour12: true });
  return t && t !== '--:--' ? t.toUpperCase() : null;
}

function BigButton({ label, icon, onPress, busy, primary, accessibilityHint }) {
  return (
    <TouchableOpacity
      style={[styles.button, primary ? styles.primary : styles.secondary, busy && styles.busy]}
      onPress={onPress}
      disabled={busy}
      activeOpacity={0.7}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ disabled: !!busy, busy: !!busy }}
    >
      {busy ? (
        <ActivityIndicator color={primary ? Colors.white : Colors.primary} />
      ) : (
        <Ionicons name={icon} size={24} color={primary ? Colors.white : Colors.primary} />
      )}
      <Text style={[styles.buttonText, primary ? styles.primaryText : styles.secondaryText]}>{label}</Text>
    </TouchableOpacity>
  );
}

export default function ShiftGateCard({ navigation }) {
  const { shiftCard, shiftStatus, refreshShift, logout } = useAuth();
  const insets = useSafeAreaInsets();
  const guard = useSubmitGuard();
  const [checking, setChecking] = useState(false);
  const [failedTries, setFailedTries] = useState(0);
  const [loggingOut, setLoggingOut] = useState(false);
  const askedRef = useRef(false);
  const offWifi = shiftCard === 'off_wifi';

  // Off shift: ask once why (for "Your shift ended at ..."), unless known.
  useEffect(() => {
    if (shiftCard !== 'off_shift' || shiftStatus || askedRef.current) return;
    askedRef.current = true;
    refreshShift();
  }, [shiftCard, shiftStatus, refreshShift]);

  useEffect(() => {
    if (!offWifi) return undefined;
    const timer = setInterval(() => { refreshShift(); }, WIFI_RECHECK_MS);
    return () => clearInterval(timer);
  }, [offWifi, refreshShift]);

  const tryAgain = useCallback(async () => {
    setChecking(true);
    try {
      const status = await refreshShift();
      // Still refused (or no answer): count it. A cleared card unmounts this.
      if (!status || status.state === 'off_wifi') setFailedTries((n) => n + 1);
    } finally {
      setChecking(false);
    }
  }, [refreshShift]);

  const doLogout = useCallback(async () => {
    setLoggingOut(true);
    try {
      await logout();
    } finally {
      setLoggingOut(false);
    }
  }, [logout]);

  const endedLine = offWifi ? null : shiftEndedLine(shiftStatus, shopClock);

  return (
    <ScrollView
      style={styles.screen}
      contentContainerStyle={[styles.content, { paddingTop: insets.top + Spacing.xl, paddingBottom: insets.bottom + Spacing.xl }]}
    >
      <View style={styles.card}>
        <View style={[styles.iconCircle, offWifi && styles.iconCircleWifi]}>
          <Ionicons name={offWifi ? 'wifi-outline' : 'time-outline'} size={48} color={offWifi ? Colors.warning : Colors.primary} />
        </View>

        {offWifi ? (
          <Text style={styles.title} accessibilityRole="header">{OFF_WIFI_TITLE}</Text>
        ) : (
          <>
            <Text style={styles.title} accessibilityRole="header">{OFF_SHIFT_TITLE}</Text>
            {endedLine ? <Text style={styles.ended}>{endedLine}</Text> : null}
            <Text style={styles.body}>{OFF_SHIFT_BODY}</Text>
          </>
        )}

        <View style={styles.actions}>
          {offWifi ? (
            <>
              <BigButton primary label="Try again" icon="refresh" busy={checking} onPress={guard(tryAgain)} />
              <Text style={styles.hint}>{OFF_WIFI_VPN_HINT}</Text>
              {showWifiManagerHint(failedTries) ? (
                <Text style={[styles.hint, styles.managerHint]} accessibilityLiveRegion="polite">{OFF_WIFI_MANAGER_HINT}</Text>
              ) : null}
              {/* Gone home without clocking out (spec case 8): clock out from here. */}
              <BigButton label="My attendance" icon="calendar-outline" onPress={() => navigation.navigate('ShiftAttendance')} />
            </>
          ) : (
            <>
              <BigButton
                primary
                label="Start shift"
                icon="qr-code-outline"
                onPress={() => navigation.navigate('StartShift')}
                accessibilityHint="Opens the camera to scan the code on the counter screen"
              />
              <BigButton label="My attendance" icon="calendar-outline" onPress={() => navigation.navigate('ShiftAttendance')} />
              <BigButton label="My pay" icon="wallet-outline" onPress={() => navigation.navigate('ShiftMyPay')} />
            </>
          )}
        </View>
      </View>

      <TouchableOpacity
        style={styles.logout}
        onPress={guard(doLogout)}
        disabled={loggingOut}
        accessibilityRole="button"
        accessibilityLabel="Log out"
      >
        {loggingOut ? <ActivityIndicator color={Colors.textSecondary} /> : <Ionicons name="log-out-outline" size={22} color={Colors.textSecondary} />}
        <Text style={styles.logoutText}>Log out</Text>
      </TouchableOpacity>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: Colors.background },
  content: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: Spacing.md },
  card: {
    width: '100%', maxWidth: 480, backgroundColor: Colors.surface, borderRadius: BorderRadius.lg,
    padding: Spacing.lg, alignItems: 'center', ...Shadows.md,
  },
  iconCircle: {
    width: 88, height: 88, borderRadius: 44, backgroundColor: Colors.primaryGlow,
    alignItems: 'center', justifyContent: 'center', marginBottom: Spacing.md,
  },
  iconCircleWifi: { backgroundColor: Colors.warningLight },
  title: { fontSize: FontSize.xl, fontWeight: '700', color: Colors.text, textAlign: 'center', lineHeight: 34 },
  ended: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text, textAlign: 'center', marginTop: Spacing.sm },
  body: { fontSize: FontSize.md, color: Colors.textSecondary, textAlign: 'center', marginTop: Spacing.sm, lineHeight: 24 },
  actions: { width: '100%', marginTop: Spacing.lg, gap: Spacing.md },
  button: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: Spacing.sm,
    minHeight: 56, borderRadius: BorderRadius.md, paddingHorizontal: Spacing.lg,
  },
  primary: { backgroundColor: Colors.primary, minHeight: 64 },
  secondary: { backgroundColor: Colors.surface, borderWidth: 2, borderColor: Colors.primary },
  busy: { opacity: 0.6 },
  buttonText: { fontSize: FontSize.lg, fontWeight: '700' },
  primaryText: { color: Colors.white },
  secondaryText: { color: Colors.primary },
  hint: { fontSize: FontSize.sm, color: Colors.textSecondary, textAlign: 'center', lineHeight: 20 },
  managerHint: { color: Colors.text, fontWeight: '600' },
  logout: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: Spacing.sm,
    minHeight: 48, minWidth: 160, marginTop: Spacing.xl, paddingHorizontal: Spacing.md,
  },
  logoutText: { fontSize: FontSize.md, fontWeight: '600', color: Colors.textSecondary },
});
