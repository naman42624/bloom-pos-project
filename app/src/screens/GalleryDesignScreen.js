import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  View, Text, StyleSheet, FlatList, TouchableOpacity, ScrollView, ActivityIndicator, Image,
  Linking, Platform, useWindowDimensions, TextInput,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect } from '@react-navigation/native';
import api, { getApiOrigin } from '../services/api';
import { useAuth } from '../context/AuthContext';
import { Colors, FontSize, Spacing, BorderRadius } from '../constants/theme';
import {
  canEditGallery, canSellGallery, markGalleryDirty, mediaUrl, formatPriceGuide, TAG_GROUP_LABELS,
  designEditForm, designEditBody, deletePhotoConfirm, deleteForeverConfirm, freedCopy, photoFreedCopy,
  createLinkRefresher, shareEmptyCopy,
} from '../utils/gallery';
import { showAlert, showConfirm } from '../utils/alert';
import useSubmitGuard from '../hooks/useSubmitGuard';
import ShareReadySheet from '../components/ShareReadySheet';
import GalleryTagSheet from '../components/GalleryTagSheet';
import GalleryLinkSheet from '../components/GalleryLinkSheet';
import VideoUnavailable from '../components/VideoUnavailable';
import useGalleryCaptureGuard from '../hooks/useGalleryCaptureGuard';
import { prepareWebByIds, shareNativeByIds } from '../utils/galleryShare';

const MAX_WIDTH = 800;

function dayLabel(d) {
  const dt = new Date(d);
  if (Number.isNaN(dt.getTime())) return '';
  return dt.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
}

// Picture links come from the API as they are (signed, about 10 minutes);
// onImageError asks the screen for fresh ones when one stops loading.
function Slide({ item, size, onImageError }) {
  const poster = mediaUrl(item.poster_url || item.display_url);
  if (item.kind === 'video' && !item.video_url) {
    return <VideoUnavailable poster={poster} style={{ width: size, height: size }} onPosterError={onImageError} />;
  }
  if (item.kind === 'video') {
    const src = mediaUrl(item.video_url);
    if (Platform.OS === 'web') {
      return (
        <View style={{ width: size, height: size, backgroundColor: Colors.black }}>
          {React.createElement('video', {
            src, poster, controls: true, playsInline: true, preload: 'metadata', onError: onImageError,
            style: { width: '100%', height: '100%', objectFit: 'contain' },
          })}
        </View>
      );
    }
    return (
      <TouchableOpacity
        onPress={() => src && Linking.openURL(src)}
        accessibilityRole="button"
        accessibilityLabel="Play video"
        style={{ width: size, height: size, backgroundColor: Colors.black, alignItems: 'center', justifyContent: 'center' }}
      >
        {poster ? <Image source={{ uri: poster }} style={StyleSheet.absoluteFill} resizeMode="contain" onError={onImageError} /> : null}
        <Ionicons name="play-circle" size={72} color={Colors.white} />
      </TouchableOpacity>
    );
  }
  return (
    <View style={{ width: size, height: size, backgroundColor: Colors.surfaceAlt }}>
      <Image source={{ uri: mediaUrl(item.display_url) }} style={{ width: '100%', height: '100%' }} resizeMode="contain" onError={onImageError} />
    </View>
  );
}

