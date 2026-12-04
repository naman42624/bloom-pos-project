// Rules for a rider's location sharing. Pure: no expo, no network, so plain node can test them.

// Sharing is for delivery riders only. Anyone else (or nobody signed in) means stop.
export function shouldRunForUser(user) {
  return !!user && user.role === 'delivery_partner';
}

// The person who started sharing must still be the one signed in, and still a rider.
// Anything else (someone else, nobody, no saved sharer) means stop.
export function sharingPersonMatches(sharingUserId, user) {
  if (sharingUserId === null || sharingUserId === undefined || sharingUserId === '') return false;
  if (!shouldRunForUser(user)) return false;
  return String(user.id) === String(sharingUserId);
}

// Stop only when the server says 0 deliveries are out after an earlier answer said some were.
// A missing or odd field never stops sharing.
export function shouldStopSharing(state, answer) {
  const sawActive = !!(state && state.sawActive);
  const n = answer ? answer.active_deliveries : undefined;
  if (typeof n !== 'number' || !Number.isFinite(n)) return { stop: false, state: { sawActive } };
  if (n > 0) return { stop: false, state: { sawActive: true } };
  return { stop: sawActive, state: { sawActive } };
}

function bodyFromLocation(location) {
  const c = (location && location.coords) || {};
  return {
    latitude: c.latitude,
    longitude: c.longitude,
    accuracy: c.accuracy ?? null,
    speed: c.speed ?? null,
    heading: c.heading ?? null,
    battery_level: null,
    is_moving: (c.speed || 0) > 0.5 ? 1 : 0,
  };
}

// The handler the location task runs for each batch of positions.
// readToken() -> token or null; readSharingUserId() -> id saved when sharing started;
// readSignedInUser() -> the signed-in user the app keeps on the phone;
// post(token, body) -> { status, body }; stop() ends sharing.
// readSawActive() / writeSawActive(bool) keep "a delivery was out this run" on the phone,
// so a restarted service (Android may kill and restart it) still stops at 0. Optional.
// handler.reset() starts a fresh run (await it on every Start); a stop also resets it.
export function createLocationTaskHandler({
  readToken, readSharingUserId, readSignedInUser, post, stop, log = () => {},
  readSawActive = async () => false, writeSawActive = async () => {},
}) {
  let state = { sawActive: false };
  const reset = async () => {
    state = { sawActive: false };
    try { await writeSawActive(false); } catch (e) { log('Sharing state not cleared', e?.message || e); }
  };
  const stopRun = async () => { await reset(); await stop(); };

  const handler = async ({ data, error } = {}) => {
    if (error) { log('Location task error', error?.message || error); return; }
    const locations = data && data.locations;
    if (!locations || !locations.length) return;
    const latest = locations[locations.length - 1];

    let sharingId = null;
    let signedIn = null;
    try { sharingId = await readSharingUserId(); } catch (e) { sharingId = null; }
    try { signedIn = await readSignedInUser(); } catch (e) { signedIn = null; }
    if (!sharingPersonMatches(sharingId, signedIn)) { await stopRun(); return; }

    let token = null;
    try { token = await readToken(); } catch (e) { token = null; }
    if (!token) { await stopRun(); return; }

    let res;
    try {
      res = await post(token, bodyFromLocation(latest));
    } catch (e) {
      log('Location not sent', e?.message || e); // network trouble: keep sharing, drop this one
      return;
    }
    const status = res && res.status;
    if (status === 401 || status === 403) { await stopRun(); return; }
    if (!(status >= 200 && status < 300)) { log('Location not saved', status); return; }

    if (!state.sawActive) {
      let saved = false;
      try { saved = !!(await readSawActive()); } catch (e) { saved = false; }
      if (saved) state = { sawActive: true };
    }
    const decision = shouldStopSharing(state, res.body);
    const flipped = decision.state.sawActive && !state.sawActive;
    state = decision.state;
    if (decision.stop) { await stopRun(); return; }
    if (flipped) {
      try { await writeSawActive(true); } catch (e) { log('Sharing state not saved', e?.message || e); }
    }
  };
  handler.reset = reset;
  return handler;
}
