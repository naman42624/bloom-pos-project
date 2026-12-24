// Public design-gallery page reached from a WhatsApp link (/g/<token>). No
// login, no navigation, no AuthProvider. The server answer carries no price,
// and nothing here shows one: the customer asks the shop on WhatsApp.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  View, Text, StyleSheet, FlatList, TouchableOpacity, Image, Linking, Platform, Modal,
  ActivityIndicator, RefreshControl, ScrollView, useWindowDimensions,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import api from '../services/api';
import { Colors, Spacing, FontSize, BorderRadius } from '../constants/theme';
import { mediaUrl, askPriceUrl } from '../utils/gallery';
import VideoUnavailable from '../components/VideoUnavailable';

const ENDED_COPY = 'This link has ended. Message us on WhatsApp for the latest designs';
const BUSY_COPY = 'Too many visits — try again in a minute.';
const OFFLINE_COPY = "Couldn't load — check your internet and pull down to try again.";
const NO_WHATSAPP_COPY = 'Call or message the shop to ask about prices.';

const openLink = (url) => { Linking.openURL(url).catch(() => {}); };

function columnsFor(width) {
  if (width < 500) return 2;
  if (width <= 900) return 3;
  return 4;
}

function VideoOrImage({ m, style, contain }) {
  const poster = mediaUrl(m.poster_url || m.thumb_url);
  // No watermarked copy of this video yet: its picture, "Video not available".
  if (m.kind === 'video' && !m.video_url) return <VideoUnavailable poster={poster} style={styles.fill} />;
  if (m.kind === 'video') {
    if (Platform.OS === 'web') {
      return React.createElement('video', {
        src: mediaUrl(m.video_url), poster: poster || undefined, controls: true, playsInline: true, preload: 'metadata',
        style: { width: '100%', height: '100%', objectFit: 'contain', backgroundColor: '#000' },
      });
    }
    return (
      <TouchableOpacity onPress={() => openLink(mediaUrl(m.video_url))} accessibilityRole="button" accessibilityLabel="Play video" style={styles.center}>
        {poster ? <Image source={{ uri: poster }} style={StyleSheet.absoluteFill} resizeMode="contain" /> : null}
        <Ionicons name="play-circle" size={96} color={Colors.white} />
      </TouchableOpacity>
    );
  }
  return <Image source={{ uri: mediaUrl(contain ? (m.display_url || m.thumb_url) : (m.thumb_url || m.display_url)) }} style={style} resizeMode={contain ? 'contain' : 'cover'} />;
}

function Viewer({ items, startIndex, whatsapp, onClose }) {
  const { width, height } = useWindowDimensions();
  const [index, setIndex] = useState(startIndex);
  const listRef = useRef(null);
  const goTo = (i) => {
    if (i < 0 || i >= items.length) return;
    setIndex(i);
    if (listRef.current) listRef.current.scrollToIndex({ index: i, animated: true });
  };
  const cur = items[index];
  return (
    <Modal visible animationType="fade" onRequestClose={onClose} transparent={false}>
      <View style={styles.viewer}>
        <FlatList
          ref={listRef}
          data={items}
          horizontal
          pagingEnabled
          initialScrollIndex={startIndex}
          showsHorizontalScrollIndicator={false}
          keyExtractor={(it, i) => `${it.code}-${i}`}
          getItemLayout={(_d, i) => ({ length: width, offset: width * i, index: i })}
          onMomentumScrollEnd={(e) => setIndex(Math.round(e.nativeEvent.contentOffset.x / width))}
          renderItem={({ item }) => (
            <View style={{ width, height }}>
              <VideoOrImage m={item} style={styles.fill} contain />
            </View>
          )}
        />
        {items.length > 1 && index > 0 ? (
          <TouchableOpacity onPress={() => goTo(index - 1)} accessibilityRole="button" accessibilityLabel="Previous design" style={[styles.arrow, { left: Spacing.sm }]}>
            <Ionicons name="chevron-back" size={32} color={Colors.white} />
          </TouchableOpacity>
        ) : null}
        {items.length > 1 && index < items.length - 1 ? (
          <TouchableOpacity onPress={() => goTo(index + 1)} accessibilityRole="button" accessibilityLabel="Next design" style={[styles.arrow, { right: Spacing.sm }]}>
            <Ionicons name="chevron-forward" size={32} color={Colors.white} />
          </TouchableOpacity>
        ) : null}
        <View style={styles.topBar} pointerEvents="box-none">
          <Text style={styles.counter}>{`${index + 1} of ${items.length}`}</Text>
          <TouchableOpacity onPress={onClose} accessibilityRole="button" accessibilityLabel="Close" style={styles.done}>
            <Text style={styles.doneText}>Close</Text>
          </TouchableOpacity>
        </View>
        <View style={styles.bottomBar} pointerEvents="box-none">
          <Text style={styles.viewerCode} pointerEvents="none">{cur.code}</Text>
          {whatsapp ? (
            <TouchableOpacity onPress={() => openLink(askPriceUrl(whatsapp, cur.code))} accessibilityRole="button" accessibilityLabel={`Ask price for ${cur.code}`} style={styles.askBtn}>
              <Text style={styles.askText}>{`Ask price for ${cur.code}`}</Text>
            </TouchableOpacity>
          ) : (
            <Text style={styles.noWa}>{NO_WHATSAPP_COPY}</Text>
          )}
        </View>
      </View>
    </Modal>
  );
}

