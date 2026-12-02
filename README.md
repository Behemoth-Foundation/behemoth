<p align="center"><img src="assets/Behemoth-Logo.png" alt="Behemoth" width="128" height="128"></p>

<h1 align="center">Behemoth</h1>
<p align="center"><strong>Huge in capability, light in footprint.</strong></p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/licence-AGPL--3.0-blue" alt="Licence: AGPL-3.0"></a>
  <a href="https://www.youtube.com/@RicoSuaveDev"><img src="https://img.shields.io/badge/video%20tutorials-YouTube-red?logo=youtube" alt="Video tutorials on YouTube"></a>
</p>

Behemoth is a self-hosted server console: one HTTPS page with a desktop of
apps for running a server and the sites on it.

**New to Behemoth?** Watch the [video tutorials on YouTube](https://www.youtube.com/@RicoSuaveDev):
short captioned videos that show every app and how to set it up, from
installing Behemoth onwards. Every feature in plain words: [docs/features.md](docs/features.md).

## Screenshots

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/desktop.jpg" alt="The Behemoth desktop with the Overview app open: live CPU, memory, load, network and uptime"><br><sub><b>The desktop</b> — every tool is an app, in its own window</sub></td>
    <td width="50%"><img src="docs/screenshots/sites.jpg" alt="The Add a site wizard, every check green: folder, domain, health check, settings file, log and service"><br><sub><b>Sites</b> — add your website; every setting is checked live</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/security.jpg" alt="The Security dashboard: open alerts and incidents, blocked addresses, security events and website requests per hour"><br><sub><b>Security</b> — alerts, incidents, blocks and a posture check</sub></td>
    <td><img src="docs/screenshots/backups.jpg" alt="A nightly backup job: last backup OK and last proven restore passed"><br><sub><b>Backups</b> — encrypted, scheduled, and test-restored to prove they work</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/ai.jpg" alt="AI Chat answering a question with a small local model"><br><sub><b>AI</b> — models on your own server, AI Chat and AI agents</sub></td>
    <td><img src="docs/screenshots/vessels.jpg" alt="Vessels: two running containers and one container's settings and live logs"><br><sub><b>Vessels</b> — Docker containers, without the keys to the whole server</sub></td>
  </tr>
</table>

## The apps

| App | What it does |
| --- | --- |
| Sites | The websites / apps on the server: folder, domain, health check, process, .env, logs, database — checked live as you add them |
| Overview, Processes, Services, Logs | Live server stats, processes, systemd / PM2 services, every log |
| Files | The whole disk, through a root helper with hard safety rules |
| Environment Manager | Edit Behemoth's and your sites' `.env` settings safely — typed fields, secrets hidden, backups, restore; Behemoth's own with a start-up check and automatic roll-back. Sites need their `.env.example` in [Behemoth env syntax](docs/env-syntax.md) |
| Security (SOC) | Detection rules, alerts, incidents, blocks, AbuseIPDB, vulnerability scan, playbooks, automations |
| Uptime | Monitors + certificates, and public [status pages](docs/status-pages.md): static files with no internals, on their own domain or through a Cloudflare tunnel |
| Changes, Database, Jobs, Deploy, Vault | Change log + maintenance windows, read-only MongoDB explorer, cron / timers, deploys, an end-to-end encrypted password vault |
| Notifications | Alerts by email, Slack, Teams, Discord, Telegram, ntfy, Pushover, SMS or a signed webhook — rules, quiet hours, digests |
| Backups | Encrypted backups (restic) of Behemoth, sites, folders and Docker volumes to S3, SFTP, FTP(S), WebDAV, SMB, cloud drives or a disk; one-button restore and a monthly test restore |
| Updates | Ubuntu, Node.js, each site's npm packages, Docker images, custom apps and Behemoth itself, in one place |
| Agents | Your other servers through the Behemoth agent: health, approved actions, signed self-updates |
| Vessels | Containers (Docker): start / stop, live logs, CPU + memory, a command runner, images, volumes, networks. Through a root helper that passes on a checked subset of Docker — Behemoth's user is never in the `docker` group; risky containers need the server code. Off until switched on in the App Store |
| AI | Local engines (Ollama, llama.cpp, vLLM), AI Chat with local or cloud models (Claude, OpenAI), and the OpenClaw and Hermes Agent assistants locked in containers behind Behemoth's sign-in |
| Users | Accounts with roles; mandatory 2FA |
| App Store | Switch apps on or off for this server: a switched-off app is hidden for everyone, its API closes and its background work stops (nothing is deleted). Install sandboxed [custom apps](docs/custom-apps.md) (`.bhm`) |

Everyone signs in with their own password **and** a 2FA code. Risky actions
ask for a fresh code. Root-level work goes through small root helpers
on Unix sockets; Behemoth itself runs as an unprivileged user.

Guides: [Every feature](docs/features.md) · [Install](docs/install.md) · [Sites and the agent](docs/sites-and-agent.md) ·
[Hosting](docs/hosting.md) · [Backups](docs/backups.md) · [Notifications](docs/notifications.md) ·
[Status pages](docs/status-pages.md) · [Docker (Vessels)](docs/docker.md) · [AI](docs/ai.md) ·
[Build a Behemoth app](docs/custom-apps.md) · [Firewalls and log sources](docs/firewalls.md) ·
[Env syntax](docs/env-syntax.md) · [Security](SECURITY.md) (report flaws privately) ·
[Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md)

---

## Install on a server

Supported: **Ubuntu 22.04 / 24.04, Debian 12** (amd64 or arm64), with systemd.

```bash
git clone https://github.com/Behemoth-Foundation/behemoth.git /opt/behemoth-src
cd /opt/behemoth-src
sudo ./install.sh            # setup wizard in the terminal
```

Prefer a browser? `sudo ./install.sh --gui` prints an address and a
one-time **setup token**. The wizard asks for the database, the first admin
(with 2FA) and the address, then shows the install's progress.

Fully scripted:

```bash
sudo BEHEMOTH_DB_URI='mongodb+srv://…' ./install.sh --unattended \
  --db remote --domain behemoth.example.com --email you@example.com --admin alice
```

The installer:

- installs what's missing — Node.js 26, nginx, certbot, ufw, … and
  MongoDB 9.0 for a local database. Repository signing keys are checked
  against pinned fingerprints.
- creates the `behemoth` user and settings with fresh secrets
  (`/var/lib/behemoth/behemoth.env`, mode 600).
- sets up the database. A local one is bound to 127.0.0.1 with a password;
  a remote one must use TLS.
- deploys, with HTTPS from Let's Encrypt or a self-signed certificate for
  IP-only installs.
- creates the first admin.

Keep the checkout somewhere the `behemoth` user can read (e.g.
`/opt/behemoth-src`, not a private home folder) so the Deploy center can
show its git status.

### Update / roll back

```bash
sudo /opt/behemoth-src/deploy.sh             # pull + deploy (or use the Deploy center)
sudo /opt/behemoth/current/deploy.sh --rollback
```

Each deploy builds a **new release** in `/opt/behemoth/releases/<time>-<commit>`:

- npm runs as `behemoth`, never as root.
- The release is root-owned and read-only.
- `/opt/behemoth/current` switches to it only once the build succeeds.
- If the new release isn't healthy within 30 s, it switches back by itself.
- The last 5 releases are kept.

## Run with Docker

```bash
cp docker/.env.example .env        # set MONGO_PASSWORD (+ BEHEMOTH_DOMAIN)
docker compose up -d --build
docker compose exec behemoth node server/scripts/create-admin.js admin
```

That starts MongoDB 9.0, Behemoth and Caddy. Caddy provides HTTPS: Let's
Encrypt for a real domain, its own local certificate for `localhost`. Only
Caddy is reachable from outside.

In a container Behemoth hides the apps that would act on the host instead
of the container (system services, updates / reboot, the server firewall).

## Other servers (the Behemoth agent)

Sites on other servers are managed through the **Behemoth agent**. In the
Sites app → **Servers** (or the **Agents** app) → **Add a server**, Behemoth
gives a one-time install command (valid for 1 hour) to run on that server.
The agent is one small Go program for Linux (systemd) and macOS (launchd),
on amd64 and arm64. The Node.js agent (Ubuntu / Debian) is still supported
for this version.

The agent:

- calls out to Behemoth only, so it opens no port;
- signs every request with its own key;
- ships nginx, SSH, firewall and site logs to the SOC;
- does only what is on its allow-list: a site's `.env`, logs and process
  restart, and approved deploy scripts.
- updates itself from the Agents app, one server at a time, but only to a
  newer release signed with Behemoth's agent release key, and it rolls back
  by itself if the new version can't reach Behemoth within 60 s.

Adding to that allow-list, running a deploy and saving a `.env` all need a
code from that server's own authenticator entry. That entry is shown as a QR
code at install, and Behemoth never knows its secret.

`packages/agent-node` (`@behemoth/agent-node`) connects a Node app: a
security log in ECS format, the SOC block list, a honeypot and signed
maintenance webhooks. See its README.

## Firewalls and log sources (SOC)

The SOC blocks an address once, and every site's chosen firewall enforces
it. Set it per site in the Sites app → **Firewall**:

- **Its own server firewall:** UFW here, or nftables / UFW through the agent
  on another server.
- **Pull the block list:** `/feed/blocklist.txt` with a per-site token, for
  Palo Alto EDL, FortiGate threat feeds, pfSense / OPNsense URL tables and
  similar.
- **Cloudflare:** an IP list kept in step through the API, plus one WAF rule.

Firewalls and other servers can also send their logs to the SOC. Set
`SOC_SYSLOG_TLS_PORT` (RFC 5425 TLS, e.g. 6514) and / or `SOC_SYSLOG_UDP_PORT`
(e.g. 5514), then list the senders in Security → **Log sources**. Accepted:
RFC 5424 / 3164 syslog, CEF, pfSense / OPNsense filterlog, sshd and UFW lines.
In Docker, publish those ports in `compose.yaml` too.

## Development

```bash
./behemoth.sh
```

A menu for local work (macOS / Linux):

1. Run the full app: its own MongoDB on 127.0.0.1:27018 (separate from any
   other project), the API (nodemon) and the GUI (Vite,
   http://localhost:5174).
2. Run the API only.
3. Create an admin account.
4. Reset the dev database.
5. Run the Docker stack.
6. Check before committing (scrub, syntax, package tests, build, audit,
   shellcheck).
7. Stop everything.
8. Turn 2FA at sign-in on / off.
9. Turn the sign-in page on / off (`DEV_SKIP_LOGIN` — straight in as the first
   admin; local testing only, refused in production).

The first run makes `server/.env` with dev settings and fresh secrets. It
uses Homebrew's `mongod` if installed, or MongoDB in Docker. Direct
commands also work: `./behemoth.sh start | api | admin <name> | reset |
docker | check | stop | 2fa | login`.

Before every commit: `./behemoth.sh check`. Its scrub refuses private terms
listed in a local, git-ignored deny-list. CI runs the same checks on every
push. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Layout

| Path | What |
| --- | --- |
| `server/` | The API (Express 5, MongoDB driver) — `src/setup/` is the browser setup wizard's server |
| `client/` | The web GUI (React 19 + Vite) |
| `files-helper/`, `ops-helper/`, `docker-helper/` | The root helpers (installed root-owned under `/opt`) |
| `agent-go/` | The Behemoth agent for other servers: one Go binary, Linux + macOS (served at `/agent/install-go.sh`; built by `scripts/build-agent-go.sh`) |
| `agent/` | The Node.js agent (served at `/agent/install.sh`), supported for this version |
| `packages/agent-node/` | `@behemoth/agent-node` — connect a Node app |
| `packages/bhm-tools/` | `bhm new / keygen / pack` — build custom apps |
| `docs/` | The guides |
| `scripts/` | Release, checks, the Go agent build, the tutorial recorder |
| `deploy/` | nginx / systemd templates, the firewall wrapper |
| `install.sh`, `deploy.sh` | Install a server / deploy Behemoth itself |
| `behemoth.sh` | The local development menu |
| `Dockerfile`, `compose.yaml`, `docker/` | The container setup |
| `assets/` | Branding |

## Licence

Behemoth is free software under the [GNU Affero General Public License v3.0](LICENSE)
(`AGPL-3.0-only`). You can use, change and share it. If you change it and let
other people use it over a network, you must offer them your changed source
code too.
