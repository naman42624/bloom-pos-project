import React, { useEffect, useMemo } from 'react';
import { View, StyleSheet, Platform } from 'react-native';
import { NavigationContainer } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { useAuth, isSharedDeviceStaffRole } from '../context/AuthContext';
import AuthNavigator from './AuthNavigator';
import MainNavigator from './MainNavigator';
import LockScreen from '../screens/LockScreen';
import StartShiftScreen from '../screens/StartShiftScreen';
import AttendanceScreen from '../screens/AttendanceScreen';
import MyPayScreen from '../screens/MyPayScreen';
import ShiftGateCard from '../components/ShiftGateCard';
import { ShopDevicePing } from '../components/ShiftCodeTile';
import LoadingScreen from '../components/LoadingScreen';
import useIdleLock from '../hooks/useIdleLock';
import usePushNotifications from '../hooks/usePushNotifications';
import { flushTaps } from '../services/pushDevice';
import { SafeAreaInsetsContext, useSafeAreaInsets } from 'react-native-safe-area-context';
import { LiveProvider } from '../context/LiveContext';
import { AlertProvider, useAlerts } from '../context/AlertContext';
import UrgentAlertBanner from '../components/UrgentAlertBanner';
import { armChime } from '../utils/chime';
import { navigationRef } from './navigationRef';
import { Colors } from '../constants/theme';

const LockStack = createNativeStackNavigator();
const ShiftStack = createNativeStackNavigator();

// Off shift / Off Wi-Fi (spec 2026-12-23 §4.6): the card, and the few places
// an off-shift person may still go (server/utils/shift-routes.js).
function ShiftNavigator() {
  return (
    <ShiftStack.Navigator screenOptions={{ headerTintColor: Colors.text, headerStyle: { backgroundColor: Colors.surface } }}>
      <ShiftStack.Screen name="ShiftCard" component={ShiftGateCard} options={{ headerShown: false }} />
      <ShiftStack.Screen name="StartShift" component={StartShiftScreen} options={{ title: 'Start shift' }} />
      <ShiftStack.Screen name="ShiftAttendance" component={AttendanceScreen} options={{ title: 'My attendance' }} />
      <ShiftStack.Screen name="ShiftMyPay" component={MyPayScreen} options={{ title: 'My pay' }} />
    </ShiftStack.Navigator>
  );
}

function LockedNavigator() {
  return (
    <LockStack.Navigator screenOptions={{ headerShown: false }}>
      <LockStack.Screen name="Lock" component={LockScreen} />
      <LockStack.Screen name="Login" component={AuthNavigator} />
    </LockStack.Navigator>
  );
}

// Phone push, beside the app so alerts coming and going never redraw it.
function PhonePush() {
  usePushNotifications();
  return null;
}

// The urgent banner, then the app below it: the banner pushes the app down
// instead of covering it. It already keeps clear of the notch, so while it
// shows the app below must not leave that space a second time.
function BelowBanner({ locked, children }) {
  const insets = useSafeAreaInsets();
  const { list, active } = useAlerts();
  const shown = active && (locked || list.length > 0);
  const below = useMemo(() => (shown ? { ...insets, top: 0 } : insets), [shown, insets]);
  return (
    <>
      {shown ? <UrgentAlertBanner locked={locked} /> : null}
      <SafeAreaInsetsContext.Provider value={below}>
        <View style={{ flex: 1 }}>{children}</View>
      </SafeAreaInsetsContext.Provider>
    </>
  );
}

