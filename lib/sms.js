'use strict';
// 零依赖原生短信网关引擎（node:crypto + 原生 fetch，支持阿里云/腾讯云/通用 Webhook + 离线复制兜底）
const crypto = require('node:crypto');
const dns = require('node:dns').promises;
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const {
  ApiError,
  now,
  getSettings,
  invalidateSettingsCache,
  normalizeBedNames,
  REQUIRED_FEE_ITEMS,
} = require('./util');

const MAX_WEBHOOK_RESP_BYTES = 8 * 1024;
const ALLOW_LOCAL_WEBHOOK = () => process.env.LENEN_ALLOW_LOCAL_WEBHOOK === '1';

const SECRET_KEYS = ['sms_access_key_id', 'sms_access_key_secret', 'sms_webhook_token'];
const PUBLIC_KEYS = ['sms_provider', 'sms_sign_name', 'sms_template_code', 'sms_sdk_app_id', 'sms_region', 'sms_webhook_url', 'sms_message_tpl'];
const ALLOWED_PROVIDERS = new Set(['', 'aliyun', 'tencent', 'webhook']);
const DEFAULT_TPL = '【{org}】{name}同学您好，您已完成报到！班级：{class}，教室：{classroom}，座位号：{seat}，宿舍：{dorm}。祝学习顺利！';

function readRawSetting(q, key) {
  try {
    const r = q.one('SELECT value FROM settings WHERE key=?', key);
    return r ? String(r.value ?? '') : '';
  } catch {
    return '';
  }
}

function writeSetting(q, key, value, username, ts) {
  q.run(
    `INSERT INTO settings(key,value,updated_at,updated_by) VALUES(?,?,?,?)
     ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at, updated_by=excluded.updated_by`,
    key, String(value ?? ''), ts, String(username || '')
  );
}

function maskKeyId(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.length <= 8) return s.slice(0, 2) + '****';
  return s.slice(0, 4) + '****' + s.slice(-4);
}

