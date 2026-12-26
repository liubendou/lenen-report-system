// 通用可访问 UI 组件原语（Basecoat 语义类 + 原生 HTML + Anime.js / AutoAnimate）
import { icon } from './icons.js';
import { api, state, has, navigate, getRecentStudents, closeAllOverlays } from './api.js';
export { closeAllOverlays };
import { autoList, popIn, shake } from './fx.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

let autoFieldSeq = 0;

export function el(tag, attrs, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k === 'checked' || k === 'selected' || k === 'disabled' || k === 'autofocus' || k === 'readOnly') n[k] = !!v;
    else if (k === 'value') n.value = String(v);
    else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? '' : String(v));
  }
  if ((tag === 'input' || tag === 'select' || tag === 'textarea') && !n.id && !n.getAttribute('name')) {
    const tp = String(n.getAttribute('type') || '').toLowerCase();
    if (tp !== 'radio' && tp !== 'file' && tp !== 'hidden') {
      n.setAttribute('name', `f_${++autoFieldSeq}`);
    }
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid === null || kid === undefined || kid === false) continue;
    n.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return n;
}

export function svgEl(tag, attrs, ...kids) {
  const n = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v !== undefined && v !== null) n.setAttribute(k, String(v));
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid === null || kid === undefined) continue;
    n.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return n;
}

export function btn(label, opts = {}) {
  const { variant, size, iconName, type = 'button', onClick, title, ariaLabel, disabled, className } = opts;
  const attrs = {
    type,
    class: className ? `btn ${className}` : 'btn',
    disabled,
    title,
    'aria-label': ariaLabel,
    onclick: onClick,
  };
  if (variant) attrs['data-variant'] = variant;
  if (size) attrs['data-size'] = size;
  return el('button', attrs, iconName ? icon(iconName, 16) : null, label ? el('span', {}, label) : null);
}

export function pill(text, tone = 'neutral') {
  return el('span', { class: 'pill', 'data-tone': tone }, text);
}

export function pageHeader(title, desc, right) {
  return el('header', { class: 'page-head' },
    el('div', {}, el('h1', {}, title), desc ? el('p', {}, desc) : null),
    right ? el('div', { class: 'row no-print' }, right) : null
  );
}

export function emptyState(iconName, title, desc, action) {
  return el('div', { class: 'empty-box', role: 'status' },
    icon(iconName || 'info', 28),
    el('strong', {}, title),
    desc ? el('p', {}, desc) : null,
    action || null
  );
}

export function skeletonRows(count = 4) {
  return el('div', { class: 'stack-sm', role: 'status', 'aria-busy': 'true', 'aria-label': '正在加载数据' },
    ...Array.from({ length: count }, () => el('div', { class: 'skel' }))
  );
}

/* ---- 通知栈（Sonner 风格） ---- */
let toastInit = false;
export function toast(msg, typeOrBad = 'info', opts = {}) {
  const type = typeof typeOrBad === 'boolean' ? (typeOrBad ? 'err' : 'ok') : typeOrBad;
  const region = document.getElementById('toast-region');
  if (!region) return;
  if (!toastInit) {
    toastInit = true;
    autoList(region, 170);
    if ('popover' in HTMLElement.prototype && !region.hasAttribute('popover')) {
      try { region.setAttribute('popover', 'manual'); } catch {}
    }
  }

  const icoName = { ok: 'check-circle', err: 'alert-circle', warn: 'alert-triangle', info: 'info' }[type] || 'info';
  const duration = opts.duration || (type === 'err' ? 5200 : 3000);
  let timer = null;
  const close = () => {
    clearTimeout(timer);
    item.remove();
    if (!region.children.length && typeof region.hidePopover === 'function') {
      try { region.hidePopover(); } catch {}
    }
  };

  const item = el('div', {
    class: 'toast-item',
    'data-type': type,
    role: type === 'err' ? 'alert' : 'status',
    onmouseenter: () => clearTimeout(timer),
    onmouseleave: () => { timer = setTimeout(close, 1600); },
  },
    el('span', { class: 'toast-ico' }, icon(icoName, 17)),
    el('div', { class: 'toast-msg' }, msg),
    opts.actionLabel ? btn(opts.actionLabel, { size: 'sm', variant: 'outline', onClick: () => { opts.onAction && opts.onAction(); close(); } }) : null,
    el('button', { type: 'button', class: 'chip-del', 'aria-label': '关闭通知', onclick: close }, icon('x', 14))
  );
  region.appendChild(item);
  while (region.children.length > 5) region.firstElementChild.remove();
  if (typeof region.showPopover === 'function') {
    try {
      if (region.matches(':popover-open')) region.hidePopover();
      region.showPopover();
    } catch {}
  }
  timer = setTimeout(close, duration);
}

