import React, { createContext, useCallback, useContext, useEffect, useReducer, useRef } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import api from '../services/api';
import { leavePush } from '../services/pushDevice';
import { readToken, saveToken, clearToken } from '../services/tokenStore';
import { stopRiderSharing } from '../hooks/useDeliveryTracking';
import { cardForStatus } from '../utils/shiftGate';

const AuthContext = createContext(null);

// Roles that share a single counter device (employee-code + PIN login,
// idle-lock, Switch User tile grid). Owner/manager/delivery_partner/customer
// use their own personal device with phone+password and are unaffected by
// any of that shared-device machinery. Single source of truth — used by
// RESTORE_TOKEN below, RootNavigator's idle-lock gate, and SwitchUserButton's
// render gate. Don't duplicate this role list anywhere else.
export function isSharedDeviceStaffRole(role) {
  return ['employee', 'counter_staff', 'florist_staff'].includes(role);
}

const STORAGE_KEY_USER = '@bloomcart_user';
const STORAGE_KEY_LOCATION = '@bloomcart_active_location';
const STORAGE_KEY_DEVICE_LOCATION = '@bloomcart_device_location';
// A helper's own phone, set up from a join link. The id says whose phone it
// is; the profile ({ id, name, employee_code }) is kept apart from the
// session keys so the lock screen can still show their PIN pad after a
// logout or an ended access window clears the session.
const STORAGE_KEY_PERSONAL_DEVICE = '@petal_personal_device';
const STORAGE_KEY_PERSONAL_DEVICE_USER = '@petal_personal_device_user';

// The token lives in the token store (secure storage on phones). A failed save
// must not stop a sign-in: the session carries on in memory and the person
// simply signs in again after a restart.
async function saveTokenSafe(token) {
  try {
    await saveToken(token);
  } catch (e) {
    console.warn('Could not keep the sign-in on this device:', e);
    await clearStoredTokenQuietly();
  }
}

// After a failed save, the store may still hold the previous person's token.
// Clear it so a restart leaves this device signed out, not signed in as them.
async function clearStoredTokenQuietly() {
  try {
    await clearToken();
  } catch (e) {
    console.warn('Could not clear the saved sign-in:', e);
  }
}

// Forget the saved session: the token through the store, the rest from AsyncStorage.
async function clearSessionKeys() {
  try {
    await clearToken();
  } catch (e) {
    console.warn('Could not clear the saved sign-in:', e);
  }
  await AsyncStorage.multiRemove([STORAGE_KEY_USER, STORAGE_KEY_LOCATION]);
}

// Helpers may only call the routes in server/utils/helper-routes.js, and
// GET /settings is not one of them, so their sessions skip that fetch.
function canReadSettings(user) {
  return user?.role !== 'helper';
}

// Locked on app start: shared-device staff, and helpers on their own phone.
function locksOnRestore(role) {
  return isSharedDeviceStaffRole(role) || role === 'helper';
}

async function clearPersonalDeviceKeys() {
  try {
    await AsyncStorage.multiRemove([STORAGE_KEY_PERSONAL_DEVICE, STORAGE_KEY_PERSONAL_DEVICE_USER]);
  } catch { /* storage unavailable — nothing stored to clear */ }
}

async function readPersonalDevice() {
  try {
    const id = await AsyncStorage.getItem(STORAGE_KEY_PERSONAL_DEVICE);
    const json = await AsyncStorage.getItem(STORAGE_KEY_PERSONAL_DEVICE_USER);
    if (!id || !json) return null;
    const profile = JSON.parse(json);
    if (!profile || String(profile.id) !== String(id) || !profile.employee_code) return null;
    return profile;
  } catch {
    return null;
  }
}

// ─── Reducer ──────────────────────────────────────────────────
const initialState = {
  user: null,
  token: null,
  locations: [],
  activeLocation: null,
  isLoading: true,
  isAuthenticated: false,
  isSetupComplete: null,
  settings: {},
  locked: true,
  // { id, name, employee_code } when this is a helper's own phone, else null.
  personalDevice: null,
  // Plain-language reason shown on the lock screen (e.g. access ended).
  lockMessage: null,
  // True when this phone was a helper's and has just been released: show the
  // shared lock screen (staff roster) even though nobody is signed in.
  deviceLock: false,
  // Shift pass (spec 2026-12-23 §4.6): null, 'off_shift' or 'off_wifi'. Set
  // by any request the gate refuses, or by GET /shift/status; RootNavigator
  // shows the matching card over the app.
  shiftCard: null,
  // Last GET /shift/status answer (for "Your shift ended at ...").
  shiftStatus: null,
};

