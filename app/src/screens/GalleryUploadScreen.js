import React, { useCallback, useEffect, useRef, useState } from 'react';
import { View, Text, StyleSheet, ScrollView, TouchableOpacity, ActivityIndicator, Platform } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as ImagePicker from 'expo-image-picker';
import api from '../services/api';
import { Colors, FontSize, Spacing, BorderRadius } from '../constants/theme';
import { uploadSummary, markGalleryDirty, canEditGallery, archivedUploadCopy } from '../utils/gallery';
import { useAuth } from '../context/AuthContext';
import { runUploadQueue, retryFailed, shouldBlockLeave } from '../utils/uploadQueue';
import { appAlert, showConfirm } from '../utils/alert';

const STATUS_ICON = {
  waiting: { name: 'time-outline', color: Colors.textSecondary },
  uploading: { name: 'cloud-upload-outline', color: Colors.primary },
  added: { name: 'checkmark-circle', color: Colors.success },
  duplicate: { name: 'repeat', color: Colors.textSecondary },
  archived: { name: 'archive-outline', color: Colors.warning },
  restored: { name: 'checkmark-circle', color: Colors.success },
  failed: { name: 'close-circle', color: Colors.danger },
};
const STATUS_TEXT = { waiting: 'Waiting', uploading: 'Uploading…', added: 'Added', duplicate: 'Already in gallery', archived: 'Archived', restored: 'Brought back', failed: 'Failed' };

