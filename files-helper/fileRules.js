/**
 * =============================================================================
 * files-helper/fileRules.js — What the Files app may read, change and remove
 * =============================================================================
 * Shared by the root file helper (helper.js) and Behemoth's in-process
 * mode (local development). Every path is checked AFTER resolving symlinks
 * (realpath), so a link can't be used to reach something that's blocked.
 *
 * NEVER READ (private keys and password hashes — not even IT needs these in
 * a browser):
 *   /etc/shadow, /etc/gshadow (+ backups), SSH host private keys, SSH user
 *   private keys (~/.ssh/id_*, not the .pub), Let's Encrypt private keys,
 *   GnuPG keyrings, and the root-only "Behemoth server actions" 2FA secret
 *   (/etc/behemoth/ops-totp — readable here would defeat the ops helper's
 *   second lock).
 *
 * NEVER CHANGED (read-only in the Files app):
 *   - everything above
 *   - system areas where an edit from a browser can only break the server:
 *     /proc /sys /dev /run /boot /usr /bin /sbin /lib* /snap
 *   - account + sudo files: /etc/passwd /etc/group /etc/sudoers, /etc/sudoers.d/
 *   - Behemoth's own server/.env (use the Environment Manager — it backs up,
 *     checks and rolls back)
 *   - Behemoth's Recycle Bin folder (use the Recycle Bin view)
 *   - the installed root helpers themselves (/opt/behemoth-files,
 *     /opt/behemoth-ops), Behemoth's releases (/opt/behemoth — root runs
 *     their deploy.sh) and Behemoth's root settings (/etc/behemoth)
 *   - SECURITY: every place where a file gets RUN AS ROOT by itself — cron
 *     (/etc/cron*, /var/spool/cron), systemd units, init scripts, login /
 *     shell start-up files, PAM, the dynamic loader's preload / config,
 *     logrotate (its postrotate scripts run as root), apt, udev, modprobe,
 *     polkit, root's SSH keys and sshd's config — and every deploy script
 *     on the root allow-list (protectedFiles()). The file helper runs as
 *     root; if Behemoth's own (unprivileged) process were ever taken over,
 *     writing one of these would turn that into root on the server and walk
 *     around the ops helper's server-code lock. Edit them over SSH.
 * NEVER SET: the setuid / setgid bits (chmod refuses them, and a write keeps
 *   a file's other permission bits but drops those two) — a root-owned
 *   setuid program is root for whoever runs it.
 *
 * NEVER DELETED / RENAMED (can still be edited inside):
 *   "/", every top-level folder (/etc, /home, /var…), every home folder,
 *   /var/lib, /var/log, /var/www, Behemoth's install folder and its server/,
 *   client/ and .git.
 * =============================================================================
 */

const path = require('node:path');

const DENY_READ = [
  /^\/etc\/g?shadow-?$/,
  /^\/etc\/ssh\/ssh_host_[^/]*_key$/,
  /\/\.ssh\/id_(?![^/]*\.pub$)[^/]+$/,
  /^\/etc\/letsencrypt\/(live|archive)\/[^/]+\/privkey[^/]*\.pem$/,
  /\/\.gnupg(\/|$)/,
  /^\/etc\/behemoth\/ops-totp$/,
];

const READ_ONLY_TREES = [
  '/proc', '/sys', '/dev', '/run', '/boot', '/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32', '/snap',
  '/etc/sudoers.d', '/opt/behemoth-files', '/opt/behemoth-ops', '/opt/behemoth', '/etc/behemoth', '/etc/behemoth-agent',
  // Run as root by themselves (see the header).
  '/etc/cron.d', '/etc/cron.hourly', '/etc/cron.daily', '/etc/cron.weekly', '/etc/cron.monthly', '/var/spool/cron',
  '/etc/systemd', '/etc/init.d', '/etc/rc0.d', '/etc/rc1.d', '/etc/rc2.d', '/etc/rc3.d', '/etc/rc4.d', '/etc/rc5.d', '/etc/rc6.d', '/etc/rcS.d',
  '/etc/profile.d', '/etc/pam.d', '/etc/security', '/etc/ld.so.conf.d', '/etc/logrotate.d', '/etc/update-motd.d',
  '/etc/apt', '/etc/udev', '/etc/modprobe.d', '/etc/modules-load.d', '/etc/polkit-1', '/etc/sudo.conf.d',
  '/root/.ssh',
];
const READ_ONLY_FILES = [
  '/etc/passwd', '/etc/group', '/etc/sudoers', '/etc/shadow', '/etc/gshadow', '/etc/sudo.conf',
  '/etc/crontab', '/etc/anacrontab', '/etc/ld.so.preload', '/etc/ld.so.conf', '/etc/environment', '/etc/profile', '/etc/bash.bashrc',
  '/etc/rc.local', '/etc/ssh/sshd_config', '/etc/logrotate.conf', '/etc/modules',
  '/root/.bashrc', '/root/.profile', '/root/.bash_profile', '/root/.bash_login', '/root/.bash_logout',
];
// sshd_config.d/ too (any file in it is part of sshd's config).
const READ_ONLY_RE = [/^\/etc\/ssh\/sshd_config\.d(\/|$)/];

