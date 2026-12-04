import { createContext, useContext } from 'react';

// Shares the one useDeliveryTracking() result (called in MainNavigator's StaffTabs)
// with the "Share my location" card on My Deliveries.
const noop = async () => {};
const RiderSharingContext = createContext({ sharing: false, refused: false, startFailed: false, available: false, start: noop, stop: noop, notice: null });

export const RiderSharingProvider = RiderSharingContext.Provider;
export function useRiderSharing() {
  return useContext(RiderSharingContext);
}
export default RiderSharingContext;
