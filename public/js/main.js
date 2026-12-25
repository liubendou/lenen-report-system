// 应用入口：4 组可折叠侧栏、实时待办角标、SSE 状态指示、移动端底栏、命令面板与路由调度（零 innerHTML）
import {
  api, state, has, navigate, applySettings, connectEvents, disconnectEvents, onDataChange, fmtBytes,
  safeGet, safeSet, closeAllOverlays, clearRecentStudents, invalidateMetaCache,
} from './api.js';
import { icon } from './icons.js';
import { el, btn, $, $$, openCommandPalette, openDialog, toast } from './ui.js';
import { closeDrawer } from './drawer.js';
import { openStudentDrawer } from './student_drawer.js';
import { pageEnter, isSfxEnabled, toggleSfx } from './fx.js';

import { renderLogin, renderChangePW } from './pages/auth.js';
import { dash } from './pages/dash.js';
import { students } from './pages/students.js';
import { campusesClasses } from './pages/campuses_classes.js';
import { checkin } from './pages/checkin.js';
import { fees } from './pages/fees.js';
import { dorm } from './pages/dorm.js';
import { classrooms } from './pages/classrooms.js';
import { inventoryHub } from './pages/inventory_office_water.js';
import { attendance, leaves } from './pages/attendance_leaves.js';
import { scores, importStudents } from './pages/scores_import.js';
import { postOps } from './pages/post_ops.js';
import { reports } from './pages/reports.js';
import { users, positions, audit } from './pages/admin.js';
import { settings } from './pages/settings.js';

const NAV_GROUPS = [
  {
    group: '工作台与接待',
    items: [
      { key: 'dash', label: '概览', perm: null, ico: 'layout-dashboard', fn: dash },
      { key: 'checkin', label: '到校报到', perm: 'student.view', ico: 'scan-line', fn: checkin },
      { key: 'students', label: '学员档案', perm: 'student.view', ico: 'users', fn: students },
      { key: 'classes', label: '校区班级', perm: 'student.view', ico: 'building-2', fn: campusesClasses },
    ],
  },
  {
    group: '资源与费用',
    items: [
      { key: 'dorm', label: '宿舍楼控', perm: ['dorm.view', 'dorm.assign', 'dorm.manage'], ico: 'bed-double', fn: dorm },
      { key: 'classrooms', label: '教室座位', perm: ['classroom.view', 'classroom.manage', 'classroom.assign'], ico: 'grid', fn: classrooms },
      { key: 'inventory', label: '库管中心', perm: ['student.view', 'supply.record', 'book.give', 'office.manage', 'office.loan', 'watercard.manage', 'watercard.issue'], ico: 'package', fn: inventoryHub },
      { key: 'fees', label: '缴费财务', perm: 'fee.record', ico: 'wallet', fn: fees },
    ],
  },
  {
    group: '后期与教学',
    items: [
      { key: 'ops', label: '后期管理', perm: ['repair.report', 'repair.handle', 'patrol.assign', 'patrol.record', 'issue.report', 'issue.handle', 'depart.process'], ico: 'wrench', fn: postOps },
      { key: 'attendance', label: '考勤请假', perm: ['att.view', 'att.manual', 'att.report', 'leave.record', 'leave.close'], ico: 'fingerprint', fn: attendance },
      { key: 'scores', label: '成绩管理', perm: 'score.view', ico: 'clipboard-list', fn: scores },
      { key: 'import', label: '批量导入', perm: 'student.import', ico: 'file-spreadsheet', fn: importStudents },
      { key: 'reports', label: '统计报表', perm: 'report.view', ico: 'bar-chart-3', fn: reports },
    ],
  },
  {
    group: '系统管理',
    items: [
      { key: 'users', label: '员工账号', perm: 'admin.users', ico: 'user-cog', fn: users },
      { key: 'positions', label: '角色权限', perm: 'admin.positions', ico: 'shield-check', fn: positions },
      { key: 'audit', label: '审计日志', perm: 'audit.view', ico: 'scroll-text', fn: audit },
      { key: 'settings', label: '系统设置', perm: null, system: true, ico: 'settings', fn: settings },
    ],
  },
];

