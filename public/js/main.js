// 应用入口：壳布局、分组侧栏、主题无损切换、命令面板与路由调度
import { api, state, has, navigate } from './api.js?v=21';
import { icon } from './icons.js?v=21';
import { el, btn, $, $$, openCommandPalette, toast } from './ui.js?v=21';
import { pageEnter, isSfxEnabled, toggleSfx } from './fx.js?v=21';

import { renderLogin, renderChangePW } from './pages/auth.js?v=21';
import { dash } from './pages/dash.js?v=21';
import { students } from './pages/students.js?v=21';
import { checkin } from './pages/checkin.js?v=21';
import { fees } from './pages/fees.js?v=21';
import { dorm } from './pages/dorm.js?v=21';
import { supplies, books } from './pages/supplies_books.js?v=21';
import { attendance, leaves } from './pages/attendance_leaves.js?v=21';
import { scores, importStudents } from './pages/scores_import.js?v=21';
import { departure } from './pages/departure.js?v=21';
import { reports } from './pages/reports.js?v=21';
import { users, positions, audit } from './pages/admin.js?v=21';

const NAV_GROUPS = [
  {
    group: '日常教务',
    items: [
      { key: 'dash', label: '概览', perm: null, ico: 'layout-dashboard', fn: dash },
      { key: 'checkin', label: '报到', perm: 'student.view', ico: 'scan-line', fn: checkin },
      { key: 'attendance', label: '考勤', perm: 'att.view', ico: 'fingerprint', fn: attendance },
      { key: 'students', label: '学生', perm: 'student.view', ico: 'users', fn: students },
      { key: 'leaves', label: '请假销假', perm: ['leave.record', 'leave.close'], ico: 'calendar-minus', fn: leaves },
    ],
  },
  {
    group: '费用与后勤',
    items: [
      { key: 'fees', label: '缴费', perm: 'fee.record', ico: 'wallet', fn: fees },
      { key: 'dorm', label: '宿舍', perm: 'dorm.assign', ico: 'bed-double', fn: dorm },
      { key: 'supplies', label: '物资', perm: 'student.view', ico: 'package', fn: supplies },
      { key: 'books', label: '发书', perm: 'student.view', ico: 'book-open', fn: books },
      { key: 'departure', label: '离校', perm: 'depart.process', ico: 'door-open', fn: departure },
    ],
  },
  {
    group: '成绩与管理',
    items: [
      { key: 'scores', label: '成绩', perm: 'score.view', ico: 'clipboard-list', fn: scores },
      { key: 'import', label: '学生导入', perm: 'student.import', ico: 'file-spreadsheet', fn: importStudents },
      { key: 'reports', label: '报表', perm: 'report.view', ico: 'bar-chart-3', fn: reports },
      { key: 'users', label: '员工', perm: 'admin.users', ico: 'user-cog', fn: users },
      { key: 'positions', label: '岗位权限', perm: 'admin.positions', ico: 'shield-check', fn: positions },
      { key: 'audit', label: '审计日志', perm: 'audit.view', ico: 'scroll-text', fn: audit },
    ],
  },
];

const ALL_NAV = NAV_GROUPS.flatMap(g => g.items.map(it => ({ ...it, group: g.group })));
const app = document.getElementById('app');

let themeBtn = null;
let sfxBtn = null;
let sidebarEl = null;
let scrimEl = null;
let topbarEl = null;
let lastHash = '#dash';

function isDark() {
  return document.documentElement.classList.contains('dark');
}

function toggleTheme() {
  const next = isDark() ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  document.documentElement.classList.toggle('dark', next === 'dark');
  try { localStorage.setItem('lenen-theme', next); } catch {}
  if (themeBtn) {
    themeBtn.replaceChildren(icon(next === 'dark' ? 'sun' : 'moon', 17));
    const label = next === 'dark' ? '切换亮色模式' : '切换暗色模式';
    themeBtn.setAttribute('aria-label', label);
    themeBtn.title = label;
  }
}

