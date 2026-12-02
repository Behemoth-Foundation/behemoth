/**
 * =============================================================================
 * lib/theme.js — Light / dark mode (the Settings app's Appearance choice)
 * =============================================================================
 *   'system'  follow the device (and switch live when it does)
 *   'light' / 'dark'  always that
 *
 * The result goes on <html data-theme="light|dark">: every dark-mode CSS rule
 * keys off it (styles/global.css and the *.module.css files), and so does
 * Glassparency, which reads that attribute FIRST to pick its light or dark
 * glass. The choice is kept in this browser (localStorage "behemoth.theme") so
 * the right theme shows before sign-in, and on the server with the user's
 * other preferences (so it follows them to another computer — App.jsx
 * applies it after sign-in).
 * =============================================================================
 */

const KEY = 'behemoth.theme';
const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
let pref = 'system';

function readSaved() {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' ? v : 'system';
  } catch {
    return 'system';
  }
}

function apply() {
  const dark = pref === 'dark' || (pref === 'system' && darkQuery.matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#0b0d24' : '#1e1b4b');
}

/** Call once, before the first render (main.jsx). */
export function initTheme() {
  pref = readSaved();
  apply();
  darkQuery.addEventListener('change', () => pref === 'system' && apply());
}

/** The current choice. */
export const getThemePref = () => pref;

/** Change it (Settings app / after sign-in). */
export function setThemePref(next) {
  pref = next === 'light' || next === 'dark' ? next : 'system';
  try {
    localStorage.setItem(KEY, pref);
  } catch {
    /* only this session then */
  }
  apply();
}
