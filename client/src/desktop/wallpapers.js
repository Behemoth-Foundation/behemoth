/**
 * =============================================================================
 * desktop/wallpapers.js — The built-in desktop wallpapers (Settings → Appearance)
 * =============================================================================
 * Drawn with CSS (and the waves SVG) — no image files, nothing loaded from
 * outside (Behemoth's CSP only allows its own files). Each preset:
 *   id       saved in the person's preferences (server: services/prefs.js
 *            PRESETS — keep the two lists in sync)
 *   name     shown under the swatch
 *   css      the background (for presets drawn without the SVG)
 *   waves    true = the ribbons SVG on top (desktop/Wallpaper.jsx)
 * Their own uploaded picture is { kind: 'image', file } instead.
 * =============================================================================
 */

export const WALLPAPERS = [
  {
    id: 'waves',
    name: 'Waves',
    waves: true,
    css: 'radial-gradient(1200px 800px at 75% 30%, #2e2a8f 0%, transparent 60%), radial-gradient(900px 700px at 15% 85%, #172554 0%, transparent 65%), linear-gradient(160deg, #0f1033 0%, #0b0d24 55%, #070818 100%)',
  },
  {
    id: 'aurora',
    name: 'Aurora',
    css: 'radial-gradient(900px 600px at 20% 15%, rgba(34, 211, 238, 0.55) 0%, transparent 60%), radial-gradient(1000px 700px at 85% 70%, rgba(139, 92, 246, 0.6) 0%, transparent 60%), radial-gradient(700px 500px at 50% 100%, rgba(16, 185, 129, 0.35) 0%, transparent 70%), linear-gradient(180deg, #050816 0%, #0b1030 100%)',
  },
  {
    id: 'midnight',
    name: 'Midnight',
    css: 'radial-gradient(rgba(255, 255, 255, 0.08) 1px, transparent 1.5px) 0 0 / 26px 26px, radial-gradient(1100px 700px at 50% 0%, #1e2a5a 0%, transparent 70%), linear-gradient(180deg, #070a18 0%, #02030a 100%)',
  },
  {
    id: 'sunset',
    name: 'Sunset',
    css: 'radial-gradient(900px 600px at 80% 20%, rgba(251, 146, 60, 0.75) 0%, transparent 60%), radial-gradient(1000px 700px at 15% 80%, rgba(219, 39, 119, 0.6) 0%, transparent 60%), linear-gradient(160deg, #3b0764 0%, #1e1b4b 60%, #0f0a2a 100%)',
  },
  {
    id: 'ocean',
    name: 'Ocean',
    css: 'radial-gradient(1000px 700px at 30% 20%, rgba(56, 189, 248, 0.55) 0%, transparent 60%), radial-gradient(900px 700px at 80% 90%, rgba(20, 184, 166, 0.45) 0%, transparent 60%), linear-gradient(180deg, #082f49 0%, #031525 100%)',
  },
  {
    id: 'graphite',
    name: 'Graphite',
    css: 'radial-gradient(1200px 800px at 70% 20%, #3f4656 0%, transparent 60%), linear-gradient(160deg, #262a33 0%, #15171c 100%)',
  },
];

export const wallpaperById = (id) => WALLPAPERS.find((w) => w.id === id) || WALLPAPERS[0];

/** The URL of an uploaded picture (served only to signed-in people). */
export const imageUrl = (file) => `/api/settings/background/${encodeURIComponent(file)}`;