const NO_SHIFT = { shiftCard: null, shiftStatus: null };

// Only counter staff, employees and florists can be off shift (server
// GATED_ROLES); the same roles that share the counter device.
const canBeOffShift = (user) => isSharedDeviceStaffRole(user?.role);

// The server's access-ended copy ("Your access ended on 15 Nov. ...").
export function isAccessEndedMessage(message) {
  return typeof message === 'string' && /^Your access ended on /.test(message);
}

function authReducer(state, action) {
  switch (action.type) {
    case 'SET_SETUP_STATUS':
      return { ...state, isSetupComplete: action.isSetupComplete, isLoading: false };
    case 'RESTORE_TOKEN':
      return {
        ...state,
        ...NO_SHIFT,
        user: action.user,
        token: action.token,
        locations: action.locations || [],
        activeLocation: action.activeLocation || null,
        isLoading: false,
        isAuthenticated: !!action.token,
        isSetupComplete: true,
        // Shared-device staff (employee/counter_staff/florist_staff) must
        // always come back locked on a fresh app launch/reopen — a stored
        // token surviving a force-quit must never hand whoever reopens the
        // app someone else's already-unlocked session. Owner/manager/
        // delivery_partner/customer use their own personal device and
        // restore normally, unaffected.
        // Helpers on their own phone come back locked too (their PIN pad).
        locked: locksOnRestore(action.user?.role),
        personalDevice: action.personalDevice || null,
        lockMessage: null,
        deviceLock: false,
      };
    case 'PERSONAL_LOCK':
      // A helper's own phone with no live session (logged out, or access
      // ended): show only that helper's PIN pad, with the reason if any.
      return {
        ...state,
        ...NO_SHIFT,
        user: null,
        token: null,
        locations: [],
        activeLocation: null,
        isLoading: false,
        isAuthenticated: false,
        isSetupComplete: true,
        locked: true,
        personalDevice: action.personalDevice,
        lockMessage: action.lockMessage || null,
        deviceLock: false,
      };
    case 'PERSONAL_RELEASE':
      // The helper this phone belonged to is gone (unknown code or switched
      // off): back to the shop's shared lock screen, saying why.
      return {
        ...state,
        ...NO_SHIFT,
        user: null,
        token: null,
        locations: [],
        activeLocation: null,
        isLoading: false,
        isAuthenticated: false,
        isSetupComplete: true,
        locked: true,
        personalDevice: null,
        lockMessage: action.lockMessage || null,
        deviceLock: true,
      };
    case 'LOGIN':
      return {
        ...state,
        ...NO_SHIFT,
        user: action.user,
        token: action.token,
        locations: action.locations || [],
        activeLocation: action.activeLocation || null,
        isLoading: false,
        isAuthenticated: true,
        isSetupComplete: true,
        locked: false,
        personalDevice: action.personalDevice !== undefined ? action.personalDevice : state.personalDevice,
        lockMessage: null,
        deviceLock: false,
      };
    case 'LOCK':
      return { ...state, locked: true };
    case 'UNLOCK':
      return { ...state, locked: false };
    case 'LOGOUT':
      return {
        ...state,
        ...NO_SHIFT,
        user: null,
        token: null,
        locations: [],
        activeLocation: null,
        isLoading: false,
        isAuthenticated: false,
        deviceLock: false,
      };
    case 'UPDATE_USER':
      return { ...state, user: { ...state.user, ...action.user } };
    case 'SET_ACTIVE_LOCATION':
      return { ...state, activeLocation: action.location };
    case 'SET_SETTINGS':
      return { ...state, settings: action.settings || {} };
    case 'SHIFT_REFUSED':
      if (!state.isAuthenticated || state.shiftCard === action.card) return state;
      return { ...state, shiftCard: action.card };
    case 'SHIFT_STATUS':
      if (!state.isAuthenticated || state.user?.id !== action.userId) return state;
      return { ...state, shiftCard: action.card, shiftStatus: action.status };
    case 'SHIFT_STARTED':
      return { ...state, shiftCard: null, shiftStatus: null };
    case 'SET_LOADING':
      return { ...state, isLoading: action.isLoading };
    default:
      return state;
  }
}

