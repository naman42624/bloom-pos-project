import React, { useState, useEffect, useMemo, useCallback } from 'react';
import {
  View, Text, StyleSheet, TouchableOpacity, TextInput, ScrollView, Switch,
  ActivityIndicator,
} from 'react-native';
import api from '../services/api';
import { useAuth } from '../context/AuthContext';
import { printHtml } from '../utils/printHelpers';
import { buildLabelSheetHtml } from '../utils/labelSheetHtml';
import { pickerRows } from '../utils/stockRules';
import { Colors, FontSize, Spacing, BorderRadius } from '../constants/theme';

const LAYOUT_CHIPS = [
  { key: 'stickers', label: 'Stickers' },
  { key: 'bucket', label: 'Bucket cards' },
  { key: 'price_card', label: 'Price card' },
];

const MAX_COUNT = 48;
const MAX_PRODUCTS = 200;
const MAX_LABELS = 960;
const MSG_PRODUCTS = 'You can print up to 200 products at once.';
const MSG_LABELS = 'That is too many labels for one print. Print in smaller batches.';
const numOf = (v) => Math.max(1, Math.min(MAX_COUNT, parseInt(v, 10) || 1));

// Products and stock kinds share one list, keyed "p<id>" / "v<id>" (stock PR 3)
export default function LabelSheetScreen({ route }) {
  const { activeLocation } = useAuth();
  const locationId = activeLocation?.id || null;
  const preselect = route?.params?.variantId ? `v${route.params.variantId}` : route?.params?.productId ? `p${route.params.productId}` : null;
  const [products, setProducts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('');
  const [counts, setCounts] = useState(preselect ? { [preselect]: 1 } : {});
  const [layout, setLayout] = useState('stickers');
  const [showPrice, setShowPrice] = useState(false);
  const [printing, setPrinting] = useState(false);
  const [error, setError] = useState('');
  // Opened from one product: show just that product until "Add more products".
  const [showAll, setShowAll] = useState(!preselect);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      let all = [];
      for (let page = 0; page < 10; page += 1) {
        const res = await api.getProducts({ limit: 100, offset: page * 100, is_active: 1 });
        const list = res.data || [];
        all = all.concat(list);
        if (list.length < 100) break;
      }
      // Stock kinds sold as they are (teddies, vases) get labels too
      let kinds = [];
      try {
        const st = locationId ? await api.getStockItems({ sold_as_is: 1, location_id: locationId }) : { data: [] };
        kinds = pickerRows(st.data || [], [], '').map((r) => ({ key: `v${r.variant.id}`, name: r.title, category: 'Stock' }));
      } catch (e) { kinds = []; }
      setProducts([...all.map((p) => ({ key: `p${p.id}`, name: p.name, category: p.category })), ...kinds]);
    } catch (e) {
      setLoadError('Could not load the products. Check the connection and tap Try again.');
    } finally {
      setLoading(false);
    }
  }, [locationId]);

  useEffect(() => { load(); }, [load]);

  const categories = useMemo(
    () => Array.from(new Set(products.map((p) => p.category).filter(Boolean))).sort(),
    [products],
  );

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    return products.filter((p) => (!category || p.category === category)
      && (!q || String(p.name || '').toLowerCase().includes(q)));
  }, [products, search, category]);

  // A preselected product that is not in the active list (switched off)
  // cannot be shown alone, so fall back to the full list.
  const onlyPicked = !showAll && products.some((p) => counts[p.key] !== undefined);
  const shown = onlyPicked ? products.filter((p) => counts[p.key] !== undefined) : visible;

  const selectedIds = Object.keys(counts);
  const isCard = layout === 'price_card';
  const sumLabels = (c) => Object.keys(c).reduce((s, id) => s + numOf(c[id]), 0);
  const totalLabels = isCard ? selectedIds.length : sumLabels(counts);

  const toggle = (id) => {
    const n = { ...counts };
    if (n[id] !== undefined) { delete n[id]; setCounts(n); setError(''); return; }
    if (Object.keys(n).length >= MAX_PRODUCTS) { setError(MSG_PRODUCTS); return; }
    n[id] = 1;
    if (!isCard && sumLabels(n) > MAX_LABELS) { setError(MSG_LABELS); return; }
    setCounts(n); setError('');
  };
  const setCount = (id, v) => {
    const n = { ...counts, [id]: v };
    if (!isCard && sumLabels(n) > MAX_LABELS) { setError(MSG_LABELS); return; }
    setCounts(n); setError('');
  };
  const step = (id, d) => setCount(id, numOf(counts[id]) + d < 1 ? 1 : Math.min(MAX_COUNT, numOf(counts[id]) + d));
  const typeCount = (id, text) => setCount(id, text.replace(/[^0-9]/g, '').slice(0, 2));
  const fixCount = (id) => setCounts((c) => (c[id] === undefined ? c : { ...c, [id]: numOf(c[id]) }));
  const tickAllInCategory = () => {
    const n = { ...counts };
    let hitCap = false;
    products.filter((p) => p.category === category).forEach((p) => {
      if (n[p.key] !== undefined) return;
      if (Object.keys(n).length >= MAX_PRODUCTS) { hitCap = true; return; }
      n[p.key] = 1;
    });
    if (!isCard && sumLabels(n) > MAX_LABELS) { setError(MSG_LABELS); return; }
    setCounts(n);
    setError(hitCap ? MSG_PRODUCTS : '');
  };
  const clearAll = () => { setCounts({}); setError(''); };

  const handlePrint = async () => {
    if (printing) return;
    if (!selectedIds.length) { setError('Tick at least one product first.'); return; }
    if (!isCard && sumLabels(counts) > MAX_LABELS) { setError(MSG_LABELS); return; }
    setPrinting(true);
    setError('');
    try {
      const productIds = selectedIds.filter((k) => k[0] === 'p').map((k) => Number(k.slice(1)));
      const variantIds = selectedIds.filter((k) => k[0] === 'v').map((k) => Number(k.slice(1)));
      const res = await api.getLabels(productIds, variantIds);
      const rows = res.data || [];
      if (!rows.length) { setError('None of these products could be found. Refresh and try again.'); return; }
      const items = rows.map((r) => ({ ...r, count: numOf(counts[r.variant_id ? `v${r.variant_id}` : `p${r.product_id}`]) }));
      const html = buildLabelSheetHtml({ layout, items, showPrice, date: new Date() });
      await printHtml(html, 'Labels');
    } catch (e) {
      setError(e && e.status === 409 && e.message
        ? e.message
        : e && e.status === 400
        ? 'Some of these products can\'t be printed. Untick a few and tap Print again.'
        : 'Could not make the labels. Check the connection and tap Print again.');
    } finally {
      setPrinting(false);
    }
  };

  if (loading) return <View style={styles.center}><ActivityIndicator size="large" color={Colors.primary} /></View>;
  if (loadError) {
    return (
      <View style={styles.center}>
        <Text style={styles.msg}>{loadError}</Text>
        <TouchableOpacity style={styles.primaryBtn} onPress={load}><Text style={styles.primaryText}>Try again</Text></TouchableOpacity>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
        <View style={styles.column}>
          <Text style={styles.heading}>{onlyPicked ? '1. How many labels?' : '1. Pick what to label'}</Text>
          {!onlyPicked && <>
          <TextInput
            style={styles.input}
            placeholder="Search by name"
            placeholderTextColor={Colors.textLight}
            value={search}
            onChangeText={setSearch}
          />
          {categories.length > 0 && (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.chipRow}>
              <Chip label="All" active={!category} onPress={() => setCategory('')} />
              {categories.map((c) => (
                <Chip key={c} label={c.replace(/_/g, ' ')} active={category === c} onPress={() => setCategory(c)} />
              ))}
            </ScrollView>
          )}
          {!!category && (
            <TouchableOpacity style={styles.secondaryBtn} onPress={tickAllInCategory}>
              <Text style={styles.secondaryText}>Tick all in {category.replace(/_/g, ' ')}</Text>
            </TouchableOpacity>
          )}
          {selectedIds.length > 0 && (
            <TouchableOpacity style={styles.clearBtn} onPress={clearAll}><Text style={styles.clearText}>Clear all ({selectedIds.length} ticked)</Text></TouchableOpacity>
          )}
          </>}

          {shown.length === 0 && <Text style={styles.msg}>No products match.</Text>}
          {shown.map((p) => {
            const on = counts[p.key] !== undefined;
            return (
              <View key={p.key} style={[styles.row, on && styles.rowOn]}>
                <TouchableOpacity style={styles.rowMain} onPress={() => toggle(p.key)} accessibilityRole="checkbox" accessibilityState={{ checked: on }}>
                  <View style={[styles.box, on && styles.boxOn]}>{on && <Text style={styles.tick}>{'✓'}</Text>}</View>
                  <Text style={styles.rowName} numberOfLines={2}>{p.name}</Text>
                </TouchableOpacity>
                {on && (
                  !isCard && <View style={styles.stepper}>
                    <TouchableOpacity style={styles.stepBtn} onPress={() => step(p.key, -1)} accessibilityLabel="Fewer labels"><Text style={styles.stepText}>-</Text></TouchableOpacity>
                    <TextInput
                      style={styles.countInput}
                      value={String(counts[p.key])}
                      onChangeText={(t) => typeCount(p.key, t)}
                      onBlur={() => fixCount(p.key)}
                      keyboardType="number-pad"
                      maxLength={2}
                      selectTextOnFocus
                      accessibilityLabel="Number of labels"
                    />
                    <TouchableOpacity style={styles.stepBtn} onPress={() => step(p.key, 1)} accessibilityLabel="More labels"><Text style={styles.stepText}>+</Text></TouchableOpacity>
                  </View>
                )}
              </View>
            );
          })}
          {onlyPicked && (
            <TouchableOpacity style={styles.secondaryBtn} onPress={() => setShowAll(true)} accessibilityRole="button">
              <Text style={styles.secondaryText}>Add more products</Text>
            </TouchableOpacity>
          )}

          <Text style={[styles.heading, { marginTop: Spacing.lg }]}>2. Pick the sheet</Text>
          <View style={styles.chipWrap}>
            {LAYOUT_CHIPS.map((l) => <Chip key={l.key} label={l.label} active={layout === l.key} onPress={() => setLayout(l.key)} />)}
          </View>
          {isCard ? (
            <Text style={styles.note}>Prices are always shown on a price card.</Text>
          ) : (
            <View style={styles.switchRow}>
              <Text style={styles.switchLabel}>Show price on the label</Text>
              <Switch value={showPrice} onValueChange={setShowPrice} trackColor={{ true: Colors.primary }} />
            </View>
          )}
        </View>
      </ScrollView>

      <View style={styles.footer}>
        {!!error && <Text style={styles.error}>{error}</Text>}
        <TouchableOpacity style={[styles.primaryBtn, (printing || !selectedIds.length) && styles.disabled]} onPress={handlePrint} disabled={printing}>
          {printing ? <ActivityIndicator color={Colors.white} /> : (
            <Text style={styles.primaryText}>{totalLabels ? (isCard ? 'Print price card' : `Print ${totalLabels} label${totalLabels === 1 ? '' : 's'}`) : 'Print'}</Text>
          )}
        </TouchableOpacity>
      </View>
    </View>
  );
}