/* ---- 原生模态框 ---- */
export function openDialog({ title, description, content, actions = [], size, hideHeader = false }) {
  const prevFocus = document.activeElement;
  const dlg = el('dialog', { class: 'modal', 'data-size': size || '' });

  const close = (val) => {
    if (!dlg.open) return;
    dlg.close();
    dlg.remove();
    if (prevFocus && typeof prevFocus.focus === 'function') {
      try { prevFocus.focus(); } catch {}
    }
    if (resolver) resolver(val);
  };

  let resolver = null;
  const promise = new Promise(r => { resolver = r; });

  if (!hideHeader) {
    dlg.append(el('div', { class: 'modal-head' },
      el('div', {}, el('h2', {}, title || ''), description ? el('p', {}, description) : null),
      el('button', { type: 'button', class: 'btn', 'data-variant': 'ghost', 'data-size': 'icon-sm', 'aria-label': '关闭窗口', onclick: () => close(null) }, icon('x', 16))
    ));
  }
  if (content) dlg.append(el('div', { class: hideHeader ? '' : 'modal-body' }, content));
  if (actions.length) {
    dlg.append(el('div', { class: 'modal-foot' },
      ...actions.map(a => btn(a.label, {
        variant: a.variant || 'outline',
        iconName: a.iconName,
        onClick: async (e) => {
          if (a.onClick) {
            const keep = await a.onClick({ close, dlg, event: e });
            if (keep === false) return;
          }
          close(a.value !== undefined ? a.value : true);
        },
      }))
    ));
  }

  dlg.addEventListener('cancel', (e) => { e.preventDefault(); close(null); });
  dlg.addEventListener('click', (e) => { if (e.target === dlg) close(null); });
  document.body.appendChild(dlg);
  dlg.showModal();
  popIn(dlg);
  return { dlg, close, promise };
}

export async function askConfirm(title, text, opts = {}) {
  const { promise } = openDialog({
    title,
    description: text || '',
    actions: [
      { label: opts.cancel || '取消', variant: 'outline', value: false },
      { label: opts.ok || '确定', variant: opts.danger ? 'destructive' : 'primary', value: true },
    ],
  });
  return (await promise) === true;
}

export async function showSecretDialog(title, description, secret, extra) {
  const code = el('div', { class: 'secret-code', tabindex: '0' }, secret);
  const { promise } = openDialog({
    title,
    description,
    content: el('div', {}, code, extra ? el('p', { class: 'field-hint', style: 'margin-top:8px;text-align:center' }, extra) : null),
    actions: [
      {
        label: '复制并关闭',
        variant: 'primary',
        iconName: 'copy',
        onClick: async () => {
          try { await navigator.clipboard.writeText(secret); toast('已复制到剪贴板', 'ok'); }
          catch { toast('请手动选中上方密码复制', 'warn'); }
        },
      },
      { label: '我已记下', variant: 'outline', value: true },
    ],
  });
  return promise;
}

/* ---- 带可见切换的密码框 ---- */
let fieldSeq = 0;
export function pwField({ name, label, placeholder, autocomplete, autofocus, required = true }) {
  const id = 'pw-' + (++fieldSeq);
  const input = el('input', {
    id,
    name,
    type: 'password',
    class: 'input',
    placeholder: placeholder || '',
    autocomplete: autocomplete || '',
    autofocus: !!autofocus,
    required,
    maxlength: 128,
  });
  let shown = false;
  const eye = el('button', {
    type: 'button',
    class: 'pw-eye',
    'aria-label': '显示密码',
    'aria-pressed': 'false',
    onclick: () => {
      shown = !shown;
      input.type = shown ? 'text' : 'password';
      eye.setAttribute('aria-label', shown ? '隐藏密码' : '显示密码');
      eye.setAttribute('aria-pressed', String(shown));
      eye.replaceChildren(icon(shown ? 'eye-off' : 'eye', 16));
      input.focus();
    },
  }, icon('eye', 16));
  const err = el('div', { class: 'field-err', 'aria-live': 'polite' });
  const wrap = el('div', { class: 'field' },
    label ? el('label', { for: id }, label) : null,
    el('div', { class: 'pw-wrap' }, input, eye),
    err
  );
  return {
    wrap,
    input,
    setError: (msg) => {
      err.textContent = msg || '';
      if (msg) input.setAttribute('aria-invalid', 'true');
      else input.removeAttribute('aria-invalid');
    },
  };
}

