/**
 * =============================================================================
 * desktop/apps.jsx — Behemoth's "apps" (desktop icons → windows)
 * =============================================================================
 * One entry per app: its icon (a coloured tile with a white glyph), the
 * window's default size, and the component shown inside. hostOnly = needs
 * the real server (hidden in a container — appsFor()). Apps switched off in
 * the App Store (capabilities.apps.disabled) are left out too.
 * Apps that arrive in a later phase show a "Coming in Phase N" placeholder
 * describing what they will do, so the desktop is complete from day one.
 * =============================================================================
 */

import { lazy } from 'react';

// Each app's code is downloaded the first time its window opens (React.lazy):
// the desktop itself stays small, and apps switched off in the App Store are
// never downloaded at all. (The window shows a loading note meanwhile — Desktop.jsx.)
const About = lazy(() => import('../apps/About.jsx'));
const EnvManager = lazy(() => import('../apps/env/EnvManager.jsx'));
const Overview = lazy(() => import('../apps/Overview.jsx'));
const Processes = lazy(() => import('../apps/Processes.jsx'));
const Services = lazy(() => import('../apps/Services.jsx'));
const Logs = lazy(() => import('../apps/Logs.jsx'));
const Files = lazy(() => import('../apps/files/Files.jsx'));
const Security = lazy(() => import('../apps/soc/Security.jsx'));
const Settings = lazy(() => import('../apps/settings/Settings.jsx'));
const Uptime = lazy(() => import('../apps/uptime/Uptime.jsx'));
const Database = lazy(() => import('../apps/dbx/Database.jsx'));
const Changes = lazy(() => import('../apps/changes/Changes.jsx'));
const Deploy = lazy(() => import('../apps/deploy/Deploy.jsx'));
const Jobs = lazy(() => import('../apps/jobs/Jobs.jsx'));
const Users = lazy(() => import('../apps/settings/Users.jsx'));
const Vault = lazy(() => import('../apps/vault/Vault.jsx'));
const Sites = lazy(() => import('../apps/sites/Sites.jsx'));
const AppStore = lazy(() => import('../apps/AppStore.jsx'));
const Backups = lazy(() => import('../apps/backups/Backups.jsx'));
const Updates = lazy(() => import('../apps/updates/Updates.jsx'));
const AgentsApp = lazy(() => import('../apps/agents/AgentsApp.jsx'));
const VesselsApp = lazy(() => import('../apps/vessels/Vessels.jsx'));
const CustomApp = lazy(() => import('../apps/custom/CustomApp.jsx'));
const AIApp = lazy(() => import('../apps/ai/AI.jsx'));

