// Plain-node tests for src/utils/tokenStoreCore.js. Run: node scripts/test-token-store.js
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

const { createTokenStore } = loadModule(path.join(__dirname, '../src/utils/tokenStoreCore.js'));
const L = '@bloomcart_token';
const S = 'bloomcart_token';

function fakes(opts = {}) {
  const sec = new Map(); const leg = new Map();
  const calls = { legacyGet: 0, secure: 0 };
  const secure = {
    getItemAsync: async (k) => { calls.secure++; if (opts.getThrows) throw new Error('locked'); return sec.has(k) ? sec.get(k) : null; },
    setItemAsync: async (k, v) => { calls.secure++; if (opts.setThrows) throw new Error('locked'); sec.set(k, v); },
    deleteItemAsync: async (k) => { calls.secure++; if (opts.secDelThrows) throw new Error('x'); sec.delete(k); },
  };
  const legacy = {
    getItem: async (k) => {
      calls.legacyGet++;
      if (opts.legGetThrows > 0) { opts.legGetThrows--; throw new Error('storage'); }
      return leg.has(k) ? leg.get(k) : null;
    },
    setItem: async (k, v) => { leg.set(k, v); },
    removeItem: async (k) => { if (opts.legDelThrows) throw new Error('x'); leg.delete(k); },
  };
  return { sec, leg, calls, secure, legacy };
}

const tests = [];
const test = (n, f) => tests.push([n, f]);

test('web keeps the old key', async () => {
  const f = fakes(); const s = createTokenStore({ secure: f.secure, legacy: f.legacy, isPhone: false });
  await s.saveToken('a'); assert.strictEqual(f.leg.get(L), 'a');
  assert.strictEqual(await s.readToken(), 'a');
  await s.clearToken(); assert.strictEqual(f.leg.has(L), false);
  assert.strictEqual(f.calls.secure, 0);
});
test('phone saves only to secure storage', async () => {
  const f = fakes(); const s = createTokenStore({ secure: f.secure, legacy: f.legacy, isPhone: true });
  await s.saveToken('a'); assert.strictEqual(f.sec.get(S), 'a'); assert.strictEqual(f.leg.has(L), false);
});
test('migrates a legacy token once', async () => {
  const f = fakes(); f.leg.set(L, 't1');
  const s = createTokenStore({ secure: f.secure, legacy: f.legacy, isPhone: true });
  assert.strictEqual(await s.readToken(), 't1');
  assert.strictEqual(f.sec.get(S), 't1'); assert.strictEqual(f.leg.has(L), false);
  const before = f.calls.legacyGet;
  assert.strictEqual(await s.readToken(), 't1');
  assert.strictEqual(f.calls.legacyGet, before);
});
test('secure wins over a stale legacy token', async () => {
  const f = fakes(); f.leg.set(L, 'old'); f.sec.set(S, 'new');
  const s = createTokenStore({ secure: f.secure, legacy: f.legacy, isPhone: true });
  assert.strictEqual(await s.readToken(), 'new'); assert.strictEqual(f.leg.has(L), false);
});
test('read failure means signed out', async () => {
  const f = fakes({ getThrows: true }); const s = createTokenStore({ secure: f.secure, legacy: f.legacy, isPhone: true });
  assert.strictEqual(await s.readToken(), null);
});
test('save failure never writes plain storage', async () => {
  const f = fakes({ setThrows: true }); const s = createTokenStore({ secure: f.secure, legacy: f.legacy, isPhone: true });
  await assert.rejects(() => s.saveToken('a')); assert.strictEqual(f.leg.size, 0);
});
test('migration write fails', async () => {
  const f = fakes({ setThrows: true }); f.leg.set(L, 't1');
  const s = createTokenStore({ secure: f.secure, legacy: f.legacy, isPhone: true });
  assert.strictEqual(await s.readToken(), null); assert.strictEqual(f.leg.has(L), false);
});
test('clear clears both', async () => {
  let f = fakes(); f.sec.set(S, 'a'); f.leg.set(L, 'b');
  await createTokenStore({ secure: f.secure, legacy: f.legacy, isPhone: true }).clearToken();
  assert.strictEqual(f.sec.has(S), false); assert.strictEqual(f.leg.has(L), false);
  f = fakes({ secDelThrows: true }); f.sec.set(S, 'a'); f.leg.set(L, 'b');
  await createTokenStore({ secure: f.secure, legacy: f.legacy, isPhone: true }).clearToken();
  assert.strictEqual(f.leg.has(L), false);
  f = fakes({ legDelThrows: true }); f.sec.set(S, 'a'); f.leg.set(L, 'b');
  await createTokenStore({ secure: f.secure, legacy: f.legacy, isPhone: true }).clearToken();
  assert.strictEqual(f.sec.has(S), false);
});
test('legacy read throws: null now, move retried on the next read', async () => {
  const f = fakes({ legGetThrows: 1 }); f.leg.set(L, 't1');
  const s = createTokenStore({ secure: f.secure, legacy: f.legacy, isPhone: true });
  assert.strictEqual(await s.readToken(), null);
  assert.strictEqual(f.leg.get(L), 't1');
  assert.strictEqual(await s.readToken(), 't1');
  assert.strictEqual(f.sec.get(S), 't1'); assert.strictEqual(f.leg.has(L), false);
});
test('secure read throws: legacy token kept, null returned', async () => {
  const f = fakes({ getThrows: true }); f.leg.set(L, 't1');
  const s = createTokenStore({ secure: f.secure, legacy: f.legacy, isPhone: true });
  assert.strictEqual(await s.readToken(), null);
  assert.strictEqual(f.leg.get(L), 't1');
});
test('saveToken removes a stale legacy key', async () => {
  const f = fakes(); f.leg.set(L, 'old');
  const s = createTokenStore({ secure: f.secure, legacy: f.legacy, isPhone: true });
  await s.saveToken('new');
  assert.strictEqual(f.sec.get(S), 'new'); assert.strictEqual(f.leg.has(L), false);
});

(async () => {
  let bad = 0;
  for (const [n, fn] of tests) {
    try { await fn(); console.log('ok   ' + n); } catch (e) { bad++; console.log('FAIL ' + n + ': ' + e.message); }
  }
  console.log(`${tests.length - bad}/${tests.length}`);
  process.exit(bad ? 1 : 0);
})();
