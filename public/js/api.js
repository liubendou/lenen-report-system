// 请求层、会话状态、SSE 实时同步、路由参数与公共格式化工具

export const state = {
  me: null,
  version: '',
  settings: {
    org_name: '乐恩教育',
    camp_name: '办公系统',
    late_time: '',
    print_paper: 'a4',
    print_footer: '请妥善保管本回执，凭此办理入住与核对。',
    backup_keep: '30',
    checkin_auto_next: '0',
    strict_stock: '0',
    fee_gate_strict: '1',
  },
  badges: {},
  sseStatus: 'off', // off | connecting | on | err
  cleanup: null,
  onNavigate: null,
  onUnauthorized: null,
  onSseStatus: null,
  onBadges: null,
  onBranding: null,
  onUserUpdated: null,
  openStudentDrawer: null,
  openDormDrawer: null,
  refreshBadges: null,
  photoBust: new Map(), // sid -> counter
};

/* ---- 安全存储封装（兼容隐私模式 / 禁 Storage 环境） ---- */
export function safeGet(key, fallback = '') {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v;
  } catch {
    return fallback;
  }
}

export function safeSet(key, val) {
  try {
    localStorage.setItem(key, String(val));
    return true;
  } catch {
    return false;
  }
}

export function safeRemove(key) {
  try {
    localStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

export function safeSessionGet(key, fallback = '') {
  try {
    const v = sessionStorage.getItem(key);
    return v === null ? fallback : v;
  } catch {
    return fallback;
  }
}

export function safeSessionSet(key, val) {
  try {
    sessionStorage.setItem(key, String(val));
    return true;
  } catch {
    return false;
  }
}

export function safeSessionRemove(key) {
  try {
    sessionStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

/* ---- 最近访问学生记录（供 Ctrl/⌘+K 命令面板快速直达） ---- */
const RECENT_STU_KEY = 'lenen-recent-students';
const RECENT_STU_MAX = 5;

export function getRecentStudents() {
  try {
    const raw = safeGet(RECENT_STU_KEY, '');
    if (!raw) return [];
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter(x => x && Number(x.id) > 0 && x.name)
      .slice(0, RECENT_STU_MAX);
  } catch {
    return [];
  }
}

export function recordRecentStudent(stu) {
  if (!stu || !Number(stu.id) || !stu.name) return;
  const entry = {
    id: Number(stu.id),
    name: String(stu.name),
    class_name: String(stu.class_name || ''),
    campus: String(stu.campus || ''),
    status: String(stu.status || ''),
  };
  const next = [entry, ...getRecentStudents().filter(x => Number(x.id) !== entry.id)].slice(0, RECENT_STU_MAX);
  try {
    safeSet(RECENT_STU_KEY, JSON.stringify(next));
  } catch {}
}

export function clearRecentStudents() {
  try {
    safeRemove(RECENT_STU_KEY);
  } catch {}
}

export function closeAllOverlays() {
  try {
    document.querySelectorAll('dialog.modal').forEach((d) => {
      try { if (d.open) d.close(); } catch {}
      try { d.remove(); } catch {}
    });
    document.querySelectorAll('.modal-bg, .drawer-bg, .img-lightbox, .cmd-bg').forEach((n) => {
      try { n.remove(); } catch {}
    });
    const dh = document.getElementById('drawer-host');
    if (dh) {
      dh.classList.remove('on');
      dh.setAttribute('aria-hidden', 'true');
      dh.replaceChildren();
    }
    if (document.body) document.body.style.overflow = '';
  } catch {}
}

function handleUnauthorized() {
  closeAllOverlays();
  if (state.onUnauthorized) state.onUnauthorized();
  else location.reload();
}

export const has = (p) => {
  if (!state.me || !Array.isArray(state.me.perms)) return false;
  if (Array.isArray(p)) return p.some(k => state.me.perms.includes(k));
  return state.me.perms.includes(p);
};

let inflight = 0;
export function loadbar(on) {
  inflight = Math.max(0, inflight + (on ? 1 : -1));
  const b = document.getElementById('loadbar');
  if (b) b.classList.toggle('on', inflight > 0);
}

export async function api(path, body, method, opts = {}) {
  const opt = { method: method || (body !== undefined ? 'POST' : 'GET'), headers: {} };
  if (body !== undefined) {
    opt.headers['Content-Type'] = 'application/json';
    opt.body = JSON.stringify(body);
  }
  const silent = !!opts.silent;
  if (!silent) loadbar(true);
  let r;
  try {
    r = await fetch(path, opt);
  } catch {
    if (!silent) loadbar(false);
    throw new Error('网络连接失败，请检查服务器状态后重试');
  }
  if (!silent) loadbar(false);

  const ct = r.headers.get('content-type') || '';
  if (ct.includes('json')) {
    const j = await r.json();
    if (!r.ok) {
      if (r.status === 401 && state.me) {
        handleUnauthorized();
        return new Promise(() => {});
      }
      const err = new Error(j.error || ('请求失败（HTTP ' + r.status + '）'));
      err.status = r.status;
      err.data = j;
      if (j.code) err.code = j.code;
      if (j.student_room_type !== undefined) err.student_room_type = j.student_room_type;
      if (j.dorm_room_type !== undefined) err.dorm_room_type = j.dorm_room_type;
      throw err;
    }
    if (opt.method !== 'GET') markSelfMutation();
    return j;
  }
  if (!r.ok) {
    if (r.status === 401 && state.me) {
      handleUnauthorized();
      return new Promise(() => {});
    }
    const err = new Error('请求失败（HTTP ' + r.status + '）');
    err.status = r.status;
    throw err;
  }
  if (opt.method !== 'GET') markSelfMutation();
  return r;
}

export async function downloadFile(path, fallbackName) {
  loadbar(true);
  let r;
  try {
    r = await fetch(path);
  } catch {
    loadbar(false);
    throw new Error('网络异常，无法下载文件');
  }
  loadbar(false);
  if (!r.ok) {
    if (r.status === 401 && state.me) {
      handleUnauthorized();
      return new Promise(() => {});
    }
    const ct = r.headers.get('content-type') || '';
    if (ct.includes('json')) {
      const j = await r.json().catch(() => ({}));
      throw new Error(j.error || ('导出失败（HTTP ' + r.status + '）'));
    }
    if (r.status === 403) throw new Error('没有导出权限，请联系校长分配');
    throw new Error('导出失败（HTTP ' + r.status + '）');
  }
  const blob = await r.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fallbackName || 'export.xlsx';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/* 客户端导出 CSV（用于导出导入错误行等无需二次往返的场景） */
export function downloadCsvRows(rows, filename) {
  const esc = (c) => {
    let s = String(c ?? '');
    if (/^[\s\t\r]*[=+\-@\t\r]/.test(s) && !/^-\d+(\.\d+)?$/.test(s)) s = "'" + s;
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const text = '\uFEFF' + rows.map(r => r.map(esc).join(',')).join('\r\n');
  const blob = new Blob([text], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename || 'export.csv';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export function readFileB64(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => {
      const res = String(r.result || '');
      const idx = res.indexOf(',');
      resolve(idx >= 0 ? res.slice(idx + 1) : res);
    };
    r.onerror = () => reject(new Error('读取文件失败，请重试'));
    r.readAsDataURL(file);
  });
}

/* ---- SSE 实时同步（带防抖合并 + 自身写回声静默防二次请求 + 后台标签页暂停刷新） ---- */
let es = null;
const listeners = new Set(); // { domains: Set|null, fn, allowSelf: boolean }
let pendingDomains = new Set();
let pendingSelfDomains = new Set();
let flushTimer = null;
let lastSelfWriteAt = 0;

export function markSelfMutation() {
  lastSelfWriteAt = Date.now();
}

function setSseStatus(st) {
  state.sseStatus = st;
  if (state.onSseStatus) state.onSseStatus(st);
}

function dispatchChanges() {
  flushTimer = null;
  if (!pendingDomains.size && !pendingSelfDomains.size) return;
  if (document.hidden) return; // 等切回前台再统一刷新，省带宽
  const remoteDomains = [...pendingDomains];
  const selfDomains = [...pendingSelfDomains];
  pendingDomains.clear();
  pendingSelfDomains.clear();

  const allDomains = [...new Set([...remoteDomains, ...selfDomains])];
  if (allDomains.includes('students') || allDomains.includes('classes') || allDomains.includes('campuses')) {
    invalidateMetaCache('classes');
    invalidateMetaCache('campuses');
  }
  if (allDomains.includes('settings')) invalidateMetaCache();
  if (state.refreshBadges) state.refreshBadges();

  for (const l of [...listeners]) {
    const activeSet = l.allowSelf ? allDomains : remoteDomains;
    if (!activeSet.length) continue;
    if (!l.domains || activeSet.some(d => l.domains.has(d))) {
      try { l.fn(activeSet); } catch {}
    }
  }
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && (pendingDomains.size || pendingSelfDomains.size)) dispatchChanges();
});

export function onDataChange(domains, fn, opts = {}) {
  const entry = {
    domains: domains ? new Set(Array.isArray(domains) ? domains : String(domains).split(',').map(x => x.trim()).filter(Boolean)) : null,
    fn,
    allowSelf: Boolean(opts && opts.allowSelf),
  };
  listeners.add(entry);
  return () => listeners.delete(entry);
}

export function notifyLocalChange(domains) {
  const list = Array.isArray(domains) ? domains : String(domains || '').split(',');
  for (const d of list) {
    const s = String(d || '').trim();
    if (s) pendingDomains.add(s);
  }
  if (state.refreshBadges) state.refreshBadges();
}

export function connectEvents() {
  disconnectEvents();
  if (!state.me || state.me.must_change || typeof EventSource === 'undefined') return;
  setSseStatus('connecting');
  try {
    es = new EventSource('/api/events');
    es.addEventListener('hello', () => setSseStatus('on'));
    es.onopen = () => setSseStatus('on');
    es.addEventListener('change', (ev) => {
      try {
        const d = JSON.parse(ev.data || '{}');
        if (Array.isArray(d.domains)) {
          const isSelfEcho = (Date.now() - lastSelfWriteAt) < 1500;
          const bucket = isSelfEcho ? pendingSelfDomains : pendingDomains;
          for (const x of d.domains) bucket.add(x);
          clearTimeout(flushTimer);
          flushTimer = setTimeout(dispatchChanges, isSelfEcho && !pendingDomains.size ? 180 : 900);
        }
      } catch {}
    });
    es.onerror = () => {
      if (!es) return;
      if (es.readyState === EventSource.CLOSED) setSseStatus('err');
      else setSseStatus('connecting');
    };
  } catch {
    setSseStatus('err');
  }
}

export function disconnectEvents() {
  clearTimeout(flushTimer);
  flushTimer = null;
  pendingDomains.clear();
  if (es) {
    try { es.close(); } catch {}
    es = null;
  }
  setSseStatus('off');
}

/* ---- 元数据短缓存（班级/校区/收费方案） ---- */
const metaCache = {
  classes: null, classItems: null, classesAt: 0,
  campuses: null, campusItems: null, campusesAt: 0,
  presets: null, presetsAt: 0,
};
export function invalidateMetaCache(key) {
  if (!key || key === 'classes') { metaCache.classes = null; metaCache.classItems = null; metaCache.classesAt = 0; }
  if (!key || key === 'campuses') { metaCache.campuses = null; metaCache.campusItems = null; metaCache.campusesAt = 0; }
  if (!key || key === 'presets') { metaCache.presets = null; metaCache.presetsAt = 0; }
}
async function fetchClassesMeta(force = false) {
  if (!force && metaCache.classes && metaCache.classItems && Date.now() - metaCache.classesAt < 15_000) return;
  const j = await api('/api/classes', undefined, 'GET', { silent: true });
  metaCache.classes = j.classes || [];
  metaCache.classItems = Array.isArray(j.items) ? j.items : [];
  metaCache.classesAt = Date.now();
}
async function fetchCampusesMeta(force = false) {
  if (!force && metaCache.campuses && metaCache.campusItems && Date.now() - metaCache.campusesAt < 15_000) return;
  const j = await api('/api/campuses', undefined, 'GET', { silent: true });
  metaCache.campuses = j.campuses || [];
  metaCache.campusItems = Array.isArray(j.items) ? j.items : [];
  metaCache.campusesAt = Date.now();
}
export async function getClasses(force = false) {
  await fetchClassesMeta(force);
  return metaCache.classes;
}
export async function getClassItems(force = false) {
  await fetchClassesMeta(force);
  return metaCache.classItems;
}
export async function getCampuses(force = false) {
  await fetchCampusesMeta(force);
  return metaCache.campuses;
}
export async function getCampusItems(force = false) {
  await fetchCampusesMeta(force);
  return metaCache.campusItems;
}
export async function getFeePresets(force = false) {
  if (!force && metaCache.presets && Date.now() - metaCache.presetsAt < 15_000) return metaCache.presets;
  if (!has(['fee.record', 'fee.edit', 'student.view'])) return [];
  const j = await api('/api/fee-presets', undefined, 'GET', { silent: true });
  metaCache.presets = j.presets || [];
  metaCache.presetsAt = Date.now();
  return metaCache.presets;
}

export function applySettings(s) {
  if (!s || typeof s !== 'object') return;
  state.settings = { ...state.settings, ...s };
  const title = `${state.settings.org_name || '乐恩教育'}${state.settings.camp_name ? ' · ' + state.settings.camp_name : ''}`;
  document.title = title;
  if (state.onBranding) state.onBranding(state.settings);
}

/* ---- 照片缓存版本 ---- */
export function bumpPhoto(sid) {
  state.photoBust.set(Number(sid), (state.photoBust.get(Number(sid)) || 0) + 1);
}
export function photoUrl(sid, ver) {
  const b = state.photoBust.get(Number(sid)) || 0;
  const tag = ver ? `${ver}-${b}` : String(b || '1');
  return `/api/photo?sid=${encodeURIComponent(sid)}&t=${encodeURIComponent(tag)}`;
}

/* ---- 格式化工具 ---- */
export function fmtDT(iso) {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' });
  } catch {
    return String(iso);
  }
}

export function fmtTime(iso) {
  return fmtDT(iso).slice(11, 19);
}

export function todaySh(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86_400_000);
  return d.toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
}

export function idmask(s) {
  const str = String(s || '');
  return str.length === 18 ? str.slice(0, 4) + '**********' + str.slice(14) : str;
}

export function fmtMoney(n) {
  const v = Number(n) || 0;
  return '¥' + v.toLocaleString('zh-CN', { minimumFractionDigits: v % 1 === 0 ? 0 : 2, maximumFractionDigits: 2 });
}

export function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  if (v < 1024 * 1024 * 1024) return `${(v / 1048576).toFixed(2)} MB`;
  return `${(v / 1073741824).toFixed(2)} GB`;
}

export function fmtUptime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d} 天 ${h} 小时`;
  if (h > 0) return `${h} 小时 ${m} 分钟`;
  return `${m} 分钟 ${s % 60} 秒`;
}

export function isFeeGateStrict() {
  return String(state.settings && state.settings.fee_gate_strict) !== '0';
}

export function formatScopeSummary(scope, dormLookup = null) {
  if (!scope || scope.type === 'all') return '所有校区 · 全部班级与宿舍';
  if (scope.type === 'classes') {
    const cls = Array.isArray(scope.classes) ? scope.classes.filter(Boolean) : [];
    return cls.length ? `不限校区 · 班级：${cls.join('、')}` : '不限校区 · 仅未分班学员';
  }
  const campuses = Array.isArray(scope.campuses) ? scope.campuses.filter(Boolean) : [];
  const classes = Array.isArray(scope.classes) ? scope.classes.filter(Boolean) : [];
  const buildings = Array.isArray(scope.buildings) ? scope.buildings.filter(Boolean) : [];
  const dorms = Array.isArray(scope.dorms) ? scope.dorms.filter(Boolean) : [];
  if (!campuses.length && !classes.length && !buildings.length && !dorms.length) {
    return '所有校区 · 全部班级与宿舍';
  }
  const parts = [];
  parts.push(campuses.length ? `校区：${campuses.join('、')}` : '所有校区');
  if (classes.length) parts.push(`班级：${classes.join('、')}`);
  const dormParts = [];
  if (buildings.length) {
    dormParts.push(...buildings.map(b => {
      const s = String(b || '');
      const sep = s.indexOf('||');
      if (sep < 0) return s;
      const cp = s.slice(0, sep);
      const bld = s.slice(sep + 2);
      return cp ? `${cp} · ${bld}` : bld;
    }));
  }
  if (dorms.length) {
    let roomLabels = [];
    if (dormLookup instanceof Map) {
      roomLabels = dorms.map(id => dormLookup.get(Number(id)) || `宿舍#${id}`);
    } else if (Array.isArray(dormLookup)) {
      const byId = new Map(dormLookup.map(d => [Number(d.id), `${d.building}${d.room}`]));
      roomLabels = dorms.map(id => byId.get(Number(id)) || `宿舍#${id}`);
    } else {
      roomLabels = [`${dorms.length} 间指定宿舍`];
    }
    dormParts.push(...roomLabels);
  }
  if (dormParts.length) parts.push(`宿舍：${dormParts.join('、')}`);
  if (!classes.length && !dormParts.length) parts.push('全部班级与宿舍');
  return parts.join(' · ');
}

