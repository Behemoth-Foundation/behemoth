/**
 * =============================================================================
 * notify/channels.js — How a notification reaches people (one sender per type)
 * =============================================================================
 * Each channel TYPE has:
 *   fields   what the Settings app asks for — { key, label, secret?, …}.
 *            secret: true → stored SEALED (utils/secretBox), never sent back
 *            to the browser (only "set"), never logged.
 *   check(c) validate + normalise a config (throws 400 with a plain message)
 *   send(c, msg)  deliver one message → { ok, status?, error? } (never throws)
 *
 * A message is { event, title, text, severity, at, link? } — built by
 * notify/index.js. Every sender uses Node's own fetch (no SDKs); email uses
 * nodemailer (no dependencies of its own), loaded only when an email goes out.
 *
 * Types — the most used ways teams get alerts:
 *   email     SMTP (Gmail, Microsoft 365, Amazon SES, Postmark, Mailgun…)
 *   slack     Slack incoming webhook
 *   teams     Microsoft Teams "Workflows" webhook (an Adaptive Card)
 *   discord   Discord webhook
 *   telegram  Telegram bot + chat id
 *   ntfy      ntfy topic (ntfy.sh or self-hosted) — phone push, free
 *   pushover  Pushover (app key + user key)
 *   sms       Twilio SMS
 *   webhook   any URL, signed the Standard Webhooks way (maintenance/webhooks.js
 *             sign(): webhook-id / -timestamp / -signature) — for your own tools
 *
 * PERSONAL channels (made by a non-admin for themselves) may only be email,
 * ntfy, pushover or telegram, and their addresses must be public https —
 * a non-admin must not be able to make Behemoth call something on the
 * server's private network (personalSafe()).
 * =============================================================================
 */

const crypto = require('node:crypto');
const dns = require('node:dns').promises;
const net = require('node:net');

const httpError = (status, message) => Object.assign(new Error(message), { status });
const TIMEOUT_MS = 10_000;
const SEV_EMOJI = { critical: '🔴', high: '🟠', medium: '🟡', low: '🔵', info: '⚪' };

// -----------------------------------------------------------------------------
// Small helpers
// -----------------------------------------------------------------------------
const str = (v, max = 500) => String(v ?? '').trim().slice(0, max);

