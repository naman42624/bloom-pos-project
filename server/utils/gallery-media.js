// Media helpers for the photo gallery: photo and video processing, hashing,
// the stamped share copy and small file utilities. No routes live here.
// Paths returned are relative to server/uploads, e.g. gallery/<32 hex>.jpg.
// processPhoto returns taken_at as a wall-clock string 'YYYY-MM-DD HH:MM:SS' or null.
const { execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const { cachedSetting } = require('./settings-cache');

const UPLOADS_DIR = path.join(__dirname, '..', 'uploads');
const GALLERY_DIR = path.join(__dirname, '..', 'uploads', 'gallery');

let ffmpegPath = null;
try {
  ffmpegPath = require('ffmpeg-static');
  if (!ffmpegPath || !fs.existsSync(ffmpegPath)) ffmpegPath = null;
} catch (_e) {
  ffmpegPath = null;
}

const HQ_EDGE = 2560;
const DISPLAY_EDGE = 1280;
const THUMB_EDGE = 320;
const HEIC_BRANDS = ['heic', 'heix', 'mif1', 'hevc', 'heim', 'heis', 'hevm', 'hevs', 'msf1'];

class GalleryMediaError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'GalleryMediaError';
    this.code = code;
  }
}

function ensureDir() {
  fs.mkdirSync(GALLERY_DIR, { recursive: true });
}

function randomName(ext, prefix = '') {
  const e = ext ? (String(ext).startsWith('.') ? String(ext) : `.${ext}`) : '';
  return `${prefix}${crypto.randomBytes(16).toString('hex')}${e.toLowerCase()}`;
}

// Makes a fresh relative path (gallery/<hex>.<ext>) and its absolute twin.
// `sub` puts it in a sub-folder of gallery/ (created on demand).
function newTarget(ext, sub, prefix = '') {
  const rel = sub ? `gallery/${sub}/${randomName(ext, prefix)}` : `gallery/${randomName(ext, prefix)}`;
  const abs = path.join(UPLOADS_DIR, rel);
  if (sub) fs.mkdirSync(path.dirname(abs), { recursive: true });
  return { rel, abs };
}

function absOf(rel) {
  return path.join(UPLOADS_DIR, rel);
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('error', reject).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex')));
  });
}

// 64-bit difference hash: 9x8 greyscale, each bit says left pixel > right pixel.
async function dHash(input) {
  const { data } = await sharp(input).rotate().greyscale().resize(9, 8, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true });
  let bits = '';
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) bits += data[y * 9 + x] > data[y * 9 + x + 1] ? '1' : '0';
  let hex = '';
  for (let i = 0; i < 64; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  return hex;
}

function hamming(a, b) {
  let d = 0;
  for (let i = 0; i < 16; i++) {
    let x = parseInt(a[i], 16) ^ parseInt(b[i], 16);
    while (x) { d += x & 1; x >>= 1; }
  }
  return d;
}

function removeFiles(relPaths) {
  try {
    for (const rel of relPaths || []) {
      if (!rel) continue;
      try { fs.unlinkSync(absOf(rel)); } catch (_e) { /* already gone */ }
    }
  } catch (_e) { /* never throws */ }
}

// Files the server removed on purpose. The nightly backup reads this count so
// its delete guard allows them. A missing or non-numeric file counts as 0.
const ALLOW_FILE = '.backup-allow-deletes';
function noteDeletedFiles(n) {
  const add = Math.floor(Number(n));
  if (!Number.isFinite(add) || add <= 0) return;
  try {
    const file = path.join(process.env.UPLOADS_DIR || UPLOADS_DIR, ALLOW_FILE);
    let cur = 0;
    try {
      const t = fs.readFileSync(file, 'utf8').trim();
      if (/^\d+$/.test(t)) cur = Number(t);
    } catch (_e) { /* no file yet */ }
    fs.writeFileSync(file, String(cur + add));
  } catch (_e) { /* never throws */ }
}

// Total size and count of files under <uploads>/gallery, skipping tmp/.
async function galleryDiskUsage() {
  let bytes = 0;
  let files = 0;
  const walk = async (dir, top) => {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      if (top && e.name === 'tmp') continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) await walk(p, false);
      else if (e.isFile()) {
        try { bytes += (await fs.promises.stat(p)).size; files += 1; } catch (err) { if (err.code !== 'ENOENT') throw err; }
      }
    }
  };
  await walk(GALLERY_DIR, true);
  return { bytes, files };
}

// Removes the files and reports how many were really there and their size.
function removeFilesCounted(relPaths) {
  let count = 0;
  let bytes = 0;
  for (const rel of relPaths || []) {
    if (!rel) continue;
    try {
      const f = absOf(rel);
      const size = fs.statSync(f).size;
      fs.unlinkSync(f);
      count += 1;
      bytes += size;
    } catch (_e) { /* already gone */ }
  }
  return { count, bytes };
}

async function freeDiskMb(dir) {
  const s = await fs.promises.statfs(dir);
  return Math.floor((Number(s.bavail) * Number(s.bsize)) / (1024 * 1024));
}