const ALL_NAV = NAV_GROUPS.flatMap(g => g.items.map(it => ({ ...it, group: g.group })));
const app = document.getElementById('app');

let shellEl = null;
let themeBtn = null;
let sfxBtn = null;
let sidebarEl = null;
let scrimEl = null;
let topbarEl = null;
let sseDotEl = null;
let sseLabelEl = null;
let brandMarkEl = null;
let brandNameEl = null;
let brandSubEl = null;
let avatarEl = null;
let userNameEl = null;
let badgeEls = new Map();
let mobBadgeEls = new Map();
let lastHash = '#dash';
let activeRouteKey = '';
let sidebarCollapsed = safeGet('lenen-sidebar', '0') === '1';
const IS_MAC = /(Mac|iPhone|iPad|iPod)/i.test(navigator.platform || navigator.userAgent || '');

function canAccess(item) {
  if (item.system && !(state.me && state.me.system)) return false;
  if (item.perm && !has(item.perm)) return false;
  return true;
}

function isDark() {
  return document.documentElement.dataset.theme === 'dark' || document.documentElement.classList.contains('dark');
}

function applyTheme(theme, persist = true) {
  const next = theme === 'dark' ? 'dark' : 'light';
  const dark = next === 'dark';
  document.documentElement.dataset.theme = next;
  document.documentElement.classList.toggle('dark', dark);
  if (persist) safeSet('lenen-theme', next);
  if (themeBtn) {
    themeBtn.replaceChildren(icon(dark ? 'sun' : 'moon', 17));
    const label = dark ? '切换亮色模式' : '切换暗色模式';
    themeBtn.setAttribute('aria-label', label);
    themeBtn.title = label;
  }
  return next;
}

function toggleTheme() {
  return applyTheme(isDark() ? 'light' : 'dark');
}

function toggleSidebar() {
  sidebarCollapsed = !sidebarCollapsed;
  safeSet('lenen-sidebar', sidebarCollapsed ? '1' : '0');
  if (shellEl) shellEl.classList.toggle('is-collapsed', sidebarCollapsed);
}

function setNavDrawer(open) {
  if (!sidebarEl || !scrimEl) return;
  sidebarEl.classList.toggle('open', open);
  scrimEl.classList.toggle('on', open);
}

function permittedNav() {
  return ALL_NAV.filter(canAccess);
}

function updateBranding(cfg = state.settings) {
  const org = (cfg && cfg.org_name) || '乐恩教育';
  const camp = (cfg && cfg.camp_name) || '办公系统';
  if (brandMarkEl) brandMarkEl.textContent = org.slice(0, 1) || '乐';
  if (brandNameEl) brandNameEl.textContent = org;
  if (brandSubEl) brandSubEl.textContent = camp;
}

function updateUserDisplay() {
  if (!state.me) return;
  const initial = (state.me.name || state.me.username || '员').slice(0, 1);
  if (avatarEl) avatarEl.textContent = initial;
  if (userNameEl) userNameEl.textContent = state.me.name || state.me.username;
}

function openSelfRename() {
  if (!state.me) return;
  const inp = el('input', { class: 'input', value: state.me.name || '', maxlength: 50, placeholder: '输入真实姓名' });
  openDialog({
    title: '修改我的显示姓名',
    description: `当前登录账号：${state.me.username}`,
    content: el('div', { class: 'field' }, el('label', {}, '显示姓名'), inp),
    actions: [
      { label: '取消', variant: 'outline' },
      {
        label: '保存',
        variant: 'primary',
        onClick: async () => {
          const v = inp.value.trim();
          if (!v) { toast('姓名不能为空', 'warn'); return false; }
          try {
            const r = await api('/api/users/rename', { name: v });
            state.me.name = r.name;
            updateUserDisplay();
            toast('显示姓名已更新', 'ok');
          } catch (e) { toast(e.message, 'err'); return false; }
        },
      },
    ],
  });
  setTimeout(() => { inp.focus(); inp.select(); }, 30);
}

