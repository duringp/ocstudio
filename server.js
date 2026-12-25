#!/usr/bin/env node
/**
 * 海洋手柄工坊（v2.1）· 定制手柄在线选配与出单系统 —— 后端服务
 *
 * - 零第三方依赖：node:http + node:sqlite（Node >= 22.13）+ node:crypto；
 *   若运行环境没有 node:sqlite，会自动回退尝试 better-sqlite3（npm i better-sqlite3）。
 * - 仅监听 127.0.0.1:8090，同时托管静态资源（白名单）与 /api/* 路由；
 *   线上由 Nginx 将 https://<host>/order/ 反代至此（proxy_pass 末尾带 / 会剥离 /order 前缀）。
 * - 前后端同构：直接复用 ./js/catalog.js 与 ./js/catalog-v2.js，服务端独立完成 L1~L4 动态校验、
 *   自选互斥序号（mutexGroup 1~99）冲突拦截、软下架拦截、权威算价与不可变 BOM 快照。
 * - 后台互斥序号绝对隔离：数字 mutexGroup 仅在 /api/admin/* 出现；GET /api/catalog 与 window.__JH_CATALOG__
 *   统一调用 JH_V2.buildPublicCatalog 脱敏为无数字匿名组键 mutexToken（mx_a / mx_b…）。
 * - 单顾客最多同时保留 3 笔进行中订单（已收货 / 已取消释放额度）；已发货与已收货删单绝不退回库存。
 */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { JH_CONFIG, JH_CALC, ORDER_STATUSES, PRICE_TABLES } = require('./js/catalog.js');
globalThis.JH_CONFIG = JH_CONFIG;
globalThis.JH_CALC = JH_CALC;
const JH_V2 = require('./js/catalog-v2.js');

// ============================================================================
// 配置
// ============================================================================
const ROOT_DIR = __dirname;
const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT) || 8090;
const DB_PATH = path.resolve(process.env.DB_PATH || path.join(ROOT_DIR, 'data', 'studio.db'));
const PUBLIC_BASE_PATH = normalizePrefix(process.env.PUBLIC_BASE_PATH || '');
const INITIAL_ADMIN_PASSWORD = process.env.JH_ADMIN_INITIAL_PASSWORD || '*******';
const FORCE_SECURE_COOKIE = process.env.COOKIE_SECURE === '1';

const SERVICE_NAME = 'jinghai-studio-order';
const APP_VERSION = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8')).version || '2.1.0'; } catch { return '2.1.0'; }
})();
const BOOT_ID = crypto.randomBytes(4).toString('hex');
const STARTED_AT = Date.now();
const SCHEMA_VERSION = 4;

const SESSION_COOKIE = 'jh_admin_sid';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const CID_COOKIE = 'jh_cid';
const CID_MAX_AGE_SEC = 365 * 24 * 60 * 60;
const MAX_ACTIVE_ORDERS = JH_V2.MAX_ACTIVE_ORDERS || 3;

const LOGIN_MAX_FAILS = 5;
const LOGIN_LOCK_MS = 60 * 1000;
const LOOKUP_MAX_FAILS = 5;
const LOOKUP_LOCK_MS = 60 * 1000;
const LOOKUP_CODE_MAX_FAILS = 10;
const LOOKUP_CODE_LOCK_MS = 15 * 60 * 1000;

const ORDER_RATE_LIMIT = 15;
const LOOKUP_RATE_LIMIT = 20;
const MINE_RATE_LIMIT = 60;
const MUTATE_RATE_LIMIT = 20;
const RATE_WINDOW_MS = 60 * 1000;
const IDEMPOTENT_WINDOW_MS = 10 * 60 * 1000;
const MAX_TOKENS_PER_ORDER = 20;

const MAX_BODY_BYTES = 64 * 1024;
const MAX_CATALOG_BODY_BYTES = 512 * 1024;
const MAX_MEDIA_BODY_BYTES = 8 * 1024 * 1024;
const MAX_MEDIA_RAW_BYTES = 5 * 1024 * 1024;

const SEED_MEDIA_DIR = path.join(ROOT_DIR, 'assets', 'seed-media');
const ALLOWED_MEDIA_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const BEIJING_TZ = 'Asia/Shanghai';

const NODE_ID_RE = /^[a-zA-Z0-9_-]{2,64}$/;
const MEDIA_KEY_RE = /^[a-z0-9_]{2,64}$/;
const SKU_CODE_RE = /^[A-Z0-9_]{2,24}$/;
const CID_RE = /^cid_[0-9a-f]{32}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor', 'tostring', 'valueof', 'hasownproperty']);

function isSafeIdentifier(raw, re = NODE_ID_RE) {
  if (typeof raw !== 'string') return false;
  const s = raw.trim();
  if (!re.test(s)) return false;
  return !FORBIDDEN_KEYS.has(s.toLowerCase());
}

function normalizePrefix(p) {
  const s = String(p || '').trim();
  if (!s || s === '/') return '';
  if (!/^\/[A-Za-z0-9._~\-/]*$/.test(s)) return '';
  return s.replace(/\/+$/, '');
}

// ============================================================================
// 数据库层（node:sqlite 优先，better-sqlite3 兜底）
// ============================================================================
function openDatabase(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    const { DatabaseSync } = require('node:sqlite');
    return new DatabaseSync(file);
  } catch (err) {
    try {
      const BetterSqlite = require('better-sqlite3');
      return new BetterSqlite(file);
    } catch {
      console.error('[FATAL] 当前 Node 版本不支持 node:sqlite，且未安装 better-sqlite3。请升级到 Node >= 22.13 或执行 npm i better-sqlite3');
      throw err;
    }
  }
}

