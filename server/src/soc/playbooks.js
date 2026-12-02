/**
 * =============================================================================
 * soc/playbooks.js — Response playbooks (Security → Playbooks)
 * =============================================================================
 * A playbook = what to do when something happens, written by an admin in
 * Markdown (the Playbooks tab edits it in a rich-text editor that saves
 * Markdown — client apps/soc/Playbooks.jsx).
 *
 *   socPlaybooks   { title, summary, markdown, rules: [rule ids], enabled,
 *                    version, createdBy/At, updatedBy/At }
 *   socPlaybookHistory   every saved version { playbookId, version, title,
 *                    summary, markdown, rules, by, at } (who changed what;
 *                    kept for good — playbooks are small)
 *
 * CHECKLIST — every Markdown task item in the playbook ("- [ ] Block the
 * address", nested ones too) is a step. When a playbook is put on an
 * incident its steps are COPIED onto the incident:
 *   incident.playbooks: [{ playbookId, title, version, attachedAt,
 *     attachedBy, steps: [{ text, done, by, at }] }]
 * so later edits to the playbook never change a case already being worked
 * (the copy says which version it came from).
 *
 * LINKED RULES — a playbook linked to detection rules (soc/rules.js) is put
 * on an incident automatically when an alert from one of those rules lands
 * in it (soc/incidents.js → attachForAlert). People (not viewers) can also
 * attach / detach any enabled playbook by hand; workflows (Phase 4) use
 * attach() too.
 *
 * Only admins create / edit / delete playbooks; everyone can read them.
 * The Markdown is shown through the same editor (read-only), whose schema
 * only knows headings, lists, tasks, quotes, code, tables and web / mail
 * links — raw HTML in the Markdown is never rendered.
 * =============================================================================
 */

const { ObjectId } = require('mongodb');
const store = require('./store');
const { RULE_BY_ID } = require('./rules');

const MAX_MARKDOWN = 200_000; // characters
const MAX_STEPS = 200;
const httpError = (status, message) => Object.assign(new Error(message), { status });

function oid(id, what = 'playbook') {
  try {
    return new ObjectId(String(id));
  } catch {
    throw httpError(400, `Bad ${what} id.`);
  }
}

/**
 * The checklist inside the Markdown: "- [ ] text" / "* [x] text" / "1. [ ] text"
 * (any indent). Inline Markdown (**bold**, `code`, [links](…)) is reduced to
 * its text. Lines inside ``` code fences are ignored.
 * @param {string} markdown
 * @returns {{ text: string, depth: number }[]}
 */
function stepsOf(markdown) {
  const steps = [];
  let fence = false;
  for (const line of String(markdown || '').split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) {
      fence = !fence;
      continue;
    }
    if (fence) continue;
    const m = line.match(/^(\s*)(?:[-*+]|\d+[.)])\s+\[([ xX])\]\s+(.+)$/);
    if (!m) continue;
    const text = m[3]
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1') // [text](url) → text
      .replace(/(\*\*|__|~~|`)/g, '')
      .replace(/\\([\\`*_{}[\]()#+\-.!>~|])/g, '$1') // Markdown escapes
      .trim()
      .slice(0, 500);
    if (text) steps.push({ text, depth: Math.min(Math.floor(m[1].replace(/\t/g, '  ').length / 2), 5) });
    if (steps.length >= MAX_STEPS) break;
  }
  return steps;
}

/** Check + tidy what the editor sent. */
function clean(body = {}, { partial = false } = {}) {
  const out = {};
  if (!partial || body.title !== undefined) {
    out.title = String(body.title || '').trim().slice(0, 150);
    if (!out.title) throw httpError(400, 'Give the playbook a title.');
  }
  if (!partial || body.summary !== undefined) out.summary = String(body.summary || '').trim().slice(0, 300);
  if (!partial || body.markdown !== undefined) {
    const md = String(body.markdown || '');
    if (md.length > MAX_MARKDOWN) throw httpError(400, `The playbook is too long (max ${MAX_MARKDOWN.toLocaleString()} characters).`);
    out.markdown = md;
  }
  if (!partial || body.rules !== undefined) {
    const rules = Array.isArray(body.rules) ? body.rules.map(String) : [];
    const unknown = rules.filter((r) => !RULE_BY_ID[r]);
    if (unknown.length) throw httpError(400, `Unknown rule(s): ${unknown.join(', ')}`);
    out.rules = [...new Set(rules)];
  }
  if (!partial || body.enabled !== undefined) out.enabled = body.enabled !== false;
  return out;
}

const history = () => store.getClientDb().collection('socPlaybookHistory');

async function snapshot(pb, by) {
  await history().insertOne({ playbookId: pb._id, version: pb.version, title: pb.title, summary: pb.summary, markdown: pb.markdown, rules: pb.rules, enabled: pb.enabled, by, at: new Date() });
}

// -----------------------------------------------------------------------------
// CRUD
// -----------------------------------------------------------------------------
/** All playbooks (no Markdown — the list), with how many steps each has. */
async function list() {
  const docs = await store.playbooks().find({}).sort({ title: 1 }).toArray();
  return docs.map(({ markdown, ...p }) => ({ ...p, steps: stepsOf(markdown).length }));
}

async function get(id) {
  const pb = await store.playbooks().findOne({ _id: oid(id) });
  if (!pb) throw httpError(404, 'Playbook not found.');
  return { ...pb, steps: stepsOf(pb.markdown) };
}

