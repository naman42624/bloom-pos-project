// GET /api/gallery/file/:mediaId/:size?u&e&s  and
// GET /api/gallery/owner-file/:u/:e/:s/:kind/:name
//
// The only way staff and the owner get gallery files (spec 2026-12-23 §4.7,
// §9 items 1, 7, 8). No sign-in header (an <img> tag cannot send one): the
// signed link says who it was made for, and that person is checked again
// here — still there, still active, still allowed to see this.
// The owner gets the clean files. Staff get a copy with the logo watermark
// (whatever the customer on/off switch says) and their own name and the day
// stamped on it; customer copies follow the switch. Videos carry the logo
// only (no name stamp). When the copy cannot be made the answer is 404,
// never the clean file.
const express = require('express');
const path = require('path');
const fs = require('fs');
const router = express.Router();
const { getDb } = require('../config/database-async');
const { GALLERY_BROWSE, GALLERY_SELL, galleryAllowed, logView } = require('../utils/gallery-access');
const { verifyFileSig, verifyOwnerFile } = require('../utils/gallery-signed');
const { STAFF_ROLES } = require('../utils/live');
const { todayStr } = require('../utils/time');
const gm = require('../utils/gallery-media');

const LINK_ENDED = 'This picture link has ended. Go back and open the picture again.';
const NOT_ALLOWED = "You can't open this picture.";

const refuse = (res, status, message) => res.status(status).json({ success: false, message });

// Who may open each size at all.
const SIZE_ROLES = {
  thumb: GALLERY_BROWSE,
  display: GALLERY_BROWSE,
  video: GALLERY_BROWSE,
  original: ['owner'],
  share: GALLERY_SELL,
  customer_thumb: GALLERY_SELL,
  customer_display: GALLERY_SELL,
  customer_video: GALLERY_SELL,
  share_video: GALLERY_SELL,
  // An order line picture: anyone who can see the order (riders too, and a
  // customer looking at their own order). Non-owners get the watermarked copy.
  line: [...STAFF_ROLES, 'customer'],
};

// The gallery rule for the person a link was made for, checked again when
// the file is served (owner's role ticks and the clock-in rule). Order line
// pictures are not gallery browsing, so they skip it.
// Returns { ok:true } or { ok:false, status, message }.
async function galleryFileAllowed(db, user, size) {
  if (size === 'line') return { ok: true };
  return galleryAllowed(db, user, null);
}

// Sizes that get the viewer stamp for staff. Customer sizes do not.
const STAMPED_SIZES = ['thumb', 'display', 'line'];

async function signer(db, userId) {
  const user = await db.prepare('SELECT id, name, role, is_active FROM users WHERE id = ?').get(userId);
  if (!user || !user.is_active) return null;
  return user;
}

function sendGalleryFile(res, rel) {
  if (!rel || !/^gallery\//.test(rel)) return refuse(res, 404, 'Not found');
  const abs = gm.absOf(rel);
  if (!abs.startsWith(gm.GALLERY_DIR + path.sep) || !fs.existsSync(abs)) return refuse(res, 404, 'Not found');
  res.set('Cache-Control', 'private, max-age=600');
  // root: the dotfile rule then looks only at the part inside the gallery folder.
  return res.sendFile(path.relative(gm.GALLERY_DIR, abs), { root: gm.GALLERY_DIR, dotfiles: 'deny' }, (err) => {
    if (err && !res.headersSent) refuse(res, 404, 'Not found');
  });
}

// The stored file this person gets for this size, or null.
// The watermark on/off switch only changes what the owner gets for a
// customer (customer_* and share_video, share). Anything signed for anyone else always
// carries the logo.
async function fileFor(db, media, size, user) {
  const owner = user.role === 'owner';
  const video = media.kind === 'video';
  const cleanDisplay = video ? (media.poster_path || media.display_path) : media.display_path;
  if (size === 'original') return video ? media.video_path : media.hq_path;
  if (owner && STAMPED_SIZES.includes(size)) {
    return size === 'thumb' ? (media.thumb_path || media.display_path) : media.display_path;
  }
  const s = await gm.watermarkSettings(db);
  if (size === 'video' || size === 'customer_video' || size === 'share_video') {
    if (!video) return null;
    // Clean only for the owner: in the app always, for a customer when the
    // switch is off. No copy yet means not found.
    const clean = owner && (size === 'video' || !s.on);
    return clean ? media.video_path : gm.readyVideoCopy(db, media, s);
  }
  if (size === 'share') {
    if (video) return null;
    if (owner) return media.share_path;
    // A staff link must never serve a plain copy the owner made with the switch off.
    const d = await db.prepare('SELECT code FROM gallery_designs WHERE id = ?').get(media.design_id);
    return d ? gm.ensureShareCopy(db, media, d.code, s, false) : null;
  }
  // Staff (managers and riders too): logo always on, plus their name and the day.
  // A customer opening their own order line gets the customer copy.
  if (STAMPED_SIZES.includes(size) && user.role !== 'customer') {
    return gm.stampedCopy(media, size, user, todayStr(), s);
  }
  // The owner's own customer copy with the switch off: the plain picture.
  if (owner && !s.on) return size === 'customer_thumb' ? (media.thumb_path || cleanDisplay) : cleanDisplay;
  // Customer copies: the logo copy.
  const wm = await gm.ensureMediaWatermarks(db, media, s);
  if (!wm) return null;
  return (size === 'thumb' || size === 'customer_thumb') ? wm.wm_thumb_path : wm.wm_display_path;
}

router.get('/file/:mediaId/:size', async (req, res, next) => {
  try {
    // Route params win over anything with the same name in the query.
    const q = req.query || {};
    const sig = verifyFileSig({ u: q.u, e: q.e, s: q.s, mediaId: req.params.mediaId, size: req.params.size });
    if (!sig) return refuse(res, 403, LINK_ENDED);
    const db = await getDb();
    const user = await signer(db, sig.userId);
    if (!user || !SIZE_ROLES[sig.size].includes(user.role)) return refuse(res, 403, NOT_ALLOWED);
    const allowed = await galleryFileAllowed(db, user, sig.size);
    if (!allowed.ok) return refuse(res, 403, allowed.message || NOT_ALLOWED);
    const media = await db.prepare(
      `SELECT m.* FROM gallery_media m JOIN gallery_designs d ON d.id = m.design_id
        WHERE m.id = ? AND d.deleted_at IS NULL`
    ).get(sig.mediaId);
    if (!media) return refuse(res, 404, 'Not found');
    const rel = await fileFor(db, media, sig.size, user);
    if (rel && sig.size === 'original') {
      await logView(db, { userId: user.id, designId: media.design_id, mediaId: media.id, action: 'original' });
    }
    return sendGalleryFile(res, rel);
  } catch (err) {
    return next(err);
  }
});

// The watermark logo and the watermark preview, for the owner's settings screen.
router.get('/owner-file/:u/:e/:s/:kind/:name', async (req, res, next) => {
  try {
    const ok = verifyOwnerFile(req.params);
    if (!ok) return refuse(res, 403, LINK_ENDED);
    const db = await getDb();
    const user = await signer(db, ok.userId);
    if (!user || user.role !== 'owner') return refuse(res, 403, NOT_ALLOWED);
    return sendGalleryFile(res, ok.rel);
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
module.exports.galleryFileAllowed = galleryFileAllowed;
module.exports.sendGalleryFile = sendGalleryFile;
