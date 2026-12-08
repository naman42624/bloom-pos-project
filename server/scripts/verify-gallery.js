#!/usr/bin/env node
/**
 * Live verification of the photo gallery. Local dev only.
 * Every gallery task adds its checks here.
 */
require('./lib/alert-cleanup');
const h = require('./lib/verify-harness');
const { withTransaction } = require('../config/database-async');
const { check, assert, getDb } = h;
const fs = require('fs');
const os = require('os');
const path = require('path');
const jwt = require('jsonwebtoken');
const sharp = require('sharp');
const ffmpegPath = require('ffmpeg-static');
const { execFileSync } = require('child_process');
const gm = require('../utils/gallery-media');

check('schema: gallery tables and sale_items.gallery_design_id exist', async () => {
  const db = await getDb();
  const wanted = [
    ['gallery_types', 'next_number'],
    ['gallery_designs', 'merged_into_id'],
    ['gallery_media', 'sha256'],
    ['gallery_media', 'share_path'],
    ['gallery_links', 'token'],
    ['sale_items', 'gallery_design_id'],
  ];
  for (const [t, c] of wanted) {
    const row = await db.prepare('SELECT 1 AS ok FROM information_schema.columns WHERE table_name = ? AND column_name = ?').get(t, c);
    assert(row, `missing ${t}.${c}`);
  }
});

check('schema: six types seeded in order', async () => {
  const db = await getDb();
  const rows = await db.prepare('SELECT code_prefix FROM gallery_types ORDER BY sort_order').all();
  const got = rows.map((r) => r.code_prefix);
  assert(JSON.stringify(got) === JSON.stringify(['TR', 'BL', 'BQ', 'CR', 'JM', 'OT']), `got ${got}`);
});

check('schema: settings seeded', async () => {
  const db = await getDb();
  const a = await db.prepare("SELECT value FROM settings WHERE key = 'gallery_link_default_days'").get();
  const b = await db.prepare("SELECT value FROM settings WHERE key = 'gallery_min_free_disk_mb'").get();
  assert(a && a.value === '30', `days ${JSON.stringify(a)}`);
  assert(b && b.value === '2048', `disk ${JSON.stringify(b)}`);
});

check('schema: sha256 and code are unique', async () => {
  const db = await getDb();
  const type = await db.prepare("SELECT id FROM gallery_types WHERE code_prefix = 'OT'").get();
  const code = `ZV-${Date.now()}`;
  // Rolled back, so nothing is left behind whether it passes or fails.
  let threw = false;
  await withTransaction(async (tx) => {
    await tx.prepare('INSERT INTO gallery_designs (type_id, code) VALUES (?, ?)').run(type.id, code);
    try {
      await tx.prepare('SAVEPOINT dup').run();
      await tx.prepare('INSERT INTO gallery_designs (type_id, code) VALUES (?, ?)').run(type.id, code);
    } catch (e) {
      threw = e.code === '23505' || /unique|duplicate/i.test(e.message);
    }
    throw new Error('__rollback__');
  }).catch((e) => { if (e.message !== '__rollback__') throw e; });
  assert(threw, 'second design with the same code was accepted');
  const left = await db.prepare('SELECT 1 AS x FROM gallery_designs WHERE code = ?').get(code);
  assert(!left, 'test row left behind');
});


// ---- Task 3: upload ----
const U = { owner: null, staff: null, tmp: fs.mkdtempSync(path.join(os.tmpdir(), 'verify-gallery-')), userIds: [], designIds: new Set(), first: null };
const UPLOADS = path.join(__dirname, '..', 'uploads');
const runTag = Date.now() % 100000;

function rng(seed) { let x = seed; return () => { x = (x * 1664525 + 1013904223) % 4294967296; return x / 4294967296; }; }
function picture(w, hgt, seed, mode) {
  const rnd = rng(seed);
  const buf = Buffer.alloc(w * hgt * 3);
  for (let y = 0; y < hgt; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 3;
    const n = (rnd() - 0.5) * 30;
    const g = mode === 'flip' ? (1 - x / w) * 255 : mode === 'vert' ? (y / hgt) * 255 : (x / w) * 255;
    const g2 = mode === 'vert' ? (x / w) * 255 : (y / hgt) * 255;
    buf[i] = Math.max(0, Math.min(255, g + n));
    buf[i + 1] = Math.max(0, Math.min(255, g2 + n));
    buf[i + 2] = Math.max(0, Math.min(255, 128 + n));
  }
  return sharp(buf, { raw: { width: w, height: hgt, channels: 3 } });
}
const jpeg = (w, hgt, seed, mode, q = 90) => picture(w, hgt, seed, mode).jpeg({ quality: q }).toBuffer();

