// Checks the Play store text limits and the deletion link in the Play documents.
// Run: node scripts/test-store-listing.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const dir = path.join(__dirname, '../../docs/play-store');
const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8');
function block(md, name) {
  const m = md.match(new RegExp('```' + name + '\\n([\\s\\S]*?)\\n```'));
  assert.ok(m, 'missing ```' + name + ' block');
  return m[1];
}
let n = 0;
const ok = (c, msg) => { assert.ok(c, msg); n++; };
const listing = read('store-listing.md');
const title = block(listing, 'title');
const short = block(listing, 'short');
const full = block(listing, 'full');
ok(title === 'Flower point POS', 'title text');
ok(title.length <= 30, 'title <= 30');
ok(short.length > 0 && short.length <= 80, 'short <= 80 (' + short.length + ')');
ok(full.length > 0 && full.length <= 4000, 'full <= 4000 (' + full.length + ')');
ok(/\/privacy\b/.test(listing), 'listing has privacy URL');
ok(/naman\.b956@gmail\.com/.test(listing), 'listing has contact email');
for (const f of ['data-safety.md', 'declarations.md']) ok(read(f).includes('/privacy#delete'), f + ' has /privacy#delete');
for (const f of ['README.md', 'release-steps.md', 'tester-guide.md', 'closed-test-plan.md', 'phone-test-checklist.md']) ok(fs.existsSync(path.join(dir, f)), f + ' exists');
const root = path.join(__dirname, '../..');
for (const f of ['data-safety.md', 'declarations.md']) {
  for (const m of read(f).matchAll(/`((?:app|server)\/[^`\s]+)`/g)) {
    ok(fs.existsSync(path.join(root, m[1])), f + ' path exists: ' + m[1]);
  }
}
console.log(n + '/' + n + ' passed');
