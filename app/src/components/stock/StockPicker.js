/* StockPicker — a full-height sheet to pick one kind of stock (stock by
 * variant). Search over item and kind, recent picks first (kept on this
 * phone), each row with its count. Used by Stock arrived and Threw away.
 *
 * <StockPicker visible locationId title onPick={({ item, variant }) => …} onClose /> */
import React, { useEffect, useMemo, useState } from 'react';
import { View, Text, StyleSheet, Modal, TextInput, FlatList, TouchableOpacity, ActivityIndicator } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import AsyncStorage from '@react-native-async-storage/async-storage';
import api from '../../services/api';
import { bumpActivity } from '../../hooks/useIdleLock';
import { pickerRows, rememberRecent, fmtQty, stockStatus } from '../../utils/stockRules';
import StockStatusChip from './StockStatusChip';
import { Colors, FontSize, Spacing, BorderRadius } from '../../constants/theme';

const RECENT_KEY = '@petal_stock_recent';

export async function noteRecentPick(variantId) {
  try {
    const raw = await AsyncStorage.getItem(RECENT_KEY);
    const next = rememberRecent(raw ? JSON.parse(raw) : [], variantId);
    await AsyncStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch { /* recent picks are a nicety */ }
}

export default function StockPicker({ visible, locationId, title = 'Pick what', onPick, onClose, sellable = false }) {
  const [items, setItems] = useState([]);
  const [recent, setRecent] = useState([]);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const load = async () => {
    setLoading(true); setError('');
    try {
      const [res, raw] = await Promise.all([
        api.getStockItems({ location_id: locationId }),
        AsyncStorage.getItem(RECENT_KEY).catch(() => null),
      ]);
      setItems(res?.data || []);
      setRecent(raw ? JSON.parse(raw) : []);
    } catch (e) {
      setError("Couldn't load the stock list. Check the internet and tap Try again.");
    } finally { setLoading(false); }
  };

  useEffect(() => { if (visible) { setSearch(''); load(); } }, [visible, locationId]); // eslint-disable-line react-hooks/exhaustive-deps

  const rows = useMemo(() => pickerRows(items, recent, search, { sellable }), [items, recent, search, sellable]);

  const pick = (row) => {
    noteRecentPick(row.variant.id);
    onPick && onPick({ item: row.item, variant: row.variant });
  };

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <View style={styles.wrap} onTouchStart={bumpActivity}>
        <View style={styles.header}>
          <Text style={styles.title}>{title}</Text>
          <TouchableOpacity onPress={onClose} style={styles.close} accessibilityRole="button" accessibilityLabel="Close">
            <Ionicons name="close" size={28} color={Colors.text} />
          </TouchableOpacity>
        </View>
        <View style={styles.searchBox}>
          <Ionicons name="search" size={20} color={Colors.textSecondary} />
          <TextInput
            style={styles.search}
            value={search}
            onChangeText={setSearch}
            placeholder="Type a name, colour or design"
            placeholderTextColor={Colors.textLight}
            autoCorrect={false}
            accessibilityLabel="Search stock"
          />
        </View>
        {loading ? (
          <ActivityIndicator style={{ marginTop: Spacing.xl }} color={Colors.primary} />
        ) : error ? (
          <View style={styles.empty}>
            <Text style={styles.emptyText}>{error}</Text>
            <TouchableOpacity style={styles.retry} onPress={load} accessibilityRole="button"><Text style={styles.retryText}>Try again</Text></TouchableOpacity>
          </View>
        ) : (
          <FlatList
            data={rows}
            keyExtractor={(r) => String(r.variant.id)}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={{ paddingBottom: Spacing.xxl }}
            ListEmptyComponent={(
              <View style={styles.empty}>
                <Text style={styles.emptyText}>{search ? `Nothing called "${search}". Check the spelling, or add it as a new item on the Stock screen.` : sellable ? 'Nothing to sell from stock yet. On the Stock screen, give an item "Comes off by itself when sold" and a selling price.' : 'No stock items yet. Add one with "New item" on the Stock screen.'}</Text>
              </View>
            )}
            renderItem={({ item: row, index }) => {
              const status = stockStatus(row.variant);
              const firstRest = !row.recent && index > 0 && rows[index - 1].recent;
              return (
                <View>
                  {index === 0 && row.recent ? <Text style={styles.group}>Used lately</Text> : null}
                  {firstRest ? <Text style={styles.group}>Everything</Text> : null}
                  <TouchableOpacity style={styles.row} onPress={() => pick(row)} accessibilityRole="button" accessibilityLabel={`${row.title}, ${fmtQty(row.variant.qty)} in stock`}>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.rowTitle}>{row.title}</Text>
                      {sellable ? <Text style={styles.price}>{`₹${Number(row.variant.selling_price).toLocaleString('en-IN')}`}</Text> : null}
                      {status ? <StockStatusChip status={status} /> : null}
                    </View>
                    <Text style={styles.qty}>{fmtQty(row.variant.qty)}</Text>
                  </TouchableOpacity>
                </View>
              );
            }}
          />
        )}
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  price: { fontSize: FontSize.md, color: Colors.textSecondary, marginTop: 2 },
  wrap: { flex: 1, width: '100%', maxWidth: 800, alignSelf: 'center', backgroundColor: Colors.background, paddingTop: Spacing.lg },
  header: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: Spacing.md, marginBottom: Spacing.sm },
  title: { flex: 1, fontSize: FontSize.lg, fontWeight: '700', color: Colors.text },
  close: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
  searchBox: {
    flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, marginHorizontal: Spacing.md, marginBottom: Spacing.sm,
    paddingHorizontal: Spacing.md, minHeight: 52, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border, backgroundColor: Colors.surface,
  },
  search: { flex: 1, fontSize: FontSize.md, color: Colors.text, minHeight: 48 },
  group: { fontSize: FontSize.sm, fontWeight: '700', color: Colors.textSecondary, paddingHorizontal: Spacing.md, paddingTop: Spacing.md, paddingBottom: Spacing.xs },
  row: {
    flexDirection: 'row', alignItems: 'center', minHeight: 60, paddingHorizontal: Spacing.md, paddingVertical: Spacing.sm,
    backgroundColor: Colors.surface, borderBottomWidth: 1, borderBottomColor: Colors.border,
  },
  rowTitle: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  qty: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text, minWidth: 56, textAlign: 'right', fontVariant: ['tabular-nums'] },
  empty: { padding: Spacing.lg, alignItems: 'center' },
  emptyText: { fontSize: FontSize.md, color: Colors.textSecondary, textAlign: 'center' },
  retry: { marginTop: Spacing.md, minHeight: 48, paddingHorizontal: Spacing.lg, justifyContent: 'center', borderRadius: BorderRadius.md, backgroundColor: Colors.primary },
  retryText: { color: Colors.white, fontSize: FontSize.md, fontWeight: '700' },
});
