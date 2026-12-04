import { useEffect, useRef, useState, useCallback } from 'react';
import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import { AppState } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { API_BASE_URL } from '../services/api';
import { readToken } from '../services/tokenStore';
import { createLocationTaskHandler, shouldRunForUser, sharingPersonMatches } from '../utils/riderSharing';

// A rider chooses when to share their location (the "Share my location" card on
// My Deliveries). While on, Android runs a foreground service with a notification
// that stays until Stop. It stops by itself when the server says no delivery is out
// any more, when the token is gone or refused, or when the person on the phone changes
// (sign-out, or someone else signs in). Closing the app does not stop it: the service
// keeps running until Stop. Only the "while using the app" permission is asked.
const TASK = 'BLOOMCART_DELIVERY_LOCATION_TASK';
// Who started sharing on this phone.
const SHARING_USER_KEY = '@petal_rider_sharing_user';
// Set once the server said a delivery is out during this run; cleared on Start and Stop.
// Kept on the phone so a restarted service still stops when deliveries are done.
const SAW_ACTIVE_KEY = '@petal_rider_sharing_saw_active';
// Where AuthContext keeps the signed-in user (STORAGE_KEY_USER there).
const SIGNED_IN_USER_KEY = '@bloomcart_user';

async function readSharingUserId() {
  return AsyncStorage.getItem(SHARING_USER_KEY);
}

async function readSawActive() {
  return (await AsyncStorage.getItem(SAW_ACTIVE_KEY)) === '1';
}

async function writeSawActive(on) {
  if (on) await AsyncStorage.setItem(SAW_ACTIVE_KEY, '1');
  else await AsyncStorage.removeItem(SAW_ACTIVE_KEY);
}

async function readSignedInUser() {
  const json = await AsyncStorage.getItem(SIGNED_IN_USER_KEY);
  return json ? JSON.parse(json) : null;
}

// Tells a mounted hook that sharing stopped (for example, the task stopped itself).
const listeners = new Set();
const announce = (on) => listeners.forEach((fn) => { try { fn(on); } catch (e) { /* ignore */ } });

// People who already said "Start sharing" on the notice since the app opened.
const acceptedThisSession = new Set();

// A stop that is still running (sign-out cleanup); the next mount waits for it.
let pendingStop = Promise.resolve();

async function isSharing() {
  try { return !!(await Location.hasStartedLocationUpdatesAsync(TASK)); } catch (e) { return false; }
}

async function stopSharing() {
  const run = (async () => {
    try {
      if (await isSharing()) await Location.stopLocationUpdatesAsync(TASK);
    } catch (e) {
      console.warn('Location sharing not stopped', e?.message || e);
    }
    try { await AsyncStorage.removeItem(SHARING_USER_KEY); } catch (e) { /* the task then sees no sharer and stops */ }
    try { await AsyncStorage.removeItem(SAW_ACTIVE_KEY); } catch (e) { /* Start clears it too */ }
    announce(await isSharing());
  })();
  pendingStop = pendingStop.then(() => run);
  return run;
}