function isBlockedIpOrHost(hostname) {
  const raw = String(hostname || '').toLowerCase().trim();
  const h = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h === 'metadata.google.internal' || h.endsWith('.metadata.google.internal')) return true;

  // IPv4 literal (including Node URL normalized form)
  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a >= 224) return true; // 组播与保留地址
    return false;
  }

  // IPv6 literal checks: ::1, ::, fc00::/7, fe80::/10, ff00::/8, 64:ff9b::/96, 2002::/16, IPv4-mapped/compatible
  if (h.includes(':')) {
    if (h === '::' || h === '::1') return true;
    const mappedDotted = h.match(/^::(?:ffff:)?(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
    if (mappedDotted) return isBlockedIpOrHost(mappedDotted[1]);
    const mappedHex = h.match(/^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      const lo = parseInt(mappedHex[2], 16);
      return isBlockedIpOrHost(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`);
    }
    if (h.startsWith('64:ff9b:') || h.startsWith('2002:')) return true;
    const first = h.split(':')[0];
    if (first && /^[0-9a-f]{1,4}$/.test(first)) {
      const n = parseInt(first, 16);
      if ((n & 0xfe00) === 0xfc00) return true; // fc00::/7
      if ((n & 0xffc0) === 0xfe80) return true; // fe80::/10
      if ((n & 0xff00) === 0xff00) return true; // ff00::/8
    }
    // 其他零压缩回环形式如 0:0:0:0:0:0:0:1
    if (/^(?:0+:)+0*1$/.test(h) || /^(?:0+:)+0+$/.test(h)) return true;
  }
  return false;
}

function isLocalLoopbackHost(h) {
  const clean = String(h || '').toLowerCase().replace(/^\[|\]$/g, '');
  return clean === '127.0.0.1' || clean === 'localhost' || clean === '::1';
}

function isAllowedWebhookUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return false;
  let u;
  try { u = new URL(s); } catch { return false; }
  const h = u.hostname.toLowerCase();
  if (u.protocol === 'https:') {
    return !isBlockedIpOrHost(h);
  }
  if (u.protocol === 'http:') {
    return ALLOW_LOCAL_WEBHOOK() && isLocalLoopbackHost(h);
  }
  return false;
}

function isConfigured(pub, secrets) {
  const p = pub.sms_provider || '';
  if (p === 'aliyun') {
    return !!(pub.sms_sign_name && pub.sms_template_code && secrets.sms_access_key_id && secrets.sms_access_key_secret);
  }
  if (p === 'tencent') {
    return !!(pub.sms_sign_name && pub.sms_template_code && pub.sms_sdk_app_id && secrets.sms_access_key_id && secrets.sms_access_key_secret);
  }
  if (p === 'webhook') {
    return !!(pub.sms_webhook_url && isAllowedWebhookUrl(pub.sms_webhook_url));
  }
  return false;
}

function getSmsConfigInternal(q) {
  const s = getSettings(q);
  const pub = {
    sms_provider: String(s.sms_provider || ''),
    sms_sign_name: String(s.sms_sign_name || ''),
    sms_template_code: String(s.sms_template_code || ''),
    sms_sdk_app_id: String(s.sms_sdk_app_id || ''),
    sms_region: String(s.sms_region || 'ap-guangzhou'),
    sms_webhook_url: String(s.sms_webhook_url || ''),
    sms_message_tpl: String(s.sms_message_tpl || DEFAULT_TPL),
  };
  const secrets = {};
  for (const k of SECRET_KEYS) secrets[k] = readRawSetting(q, k);
  return { pub, secrets };
}

function getSmsConfigPublic(q) {
  const { pub, secrets } = getSmsConfigInternal(q);
  return {
    ...pub,
    access_key_id_mask: maskKeyId(secrets.sms_access_key_id),
    has_access_key_id: Boolean(secrets.sms_access_key_id),
    has_secret: Boolean(secrets.sms_access_key_secret),
    has_webhook_token: Boolean(secrets.sms_webhook_token),
    configured: isConfigured(pub, secrets),
  };
}

function saveSmsConfig(q, body, username) {
  const data = body && typeof body === 'object' ? body : {};
  const ts = now();
  const nextProvider = Object.prototype.hasOwnProperty.call(data, 'sms_provider')
    ? String(data.sms_provider || '').trim()
    : readRawSetting(q, 'sms_provider');
  if (!ALLOWED_PROVIDERS.has(nextProvider)) {
    throw new ApiError(400, '短信服务商无效（支持 aliyun / tencent / webhook / 留空关闭）');
  }
  let webhookHostChanged = false;
  const oldWebhookUrl = readRawSetting(q, 'sms_webhook_url');
  if (Object.prototype.hasOwnProperty.call(data, 'sms_webhook_url')) {
    const urlStr = String(data.sms_webhook_url || '').trim();
    if (urlStr && !isAllowedWebhookUrl(urlStr)) {
      throw new ApiError(400, ALLOW_LOCAL_WEBHOOK()
        ? 'Webhook URL 仅允许公网 https:// 或本机 http://127.0.0.1 / localhost'
        : 'Webhook URL 仅允许公网 https:// 地址（禁止内网/回环/元数据地址）');
    }
    if (urlStr.length > 500) throw new ApiError(400, 'Webhook URL 过长');
    try {
      const oldOrigin = oldWebhookUrl ? new URL(oldWebhookUrl).origin : '';
      const newOrigin = urlStr ? new URL(urlStr).origin : '';
      if (oldOrigin && newOrigin !== oldOrigin) webhookHostChanged = true;
    } catch {
      if (oldWebhookUrl !== urlStr) webhookHostChanged = true;
    }
  }
  if (nextProvider === 'webhook') {
    const checkUrl = Object.prototype.hasOwnProperty.call(data, 'sms_webhook_url')
      ? String(data.sms_webhook_url || '').trim()
      : oldWebhookUrl;
    if (!checkUrl || !isAllowedWebhookUrl(checkUrl)) {
      throw new ApiError(400, '启用 Webhook 必须填写有效的公网 https:// 地址');
    }
  }

  for (const k of PUBLIC_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(data, k)) continue;
    let val = String(data[k] ?? '').trim();
    if (k === 'sms_message_tpl') val = val.slice(0, 500) || DEFAULT_TPL;
    else if (k === 'sms_region') val = val.slice(0, 40) || 'ap-guangzhou';
    else if (k === 'sms_webhook_url') val = val.slice(0, 500);
    else val = val.slice(0, 120);
    writeSetting(q, k, val, username, ts);
  }

  const looksMasked = (s) => /\*{4}/.test(s);
  if (data.clear_secret) {
    writeSetting(q, 'sms_access_key_id', '', username, ts);
    writeSetting(q, 'sms_access_key_secret', '', username, ts);
  } else {
    for (const k of ['sms_access_key_id', 'sms_access_key_secret']) {
      if (!Object.prototype.hasOwnProperty.call(data, k)) continue;
      const val = String(data[k] ?? '').trim().slice(0, 256);
      if (val && looksMasked(val)) throw new ApiError(400, '请填写真实密钥，留空则保持不变');
      if (val) writeSetting(q, k, val, username, ts);
    }
  }
  if (data.clear_webhook_token) {
    writeSetting(q, 'sms_webhook_token', '', username, ts);
  } else if (Object.prototype.hasOwnProperty.call(data, 'sms_webhook_token')) {
    const val = String(data.sms_webhook_token ?? '').trim().slice(0, 256);
    if (val && looksMasked(val)) throw new ApiError(400, '请填写真实 Webhook Token，留空则保持不变');
    if (val) writeSetting(q, 'sms_webhook_token', val, username, ts);
    else if (webhookHostChanged) writeSetting(q, 'sms_webhook_token', '', username, ts);
  } else if (webhookHostChanged) {
    // 切换目标域名/端口时自动清空旧 Token，防止 Bearer Token 泄露到第三方主机
    writeSetting(q, 'sms_webhook_token', '', username, ts);
  }
  invalidateSettingsCache();
  return getSmsConfigPublic(q);
}

function renderCheckinSms(q, stu) {
  const s = getSettings(q);
  const org = String(s.org_name || '乐恩教育').trim();
  const tpl = String(s.sms_message_tpl || DEFAULT_TPL);

  const seatRow = q.one(
    `SELECT c.name AS classroom_name, c.location AS classroom_location, cs.seat_no, cs.zone
     FROM seat_assign sa
     JOIN classroom_seats cs ON cs.id = sa.seat_id
     JOIN classrooms c ON c.id = sa.classroom_id
     WHERE sa.student_id=? AND sa.active=1`,
    stu.id
  );
  const dormRow = q.one(
    `SELECT d.building, d.room, d.beds, d.bed_names, da.bed_no
     FROM dorm_assign da
     JOIN dorms d ON d.id = da.dorm_id
     WHERE da.student_id=? AND da.active=1`,
    stu.id
  );

  let dormText = '暂未分配';
  if (dormRow) {
    const bn = Number(dormRow.bed_no) || 0;
    const bedLabel = bn > 0 ? (normalizeBedNames(dormRow.bed_names, dormRow.beds)[bn - 1] || `${bn}号床`) : '';
    dormText = `${dormRow.building} ${dormRow.room}${bedLabel ? ' ' + bedLabel : ''}`;
  }
  const boundClassroom = (!seatRow && stu.class_name) ? q.one(
    `SELECT cr.name FROM classrooms cr
     JOIN classes cl ON cl.id = cr.class_id
     WHERE cl.name = ?
     ORDER BY cr.id LIMIT 1`,
    stu.class_name
  ) : null;
  const params = {
    org,
    name: String(stu.name || ''),
    class: String(stu.class_name || '未分班'),
    classroom: seatRow ? String(seatRow.classroom_name || '') : (boundClassroom && boundClassroom.name ? String(boundClassroom.name) : '暂未分配'),
    seat: seatRow && seatRow.seat_no ? String(seatRow.seat_no) : '暂未排座',
    dorm: dormText,
    report_no: String(stu.report_no || ''),
  };
  const content = tpl.replace(/\{([a-z_]+)\}/g, (m, k) => (Object.prototype.hasOwnProperty.call(params, k) ? params[k] : m));
  return {
    phone: String(stu.phone || '').trim(),
    content,
    params,
  };
}

function rfc3986(str) {
  return encodeURIComponent(String(str ?? '')).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

async function sendAliyun(pub, secrets, { phone, params }) {
  const query = {
    AccessKeyId: secrets.sms_access_key_id,
    Action: 'SendSms',
    Format: 'JSON',
    PhoneNumbers: phone,
    RegionId: pub.sms_region || 'cn-hangzhou',
    SignName: pub.sms_sign_name,
    SignatureMethod: 'HMAC-SHA1',
    SignatureNonce: crypto.randomUUID(),
    SignatureVersion: '1.0',
    TemplateCode: pub.sms_template_code,
    TemplateParam: JSON.stringify(params),
    Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    Version: '2017-05-25',
  };
  const canonical = Object.keys(query).sort().map(k => `${rfc3986(k)}=${rfc3986(query[k])}`).join('&');
  const stringToSign = `POST&${rfc3986('/')}&${rfc3986(canonical)}`;
  const sig = crypto.createHmac('sha1', secrets.sms_access_key_secret + '&').update(stringToSign).digest('base64');
  const body = `Signature=${rfc3986(sig)}&${canonical}`;
  const resp = await fetch('https://dysmsapi.aliyuncs.com/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
    signal: AbortSignal.timeout(10000),
  });
  const data = await resp.json().catch(() => ({}));
  if (resp.ok && data.Code === 'OK') {
    return { ok: true, request_id: String(data.BizId || data.RequestId || ''), error: '' };
  }
  return { ok: false, request_id: String(data.RequestId || ''), error: String(data.Message || data.Code || `HTTP ${resp.status}`) };
}

function sha256Hex(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

function hmacSha256(key, msg) {
  return crypto.createHmac('sha256', key).update(msg, 'utf8').digest();
}

async function sendTencent(pub, secrets, { phone, params }) {
  const host = 'sms.tencentcloudapi.com';
  const service = 'sms';
  const version = '2021-01-11';
  const action = 'SendSms';
  const region = pub.sms_region || 'ap-guangzhou';
  const timestamp = Math.floor(Date.now() / 1000);
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const payload = JSON.stringify({
    PhoneNumberSet: [phone.startsWith('+') ? phone : `+86${phone}`],
    SmsSdkAppId: pub.sms_sdk_app_id,
    SignName: pub.sms_sign_name,
    TemplateId: pub.sms_template_code,
    TemplateParamSet: [params.name, params.class, params.classroom, params.seat, params.dorm],
  });
  const canonicalHeaders = `content-type:application/json; charset=utf-8\nhost:${host}\n`;
  const signedHeaders = 'content-type;host';
  const canonicalRequest = `POST\n/\n\n${canonicalHeaders}\n${signedHeaders}\n${sha256Hex(payload)}`;
  const credentialScope = `${date}/${service}/tc3_request`;
  const stringToSign = `TC3-HMAC-SHA256\n${timestamp}\n${credentialScope}\n${sha256Hex(canonicalRequest)}`;
  const kDate = hmacSha256(`TC3${secrets.sms_access_key_secret}`, date);
  const kService = hmacSha256(kDate, service);
  const kSigning = hmacSha256(kService, 'tc3_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');
  const authorization = `TC3-HMAC-SHA256 Credential=${secrets.sms_access_key_id}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const resp = await fetch(`https://${host}/`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      Host: host,
      Authorization: authorization,
      'X-TC-Action': action,
      'X-TC-Timestamp': String(timestamp),
      'X-TC-Version': version,
      'X-TC-Region': region,
    },
    body: payload,
    signal: AbortSignal.timeout(10000),
  });
  const data = await resp.json().catch(() => ({}));
  const r = data && data.Response;
  const st = r && Array.isArray(r.SendStatusSet) ? r.SendStatusSet[0] : null;
  if (resp.ok && r && !r.Error && (!st || st.Code === 'Ok')) {
    return { ok: true, request_id: String((st && st.SerialNo) || r.RequestId || ''), error: '' };
  }
  const errMsg = (r && r.Error && r.Error.Message) || (st && st.Message) || `HTTP ${resp.status}`;
  return { ok: false, request_id: String((r && r.RequestId) || ''), error: String(errMsg) };
}

async function resolvePinnedAddress(urlObj) {
  const rawHost = urlObj.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (urlObj.protocol === 'http:') {
    if (!ALLOW_LOCAL_WEBHOOK() || !isLocalLoopbackHost(rawHost)) {
      throw new ApiError(400, 'Webhook URL 不合法（禁止内网/非 HTTPS 地址）');
    }
    const addr = rawHost === 'localhost' ? '127.0.0.1' : rawHost;
    return { address: addr, family: net.isIP(addr) || 4 };
  }
  if (net.isIP(rawHost)) {
    if (isBlockedIpOrHost(rawHost)) {
      throw new ApiError(400, 'Webhook 目标 IP 属受限地址');
    }
    return { address: rawHost, family: net.isIP(rawHost) };
  }
  const addrs = await dns.lookup(rawHost, { all: true, verbatim: true });
  if (!addrs.length) throw new Error('无法解析 Webhook 域名');
  for (const a of addrs) {
    if (isBlockedIpOrHost(a.address)) {
      throw new ApiError(400, 'Webhook 域名解析到受限内网/元数据地址');
    }
  }
  return { address: addrs[0].address, family: addrs[0].family };
}

function pinnedHttpPost(urlObj, pinned, headers, bodyBuf) {
  const mod = urlObj.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = mod.request({
      protocol: urlObj.protocol,
      hostname: urlObj.hostname.replace(/^\[|\]$/g, ''),
      port: urlObj.port || (urlObj.protocol === 'https:' ? 443 : 80),
      path: urlObj.pathname + urlObj.search,
      method: 'POST',
      headers: { ...headers, 'Content-Length': bodyBuf.length },
      servername: urlObj.hostname.replace(/^\[|\]$/g, ''),
      lookup: (_h, opts, cb) => {
        if (opts && opts.all) return cb(null, [{ address: pinned.address, family: pinned.family }]);
        return cb(null, pinned.address, pinned.family);
      },
      timeout: 10000,
    }, (resp) => {
      if (resp.statusCode >= 300 && resp.statusCode < 400) {
        resp.resume();
        return reject(new Error('Webhook 不允许重定向'));
      }
      const chunks = [];
      let total = 0;
      resp.on('data', (c) => {
        if (total < MAX_WEBHOOK_RESP_BYTES) {
          const take = Math.min(c.length, MAX_WEBHOOK_RESP_BYTES - total);
          chunks.push(c.subarray(0, take));
          total += take;
        }
      });
      resp.on('end', () => {
        resolve({ status: resp.statusCode || 0, ok: resp.statusCode >= 200 && resp.statusCode < 300, text: Buffer.concat(chunks).toString('utf8') });
      });
      resp.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('Webhook 请求超时')));
    req.on('error', reject);
    req.end(bodyBuf);
  });
}

