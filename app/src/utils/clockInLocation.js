// Shared by the Attendance switch and the auto clock-in hook: the person said Continue.
// Saves "yes", then asks the phone for location while the app is open (never in the background).
import { saveClockInChoice, notifyClockInChoiceChange } from './locationNotice';

export async function askClockInLocation({ Location, storage, userId }) {
  await saveClockInChoice(storage, userId, 'yes');
  let answer = 'denied';
  try {
    const result = await Location.requestForegroundPermissionsAsync();
    answer = result?.status === 'granted' ? 'granted' : 'denied';
  } catch (e) {
    answer = 'denied';
  }
  // The phone's answer is in now: let a running clock-in hook re-read it.
  notifyClockInChoiceChange(userId);
  return answer;
}
