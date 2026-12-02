import { StrictMode, useMemo, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { GlassProvider } from 'glassparency';
import './styles/global.css';
import glassConfig from './glass.config.js';
import { initTheme } from './lib/theme.js';
import { getGlassOn, subscribeGlass } from './lib/glassPref.js';
import App from './App.jsx';

// Light / dark on <html data-theme>, BEFORE the first render: every dark CSS
// rule and Glassparency read that attribute. (Without it, in development the
// glass looked for the theme before Vite had injected the CSS and picked the
// light look.) The choice — System / Light / Dark — comes from the Settings
// app (lib/theme.js). No inline script in index.html: the CSP forbids it.
initTheme();

/**
 * GlassProvider (Glassparency, a Liquid Glass library) draws the glass for every control: buttons, switches, text fields,
 * the Environment Manager's section list, progress bars. Behemoth's own
 * look tweaks live in glass.config.js. Where the glass can't run (no WebGL 2,
 * phones under 860 px, "Reduce transparency") the controls keep their own
 * CSS from global.css — same layout, no glass.
 *
 * Settings → Appearance → "Liquid Glass" (lib/glassPref.js) can turn it off
 * for this computer: then the config gets `global.enabled: false`, the
 * library's master switch, and every control uses that same CSS look.
 * GlassProvider re-applies its config whenever the config changes, so the
 * switch works live, without a reload.
 */
function Root() {
  const glassOn = useSyncExternalStore(subscribeGlass, getGlassOn);
  const config = useMemo(() => ({ ...glassConfig, global: { ...glassConfig.global, enabled: glassOn } }), [glassOn]);
  return (
    <GlassProvider config={config}>
      <App />
    </GlassProvider>
  );
}

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);