export function textField({ name, label, type = 'text', value = '', placeholder, autocomplete, autofocus, required = false, hint }) {
  const id = 'tf-' + (++fieldSeq);
  const input = el('input', {
    id, name, type, value, class: 'input',
    placeholder: placeholder || '', autocomplete: autocomplete || '',
    autofocus: !!autofocus, required,
  });
  const wrap = el('div', { class: 'field' },
    label ? el('label', { for: id }, label) : null,
    input,
    hint ? el('div', { class: 'field-hint' }, hint) : null
  );
  return { wrap, input };
}

export function pwScore(v) {
  v = String(v || '');
  if (v.length < 8) return 0;
  const cls = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter(r => r.test(v)).length;
  let s = cls <= 1 ? 1 : (cls === 2 ? 2 : 3);
  if (v.length >= 12) s += 1;
  if (/(1234|qwer|asdf|zxcv|abcd|password|admin|lenen|8888|0000|1122|2026)/i.test(v)) s -= 1;
  return Math.max(1, Math.min(4, s));
}

/* ---- 学生实时搜索选择器 ---- */
export function pickStudent(placeholder, onPick, opts = {}) {
  const input = el('input', {
    type: 'search',
    class: 'input',
    placeholder: placeholder || '输入姓名、身份证后4位、手机号或班级…',
    'aria-label': opts.ariaLabel || '搜索学生',
    autocomplete: 'off',
  });
  const menu = el('div', { class: 'picker-menu', role: 'listbox' });
  const root = el('div', { class: 'picker' }, input, menu);
  if (opts.width) root.style.maxWidth = opts.width;

  let timer = null;
  let seq = 0;
  let items = [];

  const clear = () => { items = []; menu.replaceChildren(); };
  const choose = (s) => {
    clear();
    if (opts.fillInput) input.value = s.name;
    onPick(s);
  };

  input.addEventListener('input', () => {
    clearTimeout(timer);
    const q = input.value.trim();
    if (!q) { seq++; clear(); return; }
    timer = setTimeout(async () => {
      const my = ++seq;
      try {
        const j = await api(`/api/students?q=${encodeURIComponent(q)}&limit=10`);
        if (my !== seq) return;
        items = j.students || [];
        if (!items.length) {
          menu.replaceChildren(el('div', { class: 'picker-msg' }, '没有找到匹配的学生'));
          return;
        }
        menu.replaceChildren(...items.map(s => el('button', {
          type: 'button',
          class: 'picker-opt',
          role: 'option',
          onclick: () => choose(s),
        },
          el('span', {}, el('strong', {}, s.name), el('span', { class: 'muted' }, ` · ${s.class_name || '未分班'} · ${s.status}`)),
          el('span', { class: 'muted num' }, s.idcard_mask || '')
        )));
      } catch (e) {
        if (my !== seq) return;
        menu.replaceChildren(el('div', { class: 'picker-msg text-danger' }, e.message));
      }
    }, 200);
  });

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && items.length) { e.preventDefault(); choose(items[0]); }
    else if (e.key === 'Escape') clear();
  });
  const onDoc = (e) => {
    if (!document.contains(root)) { document.removeEventListener('click', onDoc); return; }
    if (!root.contains(e.target)) clear();
  };
  document.addEventListener('click', onDoc);

  root.input = input;
  return root;
}

/* ---- 轻量矢量图 ---- */
export function svgDonut(segments, centerVal, centerLabel) {
  const total = segments.reduce((a, b) => a + b.value, 0);
  const r = 56;
  const circ = 2 * Math.PI * r;
  const svg = svgEl('svg', { class: 'donut-svg', viewBox: '0 0 152 152', role: 'img', 'aria-label': `${centerLabel} ${centerVal}` });
  svg.append(svgEl('circle', { cx: 76, cy: 76, r, fill: 'none', stroke: 'var(--muted)', 'stroke-width': 16 }));
  let offset = 0;
  for (const seg of segments) {
    if (!seg.value || !total) continue;
    const len = (seg.value / total) * circ;
    const c = svgEl('circle', {
      cx: 76, cy: 76, r, fill: 'none', stroke: seg.color,
      'stroke-width': 16,
      'stroke-dasharray': `${len} ${circ - len}`,
      'stroke-dashoffset': -offset,
      transform: 'rotate(-90 76 76)',
    });
    svg.append(c);
    offset += len;
  }
  svg.append(svgEl('text', { x: 76, y: 74, 'text-anchor': 'middle', fill: 'var(--foreground)', 'font-size': 24, 'font-weight': 700, class: 'num' }, String(centerVal)));
  svg.append(svgEl('text', { x: 76, y: 94, 'text-anchor': 'middle', fill: 'var(--muted-foreground)', 'font-size': 13 }, centerLabel));

  const legend = el('div', { class: 'donut-legend' },
    ...segments.map(s => el('div', { class: 'legend-row' },
      el('span', { class: 'legend-left' }, el('i', { class: 'legend-dot', style: `background:${s.color}` }), s.label),
      el('span', { class: 'num' }, el('strong', {}, s.value), el('span', { class: 'muted' }, total ? ` (${Math.round(s.value / total * 100)}%)` : ' (0%)'))
    ))
  );
  return el('div', { class: 'donut-wrap' }, svg, legend);
}

