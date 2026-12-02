# Everything Behemoth does — and how to set it up

Behemoth is a control panel for your server that looks and works like a
desktop: every tool is an **app** with an icon, and opens in a window. This
page lists every feature in plain words, with how to set each one up. The
[tutorial videos](https://www.youtube.com/@RicoSuaveDev) follow the same order.

**Before you start:** you need a Linux server (Ubuntu) you can reach over
SSH, and a domain name pointed at it (or just its IP address).

---

## 1. Installing and signing in

| Feature | What it does | How to set it up |
| --- | --- | --- |
| **Installer** | Installs everything Behemoth needs (Node.js, the web server, the database, HTTPS, the firewall) and checks every download. | On the server: `git clone` Behemoth, then `sudo ./install.sh --gui`. Open the address it prints in your browser and answer the questions. |
| **Setup page** | The installer's questions, in the browser: your domain, HTTPS, the database, the first admin. | Opened by the installer (`https://<server>:8443`). Uses a one-time token it prints. |
| **Server actions code** | A second authenticator entry that confirms risky actions (root actions, containers, deploys). | The installer shows a QR code once — scan it with your authenticator app (Google Authenticator, 1Password, Authy…). |
| **Sign-in with 2FA** | A password plus a 6-digit code from your phone. | At your first sign-in, scan the QR code Behemoth shows. |
| **Step-up codes** | Risky changes ask for a fresh 2FA code. | Nothing to set up. |
| **Idle sign-out** | Signs you out after 30 minutes without activity. | `BEHEMOTH_IDLE_MINUTES` in the Environment Manager. |

## 2. The desktop

| Feature | What it does | How to set it up |
| --- | --- | --- |
| **Windows** | Every app opens in a window: move, resize, minimise, full screen. | — |
| **Search** | Finds apps, sites, settings and pages (the magnifier in the taskbar, or ⌘K / Ctrl K). | — |
| **Settings** | Light or dark, Liquid Glass, wallpaper, your name, password and 2FA. | Settings app. |
| **Notifications** | Alerts by email, Slack, Teams, Discord, Telegram, ntfy, Pushover, SMS (Twilio) or a signed webhook. Rules decide what goes where; quiet hours, repeats and daily digests. | Settings → Notifications → **Add channel**, then **Add rule**. |
| **App Store** | Switch apps on or off (a switched-off app's API closes too), and install custom apps. | App Store app. |

## 3. Your sites

| Feature | What it does | How to set it up |
| --- | --- | --- |
| **Sites** | The websites and apps Behemoth looks after. Every other app works per site. | Sites → **Add site**: its folder, domain and how it runs (PM2, systemd, Docker or static). |
| **Hosting** | Serves a site for you: the web server config and an HTTPS certificate, from the wizard. | In the Add site wizard, choose **Serve it with Behemoth**. |
| **Environment Manager** | Edits a site's `.env` settings safely: checks, risky-change warnings, undo, and a restart when needed. | Open the site → Environment, or the Environment Manager app. |
| **Logs** | A site's logs (and the server's), live, searchable. | Add the log files to the site. |
| **Database** | Look into a site's MongoDB data and indexes (read-only). | Add the site's database address to the site. |
| **Deploy** | Deploys a site from git with one button, with history and rollback; updates Behemoth itself. | Deploy app → the site → **Add deploy** (its script). |
| **Changes** | Who changed what, and maintenance windows that warn your sites' visitors. | Changes → Maintenance → **Schedule**. |

## 4. Watching your server

| Feature | What it does | How to set it up |
| --- | --- | --- |
| **Overview** | Live CPU, memory, disk and network, with history. | — |
| **Processes** | Every running program; end one (2FA). | — |
| **Services** | systemd and PM2 services: start, stop, restart. | — |
| **Jobs** | Cron jobs and timers: see them, run one now. | — |
| **Files** | The whole disk: browse, edit, upload, download — with safety rules for system files. | — |
| **Uptime** | Checks your sites from the server: up or down, response times, certificate and domain expiry. | Uptime → **Add monitor**. |
| **Status pages** | A public page that shows your sites' status. | Uptime → Status pages → **New page**. Optional: a Cloudflare tunnel, no open port. |

## 5. Security

| Feature | What it does | How to set it up |
| --- | --- | --- |
| **Security (SOC)** | Detection rules, alerts, incidents, blocks, a honeypot, log sources, a vulnerability scan, playbooks, automations and a posture check. | Security app. Firewalls per site: see `docs/firewalls.md`. |
| **Firewall** | The server's firewall (ufw) and blocked addresses. | Security → Posture → Firewall. |
| **Vault** | An end-to-end encrypted password vault (only you can open it). | Vault → set a master password. |
| **Users** | People and their roles (admin, operator, viewer), with 2FA for everyone. | Users → **Add user**. |

## 6. Keeping things safe and up to date

| Feature | What it does | How to set it up |
| --- | --- | --- |
| **Backups** | Encrypted backups of Behemoth, your sites and any folder, to S3, SFTP, FTP(S), WebDAV, SMB, cloud drives or a disk. One-button restore and a monthly test restore. | Backups → Destinations → **Add**, then Jobs → **Add job**. Keep the recovery key somewhere safe. |
| **Updates** | Everything that needs updating, in one place: Ubuntu, Node.js, each site's packages, Docker images, custom apps, Behemoth. | Updates app → **Install**. |

## 7. More servers, containers and AI

| Feature | What it does | How to set it up |
| --- | --- | --- |
| **Agents** | Your other servers, through the Behemoth agent: health, approved actions, signed updates. | Agents → **Add a server** — copy the one-line install command onto that server. |
| **Vessels** | Docker containers, stacks, images, volumes and networks — safely, without the docker group. | Vessels app (Docker must be installed). |
| **AI — Engines** | Runs AI models on your own server: Ollama, llama.cpp, vLLM. | AI → Engines → **Add engine**. |
| **AI — Chat** | Chat with your models, or with Claude / OpenAI using your key; saved per person. | AI → Chat → **New conversation**. Cloud keys: AI → Cloud. |
| **AI agents** | OpenClaw and Hermes Agent — AI assistants that run tools, locked in containers, opened through Behemoth. | AI → AI agents → **Set up** (needs the server code). |
| **Custom apps** | Your own apps, packed as `.bhm` files, run safely inside Behemoth. | App Store → **Install from file**. See `docs/custom-apps.md`. |
