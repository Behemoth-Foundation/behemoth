# YouTube descriptions: the Behemoth tutorial

One block per video, ready to paste. The title above each block is a suggestion.
YouTube shows plain text, so the blocks don't use any formatting.

---

## Full video

**Title:** Behemoth: The Complete Tutorial (Self-Hosted Server Console)

```text
Run your server and the websites on it without typing commands. This is the complete Behemoth tutorial: installing it, adding your website, and every app on the desktop, recorded on a real server. Nothing is mocked; every click is real.

Each part is also a short video of its own (see the playlist).

Chapters
0:00 Welcome
0:46 Installing Behemoth
4:39 The desktop
5:58 Sites
7:44 Environment Manager
9:08 Logs
10:10 Database
10:55 Deploy
12:23 Uptime & status pages
13:49 Your server
15:11 Files
15:56 Users
16:45 Notifications
18:04 Security
19:13 Vault
19:56 Updates
20:48 Changes
21:28 More servers
22:10 App Store
22:54 Vessels (containers)
24:10 AI

Behemoth is a self-hosted server console: one HTTPS page with a desktop of apps for your server and its sites. Everyone signs in with a password and a 2FA code, risky actions ask for a fresh code, and everything is recorded.

Supported: Ubuntu 22.04 / 24.04 and Debian 12 (amd64 or arm64).

#Behemoth #SelfHosted #ServerManagement #Linux #Ubuntu #WebHosting
```

---

## 1. Welcome

**Title:** Behemoth Tutorial 1: Welcome, What Behemoth Is in a Minute

```text
Behemoth looks after your server and the websites on it, without typing commands.

In one minute:
• Sites: your websites, with their settings, logs, deploys and databases
• Your server: how it's doing, what runs on it, its files and scheduled jobs
• Security: Behemoth watches for trouble, blocks attackers and keeps a password vault
• Backups and Updates, on a schedule
• More servers, containers and AI when you need them

Every risky action asks for a 2FA code, and everything is recorded.

Next: Installing Behemoth.

#Behemoth #SelfHosted #ServerManagement
```

---

## 2. Installing Behemoth

**Title:** Behemoth Tutorial 2: Installing Behemoth on Your Server

```text
Install Behemoth on an Ubuntu or Debian server, from SSH to your first sign-in.

In this video:
• Connect to your server with SSH and download Behemoth with git
• Run install.sh with --gui so it asks its questions in your browser
• The installer adds what's missing: Node.js, MongoDB, nginx and the firewall
• Open the setup page, check the certificate fingerprint and paste the one-time setup token
• Choose the database, create your admin account and set up two-factor sign-in
• Choose how you'll reach Behemoth (a domain gets a free certificate)
• Scan the "Behemoth server actions" code; it's shown only once
• Your first sign-in

Supported: Ubuntu 22.04 / 24.04 and Debian 12 (amd64 or arm64), with systemd.

Previous: Welcome · Next: The desktop

#Behemoth #SelfHosted #Ubuntu #Linux #ServerSetup
```

---

## 3. The desktop

**Title:** Behemoth Tutorial 3: The Desktop, Apps, Windows and Search

```text
Behemoth works like the computer you already know: every tool is an app.

In this video:
• Open apps in windows; make them full size or close them
• The taskbar brings open windows back
• Search finds any app, site or setting (⌘K, or Ctrl K on Windows)
• Settings: light or dark, Liquid Glass and the wallpaper
• My account: your name, password and 2FA

Previous: Installing Behemoth · Next: Sites

#Behemoth #SelfHosted #ServerManagement
```

---

## 4. Sites

**Title:** Behemoth Tutorial 4: Add Your Website with the Sites Wizard

```text
Add a website or app to Behemoth in five steps, checked live as you go.

In this video:
• Basics: a name, the domain and the folder it lives in
• Running: a health-check address and what runs it (here, a systemd service)
• Serve it: Behemoth can set up the web server for you, with free HTTPS from Let's Encrypt
• Files: the site's settings file (.env) and its log
• Database (optional)
• Check everything tests the folder, domain, service, health check, settings and log before saving

Previous: The desktop · Next: Environment Manager

#Behemoth #SelfHosted #WebHosting #nginx #NodeJS
```

---

## 5. Environment Manager

**Title:** Behemoth Tutorial 5: Change Site Settings Safely with the Environment Manager

```text
Edit your site's .env settings without breaking it.

In this video:
• Settings in sections, each with an explanation
• Changed settings are marked, with an Undo
• Every value is checked: a port must be a port, an address an address
• Risky settings warn you and ask you to confirm
• Secret values are never shown again once saved
• Review, then Apply; the file is backed up first
• History keeps every change and can put an old value back

Previous: Sites · Next: Logs

#Behemoth #SelfHosted #DevOps
```

