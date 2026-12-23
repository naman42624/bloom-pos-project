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
const { generateSlipToken } = require('../utils/slip-token');

const { check, assert, getDb, api, TEST_LOCATION_ID } = h;
const API_BASE = process.env.API_BASE_URL || 'http://localhost:3001/api';
const ORIGIN = API_BASE.replace(/\/api\/?$/, '');
const UPLOADS = path.join(__dirname, '..', 'uploads');
const tag = Date.now() % 100000;

const S = { ready: false, users: [], designs: [], sales: [], links: [], files: [] };
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const fileSha = (rel) => sha(fs.readFileSync(path.join(UPLOADS, rel)));

async function makeUser(role, n) {
  const db = await getDb();
  const phone = `97${String(tag).padStart(5, '0')}${String(n).padStart(3, '0')}`;
  const r = await db.prepare("INSERT INTO users (name, phone, password, role) VALUES (?, ?, 'x', ?)").run(`Lock ${role}`, phone, role);
  S.users.push(r.lastInsertRowid);
  return { id: r.lastInsertRowid, role, token: jwt.sign({ id: r.lastInsertRowid }, process.env.JWT_SECRET) };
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
  S.owner = await h.loginOwner();
  S.staff = await makeUser('counter_staff', 1);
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
  assert(sha(d.buf) === fileSha(S.wma.wm_display_path) && sha(d.buf) !== fileSha(S.ma.display_path), 'staff display is not the watermarked copy');
  const t = await getFile(m.thumb_url);
  assert(t.status === 200 && sha(t.buf) === fileSha(S.wma.wm_thumb_path), 'staff thumb is not the watermarked copy');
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
  const stored = await (await getDb()).prepare('SELECT image_url FROM sale_items WHERE sale_id = ?').get(saleId);
  assert(stored.image_url === `/uploads/${S.ma.display_path}`, `stored ${stored.image_url}`);

  const asStaff = await api('GET', `/sales/${saleId}`, S.staff.token);
  const u = asStaff.body.data.items[0].image_url;
  assert(/^\/api\/gallery\/file\/\d+\/line\?/.test(u), `staff line ${u}`);
  const f = await getFile(u);
  assert(f.status === 200 && sha(f.buf) === fileSha(S.wma.wm_display_path), 'staff line picture is not watermarked');

  const list = await api('GET', `/sales?search=${encodeURIComponent(r.body.data.sale_number || '')}&limit=50`, S.staff.token);
  const hit = ((list.body.data && list.body.data.sales) || []).find((x) => x.id === saleId);
  assert(hit, `sale not in the list ${list.status}`);
  assert(/^\/api\/gallery\/file\//.test(hit.items[0].item_image_url), `list line ${hit.items[0].item_image_url}`);

  const rider = await api('GET', `/sales/${saleId}`, S.rider.token);
  assert(rider.status === 200, `rider sale ${rider.status}`);
  const rf = await getFile(rider.body.data.items[0].image_url);
  assert(rf.status === 200 && sha(rf.buf) === fileSha(S.wma.wm_display_path), 'rider line picture not served watermarked');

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
  assert(f.status === 200 && sha(f.buf) === fileSha(S.wma.wm_display_path), 'delivery line picture is not watermarked');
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
      const media = await db.prepare('SELECT hq_path, display_path, thumb_path, poster_path, video_path, share_path, wm_thumb_path, wm_display_path FROM gallery_media WHERE design_id = ?').all(id);
      for (const m of media) gm.removeFiles(Object.values(m));
      await db.prepare('DELETE FROM gallery_designs WHERE id = ?').run(id);
    }
    for (const id of S.users) await db.prepare('DELETE FROM users WHERE id = ?').run(id).catch(() => {});
    for (const rel of S.files) fs.rmSync(path.join(UPLOADS, rel), { force: true });
  },
});
