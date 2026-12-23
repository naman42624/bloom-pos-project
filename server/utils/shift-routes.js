// Off-shift allowlist (spec 4.5, 9.3). When the shift pass is required, a
// counter staff member, employee or florist who is not on shift reaches only
// these routes; everything else answers 403 OFF_SHIFT / OFF_WIFI. Same shape
// as helper-routes.js. Nothing here may carry order, sale, customer or
// gallery details.

// [method, pattern on the full path (req.baseUrl + req.path), why, optional
// extra test on the request]
const OFF_SHIFT_ROUTES = [
  ['GET', /^\/api\/auth\/me\/?$/, 'session check on app start'],
  ['GET', /^\/api\/shift\/status\/?$/, 'which card to show'],
  ['POST', /^\/api\/shift\/start\/?$/, 'Start shift scan'],
  ['POST', /^\/api\/shift\/leave\/?$/, 'log out ends the pass on this phone'],
  ['GET', /^\/api\/shift\/ping\/?$/, 'shop device keep-alive'],
  // Own record only: clocking someone else out needs to be on shift.
  ['POST', /^\/api\/attendance\/clock-out\/?$/, 'clock out from anywhere',
    (req) => !req.body || req.body.user_id === undefined || req.body.user_id === null || req.body.user_id === ''
      || Number(req.body.user_id) === Number(req.user && req.user.id)],
  ['GET', /^\/api\/attendance\/today\/?$/, 'own attendance today (always own)'],
  ['GET', /^\/api\/attendance\/?$/, 'own attendance history (gated roles see only their own)'],
  ['GET', /^\/api\/attendance\/outdoor-duty\/?$/, 'own outdoor duty (gated roles see only their own)'],
  ['GET', /^\/api\/locations\/?$/, 'My attendance shop list (only their own linked shops, no sales)'],
  ['GET', /^\/api\/staff\/shifts\/?$/, 'own shift start on My attendance (gated roles see only their own)'],
  ['POST', /^\/api\/staff\/geofence-event\/?$/, 'leaving the shop, auto clock-out'],
  ['GET', /^\/api\/pay\/mine\/?$/, 'My pay'],
  ['GET', /^\/api\/staff-money\/mine\/?$/, 'own advances and shopping money'],
  ['POST', /^\/api\/notifications\/register-token\/?$/, 'phone alerts'],
  ['POST', /^\/api\/notifications\/release-token\/?$/, 'stop phone alerts on log out'],
  ['GET', /^\/api\/settings\/shop-info\/?$/, 'shop name on the cards'],
];

function isOffShiftAllowed(method, fullPath, req) {
  const m = String(method || '').toUpperCase();
  const p = String(fullPath || '');
  return OFF_SHIFT_ROUTES.some(([routeMethod, pattern, , extra]) => (
    routeMethod === m && pattern.test(p) && (!extra || (!!req && extra(req)))
  ));
}

module.exports = { OFF_SHIFT_ROUTES, isOffShiftAllowed };