function updateSseDot(st) {
  if (!sseDotEl || !sseLabelEl) return;
  sseDotEl.dataset.st = st || 'off';
  const textMap = { on: '实时同步', connecting: '重连中', err: '同步断开', off: '离线' };
  const tipMap = {
    on: '多端实时同步已连接',
    connecting: '正在建立多端实时同步连接…',
    err: '实时同步已断开，点击重连',
    off: '实时同步未连接',
  };
  sseLabelEl.textContent = textMap[st] || '离线';
  sseDotEl.title = tipMap[st] || '';
}

function renderBadges(b = state.badges) {
  const setOne = (key, count, cls = '') => {
    const n = Number(count) || 0;
    const text = n > 99 ? '99+' : String(n);
    const node = badgeEls.get(key);
    if (node) {
      node.hidden = n <= 0;
      node.textContent = text;
      node.className = cls ? `nav-badge ${cls}` : 'nav-badge';
    }
    const mNode = mobBadgeEls.get(key);
    if (mNode) {
      mNode.hidden = n <= 0;
      mNode.textContent = text;
      mNode.className = cls ? `mob-badge ${cls}` : 'mob-badge';
    }
  };
  const opsCount = b.opsTotal !== undefined
    ? Number(b.opsTotal) || 0
    : ((Number(b.openRepairs) || 0) + (Number(b.pendingPatrols) || 0) + (Number(b.openIssues) || 0) + (Number(b.departing) || 0));
  setOne('checkin', b.checkin, '');
  setOne('dorm', b.dormReady, 'is-info');
  setOne('ops', opsCount, ((Number(b.openRepairs) || 0) + (Number(b.openIssues) || 0)) > 0 ? 'is-danger' : '');
  setOne('attendance', b.leaves, (b.overdueLeaves || 0) > 0 ? 'is-danger' : '');
  setOne('users', b.pendingUsers, 'is-danger');
}

let badgeTimer = null;
function scheduleRefreshBadges(immediate = false) {
  if (!state.me || state.me.must_change) return;
  const run = async () => {
    badgeTimer = null;
    if (!state.me || state.me.must_change) return;
    try {
      const b = await api('/api/badges', undefined, 'GET', { silent: true });
      state.badges = b || {};
      renderBadges(state.badges);
    } catch {}
  };
  clearTimeout(badgeTimer);
  if (immediate) run();
  else badgeTimer = setTimeout(run, 350);
}

