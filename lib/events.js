'use strict';
// 轻量零依赖 SSE 事件总线：仅广播变更域名称（不含任何敏感数据），带连接上限与微批合并
const MAX_CLIENTS = 200;
const MAX_PER_USER = 5;
const PING_MS = 25_000;
const COALESCE_MS = 120;

const clients = new Set(); // { res, uid, id }
const byUser = new Map();  // uid -> Set(client)
let seq = 0;
let pendingDomains = new Set();
let flushTimer = null;

function removeClient(cl) {
  if (!clients.has(cl)) return;
  clients.delete(cl);
  const set = byUser.get(cl.uid);
  if (set) {
    set.delete(cl);
    if (set.size === 0) byUser.delete(cl.uid);
  }
}

function safeWrite(res, chunk) {
  try {
    if (!res.writableEnded && !res.destroyed) res.write(chunk);
  } catch {}
}

function subscribe(req, res, uid, version) {
  let uSet = byUser.get(uid);
  if (uSet && uSet.size >= MAX_PER_USER) {
    const oldest = uSet.values().next().value;
    if (oldest) {
      removeClient(oldest);
      try { oldest.res.end(); } catch {}
    }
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

  const cl = { id: ++seq, uid, res };
  clients.add(cl);
  if (!uSet) {
    uSet = new Set();
    byUser.set(uid, uSet);
  }
  uSet.add(cl);

  safeWrite(res, `retry: 3000\nevent: hello\ndata: ${JSON.stringify({ v: version, id: cl.id })}\n\n`);

  const onClose = () => removeClient(cl);
  req.on('close', onClose);
  res.on('close', onClose);
  res.on('error', onClose);
  return true;
}

function flush() {
  flushTimer = null;
  if (!pendingDomains.size || !clients.size) {
    pendingDomains.clear();
    return;
  }
  const payload = `event: change\ndata: ${JSON.stringify({ domains: [...pendingDomains], ts: Date.now() })}\n\n`;
  pendingDomains.clear();
  for (const cl of clients) safeWrite(cl.res, payload);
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
  for (const cl of [...clients]) {
    removeClient(cl);
    try { cl.res.end(); } catch {}
  }
}

setInterval(() => {
  if (!clients.size) return;
  const msg = `: ping ${Date.now()}\n\n`;
  for (const cl of clients) safeWrite(cl.res, msg);
}, PING_MS).unref();

module.exports = { subscribe, emit, stats, closeAll };
