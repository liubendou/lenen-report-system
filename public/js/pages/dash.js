// 概览工作台（按当前登录者实际权限与数据范围展示）
import { api, has, fmtMoney, navigate, todaySh } from '../api.js?v=21';
import { icon } from '../icons.js?v=21';
import { el, btn, pageHeader, emptyState, skeletonRows, svgDonut, svgRing } from '../ui.js?v=21';
import { staggerIn, countUp } from '../fx.js?v=21';

function kpiCard(label, value, icoName, opts = {}) {
  const valNode = el('div', { class: 'kpi-val' }, '0');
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
  requestAnimationFrame(() => countUp(valNode, value, opts.format || (v => String(Math.round(v)))));
  return card;
}

export async function dash(m) {
  const body = el('div', { class: 'stack' }, skeletonRows(4));
  const actions = [];
  if (has('student.edit')) actions.push(btn('刷卡报到', { iconName: 'scan-line', onClick: () => navigate('#checkin') }));
  else if (has('att.view')) actions.push(btn('刷卡打卡', { iconName: 'fingerprint', onClick: () => navigate('#attendance') }));
  m.append(pageHeader('工作台概览', `今日 ${todaySh()}（北京时间）`, actions), body);

  let d;
  try { d = await api('/api/dash'); }
  catch (e) { body.replaceChildren(el('div', { class: 'panel text-danger' }, e.message)); return; }

  const headP = m.querySelector('.page-head p');
  if (headP && d.date) headP.textContent = `今日 ${d.date}（北京时间）`;

  const blocks = [];

  if (d.pendingUsers && d.pendingUsers > 0) {
    blocks.push(el('div', { class: 'notice', role: 'status' },
      el('div', { class: 'row' }, icon('alert-triangle', 17), el('span', {}, `当前有 ${d.pendingUsers} 位新员工待激活并分配岗位`)),
      btn('前往员工管理', { size: 'sm', variant: 'outline', onClick: () => navigate('#users') })
    ));
  }

  if (d.byStatus) {
    const cnt = (st) => (d.byStatus.find(x => x.status === st) || {}).n || 0;
    const goSt = (st) => {
      if (!has('student.view')) return;
      sessionStorage.setItem('stu_filter_status', st);
      navigate('#students');
    };
    const kpiGrid = el('section', { class: 'grid-kpi', 'aria-label': '学生状态统计' },
      kpiCard('在训学生', cnt('在训'), 'users', { onClick: () => goSt('在训') }),
      kpiCard('报到中', cnt('报到中'), 'scan-line', { sub: '缴费或分宿待完成', onClick: () => goSt('报到中') }),
      kpiCard('已导入未报到', cnt('已导入'), 'file-spreadsheet', { onClick: () => goSt('已导入') }),
      kpiCard('请假中', cnt('请假中'), 'calendar-minus', { onClick: () => goSt('请假中') }),
      kpiCard('离校办理中', cnt('离校办理中'), 'door-open', { onClick: () => goSt('离校办理中') }),
      kpiCard('已离校', cnt('已离校'), 'check-circle', { onClick: () => goSt('已离校') })
    );
    blocks.push(kpiGrid);
    requestAnimationFrame(() => staggerIn([...kpiGrid.children], 25));
  }

  const midRow = [];
  if (d.attendance) {
    const a = d.attendance;
    const pct = a.total > 0 ? Math.round((a.present / a.total) * 100) : 0;
    const missingText = a.missing.length
      ? a.missing.map(s => s.name).join('、') + (a.missingTotal > a.missing.length ? ` 等共 ${a.missingTotal} 人` : '')
      : '今日全员已出勤或已请假';
    midRow.push(el('section', { class: 'panel' },
      el('div', { class: 'panel-head' },
        el('div', {}, el('h2', { class: 'panel-title' }, '今日考勤进度'), el('p', { class: 'panel-sub' }, `应到 ${a.total} · 出勤 ${a.present} · 请假 ${a.leave} · 缺勤 ${a.missingTotal}`)),
        has('att.view') ? btn('打开考勤', { size: 'sm', variant: 'outline', onClick: () => navigate('#attendance') }) : null
      ),
      el('div', { class: 'ring-wrap' },
        svgRing(pct, pct + '%', '出勤率'),
        el('div', { style: 'flex:1;min-width:180px' },
          el('div', { style: 'font-weight:500;margin-bottom:4px' }, a.missingTotal ? `未打卡名单（${a.missingTotal} 人）` : '缺勤情况'),
          el('p', { class: 'muted', style: 'margin:0;line-height:1.6' }, missingText)
        )
      )
    ));
  }

  if (d.byStatus) {
    const cnt = (st) => (d.byStatus.find(x => x.status === st) || {}).n || 0;
    const total = d.byStatus.reduce((s, x) => s + x.n, 0);
    midRow.push(el('section', { class: 'panel' },
      el('div', { class: 'panel-head' },
        el('div', {}, el('h2', { class: 'panel-title' }, '人数分布'), el('p', { class: 'panel-sub' }, '当前可见数据范围内的全部学生'))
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

  const botRow = [];
  if (d.fees) {
    const sumTotal = d.fees.reduce((s, x) => s + (x.paid_sum || 0), 0);
    const maxSum = Math.max(1, ...d.fees.map(x => x.paid_sum || 0));
    const list = el('div', { class: 'bar-list' }, ...d.fees.map(f => {
      const fill = el('div', { class: 'bar-fill' });
      const pct = Math.round(((f.paid_sum || 0) / maxSum) * 100);
      requestAnimationFrame(() => { fill.style.width = pct + '%'; });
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
        btn('详细报表', { size: 'sm', variant: 'outline', onClick: () => navigate('#reports') })
      ),
      list
    ));
  }

  if (d.dorms) {
    const dm = d.dorms;
    const occPct = dm.total > 0 ? Math.round((dm.used / dm.total) * 100) : 0;
    botRow.push(el('section', { class: 'panel' },
      el('div', { class: 'panel-head' },
        el('div', {}, el('h2', { class: 'panel-title' }, '宿舍床位'), el('p', { class: 'panel-sub num' }, `共 ${dm.rooms} 间 · 已住 ${dm.used}/${dm.total}`)),
        has('dorm.assign') ? btn('管理宿舍', { size: 'sm', variant: 'outline', onClick: () => navigate('#dorm') }) : null
      ),
      el('div', { class: 'ring-wrap' },
        svgRing(occPct, occPct + '%', '入住率'),
        el('div', { class: 'stack-sm', style: 'flex:1;min-width:160px' },
          el('div', { class: 'row-between' }, el('span', { class: 'muted' }, '男生可用空床'), el('strong', { class: 'num' }, `${dm.freeM} 床`)),
          el('div', { class: 'row-between' }, el('span', { class: 'muted' }, '女生可用空床'), el('strong', { class: 'num' }, `${dm.freeF} 床`)),
          el('div', { class: 'row-between' }, el('span', { class: 'muted' }, '总床位数'), el('strong', { class: 'num' }, `${dm.total} 床`))
        )
      )
    ));
  }
  if (botRow.length) blocks.push(el('div', { class: botRow.length > 1 ? 'grid-2' : '' }, ...botRow));

  if (!blocks.length) {
    blocks.push(el('section', { class: 'panel' },
      emptyState('layout-dashboard', '欢迎使用乐恩报道管理系统', '当前账号暂无统计模块权限，请从左侧菜单进入你负责的业务页面，或联系校长补充权限。')
    ));
  }

  body.replaceChildren(...blocks);
}
