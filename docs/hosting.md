# Hosting a site

Behemoth can serve a site for you: in the **Add site** wizard's hosting step,
pick how the site is served instead of *Don't set up*, then **Set it up**.

## What you choose

| Field | Options |
| --- | --- |
| Type | **Static files** (HTML, a built single-page app), **An app on a port** (Node, Python, Go… — a reverse proxy) or **PHP** (nginx + PHP-FPM) |
| Domain | The site's domain, optionally also `www.` |
| HTTPS | **Let's Encrypt** (free, renewed automatically), a **Cloudflare origin certificate** (paste it) or **HTTP only** (something in front does HTTPS) |
| App | For an app on a port: the command to run and the user to run it as — Behemoth makes a systemd unit for it |
| Largest upload | The largest request body, in MB (50 by default) |

The preview shows exactly the file that will be written before anyone types
a code — nothing is hidden behind the button.

## Where it's applied

| Behemoth runs… | What happens |
| --- | --- |
| On the server (`install.sh`) | The root ops helper writes the nginx config (and the app's unit), checks it with `nginx -t`, gets the certificate and reloads — after checking your **server code**. A bad config is rolled back. |
| For a site on another server | That server's Go agent renders the same templates and applies them, with **that agent's code**. |
| In Docker | A Caddy site block in the shared `caddy-sites` volume, loaded through Caddy's admin socket. Caddy keeps the old config if the new one is wrong. |

After a good apply, the site's nginx access log is added to its logs (the
Logs app and the SOC), and an app's unit becomes its process.

Public [status pages](status-pages.md) are hosted the same way.