function isHeic(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const b = Buffer.alloc(16);
    const n = fs.readSync(fd, b, 0, 16, 0);
    if (n < 12 || b.toString('latin1', 4, 8) !== 'ftyp') return false;
    return HEIC_BRANDS.includes(b.toString('latin1', 8, 12));
  } catch (_e) {
    return false;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch (_e) { /* ignore */ }
  }
}

// Finds DateTimeOriginal (tag 0x9003) by walking the TIFF structure in the
// EXIF block. Falls back to the first date-shaped string in the buffer.
function readTakenAt(exif) {
  if (!exif) return null;
  let text = null;
  try {
    let off = exif.toString('latin1', 0, 4) === 'Exif' ? 6 : 0;
    const base = off;
    const le = exif.toString('latin1', off, off + 2) === 'II';
    const u16 = (o) => (le ? exif.readUInt16LE(o) : exif.readUInt16BE(o));
    const u32 = (o) => (le ? exif.readUInt32LE(o) : exif.readUInt32BE(o));
    const findTag = (ifdOff, tag) => {
      const start = base + ifdOff;
      const count = u16(start);
      for (let i = 0; i < count; i++) {
        const e = start + 2 + i * 12;
        if (u16(e) === tag) return { type: u16(e + 2), count: u32(e + 4), valueOff: e + 8 };
      }
      return null;
    };
    const ifd0 = u32(base + 4);
    const exifPtr = findTag(ifd0, 0x8769);
    if (exifPtr) {
      const t = findTag(u32(exifPtr.valueOff), 0x9003);
      if (t && t.type === 2 && t.count >= 19) {
        const o = base + u32(t.valueOff);
        text = exif.toString('latin1', o, o + 19);
      }
    }
  } catch (_e) { /* fall through to the text scan */ }
  const re = /(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/;
  const m = re.exec(text || exif.toString('latin1'));
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number);
  if (y < 1990 || mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return null;
  // Wall-clock string as written in the EXIF. A string (not a Date) so node-pg
  // sends the same digits to a TIMESTAMP column whatever the server time zone.
  const p2 = (n) => String(n).padStart(2, '0');
  return `${String(y).padStart(4, '0')}-${p2(mo)}-${p2(d)} ${p2(h)}:${p2(mi)}:${p2(s)}`;
}

async function processPhoto(tmpPath) {
  if (isHeic(tmpPath)) throw new GalleryMediaError('HEIC', 'HEIC photo');
  ensureDir();
  const written = [];
  try {
    let meta;
    try {
      meta = await sharp(tmpPath).metadata();
      if (!meta.width || !meta.height) throw new Error('no size');
    } catch (_e) {
      throw new GalleryMediaError('BAD_IMAGE', 'Not a readable image');
    }
    const taken_at = readTakenAt(meta.exif);
    const hq = newTarget('.jpg');
    const display = newTarget('.jpg');
    const thumb = newTarget('.jpg');
    let info;
    try {
      // sharp drops all metadata (EXIF, GPS) unless withMetadata is called.
      written.push(hq.rel);
      info = await sharp(tmpPath).rotate()
        .resize(HQ_EDGE, HQ_EDGE, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 85, mozjpeg: true }).toFile(hq.abs);
      written.push(display.rel);
      await sharp(hq.abs).resize(DISPLAY_EDGE, DISPLAY_EDGE, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 82, mozjpeg: true }).toFile(display.abs);
      written.push(thumb.rel);
      await sharp(hq.abs).resize(THUMB_EDGE, THUMB_EDGE, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 75, mozjpeg: true }).toFile(thumb.abs);
    } catch (_e) {
      throw new GalleryMediaError('BAD_IMAGE', 'Could not process image');
    }
    const phash = await dHash(hq.abs);
    return {
      hq_path: hq.rel,
      display_path: display.rel,
      thumb_path: thumb.rel,
      width: info.width,
      height: info.height,
      bytes: fs.statSync(hq.abs).size,
      taken_at,
      phash,
    };
  } catch (e) {
    removeFiles(written);
    throw e;
  }
}

function runFfmpeg(args, timeout = 180000) {
  return new Promise((resolve) => {
    if (!ffmpegPath) return resolve({ ok: false, stderr: 'ffmpeg not found' });
    execFile(ffmpegPath, args, { timeout, maxBuffer: 16 * 1024 * 1024 }, (err, _out, stderr) => {
      resolve({ ok: !err, stderr: String(stderr || '') });
    });
  });
}

function parseProbe(stderr) {
  const dur = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
  const vid = /Video:[^\n]*?,\s*(\d{2,5})x(\d{2,5})/.exec(stderr);
  if (!dur || !vid) return null;
  let width = Number(vid[1]);
  let height = Number(vid[2]);
  const rot = /rotation of (-?\d+(?:\.\d+)?) degrees/.exec(stderr);
  if (rot && Math.abs(Math.round(Number(rot[1])) % 180) === 90) [width, height] = [height, width];
  return { duration_seconds: Number(dur[1]) * 3600 + Number(dur[2]) * 60 + Number(dur[3]), width, height };
}

