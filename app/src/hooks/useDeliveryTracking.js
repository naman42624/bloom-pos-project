// Web: riders share their location only from the phone app, so this does nothing.
// Same shape as the phone hook.
const noop = async () => {};

export default function useDeliveryTracking() {
  return { sharing: false, refused: false, start: noop, stop: noop, notice: null };
}
