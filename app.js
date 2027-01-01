'use strict';

/**
 * My Router server — سيرفر واحد بيجمع استهلاك الأجهزة في الروم.
 *
 * التخزين:
 *   - من غير DATABASE_URL  → SQLite محلي (node:sqlite) في server/data/myrouter.db
 *   - مع DATABASE_URL      → أي Postgres (Neon / Supabase / Render / محلي) عن طريق pg
 *
 * التشغيل:  node app.js        (PORT افتراضي 8080)
 */

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
/** بيطبع سطر واحد ويخرج — بدل stack trace طويل. */
function fail(message) {
  console.error('[myrouter] x ' + message);
  process.exit(1);
}

/**
 * بيقرا DATABASE_URL بأمان:
 * - فاضي أو مسافات = مفيش Postgres (SQLite محلي)
 * - علامات تنصيص حواليه بتتشال (خطأ لصق شائع)
 * - أي قيمة مش رابط Postgres = خطأ إعداد واضح
 */
function readDatabaseUrl() {
  let raw = (process.env.DATABASE_URL || '').trim();
  if (!raw) return '';
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    raw = raw.slice(1, -1).trim();
  }
  if (!raw) return '';
  if (!/^postgres(ql)?:\/\//i.test(raw)) {
    fail('DATABASE_URL مش شكله رابط Postgres. لازم يبدأ بـ postgresql:// — انسخ الرابط كامل من Neon والصقه من غير علامات تنصيص.');
  }
  if (!/@/.test(raw)) {
    fail('DATABASE_URL ناقص — مفيش يوزر/باسورد فيه. انسخ Connection string كامل من Neon.');
  }
  return raw;
}

const DATABASE_URL = readDatabaseUrl();
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_PATH = process.env.DB_PATH || path.join(DATA_DIR, 'myrouter.db');
const BYTES_PER_GB = 1024 ** 3;
/** ملفات التحديث: latest.json + آخر APK، بيتحطوا في مجلد public جوه الريبو. */
const PUBLIC_DIR = path.join(__dirname, 'public');
const LATEST_JSON = path.join(PUBLIC_DIR, 'latest.json');
const DEFAULT_APK_NAME = 'MyRouter-latest.apk';
/** كود الدخول السريع (QR) صالح دقيقتين وبستخدم مرة واحدة. */
const INVITE_TTL_MS = 2 * 60 * 1000;
/** مهلة التراجع عن حذف الروم. */
const DELETE_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_BODY = 64 * 1024;
/** مفتاح رفع النسخ (بس إحنا اللي بنرفع) وكود قناة التجربة (بيتحط في الإعدادات على موبايل أحمد). */
const ADMIN_KEY = (process.env.ADMIN_KEY || '').trim();
const TRIAL_CODE = (process.env.TRIAL_CODE || '').trim();
/** أقصى حجم APK مسموح يترفع. */
const MAX_APK = 80 * 1024 * 1024;
const VERSION = '1.8.3';

// معلومات آخر نسخة من التطبيق (بتتظبط من متغيرات البيئة على الاستضافة)
const APP_VERSION_CODE = Number(process.env.APP_VERSION_CODE || 0);
const APP_VERSION_NAME = (process.env.APP_VERSION_NAME || '').trim();
const APK_URL = (process.env.APK_URL || '').trim();
const APP_NOTE = (process.env.APP_NOTE || '').trim();

// ---------------------------------------------------------------- schema

const SQLITE_SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  username  TEXT NOT NULL,
  pass_hash TEXT NOT NULL,
  salt      TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_username ON accounts (lower(username));
