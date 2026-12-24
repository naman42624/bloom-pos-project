// Owner: who viewed a design, or everything one person viewed (spec
// 2026-12-23 §4.7 view log). Opened from a design's "Who viewed" button;
// tapping a person shows their list, tapping a design opens it.
import React, { useCallback, useEffect, useState } from 'react';
import { View, Text, StyleSheet, FlatList, TouchableOpacity, ActivityIndicator, RefreshControl } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import api from '../services/api';
import { formatDateTime } from '../utils/datetime';
import { viewActionLabel } from '../utils/gallery';
import { Colors, FontSize, Spacing, BorderRadius } from '../constants/theme';

const ROLE_NAMES = {
  owner: 'Owner', manager: 'Manager', counter_staff: 'Counter staff', employee: 'Employee', florist_staff: 'Florist',
};
const ACTION_ICONS = {
  open: 'eye-outline', share: 'share-outline', show_customer: 'tv-outline', original: 'download-outline', screenshot: 'camera-outline',
};

export default function GalleryViewsScreen({ navigation, route }) {
  const { designId, code, userId, name } = route.params || {};
  const byDesign = !!designId;
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    navigation.setOptions({ title: byDesign ? `Who viewed ${code || ''}`.trim() : `${name || 'Person'} viewed` });
  }, [navigation, byDesign, code, name]);

  const load = useCallback(async () => {
    setError('');
    try {
      const res = await api.galleryViews(byDesign ? { designId } : { userId });
      setRows(res.data || []);
    } catch (e) {
      setError((e && e.message) || "Couldn't load the list. Check the internet and pull down to try again.");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [byDesign, designId, userId]);

  useEffect(() => { load(); }, [load]);

  const renderItem = ({ item }) => {
    const who = item.user_name || 'Someone removed';
    const role = ROLE_NAMES[item.user_role] || '';
    const onPress = byDesign
      ? (item.user_id ? () => navigation.push('GalleryViews', { userId: item.user_id, name: who }) : null)
      : () => navigation.navigate('GalleryDesign', { id: item.design_id, code: item.design_code });
    return (
      <TouchableOpacity
        style={styles.row}
        onPress={onPress || undefined}
        disabled={!onPress}
        accessibilityRole="button"
        accessibilityLabel={`${byDesign ? who : item.design_code}, ${viewActionLabel(item.action)}, ${formatDateTime(item.created_at)}`}
      >
        <View style={[styles.icon, item.action === 'screenshot' && styles.iconWarn]}>
          <Ionicons name={ACTION_ICONS[item.action] || 'ellipse-outline'} size={20} color={item.action === 'screenshot' ? Colors.warning : Colors.primary} />
        </View>
        <View style={{ flex: 1 }}>
          <Text style={styles.title}>{byDesign ? who : (item.design_code || 'Design removed')}</Text>
          <Text style={styles.sub}>
            {viewActionLabel(item.action)}{byDesign && role ? ` · ${role}` : ''}
          </Text>
          <Text style={styles.time}>{formatDateTime(item.created_at)}</Text>
        </View>
        {onPress ? <Ionicons name="chevron-forward" size={20} color={Colors.textSecondary} /> : null}
      </TouchableOpacity>
    );
  };

  if (loading) return <View style={styles.center}><ActivityIndicator size="large" color={Colors.primary} /></View>;

  return (
    <View style={styles.page}>
      <FlatList
        style={styles.column}
        data={rows}
        keyExtractor={(r) => String(r.id)}
        renderItem={renderItem}
        contentContainerStyle={{ padding: Spacing.md, paddingBottom: Spacing.xl }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); load(); }} colors={[Colors.primary]} />}
        ListHeaderComponent={(
          <Text style={styles.hint}>
            {byDesign
              ? 'Newest first. Tap a name to see everything that person looked at.'
              : 'Newest first. Tap a design to open it.'}
          </Text>
        )}
        ListEmptyComponent={(
          <Text style={error ? styles.error : styles.empty}>{error || (byDesign ? 'Nobody has opened this design yet.' : 'Nothing viewed yet.')}</Text>
        )}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: Colors.background, alignItems: 'center' },
  column: { flex: 1, width: '100%', maxWidth: 800 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: Colors.background },
  hint: { fontSize: FontSize.sm, color: Colors.textSecondary, marginBottom: Spacing.sm },
  row: {
    flexDirection: 'row', alignItems: 'center', gap: Spacing.md, minHeight: 64, padding: Spacing.md, marginBottom: Spacing.sm,
    backgroundColor: Colors.surface, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border,
  },
  icon: { width: 40, height: 40, borderRadius: 20, backgroundColor: Colors.primaryGlow, alignItems: 'center', justifyContent: 'center' },
  iconWarn: { backgroundColor: Colors.warningLight },
  title: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text },
  sub: { fontSize: FontSize.md, color: Colors.textSecondary, marginTop: 2 },
  time: { fontSize: FontSize.sm, color: Colors.textSecondary, marginTop: 2 },
  empty: { fontSize: FontSize.md, color: Colors.textSecondary, textAlign: 'center', marginTop: Spacing.xl },
  error: { fontSize: FontSize.md, color: Colors.danger, textAlign: 'center', marginTop: Spacing.xl },
});
