#!/usr/bin/env node
/**
 * Live verification of the gallery lock (spec 2026-12-23 shift pass + gallery
 * lock, §4.7 and §9 items 1, 7, 8): no file under /uploads/gallery is served,
 * staff get signed links, customers get token routes, and order line
 * pictures that point into the gallery still show (watermarked).
 * Local dev only.
 *
 * Usage: VERIFY_OWNER_PHONE=... VERIFY_OWNER_PASSWORD=... node scripts/verify-gallery-lock.js
 */
require('./lib/alert-cleanup');
const h = require('./lib/verify-harness');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const sharp = require('sharp');
const gm = require('../utils/gallery-media');
const { signFile } = require('../utils/gallery-signed');
const { todayStr, getTimezone, localMidnightUtc } = require('../utils/time');
const { generateSlipToken } = require('../utils/slip-token');
const { clearSettingsCache } = require('../utils/settings-cache');

const { check, assert, getDb, api, TEST_LOCATION_ID } = h;
const API_BASE = process.env.API_BASE_URL || 'http://localhost:3001/api';
const ORIGIN = API_BASE.replace(/\/api\/?$/, '');
const UPLOADS = path.join(__dirname, '..', 'uploads');
const tag = Date.now() % 100000;

const S = { ready: false, users: [], designs: [], sales: [], links: [], files: [], settings: null };
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const fileSha = (rel) => sha(fs.readFileSync(path.join(UPLOADS, rel)));

async function makeUser(role, n) {
  const db = await getDb();
  const phone = `97${String(tag).padStart(5, '0')}${String(n).padStart(3, '0')}`;
  const name = `Lock ${role} ${n}`;
  const r = await db.prepare("INSERT INTO users (name, phone, password, role) VALUES (?, ?, 'x', ?)").run(name, phone, role);
  S.users.push(r.lastInsertRowid);
  return { id: r.lastInsertRowid, role, name, token: jwt.sign({ id: r.lastInsertRowid }, process.env.JWT_SECRET) };
}

// An open attendance record for today (shop day), as a clock-in makes.
async function clockIn(user) {
  const db = await getDb();
  await db.prepare('INSERT INTO attendance (user_id, location_id, date, clock_in) VALUES (?, ?, ?, CURRENT_TIMESTAMP)').run(user.id, TEST_LOCATION_ID, todayStr());
}
async function clockOut(user) {
  await (await getDb()).prepare('UPDATE attendance SET clock_out = CURRENT_TIMESTAMP WHERE user_id = ? AND clock_out IS NULL').run(user.id);
}
// The server and this process keep gallery settings for up to 30 s
// (utils/settings-cache.js). After a write straight to the database, an empty
// owner settings save makes the server forget them; this process forgets too.
async function setSetting(key, value) {
  await (await getDb()).prepare('UPDATE settings SET value = ? WHERE key = ?').run(value, key);
  clearSettingsCache();
  if (!S.owner) S.owner = await h.loginOwner();
  const r = await api('PUT', '/settings', S.owner.token, { settings: {} });
  assert(r.status === 200, `settings refresh: ${r.status}`);
}
// The stamped copy this person gets today (made by the server; same path here).
async function stampRel(media, size, user) {
  const db = await getDb();
  return gm.stampedCopy(media, size, { id: user.id, name: user.name }, todayStr(), await gm.watermarkSettings(db));
}

async function picture(seed) {
  const w = 900; const hgt = 700;
  const buf = Buffer.alloc(w * hgt * 3);
  for (let i = 0; i < buf.length; i += 3) {
    const x = (i / 3) % w;
    buf[i] = (x + seed) % 256; buf[i + 1] = (seed * 7) % 256; buf[i + 2] = (x * 3) % 256;
  }
  return sharp(buf, { raw: { width: w, height: hgt, channels: 3 } }).jpeg({ quality: 90 }).toBuffer();
}

async function upload(token, buffer, name) {
  const fd = new FormData();
  fd.append('file', new Blob([buffer], { type: 'image/jpeg' }), name);
  const res = await fetch(`${API_BASE}/gallery/upload`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: fd });
  const body = await res.json();
  assert(res.status === 201, `upload ${res.status} ${JSON.stringify(body)}`);
  S.designs.push(body.data.design.id);
  return body.data.design;
}

// GET a file by its app address (path from the API, origin added).
async function getFile(u, headers = {}) {
  const res = await fetch(/^https?:/.test(u) ? u : `${ORIGIN}${u}`, { headers });
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, buf, cache: res.headers.get('cache-control') };
}

const mediaRow = async (designId) => (await getDb()).prepare('SELECT * FROM gallery_media WHERE design_id = ? ORDER BY id LIMIT 1').get(designId);
const wmRow = async (m) => gm.ensureMediaWatermarks(await getDb(), m, await gm.watermarkSettings(await getDb()));

async function setup() {
  if (S.ready) return;
  const db = await getDb();
  const rows = await db.prepare("SELECT key, value FROM settings WHERE key IN ('gallery_roles', 'gallery_watermark_on')").all();
  S.settings = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  S.owner = await h.loginOwner();
  await setSetting('gallery_roles', 'manager,counter_staff,employee');
  S.owner.name = (await db.prepare('SELECT name FROM users WHERE id = ?').get(S.owner.id)).name;
  S.staff = await makeUser('counter_staff', 1);
  await clockIn(S.staff);
  S.manager = await makeUser('manager', 2);
  S.rider = await makeUser('delivery_partner', 3);
  S.florist = await makeUser('florist_staff', 4);
  S.a = await upload(S.staff.token, await picture(tag % 200), 'lock-a.jpg');
  S.b = await upload(S.staff.token, await picture((tag % 200) + 31), 'lock-b.jpg');
  S.ma = await mediaRow(S.a.id);
  S.mb = await mediaRow(S.b.id);
  S.wma = await wmRow(S.ma);
  assert(S.wma, 'watermarked copies were not made');
  S.ready = true;
}

check('blocked: /uploads/gallery clean and /wm/ files are 404, with or without sign-in, in any spelling', async () => {
  await setup();
  const auth = { Authorization: `Bearer ${S.staff.token}` };
  const paths = [
    `/uploads/${S.ma.display_path}`, `/uploads/${S.ma.hq_path}`, `/uploads/${S.ma.thumb_path}`,
    `/uploads/${S.wma.wm_display_path}`, `/uploads/${S.wma.wm_thumb_path}`,
    `/uploads/./${S.ma.display_path}`, `/uploads/${S.ma.display_path.replace(/^gallery/, 'Gallery')}`,
    `/uploads/${S.ma.display_path.replace(/^gallery/, '%67allery')}`,
  ];
  for (const p of paths) {
    const a = await getFile(p);
    const b = await getFile(p, auth);
    assert(a.status === 404 && b.status === 404, `${p}: ${a.status}/${b.status}`);
  }
  // Other uploads are still served.
  const rel = `verify-lock-${tag}.txt`;
  fs.writeFileSync(path.join(UPLOADS, rel), 'ok');
  S.files.push(rel);
  const other = await getFile(`/uploads/${rel}`);
  assert(other.status === 200 && other.buf.toString() === 'ok', `other upload ${other.status}`);
});

