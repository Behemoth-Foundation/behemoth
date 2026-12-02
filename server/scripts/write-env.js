#!/usr/bin/env node
/**
 * =============================================================================
 * scripts/write-env.js — Write Behemoth's .env from .env.example + values
 * =============================================================================
 * Used by install.sh. Values arrive as JSON on STDIN — never as command-line
 * arguments, which other users on the server could read in `ps`:
 *
 *   echo '{"NODE_ENV":"production","BEHEMOTH_PORT":"5055"}' | node scripts/write-env.js /var/lib/behemoth/behemoth.env
 *
 * - The target doesn't exist yet → start from server/.env.example (every
 *   setting documented) and fill in the given values.
 * - The target exists → only the given keys change; everything else (and
 *   every comment) stays as it is. Keys not in the file are appended.
 * The file is written atomically with mode 0600 (envFile.writeAtomic).
 * Uses the Env Manager's own parser/writer (services/envFile.js), so quoting
 * follows the same rules everywhere.
 * =============================================================================
 */

const fs = require('node:fs');
const path = require('node:path');
const envFile = require('../src/services/envFile');

const target = process.argv[2];
if (!target) {
  console.error('Usage: <json on stdin> | node scripts/write-env.js <target .env>');
  process.exit(1);
}

let values;
try {
  values = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
} catch (err) {
  console.error(`write-env: the values on stdin aren't JSON: ${err.message}`);
  process.exit(1);
}

const start = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : fs.readFileSync(path.join(__dirname, '..', '.env.example'), 'utf8');
const doc = envFile.parse(start);
for (const [key, value] of Object.entries(values)) {
  if (!envFile.KEY_RE.test(key)) {
    console.error(`write-env: "${key}" isn't a valid setting name`);
    process.exit(1);
  }
  envFile.set(doc, key, String(value));
}
fs.mkdirSync(path.dirname(path.resolve(target)), { recursive: true });
envFile.writeAtomic(target, envFile.serialize(doc));
fs.chmodSync(target, 0o600);
console.log(`write-env: ${Object.keys(values).length} setting(s) written to ${target}`);