const db = openDatabase(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');
db.exec('PRAGMA busy_timeout = 5000;');
db.exec('PRAGMA synchronous = NORMAL;');

/** 单个 SQLite IMMEDIATE 事务内原子执行 fn */
function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

db.exec(`
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS inventory (
  code       TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  unit       TEXT NOT NULL,
  stock      INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS orders (
  id                   TEXT PRIMARY KEY,
  code                 TEXT NOT NULL UNIQUE,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL,
  customer_updated_at  TEXT NOT NULL DEFAULT '',
  version              INTEGER NOT NULL DEFAULT 1,
  customer_name        TEXT NOT NULL,
  contact              TEXT NOT NULL DEFAULT '',
  remark               TEXT NOT NULL DEFAULT '',
  state_json           TEXT NOT NULL,
  base_price           INTEGER NOT NULL,
  addon_total          INTEGER NOT NULL,
  total_price          INTEGER NOT NULL,
  admin_adjust         REAL NOT NULL DEFAULT 0,
  admin_adjust_note    TEXT NOT NULL DEFAULT '',
  internal_switch_note TEXT NOT NULL DEFAULT '',
  status               TEXT NOT NULL DEFAULT '待确认',
  stock_deducted       INTEGER NOT NULL DEFAULT 0,
  customer_modified    INTEGER NOT NULL DEFAULT 0,
  customer_modified_at TEXT NOT NULL DEFAULT '',
  customer_action      TEXT NOT NULL DEFAULT '',
  pin_enc              TEXT NOT NULL DEFAULT '',
  quote_json           TEXT NOT NULL DEFAULT '',
  client_ip            TEXT NOT NULL DEFAULT '',
  client_fp            TEXT NOT NULL DEFAULT '',
  service_type         TEXT NOT NULL DEFAULT 'ps4_mod',
  v2_state_json        TEXT NOT NULL DEFAULT '',
  bom_json             TEXT NOT NULL DEFAULT '',
  customer_cid         TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_orders_created ON orders (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_fp ON orders (client_ip, client_fp, created_at);

CREATE TABLE IF NOT EXISTS order_revisions (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id      TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  version       INTEGER NOT NULL,
  at            TEXT NOT NULL,
  by            TEXT NOT NULL,
  action        TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  contact       TEXT NOT NULL DEFAULT '',
  remark        TEXT NOT NULL DEFAULT '',
  state_json    TEXT NOT NULL,
  v2_state_json TEXT NOT NULL DEFAULT '',
  total_price   INTEGER NOT NULL,
  UNIQUE(order_id, version)
);
CREATE INDEX IF NOT EXISTS idx_revisions_order ON order_revisions (order_id, version DESC);

CREATE TABLE IF NOT EXISTS order_tokens (
  token_hash TEXT PRIMARY KEY,
  order_id   TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_order_tokens_order ON order_tokens (order_id, created_at DESC);

CREATE TABLE IF NOT EXISTS order_seq (
  day  TEXT PRIMARY KEY,
  last INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  ip         TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_sessions_exp ON sessions (expires_at);

CREATE TABLE IF NOT EXISTS media_assets (
  key          TEXT PRIMARY KEY,
  service_type TEXT NOT NULL DEFAULT 'ps4_mod',
  title        TEXT NOT NULL DEFAULT '',
  caption      TEXT NOT NULL DEFAULT '',
  mime_type    TEXT NOT NULL DEFAULT '',
  data         BLOB,
  etag         TEXT NOT NULL DEFAULT '',
  video_url    TEXT NOT NULL DEFAULT '',
  updated_at   TEXT NOT NULL
);
`);

// ---------- 老库平滑结构迁移（在 prepare SQL 前完成表结构与列升级，幂等可重入） ----------
function migrateDatabaseStructure() {
  tx(() => {
    // 1. orders 表缺失列补齐（兼容 v0/v1/v2/v3 -> v4）
    const orderCols = new Set(db.prepare('PRAGMA table_info(orders)').all().map((r) => r.name));
    const addOrderCols = [
      ['contact', "TEXT NOT NULL DEFAULT ''"],
      ['version', 'INTEGER NOT NULL DEFAULT 1'],
      ['customer_updated_at', "TEXT NOT NULL DEFAULT ''"],
      ['customer_modified', 'INTEGER NOT NULL DEFAULT 0'],
      ['customer_modified_at', "TEXT NOT NULL DEFAULT ''"],
      ['customer_action', "TEXT NOT NULL DEFAULT ''"],
      ['pin_enc', "TEXT NOT NULL DEFAULT ''"],
      ['quote_json', "TEXT NOT NULL DEFAULT ''"],
      ['service_type', "TEXT NOT NULL DEFAULT 'ps4_mod'"],
      ['v2_state_json', "TEXT NOT NULL DEFAULT ''"],
      ['bom_json', "TEXT NOT NULL DEFAULT ''"],
      ['customer_cid', "TEXT NOT NULL DEFAULT ''"]
    ];
    addOrderCols.forEach(([name, def]) => {
      if (!orderCols.has(name)) {
        db.exec(`ALTER TABLE orders ADD COLUMN ${name} ${def}`);
      }
    });

    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_orders_service_status ON orders (service_type, status);
      CREATE INDEX IF NOT EXISTS idx_orders_customer_active ON orders (status, customer_cid);
      CREATE INDEX IF NOT EXISTS idx_orders_contact_active ON orders (status, contact);
    `);

    // 2. order_revisions 表补齐 v2_state_json
    const revCols = new Set(db.prepare('PRAGMA table_info(order_revisions)').all().map((r) => r.name));
    if (!revCols.has('v2_state_json')) {
      db.exec("ALTER TABLE order_revisions ADD COLUMN v2_state_json TEXT NOT NULL DEFAULT ''");
    }

    // 3. media_assets 表平滑重建为 v4（允许 data BLOB 为 NULL + 新增 service_type / video_url）
    const mediaInfo = db.prepare('PRAGMA table_info(media_assets)').all();
    const mediaColMap = new Map(mediaInfo.map((c) => [c.name, c]));
    const dataCol = mediaColMap.get('data');
    const needsMediaRebuild = !mediaColMap.has('service_type')
      || !mediaColMap.has('video_url')
      || Boolean(dataCol && Number(dataCol.notnull) === 1);

    if (needsMediaRebuild) {
      const hasSvc = mediaColMap.has('service_type');
      const hasVid = mediaColMap.has('video_url');
      db.exec(`
        DROP TABLE IF EXISTS media_assets_v4;
        CREATE TABLE media_assets_v4 (
          key          TEXT PRIMARY KEY,
          service_type TEXT NOT NULL DEFAULT 'ps4_mod',
          title        TEXT NOT NULL DEFAULT '',
          caption      TEXT NOT NULL DEFAULT '',
          mime_type    TEXT NOT NULL DEFAULT '',
          data         BLOB,
          etag         TEXT NOT NULL DEFAULT '',
          video_url    TEXT NOT NULL DEFAULT '',
          updated_at   TEXT NOT NULL
        );
        INSERT OR IGNORE INTO media_assets_v4 (key, service_type, title, caption, mime_type, data, etag, video_url, updated_at)
        SELECT
          key,
          ${hasSvc ? "COALESCE(NULLIF(service_type, ''), 'ps4_mod')" : "'ps4_mod'"},
          COALESCE(title, ''),
          COALESCE(caption, ''),
          COALESCE(mime_type, ''),
          data,
          COALESCE(etag, ''),
          ${hasVid ? "COALESCE(video_url, '')" : "''"},
          updated_at
        FROM media_assets;
        DROP TABLE media_assets;
        ALTER TABLE media_assets_v4 RENAME TO media_assets;
      `);
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_media_service ON media_assets (service_type);');
  });
}
migrateDatabaseStructure();

const stmt = {
  getSetting: db.prepare('SELECT value FROM settings WHERE key = ?'),
  setSetting: db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),

  invAll: db.prepare('SELECT code, name, unit, stock FROM inventory ORDER BY sort_order ASC, code ASC'),
  invOne: db.prepare('SELECT code, name, unit, stock FROM inventory WHERE code = ?'),
  invCount: db.prepare('SELECT COUNT(*) AS n FROM inventory'),
  invMaxSort: db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS m FROM inventory'),
  invInsertNew: db.prepare('INSERT INTO inventory (code, name, unit, stock, sort_order) VALUES (?, ?, ?, ?, ?)'),
  invInsertIgnore: db.prepare(`INSERT INTO inventory (code, name, unit, stock, sort_order) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(code) DO UPDATE SET name = excluded.name, unit = excluded.unit, sort_order = excluded.sort_order`),
  invUpsertDefault: db.prepare(`INSERT INTO inventory (code, name, unit, stock, sort_order) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(code) DO UPDATE SET name = excluded.name, unit = excluded.unit, stock = excluded.stock, sort_order = excluded.sort_order`),
  invSetStock: db.prepare('UPDATE inventory SET stock = ? WHERE code = ?'),
  invAddStock: db.prepare('UPDATE inventory SET stock = stock + ? WHERE code = ?'),
  invDeleteCode: db.prepare('DELETE FROM inventory WHERE code = ?'),

  seqNext: db.prepare('INSERT INTO order_seq (day, last) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET last = last + 1 RETURNING last'),
  seqMaxExistingForDay: db.prepare('SELECT code FROM orders WHERE code LIKE ? ORDER BY LENGTH(code) DESC, code DESC LIMIT 1'),

  orderInsert: db.prepare(`INSERT INTO orders
    (id, code, created_at, updated_at, customer_updated_at, version, customer_name, contact, remark, state_json,
     base_price, addon_total, total_price, admin_adjust, admin_adjust_note, internal_switch_note,
     status, stock_deducted, customer_modified, customer_modified_at, customer_action, pin_enc, quote_json,
     client_ip, client_fp, service_type, v2_state_json, bom_json, customer_cid)
    VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, 0, '', '', '待确认', 0, 0, '', '', ?, ?, ?, ?, ?, ?, ?, ?)`),
  orderById: db.prepare('SELECT * FROM orders WHERE id = ?'),
  orderByCode: db.prepare('SELECT * FROM orders WHERE code = ?'),
  orderFindIdempotent: db.prepare("SELECT * FROM orders WHERE client_ip = ? AND client_fp = ? AND created_at >= ? AND version = 1 AND status != '已取消' ORDER BY created_at DESC LIMIT 1"),
  orderActiveByCid: db.prepare("SELECT id, code, created_at FROM orders WHERE status NOT IN ('已取消', '已收货') AND customer_cid != '' AND customer_cid = ?"),
  orderActiveWithContact: db.prepare("SELECT id, code, contact, created_at FROM orders WHERE status NOT IN ('已取消', '已收货') AND contact != ''"),
  orderActiveByIpName: db.prepare("SELECT id, code, created_at FROM orders WHERE status NOT IN ('已取消', '已收货') AND client_ip = ? AND customer_name = ?"),

  orderUpdateAdmin: db.prepare(`UPDATE orders SET
    status = ?, admin_adjust = ?, admin_adjust_note = ?, internal_switch_note = ?, stock_deducted = ?,
    customer_modified = ?, customer_action = ?, bom_json = ?, updated_at = ?
    WHERE id = ?`),
  orderUpdateByCustomer: db.prepare(`UPDATE orders SET
    customer_name = ?, contact = ?, remark = ?, state_json = ?, v2_state_json = ?, bom_json = ?,
    base_price = ?, addon_total = ?, total_price = ?, admin_adjust = ?, quote_json = ?,
    version = ?, updated_at = ?, customer_updated_at = ?,
    customer_modified = 1, customer_modified_at = ?, customer_action = 'edit'
    WHERE id = ?`),
  orderCancelByCustomer: db.prepare(`UPDATE orders SET
    status = '已取消', version = ?, updated_at = ?, customer_updated_at = ?,
    customer_modified = 1, customer_modified_at = ?, customer_action = 'cancel'
    WHERE id = ?`),
  orderAck: db.prepare('UPDATE orders SET customer_modified = 0 WHERE id = ?'),
  orderSetPin: db.prepare('UPDATE orders SET pin_enc = ?, updated_at = ? WHERE id = ?'),
  orderDelete: db.prepare('DELETE FROM orders WHERE id = ?'),

  revInsert: db.prepare(`INSERT INTO order_revisions
    (order_id, version, at, by, action, customer_name, contact, remark, state_json, v2_state_json, total_price)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
  revByOrder: db.prepare('SELECT version, at, by, action, customer_name, contact, remark, state_json, v2_state_json, total_price FROM order_revisions WHERE order_id = ? ORDER BY version DESC'),

  tokInsert: db.prepare('INSERT OR REPLACE INTO order_tokens (token_hash, order_id, created_at) VALUES (?, ?, ?)'),
  tokGet: db.prepare('SELECT order_id FROM order_tokens WHERE token_hash = ?'),
  tokPrune: db.prepare(`DELETE FROM order_tokens WHERE order_id = ? AND token_hash NOT IN (
    SELECT token_hash FROM order_tokens WHERE order_id = ? ORDER BY created_at DESC LIMIT ?
  )`),

  sessInsert: db.prepare('INSERT INTO sessions (token_hash, created_at, expires_at, ip) VALUES (?, ?, ?, ?)'),
  sessGet: db.prepare('SELECT token_hash, expires_at FROM sessions WHERE token_hash = ?'),
  sessDelete: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
  sessDeleteOthers: db.prepare('DELETE FROM sessions WHERE token_hash <> ?'),
  sessPurge: db.prepare('DELETE FROM sessions WHERE expires_at <= ?'),

  mediaMetaAll: db.prepare(`SELECT key, service_type, title, caption, mime_type,
    CASE WHEN data IS NOT NULL AND LENGTH(data) > 0 THEN 1 ELSE 0 END AS has_image,
    COALESCE(LENGTH(data), 0) AS size, etag, video_url, updated_at
    FROM media_assets
    WHERE (data IS NOT NULL AND LENGTH(data) > 0) OR video_url != ''
    ORDER BY key ASC`),
  mediaMetaByService: db.prepare(`SELECT key, service_type, title, caption, mime_type,
    CASE WHEN data IS NOT NULL AND LENGTH(data) > 0 THEN 1 ELSE 0 END AS has_image,
    COALESCE(LENGTH(data), 0) AS size, etag, video_url, updated_at
    FROM media_assets
    WHERE service_type = ? AND ((data IS NOT NULL AND LENGTH(data) > 0) OR video_url != '')
    ORDER BY key ASC`),
  mediaMetaOne: db.prepare(`SELECT key, service_type, title, caption, mime_type,
    CASE WHEN data IS NOT NULL AND LENGTH(data) > 0 THEN 1 ELSE 0 END AS has_image,
    COALESCE(LENGTH(data), 0) AS size, etag, video_url, updated_at
    FROM media_assets WHERE key = ?`),
  mediaOne: db.prepare('SELECT key, service_type, title, caption, mime_type, data, etag, video_url, updated_at FROM media_assets WHERE key = ?'),
  mediaInsertIgnore: db.prepare('INSERT OR IGNORE INTO media_assets (key, service_type, title, caption, mime_type, data, etag, video_url, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'),
  mediaUpsertImage: db.prepare(`INSERT INTO media_assets (key, service_type, title, caption, mime_type, data, etag, video_url, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, '', ?)
    ON CONFLICT(key) DO UPDATE SET
      service_type = excluded.service_type,
      title = excluded.title,
      caption = excluded.caption,
      mime_type = excluded.mime_type,
      data = excluded.data,
      etag = excluded.etag,
      updated_at = excluded.updated_at`),
  mediaClearImageKeepVideo: db.prepare("UPDATE media_assets SET data = NULL, mime_type = '', etag = '', updated_at = ? WHERE key = ?"),
  mediaUpsertVideo: db.prepare(`INSERT INTO media_assets (key, service_type, title, caption, mime_type, data, etag, video_url, updated_at)
    VALUES (?, ?, ?, '', '', NULL, '', ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      service_type = CASE WHEN excluded.service_type != '' THEN excluded.service_type ELSE media_assets.service_type END,
      title = CASE WHEN excluded.title != '' THEN excluded.title ELSE media_assets.title END,
      video_url = excluded.video_url,
      updated_at = excluded.updated_at`),
  mediaClearVideoKeepImage: db.prepare("UPDATE media_assets SET video_url = '', updated_at = ? WHERE key = ?"),
  mediaDelete: db.prepare('DELETE FROM media_assets WHERE key = ?')
};

// ============================================================================
// 通用错误与基础工具
// ============================================================================
class HttpError extends Error {
  constructor(status, code, message, extra) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra || null;
  }
}

const cleanStr = JH_CALC.cleanStr;

// ============================================================================
// 密码学工具（管理员密码 scrypt、查询码 AES-256-GCM、凭证 SHA-256）
// ============================================================================
function hashPassword(plain) {
  const N = 16384;
  const r = 8;
  const p = 1;
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(String(plain), salt, 64, { N, r, p, maxmem: 64 * 1024 * 1024 });
  return `scrypt$${N}$${r}$${p}$${salt.toString('base64')}$${key.toString('base64')}`;
}

function scryptAsync(plain, salt, keylen, opts) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(plain, salt, keylen, opts, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

async function hashPasswordAsync(plain) {
  const N = 16384;
  const r = 8;
  const p = 1;
  const salt = crypto.randomBytes(16);
  const key = await scryptAsync(String(plain), salt, 64, { N, r, p, maxmem: 64 * 1024 * 1024 });
  return `scrypt$${N}$${r}$${p}$${salt.toString('base64')}$${key.toString('base64')}`;
}

async function verifyPassword(plain, stored) {
  try {
    const [algo, nStr, rStr, pStr, saltB64, keyB64] = String(stored || '').split('$');
    if (algo !== 'scrypt') return false;
    const expected = Buffer.from(keyB64, 'base64');
    if (!expected.length) return false;
    const actual = await scryptAsync(String(plain), Buffer.from(saltB64, 'base64'), expected.length, {
      N: Number(nStr), r: Number(rStr), p: Number(pStr), maxmem: 64 * 1024 * 1024
    });
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

function sha256(str) {
  return crypto.createHash('sha256').update(String(str)).digest('hex');
}

function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  return ba.length > 0 && ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

let DATA_ENC_KEY = null;
const KEY_CHECK_PLAINTEXT = 'jh-data-key-check-v1';

function initDataEncKey() {
  const envKey = String(process.env.JH_DATA_ENC_KEY || '').trim();
  const stored = stmt.getSetting.get('data_enc_key');
  const storedKey = stored && /^[0-9a-fA-F]{64}$/.test(stored.value) ? stored.value.toLowerCase() : '';
  if (envKey && !/^[0-9a-fA-F]{64}$/.test(envKey)) {
    throw new Error('[FATAL] JH_DATA_ENC_KEY 格式错误：必须是 64 位十六进制字符串');
  }
  if (envKey && storedKey && envKey.toLowerCase() !== storedKey) {
    throw new Error('[FATAL] JH_DATA_ENC_KEY 与数据库中已有的加密密钥不一致，继续启动会导致所有订单查询码无法解密。请改回原密钥或移除该环境变量。');
  }
  if (envKey) {
    DATA_ENC_KEY = Buffer.from(envKey, 'hex');
  } else if (storedKey) {
    DATA_ENC_KEY = Buffer.from(storedKey, 'hex');
  } else {
    DATA_ENC_KEY = crypto.randomBytes(32);
    stmt.setSetting.run('data_enc_key', DATA_ENC_KEY.toString('hex'));
  }
  const check = stmt.getSetting.get('data_enc_key_check');
  if (check) {
    if (decryptPin(check.value) !== KEY_CHECK_PLAINTEXT) {
      throw new Error('[FATAL] 数据加密密钥校验失败：当前密钥与建库时不一致，继续启动会导致所有订单查询码无法解密。请恢复原 JH_DATA_ENC_KEY 或原数据库 settings.data_enc_key。');
    }
  } else {
    stmt.setSetting.run('data_enc_key_check', encryptPin(KEY_CHECK_PLAINTEXT));
  }
}

function generatePin() {
  return String(crypto.randomInt(100000, 1000000));
}

function encryptPin(pin) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', DATA_ENC_KEY, iv);
  const ct = Buffer.concat([cipher.update(String(pin), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `gcm$${iv.toString('base64')}$${tag.toString('base64')}$${ct.toString('base64')}`;
}

function decryptPin(enc) {
  try {
    const [algo, ivB64, tagB64, ctB64] = String(enc || '').split('$');
    if (algo !== 'gcm' || !ivB64 || !tagB64 || !ctB64) return '';
    const decipher = crypto.createDecipheriv('aes-256-gcm', DATA_ENC_KEY, Buffer.from(ivB64, 'base64'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

function issueOrderToken(orderId) {
  const token = `${orderId}.${crypto.randomBytes(24).toString('base64url')}`;
  stmt.tokInsert.run(sha256(token), orderId, new Date().toISOString());
  stmt.tokPrune.run(orderId, orderId, MAX_TOKENS_PER_ORDER);
  return token;
}

function resolveOrderByToken(token) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 200) return null;
  const hit = stmt.tokGet.get(sha256(token));
  if (!hit) return null;
  const row = stmt.orderById.get(hit.order_id);
  return row ? rowToOrder(row) : null;
}

// ============================================================================
// L1~L4 动态目录树管理、校验、公共脱敏与动态价目表联动
// ============================================================================
let activeCatalog = null;
let catalogRevision = '';
let catalogUpdatedAt = '';

let activePrices = { ...JH_CALC.defaultPrices };
let priceRevision = `default-${JH_CALC.priceVersion}`;
let priceUpdatedAt = '';

const SEED_CATALOG_PRICES = (() => {
  const defCat = JH_V2.createDefaultCatalog();
  return JH_V2.buildMergedPriceMap(defCat, JH_CALC.defaultPrices);
})();

function makeCatalogRevision() {
  return `cat-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
}

function makePriceRevision() {
  return `p_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
}

function sanitizeMediaKey(raw, fallback = '') {
  const s = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9_]/g, '_');
  if (!s || s.length < 2) return fallback;
  const sliced = s.slice(0, 64);
  if (FORBIDDEN_KEYS.has(sliced)) return fallback;
  return sliced;
}

function assertNodeId(id, label = '节点 ID') {
  const s = String(id || '').trim();
  if (!isSafeIdentifier(s, NODE_ID_RE)) {
    throw new HttpError(400, 'INVALID_CATALOG', `${label}「${s.slice(0, 32)}」格式非法，仅允许 2~64 位字母、数字、下划线或连字符（且不可使用保留关键字）`);
  }
  return s;
}

function parsePriceInt(raw, { min = 0, max = 9999, label = '价格', field } = {}) {
  const n = parseDecimal(raw, { integer: true });
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new HttpError(400, 'INVALID_PRICE', `「${label}」的价格必须是 ${min} ~ ${max} 之间的整数`, field ? { field } : undefined);
  }
  return n;
}

function parseMutexGroup(raw, { fallback = 1, label = '互斥序号' } = {}) {
  if (raw === undefined) return fallback;
  const maxMg = JH_V2.MAX_MUTEX_GROUP || 99;
  const n = parseDecimal(raw, { integer: true });
  if (!Number.isInteger(n) || n < 1 || n > maxMg) {
    throw new HttpError(400, 'INVALID_CATALOG', `「${label}」的互斥序号必须是 1 ~ ${maxMg} 之间的正整数`);
  }
  return n;
}

function parseRelation(raw, { allowEmpty = false, fallback = 'replace', label = '标配关系' } = {}) {
  if (raw === undefined) return allowEmpty ? '' : fallback;
  if (raw === '') return allowEmpty ? '' : fallback;
  if (raw !== 'replace' && raw !== 'append' && raw !== 'stack') {
    throw new HttpError(400, 'INVALID_CATALOG', `「${label}」与标配关系非法，仅支持 replace / append / stack`);
  }
  return raw;
}

function sanitizeOption(rawOpt, seenOptIds, seenLabels, defaultMutexGroup = 1) {
  if (!rawOpt || typeof rawOpt !== 'object' || Array.isArray(rawOpt)) {
    throw new HttpError(400, 'INVALID_CATALOG', '选项结构非法');
  }
  const id = assertNodeId(rawOpt.id || JH_V2.genId('opt'), '选项 ID');
  if (seenOptIds.has(id)) throw new HttpError(400, 'INVALID_CATALOG', `重复的选项 ID：${id}`);
  seenOptIds.add(id);

  const label = cleanStr(rawOpt.label, 40);
  if (!label) throw new HttpError(400, 'INVALID_CATALOG', '选项名称不能为空');
  if (seenLabels.has(label)) throw new HttpError(400, 'INVALID_CATALOG', `同一选项组内存在重复选项名：${label}`);
  seenLabels.add(label);

  const mutexGroup = parseMutexGroup(rawOpt.mutexGroup, { fallback: defaultMutexGroup, label: `选项 ${label}` });
  const out = { id, label, mutexGroup, enabled: rawOpt.enabled !== false };
  if (rawOpt.displayLabel) out.displayLabel = cleanStr(rawOpt.displayLabel, 50);
  if (typeof rawOpt.color === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(rawOpt.color.trim())) {
    out.color = rawOpt.color.trim();
  }
  if (rawOpt.priceMult !== undefined && rawOpt.priceMult !== null && rawOpt.priceMult !== '') {
    const mult = parseDecimal(rawOpt.priceMult, { integer: true });
    if (!Number.isInteger(mult) || mult < 1 || mult > 10) {
      throw new HttpError(400, 'INVALID_CATALOG', `选项「${label}」的价格倍率必须是 1~10 的整数`);
    }
    if (mult > 1) out.priceMult = mult;
  }
  if (rawOpt.bomCode) {
    const bc = String(rawOpt.bomCode).trim().toUpperCase();
    if (!SKU_CODE_RE.test(bc)) throw new HttpError(400, 'INVALID_CATALOG', `选项「${label}」关联的库存码格式非法`);
    out.bomCode = bc;
  }
  if (rawOpt.bomQty !== undefined && Number(rawOpt.bomQty) > 0) {
    out.bomQty = Math.min(99, Math.max(1, Math.round(Number(rawOpt.bomQty))));
  }
  return out;
}

function sanitizeOptionGroup(rawOg, seenOgIds, seenOptIds) {
  if (!rawOg || typeof rawOg !== 'object' || Array.isArray(rawOg)) {
    throw new HttpError(400, 'INVALID_CATALOG', '选项分组结构非法');
  }
  const id = assertNodeId(rawOg.id || JH_V2.genId('og'), '选项组 ID');
  if (seenOgIds.has(id)) throw new HttpError(400, 'INVALID_CATALOG', `重复的选项组 ID：${id}`);
  seenOgIds.add(id);

  const name = cleanStr(rawOg.name, 40);
  if (!name) throw new HttpError(400, 'INVALID_CATALOG', '选项组名称不能为空');
  const mutexGroup = parseMutexGroup(rawOg.mutexGroup, { fallback: 1, label: `选项组 ${name}` });
  const mode = rawOg.mode === 'multi' ? 'multi' : 'single';
  if (rawOg.mode !== undefined && rawOg.mode !== 'single' && rawOg.mode !== 'multi') {
    throw new HttpError(400, 'INVALID_CATALOG', `选项组「${name}」的模式非法`);
  }

  const out = {
    id,
    name,
    mutexGroup,
    mode,
    required: Boolean(rawOg.required),
    enabled: rawOg.enabled !== false,
    options: []
  };
  if (rawOg.mutexKey) out.mutexKey = cleanStr(rawOg.mutexKey, 40);
  if (rawOg.priceKey) {
    const pk = assertNodeId(rawOg.priceKey, '价格键');
    const dp = parsePriceInt(rawOg.defaultPrice ?? 0, { min: 0, max: 9999, label: name, field: pk });
    out.priceKey = pk;
    out.defaultPrice = dp;
    out.seedPrice = Number.isInteger(rawOg.seedPrice) ? rawOg.seedPrice : (SEED_CATALOG_PRICES[pk] ?? dp);
  }
  if (rawOg.unit) out.unit = cleanStr(rawOg.unit, 12);
  if (rawOg.desc) out.desc = cleanStr(rawOg.desc, 100);
  if (rawOg.mediaKey) {
    const mk = sanitizeMediaKey(rawOg.mediaKey);
    if (mk) out.mediaKey = mk;
  }
  if (rawOg.bomCode) {
    const bc = String(rawOg.bomCode).trim().toUpperCase();
    if (!SKU_CODE_RE.test(bc)) throw new HttpError(400, 'INVALID_CATALOG', `选项组「${name}」的库存码格式非法`);
    out.bomCode = bc;
  }
  if (rawOg.legacyField) out.legacyField = cleanStr(rawOg.legacyField, 40);
  if (rawOg.defaultOption) out.defaultOption = cleanStr(rawOg.defaultOption, 40);
  if (rawOg.showPriceInPill) out.showPriceInPill = true;

  const seenLabels = new Set();
  const rawOpts = Array.isArray(rawOg.options) ? rawOg.options : [];
  out.options = rawOpts.map((o) => sanitizeOption(o, seenOptIds, seenLabels, mutexGroup));
  return out;
}

function sanitizeStandardItem(rawItem, partId, seenItemIds, seenOgIds, seenOptIds) {
  if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
    throw new HttpError(400, 'INVALID_CATALOG', '标配项结构非法');
  }
  const id = assertNodeId(rawItem.id || JH_V2.genId('std'), '标配项 ID');
  if (seenItemIds.has(id)) throw new HttpError(400, 'INVALID_CATALOG', `重复的配件 ID：${id}`);
  seenItemIds.add(id);

  const name = cleanStr(rawItem.name, 50);
  if (!name) throw new HttpError(400, 'INVALID_CATALOG', '标配项名称不能为空');

  const out = {
    id,
    name,
    subHint: cleanStr(rawItem.subHint, 60),
    mediaKey: sanitizeMediaKey(rawItem.mediaKey, sanitizeMediaKey(`std_${partId}`)),
    bomCode: '',
    bomQty: Math.min(99, Math.max(0, Math.round(Number(rawItem.bomQty ?? 1) || 0))),
    enabled: rawItem.enabled !== false,
    optionGroups: []
  };
  if (rawItem.bomCode) {
    const bc = String(rawItem.bomCode).trim().toUpperCase();
    if (!SKU_CODE_RE.test(bc)) throw new HttpError(400, 'INVALID_CATALOG', `标配项「${name}」的库存码格式非法`);
    out.bomCode = bc;
  }
  if (rawItem.bomNote) out.bomNote = cleanStr(rawItem.bomNote, 40);
  if (rawItem.bomNotePrefix) out.bomNotePrefix = cleanStr(rawItem.bomNotePrefix, 40);

  const rawOgs = Array.isArray(rawItem.optionGroups) ? rawItem.optionGroups : [];
  out.optionGroups = rawOgs.map((og) => sanitizeOptionGroup(og, seenOgIds, seenOptIds));
  return out;
}

function sanitizeAddonItem(rawIt, seenItemIds, seenOgIds, seenOptIds) {
  if (!rawIt || typeof rawIt !== 'object' || Array.isArray(rawIt)) {
    throw new HttpError(400, 'INVALID_CATALOG', '加配项结构非法');
  }
  const id = assertNodeId(rawIt.id || JH_V2.genId('item'), '配件 ID');
  if (seenItemIds.has(id)) throw new HttpError(400, 'INVALID_CATALOG', `重复的配件 ID：${id}`);
  seenItemIds.add(id);

  const name = cleanStr(rawIt.name, 50);
  if (!name) throw new HttpError(400, 'INVALID_CATALOG', '配件名称不能为空');

  const isSelf = Boolean(rawIt.isSelf);
  const pricingMode = rawIt.pricingMode === 'by_option_tier' ? 'by_option_tier' : '';
  let priceKey = '';
  let defaultPrice = 0;

  if (!isSelf && pricingMode !== 'by_option_tier') {
    priceKey = rawIt.priceKey ? assertNodeId(rawIt.priceKey, '价格键') : `p_${id}`;
    defaultPrice = parsePriceInt(rawIt.defaultPrice ?? 0, { min: 0, max: 9999, label: name, field: priceKey });
  } else if (rawIt.defaultPrice !== undefined) {
    defaultPrice = parsePriceInt(rawIt.defaultPrice ?? 0, { min: 0, max: 9999, label: name });
  }

  const mutexGroup = parseMutexGroup(rawIt.mutexGroup, { fallback: 1, label: name });
  const relation = parseRelation(rawIt.relation, { allowEmpty: true, label: name });

  // 子选项组若带有 mediaKey（如类肤壳分档实拍），允许主行 mediaKey 为空
  const rawOgs = Array.isArray(rawIt.optionGroups) ? rawIt.optionGroups : [];
  const optionGroups = rawOgs.map((og) => sanitizeOptionGroup(og, seenOgIds, seenOptIds));
  const subHasMedia = optionGroups.some((og) => Boolean(og.mediaKey));
  const mediaKey = rawIt.mediaKey === '' && subHasMedia
    ? ''
    : sanitizeMediaKey(rawIt.mediaKey, subHasMedia ? '' : sanitizeMediaKey(`m_${id}`));

  const out = {
    id,
    name,
    mutexGroup,
    subHint: cleanStr(rawIt.subHint, 60),
    tag: cleanStr(rawIt.tag, 16),
    tagStyle: cleanStr(rawIt.tagStyle, 16),
    ...(pricingMode ? { pricingMode } : {}),
    ...(relation ? { relation } : {}),
    priceKey,
    defaultPrice,
    ...(priceKey ? { seedPrice: Number.isInteger(rawIt.seedPrice) ? rawIt.seedPrice : (SEED_CATALOG_PRICES[priceKey] ?? defaultPrice) } : {}),
    unit: cleanStr(rawIt.unit, 12) || '套',
    desc: cleanStr(rawIt.desc, 120),
    isSelf,
    hasNote: Boolean(rawIt.hasNote),
    ...(rawIt.noteLabel ? { noteLabel: cleanStr(rawIt.noteLabel, 40) } : {}),
    ...(rawIt.notePlaceholder ? { notePlaceholder: cleanStr(rawIt.notePlaceholder, 80) } : {}),
    ...(rawIt.inlineThumbTitle ? { inlineThumbTitle: cleanStr(rawIt.inlineThumbTitle, 50) } : {}),
    ...(rawIt.inlineThumbSub ? { inlineThumbSub: cleanStr(rawIt.inlineThumbSub, 80) } : {}),
    mediaKey,
    bomCode: '',
    bomQty: isSelf ? 0 : Math.min(99, Math.max(0, Math.round(Number(rawIt.bomQty ?? (rawIt.bomCode ? 1 : 0)) || 0))),
    ...(rawIt.bomNote ? { bomNote: cleanStr(rawIt.bomNote, 40) } : {}),
    ...(rawIt.bomNotePrefix ? { bomNotePrefix: cleanStr(rawIt.bomNotePrefix, 40) } : {}),
    ...(rawIt.attachBomNotePrefix ? { attachBomNotePrefix: cleanStr(rawIt.attachBomNotePrefix, 40) } : {}),
    ...(rawIt.linePartLabel ? { linePartLabel: cleanStr(rawIt.linePartLabel, 30) } : {}),
    ...(rawIt.legacy && typeof rawIt.legacy === 'object' && !Array.isArray(rawIt.legacy) ? { legacy: JH_V2.deepClone(rawIt.legacy) } : {}),
    enabled: rawIt.enabled !== false,
    optionGroups
  };

  if (rawIt.bomCode && !isSelf) {
    const bc = String(rawIt.bomCode).trim().toUpperCase();
    if (!SKU_CODE_RE.test(bc)) throw new HttpError(400, 'INVALID_CATALOG', `配件「${name}」关联的库存码格式非法`);
    out.bomCode = bc;
    if (out.bomQty <= 0) out.bomQty = 1;
  }
  return out;
}

function sanitizeAddonGroup(rawGrp, seenGrpIds, seenItemIds, seenOgIds, seenOptIds) {
  if (!rawGrp || typeof rawGrp !== 'object' || Array.isArray(rawGrp)) {
    throw new HttpError(400, 'INVALID_CATALOG', '加配框结构非法');
  }
  const id = assertNodeId(rawGrp.id || JH_V2.genId('grp'), '加配框 ID');
  if (seenGrpIds.has(id)) throw new HttpError(400, 'INVALID_CATALOG', `重复的加配框 ID：${id}`);
  seenGrpIds.add(id);

  const title = cleanStr(rawGrp.title, 50) || '加配方案';
  if (rawGrp.mode !== undefined && rawGrp.mode !== 'single' && rawGrp.mode !== 'multi') {
    throw new HttpError(400, 'INVALID_CATALOG', `加配框「${title}」模式非法`);
  }
  const mode = rawGrp.mode === 'multi' ? 'multi' : 'single';
  const relation = parseRelation(rawGrp.relation, { allowEmpty: false, fallback: 'replace', label: title });

  const rawItems = Array.isArray(rawGrp.items) ? rawGrp.items : [];
  return {
    id,
    title,
    mode,
    relation,
    ruleText: cleanStr(rawGrp.ruleText, 40) || (mode === 'multi' ? '可多选叠加' : '框内单选'),
    enabled: rawGrp.enabled !== false,
    items: rawItems.map((it) => sanitizeAddonItem(it, seenItemIds, seenOgIds, seenOptIds))
  };
}

function sanitizePart(rawPart, seenPartIds, seenGrpIds, seenItemIds, seenOgIds, seenOptIds) {
  if (!rawPart || typeof rawPart !== 'object' || Array.isArray(rawPart)) {
    throw new HttpError(400, 'INVALID_CATALOG', '三级部件结构非法');
  }
  const id = assertNodeId(rawPart.id || JH_V2.genId('part'), '三级部件 ID');
  if (seenPartIds.has(id)) throw new HttpError(400, 'INVALID_CATALOG', `重复的三级部件 ID：${id}`);
  seenPartIds.add(id);

  const name = cleanStr(rawPart.name, 40);
  if (!name) throw new HttpError(400, 'INVALID_CATALOG', '三级部件名称不能为空');

  const stdRaw = rawPart.standard && typeof rawPart.standard === 'object' ? rawPart.standard : { exists: false };
  const stdExists = Boolean(stdRaw.exists && stdRaw.item);
  const standard = stdExists
    ? { exists: true, item: sanitizeStandardItem(stdRaw.item, id, seenItemIds, seenOgIds, seenOptIds) }
    : { exists: false, emptyLabel: cleanStr(stdRaw.emptyLabel, 30) || '按需加购', item: null };

  const hasAddons = rawPart.hasAddons !== false;
  const rawGrps = Array.isArray(rawPart.addonGroups) ? rawPart.addonGroups : [];

  return {
    id,
    domId: assertNodeId(rawPart.domId || id, '部件 DOM ID'),
    name,
    enabled: rawPart.enabled !== false,
    standard,
    hasAddons,
    ...(rawPart.noAddonNote ? { noAddonNote: cleanStr(rawPart.noAddonNote, 80) } : {}),
    addonGroups: rawGrps.map((g) => sanitizeAddonGroup(g, seenGrpIds, seenItemIds, seenOgIds, seenOptIds))
  };
}

function sanitizeSection(rawSec, seenSecIds, seenPartIds, seenGrpIds, seenItemIds, seenOgIds, seenOptIds) {
  if (!rawSec || typeof rawSec !== 'object' || Array.isArray(rawSec)) {
    throw new HttpError(400, 'INVALID_CATALOG', '二级大类结构非法');
  }
  const id = assertNodeId(rawSec.id || JH_V2.genId('sec'), '二级大类 ID');
  if (seenSecIds.has(id)) throw new HttpError(400, 'INVALID_CATALOG', `重复的二级大类 ID：${id}`);
  seenSecIds.add(id);

  const title = cleanStr(rawSec.title, 50);
  if (!title) throw new HttpError(400, 'INVALID_CATALOG', '二级大类标题不能为空');
  const shortTitle = cleanStr(rawSec.shortTitle, 16) || cleanStr(title, 4);

  const rawParts = Array.isArray(rawSec.parts) ? rawSec.parts : [];
  return {
    id,
    domId: assertNodeId(rawSec.domId || id, '大类 DOM ID'),
    catKey: cleanStr(rawSec.catKey, 32) || id,
    numLabel: cleanStr(rawSec.numLabel, 8),
    title,
    shortTitle,
    navTitle: cleanStr(rawSec.navTitle, 24) || shortTitle,
    hint: cleanStr(rawSec.hint, 80),
    icon: cleanStr(rawSec.icon, 24) || 'default',
    ...(rawSec.optionalSection ? { optionalSection: true } : {}),
    enabled: rawSec.enabled !== false,
    parts: rawParts.map((p) => sanitizePart(p, seenPartIds, seenGrpIds, seenItemIds, seenOgIds, seenOptIds))
  };
}

function sanitizeService(rawSvc, seenSvcIds) {
  if (!rawSvc || typeof rawSvc !== 'object' || Array.isArray(rawSvc)) {
    throw new HttpError(400, 'INVALID_CATALOG', '一级服务结构非法');
  }
  const id = assertNodeId(rawSvc.id || JH_V2.genId('svc'), '一级服务 ID');
  if (seenSvcIds.has(id)) throw new HttpError(400, 'INVALID_CATALOG', `重复的一级服务 ID：${id}`);
  seenSvcIds.add(id);

  const name = cleanStr(rawSvc.name, 40);
  if (!name) throw new HttpError(400, 'INVALID_CATALOG', '一级服务名称不能为空');
  if (rawSvc.status !== undefined && rawSvc.status !== 'live' && rawSvc.status !== 'reserved') {
    throw new HttpError(400, 'INVALID_CATALOG', `服务「${name}」状态非法，仅支持 live 或 reserved`);
  }
  const status = rawSvc.status === 'live' ? 'live' : 'reserved';
  const basePriceKey = rawSvc.basePriceKey ? assertNodeId(rawSvc.basePriceKey, '基础价格键') : (id === 'ps4_mod' ? 'base' : `${id}_base`);
  const minBase = (id === 'ps4_mod' || basePriceKey === 'base') ? 1 : 0;
  const basePrice = parsePriceInt(rawSvc.basePrice ?? (minBase || 0), { min: minBase, max: 9999, label: `${name}基础套餐`, field: basePriceKey });

  const seenSecIds = new Set();
  const seenPartIds = new Set();
  const seenGrpIds = new Set();
  const seenItemIds = new Set();
  const seenOgIds = new Set();
  const seenOptIds = new Set();
  const rawSections = Array.isArray(rawSvc.sections) ? rawSvc.sections : [];

  return {
    id,
    name,
    subtitle: cleanStr(rawSvc.subtitle, 120),
    badgeText: cleanStr(rawSvc.badgeText, 20) || (status === 'live' ? '已上线' : '筹备中'),
    status,
    icon: cleanStr(rawSvc.icon, 24) || 'ps4',
    basePackageName: cleanStr(rawSvc.basePackageName, 40) || '基础套餐',
    basePackageDesc: cleanStr(rawSvc.basePackageDesc, 80),
    basePriceKey,
    basePrice,
    seedPrice: Number.isInteger(rawSvc.seedPrice) ? rawSvc.seedPrice : (SEED_CATALOG_PRICES[basePriceKey] ?? basePrice),
    enabled: rawSvc.enabled !== false,
    sections: rawSections.map((sec) => sanitizeSection(sec, seenSecIds, seenPartIds, seenGrpIds, seenItemIds, seenOgIds, seenOptIds))
  };
}

function sanitizeCatalog(rawCatalog) {
  if (!rawCatalog || typeof rawCatalog !== 'object' || !Array.isArray(rawCatalog.services) || rawCatalog.services.length === 0) {
    throw new HttpError(400, 'INVALID_CATALOG', '目录结构非法：至少需要包含 1 个一级服务');
  }
  const seenSvcIds = new Set();
  const services = rawCatalog.services.map((s) => sanitizeService(s, seenSvcIds));
  const cleanCat = {
    version: 2,
    revision: typeof rawCatalog.revision === 'string' && rawCatalog.revision ? rawCatalog.revision : makeCatalogRevision(),
    updatedAt: typeof rawCatalog.updatedAt === 'string' && rawCatalog.updatedAt ? rawCatalog.updatedAt : new Date().toISOString(),
    services
  };
  JH_V2.syncCatalogDerivedModes(cleanCat);
  return cleanCat;
}

/** 采集目录树 + 内置 23 项的所有价格规则（含已软下架项，确保下架不丢价） */
function collectCatalogPriceRules(catalog) {
  const rules = new Map();
  JH_CALC.priceMeta.forEach((m) => {
    rules.set(m.key, {
      key: m.key,
      name: m.name,
      min: m.min,
      max: m.max,
      defaultPrice: JH_CALC.defaultPrices[m.key],
      catalogPrice: JH_CALC.defaultPrices[m.key]
    });
  });

  (catalog && catalog.services ? catalog.services : []).forEach((svc) => {
    if (svc.basePriceKey) {
      const min = (svc.id === 'ps4_mod' || svc.basePriceKey === 'base') ? 1 : 0;
      const seedDef = Object.prototype.hasOwnProperty.call(JH_CALC.defaultPrices, svc.basePriceKey)
        ? JH_CALC.defaultPrices[svc.basePriceKey]
        : (Number.isInteger(svc.seedPrice) ? svc.seedPrice : (Number(svc.basePrice) || 0));
      rules.set(svc.basePriceKey, {
        key: svc.basePriceKey,
        name: `${svc.name} · ${svc.basePackageName || '基础套餐'}`,
        min,
        max: 9999,
        defaultPrice: seedDef,
        catalogPrice: Number(svc.basePrice) || 0
      });
    }
    (svc.sections || []).forEach((sec) => {
      (sec.parts || []).forEach((part) => {
        (part.addonGroups || []).forEach((grp) => {
          (grp.items || []).forEach((it) => {
            if (it.isSelf) return;
            if (it.pricingMode === 'by_option_tier') {
              (it.optionGroups || []).forEach((og) => {
                if (!og.priceKey) return;
                const seedDef = Object.prototype.hasOwnProperty.call(JH_CALC.defaultPrices, og.priceKey)
                  ? JH_CALC.defaultPrices[og.priceKey]
                  : (Number.isInteger(og.seedPrice) ? og.seedPrice : (Number(og.defaultPrice) || 0));
                rules.set(og.priceKey, {
                  key: og.priceKey,
                  name: `${it.name} · ${og.name}`,
                  min: 0,
                  max: 9999,
                  defaultPrice: seedDef,
                  catalogPrice: Number(og.defaultPrice) || 0
                });
              });
            } else if (it.priceKey) {
              const seedDef = Object.prototype.hasOwnProperty.call(JH_CALC.defaultPrices, it.priceKey)
                ? JH_CALC.defaultPrices[it.priceKey]
                : (Number.isInteger(it.seedPrice) ? it.seedPrice : (Number(it.defaultPrice) || 0));
              rules.set(it.priceKey, {
                key: it.priceKey,
                name: it.name,
                min: 0,
                max: 9999,
                defaultPrice: seedDef,
                catalogPrice: Number(it.defaultPrice) || 0
              });
            }
          });
        });
      });
    });
  });

  return rules;
}

/** 将最新价格回写到目录树对应节点的 basePrice / defaultPrice（保持 seedPrice 不变以便 reset） */
function syncPricesIntoCatalogNodes(catalog, pricesMap) {
  if (!catalog || !Array.isArray(catalog.services)) return;
  catalog.services.forEach((svc) => {
    if (svc.basePriceKey && Number.isInteger(pricesMap[svc.basePriceKey])) {
      svc.basePrice = pricesMap[svc.basePriceKey];
    }
    (svc.sections || []).forEach((sec) => {
      (sec.parts || []).forEach((part) => {
        (part.addonGroups || []).forEach((grp) => {
          (grp.items || []).forEach((it) => {
            if (it.priceKey && Number.isInteger(pricesMap[it.priceKey])) {
              it.defaultPrice = pricesMap[it.priceKey];
            }
            (it.optionGroups || []).forEach((og) => {
              if (og.priceKey && Number.isInteger(pricesMap[og.priceKey])) {
                og.defaultPrice = pricesMap[og.priceKey];
              }
            });
          });
        });
      });
    });
  });
}

function collectNodePricesFromCatalog(catalog) {
  const map = new Map();
  if (!catalog || !Array.isArray(catalog.services)) return map;
  catalog.services.forEach((svc) => {
    if (svc.basePriceKey) map.set(svc.basePriceKey, Number(svc.basePrice) || 0);
    (svc.sections || []).forEach((sec) => {
      (sec.parts || []).forEach((part) => {
        (part.addonGroups || []).forEach((grp) => {
          (grp.items || []).forEach((it) => {
            if (!it.isSelf && it.pricingMode !== 'by_option_tier' && it.priceKey) {
              map.set(it.priceKey, Number(it.defaultPrice) || 0);
            }
            (it.optionGroups || []).forEach((og) => {
              if (og.priceKey) map.set(og.priceKey, Number(og.defaultPrice) || 0);
            });
          });
        });
      });
    });
  });
  return map;
}

/**
 * 构建 C 端公共脱敏目录（复用同构 JH_V2.buildPublicCatalog）：
 * - 严格剥离所有 enabled === false 的 L1 / L2 / L3 / L4 / 选项组 / 选项；
 * - 将每个父级作用域内的数字 mutexGroup 脱敏映射为无数字匿名组键 mutexToken（mx_a / mx_b…），彻底删除 mutexGroup；
 * - 严格剥离 seedPrice 及一切后台内部字段，并同步当前 activePrices 到节点的 basePrice / defaultPrice。
 */
function buildPublicCatalog(catalog, pricesMap) {
  const clone = JH_V2.deepClone(catalog);
  syncPricesIntoCatalogNodes(clone, pricesMap);
  clone.revision = catalogRevision;
  clone.updatedAt = catalogUpdatedAt;

  const pub = JH_V2.buildPublicCatalog(clone);
  pub.revision = catalogRevision;
  pub.updatedAt = catalogUpdatedAt;

  const stripServerOnly = (node) => {
    if (!node || typeof node !== 'object') return;
    delete node.seedPrice;
    delete node.mutexGroup;
    delete node.backendNum;
    delete node.itemNum;
    delete node.optNum;
    delete node.addonGroupNum;
    delete node.optGroupNum;
    delete node.num;
  };

  pub.services = (pub.services || []).map((svc) => {
    stripServerOnly(svc);
    if (svc.status !== 'live') {
      svc.sections = [];
      return svc;
    }
    svc.sections = (svc.sections || [])
      .map((sec) => {
        stripServerOnly(sec);
        sec.parts = (sec.parts || [])
          .map((part) => {
            stripServerOnly(part);
            if (part.standard && part.standard.item) {
              stripServerOnly(part.standard.item);
              (part.standard.item.optionGroups || []).forEach((og) => {
                stripServerOnly(og);
                (og.options || []).forEach(stripServerOnly);
              });
            }
            (part.addonGroups || []).forEach((grp) => {
              stripServerOnly(grp);
              (grp.items || []).forEach((it) => {
                stripServerOnly(it);
                (it.optionGroups || []).forEach((og) => {
                  stripServerOnly(og);
                  (og.options || []).forEach(stripServerOnly);
                });
              });
            });
            return part;
          })
          .filter((part) => (part.standard && part.standard.exists) || (part.addonGroups && part.addonGroups.length > 0));
        return sec;
      })
      .filter((sec) => sec.parts.length > 0);
    return svc;
  });

  return pub;
}

function getPublicCatalogSnapshot() {
  return {
    revision: catalogRevision,
    updatedAt: catalogUpdatedAt,
    catalog: buildPublicCatalog(activeCatalog, activePrices)
  };
}

function getAdminCatalogSnapshot() {
  const clone = JH_V2.deepClone(activeCatalog);
  clone.revision = catalogRevision;
  clone.updatedAt = catalogUpdatedAt;
  syncPricesIntoCatalogNodes(clone, activePrices);
  return {
    revision: catalogRevision,
    updatedAt: catalogUpdatedAt,
    catalog: clone
  };
}

function buildDefaultPricesMap() {
  const rules = collectCatalogPriceRules(activeCatalog);
  const out = {};
  for (const [k, rule] of rules.entries()) {
    out[k] = rule.defaultPrice;
  }
  return out;
}

function getPriceSnapshot({ includeDefaults = false } = {}) {
  return {
    revision: priceRevision,
    updatedAt: priceUpdatedAt,
    prices: { ...activePrices },
    ...(includeDefaults ? { defaultPrices: buildDefaultPricesMap() } : {})
  };
}

/** 原子保存新目录树，并将新增或目录内主动修改的节点价格同步至 active_prices */
function commitCatalogUpdate(nextCatalogRaw) {
  const prevNodePrices = collectNodePricesFromCatalog(activeCatalog);
  const cleanCat = sanitizeCatalog(nextCatalogRaw);
  const now = new Date().toISOString();
  const nextCatRev = makeCatalogRevision();
  cleanCat.revision = nextCatRev;
  cleanCat.updatedAt = now;

  const rules = collectCatalogPriceRules(cleanCat);
  const nextPrices = { ...activePrices };
  let pricesChanged = false;

  for (const [k, rule] of rules.entries()) {
    const prevNodeVal = prevNodePrices.get(k);
    if (!Number.isInteger(nextPrices[k])) {
      nextPrices[k] = rule.catalogPrice;
      pricesChanged = true;
    } else if (prevNodeVal !== undefined && rule.catalogPrice !== prevNodeVal && rule.catalogPrice !== nextPrices[k]) {
      // 后台在目录树弹窗直接改了配件/服务价格：同步至 active_prices
      nextPrices[k] = rule.catalogPrice;
      pricesChanged = true;
    }
  }

  syncPricesIntoCatalogNodes(cleanCat, nextPrices);

  let nextPriceRev = priceRevision;
  let nextPriceUpd = priceUpdatedAt;
  if (pricesChanged) {
    nextPriceRev = makePriceRevision();
    nextPriceUpd = now;
  }

  stmt.setSetting.run('catalog_config_v2', JSON.stringify(cleanCat));
  if (pricesChanged) {
    stmt.setSetting.run('active_prices', JSON.stringify({
      revision: nextPriceRev,
      updatedAt: nextPriceUpd,
      prices: nextPrices
    }));
  }

  activeCatalog = cleanCat;
  catalogRevision = nextCatRev;
  catalogUpdatedAt = now;
  if (pricesChanged) {
    activePrices = nextPrices;
    JH_CALC.setActivePrices(nextPrices);
    priceRevision = nextPriceRev;
    priceUpdatedAt = nextPriceUpd;
  }
}

// ============================================================================
// 初始化 Seed 与历史数据平滑回填（v3 -> v4）
// ============================================================================
function seedInventory({ force = false } = {}) {
  JH_CONFIG.defaultInventory.forEach((it, idx) => {
    const args = [it.code, it.name, it.unit, it.stock, idx];
    if (force) stmt.invUpsertDefault.run(...args);
    else stmt.invInsertIgnore.run(...args);
  });
}

function seedMediaAssets() {
  const slots = Array.isArray(JH_CONFIG.mediaSlots) ? JH_CONFIG.mediaSlots : [];
  const now = new Date().toISOString();
  slots.forEach((slot) => {
    if (!slot.defaultFile) return;
    const filePath = path.join(SEED_MEDIA_DIR, slot.defaultFile);
    if (!fs.existsSync(filePath)) return;
    try {
      const buf = fs.readFileSync(filePath);
      const ext = path.extname(filePath).toLowerCase();
      const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
      const etag = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
      stmt.mediaInsertIgnore.run(slot.key, 'ps4_mod', slot.title, slot.caption || '', mime, buf, etag, '', now);
    } catch (e) {
      console.error(`[WARN] seed media ${slot.key} failed:`, e.message);
    }
  });
}

/** 检测旧版 v4 已存的 catalog_config_v2 是否存在缺少 mutexGroup 的节点 */
function catalogMissingMutexGroup(rawCatalog) {
  if (!rawCatalog || !Array.isArray(rawCatalog.services)) return false;
  for (const svc of rawCatalog.services) {
    for (const sec of (svc.sections || [])) {
      for (const part of (sec.parts || [])) {
        const missingInOgs = (ogs) => {
          for (const og of (ogs || [])) {
            if (!Number.isInteger(og.mutexGroup) || og.mutexGroup < 1) return true;
            for (const o of (og.options || [])) {
              if (!Number.isInteger(o.mutexGroup) || o.mutexGroup < 1) return true;
            }
          }
          return false;
        };
        if (part.standard && part.standard.item && missingInOgs(part.standard.item.optionGroups)) {
          return true;
        }
        for (const grp of (part.addonGroups || [])) {
          for (const it of (grp.items || [])) {
            if (!Number.isInteger(it.mutexGroup) || it.mutexGroup < 1) return true;
            if (missingInOgs(it.optionGroups)) return true;
          }
        }
      }
    }
  }
  return false;
}

/** 对旧版 v2.0 目录树在补全 mutexGroup 时同步修复摇杆默认关系（兼容早期 v2.0 种子） */
function patchLegacyV20StickDefaults(rawCatalog) {
  if (!rawCatalog || !Array.isArray(rawCatalog.services)) return;
  const ps4 = rawCatalog.services.find((s) => s.id === 'ps4_mod');
  if (!ps4 || !Array.isArray(ps4.sections)) return;
  for (const sec of ps4.sections) {
    for (const part of (sec.parts || [])) {
      if (part.id !== 'part_stick') continue;
      for (const grp of (part.addonGroups || [])) {
        if (grp.id !== 'grp_stick_addon') continue;
        grp.relation = 'stack';
        if (!grp.ruleText || grp.ruleText === '框内单选') grp.ruleText = '支持按组叠加';
        for (const it of (grp.items || [])) {
          if (it.id === 'item_stick_low' && !it.relation) it.relation = 'stack';
          if (it.id === 'item_stick_pick' && !it.relation) it.relation = 'stack';
          if (it.id === 'item_stick_purple' && !it.relation) it.relation = 'replace';
        }
      }
    }
  }
}

/**
 * 一次性迁移（2026-12-22）：去掉背键加配项前面的「换装 / 增配」灰色标签。
 * 只执行一次（settings 标记），商家以后自己再加标签不会被覆盖；小肩键「换飞翼两小肩」保留。
 */
const BACK_KEY_TAG_ITEM_IDS = new Set([
  'item_back_swap_sw', 'item_back_swap_dse', 'item_back_swap_xbox', 'item_back_add_4055', 'item_back_add_sw'
]);
function migrateStripBackKeyTags() {
  const FLAG = 'migr_strip_back_tags_v1';
  if (stmt.getSetting.get(FLAG)) return;
  let changed = 0;
  for (const svc of (activeCatalog.services || [])) {
    for (const sec of (svc.sections || [])) {
      for (const part of (sec.parts || [])) {
        const isBackPart = part.id === 'part_back';
        for (const grp of (part.addonGroups || [])) {
          for (const it of (grp.items || [])) {
            if (!it.tag) continue;
            if (!BACK_KEY_TAG_ITEM_IDS.has(it.id) && !isBackPart) continue;
            if (it.tag !== '换装' && it.tag !== '增配') continue;
            it.tag = '';
            it.tagStyle = '';
            changed += 1;
          }
        }
      }
    }
  }
  if (changed > 0) {
    activeCatalog.revision = makeCatalogRevision();
    activeCatalog.updatedAt = new Date().toISOString();
    catalogRevision = activeCatalog.revision;
    catalogUpdatedAt = activeCatalog.updatedAt;
    stmt.setSetting.run('catalog_config_v2', JSON.stringify(activeCatalog));
    console.log(`[migrate] 已去掉 ${changed} 个背键加配项的「换装 / 增配」标签`);
  }
  stmt.setSetting.run(FLAG, new Date().toISOString());
}

function loadOrInitCatalogAndPrices() {
  // 1. 加载或初始化 catalog_config_v2（若旧 v4 库缺少 mutexGroup，启动自动无损回填并持久化）
  const catRow = stmt.getSetting.get('catalog_config_v2');
  let loadedCat = null;
  if (catRow && catRow.value) {
    try {
      const rawParsed = JSON.parse(catRow.value);
      const needsMutexBackfill = catalogMissingMutexGroup(rawParsed);
      if (needsMutexBackfill) {
        patchLegacyV20StickDefaults(rawParsed);
        JH_V2.hydrateCatalogMutexGroups(rawParsed, {});
      }
      loadedCat = sanitizeCatalog(rawParsed);
      if (needsMutexBackfill) {
        loadedCat.revision = makeCatalogRevision();
        loadedCat.updatedAt = new Date().toISOString();
        stmt.setSetting.run('catalog_config_v2', JSON.stringify(loadedCat));
        console.log('[migrate] catalog_config_v2 已自动回填 L4 与下属选项默认互斥序号 mutexGroup');
      }
    } catch (e) {
      console.error('[WARN] catalog_config_v2 JSON corrupted, fallback to seed:', e.message);
      loadedCat = null;
    }
  }
  if (!loadedCat) {
    const now = new Date().toISOString();
    loadedCat = sanitizeCatalog(JH_V2.createDefaultCatalog());
    loadedCat.revision = makeCatalogRevision();
    loadedCat.updatedAt = now;
    stmt.setSetting.run('catalog_config_v2', JSON.stringify(loadedCat));
  }
  activeCatalog = loadedCat;
  catalogRevision = loadedCat.revision;
  catalogUpdatedAt = loadedCat.updatedAt;
  migrateStripBackKeyTags();

  // 2. 加载并动态合并 active_prices（保留 v3 已调价格，自动补齐新增目录节点默认价）
  const rules = collectCatalogPriceRules(activeCatalog);
  const priceRow = stmt.getSetting.get('active_prices');
  let storedPrices = null;
  let storedRev = '';
  let storedUpd = '';
  if (priceRow && priceRow.value) {
    try {
      const parsed = JSON.parse(priceRow.value);
      const rawMap = parsed && parsed.prices && typeof parsed.prices === 'object' ? parsed.prices : parsed;
      if (rawMap && typeof rawMap === 'object') {
        storedPrices = rawMap;
        storedRev = (parsed && typeof parsed.revision === 'string') ? parsed.revision : '';
        storedUpd = (parsed && typeof parsed.updatedAt === 'string') ? parsed.updatedAt : '';
      }
    } catch (e) {
      console.error('[WARN] active_prices JSON corrupted, fallback to default:', e.message);
    }
  }

  const mergedPrices = {};
  let backfilledNewKeys = false;
  for (const [k, rule] of rules.entries()) {
    const v = storedPrices ? Number(storedPrices[k]) : NaN;
    if (Number.isInteger(v) && v >= rule.min && v <= rule.max) {
      mergedPrices[k] = v;
    } else {
      mergedPrices[k] = Object.prototype.hasOwnProperty.call(JH_CALC.defaultPrices, k)
        ? JH_CALC.defaultPrices[k]
        : rule.catalogPrice;
      if (storedPrices) backfilledNewKeys = true;
    }
  }
  if (storedPrices) {
    Object.keys(storedPrices).forEach((k) => {
      if (Object.prototype.hasOwnProperty.call(mergedPrices, k)) return;
      if (!isSafeIdentifier(k, NODE_ID_RE)) return;
      const v = Number(storedPrices[k]);
      if (Number.isInteger(v) && v >= 0 && v <= 9999) mergedPrices[k] = v;
    });
  }

  activePrices = mergedPrices;
  JH_CALC.setActivePrices(mergedPrices);
  syncPricesIntoCatalogNodes(activeCatalog, mergedPrices);

  if (storedPrices) {
    priceRevision = storedRev || makePriceRevision();
    priceUpdatedAt = storedUpd || '';
    if (backfilledNewKeys) {
      stmt.setSetting.run('active_prices', JSON.stringify({
        revision: priceRevision,
        updatedAt: priceUpdatedAt || new Date().toISOString(),
        prices: activePrices
      }));
    }
  } else {
    priceRevision = `default-${JH_CALC.priceVersion}`;
    priceUpdatedAt = '';
  }
}

function legacyFeelCompatState(normLegacy) {
  const copy = { ...normLegacy };
  if (copy.shoulderFeel === '硬脆') copy.shoulderFeel = '重脆';
  if (copy.shoulderFeel === '软弹') copy.shoulderFeel = '重弹';
  if (copy.triggerFeel === '硬脆') copy.triggerFeel = '重脆';
  if (copy.triggerFeel === '软弹') copy.triggerFeel = '重弹';
  return copy;
}

function backfillLegacyOrders() {
  const ps4Svc = (activeCatalog.services || []).find((s) => s.id === 'ps4_mod') || JH_V2.createDefaultCatalog().services[0];

  // 1. 为老订单补齐加密查询码与 customer_updated_at
  const missingPin = db.prepare("SELECT id, created_at, updated_at, pin_enc, customer_updated_at FROM orders WHERE pin_enc = '' OR customer_updated_at = ''").all();
  const updLegacy = db.prepare('UPDATE orders SET pin_enc = ?, customer_updated_at = ? WHERE id = ?');
  missingPin.forEach((r) => {
    const pinEnc = r.pin_enc || encryptPin(generatePin());
    const custUpd = r.customer_updated_at || r.updated_at || r.created_at;
    updLegacy.run(pinEnc, custUpd, r.id);
  });

  // 2. 为老订单补齐报价快照
  const missingQuote = db.prepare("SELECT id, state_json, base_price, addon_total, total_price FROM orders WHERE quote_json = ''").all();
  const updQuote = db.prepare('UPDATE orders SET quote_json = ? WHERE id = ?');
  missingQuote.forEach((r) => {
    let state = {};
    try { state = JSON.parse(r.state_json); } catch { state = {}; }
    const quote = JH_CALC.reconstructQuote(state, {
      totalPrice: Number(r.total_price), basePrice: Number(r.base_price), addonTotal: Number(r.addon_total)
    });
    updQuote.run(JSON.stringify(quote), r.id);
  });
  if (missingQuote.length) console.log(`[migrate] 已为 ${missingQuote.length} 张历史订单补齐报价快照`);

  // 3. v4：为历史订单回填 service_type、不可变 bom_json 与 v2_state_json
  const missingBom = db.prepare("SELECT id, service_type, state_json, v2_state_json, bom_json FROM orders WHERE bom_json = '' OR service_type = ''").all();
  const updV4 = db.prepare('UPDATE orders SET service_type = ?, v2_state_json = ?, bom_json = ? WHERE id = ?');
  missingBom.forEach((r) => {
    const svcType = r.service_type || 'ps4_mod';
    let state = {};
    try { state = JSON.parse(r.state_json); } catch { state = {}; }
    const norm = JH_CALC.normalizeState(state);
    const bom = JH_CALC.buildBom(norm);
    let v2Json = r.v2_state_json || '';
    if (!v2Json && svcType === 'ps4_mod') {
      v2Json = JSON.stringify(JH_V2.legacyToDynamicState(legacyFeelCompatState(norm), ps4Svc));
    }
    updV4.run(svcType, v2Json, JSON.stringify(bom), r.id);
  });
  if (missingBom.length) console.log(`[migrate] 已为 ${missingBom.length} 张历史订单补齐 BOM 快照与服务归属`);

  // 4. 为老订单补齐初始历史快照（第 1 版）
  const missingRev = db.prepare('SELECT * FROM orders o WHERE NOT EXISTS (SELECT 1 FROM order_revisions r WHERE r.order_id = o.id)').all();
  missingRev.forEach((r) => {
    stmt.revInsert.run(
      r.id,
      Number(r.version) || 1,
      r.created_at,
      'customer',
      'create',
      r.customer_name,
      r.contact || '',
      r.remark || '',
      r.state_json,
      r.v2_state_json || '',
      Number(r.total_price) || 0
    );
  });
}

tx(() => {
  initDataEncKey();
  seedInventory();
  loadOrInitCatalogAndPrices();
  seedMediaAssets();
  if (!stmt.getSetting.get('admin_password_hash')) {
    stmt.setSetting.run('admin_password_hash', hashPassword(INITIAL_ADMIN_PASSWORD));
  }
  backfillLegacyOrders();
  const prevSchema = Number((stmt.getSetting.get('schema_version') || {}).value) || 0;
  if (prevSchema !== SCHEMA_VERSION) {
    stmt.setSetting.run('schema_version', String(SCHEMA_VERSION));
    console.log(`[migrate] 数据库结构版本 ${prevSchema} → ${SCHEMA_VERSION}`);
  }
});

// ============================================================================
// HTTP / Cookie / 解析工具
// ============================================================================
function beijingDay(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: BEIJING_TZ, year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(date)
    .replace(/-/g, '');
}

function parseDecimal(raw, { integer }) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN;
  if (typeof raw !== 'string') return NaN;
  const t = raw.trim();
  const re = integer ? /^-?\d{1,9}$/ : /^-?\d{1,9}(\.\d{1,6})?$/;
  return re.test(t) ? Number(t) : NaN;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function newOrderId() {
  return `ord_${Date.now()}_${crypto.randomBytes(4).toString('hex').slice(0, 5)}`;
}

function isFromLoopback(req) {
  const remote = (req.socket && req.socket.remoteAddress) || '';
  return remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
}

function getClientIp(req) {
  const remote = (req.socket && req.socket.remoteAddress) || '';
  if (isFromLoopback(req)) {
    const realIp = String(req.headers['x-real-ip'] || '').trim();
    if (realIp) return realIp.slice(0, 64);
    const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (xff) return xff.slice(0, 64);
  }
  return remote.replace(/^::ffff:/, '') || 'unknown';
}

function parseCookies(req) {
  const out = Object.create(null);
  const raw = String(req.headers.cookie || '');
  raw.split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx < 0) return;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (!k) return;
    try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
  });
  return out;
}

function publicPrefix(req) {
  const fromHeader = isFromLoopback(req) ? normalizePrefix(req.headers['x-forwarded-prefix']) : '';
  return fromHeader || PUBLIC_BASE_PATH;
}

function isHttps(req) {
  if (FORCE_SECURE_COOKIE) return true;
  return String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https';
}

function buildSessionCookie(req, token, maxAgeSec) {
  const parts = [
    `${SESSION_COOKIE}=${token}`,
    `Path=${publicPrefix(req)}/api`,
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSec}`
  ];
  if (maxAgeSec <= 0) parts.push('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
  if (isHttps(req)) parts.push('Secure');
  return parts.join('; ');
}

function resolveOrCreateCustomerCid(req) {
  const cookies = parseCookies(req);
  const existing = cookies[CID_COOKIE];
  if (existing && CID_RE.test(existing)) {
    return { cid: existing, isNew: false };
  }
  return { cid: `cid_${crypto.randomBytes(16).toString('hex')}`, isNew: true };
}

function buildCidCookie(req, cid) {
  const parts = [
    `${CID_COOKIE}=${cid}`,
    `Path=${publicPrefix(req) || '/'}`,
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${CID_MAX_AGE_SEC}`
  ];
  if (isHttps(req)) parts.push('Secure');
  return parts.join('; ');
}