async function sendWebhook(pub, secrets, { phone, content, params }) {
  if (!isAllowedWebhookUrl(pub.sms_webhook_url)) {
    throw new ApiError(400, 'Webhook URL 不合法（仅允许公网 https:// 地址）');
  }
  const urlObj = new URL(pub.sms_webhook_url);
  const pinned = await resolvePinnedAddress(urlObj);
  const timestamp = now();
  const payload = JSON.stringify({
    phone,
    content,
    params,
    sign_name: pub.sms_sign_name,
    template_code: pub.sms_template_code,
    timestamp,
  });
  const headers = { 'Content-Type': 'application/json; charset=utf-8' };
  const token = secrets.sms_webhook_token || '';
  if (token) {
    headers.Authorization = `Bearer ${token}`;
    headers['X-Lenen-Signature'] = crypto.createHmac('sha256', token).update(payload, 'utf8').digest('hex');
  }
  const resp = await pinnedHttpPost(urlObj, pinned, headers, Buffer.from(payload, 'utf8'));
  let parsed = null;
  try { parsed = JSON.parse(resp.text); } catch {}
  if (resp.ok) {
    return {
      ok: true,
      request_id: String((parsed && (parsed.request_id || parsed.id)) || '').slice(0, 80),
      error: '',
    };
  }
  return {
    ok: false,
    request_id: String((parsed && parsed.request_id) || '').slice(0, 80),
    error: `HTTP ${resp.status}`,
  };
}

