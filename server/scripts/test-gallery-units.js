// Plain-node unit tests for utils/gallery-media.js. No server needed.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const sharp = require('sharp');
const ffmpegPath = require('ffmpeg-static');
const gm = require('../utils/gallery-media');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gallery-units-'));
const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const abs = (rel) => path.join(__dirname, '..', 'uploads', rel);
const created = [];
const track = (r) => { if (r) for (const k of ['hq_path', 'display_path', 'thumb_path', 'video_path', 'poster_path']) if (r[k]) created.push(r[k]); return r; };

// Deterministic pseudo random so fixtures are stable.
function rng(seed) { let s = seed; return () => { s = (s * 1664525 + 1013904223) % 4294967296; return s / 4294967296; }; }
// A smooth gradient plus noise. `flip` makes a clearly different picture.
async function makePicture(w, h, seed, flip) {
  const rnd = rng(seed);
  const buf = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 3;
    const g = flip ? (1 - x / w) * 255 : (x / w) * 255;
    const n = (rnd() - 0.5) * 30;
    buf[i] = Math.max(0, Math.min(255, g + n));
    buf[i + 1] = Math.max(0, Math.min(255, (flip ? 1 - y / h : y / h) * 255 + n));
    buf[i + 2] = Math.max(0, Math.min(255, 128 + n));
  }
  return sharp(buf, { raw: { width: w, height: h, channels: 3 } });
}
async function writeJpeg(file, w, h, seed, opts = {}, exif) {
  let img = await makePicture(w, h, seed, opts.flip);
  // withExif cannot set Orientation here (it is written as 1), so the
  // orientation goes through withMetadata and the other tags through withExif.
  if (exif) {
    const { Orientation } = exif.IFD0 || {};
    img = img.withMetadata({ orientation: Number(Orientation) }).withExif({ IFD3: exif.IFD3, IFD2: exif.IFD2 });
  }
  await img.jpeg({ quality: opts.quality || 85 }).toFile(file);
  return file;
}
const long = (m) => Math.max(m.width, m.height);
const filesInDir = () => (fs.existsSync(gm.GALLERY_DIR) ? fs.readdirSync(gm.GALLERY_DIR) : []).sort();

test('hamming extremes', () => {
  assert.strictEqual(gm.hamming('ffffffffffffffff', '0000000000000000'), 64);
  assert.strictEqual(gm.hamming('0123456789abcdef', '0123456789abcdef'), 0);
});

test('dHash: same picture re-encoded is close, different picture is far', async () => {
  const a = await writeJpeg(path.join(tmp, 'a.jpg'), 800, 600, 1);
  const a40 = await writeJpeg(path.join(tmp, 'a40.jpg'), 800, 600, 1, { quality: 40 });
  const b = await writeJpeg(path.join(tmp, 'b.jpg'), 800, 600, 2, { flip: true });
  const ha = await gm.dHash(a);
  assert.strictEqual(ha.length, 16);
  assert.ok(gm.hamming(ha, await gm.dHash(a40)) <= 6);
  assert.ok(gm.hamming(ha, await gm.dHash(b)) > 6);
  assert.strictEqual(await gm.dHash(fs.readFileSync(a)), ha);
});