function sendJson(res, status, payload, extraHeaders) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...(extraHeaders || {})
  });
  res.end(body);
}

function sendError(res, err) {
  if (res.destroyed || res.writableEnded) return;
  if (err && (err.code === 'CLIENT_ABORTED' || err.code === 'ECONNRESET')) {
    res.destroy();
    return;
  }
  if (err instanceof HttpError) {
    const headers = {};
    if (err.status === 413) headers.Connection = 'close';
    if (err.extra && Number.isFinite(err.extra.retryAfter)) headers['Retry-After'] = String(err.extra.retryAfter);
    sendJson(res, err.status, { ok: false, error: err.message, code: err.code, ...(err.extra || {}) }, headers);
    return;
  }
  console.error('[ERROR]', err);
  sendJson(res, 500, { ok: false, error: '服务器内部错误，请稍后再试', code: 'INTERNAL_ERROR' });
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) {
      reject(new HttpError(413, 'PAYLOAD_TOO_LARGE', '请求体过大'));
      return;
    }
    const chunks = [];
    let size = 0;
    let aborted = false;
    let ended = false;
    req.on('close', () => {
      if (!ended && !aborted) {
        aborted = true;
        reject(new HttpError(400, 'CLIENT_ABORTED', '请求被客户端中断'));
      }
    });
    req.on('data', (chunk) => {
      if (aborted) return;
      size += chunk.length;
      if (size > maxBytes) {
        aborted = true;
        reject(new HttpError(413, 'PAYLOAD_TOO_LARGE', '请求体过大'));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      ended = true;
      if (aborted) return;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(new HttpError(400, 'INVALID_JSON', '请求体必须是 JSON 对象'));
        }
        resolve(parsed);
      } catch {
        reject(new HttpError(400, 'INVALID_JSON', '请求体不是合法的 JSON'));
      }
    });
    req.on('error', (err) => {
      if (aborted) return;
      aborted = true;
      reject(err && err.code === 'ECONNRESET' ? new HttpError(400, 'CLIENT_ABORTED', '请求被客户端中断') : err);
    });
  });
}

