import React, { useEffect, useState } from 'react';
import { View, Text, TouchableOpacity, ActivityIndicator, StyleSheet } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useAuth } from '../context/AuthContext';
import { useAlerts } from '../context/AlertContext';
import { bannerText, lockedText } from '../utils/alertRules';
import { notificationTarget, notificationListTarget } from '../utils/notificationTarget';
import { openTarget } from '../navigation/navigationRef';
import { isChimeUnlocked, unlockChime, watchChime } from '../utils/chime';
import { Colors, FontSize, Spacing, BorderRadius } from '../constants/theme';

const LOCKED_HEIGHT = 64; // room for two lines

// Sits above the app and pushes it down. On the lock screen it keeps its space
// even when empty, so the PIN keys never move under a finger.
export default function UrgentAlertBanner({ locked }) {
  const insets = useSafeAreaInsets();
  const { user } = useAuth();
  const { list, soundOn, saving, error, markSeen } = useAlerts();
  const [canSound, setCanSound] = useState(isChimeUnlocked());
  useEffect(() => {
    setCanSound(isChimeUnlocked());
    return watchChime(() => setCanSound(isChimeUnlocked()));
  }, []);

  if (locked) {
    if (list.length === 0) return <View style={[styles.lockedSpace, { minHeight: insets.top + LOCKED_HEIGHT }]} />;
    return (
      <View style={[styles.locked, { minHeight: insets.top + LOCKED_HEIGHT, paddingTop: insets.top + Spacing.sm }]} accessibilityRole="alert" accessibilityLiveRegion="assertive">
        <Text style={styles.lockedText}>{lockedText(list)}</Text>
      </View>
    );
  }

  const text = bannerText(list);
  if (!text) return null;

  const open = () => {
    const listTarget = notificationListTarget(user?.role);
    if (text.many) { openTarget(listTarget); return; }
    const alert = list[0];
    if (openTarget(notificationTarget(alert.data, user?.role) || listTarget)) markSeen([alert]);
  };

  return (
    <View style={[styles.banner, { paddingTop: insets.top + Spacing.sm }]}>
      <View style={styles.inner}>
        <View style={styles.row} accessibilityRole="alert" accessibilityLiveRegion="assertive">
          <Ionicons name="notifications" size={26} color={Colors.primaryDark} />
          <View style={styles.words}>
            <Text style={styles.title}>{text.title}</Text>
            {text.body ? <Text style={styles.body}>{text.body}</Text> : null}
          </View>
        </View>
        <View style={styles.buttons}>
          <TouchableOpacity style={[styles.button, styles.open]} onPress={open} activeOpacity={0.7} accessibilityRole="button">
            <Text style={styles.openText}>{text.open}</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.button, styles.seen, saving && styles.busy]}
            onPress={() => markSeen(list)}
            disabled={saving}
            activeOpacity={0.7}
            accessibilityRole="button"
            accessibilityState={{ disabled: saving, busy: saving }}
          >
            {saving ? <ActivityIndicator color={Colors.text} /> : <Text style={styles.seenText}>{text.seen}</Text>}
          </TouchableOpacity>
        </View>
        {error ? <Text style={styles.error} accessibilityRole="alert">{error}</Text> : null}
        {soundOn && !canSound ? (
          <TouchableOpacity style={styles.sound} onPress={unlockChime} accessibilityRole="button">
            <Ionicons name="volume-mute-outline" size={20} color={Colors.text} />
            <Text style={styles.soundText}>Tap here to turn on sound</Text>
          </TouchableOpacity>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  banner: { backgroundColor: Colors.warningLight, borderBottomWidth: 2, borderBottomColor: Colors.warning, paddingHorizontal: Spacing.md, paddingBottom: Spacing.sm },
  inner: { width: '100%', maxWidth: 800, alignSelf: 'center' },
  row: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm },
  words: { flex: 1 },
  title: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text },
  body: { fontSize: FontSize.md, lineHeight: 22, color: Colors.text },
  buttons: { flexDirection: 'row', gap: Spacing.sm, marginTop: Spacing.sm },
  button: { minHeight: 48, borderRadius: BorderRadius.md, alignItems: 'center', justifyContent: 'center', paddingHorizontal: Spacing.md },
  open: { flex: 2, backgroundColor: Colors.primaryDark },
  openText: { color: Colors.white, fontSize: FontSize.lg, fontWeight: '700' },
  seen: { flex: 1, borderWidth: 1, borderColor: Colors.textSecondary, backgroundColor: Colors.surface },
  seenText: { color: Colors.text, fontSize: FontSize.md, fontWeight: '600' },
  busy: { opacity: 0.5 },
  error: { color: Colors.text, fontSize: FontSize.md, fontWeight: '600', marginTop: Spacing.sm },
  sound: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, minHeight: 48 },
  soundText: { color: Colors.text, fontSize: FontSize.md, textDecorationLine: 'underline' },
  lockedSpace: { backgroundColor: Colors.background },
  locked: { backgroundColor: Colors.warningLight, paddingHorizontal: Spacing.md, paddingBottom: Spacing.sm, justifyContent: 'center' },
  lockedText: { fontSize: FontSize.md, lineHeight: 22, fontWeight: '700', color: Colors.text, textAlign: 'center' },
});
