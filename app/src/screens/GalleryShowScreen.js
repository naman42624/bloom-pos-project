import React, { useRef, useState } from 'react';
import {
  View, Text, StyleSheet, FlatList, TouchableOpacity, Image, Linking, Platform, useWindowDimensions, StatusBar,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Colors, FontSize, Spacing, BorderRadius } from '../constants/theme';
import { mediaUrl } from '../utils/gallery';

// Show customer: full-screen, black, swipe through designs. It is given only
// [{ code, kind, url, poster }], so there is no price here to show.
export default function GalleryShowScreen({ navigation, route }) {
  const items = (route.params && route.params.items) || [];
  const { width, height } = useWindowDimensions();
  const [index, setIndex] = useState(0);
  const listRef = useRef(null);

  const goTo = (i) => {
    if (i < 0 || i >= items.length) return;
    setIndex(i);
    if (listRef.current) listRef.current.scrollToIndex({ index: i, animated: true });
  };

  const renderItem = ({ item }) => {
    const poster = mediaUrl(item.poster);
    return (
      <View style={{ width, height }}>
        {item.kind === 'video' ? (
          Platform.OS === 'web' ? React.createElement('video', {
            src: mediaUrl(item.url), poster: poster || undefined, controls: true, playsInline: true, preload: 'metadata',
            style: { width: '100%', height: '100%', objectFit: 'contain', backgroundColor: '#000' },
          }) : (
            <TouchableOpacity onPress={() => Linking.openURL(mediaUrl(item.url))} accessibilityRole="button" accessibilityLabel={`Play video ${item.code}`} style={styles.fill}>
              {poster ? <Image source={{ uri: poster }} style={StyleSheet.absoluteFill} resizeMode="contain" /> : null}
              <Ionicons name="play-circle" size={96} color={Colors.white} />
            </TouchableOpacity>
          )
        ) : (
          <Image source={{ uri: mediaUrl(item.url) }} style={styles.fill} resizeMode="contain" accessibilityLabel={`Design ${item.code}`} />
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
  fill: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  codeWrap: { position: 'absolute', left: 0, right: 0, bottom: Spacing.xl, alignItems: 'center' },
  code: { fontSize: 44, fontWeight: '800', color: Colors.white, letterSpacing: 1, textShadowColor: 'rgba(0,0,0,0.8)', textShadowRadius: 8 },
  topBar: { position: 'absolute', top: 0, left: 0, right: 0, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', padding: Spacing.md, paddingTop: Spacing.lg },
  counter: { fontSize: FontSize.lg, fontWeight: '600', color: Colors.white },
  done: { minHeight: 52, minWidth: 96, paddingHorizontal: Spacing.lg, borderRadius: BorderRadius.full, backgroundColor: 'rgba(255,255,255,0.22)', alignItems: 'center', justifyContent: 'center' },
  doneText: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.white },
  arrow: { position: 'absolute', top: '45%', width: 56, height: 56, borderRadius: 28, backgroundColor: 'rgba(255,255,255,0.18)', alignItems: 'center', justifyContent: 'center' },
});
