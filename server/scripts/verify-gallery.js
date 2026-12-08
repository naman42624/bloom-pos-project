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

// ---- Task 4: browse and detail ----
const B = { type: null, tags: [], ids: {}, florist: null };
async function get(token, p) {
  const res = await fetch(`${process.env.API_BASE_URL}/gallery${p}`, { headers: { Authorization: `Bearer ${token}` } });
  let body = null;
  try { body = await res.json(); } catch (_e) { /* not json */ }
  return { status: res.status, body, data: body && body.data };
}
async function exifJpeg(seed, mode, dateTime) {
  let img = picture(900, 700, seed, mode);
  if (dateTime) img = img.withExif({ IFD2: { DateTimeOriginal: dateTime } });
  return img.jpeg({ quality: 88 }).toBuffer();
}
async function browseFixtures() {
  if (B.type) return;
  const db = await getDb();
  const prefix = `Q${runTag}`.slice(0, 9);
  const t = await db.prepare('INSERT INTO gallery_types (name, code_prefix, sort_order) VALUES (?, ?, 99)').run(`Browse test ${runTag}`, prefix);
  B.type = t.lastInsertRowid;
  if (!U.staff) U.staff = await makeUser('counter_staff', `98999${String(runTag).padStart(5, '0')}`);
  B.florist = await makeUser('florist_staff', `98998${String(runTag).padStart(5, '0')}`);
  for (const n of ['one', 'two']) {
    const r = await db.prepare("INSERT INTO gallery_tags (tag_group, name) VALUES ('other', ?)").run(`bt-${n}-${runTag}`);
    B.tags.push({ id: r.lastInsertRowid, name: `bt-${n}-${runTag}` });
  }
  const up = async (key, buf) => {
    const r = track(await upload(U.staff, buf, `${key}.jpg`, 'image/jpeg', { type_id: String(B.type) }));
    assert(r.status === 201, `fixture ${key}: ${r.status} ${JSON.stringify(r.body)}`);
    B.ids[key] = r.data.design;
  };
  await up('a', await exifJpeg(runTag + 101, 'asc', '2023:03:04 10:00:00'));
  await up('b', await exifJpeg(runTag + 102, 'vert', '2025:06:07 11:00:00'));
  await up('c', await exifJpeg(runTag + 103, 'flip'));
  await up('d', await sharp(await exifJpeg(runTag + 104, 'asc', '2022:01:01 09:00:00')).rotate(90).jpeg().toBuffer());
  const link = (d, t2) => db.prepare('INSERT INTO gallery_design_tags (design_id, tag_id) VALUES (?, ?) RETURNING design_id').run(B.ids[d].id, B.tags[t2].id);
  await link('a', 0); await link('a', 1); await link('b', 0);
  await db.prepare('UPDATE gallery_designs SET title = ? WHERE id = ?').run(`Zebra title ${runTag}`, B.ids.c.id);
  await db.prepare('UPDATE gallery_designs SET price_min = 500, price_max = 900, price_note = ? WHERE id = ?').run('per piece', B.ids.a.id);
  await db.prepare('UPDATE gallery_designs SET merged_into_id = ?, archived_at = NOW() WHERE id = ?').run(B.ids.a.id, B.ids.d.id);
}
const codesOf = (r) => r.data.map((x) => x.code);

