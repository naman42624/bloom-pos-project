// Import old slips from an Excel or CSV sheet. Web only in this pass.
import React, { useState, useRef } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, ScrollView, Modal, Platform } from 'react-native';
import api from '../../services/api';
import Button from '../Button';
import useSubmitGuard from '../../hooks/useSubmitGuard';
import { FIELD_LABELS, COUNT_LABELS, importSummary } from '../../utils/slipForm';
import { Colors, FontSize, Spacing, BorderRadius, TouchTarget } from '../../constants/theme';

export const NATIVE_IMPORT_COPY = 'Importing a sheet works on a computer. Open the app in a web browser.';
const FIELD_ORDER = ['sender_name', 'sender_phone', 'receiver_name', 'receiver_phone', 'address', 'relation', 'occasion', 'date', 'card_message', 'items_text', 'amount', 'note'];
const BAD_SHOWN = 20;

const label = (f) => (f === 'skip' ? 'Skip this column' : FIELD_LABELS[f] || f);

function Chip({ label: t, on, onPress }) {
  return (
    <TouchableOpacity style={[styles.chip, on && styles.chipOn]} onPress={onPress} accessibilityRole="button" accessibilityState={{ selected: !!on }}>
      <Text style={[styles.chipText, on && styles.chipTextOn]}>{t}</Text>
    </TouchableOpacity>
  );
}

function FieldPicker({ visible, current, onPick, onClose }) {
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <View style={styles.sheet}>
          <Text style={styles.sheetTitle}>What is in this column?</Text>
          <ScrollView>
            {[...FIELD_ORDER, 'skip'].map((f) => (
              <TouchableOpacity key={f} style={[styles.option, current === f && styles.optionOn]} onPress={() => onPick(f)} accessibilityRole="button"
                accessibilityState={{ selected: current === f }}>
                <Text style={[styles.optionText, current === f && styles.chipTextOn]}>{label(f)}</Text>
              </TouchableOpacity>
            ))}
          </ScrollView>
          <TouchableOpacity style={styles.close} onPress={onClose} accessibilityRole="button"><Text style={styles.closeText}>Close</Text></TouchableOpacity>
        </View>
      </View>
    </Modal>
  );
}

