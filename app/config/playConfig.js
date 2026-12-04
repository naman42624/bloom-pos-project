// Turns the static app.json config into the build config for Google Play.
// Pure: returns a new object and never changes its input.
const CLEARTEXT_PLUGIN = './plugins/withAndroidCleartext';

function applyPlayConfig(config, env) {
  const out = JSON.parse(JSON.stringify(config));
  const { APP_VARIANT, hasGoogleServices } = env || {};
  out.plugins = (out.plugins || []).filter((p) => {
    const name = Array.isArray(p) ? p[0] : p;
    return name !== CLEARTEXT_PLUGIN;
  });
  // Plain http is allowed only in development builds that talk to a local server.
  if (APP_VARIANT === 'development') out.plugins.unshift(CLEARTEXT_PLUGIN);
  out.android = out.android || {};
  if (hasGoogleServices) out.android.googleServicesFile = './google-services.json';
  else delete out.android.googleServicesFile;
  return out;
}

module.exports = { applyPlayConfig };
