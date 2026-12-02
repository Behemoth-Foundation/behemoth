/**
 * =============================================================================
 * backups/destinations.js — Where backups go ("file service connections")
 * =============================================================================
 * Each destination TYPE knows:
 *   fields       what the Backups app asks for (secret: true → SEALED)
 *   check(c)     validate + normalise (throws 400 with a plain message)
 *   repo(c)      → { url, env, obscure } for restic:
 *                  url      RESTIC_REPOSITORY
 *                  env      credentials as environment variables (never argv)
 *                  obscure  env names rclone needs "obscured" first (the
 *                           runner does it, ops-helper/backup.js)
 *
 * restic talks to S3-compatible storage and local folders itself. Everything
 * else goes through rclone's restic backend ("rclone:bhm:<path>"), with
 * rclone's whole config given as RCLONE_CONFIG_BHM_* variables — no config
 * file anywhere.
 *
 * Types:
 *   s3        any S3-compatible storage — AWS S3, Backblaze B2, Wasabi,
 *             DigitalOcean Spaces, Cloudflare R2, MinIO… (endpoint + bucket)
 *   sftp      an SSH server (password or private key)
 *   ftp       FTP over TLS (explicit or implicit); plain FTP only if asked
 *   webdav    Nextcloud / ownCloud / any WebDAV
 *   smb       a Windows share / NAS (SMB / CIFS)
 *   drive     Google Drive, OneDrive or Dropbox — paste the token from
 *             `rclone authorize "drive"` (or "onedrive" / "dropbox") run on
 *             any computer with a browser
 *   local     a folder on this server (another disk, a mounted NAS…)
 * Everything is ENCRYPTED by restic before it leaves the server — the
 * destination only ever sees encrypted chunks.
 * =============================================================================
 */

const httpError = (status, message) => Object.assign(new Error(message), { status });
const str = (v, max = 500) => String(v ?? '').trim().slice(0, max);

/** A path inside the destination: no "..", no leading slash for remotes. */
function subPath(v, label = 'Folder') {
  const s = str(v, 400).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (s.split('/').some((p) => p === '..')) throw httpError(400, `${label}: no ".." in the path.`);
  return s || 'behemoth-backups';
}
const host = (v, label = 'Server') => {
  const s = str(v, 253);
  if (!/^[a-z0-9.-]+$|^\[[0-9a-f:]+\]$/i.test(s)) throw httpError(400, `${label}: a host name or IP address.`);
  return s;
};
const port = (v, d) => {
  const n = Number(v || d);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw httpError(400, 'Port: 1–65535.');
  return n;
};
// rclone's restic backend: the whole remote from env vars.
const rclone = (type, conf, remotePath, obscure = []) => ({
  url: `rclone:bhm:${remotePath}`,
  env: Object.fromEntries(Object.entries({ type, ...conf }).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => [`RCLONE_CONFIG_BHM_${k.toUpperCase()}`, String(v)])),
  obscure: obscure.map((k) => `RCLONE_CONFIG_BHM_${k.toUpperCase()}`),
});

const S3_PRESETS = {
  aws: { label: 'Amazon S3', endpoint: 's3.amazonaws.com' },
  b2: { label: 'Backblaze B2', endpoint: 's3.us-west-004.backblazeb2.com' },
  wasabi: { label: 'Wasabi', endpoint: 's3.wasabisys.com' },
  spaces: { label: 'DigitalOcean Spaces', endpoint: 'nyc3.digitaloceanspaces.com' },
  r2: { label: 'Cloudflare R2', endpoint: '<account id>.r2.cloudflarestorage.com' },
  other: { label: 'Other S3-compatible (MinIO…)', endpoint: '' },
};

