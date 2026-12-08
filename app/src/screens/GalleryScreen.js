import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  View, Text, StyleSheet, FlatList, TouchableOpacity, TextInput, ScrollView,
  ActivityIndicator, Image, useWindowDimensions,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect } from '@react-navigation/native';
import api from '../services/api';
import { useAuth } from '../context/AuthContext';
import { Colors, FontSize, Spacing, BorderRadius } from '../constants/theme';
import {
  canEditGallery, canSellGallery, gridColumns, toggleSelection, mediaUrl,
  GALLERY_SORTS, takeGalleryDirty, TAG_GROUP_LABELS, TAG_GROUP_ORDER, EMPTY_COPY, NO_MATCH_COPY,
} from '../utils/gallery';

const PAGE = 40;
const MAX_WIDTH = 800;
const GAP = Spacing.xs;

function Chip({ label, active, onPress, icon }) {
  return (
    <TouchableOpacity
      onPress={onPress}
      accessibilityRole="button"
      accessibilityState={{ selected: !!active }}
      style={[styles.chip, active && styles.chipOn]}
    >
      {icon ? <Ionicons name={icon} size={16} color={active ? Colors.white : Colors.textSecondary} style={{ marginRight: 4 }} /> : null}
      <Text style={[styles.chipText, active && styles.chipTextOn]}>{label}</Text>
    </TouchableOpacity>
  );
}

