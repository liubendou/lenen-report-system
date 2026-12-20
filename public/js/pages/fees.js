// 极速费用中心：标准收费方案模板 + 全单一次保存（不再丢输入）+ 财务流水抽屉 + 双格式导出
import {
  api, state, has, fmtDT, fmtMoney, statusTone, downloadFile,
  getFeePresets, getHashParams, onDataChange, navigate,
  safeSessionGet, safeSessionRemove,
} from '../api.js';
import {
  el, btn, pill, pageHeader, skeletonRows, toast,
  STUDENT_STATUSES, fillSelect, quickPillsBar, matchKw, truncatedNotice, runAction,
} from '../ui.js';
import { createDataTable, densityButton } from '../table.js';
import { FEE_ITEMS, mountFeeEditor } from '../fee_editor.js';
import { openFeePresetManager } from '../fee_presets.js';
import { pageEnter } from '../fx.js';

export async function fees(m) {
  const hp = getHashParams();
  const preId = Number(hp.get('sid') || safeSessionGet('fee_sid', '') || 0);
  safeSessionRemove('fee_sid');
  const canEditPaid = has('fee.edit');
  const canExport = has('report.export');

  const editor = el('div', { hidden: true });
  const truncHost = el('div');
  const qpHost = el('div');
  const countMeta = el('span', { class: 'filter-meta num' }, '');
  const kwInput = el('input', { type: 'search', class: 'input input-sm filter-kw', placeholder: '搜索姓名、手机、后4位、班级、宿舍或经办人…', 'aria-label': '搜索学生' });
  const stSel = el('select', { class: 'select select-sm', 'aria-label': '按学生状态筛选' }, el('option', { value: '' }, '全部状态'), ...STUDENT_STATUSES.map(s => el('option', { value: s }, s)));
  const sexSel = el('select', { class: 'select select-sm', 'aria-label': '按性别筛选' }, el('option', { value: '' }, '全部性别'), el('option', { value: '男' }, '男'), el('option', { value: '女' }, '女'));
  const clsSel = el('select', { class: 'select select-sm', 'aria-label': '按班级筛选' }, el('option', { value: '' }, '全部班级'));

  let allStudents = [];
  let presets = [];
  let feeQuick = 'all';
  let loadSeq = 0;

  const dt = createDataTable({
    columns: [
      {
        key: 'name', label: '姓名', sortable: true,
        render: (s) => el('button', { type: 'button', class: 'link-btn', onclick: () => openEditor(s.id, true) }, s.name),
      },
      { key: 'sex', label: '性别', sortable: true },
      { key: 'class_name', label: '班级', sortable: true, render: s => s.class_name || el('span', { class: 'muted' }, '未分班') },
      { key: 'status', label: '状态', sortable: true, class: 'nowrap', render: s => pill(s.status, statusTone(s.status)) },
      ...FEE_ITEMS.map(it => ({
        key: 'f_' + it, label: it, sortable: true, align: 'right', class: 'num nowrap',
        sortVal: s => (s.fees[it] && s.fees[it].paid === 1 ? Number(s.fees[it].amount) || 0 : -1),
        render: s => {
          const f = s.fees[it];
          if (!f) return el('span', { class: 'fee-cell is-unpaid' }, '未登');
          if (f.paid === 1) return el('span', { class: 'fee-cell is-paid' }, `¥${f.amount}`);
          return el('span', { class: 'fee-cell is-due' }, f.amount ? `待缴 ¥${f.amount}` : '未缴');
        },
      })),
      { key: 'paid_sum', label: '实缴合计', sortable: true, align: 'right', class: 'num nowrap', render: s => el('strong', {}, fmtMoney(s.paid_sum)) },
      {
        key: 'req_paid', label: '进度', sortable: true, class: 'nowrap',
        render: s => s.fee_ok ? pill('必缴已齐', 'ok') : pill(`${s.req_paid}/4 未齐`, s.rec_count ? 'warn' : 'neutral'),
      },
      { key: 'latest_at', label: '最近登记', sortable: true, class: 'num muted nowrap', render: s => fmtDT(s.latest_at).slice(5, 16) || '未登记' },
      { key: 'latest_by_name', label: '经办人', class: 'muted nowrap', render: s => s.latest_by_name || '—' },
      {
        key: 'ops', label: '操作', class: 'nowrap', cardHide: false,
        render: s => el('div', { class: 'row', style: 'gap:6px;flex-wrap:nowrap' },
          btn('登记', { size: 'sm', onClick: () => openEditor(s.id, true) }),
          btn('流水', { size: 'sm', variant: 'outline', onClick: () => state.openStudentDrawer && state.openStudentDrawer(s.id, { tab: 'fees', listIds: dt.getIds() }) })
        ),
      },
    ],
    emptyIcon: 'wallet',
    emptyTitle: '没有匹配的缴费记录',
    emptyDesc: '尝试清空或切换上方快捷筛选',
  });

  function renderPills() {
    const unpaid = allStudents.filter(s => !s.fee_ok).length;
    const unpaidCk = allStudents.filter(s => s.status === '报到中' && !s.fee_ok).length;
    const ok = allStudents.filter(s => s.fee_ok).length;
    const none = allStudents.filter(s => s.rec_count === 0).length;
    qpHost.replaceChildren(quickPillsBar([
      { key: 'all', label: '全部', count: allStudents.length },
      { key: 'unpaid_ck', label: '报到中待缴费', tone: 'warn', count: unpaidCk },
      { key: 'unpaid', label: '必缴未齐', count: unpaid },
      { key: 'ok', label: '必缴已齐', tone: 'ok', count: ok },
      { key: 'none', label: '尚未登记', count: none },
    ], feeQuick, (k) => { feeQuick = k; renderTable(true); }));
  }

  function renderTable(resetPage = false) {
    const kw = kwInput.value;
    const sv = stSel.value;
    const sx = sexSel.value;
    const cl = clsSel.value;
    const rows = allStudents.filter(s => {
      if (feeQuick === 'unpaid_ck' && !(s.status === '报到中' && !s.fee_ok)) return false;
      if (feeQuick === 'unpaid' && s.fee_ok) return false;
      if (feeQuick === 'ok' && !s.fee_ok) return false;
      if (feeQuick === 'none' && s.rec_count > 0) return false;
      if (sv && s.status !== sv) return false;
      if (sx && s.sex !== sx) return false;
      if (cl === '__none__' && s.class_name) return false;
      if (cl && cl !== '__none__' && s.class_name !== cl) return false;
      const ops = FEE_ITEMS.map(it => (s.fees[it] && (s.fees[it].by_name || s.fees[it].by)) || '').join(' ');
      return matchKw(kw, s.name, s.phone, s.idcard_mask, s.class_name, s.dorm_label, s.latest_by_name, ops);
    });
    const sumPaid = rows.reduce((a, b) => a + (Number(b.paid_sum) || 0), 0);
    countMeta.textContent = `显示 ${rows.length} / ${allStudents.length} 人 · 实缴合计 ${fmtMoney(sumPaid)}`;
    dt.setRows(rows, { resetPage });
  }

  async function openEditor(sid, scroll = false) {
    let j;
    try {
      [j, presets] = await Promise.all([api('/api/student/detail', { id: sid }), getFeePresets().catch(() => presets)]);
    } catch (e) { toast(e.message, 'err'); return; }
    const s = j.student;
    const widget = mountFeeEditor({
      student: s, fees: j.fees, fee_ok: j.fee_ok, dorm: j.dorm, presets,
      onSaved: () => loadList(true),
      onAssigned: () => { loadList(true); openEditor(sid, false); },
    });
    const card = el('section', { class: 'panel', style: 'border-color:var(--primary)' },
      el('div', { class: 'panel-head', style: 'margin-bottom:10px' },
        el('div', { class: 'row', style: 'gap:8px' },
          el('h2', { class: 'panel-title' }, `${s.name}（${s.class_name || '未分班'}）`),
          pill(s.status, statusTone(s.status)),
          pill(j.fee_ok ? '必缴四项已齐' : '缴费未齐', j.fee_ok ? 'ok' : 'warn'),
          j.dorm ? pill(`${j.dorm.building} ${j.dorm.room}`, 'info') : null
        ),
        el('div', { class: 'row', style: 'gap:6px' },
          btn('财务流水 / 档案', { size: 'sm', variant: 'outline', iconName: 'history', onClick: () => state.openStudentDrawer && state.openStudentDrawer(s.id, { tab: 'fees', listIds: dt.getIds() }) }),
          has('dorm.assign') && !j.dorm && !['离校办理中', '已离校'].includes(s.status)
            ? btn('去房态图', { size: 'sm', variant: 'outline', iconName: 'bed-double', onClick: () => navigate('#dorm', { assign: s.id }) })
            : null,
          btn('收起', { size: 'sm', variant: 'ghost', iconName: 'x', onClick: () => { editor.replaceChildren(); editor.hidden = true; } })
        )
      ),
      widget
    );
    editor.hidden = false;
    editor.replaceChildren(card);
    pageEnter(card);
    if (scroll) editor.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  /* ---- 收费方案模板管理弹窗（共享模块） ---- */
  function openPresetManager() {
    openFeePresetManager(async () => {
      presets = await getFeePresets(true).catch(() => presets);
    });
  }

  async function loadList(silent = false) {
    const my = ++loadSeq;
    try {
      const [j, prs] = await Promise.all([
        api('/api/fees/list', undefined, 'GET', { silent }),
        getFeePresets().catch(() => presets),
      ]);
      if (my !== loadSeq) return;
      allStudents = j.students || [];
      presets = prs;
      truncHost.replaceChildren(...[truncatedNotice(j)].filter(Boolean));
      fillSelect(clsSel, '全部班级', j.classes || [], [['__none__', '未分班']]);
      renderPills();
      renderTable(false);
    } catch (e) {
      if (my !== loadSeq) return;
      toast(e.message, 'err');
    }
  }

  kwInput.addEventListener('input', () => renderTable(true));
  [stSel, sexSel, clsSel].forEach(s => s.addEventListener('change', () => renderTable(true)));

  const unsub = onDataChange(['fees', 'students'], () => { if (editor.hidden) loadList(true); });
  state.cleanup = () => unsub();

  const headerActions = [
    canEditPaid ? btn('管理收费方案', { variant: 'outline', iconName: 'tag', onClick: openPresetManager }) : null,
    has('report.view') ? btn('日终收银对账', { variant: 'outline', iconName: 'receipt', onClick: () => navigate('#reports', { tab: 'reconcile' }) }) : null,
    canExport ? btn('导出 Excel', {
      variant: 'outline', iconName: 'download',
      onClick: (e) => runAction(e.currentTarget, () => downloadFile('/api/fees/list?format=xlsx', '学生缴费明细.xlsx')),
    }) : null,
  ].filter(Boolean);

  m.append(
    pageHeader('缴费登记', '支持收费方案一键套用、方式快选与全单一次事务保存；前四项必缴齐即可参与自动分宿', headerActions),
    el('div', { class: 'stack' },
      editor,
      el('section', { class: 'panel stack-sm' },
        truncHost,
        qpHost,
        el('div', { class: 'filter-bar' },
          kwInput, stSel, sexSel, clsSel,
          btn('重置', { size: 'sm', variant: 'ghost', className: 'btn-reset', onClick: () => { kwInput.value = ''; stSel.value = ''; sexSel.value = ''; clsSel.value = ''; feeQuick = 'all'; renderPills(); renderTable(true); } }),
          densityButton(),
          btn('刷新', { size: 'sm', variant: 'outline', iconName: 'refresh', onClick: (e) => runAction(e.currentTarget, () => loadList(false)) }),
          countMeta
        ),
        dt.el
      )
    )
  );
  await loadList(false);
  if (preId) openEditor(preId, true);
}
