'use strict';
// 乐恩办公系统 v5.5.1 · 纯 Node 零依赖（http + node:sqlite，需 Node >= 22.13）
const http = require('node:http');
const zlib = require('node:zlib');
const { promisify } = require('node:util');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');

const gzipAsync = promisify(zlib.gzip);
const VERSION = '5.5.1';
const ASSET_VER = '54';
const ASSET_CACHE = new Map(); // path -> { mtimeMs, size, raw, gz, etag }
const GZ_TYPES = new Set([
  'text/css',
  'text/javascript',
  'text/html',
  'application/json',
  'image/svg+xml',
  'text/csv',
]);
const gzable = (t) => GZ_TYPES.has(String(t).split(';')[0].trim());

const PORT = Number(process.env.LENEN_PORT) || 8800;
const DATA_DIR = process.env.LENEN_DATA || path.join(__dirname, 'data');
const TRUST_PROXY = process.env.LENEN_TRUST_PROXY === '1';
const TRUST_PROXY_HOPS = Math.max(1, Math.min(10, Math.trunc(Number(process.env.LENEN_TRUST_PROXY_HOPS) || 1)));
const FORCE_HTTPS = process.env.LENEN_HTTPS === '1';
const ALLOW_FRAME = process.env.LENEN_ALLOW_FRAME === '1';
const LOG_DIR = path.join(DATA_DIR, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'error.log');
const MAX_LOG_BYTES = 5 * 1024 * 1024;
fs.mkdirSync(LOG_DIR, { recursive: true, mode: 0o700 });

function errLog(...a) {
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size >= MAX_LOG_BYTES) {
      fs.renameSync(LOG_FILE, LOG_FILE + '.1');
    }
    const line = new Date().toISOString() + ' ' + a.map(x => (x && x.stack) || String(x)).join(' | ') + '\n';
    fs.appendFileSync(LOG_FILE, line);
  } catch {}
}

const PUBLIC_DIR = path.resolve(__dirname, 'public');
const INDEX_FILE = path.join(PUBLIC_DIR, 'index.html');

const dbm = require('./lib/db');
const A = require('./lib/auth');
const events = require('./lib/events');
const { PERMS, PERM_KEYS, GROUPS, maskIdcard } = require('./lib/perm');
const { ApiError, isPlainObject } = require('./lib/util');
const { parseSpreadsheet, toCsv, makeXlsx } = require('./lib/xlsxmini');

dbm.init(DATA_DIR);
const { q, audit } = dbm;

const D = {
  q,
  audit,
  ping: dbm.ping,
  backupTo: dbm.backupTo,
  getBackupKeep: dbm.getBackupKeep,
  dataDir: DATA_DIR,
  auth: A,
  tx: dbm.tx,
  events,
  emit: events.emit,
  allPerms: PERM_KEYS,
  permList: PERMS,
  groups: GROUPS,
  parseSpreadsheet,
  sendTable: (c, rows, baseName, sheetName = '数据', needPerm = 'report.export') => {
    const fmt = String((c.query && c.query.format) || '').toLowerCase();
    if (fmt !== 'csv' && fmt !== 'xlsx') return null;
    if (needPerm && (!c.user || !c.user.perms.includes(needPerm))) {
      throw new ApiError(403, `导出需要「${needPerm}」权限`);
    }
    if (fmt === 'xlsx') {
      c.rawOut(200, makeXlsx(rows, sheetName), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', `${baseName}.xlsx`);
    } else {
      c.rawOut(200, toCsv(rows), 'text/csv; charset=utf-8', `${baseName}.csv`);
    }
    return { __done: true };
  },
  version: VERSION,
  assetVer: ASSET_VER,
};

const ROUTES = new Map();
for (const mod of ['./lib/routes_core', './lib/routes_ops', './lib/routes_classrooms', './lib/routes_inventory', './lib/routes_postops', './lib/routes_admin', './lib/routes_settings']) {
  for (const r of require(mod)(D)) {
    const key = r.m + ' ' + r.p;
    if (ROUTES.has(key)) throw new Error('路由重复: ' + key);
    ROUTES.set(key, r);
  }
}

A.attachSessionStore({
  get: (sid) => q.one('SELECT uid, exp, created_at FROM sessions WHERE sid=?', sid),
  put: (sid, uid, exp, createdAt) => q.run(
    `INSERT INTO sessions(sid,uid,exp,created_at) VALUES(?,?,?,?)
     ON CONFLICT(sid) DO UPDATE SET uid=excluded.uid, exp=excluded.exp, created_at=COALESCE(NULLIF(sessions.created_at,0), excluded.created_at)`,
    sid, uid, exp, createdAt || Date.now()
  ),
  del: (sid) => q.run('DELETE FROM sessions WHERE sid=?', sid),
  delByUser: (uid, exceptSid) => exceptSid
    ? q.run('DELETE FROM sessions WHERE uid=? AND sid<>?', uid, exceptSid)
    : q.run('DELETE FROM sessions WHERE uid=?', uid),
  clean: () => q.run('DELETE FROM sessions WHERE exp < ? OR (created_at > 0 AND created_at < ?)', Date.now(), Date.now() - A.MAX_SESSION_MS),
});
A.setSessionDropHook({
  sid: (sid) => events.disconnectSid(sid),
  user: (uid, exceptSid) => events.disconnectUser(uid, exceptSid),
});
events.setSessionValidator((sid, uid) => {
  const s = A.getSession(sid);
  if (!s || s.uid !== uid) return false;
  const u = q.one('SELECT status FROM users WHERE id=?', uid);
  return !!(u && u.status === 'active');
});

A.cleanExpired();
setInterval(() => A.cleanExpired(), 15 * 60 * 1000).unref();
console.log(`[lenen] 路由 ${ROUTES.size} 条  版本 ${VERSION}`);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};
const STATIC_EXT_ALLOW = new Set(Object.keys(MIME));
const SMALL_BODY_ROUTES = new Set(['/api/login', '/api/register', '/api/my/password']);
const SMALL_BODY_LIMIT = 256 * 1024;
const AUDIT_SKIP_KEYS = new Set([
  'b64', 'password', 'old_password', 'new_password', 'new', 'old', 'pass',
  'phone', 'contact2_phone', 'health_status',
  'sms_access_key_secret', 'sms_access_key_id', 'sms_webhook_token', 'sms_webhook_url',
  'secret', 'token', 'sign_png', 'sign_from', 'sign_to',
]);