export default function GalleryLinkPageScreen({ token }) {
  const { width } = useWindowDimensions();
  const [state, setState] = useState({ loading: true, data: null, problem: null, ended: null });
  const [refreshing, setRefreshing] = useState(false);
  const [viewIndex, setViewIndex] = useState(null);

  const load = useCallback(async () => {
    try {
      const res = await api.galleryPublic(token);
      setState({ loading: false, data: res.data, problem: null, ended: null });
    } catch (e) {
      if (e && e.status === 410) {
        const b = e.body || {};
        setState({ loading: false, data: null, problem: 'ended', ended: { shop_name: b.shop_name || '', whatsapp: b.whatsapp || null } });
      } else if (e && e.status === 429) {
        setState({ loading: false, data: null, problem: 'busy', ended: null });
      } else if (e && e.status === 404) {
        setState({ loading: false, data: null, problem: 'ended', ended: { shop_name: '', whatsapp: null } });
      } else {
        setState({ loading: false, data: null, problem: 'offline', ended: null });
      }
    }
  }, [token]);

  useEffect(() => { load(); }, [load]);

  const onRefresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  const { loading, data, problem, ended } = state;

  useEffect(() => {
    if (Platform.OS !== 'web' || typeof document === 'undefined') return;
    const shop = (data && data.shop_name) || (ended && ended.shop_name) || '';
    const title = (data && data.title) || '';
    document.title = [shop, title].filter(Boolean).join(' - ') || 'Designs';
  }, [data, ended]);

  if (loading) {
    return (
      <View style={[styles.page, styles.center]}>
        <ActivityIndicator size="large" color={Colors.primary} />
      </View>
    );
  }

  if (problem) {
    const copy = problem === 'ended' ? ENDED_COPY : problem === 'busy' ? BUSY_COPY : OFFLINE_COPY;
    const wa = ended && ended.whatsapp ? String(ended.whatsapp).replace(/\D/g, '') : '';
    return (
      <ScrollView
        style={styles.page}
        contentContainerStyle={[styles.center, { flexGrow: 1, padding: Spacing.lg }]}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
      >
        {problem === 'ended' && ended && ended.shop_name ? <Text style={styles.shop}>{ended.shop_name}</Text> : null}
        <Text style={styles.message}>{copy}</Text>
        {problem === 'ended' && wa ? (
          <TouchableOpacity onPress={() => openLink(`https://wa.me/${wa}`)} accessibilityRole="button" accessibilityLabel="Message us on WhatsApp" style={styles.askBtn}>
            <Text style={styles.askText}>Message us on WhatsApp</Text>
          </TouchableOpacity>
        ) : null}
        {problem !== 'ended' ? (
          <TouchableOpacity onPress={() => { setState({ loading: true, data: null, problem: null, ended: null }); load(); }} accessibilityRole="button" accessibilityLabel="Try again" style={styles.askBtn}>
            <Text style={styles.askText}>Try again</Text>
          </TouchableOpacity>
        ) : null}
      </ScrollView>
    );
  }

  const designs = data.designs || [];
  const whatsapp = data.whatsapp;
  const cols = columnsFor(width);
  const pad = Spacing.md;
  const gap = Spacing.sm;
  const cell = Math.floor((Math.min(width, 1200) - pad * 2 - gap * (cols - 1)) / cols);
  // Viewer swipes through every picture; remember where each design starts.
  const flat = [];
  const startOf = [];
  designs.forEach((d) => {
    startOf.push(flat.length);
    (d.media && d.media.length ? d.media : [d]).forEach((m) => flat.push({ ...m, code: d.code }));
  });

  return (
    <View style={styles.page}>
      <FlatList
        key={cols}
        data={designs}
        numColumns={cols}
        keyExtractor={(d) => d.code}
        contentContainerStyle={styles.list}
        columnWrapperStyle={cols > 1 ? { gap, marginBottom: gap, alignSelf: 'center' } : undefined}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
        ListHeaderComponent={(
          <View style={styles.header}>
            <Text style={styles.shop}>{data.shop_name}</Text>
            {data.title ? <Text style={styles.title}>{data.title}</Text> : null}
            {!whatsapp ? <Text style={styles.noWaTop}>{NO_WHATSAPP_COPY}</Text> : null}
          </View>
        )}
        renderItem={({ item, index }) => (
          <View style={{ width: cell }}>
            <TouchableOpacity onPress={() => setViewIndex(startOf[index])} accessibilityRole="button" accessibilityLabel={`Open design ${item.code}`} activeOpacity={0.85}>
              <View style={[styles.thumb, { width: cell, height: cell }]}>
                {item.kind === 'video' ? (
                  <>
                    {item.poster_url || item.thumb_url ? <Image source={{ uri: mediaUrl(item.poster_url || item.thumb_url) }} style={styles.fill} resizeMode="cover" /> : null}
                    <View style={styles.playBadge}><Ionicons name={item.video_url ? 'play' : 'videocam-off-outline'} size={22} color={Colors.white} /></View>
                  </>
                ) : (
                  <Image source={{ uri: mediaUrl(item.thumb_url || item.display_url) }} style={styles.fill} resizeMode="cover" />
                )}
              </View>
              <Text style={styles.code}>{item.code}</Text>
            </TouchableOpacity>
            {whatsapp ? (
              <TouchableOpacity onPress={() => openLink(askPriceUrl(whatsapp, item.code))} accessibilityRole="button" accessibilityLabel={`Ask price for ${item.code}`} style={styles.askBtn}>
                <Text style={styles.askText} numberOfLines={2}>{`Ask price for ${item.code}`}</Text>
              </TouchableOpacity>
            ) : null}
          </View>
        )}
      />
      {viewIndex !== null ? (
        <Viewer items={flat} startIndex={viewIndex} whatsapp={whatsapp} onClose={() => setViewIndex(null)} />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: Colors.background },
  center: { alignItems: 'center', justifyContent: 'center' },
  list: { padding: Spacing.md, paddingBottom: Spacing.xl, maxWidth: 1200, width: '100%', alignSelf: 'center' },
  header: { alignItems: 'center', paddingVertical: Spacing.md, marginBottom: Spacing.sm },
  shop: { fontSize: FontSize.xl, fontWeight: '800', color: Colors.text, textAlign: 'center' },
  title: { fontSize: FontSize.lg, color: Colors.textSecondary, textAlign: 'center', marginTop: Spacing.xs },
  noWaTop: { fontSize: FontSize.md, color: Colors.textSecondary, textAlign: 'center', marginTop: Spacing.sm },
  message: { fontSize: FontSize.lg, color: Colors.text, textAlign: 'center', marginVertical: Spacing.md, maxWidth: 420 },
  thumb: { borderRadius: BorderRadius.md, overflow: 'hidden', backgroundColor: Colors.surfaceAlt },
  fill: { width: '100%', height: '100%' },
  playBadge: { position: 'absolute', right: Spacing.sm, bottom: Spacing.sm, width: 36, height: 36, borderRadius: 18, backgroundColor: 'rgba(0,0,0,0.6)', alignItems: 'center', justifyContent: 'center' },
  code: { fontSize: FontSize.xl, fontWeight: '800', color: Colors.text, textAlign: 'center', marginTop: Spacing.xs, letterSpacing: 0.5 },
  askBtn: { minHeight: 48, paddingHorizontal: Spacing.lg, marginTop: Spacing.xs, borderRadius: BorderRadius.md, backgroundColor: Colors.secondaryDark, alignItems: 'center', justifyContent: 'center' },
  askText: { fontSize: FontSize.md, fontWeight: '700', color: Colors.white, textAlign: 'center' },
  viewer: { flex: 1, backgroundColor: Colors.black },
  topBar: { position: 'absolute', top: 0, left: 0, right: 0, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', padding: Spacing.md },
  counter: { fontSize: FontSize.lg, fontWeight: '600', color: Colors.white },
  done: { minHeight: 52, minWidth: 96, paddingHorizontal: Spacing.lg, borderRadius: BorderRadius.full, backgroundColor: 'rgba(255,255,255,0.22)', alignItems: 'center', justifyContent: 'center' },
  doneText: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.white },
  arrow: { position: 'absolute', top: '45%', width: 56, height: 56, borderRadius: 28, backgroundColor: 'rgba(255,255,255,0.18)', alignItems: 'center', justifyContent: 'center' },
  bottomBar: { position: 'absolute', left: 0, right: 0, bottom: 0, alignItems: 'center', padding: Spacing.md, paddingBottom: Spacing.lg, backgroundColor: 'rgba(0,0,0,0.45)' },
  viewerCode: { fontSize: 36, fontWeight: '800', color: Colors.white, letterSpacing: 1, marginBottom: Spacing.sm },
  noWa: { fontSize: FontSize.md, color: Colors.white, textAlign: 'center' },
});
