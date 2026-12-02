#!/usr/bin/env node
/**
 * =============================================================================
 * scripts/check-db.js — Can Behemoth use this MongoDB? (install.sh)
 * =============================================================================
 * The address comes from the environment variable BEHEMOTH_CHECK_URI (never a
 * command-line argument — it can hold a password). Checks:
 *   1. it looks like mongodb://… or mongodb+srv://…
 *   2. a REMOTE address uses TLS (unless BEHEMOTH_MONGODB_ALLOW_INSECURE=true)
 *   3. it connects and answers a ping within 8 seconds
 * Exit 0 = usable (prints the database name), 1 = not (prints why).
 * =============================================================================
 */

const { MongoClient } = require('mongodb');
const mongoUri = require('../src/utils/mongoUri');

(async () => {
  const uri = String(process.env.BEHEMOTH_CHECK_URI || '').trim();
  if (!mongoUri.looksValid(uri)) throw new Error('not a MongoDB connection string (mongodb://… or mongodb+srv://…)');
  if (process.env.BEHEMOTH_MONGODB_ALLOW_INSECURE !== 'true' && mongoUri.insecureRemote(uri)) {
    throw new Error('a REMOTE database without TLS — use mongodb+srv://… or add tls=true');
  }
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 8000, connectTimeoutMS: 8000, appName: 'behemoth-install' });
  try {
    await client.connect();
    await client.db().command({ ping: 1 });
    console.log(`check-db: OK — connected to database "${client.db().databaseName}" at ${mongoUri.redact(uri)}`);
  } finally {
    await client.close().catch(() => {});
  }
})().catch((err) => {
  console.error(`check-db: ${String(err.message).slice(0, 300)}`);
  process.exit(1);
});