export function svgRing(pct, valueText, label) {
  const safe = Math.max(0, Math.min(100, Number(pct) || 0));
  const r = 42;
  const circ = 2 * Math.PI * r;
  const dash = (safe / 100) * circ;
  const svg = svgEl('svg', { class: 'ring-svg', viewBox: '0 0 112 112', role: 'img', 'aria-label': `${label} ${valueText}` },
    svgEl('circle', { cx: 56, cy: 56, r, fill: 'none', stroke: 'var(--muted)', 'stroke-width': 11 }),
    safe > 0 ? svgEl('circle', {
      cx: 56, cy: 56, r, fill: 'none', stroke: 'var(--primary)', 'stroke-width': 11,
      'stroke-linecap': 'round', 'stroke-dasharray': `${dash} ${circ}`,
      transform: 'rotate(-90 56 56)',
    }) : null,
    svgEl('text', { x: 56, y: 55, 'text-anchor': 'middle', fill: 'var(--foreground)', 'font-size': 19, 'font-weight': 700, class: 'num' }, valueText),
    svgEl('text', { x: 56, y: 73, 'text-anchor': 'middle', fill: 'var(--muted-foreground)', 'font-size': 13 }, label)
  );
  return svg;
}

/* ---- 快捷命令面板（Ctrl/⌘ + K）：搜页面、搜学生（含子动作）、搜宿舍、快捷命令 ---- */
let activeCmdPalette = null;
export function openCommandPalette(navItems, onGo, onPickStudent, quickActions = []) {
  if (activeCmdPalette && activeCmdPalette.dlg && activeCmdPalette.dlg.open) {
    if (activeCmdPalette.input) activeCmdPalette.input.focus();
    return;
  }
  const input = el('input', { type: 'text', placeholder: '搜学生（姓名/手机/后4位）、宿舍号、页面或动作…', 'aria-label': '快捷搜索' });
  const list = el('div', { class: 'cmd-list' });
  let results = [];
  let activeIdx = 0;
  let seq = 0;
  let timer = null;
  let searching = false;
  let dormCache = null;

  const cmdFooter = el('div', { class: 'cmd-footer', role: 'note', 'aria-label': '快捷键提示' },
    el('span', {}, el('kbd', {}, '↑'), el('kbd', {}, '↓'), ' 选择'),
    el('span', {}, el('kbd', {}, 'Enter'), ' 确认'),
    el('span', {}, el('kbd', {}, 'Esc'), ' 关闭')
  );

  const dlgRef = openDialog({
    size: 'cmd',
    hideHeader: true,
    content: el('div', {},
      el('div', { class: 'cmd-input-row' }, icon('search', 17), input, el('kbd', { class: 'muted' }, 'Esc')),
      list,
      cmdFooter
    ),
  });
  const { close } = dlgRef;
  activeCmdPalette = { dlg: dlgRef.dlg, input, close };
  dlgRef.promise.finally(() => {
    clearTimeout(timer);
    if (activeCmdPalette && activeCmdPalette.dlg === dlgRef.dlg) activeCmdPalette = null;
  });

  function render() {
    list.replaceChildren();
    if (!results.length) {
      list.append(el('div', { class: 'picker-msg' }, searching ? '正在搜索档案与宿舍…' : '无匹配页面、学生或宿舍'));
      return;
    }
    let lastSec = '';
    results.forEach((it, idx) => {
      if (it.sec !== lastSec) {
        lastSec = it.sec;
        list.append(el('div', { class: 'cmd-sec' }, it.sec));
      }
      const row = el('div', {
        class: idx === activeIdx ? 'cmd-item sel' : 'cmd-item',
        role: 'button',
        tabindex: '0',
        onmouseenter: () => { activeIdx = idx; updateSel(); },
        onclick: (e) => {
          if (e.target.closest('.cmd-sub-btn')) return;
          close();
          it.run();
        },
      },
        el('span', { class: 'cmd-item-left' }, icon(it.ico, 16), el('span', {}, it.label)),
        el('span', { class: 'cmd-item-right' },
          ...(it.subs || []).map(sub => el('button', {
            type: 'button', class: 'cmd-sub-btn',
            onclick: (e) => { e.stopPropagation(); close(); sub.run(); },
          }, sub.label)),
          it.hint ? el('span', { class: 'muted num' }, it.hint) : null
        )
      );
      list.append(row);
    });
  }

  function updateSel() {
    $$('.cmd-item', list).forEach((b, i) => b.classList.toggle('sel', i === activeIdx));
    const act = list.querySelector('.cmd-item.sel');
    if (act && typeof act.scrollIntoView === 'function') act.scrollIntoView({ block: 'nearest' });
  }

  function buildStudentSubs(s) {
    const subs = [];
    if (has('student.edit') && ['已导入', '报到中'].includes(s.status)) {
      subs.push({ label: '报到', run: () => navigate('#checkin', { sid: s.id }) });
    }
    if (has('fee.record')) {
      subs.push({ label: '缴费', run: () => navigate('#fees', { sid: s.id }) });
    }
    if (has('dorm.assign') && !s.dorm_label && !['离校办理中', '已离校'].includes(s.status)) {
      subs.push({ label: '分宿', run: () => navigate('#dorm', { assign: s.id }) });
    }
    return subs;
  }

  function buildStatic(q) {
    const kw = q.toLowerCase();
    const out = [];
    if (!kw && has('student.view')) {
      const recents = getRecentStudents();
      for (const s of recents) {
        out.push({
          sec: '最近访问学生',
          ico: 'history',
          label: `${s.name}（${s.class_name || '未分班'}）`,
          hint: s.campus || '点击查看实时档案',
          subs: buildStudentSubs(s),
          run: () => onPickStudent(s),
        });
      }
    }
    const matchedActions = quickActions
      .filter(a => !kw || a.label.toLowerCase().includes(kw) || (a.keywords || '').toLowerCase().includes(kw))
      .slice(0, kw ? 6 : 4)
      .map(a => ({ sec: '快捷操作', ico: a.ico || 'sparkles', label: a.label, hint: a.hint || '', run: a.run }));
    const matchedPages = navItems
      .filter(n => !kw || n.label.toLowerCase().includes(kw) || n.key.includes(kw))
      .slice(0, 8)
      .map(n => ({ sec: '页面导航', ico: n.ico, label: n.label, hint: n.group, run: () => onGo(n.key) }));
    out.push(...matchedActions, ...matchedPages);
    return out;
  }

  async function refresh() {
    const q = input.value.trim();
    results = buildStatic(q);
    activeIdx = 0;
    searching = Boolean(q && state.me);
    render();
    if (!q || !state.me) return;
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const my = ++seq;
      const tasks = [];
      if (has('student.view')) tasks.push(api(`/api/students?q=${encodeURIComponent(q)}&limit=6`, undefined, 'GET', { silent: true }).catch(() => null));
      else tasks.push(Promise.resolve(null));
      if (has(['dorm.view', 'dorm.assign', 'dorm.manage'])) {
        tasks.push(dormCache ? Promise.resolve(dormCache) : api('/api/dorms', undefined, 'GET', { silent: true }).then(r => { dormCache = r; return r; }).catch(() => null));
      } else {
        tasks.push(Promise.resolve(null));
      }
      const [sj, dj] = await Promise.all(tasks);
      if (my !== seq) return;
      searching = false;
      const stuItems = ((sj && sj.students) || []).map(s => ({
        sec: '学生档案（回车打开 360° 抽屉）',
        ico: 'user',
        label: `${s.name}（${s.class_name || '未分班'}）`,
        hint: `${s.status}${s.dorm_label ? ' · ' + s.dorm_label : ''}`,
        subs: buildStudentSubs(s),
        run: () => onPickStudent(s),
      }));
      const dormItems = ((dj && dj.dorms) || [])
        .filter(d => matchKw(q, d.campus, d.building, d.room, `${d.building}${d.room}`, `${d.floor}层`))
        .slice(0, 5)
        .map(d => ({
          sec: '宿舍房间',
          ico: 'bed-double',
          label: `${d.campus ? d.campus + ' · ' : ''}${d.building} ${d.floor}层 ${d.room}`,
          hint: d.bad ? '不可用宿舍' : `${d.sex} · ${d.used}/${d.beds}`,
          run: () => {
            if (state.openDormDrawer) state.openDormDrawer(d.id);
            else navigate('#campus-hub', { tab: 'dorm', sub: d.sex === '女' ? 'female' : 'male', campus: d.campus || '' });
          },
        }));
      results = [...stuItems, ...dormItems, ...buildStatic(q)];
      activeIdx = 0;
      render();
    }, 170);
  }

  input.addEventListener('input', refresh);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (results.length) { activeIdx = Math.min(results.length - 1, activeIdx + 1); updateSel(); }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (results.length) { activeIdx = Math.max(0, activeIdx - 1); updateSel(); }
    } else if (e.key === 'Enter' && results[activeIdx]) {
      e.preventDefault();
      close();
      results[activeIdx].run();
    }
  });
  refresh();
  setTimeout(() => input.focus(), 20);
}

