import { useEffect, useRef, useState, useCallback } from 'react';
import * as Location from 'expo-location';
import { AppState } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import api from '../services/api';
import { nextGeofenceEvents, canAutoClockIn, decideClockInWatch } from '../utils/geofenceRule';
import { readClockInChoice, saveClockInChoice, onClockInChoiceChange } from '../utils/locationNotice';
import { askClockInLocation } from '../utils/clockInLocation';

// Clocks staff in while the app is open at the shop. Location is used only while the
// app is on screen: the watcher stops in the background and starts again on return.
// Returns { notice } for the plain-words sheet shown before the phone's own question.
export default function useGeofence({ user, locations, enabled = true }) {
  const userId = user?.id;
  const allowed = !!enabled && !!userId && canAutoClockIn(user?.role) && !!locations && locations.length > 0;
  const [appActive, setAppActive] = useState(AppState.currentState === 'active');
  const [choice, setChoice] = useState(null);
  const [permission, setPermission] = useState(null);
  const [loaded, setLoaded] = useState(false);
  const [changeCount, setChangeCount] = useState(0);
  const locationsRef = useRef(locations);
  locationsRef.current = locations;

  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => setAppActive(s === 'active'));
    return () => sub?.remove();
  }, []);

  // The Attendance switch (or this hook's own notice) saved a new answer: re-read at once,
  // so turning it off stops the watcher now and turning it on starts it now.
  useEffect(() => onClockInChoiceChange((changedId) => {
    if (String(changedId) === String(userId)) setChangeCount((n) => n + 1);
  }), [userId]);

  // Read the saved answer and the phone's permission whenever the app comes to the
  // front, and whenever the saved answer changes.
  useEffect(() => {
    if (!allowed || !appActive) return undefined;
    let cancelled = false;
    (async () => {
      const saved = await readClockInChoice(AsyncStorage, userId);
      let status = null;
      try {
        status = (await Location.getForegroundPermissionsAsync())?.status || null;
      } catch (e) { /* treated as not granted */ }
      if (cancelled) return;
      setChoice(saved);
      setPermission(status);
      setLoaded(true);
    })();
    return () => { cancelled = true; };
  }, [allowed, appActive, userId, changeCount]);

  const action = loaded
    ? decideClockInWatch({ enabled: allowed, appActive, choice, permission })
    : 'idle';

  useEffect(() => {
    if (action !== 'watch') return undefined;
    let cancelled = false;
    let subscription = null;
    let insideId = null; // reset on every start: a fresh open inside the shop sends one enter
    let chain = Promise.resolve(); // keeps events in order across positions

    const handlePosition = (position) => {
      if (cancelled) return;
      const { insideId: nowInside, events } = nextGeofenceEvents(insideId, position?.coords, locationsRef.current);
      insideId = nowInside;
      chain = chain.then(async () => {
        for (const { location, event_type } of events) {
          try {
            await api.recordGeofenceEvent({
              location_id: location.id,
              event_type,
              latitude: position?.coords?.latitude ?? null,
              longitude: position?.coords?.longitude ?? null,
            });
          } catch (e) {
            console.warn('Clock-in event not sent', e?.message || e);
          }
        }
      });
    };

    Location.watchPositionAsync(
      { accuracy: Location.Accuracy.High, timeInterval: 30000, distanceInterval: 20 },
      handlePosition
    ).then((sub) => {
      if (cancelled) sub?.remove?.(); else subscription = sub;
    }).catch((e) => console.warn('Location watch not started', e?.message || e));

    // One position straight away, so a short open at the shop still gets a first fix.
    Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced })
      .then(handlePosition)
      .catch((e) => console.warn('First location not read', e?.message || e));

    return () => {
      cancelled = true;
      subscription?.remove?.();
      subscription = null;
    };
  }, [action]);

  const onContinue = useCallback(async () => {
    setChoice('yes'); // hides the notice at once
    const result = await askClockInLocation({ Location, storage: AsyncStorage, userId });
    setPermission(result === 'granted' ? 'granted' : 'denied');
  }, [userId]);

  const onNotNow = useCallback(async () => {
    setChoice('no');
    await saveClockInChoice(AsyncStorage, userId, 'no');
  }, [userId]);

  return { notice: { visible: action === 'ask', onContinue, onNotNow } };
}