// ============================================================================
// 限流 / 防爆破（进程内存，带上限淘汰与定时清理）
// ============================================================================
const RATE_MAP_MAX = 50000;
const FAIL_WINDOW_MS = 15 * 60 * 1000;
const FAIL_MAP_MAX = 50000;

const rateMaps = {
  order: new Map(),
  lookup: new Map(),
  mine: new Map(),
  mutate: new Map()
};
const loginFailMap = new Map();
const lookupFailMap = new Map();
const lookupCodeFailMap = new Map();

function checkRateLimit(bucket, ip, limit, msgPrefix = '操作过于频繁') {
  const map = rateMaps[bucket];
  const now = Date.now();
  const list = (map.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (list.length >= limit) {
    const retryAfter = Math.max(1, Math.ceil((RATE_WINDOW_MS - (now - list[0])) / 1000));
    map.set(ip, list);
    throw new HttpError(429, 'RATE_LIMITED', `${msgPrefix}，请 ${retryAfter} 秒后再试`, { retryAfter });
  }
  if (!map.has(ip) && map.size >= RATE_MAP_MAX) {
    map.delete(map.keys().next().value);
  }
  list.push(now);
  map.set(ip, list);
}

function getFailLock(map, ip) {
  const rec = map.get(ip);
  if (!rec) return 0;
  const now = Date.now();
  const remain = rec.lockUntil - now;
  if (remain > 0) return Math.ceil(remain / 1000);
  if (rec.lockUntil || now - rec.lastAt > FAIL_WINDOW_MS) map.delete(ip);
  return 0;
}

function recordFail(map, ip) {
  const now = Date.now();
  if (!map.has(ip) && map.size >= FAIL_MAP_MAX) {
    map.delete(map.keys().next().value);
  }
  const rec = map.get(ip) || { fails: 0, lockUntil: 0, lastAt: now };
  rec.fails += 1;
  rec.lastAt = now;
  map.set(ip, rec);
  return rec;
}

setInterval(() => {
  const now = Date.now();
  Object.values(rateMaps).forEach((map) => {
    for (const [ip, list] of map) {
      const fresh = list.filter((t) => now - t < RATE_WINDOW_MS);
      if (fresh.length) map.set(ip, fresh);
      else map.delete(ip);
    }
  });
  [loginFailMap, lookupFailMap, lookupCodeFailMap].forEach((map) => {
    for (const [ip, rec] of map) {
      if ((rec.lockUntil && rec.lockUntil <= now) || now - rec.lastAt > FAIL_WINDOW_MS) map.delete(ip);
    }
  });
  try { stmt.sessPurge.run(now); } catch (e) { console.error('[WARN] purge sessions failed', e); }
}, 5 * 60 * 1000).unref();

// ============================================================================
// 订单变更戳、审计日志与定期维护
// ============================================================================
let ordersRev = 0;
function bumpOrders() {
  ordersRev += 1;
}

function audit(event, fields = {}) {
  const parts = Object.entries(fields)
    .filter(([, v]) => v !== undefined && v !== '')
    .map(([k, v]) => `${k}=${String(v).replace(/\s+/g, '_').slice(0, 60)}`);
  console.log(`[audit] ${event} ${parts.join(' ')}`);
}

setInterval(() => {
  try {
    db.exec('PRAGMA optimize;');
    db.exec('PRAGMA wal_checkpoint(PASSIVE);');
  } catch (e) {
    console.error('[WARN] db maintenance failed', e.message);
  }
}, 6 * 60 * 60 * 1000).unref();

// ============================================================================
// 会话鉴权与同源 CSRF 校验
// ============================================================================
function getSessionToken(req) {
  const cookies = parseCookies(req);
  if (cookies[SESSION_COOKIE]) return cookies[SESSION_COOKIE];
  const auth = String(req.headers.authorization || '');
  const m = auth.match(/^Bearer\s+([A-Za-z0-9_-]{20,200})$/);
  return m ? m[1] : '';
}

function getSession(req) {
  const token = getSessionToken(req);
  if (!token || !/^[A-Za-z0-9_-]{20,200}$/.test(token)) return null;
  const hash = sha256(token);
  const row = stmt.sessGet.get(hash);
  if (!row) return null;
  if (Number(row.expires_at) <= Date.now()) {
    stmt.sessDelete.run(hash);
    return null;
  }
  return { token, hash };
}

function requireAdmin(req) {
  const sess = getSession(req);
  if (!sess) throw new HttpError(401, 'UNAUTHORIZED', '未登录或登录已过期，请重新登录');
  return sess;
}

function assertSameOrigin(req) {
  const sourceUrl = req.headers.origin || req.headers.referer;
  if (!sourceUrl) return;
  try {
    const o = new URL(sourceUrl);
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    const hostName = new URL(`http://${host}`).hostname;
    if (!hostName || o.hostname !== hostName) throw new Error('mismatch');
  } catch {
    throw new HttpError(403, 'FORBIDDEN_ORIGIN', '非法的跨站请求');
  }
}

// ============================================================================
// 订单序列化与动态校验/软下架拦截/算价引擎
// ============================================================================
function isCustomerEditable(order) {
  return order.status === '待确认' && !order.stockDeducted;
}

function parseQuote(raw) {
  if (!raw) return null;
  try {
    const q = JSON.parse(raw);
    return q && Array.isArray(q.lines) ? q : null;
  } catch {
    return null;
  }
}

function parseJsonOrNull(raw) {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

function findServiceById(serviceId) {
  return (activeCatalog.services || []).find((s) => s.id === serviceId) || null;
}

function rowToOrder(row) {
  let state = {};
  try { state = JSON.parse(row.state_json); } catch { state = {}; }
  const normState = JH_CALC.normalizeState(state);
  const serviceType = row.service_type || 'ps4_mod';
  const svc = findServiceById(serviceType);
  const serviceName = (svc && svc.name) || 'PS4版型手柄改装';

  let v2State = parseJsonOrNull(row.v2_state_json);
  if ((!v2State || v2State.v !== 2) && svc && serviceType === 'ps4_mod') {
    v2State = JH_V2.legacyToDynamicState(legacyFeelCompatState(normState), svc);
  }

  let bom = parseJsonOrNull(row.bom_json);
  if (!Array.isArray(bom)) {
    bom = (v2State && svc) ? JH_V2.buildBomService(svc, v2State) : JH_CALC.buildBom(normState);
  }

  const totalPrice = Number(row.total_price);
  const adminAdjust = Number(row.admin_adjust) || 0;
  return {
    id: row.id,
    code: row.code,
    serviceType,
    serviceName,
    createdAt: row.created_at,
    updatedAt: row.updated_at || row.created_at,
    customerUpdatedAt: row.customer_updated_at || row.updated_at || row.created_at,
    version: Math.max(1, Number(row.version) || 1),
    customerName: row.customer_name,
    contact: row.contact || '',
    remark: row.remark || '',
    state: normState,
    v2State,
    bom,
    basePrice: Number(row.base_price),
    addonTotal: Number(row.addon_total),
    totalPrice,
    adminAdjust,
    adminAdjustNote: row.admin_adjust_note || '',
    finalPrice: JH_CALC.calcFinalPrice(totalPrice, adminAdjust),
    internalSwitchNote: row.internal_switch_note || '',
    status: ORDER_STATUSES.includes(row.status) ? row.status : '待确认',
    stockDeducted: Number(row.stock_deducted) === 1,
    customerModified: Number(row.customer_modified) === 1,
    customerModifiedAt: row.customer_modified_at || '',
    customerAction: row.customer_action || '',
    quote: parseQuote(row.quote_json),
    pin: decryptPin(row.pin_enc)
  };
}

/** C 端可见订单结构（绝不暴露内部备注、库存扣减标记、BOM、后台标号、IP 等） */
function toPublicOrder(order) {
  return {
    id: order.id,
    code: order.code,
    serviceType: order.serviceType,
    serviceName: order.serviceName,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    customerUpdatedAt: order.customerUpdatedAt,
    version: order.version,
    customerName: order.customerName,
    contact: order.contact,
    remark: order.remark,
    state: order.state,
    v2State: order.v2State,
    basePrice: order.basePrice,
    addonTotal: order.addonTotal,
    totalPrice: order.totalPrice,
    adminAdjust: order.adminAdjust,
    adminAdjustNote: order.adminAdjustNote,
    finalPrice: order.finalPrice,
    quote: order.quote,
    status: order.status,
    editable: isCustomerEditable(order)
  };
}

function toAdminOrder(order) {
  return order;
}

function rowToRevision(r) {
  let state = {};
  try { state = JSON.parse(r.state_json); } catch { state = {}; }
  const v2State = parseJsonOrNull(r.v2_state_json);
  return {
    version: Number(r.version) || 1,
    at: r.at,
    by: r.by,
    action: r.action,
    customerName: r.customer_name,
    contact: r.contact || '',
    remark: r.remark || '',
    state: JH_CALC.normalizeState(state),
    ...(v2State ? { v2State } : {}),
    totalPrice: Number(r.total_price) || 0
  };
}

function listInventory() {
  return stmt.invAll.all().map((r) => ({ code: r.code, name: r.name, unit: r.unit, stock: Number(r.stock) }));
}

function loadOrderOr404(id) {
  const row = typeof id === 'string' && id.length <= 80 ? stmt.orderById.get(id) : null;
  if (!row) throw new HttpError(404, 'ORDER_NOT_FOUND', '订单不存在或已被删除');
  return rowToOrder(row);
}

function requireLiveService(serviceType) {
  const svc = findServiceById(serviceType);
  if (!svc || svc.enabled === false || svc.status !== 'live') {
    throw new HttpError(400, 'SERVICE_UNAVAILABLE', '所选服务板块暂未开放或已下架，请返回重新选择');
  }
  return svc;
}

function sanitizeRawV2State(raw, serviceType) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'INVALID_CONFIG', '动态选配数据 v2State 格式非法');
  }
  const cleanBucketMap = (obj) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if (!isSafeIdentifier(k, NODE_ID_RE)) continue;
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
      const b = {};
      for (const [ogId, val] of Object.entries(v)) {
        if (!isSafeIdentifier(ogId, NODE_ID_RE)) continue;
        if (Array.isArray(val)) {
          b[ogId] = [...new Set(val.filter((x) => typeof x === 'string').map((x) => cleanStr(x, 40)).filter(Boolean))].slice(0, 20);
        } else if (typeof val === 'string') {
          const s = cleanStr(val, 40);
          if (s) b[ogId] = s;
        }
      }
      out[k] = b;
    }
    return out;
  };

  const addons = {};
  if (raw.addons && typeof raw.addons === 'object' && !Array.isArray(raw.addons)) {
    for (const [grpId, val] of Object.entries(raw.addons)) {
      if (!isSafeIdentifier(grpId, NODE_ID_RE)) continue;
      if (Array.isArray(val)) {
        addons[grpId] = [...new Set(val.filter((x) => typeof x === 'string').map((x) => x.trim()).filter(Boolean))].slice(0, 30);
      } else if (typeof val === 'string') {
        addons[grpId] = val.trim();
      }
    }
  }

  const notes = {};
  if (raw.notes && typeof raw.notes === 'object' && !Array.isArray(raw.notes)) {
    for (const [itemId, val] of Object.entries(raw.notes)) {
      if (!isSafeIdentifier(itemId, NODE_ID_RE)) continue;
      if (typeof val === 'string') {
        const s = cleanStr(val, 30);
        if (s) notes[itemId] = s;
      }
    }
  }

  return {
    v: 2,
    serviceType,
    std: cleanBucketMap(raw.std),
    addons,
    addonOpts: cleanBucketMap(raw.addonOpts),
    notes
  };
}

/**
 * 严格软下架、节点存在性与互斥序号冲突拦截：
 * 1. 任何被选中的 L2 / L3 / L4 / 选项组 / 颜色规格若已下架或不存在，立即返 400 ITEM_UNAVAILABLE；
 * 2. 同一父级下同时选中 ≥ 2 个相同 mutexGroup 的上架加配项或选项，立即返 400 INVALID_OPTION。
 */
function assertDynamicSelectionAvailable(service, dynState) {
  const grpIndex = new Map();
  const partIndex = new Map();
  (service.sections || []).forEach((sec) => {
    (sec.parts || []).forEach((part) => {
      partIndex.set(part.id, { sec, part });
      (part.addonGroups || []).forEach((grp) => {
        grpIndex.set(grp.id, { sec, part, grp });
      });
    });
  });

  const checkChosenOptions = (optionGroups, bucket, ownerName) => {
    if (!bucket || typeof bucket !== 'object') return;
    const ogMap = new Map((optionGroups || []).map((og) => [og.id, og]));
    for (const [ogId, rawVal] of Object.entries(bucket)) {
      const vals = Array.isArray(rawVal) ? rawVal : (rawVal ? [rawVal] : []);
      if (!vals.length) continue;
      const og = ogMap.get(ogId);
      if (!og || og.enabled === false) {
        const label = og ? `${ownerName} · ${og.name}` : ownerName;
        throw new HttpError(400, 'ITEM_UNAVAILABLE', `所选配件「${label}」已下架或失效，请刷新页面后重新选择`);
      }
      for (const lbl of vals) {
        const opt = (og.options || []).find((o) => o.label === lbl);
        if (!opt || opt.enabled === false) {
          throw new HttpError(400, 'ITEM_UNAVAILABLE', `所选配件「${ownerName} · ${lbl}」已下架或失效，请刷新页面后重新选择`);
        }
      }
    }
  };

  // 1. 校验客户选中的所有加配项及其下属选项（统一兼容字符串或数组入参）
  for (const [grpId, rawSel] of Object.entries(dynState.addons || {})) {
    const ids = Array.isArray(rawSel) ? rawSel.filter(Boolean) : (rawSel ? [rawSel] : []);
    if (!ids.length) continue;
    const hit = grpIndex.get(grpId);
    if (!hit) {
      throw new HttpError(400, 'ITEM_UNAVAILABLE', '所选配件分组已下架或失效，请刷新页面后重新选择');
    }
    const { sec, part, grp } = hit;
    for (const itemId of ids) {
      const item = (grp.items || []).find((it) => it.id === itemId);
      if (!item) {
        throw new HttpError(400, 'ITEM_UNAVAILABLE', '所选配件不存在或已失效，请刷新页面后重新选择');
      }
      if (sec.enabled === false || part.enabled === false || part.hasAddons === false || grp.enabled === false || item.enabled === false) {
        throw new HttpError(400, 'ITEM_UNAVAILABLE', `所选配件「${item.name}」已下架或失效，请刷新页面后重新选择`);
      }
      checkChosenOptions(item.optionGroups, dynState.addonOpts && dynState.addonOpts[item.id], item.name);
    }
  }

  // 2. 校验未被替换的生效标配项及其下属选项（若标配子项被单独软下架，视同无标配按需加购部件）
  (service.sections || []).filter((s) => s.enabled !== false).forEach((sec) => {
    (sec.parts || []).filter((p) => p.enabled !== false).forEach((part) => {
      if (!part.standard || !part.standard.exists || !part.standard.item) return;
      if (JH_V2.isPartStandardOverridden(part, dynState)) return;
      const stdItem = part.standard.item;
      const stdBucket = dynState.std && dynState.std[part.id];
      const hasStdValues = stdBucket && Object.values(stdBucket).some((v) => (Array.isArray(v) ? v.length > 0 : Boolean(v)));
      if (stdItem.enabled === false) {
        if (hasStdValues) {
          throw new HttpError(400, 'ITEM_UNAVAILABLE', `标配项「${stdItem.name}」已下架或失效，请刷新页面后重新选择`);
        }
        return;
      }
      checkChosenOptions(stdItem.optionGroups, stdBucket, `${part.name} · ${stdItem.name}`);
    });
  });

  // 3. 若客户向已下架/不存在的标配部件传入了非空 std 选择，也拦截并提示刷新最新目录
  for (const [partId, bucket] of Object.entries(dynState.std || {})) {
    const hasValues = bucket && Object.values(bucket).some((v) => (Array.isArray(v) ? v.length > 0 : Boolean(v)));
    if (!hasValues) continue;
    const found = partIndex.get(partId);
    if (!found || found.sec.enabled === false || found.part.enabled === false) {
      const label = found && found.part ? found.part.name : '标配部件';
      throw new HttpError(400, 'ITEM_UNAVAILABLE', `所选部件「${label}」已下架或调整，请刷新页面后重新选择`);
    }
    if (!JH_V2.isPartStandardOverridden(found.part, dynState)) {
      if (!found.part.standard || !found.part.standard.exists || !found.part.standard.item) {
        throw new HttpError(400, 'ITEM_UNAVAILABLE', `所选部件「${found.part.name}」标配方案已调整，请刷新页面后重新选择`);
      }
    }
  }

  // 4. 互斥序号强校验（同父级下 ≥ 2 个相同 mutexGroup 立即返 400 INVALID_OPTION）
  const mutexCheck = JH_V2.validateMutexConstraints(service, dynState);
  if (!mutexCheck.ok) {
    throw new HttpError(400, 'INVALID_OPTION', mutexCheck.error, mutexCheck.field ? { field: mutexCheck.field } : undefined);
  }
}