// "2026:12:08 10:30:00" (EXIF) -> ISO, best effort.
function exifToIso(s) {
  const m = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(String(s || ''));
  if (!m) return undefined;
  const d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

// One picked asset -> what the queue carries.
function toItem(asset, idx) {
  const name = asset.fileName || (asset.file && asset.file.name) || `photo-${idx + 1}`;
  if (Platform.OS === 'web' && asset.file) {
    const t = asset.file.lastModified;
    return { name, payload: asset.file, takenAt: t ? new Date(t).toISOString() : undefined };
  }
  const type = asset.mimeType || (asset.type === 'video' ? 'video/mp4' : 'image/jpeg');
  return {
    name,
    payload: { uri: asset.uri, name, type },
    takenAt: exifToIso(asset.exif && (asset.exif.DateTimeOriginal || asset.exif.DateTime)),
  };
}

export default function GalleryUploadScreen({ navigation }) {
  const { user } = useAuth();
  const canEdit = canEditGallery(user && user.role);
  const [types, setTypes] = useState([]);
  const [typeId, setTypeId] = useState(null); // null = Not sure (Other)
  const [rows, setRows] = useState([]); // [{ name, status, message, design }]
  const [restoring, setRestoring] = useState(null); // design id being brought back
  const [running, setRunning] = useState(false);
  const [summary, setSummary] = useState(null);
  const itemsRef = useRef([]);
  const resultsRef = useRef([]);
  const typeRef = useRef(null);
  typeRef.current = typeId;

  useEffect(() => {
    api.galleryTypes().then((r) => setTypes((r.data || []).filter((t) => t.is_active))).catch(() => {});
  }, []);

  // Leaving mid-upload would silently lose any file that then fails.
  const runningRef = useRef(false);
  const leavingRef = useRef(false);
  runningRef.current = running;
  useEffect(() => {
    const unsub = navigation.addListener('beforeRemove', (e) => {
      if (!shouldBlockLeave({ running: runningRef.current, leaving: leavingRef.current })) return;
      e.preventDefault();
      showConfirm(
        'Photos are still uploading',
        "Photos are still uploading. Leave anyway? Any that fail won't be retried.",
        () => { leavingRef.current = true; navigation.dispatch(e.data.action); },
        { confirmLabel: 'Leave', cancelLabel: 'Stay', destructive: true },
      );
    });
    return unsub;
  }, [navigation]);
  useEffect(() => {
    if (Platform.OS !== 'web' || !running || typeof window === 'undefined') return undefined;
    const warn = (e) => { e.preventDefault(); e.returnValue = ''; return ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [running]);

  const uploadOne = useCallback(async (file) => {
    const item = itemsRef.current.find((it) => it.payload === file);
    const res = await api.galleryUpload(file, { type_id: typeRef.current || '', taken_at: item && item.takenAt });
    const data = (res && res.data) || {};
    if (data.status === 'archived_duplicate') return { status: 'archived', design: data.design };
    return { status: data.status === 'duplicate' ? 'duplicate' : 'added', design: data.design };
  }, []);

  const onChange = useCallback((i, status, message, design) => {
    setRows((prev) => prev.map((r, k) => (k === i ? {
      ...r,
      status,
      message: status === 'failed' ? message : status === 'archived' && design ? archivedUploadCopy(design.code, canEdit) : '',
      design: design || r.design,
    } : r)));
  }, [canEdit]);

  // Owner/manager: bring an archived design back from the upload list.
  const unarchive = async (design) => {
    if (restoring) return;
    setRestoring(design.id);
    try {
      await api.galleryUnarchive(design.id);
      markGalleryDirty();
      setRows((prev) => prev.map((r) => (r.status === 'archived' && r.design && r.design.id === design.id
        ? { ...r, status: 'restored', message: `${design.code} is back in the gallery.` } : r)));
    } catch (e) {
      appAlert("Couldn't bring it back", (e && e.message) || 'Check the connection and tap Unarchive again.');
    } finally {
      setRestoring(null);
    }
  };

  const finish = (out) => {
    resultsRef.current = out.results;
    // An archived match was skipped too; its row says it was archived.
    setSummary({ added: out.added, duplicate: out.duplicate + (out.archived || 0), failed: out.failed });
    if (out.added > 0) markGalleryDirty();
  };

  const pick = async () => {
    if (running) return;
    if (Platform.OS !== 'web') {
      const { status } = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (status !== 'granted') {
        appAlert('Photos are blocked', 'Allow photo access for this app in your phone settings, then tap Choose photos again.');
        return;
      }
    }
    let result;
    try {
      result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images', 'videos'],
        allowsMultipleSelection: true,
        selectionLimit: 0,
        preferredAssetRepresentationMode: 'compatible',
        exif: true,
        quality: 1,
      });
    } catch (e) {
      appAlert('Could not open photos', 'Please try again.');
      return;
    }
    if (result.canceled || !result.assets || result.assets.length === 0) return;
    const items = result.assets.map(toItem);
    itemsRef.current = items;
    setSummary(null);
    setRows(items.map((it) => ({ name: it.name, status: 'waiting', message: '' })));
    setRunning(true);
    try {
      finish(await runUploadQueue(items.map((it) => it.payload), uploadOne, { onChange }));
    } finally {
      setRunning(false);
    }
  };

  const retry = async () => {
    if (running || !summary || summary.failed === 0) return;
    setRunning(true);
    try {
      const prev = resultsRef.current;
      const out = await retryFailed(prev, uploadOne, { onChange });
      finish(out);
    } finally {
      setRunning(false);
    }
  };

  const tagNow = () => navigation.navigate('Gallery', { toTag: Date.now() });
  const text = summary ? uploadSummary(summary) : '';

  return (
    <View style={styles.page}>
      <ScrollView style={styles.column} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Text style={styles.label}>What are these?</Text>
        <View style={styles.chipWrap}>
          <TouchableOpacity onPress={() => setTypeId(null)} disabled={running} accessibilityRole="button" accessibilityState={{ selected: typeId === null }} style={[styles.chip, typeId === null && styles.chipOn]}>
            <Text style={[styles.chipText, typeId === null && styles.chipTextOn]}>Not sure</Text>
          </TouchableOpacity>
          {types.filter((t) => t.name !== 'Other').map((t) => (
            <TouchableOpacity key={t.id} onPress={() => setTypeId(t.id)} disabled={running} accessibilityRole="button" accessibilityState={{ selected: typeId === t.id }} style={[styles.chip, typeId === t.id && styles.chipOn]}>
              <Text style={[styles.chipText, typeId === t.id && styles.chipTextOn]}>{t.name}</Text>
            </TouchableOpacity>
          ))}
        </View>

        <TouchableOpacity onPress={pick} disabled={running} accessibilityRole="button" style={[styles.primary, running && styles.disabled]}>
          <Ionicons name="images-outline" size={24} color={Colors.white} />
          <Text style={styles.primaryText}>Choose photos</Text>
        </TouchableOpacity>
        <Text style={styles.hint}>You can pick many at once, photos and videos.</Text>

        {summary ? (
          <View style={styles.summaryBox} accessibilityLiveRegion="polite">
            <Text style={styles.summaryText}>{text}</Text>
            {summary.failed > 0 ? (
              <TouchableOpacity onPress={retry} disabled={running} accessibilityRole="button" style={[styles.secondary, running && styles.disabled]}>
                <Text style={styles.secondaryText}>Retry the {summary.failed} that failed</Text>
              </TouchableOpacity>
            ) : null}
            {summary.added > 0 && canEdit ? (
              <TouchableOpacity onPress={tagNow} disabled={running} accessibilityRole="button" style={styles.secondary}>
                <Text style={styles.secondaryText}>Tag them now</Text>
              </TouchableOpacity>
            ) : null}
            {summary.added > 0 && !canEdit ? (
              <>
                <Text style={styles.hint}>A manager will tag these.</Text>
                <TouchableOpacity onPress={() => navigation.navigate('Gallery')} disabled={running} accessibilityRole="button" style={styles.secondary}>
                  <Text style={styles.secondaryText}>Back to gallery</Text>
                </TouchableOpacity>
              </>
            ) : null}
          </View>
        ) : null}

        {rows.map((r, i) => {
          const icon = STATUS_ICON[r.status];
          return (
            <View key={`${i}-${r.name}`} style={styles.row}>
              {r.status === 'uploading'
                ? <ActivityIndicator size="small" color={Colors.primary} style={styles.rowIcon} />
                : <Ionicons name={icon.name} size={24} color={icon.color} style={styles.rowIcon} />}
              <View style={{ flex: 1 }}>
                <Text style={styles.rowName} numberOfLines={1}>{r.name}</Text>
                <Text style={[styles.rowStatus, r.status === 'failed' && { color: Colors.danger }, r.status === 'archived' && { color: Colors.text, fontSize: FontSize.md }]}>
                  {(r.status === 'failed' || r.status === 'archived' || r.status === 'restored') && r.message ? r.message : STATUS_TEXT[r.status]}
                </Text>
              </View>
              {r.status === 'archived' && canEdit && r.design ? (
                <TouchableOpacity
                  onPress={() => unarchive(r.design)}
                  disabled={!!restoring}
                  accessibilityRole="button"
                  accessibilityLabel={`Unarchive ${r.design.code}`}
                  style={[styles.unarchiveBtn, restoring && styles.disabled]}
                >
                  {restoring === r.design.id ? <ActivityIndicator size="small" color={Colors.primary} /> : <Text style={styles.secondaryText}>Unarchive</Text>}
                </TouchableOpacity>
              ) : null}
            </View>
          );
        })}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: Colors.background, alignItems: 'center' },
  column: { flex: 1, width: '100%', maxWidth: 800 },
  content: { padding: Spacing.md, paddingBottom: Spacing.xl },
  label: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text, marginBottom: Spacing.sm },
  chipWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.sm, marginBottom: Spacing.lg },
  chip: { minHeight: 48, justifyContent: 'center', paddingHorizontal: Spacing.md, borderRadius: BorderRadius.full, backgroundColor: Colors.surface, borderWidth: 1, borderColor: Colors.border },
  chipOn: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  chipText: { fontSize: FontSize.md, color: Colors.text, fontWeight: '500' },
  chipTextOn: { color: Colors.white },
  primary: { flexDirection: 'row', gap: Spacing.sm, minHeight: 56, borderRadius: BorderRadius.md, backgroundColor: Colors.primary, alignItems: 'center', justifyContent: 'center' },
  primaryText: { color: Colors.white, fontSize: FontSize.lg, fontWeight: '700' },
  disabled: { opacity: 0.5 },
  hint: { fontSize: FontSize.sm, color: Colors.textSecondary, marginTop: Spacing.xs, marginBottom: Spacing.md, textAlign: 'center' },
  summaryBox: { backgroundColor: Colors.surface, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border, padding: Spacing.md, marginBottom: Spacing.md, gap: Spacing.sm },
  summaryText: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  secondary: { minHeight: 48, borderRadius: BorderRadius.md, backgroundColor: Colors.primaryGlow, alignItems: 'center', justifyContent: 'center', paddingHorizontal: Spacing.md },
  secondaryText: { fontSize: FontSize.md, fontWeight: '600', color: Colors.primary },
  row: { flexDirection: 'row', alignItems: 'center', minHeight: 52, paddingVertical: Spacing.xs, borderBottomWidth: 1, borderBottomColor: Colors.border },
  rowIcon: { width: 28, marginRight: Spacing.sm },
  rowName: { fontSize: FontSize.md, color: Colors.text },
  rowStatus: { fontSize: FontSize.sm, color: Colors.textSecondary },
  unarchiveBtn: { minHeight: 44, minWidth: 104, marginLeft: Spacing.sm, paddingHorizontal: Spacing.md, borderRadius: BorderRadius.md, backgroundColor: Colors.primaryGlow, alignItems: 'center', justifyContent: 'center' },
});
