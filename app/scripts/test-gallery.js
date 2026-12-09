// Plain-node tests for src/utils/gallery.js. Run: node scripts/test-gallery.js
const assert = require('assert');
const path = require('path');
const Module = require('module');
const babel = require('@babel/core');

function loadModule(file) {
  const { code } = babel.transformFileSync(file, { presets: ['babel-preset-expo'], babelrc: false, configFile: false });
  const m = new Module(file, module);
  m.filename = file;
  m.paths = Module._nodeModulePaths(path.dirname(file));
  m._compile(code, file);
  return m.exports;
}

const g = loadModule(path.join(__dirname, '../src/utils/gallery.js'));
const q = loadModule(path.join(__dirname, '../src/utils/uploadQueue.js'));
const tests = [];
const test = (n, f) => tests.push({ n, f });

test('role lists match the server', () => {
  assert.deepStrictEqual(g.GALLERY_ROLES.BROWSE, ['owner', 'manager', 'employee', 'counter_staff', 'florist_staff']);
  assert.deepStrictEqual(g.GALLERY_ROLES.SELL, ['owner', 'manager', 'employee', 'counter_staff']);
  assert.deepStrictEqual(g.GALLERY_ROLES.EDIT, ['owner', 'manager']);
});
test('askPriceUrl keeps digits only and encodes the apostrophe message', () => {
  const u = g.askPriceUrl('+91 98765-43210', 'TR-142');
  assert.ok(u.startsWith('https://wa.me/919876543210?text='));
  const text = decodeURIComponent(u.split('?text=')[1]);
  assert.strictEqual(text, "Hi, what's the price for TR-142?");
  assert.ok(!/\s/.test(u));
});
test('uploadSummary exact copy and zero parts left out', () => {
  assert.strictEqual(g.uploadSummary({ added: 46, duplicate: 2, failed: 1 }),
    '✓ 46 added · ⟲ 2 already in gallery (skipped) · ✗ 1 failed — Retry');
  assert.strictEqual(g.uploadSummary({ added: 3 }), '✓ 3 added');
  assert.strictEqual(g.uploadSummary({ duplicate: 2 }), '⟲ 2 already in gallery (skipped)');
});
test('formatPriceGuide four cases', () => {
  assert.strictEqual(g.formatPriceGuide({ min: 1200, max: 1800 }), '₹1,200 – ₹1,800');
  assert.strictEqual(g.formatPriceGuide({ min: 1200, max: null }), 'From ₹1,200');
  assert.strictEqual(g.formatPriceGuide({ min: null, max: 1800 }), 'Up to ₹1,800');
  assert.strictEqual(g.formatPriceGuide({ min: null, max: null }), '');
});
test('toggleSelection adds and removes without mutating', () => {
  const a = new Set([1]);
  const b = g.toggleSelection(a, 2);
  assert.deepStrictEqual([...b].sort(), [1, 2]);
  assert.deepStrictEqual([...a], [1]);
  const c = g.toggleSelection(b, 1);
  assert.deepStrictEqual([...c], [2]);
});
test('mediaUrl joins an origin and leaves full urls alone', () => {
  assert.strictEqual(g.mediaUrl('/uploads/a.jpg', 'https://x.test'), 'https://x.test/uploads/a.jpg');
  assert.strictEqual(g.mediaUrl('https://y.test/a.jpg', 'https://x.test'), 'https://y.test/a.jpg');
  assert.strictEqual(g.mediaUrl(null, 'https://x.test'), null);
});

