// Public (no login) gallery link data, reached from a customer link /g/<token>.
// Returns only code, kind and picture addresses. No ids, prices, notes, tags,
// counts or staff names. Built field by field, never a spread of a row.
const express = require('express');
const router = express.Router();
const { getDb: getAsyncDb } = require('../config/database-async');
const gm = require('../utils/gallery-media');
const { sendGalleryFile } = require('./gallery-files');

// Own in-memory per-IP fixed-window limiter (same shape as routes/price-public.js,
// deliberately not sharing state with it).
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX = 30;
const rateLimitBuckets = new Map();
// Pictures have their own bucket of the same shape: one page can hold 200
// designs, each with a thumbnail, so they cannot share the page's 30.
const FILE_RATE_LIMIT_MAX = 600;
const fileRateLimitBuckets = new Map();

function isRateLimited(ip, buckets = rateLimitBuckets, max = RATE_LIMIT_MAX) {
  if (buckets.size > 10000) buckets.clear();
  const now = Date.now();
  const bucket = buckets.get(ip);
  if (!bucket || now - bucket.windowStart >= RATE_LIMIT_WINDOW_MS) {
    buckets.set(ip, { count: 1, windowStart: now });
    return false;
  }
  bucket.count += 1;
  return bucket.count > max;
}

const TOKEN_RE = /^[A-Za-z0-9_-]{32}$/;

// Only ever the watermarked copies, through this link's own file route:
// there is no fallback to a clean path.
const fileUrl = (token, m, size) => `/api/gallery-public/${token}/file/${m.id}/${size}`;
const mediaOut = (db, token, m, settings) => ({
  kind: m.kind,
  thumb_url: fileUrl(token, m, 'thumb'),
  display_url: fileUrl(token, m, 'display'),
  poster_url: m.kind === 'video' ? fileUrl(token, m, 'display') : null,
  // Only the watermarked video. Without it the page shows the poster.
  ...videoOut(db, token, m, settings),
});

function videoOut(db, token, m, settings) {
  if (m.kind !== 'video') return { video_url: null };
  return gm.readyVideoCopy(db, m, settings)
    ? { video_url: fileUrl(token, m, 'video') }
    : { video_url: null, video_unavailable: true };
}

// The live link for a token, or null.
async function liveLink(db, token) {
  if (!TOKEN_RE.test(token)) return null;
  return db.prepare(
    `SELECT id, title FROM gallery_links
      WHERE token = ? AND disabled_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())`
  ).get(token);
}

