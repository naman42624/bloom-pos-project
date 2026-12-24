// Settings → Shift pass (spec 2026-12-23 §4.2–§4.5). Owner and manager.
//
// - This device: approve it as a shop device (the counter computer). It then
//   shows the Start shift code and staff signed in on it work as before.
// - Shop devices: the list, with Remove.
// - Owner only: the "Shift pass required" and "Check shop Wi-Fi" switches and
//   the shop internet addresses learned from the shop device.
// - On shift now: who started a shift on their own phone, with End shift.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  View, Text, StyleSheet, ScrollView, TextInput, TouchableOpacity, ActivityIndicator, Switch, RefreshControl,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import AsyncStorage from '@react-native-async-storage/async-storage';
import api from '../services/api';
import { useAuth } from '../context/AuthContext';
import Button from '../components/Button';
import ShiftCodeTile from '../components/ShiftCodeTile';
import { showConfirm } from '../utils/alert';
import { formatDateTime, formatTime } from '../utils/datetime';
import { getShopDeviceKey, setShopDeviceKey, clearShopDeviceKey } from '../utils/deviceIdentity';
import { NEED_SHOP_DEVICE, WIFI_CHECK_OFF_NOTE, hasShopDeviceFor, lastSeenLabel } from '../utils/shiftGate';
import { Colors, FontSize, Spacing, BorderRadius } from '../constants/theme';

// Which list entry is this device (only to label it and to forget the key
// when this device's own entry is removed). Not secret.
const THIS_DEVICE_ID = '@petal_shop_device_row_id';

const problem = (err, fallback) => (err && (err.raw_message || err.message)) || fallback;
const when = (iso) => formatDateTime(iso, 'en-IN', { year: undefined });
const clock = (iso) => formatTime(iso, 'en-IN', { hour: 'numeric', minute: '2-digit', hour12: true });

function Section({ title, hint, children }) {
  return (
    <View style={styles.sectionBox}>
      <Text style={styles.section} accessibilityRole="header">{title}</Text>
      {hint ? <Text style={styles.hint}>{hint}</Text> : null}
      {children}
    </View>
  );
}

function SwitchRow({ label, value, onChange, disabled }) {
  return (
    <View style={[styles.card, styles.switchRow]}>
      <Text style={styles.switchLabel}>{label}</Text>
      <Switch
        value={value}
        onValueChange={onChange}
        disabled={disabled}
        accessibilityLabel={label}
        trackColor={{ true: `${Colors.primary}80` }}
        thumbColor={value ? Colors.primary : Colors.textLight}
      />
    </View>
  );
}

