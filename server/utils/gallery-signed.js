// Signed links for gallery files (spec 2026-12-23 shift pass + gallery lock,
// §4.7 and §9). Nothing under /uploads/gallery/ is served directly any more:
// staff get a short-lived signed link, because an <img> tag cannot send the
// sign-in header. A link names the media, the size, the person it was made
// for and when it ends; the file route checks all four again when it serves.
const crypto = require('crypto');

const LINK_MS = 10 * 60 * 1000;
// The end time is rounded down to the minute, so the same picture keeps the
// same address for a minute and the phone can reuse what it already loaded.
const ROUND_MS = 60 * 1000;

// thumb / display: the gallery screens (owner clean, everyone else watermarked).
// video: in-app viewing; the clean video for the owner, the watermarked copy for
//   everyone else.
// customer_video / share_video: a video shown or sent to a customer; the
//   watermarked copy, except the owner's own with the watermark switch off.
// original: the full-quality file, owner only.
// share: the stamped copy made for sending to a customer.
// customer_thumb / customer_display: the customer copy, watermarked for everyone,
//   used when staff show pictures to a customer on their screen.
// line: an order line picture; any staff who can see the order may open it.
const SIZES = ['thumb', 'display', 'video', 'original', 'share', 'customer_thumb', 'customer_display', 'customer_video', 'share_video', 'line'];

function secret() {
  if (!process.env.JWT_SECRET) throw new Error('JWT_SECRET is required');
  return crypto.createHmac('sha256', process.env.JWT_SECRET).update('gallery-file').digest();
}

function mac(message) {
  return crypto.createHmac('sha256', secret()).update(message).digest('hex').slice(0, 32);
}

function sameMac(expectedHex, given) {
  if (typeof given !== 'string' || !/^[0-9a-f]{32}$/.test(given)) return false;
  return crypto.timingSafeEqual(Buffer.from(expectedHex, 'hex'), Buffer.from(given, 'hex'));
}

const isId = (v) => /^\d{1,10}$/.test(String(v)) && Number(v) > 0;

function signFile({ mediaId, size, userId, expMs }) {
  return mac(`file|${mediaId}|${size}|${userId}|${expMs}`);
}

// q: { mediaId, size, u, e, s } (route params and query together).
// Returns { mediaId, size, userId } or null when the link is wrong or over.
function verifyFileSig(q, nowMs = Date.now()) {
  if (!q || !isId(q.mediaId) || !SIZES.includes(q.size) || !isId(q.u) || !/^\d{1,15}$/.test(String(q.e))) return null;
  const expMs = Number(q.e);
  if (expMs <= nowMs) return null;
  const expected = signFile({ mediaId: Number(q.mediaId), size: q.size, userId: Number(q.u), expMs });
  if (!sameMac(expected, q.s)) return null;
  return { mediaId: Number(q.mediaId), size: q.size, userId: Number(q.u) };
}

const linkEnd = (nowMs) => Math.floor(nowMs / ROUND_MS) * ROUND_MS + LINK_MS;

function fileUrlFor(user, media, size, nowMs = Date.now()) {
  if (!user || !media || !media.id || !SIZES.includes(size)) return null;
  const expMs = linkEnd(nowMs);
  const s = signFile({ mediaId: media.id, size, userId: user.id, expMs });
  return `/api/gallery/file/${media.id}/${size}?u=${user.id}&e=${expMs}&s=${s}`;
}

// Owner-only files that are not a media row: the watermark logo and the
// watermark preview. The signature sits in the path (no query), because the
// settings screen adds its own ?t= to the preview address.
const OWNER_FILE_KINDS = {
  logo: { re: /^[0-9a-f]{32}\.png$/, rel: (name) => `gallery/logo/${name}` },
  preview: { re: /^preview-[0-9a-f]{32}\.jpg$/, rel: (name) => `gallery/wm/${name}` },
};

function ownerFileUrl(user, rel, nowMs = Date.now()) {
  const m = /^gallery\/(?:logo\/([0-9a-f]{32}\.png)|wm\/(preview-[0-9a-f]{32}\.jpg))$/.exec(String(rel || ''));
  if (!user || !m) return null;
  const kind = m[1] ? 'logo' : 'preview';
  const name = m[1] || m[2];
  const expMs = linkEnd(nowMs);
  const s = mac(`owner-file|${kind}|${name}|${user.id}|${expMs}`);
  return `/api/gallery/owner-file/${user.id}/${expMs}/${s}/${kind}/${name}`;
}

