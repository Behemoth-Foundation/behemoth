/**
 * =============================================================================
 * lib/glassPref.js — Liquid Glass on / off (Settings → Appearance)
 * =============================================================================
 * Liquid Glass is drawn with WebGL (three.js, lazily loaded by Glassparency).
 * On slower computers (8 GB of memory or less, older graphics) that costs
 * memory and GPU time, so Settings has a switch to turn it off for the WHOLE
 * console. Off = Glassparency's master switch `global.enabled: false`: every
 * control keeps its plain CSS look (same layout, the same fallback Behemoth
 * already uses where WebGL can't run), and three.js is never even downloaded.
 *
 * Saved per COMPUTER (this browser, localStorage "behemoth.glass"), not per
 * person: it's about the machine's speed, so signing in on a fast computer
 * still gets the glass. Read before the first render (main.jsx), so a slow
 * computer never starts WebGL at all.
 *
 *   getGlassOn()         → true | false
 *   setGlassOn(on)       save + tell main.jsx (it re-renders GlassProvider)
 *   subscribeGlass(fn)   fn(on) on every change → unsubscribe function
 * =============================================================================
 */

const KEY = 'behemoth.glass';
const listeners = new Set();

/** Saved choice; anything but "off" = on (the default). */
function readSaved() {
  try {
    return localStorage.getItem(KEY) !== 'off';
  } catch {
    return true; // storage blocked → default on
  }
}

let on = readSaved();

/** Is Liquid Glass on for this computer? */
export const getGlassOn = () => on;

/** Turn it on / off (Settings app). */
export function setGlassOn(next) {
  on = Boolean(next);
  try {
    localStorage.setItem(KEY, on ? 'on' : 'off');
  } catch {
    /* only this session then */
  }
  listeners.forEach((fn) => fn(on));
}

/** Listen for changes (main.jsx). Returns the unsubscribe function. */
export function subscribeGlass(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
