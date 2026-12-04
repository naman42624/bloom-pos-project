import { useEffect, useRef, useState, useCallback } from 'react';
import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import { AppState } from 'react-native';
import { API_BASE_URL } from '../services/api';
import { readToken } from '../services/tokenStore';
import { createLocationTaskHandler, shouldRunForUser } from '../utils/riderSharing';

// A rider chooses when to share their location (the "Share my location" card on
// My Deliveries). While on, Android runs a foreground service with a notification
// that stays until Stop. It stops by itself when the server says no delivery is out
// any more, when the token is gone or refused, or when the person on the phone changes.
// Only the "while using the app" permission is asked; never background location.
const TASK = 'BLOOMCART_DELIVERY_LOCATION_TASK';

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
    announce(false);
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

try {
  if (!TaskManager.isTaskDefined || !TaskManager.isTaskDefined(TASK)) {
    TaskManager.defineTask(TASK, createLocationTaskHandler({
      readToken,
      post: postLocation,
      stop: stopSharing,
      log: (...a) => console.warn(...a),
    }));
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

  // Not a rider (or nobody signed in): never leave sharing on.
  useEffect(() => {
    if (!shouldRunForUser(user)) stopSharing();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, user?.role]);

  // Sign-out or PIN switch remounts the navigator: stop. An app kill runs no JS, so
  // sharing carries on and the card shows it again on reopen.
  useEffect(() => () => { stopSharing(); }, []);

  const begin = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    try {
      let status = null;
      try {
        status = (await Location.requestForegroundPermissionsAsync())?.status || null;
      } catch (e) { status = null; }
      if (status !== 'granted') { setRefused(true); return; }
      setRefused(false);
      if (!(await isSharing())) {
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
      setSharing(await isSharing());
    } finally {
      busy.current = false;
    }
  }, []);

  const start = useCallback(async () => {
    if (!allowed) return;
    if (acceptedThisSession.has(userId)) { await begin(); return; }
    setNoticeVisible(true);
  }, [allowed, userId, begin]);

  const stop = useCallback(async () => {
    await stopSharing();
    setSharing(false);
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
    start,
    stop,
    notice: allowed ? { visible: noticeVisible, onContinue, onNotNow } : null,
  };
}
