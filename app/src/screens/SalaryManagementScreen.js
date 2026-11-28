import React, { useState, useCallback, useMemo, useEffect, useRef } from 'react';
import { View, Text, StyleSheet, ScrollView, TouchableOpacity, RefreshControl, Modal, TextInput, ActivityIndicator, Platform, KeyboardAvoidingView, Switch } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect, useNavigation } from '@react-navigation/native';
import { useAuth } from '../context/AuthContext';
import api from '../services/api';
import { Colors, FontSize, Spacing, BorderRadius } from '../constants/theme';
import { formatDate, getShopTodayStr } from '../utils/datetime';
import DateTimePickerModal from '../components/DateTimePickerModal';
import { appAlert, showAlert, showConfirm } from '../utils/alert';
import { buildDisburseBody, takeFromPayLabel, calculateAgainMessage, advanceTakenNow, parseLimitInput, sameLimit, salaryTargetId, LIMIT_INPUT_MESSAGE } from '../utils/staffMoney';
import { payrollKmView, kmApplyDefault, kmDisburseFields } from '../utils/riderKm';
import useSubmitGuard from '../hooks/useSubmitGuard';
import { bumpActivity } from '../hooks/useIdleLock';
import { dayLabel, daysToShow, checkTimes, buildDayBody, isEditable, chipFor, startingTimes, isNoChange } from '../utils/payrollDays';
import { nextCycleStart, alreadySetLine, partialSaveMessage, CARD_LOAD_FAILED, startFromChoices, buildCardBody, goLiveConfirm, salaryFromLine, onAccountLine, errorField, errorText, shortDay, isOnPayAccountRefusal, salaryShown, salaryChangeToSend } from '../utils/payAccount';

const SALARY_TYPES = [
  { label: 'Monthly', value: 'monthly' },
  { label: 'Daily', value: 'daily' },
  { label: 'Hourly', value: 'hourly' },
];

function formatCurrency(val) {
  if (!val && val !== 0) return '—';
  return '₹' + Number(val).toLocaleString('en-IN');
}

// 'YYYY-MM-DD' -> Date (local midnight). Returns null for empty/invalid input
// so the picker opens on "now" instead of a bogus date — no equivalent helper
// existed elsewhere in app/src/utils to reuse (ShiftManagementScreen's
// hhmmToDate/dateToHHMM are 'HH:MM'-only, not applicable here).
const ymdToDate = (ymd) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(ymd || '');
  if (!m) return null;
  const d = new Date(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10));
  return isNaN(d.getTime()) ? null : d;
};

// Date -> 'YYYY-MM-DD' (zero-padded). Matches the string shape periodStart/
// periodEnd's state, handleCalculatePayroll, handleDisburse, and the backend
// all expect unchanged.
const dateToYMD = (date) => {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
};

