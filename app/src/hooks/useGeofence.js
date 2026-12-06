import { useEffect, useRef, useCallback } from 'react';
import api from '../services/api';
import { nextGeofenceEvents, canAutoClockIn } from '../utils/geofenceRule';

const WEB_GEOFENCE_INTERVAL = 30000;

export default function useGeofence({ user, locations, enabled = true }) {
  const isMonitoring = useRef(false);
  const watchIdRef = useRef(null);
  const lastInsideLocationIdRef = useRef(null);

  const stopGeofencing = useCallback(() => {
    if (watchIdRef.current != null && typeof navigator !== 'undefined' && navigator.geolocation?.clearWatch) {
      navigator.geolocation.clearWatch(watchIdRef.current);
    }
    watchIdRef.current = null;
    isMonitoring.current = false;
    lastInsideLocationIdRef.current = null;
  }, []);

  const emitGeofenceEvent = useCallback(async (location, eventType, position) => {
    try {
      await api.recordGeofenceEvent({
        location_id: location.id,
        event_type: eventType,
        latitude: position?.coords?.latitude ?? null,
        longitude: position?.coords?.longitude ?? null,
      });
    } catch (error) {
      console.error('Failed to record web geofence event:', error);
    }
  }, []);

  const startGeofencing = useCallback(async () => {
    // Owner, counter staff (shared counter device), customers and helpers are not
    // clocked in by location; see canAutoClockIn.
    if (!enabled || !user || !canAutoClockIn(user.role)) return;
    if (!locations || locations.length === 0) return;
    if (isMonitoring.current) return;
    if (typeof navigator === 'undefined' || !navigator.geolocation?.watchPosition) return;

    const handlePosition = async (position) => {
      const { insideId, events } = nextGeofenceEvents(
        lastInsideLocationIdRef.current,
        position?.coords,
        locations
      );
      lastInsideLocationIdRef.current = insideId;
      for (const { location, event_type } of events) {
        await emitGeofenceEvent(location, event_type, position);
      }
    };

    const handleError = (error) => {
      console.warn('Web geofence watcher unavailable:', error?.message || error);
    };

    try {
      watchIdRef.current = navigator.geolocation.watchPosition(
        handlePosition,
        handleError,
        { enableHighAccuracy: true, maximumAge: WEB_GEOFENCE_INTERVAL, timeout: WEB_GEOFENCE_INTERVAL }
      );
      isMonitoring.current = true;

      navigator.geolocation.getCurrentPosition(
        handlePosition,
        handleError,
        { enableHighAccuracy: true, maximumAge: WEB_GEOFENCE_INTERVAL, timeout: WEB_GEOFENCE_INTERVAL }
      );
    } catch (error) {
      console.error('Failed to start web geofencing:', error);
      stopGeofencing();
    }
  }, [enabled, emitGeofenceEvent, locations, stopGeofencing, user]);

  useEffect(() => {
    startGeofencing();
    return () => {
      stopGeofencing();
    };
  }, [startGeofencing, stopGeofencing]);

  return { isMonitoring: isMonitoring.current, startGeofencing, stopGeofencing };
}
