// The "Date on the slip" box: type it, pick it on a calendar, or step it a day back or forward.
import React, { useRef, useState } from 'react';
import { View, Text, TextInput, TouchableOpacity, StyleSheet, Platform } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import DateTimePickerModal from '../DateTimePickerModal';

let AndroidPicker = null;
if (Platform.OS === 'android') {
  try { AndroidPicker = require('@react-native-community/datetimepicker').DateTimePickerAndroid; } catch (e) { AndroidPicker = null; }
}
import { parseSlipDay, shiftSlipDay, slipDayToIso, isoToSlipDay } from '../../utils/slipForm';
import { Colors, FontSize, Spacing, BorderRadius, TouchTarget } from '../../constants/theme';

const pad = (n) => String(n).padStart(2, '0');
const isoOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

// Where the calendar opens: the typed date, or that day and month this year when it has no year, else today.
function calendarStart(text) {
  const full = slipDayToIso(text);
  if (full) return full;
  const p = parseSlipDay(text);
  const today = isoOf(new Date());
  if (!p) return today;
  const guess = `${new Date().getFullYear()}${p.iso.slice(4)}`;
  const d = new Date(`${guess}T00:00:00`);
  return Number.isNaN(d.getTime()) || isoOf(d) !== guess || guess > today ? today : guess;
}

function StepChip({ label, hint, onPress, disabled }) {
  return (
    <TouchableOpacity style={[styles.step, disabled && styles.stepOff]} onPress={onPress} disabled={disabled}
      accessibilityRole="button" accessibilityLabel={hint} accessibilityState={{ disabled: !!disabled }}>
      <Text style={[styles.stepText, disabled && styles.stepTextOff]}>{label}</Text>
    </TouchableOpacity>
  );
}

// onShift(delta): the parent moves the date from its latest value, so two quick taps move it two days.
export default function SlipDateField({ value, onChange, onShift, disabled, inputRef, onSubmitEditing }) {
  const webRef = useRef(null);
  const [open, setOpen] = useState(false);
  const prev = shiftSlipDay(value, -1);
  const next = shiftSlipDay(value, 1);

  const openCalendar = () => {
    if (disabled) return;
    if (Platform.OS === 'web') {
      const el = webRef.current;
      if (!el) return;
      el.value = calendarStart(value);
      try { if (el.showPicker) { el.showPicker(); return; } } catch (e) { /* fall through */ }
      el.focus(); el.click();
      return;
    }
    if (AndroidPicker) {
      // Android: the phone's own date dialog, which also stops a date after today.
      AndroidPicker.open({
        value: new Date(`${calendarStart(value)}T00:00:00`), mode: 'date', maximumDate: new Date(),
        onChange: (e, d) => { if (e && e.type === 'set' && d) onChange(isoToSlipDay(isoOf(d))); },
      });
      return;
    }
    setOpen(true);
  };

  return (
    <View>
      <View style={styles.row}>
        <TextInput ref={inputRef} style={[styles.input, disabled && styles.inputOff]} value={disabled ? '' : value} editable={!disabled}
          onChangeText={onChange} placeholder="For example 11 Dec 2025 or 11/12/2025" placeholderTextColor={Colors.textLight}
          accessibilityLabel="Date on the slip" returnKeyType="next" blurOnSubmit={false} onSubmitEditing={onSubmitEditing} />
        <TouchableOpacity style={[styles.cal, disabled && styles.stepOff]} onPress={openCalendar} disabled={disabled}
          accessibilityRole="button" accessibilityLabel="Pick the date on a calendar">
          <Ionicons name="calendar-outline" size={24} color={disabled ? Colors.textLight : Colors.primary} />
          {Platform.OS === 'web' ? React.createElement('input', {
            ref: webRef, type: 'date', max: isoOf(new Date()), tabIndex: -1, 'aria-hidden': true,
            onChange: (e) => { if (e.target.value) onChange(isoToSlipDay(e.target.value)); },
            style: { position: 'absolute', left: 0, bottom: 0, width: 1, height: 1, opacity: 0, border: 0, padding: 0, pointerEvents: 'none' },
          }) : null}
        </TouchableOpacity>
      </View>
      <View style={styles.steps}>
        <StepChip label="− 1 day" hint="One day earlier" disabled={disabled || !prev} onPress={() => (onShift ? onShift(-1) : onChange(prev))} />
        <StepChip label="+ 1 day" hint="One day later" disabled={disabled || !next} onPress={() => (onShift ? onShift(1) : onChange(next))} />
      </View>
      {Platform.OS === 'ios' || (Platform.OS === 'android' && !AndroidPicker) ? (
        <DateTimePickerModal visible={open} mode="date" title="Date on the slip" maximumDate={new Date()}
          value={new Date(`${calendarStart(value)}T00:00:00`)}
          onConfirm={(d) => { setOpen(false); onChange(isoToSlipDay(isoOf(d))); }} onCancel={() => setOpen(false)} />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', marginBottom: Spacing.xs },
  input: { flex: 1, minHeight: TouchTarget.minHeight, borderWidth: 1, borderColor: Colors.border, borderRadius: BorderRadius.md, paddingHorizontal: Spacing.md, fontSize: FontSize.md, color: Colors.text, backgroundColor: Colors.white },
  inputOff: { backgroundColor: Colors.surfaceAlt },
  cal: { width: TouchTarget.minHeight + 4, minHeight: TouchTarget.minHeight, marginLeft: Spacing.sm, alignItems: 'center', justifyContent: 'center', borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.primary, backgroundColor: Colors.white, position: 'relative' },
  steps: { flexDirection: 'row', marginBottom: Spacing.xs },
  step: { minHeight: TouchTarget.minHeight, paddingHorizontal: Spacing.md, alignItems: 'center', justifyContent: 'center', borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border, backgroundColor: Colors.white, marginRight: Spacing.sm },
  stepOff: { opacity: 0.45 },
  stepText: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text },
  stepTextOff: { color: Colors.textLight },
});