async function processVideo(tmpPath, ext) {
  ensureDir();
  const written = [];
  try {
    const probe = parseProbe((await runFfmpeg(['-hide_banner', '-i', tmpPath])).stderr);
    if (!probe) throw new GalleryMediaError('BAD_VIDEO', 'Not a readable video');
    const e = String(ext || '').toLowerCase().replace(/^\./, '');
    const outExt = ['mp4', 'mov', 'm4v'].includes(e) ? `.${e}` : '.mp4';
    const video = newTarget(outExt);
    written.push(video.rel);
    // Drops data streams (Apple location track) and every metadata tag.
    const strip = await runFfmpeg(['-y', '-hide_banner', '-loglevel', 'error', '-i', tmpPath,
      '-map', '0:v', '-map', '0:a?', '-map_metadata', '-1', '-c', 'copy', '-movflags', '+faststart', video.abs]);
    if (!strip.ok || !fs.existsSync(video.abs) || fs.statSync(video.abs).size === 0) {
      throw new GalleryMediaError('BAD_VIDEO', 'Could not process video');
    }
    const frame = path.join(UPLOADS_DIR, 'gallery', `${randomName('.jpg')}`);
    written.push(path.posix.join('gallery', path.basename(frame)));
    const seek = probe.duration_seconds > 1.2 ? '1' : '0';
    let fr = await runFfmpeg(['-y', '-hide_banner', '-loglevel', 'error', '-ss', seek, '-i', video.abs, '-frames:v', '1', '-q:v', '2', frame]);
    if (!fr.ok || !fs.existsSync(frame)) {
      fr = await runFfmpeg(['-y', '-hide_banner', '-loglevel', 'error', '-i', video.abs, '-frames:v', '1', '-q:v', '2', frame]);
    }
    if (!fr.ok || !fs.existsSync(frame)) throw new GalleryMediaError('BAD_VIDEO', 'Could not make a poster');
    const poster = newTarget('.jpg');
    const thumb = newTarget('.jpg');
    written.push(poster.rel, thumb.rel);
    try {
      await sharp(frame).resize(DISPLAY_EDGE, DISPLAY_EDGE, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 82 }).toFile(poster.abs);
      await sharp(frame).resize(THUMB_EDGE, THUMB_EDGE, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 75 }).toFile(thumb.abs);
    } catch (_e) {
      throw new GalleryMediaError('BAD_VIDEO', 'Could not make a poster');
    }
    try { fs.unlinkSync(frame); } catch (_e) { /* ignore */ }
    return {
      video_path: video.rel,
      poster_path: poster.rel,
      thumb_path: thumb.rel,
      width: probe.width,
      height: probe.height,
      bytes: fs.statSync(video.abs).size,
      duration_seconds: probe.duration_seconds,
    };
  } catch (err) {
    removeFiles(written);
    throw err;
  }
}

function escapeXml(s) {
  return String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
}

// A copy of the display photo with the design code stamped bottom-right.
async function makeShareCopy(displayPath, code) {
  ensureDir();
  const src = absOf(displayPath);
  const meta = await sharp(src).metadata();
  const w = meta.width;
  const h = meta.height;
  const fs_ = Math.max(14, Math.round(h * 0.04));
  const text = escapeXml(code);
  const boxW = Math.min(w, Math.round(text.length * fs_ * 0.68 + fs_ * 1.2));
  const boxH = Math.round(fs_ * 1.7);
  const margin = Math.round(fs_ * 0.5);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${boxW}" height="${boxH}">`
    + `<rect x="0" y="0" width="${boxW}" height="${boxH}" rx="${Math.round(fs_ * 0.4)}" fill="#000000" fill-opacity="0.72"/>`
    + `<text x="${boxW / 2}" y="${Math.round(boxH / 2 + fs_ * 0.35)}" text-anchor="middle" font-family="DejaVu Sans, Arial, sans-serif" font-weight="bold" font-size="${fs_}" fill="#ffffff">${text}</text>`
    + '</svg>';
  const out = newTarget('.jpg');
  try {
    await sharp(src).composite([{
      input: Buffer.from(svg),
      left: Math.max(0, w - boxW - margin),
      top: Math.max(0, h - boxH - margin),
    }]).jpeg({ quality: 85 }).toFile(out.abs);
  } catch (e) {
    removeFiles([out.rel]);
    throw e;
  }
  return out.rel;
}

// ---- Watermark ----
// Owner asked for a stronger mark (spec 2026-12-23 §10 item 1); was 0.13.
const WM_OPACITY = 0.22;
const LOGO_MAX_EDGE = 600;

// Cached for up to 30 s (utils/settings-cache.js, cleared on any change).
async function watermarkSettings(db) {
  const s = await cachedSetting('watermark', async () => {
    const rows = await db.prepare("SELECT key, value FROM settings WHERE key IN ('gallery_watermark_on', 'gallery_watermark_logo', 'shop_name')").all();
    const m = Object.fromEntries(rows.map((r) => [r.key, r.value]));
    return {
      on: String(m.gallery_watermark_on == null ? '1' : m.gallery_watermark_on).trim() !== '0',
      logoRel: String(m.gallery_watermark_logo || '').trim(),
      shopName: String(m.shop_name || '').trim(),
    };
  });
  return { ...s };
}

