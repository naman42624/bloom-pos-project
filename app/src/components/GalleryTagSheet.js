import React, { useEffect, useRef, useState } from 'react';
import { View, Text, StyleSheet, Modal, TouchableOpacity, TextInput, ScrollView, ActivityIndicator } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import api from '../services/api';
import { Colors, FontSize, Spacing, BorderRadius } from '../constants/theme';
import { TAG_GROUP_LABELS, TAG_GROUP_ORDER, toggleSelection } from '../utils/gallery';
import { bumpActivity } from '../hooks/useIdleLock';

function Chip({ label, active, onPress }) {
  return (
    <TouchableOpacity
      onPress={onPress}
      accessibilityRole="button"
      accessibilityState={{ selected: !!active }}
      style={[styles.chip, active && styles.chipOn]}
    >
      {active ? <Ionicons name="checkmark" size={16} color={Colors.white} style={{ marginRight: 4 }} /> : null}
      <Text style={[styles.chipText, active && styles.chipTextOn]}>{label}</Text>
    </TouchableOpacity>
  );
}

// Pick tags, then one button applies them. Used by the grid (add tags, remove
// tags) and by a design's "+ Add tag".
// Props: visible, onClose, title, tags (every tag), applyLabel, allowNew,
// onApply(ids) -> Promise (throw to show the message), onTagCreated(tag).
export default function GalleryTagSheet({
  visible, onClose, title, tags, applyLabel = 'Apply', allowNew = true, onApply, onTagCreated,
}) {
  const [picked, setPicked] = useState(new Set());
  const [newGroup, setNewGroup] = useState(null);
  const [newName, setNewName] = useState('');
  const [error, setError] = useState('');
  const [applying, setApplying] = useState(false);
  const lock = useRef(false);

  useEffect(() => {
    if (!visible) return;
    setPicked(new Set()); setNewGroup(null); setNewName(''); setError('');
  }, [visible]);

  const close = () => { if (!applying) onClose(); };

  const addNew = async () => {
    const name = newName.trim();
    if (!name || !newGroup || lock.current) return;
    lock.current = true;
    setError('');
    try {
      const res = await api.galleryCreateTag({ tag_group: newGroup, name });
      const tag = res.data;
      if (tag) {
        if (onTagCreated) onTagCreated(tag);
        setPicked((prev) => new Set(prev).add(tag.id));
      }
      setNewGroup(null);
      setNewName('');
    } catch (e) {
      setError((e && e.message) || "Couldn't add that tag. Please try again.");
    } finally {
      lock.current = false;
    }
  };

  const apply = async () => {
    if (picked.size === 0 || lock.current) return;
    lock.current = true;
    setApplying(true);
    setError('');
    try {
      await onApply([...picked]);
    } catch (e) {
      setError((e && e.message) || `Couldn't save. Check the connection and tap ${applyLabel} again.`);
    } finally {
      lock.current = false;
      setApplying(false);
    }
  };

  const off = picked.size === 0 || applying;
  return (
    <Modal visible={!!visible} transparent animationType="slide" onRequestClose={close}>
      <View style={styles.back} onTouchStart={bumpActivity}>
        <TouchableOpacity style={{ flex: 1 }} activeOpacity={1} onPress={close} accessibilityLabel="Close" />
        <View style={styles.sheet}>
          <Text style={styles.title}>{title}</Text>
          <ScrollView style={{ maxHeight: 420 }} keyboardShouldPersistTaps="handled">
            {TAG_GROUP_ORDER.map((g) => {
              const list = (tags || []).filter((t) => t.tag_group === g);
              if (!allowNew && list.length === 0) return null;
              return (
                <View key={g} style={styles.group}>
                  <Text style={styles.groupLabel}>{TAG_GROUP_LABELS[g]}</Text>
                  <View style={styles.chips}>
                    {list.map((t) => <Chip key={t.id} label={t.name} active={picked.has(t.id)} onPress={() => setPicked(toggleSelection(picked, t.id))} />)}
                    {allowNew && newGroup !== g ? <Chip label="+ New tag" onPress={() => { setNewGroup(g); setNewName(''); setError(''); }} /> : null}
                  </View>
                  {allowNew && newGroup === g ? (
                    <View style={styles.newRow}>
                      <TextInput
                        value={newName}
                        onChangeText={setNewName}
                        placeholder={`New ${TAG_GROUP_LABELS[g].toLowerCase()} tag`}
                        placeholderTextColor={Colors.textSecondary}
                        style={styles.newInput}
                        autoFocus
                        maxLength={40}
                        onSubmitEditing={addNew}
                        accessibilityLabel="New tag name"
                      />
                      <TouchableOpacity onPress={addNew} disabled={!newName.trim()} accessibilityRole="button" style={[styles.newAdd, !newName.trim() && styles.disabled]}>
                        <Text style={styles.newAddText}>Add</Text>
                      </TouchableOpacity>
                    </View>
                  ) : null}
                </View>
              );
            })}
            {!allowNew && !(tags || []).length ? <Text style={styles.empty}>No tags yet.</Text> : null}
          </ScrollView>
          {error ? <Text style={styles.error}>{error}</Text> : null}
          <TouchableOpacity onPress={apply} disabled={off} accessibilityRole="button" accessibilityState={{ disabled: off }} style={[styles.apply, off && styles.disabled]}>
            {applying ? <ActivityIndicator color={Colors.white} /> : <Text style={styles.applyText}>{applyLabel}</Text>}
          </TouchableOpacity>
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
  group: { marginBottom: Spacing.sm },
  groupLabel: { fontSize: FontSize.sm, fontWeight: '600', color: Colors.textSecondary, marginBottom: Spacing.xs },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.sm },
  chip: {
    flexDirection: 'row', alignItems: 'center', minHeight: 44, paddingHorizontal: Spacing.md,
    borderRadius: BorderRadius.full, backgroundColor: Colors.surface, borderWidth: 1, borderColor: Colors.border,
  },
  chipOn: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  chipText: { fontSize: FontSize.md, color: Colors.text, fontWeight: '500' },
  chipTextOn: { color: Colors.white },
  newRow: { flexDirection: 'row', gap: Spacing.sm, marginTop: Spacing.sm },
  newInput: { flex: 1, minHeight: 48, borderWidth: 1, borderColor: Colors.border, borderRadius: BorderRadius.md, paddingHorizontal: Spacing.md, fontSize: FontSize.md, color: Colors.text },
  newAdd: { minHeight: 48, minWidth: 72, borderRadius: BorderRadius.md, backgroundColor: Colors.primaryGlow, alignItems: 'center', justifyContent: 'center' },
  newAddText: { fontSize: FontSize.md, fontWeight: '600', color: Colors.primary },
  empty: { fontSize: FontSize.md, color: Colors.textSecondary },
  error: { color: Colors.danger, fontSize: FontSize.md, marginTop: Spacing.sm },
  apply: { minHeight: 52, borderRadius: BorderRadius.md, backgroundColor: Colors.primary, alignItems: 'center', justifyContent: 'center', marginTop: Spacing.sm },
  applyText: { color: Colors.white, fontSize: FontSize.md, fontWeight: '700' },
  cancel: { minHeight: 48, alignItems: 'center', justifyContent: 'center' },
  cancelText: { fontSize: FontSize.md, fontWeight: '600', color: Colors.primary },
  disabled: { opacity: 0.5 },
});
