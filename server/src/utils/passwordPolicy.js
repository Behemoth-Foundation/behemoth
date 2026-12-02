/**
 * =============================================================================
 * utils/passwordPolicy.js — What counts as a SECURE password (Behemoth accounts)
 * =============================================================================
 * The common conventions (NIST SP 800-63B + the usual complexity rules):
 *   1. at least 12 characters (128 max)
 *   2. a lowercase letter            3. an uppercase letter
 *   4. a number                      5. a symbol (! ? # $ % … or a space)
 *   6. not a common / easily guessed password, and no common word in it
 *      ("password", "qwerty", "123456", "behemoth", "admin", …)
 *   7. no part of your username, email or name
 *   8. no runs: the same character 3+ times ("aaa") or 4+ in a row ("1234", "abcd")
 * (and it must be different from the current password — checked by the
 * route, which knows the old one).
 *
 * check() also gives a 0–1 STRENGTH for the meter: the share of rules met,
 * plus a bonus for extra length (16+ characters is "Very strong").
 *
 * install.sh / the setup wizard use the same rules for the first admin.
 * =============================================================================
 */

const MIN_LENGTH = 12;
const MAX_LENGTH = 128;

/** Passwords (and words inside them) that are always guessed first. */
const COMMON_WORDS = [
  'password', 'passw0rd', 'p@ssword', 'letmein', 'welcome', 'qwerty', 'asdf', 'zxcv', 'admin', 'login',
  'iloveyou', 'monkey', 'dragon', 'football', 'baseball', 'sunshine', 'princess', 'master', 'shadow',
  'superman', 'trustno1', 'abc123', '123456', '111111', '000000', '654321', '121212', 'changeme',
  'secret', 'default', 'summer', 'winter', 'spring', 'autumn', 'dashboard', 'behemoth', 'console',
  'server', 'root', 'company', 'office', 'employee',
];

/** Any 4 characters in a row on these strips count as a sequence. */
const SEQUENCES = ['abcdefghijklmnopqrstuvwxyz', '01234567890', 'qwertyuiop', 'asdfghjkl', 'zxcvbnm'];

/** "aaa" — the same character 3+ times in a row. */
function hasRepeat(pw) {
  return /(.)\1\1/.test(pw);
}

/** "1234", "abcd", "qwer" (or backwards) — 4+ characters in a row on a strip. */
function hasSequence(pw) {
  const s = pw.toLowerCase();
  for (let i = 0; i + 4 <= s.length; i += 1) {
    const chunk = s.slice(i, i + 4);
    const back = [...chunk].reverse().join('');
    if (SEQUENCES.some((seq) => seq.includes(chunk) || seq.includes(back))) return true;
  }
  return false;
}

/** Leetspeak undone ("P@55w0rd" → "password") so substitutions don't slip past. */
function unLeet(s) {
  return s.toLowerCase().replace(/[@4]/g, 'a').replace(/3/g, 'e').replace(/[1!|]/g, 'i').replace(/0/g, 'o').replace(/[$5]/g, 's').replace(/7/g, 't');
}

/** Pieces of who you are that mustn't be in the password (3+ characters each). */
function personalParts({ username = '', email = '', displayName = '' } = {}) {
  const local = String(email).split('@')[0];
  return [username, local, ...String(displayName).split(/\s+/)]
    .map((p) => String(p || '').toLowerCase().trim())
    .filter((p) => p.length >= 3);
}

/**
 * Check a password against the rules.
 * @param {string} password
 * @param {{ username?: string, email?: string, displayName?: string }} [who]
 * @returns {{ ok: boolean, strength: number, label: string,
 *             checks: { id: string, label: string, ok: boolean }[], problems: string[] }}
 */
function check(password, who) {
  const pw = String(password || '');
  const lower = pw.toLowerCase();
  const plain = unLeet(pw);
  const parts = personalParts(who);

  const checks = [
    { id: 'length', label: `At least ${MIN_LENGTH} characters`, ok: pw.length >= MIN_LENGTH && pw.length <= MAX_LENGTH },
    { id: 'lower', label: 'A lowercase letter', ok: /[a-z]/.test(pw) },
    { id: 'upper', label: 'An uppercase letter', ok: /[A-Z]/.test(pw) },
    { id: 'number', label: 'A number', ok: /\d/.test(pw) },
    { id: 'symbol', label: 'A symbol (! ? # $ % & * …)', ok: /[^A-Za-z0-9]/.test(pw) },
    { id: 'common', label: 'No common words (password, qwerty, 123456 …)', ok: pw.length > 0 && !COMMON_WORDS.some((w) => lower.includes(w) || plain.includes(w)) },
    { id: 'personal', label: 'Not your name, username or email', ok: pw.length > 0 && !parts.some((p) => lower.includes(p) || plain.includes(p)) },
    { id: 'pattern', label: 'No runs like “aaa” or “1234”', ok: pw.length > 0 && !hasRepeat(pw) && !hasSequence(pw) },
  ];

  const met = checks.filter((c) => c.ok).length;
  const ok = met === checks.length;
  // Meter: rules met (80%) + length beyond the minimum (20%, full at 20 chars).
  const lengthBonus = Math.max(0, Math.min(1, (pw.length - MIN_LENGTH) / 8));
  const strength = pw.length === 0 ? 0 : Math.min(1, (met / checks.length) * 0.8 + (ok ? lengthBonus * 0.2 : 0));
  let label = 'Too weak';
  if (ok) label = pw.length >= 16 ? 'Very strong' : 'Strong';
  else if (met >= checks.length - 2) label = 'Almost there';
  else if (met >= checks.length / 2) label = 'Weak';

  return { ok, strength, label, checks, problems: checks.filter((c) => !c.ok).map((c) => c.label) };
}

module.exports = { check, MIN_LENGTH, MAX_LENGTH };
