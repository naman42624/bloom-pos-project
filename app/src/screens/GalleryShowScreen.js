import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  View, Text, StyleSheet, FlatList, TouchableOpacity, Image, Linking, Platform, useWindowDimensions, StatusBar, ActivityIndicator,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Colors, FontSize, Spacing, BorderRadius } from '../constants/theme';
import { mediaUrl, createLinkRefresher } from '../utils/gallery';
import api from '../services/api';
import VideoUnavailable from '../components/VideoUnavailable';
import useGalleryCaptureGuard from '../hooks/useGalleryCaptureGuard';

const MAX_SHOW = 60;
const TOO_MANY = 'Pick up to 60 designs to show.';
const LOAD_ERROR = "Couldn't load the pictures. Check the internet and try again.";

// One slide per picture, built only from what the server's customer view sent back.
function toSlides(designs) {
  const out = [];
  (designs || []).forEach((d) => {
    (d.media || []).forEach((m) => {
      if (m.kind === 'video') {
        // No watermarked copy yet: the poster with "Video not available".
        if (m.video_url) out.push({ designId: d.id, code: d.code, kind: 'video', url: m.video_url, poster: m.poster_url || m.display_url || null });
        else if (m.poster_url || m.display_url) out.push({ designId: d.id, code: d.code, kind: 'video_unavailable', url: null, poster: m.poster_url || m.display_url });
      } else if (m.display_url) {
        out.push({ designId: d.id, code: d.code, kind: 'photo', url: m.display_url, poster: null });
      }
    });
  });
  return out;
}

