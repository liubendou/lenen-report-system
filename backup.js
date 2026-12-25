'use strict';
// 手动/定时备份：VACUUM INTO 到 data/backups/（上海时区戳），保留最近 30 份。用法：node backup.js
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { shStamp } = require('./lib/util');

const DATA_DIR = process.env.LENEN_DATA || path.join(__dirname, 'data');
const dbFile = path.join(DATA_DIR, 'lenen.db');
if (!fs.existsSync(dbFile)) {
  console.error('backup failed: 找不到数据库文件', dbFile);
  process.exit(1);
}

const bakDir = path.join(DATA_DIR, 'backups');
fs.mkdirSync(bakDir, { recursive: true, mode: 0o700 });
const db = new DatabaseSync(dbFile, { readOnly: false });
try {
  db.exec('PRAGMA busy_timeout=5000');
  let keep = 30;
  try {
    const r = db.prepare("SELECT value FROM settings WHERE key='backup_keep'").get();
    const n = r ? Math.trunc(Number(r.value)) : 30;
    if (Number.isInteger(n) && n >= 5 && n <= 90) keep = n;
  } catch {}
  const target = path.join(bakDir, `lenen-${shStamp()}.db`);
  db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
  try { fs.chmodSync(target, 0o600); } catch {}
  const files = fs.readdirSync(bakDir).filter(f => /^lenen-[\d-]+\.db$/.test(f)).sort();
  while (files.length > keep) fs.unlinkSync(path.join(bakDir, files.shift()));
  console.log('backup ->', target, `(${files.length}/${keep} kept)`);
} finally {
  db.close();
}
