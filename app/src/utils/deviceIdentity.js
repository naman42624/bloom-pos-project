// This install's own id (X-Device-Id) and, on an approved shop device, its
// shop-device key (X-Shop-Device). Sent on every request (services/api.js).
//
// Phones keep both in secure storage, the web build in AsyncStorage
// (localStorage). The id is made once per install; a shift pass works only
// from the phone that scanned (spec 2026-12-23 §4.3). The key is never logged.
//
// createDeviceIdentity takes its storage as arguments so plain node can test
// it (scripts/test-shift-gate.js); the app uses the shared instance below.

const ID_KEY_PLAIN = '@petal_device_id';
const ID_KEY_SECURE = 'petal_device_id';
const SHOP_KEY_PLAIN = '@petal_shop_device_key';
const SHOP_KEY_SECURE = 'petal_shop_device_key';
const ID_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const ID_LENGTH = 24;

function randomId() {
  const bytes = new Uint8Array(ID_LENGTH);
  try {
    globalThis.crypto.getRandomValues(bytes);
  } catch (e) {
    for (let i = 0; i < ID_LENGTH; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  // 64 characters: every byte maps evenly.
  return Array.from(bytes, (b) => ID_CHARS[b % 64]).join('');
}

function warn(what, e) {
  console.warn(`Device identity: ${what}:`, e && e.message ? e.message : String(e));
}

export function createDeviceIdentity({ plain, secure = null, isPhone = false }) {
  const useSecure = isPhone && !!secure;
  const read = (plainKey, secureKey) => (useSecure ? secure.getItemAsync(secureKey) : plain.getItem(plainKey));
  const write = (plainKey, secureKey, value) => (useSecure ? secure.setItemAsync(secureKey, value) : plain.setItem(plainKey, value));
  const remove = (plainKey, secureKey) => (useSecure ? secure.deleteItemAsync(secureKey) : plain.removeItem(plainKey));

  let deviceId = null;
  let idPending = null;
  let shopKey; // undefined = not read yet, null = none
  let keyPending = null;

  function getDeviceId() {
    if (deviceId) return Promise.resolve(deviceId);
    if (!idPending) {
      idPending = (async () => {
        let stored = null;
        try {
          stored = await read(ID_KEY_PLAIN, ID_KEY_SECURE);
        } catch (e) {
          warn('could not read the device id', e);
        }
        if (typeof stored === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(stored)) {
          deviceId = stored;
          return deviceId;
        }
        // Storage blocked: the new id still holds for the rest of this run.
        deviceId = randomId();
        try {
          await write(ID_KEY_PLAIN, ID_KEY_SECURE, deviceId);
        } catch (e) {
          warn('could not save the device id', e);
        }
        return deviceId;
      })().finally(() => { idPending = null; });
    }
    return idPending;
  }

  function getShopDeviceKey() {
    if (shopKey !== undefined) return Promise.resolve(shopKey);
    if (!keyPending) {
      keyPending = (async () => {
        let stored = null;
        try {
          stored = await read(SHOP_KEY_PLAIN, SHOP_KEY_SECURE);
        } catch (e) {
          warn('could not read the shop device key', e);
        }
        if (shopKey === undefined) shopKey = typeof stored === 'string' && stored ? stored : null;
        return shopKey;
      })().finally(() => { keyPending = null; });
    }
    return keyPending;
  }

  async function setShopDeviceKey(key) {
    shopKey = key ? String(key) : null;
    if (!shopKey) return clearShopDeviceKey();
    await write(SHOP_KEY_PLAIN, SHOP_KEY_SECURE, shopKey); // a failed save is the caller's to report
    return undefined;
  }

  async function clearShopDeviceKey() {
    shopKey = null;
    try {
      await remove(SHOP_KEY_PLAIN, SHOP_KEY_SECURE);
    } catch (e) {
      warn('could not clear the shop device key', e);
    }
  }

  async function deviceHeaders() {
    const [id, key] = await Promise.all([getDeviceId(), getShopDeviceKey()]);
    const headers = { 'X-Device-Id': id };
    if (key) headers['X-Shop-Device'] = key;
    return headers;
  }

  return { getDeviceId, getShopDeviceKey, setShopDeviceKey, clearShopDeviceKey, deviceHeaders };
}

// ─── Shared instance for the app ─────────────────────────────
let shared = null;
function instance() {
  if (!shared) {
    const { Platform } = require('react-native');
    const AsyncStorage = require('@react-native-async-storage/async-storage').default;
    const isPhone = Platform.OS !== 'web';
    // Never loaded on web.
    const secure = isPhone ? require('expo-secure-store') : null;
    shared = createDeviceIdentity({ plain: AsyncStorage, secure, isPhone });
  }
  return shared;
}

export const getDeviceId = () => instance().getDeviceId();
export const getShopDeviceKey = () => instance().getShopDeviceKey();
export const setShopDeviceKey = (key) => instance().setShopDeviceKey(key);
export const clearShopDeviceKey = () => instance().clearShopDeviceKey();
// Never throws: a request must still go out if storage misbehaves.
export async function deviceHeaders() {
  try {
    return await instance().deviceHeaders();
  } catch (e) {
    warn('could not build device headers', e);
    return {};
  }
}
