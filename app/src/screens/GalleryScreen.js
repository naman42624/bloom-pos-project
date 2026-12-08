import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  View, Text, StyleSheet, FlatList, TouchableOpacity, TextInput, ScrollView,
  ActivityIndicator, Image, useWindowDimensions, Modal, Platform,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect } from '@react-navigation/native';
import api, { getApiOrigin } from '../services/api';
import { useAuth } from '../context/AuthContext';
import { showConfirm, appAlert, showAlert } from '../utils/alert';
import GalleryLinkSheet from '../components/GalleryLinkSheet';
import ShareReadySheet from '../components/ShareReadySheet';
import { prepareWebByIds, shareNativeByIds, buildShowItems } from '../utils/galleryShare';
import { titleFromView } from '../utils/galleryLinks';
import { Colors, FontSize, Spacing, BorderRadius } from '../constants/theme';
import {
  canEditGallery, canSellGallery, gridColumns, toggleSelection, mediaUrl,
  GALLERY_SORTS, takeGalleryDirty, markGalleryDirty, TAG_GROUP_LABELS, TAG_GROUP_ORDER, EMPTY_COPY, NO_MATCH_COPY,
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

export default function GalleryScreen({ navigation, route }) {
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

  const [tagSheet, setTagSheet] = useState(false);
  const [pickedTags, setPickedTags] = useState(new Set());
  const [newTagGroup, setNewTagGroup] = useState(null);
  const [newTagName, setNewTagName] = useState('');
  const [sheetError, setSheetError] = useState('');
  const [applying, setApplying] = useState(false);
  const busyRef = useRef(false);

  const pageRef = useRef(1);
  const reqRef = useRef(0);

  // "Tag them now" from the Upload screen opens the To tag filter (owner and manager only).
  const toTagParam = route && route.params && route.params.toTag;
  useEffect(() => {
    if (toTagParam && canEdit) setToTag(true);
  }, [toTagParam, canEdit]);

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

  const [linkSheet, setLinkSheet] = useState(false);
  const [working, setWorking] = useState('');

  const [ready, setReady] = useState(null);

  const onShare = async () => {
    if (busyRef.current || selected.size === 0) return;
    busyRef.current = true;
    setWorking('Getting photos ready…');
    try {
      if (Platform.OS === 'web') {
        const r = await prepareWebByIds(api, [...selected], getApiOrigin());
        if (r.items.length === 0) showAlert('Nothing to share', 'These designs have no photo yet.');
        else setReady(r);
      } else {
        const r = await shareNativeByIds(api, [...selected], getApiOrigin(), (i, n) => setWorking(`Share ${i} of ${n}`));
        if (r.empty) showAlert('Nothing to share', 'These designs have no photo yet.');
        else if (!r.cancelled) exitSelect();
      }
    } catch (e) {
      showAlert("Couldn't get the photos ready", 'Check the connection and tap Share again.');
    } finally {
      busyRef.current = false;
      setWorking('');
    }
  };

  const onMakeLink = () => setLinkSheet(true);

  const onShowCustomer = async () => {
    if (busyRef.current || selected.size === 0) return;
    busyRef.current = true;
    setWorking('Opening...');
    try {
      const rows = items.filter((d) => selected.has(d.id));
      const shown = await buildShowItems(api, rows);
      if (shown.length === 0) { showAlert('Nothing to show', 'These designs have no photo yet.'); return; }
      navigation.navigate('GalleryShow', { items: shown });
    } catch (e) {
      showAlert("Couldn't open", (e && e.message) || 'Check the connection and try again.');
    } finally {
      busyRef.current = false;
      setWorking('');
    }
  };

  const typeName = (types.find((t) => t.id === typeId) || {}).name;
  const tagNames = tags.filter((t) => tagIds.has(t.id)).map((t) => t.name);
  const linkView = {
    filter: {
      type_id: typeId || undefined,
      tag_ids: tagIds.size ? [...tagIds].join(',') : undefined,
      best: best ? 1 : undefined,
      to_tag: toTag ? 1 : undefined,
      q: q || undefined,
    },
    sort,
    total,
    title: filtered ? titleFromView(typeName, tagNames, total) : `${total} designs`,
  };
  const selectedIds = () => [...selected];

  const afterAction = () => {
    markGalleryDirty();
    exitSelect();
    load(1);
  };

  const openTagSheet = () => {
    if (selected.size === 0) return;
    setPickedTags(new Set());
    setNewTagGroup(null);
    setNewTagName('');
    setSheetError('');
    setTagSheet(true);
  };

  const closeTagSheet = () => { if (!applying) setTagSheet(false); };

  const addNewTag = async () => {
    const name = newTagName.trim();
    if (!name || !newTagGroup || busyRef.current) return;
    busyRef.current = true;
    setSheetError('');
    try {
      const res = await api.galleryCreateTag({ tag_group: newTagGroup, name });
      const tag = res.data;
      if (tag) {
        setTags((prev) => (prev.some((t) => t.id === tag.id) ? prev : [...prev, tag]));
        setPickedTags((prev) => new Set(prev).add(tag.id));
      }
      setNewTagGroup(null);
      setNewTagName('');
    } catch (e) {
      setSheetError((e && e.message) || "Couldn't add that tag. Please try again.");
    } finally {
      busyRef.current = false;
    }
  };

  const applyTags = async () => {
    if (pickedTags.size === 0 || busyRef.current) return;
    busyRef.current = true;
    setApplying(true);
    setSheetError('');
    try {
      await api.galleryBulk({ design_ids: selectedIds(), add_tag_ids: [...pickedTags], remove_tag_ids: [] });
      setTagSheet(false);
      afterAction();
    } catch (e) {
      setSheetError((e && e.message) || "Couldn't add the tags. Check the connection and tap Apply again.");
    } finally {
      busyRef.current = false;
      setApplying(false);
    }
  };

  const onTag = () => openTagSheet();

  const onSameDesign = () => {
    if (selected.size < 2) return;
    const rows = items.filter((d) => selected.has(d.id));
    const kept = rows.reduce((a, b) => (b.id < a.id ? b : a), rows[0]);
    const ids = selectedIds();
    showConfirm(
      'Same design?',
      `Put these ${ids.length} photos together as one design? It keeps code ${kept ? kept.code : 'the oldest one'}.`,
      async () => {
        if (busyRef.current) return;
        busyRef.current = true;
        try {
          await api.galleryMerge(ids);
          afterAction();
        } catch (e) {
          appAlert("Couldn't put them together", (e && e.message) || 'Please try again.');
        } finally {
          busyRef.current = false;
        }
      },
      { confirmLabel: 'Put together' },
    );
  };

  const onArchive = () => {
    const ids = selectedIds();
    if (ids.length === 0) return;
    showConfirm(
      `Archive ${ids.length} ${ids.length === 1 ? 'design' : 'designs'}?`,
      'They stop showing in the gallery and in links.',
      async () => {
        if (busyRef.current) return;
        busyRef.current = true;
        try {
          await api.galleryBulk({ design_ids: ids, archive: true });
          afterAction();
        } catch (e) {
          appAlert("Couldn't archive", (e && e.message) || 'Please try again.');
        } finally {
          busyRef.current = false;
        }
      },
      { confirmLabel: 'Archive', destructive: true },
    );
  };

  const actions = [
    canSell && { key: 'share', label: 'Share', icon: 'share-outline', onPress: onShare },
    canSell && { key: 'link', label: 'Make link', icon: 'link-outline', onPress: onMakeLink },
    canSell && { key: 'show', label: 'Show customer', icon: 'tv-outline', onPress: onShowCustomer },
    canEdit && { key: 'tag', label: 'Tag', icon: 'pricetag-outline', onPress: onTag },
    canEdit && selected.size >= 2 && { key: 'same', label: 'Same design', icon: 'copy-outline', onPress: onSameDesign },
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
      {canSell ? (
        <TouchableOpacity onPress={() => navigation.navigate('GalleryUpload')} accessibilityRole="button" style={styles.uploadBtn}>
          <Ionicons name="cloud-upload-outline" size={22} color={Colors.white} />
          <Text style={styles.uploadText}>Upload photos</Text>
        </TouchableOpacity>
      ) : null}
      {canSell ? (
        <View style={styles.linkRow}>
          <TouchableOpacity onPress={() => navigation.navigate('GalleryLinks')} accessibilityRole="button" style={styles.linkBtn}>
            <Ionicons name="link-outline" size={20} color={Colors.primary} />
            <Text style={styles.linkBtnText}>Links</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={() => { if (total > 0) { setSelected(new Set()); setSelectMode(false); setLinkSheet(true); } }} disabled={total === 0} accessibilityRole="button" style={[styles.linkBtn, total === 0 && styles.disabled]}>
            <Ionicons name="add-circle-outline" size={20} color={Colors.primary} />
            <Text style={styles.linkBtnText}>New link for this view</Text>
          </TouchableOpacity>
        </View>
      ) : null}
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

      <ShareReadySheet ready={ready} onClose={() => setReady(null)} onSent={exitSelect} />
      <GalleryLinkSheet visible={linkSheet} onClose={() => setLinkSheet(false)} selectedIds={[...selected]} view={linkView} />
      {working ? (
        <View style={styles.working} pointerEvents="none"><ActivityIndicator color={Colors.white} /><Text style={styles.workingText}>{working}</Text></View>
      ) : null}

      <Modal visible={tagSheet} transparent animationType="slide" onRequestClose={closeTagSheet}>
        <View style={styles.sheetBack}>
          <TouchableOpacity style={{ flex: 1 }} activeOpacity={1} onPress={closeTagSheet} accessibilityLabel="Close" />
          <View style={styles.sheet}>
            <Text style={styles.sheetTitle}>Add tags to {selected.size} {selected.size === 1 ? 'design' : 'designs'}</Text>
            <ScrollView style={{ maxHeight: 420 }} keyboardShouldPersistTaps="handled">
              {TAG_GROUP_ORDER.map((g) => {
                const list = tags.filter((t) => t.tag_group === g);
                return (
                  <View key={g} style={styles.sheetGroup}>
                    <Text style={styles.groupLabel}>{TAG_GROUP_LABELS[g]}</Text>
                    <View style={styles.sheetChips}>
                      {list.map((t) => <Chip key={t.id} label={t.name} active={pickedTags.has(t.id)} onPress={() => setPickedTags(toggleSelection(pickedTags, t.id))} />)}
                      {newTagGroup === g ? null : <Chip label="+ New tag" onPress={() => { setNewTagGroup(g); setNewTagName(''); setSheetError(''); }} />}
                    </View>
                    {newTagGroup === g ? (
                      <View style={styles.newTagRow}>
                        <TextInput
                          value={newTagName}
                          onChangeText={setNewTagName}
                          placeholder={`New ${TAG_GROUP_LABELS[g].toLowerCase()} tag`}
                          placeholderTextColor={Colors.textSecondary}
                          style={styles.newTagInput}
                          autoFocus
                          maxLength={40}
                          onSubmitEditing={addNewTag}
                          accessibilityLabel="New tag name"
                        />
                        <TouchableOpacity onPress={addNewTag} disabled={!newTagName.trim()} accessibilityRole="button" style={[styles.newTagAdd, !newTagName.trim() && styles.disabled]}>
                          <Text style={styles.newTagAddText}>Add</Text>
                        </TouchableOpacity>
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </ScrollView>
            {sheetError ? <Text style={styles.sheetError}>{sheetError}</Text> : null}
            <TouchableOpacity onPress={applyTags} disabled={pickedTags.size === 0 || applying} accessibilityRole="button" accessibilityState={{ disabled: pickedTags.size === 0 || applying }} style={[styles.applyBtn, (pickedTags.size === 0 || applying) && styles.disabled]}>
              {applying ? <ActivityIndicator color={Colors.white} /> : <Text style={styles.applyText}>Apply</Text>}
            </TouchableOpacity>
            <TouchableOpacity onPress={closeTagSheet} accessibilityRole="button" style={styles.cancelBtn}><Text style={styles.selectBtnText}>Cancel</Text></TouchableOpacity>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  uploadBtn: { flexDirection: 'row', gap: Spacing.sm, minHeight: 52, margin: Spacing.sm, marginBottom: 0, borderRadius: BorderRadius.md, backgroundColor: Colors.primary, alignItems: 'center', justifyContent: 'center' },
  uploadText: { color: Colors.white, fontSize: FontSize.md, fontWeight: '700' },
  linkRow: { flexDirection: 'row', gap: Spacing.sm, paddingHorizontal: Spacing.sm, marginBottom: Spacing.sm, flexWrap: 'wrap' },
  linkBtn: { flex: 1, minHeight: 48, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: Spacing.xs, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.primary, paddingHorizontal: Spacing.sm },
  linkBtnText: { fontSize: FontSize.md, fontWeight: '600', color: Colors.primary },
  working: { position: 'absolute', bottom: Spacing.xl, alignSelf: 'center', flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, backgroundColor: 'rgba(0,0,0,0.8)', paddingHorizontal: Spacing.lg, paddingVertical: Spacing.md, borderRadius: BorderRadius.full },
  workingText: { color: Colors.white, fontSize: FontSize.md, fontWeight: '600' },
  sheetBack: { flex: 1, backgroundColor: 'rgba(0,0,0,0.4)', alignItems: 'center' },
  sheet: { width: '100%', maxWidth: MAX_WIDTH, backgroundColor: Colors.surface, borderTopLeftRadius: BorderRadius.lg, borderTopRightRadius: BorderRadius.lg, padding: Spacing.md },
  sheetTitle: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text, marginBottom: Spacing.sm },
  sheetGroup: { marginBottom: Spacing.sm },
  sheetChips: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.sm },
  newTagRow: { flexDirection: 'row', gap: Spacing.sm, marginTop: Spacing.sm },
  newTagInput: { flex: 1, minHeight: 48, borderWidth: 1, borderColor: Colors.border, borderRadius: BorderRadius.md, paddingHorizontal: Spacing.md, fontSize: FontSize.md, color: Colors.text },
  newTagAdd: { minHeight: 48, minWidth: 72, borderRadius: BorderRadius.md, backgroundColor: Colors.primaryGlow, alignItems: 'center', justifyContent: 'center' },
  newTagAddText: { fontSize: FontSize.md, fontWeight: '600', color: Colors.primary },
  sheetError: { color: Colors.danger, fontSize: FontSize.sm, marginTop: Spacing.sm },
  applyBtn: { minHeight: 52, borderRadius: BorderRadius.md, backgroundColor: Colors.primary, alignItems: 'center', justifyContent: 'center', marginTop: Spacing.sm },
  applyText: { color: Colors.white, fontSize: FontSize.md, fontWeight: '700' },
  cancelBtn: { minHeight: 48, alignItems: 'center', justifyContent: 'center' },
  disabled: { opacity: 0.5 },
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
