# Firewalls and log sources

The SOC blocks an address **once** (by hand, a rule or a playbook), and
every site's chosen firewall enforces it. When the block ends, it is lifted
everywhere.

Blocks never touch Cloudflare's own addresses, private ranges, the SSH
allow-list or trusted IPs.

## Choosing a firewall per site

Sites app → a site → **Firewall**:

| Mode | How it works | For |
| --- | --- | --- |
| **Its own server firewall** | UFW on this server; on another server, nftables (a `behemoth_block` set with timeouts) or UFW through the agent | A plain VPS |
| **Pull the block list** | Your firewall fetches Behemoth's list every few minutes | Palo Alto, FortiGate, pfSense, OPNsense, Check Point… |
| **Cloudflare** | Behemoth keeps an IP list in your Cloudflare account in step; one WAF rule blocks it | Sites behind Cloudflare (the server only sees Cloudflare's addresses) |
| **None** | Nothing at the firewall. A Node app using `@behemoth/agent-node` still refuses blocked addresses itself. | — |

### Block-list feed

Make a token with the site's **App package** button. It's shown once, and
only a hash is stored. Then give your firewall one of these:

| Firewall | Address |
| --- | --- |
| Palo Alto EDL, FortiGate threat feed | `https://<behemoth>/feed/blocklist.txt` with basic auth: any user name, the token as the password |
| pfSense / OPNsense URL table (no headers) | `https://<behemoth>/feed/<token>/blocklist.txt` |
| Anything else | `Authorization: Bearer <token>` |

The feed is plain text, one IP or range per line: everything the SOC is
blocking right now.

### Cloudflare

1. Create an API token with **Account Filter Lists: Edit** only.
2. Firewall dialog → **Cloudflare**: your account ID and the token. Leave
   the list ID empty and Behemoth finds or makes `behemoth_blocklist`. The
   token is checked against Cloudflare straight away and stored encrypted.
3. In Cloudflare, add **one** custom WAF rule for your zone(s): expression
   `(ip.src in $behemoth_blocklist)`, action **Block**.

## Sending logs to the SOC (syslog / CEF)

Firewalls and other servers can send their logs to the SOC.

1. In Behemoth's `.env` (Environment Manager → Behemoth):
   - `SOC_SYSLOG_TLS_PORT=6514`: RFC 5425 syslog over TLS (recommended),
     with `SOC_SYSLOG_TLS_CERT` / `SOC_SYSLOG_TLS_KEY`.
   - or `SOC_SYSLOG_UDP_PORT=5514`: plain UDP, for trusted networks only.
2. Open the port in the server firewall for the senders only. In Docker,
   publish it in `compose.yaml` too.
3. Security → **Log sources** → add each sender's address (IP or CIDR) and,
   optionally, the site it belongs to. Anything from an address that isn't
   listed is dropped.

Accepted formats: RFC 5424 and RFC 3164 syslog, CEF (ArcSight Common Event
Format, used by Palo Alto, FortiGate, Check Point and others), pfSense /
OPNsense `filterlog`, sshd and UFW lines.
