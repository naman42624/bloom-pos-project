const fs = require('fs');
const path = require('path');
const { applyPlayConfig } = require('./config/playConfig');

// app.json stays the static source; this adds the build-variant parts.
module.exports = ({ config }) =>
  applyPlayConfig(config, {
    APP_VARIANT: process.env.APP_VARIANT,
    hasGoogleServices: fs.existsSync(path.join(__dirname, 'google-services.json')),
  });
