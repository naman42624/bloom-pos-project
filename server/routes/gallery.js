const express = require('express');
const multer = require('multer');
const sharp = require('sharp');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');

const { getDb, withTransaction } = require('../config/database-async');
const { authenticate, authorize } = require('../middleware/auth');
const {
  GALLERY_BROWSE, GALLERY_SELL, GALLERY_EDIT, requireGallery, logView, logViews,
} = require('../utils/gallery-access');
const { clearSettingsCache } = require('../utils/settings-cache');
const { deviceIdOf } = require('../utils/shift-gate');
const { listDesigns, resolveDesign, designDetail, filterDesignIds, videoFields } = require('../utils/gallery-query');
const { fileUrlFor, ownerFileUrl } = require('../utils/gallery-signed');
const { PUBLIC_APP_URL, publicUrlMissingInProduction } = require('../utils/public-url');
const { allocateCode } = require('../utils/gallery-codes');
const gm = require('../utils/gallery-media');

const router = express.Router();
// Every gallery route: signed in, then the owner's role ticks and the
// clock-in rule (utils/gallery-access.js galleryAllowed).
router.use(authenticate, requireGallery(getDb));

const MB = 1024 * 1024;
const PHOTO_MAX = 30 * MB;
const VIDEO_MAX = 100 * MB;
const NEAR_DISTANCE = 6;
const TMP_DIR = path.join(gm.GALLERY_DIR, 'tmp');
// At boot, clear raw uploads left over from a crash or restart mid-upload.
setImmediate(() => {
  const n = gm.cleanStaleTmp(TMP_DIR);
  if (n) console.log(`[gallery] removed ${n} stale upload file(s) from tmp`);
});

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

// The design that already holds these bytes (after one merge hop), with
// archived_at so an archived match can be told apart.
async function findDuplicate(db, sha) {
  return db.prepare(
    `SELECT k.id, k.code, k.archived_at FROM gallery_media m
       JOIN gallery_designs d ON d.id = m.design_id
       JOIN gallery_designs k ON k.id = COALESCE(d.merged_into_id, d.id)
      WHERE m.sha256 = ?`
  ).get(sha);
}

// An archived match is not "already in gallery": it shows nowhere until an
// editor brings it back, so it gets its own status.
const duplicateReply = (res, d) => res.status(200).json({
  success: true,
  data: { status: d.archived_at ? 'archived_duplicate' : 'duplicate', design: { id: d.id, code: d.code } },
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
        return { id: designId, code, near: nearInfo, mediaId: media.lastInsertRowid };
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
    // Best effort: a failure here is healed the first time a customer needs the copy.
    try {
      const m = await db.prepare('SELECT * FROM gallery_media WHERE id = ?').get(result.mediaId);
      if (m) await gm.ensureMediaWatermarks(db, m, await gm.watermarkSettings(db));
    } catch (_e) { /* healed later */ }
    // Not awaited: a video encode takes long and must not hold the upload.
    if (kind === 'video') gm.ensureWatermarkedVideo(db, result.mediaId);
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
    const archived = String(req.query.archived) === '1';
    if (archived && !GALLERY_EDIT.includes(req.user.role)) {
      return fail(res, 403, 'Only the owner or a manager can see archived designs.');
    }
    const db = await getDb();
    const out = await listDesigns(db, req.query, { archived, viewer: req.user });
    return res.json({ success: true, data: out.data, total: out.total, to_tag_count: out.to_tag_count });
  } catch (err) {
    return next(err);
  }
});

// GET /api/gallery/designs/:idOrCode
router.get('/designs/:idOrCode', authorize(...GALLERY_BROWSE), async (req, res, next) => {
  try {
    const db = await getDb();
    // Editors can open an archived design, so they can bring it back.
    const found = await resolveDesign(db, req.params.idOrCode, { allowArchived: GALLERY_EDIT.includes(req.user.role) });
    if (!found) return fail(res, 404, "We couldn't find that design.");
    const data = await designDetail(db, found.design, found.resolvedFrom, req.user);
    await logView(db, { userId: req.user.id, designId: found.design.id, action: 'open', deviceId: deviceIdOf(req) });
    return res.json({ success: true, data });
  } catch (err) {
    return next(err);
  }
});


// ---------------------------------------------------------------------------
// Editing, merging, types and tags (Task 5)
// ---------------------------------------------------------------------------
const TAG_GROUPS = ['colour', 'flowers', 'occasion', 'size', 'other'];
const BULK_MAX = 500;
const MEDIA_PATHS = ['hq_path', 'display_path', 'thumb_path', 'poster_path', 'video_path', 'share_path'];
const PRICE_MAX = 10000000;
const PRICE_MSG = 'Type a price in rupees, like 1500.';

const isId = (v) => Number.isInteger(v) && v > 0 && v <= 2147483647;
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// Returns a de-duplicated array of ids, or null when the list is malformed.
function idList(v, max) {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > max) return null;
  const out = [];
  for (const x of v) {
    if (!isId(x)) return null;
    if (!out.includes(x)) out.push(x);
  }
  return out;
}

// null clears a price; a number from 0 to the cap is kept; anything else is bad.
function parsePrice(v) {
  if (v === null || v === '') return { value: null };
  if (typeof v !== 'number' && typeof v !== 'string') return { bad: true };
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > PRICE_MAX) return { bad: true };
  return { value: Math.round(n * 100) / 100 };
}

// The async adapter JSON-encodes arrays, so ids go in as a Postgres array literal (ids are validated integers).
const pgArr = (a) => `{${a.join(',')}}`;
const mediaFiles = (row) => MEDIA_PATHS.map((k) => row[k]).filter(Boolean);
// Watermarked copies are rebuilt on demand and not backed up, so they are removed uncounted.
const wmFiles = (row) => [row.wm_thumb_path, row.wm_display_path, row.wm_video_path].filter(Boolean);

