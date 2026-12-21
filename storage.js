const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'verified.json');

function ensureDb() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(DB_FILE)) fs.writeFileSync(DB_FILE, JSON.stringify({ users: {} }, null, 2));
}

function readDb() {
  ensureDb();
  try {
    const raw = fs.readFileSync(DB_FILE, 'utf8');
    const data = JSON.parse(raw);
    if (!data.users || typeof data.users !== 'object') data.users = {};
    return data;
  } catch {
    return { users: {} };
  }
}

function writeDb(db) {
  ensureDb();
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_FILE);
}

function saveVerifiedUser(id, payload) {
  const db = readDb();
  const prev = db.users[id] || {};
  db.users[id] = {
    ...prev,
    ...payload,
    id,
    verifiedAt: prev.verifiedAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  writeDb(db);
  return db.users[id];
}

function getVerifiedUser(id) {
  const db = readDb();
  return db.users[id] || null;
}

function listVerifiedUsers() {
  const db = readDb();
  return Object.values(db.users || {});
}

function findUsersByIp(ip, excludeId = null) {
  if (!ip) return [];
  const norm = String(ip).trim();
  if (!norm || norm === 'Desconhecido' || norm === '127.0.0.1' || norm === '::1') return [];
  return listVerifiedUsers()
    .filter((u) => u && u.ip === norm && u.id !== excludeId)
    .sort((a, b) => new Date(b.verifiedAt || b.updatedAt || 0) - new Date(a.verifiedAt || a.updatedAt || 0));
}

function countVerified() {
  const db = readDb();
  return Object.keys(db.users).length;
}

module.exports = { saveVerifiedUser, getVerifiedUser, listVerifiedUsers, findUsersByIp, countVerified, DATA_DIR, DB_FILE };
