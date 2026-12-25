'use strict';
// 轻量零依赖 SSE 事件总线：仅广播变更域名称（不含任何敏感数据），带连接上限与微批合并
const MAX_CLIENTS = 200;
const MAX_PER_USER = 5;
const MAX_BACKPRESSURE_BYTES = 256 * 1024;
const PING_MS = 25_000;
const COALESCE_MS = 120;

const clients = new Set(); // { res, uid, sid, id }
const byUser = new Map();  // uid -> Set(client)
let seq = 0;
let pendingDomains = new Set();
let flushTimer = null;
let sessionValidator = null;

function setSessionValidator(fn) {
  sessionValidator = typeof fn === 'function' ? fn : null;
}

function removeClient(cl) {
  if (!clients.has(cl)) return;
  clients.delete(cl);
  const set = byUser.get(cl.uid);
  if (set) {
    set.delete(cl);
    if (set.size === 0) byUser.delete(cl.uid);
  }
}

function dropClient(cl) {
  removeClient(cl);
  try { cl.res.end(); } catch {}
}

function safeWrite(cl, chunk) {
  const res = cl.res;
  try {
    if (res.writableEnded || res.destroyed) { removeClient(cl); return; }
    if ((res.writableLength || 0) > MAX_BACKPRESSURE_BYTES) {
      dropClient(cl);
      return;
    }
    res.write(chunk);
  } catch {
    removeClient(cl);
  }
}

function subscribe(req, res, uid, version, sid = '') {
  let uSet = byUser.get(uid);
  if (uSet && uSet.size >= MAX_PER_USER) {
    const oldest = uSet.values().next().value;
    if (oldest) dropClient(oldest);
  }
  if (clients.size >= MAX_CLIENTS) {
    return false;
  }

  try {
    if (typeof req.setTimeout === 'function') req.setTimeout(0);
    if (typeof res.setTimeout === 'function') res.setTimeout(0);
  } catch {}

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-store, must-revalidate',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  const cl = { id: ++seq, uid, sid: String(sid || ''), res };
  clients.add(cl);
  if (!uSet) {
    uSet = new Set();
    byUser.set(uid, uSet);
  }
  uSet.add(cl);

  safeWrite(cl, `retry: 3000\nevent: hello\ndata: ${JSON.stringify({ v: version, id: cl.id })}\n\n`);

  const onClose = () => removeClient(cl);
  req.on('close', onClose);
  res.on('close', onClose);
  res.on('error', onClose);
  return true;
}

function disconnectSid(sid) {
  if (!sid) return;
  for (const cl of [...clients]) {
    if (cl.sid === sid) dropClient(cl);
  }
}

function disconnectUser(uid, exceptSid = '') {
  const set = byUser.get(uid);
  if (!set) return;
  for (const cl of [...set]) {
    if (!exceptSid || cl.sid !== exceptSid) dropClient(cl);
  }
}

function flush() {
  flushTimer = null;
  if (!pendingDomains.size || !clients.size) {
    pendingDomains.clear();
    return;
  }
  const payload = `event: change\ndata: ${JSON.stringify({ domains: [...pendingDomains], ts: Date.now() })}\n\n`;
  pendingDomains.clear();
  for (const cl of [...clients]) safeWrite(cl, payload);
}

function emit(domains) {
  if (!domains) return;
  const list = Array.isArray(domains) ? domains : String(domains).split(',');
  for (const d of list) {
    const s = String(d || '').trim();
    if (s) pendingDomains.add(s);
  }
  if (!flushTimer && pendingDomains.size) {
    flushTimer = setTimeout(flush, COALESCE_MS);
    if (typeof flushTimer.unref === 'function') flushTimer.unref();
  }
}

function stats() {
  return { clients: clients.size, users: byUser.size };
}

function closeAll() {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  pendingDomains.clear();
  for (const cl of [...clients]) dropClient(cl);
}

setInterval(() => {
  if (!clients.size) return;
  const msg = `: ping ${Date.now()}\n\n`;
  for (const cl of [...clients]) {
    if (sessionValidator && (!cl.sid || !sessionValidator(cl.sid, cl.uid))) {
      dropClient(cl);
      continue;
    }
    safeWrite(cl, msg);
  }
}, PING_MS).unref();

module.exports = { subscribe, emit, stats, closeAll, disconnectSid, disconnectUser, setSessionValidator };
