// Development builds only: config/playConfig.js adds this plugin when APP_VARIANT=development.
// Release (preview/production) builds must never allow plain http traffic.
const { withAndroidManifest } = require('expo/config-plugins');

module.exports = function withAndroidCleartext(config) {
  return withAndroidManifest(config, (config) => {
    const app = config.modResults?.manifest?.application?.[0];
    if (!app) return config;

    app.$ = app.$ || {};
    app.$['android:usesCleartextTraffic'] = 'true';

    return config;
  });
};