test('sha256File', async () => {
  const f = path.join(tmp, 'h.txt');
  fs.writeFileSync(f, 'abc');
  assert.strictEqual(await gm.sha256File(f), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('processPhoto: sizes, rotation, stripped metadata, taken_at', async () => {
  const f = await writeJpeg(path.join(tmp, 'big.jpg'), 4000, 3000, 3, {}, {
    IFD0: { Orientation: '6' },
    IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '12/1 0/1 0/1' },
    IFD2: { DateTimeOriginal: '2024:05:01 10:00:00' },
  });
  const before = await sharp(f).metadata();
  assert.ok(before.exif, 'fixture must carry EXIF');
  assert.strictEqual(before.orientation, 6);
  assert.ok(before.exif.toString('latin1').includes('2024:05:01'), 'fixture must carry the date');
  const r = track(await gm.processPhoto(f));
  assert.ok(/^gallery\/[0-9a-f]{32}\.jpg$/.test(r.hq_path));
  const hq = await sharp(abs(r.hq_path)).metadata();
  const dp = await sharp(abs(r.display_path)).metadata();
  const th = await sharp(abs(r.thumb_path)).metadata();
  assert.strictEqual(long(hq), 2560);
  assert.strictEqual(long(dp), 1280);
  assert.strictEqual(long(th), 320);
  // Orientation 6 on a landscape file means the upright picture is portrait.
  assert.ok(hq.height > hq.width, 'rotated to portrait');
  assert.strictEqual(r.width, hq.width);
  assert.strictEqual(r.height, hq.height);
  assert.strictEqual(hq.exif, undefined);
  assert.strictEqual(hq.orientation, undefined);
  assert.strictEqual(r.bytes, fs.statSync(abs(r.hq_path)).size);
  assert.strictEqual(r.phash.length, 16);
  assert.strictEqual(r.taken_at, '2024-05-01 10:00:00');
  assert.ok(fs.existsSync(f), 'caller tmp file is left alone');
});

test('processPhoto does not enlarge a small photo', async () => {
  const f = await writeJpeg(path.join(tmp, 'small.jpg'), 300, 200, 4);
  const r = track(await gm.processPhoto(f));
  const m = await sharp(abs(r.hq_path)).metadata();
  assert.deepStrictEqual([m.width, m.height], [300, 200]);
  assert.strictEqual(r.taken_at, null);
});

test('HEIC is refused with code HEIC', async () => {
  const f = path.join(tmp, 'x.heic');
  const b = Buffer.alloc(64);
  b.writeUInt32BE(24, 0); b.write('ftypheic', 4, 'latin1');
  fs.writeFileSync(f, b);
  const before = filesInDir();
  await assert.rejects(gm.processPhoto(f), (e) => e.code === 'HEIC');
  assert.deepStrictEqual(filesInDir(), before);
});

test('text file renamed .jpg is BAD_IMAGE and leaves nothing behind', async () => {
  const f = path.join(tmp, 'fake.jpg');
  fs.writeFileSync(f, 'this is not a picture');
  const before = filesInDir();
  await assert.rejects(gm.processPhoto(f), (e) => e.code === 'BAD_IMAGE');
  assert.deepStrictEqual(filesInDir(), before);
});

test('processVideo: duration, poster, thumb, location stripped', async () => {
  const src = path.join(tmp, 'src.mp4');
  execFileSync(ffmpegPath, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=2:size=640x360:rate=25',
    '-pix_fmt', 'yuv420p', '-metadata', 'location=+12.3456+076.5432/', src]);
  const probe = spawnSync(ffmpegPath, ['-i', src], { encoding: 'utf8' }).stderr;
  assert.ok(/location/.test(probe), 'fixture must carry location');
  const r = track(await gm.processVideo(src, '.mp4'));
  assert.ok(r.duration_seconds >= 1.5 && r.duration_seconds <= 2.5, String(r.duration_seconds));
  assert.ok(fs.existsSync(abs(r.poster_path)));
  assert.ok(fs.existsSync(abs(r.thumb_path)));
  assert.strictEqual(r.width, 640);
  assert.strictEqual(r.height, 360);
  assert.strictEqual(r.bytes, fs.statSync(abs(r.video_path)).size);
  const out = spawnSync(ffmpegPath, ['-i', abs(r.video_path)], { encoding: 'utf8' }).stderr;
  assert.ok(!/location/.test(out), 'location metadata removed');
  assert.ok(fs.existsSync(src), 'caller tmp file is left alone');
});

// ---- Task 7: watermarked videos ----
const WM_S = { on: true, logoRel: '', shopName: 'Unit Shop' };
const probeText = (rel) => spawnSync(ffmpegPath, ['-i', abs(rel)], { encoding: 'utf8' }).stderr;
function videoFixture(name, size, extra = []) {
  const src = path.join(tmp, name);
  execFileSync(ffmpegPath, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `testsrc=duration=2:size=${size}:rate=25`,
    '-f', 'lavfi', '-i', 'sine=duration=2', '-pix_fmt', 'yuv420p', '-shortest', ...extra, src]);
  return src;
}