export const STUDENT_STATUSES = ['已导入', '报到中', '在训', '请假中', '离校办理中', '已离校'];

/* 刷新下拉选项并尽量保留当前选中值 */
export function fillSelect(sel, allLabel, items, extra = []) {
  const prev = sel.value;
  const opts = [];
  if (allLabel !== null && allLabel !== undefined) opts.push(['', allLabel]);
  for (const x of extra) opts.push(Array.isArray(x) ? x : [String(x), String(x)]);
  for (const x of items || []) opts.push(Array.isArray(x) ? x : [String(x), String(x)]);
  sel.replaceChildren(...opts.map(([v, label]) => el('option', { value: v }, label)));
  sel.value = opts.some(([v]) => v === prev) ? prev : (opts[0] ? opts[0][0] : '');
}

/* 统一格式化经办人显示 */
export function opText(row, primary = 'by_name', fallback = 'by') {
  if (!row) return '—';
  const v = row[primary] || row[fallback] || '';
  return v ? String(v) : '—';
}

/* 多词关键词匹配（空格分隔，全部命中才返回 true） */
export function matchKw(kw, ...fields) {
  const tokens = String(kw || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return true;
  const hay = fields.map(v => String(v || '').toLowerCase()).join(' ');
  return tokens.every(t => hay.includes(t));
}

/* ---- 分段切换控件 ---- */
export function segControl(options, value, onChange, cls = '') {
  let cur = value;
  const wrap = el('div', { class: cls ? `seg-tabs ${cls}` : 'seg-tabs', role: 'tablist' });
  const render = () => {
    wrap.replaceChildren(...options.map(o => el('button', {
      type: 'button',
      class: 'seg-tab',
      role: 'tab',
      'aria-selected': String(o.value === cur),
      'data-tone': o.tone || '',
      disabled: !!o.disabled,
      onclick: () => {
        if (o.disabled || o.value === cur) return;
        cur = o.value;
        render();
        if (onChange) onChange(cur);
      },
    }, o.iconName ? icon(o.iconName, 14) : null, el('span', {}, o.label))));
  };
  render();
  wrap.setValue = (v) => { cur = v; render(); };
  return wrap;
}

/* ---- 快捷筛选胶囊栏 ---- */
export function quickPillsBar(items, activeKey, onSelect) {
  const wrap = el('div', { class: 'qp-bar' },
    ...items.map(it => el('button', {
      type: 'button',
      class: it.key === activeKey ? 'qp-btn is-active' : 'qp-btn',
      'data-tone': it.tone || '',
      onclick: () => onSelect(it.key),
    },
      el('span', {}, it.label),
      it.count !== undefined && it.count !== null ? el('span', { class: 'qp-cnt num' }, String(it.count)) : null
    ))
  );
  return wrap;
}

/* ---- 班级输入/下拉联想框 ---- */
let comboSeq = 0;
export function classCombo(value = '', classes = [], placeholder = '选已有班级或输入新班级', cls = 'input') {
  const dlId = 'cls-dl-' + (++comboSeq);
  const inp = el('input', { class: cls, value: value || '', placeholder, list: dlId, autocomplete: 'off' });
  const dl = el('datalist', { id: dlId }, ...(classes || []).map(c => el('option', { value: c })));
  const box = el('span', { class: 'combo-wrap' }, inp, dl);
  box.input = inp;
  box.setClasses = (list) => dl.replaceChildren(...(list || []).map(c => el('option', { value: c })));
  return box;
}

/* ---- 审计日志动作与 JSON 明细转易读中文摘要 ---- */
const AUDIT_ACTION_MAP = {
  'classroom.export': '导出教室座位表',
  'classroom.auto_seat_override': '特批排座',
  'dorm.room_type_mismatch': '跨户型调宿',
  'dorm.stay_days_mix': '异期尾房混住',
  'student.report_no_fill': '自动补齐报到号',
  'student.report_no_manual': '手动修改报到号',
  'student.report_no_resequence': '整班重排报到号',
  'reset-admin': '重置校长密码',
};
const AUDIT_VAL_MAP = {
  priority: { urgent: '紧急', high: '高', normal: '普通', low: '低' },
  status: { open: '待处理', in_progress: '跟进中', resolved: '已解决', closed: '已关闭', fixed: '已结案', hold: '暂缓待料', done: '已完成', active: '已启用', disabled: '已停用' },
};

export function formatAuditAction(action) {
  const raw = String(action || '').trim();
  const mapped = AUDIT_ACTION_MAP[raw] || raw;
  return mapped.replace(/水卡/g, '校园卡').replace(/后期管理/g, '后勤管理').replace(/后期主管/g, '后勤主管');
}

export function formatAuditDetail(action, raw) {
  const actStr = String(action || '');
  const s = String(raw || '').trim();
  if (!s || s === '{}') return '—';
  if (!s.startsWith('{')) return s.replace(/水卡/g, '校园卡');
  const isPersonAct = /学生|学员|报到|建档|员工|人员/.test(actStr);
  const nameLabel = isPersonAct ? '姓名' : '名称';
  try {
    const o = JSON.parse(s);
    if (!o || typeof o !== 'object') return s;
    const labels = {
      student_id: '学生#', id: '#', item: '项目', item_id: '物资#', book_id: '教材#',
      campus_id: '校区#', class_id: '班级#', classroom_id: '教室#', assignee_id: '执行人#',
      head_teacher_id: '班主任#', class_code: '班级编号', sort_order: '排序',
      force_clear: '强制清空归属', priority: '优先级', category: '分类',
      amount: '金额 ¥', paid: '已缴', method: '方式', refund_method: '退费方式',
      name: nameLabel, phone: '手机', class: '班级', class_name: '班级',
      campus: '校区', building: '楼栋', floor: '层', floors: '楼层', room: '房号',
      rooms: '房间', sex: '性别', beds: '床位', room_type: '户型', key_code: '钥匙编号',
      rows: '排数', cols: '列数', location: '位置', time_slot: '时段', schedule_date: '日期',
      status: '状态', note: '备注', reason: '事由', from: '起', to: '止',
      exam: '考试', subject: '科目', value: '分数', refund: '退押金 ¥',
      refund_note: '扣损备注', pass: '通过', clean_ok: '查房通过', action: '动作',
      position_id: '岗位#', dorm_id: '宿舍#', delta: '增减', date: '日期',
      deduct_key: '钥匙扣款 ¥', deduct_damage: '资产扣款 ¥', deduct_hygiene: '卫生扣款 ¥',
      deduct_supply: '物资扣款 ¥', receipt_signed: '收据核验', card_no: '校园卡号',
      bad: '不可用', count: '数量', title: '标题', content: '内容',
      ids: '所选记录', stay_days: '住期(天)', bed_names: '床铺名', bed_no: '床号',
      zone_defs: '教室分区', insert_aisles: '自动插过道', allow_stay_days_mix: '尾房混住',
      allow_room_type_mismatch: '跨户型确认', report_date: '报到日期',
      followup_status: '跟进状态', expected_arrival_date: '预计报到',
    };
    const parts = [];
    for (const [k, v] of Object.entries(o)) {
      if (v === '' || v === null || v === undefined) continue;
      if (k === 'items' && v && typeof v === 'object' && !Array.isArray(v)) {
        const vals = Object.values(v);
        const hasInspectOk = vals.some(x => x && typeof x === 'object' && typeof x.ok === 'boolean');
        if (hasInspectOk) {
          const badCnt = vals.filter(x => x && x.ok === false).length;
          parts.push(badCnt ? `检查${vals.length}项(${badCnt}项异常)` : `检查${vals.length}项(全正常)`);
        } else {
          parts.push(actStr.includes('收费') ? `费用项(${vals.length}项)` : `明细(${vals.length}项)`);
        }
        continue;
      }
      if (k === 'sign_png' || k === 'photo_b64' || k === 'sign_from' || k === 'sign_to') continue;
      const lb = labels[k] || k;
      if (typeof v === 'boolean') parts.push(`${lb}:${v ? '是' : '否'}`);
      else if (Array.isArray(v)) parts.push(`${lb}(${v.length}项)`);
      else if (typeof v === 'object') parts.push(`${lb}(${Object.keys(v).length}项)`);
      else {
        const mappedVal = (AUDIT_VAL_MAP[k] && AUDIT_VAL_MAP[k][String(v)]) || String(v);
        parts.push(`${lb}${lb.endsWith('#') || lb.endsWith('¥') ? '' : ':'}${mappedVal.replace(/水卡/g, '校园卡')}`);
      }
    }
    return parts.join(' · ') || '—';
  } catch {
    if (s.startsWith('{')) {
      const fallback = [];
      const sidM = s.match(/"student_id"\s*:\s*(\d+)/);
      if (sidM) fallback.push(`学生#${sidM[1]}`);
      const cpM = s.match(/"campus"\s*:\s*"([^"]+)"/);
      if (cpM && cpM[1]) fallback.push(`校区:${cpM[1]}`);
      const bM = s.match(/"building"\s*:\s*"([^"]+)"/);
      if (bM && bM[1]) fallback.push(`楼栋:${bM[1]}`);
      const nmM = s.match(/"name"\s*:\s*"([^"]+)"/);
      if (nmM && nmM[1]) fallback.push(`${nameLabel}:${nmM[1]}`);
      if (s.includes('"rooms"')) {
        const rc = (s.match(/"room"\s*:/g) || []).length;
        fallback.push(rc > 0 ? `批量房间(${rc}+间)` : '批量建房');
      }
      if (s.includes('"items"')) {
        const okCnt = (s.match(/"ok"\s*:\s*true/g) || []).length;
        const badCnt = (s.match(/"ok"\s*:\s*false/g) || []).length;
        if (okCnt + badCnt > 0) {
          fallback.push(badCnt ? `检查项(${okCnt}项正常/${badCnt}项异常)` : `检查项(${okCnt}项全正常)`);
        }
      }
      const cleanM = s.match(/"clean_ok"\s*:\s*(true|false)/);
      if (cleanM) fallback.push(`查房:${cleanM[1] === 'true' ? '通过' : '待整改'}`);
      const refM = s.match(/"refund"\s*:\s*([\d.]+)/);
      if (refM) fallback.push(`退押金 ¥${refM[1]}`);
      const noteM = s.match(/"note"\s*:\s*"([^"]+)"/);
      if (noteM && noteM[1]) fallback.push(`备注:${noteM[1].slice(0, 40)}`);
      if (fallback.length) return fallback.join(' · ').replace(/水卡/g, '校园卡');
    }
    return s.replace(/水卡/g, '校园卡');
  }
}