/** White line glyphs, 24×24, drawn with currentColor. */
const G = {
  ai: (
    <>
      <path d="M12 3l1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8L12 3Z" />
      <path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8L19 15Z" />
    </>
  ),
  overview: <path d="M4 19V11M10 19V5M16 19v-6M22 19H2" />,
  processes: (
    <>
      <rect x="4" y="4" width="16" height="16" rx="2" />
      <rect x="9" y="9" width="6" height="6" />
      <path d="M9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 14h3M1 9h3M1 14h3" />
    </>
  ),
  services: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />
    </>
  ),
  logs: <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6M8 13h8M8 17h8M8 9h2" />,
  files: <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />,
  env: (
    <>
      <path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3" />
      <path d="M1 14h6M9 8h6M17 16h6" />
    </>
  ),
  security: (
    <>
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
      <path d="M9 12l2 2 4-4" />
    </>
  ),
  // A database cylinder (the Database app)
  database: (
    <>
      <ellipse cx="12" cy="5" rx="8" ry="3" />
      <path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3" />
    </>
  ),
  // A rocket (the Deploy center)
  deploy: (
    <>
      <path d="M5 15c-1.5 1.3-2 5-2 5s3.7-.5 5-2c.7-.8.7-2.1-.1-2.9a2.1 2.1 0 0 0-2.9-.1z" />
      <path d="M12 15l-3-3a22 22 0 0 1 2-4A12.9 12.9 0 0 1 22 2c0 2.7-.8 7.5-6 11a22.4 22.4 0 0 1-4 2z" />
      <path d="M9 12H4s.6-3 2-4c1.6-1.1 5 0 5 0M12 15v5s3-.6 4-2c1.1-1.6 0-5 0-5" />
    </>
  ),
  // A calendar with a clock hand (the Jobs app: cron + timers)
  jobs: (
    <>
      <rect x="3" y="4" width="18" height="17" rx="2" />
      <path d="M16 2v4M8 2v4M3 10h18M12 14v3l2 1" />
    </>
  ),
  // A clock with a list (the Changes app: change log + maintenance)
  changes: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </>
  ),
  // Two people (the Users app: Behemoth's accounts)
  users: (
    <>
      <circle cx="9" cy="8" r="3.5" />
      <path d="M2.5 20c.6-3.6 3.3-5.5 6.5-5.5s5.9 1.9 6.5 5.5" />
      <path d="M16 4.6a3.5 3.5 0 0 1 0 6.8M18.5 14.9c1.7.8 2.8 2.5 3.1 5.1" />
    </>
  ),
  // A padlock (the Vault: shared passwords + 2FA codes)
  vault: (
    <>
      <rect x="4" y="10" width="16" height="11" rx="2" />
      <path d="M8 10V7a4 4 0 0 1 8 0v3M12 14.5v2.5" />
    </>
  ),
  // Stacked browser windows (the Sites app: the websites Behemoth looks after)
  sites: (
    <>
      <rect x="3" y="7" width="15" height="12" rx="2" />
      <path d="M3 11h15M6 4h13a2 2 0 0 1 2 2v9" />
    </>
  ),
  // Four tiles, one lifted (the App Store: switch apps on / off)
  appstore: (
    <>
      <rect x="3" y="3" width="7.5" height="7.5" rx="2" />
      <rect x="13.5" y="3" width="7.5" height="7.5" rx="2" />
      <rect x="3" y="13.5" width="7.5" height="7.5" rx="2" />
      <path d="M17.25 13.5v7.5M13.5 17.25H21" />
    </>
  ),
  // An open box (Vessels: containers)
  vessels: (
    <>
      <path d="M12 3 3 7.5v9L12 21l9-4.5v-9L12 3Z" />
      <path d="M3 7.5 12 12l9-4.5M12 12v9" />
    </>
  ),
  // Three stacked servers (the Agents app: your other servers)
  agents: (
    <>
      <rect x="3" y="3" width="18" height="5" rx="1.5" />
      <rect x="3" y="10" width="18" height="5" rx="1.5" />
      <rect x="3" y="17" width="18" height="4" rx="1.5" />
      <path d="M7 5.5h.01M7 12.5h.01M7 19h.01" />
    </>
  ),
  // A circular arrow with an up arrow inside (the Updates app)
  updates: (
    <>
      <path d="M21 12a9 9 0 1 1-3-6.7L21 8" />
      <path d="M21 3v5h-5M12 16V8M9 11l3-3 3 3" />
    </>
  ),
  // A box with an arrow going in (the Backups app)
  backups: (
    <>
      <path d="M21 8v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V8" />
      <rect x="2" y="3" width="20" height="5" rx="1" />
      <path d="M12 11v6M9 14l3 3 3-3" />
    </>
  ),
  // A heartbeat line (the Uptime app)
  uptime: <path d="M2 12h4l2-5 4 10 2-5h8" />,
  settings: (
    <>
      <rect x="2" y="5" width="20" height="6" rx="3" />
      <circle cx="16" cy="8" r="1.6" />
      <rect x="2" y="13" width="20" height="6" rx="3" />
      <circle cx="8" cy="16" r="1.6" />
    </>
  ),
  about: (
    <>
      <rect x="2" y="3" width="20" height="14" rx="2" />
      <path d="M8 21h8M12 17v4" />
    </>
  ),
};