test('makeWatermarkedVideo: mp4 with sound, at most 1280 long and even, no location, source untouched', async () => {
  const r = track(await gm.processVideo(videoFixture('big.mp4', '1922x1082', ['-metadata', 'location=+12.3456+076.5432/']), '.mp4'));
  const before = fs.readFileSync(abs(r.video_path));
  const rel = await gm.makeWatermarkedVideo(r.video_path, WM_S);
  created.push(rel);
  assert.ok(/^gallery\/wm\/[0-9a-f]{32}\.mp4$/.test(rel), rel);
  const info = probeText(rel);
  assert.ok(/Video: h264.*1280x720/.test(info), info);
  assert.ok(/Audio:/.test(info), 'sound lost');
  assert.ok(!/location/.test(info));
  assert.ok(before.equals(fs.readFileSync(abs(r.video_path))));
});

test('makeWatermarkedVideo: forced-off ffmpeg and nothing to mark with never give a copy', async () => {
  const r = track(await gm.processVideo(videoFixture('s.mp4', '320x240'), '.mp4'));
  await assert.rejects(async () => gm.makeWatermarkedVideo(r.video_path, { on: true, logoRel: '', shopName: '' }));
  process.env.GALLERY_NO_FFMPEG = '1';
  try {
    await assert.rejects(async () => gm.makeWatermarkedVideo(r.video_path, WM_S));
  } finally {
    delete process.env.GALLERY_NO_FFMPEG;
  }
});

test('ensureWatermarkedVideo: one encode at a time, and an up-to-date copy is kept', async () => {
  const r = track(await gm.processVideo(videoFixture('q.mp4', '320x240'), '.mp4'));
  const rows = new Map([1, 2].map((id) => [id, { id, kind: 'video', video_path: r.video_path, wm_video_path: null, wm_video_version: null }]));
  const events = [];
  const db = {
    prepare: () => ({
      all: async () => [{ key: 'shop_name', value: 'Unit Shop' }],
      get: async (id) => { events.push(`read ${id}`); return { ...rows.get(id) }; },
      run: async (rel, version, id) => {
        events.push(`write ${id}`);
        Object.assign(rows.get(id), { wm_video_path: rel, wm_video_version: version });
        return { changes: 1 };
      },
    }),
  };
  const [a, b] = await Promise.all([gm.ensureWatermarkedVideo(db, 1), gm.ensureWatermarkedVideo(db, 2)]);
  created.push(a.rel, b.rel);
  assert.deepStrictEqual(events, ['read 1', 'write 1', 'read 2', 'write 2']);
  assert.ok(a.built && b.built);
  const again = await gm.ensureWatermarkedVideo(db, 1);
  assert.deepStrictEqual([again.rel, again.built], [a.rel, false]);
});

test('processVideo: garbage is BAD_VIDEO and leaves nothing behind', async () => {
  const f = path.join(tmp, 'bad.mp4');
  fs.writeFileSync(f, 'not a video at all');
  const before = filesInDir();
  await assert.rejects(gm.processVideo(f, '.mp4'), (e) => e.code === 'BAD_VIDEO');
  assert.deepStrictEqual(filesInDir(), before);
});