// POST /api/gallery/designs/bulk
router.post('/designs/bulk', authorize(...GALLERY_EDIT), async (req, res, next) => {
  try {
    const b = req.body || {};
    const ids = idList(b.design_ids, BULK_MAX);
    const addTags = idList(b.add_tag_ids, 200);
    const removeTags = idList(b.remove_tag_ids, 200);
    if (ids === null || !ids.length) return fail(res, 400, 'Pick between 1 and 500 designs.');
    if (addTags === null || removeTags === null) return fail(res, 400, 'Pick a tag from the list.');
    const db = await getDb();
    let typeId = null;
    if (b.type_id !== undefined && b.type_id !== null) {
      const t = isId(b.type_id) ? await db.prepare('SELECT id FROM gallery_types WHERE id = ? AND is_active = 1').get(b.type_id) : null;
      if (!t) return fail(res, 400, 'Pick a type from the list.');
      typeId = t.id;
    }
    const updated = await withTransaction(async (tx) => {
      const live = await tx.prepare(
        `SELECT id FROM gallery_designs WHERE id = ANY(?::int[]) AND archived_at IS NULL AND merged_into_id IS NULL ORDER BY id FOR UPDATE`
      ).all(pgArr(ids));
      if (!live.length) return 0;
      const liveIds = live.map((r) => r.id);
      const tagIds = [...new Set([...addTags, ...removeTags])];
      let known = new Set();
      if (tagIds.length) {
        known = new Set((await tx.prepare('SELECT id FROM gallery_tags WHERE id = ANY(?::int[])').all(pgArr(tagIds))).map((r) => r.id));
      }
      let changed = new Set();
      for (const tagId of addTags.filter((t) => known.has(t))) {
        const rows = await tx.prepare(
          `INSERT INTO gallery_design_tags (design_id, tag_id)
           SELECT x, ? FROM unnest(?::int[]) AS x ON CONFLICT DO NOTHING RETURNING design_id`
        ).all(tagId, pgArr(liveIds));
        rows.forEach((r) => changed.add(r.design_id));
      }
      if (removeTags.length) {
        const rows = await tx.prepare(
          'DELETE FROM gallery_design_tags WHERE design_id = ANY(?::int[]) AND tag_id = ANY(?::int[]) RETURNING design_id'
        ).all(pgArr(liveIds), pgArr(removeTags));
        rows.forEach((r) => changed.add(r.design_id));
      }
      if (b.is_best !== undefined && b.is_best !== null) {
        const v = b.is_best === true || b.is_best === 1 ? 1 : 0;
        const rows = await tx.prepare(
          'UPDATE gallery_designs SET is_best = ?, updated_at = NOW() WHERE id = ANY(?::int[]) AND COALESCE(is_best, 0) <> ? RETURNING id'
        ).all(v, pgArr(liveIds), v);
        rows.forEach((r) => changed.add(r.id));
      }
      if (typeId) {
        const rows = await tx.prepare(
          'UPDATE gallery_designs SET type_id = ?, updated_at = NOW() WHERE id = ANY(?::int[]) AND type_id <> ? RETURNING id'
        ).all(typeId, pgArr(liveIds), typeId);
        rows.forEach((r) => changed.add(r.id));
      }
      if (b.archive === true) {
        const rows = await tx.prepare(
          'UPDATE gallery_designs SET archived_at = NOW(), updated_at = NOW() WHERE id = ANY(?::int[]) RETURNING id'
        ).all(pgArr(liveIds));
        rows.forEach((r) => changed.add(r.id));
      }
      return changed.size;
    });
    return res.json({ success: true, data: { updated } });
  } catch (err) {
    return next(err);
  }
});

// POST /api/gallery/designs/merge  (Ruling 5)
router.post('/designs/merge', authorize(...GALLERY_EDIT), async (req, res, next) => {
  try {
    const ids = idList(req.body && req.body.design_ids, BULK_MAX);
    const tooFew = 'Pick at least two designs to put together.';
    if (ids === null || ids.length < 2) return fail(res, 400, tooFew);
    const out = await withTransaction(async (tx) => {
      const rows = await tx.prepare(
        `SELECT * FROM gallery_designs WHERE id = ANY(?::int[]) AND archived_at IS NULL AND merged_into_id IS NULL ORDER BY id FOR UPDATE`
      ).all(pgArr(ids));
      if (rows.length < 2) return null;
      const kept = rows[0];
      const others = rows.slice(1);
      const otherIds = others.map((r) => r.id);
      const maxSort = await tx.prepare('SELECT COALESCE(MAX(sort_order), -1) AS n FROM gallery_media WHERE design_id = ?').get(kept.id);
      let next = Number(maxSort.n) + 1;
      for (const o of others) {
        const media = await tx.prepare('SELECT id FROM gallery_media WHERE design_id = ? ORDER BY sort_order, id').all(o.id);
        for (const m of media) {
          await tx.prepare('UPDATE gallery_media SET design_id = ?, sort_order = ? WHERE id = ?').run(kept.id, next, m.id);
          next += 1;
        }
      }
      await tx.prepare(
        `INSERT INTO gallery_design_tags (design_id, tag_id)
         SELECT ?, tag_id FROM gallery_design_tags WHERE design_id = ANY(?::int[]) ON CONFLICT DO NOTHING RETURNING design_id`
      ).all(kept.id, pgArr(otherIds));
      await tx.prepare('DELETE FROM gallery_design_tags WHERE design_id = ANY(?::int[])').run(pgArr(otherIds));
      const pick = (field) => (kept[field] !== null && kept[field] !== undefined && kept[field] !== '' ? kept[field] : (others.find((o) => o[field] !== null && o[field] !== undefined && o[field] !== '') || {})[field] ?? null);
      const shares = rows.reduce((n, r) => n + Number(r.share_count || 0), 0);
      const best = rows.some((r) => Number(r.is_best) === 1) ? 1 : 0;
      const cover = kept.cover_media_id || (await tx.prepare('SELECT id FROM gallery_media WHERE design_id = ? ORDER BY sort_order, id LIMIT 1').get(kept.id) || {}).id || null;
      // The price pair moves as one unit so min can never end up above max.
      const hasPrice = (r) => r.price_min !== null && r.price_min !== undefined || r.price_max !== null && r.price_max !== undefined;
      const priceSrc = hasPrice(kept) ? kept : (others.find(hasPrice) || kept);
      await tx.prepare(
        `UPDATE gallery_designs SET share_count = ?, is_best = ?, price_min = ?, price_max = ?, price_note = ?, title = ?,
                cover_media_id = ?, updated_at = NOW() WHERE id = ?`
      ).run(shares, best, priceSrc.price_min, priceSrc.price_max, pick('price_note'), pick('title'), cover, kept.id);
      // One hop: anything already merged into a merged-away design now points at kept.
      await tx.prepare('UPDATE gallery_designs SET merged_into_id = ? WHERE merged_into_id = ANY(?::int[])').run(kept.id, pgArr(otherIds));
      await tx.prepare(
        'UPDATE gallery_designs SET merged_into_id = ?, archived_at = NOW(), cover_media_id = NULL, updated_at = NOW() WHERE id = ANY(?::int[])'
      ).run(kept.id, pgArr(otherIds));
      return { kept: { id: kept.id, code: kept.code }, merged_codes: others.map((o) => o.code) };
    });
    if (!out) return fail(res, 400, tooFew);
    return res.json({ success: true, data: out });
  } catch (err) {
    return next(err);
  }
});

