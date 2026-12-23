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
const { todayStr } = require('../utils/time');
const { clearSettingsCache } = require('../utils/settings-cache');

// The server and this process keep gallery settings for up to 30 s. Settings
// written straight to the database here are followed by forgetSettings, and
// this process always reads them fresh.
const readWatermarkSettings = gm.watermarkSettings;
gm.watermarkSettings = async (db) => { clearSettingsCache(); return readWatermarkSettings(db); };
async function forgetSettings() {
  clearSettingsCache();
  // Any owner settings save makes the server forget its cached values.
  const r = await h.api('PUT', '/settings', await ownerToken(), { settings: {} });
  if (r.status !== 200) throw new Error(`settings refresh: ${r.status}`);
}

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
// Gallery files come only through signed or token links now (no /uploads/gallery).
const ORIGIN = String(process.env.API_BASE_URL || '').replace(/\/api\/?$/, '');
async function fetchFile(u) {
  const res = await fetch(`${ORIGIN}${u}`);
  return { status: res.status, buf: Buffer.from(await res.arrayBuffer()) };
}
const sameFile = (buf, rel) => !!rel && fs.existsSync(path.join(UPLOADS, rel)) && buf.equals(fs.readFileSync(path.join(UPLOADS, rel)));
const linkPath = (u) => String(u || '').replace(/\?.*$/, '');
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
// The gallery needs a clock-in for counter staff, employees and florists, and
// florists need the owner's tick (Task 6). These checks test the role lists
// themselves, so every gated test user is clocked in and all roles are ticked
// for the run; the setting is put back in cleanup. verify-gallery-lock tests
// the clock-in rule and the ticks.
const GR = { backup: undefined };
async function makeUser(role, phone) {
  const db = await getDb();
  if (GR.backup === undefined) {
    const row = await db.prepare("SELECT value FROM settings WHERE key = 'gallery_roles'").get();
    GR.backup = row ? row.value : null;
    await db.prepare("UPDATE settings SET value = 'manager,counter_staff,employee,florist_staff' WHERE key = 'gallery_roles'").run();
    await forgetSettings();
  }
  const r = await db.prepare("INSERT INTO users (name, phone, password, role) VALUES (?, ?, 'x', ?)").run(`G3 ${role}`, phone, role);
  U.userIds.push(r.lastInsertRowid);
  if (['counter_staff', 'employee', 'florist_staff'].includes(role)) {
    await db.prepare('INSERT INTO attendance (user_id, location_id, date, clock_in) VALUES (?, ?, ?, CURRENT_TIMESTAMP)').run(r.lastInsertRowid, h.TEST_LOCATION_ID, todayStr());
  }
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
  // The raw file is unlinked in the route's finally, just after the answer is sent; allow it a moment.
  let same = false;
  for (let i = 0; i < 20 && !same; i++) {
    same = JSON.stringify(before) === JSON.stringify(listDir(path.join(gm.GALLERY_DIR, 'tmp')));
    if (!same) await new Promise((r) => setTimeout(r, 100));
  }
  assert(same, 'tmp file left behind');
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
  assert(x.cover && /^\/api\/gallery\/file\/\d+\/thumb\?/.test(x.cover.thumb_url) && x.cover.kind === 'photo' && x.media_count === 1 && x.has_video === false, `shape ${JSON.stringify(x)}`);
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
  assert(d.type.id === B.type && d.media.length === 1 && d.media[0].hq_url === null && /^\/api\/gallery\/file\//.test(d.media[0].display_url) && 'near_duplicate' in d.media[0], `media ${JSON.stringify(d.media)}`);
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

// ---- Task 5: editing, merge, types, tags, settings ----
async function send(token, method, p, body) {
  const res = await fetch(`${process.env.API_BASE_URL}/gallery${p}`, {
    method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  let b = null;
  try { b = await res.json(); } catch (_e) { /* not json */ }
  return { status: res.status, body: b, data: b && b.data };
}
const E = { tags: [], types: [], settingsBackup: null, ready: false };
async function editFixtures() {
  if (E.ready) return;
  E.ready = true;
  await browseFixtures();
  E.owner = await ownerToken();
  E.manager = await makeUser('manager', `98996${String(runTag).padStart(5, '0')}`);
  const db = await getDb();
  const t = await db.prepare('INSERT INTO gallery_types (name, code_prefix, sort_order) VALUES (?, ?, 98)').run(`Edit test ${runTag}`, `E${runTag}`.slice(0, 9));
  E.type = t.lastInsertRowid;
  E.types.push(E.type);
  const mk = async (seed, mode) => {
    const r = track(await upload(U.staff, await jpeg(800, 600, runTag + seed, mode), `e${seed}.jpg`, 'image/jpeg', { type_id: String(E.type) }));
    assert(r.status === 201, `edit fixture ${seed}: ${r.status} ${JSON.stringify(r.body)}`);
    return r.data.design;
  };
  E.a = await mk(201, 'asc'); E.b = await mk(202, 'vert'); E.c = await mk(203, 'flip');
  E.tagA = (await db.prepare("INSERT INTO gallery_tags (tag_group, name) VALUES ('other', ?)").run(`et-a-${runTag}`)).lastInsertRowid;
  E.tagB = (await db.prepare("INSERT INTO gallery_tags (tag_group, name) VALUES ('other', ?)").run(`et-b-${runTag}`)).lastInsertRowid;
  E.tags.push(E.tagA, E.tagB);
}
const designRow = async (id) => (await getDb()).prepare('SELECT * FROM gallery_designs WHERE id = ?').get(id);
const tagsOf = async (id) => (await (await getDb()).prepare('SELECT tag_id FROM gallery_design_tags WHERE design_id = ? ORDER BY tag_id').all(id)).map((r) => r.tag_id);

check('bulk: add and remove tags on 3 designs; counter staff gets 403', async () => {
  await editFixtures();
  const ids = [E.a.id, E.b.id, E.c.id];
  const r1 = await send(E.manager, 'POST', '/designs/bulk', { design_ids: ids, add_tag_ids: [E.tagA, E.tagB] });
  assert(r1.status === 200 && r1.data.updated === 3, `add ${r1.status} ${JSON.stringify(r1.body)}`);
  const again = await send(E.manager, 'POST', '/designs/bulk', { design_ids: ids, add_tag_ids: [E.tagA] });
  assert(again.status === 200, `add again ${again.status}`);
  for (const id of ids) assert((await tagsOf(id)).length === 2, `tags on ${id}`);
  const r2 = await send(E.manager, 'POST', '/designs/bulk', { design_ids: ids, remove_tag_ids: [E.tagB], is_best: true });
  assert(r2.status === 200 && r2.data.updated === 3, `remove ${JSON.stringify(r2.body)}`);
  for (const id of ids) {
    assert(JSON.stringify(await tagsOf(id)) === JSON.stringify([E.tagA]), `after remove ${id}`);
    assert(Number((await designRow(id)).is_best) === 1, 'is_best set');
  }
  const bad = await send(E.manager, 'POST', '/designs/bulk', { design_ids: ids, type_id: 999999999 });
  assert(bad.status === 400 && bad.body.message === 'Pick a type from the list.', `bad type ${JSON.stringify(bad.body)}`);
  const skip = await send(E.manager, 'POST', '/designs/bulk', { design_ids: [E.a.id, 999999999], is_best: false });
  assert(skip.data.updated === 1, `skip unknown ${JSON.stringify(skip.body)}`);
  const f = await send(U.staff, 'POST', '/designs/bulk', { design_ids: ids, add_tag_ids: [E.tagA] });
  assert(f.status === 403, `counter ${f.status}`);
  const big = await send(E.manager, 'POST', '/designs/bulk', { design_ids: Array.from({ length: 501 }, (_, i) => i + 1) });
  assert(big.status === 400, `501 ids ${big.status}`);
});

check('edit: min > max refused with copy; note, title and price limits', async () => {
  await editFixtures();
  const r = await send(E.manager, 'PUT', `/designs/${E.a.id}`, { price_min: 900, price_max: 500 });
  assert(r.status === 400 && r.body.message === "The lowest price can't be more than the highest.", `${r.status} ${JSON.stringify(r.body)}`);
  const ok = await send(E.manager, 'PUT', `/designs/${E.a.id}`, { title: '  Red tray ', price_min: 500, price_max: 900, price_note: 'per piece' });
  assert(ok.status === 200, `ok ${JSON.stringify(ok.body)}`);
  const row = await designRow(E.a.id);
  assert(row.title === 'Red tray' && Number(row.price_min) === 500 && Number(row.price_max) === 900 && row.price_note === 'per piece', `row ${JSON.stringify(row)}`);
  const t = await send(E.manager, 'PUT', `/designs/${E.a.id}`, { title: 'x'.repeat(121) });
  assert(t.status === 400 && t.body.message === 'Keep the title under 120 letters.', `title ${JSON.stringify(t.body)}`);
  const p = await send(E.manager, 'PUT', `/designs/${E.a.id}`, { price_min: -1 });
  assert(p.status === 400 && p.body.message === 'Type a price in rupees, like 1500.', `price ${JSON.stringify(p.body)}`);
  const n = await send(E.manager, 'PUT', `/designs/${E.a.id}`, { price_note: 'n'.repeat(301) });
  assert(n.status === 400, `note ${n.status}`);
  const code = row.code;
  const ty = await send(E.manager, 'PUT', `/designs/${E.a.id}`, { type_id: B.type });
  assert(ty.status === 200 && (await designRow(E.a.id)).code === code, 'type change keeps the code');
  await send(E.manager, 'PUT', `/designs/${E.a.id}`, { type_id: E.type });
  const f = await send(U.staff, 'PUT', `/designs/${E.a.id}`, { title: 'no' });
  assert(f.status === 403, `counter ${f.status}`);
});

check('types: duplicate prefix refused; prefix change refused once used', async () => {
  await editFixtures();
  const dup = await send(E.owner, 'POST', '/types', { name: 'Dup', code_prefix: 'tr' });
  assert(dup.status === 400, `dup ${dup.status} ${JSON.stringify(dup.body)}`);
  const badp = await send(E.owner, 'POST', '/types', { name: 'Bad', code_prefix: 'T1' });
  assert(badp.status === 400, `badp ${badp.status}`);
  const pre = `Y${runTag % 1000}`.toUpperCase().replace(/[0-9]/g, 'K').slice(0, 3) + 'Z';
  const mk = await send(E.owner, 'POST', '/types', { name: `New type ${runTag}`, code_prefix: pre.toLowerCase() });
  assert(mk.status === 201 || mk.status === 200, `make ${mk.status} ${JSON.stringify(mk.body)}`);
  E.types.push(mk.data.id);
  assert(mk.data.code_prefix === pre.toUpperCase(), `normalised ${JSON.stringify(mk.data)}`);
  const change = await send(E.owner, 'PUT', `/types/${mk.data.id}`, { code_prefix: 'QQQQ' });
  assert(change.status === 200 && change.data.code_prefix === 'QQQQ', `unused change ${JSON.stringify(change.body)}`);
  const used = await send(E.owner, 'PUT', `/types/${E.type}`, { code_prefix: 'QQQQ' });
  assert(used.status === 400 && used.body.message === 'This prefix is already on designs, so it can\'t change.', `used ${JSON.stringify(used.body)}`);
  const rename = await send(E.owner, 'PUT', `/types/${E.type}`, { name: `Renamed ${runTag}` });
  assert(rename.status === 200, `rename ${rename.status}`);
  const f = await send(E.manager, 'POST', '/types', { name: 'Nope', code_prefix: 'NOPE' });
  assert(f.status === 403, `manager ${f.status}`);
  const l = await send(U.staff, 'GET', '/types');
  assert(l.status === 200 && l.data.some((t) => t.code_prefix === 'TR'), 'types list');
});

check('tags: add, same name any case returns existing, rename, delete clears designs', async () => {
  await editFixtures();
  const name = `Tg${runTag}`;
  const a = await send(E.manager, 'POST', '/tags', { tag_group: 'colour', name });
  assert(a.status === 201 || a.status === 200, `add ${a.status} ${JSON.stringify(a.body)}`);
  E.tags.push(a.data.id);
  const b = await send(E.manager, 'POST', '/tags', { tag_group: 'colour', name: name.toLowerCase() });
  assert(b.status === 200 && b.data.id === a.data.id, `same ${JSON.stringify(b.body)}`);
  const g = await send(E.manager, 'POST', '/tags', { tag_group: 'nope', name: 'x' });
  assert(g.status === 400 && g.body.message === 'Pick a tag group from the list.', `group ${JSON.stringify(g.body)}`);
  const n = await send(E.manager, 'POST', '/tags', { tag_group: 'colour', name: '' });
  assert(n.status === 400 && n.body.message === 'Type a tag name (up to 40 letters).', `name ${JSON.stringify(n.body)}`);
  const rn = await send(E.owner, 'PUT', `/tags/${a.data.id}`, { name: `${name}b` });
  assert(rn.status === 200, `rename ${rn.status} ${JSON.stringify(rn.body)}`);
  await send(E.manager, 'POST', '/designs/bulk', { design_ids: [E.a.id], add_tag_ids: [a.data.id] });
  const mf = await send(E.manager, 'DELETE', `/tags/${a.data.id}`);
  assert(mf.status === 403, `manager delete ${mf.status}`);
  const del = await send(E.owner, 'DELETE', `/tags/${a.data.id}`);
  assert(del.status === 200, `delete ${del.status}`);
  assert(!(await tagsOf(E.a.id)).includes(a.data.id), 'tag link gone');
  const list = await send(U.staff, 'GET', '/tags');
  assert(list.status === 200 && Array.isArray(list.data), 'tags list');
});

check('merge: keeps the lowest id, moves media and tags, sums share_count, fills an empty price, archives the others with merged_into_id', async () => {
  await editFixtures();
  const db = await getDb();
  const mk = async (seed, mode) => {
    const r = track(await upload(U.staff, await jpeg(800, 600, runTag + seed, mode), `m${seed}.jpg`, 'image/jpeg', { type_id: String(E.type) }));
    assert(r.status === 201, `merge fixture ${r.status}`);
    return r.data.design;
  };
  const k = await mk(301, 'asc'); const x = await mk(302, 'vert'); const y = await mk(303, 'flip');
  await db.prepare('UPDATE gallery_designs SET share_count = 2, is_best = 0 WHERE id = ?').run(k.id);
  await db.prepare('UPDATE gallery_designs SET share_count = 3, is_best = 1, price_min = 700, price_max = 800, price_note = ? WHERE id = ?').run('from x', x.id);
  await db.prepare('UPDATE gallery_designs SET share_count = 4, price_min = 1 WHERE id = ?').run(y.id);
  await db.prepare('INSERT INTO gallery_design_tags (design_id, tag_id) VALUES (?, ?) RETURNING design_id').run(k.id, E.tagA);
  await db.prepare('INSERT INTO gallery_design_tags (design_id, tag_id) VALUES (?, ?) RETURNING design_id').run(x.id, E.tagA);
  await db.prepare('INSERT INTO gallery_design_tags (design_id, tag_id) VALUES (?, ?) RETURNING design_id').run(x.id, E.tagB);
  const coverBefore = (await designRow(k.id)).cover_media_id;
  const r = await send(E.manager, 'POST', '/designs/merge', { design_ids: [y.id, x.id, k.id] });
  assert(r.status === 200 && r.data.kept.id === k.id && r.data.kept.code === k.code, `merge ${JSON.stringify(r.body)}`);
  assert(JSON.stringify([...r.data.merged_codes].sort()) === JSON.stringify([x.code, y.code].sort()), 'merged_codes');
  const kept = await designRow(k.id);
  assert(Number(kept.share_count) === 9 && Number(kept.is_best) === 1, `sum ${kept.share_count} best ${kept.is_best}`);
  assert(Number(kept.price_min) === 700 && Number(kept.price_max) === 800 && kept.price_note === 'from x', `price ${JSON.stringify(kept)}`);
  assert(kept.cover_media_id === coverBefore, 'kept cover unchanged');
  const media = await db.prepare('SELECT id, sort_order FROM gallery_media WHERE design_id = ? ORDER BY sort_order, id').all(k.id);
  assert(media.length === 3 && JSON.stringify(media.map((m) => Number(m.sort_order))) === '[0,1,2]', `media ${JSON.stringify(media)}`);
  assert(JSON.stringify(await tagsOf(k.id)) === JSON.stringify([E.tagA, E.tagB].sort((p, q) => p - q)), 'tag union');
  for (const o of [x, y]) {
    const row = await designRow(o.id);
    assert(row.merged_into_id === k.id && row.archived_at, `archived ${o.id}`);
    assert((await tagsOf(o.id)).length === 0, 'other tags moved');
  }
  const bad = await send(E.manager, 'POST', '/designs/merge', { design_ids: [k.id] });
  assert(bad.status === 400 && bad.body.message === 'Pick at least two designs to put together.', `one ${JSON.stringify(bad.body)}`);
  const merged = await send(E.manager, 'POST', '/designs/merge', { design_ids: [x.id, y.id] });
  assert(merged.status === 400, `already merged ${merged.status}`);
  const f = await send(U.staff, 'POST', '/designs/merge', { design_ids: [k.id, E.c.id] });
  assert(f.status === 403, `counter ${f.status}`);
  E.keptA = k; E.mergedX = x;
});

check('merge: merging the kept design later re-points the earlier merged design (one hop)', async () => {
  await editFixtures();
  const k = E.keptA, x = E.mergedX;
  assert(k && x, 'needs the earlier merge');
  const older = await mkLow();
  async function mkLow() {
    const r = track(await upload(U.staff, await jpeg(800, 600, runTag + 401, 'asc'), 'z401.jpg', 'image/jpeg', { type_id: String(E.type) }));
    assert(r.status === 201, `fixture ${r.status}`);
    return r.data.design;
  }
  const r = await send(E.manager, 'POST', '/designs/merge', { design_ids: [k.id, older.id] });
  assert(r.status === 200 && r.data.kept.id === k.id, `merge ${JSON.stringify(r.body)}`);
  const db = await getDb();
  // Force the other direction: a later design absorbs k via a lower id is not possible, so merge k into a lower one.
  const low = await db.prepare('SELECT id FROM gallery_designs WHERE id < ? AND archived_at IS NULL AND type_id = ? ORDER BY id LIMIT 1').get(k.id, E.type);
  if (low) {
    const r2 = await send(E.manager, 'POST', '/designs/merge', { design_ids: [low.id, k.id] });
    assert(r2.status === 200 && r2.data.kept.id === low.id, `second ${JSON.stringify(r2.body)}`);
    assert((await designRow(x.id)).merged_into_id === low.id, 'earlier merged design points at the new kept one');
    assert((await designRow(k.id)).merged_into_id === low.id, 'k points at new kept one');
  } else {
    // E.a is the lowest live design of this type
    const r2 = await send(E.manager, 'POST', '/designs/merge', { design_ids: [E.a.id, k.id] });
    assert(r2.status === 200 && r2.data.kept.id === E.a.id, `second ${JSON.stringify(r2.body)}`);
    assert((await designRow(x.id)).merged_into_id === E.a.id, 'one hop');
    assert((await designRow(k.id)).merged_into_id === E.a.id, 'k one hop');
  }
  const det = await get(U.staff, `/designs/${x.code}`);
  assert(det.status === 200 && det.data.resolved_from === x.code, `merged code resolves ${det.status}`);
  const newKept = low ? low.id : E.a.id;
  assert(det.data.id === newKept, `resolves to new kept ${det.data.id} vs ${newKept}`);
});

check('merge: the price pair moves as one unit (500 max + 700 min never ends min above max)', async () => {
  await editFixtures();
  const db = await getDb();
  const mk = async (seed) => {
    const r = track(await upload(U.staff, await jpeg(800, 600, runTag + seed, 'asc'), `p${seed}.jpg`, 'image/jpeg', { type_id: String(E.type) }));
    assert(r.status === 201, `fixture ${r.status}`);
    return r.data.design;
  };
  const k = await mk(601); const o = await mk(602);
  await db.prepare('UPDATE gallery_designs SET price_max = 500 WHERE id = ?').run(k.id);
  await db.prepare('UPDATE gallery_designs SET price_min = 700 WHERE id = ?').run(o.id);
  const r = await send(E.manager, 'POST', '/designs/merge', { design_ids: [k.id, o.id] });
  assert(r.status === 200 && r.data.kept.id === k.id, `merge ${JSON.stringify(r.body)}`);
  const row = await designRow(k.id);
  assert(row.price_min === null && Number(row.price_max) === 500, `pair ${row.price_min}/${row.price_max}`);
});

check('cover and media: change cover, refuse another design, keep, delete cover, delete last archives and removes files', async () => {
  await editFixtures();
  const db = await getDb();
  // Design with 3 photos: use E.c as kept by merging two more into it is awkward; build by direct media move.
  const mk = async (seed, mode) => {
    const r = track(await upload(U.staff, await jpeg(800, 600, runTag + seed, mode), `c${seed}.jpg`, 'image/jpeg', { type_id: String(E.type) }));
    assert(r.status === 201, `fixture ${r.status}`);
    return r.data.design;
  };
  const d1 = await mk(501, 'asc'); const d2 = await mk(502, 'vert'); const d3 = await mk(503, 'flip');
  await send(E.manager, 'POST', '/designs/merge', { design_ids: [d1.id, d2.id, d3.id] });
  const media = await db.prepare('SELECT * FROM gallery_media WHERE design_id = ? ORDER BY sort_order, id').all(d1.id);
  assert(media.length === 3, `3 media ${media.length}`);
  const other = await db.prepare('SELECT id FROM gallery_media WHERE design_id = ?').get(E.b.id);
  const bad = await send(E.manager, 'PUT', `/designs/${d1.id}/cover`, { media_id: other.id });
  assert(bad.status === 400 && bad.body.message === "That photo isn't part of this design.", `cover other ${JSON.stringify(bad.body)}`);
  const ok = await send(E.manager, 'PUT', `/designs/${d1.id}/cover`, { media_id: media[2].id });
  assert(ok.status === 200 && (await designRow(d1.id)).cover_media_id === media[2].id, 'cover changed');
  await db.prepare('UPDATE gallery_media SET near_duplicate_of = ? WHERE id = ?').run(media[0].id, media[1].id);
  const keep = await send(E.manager, 'POST', `/media/${media[1].id}/keep`);
  assert(keep.status === 200, `keep ${keep.status}`);
  assert((await db.prepare('SELECT near_duplicate_of FROM gallery_media WHERE id = ?').get(media[1].id)).near_duplicate_of === null, 'near cleared');
  const paths = (m) => [m.hq_path, m.display_path, m.thumb_path, m.poster_path, m.video_path, m.share_path].filter(Boolean);
  const del1 = await send(E.owner, 'DELETE', `/media/${media[2].id}`);
  assert(del1.status === 200, `delete cover ${del1.status} ${JSON.stringify(del1.body)}`);
  assert((await designRow(d1.id)).cover_media_id === media[0].id, 'next media by sort_order becomes cover');
  for (const p of paths(media[2])) assert(!fs.existsSync(path.join(UPLOADS, p)), `file left: ${p}`);
  await send(E.owner, 'DELETE', `/media/${media[1].id}`);
  const last = await send(E.owner, 'DELETE', `/media/${media[0].id}`);
  assert(last.status === 200 && last.data.design_deleted === true, `delete last ${last.status}`);
  const row = await designRow(d1.id);
  assert(row.archived_at && row.deleted_at && row.cover_media_id === null, `archived ${JSON.stringify(row)}`);
  for (const m of media) for (const p of paths(m)) assert(!fs.existsSync(path.join(UPLOADS, p)), `file left: ${p}`);
  const f = await send(U.staff, 'DELETE', `/media/${other.id}`);
  assert(f.status === 403, `counter ${f.status}`);
});

check('settings: bad WhatsApp number refused, good one stored normalized; link days limited', async () => {
  await editFixtures();
  const db = await getDb();
  const keys = ['gallery_whatsapp_number', 'gallery_link_default_days'];
  const saved = {};
  for (const k of keys) saved[k] = (await db.prepare('SELECT value FROM settings WHERE key = ?').get(k)).value;
  const put = (settings) => h.api('PUT', '/settings', E.owner, { settings });
  try {
    const bad = await put({ gallery_whatsapp_number: '123' });
    assert(bad.status === 400 && bad.body.message === "Type the shop's WhatsApp number with 10 digits, or with the country code.", `bad ${JSON.stringify(bad.body)}`);
    const ok = await put({ gallery_whatsapp_number: '98765 43210' });
    assert(ok.status === 200, `ok ${ok.status} ${JSON.stringify(ok.body)}`);
    assert((await db.prepare("SELECT value FROM settings WHERE key = 'gallery_whatsapp_number'").get()).value === '919876543210', 'stored normalized');
    const clear = await put({ gallery_whatsapp_number: '' });
    assert(clear.status === 200, `clear ${clear.status}`);
    assert((await db.prepare("SELECT value FROM settings WHERE key = 'gallery_whatsapp_number'").get()).value === '', 'cleared');
    const d = await put({ gallery_link_default_days: '5' });
    assert(d.status === 400, `days ${d.status}`);
    const d0 = await put({ gallery_link_default_days: 0 });
    assert(d0.status === 200, `never ${d0.status}`);
    assert((await db.prepare("SELECT value FROM settings WHERE key = 'gallery_link_default_days'").get()).value === '0', 'days stored');
  } finally {
    for (const k of keys) await db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(saved[k], k);
  }
});

// ---- Task 6: sharing ----
check('share: photo gets a stamped copy, cached on second call (same url); share_count +1 per call; no EXIF', async () => {
  await editFixtures();
  const db = await getDb();
  const before = Number((await db.prepare('SELECT share_count FROM gallery_designs WHERE id = ?').get(E.a.id)).share_count);
  const r1 = await send(U.staff, 'POST', '/share', { design_ids: [E.a.id, E.b.id] });
  assert(r1.status === 200 && r1.body.success === true, `share ${r1.status} ${JSON.stringify(r1.body)}`);
  assert(r1.data.length === 2 && r1.data[0].design_id === E.a.id && r1.data[1].design_id === E.b.id, 'order kept');
  const x = r1.data[0];
  assert(x.code === E.a.code && x.text === E.a.code && x.kind === 'photo' && x.filename === `${E.a.code}.jpg` && x.mime === 'image/jpeg', `entry ${JSON.stringify(x)}`);
  assert(/^\/api\/gallery\/file\/\d+\/share\?/.test(x.url), `url form ${x.url}`);
  const stored0 = await db.prepare('SELECT m.share_path FROM gallery_media m JOIN gallery_designs d ON d.cover_media_id = m.id WHERE d.id = ?').get(E.a.id);
  const file = path.join(UPLOADS, stored0.share_path);
  assert(fs.existsSync(file), 'share file on disk');
  const served = await fetchFile(x.url);
  assert(served.status === 200 && sameFile(served.buf, stored0.share_path), `share link serves the copy (${served.status})`);
  const meta = await sharp(file).metadata();
  assert(!meta.exif, 'stamped copy has EXIF');
  const r2 = await send(U.staff, 'POST', '/share', { design_ids: [E.a.id] });
  const stored = await db.prepare('SELECT m.share_path FROM gallery_media m JOIN gallery_designs d ON d.cover_media_id = m.id WHERE d.id = ?').get(E.a.id);
  assert(linkPath(r2.data[0].url) === linkPath(x.url) && stored.share_path === stored0.share_path, 'second call reuses the copy (cached in share_path)');
  const after = Number((await db.prepare('SELECT share_count FROM gallery_designs WHERE id = ?').get(E.a.id)).share_count);
  assert(after === before + 2, `share_count ${before} -> ${after}`);
});

check('share: concurrent calls leave one copy; merged ids resolve once; archived skipped; bad lists 400', async () => {
  await editFixtures();
  const db = await getDb();
  const dir = path.join(UPLOADS, 'gallery');
  const nBefore = listDir(dir).length;
  const rs = await Promise.all([1, 2, 3].map(() => send(U.staff, 'POST', '/share', { design_ids: [E.c.id] })));
  const urls = new Set(rs.map((r) => linkPath(r.data[0].url)));
  assert(urls.size === 1, `urls ${[...urls]}`);
  assert(listDir(dir).length === nBefore + 1, 'exactly one new file');
  const empty = await send(U.staff, 'POST', '/share', { design_ids: [] });
  assert(empty.status === 400 && empty.body.message === 'Pick 1 to 30 designs to share.', `empty ${JSON.stringify(empty.body)}`);
  const many = await send(U.staff, 'POST', '/share', { design_ids: Array.from({ length: 31 }, (_, i) => i + 1) });
  assert(many.status === 400, `31 ${many.status}`);
  const unk = await send(U.staff, 'POST', '/share', { design_ids: [2147483000, E.c.id] });
  assert(unk.status === 200 && unk.data.length === 1, 'unknown skipped');
  await db.prepare('UPDATE gallery_designs SET archived_at = NOW() WHERE id = ?').run(E.c.id);
  const arch = await send(U.staff, 'POST', '/share', { design_ids: [E.c.id] });
  await db.prepare('UPDATE gallery_designs SET archived_at = NULL WHERE id = ?').run(E.c.id);
  assert(arch.status === 200 && arch.data.length === 0, 'archived skipped');
});

check('share: florist and rider get 403', async () => {
  const f = await makeUser('florist_staff', `98995${String(runTag).padStart(5, '0')}`);
  const r = await send(f, 'POST', '/share', { design_ids: [1] });
  assert(r.status === 403, `florist ${r.status}`);
});

check('share: deleting the cover media removes its share file', async () => {
  await editFixtures();
  const db = await getDb();
  const up = track(await upload(U.staff, await jpeg(800, 600, runTag + 391, 'diag'), 's301.jpg', 'image/jpeg', { type_id: String(E.type) }));
  assert(up.status === 201, `up ${up.status} ${JSON.stringify(up.body)}`);
  const d = up.data.design;
  const r = await send(U.staff, 'POST', '/share', { design_ids: [d.id] });
  assert(r.status === 200 && r.data.length === 1, `share ${r.status}`);
  const rel = (await db.prepare('SELECT share_path FROM gallery_media WHERE design_id = ?').get(d.id)).share_path;
  assert(fs.existsSync(path.join(UPLOADS, rel)), 'share file exists');
  const m = await db.prepare('SELECT id FROM gallery_media WHERE design_id = ?').get(d.id);
  const del = await send(E.manager, 'DELETE', `/media/${m.id}`);
  assert(del.status === 200, `del ${del.status}`);
  assert(!fs.existsSync(path.join(UPLOADS, rel)), 'share file left behind');
});

// ---- Task 7: links and the public API ----
const L = { ids: [], types: [], waBackup: null, others: null, sleptForPublic: false };
async function linkFixtures() {
  await editFixtures();
  if (L.others) return;
  const db = await getDb();
  L.waBackup = (await db.prepare("SELECT value FROM settings WHERE key = 'gallery_whatsapp_number'").get()).value;
  L.others = await makeUser('counter_staff', `98994${String(runTag).padStart(5, '0')}`);
}
const setWa = async (v) => (await getDb()).prepare("UPDATE settings SET value = ? WHERE key = 'gallery_whatsapp_number'").run(v);
async function mkLink(token, body) {
  const r = await send(token, 'POST', '/links', body);
  if (r.status === 201) L.ids.push(r.data.id);
  return r;
}
const pubGet = async (t) => {
  const res = await fetch(`${process.env.API_BASE_URL}/gallery-public/${t}`);
  let b = null;
  try { b = await res.json(); } catch (_e) { /* not json */ }
  return { status: res.status, body: b, data: b && b.data };
};

check('links: make from ids; url ends /g/<32 chars>; list shows it', async () => {
  await linkFixtures();
  await setWa('919876543210');
  const r = await mkLink(U.staff, { title: '  Wedding picks ', expires_days: 7, design_ids: [E.b.id, E.a.id, E.b.id, 2147483000] });
  assert(r.status === 201, `make ${r.status} ${JSON.stringify(r.body)}`);
  assert(/\/g\/[A-Za-z0-9_-]{32}$/.test(r.data.url) && r.data.token.length === 32, `url ${r.data.url}`);
  assert(r.data.expires_at, 'expires set');
  const db = await getDb();
  const rows = await db.prepare('SELECT design_id FROM gallery_link_designs WHERE link_id = ? ORDER BY sort_order').all(r.data.id);
  assert(JSON.stringify(rows.map((x) => x.design_id)) === JSON.stringify([E.b.id, E.a.id]), `order ${JSON.stringify(rows)}`);
  const never = await mkLink(U.staff, { title: 'No end', expires_days: 0, design_ids: [E.a.id] });
  assert(never.status === 201 && never.data.expires_at === null, `never ${JSON.stringify(never.body)}`);
  const l = await send(U.staff, 'GET', '/links');
  const mine = l.data.find((x) => x.id === r.data.id);
  assert(l.status === 200 && mine && mine.title === 'Wedding picks' && mine.design_count === 2 && mine.view_count === 0 && mine.can_switch_off === true && mine.created_by_name, `list ${JSON.stringify(mine)}`);
  assert(l.data[0].id === never.data.id, 'newest first');
  const t = await mkLink(U.staff, { title: '', expires_days: 7, design_ids: [E.a.id] });
  assert(t.status === 400 && t.body.message === 'Give the link a short name.', `title ${JSON.stringify(t.body)}`);
  const long = await mkLink(U.staff, { title: 'x'.repeat(81), expires_days: 7, design_ids: [E.a.id] });
  assert(long.status === 400, `long ${long.status}`);
  const bad = await mkLink(U.staff, { title: 'a', expires_days: 5, design_ids: [E.a.id] });
  assert(bad.status === 400 && bad.body.message === 'Pick when the link ends: 7, 30 or 90 days, or never.', `days ${JSON.stringify(bad.body)}`);
  for (const odd of [' ', [7], '', null, true, 7.5, '7 ', 'x']) {
    const o = await mkLink(U.staff, { title: 'a', expires_days: odd, design_ids: [E.a.id] });
    assert(o.status === 400 && o.body.message === 'Pick when the link ends: 7, 30 or 90 days, or never.', `odd ${JSON.stringify(odd)} ${o.status}`);
  }
  const none = await mkLink(U.staff, { title: 'a', expires_days: 7, design_ids: [2147483000] });
  assert(none.status === 400 && none.body.message === 'Pick at least one design.', `none ${JSON.stringify(none.body)}`);
  const fl = await makeUser('florist_staff', `98993${String(runTag).padStart(5, '0')}`);
  assert((await send(fl, 'POST', '/links', { title: 'a', expires_days: 7, design_ids: [E.a.id] })).status === 403, 'florist make');
  assert((await send(fl, 'GET', '/links')).status === 403, 'florist list');
});

check('links: refused with role copy when no WhatsApp number', async () => {
  await linkFixtures();
  await setWa('');
  const body = { title: 'a', expires_days: 7, design_ids: [E.a.id] };
  const o = await mkLink(E.owner, body);
  assert(o.status === 409 && o.body.message === "Add the shop's WhatsApp number in Settings → Gallery first.", `owner ${JSON.stringify(o.body)}`);
  const s = await mkLink(U.staff, body);
  assert(s.status === 409 && s.body.message === "Ask the owner to add the shop's WhatsApp number.", `staff ${JSON.stringify(s.body)}`);
  await setWa('919876543210');
});

check('links: filter snapshot; more than 200 refused with copy', async () => {
  await linkFixtures();
  await setWa('919876543210');
  const r = await mkLink(U.staff, { title: 'By type', expires_days: 30, filter: { type_id: E.type }, sort: 'newest' });
  assert(r.status === 201, `filter ${r.status} ${JSON.stringify(r.body)}`);
  const db = await getDb();
  const n = await db.prepare('SELECT COUNT(*) AS n FROM gallery_link_designs WHERE link_id = ?').get(r.data.id);
  const live = await db.prepare('SELECT COUNT(*) AS n FROM gallery_designs WHERE type_id = ? AND archived_at IS NULL AND merged_into_id IS NULL').get(E.type);
  assert(Number(n.n) === Number(live.n) && Number(n.n) >= 3, `snapshot ${n.n} vs live ${live.n}`);
  const t = await db.prepare('INSERT INTO gallery_types (name, code_prefix, sort_order) VALUES (?, ?, 97)').run(`Link big ${runTag}`, `L${runTag}`.slice(0, 9));
  L.types.push(t.lastInsertRowid);
  await db.prepare(`INSERT INTO gallery_designs (type_id, code) SELECT ?, ? || '-' || g FROM generate_series(1, 201) g`).run(t.lastInsertRowid, `LB${runTag}`);
  const big = await mkLink(U.staff, { title: 'Big', expires_days: 30, filter: { type_id: t.lastInsertRowid } });
  assert(big.status === 400 && big.body.message === "That's more than 200 designs. Pick fewer, or filter more.", `big ${big.status} ${JSON.stringify(big.body)}`);
  await db.prepare("UPDATE gallery_designs SET archived_at = NOW() WHERE type_id = ? AND code = ?").run(t.lastInsertRowid, `LB${runTag}-1`);
  const ok = await mkLink(U.staff, { title: 'Exactly 200', expires_days: 30, filter: { type_id: t.lastInsertRowid } });
  assert(ok.status === 201, `200 ${ok.status} ${JSON.stringify(ok.body)}`);
  const empty = await mkLink(U.staff, { title: 'Empty', expires_days: 30, filter: { q: `nothing-matches-${runTag}-zz` } });
  assert(empty.status === 400 && empty.body.message === 'Pick at least one design.', `empty ${JSON.stringify(empty.body)}`);
});

check('links: counter staff cannot switch off another person link; owner can', async () => {
  await linkFixtures();
  await setWa('919876543210');
  const r = await mkLink(U.staff, { title: 'Mine', expires_days: 7, design_ids: [E.a.id] });
  const no = await send(L.others, 'POST', `/links/${r.data.id}/off`);
  assert(no.status === 403 && no.body.message === 'Only the person who made this link, or the owner, can switch it off.', `others ${JSON.stringify(no.body)}`);
  const list = await send(L.others, 'GET', '/links');
  assert(list.data.find((x) => x.id === r.data.id).can_switch_off === false, 'can_switch_off false');
  const own = await send(U.staff, 'POST', `/links/${r.data.id}/off`);
  assert(own.status === 200, `own ${own.status}`);
  const r2 = await mkLink(U.staff, { title: 'Mine 2', expires_days: 7, design_ids: [E.a.id] });
  const mgr = await send(E.owner, 'POST', `/links/${r2.data.id}/off`);
  assert(mgr.status === 200, `owner ${mgr.status}`);
  const r3 = await mkLink(U.staff, { title: 'Mine 3', expires_days: 7, design_ids: [E.a.id] });
  const mg = await send(E.manager, 'POST', `/links/${r3.data.id}/off`);
  assert(mg.status === 200, `manager ${mg.status}`);
  const row = await (await getDb()).prepare('SELECT disabled_at FROM gallery_links WHERE id = ?').get(r2.data.id);
  assert(row.disabled_at, 'disabled_at set');
  assert((await send(U.staff, 'POST', '/links/2147483000/off')).status === 404, 'unknown 404');
});

// Public checks come last; the limiter test is the very last of them.
async function publicSetup() {
  await linkFixtures();
  await setWa('919876543210');
  if (!L.sleptForPublic) {
    L.sleptForPublic = true;
    await new Promise((r) => setTimeout(r, 65000));
  }
}
const walk = (v, keys = [], at = '') => {
  if (Array.isArray(v)) v.forEach((x) => walk(x, keys, at));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { keys.push(k); walk(x, keys, `${at}.${k}`); }
  return keys;
};

check('public: answer keys are exactly the allowlist; no price, note, tag or id', async () => {
  await publicSetup();
  const db = await getDb();
  // A design with a price guide, tags, shares and a note: none of it may leak.
  await db.prepare("UPDATE gallery_designs SET price_min = 111, price_max = 222, price_note = 'secretnote', share_count = 7, title = 'sekrit title' WHERE id = ?").run(E.a.id);
  await db.prepare('INSERT INTO gallery_design_tags (design_id, tag_id) VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING design_id').run(E.a.id, E.tagA);
  const r = await mkLink(U.staff, { title: 'Public one', expires_days: 7, design_ids: [E.a.id, E.b.id] });
  const p = await pubGet(r.data.token);
  assert(p.status === 200 && p.body.success === true, `pub ${p.status} ${JSON.stringify(p.body)}`);
  const top = Object.keys(p.data).sort().join(',');
  assert(top === 'designs,shop_name,title,whatsapp', `top ${top}`);
  assert(p.data.whatsapp === '919876543210' && p.data.title === 'Public one' && p.data.shop_name, 'fields');
  assert(p.data.designs.length === 2 && p.data.designs[0].code === E.a.code && p.data.designs[1].code === E.b.code, 'order');
  const dk = Object.keys(p.data.designs[0]).sort().join(',');
  assert(dk === 'code,display_url,kind,media,poster_url,thumb_url,video_url', `design keys ${dk}`);
  const mk = Object.keys(p.data.designs[0].media[0]).sort().join(',');
  assert(mk === 'display_url,kind,poster_url,thumb_url,video_url', `media keys ${mk}`);
  const bad = walk(p.body).filter((k) => /price|note|tag|sold|cost|share_count|created_by|id$/.test(k));
  assert(!bad.length, `leaked keys ${bad}`);
  const text = JSON.stringify(p.body);
  // Picture links carry the link token and media ids; look past them.
  const bare = text.replace(/\/(?:uploads|api\/gallery-public)\/[^"]*/g, '');
  assert(!/secretnote|sekrit|111|222/.test(bare), 'leaked value');
  assert(!bare.includes('hq') && !text.includes('/uploads/'), 'hq or clean path leaked');
  const v = await db.prepare('SELECT view_count FROM gallery_links WHERE id = ?').get(r.data.id);
  assert(Number(v.view_count) === 1, `views ${v.view_count}`);
  await db.prepare('UPDATE gallery_designs SET price_min = NULL, price_max = NULL, price_note = NULL, share_count = 0, title = NULL WHERE id = ?').run(E.a.id);
});

check('public: merged design shows the kept code; archived dropped; all archived is 410 ended', async () => {
  await publicSetup();
  const db = await getDb();
  const mk = async (seed) => {
    const r = track(await upload(U.staff, await jpeg(800, 600, runTag + seed, 'asc'), `p${seed}.jpg`, 'image/jpeg', { type_id: String(E.type) }));
    assert(r.status === 201, `fixture ${r.status}`);
    return r.data.design;
  };
  const x = await mk(701); const y = await mk(702); const z = await mk(703);
  const r = await mkLink(U.staff, { title: 'Merge', expires_days: 7, design_ids: [y.id, x.id, z.id] });
  const m = await send(E.manager, 'POST', '/designs/merge', { design_ids: [x.id, y.id] });
  assert(m.status === 200, `merge ${m.status} ${JSON.stringify(m.body)}`);
  const kept = x.id < y.id ? x : y;
  await db.prepare('UPDATE gallery_designs SET archived_at = NOW() WHERE id = ?').run(z.id);
  const p = await pubGet(r.data.token);
  assert(p.status === 200 && p.data.designs.length === 1 && p.data.designs[0].code === kept.code, `merged ${JSON.stringify(p.body)}`);
  await db.prepare('UPDATE gallery_designs SET archived_at = NOW() WHERE id = ?').run(kept.id);
  const e = await pubGet(r.data.token);
  assert(e.status === 410 && e.body.ended === true && e.body.success === false && e.body.whatsapp === '919876543210' && 'shop_name' in e.body, `ended ${JSON.stringify(e.body)}`);
  assert(Object.keys(e.body).sort().join(',') === 'ended,shop_name,success,whatsapp', 'ended keys');
  const v = await db.prepare('SELECT view_count FROM gallery_links WHERE id = ?').get(r.data.id);
  assert(Number(v.view_count) === 1, `views ${v.view_count}`);
});

check('public: expired, switched off, unknown and malformed tokens are 410 with whatsapp; views unchanged', async () => {
  await publicSetup();
  const db = await getDb();
  const a = await mkLink(U.staff, { title: 'Exp', expires_days: 7, design_ids: [E.a.id] });
  const b = await mkLink(U.staff, { title: 'Off', expires_days: 0, design_ids: [E.a.id] });
  await db.prepare("UPDATE gallery_links SET expires_at = NOW() - INTERVAL '1 minute' WHERE id = ?").run(a.data.id);
  await send(U.staff, 'POST', `/links/${b.data.id}/off`);
  for (const t of [a.data.token, b.data.token, 'A'.repeat(32), 'short', 'x'.repeat(33), '../../etc/passwd']) {
    const r = await pubGet(encodeURIComponent(t));
    assert(r.status === 410 && r.body.ended === true && r.body.whatsapp === '919876543210', `${t}: ${r.status} ${JSON.stringify(r.body)}`);
  }
  const rows = await db.prepare('SELECT view_count FROM gallery_links WHERE id IN (?, ?)').all(a.data.id, b.data.id);
  assert(rows.every((x) => Number(x.view_count) === 0), 'views moved');
});

check('public: 31st call in a minute is 429', async () => {
  await publicSetup();
  let last;
  for (let i = 0; i < 31; i++) last = await pubGet('A'.repeat(32));
  assert(last.status === 429 && last.body.message === 'Too many requests — please try again in a minute.', JSON.stringify(last));
});

// ---- Task 8: order lines, Last sold, Most ordered ----
const O = { saleIds: [], designs: [], type: null };
async function orderFixtures() {
  if (O.type) return;
  const db = await getDb();
  const t = await db.prepare('INSERT INTO gallery_types (name, code_prefix, sort_order) VALUES (?, ?, 97)').run(`Order test ${runTag}`, `O${runTag}`.slice(0, 9));
  O.type = t.lastInsertRowid;
  L.types.push(O.type);
  O.owner = await ownerToken();
  O.manager = await makeUser('manager', `98995${String(runTag).padStart(5, '0')}`);
  for (let i = 1; i <= 4; i++) {
    const r = await db.prepare('INSERT INTO gallery_designs (type_id, code, price_min, price_max) VALUES (?, ?, 100, 200)').run(O.type, `ZO${runTag}-${i}`);
    O.designs.push({ id: r.lastInsertRowid, code: `ZO${runTag}-${i}` });
  }
}
async function orderSale(designId, extra = {}, price = 500, qty = 1) {
  const r = await h.api('POST', '/sales', O.owner, {
    location_id: h.TEST_LOCATION_ID, order_type: 'pickup', skip_assignment: true,
    items: [{ product_name: 'Gallery order line', quantity: qty, unit_price: price, tax_rate: 0, gallery_design_id: designId }], ...extra,
  });
  if (r.status === 201) O.saleIds.push(r.body.data.id);
  return r;
}
const lineDesign = async (saleId) => (await (await getDb()).prepare('SELECT gallery_design_id AS g FROM sale_items WHERE sale_id = ?').get(saleId)).g;

check('orders: a sale line with gallery_design_id stores it; an unknown id stores NULL and the sale still saves (201)', async () => {
  await orderFixtures();
  const a = await orderSale(O.designs[0].id);
  assert(a.status === 201, `sale ${a.status} ${JSON.stringify(a.body)}`);
  assert(Number(await lineDesign(a.body.data.id)) === Number(O.designs[0].id), 'stored id');
  for (const bad of [999999999, 'abc', -4, 0, 1.5, {}, [], true, null]) {
    const r = await orderSale(bad);
    assert(r.status === 201, `bad ${JSON.stringify(bad)}: ${r.status} ${JSON.stringify(r.body)}`);
    assert((await lineDesign(r.body.data.id)) === null, `bad ${JSON.stringify(bad)} stored`);
  }
  const arch = await (await getDb()).prepare('INSERT INTO gallery_designs (type_id, code, archived_at) VALUES (?, ?, NOW())').run(O.type, `ZO${runTag}-arch`);
  const r = await orderSale(arch.lastInsertRowid);
  assert(r.status === 201 && (await lineDesign(r.body.data.id)) === null, 'archived design stored');
});

check('orders: a merged-away id is stored as the kept id', async () => {
  await orderFixtures();
  const db = await getDb();
  const r0 = await db.prepare('INSERT INTO gallery_designs (type_id, code) VALUES (?, ?)').run(O.type, `ZO${runTag}-m`);
  await db.prepare('UPDATE gallery_designs SET merged_into_id = ?, archived_at = NOW() WHERE id = ?').run(O.designs[1].id, r0.lastInsertRowid);
  const r = await orderSale(r0.lastInsertRowid);
  assert(r.status === 201, `sale ${r.status}`);
  assert(Number(await lineDesign(r.body.data.id)) === Number(O.designs[1].id), 'kept id not stored');
});

check('orders: last_sold shows the 5 newest, skips a cancelled sale and an undone quick sale', async () => {
  await orderFixtures();
  const db = await getDb();
  const d = O.designs[2];
  const ids = [];
  for (let i = 0; i < 7; i++) {
    const r = await orderSale(d.id, {}, 100 + i, i === 6 ? 2 : 1);
    assert(r.status === 201, `sale ${i} ${r.status}`);
    ids.push(r.body.data.id);
    await db.prepare("UPDATE sales SET created_at = NOW() - (? * INTERVAL '1 hour') WHERE id = ?").run(10 - i, r.body.data.id);
  }
  // newest-looking sale is cancelled, another is an undone quick sale
  const cx = await orderSale(d.id, {}, 900);
  const un = await orderSale(d.id, {}, 901);
  await db.prepare("UPDATE sales SET status = 'cancelled' WHERE id = ?").run(cx.body.data.id);
  await db.prepare("UPDATE sales SET status = 'cancelled', undone_at = NOW() WHERE id = ?").run(un.body.data.id);
  const r = await get(O.manager, `/designs/${d.id}`);
  assert(r.status === 200, `detail ${r.status}`);
  const ls = r.data.price.last_sold;
  assert(ls.length === 5, `count ${ls.length}`);
  assert(JSON.stringify(ls.map((x) => x.unit_price)) === JSON.stringify([106, 105, 104, 103, 102]), `prices ${ls.map((x) => x.unit_price)}`);
  assert(ls[0].quantity === 2 && typeof ls[0].quantity === 'number' && typeof ls[0].unit_price === 'number' && ls[0].date, `shape ${JSON.stringify(ls[0])}`);
  assert(Object.keys(ls[0]).sort().join(',') === 'date,quantity,unit_price', 'keys');
  // a merged-away design's line counts for the kept design
  const m = await db.prepare('INSERT INTO gallery_designs (type_id, code) VALUES (?, ?)').run(O.type, `ZO${runTag}-lm`);
  const ms = await orderSale(m.lastInsertRowid, {}, 777);
  await db.prepare('UPDATE gallery_designs SET merged_into_id = ?, archived_at = NOW() WHERE id = ?').run(d.id, m.lastInsertRowid);
  const r2 = await get(O.manager, `/designs/${d.id}`);
  assert(r2.data.price.last_sold.some((x) => x.unit_price === 777), 'merged line missing');
  // florists never see it
  const fl = await makeUser('florist_staff', `98994${String(runTag).padStart(5, '0')}`);
  const f = await get(fl, `/designs/${d.id}`);
  assert(f.status === 200 && !('price' in f.data), 'florist saw price');
  assert(ms.status === 201, 'merged sale');
});

check('orders: last_sold shows the typed GST-inclusive price, not the ex-GST stored one', async () => {
  await orderFixtures();
  const d = O.designs[1];
  const r = await orderSale(d.id, {}, 1200, 1);
  assert(r.status === 201, `sale ${r.status}`);
  const r2 = await h.api('POST', '/sales', O.owner, {
    location_id: h.TEST_LOCATION_ID, order_type: 'pickup', skip_assignment: true,
    items: [{ product_name: 'Gallery order line', quantity: 2, unit_price: 1200, tax_rate: 5, gallery_design_id: d.id }],
  });
  assert(r2.status === 201, `sale2 ${r2.status}`);
  O.saleIds.push(r2.body.data.id);
  const g = await get(O.manager, `/designs/${d.id}`);
  const top = g.data.price.last_sold[0];
  assert(top.unit_price === 1200 && top.quantity === 2, `got ${JSON.stringify(top)}`);
  const stored = await (await getDb()).prepare('SELECT unit_price FROM sale_items WHERE sale_id = ?').get(r2.body.data.id);
  assert(Number(stored.unit_price) !== 1200, 'fixture did not strip GST');
});

check('orders: sort=ordered puts the design with 2 counted lines above one with 1', async () => {
  await orderFixtures();
  const db = await getDb();
  const a = O.designs[3], b = O.designs[0];
  // b already has 1 counted line from the first check; give a 2 counted and 1 cancelled
  const s1 = await orderSale(a.id); const s2 = await orderSale(a.id); const s3 = await orderSale(a.id);
  await db.prepare("UPDATE sales SET status = 'cancelled' WHERE id = ?").run(s3.body.data.id);
  const cnt = async (id) => Number((await db.prepare('SELECT COUNT(*) AS n FROM sale_items si JOIN sales s ON s.id = si.sale_id WHERE si.gallery_design_id = ? AND s.status <> ? AND s.undone_at IS NULL').get(id, 'cancelled')).n);
  assert((await cnt(a.id)) === 2 && (await cnt(b.id)) === 1, `fixture counts ${await cnt(a.id)} ${await cnt(b.id)}`);
  assert(s1.status === 201 && s2.status === 201, 'sales');
  const r = await get(O.manager, `/designs?type_id=${O.type}&sort=ordered&limit=100`);
  const order = r.body.data.map((x) => x.id);
  const top = r.body.data.slice(0, 3).map((x) => x.id);
  assert(order.indexOf(a.id) < order.indexOf(b.id), `order ${order}`);
  assert(top[0] === O.designs[2].id || top[0] === a.id, `top ${top}`);
});

// ---- Task 9: uploads backup ----
const BK = { tmp: null, realOk: undefined };
const bkScript = path.join(__dirname, '..', 'scripts', 'backup-uploads.sh');
function bkSetup() {
  if (BK.tmp) return;
  BK.tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'petal-bk-'));
  fs.mkdirSync(path.join(BK.tmp, 'uploads', 'gallery'), { recursive: true });
  fs.writeFileSync(path.join(BK.tmp, 'uploads', 'gallery', 'a.txt'), 'photo');
  fs.mkdirSync(path.join(BK.tmp, 'bin-ok'));
  fs.mkdirSync(path.join(BK.tmp, 'bin-fail'));
  // stub: rclone sync SRC DEST ... -> cp -R SRC/. DEST
  fs.writeFileSync(path.join(BK.tmp, 'bin-ok', 'rclone'), '#!/bin/bash\nmkdir -p "$3" && cp -R "$2/." "$3"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(BK.tmp, 'bin-fail', 'rclone'), '#!/bin/bash\nexit 1\n', { mode: 0o755 });
}
function bkRun(bin, remote) {
  const env = { ...process.env, UPLOADS_DIR: path.join(BK.tmp, 'uploads'), PATH: `${path.join(BK.tmp, bin)}:${process.env.PATH}` };
  delete env.RCLONE_REMOTE;
  if (remote) env.RCLONE_REMOTE = remote;
  return require('child_process').spawnSync('bash', [bkScript], { env, encoding: 'utf8' });
}

check('backup: script refuses without RCLONE_REMOTE', async () => {
  bkSetup();
  const r = bkRun('bin-ok', null);
  assert(r.status === 1, `exit ${r.status}`);
  assert(!fs.existsSync(path.join(BK.tmp, 'uploads', '.backup-ok')), 'stamp written');
});

check('backup: with RCLONE_REMOTE and a stub rclone on PATH, it writes .backup-ok', async () => {
  bkSetup();
  const dest = path.join(BK.tmp, 'dest');
  const r = bkRun('bin-ok', dest);
  assert(r.status === 0, `exit ${r.status} ${r.stderr}`);
  assert(fs.existsSync(path.join(dest, 'gallery', 'a.txt')), 'files not copied');
  const stamp = fs.readFileSync(path.join(BK.tmp, 'uploads', '.backup-ok'), 'utf8').trim();
  assert(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(stamp), `stamp ${stamp}`);
});

check('backup: when rclone fails, .backup-ok is not written or updated', async () => {
  bkSetup();
  const f = path.join(BK.tmp, 'uploads', '.backup-ok');
  fs.writeFileSync(f, '2020-01-01T00:00:00Z\n');
  const r = bkRun('bin-fail', path.join(BK.tmp, 'dest2'));
  assert(r.status !== 0, 'exit 0 on failure');
  assert(fs.readFileSync(f, 'utf8').trim() === '2020-01-01T00:00:00Z', 'stamp changed');
  fs.rmSync(f);
  const r2 = bkRun('bin-fail', path.join(BK.tmp, 'dest2'));
  assert(r2.status !== 0 && !fs.existsSync(f), 'stamp created on failure');
});

check('backup: an empty uploads folder is refused, rclone is never called, no stamp', async () => {
  bkSetup();
  const empty = path.join(BK.tmp, 'empty');
  fs.mkdirSync(empty, { recursive: true });
  const marker = path.join(BK.tmp, 'called');
  fs.mkdirSync(path.join(BK.tmp, 'bin-mark'), { recursive: true });
  fs.writeFileSync(path.join(BK.tmp, 'bin-mark', 'rclone'), `#!/bin/bash\ntouch "${marker}"\nmkdir -p "$3" && cp -R "$2/." "$3"\n`, { mode: 0o755 });
  const env = { ...process.env, UPLOADS_DIR: empty, RCLONE_REMOTE: path.join(BK.tmp, 'dest3'), PATH: `${path.join(BK.tmp, 'bin-mark')}:${process.env.PATH}` };
  const r = require('child_process').spawnSync('bash', [bkScript], { env, encoding: 'utf8' });
  assert(r.status === 1, `exit ${r.status}`);
  assert(!fs.existsSync(marker), 'rclone was called');
  assert(!fs.existsSync(path.join(empty, '.backup-ok')), 'stamp written');
});

check('backup: status returns the stamp to the owner, 403 for manager, and /uploads/.backup-ok is not served', async () => {
  const real = path.join(__dirname, '..', 'uploads', '.backup-ok');
  BK.realOk = fs.existsSync(real) ? fs.readFileSync(real) : null;
  const owner = await ownerToken();
  const manager = await makeUser('manager', `98996${String(runTag).padStart(5, '0')}`);
  fs.rmSync(real, { force: true });
  const none = await get(owner, '/backup-status');
  assert(none.status === 200 && none.body.data.last_ok === null, `none ${JSON.stringify(none.body)}`);
  fs.writeFileSync(real, '2026-12-08T02:30:01Z\n');
  const ok = await get(owner, '/backup-status');
  assert(ok.status === 200 && ok.body.success === true && ok.body.data.last_ok === '2026-12-08T02:30:01Z', `ok ${JSON.stringify(ok.body)}`);
  fs.writeFileSync(real, 'not a date');
  const junk = await get(owner, '/backup-status');
  assert(junk.body.data.last_ok === null, `junk ${JSON.stringify(junk.body)}`);
  fs.writeFileSync(real, '2026-12-08T02:30:01Z\n');
  const m = await get(manager, '/backup-status');
  assert(m.status === 403, `manager ${m.status}`);
  const base = (process.env.API_BASE_URL || 'http://localhost:3001/api').replace(/\/api$/, '');
  const pub = await fetch(`${base}/uploads/.backup-ok`);
  assert(pub.status === 404, `static served it: ${pub.status}`);
});

check('link-defaults: counter staff get one of 7/30/90/0, florist gets 403', async () => {
  const f = await makeUser('florist_staff', `98993${String(runTag).padStart(5, '0')}`);
  const bad = await get(f, '/link-defaults');
  assert(bad.status === 403, `florist ${bad.status}`);
  const t = await makeUser('counter_staff', `98992${String(runTag).padStart(5, '0')}`);
  const r = await get(t, '/link-defaults');
  assert(r.status === 200 && r.body.success === true, `status ${r.status} ${JSON.stringify(r.body)}`);
  assert([7, 30, 90, 0].includes(r.data.default_days), `days ${JSON.stringify(r.data)}`);
});

// ---- Final review fixes ----
const F = { ready: false };
async function finalFixtures() {
  if (F.ready) return;
  F.ready = true;
  await editFixtures();
  F.florist = await makeUser('florist_staff', `98991${String(runTag).padStart(5, '0')}`);
  F.buf = await jpeg(700, 500, runTag + 901, 'flip', 70);
  const r = track(await upload(U.staff, F.buf, 'arch.jpg', 'image/jpeg', { type_id: String(E.type) }));
  assert(r.status === 201, `fixture ${r.status} ${JSON.stringify(r.body)}`);
  F.design = r.data.design;
}

check('archive: re-uploading an archived photo answers archived_duplicate with the code; nothing added', async () => {
  await finalFixtures();
  const db = await getDb();
  const a = await send(E.manager, 'POST', '/designs/bulk', { design_ids: [F.design.id], archive: true });
  assert(a.status === 200 && a.data.updated === 1, `archive ${JSON.stringify(a.body)}`);
  const before = Number((await db.prepare('SELECT COUNT(*) AS n FROM gallery_media').get()).n);
  const r = await upload(U.staff, F.buf, 'again.jpg', 'image/jpeg');
  assert(r.status === 200 && r.data.status === 'archived_duplicate', `got ${r.status} ${JSON.stringify(r.body)}`);
  assert(r.data.design.id === F.design.id && r.data.design.code === F.design.code, `design ${JSON.stringify(r.data)}`);
  const after = Number((await db.prepare('SELECT COUNT(*) AS n FROM gallery_media').get()).n);
  assert(after === before, 'a media row was added');
});

check('archive: archived=1 lists archived designs to editors only (florist and counter staff 403)', async () => {
  await finalFixtures();
  const f = await get(F.florist, '/designs?archived=1');
  assert(f.status === 403 && f.body.message === 'Only the owner or a manager can see archived designs.', `florist ${f.status} ${JSON.stringify(f.body)}`);
  const c = await get(U.staff, '/designs?archived=1');
  assert(c.status === 403, `counter ${c.status}`);
  const m = await get(E.manager, `/designs?archived=1&type_id=${E.type}&limit=100`);
  assert(m.status === 200, `manager ${m.status}`);
  const ids = m.data.map((d) => d.id);
  assert(ids.includes(F.design.id), 'archived design not listed');
  assert(!ids.includes(E.b.id), 'a live design listed as archived');
  const merged = await get(E.manager, `/designs?archived=1&q=${B.ids.d.code}`);
  assert(!merged.data.some((d) => d.id === B.ids.d.id), 'a merged-away design listed as archived');
  const live = await get(E.manager, `/designs?type_id=${E.type}&limit=100`);
  assert(!live.data.some((d) => d.id === F.design.id), 'archived design in the normal list');
});

check('archive: an editor can open an archived design (archived true); counter staff get 404', async () => {
  await finalFixtures();
  const m = await get(E.manager, `/designs/${F.design.id}`);
  assert(m.status === 200 && m.data.archived === true, `manager ${m.status} ${JSON.stringify(m.data && m.data.archived)}`);
  const c = await get(U.staff, `/designs/${F.design.id}`);
  assert(c.status === 404, `counter ${c.status}`);
});

check('unarchive: counter staff and florist 403; manager brings it back and it lists again; re-upload is a plain duplicate', async () => {
  await finalFixtures();
  const c = await send(U.staff, 'POST', `/designs/${F.design.id}/unarchive`);
  assert(c.status === 403, `counter ${c.status}`);
  const f = await send(F.florist, 'POST', `/designs/${F.design.id}/unarchive`);
  assert(f.status === 403, `florist ${f.status}`);
  const m = await send(E.manager, 'POST', `/designs/${F.design.id}/unarchive`);
  assert(m.status === 200 && m.data.archived === false && m.data.id === F.design.id, `manager ${m.status} ${JSON.stringify(m.body)}`);
  const row = await designRow(F.design.id);
  assert(row.archived_at === null && row.cover_media_id, `row ${JSON.stringify(row)}`);
  const l = await get(U.staff, `/designs?q=${encodeURIComponent(F.design.code)}`);
  assert(l.data.some((d) => d.id === F.design.id), 'not listed after unarchive');
  const d = await get(U.staff, `/designs/${F.design.id}`);
  assert(d.status === 200 && d.data.archived === false, `detail ${d.status}`);
  const r = await upload(U.staff, F.buf, 'again2.jpg', 'image/jpeg');
  assert(r.status === 200 && r.data.status === 'duplicate', `reupload ${JSON.stringify(r.body)}`);
});

check('unarchive: a merged-away design 404s; a design with no photos is refused with copy', async () => {
  await finalFixtures();
  const db = await getDb();
  const merged = await send(E.manager, 'POST', `/designs/${B.ids.d.id}/unarchive`);
  assert(merged.status === 404, `merged ${merged.status}`);
  const empty = await db.prepare('INSERT INTO gallery_designs (type_id, code, archived_at) VALUES (?, ?, NOW())').run(E.type, `ZU-${runTag}`);
  U.designIds.add(empty.lastInsertRowid);
  const e = await send(E.manager, 'POST', `/designs/${empty.lastInsertRowid}/unarchive`);
  assert(e.status === 400 && e.body.message === 'This design has no photos left, so it cannot come back.', `empty ${e.status} ${JSON.stringify(e.body)}`);
  assert((await designRow(empty.lastInsertRowid)).archived_at, 'empty design came back');
});

check('edit: PUT still refuses an archived design (404) and sets is_best, type and title in one call', async () => {
  await finalFixtures();
  const db = await getDb();
  const ok = await send(E.manager, 'PUT', `/designs/${E.c.id}`, { is_best: true, title: 'Both', type_id: E.type });
  assert(ok.status === 200 && ok.data.is_best === true && ok.data.title === 'Both', `ok ${JSON.stringify(ok.body)}`);
  await db.prepare('UPDATE gallery_designs SET archived_at = NOW() WHERE id = ?').run(E.c.id);
  const r = await send(E.manager, 'PUT', `/designs/${E.c.id}`, { title: 'x' });
  await db.prepare('UPDATE gallery_designs SET archived_at = NULL WHERE id = ?').run(E.c.id);
  assert(r.status === 404, `archived ${r.status}`);
});

check('types: a prefix that old designs still use is refused on create and rename', async () => {
  await finalFixtures();
  const db = await getDb();
  const P = `X${String(runTag % 1000).padStart(3, '0').replace(/\d/g, (d) => 'ABCDEFGHIJ'[d])}`;
  const clash = await db.prepare('SELECT id FROM gallery_types WHERE code_prefix = ?').get(P);
  assert(!clash, `fixture prefix ${P} already a type`);
  const d = await db.prepare('INSERT INTO gallery_designs (type_id, code, archived_at) VALUES (?, ?, NOW())').run(E.type, `${P}-1`);
  U.designIds.add(d.lastInsertRowid);
  const mk = await send(E.owner, 'POST', '/types', { name: `Clash ${runTag}`, code_prefix: P });
  assert(mk.status === 400 && mk.body.message === `Designs already use the code ${P}. Pick another.`, `create ${mk.status} ${JSON.stringify(mk.body)}`);
  const P2 = `W${P.slice(1)}`;
  assert(!(await db.prepare('SELECT id FROM gallery_types WHERE code_prefix = ?').get(P2)), `fixture prefix ${P2} already a type`);
  const fresh = await send(E.owner, 'POST', '/types', { name: `Fresh ${runTag}`, code_prefix: P2 });
  assert(fresh.status === 201, `fresh ${fresh.status} ${JSON.stringify(fresh.body)}`);
  E.types.push(fresh.data.id);
  const rn = await send(E.owner, 'PUT', `/types/${fresh.data.id}`, { code_prefix: P });
  assert(rn.status === 400 && rn.body.message === `Designs already use the code ${P}. Pick another.`, `rename ${rn.status} ${JSON.stringify(rn.body)}`);
});

check('orders: sort=ordered counts a merged-away design\'s lines for the kept design, skips cancelled, exact order', async () => {
  await orderFixtures();
  const db = await getDb();
  const t = await db.prepare('INSERT INTO gallery_types (name, code_prefix, sort_order) VALUES (?, ?, 96)').run(`Ordered test ${runTag}`, `OM${runTag}`.slice(0, 9));
  L.types.push(t.lastInsertRowid);
  const mk = async (suffix, created) => {
    const r = await db.prepare("INSERT INTO gallery_designs (type_id, code, created_at) VALUES (?, ?, NOW() - (? * INTERVAL '1 day'))").run(t.lastInsertRowid, `ZM${runTag}-${suffix}`, created);
    return r.lastInsertRowid;
  };
  // created_at: kept is the oldest, so on a count tie it would sort last.
  const kept = await mk('k', 3);
  const one = await mk('a', 2);
  const none = await mk('n', 1);
  const away = await mk('m', 4);
  for (const id of [away, away]) assert((await orderSale(id)).status === 201, 'sale on away');
  const cx = await orderSale(away);
  await db.prepare("UPDATE sales SET status = 'cancelled' WHERE id = ?").run(cx.body.data.id);
  assert((await orderSale(one)).status === 201, 'sale on one');
  await db.prepare('UPDATE gallery_designs SET merged_into_id = ?, archived_at = NOW() WHERE id = ?').run(kept, away);
  const r = await get(O.manager, `/designs?type_id=${t.lastInsertRowid}&sort=ordered&limit=100`);
  const order = r.body.data.map((x) => x.id);
  assert(JSON.stringify(order) === JSON.stringify([kept, one, none]), `order ${order} want ${[kept, one, none]}`);
  // ties keep the date order (newest first): with no sales at all the list is the newest order
  const n = await get(O.manager, `/designs?type_id=${t.lastInsertRowid}&sort=newest&limit=100`);
  assert(JSON.stringify(n.body.data.map((x) => x.id)) === JSON.stringify([none, one, kept]), 'newest order');
});

// ---- Task 16: delete for good (owner only) ----
const DF = { ready: false, allowFile: path.join(UPLOADS, '.backup-allow-deletes'), allowBackup: undefined, files: [], seq: 0 };
const allowCount = () => { try { const t = fs.readFileSync(DF.allowFile, 'utf8').trim(); return /^\d+$/.test(t) ? Number(t) : 0; } catch (_e) { return 0; } };
async function dfFixtures() {
  if (DF.ready) return;
  DF.ready = true;
  await editFixtures();
  await orderFixtures();
  DF.allowBackup = fs.existsSync(DF.allowFile) ? fs.readFileSync(DF.allowFile, 'utf8') : null;
}
// A design with n photos, each three small real files on disk and no near-duplicate flag.
async function dfDesign(n, { archived = false } = {}) {
  const db = await getDb();
  DF.seq += 1;
  const code = `ZF${runTag}-${DF.seq}`;
  const d = await db.prepare('INSERT INTO gallery_designs (type_id, code, archived_at) VALUES (?, ?, ?)').run(E.type, code, archived ? new Date().toISOString() : null);
  const id = d.lastInsertRowid;
  U.designIds.add(id);
  const media = [];
  const paths = [];
  for (let i = 0; i < n; i++) {
    const rel = ['hq', 'display', 'thumb'].map((k) => `gallery/zf${runTag}-${DF.seq}-${i}-${k}.jpg`);
    for (const r of rel) { fs.writeFileSync(path.join(UPLOADS, r), 'x'.repeat(1000)); paths.push(r); DF.files.push(r); }
    const m = await db.prepare(
      "INSERT INTO gallery_media (design_id, kind, sort_order, hq_path, display_path, thumb_path, sha256, bytes, uploaded_by) VALUES (?, 'photo', ?, ?, ?, ?, ?, 1000, NULL)"
    ).run(id, i, rel[0], rel[1], rel[2], `zf${runTag}${DF.seq}${i}`.padEnd(64, '0'));
    media.push(m.lastInsertRowid);
  }
  if (media.length) await db.prepare('UPDATE gallery_designs SET cover_media_id = ? WHERE id = ?').run(media[0], id);
  return { id, code, media, paths };
}
const allGone = (paths) => paths.every((r) => !fs.existsSync(path.join(UPLOADS, r)));
const allThere = (paths) => paths.every((r) => fs.existsSync(path.join(UPLOADS, r)));

check('delete for good: a live design is refused with 400 and nothing changes', async () => {
  await dfFixtures();
  const live = await dfDesign(1);
  const r = await send(E.owner, 'POST', '/designs/delete-forever', { design_ids: [live.id] });
  assert(r.status === 400 && r.body.message === 'Only archived designs can be deleted for good. Archive them first.', `got ${r.status} ${JSON.stringify(r.body)}`);
  assert(allThere(live.paths), 'files removed');
  assert((await mediaOf(live.id)).length === 1, 'media row removed');
  assert(!(await designRow(live.id)).deleted_at, 'deleted_at set');
  const bad = await send(E.owner, 'POST', '/designs/delete-forever', { design_ids: [] });
  assert(bad.status === 400 && bad.body.message === 'Pick between 1 and 500 designs.', `empty ${JSON.stringify(bad.body)}`);
  const mixed = await dfDesign(1, { archived: true });
  const m = await send(E.owner, 'POST', '/designs/delete-forever', { design_ids: [mixed.id, live.id] });
  assert(m.status === 400 && allThere(mixed.paths) && !(await designRow(mixed.id)).deleted_at, 'a mixed list must change nothing');
});

check('delete for good: a manager gets 403 on delete-forever and on deleting an unflagged photo', async () => {
  await dfFixtures();
  const arch = await dfDesign(1, { archived: true });
  const r = await send(E.manager, 'POST', '/designs/delete-forever', { design_ids: [arch.id] });
  assert(r.status === 403, `forever ${r.status}`);
  assert(allThere(arch.paths) && !(await designRow(arch.id)).deleted_at, 'something changed');
  const live = await dfDesign(2);
  const d = await send(E.manager, 'DELETE', `/media/${live.media[0]}`);
  assert(d.status === 403 && d.body.message === 'Only the owner can delete photos for good.', `delete ${d.status} ${JSON.stringify(d.body)}`);
  assert((await mediaOf(live.id)).length === 2 && allThere(live.paths), 'photo was removed');
  // a flagged near-copy is still removable by a manager (spec 15)
  await (await getDb()).prepare('UPDATE gallery_media SET near_duplicate_of = ? WHERE id = ?').run(live.media[0], live.media[1]);
  const ok = await send(E.manager, 'DELETE', `/media/${live.media[1]}`);
  assert(ok.status === 200 && ok.data.deleted === true && ok.data.design_deleted === false, `flagged ${ok.status} ${JSON.stringify(ok.body)}`);
});

check('delete for good: owner removes an archived design, files, tags, link entry; sale_items and past orders keep the code', async () => {
  await dfFixtures();
  const db = await getDb();
  const kept = await dfDesign(2);
  const away = await db.prepare('INSERT INTO gallery_designs (type_id, code, merged_into_id, archived_at) VALUES (?, ?, ?, NOW())').run(E.type, `ZF${runTag}-m`, kept.id);
  U.designIds.add(away.lastInsertRowid);
  await db.prepare('INSERT INTO gallery_design_tags (design_id, tag_id) VALUES (?, ?) RETURNING design_id').all(kept.id, E.tagA);
  const sale = await orderSale(kept.id);
  assert(sale.status === 201, `sale ${sale.status}`);
  await db.prepare('UPDATE gallery_designs SET archived_at = NOW() WHERE id = ?').run(kept.id);
  const line = await db.prepare('SELECT id, gallery_design_id, unit_price FROM sale_items WHERE sale_id = ?').get(sale.body.data.id);
  const link = await mkLink(E.owner, { title: 'df', expires_days: 7, design_ids: [kept.id, E.a.id] });
  assert(link.status === 201, `link ${link.status}`);
  const before = allowCount();
  const r = await send(E.owner, 'POST', '/designs/delete-forever', { design_ids: [kept.id] });
  assert(r.status === 200 && r.data.deleted === 1 && r.data.files_removed === 6 && r.data.bytes_freed === 6000, `got ${r.status} ${JSON.stringify(r.body)}`);
  assert(allGone(kept.paths), 'files left on disk');
  assert((await mediaOf(kept.id)).length === 0, 'media rows left');
  const row = await designRow(kept.id);
  assert(row.deleted_at && row.cover_media_id === null, 'tombstone not set');
  assert(Number((await db.prepare('SELECT COUNT(*) AS n FROM gallery_design_tags WHERE design_id = ?').get(kept.id)).n) === 0, 'tags left');
  assert(Number((await db.prepare('SELECT COUNT(*) AS n FROM gallery_link_designs WHERE design_id = ?').get(kept.id)).n) === 0, 'link entry left');
  const g = await get(E.owner, `/designs/${kept.id}`);
  assert(g.status === 404, `owner get by id ${g.status}`);
  const gc = await get(E.owner, `/designs/${encodeURIComponent(kept.code)}`);
  assert(gc.status === 404, `owner get by code ${gc.status}`);
  const gm2 = await get(E.owner, `/designs/${encodeURIComponent(`ZF${runTag}-m`)}`);
  assert(gm2.status === 404, `merged-away code ${gm2.status}`);
  const arch = await get(E.owner, `/designs?archived=1&q=${encodeURIComponent(kept.code)}&limit=120`);
  assert(arch.status === 200 && !arch.data.some((x) => x.id === kept.id), 'still in archived list');
  const after = await db.prepare('SELECT id, gallery_design_id, unit_price FROM sale_items WHERE id = ?').get(line.id);
  assert(after && after.gallery_design_id === kept.id && Number(after.unit_price) === Number(line.unit_price), `sale line changed ${JSON.stringify(after)}`);
  const pub = await pubGet(link.data.token);
  if (pub.status === 200) assert(!JSON.stringify(pub.body).includes(kept.code), 'public link still lists it');
  assert(allowCount() === before + 6, `allow-deletes ${before} -> ${allowCount()}`);
});

check('delete for good: owner deleting the only photo deletes the design (404 after); unarchive of a deleted design is 404', async () => {
  await dfFixtures();
  const one = await dfDesign(1);
  const r = await send(E.owner, 'DELETE', `/media/${one.media[0]}`);
  assert(r.status === 200 && r.data.deleted === true && r.data.design_archived === true && r.data.design_deleted === true && r.data.bytes_freed === 3000, `got ${r.status} ${JSON.stringify(r.body)}`);
  assert(allGone(one.paths), 'files left');
  assert((await get(E.owner, `/designs/${one.id}`)).status === 404, 'design still readable');
  const un = await send(E.owner, 'POST', `/designs/${one.id}/unarchive`);
  assert(un.status === 404 && un.body.message === "We couldn't find that design.", `unarchive ${un.status} ${JSON.stringify(un.body)}`);
  const two = await dfDesign(2);
  const p = await send(E.owner, 'DELETE', `/media/${two.media[0]}`);
  assert(p.status === 200 && p.data.design_deleted === false && p.data.design_archived === false, `not last ${JSON.stringify(p.body)}`);
  assert((await get(E.owner, `/designs/${two.id}`)).status === 200, 'design should remain');
});

check('delete for good: a manager removing a flagged only photo deletes the design (404 after)', async () => {
  await dfFixtures();
  const db = await getDb();
  const keep = await dfDesign(1);
  const one = await dfDesign(1);
  await db.prepare('UPDATE gallery_media SET near_duplicate_of = ? WHERE id = ?').run(keep.media[0], one.media[0]);
  const r = await send(E.manager, 'DELETE', `/media/${one.media[0]}`);
  assert(r.status === 200 && r.data.design_deleted === true, `got ${r.status} ${JSON.stringify(r.body)}`);
  assert(allGone(one.paths), 'files left');
  assert((await get(E.owner, `/designs/${one.id}`)).status === 404, 'design still readable');
});

check('delete for good: backup-status carries a numeric gallery_bytes', async () => {
  await dfFixtures();
  const r = await send(E.owner, 'GET', '/backup-status');
  assert(r.status === 200 && typeof r.data.gallery_bytes === 'number' && r.data.gallery_bytes > 0, `got ${JSON.stringify(r.body)}`);
});

check('delete for good: noteDeletedFiles treats a missing or junk file as 0', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'petal-allow-'));
  const old = process.env.UPLOADS_DIR;
  process.env.UPLOADS_DIR = dir;
  try {
    gm.noteDeletedFiles(3);
    assert(fs.readFileSync(path.join(dir, '.backup-allow-deletes'), 'utf8') === '3', 'missing file');
    fs.writeFileSync(path.join(dir, '.backup-allow-deletes'), 'junk');
    gm.noteDeletedFiles(2);
    assert(fs.readFileSync(path.join(dir, '.backup-allow-deletes'), 'utf8') === '2', 'junk file');
    gm.noteDeletedFiles(4);
    assert(fs.readFileSync(path.join(dir, '.backup-allow-deletes'), 'utf8') === '6', 'adds up');
  } finally {
    if (old === undefined) delete process.env.UPLOADS_DIR; else process.env.UPLOADS_DIR = old;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check('delete for good: backup script allows 1000 + N deletes and takes N off after a good run', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'petal-bk16-'));
  try {
    fs.mkdirSync(path.join(tmp, 'uploads', 'gallery'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'uploads', 'gallery', 'a.txt'), 'photo');
    fs.mkdirSync(path.join(tmp, 'bin'));
    const argsFile = path.join(tmp, 'args.txt');
    // stub rclone: records its arguments, and adds 2 to the count mid-sync (a delete during the sync)
    fs.writeFileSync(path.join(tmp, 'bin', 'rclone'), `#!/bin/bash\necho "$@" > "${argsFile}"\ncur=$(cat "${path.join(tmp, 'uploads', '.backup-allow-deletes')}" 2>/dev/null || echo 0)\necho $((cur + 2)) > "${path.join(tmp, 'uploads', '.backup-allow-deletes')}"\n`, { mode: 0o755 });
    const run = () => require('child_process').spawnSync('bash', [bkScript], { encoding: 'utf8', env: { ...process.env, UPLOADS_DIR: path.join(tmp, 'uploads'), RCLONE_REMOTE: path.join(tmp, 'dest'), PATH: `${path.join(tmp, 'bin')}:${process.env.PATH}` } });
    const af = path.join(tmp, 'uploads', '.backup-allow-deletes');
    fs.writeFileSync(af, '40\n');
    let r = run();
    assert(r.status === 0, `exit ${r.status} ${r.stderr}`);
    const a = fs.readFileSync(argsFile, 'utf8');
    assert(a.includes('--max-delete 1040') && a.includes('--exclude .backup-allow-deletes'), `args ${a}`);
    assert(fs.readFileSync(af, 'utf8').trim() === '2', `after ${fs.readFileSync(af, 'utf8')}`);
    fs.rmSync(af);
    r = run();
    assert(r.status === 0 && fs.readFileSync(argsFile, 'utf8').includes('--max-delete 1000'), 'missing file counts as 0');
    fs.writeFileSync(af, 'abc');
    r = run();
    assert(r.status === 0 && fs.readFileSync(argsFile, 'utf8').includes('--max-delete 1000'), 'junk counts as 0');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

// ---- Watermark core ----
const WM = { backup: null, files: [] };
async function wmBackup() {
  if (WM.backup) return;
  const db = await getDb();
  WM.backup = {};
  for (const k of ['gallery_watermark_logo', 'gallery_watermark_on']) WM.backup[k] = (await db.prepare('SELECT value FROM settings WHERE key = ?').get(k)).value;
}
async function postLogo(token, buffer, filename, mime) {
  const fd = new FormData();
  fd.append('logo', new Blob([buffer], { type: mime }), filename);
  const res = await fetch(`${process.env.API_BASE_URL}/gallery/watermark-logo`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: fd });
  let body = null;
  try { body = await res.json(); } catch (_e) { /* not json */ }
  return { status: res.status, body };
}
const WM_MSG = 'Upload a PNG or JPG logo, 5 MB or smaller.';
// The owner's preview link ends with the file name under gallery/wm/.
const previewRel = (u) => `gallery/wm/${String(u).split('/').pop()}`;

check('watermark: owner uploads, previews and removes a logo', async () => {
  await wmBackup();
  const owner = await ownerToken();
  const db = await getDb();
  const png = await sharp({ create: { width: 300, height: 120, channels: 4, background: { r: 200, g: 30, b: 60, alpha: 1 } } }).png().toBuffer();
  const up = await postLogo(owner, png, 'logo.png', 'image/png');
  assert(up.status === 200, `upload ${up.status} ${JSON.stringify(up.body)}`);
  const rel = (await db.prepare("SELECT value FROM settings WHERE key = 'gallery_watermark_logo'").get()).value;
  assert(/^gallery\/logo\/[0-9a-f]+\.png$/.test(rel), `setting ${rel}`);
  assert(fs.existsSync(path.join(UPLOADS, rel)), 'logo file missing');
  // the newest photo on the bench may be a broken fixture, so add a good one
  U.staff = U.staff || await makeUser('counter_staff', `98999${String(runTag).padStart(5, '0')}`);
  const tr = await db.prepare("SELECT id FROM gallery_types WHERE code_prefix = 'TR'").get();
  const good = track(await upload(U.staff, await jpeg(800, 600, runTag + 555, 'asc'), 'pv.jpg', 'image/jpeg', { type_id: String(tr.id) }));
  assert(good.status === 201, `preview photo ${good.status}`);
  const pv = await send(owner, 'GET', '/watermark-preview');
  assert(pv.status === 200 && pv.body.success === true && /^\/api\/gallery\/owner-file\/\d+\/\d+\/[0-9a-f]{32}\/preview\/preview-[0-9a-f]+\.jpg$/.test(pv.body.url), `preview ${pv.status} ${JSON.stringify(pv.body)}`);
  assert(fs.existsSync(path.join(UPLOADS, previewRel(pv.body.url))), 'preview file missing');
  // replacing removes the old logo file
  const up2 = await postLogo(owner, png, 'logo2.png', 'image/png');
  assert(up2.status === 200, `replace ${up2.status}`);
  assert(!fs.existsSync(path.join(UPLOADS, rel)), 'old logo file should be gone');
  const rel2 = (await db.prepare("SELECT value FROM settings WHERE key = 'gallery_watermark_logo'").get()).value;
  const del = await send(owner, 'DELETE', '/watermark-logo');
  assert(del.status === 200, `delete ${del.status}`);
  assert((await db.prepare("SELECT value FROM settings WHERE key = 'gallery_watermark_logo'").get()).value === '', 'setting not cleared');
  assert(!fs.existsSync(path.join(UPLOADS, rel2)), 'logo file not removed');
  // the preview works with no logo too (shop name text)
  const stray = `gallery/wm/preview-${'d'.repeat(32)}.jpg`; // left by an earlier server run
  fs.writeFileSync(path.join(UPLOADS, stray), 'x');
  const pv2 = await send(owner, 'GET', '/watermark-preview');
  assert(pv2.status === 200 && pv2.body.url, `preview 2 ${pv2.status}`);
  assert(!fs.existsSync(path.join(UPLOADS, stray)), 'stray preview file not cleaned');
  assert(!fs.existsSync(path.join(UPLOADS, previewRel(pv.body.url))), 'old preview file not cleaned');
  assert(fs.existsSync(path.join(UPLOADS, previewRel(pv2.body.url))), 'new preview file missing');
  // a newest photo that cannot be read gives a plain error, not a grey sample
  const dm = (await mediaOf(good.data.design.id))[0];
  fs.writeFileSync(path.join(UPLOADS, dm.display_path), 'not an image');
  const pv3 = await send(owner, 'GET', '/watermark-preview');
  assert(pv3.status === 500 && pv3.body.message === "Couldn't make the preview. Try again, or upload the logo again.", `preview 3 ${pv3.status} ${JSON.stringify(pv3.body)}`);
});

check('watermark: ensureMediaWatermarks builds copies, reuses them, rebuilds on a settings change', async () => {
  await wmBackup();
  const db = await getDb();
  U.staff = U.staff || await makeUser('counter_staff', `98999${String(runTag).padStart(5, '0')}`);
  const tr = await db.prepare("SELECT id FROM gallery_types WHERE code_prefix = 'TR'").get();
  const r = track(await upload(U.staff, await jpeg(900, 700, runTag + 777, 'vert'), 'wm.jpg', 'image/jpeg', { type_id: String(tr.id) }));
  assert(r.status === 201, `upload ${r.status}`);
  const get = async () => db.prepare('SELECT * FROM gallery_media WHERE design_id = ?').get(r.data.design.id);
  const s = { on: true, logoRel: '', shopName: 'Verify Shop' };
  const a = await gm.ensureMediaWatermarks(db, await get(), s);
  assert(a && fs.existsSync(path.join(UPLOADS, a.wm_thumb_path)) && fs.existsSync(path.join(UPLOADS, a.wm_display_path)), 'copies not built');
  const row = await get();
  assert(row.wm_version === gm.watermarkVersion(s), 'version not stored');
  const dm = await sharp(path.join(UPLOADS, a.wm_display_path)).metadata();
  const sm = await sharp(path.join(UPLOADS, row.display_path)).metadata();
  assert(dm.width === sm.width && dm.height === sm.height, 'display size changed');
  const again = await gm.ensureMediaWatermarks(db, row, s);
  assert(again.wm_display_path === a.wm_display_path, 'same settings should reuse the copy');
  const b = await gm.ensureMediaWatermarks(db, row, { ...s, shopName: 'Other Name' });
  assert(b && b.wm_display_path !== a.wm_display_path, 'changed name should rebuild');
  assert(!fs.existsSync(path.join(UPLOADS, a.wm_display_path)) && !fs.existsSync(path.join(UPLOADS, a.wm_thumb_path)), 'old copies should be deleted');
  const gone = await gm.ensureMediaWatermarks(db, { ...(await get()), wm_version: null, display_path: 'gallery/nope.jpg', thumb_path: 'gallery/nope2.jpg' }, s);
  assert(gone === null, 'missing source should give null');
  // heal: a copy deleted from disk is rebuilt, stored and returned
  const cur = await get();
  const okRes = await gm.ensureMediaWatermarks(db, cur, s);
  fs.rmSync(path.join(UPLOADS, okRes.wm_display_path));
  const healed = await gm.ensureMediaWatermarks(db, await get(), s);
  assert(healed && healed.wm_display_path !== okRes.wm_display_path && fs.existsSync(path.join(UPLOADS, healed.wm_display_path)), 'missing copy not rebuilt');
  assert((await get()).wm_display_path === healed.wm_display_path, 'healed path not stored');
  // a stale racer loses, leaves no files behind and the stored copies stay
  const stale = { ...cur, wm_version: null, wm_thumb_path: null, wm_display_path: null };
  // Only the files this race made count: the background backfill may be
  // writing other copies into the same folder at the same time.
  const wmDir = path.join(UPLOADS, 'gallery', 'wm');
  const before = new Set(fs.readdirSync(wmDir));
  const lost = await gm.ensureMediaWatermarks(db, stale, s);
  assert(lost && lost.wm_display_path === healed.wm_display_path, 'loser should get the winner copy');
  const kept = new Set([lost.wm_thumb_path, lost.wm_display_path].map((r) => path.basename(r)));
  const liveRows = await db.prepare('SELECT wm_thumb_path, wm_display_path FROM gallery_media').all();
  const owned = new Set(liveRows.flatMap((r) => [r.wm_thumb_path, r.wm_display_path]).filter(Boolean).map((r) => path.basename(r)));
  // A new file that no media row points to (and is not a preview) was left by the loser.
  const orphans = fs.readdirSync(wmDir).filter((f) => !before.has(f) && !kept.has(f) && !owned.has(f)
    && !f.startsWith(gm.PREVIEW_PREFIX) && fs.statSync(path.join(wmDir, f)).isFile());
  assert(orphans.length === 0, `loser left files behind: ${orphans.join(', ')}`);
  assert(fs.existsSync(path.join(UPLOADS, healed.wm_thumb_path)), 'winner copy deleted');
  const fin2 = await get();
  WM.files.push(fin2.wm_thumb_path, fin2.wm_display_path);
});

check('watermark: backfillWatermarks leaves every live photo on the current version', async () => {
  await wmBackup();
  const db = await getDb();
  const owner = await ownerToken();
  U.staff = U.staff || await makeUser('counter_staff', `98999${String(runTag).padStart(5, '0')}`);
  const tr = await db.prepare("SELECT id FROM gallery_types WHERE code_prefix = 'TR'").get();
  const r = track(await upload(U.staff, await jpeg(700, 500, runTag + 779, 'horiz'), 'bf.jpg', 'image/jpeg', { type_id: String(tr.id) }));
  assert(r.status === 201, `upload ${r.status}`);
  // The stored copies always carry the logo (the switch only changes what the
  // owner gets), so after a switch change every photo is still on the logo version.
  const off = await h.api('PUT', '/settings', owner, { settings: { gallery_watermark_on: '0' } });
  assert(off.status === 200, `switch ${off.status}`);
  const s = await gm.watermarkSettings(db);
  const version = gm.watermarkVersion(gm.logoOn(s));
  let done = await gm.backfillWatermarks(db);
  // the server runs its own backfill after the switch change; both may touch one row at once,
  // so a row can be left for the other run to finish. Look again a few times.
  let buildable = [];
  for (let attempt = 0; attempt < 6; attempt += 1) {
    // a row whose source is missing or not a real picture cannot be built, so it is left out
    const left = await db.prepare(
      `SELECT m.kind, m.display_path, m.thumb_path, m.poster_path FROM gallery_media m JOIN gallery_designs d ON d.id = m.design_id
        WHERE d.deleted_at IS NULL AND m.wm_version IS DISTINCT FROM ?`
    ).all(version);
    buildable = [];
    for (const m of left) {
      const src = m.kind === 'video' ? m.poster_path : m.display_path;
      try {
        await sharp(path.join(UPLOADS, src)).metadata();
        await sharp(path.join(UPLOADS, m.thumb_path || src)).metadata();
        buildable.push(m);
      } catch (_e) { /* not a real picture */ }
    }
    if (!buildable.length) break;
    await new Promise((r) => setTimeout(r, 1500));
    done += await gm.backfillWatermarks(db);
  }
  assert(buildable.length === 0, `${buildable.length} buildable photos still out of date (rebuilt ${done})`);
  const mine = await db.prepare('SELECT wm_thumb_path, wm_display_path FROM gallery_media WHERE design_id = ?').get(r.data.design.id);
  assert(mine.wm_display_path && fs.existsSync(path.join(UPLOADS, mine.wm_display_path)), 'copy missing on disk');
  // a second call has nothing left to do
  assert((await gm.backfillWatermarks(db)) === 0, 'second run should rebuild nothing');
  await h.api('PUT', '/settings', owner, { settings: { gallery_watermark_on: WM.backup.gallery_watermark_on } });
  await gm.backfillWatermarks(db);
  const fin = await db.prepare('SELECT wm_thumb_path, wm_display_path FROM gallery_media WHERE design_id = ?').get(r.data.design.id);
  WM.files.push(fin.wm_thumb_path, fin.wm_display_path);
});

check('watermark: manager and counter staff cannot change it', async () => {
  await editFixtures();
  const png = await sharp({ create: { width: 50, height: 50, channels: 4, background: { r: 1, g: 2, b: 3, alpha: 1 } } }).png().toBuffer();
  for (const [who, tok] of [['manager', E.manager], ['counter staff', U.staff]]) {
    const p = await postLogo(tok, png, 'logo.png', 'image/png');
    assert(p.status === 403, `${who} POST ${p.status}`);
    const d = await send(tok, 'DELETE', '/watermark-logo');
    assert(d.status === 403, `${who} DELETE ${d.status}`);
    const v = await send(tok, 'GET', '/watermark-preview');
    assert(v.status === 403, `${who} preview ${v.status}`);
  }
  const put = await h.api('PUT', '/settings', E.manager, { settings: { gallery_watermark_on: '0' } });
  assert(put.status === 403, `manager PUT ${put.status}`);
});

check('watermark: the switch accepts only 0 or 1; the logo path cannot be typed in', async () => {
  await wmBackup();
  const owner = await ownerToken();
  const db = await getDb();
  const bad = await h.api('PUT', '/settings', owner, { settings: { gallery_watermark_on: 'yes' } });
  assert(bad.status === 400, `yes ${bad.status}`);
  const off = await h.api('PUT', '/settings', owner, { settings: { gallery_watermark_on: '0' } });
  assert(off.status === 200, `0 ${off.status}`);
  assert((await db.prepare("SELECT value FROM settings WHERE key = 'gallery_watermark_on'").get()).value === '0', 'not stored');
  const on = await h.api('PUT', '/settings', owner, { settings: { gallery_watermark_on: '1' } });
  assert(on.status === 200, `1 ${on.status}`);
  const logo = await h.api('PUT', '/settings', owner, { settings: { gallery_watermark_logo: '../../etc/passwd' } });
  assert(logo.status === 400, `logo path ${logo.status}`);
});

check('watermark: a PDF or a 6 MB file is refused with plain copy', async () => {
  const owner = await ownerToken();
  const pdf = await postLogo(owner, Buffer.from('%PDF-1.4 hello'), 'logo.pdf', 'application/pdf');
  assert(pdf.status === 400 && pdf.body.message === WM_MSG, `pdf ${pdf.status} ${JSON.stringify(pdf.body)}`);
  const fake = await postLogo(owner, Buffer.from('not an image at all'), 'logo.png', 'image/png');
  assert(fake.status === 400 && fake.body.message === WM_MSG, `fake ${fake.status} ${JSON.stringify(fake.body)}`);
  const big = await sharp({ create: { width: 2400, height: 2400, channels: 3, background: { r: 1, g: 1, b: 1 } } }).png().toBuffer();
  const pad = Buffer.concat([big, Buffer.alloc(6 * 1024 * 1024)]);
  const r = await postLogo(owner, pad, 'big.png', 'image/png');
  assert(r.status === 400 && r.body.message === WM_MSG, `big ${r.status} ${JSON.stringify(r.body)}`);
});

// ---- Task 6: customers only get watermarked copies ----
const CV = { ready: false, a: null, b: null, link: null };
// A public link picture: /api/gallery-public/<token>/file/<mediaId>/<size>.
const pubFile = (u) => {
  const m = /^\/api\/gallery-public\/[A-Za-z0-9_-]{32}\/file\/(\d+)\/(thumb|display|video)$/.exec(String(u || ''));
  return m ? { mediaId: Number(m[1]), size: m[2] } : null;
};
async function cvFixtures() {
  if (CV.ready) return;
  await wmBackup();
  await linkFixtures();
  U.staff = U.staff || await makeUser('counter_staff', `98999${String(runTag).padStart(5, '0')}`);
  const owner = await ownerToken();
  await h.api('PUT', '/settings', owner, { settings: { gallery_watermark_on: '1' } });
  const tr = await (await getDb()).prepare("SELECT id FROM gallery_types WHERE code_prefix = 'TR'").get();
  const a = track(await upload(U.staff, await jpeg(800, 600, runTag + 801, 'vert'), 'cv1.jpg', 'image/jpeg', { type_id: String(tr.id) }));
  const b = track(await upload(U.staff, await jpeg(640, 900, runTag + 802, 'horiz'), 'cv2.jpg', 'image/jpeg', { type_id: String(tr.id) }));
  assert(a.status === 201 && b.status === 201, `uploads ${a.status} ${b.status}`);
  CV.a = a.data.design; CV.b = b.data.design;
  const l = await mkLink(U.staff, { title: 'cv', expires_days: 7, design_ids: [CV.a.id, CV.b.id] });
  assert(l.status === 201, `link ${l.status}`);
  CV.link = l.data.url.split('/').pop();
  // The limiter check above uses up the public budget; wait for a fresh window.
  await new Promise((r) => setTimeout(r, 65000));
  CV.ready = true;
}
const cvRows = async () => (await getDb()).prepare('SELECT * FROM gallery_media WHERE design_id IN (?, ?) ORDER BY id').all(CV.a.id, CV.b.id);
const cleanRels = (rows) => rows.flatMap((m) => [m.thumb_path, m.display_path, m.poster_path, m.hq_path]).filter(Boolean);
// Every picture link is this link's own file route, and what it serves is the
// watermarked copy of that media row, never a clean file.
async function assertServesWatermarked(urls) {
  const rows = await (await getDb()).prepare('SELECT * FROM gallery_media WHERE id = ANY(?::int[])')
    .all(`{${urls.map((u) => (pubFile(u) || { mediaId: 0 }).mediaId).join(',')}}`);
  for (const u of urls) {
    const f = pubFile(u);
    assert(f && f.size !== 'video', `not a token file link ${u}`);
    const row = rows.find((m) => m.id === f.mediaId);
    assert(row, `no media row for ${u}`);
    const got = await fetchFile(u);
    assert(got.status === 200, `${u} ${got.status}`);
    assert(sameFile(got.buf, f.size === 'thumb' ? row.wm_thumb_path : row.wm_display_path), `not the watermarked copy ${u}`);
    for (const c of cleanRels([row])) assert(!sameFile(got.buf, c), `clean file served ${u}`);
  }
}
const allUrls = (data) => data.designs.flatMap((d) => [d, ...d.media]).flatMap((x) => [x.thumb_url, x.display_url, x.poster_url]).filter(Boolean);

check('wm public: link returns no clean path and every picture is under /wm/', async () => {
  await cvFixtures();
  const r = await pubGet(CV.link);
  assert(r.status === 200 && r.data.designs.length === 2, `status ${r.status}`);
  const urls = allUrls(r.data);
  assert(urls.length >= 4, `urls ${urls.length}`);
  assert(!JSON.stringify(r.data).includes('/uploads/'), 'an /uploads/ path leaked');
  await assertServesWatermarked(urls);
});

check('wm public: watermarked file matches the size and differs from the clean one', async () => {
  await cvFixtures();
  const r = await pubGet(CV.link);
  const d = r.data.designs[0];
  const row = (await cvRows()).find((m) => pubFile(d.display_url) && m.id === pubFile(d.display_url).mediaId);
  assert(row, 'row not found');
  const got = await fetchFile(d.display_url);
  assert(got.status === 200 && sameFile(got.buf, row.wm_display_path), `served ${got.status}`);
  const wmBuf = got.buf;
  const clean = fs.readFileSync(path.join(UPLOADS, row.display_path));
  const a = await sharp(wmBuf).metadata();
  const b = await sharp(clean).metadata();
  assert(a.width === b.width && a.height === b.height, 'size differs');
  assert(!wmBuf.equals(clean), 'bytes identical');
});

check('wm public: a logo change rebuilds copies and deletes the old ones', async () => {
  await cvFixtures();
  const owner = await ownerToken();
  const before = await cvRows();
  const old = before.flatMap((m) => [m.wm_thumb_path, m.wm_display_path]).filter(Boolean);
  assert(old.length >= 4 && old.every((p) => fs.existsSync(path.join(UPLOADS, p))), 'no copies yet');
  const png = await sharp({ create: { width: 200, height: 80, channels: 4, background: { r: 10, g: 150, b: 60, alpha: 1 } } }).png().toBuffer();
  const up = await postLogo(owner, png, 'logo.png', 'image/png');
  assert(up.status === 200, `logo ${up.status}`);
  const r = await pubGet(CV.link);
  assert(r.status === 200 && r.data.designs.length === 2, `public ${r.status}`);
  const after = (await cvRows()).flatMap((m) => [m.wm_thumb_path, m.wm_display_path]);
  for (const p of after) assert(!old.includes(p), 'path not new');
  for (const p of old) assert(!fs.existsSync(path.join(UPLOADS, p)), `old file left ${p}`);
  assert((await send(owner, 'DELETE', '/watermark-logo')).status === 200, 'logo remove');
});

check('wm public: with the switch off, /wm/ copies are still served', async () => {
  await cvFixtures();
  const owner = await ownerToken();
  assert((await h.api('PUT', '/settings', owner, { settings: { gallery_watermark_on: '0' } })).status === 200, 'switch off');
  const r = await pubGet(CV.link);
  assert(r.status === 200 && r.data.designs.length === 2, `public ${r.status}`);
  await assertServesWatermarked(allUrls(r.data));
  await h.api('PUT', '/settings', owner, { settings: { gallery_watermark_on: '1' } });
});

check('wm public: a broken source drops the design and never gives a clean URL', async () => {
  await cvFixtures();
  const db = await getDb();
  const rows = await cvRows();
  const m = rows.find((x) => x.design_id === CV.b.id);
  const real = path.join(UPLOADS, m.display_path);
  const hold = `${real}.hold`;
  // make the copy stale so it must be rebuilt from the (now missing) source
  await db.prepare('UPDATE gallery_media SET wm_version = NULL WHERE id = ?').run(m.id);
  fs.renameSync(real, hold);
  try {
    const r = await pubGet(CV.link);
    assert(r.status === 200, `public ${r.status}`);
    const codes = r.data.designs.map((d) => d.code);
    assert(!codes.includes(CV.b.code) && codes.includes(CV.a.code), `codes ${codes}`);
    for (const u of allUrls(r.data)) assert(pubFile(u) && pubFile(u).mediaId !== m.id, `url ${u}`);
    const gone = await fetchFile(`/api/gallery-public/${CV.link}/file/${m.id}/display`);
    assert(gone.status === 404, `broken design picture served ${gone.status}`);
  } finally {
    fs.renameSync(hold, real);
  }
});

check('wm share: the share copy is watermarked and restamped after a change', async () => {
  await cvFixtures();
  const owner = await ownerToken();
  const s1 = await send(U.staff, 'POST', '/share', { design_ids: [CV.a.id] });
  assert(s1.status === 200 && s1.data.length === 1, `share ${s1.status}`);
  const row1 = (await cvRows()).find((m) => m.design_id === CV.a.id);
  assert(row1.share_wm_version, 'share version not stored');
  const p1 = row1.share_path;
  const again = await send(U.staff, 'POST', '/share', { design_ids: [CV.a.id] });
  assert(again.status === 200 && (await cvRows()).find((m) => m.design_id === CV.a.id).share_path === p1, 'same settings should reuse the share copy');
  const png = await sharp({ create: { width: 200, height: 80, channels: 4, background: { r: 90, g: 20, b: 160, alpha: 1 } } }).png().toBuffer();
  assert((await postLogo(owner, png, 'logo.png', 'image/png')).status === 200, 'logo');
  const s2 = await send(U.staff, 'POST', '/share', { design_ids: [CV.a.id] });
  const row2 = (await cvRows()).find((m) => m.design_id === CV.a.id);
  assert(s2.status === 200 && row2.share_path !== p1, 'share path should change');
  assert(!fs.existsSync(path.join(UPLOADS, p1)), 'old share file left');
  const sf = await fetchFile(s2.data[0].url);
  assert(sf.status === 200 && sameFile(sf.buf, row2.share_path), 'share link does not serve the new copy');
  assert(row2.share_wm_version === gm.watermarkVersion(await gm.watermarkSettings(await getDb())), 'share version stale');
  await send(owner, 'DELETE', '/watermark-logo');
});

check('wm customer-view: counter staff get watermarked urls; bad input and roles are refused', async () => {
  await cvFixtures();
  const r = await send(U.staff, 'POST', '/customer-view', { design_ids: [CV.a.id, CV.b.id, CV.a.id] });
  assert(r.status === 200 && r.body.success && r.body.designs.length === 2, `view ${r.status} ${JSON.stringify(r.body)}`);
  const rows = await cvRows();
  for (const d of r.body.designs) {
    assert(d.id && d.code && d.media.length >= 1, 'shape');
    for (const m of d.media) {
      for (const [u, size] of [[m.thumb_url, 'thumb'], [m.display_url, 'display']]) {
        const mm = /^\/api\/gallery\/file\/(\d+)\/customer_(thumb|display)\?/.exec(u || '');
        assert(mm && mm[2] === size, `url ${u}`);
        const row = rows.find((x) => x.id === Number(mm[1]));
        const got = await fetchFile(u);
        assert(got.status === 200 && sameFile(got.buf, size === 'thumb' ? row.wm_thumb_path : row.wm_display_path), `not watermarked ${u} ${got.status}`);
      }
    }
  }
  for (const bad of [undefined, [], 'x', [0], [1.5], Array.from({ length: 61 }, (_v, i) => i + 1)]) {
    const x = await send(U.staff, 'POST', '/customer-view', { design_ids: bad });
    assert(x.status === 400 && x.body.message === 'Pick up to 60 designs to show.', `bad ${JSON.stringify(bad)} ${x.status} ${JSON.stringify(x.body)}`);
  }
  const fl = await makeUser('florist_staff', `98998${String(runTag).padStart(5, '0')}`);
  assert((await send(fl, 'POST', '/customer-view', { design_ids: [CV.a.id] })).status === 403, 'florist');
  const owner = await ownerToken();
  await send(owner, 'POST', '/designs/bulk', { design_ids: [CV.b.id], archive: true });
  const arch = await send(U.staff, 'POST', '/customer-view', { design_ids: [CV.a.id, CV.b.id] });
  assert(arch.body.designs.length === 1 && arch.body.designs[0].id === CV.a.id, 'archived design should be skipped');
  await send(owner, 'POST', `/designs/${CV.b.id}/unarchive`, {});
});

check('wm delete: deleting media removes its wm files, and delete-for-good does too, without counting them', async () => {
  await cvFixtures();
  const owner = await ownerToken();
  const db = await getDb();
  const tr = await db.prepare("SELECT id FROM gallery_types WHERE code_prefix = 'TR'").get();
  const mk = async (seed) => {
    const r = track(await upload(U.staff, await jpeg(500, 500, runTag + seed, 'vert'), `d${seed}.jpg`, 'image/jpeg', { type_id: String(tr.id) }));
    assert(r.status === 201, `upload ${r.status}`);
    const m = await db.prepare('SELECT * FROM gallery_media WHERE design_id = ?').get(r.data.design.id);
    const wm = await gm.ensureMediaWatermarks(db, m, await gm.watermarkSettings(db));
    assert(wm, 'no wm copies');
    return { id: r.data.design.id, mediaId: m.id, wm: [wm.wm_thumb_path, wm.wm_display_path] };
  };
  const one = await mk(901);
  assert(one.wm.every((p) => fs.existsSync(path.join(UPLOADS, p))), 'wm missing before delete');
  const del = await send(owner, 'DELETE', `/media/${one.mediaId}`);
  assert(del.status === 200, `delete ${del.status}`);
  assert(one.wm.every((p) => !fs.existsSync(path.join(UPLOADS, p))), 'wm files left after media delete');
  const two = await mk(902);
  await send(owner, 'POST', '/designs/bulk', { design_ids: [two.id], archive: true });
  const allowFile = path.join(UPLOADS, '.backup-allow-deletes');
  const allowBefore = fs.existsSync(allowFile) ? fs.readFileSync(allowFile, 'utf8') : null;
  const fin = await send(owner, 'POST', '/designs/delete-forever', { design_ids: [two.id] });
  assert(fin.status === 200, `forever ${fin.status} ${JSON.stringify(fin.body)}`);
  assert(two.wm.every((p) => !fs.existsSync(path.join(UPLOADS, p))), 'wm files left after delete for good');
  assert(fin.body.data.files_removed === 3, `counted ${fin.body.data.files_removed} (hq, display, thumb only)`);
  const allowAfter = fs.existsSync(allowFile) ? fs.readFileSync(allowFile, 'utf8') : null;
  if (allowBefore === null) fs.rmSync(allowFile, { force: true }); else fs.writeFileSync(allowFile, allowBefore);
  assert(allowAfter !== undefined, 'noop');
});

h.run({
  cleanup: async () => {
    if (WM.backup) {
      const db0 = await getDb();
      for (const [k, v] of Object.entries(WM.backup)) await db0.prepare('UPDATE settings SET value = ? WHERE key = ?').run(v, k);
      await forgetSettings().catch(() => {});
    }
    gm.removeFiles(WM.files);
    if (DF.ready) {
      if (DF.allowBackup === null) fs.rmSync(DF.allowFile, { force: true }); else fs.writeFileSync(DF.allowFile, DF.allowBackup);
      for (const r of DF.files) fs.rmSync(path.join(UPLOADS, r), { force: true });
    }
    const db = await getDb();
    for (const id of O.saleIds) {
      await db.prepare('DELETE FROM sale_items WHERE sale_id = ?').run(id).catch(() => {});
      await db.prepare('DELETE FROM sales WHERE id = ?').run(id).catch(() => {});
    }
    for (const id of L.ids) await db.prepare('DELETE FROM gallery_links WHERE id = ?').run(id);
    for (const id of L.types) {
      await db.prepare('DELETE FROM gallery_designs WHERE type_id = ?').run(id);
      await db.prepare('DELETE FROM gallery_types WHERE id = ?').run(id);
    }
    if (L.waBackup !== null) await db.prepare("UPDATE settings SET value = ? WHERE key = 'gallery_whatsapp_number'").run(L.waBackup);
    if (BK.tmp) fs.rmSync(BK.tmp, { recursive: true, force: true });
    if (BK.realOk !== undefined) {
      const real = path.join(__dirname, '..', 'uploads', '.backup-ok');
      if (BK.realOk === null) fs.rmSync(real, { force: true }); else fs.writeFileSync(real, BK.realOk);
    }
    // earlier tasks' cleanup follows
    for (const id of U.designIds) {
      const media = await db.prepare('SELECT hq_path, display_path, thumb_path, poster_path, video_path, share_path, wm_thumb_path, wm_display_path, wm_video_path FROM gallery_media WHERE design_id = ?').all(id);
      for (const m of media) gm.removeFiles(Object.values(m));
      await db.prepare('DELETE FROM gallery_designs WHERE id = ?').run(id);
    }
    for (const id of E.tags) await db.prepare('DELETE FROM gallery_tags WHERE id = ?').run(id);
    for (const t of B.tags) await db.prepare('DELETE FROM gallery_tags WHERE id = ?').run(t.id);
    for (const id of E.types) await db.prepare('DELETE FROM gallery_types WHERE id = ?').run(id);
    if (B.type) await db.prepare('DELETE FROM gallery_types WHERE id = ?').run(B.type);
    for (const id of U.userIds) {
      await db.prepare('DELETE FROM attendance WHERE user_id = ?').run(id);
      await db.prepare('DELETE FROM gallery_view_log WHERE user_id = ?').run(id);
      fs.rmSync(path.join(UPLOADS, gm.STAMP_DIR, String(id)), { recursive: true, force: true });
    }
    for (const id of U.designIds) await db.prepare('DELETE FROM gallery_view_log WHERE design_id = ?').run(id);
    if (GR.backup !== undefined && GR.backup !== null) await db.prepare("UPDATE settings SET value = ? WHERE key = 'gallery_roles'").run(GR.backup);
    await forgetSettings().catch(() => {});
    for (const id of U.userIds) await db.prepare('DELETE FROM users WHERE id = ?').run(id);
    fs.rmSync(U.tmp, { recursive: true, force: true });
  },
});
