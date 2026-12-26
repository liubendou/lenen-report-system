// 概览工作台：角色感知待办行动条、KPI、图表、快捷入口与实时动态（SSE 自动刷新）
import {
  api, state, has, fmtDT, fmtMoney, navigate, todaySh, onDataChange,
} from '../api.js';
import { icon } from '../icons.js';
import {
  el, btn, pageHeader, emptyState, skeletonRows, svgDonut, svgRing, formatAuditDetail, formatAuditAction,
} from '../ui.js';
import { staggerIn, countUp } from '../fx.js';
import { buildReportDateBanner } from './noshow.js';

function kpiCard(label, value, icoName, opts = {}, animate = true) {
  const fmt = opts.format || (v => String(Math.round(v)));
  const valNode = el('div', { class: 'kpi-val' }, animate ? '0' : fmt(value));
  const tag = opts.onClick ? 'button' : 'div';
  const card = el(tag, {
    class: 'kpi',
    type: opts.onClick ? 'button' : undefined,
    'data-clickable': opts.onClick ? 'true' : undefined,
    onclick: opts.onClick,
  },
    el('div', { class: 'kpi-label' }, el('span', {}, label), icon(icoName, 16)),
    valNode,
    opts.sub ? el('div', { class: 'kpi-sub num' }, opts.sub) : null
  );
  if (animate) requestAnimationFrame(() => countUp(valNode, value, fmt));
  return card;
}

function todoCard(label, count, tone, icoName, hint, onClick) {
  const n = Number(count) || 0;
  return el('button', {
    type: 'button',
    class: n > 0 ? 'todo-card has-items' : 'todo-card',
    'data-tone': tone,
    onclick: onClick,
  },
    el('div', { class: 'flex-1', style: 'min-width:0' },
      el('div', { class: 'row gap-1', style: 'font-weight:600;font-size:var(--text-sm)' }, icon(icoName, 15), el('span', {}, label)),
      el('div', { class: 'muted-sm', style: 'margin-top:2px' }, n > 0 ? hint : '暂无待办')
    ),
    el('div', { class: 'todo-cnt' }, String(n))
  );
}