// The app icons (src/assets/app-icons/<app id>.webp — 256 px WebP made from
// the 1024 px PNG artwork with cwebp). Vite gives each a hashed URL; the
// browser only fetches the ones actually shown.
const ICON_URLS = Object.fromEntries(
  Object.entries(import.meta.glob('../assets/app-icons/*.webp', { eager: true, query: '?url', import: 'default' })).map(([file, url]) => [file.split('/').pop().replace('.webp', ''), url]),
);

/**
 * An app's icon. With artwork (ICON_URLS): the image fills `className`'s box
 * (its own rounded shape — no tile colour behind it). Without (e.g. a custom
 * app later): the coloured tile + the white line glyph, as before.
 * children: badges etc. on its corner.
 */
export function AppIcon({ id, className, glyphSize = 26, children }) {
  // Built-in artwork, or a custom app's own icon (served from its package).
  const url = ICON_URLS[id] || APP_BY_ID[id]?.iconUrl;
  if (url) {
    return (
      <span className={className} style={{ background: 'none', boxShadow: 'none' }} aria-hidden={children ? undefined : 'true'}>
        <img src={url} alt="" draggable={false} decoding="async" style={{ width: '100%', height: '100%', display: 'block' }} />
        {children}
      </span>
    );
  }
  return (
    <span className={className} style={{ background: APP_BY_ID[id]?.tile || 'linear-gradient(145deg, #94a3b8, #475569)' }} aria-hidden={children ? undefined : 'true'}>
      <AppGlyph id={id} size={glyphSize} />
      {children}
    </span>
  );
}

export function AppGlyph({ id, size = 26 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {G[id]}
    </svg>
  );
}

/**
 * The apps, in desktop order.
 * tile: the icon's gradient. size: the window's default width/height.
 */