function url(v, label, { hosts } = {}) {
  const s = str(v, 2000);
  let u;
  try {
    u = new URL(s);
  } catch {
    throw httpError(400, `${label}: a full address starting with https://.`);
  }
  if (!['https:', 'http:'].includes(u.protocol)) throw httpError(400, `${label}: https:// (or http:// for a private address).`);
  if (hosts && !hosts.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`))) throw httpError(400, `${label}: that doesn't look like a ${hosts[0]} address.`);
  return u.href;
}

/** One fetch with a time limit → { ok, status, error } (the body is only read on failure, briefly). */
async function post(target, { headers = {}, body, method = 'POST' } = {}) {
  try {
    const res = await fetch(target, { method, headers: { 'User-Agent': 'Behemoth-Notify/1.0', ...headers }, body, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (res.status >= 200 && res.status < 300) {
      await res.body?.cancel().catch(() => {});
      return { ok: true, status: res.status };
    }
    const why = (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 160);
    return { ok: false, status: res.status, error: `HTTP ${res.status}${why ? ` — ${why}` : ''}` };
  } catch (err) {
    return { ok: false, status: null, error: err.name === 'TimeoutError' ? `no answer within ${TIMEOUT_MS / 1000} s` : String(err.cause?.code || err.message).slice(0, 160) };
  }
}

const json = (obj) => ({ headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj) });
const form = (obj) => ({ headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(obj).toString() });

/** "🟠 [high] Shop is DOWN" + the text — plain text for chat channels. */
const plain = (m) => `${SEV_EMOJI[m.severity] || ''} ${m.title}${m.text ? `\n${m.text}` : ''}${m.link ? `\n${m.link}` : ''}`.trim();

// -----------------------------------------------------------------------------
// The types
// -----------------------------------------------------------------------------
const TYPES = {
  email: {
    label: 'Email (SMTP)',
    personal: true,
    fields: [
      { key: 'to', label: 'Send to (comma list)', placeholder: 'ops@example.com' },
      { key: 'host', label: 'SMTP server', placeholder: 'smtp.example.com', adminOnly: true },
      { key: 'port', label: 'Port', placeholder: '587', adminOnly: true },
      { key: 'secure', label: 'TLS from the start (port 465)', type: 'boolean', adminOnly: true },
      { key: 'user', label: 'User name', adminOnly: true },
      { key: 'pass', label: 'Password / app password', secret: true, adminOnly: true },
      { key: 'from', label: 'From', placeholder: 'Behemoth <behemoth@example.com>', adminOnly: true },
    ],
    check(c, { personal } = {}) {
      const to = str(c.to, 1000)
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean);
      if (!to.length || to.some((x) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x))) throw httpError(400, 'Send to: one or more email addresses, comma separated.');
      if (to.length > 20) throw httpError(400, 'Send to: at most 20 addresses.');
      // A personal email channel sends through the SHARED server (Settings → the
      // admin's "Email server"), so it only needs the address.
      // No server of its own (empty host) → the shared one too.
      if (personal || !str(c.host, 200)) return { to: to.join(', ') };
      const host = str(c.host, 200);
      if (!/^[a-z0-9.-]+$/i.test(host)) throw httpError(400, 'SMTP server: a host name like smtp.example.com.');
      const port = Number(c.port || (c.secure ? 465 : 587));
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw httpError(400, 'Port: 1–65535 (587 or 465 usually).');
      return { to: to.join(', '), host, port, secure: Boolean(c.secure), user: str(c.user, 200), pass: c.pass, from: str(c.from, 200) || str(c.user, 200) };
    },
    async send(c, m, { smtp } = {}) {
      const server = c.host ? c : smtp;
      if (!server?.host) return { ok: false, error: 'no email server set up (Settings → Notifications → Email server)' };
      try {
        const nodemailer = require('nodemailer'); // loaded only when an email goes out
        // TLS is required — except to a mail relay on this server itself
        // (postfix on 127.0.0.1:25), where the message never crosses a network.
        const local = ['localhost', '127.0.0.1', '::1'].includes(server.host);
        const t = nodemailer.createTransport({ host: server.host, port: server.port, secure: server.secure, requireTLS: !server.secure && !local, ignoreTLS: local && !server.secure, auth: server.user ? { user: server.user, pass: server.pass } : undefined, connectionTimeout: TIMEOUT_MS, greetingTimeout: TIMEOUT_MS, socketTimeout: TIMEOUT_MS * 2 });
        await t.sendMail({ from: server.from || server.user, to: c.to, subject: `[Behemoth] ${m.title}`, text: `${m.title}\n\n${m.text || ''}${m.link ? `\n\n${m.link}` : ''}\n\n— ${m.severity} · ${new Date(m.at).toISOString()}` });
        return { ok: true };
      } catch (err) {
        return { ok: false, error: String(err.message).slice(0, 200) };
      }
    },
  },

  slack: {
    label: 'Slack',
    fields: [{ key: 'url', label: 'Incoming webhook URL', secret: true, placeholder: 'https://hooks.slack.com/services/…' }],
    check: (c) => ({ url: url(c.url, 'Webhook', { hosts: ['hooks.slack.com'] }) }),
    send: (c, m) => post(c.url, json({ text: plain(m) })),
  },

  teams: {
    label: 'Microsoft Teams',
    fields: [{ key: 'url', label: 'Workflows webhook URL', secret: true, placeholder: 'https://…logic.azure.com/… or …powerplatform.com/…' }],
    check: (c) => ({ url: url(c.url, 'Webhook') }),
    // Teams "Workflows" (Power Automate) webhooks take an Adaptive Card.
    send: (c, m) =>
      post(
        c.url,
        json({
          type: 'message',
          attachments: [
            {
              contentType: 'application/vnd.microsoft.card.adaptive',
              content: {
                type: 'AdaptiveCard',
                version: '1.4',
                $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
                body: [
                  { type: 'TextBlock', text: `${SEV_EMOJI[m.severity] || ''} ${m.title}`, weight: 'Bolder', wrap: true },
                  ...(m.text ? [{ type: 'TextBlock', text: m.text, wrap: true }] : []),
                ],
                ...(m.link ? { actions: [{ type: 'Action.OpenUrl', title: 'Open in Behemoth', url: m.link }] } : {}),
              },
            },
          ],
        }),
      ),
  },

  discord: {
    label: 'Discord',
    fields: [{ key: 'url', label: 'Webhook URL', secret: true, placeholder: 'https://discord.com/api/webhooks/…' }],
    check: (c) => ({ url: url(c.url, 'Webhook', { hosts: ['discord.com', 'discordapp.com'] }) }),
    send: (c, m) => post(c.url, json({ content: plain(m).slice(0, 1990), allowed_mentions: { parse: [] } })),
  },

  telegram: {
    label: 'Telegram',
    personal: true,
    fields: [
      { key: 'token', label: 'Bot token (from @BotFather)', secret: true },
      { key: 'chatId', label: 'Chat id', placeholder: '-1001234567890' },
    ],
    check(c) {
      const token = str(c.token, 200);
      if (!/^\d+:[A-Za-z0-9_-]{30,}$/.test(token)) throw httpError(400, 'Bot token: like 123456789:AA… (from @BotFather).');
      const chatId = str(c.chatId, 40);
      if (!/^-?\d+$|^@[A-Za-z0-9_]{5,}$/.test(chatId)) throw httpError(400, 'Chat id: a number (e.g. -1001234567890) or @channelname.');
      return { token, chatId };
    },
    send: (c, m) => post(`https://api.telegram.org/bot${c.token}/sendMessage`, json({ chat_id: c.chatId, text: plain(m).slice(0, 4000), disable_web_page_preview: true })),
  },

  ntfy: {
    label: 'ntfy (phone push)',
    personal: true,
    fields: [
      { key: 'url', label: 'Topic URL', placeholder: 'https://ntfy.sh/your-secret-topic-name' },
      { key: 'token', label: 'Access token (optional)', secret: true },
    ],
    check: (c) => ({ url: url(c.url, 'Topic URL'), token: c.token ? str(c.token, 200) : '' }),
    send(c, m) {
      const priority = { critical: '5', high: '4', medium: '3', low: '2', info: '2' }[m.severity] || '3';
      // Header values must be plain ASCII (HTTP headers).
      const ascii = (s) => String(s).replace(/[^\x20-\x7e]/g, '').slice(0, 200);
      return post(c.url, { headers: { Title: ascii(m.title), Priority: priority, Tags: ascii(m.severity), ...(m.link ? { Click: m.link } : {}), ...(c.token ? { Authorization: `Bearer ${c.token}` } : {}) }, body: `${m.text || m.title}` });
    },
  },

  pushover: {
    label: 'Pushover',
    personal: true,
    fields: [
      { key: 'appToken', label: 'Application API token', secret: true },
      { key: 'userKey', label: 'User / group key', secret: true },
    ],
    check(c) {
      const appToken = str(c.appToken, 60);
      const userKey = str(c.userKey, 60);
      if (!/^[A-Za-z0-9]{30}$/.test(appToken) || !/^[A-Za-z0-9]{30}$/.test(userKey)) throw httpError(400, 'Pushover keys are 30 letters / digits each.');
      return { appToken, userKey };
    },
    send: (c, m) =>
      post(
        'https://api.pushover.net/1/messages.json',
        form({ token: c.appToken, user: c.userKey, title: m.title.slice(0, 250), message: (m.text || m.title).slice(0, 1024), priority: { critical: '1', high: '1', medium: '0', low: '-1', info: '-1' }[m.severity] || '0', ...(m.link ? { url: m.link } : {}) }),
      ),
  },

  sms: {
    label: 'SMS (Twilio)',
    fields: [
      { key: 'accountSid', label: 'Account SID', placeholder: 'AC…' },
      { key: 'authToken', label: 'Auth token', secret: true },
      { key: 'from', label: 'From number', placeholder: '+15551234567' },
      { key: 'to', label: 'To numbers (comma list)', placeholder: '+15557654321' },
    ],
    check(c) {
      const accountSid = str(c.accountSid, 64);
      if (!/^AC[0-9a-f]{32}$/i.test(accountSid)) throw httpError(400, 'Account SID: AC followed by 32 characters.');
      const e164 = /^\+[1-9]\d{6,14}$/;
      const from = str(c.from, 20);
      const to = str(c.to, 400)
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean);
      if (!e164.test(from) || !to.length || to.some((x) => !e164.test(x))) throw httpError(400, 'Numbers in international form, e.g. +15551234567.');
      return { accountSid, authToken: str(c.authToken, 100), from, to: to.slice(0, 10).join(',') };
    },
    async send(c, m) {
      const auth = `Basic ${Buffer.from(`${c.accountSid}:${c.authToken}`).toString('base64')}`;
      const body = `${m.title}${m.text ? ` — ${m.text}` : ''}`.slice(0, 320);
      for (const to of c.to.split(',')) {
        const r = await post(`https://api.twilio.com/2010-04-01/Accounts/${c.accountSid}/Messages.json`, { headers: { Authorization: auth, ...form({}).headers }, body: new URLSearchParams({ To: to, From: c.from, Body: body }).toString() });
        if (!r.ok) return r;
      }
      return { ok: true };
    },
  },

  webhook: {
    label: 'Webhook (signed)',
    fields: [
      { key: 'url', label: 'URL', placeholder: 'https://example.com/hooks/behemoth' },
      { key: 'secret', label: 'Signing secret (empty = make one)', secret: true },
    ],
    check(c) {
      const secret = c.secret ? str(c.secret, 200) : require('../maintenance/webhooks').newSecret();
      if (!/^whsec_[A-Za-z0-9+/=]{32,}$/.test(secret)) throw httpError(400, 'Signing secret: whsec_… (or leave it empty to make one).');
      return { url: url(c.url, 'URL'), secret };
    },
    send(c, m) {
      const msgId = `msg_${crypto.randomBytes(16).toString('hex')}`;
      const ts = Math.floor(Date.now() / 1000);
      const body = JSON.stringify({ type: `notification.${m.event}`, timestamp: new Date(m.at).toISOString(), data: m });
      const sig = require('../maintenance/webhooks').sign(c.secret, msgId, ts, body);
      return post(c.url, { headers: { 'Content-Type': 'application/json', 'webhook-id': msgId, 'webhook-timestamp': String(ts), 'webhook-signature': sig }, body });
    },
  },
};

