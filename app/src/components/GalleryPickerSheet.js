import React, { useCallback, useEffect, useRef, useState } from 'react';
import { View, Text, StyleSheet, Modal, TouchableOpacity, TextInput, ActivityIndicator, Image, FlatList } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Colors, FontSize, Spacing, BorderRadius } from '../constants/theme';
import api from '../services/api';
import { useAuth } from '../context/AuthContext';
import { mediaUrl, needsClockIn, CLOCK_IN_NO_SHOP, CLOCK_IN_FAILED } from '../utils/gallery';

const COLS = 3;

// "From gallery" in Quick Checkout: search, tap one design, it is handed back as
// { id, code, type_name } and the sheet closes. Shown to GALLERY_SELL roles only
// (the caller decides).
export default function GalleryPickerSheet({ visible, onClose, onPick }) {
  const [q, setQ] = useState('');
  const [rows, setRows] = useState([]);
  const [types, setTypes] = useState({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [clockInNeeded, setClockInNeeded] = useState(false);
  const [clockingIn, setClockingIn] = useState(false);
  const clockInLock = useRef(false);
  const { activeLocation } = useAuth();
  const reqRef = useRef(0);

  const load = useCallback(async (text) => {
    const mine = ++reqRef.current;
    setLoading(true);
    setError('');
    setClockInNeeded(false);
    try {
      const res = await api.galleryDesigns({ q: text || undefined, limit: 40 });
      if (mine !== reqRef.current) return;
      setRows(res.data || []);
    } catch (e) {
      if (mine !== reqRef.current) return;
      setRows([]);
      if (needsClockIn(e)) {
        setClockInNeeded(true);
        setError(e.message);
      } else {
        setError("We couldn't load the gallery. Check the connection and tap Try again.");
      }
    } finally {
      if (mine === reqRef.current) setLoading(false);
    }
  }, []);

  // Not clocked in (spec 2026-12-23 §5 case 5): clock in here, then load.
  const clockIn = useCallback(async () => {
    if (clockInLock.current) return;
    if (!activeLocation || !activeLocation.id) { setError(CLOCK_IN_NO_SHOP); return; }
    clockInLock.current = true;
    setClockingIn(true);
    try {
      await api.clockIn({ location_id: activeLocation.id, method: 'manual' });
      await load(q.trim());
    } catch (e) {
      setError((e && e.message) || CLOCK_IN_FAILED);
    } finally {
      clockInLock.current = false;
      setClockingIn(false);
    }
  }, [activeLocation, load, q]);

  useEffect(() => {
    if (!visible) return;
    setQ('');
    api.galleryTypes().then((r) => {
      const m = {};
      (r.data || []).forEach((t) => { m[t.id] = t.name; });
      setTypes(m);
    }).catch(() => {});
    load('');
  }, [visible, load]);

  // Debounced search; the first run on open is already covered above.
  const firstRef = useRef(true);
  useEffect(() => {
    if (!visible) { firstRef.current = true; return undefined; }
    if (firstRef.current) { firstRef.current = false; return undefined; }
    const t = setTimeout(() => load(q.trim()), 300);
    return () => clearTimeout(t);
  }, [q, visible, load]);

  const renderItem = ({ item }) => {
    const thumb = mediaUrl(item.cover && (item.cover.thumb_url || item.cover.display_url));
    return (
      <TouchableOpacity
        style={styles.tile}
        onPress={() => onPick({ id: item.id, code: item.code, type_name: types[item.type_id] || '' })}
        accessibilityRole="button"
        accessibilityLabel={`Use design ${item.code}`}
      >
        {thumb ? <Image source={{ uri: thumb }} style={styles.img} resizeMode="cover" /> : <View style={[styles.img, { backgroundColor: Colors.surfaceAlt }]} />}
        <Text style={styles.code} numberOfLines={1}>{item.code}</Text>
      </TouchableOpacity>
    );
  };

  return (
    <Modal visible={!!visible} animationType="slide" onRequestClose={onClose}>
      <View style={styles.wrap}>
        <View style={styles.header}>
          <Text style={styles.title}>Pick a design</Text>
          <TouchableOpacity onPress={onClose} accessibilityRole="button" accessibilityLabel="Close" style={styles.closeBtn}>
            <Ionicons name="close" size={26} color={Colors.text} />
          </TouchableOpacity>
        </View>
        <TextInput
          style={styles.search}
          value={q}
          onChangeText={setQ}
          placeholder="Search by code or name"
          placeholderTextColor={Colors.textLight}
          autoCapitalize="none"
          autoCorrect={false}
          accessibilityLabel="Search designs"
        />
        {loading && rows.length === 0 ? (
          <ActivityIndicator style={{ marginTop: Spacing.xl }} color={Colors.primary} />
        ) : error && clockInNeeded ? (
          <View style={styles.center}>
            <Text style={styles.msg}>{error}</Text>
            <TouchableOpacity onPress={clockIn} disabled={clockingIn} accessibilityRole="button" accessibilityState={{ busy: clockingIn }} style={styles.retry}>
              {clockingIn ? <ActivityIndicator color={Colors.white} /> : <Text style={styles.retryText}>Clock in</Text>}
            </TouchableOpacity>
            <TouchableOpacity onPress={() => load(q.trim())} disabled={clockingIn} accessibilityRole="button" style={styles.secondary}>
              <Text style={styles.secondaryText}>Try again</Text>
            </TouchableOpacity>
          </View>
        ) : error ? (
          <View style={styles.center}>
            <Text style={styles.msg}>{error}</Text>
            <TouchableOpacity onPress={() => load(q.trim())} accessibilityRole="button" style={styles.retry}>
              <Text style={styles.retryText}>Try again</Text>
            </TouchableOpacity>
          </View>
        ) : rows.length === 0 ? (
          <View style={styles.center}>
            <Text style={styles.msg}>{q.trim() ? 'No designs match. Try a different word or code.' : 'There are no designs in the gallery yet.'}</Text>
          </View>
        ) : (
          <FlatList
            data={rows}
            keyExtractor={(d) => String(d.id)}
            numColumns={COLS}
            renderItem={renderItem}
            contentContainerStyle={{ padding: Spacing.sm }}
            keyboardShouldPersistTaps="handled"
          />
        )}
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  wrap: { flex: 1, backgroundColor: Colors.background, width: '100%', maxWidth: 800, alignSelf: 'center' },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', padding: Spacing.md },
  title: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text },
  closeBtn: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  search: {
    marginHorizontal: Spacing.md, minHeight: 48, borderWidth: 1, borderColor: Colors.border,
    borderRadius: BorderRadius.md, paddingHorizontal: Spacing.md, fontSize: FontSize.md, color: Colors.text, backgroundColor: Colors.white,
  },
  tile: { flex: 1 / COLS, padding: Spacing.xs, maxWidth: `${100 / COLS}%` },
  img: { width: '100%', aspectRatio: 1, borderRadius: BorderRadius.md },
  code: { textAlign: 'center', fontSize: FontSize.sm, fontWeight: '700', color: Colors.text, marginTop: 2 },
  center: { padding: Spacing.xl, alignItems: 'center' },
  msg: { fontSize: FontSize.md, color: Colors.textSecondary, textAlign: 'center' },
  retry: { marginTop: Spacing.md, minHeight: 48, paddingHorizontal: Spacing.lg, justifyContent: 'center', backgroundColor: Colors.primary, borderRadius: BorderRadius.md },
  retryText: { color: Colors.white, fontWeight: '700', fontSize: FontSize.md },
  secondary: { marginTop: Spacing.sm, minHeight: 48, paddingHorizontal: Spacing.lg, justifyContent: 'center', alignItems: 'center', borderWidth: 1, borderColor: Colors.primary, borderRadius: BorderRadius.md },
  secondaryText: { color: Colors.primary, fontWeight: '700', fontSize: FontSize.md },
});