test('galleryTokenFromPath matches 32 chars, with or without a trailing slash, and nothing else', () => {
  const t = 'abcDEF123_-abcDEF123_-abcDEF1234';
  assert.strictEqual(t.length, 32);
  assert.strictEqual(g.galleryTokenFromPath('/g/' + t), t);
  assert.strictEqual(g.galleryTokenFromPath('/g/' + t + '/'), t);
  assert.strictEqual(g.galleryTokenFromPath('/g/' + t.slice(1)), null);
  assert.strictEqual(g.galleryTokenFromPath('/g/' + t + 'x'), null);
  assert.strictEqual(g.galleryTokenFromPath('/p/' + t), null);
  assert.strictEqual(g.galleryTokenFromPath(null), null);
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const asyncTests = [];
const atest = (n, f) => asyncTests.push({ n, f });
const mkFiles = (n) => Array.from({ length: n }, (_, i) => ({ name: `f${i}.jpg` }));

atest('runUploadQueue never runs more than 3 at once and counts add up', async () => {
  let live = 0; let peak = 0;
  const uploadOne = async (f) => {
    live++; peak = Math.max(peak, live);
    await sleep(10);
    live--;
    const i = Number(f.name.slice(1, -4));
    if (i % 5 === 4) throw new Error('bad');
    return i % 3 === 0 ? 'duplicate' : 'added';
  };
  const seen = [];
  const r = await q.runUploadQueue(mkFiles(12), uploadOne, { onChange: (i, st) => seen.push(st) });
  assert.strictEqual(peak, 3);
  assert.strictEqual(r.added + r.duplicate + r.failed, 12);
  assert.strictEqual(r.failed, 2);
  assert.strictEqual(r.results.length, 12);
  assert.ok(seen.includes('waiting') || seen.includes('uploading'));
  assert.ok(r.results.filter((x) => x.status === 'failed').every((x) => x.message === 'bad'));
});
atest('retryFailed re-runs only the failed files', async () => {
  const calls = [];
  const first = await q.runUploadQueue(mkFiles(5), async (f) => { if (f.name === 'f1.jpg' || f.name === 'f3.jpg') throw new Error('x'); return 'added'; });
  assert.strictEqual(first.failed, 2);
  const r2 = await q.retryFailed(first.results, async (f) => { calls.push(f.name); return 'added'; });
  assert.deepStrictEqual(calls.sort(), ['f1.jpg', 'f3.jpg']);
  assert.strictEqual(r2.failed, 0);
  assert.strictEqual(r2.added, 5);
  assert.strictEqual(r2.results.length, 5);
});
atest('an empty list resolves with zero counts', async () => {
  const r = await q.runUploadQueue([], async () => 'added');
  assert.deepStrictEqual([r.added, r.duplicate, r.failed], [0, 0, 0]);
});

test('shouldBlockLeave blocks only while running and not already leaving', () => {
  assert.strictEqual(q.shouldBlockLeave({ running: true, leaving: false }), true);
  assert.strictEqual(q.shouldBlockLeave({ running: true, leaving: true }), false);
  assert.strictEqual(q.shouldBlockLeave({ running: false, leaving: false }), false);
});

const sh = loadModule(path.join(__dirname, '../src/utils/galleryShare.js'));
const shareItems = [
  { code: 'TR-1', kind: 'photo', url: 'http://x/a.jpg', filename: 'TR-1.jpg', mime: 'image/jpeg' },
  { code: 'BL-2', kind: 'photo', url: 'http://x/b.jpg', filename: 'BL-2.jpg', mime: 'image/jpeg' },
  { code: 'CR-3', kind: 'video', url: 'http://x/c.mp4', filename: 'CR-3.mp4', mime: 'video/mp4' },
];
const fakeFetch = async (it) => ({ name: it.filename, from: it.url });
atest('web: canShare true makes one share call holding every file', async () => {
  const calls = []; const dl = [];
  const nav = { canShare: () => true, share: async (a) => { calls.push(a); } };
  const r = await sh.shareDesigns(shareItems, { platform: 'web', nav, fetchFile: fakeFetch, download: (f) => dl.push(f) });
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].files.length, 3);
  assert.strictEqual(dl.length, 0);
  assert.deepStrictEqual([r.shared, r.downloaded], [3, 0]);
});
atest('web: canShare false downloads each file and never shares', async () => {
  const dl = []; let shared = 0;
  const nav = { canShare: () => false, share: async () => { shared++; } };
  const r = await sh.shareDesigns(shareItems, { platform: 'web', nav, fetchFile: fakeFetch, download: (f) => dl.push(f) });
  assert.strictEqual(shared, 0);
  assert.strictEqual(dl.length, 3);
  assert.deepStrictEqual([r.shared, r.downloaded], [0, 3]);
});
atest('web: no navigator.share at all downloads', async () => {
  const dl = [];
  const r = await sh.shareDesigns(shareItems, { platform: 'web', nav: {}, fetchFile: fakeFetch, download: (f) => dl.push(f) });
  assert.strictEqual(dl.length, 3);
  assert.strictEqual(r.downloaded, 3);
});
atest('web: cancelling the share sheet (AbortError) is quiet', async () => {
  const nav = { canShare: () => true, share: async () => { const e = new Error('x'); e.name = 'AbortError'; throw e; } };
  const r = await sh.shareDesigns(shareItems, { platform: 'web', nav, fetchFile: fakeFetch, download: () => {} });
  assert.deepStrictEqual([r.shared, r.downloaded, r.cancelled], [0, 0, true]);
});
atest('web: NotAllowedError falls back to downloading the fetched files', async () => {
  const dl = [];
  const nav = { canShare: () => true, share: async () => { const e = new Error('raw browser words'); e.name = 'NotAllowedError'; throw e; } };
  const r = await sh.shareDesigns(shareItems, { platform: 'web', nav, fetchFile: fakeFetch, download: (f) => dl.push(f) });
  assert.strictEqual(dl.length, 3);
  assert.deepStrictEqual([r.shared, r.downloaded, r.fellBack, r.cancelled], [0, 3, true, false]);
});
atest('web: any other share error also falls back to download', async () => {
  const dl = [];
  const nav = { canShare: () => true, share: async () => { throw new Error('boom'); } };
  const r = await sh.shareDesigns(shareItems, { platform: 'web', nav, fetchFile: fakeFetch, download: (f) => dl.push(f) });
  assert.strictEqual(r.fellBack, true);
  assert.strictEqual(dl.length, 3);
});
test('sendPrepared calls navigator.share synchronously (keeps the tap)', () => {
  let called = false;
  const nav = { canShare: () => true, share: () => { called = true; return Promise.resolve(); } };
  sh.sendPrepared([{}], [{}], { nav, download: () => {} });
  assert.strictEqual(called, true);
});
atest('prepareShare fetches every file once', async () => {
  const files = await sh.prepareShare(shareItems, { fetchFile: fakeFetch });
  assert.strictEqual(files.length, 3);
});
atest('native: one share call per item, with progress', async () => {
  const calls = []; const prog = [];
  const r = await sh.shareDesigns(shareItems, { platform: 'ios', share: async (it) => { calls.push(it.code); }, onProgress: (i, n) => prog.push([i, n]) });
  assert.deepStrictEqual(calls, ['TR-1', 'BL-2', 'CR-3']);
  assert.deepStrictEqual(prog, [[1, 3], [2, 3], [3, 3]]);
  assert.strictEqual(r.shared, 3);
});
atest('native: cancelling stops the rest quietly', async () => {
  const calls = [];
  const r = await sh.shareDesigns(shareItems, { platform: 'android', share: async (it) => { calls.push(it.code); if (calls.length === 2) { const e = new Error('c'); e.name = 'AbortError'; throw e; } } });
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(r.cancelled, true);
  assert.strictEqual(r.shared, 1);
});

