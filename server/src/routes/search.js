/**
 * =============================================================================
 * routes/search.js — Behemoth's Search bar (desktop/SearchBar.jsx)
 * =============================================================================
 *   GET /api/search?q=text[&groups=files,processes,…][&site=<id>]
 *     → { q, groups: { files, processes, events, incidents, services, logs } }
 *       each group: { items: [...], more?, error?, note? }
 *
 * One request, every source asked IN PARALLEL; a slow or failing source
 * never holds up or breaks the others (its group just carries an error):
 *   files      names on the disk (services/files.js find — the root helper
 *              on the server = the whole disk minus system trees; local =
 *              Behemoth's own folder). Time-boxed at ~2.5 s.
 *   processes  name, command line, user or PID           (services/processes.js)
 *   events     Security events: message, URL, user, exact IP (soc/queries.js)
 *   incidents  title, number (INC-12), the address / user it's about, owner
 *   services   PM2 apps, the web client, system services (services/services.js)
 *   logs       the newest LOG_LINES lines of every log source containing the
 *              text (services/logs.js) — "what's in the logs right now"; the
 *              Logs app digs further back
 *
 * site=<id>: events and logs only from that site (its log files and what
 * the SOC got for it); the other groups aren't about sites and are skipped.
 *
 * Read-only, every role. The text is matched literally (regex-escaped). Each
 * group returns at most GROUP_MAX items. Searches aren't audited (they
 * change nothing) — opening a file / log still is, as before.
 * =============================================================================
 */

const express = require('express');
const config = require('../config/env');
const files = require('../services/files');
const processes = require('../services/processes');
const services = require('../services/services');
const logs = require('../services/logs');
const queries = require('../soc/queries');
const store = require('../soc/store');

const router = express.Router();
const GROUP_MAX = 8;
const LOG_LINES = 1500;
const GROUPS = ['files', 'processes', 'events', 'incidents', 'services', 'logs'];
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Run one source with a time limit → { items, … } or { items: [], error }. */
async function guarded(fn, ms = 6000) {
  let timer;
  try {
    return await Promise.race([fn(), new Promise((_, rej) => (timer = setTimeout(() => rej(new Error('took too long')), ms)))]);
  } catch (err) {
    return { items: [], error: err.message || 'failed' };
  } finally {
    clearTimeout(timer);
  }
}