const CSP = [
  "default-src 'self'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self'",
  "connect-src 'self' http://127.0.0.1:19196 http://localhost:19196",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  ...(ALLOW_FRAME ? [] : ["frame-ancestors 'none'"]),
].join('; ');

function readBody(req, res, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let over = false;
    let drained = 0;
    let killTimer = null;
    const kill = () => {
      if (killTimer) { clearTimeout(killTimer); killTimer = null; }
      try { req.destroy(); } catch {}
    };
    req.on('data', (c) => {
      if (over) {
        drained += c.length;
        if (drained > 16 * 1024 * 1024) kill();
        return;
      }
      size += c.length;
      if (size > limit) {
        over = true;
        chunks.length = 0;
        res.setHeader('Connection', 'close');
        // 避免在客户端仍写入大请求体时立刻 RST 导致收不到 413（尤其 Windows loopback）
        killTimer = setTimeout(kill, 1500);
        killTimer.unref();
        req.once('end', () => { if (res.writableEnded) { if (killTimer) { clearTimeout(killTimer); killTimer = null; } } });
        res.once('finish', () => {
          try { if (req.socket && !req.socket.writableEnded) req.socket.end(); } catch {}
        });
        reject(new ApiError(413, '请求体太大'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => { if (!over) resolve(Buffer.concat(chunks)); });
    req.on('error', (e) => { if (killTimer) { clearTimeout(killTimer); killTimer = null; } if (!over) reject(e); });
  });
}

async function json(res, status, obj, extraHeaders = {}) {
  if (res.writableEnded) return;
  let buf = Buffer.from(JSON.stringify(obj), 'utf8');
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  };
  if (res.__gz && buf.length > 500) {
    buf = buf.length > 16 * 1024 ? await gzipAsync(buf) : zlib.gzipSync(buf);
    headers['Content-Encoding'] = 'gzip';
    headers.Vary = 'Accept-Encoding';
  }
  headers['Content-Length'] = buf.length;
  res.writeHead(status, headers);
  res.end(buf);
}

function clientIp(req) {
  if (TRUST_PROXY && req.headers['x-forwarded-for']) {
    const parts = String(req.headers['x-forwarded-for']).split(',').map(s => s.trim()).filter(Boolean);
    if (parts.length > 0) {
      // 从右侧剥离受信任反代层数，防止客户端在左侧伪造 X-Forwarded-For 绕过限流
      const idx = Math.max(0, parts.length - TRUST_PROXY_HOPS);
      const picked = parts[idx];
      if (picked) return picked.replace(/^::ffff:/, '');
    }
  }
  return String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
}

function isSecureReq(req) {
  if (FORCE_HTTPS || req.socket.encrypted) return true;
  if (TRUST_PROXY && String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https') return true;
  return false;
}

function maskAuditValue(k, v) {
  if (k === 'idcard' && typeof v === 'string') return maskIdcard(v);
  if (typeof v === 'string' && v.length > 40) return v.slice(0, 40) + '…';
  return v;
}

function hasRoutePerm(userPerms, required) {
  if (!required) return true;
  if (Array.isArray(required)) return required.some(p => userPerms.includes(p));
  return userPerms.includes(required);
}

function parseJsonSafe(str, fallback) {
  try {
    const v = JSON.parse(str);
    return v ?? fallback;
  } catch {
    return fallback;
  }
}

const server = http.createServer(async (req, res) => {
  res.__gz = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (!ALLOW_FRAME) res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');

  let pathname = '/';
  try {
    let u;
    try {
      u = new URL(req.url || '/', 'http://x');
      pathname = decodeURIComponent(u.pathname);
    } catch {
      throw new ApiError(400, '请求路径格式不对');
    }
    if (pathname.includes('\0')) throw new ApiError(400, '请求路径格式不对');
    const ip = clientIp(req);
    const secure = isSecureReq(req);
    const cookieFlags = `HttpOnly; SameSite=Lax; Path=/${secure ? '; Secure' : ''}`;

    // ---- API ----
    if (pathname.startsWith('/api/')) {
      if (req.method !== 'GET') {
        const expectedHost = String(req.headers.host || '').toLowerCase();
        if (req.headers.origin) {
          let ohost = '';
          try { ohost = new URL(String(req.headers.origin)).host.toLowerCase(); } catch {}
          if (!ohost || ohost !== expectedHost) {
            throw new ApiError(403, '跨站请求被拒绝');
          }
        } else {
          if (String(req.headers['sec-fetch-site'] || '').toLowerCase() === 'cross-site') {
            throw new ApiError(403, '跨站请求被拒绝');
          }
          if (req.headers.referer) {
            let rhost = '';
            try { rhost = new URL(String(req.headers.referer)).host.toLowerCase(); } catch {}
            if (!rhost || rhost !== expectedHost) {
              throw new ApiError(403, '跨站请求被拒绝');
            }
          }
        }
      }
      const route = ROUTES.get(req.method + ' ' + pathname);
      if (req.method === 'GET' && pathname === '/api/events') {
        const cookies = A.parseCookies(req);
        const sid = cookies.lenen_sid || '';
        const sess = A.getSession(sid);
        const u = sess ? q.one('SELECT id, status, must_change FROM users WHERE id=?', sess.uid) : null;
        if (!u || u.status !== 'active') throw new ApiError(401, '请先登录');
        if (u.must_change) throw new ApiError(403, '请先修改初始密码');
        if (!events.subscribe(req, res, u.id, VERSION, sid)) {
          throw new ApiError(503, '实时连接数已达上限，请稍后刷新');
        }
        return;
      }
      if (!route) throw new ApiError(404, '接口不存在: ' + pathname);

      const cookies = A.parseCookies(req);
      const sid = cookies.lenen_sid || '';
      const sess = A.getSession(sid);
      let user = sess ? q.one('SELECT * FROM users WHERE id=?', sess.uid) : null;
      if (!user || user.status !== 'active') user = null;

      if ((route.auth || route.perm) && !user) throw new ApiError(401, '请先登录');

      let perms = [];
      let scope = { type: 'all' };
      let isSystem = false;
      if (user) {
        const pos = user.position_id ? q.one('SELECT * FROM positions WHERE id=?', user.position_id) : null;
        perms = pos ? parseJsonSafe(pos.perms, []) : [];
        if (!Array.isArray(perms)) perms = [];
        scope = pos ? parseJsonSafe(pos.scope, { type: 'all' }) : { type: 'all' };
        if (!isPlainObject(scope) || !['all', 'classes', 'custom'].includes(scope.type)) scope = { type: 'all' };
        isSystem = !!(pos && pos.system);
        if (route.perm && !hasRoutePerm(perms, route.perm)) {
          const label = Array.isArray(route.perm) ? route.perm.join(' / ') : route.perm;
          throw new ApiError(403, `缺少权限「${label}」，请联系校长分配`);
        }
        user.perms = perms;
        user._scope = scope;
        user._system = isSystem;
      }

      if (user && user.must_change && !['/api/me', '/api/logout', '/api/my/password', '/api/health'].includes(pathname)) {
        throw new ApiError(403, '首次登录，请先修改初始密码再操作');
      }

      let body = {};
      if (req.method === 'POST') {
        const limit = SMALL_BODY_ROUTES.has(pathname) ? SMALL_BODY_LIMIT : 8 * 1024 * 1024;
        const rawBuf = await readBody(req, res, limit);
        try { body = JSON.parse(rawBuf.toString('utf8') || '{}'); }
        catch { throw new ApiError(400, '请求体不是合法 JSON'); }
        if (!isPlainObject(body)) throw new ApiError(400, '请求体必须是 JSON 对象');
      }

      const query = Object.fromEntries(u.searchParams.entries());
      const ctx = {
        req,
        res,
        user,
        body,
        query,
        sid,
        ip,
        secure,
        emit: events.emit,
        setCookie: (v) => res.setHeader('Set-Cookie', `lenen_sid=${v}; ${cookieFlags}; Max-Age=${A.SESSION_MS / 1000}`),
        clearCookie: () => res.setHeader('Set-Cookie', `lenen_sid=; ${cookieFlags}; Max-Age=0`),
        rawOut: (status, text, type, download, extraHeaders = {}) => {
          let buf = Buffer.isBuffer(text) ? text : Buffer.from(text, 'utf8');
          const headers = {
            'Content-Type': type,
            'Cache-Control': 'no-store',
            ...(download ? { 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(download)}` } : {}),
            ...extraHeaders,
          };
          const finalize = (outBuf) => {
            headers['Content-Length'] = outBuf.length;
            res.writeHead(status, headers);
            res.end(outBuf);
          };
          if (res.__gz && !download && gzable(type) && buf.length > 1024) {
            headers['Content-Encoding'] = 'gzip';
            headers.Vary = 'Accept-Encoding';
            if (buf.length > 16 * 1024) {
              gzipAsync(buf).then(finalize, () => {
                delete headers['Content-Encoding'];
                delete headers.Vary;
                finalize(buf);
              });
              return;
            }
            buf = zlib.gzipSync(buf);
          }
          finalize(buf);
        },
      };

      const out = route.h ? await route.h(ctx) : await route.raw(ctx);
      if (out && out.__done) return;
      if ((out && out.__raw) || route.raw) return ctx.rawOut(200, out.text, out.type, out.download);

      if (route.audit && user) {
        const brief = {};
        for (const [k2, v2] of Object.entries(body)) {
          if (k2.endsWith('_b64') || AUDIT_SKIP_KEYS.has(k2)) continue;
          brief[k2] = maskAuditValue(k2, v2);
        }
        const rawTarget = body.idcard ? maskIdcard(body.idcard) : String(body.student_id || body.id || '');
        dbm.audit(user.username, route.audit, rawTarget, JSON.stringify(brief).slice(0, 400));
      }
      return await json(res, 200, out);
    }

    // ---- 静态文件 ----
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    let file = pathname === '/' ? '/index.html' : pathname;
    file = path.normalize(file).replace(/^(\.\.[/\\])+/, '');
    const full = path.resolve(PUBLIC_DIR, '.' + path.sep + file);
    const rel = path.relative(PUBLIC_DIR, full);
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new ApiError(403, 'forbidden');

    let st = null;
    let isIndex = false;
    let resolvedReal = full;
    try {
      st = fs.lstatSync(full);
      if (st.isSymbolicLink() || !st.isFile()) {
        isIndex = true;
      } else {
        const pubReal = fs.realpathSync(PUBLIC_DIR);
        resolvedReal = fs.realpathSync(full);
        if (!resolvedReal.startsWith(pubReal + path.sep) && resolvedReal !== INDEX_FILE) {
          throw new ApiError(403, 'forbidden');
        }
        const ext = path.extname(resolvedReal).toLowerCase();
        if (!STATIC_EXT_ALLOW.has(ext)) {
          throw new ApiError(404, 'not found');
        }
      }
    } catch (e) {
      if (e instanceof ApiError) throw e;
      isIndex = true;
    }
    const real = isIndex ? INDEX_FILE : resolvedReal;
    if (isIndex) st = fs.statSync(real);

    const type = isIndex ? MIME['.html'] : (MIME[path.extname(real).toLowerCase()] || 'application/octet-stream');
    const entryPage = isIndex || real === INDEX_FILE;
    const isAppJs = !entryPage && real.startsWith(path.join(PUBLIC_DIR, 'js') + path.sep) && real.endsWith('.js');
    const hasVer = u.searchParams.has('v');
    const cacheCtl = entryPage
      ? 'no-cache'
      : (hasVer ? 'public, max-age=2592000, immutable' : 'public, max-age=3600');

    let asset = ASSET_CACHE.get(real);
    if (!asset || asset.mtimeMs !== st.mtimeMs || asset.size !== st.size) {
      let raw = fs.readFileSync(real);
      if (entryPage) {
        const html = raw.toString('utf8').replace(/\?v=(?:__V__|\d+)/g, `?v=${ASSET_VER}`);
        raw = Buffer.from(html, 'utf8');
      } else if (isAppJs) {
        // 统一为 ES Module 相对导入与 /vendor/ 动态导入注入版本号，避免多文件手写 ?v=
        const js = raw.toString('utf8').replace(
          /(\bfrom\s*['"]|\bimport\s*\(\s*['"]|\bimport\s*['"])(\.\.?\/[^'"?]+\.(?:js|mjs)|\/vendor\/[^'"?]+\.(?:js|mjs))(?:\?v=[^'"]*)?(['"])/g,
          `$1$2?v=${ASSET_VER}$3`
        );
        raw = Buffer.from(js, 'utf8');
      }
      const gz = (gzable(type) && raw.length > 1024) ? zlib.gzipSync(raw) : null;
      const etag = `W/"${ASSET_VER}-${raw.length}-${Math.trunc(st.mtimeMs)}"`;
      asset = { mtimeMs: st.mtimeMs, size: st.size, raw, gz, etag };
      if (raw.length <= 2 * 1024 * 1024) {
        ASSET_CACHE.set(real, asset);
        if (ASSET_CACHE.size > 120) ASSET_CACHE.delete(ASSET_CACHE.keys().next().value);
      }
    }

    const headers = { 'Content-Type': type, 'Cache-Control': cacheCtl, ETag: asset.etag };
    if (entryPage) headers['Content-Security-Policy'] = CSP;
    else if (path.extname(real).toLowerCase() === '.svg') headers['Content-Security-Policy'] = "sandbox; default-src 'none'";

    if (req.headers['if-none-match'] === asset.etag) {
      res.writeHead(304, headers);
      res.end();
      return;
    }

    const wantGz = res.__gz && !!asset.gz;
    const body = wantGz ? asset.gz : asset.raw;
    if (wantGz) {
      headers['Content-Encoding'] = 'gzip';
      headers.Vary = 'Accept-Encoding';
    }
    headers['Content-Length'] = body.length;
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : body);
  } catch (e) {
    if (e instanceof ApiError) {
      const payload = { error: e.message };
      if (e.code) payload.code = e.code;
      if (e.extra && typeof e.extra === 'object') Object.assign(payload, e.extra);
      return await json(res, e.status, payload);
    }
    if (e && e.code === 'SCRYPT_BUSY') return await json(res, 503, { error: '登录请求繁忙，请稍后再试' });
    console.error('[lenen] 500', pathname, e);
    errLog('500 ' + pathname, e);
    return await json(res, 500, { error: '服务器内部错误，请稍后重试；若反复出现请联系管理员检查服务端日志' });
  }
});

server.requestTimeout = 30_000;
server.headersTimeout = 15_000;
server.keepAliveTimeout = 5_000;

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[lenen] 乐恩办公系统 v${VERSION} 已启动: http://0.0.0.0:${PORT}  数据目录: ${DATA_DIR}`);
  const adminPending = q.one("SELECT must_change FROM users WHERE username='admin'");
  if (adminPending && adminPending.must_change) {
    console.log('[lenen] 提醒：校长账号 admin 尚未修改初始密码，请首次登录后立即修改（忘记密码可运行 deploy/reset-admin.js）');
  }
});

let closing = false;
function shutdown(sig, code = 0) {
  if (closing) return;
  closing = true;
  console.log(`[lenen] 收到 ${sig}，正在关闭…`);
  events.closeAll();
  server.close(() => {
    dbm.close();
    process.exit(code);
  });
  if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
  setTimeout(() => {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    dbm.close();
    process.exit(code);
  }, 3000).unref();
}

process.on('uncaughtException', (e) => {
  console.error('[lenen] uncaughtException:', e);
  errLog('uncaughtException', e);
  shutdown('uncaughtException', 1);
});
process.on('unhandledRejection', (e) => {
  console.error('[lenen] unhandledRejection:', e);
  errLog('unhandledRejection', e);
});
process.on('SIGINT', () => shutdown('SIGINT', 0));
process.on('SIGTERM', () => shutdown('SIGTERM', 0));