export default function ImportSlips({ onOpenReview, onImported }) {
  const guard = useSubmitGuard();
  const inputRef = useRef(null);
  const [step, setStep] = useState('choose'); // choose | map | checked | done
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [up, setUp] = useState(null);
  const [mapping, setMapping] = useState({});
  const [dateOrder, setDateOrder] = useState('dmy'); // day first: the plan call for India
  const [pickFor, setPickFor] = useState(null);
  const [check, setCheck] = useState(null);
  const [result, setResult] = useState(null);

  if (Platform.OS !== 'web') {
    return <View style={styles.pad}><Text style={styles.native}>{NATIVE_IMPORT_COPY}</Text></View>;
  }

  const reset = () => { setStep('choose'); setUp(null); setMapping({}); setCheck(null); setResult(null); setError(''); };

  const onFile = async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    setError(''); setBusy(true);
    try {
      const res = await api.uploadSlipImport(file);
      setUp(res.data);
      setMapping(res.data.mapping || {});
      setStep('map');
    } catch (err) {
      setError(err.message || 'This file could not be read. Save it again as .xlsx or .csv and try once more.');
    } finally { setBusy(false); }
  };

  const mapped = Object.values(mapping).filter((f) => f && f !== 'skip');
  const hasWho = mapped.some((f) => ['sender_name', 'sender_phone', 'receiver_name', 'receiver_phone'].includes(f));

  const runCheck = guard(async () => {
    setError(''); setBusy(true);
    try {
      const full = {};
      (up.headers || []).forEach((_, i) => { full[i] = mapping[i] || 'skip'; });
      const res = await api.checkSlipImport(up.import_id, { mapping: full, date_order: dateOrder });
      setCheck(res.data);
      setStep('checked');
    } catch (err) { setError(err.message || 'The rows could not be checked. Tap Check rows again.'); } finally { setBusy(false); }
  });

  const runImport = guard(async () => {
    setError(''); setBusy(true);
    try {
      const res = await api.commitSlipImport(up.import_id);
      setResult(res.data.counts || {});
      setStep('done');
      if (onImported) onImported();
    } catch (err) { setError(err.message || 'The import did not finish. Open Past imports to see if it was saved, then try again.'); } finally { setBusy(false); }
  });

  const sample = (i) => (up.sample_rows || []).map((r) => r[i]).filter((v) => v !== '' && v != null).slice(0, 3).map(String).join(' · ');

  return (
    <ScrollView contentContainerStyle={styles.pad} keyboardShouldPersistTaps="handled">
      <View style={styles.col}>
        {React.createElement('input', {
          ref: inputRef, type: 'file', accept: '.xlsx,.csv', onChange: onFile, style: { display: 'none' }, 'data-testid': 'slip-file',
        })}

        {step === 'choose' && (
          <View>
            <Text style={styles.title}>Import slips from Excel</Text>
            <Text style={styles.sub}>Choose an .xlsx or .csv file, up to 10,000 rows. Nothing is saved until you tap Import.</Text>
            <Button title="Choose file" size="lg" loading={busy} onPress={() => inputRef.current && inputRef.current.click()} />
          </View>
        )}

        {step === 'map' && up && (
          <View>
            <Text style={styles.title}>Match the columns</Text>
            <Text style={styles.sub}>{up.file_name}. Tap a column to change what it holds.</Text>
            {(up.headers || []).map((h, i) => (
              <TouchableOpacity key={i} style={styles.colRow} onPress={() => setPickFor(i)} accessibilityRole="button"
                accessibilityLabel={`Column ${h || i + 1}: ${label(mapping[i] || 'skip')}. Tap to change.`}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.colName} numberOfLines={1}>{h || `Column ${i + 1}`}</Text>
                  <Text style={styles.colSample} numberOfLines={2}>{sample(i) || 'No example'}</Text>
                </View>
                <View style={[styles.fieldBtn, (mapping[i] || 'skip') === 'skip' && styles.fieldBtnSkip]}>
                  <Text style={[styles.fieldBtnText, (mapping[i] || 'skip') === 'skip' && { color: Colors.textSecondary }]}>{label(mapping[i] || 'skip')} ▾</Text>
                </View>
              </TouchableOpacity>
            ))}
            <Text style={styles.sectionLabel}>How are dates written, like 03/04/2025?</Text>
            <View style={styles.row}>
              <Chip label="Day first (3 April)" on={dateOrder === 'dmy'} onPress={() => setDateOrder('dmy')} />
              <Chip label="Month first (March 4)" on={dateOrder === 'mdy'} onPress={() => setDateOrder('mdy')} />
            </View>
            {!hasWho ? <Text style={styles.error}>Pick at least one name or phone column.</Text> : null}
            {error ? <Text style={styles.error} accessibilityRole="alert">{error}</Text> : null}
            <Button title="Check rows" size="lg" loading={busy} disabled={!hasWho} onPress={runCheck} />
            {busy ? <Text style={styles.sub}>Checking a big file can take 2–3 minutes. Keep this page open.</Text> : null}
            <Button title="Choose a different file" variant="ghost" onPress={reset} />
            <FieldPicker visible={pickFor !== null} current={pickFor !== null ? (mapping[pickFor] || 'skip') : 'skip'}
              onClose={() => setPickFor(null)} onPick={(f) => { setMapping((m) => ({ ...m, [pickFor]: f })); setPickFor(null); }} />
          </View>
        )}

        {step === 'checked' && check && (() => {
          const s = importSummary(check.counts);
          return (
            <View>
              <Text style={styles.title}>Check the rows</Text>
              <View style={styles.table}>
                {COUNT_LABELS.map(([k, t]) => (
                  <View key={k} style={styles.countRow}>
                    <Text style={styles.countText}>{t}</Text>
                    <Text style={styles.countNum}>{(check.counts || {})[k] || 0}</Text>
                  </View>
                ))}
              </View>
              {check.occasion_guessed_count ? <Text style={styles.sub}>{check.occasion_guessed_count} {Number(check.occasion_guessed_count) === 1 ? 'occasion was' : 'occasions were'} guessed from the card message.</Text> : null}
              {(check.bad_rows || []).length ? (
                <View style={styles.badBox}>
                  <Text style={styles.sectionLabel}>Rows that could not be read</Text>
                  {check.bad_rows.slice(0, BAD_SHOWN).map((b) => (
                    <Text key={b.row_number} style={styles.badRow}>Row {b.row_number}: {b.reason}</Text>
                  ))}
                  {check.bad_rows.length > BAD_SHOWN ? <Text style={styles.badRow}>…and {check.bad_rows.length - BAD_SHOWN} more.</Text> : null}
                </View>
              ) : null}
              {error ? <Text style={styles.error} accessibilityRole="alert">{error}</Text> : null}
              <Button title={`Import ${s.import_now} now · review ${s.review_later} later`} size="lg" loading={busy} disabled={s.import_now === 0} onPress={runImport} />
              {busy ? <Text style={styles.sub}>Saving a big file can take 2–3 minutes. Keep this page open.</Text> : null}
              <Button title="Back to the columns" variant="ghost" onPress={() => setStep('map')} />
            </View>
          );
        })()}

        {step === 'done' && result && (
          <View>
            <Text style={styles.title}>Import finished</Text>
            <Text style={styles.done}>{result.saved || 0} slips were saved.</Text>
            {(result.clash || 0) + (result.no_phone || 0) > 0 ? (
              <Text style={styles.sub}>{result.clash || 0} with a different name and {result.no_phone || 0} without a phone are waiting in Needs review.</Text>
            ) : null}
            {(result.duplicate || 0) + (result.bad || 0) > 0 ? <Text style={styles.sub}>{result.duplicate || 0} already imported and {result.bad || 0} unreadable rows were skipped.</Text> : null}
            {(result.clash || 0) + (result.no_phone || 0) > 0 && onOpenReview ? <Button title="Open Needs review" size="lg" onPress={onOpenReview} /> : null}
            <Button title="Import another file" variant="outline" onPress={reset} />
          </View>
        )}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  pad: { padding: Spacing.md, paddingBottom: 80 },
  col: { width: '100%', maxWidth: 640, alignSelf: 'center' },
  native: { fontSize: FontSize.md, color: Colors.textSecondary, textAlign: 'center', marginTop: Spacing.lg },
  title: { fontSize: FontSize.lg, fontWeight: '800', color: Colors.text, marginBottom: 4 },
  sub: { fontSize: FontSize.sm, color: Colors.textSecondary, marginBottom: Spacing.md },
  sectionLabel: { fontSize: FontSize.sm, fontWeight: '700', color: Colors.textSecondary, marginTop: Spacing.md, marginBottom: 6 },
  colRow: { flexDirection: 'row', alignItems: 'center', minHeight: 64, backgroundColor: Colors.white, borderWidth: 1, borderColor: Colors.border, borderRadius: BorderRadius.md, padding: Spacing.sm, marginBottom: Spacing.sm },
  colName: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text },
  colSample: { fontSize: FontSize.xs, color: Colors.textLight, marginTop: 2 },
  fieldBtn: { minHeight: TouchTarget.minHeight, justifyContent: 'center', paddingHorizontal: Spacing.md, borderRadius: BorderRadius.md, backgroundColor: Colors.primaryGlow, marginLeft: Spacing.sm, maxWidth: '50%' },
  fieldBtnSkip: { backgroundColor: Colors.surfaceAlt },
  fieldBtnText: { fontSize: FontSize.sm, fontWeight: '700', color: Colors.primary },
  row: { flexDirection: 'row', flexWrap: 'wrap', marginBottom: Spacing.sm },
  chip: { minHeight: TouchTarget.minHeight, paddingHorizontal: Spacing.md, alignItems: 'center', justifyContent: 'center', borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border, backgroundColor: Colors.white, marginRight: Spacing.sm, marginBottom: Spacing.sm },
  chipOn: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  chipText: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  chipTextOn: { color: Colors.white },
  table: { backgroundColor: Colors.white, borderWidth: 1, borderColor: Colors.border, borderRadius: BorderRadius.md, marginBottom: Spacing.md },
  countRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 48, paddingHorizontal: Spacing.md, borderBottomWidth: 1, borderBottomColor: Colors.border },
  countText: { flex: 1, fontSize: FontSize.sm, color: Colors.text, paddingRight: Spacing.sm },
  countNum: { fontSize: FontSize.lg, fontWeight: '800', color: Colors.text },
  badBox: { marginBottom: Spacing.md },
  badRow: { fontSize: FontSize.sm, color: Colors.textSecondary, marginBottom: 2 },
  error: { fontSize: FontSize.md, color: Colors.error, fontWeight: '600', marginVertical: Spacing.sm },
  done: { fontSize: FontSize.md, color: Colors.success, fontWeight: '700', marginBottom: Spacing.sm },
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.4)', justifyContent: 'center', padding: Spacing.lg },
  sheet: { backgroundColor: Colors.white, borderRadius: BorderRadius.lg, padding: Spacing.md, maxHeight: '80%', width: '100%', maxWidth: 480, alignSelf: 'center' },
  sheetTitle: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text, marginBottom: Spacing.sm },
  option: { minHeight: TouchTarget.minHeight, justifyContent: 'center', paddingHorizontal: Spacing.md, borderRadius: BorderRadius.md, marginBottom: 4 },
  optionOn: { backgroundColor: Colors.primary },
  optionText: { fontSize: FontSize.md, color: Colors.text, fontWeight: '600' },
  close: { minHeight: TouchTarget.minHeight, alignItems: 'center', justifyContent: 'center', marginTop: Spacing.sm },
  closeText: { fontSize: FontSize.md, color: Colors.primary, fontWeight: '700' },
});
