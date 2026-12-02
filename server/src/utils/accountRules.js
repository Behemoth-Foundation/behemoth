/**
 * =============================================================================
 * utils/accountRules.js — What a username / email may look like
 * =============================================================================
 * Shared by services/consoleUsers.js (the Users app) and the setup wizard
 * (setup/setupServer.js, which runs before the database exists), so the
 * first admin follows exactly the same rules as every later account.
 * =============================================================================
 */

/** 3–50 characters, a–z 0–9 . _ - , starting with a letter or number. */
const NAME_RE = /^[a-z0-9][a-z0-9._-]{2,49}$/;
const NAME_HELP = 'Username: 3–50 characters, a–z 0–9 . _ - , starting with a letter or number.';

/** A plausible email (one @, a dot in the domain, no spaces). */
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

module.exports = { NAME_RE, NAME_HELP, EMAIL_RE };
