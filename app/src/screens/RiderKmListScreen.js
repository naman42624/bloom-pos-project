/**
 * RiderKmListScreen — the riders at this shop and today's bike meter
 * readings (spec 2026-11-28 rider km place). Reached from "Rider km" on the
 * counter/employee dashboard and from the owner/manager Attendance hub.
 *
 *   Lakshman                                          ›
 *   Arrived 12,340 · 9:12 am · Going home: not yet
 *   Ravi                                              ›
 *   Not arrived yet
 *
 * Tapping a rider opens their km account (RiderKm), where "Add km reading"
 * opens the reading form with the rider already picked.
 * Common case: Rider km → rider → Add km reading → type the meter → Save.
 *
 * Params: { locationId? } (defaults to the active location, else the first shop).
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  View, Text, TouchableOpacity, FlatList, ActivityIndicator, RefreshControl, StyleSheet,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect } from '@react-navigation/native';
import api from '../services/api';
import { useAuth } from '../context/AuthContext';
import { riderTodayLine } from '../utils/riderKm';
import { Colors, FontSize, Spacing, BorderRadius } from '../constants/theme';

export default function RiderKmListScreen({ route, navigation }) {
  const { activeLocation, locations, locked } = useAuth();
  // The shop this device works at; a one-shop login may have none picked yet.
  const locationId = route.params?.locationId || activeLocation?.id || locations?.[0]?.id || null;
  const [riders, setRiders] = useState([]);
  const [loadState, setLoadState] = useState('loading'); // loading | ready | error
  const [refreshing, setRefreshing] = useState(false);
  const alive = useRef(true);

  const load = useCallback(async () => {
    if (!locationId) return;
    try {
      const res = await api.getKmRiders(locationId);
      if (!alive.current) return;
      setRiders((res && res.data) || []);
      setLoadState('ready');
    } catch {
      // Keep what was shown; only a first load with nothing shows the error.
      if (alive.current) setLoadState((s) => (s === 'ready' ? 'ready' : 'error'));
    }
  }, [locationId]);

  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => { setRiders([]); setLoadState('loading'); }, [locationId]);
  useFocusEffect(useCallback(() => { load(); }, [load]));
  // The PIN lock no longer blurs the screen: refresh on unlock.
  const wasLocked = useRef(locked);
  useEffect(() => {
    if (wasLocked.current && !locked) load();
    wasLocked.current = locked;
  }, [locked, load]);

  const onRefresh = async () => { setRefreshing(true); await load(); setRefreshing(false); };

  if (!locationId) {
    return <View style={styles.center}><Text style={styles.hint}>Pick a shop first, then open Rider km again.</Text></View>;
  }
  if (loadState === 'loading') {
    return <View style={styles.center}><ActivityIndicator color={Colors.primary} size="large" /></View>;
  }
  if (loadState === 'error') {
    return (
      <View style={styles.center}>
        <Text style={styles.hint}>Couldn&apos;t load the riders. Check the connection.</Text>
        <TouchableOpacity
          style={styles.outlineBtn}
          onPress={() => { setLoadState('loading'); load(); }}
          accessibilityRole="button"
        >
          <Text style={styles.outlineText}>Try again</Text>
        </TouchableOpacity>
      </View>
    );
  }

  const renderRow = ({ item: r }) => {
    const line = riderTodayLine(r);
    const left = r.is_active === false;
    return (
      <TouchableOpacity
        style={styles.row}
        onPress={() => navigation.navigate('RiderKm', { userId: r.id, name: r.name, locationId })}
        accessibilityRole="button"
        accessibilityLabel={`${r.name}. ${line}.${left ? ' Has left.' : ''} Tap to see the km or add a reading.`}
      >
        <View style={styles.rowText}>
          <Text style={styles.name}>{r.name}</Text>
          <Text style={styles.today}>{line}</Text>
          {left && <Text style={styles.today}>Has left · settle the last time</Text>}
        </View>
        <Ionicons name="chevron-forward" size={22} color={Colors.textSecondary} />
      </TouchableOpacity>
    );
  };

  return (
    <FlatList
      style={styles.container}
      contentContainerStyle={styles.list}
      data={riders}
      keyExtractor={(r) => String(r.id)}
      renderItem={renderRow}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
      ListEmptyComponent={<Text style={[styles.hint, styles.empty]}>No riders at this shop.</Text>}
    />
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background },
  list: { padding: Spacing.md, width: '100%', maxWidth: 800, alignSelf: 'center' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: Spacing.lg, gap: Spacing.md, backgroundColor: Colors.background },
  hint: { fontSize: FontSize.md, color: Colors.textSecondary, textAlign: 'center' },
  empty: { marginTop: Spacing.xl },
  row: {
    flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, minHeight: 64,
    backgroundColor: Colors.surface, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border,
    paddingHorizontal: Spacing.md, paddingVertical: Spacing.sm, marginBottom: Spacing.sm,
  },
  rowText: { flex: 1, gap: 2 },
  name: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text },
  today: { fontSize: FontSize.md, color: Colors.textSecondary, fontVariant: ['tabular-nums'] },
  outlineBtn: {
    minHeight: 52, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.primary, backgroundColor: Colors.surface,
    alignItems: 'center', justifyContent: 'center', paddingHorizontal: Spacing.lg,
  },
  outlineText: { color: Colors.primary, fontSize: FontSize.md, fontWeight: '700' },
});
