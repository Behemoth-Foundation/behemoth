/**
 * =============================================================================
 * scripts/tutorial/recorder.js — Records Behemoth tutorial videos from Chrome
 * =============================================================================
 * For the "how to use Behemoth" videos (people who aren't technical): a
 * scene drives REAL Chrome through Behemoth like a person would, and this
 * records it:
 *   - Chrome headless (a throwaway profile), 1920×1080, over the DevTools
 *     protocol; frames from Page.startScreencast with their timestamps, so
 *     the video plays at the real speed (nothing is sped up or faked);
 *   - drawn INTO the page (an overlay that survives navigation): a mouse
 *     pointer that glides to what's clicked, a ripple on each click, the
 *     CAPTIONS (the video has no voice — they say what's happening and why)
 *     and chapter TITLE cards;
 *   - clicks and typing are real input events (Input.dispatchMouseEvent /
 *     insertText) at the element's position — the app can't tell it apart
 *     from a person;
 *   - ffmpeg makes the .mp4 (H.264, 30 fps, 1920×1080) and an .srt with the
 *     same captions (for players / YouTube).
 *
 * A scene: { id, title, subtitle?, async run(t) } — t is the API below.
 * Needs Google Chrome and ffmpeg. Writes to tutorial-out/ (git-ignored).
 * =============================================================================
 */

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
// The page is laid out at 1440×810 CSS pixels and drawn at 4/3 scale: the
// frames are 1920×1080, and Behemoth's text is a third bigger than at 1080p
// (easier to read in a video). Coordinates below are CSS pixels.
const W = 1920;
const H = 1080;
const VW = 1440;
const VH = 810;
const SCALE = W / VW;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The overlay: pointer, click ripple, caption bar, title card. Injected on
// every document (and once now). Above everything, never takes a click.
const OVERLAY = `(() => {
  if (window.__tut) return;
  const css = \`
  #tut-root{position:fixed;inset:0;pointer-events:none;z-index:2147483647;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Inter,sans-serif}
  #tut-cursor{position:absolute;left:0;top:0;width:24px;height:24px;transform:translate(720px,405px);transition:transform 0ms linear;filter:drop-shadow(0 2px 3px rgba(0,0,0,.5))}
  .tut-ripple{position:absolute;width:44px;height:44px;margin:-22px 0 0 -22px;border-radius:50%;border:3px solid #22c3ee;animation:tutr .6s ease-out forwards}
  @keyframes tutr{from{transform:scale(.3);opacity:1}to{transform:scale(1.6);opacity:0}}
  #tut-cap{position:absolute;left:50%;bottom:62px;transform:translateX(-50%);max-width:1100px;padding:12px 22px;border-radius:12px;background:rgba(8,12,20,.88);color:#fff;font-size:23px;line-height:1.35;font-weight:500;text-align:center;box-shadow:0 8px 30px rgba(0,0,0,.35);opacity:0;transition:opacity .25s}
  #tut-cap.on{opacity:1}
  #tut-cap b{color:#5ad8f7;font-weight:700}
  #tut-title{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;background:radial-gradient(circle at 30% 20%,#14324a,#06090f 70%);color:#fff;opacity:0;transition:opacity .4s}
  #tut-title.on{opacity:1}
  #tut-title .k{font-size:20px;letter-spacing:.18em;text-transform:uppercase;color:#5ad8f7;margin-bottom:18px}
  #tut-title .t{font-size:64px;font-weight:700;letter-spacing:-.02em}
  #tut-title .s{font-size:26px;color:#c9d6e3;margin-top:18px;max-width:1000px;text-align:center;line-height:1.35}
  #tut-hl{position:absolute;border:3px solid #22c3ee;border-radius:10px;box-shadow:0 0 0 9999px rgba(0,0,0,.25);transition:all .3s;opacity:0}
  #tut-hl.on{opacity:1}\`;
  const root = document.createElement('div'); root.id = 'tut-root';
  root.innerHTML = '<style>' + css + '</style><div id="tut-hl"></div><div id="tut-title"><div class="k"></div><div class="t"></div><div class="s"></div></div><div id="tut-cap"></div>' +
    '<svg id="tut-cursor" viewBox="0 0 28 28"><path d="M4 2 L4 22 L9.5 17 L13 25 L16.5 23.5 L13 15.5 L20.5 15.5 Z" fill="#fff" stroke="#000" stroke-width="1.6" stroke-linejoin="round"/></svg>';
  const mount = () => (document.body || document.documentElement).appendChild(root);
  if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount);
  let x = 720, y = 405, shown = true;
  window.__tut = {
    pos: () => ({ x, y }),
    move(nx, ny, ms) { const c = root.querySelector('#tut-cursor'); c.style.transition = 'transform ' + ms + 'ms cubic-bezier(.4,0,.2,1)'; c.style.transform = 'translate(' + nx + 'px,' + ny + 'px)'; x = nx; y = ny; },
    ripple(px, py) { const r = document.createElement('div'); r.className = 'tut-ripple'; r.style.left = px + 'px'; r.style.top = py + 'px'; root.appendChild(r); setTimeout(() => r.remove(), 700); },
    caption(html) { const c = root.querySelector('#tut-cap'); if (!html) { c.classList.remove('on'); return; } c.innerHTML = html; c.classList.add('on'); },
    title(k, t, s) { const e = root.querySelector('#tut-title'); if (!t) { e.classList.remove('on'); return; } e.querySelector('.k').textContent = k || ''; e.querySelector('.t').textContent = t; e.querySelector('.s').textContent = s || ''; e.classList.add('on'); },
    highlight(r) { const h = root.querySelector('#tut-hl'); if (!r) { h.classList.remove('on'); return; } Object.assign(h.style, { left: (r.x - 6) + 'px', top: (r.y - 6) + 'px', width: (r.w + 12) + 'px', height: (r.h + 12) + 'px' }); h.classList.add('on'); },
    cursor(show) { shown = show; root.querySelector('#tut-cursor').style.display = show ? '' : 'none'; },
    cursorShown: () => shown,
  };
})();`;