const under = (p, root) => p === root || p.startsWith(`${root}/`);

/**
 * Build the rule checker for this server.
 * @param {{ installRoot: string, trashDir: string }} opts
 *   installRoot  Behemoth's install folder (client/, server/, helpers…)
 */
function createRules({ installRoot, trashDir, protectedFiles = () => new Set() }) {
  const readOnlyFiles = new Set([...READ_ONLY_FILES, path.join(installRoot, 'server', '.env')]);
  const readOnlyTrees = [...READ_ONLY_TREES, trashDir];
  const keep = new Set(['/', '/var/lib', '/var/log', '/var/www', installRoot, ...['server', 'client', '.git'].map((d) => path.join(installRoot, d))]);

  /** Why this (resolved) path can't be read, or null. */
  function readBlocked(p) {
    return DENY_READ.some((re) => re.test(p)) ? 'Private keys, password files and server secrets are never shown in Behemoth.' : null;
  }

  /** Why this (resolved) path can't be created / changed, or null. */
  function writeBlocked(p) {
    const r = readBlocked(p);
    if (r) return r;
    if (readOnlyFiles.has(p)) {
      if (p.endsWith('/.env')) return "Change Behemoth's .env in the Environment Manager (it backs up, checks and rolls back).";
      return `${p} is read-only in Behemoth (account, sudo and start-up files — the server runs them as root). Edit it over SSH.`;
    }
    if (READ_ONLY_RE.some((re) => re.test(p))) return `${p} is read-only in Behemoth (sshd's configuration). Edit it over SSH.`;
    if (protectedFiles().has(p)) return `${p} is an approved deploy script — it is read-only in Behemoth so nobody can change what runs (edit it over SSH, then approve the config again).`;
    const tree = readOnlyTrees.find((t) => under(p, t));
    if (tree) return tree === trashDir ? 'Use the Recycle Bin view to restore or empty deleted items.' : `${tree} is a system area — read-only in Behemoth.`;
    return null;
  }

  /** Why this (resolved) path can't be deleted / renamed / moved, or null. */
  function removeBlocked(p) {
    const w = writeBlocked(p);
    if (w) return w;
    const depth = p.split('/').filter(Boolean).length;
    if (depth <= 1 || keep.has(p) || /^\/home\/[^/]+$/.test(p) || p === '/root') return `${p} is an essential folder — it can't be deleted, renamed or moved.`;
    return null;
  }

  return { readBlocked, writeBlocked, removeBlocked };
}

/** A safe single file / folder name (no slashes, not "." / "..", ≤ 255 bytes). */
function badName(name) {
  const n = String(name ?? '');
  if (!n || n === '.' || n === '..') return 'Enter a name.';
  if (/[/\0]/.test(n)) return 'A name can\'t contain "/".';
  if (Buffer.byteLength(n) > 255) return 'That name is too long.';
  return null;
}

/** An absolute, normalised path (no NUL, no trailing slash except "/"). */
function cleanPath(p) {
  const s = String(p ?? '');
  if (!s.startsWith('/') || s.includes('\0')) return null;
  const n = path.posix.normalize(s);
  return n.length > 1 && n.endsWith('/') ? n.slice(0, -1) : n;
}

module.exports = { createRules, badName, cleanPath, DENY_READ };