// The opacity is part of the version, so changing it makes the background
// backfill rebuild every copy.
function watermarkVersion(s, opacity = WM_OPACITY) {
  return crypto.createHash('sha1').update(`${s.on ? 1 : 0}|${s.logoRel}|${s.shopName}|${opacity}|v1`).digest('hex').slice(0, 12);
}

// Stores an uploaded logo: at most 600 px on the long edge, PNG with alpha.
// Returns its relative path. Throws GalleryMediaError BAD_IMAGE when unreadable.
async function saveWatermarkLogo(inputPath) {
  const out = newTarget('.png', 'logo');
  try {
    await sharp(inputPath).rotate().resize(LOGO_MAX_EDGE, LOGO_MAX_EDGE, { fit: 'inside', withoutEnlargement: true }).ensureAlpha().png().toFile(out.abs);
  } catch (_e) {
    removeFiles([out.rel]);
    throw new GalleryMediaError('BAD_IMAGE', 'Not a readable image');
  }
  return out.rel;
}

// One transparent tile layer the size of the image: the logo or the shop name,
// repeated and turned -30 degrees, faint.
async function watermarkLayer(w, h, s) {
  const tile = Math.max(40, Math.round(Math.min(w, h) / 4));
  let inner = '';
  if (s.logoRel && fs.existsSync(absOf(s.logoRel))) {
    try {
      const box = Math.round(tile * 0.7);
      const png = await sharp(absOf(s.logoRel)).resize(box, box, { fit: 'inside', withoutEnlargement: false }).png().toBuffer();
      const lm = await sharp(png).metadata();
      const x = Math.round((tile - lm.width) / 2);
      const y = Math.round((tile - lm.height) / 2);
      inner = `<image x="${x}" y="${y}" width="${lm.width}" height="${lm.height}" href="data:image/png;base64,${png.toString('base64')}"/>`;
    } catch (_e) { inner = ''; }
  }
  if (!inner && s.shopName) {
    const fsz = Math.max(10, Math.round(tile * 0.16));
    inner = `<text x="${tile / 2}" y="${Math.round(tile / 2 + fsz * 0.35)}" text-anchor="middle" font-family="DejaVu Sans, Arial, sans-serif" font-weight="bold" font-size="${fsz}" fill="#ffffff" stroke="#222222" stroke-width="${Math.max(1, Math.round(fsz * 0.08))}" paint-order="stroke">${escapeXml(s.shopName)}</text>`;
  }
  if (!inner) return null;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">`
    + `<defs><pattern id="p" width="${tile}" height="${tile}" patternUnits="userSpaceOnUse" patternTransform="rotate(-30)">${inner}</pattern></defs>`
    + `<rect x="0" y="0" width="${w}" height="${h}" fill="url(#p)" opacity="${WM_OPACITY}"/></svg>`;
  return Buffer.from(svg);
}

// A JPEG under gallery/wm/ the same size as the source. With the switch off, or
// with neither logo nor shop name, it is a plain re-encode.
async function makeWatermarked(srcRel, s, prefix = '') {
  const src = absOf(srcRel);
  const meta = await sharp(src).metadata();
  const w = meta.width;
  const h = meta.height;
  const out = newTarget('.jpg', 'wm', prefix);
  try {
    let img = sharp(src);
    if (s.on) {
      const layer = await watermarkLayer(w, h, s);
      if (layer) img = img.composite([{ input: layer, left: 0, top: 0 }]);
    }
    await img.jpeg({ quality: 85 }).toFile(out.abs);
  } catch (e) {
    removeFiles([out.rel]);
    throw e;
  }
  return out.rel;
}

// The on/off switch only changes what the owner makes for a customer (the
// owner's own Show customer and share). Every copy anyone else can reach
// (staff, the public link page, the slip) carries the logo whatever the
// switch says (spec 2026-12-23 §9 item 1, controller ruling 2026-12-24).
const logoOn = (s) => ({ ...s, on: true });

