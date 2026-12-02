#!/usr/bin/env bash
# =============================================================================
# scripts/tutorial/demo-server/prepare.sh — The demo sites' files (run as root
# IN the demo server; start.sh copies it in). What a site owner would already
# have on a real server before adding it to Behemoth:
#   /var/www/shop   "Bean & Leaf Coffee" — a tiny Node.js app (systemd unit
#                   shop.service, port 3000), its .env + a documented
#                   .env.example (Behemoth env syntax), a log, a git repo and
#                   a deploy script that runs as the shop's own user
#   /var/www/blog   a static page
# + the demo domains in /etc/hosts (they'd be DNS records on a real server).
# Idempotent.
# =============================================================================
set -euo pipefail
# A stock Ubuntu server image has unattended-upgrades (Behemoth's Updates app
# uses it); Docker's minimal Ubuntu doesn't.
command -v unattended-upgrade >/dev/null 2>&1 || { apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq unattended-upgrades >/dev/null; }
id -u shop >/dev/null 2>&1 || useradd --system --home /var/www/shop --shell /usr/sbin/nologin shop
mkdir -p /var/www/shop /var/log/shop /var/www/blog
cat > /var/www/shop/server.js <<'JS'
// A tiny shop (the tutorial's demo site): a home page, a health check, a log line per visit.
const http = require('node:http');
const fs = require('node:fs');
const name = process.env.SHOP_NAME || 'Demo Shop';
const log = (m) => fs.appendFileSync('/var/log/shop/app.log', `${new Date().toISOString()} ${m}\n`);
http.createServer((req, res) => {
  log(`${req.method} ${req.url} ${req.headers['user-agent'] || ''}`.slice(0, 200));
  if (req.url === '/health') return res.end('ok');
  res.setHeader('content-type', 'text/html');
  res.end(`<!doctype html><title>${name}</title><body style="font:20px system-ui;margin:4rem"><h1>${name}</h1><p>Fresh coffee beans, roasted this week.</p></body>`);
}).listen(Number(process.env.PORT || 3000), '127.0.0.1', () => log(`listening on ${process.env.PORT || 3000}`));
JS
echo '{ "name": "shop", "version": "1.4.0", "private": true, "scripts": { "start": "node server.js" } }' > /var/www/shop/package.json
cat > /var/www/shop/.env <<'E'
# The shop's settings
NODE_ENV=production
PORT=3000
SHOP_NAME=Bean & Leaf Coffee
# Payments (demo values)
STRIPE_PUBLIC_KEY=pk_test_demo
E
cat > /var/www/shop/.env.example <<'E'
# @behemoth-env 1

# --- The shop ---
# How the shop calls itself on its pages.
# @type=string @required
SHOP_NAME=My shop

# --- Server ---
# production = fast and quiet; development = extra error details.
# @type=enum(production,development) @required
NODE_ENV=production
# The port the shop listens on (on 127.0.0.1 — nginx sends visitors to it).
# @type=port @required @danger="nginx sends the shop's visitors to this port — change both together."
PORT=3000

# --- Payments ---
# Stripe's publishable key (it starts with pk_).
# @type=string
STRIPE_PUBLIC_KEY=
# Stripe's secret key — never shown again once saved.
# @type=string @sensitive
STRIPE_SECRET_KEY=
E
cat > /var/www/shop/deploy.sh <<'D'
#!/usr/bin/env bash
# Deploy the shop (runs as the shop's own user): get the latest code, check it.
set -euo pipefail
cd /var/www/shop
echo "Getting the latest code…"
git pull --ff-only 2>/dev/null || echo "  (a local demo repository — nothing to pull)"
echo "Checking the app starts…"
node --check server.js && echo "  server.js OK"
echo "Deployed $(git rev-parse --short HEAD) — $(git log -1 --pretty=%s)"
D
chmod 755 /var/www/shop/deploy.sh
chown -R shop:shop /var/www/shop /var/log/shop
if [ ! -d /var/www/shop/.git ]; then
  runuser -u shop -- git -C /var/www/shop init -q -b main
fi
runuser -u shop -- git -C /var/www/shop -c user.name=Alex -c user.email=alex@example.com add -A
runuser -u shop -- git -C /var/www/shop -c user.name=Alex -c user.email=alex@example.com commit -qm "Shop 1.4.0" 2>/dev/null || true
cat > /etc/systemd/system/shop.service <<'U'
[Unit]
Description=Bean & Leaf shop (demo)
After=network.target
[Service]
User=shop
WorkingDirectory=/var/www/shop
EnvironmentFile=/var/www/shop/.env
ExecStart=/usr/bin/node /var/www/shop/server.js
Restart=on-failure
[Install]
WantedBy=multi-user.target
U
systemctl daemon-reload && systemctl enable --now shop >/dev/null 2>&1 && systemctl restart shop
cat > /var/www/blog/index.html <<'H'
<!doctype html><meta charset="utf-8"><title>Bean & Leaf — Journal</title><body style="font:20px Georgia,serif;max-width:40rem;margin:4rem auto"><h1>The Bean &amp; Leaf journal</h1><p>Notes from the roastery.</p></body>
H
# A "second disk" for the Backups chapter, made writable for Behemoth's user —
# what Behemoth's own message tells an admin to run (install -d -o behemoth …).
install -d -m 0755 /mnt/backup-disk && install -d -o behemoth -g behemoth -m 0700 /mnt/backup-disk/behemoth
grep -q bean-and-leaf /etc/hosts || echo "127.0.0.1 shop.bean-and-leaf.test blog.bean-and-leaf.test" >> /etc/hosts
echo "demo data ready"
