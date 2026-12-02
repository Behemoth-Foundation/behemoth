# Public status pages

**Uptime → Status pages** makes public pages that show how your services
are doing.

## What a page shows

- **Components:** the uptime monitors you pick, each under a **public name**
  you choose ("Website", "Checkout"). Each shows up, down, maintenance or
  no data, plus **90 daily bars** of uptime.
- **Maintenance:** the windows (from the Changes app) of the sites you pick,
  with their public notice.
- **Incident notes:** short notes you post, such as "Investigating slow
  checkout". You move them along: Investigating → Identified → Monitoring →
  Resolved. Resolved notes stay on the page for 7 days.
- **A title, intro, accent colour and logo.** The logo must be PNG, JPEG or
  WebP, up to 200 KB. SVG isn't accepted because it can carry script.

What visitors never see: monitor URLs, host names, IP addresses, status
codes or error text. A test checks that none of it reaches the published
files.

## How it's served

Every minute, Behemoth writes each page as **static files**
(`index.html`, `status.json` and the logo) into its own folder:

| Where Behemoth runs | Folder |
| --- | --- |
| A server (`deploy.sh`) | `/var/www/behemoth-status/<page>/` |
| Docker | `/srv/www/status/<page>/` (the `www` volume) |
| Development | `server/data/status/<page>/` |

**Behemoth itself is never behind a status page.** The page has one inline
script, pinned by its hash in the page's Content-Security-Policy. That
script only loads `status.json` from the same folder and inserts all text
as plain text, never as HTML.

The **Preview** button shows the very page that's published, with its
current data.

## On your own domain

Give the page a **custom domain**, then press **Publish**. This works like
a site's hosting (see [Serving a site](sites-and-agent.md#serving-a-site-hosting)):

- You see the exact nginx file first.
- Then the server code: nginx is tested, and anything it refuses is rolled
  back.
- HTTPS can be Let's Encrypt, a Cloudflare origin certificate, or none.
- In Docker, Caddy serves it instead.

To delete a published page, unpublish it first.

## Through a Cloudflare tunnel (no open port)

The tunnel puts **every** status page on the internet, even behind NAT.
Pages are at `<address>/<page>/`.

- **Quick tunnel:** a random `trycloudflare.com` address, good for trying
  it out. The address changes when the tunnel restarts.
- **Your own tunnel:**
  1. In Cloudflare (Zero Trust → Networks → Tunnels), create a tunnel.
  2. Point its public hostname at `http://localhost:8099`.
  3. Paste its token into Behemoth. The token is kept sealed in Behemoth
     and is readable only by root on the server.

The tunnel reaches **only** a fixed local listener (`127.0.0.1:8099`) that
serves the status files and nothing else. It never reaches Behemoth.
`cloudflared` is a pinned release, checked against its SHA-256, and runs as
a throw-away user.

**In Docker,** `cloudflared` is a compose service. Behemoth can't start
containers, so run it yourself:

```bash
# Your own tunnel: put TUNNEL_TOKEN=<token> in .env, and in Cloudflare point the hostname at http://caddy:8099
docker compose --profile tunnel up -d
# Or a quick tunnel (find its address in the logs)
docker compose --profile quick-tunnel up -d
docker compose logs quick-tunnel | grep trycloudflare
```
