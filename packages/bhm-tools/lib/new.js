/**
 * =============================================================================
 * lib/new.js — `bhm new <folder> [--id com.example.app] [--name "My App"]`
 * =============================================================================
 * Copies the starter (template/: Vite + React, pinned versions, bhm.json,
 * the SDK + UI kit wired in, a Components tab showing the whole UI kit)
 * into a NEW folder, filling in the id and name.
 * =============================================================================
 */

const fs = require('node:fs');
const path = require('node:path');

const TEMPLATE = path.join(__dirname, '..', 'template');

function scaffold({ dir, id, name }) {
  const target = path.resolve(dir);
  if (fs.existsSync(target) && fs.readdirSync(target).length) throw new Error(`${target} isn't empty.`);
  const base = path.basename(target).toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '') || 'app';
  const appId = id || `com.example.${base}`;
  if (!/^[a-z][a-z0-9-]{0,62}(\.[a-z0-9][a-z0-9-]{0,62}){1,5}$/.test(appId)) throw new Error('--id is reverse-DNS, lower case — like com.example.weather.');
  const appName = String(name || base.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())).slice(0, 40);
  const fill = (s) => s.replaceAll('__ID__', appId).replaceAll('__NAME__', appName).replaceAll('__SLUG__', base);
  const copy = (from, to) => {
    fs.mkdirSync(to, { recursive: true });
    for (const e of fs.readdirSync(from, { withFileTypes: true })) {
      const src = path.join(from, e.name);
      // "gitignore" → ".gitignore" (npm drops dot-files from packages)
      const dst = path.join(to, e.name === 'gitignore' ? '.gitignore' : e.name);
      if (e.isDirectory()) copy(src, dst);
      else if (/\.(svg|png|webp|jpg)$/i.test(e.name)) fs.copyFileSync(src, dst);
      else fs.writeFileSync(dst, fill(fs.readFileSync(src, 'utf8')));
    }
  };
  copy(TEMPLATE, target);
  return { dir: target, id: appId, name: appName };
}

module.exports = { scaffold };
