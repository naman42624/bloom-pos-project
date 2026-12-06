// Owner only: when customer reminders show, the WhatsApp wording, and this year's festival dates.
import React, { useCallback, useEffect, useState } from 'react';
import { View, Text, ScrollView, TouchableOpacity, StyleSheet, ActivityIndicator } from 'react-native';
import api from '../services/api';
import { useAuth } from '../context/AuthContext';
import Input from '../components/Input';
import Button from '../components/Button';
import DismissKeyboard from '../components/DismissKeyboard';
import DateTimePickerModal from '../components/DateTimePickerModal';
import useSubmitGuard from '../hooks/useSubmitGuard';
import { showAlert } from '../utils/alert';
import { DEFAULT_TEMPLATES, fillTemplate } from '../utils/reminderMessages';
import { dayText } from '../components/customers/RemindersTab';
import { Colors, FontSize, Spacing, BorderRadius } from '../constants/theme';

const TEMPLATE_ROWS = [
  ['sender', 'reminder_template_sender', 'Message to the customer who ordered'],
  ['receiver', 'reminder_template_receiver', 'Message to the person who gets the flowers'],
  ['quiet', 'reminder_template_quiet', 'Message to a customer who has gone quiet'],
];
const PICK_FESTIVALS = [['karwa_chauth', 'Karwa Chauth'], ['rakhi', 'Rakhi'], ['diwali', 'Diwali']];
const FIXED_FESTIVALS = [["Valentine's Day", '14 Feb every year'], ["Mother's Day", 'Second Sunday of May, worked out for you'], ['New Year', '1 Jan every year']];
const SAMPLE = { sender: 'Priya', receiver: 'Neha', relation: 'sister', occasion: 'Birthday', date: '11 Dec' };

const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const toDate = (s) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || ''); return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null; };

