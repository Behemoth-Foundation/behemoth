# Sites and the Behemoth agent

Almost everything in Behemoth works **per site**. A site is one website or
app that Behemoth looks after.

## Adding a site

Sites app → **Add site**. Each step is checked live as you type:

| Step | What you give it | What it unlocks |
| --- | --- | --- |
| Basics | Name, domain, its folder | Everything else. The domain also gets a default **Uptime** check. |
| Running | Health check URL; the process (systemd unit, PM2 app or Docker container) | The Uptime monitor watches the health URL; the process can be restarted after an `.env` change. |
| Files | Its `.env` and `.env.example`, and its log files (nginx, JSON lines, syslog or plain) | **Environment Manager**, but only if the `.env.example` is written in [Behemoth env syntax](env-syntax.md). **Logs**, plus the SOC reads nginx and JSON-line logs. |
| Database | Its MongoDB connection string (stored encrypted, never shown again) | **Database** app: a read-only explorer. Give it a **read-only** database user. |

The site's card then shows chips for what Behemoth can do for it, plus
these buttons:

- **Maintenance**: where the site hears about maintenance windows (below).
- **Firewall**: how the SOC's blocks reach it ([firewalls](firewalls.md)).
- **App package**: connects a Node app with `@behemoth/agent-node`.

## Per-site apps

| App | Per site |
| --- | --- |
| Logs | Pick a site to see only its log files, plus **Security events (SOC)**: what the SOC got for it. |
| Database | Pick a site to browse its own database. Secret-looking fields are always hidden. |
| Uptime | Every site gets a default monitor (its health URL, else `https://<domain>/`) that follows the site's settings. Edit it to make it yours; delete it to stop the default; **Default check back** restores it. |
| Changes | Pick a site for only its changes, deploy runs and the git history of its folder. |
| Deploy | Deploy configs per site (below). |
| Security | Events, alerts and incidents carry the site they came from. |

## Maintenance notices

1. In the site's app, mount the receiver (from `@behemoth/agent-node`)
   **before** `express.json()`:
   ```js
   const { maintenanceWebhook, maintenance } = require('@behemoth/agent-node');
   app.post('/hooks/behemoth', maintenanceWebhook({ secret: process.env.BEHEMOTH_WEBHOOK_SECRET }));
   app.use((req, res, next) => (maintenance.active() ? res.status(503).send('Back soon') : next()));
   ```
2. Sites app → **Maintenance** → enter the address → **Save**. Copy the
   secret it shows once into the app's `.env` as `BEHEMOTH_WEBHOOK_SECRET`.
3. Press **Test**. Once a 2xx comes back, the site is connected.
4. Changes app → **Maintenance** → schedule a window and tick the sites to
   tell.