const gl = loadModule(path.join(__dirname, '../src/utils/galleryLinks.js'));
test('endsLabel covers never, date, ended and switched off', () => {
  const now = new Date('2026-12-08T10:00:00Z');
  assert.strictEqual(gl.endsLabel({ expires_at: null, disabled_at: null }, now), 'Never ends');
  assert.strictEqual(gl.endsLabel({ expires_at: '2026-12-01T00:00:00Z' }, now), 'Ended');
  assert.strictEqual(gl.endsLabel({ expires_at: '2026-12-08T10:00:00Z' }, now), 'Ended');
  assert.strictEqual(gl.endsLabel({ expires_at: '2027-01-12T12:00:00Z' }, now), 'Ends 12 Jan');
  assert.strictEqual(gl.endsLabel({ expires_at: null, disabled_at: '2026-12-02T00:00:00Z' }, now), 'Switched off');
  assert.strictEqual(gl.linkIsActive({ expires_at: null }, now), true);
  assert.strictEqual(gl.linkIsActive({ expires_at: '2026-12-01T00:00:00Z' }, now), false);
  assert.strictEqual(gl.linkIsActive({ disabled_at: 'x' }, now), false);
});
test('titleFromView and whatsappLinkUrl', () => {
  assert.strictEqual(gl.titleFromView('Tray', ['Red', 'Wedding'], 9), 'Tray Red Wedding');
  assert.strictEqual(gl.titleFromView(undefined, [], 9), '9 designs');
  assert.strictEqual(gl.whatsappLinkUrl('https://a.b/g/x'), 'https://wa.me/?text=https%3A%2F%2Fa.b%2Fg%2Fx');
});
atest('buildShowItems returns only code, kind, url, poster (no price leaks)', async () => {
  const rows = [
    { id: 1, code: 'TR-1', price_min: 500, cover: { kind: 'photo', thumb_url: '/t.jpg', display_url: '/d.jpg' } },
    { id: 2, code: 'CR-2', cover: { kind: 'video', display_url: '/p.jpg' } },
    { id: 3, code: 'OT-3', cover: null },
  ];
  const api = { galleryDesign: async () => ({ data: { price: { min: 1 }, media: [{ kind: 'video', video_url: '/v.mp4', poster_url: '/p2.jpg' }] } }) };
  const r = await sh.buildShowItems(api, rows);
  assert.deepStrictEqual(r, [
    { code: 'TR-1', kind: 'photo', url: '/d.jpg', poster: null },
    { code: 'CR-2', kind: 'video', url: '/v.mp4', poster: '/p2.jpg' },
  ]);
  assert.ok(!JSON.stringify(r).includes('price'));
});

