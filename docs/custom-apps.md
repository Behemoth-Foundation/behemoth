# Build a Behemoth app

A **custom app** is a small web app that runs inside Behemoth's desktop, in
its own window, with Behemoth's look. You build it like any web page, pack it
into a `.bhm` file and install it from the **App Store → Install from file**.

Custom apps are **sandboxed**. They can't see your session, call Behemoth's
API or reach the network. They can only ask Behemoth for what their
**permissions** allow, and an admin approves those at install, like phone app
permissions.

## Start an app

The `bhm` tool is in Behemoth's repository: `packages/bhm-tools` (no
dependencies). Link it once:

```bash
cd packages/bhm-tools && npm link
```

Then:

```bash
bhm new weather-board --id com.example.weatherboard --name "Weather Board"
cd weather-board
npm install
bhm keygen        # once: your developer key (~/.config/bhm/key.json)
bhm pack          # build + check + zip + sign → com.example.weatherboard-0.1.0.bhm
```

The starter is **Vite + React** (pinned versions). Its **Components** tab
shows every UI-kit component; copy what you need.

`npm run dev` shows the page on its own, but the bridge only exists inside
Behemoth. To try the bridge, pack the app and install it.

## The package

A `.bhm` file is a zip:

| File | What |
| --- | --- |
| `bhm.json` | The config (below). |
| `index.html` | The entry page (`entry` in `bhm.json`). |
| `assets/…`, `app/…` | Compiled JavaScript, CSS, images, fonts, JSON. |
| `PUBLICKEY`, `SIGNATURE` | The developer's minisign key and signature (`bhm pack` adds them). |

Behemoth refuses a package with:

- paths that are absolute, contain `..` or a backslash, or are more than 8 folders deep;
- symbolic links, encrypted or ZIP64 entries, or damaged files;
- file types other than `html js mjs css json svg png jpg jpeg webp woff2`
  (no source maps, no scripts of other kinds);
- more than 500 files, 20 MB unpacked, 5 MB in one file or 10 MB packed;
- a `bhm.json` with unknown keys or bad values.

JSX must be **compiled** (Vite does it). Behemoth has no compiler.

## `bhm.json`

```json
{
  "id": "com.example.weatherboard",
  "name": "Weather Board",
  "version": "1.2.0",
  "description": "The sites and the weather where they are.",
  "category": "Tools",
  "icon": "assets/icon.svg",
  "entry": "index.html",
  "author": "Example Ltd",
  "homepage": "https://example.com/weather-board",
  "minBehemoth": "0.2.0",
  "permissions": ["sites:read", "storage", "theme"],
  "routes": [{ "path": "/forecast", "title": "Forecast", "description": "Tomorrow, per site." }],
  "updates": "https://example.com/weather-board/latest.json"
}
```

| Key | Rules |
| --- | --- |
| `id` | Reverse-DNS, lower case. The same id updates the same app. |
| `version` | `1.2.3` (optionally `-beta.1`). Updates must be newer: no downgrades. |
| `category` | `Sites`, `Server`, `Security`, `Data`, `Tools` or `Custom`. |
| `icon` | An svg / png / webp in the package. |
| `minBehemoth` | The oldest Behemoth it runs on. |
| `permissions` | See below. |
| `routes` | Pages other parts of Behemoth can open: Search lists them ("Weather Board → Forecast"), and the link `bhm://com.example.weatherboard/forecast` opens one. The app gets the `route` event. |
| `updates` | Where newer versions are published (https). See "Updates". |

## Permissions

| Permission | What the app may do |
| --- | --- |
| `sites:read` | See the sites: name, slug, domain, where it runs, health. Never folders, env files, processes or secrets. |
| `uptime:read` | See the Uptime monitors and whether they are up. |
| `logs:read:<slug>` | Read the last lines (≤ 200) of ONE site's log, named in the permission. |
| `notify:send` | Send notifications through your Notifications rules (the event "Custom apps"): at most 10 an hour, never "critical". |
| `storage` | Its own key-value store in Behemoth: ≤ 200 keys, 64 KB a value, 1 MB in all. Shared by everyone who uses the app; removed with it. |
| `openApp` | Open Behemoth's own apps (not other custom apps). |
| `theme` | Follow Behemoth's light / dark theme. |