function setDrawer(open) {
  if (!sidebarEl || !scrimEl) return;
  sidebarEl.classList.toggle('open', open);
  scrimEl.classList.toggle('on', open);
}

function permittedNav() {
  return ALL_NAV.filter(n => !n.perm || has(n.perm));
}

function runCommandPalette() {
  if (!state.me || state.me.must_change) return;
  openCommandPalette(
    permittedNav(),
    (key) => { setDrawer(false); navigate('#' + key); },
    (stu) => {
      setDrawer(false);
      sessionStorage.setItem('open_student_id', String(stu.id));
      navigate('#students');
    }
  );
}

function buildLayout() {
  const navNodes = [];
  for (const g of NAV_GROUPS) {
    const visible = g.items.filter(n => !n.perm || has(n.perm));
    if (!visible.length) continue;
    navNodes.push(el('div', { class: 'nav-group' },
      el('div', { class: 'nav-group-label' }, g.group),
      ...visible.map(n => el('a', {
        href: '#' + n.key,
        class: 'nav-link',
        'data-k': n.key,
        onclick: () => setDrawer(false),
      }, icon(n.ico, 16), el('span', {}, n.label)))
    ));
  }

  const initial = (state.me.name || state.me.username || '员').slice(0, 1);
  sidebarEl = el('aside', { class: 'app-sidebar', 'aria-label': '主导航' },
    el('div', { class: 'brand' },
      el('span', { class: 'brand-mark', 'aria-hidden': 'true' }, '乐'),
      el('span', { class: 'brand-name' }, '乐恩报道管理')
    ),
    el('nav', { class: 'nav-scroll' }, ...navNodes),
    el('div', { class: 'user-box' },
      el('div', { class: 'user-meta' },
        el('div', { class: 'avatar', 'aria-hidden': 'true' }, initial),
        el('div', { style: 'min-width:0' },
          el('div', { class: 'user-name' }, state.me.name),
          el('div', { class: 'user-role' }, state.me.position || '未分配岗位')
        )
      ),
      el('div', { class: 'user-actions' },
        btn('改密码', { size: 'sm', variant: 'outline', onClick: () => openChangePW(false) }),
        btn('退出', {
          size: 'sm', variant: 'ghost', iconName: 'log-out',
          onClick: async () => {
            try { await api('/api/logout', {}); } catch {}
            state.me = null;
            showLogin();
          },
        })
      )
    )
  );

  scrimEl = el('div', { class: 'scrim', onclick: () => setDrawer(false) });

  const sfxLabel = () => (isSfxEnabled() ? '关闭刷卡提示音' : '开启刷卡提示音');
  sfxBtn = el('button', {
    type: 'button', class: 'btn', 'data-variant': 'ghost', 'data-size': 'icon',
    'aria-label': sfxLabel(), title: sfxLabel(),
    onclick: () => {
      const on = toggleSfx();
      sfxBtn.replaceChildren(icon(on ? 'volume-2' : 'volume-x', 17));
      sfxBtn.setAttribute('aria-label', sfxLabel());
      sfxBtn.title = sfxLabel();
      toast(on ? '已开启刷卡提示音' : '已静音刷卡提示音', 'info', { duration: 1600 });
    },
  }, icon(isSfxEnabled() ? 'volume-2' : 'volume-x', 17));

  const tLabel = () => (isDark() ? '切换亮色模式' : '切换暗色模式');
  themeBtn = el('button', {
    type: 'button', class: 'btn', 'data-variant': 'ghost', 'data-size': 'icon',
    'aria-label': tLabel(), title: tLabel(),
    onclick: toggleTheme,
  }, icon(isDark() ? 'sun' : 'moon', 17));

  topbarEl = el('header', { class: 'topbar' },
    el('div', { class: 'topbar-left' },
      el('button', {
        type: 'button', class: 'btn menu-btn', 'data-variant': 'outline', 'data-size': 'icon',
        'aria-label': '打开导航菜单', onclick: () => setDrawer(true),
      }, icon('menu', 18)),
      el('button', { type: 'button', class: 'cmd-trigger', onclick: runCommandPalette },
        icon('search', 15), el('span', {}, '快速跳转或搜索学生…'), el('kbd', {}, 'Ctrl K')
      )
    ),
    el('div', { class: 'topbar-right' },
      state.version ? el('span', { class: 'ver-label num' }, 'v' + state.version) : null,
      sfxBtn,
      themeBtn
    )
  );

  const main = el('main', { class: 'main', id: 'main', tabindex: '-1' });
  app.replaceChildren(el('div', { class: 'shell' }, sidebarEl, scrimEl, el('div', { class: 'workspace' }, topbarEl, main)));
}

