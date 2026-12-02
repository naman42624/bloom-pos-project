// Pure rules for phone push. No React, no api, no phone in here.
import { alertKeyOf, parseData } from './alertRules';

// Helpers may not call the register route.
export function wantsPush(role) {
  return !!role && role !== 'helper';
}

// The phone's own question is asked once, and not over the lock screen.
export function shouldAsk({ granted, canAskAgain, asked, locked }) {
  return !granted && !!canAskAgain && !asked && !locked;
}

// Should the phone itself show and sound a push that arrives while the app is
// open? now: { userId, connected, keys } (keys = alerts already in the banner).
export function shouldShowSystem(data, now) {
  if (data.userId != null && Number(data.userId) !== Number(now.userId)) return false;
  if (data.priority !== 'urgent') return true;
  if (now.connected) return false; // the banner and the chime have it
  return !now.keys.includes(alertKeyOf({ alert_key: data.alert_key, id: data.notificationId }));
}

function readTap(response) {
  const request = response && response.notification && response.notification.request;
  if (!request || !request.identifier) return null;
  const data = parseData(request.content && request.content.data);
  if (data.userId == null) return null; // whose it is is not known
  return { id: request.identifier, userId: Number(data.userId), data };
}

/**
 * Keeps the last tap until it can be opened, and opens it once.
 * state(): { userId, locked, ready }; a tap for someone else is dropped once
 * somebody is signed in and the screen is not locked.
 * readDone() / saveDone(id): the last tap handled, kept across app starts.
 */
export function makeTapHolder({ state, open, readDone, saveDone }) {
  let held = null;
  let last = null;

  function flush() {
    if (!held) return;
    const now = state();
    if (now.userId == null || now.locked) return;
    if (Number(now.userId) !== held.userId) { held = null; return; }
    if (!now.ready) return;
    const tap = held;
    held = null;
    open(tap);
  }

  async function take(response) {
    const tap = readTap(response);
    if (!tap || tap.id === last) return;
    last = tap.id;
    let done = null;
    try { done = await readDone(); } catch { /* not readable: treat as new */ }
    if (done === tap.id || last !== tap.id) return;
    held = tap;
    saveDone(tap.id);
    flush();
  }

  return { take, flush };
}

/**
 * Saves and removes this phone's token on the server, strictly one at a time
 * and each with its own session, so one person's late request can never undo
 * the next person's. A request with no answer in limitMs is given up.
 */
export function makePushLine({ register, unregister, limitMs = 10000, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let current = null; // the session signed in now
  let ended = null; // the session last logged out
  let saved = null; // { token, session } the server has, or may have
  let sure = false;
  let tail = Promise.resolve();

  // true = done, false = failed or given up. Never throws.
  const send = (fn, token, session) => new Promise((resolve) => {
    const timer = setTimer(() => resolve(false), limitMs);
    const end = (ok) => { clearTimer(timer); resolve(ok); };
    try { Promise.resolve(fn(token, session)).then(() => end(true), () => end(false)); } catch { end(false); }
  });
  const queue = (job) => { tail = tail.then(job, job); return tail; };

  function signIn(session) {
    if (session && session !== ended) current = session;
  }

  function add(token, session) {
    return queue(async () => {
      if (session !== current) return;
      if (sure && saved.token === token && saved.session === session) return;
      saved = { token, session };
      sure = false;
      sure = await send(register, token, session);
    });
  }

  // Resolves when removed, or after waitMs (the removal still goes on).
  function leave(waitMs) {
    if (current) ended = current;
    current = null;
    const removal = queue(async () => {
      const was = saved;
      saved = null;
      sure = false;
      if (was) await send(unregister, was.token, was.session);
    });
    return new Promise((resolve) => {
      const timer = setTimer(resolve, waitMs);
      removal.then(() => { clearTimer(timer); resolve(); });
    });
  }

  return { signIn, add, leave };
}
