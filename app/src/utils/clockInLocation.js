// Shared by the Attendance switch and the auto clock-in hook: the person said Continue.
// Saves "yes", then asks the phone for location while the app is open (never in the background).
import { saveClockInChoice } from './locationNotice';

export async function askClockInLocation({ Location, storage, userId }) {
  await saveClockInChoice(storage, userId, 'yes');
  try {
    const result = await Location.requestForegroundPermissionsAsync();
    return result?.status === 'granted' ? 'granted' : 'denied';
  } catch (e) {
    return 'denied';
  }
}