// Show customer: full-screen, black, swipe through designs. The screen is given
// only design ids. Every picture comes from the server's customer view, which
// sends watermarked copies and no price, so a clean file can never be shown here.
export default function GalleryShowScreen({ navigation, route }) {
  const designIds = (route.params && route.params.designIds) || [];
  const idsKey = designIds.join(',');
  const [items, setItems] = useState([]);
  const [status, setStatus] = useState('loading'); // loading | ready | empty | error
  const { width, height } = useWindowDimensions();
  const [index, setIndex] = useState(0);
  const listRef = useRef(null);

  const refresherRef = useRef(null);
  // quiet: fresh picture links for the same slides (a link ran out while the
  // customer was looking), keeping the slide on screen.
  const load = useCallback(async (quiet) => {
    if (idsKey && idsKey.split(',').length > MAX_SHOW) { setItems([]); setStatus('toomany'); return; }
    if (!quiet) setStatus('loading');
    try {
      const res = await api.galleryCustomerView(idsKey ? idsKey.split(',').map(Number) : []);
      const slides = toSlides(res && res.designs);
      if (refresherRef.current) refresherRef.current.markLoaded();
      setItems(slides);
      if (!quiet) setIndex(0);
      else setIndex((i) => Math.min(i, Math.max(0, slides.length - 1)));
      setStatus(slides.length ? 'ready' : 'empty');
    } catch (_e) {
      if (quiet) return;
      setItems([]);
      setStatus('error');
    }
  }, [idsKey]);

  useEffect(() => { load(); }, [load]);
  const loadRef = useRef(load);
  loadRef.current = load;
  if (!refresherRef.current) refresherRef.current = createLinkRefresher({ refresh: () => loadRef.current(true) });
  const onImageError = useCallback(() => { refresherRef.current.onImageError(); }, []);

  // Android: no screenshots. iPhone: a screenshot is logged against the design on screen.
  useGalleryCaptureGuard(items[index] ? items[index].designId : null);

  const goTo = (i) => {
    if (i < 0 || i >= items.length) return;
    setIndex(i);
    if (listRef.current) listRef.current.scrollToIndex({ index: i, animated: true });
  };

  const renderItem = ({ item }) => {
    const poster = mediaUrl(item.poster);
    return (
      <View style={{ width, height }}>
        {item.kind === 'video_unavailable' ? (
          <VideoUnavailable poster={poster} style={styles.fill} onPosterError={onImageError} />
        ) : item.kind === 'video' ? (
          Platform.OS === 'web' ? React.createElement('video', {
            src: mediaUrl(item.url), poster: poster || undefined, controls: true, playsInline: true, preload: 'metadata', onError: onImageError,
            style: { width: '100%', height: '100%', objectFit: 'contain', backgroundColor: '#000' },
          }) : (
            <TouchableOpacity onPress={() => Linking.openURL(mediaUrl(item.url))} accessibilityRole="button" accessibilityLabel={`Play video ${item.code}`} style={styles.fill}>
              {poster ? <Image source={{ uri: poster }} style={StyleSheet.absoluteFill} resizeMode="contain" onError={onImageError} /> : null}
              <Ionicons name="play-circle" size={96} color={Colors.white} />
            </TouchableOpacity>
          )
        ) : (
          <Image source={{ uri: mediaUrl(item.url) }} style={styles.fill} resizeMode="contain" accessibilityLabel={`Design ${item.code}`} onError={onImageError} />
        )}
        <View style={styles.codeWrap} pointerEvents="none">
          <Text style={styles.code}>{item.code}</Text>
        </View>
      </View>
    );
  };

  return (
    <View style={styles.page}>
      <StatusBar hidden />
      <FlatList
        ref={listRef}
        data={items}
        horizontal
        pagingEnabled
        showsHorizontalScrollIndicator={false}
        keyExtractor={(it, i) => `${it.code}-${i}`}
        renderItem={renderItem}
        getItemLayout={(_d, i) => ({ length: width, offset: width * i, index: i })}
        onMomentumScrollEnd={(e) => setIndex(Math.round(e.nativeEvent.contentOffset.x / width))}
      />
      {items.length > 1 ? (
        <>
          {index > 0 ? (
            <TouchableOpacity onPress={() => goTo(index - 1)} accessibilityRole="button" accessibilityLabel="Previous design" style={[styles.arrow, { left: Spacing.sm }]}>
              <Ionicons name="chevron-back" size={32} color={Colors.white} />
            </TouchableOpacity>
          ) : null}
          {index < items.length - 1 ? (
            <TouchableOpacity onPress={() => goTo(index + 1)} accessibilityRole="button" accessibilityLabel="Next design" style={[styles.arrow, { right: Spacing.sm }]}>
              <Ionicons name="chevron-forward" size={32} color={Colors.white} />
            </TouchableOpacity>
          ) : null}
        </>
      ) : null}
      {status !== 'ready' ? (
        <View style={styles.center} pointerEvents="box-none">
          {status === 'loading' ? <ActivityIndicator size="large" color={Colors.white} accessibilityLabel="Loading pictures" /> : null}
          {status === 'error' ? (
            <>
              <Text style={styles.message} accessibilityLiveRegion="polite">{LOAD_ERROR}</Text>
              <TouchableOpacity onPress={() => load()} accessibilityRole="button" accessibilityLabel="Try again" style={styles.retry}>
                <Text style={styles.doneText}>Try again</Text>
              </TouchableOpacity>
            </>
          ) : null}
          {status === 'toomany' ? <Text style={styles.message} accessibilityLiveRegion="polite">{TOO_MANY}</Text> : null}
          {status === 'empty' ? <Text style={styles.message}>These designs have no photo yet.</Text> : null}
        </View>
      ) : null}
      <View style={styles.topBar} pointerEvents="box-none">
        <Text style={styles.counter}>{items.length ? `${index + 1} of ${items.length}` : ''}</Text>
        <TouchableOpacity onPress={() => navigation.goBack()} accessibilityRole="button" accessibilityLabel="Done" style={styles.done}>
          <Text style={styles.doneText}>Done</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: Colors.black },
  center: { ...StyleSheet.absoluteFillObject, alignItems: 'center', justifyContent: 'center', padding: Spacing.lg },
  message: { fontSize: FontSize.xl, color: Colors.white, textAlign: 'center', marginBottom: Spacing.lg },
  retry: { minHeight: 52, minWidth: 140, paddingHorizontal: Spacing.lg, borderRadius: BorderRadius.full, backgroundColor: 'rgba(255,255,255,0.22)', alignItems: 'center', justifyContent: 'center' },
  fill: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  codeWrap: { position: 'absolute', left: 0, right: 0, bottom: Spacing.xl, alignItems: 'center' },
  code: { fontSize: 44, fontWeight: '800', color: Colors.white, letterSpacing: 1, textShadowColor: 'rgba(0,0,0,0.8)', textShadowRadius: 8 },
  topBar: { position: 'absolute', top: 0, left: 0, right: 0, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', padding: Spacing.md, paddingTop: Spacing.lg },
  counter: { fontSize: FontSize.lg, fontWeight: '600', color: Colors.white },
  done: { minHeight: 52, minWidth: 96, paddingHorizontal: Spacing.lg, borderRadius: BorderRadius.full, backgroundColor: 'rgba(255,255,255,0.22)', alignItems: 'center', justifyContent: 'center' },
  doneText: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.white },
  arrow: { position: 'absolute', top: '45%', width: 56, height: 56, borderRadius: 28, backgroundColor: 'rgba(255,255,255,0.18)', alignItems: 'center', justifyContent: 'center' },
});
