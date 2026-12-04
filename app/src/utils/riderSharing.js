// Rules for a rider's location sharing. Pure: no expo, no network, so plain node can test them.

// Sharing is for delivery riders only. Anyone else (or nobody signed in) means stop.
export function shouldRunForUser(user) {
  return !!user && user.role === 'delivery_partner';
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
// readToken() -> token or null; post(token, body) -> { status, body }; stop() ends sharing.
export function createLocationTaskHandler({ readToken, post, stop, log = () => {} }) {
  let state = { sawActive: false };
  return async ({ data, error } = {}) => {
    if (error) { log('Location task error', error?.message || error); return; }
    const locations = data && data.locations;
    if (!locations || !locations.length) return;
    const latest = locations[locations.length - 1];

    let token = null;
    try { token = await readToken(); } catch (e) { token = null; }
    if (!token) { await stop(); return; }

    let res;
    try {
      res = await post(token, bodyFromLocation(latest));
    } catch (e) {
      log('Location not sent', e?.message || e); // network trouble: keep sharing, drop this one
      return;
    }
    const status = res && res.status;
    if (status === 401 || status === 403) { await stop(); return; }
    if (!(status >= 200 && status < 300)) { log('Location not saved', status); return; }

    const decision = shouldStopSharing(state, res.body);
    state = decision.state;
    if (decision.stop) await stop();
  };
}
