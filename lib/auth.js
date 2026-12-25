'use strict';
// 会话与口令：异步 scrypt 哈希 + 持久化会话（节流写穿 + 定期校核）+ 滑动窗口登录锁定
const crypto = require('node:crypto');
const { promisify } = require('node:util');

const scryptAsync = promisify(crypto.scrypt);
const SCRYPT_OPTS = { N: 16384, r: 8, p: 1 };
const MAX_SCRYPT_CONC = 4;
const MAX_SCRYPT_QUEUE = 64;
let scryptActive = 0;
const scryptWaiters = [];

function runScryptBounded(pw, salt, keylen) {
  return new Promise((resolve, reject) => {
    const exec = () => {
      scryptActive += 1;
      scryptAsync(pw, salt, keylen, SCRYPT_OPTS)
        .then(resolve, reject)
        .finally(() => {
          scryptActive -= 1;
          const next = scryptWaiters.shift();
          if (next) next();
        });
    };
    if (scryptActive < MAX_SCRYPT_CONC) {
      exec();
    } else if (scryptWaiters.length < MAX_SCRYPT_QUEUE) {
      scryptWaiters.push(exec);
    } else {
      const err = new Error('密码校验繁忙，请稍后再试');
      err.code = 'SCRYPT_BUSY';
      reject(err);
    }
  });
}

const sessions = new Map(); // sid -> { uid, exp, createdAt, savedAt, checkedAt }
const failCnt = new Map();  // user|ip -> { n, until, windowUntil }
const ipFailCnt = new Map(); // ip -> { n, until, windowUntil }
const userFailCnt = new Map(); // user -> { n, until, windowUntil }

const SESSION_MS = 12 * 3600 * 1000;
const MAX_SESSION_MS = 7 * 24 * 3600 * 1000; // 绝对最长会话生存期 7 天
const WRITE_THROTTLE_MS = 5 * 60 * 1000;
const RECHECK_MS = 5 * 1000; // 5 秒内复核 SQLite，确保 reset-admin 等外部工具撤销及时生效
const MAX_FAIL = 5;
const MAX_IP_FAIL = 40;
const MAX_USER_FAIL = 20; // 全局单账号防分布式爆破（短退避，避免恶意长期锁死校长）
const USER_LOCK_MS = 60 * 1000;
const LOCK_MS = 10 * 60 * 1000;
const MAX_PW_LEN = 128;
const MAX_MAP_SIZE = 5000;

let store = null; // { get, put, del, delByUser, clean }
let onSessionDrop = null; // { sid(sid), user(uid, exceptSid) }
function attachSessionStore(s) { store = s; }
function setSessionDropHook(h) { onSessionDrop = h || null; }

function pruneMap(map, t) {
  for (const [k, v] of map) {
    if (v.until <= t && (!v.windowUntil || v.windowUntil <= t)) map.delete(k);
  }
  while (map.size > MAX_MAP_SIZE) map.delete(map.keys().next().value);
}

function cleanExpired() {
  const t = Date.now();
  for (const [sid, s] of sessions) {
    if (s.exp < t || (s.createdAt && t - s.createdAt > MAX_SESSION_MS)) sessions.delete(sid);
  }
  pruneMap(failCnt, t);
  pruneMap(ipFailCnt, t);
  pruneMap(userFailCnt, t);
  if (store) {
    try { store.clean(); } catch {}
  }
}

/* 强随机临时密码（Ln + 12 位 base64url + !） */
function strongPassword() {
  return 'Ln' + crypto.randomBytes(9).toString('base64url') + '!';
}

function hashPasswordSync(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const h = crypto.scryptSync(String(pw), salt, 32, SCRYPT_OPTS).toString('hex');
  return 's1$' + salt + '$' + h;
}

async function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const h = (await runScryptBounded(String(pw), salt, 32)).toString('hex');
  return 's1$' + salt + '$' + h;
}

async function equalizeTiming() {
  try { await runScryptBounded('lenen-equalize', 'lenen-static-salt', 32); } catch {}
}