check('staff: design detail has only signed /api/gallery/file/ links; they load the watermarked copy; no original link', async () => {
  await setup();
  const r = await api('GET', `/gallery/designs/${S.a.id}`, S.staff.token);
  assert(r.status === 200, `detail ${r.status}`);
  const m = r.body.data.media[0];
  for (const k of ['display_url', 'thumb_url']) assert(/^\/api\/gallery\/file\/\d+\/(display|thumb)\?u=\d+&e=\d+&s=[0-9a-f]{32}$/.test(m[k]), `${k} ${m[k]}`);
  assert(m.hq_url === null, `staff hq_url ${m.hq_url}`);
  assert(!JSON.stringify(r.body).includes('/uploads/'), 'a /uploads/ address leaked');
  const d = await getFile(m.display_url);
  assert(d.status === 200 && d.cache === 'private, max-age=600', `display ${d.status} ${d.cache}`);
  assert(sha(d.buf) === fileSha(await stampRel(S.ma, 'display', S.staff)), 'staff display is not their stamped copy');
  assert(sha(d.buf) !== fileSha(S.ma.display_path) && sha(d.buf) !== fileSha(S.wma.wm_display_path), 'staff display is the clean or the customer copy');
  const t = await getFile(m.thumb_url);
  assert(t.status === 200 && sha(t.buf) === fileSha(await stampRel(S.ma, 'thumb', S.staff)), 'staff thumb is not their stamped copy');
  const list = await api('GET', '/gallery/designs?sort=newest&limit=5', S.staff.token);
  const cover = list.body.data.find((x) => x.id === S.a.id || x.id === S.b.id).cover;
  assert(/^\/api\/gallery\/file\//.test(cover.thumb_url) && (await getFile(cover.thumb_url)).status === 200, `list cover ${cover.thumb_url}`);
});

check('signed links: expired, tampered, another size or another person are 403', async () => {
  await setup();
  const exp = Date.now() - 1000;
  const past = `/api/gallery/file/${S.ma.id}/display?u=${S.staff.id}&e=${exp}&s=${signFile({ mediaId: S.ma.id, size: 'display', userId: S.staff.id, expMs: exp })}`;
  assert((await getFile(past)).status === 403, 'expired link served');
  const r = await api('GET', `/gallery/designs/${S.a.id}`, S.staff.token);
  const good = r.body.data.media[0].display_url;
  const flip = good.replace(/s=([0-9a-f])/, (_m, c) => `s=${c === '0' ? '1' : '0'}`);
  assert((await getFile(flip)).status === 403, 'tampered link served');
  assert((await getFile(good.replace('/display?', '/original?'))).status === 403, 'size swap served');
  assert((await getFile(good.replace(`u=${S.staff.id}`, `u=${S.manager.id}`))).status === 403, 'person swap served');
  assert((await getFile(good.replace(`/file/${S.ma.id}/`, `/file/${S.mb.id}/`))).status === 403, 'media swap served');
  const noSig = good.replace(/&s=.*$/, '');
  assert((await getFile(noSig)).status === 403, 'unsigned served');
});

check('original: signed for a manager is 403; for the owner it is the clean full-quality file', async () => {
  await setup();
  const exp = Date.now() + 5 * 60 * 1000;
  const forMgr = `/api/gallery/file/${S.ma.id}/original?u=${S.manager.id}&e=${exp}&s=${signFile({ mediaId: S.ma.id, size: 'original', userId: S.manager.id, expMs: exp })}`;
  assert((await getFile(forMgr)).status === 403, 'manager original served');
  const r = await api('GET', `/gallery/designs/${S.a.id}`, S.owner.token);
  const m = r.body.data.media[0];
  assert(/^\/api\/gallery\/file\/\d+\/original\?/.test(m.hq_url || ''), `owner hq_url ${m.hq_url}`);
  const o = await getFile(m.hq_url);
  assert(o.status === 200 && sha(o.buf) === fileSha(S.ma.hq_path), 'owner original is not the hq file');
  const d = await getFile(m.display_url);
  assert(d.status === 200 && sha(d.buf) === fileSha(S.ma.display_path), 'owner display is not the clean file');
  const mgr = await api('GET', `/gallery/designs/${S.a.id}`, S.manager.token);
  assert(mgr.body.data.media[0].hq_url === null, 'manager got an original link');
});

check('signed links: a deactivated person or a role that cannot browse is refused when the file is served', async () => {
  await setup();
  const temp = await makeUser('counter_staff', 5);
  await clockIn(temp);
  const r = await api('GET', `/gallery/designs/${S.a.id}`, temp.token);
  const u = r.body.data.media[0].thumb_url;
  assert((await getFile(u)).status === 200, 'link did not work first');
  const db = await getDb();
  await db.prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(temp.id);
  assert((await getFile(u)).status === 403, 'deactivated person still served');
  await db.prepare("UPDATE users SET is_active = 1, role = 'delivery_partner' WHERE id = ?").run(temp.id);
  assert((await getFile(u)).status === 403, 'rider served a gallery thumb');
});

check('share and customer view: links load; customer view is watermarked even for the owner', async () => {
  await setup();
  const s = await api('POST', '/gallery/share', S.staff.token, { design_ids: [S.a.id] });
  assert(s.status === 200 && /^\/api\/gallery\/file\/\d+\/share\?/.test(s.body.data[0].url), `share ${JSON.stringify(s.body)}`);
  const sf = await getFile(s.body.data[0].url);
  const row = await mediaRow(S.a.id);
  assert(sf.status === 200 && sha(sf.buf) === fileSha(row.share_path), 'share link is not the share copy');
  const cv = await api('POST', '/gallery/customer-view', S.owner.token, { design_ids: [S.a.id] });
  const m = cv.body.designs[0].media[0];
  const f = await getFile(m.display_url);
  assert(f.status === 200 && sha(f.buf) === fileSha(S.wma.wm_display_path), 'owner customer view is not watermarked');
  const t = await getFile(m.thumb_url);
  assert(t.status === 200 && sha(t.buf) === fileSha(S.wma.wm_thumb_path), 'customer view thumb is not watermarked');
});

check('owner files: watermark preview link loads for the owner only', async () => {
  await setup();
  const pv = await api('GET', '/gallery/watermark-preview', S.owner.token);
  assert(pv.status === 200 && /^\/api\/gallery\/owner-file\/\d+\/\d+\/[0-9a-f]{32}\/preview\/preview-[0-9a-f]{32}\.jpg$/.test(pv.body.url), `preview ${JSON.stringify(pv.body)}`);
  const f = await getFile(`${pv.body.url}?t=${Date.now()}`);
  assert(f.status === 200 && f.buf.length > 100, `preview file ${f.status}`);
  const forged = pv.body.url.replace(/\/owner-file\/\d+\//, `/owner-file/${S.manager.id}/`);
  assert((await getFile(forged)).status === 403, 'forged owner file served');
});

check('public link: page has only its own token file links; they load the watermarked copy; another design is 404', async () => {
  await setup();
  const db = await getDb();
  const token = crypto.randomBytes(24).toString('base64url');
  const link = await db.prepare('INSERT INTO gallery_links (token, title, created_by) VALUES (?, ?, ?) RETURNING id').get(token, 'Lock test', S.staff.id);
  S.links.push(link.id);
  await db.prepare('INSERT INTO gallery_link_designs (link_id, design_id, sort_order) VALUES (?, ?, 0) RETURNING link_id').run(link.id, S.a.id);
  const res = await fetch(`${API_BASE}/gallery-public/${token}`);
  const body = await res.json();
  assert(res.status === 200, `page ${res.status} ${JSON.stringify(body)}`);
  const d = body.data.designs[0];
  const own = new RegExp(`^/api/gallery-public/${token}/file/${S.ma.id}/(thumb|display)$`);
  for (const u of [d.thumb_url, d.display_url, d.media[0].thumb_url, d.media[0].display_url]) assert(own.test(u), `url ${u}`);
  assert(!JSON.stringify(body).includes('/uploads/'), 'a /uploads/ address leaked');
  const f = await getFile(d.display_url);
  assert(f.status === 200 && sha(f.buf) === fileSha(S.wma.wm_display_path), 'public display is not the watermarked copy');
  const t = await getFile(d.thumb_url);
  assert(t.status === 200 && sha(t.buf) === fileSha(S.wma.wm_thumb_path), 'public thumb is not the watermarked copy');
  assert((await getFile(`/api/gallery-public/${token}/file/${S.mb.id}/display`)).status === 404, 'other design served');
  assert((await getFile(`/api/gallery-public/${token}/file/${S.ma.id}/original`)).status === 404, 'original served');
  await db.prepare('UPDATE gallery_links SET disabled_at = NOW() WHERE id = ?').run(link.id);
  assert((await getFile(d.display_url)).status === 404, 'switched-off link served');
});

check('order line: a sale line stored as a clean /uploads/gallery path shows signed and watermarked to staff and riders, clean to the owner, and on the slip', async () => {
  await setup();
  const r = await api('POST', '/sales', S.owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'pickup', skip_assignment: true,
    items: [{ product_name: 'Lock line', quantity: 1, unit_price: 100, tax_rate: 0, image_url: `/uploads/${S.ma.display_path}` }],
  });
  assert(r.status === 201, `sale ${r.status} ${JSON.stringify(r.body)}`);
  const saleId = r.body.data.id;
  S.sales.push(saleId);
  assert(/^\/api\/gallery\/file\/\d+\/line\?/.test(r.body.data.items[0].image_url), `create response line ${r.body.data.items[0].image_url}`);
  S.lineSaleId = saleId;
  const stored = await (await getDb()).prepare('SELECT image_url FROM sale_items WHERE sale_id = ?').get(saleId);
  assert(stored.image_url === `/uploads/${S.ma.display_path}`, `stored ${stored.image_url}`);

  const asStaff = await api('GET', `/sales/${saleId}`, S.staff.token);
  const u = asStaff.body.data.items[0].image_url;
  assert(/^\/api\/gallery\/file\/\d+\/line\?/.test(u), `staff line ${u}`);
  const f = await getFile(u);
  assert(f.status === 200 && sha(f.buf) === fileSha(await stampRel(S.ma, 'line', S.staff)), 'staff line picture is not their stamped copy');

  const list = await api('GET', `/sales?search=${encodeURIComponent(r.body.data.sale_number || '')}&limit=50`, S.staff.token);
  const hit = ((list.body.data && list.body.data.sales) || []).find((x) => x.id === saleId);
  assert(hit, `sale not in the list ${list.status}`);
  assert(/^\/api\/gallery\/file\//.test(hit.items[0].item_image_url), `list line ${hit.items[0].item_image_url}`);

  const rider = await api('GET', `/sales/${saleId}`, S.rider.token);
  assert(rider.status === 200, `rider sale ${rider.status}`);
  const rf = await getFile(rider.body.data.items[0].image_url);
  assert(rf.status === 200 && sha(rf.buf) === fileSha(await stampRel(S.ma, 'line', S.rider)), 'rider line picture is not their stamped copy');

  const asOwner = await api('GET', `/sales/${saleId}`, S.owner.token);
  const of = await getFile(asOwner.body.data.items[0].image_url);
  assert(of.status === 200 && sha(of.buf) === fileSha(S.ma.display_path), 'owner line picture is not the clean file');

  const slipToken = generateSlipToken(saleId);
  const slip = await api('GET', `/slip/${slipToken}`, null);
  assert(slip.status === 200, `slip ${slip.status}`);
  const photo = slip.body.data.items[0].photos[0];
  assert(photo && photo.url === `/api/slip/${slipToken}/file/${S.ma.id}`, `slip photo ${JSON.stringify(slip.body.data.items[0])}`);
  const sf = await getFile(photo.url);
  assert(sf.status === 200 && sha(sf.buf) === fileSha(S.wma.wm_display_path), 'slip picture is not watermarked');
  assert((await getFile(`/api/slip/${slipToken}/file/${S.mb.id}`)).status === 404, 'slip served a picture not on the order');
});

check('order line: delivery detail, delivery list and production tasks give signed watermarked line pictures', async () => {
  await setup();
  const r = await api('POST', '/sales', S.owner.token, {
    location_id: TEST_LOCATION_ID, order_type: 'delivery', channel: 'phone',
    delivery_address: '1 Lock Lane', receiver_name: 'Lock Receiver', receiver_phone: '9998887771',
    items: [{ product_name: 'Lock delivery line', quantity: 1, unit_price: 100, tax_rate: 0, image_url: `/uploads/${S.ma.thumb_path}` }],
  });
  assert(r.status === 201, `sale ${r.status} ${JSON.stringify(r.body)}`);
  const saleId = r.body.data.id;
  S.sales.push(saleId);
  const db = await getDb();
  const del = await db.prepare('SELECT id FROM deliveries WHERE sale_id = ?').get(saleId);
  assert(del, 'no delivery row');
  const one = await api('GET', `/deliveries/${del.id}`, S.staff.token);
  assert(one.status === 200, `delivery ${one.status}`);
  const u = one.body.data.items[0].image_url;
  assert(/^\/api\/gallery\/file\/\d+\/line\?/.test(u), `delivery line ${u}`);
  const f = await getFile(u);
  assert(f.status === 200 && sha(f.buf) === fileSha(await stampRel(S.ma, 'line', S.staff)), 'delivery line picture is not the stamped copy');
  const list = await api('GET', `/deliveries?location_id=${TEST_LOCATION_ID}`, S.staff.token);
  const rows = Array.isArray(list.body.data) ? list.body.data : (list.body.data && list.body.data.deliveries) || [];
  const hit = rows.find((d) => d.sale_id === saleId);
  assert(hit, `delivery not listed ${list.status}`);
  assert(/^\/api\/gallery\/file\//.test(hit.items[0].item_image_url), `delivery list line ${hit.items[0].item_image_url}`);
  const tasks = await api('GET', `/production/tasks?sale_id=${saleId}`, S.staff.token);
  assert(tasks.status === 200, `tasks ${tasks.status}`);
  const taskRows = tasks.body.data || [];
  assert(taskRows.length >= 1, 'no production task to check');
  for (const t of taskRows) assert(/^\/api\/gallery\/file\/\d+\/line\?/.test(t.item_image_url), `task line ${t.item_image_url}`);
  assert((await getFile(taskRows[0].item_image_url)).status === 200, 'task line picture did not load');
});

// ---- Task 6: who may see, viewer stamp, view log ----

check('who may see: counter staff needs a clock-in (links stop at clock-out); manager does not; florist needs the owner tick', async () => {
  await setup();
  const cs = await makeUser('counter_staff', 10);
  const off = await api('GET', '/gallery/designs?limit=5', cs.token);
  assert(off.status === 403 && off.body.message === 'Clock in to see the gallery.', `not clocked in ${off.status} ${JSON.stringify(off.body)}`);
  assert((await api('GET', `/gallery/designs/${S.a.id}`, cs.token)).status === 403, 'detail open without clock-in');
  assert((await api('POST', '/gallery/share', cs.token, { design_ids: [S.a.id] })).status === 403, 'share without clock-in');
  await clockIn(cs);
  const on = await api('GET', `/gallery/designs/${S.a.id}`, cs.token);
  assert(on.status === 200, `clocked in ${on.status}`);
  const link = on.body.data.media[0].thumb_url;
  assert((await getFile(link)).status === 200, 'link did not load while clocked in');
  await clockOut(cs);
  const after = await getFile(link);
  assert(after.status === 403 && JSON.parse(after.buf.toString()).message === 'Clock in to see the gallery.', `link after clock-out ${after.status} ${after.buf.toString().slice(0, 120)}`);

  const mgr = await api('GET', `/gallery/designs/${S.a.id}`, S.manager.token);
  assert(mgr.status === 200, `manager without clock-in ${mgr.status}`);
  const mgrLink = mgr.body.data.media[0].display_url;
  assert((await getFile(mgrLink)).status === 200, 'manager link did not load');
  // The owner's ticks cover managers too.
  await setSetting('gallery_roles', 'counter_staff,employee');
  const mgrOff = await api('GET', `/gallery/designs/${S.a.id}`, S.manager.token);
  assert(mgrOff.status === 403 && mgrOff.body.message === "The owner hasn't turned on the gallery for your role.", `manager unticked ${mgrOff.status} ${JSON.stringify(mgrOff.body)}`);
  const mgrFileOff = await getFile(mgrLink);
  assert(mgrFileOff.status === 403, `manager link served after the untick ${mgrFileOff.status}`);
  await setSetting('gallery_roles', 'manager,counter_staff,employee');
  assert((await api('GET', '/gallery/designs?limit=5', S.manager.token)).status === 200, 'manager ticked again');
  assert((await getFile(mgrLink)).status === 200, 'manager link after the tick came back');

  await clockIn(S.florist);
  const fl = await api('GET', '/gallery/designs?limit=5', S.florist.token);
  assert(fl.status === 403 && fl.body.message === "The owner hasn't turned on the gallery for your role.", `florist default ${fl.status} ${JSON.stringify(fl.body)}`);
  await setSetting('gallery_roles', 'manager,counter_staff,employee,florist_staff');
  const fl2 = await api('GET', `/gallery/designs/${S.a.id}`, S.florist.token);
  assert(fl2.status === 200, `florist ticked ${fl2.status}`);
  const flLink = fl2.body.data.media[0].thumb_url;
  assert((await getFile(flLink)).status === 200, 'florist link did not load');
  await setSetting('gallery_roles', 'manager,counter_staff,employee');
  assert((await getFile(flLink)).status === 403, 'florist link still served after the tick was taken off');
  // Ticks only narrow: counter staff off -> refused even when clocked in.
  await setSetting('gallery_roles', 'manager,employee');
  const cs2 = await api('GET', '/gallery/designs?limit=5', S.staff.token);
  assert(cs2.status === 403 && cs2.body.message === "The owner hasn't turned on the gallery for your role.", `counter staff untick ${cs2.status}`);
  await setSetting('gallery_roles', 'manager,counter_staff,employee');
});

check('stamp: each person gets their own stamped copy, the same bytes all day; the owner gets the clean file', async () => {
  await setup();
  await clockIn(await makeUser('employee', 11).then((u) => { S.emp = u; return u; }));
  const urls = {};
  for (const who of ['staff', 'emp', 'manager', 'owner']) {
    const r = await api('GET', `/gallery/designs/${S.a.id}`, S[who].token);
    assert(r.status === 200, `${who} detail ${r.status}`);
    urls[who] = r.body.data.media[0].display_url;
  }
  const got = {};
  for (const who of Object.keys(urls)) {
    const f = await getFile(urls[who]);
    assert(f.status === 200, `${who} file ${f.status}`);
    got[who] = sha(f.buf);
  }
  assert(new Set([got.staff, got.emp, got.manager]).size === 3, 'two people got the same stamped bytes');
  for (const who of ['staff', 'emp', 'manager']) {
    assert(got[who] !== fileSha(S.ma.display_path) && got[who] !== fileSha(S.wma.wm_display_path), `${who} got an unstamped file`);
  }
  assert(got.manager === fileSha(await stampRel(S.ma, 'display', S.manager)), 'manager is not stamped');
  const again = await getFile((await api('GET', `/gallery/designs/${S.a.id}`, S.staff.token)).body.data.media[0].display_url);
  assert(sha(again.buf) === got.staff, 'second call the same day gave different bytes');
  assert(got.owner === fileSha(S.ma.display_path), 'owner display is not the clean file');
});

// Sampled pixels that differ clearly between two pictures of the same size.
async function pixelDiff(bufA, bufB) {
  const a = await sharp(bufA).raw().toBuffer();
  const b = await sharp(bufB).raw().toBuffer();
  let n = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i += 7) if (Math.abs(a[i] - b[i]) > 12) n++;
  return n;
}

check('watermark switch off: only the owner gets plain customer and share copies; staff customer view, staff share and the public link keep the logo', async () => {
  await setup();
  const db = await getDb();
  const cleanBuf = fs.readFileSync(path.join(UPLOADS, S.mb.display_path));
  await setSetting('gallery_watermark_on', '0');
  try {
    // Staff own view: logo and their stamp.
    const r = await api('GET', `/gallery/designs/${S.b.id}`, S.staff.token);
    const staffFile = await getFile(r.body.data.media[0].display_url);
    assert(staffFile.status === 200 && sha(staffFile.buf) === fileSha(await stampRel(S.mb, 'display', S.staff)), `staff ${staffFile.status}`);

    // Owner's Show customer: plain (the clean picture).
    const ocv = await api('POST', '/gallery/customer-view', S.owner.token, { design_ids: [S.b.id] });
    const ownerCust = await getFile(ocv.body.designs[0].media[0].display_url);
    assert(ownerCust.status === 200 && sha(ownerCust.buf) === sha(cleanBuf), 'owner customer copy is not plain with the switch off');

    // Staff Show customer: the logo copy.
    const scv = await api('POST', '/gallery/customer-view', S.staff.token, { design_ids: [S.b.id] });
    const staffCust = await getFile(scv.body.designs[0].media[0].display_url);
    const row = await mediaRow(S.b.id);
    const custDiff = await pixelDiff(cleanBuf, staffCust.buf);
    assert(staffCust.status === 200 && sha(staffCust.buf) === fileSha(row.wm_display_path), 'staff customer copy is not the logo copy');
    assert(row.wm_version === gm.watermarkVersion(gm.logoOn(await gm.watermarkSettings(db))), `wm copy version ${row.wm_version}`);
    assert(custDiff > 200, `staff customer copy carries no logo (${custDiff})`);
    const st = await getFile(scv.body.designs[0].media[0].thumb_url);
    assert(st.status === 200 && sha(st.buf) !== fileSha(S.mb.thumb_path), 'staff customer thumb is clean');

    // Staff share: logo. The owner then shares plain; the staff link still serves the logo copy.
    const ss = await api('POST', '/gallery/share', S.staff.token, { design_ids: [S.b.id] });
    assert(ss.status === 200 && ss.body.data.length === 1, `staff share ${ss.status}`);
    const staffShare1 = await getFile(ss.body.data[0].url);
    assert(staffShare1.status === 200, `staff share file ${staffShare1.status}`);
    const os_ = await api('POST', '/gallery/share', S.owner.token, { design_ids: [S.b.id] });
    const ownerShare = await getFile(os_.body.data[0].url);
    assert(ownerShare.status === 200, `owner share file ${ownerShare.status}`);
    const plainShareDiff = await pixelDiff(cleanBuf, ownerShare.buf);
    const staffShareDiff = await pixelDiff(cleanBuf, staffShare1.buf);
    assert(staffShareDiff > plainShareDiff + 200, `staff share carries no logo (staff ${staffShareDiff}, owner plain ${plainShareDiff})`);
    const staffShare2 = await getFile(ss.body.data[0].url);
    assert(staffShare2.status === 200 && (await pixelDiff(cleanBuf, staffShare2.buf)) > plainShareDiff + 200, 'staff share link served the owner plain copy');

    // Public link page file: logo.
    const token = crypto.randomBytes(24).toString('base64url');
    const link = await db.prepare('INSERT INTO gallery_links (token, title, created_by) VALUES (?, ?, ?) RETURNING id').get(token, 'Lock off test', S.staff.id);
    S.links.push(link.id);
    await db.prepare('INSERT INTO gallery_link_designs (link_id, design_id, sort_order) VALUES (?, ?, 0) RETURNING link_id').run(link.id, S.b.id);
    const page = await (await fetch(`${API_BASE}/gallery-public/${token}`)).json();
    const pub = await getFile(page.data.designs[0].display_url);
    assert(pub.status === 200 && sha(pub.buf) !== sha(cleanBuf) && (await pixelDiff(cleanBuf, pub.buf)) > 200, 'public link file carries no logo');
  } finally {
    await setSetting('gallery_watermark_on', S.settings.gallery_watermark_on == null ? '1' : S.settings.gallery_watermark_on);
  }
});

check('clock-in rule: an open clock-in from yesterday 22:00 shop time still opens the gallery; closed, or older than 24 hours, does not', async () => {
  await setup();
  const db = await getDb();
  const u = await makeUser('counter_staff', 13);
  const today = todayStr();
  const yday = new Date(localMidnightUtc(today, getTimezone()).getTime() - 2 * 60 * 60 * 1000); // yesterday 22:00 shop time
  // Run late in the shop evening, yesterday 22:00 is already past 24 hours: use 20 hours ago instead.
  const at = Date.now() - yday.getTime() < 23 * 60 * 60 * 1000 ? yday : new Date(Date.now() - 20 * 60 * 60 * 1000);
  const ydayStr = todayStr(new Date(at.getTime()));
  // Stored as the app stores it (UTC wall time, attendance.js insertClockIn).
  const ins = await db.prepare('INSERT INTO attendance (user_id, location_id, date, clock_in) VALUES (?, ?, ?, ?)').run(u.id, TEST_LOCATION_ID, ydayStr, at.toISOString());
  const open = await api('GET', '/gallery/designs?limit=5', u.token);
  assert(open.status === 200, `late-night open clock-in ${open.status} ${JSON.stringify(open.body).slice(0, 120)}`);
  await db.prepare('UPDATE attendance SET clock_out = ? WHERE id = ?').run(new Date().toISOString(), ins.lastInsertRowid);
  const closed = await api('GET', '/gallery/designs?limit=5', u.token);
  assert(closed.status === 403 && closed.body.message === 'Clock in to see the gallery.', `closed ${closed.status}`);
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
  await db.prepare('INSERT INTO attendance (user_id, location_id, date, clock_in) VALUES (?, ?, ?, ?)').run(u.id, TEST_LOCATION_ID, todayStr(old), old.toISOString());
  const stale = await api('GET', '/gallery/designs?limit=5', u.token);
  assert(stale.status === 403 && stale.body.message === 'Clock in to see the gallery.', `open but 25 hours old ${stale.status}`);
});

check('view log: two opens in 10 minutes give one open row; share, show customer and original are logged; owner reads it by design and by person; manager 403', async () => {
  await setup();
  const db = await getDb();
  const dev = `lockdev${tag}`;
  // A fresh person, so earlier checks' opens do not count.
  const v = await makeUser('counter_staff', 12);
  await clockIn(v);
  for (let i = 0; i < 2; i++) {
    const r = await fetch(`${API_BASE}/gallery/designs/${S.b.id}`, { headers: { Authorization: `Bearer ${v.token}`, 'X-Device-Id': dev } });
    assert(r.status === 200, `open ${r.status}`);
  }
  const opens = await db.prepare("SELECT * FROM gallery_view_log WHERE user_id = ? AND design_id = ? AND action = 'open'").all(v.id, S.b.id);
  assert(opens.length === 1 && opens[0].device_id === dev, `open rows ${JSON.stringify(opens)}`);
  assert((await api('POST', '/gallery/share', v.token, { design_ids: [S.b.id] })).status === 200, 'share');
  assert((await api('POST', '/gallery/customer-view', v.token, { design_ids: [S.b.id] })).status === 200, 'customer view');
  const od = await api('GET', `/gallery/designs/${S.b.id}`, S.owner.token);
  assert((await getFile(od.body.data.media[0].hq_url)).status === 200, 'owner original');
  const acts = (await db.prepare('SELECT action, user_id FROM gallery_view_log WHERE design_id = ? ORDER BY id').all(S.b.id)).map((x) => `${x.user_id === S.owner.id ? 'owner' : x.user_id === v.id ? 'v' : x.user_id}:${x.action}`);
  for (const want of ['v:open', 'v:share', 'v:show_customer', 'owner:open', 'owner:original']) assert(acts.includes(want), `missing ${want} in ${acts.join(',')}`);

  const byDesign = await api('GET', `/gallery/views?design_id=${S.b.id}`, S.owner.token);
  assert(byDesign.status === 200 && byDesign.body.data.length >= 5, `views by design ${byDesign.status} ${JSON.stringify(byDesign.body).slice(0, 200)}`);
  const top = byDesign.body.data[0];
  assert(top.action === 'original' && top.user_name === S.owner.name && top.design_code === S.b.code && top.created_at, `newest row ${JSON.stringify(top)}`);
  const share = byDesign.body.data.find((row) => row.action === 'share');
  assert(share && share.user_name === v.name, `share row ${JSON.stringify(share)}`);
  const byUser = await api('GET', `/gallery/views?user_id=${v.id}`, S.owner.token);
  assert(byUser.status === 200 && byUser.body.data.length >= 3 && byUser.body.data.every((row) => row.user_id === v.id), `views by person ${byUser.status}`);
  assert((await api('GET', '/gallery/views', S.owner.token)).status === 400, 'views with no filter');
  assert((await api('GET', `/gallery/views?design_id=${S.b.id}`, S.manager.token)).status === 403, 'manager read the view log');
  assert((await api('GET', `/gallery/views?design_id=${S.b.id}`, v.token)).status === 403, 'counter staff read the view log');
});

check('view log: making a customer link logs one link row per design', async () => {
  await setup();
  const db = await getDb();
  const dev = `linkdev${tag}`;
  const v = await makeUser('counter_staff', 14);
  await clockIn(v);
  const wa = await db.prepare("SELECT value FROM settings WHERE key = 'gallery_whatsapp_number'").get();
  try {
    if (!wa.value) await setSetting('gallery_whatsapp_number', '919876543210');
    const res = await fetch(`${API_BASE}/gallery/links`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${v.token}`, 'X-Device-Id': dev },
      body: JSON.stringify({ title: 'Lock link log', expires_days: 7, design_ids: [S.a.id, S.b.id, S.a.id] }),
    });
    const body = await res.json();
    assert(res.status === 201, `link ${res.status} ${JSON.stringify(body).slice(0, 160)}`);
    S.links.push(body.data.id);
    const rows = await db.prepare("SELECT design_id, device_id FROM gallery_view_log WHERE user_id = ? AND action = 'link' ORDER BY design_id").all(v.id);
    assert(rows.length === 2, `link rows ${JSON.stringify(rows)}`);
    assert(rows.map((r) => r.design_id).join(',') === [S.a.id, S.b.id].sort((x, y) => x - y).join(','), `designs ${JSON.stringify(rows)}`);
    assert(rows.every((r) => r.device_id === dev), 'device id kept');
    const byUser = await api('GET', `/gallery/views?user_id=${v.id}`, S.owner.token);
    assert(byUser.body.data.filter((r) => r.action === 'link').length === 2, 'owner reads the link rows');
  } finally {
    await setSetting('gallery_whatsapp_number', wa.value);
  }
});

check('view log: the app reports a screenshot (any gallery role, own device id); only screenshot is accepted; someone off the gallery is refused', async () => {
  await setup();
  const db = await getDb();
  const dev = `shotdev${tag}`;
  const v = await makeUser('counter_staff', 13);
  await clockIn(v);
  const post = (token, body, extra = {}) => fetch(`${API_BASE}/gallery/views`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Device-Id': dev, ...extra },
    body: JSON.stringify(body),
  });
  const ok = await post(v.token, { design_id: S.b.id, action: 'screenshot' });
  assert(ok.status === 200, `screenshot ${ok.status}`);
  const rows = await db.prepare("SELECT * FROM gallery_view_log WHERE user_id = ? AND design_id = ? AND action = 'screenshot'").all(v.id, S.b.id);
  assert(rows.length === 1 && rows[0].device_id === dev, `screenshot rows ${JSON.stringify(rows)}`);
  // Two screenshots are two rows (no 10-minute folding like opens).
  assert((await post(v.token, { design_id: S.b.id, action: 'screenshot' })).status === 200, 'second screenshot');
  const again = await db.prepare("SELECT COUNT(*)::int AS n FROM gallery_view_log WHERE user_id = ? AND action = 'screenshot'").get(v.id);
  assert(again.n === 2, `screenshot count ${again.n}`);
  assert((await post(S.manager.token, { design_id: S.b.id, action: 'screenshot' })).status === 200, 'manager screenshot');
  for (const action of ['open', 'share', 'original', 'show_customer', 'nope']) {
    assert((await post(v.token, { design_id: S.b.id, action })).status === 400, `action ${action} accepted`);
  }
  assert((await post(v.token, { design_id: 0, action: 'screenshot' })).status === 400, 'no design');
  assert((await post(v.token, { design_id: 2147483000, action: 'screenshot' })).status === 404, 'missing design');
  // An archived design is hidden from counter staff, so they cannot log
  // against it; the manager (who may open archived designs) still can.
  await db.prepare('UPDATE gallery_designs SET archived_at = NOW() WHERE id = ?').run(S.b.id);
  try {
    assert((await post(v.token, { design_id: S.b.id, action: 'screenshot' })).status === 404, 'counter staff logged on an archived design');
    assert((await post(S.manager.token, { design_id: S.b.id, action: 'screenshot' })).status === 200, 'manager screenshot on archived design');
  } finally {
    await db.prepare('UPDATE gallery_designs SET archived_at = NULL WHERE id = ?').run(S.b.id);
  }
  assert((await post(S.rider.token, { design_id: S.b.id, action: 'screenshot' })).status === 403, 'rider logged a screenshot');
  await clockOut(v);
  assert((await post(v.token, { design_id: S.b.id, action: 'screenshot' })).status === 403, 'clocked out staff logged a screenshot');
  const owner = await api('GET', `/gallery/views?design_id=${S.b.id}`, S.owner.token);
  assert(owner.body.data.some((row) => row.action === 'screenshot' && row.user_id === v.id), 'owner does not see the screenshot');
});

check('order line responses are signed: convert type and edit sale', async () => {
  await setup();
  assert(S.lineSaleId, 'line sale check did not run');
  const conv = await api('PUT', `/sales/${S.lineSaleId}/convert-type`, S.owner.token, {
    new_order_type: 'delivery', delivery_address: '2 Lock Lane', receiver_name: 'Lock R', receiver_phone: '9998887772',
  });
  assert(conv.status === 200, `convert ${conv.status} ${JSON.stringify(conv.body).slice(0, 200)}`);
  assert(/^\/api\/gallery\/file\/\d+\/line\?/.test(conv.body.data.items[0].image_url), `convert line ${conv.body.data.items[0].image_url}`);
  assert(!JSON.stringify(conv.body).includes('/uploads/gallery'), 'a clean gallery address leaked');
  const ed = await api('PUT', `/sales/${S.lineSaleId}`, S.owner.token, { notes: 'lock edit' });
  // Edit Sale refuses any sale once Test Loc has a closed register for the day
  // (other suites open and close registers there). Then the edit cannot be checked.
  if (ed.status === 400 && /cash register for that day is already closed/.test(ed.body.message || '')) {
    console.log('   (note: Edit Sale not checked: a closed register exists at Test Loc today)');
    return;
  }
  assert(ed.status === 200, `edit ${ed.status} ${JSON.stringify(ed.body).slice(0, 200)}`);
  assert(/^\/api\/gallery\/file\/\d+\/line\?/.test(ed.body.data.items[0].image_url), `edit line ${ed.body.data.items[0].image_url}`);
  assert(!JSON.stringify(ed.body).includes('/uploads/gallery'), 'a clean gallery address leaked');
});

check('file route: path size wins over a size in the query; owner-file kind=constructor is 403, not a crash', async () => {
  await setup();
  const r = await api('GET', `/gallery/designs/${S.a.id}`, S.staff.token);
  const u = r.body.data.media[0].display_url;
  const f = await getFile(`${u}&size=original&mediaId=${S.mb.id}`);
  assert(f.status === 200 && sha(f.buf) === fileSha(await stampRel(S.ma, 'display', S.staff)), `query override ${f.status}`);
  const exp = Date.now() + 60000;
  const c = await getFile(`/api/gallery/owner-file/${S.owner.id}/${exp}/${'0'.repeat(32)}/constructor/x`);
  assert(c.status === 403, `constructor ${c.status}`);
});

// ---- Task 7: watermarked videos ----
const ffmpegPath = require('ffmpeg-static');
const { execFileSync } = require('child_process');
const os = require('os');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const V = { ready: false, tmp: null };

function testVideo(seed) {
  if (!V.tmp) V.tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-video-'));
  const out = path.join(V.tmp, `v${seed}.mp4`);
  execFileSync(ffmpegPath, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=2:size=640x360:rate=25',
    '-pix_fmt', 'yuv420p', '-metadata', `title=lock${tag}-${seed}`, out]);
  return fs.readFileSync(out);
}

async function uploadVideo(token, seed) {
  const fd = new FormData();
  fd.append('file', new Blob([testVideo(seed)], { type: 'video/mp4' }), 'v.mp4');
  const res = await fetch(`${API_BASE}/gallery/upload`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: fd });
  const body = await res.json();
  assert(res.status === 201, `video upload ${res.status} ${JSON.stringify(body)}`);
  S.designs.push(body.data.design.id);
  return body.data.design;
}

async function waitForCopy(designId) {
  for (let i = 0; i < 150; i += 1) {
    const m = await mediaRow(designId);
    if (m.wm_video_path && fs.existsSync(path.join(UPLOADS, m.wm_video_path))) return m;
    await sleep(200);
  }
  throw new Error('no watermarked video copy after 30 s');
}

// Pixels of one frame that differ clearly between two videos.
async function frameDiff(relA, relB) {
  const frame = async (rel, name) => {
    const out = path.join(V.tmp, name);
    execFileSync(ffmpegPath, ['-y', '-loglevel', 'error', '-ss', '1', '-i', path.join(UPLOADS, rel), '-frames:v', '1', out]);
    return sharp(out).removeAlpha().raw().toBuffer();
  };
  const a = await frame(relA, 'fa.png');
  const b = await frame(relB, 'fb.png');
  assert(a.length === b.length, `frame sizes differ ${a.length}/${b.length}`);
  let n = 0;
  for (let i = 0; i < a.length; i += 3) if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 45) n += 1;
  return n;
}

async function videoSetup() {
  await setup();
  if (V.ready) return;
  V.d = await uploadVideo(S.staff.token, 1);
  V.m = await waitForCopy(V.d.id);
  const db = await getDb();
  V.token = crypto.randomBytes(24).toString('base64url');
  const link = await db.prepare('INSERT INTO gallery_links (token, title, created_by) VALUES (?, ?, ?) RETURNING id').get(V.token, 'Lock video', S.staff.id);
  S.links.push(link.id);
  await db.prepare('INSERT INTO gallery_link_designs (link_id, design_id, sort_order) VALUES (?, ?, 0) RETURNING link_id').run(link.id, V.d.id);
  V.ready = true;
}

const detailMedia = async (user) => (await api('GET', `/gallery/designs/${V.d.id}`, user.token)).body.data.media[0];
const publicMedia = async () => (await (await fetch(`${API_BASE}/gallery-public/${V.token}`)).json()).data.designs[0].media[0];
const shareVideo = async (user) => (await api('POST', '/gallery/share', user.token, { design_ids: [V.d.id] })).body;
const customerMedia = async (user) => (await api('POST', '/gallery/customer-view', user.token, { design_ids: [V.d.id] })).body.designs[0].media[0];
async function servesFile(u, rel, who) {
  const f = await getFile(u);
  assert(f.status === 200 && sha(f.buf) === fileSha(rel), `${who}: ${f.status} is not ${rel === V.m.video_path ? 'the clean video' : 'the watermarked video'}`);
}

check('video: after upload a watermarked copy exists and its picture differs from the clean one', async () => {
  await videoSetup();
  assert(V.m.wm_video_version === gm.watermarkVersion(gm.logoOn(await gm.watermarkSettings(await getDb()))), `version ${V.m.wm_video_version}`);
  assert(fileSha(V.m.wm_video_path) !== fileSha(V.m.video_path), 'same bytes as the clean video');
  const n = await frameDiff(V.m.video_path, V.m.wm_video_path);
  assert(n > 500, `only ${n} pixels differ`);
});

check('video: staff, manager and the public link get the watermarked file; the switch only changes what the owner shows or sends a customer', async () => {
  await videoSetup();
  for (const on of ['1', '0']) {
    await setSetting('gallery_watermark_on', on);
    try {
      for (const who of [S.staff, S.manager]) {
        await servesFile((await detailMedia(who)).video_url, V.m.wm_video_path, `${who.role} detail ${on}`);
        await servesFile((await customerMedia(who)).video_url, V.m.wm_video_path, `${who.role} show customer ${on}`);
        const s = await shareVideo(who);
        assert(s.data.length === 1 && s.data[0].kind === 'video', `share ${JSON.stringify(s).slice(0, 200)}`);
        await servesFile(s.data[0].url, V.m.wm_video_path, `${who.role} share ${on}`);
      }
      const p = await publicMedia();
      assert(!p.video_unavailable, 'public says unavailable');
      await servesFile(p.video_url, V.m.wm_video_path, `public ${on}`);
      // In the app the owner always sees the clean video; what the owner
      // shows or sends to a customer follows the switch.
      await servesFile((await detailMedia(S.owner)).video_url, V.m.video_path, `owner detail ${on}`);
      const forCustomer = on === '1' ? V.m.wm_video_path : V.m.video_path;
      await servesFile((await customerMedia(S.owner)).video_url, forCustomer, `owner show customer ${on}`);
      await servesFile((await shareVideo(S.owner)).data[0].url, forCustomer, `owner share ${on}`);
    } finally {
      await setSetting('gallery_watermark_on', S.settings.gallery_watermark_on);
    }
  }
});

check('video: with no watermarked copy it is unavailable (never the clean file), and is rebuilt later', async () => {
  await videoSetup();
  const db = await getDb();
  const staffUrl = (await detailMedia(S.staff)).video_url;
  const pubUrl = (await publicMedia()).video_url;
  // No copy, and nothing to make one from, so it cannot be rebuilt yet.
  gm.removeFiles([(await mediaRow(V.d.id)).wm_video_path]);
  await db.prepare('UPDATE gallery_media SET wm_video_path = NULL, wm_video_version = NULL, video_path = ? WHERE id = ?').run('gallery/nope.mp4', V.m.id);
  try {
    for (const [who, m] of [['detail', await detailMedia(S.staff)], ['customer', await customerMedia(S.staff)], ['public', await publicMedia()]]) {
      assert(m.kind === 'video' && m.video_url === null && m.video_unavailable === true, `${who} ${JSON.stringify(m)}`);
      assert(m.thumb_url && m.display_url, `${who} lost the poster`);
    }
    const s = await shareVideo(S.staff);
    assert(s.data.length === 0 && s.video_unavailable === true, `share ${JSON.stringify(s)}`);
    await setSetting('gallery_watermark_on', '1');
    const oc = await customerMedia(S.owner);
    assert(oc.video_url === null && oc.video_unavailable === true, `owner show customer ${JSON.stringify(oc)}`);
    const os2 = await shareVideo(S.owner);
    assert(os2.data.length === 0 && os2.video_unavailable === true, `owner share ${JSON.stringify(os2)}`);
    await setSetting('gallery_watermark_on', S.settings.gallery_watermark_on);
    for (const [who, u] of [['staff', staffUrl], ['public', pubUrl]]) {
      const f = await getFile(u);
      assert(f.status === 404, `${who} file ${f.status}`);
    }
  } finally {
    await db.prepare('UPDATE gallery_media SET video_path = ? WHERE id = ?').run(V.m.video_path, V.m.id);
  }
  // Asking again queues a rebuild.
  await detailMedia(S.staff);
  V.m = await waitForCopy(V.d.id);
  await servesFile(pubUrl, V.m.wm_video_path, 'public after rebuild');
});

check('video: the background backfill makes missing copies, and delete for good removes them', async () => {
  await videoSetup();
  const db = await getDb();
  const d = await uploadVideo(S.staff.token, 2);
  const first = await waitForCopy(d.id);
  await db.prepare('UPDATE gallery_media SET wm_video_path = NULL, wm_video_version = NULL WHERE id = ?').run(first.id);
  gm.removeFiles([first.wm_video_path]);
  await gm.backfillWatermarks(db);
  const m = await mediaRow(d.id);
  assert(m.wm_video_path && fs.existsSync(path.join(UPLOADS, m.wm_video_path)), 'backfill made no copy');
  const usedBefore = (await gm.galleryDiskUsage()).bytes;
  const size = fs.statSync(path.join(UPLOADS, m.wm_video_path)).size;
  const allow = path.join(UPLOADS, '.backup-allow-deletes');
  const allowWas = fs.existsSync(allow) ? fs.readFileSync(allow, 'utf8') : null;
  try {
    assert((await api('POST', '/gallery/designs/bulk', S.owner.token, { design_ids: [d.id], archive: true })).status === 200, 'archive');
    const gone = await api('POST', '/gallery/designs/delete-forever', S.owner.token, { design_ids: [d.id] });
    assert(gone.status === 200, `delete for good ${gone.status}`);
    assert(!fs.existsSync(path.join(UPLOADS, m.wm_video_path)), 'watermarked video left on disk');
    assert((await gm.galleryDiskUsage()).bytes <= usedBefore - size, 'disk figure did not count the copy');
  } finally {
    if (allowWas === null) fs.rmSync(allow, { force: true }); else fs.writeFileSync(allow, allowWas);
  }
});

h.run({
  cleanup: async () => {
    const db = await getDb();
    for (const id of S.sales) {
      await db.prepare('DELETE FROM production_tasks WHERE sale_id = ?').run(id).catch(() => {});
      await db.prepare('DELETE FROM delivery_load_checks WHERE delivery_id IN (SELECT id FROM deliveries WHERE sale_id = ?)').run(id).catch(() => {});
      await db.prepare('DELETE FROM deliveries WHERE sale_id = ?').run(id).catch(() => {});
      await db.prepare('DELETE FROM sale_items WHERE sale_id = ?').run(id).catch(() => {});
      await db.prepare('DELETE FROM sales WHERE id = ?').run(id).catch(() => {});
    }
    for (const id of S.links) await db.prepare('DELETE FROM gallery_links WHERE id = ?').run(id);
    for (const id of S.designs) {
      const media = await db.prepare('SELECT hq_path, display_path, thumb_path, poster_path, video_path, share_path, wm_thumb_path, wm_display_path, wm_video_path FROM gallery_media WHERE design_id = ?').all(id);
      for (const m of media) gm.removeFiles(Object.values(m));
      await db.prepare('DELETE FROM gallery_designs WHERE id = ?').run(id);
    }
    if (S.settings) {
      for (const [k, v] of Object.entries(S.settings)) await setSetting(k, v);
    }
    for (const id of S.users) {
      await db.prepare('DELETE FROM attendance WHERE user_id = ?').run(id).catch(() => {});
      await db.prepare('DELETE FROM gallery_view_log WHERE user_id = ?').run(id).catch(() => {});
      fs.rmSync(path.join(UPLOADS, gm.STAMP_DIR, String(id)), { recursive: true, force: true });
    }
    for (const id of S.designs) await db.prepare('DELETE FROM gallery_view_log WHERE design_id = ?').run(id).catch(() => {});
    if (S.owner) fs.rmSync(path.join(UPLOADS, gm.STAMP_DIR, String(S.owner.id)), { recursive: true, force: true });
    for (const id of S.users) await db.prepare('DELETE FROM users WHERE id = ?').run(id).catch(() => {});
    if (V.tmp) fs.rmSync(V.tmp, { recursive: true, force: true });
    for (const rel of S.files) fs.rmSync(path.join(UPLOADS, rel), { force: true });
  },
});
