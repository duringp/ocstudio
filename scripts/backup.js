#!/usr/bin/env node
/**
 * 鲸海工作室 · SQLite 在线热备份（不停服，WAL 模式下安全）
 *
 * 用法：
 *   DB_PATH=/var/lib/jinghai-studio/studio.db BACKUP_DIR=/var/backups/jinghai-studio KEEP=30 node scripts/backup.js
 *
 * 建议 crontab（每天北京时间 03:30 备份，保留最近 30 份）：
 *   30 3 * * * cd /opt/jinghai-studio && DB_PATH=/var/lib/jinghai-studio/studio.db BACKUP_DIR=/var/backups/jinghai-studio KEEP=30 /usr/local/bin/node scripts/backup.js >> /var/log/jinghai-backup.log 2>&1
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const DB_PATH = path.resolve(process.env.DB_PATH || path.join(ROOT, 'data', 'studio.db'));
const BACKUP_DIR = path.resolve(process.env.BACKUP_DIR || path.join(ROOT, 'data', 'backups'));
const KEEP = Math.max(1, Number(process.env.KEEP) || 30);

function openDb(file) {
  try {
    const { DatabaseSync } = require('node:sqlite');
    return new DatabaseSync(file);
  } catch {
    const BetterSqlite = require('better-sqlite3');
    return new BetterSqlite(file);
  }
}

function stamp() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
  }).formatToParts(new Date());
  const get = (t) => parts.find((p) => p.type === t).value;
  return `${get('year')}${get('month')}${get('day')}-${get('hour')}${get('minute')}${get('second')}`;
}

if (!fs.existsSync(DB_PATH)) {
  console.error(`[backup] 数据库不存在：${DB_PATH}`);
  process.exit(1);
}
fs.mkdirSync(BACKUP_DIR, { recursive: true });

const target = path.join(BACKUP_DIR, `studio-${stamp()}.db`);
const db = openDb(DB_PATH);
try {
  db.exec('PRAGMA busy_timeout = 10000;');
  // VACUUM INTO 生成一份一致、紧凑的独立快照文件
  db.prepare('VACUUM INTO ?').run(target);
} finally {
  db.close();
}

// 校验备份可读
const check = openDb(target);
const orders = check.prepare('SELECT COUNT(*) AS n FROM orders').get().n;
const items = check.prepare('SELECT COUNT(*) AS n FROM inventory').get().n;
check.close();

// 轮转：仅保留最近 KEEP 份
const files = fs.readdirSync(BACKUP_DIR)
  .filter((f) => /^studio-\d{8}-\d{6}\.db$/.test(f))
  .sort()
  .reverse();
files.slice(KEEP).forEach((f) => fs.unlinkSync(path.join(BACKUP_DIR, f)));

console.log(`[backup] ${new Date().toISOString()} OK → ${target}（订单 ${orders} 条，物料 ${items} 项，保留 ${Math.min(files.length, KEEP)} 份）`);