test('makeShareCopy stamps the bottom-right corner', async () => {
  const f = await writeJpeg(path.join(tmp, 'share.jpg'), 1600, 1200, 5);
  const r = track(await gm.processPhoto(f));
  const rel = await gm.makeShareCopy(r.display_path, 'TR-142');
  created.push(rel);
  assert.notStrictEqual(rel, r.display_path);
  const a = await sharp(abs(r.display_path)).metadata();
  const b = await sharp(abs(rel)).metadata();
  assert.strictEqual(b.format, 'jpeg');
  assert.deepStrictEqual([b.width, b.height], [a.width, a.height]);
  const region = { left: a.width - 200, top: a.height - 60, width: 200, height: 60 };
  const ra = await sharp(abs(r.display_path)).extract(region).raw().toBuffer();
  const rb = await sharp(abs(rel)).extract(region).raw().toBuffer();
  assert.ok(!ra.equals(rb), 'corner differs');
});

test('freeDiskMb is positive', async () => assert.ok((await gm.freeDiskMb(os.tmpdir())) > 0));

test('removeFiles never throws', () => {
  gm.removeFiles(['gallery/does-not-exist.jpg', null, undefined]);
});

test('cleanStaleTmp removes only files older than the limit and never throws', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'stale-'));
  const old = path.join(dir, 'old');
  const fresh = path.join(dir, 'fresh');
  fs.writeFileSync(old, 'x');
  fs.writeFileSync(fresh, 'y');
  const twoHoursAgo = (Date.now() - 2 * 60 * 60 * 1000) / 1000;
  fs.utimesSync(old, twoHoursAgo, twoHoursAgo);
  fs.mkdirSync(path.join(dir, 'sub'));
  assert.strictEqual(gm.cleanStaleTmp(dir), 1);
  assert.ok(!fs.existsSync(old), 'old file kept');
  assert.ok(fs.existsSync(fresh), 'fresh file removed');
  assert.ok(fs.existsSync(path.join(dir, 'sub')), 'folder removed');
  assert.strictEqual(gm.cleanStaleTmp(path.join(dir, 'missing')), 0);
});

test('normalizeWhatsapp: 10 digits get 91, longer kept, junk is null', () => {
  const { normalizeWhatsapp } = require('../utils/gallery-phone');
  assert.strictEqual(normalizeWhatsapp('98765 43210'), '919876543210');
  assert.strictEqual(normalizeWhatsapp('+44 7700 900123'), '447700900123');
  assert.strictEqual(normalizeWhatsapp('123'), null);
  assert.strictEqual(normalizeWhatsapp(''), null);
  assert.strictEqual(normalizeWhatsapp('1234567890123456'), null);
});

const solidJpeg = async (w, h) => {
  const f = path.join(tmp, `solid-${w}x${h}-${Math.random().toString(16).slice(2)}.jpg`);
  await sharp({ create: { width: w, height: h, channels: 3, background: { r: 90, g: 140, b: 110 } } }).jpeg({ quality: 90 }).toFile(f);
  const out = gm.newTarget('.jpg');
  fs.mkdirSync(path.dirname(out.abs), { recursive: true });
  fs.copyFileSync(f, out.abs);
  created.push(out.rel);
  return out.rel;
};

test('makeWatermarked keeps size and changes pixels', async () => {
  const src = await solidJpeg(640, 480);
  const rel = await gm.makeWatermarked(src, { on: true, logoRel: '', shopName: 'Petal Shop' });
  created.push(rel);
  assert(/^gallery\/wm\/[0-9a-f]+\.jpg$/.test(rel), rel);
  const meta = await sharp(abs(rel)).metadata();
  assert.strictEqual(meta.width, 640);
  assert.strictEqual(meta.height, 480);
  const a = await sharp(abs(src)).raw().toBuffer();
  const b = await sharp(abs(rel)).raw().toBuffer();
  let diff = 0;
  for (let i = 0; i < a.length; i += 7) if (Math.abs(a[i] - b[i]) > 3) diff++;
  assert(diff > 50, `only ${diff} sampled pixels changed`);
});

