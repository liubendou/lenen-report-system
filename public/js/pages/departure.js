// 学员离校：3 步闭环（1. 物资交回 → 2. 离校检查[宿舍资产/宿舍卫生] → 3. 费用退还与财务结算同步）
import {
  api, state, has, downloadFile, fmtDT, fmtMoney, statusTone, getHashParams, onDataChange, navigate,
} from '../api.js';
import {
  el, btn, pill, pageHeader, askConfirm, openDialog, toast,
  fillSelect, opText, matchKw, quickPillsBar, runAction, truncatedNotice,
} from '../ui.js';
import { createDataTable, densityButton } from '../table.js';
import { pageEnter, celebrate, sfx } from '../fx.js';
import { printHandoverChecklist, printCampRoster, printDepartureReceipt } from '../print.js';
import { createSignaturePad } from '../signature_pad.js';

const DEFAULT_INSPECT_ITEMS = [
  { k: 'hygiene', label: '卫生情况', group: 'hygiene' },
  { k: 'doors', label: '门窗情况', group: 'asset' },
  { k: 'glass', label: '玻璃情况', group: 'asset' },
  { k: 'power', label: '插座电源', group: 'asset' },
  { k: 'furniture', label: '桌椅情况', group: 'asset' },
  { k: 'lights', label: '电灯', group: 'asset' },
  { k: 'ac', label: '空调', group: 'asset' },
  { k: 'key_lock', label: '钥匙/锁', group: 'asset' },
];

const HYGIENE_CHECK_HINTS = ['地面清扫干净', '垃圾杂物清空', '床铺/桌面清空擦拭', '洗漱台/阳台整洁无异味'];

function roundIntMoney(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(n);
}

const KEY_STATUS_META = {
  idle: { label: '未领取', cls: 'is-idle' },
  held: { label: '保管中', cls: 'is-held' },
  returned: { label: '已归还', cls: 'is-returned' },
  lost: { label: '已丢失', cls: 'is-lost' },
};

const KEY_ACTION_LABEL = {
  issue: '领取钥匙',
  transfer: '转交钥匙',
  return: '归还老师',
  lost: '登记丢失',
  reset: '补配重置',
};

const SAFE_SIGN_RE = /^data:image\/(png|webp);base64,[A-Za-z0-9+/=]+$/;

function keyBadgeNode(status, opts = {}) {
  const blocking = !!opts.blocking;
  const code = opts.code || '';
  if (blocking) {
    return el('span', { class: 'key-badge is-lost' }, code ? `待交钥匙 #${code}` : '待交钥匙');
  }
  const meta = KEY_STATUS_META[status] || { label: status || '无', cls: 'is-idle' };
  const suffix = code ? ` #${code}` : '';
  const holder = status === 'held' && opts.holder ? ` · ${opts.holder}` : '';
  return el('span', { class: `key-badge ${meta.cls}` }, `${meta.label}${suffix}${holder}`);
}

function roundMoney(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(n * 100) / 100;
}

