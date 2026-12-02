/**
 * =============================================================================
 * config/db.js — The MongoDB connection (Behemoth's own database)
 * =============================================================================
 * BEHEMOTH_MONGODB_URI: a local mongod set up by install.sh, or a remote one
 * (Atlas / another server — use TLS). Plain MongoDB driver, no ODM.
 *
 * Sign-in uses two collections:
 *   consoleUsers     the accounts (bcrypt hashes, encrypted 2FA secrets)
 *   consoleSessions  login sessions (connect-mongo, config/session.js)
 * Every other app keeps its own collections in the same database.
 * =============================================================================
 */

const { MongoClient } = require('mongodb');
const config = require('./env');
const log = require('../utils/logger')('db');

/** @type {MongoClient|null} */
let client = null;

/** Connect once (call before creating the app). */
async function connect() {
  if (client) return client;
  client = new MongoClient(config.mongoUri, {
    serverSelectionTimeoutMS: 10_000,
    appName: 'behemoth',
  });
  await client.connect();
  log.info(`Connected to MongoDB (database "${client.db().databaseName}")`);
  return client;
}

/** The connected client (throws if connect() hasn't finished). */
function getClient() {
  if (!client) throw new Error('MongoDB not connected yet');
  return client;
}

/** Close on shutdown. */
async function close() {
  if (client) await client.close();
  client = null;
}

module.exports = { connect, getClient, close };
