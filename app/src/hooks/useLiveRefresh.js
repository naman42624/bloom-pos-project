import { useEffect, useRef } from 'react';
import { AppState, Platform } from 'react-native';
import { useIsFocused } from '@react-navigation/native';
import { useLive } from '../context/LiveContext';
import { liveStep, makeDebouncer, DEBOUNCE_MS, SAFETY_MS } from '../utils/liveRefreshRules';

// Calls `reload` when the server says one of `kinds` changed, and as a safety net
// on reconnect, tab/app coming back, and every 60 s while the screen is focused.
// `reload` must be a quiet reload (no full-screen spinner); that is the screen's job.
export default function useLiveRefresh(kinds, reload, { enabled = true } = {}) {
  const { subscribe, reconnectCount } = useLive();
  const focused = useIsFocused();
  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  const stateRef = useRef({ focused, enabled, stale: false, kinds });
  stateRef.current.kinds = kinds;
  const debRef = useRef(null);
  if (!debRef.current) debRef.current = makeDebouncer(DEBOUNCE_MS, setTimeout, clearTimeout);
  const kindsKey = (kinds || []).join(',');

  const dispatchRef = useRef(null);
  dispatchRef.current = (event) => {
    const out = liveStep(stateRef.current, event);
    stateRef.current = out.state;
    if (out.reload === 'now') {
      debRef.current.cancel();
      reloadRef.current && reloadRef.current();
    } else if (out.reload === 'debounced') {
      debRef.current.schedule(() => {
        const st = stateRef.current;
        if (st.focused && st.enabled) reloadRef.current && reloadRef.current();
        else stateRef.current = { ...st, stale: true };
      });
    }
  };
  const dispatch = (e) => {
    const type = typeof e === 'string' ? e : e.type;
    // A reload waiting on the debounce must not fire once the screen is blurred or disabled.
    if ((type === 'blur' || type === 'disable') && debRef.current.pending()) {
      debRef.current.cancel();
      stateRef.current = { ...stateRef.current, stale: true };
    }
    dispatchRef.current(e);
  };

  // focus / blur / enabled changes (skip the very first run: the screen loads itself)
  const first = useRef(true);
  const prev = useRef({ focused, enabled });
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    const p = prev.current;
    prev.current = { focused, enabled };
    if (p.focused !== focused) dispatch(focused ? 'focus' : 'blur');
    if (p.enabled !== enabled) dispatch(enabled ? 'enable' : 'disable');
  }, [focused, enabled]); // eslint-disable-line react-hooks/exhaustive-deps

  // server change messages
  useEffect(() => subscribe((msg) => dispatch({ type: 'change', kinds: (msg && msg.kinds) || [] })),
    [subscribe, kindsKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // socket reconnect
  const lastReconnect = useRef(reconnectCount);
  useEffect(() => {
    if (lastReconnect.current !== reconnectCount) {
      lastReconnect.current = reconnectCount;
      dispatch('reconnect');
    }
  }, [reconnectCount]); // eslint-disable-line react-hooks/exhaustive-deps

  // web tab visible / native app foreground
  useEffect(() => {
    if (Platform.OS === 'web') {
      if (typeof document === 'undefined') return undefined;
      const onVis = () => { if (document.visibilityState === 'visible') dispatch('visible'); };
      document.addEventListener('visibilitychange', onVis);
      return () => document.removeEventListener('visibilitychange', onVis);
    }
    const sub = AppState.addEventListener('change', (s) => { if (s === 'active') dispatch('visible'); });
    return () => sub.remove();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // safety refresh every 60 s while focused
  useEffect(() => {
    if (!focused) return undefined;
    const t = setInterval(() => dispatch('tick'), SAFETY_MS);
    return () => clearInterval(t);
  }, [focused]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => () => debRef.current.cancel(), []);
}
