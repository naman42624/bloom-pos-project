// Where the login token lives. Phones: secure storage only (never plain storage).
// Web: AsyncStorage key '@bloomcart_token', exactly as before.
const LEGACY_KEY = '@bloomcart_token';
const SECURE_KEY = 'bloomcart_token';

function createTokenStore({ secure, legacy, isPhone }) {
  let legacyDone = false; // old plain key already dealt with in this run
  async function readToken() {
    if (!isPhone) return legacy.getItem(LEGACY_KEY);
    let token = null;
    try {
      token = await secure.getItemAsync(SECURE_KEY);
    } catch (e) {
      return null; // locked or broken keystore: treat as signed out
    }
    if (legacyDone) return token || null;
    let old = null;
    try { old = await legacy.getItem(LEGACY_KEY); } catch (e) { old = null; }
    if (old == null) { legacyDone = true; return token || null; }
    legacyDone = true;
    if (token) {
      try { await legacy.removeItem(LEGACY_KEY); } catch (e) {}
      return token;
    }
    // One-time move from an older build that kept the token in plain storage.
    let moved = false;
    try { await secure.setItemAsync(SECURE_KEY, old); moved = true; } catch (e) {}
    try { await legacy.removeItem(LEGACY_KEY); } catch (e) {}
    return moved ? old : null;
  }

  async function saveToken(token) {
    if (!isPhone) return legacy.setItem(LEGACY_KEY, token);
    legacyDone = false;
    await secure.setItemAsync(SECURE_KEY, token); // throws to the caller; no plain fallback
    try { await legacy.removeItem(LEGACY_KEY); } catch (e) {}
  }

  async function clearToken() {
    if (!isPhone) return legacy.removeItem(LEGACY_KEY);
    try { await secure.deleteItemAsync(SECURE_KEY); } catch (e) {}
    try { await legacy.removeItem(LEGACY_KEY); } catch (e) {}
  }

  return { readToken, saveToken, clearToken };
}

module.exports = { createTokenStore, LEGACY_KEY, SECURE_KEY };
