// Add slips tab: Type a slip | Import Excel | Past imports.
import React, { useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import SlipForm from './SlipForm';
import ImportSlips from './ImportSlips';
import PastImports from './PastImports';
import { Colors, FontSize, Spacing, BorderRadius } from '../../constants/theme';

const PARTS = [['type', 'Type a slip'], ['import', 'Import Excel'], ['past', 'Past imports']];

export default function AddSlipsTab({ isOwner, onOpenReview, onChanged }) {
  const [part, setPart] = useState('type');
  const [stamp, setStamp] = useState(0);
  return (
    <View style={{ flex: 1 }}>
      <View style={styles.seg} accessibilityRole="tablist">
        {PARTS.map(([k, t]) => (
          <TouchableOpacity key={k} style={[styles.segBtn, part === k && styles.segOn]} onPress={() => setPart(k)} accessibilityRole="tab"
            accessibilityState={{ selected: part === k }} accessibilityLabel={t}>
            <Text style={[styles.segText, part === k && styles.segTextOn]} numberOfLines={1}>{t}</Text>
          </TouchableOpacity>
        ))}
      </View>
      {part === 'type' ? <SlipForm /> : null}
      {part === 'import' ? <ImportSlips onOpenReview={onOpenReview} onImported={() => { setStamp((s) => s + 1); if (onChanged) onChanged(); }} /> : null}
      {part === 'past' ? <PastImports isOwner={isOwner} refreshKey={stamp} /> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  seg: { flexDirection: 'row', margin: Spacing.md, marginBottom: Spacing.xs, backgroundColor: Colors.surfaceAlt, borderRadius: BorderRadius.md, padding: 3, borderWidth: 1, borderColor: Colors.border },
  segBtn: { flex: 1, minHeight: 44, alignItems: 'center', justifyContent: 'center', borderRadius: BorderRadius.md - 2, paddingHorizontal: 4 },
  segOn: { backgroundColor: Colors.primary },
  segText: { fontSize: FontSize.sm, fontWeight: '700', color: Colors.textSecondary },
  segTextOn: { color: Colors.white },
});
