// 应用入口：乐恩教育 9 大业务导航树、实时待办角标、SSE 状态指示、移动端底栏、命令面板与路由调度（零 innerHTML）
import {
  api, state, has, navigate, applySettings, connectEvents, disconnectEvents, onDataChange, fmtBytes,
  safeGet, safeSet, closeAllOverlays, clearRecentStudents, invalidateMetaCache, getHashParams,
} from './api.js';
import { icon } from './icons.js';
import { el, btn, $, $$, openCommandPalette, openDialog, toast } from './ui.js';
import { closeDrawer } from './drawer.js';
import { openStudentDrawer } from './student_drawer.js';
import { pageEnter, isSfxEnabled, toggleSfx } from './fx.js';

import { renderLogin, renderChangePW } from './pages/auth.js';
import { dash } from './pages/dash.js';
import { campusHub } from './pages/campus_hub.js';
import { classHub } from './pages/class_hub.js';
import { campusesClasses } from './pages/campuses_classes.js';
import { students } from './pages/students.js';
import { checkin } from './pages/checkin.js';
import { noshow } from './pages/noshow.js';
import { fees } from './pages/fees.js';
import { attendance, leaves } from './pages/attendance_leaves.js';
import { scores, importStudents } from './pages/scores_import.js';
import { postOps } from './pages/post_ops.js';
import { departure } from './pages/departure.js';
import { reports } from './pages/reports.js';
import { adminHub } from './pages/admin.js';

const CAMPUS_ANY_PERM = [
  'student.view', 'dorm.view', 'dorm.assign', 'dorm.manage',
  'classroom.view', 'classroom.manage', 'classroom.assign',
  'supply.record', 'book.give', 'office.manage', 'office.loan',
  'watercard.manage', 'watercard.issue',
];
const CLASS_ANY_PERM = [
  'student.view', 'classroom.view', 'classroom.manage', 'classroom.assign',
  'att.view', 'att.manual', 'att.report', 'leave.record', 'leave.close',
  'patrol.assign', 'patrol.record', 'report.view',
];

