// Pure rules for the live-refresh hook. No React in here.
// state: { focused, enabled, stale, kinds }. Returns { state, reload }
// where reload is 'now', 'debounced' or null.
export const DEBOUNCE_MS = 800;
export const SAFETY_MS = 60000;

export function liveStep(state, event) {
  const ev = typeof event === 'string' ? { type: event } : event;
  const live = state.focused && state.enabled;
  const stale = (v) => ({ state: { ...state, stale: v }, reload: null });

  switch (ev.type) {
    case 'change': {
      const kinds = ev.kinds || [];
      if (!(state.kinds || []).some((k) => kinds.includes(k))) return { state, reload: null };
      if (live) return { state, reload: 'debounced' };
      return stale(true);
    }
    case 'reconnect':
    case 'visible':
    case 'tick':
      if (live) return { state: { ...state, stale: false }, reload: 'now' };
      return stale(true);
    case 'focus': {
      const next = { ...state, focused: true };
      if (next.stale && next.enabled) return { state: { ...next, stale: false }, reload: 'now' };
      return { state: next, reload: null };
    }
    case 'blur':
      return { state: { ...state, focused: false }, reload: null };
    case 'enable': {
      const next = { ...state, enabled: true };
      if (next.focused && next.stale) return { state: { ...next, stale: false }, reload: 'now' };
      return { state: next, reload: null };
    }
    case 'disable':
      return { state: { ...state, enabled: false }, reload: null };
    default:
      return { state, reload: null };
  }
}

// Wait before trying a refused socket again: 2, 5, 15, 30, then every 60 s.
const SOCKET_RETRY_MS = [2000, 5000, 15000, 30000, 60000];
export function socketRetryDelay(attempt) {
  const i = Math.max(0, Math.floor(Number(attempt) || 0));
  return SOCKET_RETRY_MS[Math.min(i, SOCKET_RETRY_MS.length - 1)];
}

// Trailing debounce with injectable timers so it can be tested with fake ones.
export function makeDebouncer(ms, setT, clearT) {
  let handle = null;
  return {
    schedule(fn) {
      if (handle !== null) clearT(handle);
      handle = setT(() => { handle = null; fn(); }, ms);
    },
    pending() {
      return handle !== null;
    },
    cancel() {
      if (handle !== null) { clearT(handle); handle = null; }
    },
  };
}
