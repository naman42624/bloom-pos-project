import React, { useEffect, useRef, useState } from 'react';
import { View, Text, StyleSheet, Modal, TouchableOpacity, TextInput, ActivityIndicator, Linking, ScrollView } from 'react-native';
import { Colors, FontSize, Spacing, BorderRadius } from '../constants/theme';
import api from '../services/api';
import { showAlert } from '../utils/alert';
import { whatsappLinkUrl, copyText, EXPIRY_CHOICES } from '../utils/galleryLinks';

function Chip({ label, active, onPress }) {
  return (
    <TouchableOpacity onPress={onPress} accessibilityRole="button" accessibilityState={{ selected: !!active }} style={[styles.chip, active && styles.chipOn]}>
      <Text style={[styles.chipText, active && styles.chipTextOn]}>{label}</Text>
    </TouchableOpacity>
  );
}

// Props: visible, onClose, selectedIds (may be empty), view = { filter, sort, total, title } for "Everything in this view".
// From a single design, pass view = null and defaultTitle (the code): only the picked designs go in.
export default function GalleryLinkSheet({ visible, onClose, selectedIds, view, defaultTitle }) {
  const hasSel = selectedIds && selectedIds.length > 0;
  const [source, setSource] = useState('view');
  const [title, setTitle] = useState('');
  const [days, setDays] = useState(30);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [made, setMade] = useState(null);
  const [copied, setCopied] = useState(false);
  const lock = useRef(false);

  const selTitle = () => defaultTitle || `${selectedIds.length} ${selectedIds.length === 1 ? 'design' : 'designs'}`;
  useEffect(() => {
    if (!visible) return;
    setMade(null); setError(''); setCopied(false);
    const src = hasSel ? 'selected' : 'view';
    setSource(src);
    setTitle(src === 'selected' ? selTitle() : (view && view.title) || `${(view && view.total) || 0} designs`);
    api.galleryLinkDefaults().then((r) => { if (r && r.data) setDays(r.data.default_days); }).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);

  const pickSource = (src) => {
    setSource(src);
    setTitle(src === 'selected' ? selTitle() : (view && view.title) || `${(view && view.total) || 0} designs`);
  };

  const create = async () => {
    if (lock.current) return;
    const name = title.trim();
    if (!name) { setError('Give the link a short name.'); return; }
    lock.current = true; setBusy(true); setError('');
    try {
      const body = source === 'selected'
        ? { title: name, expires_days: days, design_ids: selectedIds }
        : { title: name, expires_days: days, filter: view.filter, sort: view.sort };
      const res = await api.galleryCreateLink(body);
      setMade(res.data);
    } catch (e) {
      setError((e && e.message) || "Couldn't make the link. Check the connection and tap Make link again.");
    } finally { lock.current = false; setBusy(false); }
  };

  const copy = async () => {
    const ok = await copyText(made.url);
    if (ok) setCopied(true); else showAlert("Couldn't copy", 'Press and hold the link below to copy it.');
  };

  const whatsapp = () => Linking.openURL(whatsappLinkUrl(made.url));

  return (
    <Modal visible={!!visible} transparent animationType="slide" onRequestClose={busy ? undefined : onClose}>
      <View style={styles.back}>
        <TouchableOpacity style={{ flex: 1 }} activeOpacity={1} onPress={busy ? undefined : onClose} accessibilityLabel="Close" />
        <View style={styles.sheet}>
          {made ? (
            <View>
              <Text style={styles.title}>Link is ready</Text>
              <Text selectable style={styles.url}>{made.url}</Text>
              <TouchableOpacity onPress={copy} accessibilityRole="button" style={styles.primary}><Text style={styles.primaryText}>{copied ? 'Copied' : 'Copy link'}</Text></TouchableOpacity>
              <TouchableOpacity onPress={whatsapp} accessibilityRole="button" style={styles.secondary}><Text style={styles.secondaryText}>Send on WhatsApp</Text></TouchableOpacity>
              <TouchableOpacity onPress={onClose} accessibilityRole="button" style={styles.cancel}><Text style={styles.cancelText}>Done</Text></TouchableOpacity>
            </View>
          ) : (
            <ScrollView keyboardShouldPersistTaps="handled" style={{ maxHeight: 560 }}>
              <Text style={styles.title}>Make a link for customers</Text>
              {hasSel && !view ? (
                <Text style={styles.note}>{defaultTitle || `${selectedIds.length} ${selectedIds.length === 1 ? 'design' : 'designs'}`}</Text>
              ) : hasSel ? (
                <View style={styles.row}>
                  <Chip label={`These ${selectedIds.length} selected`} active={source === 'selected'} onPress={() => pickSource('selected')} />
                  <Chip label="Everything in this view" active={source === 'view'} onPress={() => pickSource('view')} />
                </View>
              ) : (
                <Text style={styles.note}>All {(view && view.total) || 0} designs in this view</Text>
              )}
              <Text style={styles.label}>Name</Text>
              <TextInput value={title} onChangeText={setTitle} maxLength={80} style={styles.input} accessibilityLabel="Link name" placeholder="For example: Wedding trays" placeholderTextColor={Colors.textSecondary} />
              <Text style={styles.label}>Link ends</Text>
              <View style={styles.row}>
                {EXPIRY_CHOICES.map((c) => <Chip key={c.days} label={c.label} active={days === c.days} onPress={() => setDays(c.days)} />)}
              </View>
              {error ? <Text style={styles.error}>{error}</Text> : null}
              <TouchableOpacity onPress={create} disabled={busy} accessibilityRole="button" accessibilityState={{ disabled: busy }} style={[styles.primary, busy && { opacity: 0.5 }]}>
                {busy ? <ActivityIndicator color={Colors.white} /> : <Text style={styles.primaryText}>Make link</Text>}
              </TouchableOpacity>
              <TouchableOpacity onPress={onClose} disabled={busy} accessibilityRole="button" style={styles.cancel}><Text style={styles.cancelText}>Cancel</Text></TouchableOpacity>
            </ScrollView>
          )}
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  back: { flex: 1, backgroundColor: 'rgba(0,0,0,0.4)', alignItems: 'center' },
  sheet: { width: '100%', maxWidth: 800, backgroundColor: Colors.surface, borderTopLeftRadius: BorderRadius.lg, borderTopRightRadius: BorderRadius.lg, padding: Spacing.md },
  title: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text, marginBottom: Spacing.sm },
  note: { fontSize: FontSize.md, color: Colors.textSecondary },
  label: { fontSize: FontSize.sm, fontWeight: '600', color: Colors.textSecondary, marginTop: Spacing.md, marginBottom: Spacing.xs },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.sm },
  chip: { minHeight: 48, paddingHorizontal: Spacing.md, borderRadius: BorderRadius.full, borderWidth: 1, borderColor: Colors.border, backgroundColor: Colors.surface, alignItems: 'center', justifyContent: 'center' },
  chipOn: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  chipText: { fontSize: FontSize.md, color: Colors.text, fontWeight: '500' },
  chipTextOn: { color: Colors.white, fontWeight: '700' },
  input: { minHeight: 52, borderWidth: 1, borderColor: Colors.border, borderRadius: BorderRadius.md, paddingHorizontal: Spacing.md, fontSize: FontSize.lg, color: Colors.text, backgroundColor: Colors.surface },
  error: { color: Colors.danger, fontSize: FontSize.md, marginTop: Spacing.md },
  url: { fontSize: FontSize.md, color: Colors.text, backgroundColor: Colors.surfaceAlt, padding: Spacing.md, borderRadius: BorderRadius.md, marginBottom: Spacing.sm },
  primary: { marginTop: Spacing.lg, minHeight: 56, borderRadius: BorderRadius.md, backgroundColor: Colors.primary, alignItems: 'center', justifyContent: 'center' },
  primaryText: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.white },
  secondary: { marginTop: Spacing.sm, minHeight: 56, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.primary, alignItems: 'center', justifyContent: 'center' },
  secondaryText: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.primary },
  cancel: { minHeight: 48, alignItems: 'center', justifyContent: 'center', marginTop: Spacing.sm },
  cancelText: { fontSize: FontSize.md, fontWeight: '600', color: Colors.textSecondary },
});