// -----------------------------------------------------------------------------
// Personal channels: public https only (no requests into the server's network)
// -----------------------------------------------------------------------------
const PRIVATE_V4 = [/^10\./, /^127\./, /^169\.254\./, /^172\.(1[6-9]|2\d|3[01])\./, /^192\.168\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, /^0\./];
function privateAddress(ip) {
  if (net.isIPv4(ip)) return PRIVATE_V4.some((re) => re.test(ip));
  const v = ip.toLowerCase();
  return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80') || v.startsWith('::ffff:') && privateAddress(v.slice(7));
}

/** A non-admin's channel: allowed type, https, and the host isn't on a private network. */
async function personalSafe(type, cfg) {
  if (!TYPES[type]?.personal) throw httpError(403, `Only ${Object.keys(TYPES).filter((t) => TYPES[t].personal).map((t) => TYPES[t].label).join(', ')} can be personal channels.`);
  if (!cfg.url) return;
  const u = new URL(cfg.url);
  if (u.protocol !== 'https:') throw httpError(400, 'Personal channels must use https://.');
  const addrs = await dns.lookup(u.hostname, { all: true }).catch(() => []);
  if (!addrs.length) throw httpError(400, `${u.hostname} doesn't resolve.`);
  if (addrs.some((a) => privateAddress(a.address))) throw httpError(400, `${u.hostname} is on a private network — personal channels must be public addresses.`);
}

module.exports = { TYPES, personalSafe, privateAddress, plain };
