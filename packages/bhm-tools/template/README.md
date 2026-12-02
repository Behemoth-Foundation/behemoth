# __NAME__ — a Behemoth custom app

    npm install
    npm run build        # Vite → dist/
    bhm pack             # build + check + zip + sign → __ID__-<version>.bhm

Install the .bhm in Behemoth: App Store → Install from file.

- `bhm.json` — the app's id, version, icon and the PERMISSIONS it asks for.
  Raise "version" for every update; sign updates with the same key.
- `window.bhm` (Behemoth's /bhm/sdk.js) is the only way to Behemoth — the app
  runs sandboxed (no network, no cookies, no API).
- `/bhm/ui.css` gives Behemoth's look — see the Components tab.
- `npm run dev` shows the page on its own (no bridge outside Behemoth).

See "Build a Behemoth app" (docs/custom-apps.md in Behemoth).