export default function ReminderSettingsScreen() {
  const { user } = useAuth();
  const guard = useSubmitGuard();
  const thisYear = new Date().getFullYear();
  const years = [String(thisYear), String(thisYear + 1)];

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [lead, setLead] = useState('5');
  const [quiet, setQuiet] = useState('6');
  const [tpl, setTpl] = useState({ ...DEFAULT_TEMPLATES });
  const [dates, setDates] = useState({}); // whole festival_dates object
  const [shop, setShop] = useState('Our shop');
  const [picking, setPicking] = useState(null); // { year, key, label }

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(false);
    try {
      const res = await api.getSettings();
      const st = res?.data?.settings || {};
      setLead(String(st.reminder_lead_days?.value || '5'));
      setQuiet(String(st.gone_quiet_months?.value || '6'));
      setTpl({
        sender: st.reminder_template_sender?.value || DEFAULT_TEMPLATES.sender,
        receiver: st.reminder_template_receiver?.value || DEFAULT_TEMPLATES.receiver,
        quiet: st.reminder_template_quiet?.value || DEFAULT_TEMPLATES.quiet,
      });
      let fd = {};
      try { fd = JSON.parse(st.festival_dates?.value || '{}') || {}; } catch (e) { fd = {}; }
      setDates(fd);
      setShop(st.shop_name?.value || 'Our shop');
    } catch (e) {
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await api.updateSettings({
        reminder_lead_days: lead,
        gone_quiet_months: quiet,
        reminder_template_sender: tpl.sender,
        reminder_template_receiver: tpl.receiver,
        reminder_template_quiet: tpl.quiet,
        festival_dates: JSON.stringify(dates),
      });
      showAlert('Saved', 'Customer reminders will use these settings.');
    } catch (err) {
      setError(err.message || 'The settings were not saved. Check your connection and tap Save again.');
    } finally {
      setSaving(false);
    }
  };

  if (user?.role !== 'owner') {
    return <View style={styles.center}><Text style={styles.body}>Only the owner can change customer reminders.</Text></View>;
  }
  if (loading) return <View style={styles.center}><ActivityIndicator size="large" color={Colors.primary} /></View>;
  if (loadError) {
    return (
      <View style={styles.center}>
        <Text style={styles.body}>Could not load the settings. Check your connection and try again.</Text>
        <Button title="Try again" onPress={load} style={{ marginTop: Spacing.md }} />
      </View>
    );
  }

  const setDate = (year, key, value) => setDates((prev) => ({ ...prev, [year]: { ...(prev[year] || {}), [key]: value } }));

  return (
    <DismissKeyboard>
      <ScrollView style={styles.container} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Text style={styles.section}>When to remind</Text>
        <Input label="Remind this many days before" value={lead} onChangeText={(t) => { setLead(t.replace(/\D/g, '').slice(0, 2)); setError(null); }} keyboardType="numeric" placeholder="5" />
        <Text style={styles.desc}>A reminder shows this many days before the occasion. Use 1 to 30.</Text>
        <Input label="Customer has gone quiet after (months)" value={quiet} onChangeText={(t) => { setQuiet(t.replace(/\D/g, '').slice(0, 2)); setError(null); }} keyboardType="numeric" placeholder="6" style={{ marginTop: Spacing.md }} />
        <Text style={styles.desc}>A customer with 2 or more orders and none for this long shows under Gone quiet. Use 1 to 36.</Text>

        <Text style={styles.section}>WhatsApp messages</Text>
        <Text style={styles.desc}>Words in curly brackets are filled in for you: {'{sender}'} {'{receiver}'} {'{relation}'} {'{occasion}'} {'{date}'} {'{shop}'} {'{receiver_part}'}</Text>
        <Text style={styles.desc}>{'{receiver_part}'} is "Neha's mother's " when the flowers went to someone else, and blank when they did not.</Text>
        {TEMPLATE_ROWS.map(([k, , label]) => (
          <View key={k} style={styles.tplBlock}>
            <Input label={label} value={tpl[k]} onChangeText={(t) => { setTpl((p) => ({ ...p, [k]: t })); setError(null); }} multiline numberOfLines={3} autoCapitalize="sentences" maxLength={500} />
            <View style={styles.preview}>
              <Text style={styles.previewHead}>How it will look</Text>
              <Text style={styles.previewText}>{fillTemplate(tpl[k], { ...SAMPLE, shop })}</Text>
            </View>
            <TouchableOpacity style={styles.resetBtn} onPress={() => setTpl((p) => ({ ...p, [k]: DEFAULT_TEMPLATES[k] }))} accessibilityRole="button" accessibilityLabel={`Reset to default: ${label}`}>
              <Text style={styles.resetText}>Reset to default</Text>
            </TouchableOpacity>
          </View>
        ))}

        <Text style={styles.section}>Festival dates</Text>
        <Text style={styles.desc}>These festivals move every year. Pick the date so their reminders show.</Text>
        {years.map((y) => (
          <View key={y}>
            <Text style={styles.yearHead}>{y}</Text>
            {PICK_FESTIVALS.map(([key, label]) => {
              const v = dates[y]?.[key];
              return (
                <TouchableOpacity key={key} style={styles.dateRow} onPress={() => setPicking({ year: y, key, label })} accessibilityRole="button" accessibilityLabel={`${label} ${y}: ${v ? dayText(v, true) : 'pick a date'}`}>
                  <Text style={styles.dateLabel}>{label}</Text>
                  <Text style={[styles.dateValue, !v && { color: Colors.primary }]}>{v ? dayText(v, true) : 'Pick a date'}</Text>
                </TouchableOpacity>
              );
            })}
          </View>
        ))}
        <Text style={styles.yearHead}>Already known</Text>
        {FIXED_FESTIVALS.map(([label, when]) => (
          <View key={label} style={styles.dateRow}>
            <Text style={styles.dateLabel}>{label}</Text>
            <Text style={styles.dateFixed}>{when}</Text>
          </View>
        ))}

        {error ? <Text style={styles.error} accessibilityLiveRegion="polite">{error}</Text> : null}
        <Button title="Save" onPress={guard(save)} loading={saving} size="lg" style={{ marginTop: Spacing.lg }} />

        <DateTimePickerModal
          visible={!!picking}
          mode="date"
          title={picking ? `${picking.label} ${picking.year}` : ''}
          value={picking ? (toDate(dates[picking.year]?.[picking.key]) || new Date(Number(picking.year), 0, 1)) : null}
          onConfirm={(d) => { if (picking) setDate(picking.year, picking.key, iso(d)); setPicking(null); setError(null); }}
          onCancel={() => setPicking(null)}
        />
      </ScrollView>
    </DismissKeyboard>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background },
  content: { padding: Spacing.md, paddingBottom: Spacing.xxl, width: '100%', maxWidth: 800, alignSelf: 'center' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: Spacing.lg },
  body: { fontSize: FontSize.md, color: Colors.text, textAlign: 'center' },
  section: { fontSize: FontSize.lg, fontWeight: '800', color: Colors.text, marginTop: Spacing.lg, marginBottom: Spacing.sm },
  desc: { fontSize: FontSize.sm, color: Colors.textSecondary, marginTop: 4 },
  tplBlock: { marginTop: Spacing.md },
  preview: { backgroundColor: Colors.successLight, borderRadius: BorderRadius.md, padding: Spacing.sm, marginTop: Spacing.xs },
  previewHead: { fontSize: FontSize.xs, fontWeight: '800', color: Colors.textSecondary, textTransform: 'uppercase' },
  previewText: { fontSize: FontSize.md, color: Colors.text, marginTop: 2 },
  resetBtn: { minHeight: 48, justifyContent: 'center' },
  resetText: { color: Colors.primary, fontWeight: '800', fontSize: FontSize.md },
  yearHead: { fontSize: FontSize.md, fontWeight: '800', color: Colors.textSecondary, marginTop: Spacing.md, marginBottom: Spacing.xs },
  dateRow: { minHeight: 56, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: Spacing.sm, backgroundColor: Colors.surface, borderWidth: 1, borderColor: Colors.border, borderRadius: BorderRadius.md, paddingHorizontal: Spacing.md, marginBottom: Spacing.xs },
  dateLabel: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text },
  dateValue: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text },
  dateFixed: { fontSize: FontSize.sm, color: Colors.textSecondary, flexShrink: 1, textAlign: 'right' },
  error: { color: Colors.error, fontSize: FontSize.md, marginTop: Spacing.md },
});
