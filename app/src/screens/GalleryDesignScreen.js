import React, { useCallback, useRef, useState } from 'react';
import {
  View, Text, StyleSheet, FlatList, TouchableOpacity, ScrollView, ActivityIndicator, Image,
  Linking, Platform, useWindowDimensions,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect } from '@react-navigation/native';
import api, { getApiOrigin } from '../services/api';
import { useAuth } from '../context/AuthContext';
import { Colors, FontSize, Spacing, BorderRadius } from '../constants/theme';
import { canEditGallery, canSellGallery, markGalleryDirty, mediaUrl, formatPriceGuide, TAG_GROUP_LABELS } from '../utils/gallery';
import { showAlert, showConfirm } from '../utils/alert';
import useSubmitGuard from '../hooks/useSubmitGuard';
import ShareReadySheet from '../components/ShareReadySheet';
import { prepareWebByIds, shareNativeByIds } from '../utils/galleryShare';

const MAX_WIDTH = 800;

function dayLabel(d) {
  const dt = new Date(d);
  if (Number.isNaN(dt.getTime())) return '';
  return dt.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
}

function Slide({ item, size }) {
  const poster = mediaUrl(item.poster_url || item.display_url);
  if (item.kind === 'video') {
    const src = mediaUrl(item.video_url);
    if (Platform.OS === 'web') {
      return (
        <View style={{ width: size, height: size, backgroundColor: Colors.black }}>
          {React.createElement('video', {
            src, poster, controls: true, playsInline: true, preload: 'metadata',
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
        {poster ? <Image source={{ uri: poster }} style={StyleSheet.absoluteFill} resizeMode="contain" /> : null}
        <Ionicons name="play-circle" size={72} color={Colors.white} />
      </TouchableOpacity>
    );
  }
  return (
    <View style={{ width: size, height: size, backgroundColor: Colors.surfaceAlt }}>
      <Image source={{ uri: mediaUrl(item.display_url) }} style={{ width: '100%', height: '100%' }} resizeMode="contain" />
    </View>
  );
}

export default function GalleryDesignScreen({ navigation, route }) {
  const { user } = useAuth();
  const role = user && user.role;
  const canEdit = canEditGallery(role);
  const canSell = canSellGallery(role);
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

  const load = useCallback(async () => {
    setError('');
    try {
      const res = await api.galleryDesign(idOrCode);
      setDesign(res.data);
      setIndex((i) => Math.min(i, Math.max(0, (res.data.media || []).length - 1)));
      navigation.setOptions({ title: res.data.code });
    } catch (e) {
      setError((e && e.message) || "We couldn't open this design. Check the connection and tap Try again.");
    } finally {
      setLoading(false);
    }
  }, [idOrCode, navigation]);

  useFocusEffect(useCallback(() => { load(); }, [load]));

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
        if (r.items.length === 0) showAlert('Nothing to share', 'This design has no photo yet.');
        else setReady(r);
      } else {
        const r = await shareNativeByIds(api, [design.id], getApiOrigin());
        if (r.empty) showAlert('Nothing to share', 'This design has no photo yet.');
      }
    } catch (e) {
      showAlert("Couldn't get the photo ready", 'Check the connection and tap Share again.');
    } finally { setBusy(false); }
  });

  // Only code, kind, address and poster go to the customer screen, never the design object.
  const onShowCustomer = () => {
    const shown = (design.media || [])
      .map((m) => (m.kind === 'video'
        ? { code: design.code, kind: 'video', url: m.video_url, poster: m.poster_url || m.display_url || null }
        : { code: design.code, kind: 'photo', url: m.display_url, poster: null }))
      .filter((m) => m.url);
    if (shown.length === 0) { showAlert('Nothing to show', 'This design has no photo yet.'); return; }
    navigation.navigate('GalleryShow', { items: shown });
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

  const guide = design.price ? formatPriceGuide({ min: design.price.min, max: design.price.max }) : '';
  const sold = design.price ? design.price.last_sold || [] : [];
  const tagGroups = Object.keys(TAG_GROUP_LABELS)
    .map((g) => ({ g, list: design.tags.filter((t) => t.tag_group === g) }))
    .filter((x) => x.list.length);

  return (
    <View style={styles.page}>
      <ShareReadySheet ready={ready} onClose={() => setReady(null)} />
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
          renderItem={({ item }) => <Slide item={item} size={size} />}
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

          {tagGroups.length ? tagGroups.map((x) => (
            <View key={x.g} style={styles.tagBlock}>
              <Text style={styles.groupLabel}>{TAG_GROUP_LABELS[x.g]}</Text>
              <View style={styles.tagWrap}>{x.list.map((t) => <View key={t.id} style={styles.tag}><Text style={styles.tagText}>{t.name}</Text></View>)}</View>
            </View>
          )) : <Text style={styles.sub}>No tags yet.</Text>}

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

          {canSell ? (
            <View style={styles.actionRow}>
              <TouchableOpacity onPress={onShowCustomer} accessibilityRole="button" style={styles.actionBtn}>
                <Ionicons name="tv-outline" size={22} color={Colors.primary} />
                <Text style={styles.actionText}>Show customer</Text>
              </TouchableOpacity>
              <TouchableOpacity onPress={onShare} disabled={busy} accessibilityRole="button" accessibilityState={{ disabled: busy }} style={[styles.actionBtn, busy && styles.disabled]}>
                <Ionicons name="share-outline" size={22} color={Colors.primary} />
                <Text style={styles.actionText}>Share</Text>
              </TouchableOpacity>
            </View>
          ) : null}

          {canSell ? (
            <TouchableOpacity onPress={onUseInOrder} accessibilityRole="button" style={styles.primaryBtn}>
              <Text style={styles.primaryText}>Use in an order</Text>
            </TouchableOpacity>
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
  actionRow: { flexDirection: 'row', gap: Spacing.sm, marginTop: Spacing.lg },
  actionBtn: { flex: 1, minHeight: 56, flexDirection: 'row', gap: Spacing.xs, alignItems: 'center', justifyContent: 'center', borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.primary },
  actionText: { fontSize: FontSize.md, fontWeight: '700', color: Colors.primary },
  primaryBtn: { marginTop: Spacing.lg, minHeight: 56, borderRadius: BorderRadius.md, backgroundColor: Colors.primary, alignItems: 'center', justifyContent: 'center', paddingHorizontal: Spacing.lg },
  primaryText: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.white },
});