export default function ShiftPassSettingsScreen() {
  const { user, activeLocation } = useAuth();
  const isOwner = user?.role === 'owner';

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [locations, setLocations] = useState([]);
  const [locationId, setLocationId] = useState(activeLocation?.id || null);
  const [devices, setDevices] = useState([]);
  const [passes, setPasses] = useState([]);
  const [addresses, setAddresses] = useState([]);
  const [required, setRequired] = useState(false);
  const [wifiCheck, setWifiCheck] = useState(true);
  const [hasKey, setHasKey] = useState(false);
  const [thisRowId, setThisRowId] = useState(null);

  const [approving, setApproving] = useState(false);
  const [deviceName, setDeviceName] = useState('Counter PC');
  const [approveError, setApproveError] = useState('');
  const [switchError, setSwitchError] = useState('');
  const [listError, setListError] = useState('');
  const [showCode, setShowCode] = useState(false);
  const busy = useRef(false);
  const [busyLabel, setBusyLabel] = useState('');

  const load = useCallback(async () => {
    setLoadError('');
    try {
      const [locs, devs, s, key, rowId] = await Promise.all([
        api.getLocations(),
        api.shopDevices(),
        api.getSettings(),
        getShopDeviceKey(),
        AsyncStorage.getItem(THIS_DEVICE_ID).catch(() => null),
      ]);
      const locList = (locs.data && (locs.data.locations || locs.data)) || [];
      const list = Array.isArray(locList) ? locList.filter((l) => l.is_active !== 0 && l.is_active !== false) : [];
      setLocations(list);
      const loc = locationId || (list[0] && list[0].id) || null;
      setLocationId(loc);
      setDevices(devs.data || []);
      const settings = (s.data && s.data.settings) || {};
      setRequired(String(settings.shift_pass_required?.value || '0').trim() === '1');
      setWifiCheck(String(settings.shift_wifi_check?.value ?? '1').trim() !== '0');
      setHasKey(!!key);
      setThisRowId(key && rowId ? Number(rowId) : null);
      if (loc) {
        const [p, a] = await Promise.all([
          api.shiftPasses(loc),
          isOwner ? api.shopAddresses(loc) : Promise.resolve({ data: [] }),
        ]);
        setPasses(p.data || []);
        setAddresses(a.data || []);
      }
    } catch (err) {
      setLoadError(problem(err, "Couldn't load the shift pass settings. Check the internet and tap Try again."));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [locationId, isOwner]);

  useEffect(() => { load(); }, [load]);
  // A refusal is about the shop it was shown for: picking another shop clears it.
  useEffect(() => { setSwitchError(''); }, [locationId]);

  // One action at a time.
  const run = async (label, work) => {
    if (busy.current) return;
    busy.current = true;
    setBusyLabel(label);
    try {
      await work();
    } finally {
      busy.current = false;
      setBusyLabel('');
    }
  };

  const approve = () => run('Approving…', async () => {
    setApproveError('');
    const name = deviceName.trim();
    if (!name) { setApproveError('Give this device a short name, like Counter PC.'); return; }
    if (!locationId) { setApproveError('Pick the shop this device stays in.'); return; }
    try {
      const res = await api.approveShopDevice(locationId, name);
      try {
        await setShopDeviceKey(res.data.key);
      } catch (_e) {
        // The key could not be kept: this device would not work as a shop
        // device, so take the new entry off the list again.
        await api.removeShopDevice(res.data.id).catch(() => {});
        setApproveError("This device couldn't save its shop key. Check the browser allows saving data, then try again.");
        return;
      }
      await AsyncStorage.setItem(THIS_DEVICE_ID, String(res.data.id)).catch(() => {});
      setApproving(false);
      await load();
    } catch (err) {
      setApproveError(problem(err, "Couldn't approve this device. Check the internet and try again."));
    }
  });

  const removeDevice = (d) => {
    const mine = thisRowId === d.id;
    showConfirm(
      `Remove ${d.name}?`,
      mine
        ? 'This device stops being a shop device now. Staff signed in on it will need to start a shift by scanning.'
        : `${d.name} stops being a shop device now. Staff signed in on it will need to start a shift by scanning.`,
      () => run('Removing…', async () => {
        setListError('');
        try {
          await api.removeShopDevice(d.id);
          if (mine) {
            await clearShopDeviceKey();
            await AsyncStorage.removeItem(THIS_DEVICE_ID).catch(() => {});
          }
          await load();
        } catch (err) {
          setListError(problem(err, "Couldn't remove it. Check the internet and try again."));
        }
      }),
      { confirmLabel: 'Remove', destructive: true },
    );
  };

  const saveSwitch = (key, value, setLocal, before) => run('Saving…', async () => {
    setSwitchError('');
    setLocal(value);
    try {
      await api.updateSettings({ [key]: value ? '1' : '0' });
    } catch (err) {
      setLocal(before);
      setSwitchError(problem(err, "Couldn't save. Check the internet and try again."));
    }
  });

  const toggleRequired = (value) => {
    setSwitchError('');
    if (value && !hasShopDeviceFor(devices, locationId)) {
      setSwitchError(NEED_SHOP_DEVICE);
      return;
    }
    if (value) {
      showConfirm(
        'Turn on the shift pass?',
        'Counter staff, employees and florists can then work only on the counter computer, or on their own phone after scanning the Start shift code at the shop.',
        () => saveSwitch('shift_pass_required', true, setRequired, false),
        { confirmLabel: 'Turn on' },
      );
      return;
    }
    saveSwitch('shift_pass_required', false, setRequired, true);
  };
  const toggleWifi = (value) => saveSwitch('shift_wifi_check', value, setWifiCheck, !value);

  const endPass = (p) => {
    showConfirm(
      `End ${p.user_name}'s shift?`,
      `${p.user_name} will need to scan the Start shift code again to keep working on their phone.`,
      () => run('Ending…', async () => {
        setListError('');
        try {
          await api.endShiftPass(p.id);
          await load();
        } catch (err) {
          setListError(problem(err, "Couldn't end the shift. Check the internet and try again."));
        }
      }),
      { confirmLabel: 'End shift', destructive: true },
    );
  };

  if (loading) return <View style={styles.center}><ActivityIndicator size="large" color={Colors.primary} /></View>;
  if (loadError) {
    return (
      <View style={styles.center}>
        <Text style={styles.muted}>{loadError}</Text>
        <Button title="Try again" onPress={() => { setLoading(true); load(); }} style={{ marginTop: Spacing.md }} />
      </View>
    );
  }

  // This device's entry was removed (here or on another device): its key is
  // worthless, so offer to approve it again.
  const keyRemoved = hasKey && !!thisRowId && !devices.some((d) => Number(d.id) === thisRowId);
  const isShopDevice = hasKey && !keyRemoved;
  const locName = (id) => (locations.find((l) => Number(l.id) === Number(id)) || {}).name || 'Shop';
  const shopDevices = devices.filter((d) => !locationId || Number(d.location_id) === Number(locationId));

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={styles.content}
      keyboardShouldPersistTaps="handled"
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); load(); }} colors={[Colors.primary]} />}
    >
      {locations.length > 1 ? (
        <View style={styles.chips}>
          {locations.map((l) => {
            const on = Number(l.id) === Number(locationId);
            return (
              <TouchableOpacity
                key={l.id}
                style={[styles.chip, on && styles.chipOn]}
                onPress={() => { if (!on) { setLocationId(l.id); setLoading(true); } }}
                accessibilityRole="button"
                accessibilityState={{ selected: on }}
              >
                <Text style={[styles.chipText, on && styles.chipTextOn]}>{l.name}</Text>
              </TouchableOpacity>
            );
          })}
        </View>
      ) : null}

      {busyLabel ? <Text style={styles.okText}>{busyLabel}</Text> : null}

      {/* This device */}
      <Section title="This device">
        {isShopDevice ? (
          <>
            <View style={[styles.card, styles.okRow]}>
              <Ionicons name="checkmark-circle" size={24} color={Colors.success} />
              <Text style={styles.okLine}>This is a shop device. Staff sign in here with their code and PIN, no scan needed.</Text>
            </View>
            <ShiftCodeTile mode="device" />
          </>
        ) : approving ? (
          <View style={styles.card}>
            <Text style={styles.label}>Name of this device</Text>
            <TextInput
              style={styles.input}
              value={deviceName}
              onChangeText={setDeviceName}
              maxLength={60}
              placeholder="Counter PC"
              placeholderTextColor={Colors.textLight}
              accessibilityLabel="Name of this device"
            />
            <Text style={[styles.label, { marginTop: Spacing.md }]}>It stays in</Text>
            <View style={styles.chips}>
              {locations.map((l) => {
                const on = Number(l.id) === Number(locationId);
                return (
                  <TouchableOpacity
                    key={l.id}
                    style={[styles.chip, on && styles.chipOn]}
                    onPress={() => setLocationId(l.id)}
                    accessibilityRole="button"
                    accessibilityState={{ selected: on }}
                  >
                    <Text style={[styles.chipText, on && styles.chipTextOn]}>{l.name}</Text>
                  </TouchableOpacity>
                );
              })}
            </View>
            {approveError ? <Text style={styles.error} accessibilityLiveRegion="polite">{approveError}</Text> : null}
            <Button title="Approve this device" onPress={approve} loading={busyLabel === 'Approving…'} style={{ marginTop: Spacing.md }} />
            <Button title="Cancel" variant="ghost" onPress={() => { setApproving(false); setApproveError(''); }} style={{ marginTop: Spacing.xs }} />
          </View>
        ) : (
          <>
            {keyRemoved ? <Text style={styles.error}>This device was removed from the shop devices. Approve it again to use it at the counter.</Text> : null}
            <Text style={styles.hint}>Do this on the computer or tablet that stays at the counter. It then shows the Start shift code, and staff can sign in on it with their code and PIN, no scan needed.</Text>
            <Button title="This is a shop device" onPress={() => setApproving(true)} />
            <Button
              title={showCode ? 'Hide the Start shift code' : 'Show the Start shift code on this phone'}
              variant="outline"
              onPress={() => setShowCode((v) => !v)}
              style={{ marginTop: Spacing.sm }}
            />
            <Text style={[styles.hint, { marginTop: Spacing.xs }]}>For when the counter computer is off: staff can scan the code from your screen.</Text>
            {showCode ? <View style={{ marginTop: Spacing.sm }}><ShiftCodeTile mode="manager" locationId={locationId} /></View> : null}
          </>
        )}
      </Section>

      {/* Shop devices */}
      <Section title="Shop devices">
        {shopDevices.length === 0 ? <Text style={styles.muted}>No shop device yet.</Text> : null}
        {shopDevices.map((d) => (
          <View key={d.id} style={[styles.card, styles.listRow]}>
            <View style={{ flex: 1 }}>
              <Text style={styles.rowTitle}>{d.name}{thisRowId === d.id ? ' (this device)' : ''}</Text>
              <Text style={styles.rowSub}>{locName(d.location_id)} · {lastSeenLabel(d.last_seen_at, when)}</Text>
            </View>
            <TouchableOpacity
              style={styles.smallBtn}
              onPress={() => removeDevice(d)}
              disabled={!!busyLabel}
              accessibilityRole="button"
              accessibilityLabel={`Remove ${d.name}`}
            >
              <Text style={styles.smallBtnText}>Remove</Text>
            </TouchableOpacity>
          </View>
        ))}
      </Section>

      {/* Owner switches */}
      <Section title="Rules">
        {isOwner ? (
          <>
            <SwitchRow label="Shift pass required" value={required} onChange={toggleRequired} disabled={!!busyLabel} />
            <Text style={styles.hint}>On: counter staff, employees and florists work only on a shop device, or on their own phone after scanning the Start shift code at the shop.</Text>
            {switchError ? <Text style={styles.error} accessibilityLiveRegion="polite">{switchError}</Text> : null}
            <SwitchRow label="Check shop Wi-Fi" value={wifiCheck} onChange={toggleWifi} disabled={!!busyLabel} />
            <Text style={styles.hint}>{WIFI_CHECK_OFF_NOTE}</Text>
            <Text style={styles.label}>Shop internet addresses</Text>
            <Text style={styles.hint}>Learned from the shop device. A phone counts as on the shop Wi-Fi when it uses one of these.</Text>
            {addresses.length === 0 ? <Text style={styles.muted}>None yet. Open the app on the shop device.</Text> : null}
            {addresses.map((a) => (
              <View key={`${a.address}-${a.family}`} style={[styles.card, styles.addrRow]}>
                <Text style={styles.addr} selectable>{a.address}</Text>
                <Text style={styles.rowSub}>
                  {a.device_name ? `From ${a.device_name}${a.device_removed_at ? ' (removed)' : ''} · ` : ''}{lastSeenLabel(a.last_seen_at, when)}
                </Text>
              </View>
            ))}
          </>
        ) : (
          <Text style={styles.muted}>
            Shift pass: {required ? 'on' : 'off'}. Check shop Wi-Fi: {wifiCheck ? 'on' : 'off'}. Only the owner can change these.
          </Text>
        )}
      </Section>

      {/* On shift now */}
      <Section title="On shift now" hint="People who started a shift on their own phone. Staff on the shop device are not listed.">
        {listError ? <Text style={styles.error} accessibilityLiveRegion="polite">{listError}</Text> : null}
        {passes.length === 0 ? <Text style={styles.muted}>Nobody right now.</Text> : null}
        {passes.map((p) => (
          <View key={p.id} style={[styles.card, styles.listRow]}>
            <View style={{ flex: 1 }}>
              <Text style={styles.rowTitle}>{p.user_name}</Text>
              <Text style={styles.rowSub}>Since {clock(p.started_at)} · until {clock(p.ends_at)}</Text>
            </View>
            <TouchableOpacity
              style={styles.smallBtn}
              onPress={() => endPass(p)}
              disabled={!!busyLabel}
              accessibilityRole="button"
              accessibilityLabel={`End ${p.user_name}'s shift`}
            >
              <Text style={styles.smallBtnText}>End shift</Text>
            </TouchableOpacity>
          </View>
        ))}
      </Section>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background },
  content: { padding: Spacing.md, paddingBottom: Spacing.xxl, width: '100%', maxWidth: 800, alignSelf: 'center' },
  center: { flex: 1, justifyContent: 'center', alignItems: 'center', padding: Spacing.lg, backgroundColor: Colors.background },
  muted: { fontSize: FontSize.md, color: Colors.textSecondary },
  sectionBox: { marginTop: Spacing.lg },
  section: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text, marginBottom: Spacing.xs },
  hint: { fontSize: FontSize.sm, color: Colors.textSecondary, marginBottom: Spacing.sm },
  label: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text, marginBottom: Spacing.xs, marginTop: Spacing.sm },
  card: {
    backgroundColor: Colors.surface, borderRadius: BorderRadius.md, padding: Spacing.md,
    marginBottom: Spacing.sm, borderWidth: 1, borderColor: Colors.border,
  },
  input: {
    backgroundColor: Colors.surface, borderRadius: BorderRadius.sm, borderWidth: 1, borderColor: Colors.border,
    paddingHorizontal: Spacing.md, minHeight: 48, fontSize: FontSize.md, color: Colors.text,
  },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.sm },
  chip: {
    minHeight: 48, paddingHorizontal: Spacing.lg, justifyContent: 'center', borderRadius: BorderRadius.md,
    borderWidth: 1, borderColor: Colors.border, backgroundColor: Colors.surface,
  },
  chipOn: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  chipText: { fontSize: FontSize.md, color: Colors.text, fontWeight: '600' },
  chipTextOn: { color: Colors.white },
  okRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm },
  okLine: { flex: 1, fontSize: FontSize.md, color: Colors.text },
  okText: { fontSize: FontSize.sm, color: Colors.success, fontWeight: '600', marginTop: Spacing.sm },
  switchRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 56 },
  switchLabel: { flex: 1, fontSize: FontSize.md, fontWeight: '600', color: Colors.text, marginRight: Spacing.md },
  listRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm },
  rowTitle: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text },
  rowSub: { fontSize: FontSize.sm, color: Colors.textSecondary, marginTop: 2 },
  smallBtn: {
    minHeight: 48, paddingHorizontal: Spacing.md, justifyContent: 'center', borderRadius: BorderRadius.md,
    borderWidth: 1, borderColor: Colors.danger,
  },
  smallBtnText: { fontSize: FontSize.md, fontWeight: '600', color: Colors.danger },
  addrRow: { paddingVertical: Spacing.sm },
  addr: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text, fontVariant: ['tabular-nums'] },
  error: { fontSize: FontSize.md, color: Colors.danger, marginBottom: Spacing.sm },
});
