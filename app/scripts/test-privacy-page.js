// Plain-node test for the public privacy page text. Run: node scripts/test-privacy-page.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const babel = require('@babel/core');
const Module = require('module');
const file = path.join(__dirname, '../src/content/privacyPolicy.js');
const { code } = babel.transformFileSync(file, { presets: ['babel-preset-expo'], babelrc: false, configFile: false });
const m = new Module(file, module); m.filename = file; m._compile(code, file);
const { PRIVACY_POLICY: P, isPrivacyPath } = m.exports;
let n = 0; const ok = (c, msg) => { assert.ok(c, msg); n++; };

ok(isPrivacyPath('/privacy'), '/privacy');
ok(isPrivacyPath('/privacy/'), '/privacy/');
ok(!isPrivacyPath('/privacy/x'), '/privacy/x');
ok(!isPrivacyPath('/p/ABCD2345'), 'price page');
ok(!isPrivacyPath('/'), 'root');
ok(!isPrivacyPath(undefined), 'undefined');
assert.strictEqual(P.publisher, 'Naman SAS POS Solutions'); n++;
assert.strictEqual(P.contactEmail, 'naman.b956@gmail.com'); n++;
assert.strictEqual(P.updated, '2026-12-04'); n++;
assert.deepStrictEqual(P.sections.map((s) => s.id),
  ['who', 'what', 'why', 'location', 'shared', 'kept', 'security', 'delete', 'children', 'changes', 'contact']); n++;
const text = (s) => [s.heading, ...s.paragraphs, ...(s.bullets || []), ...(s.afterParagraphs || [])].join('\n');
const all0 = () => P.sections.map(text).join('\n');
const by = (id) => text(P.sections.find((s) => s.id === id));
ok(by('delete').includes(P.contactEmail), 'delete has email');
ok(by('delete').includes('30 days'), 'delete 30 days');
ok(by('location').includes('while the app is open'), 'location while open');
ok(by('location').includes('Stop'), 'location Stop');
ok(by('location').includes('notification'), 'location notification');
ok(/customer account/i.test(all0()), 'mentions customer accounts');
ok(/email/i.test(by('what')), 'what mentions email');
ok(/scan/i.test(by('what')) && /camera[^\n]*scan|scan[^\n]*camera/i.test(by('what')), 'camera text mentions the scanner');
ok(/order link/i.test(by('what')), 'order link data mentioned');
ok(!/Customers do not sign in/i.test(all0()), 'no false customer claim');

const all = P.sections.map(text).join('\n');
const appJson = JSON.parse(fs.readFileSync(path.join(__dirname, '../app.json'), 'utf8'));
const need = { CAMERA: 'camera', RECORD_AUDIO: 'voice', ACCESS_FINE_LOCATION: 'location', ACCESS_COARSE_LOCATION: 'location',
  POST_NOTIFICATIONS: 'notification', FOREGROUND_SERVICE_LOCATION: 'location', FOREGROUND_SERVICE: 'location' };
for (const perm of appJson.expo.android.permissions) {
  ok(need[perm], `permission ${perm} has a mapping in this test`);
  ok(all.toLowerCase().includes(need[perm]), `${perm} needs a sentence with "${need[perm]}"`);
}
// Words we must only use in a "we do not" sentence.
for (const w of ['battery', 'advertis']) {
  const sentences = all.split(/(?<=[.!?])\s+|\n/).filter((s) => s.toLowerCase().includes(w));
  for (const s of sentences) ok(/\bnot\b/i.test(s), `"${w}" only in a "not" sentence: ${s}`);
}
ok(!/https?:\/\//.test(all), 'no links or third-party URLs in the text');
console.log(`${n}/${n} passed`);