async function upload(token, buffer, filename, mime, fields = {}) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  fd.append('file', new Blob([buffer], { type: mime }), filename);
  const res = await fetch(`${process.env.API_BASE_URL}/gallery/upload`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: fd });
  let body = null;
  try { body = await res.json(); } catch (_e) { /* not json */ }
  return { status: res.status, body, data: body && body.data };
}
const listDir = (d) => (fs.existsSync(d) ? fs.readdirSync(d).sort() : []);
async function mediaOf(id) { const db = await getDb(); return db.prepare('SELECT * FROM gallery_media WHERE design_id = ?').all(id); }
function track(r) { if (r.data && r.data.design) U.designIds.add(r.data.design.id); return r; }
async function makeUser(role, phone) {
  const db = await getDb();
  const r = await db.prepare("INSERT INTO users (name, phone, password, role) VALUES (?, ?, 'x', ?)").run(`G3 ${role}`, phone, role);
  U.userIds.push(r.lastInsertRowid);
  return jwt.sign({ id: r.lastInsertRowid }, process.env.JWT_SECRET);
}
async function ownerToken() { if (!U.owner) U.owner = await h.loginOwner(); return U.owner.token; }

check('upload: a photo becomes a new design TR-n in To tag', async () => {
  const db = await getDb();
  U.staff = await makeUser('counter_staff', `98999${String(runTag).padStart(5, '0')}`);
  const tr = await db.prepare("SELECT id FROM gallery_types WHERE code_prefix = 'TR'").get();
  U.photoA = await jpeg(1600, 1200, runTag, 'asc');
  const r = track(await upload(U.staff, U.photoA, 'a.jpg', 'image/jpeg', { type_id: String(tr.id) }));
  assert(r.status === 201, `status ${r.status} ${JSON.stringify(r.body)}`);
  assert(r.data.status === 'added' && /^TR-\d+$/.test(r.data.design.code), `data ${JSON.stringify(r.data)}`);
  U.first = r.data.design;
  const media = await mediaOf(U.first.id);
  assert(media.length === 1 && media[0].kind === 'photo', 'one photo row expected');
  for (const k of ['hq_path', 'display_path', 'thumb_path']) assert(fs.existsSync(path.join(UPLOADS, media[0][k])), `${k} missing on disk`);
  const d = await db.prepare('SELECT cover_media_id, created_by FROM gallery_designs WHERE id = ?').get(U.first.id);
  assert(d.cover_media_id === media[0].id, 'cover not set');
  const tags = await db.prepare('SELECT COUNT(*) AS n FROM gallery_design_tags WHERE design_id = ?').get(U.first.id);
  assert(Number(tags.n) === 0, 'new design should be untagged (To tag)');
});

check('upload: the same bytes again is a duplicate with the same code', async () => {
  const db = await getDb();
  const before = Number((await db.prepare('SELECT COUNT(*) AS n FROM gallery_media').get()).n);
  const r = await upload(U.staff, U.photoA, 'again.jpg', 'image/jpeg');
  assert(r.status === 200 && r.data.status === 'duplicate', `got ${r.status} ${JSON.stringify(r.body)}`);
  assert(r.data.design.id === U.first.id && r.data.design.code === U.first.code, 'wrong design returned');
  const after = Number((await db.prepare('SELECT COUNT(*) AS n FROM gallery_media').get()).n);
  assert(after === before, 'a row was added');
});

check('upload: a duplicate of a merged-away design answers the kept code', async () => {
  const db = await getDb();
  const ot = await db.prepare("SELECT id FROM gallery_types WHERE code_prefix = 'OT'").get();
  const buf = await jpeg(900, 700, runTag + 11, 'vert');
  const a = track(await upload(U.staff, buf, 'm.jpg', 'image/jpeg', { type_id: String(ot.id) }));
  assert(a.status === 201, `first ${a.status} ${JSON.stringify(a.body)}`);
  await db.prepare('UPDATE gallery_designs SET merged_into_id = ?, archived_at = NOW() WHERE id = ?').run(U.first.id, a.data.design.id);
  const r = await upload(U.staff, buf, 'm2.jpg', 'image/jpeg');
  assert(r.status === 200 && r.data.design.id === U.first.id && r.data.design.code === U.first.code, `got ${JSON.stringify(r.body)}`);
});