const gline = loadModule(path.join(__dirname, '../src/utils/galleryLine.js'));
const sal = loadModule(path.join(__dirname, '../src/utils/scanAddLine.js'));
test('galleryLine names the line, leaves the price empty and keeps the id', () => {
  const l = gline.galleryLine(sal.blankLine, { id: 7, code: 'TR-142', type_name: 'Tray' });
  assert.strictEqual(l.name, 'Tray TR-142');
  assert.strictEqual(l.price, '');
  assert.strictEqual(l.gallery_design_id, 7);
  assert.strictEqual(l.quantity, '1');
  assert.ok(!sal.isBlankLine(l));
});
test('a draft round trip keeps gallery_design_id', () => {
  const l = gline.galleryLine(sal.blankLine, { id: 7, code: 'TR-142', type_name: 'Tray' });
  const saved = [{ ...l, pendingAttachments: [] }].map(({ pendingAttachments, ...rest }) => rest);
  assert.strictEqual(JSON.parse(JSON.stringify(saved))[0].gallery_design_id, 7);
});
test('galleryLine without a type name is just the code', () => {
  assert.strictEqual(gline.galleryLine(sal.blankLine, { id: 1, code: 'OT-1' }).name, 'OT-1');
});

// ---- final review fixes ----
test('emptyCopy: uploaders are told to tap Upload, others are not', () => {
  assert.strictEqual(g.emptyCopy(true), 'No designs yet. Tap Upload to add photos.');
  assert.strictEqual(g.emptyCopy(false), 'No designs yet.');
});
test('viewLinkHint: over 200 explains, 200 or fewer says nothing', () => {
  assert.strictEqual(g.viewLinkHint(201), 'Too many to send. Filter down to 200 or fewer.');
  assert.strictEqual(g.viewLinkHint(200), '');
  assert.strictEqual(g.viewLinkHint(0), '');
});
test('archivedUploadCopy and archiveConfirm copy', () => {
  assert.strictEqual(g.archivedUploadCopy('TR-142'), 'TR-142 was archived. Ask a manager to bring it back.');
  assert.strictEqual(g.archivedUploadCopy('TR-142', true), 'TR-142 was archived. Tap Unarchive to bring it back.');
  assert.deepStrictEqual(g.archiveConfirm(3), {
    title: 'Archive 3 designs?',
    message: 'They stop showing in the gallery and in links. You can bring them back from the Archived filter.',
  });
  assert.strictEqual(g.archiveConfirm(1).title, 'Archive 1 design?');
});
test('designEditBody sends only changed fields; blank price is null; rupee signs and commas are dropped', () => {
  const d = { title: 'Red tray', price: { min: 500, max: null, note: null } };
  assert.deepStrictEqual(g.designEditBody({ title: 'Red tray', min: '500', max: '', note: '' }, d), {});
  assert.deepStrictEqual(g.designEditBody({ title: ' Blue ', min: '₹1,200', max: '1500', note: 'per piece' }, d),
    { title: 'Blue', price_min: '1200', price_max: '1500', price_note: 'per piece' });
  assert.deepStrictEqual(g.designEditBody({ title: '', min: '', max: '', note: '' }, d), { title: null, price_min: null });
  // no price key (a role that cannot see price) never sends price fields
  assert.deepStrictEqual(g.designEditBody({ title: 'X', min: '9', max: '9', note: 'n' }, { title: null }), { title: 'X' });
});
test('designEditForm fills the fields from a design', () => {
  assert.deepStrictEqual(g.designEditForm({ title: null, price: { min: 500, max: 900, note: 'n' } }), { title: '', min: '500', max: '900', note: 'n' });
  assert.deepStrictEqual(g.designEditForm({ title: 'T' }), { title: 'T', min: '', max: '', note: '' });
});
atest('runUploadQueue: an archived match is its own status and keeps the design', async () => {
  const r = await q.runUploadQueue(mkFiles(3), async (f) => (f.name === 'f1.jpg'
    ? { status: 'archived', design: { id: 9, code: 'TR-9' } }
    : f.name === 'f2.jpg' ? { status: 'duplicate', design: { id: 2, code: 'TR-2' } } : 'added'));
  assert.deepStrictEqual([r.added, r.duplicate, r.archived, r.failed], [1, 1, 1, 0]);
  assert.deepStrictEqual(r.results[1].design, { id: 9, code: 'TR-9' });
  assert.strictEqual(r.results[1].status, 'archived');
});
atest('runUploadQueue: onChange gets the design for an archived match', async () => {
  const seen = [];
  await q.runUploadQueue(mkFiles(1), async () => ({ status: 'archived', design: { id: 9, code: 'TR-9' } }),
    { onChange: (i, st, msg, design) => seen.push({ st, design }) });
  const last = seen.filter((x) => x.st === 'archived');
  assert.strictEqual(last.length, 1);
  assert.deepStrictEqual(last[0].design, { id: 9, code: 'TR-9' });
});

