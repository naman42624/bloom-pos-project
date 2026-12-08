import React, { useEffect, useRef, useState } from 'react';
import { View, Text, StyleSheet, Modal, TouchableOpacity, ScrollView, ActivityIndicator } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Colors, FontSize, Spacing, BorderRadius } from '../constants/theme';
import { bumpActivity } from '../hooks/useIdleLock';

// One tap on a big row does the job (★ Best on/off, Change type).
// Props: visible, onClose, title, options [{ key, label, icon }], onPick(key) -> Promise (throw to show the message).
export default function GalleryChoiceSheet({ visible, onClose, title, options, onPick }) {
  const [busyKey, setBusyKey] = useState(null);
  const [error, setError] = useState('');
  const lock = useRef(false);

  useEffect(() => { if (visible) { setError(''); setBusyKey(null); } }, [visible]);

  const close = () => { if (!busyKey) onClose(); };
  const pick = async (key) => {
    if (lock.current) return;
    lock.current = true;
    setBusyKey(key);
    setError('');
    try {
      await onPick(key);
    } catch (e) {
      setError((e && e.message) || "Couldn't save. Check the connection and tap again.");
    } finally {
      lock.current = false;
      setBusyKey(null);
    }
  };

  return (
    <Modal visible={!!visible} transparent animationType="slide" onRequestClose={close}>
      <View style={styles.back} onTouchStart={bumpActivity}>
        <TouchableOpacity style={{ flex: 1 }} activeOpacity={1} onPress={close} accessibilityLabel="Close" />
        <View style={styles.sheet}>
          <Text style={styles.title}>{title}</Text>
          <ScrollView style={{ maxHeight: 420 }}>
            {(options || []).map((o) => (
              <TouchableOpacity
                key={o.key}
                onPress={() => pick(o.key)}
                disabled={!!busyKey}
                accessibilityRole="button"
                style={[styles.row, busyKey && busyKey !== o.key && styles.disabled]}
              >
                {o.icon ? <Ionicons name={o.icon} size={22} color={Colors.primary} /> : null}
                <Text style={styles.rowText}>{o.label}</Text>
                {busyKey === o.key ? <ActivityIndicator color={Colors.primary} /> : null}
              </TouchableOpacity>
            ))}
          </ScrollView>
          {error ? <Text style={styles.error}>{error}</Text> : null}
          <TouchableOpacity onPress={close} accessibilityRole="button" style={styles.cancel}><Text style={styles.cancelText}>Cancel</Text></TouchableOpacity>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  back: { flex: 1, backgroundColor: 'rgba(0,0,0,0.4)', alignItems: 'center' },
  sheet: { width: '100%', maxWidth: 800, backgroundColor: Colors.surface, borderTopLeftRadius: BorderRadius.lg, borderTopRightRadius: BorderRadius.lg, padding: Spacing.md },
  title: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text, marginBottom: Spacing.sm },
  row: {
    flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, minHeight: 56, paddingHorizontal: Spacing.md, marginBottom: Spacing.sm,
    borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border, backgroundColor: Colors.surface,
  },
  rowText: { flex: 1, fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  error: { color: Colors.danger, fontSize: FontSize.md, marginTop: Spacing.sm },
  cancel: { minHeight: 48, alignItems: 'center', justifyContent: 'center' },
  cancelText: { fontSize: FontSize.md, fontWeight: '600', color: Colors.primary },
  disabled: { opacity: 0.5 },
});