// Returns { userId, rel } or null.
function verifyOwnerFile(p, nowMs = Date.now()) {
  // Own keys only: kind=constructor must be a plain refusal, not a crash.
  const kind = p && Object.prototype.hasOwnProperty.call(OWNER_FILE_KINDS, p.kind) ? OWNER_FILE_KINDS[p.kind] : null;
  if (!kind || !kind.re.test(String(p.name)) || !isId(p.u) || !/^\d{1,15}$/.test(String(p.e))) return null;
  if (Number(p.e) <= nowMs) return null;
  if (!sameMac(mac(`owner-file|${p.kind}|${p.name}|${Number(p.u)}|${Number(p.e)}`), p.s)) return null;
  return { userId: Number(p.u), rel: kind.rel(p.name) };
}

// ---- Order line pictures ----

// The gallery-relative path ("gallery/...") a stored picture address points
// at, or null when it is not a gallery picture.
function galleryRelOf(imageUrl) {
  if (!imageUrl) return null;
  const bare = String(imageUrl).replace(/[?#].*$/, '');
  const m = bare.match(/(?:^|\/)uploads\/(gallery\/.+)$/) || bare.match(/^\/?(gallery\/.+)$/);
  return m ? m[1] : null;
}

// A Postgres text[] literal; every element quoted, so commas and braces in a
// stored address cannot break it.
const textArray = (list) => `{${list.map((v) => `"${String(v).replace(/[\\"]/g, (c) => `\\${c}`)}"`).join(',')}}`;

// Media rows for many gallery paths at once: Map rel -> row (display or
// thumb path match, design not deleted for good).
async function mediaForRels(db, rels) {
  const out = new Map();
  const uniq = [...new Set(rels.filter(Boolean))];
  if (!uniq.length) return out;
  const rows = await db.prepare(
    `SELECT m.* FROM gallery_media m JOIN gallery_designs d ON d.id = m.design_id
      WHERE (m.display_path = ANY(?::text[]) OR m.thumb_path = ANY(?::text[])) AND d.deleted_at IS NULL
      ORDER BY m.id`
  ).all(textArray(uniq), textArray(uniq));
  for (const r of rows) {
    if (uniq.includes(r.display_path) && !out.has(r.display_path)) out.set(r.display_path, r);
    if (uniq.includes(r.thumb_path) && !out.has(r.thumb_path)) out.set(r.thumb_path, r);
  }
  return out;
}

// A picture on an order line as the viewer should get it: a gallery picture
// becomes a signed link to the copy this person may see; any other address is
// returned unchanged. A gallery picture whose design is gone gives null (the
// raw path would only be a broken picture now).
async function lineImageUrl(db, user, imageUrl) {
  const rel = galleryRelOf(imageUrl);
  if (!rel) return imageUrl || null;
  const media = (await mediaForRels(db, [rel])).get(rel);
  return media ? fileUrlFor(user, media, 'line') : null;
}

// The same for a list of rows in one query: rewrites row[field] in place.
async function signLineImages(db, user, rows, fields) {
  const list = (rows || []).filter(Boolean);
  const names = Array.isArray(fields) ? fields : [fields];
  const rels = [];
  for (const r of list) for (const f of names) { const rel = galleryRelOf(r[f]); if (rel) rels.push(rel); }
  if (!rels.length) return rows;
  const byRel = await mediaForRels(db, rels);
  for (const r of list) {
    for (const f of names) {
      const rel = galleryRelOf(r[f]);
      if (!rel) continue;
      const media = byRel.get(rel);
      r[f] = media ? fileUrlFor(user, media, 'line') : null;
    }
  }
  return rows;
}

module.exports = {
  SIZES,
  LINK_MS,
  signFile,
  verifyFileSig,
  fileUrlFor,
  ownerFileUrl,
  verifyOwnerFile,
  galleryRelOf,
  mediaForRels,
  lineImageUrl,
  signLineImages,
};
