/**
 * =============================================================================
 * soc/bus.js — SOC events for automations (one in-process event emitter)
 * =============================================================================
 *   bus.publish(type, ctx)   something happened (never throws, never waits)
 *   bus.subscribe(fn)        fn({ type, ctx }) — soc/workflows/engine.js
 *
 * Types (what automations can be triggered by — soc/workflows/catalog.js):
 *   alert.new         a detection rule raised a NEW alert (not a repeat)
 *   incident.opened   an incident was opened (by the SOC or a person)
 *   incident.status   an incident's status changed
 *   vuln.scan.done    a vulnerability scan finished
 *   block.created     an address was blocked (by a person, a rule or an automation)
 *   uptime.down / uptime.up / uptime.expiring   the Uptime app (src/uptime/)
 *   maintenance.start / maintenance.end   the Changes app (src/maintenance/)
 *
 * ctx.by = who caused it. Anything caused by an automation ("workflow:…")
 * is still published (the run log shows it) but never starts another
 * automation — that's what makes loops impossible (engine.js).
 * =============================================================================
 */

const { EventEmitter } = require('node:events');
const log = require('../utils/logger')('soc');

const emitter = new EventEmitter();
emitter.setMaxListeners(20);

function publish(type, ctx = {}) {
  // Next tick: the code that published never waits for (or breaks on) automations.
  setImmediate(() => {
    try {
      emitter.emit('event', { type, ctx });
    } catch (err) {
      log.warn(`SOC event ${type}: ${err.message}`);
    }
  });
}

function subscribe(fn) {
  emitter.on('event', fn);
  return () => emitter.off('event', fn);
}

module.exports = { publish, subscribe };
