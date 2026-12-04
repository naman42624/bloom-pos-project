import React from 'react';
import { Modal, View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { Colors, FontSize, Spacing, BorderRadius } from '../constants/theme';

// Plain-words notice shown before the phone's own location question.
const COPY = {
  clockIn: {
    title: 'Clock in automatically?',
    body: 'When you open Flower point at the shop, it uses your location to clock you in. It does not track you when the app is closed.',
    yes: 'Continue',
  },
  rider: {
    title: 'Share your location while delivering?',
    body: 'While sharing is on, the shop can see where you are on the delivery map. A notification stays on your phone until you tap Stop.',
    yes: 'Start sharing',
  },
};

export default function LocationNoticeSheet({ visible, kind = 'clockIn', onContinue, onNotNow }) {
  const copy = COPY[kind] || COPY.clockIn;
  return (
    <Modal visible={!!visible} transparent animationType="slide" onRequestClose={onNotNow}>
      <View style={styles.backdrop}>
        <View style={styles.sheet}>
          <Text style={styles.title}>{copy.title}</Text>
          <Text style={styles.body}>{copy.body}</Text>
          <TouchableOpacity style={styles.primary} onPress={onContinue} accessibilityRole="button">
            <Text style={styles.primaryText}>{copy.yes}</Text>
          </TouchableOpacity>
          <TouchableOpacity style={styles.secondary} onPress={onNotNow} accessibilityRole="button">
            <Text style={styles.secondaryText}>Not now</Text>
          </TouchableOpacity>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.4)' },
  sheet: {
    backgroundColor: Colors.surface, padding: Spacing.lg, paddingBottom: Spacing.xl,
    borderTopLeftRadius: BorderRadius.lg, borderTopRightRadius: BorderRadius.lg,
  },
  title: { fontSize: FontSize.xl, fontWeight: '700', color: Colors.text, marginBottom: Spacing.sm },
  body: { fontSize: FontSize.md, color: Colors.text, lineHeight: 22, marginBottom: Spacing.lg },
  primary: {
    minHeight: 52, alignSelf: 'stretch', alignItems: 'center', justifyContent: 'center',
    backgroundColor: Colors.primary, borderRadius: BorderRadius.md,
  },
  primaryText: { color: '#fff', fontSize: FontSize.lg, fontWeight: '700' },
  secondary: { minHeight: 48, alignItems: 'center', justifyContent: 'center', marginTop: Spacing.sm },
  secondaryText: { color: Colors.text, fontSize: FontSize.md, fontWeight: '600' },
});
