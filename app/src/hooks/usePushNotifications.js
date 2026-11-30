import { useEffect, useRef } from 'react';
import { Platform } from 'react-native';
import * as Notifications from 'expo-notifications';
import * as Device from 'expo-device';
import Constants from 'expo-constants';
import api from '../services/api';
import { useAuth } from '../context/AuthContext';
import { payNoteTarget } from '../utils/payAccount';

// Configure how notifications appear when app is in foreground
try {
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowAlert: true,
      shouldPlaySound: true,
      shouldSetBadge: true,
    }),
  });
} catch (e) {
  console.warn('Notification handler setup skipped:', e?.message || e);
}

export default function usePushNotifications(isExpoGo = false, navigationRef) {
  const { user } = useAuth();
  const tokenRef = useRef(null);
  const responseListener = useRef();

  useEffect(() => {
    if (isExpoGo) return;
    if (!user) return;

    const register = async () => {
      try {
        if (!Device.isDevice) return; // Push won't work on simulator

        const { status: existingStatus } = await Notifications.getPermissionsAsync();
        let finalStatus = existingStatus;

        if (existingStatus !== 'granted') {
          const { status } = await Notifications.requestPermissionsAsync();
          finalStatus = status;
        }
        if (finalStatus !== 'granted') return;

        // Get Expo push token — resolve projectId from multiple sources
        const projectId =
          Constants.expoConfig?.extra?.eas?.projectId ??
          Constants.easConfig?.projectId ??
          undefined;

        const tokenData = await Notifications.getExpoPushTokenAsync({
          ...(projectId ? { projectId } : {}),
        });
        const token = tokenData.data;
        tokenRef.current = token;

        // Register with server
        await api.registerPushToken(token, Platform.OS);

        // Configure Android channel
        if (Platform.OS === 'android') {
          Notifications.setNotificationChannelAsync('default', {
            name: 'Default',
            importance: Notifications.AndroidImportance.MAX,
            vibrationPattern: [0, 250, 250, 250],
            lightColor: '#FF231F7C',
          });
        }
      } catch (err) {
        console.log('Push registration error:', err.message);
      }
    };

    register();

    // Handle notification taps (when app is open or comes from background)
    responseListener.current = Notifications.addNotificationResponseReceivedListener(
      (response) => {
        const data = response.notification.request.content.data || {};
        if (navigationRef?.current) {
          try {
            // Navigate to nested screens within tabs
            const pay = payNoteTarget(data, user && user.role);
            if (pay) {
              // Pay reminders and ran-ahead notes (owner only): Pay account in the More tab.
              navigationRef.current.navigate('More', { screen: 'PayAccount', params: pay, initial: false });
            } else if (data.screen === 'SpareBills') {
              // Spare bills reminder (owner only): Accounting's Spares tab, in the More tab
              navigationRef.current.navigate('More', { screen: 'Accounting', initial: false, params: { tab: 'spares' } });
            } else if (data.screen === 'SaleDetail' && data.saleId) {
              // SaleDetail is in DashboardStack → Dashboard tab
              navigationRef.current.navigate('Dashboard', {
                screen: 'SaleDetail',
                params: { saleId: data.saleId },
              });
            } else if (data.screen === 'DeliveryDetail' && data.deliveryId) {
              // DeliveryDetail is in DashboardStack → Dashboard tab
              navigationRef.current.navigate('Dashboard', {
                screen: 'DeliveryDetail',
                params: { deliveryId: data.deliveryId },
              });
            } else if (data.screen === 'ProductionQueue') {
              // ProductionQueue is in DashboardStack → Dashboard tab
              navigationRef.current.navigate('Dashboard', {
                screen: 'ProductionQueue',
              });
            } else if (data.screen === 'CustomerOrderDetail' && data.saleId) {
              // Customer order detail via MyOrders tab
              navigationRef.current.navigate('MyOrders', {
                screen: 'CustomerOrderDetail',
                params: { saleId: data.saleId },
              });
            } else if (data.screen === 'Attendance') {
              // Top-level tab for staff roles — the banner/undo affordance
              // itself lives directly on AttendanceScreen (Step 3 above),
              // so landing on the tab is enough; no params needed. Owner/
              // manager don't have this tab (they reach AttendanceScreen
              // via More → My Attendance, Task 19) and won't receive this
              // notification type in the first place — auto-clock-in only
              // applies to roles that actually clock in.
              navigationRef.current.navigate('Attendance');
            } else if (data.screen === 'AttendanceHub') {
              // Missed-clock-in reports, which notifyByRole sends to
              // owner/manager only. AttendanceHub lives inside MoreStack,
              // so it's reached through the 'More' tab — the same nested
              // navigate DashboardScreen's own "not clocked in" banner
              // already uses, keeping one destination for this. Distinct
              // from the 'Attendance' branch above, which is the staff
              // member's OWN tab for the geofence auto-clock-in undo.
              navigationRef.current.navigate('More', { screen: 'AttendanceHub' });
            }
          } catch (err) {
            console.log('Navigation error:', err.message);
          }
        }
      }
    );

    return () => {
      if (responseListener.current) {
        responseListener.current.remove();
      }
    };
  }, [isExpoGo, user?.id]);

  return { token: tokenRef.current };
}
