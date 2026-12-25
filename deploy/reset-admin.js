'use strict';
/* 管理员密码重置工具（在服务器本机运行）：
   node deploy/reset-admin.js                      → 重置为初始密码 change-me-on-first-login（首登强制改密）
   LENEN_ADMIN_PW='你的新密码' node deploy/reset-admin.js → 通过环境变量设置（推荐，不留命令行历史）
   node deploy/reset-admin.js 新密码               → 命令行设置（会提示历史记录风险） */
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { hashPasswordSync, MAX_PW_LEN } = require('../lib/auth');

const DATA_DIR = process.env.LENEN_DATA || path.join(__dirname, '..', 'data');
const dbFile = path.join(DATA_DIR, 'lenen.db');
if (!fs.existsSync(dbFile)) {
  console.error('找不到数据库文件:', dbFile);
  process.exit(1);
}

if (process.argv[2]) {
  console.warn('提示：命令行传入密码可能留在终端历史中，建议改用 LENEN_ADMIN_PW 环境变量。');
}
const custom = process.env.LENEN_ADMIN_PW || process.argv[2] || '';
const newPw = custom || 'change-me-on-first-login';
if (newPw.length < 8 || newPw.length > MAX_PW_LEN) {
  console.error(`密码长度需为 8-${MAX_PW_LEN} 位`);
  process.exit(1);
}
if (custom && custom.toLowerCase() === 'change-me-on-first-login') {
  console.error('禁止将自定义密码设置为默认弱口令 change-me-on-first-login');
  process.exit(1);
}

const db = new DatabaseSync(dbFile);
try {
  db.exec('PRAGMA busy_timeout=5000');
  const u = db.prepare('SELECT id FROM users WHERE username=?').get('admin');
  if (!u) { console.error('找不到 admin 账号'); process.exit(1); }
  const pos = db.prepare('SELECT id FROM positions WHERE system=1').get();
  db.prepare('UPDATE users SET pass=?, must_change=?, status=?, position_id=COALESCE(?, position_id) WHERE id=?')
    .run(hashPasswordSync(newPw), custom ? 0 : 1, 'active', pos ? pos.id : null, u.id);
  db.prepare('DELETE FROM sessions WHERE uid=?').run(u.id);
  try {
    db.prepare('INSERT INTO audit(at,user,action,target,detail) VALUES(?,?,?,?,?)')
      .run(new Date().toISOString(), 'cli:reset-admin', 'reset-admin', 'admin', custom ? '自定义新密码（已清空会话）' : '重置为初始密码待首登修改（已清空会话）');
  } catch {}
  console.log('OK：admin 密码已重置为', custom ? '你指定的新密码' : 'change-me-on-first-login（首次登录需修改）');
  console.log('已清空旧会话（运行中的服务将在 5 秒内同步失效，建议必要时重启服务）。');
} finally {
  db.close();
}
