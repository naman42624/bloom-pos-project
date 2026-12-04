// Plain-node test for decideClockInWatch. Run: node scripts/test-clock-in-decision.js
const assert = require('assert');
const path = require('path');
const Module = require('module');
const babel = require('@babel/core');
const file = path.join(__dirname, '../src/utils/geofenceRule.js');
const { code } = babel.transformFileSync(file, { presets: ['babel-preset-expo'], babelrc: false, configFile: false });
const m = new Module(file, module); m.filename = file; m.paths = Module._nodeModulePaths(path.dirname(file)); m._compile(code, file);
const { decideClockInWatch: d } = m.exports;
const base = { enabled: true, appActive: true, choice: 'yes', permission: 'granted' };
let failed = 0;
function t(name, fn) { try { fn(); console.log('ok   ' + name); } catch (e) { failed++; console.log('FAIL ' + name + ': ' + e.message); } }
t('yes + granted + active watches', () => assert.strictEqual(d(base), 'watch'));
t('not enabled is idle', () => assert.strictEqual(d({ ...base, enabled: false }), 'idle'));
t('background is idle', () => assert.strictEqual(d({ ...base, appActive: false }), 'idle'));
t('no answer asks', () => assert.strictEqual(d({ ...base, choice: null, permission: 'undetermined' }), 'ask'));
t('no answer asks even if already granted', () => assert.strictEqual(d({ ...base, choice: null }), 'ask'));
t('no answer in background does not ask', () => assert.strictEqual(d({ ...base, choice: null, appActive: false }), 'idle'));
t('no is idle', () => assert.strictEqual(d({ ...base, choice: 'no' }), 'idle'));
t('yes but refused is idle (never re-asks)', () => assert.strictEqual(d({ ...base, permission: 'denied' }), 'idle'));
t('yes with undetermined permission is idle', () => assert.strictEqual(d({ ...base, permission: 'undetermined' }), 'idle'));
if (failed) process.exit(1);
