import React from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { Colors, FontSize, Spacing, BorderRadius } from '../../constants/theme';

export const HUB_TABS = [
  { key: 'reminders', label: 'Reminders' },
  { key: 'customers', label: 'Customers' },
  { key: 'insights', label: 'Insights' },
  { key: 'add', label: 'Add slips' },
];

// The four tabs on the Customers screen (owner and manager only).
export default function HubTabs({ tab, onChange }) {
  return (
    <View style={styles.bar} accessibilityRole="tablist">
      {HUB_TABS.map((t) => {
        const on = tab === t.key;
        return (
          <TouchableOpacity
            key={t.key}
            style={[styles.tab, on && styles.tabOn]}
            onPress={() => onChange(t.key)}
            accessibilityRole="tab"
            accessibilityState={{ selected: on }}
            accessibilityLabel={t.label}
          >
            <Text style={[styles.text, on && styles.textOn]} numberOfLines={1}>{t.label}</Text>
          </TouchableOpacity>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: 'row', backgroundColor: Colors.surface, borderBottomWidth: 1, borderBottomColor: Colors.border,
    paddingHorizontal: Spacing.xs,
  },
  tab: { flex: 1, minHeight: 48, alignItems: 'center', justifyContent: 'center', borderBottomWidth: 3, borderBottomColor: 'transparent', paddingHorizontal: 2 },
  tabOn: { borderBottomColor: Colors.primary },
  text: { fontSize: FontSize.sm, color: Colors.textSecondary, fontWeight: '600' },
  textOn: { color: Colors.primary, fontWeight: '800' },
});
