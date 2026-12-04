// One geofence rule shared by the web hook and the phone hook.

const AUTO_CLOCK_IN_ROLES = ['manager', 'employee', 'florist_staff', 'delivery_partner'];

export function canAutoClockIn(role) {
  return AUTO_CLOCK_IN_ROLES.includes(role);
}

function haversineMeters(lat1, lon1, lat2, lon2) {
  const earthRadius = 6371000;
  const toRadians = (deg) => (deg * Math.PI) / 180;
  const deltaLat = toRadians(lat2 - lat1);
  const deltaLon = toRadians(lon2 - lon1);
  const a = Math.sin(deltaLat / 2) * Math.sin(deltaLat / 2)
    + Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2))
    * Math.sin(deltaLon / 2) * Math.sin(deltaLon / 2);
  return earthRadius * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// coords: { latitude, longitude }. Shops only; nearest wins.
export function findContainingLocation(coords, locations) {
  if (!coords || !locations?.length) return null;
  const { latitude, longitude } = coords;
  if (latitude == null || longitude == null) return null;

  const shopLocations = locations
    .filter((location) => location?.type === 'shop' && location?.latitude && location?.longitude)
    .map((location) => {
      const radius = Number(location.geofence_radius || 100);
      const distance = haversineMeters(latitude, longitude, Number(location.latitude), Number(location.longitude));
      return distance <= radius ? { location, distance } : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.distance - b.distance);

  return shopLocations[0]?.location || null;
}

// Events to send, in order, when the person is now at `coords`.
export function nextGeofenceEvents(prevLocationId, coords, locations) {
  const containing = findContainingLocation(coords, locations);
  const insideId = containing?.id || null;
  const events = [];
  const previous = prevLocationId
    ? (locations || []).find((location) => location.id === prevLocationId)
    : null;

  if (insideId && prevLocationId !== insideId) {
    if (previous) events.push({ location: previous, event_type: 'exit' });
    events.push({ location: containing, event_type: 'enter' });
  } else if (!insideId && prevLocationId) {
    if (previous) events.push({ location: previous, event_type: 'exit' });
  }
  return { insideId, events };
}

// What the phone app should do right now about automatic clock-in.
// choice: 'yes' | 'no' | null (never answered). permission: 'granted' or anything else.
// Returns 'idle' (do nothing), 'ask' (show the plain-words notice) or 'watch' (follow location).
// A saved 'yes' without permission is 'idle': the person already answered, Attendance shows the Settings line.
export function decideClockInWatch({ enabled, appActive, choice, permission }) {
  if (!enabled || !appActive) return 'idle';
  if (choice === 'no') return 'idle';
  if (choice !== 'yes') return 'ask';
  return permission === 'granted' ? 'watch' : 'idle';
}
