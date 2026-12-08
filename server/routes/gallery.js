const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');

const { getDb, withTransaction } = require('../config/database-async');
const { authenticate, authorize } = require('../middleware/auth');
const { GALLERY_BROWSE, GALLERY_SELL } = require('../utils/gallery-access');
const { listDesigns, resolveDesign, designDetail } = require('../utils/gallery-query');
const { allocateCode } = require('../utils/gallery-codes');
const gm = require('../utils/gallery-media');

const router = express.Router();
router.use(authenticate);

const MB = 1024 * 1024;
const PHOTO_MAX = 30 * MB;
const VIDEO_MAX = 100 * MB;
const NEAR_DISTANCE = 6;
const TMP_DIR = path.join(gm.GALLERY_DIR, 'tmp');

const MSG = {
  disk: 'The shop server is almost full. Tell the owner.',
  heic: "This photo is in iPhone format. Share it again from Photos as 'Most Compatible'.",
  video: 'This video is over 100 MB. Trim it on the phone and try again.',
  photo: 'This photo is over 30 MB.',
  bad: "That file isn't a photo or video we can use.",
  type: 'Pick a design type from the list.',
};

const PHOTO_EXT = ['.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif'];
const VIDEO_EXT = ['.mp4', '.mov'];
const PHOTO_MIME = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'];
const VIDEO_MIME = ['video/mp4', 'video/quicktime'];

// 'photo', 'video' or null when the file is not one we accept.
function kindOf(originalname, mimetype) {
  const ext = path.extname(originalname || '').toLowerCase();
  const mime = String(mimetype || '').toLowerCase();
  if (PHOTO_EXT.includes(ext)) return 'photo';
  if (VIDEO_EXT.includes(ext)) return 'video';
  if (PHOTO_MIME.includes(mime)) return 'photo';
  if (VIDEO_MIME.includes(mime)) return 'video';
  return null;
}

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    try { fs.mkdirSync(TMP_DIR, { recursive: true }); cb(null, TMP_DIR); } catch (e) { cb(e); }
  },
  filename: (_req, _file, cb) => cb(null, gm.randomName('')),
});
const upload = multer({
  storage,
  limits: { fileSize: 110 * MB },
  fileFilter: (_req, file, cb) => cb(null, kindOf(file.originalname, file.mimetype) !== null),
});

function fail(res, status, message) {
  return res.status(status).json({ success: false, message });
}

// Runs before multer so nothing is written when the disk is low.
async function diskGuard(req, res, next) {
  try {
    const db = await getDb();
    const row = await db.prepare("SELECT value FROM settings WHERE key = 'gallery_min_free_disk_mb'").get();
    const min = Number(row && row.value);
    if (Number.isFinite(min) && min > 0) {
      fs.mkdirSync(gm.GALLERY_DIR, { recursive: true });
      const free = await gm.freeDiskMb(gm.GALLERY_DIR);
      if (free < min) return fail(res, 507, MSG.disk);
    }
    return next();
  } catch (err) {
    return next(err);
  }
}

function runMulter(req, res, next) {
  upload.single('file')(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') return fail(res, 413, MSG.video);
    if (err instanceof multer.MulterError) return fail(res, 400, MSG.bad);
    return next(err);
  });
}

// The client sends an ISO instant. EXIF gives wall-clock time, so this turns
// the instant into the shop wall-clock string (settings.timezone).
async function wallClock(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime()) || d.getFullYear() < 1990 || d.getTime() > Date.now() + 86400000) return null;
  const db = await getDb();
  const row = await db.prepare("SELECT value FROM settings WHERE key = 'timezone'").get();
  const tz = (row && row.value) || 'Asia/Kolkata';
  let parts;
  try {
    parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(d);
  } catch (_e) {
    return null;
  }
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

async function findDuplicate(db, sha) {
  return db.prepare(
    `SELECT k.id, k.code FROM gallery_media m
       JOIN gallery_designs d ON d.id = m.design_id
       JOIN gallery_designs k ON k.id = COALESCE(d.merged_into_id, d.id)
      WHERE m.sha256 = ?`
  ).get(sha);
}

const duplicateReply = (res, d) => res.status(200).json({
  success: true,
  data: { status: 'duplicate', design: { id: d.id, code: d.code } },
});