function buildQuickActions() {
  const list = [];
  if (has('student.view')) list.push({ ico: 'scan-line', label: '打开到校报到工作台', keywords: 'baodao checkin daoxiao', hint: '5步流水线', run: () => navigate('#checkin') });
  if (has('student.view')) list.push({ ico: 'users', label: '打开学员档案', keywords: 'xueyuan xuesheng student dangan', run: () => navigate('#students') });
  if (has('student.view')) list.push({ ico: 'building-2', label: '校区与班级管理 / 分班', keywords: 'xiaoqu banji campus class fenban', run: () => navigate('#classes') });
  if (has(['att.view', 'att.manual'])) list.push({ ico: 'maximize-2', label: '进入全屏考勤打卡模式', keywords: 'kiosk att kaoqin', hint: '大屏打卡', run: () => navigate('#attendance', { kiosk: '1' }) });
  if (has(['att.report', 'att.view', 'att.manual'])) list.push({ ico: 'clipboard-check', label: '打开学员考勤上报（5秒点名）', keywords: 'kaoqin shangbao dianming att report', hint: '点名上报', run: () => navigate('#attendance', { tab: 'report' }) });
  if (has(['repair.report', 'repair.handle', 'patrol.assign', 'patrol.record', 'issue.report', 'issue.handle', 'depart.process'])) list.push({ ico: 'wrench', label: '打开后期管理中心', keywords: 'houqi ops weixiu xuncha wenti lixiao', hint: '维修/巡查/问题/离校', run: () => navigate('#ops') });
  if (has(['repair.report', 'repair.handle'])) list.push({ ico: 'wrench', label: '维修管理 / 维修上报', keywords: 'weixiu repair baoxiu', run: () => navigate('#ops', { tab: 'repairs' }) });
  if (has(['patrol.assign', 'patrol.record'])) list.push({ ico: 'map-pin', label: '巡查记录 / 现场巡查打卡', keywords: 'xuncha patrol daka', run: () => navigate('#ops', { tab: 'patrols' }) });
  if (has(['issue.report', 'issue.handle'])) list.push({ ico: 'flag', label: '问题上报与跟进', keywords: 'wenti issue shangbao', run: () => navigate('#ops', { tab: 'issues' }) });
  if (has('depart.process')) list.push({ ico: 'door-open', label: '办理离校退押金', keywords: 'lixiao departure tuisheng', run: () => navigate('#ops', { tab: 'departure' }) });
  if (has(['dorm.view', 'dorm.assign', 'dorm.manage'])) list.push({ ico: 'grid', label: '打开宿舍可视化房态图', keywords: 'dorm sushe floorplan', run: () => navigate('#dorm', { view: 'grid' }) });
  if (has(['classroom.view', 'classroom.manage', 'classroom.assign'])) list.push({ ico: 'grid', label: '打开教室影院式选座', keywords: 'jiaoshi zuowei classroom seat', hint: '排座选座', run: () => navigate('#classrooms') });
  if (has(['student.view', 'supply.record', 'book.give', 'office.manage', 'office.loan', 'watercard.manage', 'watercard.issue'])) list.push({ ico: 'package', label: '打开库管中心（办公借还 / 水卡库）', keywords: 'kuguan office watercard shuika wuzi jiaocai', hint: '物资/水卡', run: () => navigate('#inventory') });
  if (has('admin.positions')) list.push({ ico: 'shield-check', label: '管理角色权限与数据范围', keywords: 'juese quanxian role perm position', run: () => navigate('#positions') });
  if (has('report.view')) list.push({ ico: 'receipt', label: '查看收银日结对账', keywords: 'reconcile duizhang fee', run: () => navigate('#reports', { tab: 'reconcile' }) });
  list.push({
    ico: isDark() ? 'sun' : 'moon',
    label: isDark() ? '切换到亮色主题' : '切换到暗色主题',
    keywords: 'theme dark light zhuti',
    run: () => toggleTheme(),
  });
  if (state.me && state.me.system) {
    list.push({
      ico: 'database',
      label: '立即创建数据库热备份',
      keywords: 'backup beifen db',
      run: async () => {
        try {
          const r = await api('/api/backups/create', {});
          toast(`备份已生成：${r.name}（${fmtBytes(r.size)}）`, 'ok');
        } catch (e) { toast(e.message, 'err'); }
      },
    });
  }
  return list;
}

function runCommandPalette() {
  if (!state.me || state.me.must_change) return;
  openCommandPalette(
    permittedNav(),
    (key) => { setNavDrawer(false); navigate('#' + key); },
    (stu) => {
      setNavDrawer(false);
      openStudentDrawer(stu.id);
    },
    buildQuickActions()
  );
}