export default function GalleryDesignScreen({ navigation, route }) {
  const { user } = useAuth();
  const role = user && user.role;
  const canEdit = canEditGallery(role);
  const canSell = canSellGallery(role);
  const isOwner = role === 'owner';
  const guard = useSubmitGuard();
  const { width } = useWindowDimensions();
  const size = Math.min(width, MAX_WIDTH);
  const idOrCode = route.params && (route.params.id || route.params.code);

  const [design, setDesign] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [index, setIndex] = useState(0);
  const [busy, setBusy] = useState(false);
  const listRef = useRef(null);

  // Edit block (owner and manager). Taps (Best, type, tags, cover) save at once;
  // the typed fields (title, price guide) save with one Save button.
  const [form, setForm] = useState(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState('');
  const [savedNote, setSavedNote] = useState('');
  const [editError, setEditError] = useState('');
  const [types, setTypes] = useState([]);
  const [allTags, setAllTags] = useState([]);
  const [tagSheet, setTagSheet] = useState(false);
  const [linkSheet, setLinkSheet] = useState(false);
  const designRef = useRef(null);
  const formRef = useRef(null);
  formRef.current = form;

  // A typed change not saved yet survives a reload (e.g. coming back to the screen).
  const formDirty = (f, d) => !!(f && d && Object.keys(designEditBody(f, d)).length);
  const showDesign = (data) => {
    const keepTyping = formDirty(formRef.current, designRef.current);
    designRef.current = data;
    setDesign(data);
    if (!keepTyping) setForm(designEditForm(data));
  };

  const refresherRef = useRef(null);
  // quiet: fresh picture links only (a link ran out while the screen was
  // open). A failed quiet reload keeps the working screen, never the error view.
  const load = useCallback(async (quiet) => {
    if (!quiet) setError('');
    try {
      const res = await api.galleryDesign(idOrCode);
      if (refresherRef.current) refresherRef.current.markLoaded();
      showDesign(res.data);
      setIndex((i) => Math.min(i, Math.max(0, (res.data.media || []).length - 1)));
      navigation.setOptions({ title: res.data.code });
    } catch (e) {
      if (quiet) return;
      setError((e && e.message) || "We couldn't open this design. Check the connection and tap Try again.");
    } finally {
      if (!quiet) setLoading(false);
    }
  }, [idOrCode, navigation]);

  useFocusEffect(useCallback(() => { load(); }, [load]));

  // A picture link ran out while the screen was open: fetch fresh links.
  const loadRef = useRef(load);
  loadRef.current = load;
  if (!refresherRef.current) refresherRef.current = createLinkRefresher({ refresh: () => loadRef.current(true) });
  const onImageError = useCallback(() => { refresherRef.current.onImageError(); }, []);

  // Android: no screenshots here. iPhone: a screenshot goes in the owner's view log.
  useGalleryCaptureGuard(design ? design.id : null);

  useEffect(() => {
    if (!canEdit) return;
    api.galleryTypes().then((r) => setTypes((r.data || []).filter((t) => t.is_active))).catch(() => {});
    api.galleryTags().then((r) => setAllTags(r.data || [])).catch(() => {});
  }, [canEdit]);

  const unsaved = canEdit && design && !design.archived && formDirty(form, design);
  const unsavedRef = useRef(false);
  unsavedRef.current = unsaved;
  const leavingRef = useRef(false);
  useEffect(() => {
    const unsub = navigation.addListener('beforeRemove', (e) => {
      if (!unsavedRef.current || leavingRef.current) return;
      e.preventDefault();
      showConfirm(
        'Leave without saving?',
        'Your changes to the title or price guide are not saved yet.',
        () => { leavingRef.current = true; navigation.dispatch(e.data.action); },
        { confirmLabel: 'Leave', cancelLabel: 'Stay', destructive: true },
      );
    });
    return unsub;
  }, [navigation]);

  // One instant edit (Best, type, tag, cover): saves, marks the grid to reload, shows the server's copy on failure.
  const quickEdit = (fn) => guard(async () => {
    setBusy(true);
    setEditError('');
    try {
      const res = await fn();
      markGalleryDirty();
      if (res && res.data && res.data.code) showDesign(res.data); else await load();
    } catch (e) {
      setEditError((e && e.message) || "Couldn't save that. Check the connection and tap again.");
    } finally { setBusy(false); }
  });
  const toggleBest = quickEdit(() => api.galleryUpdate(design.id, { is_best: !design.is_best }));
  const setType = (typeId) => quickEdit(() => api.galleryUpdate(design.id, { type_id: typeId }))();
  const removeTag = (tag) => quickEdit(() => api.galleryBulk({ design_ids: [design.id], add_tag_ids: [], remove_tag_ids: [tag.id] }))();
  const makeCover = (mediaId) => quickEdit(async () => {
    await api.gallerySetCover(design.id, mediaId);
    setIndex(0);
    if (listRef.current) listRef.current.scrollToOffset({ offset: 0, animated: false });
    return null;
  })();
  const addTags = async (ids) => {
    await api.galleryBulk({ design_ids: [design.id], add_tag_ids: ids, remove_tag_ids: [] });
    markGalleryDirty();
    setTagSheet(false);
    await load();
  };

  const saveForm = guard(async () => {
    const body = designEditBody(form, design);
    if (!Object.keys(body).length) return;
    setSaving(true);
    setFormError('');
    setSavedNote('');
    try {
      const res = await api.galleryUpdate(design.id, body);
      markGalleryDirty();
      designRef.current = res.data;
      setDesign(res.data);
      setForm(designEditForm(res.data));
      setSavedNote('Saved');
    } catch (e) {
      setFormError((e && e.message) || "Couldn't save. Check the connection and tap Save again.");
    } finally { setSaving(false); }
  });
  const setField = (k) => (v) => { setSavedNote(''); setForm((f) => ({ ...f, [k]: v })); };

  const bringBack = guard(async () => {
    setBusy(true);
    setEditError('');
    try {
      const res = await api.galleryUnarchive(design.id);
      markGalleryDirty();
      showDesign(res.data);
    } catch (e) {
      setEditError((e && e.message) || "Couldn't bring it back. Check the connection and tap Bring back again.");
    } finally { setBusy(false); }
  });

  // Quick Checkout lives in the POS tab, which the same roles that can sell
  // from the gallery have. Phone & online opens with this design as the line.
  const onUseInOrder = () => {
    if (!design) return;
    navigation.navigate('POS', {
      screen: 'QuickCheckout',
      params: {
        newOnlineOrder: Date.now(),
        prefillDesign: { id: design.id, code: design.code, type_name: (design.type && design.type.name) || '' },
      },
      pop: true,
    });
  };

  const [ready, setReady] = useState(null);
  const onShare = guard(async () => {
    setBusy(true);
    try {
      if (Platform.OS === 'web') {
        const r = await prepareWebByIds(api, [design.id], getApiOrigin());
        if (r.items.length === 0) {
          const c = shareEmptyCopy({ videoUnavailable: r.videoUnavailable });
          showAlert(c.title, c.message);
        } else setReady(r);
      } else {
        const r = await shareNativeByIds(api, [design.id], getApiOrigin());
        if (r.empty) {
          const c = shareEmptyCopy({ videoUnavailable: r.videoUnavailable });
          showAlert(c.title, c.message);
        }
      }
    } catch (e) {
      showAlert("Couldn't get the photo ready", 'Check the connection and tap Share again.');
    } finally { setBusy(false); }
  });

  // Only the design id goes to the customer screen. It fetches watermarked pictures itself.
  const onShowCustomer = () => {
    if ((design.media || []).length === 0) { showAlert('Nothing to show', 'This design has no photo yet.'); return; }
    navigation.navigate('GalleryShow', { designIds: [design.id] });
  };

  const media = design ? (design.media || []) : [];
  const current = media[index];
  const near = canEdit && current && current.near_duplicate;

  const keepBoth = guard(async () => {
    setBusy(true);
    try {
      await api.galleryKeepMedia(current.id);
      markGalleryDirty();
      await load();
    } catch (e) {
      showAlert('Could not keep both', (e && e.message) || 'Please try again.');
    } finally { setBusy(false); }
  });

  const removeThis = () => {
    showConfirm('Remove this photo?', `It looks like ${near.code}. This photo will be deleted.`, guard(async () => {
      setBusy(true);
      try {
        const res = await api.galleryDeleteMedia(current.id);
        markGalleryDirty();
        if (res && res.data && res.data.design_archived) { navigation.goBack(); return; }
        await load();
      } catch (e) {
        showAlert('Could not remove the photo', (e && e.message) || 'Please try again.');
      } finally { setBusy(false); }
    }), { confirmLabel: 'Remove', destructive: true });
  };

  const deletePhoto = () => {
    const c = deletePhotoConfirm(design.code, (design.media || []).length === 1);
    showConfirm(c.title, c.message, guard(async () => {
      setBusy(true);
      try {
        const res = await api.galleryDeleteMedia(current.id);
        markGalleryDirty();
        showAlert('Deleted', photoFreedCopy(res && res.data && res.data.bytes_freed));
        if (res && res.data && res.data.design_deleted) { navigation.goBack(); return; }
        setIndex(0);
        await load();
      } catch (e) {
        showAlert('Could not delete the photo', (e && e.message) || 'Please try again.');
      } finally { setBusy(false); }
    }), { confirmLabel: 'Delete for good', destructive: true });
  };

  const deleteForever = () => {
    const c = deleteForeverConfirm(1, design.code);
    showConfirm(c.title, c.message, guard(async () => {
      setBusy(true);
      try {
        const res = await api.galleryDeleteForever([design.id]);
        markGalleryDirty();
        const d = (res && res.data) || {};
        showAlert('Deleted', freedCopy(d.deleted || 1, d.bytes_freed));
        navigation.goBack();
      } catch (e) {
        showAlert('Could not delete', (e && e.message) || 'Please try again.');
      } finally { setBusy(false); }
    }), { confirmLabel: 'Delete for good', destructive: true });
  };

  if (loading) return <View style={styles.center}><ActivityIndicator size="large" color={Colors.primary} /></View>;
  if (error || !design) {
    return (
      <View style={styles.center}>
        <Text style={styles.msg}>{error || "We couldn't open this design."}</Text>
        <TouchableOpacity onPress={() => { setLoading(true); load(); }} style={styles.primaryBtn} accessibilityRole="button">
          <Text style={styles.primaryText}>Try again</Text>
        </TouchableOpacity>
      </View>
    );
  }

  const editable = canEdit && !design.archived;
  const guide = design.price ? formatPriceGuide({ min: design.price.min, max: design.price.max }) : '';
  const sold = design.price ? design.price.last_sold || [] : [];
  const tagGroups = Object.keys(TAG_GROUP_LABELS)
    .map((g) => ({ g, list: design.tags.filter((t) => t.tag_group === g) }))
    .filter((x) => x.list.length);

  return (
    <View style={styles.page}>
      <ShareReadySheet ready={ready} onClose={() => setReady(null)} />
      <GalleryLinkSheet visible={linkSheet} onClose={() => setLinkSheet(false)} selectedIds={[design.id]} view={null} defaultTitle={design.code} />
      <GalleryTagSheet
        visible={tagSheet}
        onClose={() => setTagSheet(false)}
        title={`Add tags to ${design.code}`}
        tags={allTags.filter((t) => !design.tags.some((x) => x.id === t.id))}
        onApply={addTags}
        onTagCreated={(tag) => setAllTags((prev) => (prev.some((t) => t.id === tag.id) ? prev : [...prev, tag]))}
      />
      <ScrollView style={styles.column} contentContainerStyle={{ paddingBottom: Spacing.xl }}>
        {design.resolved_from ? (
          <View style={styles.infoBanner}>
            <Ionicons name="information-circle" size={20} color={Colors.info} />
            <Text style={styles.infoText}>{design.resolved_from} is now part of {design.code}</Text>
          </View>
        ) : null}

        <FlatList
          ref={listRef}
          data={media}
          horizontal
          pagingEnabled
          showsHorizontalScrollIndicator={false}
          keyExtractor={(m) => String(m.id)}
          renderItem={({ item }) => <Slide item={item} size={size} onImageError={onImageError} />}
          onMomentumScrollEnd={(e) => setIndex(Math.round(e.nativeEvent.contentOffset.x / size))}
          getItemLayout={(_d, i) => ({ length: size, offset: size * i, index: i })}
          style={{ height: size }}
        />
        {media.length > 1 ? (
          <View style={styles.dots} accessibilityLabel={`Photo ${index + 1} of ${media.length}`}>
            {media.map((m, i) => (
              <TouchableOpacity
                key={m.id}
                onPress={() => { setIndex(i); listRef.current && listRef.current.scrollToIndex({ index: i, animated: true }); }}
                hitSlop={{ top: 12, bottom: 12, left: 6, right: 6 }}
                accessibilityLabel={`Show photo ${i + 1}`}
              >
                <View style={[styles.dot, i === index && styles.dotOn]} />
              </TouchableOpacity>
            ))}
          </View>
        ) : null}

        <View style={styles.body}>
          <View style={styles.titleRow}>
            <Text style={styles.code}>{design.code}</Text>
            {design.is_best ? <View style={styles.bestChip}><Ionicons name="star" size={16} color={Colors.warning} /><Text style={styles.bestText}>Best</Text></View> : null}
          </View>
          {design.type ? <Text style={styles.sub}>{design.type.name}{design.title ? ` · ${design.title}` : ''}</Text> : null}
          {design.merged_codes && design.merged_codes.length ? (
            <Text style={styles.sub}>Also known as {design.merged_codes.join(', ')}</Text>
          ) : null}

          {near ? (
            <View style={styles.nearBox}>
              <Text style={styles.nearTitle}>Looks like {near.code}</Text>
              <Text style={styles.nearSub}>This photo is very close to one already in the gallery.</Text>
              {canEdit ? (
                <View style={styles.nearBtns}>
                  <TouchableOpacity onPress={keepBoth} disabled={busy} accessibilityRole="button" style={[styles.nearBtn, busy && styles.disabled]}>
                    <Text style={styles.nearBtnText}>Keep both</Text>
                  </TouchableOpacity>
                  <TouchableOpacity onPress={removeThis} disabled={busy} accessibilityRole="button" style={[styles.nearBtn, styles.nearBtnDanger, busy && styles.disabled]}>
                    <Text style={[styles.nearBtnText, { color: Colors.white }]}>Remove this one</Text>
                  </TouchableOpacity>
                </View>
              ) : null}
            </View>
          ) : null}

          {isOwner && current ? (
            <TouchableOpacity onPress={deletePhoto} disabled={busy} accessibilityRole="button" accessibilityLabel="Delete photo" style={[styles.deletePhotoBtn, busy && styles.disabled]}>
              <Ionicons name="trash-outline" size={20} color={Colors.error} />
              <Text style={styles.deletePhotoText}>Delete photo</Text>
            </TouchableOpacity>
          ) : null}

          {isOwner && current && current.hq_url ? (
            <TouchableOpacity
              onPress={() => Linking.openURL(mediaUrl(current.hq_url)).catch(() => showAlert("Couldn't open the original", 'Check the connection and try again.'))}
              accessibilityRole="button"
              accessibilityLabel="Download original"
              accessibilityHint="Full quality, no watermark. Only the owner can do this."
              style={styles.ownerBtn}
            >
              <Ionicons name="download-outline" size={20} color={Colors.primary} />
              <Text style={styles.ownerBtnText}>Download original</Text>
            </TouchableOpacity>
          ) : null}
          {isOwner ? (
            <TouchableOpacity
              onPress={() => navigation.navigate('GalleryViews', { designId: design.id, code: design.code })}
              accessibilityRole="button"
              accessibilityLabel="Who viewed this design"
              style={styles.ownerBtn}
            >
              <Ionicons name="eye-outline" size={20} color={Colors.primary} />
              <Text style={styles.ownerBtnText}>Who viewed</Text>
            </TouchableOpacity>
          ) : null}

          {design.archived && canEdit ? (
            <View style={styles.nearBox}>
              <Text style={styles.nearTitle}>This design is archived</Text>
              <Text style={styles.nearSub}>It does not show in the gallery or in links.</Text>
              {editError ? <Text style={styles.errorText}>{editError}</Text> : null}
              <TouchableOpacity onPress={bringBack} disabled={busy} accessibilityRole="button" accessibilityState={{ disabled: busy }} style={[styles.primaryBtn, busy && styles.disabled]}>
                {busy ? <ActivityIndicator color={Colors.white} /> : <Text style={styles.primaryText}>Bring back</Text>}
              </TouchableOpacity>
              {isOwner ? (
                <TouchableOpacity onPress={deleteForever} disabled={busy} accessibilityRole="button" accessibilityState={{ disabled: busy }} style={[styles.deleteForeverBtn, busy && styles.disabled]}>
                  <Ionicons name="trash-outline" size={20} color={Colors.white} />
                  <Text style={styles.primaryText}>Delete for good</Text>
                </TouchableOpacity>
              ) : null}
            </View>
          ) : null}

          {tagGroups.length ? tagGroups.map((x) => (
            <View key={x.g} style={styles.tagBlock}>
              <Text style={styles.groupLabel}>{TAG_GROUP_LABELS[x.g]}</Text>
              <View style={styles.tagWrap}>{x.list.map((t) => (editable ? (
                <TouchableOpacity
                  key={t.id}
                  onPress={() => removeTag(t)}
                  disabled={busy}
                  accessibilityRole="button"
                  accessibilityLabel={`Remove tag ${t.name}`}
                  style={[styles.tag, styles.tagEdit, busy && styles.disabled]}
                >
                  <Text style={styles.tagText}>{t.name}</Text>
                  <Ionicons name="close" size={18} color={Colors.primaryDark} />
                </TouchableOpacity>
              ) : <View key={t.id} style={styles.tag}><Text style={styles.tagText}>{t.name}</Text></View>))}</View>
            </View>
          )) : <Text style={styles.sub}>No tags yet.</Text>}
          {editable ? (
            <TouchableOpacity onPress={() => setTagSheet(true)} disabled={busy} accessibilityRole="button" style={[styles.addTagBtn, busy && styles.disabled]}>
              <Ionicons name="add" size={20} color={Colors.primary} />
              <Text style={styles.addTagText}>Add tag</Text>
            </TouchableOpacity>
          ) : null}

          {design.price ? (
            <View style={styles.priceCard}>
              <Text style={styles.groupLabel}>Price guide</Text>
              <Text style={styles.priceMain}>{guide || 'No price guide set'}</Text>
              {design.price.note ? <Text style={styles.sub}>{design.price.note}</Text> : null}
              <Text style={[styles.groupLabel, { marginTop: Spacing.md }]}>Last sold</Text>
              {sold.length ? sold.map((s, i) => (
                <View key={i} style={styles.soldRow}>
                  <Text style={styles.soldDate}>{dayLabel(s.date)}</Text>
                  <Text style={styles.soldAmt}>
                    {Number(s.quantity) > 1 ? `${s.quantity} × ` : ''}₹{Number(s.unit_price).toLocaleString('en-IN')}
                  </Text>
                </View>
              )) : <Text style={styles.sub}>Not sold yet.</Text>}
            </View>
          ) : null}

          {canSell && !design.archived ? (
            <View style={styles.actionRow}>
              <TouchableOpacity onPress={onShowCustomer} accessibilityRole="button" style={styles.actionBtn}>
                <Ionicons name="tv-outline" size={22} color={Colors.primary} />
                <Text style={styles.actionText}>Show customer</Text>
              </TouchableOpacity>
              <TouchableOpacity onPress={onShare} disabled={busy} accessibilityRole="button" accessibilityState={{ disabled: busy }} style={[styles.actionBtn, busy && styles.disabled]}>
                <Ionicons name="share-outline" size={22} color={Colors.primary} />
                <Text style={styles.actionText}>Share</Text>
              </TouchableOpacity>
              <TouchableOpacity onPress={() => setLinkSheet(true)} accessibilityRole="button" style={styles.actionBtn}>
                <Ionicons name="link-outline" size={22} color={Colors.primary} />
                <Text style={styles.actionText}>Make link</Text>
              </TouchableOpacity>
            </View>
          ) : null}

          {canSell && !design.archived ? (
            <TouchableOpacity onPress={onUseInOrder} accessibilityRole="button" style={styles.primaryBtn}>
              <Text style={styles.primaryText}>Use in an order</Text>
            </TouchableOpacity>
          ) : null}

          {editable && form ? (
            <View style={styles.editCard}>
              <Text style={styles.editTitle}>Edit design</Text>
              {editError ? <Text style={styles.errorText}>{editError}</Text> : null}

              <Text style={styles.fieldLabel}>Best</Text>
              <TouchableOpacity
                onPress={toggleBest}
                disabled={busy}
                accessibilityRole="switch"
                accessibilityState={{ checked: !!design.is_best, disabled: busy }}
                style={[styles.bestToggle, design.is_best && styles.bestToggleOn, busy && styles.disabled]}
              >
                <Ionicons name={design.is_best ? 'star' : 'star-outline'} size={22} color={design.is_best ? Colors.warning : Colors.textSecondary} />
                <Text style={styles.bestToggleText}>{design.is_best ? 'Best: on (tap to take off)' : 'Mark as Best'}</Text>
              </TouchableOpacity>

              <Text style={styles.fieldLabel}>Type</Text>
              <View style={styles.tagWrap}>
                {types.map((t) => {
                  const on = design.type && design.type.id === t.id;
                  return (
                    <TouchableOpacity
                      key={t.id}
                      onPress={() => { if (!on) setType(t.id); }}
                      disabled={busy}
                      accessibilityRole="button"
                      accessibilityState={{ selected: !!on, disabled: busy }}
                      style={[styles.typeChip, on && styles.typeChipOn, busy && !on && styles.disabled]}
                    >
                      <Text style={[styles.typeChipText, on && styles.typeChipTextOn]}>{t.name}</Text>
                    </TouchableOpacity>
                  );
                })}
              </View>
              <Text style={styles.hintText}>The code stays {design.code} when the type changes.</Text>

              {media.length > 1 ? (
                <>
                  <Text style={styles.fieldLabel}>Cover photo</Text>
                  <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: Spacing.sm }}>
                    {media.map((m, i) => {
                      const isCover = i === 0;
                      const thumb = mediaUrl(m.thumb_url || m.poster_url || m.display_url);
                      return (
                        <View key={m.id} style={styles.coverItem}>
                          {thumb ? <Image source={{ uri: thumb }} style={styles.coverThumb} resizeMode="cover" onError={onImageError} /> : <View style={[styles.coverThumb, { backgroundColor: Colors.surfaceAlt }]} />}
                          {isCover ? (
                            <View style={styles.coverOn}><Text style={styles.coverOnText}>Cover</Text></View>
                          ) : (
                            <TouchableOpacity onPress={() => makeCover(m.id)} disabled={busy} accessibilityRole="button" accessibilityLabel={`Make photo ${i + 1} the cover`} style={[styles.coverBtn, busy && styles.disabled]}>
                              <Text style={styles.coverBtnText}>Make cover</Text>
                            </TouchableOpacity>
                          )}
                        </View>
                      );
                    })}
                  </ScrollView>
                </>
              ) : null}

              <Text style={styles.fieldLabel}>Title (optional)</Text>
              <TextInput value={form.title} onChangeText={setField('title')} maxLength={120} style={styles.input} accessibilityLabel="Title" placeholder="For example: Red rose tray" placeholderTextColor={Colors.textSecondary} />
              {design.price ? (
                <>
                  <Text style={styles.fieldLabel}>Usual price (staff only)</Text>
                  <View style={styles.priceRow}>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.smallLabel}>From ₹</Text>
                      <TextInput value={form.min} onChangeText={setField('min')} keyboardType="numeric" style={styles.input} accessibilityLabel="Lowest price in rupees" placeholder="1200" placeholderTextColor={Colors.textSecondary} />
                    </View>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.smallLabel}>To ₹</Text>
                      <TextInput value={form.max} onChangeText={setField('max')} keyboardType="numeric" style={styles.input} accessibilityLabel="Highest price in rupees" placeholder="1800" placeholderTextColor={Colors.textSecondary} />
                    </View>
                  </View>
                  <Text style={styles.fieldLabel}>Price note (optional)</Text>
                  <TextInput value={form.note} onChangeText={setField('note')} maxLength={300} style={styles.input} accessibilityLabel="Price note" placeholder="For example: depends on flowers" placeholderTextColor={Colors.textSecondary} />
                </>
              ) : null}
              {formError ? <Text style={styles.errorText}>{formError}</Text> : null}
              {savedNote && !unsaved ? <Text style={styles.savedText}>✓ {savedNote}</Text> : null}
              <TouchableOpacity onPress={saveForm} disabled={!unsaved || saving} accessibilityRole="button" accessibilityState={{ disabled: !unsaved || saving }} style={[styles.saveBtn, (!unsaved || saving) && styles.disabled]}>
                {saving ? <ActivityIndicator color={Colors.white} /> : <Text style={styles.primaryText}>Save</Text>}
              </TouchableOpacity>
              {!unsaved && !saving ? <Text style={styles.hintText}>Type a change above, then tap Save.</Text> : null}
            </View>
          ) : null}
        </View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: Colors.background, alignItems: 'center' },
  column: { flex: 1, width: '100%', maxWidth: MAX_WIDTH },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: Spacing.lg, backgroundColor: Colors.background },
  msg: { fontSize: FontSize.md, color: Colors.textSecondary, textAlign: 'center', marginBottom: Spacing.md },
  infoBanner: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, padding: Spacing.md, backgroundColor: Colors.infoLight },
  infoText: { flex: 1, fontSize: FontSize.md, color: Colors.text },
  dots: { flexDirection: 'row', justifyContent: 'center', alignItems: 'center', gap: Spacing.sm, paddingVertical: Spacing.sm },
  dot: { width: 8, height: 8, borderRadius: 4, backgroundColor: Colors.border },
  dotOn: { backgroundColor: Colors.primary },
  body: { padding: Spacing.md },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm },
  code: { fontSize: FontSize.xl, fontWeight: '700', color: Colors.text },
  bestChip: { flexDirection: 'row', alignItems: 'center', gap: 4, backgroundColor: Colors.warningLight, paddingHorizontal: Spacing.sm, paddingVertical: 4, borderRadius: BorderRadius.full },
  bestText: { fontSize: FontSize.sm, fontWeight: '600', color: Colors.text },
  sub: { fontSize: FontSize.md, color: Colors.textSecondary, marginTop: Spacing.xs },
  nearBox: { marginTop: Spacing.md, padding: Spacing.md, backgroundColor: Colors.warningLight, borderRadius: BorderRadius.md },
  nearTitle: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text },
  nearSub: { fontSize: FontSize.md, color: Colors.textSecondary, marginTop: Spacing.xs },
  nearBtns: { flexDirection: 'row', gap: Spacing.sm, marginTop: Spacing.md, flexWrap: 'wrap' },
  nearBtn: { flexGrow: 1, minHeight: 48, paddingHorizontal: Spacing.md, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border, backgroundColor: Colors.surface, alignItems: 'center', justifyContent: 'center' },
  nearBtnDanger: { backgroundColor: Colors.danger, borderColor: Colors.danger },
  nearBtnText: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  disabled: { opacity: 0.5 },
  tagBlock: { marginTop: Spacing.md },
  groupLabel: { fontSize: FontSize.sm, fontWeight: '600', color: Colors.textSecondary, marginBottom: Spacing.xs },
  tagWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.sm },
  tag: { paddingHorizontal: Spacing.md, paddingVertical: Spacing.xs + 2, borderRadius: BorderRadius.full, backgroundColor: Colors.primaryGlow, borderWidth: 1, borderColor: Colors.primaryLight },
  tagText: { fontSize: FontSize.md, color: Colors.primaryDark, fontWeight: '500' },
  priceCard: { marginTop: Spacing.lg, padding: Spacing.md, backgroundColor: Colors.surface, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border },
  priceMain: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text, fontVariant: ['tabular-nums'] },
  soldRow: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: Spacing.xs },
  soldDate: { fontSize: FontSize.md, color: Colors.textSecondary },
  soldAmt: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text, fontVariant: ['tabular-nums'] },
  actionRow: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.sm, marginTop: Spacing.lg },
  actionBtn: { flexGrow: 1, flexBasis: 100, minHeight: 56, paddingHorizontal: Spacing.sm, flexDirection: 'row', gap: Spacing.xs, alignItems: 'center', justifyContent: 'center', borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.primary },
  actionText: { fontSize: FontSize.md, fontWeight: '700', color: Colors.primary },
  deletePhotoBtn: { marginTop: Spacing.md, minHeight: 48, flexDirection: 'row', gap: Spacing.sm, alignItems: 'center', justifyContent: 'center', borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.error, paddingHorizontal: Spacing.lg },
  deletePhotoText: { fontSize: FontSize.md, fontWeight: '600', color: Colors.error },
  ownerBtn: { marginTop: Spacing.sm, minHeight: 48, flexDirection: 'row', gap: Spacing.sm, alignItems: 'center', justifyContent: 'center', borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.primary, paddingHorizontal: Spacing.lg },
  ownerBtnText: { fontSize: FontSize.md, fontWeight: '600', color: Colors.primary },
  deleteForeverBtn: { marginTop: Spacing.md, minHeight: 56, flexDirection: 'row', gap: Spacing.sm, alignItems: 'center', justifyContent: 'center', borderRadius: BorderRadius.md, backgroundColor: Colors.error, paddingHorizontal: Spacing.lg },
  primaryBtn: { marginTop: Spacing.lg, minHeight: 56, borderRadius: BorderRadius.md, backgroundColor: Colors.primary, alignItems: 'center', justifyContent: 'center', paddingHorizontal: Spacing.lg },
  primaryText: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.white },
  tagEdit: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 44 },
  addTagBtn: { flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start', gap: 4, minHeight: 44, marginTop: Spacing.sm, paddingHorizontal: Spacing.md, borderRadius: BorderRadius.full, borderWidth: 1, borderColor: Colors.primary, borderStyle: 'dashed' },
  addTagText: { fontSize: FontSize.md, fontWeight: '600', color: Colors.primary },
  editCard: { marginTop: Spacing.xl, padding: Spacing.md, backgroundColor: Colors.surface, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border },
  editTitle: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text },
  fieldLabel: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text, marginTop: Spacing.md, marginBottom: Spacing.xs },
  smallLabel: { fontSize: FontSize.sm, fontWeight: '600', color: Colors.textSecondary, marginBottom: Spacing.xs },
  hintText: { fontSize: FontSize.sm, color: Colors.textSecondary, marginTop: Spacing.xs },
  errorText: { fontSize: FontSize.md, color: Colors.danger, marginTop: Spacing.sm },
  savedText: { fontSize: FontSize.md, color: Colors.success, fontWeight: '600', marginTop: Spacing.sm },
  bestToggle: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, minHeight: 52, paddingHorizontal: Spacing.md, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border, backgroundColor: Colors.surface },
  bestToggleOn: { backgroundColor: Colors.warningLight, borderColor: Colors.warning },
  bestToggleText: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  typeChip: { minHeight: 44, justifyContent: 'center', paddingHorizontal: Spacing.md, borderRadius: BorderRadius.full, borderWidth: 1, borderColor: Colors.border, backgroundColor: Colors.surface },
  typeChipOn: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  typeChipText: { fontSize: FontSize.md, color: Colors.text, fontWeight: '500' },
  typeChipTextOn: { color: Colors.white, fontWeight: '700' },
  coverItem: { width: 96, alignItems: 'center', gap: Spacing.xs },
  coverThumb: { width: 96, height: 96, borderRadius: BorderRadius.sm },
  coverOn: { minHeight: 44, justifyContent: 'center' },
  coverOnText: { fontSize: FontSize.md, fontWeight: '700', color: Colors.success },
  coverBtn: { minHeight: 44, width: 96, borderRadius: BorderRadius.md, backgroundColor: Colors.primaryGlow, alignItems: 'center', justifyContent: 'center' },
  coverBtnText: { fontSize: FontSize.sm, fontWeight: '600', color: Colors.primary },
  input: { minHeight: 48, borderWidth: 1, borderColor: Colors.border, borderRadius: BorderRadius.md, paddingHorizontal: Spacing.md, fontSize: FontSize.md, color: Colors.text, backgroundColor: Colors.surface },
  priceRow: { flexDirection: 'row', gap: Spacing.sm },
  saveBtn: { marginTop: Spacing.md, minHeight: 52, borderRadius: BorderRadius.md, backgroundColor: Colors.primary, alignItems: 'center', justifyContent: 'center' },
});