function runCleanup() {
  if (typeof state.cleanup === 'function') {
    try { state.cleanup(); } catch {}
  }
  state.cleanup = null;
}

function openChangePW(first) {
  runCleanup();
  const returnTo = lastHash || '#dash';
  renderChangePW(app, first, {
    onToggleTheme: toggleTheme,
    onDone: () => {
      buildLayout();
      if (location.hash === '#pw' || !location.hash) navigate('#dash');
      else route();
    },
    onCancel: () => {
      buildLayout();
      navigate(returnTo === '#pw' ? '#dash' : returnTo);
    },
  });
}

let routeSeq = 0;
async function route() {
  if (!state.me) { showLogin(); return; }
  if (state.me.must_change) { openChangePW(true); return; }
  runCleanup();

  const rawHash = location.hash || '#dash';
  const k = rawHash.slice(1).split('?')[0];
  if (k === 'pw') { openChangePW(false); return; }

  const def = ALL_NAV.find(n => n.key === k);
  if (!def) { navigate('#dash'); return; }
  lastHash = '#' + k;

  if (!$('#main')) buildLayout();
  $$('.nav-link').forEach(a => a.classList.toggle('active', a.dataset.k === k));

  const main = $('#main');
  main.replaceChildren();
  if (def.perm && !has(def.perm)) {
    main.append(el('section', { class: 'panel' },
      el('h1', { class: 'panel-title' }, '暂无页面权限'),
      el('p', { class: 'muted' }, '当前岗位未分配该功能权限，如需使用请联系校长。')
    ));
    return;
  }

  const my = ++routeSeq;
  try {
    await def.fn(main);
    if (my === routeSeq) pageEnter(main);
  } catch (e) {
    if (my === routeSeq) {
      main.replaceChildren(el('section', { class: 'panel text-danger' }, e.message || '页面加载失败'));
    }
  }
}

function showLogin() {
  runCleanup();
  sidebarEl = null; scrimEl = null; topbarEl = null; themeBtn = null; sfxBtn = null;
  renderLogin(app, {
    onToggleTheme: toggleTheme,
    onSuccess: () => afterLogin(),
  });
}

function afterLogin() {
  if (!state.me) { showLogin(); return; }
  if (state.me.must_change) { openChangePW(true); return; }
  buildLayout();
  if (!location.hash || location.hash === '#' || location.hash === '#reg' || location.hash === '#pw') {
    history.replaceState(null, '', '#dash');
  }
  route();
}

state.onNavigate = route;
state.onUnauthorized = () => {
  state.me = null;
  toast('登录已过期，请重新登录', 'warn');
  showLogin();
};

window.addEventListener('hashchange', route);
window.addEventListener('scroll', () => {
  if (topbarEl) topbarEl.classList.toggle('scrolled', window.scrollY > 4);
}, { passive: true });
window.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    runCommandPalette();
  } else if (e.key === 'Escape') {
    setDrawer(false);
  }
});
window.addEventListener('unhandledrejection', (e) => {
  console.error('[lenen] 未处理的异步错误:', e.reason);
});

async function boot() {
  try {
    const j = await api('/api/me');
    state.version = j.version || '';
    state.me = j.user || null;
    if (state.me) afterLogin();
    else showLogin();
  } catch (e) {
    toast(e.message || '无法连接服务器', 'err');
    showLogin();
  }
}

boot();