/* ---- 统一异步操作防重提交与错误提示 ---- */
export async function runAction(btnEl, fn, opts = {}) {
  if (btnEl) {
    if (btnEl.disabled) return undefined;
    btnEl.disabled = true;
    btnEl.classList.add('is-loading');
  }
  try {
    const res = await fn();
    if (opts.okMsg) {
      const msg = typeof opts.okMsg === 'function' ? opts.okMsg(res) : opts.okMsg;
      if (msg) toast(msg, 'ok');
    }
    if (opts.onDone) await opts.onDone(res);
    return res;
  } catch (e) {
    if (opts.silentError) throw e;
    toast((e && e.message) || '操作失败', 'err');
    return undefined;
  } finally {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.classList.remove('is-loading');
    }
  }
}

/* ---- 列表截断友好提示条 ---- */
export function truncatedNotice(data, extraText = '') {
  if (!data || !data.truncated) return null;
  const limit = data.limit || data.pending_limit || '';
  const head = limit ? `当前仅显示前 ${limit} 条` : '当前仅显示部分记录';
  const msg = `${head}，请缩小筛选条件或导出查看全量${extraText ? ` · ${extraText}` : ''}`;
  return el('div', { class: 'notice trunc-notice', 'data-tone': 'info', role: 'status' },
    el('span', { class: 'row', style: 'gap:6px;flex-wrap:nowrap' }, icon('info', 15), el('span', {}, msg))
  );
}