CREATE TABLE IF NOT EXISTS tokens (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL,
  device     TEXT,
  token_hash TEXT NOT NULL UNIQUE,
  revoked    INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS rooms (
  code       TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  owner_id   INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS members (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  room_code      TEXT NOT NULL,
  account_id     INTEGER NOT NULL,
  device         TEXT,
  quota_bytes    INTEGER NOT NULL,
  used_bytes     INTEGER NOT NULL DEFAULT 0,
  last_report_at INTEGER,
  joined_at      INTEGER NOT NULL,
  UNIQUE(room_code, account_id)
);
CREATE TABLE IF NOT EXISTS usage_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  room_code  TEXT NOT NULL,
  account_id INTEGER NOT NULL,
  bytes      INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_members_room ON members(room_code);
CREATE INDEX IF NOT EXISTS idx_members_account ON members(account_id);
CREATE INDEX IF NOT EXISTS idx_tokens_hash ON tokens(token_hash);
CREATE TABLE IF NOT EXISTS room_invites (
  code       TEXT PRIMARY KEY,
  room_code  TEXT NOT NULL,
  created_by INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_invites_room ON room_invites(room_code);
`;

/** قنوات التحديث: صف واحد لكل قناة (public / trial) — آخر APK بس، والملف نفسه في قاعدة البيانات. */
const RELEASES_SCHEMA_SQLITE = `
CREATE TABLE IF NOT EXISTS app_releases (
  channel      TEXT PRIMARY KEY,
  version_code INTEGER NOT NULL,
  version_name TEXT NOT NULL,
  note         TEXT,
  apk          BLOB NOT NULL,
  apk_size     INTEGER NOT NULL,
  sha256       TEXT,
  created_at   INTEGER NOT NULL
);
`;

const RELEASES_SCHEMA_PG = `
CREATE TABLE IF NOT EXISTS app_releases (
  channel      TEXT PRIMARY KEY,
  version_code BIGINT NOT NULL,
  version_name TEXT NOT NULL,
  note         TEXT,
  apk          BYTEA NOT NULL,
  apk_size     BIGINT NOT NULL,
  sha256       TEXT,
  created_at   BIGINT NOT NULL
);
`;

const PG_SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id        BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  username  TEXT NOT NULL,
  pass_hash TEXT NOT NULL,
  salt      TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_username ON accounts (lower(username));
CREATE TABLE IF NOT EXISTS tokens (
  id         BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  account_id BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  device     TEXT,
  token_hash TEXT NOT NULL UNIQUE,
  revoked    INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS rooms (
  code       TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  owner_id   BIGINT NOT NULL REFERENCES accounts(id),
  created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS members (
  id             BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  room_code      TEXT NOT NULL REFERENCES rooms(code) ON DELETE CASCADE,
  account_id     BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  device         TEXT,
  quota_bytes    BIGINT NOT NULL,
  used_bytes     BIGINT NOT NULL DEFAULT 0,
  last_report_at BIGINT,
  joined_at      BIGINT NOT NULL,
  UNIQUE(room_code, account_id)
);
CREATE TABLE IF NOT EXISTS usage_events (
  id         BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  room_code  TEXT NOT NULL,
  account_id BIGINT NOT NULL,
  bytes      BIGINT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_members_room ON members(room_code);
CREATE INDEX IF NOT EXISTS idx_members_account ON members(account_id);
CREATE INDEX IF NOT EXISTS idx_tokens_hash ON tokens(token_hash);
CREATE TABLE IF NOT EXISTS room_invites (
  code       TEXT PRIMARY KEY,
  room_code  TEXT NOT NULL REFERENCES rooms(code) ON DELETE CASCADE,
  created_by BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  used_at    BIGINT
);
CREATE INDEX IF NOT EXISTS idx_invites_room ON room_invites(room_code);
`;

// ---------------------------------------------------------------- storage

/** بيحوّل علامات الاستفهام لصيغة Postgres ($1, $2, ...). */
function toPgPlaceholders(sql) {
  let index = 0;
  return sql.replace(/\?/g, () => '$' + (++index));
}

async function openSqlite() {
  // مهم: node:sqlite بيتحمّل هنا بس — مش على مستوى الملف —
  // عشان لو الاستضافة عندها Node من غير الموديول ده، Postgres يشتغل عادي.
  let DatabaseSync;
  try {
    ({ DatabaseSync } = require('node:sqlite'));
  } catch (err) {
    const error = new Error(
      'نسخة Node اللي شغالة (' + process.version + ') مفيهاش node:sqlite، و DATABASE_URL مش متظبط. ' +
      'الحل: ظبّط DATABASE_URL على Neon (الطريق الموصى بيه)، أو شغّل على Node 22.12+.'
    );
    error.code = 'SQLITE_UNAVAILABLE';
    throw error;
  }
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(SQLITE_SCHEMA);
  db.exec(RELEASES_SCHEMA_SQLITE);
  return {
    kind: 'sqlite',
    target: DB_PATH,
    async all(sql, params = []) {
      return db.prepare(sql).all(...params);
    },
    async get(sql, params = []) {
      return db.prepare(sql).get(...params);
    },
    async run(sql, params = []) {
      const info = db.prepare(sql).run(...params);
      return { changes: Number(info.changes) };
    },
    async close() {
      db.close();
    }
  };
}

async function openPostgres() {
  let pg;
  try {
    pg = require('pg');
  } catch (err) {
    const error = new Error(
      'مكتبة pg مش منزلة (DATABASE_URL متظبط). اتأكد إن package.json مرفوع في جذر الريبو وإن npm install اشتغل في البيلد.'
    );
    error.code = 'PG_MISSING';
    throw error;
  }
  const { Pool, types } = pg;
  // BIGINT بييجي من pg كنص، وبنحتاجه رقم
  types.setTypeParser(20, (value) => Number(value));
  const isLocal = /(^|@)(localhost|127\.0\.0\.1)(:|$|\/)/.test(DATABASE_URL);
  const pool = new Pool({
    connectionString: DATABASE_URL,
    ssl: isLocal ? false : { rejectUnauthorized: false },
    max: Number(process.env.PG_POOL_MAX || 5),
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 15_000
  });
  await pool.query(PG_SCHEMA);
  await pool.query(RELEASES_SCHEMA_PG);
  return {
    kind: 'postgres',
    target: new URL(DATABASE_URL).host,
    async all(sql, params = []) {
      const result = await pool.query(toPgPlaceholders(sql), params);
      return result.rows;
    },
    async get(sql, params = []) {
      const result = await pool.query(toPgPlaceholders(sql), params);
      return result.rows[0];
    },
    async run(sql, params = []) {
      const result = await pool.query(toPgPlaceholders(sql), params);
      return { changes: result.rowCount };
    },
    async close() {
      await pool.end();
    }
  };
}

async function openStore() {
  if (DATABASE_URL) return openPostgres();
  return openSqlite();
}

let store = null;
let dbError = null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function dbHost() {
  try {
    return new URL(DATABASE_URL).host;
  } catch (err) {
    return '?';
  }
}

/** رسالة واحدة مفهومة بدل stack trace، ومن غير أي باسورد. */
function describeDbError(err) {
  const code = String((err && (err.code || err.errno)) || 'unknown');
  const host = dbHost();
  if (code === 'SQLITE_UNAVAILABLE' || code === 'PG_MISSING') {
    return { code, host, fatal: true, message: err.message };
  }
  const hints = {
    ENOTFOUND: 'اسم السيرفر مش موجود (DNS) — اتأكد إن الرابط منسوخ كامل',
    EAI_AGAIN: 'مشكلة DNS مؤقتة',
    ENETUNREACH: 'الشبكة مش بتوصل للعنوان — لو Neon استخدم رابط الـPooled (فيه -pooler) لأنه IPv4',
    EHOSTUNREACH: 'السيرفر مش متاح — لو Neon استخدم رابط الـPooled (فيه -pooler)',
    ETIMEDOUT: 'الاتصال أخد وقت زيادة — جرّب رابط الـPooled',
    ECONNREFUSED: 'المنفذ مقفول — اتأكد إن قاعدة البيانات شغالة',
    '28P01': 'الباسورد في الرابط غلط — انسخ Connection string من جديد',
    '3D000': 'اسم قاعدة البيانات في الرابط غلط',
    '28000': 'صلاحيات المستخدم مش كافية',
    '42P01': 'الجداول مش موجودة — السيرفر بيكريتها لوحده، جرّب يعيد التشغيل'
  };
  const hint = hints[code] ? ' — ' + hints[code] : '';
  return {
    code,
    host,
    message: 'تعذر الاتصال بقاعدة البيانات (host=' + host + ', code=' + code + ')' + hint
  };
}

/**
 * بيتصل بقاعدة البيانات بعد ما البورت يفتح.
 * 4 محاولات سريعة، وبعدها بيفضل يحاول كل 30 ثانية والسيرفر شغال
 * (عشان Neon بيصحى من النوم، وأول محاولة بتفشل).
 */
/** أعمدة الروم اللي اتضافت بعد أول نسخة من الجداول. */
async function ensureRoomCredentialColumns(db) {
  if (!db) return;
  for (const sql of [
    'ALTER TABLE rooms ADD COLUMN pass_hash TEXT',
    'ALTER TABLE rooms ADD COLUMN pass_salt TEXT',
    // مهلة التراجع عن حذف الروم: deleted_at = وقت الحذف، والروم بتتشال نهائيًا بعد 7 أيام
    'ALTER TABLE rooms ADD COLUMN deleted_at BIGINT'
  ]) {
    try {
      await db.run(sql, []);
    } catch (err) {
      // العمود موجود بالفعل
    }
  }
}

async function initStoreWithRetry() {
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      store = await openStore();
      await ensureRoomCredentialColumns(store);
      dbError = null;
      console.log('[myrouter] OK db ready: ' + store.kind + ' (' + store.target + ')');
      return;
    } catch (err) {
      dbError = describeDbError(err);
      console.error('[myrouter] x db: ' + dbError.message);
      if (dbError.fatal) {
        console.error('[myrouter] ! مشكلة إعداد — مش هنعيد المحاولة. السيرفر شغال و /api/v1/status هيوضح السبب.');
        return;
      }
      console.error('[myrouter] x db attempt ' + attempt + '/4');
      if (attempt < 4) await sleep(4000);
    }
  }
  console.error('[myrouter] ! السيرفر شغال بس قاعدة البيانات مش متاحة. ' +
    '/api/v1/status هيرجّع 503، وهنحاول تاني كل 30 ثانية.');
  setInterval(async () => {
    if (store) return;
    try {
      store = await openStore();
      dbError = null;
      console.log('[myrouter] OK db ready بعد المحاولة: ' + store.kind + ' (' + store.target + ')');
    } catch (err) {
      dbError = describeDbError(err);
    }
  }, 30_000);
}

// ---------------------------------------------------------------- helpers

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const now = () => Date.now();
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const newToken = () => crypto.randomBytes(32).toString('base64url');
const newSalt = () => crypto.randomBytes(16).toString('hex');
const hashPassword = (password, saltHex) =>
  crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), 64).toString('hex');

function newRoomCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) code += alphabet[crypto.randomInt(alphabet.length)];
  return code;
}

/** كود الدخول السريع (QR): 8 حروف، بيتستخدم مرة واحدة، وصلاحيته دقيقتين. */
function newInviteCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 8; i++) code += alphabet[crypto.randomInt(alphabet.length)];
  return code;
}

const gbToBytes = (gb) => Math.round(Number(gb) * BYTES_PER_GB);

function stateOf(used, quota) {
  if (!quota || quota <= 0) return 'unknown';
  if (used >= quota) return 'over';
  if (used * 10 >= quota * 8) return 'near';
  return 'ok';
}

