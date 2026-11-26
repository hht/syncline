// The README's Metro config; from this checkout it compiles the web wasm instead of downloading a release's.
const { getDefaultConfig } = require('expo/metro-config');
const { withSyncline } = require('syncline/metro');

module.exports = withSyncline(getDefaultConfig(__dirname));