export default function SalaryManagementScreen() {
  const { user } = useAuth();
  const navigation = useNavigation();
  // A manager the owner switched on for some staff sees this screen view only:
  // the salary list and each person's payments, no Set / Calculate / Pay.
  const isOwner = user?.role === 'owner';
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [salaries, setSalaries] = useState([]);
  const [unsetStaff, setUnsetStaff] = useState([]);
  const [modal, setModal] = useState(false);
  const [historyModal, setHistoryModal] = useState(false);
  const [saving, setSaving] = useState(false);
  const [history, setHistory] = useState([]);
  const [historyUser, setHistoryUser] = useState(null);

  // Form state
  const [editUser, setEditUser] = useState(null);
  const [openedSalary, setOpenedSalary] = useState(null); // what the form opened with; null = salary not set yet
  const [amount, setAmount] = useState('');
  // The owner typed in the salary box since the form opened (pay account:
  // only a typed salary is sent as a change).
  const [amountEdited, setAmountEdited] = useState(false);
  const [salaryType, setSalaryType] = useState('monthly');
  const [notes, setNotes] = useState('');
  // Pay account settings (monthly salaries only). people = who is on the account.
  const [payPeople, setPayPeople] = useState({});
  const [card, setCard] = useState(null);
  const [cardLoading, setCardLoading] = useState(false);
  const [cardFailed, setCardFailed] = useState(false);
  const [leaves, setLeaves] = useState('0');
  const [startDay, setStartDay] = useState('1');
  const [payday, setPayday] = useState('');
  const [startedOn, setStartedOn] = useState('');
  const [lastDay, setLastDay] = useState('');
  const [goLive, setGoLive] = useState(false);
  const [goLiveFrom, setGoLiveFrom] = useState('');
  const [cardError, setCardError] = useState(null); // { field, message }
  const [cardPicker, setCardPicker] = useState(null); // null | 'startedOn' | 'lastDay'
  const [cardPickerValue, setCardPickerValue] = useState(new Date());
  const saveGuard = useSubmitGuard();
  const [advanceLimit, setAdvanceLimit] = useState('');
  const [savedLimit, setSavedLimit] = useState(null);

  // Payroll state
  const [viewTab, setViewTab] = useState('salaries'); // 'salaries' | 'payroll'
  const [payrollModal, setPayrollModal] = useState(false);
  const [payrollCalc, setPayrollCalc] = useState(null);
  const [payrollCalculating, setPayrollCalculating] = useState(false);
  const [payrollUser, setPayrollUser] = useState(null);
  const [periodStart, setPeriodStart] = useState('');
  const [periodEnd, setPeriodEnd] = useState('');
  // Which period field the shared DateTimePickerModal is currently editing, and the
  // Date it should open showing. pickerValue is set ONCE (in openPeriodPicker) rather
  // than recomputed inline on every render — see ShiftManagementScreen.js's identical
  // pattern/comment: DateTimePickerModal resets its local spinner state whenever the
  // `value` prop's object identity changes, so a fresh Date() on every render would
  // silently discard an in-progress selection on an unrelated parent re-render.
  const [periodPickerTarget, setPeriodPickerTarget] = useState(null); // null | 'periodStart' | 'periodEnd'
  const [periodPickerValue, setPeriodPickerValue] = useState(new Date());
  const [paymentMethod, setPaymentMethod] = useState('cash');
  const [paymentRef, setPaymentRef] = useState('');
  const [bonusAmount, setBonusAmount] = useState('');
  // Take from pay (spec 5.6): off unless the owner ticks it.
  const [takeShopping, setTakeShopping] = useState(false);
  // Riders' Km balance (rider km account spec 9 At payroll): the owner's
  // "Apply to this pay" tick. Starts on only when nothing waits for Settle km.
  const [kmApply, setKmApply] = useState(false);
  const disburseGuard = useSubmitGuard();
  // Change a day's attendance from the Payroll tab
  const dayGuard = useSubmitGuard();
  const [showAllDays, setShowAllDays] = useState(false);
  const [dayEdit, setDayEdit] = useState(null); // { day, status, inText, outText }
  const [daySaving, setDaySaving] = useState(false);
  const [dayTimesError, setDayTimesError] = useState('');
  const [daySavedNote, setDaySavedNote] = useState(''); // '' | 'ok' | 'failed'
  const [payStale, setPayStale] = useState(false); // saved a day but the new pay is not worked out yet
  // Back from Settle km first: open this payroll again and recalculate.
  const resumePayroll = useRef(false);
  const [payrollHistory, setPayrollHistory] = useState([]);
  const [payrollHistoryLoading, setPayrollHistoryLoading] = useState(false);
  const [confirmedHalfDays, setConfirmedHalfDays] = useState([]); // array of 'YYYY-MM-DD' date strings
  // This employee's own payment history (not the global payrollHistory list above),
  // fetched fresh each time the payroll modal opens — used to warn/block on a
  // period that overlaps a payment already made, mirroring the same overlap rule
  // POST /staff/payroll/disburse enforces server-side, but surfaced BEFORE the
  // manager taps Disburse rather than only as an error after (staff-ux-checklist #6).
  const [employeePayments, setEmployeePayments] = useState([]);
  // View-only payments list for one person (manager path).
  const [paymentsFor, setPaymentsFor] = useState(null); // { name, loading, payments }

  const fetchData = useCallback(async () => {
    try {
      const res = await api.getSalaries();
      if (isOwner) {
        setSalaries(res.data?.salaries || []);
      } else {
        // Manager shape: { salary: own | null, salaries: [people the owner allowed] }
        const own = res.data?.salary ? [{ ...res.data.salary, user_role: res.data.salary.user_role || user?.role }] : [];
        setSalaries([...own, ...(res.data?.salaries || [])]);
      }
      setUnsetStaff(res.data?.unset || []);
      try {
        const pp = await api.getPayPeople();
        const map = {};
        (pp.data || []).forEach((x) => { if (x.on_account) map[x.user_id] = x; });
        setPayPeople(map);
      } catch (e2) { /* the cards just show no pay account line */ }
    } catch (e) {
      console.error('Fetch salaries error:', e);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [isOwner, user?.role]);

  useFocusEffect(useCallback(() => {
    fetchData();
    if (resumePayroll.current) {
      resumePayroll.current = false;
      setPayrollModal(true);
      calcRef.current && calcRef.current();
    }
  }, [fetchData]));

  const openSetModal = (staffMember, existing = null) => {
    setEditUser(staffMember);
    setAmount(existing ? String(existing.monthly_salary) : '');
    setAmountEdited(false);
    setSalaryType(existing?.salary_type || 'monthly');
    setNotes('');
    setCard(null);
    setCardFailed(false);
    setLeaves('0'); setStartDay('1'); setPayday(''); setStartedOn(''); setLastDay('');
    setGoLive(false); setGoLiveFrom(''); setCardError(null);
    setOpenedSalary(existing ? { amount: String(existing.monthly_salary), type: existing.salary_type || 'monthly' } : null);
    const lim = existing && existing.advance_limit != null && existing.advance_limit !== '' ? Number(existing.advance_limit) : null;
    setSavedLimit(lim);
    setAdvanceLimit(lim == null ? '' : String(lim));
    setModal(true);
    // Fetch the pay account settings so the boxes show what is saved (a new person gets defaults).
    const uid = salaryTargetId(staffMember);
    if (uid) {
      setCardLoading(true);
      api.getPayCard(uid).then((res) => {
        const c = res.data;
        if (!c) { setCardFailed(true); return; }
        setCard(c);
        // On the account the box shows the salary in effect this pay month.
        // (only while the box still holds the saved salary, so typing is never overwritten).
        if (c.on_account && c.salary_now != null && existing) {
          setAmount((prev) => (prev === String(existing.monthly_salary) ? String(c.salary_now) : prev));
        }
        setLeaves(String(c.paid_leaves_per_month ?? 0));
        setStartDay(String(c.cycle_start_day ?? 1));
        setPayday(c.payday == null ? '' : String(c.payday));
        setStartedOn(c.pay_start_date || '');
        setLastDay(c.pay_end_date || '');
        const ch = startFromChoices(c);
        if (ch.length) setGoLiveFrom(ch[0].value);
      }).catch((e) => {
        setCardFailed(true);
      }).finally(() => setCardLoading(false));
    }
  };

  const openCardPicker = (target, current) => {
    setCardPickerValue(ymdToDate(current) || new Date());
    setCardPicker(target);
  };
  const handleCardPickerConfirm = (date) => {
    const v = dateToYMD(date);
    if (cardPicker === 'startedOn') setStartedOn(v);
    if (cardPicker === 'lastDay') setLastDay(v);
    setCardPicker(null);
  };

  const showCardError = (field, message) => {
    setCardError({ field, message });
    appAlert('Error', message);
  };

  const handleSave = async () => {
    if (!editUser || !amount || Number(amount) <= 0) {
      appAlert('Error', 'Please enter a valid salary amount.');
      return;
    }
    // A salary row's own id is not a user id: use user_id for existing rows.
    const userId = salaryTargetId(editUser);
    const onAccount = !!(card && card.on_account);
    const isMonthly = salaryType === 'monthly';
    // Only wait for the card to load when the person already has a monthly salary.
    if (isMonthly && (cardLoading || cardFailed)) return;
    setCardError(null);
    const limit = parseLimitInput(advanceLimit);
    if (!limit.ok) {
      showAlert('Advance limit', LIMIT_INPUT_MESSAGE);
      return;
    }

    let body = null;
    let goLiveDay = '';
    if (isMonthly) {
      const built = buildCardBody({
        leaves, startDay, payday, startedOn, lastDay,
        // On the account a salary change goes through the card (applies from the next pay month).
        monthlySalary: onAccount ? salaryChangeToSend(card, amount, amountEdited) : null,
        startFrom: !onAccount && goLive ? goLiveFrom : '',
      });
      if (built.error) { showCardError(built.field, built.error); return; }
      body = built.body;
      goLiveDay = body.start_from || '';
    }

    const run = async () => {
      setSaving(true);
      try {
        const salaryChanged = !openedSalary
          || String(amount) !== openedSalary.amount
          || salaryType !== openedSalary.type
          || notes.trim() !== '';
        if ((!isMonthly || !onAccount) && salaryChanged) {
          // Not on the account: the salary saves as it always has.
          await api.setSalary({
            user_id: userId,
            monthly_salary: Number(amount),
            salary_type: salaryType,
            notes: notes.trim() || undefined,
          });
          // The salary is saved now; a retry must not write it again
          setOpenedSalary({ amount: String(amount), type: salaryType });
          setNotes('');
        }
        if (isMonthly) {
          try {
            await api.setPayCard(userId, body);
          } catch (e) {
            const field = errorField(e);
            const text = errorText(e, 'Could not save the pay account settings.');
            if (field) setCardError({ field, message: text });
            appAlert('Error', onAccount ? text : partialSaveMessage(text));
            await fetchData();
            return; // keep the form open so the box can be fixed
          }
        }
        if (!sameLimit(limit.value, savedLimit)) {
          try {
            await api.setAdvanceLimit(userId, limit.value);
            setSavedLimit(limit.value);
          } catch (e) {
            showAlert('Advance limit', e.raw_message || e.message || 'The advance limit was not saved. Try again.');
            await fetchData();
            return; // keep the form open so the limit can be fixed
          }
        }
        setModal(false);
        await fetchData();
      } catch (e) {
        appAlert('Error', e.message || 'Failed to save salary.');
      } finally {
        setSaving(false);
      }
    };

    if (goLiveDay) {
      // The confirm callback runs after handleSave returns, so it needs its own guard.
      showConfirm('Use the pay account?', goLiveConfirm(editUser.name || editUser.user_name, goLiveDay), saveGuard(run), { confirmLabel: 'Continue' });
    } else {
      await run();
    }
  };

  // The "Pay account" section of the Set Salary form (monthly salaries only).
  const renderPayAccount = () => {
    const onAccount = !!(card && card.on_account);
    const bad = (f) => cardError && cardError.field === f;
    const msg = (f) => (bad(f) ? <Text style={styles.fieldError}>{cardError.message}</Text> : null);
    const dateBox = (field, value, target) => (
      <TouchableOpacity
        style={[styles.input, styles.datePickerBtn, bad(field) && styles.inputError]}
        onPress={() => openCardPicker(target, value)}
      >
        <Ionicons name="calendar-outline" size={18} color={value ? Colors.primary : Colors.textLight} />
        <Text style={value ? styles.inputValueText : styles.inputPlaceholderText}>
          {value ? shortDay(value) : 'Not set'}
        </Text>
      </TouchableOpacity>
    );
    const choices = card ? startFromChoices(card) : [];
    const newAmount = Number(amount);
    // On the account a changed salary applies from the next pay month.
    const nextFrom = card && card.current_cycle ? nextCycleStart(card.current_cycle.start) : '';
    const changed = onAccount && salaryChangeToSend(card, amount, amountEdited) !== null;
    return (
      <View style={styles.paySection}>
        <Text style={styles.paySectionTitle}>Pay account</Text>
        {cardLoading && <ActivityIndicator color={Colors.primary} />}
        {onAccount && !!alreadySetLine(card) && <Text style={styles.payNote}>{alreadySetLine(card)}</Text>}
        {changed && !!nextFrom && (
          <Text style={styles.payNote}>{salaryFromLine(newAmount, nextFrom)}</Text>
        )}

        <Text style={styles.label}>Paid leaves a month</Text>
        <TextInput
          style={[styles.input, bad('paid_leaves_per_month') && styles.inputError]}
          value={leaves} onChangeText={setLeaves} keyboardType="number-pad"
          placeholder="0" placeholderTextColor={Colors.textLight}
        />
        {msg('paid_leaves_per_month')}

        <Text style={styles.label}>Pay month starts on day (1 to 28)</Text>
        <TextInput
          style={[styles.input, bad('cycle_start_day') && styles.inputError, onAccount && styles.inputLocked]}
          value={startDay} onChangeText={setStartDay} keyboardType="number-pad" editable={!onAccount}
          placeholder="1" placeholderTextColor={Colors.textLight}
        />
        {onAccount && <Text style={styles.payNote}>Can't change once someone is on the pay account.</Text>}
        {msg('cycle_start_day')}

        <Text style={styles.label}>Payday (1 to 28)</Text>
        <TextInput
          style={[styles.input, bad('payday') && styles.inputError]}
          value={payday} onChangeText={setPayday} keyboardType="number-pad"
          placeholder={startDay || '1'} placeholderTextColor={Colors.textLight}
        />
        {msg('payday')}

        <Text style={styles.label}>Started working on (optional)</Text>
        {dateBox('pay_start_date', startedOn, 'startedOn')}
        {!!startedOn && (
          <TouchableOpacity onPress={() => setStartedOn('')}><Text style={styles.clearText}>Clear date</Text></TouchableOpacity>
        )}
        {msg('pay_start_date')}

        <Text style={styles.label}>Last day (optional)</Text>
        {dateBox('pay_end_date', lastDay, 'lastDay')}
        {!!lastDay && (
          <TouchableOpacity onPress={() => setLastDay('')}><Text style={styles.clearText}>Clear date</Text></TouchableOpacity>
        )}
        {msg('pay_end_date')}

        {!onAccount && !!card && choices.length > 0 && (
          <View style={styles.goLiveBox}>
            <View style={styles.goLiveRow}>
              <Text style={styles.goLiveText}>Use the pay account from {shortDay(goLiveFrom)}</Text>
              <Switch value={goLive} onValueChange={setGoLive} trackColor={{ true: Colors.primary }} />
            </View>
            {goLive && choices.length > 1 && (
              <View style={[styles.typeRow, { marginTop: Spacing.sm }]}>
                {choices.map((c) => (
                  <TouchableOpacity
                    key={c.value}
                    style={[styles.typeChip, goLiveFrom === c.value && styles.typeChipActive]}
                    onPress={() => setGoLiveFrom(c.value)}
                  >
                    <Text style={[styles.typeChipText, goLiveFrom === c.value && styles.typeChipTextActive]}>{c.label}</Text>
                  </TouchableOpacity>
                ))}
              </View>
            )}
            {msg('start_from')}
          </View>
        )}
        {onAccount && <Text style={styles.payNote}>On the pay account since {shortDay(card.pay_account_from)}.</Text>}
      </View>
    );
  };

  const viewPayments = async (sal) => {
    setPaymentsFor({ name: sal.user_name, loading: true, payments: [] });
    try {
      const res = await api.getPayrollHistory({ user_id: sal.user_id, limit: 50 });
      setPaymentsFor({ name: sal.user_name, loading: false, payments: res.data?.payments || [] });
    } catch (e) {
      setPaymentsFor(null);
      showAlert('Could not load payments', e.message || 'Check the internet and try again.');
    }
  };

  const viewHistory = async (sal) => {
    setHistoryUser(sal);
    try {
      const res = await api.getSalaryHistory(sal.user_id);
      setHistory(res.data || []);
      setHistoryModal(true);
    } catch (e) {
      appAlert('Error', e.message || 'Failed to load history.');
    }
  };

  // ─── Payroll functions ──────────────────────────────────
  const getDefaultPeriod = () => {
    const now = new Date();
    const y = now.getFullYear();
    const m = now.getMonth(); // 0-indexed
    const start = `${y}-${String(m + 1).padStart(2, '0')}-01`;
    const lastDay = new Date(y, m + 1, 0).getDate();
    const end = `${y}-${String(m + 1).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
    return { start, end };
  };

  const openPayrollModal = (sal) => {
    setPayrollUser(sal);
    const { start, end } = getDefaultPeriod();
    setPeriodStart(start);
    setPeriodEnd(end);
    setPayrollCalc(null);
    setDaySavedNote('');
    setPayStale(false);
    setShowAllDays(false);
    setPaymentMethod('cash');
    setPaymentRef('');
    setBonusAmount('');
    setTakeShopping(false);
    setKmApply(false);
    setConfirmedHalfDays([]);
    // Reset before the fetch resolves so a previously-opened employee's payments
    // can't briefly leak into this modal's overlap check for the newly-selected one.
    setEmployeePayments([]);
    api.getPayrollHistory({ user_id: sal.user_id, limit: 100 })
      .then((res) => setEmployeePayments(res.data?.payments || []))
      .catch(() => setEmployeePayments([]));
    setPayrollModal(true);
  };

  const handleCalculatePayroll = async (datesOverride) => {
    if (!periodStart || !periodEnd) {
      appAlert('Error', 'Please enter period dates.');
      return false;
    }
    const confirmedDates = datesOverride !== undefined ? datesOverride : confirmedHalfDays;
    setPayrollCalculating(true);
    try {
      const res = await api.calculatePayroll({
        user_id: payrollUser.user_id || payrollUser.id,
        period_start: periodStart,
        period_end: periodEnd,
        confirmed_half_day_dates: confirmedDates,
      });
      setPayrollCalc(res.data);
      setPayStale(false);
      setDaySavedNote('');
      return true;
    } catch (e) {
      appAlert('Error', e.message || 'Failed to calculate.');
      return false;
    } finally {
      setPayrollCalculating(false);
    }
  };

  const openDayEdit = (day) => {
    if (!isEditable(day, getShopTodayStr())) return;
    const t = startingTimes(day, payrollCalc && payrollCalc.default_times);
    setDayTimesError('');
    setDaySavedNote('');
    setDayEdit({ day, status: chipFor(day), inText: t.inText, outText: t.outText });
  };

  const saveDay = async () => {
    if (!dayEdit || !payrollCalc) return;
    const { day, status, inText, outText } = dayEdit;
    const wantsTimes = (status === 'present' || status === 'half_day') && (day.sessions || 0) < 2;
    if (wantsTimes) {
      const t = checkTimes(inText, outText);
      if (!t.ok) { setDayTimesError(t.message); return; }
    }
    if (isNoChange(day, { status, inText, outText })) { setDayEdit(null); return; }
    setDaySaving(true);
    try {
      await api.editPayrollDay(buildDayBody({
        userId: payrollUser.user_id || payrollUser.id,
        date: day.date, status, inText, outText, sessions: day.sessions,
      }));
      setDayEdit(null);
      setPayStale(true);
      setDaySavedNote('');
      const worked = await handleCalculatePayroll();
      setDaySavedNote(worked ? 'ok' : 'failed');
    } catch (e) {
      showAlert('Could not change this day', e.message || 'Please try again.');
    } finally {
      setDaySaving(false);
    }
  };

  const calcRef = useRef(null);
  calcRef.current = () => handleCalculatePayroll();

  // The km tick follows the figures: reset when the carry or the
  // settle-first state changes (a recalculation with the same figures keeps
  // the owner's choice).
  const kmKey = payrollCalc && payrollCalc.km
    ? `${payrollCalc.km.carried_paise}|${payrollCalc.km.unsettled ? 1 : 0}` : '';
  useEffect(() => {
    setKmApply(payrollCalc && payrollCalc.km ? kmApplyDefault(payrollCalc.km) : false);
  }, [kmKey]);

  const settleKmFirst = () => {
    if (!payrollCalc) return;
    resumePayroll.current = true;
    setPayrollModal(false);
    navigation.navigate('RiderKm', { userId: payrollCalc.user.id, name: payrollCalc.user.name });
  };

  // Toggle a partial-day date's confirmed-as-half-day state and immediately
  // re-run the calculation with the new list (reads current state directly —
  // this runs once per tap, so there's no staleness — rather than via the
  // async setConfirmedHalfDays updater, which would require the recalculate
  // call to live inside the updater function as a side effect).
  const toggleHalfDay = (date) => {
    const next = confirmedHalfDays.includes(date)
      ? confirmedHalfDays.filter((d) => d !== date)
      : [...confirmedHalfDays, date];
    setConfirmedHalfDays(next);
    handleCalculatePayroll(next);
  };

  // Opens the shared picker for a given period field, computing its starting Date
  // ONCE (from the field's current 'YYYY-MM-DD' string, or "now" if empty/unset) so
  // it opens pre-set to the existing date — see the periodPickerValue state comment
  // above for why this must be a one-time computation rather than recomputed on render.
  const openPeriodPicker = (target, currentYMD) => {
    setPeriodPickerValue(ymdToDate(currentYMD) || new Date());
    setPeriodPickerTarget(target);
  };

  const handlePeriodPickerConfirm = (date) => {
    const ymd = dateToYMD(date);
    if (periodPickerTarget === 'periodStart') setPeriodStart(ymd);
    else if (periodPickerTarget === 'periodEnd') setPeriodEnd(ymd);
    setPeriodPickerTarget(null);
  };

  // Mirrors POST /staff/payroll/disburse's own overlap query exactly (server/routes/
  // staff-management.js, 'SELECT id, period_start, period_end FROM salary_payments
  // WHERE user_id = ? AND status != ? AND period_start <= ? AND period_end >= ?' with
  // params (user_id, 'cancelled', period_end, period_start)): same exclusion
  // (status !== 'cancelled'), same two comparisons, same direction. Recomputes
  // whenever the selected period or the fetched history changes.
  const overlappingPayment = useMemo(() => {
    if (!periodStart || !periodEnd) return null;
    return employeePayments.find((p) => p.status !== 'cancelled' && p.period_start <= periodEnd && p.period_end >= periodStart) || null;
  }, [periodStart, periodEnd, employeePayments]);

  // Quiet reference note (only shown when there's no overlap warning to show instead) —
  // the most recent non-cancelled payment by period_end, so the manager has a natural
  // anchor point before picking dates at all.
  const mostRecentPayment = useMemo(() => {
    return employeePayments
      .filter((p) => p.status !== 'cancelled')
      .reduce((latest, p) => (!latest || p.period_end > latest.period_end ? p : latest), null);
  }, [employeePayments]);

  const handleDisburse = async () => {
    if (!payrollCalc) return;
    const bonus = Number(bonusAmount) || 0;
    // advances_deducted = pending advances only; net_amount already has the
    // shopping money taken off when Take from pay is ticked (the server adds
    // the shopping total to the deduction itself and checks both).
    const money = buildDisburseBody(payrollCalc.calculation, { take: takeShopping, bonus });
    // net_amount stays the pay before the km balance: the server applies the
    // carry itself (Ruling 11). finalNet is what is handed over, for display.
    const km = payrollKmView(payrollCalc.km, payrollCalc.user.name, Math.round(money.net_amount * 100), kmApply);
    const kmFields = kmDisburseFields(km);
    const finalNet = km ? km.takeHomePaise / 100 : money.net_amount;

    const doDisburse = async () => {
      setSaving(true);
      try {
        await api.disburseSalary({
          user_id: payrollUser.user_id || payrollUser.id,
          period_start: periodStart,
          period_end: periodEnd,
          base_salary: payrollCalc.calculation.base_pay,
          days_worked: payrollCalc.attendance_summary.days_worked,
          days_in_period: payrollCalc.period.days,
          hours_worked: payrollCalc.attendance_summary.total_hours,
          late_days: payrollCalc.attendance_summary.late_days,
          absent_days: payrollCalc.attendance_summary.absent_days,
          leaves_taken: payrollCalc.attendance_summary.leave_days,
          deductions: payrollCalc.calculation.deductions,
          bonus,
          ...money,
          ...kmFields,
          payment_method: paymentMethod,
          payment_reference: paymentRef,
        });
        setPayrollModal(false);
        appAlert('Success', `Salary of ${formatCurrency(finalNet)} disbursed.`);
        fetchPayrollHistory();
      } catch (e) {
        const again = calculateAgainMessage(e);
        if (isOnPayAccountRefusal(e)) {
          // The pay people list did not load, so the row still said Pay.
          setPayrollModal(false);
          navigation.navigate('PayAccount', { userId: payrollCalc.user.id, name: payrollCalc.user.name });
        } else if (e && e.code === 'CHANGED') {
          // The km balance moved since Calculate: get the figures again.
          showAlert('Figures changed', e.raw_message || e.message);
          handleCalculatePayroll();
        } else if (again) {
          showConfirm('Calculate again', again, () => handleCalculatePayroll(), { confirmLabel: 'Calculate again' });
        } else {
          appAlert('Error', e.message || 'Failed to disburse.');
        }
      } finally {
        setSaving(false);
      }
    };

    const takeText = money.take_shopping_money
      ? ` ${formatCurrency(money.take_shopping_money.expected_total)} unsettled shopping money is taken from pay.`
      : '';
    const kmText = km && km.applied ? ` Km balance applied: ${km.balanceText}.` : '';
    showConfirm('Confirm Payment', `Disburse ${formatCurrency(finalNet)} to ${payrollCalc.user.name}?${takeText}${kmText}`, disburseGuard(doDisburse), { confirmLabel: 'Pay' });
  };

  const fetchPayrollHistory = async () => {
    setPayrollHistoryLoading(true);
    try {
      const res = await api.getPayrollHistory();
      setPayrollHistory(res.data?.payments || []);
    } catch (e) {
      console.error('Fetch payroll error:', e);
    } finally {
      setPayrollHistoryLoading(false);
    }
  };

  const roleBadge = (role) => {
    const colors = { manager: Colors.roleManager, employee: Colors.roleEmployee, delivery_partner: Colors.roleDelivery };
    const labels = { manager: 'Manager', employee: 'Employee', delivery_partner: 'Delivery' };
    return (
      <View style={[styles.badge, { backgroundColor: colors[role] || Colors.textLight }]}>
        <Text style={styles.badgeText}>{labels[role] || role}</Text>
      </View>
    );
  };

  if (loading) {
    return <View style={styles.center}><ActivityIndicator size="large" color={Colors.primary} /></View>;
  }

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); fetchData(); }} colors={[Colors.primary]} />}
    >
      {/* Tab Toggle */}
      {user?.role === 'owner' && (
        <View style={styles.tabRow}>
          <TouchableOpacity
            style={[styles.tabBtn, viewTab === 'salaries' && styles.tabBtnActive]}
            onPress={() => setViewTab('salaries')}
          >
            <Ionicons name="wallet-outline" size={18} color={viewTab === 'salaries' ? '#fff' : Colors.textSecondary} />
            <Text style={[styles.tabBtnText, viewTab === 'salaries' && styles.tabBtnTextActive]}>Salaries</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.tabBtn, viewTab === 'payroll' && styles.tabBtnActive]}
            onPress={() => { setViewTab('payroll'); if (payrollHistory.length === 0) fetchPayrollHistory(); }}
          >
            <Ionicons name="cash-outline" size={18} color={viewTab === 'payroll' ? '#fff' : Colors.textSecondary} />
            <Text style={[styles.tabBtnText, viewTab === 'payroll' && styles.tabBtnTextActive]}>Payroll</Text>
          </TouchableOpacity>
          {/* The pay account list is its own screen (PayAccountScreen). */}
          <TouchableOpacity
            style={styles.tabBtn}
            onPress={() => navigation.navigate('PayAccount')}
            accessibilityRole="button"
            accessibilityLabel="Pay account"
          >
            <Ionicons name="calendar-outline" size={18} color={Colors.textSecondary} />
            <Text style={styles.tabBtnText}>Pay account</Text>
          </TouchableOpacity>
        </View>
      )}

      {!isOwner && (
        <View style={styles.viewOnlyNote}>
          <Ionicons name="eye-outline" size={20} color={Colors.textSecondary} />
          <Text style={styles.viewOnlyText}>View only. Only the owner can change or pay salaries.</Text>
        </View>
      )}

      {viewTab === 'salaries' && (<>
      {/* Staff without salaries */}
      {unsetStaff.length > 0 && (
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Salary Not Set</Text>
          {unsetStaff.map(s => (
            <TouchableOpacity
              key={s.id}
              style={styles.unsetCard}
              onPress={() => openSetModal(s)}
            >
              <View style={{ flex: 1 }}>
                <Text style={styles.cardName}>{s.name}</Text>
                <View style={styles.metaRow}>
                  {roleBadge(s.role)}
                  <Text style={styles.metaText}>{s.phone}</Text>
                </View>
              </View>
              <View style={styles.setBtn}>
                <Ionicons name="add-circle" size={24} color={Colors.primary} />
                <Text style={styles.setBtnText}>Set</Text>
              </View>
            </TouchableOpacity>
          ))}
        </View>
      )}

      {/* Staff with salaries */}
      <View style={styles.section}>
        <Text style={styles.sectionTitle}>
          Staff Salaries {salaries.length > 0 ? `(${salaries.length})` : ''}
        </Text>
        {salaries.length === 0 && unsetStaff.length === 0 ? (
          <View style={styles.empty}>
            <Ionicons name="wallet-outline" size={48} color={Colors.textLight} />
            <Text style={styles.emptyText}>
              {isOwner ? 'No staff members yet' : 'No salary set yet for the people you can see.'}
            </Text>
          </View>
        ) : (
          salaries.map(s => (
            <View key={s.id} style={styles.card}>
              <View style={styles.cardHeader}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.cardName}>{s.user_name}</Text>
                  <View style={styles.metaRow}>
                    {roleBadge(s.user_role)}
                  </View>
                  {payPeople[s.user_id] && (
                    <Text style={styles.payLine}>{onAccountLine(payPeople[s.user_id])}</Text>
                  )}
                </View>
                <View style={{ alignItems: 'flex-end' }}>
                  <Text style={styles.salaryAmount}>{formatCurrency(salaryShown(s, payPeople[s.user_id]))}</Text>
                  <Text style={styles.salaryType}>
                    {s.salary_type === 'monthly' ? '/month' : s.salary_type === 'daily' ? '/day' : '/hour'}
                  </Text>
                </View>
              </View>
              {isOwner && s.advance_limit != null && s.advance_limit !== '' && (
                <Text style={styles.limitLine}>Advance limit {formatCurrency(Number(s.advance_limit))} a month</Text>
              )}
              {isOwner ? (
              <View style={styles.cardFooter}>
                <TouchableOpacity style={styles.linkBtn} onPress={() => openSetModal(s, s)}>
                  <Ionicons name="create-outline" size={16} color={Colors.primary} />
                  <Text style={styles.linkBtnText}>Update</Text>
                </TouchableOpacity>
                <TouchableOpacity style={styles.linkBtn} onPress={() => viewHistory(s)}>
                  <Ionicons name="time-outline" size={16} color={Colors.info} />
                  <Text style={[styles.linkBtnText, { color: Colors.info }]}>History</Text>
                </TouchableOpacity>
                {payPeople[s.user_id] && (
                  <TouchableOpacity
                    style={styles.linkBtn}
                    onPress={() => navigation.navigate('PayAccount', { userId: s.user_id, name: s.user_name })}
                  >
                    <Ionicons name="wallet-outline" size={16} color={Colors.success} />
                    <Text style={[styles.linkBtnText, { color: Colors.success }]}>Open pay</Text>
                  </TouchableOpacity>
                )}
              </View>
              ) : (
              <TouchableOpacity
                style={styles.paymentsRow}
                onPress={() => viewPayments(s)}
                accessibilityRole="button"
                accessibilityLabel={`See payments for ${s.user_name}`}
              >
                <Ionicons name="receipt-outline" size={20} color={Colors.primary} />
                <Text style={styles.paymentsRowText}>See payments</Text>
                <Ionicons name="chevron-forward" size={20} color={Colors.textSecondary} />
              </TouchableOpacity>
              )}
            </View>
          ))
        )}
      </View>
      </>)}

      {/* ─── Payroll Tab ─────────────────────────────────── */}
      {viewTab === 'payroll' && (
        <View>
          {/* Pay Salary buttons for each staff */}
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>Pay Salary</Text>
            {salaries.length === 0 ? (
              <Text style={{ color: Colors.textLight, textAlign: 'center', paddingVertical: Spacing.lg }}>
                Set salaries first to use payroll.
              </Text>
            ) : (
              salaries.map(s => {
                // On the pay account: old Payroll refuses them, so open their pay account instead.
                const onPay = !!payPeople[s.user_id];
                return (
                <TouchableOpacity
                  key={s.id}
                  style={styles.card}
                  onPress={() => (onPay
                    ? navigation.navigate('PayAccount', { userId: s.user_id, name: s.user_name })
                    : openPayrollModal(s))}
                  accessibilityRole="button"
                  accessibilityLabel={`${s.user_name}, ${onPay ? 'Open pay' : 'Pay'}`}
                >
                  <View style={styles.cardHeader}>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.cardName}>{s.user_name}</Text>
                      <View style={styles.metaRow}>
                        {roleBadge(s.user_role)}
                        <Text style={styles.metaText}>{formatCurrency(salaryShown(s, payPeople[s.user_id]))}/{s.salary_type === 'monthly' ? 'mo' : s.salary_type === 'daily' ? 'day' : 'hr'}</Text>
                      </View>
                      {s.pending_advance_amount > 0 && (
                        <View style={styles.advanceBadge}>
                          <Ionicons name="alert-circle-outline" size={12} color={Colors.warning} />
                          <Text style={styles.advanceBadgeText}>{formatCurrency(s.pending_advance_amount)} advance pending</Text>
                        </View>
                      )}
                    </View>
                    <View style={[styles.payBtn]}>
                      <Ionicons name={onPay ? 'wallet-outline' : 'cash'} size={20} color={Colors.success} />
                      <Text style={{ color: Colors.success, fontSize: FontSize.sm, fontWeight: '600' }}>{onPay ? 'Open pay' : 'Pay'}</Text>
                    </View>
                  </View>
                </TouchableOpacity>
                );
              })
            )}
          </View>

          {/* Payment History */}
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>Payment History</Text>
            {payrollHistoryLoading ? (
              <ActivityIndicator color={Colors.primary} style={{ paddingVertical: Spacing.lg }} />
            ) : payrollHistory.length === 0 ? (
              <Text style={{ color: Colors.textLight, textAlign: 'center', paddingVertical: Spacing.lg }}>
                No payments yet.
              </Text>
            ) : (
              payrollHistory.map(p => (
                <View key={p.id} style={styles.card}>
                  <View style={styles.cardHeader}>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.cardName}>{p.user_name}</Text>
                      <Text style={styles.metaText}>
                        {p.period_start} to {p.period_end}
                      </Text>
                    </View>
                    <View style={{ alignItems: 'flex-end' }}>
                      <Text style={styles.salaryAmount}>{formatCurrency(p.net_amount)}</Text>
                      <Text style={[styles.salaryType, { color: p.status === 'paid' ? Colors.success : Colors.warning }]}>
                        {p.status === 'paid' ? 'Paid' : 'Pending'}
                      </Text>
                    </View>
                  </View>
                  <View style={{ paddingHorizontal: Spacing.md, paddingBottom: Spacing.sm }}>
                    <Text style={{ fontSize: FontSize.xs, color: Colors.textLight }}>
                      {p.days_worked} days worked • {p.late_days} late • {p.absent_days} absent
                      {p.advances_deducted > 0 ? ` • Adv: -${formatCurrency(p.advances_deducted)}` : ''}
                      {p.bonus > 0 ? ` • Bonus: +${formatCurrency(p.bonus)}` : ''}
                    </Text>
                    {p.paid_at && (
                      <Text style={{ fontSize: FontSize.xs, color: Colors.textLight, marginTop: 2 }}>
                        Paid on {formatDate(p.paid_at)} via {p.payment_method} • by {p.paid_by_name}
                      </Text>
                    )}
                  </View>
                </View>
              ))
            )}
          </View>
        </View>
      )}

      {/* ─── Set/Update Salary Modal ─────────────────────── */}
      <Modal visible={modal} transparent animationType="slide" onRequestClose={() => setModal(false)}>
        <KeyboardAvoidingView style={styles.modalOverlay} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          <View style={styles.modalContent}>
            <ScrollView keyboardShouldPersistTaps="handled">
            <Text style={styles.modalTitle}>
              {editUser ? `Set Salary — ${editUser.name || editUser.user_name}` : 'Set Salary'}
            </Text>

            <Text style={styles.label}>Salary Amount (₹)</Text>
            <TextInput
              style={styles.input}
              value={amount}
              onChangeText={(t) => { setAmount(t); setAmountEdited(true); }}
              keyboardType="numeric"
              placeholder="e.g. 15000"
              placeholderTextColor={Colors.textLight}
            />

            <Text style={styles.label}>Type</Text>
            <View style={styles.typeRow}>
              {SALARY_TYPES.map(t => (
                <TouchableOpacity
                  key={t.value}
                  style={[styles.typeChip, salaryType === t.value && styles.typeChipActive]}
                  onPress={() => { if (!(card && card.on_account)) setSalaryType(t.value); }}
                >
                  <Text style={[styles.typeChipText, salaryType === t.value && styles.typeChipTextActive]}>
                    {t.label}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>

            <Text style={styles.label}>Monthly advance limit (₹)</Text>
            <TextInput
              style={styles.input}
              value={advanceLimit}
              onChangeText={setAdvanceLimit}
              keyboardType="numeric"
              placeholder="Shop limit"
              placeholderTextColor={Colors.textLight}
            />
            <Text style={{ fontSize: FontSize.xs, color: Colors.textLight, marginTop: 4 }}>
              Leave empty to use the shop limit. Above this, an advance needs a manager or owner PIN.
            </Text>

            {salaryType === 'monthly' && renderPayAccount()}

            {!(card && card.on_account) && (<>
            <Text style={styles.label}>Reason / Notes</Text>
            <TextInput
              style={[styles.input, { height: 60 }]}
              value={notes}
              onChangeText={setNotes}
              placeholder="Optional — reason for change"
              placeholderTextColor={Colors.textLight}
              multiline
            />
            </>)}
            {salaryType === 'monthly' && cardFailed && <Text style={styles.fieldError}>{CARD_LOAD_FAILED}</Text>}

            <View style={styles.modalActions}>
              <TouchableOpacity style={styles.cancelBtn} onPress={() => setModal(false)}>
                <Text style={styles.cancelBtnText}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.saveBtn} onPress={saveGuard(handleSave)} disabled={saving || (salaryType === 'monthly' && (cardLoading || cardFailed))}>
                <Text style={styles.saveBtnText}>{saving ? 'Saving...' : 'Save'}</Text>
              </TouchableOpacity>
            </View>
            </ScrollView>
          </View>
        </KeyboardAvoidingView>
        <DateTimePickerModal
          visible={!!cardPicker}
          mode="date"
          value={cardPickerValue}
          onConfirm={handleCardPickerConfirm}
          onCancel={() => setCardPicker(null)}
        />
      </Modal>

      {/* ─── Salary History Modal ────────────────────────── */}
      <Modal visible={historyModal} transparent animationType="slide" onRequestClose={() => setHistoryModal(false)}>
        <KeyboardAvoidingView style={styles.modalOverlay} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          <View style={styles.modalContent}>
            <Text style={styles.modalTitle}>
              Salary History — {historyUser?.user_name}
            </Text>
            {history.length === 0 ? (
              <Text style={styles.emptyText}>No salary changes recorded.</Text>
            ) : (
              <ScrollView style={{ maxHeight: 300 }}>
                {history.map(h => (
                  <View key={h.id} style={styles.historyRow}>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.historyChange}>
                        {formatCurrency(h.old_salary)} → {formatCurrency(h.new_salary)}
                      </Text>
                      {h.reason ? <Text style={styles.historyReason}>{h.reason}</Text> : null}
                      <Text style={styles.historyMeta}>
                        by {h.changed_by_name} • {formatDate(h.created_at)}
                      </Text>
                    </View>
                  </View>
                ))}
              </ScrollView>
            )}
            <TouchableOpacity
              style={[styles.saveBtn, { alignSelf: 'flex-end', marginTop: Spacing.md }]}
              onPress={() => setHistoryModal(false)}
            >
              <Text style={styles.saveBtnText}>Close</Text>
            </TouchableOpacity>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      {/* ─── Payments for one person (view only) ─────────── */}
      <Modal visible={!!paymentsFor} transparent animationType="slide" onRequestClose={() => setPaymentsFor(null)}>
        <View style={styles.modalOverlay}>
          <View style={styles.modalContent}>
            <Text style={styles.modalTitle}>Payments — {paymentsFor?.name}</Text>
            {paymentsFor?.loading ? (
              <ActivityIndicator color={Colors.primary} style={{ paddingVertical: Spacing.lg }} />
            ) : (paymentsFor?.payments || []).length === 0 ? (
              <Text style={styles.emptyText}>No salary paid yet.</Text>
            ) : (
              <ScrollView style={{ maxHeight: 360 }}>
                {paymentsFor.payments.map((p) => (
                  <View key={p.id} style={styles.historyRow}>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.historyChange}>{formatCurrency(p.net_amount)} — {p.status === 'paid' ? 'Paid' : p.status === 'cancelled' ? 'Cancelled' : 'Pending'}</Text>
                      <Text style={styles.historyMeta}>{p.period_start} to {p.period_end}</Text>
                      {p.paid_at ? <Text style={styles.historyMeta}>Paid on {formatDate(p.paid_at)}{p.payment_method ? ` by ${p.payment_method}` : ''}</Text> : null}
                    </View>
                  </View>
                ))}
              </ScrollView>
            )}
            <TouchableOpacity
              style={[styles.saveBtn, { alignSelf: 'flex-end', marginTop: Spacing.md, minHeight: 48, justifyContent: 'center' }]}
              onPress={() => setPaymentsFor(null)}
              accessibilityRole="button"
            >
              <Text style={styles.saveBtnText}>Close</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      {/* ─── Payroll Calculation Modal ───────────────────── */}
      <Modal visible={payrollModal} transparent animationType="slide" onRequestClose={() => { if (dayEdit) setDayEdit(null); else setPayrollModal(false); }}>
        <KeyboardAvoidingView style={styles.modalOverlay} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          <ScrollView style={styles.modalContent} bounces={false} keyboardShouldPersistTaps="handled">
            <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: Spacing.md }}>
              <Text style={styles.modalTitle}>Pay Salary — {payrollUser?.user_name || payrollUser?.name}</Text>
              <TouchableOpacity onPress={() => setPayrollModal(false)}>
                <Ionicons name="close" size={24} color={Colors.text} />
              </TouchableOpacity>
            </View>

            {/* Period input */}
            <View style={styles.timeInputRow}>
              <View style={{ flex: 1, marginRight: Spacing.sm }}>
                <Text style={styles.label}>Period Start</Text>
                <TouchableOpacity
                  style={[styles.input, styles.datePickerBtn]}
                  onPress={() => openPeriodPicker('periodStart', periodStart)}
                >
                  <Ionicons name="calendar-outline" size={18} color={periodStart ? Colors.primary : Colors.textLight} />
                  <Text style={periodStart ? styles.inputValueText : styles.inputPlaceholderText}>
                    {periodStart || 'YYYY-MM-DD'}
                  </Text>
                </TouchableOpacity>
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.label}>Period End</Text>
                <TouchableOpacity
                  style={[styles.input, styles.datePickerBtn]}
                  onPress={() => openPeriodPicker('periodEnd', periodEnd)}
                >
                  <Ionicons name="calendar-outline" size={18} color={periodEnd ? Colors.primary : Colors.textLight} />
                  <Text style={periodEnd ? styles.inputValueText : styles.inputPlaceholderText}>
                    {periodEnd || 'YYYY-MM-DD'}
                  </Text>
                </TouchableOpacity>
              </View>
            </View>

            {overlappingPayment ? (
              <View style={styles.overlapWarning}>
                <Ionicons name="warning-outline" size={18} color={Colors.error} />
                <Text style={styles.overlapWarningText}>
                  This period overlaps a payment already made: {formatCurrency(overlappingPayment.net_amount)} for {overlappingPayment.period_start} to {overlappingPayment.period_end}. Adjust the dates to avoid double-paying.
                </Text>
              </View>
            ) : mostRecentPayment ? (
              <Text style={styles.lastPaidNote}>Last paid through: {mostRecentPayment.period_end}</Text>
            ) : null}

            <TouchableOpacity
              style={[styles.saveBtn, { marginTop: Spacing.md, alignSelf: 'stretch', alignItems: 'center' }]}
              onPress={() => handleCalculatePayroll()}
              disabled={payrollCalculating}
            >
              <Text style={styles.saveBtnText}>{payrollCalculating ? 'Calculating...' : 'Calculate'}</Text>
            </TouchableOpacity>

            {/* Calculation results */}
            {payrollCalc && (
              <View style={{ marginTop: Spacing.lg }}>
                <Text style={[styles.sectionTitle, { marginBottom: Spacing.sm }]}>Attendance Summary</Text>
                <View style={styles.summaryGrid}>
                  <View style={styles.summaryItem}>
                    <Text style={styles.summaryValue}>{payrollCalc.attendance_summary.days_worked}</Text>
                    <Text style={styles.summaryLabel}>Days Worked</Text>
                  </View>
                  <View style={styles.summaryItem}>
                    <Text style={styles.summaryValue}>{payrollCalc.attendance_summary.absent_days}</Text>
                    <Text style={styles.summaryLabel}>Absent</Text>
                  </View>
                  <View style={styles.summaryItem}>
                    <Text style={styles.summaryValue}>{payrollCalc.attendance_summary.late_days}</Text>
                    <Text style={styles.summaryLabel}>Late</Text>
                  </View>
                  <View style={styles.summaryItem}>
                    <Text style={styles.summaryValue}>{payrollCalc.attendance_summary.leave_days}</Text>
                    <Text style={styles.summaryLabel}>Leaves</Text>
                  </View>
                  <View style={styles.summaryItem}>
                    <Text style={styles.summaryValue}>{payrollCalc.attendance_summary.total_hours}h</Text>
                    <Text style={styles.summaryLabel}>Hours</Text>
                  </View>
                  <View style={styles.summaryItem}>
                    <Text style={styles.summaryValue}>{payrollCalc.period.days}</Text>
                    <Text style={styles.summaryLabel}>Period Days</Text>
                  </View>
                </View>

                {payrollCalc.partial_days && payrollCalc.partial_days.length > 0 && (
                  <View style={{ marginTop: Spacing.md }}>
                    <Text style={styles.sectionTitle}>Partial Days Found</Text>
                    <Text style={{ fontSize: FontSize.sm, color: Colors.textLight, marginBottom: Spacing.sm }}>
                      This employee has a split shift. On these dates they attended only some of their scheduled shifts — check the box for any that should count as a half day.
                    </Text>
                    {payrollCalc.partial_days.map((pd) => {
                      const isConfirmed = confirmedHalfDays.includes(pd.date);
                      return (
                        <TouchableOpacity
                          key={pd.date}
                          style={[styles.partialDayRow, payrollCalculating && { opacity: 0.5 }]}
                          onPress={() => toggleHalfDay(pd.date)}
                          disabled={payrollCalculating}
                        >
                          <Ionicons name={isConfirmed ? 'checkbox' : 'square-outline'} size={22} color={Colors.primary} />
                          <View style={{ flex: 1, marginLeft: Spacing.sm }}>
                            <Text style={styles.partialDayDate}>{pd.date}</Text>
                            <Text style={styles.partialDaySub}>Attended {pd.attended_segments} of {pd.total_segments} shifts that day</Text>
                          </View>
                        </TouchableOpacity>
                      );
                    })}
                  </View>
                )}

                {Array.isArray(payrollCalc.days) && payrollCalc.days.length > 0 && (() => {
                  const today = getShopTodayStr();
                  const rows = daysToShow(payrollCalc.days, showAllDays);
                  return (
                    <View style={{ marginTop: Spacing.md }}>
                      <Text style={styles.sectionTitle}>Days</Text>
                      <Text style={styles.daysHint}>Tap a day to change it. Pay is worked out again.</Text>
                      {daySavedNote === 'ok' && <Text style={styles.daySavedNote}>Saved. Pay worked out again.</Text>}
                      {daySavedNote === 'failed' && <Text style={styles.dayError}>Saved, but pay could not be worked out. Tap Calculate.</Text>}
                      <TouchableOpacity
                        style={styles.daysToggle}
                        onPress={() => setShowAllDays(!showAllDays)}
                        accessibilityRole="button"
                      >
                        <Text style={styles.daysToggleText}>{showAllDays ? 'Show changed and missing days only' : 'Show all days'}</Text>
                      </TouchableOpacity>
                      {rows.length === 0 && (
                        <Text style={styles.daysHint}>Every day has a normal Present record.</Text>
                      )}
                      {rows.map((day) => {
                        const ok = isEditable(day, today);
                        return (
                          <TouchableOpacity
                            key={day.date}
                            style={[styles.dayRow, !ok && { opacity: 0.45 }]}
                            onPress={() => openDayEdit(day)}
                            disabled={!ok || payrollCalculating}
                            accessibilityRole="button"
                            accessibilityLabel={`${formatDate(day.date, 'en-IN', { weekday: 'short', day: 'numeric', month: 'short' })}, ${dayLabel(day)}`}
                          >
                            <View style={{ flex: 1 }}>
                              <Text style={styles.partialDayDate}>{formatDate(day.date, 'en-IN', { weekday: 'short', day: 'numeric', month: 'short' })}</Text>
                              <Text style={styles.dayLabelText}>{ok ? dayLabel(day) : 'Today and later can not be changed'}</Text>
                            </View>
                            {ok && <Ionicons name="chevron-forward" size={22} color={Colors.textSecondary} />}
                          </TouchableOpacity>
                        );
                      })}
                    </View>
                  );
                })()}

                <Text style={[styles.sectionTitle, { marginTop: Spacing.md, marginBottom: Spacing.sm }]}>Salary Breakdown</Text>
                {payrollCalculating && (
                  <View style={{ flexDirection: 'row', alignItems: 'center', marginBottom: Spacing.sm }}>
                    <ActivityIndicator size="small" color={Colors.primary} />
                    <Text style={{ fontSize: FontSize.sm, color: Colors.textLight, marginLeft: Spacing.xs }}>
                      Updating…
                    </Text>
                  </View>
                )}
                <View style={styles.breakdownRow}>
                  <Text style={styles.breakdownLabel}>Base Pay</Text>
                  <Text style={styles.breakdownValue}>{formatCurrency(payrollCalc.calculation.base_pay)}</Text>
                </View>
                {payrollCalc.calculation.deductions > 0 && (
                  <View style={styles.breakdownRow}>
                    <Text style={[styles.breakdownLabel, { color: Colors.error }]}>Deductions (absence)</Text>
                    <Text style={[styles.breakdownValue, { color: Colors.error }]}>−{formatCurrency(payrollCalc.calculation.deductions)}</Text>
                  </View>
                )}
                {payrollCalc.calculation.pending_advances > 0 && (() => {
                  // Only what this pay can cover comes off; the rest waits for the next pay.
                  const adv = advanceTakenNow(payrollCalc.calculation, Number(bonusAmount) || 0);
                  return (
                    <>
                      <View style={styles.breakdownRow}>
                        <Text style={[styles.breakdownLabel, { color: Colors.warning }]}>Advance Deduction</Text>
                        <Text style={[styles.breakdownValue, { color: Colors.warning }]}>−{formatCurrency(adv.takenPaise / 100)}</Text>
                      </View>
                      {adv.leftPaise > 0 && (
                        <Text style={styles.kmHint}>
                          {`${formatCurrency(adv.leftPaise / 100)} of the advance is more than this pay. It stays and comes off the next pay.`}
                        </Text>
                      )}
                    </>
                  );
                })()}
                {/* Take from pay: its own line, never mixed into the advances.
                    Riders and staff with no open shopping money get 0, so no line. */}
                {Number(payrollCalc.calculation.open_shopping_money_total) > 0 && (
                  <TouchableOpacity
                    style={styles.takeRow}
                    onPress={() => setTakeShopping((v) => !v)}
                    disabled={payrollCalculating || saving}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked: takeShopping, disabled: payrollCalculating || saving }}
                    accessibilityLabel={takeFromPayLabel(payrollCalc.calculation.open_shopping_money_total)}
                  >
                    <Ionicons name={takeShopping ? 'checkbox' : 'square-outline'} size={24} color={Colors.primary} />
                    <Text style={styles.takeText}>{takeFromPayLabel(payrollCalc.calculation.open_shopping_money_total)}</Text>
                    {takeShopping ? (
                      <Text style={[styles.breakdownValue, { color: Colors.warning }]}>−{formatCurrency(payrollCalc.calculation.open_shopping_money_total)}</Text>
                    ) : null}
                  </TouchableOpacity>
                )}

                {/* Km balance (riders): the carried km figure, applied only when ticked. */}
                {(() => {
                  const pay = buildDisburseBody(payrollCalc.calculation, { take: takeShopping, bonus: Number(bonusAmount) || 0 }).net_amount;
                  const km = payrollKmView(payrollCalc.km, payrollCalc.user.name, Math.round(pay * 100), kmApply);
                  if (!km) return null;
                  const busy = payrollCalculating || saving;
                  return (
                    <View style={styles.kmBox}>
                      {!!km.settleFirst && (
                        <TouchableOpacity
                          style={styles.kmSettleBtn}
                          onPress={settleKmFirst}
                          accessibilityRole="button"
                          accessibilityLabel={km.settleFirst}
                        >
                          <Ionicons name="speedometer-outline" size={22} color={Colors.white} />
                          <Text style={styles.kmSettleText}>{km.settleFirst}</Text>
                          <Ionicons name="chevron-forward" size={20} color={Colors.white} />
                        </TouchableOpacity>
                      )}
                      <View style={styles.breakdownRow}>
                        <Text style={styles.breakdownLabel}>Km balance</Text>
                        <Text style={styles.breakdownValue}>{km.balanceText}</Text>
                      </View>
                      {km.carry !== 0 && (
                        <TouchableOpacity
                          style={[styles.takeRow, (!km.canApply || busy) && { opacity: 0.5 }]}
                          onPress={() => setKmApply((v) => !v)}
                          disabled={!km.canApply || busy}
                          accessibilityRole="checkbox"
                          accessibilityState={{ checked: km.applied, disabled: !km.canApply || busy }}
                          accessibilityLabel="Apply to this pay"
                        >
                          <Ionicons name={km.applied ? 'checkbox' : 'square-outline'} size={24} color={Colors.primary} />
                          <Text style={styles.takeText}>Apply to this pay</Text>
                          {km.applied ? (
                            <Text style={[styles.breakdownValue, { color: km.carry < 0 ? Colors.warning : Colors.success }]}>
                              {km.carry < 0 ? '−' : '+'}{formatCurrency(Math.abs(km.carry) / 100)}
                            </Text>
                          ) : null}
                        </TouchableOpacity>
                      )}
                      {km.tooBig && (
                        <Text style={styles.kmHint}>The km balance owed is more than this pay. Settle km first, or leave it for next time.</Text>
                      )}
                      {km.unsettled && km.carry !== 0 && !km.applied && (
                        <Text style={styles.kmHint}>Settle km first, then apply the new balance here.</Text>
                      )}
                    </View>
                  );
                })()}

                {/* Bonus */}
                <Text style={styles.label}>Bonus (optional)</Text>
                <TextInput
                  style={styles.input}
                  value={bonusAmount}
                  onChangeText={setBonusAmount}
                  keyboardType="numeric"
                  placeholder="0"
                  placeholderTextColor={Colors.textLight}
                />

                {/* Payment method */}
                <Text style={styles.label}>Payment Method</Text>
                <View style={styles.typeRow}>
                  {[{ label: 'Cash', value: 'cash' }, { label: 'UPI', value: 'upi' }, { label: 'Bank', value: 'bank_transfer' }].map(t => (
                    <TouchableOpacity key={t.value} style={[styles.typeChip, paymentMethod === t.value && styles.typeChipActive]} onPress={() => setPaymentMethod(t.value)}>
                      <Text style={[styles.typeChipText, paymentMethod === t.value && styles.typeChipTextActive]}>{t.label}</Text>
                    </TouchableOpacity>
                  ))}
                </View>

                {paymentMethod !== 'cash' && (
                  <>
                    <Text style={styles.label}>Reference / Transaction ID</Text>
                    <TextInput style={styles.input} value={paymentRef} onChangeText={setPaymentRef} placeholder="UPI Ref / Bank Ref" placeholderTextColor={Colors.textLight} />
                  </>
                )}

                {/* Net amount */}
                <View style={[styles.breakdownRow, { marginTop: Spacing.md, paddingTop: Spacing.md, borderTopWidth: 2, borderTopColor: Colors.primary }]}>
                  <Text style={[styles.breakdownLabel, { fontSize: FontSize.lg, fontWeight: '700' }]}>Net Payable</Text>
                  <Text style={[styles.breakdownValue, { fontSize: FontSize.lg, fontWeight: '700', color: Colors.success }]}>
                    {(() => {
                      const pay = buildDisburseBody(payrollCalc.calculation, { take: takeShopping, bonus: Number(bonusAmount) || 0 }).net_amount;
                      const km = payrollKmView(payrollCalc.km, payrollCalc.user.name, Math.round(pay * 100), kmApply);
                      return formatCurrency(km ? km.takeHomePaise / 100 : pay);
                    })()}
                  </Text>
                </View>

                <TouchableOpacity
                  style={[styles.saveBtn, { marginTop: Spacing.lg, alignSelf: 'stretch', alignItems: 'center', backgroundColor: Colors.success }]}
                  onPress={handleDisburse}
                  disabled={payrollCalculating || saving || payStale || !!overlappingPayment}
                >
                  <Text style={styles.saveBtnText}>
                    {saving ? 'Processing...' : payrollCalculating ? 'Updating...' : payStale ? 'Tap Calculate first' : overlappingPayment ? 'Adjust dates to disburse' : 'Disburse Salary'}
                  </Text>
                </TouchableOpacity>
              </View>
            )}
            <View style={{ height: 40 }} />
          </ScrollView>
        </KeyboardAvoidingView>

        {/* Day edit sheet: drawn inside the Payroll sheet so it is never hidden behind it */}
        {!!dayEdit && (
          <KeyboardAvoidingView
            style={styles.dayEditOverlay}
            behavior={Platform.OS === 'ios' ? 'padding' : undefined}
            onTouchStart={bumpActivity}
          >
            <View style={styles.modalContent}>
              {dayEdit && (() => {
                const { day, status, inText, outText } = dayEdit;
                const multi = (day.sessions || 0) >= 2;
                const wantsTimes = status === 'present' || status === 'half_day';
                const chips = [['present', 'Present'], ['half_day', 'Half day'], ['on_leave', 'Leave'], ['absent', 'Absent']];
                return (
                  <>
                    <Text style={styles.modalTitle}>Change {formatDate(day.date, 'en-IN', { weekday: 'short', day: 'numeric', month: 'short' })}</Text>
                    <View style={styles.dayChips}>
                      {chips.map(([key, label]) => (
                        <TouchableOpacity
                          key={key}
                          style={[styles.dayChip, status === key && styles.dayChipOn]}
                          onPress={() => { setDayTimesError(''); setDayEdit({ ...dayEdit, status: key }); }}
                          accessibilityRole="button"
                          accessibilityState={{ selected: status === key }}
                        >
                          <Text style={[styles.dayChipText, status === key && styles.dayChipTextOn]}>{label}</Text>
                        </TouchableOpacity>
                      ))}
                    </View>
                    {wantsTimes && multi && (
                      <Text style={styles.daysHint}>This day has more than one clock-in, so only the status can be changed.</Text>
                    )}
                    {wantsTimes && !multi && (
                      <View style={{ flexDirection: 'row', marginTop: Spacing.md }}>
                        <View style={{ flex: 1, marginRight: Spacing.sm }}>
                          <Text style={styles.dayFieldLabel}>Start</Text>
                          <TextInput
                            style={styles.dayInput}
                            value={inText}
                            onChangeText={(v) => { setDayTimesError(''); setDayEdit({ ...dayEdit, inText: v }); }}
                            placeholder="09:00"
                            keyboardType="numbers-and-punctuation"
                            maxLength={5}
                            accessibilityLabel="Start time"
                          />
                        </View>
                        <View style={{ flex: 1 }}>
                          <Text style={styles.dayFieldLabel}>End</Text>
                          <TextInput
                            style={styles.dayInput}
                            value={outText}
                            onChangeText={(v) => { setDayTimesError(''); setDayEdit({ ...dayEdit, outText: v }); }}
                            placeholder="18:00"
                            keyboardType="numbers-and-punctuation"
                            maxLength={5}
                            accessibilityLabel="End time"
                          />
                        </View>
                      </View>
                    )}
                    {!!dayTimesError && <Text style={styles.dayError}>{dayTimesError}</Text>}
                    <TouchableOpacity
                      style={[styles.saveBtn, { marginTop: Spacing.lg, alignSelf: 'stretch', alignItems: 'center', minHeight: 52, justifyContent: 'center' }, daySaving && { opacity: 0.6 }]}
                      onPress={dayGuard(saveDay)}
                      disabled={daySaving}
                      accessibilityRole="button"
                    >
                      {daySaving ? <ActivityIndicator color={Colors.white} /> : <Text style={styles.saveBtnText}>Save</Text>}
                    </TouchableOpacity>
                    <TouchableOpacity style={styles.dayCancel} onPress={() => setDayEdit(null)} disabled={daySaving} accessibilityRole="button">
                      <Text style={styles.daysToggleText}>Cancel</Text>
                    </TouchableOpacity>
                  </>
                );
              })()}
            </View>
          </KeyboardAvoidingView>
        )}

        <DateTimePickerModal
          visible={!!periodPickerTarget}
          mode="date"
          value={periodPickerValue}
          onConfirm={handlePeriodPickerConfirm}
          onCancel={() => setPeriodPickerTarget(null)}
        />
      </Modal>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background },
  content: { padding: Spacing.md },
  center: { flex: 1, justifyContent: 'center', alignItems: 'center' },
  tabRow: {
    flexDirection: 'row', marginBottom: Spacing.md, gap: Spacing.xs,
    backgroundColor: Colors.surface, borderRadius: BorderRadius.md,
    padding: 4, borderWidth: 1, borderColor: Colors.border,
  },
  tabBtn: {
    flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
    gap: 6, paddingVertical: Spacing.sm, borderRadius: BorderRadius.md,
  },
  tabBtnActive: { backgroundColor: Colors.primary },
  tabBtnText: { fontSize: FontSize.sm, color: Colors.textSecondary, fontWeight: '500' },
  tabBtnTextActive: { color: '#fff', fontWeight: '700' },
  section: { marginBottom: Spacing.lg },
  sectionTitle: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text, marginBottom: Spacing.sm },
  empty: { alignItems: 'center', paddingVertical: Spacing.xl },
  emptyText: { fontSize: FontSize.md, color: Colors.textSecondary, marginTop: Spacing.md },
  card: {
    backgroundColor: Colors.surface, borderRadius: BorderRadius.md,
    marginBottom: Spacing.sm, borderWidth: 1, borderColor: Colors.border, overflow: 'hidden',
  },
  unsetCard: {
    backgroundColor: Colors.surface, borderRadius: BorderRadius.md,
    padding: Spacing.md, marginBottom: Spacing.sm,
    flexDirection: 'row', alignItems: 'center',
    borderWidth: 1, borderColor: Colors.warningLight, borderStyle: 'dashed',
  },
  cardHeader: {
    flexDirection: 'row', alignItems: 'center', padding: Spacing.md,
  },
  cardName: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  metaRow: { flexDirection: 'row', alignItems: 'center', marginTop: 4 },
  metaText: { fontSize: FontSize.sm, color: Colors.textSecondary, marginLeft: Spacing.sm },
  badge: {
    paddingHorizontal: 6, paddingVertical: 2, borderRadius: 4,
  },
  badgeText: { fontSize: FontSize.xs, color: '#fff', fontWeight: '600' },
  salaryAmount: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.secondary },
  salaryType: { fontSize: FontSize.xs, color: Colors.textLight },
  limitLine: { fontSize: FontSize.sm, color: Colors.textSecondary, paddingHorizontal: Spacing.md, paddingBottom: Spacing.sm },
  cardFooter: {
    flexDirection: 'row', borderTopWidth: 1, borderTopColor: Colors.border,
    padding: Spacing.sm, paddingHorizontal: Spacing.md,
  },
  linkBtn: { flexDirection: 'row', alignItems: 'center', marginRight: Spacing.lg },
  paymentsRow: {
    flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, minHeight: 48,
    borderTopWidth: 1, borderTopColor: Colors.border, paddingHorizontal: Spacing.md,
  },
  paymentsRowText: { flex: 1, fontSize: FontSize.md, color: Colors.primary, fontWeight: '600' },
  viewOnlyNote: {
    flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, marginBottom: Spacing.md,
    padding: Spacing.md, borderRadius: BorderRadius.md, backgroundColor: Colors.surface,
    borderWidth: 1, borderColor: Colors.border,
  },
  viewOnlyText: { flex: 1, fontSize: FontSize.md, color: Colors.textSecondary },
  linkBtnText: { fontSize: FontSize.sm, color: Colors.primary, marginLeft: 4 },
  setBtn: { alignItems: 'center' },
  setBtnText: { fontSize: FontSize.xs, color: Colors.primary, marginTop: 2 },
  advanceBadge: {
    flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start',
    backgroundColor: Colors.warningLight, borderRadius: BorderRadius.sm,
    paddingHorizontal: 6, paddingVertical: 2, marginTop: 4, gap: 3,
  },
  advanceBadgeText: { fontSize: FontSize.xs, color: Colors.warning, fontWeight: '600' },
  // Modal
  modalOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'flex-end' },
  dayEditOverlay: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'flex-end', zIndex: 10, elevation: 10 },
  modalContent: {
    backgroundColor: Colors.surface, borderTopLeftRadius: BorderRadius.lg, borderTopRightRadius: BorderRadius.lg,
    padding: Spacing.lg, maxHeight: '80%',
  },
  modalTitle: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text, marginBottom: Spacing.md },
  label: { fontSize: FontSize.sm, fontWeight: '600', color: Colors.textSecondary, marginBottom: Spacing.xs, marginTop: Spacing.sm },
  input: {
    borderWidth: 1, borderColor: Colors.border, borderRadius: BorderRadius.md,
    padding: Spacing.sm, fontSize: FontSize.md, color: Colors.text,
    backgroundColor: Colors.background,
  },
  inputValueText: { fontSize: FontSize.md, color: Colors.text },
  inputPlaceholderText: { fontSize: FontSize.md, color: Colors.textLight },
  // Row layout (icon + text) for the tap-to-pick period-date fields — layered on top
  // of styles.input's unchanged box, matching ShiftManagementScreen.js's identical
  // timePickerBtn pattern for its time fields.
  datePickerBtn: { flexDirection: 'row', alignItems: 'center', gap: Spacing.xs },
  typeRow: { flexDirection: 'row', flexWrap: 'wrap' },
  paySection: { marginTop: Spacing.md, paddingTop: Spacing.sm, borderTopWidth: 1, borderTopColor: Colors.border },
  paySectionTitle: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text },
  payNote: { fontSize: FontSize.sm, color: Colors.textSecondary, marginTop: Spacing.xs },
  fieldError: { fontSize: FontSize.sm, color: Colors.error, marginTop: Spacing.xs },
  inputError: { borderColor: Colors.error },
  inputLocked: { backgroundColor: Colors.border, color: Colors.textSecondary },
  clearText: { fontSize: FontSize.sm, color: Colors.primary, marginTop: Spacing.xs, paddingVertical: Spacing.xs },
  goLiveBox: { marginTop: Spacing.md, padding: Spacing.md, borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border },
  goLiveRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  goLiveText: { flex: 1, fontSize: FontSize.md, fontWeight: '600', color: Colors.text, marginRight: Spacing.sm },
  payLine: { fontSize: FontSize.sm, color: Colors.success, fontWeight: '600', marginTop: Spacing.xs },
  typeChip: {
    paddingHorizontal: Spacing.md, paddingVertical: Spacing.sm,
    borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border,
    marginRight: Spacing.sm,
  },
  typeChipActive: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  typeChipText: { fontSize: FontSize.sm, color: Colors.text },
  typeChipTextActive: { color: '#fff', fontWeight: '600' },
  modalActions: { flexDirection: 'row', justifyContent: 'flex-end', marginTop: Spacing.lg },
  cancelBtn: { paddingHorizontal: Spacing.lg, paddingVertical: Spacing.sm, borderRadius: BorderRadius.md, marginRight: Spacing.sm },
  cancelBtnText: { color: Colors.textSecondary, fontSize: FontSize.md },
  saveBtn: {
    backgroundColor: Colors.primary, paddingHorizontal: Spacing.lg, paddingVertical: Spacing.sm,
    borderRadius: BorderRadius.md,
  },
  saveBtnText: { color: '#fff', fontSize: FontSize.md, fontWeight: '600' },
  // History
  historyRow: {
    paddingVertical: Spacing.sm, borderBottomWidth: 1, borderBottomColor: Colors.border,
  },
  historyChange: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  historyReason: { fontSize: FontSize.sm, color: Colors.textSecondary, marginTop: 2 },
  historyMeta: { fontSize: FontSize.xs, color: Colors.textLight, marginTop: 4 },
  // Payroll
  payBtn: { alignItems: 'center', gap: 2, paddingHorizontal: Spacing.sm },
  timeInputRow: { flexDirection: 'row', marginTop: Spacing.xs },
  summaryGrid: {
    flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.sm,
  },
  summaryItem: {
    width: '30%', backgroundColor: Colors.surface, borderRadius: BorderRadius.md,
    padding: Spacing.sm, alignItems: 'center', borderWidth: 1, borderColor: Colors.border,
  },
  summaryValue: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text },
  summaryLabel: { fontSize: FontSize.xs, color: Colors.textLight, marginTop: 2, textAlign: 'center' },
  breakdownRow: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    paddingVertical: Spacing.xs,
  },
  breakdownLabel: { fontSize: FontSize.md, color: Colors.text },
  breakdownValue: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  takeRow: {
    flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, minHeight: 48,
    paddingVertical: Spacing.xs, borderTopWidth: 1, borderBottomWidth: 1, borderColor: Colors.border,
    marginTop: Spacing.xs,
  },
  takeText: { flex: 1, fontSize: FontSize.md, color: Colors.text },
  kmBox: { marginTop: Spacing.sm, gap: Spacing.xs },
  kmSettleBtn: {
    flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, minHeight: 52, paddingHorizontal: Spacing.md,
    borderRadius: BorderRadius.md, backgroundColor: Colors.primary,
  },
  kmSettleText: { flex: 1, fontSize: FontSize.md, fontWeight: '700', color: Colors.white },
  kmHint: { fontSize: FontSize.md, color: Colors.textSecondary },
  daysHint: { fontSize: FontSize.sm, color: Colors.textSecondary, marginBottom: Spacing.sm },
  daySavedNote: { fontSize: FontSize.md, fontWeight: '700', color: Colors.success, marginBottom: Spacing.sm },
  daysToggle: { minHeight: 44, justifyContent: 'center', marginBottom: Spacing.xs },
  daysToggleText: { fontSize: FontSize.md, fontWeight: '600', color: Colors.primary },
  dayRow: {
    flexDirection: 'row', alignItems: 'center', minHeight: 56,
    paddingVertical: Spacing.sm, paddingHorizontal: Spacing.xs,
    borderBottomWidth: 1, borderBottomColor: Colors.border,
  },
  dayLabelText: { fontSize: FontSize.md, color: Colors.textSecondary, marginTop: 2 },
  dayChips: { flexDirection: 'row', flexWrap: 'wrap', marginHorizontal: -Spacing.xs },
  dayChip: {
    minHeight: 48, minWidth: 100, paddingHorizontal: Spacing.md, margin: Spacing.xs,
    borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border,
    alignItems: 'center', justifyContent: 'center', backgroundColor: Colors.white,
  },
  dayChipOn: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  dayChipText: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  dayChipTextOn: { color: Colors.white },
  dayFieldLabel: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text, marginBottom: Spacing.xs },
  dayInput: {
    minHeight: 48, borderWidth: 1, borderColor: Colors.border, borderRadius: BorderRadius.md,
    paddingHorizontal: Spacing.md, fontSize: FontSize.lg, color: Colors.text, backgroundColor: Colors.white,
  },
  dayError: { fontSize: FontSize.md, color: Colors.error, marginTop: Spacing.sm },
  dayCancel: { minHeight: 48, alignItems: 'center', justifyContent: 'center', marginTop: Spacing.xs },
  partialDayRow: {
    flexDirection: 'row', alignItems: 'center',
    paddingVertical: Spacing.sm, paddingHorizontal: Spacing.xs,
    borderBottomWidth: 1, borderBottomColor: Colors.border,
  },
  partialDayDate: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text },
  partialDaySub: { fontSize: FontSize.xs, color: Colors.textLight, marginTop: 2 },
  // Blocking warning shown when the selected period overlaps a payment already made —
  // same visual weight as AttendanceRoster.js's autoClosedBanner (light tint,
  // left accent border), but in error red rather than warning amber since this one
  // actually blocks the primary action rather than just flagging something to review.
  overlapWarning: {
    flexDirection: 'row', alignItems: 'flex-start', gap: Spacing.sm,
    backgroundColor: Colors.errorLight, borderRadius: BorderRadius.md,
    borderLeftWidth: 3, borderLeftColor: Colors.error,
    padding: Spacing.md, marginTop: Spacing.md,
  },
  overlapWarningText: { flex: 1, fontSize: FontSize.sm, color: Colors.text },
  // Quiet, non-alarming reference note — only shown when overlapWarning isn't,
  // so it never competes visually with the blocking warning above.
  lastPaidNote: { fontSize: FontSize.xs, color: Colors.textLight, marginTop: Spacing.sm },
});
