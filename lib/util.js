'use strict';
// 路由公共工具：错误、时区时间、校验、数据范围过滤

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
  if (n > 1e8) throw new ApiError(400, `${label}超出允许上限`);
  return Math.round(Math.max(0, n) * 100) / 100;
}

function escapeLike(s) {
  return String(s).replace(/[\\%_]/g, ch => '\\' + ch);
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
  throw new ApiError(400, '数据范围类型无效');
}

function inScope(user, className) {
  const sc = scopeOf(user);
  if (sc.type === 'all') return true;
  if (!className) return true; // 未分班学生全员可见（便于前后台分班）
  return Array.isArray(sc.classes) && sc.classes.includes(className);
}

function scopeSql(user, col = 'class_name') {
  const sc = scopeOf(user);
  if (sc.type !== 'classes') return { clause: '', args: [] };
  const classes = Array.isArray(sc.classes) ? sc.classes : [];
  if (!classes.length) return { clause: `(${col} = '' OR ${col} IS NULL)`, args: [] };
  const ph = classes.map(() => '?').join(',');
  return { clause: `(${col} IN (${ph}) OR ${col} = '' OR ${col} IS NULL)`, args: classes };
}

function assertStudentInScope(user, stu) {
  if (!stu) throw new ApiError(404, '找不到该学生');
  if (!inScope(user, stu.class_name)) throw new ApiError(403, '该学生不在你的数据范围内');
}

function getStudentScoped(q, c, id) {
  const n = intId(id);
  if (!n) throw new ApiError(404, '找不到该学生');
  const s = q.one('SELECT * FROM students WHERE id=?', n);
  assertStudentInScope(c.user, s);
  return s;
}

function feeAllPaid(q, studentId) {
  const rows = q.all('SELECT item, paid FROM fee_state WHERE student_id=?', studentId);
  const map = new Map(rows.map(r => [r.item, r.paid]));
  for (const it of ['报名费', '住宿费', '书费', '学费']) {
    if (map.get(it) !== 1) return false;
  }
  return true; // 押金不强制，四项必缴齐才可自动分宿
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
  scopeOf,
  sanitizeScope,
  inScope,
  scopeSql,
  assertStudentInScope,
  getStudentScoped,
  feeAllPaid,
};
