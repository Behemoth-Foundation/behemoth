/**
 * =============================================================================
 * utils/logger.js — Tiny stdout logger
 * =============================================================================
 *   2026-10-30T14:02:11.123Z INFO  [auth] Signed in: admin
 *
 * Usage:  const log = require('../utils/logger')('auth');  log.info('…');
 * LOG_LEVEL=debug in server/.env shows debug lines too.
 * =============================================================================
 */

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const threshold = LEVELS[(process.env.LOG_LEVEL || 'info').toLowerCase()] ?? LEVELS.info;

/** @param {string} scope - short module name shown in brackets */
function createLogger(scope) {
  function write(level, message, meta) {
    if (LEVELS[level] < threshold) return;
    const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${scope}] ${message}`;
    const out = level === 'error' || level === 'warn' ? console.error : console.log;
    if (meta === undefined) out(line);
    else out(line, meta);
  }
  return {
    debug: (m, meta) => write('debug', m, meta),
    info: (m, meta) => write('info', m, meta),
    warn: (m, meta) => write('warn', m, meta),
    error: (m, meta) => write('error', m, meta),
  };
}

module.exports = createLogger;
