/**
 * apps/env/envTypes.js — The same "is this a secret?" rule as the server
 * (server/src/services/envSchema.js SECRET_RE), for settings added in
 * the window that the server hasn't seen yet. Keep the two in sync.
 */
const SECRET_RE = /(SECRET|PASSWORD|PASSWD|TOKEN|API_KEY|_KEY$|_KEY_|PRIVATE|CREDENTIAL|SERVICE_ACCOUNT|MONGODB_URI|_URI_USER)/;

export const isSecretName = (key) => SECRET_RE.test(key);

// Who reads each .env (for the texts in the Env Manager windows).
export const TARGET_NAME = { behemoth: 'Behemoth' };
// .env files whose app is BEHEMOTH ITSELF: applying restarts this very
// server, so the window reconnects afterwards (EnvManager.jsx header).
export const SELF_TARGETS = new Set(['behemoth']);
export const DEFAULT_TARGET = 'behemoth';
