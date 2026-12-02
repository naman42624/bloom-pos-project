// When alert requests may run and which answers count. Pure: no React, no api.

export const REQUEST_LIMIT_MS = 15000;

// Signed out or no longer allowed: the alerts are not this person's to see.
export function accessEnded(err) {
  return !!err && (err.status === 401 || err.status === 403);
}

// Failed "Seen" keys that are still on the list.
export function keepFailed(failed, listKeys) {
  const next = failed.filter((k) => listKeys.includes(k));
  return next.length === failed.length ? failed : next;
}

/**
 * One reload at a time. One asked for meanwhile runs after it.
 * session(): who is asking (null = nobody); an answer for another one is dropped.
 * version(): goes up on local changes; an answer from before one is not fresh,
 * and the list is asked for again.
 * A request with no answer in limitMs is given up; its late answer is ignored.
 */
export function makeReloadGate({ fetchList, session, version, onAnswer, onFail, limitMs = REQUEST_LIMIT_MS, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let current = 0; // number of the load in flight, 0 = none
  let last = 0;
  let again = false;
  let stopped = false;
  let timer = null;

  function reload() {
    if (stopped) return;
    if (current) { again = true; return; }
    const mine = session();
    if (mine === null) return;
    last += 1;
    const load = last;
    const before = version();
    current = load;
    again = false;

    const finish = (report) => {
      if (stopped || current !== load) return;
      clearTimer(timer);
      current = 0;
      if (session() === mine) report();
      if (again) reload();
    };
    timer = setTimer(() => finish(() => onFail({ status: 0, timedOut: true })), limitMs);
    let request;
    try { request = Promise.resolve(fetchList()); } catch (err) { request = Promise.reject(err); }
    request.then(
      (res) => finish(() => {
        const fresh = version() === before;
        if (!fresh) again = true;
        onAnswer(res, fresh);
      }),
      (err) => finish(() => onFail(err))
    );
  }

  function stop() {
    stopped = true;
    current = 0;
    again = false;
    clearTimer(timer);
  }

  return { reload, stop };
}

/**
 * Saves "seen", one group at a time; a group added meanwhile is saved next.
 * mark(alert) returns a promise. A 404 counts as saved: the row is gone.
 * No answer in limitMs counts as failed.
 */
export function makeSeenQueue({ mark, onBusy, onDone, limitMs = REQUEST_LIMIT_MS, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let busy = false;
  let stopped = false;
  let waiting = [];

  const save = (alert) => new Promise((resolve) => {
    const timer = setTimer(() => resolve(false), limitMs);
    const end = (ok) => { clearTimer(timer); resolve(ok); };
    mark(alert).then(() => end(true), (err) => end(!!err && err.status === 404));
  });

  async function run(alerts) {
    const results = await Promise.all(alerts.map(save));
    if (stopped) return;
    const ok = alerts.filter((a, i) => results[i]);
    waiting = waiting.filter((w) => !ok.some((a) => a.id === w.id));
    const next = waiting;
    waiting = [];
    if (next.length === 0) { busy = false; onBusy(false); }
    onDone(ok, alerts.filter((a, i) => !results[i]));
    if (next.length > 0) run(next);
  }

  function add(alerts) {
    if (stopped || alerts.length === 0) return;
    if (busy) {
      waiting = waiting.concat(alerts.filter((a) => !waiting.some((w) => w.id === a.id)));
      return;
    }
    busy = true;
    onBusy(true);
    run(alerts);
  }

  return { add, stop: () => { stopped = true; waiting = []; } };
}