export function statusTone(st) {
  return {
    '已导入': 'neutral',
    '报到中': 'warn',
    '在训': 'info',
    '请假中': 'warn',
    '离校办理中': 'warn',
    '已离校': 'ok',
  }[st] || 'neutral';
}

/* ---- URL Hash 路由与查询参数 ---- */
export function getHashParams() {
  const raw = location.hash || '';
  const idx = raw.indexOf('?');
  return new URLSearchParams(idx >= 0 ? raw.slice(idx + 1) : '');
}

const HUB_CTX_KEYS = {
  '#campus-hub': {
    keep: ['tab', 'sub', 'campus'],
    validTabs: new Set(['campuses', 'dorm', 'classrooms', 'supplies', 'books']),
  },
  '#class-hub': {
    keep: ['tab', 'campus', 'class_name'],
    validTabs: new Set(['classes', 'seats', 'attendance', 'patrol']),
  },
};

export function setHashParams(obj) {
  const raw = location.hash || '#dash';
  const base = raw.split('?')[0] || '#dash';
  const qs = new URLSearchParams();
  const hubCfg = HUB_CTX_KEYS[base];
  if (hubCfg) {
    const cur = getHashParams();
    for (const ck of hubCfg.keep) {
      const cv = cur.get(ck);
      if (cv) qs.set(ck, cv);
    }
  }
  for (const [k, v] of Object.entries(obj || {})) {
    if (hubCfg && k === 'tab') {
      if (v && hubCfg.validTabs.has(String(v))) qs.set('tab', String(v));
      continue;
    }
    if (hubCfg && hubCfg.keep.includes(k)) {
      if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
      continue;
    }
    if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
  }
  const next = qs.toString() ? `${base}?${qs.toString()}` : base;
  if (location.hash !== next) history.replaceState(null, '', next);
}

export function navigate(hash, params) {
  const base = (hash.startsWith('#') ? hash : '#' + hash).split('?')[0];
  let target = hash.startsWith('#') ? hash : '#' + hash;
  if (params && typeof params === 'object') {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    }
    target = qs.toString() ? `${base}?${qs.toString()}` : base;
  }
  if (location.hash === target) {
    if (state.onNavigate) state.onNavigate(true);
  } else {
    location.hash = target;
  }
}