// 9 大一级业务模块 + 二级子菜单（全部权限严格对照 lib/perm.js 真实 key）
const NAV_DOMAINS = [
  {
    key: 'overview',
    label: '工作台概览',
    mobLabel: '概览',
    href: '#overview',
    ico: 'layout-dashboard',
    perm: null,
    children: [],
  },
  {
    key: 'campus-hub',
    label: '校区管理',
    mobLabel: '校区',
    href: '#campus-hub?tab=campuses',
    ico: 'building-2',
    children: [
      { key: 'campus-select', label: '校区选择', href: '#campus-hub?tab=campuses', route: 'campus-hub', param: ['tab', 'campuses'], isDefault: true, perm: CAMPUS_ANY_PERM },
      { key: 'campus-dorm-male', label: '男生宿舍', href: '#campus-hub?tab=dorm&sub=male', route: 'campus-hub', param: ['tab', 'dorm'], subParam: ['sub', 'male'], isDefaultSub: true, perm: ['dorm.view', 'dorm.assign', 'dorm.manage'] },
      { key: 'campus-dorm-female', label: '女生宿舍', href: '#campus-hub?tab=dorm&sub=female', route: 'campus-hub', param: ['tab', 'dorm'], subParam: ['sub', 'female'], perm: ['dorm.view', 'dorm.assign', 'dorm.manage'] },
      { key: 'campus-classrooms', label: '教室管理', href: '#campus-hub?tab=classrooms', route: 'campus-hub', param: ['tab', 'classrooms'], perm: ['classroom.view', 'classroom.manage', 'classroom.assign'] },
      { key: 'campus-supplies', label: '物资管理', href: '#campus-hub?tab=supplies', route: 'campus-hub', param: ['tab', 'supplies'], perm: ['student.view', 'supply.record', 'office.manage', 'office.loan', 'watercard.manage', 'watercard.issue'] },
      { key: 'campus-books', label: '教材管理', href: '#campus-hub?tab=books', route: 'campus-hub', param: ['tab', 'books'], perm: ['student.view', 'book.give'] },
    ],
  },
  {
    key: 'students',
    label: '学员管理',
    mobLabel: '学员',
    href: '#students?view=all',
    ico: 'users',
    children: [
      { key: 'stu-all', label: '学员导入', href: '#students?view=all', route: 'students', param: ['view', 'all'], isDefault: true, perm: ['student.view', 'student.import', 'student.create'] },
      { key: 'stu-campus', label: '分配校区', href: '#students?view=assign_campus', route: 'students', param: ['view', 'assign_campus'], perm: 'student.edit' },
      { key: 'stu-class', label: '分配班级', href: '#students?view=assign_class', route: 'students', param: ['view', 'assign_class'], perm: 'student.edit' },
      { key: 'stu-report-no', label: '报到号管理', href: '#students?view=report_no', route: 'students', param: ['view', 'report_no'], perm: ['student.view', 'student.edit'] },
    ],
  },
  {
    key: 'class-hub',
    label: '班级管理',
    mobLabel: '班级',
    href: '#class-hub?tab=classes',
    ico: 'clipboard-list',
    children: [
      { key: 'cls-select', label: '选择班级', href: '#class-hub?tab=classes', route: 'class-hub', param: ['tab', 'classes'], isDefault: true, perm: CLASS_ANY_PERM },
      { key: 'cls-seats', label: '指排座位', href: '#class-hub?tab=seats', route: 'class-hub', param: ['tab', 'seats'], perm: ['classroom.view', 'classroom.manage', 'classroom.assign'] },
      { key: 'cls-att', label: '学员考勤', href: '#class-hub?tab=attendance', route: 'class-hub', param: ['tab', 'attendance'], perm: ['att.view', 'att.manual', 'att.report', 'leave.record', 'leave.close'] },
      { key: 'cls-patrol', label: '班级巡查', href: '#class-hub?tab=patrol', route: 'class-hub', param: ['tab', 'patrol'], perm: ['patrol.assign', 'patrol.record', 'report.view'] },
    ],
  },
  {
    key: 'fees',
    label: '财务管理',
    mobLabel: '财务',
    href: '#fees?tab=tuition',
    ico: 'wallet',
    children: [
      { key: 'fee-tuition', label: '学员缴费', href: '#fees?tab=tuition', route: 'fees', param: ['tab', 'tuition'], isDefault: true, perm: ['fee.record', 'fee.edit'] },
      { key: 'fee-refund', label: '离校退费', href: '#fees?tab=refund', route: 'fees', param: ['tab', 'refund'], perm: ['deposit.refund', 'fee.record', 'fee.edit', 'depart.process'] },
    ],
  },
  {
    key: 'checkin',
    label: '学员到校',
    mobLabel: '到校',
    href: '#checkin?station=register',
    ico: 'scan-line',
    children: [
      { key: 'ck-reg', label: '学员报到', href: '#checkin?station=register', route: 'checkin', param: ['station', 'register'], isDefault: true, perm: ['student.view', 'student.edit', 'student.create'] },
      { key: 'ck-noshow', label: '未报到跟进', href: '#noshow', route: 'noshow', perm: ['student.view', 'student.edit', 'report.view'] },
      { key: 'ck-dorm', label: '分配宿舍', href: '#checkin?station=dorm', route: 'checkin', param: ['station', 'dorm'], perm: ['dorm.assign', 'dorm.manage'] },
      { key: 'ck-sup', label: '领取物资', href: '#checkin?station=supplies', route: 'checkin', param: ['station', 'supplies'], perm: 'supply.record' },
      { key: 'ck-bk', label: '领取教材', href: '#checkin?station=books', route: 'checkin', param: ['station', 'books'], perm: 'book.give' },
      { key: 'ck-card', label: '校园卡办理', href: '#checkin?station=card', route: 'checkin', param: ['station', 'card'], perm: ['watercard.issue', 'watercard.manage'] },
    ],
  },
  {
    key: 'campus-ops',
    label: '校园管理',
    mobLabel: '校园',
    href: '#campus-ops?tab=repairs',
    ico: 'wrench',
    children: [
      { key: 'ops-repairs', label: '维修管理', href: '#campus-ops?tab=repairs', route: 'campus-ops', param: ['tab', 'repairs'], isDefault: true, perm: ['repair.report', 'repair.handle', 'dorm.manage'] },
      { key: 'ops-patrols', label: '校园巡查', href: '#campus-ops?tab=patrols', route: 'campus-ops', param: ['tab', 'patrols'], perm: ['patrol.assign', 'patrol.record'] },
      { key: 'ops-issues', label: '问题上报', href: '#campus-ops?tab=issues', route: 'campus-ops', param: ['tab', 'issues'], perm: ['issue.report', 'issue.handle'] },
    ],
  },
  {
    key: 'departure',
    label: '学员离校',
    mobLabel: '离校',
    href: '#departure?step=supplies',
    ico: 'door-open',
    children: [
      { key: 'dep-sup', label: '物资交回', href: '#departure?step=supplies', route: 'departure', param: ['step', 'supplies'], isDefault: true, perm: 'depart.process' },
      { key: 'dep-ins', label: '离校检查', href: '#departure?step=inspect', route: 'departure', param: ['step', 'inspect'], perm: 'depart.process' },
      { key: 'dep-ref', label: '费用退还', href: '#departure?step=refund', route: 'departure', param: ['step', 'refund'], perm: ['depart.process', 'deposit.refund'] },
    ],
  },
  {
    key: 'admin',
    label: '系统管理',
    mobLabel: '系统',
    href: '#admin?tab=users',
    ico: 'settings',
    children: [
      { key: 'adm-users', label: '角色与人员', href: '#admin?tab=users', route: 'admin', param: ['tab', 'users'], altTabs: ['positions', 'audit'], isDefault: true, perm: ['admin.users', 'admin.positions', 'audit.view'] },
      { key: 'adm-reports', label: '数据报表', href: '#reports', route: 'reports', perm: 'report.view' },
      { key: 'adm-settings', label: '系统与备份', href: '#admin?tab=settings', route: 'admin', param: ['tab', 'settings'], system: true },
    ],
  },
];