function buildLayout() {
  badgeEls = new Map();
  mobBadgeEls = new Map();
  const navNodes = [];
  for (const g of NAV_GROUPS) {
    const visible = g.items.filter(canAccess);
    if (!visible.length) continue;
    navNodes.push(el('div', { class: 'nav-group' },
      el('div', { class: 'nav-group-label' }, g.group),
      ...visible.map(n => {
        const badge = el('span', { class: 'nav-badge', hidden: true });
        badgeEls.set(n.key, badge);
        return el('a', {
          href: '#' + n.key,
          class: 'nav-link',
          'data-k': n.key,
          title: n.label,
          'aria-label': n.label,
          onclick: () => setNavDrawer(false),
        }, icon(n.ico, 16), el('span', { class: 'nav-label' }, n.label), badge);
      })
    ));
  }

  brandMarkEl = el('span', { class: 'brand-mark', 'aria-hidden': 'true' }, '乐');
  brandNameEl = el('div', { class: 'brand-name' }, '乐恩教育');
  brandSubEl = el('div', { class: 'brand-sub' }, '办公系统');
  avatarEl = el('div', { class: 'avatar', 'aria-hidden': 'true' }, '');
  userNameEl = el('button', {
    type: 'button',
    class: 'user-name',
    style: 'border:0;background:transparent;padding:0;text-align:left;cursor:pointer;color:inherit;font:inherit;font-weight:600;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap',
    title: '点击修改我的显示姓名',
    onclick: openSelfRename,
  }, '');

  sidebarEl = el('aside', { class: 'app-sidebar', 'aria-label': '主导航' },
    el('div', { class: 'brand' },
      el('div', { class: 'brand-left' },
        brandMarkEl,
        el('div', { class: 'brand-text', style: 'min-width:0' }, brandNameEl, brandSubEl)
      ),
      el('button', {
        type: 'button', class: 'btn brand-collapse', 'data-variant': 'ghost', 'data-size': 'icon-sm',
        title: '收起侧栏', 'aria-label': '收起侧栏', onclick: toggleSidebar,
      }, icon('panel-left-close', 16))
    ),
    el('nav', { class: 'nav-scroll' }, ...navNodes),
    el('div', { class: 'user-box' },
      el('div', { class: 'user-meta' },
        avatarEl,
        el('div', { class: 'user-text', style: 'min-width:0' },
          userNameEl,
          el('div', { class: 'user-role' }, state.me.position || '未分配岗位')
        )
      ),
      el('div', { class: 'user-actions' },
        btn('改密码', { size: 'sm', variant: 'outline', onClick: () => openChangePW(false) }),
        btn('退出', {
          size: 'sm', variant: 'ghost', iconName: 'log-out',
          onClick: async () => {
            try { await api('/api/logout', {}); } catch {}
            resetSessionState();
            showLogin();
          },
        })
      )
    )
  );

  scrimEl = el('div', { class: 'scrim', onclick: () => setNavDrawer(false) });

  sseLabelEl = el('span', { class: 'sse-label' }, '离线');
  sseDotEl = el('button', {
    type: 'button',
    class: 'sse-dot',
    'data-st': state.sseStatus || 'off',
    onclick: () => {
      if (state.sseStatus === 'err' || state.sseStatus === 'off') connectEvents();
      scheduleRefreshBadges(true);
    },
  }, el('i', { 'aria-hidden': 'true' }), sseLabelEl);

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
        'aria-label': '打开导航菜单', onclick: () => setNavDrawer(true),
      }, icon('menu', 18)),
      el('button', {
        type: 'button', class: 'btn sidebar-expand', 'data-variant': 'ghost', 'data-size': 'icon',
        title: '展开侧栏', 'aria-label': '展开侧栏', onclick: toggleSidebar,
      }, icon('panel-left-open', 17)),
      el('button', { type: 'button', class: 'cmd-trigger', onclick: runCommandPalette },
        icon('search', 15), el('span', {}, '快速跳转或搜学员档案/宿舍…'), el('kbd', {}, IS_MAC ? '⌘K' : 'Ctrl K')
      )
    ),
    el('div', { class: 'topbar-right' },
      sseDotEl,
      state.version ? el('span', { class: 'ver-label num' }, 'v' + state.version) : null,
      sfxBtn,
      themeBtn
    )
  );

  // 移动端底部 4+1 快捷栏（外勤/后期角色自适应优先展示后期与考勤）
  const isFieldRole = has(['repair.handle', 'patrol.record', 'issue.report', 'att.report']) && !has('admin.users');
  const preferredMob = isFieldRole
    ? ['ops', 'attendance', 'dorm', 'students', 'dash']
    : ['dash', 'checkin', 'ops', 'attendance', 'dorm', 'students', 'fees', 'reports'];
  const mobItems = [];
  for (const key of preferredMob) {
    if (mobItems.length >= 4) break;
    const it = ALL_NAV.find(x => x.key === key && canAccess(x));
    if (it) mobItems.push(it);
  }
  const mobNav = el('nav', { class: 'mob-nav no-print', 'aria-label': '快捷导航' },
    ...mobItems.map(it => {
      const mBadge = el('span', { class: 'mob-badge', hidden: true });
      mobBadgeEls.set(it.key, mBadge);
      return el('a', {
        href: '#' + it.key,
        class: 'mob-nav-btn',
        'data-k': it.key,
        onclick: () => setNavDrawer(false),
      }, icon(it.ico, 18), mBadge, el('span', {}, it.label.slice(0, 2)));
    }),
    el('button', {
      type: 'button', class: 'mob-nav-btn', onclick: () => setNavDrawer(true),
    }, icon('menu', 18), el('span', {}, '更多'))
  );

  const main = el('main', { class: 'main', id: 'main', tabindex: '-1' });
  shellEl = el('div', { class: sidebarCollapsed ? 'shell is-collapsed' : 'shell' },
    sidebarEl, scrimEl, el('div', { class: 'workspace' }, topbarEl, main), mobNav
  );
  app.replaceChildren(shellEl);

  updateBranding();
  updateUserDisplay();
  updateSseDot(state.sseStatus);
  renderBadges();
}

