/**
 * =============================================================================
 * glass.config.js — The Behemoth's Glassparency settings
 * =============================================================================
 * Deep-merged over Glassparency's built-in presets (node_modules/glassparency/
 * dist/glass.config.json), so only what Behemoth changes is listed. Change
 * the LOOK of the glass controls here, not in the components.
 *
 * Group names = Glassparency's presets (see its README, "Built-in groups").
 * `themes.dark` lists only what differs in dark mode.
 * =============================================================================
 */

// The macOS window buttons (close / minimize / maximize), matched to macOS
// Tahoe's (screen recording 2026-11-02): an opaque, flat colour fill that
// squishes when pressed. The glass only draws the fill + squish now — its own
// rim / glow / border are off, because the Tahoe rim (pale, brightest top and
// bottom) and the hover glyphs are CSS on top (desktop/Window.module.css
// .light). Colours sampled from the recording. (Was the Glass UI lab's
// TRAFFIC look; the squish settings are unchanged.)
const TRAFFIC_LIGHT = { shape: 'circle', chromaticAberration: 0, tintOpacity: 1, thickness: 4, bevel: 4, ior: 1.3, blur: 0, rimLight: 0, innerGlow: 0, borderOpacity: 0, shadowColor: '#000000', shadowOpacity: 0.18, shadowBlur: 2, shadowY: 0.5, pressScale: 1, squish: 1, squishGrow: 1.12, squishPull: 16, squishBounce: 0.6 };

// A window's frame (desktop/Window.jsx FrameLayer): Liquid Glass over the
// wallpaper behind the title bar and the slim rim round the body, bent at
// the edges by the bevel. 2026-11-02: blurrier (blur 3 → 8), stronger
// refraction (ior 1.3 → 1.45) and less colour fringing (chromatic
// aberration 0.04 → 0.015), as asked.
const WINDOW_FRAME = { shape: 'roundedRectangle', radius: 'auto', blur: 8, saturation: 1.5, thickness: 22, bevel: 10, ior: 1.45, chromaticAberration: 0.015, rimLight: 0.6, innerGlow: 0.12, tint: '#ffffff', tintOpacity: 0.28, borderOpacity: 0.55, shadowOpacity: 0 };

const glassConfig = {
  groups: {
    trafficRed: { ...TRAFFIC_LIGHT, tint: '#ed4f4b' },
    trafficYellow: { ...TRAFFIC_LIGHT, tint: '#f7b505' },
    trafficGreen: { ...TRAFFIC_LIGHT, tint: '#1db01a' },
    windowFrame: WINDOW_FRAME,
    // Environment Manager's section list (GlassSidebar): a softer panel corner
    // that sits well with the 6 px padding round the rows, and a lens whose
    // corners match the rows (apps/env/EnvManager.module.css .sectionBtn).
    sidebarPanel: { radius: 16 },
    sidebarLens: { radius: 11 },
  },
  themes: {
    dark: {
      groups: {
        // Text fields / drop-downs over the dark window body: a touch darker
        // and more opaque than the built-in dark capsule, so white text reads
        // clearly.
        textField: { tint: '#0f1222', tintOpacity: 0.62, borderOpacity: 0.22 },
        textFieldFocus: { tint: '#0f1222', tintOpacity: 0.72, borderOpacity: 0.45 },
        sidebarPanel: { tint: '#0f1222', tintOpacity: 0.55 },
        sidebarLens: { tint: '#818cf8', tintOpacity: 0.28, borderOpacity: 0.3 },
        // Dark windows: a navy tint (like the old frosted frame) so the white
        // title text still reads over bright wallpapers; edges stay clear.
        windowFrame: { tint: '#141a33', tintOpacity: 0.4, borderOpacity: 0.22, rimLight: 0.45 },
      },
    },
  },
};

export default glassConfig;

/**
 * Pass to every <GlassTabBar glassProps={TAB_BAR_GLASS}>.
 * Glassparency 1.3.6 moved tab bars onto the new "top" WebGL layer — a canvas
 * fixed to the browser window at z-index 48. Inside a console window that
 * canvas paints OVER the tab labels (the window is its own stacking context)
 * and would also draw over any window stacked on top. 1.3.5 put them on the
 * "float" layer, which is what Behemoth's windows were built for, so pin
 * it back here.
 */
export const TAB_BAR_GLASS = { bar: { layer: 'float' } };
