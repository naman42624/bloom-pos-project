// Play build configuration checks. Run: node scripts/test-play-config.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { applyPlayConfig } = require('../config/playConfig.js');
const appJson = require('../app.json');

const PERMS = ['ACCESS_COARSE_LOCATION', 'ACCESS_FINE_LOCATION', 'FOREGROUND_SERVICE',
  'FOREGROUND_SERVICE_LOCATION', 'CAMERA', 'RECORD_AUDIO', 'POST_NOTIFICATIONS'].sort();
const BG = 'android.permission.ACCESS_BACKGROUND_LOCATION';
let failed = 0;
function test(name, fn) {
  try { fn(); console.log('ok   ' + name); } catch (e) { failed++; console.log('FAIL ' + name + '\n     ' + e.message); }
}
const isCleartext = (p) => (Array.isArray(p) ? p[0] : p).startsWith('./plugins/withAndroidCleartext');
const prod = () => applyPlayConfig(appJson.expo, {});

test('production: no cleartext plugin', () => {
  assert.strictEqual(prod().plugins.filter(isCleartext).length, 0);
  assert.strictEqual(applyPlayConfig(appJson.expo, { APP_VARIANT: 'preview' }).plugins.filter(isCleartext).length, 0);
});
test('development: cleartext plugin present', () => {
  const r = applyPlayConfig(appJson.expo, { APP_VARIANT: 'development' });
  assert.strictEqual(r.plugins.filter(isCleartext).length, 1);
});
test('no firebase file, no googleServicesFile', () => {
  assert.strictEqual(prod().android.googleServicesFile, undefined);
});
test('firebase file path is passed through as given', () => {
  assert.strictEqual(applyPlayConfig(appJson.expo, { googleServicesFile: './google-services.json' }).android.googleServicesFile, './google-services.json');
  assert.strictEqual(applyPlayConfig(appJson.expo, { googleServicesFile: '/eas/tmp/abc/google-services.json' }).android.googleServicesFile, '/eas/tmp/abc/google-services.json');
  assert.strictEqual(applyPlayConfig(appJson.expo, { googleServicesFile: '' }).android.googleServicesFile, undefined);
  assert.strictEqual(applyPlayConfig({ ...appJson.expo, android: { ...appJson.expo.android, googleServicesFile: './x.json' } }, {}).android.googleServicesFile, undefined);
});
test('ids', () => {
  const r = prod();
  assert.strictEqual(r.android.package, 'com.flowerpoint.pos');
  assert.strictEqual(r.ios.bundleIdentifier, 'com.flowerpoint.pos');
});
test('permissions', () => {
  const r = prod();
  assert.deepStrictEqual([...r.android.permissions].sort(), PERMS);
  assert.ok(r.android.permissions.every((p) => !p.startsWith('android.permission.')));
  assert.ok(r.android.blockedPermissions.includes(BG));
});
test('no background location anywhere', () => {
  for (const env of [{}, { APP_VARIANT: 'development' }]) {
    const r = applyPlayConfig(appJson.expo, { ...env, googleServicesFile: './google-services.json' });
    const copy = JSON.parse(JSON.stringify(r));
    copy.android.blockedPermissions = copy.android.blockedPermissions.filter((p) => p !== BG);
    const s = JSON.stringify(copy);
    assert.ok(!s.includes('ACCESS_BACKGROUND_LOCATION'));
    assert.ok(!s.includes('"isAndroidBackgroundLocationEnabled":true'));
    assert.ok(!s.includes('"isIosBackgroundLocationEnabled":true'));
    const plist = r.ios.infoPlist || {};
    assert.ok(!Object.keys(plist).some((k) => k.startsWith('NSLocationAlways')));
    assert.ok(!(plist.UIBackgroundModes || []).includes('location'));
  }
});
test('allowBackup false, adaptive icon foreground is 1024x1024', () => {
  const r = prod();
  assert.strictEqual(r.android.allowBackup, false);
  assert.strictEqual(r.android.adaptiveIcon.foregroundImage, './assets/adaptive-icon-foreground.png');
  const buf = fs.readFileSync(path.join(__dirname, '..', 'assets', 'adaptive-icon-foreground.png'));
  assert.strictEqual(buf.readUInt32BE(16), 1024);
  assert.strictEqual(buf.readUInt32BE(20), 1024);
});
test('audio: no background playback, media-playback service blocked', () => {
  const r = prod();
  const audio = r.plugins.find((p) => Array.isArray(p) && p[0] === 'expo-audio');
  assert.ok(audio, 'expo-audio plugin present');
  assert.strictEqual(audio[1].enableBackgroundPlayback, false);
  assert.ok(r.android.blockedPermissions.includes('android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK'));
});
test('location prompt text matches the iOS usage description', () => {
  const r = prod();
  const loc = r.plugins.find((p) => Array.isArray(p) && p[0] === 'expo-location');
  assert.ok(loc, 'expo-location plugin present');
  assert.strictEqual(loc[1].locationWhenInUsePermission, r.ios.infoPlist.NSLocationWhenInUseUsageDescription);
});
test('input untouched', () => {
  const input = JSON.parse(JSON.stringify(appJson.expo));
  const before = JSON.parse(JSON.stringify(input));
  applyPlayConfig(input, { APP_VARIANT: 'development', googleServicesFile: './google-services.json' });
  assert.deepStrictEqual(input, before);
});
if (failed) { console.log(failed + ' failed'); process.exit(1); }
console.log('all passed');