check('upload: two parallel uploads of new identical bytes give one added and one duplicate', async () => {
  const buf = await jpeg(1000, 800, runTag + 21, 'flip');
  const filesBefore = listDir(gm.GALLERY_DIR).filter((f) => f !== 'tmp').length;
  const rows = await Promise.all([upload(U.staff, buf, 'p1.jpg', 'image/jpeg'), upload(U.staff, buf, 'p2.jpg', 'image/jpeg')]);
  rows.forEach(track);
  const codes = rows.map((r) => r.status).sort();
  assert(JSON.stringify(codes) === '[200,201]', `statuses ${codes} ${JSON.stringify(rows.map((r) => r.body))}`);
  const added = rows.find((r) => r.status === 201); const dup = rows.find((r) => r.status === 200);
  assert(dup.data.status === 'duplicate' && dup.data.design.code === added.data.design.code, 'duplicate must point at the added design');
  const filesAfter = listDir(gm.GALLERY_DIR).filter((f) => f !== 'tmp').length;
  assert(filesAfter - filesBefore === 3, `expected 3 new files, got ${filesAfter - filesBefore}`);
  const db = await getDb();
  const n = await db.prepare('SELECT COUNT(*) AS n FROM gallery_media m WHERE m.design_id = ?').get(added.data.design.id);
  assert(Number(n.n) === 1, 'one media row expected');
});

check('upload: a recompressed copy is added and flagged as a near duplicate of the first', async () => {
  const copy = await sharp(U.photoA).resize(1500, 1125).jpeg({ quality: 55 }).toBuffer();
  const r = track(await upload(U.staff, copy, 'copy.jpg', 'image/jpeg'));
  assert(r.status === 201 && r.data.status === 'added', `got ${r.status} ${JSON.stringify(r.body)}`);
  assert(r.data.near_duplicate && r.data.near_duplicate.design_id === U.first.id && r.data.near_duplicate.code === U.first.code, `near ${JSON.stringify(r.data.near_duplicate)}`);
  const m = (await mediaOf(r.data.design.id))[0];
  const orig = (await mediaOf(U.first.id))[0];
  assert(m.near_duplicate_of === orig.id, 'near_duplicate_of should be the matched media id');
});

check('upload: a corrupt jpg answers 400 and leaves no new file or row', async () => {
  const db = await getDb();
  const before = { main: listDir(gm.GALLERY_DIR), tmp: listDir(path.join(gm.GALLERY_DIR, 'tmp')) };
  const rowsBefore = Number((await db.prepare('SELECT COUNT(*) AS n FROM gallery_designs').get()).n);
  const r = await upload(U.staff, Buffer.from('this is not an image at all'), 'bad.jpg', 'image/jpeg');
  assert(r.status === 400 && r.body.message === "That file isn't a photo or video we can use.", `got ${r.status} ${JSON.stringify(r.body)}`);
  const after = { main: listDir(gm.GALLERY_DIR), tmp: listDir(path.join(gm.GALLERY_DIR, 'tmp')) };
  assert(JSON.stringify(before) === JSON.stringify(after), 'directory listing changed');
  const rowsAfter = Number((await db.prepare('SELECT COUNT(*) AS n FROM gallery_designs').get()).n);
  assert(rowsAfter === rowsBefore, 'a design row was left behind');
});

check('upload: a HEIC file answers 400 with the iPhone copy and an unknown type 400', async () => {
  const heic = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic'), Buffer.alloc(40)]);
  const r = await upload(U.staff, heic, 'x.heic', 'image/heic');
  assert(r.status === 400 && r.body.message === "This photo is in iPhone format. Share it again from Photos as 'Most Compatible'.", `got ${r.status} ${JSON.stringify(r.body)}`);
  const t = await upload(U.staff, Buffer.from('hello'), 'notes.txt', 'text/plain');
  assert(t.status === 400 && t.body.message === "That file isn't a photo or video we can use.", `txt ${t.status} ${JSON.stringify(t.body)}`);
});

check('upload: an empty type goes to Other (OT-n)', async () => {
  const buf = await jpeg(800, 800, runTag + 31, 'vert');
  const r = track(await upload(U.staff, buf, 'o.jpg', 'image/jpeg', { type_id: '' }));
  assert(r.status === 201 && /^OT-\d+$/.test(r.data.design.code), `got ${r.status} ${JSON.stringify(r.body)}`);
});

check('upload: the client file date is used only when EXIF has none', async () => {
  const buf = await jpeg(700, 700, runTag + 41, 'flip', 70);
  const r = track(await upload(U.staff, await sharp(buf).modulate({ brightness: 1.1 }).jpeg().toBuffer(), 'd.jpg', 'image/jpeg', { taken_at: '2024-03-05T10:00:00Z' }));
  assert(r.status === 201, `got ${r.status} ${JSON.stringify(r.body)}`);
  const db = await getDb();
  const row = await db.prepare("SELECT to_char(taken_at, 'YYYY-MM-DD HH24:MI:SS') AS t FROM gallery_media WHERE design_id = ?").get(r.data.design.id);
  assert(row.t === '2024-03-05 15:30:00', `taken_at ${row.t}`);
});

