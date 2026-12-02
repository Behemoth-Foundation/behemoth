#!/usr/bin/env node
/**
 * =============================================================================
 * scripts/create-admin.js — Create a Behemoth ADMIN account from the shell
 * =============================================================================
 * Behemoth has no built-in account: the FIRST admin is made here (install.sh
 * runs this for you; it also works by hand over SSH). Every other account is
 * then made by an admin in the Users app.
 *
 *   cd server && node scripts/create-admin.js <username> [--email you@example.com] [--name "Your Name"]
 *   cd server && node scripts/create-admin.js --setup-file /var/lib/behemoth/setup/answers.json
 *
 * --setup-file: the browser setup wizard's answers (install.sh --gui). The
 * admin there already chose a password and set up 2FA, so the account is
 * created READY (no temporary password). Exit 3 = that account already
 * exists (install.sh treats a re-run as done).
 *
 * It prints a TEMPORARY password once. At the first sign-in the person:
 *   1. enters the username + that temporary password,
 *   2. scans a QR code into an authenticator app (2FA is mandatory) and
 *      types its first code,
 *   3. chooses their own password (utils/passwordPolicy.js rules).
 *
 * Uses the same code as the Users app (services/consoleUsers.js create()),
 * so the same rules apply (username format, one account per username /
 * email). Reads server/.env like the server does (BEHEMOTH_MONGODB_URI).
 * The temporary password is only ever printed here — never logged.
 *
 * Exit codes: 0 created · 1 refused / failed (the reason is printed) ·
 *             3 already exists (--setup-file)
 * =============================================================================
 */

// config/env.js loads server/.env and refuses unsafe production settings,
// exactly like starting the server would.
const config = require('../src/config/env');
const db = require('../src/config/db');
const consoleUsers = require('../src/services/consoleUsers');

/** "--email x --name y" → { email: 'x', name: 'y' } (+ the first bare word = username). */
function parseArgs(argv) {
  const out = { username: '', email: '', name: '', setupFile: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--email') out.email = argv[++i] || '';
    else if (a === '--name') out.name = argv[++i] || '';
    else if (a === '--setup-file') out.setupFile = argv[++i] || '';
    else if (a === '-h' || a === '--help') out.help = true;
    else if (!out.username) out.username = a;
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || (!args.username && !args.setupFile)) {
    console.log('Usage: node scripts/create-admin.js <username> [--email you@example.com] [--name "Your Name"]');
    console.log('       node scripts/create-admin.js --setup-file <answers.json>');
    process.exit(args.help ? 0 : 1);
  }

  await db.connect();
  if (args.setupFile) {
    try {
      const answers = JSON.parse(require('node:fs').readFileSync(args.setupFile, 'utf8'));
      const user = await consoleUsers.createFromSetup(answers.admin || {}, 'setup wizard');
      console.log(`  Admin account "${user.username}" created (password + 2FA from the setup wizard).`);
    } catch (err) {
      if (err.code === 'EXISTS') {
        console.log(`create-admin: ${err.message} (nothing to do)`);
        process.exitCode = 3;
      } else throw err;
    } finally {
      await db.close();
    }
    return;
  }
  try {
    const { user, tempPassword } = await consoleUsers.create({ username: args.username, email: args.email, displayName: args.name, role: 'admin' }, 'create-admin.js');
    console.log('');
    console.log(`  Admin account "${user.username}" created.`);
    console.log('');
    console.log(`  Temporary password:  ${tempPassword}`);
    console.log('');
    console.log('  It is shown ONLY now. Sign in with it, scan the 2FA QR code into your');
    console.log('  authenticator app, then choose your own password.');
    console.log(`  Database: ${config.mongoUri.replace(/\/\/[^@/]*@/, '//***@')}`);
    console.log('');
  } finally {
    await db.close();
  }
}

main().catch((err) => {
  // Refusals from consoleUsers.create() carry a readable message.
  console.error(`create-admin: ${err.message}`);
  process.exit(1);
});
