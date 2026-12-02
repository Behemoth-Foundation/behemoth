# Security

Behemoth runs with a lot of power over a server, so security reports are
welcome and taken seriously.

## Reporting a flaw

**Please don't open a public issue.** Use GitHub's private reporting
instead: the repository's **Security** tab → **Report a vulnerability**.
Include what you found, how to reproduce it, and which version
(the About app, or `version` in `/opt/behemoth/current/server/package.json`).

You'll get an answer within a week. Once a fix is released, the report can
be made public, with credit if you want it.

## Supported versions

Only the newest release gets security fixes. Update with the Deploy app
or `sudo /opt/behemoth-src/deploy.sh`.

## How Behemoth is built to be safe

The short version, so you know what is and isn't a flaw:

| Part | Runs as | Protection |
| --- | --- | --- |
| Behemoth (web app) | its own unprivileged user `behemoth` | Every person signs in with a password **and** 2FA. Risky actions ask for a fresh 2FA code. Admin, operator and viewer roles. Everything is written to the audit log. |
| File helper (`behemoth-files`) | root, Unix socket only | Does file operations and nothing else. Private keys and password hashes can never be read. System areas, account files, and every place the server runs files from as root (cron, systemd, start-up files, root's SSH keys, approved deploy scripts…) are read-only. setuid / setgid bits are never set. |
| Ops helper (`behemoth-ops`) | root, Unix socket only | Deploy, updates, reboot, cron "run now" and site deploy scripts. Each one needs a code from a **separate** authenticator entry ("Behemoth server actions") whose secret only root can read. The web app can't produce that code, even if it is taken over. Site deploy scripts must be on a root-owned allow-list. Variables that change which programs run (`BASH_ENV`, `LD_PRELOAD`, `PATH`, `GIT_*`…) are refused. |
| Docker helper (`behemoth-docker`) | root, Unix socket only | Passes on a checked subset of Docker's API; Behemoth's user is never in the `docker` group. Unknown container settings are refused. Privileged mode, host namespaces, capabilities, devices, GPUs and host-folder mounts need the server code; `/`, `/etc`, `/root`, `/boot`, `/proc`, `/sys`, `/dev` and the Docker socket can't be mounted at all. Container environment values are never returned. |
| AI agents (OpenClaw, Hermes Agent) | their own containers | Pinned images, own volumes, no host folders, no Docker socket, ports on 127.0.0.1 only. Creating one needs the server code. Reached only through Behemoth, by signed-in admins, without Behemoth's session cookie. |
| Agent (other servers) | root | Calls out to Behemoth only and opens no port. Every request is signed with Ed25519, time-checked and can't be replayed. It only does what is on its own allow-list, and adding to that list needs a code from that server's own authenticator entry. |
| Releases | — | Self-updates are checked against a minisign public key that was fixed at install, before anything is unpacked. |

### Known limits

- **The Files app is a root file editor by design.** An admin with 2FA can
  change most files on the server. The rules above keep it away from the
  places that would turn a hijacked Behemoth process into root on their
  own. Site code that root later runs (for example a site's `.env` sourced
  by a root deploy script) is still writable.
- **The file helper checks a path, then writes to it.** A process that can
  swap a folder on that path for a symlink in between could redirect a
  write. Only Behemoth's own user can ask the helper for anything, so this
  matters only if that user is already taken over.
- **Uptime checks run from the server itself**, so they can't see the whole
  server going down.

## Before every release

`./behemoth.sh check` must pass. It covers the private-term scrub, syntax,
package tests, client build, `npm audit` (no high or critical) and
shellcheck.
