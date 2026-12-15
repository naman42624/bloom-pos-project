// Show customer must never use picture addresses handed over by the caller.
// Run: NODE_PATH="$PWD/node_modules" node scripts/test-gallery-show.js
const assert = require('assert');
const path = require('path');
const babel = require('@babel/core');

const file = path.join(__dirname, '../src/screens/GalleryShowScreen.js');
const { code } = babel.transformFileSync(file, { presets: ['babel-preset-expo'], babelrc: false, configFile: false });
const tests = [];
const test = (n, f) => tests.push({ n, f });

test('the screen reads only design ids from the route, never items or urls', () => {
  assert.ok(/route\.params\.designIds/.test(code), 'designIds not read');
  assert.ok(!/params\.items/.test(code), 'items still read from route params');
  assert.ok(!/params\.url|params\.display_url|params\.thumb_url/.test(code), 'urls read from route params');
});
test('pictures come from galleryCustomerView', () => {
  assert.ok(/galleryCustomerView/.test(code), 'galleryCustomerView not called');
});
test('display_url / thumb_url are read only from the customer view result', () => {
  const uses = code.match(/[\w$]+\.(display_url|thumb_url)/g) || [];
  assert.ok(uses.length > 0);
  uses.forEach((u) => assert.ok(/^m\./.test(u), `unexpected use: ${u}`));
  assert.ok(/forEach\(m=>/.test(code) || /forEach\(\(m\)=>/.test(code), 'm is not the customer view media row');
});
test('more than 60 designs says so plainly and offers no retry', () => {
  assert.ok(code.includes('Pick up to 60 designs to show.'));
  assert.ok(/toomany/.test(code));
  const g = require('fs').readFileSync(path.join(__dirname, '../src/screens/GalleryScreen.js'), 'utf8');
  assert.ok(/selected\.size > 60/.test(g) && g.includes('Pick up to 60 designs to show.'));
});
test('failure copy, retry and spinner are present', () => {
  assert.ok(code.includes("Couldn't load the pictures. Check the internet and try again."));
  assert.ok(/Try again/.test(code));
  assert.ok(/ActivityIndicator/.test(code));
});
test('no other screen sends items to GalleryShow', () => {
  const fs = require('fs');
  for (const f of ['GalleryScreen.js', 'GalleryDesignScreen.js']) {
    const src = fs.readFileSync(path.join(__dirname, '../src/screens', f), 'utf8');
    assert.ok(!/navigate\('GalleryShow', \{ items/.test(src), `${f} still passes items`);
    assert.ok(/navigate\('GalleryShow', \{ designIds/.test(src), `${f} does not pass designIds`);
  }
});

let failed = 0;
tests.forEach((t) => {
  try { t.f(); console.log('PASS', t.n); } catch (e) { failed += 1; console.log('FAIL', t.n, '-', e.message); }
});
console.log(`${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
