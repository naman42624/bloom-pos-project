import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { View, Text, StyleSheet, ScrollView, TextInput, TouchableOpacity, ActivityIndicator, Platform, Image } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as Clipboard from 'expo-clipboard';
import * as ImagePicker from 'expo-image-picker';
import api from '../services/api';
import { useAuth } from '../context/AuthContext';
import useSubmitGuard from '../hooks/useSubmitGuard';
import { Colors, FontSize, Spacing, BorderRadius } from '../constants/theme';
import { appAlert, showConfirm } from '../utils/alert';
import { formatScheduledLabel, parseServerDate } from '../utils/datetime';
import {
  parseOrderMessage, fieldsFromLines, headWord, labelChoices, LABEL_NAMES,
  priceWorking, planSentence, warningText, recentDuplicate,
} from '../utils/pasteOrder';
import { occasionByKey } from '../utils/occasions';
import LabelPickerSheet, { LabelChip } from '../components/paste/LabelPickerSheet';

const WORD_ROLES = ['owner', 'manager'];
const PASTE_HINT = Platform.OS === 'web'
  ? 'Click in the box and press Ctrl+V (or long-press and choose Paste).'
  : 'Long-press the box and tap Paste.';

// "Paste WhatsApp order" (spec 5.2): paste the message, check what was read, then Fill order
// opens Log Order filled in. Nothing is saved here.
export default function PasteOrderScreen({ navigation }) {
  const { user, settings } = useAuth();
  const role = user?.role;
  const isOwner = role === 'owner';
  const canTeachWords = WORD_ROLES.includes(role);
  const timeZone = settings?.timezone?.value || 'Asia/Kolkata';

  const [text, setText] = useState('');
  const [words, setWords] = useState([]);
  const [vendors, setVendors] = useState([]);
  const [parsed, setParsed] = useState(null); // { lines, fields, warnings }
  const [hint, setHint] = useState('');
  const [pickerIndex, setPickerIndex] = useState(null);
  const [offer, setOffer] = useState(null); // { word, label }
  const [savingWord, setSavingWord] = useState(false);
  const [photoUri, setPhotoUri] = useState(null);
  const [filling, setFilling] = useState(false);
  const [duplicate, setDuplicate] = useState(null); // { minutes, saleId }
  const inputRef = useRef(null);
  const leavingRef = useRef(false);
  const lastReadRef = useRef({ text: null, ctx: null });
  const taughtRef = useRef([]); // words saved on this screen: "word|label"
  const guardSubmit = useSubmitGuard();

  // Learned words for everyone who can paste; the vendor list for the owner only.
  useEffect(() => {
    let cancelled = false;
    api.getPasteWords().then((res) => { if (!cancelled) setWords(res?.data || []); }).catch(() => {});
    if (isOwner) api.getVendors().then((res) => { if (!cancelled) setVendors((res?.data || []).filter((v) => v.is_active !== 0)); }).catch(() => {});
    return () => { cancelled = true; };
  }, [isOwner]);

  const ctx = useMemo(() => ({ now: new Date(), timeZone, words, isOwner, vendors }), [timeZone, words, isOwner, vendors]);

  const read = useCallback((value) => {
    lastReadRef.current = { text: value, ctx };
    setDuplicate(null);
    setOffer(null);
    setParsed(value.trim() ? parseOrderMessage(value, { ...ctx, now: new Date() }) : null);
  }, [ctx]);

  // Read the text 300 ms after typing stops; again when the words or vendors arrive.
  useEffect(() => {
    const last = lastReadRef.current;
    if (last.text === text && last.ctx === ctx) return undefined; // Paste already read it
    const t = setTimeout(() => read(text), 300);
    return () => clearTimeout(t);
  }, [text, ctx, read]);

  // Typed or pasted text is not saved anywhere, so ask before leaving with it.
  useEffect(() => navigation.addListener('beforeRemove', (e) => {
    if (leavingRef.current || (!text.trim() && !photoUri)) return;
    e.preventDefault();
    showConfirm('Leave this order?', 'The pasted message is not saved. Leave without filling the order?',
      () => navigation.dispatch(e.data.action), { confirmLabel: 'Leave', cancelLabel: 'Stay' });
  }), [navigation, text, photoUri]);

  const handlePaste = async () => {
    setHint('');
    let got = '';
    try {
      if (Platform.OS === 'web') {
        if (!globalThis.navigator?.clipboard?.readText) throw new Error('no clipboard');
        got = await globalThis.navigator.clipboard.readText();
      } else {
        got = await Clipboard.getStringAsync();
      }
    } catch (e) {
      inputRef.current?.focus();
      setHint(`Could not read the copied text. ${PASTE_HINT}`);
      return;
    }
    if (!got || !got.trim()) {
      setHint('Nothing is copied yet. Copy the message in WhatsApp first, then tap Paste.');
      return;
    }
    setText(got);
    read(got);
  };

  const clearText = () => { setText(''); setParsed(null); setHint(''); setDuplicate(null); setOffer(null); };

  const pickPhoto = async () => {
    try {
      const { status } = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (status !== 'granted') {
        appAlert('Photos are blocked', 'Allow this app to use your photos in your phone settings, then tap Add photo again.');
        return;
      }
      const result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], quality: 0.8 });
      if (!result.canceled && result.assets?.[0]?.uri) setPhotoUri(result.assets[0].uri);
    } catch (e) {
      appAlert('Could not add the photo', 'Try again, or add the photo on the next screen.');
    }
  };

  const relabel = (index, label) => {
    setPickerIndex(null);
    if (!parsed) return;
    const line = parsed.lines[index];
    if (!line || line.label === label) return;
    const lines = parsed.lines.map((l, i) => (i === index ? { ...l, label, source: 'manual' } : l));
    const { fields, warnings } = fieldsFromLines(lines, { ...ctx, now: new Date() });
    setParsed({ lines, fields, warnings });
    setDuplicate(null);
    // Owner/manager may teach the word for next time. Vendor words are never stored.
    const word = headWord(line.text);
    const known = words.some((w) => String(w.phrase).toLowerCase() === word && w.meaning === label)
      || taughtRef.current.includes(`${word}|${label}`);
    if (canTeachWords && word && !known && label !== 'vendor' && label !== 'vendor_ref') setOffer({ word, label });
    else setOffer(null);
  };

  const saveWord = async () => {
    if (!offer || savingWord) return;
    setSavingWord(true);
    try {
      await api.addPasteWord({ phrase: offer.word, meaning: offer.label });
      // Not added to `words`: that would read the message again and undo the other changes made here.
      // It is used from the next message on.
      taughtRef.current.push(`${offer.word}|${offer.label}`);
      setOffer(null);
    } catch (e) {
      appAlert('Word not saved', `${e.message || 'Could not save the word.'} You can add it in Settings → WhatsApp order words.`);
    } finally {
      setSavingWord(false);
    }
  };

  // Fill order opens Quick Checkout in Phone & online mode, filled from the message.
  const goToCheckout = () => {
    const fields = parsed ? parsed.fields : parseOrderMessage('', { ...ctx, now: new Date() }).fields;
    const prefillPaste = { fields, photoUri: photoUri || null };
    leavingRef.current = true;
    navigation.navigate('POS', {
      screen: 'QuickCheckout',
      params: { prefillPaste, prefillPasteToken: Date.now() },
      pop: true,
    });
  };

  const handleFill = async () => {
    if (!parsed && !photoUri) {
      inputRef.current?.focus();
      setHint(`Paste the WhatsApp message first. ${PASTE_HINT}`);
      return;
    }
    const f = parsed?.fields;
    if (f?.receiverPhone && f?.date && !duplicate) {
      setFilling(true);
      try {
        const res = await api.getSales({ search: f.receiverPhone, limit: 5 });
        const dup = recentDuplicate(res?.data?.sales || [], { date: f.date, now: new Date(), parse: parseServerDate });
        if (dup) { setDuplicate(dup); return; }
      } catch (e) {
        // The check is a help only; never block the order because it failed.
      } finally {
        setFilling(false);
      }
    }
    goToCheckout();
  };

  const fields = parsed?.fields;
  const choices = labelChoices(isOwner);
  const pickerLine = pickerIndex != null && parsed ? parsed.lines[pickerIndex] : null;
  const working = fields ? priceWorking(fields) : null;
  const visibleLines = parsed ? parsed.lines.map((l, i) => ({ ...l, i })).filter((l) => l.text.trim()) : [];

  const whenText = !fields ? '' : fields.asap
    ? 'As soon as possible'
    : `${formatScheduledLabel(fields.date, fields.time, timeZone) || fields.date}${fields.timeGuessed ? ' (no time given — any time before 5 PM)' : ''}`;

  return (
    <>
      <ScrollView style={styles.container} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <TouchableOpacity
          style={[styles.pasteButton, parsed && styles.pasteButtonQuiet]}
          onPress={handlePaste}
          accessibilityRole="button"
          accessibilityLabel="Paste the copied WhatsApp message"
        >
          <Ionicons name="clipboard-outline" size={24} color={parsed ? Colors.text : Colors.white} />
          <Text style={[styles.pasteButtonText, parsed && styles.pasteButtonTextQuiet]}>Paste</Text>
        </TouchableOpacity>

        <Text style={styles.label}>WhatsApp message</Text>
        <TextInput
          ref={inputRef}
          style={styles.textBox}
          value={text}
          onChangeText={setText}
          multiline
          placeholder="Copy the order message in WhatsApp, then tap Paste"
          placeholderTextColor={Colors.textLight}
          textAlignVertical="top"
          accessibilityLabel="WhatsApp message"
        />
        {hint ? <Text style={styles.hint}>{hint}</Text> : null}
        <View style={styles.rowButtons}>
          <TouchableOpacity style={styles.secondaryButton} onPress={pickPhoto} accessibilityRole="button">
            <Ionicons name="image-outline" size={20} color={Colors.text} />
            <Text style={styles.secondaryButtonText}>{photoUri ? 'Change photo' : 'Add photo'}</Text>
          </TouchableOpacity>
          {text ? (
            <TouchableOpacity style={styles.secondaryButton} onPress={clearText} accessibilityRole="button">
              <Ionicons name="close-circle-outline" size={20} color={Colors.text} />
              <Text style={styles.secondaryButtonText}>Clear</Text>
            </TouchableOpacity>
          ) : null}
        </View>
        {photoUri ? (
          <View style={styles.photoRow}>
            <Image source={{ uri: photoUri }} style={styles.photo} />
            <Text style={styles.photoText}>Photo will be added to the order</Text>
            <TouchableOpacity onPress={() => setPhotoUri(null)} style={styles.iconBtn} accessibilityRole="button" accessibilityLabel="Remove photo">
              <Ionicons name="trash-outline" size={22} color={Colors.error} />
            </TouchableOpacity>
          </View>
        ) : null}

        {fields ? (
          <View style={styles.card}>
            <SummaryRow icon="calendar-outline" title="When" value={whenText} />
            <SummaryRow
              icon={fields.fulfilment === 'pickup' ? 'storefront-outline' : 'bicycle-outline'}
              title={fields.fulfilment === 'pickup' ? 'Pickup' : 'Delivery'}
              value={fields.fulfilment === 'pickup' ? 'Customer picks it up' : (fields.address || 'No address yet')}
            />
            <SummaryRow
              icon="person-outline"
              title="Receiver"
              value={[fields.receiverName, fields.receiverPhone].filter(Boolean).join(' · ') || 'Not found'}
            />
            {fields.senderName || fields.senderPhone ? (
              <SummaryRow
                icon="people-outline"
                title="From"
                value={[fields.senderName, fields.senderPhone].filter(Boolean).join(' · ')}
              />
            ) : null}
            {fields.cardMessage ? <SummaryRow icon="chatbubble-ellipses-outline" title="Card message" value={fields.cardMessage} /> : null}
            {fields.occasion ? <SummaryRow icon="gift-outline" title="Occasion" value={(occasionByKey(fields.occasion) || {}).label || fields.occasion} /> : null}
            <SummaryRow
              icon="flower-outline"
              title="Item"
              value={fields.items && fields.items.length
                ? fields.items.map((it) => `${it.quantity > 1 ? `${it.quantity} × ` : ''}${it.name}${it.price != null ? ` — ₹${it.price}` : ''}`).join('\n')
                : `${fields.itemText || 'Not found'}${fields.price != null ? ` — ₹${fields.price}` : ''}`}
              sub={working}
            />
            <View style={styles.planBox}>
              <Ionicons name="wallet-outline" size={20} color={Colors.text} />
              <Text style={styles.planText}>{planSentence(fields, isOwner)}</Text>
            </View>
            {fields.rush ? <Text style={styles.rush}>Rush order</Text> : null}
            {parsed.warnings.map((w) => (
              <View key={w} style={styles.warning}>
                <Ionicons name="alert-circle-outline" size={20} color="#92400E" />
                <Text style={styles.warningText}>{warningText(w)}</Text>
              </View>
            ))}
          </View>
        ) : null}

        {offer ? (
          <View style={styles.offer}>
            <Text style={styles.offerText}>
              Always read <Text style={styles.offerWord}>{offer.word}</Text> as {LABEL_NAMES[offer.label]}?
            </Text>
            <View style={styles.rowButtons}>
              <TouchableOpacity style={styles.smallPrimary} onPress={saveWord} disabled={savingWord} accessibilityRole="button">
                {savingWord ? <ActivityIndicator color={Colors.white} /> : <Text style={styles.smallPrimaryText}>Yes</Text>}
              </TouchableOpacity>
              <TouchableOpacity style={styles.secondaryButton} onPress={() => setOffer(null)} accessibilityRole="button">
                <Text style={styles.secondaryButtonText}>No</Text>
              </TouchableOpacity>
            </View>
          </View>
        ) : null}

        {visibleLines.length ? (
          <>
            <Text style={styles.label}>What each line was read as — tap a label to change it</Text>
            <View style={styles.lines}>
              {visibleLines.map((l) => (
                <View key={l.i} style={styles.lineRow}>
                  <Text style={styles.lineText}>{l.text.trim()}</Text>
                  <LabelChip
                    label={l.label}
                    onPress={() => setPickerIndex(l.i)}
                    accessibilityLabel={`${l.text.trim()}: read as ${LABEL_NAMES[l.label] || l.label}. Tap to change`}
                  />
                </View>
              ))}
            </View>
          </>
        ) : null}

        {duplicate ? (
          <View style={styles.duplicate}>
            <Text style={styles.warningText}>
              An order for this phone and date was made {duplicate.minutes === 0 ? 'just now' : `${duplicate.minutes} min ago`}.
            </Text>
            <View style={styles.rowButtons}>
              <TouchableOpacity
                style={styles.secondaryButton}
                onPress={() => navigation.navigate('SaleDetail', { saleId: duplicate.saleId })}
                accessibilityRole="button"
              >
                <Text style={styles.secondaryButtonText}>Open it</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.smallPrimary} onPress={goToCheckout} accessibilityRole="button">
                <Text style={styles.smallPrimaryText}>Make another</Text>
              </TouchableOpacity>
            </View>
          </View>
        ) : null}

        {!duplicate ? (
          <TouchableOpacity
            style={[styles.fillButton, (filling || (!parsed && !photoUri)) && styles.fillButtonDim]}
            onPress={guardSubmit(handleFill)}
            disabled={filling}
            accessibilityRole="button"
            accessibilityState={{ disabled: filling }}
          >
            {filling ? <ActivityIndicator color={Colors.white} /> : (
              <>
                <Text style={styles.fillButtonText}>Fill order</Text>
                <Ionicons name="arrow-forward" size={22} color={Colors.white} />
              </>
            )}
          </TouchableOpacity>
        ) : null}
        <Text style={styles.footNote}>Nothing is saved until you tap Confirm & Finish Order on the next screen.</Text>
      </ScrollView>

      <LabelPickerSheet
        visible={pickerLine != null}
        title={pickerLine ? `What is "${pickerLine.text.trim()}"?` : ''}
        choices={choices}
        current={pickerLine?.label}
        onPick={(label) => relabel(pickerIndex, label)}
        onClose={() => setPickerIndex(null)}
      />
    </>
  );
}

