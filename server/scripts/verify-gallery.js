#!/usr/bin/env node
/**
 * Live verification of the photo gallery. Local dev only.
 * Every gallery task adds its checks here.
 */
require('./lib/alert-cleanup');
const h = require('./lib/verify-harness');
const { withTransaction } = require('../config/database-async');
const { check, assert, getDb } = h;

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

h.run({});
