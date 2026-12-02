import { useEffect, useRef } from 'react';
import { AppState, Platform } from 'react-native';
import api from '../services/api';
import { useAuth } from '../context/AuthContext';
import { useLive } from '../context/LiveContext';
import { useAlerts } from '../context/AlertContext';
import { navigationRef, openTarget } from '../navigation/navigationRef';
import { notificationTarget, notificationListTarget } from '../utils/notificationTarget';
import { alertKeyOf } from '../utils/alertRules';
import { pushKeys } from '../utils/pushRules';
import { setPushState, flushTaps, watchTaps, syncPush } from '../services/pushDevice';

// Back from the background the idle lock may be about to fall: let it go first.
const SETTLE_MS = 500;
const RETRY_MS = 60 * 1000;

// Phone push for the signed-in person. Mount once, inside AlertProvider and
// outside the screens. Nothing happens on web.
export default function usePushNotifications() {
  const { user, token, locked } = useAuth();
  const { connected } = useLive();
  const { list, markSeen, addPushed } = useAlerts();
  const on = Platform.OS !== 'web';
  const settledAt = useRef(0);

  const open = ({ data }) => {
    const urgent = data.priority === 'urgent';
    const id = Number(data.notificationId);
    const target = notificationTarget(data, user?.role) || (urgent ? notificationListTarget(user?.role) : null);
    if (target && !openTarget(target)) return;
    if (!id) return;
    if (urgent) markSeen([{ id, alert_key: data.alert_key || null }]);
    else api.markNotificationRead(id).catch(() => {});
  };

  useEffect(() => {
    if (!on) return;
    setPushState({
      userId: user?.id ?? null,
      locked: !!locked,
      connected,
      keys: list.map(alertKeyOf),
      isReady: () => navigationRef.isReady() && !['background', 'inactive'].includes(AppState.currentState) && Date.now() >= settledAt.current,
      open,
      onUrgent: ({ title, body, data }, shown) => addPushed({
        id: data.notificationId, title, body, data, priority: 'urgent', alert_key: data.alert_key,
      }, pushKeys(data), shown),
    });
    flushTaps();
  });

  useEffect(() => {
    if (!on) return undefined;
    let timer = null;
    const settle = () => {
      settledAt.current = Date.now() + SETTLE_MS;
      clearTimeout(timer);
      timer = setTimeout(flushTaps, SETTLE_MS + 20);
    };
    settle();
    const sub = AppState.addEventListener('change', (s) => { if (s === 'active') settle(); });
    const stop = watchTaps();
    return () => { clearTimeout(timer); sub.remove(); stop(); setPushState(null); };
  }, [on]);

  // Every sign-in and PIN switch, the unlock (where a first-time question can
  // be asked), each return to the app and reconnect, and every minute after a
  // failure (helpers have no live connection to tell us).
  const id = user?.id;
  const role = user?.role;
  useEffect(() => {
    if (!on || !id || !token) return undefined;
    let over = false;
    let timer = null;
    const sync = async () => {
      clearTimeout(timer);
      const ok = await syncPush({ userId: id, token, role, locked: !!locked });
      clearTimeout(timer);
      if (!ok && !over) timer = setTimeout(sync, RETRY_MS);
    };
    sync();
    const sub = AppState.addEventListener('change', (s) => { if (s === 'active') sync(); });
    return () => { over = true; clearTimeout(timer); sub.remove(); };
  }, [on, id, token, role, locked, connected]);
}
