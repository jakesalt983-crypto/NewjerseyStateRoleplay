const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  for (const rawLine of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const separator = line.indexOf('=');
    if (separator < 1) continue;
    const key = line.slice(0, separator).trim();
    let value = line.slice(separator + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

const databasePath = path.resolve(process.env.DATABASE_PATH || path.join(__dirname, 'data', 'staff-portal.sqlite'));
fs.mkdirSync(path.dirname(databasePath), { recursive: true });
const db = new DatabaseSync(databasePath);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    username TEXT NOT NULL,
    global_name TEXT,
    avatar TEXT,
    expires_at INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);
  CREATE TABLE IF NOT EXISTS oauth_states (
    state_hash TEXT PRIMARY KEY,
    return_to TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS records (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    owner_id TEXT,
    subject_id TEXT,
    department_id TEXT,
    assigned_to TEXT,
    title TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'open',
    data_json TEXT NOT NULL DEFAULT '{}',
    created_by TEXT NOT NULL,
    updated_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS records_kind_updated ON records(kind, updated_at DESC);
  CREATE INDEX IF NOT EXISTS records_subject ON records(subject_id);
  CREATE INDEX IF NOT EXISTS records_department ON records(department_id, created_at);
  CREATE TABLE IF NOT EXISTS activity_log (
    id TEXT PRIMARY KEY,
    actor_id TEXT NOT NULL,
    action TEXT NOT NULL,
    target_id TEXT,
    detail TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS activity_recent ON activity_log(created_at DESC);
  CREATE TABLE IF NOT EXISTS shift_history (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    display_name TEXT NOT NULL,
    shift_type TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER NOT NULL,
    minutes INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS shift_history_user ON shift_history(user_id, ended_at DESC);
  CREATE TABLE IF NOT EXISTS shift_adjustments (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    action TEXT NOT NULL CHECK(action IN ('add', 'delete')),
    minutes INTEGER NOT NULL CHECK(minutes > 0),
    reason TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS shift_adjustments_user ON shift_adjustments(user_id, created_at DESC);
  CREATE TABLE IF NOT EXISTS quota_runs (
    week_key TEXT PRIMARY KEY,
    completed_at TEXT NOT NULL,
    result_json TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS departments (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    role_id TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS evidence_files (
    id TEXT PRIMARY KEY,
    record_id TEXT NOT NULL,
    uploaded_by TEXT NOT NULL,
    original_name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    bytes BLOB NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY(record_id) REFERENCES records(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS evidence_record ON evidence_files(record_id, created_at);
`);

const now = () => new Date().toISOString();
const makeId = () => crypto.randomUUID();
const crypto = require('node:crypto');

const seedDepartment = db.prepare('INSERT OR IGNORE INTO departments (id, name, role_id, created_at) VALUES (?, ?, ?, ?)');
seedDepartment.run('administration', 'Administration', null, now());
seedDepartment.run('moderation', 'Moderation', null, now());
seedDepartment.run('hr', 'HR', '1575187060623544500', now());

function cleanRecord(row) {
  if (!row) return null;
  let data = {};
  try { data = JSON.parse(row.data_json || '{}'); } catch { data = {}; }
  const { data_json, ...rest } = row;
  return { ...rest, data };
}

function createRecord({ kind, ownerId = null, subjectId = null, departmentId = null, assignedTo = null, title = '', status = 'open', data = {}, createdBy }) {
  const id = makeId();
  const timestamp = now();
  db.prepare(`INSERT INTO records (id, kind, owner_id, subject_id, department_id, assigned_to, title, status, data_json, created_by, updated_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, kind, ownerId, subjectId, departmentId, assignedTo, title, status, JSON.stringify(data), createdBy, createdBy, timestamp, timestamp);
  return getRecord(id);
}

function getRecord(id) { return cleanRecord(db.prepare('SELECT * FROM records WHERE id = ?').get(id)); }

function listRecords(kind, limit = 300) {
  return db.prepare('SELECT * FROM records WHERE kind = ? ORDER BY updated_at DESC LIMIT ?').all(kind, limit).map(cleanRecord);
}

function updateRecord(id, patch, actorId) {
  const current = getRecord(id);
  if (!current) return null;
  const next = {
    title: patch.title ?? current.title,
    status: patch.status ?? current.status,
    ownerId: patch.ownerId ?? current.owner_id,
    subjectId: patch.subjectId ?? current.subject_id,
    departmentId: patch.departmentId ?? current.department_id,
    assignedTo: patch.assignedTo ?? current.assigned_to,
    data: patch.data ?? current.data,
  };
  db.prepare(`UPDATE records SET title=?, status=?, owner_id=?, subject_id=?, department_id=?, assigned_to=?, data_json=?, updated_by=?, updated_at=? WHERE id=?`)
    .run(next.title, next.status, next.ownerId, next.subjectId, next.departmentId, next.assignedTo, JSON.stringify(next.data), actorId, now(), id);
  return getRecord(id);
}

function deleteRecord(id) { return db.prepare('DELETE FROM records WHERE id = ?').run(id).changes > 0; }

function logActivity(actorId, action, targetId = null, detail = '') {
  db.prepare('INSERT INTO activity_log (id, actor_id, action, target_id, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(makeId(), actorId, action, targetId, detail, now());
}

function recentActivity(limit = 20) { return db.prepare('SELECT * FROM activity_log ORDER BY created_at DESC LIMIT ?').all(limit); }
function departments() { return db.prepare('SELECT * FROM departments ORDER BY name').all(); }
function createDepartment(name, roleId = null) {
  const id = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  db.prepare('INSERT INTO departments (id, name, role_id, created_at) VALUES (?, ?, ?, ?)').run(id, name, roleId, now());
  return db.prepare('SELECT * FROM departments WHERE id = ?').get(id);
}
function updateDepartment(id, { name, roleId }) {
  db.prepare('UPDATE departments SET name = COALESCE(?, name), role_id = COALESCE(?, role_id) WHERE id = ?').run(name ?? null, roleId ?? null, id);
  return db.prepare('SELECT * FROM departments WHERE id = ?').get(id) || null;
}
function deleteDepartment(id) { return db.prepare('DELETE FROM departments WHERE id = ?').run(id).changes > 0; }

function saveSession(tokenHash, user, expiresAt) {
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
  db.prepare('INSERT INTO sessions (token_hash, user_id, username, global_name, avatar, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(tokenHash, user.id, user.username, user.global_name || null, user.avatar || null, expiresAt, now());
}
function getSession(tokenHash) {
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now());
  return db.prepare('SELECT user_id AS id, username, global_name, avatar, expires_at FROM sessions WHERE token_hash = ? AND expires_at > ?').get(tokenHash, Date.now()) || null;
}
function deleteSession(tokenHash) { db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash); }
function saveOAuthState(stateHash, returnTo, expiresAt) {
  db.prepare('INSERT OR REPLACE INTO oauth_states (state_hash, return_to, expires_at) VALUES (?, ?, ?)').run(stateHash, returnTo, expiresAt);
}
function consumeOAuthState(stateHash) {
  const state = db.prepare('SELECT return_to, expires_at FROM oauth_states WHERE state_hash = ?').get(stateHash);
  db.prepare('DELETE FROM oauth_states WHERE state_hash = ?').run(stateHash);
  return state && state.expires_at > Date.now() ? state.return_to : null;
}

function recordShift({ id = makeId(), userId, displayName, shiftType, startedAt, endedAt, minutes }) {
  db.prepare('INSERT OR IGNORE INTO shift_history (id, user_id, display_name, shift_type, started_at, ended_at, minutes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, userId, displayName, shiftType, startedAt, endedAt, minutes, now());
  return id;
}
function importLegacyShiftHistory(entries) {
  if (!Array.isArray(entries)) return 0;
  let imported = 0;
  const insertShift = db.prepare('INSERT OR IGNORE INTO shift_history (id, user_id, display_name, shift_type, started_at, ended_at, minutes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const entry of entries) {
      if (!entry || !entry.userId || !entry.startedAt || !entry.endedAt) continue;
      const stableId = entry.id || crypto.createHash('sha256')
        .update([entry.userId, entry.type || entry.shiftType || 'Staff', entry.startedAt, entry.endedAt, entry.minutes || 0].join('|'))
        .digest('hex');
      const result = insertShift.run(stableId, entry.userId, entry.displayName || entry.username || entry.userId, entry.type || entry.shiftType || 'Staff', Number(entry.startedAt), Number(entry.endedAt), Math.max(0, Number(entry.minutes || 0)), now());
      imported += result.changes;
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return imported;
}
function shiftHistory(userId, limit = 100) {
  if (userId) return db.prepare('SELECT * FROM shift_history WHERE user_id = ? ORDER BY ended_at DESC LIMIT ?').all(userId, limit);
  return db.prepare('SELECT * FROM shift_history ORDER BY ended_at DESC LIMIT ?').all(limit);
}
function shiftTotals() {
  const totals = new Map();
  for (const row of db.prepare('SELECT user_id, SUM(minutes) AS minutes FROM shift_history GROUP BY user_id').all()) totals.set(row.user_id, Number(row.minutes || 0));
  for (const row of db.prepare(`SELECT user_id, SUM(CASE WHEN action='add' THEN minutes ELSE -minutes END) AS minutes FROM shift_adjustments GROUP BY user_id`).all()) totals.set(row.user_id, (totals.get(row.user_id) || 0) + Number(row.minutes || 0));
  return totals;
}
function timeAdjustments(limit = 100) { return db.prepare('SELECT * FROM shift_adjustments ORDER BY created_at DESC LIMIT ?').all(limit); }
function addTimeAdjustment({ userId, action, minutes, reason, actorId }) {
  const id = makeId();
  db.prepare('INSERT INTO shift_adjustments (id, user_id, action, minutes, reason, actor_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, userId, action, minutes, reason, actorId, now());
  return db.prepare('SELECT * FROM shift_adjustments WHERE id = ?').get(id);
}
function quotaRunExists(weekKey) { return Boolean(db.prepare('SELECT 1 FROM quota_runs WHERE week_key = ?').get(weekKey)); }
function finishQuotaRun(weekKey, results) {
  db.prepare('INSERT OR REPLACE INTO quota_runs (week_key, completed_at, result_json) VALUES (?, ?, ?)').run(weekKey, now(), JSON.stringify(results));
}
function readQuotaRuns(limit = 12) { return db.prepare('SELECT * FROM quota_runs ORDER BY completed_at DESC LIMIT ?').all(limit); }
function saveEvidence({ recordId, uploadedBy, originalName, mimeType, bytes }) {
  const id = makeId();
  db.prepare('INSERT INTO evidence_files (id, record_id, uploaded_by, original_name, mime_type, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, recordId, uploadedBy, originalName, mimeType, bytes, now());
  return { id, record_id: recordId, uploaded_by: uploadedBy, original_name: originalName, mime_type: mimeType, created_at: now() };
}
function getEvidence(id) { return db.prepare('SELECT * FROM evidence_files WHERE id = ?').get(id) || null; }
function listEvidence(recordId) { return db.prepare('SELECT id, record_id, uploaded_by, original_name, mime_type, created_at FROM evidence_files WHERE record_id = ? ORDER BY created_at').all(recordId); }
function weeklyShiftMinutes(userId, startMs, endMs) {
  const shifts = db.prepare('SELECT COALESCE(SUM(minutes), 0) AS total FROM shift_history WHERE user_id = ? AND ended_at >= ? AND ended_at < ?').get(userId, startMs, endMs);
  const adjustments = db.prepare(`SELECT COALESCE(SUM(CASE WHEN action='add' THEN minutes ELSE -minutes END), 0) AS total
    FROM shift_adjustments WHERE user_id = ? AND created_at >= ? AND created_at < ?`)
    .get(userId, new Date(startMs).toISOString(), new Date(endMs).toISOString());
  return Number(shifts.total || 0) + Number(adjustments.total || 0);
}

module.exports = {
  db, createRecord, getRecord, listRecords, updateRecord, deleteRecord,
  logActivity, recentActivity, departments, createDepartment, updateDepartment, deleteDepartment,
  saveSession, getSession, deleteSession, saveOAuthState, consumeOAuthState,
  recordShift, importLegacyShiftHistory, shiftHistory, shiftTotals, timeAdjustments, addTimeAdjustment,
  quotaRunExists, finishQuotaRun, readQuotaRuns,
  weeklyShiftMinutes,
  saveEvidence, getEvidence, listEvidence,
};