test('formatBytes', () => {
  assert.strictEqual(g.formatBytes(null), '');
  assert.strictEqual(g.formatBytes('x'), '');
  assert.strictEqual(g.formatBytes(0.4 * 1024 * 1024), '0.4 MB');
  assert.strictEqual(g.formatBytes(45 * 1024), '45 KB');
  assert.strictEqual(g.formatBytes(100), '1 KB');
  assert.strictEqual(g.formatBytes(120 * 1024 * 1024), '120 MB');
  assert.strictEqual(g.formatBytes(3.2 * 1024 * 1024 * 1024), '3.2 GB');
});
test('formatBytes never shows 1024 MB; photoFreedCopy', () => {
  assert.strictEqual(g.formatBytes(1023.6 * 1024 * 1024), '1.0 GB');
  assert.strictEqual(g.formatBytes(1023.4 * 1024 * 1024), '1023 MB');
  assert.strictEqual(g.photoFreedCopy(3 * 1024 * 1024), 'Photo deleted. Freed 3 MB.');
  assert.strictEqual(g.photoFreedCopy(0), 'Photo deleted.');
  assert.strictEqual(g.photoFreedCopy(null), 'Photo deleted.');
});
test('delete for good copy', () => {
  assert.deepStrictEqual(g.deletePhotoConfirm('TR-9', true), { title: 'Delete this photo for good?', message: 'This is the last photo of TR-9, so TR-9 is deleted too. It cannot be undone.' });
  assert.strictEqual(g.deletePhotoConfirm('TR-9', false).message, 'It will be removed from the shop server. It cannot be undone.');
  assert.strictEqual(g.deleteForeverConfirm(1, 'TR-9').title, 'Delete TR-9 for good?');
  assert.strictEqual(g.deleteForeverConfirm(4, 'TR-9').title, 'Delete 4 designs for good?');
  assert.strictEqual(g.deleteForeverConfirm(4, 'TR-9').message, 'All photos and videos are removed from the shop server. Past orders keep the code. It cannot be undone.');
  assert.strictEqual(g.freedCopy(1, 120 * 1024 * 1024), 'Deleted 1 design. Freed 120 MB.');
  assert.strictEqual(g.freedCopy(3, 0), 'Deleted 3 designs.');
  assert.strictEqual(g.freedCopy(3, null), 'Deleted 3 designs.');
});

let failed = 0;
(async () => {
  for (const t of tests) {
    try { t.f(); console.log('PASS', t.n); } catch (e) { failed++; console.log('FAIL', t.n, '-', e.message); }
  }
  for (const t of asyncTests) {
    try { await t.f(); console.log('PASS', t.n); } catch (e) { failed++; console.log('FAIL', t.n, '-', e.message); }
  }
  console.log(`${tests.length + asyncTests.length - failed}/${tests.length + asyncTests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