export const APPS = [
  {
    id: 'sites',
    name: 'Sites',
    tile: 'linear-gradient(145deg, #56b8e0, #1e3a8a)',
    size: [960, 660],
    render: () => <Sites />,
  },
  {
    id: 'overview',
    name: 'Overview',
    tile: 'linear-gradient(145deg, #38bdf8, #2563eb)',
    size: [940, 680],
    render: () => <Overview />,
  },
  {
    id: 'processes',
    name: 'Processes',
    tile: 'linear-gradient(145deg, #a78bfa, #6d28d9)',
    size: [860, 560],
    render: () => <Processes />,
  },
  {
    id: 'services',
    hostOnly: true, // acts on the HOST — hidden when Behemoth runs in a container…
    viaHostAgent: true, // …unless a host agent does it (Agents app → “Behemoth’s host”, Phase 18b)
    name: 'Services',
    tile: 'linear-gradient(145deg, #34d399, #059669)',
    size: [780, 520],
    render: () => <Services />,
  },
  {
    id: 'logs',
    name: 'Logs',
    tile: 'linear-gradient(145deg, #94a3b8, #475569)',
    size: [900, 580],
    render: () => <Logs />,
  },
  {
    id: 'files',
    name: 'Files',
    tile: 'linear-gradient(145deg, #fbbf24, #d97706)',
    size: [900, 600],
    render: () => <Files />,
  },
  {
    id: 'env',
    name: 'Environment Manager',
    tile: 'linear-gradient(145deg, #818cf8, #4338ca)',
    size: [980, 660],
    render: () => <EnvManager />,
  },
  {
    id: 'security',
    name: 'Security',
    tile: 'linear-gradient(145deg, #f87171, #b91c1c)',
    size: [1060, 700],
    render: () => <Security />,
  },
  {
    id: 'uptime',
    name: 'Uptime',
    tile: 'linear-gradient(145deg, #4ade80, #15803d)',
    size: [1000, 660],
    render: () => <Uptime />,
  },
  {
    id: 'database',
    name: 'Database',
    tile: 'linear-gradient(145deg, #2dd4bf, #0f766e)',
    size: [1100, 700],
    render: () => <Database />,
  },
  {
    id: 'backups',
    name: 'Backups',
    tile: 'linear-gradient(145deg, #34d399, #0f766e)',
    size: [1000, 680],
    render: () => <Backups />,
  },
  {
    id: 'changes',
    name: 'Changes',
    tile: 'linear-gradient(145deg, #fb923c, #c2410c)',
    size: [1000, 660],
    render: () => <Changes />,
  },
  {
    id: 'deploy',
    hostOnly: true, // acts on the HOST — hidden when Behemoth runs in a container
    name: 'Deploy',
    tile: 'linear-gradient(145deg, #60a5fa, #1d4ed8)',
    size: [1000, 680],
    render: () => <Deploy />,
  },
  {
    id: 'agents',
    name: 'Agents',
    tile: 'linear-gradient(145deg, #a78bfa, #4c1d95)',
    size: [980, 680],
    render: () => <AgentsApp />,
  },
  {
    id: 'vessels',
    name: 'Vessels',
    hostOnly: true, // Docker on the HOST — hidden when Behemoth runs in a container…
    viaHostAgent: true, // …unless the host agent does it (Phase 18b: Vessels through agents)
    tile: 'linear-gradient(145deg, #60a5fa, #1d4ed8)',
    size: [1040, 700],
    render: () => <VesselsApp />,
  },
  {
    id: 'ai',
    name: 'AI',
    tile: 'linear-gradient(145deg, #a78bfa, #6d28d9)',
    size: [900, 640],
    render: () => <AIApp />,
  },
  {
    id: 'updates',
    name: 'Updates',
    tile: 'linear-gradient(145deg, #38bdf8, #0369a1)',
    size: [960, 700],
    render: () => <Updates />,
  },
  {
    id: 'jobs',
    name: 'Jobs',
    tile: 'linear-gradient(145deg, #c084fc, #7e22ce)',
    size: [980, 640],
    render: () => <Jobs />,
  },
  {
    id: 'users',
    name: 'Users',
    tile: 'linear-gradient(145deg, #f472b6, #be185d)',
    size: [1040, 640],
    render: () => <Users standalone />,
  },
  {
    id: 'vault',
    name: 'Vault',
    tile: 'linear-gradient(145deg, #facc15, #a16207)',
    size: [980, 660],
    render: () => <Vault />,
  },
  {
    id: 'appstore',
    name: 'App Store',
    tile: 'linear-gradient(145deg, #a3e635, #4d7c0f)',
    size: [900, 640],
    render: () => <AppStore />,
  },
  {
    id: 'settings',
    name: 'Settings',
    tile: 'linear-gradient(145deg, #9ca3af, #4b5563)',
    size: [860, 600],
    render: () => <Settings />,
  },
  {
    id: 'about',
    name: 'About',
    tile: 'linear-gradient(145deg, #22d3ee, #0e7490)',
    size: [520, 520],
    render: () => <About />,
  },
];

export const APP_BY_ID = Object.fromEntries(APPS.map((a) => [a.id, a]));

/**
 * Custom apps (.bhm, Phase 19) — from capabilities.customApps. Each becomes
 * an app entry "bhm:<id>" like the built-in ones (APP_BY_ID too, so windows,
 * the taskbar and search find them), shown in its sandboxed iframe.
 */
function customEntries(list = []) {
  return list.map((c) => {
    const entry = { id: `bhm:${c.id}`, name: c.name, custom: c, iconUrl: c.iconUrl, size: [900, 640], render: () => <CustomApp app={c} /> };
    APP_BY_ID[entry.id] = entry;
    return entry;
  });
}

/**
 * The apps this server can offer. In a container (caps.container) the
 * host-only ones (system services; deploy / Ubuntu updates / reboot) would
 * act on the container, not the server — so they're hidden, unless the app
 * can go through a HOST AGENT (viaHostAgent) and one is set up
 * (caps.hostAgent — agents/host.js, Phase 18b).
 */
export const appsFor = (caps = {}) => {
  const off = new Set(caps.apps?.disabled || []);
  return [...APPS.filter((a) => !off.has(a.id) && !(caps.container && a.hostOnly && !(a.viaHostAgent && caps.hostAgent))), ...customEntries(caps.customApps)];
};