// Makes sure the media row has watermarked copies (logo always on) for the
// current logo and shop name. Returns { wm_thumb_path, wm_display_path }, or
// null when the source is missing or anything fails. Never throws.
async function ensureMediaWatermarks(db, media, settings) {
  const s = logoOn(settings);
  const version = watermarkVersion(s);
  const made = [];
  try {
    if (media.wm_version === version && media.wm_thumb_path && media.wm_display_path
      && fs.existsSync(absOf(media.wm_thumb_path)) && fs.existsSync(absOf(media.wm_display_path))) {
      return { wm_thumb_path: media.wm_thumb_path, wm_display_path: media.wm_display_path };
    }
    const video = media.kind === 'video';
    const displaySrc = video ? media.poster_path : media.display_path;
    const thumbSrc = media.thumb_path || displaySrc;
    if (!displaySrc || !thumbSrc || !fs.existsSync(absOf(displaySrc)) || !fs.existsSync(absOf(thumbSrc))) return null;
    const thumb = await makeWatermarked(thumbSrc, s);
    made.push(thumb);
    const display = await makeWatermarked(displaySrc, s);
    made.push(display);
    // Guard on every old value, so exactly one racer replaces exactly the
    // copies it read (this also heals a row whose files are gone from disk).
    const res = await db.prepare(
      `UPDATE gallery_media SET wm_thumb_path = ?, wm_display_path = ?, wm_version = ?
        WHERE id = ? AND wm_version IS NOT DISTINCT FROM ? AND wm_thumb_path IS NOT DISTINCT FROM ? AND wm_display_path IS NOT DISTINCT FROM ?`
    ).run(thumb, display, version, media.id, media.wm_version || null, media.wm_thumb_path || null, media.wm_display_path || null);
    if (!res || !res.changes) {
      // Another request got there first: drop ours and use theirs if it fits.
      removeFiles(made);
      const row = await db.prepare('SELECT wm_thumb_path, wm_display_path, wm_version FROM gallery_media WHERE id = ?').get(media.id);
      if (row && row.wm_version === version && row.wm_thumb_path && row.wm_display_path
        && fs.existsSync(absOf(row.wm_thumb_path)) && fs.existsSync(absOf(row.wm_display_path))) {
        return { wm_thumb_path: row.wm_thumb_path, wm_display_path: row.wm_display_path };
      }
      return null;
    }
    removeFiles([media.wm_thumb_path, media.wm_display_path]);
    return { wm_thumb_path: thumb, wm_display_path: display };
  } catch (_e) {
    removeFiles(made);
    return null;
  }
}

// The stamped share copy of a photo (design code bottom-right), kept in
// gallery_media.share_path. plain=true is the owner's own share with the
// switch off: made from the clean display picture. Otherwise it is made from
// the logo copy. The stored version says which, so a link signed for staff
// never serves a plain copy the owner made. Returns the relative path or
// null. Never throws.
async function ensureShareCopy(db, media, code, settings, plain = false) {
  let fresh = null;
  try {
    if (!media || media.kind === 'video') return null;
    const version = plain ? watermarkVersion({ ...settings, on: false }) : watermarkVersion(logoOn(settings));
    if (media.share_path && media.share_wm_version === version && fs.existsSync(absOf(media.share_path))) return media.share_path;
    let src = media.display_path;
    if (!plain) {
      const wm = await ensureMediaWatermarks(db, media, settings);
      if (!wm) return null;
      src = wm.wm_display_path;
    }
    if (!src || !fs.existsSync(absOf(src))) return null;
    fresh = await makeShareCopy(src, code);
    const won = await db.prepare(
      `UPDATE gallery_media SET share_path = ?, share_wm_version = ?
        WHERE id = ? AND share_path IS NOT DISTINCT FROM ? AND share_wm_version IS NOT DISTINCT FROM ?
      RETURNING share_path`
    ).get(fresh, version, media.id, media.share_path || null, media.share_wm_version || null);
    if (won) {
      if (media.share_path) noteDeletedFiles(removeFilesCounted([media.share_path]).count);
      fresh = null;
      return won.share_path;
    }
    removeFiles([fresh]);
    fresh = null;
    const cur = await db.prepare('SELECT share_path, share_wm_version FROM gallery_media WHERE id = ?').get(media.id);
    if (cur && cur.share_path && cur.share_wm_version === version && fs.existsSync(absOf(cur.share_path))) return cur.share_path;
    return null;
  } catch (_e) {
    if (fresh) removeFiles([fresh]);
    return null;
  }
}

// ---- Watermarked videos (spec 2026-12-23 §4.7) ----
// Everyone but the owner gets a video with the same faint tile burnt into the
// picture. There is no per-person stamp on videos (too heavy to encode); the
// view log records who opened them. Without a copy the video is "not
// available": the clean file is never the fallback.
const VIDEO_MAX_EDGE = 1280;
const VIDEO_ENCODE_TIMEOUT = 20 * 60 * 1000;
const VIDEO_RETRY_MS = 10 * 60 * 1000;