function buildQuoteFromV2Evaluation(ev, priceVer) {
  return {
    priceVersion: priceVer || JH_CALC.priceVersion,
    basePackageName: ev.basePackageName,
    prices: { ...ev.prices },
    basePrice: ev.basePrice,
    addonTotal: ev.addonTotal,
    totalPrice: ev.totalPrice,
    lines: ev.lines.map((g) => ({
      group: g.group,
      ...(g.secId ? { secId: g.secId } : {}),
      items: g.items.map((it) => ({
        part: it.part,
        ...(it.partId ? { partId: it.partId } : {}),
        ...(it.itemId ? { itemId: it.itemId } : {}),
        text: it.text,
        price: it.price,
        ...(it.isSelf ? { isSelf: true } : {}),
        ...(it.isFreeAddon ? { isFreeAddon: true } : {})
      }))
    }))
  };
}

/**
 * 统一校验并重算客户提交的选配（同时支持 v2 动态状态 body.v2State 与老版 28 字段 body.state）
 */
function evaluateCustomerPayload(body, { forcedServiceType, pricesOverride, priceVersionOverride } = {}) {
  const customerName = cleanStr(body.customerName, 40) || '匿名客户';
  const contact = cleanStr(body.contact, 60);
  const remark = cleanStr(body.remark, 200);
  const hasV2 = Boolean(body.v2State !== undefined && body.v2State !== null);

  if (hasV2) {
    if (typeof body.v2State !== 'object' || Array.isArray(body.v2State) || body.v2State.v !== 2) {
      throw new HttpError(400, 'INVALID_CONFIG', '动态选配数据 v2State 格式错误');
    }
    const serviceType = forcedServiceType || cleanStr(body.serviceType || body.v2State.serviceType, 64) || 'ps4_mod';
    const service = requireLiveService(serviceType);
    const dynState = sanitizeRawV2State(body.v2State, service.id);

    assertDynamicSelectionAvailable(service, dynState);

    const P = pricesOverride || JH_V2.buildMergedPriceMap(activeCatalog, activePrices);
    const ev = JH_V2.evaluateService(service, dynState, P);
    if (!ev.valid) {
      throw new HttpError(400, 'INVALID_CONFIG', ev.errors[0].msg, { field: ev.errors[0].field });
    }
    const bom = JH_V2.buildBomService(service, ev.state);
    const legacyState = JH_V2.dynamicToLegacyState(ev.state, service);
    const quote = buildQuoteFromV2Evaluation(ev, priceVersionOverride || (pricesOverride ? 'custom' : JH_CALC.priceVersion));

    return {
      customerName,
      contact,
      remark,
      service,
      serviceType: service.id,
      state: legacyState,
      v2State: ev.state,
      bom,
      quote,
      basePrice: ev.basePrice,
      addonTotal: ev.addonTotal,
      totalPrice: ev.totalPrice
    };
  }

  // 兼容旧版客户端（仅传 28 字段 body.state）
  const serviceType = forcedServiceType || cleanStr(body.serviceType, 64) || 'ps4_mod';
  const service = requireLiveService(serviceType);
  if (!body.state || typeof body.state !== 'object' || Array.isArray(body.state)) {
    throw new HttpError(400, 'VALIDATION_ERROR', '缺少选配数据 state');
  }
  const typeCheck = JH_CALC.validateStateTypes(body.state);
  if (!typeCheck.ok) {
    throw new HttpError(400, 'INVALID_OPTION', typeCheck.msg, { field: typeCheck.field });
  }

  const evalOpts = pricesOverride
    ? { prices: pricesOverride, priceVersion: priceVersionOverride || 'custom' }
    : (priceVersionOverride ? { priceVersion: priceVersionOverride } : {});
  const ev = JH_CALC.evaluate(body.state, evalOpts);
  if (!ev.valid) {
    throw new HttpError(400, 'VALIDATION_ERROR', ev.errors[0].msg, { field: ev.errors[0].field });
  }

  // 即使走老版 state，也同步做软下架拦截并生成 v2State 与不可变 BOM 快照
  const mappedV2 = JH_V2.legacyToDynamicState(legacyFeelCompatState(ev.state), service);
  assertDynamicSelectionAvailable(service, mappedV2);
  const bom = JH_CALC.buildBom(ev.state);
  const quote = JH_CALC.quoteFromEvaluation(ev);

  return {
    customerName,
    contact,
    remark,
    service,
    serviceType: service.id,
    state: ev.state,
    v2State: mappedV2,
    bom,
    quote,
    basePrice: ev.basePrice,
    addonTotal: ev.addonTotal,
    totalPrice: ev.totalPrice
  };
}

function oldOrderPricesInfo(order) {
  const q = order && order.quote;
  if (q && q.prices && typeof q.prices === 'object') {
    return {
      prices: JH_V2.buildMergedPriceMap(activeCatalog, q.prices),
      priceVersion: q.priceVersion || 'custom'
    };
  }
  if (q && q.priceVersion && PRICE_TABLES[q.priceVersion]) {
    return {
      prices: JH_V2.buildMergedPriceMap(activeCatalog, PRICE_TABLES[q.priceVersion]),
      priceVersion: q.priceVersion
    };
  }
  return null;
}

function applyOrderPatch(order, body, { allowStatus = true } = {}) {
  const next = { ...order };
  if (allowStatus && body.status !== undefined) {
    if (!ORDER_STATUSES.includes(body.status)) {
      throw new HttpError(400, 'INVALID_STATUS', `订单状态非法，仅支持：${ORDER_STATUSES.join(' / ')}`);
    }
    if (body.status === '已取消' && order.stockDeducted) {
      throw new HttpError(409, 'STOCK_DEDUCTED', '该订单已扣减库存，请先撤销扣减后再取消订单');
    }
    if (order.status === '已取消' && body.status !== '已取消' && order.customerAction === 'cancel') {
      next.customerModified = false;
      next.customerAction = '';
    }
    next.status = body.status;
  }
  if (body.adminAdjust !== undefined) {
    const n = parseDecimal(body.adminAdjust, { integer: false });
    if (!Number.isFinite(n)) throw new HttpError(400, 'INVALID_ADJUST', '后台调价金额必须是有效数字');
    next.adminAdjust = round2(Math.max(-order.totalPrice, Math.min(99999, n)));
  }
  if (body.adminAdjustNote !== undefined) next.adminAdjustNote = cleanStr(body.adminAdjustNote, 60);
  if (body.internalSwitchNote !== undefined) next.internalSwitchNote = cleanStr(body.internalSwitchNote, 80);
  return next;
}

function persistAdminOrder(order, bomOverride) {
  const bomToSave = Array.isArray(bomOverride) ? bomOverride : (Array.isArray(order.bom) ? order.bom : []);
  stmt.orderUpdateAdmin.run(
    order.status,
    order.adminAdjust,
    order.adminAdjustNote,
    order.internalSwitchNote,
    order.stockDeducted ? 1 : 0,
    order.customerModified ? 1 : 0,
    order.customerAction || '',
    JSON.stringify(bomToSave),
    new Date().toISOString(),
    order.id
  );
}

/** 优先使用订单落库时的不可变 BOM 快照（含合法空数组 [] 快照）加减库存，防止日后目录改名/下架影响老单 */
function applyOrderBomToInventory(order, direction) {
  let bom = Array.isArray(order.bom) ? order.bom : null;
  if (!bom) {
    const svc = findServiceById(order.serviceType || 'ps4_mod');
    bom = (order.v2State && svc) ? JH_V2.buildBomService(svc, order.v2State) : JH_CALC.buildBom(order.state);
  }
  bom.forEach((b) => {
    if (b && b.code && Number(b.qty) > 0) {
      stmt.invAddStock.run(direction * Number(b.qty), b.code);
    }
  });
  return bom;
}

// ============================================================================
// 业务处理器 —— C 端公共接口与订单（含 3 笔进行中订单上限）
// ============================================================================
function handleGetPublicCatalog(req, res) {
  sendJson(res, 200, { ok: true, ...getPublicCatalogSnapshot() });
}

function nextOrderCode() {
  const day = beijingDay();
  let seq = Number(stmt.seqNext.get(day).last);
  const maxRow = stmt.seqMaxExistingForDay.get(`JH-${day}-%`);
  if (maxRow) {
    const existing = parseInt(String(maxRow.code).split('-')[2], 10);
    if (Number.isFinite(existing) && existing >= seq) {
      db.prepare('UPDATE order_seq SET last = ? WHERE day = ?').run(existing + 1, day);
      seq = existing + 1;
    }
  }
  return `JH-${day}-${String(seq).padStart(3, '0')}`;
}

function normalizeContactForQuota(raw) {
  return cleanStr(raw, 60).toLowerCase();
}

function findCustomerActiveOrders({ cidInfo, contact, customerName, ip }) {
  const byId = new Map();

  // 维度 1：同浏览器/设备长效匿名 Cookie jh_cid
  if (!cidInfo.isNew && cidInfo.cid) {
    stmt.orderActiveByCid.all(cidInfo.cid).forEach((r) => byId.set(r.id, r));
  }

  // 维度 2：跨设备同联系方式归并
  const normContact = normalizeContactForQuota(contact);
  if (normContact) {
    stmt.orderActiveWithContact.all().forEach((r) => {
      if (normalizeContactForQuota(r.contact) === normContact) {
        byId.set(r.id, r);
      }
    });
  }

  // 维度 3：无痕模式兜底（新 cid + 未填联系方式 + 填写了非匿名的客户昵称 + 同 IP）
  if (cidInfo.isNew && !normContact && customerName && customerName !== '匿名客户') {
    stmt.orderActiveByIpName.all(ip, customerName).forEach((r) => byId.set(r.id, r));
  }

  return Array.from(byId.values()).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
}

async function handleCreateOrder(req, res) {
  const ip = getClientIp(req);
  checkRateLimit('order', ip, ORDER_RATE_LIMIT, '提交过于频繁');
  const body = await readJsonBody(req);
  const clientPriceRev = cleanStr(body.priceRevision, 64);
  if (clientPriceRev && clientPriceRev !== priceRevision) {
    throw new HttpError(
      409,
      'PRICE_CHANGED',
      '工坊刚刚更新了价格，已为您刷新为最新报价，请核对后重新提交',
      { prices: getPriceSnapshot() }
    );
  }

  const evaluated = evaluateCustomerPayload(body);
  const { customerName, contact, remark, serviceType, state, v2State, bom, quote, basePrice, addonTotal, totalPrice } = evaluated;
  const cidInfo = resolveOrCreateCustomerCid(req);

  const clientFp = cleanStr(body.clientFingerprint, 128);
  const hasV2 = Boolean(body.v2State !== undefined && body.v2State !== null);
  const fpKey = clientFp
    ? sha256(JSON.stringify({
      f: clientFp,
      svc: serviceType,
      n: customerName,
      c: contact,
      r: remark,
      s: hasV2 ? v2State : state,
      pr: priceRevision,
      cr: hasV2 ? catalogRevision : ''
    }))
    : '';

  const result = tx(() => {
    // ⚠️ 严格顺序 1：先检查 10 分钟内幂等防重（防第 3 单手抖连点被误判超限；若原单已绑定 customer_cid 则同步复用）
    if (fpKey) {
      const since = new Date(Date.now() - IDEMPOTENT_WINDOW_MS).toISOString();
      const hit = stmt.orderFindIdempotent.get(ip, fpKey, since);
      if (hit) {
        if (cidInfo.isNew && hit.customer_cid && CID_RE.test(hit.customer_cid)) {
          cidInfo.cid = hit.customer_cid;
        }
        const order = rowToOrder(hit);
        const token = issueOrderToken(order.id);
        return { reused: true, order, access: { token, pin: order.pin } };
      }
    }

    // ⚠️ 严格顺序 2：确认是新单后，执行单顾客 3 笔进行中订单上限检查
    const activeRows = findCustomerActiveOrders({ cidInfo, contact, customerName, ip });
    if (activeRows.length >= MAX_ACTIVE_ORDERS) {
      throw new HttpError(
        409,
        'ACTIVE_ORDER_LIMIT_REACHED',
        `每位顾客最多同时保留 ${MAX_ACTIVE_ORDERS} 笔进行中订单（已收货或已取消不计），请先在「我的订单」查看或处理现有订单`,
        {
          limit: MAX_ACTIVE_ORDERS,
          activeCount: activeRows.length,
          activeCodes: activeRows.map((r) => r.code)
        }
      );
    }

    const now = new Date().toISOString();
    const id = newOrderId();
    const code = nextOrderCode();
    const pin = generatePin();
    const stateJson = JSON.stringify(state);
    const v2StateJson = JSON.stringify(v2State);
    const bomJson = JSON.stringify(bom);

    stmt.orderInsert.run(
      id, code, now, now, now, customerName, contact, remark, stateJson,
      basePrice, addonTotal, totalPrice, encryptPin(pin), JSON.stringify(quote),
      ip, fpKey, serviceType, v2StateJson, bomJson, cidInfo.cid
    );
    stmt.revInsert.run(id, 1, now, 'customer', 'create', customerName, contact, remark, stateJson, v2StateJson, totalPrice);
    const token = issueOrderToken(id);
    const order = rowToOrder(stmt.orderById.get(id));
    return { reused: false, order, access: { token, pin } };
  });

  if (!result.reused) {
    bumpOrders();
    audit('order.create', { code: result.order.code, svc: serviceType, total: result.order.totalPrice, ip });
  }
  sendJson(
    res,
    result.reused ? 200 : 201,
    {
      ok: true,
      reused: result.reused,
      order: toPublicOrder(result.order),
      access: result.access
    },
    { 'Set-Cookie': buildCidCookie(req, cidInfo.cid) }
  );
}

async function handleFetchMyOrders(req, res) {
  const ip = getClientIp(req);
  checkRateLimit('mine', ip, MINE_RATE_LIMIT, '查询过于频繁');
  const body = await readJsonBody(req);
  if (!Array.isArray(body.tokens)) {
    throw new HttpError(400, 'INVALID_TOKENS', '缺少凭证列表 tokens');
  }
  const tokens = [...new Set(body.tokens.filter((t) => typeof t === 'string').slice(0, 30))];
  const items = tokens.map((token) => {
    const order = resolveOrderByToken(token);
    if (!order) return { token, ok: false, code: 'NOT_FOUND' };
    return { token, ok: true, order: toPublicOrder(order), pin: order.pin };
  });
  sendJson(res, 200, { ok: true, items });
}

async function handleLookupOrder(req, res) {
  const ip = getClientIp(req);
  const locked = getFailLock(lookupFailMap, ip);
  if (locked > 0) {
    throw new HttpError(429, 'LOOKUP_LOCKED', `输错次数过多，请 ${locked} 秒后再试`, { retryAfter: locked });
  }
  checkRateLimit('lookup', ip, LOOKUP_RATE_LIMIT, '查询过于频繁');
  const body = await readJsonBody(req);
  const code = cleanStr(body.code, 32).toUpperCase();
  const pin = cleanStr(body.pin, 16);

  const lockedNow = getFailLock(lookupFailMap, ip);
  if (lockedNow > 0) {
    throw new HttpError(429, 'LOOKUP_LOCKED', `输错次数过多，请 ${lockedNow} 秒后再试`, { retryAfter: lockedNow });
  }
  const validFormat = /^JH-\d{8}-\d{3,}$/.test(code);
  const codeLocked = validFormat ? getFailLock(lookupCodeFailMap, code) : 0;
  if (codeLocked > 0) {
    throw new HttpError(
      429,
      'LOOKUP_CODE_LOCKED',
      `该配置码的查询码输错次数过多，已临时锁定，请 ${Math.ceil(codeLocked / 60)} 分钟后再试，或联系客服重置查询码`,
      { retryAfter: codeLocked }
    );
  }

  const row = validFormat && /^\d{6}$/.test(pin) ? stmt.orderByCode.get(code) : null;
  const order = row ? rowToOrder(row) : null;
  const ok = Boolean(order && order.pin && timingSafeEqualStr(pin, order.pin));

  if (!ok) {
    if (validFormat) {
      const codeRec = recordFail(lookupCodeFailMap, code);
      if (codeRec.fails >= LOOKUP_CODE_MAX_FAILS) codeRec.lockUntil = Date.now() + LOOKUP_CODE_LOCK_MS;
    }
    const rec = recordFail(lookupFailMap, ip);
    if (rec.fails >= LOOKUP_MAX_FAILS) {
      rec.lockUntil = Date.now() + LOOKUP_LOCK_MS;
      const retryAfter = Math.ceil(LOOKUP_LOCK_MS / 1000);
      throw new HttpError(429, 'LOOKUP_LOCKED', `连续输错 ${LOOKUP_MAX_FAILS} 次，请 ${retryAfter} 秒后再试`, { retryAfter });
    }
    const remainingAttempts = LOOKUP_MAX_FAILS - rec.fails;
    throw new HttpError(404, 'LOOKUP_FAILED', `配置码或查询码不正确（剩余 ${remainingAttempts} 次尝试机会）`, { remainingAttempts });
  }

  lookupFailMap.delete(ip);
  lookupCodeFailMap.delete(code);
  const token = tx(() => issueOrderToken(order.id));
  sendJson(res, 200, {
    ok: true,
    order: toPublicOrder(order),
    access: { token, pin: order.pin }
  });
}

async function handleUpdateMyOrder(req, res, id) {
  const ip = getClientIp(req);
  checkRateLimit('mutate', ip, MUTATE_RATE_LIMIT, '操作过于频繁');
  const body = await readJsonBody(req);
  const expectVersion = parseDecimal(body.expectVersion, { integer: true });
  if (!Number.isInteger(expectVersion) || expectVersion < 1) {
    throw new HttpError(400, 'INVALID_VERSION', '缺少有效的订单版本号');
  }
  const clientPriceRev = cleanStr(body.priceRevision, 64);
  const hasV2 = Boolean(body.v2State !== undefined && body.v2State !== null);

  const result = tx(() => {
    const authedOrder = resolveOrderByToken(body.token);
    if (!authedOrder || authedOrder.id !== id) {
      throw new HttpError(404, 'ORDER_NOT_FOUND', '订单不存在或已被删除，请联系客服');
    }
    if (authedOrder.status === '已取消') {
      throw new HttpError(409, 'ORDER_CANCELLED', '该订单已取消，无法再修改', { order: toPublicOrder(authedOrder) });
    }
    if (!isCustomerEditable(authedOrder)) {
      throw new HttpError(409, 'ORDER_LOCKED', '工坊已锁单备料，配置不能再修改；如需调整请联系客服', { order: toPublicOrder(authedOrder) });
    }
    if (expectVersion !== authedOrder.version) {
      throw new HttpError(409, 'VERSION_CONFLICT', '该订单刚在其他设备上修改过，已为您刷新为最新版本，请重新修改', { order: toPublicOrder(authedOrder) });
    }

    const serviceType = authedOrder.serviceType || 'ps4_mod';
    const service = requireLiveService(serviceType);

    let configChanged = false;
    if (hasV2) {
      if (typeof body.v2State !== 'object' || Array.isArray(body.v2State) || body.v2State.v !== 2) {
        throw new HttpError(400, 'INVALID_CONFIG', '动态选配数据 v2State 格式错误');
      }
      const cleanNextDyn = sanitizeRawV2State(body.v2State, service.id);
      assertDynamicSelectionAvailable(service, cleanNextDyn);
      const oldDyn = JH_V2.ensureDynState(authedOrder.v2State || legacyFeelCompatState(authedOrder.state), service);
      configChanged = JH_V2.pricingSignatureDynamic(service, oldDyn) !== JH_V2.pricingSignatureDynamic(service, cleanNextDyn);
    } else {
      if (!body.state || typeof body.state !== 'object' || Array.isArray(body.state)) {
        throw new HttpError(400, 'VALIDATION_ERROR', '缺少选配数据 state');
      }
      const typeCheck = JH_CALC.validateStateTypes(body.state);
      if (!typeCheck.ok) {
        throw new HttpError(400, 'INVALID_OPTION', typeCheck.msg, { field: typeCheck.field });
      }
      configChanged = JH_CALC.hasConfigChanged(authedOrder.state, body.state);
    }

    let pricesOverride = null;
    let priceVersionOverride = null;
    let legacyPreserve = false;

    if (!configChanged) {
      const oldInfo = oldOrderPricesInfo(authedOrder);
      if (oldInfo) {
        pricesOverride = oldInfo.prices;
        priceVersionOverride = oldInfo.priceVersion;
      } else {
        legacyPreserve = true;
      }
    } else if (clientPriceRev && clientPriceRev !== priceRevision) {
      throw new HttpError(
        409,
        'PRICE_CHANGED',
        '工坊刚刚更新了价格，已为您刷新为最新报价，请核对后再保存修改',
        { prices: getPriceSnapshot() }
      );
    }

    const evaluated = evaluateCustomerPayload(body, {
      forcedServiceType: service.id,
      pricesOverride,
      priceVersionOverride
    });

    let quoteObj = evaluated.quote;
    let nextBase = evaluated.basePrice;
    let nextAddon = evaluated.addonTotal;
    let nextTotal = evaluated.totalPrice;

    if (legacyPreserve) {
      nextBase = authedOrder.basePrice;
      nextAddon = authedOrder.addonTotal;
      nextTotal = authedOrder.totalPrice;
      quoteObj = {
        ...quoteObj,
        priceVersion: 'legacy',
        legacy: true,
        prices: undefined,
        basePrice: nextBase,
        addonTotal: nextAddon,
        totalPrice: nextTotal
      };
      quoteObj.lines.forEach((g) => g.items.forEach((it) => { it.price = null; }));
    }

    const now = new Date().toISOString();
    const nextVersion = authedOrder.version + 1;
    const nextAdjust = round2(Math.max(-nextTotal, authedOrder.adminAdjust));
    const stateJson = JSON.stringify(evaluated.state);
    const v2StateJson = JSON.stringify(evaluated.v2State);
    const bomJson = JSON.stringify(evaluated.bom);

    stmt.orderUpdateByCustomer.run(
      evaluated.customerName, evaluated.contact, evaluated.remark, stateJson, v2StateJson, bomJson,
      nextBase, nextAddon, nextTotal, nextAdjust, JSON.stringify(quoteObj),
      nextVersion, now, now, now, id
    );
    stmt.revInsert.run(id, nextVersion, now, 'customer', 'edit', evaluated.customerName, evaluated.contact, evaluated.remark, stateJson, v2StateJson, nextTotal);
    return { order: rowToOrder(stmt.orderById.get(id)), reusedOldPricing: !configChanged };
  });

  bumpOrders();
  audit('order.edit', { code: result.order.code, v: result.order.version, total: result.order.totalPrice, reusedOldPricing: result.reusedOldPricing, ip });
  sendJson(res, 200, { ok: true, order: toPublicOrder(result.order), reusedOldPricing: result.reusedOldPricing });
}

