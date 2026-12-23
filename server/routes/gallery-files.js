// GET /api/gallery/file/:mediaId/:size?u&e&s  and
// GET /api/gallery/owner-file/:u/:e/:s/:kind/:name
//
// The only way staff and the owner get gallery files (spec 2026-12-23 §4.7,
// §9 items 1, 7, 8). No sign-in header (an <img> tag cannot send one): the
// signed link says who it was made for, and that person is checked again
// here — still there, still active, still allowed to see this.
// The owner gets the clean files. Everyone else only ever gets a
// watermarked copy; when that copy cannot be made the answer is 404, never
// the clean file.
const express = require('express');
const path = require('path');
const fs = require('fs');
const router = express.Router();
const { getDb } = require('../config/database-async');
const { GALLERY_BROWSE, GALLERY_SELL } = require('../utils/gallery-access');
const { verifyFileSig, verifyOwnerFile } = require('../utils/gallery-signed');
const { STAFF_ROLES } = require('../utils/live');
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
  // An order line picture: anyone who can see the order (riders too, and a
  // customer looking at their own order). Non-owners get the watermarked copy.
  line: [...STAFF_ROLES, 'customer'],
};

// The gallery rule for the person a link was made for, checked when the file
// is served. Task 6 replaces the body with galleryAllowed(db, user, req)
// (owner's role ticks and the clock-in rule). Order line pictures are not
// gallery browsing, so they skip it.
async function galleryFileAllowed(_db, user, size) {
  if (size === 'line') return true;
  return GALLERY_BROWSE.includes(user.role);
}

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
async function fileFor(db, media, size, user) {
  const owner = user.role === 'owner';
  const video = media.kind === 'video';
  if (size === 'original') return video ? media.video_path : media.hq_path;
  if (size === 'video') return video ? media.video_path : null; // Task 7: watermarked copy for non-owners
  if (size === 'share') return video ? null : media.share_path;
  if (owner && (size === 'thumb' || size === 'display' || size === 'line')) {
    return size === 'thumb' ? (media.thumb_path || media.display_path) : media.display_path;
  }
  // Watermarked copies (Task 6 adds the viewer's name stamp for staff sizes).
  const wm = await gm.ensureMediaWatermarks(db, media, await gm.watermarkSettings(db));
  if (!wm) return null;
  return (size === 'thumb' || size === 'customer_thumb') ? wm.wm_thumb_path : wm.wm_display_path;
}

router.get('/file/:mediaId/:size', async (req, res, next) => {
  try {
    const sig = verifyFileSig({ mediaId: req.params.mediaId, size: req.params.size, ...req.query });
    if (!sig) return refuse(res, 403, LINK_ENDED);
    const db = await getDb();
    const user = await signer(db, sig.userId);
    if (!user || !SIZE_ROLES[sig.size].includes(user.role) || !(await galleryFileAllowed(db, user, sig.size))) {
      return refuse(res, 403, NOT_ALLOWED);
    }
    const media = await db.prepare(
      `SELECT m.* FROM gallery_media m JOIN gallery_designs d ON d.id = m.design_id
        WHERE m.id = ? AND d.deleted_at IS NULL`
    ).get(sig.mediaId);
    if (!media) return refuse(res, 404, 'Not found');
    return sendGalleryFile(res, await fileFor(db, media, sig.size, user));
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