// Uses fetch with the saved token, not the api singleton: when Android starts the
// task without the app on screen, that singleton has no token yet.
async function postLocation(token, body) {
  const res = await fetch(`${API_BASE_URL}/delivery-tracking/location`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch (e) { json = null; }
  return { status: res.status, body: json };
}

const taskHandler = createLocationTaskHandler({
  readToken,
  readSharingUserId,
  readSignedInUser,
  post: postLocation,
  stop: stopSharing,
  readSawActive,
  writeSawActive,
  log: (...a) => console.warn(...a),
});

// Sign-out calls this (AuthContext) before the session is cleared. Never throws.
export async function stopRiderSharing() {
  try { await stopSharing(); } catch (e) { /* sign-out must carry on */ }
}

try {
  if (!TaskManager.isTaskDefined || !TaskManager.isTaskDefined(TASK)) {
    TaskManager.defineTask(TASK, taskHandler);
  }
} catch (e) {
  console.warn('Delivery location task registration skipped:', e?.message || e);
}

export default function useDeliveryTracking({ user, enabled = false }) {
  const userId = user?.id;
  const allowed = !!enabled && shouldRunForUser(user);
  const [sharing, setSharing] = useState(false);
  const [refused, setRefused] = useState(false);
  const [noticeVisible, setNoticeVisible] = useState(false);
  const [startFailed, setStartFailed] = useState(false);
  const busy = useRef(false);

  // Keep the card in step with the service (it may stop itself while the app is away).
  const refresh = useCallback(async () => {
    await pendingStop;
    setSharing(await isSharing());
    if (allowed) {
      try {
        const p = await Location.getForegroundPermissionsAsync();
        if (p?.status === 'granted') setRefused(false);
      } catch (e) { /* keep as is */ }
    }
  }, [allowed]);

  useEffect(() => {
    let alive = true;
    const onChange = (on) => { if (alive) setSharing(on); };
    listeners.add(onChange);
    refresh();
    const sub = AppState.addEventListener('change', (s) => { if (s === 'active') refresh(); });
    return () => {
      alive = false;
      listeners.delete(onChange);
      sub?.remove();
    };
  }, [refresh]);

  // On open and whenever the person changes: if sharing is running for someone else
  // (or the person is not a rider), stop it. Unmounting does not stop it: Android can
  // drop the screen while the service carries on, and the rider still wants it on.
  const userRole = user?.role;
  useEffect(() => {
    let cancelled = false;
    (async () => {
      await pendingStop;
      if (cancelled || !(await isSharing())) return;
      let sharingId = null;
      try { sharingId = await readSharingUserId(); } catch (e) { sharingId = null; }
      if (cancelled) return;
      if (!sharingPersonMatches(sharingId, userId ? { id: userId, role: userRole } : null)) {
        await stopSharing();
      }
    })();
    return () => { cancelled = true; };
  }, [userId, userRole]);

  const begin = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    try {
      let status = null;
      try {
        status = (await Location.requestForegroundPermissionsAsync())?.status || null;
      } catch (e) { status = null; }
      setStartFailed(false);
      if (status !== 'granted') { setRefused(true); return; }
      setRefused(false);
      if (!(await isSharing())) {
        await AsyncStorage.setItem(SHARING_USER_KEY, String(userId));
        await taskHandler.reset();
        await Location.startLocationUpdatesAsync(TASK, {
          accuracy: Location.Accuracy.High,
          timeInterval: 30000,
          distanceInterval: 20,
          foregroundService: {
            notificationTitle: 'Flower point',
            notificationBody: 'Sharing your location for deliveries',
            notificationColor: '#E91E63',
            killServiceOnDestroy: false,
          },
        });
      }
      setSharing(await isSharing());
    } catch (e) {
      console.warn('Location sharing not started', e?.message || e);
      const on = await isSharing();
      setSharing(on);
      if (!on) setStartFailed(true); // the card shows a plain "try again" line
    } finally {
      busy.current = false;
    }
  }, [userId]);

  const start = useCallback(async () => {
    if (!allowed) return;
    if (acceptedThisSession.has(userId)) { await begin(); return; }
    setNoticeVisible(true);
  }, [allowed, userId, begin]);

  const stop = useCallback(async () => {
    setStartFailed(false);
    await stopSharing();
    setSharing(await isSharing());
  }, []);

  const onContinue = useCallback(async () => {
    setNoticeVisible(false);
    acceptedThisSession.add(userId);
    await begin();
  }, [userId, begin]);

  const onNotNow = useCallback(() => setNoticeVisible(false), []);

  return {
    sharing,
    refused,
    startFailed,
    available: allowed,
    start,
    stop,
    notice: allowed ? { visible: noticeVisible, onContinue, onNotNow } : null,
  };
}
