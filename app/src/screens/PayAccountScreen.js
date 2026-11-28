/**
 * PayAccountScreen — the owner's pay account (PR 4, Task 8).
 *
 *   No userId param: the list of people (on the account first, soonest
 *   payday first; then "Not on pay account yet").
 *   With userId: one person's pay month. Opens on the earliest month that is
 *   not closed yet, because Pay and Lock only work there (the server refuses
 *   a later month with "Pay {D Mon}'s month first, then lock it.").
 *
 * Common path: Pay account tab -> person -> Pay ₹X -> Pay and lock the month
 * = 4 taps. Server messages are shown as they come. Money is compared in paise
 * (utils/payAccount.js).
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  View, Text, StyleSheet, ScrollView, TouchableOpacity, RefreshControl, Modal, TextInput,
  ActivityIndicator, KeyboardAvoidingView, Platform,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect } from '@react-navigation/native';
import { useAuth } from '../context/AuthContext';
import api from '../services/api';
import { Colors, FontSize, Spacing, BorderRadius, Shadows } from '../constants/theme';
import { showAlert, showConfirm } from '../utils/alert';
import useSubmitGuard from '../hooks/useSubmitGuard';
import { bumpActivity } from '../hooks/useIdleLock';
import OpenRegisterSheet from '../components/OpenRegisterSheet';
import { takeFromPayLabel } from '../utils/staffMoney';
import { extractShopDateKey } from '../utils/datetime';
import { payrollKmView } from '../utils/riderKm';
import {
  shortDay, cycleLabel, dueLine, nextMark, breakdownRows, sortPeople, daysToShow, dayRowLabel, dayName, markName,
  payAmountDefault, checkPayAmount, canPayAndLock, buildPayBody, buildLineBody, lineText, leaveChoices,
  pickShop, isRegisterClosed, payOrderNote, serverWords, shoppingFits, shoppingTooBigLine, kmBalanceHint,
  loanCutLine, checkCutAmount, buildLoanBody, buildFromAdvanceBody, buildCutBody, firstMonthChoices, closeLoanConfirm, giveLoanConfirm,
  personHasLeft, todayIso, loanStillOwed, canMakeLoan, makeLoanConfirm, closeLoanConfirmFull,
} from '../utils/payAccount';

const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const toPaise = (n) => Math.round((Number(n) || 0) * 100);
const TONE_COLOR = { due: Colors.primaryDark, zero: Colors.secondaryDark, over: Colors.info };
const METHODS = [
  { value: 'cash', label: 'Cash', icon: 'cash-outline' },
  { value: 'upi', label: 'UPI', icon: 'phone-portrait-outline' },
  { value: 'bank', label: 'Bank', icon: 'business-outline' },
];
const LINE_TITLES = { bonus: 'Add bonus', fine: 'Add fine', correction: 'Add correction' };

export default function PayAccountScreen({ route, navigation }) {
  const userId = route.params && route.params.userId;
  if (userId) return <PersonPay userId={userId} name={(route.params && route.params.name) || ''} />;
  return <PeopleList navigation={navigation} />;
}

// ─── List of people ──────────────────────────────────────────
function PeopleList({ navigation }) {
  const [people, setPeople] = useState(null);
  const [error, setError] = useState('');
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    try {
      setError('');
      const res = await api.getPayPeople();
      setPeople(sortPeople(res.data));
    } catch (e) {
      setError(serverWords(e, 'Could not load the pay account.'));
    } finally {
      setRefreshing(false);
    }
  }, []);
  useFocusEffect(useCallback(() => { load(); }, [load]));

  if (!people && !error) return <View style={styles.center}><ActivityIndicator size="large" color={Colors.primary} /></View>;

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); load(); }} colors={[Colors.primary]} />}
    >
      {!!error && <ErrorBox text={error} onRetry={load} />}
      {people && (
        <>
          <Text style={styles.sectionTitle}>On pay account</Text>
          {people.onAccount.length === 0 && (
            <Text style={styles.hint}>Nobody yet. Open a monthly salary card, set “Use the pay account from”, and save.</Text>
          )}
          {people.onAccount.map((p) => {
            const line = p.error ? { text: 'Could not work out pay. Tap to open.', tone: 'due' } : dueLine(p.due);
            return (
              <TouchableOpacity
                key={p.user_id}
                style={styles.personRow}
                onPress={() => navigation.push('PayAccount', { userId: p.user_id, name: p.name })}
                accessibilityRole="button"
                accessibilityLabel={`${p.name}${p.left ? ', left' : ''}, ${line.text}`}
              >
                <View style={{ flex: 1 }}>
                  <View style={styles.nameRow}>
                    <Text style={styles.personName}>{p.name}</Text>
                    {!!p.left && <Text style={styles.leftTag}>Left</Text>}
                  </View>
                  <Text style={styles.personMeta}>{cycleLabel(p.cycle)}{p.payday ? ` · payday ${shortDay(p.payday)}` : ''}</Text>
                </View>
                <Text style={[styles.personDue, { color: TONE_COLOR[line.tone] }]}>{line.text}</Text>
                <Ionicons name="chevron-forward" size={22} color={Colors.textSecondary} />
              </TouchableOpacity>
            );
          })}
          {people.notOn.length > 0 && (
            <>
              <Text style={[styles.sectionTitle, { marginTop: Spacing.lg }]}>Not on pay account yet</Text>
              <Text style={styles.hint}>Set it on their salary card.</Text>
              {people.notOn.map((p) => (
                <View key={p.user_id} style={[styles.personRow, styles.personRowOff]}>
                  <Text style={[styles.personName, { flex: 1 }]}>{p.name}</Text>
                  <Text style={styles.personMeta}>{p.salary_type === 'monthly' ? 'Monthly' : 'Not monthly'}</Text>
                </View>
              ))}
            </>
          )}
        </>
      )}
    </ScrollView>
  );
}

// ─── One person's pay month ──────────────────────────────────
function PersonPay({ userId, name }) {
  const { activeLocation, locations } = useAuth();
  const [view, setView] = useState(null);
  const [error, setError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [notice, setNotice] = useState('');
  const [showAll, setShowAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const [markBusy, setMarkBusy] = useState(null);
  const currentStart = useRef(null); // the cycle holding today: › stops there
  const shownStart = useRef(null);

  // Pay sheet
  const [paySheet, setPaySheet] = useState(false);
  const [amountText, setAmountText] = useState('');
  const [amountError, setAmountError] = useState('');
  const [method, setMethod] = useState('cash');
  const [shopId, setShopId] = useState(null);
  const [take, setTake] = useState(false);
  const [applyKm, setApplyKm] = useState(false);
  const [regSheet, setRegSheet] = useState(false);
  const pendingPay = useRef(null);
  const pendingLoan = useRef(null); // { kind: 'give' | 'close', body }
  const [loanRegSheet, setLoanRegSheet] = useState(false);
  // Lock sheet
  const [lockSheet, setLockSheet] = useState(false);
  // Add line sheet
  const [lineKind, setLineKind] = useState(null);
  const [lineAmount, setLineAmount] = useState('');
  const [lineReason, setLineReason] = useState('');
  const [lineMinus, setLineMinus] = useState(false);
  const [lineError, setLineError] = useState('');

  // Loans: give, change a cut, close, make an advance a loan
  const [loanSheet, setLoanSheet] = useState(false);
  const [loanAmount, setLoanAmount] = useState('');
  const [loanInst, setLoanInst] = useState('');
  const [loanMethod, setLoanMethod] = useState('upi');
  const [loanFirst, setLoanFirst] = useState(null);
  const [loanShop, setLoanShop] = useState(null);
  const [loanError, setLoanError] = useState('');
  const loanRef = useRef('');
  const [cutFor, setCutFor] = useState(null); // the loan_cuts entry being changed
  const [cutText, setCutText] = useState('');
  const [cutError, setCutError] = useState('');
  const [closeFor, setCloseFor] = useState(null); // { loan, mode: null | 'collected' | 'written_off' }
  const [closeMethod, setCloseMethod] = useState('cash');
  const [closeShop, setCloseShop] = useState(null);
  const [closeReason, setCloseReason] = useState('');
  const [closeError, setCloseError] = useState('');
  const [advFor, setAdvFor] = useState(null); // the given row being made a loan
  const [advInst, setAdvInst] = useState('');
  const [advFirst, setAdvFirst] = useState(null);
  const [advError, setAdvError] = useState('');

  const guardLoan = useSubmitGuard();
  const guardPay = useSubmitGuard();
  const guardLock = useSubmitGuard();
  const guardLine = useSubmitGuard();
  const guardMark = useSubmitGuard();

  const load = useCallback(async (start, { jumpToOpen = false } = {}) => {
    try {
      setError('');
      let d = (await api.getPayCycle(userId, start)).data;
      if (!start) currentStart.current = d.cycle.start;
      if (jumpToOpen && d.earliest_open_start && d.earliest_open_start < d.cycle.start) {
        d = (await api.getPayCycle(userId, d.earliest_open_start)).data;
      }
      shownStart.current = d.cycle.start;
      setView(d);
    } catch (e) {
      setError(serverWords(e, 'Could not load pay.'));
    } finally {
      setRefreshing(false);
    }
  }, [userId]);
  const reload = useCallback(() => load(shownStart.current || undefined), [load]);

  useEffect(() => { load(undefined, { jumpToOpen: true }); }, [load]);
  useEffect(() => {
    if (!notice) return undefined;
    const t = setTimeout(() => setNotice(''), 5000);
    return () => clearTimeout(t);
  }, [notice]);

  if (!view) {
    return (
      <View style={styles.center}>
        {error ? <ErrorBox text={error} onRetry={() => load(undefined, { jumpToOpen: true })} /> : <ActivityIndicator size="large" color={Colors.primary} />}
      </View>
    );
  }

  const r = view.result || {};
  const cycleStart = view.cycle.start;
  const locked = !!view.locked;
  const isEarliest = !locked && view.earliest_open_start === cycleStart;
  const kmHint = isEarliest ? kmBalanceHint(view.km, r.due) : '';
  const orderNote = payOrderNote(view);
  const due = dueLine(r.due);
  const dueP = toPaise(r.due);
  const canPay = isEarliest && dueP > 0 && cycleStart <= (currentStart.current || cycleStart);
  const canLock = isEarliest && !!view.can_lock;
  const kmPaise = view.km ? Number(view.km.carried_paise) || 0 : 0;
  const shopping = Number(view.shopping_total) || 0;
  // Shopping money is offered only when it fits in this pay (due + km applied).
  const kmFirst = payrollKmView(view.km, name, toPaise(r.due), applyKm);
  const takeFits = shoppingFits(shopping, r.due, kmFirst && kmFirst.applied ? kmPaise : 0);
  const takeOn = take && takeFits;
  const payParams = { due: r.due, shoppingTotal: shopping, take: takeOn, kmPaise, applyKm };
  const km = payrollKmView(view.km, name, toPaise(r.due) - (takeOn ? toPaise(shopping) : 0), applyKm);
  const shopList = (locations || []).filter((l) => l && l.id != null);
  const days = daysToShow(r.days, showAll);
  const lines = view.lines || [];

  // ── Moving between months ──
  const goTo = (start) => { if (start) { setShowAll(false); load(start); } };
  const canNext = !!view.next_start && !!currentStart.current && cycleStart < currentStart.current;

  // ── Pay ──
  const resetAmount = (opts) => setAmountText((payAmountDefault({ ...payParams, ...opts }) / 100).toFixed(2).replace(/\.00$/, ''));
  const openPay = () => {
    setTake(false);
    setApplyKm(false);
    setAmountError('');
    setShopId(pickShop(shopList, view.primary_location_id, activeLocation && activeLocation.id));
    resetAmount({ take: false, applyKm: false });
    setPaySheet(true);
  };
  const toggleTake = () => { const v = !take; setTake(v); resetAmount({ take: v }); };
  const toggleKm = () => {
    const v = !applyKm;
    // Unticking km can make the shopping money no longer fit: untick it too.
    const stillFits = shoppingFits(shopping, r.due, v ? kmPaise : 0);
    setApplyKm(v);
    if (!stillFits) setTake(false);
    resetAmount({ applyKm: v, take: take && stillFits });
  };

  const sendPay = async (body, andLock) => {
    setBusy(true);
    try {
      await api.payNow(userId, body);
      setPaySheet(false);
      let msg = `Paid ${inr(body.amount)} to ${name}.`;
      if (andLock) {
        if (leaveChoices(r).length > 0) {
          // Unused leave needs a choice before the month closes.
          setNotice(msg);
          await reload();
          setLockSheet(true);
          return;
        }
        try {
          await api.lockPayCycle(userId, { cycle_start: body.cycle_start, leave_choice: 'lapse' });
          msg = `Paid ${inr(body.amount)} to ${name}. ${cycleLabel(view.cycle)} is closed.`;
        } catch (e) {
          showAlert('Paid, but the month is still open', serverWords(e, 'Tap Lock month to close it.'));
        }
      }
      setNotice(msg);
      await reload();
    } catch (e) {
      const text = serverWords(e, 'Could not pay. Try again.');
      if (body.method === 'cash' && isRegisterClosed(text)) {
        // Open the register right here, then carry on with the same pay.
        pendingPay.current = { body, andLock };
        setPaySheet(false);
        setRegSheet(true);
        return;
      }
      showAlert('Not paid', text);
      if (e && e.status === 409) { setPaySheet(false); await reload(); }
    } finally {
      setBusy(false);
    }
  };
  const submitPay = (andLock) => guardPay(async () => {
    const chk = checkPayAmount(amountText, payParams);
    if (chk.error) { setAmountError(chk.error); return; }
    if (!shopId) { setAmountError('Pick a shop for this payment.'); return; }
    setAmountError('');
    await sendPay(buildPayBody({
      cycleStart, paise: chk.paise, method, due: r.due, locationId: shopId, take: takeOn, shoppingTotal: shopping, applyKm: applyKm && !!km && km.canApply, kmPaise,
    }), andLock);
  });
  const typedPaise = checkPayAmount(amountText, payParams).paise;
  const offerLock = typedPaise != null && canPayAndLock(typedPaise, payParams, canLock);

  // ── Lock ──
  const doLock = (choice) => guardLock(async () => {
    setBusy(true);
    try {
      await api.lockPayCycle(userId, { cycle_start: cycleStart, leave_choice: choice });
      setLockSheet(false);
      setNotice(`${cycleLabel(view.cycle)} is closed.`);
      await reload();
    } catch (e) {
      showAlert('Month not closed', serverWords(e, 'Could not close the month. Try again.'));
      if (e && e.status === 409) { setLockSheet(false); await reload(); }
    } finally {
      setBusy(false);
    }
  });
  const choices = leaveChoices(r);

  // ── Days ──
  const tapDay = (day) => {
    const next = nextMark(day.marked || day.kind);
    const run = guardMark(async () => {
      setMarkBusy(day.date);
      try {
        await api.setPayMark(userId, day.date, next);
        await reload();
      } catch (e) {
        showAlert('Day not changed', serverWords(e, 'Could not change the day. Try again.'));
        if (e && e.status === 409) await reload();
      } finally {
        setMarkBusy(null);
      }
    });
    if (next === 'absent') {
      showConfirm('Mark absent?', `${dayName(day.date)} will be marked absent.`, run, { confirmLabel: 'Mark absent' });
    } else {
      run();
    }
  };

  // ── Bonus, fine, correction ──
  const openLine = (kind) => { setLineKind(kind); setLineAmount(''); setLineReason(''); setLineMinus(false); setLineError(''); };
  const saveLine = guardLine(async () => {
    const built = buildLineBody({ kind: lineKind, amountText: lineAmount, reason: lineReason, minus: lineMinus, cycleStart });
    if (built.error) { setLineError(built.error); return; }
    setBusy(true);
    try {
      await api.addPayLine(userId, built.body);
      setLineKind(null);
      await reload();
    } catch (e) {
      if (e && e.status === 409) {
        // Locked meanwhile: say so and show the month as it is now.
        setLineKind(null);
        showAlert('Not saved', serverWords(e, 'Could not save. Try again.'));
        await reload();
      } else {
        setLineError(serverWords(e, 'Could not save. Try again.'));
      }
    } finally {
      setBusy(false);
    }
  });
  const removeLine = (line) => {
    showConfirm('Remove this line?', `${lineText(line)} — ${line.reason}`, guardLine(async () => {
      try {
        await api.removePayLine(line.id);
        await reload();
      } catch (e) {
        showAlert('Not removed', serverWords(e, 'Could not remove it. Try again.'));
        await reload();
      }
    }), { confirmLabel: 'Remove', destructive: true });
  };

  // ── Loans ──
  const loans = view.loans || [];
  const loanCuts = r.loan_cuts || [];
  const canEditLoans = isEarliest;
  const canGiveLoan = canEditLoans && !personHasLeft(view, todayIso());
  const firstChoices = firstMonthChoices(view);
  const defaultShop = () => pickShop(shopList, view.primary_location_id, activeLocation && activeLocation.id);
  const afterLoanWrite = async (msg) => { setNotice(msg); await reload(); };

  const openLoan = () => {
    setLoanAmount(''); setLoanInst(''); setLoanMethod('upi'); setLoanError('');
    setLoanFirst(cycleStart); setLoanShop(defaultShop());
    loanRef.current = Date.now().toString(36) + Math.random().toString(36).slice(2);
    setLoanSheet(true);
  };
  const sendLoan = async (body) => {
    setBusy(true);
    try {
      await api.giveLoan(userId, body);
      setLoanSheet(false);
      await afterLoanWrite(`Loan of ${inr(body.amount)} given to ${name}.`);
    } catch (e) {
      const text = serverWords(e, 'Could not give the loan. Try again.');
      if (body.method === 'cash' && isRegisterClosed(text)) {
        pendingLoan.current = { kind: 'give', body };
        setLoanSheet(false);
        setLoanRegSheet(true);
        return;
      }
      setLoanError(text);
      if (e && e.status === 409) { setLoanSheet(false); showAlert('Loan not given', text); await reload(); }
    } finally {
      setBusy(false);
    }
  };
  const saveLoan = guardLoan(async () => {
    const built = buildLoanBody({ amountText: loanAmount, instalmentText: loanInst, method: loanMethod, locationId: loanShop, firstStart: loanFirst, clientRef: loanRef.current });
    if (built.error) { setLoanError(built.error); return; }
    setLoanError('');
    showConfirm(
      'Give this loan?',
      giveLoanConfirm(built.body.amount, name, built.body.instalment, built.body.first_cycle_start),
      guardLoan(() => sendLoan(built.body)),
      { confirmLabel: 'Give loan' },
    );
  });

  const openCut = (cut) => { setCutFor(cut); setCutText(String(Number(cut.amount) || 0)); setCutError(''); };
  const saveCut = guardLoan(async () => {
    const chk = checkCutAmount(cutText, cutFor, r.due);
    if (!chk.ok) { setCutError(chk.message); return; }
    setBusy(true);
    try {
      await api.setLoanCut(cutFor.loan_id, buildCutBody({ cycleStart, paise: chk.paise, due: r.due }));
      setCutFor(null);
      await afterLoanWrite('Cut saved.');
    } catch (e) {
      setCutError(serverWords(e, 'Could not save the cut. Try again.'));
      if (e && e.status === 409) { setCutFor(null); showAlert('Cut not saved', serverWords(e, 'Could not save the cut. Try again.')); await reload(); }
    } finally {
      setBusy(false);
    }
  });

  const openClose = (loan, mode) => {
    setCloseFor({ loan, mode }); setCloseMethod('cash'); setCloseReason(''); setCloseError('');
    setCloseShop(defaultShop());
  };
  const sendClose = async (loan, mode, body) => {
    setBusy(true);
    try {
      await api.closeLoan(loan.id, body);
      setCloseFor(null);
      await afterLoanWrite(mode === 'collected' ? `${inr(loan.left)} back from ${name}. Loan closed.` : 'Loan written off.');
    } catch (e) {
      const text = serverWords(e, 'Could not close the loan. Try again.');
      if (body.method === 'cash' && isRegisterClosed(text)) {
        pendingLoan.current = { kind: 'close', loan, mode, body };
        setCloseFor(null);
        setLoanRegSheet(true);
        return;
      }
      setCloseError(text);
      if (e && e.status === 409) { setCloseFor(null); showAlert('Loan not closed', text); await reload(); }
    } finally {
      setBusy(false);
    }
  };
  const saveClose = guardLoan(async () => {
    const { loan, mode } = closeFor;
    const body = { how: mode, expected_left: Number(loan.left).toFixed(2) };
    if (mode === 'collected') {
      if (!closeShop) { setCloseError('Pick a shop for this payment.'); return; }
      body.method = closeMethod; body.location_id = closeShop;
    } else {
      const why = closeReason.trim();
      if (!why) { setCloseError('Type why this loan is written off.'); return; }
      body.reason = why;
    }
    setCloseError('');
    const run = guardLoan(() => sendClose(loan, mode, body));
    if (mode === 'collected') showConfirm('Loan paid back?', closeLoanConfirmFull(loan.left, name, closeMethod, (loanCuts.find((c) => Number(c.loan_id) === Number(loan.id)) || {}).amount), run, { confirmLabel: 'Yes, paid back' });
    else showConfirm('Write off this loan?', `${inr(loan.left)} of ${name}'s loan will be written off: ${body.reason}`, run, { confirmLabel: 'Write off', destructive: true });
  });

  const openAdv = (g) => { setAdvFor(g); setAdvInst(''); setAdvFirst(cycleStart); setAdvError(''); };
  const saveAdv = guardLoan(async () => {
    const built = buildFromAdvanceBody({ advanceId: advFor.id, instalmentText: advInst, firstStart: advFirst, owedAmount: advFor.amount });
    if (built.error) { setAdvError(built.error); return; }
    setAdvError('');
    showConfirm(
      'Make it a loan?',
      makeLoanConfirm(advFor.amount, built.body.instalment, built.body.first_cycle_start, cycleStart),
      guardLoan(async () => {
        setBusy(true);
        try {
          await api.loanFromAdvance(userId, built.body);
          setAdvFor(null);
          await afterLoanWrite(`${inr(advFor.amount)} advance is now a loan.`);
        } catch (e) {
          setAdvError(serverWords(e, 'Could not make it a loan. Try again.'));
          if (e && e.status === 409) { setAdvFor(null); showAlert('Not changed', serverWords(e, 'Could not make it a loan. Try again.')); await reload(); }
        } finally {
          setBusy(false);
        }
      }),
      { confirmLabel: 'Make it a loan' },
    );
  });

  return (
    <View style={{ flex: 1 }}>
      <ScrollView
        style={styles.container}
        contentContainerStyle={styles.content}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); reload(); }} colors={[Colors.primary]} />}
      >
        {/* Month picker */}
        <View style={styles.monthRow}>
          <TouchableOpacity
            style={[styles.monthBtn, !view.prev_start && styles.disabled]}
            disabled={!view.prev_start}
            onPress={() => goTo(view.prev_start)}
            accessibilityRole="button"
            accessibilityLabel="Month before"
            accessibilityState={{ disabled: !view.prev_start }}
          >
            <Ionicons name="chevron-back" size={26} color={Colors.text} />
          </TouchableOpacity>
          <View style={{ flex: 1, alignItems: 'center' }}>
            <Text style={styles.monthLabel}>{cycleLabel(view.cycle)}</Text>
            {!!view.payday && !locked && <Text style={styles.personMeta}>Payday {shortDay(view.payday)}</Text>}
          </View>
          <TouchableOpacity
            style={[styles.monthBtn, !canNext && styles.disabled]}
            disabled={!canNext}
            onPress={() => goTo(view.next_start)}
            accessibilityRole="button"
            accessibilityLabel="Next month"
            accessibilityState={{ disabled: !canNext }}
          >
            <Ionicons name="chevron-forward" size={26} color={Colors.text} />
          </TouchableOpacity>
        </View>

        {!!error && <ErrorBox text={error} onRetry={reload} />}
        {!!notice && (
          <View style={styles.notice}>
            <Ionicons name="checkmark-circle" size={22} color={Colors.secondaryDark} />
            <Text style={styles.noticeText}>{notice}</Text>
          </View>
        )}

        {/* Due */}
        <View style={styles.dueCard}>
          <Text style={styles.dueLabel}>Due</Text>
          <Text style={[styles.dueText, { color: TONE_COLOR[due.tone] }]}>{due.text}</Text>
          {locked && (
            <>
              <View style={styles.closedChip}>
                <Ionicons name="lock-closed" size={16} color={Colors.textSecondary} />
                <Text style={styles.closedText}>Closed on {shortDay(view.closed_on)}</Text>
              </View>
              <Text style={styles.hint}>This month's pay is closed. Add a correction on next month's pay instead.</Text>
            </>
          )}
        </View>

        {/* The one main action */}
        {!!orderNote && (
          <View style={styles.warnBox}>
            <Text style={styles.warnText}>{orderNote}</Text>
            <TouchableOpacity style={styles.secondaryBtn} onPress={() => goTo(view.earliest_open_start)} accessibilityRole="button">
              <Text style={styles.secondaryBtnText}>Go to {shortDay(view.earliest_open_start)}</Text>
            </TouchableOpacity>
          </View>
        )}
        {!!kmHint && <Text style={styles.hint}>{kmHint}</Text>}
        {canPay && (
          <TouchableOpacity style={styles.primaryBtn} onPress={openPay} accessibilityRole="button">
            <Ionicons name="wallet" size={22} color={Colors.white} />
            <Text style={styles.primaryBtnText}>Pay {inr(r.due)}</Text>
          </TouchableOpacity>
        )}
        {canLock && (
          <TouchableOpacity
            style={canPay ? styles.secondaryBtn : styles.primaryBtn}
            onPress={() => setLockSheet(true)}
            accessibilityRole="button"
          >
            <Ionicons name="lock-closed-outline" size={20} color={canPay ? Colors.primary : Colors.white} />
            <Text style={canPay ? styles.secondaryBtnText : styles.primaryBtnText}>Lock month</Text>
          </TouchableOpacity>
        )}

        {/* How Due is worked out */}
        <View style={styles.card}>
          <Text style={styles.cardTitle}>How this is worked out</Text>
          {breakdownRows(r).map((row) => (
            <View key={row.label} style={[styles.bRow, row.sign === '=' && styles.bRowTotal]}>
              <Text style={[styles.bLabel, row.sign === '=' && styles.bStrong]}>{row.label}</Text>
              <Text style={[styles.bValue, row.sign === '=' && styles.bStrong]}>
                {row.sign === '=' ? (toPaise(r.due) < 0 ? '−' : '') : row.sign === '-' ? '−' : '+'}{inr(row.amount)}
              </Text>
            </View>
          ))}
          {Number(r.days_cut) > 0 && <Text style={styles.hint}>{r.days_cut} day{Number(r.days_cut) === 1 ? '' : 's'} cut · paid leave {r.paid_leave_available || 0}</Text>}
        </View>

        {/* Days */}
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Days</Text>
          {!locked && <Text style={styles.hint}>Tap a day to change it: Present → Half day → Leave → Absent.</Text>}
          {days.length === 0 && <Text style={styles.hint}>No days off this month.</Text>}
          {days.map((d) => {
            const tappable = !locked && d.kind !== 'outside';
            return (
              <TouchableOpacity
                key={d.date}
                style={styles.dayRow}
                disabled={!tappable || !!markBusy}
                onPress={() => tapDay(d)}
                accessibilityRole="button"
                accessibilityLabel={`${dayName(d.date)}, ${dayRowLabel(d)}${tappable ? `. Tap for ${markName(nextMark(d.marked || d.kind))}` : ''}`}
              >
                <Text style={styles.dayDate}>{dayName(d.date)}</Text>
                <Text style={[styles.dayKind, (d.kind === 'off' || d.kind === 'half') && { color: Colors.primaryDark }]}>{dayRowLabel(d)}</Text>
                {markBusy === d.date
                  ? <ActivityIndicator size="small" color={Colors.primary} />
                  : tappable && <Ionicons name="swap-horizontal" size={20} color={Colors.textSecondary} />}
              </TouchableOpacity>
            );
          })}
          <TouchableOpacity style={styles.linkRow} onPress={() => setShowAll((v) => !v)} accessibilityRole="button">
            <Text style={styles.linkText}>{showAll ? 'Show days off only' : 'Show all days'}</Text>
          </TouchableOpacity>
        </View>

        {/* Given */}
        {(r.given || []).length > 0 && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Given this month</Text>
            {r.given.map((g) => (
              <View key={g.id} style={styles.listRow}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.listMain}>{g.label}</Text>
                  <Text style={styles.personMeta}>{shortDay(g.date)}</Text>
                </View>
                {canEditLoans && canMakeLoan(g) && (
                  <TouchableOpacity style={styles.smallLink} onPress={() => openAdv(g)} accessibilityRole="button" accessibilityLabel={`Make the ${inr(g.amount)} advance a loan`}>
                    <Text style={styles.linkText}>Make it a loan</Text>
                  </TouchableOpacity>
                )}
                <Text style={styles.listAmount}>{inr(g.amount)}</Text>
              </View>
            ))}
          </View>
        )}

        {/* Loans */}
        {(loans.length > 0 || loanCuts.length > 0 || canEditLoans) && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Loans</Text>
            {loans.length === 0 && loanCuts.length === 0 && <Text style={styles.hint}>No loans.</Text>}
            {loans.map((loan) => {
              const cut = loanCuts.find((c) => Number(c.loan_id) === Number(loan.id));
              const stillOwed = loanStillOwed(view, r, loan);
              return (
                <View key={loan.id} style={styles.loanBlock}>
                  <Text style={styles.listMain}>Loan {inr(loan.amount)}</Text>
                  <Text style={styles.personMeta}>Started {shortDay(loan.start_cycle)}</Text>
                  {!!cut && <Text style={styles.loanLine}>{loanCutLine(cut)}</Text>}
                  {stillOwed && (
                    <>
                      <Text style={styles.loanOwed}>{inr(loan.left)} of the loan is still owed</Text>
                      <BigButton label="Paid back now" icon="cash-outline" outline onPress={() => openClose(loan, 'collected')} />
                      <BigButton label="Write off" icon="close-circle-outline" outline onPress={() => openClose(loan, 'written_off')} />
                    </>
                  )}
                  {canEditLoans && !!cut && (
                    <BigButton label="Change cut" icon="create-outline" outline onPress={() => openCut(cut)} />
                  )}
                  {!locked && (
                    <TouchableOpacity style={styles.linkRow} onPress={() => openClose(loan, null)} accessibilityRole="button" accessibilityLabel={`Close the ${inr(loan.amount)} loan`}>
                      <Text style={styles.linkText}>Close loan</Text>
                    </TouchableOpacity>
                  )}
                </View>
              );
            })}
            {loanCuts.filter((c) => !loans.some((l) => Number(l.id) === Number(c.loan_id))).map((c) => (
              <View key={`c${c.loan_id}`} style={styles.loanBlock}>
                <Text style={styles.listMain}>Loan</Text>
                <Text style={styles.loanLine}>{loanCutLine(c)}</Text>
              </View>
            ))}
            {canGiveLoan && <BigButton label="Give a loan" icon="add" outline onPress={openLoan} />}
          </View>
        )}

        {/* Paid */}
        {(r.paid || []).length > 0 && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Paid this month</Text>
            {r.paid.map((p) => (
              <View key={p.id} style={styles.listRow}>
                <Text style={[styles.listMain, { flex: 1 }]}>
                  {[shortDay(extractShopDateKey(p.created_at)), p.method ? p.method.toUpperCase() : 'Paid'].filter(Boolean).join(' · ')}
                </Text>
                <Text style={styles.listAmount}>{inr(p.amount)}</Text>
              </View>
            ))}
          </View>
        )}

        {/* Bonus, fine, corrections */}
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Bonus, fine and corrections</Text>
          {lines.length === 0 && <Text style={styles.hint}>None this month.</Text>}
          {lines.map((l) => (
            <View key={l.id} style={styles.listRow}>
              <View style={{ flex: 1 }}>
                <Text style={styles.listMain}>{lineText(l)}</Text>
                <Text style={styles.personMeta}>{l.reason}</Text>
              </View>
              {!locked && (
                <TouchableOpacity style={styles.removeBtn} onPress={() => removeLine(l)} accessibilityRole="button" accessibilityLabel={`Remove ${lineText(l)}`}>
                  <Ionicons name="trash-outline" size={20} color={Colors.danger} />
                  <Text style={styles.removeText}>Remove</Text>
                </TouchableOpacity>
              )}
            </View>
          ))}
          {!locked && (
            <View style={styles.addRow}>
              {['bonus', 'fine', 'correction'].map((k) => (
                <TouchableOpacity key={k} style={styles.addBtn} onPress={() => openLine(k)} accessibilityRole="button">
                  <Ionicons name="add" size={18} color={Colors.primary} />
                  <Text style={styles.addText}>{LINE_TITLES[k]}</Text>
                </TouchableOpacity>
              ))}
            </View>
          )}
        </View>
      </ScrollView>

      {/* ── Pay sheet ── */}
      <Sheet visible={paySheet} onClose={() => !busy && setPaySheet(false)} title={`Pay ${name}`}>
        <Text style={styles.fieldLabel}>Amount (₹)</Text>
        <TextInput
          style={[styles.input, !!amountError && styles.inputError]}
          value={amountText}
          onChangeText={(v) => { setAmountText(v); setAmountError(''); }}
          keyboardType="decimal-pad"
          accessibilityLabel="Amount"
        />
        {!!amountError && <Text style={styles.errorText}>{amountError}</Text>}
        <Text style={styles.hint}>Due {inr(r.due)}. Type less to pay a part now.</Text>

        <Text style={styles.fieldLabel}>Paid by</Text>
        <View style={styles.chipRow}>
          {METHODS.map((m) => (
            <TouchableOpacity
              key={m.value}
              style={[styles.chip, method === m.value && styles.chipOn]}
              onPress={() => setMethod(m.value)}
              accessibilityRole="button"
              accessibilityState={{ selected: method === m.value }}
            >
              <Ionicons name={m.icon} size={18} color={method === m.value ? Colors.white : Colors.text} />
              <Text style={[styles.chipText, method === m.value && styles.chipTextOn]}>{m.label}</Text>
            </TouchableOpacity>
          ))}
        </View>

        {shopList.length > 1 && (
          <>
            <Text style={styles.fieldLabel}>Shop</Text>
            <View style={styles.chipRow}>
              {shopList.map((l) => (
                <TouchableOpacity
                  key={l.id}
                  style={[styles.chip, Number(shopId) === Number(l.id) && styles.chipOn]}
                  onPress={() => setShopId(Number(l.id))}
                  accessibilityRole="button"
                  accessibilityState={{ selected: Number(shopId) === Number(l.id) }}
                >
                  <Text style={[styles.chipText, Number(shopId) === Number(l.id) && styles.chipTextOn]}>{l.name}</Text>
                </TouchableOpacity>
              ))}
            </View>
          </>
        )}

        {shopping > 0 && (takeFits
          ? <CheckRow checked={takeOn} onPress={toggleTake} label={takeFromPayLabel(shopping)} />
          : <Text style={styles.hint}>{shoppingTooBigLine(shopping)}</Text>)}
        {km && km.carry !== 0 && (
          <View>
            <CheckRow
              checked={applyKm && km.canApply}
              disabled={!km.canApply}
              onPress={toggleKm}
              label={`Apply km balance (${km.balanceText})`}
            />
            {!!km.settleFirst && <Text style={styles.hint}>{km.settleFirst}</Text>}
          </View>
        )}

        {offerLock ? (
          <>
            <BigButton label="Pay and lock the month" icon="lock-closed" busy={busy} onPress={submitPay(true)} />
            <TouchableOpacity style={styles.secondaryBtn} disabled={busy} onPress={submitPay(false)} accessibilityRole="button">
              <Text style={styles.secondaryBtnText}>Pay only, lock later</Text>
            </TouchableOpacity>
          </>
        ) : (
          <BigButton label={typedPaise ? `Pay ${inr(typedPaise / 100)}` : 'Pay'} icon="wallet" busy={busy} onPress={submitPay(false)} />
        )}
        <TouchableOpacity style={styles.cancelBtn} disabled={busy} onPress={() => setPaySheet(false)} accessibilityRole="button">
          <Text style={styles.cancelText}>Cancel</Text>
        </TouchableOpacity>
      </Sheet>

      {/* Cash with the register closed: open it here, then the same pay goes through. */}
      <OpenRegisterSheet
        visible={regSheet}
        locationId={shopId}
        actionLabel="pay"
        onClose={() => { setRegSheet(false); setPaySheet(true); }}
        onOpened={() => {
          setRegSheet(false);
          const p = pendingPay.current;
          pendingPay.current = null;
          if (p) guardPay(() => sendPay(p.body, p.andLock))();
        }}
      />

      {/* A cash loan give or close with the register shut: open it here, then the same call goes through. */}
      <OpenRegisterSheet
        visible={loanRegSheet}
        locationId={pendingLoan.current && pendingLoan.current.body ? (pendingLoan.current.body.location_id || null) : null}
        actionLabel={pendingLoan.current && pendingLoan.current.kind === 'close' ? 'take the cash' : 'give the loan'}
        onClose={() => {
          setLoanRegSheet(false);
          const p = pendingLoan.current;
          pendingLoan.current = null;
          if (p && p.kind === 'give') setLoanSheet(true);
          else if (p && p.kind === 'close') setCloseFor({ loan: p.loan, mode: p.mode });
        }}
        onOpened={() => {
          setLoanRegSheet(false);
          const p = pendingLoan.current;
          pendingLoan.current = null;
          if (p && p.kind === 'give') guardLoan(() => sendLoan(p.body))();
          else if (p && p.kind === 'close') guardLoan(() => sendClose(p.loan, p.mode, p.body))();
        }}
      />

      {/* ── Lock sheet ── */}
      <Sheet visible={lockSheet} onClose={() => !busy && setLockSheet(false)} title={`Lock ${cycleLabel(view.cycle)}`}>
        <Text style={styles.sheetText}>
          {toPaise(r.due) === 0 && 'Everything is paid. Locking keeps this month as it is now.'}
          {toPaise(r.due) > 0 && `${due.text}. It moves to next month's pay.`}
          {toPaise(r.due) < 0 && `${due.text}.`}
        </Text>
        <Text style={styles.hint}>After locking, changes go as a correction on next month's pay.</Text>
        {choices.length > 0 ? (
          <>
            <Text style={styles.fieldLabel}>Unused leave {r.unused_leave}:</Text>
            {choices.map((c) => (
              <BigButton key={c.value} label={c.label} busy={busy} onPress={doLock(c.value)} outline={c.value !== 'lapse'} />
            ))}
          </>
        ) : (
          <BigButton label="Lock month" icon="lock-closed" busy={busy} onPress={doLock('lapse')} />
        )}
        <TouchableOpacity style={styles.cancelBtn} disabled={busy} onPress={() => setLockSheet(false)} accessibilityRole="button">
          <Text style={styles.cancelText}>Cancel</Text>
        </TouchableOpacity>
      </Sheet>

      {/* ── Give a loan ── */}
      <Sheet visible={loanSheet} onClose={() => !busy && setLoanSheet(false)} title={`Give ${name} a loan`}>
        <Text style={styles.fieldLabel}>Loan amount (₹)</Text>
        <TextInput style={styles.input} value={loanAmount} onChangeText={(v) => { setLoanAmount(v); setLoanError(''); }} keyboardType="decimal-pad" accessibilityLabel="Loan amount" />
        <Text style={styles.fieldLabel}>Cut each month (₹)</Text>
        <TextInput style={styles.input} value={loanInst} onChangeText={(v) => { setLoanInst(v); setLoanError(''); }} keyboardType="decimal-pad" accessibilityLabel="Cut each month" />
        <ChipRow label="Given by" options={METHODS.map((m) => ({ key: m.value, label: m.label, icon: m.icon }))} value={loanMethod} onPick={(v) => { setLoanMethod(v); setLoanError(''); }} />
        <ChipRow label="First cut from" options={firstChoices.map((c) => ({ key: c.start, label: `${c.label} (${shortDay(c.start)})` }))} value={loanFirst} onPick={(v) => { setLoanFirst(v); setLoanError(''); }} />
        {shopList.length > 1 && <ChipRow label="Shop" options={shopList.map((l) => ({ key: Number(l.id), label: l.name }))} value={loanShop == null ? null : Number(loanShop)} onPick={(v) => { setLoanShop(v); setLoanError(''); }} />}
        {!!loanError && <Text style={styles.errorText}>{loanError}</Text>}
        <BigButton label="Save" icon="checkmark" busy={busy} onPress={saveLoan} />
        <TouchableOpacity style={styles.cancelBtn} disabled={busy} onPress={() => setLoanSheet(false)} accessibilityRole="button">
          <Text style={styles.cancelText}>Cancel</Text>
        </TouchableOpacity>
      </Sheet>

      {/* ── Change a cut ── */}
      <Sheet visible={!!cutFor} onClose={() => !busy && setCutFor(null)} title="Change cut">
        <Text style={styles.fieldLabel}>Cut this month (₹)</Text>
        <TextInput style={[styles.input, !!cutError && styles.inputError]} value={cutText} onChangeText={(v) => { setCutText(v); setCutError(''); }} keyboardType="decimal-pad" accessibilityLabel="Cut this month" />
        <Text style={styles.hint}>0 skips this month</Text>
        {!!cutError && <Text style={styles.errorText}>{cutError}</Text>}
        <BigButton label="Save" icon="checkmark" busy={busy} onPress={saveCut} />
        <TouchableOpacity style={styles.cancelBtn} disabled={busy} onPress={() => setCutFor(null)} accessibilityRole="button">
          <Text style={styles.cancelText}>Cancel</Text>
        </TouchableOpacity>
      </Sheet>

      {/* ── Close a loan ── */}
      <Sheet visible={!!closeFor} onClose={() => !busy && setCloseFor(null)} title="Close loan">
        {!!closeFor && (
          <>
            <Text style={styles.sheetText}>{inr(closeFor.loan.left)} is still owed on this loan.</Text>
            {!closeFor.mode && (
              <>
                <BigButton label="Paid back now" icon="cash-outline" onPress={() => setCloseFor({ ...closeFor, mode: 'collected' })} />
                <BigButton label="Write off" icon="close-circle-outline" outline onPress={() => setCloseFor({ ...closeFor, mode: 'written_off' })} />
              </>
            )}
            {closeFor.mode === 'collected' && (
              <>
                <ChipRow label="Paid by" options={METHODS.map((m) => ({ key: m.value, label: m.label, icon: m.icon }))} value={closeMethod} onPick={(v) => { setCloseMethod(v); setCloseError(''); }} />
                {shopList.length > 1 && <ChipRow label="Shop" options={shopList.map((l) => ({ key: Number(l.id), label: l.name }))} value={closeShop == null ? null : Number(closeShop)} onPick={(v) => { setCloseShop(v); setCloseError(''); }} />}
              </>
            )}
            {closeFor.mode === 'written_off' && (
              <>
                <Text style={styles.fieldLabel}>Why is it written off?</Text>
                <TextInput style={styles.input} value={closeReason} onChangeText={(v) => { setCloseReason(v); setCloseError(''); }} maxLength={200} accessibilityLabel="Reason" />
              </>
            )}
            {!!closeError && <Text style={styles.errorText}>{closeError}</Text>}
            {!!closeFor.mode && <BigButton label="Save" icon="checkmark" busy={busy} onPress={saveClose} />}
          </>
        )}
        <TouchableOpacity style={styles.cancelBtn} disabled={busy} onPress={() => setCloseFor(null)} accessibilityRole="button">
          <Text style={styles.cancelText}>Cancel</Text>
        </TouchableOpacity>
      </Sheet>

      {/* ── Make an advance a loan ── */}
      <Sheet visible={!!advFor} onClose={() => !busy && setAdvFor(null)} title="Make it a loan">
        {!!advFor && <Text style={styles.sheetText}>Advance of {inr(advFor.amount)}.</Text>}
        <Text style={styles.fieldLabel}>Cut each month (₹)</Text>
        <TextInput style={styles.input} value={advInst} onChangeText={(v) => { setAdvInst(v); setAdvError(''); }} keyboardType="decimal-pad" accessibilityLabel="Cut each month" />
        <ChipRow label="First cut from" options={firstChoices.map((c) => ({ key: c.start, label: `${c.label} (${shortDay(c.start)})` }))} value={advFirst} onPick={(v) => { setAdvFirst(v); setAdvError(''); }} />
        {!!advError && <Text style={styles.errorText}>{advError}</Text>}
        <BigButton label="Save" icon="checkmark" busy={busy} onPress={saveAdv} />
        <TouchableOpacity style={styles.cancelBtn} disabled={busy} onPress={() => setAdvFor(null)} accessibilityRole="button">
          <Text style={styles.cancelText}>Cancel</Text>
        </TouchableOpacity>
      </Sheet>

      {/* ── Add bonus / fine / correction ── */}
      <Sheet visible={!!lineKind} onClose={() => !busy && setLineKind(null)} title={LINE_TITLES[lineKind] || ''}>
        {lineKind === 'correction' && (
          <View style={styles.chipRow}>
            {[[false, 'Add to pay'], [true, 'Take off pay']].map(([minus, label]) => (
              <TouchableOpacity
                key={label}
                style={[styles.chip, lineMinus === minus && styles.chipOn]}
                onPress={() => setLineMinus(minus)}
                accessibilityRole="button"
                accessibilityState={{ selected: lineMinus === minus }}
              >
                <Text style={[styles.chipText, lineMinus === minus && styles.chipTextOn]}>{label}</Text>
              </TouchableOpacity>
            ))}
          </View>
        )}
        <Text style={styles.fieldLabel}>Amount (₹)</Text>
        <TextInput style={styles.input} value={lineAmount} onChangeText={(v) => { setLineAmount(v); setLineError(''); }} keyboardType="decimal-pad" accessibilityLabel="Amount" />
        <Text style={styles.fieldLabel}>Reason</Text>
        <TextInput style={styles.input} value={lineReason} onChangeText={(v) => { setLineReason(v); setLineError(''); }} maxLength={200} accessibilityLabel="Reason" />
        {!!lineError && <Text style={styles.errorText}>{lineError}</Text>}
        <BigButton label="Save" icon="checkmark" busy={busy} onPress={saveLine} />
        <TouchableOpacity style={styles.cancelBtn} disabled={busy} onPress={() => setLineKind(null)} accessibilityRole="button">
          <Text style={styles.cancelText}>Cancel</Text>
        </TouchableOpacity>
      </Sheet>
    </View>
  );
}

