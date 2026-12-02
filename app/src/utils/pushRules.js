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

// The alerts a push stands for: several when deliveries are given together.
export function pushKeys(data) {
  let keys = data.alert_keys;
  if (typeof keys === 'string') {
    try { keys = JSON.parse(keys); } catch { keys = null; }
  }
  if (Array.isArray(keys) && keys.length > 0) return keys.map(String);
  if (!data.alert_key && !data.notificationId) return [];
  return [alertKeyOf({ alert_key: data.alert_key, id: data.notificationId })];
}

// Fails if the promise has not ended in ms.
export function withLimit(promise, ms, setTimer = setTimeout, clearTimer = clearTimeout) {
  return new Promise((resolve, reject) => {
    const timer = setTimer(() => reject(new Error('no answer in time')), ms);
    promise.then(
      (v) => { clearTimer(timer); resolve(v); },
      (e) => { clearTimer(timer); reject(e); }
    );
  });
}

// One sync at a time per sign-in. One asked for meanwhile runs after it with
// the newest facts (locked or not), so nothing asked for is lost.
export function makeSyncRunner(run) {
  const busy = new Map(); // token -> { next, done }
  return (args) => {
    const at = busy.get(args.token);
    if (at) { at.next = args; return at.done; }
    const job = { next: args, done: null };
    busy.set(args.token, job);
    job.done = (async () => {
      let ok = true;
      try {
        while (job.next) {
          const mine = job.next;
          job.next = null;
          ok = await run(mine);
        }
      } finally { busy.delete(args.token); }
      return ok;
    })();
    return job.done;
  };
}

// Should the phone itself show and sound a push that arrives while the app is
// open? now: { userId, connected, keys } (keys = alerts already in the banner).
export function shouldShowSystem(data, now) {
  if (data.toUserId != null && Number(data.toUserId) !== Number(now.userId)) return false;
  if (data.priority !== 'urgent') return true;
  if (now.connected) return false; // the banner and the chime have it
  const keys = pushKeys(data);
  return keys.length === 0 || !keys.every((k) => now.keys.includes(k));
}

function readTap(response) {
  const request = response && response.notification && response.notification.request;
  if (!request || !request.identifier) return null;
  const data = parseData(request.content && request.content.data);
  if (data.toUserId == null) return null; // whose it is is not known
  return { id: request.identifier, userId: Number(data.toUserId), data };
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
 * Saves (register), removes (unregister: the person's own, at logout) or frees
 * (release: from everyone else, for someone who gets no pushes) this phone's token on the server, strictly one at a time
 * and each with its own session, so one person's late request can never undo
 * the next person's. A request with no answer in limitMs is given up.
 */
export function makePushLine({ register, unregister, release, limitMs = 10000, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let current = null; // the session signed in now
  let ended = null; // the session last logged out
  let saved = null; // { token, session, how } last asked of the server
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

  // how: 'register' or 'release'. False = try again later.
  function add(token, session, how = 'register') {
    return queue(async () => {
      if (session !== current) return true; // someone else's turn now
      if (sure && saved.token === token && saved.session === session && saved.how === how) return true;
      saved = { token, session, how };
      sure = false;
      sure = await send(how === 'release' ? release : register, token, session);
      return sure;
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
      if (was && was.how === 'register') await send(unregister, was.token, was.session);
    });
    return new Promise((resolve) => {
      const timer = setTimer(resolve, waitMs);
      removal.then(() => { clearTimer(timer); resolve(); });
    });
  }

  return { signIn, add, leave };
}