// 核心路由表
const ROUTE_DEFS = {
  overview: { label: '工作台概览', perm: null, fn: dash, domain: 'overview' },
  'campus-hub': { label: '校区管理', perm: CAMPUS_ANY_PERM, fn: campusHub, domain: 'campus-hub' },
  students: { label: '学员管理', perm: ['student.view', 'student.import', 'student.create', 'student.edit'], fn: students, domain: 'students' },
  'class-hub': { label: '班级管理', perm: CLASS_ANY_PERM, fn: classHub, domain: 'class-hub' },
  fees: { label: '财务管理', perm: ['fee.record', 'fee.edit', 'deposit.refund', 'depart.process'], fn: fees, domain: 'fees' },
  checkin: { label: '学员到校', perm: ['student.view', 'student.edit', 'student.create', 'dorm.assign', 'dorm.manage', 'supply.record', 'book.give', 'watercard.issue', 'watercard.manage', 'fee.record', 'fee.edit'], fn: checkin, domain: 'checkin' },
  noshow: { label: '未报到跟进', perm: ['student.view', 'student.edit', 'report.view'], fn: noshow, domain: 'checkin' },
  'campus-ops': { label: '校园管理', perm: ['repair.report', 'repair.handle', 'patrol.assign', 'patrol.record', 'issue.report', 'issue.handle', 'dorm.manage'], fn: postOps, domain: 'campus-ops' },
  departure: { label: '学员离校', perm: ['depart.process', 'deposit.refund'], fn: departure, domain: 'departure' },
  admin: { label: '系统管理', perm: ['admin.users', 'admin.positions', 'audit.view'], allowSystem: true, fn: adminHub, domain: 'admin' },
  reports: { label: '数据报表', perm: 'report.view', fn: reports, domain: 'admin' },
  scores: { label: '成绩管理', perm: 'score.view', fn: scores, domain: 'class-hub' },
  import: { label: '学员导入', perm: 'student.import', fn: importStudents, domain: 'students' },
  'campuses-classes': { label: '校区与班级分配', perm: 'student.view', fn: campusesClasses, domain: 'students' },
  'attendance-kiosk': { label: '考勤打卡', perm: ['att.view', 'att.manual', 'att.report', 'leave.record', 'leave.close'], fn: attendance, domain: 'class-hub' },
  'leaves-compat': { label: '请假销假', perm: ['leave.record', 'leave.close'], fn: leaves, domain: 'class-hub' },
};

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
let domainEls = new Map();
let subitemEls = [];
let expandedDomains = new Set(['overview']);
let lastHash = '#overview';
let activeRouteKey = '';
let activeDomainKey = '';
let sidebarCollapsed = safeGet('lenen-sidebar', '0') === '1';
const IS_MAC = /(Mac|iPhone|iPad|iPod)/i.test(navigator.platform || navigator.userAgent || '');

