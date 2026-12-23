// Role lists for the photo gallery. Exported once, used by every gallery route.
const { openClockIn } = require('./open-clock-in');
const { cachedSetting } = require('./settings-cache');
const GALLERY_BROWSE = ['owner', 'manager', 'employee', 'counter_staff', 'florist_staff'];
// Show customer, share, links, upload, price guide, use in an order.
const GALLERY_SELL = ['owner', 'manager', 'employee', 'counter_staff'];
// Tag, group, price guide edit, archive, near-duplicate choices, switch off any link.
const GALLERY_EDIT = ['owner', 'manager'];

function canSeePrice(role) {
  return GALLERY_SELL.includes(role);
}

// ---- Who may see the gallery right now (spec 2026-12-23 §4.7, §10 item 2) ----
// The owner always. Everyone else only when the owner ticked their role in
// "Who can see the gallery" (setting gallery_roles). Counter staff, employees
// and florists also need to be clocked in: an open clock-in started in the
// last 24 hours, so a late night past midnight keeps working. Managers need
// no clock-in. The role lists above stay the maximum; the ticks only narrow them.
const CLOCK_IN_ROLES = ['counter_staff', 'employee', 'florist_staff'];
const DEFAULT_GALLERY_ROLES = 'manager,counter_staff,employee';
const MSG_NOT_GALLERY = "You can't open the gallery.";
const MSG_ROLE_OFF = "The owner hasn't turned on the gallery for your role.";
const MSG_CLOCK_IN = 'Clock in to see the gallery.';

async function galleryRoles(db) {
  const roles = await cachedSetting('gallery_roles', async () => {
    const row = await db.prepare("SELECT value FROM settings WHERE key = 'gallery_roles'").get();
    const raw = row && row.value != null ? row.value : DEFAULT_GALLERY_ROLES;
    return String(raw).split(',').map((r) => r.trim()).filter(Boolean);
  });
  return [...roles];
}

// req is accepted for the shape of the interface; the shift gate in
// authenticate has already run for a signed-in request.
async function galleryAllowed(db, user, _req) {
  if (!user) return { ok: false, status: 401, code: 'GALLERY_NOT_ALLOWED', message: MSG_NOT_GALLERY };
  if (user.role === 'owner') return { ok: true };
  if (!GALLERY_BROWSE.includes(user.role)) return { ok: false, status: 403, code: 'GALLERY_NOT_ALLOWED', message: MSG_NOT_GALLERY };
  if (!(await galleryRoles(db)).includes(user.role)) {
    return { ok: false, status: 403, code: 'GALLERY_ROLE_OFF', message: MSG_ROLE_OFF };
  }
  if (CLOCK_IN_ROLES.includes(user.role) && !(await openClockIn(db, user.id))) {
    return { ok: false, status: 403, code: 'GALLERY_CLOCK_IN', message: MSG_CLOCK_IN };
  }
  return { ok: true };
}

// Express middleware for the gallery router (after authenticate).
function requireGallery(getDb) {
  return async (req, res, next) => {
    try {
      const r = await galleryAllowed(await getDb(), req.user, req);
      if (r.ok) return next();
      return res.status(r.status).json({ success: false, code: r.code, message: r.message });
    } catch (err) {
      return next(err);
    }
  };
}

// ---- View log (spec §4.7) ----
// screenshot: the iPhone app saw a screenshot while a design was open.
// link: the design was put in a customer link.
const VIEW_ACTIONS = ['open', 'share', 'show_customer', 'original', 'screenshot', 'link'];
const OPEN_REPEAT_MINUTES = 10;
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

// One row per view. Repeated opens of the same design by the same person
// within 10 minutes count once. Never throws: a log failure must not stop
// anyone seeing a picture.
async function logView(db, { userId, designId, mediaId = null, action, deviceId = null }) {
  try {
    if (!userId || !designId || !VIEW_ACTIONS.includes(action)) return false;
    const dev = deviceId && DEVICE_ID_RE.test(String(deviceId)) ? String(deviceId) : null;
    if (action === 'open') {
      const r = await db.prepare(`
        INSERT INTO gallery_view_log (user_id, design_id, media_id, action, device_id)
        SELECT ?, ?, ?, 'open', ?
        WHERE NOT EXISTS (
          SELECT 1 FROM gallery_view_log
          WHERE user_id = ? AND design_id = ? AND action = 'open'
            AND created_at > CURRENT_TIMESTAMP - (CAST(? AS integer) * INTERVAL '1 minute')
        )
      `).run(userId, designId, mediaId, dev, userId, designId, OPEN_REPEAT_MINUTES);
      return !!(r && r.changes);
    }
    await db.prepare(
      'INSERT INTO gallery_view_log (user_id, design_id, media_id, action, device_id) VALUES (?, ?, ?, ?, ?)'
    ).run(userId, designId, mediaId, action, dev);
    return true;
  } catch (_e) {
    return false;
  }
}

// One row per design for the same action (a customer link of up to 200
// designs), in one statement. Never throws, like logView.
async function logViews(db, { userId, designIds, action, deviceId = null }) {
  try {
    const ids = [...new Set((designIds || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];
    if (!userId || !ids.length || action === 'open' || !VIEW_ACTIONS.includes(action)) return false;
    const dev = deviceId && DEVICE_ID_RE.test(String(deviceId)) ? String(deviceId) : null;
    await db.prepare(`
      INSERT INTO gallery_view_log (user_id, design_id, action, device_id)
      SELECT ?, x.id, ?, ? FROM unnest(CAST(? AS int[])) AS x(id)
    `).run(userId, action, dev, `{${ids.join(',')}}`);
    return true;
  } catch (_e) {
    return false;
  }
}

module.exports = {
  GALLERY_BROWSE,
  GALLERY_SELL,
  GALLERY_EDIT,
  CLOCK_IN_ROLES,
  VIEW_ACTIONS,
  canSeePrice,
  galleryRoles,
  galleryAllowed,
  requireGallery,
  logView,
  logViews,
};
