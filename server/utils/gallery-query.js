// List SQL and serializers for the photo gallery browse routes.
// Every value is a bound parameter. The only text put into SQL is made of
// fixed fragments and "?" placeholders.
const { canSeePrice } = require('./gallery-access');
const { fileUrlFor } = require('./gallery-signed');
const { readyVideoCopy } = require('./gallery-media');

const DEFAULT_LIMIT = 60;
const MAX_LIMIT = 120;
const SORTS = ['best', 'newest', 'shared', 'ordered'];

// Gallery files are refused at /uploads/gallery; pictures go out as signed links.
// Signed link to one size of a media row for this viewer, or null when the
// row has no such file.
const fileUrl = (viewer, id, has, size) => (has ? fileUrlFor(viewer, { id }, size) : null);
// The video link for one media row. clean (by default: the owner looking in
// the app) links the clean video; otherwise only the watermarked copy, and
// until there is one video_unavailable (the app shows the poster). size is the
// link to sign; settings lets an out-of-date copy be queued for rebuilding.
function videoFields(db, viewer, m, { size = 'video', clean = viewer.role === 'owner', settings } = {}) {
  if (m.kind !== 'video') return { video_url: null };
  if (clean || readyVideoCopy(db, m, settings)) return { video_url: fileUrl(viewer, m.id, m.video_path, size) };
  return { video_url: null, video_unavailable: true };
}

const num = (v) => (v === null || v === undefined ? null : Number(v));

function positiveInt(v, fallback) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

// Positive integers only; junk is ignored.
function parseIds(raw) {
  if (raw === undefined || raw === null) return [];
  const out = [];
  for (const part of String(raw).split(',')) {
    const t = part.trim();
    if (/^\d{1,9}$/.test(t) && Number(t) > 0 && !out.includes(Number(t))) out.push(Number(t));
  }
  return out;
}

function escapeLike(s) {
  return String(s).replace(/[\\%_]/g, (c) => `\\${c}`);
}

// Counted sales rule (same as the customer profile).
const COUNTED_SALE = "s.status <> 'cancelled' AND s.undone_at IS NULL AND s.entry_mode IS DISTINCT FROM 'close_topup'";

const LIVE = 'd.archived_at IS NULL AND d.merged_into_id IS NULL AND d.deleted_at IS NULL';
// Archived by hand (not merged away). Only editors may list these.
const ARCHIVED = 'd.archived_at IS NOT NULL AND d.merged_into_id IS NULL AND d.deleted_at IS NULL';
const NO_TAGS = 'NOT EXISTS (SELECT 1 FROM gallery_design_tags nt WHERE nt.design_id = d.id)';

// Filters shared by the list and the total. Returns { where, params }.
// opts.archived lists archived designs instead of live ones (editors only;
// the route checks the role).
function buildFilters(query, opts = {}) {
  const where = [opts.archived ? ARCHIVED : LIVE];
  const params = [];
  const typeId = positiveInt(query.type_id, null);
  if (typeId) { where.push('d.type_id = ?'); params.push(typeId); }
  const tagIds = parseIds(query.tag_ids);
  if (tagIds.length) {
    where.push(`(SELECT COUNT(DISTINCT dt.tag_id) FROM gallery_design_tags dt WHERE dt.design_id = d.id AND dt.tag_id IN (${tagIds.map(() => '?').join(', ')})) = ?`);
    params.push(...tagIds, tagIds.length);
  }
  if (String(query.best) === '1') where.push('d.is_best = 1');
  if (String(query.to_tag) === '1') where.push(NO_TAGS);
  const q = typeof query.q === 'string' ? query.q.trim().slice(0, 100) : '';
  if (q) {
    const like = `%${escapeLike(q)}%`;
    where.push(`(d.code ILIKE ? OR COALESCE(d.title, '') ILIKE ?
      OR EXISTS (SELECT 1 FROM gallery_design_tags qt JOIN gallery_tags g ON g.id = qt.tag_id WHERE qt.design_id = d.id AND g.name ILIKE ?)
      OR EXISTS (SELECT 1 FROM gallery_designs mc WHERE mc.merged_into_id = d.id AND mc.code ILIKE ?))`);
    params.push(like, like, like, like);
  }
  return { where: where.join(' AND '), params };
}