async function sendViaProvider(q, { phone, content, params }) {
  const { pub, secrets } = getSmsConfigInternal(q);
  if (!isConfigured(pub, secrets)) {
    throw new ApiError(400, '尚未配置短信网关，请先使用「一键复制通知文案」或由校长在系统设置中配置');
  }
  if (!/^1\d{10}$/.test(String(phone || '').trim())) {
    throw new ApiError(400, '学员手机号格式不对（需 11 位数字）');
  }
  try {
    if (pub.sms_provider === 'aliyun') return { provider: 'aliyun', ...(await sendAliyun(pub, secrets, { phone, params })) };
    if (pub.sms_provider === 'tencent') return { provider: 'tencent', ...(await sendTencent(pub, secrets, { phone, params })) };
    if (pub.sms_provider === 'webhook') return { provider: 'webhook', ...(await sendWebhook(pub, secrets, { phone, content, params })) };
    throw new ApiError(400, '未启用短信服务商');
  } catch (e) {
    if (e instanceof ApiError) throw e;
    return { provider: pub.sms_provider, ok: false, request_id: '', error: String(e.message || e).slice(0, 200) };
  }
}

function checkSmsRateLimit(q, studentId) {
  const last = q.one(
    "SELECT at, status FROM sms_logs WHERE student_id=? AND status IN ('sending','sent','failed') AND provider<>'offline' ORDER BY id DESC LIMIT 1",
    studentId
  );
  if (!last || !last.at) return;
  const elapsed = Date.now() - new Date(last.at).getTime();
  if (Number.isFinite(elapsed) && elapsed >= 0 && elapsed < 60_000) {
    throw new ApiError(429, last.status === 'sending' ? '该学员短信正在发送中，请勿重复提交' : '该学员 60 秒内已发送过短信，请稍后再试');
  }
}

function feePaidAtMap(q) {
  const ph = REQUIRED_FEE_ITEMS.map(() => '?').join(',');
  const rows = q.all(
    `SELECT student_id, MAX(at) AS paid_at
     FROM fee_state
     WHERE paid=1 AND item IN (${ph})
     GROUP BY student_id
     HAVING COUNT(*) = ?`,
    ...REQUIRED_FEE_ITEMS, REQUIRED_FEE_ITEMS.length
  );
  return new Map(rows.map(r => [r.student_id, r.paid_at || '']));
}

module.exports = {
  getSmsConfigPublic,
  saveSmsConfig,
  renderCheckinSms,
  sendViaProvider,
  checkSmsRateLimit,
  feePaidAtMap,
  isAllowedWebhookUrl,
};
