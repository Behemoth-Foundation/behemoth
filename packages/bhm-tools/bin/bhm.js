#!/usr/bin/env node
/**
 * =============================================================================
 * bhm — make Behemoth custom apps (.bhm packages)
 * =============================================================================
 *   bhm new <folder> [--id com.example.app] [--name "My App"]   a starter app
 *   bhm keygen [--key file]           your developer key (once; keep it safe)
 *   bhm pack [folder] [--key file] [--unsigned] [--no-build] [--out file]
 *                                     build + check + zip + sign → <id>-<version>.bhm
 * Then: Behemoth → App Store → Install from file.
 * =============================================================================
 */

const { scaffold } = require('../lib/new');
const { pack } = require('../lib/pack');
const sign = require('../lib/sign');

const argv = process.argv.slice(2);
const cmd = argv[0];
const opt = {};
const pos = [];
for (let i = 1; i < argv.length; i += 1) {
  const a = argv[i];
  if (a.startsWith('--')) {
    const k = a.slice(2);
    if (['unsigned', 'no-build'].includes(k)) opt[k] = true;
    else opt[k] = argv[(i += 1)];
  } else pos.push(a);
}

function help() {
  console.log(`bhm — make Behemoth custom apps

  bhm new <folder> [--id com.example.app] [--name "My App"]
  bhm keygen [--key file]                 (default ~/.config/bhm/key.json)
  bhm pack [folder] [--key file] [--unsigned] [--no-build] [--out file]
`);
}

try {
  if (cmd === 'new') {
    if (!pos[0]) throw new Error('bhm new <folder>');
    const r = scaffold({ dir: pos[0], id: opt.id, name: opt.name });
    console.log(`Made ${r.name} (${r.id}) in ${r.dir}\n\n  cd ${pos[0]}\n  npm install\n  bhm pack\n`);
  } else if (cmd === 'keygen') {
    const r = sign.keygen(opt.key || undefined);
    console.log(`Your key ${r.keyId} is in ${r.file} (keep it safe and backed up — every update of your apps must be signed with it).`);
  } else if (cmd === 'pack') {
    const r = pack({ dir: pos[0] || process.cwd(), keyFile: opt.key, unsigned: Boolean(opt.unsigned), build: !opt['no-build'], out: opt.out, log: (m) => console.log(m) });
    console.log(`Packed ${r.id} ${r.version}: ${r.files} files, ${Math.round(r.bytes / 1024)} KB, ${r.signed ? `signed (key ${r.keyId})` : 'UNSIGNED'}\n  → ${r.file}`);
  } else {
    help();
    if (cmd && cmd !== 'help' && cmd !== '--help') process.exitCode = 1;
  }
} catch (err) {
  console.error(`bhm ${cmd}: ${err.message}`);
  process.exitCode = 1;
}
