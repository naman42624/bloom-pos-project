// Links old delivery slips to customers (users, role='customer'). A slip never
// touches sales. db is the async db or a transaction from withTransaction.
const { phoneKey, splitPhones, PHONE_KEY_SQL } = require('./phone-key');
const { cleanName, sameName } = require('./customer-names');
const { occasionByKey, isYearly } = require('./occasions');
const { parseSlipDate } = require('./slip-dates');

const SLIP_NOT_FOUND = 'That slip was not found. Go back to the list and open it again.';
const STAFF_NOTE = 'Number belongs to a staff account.';

// Customer first (lowest id), otherwise any other account with that number.
async function findCustomerByPhone(db, key) {
  if (!key) return null;
  const expr = PHONE_KEY_SQL('phone');
  const cols = 'id, name, role, is_shared_phone';
  const cust = await db.prepare(`SELECT ${cols} FROM users WHERE ${expr} = ? AND role = 'customer' ORDER BY id LIMIT 1`).get(key);
  if (cust) return cust;
  const other = await db.prepare(`SELECT ${cols} FROM users WHERE ${expr} = ? AND role <> 'customer' ORDER BY id LIMIT 1`).get(key);
  return other || null;
}

// A bounded set of 1024 locks (never one per number): a big import would otherwise
// fill the shared lock table. Namespace 61204 is used nowhere else in the server.
const PHONE_LOCK_NS = 61204;
async function lockPhoneBucket(db, key) {
  await db.prepare('SELECT pg_advisory_xact_lock(?::int, (hashtext(?) & 1023)::int)').get(PHONE_LOCK_NS, `slipphone:${key}`);
}

// Both parties' buckets, lowest first, so two slips can never wait on each other.
async function lockPhoneBuckets(db, keys) {
  const buckets = new Set();
  for (const k of keys.filter(Boolean)) {
    buckets.add(Number((await db.prepare('SELECT (hashtext(?) & 1023)::int AS b').get(`slipphone:${k}`)).b));
  }
  for (const b of [...buckets].sort((x, y) => x - y)) {
    await db.prepare('SELECT pg_advisory_xact_lock(?::int, ?::int)').get(PHONE_LOCK_NS, b);
  }
}

async function resolveParty(db, { name, phoneRaw }, ctx) {
  const { key, extra } = splitPhones(phoneRaw);
  const out = { customerId: null, clash: false, staff: false, created: false, extraPhones: extra };
  if (!key) return out;
  // Two requests with the same new number take turns, so only one creates the customer.
  await lockPhoneBucket(db, key);
  const found = await findCustomerByPhone(db, key);
  if (found && found.role !== 'customer') { out.staff = true; return out; }
  if (found) {
    out.customerId = found.id;
    out.clash = !sameName(name, found.name) && !Number(found.is_shared_phone);
    return out;
  }
  const created = await db.prepare(
    "INSERT INTO users (name, phone, password, role, created_at, updated_at) VALUES (?, ?, ?, 'customer', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)"
  ).run(String(name || '').trim() || 'Guest', key, ctx.passwordHash);
  out.customerId = created.lastInsertRowid;
  out.created = true;
  if (ctx.createdIds) ctx.createdIds.push(out.customerId);
  return out;
}

function dupKey(slip) {
  const sender = splitPhones(slip.sender_phone_raw).key || cleanName(slip.sender_name);
  const date = slip.slip_date ? String(slip.slip_date).slice(0, 10) : '';
  return [sender, cleanName(slip.receiver_name), date, cleanName(slip.card_message)].join('|');
}

// Same de-dup as sales.js saveCustomerAddress. Returns the new row id, or null.
async function saveSlipAddress(db, { customerId, address, name }) {
  const addr = String(address || '').trim();
  if (!customerId || !addr) return null;
  const exists = await db.prepare(
    'SELECT id FROM customer_addresses WHERE customer_id = ? AND LOWER(BTRIM(COALESCE(address_line_1, address))) = LOWER(BTRIM(?))'
  ).get(customerId, addr);
  if (exists) return null;
  const cnt = (await db.prepare('SELECT COUNT(*) AS cnt FROM customer_addresses WHERE customer_id = ?').get(customerId)).cnt;
  const label = String(name || '').trim() ? `${String(name).trim()} Address` : 'Address';
  const r = await db.prepare(
    // Production still has an older NOT NULL address column next to
    // address_line_1, so both are written with the same text.
    'INSERT INTO customer_addresses (customer_id, label, address_line_1, address, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)'
  ).run(customerId, label, addr, addr, Number(cnt) === 0 ? 1 : 0);
  return r.lastInsertRowid;
}