Every notice is signed the [Standard Webhooks](https://www.standardwebhooks.com)
way: `maintenance.scheduled`, `started`, `ended` and `cancelled`, each
carrying the window's whole state. Failed sends are retried for about 4
hours with the same `webhook-id`. Any Standard Webhooks library can verify
them.

## Deploy configs

Deploy app → a site → **Add deploy config**: a script (any executable),
its working folder, the user it runs as, a time limit and optional
environment variables.

A config only runs after it is **approved with a "server actions" code**.
Approval puts it on a root-owned allow-list. The root helper checks it
again at every run:

- the script must be a regular, executable file that isn't world-writable;
- it must be owned by root or by the user it runs as;
- **as root:** the script, its working folder and every folder above them
  must be root-owned and not writable by group or others;
- environment variables that change which programs or files run can't be
  set: `PATH`, `HOME`, `BASH_ENV`, `LD_*`, `GIT_*`, `NODE_OPTIONS`,
  `PYTHON*` and similar. Set those inside the script instead.

Approved scripts are read-only in the Files app. Change them over SSH, then
approve the config again.

## Serving a site (hosting)

The Add-site wizard's **Serve it** step can set up the site's web server:

- **Static files:** the folder, or a web folder inside it such as `public`
  or `dist`. It can work as a single-page app, where unknown paths go to
  `index.html`.
- **An app on a port:** nginx sends requests on to `127.0.0.1:<port>`,
  WebSockets included. Optionally, Behemoth also runs the app as its own
  systemd service: never as root, with its `.env` loaded, and restarted if
  it fails.
- **PHP:** nginx and PHP-FPM. PHP-FPM is installed if it's missing.
- **HTTPS:**
  - **Let's Encrypt.** You agree to its terms. The domain must point at the
    server and port 80 must be open. certbot renews the certificate.
  - **A Cloudflare origin certificate.** You paste it, and it's written on
    the server for root only. It's never stored in Behemoth.
  - **Plain HTTP,** when something in front of the server handles HTTPS.

Saving the wizard only stores the fields. The site's card → **Hosting**
shows the **exact** file Behemoth will write, then **Set it up** applies it
with the server code. Behemoth only ever writes its own files
(`/etc/nginx/sites-available/behemoth-site-<slug>.conf` and
`behemoth-site-<slug>.service`). Every change is followed by `nginx -t` and
a reload. Anything nginx refuses is rolled back, so one site can't break
the others. Dot files such as `.env` and `.git` are never served.

- **On another server,** the Go agent does the same with that server's
  agent code. The Node agent asks you to switch to the Go one.
- **In Docker,** Caddy serves the site instead, and gets and renews Let's
  Encrypt certificates itself:
  - Static files go in the `www` volume (`/srv/www/<site>`).
  - An app is reached as `host.docker.internal:<port>`, or by its container
    name.
  - PHP needs its own container.

Removing a site offers to remove its web server config first. Certificates
are kept.

## Sites on other servers: the agent

Sites app → **Servers** (or the **Agents** app) → **Add a server** gives a
one-time install command, valid for 1 hour. Run it on the other server.

There are two agents, and they speak the same protocol and use the same files:

- **The Go agent** is the default when Behemoth carries its builds, which
  release tarballs and the Docker image do. It's one small program with
  nothing else to install, and it runs on **Linux** (systemd) and **macOS**
  (launchd), on amd64 and arm64. On a Mac, firewall blocks go into a pf
  table in its own anchor (`/etc/pf.conf` is never edited), and deploys run
  as their user without systemd.
- **The Node.js agent** (Ubuntu / Debian with systemd) is still supported
  for this version. To switch a server to the Go agent, run the Go install
  command on it **without** `--token`. It keeps its key, its authenticator
  entry and its approvals.

- The agent **only calls out** to Behemoth, so no port opens on that server.
- It signs every request with its own Ed25519 key. Requests are time-checked
  and can't be replayed.
- At install it shows a QR code for **that server's own** authenticator
  entry. Approving a site, running a deploy and saving an `.env` there all
  need a code from it, and Behemoth never knows that secret.
- It does only what is on its allow-list: a site's `.env`, logs and process
  restart, and approved deploy scripts (same rules as above).
- It ships nginx, SSH, firewall and site logs to the SOC. Logs app → the
  site → **Shipped by its agent (SOC)** shows them.

Then add a site with **On another server** and approve it on the agent
with that server's code.

### The Agents app

- **Servers**: every agent, online or offline, its version (Node or Go),
  the host, and what's approved on it.
- **Updates**: agents update **themselves**, one at a time. Each agent:
  - installs only a release **signed with Behemoth's agent release key**.
    That key is built into the agent; Behemoth itself can't sign anything.
  - refuses a version older than the one it runs.
  - checks every file of the download against the signed list.
  - swaps itself over and arms a 60-second watchdog. If the new version
    can't reach Behemoth in time, the watchdog puts the old one back and
    restarts it. The roll stops at the first failure.
- **Test console**: send an action the agent already supports (status,
  inspect a path, service status, list firewall blocks, or a firewall test
  that blocks and unblocks `192.0.2.123`, a documentation address that
  reaches nobody) and see the raw request, response and timing.

Releases are signed by `scripts/release.sh` with the agent release key. You
make that key once with `node scripts/sign-agent.js keygen ~/.behemoth`; its
public half goes into the agents. A release without it still ships the Go
builds, but agents then update by running their installer again.