test('makeWatermarked with a logo changes pixels too', async () => {
  const src = await solidJpeg(640, 480);
  const logo = gm.newTarget('.png', 'logo');
  await sharp({ create: { width: 200, height: 100, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } } }).png().toFile(logo.abs);
  created.push(logo.rel);
  const rel = await gm.makeWatermarked(src, { on: true, logoRel: logo.rel, shopName: '' });
  created.push(rel);
  const a = await sharp(abs(src)).raw().toBuffer();
  const b = await sharp(abs(rel)).raw().toBuffer();
  let diff = 0;
  for (let i = 0; i < a.length; i += 7) if (Math.abs(a[i] - b[i]) > 3) diff++;
  assert(diff > 50, `only ${diff} sampled pixels changed`);
});

test('watermarkVersion changes with logo, switch and shop name', () => {
  const base = { on: true, logoRel: '', shopName: 'A' };
  const v = gm.watermarkVersion(base);
  assert(/^[0-9a-f]{12}$/.test(v));
  assert.strictEqual(gm.watermarkVersion({ ...base }), v);
  const all = new Set([v, gm.watermarkVersion({ ...base, logoRel: 'gallery/wm/x.png' }), gm.watermarkVersion({ ...base, on: false }), gm.watermarkVersion({ ...base, shopName: 'B' })]);
  assert.strictEqual(all.size, 4);
});

test('off means plain copy', async () => {
  const src = await solidJpeg(640, 480);
  const rel = await gm.makeWatermarked(src, { on: false, logoRel: '', shopName: 'Petal Shop' });
  created.push(rel);
  assert(rel.startsWith('gallery/wm/'));
  const meta = await sharp(abs(rel)).metadata();
  assert.strictEqual(meta.width, 640);
  assert.strictEqual(meta.height, 480);
});

// ---- Task 6: stronger watermark, viewer stamp ----
const crypto = require('crypto');
const { verifyOwnerFile } = require('../utils/gallery-signed');

test('watermark opacity is 0.22 in the SVG layer', async () => {
  assert.strictEqual(gm.WM_OPACITY, 0.22);
  const svg = (await gm.watermarkLayer(400, 300, { on: true, logoRel: '', shopName: 'Petal Shop' })).toString();
  assert(svg.includes('opacity="0.22"'), svg.slice(-200));
});

test('watermarkVersion changes with the opacity (old 0.13 copies are rebuilt)', () => {
  const s = { on: true, logoRel: 'gallery/logo/x.png', shopName: 'A' };
  // The formula before the opacity edit: what every stored copy carries today.
  const legacy = crypto.createHash('sha1').update(`1|${s.logoRel}|${s.shopName}|v1`).digest('hex').slice(0, 12);
  assert.notStrictEqual(gm.watermarkVersion(s), legacy);
  assert.notStrictEqual(gm.watermarkVersion(s, 0.13), gm.watermarkVersion(s, 0.22));
  assert.strictEqual(gm.watermarkVersion(s), gm.watermarkVersion(s, 0.22));
});

test('stampLabel reads "<name> · <D Mon YYYY>"', () => {
  assert.strictEqual(gm.stampLabel('Asha', '2026-12-03'), 'Asha \u00b7 3 Dec 2026');
  assert.strictEqual(gm.stampLabel('', '2027-01-15'), 'Staff \u00b7 15 Jan 2027');
});

const pixelDiff = async (relA, relB) => {
  const a = await sharp(abs(relA)).raw().toBuffer();
  const b = await sharp(abs(relB)).raw().toBuffer();
  let diff = 0;
  for (let i = 0; i < a.length; i += 7) if (Math.abs(a[i] - b[i]) > 3) diff++;
  return diff;
};