// PUT /api/gallery/designs/:id
// One transaction with the row locked, so two price edits at once cannot
// leave the lowest price above the highest.
const NOT_FOUND = "We couldn't find that design.";
router.put('/designs/:id', authorize(...GALLERY_EDIT), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const b = req.body || {};
    if (!isId(id)) return fail(res, 404, NOT_FOUND);
    const bad = await withTransaction(async (tx) => {
      const design = await tx.prepare('SELECT * FROM gallery_designs WHERE id = ? FOR UPDATE').get(id);
      if (!design || design.archived_at) return { status: 404, message: NOT_FOUND };
      const sets = [];
      const params = [];
      if (has(b, 'title')) {
        if (b.title !== null && typeof b.title !== 'string') return { status: 400, message: 'Type a title for this design.' };
        const t = (b.title || '').trim();
        if (t.length > 120) return { status: 400, message: 'Keep the title under 120 letters.' };
        sets.push('title = ?'); params.push(t || null);
      }
      if (has(b, 'type_id')) {
        const t = isId(b.type_id) ? await tx.prepare('SELECT id FROM gallery_types WHERE id = ? AND is_active = 1').get(b.type_id) : null;
        if (!t) return { status: 400, message: 'Pick a type from the list.' };
        sets.push('type_id = ?'); params.push(t.id);
      }
      if (has(b, 'is_best')) { sets.push('is_best = ?'); params.push(b.is_best === true || b.is_best === 1 ? 1 : 0); }
      let min = design.price_min === null ? null : Number(design.price_min);
      let max = design.price_max === null ? null : Number(design.price_max);
      for (const [key, col] of [['price_min', 'min'], ['price_max', 'max']]) {
        if (!has(b, key)) continue;
        const p = parsePrice(b[key]);
        if (p.bad) return { status: 400, message: PRICE_MSG };
        if (col === 'min') min = p.value; else max = p.value;
        sets.push(`${key} = ?`); params.push(p.value);
      }
      if (min !== null && max !== null && min > max) return { status: 400, message: "The lowest price can't be more than the highest." };
      if (has(b, 'price_note')) {
        if (b.price_note !== null && typeof b.price_note !== 'string') return { status: 400, message: 'Keep the note under 300 letters.' };
        const n = (b.price_note || '').trim();
        if (n.length > 300) return { status: 400, message: 'Keep the note under 300 letters.' };
        sets.push('price_note = ?'); params.push(n || null);
      }
      if (sets.length) {
        await tx.prepare(`UPDATE gallery_designs SET ${sets.join(', ')}, updated_at = NOW() WHERE id = ?`).run(...params, id);
      }
      return null;
    });
    if (bad) return fail(res, bad.status, bad.message);
    const db = await getDb();
    const found = await resolveDesign(db, id);
    if (!found) return fail(res, 404, NOT_FOUND);
    const data = await designDetail(db, found.design, null, req.user);
    return res.json({ success: true, data });
  } catch (err) {
    return next(err);
  }
});

// POST /api/gallery/designs/delete-forever  (owner only)
// Removes every file of archived designs and keeps the design row as a hidden
// tombstone (deleted_at), so past orders still show the code.
router.post('/designs/delete-forever', authorize('owner'), async (req, res, next) => {
  try {
    const ids = idList(req.body && req.body.design_ids, BULK_MAX);
    if (ids === null || ids.length < 1) return fail(res, 400, 'Pick between 1 and 500 designs.');
    const out = await withTransaction(async (tx) => {
      const rows = await tx.prepare(
        'SELECT * FROM gallery_designs WHERE id = ANY(?::int[]) ORDER BY id FOR UPDATE'
      ).all(pgArr(ids));
      const ok = rows.length === ids.length
        && rows.every((r) => r.archived_at && !r.merged_into_id && !r.deleted_at);
      if (!ok) return { bad: true };
      const media = await tx.prepare('SELECT * FROM gallery_media WHERE design_id = ANY(?::int[])').all(pgArr(ids));
      const mediaIds = media.map((m) => m.id);
      // The deleted rows themselves name the files: a video copy may have
      // been finished since they were first read.
      let dropped = [];
      if (mediaIds.length) {
        await tx.prepare('UPDATE gallery_media SET near_duplicate_of = NULL WHERE near_duplicate_of = ANY(?::int[])').run(pgArr(mediaIds));
        dropped = await tx.prepare('DELETE FROM gallery_media WHERE id = ANY(?::int[]) RETURNING *').all(pgArr(mediaIds));
      }
      await tx.prepare('DELETE FROM gallery_link_designs WHERE design_id = ANY(?::int[])').run(pgArr(ids));
      await tx.prepare('DELETE FROM gallery_design_tags WHERE design_id = ANY(?::int[])').run(pgArr(ids));
      await tx.prepare('UPDATE gallery_designs SET deleted_at = NOW(), cover_media_id = NULL, updated_at = NOW() WHERE id = ANY(?::int[])').run(pgArr(ids));
      return { files: dropped.flatMap(mediaFiles), wm: dropped.flatMap(wmFiles), n: ids.length };
    });
    if (out.bad) return fail(res, 400, 'Only archived designs can be deleted for good. Archive them first.');
    const removed = gm.removeFilesCounted(out.files);
    gm.noteDeletedFiles(removed.count);
    gm.removeFiles(out.wm);
    return res.json({ success: true, data: { deleted: out.n, files_removed: removed.count, bytes_freed: removed.bytes } });
  } catch (err) {
    return next(err);
  }
});

// POST /api/gallery/designs/:id/unarchive  (bring an archived design back)
// A merged-away design cannot come back: its photos now belong to another design.
router.post('/designs/:id/unarchive', authorize(...GALLERY_EDIT), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!isId(id)) return fail(res, 404, NOT_FOUND);
    const out = await withTransaction(async (tx) => {
      const d = await tx.prepare('SELECT * FROM gallery_designs WHERE id = ? FOR UPDATE').get(id);
      if (!d || d.merged_into_id || d.deleted_at) return { status: 404, message: NOT_FOUND };
      const first = await tx.prepare('SELECT id FROM gallery_media WHERE design_id = ? ORDER BY sort_order, id LIMIT 1').get(id);
      if (!first) return { status: 400, message: 'This design has no photos left, so it cannot come back.' };
      const coverOk = d.cover_media_id
        ? await tx.prepare('SELECT id FROM gallery_media WHERE id = ? AND design_id = ?').get(d.cover_media_id, id)
        : null;
      await tx.prepare('UPDATE gallery_designs SET archived_at = NULL, cover_media_id = ?, updated_at = NOW() WHERE id = ?')
        .run(coverOk ? coverOk.id : first.id, id);
      return null;
    });
    if (out) return fail(res, out.status, out.message);
    const db = await getDb();
    const found = await resolveDesign(db, id);
    const data = await designDetail(db, found.design, null, req.user);
    return res.json({ success: true, data });
  } catch (err) {
    return next(err);
  }
});