function publicMember(row, ownerId) {
  const used = Number(row.used_bytes);
  const quota = Number(row.quota_bytes);
  const state = stateOf(used, quota);
  return {
    username: row.username,
    device: row.device || '',
    quotaBytes: quota,
    usedBytes: used,
    lastReportAt: row.last_report_at ? Number(row.last_report_at) : null,
    isOwner: Number(row.account_id) === Number(ownerId),
    state,
    nearQuota: state === 'near',
    overQuota: state === 'over',
    fraction: quota > 0 ? Math.min(1, used / quota) : 0
  };
}

const roomByCode = (code) =>
  store.get('SELECT * FROM rooms WHERE code = ?', [String(code || '').toUpperCase()]);

const memberRows = (code) =>
  store.all(
    `SELECT m.*, a.username
       FROM members m JOIN accounts a ON a.id = m.account_id
      WHERE m.room_code = ?
      ORDER BY m.joined_at ASC`,
    [code]
  );

/**
 * بيرجّع الروم بشكل اللي طالبها شايفه.
 * خصوصية: العضو العادي بيشوف جهازه هو بس (استهلاكه وحدّه)، والمتحكم (owner) بيشوف الكل.
 * التصفية هنا في السيرفر — مش في العميل — عشان محدش يقدر يشوف بيانات غيره من الـAPI.
 */
async function serializeRoom(room, viewerAccountId) {
  if (!room) return null;
  const rows = await memberRows(room.code);
  const owner = await store.get('SELECT username FROM accounts WHERE id = ?', [room.owner_id]);
  const deletedAt = room.deleted_at ? Number(room.deleted_at) : null;
  const isOwner = viewerAccountId == null || Number(viewerAccountId) === Number(room.owner_id);
  const visible = isOwner
    ? rows
    : rows.filter((r) => Number(r.account_id) === Number(viewerAccountId));
  return {
    code: room.code,
    name: room.name,
    hasPassword: !!room.pass_hash,
    owner: owner ? owner.username : null,
    createdAt: Number(room.created_at),
    deletedAt,
    purgeAfter: deletedAt ? deletedAt + DELETE_GRACE_MS : null,
    members: visible.map((r) => publicMember(r, room.owner_id)),
    viewer: viewerAccountId == null ? null : {
      accountId: Number(viewerAccountId),
      isOwner,
      username: (rows.find((r) => Number(r.account_id) === Number(viewerAccountId)) || {}).username || null
    },
    // عدد الأجهزة في الروم للمتحكم بس — العضو العادي ميشوفش غير نفسه
    memberCount: isOwner ? rows.length : 1
  };
}

const roomOfAccount = (accountId) =>
  store.get(
    `SELECT r.* FROM rooms r JOIN members m ON m.room_code = r.code
      WHERE m.account_id = ? AND r.deleted_at IS NULL
      ORDER BY m.joined_at DESC LIMIT 1`,
    [accountId]
  );

/** الروم اللي صاحبها حذفها ولسه في مهلة التراجع. */
const deletedRoomOfOwner = (accountId) =>
  store.get(
    `SELECT * FROM rooms
      WHERE owner_id = ? AND deleted_at IS NOT NULL AND deleted_at > ?
      ORDER BY deleted_at DESC LIMIT 1`,
    [accountId, now() - DELETE_GRACE_MS]
  );

/**
 * بيمسح الرومات اللي خلصت مهلة التراجع (7 أيام) مع استهلاكها ودعواتها.
 * بيتنادى مع كل طلب على الروم، فمفيش حاجة محتاجة cron.
 */
async function purgeExpiredRooms() {
  if (!store) return;
  try {
    const rows = await store.all(
      'SELECT code FROM rooms WHERE deleted_at IS NOT NULL AND deleted_at < ?',
      [now() - DELETE_GRACE_MS]
    );
    for (const row of rows) {
      await store.run('DELETE FROM usage_events WHERE room_code = ?', [row.code]);
      await store.run('DELETE FROM room_invites WHERE room_code = ?', [row.code]);
      await store.run('DELETE FROM rooms WHERE code = ?', [row.code]);
    }
  } catch (err) {
    // التنضيف مش حرج — لو فشل مرة بيتنفذ في الطلب اللي بعده
  }
}

function requireString(value, field, min, max) {
  if (typeof value !== 'string') throw new ApiError(400, 'invalid_field', `الحقل ${field} مطلوب`);
  const trimmed = value.trim();
  if (trimmed.length < min || trimmed.length > max) {
    throw new ApiError(400, 'invalid_field', `الحقل ${field} لازم يكون بين ${min} و ${max} حرف`);
  }
  return trimmed;
}

function requireNumber(value, field, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new ApiError(400, 'invalid_field', `الحقل ${field} لازم يكون رقم بين ${min} و ${max}`);
  }
  return n;
}

async function createSession(accountId, device) {
  const token = newToken();
  await store.run(
    'INSERT INTO tokens (account_id, device, token_hash, created_at) VALUES (?, ?, ?, ?)',
    [accountId, device || '', sha256(token), now()]
  );
  return token;
}

async function authFrom(req) {
  const header = req.headers['authorization'] || '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match) throw new ApiError(401, 'missing_token', 'محتاج تسجيل دخول');
  const row = await store.get(
    `SELECT t.*, a.username FROM tokens t JOIN accounts a ON a.id = t.account_id
      WHERE t.token_hash = ? AND t.revoked = 0`,
    [sha256(match[1].trim())]
  );
  if (!row) throw new ApiError(401, 'invalid_token', 'التوكن غلط أو ملغي');
  return { accountId: Number(row.account_id), username: row.username, tokenId: Number(row.id) };
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new ApiError(413, 'body_too_large', 'الطلب كبير أوي'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (e) {
        reject(new ApiError(400, 'invalid_json', 'مش قادرين نقرا الـ JSON'));
      }
    });
    req.on('error', reject);
  });
}

function send(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type, authorization',
    'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS',
    'cache-control': 'no-store'
  });
  res.end(body);
}

/**
 * مجلدات ملفات التحديث: public/ الأول، وبعده جذر الريبو —
 * عشان الرفع من صفحة جيتهاب على الموبايل بينزل الملفات في الجذر من غير فولدرات.
 */
function uploadDirs() {
  return [PUBLIC_DIR, __dirname];
}

/** آخر نسخة من التطبيق: latest.json من public/ أو من الجذر (وبيتقرا من جديد لو اتغير). */
let latestCache = { key: '', mtime: 0, data: null };
function readLatestFile() {
  for (const dir of uploadDirs()) {
    const file = path.join(dir, 'latest.json');
    try {
      const stat = fs.statSync(file);
      const key = file + ':' + stat.mtimeMs;
      if (latestCache.data && latestCache.key === key) return latestCache.data;
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      latestCache = { key, mtime: stat.mtimeMs, data: raw, file };
      return raw;
    } catch (err) {
      // مش موجود هنا — بنجرب المكان التاني
    }
  }
  return null;
}

/**
 * مسار ملف الـ APK اللي بيتنزّل.
 * 1) الاسم اللي في latest.json لو الملف موجود.
 * 2) وإلا أي ملف .apk في مجلد public (الأحدث) — عشان ما تحتاجش تغيّر اسم الملف.
 */
function latestApkPath() {
  const file = readLatestFile();
  const named = (file && typeof file.apk === 'string' && file.apk) || '';
  const dirs = uploadDirs();
  if (named) {
    for (const dir of dirs) {
      const candidate = path.join(dir, path.basename(named));
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  // أحدث ملف .apk في public/ أو في جذر الريبو
  let best = null;
  let bestTime = -1;
  for (const dir of dirs) {
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!name.toLowerCase().endsWith('.apk')) continue;
        const full = path.join(dir, name);
        const stat = fs.statSync(full);
        if (stat.isFile() && stat.mtimeMs > bestTime) {
          best = full;
          bestTime = stat.mtimeMs;
        }
      }
    } catch (err) {
      // المجلد مش موجود
    }
  }
  return best || path.join(PUBLIC_DIR, DEFAULT_APK_NAME);
}