// POST /api/gallery/upload
router.post('/upload', authorize(...GALLERY_SELL), diskGuard, runMulter, async (req, res, next) => {
  const tmp = req.file && req.file.path;
  let written = [];
  let committed = false;
  try {
    if (!req.file) return fail(res, 400, MSG.bad);
    const kind = kindOf(req.file.originalname, req.file.mimetype);
    if (!kind) return fail(res, 400, MSG.bad);
    if (kind === 'video' && req.file.size > VIDEO_MAX) return fail(res, 413, MSG.video);
    if (kind === 'photo' && req.file.size > PHOTO_MAX) return fail(res, 413, MSG.photo);

    const db = await getDb();
    let typeId;
    const rawType = req.body && req.body.type_id;
    if (rawType !== undefined && rawType !== null && String(rawType).trim() !== '') {
      const t = await db.prepare('SELECT id FROM gallery_types WHERE id = ? AND is_active = 1').get(Number(rawType));
      if (!t) return fail(res, 400, MSG.type);
      typeId = t.id;
    } else {
      const t = await db.prepare("SELECT id FROM gallery_types WHERE code_prefix = 'OT'").get();
      typeId = t.id;
    }

    const sha = await gm.sha256File(tmp);
    const known = await findDuplicate(db, sha);
    if (known) return duplicateReply(res, known);

    let proc;
    try {
      if (kind === 'photo') proc = await gm.processPhoto(tmp);
      else proc = await gm.processVideo(tmp, path.extname(req.file.originalname));
    } catch (e) {
      if (e instanceof gm.GalleryMediaError) return fail(res, 400, e.code === 'HEIC' ? MSG.heic : MSG.bad);
      throw e;
    }
    written = kind === 'photo'
      ? [proc.hq_path, proc.display_path, proc.thumb_path]
      : [proc.video_path, proc.poster_path, proc.thumb_path];

    const takenAt = proc.taken_at || await wallClock(req.body && req.body.taken_at);
    const phash = kind === 'photo' ? proc.phash : null;

    let result;
    try {
      result = await withTransaction(async (tx) => {
        let near = null;
        if (phash) {
          const rows = await tx.prepare(
            `SELECT m.id, m.design_id, m.phash FROM gallery_media m
               JOIN gallery_designs d ON d.id = m.design_id
              WHERE d.archived_at IS NULL AND m.kind = 'photo' AND m.phash IS NOT NULL`
          ).all();
          let best = NEAR_DISTANCE + 1;
          for (const r of rows) {
            const dist = gm.hamming(phash, r.phash);
            if (dist < best) { best = dist; near = r; }
          }
        }
        const code = await allocateCode(tx, typeId);
        const design = await tx.prepare('INSERT INTO gallery_designs (type_id, code, created_by) VALUES (?, ?, ?)').run(typeId, code, req.user.id);
        const designId = design.lastInsertRowid;
        const media = await tx.prepare(
          `INSERT INTO gallery_media (design_id, kind, sort_order, hq_path, display_path, thumb_path, poster_path, video_path,
              sha256, phash, width, height, bytes, duration_seconds, taken_at, uploaded_by, near_duplicate_of)
           VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(designId, kind, proc.hq_path || null, proc.display_path || proc.poster_path || null, proc.thumb_path,
          proc.poster_path || null, proc.video_path || null, sha, phash, proc.width, proc.height, proc.bytes,
          proc.duration_seconds === undefined ? null : proc.duration_seconds, takenAt, req.user.id, near ? near.id : null);
        await tx.prepare('UPDATE gallery_designs SET cover_media_id = ? WHERE id = ?').run(media.lastInsertRowid, designId);
        let nearInfo = null;
        if (near) {
          const nd = await tx.prepare('SELECT id, code FROM gallery_designs WHERE id = ?').get(near.design_id);
          nearInfo = { design_id: nd.id, code: nd.code };
        }
        return { id: designId, code, near: nearInfo };
      });
    } catch (e) {
      if (e && e.code === '23505' && /sha256/i.test(`${e.constraint || ''} ${e.message || ''}`)) {
        gm.removeFiles(written);
        written = [];
        const d = await findDuplicate(db, sha);
        if (d) return duplicateReply(res, d);
      }
      throw e;
    }
    committed = true;
    return res.status(201).json({
      success: true,
      data: { status: 'added', design: { id: result.id, code: result.code }, near_duplicate: result.near },
    });
  } catch (err) {
    return next(err);
  } finally {
    if (!committed && written.length) gm.removeFiles(written);
    if (tmp) { try { await fs.promises.unlink(tmp); } catch (_e) { /* already gone */ } }
  }
});

// GET /api/gallery/designs
router.get('/designs', authorize(...GALLERY_BROWSE), async (req, res, next) => {
  try {
    const db = await getDb();
    const out = await listDesigns(db, req.query);
    return res.json({ success: true, data: out.data, total: out.total, to_tag_count: out.to_tag_count });
  } catch (err) {
    return next(err);
  }
});

// GET /api/gallery/designs/:idOrCode
router.get('/designs/:idOrCode', authorize(...GALLERY_BROWSE), async (req, res, next) => {
  try {
    const db = await getDb();
    const found = await resolveDesign(db, req.params.idOrCode);
    if (!found) return fail(res, 404, "We couldn't find that design.");
    const data = await designDetail(db, found.design, found.resolvedFrom, req.user.role);
    return res.json({ success: true, data });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