**The server checks every call** against the permissions granted at install.
The desktop only passes calls on. Every call is in the audit log, and each
app is limited to 120 calls a minute per person.

An **update that asks for a new permission** shows it, marked "new in this
version", before the admin installs it.

## The SDK: `window.bhm`

Load it from Behemoth itself, so it always matches the Behemoth the app runs in:

```html
<link rel="stylesheet" href="/bhm/ui.css" vite-ignore />
<script src="/bhm/sdk.js" vite-ignore></script>
```

(`vite-ignore` keeps Vite from trying to bundle them. Without Vite, leave it out.)

```js
const { app, theme } = await bhm.ready;         // the app connected: its info (+ the theme)

await bhm.sites.list();                          // sites:read
await bhm.uptime.list();                         // uptime:read
await bhm.logs.tail('shop', { lines: 50 });      // logs:read:shop
await bhm.notify.send({ title: 'Rain tomorrow', message: '…', severity: 'info' });   // notify:send
await bhm.storage.set('city', { name: 'Lisbon' });                                    // storage
await bhm.storage.get('city');  await bhm.storage.list();  await bhm.storage.delete('city');
await bhm.openApp('uptime');                     // openApp
await bhm.theme.get();                           // theme → { mode: 'light' | 'dark' }

bhm.on('theme', (t) => …);                       // Behemoth's theme changed (theme)
bhm.on('route', ({ path }) => …);                // opened at one of your routes
```

A refused call **rejects** with an `Error` whose `code` says why:
`NOT_PERMITTED`, `RATE_LIMITED`, `UNKNOWN`, `TIMEOUT`, `NO_APP`.

**Starting:** the window shows "Starting…" until the SDK connects (it does so
as soon as `/bhm/sdk.js` loads). An app that never connects gets a notice
after 8 s, with **Reload it** and **Show it anyway**.

## The UI kit: `/bhm/ui.css`

Behemoth's colours, radius and fonts, light and dark (it follows
`<html data-theme>`, which the SDK sets when the app has `theme`).

| Class | What |
| --- | --- |
| `bhm-btn` (`primary`, `danger`, `small`) | Buttons |
| `bhm-field` | A label wrapping an input / select / textarea, or the field itself |
| `bhm-card` | A panel |
| `bhm-row`, `bhm-stack`, `bhm-spacer` | Layout |
| `bhm-pill` (`ok`, `warn`, `bad`) | Status pills |
| `bhm-table` | Tables |
| `bhm-tabs` > `button[aria-selected]` | Tabs |
| `bhm-notice` (`warn`, `bad`) | Notices |
| `bhm-dialog-wrap` > `bhm-dialog` | A dialog |
| `bhm-muted`, `bhm-mono` | Text |

The starter's **Components** tab shows them all.

## The sandbox

Each app's files are served from `/bhm-apps/<id>/<version>/` with this policy:

```
sandbox allow-scripts; default-src 'none'; script-src 'self';
style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self';
connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'
```

and its window is an `<iframe sandbox="allow-scripts">`. So the app has an
opaque ("null") origin: no cookies, no local storage, no access to
Behemoth's page, no `fetch` and no WebSockets. Everything goes through the
bridge, and the server checks it.

What the sandbox can't stop: an app can still navigate its OWN frame to
another address, and put data in that address. It only ever has the data
its permissions gave it, so grant only what an app needs.

## Signing and updates

- **Signed** packages show the developer's key id at install. **Unsigned**
  ones get a loud warning. They're allowed, for your own apps.
- An **update** must have the same `id` AND the same key. An unsigned app
  stays unsigned; a new key means uninstalling first.
- The signature covers the list of every file (`<sha256>  <path>`, sorted,
  all but `SIGNATURE`) in minisign's format, so `minisign -Vm FILES -p
  PUBLICKEY` checks it too.

**Publishing updates:** put a JSON file at the `updates` address:

```json
{ "version": "1.3.0", "url": "https://example.com/weather-board/1.3.0.bhm", "sha256": "<sha-256 of the .bhm>", "notes": "What's new" }
```

The **Updates** app checks it every 6 hours. **Review update** downloads the
package; its SHA-256 must match, and the normal install checks apply
(same key, no downgrade). The admin then sees the usual preview and installs
it. Nothing installs by itself.

The update address must be https and on the internet. Behemoth refuses
private, loopback and internal addresses, after redirects too.
