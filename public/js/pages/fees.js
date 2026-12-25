// 极速费用中心：欠费待办专区看板 + 走读免住宿费 + 一键收清学费/住宿费 + 收费方案模板 + 财务流水抽屉
import {
  api, state, has, fmtDT, fmtMoney, statusTone, downloadFile,
  getFeePresets, getHashParams, onDataChange, navigate,
  safeSessionGet, safeSessionRemove,
} from '../api.js';
import {
  el, btn, pill, pageHeader, openDialog, toast,
  STUDENT_STATUSES, fillSelect, quickPillsBar, matchKw, truncatedNotice, runAction,
} from '../ui.js';
import { createDataTable, densityButton } from '../table.js';
import { FEE_ITEMS, mountFeeEditor } from '../fee_editor.js';
import { openFeePresetManager } from '../fee_presets.js';
import { pageEnter, sfx } from '../fx.js';

const PAY_METHODS = ['微信', '支付宝', '银行卡/转账', '现金'];

function isWalkin(s) {
  return String(s.lodging || '').trim() === '走读';
}

function isTuitionPaid(s) {
  if (typeof s.tuition_paid === 'boolean') return s.tuition_paid;
  return Boolean(s.fees && s.fees['学费'] && s.fees['学费'].paid === 1);
}

function isLodgingPaid(s) {
  if (isWalkin(s)) return true;
  if (typeof s.lodging_paid === 'boolean') return s.lodging_paid;
  return Boolean(s.fees && s.fees['住宿费'] && s.fees['住宿费'].paid === 1);
}

function isTuitionArrears(s) {
  if (s.status === '已离校') return false;
  if (typeof s.arrears_tuition === 'boolean') return s.arrears_tuition;
  return !isTuitionPaid(s);
}

function isLodgingArrears(s) {
  if (s.status === '已离校') return false;
  if (typeof s.arrears_lodging === 'boolean') return s.arrears_lodging;
  return !isWalkin(s) && !isLodgingPaid(s);
}

function isStudentArrears(s) {
  if (s.status === '已离校') return false;
  if (typeof s.is_arrears === 'boolean') return s.is_arrears;
  return isTuitionArrears(s) || isLodgingArrears(s) || !s.fee_ok;
}