/* ---- 18 位中国身份证实时校验与性别推断（GB 11643-1999） ---- */
const ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
const ID_CHECK = ['1', '0', 'X', '9', '8', '7', '6', '5', '4', '3', '2'];

export function idcardStatusHint(val) {
  const s = String(val || '').trim().toUpperCase();
  if (!s) return { valid: false, msg: '', gender: '', tone: 'neutral' };
  if (s.length < 18) return { valid: false, msg: `已输入 ${s.length}/18 位`, gender: '', tone: 'neutral' };
  if (!/^\d{17}[\dX]$/.test(s)) {
    return { valid: false, msg: '格式错误：前 17 位须为数字，末位为数字或 X', gender: '', tone: 'danger' };
  }
  const y = Number(s.slice(6, 10));
  const m = Number(s.slice(10, 12));
  const d = Number(s.slice(12, 14));
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (y < 1900 || y > 2100 || dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    return { valid: false, msg: '出生日期无效，请核对身份证号', gender: '', tone: 'danger' };
  }
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += Number(s[i]) * ID_WEIGHTS[i];
  if (ID_CHECK[sum % 11] !== s[17]) {
    return { valid: false, msg: '校验位不匹配，请核对身份证号', gender: '', tone: 'danger' };
  }
  const gender = Number(s[16]) % 2 === 1 ? '男' : '女';
  return { valid: true, msg: `校验通过 · ${gender}`, gender, tone: 'ok' };
}

export { shake };