export async function departure(m) {
  const canRefund = has('deposit.refund');
  const canProcess = has('depart.process');
  const canReportRepair = has('repair.report');
  const canExport = has('report.export');
  const hp = getHashParams();
  const focusStep = String(hp.get('step') || '').trim().toLowerCase(); // supplies | inspect | refund
  const panel = el('div', { hidden: true });
  const kpiWrap = el('div', { class: 'grid-kpi' });
  const stepNavHost = el('div');
  const qpHost = el('div');
  const truncHost = el('div');
  const countMeta = el('span', { class: 'filter-meta num' }, '');

  const kwInput = el('input', { type: 'search', class: 'input input-sm filter-kw', placeholder: '搜索姓名、报到号、手机、班级、宿舍或钥匙编号…' });
  const sexSel = el('select', { class: 'select select-sm' }, el('option', { value: '' }, '全部性别'), el('option', { value: '男' }, '男'), el('option', { value: '女' }, '女'));
  const clsSel = el('select', { class: 'select select-sm' }, el('option', { value: '' }, '全部班级'));

  let allStudents = [];
  let depQuick = focusStep === 'supplies' ? 'unret' : (focusStep === 'inspect' ? 'ing' : (focusStep === 'refund' ? 'ready' : 'all'));
  let seq = 0;

  function openSheetModal(endpoint, title, printFn, filename) {
    if (!canExport) {
      runAction(null, async () => {
        const data = await api(`/api/export/${endpoint}`, undefined, 'GET');
        printFn(data);
      });
      return;
    }
    openDialog({
      title: `导出 / 打印${title}`,
      description: '可选择在线 A4 原样打印，或下载标准 Excel (.xlsx) 文件。',
      actions: [
        { label: '关闭', variant: 'outline' },
        {
          label: '导出 Excel (.xlsx)',
          variant: 'outline',
          iconName: 'download',
          onClick: async ({ event }) => {
            const target = event && event.currentTarget;
            const res = await runAction(target, () => downloadFile(`/api/export/${endpoint}?format=xlsx`, filename), {
              okMsg: `已开始下载 ${filename}`,
            });
            if (res === undefined) return false;
          },
        },
        {
          label: '在线原样打印',
          variant: 'primary',
          iconName: 'printer',
          onClick: async ({ event }) => {
            const target = event && event.currentTarget;
            const data = await runAction(target, () => api(`/api/export/${endpoint}`, undefined, 'GET'));
            if (data === undefined) return false;
            printFn(data);
          },
        },
      ],
    });
  }

  const dt = createDataTable({
    selectable: true,
    bulkActions: [
      {
        label: '批量开始离校', iconName: 'door-open', variant: 'primary',
        onClick: async (ids, _, clear) => {
          if (!(await askConfirm('批量开始离校？', `将为所选 ${ids.length} 名在训/请假中学生进入离校办理流程（未销假单自动结清）。`))) return;
          const r = await runAction(null, () => api('/api/depart/batch-start', { student_ids: ids }), {
            okMsg: res => `已开始 ${res.started} 人${res.skipped ? `，跳过 ${res.skipped} 人` : ''}`,
          });
          if (r !== undefined) {
            clear();
            loadList(true);
          }
        },
      },
    ],
    columns: [
      {
        key: 'name', label: '姓名', sortable: true,
        render: s => el('button', { type: 'button', class: 'link-btn', onclick: () => show(s.id, true) }, s.name),
      },
      {
        key: 'report_no', label: '校区 / 报到号', sortable: true, class: 'nowrap',
        render: s => el('div', { class: 'stack-xs' },
          el('span', {}, s.campus || '未归属'),
          s.report_no ? el('span', { class: 'muted num', style: 'font-size:12px' }, s.report_no) : null
        ),
      },
      { key: 'sex', label: '性别', sortable: true },
      { key: 'class_name', label: '班级', sortable: true, render: s => s.class_name || el('span', { class: 'muted' }, '未分班') },
      {
        key: 'dorm_label', label: '宿舍床位', sortable: true, class: 'muted nowrap',
        render: s => {
          if (s.status === '已离校' && s.dorm_snapshot) return s.dorm_snapshot;
          if (!s.dorm_label) return '无';
          return s.bed_name ? `${s.dorm_label} · ${s.bed_name}` : s.dorm_label;
        },
      },
      { key: 'status', label: '状态', sortable: true, render: s => pill(s.status, statusTone(s.status)) },
      {
        key: 'unreturned', label: '未还物资 / 校园卡', sortable: true,
        render: s => el('div', { class: 'row', style: 'gap:4px;flex-wrap:wrap' },
          s.unreturned > 0 ? pill(`待还 ${s.unreturned}`, 'danger') : pill('已清', 'ok'),
          s.water_card_no ? el('span', { class: 'wc-badge is-issued', title: '在持校园卡，办结离校时自动退卡回库' }, `校园卡 ${s.water_card_no}`) : null
        ),
      },
      {
        key: 'key_status', label: '钥匙状态', sortable: true, class: 'nowrap',
        render: s => {
          const isDone = Boolean(s.done || s.status === '已离校');
          if (!s.dorm_id && !s.key_status && !isDone) return el('span', { class: 'muted' }, '—');
          const effStatus = s.key_status || (Number(s.deduct_key) > 0 ? 'lost' : 'idle');
          return keyBadgeNode(effStatus, { blocking: !isDone && !!s.key_blocking, code: s.key_code });
        },
      },
      {
        key: 'clean_ok', label: '查房 / 收据', sortable: true, class: 'nowrap',
        render: s => {
          if (!['离校办理中', '已离校'].includes(s.status)) return el('span', { class: 'muted' }, '—');
          return el('div', { class: 'row', style: 'gap:4px;flex-wrap:wrap' },
            s.clean_ok ? pill('已验收', 'ok') : pill('待查房', 'warn'),
            s.receipt_signed ? pill('收据已签', 'ok') : null
          );
        },
      },
      {
        key: 'deposit', label: '实退 / 扣款', class: 'num muted nowrap',
        render: s => {
          const ded = Number(s.deduct_total) || 0;
          const dedTxt = ded > 0 ? `（扣 ${fmtMoney(ded)}）` : '';
          if (s.done) return `${fmtMoney(s.refund)}${dedTxt}`;
          if (s.deposit_paid) return `押 ${fmtMoney(s.deposit_amount)}${dedTxt}`;
          return ded > 0 ? `未缴${dedTxt}` : '未缴';
        },
      },
      {
        key: 'has_sign', label: '签字', sortable: true, class: 'nowrap',
        render: s => (s.has_sign || s.has_signature) ? pill('已签字', 'ok') : el('span', { class: 'muted' }, '—'),
      },
      { key: 'by_name', label: '经办人', class: 'muted nowrap', render: s => s.by_name || '—' },
      {
        key: 'ops', label: '操作', class: 'nowrap',
        render: s => btn(s.status === '离校办理中' ? '继续办理' : (s.status === '已离校' ? '查看' : (['在训', '请假中'].includes(s.status) ? '办理离校' : '查看')), {
          size: 'sm', variant: s.status === '离校办理中' ? undefined : 'outline',
          onClick: () => show(s.id, true),
        }),
      },
    ],
    emptyIcon: 'door-open',
    emptyTitle: '没有匹配的离校记录',
  });

  function renderKpis() {
    const ingRows = allStudents.filter(s => s.status === '离校办理中');
    const keyPending = allStudents.filter(s => s.key_blocking).length;
    const ready = ingRows.filter(s => s.unreturned === 0 && !s.key_blocking && s.clean_ok).length;
    const doneRows = allStudents.filter(s => s.done);
    const depOrig = doneRows.filter(s => s.deposit_paid).reduce((a, b) => a + (Number(b.deposit_amount) || 0), 0);
    const depRef = doneRows.reduce((a, b) => a + (Number(b.refund) || 0), 0);
    kpiWrap.replaceChildren(
      el('div', { class: 'kpi' },
        el('div', { class: 'kpi-label' }, '离校办理中'),
        el('div', { class: 'kpi-val' }, `${ingRows.length}`),
        el('div', { class: 'kpi-sub num' }, `可退押金 ${ready} 人 · 待交钥匙 ${keyPending} 人`)
      ),
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '已办结离校'), el('div', { class: 'kpi-val' }, `${doneRows.length}`)),
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '累计实退押金'), el('div', { class: 'kpi-val' }, fmtMoney(depRef))),
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '累计扣款留存'), el('div', { class: 'kpi-val' }, fmtMoney(Math.max(0, depOrig - depRef))))
    );
  }

  function renderPills() {
    qpHost.replaceChildren(quickPillsBar([
      { key: 'all', label: '全部', count: allStudents.length },
      { key: 'ing', label: '离校办理中', tone: 'warn', count: allStudents.filter(s => s.status === '离校办理中').length },
      { key: 'key', label: '待交钥匙', tone: 'danger', count: allStudents.filter(s => s.key_blocking).length },
      { key: 'ready', label: '可退押金', tone: 'ok', count: allStudents.filter(s => s.status === '离校办理中' && s.unreturned === 0 && !s.key_blocking && s.clean_ok).length },
      { key: 'unret', label: '有未还物资', tone: 'danger', count: allStudents.filter(s => s.unreturned > 0).length },
      { key: 'done', label: '已离校', count: allStudents.filter(s => s.status === '已离校').length },
    ], depQuick, k => { depQuick = k; renderTable(true); }));
  }

  function renderTable(resetPage = false) {
    const rows = allStudents.filter(s => {
      if (depQuick === 'ing' && s.status !== '离校办理中') return false;
      if (depQuick === 'key' && !s.key_blocking) return false;
      if (depQuick === 'ready' && !(s.status === '离校办理中' && s.unreturned === 0 && !s.key_blocking && s.clean_ok)) return false;
      if (depQuick === 'unret' && !(s.unreturned > 0)) return false;
      if (depQuick === 'done' && s.status !== '已离校') return false;
      if (sexSel.value && s.sex !== sexSel.value) return false;
      if (clsSel.value === '__none__' && s.class_name) return false;
      if (clsSel.value && clsSel.value !== '__none__' && s.class_name !== clsSel.value) return false;
      return matchKw(
        kwInput.value,
        s.name, s.report_no, s.campus, s.phone, s.idcard_mask,
        s.class_name, s.dorm_label, s.dorm_snapshot, s.bed_name, s.key_code, s.water_card_no, s.by_name
      );
    });
    countMeta.textContent = `显示 ${rows.length} / ${allStudents.length} 人`;
    dt.setRows(rows, { resetPage });
  }

  function openSupplyUndoDialog(sid, studentName, item) {
    const reasonInp = el('input', {
      class: 'input',
      maxlength: 120,
      placeholder: '必填：请说明撤回原因（如误点已收回）',
    });
    const presets = ['误点已收回', '学生暂未归还', '拿错物品需重收'];
    openDialog({
      title: `撤回物资收回：${item.name}`,
      description: `将 ${studentName} 的「${item.name}」从已收回撤回为已领，系统会同步扣回 1 件库存并记录修正流水。`,
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap' },
          ...presets.map(p => btn(p, {
            size: 'sm', variant: 'outline',
            onClick: () => { reasonInp.value = p; reasonInp.focus(); },
          }))
        ),
        el('div', { class: 'field' }, el('label', {}, '撤回原因（必填）'), reasonInp)
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '确认撤回',
          variant: 'destructive',
          onClick: async ({ event }) => {
            const target = event && event.currentTarget;
            const reason = reasonInp.value.trim();
            if (!reason) { toast('请填写撤回原因', 'warn'); reasonInp.focus(); return false; }
            const res = await runAction(target, () => api('/api/depart/supply-undo', {
              student_id: sid,
              item_id: item.item_id,
              reason,
            }), {
              okMsg: `已撤回「${item.name}」收回状态，库存已同步扣回`,
            });
            if (res === undefined) return false;
            show(sid);
            loadList(true);
          },
        },
      ],
    });
    setTimeout(() => reasonInp.focus(), 30);
  }

  function openKeyReturnDialog(sid, studentName, dorm) {
    const noteInp = el('input', { class: 'input', maxlength: 120, placeholder: '交接备注（可选）' });
    const sigPad = createSignaturePad({ width: 420, height: 120, label: '归还人/接收老师签字（可选）' });
    openDialog({
      title: `归还宿舍钥匙：${dorm.building} ${dorm.room}`,
      description: `确认 ${studentName} 已将钥匙/锁交回老师保管，完成后解除离校钥匙门禁。`,
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'field' }, el('label', {}, '备注（可选）'), noteInp),
        sigPad.el
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '确认已归还老师',
          variant: 'primary',
          iconName: 'check',
          onClick: async ({ event }) => {
            const target = event && event.currentTarget;
            const res = await runAction(target, () => api('/api/dorm/key/action', {
              dorm_id: dorm.id,
              action: 'return',
              note: noteInp.value.trim(),
              sign_from: sigPad.toDataUrl(),
            }), { okMsg: '钥匙已登记归还老师' });
            if (res === undefined) return false;
            sfx('ok');
            show(sid);
            loadList(true);
          },
        },
      ],
    });
  }

  function openKeyTransferDialog(sid, studentName, dorm, roommates) {
    if (!roommates || !roommates.length) {
      toast('同宿舍暂无其他在宿非离校同学，请选择归还老师或登记丢失', 'warn');
      return;
    }
    const sel = el('select', { class: 'select' },
      ...roommates.map(rm => el('option', { value: String(rm.student_id) },
        `${rm.name}${rm.bed_name ? `（${rm.bed_name}）` : (rm.bed_no ? `（${rm.bed_no}号床）` : '')}`
      ))
    );
    const noteInp = el('input', { class: 'input', maxlength: 120, placeholder: '转交说明（可选）' });
    const sigFrom = createSignaturePad({ width: 420, height: 110, label: `转交人签字：${studentName}（可选）` });
    const sigTo = createSignaturePad({ width: 420, height: 110, label: '接收同学签字（可选）' });
    openDialog({
      title: `钥匙转交同室同学：${dorm.building} ${dorm.room}`,
      description: '将钥匙保管权正式移交给同宿舍在宿同学，双方可现场手写留痕。',
      size: 'lg',
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'field' }, el('label', {}, '选择接收同学'), sel),
        el('div', { class: 'field' }, el('label', {}, '备注（可选）'), noteInp),
        el('div', { class: 'grid-2' }, sigFrom.el, sigTo.el)
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '确认转交',
          variant: 'primary',
          iconName: 'arrow-left-right',
          onClick: async ({ event }) => {
            const target = event && event.currentTarget;
            const toId = Number(sel.value);
            if (!toId) { toast('请选择接收同学', 'warn'); return false; }
            const res = await runAction(target, () => api('/api/dorm/key/action', {
              dorm_id: dorm.id,
              action: 'transfer',
              to_student_id: toId,
              note: noteInp.value.trim(),
              sign_from: sigFrom.toDataUrl(),
              sign_to: sigTo.toDataUrl(),
            }), { okMsg: '钥匙已转交同宿舍同学' });
            if (res === undefined) return false;
            sfx('ok');
            show(sid);
            loadList(true);
          },
        },
      ],
    });
  }

  function openKeyLostDialog(sid, studentName, dorm, defaultFee) {
    const feeVal = roundMoney(defaultFee ?? state.settings.key_lost_fee ?? 10);
    const feeInp = el('input', { type: 'number', class: 'input num', min: '0', max: '1000', step: '0.01', value: String(feeVal) });
    const noteInp = el('input', { class: 'input', maxlength: 120, value: '钥匙/锁丢失', placeholder: '丢失说明' });
    openDialog({
      title: `登记钥匙/锁丢失：${dorm.building} ${dorm.room}`,
      description: `将解除 ${studentName} 的钥匙门禁，并同步把扣款写入该生离校押金核算中。`,
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'field' }, el('label', {}, '丢失扣款金额（元）'), feeInp),
        el('div', { class: 'field' }, el('label', {}, '备注说明'), noteInp)
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '确认登记丢失并扣款',
          variant: 'destructive',
          iconName: 'shield-alert',
          onClick: async ({ event }) => {
            const target = event && event.currentTarget;
            const amount = feeInp.value === '' ? 0 : roundMoney(feeInp.value);
            const res = await runAction(target, () => api('/api/dorm/key/action', {
              dorm_id: dorm.id,
              action: 'lost',
              deduct_amount: amount,
              note: noteInp.value.trim(),
            }), { okMsg: `已登记钥匙/锁丢失，拟扣 ${fmtMoney(amount)}` });
            if (res === undefined) return false;
            show(sid);
            loadList(true);
          },
        },
      ],
    });
  }

  async function show(sid, scroll = false) {
    let j;
    try { j = await api('/api/depart/detail', { student_id: sid }); }
    catch (e) { toast(e.message, 'err'); return; }
    const s = j.student;
    const dep = j.departure || {};
    const closeBtn = btn('收起', { size: 'sm', variant: 'ghost', iconName: 'x', onClick: () => { panel.replaceChildren(); panel.hidden = true; } });
    const body = [];

    if (s.status === '已离校') {
      const paidDep = j.deposit && j.deposit.paid ? roundMoney(j.deposit.amount) : 0;
      const dKey = roundMoney(dep.deduct_key);
      const dDmg = roundMoney(dep.deduct_damage);
      const dHyg = roundIntMoney(dep.deduct_hygiene);
      const dSup = roundMoney(dep.deduct_supply);
      const dormSnap = dep.dorm_snapshot || (j.dorm ? `${j.dorm.building} ${j.dorm.room}${j.dorm.bed_name ? ` · ${j.dorm.bed_name}` : ''}` : '无宿舍');
      const hasValidSign = dep.sign_png && SAFE_SIGN_RE.test(dep.sign_png);
      body.push(
        el('div', { class: 'notice', 'data-tone': 'ok', role: 'status' },
          el('span', {}, [
            '已完成离校办理',
            `时间：${fmtDT(dep.at) || '—'}`,
            `经办：${opText(dep) || '—'}`,
            `退宿床位快照：${dormSnap || '无宿舍'}`,
          ].filter(Boolean).join(' · '))
        ),
        el('div', { class: 'deduct-summary-card' },
          el('div', { class: 'deduct-row' }, el('span', {}, '实缴公物押金'), el('strong', {}, j.deposit && j.deposit.paid ? fmtMoney(paidDep) : '未缴（¥0.00）')),
          el('div', { class: 'deduct-row' }, el('span', {}, '− 钥匙 / 锁丢失扣款'), el('span', {}, `- ${fmtMoney(dKey)}`)),
          el('div', { class: 'deduct-row' }, el('span', {}, '− 宿舍资产损坏扣款'), el('span', {}, `- ${fmtMoney(dDmg)}`)),
          el('div', { class: 'deduct-row' }, el('span', {}, '− 宿舍卫生 / 保洁扣款'), el('span', {}, `- ${fmtMoney(dHyg)}`)),
          el('div', { class: 'deduct-row' }, el('span', {}, '− 物资遗失扣款'), el('span', {}, `- ${fmtMoney(dSup)}`)),
          el('div', { class: 'deduct-row is-total' }, el('span', {}, '= 实际退还押金'), el('span', {}, fmtMoney(dep.refund || 0)))
        ),
        el('div', { class: 'row-between', style: 'flex-wrap:wrap;gap:10px' },
          el('div', { class: 'row', style: 'gap:10px;flex-wrap:wrap' },
            dep.receipt_signed ? pill('押金条/收据已签字核验', 'ok') : pill('收据未标记核验', 'neutral'),
            dep.receipt_note ? el('span', { class: 'muted' }, `收据备注：${dep.receipt_note}`) : null,
            dep.refund_note ? el('span', { class: 'muted' }, `退费备注：${dep.refund_note}`) : null,
            hasValidSign ? el('img', { class: 'sig-preview-img', src: dep.sign_png, alt: '离校退费手写签字' }) : null
          ),
          btn('打印离校退费凭证', {
            variant: 'primary',
            iconName: 'printer',
            onClick: () => printDepartureReceipt(j),
          })
        )
      );
    } else if (!['在训', '请假中', '离校办理中'].includes(s.status)) {
      body.push(el('p', { class: 'muted', style: 'margin:0' }, `${s.name} 当前状态为「${s.status}」，暂不能办理离校。`));
    } else if (s.status !== '离校办理中') {
      body.push(
        el('p', { class: 'muted', style: 'margin:0 0 12px' }, '开始离校后，系统自动结清该生未销假的请假单，进入「1. 物资交回 → 2. 离校检查（资产/卫生） → 3. 费用退还」三步闭环流程。'),
        btn('开始离校办理', {
          iconName: 'door-open',
          onClick: async (ev) => {
            const res = await runAction(ev.currentTarget, () => api('/api/depart/start', { student_id: sid }), { okMsg: '已进入离校办理' });
            if (res !== undefined) { show(sid); loadList(true); }
          },
        })
      );
    } else {
      const sups = j.supplies || [];
      const blocking = sups.filter(x => x.status === '已领').length;
      const keyBlocking = !!j.key_blocking;
      const step1Done = blocking === 0 && !keyBlocking;
      const cleanOk = !!dep.clean_ok;
      const keyLostFee = roundMoney(j.key_lost_fee ?? state.settings.key_lost_fee ?? 10);
      const inspectItems = (Array.isArray(j.inspect_items) && j.inspect_items.length ? j.inspect_items : DEFAULT_INSPECT_ITEMS)
        .map(it => ({ ...it, group: it.group || ((it.k || it.key) === 'hygiene' ? 'hygiene' : 'asset') }));
      const assetItems = inspectItems.filter(it => it.group !== 'hygiene');
      const hygieneItem = inspectItems.find(it => it.group === 'hygiene') || { k: 'hygiene', label: '卫生情况', group: 'hygiene' };
      const paidDep = j.deposit && j.deposit.paid ? roundMoney(j.deposit.amount) : 0;

      const secSuppliesEl = el('div', { class: 'stack-sm' });
      const secInspectEl = el('div', { class: 'stack-sm' });
      const secRefundEl = el('div', { class: 'stack-sm' });

      // 3-Step Closed-Loop Stepper
      body.push(
        el('div', { class: 'stepper' },
          el('button', {
            type: 'button',
            class: `step-btn ${step1Done ? 'is-done' : 'is-active'}`,
            onclick: () => secSuppliesEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' }),
          },
            el('span', { class: 'step-num' }, step1Done ? '✓' : '1'),
            el('span', {}, `物资交回${blocking ? `（剩 ${blocking}）` : (keyBlocking ? '（待交钥匙）' : '')}`)
          ),
          el('button', {
            type: 'button',
            class: `step-btn ${cleanOk ? 'is-done' : (step1Done ? 'is-active' : '')}`,
            onclick: () => secInspectEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' }),
          },
            el('span', { class: 'step-num' }, cleanOk ? '✓' : '2'),
            el('span', {}, '离校检查（资产/卫生）')
          ),
          el('button', {
            type: 'button',
            class: `step-btn ${step1Done && cleanOk ? 'is-active' : ''}`,
            onclick: () => secRefundEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' }),
          },
            el('span', { class: 'step-num' }, '3'),
            el('span', {}, '费用退还')
          )
        )
      );

      // Step 1: 1. 物资交回（宿舍物资退回 + 校园卡退还 + 钥匙/锁头交接）
      secSuppliesEl.append(
        el('div', { class: 'row-between' },
          el('h3', { class: 'panel-title' }, '1. 物资交回（宿舍物资 / 校园卡 / 钥匙锁具）'),
          blocking > 0 ? btn(`一键收回全部 (${blocking} 项)`, {
            size: 'sm', iconName: 'check-check',
            onClick: async (ev) => {
              const r = await runAction(ev.currentTarget, () => api('/api/depart/supply-all', { student_id: sid }), {
                okMsg: res => `已一键收回 ${res.count} 项物资`,
              });
              if (r !== undefined) { sfx('ok'); show(sid); loadList(true); }
            },
          }) : null
        ),
        sups.length ? el('div', { class: 'table-wrap' }, el('table', { class: 'tbl' },
          el('thead', {}, el('tr', {}, el('th', {}, '物资'), el('th', {}, '状态'), el('th', {}, '备注'), el('th', {}, '经办'), el('th', {}, '操作'))),
          el('tbody', {}, sups.map(x => el('tr', {},
            el('td', {}, x.name, x.archived ? el('span', { class: 'muted' }, '（归档）') : null),
            el('td', {}, pill(x.status, x.status === '已还' ? 'ok' : (x.status === '已领' ? 'danger' : 'neutral'))),
            el('td', { class: 'muted' }, x.note || ''),
            el('td', { class: 'muted nowrap' }, x.at ? opText(x) : '—'),
            el('td', {}, x.status === '已领' ? btn('确认收回', {
              size: 'sm', variant: 'outline',
              onClick: async (ev) => {
                const res = await runAction(ev.currentTarget, () => api('/api/depart/supply', { student_id: sid, item_id: x.item_id }), { okMsg: `已收回「${x.name}」` });
                if (res !== undefined) { show(sid); loadList(true); }
              },
            }) : (x.status === '已还'
              ? el('div', { class: 'row gap-1' },
                  el('span', { class: 'muted' }, '已收回'),
                  (!dep.done && canProcess) ? btn('撤回', {
                    size: 'sm',
                    variant: 'ghost',
                    iconName: 'rotate-ccw',
                    title: '误操作撤回收回（库存同步扣回）',
                    onClick: () => openSupplyUndoDialog(sid, s.name, x),
                  }) : null
                )
              : el('span', { class: 'muted' }, '无需收回')))
          )))
        )) : el('p', { class: 'muted', style: 'margin:0' }, '无宿舍物资领取记录，无需收回')
      );

      const wcNo = (j.water_card && j.water_card.card_no) || j.water_card_no || s.water_card_no || '';
      if (wcNo) {
        const canReturnWc = has(['watercard.issue', 'depart.process']);
        secSuppliesEl.append(el('div', { class: 'receipt-check-bar', style: 'margin-top:4px' },
          el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;flex:1' },
            el('span', { class: 'wc-badge is-issued' }, `在持校园卡 ${wcNo}`),
            el('span', { class: 'muted', style: 'font-size:12.5px' }, '请当面收回校园卡；若未提前退卡，办结退费时系统也会自动退卡回库')
          ),
          canReturnWc ? btn('退校园卡回库', {
            size: 'sm', variant: 'outline', iconName: 'rotate-ccw',
            onClick: async (ev) => {
              const target = ev.currentTarget;
              const ok = await askConfirm('确认退校园卡回库？', `将 ${s.name} 在持的校园卡「${wcNo}」退回空闲待发库。`);
              if (!ok) return;
              const res = await runAction(target, () => api('/api/watercards/return', {
                student_id: sid,
                note: '离校退校园卡',
              }), { okMsg: `校园卡 ${wcNo} 已退回库` });
              if (res !== undefined) { sfx('ok'); show(sid); loadList(true); }
            },
          }) : null
        ));
      }

      // 钥匙 / 锁具交接（归属第 1 步物资交回）
      if (!j.dorm) {
        secSuppliesEl.append(el('p', { class: 'muted', style: 'margin:4px 0 0' }, '宿舍钥匙/锁：该生当前未分配宿舍，无需交接。'));
      } else {
        const dorm = j.dorm;
        const logs = j.key_logs || [];
        secSuppliesEl.append(
          el('div', { class: 'row', style: 'gap:10px;flex-wrap:wrap;margin-top:6px' },
            el('strong', {}, `钥匙/锁交接 · ${dorm.building} ${dorm.room}${dorm.bed_name ? ` · ${dorm.bed_name}` : ''}`),
            keyBadgeNode(dorm.key_status || 'idle', {
              blocking: keyBlocking,
              code: dorm.key_code,
              holder: dorm.key_holder_name,
            }),
            dorm.key_code ? el('span', { class: 'muted num' }, `编号：${dorm.key_code}`) : el('span', { class: 'muted' }, '未设置编号')
          )
        );
        if (keyBlocking) {
          secSuppliesEl.append(
            el('div', { class: 'notice', 'data-tone': 'danger', role: 'alert' },
              el('div', { class: 'stack-xs', style: 'width:100%' },
                el('strong', {}, `该生为本宿舍钥匙保管人，离校前必须办妥（丢失扣 ${fmtMoney(keyLostFee)}）：`),
                el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;margin-top:6px' },
                  btn('归还钥匙给老师', {
                    size: 'sm', variant: 'primary', iconName: 'check',
                    onClick: () => openKeyReturnDialog(sid, s.name, dorm),
                  }),
                  btn('转交同宿舍同学', {
                    size: 'sm', variant: 'outline', iconName: 'arrow-left-right',
                    onClick: () => openKeyTransferDialog(sid, s.name, dorm, j.roommates || []),
                  }),
                  btn(`登记钥匙/锁丢失（扣 ${fmtMoney(keyLostFee)}）`, {
                    size: 'sm', variant: 'destructive-outline', iconName: 'shield-alert',
                    onClick: () => openKeyLostDialog(sid, s.name, dorm, keyLostFee),
                  })
                )
              )
            )
          );
        }
        if (logs.length) {
          secSuppliesEl.append(
            el('div', { class: 'key-log-list' },
              ...logs.slice(0, 6).map(lg => {
                const act = KEY_ACTION_LABEL[lg.action] || lg.action;
                const names = [lg.from_student_name || lg.from_name, lg.to_student_name || lg.to_name].filter(Boolean).join(' → ');
                const metaStr = [fmtDT(lg.at), lg.by_name || lg.by].filter(Boolean).join(' ');
                return el('div', { class: 'key-log-item' },
                  el('strong', {}, act),
                  names ? ` · ${names}` : '',
                  Number(lg.deduct_amount) > 0 ? ` · 扣 ${fmtMoney(lg.deduct_amount)}` : '',
                  lg.note ? `（${lg.note}）` : '',
                  metaStr ? el('span', { class: 'muted' }, ` · ${metaStr}`) : null
                );
              })
            )
          );
        }
      }
      body.push(secSuppliesEl);

      // Step 2: 2. 离校检查（双卡片专区：宿舍资产检查 vs 宿舍卫生检查）
      body.push(el('hr', { class: 'divider' }));
      const rawIns = dep.inspect && typeof dep.inspect === 'object' ? dep.inspect : {};
      const draftItems = {};
      for (const it of inspectItems) {
        const itemKey = it.k || it.key;
        const cur = rawIns[itemKey];
        let initDed = cur && Number(cur.deduct) > 0 ? roundMoney(cur.deduct) : 0;
        if (itemKey === 'key_lock' && initDed === 0 && roundMoney(dep.deduct_key) > 0) initDed = roundMoney(dep.deduct_key);
        if (itemKey === 'hygiene') initDed = roundIntMoney(initDed || dep.deduct_hygiene);
        draftItems[itemKey] = {
          ok: cur && cur.ok !== undefined ? !!cur.ok : (itemKey === 'hygiene' && initDed > 0 ? false : true),
          note: cur && cur.note ? String(cur.note) : '',
          deduct: initDed,
        };
        if (itemKey === 'key_lock' && draftItems[itemKey].deduct > 0 && cur && cur.ok === false) {
          draftItems[itemKey].ok = false;
        }
      }

      const supplyDedInp = el('input', {
        type: 'number', min: '0', max: '9999', step: '0.01',
        value: String(roundMoney(dep.deduct_supply)),
        class: 'input input-sm num',
        style: 'width:96px',
        disabled: !canProcess,
      });
      const receiptChk = el('input', {
        type: 'checkbox',
        checked: !!dep.receipt_signed,
        disabled: !canProcess,
      });
      const receiptNoteInp = el('input', {
        class: 'input input-sm',
        value: dep.receipt_note || '',
        placeholder: '收据/押金条核验备注（可选）',
        style: 'min-width:190px;flex:1',
        disabled: !canProcess,
      });
      const cleanNoteInp = el('input', {
        class: 'input input-sm',
        value: dep.clean_note || '',
        placeholder: '离校检查综合备注（可选）',
        style: 'min-width:200px;flex:1',
        disabled: !canProcess,
      });

      const dKeyValEl = el('span', {}, fmtMoney(0));
      const dDmgValEl = el('span', {}, fmtMoney(0));
      const dHygValEl = el('span', {}, fmtMoney(0));
      const dSupValEl = el('span', {}, fmtMoney(0));
      const assetSubValEl = el('strong', { class: 'num' }, fmtMoney(0));
      const sugValEl = el('span', {}, fmtMoney(paidDep));
      const refInp = el('input', {
        type: 'number', min: '0', max: String(paidDep), step: '0.01',
        value: String(paidDep),
        class: 'input input-sm num',
        style: 'width:120px',
        disabled: !canRefund,
      });
      let refTouched = false;
      refInp.addEventListener('input', () => { refTouched = true; });

      function getTotals() {
        let dKey = 0;
        let dDmg = 0;
        let dHyg = 0;
        for (const it of inspectItems) {
          const itemKey = it.k || it.key;
          const st = draftItems[itemKey];
          if (itemKey === 'hygiene') {
            dHyg = st.ok ? 0 : roundIntMoney(st.deduct);
          } else if (itemKey === 'key_lock') {
            dKey += st.ok ? 0 : roundMoney(st.deduct);
          } else {
            dDmg += st.ok ? 0 : roundMoney(st.deduct);
          }
        }
        dDmg = roundMoney(dDmg);
        dKey = roundMoney(dKey);
        const dSup = roundMoney(supplyDedInp.value);
        const totalDed = roundMoney(dKey + dDmg + dHyg + dSup);
        const suggested = Math.max(0, roundMoney(paidDep - totalDed));
        return { dKey, dDmg, dHyg, dSup, totalDed, suggested };
      }

      function syncSummary() {
        const { dKey, dDmg, dHyg, dSup, suggested } = getTotals();
        dKeyValEl.textContent = `- ${fmtMoney(dKey)}`;
        dDmgValEl.textContent = `- ${fmtMoney(dDmg)}`;
        dHygValEl.textContent = `- ${fmtMoney(dHyg)}`;
        dSupValEl.textContent = `- ${fmtMoney(dSup)}`;
        assetSubValEl.textContent = fmtMoney(dDmg);
        sugValEl.textContent = fmtMoney(suggested);
        if (!refTouched) {
          refInp.value = String(suggested);
        }
      }

      const assetListHost = el('div', { class: 'inspect-grid' });
      const hygienePanelHost = el('div', { class: 'stack-sm' });

      function renderAssetPanel() {
        const cards = assetItems.map(it => {
          const itemKey = it.k || it.key;
          const st = draftItems[itemKey];
          const noteEl = el('input', {
            class: 'input input-sm',
            value: st.note,
            placeholder: '损坏/缺失说明',
            disabled: !canProcess,
            oninput: (ev) => { st.note = ev.target.value; },
          });
          const dedEl = el('input', {
            type: 'number', min: '0', max: '9999', step: '0.01',
            class: 'input input-sm num',
            value: st.deduct > 0 ? String(st.deduct) : '',
            placeholder: '扣款(元)',
            disabled: !canProcess,
            oninput: (ev) => {
              st.deduct = roundMoney(ev.target.value);
              syncSummary();
            },
          });
          const toRepairBtn = (!st.ok && canReportRepair && j.dorm) ? btn('转维修单', {
            size: 'sm', variant: 'outline', iconName: 'wrench',
            title: '直接为该损坏设施生成校园维修工单',
            onClick: async (ev) => {
              const target = ev.currentTarget;
              const desc = `离校查房损坏：${it.label}${st.note ? `（${st.note}）` : ''}（学员：${s.name}）`;
              await runAction(target, () => api('/api/repairs/report', {
                dorm_id: j.dorm.id,
                location_type: 'dorm',
                description: desc,
              }), { okMsg: `已为「${it.label}」生成维修工单` });
            },
          }) : null;
          return el('div', { class: `inspect-item${st.ok ? '' : ' is-bad'}` },
            el('div', { class: 'inspect-head' },
              el('span', {}, it.label),
              el('div', { class: 'row', style: 'gap:4px' },
                btn('完好', {
                  size: 'sm',
                  variant: st.ok ? 'primary' : 'outline',
                  disabled: !canProcess,
                  onClick: () => {
                    st.ok = true;
                    st.deduct = 0;
                    renderAssetPanel();
                    syncSummary();
                  },
                }),
                btn('损坏', {
                  size: 'sm',
                  variant: !st.ok ? 'destructive' : 'outline',
                  disabled: !canProcess,
                  onClick: () => {
                    st.ok = false;
                    if (itemKey === 'key_lock' && !st.deduct) st.deduct = keyLostFee;
                    renderAssetPanel();
                    syncSummary();
                  },
                })
              )
            ),
            !st.ok ? noteEl : null,
            !st.ok ? el('div', { class: 'row-between', style: 'gap:6px;flex-wrap:wrap' },
              el('div', { class: 'row', style: 'gap:6px;flex:1' },
                el('span', { class: 'muted', style: 'font-size:12px;white-space:nowrap' }, '扣款'),
                dedEl
              ),
              toRepairBtn
            ) : null
          );
        });
        assetListHost.replaceChildren(...cards);
      }

      function renderHygienePanel() {
        const hKey = hygieneItem.k || hygieneItem.key || 'hygiene';
        const st = draftItems[hKey];
        const hygNoteInp = el('input', {
          class: 'input input-sm',
          value: st.note,
          placeholder: '卫生检查说明（如地面未扫/垃圾未清/需保洁）',
          disabled: !canProcess,
          oninput: (ev) => { st.note = ev.target.value; },
        });
        const hygDedInp = el('input', {
          type: 'number', min: '0', max: '9999', step: '1',
          class: 'input input-sm num',
          value: st.deduct > 0 ? String(roundIntMoney(st.deduct)) : '',
          placeholder: '整数元，如 20',
          style: 'width:120px',
          disabled: !canProcess || st.ok,
          oninput: (ev) => {
            st.deduct = roundIntMoney(ev.target.value);
            syncSummary();
          },
        });
        hygienePanelHost.replaceChildren(...[
          el('div', { class: 'row-between', style: 'flex-wrap:wrap;gap:8px' },
            el('div', { class: 'row gap-1', style: 'align-items:center' },
              el('strong', {}, '🧹 宿舍卫生检查'),
              pill(st.ok ? '卫生达标' : '待整改/扣保洁费', st.ok ? 'ok' : 'danger')
            ),
            el('div', { class: 'row', style: 'gap:6px' },
              btn('达标', {
                size: 'sm',
                variant: st.ok ? 'primary' : 'outline',
                disabled: !canProcess,
                onClick: () => {
                  st.ok = true;
                  st.deduct = 0;
                  renderHygienePanel();
                  syncSummary();
                },
              }),
              btn('不达标', {
                size: 'sm',
                variant: !st.ok ? 'destructive' : 'outline',
                disabled: !canProcess,
                onClick: () => {
                  st.ok = false;
                  renderHygienePanel();
                  syncSummary();
                },
              })
            )
          ),
          el('div', { class: 'stack-xs' },
            el('div', { class: 'muted-sm' }, '卫生核验细项（点击快捷标注异常项）：'),
            el('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap' },
              ...HYGIENE_CHECK_HINTS.map(h => el('button', {
                type: 'button',
                class: 'qp-btn',
                disabled: !canProcess,
                onclick: () => {
                  st.ok = false;
                  st.note = st.note ? (st.note.includes(h) ? st.note : `${st.note}；${h}未达标`) : `${h}未达标`;
                  renderHygienePanel();
                  syncSummary();
                },
              }, h))
            )
          ),
          el('div', { class: 'field' },
            el('label', {}, '卫生检查说明'),
            hygNoteInp
          ),
          el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;align-items:center' },
            el('label', { class: 'muted nowrap' }, '宿舍卫生/保洁扣款（元，整数）：'),
            hygDedInp
          ),
          canProcess ? el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;margin-top:4px' },
            btn('卫生验收达标并保存', {
              size: 'sm', variant: 'primary', iconName: 'check',
              onClick: async (ev) => {
                st.ok = true;
                st.deduct = 0;
                renderHygienePanel();
                syncSummary();
                await saveInspect(ev.currentTarget, true);
              },
            }),
            btn('打回重扫（暂存待整改）', {
              size: 'sm', variant: 'destructive-outline',
              onClick: async (ev) => {
                st.ok = false;
                renderHygienePanel();
                syncSummary();
                await saveInspect(ev.currentTarget, false);
              },
            })
          ) : null,
        ].filter(Boolean));
      }

      supplyDedInp.addEventListener('input', syncSummary);
      renderAssetPanel();
      renderHygienePanel();
      syncSummary();

      async function saveInspect(btnEl, forcePass = true) {
        const itemsPayload = {};
        for (const it of inspectItems) {
          const itemKey = it.k || it.key;
          const st = draftItems[itemKey];
          itemsPayload[itemKey] = {
            ok: !!st.ok,
            note: String(st.note || '').trim(),
            deduct: st.ok ? 0 : (itemKey === 'hygiene' ? roundIntMoney(st.deduct) : roundMoney(st.deduct)),
          };
        }
        const { dKey, dDmg, dHyg, dSup } = getTotals();
        const res = await runAction(btnEl, () => api('/api/depart/inspect', {
          student_id: sid,
          items: itemsPayload,
          clean_ok: forcePass,
          note: cleanNoteInp.value.trim(),
          receipt_signed: receiptChk.checked ? 1 : 0,
          receipt_note: receiptNoteInp.value.trim(),
          deduct_key: dKey,
          deduct_damage: dDmg,
          deduct_hygiene: dHyg,
          deduct_supply: dSup,
        }), {
          okMsg: r => forcePass
            ? `离校检查已保存（总扣款 ${fmtMoney(r.total_deduct)}，建议应退 ${fmtMoney(r.suggested_refund)}）`
            : '已打回暂存为待整改',
        });
        if (res !== undefined) {
          if (forcePass) sfx('ok');
          show(sid);
          loadList(true);
        }
      }

      secInspectEl.append(
        el('div', { class: 'row-between', style: 'flex-wrap:wrap;gap:8px' },
          el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' },
            el('h3', { class: 'panel-title' }, '2. 离校检查（宿舍资产检查 / 宿舍卫生检查）'),
            cleanOk ? pill('已验收通过', 'ok') : pill('待保存验收', 'warn')
          ),
          canProcess ? el('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap' },
            btn('一键全部正常通过', {
              size: 'sm', variant: 'outline', iconName: 'check-check',
              onClick: async (ev) => {
                for (const it of inspectItems) {
                  const itemKey = it.k || it.key;
                  draftItems[itemKey].ok = true;
                  draftItems[itemKey].note = '';
                  draftItems[itemKey].deduct = 0;
                }
                renderAssetPanel();
                renderHygienePanel();
                syncSummary();
                await saveInspect(ev.currentTarget, true);
              },
            }),
            btn('保存离校检查', {
              size: 'sm', variant: 'primary', iconName: 'check',
              onClick: (ev) => saveInspect(ev.currentTarget, true),
            })
          ) : null
        ),
        el('div', { class: 'inspect-split-grid' },
          el('div', { class: 'inspect-panel-asset stack-sm' },
            el('div', { class: 'row-between', style: 'flex-wrap:wrap;gap:6px' },
              el('strong', {}, '📦 宿舍资产检查（7 项设施）'),
              el('span', { class: 'muted-sm' }, '资产损坏扣款：', assetSubValEl)
            ),
            assetListHost
          ),
          el('div', { class: 'inspect-panel-hygiene' }, hygienePanelHost)
        ),
        el('div', { class: 'receipt-check-bar' },
          el('label', { class: 'row', style: 'gap:6px;cursor:pointer;font-weight:500' },
            receiptChk,
            el('span', {}, '押金条背面已签字 / 收据已核验')
          ),
          receiptNoteInp,
          el('div', { class: 'row', style: 'gap:6px' },
            el('span', { class: 'muted nowrap' }, '物资遗失扣款：'),
            supplyDedInp
          )
        ),
        el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' },
          cleanNoteInp,
          canProcess ? btn('暂存为未通过/待整改', {
            size: 'sm', variant: 'destructive-outline',
            onClick: (ev) => saveInspect(ev.currentTarget, false),
          }) : null
        )
      );
      body.push(secInspectEl);
      body.push(el('hr', { class: 'divider' }));

      // Step 3: 3. 费用退还（扣款汇总 + 电子手写签字 + 办结 / 财务同步状态卡）
      const refNote = el('input', {
        class: 'input input-sm',
        value: dep.refund_note || '',
        placeholder: '扣损或退款说明（可选）',
        style: 'min-width:220px;flex:1',
        disabled: !canRefund,
      });
      const sigPad = canRefund
        ? createSignaturePad({
            width: 440,
            height: 150,
            initialDataUrl: dep.sign_png || '',
            label: '学员 / 家长手写确认离校与退费金额',
          })
        : null;
      const paperSignedChk = el('input', { type: 'checkbox' });

      const missingReasons = [];
      if (blocking > 0) missingReasons.push(`1. 仍有 ${blocking} 项物资未收回`);
      if (keyBlocking) missingReasons.push('1. 宿舍钥匙待交接');
      if (!cleanOk) missingReasons.push('2. 离校检查尚未验收通过');

      secRefundEl.append(...[
        el('div', { class: 'row-between', style: 'flex-wrap:wrap;gap:8px' },
          el('h3', { class: 'panel-title' }, '3. 费用退还（押金核算与财务结算）'),
          has(['deposit.refund', 'fee.record', 'fee.edit']) ? btn('前往财务管理 → 离校退费', {
            size: 'sm', variant: 'outline', iconName: 'wallet',
            onClick: () => navigate('#fees', { tab: 'refund' }),
          }) : null
        ),
        el('div', { class: 'deduct-summary-card' },
          el('div', { class: 'deduct-row' }, el('span', {}, '可退押金上限（实缴公物押金）'), el('strong', {}, j.deposit && j.deposit.paid ? fmtMoney(paidDep) : '未缴（¥0.00）')),
          el('div', { class: 'deduct-row' }, el('span', {}, '− 钥匙 / 锁丢失扣款'), dKeyValEl),
          el('div', { class: 'deduct-row' }, el('span', {}, '− 宿舍资产损坏扣款'), dDmgValEl),
          el('div', { class: 'deduct-row' }, el('span', {}, '− 宿舍卫生 / 保洁扣款'), dHygValEl),
          el('div', { class: 'deduct-row' }, el('span', {}, '− 物资遗失扣款'), dSupValEl),
          el('div', { class: 'deduct-row is-total' }, el('span', {}, '= 应退净额'), sugValEl)
        ),
        canRefund ? el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' },
          el('label', { class: 'muted nowrap' }, '实退金额（元）：'),
          refInp,
          el('span', { class: 'muted', style: 'font-size:12px' }, `上限 ${fmtMoney(paidDep)}`),
          refNote
        ) : null,
        sigPad ? el('div', { class: 'stack-xs' },
          el('div', { class: 'row-between', style: 'gap:8px;flex-wrap:wrap;align-items:center' },
            el('span', { class: 'muted', style: 'font-size:13px;font-weight:500' }, '电子手写签字确认（支持鼠标与触屏）：'),
            el('label', { class: 'check-label', style: 'font-size:12.5px' }, paperSignedChk, '已纸质签字存档')
          ),
          sigPad.el
        ) : null,
        missingReasons.length ? el('div', { class: 'notice', 'data-tone': 'warn', role: 'status' },
          el('span', {}, `完成费用退还前还需完成：${missingReasons.join('；')}`)
        ) : null,
        !canRefund ? el('div', { class: 'notice', 'data-tone': missingReasons.length ? 'info' : 'ok', role: 'status' },
          el('span', {}, missingReasons.length
            ? '完成「物资交回」与「离校检查」保存后，将自动同步至【财务管理 → 离校退费】等待财务结算。'
            : '✅ 已同步至【财务管理 → 离校退费】待财务结算（当前账号无退费权限，由财务老师核对签字后完结）。')
        ) : null,
        el('div', { class: 'row-between', style: 'flex-wrap:wrap;gap:8px' },
          canRefund ? btn(
            missingReasons.length ? '请先完成前置步骤后办结' : '确认退押金并完成离校',
            {
              variant: 'destructive',
              iconName: missingReasons.length ? 'shield-alert' : 'check-check',
              disabled: missingReasons.length > 0,
              onClick: async (ev) => {
                const btnEl = ev.currentTarget;
                const val = refInp.value === '' ? 0 : roundMoney(refInp.value);
                const { dKey, dDmg, dHyg, dSup, totalDed, suggested } = getTotals();
                if (val > suggested) {
                  toast(`实退金额不能超过应退净额上限 ${fmtMoney(suggested)}`, 'warn');
                  refInp.focus();
                  return;
                }
                if (sigPad && sigPad.isEmpty() && !paperSignedChk.checked) {
                  toast('请先在上方手写签字，或勾选「已纸质签字存档」后再办结', 'warn');
                  return;
                }
                if (!(await askConfirm('确认退押金并完成离校？', `实退 ${fmtMoney(val)}（扣款合计 ${fmtMoney(totalDed)}，含卫生扣款 ${fmtMoney(dHyg)}），操作后自动释放床位且不可撤销。`, { danger: true, ok: '确认退押金' }))) return;
                const res = await runAction(btnEl, () => api('/api/depart/refund', {
                  student_id: sid,
                  refund: val,
                  refund_note: refNote.value.trim(),
                  sign_png: sigPad ? sigPad.toDataUrl() : '',
                  receipt_signed: receiptChk.checked ? 1 : 0,
                  receipt_note: receiptNoteInp.value.trim(),
                  deduct_key: dKey,
                  deduct_damage: dDmg,
                  deduct_hygiene: dHyg,
                  deduct_supply: dSup,
                }), {
                  okMsg: `${s.name} 已完成离校`,
                });
                if (res !== undefined) {
                  celebrate();
                  sfx('ok');
                  show(sid);
                  loadList(true);
                }
              },
            }
          ) : el('span', { class: 'muted-sm' }, '如需财务立刻结算，请提醒财务在【财务管理 → 离校退费】办理'),
          canProcess ? btn('撤销离校办理', {
            size: 'sm', variant: 'ghost', iconName: 'undo-2',
            onClick: async (ev) => {
              const btnEl = ev.currentTarget;
              if (!(await askConfirm('撤销离校办理？', `将 ${s.name} 退回「在训」状态。`))) return;
              const res = await runAction(btnEl, () => api('/api/depart/cancel', { student_id: sid }), { okMsg: '已撤销离校办理' });
              if (res !== undefined) {
                panel.hidden = true;
                loadList(true);
              }
            },
          }) : null
        ),
      ].filter(Boolean));
      body.push(secRefundEl);

      if (focusStep === 'inspect') {
        setTimeout(() => secInspectEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' }), 60);
      } else if (focusStep === 'refund') {
        setTimeout(() => secRefundEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' }), 60);
      }
    }

    const card = el('section', { class: 'panel stack-sm', style: 'border-color:var(--primary)' },
      el('div', { class: 'panel-head', style: 'margin-bottom:0' },
        el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' },
          el('h2', { class: 'panel-title' }, `${s.name}（${s.class_name || '未分班'}）`),
          s.report_no ? el('span', { class: 'muted num' }, `报到号 ${s.report_no}`) : null,
          pill(s.status, statusTone(s.status))
        ),
        closeBtn
      ),
      ...body
    );
    panel.hidden = false;
    panel.replaceChildren(card);
    pageEnter(card);
    if (scroll) panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  async function loadList(silent = false) {
    const my = ++seq;
    try {
      const j = await api('/api/depart/list', undefined, 'GET', { silent });
      if (my !== seq) return;
      allStudents = j.students || [];
      const tn = truncatedNotice(j);
      truncHost.replaceChildren(...(tn ? [tn] : []));
      fillSelect(clsSel, '全部班级', j.classes || [], [['__none__', '未分班']]);
      renderKpis();
      renderPills();
      renderTable(false);
    } catch (e) { if (my === seq) toast(e.message, 'err'); }
  }

  kwInput.addEventListener('input', () => renderTable(true));
  [sexSel, clsSel].forEach(s => s.addEventListener('change', () => renderTable(true)));
  const unsub = onDataChange(['depart', 'students', 'supplies', 'dorms', 'watercards'], () => loadList(true));
  state.cleanup = () => unsub();

  const headRight = el('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap' },
    btn('导出/打印《宿舍交接清单》', {
      size: 'sm', variant: 'outline', iconName: 'clipboard-list',
      onClick: () => openSheetModal('handover-sheet', '《宿舍交接清单》', printHandoverChecklist, '宿舍交接清单.xlsx'),
    }),
    btn('打印《报到及离校总表》', {
      size: 'sm', variant: 'outline', iconName: 'printer',
      onClick: () => openSheetModal('camp-roster', '《报到及离校总表》', printCampRoster, '集训营报到及离校总表.xlsx'),
    })
  );

  const stageSteps = [
    { key: 'supplies', label: '1. 物资交回', desc: '宿舍物资 / 校园卡 / 钥匙锁', quick: 'unret' },
    { key: 'inspect', label: '2. 离校检查', desc: '宿舍资产检查 / 宿舍卫生检查', quick: 'ing' },
    { key: 'refund', label: '3. 费用退还', desc: '押金扣款核算 / 财务退费结算', quick: 'ready' },
  ];
  stepNavHost.replaceChildren(el('div', { class: 'stepper', style: 'margin-bottom:0' },
    ...stageSteps.map((st, idx) => el('button', {
      type: 'button',
      class: `step-btn${focusStep === st.key ? ' is-active' : ''}`,
      onclick: () => navigate('#departure', { step: st.key }),
    },
      el('span', { class: 'step-num' }, String(idx + 1)),
      el('span', {}, `${st.label} · ${st.desc}`)
    ))
  ));

  m.append(
    pageHeader('学员离校', '三步闭环：1. 物资交回（物资/校园卡/钥匙） → 2. 离校检查（宿舍资产 / 宿舍卫生） → 3. 费用退还（同步财务结算）', headRight),
    el('div', { class: 'stack' },
      stepNavHost,
      kpiWrap,
      panel,
      el('section', { class: 'panel' },
        qpHost,
        el('div', { class: 'filter-bar' },
          kwInput, sexSel, clsSel,
          btn('重置', {
            size: 'sm', variant: 'ghost', className: 'btn-reset',
            onClick: () => {
              kwInput.value = ''; sexSel.value = ''; clsSel.value = ''; depQuick = 'all';
              renderPills();
              renderTable(true);
            },
          }),
          densityButton(),
          btn('刷新', { size: 'sm', variant: 'outline', iconName: 'refresh', onClick: () => loadList(false) }),
          countMeta
        ),
        truncHost,
        dt.el
      )
    )
  );
  await loadList(false);
  const preSid = Number(hp.get('sid') || 0);
  if (preSid) show(preSid, true);
}
