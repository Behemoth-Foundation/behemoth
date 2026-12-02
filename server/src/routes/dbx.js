/**
 * =============================================================================
 * routes/dbx.js — The Database app (dbx/index.js) — read-only, ADMINS ONLY
 * =============================================================================
 *   GET /api/dbx                         database + server numbers, profiler state
 *   GET /api/dbx/collections             every collection: count, sizes, indexes
 *   GET /api/dbx/c/:name?filter=&sort=&projection=&skip=&limit=   documents (masked)
 *   GET /api/dbx/c/:name/explain?filter=&sort=                    how MongoDB runs it
 *   GET /api/dbx/c/:name/indexes         indexes + how often each is used
 *   GET /api/dbx/slow?limit=             slowest recent operations (system.profile)
 * Every call takes ?site=<id>: that site's own database (the URI saved in
 * the Sites app). Without it: Behemoth's own database.
 *
 * The database holds customers' names, addresses and phone numbers, so only
 * console ADMINS may look, and every document query is written to the audit
 * log (collection + the filter's field names — never the values typed).
 * =============================================================================
 */

const express = require('express');
const { requireAdmin } = require('../middleware/auth');
const audit = require('../utils/audit');
const dbx = require('../dbx');

const router = express.Router();
/** ?site=<id> → that site's database; none → Behemoth's own. */
const siteOf = (req) => (req.query.site ? String(req.query.site) : '');
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch((err) => (err.status ? res.status(err.status).json({ error: err.message }) : /exceeded time limit|MaxTimeMSExpired/i.test(err.message) ? res.status(408).json({ error: 'The query took too long and was stopped (DBX_MAX_TIME_MS). Narrow the filter or use an indexed field.' }) : next(err)));

router.use(requireAdmin);

/** "filter on status, customerId" — field names only (values can be personal data). */
function fieldsOf(text) {
  try {
    return Object.keys(dbx.parse(text, 'filter')).join(', ') || 'none';
  } catch {
    return 'invalid';
  }
}

router.get(
  '/',
  wrap(async (req, res) => res.json(await dbx.overview(siteOf(req)))),
);
router.get(
  '/collections',
  wrap(async (req, res) => res.json({ collections: await dbx.collections(siteOf(req)) })),
);
router.get(
  '/slow',
  wrap(async (req, res) => res.json(await dbx.slowQueries(req.query, siteOf(req)))),
);
router.get(
  '/c/:name',
  wrap(async (req, res) => {
    const site = siteOf(req);
    const r = await dbx.find(req.params.name, req.query, site);
    // target = the site's name too, so the Changes app's per-site log finds it.
    const where = site ? (await require('../sites').internal(site))?.name : '';
    audit.event('console.dbx.query', req, { target: where ? `${where}: ${req.params.name}` : req.params.name, message: `browsed ${where ? `${where}'s ` : ''}${req.params.name} (filter on ${fieldsOf(req.query.filter)}, ${r.docs.length} shown)` });
    res.json(r);
  }),
);
router.get(
  '/c/:name/explain',
  wrap(async (req, res) => res.json(await dbx.explain(req.params.name, req.query, siteOf(req)))),
);
router.get(
  '/c/:name/indexes',
  wrap(async (req, res) => res.json(await dbx.indexes(req.params.name, siteOf(req)))),
);

module.exports = router;