// ─── Provider ─────────────────────────────────────────────────
export function AuthProvider({ children }) {
  const [state, rawDispatch] = useReducer(authReducer, initialState);
  const dispatch = rawDispatch;
  // Set the moment completeJoin runs. A session restore still in flight
  // (started when the join page opened) must not overwrite the new helper
  // session afterwards, so every restore step checks this and stops.
  const joinedRef = useRef(false);

  // Any request the shift gate refuses shows the matching card.
  useEffect(() => {
    api.setShiftRefusalListener((card) => rawDispatch({ type: 'SHIFT_REFUSED', card }));
    return () => api.setShiftRefusalListener(null);
  }, []);

  // Asks the server which card to show (Off shift, Off Wi-Fi or none).
  // Never throws: a failed check leaves the card as it is.
  const refreshShift = useCallback(async (forUser) => {
    const user = forUser || state.user;
    if (!canBeOffShift(user)) return null;
    const asked = api.token;
    try {
      const status = await api.shiftStatus();
      if (api.token !== asked) return null; // signed out or switched meanwhile
      rawDispatch({ type: 'SHIFT_STATUS', userId: user.id, card: cardForStatus(status), status });
      return status;
    } catch (e) {
      return null;
    }
  }, [state.user]);

  // Restore saved session on app start
  useEffect(() => {
    const restoreDispatch = (action) => { if (!joinedRef.current) rawDispatch(action); };
    async function restoreSession() {
      const dispatch = restoreDispatch;
      const checkSetupStatus = () => checkSetupStatusWith(restoreDispatch);
      const personalDevice = await readPersonalDevice();
      try {
        const token = await readToken();
        const userJson = await AsyncStorage.getItem(STORAGE_KEY_USER);
        const locationJson = await AsyncStorage.getItem(STORAGE_KEY_LOCATION);

        if (token && userJson) {
          const user = JSON.parse(userJson);
          if (joinedRef.current) return;
          api.setToken(token);

          try {
            const response = await api.getProfile();
            const activeLocation = locationJson ? JSON.parse(locationJson) : null;
            const settingsRes = canReadSettings(response.data.user)
              ? await api.getSettings().catch(() => ({ data: {} }))
              : { data: {} };
            dispatch({
              type: 'RESTORE_TOKEN',
              token,
              user: response.data.user,
              locations: response.data.locations || [],
              activeLocation,
              personalDevice,
            });
            dispatch({ type: 'SET_SETTINGS', settings: settingsRes.data?.settings || {} });
            if (!joinedRef.current) refreshShift(response.data.user);
          } catch (err) {
            try {
              await clearSessionKeys();
            } catch { /* storage unavailable — the session is dropped in memory anyway */ }
            if (joinedRef.current) return;
            api.clearToken();
            if (personalDevice) {
              // e.g. 401 "Your access ended on 15 Nov. ..." — say it on the
              // lock screen instead of dropping to the owner login page.
              // Other refusals (user gone, switched off) are sorted out by
              // the PIN pad's staff-login answer, so show nothing yet.
              const message = err && isAccessEndedMessage(err.message) ? err.message : null;
              dispatch({ type: 'PERSONAL_LOCK', personalDevice, lockMessage: message });
              return;
            }
            // Check setup status for fresh start
            await checkSetupStatus();
          }
        } else if (personalDevice) {
          dispatch({ type: 'PERSONAL_LOCK', personalDevice });
        } else {
          await checkSetupStatus();
        }
      } catch {
        if (personalDevice) {
          dispatch({ type: 'PERSONAL_LOCK', personalDevice });
          return;
        }
        dispatch({ type: 'SET_SETUP_STATUS', isSetupComplete: false });
      }
    }

    restoreSession();
  }, []);

  async function checkSetupStatusWith(dispatch) {
    try {
      const response = await api.getSetupStatus();
      dispatch({
        type: 'SET_SETUP_STATUS',
        isSetupComplete: response.data.isSetupComplete,
      });
    } catch {
      dispatch({ type: 'SET_SETUP_STATUS', isSetupComplete: false });
    }
  }

  // ─── Actions ──────────────────────────────────────────────
  const login = async (phone, password) => {
    const response = await api.login(phone, password);
    const { user, token, locations } = response.data;

    // An owner/manager signing in with phone + password takes the phone
    // back: it is no longer a helper's personal device.
    await clearPersonalDeviceKeys();

    api.setToken(token);
    await saveTokenSafe(token);
    await AsyncStorage.setItem(STORAGE_KEY_USER, JSON.stringify(user));

    // Auto-select first location if available
    const activeLocation = locations && locations.length > 0 ? locations[0] : null;
    if (activeLocation) {
      await AsyncStorage.setItem(STORAGE_KEY_LOCATION, JSON.stringify(activeLocation));
      // Remember this location on the device itself (not just this user's
      // session) so LockScreen can fetch the right staff roster on a cold
      // start, before anyone has unlocked/logged in yet.
      await setDeviceLocationId(activeLocation.id);
    }

    dispatch({ type: 'LOGIN', user, token, locations, activeLocation, personalDevice: null });
    refreshShift(user);

    try {
      const settingsRes = await api.getSettings();
      dispatch({ type: 'SET_SETTINGS', settings: settingsRes.data?.settings || {} });
    } catch (e) {
      console.log('Failed to fetch settings after login:', e);
    }

    return response;
  };

  const staffLogin = async (employeeCode, pin) => {
    const response = await api.staffLogin(employeeCode, pin);
    const { user, token, locations } = response.data;

    api.setToken(token);
    await saveTokenSafe(token);
    await AsyncStorage.setItem(STORAGE_KEY_USER, JSON.stringify(user));

    const activeLocation = locations && locations.length > 0 ? locations[0] : null;
    if (activeLocation) {
      await AsyncStorage.setItem(STORAGE_KEY_LOCATION, JSON.stringify(activeLocation));
      await setDeviceLocationId(activeLocation.id);
    }

    dispatch({ type: 'LOGIN', user, token, locations, activeLocation });
    refreshShift(user);

    if (canReadSettings(user)) {
      try {
        const settingsRes = await api.getSettings();
        dispatch({ type: 'SET_SETTINGS', settings: settingsRes.data?.settings || {} });
      } catch (e) {
        console.log('Failed to fetch settings after staff login:', e);
      }
    }

    return response;
  };

  // A helper just set their PIN from a join link (POST /auth/join answers
  // exactly like staff-login). Store the session the same way, and mark this
  // phone as theirs so the lock screen shows only their PIN pad from now on.
  const completeJoin = async (session) => {
    joinedRef.current = true;
    const { user, token, locations } = session;
    api.setToken(token);
    const activeLocation = locations && locations.length > 0 ? locations[0] : null;
    const personalDevice = { id: user.id, name: user.name, employee_code: user.employee_code };
    try {
      // Marker first: if a later write fails, a reload still shows this
      // helper's PIN pad (their PIN works) rather than someone else's session.
      await AsyncStorage.setItem(STORAGE_KEY_PERSONAL_DEVICE_USER, JSON.stringify(personalDevice));
      await AsyncStorage.setItem(STORAGE_KEY_PERSONAL_DEVICE, String(user.id));
      await saveToken(token);
      await AsyncStorage.setItem(STORAGE_KEY_USER, JSON.stringify(user));
      if (activeLocation) {
        await AsyncStorage.setItem(STORAGE_KEY_LOCATION, JSON.stringify(activeLocation));
        await setDeviceLocationId(activeLocation.id);
      }
    } catch (e) {
      // Storage blocked (private mode): this visit still works, but a reload
      // will need the join link again.
      console.log('Could not save the helper session on this device:', e);
      await clearStoredTokenQuietly();
    }
    dispatch({ type: 'LOGIN', user, token, locations, activeLocation, personalDevice });
  };

  // The PIN pad's staff-login said this phone's helper is unknown or switched
  // off: forget them and show the shop's shared lock screen with `message`.
  const releasePersonalDevice = async (message) => {
    api.clearToken();
    await clearPersonalDeviceKeys();
    try {
      await clearSessionKeys();
    } catch { /* storage unavailable — the in-memory session is cleared below */ }
    dispatch({ type: 'PERSONAL_RELEASE', lockMessage: message });
  };

  // A helper call answered 401 "Your access ended on ..." mid-session: drop
  // the session and show the helper's PIN pad with that message, the same
  // place an app start with an ended window lands (restore above).
  const lockWithMessage = useCallback(async (message) => {
    api.clearToken();
    try {
      await clearSessionKeys();
    } catch { /* storage unavailable — the in-memory session is cleared below */ }
    const personalDevice = state.personalDevice || await readPersonalDevice();
    if (personalDevice) {
      dispatch({ type: 'PERSONAL_LOCK', personalDevice, lockMessage: message || null });
      return;
    }
    dispatch({ type: 'LOGOUT' });
  }, [state.personalDevice]);

  const lock = () => dispatch({ type: 'LOCK' });
  const unlock = () => dispatch({ type: 'UNLOCK' });

  const register = async (data) => {
    const response = await api.register(data);
    const { user, token } = response.data;

    api.setToken(token);
    await saveTokenSafe(token);
    await AsyncStorage.setItem(STORAGE_KEY_USER, JSON.stringify(user));

    dispatch({ type: 'LOGIN', user, token, locations: [], activeLocation: null });
    return response;
  };

  const ownerSetup = async (data) => {
    const response = await api.ownerSetup(data);
    const { user, token } = response.data;

    api.setToken(token);
    await saveTokenSafe(token);
    await AsyncStorage.setItem(STORAGE_KEY_USER, JSON.stringify(user));

    dispatch({ type: 'LOGIN', user, token, locations: [], activeLocation: null });
    return response;
  };

  const logout = async () => {
    // Phone push first, while this session still works (3 s at most).
    const leaving = api.token;
    await leavePush();
    if (api.token !== leaving) return; // someone else signed in meanwhile
    // End this phone's shift pass while the session still works (3 s at most).
    if (canBeOffShift(state.user)) {
      await Promise.race([
        api.leaveShift().catch(() => null),
        new Promise((resolve) => setTimeout(resolve, 3000)),
      ]);
      if (api.token !== leaving) return;
    }
    // A rider's location sharing ends with their sign-out (never blocks it).
    try { await stopRiderSharing(); } catch (e) { /* carry on signing out */ }
    api.clearToken();
    try {
      await clearSessionKeys();
    } catch { /* storage unavailable — the in-memory session is cleared below */ }
    // A helper's own phone stays theirs: back to their PIN pad, not the login page.
    if (state.personalDevice) {
      dispatch({ type: 'PERSONAL_LOCK', personalDevice: state.personalDevice });
      return;
    }
    dispatch({ type: 'LOGOUT' });
  };

  const updateUser = async (data) => {
    const response = await api.updateProfile(data);
    const user = response.data.user;

    await AsyncStorage.setItem(STORAGE_KEY_USER, JSON.stringify(user));
    dispatch({ type: 'UPDATE_USER', user });
    return response;
  };

  const setActiveLocation = async (location) => {
    await AsyncStorage.setItem(STORAGE_KEY_LOCATION, JSON.stringify(location));
    dispatch({ type: 'SET_ACTIVE_LOCATION', location });
  };

  const setDeviceLocationId = async (locationId) => {
    await AsyncStorage.setItem(STORAGE_KEY_DEVICE_LOCATION, String(locationId));
  };

  const getDeviceLocationId = async () => {
    return AsyncStorage.getItem(STORAGE_KEY_DEVICE_LOCATION);
  };

  const refreshSettings = async () => {
    try {
      const settingsRes = await api.getSettings();
      dispatch({ type: 'SET_SETTINGS', settings: settingsRes.data?.settings || {} });
    } catch (e) {
      console.log('Failed to refresh settings:', e);
    }
  };

  const value = {
    ...state,
    login,
    staffLogin,
    completeJoin,
    releasePersonalDevice,
    lockWithMessage,
    register,
    ownerSetup,
    logout,
    lock,
    unlock,
    updateUser,
    setActiveLocation,
    setDeviceLocationId,
    getDeviceLocationId,
    refreshSettings,
    refreshShift,
    shiftStarted: () => dispatch({ type: 'SHIFT_STARTED' }),
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

// ─── Hook ─────────────────────────────────────────────────────
export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}

export default AuthContext;
