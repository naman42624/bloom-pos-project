import React from 'react';
import { View, Text, StyleSheet, Modal, TouchableOpacity, ScrollView } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Colors, FontSize, Spacing, BorderRadius } from '../../constants/theme';
import { bumpActivity } from '../../hooks/useIdleLock';
import { LABEL_NAMES } from '../../utils/pasteOrder';

// Chip colours by kind of label, so a wrong label stands out. Always shown with its name.
export const LABEL_COLORS = {
  when: Colors.info, receiver: Colors.primary, phone: Colors.primary, address: Colors.primary, landmark: Colors.primary,
  card: Colors.accent2, from: Colors.accent2, item: Colors.secondaryDark, total: Colors.secondaryDark,
  advance: Colors.warning, cod: Colors.warning, pending: Colors.warning, pickup_pay: Colors.warning,
  customer: Colors.roleManager, vendor: Colors.roleOwner, vendor_ref: Colors.roleOwner, pickup: Colors.info,
  note: Colors.textSecondary, ignore: Colors.textLight,
};

export function LabelChip({ label, onPress, accessibilityLabel }) {
  const color = LABEL_COLORS[label] || Colors.textSecondary;
  return (
    <TouchableOpacity
      style={[styles.chip, { borderColor: color, backgroundColor: color + '18' }]}
      onPress={onPress}
      disabled={!onPress}
      accessibilityRole={onPress ? 'button' : 'text'}
      accessibilityLabel={accessibilityLabel || `${LABEL_NAMES[label] || label}. Tap to change`}
      hitSlop={{ top: 4, bottom: 4, left: 4, right: 4 }}
    >
      <Text style={[styles.chipText, { color: label === 'ignore' ? Colors.textSecondary : color }]}>{LABEL_NAMES[label] || label}</Text>
      {onPress ? <Ionicons name="chevron-down" size={14} color={color} /> : null}
    </TouchableOpacity>
  );
}

// A short list of labels to pick from. `choices` is the list of label keys allowed for this person.
export default function LabelPickerSheet({ visible, title, choices, current, onPick, onClose }) {
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View style={styles.overlay}>
        <View style={styles.sheet} onTouchStart={bumpActivity}>
          <View style={styles.header}>
            <Text style={styles.title} numberOfLines={3}>{title || 'What is this line?'}</Text>
            <TouchableOpacity onPress={onClose} style={styles.closeBtn} accessibilityRole="button" accessibilityLabel="Close">
              <Ionicons name="close" size={26} color={Colors.text} />
            </TouchableOpacity>
          </View>
          <ScrollView contentContainerStyle={styles.grid} keyboardShouldPersistTaps="handled">
            {choices.map((key) => {
              const selected = key === current;
              return (
                <TouchableOpacity
                  key={key}
                  style={[styles.option, selected && styles.optionSelected]}
                  onPress={() => onPick(key)}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                >
                  {selected ? <Ionicons name="checkmark" size={18} color={Colors.white} /> : null}
                  <Text style={[styles.optionText, selected && styles.optionTextSelected]}>{LABEL_NAMES[key] || key}</Text>
                </TouchableOpacity>
              );
            })}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  chip: {
    flexDirection: 'row', alignItems: 'center', gap: 4, borderWidth: 1, borderRadius: BorderRadius.lg,
    paddingHorizontal: Spacing.sm + 4, minHeight: 44, justifyContent: 'center',
  },
  chipText: { fontSize: FontSize.sm, fontWeight: '700' },
  overlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'flex-end', alignItems: 'center' },
  sheet: {
    backgroundColor: Colors.surface, borderTopLeftRadius: 20, borderTopRightRadius: 20, padding: Spacing.lg,
    paddingBottom: Spacing.xl, maxHeight: '85%', width: '100%', maxWidth: 800,
  },
  header: { flexDirection: 'row', alignItems: 'flex-start', marginBottom: Spacing.md, gap: Spacing.sm },
  title: { flex: 1, fontSize: FontSize.lg, fontWeight: '700', color: Colors.text },
  closeBtn: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.sm },
  option: {
    flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 48, paddingHorizontal: Spacing.md,
    borderRadius: BorderRadius.lg, borderWidth: 1, borderColor: Colors.border, backgroundColor: Colors.surface,
  },
  optionSelected: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  optionText: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  optionTextSelected: { color: Colors.white },
});