// PUT /api/gallery/designs/:id/cover
router.put('/designs/:id/cover', authorize(...GALLERY_EDIT), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const mediaId = req.body && req.body.media_id;
    const db = await getDb();
    const design = isId(id) ? await db.prepare('SELECT id, archived_at FROM gallery_designs WHERE id = ?').get(id) : null;
    if (!design || design.archived_at) return fail(res, 404, "We couldn't find that design.");
    const m = isId(mediaId) ? await db.prepare('SELECT id FROM gallery_media WHERE id = ? AND design_id = ?').get(mediaId, id) : null;
    if (!m) return fail(res, 400, "That photo isn't part of this design.");
    await db.prepare('UPDATE gallery_designs SET cover_media_id = ?, updated_at = NOW() WHERE id = ?').run(m.id, id);
    return res.json({ success: true, data: { id, cover_media_id: m.id } });
  } catch (err) {
    return next(err);
  }
});

// POST /api/gallery/media/:id/keep  (both near duplicates stay)
router.post('/media/:id/keep', authorize(...GALLERY_EDIT), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const db = await getDb();
    const r = isId(id) ? await db.prepare('UPDATE gallery_media SET near_duplicate_of = NULL WHERE id = ? RETURNING id').get(id) : null;
    if (!r) return fail(res, 404, "We couldn't find that photo.");
    return res.json({ success: true, data: { id } });
  } catch (err) {
    return next(err);
  }
});

// DELETE /api/gallery/media/:id
router.delete('/media/:id', authorize(...GALLERY_EDIT), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!isId(id)) return fail(res, 404, "We couldn't find that photo.");
    const out = await withTransaction(async (tx) => {
      // Lock the design first, then re-check the media still belongs to it
      // (a merge may have moved it). Retry once with the new design.
      let m = null;
      let d = null;
      for (let attempt = 0; attempt < 2 && !m; attempt += 1) {
        const peek = await tx.prepare('SELECT design_id FROM gallery_media WHERE id = ?').get(id);
        if (!peek) return null;
        d = await tx.prepare('SELECT * FROM gallery_designs WHERE id = ? FOR UPDATE').get(peek.design_id);
        m = await tx.prepare('SELECT * FROM gallery_media WHERE id = ? AND design_id = ?').get(id, peek.design_id) || null;
      }
      if (!m) return null;
      if (req.user.role !== 'owner' && !m.near_duplicate_of) {
        return { forbidden: true };
      }
      await tx.prepare('UPDATE gallery_media SET near_duplicate_of = NULL WHERE near_duplicate_of = ?').run(id);
      const gone = await tx.prepare('DELETE FROM gallery_media WHERE id = ? RETURNING *').get(id);
      if (!gone) return null;
      const next = await tx.prepare('SELECT id FROM gallery_media WHERE design_id = ? ORDER BY sort_order, id LIMIT 1').get(m.design_id);
      let archived = false;
      let designDeleted = false;
      if (!next) {
        archived = true;
        designDeleted = true;
        await tx.prepare('UPDATE gallery_designs SET cover_media_id = NULL, archived_at = COALESCE(archived_at, NOW()), deleted_at = NOW(), updated_at = NOW() WHERE id = ?').run(m.design_id);
        await tx.prepare('DELETE FROM gallery_link_designs WHERE design_id = ?').run(m.design_id);
        await tx.prepare('DELETE FROM gallery_design_tags WHERE design_id = ?').run(m.design_id);
      } else if (d && d.cover_media_id === id) {
        await tx.prepare('UPDATE gallery_designs SET cover_media_id = ?, updated_at = NOW() WHERE id = ?').run(next.id, m.design_id);
      }
      return { files: mediaFiles(gone), wm: wmFiles(gone), archived, designDeleted };
    });
    if (!out) return fail(res, 404, "We couldn't find that photo.");
    if (out.forbidden) return fail(res, 403, 'Only the owner can delete photos for good.');
    const removed = gm.removeFilesCounted(out.files);
    gm.noteDeletedFiles(removed.count);
    gm.removeFiles(out.wm);
    return res.json({ success: true, data: { deleted: true, design_archived: out.archived, design_deleted: out.designDeleted, bytes_freed: removed.bytes } });
  } catch (err) {
    return next(err);
  }
});

// GET /api/gallery/types
router.get('/types', authorize(...GALLERY_BROWSE), async (req, res, next) => {
  try {
    const db = await getDb();
    const rows = await db.prepare(
      `SELECT t.id, t.name, t.code_prefix, t.sort_order, t.is_active,
              (SELECT COUNT(*) FROM gallery_designs d WHERE d.type_id = t.id AND d.archived_at IS NULL AND d.merged_into_id IS NULL) AS design_count
         FROM gallery_types t ORDER BY t.sort_order, t.id`
    ).all();
    return res.json({
      success: true,
      data: rows.map((r) => ({
        id: r.id, name: r.name, code_prefix: r.code_prefix, sort_order: Number(r.sort_order || 0),
        is_active: Number(r.is_active) === 1, design_count: Number(r.design_count),
      })),
    });
  } catch (err) {
    return next(err);
  }
});

const serializeType = (r) => ({ id: r.id, name: r.name, code_prefix: r.code_prefix, sort_order: Number(r.sort_order || 0), is_active: Number(r.is_active) === 1 });
const TYPE_NAME_MSG = 'Type a name for this type (up to 40 letters).';
const PREFIX_MSG = 'Type 2 to 4 capital letters for the code, like TR.';

// A prefix that an old type once used still has designs with codes like
// PREFIX-12, so new codes would clash. The prefix is A-Z only, so LIKE is safe.
async function prefixOnDesigns(db, prefix) {
  return !!(await db.prepare('SELECT 1 AS x FROM gallery_designs WHERE code LIKE ? LIMIT 1').get(`${prefix}-%`));
}
const prefixUsedMsg = (prefix) => `Designs already use the code ${prefix}. Pick another.`;

function cleanSort(v) {
  if (v === undefined || v === null || v === '') return { value: undefined };
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 && n <= 10000 ? { value: n } : { bad: true };
}

