// A gallery video with no watermarked copy yet (spec 2026-12-23 §9 item 2):
// the poster picture with "Video not available". The clean video is never
// shown in its place.
import React from 'react';
import { View, Text, Image, StyleSheet } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { VIDEO_NOT_AVAILABLE } from '../utils/gallery';
import { Colors, FontSize, Spacing, BorderRadius } from '../constants/theme';

export default function VideoUnavailable({ poster, style, onPosterError, small }) {
  return (
    <View style={[styles.box, style]} accessibilityLabel={VIDEO_NOT_AVAILABLE}>
      {poster ? <Image source={{ uri: poster }} style={StyleSheet.absoluteFill} resizeMode="contain" onError={onPosterError} /> : null}
      <View style={[styles.badge, small && styles.badgeSmall]}>
        <Ionicons name="videocam-off-outline" size={small ? 16 : 22} color={Colors.white} />
        {small ? null : <Text style={styles.text}>{VIDEO_NOT_AVAILABLE}</Text>}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  box: { backgroundColor: Colors.black, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
  badge: {
    flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, paddingHorizontal: Spacing.md, paddingVertical: Spacing.sm,
    borderRadius: BorderRadius.full, backgroundColor: 'rgba(0,0,0,0.65)',
  },
  badgeSmall: { paddingHorizontal: Spacing.sm, paddingVertical: Spacing.xs },
  text: { fontSize: FontSize.md, fontWeight: '700', color: Colors.white },
});
