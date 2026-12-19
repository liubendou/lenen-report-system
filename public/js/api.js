// 请求层、会话状态与公共格式化工具

export const state = {
  me: null,
  version: '',
  cleanup: null,
  onNavigate: null,
  onUnauthorized: null,
};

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

export async function api(path, body, method) {
  const opt = { method: method || (body !== undefined ? 'POST' : 'GET'), headers: {} };
  if (body !== undefined) {
    opt.headers['Content-Type'] = 'application/json';
    opt.body = JSON.stringify(body);
  }
  loadbar(true);
  let r;
  try {
    r = await fetch(path, opt);
  } catch {
    loadbar(false);
    throw new Error('网络连接失败，请检查服务器状态后重试');
  }
  loadbar(false);

  const ct = r.headers.get('content-type') || '';
  if (ct.includes('json')) {
    const j = await r.json();
    if (!r.ok) {
      if (r.status === 401 && state.me) {
        if (state.onUnauthorized) state.onUnauthorized();
        else location.reload();
        return new Promise(() => {});
      }
      throw new Error(j.error || ('请求失败（HTTP ' + r.status + '）'));
    }
    return j;
  }
  if (!r.ok) {
    if (r.status === 401 && state.me) { location.reload(); return new Promise(() => {}); }
    throw new Error('请求失败（HTTP ' + r.status + '）');
  }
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
    if (r.status === 401 && state.me) { location.reload(); return; }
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
  a.download = fallbackName || 'export.csv';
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

export function todaySh() {
  return new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
}

export function idmask(s) {
  const str = String(s || '');
  return str.length === 18 ? str.slice(0, 4) + '**********' + str.slice(14) : str;
}

export function fmtMoney(n) {
  const v = Number(n) || 0;
  return '¥' + v.toLocaleString('zh-CN', { minimumFractionDigits: v % 1 === 0 ? 0 : 2, maximumFractionDigits: 2 });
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

export function navigate(hash) {
  const target = hash.startsWith('#') ? hash : '#' + hash;
  if (location.hash === target) {
    if (state.onNavigate) state.onNavigate();
  } else {
    location.hash = target;
  }
}
