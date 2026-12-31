/* What came in and went out for one kind (stock by variant), newest first.
 * The price paid shows only when the server sends it (owner). */
import React, { useCallback, useEffect, useState } from 'react';
import { View, Text, StyleSheet, FlatList, RefreshControl, ActivityIndicator } from 'react-native';
import { useAuth } from '../context/AuthContext';
import api from '../services/api';
import { Ionicons } from '@expo/vector-icons';
import Button from '../components/Button';
import { historyLine, fmtQty, fmtWhen } from '../utils/stockRules';
import { Colors, FontSize, Spacing } from '../constants/theme';

export default function StockVariantHistoryScreen({ navigation, route }) {
  const { activeLocation } = useAuth();
  const { variantId, title } = route?.params || {};
  const locationId = route?.params?.locationId || activeLocation?.id;
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => { if (title) navigation.setOptions({ title }); }, [navigation, title]);
  // Labels live on the Inventory stack (not the florist's)
  const canPrint = !!variantId && (navigation.getState?.().routeNames || []).includes('QRLabel');

  const load = useCallback(async () => {
    setError('');
    try {
      const res = await api.getStockVariantHistory(variantId, locationId);
      setRows(res?.data || []);
    } catch {
      setError("Couldn't load the history. Check the internet and tap Try again.");
    } finally { setLoading(false); setRefreshing(false); }
  }, [variantId, locationId]);
  useEffect(() => { load(); }, [load]);

  if (loading) return <ActivityIndicator style={{ marginTop: Spacing.xl }} color={Colors.primary} />;
  if (error) {
    return (
      <View style={styles.empty}>
        <Text style={styles.emptyText}>{error}</Text>
        <Button title="Try again" onPress={() => { setLoading(true); load(); }} style={{ marginTop: Spacing.md }} />
      </View>
    );
  }

  return (
    <FlatList
      style={styles.container}
      data={rows}
      keyExtractor={(t) => String(t.id)}
      contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); load(); }} colors={[Colors.primary]} />}
      ListHeaderComponent={canPrint ? (
        <Button
          title="Print label"
          variant="outline"
          icon={<Ionicons name="qr-code-outline" size={20} color={Colors.primary} style={{ marginRight: Spacing.xs }} />}
          onPress={() => navigation.navigate('QRLabel', { variantId })}
          style={{ alignSelf: 'flex-start', marginBottom: Spacing.md }}
        />
      ) : null}
      ListEmptyComponent={<View style={styles.empty}><Text style={styles.emptyText}>Nothing recorded for this yet.</Text></View>}
      renderItem={({ item: t }) => {
        const line = historyLine(t);
        const isOut = line.change.startsWith('−');
        return (
          <View style={styles.row}>
            <View style={{ flex: 1 }}>
              <Text style={styles.what}>{line.what}</Text>
              <Text style={styles.meta}>
                {fmtWhen(t.created_at)}{t.by_name ? ` · ${t.by_name}` : ''}{t.price_paid != null ? ` · paid ₹${Number(t.price_paid).toFixed(2)} each` : ''}
              </Text>
              {t.qty_after != null && t.type !== 'counted' ? <Text style={styles.meta}>{fmtQty(t.qty_after)} after this</Text> : null}
            </View>
            <Text style={[styles.change, isOut && { color: Colors.error }]}>{line.change}</Text>
          </View>
        );
      }}
    />
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background },
  content: { padding: Spacing.md, paddingBottom: Spacing.xxl, maxWidth: 800, width: '100%', alignSelf: 'center' },
  row: { flexDirection: 'row', alignItems: 'center', gap: Spacing.md, minHeight: 64, paddingVertical: Spacing.sm, borderBottomWidth: 1, borderBottomColor: Colors.border },
  what: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text },
  meta: { fontSize: FontSize.md, color: Colors.textSecondary, marginTop: 2 },
  change: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text, fontVariant: ['tabular-nums'] },
  empty: { padding: Spacing.lg, alignItems: 'center' },
  emptyText: { fontSize: FontSize.md, color: Colors.textSecondary, textAlign: 'center' },
});
