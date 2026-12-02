import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, Platform } from 'react-native';
import api from '../services/api';
import { useAuth } from './AuthContext';
import { useLive } from './LiveContext';
import { addAlert, clearKey, fromServer, alertKeyOf, isFresh, startRings, keepRings, ringHeard, chimePlan, NO_CHIME, ALERT_ROLES } from '../utils/alertRules';
import { makeReloadGate, makeSeenQueue, accessEnded, keepFailed } from '../utils/alertGate';
import { addCleared } from '../utils/notificationList';
import { playChime, stopChime } from '../utils/chime';

const RELOAD_MS = 60000;
const OUTSIDE = { list: [], active: false, soundOn: false, saving: false, error: '', markSeen: () => {}, addPushed: () => {}, cleared: { seq: 0, keys: [] } };
const AlertContext = createContext(OUTSIDE);

// Unanswered urgent alerts of the signed-in person, and their chime. Mount it
// inside LiveProvider with a key of the user id, so it never outlives them.
export function AlertProvider({ children }) {
  const { user, token, settings } = useAuth();
  const { subscribeNotifications, reconnectCount } = useLive();
  const active = ALERT_ROLES.includes(user?.role);

  const [list, setList] = useState([]);
  const [soundOn, setSoundOn] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState([]); // keys whose Seen could not be saved
  // Alerts answered here or on another device, for screens that show them (the list).
  const [cleared, setCleared] = useState({ seq: 0, keys: [] });
  const noteCleared = useCallback((keys) => setCleared((c) => addCleared(c, keys)), []);

  const gone = useRef(false);
  const listRef = useRef([]);
  const chimeRef = useRef(NO_CHIME);
  const heardRef = useRef({}); // alerts the phone's own push sound has rung for
  const timerRef = useRef(null);
  const soundRef = useRef(null); // null = the owner's choice is not known yet
  const versionRef = useRef(0); // goes up on every change made here
  const loadedRef = useRef(false);
  const tokenRef = useRef(token);
  tokenRef.current = token;

  const tick = useCallback(() => {
    if (timerRef.current !== null) { clearTimeout(timerRef.current); timerRef.current = null; }
    // Until the sound choice is known nothing is used up; setSound calls back.
    if (gone.current || soundRef.current === null || listRef.current.length === 0) return;
    const now = Date.now();
    const plan = chimePlan(chimeRef.current, now);
    chimeRef.current = plan.state;
    if (plan.play && soundRef.current) playChime();
    if (plan.nextAt !== null) timerRef.current = setTimeout(tick, Math.max(50, plan.nextAt - now));
  }, []);

  // The one way the list changes: the chime follows it.
  const apply = useCallback((next, isQuiet = () => false) => {
    const now = Date.now();
    const keys = next.map(alertKeyOf);
    const heard = ringHeard(keepRings(chimeRef.current, keys), keys, heardRef.current, now);
    heardRef.current = heard.heard;
    let chime = heard.state;
    chime = startRings(chime, next.filter(isQuiet).map(alertKeyOf), now, true);
    chimeRef.current = startRings(chime, keys, now);
    listRef.current = next;
    setList(next);
    if (next.length === 0) stopChime();
    setFailed((f) => keepFailed(f, keys));
    tick();
  }, [tick]);

  const changed = useCallback((next, isQuiet) => {
    versionRef.current += 1;
    if (next !== listRef.current) apply(next, isQuiet);
  }, [apply]);

  const setSound = useCallback((on) => {
    if (soundRef.current === on) return;
    soundRef.current = on;
    setSoundOn(on);
    if (on) tick(); else stopChime();
  }, [tick]);

  const gateRef = useRef(null);
  if (!gateRef.current) {
    gateRef.current = makeReloadGate({
      // An old server ignores priority; fromServer keeps only urgent rows anyway.
      fetchList: () => api.getNotifications({ unread_only: 1, priority: 'urgent', limit: 100 }),
      // During a PIN switch the next person's token is set first: not ours to use.
      session: () => (!gone.current && tokenRef.current && api.token === tokenRef.current ? tokenRef.current : null),
      version: () => versionRef.current,
      onAnswer: (res, fresh) => {
        const data = (res && res.data) || {};
        // First, so a list that comes with sound off never sounds.
        setSound(data.urgent_alert_sound !== false);
        if (fresh) {
          const now = Date.now();
          const first = !loadedRef.current;
          loadedRef.current = true;
          // At sign-in only fresh alerts sound; later, whatever was missed does.
          apply(fromServer(data.notifications, now), (a) => first && !isFresh(a, now));
        }
      },
      onFail: (err) => {
        // Not allowed any more: nothing to show or sound. Any other failure
        // keeps what is shown; the next reload is at most a minute away.
        if (accessEnded(err)) changed([]);
        if (soundRef.current === null) setSound(true);
      },
    });
  }
  const reload = gateRef.current.reload;

  // Marks these answered for the whole shop. On a failure they stay.
  const seenRef = useRef(null);
  if (!seenRef.current) {
    seenRef.current = makeSeenQueue({
      mark: (a) => api.markNotificationRead(a.id),
      onBusy: (busy) => { if (busy) setFailed([]); setSaving(busy); },
      onDone: (ok, bad) => {
        let next = listRef.current;
        ok.forEach((a) => { next = clearKey(next, alertKeyOf(a)); });
        changed(next);
        if (ok.length) noteCleared(ok.map(alertKeyOf));
        setFailed(keepFailed(bad.map(alertKeyOf), next.map(alertKeyOf)));
      },
    });
  }
  const markSeen = seenRef.current.add;

  // A phone push that came while the app is open. heard: the phone sounded it,
  // so our own sound starts with the first repeat.
  // One push can stand for several alerts (keys); the reload brings those.
  const addPushed = useCallback((msg, keys, heard) => {
    if (!active || gone.current) return;
    if (heard) {
      const at = Date.now();
      keys.forEach((k) => { heardRef.current = { ...heardRef.current, [k]: at }; });
      changed(addAlert(listRef.current, msg));
    }
    reload(); // the server's list decides; live updates may have brought it already
  }, [active, changed, reload]);

  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
      gateRef.current.stop();
      seenRef.current.stop();
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      stopChime();
    };
  }, []);

  useEffect(() => {
    if (!active) return undefined;
    return subscribeNotifications((msg) => {
      if (!msg || gone.current) return;
      if (msg.refresh) reload();
      else if (msg.cleared) { changed(clearKey(listRef.current, msg.cleared)); noteCleared([msg.cleared]); }
      else if (msg.id) changed(addAlert(listRef.current, msg), (a) => a.id === Number(msg.id) && msg.chime === false);
    });
  }, [active, subscribeNotifications, changed, reload, noteCleared]);

  // Sign-in, a renewed sign-in, reconnect, and the owner's or manager's own
  // change in Settings (which then acts at once).
  const saved = settings?.urgent_alert_sound?.value;
  useEffect(() => { if (active) reload(); }, [active, token, reconnectCount, saved, reload]);

  // Back to the tab or app, and every minute.
  useEffect(() => {
    if (!active) return undefined;
    const timer = setInterval(reload, RELOAD_MS);
    let off = () => {};
    if (Platform.OS === 'web') {
      if (typeof document !== 'undefined') {
        const onVis = () => { if (document.visibilityState === 'visible') reload(); };
        document.addEventListener('visibilitychange', onVis);
        off = () => document.removeEventListener('visibilitychange', onVis);
      }
    } else {
      const sub = AppState.addEventListener('change', (s) => { if (s === 'active') reload(); });
      off = () => sub.remove();
    }
    return () => { clearInterval(timer); off(); };
  }, [active, reload]);

  const error = failed.length > 0 ? "Couldn't save. Tap Seen again." : '';
  const value = useMemo(() => ({ list, active, soundOn, saving, error, markSeen, addPushed, cleared }), [list, active, soundOn, saving, error, markSeen, addPushed, cleared]);
  return <AlertContext.Provider value={value}>{children}</AlertContext.Provider>;
}

export function useAlerts() {
  return useContext(AlertContext);
}
