'use strict';
// 路由公共工具：错误、时区时间、校验、数据范围过滤

const REQUIRED_FEE_ITEMS = ['报名费', '住宿费', '书费', '学费'];
const REQ_FEE_COUNT = REQUIRED_FEE_ITEMS.length;

class ApiError extends Error {
  constructor(status, msg, code = '', extra = null) {
    super(msg);
    this.status = status;
    if (code) this.code = code;
    if (extra && typeof extra === 'object') this.extra = extra;
  }
}

const TZ = 'Asia/Shanghai';
const now = () => new Date().toISOString();
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: TZ }); // YYYY-MM-DD

/* 将输入日期/时间（含无时区北京时间字符串）解析为 Date，避免 TZ=UTC 容器偏移 8 小时 */
function parseShDateTime(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    if (!isValidDateStr(s)) return null;
    const d = new Date(`${s}T00:00:00+08:00`);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const m = s.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::(\d{2}))?$/);
  if (m && isValidDateStr(m[1])) {
    const d = new Date(`${m[1]}T${m[2]}:${m[3] || '00'}+08:00`);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

function fmtDT(iso) {
  if (!iso) return '';
  const d = parseShDateTime(iso);
  if (!d) return String(iso);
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

function parseMoney(raw, label = '金额', opts = {}) {
  const required = !!(opts && opts.required);
  if (raw === '' || raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '')) {
    if (required) throw new ApiError(400, `${label}必填（免费请填 0）`);
    return 0;
  }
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
  report_date: '',
  late_time: '',
  print_paper: 'a4',
  print_footer: '请妥善保管本回执，凭此办理入住与核对。',
  backup_keep: '30',
  checkin_auto_next: '0',
  strict_stock: '0',
  fee_gate_strict: '1',
  tuition_gate_checkin: '1',
  key_lost_fee: '10',
  lodging_standards: JSON.stringify([
    { room_type: '6人间', beds: 6, stay_days: 32, price: 0 },
    { room_type: '6人间', beds: 6, stay_days: 42, price: 0 },
    { room_type: '8人间', beds: 8, stay_days: 32, price: 0 },
    { room_type: '8人间', beds: 8, stay_days: 42, price: 0 },
  ]),
  sms_provider: '',
  sms_sign_name: '',
  sms_template_code: '',
  sms_sdk_app_id: '',
  sms_region: 'ap-guangzhou',
  sms_webhook_url: '',
  sms_message_tpl: '【{org}】{name}同学您好，您已完成报到！班级：{class}，教室：{classroom}，座位号：{seat}，宿舍：{dorm}。祝学习顺利！',
};

const INSPECT_ITEMS = [
  { k: 'hygiene', label: '卫生情况', group: 'hygiene' },
  { k: 'doors', label: '门窗情况', group: 'asset' },
  { k: 'glass', label: '玻璃情况', group: 'asset' },
  { k: 'power', label: '插座电源', group: 'asset' },
  { k: 'furniture', label: '桌椅情况', group: 'asset' },
  { k: 'lights', label: '电灯', group: 'asset' },
  { k: 'ac', label: '空调', group: 'asset' },
  { k: 'key_lock', label: '钥匙/锁', group: 'asset' },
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
    promise_no: String(obj.promise_no || '').trim().slice(0, 40),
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
    promise_no: Object.prototype.hasOwnProperty.call(incoming, 'promise_no')
      ? String(incoming.promise_no || '').trim().slice(0, 40)
      : cur.promise_no,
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

function parseBuildingEntry(entry) {
  const s = String(entry || '').trim();
  const sep = s.indexOf('||');
  if (sep >= 0) {
    return { hasCampus: true, campus: s.slice(0, sep).trim(), building: s.slice(sep + 2).trim() };
  }
  return { hasCampus: false, campus: '', building: s };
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
    const cleanStrList = (arr, max = 200, maxLen = 40) => Array.isArray(arr)
      ? [...new Set(arr.map(x => String(x || '').trim().slice(0, maxLen)).filter(Boolean))].slice(0, max)
      : [];
    const campuses = cleanStrList(raw.campuses, 100, 40);
    const classes = cleanStrList(raw.classes, 200, 40);
    const buildings = cleanStrList(raw.buildings, 200, 84); // 兼容 '楼栋' 与 '校区||楼栋'
    const dorms = Array.isArray(raw.dorms)
      ? [...new Set(raw.dorms.map(intId).filter(Boolean))].slice(0, 500)
      : [];
    if (!campuses.length && !classes.length && !buildings.length && !dorms.length) {
      throw new ApiError(400, '自定义数据范围至少需勾选一项（校区/班级/楼栋/宿舍），若不限制请选择「全部」');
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
    if (campuses.length > 0) {
      // Fail-closed：受限校区账号遇缺失 campus 时默认拒绝
      if (campus === undefined) return false;
      const cp = String(campus || '').trim();
      if (!cp || !campuses.includes(cp)) return false;
    }
    if (classes.length > 0) {
      if (!className) return true;
      if (!classes.includes(className)) return false;
    }
    return true;
  }
  return false;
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

function dormInScope(user, dorm, q = null) {
  if (!dorm) return false;
  const sc = scopeOf(user);
  if (sc.type === 'all') return true;
  if (sc.type === 'classes') {
    if (!q) return false;
    const allow = deriveAllowedCampuses(user, q);
    if (allow === null) return true;
    const dCamp = String(dorm.campus || '').trim();
    if (!allow.includes(dCamp)) return false;
    const classes = Array.isArray(sc.classes) ? sc.classes : [];
    if (dorm.class_name && classes.length > 0 && !classes.includes(dorm.class_name)) return false;
    return true;
  }
  if (sc.type !== 'custom') return false;
  const campuses = Array.isArray(sc.campuses) ? sc.campuses : [];
  const buildings = Array.isArray(sc.buildings) ? sc.buildings : [];
  const dorms = Array.isArray(sc.dorms) ? sc.dorms : [];
  if (campuses.length > 0 && !campuses.includes(String(dorm.campus || ''))) return false;
  if (dorms.length > 0 || buildings.length > 0) {
    const hitDorm = dorms.length > 0 && dorms.includes(Number(dorm.id));
    const dCamp = String(dorm.campus || '').trim();
    const dBld = String(dorm.building || '').trim();
    const hitBld = buildings.length > 0 && buildings.some(b => {
      const p = parseBuildingEntry(b);
      return p.hasCampus ? (p.campus === dCamp && p.building === dBld) : (p.building === dBld);
    });
    if (!hitDorm && !hitBld) return false;
  }
  return true;
}

function dormScopeSql(user, alias = '', q = null) {
  const sc = scopeOf(user);
  if (sc.type === 'all') return { clause: '', args: [] };
  const pfx = alias ? `${alias}.` : '';
  if (sc.type === 'classes') {
    if (!q) return { clause: '1=0', args: [] };
    const allow = deriveAllowedCampuses(user, q);
    const parts = [];
    const args = [];
    if (allow !== null) {
      if (!allow.length) return { clause: '1=0', args: [] };
      const ph = allow.map(() => '?').join(',');
      if (allow.includes('')) parts.push(`(${pfx}campus IN (${ph}) OR ${pfx}campus IS NULL)`);
      else parts.push(`${pfx}campus IN (${ph})`);
      args.push(...allow);
    }
    return { clause: parts.length ? parts.join(' AND ') : '1=0', args };
  }
  if (sc.type !== 'custom') return { clause: '1=0', args: [] };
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
      for (const b of buildings) {
        const p = parseBuildingEntry(b);
        if (p.hasCampus) {
          orParts.push(`(${pfx}campus=? AND ${pfx}building=?)`);
          args.push(p.campus, p.building);
        } else {
          orParts.push(`${pfx}building=?`);
          args.push(p.building);
        }
      }
    }
    parts.push(`(${orParts.join(' OR ')})`);
  }
  return { clause: parts.length ? parts.join(' AND ') : '', args };
}

function assertDormInScope(user, dorm, q = null) {
  if (!dorm) throw new ApiError(404, '找不到宿舍');
  if (!dormInScope(user, dorm, q)) throw new ApiError(403, '该宿舍不在你的数据范围内');
}

function deriveAllowedCampuses(user, q) {
  const sc = scopeOf(user);
  if (sc.type === 'all') return null; // null = unrestricted
  const explicit = sc.type === 'custom' && Array.isArray(sc.campuses) ? sc.campuses.filter(Boolean) : [];
  if (explicit.length > 0) return [...new Set(explicit)];
  if (!q) return []; // fail-closed：受限用户缺 q 时不可放行全校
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
    for (const b of buildings) {
      const p = parseBuildingEntry(b);
      if (p.hasCampus && p.campus) {
        derived.add(p.campus);
      } else {
        try {
          for (const r of q.all(`SELECT DISTINCT campus FROM dorms WHERE building=? AND campus != '' AND campus IS NOT NULL`, p.building)) {
            if (r.campus) derived.add(String(r.campus));
          }
        } catch {}
      }
    }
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
  // 仅限未归属校区 ''，拒绝任何具名他校区（包括 classes: [] 空数组场景）
  return [''];
}

// 校验目标岗位/用户的权限与数据范围是否不超过操作者自身（防提权与跨校区逃逸）
function scopeIsSubset(childRaw, parentRaw, q) {
  const child = childRaw && typeof childRaw === 'object' ? childRaw : { type: 'all' };
  const parent = parentRaw && typeof parentRaw === 'object' ? parentRaw : { type: 'all' };
  if (parent.type === 'all') return true;
  if (child.type === 'all') return false;
  const pCamps = deriveAllowedCampuses({ _scope: parent }, q);
  const cCamps = deriveAllowedCampuses({ _scope: child }, q);
  if (pCamps !== null) {
    if (cCamps === null) return false;
    if (cCamps.some(x => !pCamps.includes(x))) return false;
  }
  const pClasses = Array.isArray(parent.classes) ? parent.classes.filter(Boolean) : [];
  const cClasses = Array.isArray(child.classes) ? child.classes.filter(Boolean) : [];
  if (pClasses.length > 0 && (cClasses.length === 0 || cClasses.some(x => !pClasses.includes(x)))) {
    return false;
  }
  if (parent.type === 'custom') {
    const pBlds = Array.isArray(parent.buildings) ? parent.buildings.filter(Boolean) : [];
    const pDorms = Array.isArray(parent.dorms) ? parent.dorms.map(intId).filter(Boolean) : [];
    if (pBlds.length > 0 || pDorms.length > 0) {
      const cBlds = child.type === 'custom' && Array.isArray(child.buildings) ? child.buildings.filter(Boolean) : [];
      const cDorms = child.type === 'custom' && Array.isArray(child.dorms) ? child.dorms.map(intId).filter(Boolean) : [];
      if (!cBlds.length && !cDorms.length) return false;
      for (const b of cBlds) {
        if (!pBlds.includes(b)) {
          const bp = parseBuildingEntry(b);
          if (!(bp.hasCampus && pBlds.includes(bp.building))) return false;
        }
      }
      for (const did of cDorms) {
        if (pDorms.includes(did)) continue;
        const dm = q ? q.one('SELECT id, campus, building FROM dorms WHERE id=?', did) : null;
        if (!dm || !dormInScope({ _scope: parent }, dm, q)) return false;
      }
    }
  }
  return true;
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

const CN_ROOM_NUM = { '二': '2', '两': '2', '三': '3', '四': '4', '五': '5', '六': '6', '七': '7', '八': '8', '九': '9', '十': '10' };
function normRoomType(s) {
  const raw = String(s ?? '').trim().replace(/\s+/g, '');
  if (!raw) return '';
  return raw.replace(/([二两三四五六七八九十])人间/g, (_, ch) => `${CN_ROOM_NUM[ch] || ch}人间`).slice(0, 30);
}

const DEFAULT_LODGING_STANDARDS = [
  { room_type: '6人间', beds: 6, stay_days: 32, price: 0 },
  { room_type: '6人间', beds: 6, stay_days: 42, price: 0 },
  { room_type: '8人间', beds: 8, stay_days: 32, price: 0 },
  { room_type: '8人间', beds: 8, stay_days: 42, price: 0 },
];

function parseStayDaysVal(raw) {
  if (raw === undefined || raw === null || raw === '') return 0;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const n = Math.trunc(raw);
    return (n >= 1 && n <= 365) ? n : 0;
  }
  const s = String(raw).trim();
  if (!s) return 0;
  const m = s.match(/(\d{1,3})\s*天?$/);
  if (!m) return 0;
  const n = Number(m[1]);
  return (Number.isInteger(n) && n >= 1 && n <= 365) ? n : 0;
}

function parseRoomTypeAndDays(rawRoomType, rawStayDays = 0) {
  const explicitDays = parseStayDaysVal(rawStayDays);
  let s = normRoomType(rawRoomType);
  let embeddedDays = 0;
  let embeddedPrice = 0;
  if (s) {
    // 识别如「6人间32天」「6人间(42天)」「6人间-32天」「32天6人间」「6人间/42天」
    const dayRe = /[（(·\-_/]?\s*(\d{1,3})\s*天\s*[）)]?/;
    const dm = s.match(dayRe);
    if (dm) {
      const n = Number(dm[1]);
      if (Number.isInteger(n) && n >= 1 && n <= 365) {
        embeddedDays = n;
        s = s.replace(dayRe, '');
      }
    }
    // 识别附带价格如「6人间800元」「6人间(800元)」
    const priceRe = /[（(·\-_/]?\s*[¥￥]?(\d+(?:\.\d{1,2})?)\s*元\s*[）)]?/;
    const pm = s.match(priceRe);
    if (pm) {
      const p = Number(pm[1]);
      if (Number.isFinite(p) && p > 0 && p <= 100000) {
        embeddedPrice = Math.round(p * 100) / 100;
        s = s.replace(priceRe, '');
      }
    }
    s = s.replace(/^[（(·\-_/\s]+|[）)·\-_/\s]+$/g, '').slice(0, 30);
  }
  return {
    room_type: normRoomType(s),
    stay_days: explicitDays || embeddedDays || 0,
    embedded_price: embeddedPrice,
  };
}

function inferBedsFromRoomType(roomType, fallback = 6) {
  const m = String(roomType || '').match(/(\d{1,2})人间/);
  if (m) {
    const n = Number(m[1]);
    if (Number.isInteger(n) && n >= 1 && n <= 20) return n;
  }
  return fallback;
}

function parseLodgingStandards(raw) {
  let arr = raw;
  if (typeof raw === 'string') {
    const t = raw.trim();
    if (!t) return DEFAULT_LODGING_STANDARDS.map(x => ({ ...x }));
    try { arr = JSON.parse(t); } catch { return DEFAULT_LODGING_STANDARDS.map(x => ({ ...x })); }
  }
  if (!Array.isArray(arr)) return DEFAULT_LODGING_STANDARDS.map(x => ({ ...x }));
  const out = [];
  const seen = new Set();
  for (const it of arr) {
    if (!it || typeof it !== 'object') continue;
    const parsed = parseRoomTypeAndDays(it.room_type, it.stay_days);
    const rt = parsed.room_type;
    if (!rt) continue;
    const stayDays = parsed.stay_days;
    const bedsRaw = Math.trunc(Number(it.beds));
    const beds = (Number.isInteger(bedsRaw) && bedsRaw >= 1 && bedsRaw <= 20)
      ? bedsRaw
      : inferBedsFromRoomType(rt, 6);
    const priceRaw = Number(it.price);
    const price = (Number.isFinite(priceRaw) && priceRaw >= 0 && priceRaw <= 100000)
      ? Math.round(priceRaw * 100) / 100
      : 0;
    const key = `${rt}|${stayDays}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ room_type: rt, beds, stay_days: stayDays, price });
    if (out.length >= 40) break;
  }
  out.sort((a, b) => (a.beds - b.beds) || a.room_type.localeCompare(b.room_type, 'zh-CN') || (a.stay_days - b.stay_days));
  return out;
}

function getLodgingStandards(q) {
  const st = getSettings(q);
  return parseLodgingStandards(st.lodging_standards);
}

function formatLodgingTag(roomType, stayDays) {
  const rt = normRoomType(roomType);
  const d = parseStayDaysVal(stayDays);
  if (rt && d > 0) return `${rt}·${d}天`;
  if (rt) return rt;
  if (d > 0) return `${d}天`;
  return '';
}

function resolveLodgingInfo(rawRoomType, rawAmount, rawStayDays, standards = []) {
  const parsed = parseRoomTypeAndDays(rawRoomType, rawStayDays);
  let roomType = parsed.room_type;
  let stayDays = parsed.stay_days;
  const amtNum = Number(rawAmount);
  const amount = (Number.isFinite(amtNum) && amtNum > 0)
    ? Math.round(amtNum * 100) / 100
    : (parsed.embedded_price > 0 ? parsed.embedded_price : 0);
  const list = Array.isArray(standards) ? standards : [];
  const priced = list.filter(s => Number(s.price) > 0);
  const samePrice = (a, b) => Math.abs(Number(a) - Number(b)) < 0.01;
  let matchedStandard = null;
  let warning = '';

  if (priced.length > 0) {
    if (roomType && amount > 0) {
      const sameType = priced.filter(s => s.room_type === roomType);
      if (stayDays > 0) {
        const exact = sameType.find(s => s.stay_days === stayDays);
        if (exact) {
          if (samePrice(exact.price, amount)) {
            matchedStandard = exact;
          } else {
            const alt = priced.find(s => samePrice(s.price, amount));
            const altTip = alt ? `（¥${amount} 实际对应「${formatLodgingTag(alt.room_type, alt.stay_days)}」）` : '';
            warning = `房型价格不符：「${formatLodgingTag(roomType, stayDays)}」标准价为 ¥${exact.price}，表格金额为 ¥${amount}${altTip}`;
          }
        } else if (sameType.length > 0) {
          const hit = sameType.find(s => samePrice(s.price, amount));
          if (hit && hit.stay_days > 0 && hit.stay_days !== stayDays) {
            warning = `住期与金额冲突：所填「${formatLodgingTag(roomType, stayDays)}」，但金额 ¥${amount} 对应「${formatLodgingTag(hit.room_type, hit.stay_days)}」`;
          }
        }
      } else {
        const hits = sameType.filter(s => samePrice(s.price, amount));
        if (hits.length === 1) {
          matchedStandard = hits[0];
          if (hits[0].stay_days > 0) stayDays = hits[0].stay_days;
        } else if (hits.length > 1) {
          warning = `金额 ¥${amount} 对应「${roomType}」多个住期（${hits.map(h => `${h.stay_days}天`).join('/')}），请补充住期天数`;
        } else if (sameType.length > 0) {
          const otherHits = priced.filter(s => samePrice(s.price, amount));
          const stdDesc = sameType.map(s => `${s.stay_days ? s.stay_days + '天' : ''}¥${s.price}`).join(' / ');
          const otherTip = otherHits.length
            ? `（¥${amount} 实际对应「${otherHits.map(h => formatLodgingTag(h.room_type, h.stay_days)).join('/')}」）`
            : '';
          warning = `房型与价格不符：所填「${roomType}」金额 ¥${amount} 不在标准价内（${roomType}标准：${stdDesc}）${otherTip}`;
        }
      }
    } else if (!roomType && amount > 0) {
      const hits = priced.filter(s => samePrice(s.price, amount) && (stayDays <= 0 || s.stay_days === stayDays));
      if (hits.length === 1) {
        matchedStandard = hits[0];
        roomType = hits[0].room_type;
        if (hits[0].stay_days > 0) stayDays = hits[0].stay_days;
      } else if (hits.length > 1) {
        warning = `住宿费 ¥${amount} 对应多个房型标准（${hits.map(h => formatLodgingTag(h.room_type, h.stay_days)).join(' / ')}），请补填房型或天数`;
      } else {
        warning = `住宿费 ¥${amount} 未匹配任何已配置房型标准，请核对房型与价格`;
      }
    } else if (roomType && amount === 0 && stayDays === 0) {
      const sameType = list.filter(s => s.room_type === roomType && s.stay_days > 0);
      if (sameType.length === 1) stayDays = sameType[0].stay_days;
    }
  }

  return {
    room_type: roomType,
    stay_days: stayDays,
    amount,
    matched_standard: matchedStandard,
    warning,
  };
}

function parseExtraJson(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return { ...raw };
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
  } catch {
    return {};
  }
}

function cleanExtraObject(raw, base = {}) {
  const out = parseExtraJson(base);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  let count = Object.keys(out).length;
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k || '').trim().slice(0, 40);
    if (!key) continue;
    const val = String(v ?? '').trim().slice(0, 300);
    if (!Object.prototype.hasOwnProperty.call(out, key)) {
      if (count >= 60) continue;
      count += 1;
    }
    if (val === '') delete out[key];
    else out[key] = val;
  }
  return out;
}

function getStudentFields(q) {
  try {
    return q.all('SELECT * FROM student_fields ORDER BY sort_order ASC, id ASC').map(r => {
      let options = [];
      try {
        const parsed = JSON.parse(r.options_json || '[]');
        if (Array.isArray(parsed)) options = parsed.map(x => String(x ?? '').trim()).filter(Boolean);
      } catch {}
      return {
        id: r.id,
        key: r.key,
        label: r.label,
        field_type: r.field_type === 'select' ? 'select' : 'text',
        options,
        rule: ['required', 'optional', 'closed'].includes(r.rule) ? r.rule : 'optional',
        category: r.category === 'checkin' ? 'checkin' : 'import',
        is_builtin: !!r.is_builtin,
        sort_order: Number(r.sort_order) || 0,
        updated_at: r.updated_at || '',
      };
    });
  } catch {
    return [];
  }
}

function computeStudentFeeFlags(stu, feeMap) {
  const fm = feeMap || {};
  const lodging = String((stu && stu.lodging) || '').trim();
  const lodging_exempt = lodging === '走读';
  const tuitionRow = fm['学费'] || null;
  const lodgingRow = fm['住宿费'] || null;
  const tuition_paid = !!(tuitionRow && Number(tuitionRow.paid) === 1);
  const lodging_paid = lodging_exempt ? true : !!(lodgingRow && Number(lodgingRow.paid) === 1);
  const arrears_tuition = !tuition_paid;
  const arrears_lodging = !lodging_exempt && !lodging_paid;
  const otherUnpaidItems = [];
  for (const [item, row] of Object.entries(fm)) {
    if (item === '学费' || item === '住宿费') continue;
    if (row && Number(row.amount) > 0 && Number(row.paid) === 0) {
      otherUnpaidItems.push(item);
    }
  }
  const arrears_other = otherUnpaidItems.length > 0;
  const arrears_tags = [];
  if (arrears_tuition) arrears_tags.push('欠学费');
  if (arrears_lodging) arrears_tags.push('欠住宿费');
  for (const it of otherUnpaidItems) arrears_tags.push(`欠${it}`);
  const is_arrears = arrears_tuition || arrears_lodging || arrears_other;
  const fee_ok = tuition_paid && lodging_paid && !arrears_other;
  return {
    tuition_paid,
    lodging_exempt,
    lodging_paid,
    arrears_tuition,
    arrears_lodging,
    arrears_other,
    is_arrears,
    arrears_tags,
    fee_ok,
  };
}

function getStudentFeeFlags(q, stu, feeMapOverride = null) {
  let stuObj = stu;
  if (typeof stu === 'number' || typeof stu === 'string') {
    const sid = intId(stu);
    stuObj = sid ? q.one('SELECT id, lodging, lodging_fee_target, face_audit FROM students WHERE id=?', sid) : null;
  }
  if (!stuObj || !stuObj.id) {
    return computeStudentFeeFlags(stuObj || {}, feeMapOverride || {});
  }
  let fm = feeMapOverride;
  if (!fm) {
    fm = {};
    for (const r of q.all('SELECT item, amount, paid, method, at, by FROM fee_state WHERE student_id=?', stuObj.id)) {
      fm[r.item] = r;
    }
  }
  return computeStudentFeeFlags(stuObj, fm);
}

function assertTuitionPaidOrOverride(q, c, stu, actionLabel = '办理报到') {
  const settings = getSettings(q);
  if (settings.tuition_gate_checkin !== '1' || settings.fee_gate_strict !== '1') {
    return { overridden: false, reason: '' };
  }
  const flags = getStudentFeeFlags(q, stu);
  if (flags.tuition_paid) return { overridden: false, reason: '' };
  if (c && c.body && c.body.override_fee) {
    if (!c.user._system && !(Array.isArray(c.user.perms) && c.user.perms.includes('fee.override'))) {
      throw new ApiError(403, '缺少「未缴特批放行」权限');
    }
    const reason = String(c.body.override_reason || '').trim().slice(0, 120);
    if (!reason) throw new ApiError(400, '特批放行必须填写特批原因');
    q.run(
      'INSERT INTO audit(at,user,action,target,detail) VALUES(?,?,?,?,?)',
      now(),
      String((c.user && c.user.username) || ''),
      '学费未缴特批',
      String((stu && stu.id) || ''),
      `${actionLabel}：${reason}`
    );
    return { overridden: true, reason };
  }
  throw new ApiError(400, '学费未交清，请提示学生先去财务交费（不能办理报到）', 'TUITION_UNPAID');
}

function assertLodgingPaidOrOverride(q, c, stu, actionLabel = '分配宿舍') {
  const lodging = String((stu && stu.lodging) || '').trim();
  if (lodging === '走读') {
    throw new ApiError(400, '该学员为走读生，无需分配宿舍', 'WALKIN_NO_DORM');
  }
  const settings = getSettings(q);
  if (settings.fee_gate_strict !== '1') return { overridden: false, reason: '' };
  const flags = getStudentFeeFlags(q, stu);
  if (flags.lodging_paid) return { overridden: false, reason: '' };
  if (c && c.body && c.body.override_fee) {
    if (!c.user._system && !(Array.isArray(c.user.perms) && c.user.perms.includes('fee.override'))) {
      throw new ApiError(403, '缺少「未缴特批放行」权限');
    }
    const reason = String(c.body.override_reason || '').trim().slice(0, 120);
    if (!reason) throw new ApiError(400, '特批放行必须填写特批原因');
    q.run(
      'INSERT INTO audit(at,user,action,target,detail) VALUES(?,?,?,?,?)',
      now(),
      String((c.user && c.user.username) || ''),
      '住宿费未缴特批',
      String((stu && stu.id) || ''),
      `${actionLabel}：${reason}`
    );
    return { overridden: true, reason };
  }
  throw new ApiError(400, '该住宿生尚未交清住宿费，请提示先去财务交费（不能操作分宿舍）', 'LODGING_FEE_UNPAID');
}

const CN_CLS_DIGIT = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10 };
function generateReportNo(q, stu) {
  const existing = String((stu && stu.report_no) || '').trim();
  if (existing) return existing;
  const clsName = String((stu && stu.class_name) || '').trim();
  let prefix = '';
  if (clsName) {
    const clsRow = q.one('SELECT class_code FROM classes WHERE name=?', clsName);
    if (clsRow && String(clsRow.class_code || '').trim()) {
      prefix = String(clsRow.class_code).trim().slice(0, 20);
    } else {
      const m = clsName.match(/(\d+)/);
      if (m) {
        prefix = m[1].length >= 2 ? m[1] : m[1].padStart(2, '0');
      } else {
        const cm = clsName.match(/([一二三四五六七八九十])/);
        prefix = cm ? String(CN_CLS_DIGIT[cm[1]]).padStart(2, '0') : '00';
      }
    }
  } else {
    prefix = '00';
  }
  const nameStr = String((stu && stu.name) || '').trim();
  const surname = nameStr ? Array.from(nameStr)[0] : '';
  const esc = escapeLike(prefix);
  const rows = q.all("SELECT report_no FROM students WHERE report_no LIKE ? ESCAPE '\\'", `${esc}%`);
  let maxSeq = 0;
  for (const r of rows) {
    const rn = String(r.report_no || '');
    if (!rn.startsWith(prefix)) continue;
    const rest = rn.slice(prefix.length);
    const m = rest.match(/^(\d{3})(?!\d)/);
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n > maxSeq) maxSeq = n;
    }
  }
  const baseSeq = maxSeq + 1;
  for (let i = 0; i < 10000; i++) {
    const seqStr = String(baseSeq + i).padStart(3, '0');
    const cand = `${prefix}${seqStr}${surname}`;
    const dup = q.one('SELECT 1 AS x FROM students WHERE report_no=? LIMIT 1', cand);
    if (!dup) return cand;
  }
  return `${prefix}${String(Date.now()).slice(-4)}${surname}`;
}

function assertFeePaidOrOverride(q, c, stu, actionLabel = '办理此业务') {
  if (getSettings(q).fee_gate_strict !== '1') return { overridden: false, reason: '' };
  if (feeAllPaid(q, stu)) return { overridden: false, reason: '' };
  if (c.body && c.body.override_fee) {
    if (!c.user._system && !(Array.isArray(c.user.perms) && c.user.perms.includes('fee.override'))) {
      throw new ApiError(403, '缺少「未缴特批放行」权限');
    }
    const reason = String(c.body.override_reason || '').trim().slice(0, 120);
    if (!reason) throw new ApiError(400, '特批放行必须填写特批原因');
    return { overridden: true, reason };
  }
  throw new ApiError(400, `该生尚未交清必缴费用（学费/住宿费等），请先交清后再办理${actionLabel}`);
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

function feeOkSql(alias = 's') {
  const p = alias ? `${alias}.` : '';
  return `(EXISTS (SELECT 1 FROM fee_state fs WHERE fs.student_id=${p}id AND fs.item='学费' AND fs.paid=1) AND (${p}lodging='走读' OR EXISTS (SELECT 1 FROM fee_state fs WHERE fs.student_id=${p}id AND fs.item='住宿费' AND fs.paid=1)) AND NOT EXISTS (SELECT 1 FROM fee_state fs WHERE fs.student_id=${p}id AND fs.item NOT IN ('学费','住宿费') AND fs.amount > 0 AND fs.paid = 0))`;
}

function feeAllPaid(q, studentId) {
  return getStudentFeeFlags(q, studentId).fee_ok;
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
  parseShDateTime,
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
  parseBuildingEntry,
  scopeIsSubset,
  deriveAllowedCampuses,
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
  feeOkSql,
  feeAllPaid,
  normRoomType,
  DEFAULT_LODGING_STANDARDS,
  parseStayDaysVal,
  parseRoomTypeAndDays,
  inferBedsFromRoomType,
  parseLodgingStandards,
  getLodgingStandards,
  formatLodgingTag,
  resolveLodgingInfo,
  parseExtraJson,
  cleanExtraObject,
  getStudentFields,
  computeStudentFeeFlags,
  getStudentFeeFlags,
  assertTuitionPaidOrOverride,
  assertLodgingPaidOrOverride,
  generateReportNo,
  assertFeePaidOrOverride,
  normalizeBedNames,
  pickMinFreeBed,
  isStrictStock,
  isLowStock,
  assertSameCampus,
  adjustStock,
};
