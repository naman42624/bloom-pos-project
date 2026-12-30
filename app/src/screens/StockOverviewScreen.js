/* Stock (the Inventory tab's home; stock by variant, 2026-12-30).
 * Everything in the shop by item and kind, with counts at this shop.
 * Top: the three daily actions (Stock arrived, Count, Threw away) and New
 * item. The older inventory tools stay one level down under "More tools".
 * Florists see counts (no prices) and only "Threw away". */
import React, { useState, useCallback, useEffect, useMemo } from 'react';
import { View, Text, StyleSheet, FlatList, TouchableOpacity, RefreshControl, ScrollView, TextInput, ActivityIndicator } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect } from '@react-navigation/native';
import { useAuth } from '../context/AuthContext';
import api from '../services/api';
import { Colors, FontSize, Spacing, BorderRadius, Shadows } from '../constants/theme';
import { fmtQty, stockStatus, variantName } from '../utils/stockRules';
import StockStatusChip from '../components/stock/StockStatusChip';

const QUICK_LINKS = [
  { label: 'Categories', icon: 'folder-open', screen: 'Categories', color: '#9C27B0' },
  { label: 'Materials', icon: 'cube', screen: 'Materials', color: Colors.primary },
  { label: 'Products', icon: 'gift', screen: 'Products', color: '#4CAF50' },
  { label: 'Print labels', icon: 'qr-code-outline', screen: 'QRLabel', color: '#00897B' },
  { label: 'Quick tag', icon: 'pricetag', screen: 'QuickTag', color: '#D81B60' },
  { label: 'Metrics', icon: 'analytics', screen: 'InventoryMetrics', color: '#E91E63' },
  { label: 'Product Stock', icon: 'layers', screen: 'ProductStock', color: '#3F51B5' },
  { label: 'Suppliers', icon: 'people', screen: 'Suppliers', color: '#FF9800' },
  { label: 'Orders', icon: 'cart', screen: 'PurchaseOrders', color: '#2196F3' },
  { label: 'Scan QR', icon: 'qr-code', screen: 'QRScanner', color: '#00BCD4' },
  { label: 'Adjust', icon: 'build', screen: 'StockAdjust', color: '#F44336' },
  { label: 'Transfers', icon: 'swap-horizontal', screen: 'StockTransfers', color: '#009688' },
];

