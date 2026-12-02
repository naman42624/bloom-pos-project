import React, { createContext, useContext, useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { io } from 'socket.io-client';
import { useAuth } from './AuthContext';
import { getApiOrigin } from '../services/api';
import { socketRetryDelay } from '../utils/liveRefreshRules';

// Roles the server sends live changes to. Helpers and customers get no socket.
const LIVE_ROLES = ['owner', 'manager', 'employee', 'counter_staff', 'florist_staff', 'delivery_partner'];

const noopSubscribe = () => () => {};
const OUTSIDE = { subscribe: noopSubscribe, subscribeNotifications: noopSubscribe, connected: false, reconnectCount: 0 };

const LiveContext = createContext(OUTSIDE);

export function LiveProvider({ children }) {
  const { user, token, isAuthenticated } = useAuth();
  const role = user?.role;
  const wanted = !!(isAuthenticated && token && LIVE_ROLES.includes(role));
  const listeners = useRef(new Set());
  const noteListeners = useRef(new Set());
  const [connected, setConnected] = useState(false);
  const [reconnectCount, setReconnectCount] = useState(0);

  const subscribe = useCallback((fn) => {
    listeners.current.add(fn);
    return () => { listeners.current.delete(fn); };
  }, []);

  // Messages meant for this person: an alert, { cleared: key } or { refresh: true }.
  const subscribeNotifications = useCallback((fn) => {
    noteListeners.current.add(fn);
    return () => { noteListeners.current.delete(fn); };
  }, []);

  // Keyed on the token: a PIN staff switch closes the old socket and opens a new one.
  useEffect(() => {
    if (!wanted) {
      setConnected(false);
      return undefined;
    }
    let everConnected = false;
    let hadError = false;
    let attempt = 0;
    let retryTimer = null;
    const socket = io(getApiOrigin(), { auth: { token }, transports: ['websocket'] });
    const clearRetry = () => {
      if (retryTimer !== null) { clearTimeout(retryTimer); retryTimer = null; }
    };
    // socket.io does not retry by itself after the server refuses or ends a socket.
    const scheduleRetry = () => {
      clearRetry();
      retryTimer = setTimeout(() => { retryTimer = null; socket.connect(); }, socketRetryDelay(attempt));
      attempt += 1;
    };
    socket.on('connect', () => {
      clearRetry();
      attempt = 0;
      setConnected(true);
      // Anything could have changed while there was no socket: screens reload.
      if (everConnected || hadError) setReconnectCount((n) => n + 1);
      everConnected = true;
      hadError = false;
    });
    socket.on('connect_error', () => {
      hadError = true;
      if (!socket.active) scheduleRetry();
    });
    socket.on('disconnect', (reason) => {
      setConnected(false);
      if (reason === 'io server disconnect') scheduleRetry();
    });
    socket.on('live:change', (payload) => {
      listeners.current.forEach((fn) => {
        try { fn(payload); } catch (e) { /* one bad listener must not stop the rest */ }
      });
    });
    socket.on('live:notification', (payload) => {
      noteListeners.current.forEach((fn) => {
        try { fn(payload); } catch (e) { /* one bad listener must not stop the rest */ }
      });
    });
    return () => {
      clearRetry();
      socket.removeAllListeners();
      socket.disconnect();
      setConnected(false);
    };
  }, [wanted, token]);

  const value = useMemo(() => ({ subscribe, subscribeNotifications, connected, reconnectCount }), [subscribe, subscribeNotifications, connected, reconnectCount]);
  return <LiveContext.Provider value={value}>{children}</LiveContext.Provider>;
}

export function useLive() {
  return useContext(LiveContext);
}
