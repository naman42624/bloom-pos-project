// Plain-node tests for locationNotice.js and clockInLocation.js. Run: node scripts/test-location-notice.js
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
const { readClockInChoice, saveClockInChoice } = loadModule(path.join(__dirname, '../src/utils/locationNotice.js'));
const { askClockInLocation } = loadModule(path.join(__dirname, '../src/utils/clockInLocation.js'));

function memStorage(opts = {}) {
  const m = new Map();
  return {
    m,
    getItem: async (k) => { if (opts.getThrows) throw new Error('x'); return m.has(k) ? m.get(k) : null; },
    setItem: async (k, v) => { if (opts.setThrows) throw new Error('x'); m.set(k, v); },
  };
}
let failed = 0;
async function t(name, fn) {
  try { await fn(); console.log('ok   ' + name); } catch (e) { failed++; console.log('FAIL ' + name + ': ' + e.message); }
}
const origWarn = console.warn; console.warn = () => {};

(async () => {
  await t('no answer reads null', async () => { assert.strictEqual(await readClockInChoice(memStorage(), 5), null); });
  await t('yes is saved per person', async () => {
    const s = memStorage();
    await saveClockInChoice(s, 5, 'yes');
    assert.strictEqual(await readClockInChoice(s, 5), 'yes');
    assert.strictEqual(await readClockInChoice(s, 6), null);
    assert.deepStrictEqual(JSON.parse(s.m.get('@petal_location_notice:5')), { clockIn: 'yes' });
  });
  await t('no is remembered', async () => {
    const s = memStorage();
    await saveClockInChoice(s, 5, 'no');
    assert.strictEqual(await readClockInChoice(s, 5), 'no');
  });
  await t('storage read error reads null', async () => { assert.strictEqual(await readClockInChoice(memStorage({ getThrows: true }), 5), null); });
  await t('save error resolves', async () => { await saveClockInChoice(memStorage({ setThrows: true }), 5, 'yes'); });
  await t('bad JSON reads null', async () => {
    const s = memStorage(); s.m.set('@petal_location_notice:5', '{nope');
    assert.strictEqual(await readClockInChoice(s, 5), null);
  });
  await t('askClockInLocation saves yes and reports granted', async () => {
    const s = memStorage(); let asked = 0;
    const Location = { requestForegroundPermissionsAsync: async () => { asked++; return { status: 'granted' }; } };
    assert.strictEqual(await askClockInLocation({ Location, storage: s, userId: 5 }), 'granted');
    assert.strictEqual(await readClockInChoice(s, 5), 'yes');
    assert.strictEqual(asked, 1);
  });
  await t('askClockInLocation reports denied but keeps yes', async () => {
    const s = memStorage();
    const Location = { requestForegroundPermissionsAsync: async () => ({ status: 'denied' }) };
    assert.strictEqual(await askClockInLocation({ Location, storage: s, userId: 5 }), 'denied');
    assert.strictEqual(await readClockInChoice(s, 5), 'yes');
  });
  await t('askClockInLocation reports denied when the prompt throws', async () => {
    const Location = { requestForegroundPermissionsAsync: async () => { throw new Error('boom'); } };
    assert.strictEqual(await askClockInLocation({ Location, storage: memStorage(), userId: 5 }), 'denied');
  });
  console.warn = origWarn;
  if (failed) { console.log(failed + ' failed'); process.exit(1); }
  console.log('all passed');
})();