// A new mp4 under gallery/wm/ with the logo (or shop name) laid over every
// frame, at most VIDEO_MAX_EDGE long, sound kept, all metadata dropped.
// Throws when it cannot be made, including when there is nothing to mark
// with. GALLERY_NO_FFMPEG=1 is a test hook.
async function makeWatermarkedVideo(srcRel, settings) {
  if (!ffmpegPath || process.env.GALLERY_NO_FFMPEG === '1') throw new Error('ffmpeg not available');
  const src = absOf(srcRel);
  const probe = parseProbe((await runFfmpeg(['-hide_banner', '-i', src])).stderr);
  if (!probe) throw new Error('unreadable video');
  const k = Math.min(1, VIDEO_MAX_EDGE / Math.max(probe.width, probe.height));
  const even = (n) => Math.max(2, 2 * Math.round((n * k) / 2));
  const w = even(probe.width);
  const h = even(probe.height);
  const layer = await watermarkLayer(w, h, logoOn(settings));
  if (!layer) throw new Error('no logo or shop name to mark with');
  // Encoded in tmp/ and moved when whole; a crash leaves only a tmp file,
  // which cleanStaleTmp removes.
  const tile = newTarget('.png', 'tmp');
  const part = newTarget('.mp4', 'tmp');
  try {
    await sharp(layer).png().toFile(tile.abs);
    const run = await runFfmpeg(['-y', '-hide_banner', '-loglevel', 'error', '-i', src, '-i', tile.abs,
      '-filter_complex', `[0:v:0]scale=${w}:${h}[b];[b][1:v]overlay=0:0,format=yuv420p[v]`,
      '-map', '[v]', '-map', '0:a:0?', '-map_metadata', '-1', '-map_chapters', '-1',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-threads', '2',
      '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', part.abs], VIDEO_ENCODE_TIMEOUT);
    if (!run.ok || !fs.existsSync(part.abs) || fs.statSync(part.abs).size === 0) throw new Error('could not encode video');
    const out = newTarget('.mp4', 'wm');
    fs.renameSync(part.abs, out.abs);
    return out.rel;
  } finally {
    removeFiles([tile.rel, part.rel]);
  }
}

// One encode at a time in this process: every encode runs through this chain.
let encodeTail = Promise.resolve();
const encodeWaiting = new Map(); // mediaId -> promise of a job not started yet
const encodeFailed = new Map(); // "id:version:source" -> when it failed

async function encodeOne(db, mediaId) {
  let made = null;
  let failKey = null;
  try {
    // Read now, not when queued: the row and the settings may have changed.
    const media = await db.prepare('SELECT * FROM gallery_media WHERE id = ?').get(mediaId);
    if (!media || media.kind !== 'video' || !media.video_path) return { rel: null, built: false };
    const s = logoOn(await watermarkSettings(db));
    const version = watermarkVersion(s);
    if (media.wm_video_version === version && media.wm_video_path && fs.existsSync(absOf(media.wm_video_path))) {
      return { rel: media.wm_video_path, built: false };
    }
    failKey = `${mediaId}:${version}:${media.video_path}`;
    if (Date.now() - (encodeFailed.get(failKey) || 0) < VIDEO_RETRY_MS) return { rel: null, built: false };
    made = await makeWatermarkedVideo(media.video_path, s);
    const res = await db.prepare(
      `UPDATE gallery_media SET wm_video_path = ?, wm_video_version = ?
        WHERE id = ? AND wm_video_path IS NOT DISTINCT FROM ? AND wm_video_version IS NOT DISTINCT FROM ?`
    ).run(made, version, media.id, media.wm_video_path || null, media.wm_video_version || null);
    if (!res || !res.changes) {
      // Deleted meanwhile, or another process got there first.
      removeFiles([made]);
      return { rel: null, built: false };
    }
    removeFiles([media.wm_video_path]);
    encodeFailed.delete(failKey);
    return { rel: made, built: true };
  } catch (e) {
    removeFiles([made]);
    if (failKey) encodeFailed.set(failKey, Date.now());
    console.error(`watermarked video for media ${mediaId} failed:`, String(e.message || e).slice(0, 200));
    return { rel: null, built: false };
  }
}

// Queues the watermarked copy of one video. Resolves { rel, built } when its
// turn has run; never rejects. Callers serving a request do not await it.
function ensureWatermarkedVideo(db, mediaId) {
  const id = Number(mediaId);
  let job = encodeWaiting.get(id);
  if (job) return job;
  job = encodeTail.then(() => {
    encodeWaiting.delete(id);
    return encodeOne(db, id);
  });
  encodeWaiting.set(id, job);
  encodeTail = job;
  return job;
}

// The copy to hand to anyone but the owner right now, or null (then one is
// queued). An older copy (logo or name changed since) still carries a mark, so
// it is served until the backfill or a view replaces it.
function readyVideoCopy(db, media, settings) {
  if (!media || media.kind !== 'video') return null;
  const rel = media.wm_video_path && fs.existsSync(absOf(media.wm_video_path)) ? media.wm_video_path : null;
  if (!rel || (settings && media.wm_video_version !== watermarkVersion(logoOn(settings)))) ensureWatermarkedVideo(db, media.id);
  return rel;
}

// ---- Viewer stamp (spec 2026-12-23 §4.7, §9 item 1, §10 item 1) ----
// Pictures served to anyone but the owner carry the logo watermark (always,
// whatever the on/off switch says: that switch is for customers only) and
// "<name> · <D Mon YYYY>" repeated in small text, at the same strength.
// Made on demand and cached per person and day under gallery/wm/stamp/.
const STAMP_DIR = 'gallery/wm/stamp';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function stampLabel(name, dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return `${String(name || '').trim() || 'Staff'} \u00b7 ${d} ${MONTHS[m - 1]} ${y}`;
}

