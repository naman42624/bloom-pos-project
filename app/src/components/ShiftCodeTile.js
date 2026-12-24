// The rotating Start shift code (spec 2026-12-23 §4.2, §4.3). Staff scan the
// QR (or type the 6 digits) from their own phone to start a shift.
//
// On an approved shop device the tile asks with the device key only, so it
// works on the lock screen and even when nobody is signed in. An owner or
// manager without a key can show a shop's code with their sign-in (pass
// locationId), for when the counter computer is off (spec §5 case 12).
//
// ShopDevicePing keeps the shop's internet address fresh while someone is
// signed in on a shop device (spec §9 item 6).
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { View, Text, StyleSheet, Image, Platform, AppState, ActivityIndicator, Modal, TouchableOpacity, ScrollView } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import api from '../services/api';
import { getShopDeviceKey } from '../utils/deviceIdentity';
import {
  CODE_REFRESH_MS, formatShiftCode, secondsLeftNow, secondsLeftLabel, shiftCodeProblem, shouldShopPing,
} from '../utils/shiftGate';
import { Colors, FontSize, Spacing, BorderRadius } from '../constants/theme';

function QrPicture({ svg, size }) {
  if (!svg) return <View style={{ width: size, height: size }} />;
  if (Platform.OS === 'web') {
    return (
      <Image
        source={{ uri: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}` }}
        style={{ width: size, height: size }}
        accessibilityLabel="Start shift QR code"
      />
    );
  }
  // eslint-disable-next-line global-require
  const { SvgXml } = require('react-native-svg');
  return <SvgXml xml={svg} width={size} height={size} accessibilityLabel="Start shift QR code" />;
}

// Is the app on screen? A hidden tab or a phone in the pocket stops asking.
function useAppActive() {
  const [active, setActive] = useState(AppState.currentState !== 'background');
  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => setActive(s !== 'background'));
    return () => sub.remove();
  }, []);
  return active;
}

// mode 'device': only on a device that holds a shop key (renders nothing
// elsewhere). mode 'manager': the signed-in owner/manager's view of a shop.
export default function ShiftCodeTile({ mode = 'device', locationId = null, paused = false, qrSize = 180, style }) {
  const [hasKey, setHasKey] = useState(mode === 'manager' ? true : null);
  const [code, setCode] = useState(null); // { code, qr_svg, seconds_left, fetchedAt }
  const [problem, setProblem] = useState('');
  const [now, setNow] = useState(Date.now());
  const active = useAppActive();
  const inFlight = useRef(false);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  // The key is kept in memory after the first read, so looking again is
  // cheap: a device approved (or removed) in Settings shows (or hides) the
  // tile within a few seconds without a reload.
  useEffect(() => {
    if (mode === 'manager') return undefined;
    const look = () => getShopDeviceKey()
      .then((k) => { if (alive.current) setHasKey(!!k); })
      .catch(() => { if (alive.current) setHasKey(false); });
    look();
    const t = setInterval(look, CODE_REFRESH_MS);
    return () => clearInterval(t);
  }, [mode]);

  const fetchCode = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      const res = mode === 'manager' ? await api.shiftCode({ locationId }) : await api.shiftCode({ keyOnly: true });
      if (!alive.current) return;
      setCode({ code: res.code, qr_svg: res.qr_svg, seconds_left: res.seconds_left, fetchedAt: Date.now() });
      setProblem('');
    } catch (e) {
      if (!alive.current) return;
      setProblem(shiftCodeProblem(e));
      if (e && Number(e.status) === 401) setCode(null);
    } finally {
      inFlight.current = false;
    }
  }, [mode, locationId]);

  const running = !!hasKey && active && !paused && (mode !== 'manager' || !!locationId);

  // Ask every 5 s; count the seconds down in between.
  useEffect(() => {
    if (!running) return undefined;
    fetchCode();
    const poll = setInterval(fetchCode, CODE_REFRESH_MS);
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => { clearInterval(poll); clearInterval(tick); };
  }, [running, fetchCode]);

  const left = code ? secondsLeftNow(code.seconds_left, code.fetchedAt, now) : 0;
  // The code just changed: get the new one at once rather than up to 5 s late.
  useEffect(() => {
    if (running && code && left === 0) fetchCode();
  }, [running, code, left, fetchCode]);

  if (!hasKey) return null;

  return (
    <View style={[styles.card, style]} accessibilityRole="summary">
      <View style={styles.titleRow}>
        <Ionicons name="qr-code-outline" size={22} color={Colors.primary} />
        <Text style={styles.title}>Start shift code</Text>
      </View>
      <Text style={styles.hint}>On your own phone: tap Start shift, then scan this.</Text>
      {code ? (
        <>
          <View style={styles.qrBox}>
            <QrPicture svg={code.qr_svg} size={qrSize} />
          </View>
          <Text style={styles.code} accessibilityLabel={`Code ${String(code.code).split('').join(' ')}`} selectable={false}>
            {formatShiftCode(code.code)}
          </Text>
          <Text style={styles.timer} accessibilityLiveRegion="none">{secondsLeftLabel(left)}</Text>
        </>
      ) : !problem ? (
        <ActivityIndicator color={Colors.primary} style={{ marginVertical: Spacing.lg }} accessibilityLabel="Getting the code" />
      ) : null}
      {problem ? <Text style={styles.problem} accessibilityLiveRegion="polite">{problem}</Text> : null}
    </View>
  );
}

// The approved shop device keeps the code out of the way: a small button that
// opens the code on its own full-screen page, big enough to scan from across
// the counter. Renders nothing on any other device. `hidden` (lock screen or
// shift card coming up) closes the page.
export function ShiftCodeButton({ hidden = false, compact = false, style }) {
  const [hasKey, setHasKey] = useState(false);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let alive = true;
    const look = () => getShopDeviceKey()
      .then((k) => { if (alive) setHasKey(!!k); })
      .catch(() => { if (alive) setHasKey(false); });
    look();
    const t = setInterval(look, CODE_REFRESH_MS);
    return () => { alive = false; clearInterval(t); };
  }, []);
  useEffect(() => { if (hidden || !hasKey) setOpen(false); }, [hidden, hasKey]);

  if (!hasKey || hidden) return null;
  return (
    <>
      <TouchableOpacity
        style={[compact ? styles.pill : styles.button, style]}
        onPress={() => setOpen(true)}
        accessibilityRole="button"
        accessibilityLabel="Show the Start shift code"
      >
        <Ionicons name="qr-code-outline" size={compact ? 18 : 22} color={Colors.primary} />
        <Text style={compact ? styles.pillText : styles.buttonText}>{compact ? 'Shift code' : 'Show Start shift code'}</Text>
        {compact ? null : <Ionicons name="chevron-forward" size={20} color={Colors.textSecondary} />}
      </TouchableOpacity>
      <Modal visible={open} animationType="fade" onRequestClose={() => setOpen(false)}>
        <View style={styles.page}>
          <ScrollView contentContainerStyle={styles.pageBody}>
            <ShiftCodeTile mode="device" qrSize={260} style={styles.pageTile} />
          </ScrollView>
          <TouchableOpacity
            style={styles.closeButton}
            onPress={() => setOpen(false)}
            accessibilityRole="button"
            accessibilityLabel="Close the Start shift code"
          >
            <Text style={styles.closeText}>Close</Text>
          </TouchableOpacity>
        </View>
      </Modal>
    </>
  );
}

// Signed in on a shop device: GET /shift/ping every 5 minutes. The key is
// looked at every few seconds (like the tile), so a device approved while the
// app is open starts pinging without a reload.
export function ShopDevicePing() {
  useEffect(() => {
    let stopped = false;
    let hadKey = false;
    let lastPingAt = 0;
    const look = () => getShopDeviceKey().then((key) => {
      if (stopped) return;
      const hasKey = !!key;
      if (shouldShopPing({ hasKey, hadKey, lastPingAt, now: Date.now() })) {
        lastPingAt = Date.now();
        api.shiftPing().catch(() => {});
      }
      hadKey = hasKey;
    }).catch(() => {});
    look();
    const timer = setInterval(look, CODE_REFRESH_MS);
    return () => { stopped = true; clearInterval(timer); };
  }, []);
  return null;
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: Colors.surface, borderRadius: BorderRadius.lg, borderWidth: 1, borderColor: Colors.border,
    padding: Spacing.md, alignItems: 'center', width: '100%', maxWidth: 480, alignSelf: 'center',
  },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm },
  title: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text },
  hint: { fontSize: FontSize.md, color: Colors.textSecondary, textAlign: 'center', marginTop: Spacing.xs },
  qrBox: { marginTop: Spacing.md, padding: Spacing.sm, backgroundColor: Colors.white, borderRadius: BorderRadius.md },
  code: {
    fontSize: 52, fontWeight: '800', color: Colors.text, letterSpacing: 4, marginTop: Spacing.sm,
    fontVariant: ['tabular-nums'], textAlign: 'center',
  },
  timer: { fontSize: FontSize.md, color: Colors.textSecondary, fontVariant: ['tabular-nums'] },
  problem: { fontSize: FontSize.md, color: Colors.danger, textAlign: 'center', marginTop: Spacing.sm },
  button: {
    flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, minHeight: 52,
    paddingHorizontal: Spacing.md, backgroundColor: Colors.surface, borderRadius: BorderRadius.md,
    borderWidth: 1, borderColor: Colors.border, width: '100%', maxWidth: 480, alignSelf: 'center',
  },
  pill: {
    flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 40, paddingHorizontal: 12,
    borderRadius: 20, borderWidth: 1, borderColor: Colors.primary, marginRight: 4,
  },
  pillText: { fontSize: FontSize.sm, fontWeight: '700', color: Colors.primary },
  buttonText: { flex: 1, fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  page: { flex: 1, backgroundColor: Colors.background },
  pageBody: { flexGrow: 1, justifyContent: 'center', padding: Spacing.lg },
  pageTile: { borderWidth: 0, backgroundColor: 'transparent' },
  closeButton: {
    margin: Spacing.lg, minHeight: 56, borderRadius: BorderRadius.md, backgroundColor: Colors.primary,
    alignItems: 'center', justifyContent: 'center', width: '100%', maxWidth: 480, alignSelf: 'center',
  },
  closeText: { color: Colors.white, fontSize: FontSize.lg, fontWeight: '700' },
});
