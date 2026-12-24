// Gallery screens and screenshots (spec 2026-12-23 §4.7).
// - Android app: screenshots and screen recording are blocked while a gallery
//   screen is in front (expo-screen-capture, same call usePreventScreenCapture
//   makes, but only while the screen is focused, so an order screen opened on
//   top can still be screenshotted).
// - iPhone app: a screenshot cannot be blocked; it is reported to the owner's
//   view log against the design that is open (getDesignId), if any.
// - Web: nothing can be done; nothing is loaded.
// expo-screen-capture is a native module: an app build made before it was
// added has no such module, so every call is guarded.
import { useCallback, useRef } from 'react';
import { Platform } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import api from '../services/api';

let keySeq = 0;

function loadScreenCapture() {
  try {
    // eslint-disable-next-line global-require
    return require('expo-screen-capture');
  } catch (_e) {
    return null;
  }
}

export default function useGalleryCaptureGuard(designId) {
  const designRef = useRef(designId);
  designRef.current = designId;

  useFocusEffect(useCallback(() => {
    if (Platform.OS !== 'android' && Platform.OS !== 'ios') return undefined;
    const SC = loadScreenCapture();
    if (!SC) return undefined;

    if (Platform.OS === 'android') {
      keySeq += 1;
      const key = `petal-gallery-${keySeq}`;
      Promise.resolve().then(() => SC.preventScreenCaptureAsync(key)).catch(() => {});
      return () => { Promise.resolve().then(() => SC.allowScreenCaptureAsync(key)).catch(() => {}); };
    }

    let sub = null;
    try {
      sub = SC.addScreenshotListener(() => {
        const id = designRef.current;
        if (id) api.galleryLogScreenshot(id).catch(() => {});
      });
    } catch (_e) {
      return undefined;
    }
    return () => { try { sub.remove(); } catch (_e) { /* already gone */ } };
  }, []));
}