test('stampedCopy: cached per person and day, differs per person, logo on even with the switch off', async () => {
  const display = await solidJpeg(640, 480);
  const thumb = await solidJpeg(160, 120);
  const media = { id: 987654321, kind: 'photo', display_path: display, thumb_path: thumb };
  const off = { on: false, logoRel: '', shopName: 'Petal Shop' };
  const day = '2000-01-02';
  const a1 = await gm.stampedCopy(media, 'display', { id: 999999991, name: 'Asha' }, day, off);
  const a2 = await gm.stampedCopy(media, 'line', { id: 999999991, name: 'Asha' }, day, off);
  const b = await gm.stampedCopy(media, 'display', { id: 999999992, name: 'Ravi' }, day, off);
  const t = await gm.stampedCopy(media, 'thumb', { id: 999999991, name: 'Asha' }, day, off);
  try {
    assert(/^gallery\/wm\/stamp\/999999991\/2000-01-02\/987654321-display-[0-9a-f]{10}\.jpg$/.test(a1), a1);
    assert.strictEqual(a2, a1, 'line should reuse the display stamp');
    assert.notStrictEqual(b, a1);
    assert(/987654321-thumb-/.test(t), t);
    const meta = await sharp(abs(a1)).metadata();
    assert.strictEqual(meta.width, 640);
    assert(await pixelDiff(display, a1) > 50, 'stamp did not change the picture');
    const sha = (r) => crypto.createHash('sha256').update(fs.readFileSync(abs(r))).digest('hex');
    assert.notStrictEqual(sha(a1), sha(b), 'two people got the same bytes');
    const again = await gm.stampedCopy(media, 'display', { id: 999999991, name: 'Asha' }, day, off);
    assert.strictEqual(sha(again), sha(a1));
    assert.strictEqual(await gm.stampedCopy(media, 'display', { id: 999999991, name: 'Asha' }, 'today', off), null);
    assert.strictEqual(await gm.stampedCopy({ ...media, display_path: 'gallery/nope.jpg' }, 'display', { id: 999999991, name: 'Asha' }, day, off), null);
  } finally {
    for (const id of [999999991, 999999992]) fs.rmSync(abs(`${gm.STAMP_DIR}/${id}`), { recursive: true, force: true });
  }
});

test('stampedCopy: the same picture asked for at once is rendered once; at most 4 renders at a time', async () => {
  const display = await solidJpeg(640, 480);
  const day = '2000-01-03';
  const ids = [999999993, 999999994];
  const realMkdir = fs.mkdirSync;
  const realRename = fs.renameSync;
  let active = 0;
  let most = 0;
  let renders = 0;
  // A render starts with the folder made and ends with the rename.
  fs.mkdirSync = function patched(dir, ...rest) {
    if (String(dir).includes(`${path.sep}stamp${path.sep}`)) { active += 1; most = Math.max(most, active); }
    return realMkdir.call(fs, dir, ...rest);
  };
  fs.renameSync = function patched(from, to, ...rest) {
    if (String(to).includes(`${path.sep}stamp${path.sep}`)) { active -= 1; renders += 1; }
    return realRename.call(fs, from, to, ...rest);
  };
  try {
    const s = { on: true, logoRel: '', shopName: 'Petal Shop' };
    const media = { id: 987654322, kind: 'photo', display_path: display };
    const same = await Promise.all([1, 2, 3, 4, 5].map(() => gm.stampedCopy(media, 'display', { id: ids[0], name: 'Asha' }, day, s)));
    assert(same.every((r) => r && r === same[0]), JSON.stringify(same));
    assert.strictEqual(renders, 1, `same picture rendered ${renders} times`);
    renders = 0;
    most = 0;
    const many = await Promise.all(Array.from({ length: 10 }, (_, i) => gm.stampedCopy(
      { id: 987654330 + i, kind: 'photo', display_path: display }, 'display', { id: ids[1], name: 'Ravi' }, day, s
    )));
    assert(many.every(Boolean), 'every render made a copy');
    assert.strictEqual(renders, 10);
    assert(most <= 4, `${most} renders at once`);
    assert(most >= 2, `renders ran one by one (${most})`);
  } finally {
    fs.mkdirSync = realMkdir;
    fs.renameSync = realRename;
    for (const id of ids) fs.rmSync(abs(`${gm.STAMP_DIR}/${id}`), { recursive: true, force: true });
  }
});