/** العنوان العام للسيرفر زي ما الطلب وصله (Render بيبعت x-forwarded-*). */
function publicBase(req) {
  const proto = (req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
  const host = (req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  if (!host) return '';
  return proto + '://' + host;
}

/** بيبعت ملف الـ APK نفسه. HEAD بيرجّع نفس الهيدرز من غير الملف. */
async function serveApk(ctx, headOnly) {
  const channel = channelOf(ctx.url);
  const row = await releaseBlob(channel);
  if (row) {
    const buf = Buffer.from(row.apk);
    ctx.res.writeHead(200, {
      'content-type': 'application/vnd.android.package-archive',
      'content-length': buf.length,
      'content-disposition': 'attachment; filename="MyRouter-' + (row.version_name || 'latest') + '.apk"',
      'x-apk-sha256': row.sha256 || '',
      'access-control-allow-origin': '*',
      'cache-control': 'no-cache'
    });
    if (headOnly) {
      ctx.res.end();
      return { raw: true };
    }
    ctx.res.end(buf);
    return { raw: true };
  }
  if (channel === 'trial') {
    throw new ApiError(404, 'apk_missing', 'مفيش نسخة على قناة التجربة لسه');
  }
  const apkPath = latestApkPath();
  if (!fs.existsSync(apkPath)) {
    throw new ApiError(404, 'apk_missing', 'ملف التطبيق لسه ما اترفعش على السيرفر');
  }
  const stat = fs.statSync(apkPath);
  ctx.res.writeHead(200, {
    'content-type': 'application/vnd.android.package-archive',
    'content-length': stat.size,
    'content-disposition': 'attachment; filename="' + DEFAULT_APK_NAME + '"',
    'access-control-allow-origin': '*',
    'cache-control': 'no-cache'
  });
  if (headOnly) {
    ctx.res.end();
    return { raw: true };
  }
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(apkPath);
    stream.on('error', reject);
    stream.on('end', resolve);
    stream.pipe(ctx.res);
  });
  return { raw: true };
}

// ------------------------------------------------ قنوات التحديث (public / trial)