// POST /api/gallery/types
router.post('/types', authorize('owner'), async (req, res, next) => {
  try {
    const b = req.body || {};
    const name = typeof b.name === 'string' ? b.name.trim() : '';
    if (!name || name.length > 40) return fail(res, 400, TYPE_NAME_MSG);
    const prefix = typeof b.code_prefix === 'string' ? b.code_prefix.trim().toUpperCase() : '';
    if (!/^[A-Z]{2,4}$/.test(prefix)) return fail(res, 400, PREFIX_MSG);
    const sort = cleanSort(b.sort_order);
    if (sort.bad) return fail(res, 400, 'Type the order as a whole number.');
    const db = await getDb();
    const clash = await db.prepare('SELECT id FROM gallery_types WHERE code_prefix = ?').get(prefix);
    if (clash) return fail(res, 400, 'That prefix is taken. Pick other letters.');
    if (await prefixOnDesigns(db, prefix)) return fail(res, 400, prefixUsedMsg(prefix));
    let order = sort.value;
    if (order === undefined) order = Number((await db.prepare('SELECT COALESCE(MAX(sort_order), 0) + 1 AS n FROM gallery_types').get()).n);
    try {
      const r = await db.prepare('INSERT INTO gallery_types (name, code_prefix, next_number, sort_order) VALUES (?, ?, 1, ?)').run(name, prefix, order);
      const row = await db.prepare('SELECT * FROM gallery_types WHERE id = ?').get(r.lastInsertRowid);
      return res.status(201).json({ success: true, data: serializeType(row) });
    } catch (e) {
      if (e && e.code === '23505') return fail(res, 400, 'That prefix is taken. Pick other letters.');
      throw e;
    }
  } catch (err) {
    return next(err);
  }
});

// PUT /api/gallery/types/:id
router.put('/types/:id', authorize('owner'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const b = req.body || {};
    const db = await getDb();
    const type = isId(id) ? await db.prepare('SELECT * FROM gallery_types WHERE id = ?').get(id) : null;
    if (!type) return fail(res, 404, "We couldn't find that type.");
    const sets = [];
    const params = [];
    if (has(b, 'name')) {
      const name = typeof b.name === 'string' ? b.name.trim() : '';
      if (!name || name.length > 40) return fail(res, 400, TYPE_NAME_MSG);
      sets.push('name = ?'); params.push(name);
    }
    if (has(b, 'code_prefix')) {
      const prefix = typeof b.code_prefix === 'string' ? b.code_prefix.trim().toUpperCase() : '';
      if (!/^[A-Z]{2,4}$/.test(prefix)) return fail(res, 400, PREFIX_MSG);
      if (prefix !== type.code_prefix) {
        // Archived designs count too: their codes are never reused.
        const used = await db.prepare('SELECT COUNT(*) AS n FROM gallery_designs WHERE type_id = ?').get(id);
        if (Number(used.n) > 0) return fail(res, 400, "This prefix is already on designs, so it can't change.");
        const clash = await db.prepare('SELECT id FROM gallery_types WHERE code_prefix = ? AND id <> ?').get(prefix, id);
        if (clash) return fail(res, 400, 'That prefix is taken. Pick other letters.');
        if (await prefixOnDesigns(db, prefix)) return fail(res, 400, prefixUsedMsg(prefix));
        sets.push('code_prefix = ?'); params.push(prefix);
      }
    }
    if (has(b, 'sort_order')) {
      const sort = cleanSort(b.sort_order);
      if (sort.bad || sort.value === undefined) return fail(res, 400, 'Type the order as a whole number.');
      sets.push('sort_order = ?'); params.push(sort.value);
    }
    if (has(b, 'is_active')) { sets.push('is_active = ?'); params.push(b.is_active === true || b.is_active === 1 ? 1 : 0); }
    if (sets.length) {
      try {
        await db.prepare(`UPDATE gallery_types SET ${sets.join(', ')} WHERE id = ?`).run(...params, id);
      } catch (e) {
        if (e && e.code === '23505') return fail(res, 400, 'That prefix is taken. Pick other letters.');
        throw e;
      }
    }
    const row = await db.prepare('SELECT * FROM gallery_types WHERE id = ?').get(id);
    return res.json({ success: true, data: serializeType(row) });
  } catch (err) {
    return next(err);
  }
});

// GET /api/gallery/tags
router.get('/tags', authorize(...GALLERY_BROWSE), async (req, res, next) => {
  try {
    const db = await getDb();
    const rows = await db.prepare(
      `SELECT g.id, g.tag_group, g.name,
              (SELECT COUNT(*) FROM gallery_design_tags dt JOIN gallery_designs d ON d.id = dt.design_id
                WHERE dt.tag_id = g.id AND d.archived_at IS NULL AND d.merged_into_id IS NULL) AS design_count
         FROM gallery_tags g ORDER BY g.tag_group, LOWER(g.name), g.id`
    ).all();
    return res.json({ success: true, data: rows.map((r) => ({ id: r.id, tag_group: r.tag_group, name: r.name, design_count: Number(r.design_count) })) });
  } catch (err) {
    return next(err);
  }
});

function cleanTagName(v) {
  const name = typeof v === 'string' ? v.trim() : '';
  return name && name.length <= 40 ? name : null;
}
const TAG_NAME_MSG = 'Type a tag name (up to 40 letters).';

// POST /api/gallery/tags
router.post('/tags', authorize(...GALLERY_EDIT), async (req, res, next) => {
  try {
    const b = req.body || {};
    if (!TAG_GROUPS.includes(b.tag_group)) return fail(res, 400, 'Pick a tag group from the list.');
    const name = cleanTagName(b.name);
    if (!name) return fail(res, 400, TAG_NAME_MSG);
    const db = await getDb();
    const find = () => db.prepare('SELECT id, tag_group, name FROM gallery_tags WHERE tag_group = ? AND LOWER(name) = LOWER(?)').get(b.tag_group, name);
    let row = await find();
    if (row) return res.json({ success: true, data: { id: row.id, tag_group: row.tag_group, name: row.name } });
    try {
      const r = await db.prepare('INSERT INTO gallery_tags (tag_group, name) VALUES (?, ?)').run(b.tag_group, name);
      return res.status(201).json({ success: true, data: { id: r.lastInsertRowid, tag_group: b.tag_group, name } });
    } catch (e) {
      if (!(e && e.code === '23505')) throw e;
      row = await find();
      if (!row) throw e;
      return res.json({ success: true, data: { id: row.id, tag_group: row.tag_group, name: row.name } });
    }
  } catch (err) {
    return next(err);
  }
});