export default function GalleryScreen({ navigation }) {
  const { user } = useAuth();
  const role = user && user.role;
  const canEdit = canEditGallery(role);
  const canSell = canSellGallery(role);
  const { width } = useWindowDimensions();
  const cols = gridColumns(width);
  const colWidth = Math.floor((Math.min(width, MAX_WIDTH) - Spacing.sm * 2 - GAP * (cols - 1)) / cols);

  const [types, setTypes] = useState([]);
  const [tags, setTags] = useState([]);
  const [typeId, setTypeId] = useState(null);
  const [tagIds, setTagIds] = useState(new Set());
  const [best, setBest] = useState(false);
  const [toTag, setToTag] = useState(false);
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [sort, setSort] = useState('best');
  const [showSort, setShowSort] = useState(false);

  const [items, setItems] = useState([]);
  const [total, setTotal] = useState(0);
  const [toTagCount, setToTagCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [moreError, setMoreError] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState(new Set());

  const pageRef = useRef(1);
  const reqRef = useRef(0);

  useEffect(() => {
    const t = setTimeout(() => setQ(search.trim()), 300);
    return () => clearTimeout(t);
  }, [search]);

  const params = useMemo(() => ({
    type_id: typeId || undefined,
    tag_ids: tagIds.size ? [...tagIds].join(',') : undefined,
    best: best ? 1 : undefined,
    to_tag: toTag ? 1 : undefined,
    q: q || undefined,
    sort,
    limit: PAGE,
  }), [typeId, tagIds, best, toTag, q, sort]);

  const load = useCallback(async (page) => {
    const mine = ++reqRef.current;
    if (page === 1) setLoading(true); else setLoadingMore(true);
    setError('');
    setMoreError(false);
    try {
      const res = await api.galleryDesigns({ ...params, page });
      if (mine !== reqRef.current) return;
      const rows = res.data || [];
      pageRef.current = page;
      setItems((prev) => {
        if (page === 1) return rows;
        const seen = new Set(prev.map((d) => d.id));
        return [...prev, ...rows.filter((d) => !seen.has(d.id))];
      });
      setTotal(Number(res.total || 0));
      setToTagCount(Number(res.to_tag_count || 0));
    } catch (e) {
      if (mine !== reqRef.current) return;
      if (page === 1) {
        setItems([]);
        setError((e && e.message) || "We couldn't load the gallery. Check the connection and tap Try again.");
      } else {
        setMoreError(true);
      }
    } finally {
      if (mine === reqRef.current) { setLoading(false); setLoadingMore(false); setRefreshing(false); }
    }
  }, [params]);

  // Load page 1 on first mount and whenever a filter changes.
  useEffect(() => { load(1); }, [load]);
  // Coming back from a design keeps the list as it was, unless that screen changed something.
  useFocusEffect(useCallback(() => { if (takeGalleryDirty()) load(1); }, [load]));

  useEffect(() => {
    api.galleryTypes().then((r) => setTypes((r.data || []).filter((t) => t.is_active))).catch(() => {});
    api.galleryTags().then((r) => setTags(r.data || [])).catch(() => {});
  }, []);

  const tagGroups = useMemo(() => TAG_GROUP_ORDER
    .map((g) => ({ group: g, list: tags.filter((t) => t.tag_group === g) }))
    .filter((g) => g.list.length), [tags]);

  const filtered = !!(typeId || tagIds.size || best || toTag || q);

  const onEndReached = () => {
    if (loading || loadingMore || error || moreError || items.length >= total) return;
    load(pageRef.current + 1);
  };

  const exitSelect = () => { setSelectMode(false); setSelected(new Set()); };
  const startSelect = (id) => { setSelectMode(true); setSelected(new Set([id])); };

  const openDesign = (d) => navigation.navigate('GalleryDesign', { id: d.id, code: d.code });
  const onLong = (d) => {
    if (actions.length === 0) { openDesign(d); return; }
    if (selectMode) onTile(d); else startSelect(d.id);
  };
  const onTile = (d) => {
    if (!selectMode) { openDesign(d); return; }
    const next = toggleSelection(selected, d.id);
    setSelected(next);
    if (next.size === 0) setSelectMode(false);
  };

  // Stubs: Tasks 11 and 12 wire these.
  const onShare = () => {};
  const onMakeLink = () => {};
  const onShowCustomer = () => {};
  const onTag = () => {};
  const onSameDesign = () => {};
  const onArchive = () => {};

  const actions = [
    canSell && { key: 'share', label: 'Share', icon: 'share-outline', onPress: onShare },
    canSell && { key: 'link', label: 'Make link', icon: 'link-outline', onPress: onMakeLink },
    canSell && { key: 'show', label: 'Show customer', icon: 'tv-outline', onPress: onShowCustomer },
    canEdit && { key: 'tag', label: 'Tag', icon: 'pricetag-outline', onPress: onTag },
    canEdit && { key: 'same', label: 'Same design', icon: 'copy-outline', onPress: onSameDesign },
    canEdit && { key: 'archive', label: 'Archive', icon: 'archive-outline', onPress: onArchive },
  ].filter(Boolean);

  const renderItem = ({ item }) => {
    const on = selected.has(item.id);
    const thumb = mediaUrl(item.cover && (item.cover.thumb_url || item.cover.display_url));
    return (
      <TouchableOpacity
        onPress={() => onTile(item)}
        onLongPress={() => onLong(item)}
        accessibilityRole="button"
        accessibilityLabel={`Design ${item.code}${item.is_best ? ', best' : ''}`}
        style={[styles.tile, { width: colWidth, height: colWidth }, on && styles.tileOn]}
      >
        {thumb ? <Image source={{ uri: thumb }} style={styles.tileImg} resizeMode="cover" /> : <View style={[styles.tileImg, { backgroundColor: Colors.surfaceAlt }]} />}
        <View style={styles.codeBadge}><Text style={styles.codeText}>{item.code}</Text></View>
        {item.is_best ? <View style={styles.starBadge}><Ionicons name="star" size={14} color={Colors.warning} /></View> : null}
        <View style={styles.metaRow}>
          {item.has_video ? <Ionicons name="play-circle" size={16} color={Colors.white} /> : null}
          {Number(item.media_count) > 1 ? (
            <View style={styles.countBadge}><Ionicons name="images" size={12} color={Colors.white} /><Text style={styles.countText}>{item.media_count}</Text></View>
          ) : null}
        </View>
        {selectMode ? (
          <View style={[styles.check, on && styles.checkOn]}>
            {on ? <Ionicons name="checkmark" size={16} color={Colors.white} /> : null}
          </View>
        ) : null}
      </TouchableOpacity>
    );
  };

  const header = (
    <View>
      <View style={styles.searchRow}>
        <Ionicons name="search" size={20} color={Colors.textSecondary} />
        <TextInput
          value={search}
          onChangeText={setSearch}
          placeholder="Search by code or tag"
          placeholderTextColor={Colors.textSecondary}
          style={styles.searchInput}
          accessibilityLabel="Search designs"
          autoCorrect={false}
        />
        {search ? (
          <TouchableOpacity onPress={() => setSearch('')} accessibilityLabel="Clear search" hitSlop={10} style={styles.clearBtn}>
            <Ionicons name="close-circle" size={20} color={Colors.textSecondary} />
          </TouchableOpacity>
        ) : null}
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRow}>
        <Chip label="All" active={!typeId} onPress={() => setTypeId(null)} />
        {types.map((t) => <Chip key={t.id} label={t.name} active={typeId === t.id} onPress={() => setTypeId(typeId === t.id ? null : t.id)} />)}
      </ScrollView>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRow}>
        <Chip label="Best" icon="star" active={best} onPress={() => setBest(!best)} />
        {canEdit ? <Chip label={`To tag (${toTagCount})`} active={toTag} onPress={() => setToTag(!toTag)} /> : null}
        <Chip label={`Sort: ${(GALLERY_SORTS.find((s) => s.key === sort) || {}).label}`} icon="swap-vertical" active={showSort} onPress={() => setShowSort(!showSort)} />
      </ScrollView>
      {showSort ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRow}>
          {GALLERY_SORTS.map((s) => <Chip key={s.key} label={s.label} active={sort === s.key} onPress={() => { setSort(s.key); setShowSort(false); }} />)}
        </ScrollView>
      ) : null}
      {tagGroups.map((g) => (
        <View key={g.group} style={styles.tagGroup}>
          <Text style={styles.groupLabel}>{TAG_GROUP_LABELS[g.group]}</Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRowInner}>
            {g.list.map((t) => <Chip key={t.id} label={t.name} active={tagIds.has(t.id)} onPress={() => setTagIds(toggleSelection(tagIds, t.id))} />)}
          </ScrollView>
        </View>
      ))}
      <View style={styles.countRow}>
        <Text style={styles.countLabel}>{total} {total === 1 ? 'design' : 'designs'}</Text>
        {actions.length === 0 ? null : selectMode ? (
          <TouchableOpacity onPress={exitSelect} style={styles.selectBtn} accessibilityRole="button"><Text style={styles.selectBtnText}>Cancel</Text></TouchableOpacity>
        ) : (
          <TouchableOpacity onPress={() => setSelectMode(true)} style={styles.selectBtn} accessibilityRole="button"><Text style={styles.selectBtnText}>Select</Text></TouchableOpacity>
        )}
      </View>
    </View>
  );

  const empty = loading ? (
    <ActivityIndicator style={{ marginTop: Spacing.xl }} color={Colors.primary} size="large" />
  ) : error ? (
    <View style={styles.emptyBox}>
      <Text style={styles.emptyText}>{error}</Text>
      <TouchableOpacity onPress={() => load(1)} style={styles.retryBtn} accessibilityRole="button"><Text style={styles.retryText}>Try again</Text></TouchableOpacity>
    </View>
  ) : (
    <View style={styles.emptyBox}><Text style={styles.emptyText}>{filtered ? NO_MATCH_COPY : EMPTY_COPY}</Text></View>
  );

  return (
    <View style={styles.page}>
      <View style={styles.column}>
        <FlatList
          key={`cols-${cols}`}
          data={items}
          keyExtractor={(d) => String(d.id)}
          numColumns={cols}
          renderItem={renderItem}
          ListHeaderComponent={header}
          ListEmptyComponent={empty}
          ListFooterComponent={moreError ? (
            <View style={styles.emptyBox}>
              <Text style={styles.emptyText}>Couldn't load more. Check your internet.</Text>
              <TouchableOpacity onPress={() => load(pageRef.current + 1)} style={styles.retryBtn} accessibilityRole="button"><Text style={styles.retryText}>Try again</Text></TouchableOpacity>
            </View>
          ) : loadingMore ? <ActivityIndicator style={{ margin: Spacing.md }} color={Colors.primary} /> : null}
          refreshing={refreshing}
          onRefresh={() => { setRefreshing(true); load(1); }}
          columnWrapperStyle={{ gap: GAP, paddingHorizontal: Spacing.sm, marginBottom: GAP }}
          onEndReached={onEndReached}
          onEndReachedThreshold={0.5}
          contentContainerStyle={{ paddingBottom: selectMode ? 100 : Spacing.xl }}
          keyboardShouldPersistTaps="handled"
        />
        {selectMode ? (
          <View style={styles.actionBar}>
            <Text style={styles.selCount}>{selected.size} selected</Text>
            {selected.size === 0 ? <Text style={styles.selHint}>Tap designs to pick them.</Text> : (
              <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: Spacing.sm }}>
                {actions.map((a) => (
                  <TouchableOpacity key={a.key} onPress={a.onPress} accessibilityRole="button" style={styles.actionBtn}>
                    <Ionicons name={a.icon} size={22} color={Colors.primary} />
                    <Text style={styles.actionText}>{a.label}</Text>
                  </TouchableOpacity>
                ))}
              </ScrollView>
            )}
          </View>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: Colors.background, alignItems: 'center' },
  column: { flex: 1, width: '100%', maxWidth: MAX_WIDTH },
  searchRow: {
    flexDirection: 'row', alignItems: 'center', margin: Spacing.sm, paddingHorizontal: Spacing.md, minHeight: 48,
    backgroundColor: Colors.surface, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border,
  },
  searchInput: { flex: 1, fontSize: FontSize.md, color: Colors.text, paddingVertical: Spacing.sm, marginLeft: Spacing.sm, minHeight: 44 },
  clearBtn: { minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  chipRow: { paddingHorizontal: Spacing.sm, paddingVertical: Spacing.xs, gap: Spacing.sm },
  chipRowInner: { paddingRight: Spacing.sm, gap: Spacing.sm },
  tagGroup: { paddingHorizontal: Spacing.sm, paddingVertical: Spacing.xs },
  groupLabel: { fontSize: FontSize.sm, fontWeight: '600', color: Colors.textSecondary, marginBottom: Spacing.xs },
  chip: {
    flexDirection: 'row', alignItems: 'center', minHeight: 44, paddingHorizontal: Spacing.md,
    borderRadius: BorderRadius.full, backgroundColor: Colors.surface, borderWidth: 1, borderColor: Colors.border,
  },
  chipOn: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  chipText: { fontSize: FontSize.md, color: Colors.text, fontWeight: '500' },
  chipTextOn: { color: Colors.white },
  countRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: Spacing.md, paddingVertical: Spacing.xs },
  countLabel: { fontSize: FontSize.sm, color: Colors.textSecondary },
  selectBtn: { minHeight: 44, minWidth: 64, alignItems: 'center', justifyContent: 'center', paddingHorizontal: Spacing.md },
  selectBtnText: { fontSize: FontSize.md, fontWeight: '600', color: Colors.primary },
  tile: { borderRadius: BorderRadius.sm, overflow: 'hidden', backgroundColor: Colors.surfaceAlt, borderWidth: 2, borderColor: Colors.transparent },
  tileOn: { borderColor: Colors.primary },
  tileImg: { width: '100%', height: '100%' },
  codeBadge: { position: 'absolute', left: 4, bottom: 4, backgroundColor: 'rgba(0,0,0,0.65)', borderRadius: BorderRadius.sm, paddingHorizontal: 6, paddingVertical: 2 },
  codeText: { color: Colors.white, fontSize: FontSize.xs, fontWeight: '700' },
  starBadge: { position: 'absolute', right: 4, top: 4, backgroundColor: 'rgba(255,255,255,0.9)', borderRadius: BorderRadius.full, padding: 3 },
  metaRow: { position: 'absolute', right: 4, bottom: 4, flexDirection: 'row', alignItems: 'center', gap: 4 },
  countBadge: { flexDirection: 'row', alignItems: 'center', backgroundColor: 'rgba(0,0,0,0.65)', borderRadius: BorderRadius.sm, paddingHorizontal: 5, paddingVertical: 2, gap: 2 },
  countText: { color: Colors.white, fontSize: FontSize.xs, fontWeight: '700' },
  check: { position: 'absolute', left: 4, top: 4, width: 24, height: 24, borderRadius: 12, borderWidth: 2, borderColor: Colors.white, backgroundColor: 'rgba(0,0,0,0.3)', alignItems: 'center', justifyContent: 'center' },
  checkOn: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  emptyBox: { padding: Spacing.xl, alignItems: 'center' },
  emptyText: { fontSize: FontSize.md, color: Colors.textSecondary, textAlign: 'center' },
  retryBtn: { marginTop: Spacing.md, minHeight: 48, paddingHorizontal: Spacing.lg, borderRadius: BorderRadius.md, backgroundColor: Colors.primary, alignItems: 'center', justifyContent: 'center' },
  retryText: { color: Colors.white, fontSize: FontSize.md, fontWeight: '600' },
  actionBar: {
    position: 'absolute', left: 0, right: 0, bottom: 0, backgroundColor: Colors.surface, borderTopWidth: 1, borderTopColor: Colors.border,
    paddingHorizontal: Spacing.md, paddingVertical: Spacing.sm,
  },
  selCount: { fontSize: FontSize.sm, fontWeight: '600', color: Colors.text, marginBottom: Spacing.xs },
  selHint: { fontSize: FontSize.md, color: Colors.textSecondary, minHeight: 48 },
  actionBtn: { minWidth: 88, minHeight: 56, alignItems: 'center', justifyContent: 'center', paddingHorizontal: Spacing.sm, borderRadius: BorderRadius.md, backgroundColor: Colors.primaryGlow },
  actionText: { fontSize: FontSize.sm, fontWeight: '600', color: Colors.primary, marginTop: 2 },
});
