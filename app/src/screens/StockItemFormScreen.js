/* New item / change an item and its kinds (stock by variant). Owner,
 * manager and counter. An item is "Teddy"; its kinds are "Brown · Medium",
 * "White · Small". Every item also has a hidden "Standard" kind that holds
 * stock not sorted into a kind.
 *
 * New item with two kinds: New item → type name → (group remembered) →
 * type kind 1 → Add a kind → type kind 2 → Save = 3 taps plus typing. */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { View, Text, StyleSheet, ScrollView, TextInput, TouchableOpacity, Modal, FlatList, Switch, ActivityIndicator } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useAuth } from '../context/AuthContext';
import api from '../services/api';
import Button from '../components/Button';
import useSubmitGuard from '../hooks/useSubmitGuard';
import { bumpActivity } from '../hooks/useIdleLock';
import { showConfirm } from '../utils/alert';
import { fmtQty } from '../utils/stockRules';
import { Colors, FontSize, Spacing, BorderRadius, Shadows } from '../constants/theme';

const GROUP_KEY = '@petal_stock_last_group';
let nextKey = 1;
const blankKind = () => ({ key: nextKey++, label: '', sell: '' });

function GroupPicker({ visible, groups, onPick, onClose }) {
  const [q, setQ] = useState('');
  const rows = useMemo(() => groups.filter((g) => g.name.toLowerCase().includes(q.trim().toLowerCase())), [groups, q]);
  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <View style={styles.sheet} onTouchStart={bumpActivity}>
        <View style={styles.sheetHead}>
          <Text style={styles.sheetTitle}>Which group?</Text>
          <TouchableOpacity onPress={onClose} style={styles.iconBtn} accessibilityRole="button" accessibilityLabel="Close"><Ionicons name="close" size={28} color={Colors.text} /></TouchableOpacity>
        </View>
        <TextInput style={[styles.input, { marginHorizontal: Spacing.md }]} value={q} onChangeText={setQ} placeholder="Type to find a group" placeholderTextColor={Colors.textLight} accessibilityLabel="Find a group" />
        <FlatList
          data={rows}
          keyExtractor={(g) => String(g.id)}
          keyboardShouldPersistTaps="handled"
          renderItem={({ item: g }) => (
            <TouchableOpacity style={styles.groupRow} onPress={() => onPick(g)} accessibilityRole="button"><Text style={styles.groupText}>{g.name}</Text></TouchableOpacity>
          )}
          ListEmptyComponent={<Text style={[styles.hint, { padding: Spacing.md }]}>No group called "{q}". An owner can add groups under More tools → Categories.</Text>}
        />
      </View>
    </Modal>
  );
}

