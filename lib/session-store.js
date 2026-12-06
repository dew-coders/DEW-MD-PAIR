'use strict';

/**
 * MongoDB-backed WhatsApp auth session store for the pairing server.
 *
 * Pairing saves every Baileys auth file (as base64) under a short session id.
 * The bot loads the same document and keeps it updated, so a session id works
 * on any machine without copying files by hand.
 */

const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { MongoClient } = require('mongodb');

const envFile = path.join(__dirname, '..', 'config.env');
try {
  if (!process.env.MONGODB_URI && fs.existsSync(envFile)) {
    require('dotenv').config({ path: envFile });
  }
} catch (_) {
  // dotenv is optional; environment variables still work.
}

const DEFAULT_URI = 'mongodb+srv://ceyadsdigital_db_user:CREADG4ieFnFyH40@cluster0.z6j1nkd.mongodb.net/DEW_MD?retryWrites=true&w=majority';

const SESSION_PREFIX = 'DEW-MD~';
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const MAX_SESSION_BYTES = 8 * 1024 * 1024;

const MONGO_URI = String(process.env.MONGODB_URI || DEFAULT_URI).trim();
const DB_NAME = process.env.MONGODB_DB || 'DEW_MD';
const COLLECTION_NAME = process.env.SESSION_COLLECTION || 'sessions';
const CONNECT_TIMEOUT_MS = Number(process.env.DB_CONNECT_TIMEOUT_MS) || 8000;

let client = null;
let collection = null;
let connecting = null;

function stripPrefix(value) {
  const text = String(value || '').trim();
  return text.startsWith(SESSION_PREFIX) ? text.slice(SESSION_PREFIX.length) : text;
}

function generateSessionId() {
  return crypto.randomBytes(16).toString('hex');
}

function looksLikeSessionId(value) {
  return SESSION_ID_PATTERN.test(String(value || ''));
}

function parseSessionValue(value) {
  if (!value) return null;

  const raw = stripPrefix(value);
  if (!raw) return null;

  try {
    const decoded = Buffer.from(raw, 'base64').toString('utf8');
    if (decoded.trim().startsWith('{')) {
      const parsed = JSON.parse(decoded);
      if (
        parsed &&
        typeof parsed === 'object' &&
        (parsed.noiseKey || parsed.signedIdentityKey || parsed.me || parsed.registered !== undefined)
      ) {
        return { type: 'inline', creds: parsed, raw: decoded };
      }
    }
  } catch (_) { }

  if (looksLikeSessionId(raw)) return { type: 'db', sessionId: raw };
  return null;
}

async function getCollection() {
  if (collection) return collection;
  if (connecting) return connecting;

  connecting = (async () => {
    if (!MONGO_URI || MONGO_URI.toLowerCase() === 'off') {
      throw new Error('MongoDB is disabled');
    }

    const mongo = new MongoClient(MONGO_URI, {
      appName: 'DEW-MD-PAIR',
      serverSelectionTimeoutMS: CONNECT_TIMEOUT_MS,
      connectTimeoutMS: CONNECT_TIMEOUT_MS,
      socketTimeoutMS: 0,
      maxPoolSize: 10,
      retryWrites: true
    });

    try {
      await mongo.connect();
      const db = mongo.db(DB_NAME);
      await db.command({ ping: 1 });

      const col = db.collection(COLLECTION_NAME);
      const results = await Promise.allSettled([
        col.createIndex({ sessionId: 1 }, { unique: true, name: 'uniq_session_id' }),
        col.createIndex({ account: 1 }, { name: 'by_session_account' }),
        col.createIndex({ updatedAt: -1 }, { name: 'by_session_updated' })
      ]);

      for (const result of results) {
        if (result.status === 'rejected') {
          console.warn('[session-store] index warning:', result.reason?.message || result.reason);
        }
      }

      client = mongo;
      collection = col;
      return col;
    } catch (error) {
      await mongo.close().catch(() => { });
      throw error;
    }
  })();

  try {
    return await connecting;
  } finally {
    connecting = null;
  }
}

function hashFiles(files) {
  const hash = crypto.createHash('sha256');
  for (const name of Object.keys(files).sort()) {
    hash.update(name);
    hash.update('\0');
    hash.update(files[name]);
    hash.update('\0');
  }
  return hash.digest('hex');
}