// PUT /api/gallery/tags/:id  (rename)
router.put('/tags/:id', authorize('owner'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const name = cleanTagName(req.body && req.body.name);
    if (!name) return fail(res, 400, TAG_NAME_MSG);
    const db = await getDb();
    const tag = isId(id) ? await db.prepare('SELECT id, tag_group FROM gallery_tags WHERE id = ?').get(id) : null;
    if (!tag) return fail(res, 404, "We couldn't find that tag.");
    const clash = await db.prepare('SELECT id FROM gallery_tags WHERE tag_group = ? AND LOWER(name) = LOWER(?) AND id <> ?').get(tag.tag_group, name, id);
    if (clash) return fail(res, 400, 'There is already a tag with that name in this group.');
    try {
      await db.prepare('UPDATE gallery_tags SET name = ? WHERE id = ?').run(name, id);
    } catch (e) {
      if (e && e.code === '23505') return fail(res, 400, 'There is already a tag with that name in this group.');
      throw e;
    }
    return res.json({ success: true, data: { id, tag_group: tag.tag_group, name } });
  } catch (err) {
    return next(err);
  }
});

// DELETE /api/gallery/tags/:id
router.delete('/tags/:id', authorize('owner'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!isId(id)) return fail(res, 404, "We couldn't find that tag.");
    const found = await withTransaction(async (tx) => {
      const tag = await tx.prepare('SELECT id FROM gallery_tags WHERE id = ?').get(id);
      if (!tag) return false;
      await tx.prepare('DELETE FROM gallery_design_tags WHERE tag_id = ?').run(id);
      await tx.prepare('DELETE FROM gallery_tags WHERE id = ?').run(id);
      return true;
    });
    if (!found) return fail(res, 404, "We couldn't find that tag.");
    return res.json({ success: true, data: { deleted: true } });
  } catch (err) {
    return next(err);
  }
});

// POST /api/gallery/share  { design_ids: [1..30] }
router.post('/share', authorize(...GALLERY_SELL), async (req, res, next) => {
  try {
    const raw = req.body && req.body.design_ids;
    if (!Array.isArray(raw) || raw.length < 1 || raw.length > 30 || !raw.every(isId)) {
      return fail(res, 400, 'Pick 1 to 30 designs to share.');
    }
    const db = await getDb();
    const wmSettings = await gm.watermarkSettings(db);
    const out = [];
    let unavailable = false;
    // Only the owner's own share follows the on/off switch.
    const plain = req.user.role === 'owner' && !wmSettings.on;
    const seen = new Set();
    for (const id of raw) {
      const hit = await resolveDesign(db, String(id));
      if (!hit || seen.has(hit.design.id)) continue;
      const d = hit.design;
      const cover = (d.cover_media_id
        ? await db.prepare('SELECT * FROM gallery_media WHERE id = ? AND design_id = ?').get(d.cover_media_id, d.id)
        : null)
        || await db.prepare('SELECT * FROM gallery_media WHERE design_id = ? ORDER BY sort_order, id LIMIT 1').get(d.id);
      if (!cover) continue;
      seen.add(d.id);
      if (cover.kind === 'video') {
        // The watermarked copy (clean only for the owner with the switch
        // off). Without one the video is left out and the reply says so.
        const { video_url: url } = videoFields(db, req.user, cover, { size: 'share_video', clean: plain, settings: wmSettings });
        if (!url) {
          unavailable = true;
          continue;
        }
        out.push({ design_id: d.id, code: d.code, kind: 'video', url, filename: `${d.code}.mp4`, mime: 'video/mp4', text: d.code });
        continue;
      }
      // display -> watermark -> code stamp, rebuilt when the settings changed.
      // Anyone but the owner with the switch off gets the logo.
      const rel = await gm.ensureShareCopy(db, cover, d.code, wmSettings, plain);
      if (!rel) { seen.delete(d.id); continue; }
      // The link serves the cover's share copy (rel above), read again when it is opened.
      out.push({ design_id: d.id, code: d.code, kind: 'photo', url: fileUrlFor(req.user, cover, 'share'), filename: `${d.code}.jpg`, mime: 'image/jpeg', text: d.code });
    }
    if (out.length) {
      await db.prepare('UPDATE gallery_designs SET share_count = share_count + 1 WHERE id = ANY(?::int[])').run(pgArr(out.map((o) => o.design_id)));
      for (const o of out) await logView(db, { userId: req.user.id, designId: o.design_id, action: 'share', deviceId: deviceIdOf(req) });
    }
    return res.json({ success: true, data: out, ...(unavailable ? { video_unavailable: true } : {}) });
  } catch (err) {
    return next(err);
  }
});

// POST /api/gallery/customer-view  { design_ids: [1..60] }
// Watermarked pictures only, for showing a customer on a screen.
router.post('/customer-view', authorize(...GALLERY_SELL), async (req, res, next) => {
  try {
    const raw = req.body && req.body.design_ids;
    if (!Array.isArray(raw) || raw.length < 1 || raw.length > 60 || !raw.every(isId)) {
      return fail(res, 400, 'Pick up to 60 designs to show.');
    }
    const db = await getDb();
    const wmSettings = await gm.watermarkSettings(db);
    const designs = [];
    const seen = new Set();
    for (const id of raw) {
      const hit = await resolveDesign(db, String(id));
      if (!hit || seen.has(hit.design.id)) continue;
      seen.add(hit.design.id);
      designs.push(hit.design);
    }
    const built = await gm.mapLimit(designs, 4, async (d) => {
      const media = await db.prepare(
        `SELECT * FROM gallery_media WHERE design_id = ?
          ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END, sort_order, id`
      ).all(d.id, d.cover_media_id || 0);
      const outs = [];
      for (const m of media) {
        const wm = await gm.ensureMediaWatermarks(db, m, wmSettings);
        if (!wm) continue;
        outs.push({
          kind: m.kind,
          thumb_url: fileUrlFor(req.user, m, 'customer_thumb'),
          display_url: fileUrlFor(req.user, m, 'customer_display'),
          poster_url: m.kind === 'video' ? fileUrlFor(req.user, m, 'customer_display') : null,
          ...videoFields(db, req.user, m, { size: 'customer_video', clean: req.user.role === 'owner' && !wmSettings.on, settings: wmSettings }),
        });
      }
      return outs.length ? { id: d.id, code: d.code, media: outs } : null;
    });
    const shown = built.filter(Boolean);
    for (const d of shown) await logView(db, { userId: req.user.id, designId: d.id, action: 'show_customer', deviceId: deviceIdOf(req) });
    return res.json({ success: true, designs: shown });
  } catch (err) {
    return next(err);
  }
});

// ---- Customer links ----
const LINK_MAX = 200;
const LINK_DAYS = [7, 30, 90, 0];
const LINK_TOO_MANY = "That's more than 200 designs. Pick fewer, or filter more.";