check('upload: disk guard', async () => {
  const db = await getDb();
  const old = await db.prepare("SELECT value FROM settings WHERE key = 'gallery_min_free_disk_mb'").get();
  const before = { main: listDir(gm.GALLERY_DIR), tmp: listDir(path.join(gm.GALLERY_DIR, 'tmp')) };
  try {
    await db.prepare("UPDATE settings SET value = '99999999' WHERE key = 'gallery_min_free_disk_mb'").run();
    const r = await upload(U.staff, await jpeg(300, 300, runTag + 51, 'asc'), 'g.jpg', 'image/jpeg');
    assert(r.status === 507 && r.body.message === 'The shop server is almost full. Tell the owner.', `got ${r.status} ${JSON.stringify(r.body)}`);
  } finally {
    await db.prepare("UPDATE settings SET value = ? WHERE key = 'gallery_min_free_disk_mb'").run(old.value);
  }
  const after = { main: listDir(gm.GALLERY_DIR), tmp: listDir(path.join(gm.GALLERY_DIR, 'tmp')) };
  assert(JSON.stringify(before) === JSON.stringify(after), 'files written despite low disk');
});

check('upload: a 101 MB .mp4 answers 413 with the video copy', async () => {
  const before = listDir(path.join(gm.GALLERY_DIR, 'tmp'));
  const r = await upload(U.staff, Buffer.alloc(101 * 1024 * 1024), 'big.mp4', 'video/mp4');
  assert(r.status === 413 && r.body.message === 'This video is over 100 MB. Trim it on the phone and try again.', `got ${r.status} ${JSON.stringify(r.body)}`);
  assert(JSON.stringify(before) === JSON.stringify(listDir(path.join(gm.GALLERY_DIR, 'tmp'))), 'tmp file left behind');
});

check('upload: owner can upload, florist, rider and helper get 403', async () => {
  const buf = await jpeg(500, 500, runTag + 61, 'vert', 60);
  const roles = [['florist_staff', '1'], ['delivery_partner', '2'], ['helper', '3']];
  for (const [role, n] of roles) {
    const t = await makeUser(role, `98998${String(runTag).padStart(5, '0')}${n}`.slice(0, 10));
    const r = await upload(t, buf, 'f.jpg', 'image/jpeg');
    assert(r.status === 403, `${role} got ${r.status} ${JSON.stringify(r.body)}`);
  }
  const o = track(await upload(await ownerToken(), await sharp(buf).modulate({ brightness: 0.8 }).jpeg().toBuffer(), 'ow.jpg', 'image/jpeg'));
  assert(o.status === 201 || o.status === 200, `owner got ${o.status} ${JSON.stringify(o.body)}`);
});

check('upload: a video gets poster, duration and kind video', async () => {
  const src = path.join(U.tmp, 'v.mp4');
  execFileSync(ffmpegPath, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `testsrc=duration=2:size=640x360:rate=25`, '-pix_fmt', 'yuv420p', '-metadata', `title=t${runTag}`, src]);
  const r = track(await upload(U.staff, fs.readFileSync(src), 'v.mp4', 'video/mp4'));
  assert(r.status === 201 && r.data.near_duplicate === null, `got ${r.status} ${JSON.stringify(r.body)}`);
  const m = (await mediaOf(r.data.design.id))[0];
  assert(m.kind === 'video' && m.video_path && m.poster_path && m.thumb_path, 'video paths missing');
  assert(Number(m.duration_seconds) > 1.5 && Number(m.duration_seconds) < 2.5, `duration ${m.duration_seconds}`);
  assert(m.phash === null, 'videos are not hashed');
  assert(fs.existsSync(path.join(UPLOADS, m.video_path)) && fs.existsSync(path.join(UPLOADS, m.poster_path)), 'files missing');
});

h.run({
  cleanup: async () => {
    const db = await getDb();
    for (const id of U.designIds) {
      const media = await db.prepare('SELECT hq_path, display_path, thumb_path, poster_path, video_path, share_path FROM gallery_media WHERE design_id = ?').all(id);
      for (const m of media) gm.removeFiles(Object.values(m));
      await db.prepare('DELETE FROM gallery_designs WHERE id = ?').run(id);
    }
    for (const id of U.userIds) await db.prepare('DELETE FROM users WHERE id = ?').run(id);
    fs.rmSync(U.tmp, { recursive: true, force: true });
  },
});