function runCleanup() {
  if (typeof state.cleanup === 'function') {
    try { state.cleanup(); } catch {}
  }
  state.cleanup = null;
}

function openChangePW(first) {
  runCleanup();
  closeDrawer();
  if (first) disconnectEvents();
  activeRouteKey = '';
  const returnTo = lastHash || '#dash';
  renderChangePW(app, first, {
    onToggleTheme: toggleTheme,
    onDone: () => {
      buildLayout();
      connectEvents();
      scheduleRefreshBadges(true);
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

  const rawHash = location.hash || '#dash';
  let k = rawHash.slice(1).split('?')[0] || 'dash';
  if (k === 'pw') { openChangePW(false); return; }

  // 兼容历史别名路由 → 无缝挂载对应聚合中心页签并保留既有查询参数
  let routeFnOverride = null;
  if (k === 'supplies' || k === 'books') {
    const qsPart = rawHash.includes('?') ? rawHash.slice(rawHash.indexOf('?') + 1) : '';
    const sp = new URLSearchParams(qsPart);
    if (!sp.get('tab')) sp.set('tab', k);
    history.replaceState(null, '', `#inventory?${sp.toString()}`);
    k = 'inventory';
  } else if (k === 'departure') {
    const qsPart = rawHash.includes('?') ? rawHash.slice(rawHash.indexOf('?') + 1) : '';
    const sp = new URLSearchParams(qsPart);
    if (!sp.get('tab')) sp.set('tab', 'departure');
    history.replaceState(null, '', `#ops?${sp.toString()}`);
    k = 'ops';
    routeFnOverride = (m) => postOps(m, 'departure');
  } else if (k === 'leaves') {
    const qsPart = rawHash.includes('?') ? rawHash.slice(rawHash.indexOf('?') + 1) : '';
    const sp = new URLSearchParams(qsPart);
    if (!sp.get('tab')) sp.set('tab', 'leaves');
    history.replaceState(null, '', `#attendance?${sp.toString()}`);
    k = 'attendance';
    routeFnOverride = leaves;
  }

  const def = ALL_NAV.find(n => n.key === k);
  if (!def) { navigate('#dash'); return; }

  const switchedPage = activeRouteKey !== k;
  runCleanup();
  if (switchedPage) closeDrawer();
  activeRouteKey = k;
  lastHash = '#' + k;

  if (!$('#main')) buildLayout();
  $$('.nav-link, .mob-nav-btn[data-k]').forEach(a => a.classList.toggle('active', a.dataset.k === k));

  const main = $('#main');
  main.replaceChildren();
  if (!canAccess(def)) {
    main.append(el('section', { class: 'panel' },
      el('h1', { class: 'panel-title' }, '暂无页面权限'),
      el('p', { class: 'muted' }, def.system ? '该页面仅限校长系统账号访问。' : '当前岗位未分配该功能权限，如需使用请联系校长。')
    ));
    return;
  }

  const my = ++routeSeq;
  try {
    await (routeFnOverride || def.fn)(main);
    if (my === routeSeq) pageEnter(main);
  } catch (e) {
    if (my === routeSeq) {
      main.replaceChildren(el('section', { class: 'panel text-danger' }, e.message || '页面加载失败'));
    }
  }
}

function showLogin() {
  runCleanup();
  closeDrawer();
  closeAllOverlays();
  disconnectEvents();
  activeRouteKey = '';
  shellEl = null; sidebarEl = null; scrimEl = null; topbarEl = null; themeBtn = null; sfxBtn = null;
  sseDotEl = null; sseLabelEl = null; brandMarkEl = null; brandNameEl = null; brandSubEl = null;
  avatarEl = null; userNameEl = null; badgeEls.clear(); mobBadgeEls.clear();
  renderLogin(app, {
    onToggleTheme: toggleTheme,
    onSuccess: () => afterLogin(),
  });
}

function afterLogin() {
  if (!state.me) { showLogin(); return; }
  if (state.me.must_change) { openChangePW(true); return; }
  buildLayout();
  connectEvents();
  scheduleRefreshBadges(true);
  if (!location.hash || location.hash === '#' || location.hash === '#reg' || location.hash === '#pw') {
    history.replaceState(null, '', '#dash');
  }
  route();
}

state.openStudentDrawer = openStudentDrawer;
state.applyTheme = applyTheme;
state.onNavigate = () => route();
state.onSseStatus = updateSseDot;
state.onBranding = updateBranding;
state.onUserUpdated = updateUserDisplay;
state.refreshBadges = () => scheduleRefreshBadges(false);
function resetSessionState() {
  disconnectEvents();
  closeDrawer();
  closeAllOverlays();
  clearRecentStudents();
  invalidateMetaCache();
  if (typeof badgeTimer !== 'undefined' && badgeTimer) {
    clearTimeout(badgeTimer);
    badgeTimer = null;
  }
  state.badges = {};
  state.photoBust = '';
  state.me = null;
  try {
    if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  } catch {}
}

state.onUnauthorized = () => {
  resetSessionState();
  toast('登录已过期，请重新登录', 'warn');
  showLogin();
};

onDataChange(['settings'], async () => {
  if (!state.me || state.me.must_change) return;
  try {
    const r = await api('/api/settings', undefined, 'GET', { silent: true });
    if (r && r.settings) applySettings(r.settings);
    if (r && Array.isArray(r.student_fields) && state.me) state.me.student_fields = r.student_fields;
  } catch {}
});

window.addEventListener('hashchange', () => route());
if (window.matchMedia) {
  const mobMq = window.matchMedia('(max-width: 860px)');
  const onMobChange = (e) => {
    if (e.matches) setNavDrawer(false);
  };
  if (typeof mobMq.addEventListener === 'function') mobMq.addEventListener('change', onMobChange);
  else if (typeof mobMq.addListener === 'function') mobMq.addListener(onMobChange);
}
window.addEventListener('scroll', () => {
  if (topbarEl) topbarEl.classList.toggle('scrolled', window.scrollY > 4);
}, { passive: true });
window.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    runCommandPalette();
  } else if (e.key === 'Escape') {
    setNavDrawer(false);
  }
});
window.addEventListener('unhandledrejection', (e) => {
  console.error('[lenen] 未处理的异步错误:', e.reason);
});

async function boot() {
  applyTheme(isDark() ? 'dark' : 'light', false);
  try {
    const j = await api('/api/me');
    state.version = j.version || '';
    if (j.settings) applySettings(j.settings);
    state.me = j.user || null;
    if (state.me && Array.isArray(j.student_fields)) {
      state.me.student_fields = j.student_fields;
    }
    if (state.me) afterLogin();
    else showLogin();
  } catch (e) {
    toast(e.message || '无法连接服务器', 'err');
    showLogin();
  }
}

boot();
