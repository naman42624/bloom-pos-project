/**
 * OccasionPicker: optional "what is this order for?" chips. No default, nothing remembered, skipping costs no taps.
 * value: { occasion, occasion_label, occasion_yearly }. Tapping the chosen chip again clears it.
 */
import React, { useState } from 'react';
import { View, Text, TextInput, TouchableOpacity, Modal, ScrollView, Switch, StyleSheet } from 'react-native';
import { OCCASIONS, chipText, OCCASION_LABEL_MAX } from '../utils/occasions';
import { Colors, FontSize, Spacing, BorderRadius, TouchTarget } from '../constants/theme';

const EMPTY = { occasion: null, occasion_label: '', occasion_yearly: false };

export default function OccasionPicker({ value, onChange, fullList }) {
  const v = value || EMPTY;
  const [moreOpen, setMoreOpen] = useState(false);
  // fullList (Add slips): every occasion is a chip, no More button.
  const chips = fullList ? OCCASIONS : OCCASIONS.filter((o) => o.chip);
  const picked = OCCASIONS.find((o) => o.key === v.occasion) || null;
  const onChip = picked && picked.chip;

  const choose = (key) => {
    if (v.occasion === key) onChange(EMPTY);
    else onChange({ occasion: key, occasion_label: '', occasion_yearly: false });
  };
  const chooseFromMore = (key) => { choose(key); setMoreOpen(false); };

  return (
    <View>
      <View style={styles.row}>
        {chips.map((o) => {
          const on = v.occasion === o.key;
          return (
            <TouchableOpacity
              key={o.key}
              style={[styles.chip, on && styles.chipOn]}
              onPress={() => choose(o.key)}
              accessibilityRole="button"
              accessibilityState={{ selected: on }}
              accessibilityLabel={`${o.label}${on ? ', selected. Tap to clear.' : ''}`}
            >
              <Text style={[styles.chipText, on && styles.chipTextOn]}>{chipText(o)}</Text>
            </TouchableOpacity>
          );
        })}
        {!fullList && (<TouchableOpacity
          style={[styles.chip, picked && !onChip && styles.chipOn]}
          onPress={() => setMoreOpen(true)}
          accessibilityRole="button"
          accessibilityLabel="More occasions"
        >
          <Text style={[styles.chipText, picked && !onChip && styles.chipTextOn]}>
            {picked && !onChip ? (picked.key === 'other' && v.occasion_label ? v.occasion_label : picked.label) : 'More…'}
          </Text>
        </TouchableOpacity>)}
      </View>

      {v.occasion === 'other' && (
        <View style={styles.otherBox}>
          <TextInput
            style={styles.input}
            placeholder="What is it for? (for example, Retirement)"
            placeholderTextColor={Colors.textLight}
            value={v.occasion_label}
            maxLength={OCCASION_LABEL_MAX}
            onChangeText={(t) => onChange({ ...v, occasion_label: t })}
          />
          <View style={styles.switchRow}>
            <Text style={styles.switchText}>Every year</Text>
            <Switch
              value={!!v.occasion_yearly}
              onValueChange={(on) => onChange({ ...v, occasion_yearly: on })}
              accessibilityLabel="Every year"
              trackColor={{ true: Colors.primary + '80' }}
              thumbColor={v.occasion_yearly ? Colors.primary : Colors.textLight}
            />
          </View>
        </View>
      )}

      <Modal visible={moreOpen} transparent animationType="fade" onRequestClose={() => setMoreOpen(false)}>
        <View style={styles.backdrop}>
          <View style={styles.sheet}>
            <Text style={styles.sheetTitle}>What is the order for?</Text>
            <ScrollView>
              {OCCASIONS.map((o) => (
                <TouchableOpacity
                  key={o.key}
                  style={[styles.option, v.occasion === o.key && styles.optionOn]}
                  onPress={() => chooseFromMore(o.key)}
                  accessibilityRole="button"
                  accessibilityState={{ selected: v.occasion === o.key }}
                >
                  <Text style={[styles.optionText, v.occasion === o.key && styles.chipTextOn]}>{o.label}</Text>
                </TouchableOpacity>
              ))}
            </ScrollView>
            <TouchableOpacity style={styles.close} onPress={() => setMoreOpen(false)} accessibilityRole="button">
              <Text style={styles.closeText}>Close</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', flexWrap: 'wrap', marginBottom: Spacing.sm },
  chip: { minHeight: TouchTarget.minHeight, paddingHorizontal: Spacing.md, alignItems: 'center', justifyContent: 'center', borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border, backgroundColor: Colors.white, marginRight: Spacing.sm, marginBottom: Spacing.sm },
  chipOn: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  chipText: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  chipTextOn: { color: Colors.white },
  otherBox: { marginBottom: Spacing.sm },
  input: { minHeight: TouchTarget.minHeight, borderWidth: 1, borderColor: Colors.border, borderRadius: BorderRadius.md, paddingHorizontal: Spacing.md, fontSize: FontSize.md, color: Colors.text, backgroundColor: Colors.white, marginBottom: Spacing.sm },
  switchRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: TouchTarget.minHeight },
  switchText: { fontSize: FontSize.md, color: Colors.text, fontWeight: '600' },
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.4)', justifyContent: 'center', padding: Spacing.lg },
  sheet: { backgroundColor: Colors.white, borderRadius: BorderRadius.lg, padding: Spacing.md, maxHeight: '80%', width: '100%', maxWidth: 480, alignSelf: 'center' },
  sheetTitle: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text, marginBottom: Spacing.sm },
  option: { minHeight: TouchTarget.minHeight, justifyContent: 'center', paddingHorizontal: Spacing.md, borderRadius: BorderRadius.md, marginBottom: 4 },
  optionOn: { backgroundColor: Colors.primary },
  optionText: { fontSize: FontSize.md, color: Colors.text, fontWeight: '600' },
  close: { minHeight: TouchTarget.minHeight, alignItems: 'center', justifyContent: 'center', marginTop: Spacing.sm },
  closeText: { fontSize: FontSize.md, color: Colors.primary, fontWeight: '700' },
});
