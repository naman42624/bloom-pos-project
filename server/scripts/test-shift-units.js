// Plain-node unit tests for utils/shift-rules.js. No server, no DB.
const assert = require('assert');
const rules = require('../utils/shift-rules');

const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const TZ = 'Asia/Kolkata';
const ist = (s) => new Date(`${s}+05:30`);
// 2026-12-22 is a Tuesday.
const HOURS = '{"tuesday":{"open":"09:00","close":"21:00"}}';
const endsAt = (hours, start) => rules.passEndsAt(hours, ist(start), TZ).toISOString();

test('IPv4 is matched exactly, with or without the mapped prefix', () => {
  assert.deepStrictEqual(rules.networkKey('49.36.10.5'), { address: '49.36.10.5', family: 4 });
  assert.deepStrictEqual(rules.networkKey('::ffff:49.36.10.5'), { address: '49.36.10.5', family: 4 });
  assert.deepStrictEqual(rules.networkKey('::FFFF:3124:0a05'), { address: '49.36.10.5', family: 4 });
  assert.strictEqual(rules.sameNetwork('49.36.10.5', '49.36.10.6'), false);
});

test('IPv6 is matched on the /64', () => {
  assert.deepStrictEqual(rules.networkKey('2401:4900:1C3A:00AB::1'), { address: '2401:4900:1c3a:ab::/64', family: 6 });
  assert.deepStrictEqual(rules.networkKey('2401::1%en0'), { address: '2401:0:0:0::/64', family: 6 });
  assert.strictEqual(rules.sameNetwork('2401:4900:1c3a:12ab:1::5', '2401:4900:1c3a:12ab:ffff::9'), true);
  assert.strictEqual(rules.sameNetwork('2401:4900:1c3a:12ab::1', '2401:4900:1c3a:12ac::1'), false);
});

test('a missing or bad address matches nothing', () => {
  for (const bad of ['', null, undefined, 'unknown', '999.1.1.1']) assert.strictEqual(rules.networkKey(bad), null);
  assert.strictEqual(rules.sameNetwork('', ''), false);
});

test('loopback and private addresses are recognised', () => {
  for (const ip of ['127.0.0.1', '::ffff:127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.1', '192.168.1.20', '::1', 'fd12:3456::1', 'fe80::1%en0']) {
    assert.strictEqual(rules.isPrivateAddress(ip), true, ip);
  }
  for (const ip of ['49.36.10.5', '172.32.0.1', '172.15.0.1', '2401:4900::1', '', null]) {
    assert.strictEqual(rules.isPrivateAddress(ip), false, String(ip));
  }
});

test('start shift code: current and previous window only', () => {
  const s = 'unit-secret';
  const t = 1800000000000;
  const w = rules.codeWindow(t);
  assert.strictEqual(w, 60000000);
  assert(/^\d{6}$/.test(rules.shiftCode(s, 4, w)));
  assert.strictEqual(rules.checkShiftCode(s, 4, rules.shiftCode(s, 4, w), t), true);
  assert.strictEqual(rules.checkShiftCode(s, 4, rules.shiftCode(s, 4, w - 1), t), true);
  assert.strictEqual(rules.checkShiftCode(s, 4, rules.shiftCode(s, 4, w - 2), t), false);
  assert.strictEqual(rules.checkShiftCode(s, 4, rules.shiftCode(s, 4, w + 1), t), false);
  assert.strictEqual(rules.checkShiftCode(s, 5, rules.shiftCode(s, 4, w), t), false);
  for (const bad of ['12345', '1234567', 'abcdef', '', null, undefined, 123456]) {
    assert.strictEqual(rules.checkShiftCode(s, 4, bad, t), false);
  }
});

test('code secret: env value, else derived from JWT_SECRET and stable', () => {
  const saved = { a: process.env.SHIFT_CODE_SECRET, b: process.env.JWT_SECRET };
  try {
    process.env.JWT_SECRET = 'jwt-a';
    delete process.env.SHIFT_CODE_SECRET;
    const derived = rules.codeSecret();
    assert.strictEqual(rules.codeSecret(), derived);
    assert.notStrictEqual(derived, 'jwt-a');
    process.env.JWT_SECRET = 'jwt-b';
    assert.notStrictEqual(rules.codeSecret(), derived);
    process.env.SHIFT_CODE_SECRET = 'own';
    assert.strictEqual(rules.codeSecret(), 'own');
    delete process.env.SHIFT_CODE_SECRET;
    delete process.env.JWT_SECRET;
    assert.throws(() => rules.codeSecret());
  } finally {
    for (const [k, v] of [['SHIFT_CODE_SECRET', saved.a], ['JWT_SECRET', saved.b]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});

test('pass ends one hour after closing, else at the next midnight', () => {
  assert.strictEqual(endsAt(HOURS, '2026-12-22T10:00:00'), ist('2026-12-22T22:00:00').toISOString());
  assert.strictEqual(endsAt(HOURS, '2026-12-22T21:30:00'), ist('2026-12-22T22:00:00').toISOString());
  const midnight = ist('2026-12-23T00:00:00').toISOString();
  assert.strictEqual(endsAt(HOURS, '2026-12-22T22:30:00'), midnight);
  assert.strictEqual(endsAt(null, '2026-12-22T10:00:00'), midnight);
  assert.strictEqual(endsAt('not json', '2026-12-22T10:00:00'), midnight);
  assert.strictEqual(endsAt('{"monday":{"open":"09:00","close":"21:00"}}', '2026-12-22T10:00:00'), midnight);
  assert.strictEqual(endsAt('{"tuesday":{"open":"09:00","close":""}}', '2026-12-22T10:00:00'), midnight);
});

test('pass day is the shop-local day, not the UTC day', () => {
  // 02:00 IST Tuesday is still Monday in UTC.
  assert.strictEqual(endsAt(HOURS, '2026-12-22T02:00:00'), ist('2026-12-22T22:00:00').toISOString());
});

test('a closing time after midnight ends the pass the next morning', () => {
  const late = '{"tuesday":{"open":"10:00","close":"01:00"},"wednesday":{"open":"10:00","close":"01:00"}}';
  assert.strictEqual(endsAt(late, '2026-12-22T10:00:00'), ist('2026-12-23T02:00:00').toISOString());
  // Started at 00:30 Wednesday: still Tuesday night's shift.
  assert.strictEqual(endsAt(late, '2026-12-23T00:30:00'), ist('2026-12-23T02:00:00').toISOString());
  // Started Wednesday 03:00: Wednesday's own late closing.
  assert.strictEqual(endsAt(late, '2026-12-23T03:00:00'), ist('2026-12-24T02:00:00').toISOString());
});

test('wifi grace is three minutes', () => {
  const now = Date.now();
  assert.strictEqual(rules.withinGrace(new Date(now - 170000), now), true);
  assert.strictEqual(rules.withinGrace(new Date(now - 190000), now), false);
  assert.strictEqual(rules.withinGrace(null, now), false);
});

let pass = 0;
for (const [name, fn] of tests) {
  try { fn(); pass++; console.log(`ok   ${name}`); }
  catch (e) { console.log(`FAIL ${name}\n     ${e.stack.split('\n').slice(0, 3).join('\n     ')}`); }
}
console.log(`${pass}/${tests.length} passed`);
process.exit(pass === tests.length ? 0 : 1);