// A transparent layer the size of the image: the label repeated on the same
// turned grid as the logo tiles, set half a tile down so it runs between them.
function stampLayer(w, h, label) {
  const tile = Math.max(40, Math.round(Math.min(w, h) / 4));
  const fsz = Math.max(9, Math.round(tile * 0.11));
  const cellW = Math.max(tile, Math.ceil(label.length * fsz * 0.62) + fsz * 2);
  const text = `<text x="${fsz}" y="${Math.round(tile / 2 + fsz * 0.35)}" font-family="DejaVu Sans, Arial, sans-serif" font-weight="bold" font-size="${fsz}" fill="#ffffff" stroke="#222222" stroke-width="${Math.max(1, Math.round(fsz * 0.12))}" paint-order="stroke">${escapeXml(label)}</text>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">`
    + `<defs><pattern id="n" width="${cellW}" height="${tile}" patternUnits="userSpaceOnUse" patternTransform="rotate(-30) translate(0 ${Math.round(tile / 2)})">${text}</pattern></defs>`
    + `<rect x="0" y="0" width="${w}" height="${h}" fill="url(#n)" opacity="${WM_OPACITY}"/></svg>`;
  return Buffer.from(svg);
}

// Stamp renders: one per output file at a time (a second request for the
// same picture waits for the first), and at most STAMP_RENDERS at once.
const STAMP_RENDERS = 4;
const stampInFlight = new Map(); // output path -> promise of the relative path or null
let stampActive = 0;
const stampWaiting = [];

async function withStampSlot(fn) {
  if (stampActive >= STAMP_RENDERS) {
    // The slot is handed over by the render that finishes (see finally).
    await new Promise((resolve) => stampWaiting.push(resolve));
  } else {
    stampActive += 1;
  }
  try {
    return await fn();
  } finally {
    const next = stampWaiting.shift();
    if (next) next(); else stampActive -= 1;
  }
}

async function renderStamp(src, out, rel, logo, label) {
  let tmp = null;
  try {
    if (fs.existsSync(out)) return rel;
    fs.mkdirSync(path.dirname(out), { recursive: true });
    const meta = await sharp(absOf(src)).metadata();
    const layers = [];
    const logoLayer = await watermarkLayer(meta.width, meta.height, logo);
    if (logoLayer) layers.push({ input: logoLayer, left: 0, top: 0 });
    layers.push({ input: stampLayer(meta.width, meta.height, label), left: 0, top: 0 });
    // Written aside and renamed, so a reader never gets half a file.
    tmp = `${out.slice(0, -4)}.${crypto.randomBytes(6).toString('hex')}.tmp.jpg`;
    await sharp(absOf(src)).composite(layers).jpeg({ quality: 85 }).toFile(tmp);
    fs.renameSync(tmp, out);
    tmp = null;
    return rel;
  } catch (_e) {
    return null;
  } finally {
    if (tmp) try { fs.unlinkSync(tmp); } catch (_e) { /* gone */ }
  }
}

// The stamped copy of a media row for one person and one shop day.
// size 'thumb' uses the thumbnail; every other size uses the display picture
// (the poster for a video). s: watermarkSettings(). Returns the relative
// path, or null when the source is missing or anything fails. Never throws.
async function stampedCopy(media, size, user, dateStr, s) {
  try {
    if (!media || !media.id || !user || !user.id || !DATE_RE.test(String(dateStr))) return null;
    const kind = size === 'thumb' ? 'thumb' : 'display';
    const displaySrc = media.kind === 'video' ? media.poster_path : media.display_path;
    const src = kind === 'thumb' ? (media.thumb_path || displaySrc) : displaySrc;
    if (!src || !fs.existsSync(absOf(src))) return null;
    const label = stampLabel(user.name, dateStr);
    const logo = { ...s, on: true };
    const ver = crypto.createHash('sha1').update(`${watermarkVersion(logo)}|${label}|stamp-v1`).digest('hex').slice(0, 10);
    const rel = `${STAMP_DIR}/${Number(user.id)}/${dateStr}/${Number(media.id)}-${kind}-${ver}.jpg`;
    const out = absOf(rel);
    if (fs.existsSync(out)) return rel;
    let job = stampInFlight.get(rel);
    if (!job) {
      job = withStampSlot(() => renderStamp(src, out, rel, logo, label))
        .finally(() => stampInFlight.delete(rel));
      stampInFlight.set(rel, job);
    }
    return await job;
  } catch (_e) {
    return null;
  }
}

// Removes stamp folders of days before `today` (YYYY-MM-DD), and person
// folders left empty. Returns how many day folders it removed. Never throws.
function cleanOldStamps(today) {
  let removed = 0;
  if (!DATE_RE.test(String(today))) return 0;
  const root = absOf(STAMP_DIR);
  let people;
  try { people = fs.readdirSync(root, { withFileTypes: true }); } catch (_e) { return 0; }
  for (const p of people) {
    if (!p.isDirectory()) continue;
    const dir = path.join(root, p.name);
    try {
      for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
        if (d.isDirectory() && DATE_RE.test(d.name) && d.name < today) {
          fs.rmSync(path.join(dir, d.name), { recursive: true, force: true });
          removed += 1;
        }
      }
      if (!fs.readdirSync(dir).length) fs.rmdirSync(dir);
    } catch (_e) { /* next person */ }
  }
  return removed;
}

