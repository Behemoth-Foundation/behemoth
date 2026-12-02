/**
 * =============================================================================
 * services/envSchema.js — Behemoth env syntax: what each setting IS
 * =============================================================================
 * The Environment Manager edits a .env only when its .env.example is written
 * in BEHEMOTH ENV SYNTAX (docs/env-syntax.md) — a small, strict subset of the
 * open @env-spec decorator style: plain .env lines, with decorators in the
 * comments above each setting.
 *
 *   # @behemoth-env 1                     ← FIRST line: "this file is in the syntax"
 *
 *   # --- Database ---                    ← a section
 *   # Where the app keeps its data.       ← description (plain comment lines)
 *   # @type=url @required @sensitive      ← decorators (one or more per line)
 *   # @danger="A wrong value stops the app from starting."
 *   MONGODB_URI=mongodb://127.0.0.1/shop  ← the setting; its value = the example
 *
 * Decorators (anything else is reported as a problem — never guessed):
 *   @type=string | number | boolean | port | url | email | enum(a,b,c)
 *                       (default string)
 *   @sensitive          a secret: hidden in the window, reveal needs a 2FA code
 *   @required           must not be empty
 *   @danger="…"         a warning shown before the setting is changed
 *   @example=…          an example value (when the line's own value is the
 *                       DEFAULT and the example differs)
 *   @docs=https://…     a link to more documentation
 *
 * build(text) → { supported, problems: [{ line, message }], sections, fields }
 *   supported = the first non-empty line is "# @behemoth-env 1". A file that
 *   isn't is NOT editable (the window says why and how to convert it).
 *   problems  = lines the parser didn't understand — shown in the window; the
 *   settings around them still work.
 *
 * Keys that are in the live .env but not in the example (fieldForUnknown) are
 * shown in their own section as plain text — masked when the NAME looks like
 * a secret (that one guess only ever hides more, never less).
 * =============================================================================
 */

const envFile = require('./envFile');

// Only used for keys that are NOT documented (fieldForUnknown): hide them
// when the name looks like a secret.
const SECRET_RE = /(SECRET|PASSWORD|PASSWD|TOKEN|API_KEY|_KEY$|_KEY_|PRIVATE|CREDENTIAL|SERVICE_ACCOUNT|MONGODB_URI|_URI_USER)/;

const HEADER_RE = /^#\s*@behemoth-env\s+1\s*$/;
const TYPES = ['string', 'number', 'boolean', 'port', 'url', 'email', 'enum'];
const KNOWN = new Set(['type', 'sensitive', 'required', 'danger', 'example', 'docs']);