---

## 6. Logs

**Title:** Behemoth Tutorial 6: Live, Searchable Logs

```text
Read your site's logs and the server's own logs in one place.

In this video:
• Pick a site to see its log files
• Live shows new lines as they arrive
• Search for anything, for example every visit to the checkout
• The server's logs: Behemoth's audit log, nginx and the system journal
• Errors and Warnings filters, and downloads

Previous: Environment Manager · Next: Database

#Behemoth #SelfHosted #Logs #Linux
```

---

## 7. Database

**Title:** Behemoth Tutorial 7: Look Inside Your Database (Read-Only)

```text
Look into Behemoth's own database and your sites' databases safely.

In this video:
• Every collection, with how many records it holds and its size
• Open a collection to read its records
• Read-only: nothing here can change or delete them
• Sensitive collections, like sign-in sessions, are locked
• Slow queries shows what makes a site slow

Previous: Logs · Next: Deploy

#Behemoth #SelfHosted #MongoDB
```

---

## 8. Deploy

**Title:** Behemoth Tutorial 8: Deploy Your Site with One Click

```text
Put a new version of your site live, then watch it happen line by line.

In this video:
• Set a deploy script, the user it runs as, and an address to check afterwards
• Approve a new script once with the server actions code
• Run a deploy and watch it live; Behemoth then checks the site still answers
• History: who deployed, when, and how it went
• The Behemoth tab updates Behemoth itself the same way

Previous: Database · Next: Uptime & status pages

#Behemoth #SelfHosted #Deployment #DevOps
```

---

## 9. Uptime & status pages

**Title:** Behemoth Tutorial 9: Uptime Monitors and a Public Status Page

```text
Know when a site goes down, and give your visitors a status page.

In this video:
• Add a monitor for anything you want watched
• "Must contain" checks that the page really works, not just that something answers
• Response times, plus certificate and domain expiry for real domains
• Alerts when a monitor goes down
• A public status page: pick the monitors and give each a public name
• Serve it on your own domain, or through a Cloudflare tunnel with no port open

Previous: Deploy · Next: Your server

#Behemoth #SelfHosted #Uptime #StatusPage #Monitoring
```

---

## 10. Your server

**Title:** Behemoth Tutorial 10: Your Server, Overview, Processes, Services and Jobs

```text
See how your server is doing and what runs on it.

In this video:
• Overview: live CPU, memory, disk and network, with history
• Processes: every program running, heaviest first; stopping one asks for a 2FA code
• Services: start, stop, restart or reload with a click (reload keeps connections open)
• Jobs: cron jobs and timers, when each runs, or run one now

Previous: Uptime & status pages · Next: Files

#Behemoth #SelfHosted #Linux #systemd #ServerManagement
```

---

## 11. Files

**Title:** Behemoth Tutorial 11: Browse and Edit Files Safely

```text
Your server's files, in a file browser with safety rules.

In this video:
• Folders on the left, files on the right; Places for the usual folders
• Web files: where your websites live
• Open a file to read or edit it
• Upload, download, rename and new folder
• System files have safety rules: some are read-only, risky changes ask for a code
• Deleted files go to a trash for 7 days

Previous: Your server · Next: Users

#Behemoth #SelfHosted #Linux
```

---

## 12. Users

**Title:** Behemoth Tutorial 12: Add a Colleague with a Role

```text
Give someone their own account, with only the access they need.

In this video:
• Roles: Admin (everything), Operator (everything but managing users) and Viewer (looks, changes nothing)
• Behemoth gives you a one-time password to pass on
• At first sign-in they pick their own password and set up 2FA
• Reset a password or 2FA, see sign-ins, or disable an account

Previous: Files · Next: Notifications

#Behemoth #SelfHosted #2FA #Security
```

---

## 13. Notifications

**Title:** Behemoth Tutorial 13: Alerts to Email, Slack, Phone and More

```text
Choose what Behemoth tells you about, and where.

In this video:
• Channels: email, Slack, Teams, Discord, Telegram, phone push (ntfy, Pushover), SMS, or a signed webhook
• A webhook's signing secret lets your own tools check messages really come from Behemoth
• Rules: which events go to which channel, such as a site going down, a security alert or a failed backup
• Right away, or bundled into a daily or weekly digest
• Quiet hours hold non-urgent messages overnight

Previous: Users · Next: Security

#Behemoth #SelfHosted #Monitoring #Alerts
```