/** مقارنة ثابتة الوقت للمفاتيح. */
function sameSecret(a, b) {
  const x = Buffer.from(String(a == null ? '' : a));
  const y = Buffer.from(String(b == null ? '' : b));
  if (!x.length || x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

/** القناة من الرابط؛ قناة trial محتاجة الكود السري. */
function channelOf(url) {
  const channel = String(url.searchParams.get('channel') || 'public').trim().toLowerCase();
  if (channel !== 'public' && channel !== 'trial') {
    throw new ApiError(400, 'bad_channel', 'القناة لازم تكون public أو trial');
  }
  if (channel === 'trial') {
    if (!TRIAL_CODE) throw new ApiError(403, 'trial_off', 'قناة التجربة مش متظبطة على السيرفر (TRIAL_CODE)');
    if (!sameSecret(String(url.searchParams.get('code') || '').trim(), TRIAL_CODE)) {
      throw new ApiError(403, 'bad_code', 'كود قناة التجربة غلط');
    }
  }
  return channel;
}

/** بيرجّع لينك التحميل بنفس القناة (والكود لو trial). */
function apkUrlFor(ctx, channel) {
  const base = publicBase(ctx.req);
  if (!base) return null;
  let url = base + '/download/latest.apk';
  if (channel === 'trial') {
    url += '?channel=trial&code=' + encodeURIComponent(String(ctx.url.searchParams.get('code') || ''));
  }
  return url;
}

/** جسم الطلب كـ bytes (رفع APK). */
function readRaw(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new ApiError(413, 'too_large', 'الملف أكبر من ' + Math.round(maxBytes / 1048576) + ' ميجا'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** صف القناة مع الملف نفسه (للتنزيل). */
async function releaseBlob(channel) {
  if (!store) return null;
  try {
    return await store.get(
      'SELECT channel, version_name, apk, apk_size, sha256 FROM app_releases WHERE channel = ?',
      [channel]
    );
  } catch (err) {
    return null;
  }
}

async function releaseRow(channel) {
  if (!store) return null;
  try {
    return await store.get(
      'SELECT channel, version_code, version_name, note, apk_size, sha256, created_at FROM app_releases WHERE channel = ?',
      [channel]
    );
  } catch (err) {
    return null;
  }
}

// ---------------------------------------------------------------- routes

const routes = [];

/** مسارات شغالة حتى لو قاعدة البيانات لسه مش جاهزة. */
const PUBLIC_WITHOUT_DB = new Set(['/', '/api/v1/status', '/api/v1/app/latest', '/api/v1/app/channels', '/download/latest.apk']);

function route(method, pattern, handler) {
  routes.push({ method, parts: pattern.split('/').filter(Boolean), handler });
}

function matchRoute(method, pathname) {
  const parts = pathname.split('/').filter(Boolean);
  for (const r of routes) {
    if (r.method !== method) continue;
    if (r.parts.length !== parts.length) continue;
    const params = {};
    let ok = true;
    for (let i = 0; i < r.parts.length; i++) {
      const p = r.parts[i];
      if (p.startsWith(':')) params[p.slice(1)] = decodeURIComponent(parts[i]);
      else if (p !== parts[i]) { ok = false; break; }
    }
    if (ok) return { handler: r.handler, params };
  }
  return null;
}

route('GET', '/', async () => ({
  service: 'myrouter',
  version: VERSION,
  message: 'My Router server شغال. الفحص على /api/v1/status',
  db: store ? store.kind : (DATABASE_URL ? 'postgres' : 'sqlite'),
  dbReady: Boolean(store)
}));

route('GET', '/api/v1/status', async () => {
  let dbOk = false;
  const dbKind = store ? store.kind : (DATABASE_URL ? 'postgres' : 'sqlite');
  if (store) {
    try {
      await store.get('SELECT 1 AS one');
      dbOk = true;
    } catch (err) {
      dbError = describeDbError(err);
    }
  }
  const body = {
    ok: dbOk,
    service: 'myrouter',
    version: VERSION,
    db: dbKind,
    dbError: dbOk ? null : (dbError ? dbError.message : 'لسه بيتصل بقاعدة البيانات'),
    time: new Date().toISOString()
  };
  if (!dbOk) return { status: 503, body };
  return body;
});

// آخر نسخة من التطبيق — التطبيق بيسأل عليه ويقارن برقم البناء بتاعه
/**
 * معلومات آخر نسخة. المصدر: public/latest.json المرفوع مع الريبو،
 * ومتغيرات البيئة APP_VERSION_CODE / APP_VERSION_NAME / APK_URL / APP_NOTE بتغلب عليه لو متظبطة.
 * لينك التحميل بيتحسب من الطلب نفسه، وبيتبعت بس لو ملف الـ APK موجود فعلًا
 * (عشان البوابة ما تقفلش حد على لينك مش شغال).
 */
route('GET', '/api/v1/app/latest', async (ctx) => {
  const channel = channelOf(ctx.url);
  const row = await releaseRow(channel);
  if (row) {
    return {
      versionCode: Number(row.version_code),
      versionName: String(row.version_name),
      apkUrl: apkUrlFor(ctx, channel),
      note: row.note || null,
      apkSize: Number(row.apk_size),
      sha256: row.sha256 || null,
      channel,
      source: 'db',
      serverVersion: VERSION
    };
  }
  if (channel === 'trial') {
    // قناة التجربة فاضية: بنقول كده صريح بدل ما نرجع نسخة القناة العامة كأنها تجربة
    return {
      versionCode: 0,
      versionName: null,
      apkUrl: null,
      note: 'مفيش نسخة على قناة التجربة لسه.',
      apkSize: null,
      channel,
      source: 'empty',
      serverVersion: VERSION
    };
  }
  const file = readLatestFile();
  const versionCode = Number(
    process.env.APP_VERSION_CODE || (file && file.versionCode) || APP_VERSION_CODE || 0
  );
  const versionName = String(
    process.env.APP_VERSION_NAME || (file && file.versionName) || APP_VERSION_NAME || ''
  ).trim();
  const note = String(process.env.APP_NOTE || (file && file.note) || APP_NOTE || '').trim();
  const apkPath = latestApkPath();
  const apkExists = fs.existsSync(apkPath);
  const base = publicBase(ctx.req);
  const apkUrl = (process.env.APK_URL || (apkExists && base ? base + '/download/latest.apk' : '')).trim();
  return {
    versionCode,
    versionName: versionName || null,
    apkUrl: apkUrl || null,
    note: note || null,
    apkSize: apkExists ? fs.statSync(apkPath).size : null,
    channel: 'public',
    source: file ? path.relative(__dirname, latestCache.file || LATEST_JSON) : 'env/default',
    serverVersion: VERSION
  };
});

/**
 * إعادة تعيين باسورد حساب (بمفتاح الأدمن) — للحالة اللي المستخدم نسي باسورده.
 * بياخد { username, password }، بيحدّث الهاش، وبيلغي كل جلسات الحساب القديمة.
 * الباسورد مش بيتسجل في أي لوج.
 */
route('POST', '/api/v1/admin/reset-password', async (ctx) => {
  if (!ADMIN_KEY) {
    throw new ApiError(503, 'admin_off', 'إعادة التعيين مش متظبطة على السيرفر (ADMIN_KEY)');
  }
  if (!sameSecret(ctx.req.headers['x-admin-key'], ADMIN_KEY)) {
    throw new ApiError(401, 'bad_key', 'مفتاح الأدمن غلط');
  }
  const body = await readJson(ctx.req);
  const username = requireString(body.username, 'username', 1, 40).trim();
  const password = requireString(body.password, 'password', 6, 128);
  const account = await store.get('SELECT id FROM accounts WHERE lower(username) = lower(?)', [username]);
  if (!account) throw new ApiError(404, 'no_account', 'مفيش حساب بالاسم ده');
  const salt = newSalt();
  const hash = hashPassword(password, salt);
  await store.run('UPDATE accounts SET pass_hash = ?, salt = ? WHERE id = ?', [hash, salt, account.id]);
  await store.run('UPDATE tokens SET revoked = 1 WHERE account_id = ?', [account.id]);
  return { ok: true, username: username, revokedTokens: true };
});

/**
 * قايمة أسماء الحسابات (بمفتاح الأدمن) — أسماء بس، من غير أي هاش أو بيانات.
 * بتستخدمها أداة الدعم عشان تعرف حساب مين محتاج إعادة تعيين.
 */
/**
 * قايمة رومات حساب (للإدارة) — أسماء + أكواد + أعضاء + استهلاك.
 * محتاجة x-admin-key.
 */
route('GET', '/api/v1/admin/rooms', async (ctx) => {
  if (!ADMIN_KEY) {
    throw new ApiError(503, 'admin_off', 'قايمة الرومات مش متظبطة على السيرفر (ADMIN_KEY)');
  }
  if (!sameSecret(ctx.req.headers['x-admin-key'], ADMIN_KEY)) {
    throw new ApiError(401, 'bad_admin_key', 'مفتاح الإدارة غلط');
  }
  const username = String(ctx.url.searchParams.get('username') || '').trim();
  const account = username
    ? await store.get('SELECT id, username FROM accounts WHERE lower(username) = lower(?)', [username])
    : null;
  if (username && !account) throw new ApiError(404, 'no_account', 'مفيش حساب بالاسم ده');

  const rows = account
    ? await store.all(
        `SELECT r.* FROM rooms r JOIN members m ON m.room_code = r.code
          WHERE m.account_id = ? ORDER BY m.joined_at DESC`,
        [account.id]
      )
    : await store.all('SELECT * FROM rooms ORDER BY created_at DESC');

  const out = [];
  for (const room of rows) {
    const members = await memberRows(room.code);
    const owner = await store.get('SELECT username FROM accounts WHERE id = ?', [room.owner_id]);
    out.push({
      code: room.code,
      name: room.name,
      owner: owner ? owner.username : null,
      deletedAt: room.deleted_at ? Number(room.deleted_at) : null,
      createdAt: Number(room.created_at),
      members: members.map((m) => ({
        username: m.username,
        device: m.device,
        usedBytes: Number(m.used_bytes || 0),
        quotaBytes: m.quota_bytes == null ? null : Number(m.quota_bytes)
      }))
    });
  }
  return { count: out.length, rooms: out };
});

/**
 * حذف روم نهائي (مش مهلة 7 أيام) — للإدارة بس.
 * body: { code, confirm: true }
 */
route('POST', '/api/v1/admin/rooms/delete', async (ctx) => {
  if (!ADMIN_KEY) {
    throw new ApiError(503, 'admin_off', 'الحذف مش متظبط على السيرفر (ADMIN_KEY)');
  }
  if (!sameSecret(ctx.req.headers['x-admin-key'], ADMIN_KEY)) {
    throw new ApiError(401, 'bad_admin_key', 'مفتاح الإدارة غلط');
  }
  const body = await readJson(ctx.req);
  const code = String(body.code || '').trim().toUpperCase();
  if (!code) throw new ApiError(400, 'invalid_field', 'الحقل code مطلوب');
  if (body.confirm !== true) {
    throw new ApiError(400, 'need_confirm', 'لازم confirm: true عشان الحذف نهائي');
  }
  const room = await store.get('SELECT * FROM rooms WHERE upper(code) = ?', [code]);
  if (!room) throw new ApiError(404, 'no_room', 'مفيش روم بالكود ده');
  await store.run('DELETE FROM usage_events WHERE room_code = ?', [code]);
  await store.run('DELETE FROM room_invites WHERE room_code = ?', [code]);
  await store.run('DELETE FROM members WHERE room_code = ?', [code]);
  await store.run('DELETE FROM rooms WHERE upper(code) = ?', [code]);
  return { ok: true, deleted: code, name: room.name };
});

route('GET', '/api/v1/admin/accounts', async (ctx) => {
  if (!ADMIN_KEY) {
    throw new ApiError(503, 'admin_off', 'القايمة مش متظبطة على السيرفر (ADMIN_KEY)');
  }
  if (!sameSecret(ctx.req.headers['x-admin-key'], ADMIN_KEY)) {
    throw new ApiError(401, 'bad_key', 'مفتاح الأدمن غلط');
  }
  const rows = await store.all(
    `SELECT a.username,
            (SELECT COUNT(*) FROM rooms r WHERE r.owner_id = a.id) AS rooms,
            (SELECT COUNT(*) FROM tokens t WHERE t.account_id = a.id AND t.revoked = 0) AS sessions
       FROM accounts a ORDER BY a.id`
  ).catch(() => null);
  const list = (rows || []).map((row) => ({
    username: row.username,
    rooms: Number(row.rooms || 0),
    sessions: Number(row.sessions || 0)
  }));
  return { count: list.length, accounts: list };
});

/** رفع نسخة جديدة على قناة (بمفتاح سري) — بيحل مكان اللي قبلها في نفس القناة. */
route('POST', '/api/v1/admin/release', async (ctx) => {
  if (!ADMIN_KEY) {
    throw new ApiError(503, 'admin_off', 'الرفع المباشر مش متظبط على السيرفر (ADMIN_KEY)');
  }
  if (!sameSecret(ctx.req.headers['x-admin-key'], ADMIN_KEY)) {
    throw new ApiError(401, 'bad_key', 'مفتاح الرفع غلط');
  }
  const channel = String(ctx.url.searchParams.get('channel') || '').trim().toLowerCase();
  if (channel !== 'public' && channel !== 'trial') {
    throw new ApiError(400, 'bad_channel', 'القناة لازم تكون public أو trial');
  }
  const versionCode = Number(ctx.url.searchParams.get('versionCode') || 0);
  const versionName = String(ctx.url.searchParams.get('versionName') || '').trim();
  const note = String(ctx.url.searchParams.get('note') || '').trim().slice(0, 400);
  if (!(versionCode > 0)) throw new ApiError(400, 'bad_version', 'versionCode مطلوب ورقم أكبر من صفر');
  if (!versionName) throw new ApiError(400, 'bad_version', 'versionName مطلوب');

  const apk = await readRaw(ctx.req, MAX_APK);
  if (!apk.length) throw new ApiError(400, 'empty_apk', 'مفيش ملف في الطلب — ابعت الـAPK كـ body خام');
  if (apk.slice(0, 2).toString('latin1') !== 'PK') {
    throw new ApiError(400, 'not_apk', 'الملف مش APK (لازم يبدأ بـ PK)');
  }
  const sha256 = crypto.createHash('sha256').update(apk).digest('hex');
  const size = apk.length;
  const ts = now();
  await store.run(
    'INSERT INTO app_releases (channel, version_code, version_name, note, apk, apk_size, sha256, created_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?) ' +
      'ON CONFLICT(channel) DO UPDATE SET version_code = ?, version_name = ?, note = ?, apk = ?, ' +
      'apk_size = ?, sha256 = ?, created_at = ?',
    [channel, versionCode, versionName, note, apk, size, sha256, ts,
      versionCode, versionName, note, apk, size, sha256, ts]
  );
  console.log('[myrouter] release ' + channel + ' v' + versionCode + ' (' + versionName + ') ' +
    Math.round(size / 1024) + 'KB sha256=' + sha256.slice(0, 16));
  return { ok: true, channel, versionCode, versionName, apkSize: size, sha256 };
});

/** قنوات التحديث وحالتها (للتشخيص). */
route('GET', '/api/v1/app/channels', async (ctx) => {
  const out = { trialEnabled: Boolean(TRIAL_CODE), uploadEnabled: Boolean(ADMIN_KEY), channels: [] };
  if (!store) return out;
  const rows = await store.all(
    'SELECT channel, version_code, version_name, apk_size, sha256, created_at FROM app_releases',
    []
  );
  out.channels = rows.map((r) => ({
    channel: r.channel,
    versionCode: Number(r.version_code),
    versionName: r.version_name,
    apkSize: Number(r.apk_size),
    sha256: r.sha256,
    createdAt: Number(r.created_at)
  }));
  return out;
});

route('GET', '/download/latest.apk', async (ctx) => serveApk(ctx, false));
route('HEAD', '/download/latest.apk', async (ctx) => serveApk(ctx, true));

// ترحيل بسيط: عمود وقت آخر تصفير للروم (best effort — لو موجود بالفعل بنتجاهل الخطأ)
async function ensureResetColumn() {
  for (const sql of [
    'ALTER TABLE rooms ADD COLUMN reset_at BIGINT',
    'ALTER TABLE rooms ADD COLUMN reset_at INTEGER'
  ]) {
    try {
      await store.run(sql);
      return;
    } catch (e) {
      // العمود موجود أو المحرك مش بيدعم الصيغة — بنكمل
    }
  }
}

route('POST', '/api/v1/accounts', async (ctx) => {
  const body = await readJson(ctx.req);
  const username = requireString(body.username, 'username', 3, 20);
  const password = requireString(body.password, 'password', 6, 128);
  if (!/^[\p{L}\p{N}_.-]+$/u.test(username)) {
    throw new ApiError(400, 'invalid_username', 'الاسم بحروف وأرقام بس');
  }
  const exists = await store.get('SELECT id FROM accounts WHERE lower(username) = lower(?)', [username]);
  if (exists) throw new ApiError(409, 'username_taken', 'الاسم ده مستخدم قبل كده');

  const salt = newSalt();
  const hash = hashPassword(password, salt);
  await store.run(
    'INSERT INTO accounts (username, pass_hash, salt, created_at) VALUES (?, ?, ?, ?)',
    [username, hash, salt, now()]
  );
  const account = await store.get('SELECT id FROM accounts WHERE lower(username) = lower(?)', [username]);
  const token = await createSession(Number(account.id), body.device);
  return { status: 201, body: { username, token } };
});

route('POST', '/api/v1/sessions', async (ctx) => {
  const body = await readJson(ctx.req);
  const username = requireString(body.username, 'username', 1, 40);
  const password = requireString(body.password, 'password', 1, 128);
  const account = await store.get('SELECT * FROM accounts WHERE lower(username) = lower(?)', [username]);
  if (!account) throw new ApiError(401, 'invalid_credentials', 'الاسم أو الباسورد غلط');
  const candidate = Buffer.from(hashPassword(password, account.salt), 'hex');
  const stored = Buffer.from(account.pass_hash, 'hex');
  if (candidate.length !== stored.length || !crypto.timingSafeEqual(candidate, stored)) {
    throw new ApiError(401, 'invalid_credentials', 'الاسم أو الباسورد غلط');
  }
  const token = await createSession(Number(account.id), body.device);
  return { username: account.username, token };
});

route('POST', '/api/v1/logout', async (ctx) => {
  const auth = await authFrom(ctx.req);
  await store.run('UPDATE tokens SET revoked = 1 WHERE id = ?', [auth.tokenId]);
  return { ok: true };
});

route('GET', '/api/v1/me', async (ctx) => {
  const auth = await authFrom(ctx.req);
  const room = await serializeRoom(await roomOfAccount(auth.accountId), auth.accountId);
  return { username: auth.username, room };
});

route('POST', '/api/v1/rooms', async (ctx) => {
  const auth = await authFrom(ctx.req);
  await purgeExpiredRooms();
  const body = await readJson(ctx.req);
  const name = requireString(body.name, 'name', 3, 40);
  const quotaGb = requireNumber(body.quotaGb ?? 20, 'quotaGb', 1, 10000);
  const device = typeof body.device === 'string' ? body.device.slice(0, 60) : '';
  const password = typeof body.password === 'string' ? body.password.trim() : '';

  if (password && (password.length < 4 || password.length > 64)) {
    throw new ApiError(400, 'invalid_password', 'باسورد الروم لازم يكون 4 حروف على الأقل');
  }
  const taken = await store.get('SELECT code FROM rooms WHERE lower(name) = lower(?)', [name]);
  if (taken) {
    throw new ApiError(409, 'room_name_taken', 'الاسم ده مستخدم قبل كده — اختار اسم تاني');
  }

  let code = newRoomCode();
  let guard = 0;
  while ((await roomByCode(code)) && guard < 50) {
    code = newRoomCode();
    guard++;
  }

  const salt = password ? newSalt() : null;
  const hash = password ? hashPassword(password, salt) : null;
  await store.run(
    'INSERT INTO rooms (code, name, owner_id, created_at, pass_hash, pass_salt) VALUES (?, ?, ?, ?, ?, ?)',
    [code, name, auth.accountId, now(), hash, salt]
  );
  await store.run('DELETE FROM members WHERE account_id = ?', [auth.accountId]);
  await store.run(
    `INSERT INTO members (room_code, account_id, device, quota_bytes, used_bytes, joined_at)
     VALUES (?, ?, ?, ?, 0, ?)`,
    [code, auth.accountId, device, gbToBytes(quotaGb), now()]
  );
  return { status: 201, body: await serializeRoom(await roomByCode(code), auth.accountId) };
});

route('POST', '/api/v1/rooms/join', async (ctx) => {
  const auth = await authFrom(ctx.req);
  await purgeExpiredRooms();
  const body = await readJson(ctx.req);
  const device = typeof body.device === 'string' ? body.device.slice(0, 60) : '';
  const quotaGb = requireNumber(body.quotaGb ?? 20, 'quotaGb', 1, 10000);

  let room = null;
  let invite = null;
  if (typeof body.invite === 'string' && body.invite.trim()) {
    // الطريقة التالتة: كود دخول سريع من QR (مرة واحدة، دقيقتين)
    invite = await store.get('SELECT * FROM room_invites WHERE code = ?', [
      body.invite.trim().toUpperCase()
    ]);
    if (!invite) {
      throw new ApiError(404, 'invite_not_found', 'الكود ده مش موجود — اطلب من صاحب الروم كود جديد');
    }
    if (invite.used_at) {
      throw new ApiError(410, 'invite_used', 'الكود ده اتستخدم قبل كده — اطلب كود جديد');
    }
    if (Number(invite.expires_at) < now()) {
      throw new ApiError(410, 'invite_expired', 'الكود ده انتهت صلاحيته — اطلب كود جديد');
    }
    room = await roomByCode(invite.room_code);
    if (!room || room.deleted_at) {
      throw new ApiError(404, 'room_not_found', 'الروم دي مش موجودة');
    }
  } else if (typeof body.name === 'string' && body.name.trim()) {
    // الطريقة الجديدة: اسم الروم + الباسورد اللي المتحكم اختارهم
    const roomName = requireString(body.name, 'name', 3, 40);
    const password = typeof body.password === 'string' ? body.password : '';
    room = await store.get('SELECT * FROM rooms WHERE lower(name) = lower(?)', [roomName]);
    if (!room) throw new ApiError(404, 'room_not_found', 'مفيش روم بالاسم ده');
    if (room.pass_hash) {
      if (!password || hashPassword(password, room.pass_salt) !== room.pass_hash) {
        throw new ApiError(401, 'wrong_room_password', 'باسورد الروم غلط');
      }
    }
  } else {
    // توافق مع النسخ القديمة اللي بتدخل بالكود
    const code = requireString(body.code, 'code', 4, 12).toUpperCase();
    room = await roomByCode(code);
    if (!room) throw new ApiError(404, 'room_not_found', 'مفيش روم بالكود ده');
  }

  // باج 1.8.1: كان بيمسح عضوية الحساب من كل الرومات (بما فيها الروم دي) وبعدين يدخلها
  // من غير transaction — فلو طلبين انضمام وصلوا مع بعض، العضوية كانت بتضيع خالص.
  // دلوقتي بنمسح العضويات التانية بس، وبنستخدم upsert للروم دي.
  await store.run('DELETE FROM members WHERE account_id = ? AND room_code <> ?', [
    auth.accountId,
    room.code
  ]);
  const existing = await store.get(
    'SELECT id FROM members WHERE room_code = ? AND account_id = ?',
    [room.code, auth.accountId]
  );
  if (existing) {
    await store.run('UPDATE members SET device = ? WHERE id = ?', [device, existing.id]);
  } else {
    await store.run(
      `INSERT INTO members (room_code, account_id, device, quota_bytes, used_bytes, joined_at)
       VALUES (?, ?, ?, ?, 0, ?)`,
      [room.code, auth.accountId, device, gbToBytes(quotaGb), now()]
    );
  }
  if (invite) {
    await store.run('UPDATE room_invites SET used_at = ? WHERE code = ?', [now(), invite.code]);
  }
  return serializeRoom(await roomByCode(room.code), auth.accountId);
});

route('GET', '/api/v1/rooms/current', async (ctx) => {
  const auth = await authFrom(ctx.req);
  await purgeExpiredRooms();
  const room = await roomOfAccount(auth.accountId);
  if (!room) throw new ApiError(404, 'no_room', 'انت مش في روم');
  return serializeRoom(room, auth.accountId);
});

route('POST', '/api/v1/usage', async (ctx) => {
  const auth = await authFrom(ctx.req);
  const body = await readJson(ctx.req);
  // سقف أمان: أي رفعة واحدة أقصاها 200 ميجا. الرقم الأكبر من كده مش استهلاك
  // حقيقي في رفعة واحدة — غالبًا فرق قديم اتحسب غلط (حصل فعلًا: 3.2 جيجا بعد تصفير).
  const MAX_DELTA = 200 * 1024 * 1024;
  const requested = Math.round(requireNumber(body.bytes, 'bytes', 0, 1e15));
  const bytes = Math.min(requested, MAX_DELTA);
  const room = await roomOfAccount(auth.accountId);
  if (!room) throw new ApiError(404, 'no_room', 'انت مش في روم');

  await store.run(
    'UPDATE members SET used_bytes = used_bytes + ?, last_report_at = ? WHERE room_code = ? AND account_id = ?',
    [bytes, now(), room.code, auth.accountId]
  );
  await store.run(
    'INSERT INTO usage_events (room_code, account_id, bytes, created_at) VALUES (?, ?, ?, ?)',
    [room.code, auth.accountId, bytes, now()]
  );

  const rows = await memberRows(room.code);
  const member = rows.find((m) => Number(m.account_id) === Number(auth.accountId));
  return {
    addedBytes: bytes,
    member: publicMember(member, room.owner_id),
    room: await serializeRoom(room, auth.accountId)
  };
});

route('PATCH', '/api/v1/rooms/members/:username', async (ctx) => {
  const auth = await authFrom(ctx.req);
  const body = await readJson(ctx.req);
  const quotaGb = requireNumber(body.quotaGb, 'quotaGb', 1, 10000);
  const room = await roomOfAccount(auth.accountId);
  if (!room) throw new ApiError(404, 'no_room', 'انت مش في روم');
  if (Number(room.owner_id) !== Number(auth.accountId)) {
    throw new ApiError(403, 'not_owner', 'التعديل ده للمتحكم بس');
  }

  const target = await store.get(
    `SELECT m.id FROM members m JOIN accounts a ON a.id = m.account_id
      WHERE m.room_code = ? AND lower(a.username) = lower(?)`,
    [room.code, ctx.params.username]
  );
  if (!target) throw new ApiError(404, 'member_not_found', 'مفيش عضو بالاسم ده في الروم');

  await store.run('UPDATE members SET quota_bytes = ? WHERE id = ?', [gbToBytes(quotaGb), target.id]);
  return serializeRoom(room);
});

route('POST', '/api/v1/rooms/credentials', async (ctx) => {
  const auth = await authFrom(ctx.req);
  const body = await readJson(ctx.req);
  const room = await roomOfAccount(auth.accountId);
  if (!room) throw new ApiError(404, 'no_room', 'انت مش في روم');
  if (Number(room.owner_id) !== Number(auth.accountId)) {
    throw new ApiError(403, 'not_owner', 'تغيير بيانات الروم للمتحكم بس');
  }

  if (typeof body.name === 'string' && body.name.trim()) {
    const name = requireString(body.name, 'name', 3, 40);
    const taken = await store.get(
      'SELECT code FROM rooms WHERE lower(name) = lower(?) AND code <> ?',
      [name, room.code]
    );
    if (taken) throw new ApiError(409, 'room_name_taken', 'الاسم ده مستخدم قبل كده — اختار اسم تاني');
    await store.run('UPDATE rooms SET name = ? WHERE code = ?', [name, room.code]);
  }

  if (typeof body.password === 'string' && body.password.trim()) {
    const password = body.password.trim();
    if (password.length < 4 || password.length > 64) {
      throw new ApiError(400, 'invalid_password', 'باسورد الروم لازم يكون 4 حروف على الأقل');
    }
    const salt = newSalt();
    await store.run(
      'UPDATE rooms SET pass_hash = ?, pass_salt = ? WHERE code = ?',
      [hashPassword(password, salt), salt, room.code]
    );
  }

  return serializeRoom(await roomByCode(room.code), auth.accountId);
});

route('POST', '/api/v1/rooms/reset', async (ctx) => {
  const auth = await authFrom(ctx.req);
  const room = await roomOfAccount(auth.accountId);
  if (!room) throw new ApiError(404, 'no_room', 'انت مش في روم');
  if (Number(room.owner_id) !== Number(auth.accountId)) {
    throw new ApiError(403, 'not_owner', 'التصفير للمتحكم بس');
  }
  await store.run('UPDATE members SET used_bytes = 0, last_report_at = NULL WHERE room_code = ?', [room.code]);
  await ensureResetColumn();
  try {
    await store.run('UPDATE rooms SET reset_at = ? WHERE code = ?', [now(), room.code]);
  } catch (e) {
    // لو الترحيل مش مدعوم، التصفير نفسه لسه شغال
  }
  return serializeRoom(room, auth.accountId);
});

route('POST', '/api/v1/rooms/leave', async (ctx) => {
  const auth = await authFrom(ctx.req);
  await store.run('DELETE FROM members WHERE account_id = ?', [auth.accountId]);
  return { ok: true };
});

/**
 * كود دخول سريع للمتحكم: التطبيق بيعرضه كـ QR، والعضو الجديد بيمسحه بالكاميرا.
 * الكود بيستخدم مرة واحدة وصلاحيته دقيقتين، ومش بيبقى فيه اسم الروم ولا باسورده.
 */
route('POST', '/api/v1/rooms/invites', async (ctx) => {
  const auth = await authFrom(ctx.req);
  await purgeExpiredRooms();
  const room = await roomOfAccount(auth.accountId);
  if (!room) throw new ApiError(404, 'no_room', 'انت مش في روم');
  if (Number(room.owner_id) !== Number(auth.accountId)) {
    throw new ApiError(403, 'not_owner', 'كود الدخول السريع لصاحب الروم بس');
  }
  // كود واحد شغال في المرة: أي كود قديم لسه مستخدمش بيتشال
  await store.run('DELETE FROM room_invites WHERE room_code = ? AND used_at IS NULL', [room.code]);

  let code = newInviteCode();
  let guard = 0;
  while ((await store.get('SELECT code FROM room_invites WHERE code = ?', [code])) && guard < 20) {
    code = newInviteCode();
    guard++;
  }
  const expiresAt = now() + INVITE_TTL_MS;
  await store.run(
    'INSERT INTO room_invites (code, room_code, created_by, expires_at, used_at) VALUES (?, ?, ?, ?, NULL)',
    [code, room.code, auth.accountId, expiresAt]
  );
  return {
    code,
    expiresAt,
    ttlSeconds: Math.round(INVITE_TTL_MS / 1000),
    roomName: room.name
  };
});

/**
 * حذف الروم: بتتشال من كل الأجهزة فورًا، وبتفضل في مهلة 7 أيام صاحبها يقدر يرجّعها.
 * بعد المهلة بتتمسح نهائيًا مع الأعضاء والاستهلاك.
 */
route('DELETE', '/api/v1/rooms', async (ctx) => {
  const auth = await authFrom(ctx.req);
  const room = await roomOfAccount(auth.accountId);
  if (!room) throw new ApiError(404, 'no_room', 'انت مش في روم');
  if (Number(room.owner_id) !== Number(auth.accountId)) {
    throw new ApiError(403, 'not_owner', 'حذف الروم لصاحبها بس');
  }
  const deletedAt = now();
  await store.run('UPDATE rooms SET deleted_at = ? WHERE code = ?', [deletedAt, room.code]);
  await store.run('DELETE FROM room_invites WHERE room_code = ?', [room.code]);
  return {
    ok: true,
    name: room.name,
    deletedAt,
    purgeAfter: deletedAt + DELETE_GRACE_MS,
    graceDays: 7
  };
});

/** التراجع عن الحذف خلال 7 أيام. */
route('POST', '/api/v1/rooms/restore', async (ctx) => {
  const auth = await authFrom(ctx.req);
  await purgeExpiredRooms();
  const room = await deletedRoomOfOwner(auth.accountId);
  if (!room) {
    throw new ApiError(404, 'nothing_to_restore', 'مفيش روم في مهلة الحذف — المهلة 7 أيام وخلصت');
  }
  await store.run('UPDATE rooms SET deleted_at = NULL WHERE code = ?', [room.code]);
  return serializeRoom(await roomByCode(room.code), auth.accountId);
});

/** حالة الحذف: هل في روم لصاحبها في مهلة التراجع، وفاضل كام يوم. */
route('GET', '/api/v1/rooms/deleted', async (ctx) => {
  const auth = await authFrom(ctx.req);
  await purgeExpiredRooms();
  const room = await deletedRoomOfOwner(auth.accountId);
  if (!room) return { deleted: null };
  const deletedAt = Number(room.deleted_at);
  const purgeAfter = deletedAt + DELETE_GRACE_MS;
  return {
    deleted: {
      code: room.code,
      name: room.name,
      deletedAt,
      purgeAfter,
      daysLeft: Math.max(0, Math.ceil((purgeAfter - now()) / 86400000))
    }
  };
});

// ---------------------------------------------------------------- server

function isUniqueViolation(err) {
  const code = err && (err.code || err.errno);
  const message = String((err && err.message) || '');
  return code === '23505' || code === 'SQLITE_CONSTRAINT_UNIQUE' || /UNIQUE constraint failed/i.test(message);
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'content-type, authorization',
      'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS',
      'access-control-max-age': '600'
    });
    res.end();
    return;
  }
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    const found = matchRoute(req.method, url.pathname);
    if (!found) throw new ApiError(404, 'not_found', 'المسار ده مش موجود');
    if (!store && !PUBLIC_WITHOUT_DB.has(url.pathname)) {
      throw new ApiError(503, 'db_unavailable',
        dbError ? dbError.message : 'قاعدة البيانات لسه بتتظبط، جرّب بعد شوية');
    }
    const result = await found.handler({ req, res, params: found.params, url });
    if (result && result.raw) return; // المعالج كتب الرد بنفسه (تنزيل ملف)
    if (result && typeof result === 'object' && 'status' in result && 'body' in result) {
      send(res, result.status, result.body);
    } else {
      send(res, 200, result ?? { ok: true });
    }
  } catch (err) {
    if (err instanceof ApiError) {
      send(res, err.status, { error: err.code, message: err.message });
    } else if (isUniqueViolation(err)) {
      send(res, 409, { error: 'username_taken', message: 'الاسم ده مستخدم قبل كده' });
    } else {
      console.error('[myrouter] unhandled', err);
      send(res, 500, { error: 'server_error', message: 'حصلت مشكلة في السيرفر' });
    }
  }
});

function start() {
  const mode = DATABASE_URL ? 'postgres' : 'sqlite';
  server.on('error', (err) => {
    fail('مش قادرين نفتح البورت ' + PORT + ' (' + (err.code || err.message) + ')');
  });
  // البورت الأول، وبعدها قاعدة البيانات — عشان أي مشكلة في الداتا تبان في اللوج مش كأنها مشكلة بورت
  server.listen(PORT, HOST, () => {
    console.log('[myrouter] v' + VERSION + ' up on port ' + PORT +
      ' (node ' + process.version + ', host ' + HOST + ', db mode ' + mode + ')');
    if (!DATABASE_URL) {
      console.log('[myrouter] ! DATABASE_URL مش متظبط — البيانات في ملف محلي وهتتمسح مع أي نشر جديد على استضافة بدون قرص.');
    }
    initStoreWithRetry();
  });
}

process.on('unhandledRejection', (err) => {
  console.error('[myrouter] ! unhandled: ' + ((err && err.message) || err));
});

process.on('SIGTERM', async () => {
  try {
    if (store) await store.close();
  } catch (err) {
    // متهملش
  }
  process.exit(0);
});

if (require.main === module) {
  start();
}

module.exports = { server, start, openStore, get store() { return store; } };
