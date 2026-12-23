'use strict';
// 路由公共工具：错误、时区时间、校验、数据范围过滤

const REQUIRED_FEE_ITEMS = ['报名费', '住宿费', '书费', '学费'];
const REQ_FEE_COUNT = REQUIRED_FEE_ITEMS.length;

class ApiError extends Error {
  constructor(status, msg) {
    super(msg);
    this.status = status;
  }
}

const TZ = 'Asia/Shanghai';
const now = () => new Date().toISOString();
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: TZ }); // YYYY-MM-DD

function fmtDT(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('sv-SE', { timeZone: TZ }); // YYYY-MM-DD HH:mm:ss
}

function fmtTime(iso) {
  return fmtDT(iso || now()).slice(11, 19); // HH:mm:ss
}

function shStamp(date = new Date()) {
  const base = fmtDT(date.toISOString()).replace(/[: ]/g, '-');
  const ms = String(date.getMilliseconds()).padStart(3, '0');
  return `${base}-${ms}-${process.pid}`;
}

function isValidDateStr(s) {
  const str = String(s || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const [y, m, d] = str.split('-').map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function intId(v) {
  if (typeof v === 'number') return Number.isInteger(v) && v > 0 ? v : null;
  if (typeof v === 'string' && /^\d+$/.test(v.trim())) {
    const n = Number(v.trim());
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return null;
}

function parseMoney(raw, label = '金额') {
  if (raw === '' || raw === null || raw === undefined) return 0;
  if (typeof raw === 'boolean' || typeof raw === 'object') throw new ApiError(400, `${label}格式不对`);
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new ApiError(400, `${label}必须是有效数字`);
  if (n < 0) throw new ApiError(400, `${label}不能为负数`);
  if (n > 1e8) throw new ApiError(400, `${label}超出允许上限`);
  return Math.round(n * 100) / 100;
}

function escapeLike(s) {
  return String(s).replace(/[\\%_]/g, ch => '\\' + ch);
}

/* 空格分隔多词检索：所有词均需命中任一列 */
function multiWordCond(raw, exprs, maxTokens = 8) {
  const tokens = String(raw || '').trim().split(/\s+/).filter(Boolean).slice(0, maxTokens);
  if (!tokens.length) return { clause: '', args: [] };
  const parts = [];
  const args = [];
  for (const tok of tokens) {
    const like = `%${escapeLike(tok)}%`;
    parts.push('(' + exprs.map(e => `${e} LIKE ? ESCAPE '\\'`).join(' OR ') + ')');
    for (let i = 0; i < exprs.length; i++) args.push(like);
  }
  return { clause: parts.join(' AND '), args };
}

/* 将上海日期 YYYY-MM-DD 转为 UTC ISO 起止区间 [start, end)（中国全年 UTC+8 无夏令时） */
function shDayRangeUtc(dateStr) {
  if (!isValidDateStr(dateStr)) return null;
  const start = new Date(`${dateStr}T00:00:00+08:00`);
  const end = new Date(start.getTime() + 86_400_000);
  return { start: start.toISOString(), end: end.toISOString() };
}

/* 严格排序白名单 */
function safeSort(raw, allowMap, fallback) {
  const k = String(raw || '').trim();
  return Object.prototype.hasOwnProperty.call(allowMap, k) ? allowMap[k] : fallback;
}

/* 系统设置读取（3 秒内存缓存） */
const SETTING_DEFAULTS = {
  org_name: '乐恩教育',
  camp_name: '办公系统',
  late_time: '',
  print_paper: 'a4',
  print_footer: '请妥善保管本回执，凭此办理入住与核对。',
  backup_keep: '30',
  checkin_auto_next: '0',
  strict_stock: '0',
  fee_gate_strict: '1',
  key_lost_fee: '10',
  sms_provider: '',
  sms_sign_name: '',
  sms_template_code: '',
  sms_sdk_app_id: '',
  sms_region: 'ap-guangzhou',
  sms_webhook_url: '',
  sms_message_tpl: '【{org}】{name}同学您好，您已完成报到！班级：{class}，教室：{classroom}，座位号：{seat}，宿舍：{dorm}。祝学习顺利！',
};

const INSPECT_ITEMS = [
  { k: 'hygiene', label: '卫生情况', group: 'room' },
  { k: 'doors', label: '门窗情况', group: 'room' },
  { k: 'glass', label: '玻璃情况', group: 'room' },
  { k: 'power', label: '插座电源', group: 'room' },
  { k: 'furniture', label: '桌椅情况', group: 'furniture' },
  { k: 'lights', label: '电灯', group: 'electric' },
  { k: 'ac', label: '空调', group: 'electric' },
  { k: 'key_lock', label: '钥匙/锁', group: 'key' },
];

function validateSignDataUrl(raw) {
  if (raw === undefined || raw === null || raw === '') return '';
  const s = String(raw).trim();
  if (!s) return '';
  const m = s.match(/^data:image\/(png|webp);base64,([A-Za-z0-9+/=]+)$/);
  if (!m) throw new ApiError(400, '电子签名格式无效（仅支持 PNG/WebP base64）');
  const fmt = m[1];
  const buf = Buffer.from(m[2], 'base64');
  if (!buf.length || buf.length > 60 * 1024) {
    throw new ApiError(400, '电子签名图片过大（上限 60KB），请清除后重新签字');
  }
  const isPng = buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47 &&
    buf[4] === 0x0D && buf[5] === 0x0A && buf[6] === 0x1A && buf[7] === 0x0A;
  const isWebp = buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP';
  if ((fmt === 'png' && !isPng) || (fmt === 'webp' && !isWebp)) {
    throw new ApiError(400, '电子签名文件内容与声明格式不符');
  }
  return s;
}

function parseReceipts(raw) {
  let obj = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) obj = raw;
  else if (typeof raw === 'string' && raw.trim()) {
    try { const p = JSON.parse(raw); if (p && typeof p === 'object' && !Array.isArray(p)) obj = p; } catch {}
  }
  return {
    deposit_receipt: !!obj.deposit_receipt,
    dorm_receipt: !!obj.dorm_receipt,
    signed: !!obj.signed,
    signed_at: String(obj.signed_at || '').trim().slice(0, 32),
  };
}

function cleanReceiptsJson(raw, fallbackRaw = '{}') {
  if (raw === undefined) return typeof fallbackRaw === 'string' ? fallbackRaw : JSON.stringify(parseReceipts(fallbackRaw));
  const cur = parseReceipts(fallbackRaw);
  const incoming = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : parseReceipts(raw);
  const next = {
    deposit_receipt: Object.prototype.hasOwnProperty.call(incoming, 'deposit_receipt') ? !!incoming.deposit_receipt : cur.deposit_receipt,
    dorm_receipt: Object.prototype.hasOwnProperty.call(incoming, 'dorm_receipt') ? !!incoming.dorm_receipt : cur.dorm_receipt,
    signed: Object.prototype.hasOwnProperty.call(incoming, 'signed') ? !!incoming.signed : cur.signed,
    signed_at: Object.prototype.hasOwnProperty.call(incoming, 'signed_at')
      ? String(incoming.signed_at || '').trim().slice(0, 32)
      : cur.signed_at,
  };
  if (next.signed && !next.signed_at) next.signed_at = now();
  return JSON.stringify(next);
}

function parseInspect(raw) {
  let obj = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) obj = raw;
  else if (typeof raw === 'string' && raw.trim()) {
    try { const p = JSON.parse(raw); if (p && typeof p === 'object' && !Array.isArray(p)) obj = p; } catch {}
  }
  const out = {};
  for (const it of INSPECT_ITEMS) {
    const v = obj[it.k];
    if (v && typeof v === 'object') {
      const deduct = Number(v.deduct);
      out[it.k] = {
        ok: v.ok !== false && v.ok !== 0 && v.ok !== '0',
        note: String(v.note || '').trim().slice(0, 120),
        deduct: Number.isFinite(deduct) && deduct > 0 ? Math.min(1e8, Math.round(deduct * 100) / 100) : 0,
      };
    } else {
      out[it.k] = { ok: true, note: '', deduct: 0 };
    }
  }
  return out;
}
let settingsCache = null;
let settingsCacheAt = 0;

function invalidateSettingsCache() {
  settingsCache = null;
  settingsCacheAt = 0;
}

function getSettings(q) {
  const t = Date.now();
  if (settingsCache && t - settingsCacheAt < 3000) return { ...settingsCache };
  const out = { ...SETTING_DEFAULTS };
  try {
    for (const r of q.all('SELECT key, value FROM settings')) {
      if (Object.prototype.hasOwnProperty.call(SETTING_DEFAULTS, r.key)) {
        out[r.key] = String(r.value ?? '');
      }
    }
  } catch {}
  settingsCache = out;
  settingsCacheAt = t;
  return { ...out };
}

/* 按上海日期同步今日生效的请假单：将落入请假区间的「在训」学生切为「请假中」（不静默销假） */
let lastLeaveSyncDay = '';
function syncLeaveStatuses(q, force = false) {
  const d = today();
  if (!force && lastLeaveSyncDay === d) return 0;
  try {
    const r = q.run(
      `UPDATE students SET status='请假中'
       WHERE status='在训' AND id IN (
         SELECT DISTINCT student_id FROM leaves WHERE status='open' AND ? BETWEEN from_d AND to_d
       )`,
      d
    );
    lastLeaveSyncDay = d;
    return Number(r && r.changes) || 0;
  } catch {
    return 0;
  }
}

function scopeOf(user) {
  return (user && user._scope) || { type: 'all' };
}

function sanitizeScope(raw) {
  if (raw === undefined || raw === null) return { type: 'all' };
  if (!isPlainObject(raw)) throw new ApiError(400, '数据范围格式不对');
  if (raw.type === 'all') return { type: 'all' };
  if (raw.type === 'classes') {
    if (!Array.isArray(raw.classes)) throw new ApiError(400, '班级列表必须是数组');
    const classes = [...new Set(raw.classes.map(x => String(x || '').trim()).filter(Boolean))].slice(0, 200);
    return { type: 'classes', classes };
  }
  if (raw.type === 'custom') {
    const cleanStrList = (arr, max = 200) => Array.isArray(arr)
      ? [...new Set(arr.map(x => String(x || '').trim().slice(0, 40)).filter(Boolean))].slice(0, max)
      : [];
    const campuses = cleanStrList(raw.campuses, 100);
    const classes = cleanStrList(raw.classes, 200);
    const buildings = cleanStrList(raw.buildings, 200);
    const dorms = Array.isArray(raw.dorms)
      ? [...new Set(raw.dorms.map(intId).filter(Boolean))].slice(0, 500)
      : [];
    if (!campuses.length && !classes.length && !buildings.length && !dorms.length) {
      return { type: 'all' };
    }
    return { type: 'custom', campuses, classes, buildings, dorms };
  }
  throw new ApiError(400, '数据范围类型无效');
}

function inScope(user, className, campus) {
  const sc = scopeOf(user);
  if (sc.type === 'all') return true;
  if (sc.type === 'classes') {
    if (!className) return true; // 未分班学生全员可见（便于前后台分班）
    return Array.isArray(sc.classes) && sc.classes.includes(className);
  }
  if (sc.type === 'custom') {
    const campuses = Array.isArray(sc.campuses) ? sc.campuses : [];
    const classes = Array.isArray(sc.classes) ? sc.classes : [];
    if (campuses.length > 0 && campus !== undefined) {
      const cp = String(campus || '').trim();
      if (!cp || !campuses.includes(cp)) return false;
    }
    if (classes.length > 0) {
      if (!className) return true;
      if (!classes.includes(className)) return false;
    }
    return true;
  }
  return true;
}

function scopeSql(user, col = 'class_name', campusCol = '') {
  const sc = scopeOf(user);
  if (sc.type === 'classes') {
    const classes = Array.isArray(sc.classes) ? sc.classes : [];
    if (!classes.length) return { clause: `(${col} = '' OR ${col} IS NULL)`, args: [] };
    const ph = classes.map(() => '?').join(',');
    return { clause: `(${col} IN (${ph}) OR ${col} = '' OR ${col} IS NULL)`, args: classes };
  }
  if (sc.type === 'custom') {
    const parts = [];
    const args = [];
    const campuses = Array.isArray(sc.campuses) ? sc.campuses : [];
    const classes = Array.isArray(sc.classes) ? sc.classes : [];
    if (campuses.length > 0) {
      const cCol = campusCol || (col.includes('.') ? `${col.split('.')[0]}.campus` : 'campus');
      const ph = campuses.map(() => '?').join(',');
      parts.push(`(${cCol} IN (${ph}))`);
      args.push(...campuses);
    }
    if (classes.length > 0) {
      const ph = classes.map(() => '?').join(',');
      parts.push(`(${col} IN (${ph}) OR ${col} = '' OR ${col} IS NULL)`);
      args.push(...classes);
    }
    return { clause: parts.length ? parts.join(' AND ') : '', args };
  }
  return { clause: '', args: [] };
}

function dormInScope(user, dorm) {
  if (!dorm) return false;
  const sc = scopeOf(user);
  if (sc.type !== 'custom') return true;
  const campuses = Array.isArray(sc.campuses) ? sc.campuses : [];
  const buildings = Array.isArray(sc.buildings) ? sc.buildings : [];
  const dorms = Array.isArray(sc.dorms) ? sc.dorms : [];
  if (campuses.length > 0 && !campuses.includes(String(dorm.campus || ''))) return false;
  if (dorms.length > 0 || buildings.length > 0) {
    const hitDorm = dorms.length > 0 && dorms.includes(Number(dorm.id));
    const hitBld = buildings.length > 0 && buildings.includes(String(dorm.building || ''));
    if (!hitDorm && !hitBld) return false;
  }
  return true;
}

function dormScopeSql(user, alias = '') {
  const sc = scopeOf(user);
  if (sc.type !== 'custom') return { clause: '', args: [] };
  const pfx = alias ? `${alias}.` : '';
  const parts = [];
  const args = [];
  const campuses = Array.isArray(sc.campuses) ? sc.campuses : [];
  const buildings = Array.isArray(sc.buildings) ? sc.buildings : [];
  const dorms = Array.isArray(sc.dorms) ? sc.dorms : [];
  if (campuses.length > 0) {
    const ph = campuses.map(() => '?').join(',');
    parts.push(`${pfx}campus IN (${ph})`);
    args.push(...campuses);
  }
  if (dorms.length > 0 || buildings.length > 0) {
    const orParts = [];
    if (dorms.length > 0) {
      const ph = dorms.map(() => '?').join(',');
      orParts.push(`${pfx}id IN (${ph})`);
      args.push(...dorms);
    }
    if (buildings.length > 0) {
      const ph = buildings.map(() => '?').join(',');
      orParts.push(`${pfx}building IN (${ph})`);
      args.push(...buildings);
    }
    parts.push(`(${orParts.join(' OR ')})`);
  }
  return { clause: parts.length ? parts.join(' AND ') : '', args };
}

function assertDormInScope(user, dorm) {
  if (!dorm) throw new ApiError(404, '找不到宿舍');
  if (!dormInScope(user, dorm)) throw new ApiError(403, '该宿舍不在你的数据范围内');
}

function deriveAllowedCampuses(user, q) {
  const sc = scopeOf(user);
  if (sc.type === 'all') return null; // null = unrestricted
  const explicit = sc.type === 'custom' && Array.isArray(sc.campuses) ? sc.campuses.filter(Boolean) : [];
  if (explicit.length > 0) return [...new Set(explicit)];
  if (!q) return null;
  const derived = new Set();
  const classes = Array.isArray(sc.classes) ? sc.classes.filter(Boolean) : [];
  const buildings = sc.type === 'custom' && Array.isArray(sc.buildings) ? sc.buildings.filter(Boolean) : [];
  const dorms = sc.type === 'custom' && Array.isArray(sc.dorms) ? sc.dorms.map(intId).filter(Boolean) : [];
  if (classes.length > 0) {
    const ph = classes.map(() => '?').join(',');
    try {
      for (const r of q.all(`SELECT DISTINCT cp.name AS campus FROM classes cl JOIN campuses cp ON cp.id=cl.campus_id WHERE cl.name IN (${ph}) AND cp.name != ''`, ...classes)) {
        if (r.campus) derived.add(String(r.campus));
      }
      for (const r of q.all(`SELECT DISTINCT campus FROM students WHERE class_name IN (${ph}) AND campus != '' AND campus IS NOT NULL`, ...classes)) {
        if (r.campus) derived.add(String(r.campus));
      }
    } catch {}
  }
  if (buildings.length > 0) {
    const ph = buildings.map(() => '?').join(',');
    try {
      for (const r of q.all(`SELECT DISTINCT campus FROM dorms WHERE building IN (${ph}) AND campus != '' AND campus IS NOT NULL`, ...buildings)) {
        if (r.campus) derived.add(String(r.campus));
      }
    } catch {}
  }
  if (dorms.length > 0) {
    const ph = dorms.map(() => '?').join(',');
    try {
      for (const r of q.all(`SELECT DISTINCT campus FROM dorms WHERE id IN (${ph}) AND campus != '' AND campus IS NOT NULL`, ...dorms)) {
        if (r.campus) derived.add(String(r.campus));
      }
    } catch {}
  }
  if (derived.size > 0) return [...derived];
  // Legacy single-campus/unassigned-campus DB: class/building/dorm constraints exist without explicit campuses
  // Allow unassigned campus ('') only, while still denying any named other campus.
  if (classes.length > 0 || buildings.length > 0 || dorms.length > 0) return [''];
  return null;
}

function campusInScope(user, campus, q) {
  const allow = deriveAllowedCampuses(user, q);
  if (allow === null) return true;
  if (!allow.length) return false;
  const cp = String(campus || '').trim();
  return allow.includes(cp);
}

function campusScopeSql(user, campusCol = 'campus', q) {
  const allow = deriveAllowedCampuses(user, q);
  if (allow === null) return { clause: '', args: [] };
  if (!allow.length) return { clause: '1=0', args: [] };
  const ph = allow.map(() => '?').join(',');
  if (allow.includes('')) {
    return { clause: `(${campusCol} IN (${ph}) OR ${campusCol} IS NULL)`, args: [...allow] };
  }
  return { clause: `${campusCol} IN (${ph})`, args: [...allow] };
}

function assertStudentInScope(user, stu) {
  if (!stu) throw new ApiError(404, '找不到该学生');
  if (!inScope(user, stu.class_name, stu.campus)) throw new ApiError(403, '该学生不在你的数据范围内');
}

function assertFeePaidOrOverride(q, c, stu, actionLabel = '办理此业务') {
  if (getSettings(q).fee_gate_strict !== '1') return { overridden: false, reason: '' };
  if (feeAllPaid(q, stu.id)) return { overridden: false, reason: '' };
  if (c.body && c.body.override_fee) {
    if (!c.user._system && !(Array.isArray(c.user.perms) && c.user.perms.includes('fee.override'))) {
      throw new ApiError(403, '缺少「未缴特批放行」权限');
    }
    const reason = String(c.body.override_reason || '').trim().slice(0, 120);
    if (!reason) throw new ApiError(400, '特批放行必须填写特批原因');
    return { overridden: true, reason };
  }
  throw new ApiError(400, `该生尚未交清必缴费用（报名费/住宿费/书费/学费），请先交清后再办理${actionLabel}`);
}

function normalizeBedNames(raw, beds) {
  const n = Math.max(0, Math.trunc(Number(beds)) || 0);
  let arr = [];
  if (Array.isArray(raw)) arr = raw;
  else if (typeof raw === 'string' && raw.trim()) {
    try { const parsed = JSON.parse(raw); if (Array.isArray(parsed)) arr = parsed; } catch {}
  }
  const out = [];
  for (let i = 0; i < n; i++) {
    const nm = String(arr[i] ?? '').trim().slice(0, 20);
    out.push(nm || `${i + 1}号床`);
  }
  return out;
}

function pickMinFreeBed(beds, usedBedNos) {
  const n = Math.max(0, Math.trunc(Number(beds)) || 0);
  for (let i = 1; i <= n; i++) {
    if (!usedBedNos.has(i)) return i;
  }
  return 0;
}

function getStudentScoped(q, c, id) {
  const n = intId(id);
  if (!n) throw new ApiError(404, '找不到该学生');
  const s = q.one('SELECT * FROM students WHERE id=?', n);
  assertStudentInScope(c.user, s);
  return s;
}

function reqFeePaidSql(studentIdExpr = 's.id') {
  const list = REQUIRED_FEE_ITEMS.map(x => `'${x}'`).join(',');
  return `(SELECT COUNT(*) FROM fee_state fs WHERE fs.student_id=${studentIdExpr} AND fs.paid=1 AND fs.item IN (${list}))`;
}

function feeAllPaid(q, studentId) {
  const rows = q.all('SELECT item, paid FROM fee_state WHERE student_id=?', studentId);
  const map = new Map(rows.map(r => [r.item, r.paid]));
  for (const it of REQUIRED_FEE_ITEMS) {
    if (map.get(it) !== 1) return false;
  }
  return true; // 押金不强制，四项必缴齐才可自动分宿
}

function isStrictStock(q) {
  return getSettings(q).strict_stock === '1';
}

function isLowStock(row) {
  const stock = Number(row && row.stock) || 0;
  const minStock = Number(row && row.min_stock) || 0;
  return minStock > 0 ? stock <= minStock : stock <= 0;
}

function assertSameCampus(student, resource, label = '资源') {
  const sc = String((student && student.campus) || '').trim();
  const rc = String((resource && resource.campus) || '').trim();
  if (sc === rc) return;
  if (!sc) throw new ApiError(400, `请先为学生「${(student && student.name) || ''}」分配校区，再操作「${rc}」的${label}`);
  if (!rc) throw new ApiError(400, `该${label}尚未归属校区，不可用于「${sc}」的学生`);
  throw new ApiError(400, `校区不匹配：学生属「${sc}」，不可使用「${rc}」的${label}`);
}

function adjustStock(q, { kind, itemId, delta, action, studentId = null, refLogId = null, note = '', user = '', strict = false, campus = undefined }) {
  if (kind !== 'supply' && kind !== 'book') throw new ApiError(400, '库存品类无效');
  const d = Math.trunc(Number(delta));
  if (!Number.isFinite(d) || d !== Number(delta)) throw new ApiError(400, '库存变动量必须为整数');
  const table = kind === 'supply' ? 'supplies_catalog' : 'books_catalog';
  const defUnit = kind === 'supply' ? '件' : '本';
  const item = q.one(`SELECT id, name, stock, unit, campus FROM ${table} WHERE id=?`, itemId);
  if (!item) throw new ApiError(404, kind === 'supply' ? '找不到该物资' : '找不到该书');
  const stockBefore = Number(item.stock) || 0;
  const stockAfter = stockBefore + d;
  const unit = String(item.unit || defUnit);
  const logCampus = String(campus !== undefined ? campus : (item.campus || '')).trim();
  if (strict && d < 0 && stockAfter < 0) {
    throw new ApiError(400, `「${item.name}」库存不足（当前 ${stockBefore} ${unit}，本次需出库 ${-d}）`);
  }
  q.run(`UPDATE ${table} SET stock=? WHERE id=?`, stockAfter, item.id);
  const r = q.run(
    `INSERT INTO inventory_log(kind,item_id,item_name,action,delta,stock_before,stock_after,student_id,ref_log_id,note,campus,at,by)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    kind, item.id, String(item.name || ''), String(action || ''), d,
    stockBefore, stockAfter, studentId || null, refLogId || null,
    String(note || '').slice(0, 200), logCampus, now(), String(user || '')
  );
  return { stockBefore, stockAfter, logId: Number(r.lastInsertRowid), itemName: item.name, unit, campus: logCampus };
}

module.exports = {
  ApiError,
  TZ,
  now,
  today,
  fmtDT,
  fmtTime,
  shStamp,
  isValidDateStr,
  isPlainObject,
  intId,
  parseMoney,
  escapeLike,
  multiWordCond,
  shDayRangeUtc,
  safeSort,
  SETTING_DEFAULTS,
  INSPECT_ITEMS,
  validateSignDataUrl,
  parseReceipts,
  cleanReceiptsJson,
  parseInspect,
  getSettings,
  invalidateSettingsCache,
  syncLeaveStatuses,
  scopeOf,
  sanitizeScope,
  inScope,
  scopeSql,
  dormInScope,
  dormScopeSql,
  assertDormInScope,
  campusInScope,
  campusScopeSql,
  assertStudentInScope,
  getStudentScoped,
  REQUIRED_FEE_ITEMS,
  REQ_FEE_COUNT,
  reqFeePaidSql,
  feeAllPaid,
  assertFeePaidOrOverride,
  normalizeBedNames,
  pickMinFreeBed,
  isStrictStock,
  isLowStock,
  assertSameCampus,
  adjustStock,
};
