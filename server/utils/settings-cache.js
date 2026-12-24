// A short in-memory cache for settings read on every gallery request (who may
// see the gallery, the watermark settings). Cleared whenever the owner changes
// a setting or the watermark logo; otherwise a value is at most 30 s old.
const SETTINGS_CACHE_MS = 30 * 1000;

const cache = new Map(); // name -> { value, at }
let generation = 0; // stops a read in flight from caching a value already changed

// The cached value of `name`, or load() when missing or stale.
async function cachedSetting(name, load) {
  const hit = cache.get(name);
  if (hit && Date.now() - hit.at < SETTINGS_CACHE_MS) return hit.value;
  const mine = generation;
  const value = await load();
  if (mine === generation) cache.set(name, { value, at: Date.now() });
  return value;
}

// Call after any setting changes.
function clearSettingsCache() {
  generation += 1;
  cache.clear();
}

module.exports = { SETTINGS_CACHE_MS, cachedSetting, clearSettingsCache };
