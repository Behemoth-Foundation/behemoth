# The tutorial videos

Short captioned videos of every part of Behemoth, for people who aren't
technical, recorded from a **real** Behemoth by driving Chrome like a person
would. Re-make them whenever the UI changes.

Output (git-ignored): `tutorial-out/videos/` — one video per chapter, the full
video with chapter markers, `.srt` captions and `CONTENTS.md`.

## What's here

| File | What |
| --- | --- |
| `recorder.js` | Records Chrome (headless, 1440×810 drawn at 4/3 → 1920×1080): a visible pointer, click ripples, captions, title cards, fast-forward over waits; real mouse and keyboard input. |
| `run.js` | `node run.js <scene files…>` → `tutorial-out/<scene>.mp4` + `.srt`. Scenes in one run share one browser. |
| `scenes/*.js` | One scene each: `{ id, before(t), run(t) }`. |
| `demo.js` | The demo environment: sign-in, the 2FA / server-code answers, install.sh's real output for the terminal replay. |
| `terminal.html` | The terminal window the install replays in. |
| `demo-server/` | The demo server: `Dockerfile` (Ubuntu 24.04 + systemd), `start.sh`, `prepare.sh` (the demo sites). |
| `assemble.js` | Scenes → chapter videos + the full video + captions + contents. |

## Making them

Needs Docker, Google Chrome and ffmpeg (`brew install ffmpeg`).

1. **The demo server** (once): build it, start a bare one, install Behemoth with
   its own installer, snapshot it:

   ```bash
   docker build -t behemoth-demo-server:noble scripts/tutorial/demo-server
   scripts/tutorial/demo-server/start.sh noble
   docker exec bhm-demo-server bash -c 'git clone -q /mnt/behemoth /root/Behemoth && cd /root/Behemoth && TERM=xterm-256color COLUMNS=100 script -qfc "./install.sh --gui --yes --ip 127.0.0.1" /root/install.typescript'
   ```

   While it waits for the browser, record `scenes/01b-setup-page.js` (it
   answers the setup page). Then stop `behemoth` and `mongod` in the container
   and `docker commit bhm-demo-server behemoth-demo-server:base`.

2. **Every other demo-server chapter** from a fresh copy of that snapshot:

   ```bash
   scripts/tutorial/demo-server/start.sh base
   TUT_INSECURE=1 node scripts/tutorial/run.js scripts/tutorial/scenes/{01a,01c,00,02,03,04,05,05b,06,07,08,09,10,11,12,13,15,16,17,18}-*.js
   ```

   (in this order: each chapter builds on the one before).

3. **Vessels and AI** need a Behemoth that can run containers (the AI test
   stack, `TUT_STACK_DIR` = its folder):
   `TUT_STACK_DIR=… node scripts/tutorial/run.js scripts/tutorial/scenes/{19,20}-*.js`

4. `node scripts/tutorial/assemble.js`

The demo server listens on 127.0.0.1 only (80, 443, 8443–8445). It runs
`--privileged` (systemd, ufw): a developer machine only. Its admin password and
2FA keys are throwaway values in `tutorial-out/.demo-credentials.json`.