const SOURCES = {
  async files(q) {
    // Helper (production) = whole disk; local = Behemoth's own folder only.
    const roots = files.mode().mode === 'helper' ? ['/'] : [config.installRoot];
    const r = await files.find(q, roots, 'search');
    return {
      items: r.hits.slice(0, GROUP_MAX).map((h) => ({ title: h.name, sub: h.path, type: h.type, open: { app: 'files', path: h.path, type: h.type } })),
      more: r.hits.length > GROUP_MAX || r.truncated,
      note: r.truncated ? `stopped after ${r.scanned.toLocaleString()} entries / ${(r.ms / 1000).toFixed(1)} s — be more specific` : '',
    };
  },

  async processes(q) {
    const needle = q.toLowerCase();
    const { processes: list = [] } = await processes.list();
    const hits = list.filter((p) => String(p.pid) === q || `${p.name} ${p.command || ''} ${p.user || ''}`.toLowerCase().includes(needle));
    return {
      items: hits.slice(0, GROUP_MAX).map((p) => ({ title: `${p.name} (PID ${p.pid})`, sub: `${p.user || ''}${p.cpu != null ? ` · CPU ${p.cpu}%` : ''}${p.command ? ` · ${String(p.command).slice(0, 120)}` : ''}`, open: { app: 'processes', q: String(p.pid) === q ? q : p.name } })),
      more: hits.length > GROUP_MAX,
    };
  },

  async events(q, site) {
    const r = await queries.events({ q, limit: GROUP_MAX, ...(site ? { site } : {}) });
    return {
      items: r.events.map((e) => ({ title: e.message || e.type, sub: `${new Date(e.t).toLocaleString()} · ${e.type}${e.srcip ? ` · ${e.srcip}` : ''}${e.user ? ` · ${e.user}` : ''}`, severity: e.severity, open: { app: 'security', tab: 'Events', filters: { q } } })),
      more: r.more,
    };
  },

  async incidents(q) {
    const re = { $regex: escapeRe(q), $options: 'i' };
    const num = /^inc-?(\d+)$/i.exec(q);
    const or = [{ title: re }, { 'entity.value': re }, { assignee: re }];
    if (num) or.push({ number: Number(num[1]) });
    const list = await store
      .incidents()
      .find({ $or: or }, { projection: { number: 1, title: 1, status: 1, severity: 1, updatedAt: 1 } })
      .sort({ updatedAt: -1 })
      .limit(GROUP_MAX + 1)
      .toArray();
    return {
      items: list.slice(0, GROUP_MAX).map((i) => ({ title: `${i.number ? `INC-${i.number} · ` : ''}${i.title}`, sub: `${i.status} · ${i.severity}`, severity: i.severity, open: { app: 'security', incidentId: String(i._id) } })),
      more: list.length > GROUP_MAX,
    };
  },

  async services(q) {
    const needle = q.toLowerCase();
    const r = await services.list();
    const all = [
      ...(r.pm2.apps || []).map((a) => ({ title: a.name, sub: `PM2 app · ${a.status}` })),
      ...(r.web?.apps || []).map((w) => ({ title: w.name, sub: `Web client · ${w.status}` })),
      ...(r.systemd.units || []).map((u) => ({ title: u.name, sub: `System service · ${u.installed ? u.active : 'not installed'}${u.description ? ` · ${u.description}` : ''}` })),
    ];
    const hits = all.filter((x) => `${x.title} ${x.sub}`.toLowerCase().includes(needle));
    return { items: hits.slice(0, GROUP_MAX).map((x) => ({ ...x, open: { app: 'services' } })), more: hits.length > GROUP_MAX };
  },

  async logs(q, site) {
    const needle = q.toLowerCase();
    // SOC sources are left out — the events group already searches those.
    const { sources: all = [] } = await logs.list({ site });
    const sources = all.filter((s) => s.kind !== 'soc');
    const items = [];
    // Every available source, newest lines first; stop at GROUP_MAX hits.
    const reads = await Promise.all(sources.filter((s) => s.available).map((s) => logs.tail(s.id, LOG_LINES).then((r) => ({ s, lines: r.lines || [] }), () => ({ s, lines: [] }))));
    let total = 0;
    for (const { s, lines } of reads) {
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const text = String(lines[i].text ?? lines[i].message ?? lines[i].raw ?? '');
        if (!text.toLowerCase().includes(needle)) continue;
        total += 1;
        if (items.length < GROUP_MAX) items.push({ title: text.slice(0, 200), sub: `${s.group && s.group.startsWith('Site: ') ? `${s.group.slice(6)} · ` : ''}${s.name || s.id}${lines[i].t ? ` · ${new Date(lines[i].t).toLocaleString()}` : ''}`, open: { app: 'logs', sourceId: s.id, q } });
      }
    }
    return { items, more: total > items.length, note: `newest ${LOG_LINES.toLocaleString()} lines of each log` };
  },
};

router.get('/', async (req, res, next) => {
  try {
    const q = String(req.query.q || '').trim().slice(0, 200);
    if (q.length < 2) return res.status(400).json({ error: 'Type at least 2 letters.' });
    const site = req.query.site ? String(req.query.site) : '';
    const SITE_GROUPS = ['events', 'logs'];
    let want = req.query.groups ? String(req.query.groups).split(',').filter((g) => GROUPS.includes(g)) : GROUPS;
    if (site) want = want.filter((g) => SITE_GROUPS.includes(g));
    // Groups whose app is switched off in the App Store are left out.
    const APP_OF_GROUP = { files: 'files', processes: 'processes', services: 'services', logs: 'logs' };
    const apps = require('../services/apps');
    want = want.filter((g) => !APP_OF_GROUP[g] || apps.isEnabled(APP_OF_GROUP[g]));
    const results = await Promise.all(want.map((g) => guarded(() => SOURCES[g](q, site))));
    return res.json({ q, groups: Object.fromEntries(want.map((g, i) => [g, results[i]])) });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