export default function StockItemFormScreen({ navigation, route }) {
  const { activeLocation } = useAuth();
  const materialId = route?.params?.materialId || null;
  const locationId = route?.params?.locationId || activeLocation?.id;
  const isNew = !materialId;
  const guard = useSubmitGuard();
  const leavingRef = useRef(false);
  const askingRef = useRef(false); // a tab tap sends two actions; ask once

  const [groups, setGroups] = useState([]);
  const [group, setGroup] = useState(null);
  const [pickingGroup, setPickingGroup] = useState(false);
  const [name, setName] = useState('');
  const [soldAsIs, setSoldAsIs] = useState(false);
  const [kinds, setKinds] = useState([blankKind()]);
  const [existing, setExisting] = useState([]);
  const [open, setOpen] = useState(null);
  const [edit, setEdit] = useState({});
  const [loading, setLoading] = useState(!isNew);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [nameProblem, setNameProblem] = useState('');
  const dirty = useRef(false);

  useEffect(() => { navigation.setOptions({ title: isNew ? 'New item' : 'Change item' }); }, [navigation, isNew]);

  const load = useCallback(async () => {
    try {
      const [cats, lastRaw] = await Promise.all([api.getCategories(), AsyncStorage.getItem(GROUP_KEY).catch(() => null)]);
      const list = (cats?.data || []).filter((g) => g.is_active !== 0);
      setGroups(list);
      if (isNew) {
        const last = list.find((g) => String(g.id) === String(lastRaw));
        if (last) setGroup(last);
      } else {
        const res = await api.getStockItems({ location_id: locationId });
        const item = (res?.data || []).find((i) => Number(i.material_id) === Number(materialId));
        if (!item) { setError('This item is no longer in the list. Go back and refresh.'); return; }
        setName(item.name);
        setSoldAsIs(!!item.sold_as_is);
        setGroup(list.find((g) => Number(g.id) === Number(item.category_id)) || { id: item.category_id, name: item.category });
        setExisting(item.variants);
      }
    } catch {
      setError("Couldn't load. Check the internet and go back, then try again.");
    } finally { setLoading(false); }
  }, [isNew, locationId, materialId]);
  useEffect(() => { load(); }, [load]);

  useEffect(() => navigation.addListener('beforeRemove', (e) => {
    if (leavingRef.current) return; // already said Leave: the re-sent action must not ask again
    if (!dirty.current) return;
    e.preventDefault();
    if (askingRef.current) return;
    askingRef.current = true;
    showConfirm('Leave without saving?', 'What you typed here will be lost.', () => { askingRef.current = false; leavingRef.current = true; navigation.dispatch(e.data.action); }, { confirmLabel: 'Leave', cancelLabel: 'Stay', destructive: true, onCancel: () => { askingRef.current = false; } });
  }), [navigation]);
  const touch = (fn) => (...a) => { dirty.current = true; fn(...a); };

  const pickGroup = (g) => { dirty.current = true; setGroup(g); setPickingGroup(false); AsyncStorage.setItem(GROUP_KEY, String(g.id)).catch(() => {}); };
  const setKind = (key, field) => touch((v) => setKinds((ks) => ks.map((k) => (k.key === key ? { ...k, [field]: v } : k))));

  const newKinds = () => kinds.filter((k) => k.label.trim()).map((k) => ({ label: k.label.trim(), selling_price: k.sell === '' ? null : Number(k.sell) }));

  const save = guard(async () => {
    setError(''); setNameProblem('');
    if (!name.trim()) { setNameProblem('Type the item\'s name, like "Teddy" or "Rose".'); return; }
    if (!group) { setError('Pick a group for this item.'); return; }
    const add = newKinds();
    if (add.some((k) => k.selling_price != null && !(k.selling_price > 0))) { setError('A selling price must be a number above 0, or left empty.'); return; }
    setSaving(true);
    try {
      if (isNew) {
        await api.createStockItem({ name: name.trim(), category_id: group.id, sold_as_is: soldAsIs, variants: add });
      } else {
        await api.updateStockItem(materialId, { name: name.trim(), category_id: group.id, sold_as_is: soldAsIs });
        for (const k of add) await api.addStockVariant(materialId, k); // eslint-disable-line no-await-in-loop
      }
      dirty.current = false;
      navigation.goBack();
    } catch (e) {
      setError(e?.message || "Couldn't save. Check the internet and tap Save again.");
    } finally { setSaving(false); }
  });

  const openKind = (v) => {
    setOpen(open === v.id ? null : v.id);
    setEdit({ label: v.label, sell: v.selling_price == null ? '' : String(v.selling_price), low: v.low_at == null ? '' : String(v.low_at), packLabel: v.pack_label || '', packSize: String(v.pack_size || 1) });
  };
  const saveKind = guard(async (v) => {
    setError('');
    setSaving(true);
    try {
      await api.updateStockVariant(v.id, {
        ...(v.is_default ? {} : { label: edit.label }),
        selling_price: edit.sell === '' ? null : Number(edit.sell),
        low_at: edit.low === '' ? null : Number(edit.low),
        pack_label: edit.packLabel,
        pack_size: Number(edit.packSize) || 1,
      });
      setOpen(null);
      await load();
    } catch (e) {
      setError(e?.message || "Couldn't save this kind. Check the internet and try again.");
    } finally { setSaving(false); }
  });
  const hideKind = (v) => showConfirm(`Hide ${v.label}?`, 'It leaves the lists. Its history stays. Stock still on it stays counted in the item total.', guard(async () => {
    try { await api.updateStockVariant(v.id, { is_active: false }); setOpen(null); await load(); } catch (e) { setError(e?.message || "Couldn't hide it. Try again."); }
  }), { confirmLabel: 'Hide', destructive: true });

  if (loading) return <ActivityIndicator style={{ marginTop: Spacing.xl }} color={Colors.primary} />;

  return (
    <View style={styles.container}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Text style={styles.label}>Item name</Text>
        <TextInput style={[styles.input, nameProblem && styles.inputBad]} value={name} onChangeText={touch(setName)} placeholder="Teddy, Vase, Rose, Korean sheet…" placeholderTextColor={Colors.textLight} autoFocus={isNew} accessibilityLabel="Item name" />
        {nameProblem ? <Text style={styles.problem}>{nameProblem}</Text> : null}

        <Text style={styles.label}>Group</Text>
        <TouchableOpacity style={styles.select} onPress={() => setPickingGroup(true)} accessibilityRole="button" accessibilityLabel={`Group: ${group ? group.name : 'not picked'}. Tap to change`}>
          <Text style={[styles.selectText, !group && { color: Colors.textSecondary }]}>{group ? group.name : 'Tap to pick a group'}</Text>
          <Ionicons name="chevron-forward" size={22} color={Colors.textSecondary} />
        </TouchableOpacity>

        <View style={styles.switchRow}>
          <View style={{ flex: 1 }}>
            <Text style={styles.switchTitle}>Comes off by itself when sold</Text>
            <Text style={styles.hint}>{soldAsIs ? 'On: like teddies and vases. Selling one takes one off.' : 'Off: like flowers and sheets. Keep it right with Count.'}</Text>
          </View>
          <Switch value={soldAsIs} onValueChange={touch(setSoldAsIs)} trackColor={{ true: Colors.primary }} accessibilityLabel="Comes off by itself when sold" />
        </View>

        {!isNew && (
          <>
            <Text style={styles.section}>Kinds now</Text>
            {existing.map((v) => {
              const hasKinds = existing.some((x) => !x.is_default);
              const title = v.is_default ? (hasKinds ? 'Not sorted into a kind' : 'Standard') : v.label;
              return (
                <View key={v.id} style={styles.kindCard}>
                  <TouchableOpacity style={styles.kindHead} onPress={() => openKind(v)} accessibilityRole="button" accessibilityState={{ expanded: open === v.id }}>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.kindTitle}>{title}</Text>
                      <Text style={styles.hint}>
                        {fmtQty(v.qty)} in stock{v.selling_price != null ? ` · sells at ₹${v.selling_price}` : ''}{v.avg_cost != null ? ` · costs about ₹${Number(v.avg_cost).toFixed(2)}` : ''}
                      </Text>
                    </View>
                    <Ionicons name={open === v.id ? 'chevron-up' : 'create-outline'} size={22} color={Colors.textSecondary} />
                  </TouchableOpacity>
                  {open === v.id && (
                    <View style={{ paddingTop: Spacing.sm }}>
                      {!v.is_default && (<>
                        <Text style={styles.label}>Name of this kind</Text>
                        <TextInput style={styles.input} value={edit.label} onChangeText={(t) => setEdit((e) => ({ ...e, label: t }))} accessibilityLabel="Name of this kind" />
                      </>)}
                      <Text style={styles.label}>Selling price (empty = none)</Text>
                      <TextInput style={styles.input} value={edit.sell} onChangeText={(t) => setEdit((e) => ({ ...e, sell: t }))} keyboardType="decimal-pad" placeholder="₹" placeholderTextColor={Colors.textLight} accessibilityLabel="Selling price" />
                      <Text style={styles.label}>Say "Low" when this many or fewer are left</Text>
                      <TextInput style={styles.input} value={edit.low} onChangeText={(t) => setEdit((e) => ({ ...e, low: t }))} keyboardType="decimal-pad" placeholder="Leave empty for no warning" placeholderTextColor={Colors.textLight} accessibilityLabel="Low warning level" />
                      <Text style={styles.label}>Comes in (name of the pack, like bunch or box)</Text>
                      <TextInput style={styles.input} value={edit.packLabel} onChangeText={(t) => setEdit((e) => ({ ...e, packLabel: t }))} placeholder="bunch" placeholderTextColor={Colors.textLight} accessibilityLabel="Pack name" />
                      <Text style={styles.label}>Pieces in each pack</Text>
                      <TextInput style={styles.input} value={edit.packSize} onChangeText={(t) => setEdit((e) => ({ ...e, packSize: t }))} keyboardType="decimal-pad" accessibilityLabel="Pieces in each pack" />
                      {error ? <Text style={styles.problem}>{error}</Text> : null}
                      <Button title="Save this kind" onPress={() => saveKind(v)} loading={saving} style={{ marginTop: Spacing.md }} />
                      {!v.is_default && <Button title="Hide this kind" variant="ghost" onPress={() => hideKind(v)} style={{ marginTop: Spacing.sm }} textStyle={{ color: Colors.error }} />}
                    </View>
                  )}
                </View>
              );
            })}
          </>
        )}

        <Text style={styles.section}>{isNew ? 'Kinds (colour, design, size…)' : 'Add new kinds'}</Text>
        <Text style={styles.hint}>{isNew ? 'Like "Brown · Medium" or "Red · Premium". You can skip this and add kinds later.' : 'Leave empty if there is nothing to add.'}</Text>
        {kinds.map((k, i) => (
          <View key={k.key} style={styles.newKind}>
            <View style={{ flex: 2 }}>
              <Text style={styles.label}>Kind {i + 1}</Text>
              <TextInput style={styles.input} value={k.label} onChangeText={setKind(k.key, 'label')} placeholder="Brown · Medium" placeholderTextColor={Colors.textLight} accessibilityLabel={`Kind ${i + 1} name`} />
            </View>
            <View style={{ flex: 1 }}>
              <Text style={styles.label}>Sells at</Text>
              <TextInput style={styles.input} value={k.sell} onChangeText={setKind(k.key, 'sell')} keyboardType="decimal-pad" placeholder="₹" placeholderTextColor={Colors.textLight} accessibilityLabel={`Kind ${i + 1} selling price`} />
            </View>
          </View>
        ))}
        <TouchableOpacity style={styles.addKind} onPress={() => setKinds((ks) => [...ks, blankKind()])} accessibilityRole="button">
          <Ionicons name="add" size={22} color={Colors.primary} />
          <Text style={styles.addKindText}>Add a kind</Text>
        </TouchableOpacity>
      </ScrollView>

      {open == null && (<View style={styles.footer}><View style={styles.footerInner}>
        {error ? <Text style={styles.problem}>{error}</Text> : null}
        <Button title={isNew ? 'Save item' : 'Save changes'} onPress={save} loading={saving} size="lg" />
      </View>
        </View>)}
      <GroupPicker visible={pickingGroup} groups={groups} onPick={pickGroup} onClose={() => setPickingGroup(false)} />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background },
  content: { padding: Spacing.md, paddingBottom: Spacing.xxl * 2, maxWidth: 800, width: '100%', alignSelf: 'center' },
  label: { fontSize: FontSize.md, fontWeight: '600', color: Colors.textSecondary, marginTop: Spacing.md, marginBottom: Spacing.xs },
  section: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text, marginTop: Spacing.lg },
  input: { minHeight: 48, fontSize: FontSize.md, color: Colors.text, borderWidth: 1, borderColor: Colors.border, borderRadius: BorderRadius.md, paddingHorizontal: Spacing.md, backgroundColor: Colors.surface },
  inputBad: { borderColor: Colors.error, borderWidth: 2 },
  problem: { color: Colors.error, fontSize: FontSize.md, marginTop: Spacing.xs },
  hint: { fontSize: FontSize.md, color: Colors.textSecondary, marginTop: 2 },
  select: { flexDirection: 'row', alignItems: 'center', minHeight: 52, paddingHorizontal: Spacing.md, borderWidth: 1, borderColor: Colors.border, borderRadius: BorderRadius.md, backgroundColor: Colors.surface },
  selectText: { flex: 1, fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  switchRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.md, marginTop: Spacing.lg, padding: Spacing.md, borderRadius: BorderRadius.md, backgroundColor: Colors.surface, ...Shadows.sm },
  switchTitle: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text },
  kindCard: { marginTop: Spacing.sm, padding: Spacing.md, borderRadius: BorderRadius.md, backgroundColor: Colors.surface, ...Shadows.sm },
  kindHead: { flexDirection: 'row', alignItems: 'center', minHeight: 48, gap: Spacing.sm },
  kindTitle: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text },
  newKind: { flexDirection: 'row', gap: Spacing.sm },
  addKind: { flexDirection: 'row', alignItems: 'center', gap: Spacing.xs, minHeight: 48, marginTop: Spacing.sm },
  addKindText: { fontSize: FontSize.md, fontWeight: '700', color: Colors.primary },
  footer: { padding: Spacing.md, borderTopWidth: 1, borderTopColor: Colors.border, backgroundColor: Colors.surface },
  footerInner: { width: '100%', maxWidth: 800, alignSelf: 'center' },
  sheet: { flex: 1, width: '100%', maxWidth: 800, alignSelf: 'center', backgroundColor: Colors.background, paddingTop: Spacing.lg },
  sheetHead: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: Spacing.md, marginBottom: Spacing.sm },
  sheetTitle: { flex: 1, fontSize: FontSize.lg, fontWeight: '700', color: Colors.text },
  iconBtn: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
  groupRow: { minHeight: 56, justifyContent: 'center', paddingHorizontal: Spacing.md, borderBottomWidth: 1, borderBottomColor: Colors.border, backgroundColor: Colors.surface },
  groupText: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
});
