const fs = require('fs');
const path = require('path');
const { applyPlayConfig } = require('./config/playConfig');

// google-services.json is git-ignored, so EAS never uploads it. On EAS the
// file comes from a secret file variable that holds its path; the owner
// creates it once with:
//   eas env:create --name GOOGLE_SERVICES_JSON --type file --visibility secret
// Locally, ./google-services.json is used when it exists. Otherwise none.
function pickGoogleServicesFile() {
  if (process.env.GOOGLE_SERVICES_JSON) return process.env.GOOGLE_SERVICES_JSON;
  if (fs.existsSync(path.join(__dirname, 'google-services.json'))) return './google-services.json';
  return undefined;
}

// app.json stays the static source; this adds the build-variant parts.
module.exports = ({ config }) =>
  applyPlayConfig(config, {
    APP_VARIANT: process.env.APP_VARIANT,
    googleServicesFile: pickGoogleServicesFile(),
  });