async function handleCancelMyOrder(req, res, id) {
  const ip = getClientIp(req);
  checkRateLimit('mutate', ip, MUTATE_RATE_LIMIT, '操作过于频繁');
  const body = await readJsonBody(req);
  const expectVersion = parseDecimal(body.expectVersion, { integer: true });
  if (!Number.isInteger(expectVersion) || expectVersion < 1) {
    throw new HttpError(400, 'INVALID_VERSION', '缺少有效的订单版本号');
  }

  const updated = tx(() => {
    const authedOrder = resolveOrderByToken(body.token);
    if (!authedOrder || authedOrder.id !== id) {
      throw new HttpError(404, 'ORDER_NOT_FOUND', '订单不存在或已被删除，请联系客服');
    }
    if (authedOrder.status === '已取消') {
      throw new HttpError(409, 'ORDER_CANCELLED', '该订单已经取消了', { order: toPublicOrder(authedOrder) });
    }
    if (!isCustomerEditable(authedOrder)) {
      throw new HttpError(409, 'ORDER_LOCKED', '工坊已锁单备料，订单不能再取消；如需调整请联系客服', { order: toPublicOrder(authedOrder) });
    }
    if (expectVersion !== authedOrder.version) {
      throw new HttpError(409, 'VERSION_CONFLICT', '该订单刚在其他设备上修改过，已为您刷新为最新版本', { order: toPublicOrder(authedOrder) });
    }
    const now = new Date().toISOString();
    const nextVersion = authedOrder.version + 1;
    stmt.orderCancelByCustomer.run(nextVersion, now, now, now, id);
    stmt.revInsert.run(
      id, nextVersion, now, 'customer', 'cancel',
      authedOrder.customerName, authedOrder.contact, authedOrder.remark,
      JSON.stringify(authedOrder.state), JSON.stringify(authedOrder.v2State || {}), authedOrder.totalPrice
    );
    return rowToOrder(stmt.orderById.get(id));
  });

  bumpOrders();
  audit('order.cancel', { code: updated.code, v: updated.version, ip });
  sendJson(res, 200, { ok: true, order: toPublicOrder(updated) });
}

// ============================================================================
// 业务处理器 —— 管理员鉴权
// ============================================================================
async function handleLogin(req, res) {
  const ip = getClientIp(req);
  const locked = getFailLock(loginFailMap, ip);
  if (locked > 0) {
    throw new HttpError(429, 'LOGIN_LOCKED', `输错次数过多，请 ${locked} 秒后再试`, { retryAfter: locked });
  }
  const body = await readJsonBody(req);
  const password = typeof body.password === 'string' ? body.password.trim().slice(0, 256) : '';
  const stored = stmt.getSetting.get('admin_password_hash');
  const ok = password.length > 0 && Boolean(stored) && (await verifyPassword(password, stored.value));

  if (!ok) {
    const lockedNow = getFailLock(loginFailMap, ip);
    if (lockedNow > 0) {
      throw new HttpError(429, 'LOGIN_LOCKED', `输错次数过多，请 ${lockedNow} 秒后再试`, { retryAfter: lockedNow });
    }
    const rec = recordFail(loginFailMap, ip);
    if (rec.fails >= LOGIN_MAX_FAILS) {
      rec.lockUntil = Date.now() + LOGIN_LOCK_MS;
      const retryAfter = Math.ceil(LOGIN_LOCK_MS / 1000);
      throw new HttpError(429, 'LOGIN_LOCKED', `连续输错 ${LOGIN_MAX_FAILS} 次，请 ${retryAfter} 秒后再试`, { retryAfter });
    }
    const remainingAttempts = LOGIN_MAX_FAILS - rec.fails;
    throw new HttpError(401, 'WRONG_PASSWORD', `密码错误（剩余 ${remainingAttempts} 次尝试机会）`, { remainingAttempts });
  }

  loginFailMap.delete(ip);
  const token = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  stmt.sessInsert.run(sha256(token), now, now + SESSION_TTL_MS, ip);
  sendJson(res, 200, { ok: true }, { 'Set-Cookie': buildSessionCookie(req, token, Math.floor(SESSION_TTL_MS / 1000)) });
}

function handleMe(req, res) {
  requireAdmin(req);
  sendJson(res, 200, { ok: true, authenticated: true });
}

function handleLogout(req, res) {
  const sess = getSession(req);
  if (sess) stmt.sessDelete.run(sess.hash);
  sendJson(res, 200, { ok: true }, { 'Set-Cookie': buildSessionCookie(req, '', 0) });
}

async function handleChangePassword(req, res) {
  const sess = requireAdmin(req);
  const body = await readJsonBody(req);
  const oldPassword = typeof body.oldPassword === 'string' ? body.oldPassword.trim().slice(0, 256) : '';
  const newPassword = typeof body.newPassword === 'string' ? body.newPassword.trim() : '';
  const stored = stmt.getSetting.get('admin_password_hash');
  if (!oldPassword || !stored || !(await verifyPassword(oldPassword, stored.value))) {
    throw new HttpError(400, 'WRONG_OLD_PASSWORD', '当前密码不正确');
  }
  if (newPassword.length < 4 || newPassword.length > 64) {
    throw new HttpError(400, 'INVALID_NEW_PASSWORD', '新密码长度需为 4 ~ 64 位');
  }
  const newHash = await hashPasswordAsync(newPassword);
  tx(() => {
    stmt.setSetting.run('admin_password_hash', newHash);
    stmt.sessDeleteOthers.run(sess.hash);
  });
  sendJson(res, 200, { ok: true });
}

// ============================================================================
// 业务处理器 —— 模块 C：L1~L4 动态目录管理（整树保存 + 细粒度 REST CRUD）
// ============================================================================
function reorderIfNeeded(arr, idx, rawOrder) {
  if (rawOrder === undefined || rawOrder === null) return;
  const target = parseDecimal(rawOrder, { integer: true });
  if (!Number.isInteger(target)) return;
  const clamped = Math.max(0, Math.min(arr.length - 1, target));
  if (clamped === idx) return;
  const [item] = arr.splice(idx, 1);
  arr.splice(clamped, 0, item);
}

function requireServiceInDraft(draftCatalog, serviceId) {
  const idx = (draftCatalog.services || []).findIndex((s) => s.id === serviceId);
  if (idx < 0) throw new HttpError(404, 'SERVICE_NOT_FOUND', `一级服务「${serviceId}」不存在`);
  return { svc: draftCatalog.services[idx], idx };
}

function handleAdminGetCatalog(req, res) {
  requireAdmin(req);
  sendJson(res, 200, { ok: true, ...getAdminCatalogSnapshot() });
}

async function handleAdminSaveServiceCatalog(req, res, serviceId) {
  requireAdmin(req);
  const body = await readJsonBody(req, MAX_CATALOG_BODY_BYTES);
  const baseRevision = typeof body.baseRevision === 'string' ? body.baseRevision.trim() : '';
  if (baseRevision && baseRevision !== catalogRevision) {
    // 乐观并发保护：整树保存前核对版本，防止手机 / 电脑同时编辑时后保存的静默覆盖先保存的（永久删除不可逆，必须拦截）
    throw new HttpError(409, 'CATALOG_CONFLICT', '目录刚在其他设备或页面更新过，请刷新后重新操作', { revision: catalogRevision });
  }
  tx(() => {
    if (body.catalog && typeof body.catalog === 'object') {
      commitCatalogUpdate(body.catalog);
    } else if (body.service && typeof body.service === 'object') {
      const draft = JH_V2.deepClone(activeCatalog);
      const nextSvc = { ...body.service, id: body.service.id || serviceId };
      const idx = draft.services.findIndex((s) => s.id === serviceId);
      if (idx >= 0) draft.services[idx] = nextSvc;
      else draft.services.push(nextSvc);
      commitCatalogUpdate(draft);
    } else {
      throw new HttpError(400, 'INVALID_CATALOG', '请传入 catalog 完整目录对象或 service 单服务对象');
    }
  });
  audit('admin.catalog.save', { serviceId, revision: catalogRevision });
  sendJson(res, 200, {
    ok: true,
    ...getAdminCatalogSnapshot(),
    prices: getPriceSnapshot()
  });
}

async function handleAdminCreateService(req, res) {
  requireAdmin(req);
  const body = await readJsonBody(req);
  const name = cleanStr(body.name, 40);
  if (!name) throw new HttpError(400, 'INVALID_CATALOG', '请输入一级服务名称');
  const id = body.id ? assertNodeId(body.id, '一级服务 ID') : JH_V2.genId('svc');
  const basePriceKey = body.basePriceKey ? assertNodeId(body.basePriceKey, '基础价格键') : `${id}_base`;
  const basePrice = parsePriceInt(body.basePrice ?? 0, { min: 0, max: 9999, label: `${name}基础套餐`, field: basePriceKey });

  let created = null;
  tx(() => {
    const draft = JH_V2.deepClone(activeCatalog);
    if (draft.services.some((s) => s.id === id)) {
      throw new HttpError(409, 'DUPLICATE_ID', `一级服务 ID「${id}」已存在`);
    }
    draft.services.push({
      id,
      name,
      subtitle: cleanStr(body.subtitle, 120) || '全新业务板块',
      badgeText: body.status === 'live' ? '已上线' : '筹备中',
      status: body.status === 'live' ? 'live' : 'reserved',
      icon: cleanStr(body.icon, 24) || 'ps4',
      basePackageName: cleanStr(body.basePackageName, 40) || '基础套餐',
      basePackageDesc: cleanStr(body.basePackageDesc, 80) || '整机标配方案',
      basePriceKey,
      basePrice,
      seedPrice: basePrice,
      enabled: body.enabled !== false,
      sections: Array.isArray(body.sections) ? body.sections : []
    });
    commitCatalogUpdate(draft);
    created = getAdminCatalogSnapshot().catalog.services.find((s) => s.id === id);
  });
  audit('admin.catalog.l1.create', { id, name });
  sendJson(res, 201, { ok: true, service: created, ...getAdminCatalogSnapshot(), prices: getPriceSnapshot() });
}

async function handleAdminPatchService(req, res, serviceId) {
  requireAdmin(req);
  const body = await readJsonBody(req);
  let updated = null;
  tx(() => {
    const draft = JH_V2.deepClone(activeCatalog);
    const { svc, idx } = requireServiceInDraft(draft, serviceId);
    if (body.name !== undefined) {
      const n = cleanStr(body.name, 40);
      if (!n) throw new HttpError(400, 'INVALID_CATALOG', '一级服务名称不能为空');
      svc.name = n;
    }
    if (body.subtitle !== undefined) svc.subtitle = cleanStr(body.subtitle, 120);
    if (body.badgeText !== undefined) svc.badgeText = cleanStr(body.badgeText, 20);
    if (body.status !== undefined) {
      if (body.status !== 'live' && body.status !== 'reserved') {
        throw new HttpError(400, 'INVALID_CATALOG', '服务状态仅支持 live 或 reserved');
      }
      svc.status = body.status;
    }
    if (body.icon !== undefined) svc.icon = cleanStr(body.icon, 24) || svc.icon;
    if (body.enabled !== undefined) svc.enabled = Boolean(body.enabled);
    if (body.basePackageName !== undefined) svc.basePackageName = cleanStr(body.basePackageName, 40) || svc.basePackageName;
    if (body.basePackageDesc !== undefined) svc.basePackageDesc = cleanStr(body.basePackageDesc, 80);
    if (body.basePrice !== undefined) {
      const min = (svc.id === 'ps4_mod' || svc.basePriceKey === 'base') ? 1 : 0;
      svc.basePrice = parsePriceInt(body.basePrice, { min, max: 9999, label: `${svc.name}基础套餐`, field: svc.basePriceKey });
    }
    reorderIfNeeded(draft.services, idx, body.order);
    commitCatalogUpdate(draft);
    updated = getAdminCatalogSnapshot().catalog.services.find((s) => s.id === serviceId);
  });
  audit('admin.catalog.l1.patch', { id: serviceId });
  sendJson(res, 200, { ok: true, service: updated, ...getAdminCatalogSnapshot(), prices: getPriceSnapshot() });
}

async function handleAdminCreateSection(req, res, serviceId) {
  requireAdmin(req);
  const body = await readJsonBody(req);
  const title = cleanStr(body.title, 50);
  if (!title) throw new HttpError(400, 'INVALID_CATALOG', '请输入二级大类标题');
  const id = body.id ? assertNodeId(body.id, '二级大类 ID') : JH_V2.genId('sec');
  const shortTitle = cleanStr(body.shortTitle, 16) || cleanStr(title, 4);

  let created = null;
  tx(() => {
    const draft = JH_V2.deepClone(activeCatalog);
    const { svc } = requireServiceInDraft(draft, serviceId);
    svc.sections.push({
      id,
      domId: id,
      catKey: id,
      numLabel: cleanStr(body.numLabel, 8),
      title,
      shortTitle,
      navTitle: cleanStr(body.navTitle, 24) || shortTitle,
      hint: cleanStr(body.hint, 80),
      icon: cleanStr(body.icon, 24) || 'default',
      ...(body.optionalSection ? { optionalSection: true } : {}),
      enabled: body.enabled !== false,
      parts: Array.isArray(body.parts) ? body.parts : []
    });
    commitCatalogUpdate(draft);
    created = getAdminCatalogSnapshot().catalog.services.find((s) => s.id === serviceId).sections.find((sec) => sec.id === id);
  });
  audit('admin.catalog.l2.create', { serviceId, id, title });
  sendJson(res, 201, { ok: true, section: created, ...getAdminCatalogSnapshot() });
}

async function handleAdminPatchSection(req, res, serviceId, secId) {
  requireAdmin(req);
  const body = await readJsonBody(req);
  let updated = null;
  tx(() => {
    const draft = JH_V2.deepClone(activeCatalog);
    const { svc } = requireServiceInDraft(draft, serviceId);
    const idx = (svc.sections || []).findIndex((s) => s.id === secId);
    if (idx < 0) throw new HttpError(404, 'SECTION_NOT_FOUND', `二级大类「${secId}」不存在`);
    const sec = svc.sections[idx];
    if (body.title !== undefined) {
      const t = cleanStr(body.title, 50);
      if (!t) throw new HttpError(400, 'INVALID_CATALOG', '二级大类标题不能为空');
      sec.title = t;
    }
    if (body.shortTitle !== undefined) sec.shortTitle = cleanStr(body.shortTitle, 16) || cleanStr(sec.title, 4);
    if (body.navTitle !== undefined) sec.navTitle = cleanStr(body.navTitle, 24) || sec.shortTitle;
    if (body.hint !== undefined) sec.hint = cleanStr(body.hint, 80);
    if (body.numLabel !== undefined) sec.numLabel = cleanStr(body.numLabel, 8);
    if (body.icon !== undefined) sec.icon = cleanStr(body.icon, 24) || sec.icon;
    if (body.optionalSection !== undefined) {
      if (body.optionalSection) sec.optionalSection = true;
      else delete sec.optionalSection;
    }
    if (body.enabled !== undefined) sec.enabled = Boolean(body.enabled);
    reorderIfNeeded(svc.sections, idx, body.order);
    commitCatalogUpdate(draft);
    updated = getAdminCatalogSnapshot().catalog.services.find((s) => s.id === serviceId).sections.find((s) => s.id === secId);
  });
  audit('admin.catalog.l2.patch', { serviceId, secId });
  sendJson(res, 200, { ok: true, section: updated, ...getAdminCatalogSnapshot() });
}

async function handleAdminCreatePart(req, res, serviceId, secId) {
  requireAdmin(req);
  const body = await readJsonBody(req);
  const name = cleanStr(body.name, 40);
  if (!name) throw new HttpError(400, 'INVALID_CATALOG', '请输入三级部件名称');
  const id = body.id ? assertNodeId(body.id, '三级部件 ID') : JH_V2.genId('part');

  let created = null;
  tx(() => {
    const draft = JH_V2.deepClone(activeCatalog);
    const { svc } = requireServiceInDraft(draft, serviceId);
    const sec = (svc.sections || []).find((s) => s.id === secId);
    if (!sec) throw new HttpError(404, 'SECTION_NOT_FOUND', `二级大类「${secId}」不存在`);

    const stdRaw = body.standard && typeof body.standard === 'object' ? body.standard : { exists: true };
    const stdExists = Boolean(stdRaw.exists);
    const hasAddons = body.hasAddons !== false;
    const defaultAgrp = hasAddons ? [{
      id: JH_V2.genId('grp'),
      title: `${name}加配`,
      mode: 'single',
      relation: stdExists ? 'replace' : 'stack',
      ruleText: '框内单选',
      enabled: true,
      items: []
    }] : [];

    sec.parts.push({
      id,
      domId: id,
      name,
      enabled: body.enabled !== false,
      standard: stdExists ? {
        exists: true,
        item: stdRaw.item && typeof stdRaw.item === 'object' ? stdRaw.item : {
          id: JH_V2.genId('std'),
          name: `${name}标配`,
          mediaKey: sanitizeMediaKey(`std_${id}`),
          bomCode: '',
          bomQty: 1,
          enabled: true,
          optionGroups: []
        }
      } : { exists: false, emptyLabel: cleanStr(stdRaw.emptyLabel, 30) || '按需加购', item: null },
      hasAddons,
      ...(body.noAddonNote ? { noAddonNote: cleanStr(body.noAddonNote, 80) } : {}),
      addonGroups: Array.isArray(body.addonGroups) ? body.addonGroups : defaultAgrp
    });

    commitCatalogUpdate(draft);
    const savedSec = getAdminCatalogSnapshot().catalog.services.find((s) => s.id === serviceId).sections.find((s) => s.id === secId);
    created = savedSec.parts.find((p) => p.id === id);
  });
  audit('admin.catalog.l3.create', { serviceId, secId, id, name });
  sendJson(res, 201, { ok: true, part: created, ...getAdminCatalogSnapshot() });
}

function findPartInService(svc, partId) {
  for (const sec of (svc.sections || [])) {
    const idx = (sec.parts || []).findIndex((p) => p.id === partId);
    if (idx >= 0) return { sec, part: sec.parts[idx], idx };
  }
  return null;
}

async function handleAdminPatchPart(req, res, serviceId, partId) {
  requireAdmin(req);
  const body = await readJsonBody(req);
  let updated = null;
  tx(() => {
    const draft = JH_V2.deepClone(activeCatalog);
    const { svc } = requireServiceInDraft(draft, serviceId);
    const found = findPartInService(svc, partId);
    if (!found) throw new HttpError(404, 'PART_NOT_FOUND', `三级部件「${partId}」不存在`);
    const { sec, part, idx } = found;

    if (body.name !== undefined) {
      const n = cleanStr(body.name, 40);
      if (!n) throw new HttpError(400, 'INVALID_CATALOG', '三级部件名称不能为空');
      part.name = n;
    }
    if (body.enabled !== undefined) part.enabled = Boolean(body.enabled);
    if (body.hasAddons !== undefined) part.hasAddons = Boolean(body.hasAddons);
    if (body.noAddonNote !== undefined) part.noAddonNote = cleanStr(body.noAddonNote, 80);
    if (body.standard && typeof body.standard === 'object') {
      if (body.standard.exists) {
        part.standard = {
          exists: true,
          item: body.standard.item || (part.standard && part.standard.item) || {
            id: JH_V2.genId('std'),
            name: `${part.name}标配`,
            mediaKey: sanitizeMediaKey(`std_${part.id}`),
            bomCode: '',
            bomQty: 1,
            enabled: true,
            optionGroups: []
          }
        };
      } else {
        part.standard = { exists: false, emptyLabel: cleanStr(body.standard.emptyLabel, 30) || '按需加购', item: null };
      }
    }
    if (Array.isArray(body.addonGroups)) part.addonGroups = body.addonGroups;
    reorderIfNeeded(sec.parts, idx, body.order);

    commitCatalogUpdate(draft);
    updated = findPartInService(getAdminCatalogSnapshot().catalog.services.find((s) => s.id === serviceId), partId).part;
  });
  audit('admin.catalog.l3.patch', { serviceId, partId });
  sendJson(res, 200, { ok: true, part: updated, ...getAdminCatalogSnapshot() });
}