function SummaryRow({ icon, title, value, sub }) {
  return (
    <View style={styles.summaryRow}>
      <Ionicons name={icon} size={20} color={Colors.textSecondary} style={{ marginTop: 2 }} />
      <View style={{ flex: 1 }}>
        <Text style={styles.summaryTitle}>{title}</Text>
        <Text style={styles.summaryValue}>{value}</Text>
        {sub ? <Text style={styles.summarySub}>{sub}</Text> : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background },
  content: { padding: Spacing.md, paddingBottom: 60, alignSelf: 'center', maxWidth: 800, width: '100%' },
  label: { fontSize: FontSize.sm, fontWeight: '700', color: Colors.textSecondary, marginTop: Spacing.md, marginBottom: Spacing.sm },
  pasteButton: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: Spacing.sm, minHeight: 56,
    backgroundColor: Colors.primary, borderRadius: BorderRadius.lg,
  },
  pasteButtonText: { color: Colors.white, fontSize: FontSize.lg, fontWeight: '700' },
  // Once a message is read, Fill order is the one main button.
  pasteButtonQuiet: { backgroundColor: Colors.surface, borderWidth: 1, borderColor: Colors.border, minHeight: 48 },
  pasteButtonTextQuiet: { color: Colors.text, fontSize: FontSize.md },
  textBox: {
    minHeight: 160, maxHeight: 320, backgroundColor: Colors.surface, borderRadius: BorderRadius.md, borderWidth: 1,
    borderColor: Colors.border, padding: Spacing.md - 4, fontSize: FontSize.md, color: Colors.text,
  },
  hint: { fontSize: FontSize.md, color: '#92400E', marginTop: Spacing.sm },
  rowButtons: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.sm, marginTop: Spacing.sm },
  secondaryButton: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, minHeight: 48,
    paddingHorizontal: Spacing.md, borderRadius: BorderRadius.lg, borderWidth: 1, borderColor: Colors.border, backgroundColor: Colors.surface,
  },
  secondaryButtonText: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  smallPrimary: {
    minHeight: 48, minWidth: 96, paddingHorizontal: Spacing.md, borderRadius: BorderRadius.lg,
    backgroundColor: Colors.primary, alignItems: 'center', justifyContent: 'center',
  },
  smallPrimaryText: { fontSize: FontSize.md, fontWeight: '700', color: Colors.white },
  photoRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, marginTop: Spacing.sm },
  photo: { width: 56, height: 56, borderRadius: BorderRadius.sm, backgroundColor: Colors.surfaceAlt },
  photoText: { flex: 1, fontSize: FontSize.md, color: Colors.text },
  iconBtn: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  card: {
    marginTop: Spacing.md, backgroundColor: Colors.surface, borderRadius: BorderRadius.lg, borderWidth: 1,
    borderColor: Colors.border, padding: Spacing.md, gap: Spacing.md,
  },
  summaryRow: { flexDirection: 'row', gap: Spacing.sm },
  summaryTitle: { fontSize: FontSize.sm, fontWeight: '700', color: Colors.textSecondary },
  summaryValue: { fontSize: FontSize.md, color: Colors.text, lineHeight: 22 },
  summarySub: { fontSize: FontSize.sm, color: Colors.textSecondary, marginTop: 2, fontVariant: ['tabular-nums'] },
  planBox: {
    flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, backgroundColor: Colors.surfaceAlt,
    borderRadius: BorderRadius.md, padding: Spacing.sm + 4,
  },
  planText: { flex: 1, fontSize: FontSize.md, fontWeight: '700', color: Colors.text },
  rush: { fontSize: FontSize.md, fontWeight: '700', color: Colors.error },
  warning: {
    flexDirection: 'row', alignItems: 'flex-start', gap: Spacing.sm, backgroundColor: Colors.warningLight,
    borderRadius: BorderRadius.md, padding: Spacing.sm + 4,
  },
  warningText: { flex: 1, fontSize: FontSize.md, color: '#92400E' },
  offer: {
    marginTop: Spacing.md, backgroundColor: Colors.infoLight, borderRadius: BorderRadius.md, padding: Spacing.md,
  },
  offerText: { fontSize: FontSize.md, color: Colors.text },
  offerWord: { fontWeight: '700', fontStyle: 'italic' },
  lines: { backgroundColor: Colors.surface, borderRadius: BorderRadius.lg, borderWidth: 1, borderColor: Colors.border },
  lineRow: {
    flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, paddingVertical: Spacing.sm, paddingHorizontal: Spacing.md - 4,
    borderBottomWidth: 1, borderBottomColor: Colors.border,
  },
  lineText: { flex: 1, fontSize: FontSize.md, color: Colors.text },
  duplicate: {
    marginTop: Spacing.lg, backgroundColor: Colors.warningLight, borderRadius: BorderRadius.md, padding: Spacing.md,
  },
  fillButton: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: Spacing.sm, minHeight: 56,
    marginTop: Spacing.lg, backgroundColor: Colors.primary, borderRadius: BorderRadius.lg,
  },
  fillButtonDim: { opacity: 0.5 },
  fillButtonText: { color: Colors.white, fontSize: FontSize.lg, fontWeight: '700' },
  footNote: { fontSize: FontSize.sm, color: Colors.textSecondary, textAlign: 'center', marginTop: Spacing.sm },
});