function canAccess(item) {
  if (!item) return false;
  if (item.system && !(state.me && state.me.system)) return false;
  if (item.allowSystem && state.me && state.me.system) return true;
  if (item.perm && !has(item.perm)) return false;
  return true;
}

function visibleDomainChildren(domain) {
  return (domain.children || []).filter(canAccess);
}

function canAccessDomain(domain) {
  if (!domain.children || !domain.children.length) return canAccess(domain);
  return visibleDomainChildren(domain).length > 0;
}

function defaultHrefForDomain(domain) {
  if (!domain.children || !domain.children.length) return domain.href;
  const kids = visibleDomainChildren(domain);
  return kids.length ? kids[0].href : domain.href;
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
  const items = [];
  for (const d of NAV_DOMAINS) {
    if (!canAccessDomain(d)) continue;
    if (!d.children.length) {
      items.push({ key: d.href.slice(1), label: d.label, group: '主导航', ico: d.ico });
    } else {
      for (const ch of visibleDomainChildren(d)) {
        items.push({ key: ch.href.slice(1), label: `${d.label} · ${ch.label}`, group: d.label, ico: d.ico });
      }
    }
  }
  if (has('score.view')) items.push({ key: 'scores', label: '成绩管理', group: '班级管理', ico: 'clipboard-list' });
  if (has('student.import')) items.push({ key: 'import', label: '批量导入学员', group: '学员管理', ico: 'file-spreadsheet' });
  return items;
}

