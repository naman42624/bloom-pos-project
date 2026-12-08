import React, { useCallback, useRef, useState } from 'react';
import { View, Text, StyleSheet, FlatList, TouchableOpacity, ActivityIndicator, Linking } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import api from '../services/api';
import { Colors, FontSize, Spacing, BorderRadius } from '../constants/theme';
import { showAlert, showConfirm } from '../utils/alert';
import { whatsappLinkUrl, endsLabel, linkIsActive, copyText } from '../utils/galleryLinks';

const MAX_WIDTH = 800;

export default function GalleryLinksScreen() {
  const [links, setLinks] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [copiedId, setCopiedId] = useState(null);
  const [failedId, setFailedId] = useState(null);
  const busy = useRef(false);

  const load = useCallback(async () => {
    setError('');
    try {
      const res = await api.galleryLinks();
      setLinks(res.data || []);
    } catch (e) {
      setError((e && e.message) || "We couldn't load the links. Check the connection and tap Try again.");
    } finally { setLoading(false); }
  }, []);

  useFocusEffect(useCallback(() => { load(); }, [load]));

  const copy = async (l) => {
    if (await copyText(l.url)) { setFailedId(null); setCopiedId(l.id); setTimeout(() => setCopiedId((c) => (c === l.id ? null : c)), 2000); }
    else setFailedId(l.id);
  };

  const switchOff = (l) => {
    showConfirm('Switch off this link?', 'Switch off this link? Customers who open it will see that it has ended.', async () => {
      if (busy.current) return;
      busy.current = true;
      try {
        await api.gallerySwitchOffLink(l.id);
        await load();
      } catch (e) {
        showAlert("Couldn't switch it off", (e && e.message) || 'Please try again.');
      } finally { busy.current = false; }
    }, { confirmLabel: 'Switch off', destructive: true });
  };

  const renderItem = ({ item: l }) => {
    const active = linkIsActive(l);
    return (
      <View style={[styles.card, !active && styles.cardOff]}>
        <Text style={styles.title} numberOfLines={2}>{l.title}</Text>
        <Text style={styles.line}>{l.design_count} {l.design_count === 1 ? 'design' : 'designs'} · {l.view_count} {l.view_count === 1 ? 'view' : 'views'}</Text>
        <Text style={styles.line}>Made by {l.created_by_name || 'someone'}</Text>
        <Text style={[styles.line, styles.ends, !active && { color: Colors.danger }]}>{endsLabel(l)}</Text>
        {failedId === l.id ? (
          <View>
            <Text style={styles.line}>Couldn't copy. Press and hold the link below to copy it.</Text>
            <Text selectable style={styles.url}>{l.url}</Text>
          </View>
        ) : null}
        <View style={styles.btnRow}>
          <TouchableOpacity onPress={() => copy(l)} accessibilityRole="button" accessibilityLabel={`Copy link ${l.title}`} style={styles.btn}>
            <Text style={styles.btnText}>{copiedId === l.id ? 'Copied' : 'Copy'}</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={() => Linking.openURL(whatsappLinkUrl(l.url))} accessibilityRole="button" accessibilityLabel={`Send ${l.title} on WhatsApp`} style={styles.btn}>
            <Text style={styles.btnText}>WhatsApp</Text>
          </TouchableOpacity>
          {l.can_switch_off && active ? (
            <TouchableOpacity onPress={() => switchOff(l)} accessibilityRole="button" accessibilityLabel={`Switch off ${l.title}`} style={[styles.btn, styles.btnDanger]}>
              <Text style={[styles.btnText, { color: Colors.danger }]}>Switch off</Text>
            </TouchableOpacity>
          ) : null}
        </View>
      </View>
    );
  };

  if (loading) return <View style={styles.center}><ActivityIndicator size="large" color={Colors.primary} /></View>;
  return (
    <View style={styles.page}>
      <FlatList
        style={styles.column}
        contentContainerStyle={{ padding: Spacing.md, paddingBottom: Spacing.xl }}
        data={links}
        keyExtractor={(l) => String(l.id)}
        renderItem={renderItem}
        ListEmptyComponent={error ? (
          <View style={styles.center}>
            <Text style={styles.msg}>{error}</Text>
            <TouchableOpacity onPress={() => { setLoading(true); load(); }} style={styles.retry} accessibilityRole="button"><Text style={styles.retryText}>Try again</Text></TouchableOpacity>
          </View>
        ) : <Text style={styles.msg}>No links yet. Select designs in the gallery and tap Make link.</Text>}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: Colors.background, alignItems: 'center' },
  column: { flex: 1, width: '100%', maxWidth: MAX_WIDTH },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: Spacing.lg, backgroundColor: Colors.background },
  msg: { fontSize: FontSize.md, color: Colors.textSecondary, textAlign: 'center', marginVertical: Spacing.lg },
  card: { backgroundColor: Colors.surface, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border, padding: Spacing.md, marginBottom: Spacing.sm },
  cardOff: { opacity: 0.75 },
  title: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text },
  line: { fontSize: FontSize.md, color: Colors.textSecondary, marginTop: 2 },
  url: { fontSize: FontSize.md, color: Colors.text, backgroundColor: Colors.surfaceAlt, padding: Spacing.sm, borderRadius: BorderRadius.md, marginTop: Spacing.xs },
  ends: { fontWeight: '600' },
  btnRow: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.sm, marginTop: Spacing.md },
  btn: { flexGrow: 1, minHeight: 48, paddingHorizontal: Spacing.md, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border, alignItems: 'center', justifyContent: 'center', backgroundColor: Colors.surface },
  btnDanger: { borderColor: Colors.danger },
  btnText: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  retry: { minHeight: 48, paddingHorizontal: Spacing.lg, borderRadius: BorderRadius.md, backgroundColor: Colors.primary, alignItems: 'center', justifyContent: 'center' },
  retryText: { fontSize: FontSize.md, fontWeight: '700', color: Colors.white },
});