function orderBy(sort) {
  const date = 'COALESCE(c.taken_at, d.created_at) DESC, d.id DESC';
  if (sort === 'newest') return date;
  if (sort === 'shared') return `COALESCE(d.share_count, 0) DESC, ${date}`;
  if (sort === 'ordered') return `COALESCE(oc.n, 0) DESC, ${date}`;
  return `COALESCE(d.is_best, 0) DESC, ${date}`;
}

// Most ordered: one pre-counted table of counted sale lines per design, with a
// merged-away design's lines counted for the design it was merged into.
function sortJoin(sort) {
  if (sort !== 'ordered') return '';
  return `LEFT JOIN (SELECT COALESCE(gd.merged_into_id, gd.id) AS did, COUNT(*) AS n
                       FROM sale_items si
                       JOIN sales s ON s.id = si.sale_id
                       JOIN gallery_designs gd ON gd.id = si.gallery_design_id
                      WHERE ${COUNTED_SALE}
                      GROUP BY 1) oc ON oc.did = d.id`;
}

function parsePaging(query) {
  const limit = Math.min(positiveInt(query.limit, DEFAULT_LIMIT), MAX_LIMIT);
  const page = positiveInt(query.page, 1);
  return { limit, offset: (page - 1) * limit };
}

// Ids of every live design a list filter matches, in list order, capped.
// LEFT JOIN on the cover so designs without media are kept.
async function filterDesignIds(db, query, cap) {
  const sort = SORTS.includes(query.sort) ? query.sort : 'best';
  const { where, params } = buildFilters(query);
  const rows = await db.prepare(
    `SELECT d.id
       FROM gallery_designs d
       LEFT JOIN gallery_media c ON c.id = d.cover_media_id
       ${sortJoin(sort)}
      WHERE ${where}
      ORDER BY ${orderBy(sort)}
      LIMIT ?`
  ).all(...params, cap);
  return rows.map((r) => r.id);
}

// opts.viewer: the signed-in user; picture links are signed for them.
async function listDesigns(db, query, opts = {}) {
  const sort = SORTS.includes(query.sort) ? query.sort : 'best';
  const { limit, offset } = parsePaging(query);
  const { where, params } = buildFilters(query, opts);
  const rows = await db.prepare(
    `SELECT d.id, d.code, d.title, d.type_id, d.is_best,
            c.id AS cover_id, c.kind AS cover_kind, c.thumb_path AS cover_thumb, c.display_path AS cover_display,
            (SELECT COUNT(*) FROM gallery_media m WHERE m.design_id = d.id) AS media_count,
            EXISTS (SELECT 1 FROM gallery_media v WHERE v.design_id = d.id AND v.kind = 'video') AS has_video
       FROM gallery_designs d
       LEFT JOIN gallery_media c ON c.id = d.cover_media_id
       ${sortJoin(sort)}
      WHERE ${where}
      ORDER BY ${orderBy(sort)}
      LIMIT ? OFFSET ?`
  ).all(...params, limit, offset);
  const total = await db.prepare(
    `SELECT COUNT(*) AS n FROM gallery_designs d WHERE ${where}`
  ).get(...params);
  const toTag = await db.prepare(
    `SELECT COUNT(*) AS n FROM gallery_designs d WHERE ${LIVE} AND ${NO_TAGS}`
  ).get();
  return {
    data: rows.map((r) => ({
      id: r.id,
      code: r.code,
      title: r.title || null,
      type_id: r.type_id,
      is_best: Number(r.is_best) === 1,
      cover: r.cover_kind ? {
        kind: r.cover_kind,
        thumb_url: fileUrl(opts.viewer, r.cover_id, r.cover_thumb, 'thumb'),
        display_url: fileUrl(opts.viewer, r.cover_id, r.cover_display, 'display'),
      } : null,
      media_count: Number(r.media_count),
      has_video: r.has_video === true || r.has_video === 't',
    })),
    total: Number(total.n),
    to_tag_count: Number(toTag.n),
  };
}

// Finds a design by numeric id or by code (any case) and follows one merge hop.
// Returns { design, resolvedFrom } or null. opts.allowArchived (editors only)
// also returns a design that was archived by hand.
async function resolveDesign(db, idOrCode, opts = {}) {
  const raw = String(idOrCode || '').trim();
  if (!raw) return null;
  const hit = /^\d+$/.test(raw) && raw.length <= 9
    ? await db.prepare('SELECT * FROM gallery_designs WHERE id = ?').get(Number(raw))
    : await db.prepare('SELECT * FROM gallery_designs WHERE LOWER(code) = LOWER(?)').get(raw);
  if (!hit || hit.deleted_at) return null;
  if (hit.merged_into_id) {
    const kept = await db.prepare('SELECT * FROM gallery_designs WHERE id = ?').get(hit.merged_into_id);
    if (!kept || kept.deleted_at || (kept.archived_at && !opts.allowArchived)) return null;
    return { design: kept, resolvedFrom: hit.code };
  }
  if (hit.archived_at && !opts.allowArchived) return null;
  return { design: hit, resolvedFrom: null };
}