router.get('/:token', async (req, res) => {
  try {
    if (isRateLimited(req.ip)) {
      return res.status(429).json({ success: false, message: 'Too many requests — please try again in a minute.' });
    }
    const db = await getAsyncDb();
    const shop = await db.prepare("SELECT value FROM settings WHERE key = 'shop_name'").get();
    const wa = await db.prepare("SELECT value FROM settings WHERE key = 'gallery_whatsapp_number'").get();
    const shopName = (shop && shop.value) || 'Our shop';
    const whatsapp = (wa && String(wa.value || '').trim()) || null;
    const ended = () => res.status(410).json({ success: false, ended: true, shop_name: shopName, whatsapp });

    const token = String(req.params.token || '');
    const link = await liveLink(db, token);
    if (!link) return ended();

    // Resolve through merges, drop archived, de-duplicate, keep stored order.
    const rows = await db.prepare(
      `SELECT k.id AS design_id, k.code, k.cover_media_id
         FROM gallery_link_designs ld
         JOIN gallery_designs d ON d.id = ld.design_id
         JOIN gallery_designs k ON k.id = COALESCE(d.merged_into_id, d.id)
        WHERE ld.link_id = ? AND k.archived_at IS NULL AND k.merged_into_id IS NULL
        ORDER BY ld.sort_order, ld.design_id`
    ).all(link.id);
    const seen = new Set();
    const uniq = [];
    for (const r of rows) {
      if (seen.has(r.design_id)) continue;
      seen.add(r.design_id);
      uniq.push(r);
    }
    // One query for every design's media, whatever the link size.
    const byDesign = new Map();
    if (uniq.length) {
      const all = await db.prepare(
        `SELECT m.id, m.design_id, m.kind, m.thumb_path, m.display_path, m.poster_path, m.video_path,
               m.wm_thumb_path, m.wm_display_path, m.wm_version, m.wm_video_path, m.wm_video_version
           FROM gallery_media m
           JOIN gallery_designs k ON k.id = m.design_id
          WHERE m.design_id = ANY(?::int[])
          ORDER BY m.design_id, CASE WHEN m.id = k.cover_media_id THEN 0 ELSE 1 END, m.sort_order, m.id`
      ).all(`{${uniq.map((r) => r.design_id).join(',')}}`);
      for (const m of all) {
        if (!byDesign.has(m.design_id)) byDesign.set(m.design_id, []);
        byDesign.get(m.design_id).push(m);
      }
    }
    const wmSettings = await gm.watermarkSettings(db);
    const flat = [];
    for (const r of uniq) for (const m of byDesign.get(r.design_id) || []) flat.push(m);
    const wms = await gm.mapLimit(flat, 4, (m) => gm.ensureMediaWatermarks(db, m, wmSettings));
    const wmOf = new Map(flat.map((m, i) => [m.id, wms[i]]));
    const designs = [];
    for (const r of uniq) {
      const media = (byDesign.get(r.design_id) || []);
      if (!media.length || !wmOf.get(media[0].id)) continue; // cover copy failed: leave the design out
      const outs = media.filter((m) => wmOf.get(m.id)).map((m) => mediaOut(db, token, m, wmSettings));
      designs.push({ code: r.code, ...outs[0], media: outs });
    }
    if (!designs.length) return ended();

    await db.prepare('UPDATE gallery_links SET view_count = COALESCE(view_count, 0) + 1 WHERE id = ?').run(link.id);
    return res.json({ success: true, data: { shop_name: shopName, title: link.title, whatsapp, designs } });
  } catch (error) {
    // Public route: never send internal error details to a customer.
    console.error('public gallery link failed:', error.message);
    return res.status(500).json({ success: false, message: 'Something went wrong — please try again.' });
  }
});

// GET /api/gallery-public/:token/file/:mediaId/:size  (thumb | display | video)
// One picture or video of a design on this live link: always the watermarked copy.
const PUBLIC_SIZES = ['thumb', 'display', 'video'];
router.get('/:token/file/:mediaId/:size', async (req, res) => {
  const notFound = () => res.status(404).json({ success: false, message: 'Not found' });
  try {
    if (isRateLimited(req.ip, fileRateLimitBuckets, FILE_RATE_LIMIT_MAX)) {
      return res.status(429).json({ success: false, message: 'Too many requests — please try again in a minute.' });
    }
    const { size } = req.params;
    if (!PUBLIC_SIZES.includes(size) || !/^\d{1,10}$/.test(req.params.mediaId)) return notFound();
    const db = await getAsyncDb();
    const link = await liveLink(db, String(req.params.token || ''));
    if (!link) return notFound();
    // The media must belong to a design on this link (after merges), not archived.
    const m = await db.prepare(
      `SELECT m.* FROM gallery_media m
         JOIN gallery_designs k ON k.id = m.design_id
        WHERE m.id = ? AND k.archived_at IS NULL AND k.merged_into_id IS NULL AND k.deleted_at IS NULL
          AND EXISTS (SELECT 1 FROM gallery_link_designs ld JOIN gallery_designs d ON d.id = ld.design_id
                       WHERE ld.link_id = ? AND COALESCE(d.merged_into_id, d.id) = k.id)`
    ).get(Number(req.params.mediaId), link.id);
    if (!m) return notFound();
    if (size === 'video') {
      const copy = gm.readyVideoCopy(db, m, await gm.watermarkSettings(db));
      return copy ? sendGalleryFile(res, copy) : notFound();
    }
    const wm = await gm.ensureMediaWatermarks(db, m, await gm.watermarkSettings(db));
    if (!wm) return notFound();
    return sendGalleryFile(res, size === 'thumb' ? wm.wm_thumb_path : wm.wm_display_path);
  } catch (error) {
    console.error('public gallery file failed:', error.message);
    return res.status(500).json({ success: false, message: 'Something went wrong — please try again.' });
  }
});

module.exports = router;
