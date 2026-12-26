// 财务管理：双主业页签（学员缴费 + 离校退费结算）· 欠费待办专区 · 走读免住宿费 · 一键收清 · 财务退费台账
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
import { createSignaturePad } from '../signature_pad.js';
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
  const canRefund = has('deposit.refund');
  const canSeeTuition = has(['fee.record', 'fee.edit', 'fee.override', 'report.view']);
  const canSeeRefund = has(['deposit.refund', 'depart.process', 'fee.record', 'fee.edit']);

  const reqTab = hp.get('tab') || '';
  let activeTab = reqTab === 'refund'
    ? 'refund'
    : (reqTab === 'tuition' ? 'tuition' : (!canSeeTuition && canSeeRefund ? 'refund' : 'tuition'));

  const tabBar = el('div', { class: 'stu-view-tabs', role: 'tablist', 'aria-label': '财务管理模块切换' });
  const tuitionView = el('div', { class: 'stack' });
  const refundView = el('div', { class: 'stack', hidden: true });

  /* =====================================================================
   * Tab 1：学员缴费（完整保留欠费专区、一键收清、收费方案与流水）
   * ===================================================================== */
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
      onSaved: () => { loadList(true); openEditor(sid, false); },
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
            ? btn('去分宿舍', { size: 'sm', variant: 'outline', iconName: 'bed-double', onClick: () => navigate('#checkin', { station: 'dorm', sid: s.id }) })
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

  function openPresetManager() {
    openFeePresetManager(async () => {
      presets = await getFeePresets(true).catch(() => presets);
    });
  }

  let didInitialDefault = false;
  async function loadList(silent = false) {
    if (!canSeeTuition) return;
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

  tuitionView.append(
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
  );

  /* =====================================================================
   * Tab 2：离校退费（财务离校押金/费用退还结算工作台）
   * ===================================================================== */
  const refundBannerHost = el('div');
  const refundTruncHost = el('div');
  const refundQpHost = el('div');
  const refundMeta = el('span', { class: 'filter-meta num' }, '');
  const refundKw = el('input', { type: 'search', class: 'input input-sm filter-kw', placeholder: '搜索报到号、姓名、校区、班级、宿舍、经办人…', 'aria-label': '搜索离校退费学员' });
  const refundClsSel = el('select', { class: 'select select-sm', 'aria-label': '按班级筛选退费学员' }, el('option', { value: '' }, '全部班级'));

  let refundRows = [];
  let refundSummary = { pending_refund_count: 0, refunded_count: 0 };
  let refundState = hp.get('refund_state') || 'pending';
  let refundSeq = 0;

  function openRefundSettlementModal(s) {
    const cap = s.deposit_paid ? Math.max(0, Number(s.deposit_amount) || 0) : 0;
    const origKey = Number(s.deduct_key) || 0;
    const origDmg = Number(s.deduct_damage) || 0;
    const origHyg = Math.round(Number(s.deduct_hygiene) || 0);
    const origSup = Number(s.deduct_supply) || 0;

    const blockers = [];
    if (s.status !== '离校办理中') blockers.push(`当前状态为「${s.status}」，尚未进入「离校办理中」`);
    if (Number(s.unreturned) > 0) blockers.push(`宿管还有 ${s.unreturned} 项已领物资未收回`);
    if (s.key_blocking) blockers.push('该生仍保管宿舍钥匙未归还或未登记丢失');
    if (!s.clean_ok) blockers.push('宿管尚未完成离校查房与宿舍卫生检查');

    const dkInp = el('input', { type: 'number', min: 0, step: '0.01', class: 'input num', value: String(origKey) });
    const ddInp = el('input', { type: 'number', min: 0, step: '0.01', class: 'input num', value: String(origDmg) });
    const dhInp = el('input', { type: 'number', min: 0, step: '1', class: 'input num', value: String(origHyg) });
    const dsInp = el('input', { type: 'number', min: 0, step: '0.01', class: 'input num', value: String(origSup) });
    const initDeduct = Math.round((origKey + origDmg + origHyg + origSup) * 100) / 100;
    const initMax = Math.max(0, Math.round((cap - initDeduct) * 100) / 100);
    const refundInp = el('input', { type: 'number', min: 0, step: '0.01', class: 'input num', value: String(initMax) });
    const REFUND_METHODS = ['原路退回', '微信', '支付宝', '现金', '银行卡'];
    const curRefMethod = s.refund_method && REFUND_METHODS.includes(s.refund_method) ? s.refund_method : '原路退回';
    const refundMethodSel = el('select', { class: 'select' },
      ...REFUND_METHODS.map(m => el('option', { value: m, selected: m === curRefMethod }, m))
    );
    const noteInp = el('input', { class: 'input', value: s.refund_note || '', placeholder: '退款备注（若调减宿管已登记扣款则必填说明原因）' });
    const summaryText = el('div', { class: 'notice', 'data-tone': 'info' }, '');
    let refundTouched = false;
    refundInp.addEventListener('input', () => { refundTouched = true; });

    const calcNumbers = () => {
      const dk = Math.max(0, Number(dkInp.value) || 0);
      const dd = Math.max(0, Number(ddInp.value) || 0);
      const dh = Math.max(0, Math.trunc(Number(dhInp.value) || 0));
      const ds = Math.max(0, Number(dsInp.value) || 0);
      const totalD = Math.round((dk + dd + dh + ds) * 100) / 100;
      const maxR = Math.max(0, Math.round((cap - totalD) * 100) / 100);
      return { dk, dd, dh, ds, totalD, maxR };
    };

    const syncCalc = () => {
      const { totalD, maxR } = calcNumbers();
      if (!refundTouched) refundInp.value = String(maxR);
      summaryText.textContent = `已缴押金上限 ${fmtMoney(cap)} − 扣款合计 ${fmtMoney(totalD)} = 建议实退净额 ${fmtMoney(maxR)}`;
    };
    [dkInp, ddInp, dhInp, dsInp].forEach(inp => inp.addEventListener('input', syncCalc));
    syncCalc();

    const sigPad = createSignaturePad({ width: 420, height: 120, label: '可选：学员或代领人手写签字确认' });

    openDialog({
      title: `离校退费结算：${s.name}`,
      description: `${s.report_no ? s.report_no + ' · ' : ''}${s.campus || '未分校区'} · ${s.class_name || '未分班'} · ${s.dorm_snapshot || s.dorm_label || '未住校'}`,
      size: 'lg',
      content: el('div', { class: 'stack-sm' },
        blockers.length ? el('div', { class: 'notice', 'data-tone': 'warn' },
          el('div', { style: 'font-weight:600;margin-bottom:4px' }, '宿管前置离校步骤尚未全部完成，暂不可结算退费：'),
          el('div', { class: 'fs-sm' }, blockers.join('；')),
          has('depart.process') ? el('div', { class: 'mt-1' },
            btn('前往离校管理补齐前置检查 →', {
              size: 'sm', variant: 'outline', iconName: 'door-open',
              onClick: () => navigate('#departure', { step: s.unreturned > 0 || s.key_blocking ? 'supplies' : 'inspect', sid: s.id }),
            })
          ) : null
        ) : null,
        summaryText,
        el('div', { class: 'grid-2', style: 'gap:10px' },
          el('div', { class: 'field' }, el('label', {}, '钥匙 / 锁具扣款（元）'), dkInp),
          el('div', { class: 'field' }, el('label', {}, '宿舍资产损坏扣款（元）'), ddInp),
          el('div', { class: 'field' }, el('label', {}, '宿舍卫生扣款（元，整数）'), dhInp),
          el('div', { class: 'field' }, el('label', {}, '物资缺损扣款（元）'), dsInp)
        ),
        el('div', { class: 'grid-3', style: 'gap:10px' },
          el('div', { class: 'field' }, el('label', {}, '本次实退金额（元）*'), refundInp),
          el('div', { class: 'field' }, el('label', {}, '退费方式'), refundMethodSel),
          el('div', { class: 'field' }, el('label', {}, '退费备注 / 扣款调整说明'), noteInp)
        ),
        el('div', { class: 'field' }, el('label', {}, '电子签字确认（可选）'), sigPad.el)
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '确认完成退费结算',
          variant: 'primary',
          iconName: 'check',
          disabled: blockers.length > 0,
          onClick: async ({ event }) => {
            if (blockers.length) {
              toast('请先由宿管完成物资交回与离校查房检查', 'warn');
              return false;
            }
            const { dk, dd, dh, ds, maxR } = calcNumbers();
            const rawDh = Number(dhInp.value || 0);
            if (!Number.isInteger(rawDh) || rawDh < 0) {
              toast('宿舍卫生扣款必须为非负整数', 'warn');
              dhInp.focus();
              return false;
            }
            const refVal = refundInp.value.trim() === '' ? 0 : Number(refundInp.value);
            if (!Number.isFinite(refVal) || refVal < 0) {
              toast('请输入有效的实退金额', 'warn');
              refundInp.focus();
              return false;
            }
            if (refVal > maxR) {
              toast(`实退金额不能超过押金减扣款上限 ${fmtMoney(maxR)}`, 'warn');
              refundInp.focus();
              return false;
            }
            const reduced = dk < origKey || dd < origDmg || dh < origHyg || ds < origSup;
            const noteVal = noteInp.value.trim();
            if (reduced && !noteVal) {
              toast('调减宿管已登记的扣款必须填写说明原因', 'warn');
              noteInp.focus();
              return false;
            }
            const payload = {
              student_id: s.id,
              refund: refVal,
              refund_method: refundMethodSel.value,
              refund_note: noteVal,
              override_deduct_reason: reduced ? noteVal : '',
              deduct_key: dk,
              deduct_damage: dd,
              deduct_hygiene: dh,
              deduct_supply: ds,
              sign_png: sigPad.isEmpty() ? '' : sigPad.toDataUrl(),
            };
            const r = await runAction(event && event.currentTarget, () => api('/api/depart/refund', payload), {
              okMsg: `已完成 ${s.name} 离校退费结算（实退 ${fmtMoney(refVal)}）`,
            });
            if (r === undefined) return false;
            sfx('ok');
            await loadRefundList(true);
            syncTabs(false);
            loadList(true);
            if (typeof state.refreshBadges === 'function') state.refreshBadges();
          },
        },
      ],
    });
  }

  const refundDt = createDataTable({
    columns: [
      {
        key: 'name', label: '报到号 / 姓名', sortable: true,
        render: s => el('div', { class: 'row gap-1', style: 'flex-wrap:wrap;align-items:center' },
          s.report_no ? el('span', { class: 'num muted fs-xs' }, s.report_no) : null,
          el('button', { type: 'button', class: 'link-btn', onclick: () => state.openStudentDrawer && state.openStudentDrawer(s.id, { tab: 'fees' }) }, s.name),
          pill(s.status, statusTone(s.status))
        ),
      },
      {
        key: 'class_name', label: '校区 · 班级 · 宿舍', sortable: true,
        render: s => el('div', {},
          el('div', {}, [s.campus || '未分校区', s.class_name || '未分班'].join(' · ')),
          el('div', { class: 'muted fs-xs' }, s.dorm_snapshot || s.dorm_label || '未住校')
        ),
      },
      {
        key: 'unreturned', label: '物资交回', class: 'nowrap',
        render: s => {
          const items = [];
          if (Number(s.unreturned) > 0) items.push(pill(`未还 ${s.unreturned} 项`, 'warn'));
          if (s.key_blocking) items.push(pill('钥匙未还', 'danger'));
          if (s.water_card_no) items.push(pill(`校园卡 ${s.water_card_no} 未退`, 'warn'));
          if (!items.length) items.push(pill('物资已清', 'ok'));
          return el('div', { class: 'row gap-1', style: 'flex-wrap:wrap' }, ...items);
        },
      },
      {
        key: 'clean_ok', label: '离校检查（资产/卫生）', class: 'nowrap',
        render: s => el('div', { class: 'stack-sm', style: 'gap:2px' },
          s.clean_ok ? pill('查房/卫生通过', 'ok') : pill('待宿管检查', 'warn'),
          (Number(s.deduct_damage) > 0 || Number(s.deduct_hygiene) > 0)
            ? el('span', { class: 'muted fs-xs num' }, `资产¥${Number(s.deduct_damage) || 0} / 卫生¥${Number(s.deduct_hygiene) || 0}`)
            : null
        ),
      },
      {
        key: 'deposit_amount', label: '已缴可退上限', sortable: true, align: 'right', class: 'num nowrap',
        sortVal: s => (s.deposit_paid ? (Number(s.deposit_amount) || 0) : 0),
        render: s => s.deposit_paid ? el('span', {}, fmtMoney(s.deposit_amount)) : el('span', { class: 'muted' }, '未缴 ¥0'),
      },
      {
        key: 'deduct_total', label: '分项扣款明细', sortable: true, class: 'num nowrap',
        sortVal: s => Number(s.deduct_total) || 0,
        render: s => {
          const dk = Number(s.deduct_key) || 0;
          const dd = Number(s.deduct_damage) || 0;
          const dh = Number(s.deduct_hygiene) || 0;
          const ds = Number(s.deduct_supply) || 0;
          const tot = Number(s.deduct_total) || (dk + dd + dh + ds);
          if (tot <= 0) return el('span', { class: 'muted' }, '无扣款');
          const parts = [
            dk > 0 ? `钥匙¥${dk}` : '',
            dd > 0 ? `资产¥${dd}` : '',
            dh > 0 ? `卫生¥${dh}` : '',
            ds > 0 ? `物资¥${ds}` : '',
          ].filter(Boolean).join(' · ');
          return el('div', {},
            el('div', { class: 'text-danger', style: 'font-weight:600' }, `-${fmtMoney(tot)}`),
            el('div', { class: 'muted fs-xs' }, parts)
          );
        },
      },
      {
        key: 'net_refund', label: '应退 / 实退净额', sortable: true, align: 'right', class: 'num nowrap',
        sortVal: s => {
          if (s.refund_ok) return Number(s.refund) || 0;
          const cap = s.deposit_paid ? Math.max(0, Number(s.deposit_amount) || 0) : 0;
          return Math.max(0, cap - (Number(s.deduct_total) || 0));
        },
        render: s => {
          if (s.refund_ok) {
            return el('div', {},
              el('strong', { class: 'fee-cell is-paid' }, `已退 ${fmtMoney(s.refund)}`),
              s.refund_method ? el('div', { class: 'muted fs-xs' }, s.refund_method) : null,
              s.depart_at ? el('div', { class: 'muted fs-xs' }, `${fmtDT(s.depart_at).slice(5)}${s.by_name ? ' · ' + s.by_name : ''}`) : null
            );
          }
          const cap = s.deposit_paid ? Math.max(0, Number(s.deposit_amount) || 0) : 0;
          const net = Math.max(0, Math.round((cap - (Number(s.deduct_total) || 0)) * 100) / 100);
          return el('strong', {}, fmtMoney(net));
        },
      },
      {
        key: 'ops', label: '操作', class: 'nowrap', cardHide: false,
        render: s => {
          const ready = s.status === '离校办理中' && Number(s.unreturned) === 0 && !s.key_blocking && Boolean(s.clean_ok);
          return el('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap' },
            !s.refund_ok && canRefund ? btn(ready ? '办理退费结算' : '查看前置/结算', {
              size: 'sm',
              variant: ready ? 'primary' : 'outline',
              iconName: 'receipt',
              onClick: () => openRefundSettlementModal(s),
            }) : null,
            s.refund_ok ? pill('已退费结清', 'ok') : null,
            !s.refund_ok && has('depart.process') ? btn('离校查房', {
              size: 'sm', variant: 'ghost',
              onClick: () => navigate('#departure', { step: s.unreturned > 0 || s.key_blocking ? 'supplies' : 'inspect', sid: s.id }),
            }) : null
          );
        },
      },
    ],
    emptyIcon: 'receipt',
    emptyTitle: '当前没有符合条件的离校退费记录',
    emptyDesc: '宿管发起离校并完成查房后，待退费学员将自动同步至此结算',
  });

  function renderRefundBanner() {
    const card = (label, num, sub, stateKey, tone) => el('button', {
      type: 'button',
      class: refundState === stateKey ? 'arrears-stat-card is-active' : 'arrears-stat-card',
      'data-tone': tone,
      onclick: () => {
        refundState = stateKey;
        loadRefundList(false);
      },
    },
      el('div', { class: 'muted-sm' }, label),
      el('div', { class: 'num', style: 'font-size:1.4rem;font-weight:700;margin:2px 0' }, `${num} 人`),
      el('div', { class: 'fs-xs muted' }, sub)
    );
    refundBannerHost.replaceChildren(
      el('section', { class: 'arrears-banner' },
        el('div', { class: 'row-between', style: 'flex-wrap:wrap;gap:8px;margin-bottom:10px' },
          el('div', { class: 'row gap-2' },
            el('strong', {}, '离校退费财务结算台'),
            pill(`待退费 ${refundSummary.pending_refund_count || 0} 人`, refundSummary.pending_refund_count > 0 ? 'warn' : 'ok')
          ),
          el('span', { class: 'muted-sm' }, '核对宿舍资产/卫生/钥匙/物资扣款后，在此完成最终押金与费用退还结算')
        ),
        el('div', { class: 'arrears-stat-grid' },
          card('待退费结算', refundSummary.pending_refund_count || 0, '已发起离校，等待财务退费', 'pending', 'warn'),
          card('已完成退费', refundSummary.refunded_count || 0, '已结算并完成离校闭环', 'done', 'info')
        )
      )
    );
  }

  function renderRefundPills() {
    refundQpHost.replaceChildren(quickPillsBar([
      { key: 'pending', label: '待退费', tone: 'warn', count: refundSummary.pending_refund_count || 0 },
      { key: 'done', label: '已退费', tone: 'ok', count: refundSummary.refunded_count || 0 },
      { key: 'all', label: '全部离校/在读' },
    ], refundState, (k) => {
      refundState = k;
      loadRefundList(false);
    }));
  }

  function renderRefundTable(resetPage = false) {
    const kw = refundKw.value;
    const cl = refundClsSel.value;
    const filtered = refundRows.filter(s => {
      if (cl === '__none__' && s.class_name) return false;
      if (cl && cl !== '__none__' && s.class_name !== cl) return false;
      return matchKw(kw, s.report_no, s.name, s.phone, s.campus, s.class_name, s.dorm_label, s.dorm_snapshot, s.by_name, s.refund_note);
    });
    const totalRefunded = filtered.filter(x => x.refund_ok).reduce((a, b) => a + (Number(b.refund) || 0), 0);
    refundMeta.textContent = `显示 ${filtered.length} 条${totalRefunded > 0 ? ` · 已退合计 ${fmtMoney(totalRefunded)}` : ''}`;
    refundDt.setRows(filtered, { resetPage });
  }

  async function loadRefundList(silent = false) {
    if (!canSeeRefund) return;
    const my = ++refundSeq;
    const qs = new URLSearchParams();
    if (refundState === 'pending' || refundState === 'done') qs.set('refund_state', refundState);
    try {
      const j = await api('/api/depart/list' + (qs.toString() ? `?${qs.toString()}` : ''), undefined, 'GET', { silent });
      if (my !== refundSeq) return;
      refundRows = j.students || [];
      refundSummary = j.summary || { pending_refund_count: 0, refunded_count: 0 };
      refundTruncHost.replaceChildren(...[truncatedNotice(j)].filter(Boolean));
      fillSelect(refundClsSel, '全部班级', j.classes || [], [['__none__', '未分班']]);
      renderRefundBanner();
      renderRefundPills();
      renderRefundTable(false);
      syncTabs(false);
    } catch (e) {
      if (my !== refundSeq) return;
      toast(e.message, 'err');
    }
  }

  refundKw.addEventListener('input', () => renderRefundTable(true));
  refundClsSel.addEventListener('change', () => renderRefundTable(true));

  refundView.append(
    refundBannerHost,
    el('section', { class: 'panel stack-sm' },
      refundTruncHost,
      refundQpHost,
      el('div', { class: 'filter-bar' },
        refundKw, refundClsSel,
        btn('重置', { size: 'sm', variant: 'ghost', className: 'btn-reset', onClick: () => { refundKw.value = ''; refundClsSel.value = ''; renderRefundTable(true); } }),
        densityButton(),
        btn('刷新', { size: 'sm', variant: 'outline', iconName: 'refresh', onClick: (e) => runAction(e.currentTarget, () => loadRefundList(false)) }),
        refundMeta
      ),
      refundDt.el
    )
  );

  /* =====================================================================
   * 顶部双主业页签切换与初始化
   * ===================================================================== */
  function syncTabs(pushUrl = false) {
    if (activeTab === 'tuition' && !canSeeTuition && canSeeRefund) activeTab = 'refund';
    if (activeTab === 'refund' && !canSeeRefund && canSeeTuition) activeTab = 'tuition';

    const tabs = [
      canSeeTuition ? { key: 'tuition', label: '学员缴费', ico: 'wallet' } : null,
      canSeeRefund ? { key: 'refund', label: '离校退费', ico: 'receipt', badge: refundSummary.pending_refund_count || 0 } : null,
    ].filter(Boolean);

    tabBar.replaceChildren(...tabs.map(t => el('button', {
      type: 'button',
      role: 'tab',
      'aria-selected': activeTab === t.key ? 'true' : 'false',
      class: activeTab === t.key ? 'ctx-subtab is-active' : 'ctx-subtab',
      onclick: () => {
        if (activeTab === t.key) return;
        activeTab = t.key;
        syncTabs(true);
        if (activeTab === 'refund') loadRefundList(false);
        else loadList(false);
      },
    },
      el('span', {}, t.label),
      t.badge > 0 ? pill(String(t.badge), 'warn') : null
    )));

    tuitionView.hidden = activeTab !== 'tuition';
    refundView.hidden = activeTab !== 'refund';

    if (pushUrl) {
      const next = new URLSearchParams(getHashParams());
      next.set('tab', activeTab);
      history.replaceState(null, '', `#fees?${next.toString()}`);
      if (typeof state.syncNavHighlight === 'function') state.syncNavHighlight();
    }
  }

  const unsub = onDataChange(['fees', 'students', 'dorms', 'depart'], () => {
    if (activeTab === 'tuition' && editor.hidden) loadList(true);
    if (activeTab === 'refund') loadRefundList(true);
  });
  state.cleanup = () => unsub();

  const headerActions = [
    canEditPaid ? btn('管理收费方案', { variant: 'outline', iconName: 'tag', onClick: openPresetManager }) : null,
    has('report.view') ? btn('日终收银对账', { variant: 'outline', iconName: 'receipt', onClick: () => navigate('#reports', { tab: 'reconcile' }) }) : null,
    canExport && canSeeTuition ? btn('导出缴费 Excel', {
      variant: 'outline', iconName: 'download',
      onClick: (e) => runAction(e.currentTarget, () => downloadFile('/api/fees/list?format=xlsx', '学生缴费明细.xlsx')),
    }) : null,
  ].filter(Boolean);

  m.append(
    pageHeader('财务管理', '覆盖学员学费/住宿费欠费追缴、一键收清与离校押金扣款退费结算全流程', headerActions),
    tabBar,
    tuitionView,
    refundView
  );

  syncTabs(false);
  if (activeTab === 'refund') {
    await loadRefundList(false);
    syncTabs(false);
  } else {
    await Promise.all([
      loadList(false),
      canSeeRefund ? loadRefundList(true) : Promise.resolve(),
    ]);
    syncTabs(false);
    if (preId) openEditor(preId, true);
  }
}