const txt = (v) => (v === undefined || v === null ? '' : String(v).trim());

// Turns a request body into the values stored on a slip. { error } on bad input.
function prepareSlipInput(body, nowYear = new Date().getFullYear(), dateOrder = 'dmy') {
  const b = body || {};
  const f = {
    sender_name: txt(b.sender_name), sender_phone_raw: txt(b.sender_phone),
    receiver_name: txt(b.receiver_name), receiver_phone_raw: txt(b.receiver_phone),
    address: txt(b.address), relation: txt(b.relation), card_message: txt(b.card_message),
    items_text: txt(b.items_text), note: txt(b.note),
  };
  if (!f.sender_name && !f.sender_phone_raw && !f.receiver_name && !f.receiver_phone_raw) {
    return { error: 'Type at least a name or phone number for the sender or the receiver.' };
  }
  let amount = null;
  if (b.amount !== undefined && b.amount !== null && String(b.amount).trim() !== '') {
    const n = typeof b.amount === 'number' ? b.amount : Number(String(b.amount).trim());
    if (!Number.isFinite(n) || n < 0) return { error: 'Amount must be a number, like 1800.' };
    amount = n;
  }
  let slipDate = null;
  let yearUnknown = 0;
  if (b.date !== undefined && b.date !== null && String(b.date).trim() !== '') {
    // Real date cells and Excel serials must reach the parser as they are.
    const raw = b.date instanceof Date || typeof b.date === 'number' ? b.date : String(b.date).trim();
    const p = parseSlipDate(raw, dateOrder, nowYear);
    if (p.error) return { error: p.error };
    slipDate = p.date;
    if (slipDate && (p.yearUnknown || [true, 1, 'true', '1'].includes(b.year_unknown))) {
      slipDate = `2000-${slipDate.slice(5)}`;
      yearUnknown = 1;
    }
  }
  let occasion = txt(b.occasion) || null;
  let occasionLabel = null;
  let occasionYearly = 0;
  if (occasion) {
    if (!occasionByKey(occasion)) return { error: 'Pick an occasion from the list.' };
    if (occasion === 'other') {
      occasionLabel = txt(b.occasion_label) || null;
      occasionYearly = isYearly('other', b.occasion_yearly) ? 1 : 0;
      if (occasionYearly && !occasionLabel) return { error: 'Type what the occasion is, or switch off Every year.' };
    } else {
      occasionYearly = isYearly(occasion, 0) ? 1 : 0;
    }
  }
  return {
    values: { ...f, amount, slip_date: slipDate, year_unknown: yearUnknown, occasion, occasion_label: occasionLabel, occasion_yearly: occasionYearly },
  };
}

function reviewStatus(senderId, senderClash, receiverClash) {
  if (!senderId) return 'unlinked';
  return senderClash || receiverClash ? 'name_clash' : 'ok';
}

async function findDuplicate(db, values, excludeId) {
  const key = dupKey(values);
  const row = await db.prepare('SELECT id FROM customer_slips WHERE dup_key = ? AND id <> ? ORDER BY id LIMIT 1').get(key, excludeId || 0);
  return row ? row.id : null;
}

