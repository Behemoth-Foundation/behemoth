/**
 * =============================================================================
 * lib/api.js — Talking to Behemoth API
 * =============================================================================
 *   const data = await api.get('/system/about');
 *   await api.post('/env/apply', { changes });
 *
 * - Always sends the session cookie (same origin) and JSON.
 * - 401 → calls the onSignedOut handler (App shows the login screen).
 * - 403 { code: 'STEP_UP_REQUIRED' } → asks the step-up handler for a 2FA
 *   code (the pop-up in components/StepUpDialog), then repeats the request
 *   ONCE. Cancel → the call fails with "Cancelled".
 * - Any other error throws an Error whose message is the server's text.
 * =============================================================================
 */

let onSignedOut = () => {};
let requestStepUp = async () => false;

/** App wires these up once. */
export function setApiHandlers(handlers) {
  if (handlers.onSignedOut) onSignedOut = handlers.onSignedOut;
  if (handlers.requestStepUp) requestStepUp = handlers.requestStepUp;
}

/**
 * opts.background = true for requests the GUI makes on its own (auto-refresh
 * timers): they don't count as activity, so an unattended screen still signs
 * out after the idle timeout (server: middleware/auth.js).
 */
async function request(method, path, body, { retried = false, quiet401 = false, background = false } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (background) headers['X-Behemoth-Background'] = '1';
  const res = await fetch(`/api${path}`, {
    method,
    credentials: 'same-origin',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (res.ok) return data;

  if (res.status === 401 && !quiet401 && data?.code === 'UNAUTHENTICATED') onSignedOut(data?.error);
  if (res.status === 403 && data?.code === 'STEP_UP_REQUIRED' && !retried) {
    const confirmed = await requestStepUp();
    if (confirmed) return request(method, path, body, { retried: true, background });
    throw Object.assign(new Error('Cancelled'), { status: 403, cancelled: true });
  }
  const err = new Error(data?.error || `Request failed (${res.status})`);
  err.status = res.status;
  err.code = data?.code;
  err.data = data; // the whole answer (e.g. Vessels' `risky` reasons)
  throw err;
}

/**
 * Ask for a fresh 2FA code (the StepUpDialog) — for requests that don't go
 * through `api` (the Files app's uploads use XHR for their progress bar).
 * Resolves true when a code was accepted.
 */
export const askStepUp = () => requestStepUp();

export const api = {
  get: (path, opts) => request('GET', path, undefined, opts),
  post: (path, body = {}, opts) => request('POST', path, body, opts),
  put: (path, body = {}, opts) => request('PUT', path, body, opts),
  patch: (path, body = {}, opts) => request('PATCH', path, body, opts),
  del: (path, opts) => request('DELETE', path, undefined, opts),
};
