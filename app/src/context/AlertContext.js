import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, Platform } from 'react-native';
import api from '../services/api';
import { useAuth } from './AuthContext';
import { useLive } from './LiveContext';
import { addAlert, clearKey, fromServer, alertKeyOf, isFresh, startRings, keepRings, chimePlan, NO_CHIME, ALERT_ROLES } from '../utils/alertRules';
import { playChime, stopChime } from '../utils/chime';

const RELOAD_MS = 60000;
const OUTSIDE = { list: [], active: false, soundOn: false, saving: false, error: '', markSeen: async () => {} };
const AlertContext = createContext(OUTSIDE);

// Unanswered urgent alerts of the signed-in person, and their chime. Mount it
// inside LiveProvider with a key of the user id, so it never outlives them.
export function AlertProvider({ children }) {
  const { user, token, settings } = useAuth();
  const { subscribeNotifications, reconnectCount } = useLive();
  const active = ALERT_ROLES.includes(user?.role);

  const [list, setList] = useState([]);
  const [soundOn, setSoundOn] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const gone = useRef(false);
  const listRef = useRef([]);
  const chimeRef = useRef(NO_CHIME);
  const timerRef = useRef(null);
  const soundRef = useRef(true);
  const versionRef = useRef(0); // goes up on every change made here
  const loadRef = useRef({ busy: false, again: false, loaded: false });
  const tokenRef = useRef(token);
  tokenRef.current = token;

  const tick = useCallback(() => {
    if (timerRef.current !== null) { clearTimeout(timerRef.current); timerRef.current = null; }
    if (gone.current || listRef.current.length === 0) return;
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
    let chime = keepRings(chimeRef.current, keys);
    chime = startRings(chime, next.filter(isQuiet).map(alertKeyOf), now, true);
    chimeRef.current = startRings(chime, keys, now);
    listRef.current = next;
    setList(next);
    if (next.length === 0) {
      stopChime();
      setError('');
    }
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
    if (!on) stopChime();
  }, []);

  const reload = useCallback(async () => {
    const load = loadRef.current;
    if (load.busy) { load.again = true; return; }
    const mine = tokenRef.current;
    // During a PIN switch the next person's token is set first: not ours to use.
    if (gone.current || !mine || api.token !== mine) return;
    load.busy = true;
    load.again = false;
    const version = versionRef.current;
    try {
      const res = await api.getNotifications({ unread_only: 1, limit: 100 });
      if (gone.current || tokenRef.current !== mine) return;
      const data = res.data || {};
      setSound(data.urgent_alert_sound !== false);
      if (versionRef.current !== version) {
        // Something arrived or was answered meanwhile: this answer is old.
        load.again = true;
      } else {
        const now = Date.now();
        const first = !load.loaded;
        load.loaded = true;
        // At sign-in only fresh alerts sound; later, whatever was missed does.
        apply(fromServer(data.notifications, now), (a) => first && !isFresh(a, now));
      }
    } catch (e) {
      // Keep what is shown; the next reload is at most a minute away.
    } finally {
      load.busy = false;
      if (load.again && !gone.current) reload();
    }
  }, [apply, setSound]);

  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      stopChime();
    };
  }, []);

  useEffect(() => {
    if (!active) return undefined;
    return subscribeNotifications((msg) => {
      if (!msg || gone.current) return;
      if (msg.refresh) reload();
      else if (msg.cleared) changed(clearKey(listRef.current, msg.cleared));
      else if (msg.id) changed(addAlert(listRef.current, msg), (a) => a.id === Number(msg.id) && msg.chime === false);
    });
  }, [active, subscribeNotifications, changed, reload]);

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

  // Marks these answered for the whole shop. On a failure they stay.
  const savingRef = useRef(false);
  const markSeen = useCallback(async (alerts) => {
    if (savingRef.current || gone.current || alerts.length === 0) return;
    savingRef.current = true;
    setSaving(true);
    setError('');
    const ok = await Promise.all(alerts.map((a) => api.markNotificationRead(a.id).then(() => true, (e) => !!e && e.status === 404)));
    savingRef.current = false;
    if (gone.current) return;
    let next = listRef.current;
    alerts.forEach((a, i) => { if (ok[i]) next = clearKey(next, alertKeyOf(a)); });
    changed(next);
    setSaving(false);
    if (ok.includes(false) && next.length > 0) setError("Couldn't save. Tap Seen again.");
  }, [changed]);

  const value = useMemo(() => ({ list, active, soundOn, saving, error, markSeen }), [list, active, soundOn, saving, error, markSeen]);
  return <AlertContext.Provider value={value}>{children}</AlertContext.Provider>;
}

export function useAlerts() {
  return useContext(AlertContext);
}
