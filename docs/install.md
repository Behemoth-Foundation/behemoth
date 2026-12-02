# Installing Behemoth

Behemoth runs on **Ubuntu 22.04 / 24.04 or Debian 12** (amd64 or arm64)
with systemd, or in Docker anywhere.

## 1. Before you start

- A server you can SSH into with `sudo`.
- An authenticator app on your phone (Google Authenticator, 1Password,
  Authy, …). You'll scan **two** QR codes:
  1. **Your own 2FA**, used for signing in and for risky actions in the browser.
  2. **"Behemoth server actions"**, used for deploys, updates, reboots and
     site deploy scripts. Only root can read its secret, so even a
     taken-over Behemoth process can't do those things without it.
- Optional: a domain pointing at the server (an `A` / `AAAA` record) for a
  real HTTPS certificate. Without one, Behemoth uses a self-signed
  certificate on the IP address.
- Optional: a MongoDB elsewhere (Atlas or your own). It **must** use TLS
  unless the link is private. Without one, Behemoth installs MongoDB on the
  server, bound to 127.0.0.1 with a password.

## 2. Install

```bash
git clone https://github.com/Behemoth-Foundation/behemoth.git /opt/behemoth-src
cd /opt/behemoth-src
sudo ./install.sh
```

Pick how to answer the setup questions:

| Mode | Command | When |
| --- | --- | --- |
| Terminal wizard | `sudo ./install.sh` | The usual way |
| Browser wizard | `sudo ./install.sh --gui` | You'd rather click. It prints an address and a one-time **setup token** (valid 60 minutes). On an IP-only install the page uses a self-signed certificate, so compare the fingerprint it prints. |
| No questions | `sudo BEHEMOTH_DB_URI='mongodb+srv://…' ./install.sh --unattended --db remote --domain behemoth.example.com --email you@example.com --admin alice` | Scripts and automation (`--help` lists every option) |

The installer:

1. Checks the system and lists what it will install (Node.js, nginx,
   certbot, ufw, git, qrencode, and MongoDB for a local database). Package
   signing keys are checked against pinned fingerprints.
2. Creates the `behemoth` user and `/var/lib/behemoth/behemoth.env` (mode
   600) with fresh secrets.
3. Sets up the database.
4. Gets HTTPS (Let's Encrypt or self-signed).
5. Runs `deploy.sh`, which shows the **"Behemoth server actions"** QR code
   once in the terminal. Scan it now.
6. Creates the first admin and shows their 2FA QR code.

Then open `https://<your domain or IP>/` and sign in.

The firewall (ufw) allows SSH, 80, 443, **8444** and **8445**: the AI app's
agents' own addresses (OpenClaw on 8444, Hermes Agent on 8445). Behemoth
checks the sign-in there too (admins only), and nothing answers until an
admin sets that agent up. To use other ports, set
`BEHEMOTH_OPENCLAW_PUBLIC_PORT` / `BEHEMOTH_HERMES_PUBLIC_PORT` and run
`deploy.sh` again.

## 3. After installing

- **Add your sites**: Sites app → **Add site**.
- **Switch off apps you don't need**: open the **App Store**. A switched-off
  app is hidden for everyone, its API closes and its background work stops.
  Nothing is deleted.
- **Add people**: Users app. Everyone sets up their own 2FA at first
  sign-in.
- **Back up** `/var/lib/behemoth/behemoth.env`. Its `BEHEMOTH_2FA_KEY`
  decrypts every stored 2FA secret and site password. Lose it and every
  account's 2FA has to be reset.

## Updating and rolling back

```bash
sudo /opt/behemoth-src/deploy.sh                 # pull + deploy
sudo /opt/behemoth/current/deploy.sh --rollback  # back to the previous release
```

Or use the **Deploy** app. Its signed self-update only installs releases
signed with your release key (see `scripts/release.sh`).

Each deploy builds a new, root-owned release in `/opt/behemoth/releases/`.
It switches `current` over only when the build works, and switches back by
itself if the new release isn't healthy within 30 seconds. The last 5
releases are kept.

Lost the "server actions" authenticator entry? `sudo ./deploy.sh
--ops-totp-reset` over SSH makes a new one.

## Docker

```bash
cp docker/.env.example .env        # set MONGO_PASSWORD (+ BEHEMOTH_DOMAIN)
docker compose up -d --build
docker compose exec behemoth node server/scripts/create-admin.js admin
```

This starts MongoDB, Behemoth and Caddy (HTTPS). Only Caddy is reachable
from outside. Apps that would act on the host rather than the container
(Services, Deploy, the server firewall) are hidden. Manage other servers
through the [Behemoth agent](sites-and-agent.md).
