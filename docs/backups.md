# Backups

The **Backups** app makes encrypted backups of Behemoth, your sites, any
folder and Docker volumes, restores them with one button, and proves every
month that they can be restored.

It uses [restic](https://restic.net/) (encryption, deduplication) and
[rclone](https://rclone.org/) (the destinations restic can't reach itself).
Both are installed — pinned and checked — the first time you add a
destination.

## 1. Add a destination

**Destinations → Add a destination**:

| Type | For |
| --- | --- |
| S3 | AWS S3, Backblaze B2, Wasabi, DigitalOcean Spaces, Cloudflare R2, MinIO… (endpoint + bucket) |
| SFTP | Any SSH server (password or private key) |
| FTP | FTP over TLS (explicit or implicit); plain FTP only if you ask |
| WebDAV | Nextcloud, ownCloud, any WebDAV |
| SMB | A Windows share or NAS |
| Cloud drive | Google Drive, OneDrive or Dropbox — paste the token from `rclone authorize "drive"` (or `"onedrive"` / `"dropbox"`) run on any computer with a browser |
| Local folder | Another disk or a mounted NAS on this server |

Behemoth creates an encrypted repository there and shows the **recovery
key once**. **Keep it somewhere safe, away from this server.** Without it
nobody — not even Behemoth on a new server — can read those backups.
Everything is encrypted before it leaves the server; the destination only
sees encrypted chunks.

To use an existing repository (for example on a new server after a disaster),
add the destination with its recovery key.

## 2. Add a job

**Jobs → New backup job**: what to back up, where, when and how long to keep it.

- **What:** Behemoth itself (its database, its settings and the key that
  opens every stored secret, its data folder), a site (its files, `.env`
  and / or database), any folder, or a Docker volume.
- **When:** off, hourly, daily or weekly at a time you choose.
- **Keep:** how many hourly, daily, weekly and monthly snapshots.

On a real server, backups and restores run as **root** through the ops
helper, so a job must be **approved with the server code**: a backup reads
anything and sends it off the server, so a person approves exactly what goes
where. Restores ask for the server code each time.

Sites on another server back up **on that server** through its Go agent;
the data goes straight to the destination and never passes through
Behemoth. Those jobs are approved with that agent's code.

## 3. Restore

Open a job's snapshots → pick one → **Restore**. Files go to a new folder
(nothing is overwritten) unless you choose to put them back where they were;
a database is restored into a new database next to the live one unless you
choose to replace it. Overwriting live data asks for a fresh 2FA code, plus
the server code (or that agent's code).

## The monthly test restore

After a good backup, if the job's last test is older than 30 days, Behemoth
runs a **test restore**: it checks the repository, restores to a temporary
folder and verifies every database dump. The app shows the **last proven
restore** date per job.

Notifications can tell you when a backup finishes, fails or is tested
(see [Notifications](notifications.md)).
