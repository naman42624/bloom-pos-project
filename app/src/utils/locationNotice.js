// Remembers, per person and device, the answer to "Clock in automatically?".
// `storage` is AsyncStorage-shaped ({ getItem, setItem }); passed in so tests need no phone.

const keyFor = (userId) => `@petal_location_notice:${userId}`;

// Lets the running clock-in hook hear about a change made elsewhere (the Attendance
// switch) at once, instead of at the next app open. fn(userId) is called after a save.
const listeners = new Set();

export function onClockInChoiceChange(fn) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export function notifyClockInChoiceChange(userId) {
  listeners.forEach((fn) => { try { fn(userId); } catch (e) { /* a listener must not break a save */ } });
}

export async function readClockInChoice(storage, userId) {
  try {
    const raw = await storage.getItem(keyFor(userId));
    if (!raw) return null;
    const value = JSON.parse(raw)?.clockIn;
    return value === 'yes' || value === 'no' ? value : null;
  } catch (e) {
    return null;
  }
}

export async function saveClockInChoice(storage, userId, choice) {
  try {
    await storage.setItem(keyFor(userId), JSON.stringify({ clockIn: choice }));
  } catch (e) {
    console.warn('Could not save the location answer', e?.message);
  }
  notifyClockInChoiceChange(userId);
}