check('browse: sort=newest uses taken_at', async () => {
  await browseFixtures();
  const r = await get(U.staff, `/designs?sort=newest&tag_ids=${B.tags[0].id}`);
  assert(r.status === 200 && r.body.success === true, `status ${r.status} ${JSON.stringify(r.body)}`);
  assert(JSON.stringify(codesOf(r.body)) === JSON.stringify([B.ids.b.code, B.ids.a.code]), `order ${codesOf(r.body)}`);
  const x = r.body.data[0];
  assert(x.cover && /^\/uploads\/gallery\//.test(x.cover.thumb_url) && x.cover.kind === 'photo' && x.media_count === 1 && x.has_video === false, `shape ${JSON.stringify(x)}`);
});

check('browse: tag filter is AND; to_tag lists untagged only; to_tag_count matches', async () => {
  await browseFixtures();
  const both = await get(U.staff, `/designs?tag_ids=${B.tags[0].id},${B.tags[1].id}`);
  assert(JSON.stringify(codesOf(both.body)) === JSON.stringify([B.ids.a.code]), `and ${codesOf(both.body)}`);
  assert(both.body.total === 1, `total ${both.body.total}`);
  const junk = await get(U.staff, `/designs?tag_ids=${B.tags[1].id},abc,-3,0`);
  assert(JSON.stringify(codesOf(junk.body)) === JSON.stringify([B.ids.a.code]), `junk ${codesOf(junk.body)}`);
  const tt = await get(U.staff, `/designs?to_tag=1&type_id=${B.type}`);
  assert(JSON.stringify(codesOf(tt.body)) === JSON.stringify([B.ids.c.code]), `to_tag ${codesOf(tt.body)}`);
  const db = await getDb();
  const n = await db.prepare(`SELECT COUNT(*) AS n FROM gallery_designs d WHERE d.archived_at IS NULL AND d.merged_into_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM gallery_design_tags t WHERE t.design_id = d.id)`).get();
  assert(tt.body.to_tag_count === Number(n.n), `count ${tt.body.to_tag_count} vs ${n.n}`);
  const all = await get(U.staff, `/designs?type_id=${B.type}&limit=120`);
  assert(!codesOf(all.body).includes(B.ids.d.code), 'archived merged design listed');
});

check('browse: q finds by code, title, tag name and a merged-away code', async () => {
  await browseFixtures();
  const by = async (q) => codesOf(await get(U.staff, `/designs?type_id=${B.type}&q=${encodeURIComponent(q)}`));
  let c = await by(B.ids.c.code.toLowerCase());
  assert(c.length === 1 && c[0] === B.ids.c.code, `code ${c}`);
  c = await by(`zebra title ${runTag}`);
  assert(c.length === 1 && c[0] === B.ids.c.code, `title ${c}`);
  c = await by(B.tags[1].name.toUpperCase());
  assert(c.length === 1 && c[0] === B.ids.a.code, `tag ${c}`);
  c = await by(B.ids.d.code);
  assert(c.length === 1 && c[0] === B.ids.a.code, `merged ${c}`);
  c = await by('100%_');
  assert(c.length === 0, `wildcards matched ${c}`);
});

check('browse: page 2 with limit 1 returns the second item and the same total', async () => {
  await browseFixtures();
  const p1 = await get(U.staff, `/designs?type_id=${B.type}&sort=newest&limit=1&page=1`);
  const p2 = await get(U.staff, `/designs?type_id=${B.type}&sort=newest&limit=1&page=2`);
  assert(p1.body.data.length === 1 && p2.body.data.length === 1, 'one item per page');
  assert(p1.body.data[0].id !== p2.body.data[0].id, 'same item on both pages');
  assert(p1.body.total === 3 && p2.body.total === 3, `totals ${p1.body.total} ${p2.body.total}`);
  assert(p2.body.data[0].code === B.ids.b.code, `second is ${p2.body.data[0].code}`);
});

check('browse: sorts best, shared and ordered all answer and best=1 filters', async () => {
  await browseFixtures();
  const db = await getDb();
  await db.prepare('UPDATE gallery_designs SET is_best = 1, share_count = 5 WHERE id = ?').run(B.ids.b.id);
  for (const s of ['best', 'shared', 'ordered', 'newest']) {
    const r = await get(U.staff, `/designs?type_id=${B.type}&sort=${s}`);
    assert(r.status === 200 && r.body.total === 3, `${s}: ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
  }
  const best = await get(U.staff, `/designs?type_id=${B.type}&sort=best`);
  assert(best.body.data[0].code === B.ids.b.code && best.body.data[0].is_best === true, 'best first');
  const shared = await get(U.staff, `/designs?type_id=${B.type}&sort=shared`);
  assert(shared.body.data[0].code === B.ids.b.code, 'shared first');
  const only = await get(U.staff, `/designs?type_id=${B.type}&best=1`);
  assert(JSON.stringify(codesOf(only.body)) === JSON.stringify([B.ids.b.code]), `best=1 ${codesOf(only.body)}`);
});

check('detail: TR-140 resolves to the kept design with resolved_from', async () => {
  await browseFixtures();
  const r = await get(U.staff, `/designs/${B.ids.d.code.toLowerCase()}`);
  assert(r.status === 200, `status ${r.status} ${JSON.stringify(r.body)}`);
  const d = r.data;
  assert(d.id === B.ids.a.id && d.code === B.ids.a.code && d.resolved_from === B.ids.d.code, `resolved ${JSON.stringify(d)}`);
  assert(d.tags.length === 2 && d.tags[0].tag_group === 'other', 'tags');
  assert(d.merged_codes.includes(B.ids.d.code), `merged_codes ${d.merged_codes}`);
  assert(d.type.id === B.type && d.media.length === 1 && /^\/uploads\//.test(d.media[0].hq_url) && 'near_duplicate' in d.media[0], `media ${JSON.stringify(d.media)}`);
  assert(d.media[0].video_url === null && d.media[0].poster_url === null, 'photo has no video urls');
  const byId = await get(U.staff, `/designs/${B.ids.d.id}`);
  assert(byId.data.id === B.ids.a.id && byId.data.resolved_from === B.ids.d.code, 'numeric merged id resolves');
  const db = await getDb();
  const ma = await db.prepare('SELECT id FROM gallery_media WHERE design_id = ?').get(B.ids.a.id);
  await db.prepare('UPDATE gallery_media SET near_duplicate_of = ? WHERE design_id = ?').run(ma.id, B.ids.b.id);
  const nb = await get(U.staff, `/designs/${B.ids.b.id}`);
  const nd = nb.data.media[0].near_duplicate;
  assert(nd && nd.media_id === ma.id && nd.design_id === B.ids.a.id && nd.code === B.ids.a.code, `near ${JSON.stringify(nd)}`);
  const plain = await get(U.staff, `/designs/${B.ids.a.code}`);
  assert(!('resolved_from' in plain.data), 'resolved_from only when merged');
});

check('detail: unknown and archived-not-merged designs answer 404 with the copy', async () => {
  await browseFixtures();
  const db = await getDb();
  const u = await get(U.staff, '/designs/NOPE-99999');
  assert(u.status === 404 && u.body.message === "We couldn't find that design.", `unknown ${u.status} ${JSON.stringify(u.body)}`);
  await db.prepare('UPDATE gallery_designs SET archived_at = NOW() WHERE id = ?').run(B.ids.c.id);
  const a = await get(U.staff, `/designs/${B.ids.c.id}`);
  await db.prepare('UPDATE gallery_designs SET archived_at = NULL WHERE id = ?').run(B.ids.c.id);
  assert(a.status === 404, `archived ${a.status}`);
});

check('detail: florist gets no price key at all; counter staff gets price', async () => {
  await browseFixtures();
  const f = await get(B.florist, `/designs/${B.ids.a.id}`);
  assert(f.status === 200, `florist ${f.status}`);
  assert(!('price' in f.data), 'florist got a price key');
  assert(!JSON.stringify(f.body).includes('price_'), 'florist body mentions price_');
  const c = await get(U.staff, `/designs/${B.ids.a.id}`);
  assert(c.data.price && c.data.price.min === 500 && c.data.price.max === 900 && c.data.price.note === 'per piece' && Array.isArray(c.data.price.last_sold) && c.data.price.last_sold.length === 0, `price ${JSON.stringify(c.data.price)}`);
  const none = await get(U.staff, `/designs/${B.ids.b.id}`);
  assert(none.data.price.min === null && none.data.price.max === null, 'null prices stay null');
});

check('browse: a design with no media still lists; a rider is refused', async () => {
  await browseFixtures();
  const db = await getDb();
  const r = await db.prepare('INSERT INTO gallery_designs (type_id, code) VALUES (?, ?)').run(B.type, `ZN-${runTag}`);
  U.designIds.add(r.lastInsertRowid);
  const l = await get(U.staff, `/designs?type_id=${B.type}&q=ZN-${runTag}`);
  assert(l.body.data.length === 1 && l.body.data[0].cover === null && l.body.data[0].media_count === 0, `nomedia ${JSON.stringify(l.body)}`);
  const rider = await makeUser('delivery_partner', `98997${String(runTag).padStart(5, '0')}`);
  const x = await get(rider, '/designs');
  assert(x.status === 403, `rider ${x.status}`);
});

h.run({
  cleanup: async () => {
    const db = await getDb();
    for (const id of U.designIds) {
      const media = await db.prepare('SELECT hq_path, display_path, thumb_path, poster_path, video_path, share_path FROM gallery_media WHERE design_id = ?').all(id);
      for (const m of media) gm.removeFiles(Object.values(m));
      await db.prepare('DELETE FROM gallery_designs WHERE id = ?').run(id);
    }
    for (const t of B.tags) await db.prepare('DELETE FROM gallery_tags WHERE id = ?').run(t.id);
    if (B.type) await db.prepare('DELETE FROM gallery_types WHERE id = ?').run(B.type);
    for (const id of U.userIds) await db.prepare('DELETE FROM users WHERE id = ?').run(id);
    fs.rmSync(U.tmp, { recursive: true, force: true });
  },
});