/** "# --- Database ---" → "Database" (null if not a section header). */
function sectionName(line) {
  const m = line.match(/^#\s*-{2,}\s*(.+?)\s*-{2,}\s*$/);
  return m ? m[1].trim() : null;
}

/**
 * The decorators on one comment line: '@type=enum(a,b) @sensitive @danger="x y"'
 * → [{ name, value }]. Returns null when the line isn't a decorator line
 * (doesn't start with "@" after "# ").
 */
function decorators(text) {
  if (!text.startsWith('@')) return null;
  const out = [];
  const re = /@([a-zA-Z][\w-]*)(?:=("(?:[^"\\]|\\.)*"|'[^']*'|enum\([^)]*\)|\S+))?\s*/gy;
  let m;
  let at = 0;
  while ((m = re.exec(text))) {
    let value = m[2];
    if (value && /^["']/.test(value)) value = value.slice(1, -1).replace(/\\"/g, '"');
    out.push({ name: m[1], value: value ?? true });
    at = re.lastIndex;
  }
  if (at < text.length) out.push({ name: null, value: text.slice(at) }); // leftover text = a problem
  return out;
}

/** @type value → { type, options } or { error }. */
function parseType(value) {
  const v = String(value).trim();
  const m = v.match(/^enum\(([^)]*)\)$/);
  if (m) {
    const options = m[1].split(',').map((o) => o.trim()).filter(Boolean);
    return options.length ? { type: 'enum', options } : { error: 'enum() needs at least one choice: enum(a,b,c)' };
  }
  return TYPES.includes(v) && v !== 'enum' ? { type: v, options: null } : { error: `unknown @type "${v}" (use ${TYPES.filter((t) => t !== 'enum').join(', ')} or enum(a,b,c))` };
}

/** The window's control for a value type (EnvField.jsx). */
const uiType = (f) => (f.sensitive ? 'secret' : f.valueType === 'boolean' ? 'boolean' : f.valueType === 'enum' ? 'enum' : f.valueType === 'number' || f.valueType === 'port' ? 'number' : 'text');

/**
 * Build the schema from .env.example text (Behemoth env syntax).
 * @param {string} exampleText
 */
function build(exampleText) {
  const text = String(exampleText || '');
  const firstLine = text.split(/\r?\n/).find((l) => l.trim() !== '') || '';
  if (!HEADER_RE.test(firstLine.trim())) {
    return { supported: false, problems: [], sections: [], fields: {} };
  }
  const doc = envFile.parse(text);
  const sections = [];
  const fields = {};
  const problems = [];
  let current = { name: 'General', keys: [] };
  sections.push(current);
  let comments = [];
  let decs = [];
  const reset = () => {
    comments = [];
    decs = [];
  };

  doc.lines.forEach((line, i) => {
    const lineNo = i + 1;
    const trimmed = line.raw.trim();
    if (!line.key) {
      if (trimmed === '') return reset(); // a blank line ends a block not attached to a key
      if (!trimmed.startsWith('#')) {
        problems.push({ line: lineNo, message: `not a setting or a comment: "${trimmed.slice(0, 60)}"` });
        return reset();
      }
      if (HEADER_RE.test(trimmed)) return undefined;
      const name = sectionName(trimmed);
      if (name) {
        current = sections.find((x) => x.name === name) || { name, keys: [] };
        if (!sections.includes(current)) sections.push(current);
        return reset();
      }
      const body = trimmed.replace(/^#\s?/, '');
      const d = decorators(body);
      if (d) {
        for (const x of d) {
          if (!x.name) problems.push({ line: lineNo, message: `couldn't read "${String(x.value).trim().slice(0, 40)}" — decorators look like @name or @name=value` });
          else if (!KNOWN.has(x.name)) problems.push({ line: lineNo, message: `unknown decorator @${x.name} (known: ${[...KNOWN].map((k) => `@${k}`).join(' ')})` });
          else decs.push({ ...x, line: lineNo });
        }
        return undefined;
      }
      if (!/^[=\-\s]*$/.test(body)) comments.push(body); // skip "# ====" banner lines
      return undefined;
    }

    // A setting: apply the decorators above it.
    if (fields[line.key]) problems.push({ line: lineNo, message: `${line.key} is defined twice — the first one counts` });
    const f = { key: line.key, section: current.name, description: comments.join(' ').replace(/\s+/g, ' ').trim(), note: String(line.rest || '').replace(/^\s*#\s?/, '').trim(), example: line.value, valueType: 'string', options: null, sensitive: false, required: false, danger: null, docs: null };
    for (const d of decs) {
      if (d.name === 'type') {
        const t = parseType(d.value === true ? '' : d.value);
        if (t.error) problems.push({ line: d.line, message: `${line.key}: ${t.error}` });
        else Object.assign(f, { valueType: t.type, options: t.options });
      } else if (d.name === 'sensitive') f.sensitive = true;
      else if (d.name === 'required') f.required = true;
      else if (d.name === 'danger') f.danger = d.value === true ? 'Change with care.' : String(d.value);
      else if (d.name === 'example') f.example = d.value === true ? '' : String(d.value);
      else if (d.name === 'docs') {
        if (/^https?:\/\/\S+$/.test(String(d.value))) f.docs = String(d.value);
        else problems.push({ line: d.line, message: `${line.key}: @docs needs a https:// link` });
      }
    }
    // The example value must fit its own type (catches typos in the example).
    const bad = line.value !== '' ? checkType(f, line.value) : null;
    if (bad) problems.push({ line: lineNo, message: `the example value doesn't fit: ${bad}` });
    f.type = uiType(f);
    if (!fields[line.key]) {
      fields[line.key] = f;
      current.keys.push(line.key);
    }
    reset();
    return undefined;
  });
  return { supported: true, problems, sections: sections.filter((x) => x.keys.length), fields };
}

/** Type for a key that's in .env but NOT documented in .env.example. */
function fieldForUnknown(key, value, { owner = 'the app' } = {}) {
  const sensitive = SECRET_RE.test(key);
  return {
    key,
    section: 'Not in .env.example',
    description: `This setting is in the live .env but not documented in .env.example — ${owner} may not use it any more, or it's new and the example wasn't updated.`,
    note: '',
    example: '',
    valueType: 'string',
    options: null,
    sensitive,
    required: false,
    danger: null,
    docs: null,
    type: sensitive ? 'secret' : 'text',
  };
}

/** Does a (non-empty) value fit the field's type? → problem text or null. */
function checkType(field, value) {
  switch (field.valueType) {
    case 'boolean':
      return value === 'true' || value === 'false' ? null : 'must be true or false';
    case 'number':
      return /^-?\d+(\.\d+)?$/.test(value) ? null : 'must be a number';
    case 'port':
      return /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 65535 ? null : 'must be a port number (1–65535)';
    case 'url':
      try {
        const u = new URL(value);
        return /^[a-z][a-z0-9+.-]*:$/.test(u.protocol) ? null : 'must be a full address (scheme://…)';
      } catch {
        return 'must be a full address (e.g. https://example.com)';
      }
    case 'email':
      return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value) ? null : 'must be an email address';
    case 'enum':
      return field.options.includes(value) ? null : `must be one of: ${field.options.join(', ')}`;
    default:
      return null;
  }
}

/**
 * Check a value against its field. Returns an error message or null.
 * Empty = "not set" (the app's built-in default) — refused only for @required.
 */
function validate(field, value) {
  const problem = envFile.invalid(field.key, value);
  if (problem) return problem;
  if (value === '') return field.required ? `${field.key} is required — it can't be empty` : null;
  const bad = checkType(field, value);
  return bad ? `${field.key} ${bad}` : null;
}

module.exports = { build, fieldForUnknown, validate, SECRET_RE, HEADER_RE };
