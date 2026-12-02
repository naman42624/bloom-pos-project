import { Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import Constants from 'expo-constants';
import api from './api';
import { makePushLine, makeTapHolder, shouldAsk, shouldShowSystem, wantsPush } from '../utils/pushRules';
import { parseData } from '../utils/alertRules';

// Phone push on the installed app. On web and in Expo Go everything here does
// nothing, and the native library is never loaded. A push token is never logged.
const STORAGE_KEY_ASKED = '@petal_push_asked';
const STORAGE_KEY_TAP = '@petal_push_tap'; // the last tap handled, so a relaunch cannot repeat it
const LOGOUT_WAIT_MS = 3000;

let lib;
function native() {
  if (Platform.OS === 'web') return null;
  if (lib === undefined) {
    lib = null;
    try {
      if (Constants.appOwnership !== 'expo') lib = require('expo-notifications');
    } catch (e) {
      console.warn('Push is not available:', e && e.message);
    }
  }
  return lib;
}

// What the signed-in app looks like now; the push hook keeps it up to date.
const NOBODY = { userId: null, locked: true, connected: false, keys: [], isReady: () => false, open: () => {}, onUrgent: () => {} };
let now = NOBODY;

export function setPushState(next) {
  now = next || NOBODY;
}

// ─── While the app is open ───────────────────────────────────
try {
  native()?.setNotificationHandler({
    handleNotification: async (notification) => {
      const content = notification.request.content;
      const data = parseData(content.data);
      const show = shouldShowSystem(data, now);
      if (data.priority === 'urgent' && Number(data.userId) === Number(now.userId)) {
        try { now.onUrgent({ title: content.title, body: content.body, data }, show); } catch { /* the phone still answers below */ }
      }
      return { shouldShowBanner: show, shouldShowList: show, shouldPlaySound: show, shouldSetBadge: show };
    },
  });
} catch (e) {
  console.warn('Notification handler setup skipped:', e?.message || e);
}

// ─── Taps ────────────────────────────────────────────────────
const taps = makeTapHolder({
  state: () => ({ userId: now.userId, locked: now.locked, ready: now.isReady() }),
  open: (tap) => now.open(tap),
  readDone: () => AsyncStorage.getItem(STORAGE_KEY_TAP),
  saveDone: (id) => { AsyncStorage.setItem(STORAGE_KEY_TAP, id).catch(() => {}); },
});

export const flushTaps = taps.flush;

// Taps from now on, and the one that started the app. Returns a stop function.
export function watchTaps() {
  const N = native();
  if (!N) return () => {};
  const take = (response) => {
    // The tap is kept here now; the phone must not hand it over again.
    try { N.clearLastNotificationResponse(); } catch { /* nothing to clear */ }
    taps.take(response);
  };
  try {
    const sub = N.addNotificationResponseReceivedListener(take);
    const first = N.getLastNotificationResponse();
    if (first) take(first);
    return () => sub.remove();
  } catch (e) {
    console.warn('Push taps are not available:', e?.message || e);
    return () => {};
  }
}

// ─── This phone's token ──────────────────────────────────────
const line = makePushLine({
  register: (token, session) => api.registerPushToken(token, Platform.OS, session),
  unregister: (token, session) => api.unregisterPushToken(token, session),
});

// Channels first: Android 13 needs one before it asks, and an urgent push to a
// channel that does not exist would be silent.
async function makeChannels(N) {
  if (Platform.OS !== 'android') return;
  const look = { importance: N.AndroidImportance.MAX, vibrationPattern: [0, 250, 250, 250], lightColor: '#FF231F7C' };
  // No sound named = the phone's own notification sound.
  await N.setNotificationChannelAsync('urgent', { ...look, name: 'Urgent alerts', enableVibrate: true });
  await N.setNotificationChannelAsync('default', { ...look, name: 'Default' });
}

async function allowed(N, locked) {
  const p = await N.getPermissionsAsync();
  if (p.granted) return true;
  let asked = true; // not readable: do not ask
  try { asked = (await AsyncStorage.getItem(STORAGE_KEY_ASKED)) === '1'; } catch { /* keep */ }
  if (!shouldAsk({ granted: false, canAskAgain: p.canAskAgain, asked, locked })) return false;
  await AsyncStorage.setItem(STORAGE_KEY_ASKED, '1');
  return (await N.requestPermissionsAsync()).granted;
}

function clearTray() {
  native()?.dismissAllNotificationsAsync().catch(() => {});
}

let person = null; // whose phone it is now
let session = null;
let working = null; // the session whose token is being fetched

// Signed in, switched by PIN, unlocked, or back in the app: make sure pushes
// come to this person. Safe to call often; never throws.
export async function syncPush({ userId, token: sessionToken, role, locked }) {
  const N = native();
  if (!N || !userId || !sessionToken) return;
  // The last person's alerts must not wait in the next person's tray.
  if (person !== null && person !== userId) clearTray();
  person = userId;
  session = sessionToken;
  if (!wantsPush(role)) { line.leave(LOGOUT_WAIT_MS); return; }
  line.signIn(sessionToken);
  if (working === sessionToken) return;
  working = sessionToken;
  try {
    if (!require('expo-device').isDevice) return; // no push on a simulator
    await makeChannels(N);
    if (!(await allowed(N, locked))) return;
    const projectId = Constants.expoConfig?.extra?.eas?.projectId ?? Constants.easConfig?.projectId;
    const { data } = await N.getExpoPushTokenAsync(projectId ? { projectId } : {});
    if (session === sessionToken) await line.add(data, sessionToken);
  } catch (err) {
    // No internet, or push is not set up for this build: tried again later.
    console.log('Push registration skipped:', err?.code || 'error');
  } finally {
    if (working === sessionToken) working = null;
  }
}

// Logout: take this phone off the person's list while their session still
// works. At most 3 s; never throws.
export async function leavePush() {
  if (!native() || person === null) return;
  person = null;
  session = null;
  clearTray();
  await line.leave(LOGOUT_WAIT_MS);
}