// Rebuilds watermarked copies for every photo that is out of date, then for
// every video that needs one, oldest first, one at a time, in small pages. Never throws. A newer run (started
// after a setting change) makes an older one stop early.
let backfillRun = 0;
async function backfillWatermarks(db) {
  backfillRun += 1;
  const mine = backfillRun;
  let done = 0;
  try {
    const s = logoOn(await watermarkSettings(db));
    const version = watermarkVersion(s);
    let lastId = 0;
    for (;;) {
      if (mine !== backfillRun) break;
      const rows = await db.prepare(
        `SELECT m.* FROM gallery_media m JOIN gallery_designs d ON d.id = m.design_id
          WHERE d.deleted_at IS NULL AND m.id > ? AND m.wm_version IS DISTINCT FROM ?
          ORDER BY m.id LIMIT 20`
      ).all(lastId, version);
      if (!rows.length) break;
      for (const m of rows) {
        if (mine !== backfillRun) return done;
        lastId = m.id;
        if (await ensureMediaWatermarks(db, m, s)) done += 1;
        // a short rest so the image workers stay free for live requests
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    // Videos: every one is looked at, so copies missing from disk (they are
    // not backed up) come back too. An up-to-date one costs one row read.
    let lastVideo = 0;
    while (mine === backfillRun) {
      const rows = await db.prepare(
        `SELECT m.id FROM gallery_media m JOIN gallery_designs d ON d.id = m.design_id
          WHERE d.deleted_at IS NULL AND m.kind = 'video' AND m.id > ?
          ORDER BY m.id LIMIT 20`
      ).all(lastVideo);
      if (!rows.length) break;
      for (const m of rows) {
        if (mine !== backfillRun) return done;
        lastVideo = m.id;
        if ((await ensureWatermarkedVideo(db, m.id)).built) {
          done += 1;
          await new Promise((r) => setTimeout(r, 200));
        }
      }
    }
  } catch (_e) { /* a later run or the next view will retry */ }
  return done;
}

// Fire and forget: used after a settings change and at boot.
function startWatermarkBackfill(getDbFn, delayMs = 0) {
  const t = setTimeout(() => {
    Promise.resolve().then(() => getDbFn()).then((db) => backfillWatermarks(db)).catch(() => {});
  }, delayMs);
  if (t.unref) t.unref();
}

// Runs fn over items with at most `limit` in flight; results keep item order.
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next;
      next += 1;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

// Raw uploads land in tmp/ and are deleted after each request. A crash or a
// restart mid-upload can leave one behind; this clears any older than maxAgeMs.
// Returns how many files it removed. Never throws.
function cleanStaleTmp(dir = path.join(GALLERY_DIR, 'tmp'), maxAgeMs = 60 * 60 * 1000, now = Date.now()) {
  let removed = 0;
  let names;
  try { names = fs.readdirSync(dir); } catch (_e) { return 0; }
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      const st = fs.statSync(file);
      if (st.isFile() && now - st.mtimeMs > maxAgeMs) { fs.unlinkSync(file); removed += 1; }
    } catch (_e) { /* gone or unreadable */ }
  }
  return removed;
}

// The owner's watermark preview files are named preview-<hex>.jpg in gallery/wm/.
// Removes every one except `keepRel`; media copies (random names) are never touched.
const PREVIEW_PREFIX = 'preview-';
function cleanPreviewFiles(keepRel = null) {
  let removed = 0;
  const dir = path.join(GALLERY_DIR, 'wm');
  let names;
  try { names = fs.readdirSync(dir); } catch (_e) { return 0; }
  for (const name of names) {
    if (!name.startsWith(PREVIEW_PREFIX) || (keepRel && keepRel === `gallery/wm/${name}`)) continue;
    try { fs.unlinkSync(path.join(dir, name)); removed += 1; } catch (_e) { /* gone */ }
  }
  return removed;
}

module.exports = {
  GALLERY_DIR,
  PREVIEW_PREFIX,
  cleanPreviewFiles,
  cleanStaleTmp,
  GalleryMediaError,
  randomName,
  sha256File,
  dHash,
  hamming,
  processPhoto,
  processVideo,
  makeShareCopy,
  newTarget,
  absOf,
  watermarkSettings,
  watermarkVersion,
  saveWatermarkLogo,
  makeWatermarked,
  ensureMediaWatermarks,
  makeWatermarkedVideo,
  ensureWatermarkedVideo,
  readyVideoCopy,
  ensureShareCopy,
  logoOn,
  WM_OPACITY,
  watermarkLayer,
  STAMP_DIR,
  stampLabel,
  stampedCopy,
  cleanOldStamps,
  backfillWatermarks,
  startWatermarkBackfill,
  mapLimit,
  freeDiskMb,
  removeFiles,
  removeFilesCounted,
  noteDeletedFiles,
  galleryDiskUsage,
};