// ─── Small pieces ────────────────────────────────────────────
function Sheet({ visible, onClose, title, children }) {
  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <KeyboardAvoidingView style={styles.overlay} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <View style={styles.sheet} onTouchStart={bumpActivity}>
          <ScrollView keyboardShouldPersistTaps="handled">
            <Text style={styles.sheetTitle}>{title}</Text>
            {children}
          </ScrollView>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

function BigButton({ label, icon, busy, onPress, outline }) {
  return (
    <TouchableOpacity
      style={[outline ? styles.secondaryBtn : styles.primaryBtn, busy && styles.disabled]}
      disabled={busy}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityState={{ disabled: !!busy, busy: !!busy }}
    >
      {busy ? <ActivityIndicator color={outline ? Colors.primary : Colors.white} /> : (
        <>
          {!!icon && <Ionicons name={icon} size={20} color={outline ? Colors.primary : Colors.white} />}
          <Text style={outline ? styles.secondaryBtnText : styles.primaryBtnText}>{label}</Text>
        </>
      )}
    </TouchableOpacity>
  );
}

function ChipRow({ label, options, value, onPick }) {
  return (
    <>
      <Text style={styles.fieldLabel}>{label}</Text>
      <View style={styles.chipRow}>
        {options.map((o) => (
          <TouchableOpacity
            key={String(o.key)}
            style={[styles.chip, value === o.key && styles.chipOn]}
            onPress={() => onPick(o.key)}
            accessibilityRole="button"
            accessibilityState={{ selected: value === o.key }}
          >
            {!!o.icon && <Ionicons name={o.icon} size={18} color={value === o.key ? Colors.white : Colors.text} />}
            <Text style={[styles.chipText, value === o.key && styles.chipTextOn]}>{o.label}</Text>
          </TouchableOpacity>
        ))}
      </View>
    </>
  );
}

function CheckRow({ checked, disabled, onPress, label }) {
  return (
    <TouchableOpacity
      style={[styles.checkRow, disabled && styles.disabled]}
      disabled={disabled}
      onPress={onPress}
      accessibilityRole="checkbox"
      accessibilityState={{ checked: !!checked, disabled: !!disabled }}
    >
      <Ionicons name={checked ? 'checkbox' : 'square-outline'} size={24} color={Colors.primary} />
      <Text style={styles.checkText}>{label}</Text>
    </TouchableOpacity>
  );
}

function ErrorBox({ text, onRetry }) {
  return (
    <View style={styles.errorBox}>
      <Text style={styles.errorBoxText}>{text}</Text>
      <TouchableOpacity style={styles.secondaryBtn} onPress={() => onRetry()} accessibilityRole="button">
        <Text style={styles.secondaryBtnText}>Try again</Text>
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background },
  content: { padding: Spacing.md, paddingBottom: Spacing.xxl, width: '100%', maxWidth: 720, alignSelf: 'center' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: Spacing.md, backgroundColor: Colors.background },
  disabled: { opacity: 0.4 },
  sectionTitle: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text, marginBottom: Spacing.sm },
  hint: { fontSize: FontSize.sm, color: Colors.textSecondary, marginTop: Spacing.xs, marginBottom: Spacing.sm, lineHeight: 20 },
  personRow: {
    flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, minHeight: 64, padding: Spacing.md,
    backgroundColor: Colors.surface, borderRadius: BorderRadius.md, marginBottom: Spacing.sm, ...Shadows.sm,
  },
  personRowOff: { backgroundColor: Colors.surfaceAlt },
  personName: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text },
  personMeta: { fontSize: FontSize.sm, color: Colors.textSecondary, marginTop: 2 },
  nameRow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: Spacing.xs },
  leftTag: {
    fontSize: FontSize.xs, fontWeight: '700', color: Colors.textSecondary, backgroundColor: Colors.background,
    borderWidth: 1, borderColor: Colors.border, borderRadius: BorderRadius.sm, paddingHorizontal: 6, paddingVertical: 1, overflow: 'hidden',
  },
  personDue: { fontSize: FontSize.md, fontWeight: '700', textAlign: 'right', flexShrink: 1, maxWidth: '50%', fontVariant: ['tabular-nums'] },
  monthRow: { flexDirection: 'row', alignItems: 'center', marginBottom: Spacing.md },
  monthBtn: {
    width: 52, height: 52, borderRadius: BorderRadius.md, alignItems: 'center', justifyContent: 'center',
    backgroundColor: Colors.surface, borderWidth: 1, borderColor: Colors.border,
  },
  monthLabel: { fontSize: FontSize.lg, fontWeight: '700', color: Colors.text },
  notice: {
    flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, padding: Spacing.md, marginBottom: Spacing.md,
    backgroundColor: Colors.secondaryLight, borderRadius: BorderRadius.md,
  },
  noticeText: { flex: 1, fontSize: FontSize.md, color: Colors.text, fontWeight: '600' },
  dueCard: { backgroundColor: Colors.surface, borderRadius: BorderRadius.lg, padding: Spacing.lg, marginBottom: Spacing.md, alignItems: 'center', ...Shadows.md },
  dueLabel: { fontSize: FontSize.md, color: Colors.textSecondary, fontWeight: '600' },
  dueText: { fontSize: FontSize.xxl, fontWeight: '800', textAlign: 'center', marginTop: Spacing.xs, fontVariant: ['tabular-nums'] },
  closedChip: {
    flexDirection: 'row', alignItems: 'center', gap: Spacing.xs, marginTop: Spacing.md, paddingVertical: Spacing.xs,
    paddingHorizontal: Spacing.sm, backgroundColor: Colors.surfaceAlt, borderRadius: BorderRadius.full,
  },
  closedText: { fontSize: FontSize.md, color: Colors.textSecondary, fontWeight: '600' },
  warnBox: { backgroundColor: Colors.warningLight, borderRadius: BorderRadius.md, padding: Spacing.md, marginBottom: Spacing.md },
  warnText: { fontSize: FontSize.md, color: Colors.text, fontWeight: '600' },
  primaryBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: Spacing.sm, minHeight: 56,
    backgroundColor: Colors.primary, borderRadius: BorderRadius.md, paddingHorizontal: Spacing.md, marginTop: Spacing.sm, marginBottom: Spacing.sm,
  },
  primaryBtnText: { color: Colors.white, fontSize: FontSize.lg, fontWeight: '800' },
  secondaryBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: Spacing.sm, minHeight: 48,
    borderWidth: 2, borderColor: Colors.primary, borderRadius: BorderRadius.md, paddingHorizontal: Spacing.md,
    marginTop: Spacing.sm, marginBottom: Spacing.sm, backgroundColor: Colors.surface,
  },
  secondaryBtnText: { color: Colors.primary, fontSize: FontSize.md, fontWeight: '700' },
  card: { backgroundColor: Colors.surface, borderRadius: BorderRadius.md, padding: Spacing.md, marginTop: Spacing.md, ...Shadows.sm },
  cardTitle: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text, marginBottom: Spacing.sm },
  bRow: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: Spacing.xs },
  bRowTotal: { borderTopWidth: 1, borderTopColor: Colors.border, marginTop: Spacing.xs, paddingTop: Spacing.sm },
  bLabel: { fontSize: FontSize.md, color: Colors.textSecondary },
  bValue: { fontSize: FontSize.md, color: Colors.text, fontVariant: ['tabular-nums'] },
  bStrong: { fontWeight: '800', color: Colors.text },
  dayRow: {
    flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, minHeight: 48, paddingVertical: Spacing.sm,
    borderBottomWidth: 1, borderBottomColor: Colors.border,
  },
  dayDate: { width: 104, fontSize: FontSize.md, color: Colors.text, fontWeight: '600' },
  dayKind: { flex: 1, fontSize: FontSize.md, color: Colors.textSecondary },
  linkRow: { minHeight: 48, justifyContent: 'center' },
  smallLink: { minHeight: 44, justifyContent: 'center', paddingHorizontal: Spacing.xs },
  loanBlock: { paddingVertical: Spacing.sm, borderBottomWidth: 1, borderBottomColor: Colors.border },
  loanLine: { fontSize: FontSize.md, color: Colors.text, marginTop: Spacing.xs },
  loanOwed: { fontSize: FontSize.md, fontWeight: '700', color: Colors.primaryDark, marginVertical: Spacing.sm },
  linkText: { fontSize: FontSize.md, color: Colors.primary, fontWeight: '700' },
  listRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, minHeight: 48, paddingVertical: Spacing.xs, borderBottomWidth: 1, borderBottomColor: Colors.border },
  listMain: { fontSize: FontSize.md, color: Colors.text },
  listAmount: { fontSize: FontSize.md, fontWeight: '700', color: Colors.text, fontVariant: ['tabular-nums'] },
  removeBtn: { flexDirection: 'row', alignItems: 'center', gap: Spacing.xs, minHeight: 44, paddingHorizontal: Spacing.sm },
  removeText: { color: Colors.danger, fontSize: FontSize.sm, fontWeight: '700' },
  addRow: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.sm, marginTop: Spacing.md },
  addBtn: {
    flexDirection: 'row', alignItems: 'center', gap: Spacing.xs, minHeight: 48, paddingHorizontal: Spacing.md,
    borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.primaryLight, backgroundColor: Colors.primaryGlow,
  },
  addText: { color: Colors.primary, fontSize: FontSize.md, fontWeight: '700' },
  overlay: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.4)' },
  sheet: {
    backgroundColor: Colors.surface, borderTopLeftRadius: BorderRadius.lg, borderTopRightRadius: BorderRadius.lg,
    padding: Spacing.lg, paddingBottom: Spacing.xl, width: '100%', maxWidth: 560, alignSelf: 'center', maxHeight: '90%',
  },
  sheetTitle: { fontSize: FontSize.lg, fontWeight: '800', color: Colors.text, marginBottom: Spacing.md },
  sheetText: { fontSize: FontSize.md, color: Colors.text, marginBottom: Spacing.xs },
  fieldLabel: { fontSize: FontSize.md, fontWeight: '600', color: Colors.text, marginTop: Spacing.md, marginBottom: Spacing.xs },
  input: {
    minHeight: 52, borderWidth: 1, borderColor: Colors.border, borderRadius: BorderRadius.md, paddingHorizontal: Spacing.md,
    fontSize: FontSize.lg, color: Colors.text, backgroundColor: Colors.surface,
  },
  inputError: { borderColor: Colors.error, borderWidth: 2 },
  errorText: { color: Colors.error, fontSize: FontSize.md, marginTop: Spacing.xs, fontWeight: '600' },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.sm },
  chip: {
    flexDirection: 'row', alignItems: 'center', gap: Spacing.xs, minHeight: 48, paddingHorizontal: Spacing.md,
    borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.border, backgroundColor: Colors.surface,
  },
  chipOn: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  chipText: { fontSize: FontSize.md, color: Colors.text, fontWeight: '600' },
  chipTextOn: { color: Colors.white },
  checkRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, minHeight: 48, marginTop: Spacing.md },
  checkText: { flex: 1, fontSize: FontSize.md, color: Colors.text },
  cancelBtn: { minHeight: 48, alignItems: 'center', justifyContent: 'center' },
  cancelText: { fontSize: FontSize.md, color: Colors.textSecondary, fontWeight: '600' },
  errorBox: { backgroundColor: Colors.errorLight, borderRadius: BorderRadius.md, padding: Spacing.md, marginBottom: Spacing.md, width: '100%', maxWidth: 560 },
  errorBoxText: { fontSize: FontSize.md, color: Colors.text },
});
