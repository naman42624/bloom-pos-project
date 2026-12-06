/**
 * SavedAsNote: small muted line under the customer name when the number is already saved under a different name.
 * Renders nothing when the names match or no saved customer was picked.
 */
import React from 'react';
import { Text, StyleSheet } from 'react-native';
import { savedAsText } from '../utils/customerNames';
import { Colors, FontSize } from '../constants/theme';

export default function SavedAsNote({ savedName, typedName }) {
  const text = savedAsText(savedName, typedName);
  if (!text) return null;
  return <Text style={styles.note} accessibilityLabel={text}>{text}</Text>;
}

const styles = StyleSheet.create({
  note: { fontSize: FontSize.xs, color: Colors.textLight, marginBottom: 8 },
});
