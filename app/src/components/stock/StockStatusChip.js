/* "Low" / "Count needed" chip: colour plus words plus an icon */
import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Colors, FontSize, Spacing, BorderRadius } from '../../constants/theme';

export default function StockStatusChip({ status }) {
  if (!status) return null;
  const count = status.key === 'count';
  return (
    <View style={[styles.chip, { backgroundColor: count ? Colors.errorLight : Colors.warningLight }]}>
      <Ionicons name={count ? 'help-circle' : 'alert-circle'} size={16} color={count ? Colors.error : Colors.warning} />
      <Text style={styles.text}>{status.label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  chip: { flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start', gap: 4, marginTop: Spacing.xs, paddingHorizontal: Spacing.sm, paddingVertical: 2, borderRadius: BorderRadius.full },
  text: { fontSize: FontSize.sm, fontWeight: '700', color: Colors.text },
});
