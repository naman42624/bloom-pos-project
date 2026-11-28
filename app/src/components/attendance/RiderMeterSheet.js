import React, { useEffect, useRef, useState } from 'react';
import {
  View, Text, StyleSheet, Modal, TouchableOpacity, TextInput, Image,
  ActivityIndicator, KeyboardAvoidingView, ScrollView, Platform,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as ImagePicker from 'expo-image-picker';
import api from '../../services/api';
import { Colors, FontSize, Spacing, BorderRadius } from '../../constants/theme';
import { showAlert, showConfirm } from '../../utils/alert';
import useSubmitGuard from '../../hooks/useSubmitGuard';
import { bumpActivity } from '../../hooks/useIdleLock';
import { lastReadingLine, workKmText } from '../../utils/riderKm';

// The rider's own bike meter reading (plan 2026-11-28-rider-km-place, Task 4):
// a meter photo plus the number, always stamped with the server's now.
const KIND_WORDS = { arrive: 'Arriving', leave: 'Going home' };
const CAMERA_FAILED = 'The camera did not open. Ask the counter to add your reading.';
const NO_PHOTO = 'Take a photo of the bike meter.';
// The server's METER_DOWN copy says "tap Type km instead", which the counter
// form has and this sheet does not.
const METER_DOWN = "The meter can't go down. Check the number and type it again. If it is right, ask the counter to add your reading.";

// Digits and one decimal point; the number pad on web lets anything in.
function cleanMeter(text) {
  const t = String(text || '').replace(/[^0-9.]/g, '');
  const i = t.indexOf('.');
  return i === -1 ? t : t.slice(0, i + 1) + t.slice(i + 1).replace(/\./g, '');
}

// A plain server message: its own text for a 4xx (friendlyMessage may have
// replaced it), the app's network/server copy otherwise.
function errorText(err) {
  if (!err) return 'Please try again.';
  if (err.code === 'METER_DOWN') return METER_DOWN;
  if (err.status >= 400 && err.status < 500 && err.raw_message) return err.raw_message;
  return err.message || 'Please try again.';
}

/**
 * <RiderMeterSheet visible kind locationId onSaved(reading) onClose
 *                  allowKindChoice? lastReading? />
 * allowKindChoice lets the rider flip between Arriving and Going home (the
 * "Add km reading" link); from Clock In / Clock Out the kind is fixed.
 */
export default function RiderMeterSheet({
  visible, kind, locationId, onSaved, onClose, allowKindChoice = false, lastReading = null,
}) {
  const [pickedKind, setPickedKind] = useState(kind || 'arrive');
  const [photo, setPhoto] = useState(null);
  const [meter, setMeter] = useState('');
  const [saving, setSaving] = useState(false);
  const meterRef = useRef(null);
  const guardSubmit = useSubmitGuard();

  // Every opening starts clean, on the kind it was opened with.
  useEffect(() => {
    if (!visible) return;
    setPickedKind(kind || 'arrive');
    setPhoto(null);
    setMeter('');
    setSaving(false);
  }, [visible, kind]);

  const takePhoto = async () => {
    bumpActivity();
    try {
      const { status } = await ImagePicker.requestCameraPermissionsAsync();
      if (status !== 'granted') {
        showAlert('Camera did not open', CAMERA_FAILED);
        return;
      }
      const result = await ImagePicker.launchCameraAsync({
        mediaTypes: ['images'],
        quality: 0.6,
        allowsEditing: false,
      });
      if (!result.canceled && result.assets?.[0]) {
        setPhoto(result.assets[0]);
        // Straight to the number: one tap fewer for the rider.
        if (!meter) setTimeout(() => meterRef.current?.focus?.(), 300);
      }
    } catch (err) {
      console.warn('Meter camera error:', err);
      showAlert('Camera did not open', CAMERA_FAILED);
    }
  };

  const buildForm = async (confirmBig) => {
    const form = new FormData();
    const name = `meter_${pickedKind}_${Date.now()}.jpg`;
    if (Platform.OS === 'web') {
      const resp = await fetch(photo.uri);
      const blob = await resp.blob();
      form.append('photo', blob, name);
    } else {
      form.append('photo', { uri: photo.uri, type: photo.mimeType || 'image/jpeg', name });
    }
    form.append('kind', pickedKind);
    form.append('meter', meter);
    form.append('location_id', String(locationId));
    if (confirmBig) form.append('confirm_big', '1');
    return form;
  };

  const save = async (confirmBig = false) => {
    if (!photo) { showAlert('Photo needed', NO_PHOTO); return; }
    if (!meter || !Number.isFinite(Number(meter))) {
      showAlert('Meter number needed', 'Type the number on the bike meter, like 12340.');
      return;
    }
    if (!locationId) {
      showAlert('Pick your shop', 'Pick the shop you work at on the Attendance screen, then try again.');
      return;
    }
    setSaving(true);
    let res;
    try {
      res = await api.addMyKmReading(await buildForm(confirmBig));
    } catch (err) {
      setSaving(false);
      if (err && err.code === 'CONFIRM_BIG' && !confirmBig) {
        showConfirm('Check the meter number', err.raw_message || err.message,
          guardSubmit(() => save(true)),
          { confirmLabel: 'Yes, save it', cancelLabel: 'Change it' });
        return;
      }
      showAlert('Reading not saved', errorText(err));
      return;
    }
    // Awaited inside the guarded save, so the submit lock also covers the
    // clock in / clock out the screen runs next.
    try {
      await onSaved?.(res?.data?.reading || null, pickedKind);
    } finally {
      setSaving(false);
    }
  };

  const close = () => {
    if (saving) return;
    if (photo || meter) {
      showConfirm('Close without saving?', 'Your photo and number will not be saved.', onClose,
        { confirmLabel: 'Close', cancelLabel: 'Keep it', destructive: true });
      return;
    }
    onClose?.();
  };

  const canSave = !!photo && meter !== '' && !saving;
  const lastLine = lastReadingLine(lastReading);
  const workLine = pickedKind === 'leave' ? workKmText(lastReading, meter) : null;

  return (
    <Modal visible={!!visible} transparent animationType="fade" onRequestClose={close}>
      <KeyboardAvoidingView style={styles.overlay} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <View style={styles.sheet} onTouchStart={bumpActivity}>
          <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.body}>
            <View style={styles.headRow}>
              <Text style={styles.title} accessibilityRole="header">
                Bike meter: {KIND_WORDS[pickedKind]}
              </Text>
              <TouchableOpacity
                onPress={close}
                style={styles.closeBtn}
                accessibilityRole="button"
                accessibilityLabel="Close"
                disabled={saving}
              >
                <Ionicons name="close" size={26} color={Colors.textSecondary} />
              </TouchableOpacity>
            </View>

            {allowKindChoice && (
              <View style={styles.kindRow}>
                {['arrive', 'leave'].map((k) => {
                  const on = pickedKind === k;
                  return (
                    <TouchableOpacity
                      key={k}
                      style={[styles.kindChip, on && styles.kindChipOn]}
                      onPress={() => setPickedKind(k)}
                      disabled={saving}
                      accessibilityRole="button"
                      accessibilityState={{ selected: on }}
                    >
                      <Ionicons
                        name={on ? 'radio-button-on' : 'radio-button-off'}
                        size={20}
                        color={on ? Colors.textOnPrimary : Colors.textSecondary}
                      />
                      <Text style={[styles.kindText, on && styles.kindTextOn]}>{KIND_WORDS[k]}</Text>
                    </TouchableOpacity>
                  );
                })}
              </View>
            )}

            {lastLine && <Text style={styles.lastLine}>{lastLine}</Text>}

            <Text style={styles.label}>1. Photo of the meter</Text>
            {photo ? (
              <View>
                <Image source={{ uri: photo.uri }} style={styles.thumb} resizeMode="cover" accessibilityLabel="Meter photo" />
                <TouchableOpacity
                  style={styles.againBtn}
                  onPress={takePhoto}
                  disabled={saving}
                  accessibilityRole="button"
                >
                  <Ionicons name="camera-reverse-outline" size={22} color={Colors.primary} />
                  <Text style={styles.againText}>Take again</Text>
                </TouchableOpacity>
              </View>
            ) : (
              <TouchableOpacity style={styles.photoBtn} onPress={takePhoto} accessibilityRole="button">
                <Ionicons name="camera" size={30} color={Colors.textOnPrimary} />
                <Text style={styles.photoText}>Take photo</Text>
              </TouchableOpacity>
            )}

            <Text style={styles.label}>2. Number on the meter</Text>
            <TextInput
              ref={meterRef}
              style={styles.meterInput}
              value={meter}
              onChangeText={(t) => setMeter(cleanMeter(t))}
              keyboardType="number-pad"
              placeholder="Type the number"
              placeholderTextColor={Colors.textLight}
              maxLength={9}
              editable={!saving}
              accessibilityLabel="Number on the meter"
              returnKeyType="done"
            />
            {workLine && <Text style={styles.workLine}>{workLine}</Text>}

            <TouchableOpacity
              style={[styles.saveBtn, !canSave && styles.saveBtnOff]}
              onPress={guardSubmit(() => save(false))}
              disabled={!canSave}
              accessibilityRole="button"
              accessibilityState={{ disabled: !canSave, busy: saving }}
            >
              {saving
                ? <ActivityIndicator color={Colors.textOnPrimary} />
                : <Text style={styles.saveText}>Save</Text>}
            </TouchableOpacity>
            {!photo || meter === '' ? (
              <Text style={styles.hint}>
                {!photo ? 'Take the photo and type the number to save.' : 'Type the number to save.'}
              </Text>
            ) : null}
          </ScrollView>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1, backgroundColor: 'rgba(0,0,0,0.5)',
    justifyContent: 'center', alignItems: 'center', padding: Spacing.md,
  },
  sheet: {
    backgroundColor: Colors.surface, borderRadius: BorderRadius.lg,
    width: '100%', maxWidth: 420, maxHeight: '100%',
  },
  body: { padding: Spacing.lg },
  headRow: { flexDirection: 'row', alignItems: 'center', marginBottom: Spacing.md },
  title: { flex: 1, fontSize: FontSize.lg, fontWeight: '700', color: Colors.text },
  closeBtn: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center', marginRight: -Spacing.sm },

  kindRow: { flexDirection: 'row', gap: Spacing.sm, marginBottom: Spacing.md },
  kindChip: {
    flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: Spacing.xs,
    minHeight: 48, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border,
    backgroundColor: Colors.surfaceAlt, paddingHorizontal: Spacing.sm,
  },
  kindChipOn: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  kindText: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  kindTextOn: { color: Colors.textOnPrimary },

  lastLine: { fontSize: FontSize.md, color: Colors.textSecondary, marginBottom: Spacing.md },
  label: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text, marginBottom: Spacing.sm },

  photoBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: Spacing.sm,
    minHeight: 64, borderRadius: BorderRadius.md, backgroundColor: Colors.primary, marginBottom: Spacing.md,
  },
  photoText: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.textOnPrimary },
  thumb: { width: '100%', height: 160, borderRadius: BorderRadius.md, backgroundColor: Colors.surfaceAlt },
  againBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: Spacing.xs,
    minHeight: 48, marginTop: Spacing.xs, marginBottom: Spacing.md,
  },
  againText: { fontSize: FontSize.md, fontWeight: '700', color: Colors.primary },

  meterInput: {
    minHeight: 56, borderWidth: 1, borderColor: Colors.border, borderRadius: BorderRadius.md,
    paddingHorizontal: Spacing.md, fontSize: FontSize.xl, fontWeight: '700', color: Colors.text,
    fontVariant: ['tabular-nums'], marginBottom: Spacing.sm,
  },
  workLine: { fontSize: FontSize.md, color: Colors.textSecondary, marginBottom: Spacing.sm },

  saveBtn: {
    minHeight: 56, borderRadius: BorderRadius.md, backgroundColor: Colors.secondary,
    alignItems: 'center', justifyContent: 'center', marginTop: Spacing.sm,
  },
  saveBtnOff: { opacity: 0.45 },
  saveText: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.textOnPrimary },
  hint: { fontSize: FontSize.sm, color: Colors.textSecondary, textAlign: 'center', marginTop: Spacing.sm },
});
