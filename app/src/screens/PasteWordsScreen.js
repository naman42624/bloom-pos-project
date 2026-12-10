import React, { useState, useCallback } from 'react';
import { View, Text, StyleSheet, ScrollView, TextInput, TouchableOpacity, ActivityIndicator, RefreshControl } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { Ionicons } from '@expo/vector-icons';
import api from '../services/api';
import useSubmitGuard from '../hooks/useSubmitGuard';
import { Colors, FontSize, Spacing, BorderRadius } from '../constants/theme';
import { appAlert, showConfirm } from '../utils/alert';
import { labelChoices, LABEL_NAMES, BUILT_IN_WORDS } from '../utils/pasteOrder';
import LabelPickerSheet, { LabelChip } from '../components/paste/LabelPickerSheet';

// Learned words never mean Vendor (vendors are matched from the owner's own list).
const CHOICES = labelChoices(false);

// Settings → "WhatsApp order words" (spec 5.4), owner and managers: the words the app
// learned for reading pasted orders, plus the built-in ones (fixed).
export default function PasteWordsScreen() {
  const [words, setWords] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  // The add/edit form: editingId null = adding a new word.
  const [editingId, setEditingId] = useState(null);
  const [phrase, setPhrase] = useState('');
  const [meaning, setMeaning] = useState(null);
  const [formError, setFormError] = useState('');
  const [saving, setSaving] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const guardSubmit = useSubmitGuard();

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const res = await api.getPasteWords();
      setWords(res?.data || []);
    } catch (e) {
      setLoadError('Could not load the words. Pull down to try again.');
    } finally {
      setLoading(false);
    }
  }, []);

  useFocusEffect(useCallback(() => { load(); }, [load]));

  const resetForm = () => { setEditingId(null); setPhrase(''); setMeaning(null); setFormError(''); };

  const startEdit = (w) => { setEditingId(w.id); setPhrase(w.phrase); setMeaning(w.meaning); setFormError(''); };

  const save = async () => {
    const p = phrase.trim();
    if (!p) { setFormError('Type the word or short phrase, like "venue".'); return; }
    if (!meaning) { setFormError('Tap "Pick what it means" and choose a label.'); return; }
    setSaving(true);
    setFormError('');
    try {
      if (editingId) await api.updatePasteWord(editingId, { phrase: p, meaning });
      else await api.addPasteWord({ phrase: p, meaning });
      resetForm();
      await load();
    } catch (e) {
      setFormError(e.message || 'Could not save the word. Try again.');
    } finally {
      setSaving(false);
    }
  };

  const remove = (w) => {
    showConfirm('Delete this word?', `"${w.phrase}" will no longer be read as ${LABEL_NAMES[w.meaning] || w.meaning}.`, async () => {
      try {
        await api.deletePasteWord(w.id);
        if (editingId === w.id) resetForm();
        await load();
      } catch (e) {
        appAlert('Word not deleted', `${e.message || 'Could not delete the word.'} Pull down to refresh and try again.`);
      }
    }, { confirmLabel: 'Delete', cancelLabel: 'Keep', destructive: true });
  };

  return (
    <>
      <ScrollView
        style={styles.container}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        refreshControl={<RefreshControl refreshing={false} onRefresh={load} colors={[Colors.primary]} />}
      >
        <Text style={styles.intro}>
          When a pasted WhatsApp message uses its own word for something, like "Venue" for the address, save it here
          (or tap Yes when the paste screen asks). Saved words win over the built-in ones.
        </Text>

        <View style={styles.card}>
          <Text style={styles.cardTitle}>{editingId ? 'Change word' : 'Add a word'}</Text>
          <Text style={styles.fieldLabel}>Word or short phrase</Text>
          <TextInput
            style={styles.input}
            value={phrase}
            onChangeText={setPhrase}
            placeholder="e.g. venue"
            placeholderTextColor={Colors.textLight}
            autoCapitalize="none"
            maxLength={60}
            accessibilityLabel="Word or short phrase"
          />
          <Text style={styles.fieldLabel}>Means</Text>
          <TouchableOpacity style={styles.pickButton} onPress={() => setPickerOpen(true)} accessibilityRole="button">
            <Text style={[styles.pickButtonText, !meaning && { color: Colors.textSecondary }]}>
              {meaning ? LABEL_NAMES[meaning] : 'Pick what it means'}
            </Text>
            <Ionicons name="chevron-down" size={20} color={Colors.textSecondary} />
          </TouchableOpacity>
          {formError ? <Text style={styles.error}>{formError}</Text> : null}
          <View style={styles.formButtons}>
            {editingId ? (
              <TouchableOpacity style={styles.secondaryButton} onPress={resetForm} accessibilityRole="button">
                <Text style={styles.secondaryButtonText}>Cancel</Text>
              </TouchableOpacity>
            ) : null}
            <TouchableOpacity
              style={[styles.primaryButton, saving && { opacity: 0.6 }]}
              onPress={guardSubmit(save)}
              disabled={saving}
              accessibilityRole="button"
            >
              {saving ? <ActivityIndicator color={Colors.white} /> : <Text style={styles.primaryButtonText}>{editingId ? 'Save change' : 'Add word'}</Text>}
            </TouchableOpacity>
          </View>
        </View>

        <Text style={styles.section}>Saved words</Text>
        {loading && !words.length ? <ActivityIndicator color={Colors.primary} style={{ marginVertical: Spacing.md }} /> : null}
        {loadError ? (
          <TouchableOpacity onPress={load} accessibilityRole="button" style={styles.retry}>
            <Text style={styles.error}>{loadError}</Text>
            <Text style={styles.retryText}>Tap to try again</Text>
          </TouchableOpacity>
        ) : null}
        {!loading && !loadError && !words.length ? (
          <Text style={styles.empty}>No saved words yet. Add one above, or tap Yes when the paste screen offers one.</Text>
        ) : null}
        {words.map((w) => (
          <View key={w.id} style={styles.wordRow}>
            <Text style={styles.phrase}>{w.phrase}</Text>
            <Ionicons name="arrow-forward" size={16} color={Colors.textSecondary} />
            <LabelChip label={w.meaning} accessibilityLabel={`Means ${LABEL_NAMES[w.meaning] || w.meaning}`} />
            <View style={{ flex: 1 }} />
            <TouchableOpacity onPress={() => startEdit(w)} style={styles.iconBtn} accessibilityRole="button" accessibilityLabel={`Change ${w.phrase}`}>
              <Ionicons name="create-outline" size={22} color={Colors.text} />
            </TouchableOpacity>
            <TouchableOpacity onPress={() => remove(w)} style={styles.iconBtn} accessibilityRole="button" accessibilityLabel={`Delete ${w.phrase}`}>
              <Ionicons name="trash-outline" size={22} color={Colors.error} />
            </TouchableOpacity>
          </View>
        ))}

        <Text style={styles.section}>Built-in words (fixed)</Text>
        {BUILT_IN_WORDS.map((b) => (
          <View key={b.label} style={styles.builtInRow}>
            <View style={styles.builtInLabel}><LabelChip label={b.label} accessibilityLabel={LABEL_NAMES[b.label]} /></View>
            <Text style={styles.builtInPhrases}>{b.phrases.join(', ')}</Text>
          </View>
        ))}
      </ScrollView>

      <LabelPickerSheet
        visible={pickerOpen}
        title={phrase.trim() ? `What does "${phrase.trim()}" mean?` : 'What does this word mean?'}
        choices={CHOICES}
        current={meaning}
        onPick={(m) => { setMeaning(m); setPickerOpen(false); setFormError(''); }}
        onClose={() => setPickerOpen(false)}
      />
    </>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background },
  content: { padding: Spacing.md, paddingBottom: 60, alignSelf: 'center', maxWidth: 800, width: '100%' },
  intro: { fontSize: FontSize.md, color: Colors.textSecondary, lineHeight: 22 },
  card: {
    marginTop: Spacing.md, backgroundColor: Colors.surface, borderRadius: BorderRadius.lg, borderWidth: 1,
    borderColor: Colors.border, padding: Spacing.md,
  },
  cardTitle: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text },
  fieldLabel: { fontSize: FontSize.sm, fontWeight: '700', color: Colors.textSecondary, marginTop: Spacing.md, marginBottom: 4 },
  input: {
    minHeight: 48, backgroundColor: Colors.surface, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border,
    paddingHorizontal: Spacing.md - 4, fontSize: FontSize.md, color: Colors.text,
  },
  pickButton: {
    minHeight: 48, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: Spacing.md - 4,
    borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border, backgroundColor: Colors.surface,
  },
  pickButtonText: { fontSize: FontSize.md, color: Colors.text, fontWeight: '600' },
  error: { fontSize: FontSize.md, color: Colors.error, marginTop: Spacing.sm },
  formButtons: { flexDirection: 'row', justifyContent: 'flex-end', gap: Spacing.sm, marginTop: Spacing.md },
  primaryButton: {
    minHeight: 48, minWidth: 140, paddingHorizontal: Spacing.md, borderRadius: BorderRadius.lg,
    backgroundColor: Colors.primary, alignItems: 'center', justifyContent: 'center',
  },
  primaryButtonText: { fontSize: FontSize.md, fontWeight: '700', color: Colors.white },
  secondaryButton: {
    minHeight: 48, paddingHorizontal: Spacing.md, borderRadius: BorderRadius.lg, borderWidth: 1,
    borderColor: Colors.border, backgroundColor: Colors.surface, alignItems: 'center', justifyContent: 'center',
  },
  secondaryButtonText: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  section: { fontSize: FontSize.sm, fontWeight: '700', color: Colors.textSecondary, marginTop: Spacing.lg, marginBottom: Spacing.sm, textTransform: 'uppercase' },
  retry: { paddingVertical: Spacing.sm },
  retryText: { fontSize: FontSize.md, color: Colors.primary, fontWeight: '700', marginTop: 4 },
  empty: { fontSize: FontSize.md, color: Colors.textSecondary },
  wordRow: {
    flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: Spacing.sm, backgroundColor: Colors.surface,
    borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border, paddingVertical: 4,
    paddingHorizontal: Spacing.md - 4, marginBottom: Spacing.sm,
  },
  phrase: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text },
  iconBtn: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  builtInRow: {
    flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, paddingVertical: Spacing.xs,
    borderBottomWidth: 1, borderBottomColor: Colors.border,
  },
  builtInLabel: { width: 170 },
  builtInPhrases: { flex: 1, fontSize: FontSize.md, color: Colors.textSecondary },
});