async function verifyPassword(pw, stored) {
  const raw = String(pw ?? '');
  if (raw.length === 0 || raw.length > MAX_PW_LEN) return false;
  const parts = String(stored || '').split('$');
  if (parts.length !== 3 || parts[0] !== 's1' || !parts[1] || !parts[2]) return false;
  try {
    const got = (await runScryptBounded(raw, parts[1], 32)).toString('hex');
    const a = Buffer.from(got, 'utf8');
    const b = Buffer.from(parts[2], 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch (e) {
    if (e && e.code === 'SCRYPT_BUSY') throw e;
    return false;
  }
}

function normUser(u) {
  return String(u || '').toLowerCase().trim().slice(0, 64);
}

function loginKey(u, ip) {
  return normUser(u) + '|' + String(ip || '');
}

function loginBlocked(u, ip) {
  const t = Date.now();
  const f = failCnt.get(loginKey(u, ip));
  const fi = ipFailCnt.get(String(ip || ''));
  const fu = userFailCnt.get(normUser(u));
  const until = Math.max(
    f && f.until > t ? f.until : 0,
    fi && fi.until > t ? fi.until : 0,
    fu && fu.until > t ? fu.until : 0
  );
  return until ? Math.ceil((until - t) / 1000) : 0;
}

function bumpFail(map, k, limit, t, lockDur = LOCK_MS) {
  let f = map.get(k);
  if (!f || (f.until <= t && f.windowUntil <= t)) {
    f = { n: 0, until: 0, windowUntil: t + LOCK_MS };
  }
  f.n += 1;
  f.windowUntil = t + LOCK_MS;
  if (f.n >= limit) {
    f.until = t + lockDur;
    f.n = 0;
  }
  map.set(k, f);
  if (map.size > MAX_MAP_SIZE) pruneMap(map, t);
}

function loginFail(u, ip) {
  const t = Date.now();
  bumpFail(failCnt, loginKey(u, ip), MAX_FAIL, t, LOCK_MS);
  bumpFail(ipFailCnt, String(ip || ''), MAX_IP_FAIL, t, LOCK_MS);
  bumpFail(userFailCnt, normUser(u), MAX_USER_FAIL, t, USER_LOCK_MS);
}

function loginOk(u, ip) {
  failCnt.delete(loginKey(u, ip));
}

function createSession(uid) {
  const sid = crypto.randomBytes(24).toString('base64url');
  const t = Date.now();
  const exp = t + SESSION_MS;
  sessions.set(sid, { uid, exp, createdAt: t, savedAt: t, checkedAt: t });
  if (store) {
    try { store.put(sid, uid, exp, t); } catch {}
  }
  return sid;
}

function getSession(sid) {
  if (!sid || typeof sid !== 'string' || sid.length > 128) return null;
  const t = Date.now();
  let s = sessions.get(sid);
  if (store && (!s || t - s.checkedAt >= RECHECK_MS)) {
    try {
      const row = store.get(sid);
      if (!row) {
        sessions.delete(sid);
        return null;
      }
      const createdAt = Number(row.created_at) || (s && s.createdAt) || t;
      s = { uid: row.uid, exp: Math.max(row.exp, s ? s.exp : 0), createdAt, savedAt: s ? s.savedAt : t, checkedAt: t };
      sessions.set(sid, s);
    } catch {
      // 存储不可用时 fail-closed，避免继续信任可能已被撤销的内存旧会话
      sessions.delete(sid);
      return null;
    }
  }
  if (!s) return null;
  if (s.exp < t || (s.createdAt && t - s.createdAt > MAX_SESSION_MS)) {
    dropSession(sid);
    return null;
  }
  const absExp = (s.createdAt || t) + MAX_SESSION_MS;
  s.exp = Math.min(t + SESSION_MS, absExp);
  if (store && t - s.savedAt >= WRITE_THROTTLE_MS) {
    s.savedAt = t;
    try { store.put(sid, s.uid, s.exp, s.createdAt || t); } catch {}
  }
  return s;
}

function dropSession(sid) {
  if (!sid) return;
  sessions.delete(sid);
  if (store) {
    try { store.del(sid); } catch {}
  }
  if (onSessionDrop && onSessionDrop.sid) {
    try { onSessionDrop.sid(sid); } catch {}
  }
}

function dropUserSessions(uid, exceptSid = '') {
  for (const [sid, s] of sessions) {
    if (s.uid === uid && sid !== exceptSid) sessions.delete(sid);
  }
  if (store && store.delByUser) {
    try { store.delByUser(uid, exceptSid || ''); } catch {}
  }
  if (onSessionDrop && onSessionDrop.user) {
    try { onSessionDrop.user(uid, exceptSid || ''); } catch {}
  }
}

function parseCookies(req) {
  const out = Object.create(null);
  const h = req.headers.cookie || '';
  for (const part of h.split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const k = part.slice(0, i).trim();
    const raw = part.slice(i + 1).trim();
    if (!k || Object.prototype.hasOwnProperty.call(out, k)) continue;
    try { out[k] = decodeURIComponent(raw); } catch { out[k] = raw; }
  }
  return out;
}

module.exports = {
  hashPassword,
  hashPasswordSync,
  verifyPassword,
  strongPassword,
  equalizeTiming,
  loginBlocked,
  loginFail,
  loginOk,
  createSession,
  getSession,
  dropSession,
  dropUserSessions,
  parseCookies,
  SESSION_MS,
  MAX_SESSION_MS,
  MAX_PW_LEN,
  attachSessionStore,
  setSessionDropHook,
  cleanExpired,
};