// GET /api/gallery/link-defaults: the shop's usual link length (counter staff cannot read settings)
router.get('/link-defaults', authorize(...GALLERY_SELL), async (_req, res, next) => {
  try {
    const db = await getDb();
    const row = await db.prepare("SELECT value FROM settings WHERE key = 'gallery_link_default_days'").get();
    const n = row && /^\d{1,3}$/.test(String(row.value || '').trim()) ? Number(String(row.value).trim()) : NaN;
    return res.json({ success: true, data: { default_days: LINK_DAYS.includes(n) ? n : 30 } });
  } catch (err) {
    return next(err);
  }
});

// POST /api/gallery/links { title, expires_days, design_ids[] | filter }
router.post('/links', authorize(...GALLERY_SELL), async (req, res, next) => {
  try {
    const b = req.body || {};
    const title = typeof b.title === 'string' ? b.title.trim() : '';
    if (title.length < 1 || title.length > 80) return fail(res, 400, 'Give the link a short name.');
    const rawDays = b.expires_days;
    const days = (typeof rawDays === 'number' && Number.isInteger(rawDays)) || (typeof rawDays === 'string' && /^\d{1,3}$/.test(rawDays))
      ? Number(rawDays) : NaN;
    if (!LINK_DAYS.includes(days)) {
      return fail(res, 400, 'Pick when the link ends: 7, 30 or 90 days, or never.');
    }
    const db = await getDb();
    const wa = await db.prepare("SELECT value FROM settings WHERE key = 'gallery_whatsapp_number'").get();
    if (!wa || !String(wa.value || '').trim()) {
      return fail(res, 409, req.user.role === 'owner'
        ? "Add the shop's WhatsApp number in Settings → Gallery first."
        : 'Ask the owner to add the shop\'s WhatsApp number.');
    }
    if (publicUrlMissingInProduction()) {
      return fail(res, 409, "Links can't be made until the shop's web address is set. Tell the owner.");
    }

    let wanted;
    if (b.filter && typeof b.filter === 'object' && !Array.isArray(b.filter)) {
      wanted = await filterDesignIds(db, { sort: b.sort, ...b.filter }, LINK_MAX + 1);
      if (wanted.length > LINK_MAX) return fail(res, 400, LINK_TOO_MANY);
    } else {
      const ids = idList(b.design_ids, 1000);
      if (!ids || !ids.length) return fail(res, 400, 'Pick at least one design.');
      wanted = [];
      for (const id of ids) {
        const hit = await resolveDesign(db, String(id));
        if (hit && !wanted.includes(hit.design.id)) wanted.push(hit.design.id);
      }
      if (wanted.length > LINK_MAX) return fail(res, 400, LINK_TOO_MANY);
    }
    if (!wanted.length) return fail(res, 400, 'Pick at least one design.');

    const token = crypto.randomBytes(24).toString('base64url');
    const link = await withTransaction(async (tx) => {
      const row = await tx.prepare(
        `INSERT INTO gallery_links (token, title, created_by, expires_at)
         VALUES (?, ?, ?, CASE WHEN ?::int = 0 THEN NULL ELSE NOW() + ?::int * INTERVAL '1 day' END)
         RETURNING id, expires_at`
      ).get(token, title, req.user.id, days, days);
      await tx.prepare(
        `INSERT INTO gallery_link_designs (link_id, design_id, sort_order)
         SELECT ?, x.id, x.ord - 1 FROM unnest(?::int[]) WITH ORDINALITY AS x(id, ord)
         RETURNING link_id`
      ).run(row.id, pgArr(wanted));
      return row;
    });
    await logViews(db, { userId: req.user.id, designIds: wanted, action: 'link', deviceId: deviceIdOf(req) });
    return res.status(201).json({
      success: true,
      data: { id: link.id, token, url: `${PUBLIC_APP_URL}/g/${token}`, expires_at: link.expires_at || null },
    });
  } catch (err) {
    return next(err);
  }
});

// GET /api/gallery/links
router.get('/links', authorize(...GALLERY_SELL), async (req, res, next) => {
  try {
    const db = await getDb();
    const canEdit = GALLERY_EDIT.includes(req.user.role);
    const rows = await db.prepare(
      `SELECT l.id, l.token, l.title, l.created_by, l.view_count, l.created_at, l.expires_at, l.disabled_at,
              u.name AS created_by_name,
              (SELECT COUNT(*) FROM gallery_link_designs ld WHERE ld.link_id = l.id) AS design_count
         FROM gallery_links l
         LEFT JOIN users u ON u.id = l.created_by
        ORDER BY l.created_at DESC, l.id DESC`
    ).all();
    return res.json({
      success: true,
      data: rows.map((r) => ({
        id: r.id,
        title: r.title,
        design_count: Number(r.design_count),
        view_count: Number(r.view_count || 0),
        created_by_name: r.created_by_name || null,
        created_at: r.created_at,
        expires_at: r.expires_at || null,
        disabled_at: r.disabled_at || null,
        url: `${PUBLIC_APP_URL}/g/${r.token}`,
        can_switch_off: canEdit || r.created_by === req.user.id,
      })),
    });
  } catch (err) {
    return next(err);
  }
});

// POST /api/gallery/links/:id/off
router.post('/links/:id/off', authorize(...GALLERY_SELL), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!isId(id)) return fail(res, 404, 'That link was not found.');
    const db = await getDb();
    const link = await db.prepare('SELECT id, created_by FROM gallery_links WHERE id = ?').get(id);
    if (!link) return fail(res, 404, 'That link was not found.');
    if (!GALLERY_EDIT.includes(req.user.role) && link.created_by !== req.user.id) {
      return fail(res, 403, 'Only the person who made this link, or the owner, can switch it off.');
    }
    const row = await db.prepare('UPDATE gallery_links SET disabled_at = COALESCE(disabled_at, NOW()) WHERE id = ? RETURNING id, disabled_at').get(id);
    return res.json({ success: true, data: { id: row.id, disabled_at: row.disabled_at } });
  } catch (err) {
    return next(err);
  }
});

// ---- Watermark (owner) ----
const WM_LOGO_MSG = 'Upload a PNG or JPG logo, 5 MB or smaller.';
const logoUpload = multer({
  storage,
  limits: { fileSize: 5 * MB },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const mime = String(file.mimetype || '').toLowerCase();
    cb(null, ['.png', '.jpg', '.jpeg'].includes(ext) && ['image/png', 'image/jpeg'].includes(mime));
  },
});
function runLogoMulter(req, res, next) {
  logoUpload.single('logo')(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) return fail(res, 400, WM_LOGO_MSG);
    return next(err);
  });
}