---

## 14. Security

**Title:** Behemoth Tutorial 14: Security, Alerts, Incidents and the Firewall

```text
Behemoth watches your server for trouble and blocks attackers.

In this video:
• The Dashboard: open alerts, incidents and blocked addresses
• Alerts: a sign-in from a new place, an important file changed, software with known problems
• See why an alert fired, then acknowledge or close it
• Related alerts are grouped into Incidents
• Posture: the firewall, updates, sign-ins and blocked addresses
• Attackers that keep trying are blocked automatically

Previous: Notifications · Next: Vault

#Behemoth #SelfHosted #CyberSecurity #Firewall #Linux
```

---

## 15. Vault

**Title:** Behemoth Tutorial 15: The Encrypted Password Vault

```text
Keep passwords in an end-to-end encrypted vault on your own server.

In this video:
• Set a master password the first time
• Only someone who knows it can open the vault; not even the server can read it
• Setting it up asks for the server actions code
• Don't lose the master password: nobody can recover it

Previous: Security · Next: Updates

#Behemoth #SelfHosted #PasswordManager #Encryption
```

---

## 16. Updates

**Title:** Behemoth Tutorial 16: Install Security Updates from One Place

```text
Keep the server, your sites and Behemoth up to date.

In this video:
• Behemoth checks the server (Ubuntu), each site's packages, and Behemoth itself
• Pick what to install; security updates are the important ones
• Server changes ask for the "Behemoth server actions" code
• A reboot can wait for a quiet time; Behemoth schedules it

Previous: Vault · Next: Changes

#Behemoth #SelfHosted #Ubuntu #Linux #Security
```

---

## 17. Changes

**Title:** Behemoth Tutorial 17: Changes, Who Changed What

```text
Every change made in Behemoth, searchable.

In this video:
• Settings, deploys, users, monitors, and what was refused
• Filter by site or kind, or search: "who restarted that?" takes seconds
• Maintenance windows, with a notice to your visitors

Previous: Updates · Next: More servers

#Behemoth #SelfHosted #AuditLog
```

---

## 18. More servers

**Title:** Behemoth Tutorial 18: Add More Servers with the Agent

```text
Manage more than one server from one Behemoth.

In this video:
• Open Agents and add a server
• Copy the one-line install command and paste it on the other server over SSH
• The agent connects back to Behemoth
• That server's sites, logs, backups and containers then work just like this one's

Previous: Changes · Next: App Store

#Behemoth #SelfHosted #ServerManagement
```

---

## 19. App Store

**Title:** Behemoth Tutorial 19: The App Store, Switch Apps On and Off

```text
Choose which apps this server uses.

In this video:
• Switch any app off: it disappears for everyone and its part of Behemoth closes
• Some apps, like AI, start switched off
• Switching an app off never deletes anything
• Install from file adds a custom app (a .bhm file)
• Custom apps run in a sandbox, with only the permissions you approve

Previous: More servers · Next: Vessels (containers)

#Behemoth #SelfHosted
```

---

## 20. Vessels (containers)

**Title:** Behemoth Tutorial 20: Vessels, Docker Containers without the Command Line

```text
Run and manage Docker containers from Behemoth.

In this video:
• Switch Vessels on in the App Store (it needs Docker on the server)
• Every container with its state and ports; CPU, memory, settings and live logs
• Start, stop, restart or remove; running a command inside asks for the server code
• New container: an image, a name, its ports and settings; risky options are marked
• Stacks runs compose files from your sites' folders; Images, Volumes and Networks
• Behemoth never joins the docker group: a small helper passes on only the safe parts

Previous: App Store · Next: AI

#Behemoth #SelfHosted #Docker #Containers
```

---

## 21. AI

**Title:** Behemoth Tutorial 21: Run AI Models and AI Agents on Your Own Server

```text
Run AI on your own server, so nothing leaves it.

In this video:
• Switch AI on in the App Store
• Engines: Ollama, llama.cpp or vLLM (for NVIDIA GPUs); here, llama.cpp with a small model from Hugging Face
• Context size: AI agents need a lot (64K)
• Chat with your model; conversations are saved, for you only
• Add a key in Cloud to talk to Claude or OpenAI too (marked, because those leave your server)
• AI agents, OpenClaw and Hermes Agent, run tools, browse and work for you, each locked in its own container
• Set up Hermes with your local engine and open its dashboard; Behemoth signs you in, admins only

Previous: Vessels (containers)

#Behemoth #SelfHosted #AI #LocalAI #Ollama #LLM
```
