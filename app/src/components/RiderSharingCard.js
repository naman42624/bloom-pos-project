import React, { useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, ActivityIndicator, Linking } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Colors, FontSize, Spacing, BorderRadius } from '../constants/theme';
import { useRiderSharing } from '../context/RiderSharingContext';
import useSubmitGuard from '../hooks/useSubmitGuard';

// Top of My Deliveries (phone app only): the rider turns location sharing on and off.
// Hidden where sharing can't run (web, Expo Go).
export default function RiderSharingCard() {
  const { sharing, refused, startFailed, available, start, stop } = useRiderSharing();
  const guard = useSubmitGuard();
  const [working, setWorking] = useState(false);

  const run = (fn) => guard(async () => {
    setWorking(true);
    try { await fn(); } finally { setWorking(false); }
  });

  if (!available) return null;

  if (sharing) {
    return (
      <View style={[styles.card, styles.cardOn]}>
        <View style={styles.row}>
          <Ionicons name="navigate" size={24} color={Colors.success} />
          <Text style={styles.onText}>Sharing your location</Text>
        </View>
        <TouchableOpacity
          style={styles.stopBtn}
          onPress={run(stop)}
          disabled={working}
          accessibilityRole="button"
          accessibilityLabel="Stop sharing my location"
          accessibilityState={{ disabled: working }}
        >
          {working ? <ActivityIndicator color={Colors.text} /> : <Text style={styles.stopText}>Stop</Text>}
        </TouchableOpacity>
      </View>
    );
  }

  return (
    <View style={styles.card}>
      <TouchableOpacity
        style={[styles.startBtn, working && styles.dim]}
        onPress={run(start)}
        disabled={working}
        accessibilityRole="button"
        accessibilityState={{ disabled: working }}
      >
        {working ? <ActivityIndicator color="#fff" /> : (
          <>
            <Ionicons name="navigate-outline" size={22} color="#fff" />
            <Text style={styles.startText}>Share my location</Text>
          </>
        )}
      </TouchableOpacity>
      {startFailed && !refused && (
        <Text style={[styles.help, styles.failText]} accessibilityLiveRegion="polite">
          Could not start sharing. Try again.
        </Text>
      )}
      {refused && (
        <View style={{ marginTop: Spacing.sm }}>
          <Text style={styles.help}>Location is off for Flower point. Turn it on in your phone's Settings.</Text>
          <TouchableOpacity
            style={styles.settingsBtn}
            onPress={() => { Linking.openSettings().catch(() => {}); }}
            accessibilityRole="button"
          >
            <Text style={styles.settingsText}>Open Settings</Text>
          </TouchableOpacity>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: Colors.surface, borderRadius: BorderRadius.md, padding: Spacing.md,
    marginHorizontal: Spacing.md, marginTop: Spacing.md, borderWidth: 1, borderColor: Colors.border,
  },
  cardOn: { backgroundColor: Colors.successLight, borderColor: Colors.success },
  row: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, marginBottom: Spacing.sm },
  onText: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text, flexShrink: 1 },
  startBtn: {
    minHeight: 52, flexDirection: 'row', gap: Spacing.sm, alignItems: 'center', justifyContent: 'center',
    // Darker green than Colors.success so the white text is easy to read (about 5:1).
    backgroundColor: '#2E7D32', borderRadius: BorderRadius.md, paddingHorizontal: Spacing.md,
  },
  startText: { color: '#fff', fontSize: FontSize.lg, fontWeight: '700' },
  dim: { opacity: 0.6 },
  failText: { marginTop: Spacing.sm, marginBottom: 0 },
  stopBtn: {
    minHeight: 48, alignItems: 'center', justifyContent: 'center', backgroundColor: Colors.surface,
    borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border, paddingHorizontal: Spacing.md,
  },
  stopText: { color: Colors.text, fontSize: FontSize.lg, fontWeight: '700' },
  help: { fontSize: FontSize.md, color: Colors.text, lineHeight: 22, marginBottom: Spacing.sm },
  settingsBtn: {
    minHeight: 48, alignItems: 'center', justifyContent: 'center', borderRadius: BorderRadius.md,
    borderWidth: 1, borderColor: Colors.primary, paddingHorizontal: Spacing.md,
  },
  settingsText: { color: Colors.primary, fontSize: FontSize.md, fontWeight: '700' },
});