// POST /api/gallery/watermark-logo
router.post('/watermark-logo', authorize('owner'), diskGuard, runLogoMulter, async (req, res, next) => {
  const tmp = req.file && req.file.path;
  try {
    if (!req.file) return fail(res, 400, WM_LOGO_MSG);
    let format = null;
    try { format = (await sharp(tmp).metadata()).format; } catch (_e) { format = null; }
    if (format !== 'png' && format !== 'jpeg') return fail(res, 400, WM_LOGO_MSG);
    let rel;
    try { rel = await gm.saveWatermarkLogo(tmp); } catch (e) {
      if (e instanceof gm.GalleryMediaError) return fail(res, 400, WM_LOGO_MSG);
      throw e;
    }
    const db = await getDb();
    const old = await db.prepare("SELECT value FROM settings WHERE key = 'gallery_watermark_logo'").get();
    await db.prepare("UPDATE settings SET value = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE key = 'gallery_watermark_logo'").run(rel, req.user.id);
    clearSettingsCache();
    if (old && old.value && old.value !== rel) gm.removeFiles([old.value]);
    gm.startWatermarkBackfill(getDb);
    return res.json({ success: true, data: { logo_url: ownerFileUrl(req.user, rel) } });
  } catch (err) {
    return next(err);
  } finally {
    if (tmp) { try { fs.unlinkSync(tmp); } catch (_e) { /* gone */ } }
  }
});

// DELETE /api/gallery/watermark-logo
router.delete('/watermark-logo', authorize('owner'), async (req, res, next) => {
  try {
    const db = await getDb();
    const old = await db.prepare("SELECT value FROM settings WHERE key = 'gallery_watermark_logo'").get();
    await db.prepare("UPDATE settings SET value = '', updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE key = 'gallery_watermark_logo'").run(req.user.id);
    clearSettingsCache();
    if (old && old.value) gm.removeFiles([old.value]);
    gm.startWatermarkBackfill(getDb);
    return res.json({ success: true });
  } catch (err) {
    return next(err);
  }
});

// GET /api/gallery/watermark-preview: the newest photo (or a grey sample)
// with today's watermark settings. Never cached.
router.get('/watermark-preview', authorize('owner'), async (req, res, next) => {
  let sample = null;
  try {
    const db = await getDb();
    const s = await gm.watermarkSettings(db);
    const row = await db.prepare(
      `SELECT m.display_path FROM gallery_media m JOIN gallery_designs d ON d.id = m.design_id
        WHERE m.kind = 'photo' AND m.display_path IS NOT NULL AND d.deleted_at IS NULL
        ORDER BY m.id DESC LIMIT 1`
    ).get();
    let rel = null;
    if (row && row.display_path && fs.existsSync(gm.absOf(row.display_path))) {
      try { rel = await gm.makeWatermarked(row.display_path, s, gm.PREVIEW_PREFIX); } catch (_e) {
        return fail(res, 500, "Couldn't make the preview. Try again, or upload the logo again.");
      }
    }
    if (!rel) {
      sample = gm.newTarget('.jpg', 'wm');
      await sharp({ create: { width: 800, height: 600, channels: 3, background: { r: 200, g: 200, b: 200 } } }).jpeg({ quality: 85 }).toFile(sample.abs);
      rel = await gm.makeWatermarked(sample.rel, s, gm.PREVIEW_PREFIX);
    }
    gm.cleanPreviewFiles(rel); // older previews, including ones left by an earlier server run
    res.set('Cache-Control', 'no-store');
    return res.json({ success: true, url: ownerFileUrl(req.user, rel) });
  } catch (err) {
    return next(err);
  } finally {
    if (sample) gm.removeFiles([sample.rel]);
  }
});

// POST /api/gallery/views { design_id, action: 'screenshot' }: the iPhone app
// reports a screenshot taken while this person had a design open. Only
// screenshots come from the app; every other action is logged by the server.
router.post('/views', authorize(...GALLERY_BROWSE), async (req, res, next) => {
  try {
    const b = req.body || {};
    const designId = Number(b.design_id);
    if (b.action !== 'screenshot' || !isId(designId)) return fail(res, 400, 'Pick a design.');
    const db = await getDb();
    // Same rule as opening the design (GET /designs/:idOrCode): only owner and
    // manager may see archived designs; a merged design logs against the kept one.
    const found = await resolveDesign(db, String(designId), { allowArchived: GALLERY_EDIT.includes(req.user.role) });
    if (!found) return fail(res, 404, "We couldn't find that design.");
    await logView(db, { userId: req.user.id, designId: found.design.id, action: 'screenshot', deviceId: deviceIdOf(req) });
    return res.json({ success: true });
  } catch (err) {
    return next(err);
  }
});

// GET /api/gallery/views?design_id=  or  ?user_id=  (owner): who viewed a
// design, or what one person viewed. Newest first, at most 200 rows.
const VIEWS_MAX = 200;
router.get('/views', authorize('owner'), async (req, res, next) => {
  try {
    const designId = Number(req.query.design_id);
    const userId = Number(req.query.user_id);
    const byDesign = isId(designId);
    if (!byDesign && !isId(userId)) return fail(res, 400, 'Pick a design or a person to see who viewed.');
    const db = await getDb();
    const rows = await db.prepare(
      `SELECT v.id, v.user_id, u.name AS user_name, u.role AS user_role, v.design_id, d.code AS design_code,
              v.media_id, v.action, v.device_id, v.created_at
         FROM gallery_view_log v
         LEFT JOIN users u ON u.id = v.user_id
         LEFT JOIN gallery_designs d ON d.id = v.design_id
        WHERE ${byDesign ? 'v.design_id = ?' : 'v.user_id = ?'}
        ORDER BY v.created_at DESC, v.id DESC
        LIMIT ${VIEWS_MAX}`
    ).all(byDesign ? designId : userId);
    return res.json({
      success: true,
      data: rows.map((r) => ({
        id: r.id,
        user_id: r.user_id,
        user_name: r.user_name || null,
        user_role: r.user_role || null,
        design_id: r.design_id,
        design_code: r.design_code || null,
        action: r.action,
        device_id: r.device_id || null,
        created_at: r.created_at,
      })),
    });
  } catch (err) {
    return next(err);
  }
});

// GET /api/gallery/backup-status (owner): when the uploads were last copied off the server
router.get('/backup-status', authorize('owner'), async (_req, res, next) => {
  try {
    const dir = process.env.UPLOADS_DIR || path.join(__dirname, '..', 'uploads');
    let last = null;
    try {
      const text = fs.readFileSync(path.join(dir, '.backup-ok'), 'utf8').trim();
      if (text && !Number.isNaN(Date.parse(text))) last = text;
    } catch (_e) { /* never backed up */ }
    let galleryBytes = null;
    try { galleryBytes = (await gm.galleryDiskUsage()).bytes; } catch (_e) { galleryBytes = null; }
    return res.json({ success: true, data: { last_ok: last, gallery_bytes: galleryBytes } });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
