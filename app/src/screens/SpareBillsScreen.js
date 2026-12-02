/* Spare bills moved into Accounting's Spares tab (bills PR 3, 2026-11-30).
 * The SpareBills route stays registered so old reminders, an old dashboard
 * and old links still land in the right place: it replaces itself with
 * Accounting on the Spares tab, passing its params ({ day, locationId })
 * through.
 */
import { useEffect } from 'react';

export default function SpareBillsScreen({ navigation, route }) {
  useEffect(() => {
    navigation.replace('Accounting', { ...(route?.params || {}), tab: 'spares' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return null;
}