export default function RootNavigator() {
  const { isAuthenticated, isLoading, isSetupComplete, locked, lock, user, personalDevice, deviceLock, shiftCard } = useAuth();
  // Idle-lock only applies to shared-device staff roles (employee/
  // counter_staff/florist_staff). Owner/manager/delivery_partner/customer
  // use their own personal device and must never be auto-locked into the
  // staff PIN tile grid.
  const idleLockEnabled = isAuthenticated && !locked && isSharedDeviceStaffRole(user?.role);
  const { bump } = useIdleLock(idleLockEnabled, lock);

  // Web-only: mouse-wheel/trackpad scrolling never fires a touch event, so
  // someone reading or scrolling a long list (the Dashboard, Orders Inbox)
  // with a mouse generated ZERO activity signal — onTouchStart only ever
  // saw their last actual click. Reported live: idle-locked mid-explore in
  // under a minute even with the 5-minute timeout, because the clock was
  // really counting from that last click, not from when they stopped
  // reading. On native this isn't needed — a touch-scroll starts with a
  // real touch-down, which onTouchStart already catches. `passive: true`
  // since this only reads the event, never blocks the actual scroll
  // (2026-09-01).
  useEffect(() => {
    if (Platform.OS !== 'web' || !idleLockEnabled) return;
    window.addEventListener('wheel', bump, { passive: true });
    window.addEventListener('scroll', bump, { passive: true, capture: true });
    return () => {
      window.removeEventListener('wheel', bump);
      window.removeEventListener('scroll', bump, { capture: true });
    };
  }, [idleLockEnabled, bump]);

  // Web: the first tap (sign-in and PIN taps too) lets the alert sound play.
  useEffect(() => armChime(), []);

  if (isLoading) {
    return <LoadingScreen message="Starting Flower point..." />;
  }

  return (
    // onTouchStart (not claiming the responder) gives useIdleLock a real
    // touch-based activity signal in addition to onStateChange, so
    // single-screen flows (checkout, log order, register close-out) that
    // never trigger a navigation state change don't get idle-locked out
    // from under an in-progress cart. Plain onTouchStart doesn't claim the
    // responder, so it doesn't interfere with children's own gesture
    // handling (scroll, swipe, buttons all still work as before).
    <View style={{ flex: 1 }} onTouchStart={bump}>
      {!isAuthenticated && (personalDevice || deviceLock) ? (
        // A helper's own phone with no live session (logged out, or access
        // ended): only their PIN pad. Or a phone just released from a
        // helper: the shop's shared lock screen, with the reason.
        <NavigationContainer>
          <LockedNavigator />
        </NavigationContainer>
      ) : !isAuthenticated ? (
        <NavigationContainer onStateChange={bump}>
          <AuthNavigator showSetup={isSetupComplete === false} />
        </NavigationContainer>
      ) : (
        <LiveProvider>
          {/* Keyed by person: a PIN switch starts with no alerts and no sound. */}
          <AlertProvider key={`alerts-${user?.id}`}>
          <PhonePush />
          {/* A shop device keeps the shop's internet address fresh. */}
          <ShopDevicePing key={`ping-${user?.id}`} />
          <BelowBanner locked={locked}>
          {/* MainNavigator stays mounted through a lock, instead of being
              swapped out for LockedNavigator — locking used to UNMOUNT
              whatever screen was active, wiping any in-progress local
              state (a half-filled order in LogOrderScreen, an open
              checkout cart) the instant the idle timer fired. Reported
              live: a staff member lost a whole order to this. Now the
              lock screen is an overlay on top of the still-mounted app,
              so re-entering the PIN drops you back exactly where you
              were — nothing to redo.
              `key={user?.id}` is what keeps this safe for the shared-
              device PIN quick-switch this app is built around: if the
              SAME person re-authenticates, their id is unchanged, so
              React reuses the exact same mounted tree (state intact). If
              a DIFFERENT staff member picks their own tile and PIN, the
              key changes and React remounts MainNavigator from scratch —
              so the next person never inherits a stranger's half-typed
              order or sees data they shouldn't (2026-09-01). */}
          <NavigationContainer ref={navigationRef} key={`main-${user?.id}`} onStateChange={bump} onReady={flushTaps}>
            <MainNavigator />
          </NavigationContainer>
          {/* Off shift / Off Wi-Fi card over the still-mounted app, like the
              lock below (which covers it while up): back on shift, the app
              is exactly where it was, half-typed order included. Keyed by
              card so switching between the two starts on the card. */}
          {shiftCard && (
            <View style={StyleSheet.absoluteFill}>
              <NavigationContainer key={`shift-${user?.id}-${shiftCard}`}>
                <ShiftNavigator />
              </NavigationContainer>
            </View>
          )}
          {locked && (
            <View style={StyleSheet.absoluteFill}>
              <NavigationContainer>
                <LockedNavigator />
              </NavigationContainer>
            </View>
          )}
          </BelowBanner>
          </AlertProvider>
        </LiveProvider>
      )}
    </View>
  );
}
