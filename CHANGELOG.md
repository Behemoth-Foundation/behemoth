# Changelog

What changed in each release. Versions follow [semantic versioning](https://semver.org/);
releases are signed (see [SECURITY.md](SECURITY.md)).

## Unreleased — v0.2.0

> **New release signing key** (minisign `3087A852BD785C37`, replacing
> `F265BE6702083E28`). Servers installed from v0.1.0 keep trusting the old key
> and will not take updates signed with the new one until you run, once on
> each server:
>
> ```bash
> sudo ./deploy.sh --trust-release-key
> ```

### New apps

- **Notifications** — alerts by email, Slack, Teams, Discord, Telegram, ntfy,
  Pushover, SMS (Twilio) or a signed webhook; rules, quiet hours, digests.
  See [docs/notifications.md](docs/notifications.md).
- **Backups** — encrypted backups (restic + rclone) of Behemoth, sites, folders
  and Docker volumes to S3, SFTP, FTP(S), WebDAV, SMB, cloud drives or a disk;
  one-button restore and a monthly test restore. See [docs/backups.md](docs/backups.md).
- **Updates** — Ubuntu, Node.js, each site's npm packages, Docker images,
  custom apps and Behemoth itself, in one place.
- **Agents** — your other servers, through a new **Go agent** (Linux + macOS,
  amd64 + arm64) with signed self-updates and automatic roll-back.
- **Hosting** — serve a site from the Add site wizard: nginx (or Caddy in
  Docker), HTTPS, an app unit; here or on an agent's server.
  See [docs/hosting.md](docs/hosting.md).
- **Public status pages** — static pages with no internals, on their own
  domain or through a Cloudflare tunnel. See [docs/status-pages.md](docs/status-pages.md).
- **Vessels** — Docker containers, compose stacks, images, volumes and networks
  through a root Docker helper (never the `docker` group); on agent servers too.
  See [docs/docker.md](docs/docker.md).
- **Custom apps (`.bhm`)** — sandboxed browser apps with a permission-checked
  bridge, an SDK, a UI kit and `bhm` tools. See [docs/custom-apps.md](docs/custom-apps.md).
- **AI** — local engines (Ollama, llama.cpp, vLLM), AI Chat with local and
  cloud models, and the OpenClaw and Hermes Agent assistants behind
  Behemoth's sign-in. See [docs/ai.md](docs/ai.md).

### Also

- Window tabs are now Glassparency segmented controls (Glassparency 1.5.3):
  compact glass capsules with a sliding lens, instead of the large tab bars.
- Apps load on demand; a real test suite (server, packages, Go agent parity).
- Search finds and opens apps, sites, settings and custom-app pages.
- Docker installs get Services, Ubuntu updates, reboot and the host firewall
  through a Go agent on the host.
- The installer also installs `unattended-upgrades`, `bzip2` and `unzip`.
- Licensed under the GNU AGPL v3.0 (`AGPL-3.0-only`).

## v0.1.0 — 2026-11-12

The first release: the desktop, Sites, Overview, Processes, Services, Logs,
Files, the Environment Manager, Security (SOC), Uptime, Changes, Database,
Jobs, Deploy, Vault, Users and the App Store; the installer, signed
self-updates and the Node.js agent.