async function readAuthSnapshot(authDir) {
  let names;
  try {
    names = await fsp.readdir(authDir);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }

  const files = {};
  let bytes = 0;

  for (const name of names) {
    if (!name.endsWith('.json')) continue;

    const file = path.join(authDir, name);
    let raw;
    try {
      const stat = await fsp.stat(file);
      if (!stat.isFile()) continue;
      raw = await fsp.readFile(file);
    } catch (_) {
      continue;
    }

    if (!raw.length) continue;

    try {
      JSON.parse(raw.toString('utf8'));
    } catch (_) {
      return null;
    }

    files[name] = raw.toString('base64');
    bytes += raw.length;
  }

  if (!files['creds.json']) return null;

  return {
    files,
    fileCount: Object.keys(files).length,
    bytes,
    hash: hashFiles(files)
  };
}

function readCredsMeta(authDir) {
  try {
    const creds = JSON.parse(fs.readFileSync(path.join(authDir, 'creds.json'), 'utf8'));
    const me = creds.me || {};

    return {
      account: String(me.id || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, '') || undefined,
      jid: me.id || undefined,
      lid: me.lid || undefined,
      name: me.name || undefined
    };
  } catch (_) {
    return {};
  }
}

async function saveSession({
  sessionId,
  files,
  fileCount,
  bytes,
  hash,
  account,
  jid,
  lid,
  name,
  status
}) {
  const id = stripPrefix(sessionId);
  if (!looksLikeSessionId(id)) throw new Error(`Invalid session id: ${sessionId}`);
  if (!files || !files['creds.json']) throw new Error('creds.json is required to save a session');

  const size = Number(bytes) || Object.values(files).reduce((total, value) => total + Buffer.byteLength(value, 'base64'), 0);
  if (size > MAX_SESSION_BYTES) {
    throw new Error(`Session is too large (${Math.round(size / 1024)} KB, limit ${Math.round(MAX_SESSION_BYTES / 1024)} KB)`);
  }

  const now = new Date();
  const set = {
    files,
    fileCount: Number(fileCount) || Object.keys(files).length,
    bytes: size,
    hash: hash || hashFiles(files),
    updatedAt: now
  };

  for (const [key, value] of Object.entries({ account, jid, lid, name, status })) {
    if (value !== undefined && value !== null && value !== '') set[key] = value;
  }

  const col = await getCollection();
  const updated = await col.findOneAndUpdate(
    { sessionId: id },
    {
      $set: set,
      $setOnInsert: { sessionId: id, createdAt: now },
      $inc: { version: 1 }
    },
    { upsert: true, returnDocument: 'after' }
  );

  return updated && updated.sessionId ? updated : await col.findOne({ sessionId: id });
}

async function getSession(sessionId) {
  const id = stripPrefix(sessionId);
  if (!looksLikeSessionId(id)) throw new Error(`Invalid session id: ${sessionId}`);

  const col = await getCollection();
  return col.findOne({ sessionId: id });
}

async function deleteSession(sessionId) {
  const id = stripPrefix(sessionId);
  if (!looksLikeSessionId(id)) return false;

  const col = await getCollection();
  await col.deleteOne({ sessionId: id });
  return true;
}

async function listSessions(options = {}) {
  const limit = Math.min(Math.max(Number(options.limit) || 100, 1), 1000);
  const skip = Math.max(Number(options.skip) || 0, 0);

  const col = await getCollection();
  return col
    .find({}, { projection: { files: 0 } })
    .sort({ updatedAt: -1 })
    .skip(skip)
    .limit(limit)
    .toArray();
}

async function close() {
  collection = null;
  connecting = null;

  if (client) {
    await client.close().catch(() => { });
    client = null;
  }
}

module.exports = {
  SESSION_PREFIX,
  SESSION_ID_PATTERN,
  COLLECTION_NAME,
  stripPrefix,
  generateSessionId,
  looksLikeSessionId,
  parseSessionValue,
  readAuthSnapshot,
  readCredsMeta,
  getSession,
  saveSession,
  deleteSession,
  listSessions,
  close
};