// Finding what to click: "css:<selector>", or visible text (exact first, then
// contained), preferring an open dialog, then the front-most window.
const FIND = `(target, nth) => {
  // Rendered (it may be scrolled out of view — it's scrolled to below).
  const visible = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  let list;
  if (target.startsWith('css:')) list = [...document.querySelectorAll(target.slice(4))];
  else {
    const want = target.trim().toLowerCase();
    const all = [...document.querySelectorAll('button, a, [role=tab], [role=button], [role=menuitem], [role=option], label, summary, input[type=submit], li, [data-app], h3, td, span, div')].filter((e) => e.closest('#tut-root') == null);
    // Glass buttons draw their label 2–3 times (layers): "ServerServerServer" → "server".
    const once = (s) => { for (const k of [3, 2]) { if (s.length % k === 0) { const p = s.slice(0, s.length / k); if (p.repeat(k) === s) return p; } } return s; };
    const label = (e) => once((e.getAttribute('aria-label') || e.textContent || e.value || '').replace(/\\s+/g, ' ').trim().toLowerCase());
    const leaf = (arr) => arr.filter((e) => !arr.some((o) => o !== e && e.contains(o)));
    // Things you click come first (buttons, tabs, links), then anything else.
    const clickable = (e) => e.matches('button, a, [role=tab], [role=button], [role=menuitem], [role=option], label, summary, input[type=submit]') || !!e.closest('button, a, [role=tab], [role=button]');
    const rank = (arr) => [...arr.filter(clickable), ...arr.filter((e) => !clickable(e))];
    const exact = all.filter((e) => label(e) === want);
    list = exact.length ? rank(leaf(exact)) : rank(leaf(all.filter((e) => label(e).includes(want))));
  }
  list = list.filter(visible);
  const dlg = [...document.querySelectorAll('[role=dialog]')].filter(visible).pop();
  if (dlg && list.some((e) => dlg.contains(e))) list = list.filter((e) => dlg.contains(e));
  const e = list[nth || 0];
  if (!e) return null;
  e.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  const r = e.getBoundingClientRect();
  if (r.bottom > innerHeight - 70 || r.top < 0) { e.scrollIntoView({ block: 'center' }); }
  const b = e.getBoundingClientRect();
  if (b !== r) return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + Math.min(b.height / 2, 20)), w: b.width, h: b.height, rx: b.left, ry: b.top, tag: e.tagName };
  return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + Math.min(r.height / 2, 20)), w: r.width, h: r.height, rx: r.left, ry: r.top, tag: e.tagName };
}`;