const TYPES = {
  s3: {
    label: 'S3-compatible storage',
    hint: 'AWS S3, Backblaze B2, Wasabi, DigitalOcean Spaces, Cloudflare R2, MinIO…',
    presets: S3_PRESETS,
    fields: [
      { key: 'endpoint', label: 'Endpoint', placeholder: 's3.us-west-004.backblazeb2.com' },
      { key: 'bucket', label: 'Bucket' },
      { key: 'path', label: 'Folder in the bucket', placeholder: 'behemoth-backups' },
      { key: 'region', label: 'Region (if your provider needs one)', placeholder: 'us-east-1' },
      { key: 'accessKey', label: 'Access key ID' },
      { key: 'secretKey', label: 'Secret access key', secret: true },
    ],
    check(c) {
      const endpoint = str(c.endpoint, 253).replace(/^https?:\/\//, '').replace(/\/+$/, '');
      if (!/^[a-z0-9.-]+(:\d+)?$/i.test(endpoint)) throw httpError(400, 'Endpoint: a host name like s3.us-west-004.backblazeb2.com.');
      const bucket = str(c.bucket, 63);
      if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) throw httpError(400, 'Bucket: 3–63 lowercase letters, digits, dots or dashes.');
      if (!str(c.accessKey) || !str(c.secretKey)) throw httpError(400, 'The access key ID and secret are needed.');
      return { endpoint, bucket, path: subPath(c.path), region: str(c.region, 40), accessKey: str(c.accessKey, 200), secretKey: str(c.secretKey, 200) };
    },
    repo: (c) => ({ url: `s3:https://${c.endpoint}/${c.bucket}/${c.path}`, env: { AWS_ACCESS_KEY_ID: c.accessKey, AWS_SECRET_ACCESS_KEY: c.secretKey, ...(c.region ? { AWS_DEFAULT_REGION: c.region } : {}) }, obscure: [] }),
    describe: (c) => `${c.bucket}/${c.path} on ${c.endpoint}`,
  },

  sftp: {
    label: 'SFTP (SSH server)',
    hint: 'Any server you can SSH into — a NAS, another VPS, a storage box.',
    fields: [
      { key: 'host', label: 'Server' },
      { key: 'port', label: 'Port', placeholder: '22' },
      { key: 'user', label: 'User name' },
      { key: 'password', label: 'Password (or use a key below)', secret: true },
      { key: 'key', label: 'Private key (PEM — instead of a password)', secret: true, multiline: true },
      { key: 'path', label: 'Folder', placeholder: 'backups/behemoth' },
    ],
    check(c) {
      const out = { host: host(c.host), port: port(c.port, 22), user: str(c.user, 64), password: str(c.password, 200), key: String(c.key || '').trim(), path: subPath(c.path) };
      if (!out.user) throw httpError(400, 'User name: needed.');
      if (!out.password && !out.key) throw httpError(400, 'A password or a private key is needed.');
      if (out.key && !/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(out.key)) throw httpError(400, 'Private key: the PEM text, starting with -----BEGIN … PRIVATE KEY-----.');
      return out;
    },
    // key_pem wants the newlines as "\n" in one line.
    repo: (c) => rclone('sftp', { host: c.host, port: c.port, user: c.user, pass: c.password || undefined, key_pem: c.key ? c.key.replace(/\r?\n/g, '\\n') : undefined, shell_type: 'unix' }, c.path, c.password ? ['pass'] : []),
    describe: (c) => `${c.user}@${c.host}:${c.path}`,
  },

  ftp: {
    label: 'FTP / FTPS',
    hint: 'FTP with TLS (FTPS). Plain FTP sends the password unencrypted — only on a private network.',
    fields: [
      { key: 'host', label: 'Server' },
      { key: 'port', label: 'Port', placeholder: '21' },
      { key: 'user', label: 'User name' },
      { key: 'password', label: 'Password', secret: true },
      { key: 'tls', label: 'Security', type: 'select', options: [['explicit', 'FTPS — explicit TLS (port 21)'], ['implicit', 'FTPS — implicit TLS (port 990)'], ['none', 'Plain FTP — NOT encrypted']] },
      { key: 'path', label: 'Folder', placeholder: 'backups/behemoth' },
    ],
    check(c) {
      const tls = ['explicit', 'implicit', 'none'].includes(c.tls) ? c.tls : 'explicit';
      const out = { host: host(c.host), port: port(c.port, tls === 'implicit' ? 990 : 21), user: str(c.user, 64), password: str(c.password, 200), tls, path: subPath(c.path) };
      if (!out.user || !out.password) throw httpError(400, 'User name and password: needed.');
      return out;
    },
    repo: (c) => rclone('ftp', { host: c.host, port: c.port, user: c.user, pass: c.password, explicit_tls: c.tls === 'explicit' ? 'true' : undefined, tls: c.tls === 'implicit' ? 'true' : undefined }, c.path, ['pass']),
    describe: (c) => `${c.tls === 'none' ? 'ftp' : 'ftps'}://${c.user}@${c.host}/${c.path}`,
  },

  webdav: {
    label: 'WebDAV (Nextcloud, ownCloud…)',
    hint: 'Nextcloud: https://cloud.example.com/remote.php/dav/files/<user> — use an app password.',
    fields: [
      { key: 'url', label: 'WebDAV URL', placeholder: 'https://cloud.example.com/remote.php/dav/files/alice' },
      { key: 'vendor', label: 'Server', type: 'select', options: [['nextcloud', 'Nextcloud'], ['owncloud', 'ownCloud'], ['other', 'Other WebDAV']] },
      { key: 'user', label: 'User name' },
      { key: 'password', label: 'Password / app password', secret: true },
      { key: 'path', label: 'Folder', placeholder: 'behemoth-backups' },
    ],
    check(c) {
      let u;
      try {
        u = new URL(str(c.url, 1000));
      } catch {
        throw httpError(400, 'WebDAV URL: a full https:// address.');
      }
      if (u.protocol !== 'https:' && u.protocol !== 'http:') throw httpError(400, 'WebDAV URL: https:// (or http:// on a private network).');
      return { url: u.href.replace(/\/+$/, ''), vendor: ['nextcloud', 'owncloud', 'other'].includes(c.vendor) ? c.vendor : 'other', user: str(c.user, 100), password: str(c.password, 200), path: subPath(c.path) };
    },
    repo: (c) => rclone('webdav', { url: c.url, vendor: c.vendor, user: c.user, pass: c.password || undefined }, c.path, c.password ? ['pass'] : []),
    describe: (c) => `${c.url}/${c.path}`,
  },

  smb: {
    label: 'Windows share / NAS (SMB)',
    hint: 'A shared folder on Windows, a Synology / QNAP NAS or Samba.',
    fields: [
      { key: 'host', label: 'Server' },
      { key: 'share', label: 'Share name', placeholder: 'backups' },
      { key: 'user', label: 'User name' },
      { key: 'password', label: 'Password', secret: true },
      { key: 'domain', label: 'Domain (optional)', placeholder: 'WORKGROUP' },
      { key: 'path', label: 'Folder in the share', placeholder: 'behemoth' },
    ],
    check(c) {
      const share = str(c.share, 80);
      if (!/^[^/\\:*?"<>|]+$/.test(share)) throw httpError(400, 'Share name: the shared folder\'s name.');
      return { host: host(c.host), share, user: str(c.user, 100), password: str(c.password, 200), domain: str(c.domain, 64), path: subPath(c.path) };
    },
    repo: (c) => rclone('smb', { host: c.host, user: c.user, pass: c.password || undefined, domain: c.domain || undefined }, `${c.share}/${c.path}`, c.password ? ['pass'] : []),
    describe: (c) => `\\\\${c.host}\\${c.share}\\${c.path}`,
  },

  drive: {
    label: 'Google Drive / OneDrive / Dropbox',
    hint: 'On any computer with a browser, run: rclone authorize "drive" (or "onedrive" / "dropbox"), sign in, and paste the token it prints here.',
    fields: [
      { key: 'provider', label: 'Service', type: 'select', options: [['drive', 'Google Drive'], ['onedrive', 'OneDrive'], ['dropbox', 'Dropbox']] },
      { key: 'token', label: 'Token (the {"access_token":…} text)', secret: true, multiline: true },
      { key: 'driveId', label: 'OneDrive: drive ID (rclone shows it)', placeholder: 'only for OneDrive' },
      { key: 'path', label: 'Folder', placeholder: 'Behemoth backups' },
    ],
    check(c) {
      const provider = ['drive', 'onedrive', 'dropbox'].includes(c.provider) ? c.provider : 'drive';
      const token = String(c.token || '').trim();
      try {
        if (!JSON.parse(token).access_token) throw new Error();
      } catch {
        throw httpError(400, 'Token: paste the whole {"access_token": …} text from rclone authorize.');
      }
      if (provider === 'onedrive' && !str(c.driveId)) throw httpError(400, 'OneDrive needs its drive ID (rclone config shows it).');
      return { provider, token, driveId: str(c.driveId, 100), path: subPath(c.path) };
    },
    repo: (c) => rclone(c.provider, { token: c.token, ...(c.provider === 'onedrive' ? { drive_id: c.driveId, drive_type: 'personal' } : {}) }, c.path),
    describe: (c) => `${{ drive: 'Google Drive', onedrive: 'OneDrive', dropbox: 'Dropbox' }[c.provider]}: ${c.path}`,
  },

  local: {
    label: 'A folder on this server',
    hint: 'Another disk or a mounted network drive. Not a real off-site backup on its own. Behemoth’s user (behemoth) must be able to write the folder.',
    fields: [{ key: 'path', label: 'Folder (absolute path)', placeholder: '/mnt/backup-disk/behemoth' }],
    check(c) {
      const p = str(c.path, 500);
      if (!p.startsWith('/') || p.split('/').includes('..')) throw httpError(400, 'Folder: an absolute path like /mnt/backup-disk/behemoth.');
      return { path: p.replace(/\/+$/, '') };
    },
    repo: (c) => ({ url: c.path, env: {}, obscure: [] }),
    describe: (c) => c.path,
  },
};

/** Which fields are secret for a type (+ the ones every type seals). */
const secretKeys = (type) => new Set(TYPES[type].fields.filter((f) => f.secret).map((f) => f.key));

module.exports = { TYPES, S3_PRESETS, secretKeys };
