// Remembers, per person and device, the answer to "Clock in automatically?".
// `storage` is AsyncStorage-shaped ({ getItem, setItem }); passed in so tests need no phone.

const keyFor = (userId) => `@petal_location_notice:${userId}`;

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
}
