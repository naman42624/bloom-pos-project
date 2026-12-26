// Bill settings (round-off, delivery GST rate, custom-item GST) from
// GET /api/settings/bill, so a screen's total matches what the server saves
// (both use utils/gst.js). Kept for the whole app session; refreshed each
// time a screen using it mounts.
import { useEffect, useState } from 'react';
import api from '../services/api';

// billing_enabled: the owner's Billing switch (server utils/billing.js); off hides
// every bill, receipt, spare bill, Accounting and "Includes GST" line.
const DEFAULTS = { round_off: false, delivery_rate: 18, default_rate: 0, default_hsn: null, billing_enabled: true };
let cached = null;
// Every mounted screen using the hook: a reload (e.g. the owner flipping
// Billing in Settings) reaches screens that are already open.
const listeners = new Set();

export async function loadBillSettings() {
  try {
    const res = await api.getBillSettings();
    if (res && res.data) cached = { ...DEFAULTS, ...res.data };
  } catch (e) {
    // Keep the last good copy; the server refuses a payment above its total
  }
  const now = cached || DEFAULTS;
  listeners.forEach((fn) => fn(now));
  return now;
}

export default function useBillSettings() {
  const [settings, setSettings] = useState(cached || DEFAULTS);
  useEffect(() => {
    listeners.add(setSettings);
    loadBillSettings();
    return () => { listeners.delete(setSettings); };
  }, []);
  return settings;
}
