/**
 * =============================================================================
 * config/session.js — Behemoth login sessions (express-session + MongoDB)
 * =============================================================================
 * One cookie, "bhm.sid" (a distinctive name, so a site on a sibling domain
 * never overwrites it):
 *   httpOnly           JavaScript can't read it
 *   sameSite=strict    never sent from another site (CSRF protection, plus the
 *                      Origin check in middleware/originCheck.js)
 *   secure             HTTPS-only in production
 *
 * Strict on purpose — this is server access:
 *   - no "remember me"; signed out after BEHEMOTH_IDLE_MINUTES without activity
 *     ("rolling": every request extends it)
 *   - sessions live in their own "consoleSessions" collection
 * =============================================================================
 */

const session = require('express-session');
const { MongoStore } = require('connect-mongo');
const config = require('./env');
const db = require('./db');

/** Build the middleware (call after db.connect()). */
function createSessionMiddleware() {
  const idleMs = config.session.idleMinutes * 60 * 1000;
  const store = MongoStore.create({
    client: db.getClient(),
    collectionName: 'consoleSessions',
    ttl: config.session.idleMinutes * 60, // MongoDB's TTL index removes expired ones
    stringify: false,
    touchAfter: 0, // rolling idle timeout must really extend on every request
  });

  return session({
    name: config.session.cookieName,
    secret: config.session.secret,
    store,
    resave: false,
    saveUninitialized: false, // no cookie until someone actually signs in
    rolling: true,
    proxy: config.trustProxy > 0,
    cookie: {
      httpOnly: true,
      sameSite: 'strict',
      secure: config.isProduction,
      maxAge: idleMs,
    },
  });
}

module.exports = { createSessionMiddleware };