function updateBranding(cfg = state.settings) {
  const org = (cfg && cfg.org_name) || '乐恩教育';
  const camp = (cfg && cfg.camp_name) || '教务与校园办公系统';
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
  const campusOpsCount = (Number(b.openRepairs) || 0) + (Number(b.pendingPatrols) || 0) + (Number(b.openIssues) || 0);
  setOne('checkin', b.checkin, '');
  setOne('campus-hub', b.dormReady, 'is-info');
  setOne('campus-ops', campusOpsCount, ((Number(b.openRepairs) || 0) + (Number(b.openIssues) || 0)) > 0 ? 'is-danger' : '');
  setOne('departure', b.departing, '');
  setOne('class-hub', b.leaves, (b.overdueLeaves || 0) > 0 ? 'is-danger' : '');
  setOne('admin', b.pendingUsers, 'is-danger');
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
  if (has(['student.view', 'student.edit', 'student.create'])) list.push({ ico: 'scan-line', label: '打开学员到校报到工作台', keywords: 'baodao checkin daoxiao', hint: '5站流水线', run: () => navigate('#checkin', { station: 'register' }) });
  if (has(['student.view', 'student.import'])) list.push({ ico: 'users', label: '学员管理 / 学员导入', keywords: 'xueyuan xuesheng student dangan daoru', run: () => navigate('#students', { view: 'all' }) });
  if (has(['student.view', 'student.edit'])) list.push({ ico: 'tag', label: '报到号批量管理', keywords: 'baodaohao report no bianhao', run: () => navigate('#students', { view: 'report_no' }) });
  if (has(CAMPUS_ANY_PERM)) list.push({ ico: 'building-2', label: '校区管理（宿舍/教室/物资/教材）', keywords: 'xiaoqu campus sushe jiaoshi wuzi', run: () => navigate('#campus-hub', { tab: 'campuses' }) });
  if (has(['dorm.view', 'dorm.assign', 'dorm.manage'])) {
    list.push({ ico: 'bed-double', label: '男生宿舍管理', keywords: 'nansheng sushe dorm male', run: () => navigate('#campus-hub', { tab: 'dorm', sub: 'male' }) });
    list.push({ ico: 'bed-double', label: '女生宿舍管理', keywords: 'nvsheng sushe dorm female', run: () => navigate('#campus-hub', { tab: 'dorm', sub: 'female' }) });
  }
  if (has(CLASS_ANY_PERM)) list.push({ ico: 'clipboard-list', label: '班级管理（选班/排座/考勤/巡查）', keywords: 'banji class zuowei kaoqin xuncha', run: () => navigate('#class-hub', { tab: 'classes' }) });
  if (has(['classroom.view', 'classroom.manage', 'classroom.assign'])) list.push({ ico: 'grid', label: '打开班级指排座位', keywords: 'jiaoshi zuowei classroom seat paizuo', run: () => navigate('#class-hub', { tab: 'seats' }) });
  if (has(['att.view', 'att.manual'])) list.push({ ico: 'maximize-2', label: '进入全屏考勤打卡模式', keywords: 'kiosk att kaoqin', hint: '大屏打卡', run: () => navigate('#attendance', { kiosk: '1' }) });
  if (has(['att.report', 'att.view', 'att.manual'])) list.push({ ico: 'clipboard-check', label: '打开学员考勤上报（5秒点名）', keywords: 'kaoqin shangbao dianming att report', hint: '点名上报', run: () => navigate('#class-hub', { tab: 'attendance' }) });
  if (has(['fee.record', 'fee.edit'])) list.push({ ico: 'wallet', label: '财务管理 · 学员缴费', keywords: 'caiwu jiaofei fee tuition', run: () => navigate('#fees', { tab: 'tuition' }) });
  if (has(['deposit.refund', 'fee.record', 'fee.edit', 'depart.process'])) list.push({ ico: 'receipt', label: '财务管理 · 离校退费结算', keywords: 'tuifei refund lixiao yajin', run: () => navigate('#fees', { tab: 'refund' }) });
  if (has(['repair.report', 'repair.handle'])) list.push({ ico: 'wrench', label: '校园管理 · 维修管理', keywords: 'weixiu repair baoxiu', run: () => navigate('#campus-ops', { tab: 'repairs' }) });
  if (has(['patrol.assign', 'patrol.record'])) list.push({ ico: 'map-pin', label: '校园管理 · 校园巡查', keywords: 'xuncha patrol daka', run: () => navigate('#campus-ops', { tab: 'patrols' }) });
  if (has(['issue.report', 'issue.handle'])) list.push({ ico: 'flag', label: '校园管理 · 问题上报', keywords: 'wenti issue shangbao', run: () => navigate('#campus-ops', { tab: 'issues' }) });
  if (has('depart.process')) list.push({ ico: 'door-open', label: '学员离校办理', keywords: 'lixiao departure tuisheng', run: () => navigate('#departure', { step: 'supplies' }) });
  if (has('report.view')) list.push({ ico: 'bar-chart-3', label: '数据报表与收银对账', keywords: 'reconcile duizhang report baobiao', run: () => navigate('#reports', { tab: 'reconcile' }) });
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

function syncNavHighlight() {
  const rawHash = location.hash || '#overview';
  const hashKey = rawHash.slice(1).split('?')[0] || 'overview';
  const qs = new URLSearchParams(rawHash.includes('?') ? rawHash.slice(rawHash.indexOf('?') + 1) : '');
  const def = ROUTE_DEFS[hashKey];
  const curDomain = (def && def.domain) || activeDomainKey || hashKey;

  if (curDomain) expandedDomains.add(curDomain);

  for (const [dKey, domEl] of domainEls) {
    const isAct = dKey === curDomain;
    domEl.classList.toggle('active', isAct);
    domEl.classList.toggle('expanded', expandedDomains.has(dKey));
    const head = domEl.querySelector('.nav-domain-head');
    if (head && head.tagName === 'BUTTON') {
      head.setAttribute('aria-expanded', String(expandedDomains.has(dKey)));
    }
  }

  for (const entry of subitemEls) {
    const { node, child } = entry;
    let matched = false;
    if (child.route === hashKey) {
      if (!child.param) {
        matched = true;
      } else {
        const [pKey, pVal] = child.param;
        const actual = qs.get(pKey) || '';
        if (actual === pVal) matched = true;
        else if (child.altTabs && child.altTabs.includes(actual)) matched = true;
        else if (!actual && child.isDefault) matched = true;
        else if (child.route === 'checkin' && pKey === 'station') {
          const legacyStep = qs.get('step') || '';
          if (legacyStep && (legacyStep === pVal || (pVal === 'card' && legacyStep === 'watercard'))) matched = true;
        }
        if (matched && child.subParam) {
          const [spKey, spVal] = child.subParam;
          const spActual = qs.get(spKey) || '';
          matched = spActual === spVal || (!spActual && !!child.isDefaultSub);
        }
      }
    } else if (hashKey === 'import' && child.key === 'stu-all') {
      matched = true;
    } else if ((hashKey === 'attendance' || hashKey === 'attendance-kiosk' || hashKey === 'leaves-compat') && child.key === 'cls-att') {
      matched = true;
    }
    node.classList.toggle('active', matched);
  }

  $$('.mob-nav-btn[data-k]').forEach(a => a.classList.toggle('active', a.dataset.k === curDomain));
}

function buildLayout() {
  badgeEls = new Map();
  mobBadgeEls = new Map();
  domainEls = new Map();
  subitemEls = [];

  const treeNodes = [];
  for (const d of NAV_DOMAINS) {
    if (!canAccessDomain(d)) continue;
    const kids = visibleDomainChildren(d);
    const badge = el('span', { class: 'nav-badge', hidden: true });
    badgeEls.set(d.key, badge);

    let headNode;
    let subListNode = null;

    if (!kids.length) {
      headNode = el('a', {
        href: d.href,
        class: 'nav-domain-head',
        'data-k': d.key,
        title: d.label,
        'aria-label': d.label,
        onclick: () => setNavDrawer(false),
      }, icon(d.ico, 16), el('span', { class: 'nav-label' }, d.label), badge);
    } else {
      headNode = el('button', {
        type: 'button',
        class: 'nav-domain-head',
        'data-k': d.key,
        title: d.label,
        'aria-label': d.label,
        'aria-expanded': String(expandedDomains.has(d.key)),
        onclick: () => {
          const domNode = domainEls.get(d.key);
          const isCur = activeDomainKey === d.key;
          if (isCur && !sidebarCollapsed) {
            if (expandedDomains.has(d.key)) expandedDomains.delete(d.key);
            else expandedDomains.add(d.key);
            if (domNode) domNode.classList.toggle('expanded', expandedDomains.has(d.key));
            headNode.setAttribute('aria-expanded', String(expandedDomains.has(d.key)));
          } else {
            expandedDomains.add(d.key);
            if (domNode) domNode.classList.add('expanded');
            headNode.setAttribute('aria-expanded', 'true');
            setNavDrawer(false);
            navigate(defaultHrefForDomain(d));
          }
        },
      },
        icon(d.ico, 16),
        el('span', { class: 'nav-label' }, d.label),
        badge,
        el('span', { class: 'nav-domain-chevron', 'aria-hidden': 'true' }, icon('chevron-right', 13))
      );

      const subNodes = kids.map(ch => {
        const a = el('a', {
          href: ch.href,
          class: 'nav-subitem',
          title: ch.label,
          onclick: () => setNavDrawer(false),
        }, el('span', {}, ch.label));
        subitemEls.push({ node: a, child: ch, domainKey: d.key });
        return a;
      });
      subListNode = el('div', { class: 'nav-sublist' }, ...subNodes);
    }

    const domEl = el('div', {
      class: `nav-domain${expandedDomains.has(d.key) ? ' expanded' : ''}`,
      'data-domain': d.key,
    }, headNode, subListNode);
    domainEls.set(d.key, domEl);
    treeNodes.push(domEl);
  }

  brandMarkEl = el('span', { class: 'brand-mark', 'aria-hidden': 'true' }, '乐');
  brandNameEl = el('div', { class: 'brand-name' }, '乐恩教育');
  brandSubEl = el('div', { class: 'brand-sub' }, '教务与校园办公系统');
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
    el('nav', { class: 'nav-scroll' }, el('div', { class: 'nav-tree' }, ...treeNodes)),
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

  // 移动端底部 4+1 快捷栏（外勤/后期角色自适应优先展示校园与班级）
  const isFieldRole = has(['repair.handle', 'patrol.record', 'issue.report', 'att.report']) && !has('admin.users');
  const preferredMob = isFieldRole
    ? ['campus-ops', 'class-hub', 'campus-hub', 'students', 'overview']
    : ['overview', 'checkin', 'campus-hub', 'class-hub', 'students', 'fees', 'campus-ops', 'departure'];
  const mobItems = [];
  for (const key of preferredMob) {
    if (mobItems.length >= 4) break;
    const dom = NAV_DOMAINS.find(x => x.key === key && canAccessDomain(x));
    if (dom) mobItems.push(dom);
  }
  const mobNav = el('nav', { class: 'mob-nav no-print', 'aria-label': '快捷导航' },
    ...mobItems.map(dom => {
      const mBadge = el('span', { class: 'mob-badge', hidden: true });
      mobBadgeEls.set(dom.key, mBadge);
      return el('a', {
        href: defaultHrefForDomain(dom),
        class: 'mob-nav-btn',
        'data-k': dom.key,
        onclick: () => setNavDrawer(false),
      }, icon(dom.ico, 18), mBadge, el('span', {}, dom.mobLabel || dom.label.slice(0, 2)));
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
  syncNavHighlight();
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
  activeDomainKey = '';
  const returnTo = lastHash || '#overview';
  renderChangePW(app, first, {
    onToggleTheme: toggleTheme,
    onDone: () => {
      buildLayout();
      connectEvents();
      scheduleRefreshBadges(true);
      if (location.hash === '#pw' || !location.hash) navigate('#overview');
      else route();
    },
    onCancel: () => {
      buildLayout();
      navigate(returnTo === '#pw' ? '#overview' : returnTo);
    },
  });
}

function resolveLegacyHash(rawHash) {
  let k = rawHash.slice(1).split('?')[0] || 'overview';
  const qsPart = rawHash.includes('?') ? rawHash.slice(rawHash.indexOf('?') + 1) : '';
  const sp = new URLSearchParams(qsPart);

  const rewrite = (targetKey) => {
    const qs = sp.toString();
    history.replaceState(null, '', qs ? `#${targetKey}?${qs}` : `#${targetKey}`);
    return targetKey;
  };

  if (k === 'dash') return rewrite('overview');
  if (k === 'dorm' || k === 'classrooms' || k === 'supplies' || k === 'books') {
    if (!sp.get('tab')) sp.set('tab', k);
    return rewrite('campus-hub');
  }
  if (k === 'inventory') {
    const t = sp.get('tab') || 'supplies';
    if (t === 'books') {
      sp.set('tab', 'books');
    } else if (t === 'office') {
      sp.set('tab', 'supplies');
      sp.set('sub', 'office');
    } else if (t === 'watercards' || t === 'cards') {
      sp.set('tab', 'supplies');
      sp.set('sub', 'cards');
    } else {
      sp.set('tab', 'supplies');
    }
    return rewrite('campus-hub');
  }
  if (k === 'classes') {
    if (sp.get('tab') === 'assign') return 'campuses-classes';
    if (!sp.get('tab')) sp.set('tab', 'classes');
    return rewrite('class-hub');
  }
  if (k === 'attendance') {
    if (sp.get('kiosk') === '1') return 'attendance-kiosk';
    const origTab = sp.get('tab') || '';
    if (origTab === 'leaves') return 'leaves-compat';
    if (origTab && origTab !== 'attendance' && !sp.get('att_tab')) {
      sp.set('att_tab', origTab);
    }
    sp.set('tab', 'attendance');
    return rewrite('class-hub');
  }
  if (k === 'leaves') return 'leaves-compat';
  if (k === 'ops') {
    if (sp.get('tab') === 'departure') {
      sp.delete('tab');
      return rewrite('departure');
    }
    return rewrite('campus-ops');
  }
  if (k === 'users' || k === 'positions' || k === 'audit' || k === 'settings') {
    sp.set('tab', k);
    return rewrite('admin');
  }
  return k;
}

let routeSeq = 0;
async function route() {
  if (!state.me) { showLogin(); return; }
  if (state.me.must_change) { openChangePW(true); return; }

  const rawHash = location.hash || '#overview';
  const rawKey = rawHash.slice(1).split('?')[0] || 'overview';
  if (rawKey === 'pw') { openChangePW(false); return; }

  const k = resolveLegacyHash(rawHash);
  const def = ROUTE_DEFS[k];
  if (!def) { navigate('#overview'); return; }

  const switchedPage = activeRouteKey !== k;
  runCleanup();
  if (switchedPage) closeDrawer();
  activeRouteKey = k;
  activeDomainKey = def.domain || k;
  lastHash = location.hash || ('#' + k);

  if (!$('#main')) buildLayout();
  syncNavHighlight();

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
    await def.fn(main);
    if (my === routeSeq) {
      pageEnter(main);
      syncNavHighlight();
    }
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
  activeDomainKey = '';
  shellEl = null; sidebarEl = null; scrimEl = null; topbarEl = null; themeBtn = null; sfxBtn = null;
  sseDotEl = null; sseLabelEl = null; brandMarkEl = null; brandNameEl = null; brandSubEl = null;
  avatarEl = null; userNameEl = null; badgeEls.clear(); mobBadgeEls.clear(); domainEls.clear(); subitemEls = [];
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
    history.replaceState(null, '', '#overview');
  }
  route();
}

state.openStudentDrawer = openStudentDrawer;
state.applyTheme = applyTheme;
state.onNavigate = () => route();
state.syncNavHighlight = syncNavHighlight;
state.onSseStatus = updateSseDot;
state.onBranding = updateBranding;
state.onUserUpdated = updateUserDisplay;
state.refreshBadges = () => scheduleRefreshBadges(true);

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