export async function fees(m) {
  const hp = getHashParams();
  const preId = Number(hp.get('sid') || safeSessionGet('fee_sid', '') || 0);
  safeSessionRemove('fee_sid');
  const canEditPaid = has('fee.edit');
  const canExport = has('report.export');

  const editor = el('div', { hidden: true });
  const arrearsBannerHost = el('div');
  const truncHost = el('div');
  const qpHost = el('div');
  const countMeta = el('span', { class: 'filter-meta num' }, '');
  const kwInput = el('input', { type: 'search', class: 'input input-sm filter-kw', placeholder: '搜索报到号、姓名、手机、校区、班级、房型、宿舍或经办人…', 'aria-label': '搜索学生' });
  const stSel = el('select', { class: 'select select-sm', 'aria-label': '按学生状态筛选' }, el('option', { value: '' }, '全部状态'), ...STUDENT_STATUSES.map(s => el('option', { value: s }, s)));
  const sexSel = el('select', { class: 'select select-sm', 'aria-label': '按性别筛选' }, el('option', { value: '' }, '全部性别'), el('option', { value: '男' }, '男'), el('option', { value: '女' }, '女'));
  const clsSel = el('select', { class: 'select select-sm', 'aria-label': '按班级筛选' }, el('option', { value: '' }, '全部班级'));

  let allStudents = [];
  let arrearsSummary = null;
  let presets = [];
  let feeQuick = hp.get('filter') || 'all';
  let loadSeq = 0;

  function findPresetAmount(s, itemName) {
    const exact = presets.find(p => p.class_name && p.class_name === s.class_name);
    const def = presets.find(p => p.is_default) || presets[0];
    const p = exact || def;
    return p && p.items ? (Number(p.items[itemName]) || 0) : 0;
  }

  function openQuickCollect(s, itemName) {
    const curRec = s.fees && s.fees[itemName];
    let suggested = Number(curRec && curRec.amount) || 0;
    if (!suggested && itemName === '住宿费') suggested = Number(s.lodging_fee_target) || 0;
    if (!suggested) suggested = findPresetAmount(s, itemName);

    const amtInp = el('input', {
      type: 'number',
      min: 0,
      step: '0.01',
      class: 'input num',
      value: suggested ? String(suggested) : '',
      placeholder: '请输入实收金额（元）',
    });
    let method = (curRec && curRec.method) || PAY_METHODS[0];
    const methodWrap = el('div', { class: 'row gap-1', style: 'flex-wrap:wrap' });
    const renderMethods = () => {
      methodWrap.replaceChildren(...PAY_METHODS.map(pm => el('button', {
        type: 'button',
        class: pm === method ? 'qp-btn is-active' : 'qp-btn',
        onclick: () => { method = pm; renderMethods(); },
      }, pm)));
    };
    renderMethods();

    const submitCollect = async (btnEl) => {
      const raw = amtInp.value.trim();
      const val = raw === '' ? 0 : Number(raw);
      if (!Number.isFinite(val) || val < 0) {
        toast('请输入正确的非负金额', 'warn');
        amtInp.focus();
        return false;
      }
      const r = await runAction(btnEl, () => api('/api/fees/set', {
        student_id: s.id,
        item: itemName,
        amount: val,
        paid: 1,
        method,
      }), {
        okMsg: `已收清 ${s.name}「${itemName}」¥${val}`,
      });
      if (r === undefined) return false;
      sfx('ok');
      loadList(true);
      return true;
    };

    const dlgRef = openDialog({
      title: `一键收清${itemName}：${s.name}`,
      description: `${s.campus ? s.campus + ' · ' : ''}${s.class_name || '未分班'}${itemName === '住宿费' && s.room_type ? ` · 意向房型 ${s.room_type}` : ''}`,
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'field' }, el('label', {}, `实收${itemName}金额（元）`), amtInp),
        el('div', { class: 'field' }, el('label', {}, '收款方式'), methodWrap)
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: `确认收清${itemName}`,
          variant: 'primary',
          iconName: 'check',
          onClick: async ({ event }) => submitCollect(event && event.currentTarget),
        },
      ],
    });
    amtInp.addEventListener('keydown', async (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const ok = await submitCollect(null);
        if (ok && dlgRef && dlgRef.close) dlgRef.close();
      }
    });
    setTimeout(() => amtInp.focus(), 30);
  }

  const dt = createDataTable({
    columns: [
      {
        key: 'name', label: '报到号 / 姓名', sortable: true,
        render: (s) => el('div', {},
          el('div', { class: 'row gap-1', style: 'flex-wrap:wrap;align-items:center' },
            s.report_no ? el('span', { class: 'num muted fs-xs' }, s.report_no) : null,
            el('button', { type: 'button', class: 'link-btn', onclick: () => openEditor(s.id, true) }, s.name),
            pill(s.status, statusTone(s.status))
          )
        ),
      },
      {
        key: 'class_name', label: '校区 · 班级', sortable: true,
        render: s => el('span', {}, [s.campus || '未分校区', s.class_name || '未分班'].join(' · ')),
      },
      {
        key: 'lodging', label: '是否住宿', sortable: true, class: 'nowrap',
        render: s => isWalkin(s)
          ? el('span', { class: 'badge-walkin' }, '走读')
          : pill(s.lodging || '住宿', 'info'),
      },
      {
        key: 'room_type', label: '意向房型', sortable: true, class: 'nowrap',
        render: s => isWalkin(s)
          ? el('span', { class: 'muted' }, '—')
          : (s.room_type ? el('span', { class: 'room-type-pill' }, s.room_type) : el('span', { class: 'muted' }, '未选')),
      },
      {
        key: 'face_deposit', label: '面授定金 / 审查', sortable: true, class: 'nowrap',
        sortVal: s => Number(s.face_deposit) || 0,
        render: s => {
          const dep = Number(s.face_deposit) || 0;
          const aud = String(s.face_audit || '').trim();
          return el('div', { class: 'stack-sm', style: 'gap:2px' },
            dep > 0 ? el('span', { class: 'num fs-xs' }, `定金 ¥${dep}`) : null,
            aud ? pill(aud, aud.includes('未交') ? 'warn' : 'ok') : (!dep ? el('span', { class: 'muted' }, '—') : null)
          );
        },
      },
      {
        key: 'f_学费', label: '学费', sortable: true, align: 'right', class: 'num nowrap',
        sortVal: s => (isTuitionPaid(s) ? (Number(s.fees?.['学费']?.amount) || 0) : -1),
        render: s => {
          const f = s.fees && s.fees['学费'];
          if (isTuitionPaid(s)) return el('span', { class: 'fee-cell is-paid' }, f && f.amount ? `¥${f.amount}` : '已交清');
          return el('span', { class: 'badge-arrears-tuition' }, f && f.amount ? `欠学费 ¥${f.amount}` : '欠学费·禁报到');
        },
      },
      {
        key: 'f_住宿费', label: '住宿费', sortable: true, align: 'right', class: 'num nowrap',
        sortVal: s => (isWalkin(s) ? -2 : (isLodgingPaid(s) ? (Number(s.fees?.['住宿费']?.amount) || 0) : -1)),
        render: s => {
          if (isWalkin(s)) return el('span', { class: 'badge-walkin' }, '走读免缴');
          const f = s.fees && s.fees['住宿费'];
          if (isLodgingPaid(s)) return el('span', { class: 'fee-cell is-paid' }, f && f.amount ? `¥${f.amount}` : '已交清');
          const target = Number(f && f.amount) || Number(s.lodging_fee_target) || 0;
          return el('span', { class: 'badge-arrears-lodging' }, target ? `欠住宿 ¥${target}` : '欠住宿·禁分宿');
        },
      },
      { key: 'paid_sum', label: '实缴合计', sortable: true, align: 'right', class: 'num nowrap', render: s => el('strong', {}, fmtMoney(s.paid_sum)) },
      {
        key: 'ops', label: '操作', class: 'nowrap', cardHide: false,
        render: s => {
          const needTuition = isTuitionArrears(s);
          const needLodging = isLodgingArrears(s);
          return el('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap' },
            needTuition ? btn('收清学费', { size: 'sm', onClick: () => openQuickCollect(s, '学费') }) : null,
            needLodging ? btn('收清住宿费', { size: 'sm', variant: 'outline', onClick: () => openQuickCollect(s, '住宿费') }) : null,
            btn('完整登记', { size: 'sm', variant: needTuition || needLodging ? 'ghost' : 'outline', onClick: () => openEditor(s.id, true) }),
            btn('流水', { size: 'sm', variant: 'ghost', onClick: () => state.openStudentDrawer && state.openStudentDrawer(s.id, { tab: 'fees', listIds: dt.getIds() }) })
          );
        },
      },
    ],
    emptyIcon: 'wallet',
    emptyTitle: '没有匹配的缴费记录',
    emptyDesc: '尝试清空或切换上方快捷筛选',
  });

  function computeSummary() {
    if (arrearsSummary) return arrearsSummary;
    const active = allStudents.filter(s => s.status !== '已离校');
    const tuitionUnpaid = active.filter(s => isTuitionArrears(s)).length;
    const lodgingUnpaid = active.filter(s => isLodgingArrears(s)).length;
    const totalArrears = active.filter(s => isStudentArrears(s)).length;
    const otherUnpaid = active.filter(s => (typeof s.arrears_other === 'boolean' ? s.arrears_other : (!isTuitionArrears(s) && !isLodgingArrears(s) && !s.fee_ok))).length;
    return { total_arrears: totalArrears, tuition_unpaid: tuitionUnpaid, lodging_unpaid: lodgingUnpaid, other_unpaid: otherUnpaid };
  }

  function renderArrearsBanner() {
    const sum = computeSummary();
    const statCard = (label, num, sub, filterKey, tone) => el('button', {
      type: 'button',
      class: feeQuick === filterKey ? 'arrears-stat-card is-active' : 'arrears-stat-card',
      'data-tone': tone,
      onclick: () => {
        feeQuick = filterKey;
        renderArrearsBanner();
        renderPills();
        renderTable(true);
      },
    },
      el('div', { class: 'muted-sm' }, label),
      el('div', { class: 'num', style: 'font-size:1.4rem;font-weight:700;margin:2px 0' }, `${num} 人`),
      el('div', { class: 'fs-xs muted' }, sub)
    );

    if (sum.total_arrears <= 0) {
      arrearsBannerHost.replaceChildren();
      return;
    }

    arrearsBannerHost.replaceChildren(
      el('section', { class: 'arrears-banner' },
        el('div', { class: 'row-between', style: 'flex-wrap:wrap;gap:8px;margin-bottom:10px' },
          el('div', { class: 'row gap-2' },
            el('strong', {}, '欠费待缴专区'),
            pill(`共 ${sum.total_arrears} 名欠费学员`, 'danger')
          ),
          el('span', { class: 'muted-sm' }, '学费未交清禁止报到；住宿生住宿费未交清禁止分宿舍（走读生免住宿费）')
        ),
        el('div', { class: 'arrears-stat-grid' },
          statCard('全部欠费待缴', sum.total_arrears, '点击查看全部欠费名单', 'arrears', 'danger'),
          statCard('欠学费 · 禁报到', sum.tuition_unpaid, '需先收清学费方可办理报到', 'arrears_tuition', 'danger'),
          statCard('住宿生欠住宿费 · 禁分宿', sum.lodging_unpaid, '已自动排除走读生', 'arrears_lodging', 'warn'),
          statCard('其他费用待补齐', sum.other_unpaid || 0, '报名费 / 书费待登记', 'arrears', 'info')
        )
      )
    );
  }

  function renderPills() {
    const sum = computeSummary();
    const paidCnt = allStudents.filter(s => s.fee_ok).length;
    qpHost.replaceChildren(quickPillsBar([
      { key: 'arrears', label: '全部欠费', tone: 'danger', count: sum.total_arrears },
      { key: 'arrears_tuition', label: '欠学费·禁报到', tone: 'danger', count: sum.tuition_unpaid },
      { key: 'arrears_lodging', label: '住宿生欠住宿费·禁分宿', tone: 'warn', count: sum.lodging_unpaid },
      { key: 'paid', label: '已缴齐', tone: 'ok', count: paidCnt },
      { key: 'all', label: '全部', count: allStudents.length },
    ], feeQuick, (k) => {
      feeQuick = k;
      renderArrearsBanner();
      renderPills();
      renderTable(true);
    }));
  }

  function renderTable(resetPage = false) {
    const kw = kwInput.value;
    const sv = stSel.value;
    const sx = sexSel.value;
    const cl = clsSel.value;
    const rows = allStudents.filter(s => {
      if (feeQuick === 'arrears' && !isStudentArrears(s)) return false;
      if (feeQuick === 'arrears_tuition' && !isTuitionArrears(s)) return false;
      if (feeQuick === 'arrears_lodging' && !isLodgingArrears(s)) return false;
      if ((feeQuick === 'paid' || feeQuick === 'ok') && !s.fee_ok) return false;
      if (sv && s.status !== sv) return false;
      if (sx && s.sex !== sx) return false;
      if (cl === '__none__' && s.class_name) return false;
      if (cl && cl !== '__none__' && s.class_name !== cl) return false;
      const ops = FEE_ITEMS.map(it => (s.fees && s.fees[it] && (s.fees[it].by_name || s.fees[it].by)) || '').join(' ');
      return matchKw(kw, s.report_no, s.name, s.phone, s.idcard_mask, s.campus, s.class_name, s.room_type, s.lodging, s.face_audit, s.dorm_label, s.latest_by_name, ops);
    });
    const sumPaid = rows.reduce((a, b) => a + (Number(b.paid_sum) || 0), 0);
    countMeta.textContent = `显示 ${rows.length} / ${allStudents.length} 人 · 实缴合计 ${fmtMoney(sumPaid)}`;
    dt.setRows(rows, { resetPage });
  }

  let editorSeq = 0;
  async function openEditor(sid, scroll = false) {
    const my = ++editorSeq;
    let j;
    try {
      [j, presets] = await Promise.all([api('/api/student/detail', { id: sid }), getFeePresets().catch(() => presets)]);
    } catch (e) { if (my === editorSeq) toast(e.message, 'err'); return; }
    if (my !== editorSeq) return;
    const s = j.student;
    const widget = mountFeeEditor({
      student: s, fees: j.fees, fee_ok: j.fee_ok, dorm: j.dorm, presets,
      onSaved: () => loadList(true),
      onAssigned: () => { loadList(true); openEditor(sid, false); },
    });
    const card = el('section', { class: 'panel', style: 'border-color:var(--primary)' },
      el('div', { class: 'panel-head', style: 'margin-bottom:10px' },
        el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' },
          el('h2', { class: 'panel-title' }, `${s.report_no ? s.report_no + ' · ' : ''}${s.name}（${s.class_name || '未分班'}）`),
          pill(s.status, statusTone(s.status)),
          isWalkin(s) ? el('span', { class: 'badge-walkin' }, '走读生免住宿费') : null,
          pill(j.fee_ok ? '必缴已齐' : '缴费未齐', j.fee_ok ? 'ok' : 'warn'),
          j.dorm ? pill(`${j.dorm.building} ${j.dorm.room}`, 'info') : null
        ),
        el('div', { class: 'row', style: 'gap:6px' },
          btn('财务流水 / 档案', { size: 'sm', variant: 'outline', iconName: 'history', onClick: () => state.openStudentDrawer && state.openStudentDrawer(s.id, { tab: 'fees', listIds: dt.getIds() }) }),
          has('dorm.assign') && !j.dorm && !isWalkin(s) && !['离校办理中', '已离校'].includes(s.status)
            ? btn('去房态图', { size: 'sm', variant: 'outline', iconName: 'bed-double', onClick: () => navigate('#dorm', { assign: s.id }) })
            : null,
          btn('收起', { size: 'sm', variant: 'ghost', iconName: 'x', onClick: () => { editorSeq += 1; editor.replaceChildren(); editor.hidden = true; } })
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

  let didInitialDefault = false;
  async function loadList(silent = false) {
    const my = ++loadSeq;
    try {
      const [j, prs] = await Promise.all([
        api('/api/fees/list', undefined, 'GET', { silent }),
        getFeePresets().catch(() => presets),
      ]);
      if (my !== loadSeq) return;
      allStudents = j.students || [];
      arrearsSummary = j.arrears_summary || null;
      presets = prs;
      if (!didInitialDefault) {
        didInitialDefault = true;
        const sum = computeSummary();
        if (!hp.get('filter') && sum.total_arrears > 0) feeQuick = 'arrears';
      }
      truncHost.replaceChildren(...[truncatedNotice(j)].filter(Boolean));
      fillSelect(clsSel, '全部班级', j.classes || [], [['__none__', '未分班']]);
      renderArrearsBanner();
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
    pageHeader('缴费财务', '欠费待缴专区一目了然：支持一键收清学费/住宿费、走读生自动免住宿费、收费方案套用与日终对账', headerActions),
    el('div', { class: 'stack' },
      arrearsBannerHost,
      editor,
      el('section', { class: 'panel stack-sm' },
        truncHost,
        qpHost,
        el('div', { class: 'filter-bar' },
          kwInput, stSel, sexSel, clsSel,
          btn('重置', { size: 'sm', variant: 'ghost', className: 'btn-reset', onClick: () => { kwInput.value = ''; stSel.value = ''; sexSel.value = ''; clsSel.value = ''; feeQuick = 'all'; renderArrearsBanner(); renderPills(); renderTable(true); } }),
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
