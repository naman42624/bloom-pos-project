// Public (no login) gallery link data, reached from a customer link /g/<token>.
// Returns only code, kind and picture addresses. No ids, prices, notes, tags,
// counts or staff names. Built field by field, never a spread of a row.
const express = require('express');
const router = express.Router();
const { getDb: getAsyncDb } = require('../config/database-async');
const { url } = require('../utils/gallery-query');

// Own in-memory per-IP fixed-window limiter (same shape as routes/price-public.js,
// deliberately not sharing state with it).
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX = 30;
const rateLimitBuckets = new Map();

function isRateLimited(ip) {
  if (rateLimitBuckets.size > 10000) rateLimitBuckets.clear();
  const now = Date.now();
  const bucket = rateLimitBuckets.get(ip);
  if (!bucket || now - bucket.windowStart >= RATE_LIMIT_WINDOW_MS) {
    rateLimitBuckets.set(ip, { count: 1, windowStart: now });
    return false;
  }
  bucket.count += 1;
  return bucket.count > RATE_LIMIT_MAX;
}

const TOKEN_RE = /^[A-Za-z0-9_-]{32}$/;

const mediaOut = (m) => ({
  kind: m.kind,
  thumb_url: url(m.thumb_path),
  display_url: url(m.display_path),
  poster_url: url(m.poster_path),
  video_url: url(m.video_path),
});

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
    if (!TOKEN_RE.test(token)) return ended();
    const link = await db.prepare(
      `SELECT id, title FROM gallery_links
        WHERE token = ? AND disabled_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())`
    ).get(token);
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
    const designs = [];
    for (const r of rows) {
      if (seen.has(r.design_id)) continue;
      seen.add(r.design_id);
      const media = await db.prepare(
        `SELECT kind, thumb_path, display_path, poster_path, video_path FROM gallery_media
          WHERE design_id = ?
          ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END, sort_order, id`
      ).all(r.design_id, r.cover_media_id || 0);
      if (!media.length) continue;
      const cover = mediaOut(media[0]);
      designs.push({ code: r.code, ...cover, media: media.map(mediaOut) });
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

module.exports = router;
