/**
 * =============================================================================
 * routes/files.js — Files app API (services/files.js → root file helper)
 * =============================================================================
 * Reading (signed in):
 *   GET  /api/files/mode                   helper (whole disk) or local
 *   GET  /api/files/places                 sidebar shortcuts
 *   GET  /api/files/list?path=             a folder
 *   GET  /api/files/text?path=             a text file for the editor (≤ 2 MB)
 *   GET  /api/files/raw?path=[&download=1] the bytes — images preview inline,
 *                                          everything else downloads (audited)
 *   GET  /api/files/trash                  the Recycle Bin
 * Changing (signed in + fresh 2FA code, all audited with the path):
 *   PUT  /api/files/text      { path, text, mtime }   save (refused if changed meanwhile)
 *   PUT  /api/files/upload?dir=&name=&overwrite=1     raw body
 *   POST /api/files/mkdir     { dir, name }
 *   POST /api/files/rename    { path, newName }
 *   POST /api/files/chmod     { path, mode }
 *   POST /api/files/delete    { path }                → Recycle Bin (7 days)
 *   POST /api/files/restore   { id }
 *   POST /api/files/purge     { id | 'all' }          empty for good
 * =============================================================================
 */

const os = require('node:os');
const path = require('node:path');
const express = require('express');
const config = require('../config/env');
const files = require('../services/files');
const audit = require('../utils/audit');
const { requireStepUp } = require('../middleware/auth');

const router = express.Router();
const who = (req) => req.session.user.username;

const wrap = (fn) => async (req, res, next) => {
  try {
    res.json(await fn(req, res));
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message, code: err.code });
    return next(err);
  }
};

/** Run a change, and audit it whether it worked or not. */
const change = (op, target, fn) => async (req) => {
  const t = target(req);
  try {
    const out = await fn(req);
    audit.event('console.file.changed', req, { target: t, message: op });
    return out;
  } catch (err) {
    audit.event('console.file.changed', req, { target: t, message: `${op} REFUSED: ${err.message}`.slice(0, 300), severity: 'medium' });
    throw err;
  }
};

// Images the browser may show inline; everything else is a download.
const INLINE = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon', '.bmp': 'image/bmp' };

router.get('/mode', wrap(() => ({ ...files.mode(), uploadMaxMb: config.files.uploadMaxMb })));

router.get(
  '/places',
  wrap(() => {
    const home = files.mode().mode === 'helper' ? null : os.homedir();
    return {
      places: [
        { name: 'Whole disk', path: '/', icon: 'disk' },
        { name: 'Behemoth', path: config.installRoot, icon: 'app' },
        home && { name: 'Home', path: home, icon: 'home' },
        { name: 'Logs', path: '/var/log', icon: 'logs' },
        { name: 'Settings (/etc)', path: '/etc', icon: 'settings' },
        { name: 'Web files', path: '/var/www', icon: 'web' },
      ].filter(Boolean),
    };
  }),
);

router.get('/list', wrap((req) => files.list(String(req.query.path || '/'), who(req))));
router.get('/text', wrap((req) => files.readText(String(req.query.path || ''), who(req))));
router.get('/trash', wrap((req) => files.trashList(who(req))));

router.get('/raw', async (req, res, next) => {
  try {
    const f = await files.openRead(String(req.query.path || ''), who(req));
    const type = INLINE[path.extname(f.name).toLowerCase()];
    const inline = type && req.query.download !== '1';
    if (!inline) audit.event('console.file.downloaded', req, { target: String(req.query.path) });
    res.set('Content-Type', inline ? type : 'application/octet-stream');
    res.set('X-Content-Type-Options', 'nosniff');
    if (f.size != null) res.set('Content-Length', String(f.size));
    res.set('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name)}`);
    f.stream.on('error', (err) => (res.headersSent ? res.destroy(err) : next(err)));
    f.stream.pipe(res);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message, code: err.code });
    return next(err);
  }
});

router.put('/text', requireStepUp, wrap(change('save', (r) => r.body?.path, (req) => files.writeText(String(req.body?.path || ''), req.body?.text, req.body?.mtime, who(req)))));

router.put(
  '/upload',
  requireStepUp,
  wrap(
    change(
      'upload',
      (r) => `${r.query.dir}/${r.query.name}`,
      (req) => {
        const max = config.files.uploadMaxMb * 1024 * 1024;
        if (Number(req.get('content-length')) > max) throw Object.assign(new Error(`Too big — the upload limit is ${config.files.uploadMaxMb} MB.`), { status: 413 });
        return files.upload(String(req.query.dir || ''), String(req.query.name || ''), req, req.query.overwrite === '1', who(req));
      },
    ),
  ),
);

router.post('/mkdir', requireStepUp, wrap(change('new folder', (r) => `${r.body?.dir}/${r.body?.name}`, (req) => files.mkdir(String(req.body?.dir || ''), String(req.body?.name || ''), who(req)))));
router.post('/rename', requireStepUp, wrap(change('rename', (r) => `${r.body?.path} → ${r.body?.newName}`, (req) => files.rename(String(req.body?.path || ''), String(req.body?.newName || ''), who(req)))));
router.post('/chmod', requireStepUp, wrap(change('permissions', (r) => `${r.body?.path} → ${r.body?.mode}`, (req) => files.chmod(String(req.body?.path || ''), String(req.body?.mode || ''), who(req)))));
router.post('/delete', requireStepUp, wrap(change('delete (to Recycle Bin)', (r) => r.body?.path, (req) => files.trash(String(req.body?.path || ''), who(req)))));
router.post('/restore', requireStepUp, wrap(change('restore', (r) => `Recycle Bin item ${r.body?.id}`, (req) => files.restore(String(req.body?.id || ''), who(req)))));
router.post('/purge', requireStepUp, wrap(change('empty Recycle Bin', (r) => `Recycle Bin ${r.body?.id}`, (req) => files.purge(String(req.body?.id || ''), who(req)))));

module.exports = router;