export default function StockOverviewScreen({ navigation }) {
  const { user, activeLocation } = useAuth();
  const role = user?.role;
  const isFlorist = role === 'florist_staff';
  const isEmployee = role === 'employee' || role === 'counter_staff';

  const [locations, setLocations] = useState([]);
  const [locationId, setLocationId] = useState(activeLocation?.id || null);
  const [items, setItems] = useState([]);
  const [search, setSearch] = useState('');
  const [lowOnly, setLowOnly] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [moreOpen, setMoreOpen] = useState(false);

  // Shops to pick from (only shown when there is more than one)
  useEffect(() => {
    api.getLocations().then((res) => {
      const list = (res?.data?.locations || res?.data || []).filter((l) => l.is_active !== 0 && (l.type || 'shop') === 'shop');
      setLocations(list);
      setLocationId((cur) => cur || (list[0] && list[0].id) || null);
    }).catch(() => {});
  }, []);

  const fetchData = useCallback(async () => {
    if (!locationId) { setLoading(false); setRefreshing(false); return; }
    setError('');
    try {
      const res = await api.getStockItems({ location_id: locationId, ...(lowOnly ? { low: '1' } : {}) });
      setItems(res?.data || []);
    } catch (err) {
      setError("Couldn't load the stock. Check the internet and pull down to try again.");
    } finally { setLoading(false); setRefreshing(false); }
  }, [locationId, lowOnly]);

  useFocusEffect(useCallback(() => { fetchData(); }, [fetchData]));

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return items;
    return items
      .map((i) => (i.name.toLowerCase().includes(q) ? i : { ...i, variants: i.variants.filter((v) => v.label.toLowerCase().includes(q)) }))
      .filter((i) => i.variants.length);
  }, [items, search]);

  const go = (screen, params = {}) => navigation.navigate(screen, { locationId, ...params });

  const renderItem = ({ item }) => {
    const kinds = item.variants.filter((v) => !v.is_default || Number(v.qty) !== 0 || item.variants.length === 1);
    const total = item.variants.reduce((s, v) => s + (Number(v.qty) || 0), 0);
    return (
      <View style={styles.card}>
        <TouchableOpacity
          style={styles.cardHead}
          onPress={isFlorist ? undefined : () => go('StockItemForm', { materialId: item.material_id })}
          disabled={isFlorist}
          accessibilityRole="button"
          accessibilityLabel={`${item.name}, ${fmtQty(total)} in all${isFlorist ? '' : '. Tap to change its kinds'}`}
        >
          <View style={{ flex: 1 }}>
            <Text style={styles.itemName}>{item.name}</Text>
            <Text style={styles.itemMeta}>{item.category || 'No group'} · {item.sold_as_is ? 'Sold as it is' : 'Counted'}</Text>
          </View>
          {item.variants.length > 1 ? <Text style={styles.total}>{fmtQty(total)}</Text> : null}
          {!isFlorist ? <Ionicons name="create-outline" size={22} color={Colors.textSecondary} /> : null}
        </TouchableOpacity>
        {kinds.map((v) => {
          const status = stockStatus(v);
          return (
            <TouchableOpacity
              key={v.id}
              style={styles.kind}
              onPress={() => go('StockVariantHistory', { variantId: v.id, title: variantName(item, v) })}
              accessibilityRole="button"
              accessibilityLabel={`${variantName(item, v)}: ${fmtQty(v.qty)}${status ? `, ${status.label}` : ''}. Tap to see what came in and went out`}
            >
              <View style={{ flex: 1 }}>
                <Text style={styles.kindName}>{v.is_default ? (item.variants.length > 1 ? 'Not sorted into a kind' : 'In stock') : v.label}</Text>
                {!isFlorist && v.selling_price != null ? <Text style={styles.kindMeta}>Sells at ₹{Number(v.selling_price).toLocaleString('en-IN')}</Text> : null}
                <StockStatusChip status={status} />
              </View>
              <Text style={[styles.qty, Number(v.qty) < 0 && { color: Colors.error }]}>{fmtQty(v.qty)}</Text>
            </TouchableOpacity>
          );
        })}
      </View>
    );
  };

  const header = (
    <View>
      <View style={styles.actions}>
        {!isFlorist && (
          <TouchableOpacity style={[styles.action, styles.actionMain]} onPress={() => go('StockArrived')} accessibilityRole="button">
            <Ionicons name="download-outline" size={26} color={Colors.white} />
            <Text style={[styles.actionText, { color: Colors.white }]}>Stock arrived</Text>
          </TouchableOpacity>
        )}
        {!isFlorist && (
          <TouchableOpacity style={styles.action} onPress={() => go('StockCount')} accessibilityRole="button">
            <Ionicons name="clipboard-outline" size={26} color={Colors.primary} />
            <Text style={styles.actionText}>Count</Text>
          </TouchableOpacity>
        )}
        <TouchableOpacity style={styles.action} onPress={() => go('StockThrownAway')} accessibilityRole="button">
          <Ionicons name="trash-outline" size={26} color={Colors.primary} />
          <Text style={styles.actionText}>Threw away</Text>
        </TouchableOpacity>
      </View>

      {locations.length > 1 && (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipList}>
          {locations.map((loc) => (
            <TouchableOpacity
              key={loc.id}
              style={[styles.chip, locationId === loc.id && styles.chipActive]}
              onPress={() => { setLoading(true); setLocationId(loc.id); }}
              accessibilityRole="button"
              accessibilityState={{ selected: locationId === loc.id }}
            >
              <Text style={[styles.chipText, locationId === loc.id && styles.chipTextActive]}>{loc.name}</Text>
            </TouchableOpacity>
          ))}
        </ScrollView>
      )}

      <View style={styles.searchRow}>
        <View style={styles.searchBox}>
          <Ionicons name="search" size={20} color={Colors.textSecondary} />
          <TextInput
            style={styles.search}
            value={search}
            onChangeText={setSearch}
            placeholder="Find an item, colour or design"
            placeholderTextColor={Colors.textLight}
            autoCorrect={false}
            accessibilityLabel="Find in stock"
          />
        </View>
        <TouchableOpacity
          style={[styles.lowBtn, lowOnly && styles.chipActive]}
          onPress={() => { setLoading(true); setLowOnly((x) => !x); }}
          accessibilityRole="button"
          accessibilityState={{ selected: lowOnly }}
        >
          <Ionicons name="alert-circle-outline" size={20} color={lowOnly ? Colors.white : Colors.warning} />
          <Text style={[styles.chipText, lowOnly && styles.chipTextActive]}>Running low</Text>
        </TouchableOpacity>
      </View>

      {!isFlorist && (
        <TouchableOpacity style={styles.newItem} onPress={() => go('StockItemForm')} accessibilityRole="button">
          <Ionicons name="add-circle-outline" size={22} color={Colors.primary} />
          <Text style={styles.newItemText}>New item (a teddy, a vase, a flower…)</Text>
        </TouchableOpacity>
      )}
      {error ? <Text style={styles.error}>{error}</Text> : null}
    </View>
  );

  const footer = isFlorist ? null : (
    <View style={{ paddingBottom: Spacing.xl }}>
      <TouchableOpacity style={styles.moreRow} onPress={() => setMoreOpen((x) => !x)} accessibilityRole="button" accessibilityState={{ expanded: moreOpen }}>
        <Text style={styles.moreText}>More tools</Text>
        <Ionicons name={moreOpen ? 'chevron-up' : 'chevron-down'} size={22} color={Colors.textSecondary} />
      </TouchableOpacity>
      {moreOpen && (
        <View style={styles.quickGrid}>
          {QUICK_LINKS.filter((l) => !(isEmployee && l.screen === 'Suppliers')).map((link) => (
            <TouchableOpacity key={link.screen} style={styles.quickItem} onPress={() => navigation.navigate(link.screen)} accessibilityRole="button">
              <View style={[styles.quickIcon, { backgroundColor: link.color + '18' }]}>
                <Ionicons name={link.icon} size={22} color={link.color} />
              </View>
              <Text style={styles.quickLabel}>{link.label}</Text>
            </TouchableOpacity>
          ))}
        </View>
      )}
    </View>
  );

  return (
    <View style={styles.container}>
      <FlatList
        data={loading ? [] : shown}
        keyExtractor={(item) => String(item.material_id)}
        renderItem={renderItem}
        ListHeaderComponent={header}
        ListFooterComponent={footer}
        contentContainerStyle={styles.listContent}
        keyboardShouldPersistTaps="handled"
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); fetchData(); }} colors={[Colors.primary]} />}
        ListEmptyComponent={loading ? <ActivityIndicator style={{ marginTop: Spacing.xl }} color={Colors.primary} /> : (
          <View style={styles.empty}>
            <Ionicons name="cube-outline" size={48} color={Colors.textLight} />
            <Text style={styles.emptyTitle}>{lowOnly ? 'Nothing is running low' : search ? `Nothing called "${search}"` : 'No stock yet'}</Text>
            {!lowOnly && !search && !isFlorist ? <Text style={styles.emptyText}>Tap "New item" to add what you keep, then "Stock arrived" when it comes in.</Text> : null}
          </View>
        )}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background },
  listContent: { paddingBottom: 100, maxWidth: 800, width: '100%', alignSelf: 'center' },
  actions: { flexDirection: 'row', gap: Spacing.sm, padding: Spacing.md },
  action: {
    flex: 1, minHeight: 76, alignItems: 'center', justifyContent: 'center', gap: Spacing.xs,
    borderRadius: BorderRadius.lg, backgroundColor: Colors.surface, borderWidth: 1, borderColor: Colors.primaryLight, ...Shadows.sm,
  },
  actionMain: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  actionText: { fontSize: FontSize.md, fontWeight: '700', color: Colors.primary, textAlign: 'center' },
  chipList: { paddingHorizontal: Spacing.md, paddingBottom: Spacing.sm, gap: Spacing.sm },
  chip: { minHeight: 44, justifyContent: 'center', paddingHorizontal: Spacing.md, borderRadius: BorderRadius.full, backgroundColor: Colors.surface, borderWidth: 1, borderColor: Colors.border },
  chipActive: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  chipText: { fontSize: FontSize.md, color: Colors.text, fontWeight: '600' },
  chipTextActive: { color: Colors.white },
  searchRow: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.sm, paddingHorizontal: Spacing.md, alignItems: 'center' },
  searchBox: { flexGrow: 1, flexBasis: 200, flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, minHeight: 48, paddingHorizontal: Spacing.md, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border, backgroundColor: Colors.surface },
  search: { flex: 1, fontSize: FontSize.md, color: Colors.text, minHeight: 44 },
  lowBtn: { flexDirection: 'row', alignItems: 'center', gap: 4, minHeight: 48, paddingHorizontal: Spacing.md, borderRadius: BorderRadius.full, backgroundColor: Colors.surface, borderWidth: 1, borderColor: Colors.border },
  newItem: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, minHeight: 48, paddingHorizontal: Spacing.md, marginTop: Spacing.sm },
  newItemText: { fontSize: FontSize.md, fontWeight: '700', color: Colors.primary },
  error: { color: Colors.error, fontSize: FontSize.md, paddingHorizontal: Spacing.md, paddingTop: Spacing.sm },
  card: { backgroundColor: Colors.surface, borderRadius: BorderRadius.lg, marginHorizontal: Spacing.md, marginTop: Spacing.sm, ...Shadows.sm, overflow: 'hidden' },
  cardHead: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, minHeight: 56, padding: Spacing.md, borderBottomWidth: 1, borderBottomColor: Colors.border },
  itemName: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text },
  itemMeta: { fontSize: FontSize.sm, color: Colors.textSecondary, marginTop: 2 },
  total: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.textSecondary, fontVariant: ['tabular-nums'] },
  kind: { flexDirection: 'row', alignItems: 'center', minHeight: 56, paddingHorizontal: Spacing.md, paddingVertical: Spacing.sm, borderBottomWidth: 1, borderBottomColor: Colors.surfaceAlt },
  kindName: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  kindMeta: { fontSize: FontSize.sm, color: Colors.textSecondary, marginTop: 2 },
  qty: { fontSize: FontSize.xl, fontWeight: '700', color: Colors.text, minWidth: 64, textAlign: 'right', fontVariant: ['tabular-nums'] },
  moreRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 52, paddingHorizontal: Spacing.md, marginTop: Spacing.lg },
  moreText: { fontSize: FontSize.md, fontWeight: '700', color: Colors.textSecondary },
  quickGrid: { flexDirection: 'row', flexWrap: 'wrap', paddingHorizontal: Spacing.md, gap: Spacing.sm },
  quickItem: { width: '30%', minHeight: 84, alignItems: 'center', justifyContent: 'center', backgroundColor: Colors.surface, borderRadius: BorderRadius.lg, paddingVertical: Spacing.sm, ...Shadows.sm },
  quickIcon: { width: 44, height: 44, borderRadius: 22, justifyContent: 'center', alignItems: 'center', marginBottom: Spacing.xs },
  quickLabel: { fontSize: FontSize.sm, fontWeight: '600', color: Colors.textSecondary, textAlign: 'center' },
  empty: { alignItems: 'center', paddingTop: Spacing.xl, paddingHorizontal: Spacing.lg },
  emptyTitle: { fontSize: FontSize.lg, fontWeight: '600', color: Colors.textSecondary, marginTop: Spacing.md },
  emptyText: { fontSize: FontSize.md, color: Colors.textSecondary, marginTop: Spacing.xs, textAlign: 'center' },
});