function Chip({ label, active, onPress }) {
  return (
    <TouchableOpacity style={[styles.chip, active && styles.chipOn]} onPress={onPress}>
      <Text style={[styles.chipText, active && styles.chipTextOn]}>{label}</Text>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: Spacing.lg },
  scroll: { padding: Spacing.md, paddingBottom: Spacing.xl },
  column: { width: '100%', maxWidth: 800, alignSelf: 'center' },
  heading: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text, marginBottom: Spacing.sm },
  msg: { fontSize: FontSize.md, color: Colors.textSecondary, textAlign: 'center', marginVertical: Spacing.md },
  input: { minHeight: 48, borderWidth: 1, borderColor: Colors.border, borderRadius: BorderRadius.md, paddingHorizontal: Spacing.md, fontSize: FontSize.md, backgroundColor: Colors.surface, color: Colors.text },
  chipRow: { marginTop: Spacing.sm, flexGrow: 0 },
  chipWrap: { flexDirection: 'row', flexWrap: 'wrap' },
  chip: { minHeight: 48, paddingHorizontal: Spacing.md, justifyContent: 'center', borderRadius: BorderRadius.full, borderWidth: 1, borderColor: Colors.border, backgroundColor: Colors.surface, marginRight: Spacing.sm, marginBottom: Spacing.sm },
  chipOn: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  chipText: { fontSize: FontSize.md, color: Colors.text, textTransform: 'capitalize' },
  chipTextOn: { color: Colors.textOnPrimary, fontWeight: '700' },
  secondaryBtn: { minHeight: 48, justifyContent: 'center', alignItems: 'center', borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.primary, marginBottom: Spacing.sm },
  secondaryText: { color: Colors.primary, fontSize: FontSize.md, fontWeight: '600', textTransform: 'capitalize' },
  row: { flexDirection: 'row', alignItems: 'center', minHeight: 56, backgroundColor: Colors.surface, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border, marginBottom: Spacing.sm, paddingRight: Spacing.sm },
  rowOn: { borderColor: Colors.primary, backgroundColor: Colors.primaryGlow },
  rowMain: { flex: 1, flexDirection: 'row', alignItems: 'center', minHeight: 56, paddingHorizontal: Spacing.md },
  box: { width: 28, height: 28, borderRadius: 6, borderWidth: 2, borderColor: Colors.textLight, alignItems: 'center', justifyContent: 'center', marginRight: Spacing.md },
  boxOn: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  tick: { color: Colors.white, fontWeight: '700', fontSize: FontSize.md },
  rowName: { flex: 1, fontSize: FontSize.md, color: Colors.text },
  stepper: { flexDirection: 'row', alignItems: 'center' },
  stepBtn: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center', borderRadius: BorderRadius.md, backgroundColor: Colors.surfaceAlt, borderWidth: 1, borderColor: Colors.border },
  stepText: { fontSize: FontSize.xl, color: Colors.text, fontWeight: '600' },
  countInput: { width: 52, height: 48, textAlign: 'center', fontSize: FontSize.lg, fontWeight: '700', color: Colors.text, borderWidth: 1, borderColor: Colors.border, borderRadius: BorderRadius.md, marginHorizontal: Spacing.xs, backgroundColor: Colors.surface },
  note: { fontSize: FontSize.sm, color: Colors.textSecondary, marginTop: Spacing.xs },
  clearBtn: { minHeight: 48, justifyContent: 'center', alignSelf: 'flex-start', marginBottom: Spacing.xs },
  clearText: { color: Colors.textSecondary, fontSize: FontSize.md, textDecorationLine: 'underline' },
  switchRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 56 },
  switchLabel: { fontSize: FontSize.md, color: Colors.text },
  footer: { padding: Spacing.md, backgroundColor: Colors.surface, borderTopWidth: 1, borderTopColor: Colors.border, alignItems: 'center' },
  error: { color: Colors.error, fontSize: FontSize.md, marginBottom: Spacing.sm, textAlign: 'center' },
  primaryBtn: { minHeight: 56, width: '100%', maxWidth: 800, backgroundColor: Colors.primary, borderRadius: BorderRadius.md, alignItems: 'center', justifyContent: 'center', paddingHorizontal: Spacing.lg },
  primaryText: { color: Colors.textOnPrimary, fontSize: FontSize.lg, fontWeight: '700' },
  disabled: { opacity: 0.5 },
});