class Recorder {
  constructor({ outDir, ignoreCertErrors = false } = {}) {
    this.outDir = outDir;
    this.ignoreCertErrors = ignoreCertErrors;
    this.id = 0;
    this.wait = new Map();
    this.frames = [];
    this.captions = []; // { start, end, text }
    this.recording = false;
    this.offset = 0; // seconds cut out (fast-forwards)
  }

  /** The video's clock: real time minus what was fast-forwarded. */
  clock() {
    return Date.now() / 1000 - this.offset;
  }

  async launch() {
    this.prof = fs.mkdtempSync(path.join(os.tmpdir(), 'bhm-tut-'));
    const args = ['--headless=new', '--remote-debugging-port=9335', `--user-data-dir=${this.prof}`, `--window-size=${VW},${VH}`, '--no-first-run', '--hide-scrollbars', '--disable-features=Translate', ...(this.ignoreCertErrors ? ['--ignore-certificate-errors'] : []), 'about:blank'];
    this.chrome = spawn(CHROME, args, { stdio: 'ignore' });
    let tab;
    for (let i = 0; i < 80 && !tab; i++) {
      await sleep(250);
      tab = await fetch('http://127.0.0.1:9335/json').then((r) => r.json()).then((l) => l.find((x) => x.type === 'page')).catch(() => null);
    }
    if (!tab) throw new Error("Chrome didn't start");
    this.ws = new WebSocket(tab.webSocketDebuggerUrl);
    await new Promise((r) => (this.ws.onopen = r));
    this.ws.onmessage = (m) => this.onMessage(JSON.parse(m.data));
    await this.send('Page.enable');
    await this.send('Runtime.enable');
    await this.send('Emulation.setDeviceMetricsOverride', { width: VW, height: VH, deviceScaleFactor: SCALE, mobile: false });
    await this.send('Page.addScriptToEvaluateOnNewDocument', { source: OVERLAY });
    this.log = [];
  }

  onMessage(d) {
    if (d.id && this.wait.has(d.id)) {
      this.wait.get(d.id)(d);
      this.wait.delete(d.id);
    }
    if (d.method === 'Page.screencastFrame') {
      const { data, metadata, sessionId } = d.params;
      this.send('Page.screencastFrameAck', { sessionId });
      if (this.recording) {
        const file = path.join(this.frameDir, `f${String(this.frames.length).padStart(6, '0')}.jpg`);
        fs.writeFileSync(file, Buffer.from(data, 'base64'));
        this.frames.push({ file, t: metadata.timestamp - this.offset });
      }
    }
    if (d.method === 'Runtime.exceptionThrown') this.log.push(`page error: ${(d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text || '').slice(0, 200)}`);
  }

