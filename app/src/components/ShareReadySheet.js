import React from 'react';
import { View, Text, StyleSheet, Modal, TouchableOpacity } from 'react-native';
import { Colors, FontSize, Spacing, BorderRadius } from '../constants/theme';
import { sendPrepared, downloadFile, SHARE_FALLBACK_COPY } from '../utils/galleryShare';
import { showAlert } from '../utils/alert';

// Web second tap: the photos are already fetched, so Send can open the share sheet straight from this tap.
export default function ShareReadySheet({ ready, onClose, onSent }) {
  if (!ready) return null;
  const n = ready.files.length;
  const send = () => {
    sendPrepared(ready.files, ready.items, { nav: typeof navigator !== 'undefined' ? navigator : undefined, download: downloadFile })
      .then((r) => {
        if (r.cancelled) return;
        if (r.fellBack) showAlert('Photos saved', SHARE_FALLBACK_COPY);
        else if (r.downloaded > 0) showAlert('Photos saved', `${r.downloaded} ${r.downloaded === 1 ? 'photo was' : 'photos were'} saved to this device. Attach ${r.downloaded === 1 ? 'it' : 'them'} in WhatsApp.`);
        if (onSent) onSent();
        onClose();
      })
      .catch(() => { showAlert("Couldn't share", 'Check the connection and try again.'); });
  };
  return (
    <Modal visible transparent animationType="slide" onRequestClose={onClose}>
      <View style={styles.back}>
        <View style={styles.sheet}>
          <Text style={styles.title}>{n} {n === 1 ? 'photo' : 'photos'} ready</Text>
          <TouchableOpacity onPress={send} accessibilityRole="button" style={styles.primary}><Text style={styles.primaryText}>Send</Text></TouchableOpacity>
          <TouchableOpacity onPress={onClose} accessibilityRole="button" style={styles.cancel}><Text style={styles.cancelText}>Cancel</Text></TouchableOpacity>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  back: { flex: 1, backgroundColor: 'rgba(0,0,0,0.4)', justifyContent: 'flex-end', alignItems: 'center' },
  sheet: { width: '100%', maxWidth: 800, backgroundColor: Colors.surface, borderTopLeftRadius: BorderRadius.lg, borderTopRightRadius: BorderRadius.lg, padding: Spacing.md },
  title: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text },
  primary: { marginTop: Spacing.lg, minHeight: 56, borderRadius: BorderRadius.md, backgroundColor: Colors.primary, alignItems: 'center', justifyContent: 'center' },
  primaryText: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.white },
  cancel: { minHeight: 48, alignItems: 'center', justifyContent: 'center', marginTop: Spacing.sm },
  cancelText: { fontSize: FontSize.md, fontWeight: '600', color: Colors.textSecondary },
});