export async function dash(m) {
  const headSub = el('p', {}, `今日 ${todaySh()}（北京时间）· 实时待办随多端同步更新`);
  const topActions = [];
  if (has('student.edit')) topActions.push(btn('学员报到', { iconName: 'scan-line', onClick: () => navigate('#checkin', { station: 'register' }) }));
  if (has('att.view')) topActions.push(btn('全屏打卡', { variant: 'outline', iconName: 'maximize-2', onClick: () => navigate('#attendance', { kiosk: '1' }) }));
  if (has('dorm.assign')) topActions.push(btn('男生宿舍', { variant: 'outline', iconName: 'grid', onClick: () => navigate('#campus-hub', { tab: 'dorm', sub: 'male' }) }));
  if (has('dorm.assign')) topActions.push(btn('女生宿舍', { variant: 'outline', iconName: 'grid', onClick: () => navigate('#campus-hub', { tab: 'dorm', sub: 'female' }) }));

  const header = el('header', { class: 'page-head' },
    el('div', {}, el('h1', {}, '工作台概览'), headSub),
    topActions.length ? el('div', { class: 'row gap-2 no-print' }, ...topActions) : null
  );

  const body = el('div', { class: 'stack' }, skeletonRows(4));
  m.append(header, body);

  let firstRender = true;
  let seq = 0;

  async function load(silent = false) {
    const my = ++seq;
    let d;
    try {
      d = await api('/api/dash', undefined, 'GET', { silent });
    } catch (e) {
      if (my !== seq) return;
      if (firstRender) body.replaceChildren(el('div', { class: 'panel text-danger' }, e.message));
      return;
    }
    if (my !== seq) return;

    const animate = firstRender;
    firstRender = false;
    const q = d.queues || {};
    const who = (state.me && state.me.name) ? `${state.me.name}，` : '';
    const todayTip = q.todayCheckins !== undefined ? ` · 今日已报到 ${q.todayCheckins} 人` : '';
    headSub.textContent = `${who}今日 ${d.date || todaySh()}（北京时间）${todayTip}`;

    const blocks = [];

    // 0. 冷启动 / 新期开营 4 步向导（无宿舍或无学员时自动出现，完成即隐）
    const totalStudents = Array.isArray(d.byStatus) ? d.byStatus.reduce((s, x) => s + (Number(x.n) || 0), 0) : -1;
    const totalRooms = d.dorms ? Number(d.dorms.rooms) || 0 : -1;
    const arrivedCnt = Array.isArray(d.byStatus)
      ? d.byStatus.filter(x => x.status !== '已导入').reduce((s, x) => s + (Number(x.n) || 0), 0)
      : 0;
    if ((totalStudents === 0 || totalRooms === 0) && has(['student.view', 'dorm.manage', 'student.import'])) {
      const stepCard = (num, title, desc, done, onClick) => el('button', {
        type: 'button',
        class: done ? 'onboard-step is-done' : 'onboard-step',
        onclick: onClick,
      },
        el('span', { class: 'onboard-step-num' }, done ? `✓ 第 ${num} 步 · 已完成` : `第 ${num} 步`),
        el('strong', {}, title),
        el('span', { class: 'muted-sm' }, desc)
      );
      blocks.push(el('section', { class: 'onboard-guide', 'aria-label': '新期开营初始化向导' },
        el('div', { class: 'row-between', style: 'flex-wrap:wrap;gap:6px' },
          el('strong', {}, '新期开营 4 步快速上手向导'),
          el('span', { class: 'muted-sm' }, '按从左到右顺序配置，全部完成后此引导自动收起')
        ),
        el('div', { class: 'onboard-steps' },
          stepCard(1, '建校区、男女宿舍与教室', '先创建校区，再建男生/女生宿舍、教室、物资与教材库', totalRooms > 0, () => navigate('#campus-hub', { tab: 'campuses' })),
          stepCard(2, '创建集训班级', '创建班级并绑定校区与班主任，再绑定教室', false, () => navigate('#class-hub', { tab: 'classes' })),
          stepCard(3, '导入学员并分校区/分班', '批量导入名单，按学校/房型/招生主管树形分校区与分班', totalStudents > 0, () => navigate('#students', { view: 'all' })),
          stepCard(4, '财务收费与现场报到', '先登记学费/住宿费，再按顺序办理报到、分宿、领物资教材', arrivedCnt > 0, () => navigate('#fees', { tab: 'tuition' }))
        )
      ));
    }

    // 0.5 报到日期进度与未报到联系提醒条
    if (has(['student.view', 'student.edit', 'report.view'])) {
      blocks.push(buildReportDateBanner({
        reportDate: d.report_date || (state.settings && state.settings.report_date) || '',
        todayStr: d.date || todaySh(),
        unarrived: q.unarrived || 0,
        uncontacted: q.unarrivedUncontacted || 0,
        late: q.lateArrival || 0,
        quit: q.quitCount || 0,
        arrivedToday: q.todayCheckins || 0,
        onDateSaved: () => load(true),
      }));
    }

    // 1. 角色感知待办行动条
    const todos = [];
    if (has(['student.view', 'student.edit', 'report.view']) && q.unarrivedUncontacted !== undefined && (d.report_date || q.unarrived > 0)) {
      todos.push(todoCard('未报到待联系', q.unarrivedUncontacted, 'warn', 'phone', `共 ${q.unarrived || 0} 人未报到（晚到 ${q.lateArrival || 0} · 退报 ${q.quitCount || 0}）`, () => navigate('#noshow', { status: '__none__' })));
    }
    if (has('admin.users') && q.pendingUsers !== undefined) {
      todos.push(todoCard('待激活员工', q.pendingUsers, 'danger', 'user-cog', '前往分配岗位', () => navigate('#admin', { tab: 'users', status: 'pending' })));
    }
    if (has(['student.view', 'fee.record']) && q.unpaidCheckin !== undefined) {
      todos.push(todoCard('报到中待缴费', q.unpaidCheckin, 'warn', 'wallet', '前往财务收费专区', () => navigate('#fees', { tab: 'tuition', filter: 'arrears' })));
    }
    if (has('dorm.assign') && q.readyForDorm !== undefined) {
      todos.push(todoCard('已缴齐待分宿', q.readyForDorm, 'info', 'bed-double', '前往到校分配宿舍', () => navigate('#checkin', { station: 'dorm' })));
    }
    if (has('att.view') && d.attendance) {
      todos.push(todoCard('今日未打卡', d.attendance.missingTotal, 'warn', 'fingerprint', '查看缺勤与补卡', () => navigate('#class-hub', { tab: 'attendance', state: '缺勤' })));
    }
    if (has(['leave.record', 'leave.close']) && q.overdueLeaves !== undefined) {
      todos.push(todoCard('超期未销假', q.overdueLeaves, 'danger', 'alert-triangle', '联系学生并销假', () => navigate('#attendance', { tab: 'leaves', overdue: '1' })));
    }
    if (has('depart.process') && q.departing !== undefined) {
      todos.push(todoCard('离校办理中', q.departing, 'warn', 'door-open', '物资交回与离校检查', () => navigate('#departure', { step: 'supplies' })));
    }
    if (has('deposit.refund') && q.departing !== undefined) {
      todos.push(todoCard('待离校退费', q.departing, 'info', 'receipt', '前往财务离校退费', () => navigate('#fees', { tab: 'refund' })));
    }
    if (has(['repair.report', 'repair.handle']) && q.openRepairs !== undefined) {
      todos.push(todoCard('待处理维修', q.openRepairs, 'warn', 'wrench', '查看并跟进维修', () => navigate('#campus-ops', { tab: 'repairs' })));
    }
    if (has(['patrol.assign', 'patrol.record']) && q.pendingPatrols !== undefined) {
      todos.push(todoCard('待完成巡查', q.pendingPatrols, 'info', 'clipboard-list', '前往校园巡查', () => navigate('#campus-ops', { tab: 'patrols' })));
    }
    if (has(['issue.report', 'issue.handle']) && q.openIssues !== undefined) {
      todos.push(todoCard('待处理问题', q.openIssues, 'danger', 'alert-triangle', '查看并结案问题', () => navigate('#campus-ops', { tab: 'issues' })));
    }
    if (todos.length) {
      blocks.push(el('section', { class: 'todo-grid', 'aria-label': '待办队列' }, ...todos));
    }

    // 2. 常用快捷入口条
    const shortcuts = [];
    if (has('student.view')) shortcuts.push(btn('校区管理', { size: 'sm', variant: 'outline', iconName: 'building-2', onClick: () => navigate('#campus-hub', { tab: 'campuses' }) }));
    if (has('student.view')) shortcuts.push(btn('班级管理', { size: 'sm', variant: 'outline', iconName: 'users', onClick: () => navigate('#class-hub', { tab: 'classes' }) }));
    if (has('fee.record')) shortcuts.push(btn('学员缴费', { size: 'sm', variant: 'outline', iconName: 'wallet', onClick: () => navigate('#fees', { tab: 'tuition' }) }));
    if (has('deposit.refund')) shortcuts.push(btn('离校退费', { size: 'sm', variant: 'outline', iconName: 'receipt', onClick: () => navigate('#fees', { tab: 'refund' }) }));
    if (has('report.view')) shortcuts.push(btn('收银对账', { size: 'sm', variant: 'outline', iconName: 'file-spreadsheet', onClick: () => navigate('#reports', { tab: 'reconcile' }) }));
    if (has('student.import')) shortcuts.push(btn('学员管理与导入', { size: 'sm', variant: 'outline', iconName: 'upload', onClick: () => navigate('#students', { view: 'all' }) }));
    if (has('student.edit')) shortcuts.push(btn('报到号管理', { size: 'sm', variant: 'outline', iconName: 'tag', onClick: () => navigate('#students', { view: 'report_no' }) }));
    if (has('supply.record')) shortcuts.push(btn('物资管理', { size: 'sm', variant: 'outline', iconName: 'package', onClick: () => navigate('#campus-hub', { tab: 'supplies' }) }));
    if (has('book.give')) shortcuts.push(btn('教材管理', { size: 'sm', variant: 'outline', iconName: 'book-open', onClick: () => navigate('#campus-hub', { tab: 'books' }) }));
    if (has('score.import')) shortcuts.push(btn('成绩导入', { size: 'sm', variant: 'outline', iconName: 'clipboard-list', onClick: () => navigate('#scores') }));
    if (has(['repair.report', 'repair.handle', 'patrol.assign', 'patrol.record', 'issue.report', 'issue.handle'])) {
      shortcuts.push(btn('校园管理', { size: 'sm', variant: 'outline', iconName: 'wrench', onClick: () => navigate('#campus-ops', { tab: 'repairs' }) }));
    }
    if (has('att.report')) {
      shortcuts.push(btn('考勤上报', { size: 'sm', variant: 'outline', iconName: 'clipboard-list', onClick: () => navigate('#class-hub', { tab: 'attendance', att_tab: 'report' }) }));
    }
    if (state.me && state.me.system) shortcuts.push(btn('系统与备份', { size: 'sm', variant: 'outline', iconName: 'settings', onClick: () => navigate('#admin', { tab: 'settings' }) }));
    if (shortcuts.length) {
      blocks.push(el('div', { class: 'row gap-2' }, ...shortcuts));
    }

    // 3. 学生状态 6 格 KPI
    if (d.byStatus) {
      const cnt = (st) => (d.byStatus.find(x => x.status === st) || {}).n || 0;
      const goSt = (st) => {
        if (!has('student.view')) return;
        navigate('#students', { status: st });
      };
      const kpiGrid = el('section', { class: 'grid-kpi', 'aria-label': '学生状态统计' },
        kpiCard('在训学生', cnt('在训'), 'users', { onClick: () => goSt('在训') }, animate),
        kpiCard('报到中', cnt('报到中'), 'scan-line', {
          sub: q.todayCheckins ? `今日新报到 ${q.todayCheckins} 人` : '缴费或分宿待完成',
          onClick: () => goSt('报到中'),
        }, animate),
        kpiCard('已导入未报到', cnt('已导入'), 'file-spreadsheet', { onClick: () => goSt('已导入') }, animate),
        kpiCard('请假中', cnt('请假中'), 'calendar-minus', { onClick: () => goSt('请假中') }, animate),
        kpiCard('离校办理中', cnt('离校办理中'), 'door-open', { onClick: () => goSt('离校办理中') }, animate),
        kpiCard('已离校', cnt('已离校'), 'check-circle', { onClick: () => goSt('已离校') }, animate)
      );
      blocks.push(kpiGrid);
      if (animate) requestAnimationFrame(() => staggerIn([...kpiGrid.children], 22));
    }

    // 4. 考勤进度 + 人数分布
    const midRow = [];
    if (d.attendance) {
      const a = d.attendance;
      const pct = a.total > 0 ? Math.round((a.present / a.total) * 100) : 0;
      const ringBtn = el('button', {
        type: 'button',
        style: 'border:0;background:transparent;padding:0;cursor:pointer',
        title: '打开今日考勤',
        onclick: () => navigate('#attendance'),
      }, svgRing(pct, pct + '%', '出勤率'));

      const missingWrap = a.missing.length
        ? el('div', { class: 'row gap-1 mt-1' },
            ...a.missing.slice(0, 18).map(s => el('button', {
              type: 'button',
              class: 'qp-btn fs-xs',
              style: 'padding:2px 8px',
              onclick: () => state.openStudentDrawer && state.openStudentDrawer(s.id, { tab: 'att' }),
            }, s.name)),
            a.missingTotal > 18 ? el('span', { class: 'muted-sm' }, `等共 ${a.missingTotal} 人`) : null
          )
        : el('p', { class: 'muted', style: 'margin:0;line-height:1.6' }, a.total === 0 ? '暂无在训学员' : '今日全员已出勤或已请假');

      midRow.push(el('section', { class: 'panel' },
        el('div', { class: 'panel-head' },
          el('div', {}, el('h2', { class: 'panel-title' }, '今日考勤进度'), el('p', { class: 'panel-sub' }, `应到 ${a.total} · 出勤 ${a.present} · 请假 ${a.leave} · 缺勤 ${a.missingTotal}`)),
          has('att.view') ? btn('打开考勤', { size: 'sm', variant: 'outline', onClick: () => navigate('#attendance') }) : null
        ),
        el('div', { class: 'ring-wrap' },
          ringBtn,
          el('div', { class: 'flex-1', style: 'min-width:180px' },
            el('div', { style: 'font-weight:500;margin-bottom:4px' }, a.missingTotal ? `未打卡名单（点击查看档案/电话）` : '缺勤情况'),
            missingWrap
          )
        )
      ));
    }

    if (d.byStatus) {
      const cnt = (st) => (d.byStatus.find(x => x.status === st) || {}).n || 0;
      const total = d.byStatus.reduce((s, x) => s + x.n, 0);
      midRow.push(el('section', { class: 'panel' },
        el('div', { class: 'panel-head' },
          el('div', {}, el('h2', { class: 'panel-title' }, '人数分布'), el('p', { class: 'panel-sub' }, '当前可见数据范围内的全部学生')),
          has('student.view') ? btn('全部学员', { size: 'sm', variant: 'outline', onClick: () => navigate('#students', { view: 'all' }) }) : null
        ),
        svgDonut([
          { label: '在训', value: cnt('在训'), color: 'var(--primary)' },
          { label: '报到中', value: cnt('报到中'), color: '#d97706' },
          { label: '已导入', value: cnt('已导入'), color: '#94a3b8' },
          { label: '请假/离校中', value: cnt('请假中') + cnt('离校办理中'), color: '#e07a5f' },
          { label: '已离校', value: cnt('已离校'), color: '#16a34a' },
        ], total, '总人数')
      ));
    }
    if (midRow.length) blocks.push(el('div', { class: midRow.length > 1 ? 'grid-dash' : '' }, ...midRow));

    // 5. 收费汇总 + 宿舍床位
    const botRow = [];
    if (d.fees) {
      const sumTotal = d.fees.reduce((s, x) => s + (x.paid_sum || 0), 0);
      const maxSum = Math.max(1, ...d.fees.map(x => x.paid_sum || 0));
      const list = el('div', { class: 'bar-list' }, ...d.fees.map(f => {
        const pct = Math.round(((f.paid_sum || 0) / maxSum) * 100);
        const fill = el('div', { class: 'bar-fill', style: animate ? 'width:0%' : `width:${pct}%` });
        if (animate) requestAnimationFrame(() => { fill.style.width = pct + '%'; });
        return el('div', {},
          el('div', { class: 'bar-item-head' },
            el('span', {}, el('strong', {}, f.item), el('span', { class: 'muted num' }, ` · 已缴 ${f.paid_n} 人`)),
            el('span', { class: 'num', style: 'font-weight:600' }, fmtMoney(f.paid_sum))
          ),
          el('div', { class: 'bar-track' }, fill)
        );
      }));
      botRow.push(el('section', { class: 'panel' },
        el('div', { class: 'panel-head' },
          el('div', {}, el('h2', { class: 'panel-title' }, '收费汇总'), el('p', { class: 'panel-sub num' }, `已收合计 ${fmtMoney(sumTotal)}`)),
          el('div', { class: 'row gap-1' },
            btn('日结对账', { size: 'sm', variant: 'outline', onClick: () => navigate('#reports', { tab: 'reconcile' }) }),
            btn('详细报表', { size: 'sm', variant: 'ghost', onClick: () => navigate('#reports') })
          )
        ),
        list
      ));
    }

    if (d.dorms) {
      const dm = d.dorms;
      const badBeds = dm.badBeds != null
        ? Number(dm.badBeds)
        : Math.max(0, (dm.total || 0) - (dm.used || 0) - (dm.freeM || 0) - (dm.freeF || 0));
      const usableTotal = Math.max(0, (dm.total || 0) - badBeds);
      const occPct = usableTotal > 0 ? Math.round((dm.used / usableTotal) * 100) : 0;
      botRow.push(el('section', { class: 'panel' },
        el('div', { class: 'panel-head' },
          el('div', {}, el('h2', { class: 'panel-title' }, '宿舍床位'), el('p', { class: 'panel-sub num' }, `共 ${dm.rooms} 间 · 可用已住 ${dm.used}/${usableTotal}${badBeds > 0 ? `（停用/故障 ${badBeds} 床）` : ''}`)),
          has('dorm.assign') ? el('div', { class: 'row gap-1' },
            btn('男生宿舍', { size: 'sm', variant: 'outline', onClick: () => navigate('#campus-hub', { tab: 'dorm', sub: 'male' }) }),
            btn('女生宿舍', { size: 'sm', variant: 'outline', onClick: () => navigate('#campus-hub', { tab: 'dorm', sub: 'female' }) })
          ) : null
        ),
        el('div', { class: 'ring-wrap' },
          svgRing(occPct, occPct + '%', '入住率'),
          el('div', { class: 'stack-sm flex-1', style: 'min-width:160px' },
            el('div', { class: 'row-between' }, el('span', { class: 'muted' }, '男生可用空床'), el('strong', { class: 'num' }, `${dm.freeM} 床`)),
            el('div', { class: 'row-between' }, el('span', { class: 'muted' }, '女生可用空床'), el('strong', { class: 'num' }, `${dm.freeF} 床`)),
            badBeds > 0 ? el('div', { class: 'row-between' }, el('span', { class: 'muted' }, '停用/故障床位'), el('strong', { class: 'num text-warn' }, `${badBeds} 床`)) : null,
            el('div', { class: 'row-between' }, el('span', { class: 'muted' }, '已缴齐待分宿'), el('strong', { class: 'num' }, `${q.readyForDorm || 0} 人`)),
            el('div', { class: 'row-between' }, el('span', { class: 'muted' }, '总床位数'), el('strong', { class: 'num' }, `${dm.total} 床`))
          )
        )
      ));
    }
    if (botRow.length) blocks.push(el('div', { class: botRow.length > 1 ? 'grid-2' : '' }, ...botRow));

    // 6. 最近操作动态
    if (Array.isArray(d.recent) && d.recent.length) {
      blocks.push(el('section', { class: 'panel' },
        el('div', { class: 'panel-head' },
          el('div', {},
            el('h2', { class: 'panel-title' }, has('audit.view') ? '最近操作动态' : '我的最近操作'),
            el('p', { class: 'panel-sub' }, '最近 8 条关键业务记录（身份证号已脱敏）')
          ),
          has('audit.view') ? btn('全部审计日志', { size: 'sm', variant: 'outline', onClick: () => navigate('#audit') }) : null
        ),
        el('div', { class: 'timeline' },
          ...d.recent.map(r => el('div', { class: 'tl-item' },
            el('span', { class: 'tl-dot', 'aria-hidden': 'true' }),
            el('div', { class: 'flex-1', style: 'min-width:0' },
              el('div', { class: 'row-between gap-2' },
                el('span', {},
                  el('strong', {}, r.user_name || r.user || '系统'),
                  ' ',
                  el('span', { style: 'font-weight:500' }, formatAuditAction(r.action)),
                  r.target ? el('span', { class: 'muted num' }, ` · ${r.target}`) : null
                ),
                el('span', { class: 'muted-sm num' }, fmtDT(r.at))
              ),
              r.detail ? el('div', { class: 'muted-sm', style: 'margin-top:2px;word-break:break-word', title: r.detail }, formatAuditDetail(r.action, r.detail)) : null
            )
          ))
        )
      ));
    }

    if (!blocks.length) {
      blocks.push(el('section', { class: 'panel' },
        emptyState('layout-dashboard', '欢迎使用乐恩教育教务与校园办公系统', '当前账号暂无统计模块权限，请从左侧菜单进入你负责的业务页面，或联系管理员补充权限。')
      ));
    }

    body.replaceChildren(...blocks);
  }

  const unsub = onDataChange(null, () => load(true));
  state.cleanup = () => { unsub(); };
  await load(false);
}
