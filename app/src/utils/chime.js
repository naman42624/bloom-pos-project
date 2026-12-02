// The urgent alert sound. Loaded once; a failure is logged once and is
// otherwise silent, so sound can never break the app.
import { Platform } from 'react-native';

const SOUND = require('../../assets/chime.mp3');
const isWeb = Platform.OS === 'web';

let player = null; // native AudioPlayer or HTMLAudioElement
let failed = false;
let logged = false;
let unlocked = !isWeb; // browsers block sound until the page has been touched
let unlocking = false;
let turn = 0; // goes up on every stop, so a late native start is dropped
let playWanted = false; // a chime fell due while the muted unlock was running
const watchers = new Set();

function problem(err) {
  if (logged) return;
  logged = true;
  console.log('Alert sound is not available:', (err && err.message) || err);
}

function setUnlocked(v) {
  if (unlocked === v) return;
  unlocked = v;
  watchers.forEach((fn) => fn(v));
}

function load() {
  if (player || failed) return player;
  try {
    if (isWeb) {
      const { Asset } = require('expo-asset');
      player = new window.Audio(Asset.fromModule(SOUND).uri);
      player.preload = 'auto';
    } else {
      const { createAudioPlayer, setAudioModeAsync } = require('expo-audio');
      // Heard even with the ringer switch off; other sound keeps playing.
      setAudioModeAsync({ playsInSilentMode: true, interruptionMode: 'mixWithOthers' }).catch(problem);
      player = createAudioPlayer(SOUND);
    }
  } catch (err) {
    failed = true;
    problem(err);
  }
  return player;
}

// Web: play once muted inside a real tap or key press, so later ones sound.
export function unlockChime() {
  if (!isWeb || unlocked || unlocking || failed) return;
  const p = load();
  if (!p) return;
  unlocking = true;
  const done = (ok) => {
    p.pause();
    p.currentTime = 0;
    p.muted = false;
    unlocking = false;
    const wanted = playWanted;
    playWanted = false;
    if (!ok) return;
    setUnlocked(true);
    if (wanted) playChime();
  };
  try {
    p.muted = true;
    Promise.resolve(p.play()).then(
      () => done(!(navigator.userActivation && !navigator.userActivation.hasBeenActive)),
      (err) => {
        // The file itself can't play: stop asking for a tap.
        if (err && err.name === 'NotSupportedError') { failed = true; watchers.forEach((fn) => fn(true)); }
        done(false);
        if (!err || !['NotAllowedError', 'AbortError'].includes(err.name)) problem(err);
      }
    );
  } catch (err) {
    done(false);
    problem(err);
  }
}

export function playChime() {
  const p = load();
  if (!p || failed) return;
  if (unlocking) { playWanted = true; return; }
  try {
    if (!isWeb) {
      const mine = turn;
      Promise.resolve(p.seekTo(0)).then(() => { if (mine === turn) p.play(); }).catch(problem);
      return;
    }
    p.currentTime = 0;
    Promise.resolve(p.play()).catch((err) => {
      // AbortError: stopped before it began, nothing wrong.
      if (err && err.name === 'NotAllowedError') setUnlocked(false);
      else if (!err || err.name !== 'AbortError') problem(err);
    });
  } catch (err) {
    problem(err);
  }
}

export function stopChime() {
  turn += 1;
  playWanted = false;
  if (!player || unlocking) return;
  try {
    player.pause();
    if (isWeb) player.currentTime = 0;
  } catch (err) {
    problem(err);
  }
}

// Web: a browser that can't load the sound never asks for a tap.
export function isChimeUnlocked() {
  return unlocked || failed;
}

// Calls fn when sound becomes allowed or blocked. Returns the unsubscribe.
export function watchChime(fn) {
  watchers.add(fn);
  return () => { watchers.delete(fn); };
}

// Web: the first tap or key anywhere turns sound on, sign-in taps included.
// A finger going down is not yet a tap to the browser, so pointerup is used
// for touch. Once sound works these do nothing. Returns the undo.
export function armChime() {
  if (!isWeb || typeof window === 'undefined') return () => {};
  const onTouch = (e) => {
    if (e.type === 'pointerdown' && e.pointerType === 'touch') return;
    unlockChime();
  };
  const names = ['pointerdown', 'pointerup', 'touchend', 'keydown'];
  const opts = { capture: true, passive: true };
  names.forEach((n) => window.addEventListener(n, onTouch, opts));
  return () => names.forEach((n) => window.removeEventListener(n, onTouch, opts));
}