// Links, saves the address, then inserts (existingId null) or updates the slip.
async function writeSlip(db, values, ctx, existing) {
  await lockPhoneBuckets(db, [splitPhones(values.sender_phone_raw).key, splitPhones(values.receiver_phone_raw).key]);
  const sender = await resolveParty(db, { name: values.sender_name, phoneRaw: values.sender_phone_raw }, ctx);
  const receiver = await resolveParty(db, { name: values.receiver_name, phoneRaw: values.receiver_phone_raw }, ctx);
  if (existing) {
    // A clash already settled (Keep, Rename, Shared) stays settled while that party's
    // customer and the slip's name for them are unchanged.
    const prev = await db.prepare('SELECT * FROM customer_slips WHERE id = ?').get(existing.id);
    if (prev) {
      for (const [party, now, nameKey] of [['sender', sender, 'sender_name'], ['receiver', receiver, 'receiver_name']]) {
        if (now.clash && Number(prev[`${party}_clash`]) === 0 && prev[`${party}_customer_id`] === now.customerId
          && cleanName(prev[nameKey]) === cleanName(values[nameKey])) now.clash = false;
      }
    }
  }

  const extras = [];
  if (sender.staff || receiver.staff) extras.push(STAFF_NOTE);
  const other = [...sender.extraPhones, ...receiver.extraPhones];
  if (other.length) extras.push(`Other numbers: ${other.join(', ')}`);
  let note = values.note;
  for (const e of extras) if (!note.includes(e)) note = note ? `${note}\n${e}` : e;

  let addrCustomer = null;
  let addrName = '';
  if (receiver.customerId) { addrCustomer = receiver.customerId; addrName = values.receiver_name; }
  else if (sender.customerId && (!values.receiver_name || (values.sender_name && sameName(values.sender_name, values.receiver_name)))) {
    addrCustomer = sender.customerId; addrName = values.sender_name;
  }
  const newAddressId = await saveSlipAddress(db, { customerId: addrCustomer, address: values.address, name: addrName });

  const row = { ...values, note, sender_customer_id: sender.customerId, receiver_customer_id: receiver.customerId };
  const dk = dupKey(row);
  const status = reviewStatus(sender.customerId, sender.clash, receiver.clash);
  const cols = [row.sender_customer_id, row.receiver_customer_id, row.sender_name, row.sender_phone_raw, row.receiver_name,
    row.receiver_phone_raw, row.relation, row.address, row.occasion, row.occasion_label, row.occasion_yearly, row.slip_date,
    row.year_unknown, row.card_message, row.items_text, row.amount, note, dk, sender.clash ? 1 : 0, receiver.clash ? 1 : 0, status];
  let id;
  if (existing) {
    id = existing.id;
    await db.prepare(`UPDATE customer_slips SET sender_customer_id=?, receiver_customer_id=?, sender_name=?, sender_phone_raw=?,
      receiver_name=?, receiver_phone_raw=?, relation=?, address=?, occasion=?, occasion_label=?, occasion_yearly=?, slip_date=?,
      year_unknown=?, card_message=?, items_text=?, amount=?, note=?, dup_key=?, sender_clash=?, receiver_clash=?, review_status=?,
      created_address_id=COALESCE(?, created_address_id) WHERE id=?`).run(...cols, newAddressId, id);
  } else {
    const r = await db.prepare(`INSERT INTO customer_slips (sender_customer_id, receiver_customer_id, sender_name, sender_phone_raw,
      receiver_name, receiver_phone_raw, relation, address, occasion, occasion_label, occasion_yearly, slip_date, year_unknown,
      card_message, items_text, amount, note, dup_key, sender_clash, receiver_clash, review_status, created_address_id, created_by)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(...cols, newAddressId, ctx.userId || null);
    id = r.lastInsertRowid;
  }
  const dup = await findDuplicate(db, row, id);
  return { id, review_status: status, sender_clash: sender.clash, receiver_clash: receiver.clash, duplicate_of: dup };
}

const insertSlip = (db, values, ctx) => writeSlip(db, values, ctx, null);
const updateSlip = (db, id, values, ctx) => writeSlip(db, values, ctx, { id });

async function appendBatch(db, batchId, column, item) {
  await db.prepare(`UPDATE customer_slip_imports SET ${column} = COALESCE(${column}, '[]'::jsonb) || ?::jsonb WHERE id = ?`)
    .run(JSON.stringify([item]), batchId);
}

// choice: 'keep' | 'rename' | 'shared'. Clears the party's clash, recomputes review_status.
async function resolveClash(db, slipId, party, choice, userId) {
  if (!['sender', 'receiver'].includes(party) || !['keep', 'rename', 'shared'].includes(choice)) {
    const e = new Error('Pick one of the three choices.'); e.status = 400; throw e;
  }
  const slip = await db.prepare('SELECT * FROM customer_slips WHERE id = ? FOR UPDATE').get(slipId);
  if (!slip) { const e = new Error(SLIP_NOT_FOUND); e.status = 404; throw e; }
  const customerId = slip[`${party}_customer_id`];
  const slipName = slip[`${party}_name`];
  if (customerId) {
    if (choice === 'rename' && txt(slipName)) {
      const u = await db.prepare('SELECT name, is_shared_phone FROM users WHERE id = ?').get(customerId);
      if (u && Number(u.is_shared_phone)) {
        const e = new Error('This number is marked as shared, so its name is not changed. Pick Keep instead.'); e.status = 400; throw e;
      }
      if (u && u.name !== slipName) {
        await db.prepare('UPDATE users SET name = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(slipName, customerId);
        await db.prepare(`INSERT INTO audit_logs (entity_type, entity_id, user_id, action, previous_state, new_state, created_at)
          VALUES ('customer', ?, ?, 'customer_renamed', ?, ?, CURRENT_TIMESTAMP)`)
          .run(customerId, userId || null, JSON.stringify({ name: u.name }), JSON.stringify({ name: slipName, via: 'slip_resolve', slip_id: slipId }));
        if (slip.import_batch_id) {
          const b = await db.prepare('SELECT renamed_json FROM customer_slip_imports WHERE id = ?').get(slip.import_batch_id);
          const list = Array.isArray(b && b.renamed_json) ? b.renamed_json : [];
          if (!list.some((r) => Number(r.id) === Number(customerId))) {
            await appendBatch(db, slip.import_batch_id, 'renamed_json', { id: customerId, old_name: u.name });
          }
        }
      }
    } else if (choice === 'shared') {
      const u = await db.prepare('SELECT is_shared_phone FROM users WHERE id = ?').get(customerId);
      if (u && !Number(u.is_shared_phone)) {
        await db.prepare('UPDATE users SET is_shared_phone = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(customerId);
        if (slip.import_batch_id) await appendBatch(db, slip.import_batch_id, 'shared_set_ids', customerId);
      }
      await clearClashesFor(db, customerId);
    }
  }
  const fresh = await db.prepare('SELECT sender_clash, receiver_clash FROM customer_slips WHERE id = ?').get(slipId);
  const senderClash = party === 'sender' ? 0 : fresh.sender_clash;
  const receiverClash = party === 'receiver' ? 0 : fresh.receiver_clash;
  const status = reviewStatus(slip.sender_customer_id, Number(senderClash), Number(receiverClash));
  await db.prepare(`UPDATE customer_slips SET ${party}_clash = 0, review_status = ? WHERE id = ?`).run(status, slipId);
  return { review_status: status };
}

// A shared number never raises a clash: clear it on every slip where this customer is the
// clashing party and recompute those slips' review_status.
async function clearClashesFor(db, customerId) {
  for (const party of ['sender', 'receiver']) {
    await db.prepare(`UPDATE customer_slips SET ${party}_clash = 0 WHERE ${party}_customer_id = ? AND ${party}_clash = 1`).run(customerId);
  }
  await db.prepare(`UPDATE customer_slips SET review_status = CASE WHEN sender_customer_id IS NULL THEN 'unlinked'
    WHEN sender_clash = 1 OR receiver_clash = 1 THEN 'name_clash' ELSE 'ok' END
    WHERE (sender_customer_id = ? OR receiver_customer_id = ?) AND review_status IN ('name_clash', 'ok')`).run(customerId, customerId);
}

// Links an unlinked slip to a chosen customer as its sender and re-runs the clash rule.
async function linkSlip(db, slipId, customerId) {
  const slip = await db.prepare('SELECT * FROM customer_slips WHERE id = ? FOR UPDATE').get(slipId);
  if (!slip) { const e = new Error(SLIP_NOT_FOUND); e.status = 404; throw e; }
  const cid = Number(customerId);
  const cust = Number.isInteger(cid) && cid > 0 && cid <= 2147483647
    ? await db.prepare("SELECT id, name, is_shared_phone FROM users WHERE id = ? AND role = 'customer'").get(cid) : null;
  if (!cust) { const e = new Error('Pick a customer from the list.'); e.status = 400; throw e; }
  const clash = !sameName(slip.sender_name, cust.name) && !Number(cust.is_shared_phone);
  const status = reviewStatus(cust.id, clash, Number(slip.receiver_clash));
  await db.prepare('UPDATE customer_slips SET sender_customer_id = ?, sender_clash = ?, review_status = ? WHERE id = ?')
    .run(cust.id, clash ? 1 : 0, status, slipId);
  return { id: slip.id, review_status: status, sender_customer_id: cust.id };
}

// Up to 3 customers a slip without a sender might belong to: same name, or same address.
async function suggestLinks(db, slip) {
  const out = [];
  const seen = new Set();
  const push = (u, why) => {
    if (seen.has(u.id) || out.length >= 3) return;
    seen.add(u.id);
    out.push({ customer_id: u.id, name: u.name, phone: u.phone, why });
  };
  const addr = txt(slip.address);
  if (addr) {
    const rows = await db.prepare(`SELECT DISTINCT u.id, u.name, u.phone FROM customer_addresses a JOIN users u ON u.id = a.customer_id
      WHERE u.role = 'customer' AND LOWER(BTRIM(a.address_line_1)) = LOWER(BTRIM(?)) ORDER BY u.id LIMIT 3`).all(addr);
    for (const u of rows) push(u, 'Same address');
  }
  const wanted = cleanName(slip.sender_name) || cleanName(slip.receiver_name);
  if (wanted && out.length < 3) {
    const first = wanted.split(' ')[0].replace(/[\\%_]/g, (c) => `\\${c}`);
    const rows = await db.prepare("SELECT id, name, phone FROM users WHERE role = 'customer' AND LOWER(name) LIKE ? ORDER BY id LIMIT 300")
      .all(`%${first}%`);
    for (const u of rows) if (cleanName(u.name) === wanted) push(u, 'Same name');
  }
  return out;
}

// Other names this customer appears under on slips and sales, never the main name.
async function alsoCalled(db, customerId) {
  const cust = await db.prepare('SELECT name FROM users WHERE id = ?').get(customerId);
  const main = cust ? cleanName(cust.name) : '';
  const rows = await db.prepare(`
    SELECT n AS name, src, ts, id FROM (
      SELECT sender_name AS n, 'slip' AS src, created_at AS ts, id FROM customer_slips WHERE sender_customer_id = ?
      UNION ALL SELECT receiver_name, 'slip', created_at, id FROM customer_slips WHERE receiver_customer_id = ?
      UNION ALL SELECT customer_name, 'sale', created_at, id FROM sales WHERE customer_id = ?
      UNION ALL SELECT sender_name, 'sale', created_at, id FROM sales WHERE sender_customer_id = ?
      UNION ALL SELECT receiver_name, 'sale', created_at, id FROM sales WHERE receiver_customer_id = ?
    ) x WHERE n IS NOT NULL ORDER BY ts, id`).all(customerId, customerId, customerId, customerId, customerId);
  const byKey = new Map();
  const counted = new Set();
  for (const r of rows) {
    const k = cleanName(r.name);
    if (!k || k === main) continue;
    // One slip or sale counts once per name, however many roles the customer has on it.
    const once = `${r.src}:${r.id}:${k}`;
    if (counted.has(once)) continue;
    counted.add(once);
    const hit = byKey.get(k);
    if (hit) hit.count += 1;
    else byKey.set(k, { name: String(r.name).trim(), count: 1 });
  }
  return [...byKey.values()].sort((a, b) => b.count - a.count);
}

module.exports = { clearClashesFor, linkSlip, suggestLinks, alsoCalled, SLIP_NOT_FOUND, findCustomerByPhone, resolveParty, dupKey, saveSlipAddress, insertSlip, updateSlip, resolveClash, prepareSlipInput, findDuplicate, STAFF_NOTE };