test('watermarkSettings is cached until settings change; callers get their own copy', async () => {
  const { clearSettingsCache } = require('../utils/settings-cache');
  clearSettingsCache();
  let reads = 0;
  let shop = 'Unit Shop';
  const db = { prepare: () => ({ all: async () => { reads += 1; return [{ key: 'shop_name', value: shop }]; } }) };
  const a = await gm.watermarkSettings(db);
  a.shopName = 'changed by a caller';
  const b = await gm.watermarkSettings(db);
  assert.strictEqual(reads, 1, `reads ${reads}`);
  assert.strictEqual(b.shopName, 'Unit Shop');
  shop = 'New Name';
  clearSettingsCache();
  assert.strictEqual((await gm.watermarkSettings(db)).shopName, 'New Name');
  assert.strictEqual(reads, 2);
  clearSettingsCache();
});

test('galleryRoles is cached until settings change; a read in flight during a change is not kept', async () => {
  const { galleryRoles } = require('../utils/gallery-access');
  const { clearSettingsCache } = require('../utils/settings-cache');
  clearSettingsCache();
  let reads = 0;
  let value = 'manager,counter_staff';
  let hold = null;
  const db = { prepare: () => ({ get: async () => { reads += 1; if (hold) await hold; return { value }; } }) };
  assert.deepStrictEqual(await galleryRoles(db), ['manager', 'counter_staff']);
  (await galleryRoles(db)).push('florist_staff');
  assert.deepStrictEqual(await galleryRoles(db), ['manager', 'counter_staff']);
  assert.strictEqual(reads, 1);
  // A slow read that started before the owner changed the setting.
  clearSettingsCache();
  let release;
  hold = new Promise((r) => { release = r; });
  const slow = galleryRoles(db);
  await new Promise((r) => setImmediate(r));
  value = 'manager';
  clearSettingsCache();
  release();
  hold = null;
  await slow;
  assert.deepStrictEqual(await galleryRoles(db), ['manager'], 'the old value was cached');
  clearSettingsCache();
});

test('cleanOldStamps removes day folders before today and empty person folders only', () => {
  const p1 = abs(`${gm.STAMP_DIR}/999999993`);
  const p2 = abs(`${gm.STAMP_DIR}/999999994`);
  try {
    for (const d of [`${p1}/2000-01-01`, `${p1}/2000-01-05`, `${p2}/2000-01-01`]) {
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(`${d}/1-display-aaaaaaaaaa.jpg`, 'x');
    }
    assert.strictEqual(gm.cleanOldStamps('2000-01-05'), 2);
    assert(!fs.existsSync(`${p1}/2000-01-01`) && fs.existsSync(`${p1}/2000-01-05/1-display-aaaaaaaaaa.jpg`));
    assert(!fs.existsSync(p2), 'empty person folder kept');
    assert.strictEqual(gm.cleanOldStamps('not a day'), 0);
  } finally {
    fs.rmSync(p1, { recursive: true, force: true });
    fs.rmSync(p2, { recursive: true, force: true });
  }
});

test('verifyOwnerFile: kind=constructor (or any inherited key) is a plain refusal', () => {
  for (const kind of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    assert.strictEqual(verifyOwnerFile({ kind, name: 'x', u: '1', e: String(Date.now() + 60000), s: '0'.repeat(32) }), null);
  }
});

(async () => {
  fs.mkdirSync(path.join(gm.GALLERY_DIR, 'wm'), { recursive: true });
  const startFiles = filesInDir();
  let pass = 0;
  for (const [name, fn] of tests) {
    try { await fn(); pass++; console.log(`ok   ${name}`); }
    catch (e) { console.log(`FAIL ${name}\n     ${e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n     ') : e}`); }
  }
  gm.removeFiles(created);
  fs.rmSync(tmp, { recursive: true, force: true });
  const leftover = filesInDir().filter((x) => !startFiles.includes(x));
  if (leftover.length) { console.log(`FAIL leftover files in GALLERY_DIR: ${leftover.join(', ')}`); pass = -1; }
  console.log(`${pass < 0 ? 0 : pass}/${tests.length} passed`);
  process.exit(pass === tests.length ? 0 : 1);
})();