  send(method, params = {}) {
    return new Promise((r) => {
      const i = ++this.id;
      this.wait.set(i, r);
      this.ws.send(JSON.stringify({ id: i, method, params }));
    });
  }

  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) throw new Error(`eval: ${r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text}`);
    return r.result?.result?.value;
  }

  async overlay() {
    await this.eval(OVERLAY);
  }

  now() {
    return this.clock();
  }

  // ---- recording one scene ----------------------------------------------------------------
  async startScene(id) {
    this.frameDir = path.join(this.outDir, 'frames', id);
    fs.rmSync(this.frameDir, { recursive: true, force: true });
    fs.mkdirSync(this.frameDir, { recursive: true });
    this.frames = [];
    this.captions = [];
    this.capOpen = null;
    this.offset = 0;
    this.recording = true;
    this.t0 = this.now();
    await this.send('Page.startScreencast', { format: 'jpeg', quality: 88, maxWidth: W, maxHeight: H, everyNthFrame: 1 });
    // A frame now (a still page sends none until something changes).
    await this.eval('document.body && document.body.offsetHeight');
  }

  async endScene(id) {
    await this.caption(null);
    await sleep(600);
    this.recording = false;
    const tEnd = this.now();
    await this.send('Page.stopScreencast');
    return this.encode(id, tEnd);
  }

  /** frames (variable timing) → <id>.mp4 at 30 fps + <id>.srt */
  encode(id, tEnd) {
    if (!this.frames.length) throw new Error(`no frames for ${id}`);
    const list = [];
    for (let i = 0; i < this.frames.length; i++) {
      const f = this.frames[i];
      const next = i + 1 < this.frames.length ? this.frames[i + 1].t : tEnd;
      list.push(`file '${f.file}'`, `duration ${Math.max(0.001, next - f.t).toFixed(4)}`);
    }
    list.push(`file '${this.frames[this.frames.length - 1].file}'`); // concat: the last one again
    const listFile = path.join(this.frameDir, 'list.txt');
    fs.writeFileSync(listFile, `${list.join('\n')}\n`);
    const mp4 = path.join(this.outDir, `${id}.mp4`);
    const r = spawnSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', listFile, '-vf', `fps=30,scale=${W}:${H}:flags=lanczos,format=yuv420p`, '-c:v', 'libx264', '-preset', 'slow', '-crf', '20', '-movflags', '+faststart', mp4], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`ffmpeg: ${r.stderr}`);
    // Captions → .srt (times relative to the first frame).
    const base = this.frames[0].t;
    const ts = (s) => {
      const ms = Math.max(0, Math.round((s - base) * 1000));
      const p = (n, w = 2) => String(n).padStart(w, '0');
      return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
    };
    const srt = this.captions.map((c, i) => `${i + 1}\n${ts(c.start)} --> ${ts(c.end)}\n${c.text}\n`).join('\n');
    fs.writeFileSync(path.join(this.outDir, `${id}.srt`), srt);
    fs.rmSync(this.frameDir, { recursive: true, force: true });
    return { mp4, seconds: tEnd - base, captions: this.captions.length };
  }

  // ---- what a scene can do (t) ----------------------------------------------------------------
  /** Show a caption (html: <b>…</b> allowed) and keep it for `ms`. null clears it. */
  async caption(html, ms = 0) {
    const t = this.now();
    if (this.capOpen) {
      this.capOpen.end = t;
      this.captions.push(this.capOpen);
      this.capOpen = null;
    }
    await this.eval(`window.__tut && __tut.caption(${JSON.stringify(html || '')})`);
    if (html) this.capOpen = { start: t, end: t, text: String(html).replace(/<[^>]+>/g, '') };
    if (ms) await sleep(ms);
  }

  /** A caption timed to its length (≈ 15 characters a second, at least 3.5 s). */
  async say(html, extraMs = 0) {
    const plain = String(html).replace(/<[^>]+>/g, '');
    await this.caption(html, Math.max(3500, plain.length * 65) + extraMs);
  }

  async title(kicker, title, sub, ms = 4500) {
    const shown = await this.eval('__tut.cursorShown()');
    await this.eval(`__tut.cursor(false); __tut.title(${JSON.stringify(kicker)}, ${JSON.stringify(title)}, ${JSON.stringify(sub || '')})`);
    await sleep(ms);
    await this.eval(`__tut.title(); __tut.cursor(${shown ? 'true' : 'false'})`);
    await sleep(500);
  }

  async nav(url, ms = 2500) {
    await this.send('Page.navigate', { url });
    await sleep(ms);
    await this.overlay();
  }

  async find(target, { nth = 0, timeout = 15000 } = {}) {
    const end = Date.now() + timeout;
    for (;;) {
      const r = await this.eval(`(${FIND})(${JSON.stringify(target)}, ${nth})`);
      if (r) return r;
      if (Date.now() > end) throw new Error(`not found: ${target}`);
      await sleep(300);
    }
  }

  async moveTo(x, y) {
    const p = await this.eval('__tut.pos()');
    const ms = Math.min(1100, Math.max(350, Math.hypot(x - p.x, y - p.y) * 0.9));
    await this.eval(`__tut.move(${x}, ${y}, ${Math.round(ms)})`);
    await sleep(ms + 120);
  }

  /** Move the pointer to it and click it (a real mouse click). */
  async click(target, { nth = 0, double = false, pause = 900, timeout } = {}) {
    const r = await this.find(target, { nth, timeout });
    await this.moveTo(r.x, r.y);
    await this.eval(`__tut.ripple(${r.x}, ${r.y})`);
    const ev = (type, clickCount) => this.send('Input.dispatchMouseEvent', { type, x: r.x, y: r.y, button: 'left', clickCount });
    await ev('mouseMoved', 0);
    await ev('mousePressed', 1);
    await ev('mouseReleased', 1);
    if (double) {
      await ev('mousePressed', 2);
      await ev('mouseReleased', 2);
    }
    // A double-click selects words — never leave a blue highlight in the video.
    await this.eval('window.getSelection && getSelection().removeAllRanges()');
    await sleep(pause);
    return r;
  }

  /** Open an app by clicking its desktop icon (one click), then maximise its window. */
  async openApp(id, { max = true } = {}) {
    // Desktop icons re-flow for a moment after windows close: wait until the icon stands still.
    let last = null;
    for (let i = 0; i < 15; i++) {
      const r = await this.find(`css:[data-app-icon="${id}"]`);
      if (last && r.x === last.x && r.y === last.y) break;
      last = r;
      await sleep(250);
    }
    // A click can be taken for the start of a drag: check a window opened, else click again.
    const windows = () => this.eval(`document.querySelectorAll('button[aria-label^="Close "]').length`);
    const before = await windows();
    for (let attempt = 0; attempt < 3; attempt++) {
      await this.click(`css:[data-app-icon="${id}"]`, { pause: 600 });
      let opened = false;
      for (let i = 0; i < 12 && !opened; i++) {
        opened = (await windows()) > before;
        if (!opened) await sleep(250);
      }
      if (opened) break;
    }
    await sleep(1200);
    if (max) await this.maximize();
  }

  /** The front window's green button (full size). */
  async maximize() {
    const ok = await this.eval('(() => { const b = [...document.querySelectorAll(\'button[aria-label="Maximize"]\')].filter((x) => x.offsetParent).pop(); if (!b) return false; b.click(); return true; })()');
    if (ok) await sleep(900);
  }

  /** Close every open window (a clean desktop). */
  async closeAll() {
    await this.eval(`[...document.querySelectorAll('button[aria-label^="Close "]')].filter((b) => b.offsetParent).forEach((b) => b.click())`);
    await sleep(700);
  }

  /** Close the front window. */
  async closeWindow(name) {
    await this.click(`css:button[aria-label="Close ${name}"]`, { pause: 800 });
  }

  /** Point at something (no click), with a highlight box while the caption reads. */
  async point(target, html, ms) {
    const r = await this.find(target);
    await this.moveTo(r.x, r.y);
    await this.eval(`__tut.highlight({ x: ${r.rx}, y: ${r.ry}, w: ${r.w}, h: ${r.h} })`);
    if (html) await this.say(html, ms || 0);
    else await sleep(ms || 2000);
    await this.eval('__tut.highlight()');
  }

  /** Click a field and type into it, one key at a time. */
  async type(target, text, { delay = 55, clear = false } = {}) {
    await this.click(target, { pause: 250 });
    if (clear) {
      // Select what's in the field, then one Backspace (React sees a normal edit).
      await this.eval('(() => { const e = document.activeElement; if (e && e.select) e.select(); })()');
      await this.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
      await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
      await sleep(200);
    }
    for (const ch of String(text)) {
      await this.send('Input.insertText', { text: ch });
      await sleep(delay);
    }
    await sleep(300);
  }

  /** Type without showing it slowly (secrets in a demo still look typed, fast). */
  async typeFast(target, text) {
    return this.type(target, text, { delay: 12 });
  }

  async key(key, { modifiers = 0 } = {}) {
    const codes = { Enter: 13, Escape: 27, Tab: 9, Backspace: 8, ArrowDown: 40, ArrowUp: 38 };
    const k = { key, code: key, windowsVirtualKeyCode: codes[key] || key.toUpperCase().charCodeAt(0), modifiers };
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', ...k, ...(key === 'Enter' ? { text: '\r' } : {}) });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...k });
    await sleep(500);
  }

  /** Pick an option in a <select> by its text (the pointer goes there first). */
  async select(selector, optionText) {
    // The visible <select> (of those matching) that HAS that option.
    const pick = `[...document.querySelectorAll(${JSON.stringify(selector)})].filter((x) => x.offsetParent).find((x) => [...x.options].some((o) => o.textContent.includes(${JSON.stringify(optionText)})))`;
    const r = await this.eval(`(() => { const e = ${pick}; if (!e) return null; e.scrollIntoView({ block: 'nearest' }); const b = e.getBoundingClientRect(); return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) }; })()`);
    if (!r) throw new Error(`no option "${optionText}" in ${selector}`);
    await this.moveTo(r.x, r.y);
    await this.eval(`__tut.ripple(${r.x}, ${r.y})`);
    await this.eval(`(() => { const e = ${pick}; const o = [...e.options].find((o) => o.textContent.includes(${JSON.stringify(optionText)})); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(e, o.value); e.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await sleep(700);
  }

  async scroll(target, dy = 400) {
    const r = await this.find(target);
    await this.moveTo(r.x, r.y);
    await this.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: r.x, y: r.y, deltaX: 0, deltaY: dy });
    await sleep(900);
  }

  async waitText(text, timeout = 30000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (await this.eval(`document.body.innerText.includes(${JSON.stringify(text)})`)) return true;
      await sleep(400);
    }
    throw new Error(`text never appeared: ${text}`);
  }

  async hold(ms) {
    await sleep(ms);
  }

  /**
   * Fast-forward: show `html` (e.g. "A few minutes later…"), stop recording
   * until until() is true (polled), then carry on — the wait isn't in the video.
   */
  async fastForward(html, until, { timeout = 30 * 60_000, every = 2000 } = {}) {
    await this.say(html);
    this.recording = false;
    const pausedAt = Date.now() / 1000;
    const end = Date.now() + timeout;
    try {
      while (!(await until())) {
        if (Date.now() > end) throw new Error('fast-forward: timed out');
        await sleep(every);
      }
    } finally {
      // Recording resumes whatever happened (a timed-out wait used to leave it
      // off — and the last frame then stood still for the whole wait).
      this.offset += Date.now() / 1000 - pausedAt;
      this.recording = true;
    }
    // A fresh frame (a still page sends none on its own).
    await this.eval('document.body && (document.body.style.outline = "0px solid transparent")');
    await sleep(400);
  }

  /** A TOTP code (RFC 6238: SHA-1, 30 s, 6 digits) from a base32 secret — what an authenticator app shows. */
  static totp(base32, at = Date.now()) {
    const crypto = require('node:crypto');
    const alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits = '';
    for (const c of String(base32).replace(/[\s=]/g, '').toUpperCase()) bits += alpha.indexOf(c).toString(2).padStart(5, '0');
    const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
    const msg = Buffer.alloc(8);
    msg.writeBigUInt64BE(BigInt(Math.floor(at / 1000 / 30)));
    const h = crypto.createHmac('sha1', key).update(msg).digest();
    const o = h[h.length - 1] & 15;
    return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, '0');
  }

  /** A fresh code for that secret — waits out the last 4 s of a 30 s window. */
  async code(base32) {
    // Behemoth never accepts a code twice (replay protection): a fresh 30 s
    // window per use of the same key, and not in its last 4 seconds.
    this.lastStep = this.lastStep || {};
    for (;;) {
      const now = Date.now() / 1000;
      const step = Math.floor(now / 30);
      if (30 - (now % 30) >= 4 && this.lastStep[base32] !== step) {
        this.lastStep[base32] = step;
        return Recorder.totp(base32);
      }
      await sleep(1000);
    }
  }

  async shot(file) {
    const s = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(file, Buffer.from(s.result.data, 'base64'));
  }

  async close() {
    try {
      this.ws.close();
    } catch {
      /* closed */
    }
    this.chrome?.kill();
    await sleep(500);
    fs.rmSync(this.prof, { recursive: true, force: true });
  }
}

module.exports = { Recorder, W, H, sleep };