// Price per piece as typed at the counter (GST included, before discount).
// gross_amount is quantity x shelf price; older lines fall back to price + GST.
function shelfPrice(r) {
  const qty = Number(r.quantity) || 1;
  const round2 = (n) => Math.round(n * 100) / 100;
  if (r.gross_amount !== null && r.gross_amount !== undefined) return round2(Number(r.gross_amount) / qty);
  return round2(Number(r.unit_price) + Number(r.tax_amount || 0) / qty);
}

// viewer: the signed-in user. Picture links are signed for them; the
// full-quality original is only linked for the owner.
async function designDetail(db, design, resolvedFrom, viewer) {
  const role = viewer.role;
  const type = await db.prepare('SELECT id, name FROM gallery_types WHERE id = ?').get(design.type_id);
  const tags = await db.prepare(
    `SELECT g.id, g.tag_group, g.name FROM gallery_design_tags dt JOIN gallery_tags g ON g.id = dt.tag_id
      WHERE dt.design_id = ? ORDER BY g.tag_group, LOWER(g.name), g.id`
  ).all(design.id);
  const media = await db.prepare(
    `SELECT m.id, m.kind, m.display_path, m.thumb_path, m.hq_path, m.video_path, m.poster_path,
            m.wm_video_path, m.wm_video_version,
            nm.id AS near_media_id, nd.id AS near_design_id, nd.code AS near_code
       FROM gallery_media m
       LEFT JOIN gallery_media nm ON nm.id = m.near_duplicate_of
       LEFT JOIN gallery_designs nd ON nd.id = nm.design_id
      WHERE m.design_id = ?
      ORDER BY CASE WHEN m.id = ? THEN 0 ELSE 1 END, m.sort_order, m.id`
  ).all(design.id, design.cover_media_id || 0);
  const merged = await db.prepare('SELECT code FROM gallery_designs WHERE merged_into_id = ? ORDER BY id').all(design.id);
  const out = {
    id: design.id,
    code: design.code,
    title: design.title || null,
    type: type ? { id: type.id, name: type.name } : null,
    is_best: Number(design.is_best) === 1,
    archived: !!design.archived_at,
    tags: tags.map((t) => ({ id: t.id, tag_group: t.tag_group, name: t.name })),
    media: media.map((m) => ({
      id: m.id,
      kind: m.kind,
      display_url: fileUrl(viewer, m.id, m.display_path, 'display'),
      thumb_url: fileUrl(viewer, m.id, m.thumb_path, 'thumb'),
      hq_url: role === 'owner' ? fileUrl(viewer, m.id, m.hq_path, 'original') : null,
      ...videoFields(db, viewer, m),
      poster_url: fileUrl(viewer, m.id, m.poster_path, 'display'),
      near_duplicate: m.near_media_id ? { media_id: m.near_media_id, design_id: m.near_design_id, code: m.near_code } : null,
    })),
    share_count: Number(design.share_count || 0),
    merged_codes: merged.map((r) => r.code),
  };
  if (resolvedFrom) out.resolved_from = resolvedFrom;
  if (canSeePrice(role)) {
    const sold = await db.prepare(
      `SELECT s.created_at AS date, si.unit_price, si.quantity, si.gross_amount, si.tax_amount
         FROM sale_items si
         JOIN sales s ON s.id = si.sale_id
         JOIN gallery_designs gd ON gd.id = si.gallery_design_id
        WHERE COALESCE(gd.merged_into_id, gd.id) = ? AND ${COUNTED_SALE}
        ORDER BY s.created_at DESC, si.id DESC
        LIMIT 5`
    ).all(design.id);
    out.price = {
      min: num(design.price_min),
      max: num(design.price_max),
      note: design.price_note || null,
      last_sold: sold.map((r) => ({ date: r.date, unit_price: shelfPrice(r), quantity: Number(r.quantity) })),
    };
  }
  return out;
}

module.exports = { filterDesignIds, listDesigns, resolveDesign, designDetail, parseIds, escapeLike, videoFields };
