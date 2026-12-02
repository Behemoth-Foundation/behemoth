# @behemoth/agent-node

Connects a Node.js app (Express, Connect or plain `http`) to **Behemoth**. It has no dependencies and needs Node 20 or newer.

| Piece | What it does |
|---|---|
| `securityLog()` | Writes security events as JSON lines in [Elastic Common Schema](https://www.elastic.co/guide/en/ecs/current/) format. Behemoth's SOC reads them: add the file to the site in the Sites app with format **json-ecs**, and the Behemoth agent on that server ships it. |
| `blocklist()` | Refuses every IP address that the SOC blocks. It pulls the list from Behemoth every minute. If Behemoth can't be reached, it keeps the last list (fail open). |
| `honeypot()` | Answers the paths that scanners probe (`/.env`, `/.git/config`, `/wp-login.php`…) with fake content and logs who fetched them. That content contains fake "canary" secrets; if one comes back in a later request, it is logged as a high-severity threat. |
| `maintenanceWebhook()` | Receives Behemoth's maintenance notices, signed with [Standard Webhooks](https://www.standardwebhooks.com). `maintenance.active()` then tells your app whether a window is running. |

## Install

The package isn't on npm yet. Install it from a Behemoth checkout:

```bash
npm install /path/to/behemoth/packages/agent-node
```

## Example (Express)

```js
const express = require('express');
const { securityLog, blocklist, honeypot, maintenanceWebhook, maintenance } = require('@behemoth/agent-node');

const app = express();
app.set('trust proxy', 1); // behind nginx: req.ip = the real client

const security = securityLog({ file: '/var/log/shop/security.json', service: 'shop' });

// 1. Refuse what Behemoth's SOC blocks. The token comes from the Sites app → the site → App package.
app.use(blocklist({ url: 'https://behemoth.example.com/feed/blocklist.txt', token: process.env.BEHEMOTH_FEED_TOKEN, log: security }));

// 2. Maintenance notices. This route reads the raw body itself, so mount it before express.json().
app.post('/hooks/behemoth', maintenanceWebhook({ secret: process.env.BEHEMOTH_WEBHOOK_SECRET }));

app.use(express.json());

// 3. Honeypot: canaries early (after the body parser), decoys late (before the 404 handler).
const trap = honeypot({ log: security });
app.use(trap.canaries);

app.post('/login', (req, res) => {
  const ok = checkPassword(req.body.user, req.body.password); // yours
  if (!ok) {
    security.authFailed(req, req.body.user, 'wrong password');
    return res.status(401).end();
  }
  security.authSucceeded(req, req.body.user);
  res.end();
});

app.use((req, res, next) => (maintenance.active() ? res.status(503).send('Back soon') : next()));
app.use(trap.decoys);
app.use((req, res) => res.status(404).end());
```

## Event names

Behemoth's SOC prefixes every event name with `app.`:

| Event | Severity | Written by |
|---|---|---|
| `auth.login.failed` / `auth.login.success` | low / info | `authFailed` / `authSucceeded` |
| `access.denied` | low | `accessDenied` |
| `threat.<kind>` | your choice | `threat` |
| `http.blocked` | info | `blocklist` |
| `http.honeypot_hit` | low | `honeypot` |
| `http.honeypot_canary` | high | `honeypot` |

`security.event(action, { req, user, outcome, category, severity, message, status, labels })` writes any other event.

## Notes

- **Never logged:** passwords, tokens, cookies and `Authorization` headers. Only the user name you pass in is written.
- **Self-signed Behemoth:** if your Behemoth uses a self-signed certificate, start your app with `NODE_EXTRA_CA_CERTS=/path/to/behemoth.pem` so the block-list fetch trusts it.
- **Decoy paths:** check `honeypot().paths` against your own routes. Use `skipPaths` to drop decoys you serve yourself and `extraPaths` to add more. If nginx answers dotfiles itself, let those paths through to your app.
- **Tests:** `npm test` (uses `node:test`).