async function create(body, by) {
  const now = new Date();
  const doc = { ...clean(body), version: 1, createdBy: by, createdAt: now, updatedBy: by, updatedAt: now };
  const r = await store.playbooks().insertOne(doc);
  const pb = { ...doc, _id: r.insertedId };
  await snapshot(pb, by);
  return get(pb._id);
}

/**
 * Save a new version. baseVersion = the version the editor started from: if
 * someone else saved in between → 409 (nothing overwritten).
 */
async function update(id, body, by) {
  const _id = oid(id);
  const base = Number(body.baseVersion);
  const changes = clean(body, { partial: true });
  const r = await store.playbooks().findOneAndUpdate(
    { _id, ...(Number.isFinite(base) ? { version: base } : {}) },
    { $set: { ...changes, updatedBy: by, updatedAt: new Date() }, $inc: { version: 1 } },
    { returnDocument: 'after' },
  );
  if (!r) {
    const now = await store.playbooks().findOne({ _id }, { projection: { version: 1, updatedBy: 1 } });
    if (!now) throw httpError(404, 'Playbook not found.');
    throw Object.assign(httpError(409, `${now.updatedBy} saved a newer version (v${now.version}) while you were editing. Copy your text, reload, and apply your changes again.`), { code: 'CONFLICT' });
  }
  await snapshot(r, by);
  return get(_id);
}

async function remove(id) {
  const _id = oid(id);
  const r = await store.playbooks().findOneAndDelete({ _id });
  if (!r) throw httpError(404, 'Playbook not found.');
  return r; // history stays (who wrote what, even after deletion)
}

async function versions(id) {
  return history()
    .find({ playbookId: oid(id) }, { projection: { markdown: 0 } })
    .sort({ version: -1 })
    .limit(100)
    .toArray();
}

// -----------------------------------------------------------------------------
// On incidents
// -----------------------------------------------------------------------------
const OPEN = ['new', 'investigating'];
const tl = (by, text) => ({ t: new Date(), kind: 'action', by: by || 'SOC', text: String(text).slice(0, 4000) });

/**
 * Put a playbook (its checklist) on an incident. Does nothing when it's
 * already there. → true when added.
 */
async function attach(incidentId, playbookId, by) {
  const pb = await store.playbooks().findOne({ _id: oid(playbookId) });
  if (!pb) throw httpError(404, 'Playbook not found.');
  if (!pb.enabled) throw httpError(400, 'That playbook is switched off.');
  const entry = {
    playbookId: pb._id,
    title: pb.title,
    version: pb.version,
    attachedAt: new Date(),
    attachedBy: by,
    steps: stepsOf(pb.markdown).map((st) => ({ ...st, done: false, by: null, at: null })),
  };
  const r = await store.incidents().updateOne(
    { _id: oid(incidentId, 'incident'), 'playbooks.playbookId': { $ne: pb._id } },
    { $push: { playbooks: entry, timeline: { $each: [tl(by, `Playbook "${pb.title}" (v${pb.version}, ${entry.steps.length} steps) added`)], $slice: -500 } }, $set: { updatedAt: new Date() } },
  );
  return r.modifiedCount === 1;
}

/** Called for every alert that lands in an incident: its rule's linked playbooks. */
async function attachForAlert(incidentId, ruleId) {
  if (!ruleId) return;
  const linked = await store.playbooks().find({ enabled: true, rules: ruleId }, { projection: { _id: 1 } }).toArray();
  for (const pb of linked) await attach(incidentId, pb._id, 'SOC');
}

async function detach(incidentId, playbookId, by) {
  const inc = await store.incidents().findOne({ _id: oid(incidentId, 'incident') }, { projection: { playbooks: 1 } });
  const p = inc?.playbooks?.find((x) => String(x.playbookId) === String(playbookId));
  if (!p) throw httpError(404, 'That playbook is not on this incident.');
  const done = p.steps.filter((x) => x.done).length;
  await store.incidents().updateOne(
    { _id: inc._id },
    { $pull: { playbooks: { playbookId: p.playbookId } }, $push: { timeline: { $each: [tl(by, `Playbook "${p.title}" removed (${done}/${p.steps.length} steps were done)`)], $slice: -500 } }, $set: { updatedAt: new Date() } },
  );
}

/** Tick / untick one step. */
async function setStep(incidentId, playbookId, index, done, by) {
  const _id = oid(incidentId, 'incident');
  const inc = await store.incidents().findOne({ _id }, { projection: { playbooks: 1, status: 1, ackAt: 1 } });
  if (!inc) throw httpError(404, 'Incident not found.');
  const pi = (inc.playbooks || []).findIndex((x) => String(x.playbookId) === String(playbookId));
  const p = inc.playbooks?.[pi];
  const i = Number(index);
  if (!p || !Number.isInteger(i) || !p.steps[i]) throw httpError(404, 'Step not found.');
  if (!OPEN.includes(inc.status)) throw httpError(400, 'The incident is closed — reopen it to change its checklist.');
  if (Boolean(p.steps[i].done) === Boolean(done)) return;
  const path = `playbooks.${pi}.steps.${i}`;
  await store.incidents().updateOne(
    { _id },
    {
      $set: { [`${path}.done`]: Boolean(done), [`${path}.by`]: done ? by : null, [`${path}.at`]: done ? new Date() : null, updatedAt: new Date(), ...(inc.ackAt ? {} : { ackAt: new Date() }) },
      $push: { timeline: { $each: [tl(by, `${done ? '☑' : '☐'} ${p.title}: ${p.steps[i].text}`)], $slice: -500 } },
    },
  );
}

module.exports = { list, get, create, update, remove, versions, attach, attachForAlert, detach, setStep, stepsOf };