async function handleAdminCreateItem(req, res, serviceId, partId) {
  requireAdmin(req);
  const body = await readJsonBody(req);
  const name = cleanStr(body.name, 50);
  if (!name) throw new HttpError(400, 'INVALID_CATALOG', '请输入配件名称');
  const id = body.id ? assertNodeId(body.id, '配件 ID') : JH_V2.genId('item');
  const mutexGroup = parseMutexGroup(body.mutexGroup, { fallback: 1, label: name });
  const relation = parseRelation(body.relation, { allowEmpty: true, label: name });
  const isSelf = Boolean(body.isSelf);
  const priceKey = isSelf ? '' : (body.priceKey ? assertNodeId(body.priceKey, '价格键') : `p_${id}`);
  const defaultPrice = isSelf ? 0 : parsePriceInt(body.defaultPrice ?? 0, { min: 0, max: 9999, label: name, field: priceKey });
  const mediaKey = sanitizeMediaKey(body.mediaKey, sanitizeMediaKey(`m_${id}`));

  let created = null;
  tx(() => {
    const draft = JH_V2.deepClone(activeCatalog);
    const { svc } = requireServiceInDraft(draft, serviceId);
    const found = findPartInService(svc, partId);
    if (!found) throw new HttpError(404, 'PART_NOT_FOUND', `三级部件「${partId}」不存在`);
    const { part } = found;

    part.hasAddons = true;
    if (!Array.isArray(part.addonGroups) || part.addonGroups.length === 0) {
      part.addonGroups = [{
        id: body.addonGroupId ? assertNodeId(body.addonGroupId, '加配框 ID') : JH_V2.genId('grp'),
        title: `${part.name}加配`,
        mode: 'single',
        relation: part.standard && part.standard.exists ? 'replace' : 'stack',
        ruleText: '按组单选',
        enabled: true,
        items: []
      }];
    }

    const grp = body.addonGroupId
      ? part.addonGroups.find((g) => g.id === body.addonGroupId)
      : part.addonGroups[0];
    if (!grp) throw new HttpError(404, 'ADDON_GROUP_NOT_FOUND', `加配框「${body.addonGroupId}」不存在`);

    grp.items.push({
      id,
      name,
      mutexGroup,
      ...(relation ? { relation } : {}),
      subHint: cleanStr(body.subHint, 60),
      tag: cleanStr(body.tag, 16),
      tagStyle: cleanStr(body.tagStyle, 16),
      priceKey,
      defaultPrice,
      ...(priceKey ? { seedPrice: defaultPrice } : {}),
      unit: cleanStr(body.unit, 12) || '套',
      desc: cleanStr(body.desc, 120) || `${grp.title}新增方案`,
      isSelf,
      hasNote: Boolean(body.hasNote),
      mediaKey,
      bomCode: body.bomCode ? String(body.bomCode).trim().toUpperCase() : '',
      bomQty: Number(body.bomQty) > 0 ? Math.round(Number(body.bomQty)) : 1,
      ...(body.attachBomNotePrefix ? { attachBomNotePrefix: cleanStr(body.attachBomNotePrefix, 40) } : {}),
      ...(body.bomNotePrefix ? { bomNotePrefix: cleanStr(body.bomNotePrefix, 40) } : {}),
      ...(body.linePartLabel ? { linePartLabel: cleanStr(body.linePartLabel, 30) } : {}),
      enabled: body.enabled !== false,
      optionGroups: Array.isArray(body.optionGroups) ? body.optionGroups : []
    });

    commitCatalogUpdate(draft);
    const savedSvc = getAdminCatalogSnapshot().catalog.services.find((s) => s.id === serviceId);
    const savedPart = findPartInService(savedSvc, partId).part;
    for (const g of savedPart.addonGroups) {
      const hit = g.items.find((x) => x.id === id);
      if (hit) { created = hit; break; }
    }
  });
  audit('admin.catalog.l4.create', { serviceId, partId, id, name });
  sendJson(res, 201, { ok: true, item: created, ...getAdminCatalogSnapshot(), prices: getPriceSnapshot() });
}

function findAddonItemInService(svc, itemId) {
  for (const sec of (svc.sections || [])) {
    for (const part of (sec.parts || [])) {
      for (const grp of (part.addonGroups || [])) {
        const idx = (grp.items || []).findIndex((it) => it.id === itemId);
        if (idx >= 0) return { sec, part, grp, item: grp.items[idx], idx };
      }
    }
  }
  return null;
}

async function handleAdminPatchItem(req, res, serviceId, itemId) {
  requireAdmin(req);
  const body = await readJsonBody(req);
  let updated = null;
  tx(() => {
    const draft = JH_V2.deepClone(activeCatalog);
    const { svc } = requireServiceInDraft(draft, serviceId);
    const found = findAddonItemInService(svc, itemId);
    if (!found) throw new HttpError(404, 'ITEM_NOT_FOUND', `配件「${itemId}」不存在`);
    const { grp, item, idx } = found;

    if (body.name !== undefined) {
      const n = cleanStr(body.name, 50);
      if (!n) throw new HttpError(400, 'INVALID_CATALOG', '配件名称不能为空');
      item.name = n;
    }
    if (body.mutexGroup !== undefined) {
      item.mutexGroup = parseMutexGroup(body.mutexGroup, { fallback: item.mutexGroup || 1, label: item.name });
    }
    if (body.relation !== undefined) {
      if (body.relation === '') delete item.relation;
      else item.relation = parseRelation(body.relation, { allowEmpty: false, label: item.name });
    }
    if (body.subHint !== undefined) item.subHint = cleanStr(body.subHint, 60);
    if (body.tag !== undefined) item.tag = cleanStr(body.tag, 16);
    if (body.tagStyle !== undefined) item.tagStyle = cleanStr(body.tagStyle, 16);
    if (body.enabled !== undefined) item.enabled = Boolean(body.enabled);
    if (body.unit !== undefined) item.unit = cleanStr(body.unit, 12) || item.unit;
    if (body.desc !== undefined) item.desc = cleanStr(body.desc, 120);
    if (body.isSelf !== undefined) {
      item.isSelf = Boolean(body.isSelf);
      if (!item.isSelf && !item.priceKey && item.pricingMode !== 'by_option_tier') {
        item.priceKey = `p_${item.id}`;
      }
    }
    if (body.hasNote !== undefined) item.hasNote = Boolean(body.hasNote);
    if (body.bomCode !== undefined) item.bomCode = body.bomCode ? String(body.bomCode).trim().toUpperCase() : '';
    if (body.bomQty !== undefined) item.bomQty = Math.max(0, Math.round(Number(body.bomQty) || 0));
    if (body.defaultPrice !== undefined && item.pricingMode !== 'by_option_tier' && !item.isSelf) {
      item.defaultPrice = parsePriceInt(body.defaultPrice, { min: 0, max: 9999, label: item.name, field: item.priceKey });
    }
    reorderIfNeeded(grp.items, idx, body.order);

    commitCatalogUpdate(draft);
    updated = findAddonItemInService(getAdminCatalogSnapshot().catalog.services.find((s) => s.id === serviceId), itemId).item;
  });
  audit('admin.catalog.l4.patch', { serviceId, itemId });
  sendJson(res, 200, { ok: true, item: updated, ...getAdminCatalogSnapshot(), prices: getPriceSnapshot() });
}

function findOptionGroupOwnerInService(svc, itemId, targetHint) {
  for (const sec of (svc.sections || [])) {
    for (const part of (sec.parts || [])) {
      if (part.standard && part.standard.exists && part.standard.item) {
        if (part.standard.item.id === itemId || (targetHint === 'std' && part.id === itemId)) {
          return part.standard.item;
        }
      }
      for (const grp of (part.addonGroups || [])) {
        const hit = (grp.items || []).find((it) => it.id === itemId);
        if (hit) return hit;
      }
    }
  }
  return null;
}

function findOptionGroupInService(svc, groupId) {
  for (const sec of (svc.sections || [])) {
    for (const part of (sec.parts || [])) {
      if (part.standard && part.standard.exists && part.standard.item) {
        const og = (part.standard.item.optionGroups || []).find((g) => g.id === groupId);
        if (og) return { owner: part.standard.item, og };
      }
      for (const grp of (part.addonGroups || [])) {
        for (const it of (grp.items || [])) {
          const og = (it.optionGroups || []).find((g) => g.id === groupId);
          if (og) return { owner: it, og };
        }
      }
    }
  }
  return null;
}

async function handleAdminCreateOptionGroup(req, res, serviceId, itemId) {
  requireAdmin(req);
  const body = await readJsonBody(req);
  const name = cleanStr(body.name, 40);
  if (!name) throw new HttpError(400, 'INVALID_CATALOG', '请输入选项分组名称');
  const id = body.id ? assertNodeId(body.id, '选项组 ID') : JH_V2.genId('og');
  const mutexGroup = parseMutexGroup(body.mutexGroup, { fallback: 1, label: name });

  let created = null;
  tx(() => {
    const draft = JH_V2.deepClone(activeCatalog);
    const { svc } = requireServiceInDraft(draft, serviceId);
    const owner = findOptionGroupOwnerInService(svc, itemId, body.target);
    if (!owner) throw new HttpError(404, 'ITEM_NOT_FOUND', `未找到目标配件或标配项「${itemId}」`);

    if (!Array.isArray(owner.optionGroups)) owner.optionGroups = [];
    owner.optionGroups.push({
      id,
      name,
      mutexGroup,
      mode: body.mode === 'multi' ? 'multi' : 'single',
      required: body.required !== undefined ? Boolean(body.required) : true,
      ...(body.mutexKey ? { mutexKey: cleanStr(body.mutexKey, 40) } : {}),
      ...(body.priceKey ? { priceKey: assertNodeId(body.priceKey, '价格键'), defaultPrice: parsePriceInt(body.defaultPrice ?? 0, { min: 0, max: 9999, label: name }) } : {}),
      ...(body.mediaKey ? { mediaKey: sanitizeMediaKey(body.mediaKey) } : {}),
      enabled: body.enabled !== false,
      options: Array.isArray(body.options)
        ? body.options.map((o) => (typeof o === 'string'
          ? { id: JH_V2.genId('opt'), label: o, mutexGroup, enabled: true }
          : { ...o, mutexGroup: o && o.mutexGroup !== undefined ? o.mutexGroup : mutexGroup }))
        : []
    });

    commitCatalogUpdate(draft);
    created = findOptionGroupInService(getAdminCatalogSnapshot().catalog.services.find((s) => s.id === serviceId), id).og;
  });
  audit('admin.catalog.og.create', { serviceId, itemId, id, name });
  sendJson(res, 201, { ok: true, optionGroup: created, ...getAdminCatalogSnapshot(), prices: getPriceSnapshot() });
}

async function handleAdminPatchOptionGroup(req, res, serviceId, groupId) {
  requireAdmin(req);
  const body = await readJsonBody(req);
  let updated = null;
  tx(() => {
    const draft = JH_V2.deepClone(activeCatalog);
    const { svc } = requireServiceInDraft(draft, serviceId);
    const found = findOptionGroupInService(svc, groupId);
    if (!found) throw new HttpError(404, 'OPTION_GROUP_NOT_FOUND', `选项组「${groupId}」不存在`);
    const { og } = found;

    if (body.name !== undefined) {
      const n = cleanStr(body.name, 40);
      if (!n) throw new HttpError(400, 'INVALID_CATALOG', '选项组名称不能为空');
      og.name = n;
    }
    if (body.mutexGroup !== undefined) {
      const nextMg = parseMutexGroup(body.mutexGroup, { fallback: og.mutexGroup || 1, label: og.name });
      og.mutexGroup = nextMg;
      if (!Array.isArray(body.options)) {
        (og.options || []).forEach((o) => { o.mutexGroup = nextMg; });
      }
    }
    if (body.enabled !== undefined) og.enabled = Boolean(body.enabled);
    if (body.mode !== undefined) {
      if (body.mode !== 'single' && body.mode !== 'multi') {
        throw new HttpError(400, 'INVALID_CATALOG', '选项组模式仅支持 single 或 multi');
      }
      og.mode = body.mode;
    }
    if (body.required !== undefined) og.required = Boolean(body.required);
    if (body.defaultOption !== undefined) og.defaultOption = cleanStr(body.defaultOption, 40);
    if (body.defaultPrice !== undefined && og.priceKey) {
      og.defaultPrice = parsePriceInt(body.defaultPrice, { min: 0, max: 9999, label: og.name, field: og.priceKey });
    }
    if (Array.isArray(body.options)) {
      const baseMg = og.mutexGroup || 1;
      og.options = body.options.map((o) => (typeof o === 'string'
        ? { id: JH_V2.genId('opt'), label: o, mutexGroup: baseMg, enabled: true }
        : { ...o, mutexGroup: o && o.mutexGroup !== undefined ? o.mutexGroup : baseMg }));
    }

    commitCatalogUpdate(draft);
    updated = findOptionGroupInService(getAdminCatalogSnapshot().catalog.services.find((s) => s.id === serviceId), groupId).og;
  });
  audit('admin.catalog.og.patch', { serviceId, groupId });
  sendJson(res, 200, { ok: true, optionGroup: updated, ...getAdminCatalogSnapshot(), prices: getPriceSnapshot() });
}

// ============================================================================
// 业务处理器 —— 模块 E：订单、动态价格与库存管理
// ============================================================================
function handleOrdersStamp(req, res) {
  requireAdmin(req);
  sendJson(res, 200, { ok: true, stamp: `${BOOT_ID}-${ordersRev}` });
}

