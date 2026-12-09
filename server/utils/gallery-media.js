// Media helpers for the photo gallery: photo and video processing, hashing,
// the stamped share copy and small file utilities. No routes live here.
// Paths returned are relative to server/uploads, e.g. gallery/<32 hex>.jpg.
// processPhoto returns taken_at as a wall-clock string 'YYYY-MM-DD HH:MM:SS' or null.
const { execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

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

function randomName(ext) {
  const e = ext ? (String(ext).startsWith('.') ? String(ext) : `.${ext}`) : '';
  return `${crypto.randomBytes(16).toString('hex')}${e.toLowerCase()}`;
}

// Makes a fresh relative path (gallery/<hex>.<ext>) and its absolute twin.
function newTarget(ext) {
  const rel = `gallery/${randomName(ext)}`;
  return { rel, abs: path.join(UPLOADS_DIR, rel) };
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

function runFfmpeg(args) {
  return new Promise((resolve) => {
    if (!ffmpegPath) return resolve({ ok: false, stderr: 'ffmpeg not found' });
    execFile(ffmpegPath, args, { timeout: 180000, maxBuffer: 16 * 1024 * 1024 }, (err, _out, stderr) => {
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

module.exports = {
  GALLERY_DIR,
  cleanStaleTmp,
  GalleryMediaError,
  randomName,
  sha256File,
  dHash,
  hamming,
  processPhoto,
  processVideo,
  makeShareCopy,
  freeDiskMb,
  removeFiles,
  removeFilesCounted,
  noteDeletedFiles,
  galleryDiskUsage,
};
