import React, { createContext, useContext, useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { io } from 'socket.io-client';
import { useAuth } from './AuthContext';
import { getApiOrigin } from '../services/api';

// Roles the server sends live changes to. Helpers and customers get no socket.
const LIVE_ROLES = ['owner', 'manager', 'employee', 'counter_staff', 'florist_staff', 'delivery_partner'];

const noopSubscribe = () => () => {};
const OUTSIDE = { subscribe: noopSubscribe, connected: false, reconnectCount: 0 };

const LiveContext = createContext(OUTSIDE);

export function LiveProvider({ children }) {
  const { user, token, isAuthenticated } = useAuth();
  const role = user?.role;
  const wanted = !!(isAuthenticated && token && LIVE_ROLES.includes(role));
  const listeners = useRef(new Set());
  const [connected, setConnected] = useState(false);
  const [reconnectCount, setReconnectCount] = useState(0);

  const subscribe = useCallback((fn) => {
    listeners.current.add(fn);
    return () => { listeners.current.delete(fn); };
  }, []);

  // Keyed on the token: a PIN staff switch closes the old socket and opens a new one.
  useEffect(() => {
    if (!wanted) {
      setConnected(false);
      return undefined;
    }
    let everConnected = false;
    const socket = io(getApiOrigin(), { auth: { token }, transports: ['websocket'] });
    socket.on('connect', () => {
      setConnected(true);
      if (everConnected) setReconnectCount((n) => n + 1);
      everConnected = true;
    });
    socket.on('disconnect', () => setConnected(false));
    socket.on('live:change', (payload) => {
      listeners.current.forEach((fn) => {
        try { fn(payload); } catch (e) { /* one bad listener must not stop the rest */ }
      });
    });
    return () => {
      socket.removeAllListeners();
      socket.disconnect();
      setConnected(false);
    };
  }, [wanted, token]);

  const value = useMemo(() => ({ subscribe, connected, reconnectCount }), [subscribe, connected, reconnectCount]);
  return <LiveContext.Provider value={value}>{children}</LiveContext.Provider>;
}

export function useLive() {
  return useContext(LiveContext);
}