function handleListOrders(req, res, url) {
  requireAdmin(req);
  const q = cleanStr(url.searchParams.get('q') || '', 60).toLowerCase();
  const status = url.searchParams.get('status') || '';
  const serviceType = cleanStr(url.searchParams.get('serviceType') || '', 64);
  if (status && !ORDER_STATUSES.includes(status)) {
    throw new HttpError(400, 'INVALID_STATUS', `订单状态非法，仅支持：${ORDER_STATUSES.join(' / ')}`);
  }
  const where = [];
  const args = [];
  if (q) {
    const like = `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    where.push("(LOWER(code) LIKE ? ESCAPE '\\' OR LOWER(customer_name) LIKE ? ESCAPE '\\' OR LOWER(contact) LIKE ? ESCAPE '\\')");
    args.push(like, like, like);
  }
  if (status) {
    where.push('status = ?');
    args.push(status);
  }
  if (serviceType) {
    where.push('service_type = ?');
    args.push(serviceType);
  }
  const sql = `SELECT * FROM orders ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY customer_modified DESC, created_at DESC, code DESC LIMIT 2000`;
  const orders = db.prepare(sql).all(...args).map((r) => toAdminOrder(rowToOrder(r)));
  sendJson(res, 200, { ok: true, orders });
}

async function handlePatchOrder(req, res, id) {
  requireAdmin(req);
  const body = await readJsonBody(req);
  const order = tx(() => {
    const cur = loadOrderOr404(id);
    const next = applyOrderPatch(cur, body);
    persistAdminOrder(next);
    return toAdminOrder(rowToOrder(stmt.orderById.get(id)));
  });
  bumpOrders();
  if (body.status !== undefined) audit('admin.status', { code: order.code, status: order.status });
  sendJson(res, 200, { ok: true, order });
}

async function handleToggleStock(req, res, id) {
  requireAdmin(req);
  const body = await readJsonBody(req);
  const result = tx(() => {
    const cur = loadOrderOr404(id);
    if (typeof body.expectDeducted === 'boolean' && body.expectDeducted !== cur.stockDeducted) {
      throw new HttpError(409, 'STALE_STATE', cur.stockDeducted
        ? '该订单已在其他窗口锁单扣库存，已为你刷新最新状态'
        : '该订单的库存扣减已在其他窗口撤销，已为你刷新最新状态', { order: toAdminOrder(cur), inventory: listInventory() });
    }
    if (body.expectVersion !== undefined && body.expectVersion !== null && Number(body.expectVersion) !== cur.version) {
      throw new HttpError(409, 'VERSION_CONFLICT', '客户刚刚修改了配置，已为你刷新，请核对新配置后再锁单', {
        order: toAdminOrder(cur),
        inventory: listInventory()
      });
    }
    if (!cur.stockDeducted && cur.status === '已取消') {
      throw new HttpError(409, 'ORDER_CANCELLED', '订单已取消，如需继续请先把状态改回「待确认」', {
        order: toAdminOrder(cur),
        inventory: listInventory()
      });
    }
    const next = applyOrderPatch(cur, body, { allowStatus: false });
    let usedBom;
    if (!cur.stockDeducted) {
      usedBom = applyOrderBomToInventory(cur, -1);
      next.stockDeducted = true;
      if (next.status === '待确认') next.status = '已锁单备料';
      next.customerModified = false;
    } else {
      usedBom = applyOrderBomToInventory(cur, +1);
      next.stockDeducted = false;
      next.status = '待确认';
    }
    persistAdminOrder(next, usedBom);
    return { order: toAdminOrder(rowToOrder(stmt.orderById.get(id))), inventory: listInventory() };
  });
  bumpOrders();
  audit(result.order.stockDeducted ? 'admin.lock' : 'admin.unlock', { code: result.order.code, v: result.order.version });
  sendJson(res, 200, { ok: true, order: result.order, inventory: result.inventory });
}

function handleAckOrder(req, res, id) {
  requireAdmin(req);
  const order = tx(() => {
    loadOrderOr404(id);
    stmt.orderAck.run(id);
    return toAdminOrder(rowToOrder(stmt.orderById.get(id)));
  });
  bumpOrders();
  sendJson(res, 200, { ok: true, order });
}

function handleGetRevisions(req, res, id) {
  requireAdmin(req);
  loadOrderOr404(id);
  const revisions = stmt.revByOrder.all(id).map(rowToRevision);
  sendJson(res, 200, { ok: true, revisions });
}

function handleResetPin(req, res, id) {
  requireAdmin(req);
  const order = tx(() => {
    const cur = loadOrderOr404(id);
    lookupCodeFailMap.delete(cur.code);
    const pin = generatePin();
    stmt.orderSetPin.run(encryptPin(pin), new Date().toISOString(), id);
    return toAdminOrder(rowToOrder(stmt.orderById.get(id)));
  });
  bumpOrders();
  audit('admin.reset_pin', { code: order.code });
  sendJson(res, 200, { ok: true, order });
}

function handleDeleteOrder(req, res, id) {
  requireAdmin(req);
  const result = tx(() => {
    const cur = loadOrderOr404(id);
    // ⚠️ 严守红线：已发货 与 已收货 的订单物料已实际寄出，删除时绝不归还库存！
    const shouldRestore = Boolean(cur.stockDeducted) && cur.status !== '已发货' && cur.status !== '已收货';
    if (shouldRestore) {
      applyOrderBomToInventory(cur, +1);
    }
    stmt.orderDelete.run(id);
    return { restoredStock: shouldRestore, inventory: listInventory(), code: cur.code };
  });
  bumpOrders();
  audit('admin.delete', { code: result.code, restoredStock: result.restoredStock });
  sendJson(res, 200, { ok: true, restoredStock: result.restoredStock, inventory: result.inventory });
}

// ---------- 库存管理（含新增自定义独立物料编码 POST /api/admin/inventory） ----------
function handleGetInventory(req, res) {
  requireAdmin(req);
  sendJson(res, 200, { ok: true, inventory: listInventory() });
}

async function handleCreateInventory(req, res) {
  requireAdmin(req);
  const body = await readJsonBody(req);
  const code = String(body.code || '').trim().toUpperCase();
  if (!isSafeIdentifier(code, SKU_CODE_RE)) {
    throw new HttpError(400, 'INVALID_SKU_CODE', '物料编码需为 2~24 位大写字母、数字或下划线');
  }
  const name = cleanStr(body.name, 40);
  if (!name) {
    throw new HttpError(400, 'INVALID_SKU_NAME', '物料名称长度需为 1~40 个字符');
  }
  const unit = cleanStr(body.unit === undefined ? '套' : body.unit, 8);
  if (!unit) {
    throw new HttpError(400, 'INVALID_SKU_UNIT', '物料单位长度需为 1~8 个字符');
  }
  const stock = parseDecimal(body.stock ?? 0, { integer: true });
  if (!Number.isInteger(stock) || stock < -9999 || stock > 999999) {
    throw new HttpError(400, 'INVALID_STOCK', '库存必须是 -9999 ~ 999999 之间的整数');
  }

  const out = tx(() => {
    if (stmt.invOne.get(code)) {
      throw new HttpError(409, 'DUPLICATE_SKU', `物料编码「${code}」已存在`);
    }
    const nextSort = Number(stmt.invMaxSort.get().m) + 1;
    stmt.invInsertNew.run(code, name, unit, stock, nextSort);
    return { item: { code, name, unit, stock }, inventory: listInventory() };
  });
  audit('admin.inventory.create', { code, name, stock });
  sendJson(res, 201, { ok: true, ...out });
}

async function handlePatchInventory(req, res, code) {
  requireAdmin(req);
  const body = await readJsonBody(req);
  const n = parseDecimal(body.stock, { integer: true });
  if (!Number.isInteger(n) || n < -9999 || n > 999999) {
    throw new HttpError(400, 'INVALID_STOCK', '库存必须是 -9999 ~ 999999 之间的整数');
  }
  const item = tx(() => {
    const cur = stmt.invOne.get(code);
    if (!cur) throw new HttpError(404, 'ITEM_NOT_FOUND', '物料编码不存在');
    stmt.invSetStock.run(n, code);
    const row = stmt.invOne.get(code);
    return { code: row.code, name: row.name, unit: row.unit, stock: Number(row.stock) };
  });
  sendJson(res, 200, { ok: true, item });
}

function collectCatalogReferencedBomCodes(catalog) {
  const codes = new Set(JH_CONFIG.defaultInventory.map((x) => x.code));
  (catalog && catalog.services ? catalog.services : []).forEach((svc) => {
    (svc.sections || []).forEach((sec) => {
      (sec.parts || []).forEach((part) => {
        if (part.standard && part.standard.item && part.standard.item.bomCode) {
          codes.add(part.standard.item.bomCode);
          (part.standard.item.optionGroups || []).forEach((og) => {
            if (og.bomCode) codes.add(og.bomCode);
            (og.options || []).forEach((o) => { if (o.bomCode) codes.add(o.bomCode); });
          });
        }
        (part.addonGroups || []).forEach((grp) => {
          (grp.items || []).forEach((it) => {
            if (it.bomCode) codes.add(it.bomCode);
            (it.optionGroups || []).forEach((og) => {
              if (og.bomCode) codes.add(og.bomCode);
              (og.options || []).forEach((o) => { if (o.bomCode) codes.add(o.bomCode); });
            });
          });
        });
      });
    });
  });
  return codes;
}

function handleResetInventory(req, res) {
  requireAdmin(req);
  const inventory = tx(() => {
    seedInventory({ force: true });
    // 清理未被默认 31 项也未被当前目录树引用的孤立测试物料，保留目录正在引用的自定义 SKU
    const keepCodes = collectCatalogReferencedBomCodes(activeCatalog);
    stmt.invAll.all().forEach((r) => {
      if (!keepCodes.has(r.code)) stmt.invDeleteCode.run(r.code);
    });
    return listInventory();
  });
  sendJson(res, 200, { ok: true, inventory });
}

// ---------- 动态实时价目表管理 ----------
function handleGetPublicPrices(req, res) {
  sendJson(res, 200, { ok: true, ...getPriceSnapshot() });
}

function handleAdminGetPrices(req, res) {
  requireAdmin(req);
  sendJson(res, 200, { ok: true, ...getPriceSnapshot({ includeDefaults: true }) });
}

async function handleAdminUpdatePrices(req, res) {
  requireAdmin(req);
  const body = await readJsonBody(req);
  const raw = body && body.prices;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'INVALID_PRICES', '缺少有效的价目表对象 prices');
  }

  const rules = collectCatalogPriceRules(activeCatalog);
  const nextPrices = { ...activePrices };

  for (const [key, rule] of rules.entries()) {
    if (raw[key] === undefined) continue;
    nextPrices[key] = parsePriceInt(raw[key], { min: rule.min, max: rule.max, label: rule.name, field: key });
  }
  for (const [key, rawVal] of Object.entries(raw)) {
    if (rules.has(key)) continue;
    if (!isSafeIdentifier(key, NODE_ID_RE)) {
      throw new HttpError(400, 'INVALID_PRICE', `非法的价格键名：${String(key).slice(0, 32)}`, { field: key });
    }
    nextPrices[key] = parsePriceInt(rawVal, { min: 0, max: 9999, label: key, field: key });
  }

  const allKeys = [...new Set([...Object.keys(activePrices), ...Object.keys(nextPrices)])];
  const changedKeys = allKeys.filter((k) => nextPrices[k] !== activePrices[k]);

  if (changedKeys.length > 0) {
    const nextRev = makePriceRevision();
    const nextCatRev = makeCatalogRevision();
    const now = new Date().toISOString();
    const nextCat = JH_V2.deepClone(activeCatalog);
    syncPricesIntoCatalogNodes(nextCat, nextPrices);
    nextCat.revision = nextCatRev;
    nextCat.updatedAt = now;

    tx(() => {
      stmt.setSetting.run('active_prices', JSON.stringify({
        revision: nextRev,
        updatedAt: now,
        prices: nextPrices
      }));
      stmt.setSetting.run('catalog_config_v2', JSON.stringify(nextCat));
    });

    activePrices = nextPrices;
    JH_CALC.setActivePrices(nextPrices);
    priceRevision = nextRev;
    priceUpdatedAt = now;
    activeCatalog = nextCat;
    catalogRevision = nextCatRev;
    catalogUpdatedAt = now;
    audit('admin.prices.update', { revision: nextRev, changed: changedKeys });
  }

  sendJson(res, 200, { ok: true, changed: changedKeys.length > 0, changedKeys, catalogRevision, ...getPriceSnapshot({ includeDefaults: true }) });
}

function handleAdminResetPrices(req, res) {
  requireAdmin(req);
  const defaults = buildDefaultPricesMap();
  const allKeys = [...new Set([...Object.keys(defaults), ...Object.keys(activePrices)])];
  const changedKeys = allKeys.filter((k) => defaults[k] !== undefined && defaults[k] !== activePrices[k]);

  if (changedKeys.length > 0) {
    const nextRev = makePriceRevision();
    const nextCatRev = makeCatalogRevision();
    const now = new Date().toISOString();
    const nextCat = JH_V2.deepClone(activeCatalog);
    syncPricesIntoCatalogNodes(nextCat, defaults);
    nextCat.revision = nextCatRev;
    nextCat.updatedAt = now;

    tx(() => {
      stmt.setSetting.run('active_prices', JSON.stringify({
        revision: nextRev,
        updatedAt: now,
        prices: defaults
      }));
      stmt.setSetting.run('catalog_config_v2', JSON.stringify(nextCat));
    });

    activePrices = { ...defaults };
    JH_CALC.setActivePrices(defaults);
    priceRevision = nextRev;
    priceUpdatedAt = now;
    activeCatalog = nextCat;
    catalogRevision = nextCatRev;
    catalogUpdatedAt = now;
    audit('admin.prices.reset', { revision: nextRev, changed: changedKeys });
  }

  sendJson(res, 200, { ok: true, changed: changedKeys.length > 0, changedKeys, catalogRevision, ...getPriceSnapshot({ includeDefaults: true }) });
}

// ============================================================================
// 模块 D：实拍图片与 B 站视频库管理（支持仅图 / 仅视频 / 图文兼有）
// ============================================================================
function formatMediaMetaRow(r) {
  const hasImage = Number(r.has_image) === 1;
  const imageUrl = hasImage ? `./api/media/${encodeURIComponent(r.key)}?v=${encodeURIComponent(r.etag)}` : '';
  const videoUrl = r.video_url || '';
  return {
    key: r.key,
    serviceType: r.service_type || 'ps4_mod',
    title: r.title || r.key,
    caption: r.caption || '',
    mimeType: hasImage ? (r.mime_type || '') : '',
    size: hasImage ? Number(r.size) : 0,
    etag: hasImage ? (r.etag || '') : '',
    hasImage,
    imageUrl,
    url: imageUrl,
    hasVideo: Boolean(videoUrl),
    videoUrl,
    updatedAt: r.updated_at
  };
}

function listMediaMeta(serviceType = '') {
  const rows = serviceType
    ? stmt.mediaMetaByService.all(serviceType)
    : stmt.mediaMetaAll.all();
  return rows.map(formatMediaMetaRow);
}

function detectImageMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return '';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return 'image/png';
  if (buf.subarray(0, 6).toString('ascii') === 'GIF87a' || buf.subarray(0, 6).toString('ascii') === 'GIF89a') return 'image/gif';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return '';
}

function handleListMedia(req, res, url) {
  const serviceType = cleanStr((url && url.searchParams.get('serviceType')) || '', 64);
  sendJson(res, 200, { ok: true, media: listMediaMeta(serviceType) });
}

function handleGetMedia(req, res, key) {
  if (!isSafeIdentifier(key, MEDIA_KEY_RE)) {
    throw new HttpError(404, 'MEDIA_NOT_FOUND', '图片不存在');
  }
  const row = stmt.mediaOne.get(key);
  if (!row || !row.data) throw new HttpError(404, 'MEDIA_NOT_FOUND', '图片不存在');
  const buf = Buffer.isBuffer(row.data) ? row.data : Buffer.from(row.data);
  if (!buf.length) throw new HttpError(404, 'MEDIA_NOT_FOUND', '图片不存在');

  const etag = `"${row.etag}"`;
  const headers = {
    'Content-Type': ALLOWED_MEDIA_MIMES.has(row.mime_type) ? row.mime_type : 'application/octet-stream',
    'Content-Length': buf.length,
    ETag: etag,
    'Cache-Control': 'public, max-age=300',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin'
  };
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers);
    return res.end();
  }
  res.writeHead(200, headers);
  if (req.method === 'HEAD') return res.end();
  res.end(buf);
}

async function handlePutMedia(req, res, key) {
  requireAdmin(req);
  if (!isSafeIdentifier(key, MEDIA_KEY_RE)) {
    throw new HttpError(400, 'INVALID_MEDIA_KEY', '图片标识仅允许 2~64 位小写字母、数字和下划线');
  }
  const body = await readJsonBody(req, MAX_MEDIA_BODY_BYTES);
  const rawB64 = typeof body.dataBase64 === 'string' ? body.dataBase64.trim() : '';
  const stripped = rawB64.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '').replace(/\s+/g, '');
  if (!stripped) throw new HttpError(400, 'INVALID_IMAGE', '请上传有效的图片文件');
  const buf = Buffer.from(stripped, 'base64');
  if (!buf.length || buf.length > MAX_MEDIA_RAW_BYTES) {
    throw new HttpError(413, 'IMAGE_TOO_LARGE', '单张图片大小不能超过 5MB');
  }
  const detectedMime = detectImageMime(buf);
  if (!detectedMime || !ALLOWED_MEDIA_MIMES.has(detectedMime)) {
    throw new HttpError(400, 'UNSUPPORTED_IMAGE', '仅支持 JPG / PNG / WebP / GIF 格式的真实图片');
  }

  const slot = (JH_CONFIG.mediaSlots || []).find((s) => s.key === key);
  const existing = stmt.mediaMetaOne.get(key);
  const serviceType = cleanStr(body.serviceType, 64) || (existing && existing.service_type) || 'ps4_mod';
  const title = cleanStr(body.title, 60) || (existing && existing.title) || (slot && slot.title) || key;
  const caption = cleanStr(body.caption, 160) || (existing && existing.caption) || (slot && slot.caption) || '';
  const etag = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
  const now = new Date().toISOString();

  const item = tx(() => {
    stmt.mediaUpsertImage.run(key, serviceType, title, caption, detectedMime, buf, etag, now);
    return formatMediaMetaRow(stmt.mediaMetaOne.get(key));
  });
  sendJson(res, 200, {
    ok: true,
    item,
    media: listMediaMeta()
  });
}

function handleDeleteMedia(req, res, key) {
  requireAdmin(req);
  if (!isSafeIdentifier(key, MEDIA_KEY_RE)) {
    throw new HttpError(404, 'MEDIA_NOT_FOUND', '图片不存在');
  }
  const existed = tx(() => {
    const row = stmt.mediaMetaOne.get(key);
    if (!row || Number(row.has_image) !== 1) return false;
    if (row.video_url && row.video_url.trim() !== '') {
      stmt.mediaClearImageKeepVideo.run(new Date().toISOString(), key);
    } else {
      stmt.mediaDelete.run(key);
    }
    return true;
  });
  if (!existed) throw new HttpError(404, 'MEDIA_NOT_FOUND', '图片不存在');
  sendJson(res, 200, { ok: true, media: listMediaMeta() });
}

async function handlePutMediaVideo(req, res, key) {
  requireAdmin(req);
  if (!isSafeIdentifier(key, MEDIA_KEY_RE)) {
    throw new HttpError(400, 'INVALID_MEDIA_KEY', '媒体槽位标识仅允许 2~64 位小写字母、数字和下划线');
  }
  const body = await readJsonBody(req);
  if (body.videoUrl !== undefined && body.videoUrl !== null && typeof body.videoUrl !== 'string') {
    throw new HttpError(400, 'INVALID_VIDEO_URL', '视频链接格式非法');
  }
  const rawInput = typeof body.videoUrl === 'string' ? body.videoUrl.trim() : '';
  const now = new Date().toISOString();
  const slot = (JH_CONFIG.mediaSlots || []).find((s) => s.key === key);

  if (!rawInput) {
    const item = tx(() => {
      const existing = stmt.mediaMetaOne.get(key);
      if (existing && Number(existing.has_image) === 1) {
        stmt.mediaClearVideoKeepImage.run(now, key);
        return formatMediaMetaRow(stmt.mediaMetaOne.get(key));
      }
      if (existing) {
        stmt.mediaDelete.run(key);
      }
      return {
        key,
        serviceType: cleanStr(body.serviceType, 64) || (existing && existing.service_type) || 'ps4_mod',
        title: cleanStr(body.title, 60) || (existing && existing.title) || (slot && slot.title) || key,
        hasImage: false,
        imageUrl: '',
        url: '',
        hasVideo: false,
        videoUrl: '',
        updatedAt: now
      };
    });
    audit('admin.media.video_clear', { key });
    sendJson(res, 200, { ok: true, item, media: listMediaMeta() });
    return;
  }

  const cleanUrl = JH_V2.extractVideoUrl(rawInput);
  if (!cleanUrl || cleanUrl.length > 512 || !JH_V2.isValidHttpUrl(cleanUrl)) {
    throw new HttpError(400, 'INVALID_VIDEO_URL', '未识别到合法的 http:// 或 https:// 视频链接（长度不超过 512 字符）');
  }

  const serviceType = cleanStr(body.serviceType, 64) || 'ps4_mod';
  const title = cleanStr(body.title, 60) || (slot && slot.title) || key;

  const item = tx(() => {
    stmt.mediaUpsertVideo.run(key, serviceType, title, cleanUrl, now);
    return formatMediaMetaRow(stmt.mediaMetaOne.get(key));
  });
  audit('admin.media.video_save', { key, serviceType });
  sendJson(res, 200, { ok: true, item, media: listMediaMeta() });
}

// ============================================================================
// API 路由分发
// ============================================================================
async function routeApi(req, res, url, apiPath) {
  const method = req.method;
  const isWrite = method !== 'GET' && method !== 'HEAD';
  if (isWrite && apiPath.startsWith('/admin/')) assertSameOrigin(req);

  // 模块 A：公共接口
  if (apiPath === '/health' && (method === 'GET' || method === 'HEAD')) {
    let dbOk = false;
    try { dbOk = Number(db.prepare('SELECT 1 AS ok').get().ok) === 1; } catch { dbOk = false; }
    return sendJson(res, dbOk ? 200 : 503, {
      ok: dbOk,
      service: SERVICE_NAME,
      version: APP_VERSION,
      schema: SCHEMA_VERSION,
      priceVersion: JH_CALC.priceVersion,
      priceRevision,
      catalogRevision,
      uptimeSec: Math.round((Date.now() - STARTED_AT) / 1000),
      time: new Date().toISOString(),
      ...(dbOk ? {} : { error: '数据库不可用', code: 'DB_UNAVAILABLE' })
    });
  }
  if (apiPath === '/catalog' && (method === 'GET' || method === 'HEAD')) return handleGetPublicCatalog(req, res);
  if (apiPath === '/prices' && (method === 'GET' || method === 'HEAD')) return handleGetPublicPrices(req, res);
  if (apiPath === '/media' && (method === 'GET' || method === 'HEAD')) return handleListMedia(req, res, url);
  let m = apiPath.match(/^\/media\/([^/]+)$/);
  if (m && (method === 'GET' || method === 'HEAD')) return handleGetMedia(req, res, safeDecode(m[1]));

  // C 端订单接口
  if (apiPath === '/orders' && method === 'POST') return handleCreateOrder(req, res);
  if (apiPath === '/orders/mine' && method === 'POST') return handleFetchMyOrders(req, res);
  if (apiPath === '/orders/lookup' && method === 'POST') return handleLookupOrder(req, res);
  m = apiPath.match(/^\/orders\/([^/]+)$/);
  if (m && method === 'PUT') return handleUpdateMyOrder(req, res, safeDecode(m[1]));
  m = apiPath.match(/^\/orders\/([^/]+)\/cancel$/);
  if (m && method === 'POST') return handleCancelMyOrder(req, res, safeDecode(m[1]));

  // 模块 B：管理员鉴权
  if (apiPath === '/admin/login' && method === 'POST') return handleLogin(req, res);
  if (apiPath === '/admin/me' && method === 'GET') return handleMe(req, res);
  if (apiPath === '/admin/logout' && method === 'POST') return handleLogout(req, res);
  if (apiPath === '/admin/password' && method === 'POST') return handleChangePassword(req, res);

  // 模块 C：L1~L4 动态目录管理
  if (apiPath === '/admin/catalog' && method === 'GET') return handleAdminGetCatalog(req, res);
  if (apiPath === '/admin/catalog/services' && method === 'POST') return handleAdminCreateService(req, res);
  m = apiPath.match(/^\/admin\/catalog\/services\/([^/]+)$/);
  if (m && method === 'PATCH') return handleAdminPatchService(req, res, safeDecode(m[1]));

  m = apiPath.match(/^\/admin\/catalog\/([^/]+)$/);
  if (m && method === 'PUT') return handleAdminSaveServiceCatalog(req, res, safeDecode(m[1]));

  m = apiPath.match(/^\/admin\/catalog\/([^/]+)\/sections$/);
  if (m && method === 'POST') return handleAdminCreateSection(req, res, safeDecode(m[1]));
  m = apiPath.match(/^\/admin\/catalog\/([^/]+)\/sections\/([^/]+)$/);
  if (m && method === 'PATCH') return handleAdminPatchSection(req, res, safeDecode(m[1]), safeDecode(m[2]));

  m = apiPath.match(/^\/admin\/catalog\/([^/]+)\/sections\/([^/]+)\/parts$/);
  if (m && method === 'POST') return handleAdminCreatePart(req, res, safeDecode(m[1]), safeDecode(m[2]));
  m = apiPath.match(/^\/admin\/catalog\/([^/]+)\/parts\/([^/]+)$/);
  if (m && method === 'PATCH') return handleAdminPatchPart(req, res, safeDecode(m[1]), safeDecode(m[2]));

  m = apiPath.match(/^\/admin\/catalog\/([^/]+)\/parts\/([^/]+)\/items$/);
  if (m && method === 'POST') return handleAdminCreateItem(req, res, safeDecode(m[1]), safeDecode(m[2]));
  m = apiPath.match(/^\/admin\/catalog\/([^/]+)\/items\/([^/]+)$/);
  if (m && method === 'PATCH') return handleAdminPatchItem(req, res, safeDecode(m[1]), safeDecode(m[2]));

  m = apiPath.match(/^\/admin\/catalog\/([^/]+)\/items\/([^/]+)\/option-groups$/);
  if (m && method === 'POST') return handleAdminCreateOptionGroup(req, res, safeDecode(m[1]), safeDecode(m[2]));
  m = apiPath.match(/^\/admin\/catalog\/([^/]+)\/option-groups\/([^/]+)$/);
  if (m && method === 'PATCH') return handleAdminPatchOptionGroup(req, res, safeDecode(m[1]), safeDecode(m[2]));

  // 模块 E：订单、价格与库存管理
  if (apiPath === '/admin/orders' && method === 'GET') return handleListOrders(req, res, url);
  if (apiPath === '/admin/orders/stamp' && method === 'GET') return handleOrdersStamp(req, res);
  m = apiPath.match(/^\/admin\/orders\/([^/]+)$/);
  if (m) {
    const id = safeDecode(m[1]);
    if (method === 'PATCH') return handlePatchOrder(req, res, id);
    if (method === 'DELETE') return handleDeleteOrder(req, res, id);
  }
  m = apiPath.match(/^\/admin\/orders\/([^/]+)\/toggle-stock$/);
  if (m && method === 'POST') return handleToggleStock(req, res, safeDecode(m[1]));
  m = apiPath.match(/^\/admin\/orders\/([^/]+)\/ack$/);
  if (m && method === 'POST') return handleAckOrder(req, res, safeDecode(m[1]));
  m = apiPath.match(/^\/admin\/orders\/([^/]+)\/revisions$/);
  if (m && method === 'GET') return handleGetRevisions(req, res, safeDecode(m[1]));
  m = apiPath.match(/^\/admin\/orders\/([^/]+)\/reset-pin$/);
  if (m && method === 'POST') return handleResetPin(req, res, safeDecode(m[1]));

  if (apiPath === '/admin/prices' && method === 'GET') return handleAdminGetPrices(req, res);
  if (apiPath === '/admin/prices' && method === 'PUT') return handleAdminUpdatePrices(req, res);
  if (apiPath === '/admin/prices/reset' && method === 'POST') return handleAdminResetPrices(req, res);

  if (apiPath === '/admin/inventory' && method === 'GET') return handleGetInventory(req, res);
  if (apiPath === '/admin/inventory' && method === 'POST') return handleCreateInventory(req, res);
  if (apiPath === '/admin/inventory/reset' && method === 'POST') return handleResetInventory(req, res);
  m = apiPath.match(/^\/admin\/inventory\/([^/]+)$/);
  if (m && method === 'PATCH') return handlePatchInventory(req, res, safeDecode(m[1]));

  // 模块 D：实拍图片与 B 站视频库管理
  m = apiPath.match(/^\/admin\/media\/([^/]+)\/video$/);
  if (m && method === 'PUT') return handlePutMediaVideo(req, res, safeDecode(m[1]));
  m = apiPath.match(/^\/admin\/media\/([^/]+)$/);
  if (m) {
    const key = safeDecode(m[1]);
    if (method === 'PUT') return handlePutMedia(req, res, key);
    if (method === 'DELETE') return handleDeleteMedia(req, res, key);
  }

  throw new HttpError(404, 'NOT_FOUND', '接口不存在');
}

function safeDecode(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

// ============================================================================
// 静态资源（白名单托管 + index.html 首屏 SSR 注入公共脱敏目录与实时价目表）
// ============================================================================
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8'
};
const STATIC_FILES = new Set(['/index.html', '/admin.html']);
const STATIC_DIRS = ['/css/', '/js/', '/assets/'];

function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendJson(res, 405, { ok: false, error: '不支持的请求方法', code: 'METHOD_NOT_ALLOWED' }, { Allow: 'GET, HEAD' });
  }
  let p = safeDecode(pathname);
  if (p === '/' || p === '') p = '/index.html';
  const normalized = path.posix.normalize(p);
  const allowed = STATIC_FILES.has(normalized) || (STATIC_DIRS.some((d) => normalized.startsWith(d)) && !normalized.startsWith('/assets/seed-media/'));
  if (!allowed || normalized.includes('\0') || normalized.split('/').some((seg) => seg.startsWith('.'))) {
    return notFoundPage(res);
  }
  const filePath = path.join(ROOT_DIR, normalized);
  if (!filePath.startsWith(ROOT_DIR + path.sep)) return notFoundPage(res);

  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) return notFoundPage(res);
    const ext = path.extname(filePath).toLowerCase();
    const lastModified = st.mtime.toUTCString();
    const injectSsr = normalized === '/index.html';
    const etag = injectSsr
      ? `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}-${catalogRevision}-${priceRevision}"`
      : `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Last-Modified': lastModified,
      ETag: etag,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin'
    };
    if (ext === '.html') headers['X-Frame-Options'] = 'SAMEORIGIN';
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers);
      return res.end();
    }
    if (injectSsr) {
      fs.readFile(filePath, 'utf8', (readErr, html) => {
        if (readErr) return notFoundPage(res);
        const pubCatJson = JSON.stringify(getPublicCatalogSnapshot().catalog).replace(/</g, '\\u003c');
        const priceJson = JSON.stringify(getPriceSnapshot()).replace(/</g, '\\u003c');
        const snippet = `<script>window.__JH_CATALOG__=${pubCatJson};window.__JH_PRICES__=${priceJson};</script>\n</head>`;
        const out = html.includes('</head>') ? html.replace('</head>', snippet) : html;
        const buf = Buffer.from(out, 'utf8');
        headers['Content-Length'] = buf.length;
        res.writeHead(200, headers);
        if (req.method === 'HEAD') return res.end();
        res.end(buf);
      });
      return;
    }
    headers['Content-Length'] = st.size;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(filePath).on('error', () => res.destroy()).pipe(res);
  });
}

function notFoundPage(res) {
  const body = '404 Not Found';
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

// ============================================================================
// HTTP 服务
// ============================================================================
const server = http.createServer(async (req, res) => {
  let url;
  try {
    const rawUrl = String(req.url || '/');
    if (!rawUrl.startsWith('/')) throw new Error('bad url');
    url = new URL(`http://localhost${rawUrl.replace(/^\/{2,}/, '/')}`);
  } catch {
    return sendJson(res, 400, { ok: false, error: '非法请求路径', code: 'BAD_REQUEST' });
  }
  let pathname = url.pathname;
  const prefix = publicPrefix(req) || '/order';
  if (pathname === prefix) pathname = '/';
  else if (pathname.startsWith(`${prefix}/`)) pathname = pathname.slice(prefix.length);

  if (pathname === '/api' || pathname.startsWith('/api/')) {
    try {
      await routeApi(req, res, url, pathname.slice(4) || '/');
    } catch (err) {
      if (!res.headersSent) sendError(res, err);
      else res.destroy();
    }
    return;
  }
  serveStatic(req, res, pathname);
});

server.headersTimeout = 15000;
server.requestTimeout = 30000;
server.keepAliveTimeout = 5000;

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`[${SERVICE_NAME}] v${APP_VERSION} schema=${SCHEMA_VERSION} prices=${JH_CALC.priceVersion} catalog=${catalogRevision} listening on http://${HOST}:${PORT}  db=${DB_PATH}`);
  });
}

function shutdown(signal) {
  console.log(`[${SERVICE_NAME}] ${signal} received, shutting down...`);
  server.close(() => {
    try { db.exec('PRAGMA optimize;'); } catch { /* ignore */ }
    try { db.close(); } catch { /* ignore */ }
    process.exit(0);
  });
  if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('unhandledRejection', (err) => {
  console.error('[WARN] unhandledRejection', err);
});
process.on('uncaughtException', (err) => {
  console.error('[FATAL] uncaughtException', err);
  try { db.close(); } catch { /* ignore */ }
  process.exit(1);
});
server.on('clientError', (err, socket) => {
  if (socket.writable) {
    const code = err && err.code === 'HPE_HEADER_OVERFLOW' ? '431 Request Header Fields Too Large' : '400 Bad Request';
    socket.end(`HTTP/1.1 ${code}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } else {
    socket.destroy();
  }
});

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

module.exports = { server, db };
