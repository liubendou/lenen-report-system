// 统一库管中心（v5.1.0：宿舍物资 + 教材发书 + 办公物资借还 + 校园卡库与 ID 读卡器采集）
import {
  api, state, has, fmtDT, statusTone, navigate,
  getCampusItems, getHashParams, onDataChange,
} from '../api.js';
import {
  el, btn, pill, pageHeader, emptyState, openDialog, askConfirm, toast,
  pickStudent, opText, matchKw, segControl, quickPillsBar, runAction,
} from '../ui.js';
import { icon } from '../icons.js';
import { createDataTable, densityButton } from '../table.js';
import { sfx } from '../fx.js';
import { supplies, books } from './supplies_books.js';

const CARD_NO_RE = /^[A-Za-z0-9_-]{2,40}$/;

function isFeeGateStrict() {
  return !state.settings || state.settings.fee_gate_strict !== '0';
}

function wcBadge(status) {
  const map = {
    idle: { label: '空闲待发', cls: 'wc-badge is-idle' },
    issued: { label: '已绑定', cls: 'wc-badge is-issued' },
    lost: { label: '已挂失', cls: 'wc-badge is-lost' },
    damaged: { label: '已报废', cls: 'wc-badge is-damaged' },
  };
  const info = map[status] || { label: status || '未知', cls: 'wc-badge is-idle' };
  return el('span', { class: info.cls }, info.label);
}

function officeActionTone(act) {
  if (act === '入库' || act === '归还') return 'ok';
  if (act === '借用' || act === '出库') return 'warn';
  if (act === '盘点调整') return 'info';
  return 'neutral';
}

function wcActionTone(act) {
  if (act === '入库' || act === '退卡回库' || act === '恢复可用') return 'ok';
  if (act === '发卡绑定' || act === '补卡' || act === '挂失补卡' || act === '补卡绑定') return 'info';
  if (act === '挂失' || act === '报废') return 'danger';
  return 'neutral';
}

function setTabInHash(tabKey) {
  const qs = getHashParams();
  qs.set('tab', tabKey);
  const next = `#inventory?${qs.toString()}`;
  if (location.hash !== next) history.replaceState(null, '', next);
}

function buildCampusBar(host, campusItems, activeCampus, hasUnassigned, onSelect) {
  const names = campusItems.map(c => c.name).filter(Boolean);
  if (activeCampus && activeCampus !== '__none__' && !names.includes(activeCampus)) {
    names.push(activeCampus);
  }
  if (!names.length && !hasUnassigned && activeCampus !== '__none__') {
    host.hidden = true;
    host.replaceChildren();
    return;
  }
  host.hidden = false;
  const pills = [
    { key: '', label: '全部校区' },
    ...names.map(nm => ({ key: nm, label: nm })),
  ];
  if (hasUnassigned || activeCampus === '__none__') {
    pills.push({ key: '__none__', label: '未归属校区', tone: 'warn' });
  }
  host.replaceChildren(quickPillsBar(pills, activeCampus, onSelect));
}

function openFeeGateOverrideDialog({ studentName, actionLabel, onConfirm }) {
  const canOverride = has('fee.override');
  const reasonInp = el('input', {
    class: 'input',
    maxlength: 120,
    placeholder: '请填写特批原因（必填，写入审计日志）',
  });
  const body = [
    el('div', { class: 'fee-gate-banner is-unpaid' },
      el('div', { class: 'stack-sm', style: 'gap:2px' },
        el('strong', {}, '该生尚未交清必缴费用，请先前往缴费'),
        el('span', { class: 'muted-sm' }, `按系统缴费门禁设置，${studentName} 未缴齐前拦截「${actionLabel}」。`)
      ),
      btn('去缴费', { size: 'sm', variant: 'outline', onClick: () => navigate('#fees', { q: studentName }) })
    ),
  ];
  const actions = [{ label: '取消', variant: 'outline' }];
  if (canOverride && onConfirm) {
    body.push(el('div', { class: 'field' }, el('label', {}, '特批放行原因（拥有「未缴特批放行」权限）'), reasonInp));
    actions.push({
      label: '未缴特批绑定',
      variant: 'primary',
      onClick: async ({ event }) => {
        const reason = reasonInp.value.trim();
        if (!reason) { toast('请填写特批原因', 'warn'); reasonInp.focus(); return false; }
        return onConfirm(reason, event && event.currentTarget);
      },
    });
  }
  openDialog({
    title: `缴费门禁提醒：${studentName}`,
    content: el('div', { class: 'stack-sm' }, ...body),
    actions,
  });
  if (canOverride) setTimeout(() => reasonInp.focus(), 30);
}

/* ============================================================================
 * 页签 3：办公物资库（入库 / 出入库盘点 / 借用 / 部分或全额归还 / 流水台账）
 * ============================================================================ */
async function mountOfficeTab(host) {
  const canManage = has('office.manage');
  const canLoan = has('office.loan');

  let activeCampus = getHashParams().get('campus') || '';
  let campusItems = [];
  let items = [];
  let loans = [];
  let logs = [];
  let staff = [];
  let summary = { total_items: 0, low_stock: 0, active_loans: 0, active_qty: 0 };
  let itemKw = '';
  let loadSeq = 0;

  const campusBarHost = el('div');
  const kpiHost = el('div', { class: 'grid-kpi' });
  const loanBarHost = el('div');
  const itemSectionHost = el('div', { class: 'stack-sm' });
  const logsSectionHost = el('div', { class: 'stack-sm' });

  const currentCampusParam = () => (activeCampus === '__none__' ? '' : activeCampus);

  /* ---- 弹窗：新增 / 编辑办公物资 ---- */
  function openOfficeSaveDialog(existing = null) {
    const campusNames = campusItems.map(c => c.name).filter(Boolean);
    const defCp = existing ? String(existing.campus || '') : currentCampusParam();
    const cpSel = el('select', { class: 'select', disabled: !!existing },
      ...campusNames.map(nm => el('option', { value: nm, selected: nm === defCp }, nm)),
      el('option', { value: '', selected: defCp === '' }, '未归属校区')
    );
    const nameInp = el('input', { class: 'input', maxlength: 40, value: existing ? existing.name : '', placeholder: '如 对讲机 / 投影仪 / 签名笔 / 钥匙扣' });
    const unitInp = el('input', { class: 'input', maxlength: 10, value: existing ? (existing.unit || '件') : '件', placeholder: '件 / 台 / 盒 / 把' });
    const stockInp = el('input', { class: 'input num', type: 'number', min: '0', max: '100000', value: '0', disabled: !!existing });
    const minInp = el('input', { class: 'input num', type: 'number', min: '0', max: '100000', value: String(existing ? (existing.min_stock || 0) : 0) });
    const noteInp = el('input', { class: 'input', maxlength: 120, value: existing ? (existing.note || '') : '', placeholder: '可选备注（规格/存放位置）' });

    openDialog({
      title: existing ? `编辑办公物资：${existing.name}` : '新增办公物资',
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'grid-2' },
          el('div', { class: 'field' }, el('label', {}, '归属校区'), cpSel),
          el('div', { class: 'field' }, el('label', {}, '物资名称（必填）'), nameInp)
        ),
        el('div', { class: 'grid-3' },
          el('div', { class: 'field' }, el('label', {}, '单位'), unitInp),
          existing ? null : el('div', { class: 'field' }, el('label', {}, '初始库存'), stockInp),
          el('div', { class: 'field' }, el('label', {}, '低库存预警线'), minInp)
        ),
        el('div', { class: 'field' }, el('label', {}, '备注'), noteInp)
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: existing ? '保存修改' : '确认添加',
          variant: 'primary',
          onClick: async ({ event }) => {
            const nm = nameInp.value.trim();
            if (!nm) { toast('请填写办公物资名称', 'warn'); nameInp.focus(); return false; }
            const payload = {
              id: existing ? existing.id : undefined,
              campus: existing ? String(existing.campus || '') : cpSel.value,
              name: nm,
              unit: unitInp.value.trim() || '件',
              min_stock: Math.max(0, Math.trunc(Number(minInp.value) || 0)),
              note: noteInp.value.trim(),
            };
            if (!existing) payload.stock = Math.max(0, Math.trunc(Number(stockInp.value) || 0));
            const r = await runAction(event && event.currentTarget, () => api('/api/office/save', payload), {
              okMsg: existing ? '办公物资已更新' : '已新增办公物资',
            });
            if (r === undefined) return false;
            sfx('ok');
            await reload(true);
          },
        },
      ],
    });
  }

  /* ---- 弹窗：入库 / 出库 / 盘点 ---- */
  function openOfficeStockDialog(item) {
    let mode = 'in';
    const modeSeg = segControl([
      { value: 'in', label: '入库 (+)' },
      { value: 'out', label: '出库 (-)', tone: 'warn' },
      { value: 'set', label: '盘点设值' },
    ], mode, (v) => { mode = v; });
    const qtyInp = el('input', { class: 'input num', type: 'number', min: '0', max: '100000', value: '1' });
    const noteInp = el('input', { class: 'input', maxlength: 120, placeholder: '可选备注（如采购入库/损坏报废/盘点核对）' });
    openDialog({
      title: `入库 / 调整库存：${item.name}`,
      description: `当前可用库存：${item.stock} ${item.unit || '件'} · 在借：${item.borrowed_qty || 0} ${item.unit || '件'}`,
      content: el('div', { class: 'stack-sm' },
        modeSeg,
        el('div', { class: 'field' }, el('label', {}, '数量'), qtyInp),
        el('div', { class: 'field' }, el('label', {}, '原因 / 备注'), noteInp)
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '确认执行',
          variant: 'primary',
          onClick: async ({ event }) => {
            const qty = Math.trunc(Number(qtyInp.value));
            if (!Number.isFinite(qty) || (mode !== 'set' && qty < 1) || (mode === 'set' && qty < 0)) {
              toast(mode === 'set' ? '盘点数量须 >= 0' : '数量须 >= 1', 'warn');
              qtyInp.focus();
              return false;
            }
            const r = await runAction(event && event.currentTarget, () => api('/api/office/stock', {
              item_id: item.id, mode, qty, note: noteInp.value.trim(),
            }), { okMsg: '办公物资库存已更新' });
            if (r === undefined) return false;
            sfx('ok');
            await reload(true);
          },
        },
      ],
    });
  }

  /* ---- 弹窗：借用登记 ---- */
  function openBorrowDialog(presetItem = null) {
    const availItems = items.filter(it => !it.archived && Number(it.stock) > 0);
    if (!availItems.length && !presetItem) {
      toast('当前没有可借用的办公物资（库存为 0）', 'warn');
      return;
    }
    const itemSel = el('select', { class: 'select' },
      ...(availItems.length ? availItems : [presetItem]).map(it => el('option', {
        value: String(it.id),
        selected: presetItem && Number(presetItem.id) === Number(it.id),
      }, `${it.name}${!activeCampus && it.campus ? `（${it.campus}）` : ''} — 可借 ${it.stock} ${it.unit || '件'}`))
    );
    const staffSel = el('select', { class: 'select select-sm' },
      el('option', { value: '' }, '选择在职员工（或在下方手输借用人）'),
      ...staff.map(u => el('option', { value: String(u.id) }, `${u.name}${u.position ? `（${u.position}）` : ''}`))
    );
    const borrowerInp = el('input', { class: 'input', maxlength: 40, placeholder: '借用人姓名（必填，选员工自动填充）' });
    staffSel.addEventListener('change', () => {
      const hit = staff.find(u => String(u.id) === staffSel.value);
      if (hit) borrowerInp.value = hit.name;
    });
    const qtyInp = el('input', { class: 'input num', type: 'number', min: '1', max: '9999', value: '1' });
    const dueInp = el('input', { class: 'input', type: 'date' });
    const noteInp = el('input', { class: 'input', maxlength: 120, placeholder: '可选用途说明（如招生活动/会议使用）' });

    openDialog({
      title: '办公物资借用登记',
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'field' }, el('label', {}, '选择办公物资'), itemSel),
        el('div', { class: 'field' }, el('label', {}, '快捷选择员工'), staffSel),
        el('div', { class: 'grid-2' },
          el('div', { class: 'field' }, el('label', {}, '借用人姓名（必填）'), borrowerInp),
          el('div', { class: 'field' }, el('label', {}, '借用数量'), qtyInp)
        ),
        el('div', { class: 'field' }, el('label', {}, '预计归还日期（可选）'), dueInp),
        el('div', { class: 'field' }, el('label', {}, '备注 / 用途'), noteInp)
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '确认借出',
          variant: 'primary',
          onClick: async ({ event }) => {
            const borrower_name = borrowerInp.value.trim();
            const qty = Math.trunc(Number(qtyInp.value));
            if (!borrower_name) { toast('请填写借用人姓名', 'warn'); borrowerInp.focus(); return false; }
            if (!Number.isFinite(qty) || qty < 1) { toast('借用数量须为正整数', 'warn'); qtyInp.focus(); return false; }
            const r = await runAction(event && event.currentTarget, () => api('/api/office/borrow', {
              item_id: Number(itemSel.value),
              borrower_name,
              borrower_user_id: staffSel.value ? Number(staffSel.value) : null,
              qty,
              due_at: dueInp.value || '',
              note: noteInp.value.trim(),
            }), { okMsg: '借用登记成功' });
            if (r === undefined) return false;
            sfx('ok');
            await reload(true);
          },
        },
      ],
    });
  }

  /* ---- 弹窗：归还（全额或部分） ---- */
  function openReturnDialog(loan) {
    const rem = Number(loan.remaining_qty) || Math.max(0, Number(loan.qty) - Number(loan.returned_qty || 0));
    const qtyInp = el('input', { class: 'input num', type: 'number', min: '1', max: String(rem), value: String(rem) });
    const noteInp = el('input', { class: 'input', maxlength: 120, placeholder: '可选归还备注（如完好归还）' });
    openDialog({
      title: `归还办公物资：${loan.item_name}`,
      description: `借用人：${loan.borrower_name} · 借出 ${loan.qty} ${loan.unit || '件'} · 待还 ${rem} ${loan.unit || '件'}`,
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'field' }, el('label', {}, `本次归还数量（1–${rem}，默认全额归还）`), qtyInp),
        el('div', { class: 'field' }, el('label', {}, '备注'), noteInp)
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '确认归还',
          variant: 'primary',
          iconName: 'check',
          onClick: async ({ event }) => {
            const qty = Math.trunc(Number(qtyInp.value));
            if (!Number.isFinite(qty) || qty < 1 || qty > rem) {
              toast(`归还数量须为 1–${rem} 的整数`, 'warn');
              qtyInp.focus();
              return false;
            }
            const r = await runAction(event && event.currentTarget, () => api('/api/office/return', {
              loan_id: loan.id, qty, note: noteInp.value.trim(),
            }), { okMsg: qty === rem ? '已全额归还入库' : `已归还 ${qty} ${loan.unit || '件'}` });
            if (r === undefined) return false;
            sfx('ok');
            await reload(true);
          },
        },
      ],
    });
  }

  function renderAll() {
    kpiHost.replaceChildren(
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '办公品目数'), el('div', { class: 'kpi-val' }, String(summary.total_items || 0))),
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '低库存预警'), el('div', { class: 'kpi-val' }, String(summary.low_stock || 0)), summary.low_stock > 0 ? el('div', { class: 'kpi-sub text-danger' }, '请及时补货') : null),
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '当前在借单'), el('div', { class: 'kpi-val' }, String(summary.active_loans || 0))),
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '在借总件数'), el('div', { class: 'kpi-val' }, String(summary.active_qty || 0)))
    );

    // 醒目当前在借清单面板
    const activeLoans = loans.filter(l => l.status === 'borrowed');
    if (activeLoans.length) {
      loanBarHost.replaceChildren(el('section', { class: 'panel office-loan-bar stack-sm' },
        el('div', { class: 'row-between gap-1', style: 'align-items:center' },
          el('div', { class: 'row gap-1', style: 'align-items:center' },
            icon('alert-triangle', 16),
            el('h3', { class: 'panel-title', style: 'margin:0' }, `当前在借清单（${activeLoans.length} 笔未还清）`)
          ),
          canLoan ? btn('借用登记', { size: 'sm', variant: 'outline', iconName: 'plus', onClick: () => openBorrowDialog(null) }) : null
        ),
        el('div', { class: 'office-loan-grid' }, ...activeLoans.map(l => {
          const rem = Number(l.remaining_qty) || Math.max(0, Number(l.qty) - Number(l.returned_qty || 0));
          return el('div', { class: 'office-loan-card' },
            el('div', { class: 'row-between gap-1', style: 'align-items:flex-start' },
              el('div', {},
                el('strong', { style: 'font-size:var(--text-sm)' }, l.borrower_name),
                el('div', { class: 'muted-sm' }, `${l.item_name}${!activeCampus && l.campus ? ` · ${l.campus}` : ''}`)
              ),
              pill(`待还 ${rem}/${l.qty}${l.unit || '件'}`, 'warn')
            ),
            el('div', { class: 'muted-sm num', style: 'margin-top:4px' }, [
              `借出 ${fmtDT(l.borrow_at).slice(5, 16)}`,
              l.due_at ? `预计 ${l.due_at} 归还` : '',
            ].filter(Boolean).join(' · ')),
            l.note ? el('div', { class: 'muted-sm', style: 'margin-top:2px' }, l.note) : null,
            canLoan ? el('div', { class: 'row gap-1', style: 'margin-top:8px;justify-content:flex-end' },
              btn('归还', { size: 'sm', variant: 'primary', iconName: 'check', onClick: () => openReturnDialog(l) })
            ) : null
          );
        }))
      ));
    } else {
      loanBarHost.replaceChildren();
    }

    // 库存台账表
    const kwInp = el('input', { type: 'search', class: 'input input-sm filter-kw', value: itemKw, placeholder: '搜索办公品名或备注…' });
    const dtItems = createDataTable({
      rowId: x => x.id,
      columns: [
        { key: 'name', label: '品名', sortable: true, render: x => el('strong', {}, x.name) },
        { key: 'campus', label: '校区', sortable: true, render: x => x.campus || el('span', { class: 'muted' }, '未归属') },
        {
          key: 'stock', label: '可用库存', sortable: true, class: 'num nowrap',
          render: x => el('div', { class: 'row gap-1', style: 'align-items:center' },
            el('strong', { class: Number(x.stock) <= 0 ? 'text-danger' : '' }, `${x.stock} ${x.unit || '件'}`),
            Number(x.stock) <= 0 ? pill('无库存', 'danger') : (x.low_stock ? pill('低库存', 'warn') : null)
          ),
        },
        { key: 'borrowed_qty', label: '在借', sortable: true, class: 'num', render: x => Number(x.borrowed_qty) > 0 ? pill(`${x.borrowed_qty} ${x.unit || '件'}`, 'warn') : el('span', { class: 'muted' }, '0') },
        { key: 'total_in', label: '累计入库', sortable: true, class: 'num muted', render: x => `${x.total_in || 0} ${x.unit || '件'}` },
        { key: 'note', label: '备注', class: 'muted', render: x => x.note || '—' },
        {
          key: 'ops', label: '操作', class: 'nowrap',
          render: x => el('div', { class: 'row gap-1' },
            canManage ? btn('入库/调整', { size: 'sm', variant: 'outline', onClick: () => openOfficeStockDialog(x) }) : null,
            canLoan && Number(x.stock) > 0 ? btn('借出', { size: 'sm', onClick: () => openBorrowDialog(x) }) : null,
            canManage ? btn('编辑', { size: 'sm', variant: 'ghost', onClick: () => openOfficeSaveDialog(x) }) : null,
            canManage ? btn('删除', {
              size: 'sm',
              variant: 'destructive-outline',
              disabled: Number(x.borrowed_qty) > 0,
              title: Number(x.borrowed_qty) > 0 ? '尚有未归还借用，无法删除' : '删除该办公物资',
              onClick: async (e) => {
                const target = e && e.currentTarget;
                if (!(await askConfirm('删除办公物资？', `确认删除「${x.name}」？`, { danger: true, ok: '确认删除' }))) return;
                const r = await runAction(target, () => api('/api/office/delete', { id: x.id }), { okMsg: '已删除' });
                if (r !== undefined) await reload(true);
              },
            }) : null
          ),
        },
      ],
      emptyIcon: 'clipboard-list',
      emptyTitle: '暂无办公物资',
      emptyDesc: canManage ? '点击「新增办公物资」开始管理对讲机、投影仪、工具等借还台账' : '',
    });
    const refreshItemTbl = () => dtItems.setRows(items.filter(x => matchKw(itemKw, x.name, x.campus, x.note)), { resetPage: true });
    kwInp.addEventListener('input', () => { itemKw = kwInp.value; refreshItemTbl(); });
    refreshItemTbl();

    itemSectionHost.replaceChildren(el('section', { class: 'panel stack-sm' },
      el('div', { class: 'panel-head', style: 'margin-bottom:0' },
        el('h2', { class: 'panel-title' }, '办公物资库存台账'),
        el('div', { class: 'row gap-1', style: 'flex-wrap:wrap' },
          canLoan ? btn('借用登记', { size: 'sm', variant: 'outline', iconName: 'arrow-left-right', onClick: () => openBorrowDialog(null) }) : null,
          canManage ? btn('新增办公物资', { size: 'sm', iconName: 'plus', onClick: () => openOfficeSaveDialog(null) }) : null,
          btn('刷新', { size: 'sm', variant: 'outline', iconName: 'refresh', onClick: () => reload(false) })
        )
      ),
      el('div', { class: 'filter-bar' }, kwInp, densityButton()),
      dtItems.el
    ));

    // 借还与出入库流水表
    const dtLogs = createDataTable({
      rowId: x => x.id,
      columns: [
        { key: 'at', label: '时间', sortable: true, class: 'num muted nowrap', render: x => fmtDT(x.at).slice(5, 16) || '—' },
        { key: 'item_name', label: '品名', sortable: true, render: x => el('strong', {}, x.item_name) },
        { key: 'campus', label: '校区', class: 'muted nowrap', render: x => x.campus || '未归属' },
        { key: 'action', label: '动作', sortable: true, render: x => pill(x.action, officeActionTone(x.action)) },
        { key: 'delta', label: '变动', class: 'num', render: x => el('span', { class: Number(x.delta) > 0 ? 'inv-delta-in' : (Number(x.delta) < 0 ? 'inv-delta-out' : 'muted') }, Number(x.delta) > 0 ? `+${x.delta}` : String(x.delta)) },
        { key: 'stock_after', label: '库存变化', class: 'num muted nowrap', render: x => `${x.stock_before} → ${x.stock_after}` },
        { key: 'borrower_name', label: '借用人', render: x => x.borrower_name || '—' },
        { key: 'note', label: '备注', class: 'muted', render: x => x.note || '—' },
        { key: 'by_name', label: '经办人', class: 'muted nowrap', render: x => opText(x) },
      ],
      emptyIcon: 'clipboard-list',
      emptyTitle: '暂无办公物资流水',
    });
    dtLogs.setRows(logs, { resetPage: true });
    logsSectionHost.replaceChildren(el('section', { class: 'panel stack-sm' },
      el('h2', { class: 'panel-title', style: 'margin:0' }, `借还与出入库流水（最近 ${logs.length} 条）`),
      dtLogs.el
    ));
  }

  async function reload(silent = false) {
    const my = ++loadSeq;
    try {
      const qs = activeCampus ? `?campus=${encodeURIComponent(activeCampus)}` : '';
      const [j, cps] = await Promise.all([
        api('/api/office/list' + qs, undefined, 'GET', { silent }),
        getCampusItems(true).catch(() => campusItems),
      ]);
      if (my !== loadSeq) return;
      campusItems = cps || [];
      items = j.items || [];
      loans = j.loans || [];
      logs = j.logs || [];
      staff = j.staff || [];
      summary = j.summary || { total_items: 0, low_stock: 0, active_loans: 0, active_qty: 0 };
      const hasUnassigned = items.some(x => !x.campus);
      buildCampusBar(campusBarHost, campusItems, activeCampus, hasUnassigned, (next) => {
        activeCampus = next;
        reload(false);
      });
      renderAll();
    } catch (e) {
      if (my === loadSeq) toast(e.message, 'err');
    }
  }

  const unsub = onDataChange(['office', 'campuses'], () => reload(true));
  state.cleanup = () => unsub();
  host.replaceChildren(el('div', { class: 'stack' }, campusBarHost, kpiHost, loanBarHost, itemSectionHost, logsSectionHost));
  await reload(false);
}

/* ============================================================================
 * 页签 4：校园卡库（ID 读卡器采集 + 批量连刷入库 + 绑定/退卡/挂失补卡/流水）
 * ============================================================================ */
async function mountWaterCardsTab(host) {
  const canManage = has('watercard.manage');
  const canIssue = has('watercard.issue');
  const canReturn = has(['watercard.issue', 'depart.process']);
  const canViewStu = has('student.view');

  let activeCampus = getHashParams().get('campus') || '';
  let statusFilter = ''; // '' | idle | issued | lost | damaged
  let kw = '';
  let campusItems = [];
  let cards = [];
  let logs = [];
  let summary = { total: 0, idle: 0, issued: 0, lost: 0, damaged: 0 };
  let pickedStu = null;
  let scannedNos = [];
  let loadSeq = 0;

  const campusBarHost = el('div');
  const kpiHost = el('div', { class: 'grid-kpi' });
  const quickHost = el('div', { class: 'grid-2' });
  const tableHost = el('div', { class: 'stack-sm' });
  const logsHost = el('div', { class: 'stack-sm' });

  const currentCampusParam = () => (activeCampus === '__none__' ? '' : activeCampus);

  async function issueCardToStudent(stu, cardNoRaw, btnEl, overrideExtra = {}) {
    const card_no = String(cardNoRaw || '').trim();
    if (!CARD_NO_RE.test(card_no)) {
      toast('校园卡号须为 2–40 位字母、数字、下划线或短横线', 'warn');
      return false;
    }
    try {
      const r = await api('/api/watercards/issue', {
        student_id: stu.id, card_no, ...overrideExtra,
      });
      sfx('ok');
      toast(r.auto_created ? `已自动入库并绑定校园卡 ${card_no} 给 ${stu.name}` : `已将校园卡 ${card_no} 绑定给 ${stu.name}`, 'ok');
      await reload(true);
      return true;
    } catch (e) {
      const msg = (e && e.message) || '发卡失败';
      if (!overrideExtra.override_fee && /未交清|必缴|缴费/.test(msg) && isFeeGateStrict()) {
        openFeeGateOverrideDialog({
          studentName: stu.name,
          actionLabel: `绑定校园卡 ${card_no}`,
          onConfirm: (reason, ovBtn) => issueCardToStudent(stu, card_no, ovBtn, { override_fee: true, override_reason: reason }),
        });
        return false;
      }
      toast(msg, 'err');
      return false;
    }
  }

  function openReplaceDialog(card) {
    const newInp = el('input', {
      class: 'input reader-input',
      maxlength: 40,
      placeholder: '贴近 ID 读卡器自动刷入新校园卡号…',
    });
    const noteInp = el('input', { class: 'input', maxlength: 120, placeholder: '可选备注（如原卡遗失补办）' });
    openDialog({
      title: `挂失补卡：${card.student_name || ''}`,
      description: `原校园卡 ${card.card_no} 将标记为「挂失」并释放，同时将新卡号直接绑定给该学员。`,
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'field' }, el('label', {}, '新校园卡号（支持读卡器直刷）'), newInp),
        el('div', { class: 'field' }, el('label', {}, '补卡备注'), noteInp)
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '确认挂失并补发新卡',
          variant: 'primary',
          onClick: async ({ event }) => {
            const nc = newInp.value.trim();
            if (!CARD_NO_RE.test(nc)) { toast('新校园卡号格式不正确（2–40位字母数字_-）', 'warn'); newInp.focus(); return false; }
            const r = await runAction(event && event.currentTarget, () => api('/api/watercards/status', {
              card_id: card.id, action: 'replace', new_card_no: nc, note: noteInp.value.trim(),
            }), { okMsg: `已补发新卡 ${nc}，原卡 ${card.card_no} 已挂失` });
            if (r === undefined) return false;
            sfx('ok');
            await reload(true);
          },
        },
      ],
    });
    setTimeout(() => newInp.focus(), 40);
  }

  /* ---- 快捷双面板（ID读卡器发卡 + 连刷批量入库） ---- */
  function renderQuickPanels() {
    const panels = [];

    if (canIssue) {
      const stuSummary = el('div', { class: 'muted-sm' }, pickedStu
        ? `已选：${pickedStu.name}（${pickedStu.campus || '未分校区'} · ${pickedStu.class_name || '未分班'}${pickedStu.water_card_no ? ` · 已有卡 ${pickedStu.water_card_no}` : ''}）`
        : '请先搜索并选择一名学员');
      const cardInp = el('input', {
        class: 'input reader-input',
        maxlength: 40,
        placeholder: '请将校园卡放到 ID 读卡器上自动刷入，或手动输入卡号后回车',
      });
      const bindBtn = btn('确认绑定', { size: 'sm', variant: 'primary', iconName: 'radio' });
      const stuPicker = pickStudent('搜索学员姓名 / 手机号 / 身份证…', (s) => {
        pickedStu = s;
        stuSummary.textContent = `已选：${s.name}（${s.campus || '未分校区'} · ${s.class_name || '未分班'}${s.water_card_no ? ` · 当前已绑 ${s.water_card_no}` : ' · 未绑校园卡'}）`;
        setTimeout(() => cardInp.focus(), 30);
      }, { fillInput: true });

      const doBind = async () => {
        if (!pickedStu) { toast('请先搜索并选择学员', 'warn'); stuPicker.input.focus(); return; }
        const val = cardInp.value.trim();
        if (!val) { toast('请刷入或输入校园卡号', 'warn'); cardInp.focus(); return; }
        if (pickedStu.fee_ok === false && isFeeGateStrict()) {
          openFeeGateOverrideDialog({
            studentName: pickedStu.name,
            actionLabel: `绑定校园卡 ${val}`,
            onConfirm: async (reason, ovBtn) => {
              const ok = await issueCardToStudent(pickedStu, val, ovBtn, { override_fee: true, override_reason: reason });
              if (ok) { cardInp.value = ''; pickedStu = null; stuPicker.input.value = ''; }
              return ok;
            },
          });
          return;
        }
        const ok = await issueCardToStudent(pickedStu, val, bindBtn);
        if (ok) { cardInp.value = ''; pickedStu = null; stuPicker.input.value = ''; }
      };

      bindBtn.addEventListener('click', doBind);
      cardInp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); doBind(); }
      });

      panels.push(el('section', { class: 'panel stack-sm' },
        el('div', { class: 'row gap-1', style: 'align-items:center' },
          icon('radio', 16),
          el('h3', { class: 'panel-title', style: 'margin:0' }, '搜索学员 · ID 读卡器发卡')
        ),
        stuPicker,
        stuSummary,
        el('div', { class: 'row gap-1' }, el('div', { class: 'flex-1' }, cardInp), bindBtn),
        el('span', { class: 'muted-sm' }, '新卡号未在库时会自动入库并直接绑定到该学员所属校区')
      ));
    }

    if (canManage) {
      const campusNames = campusItems.map(c => c.name).filter(Boolean);
      const defCp = currentCampusParam() || campusNames[0] || '';
      const cpSel = el('select', { class: 'select select-sm', 'aria-label': '校园卡入库校区' },
        ...campusNames.map(nm => el('option', { value: nm, selected: nm === defCp }, nm)),
        el('option', { value: '', selected: defCp === '' }, '未归属校区')
      );
      const scanInp = el('input', {
        class: 'input reader-input',
        placeholder: '聚焦此处用读卡器连刷（或粘贴多张卡号回车）…',
      });
      const noteInp = el('input', { class: 'input input-sm', maxlength: 120, placeholder: '可选批次备注' });
      const chipHost = el('div', { class: 'reader-chip-list' });
      const cntMeta = el('span', { class: 'muted-sm num' }, '');

      const renderChips = () => {
        cntMeta.textContent = `已收集 ${scannedNos.length} 张`;
        chipHost.replaceChildren(...scannedNos.map((no, idx) => el('span', { class: 'reader-chip' },
          el('span', { class: 'num' }, no),
          el('button', {
            type: 'button',
            'aria-label': `移除 ${no}`,
            style: 'background:none;border:0;padding:0;cursor:pointer;color:inherit;display:inline-flex',
            onclick: () => { scannedNos.splice(idx, 1); renderChips(); },
          }, icon('x', 11))
        )));
      };

      const pushRaw = (raw) => {
        const parts = String(raw || '').split(/[\s,，;；、\n]+/).map(x => x.trim()).filter(Boolean);
        let added = 0;
        let bad = 0;
        for (const no of parts) {
          if (!CARD_NO_RE.test(no)) { bad++; continue; }
          if (!scannedNos.includes(no)) { scannedNos.push(no); added++; }
        }
        if (bad) toast(`有 ${bad} 个卡号格式无效已跳过`, 'warn');
        if (added) sfx('ok');
        renderChips();
      };
      scanInp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          pushRaw(scanInp.value);
          scanInp.value = '';
        }
      });
      scanInp.addEventListener('paste', (e) => {
        const txt = e.clipboardData && e.clipboardData.getData('text');
        if (txt && /[\s,，;；\n]/.test(txt)) {
          e.preventDefault();
          pushRaw(txt);
        }
      });
      renderChips();

      panels.push(el('section', { class: 'panel stack-sm' },
        el('div', { class: 'row-between', style: 'align-items:center' },
          el('div', { class: 'row gap-1', style: 'align-items:center' },
            icon('package-plus', 16),
            el('h3', { class: 'panel-title', style: 'margin:0' }, '校园卡批量入库（刷读卡器连刷采集）')
          ),
          cntMeta
        ),
        el('div', { class: 'row gap-1' }, cpSel, noteInp),
        scanInp,
        chipHost,
        el('div', { class: 'row gap-1', style: 'justify-content:flex-end' },
          btn('清空', { size: 'sm', variant: 'ghost', onClick: () => { scannedNos = []; renderChips(); } }),
          btn('批量入库', {
            size: 'sm', variant: 'primary', iconName: 'check',
            onClick: async (e) => {
              if (scanInp.value.trim()) { pushRaw(scanInp.value); scanInp.value = ''; }
              if (!scannedNos.length) { toast('请先刷入或输入至少 1 张校园卡号', 'warn'); scanInp.focus(); return; }
              const r = await runAction(e && e.currentTarget, () => api('/api/watercards/batch-add', {
                campus: cpSel.value, card_nos: scannedNos, note: noteInp.value.trim(),
              }), {
                okMsg: (ret) => {
                  const invN = Array.isArray(ret.invalid) ? ret.invalid.length : (Number(ret.invalid) || 0);
                  return `已入库 ${ret.added || 0} 张校园卡${ret.skipped ? `（跳过重复 ${ret.skipped}）` : ''}${invN ? `（无效 ${invN}）` : ''}`;
                },
              });
              if (r === undefined) return;
              sfx('ok');
              scannedNos = [];
              noteInp.value = '';
              renderChips();
              await reload(true);
            },
          })
        )
      ));
    }

    quickHost.hidden = !panels.length;
    quickHost.replaceChildren(...panels);
  }

  function renderTableAndLogs() {
    kpiHost.replaceChildren(
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '校园卡总数'), el('div', { class: 'kpi-val' }, String(summary.total || 0))),
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '空闲待发'), el('div', { class: 'kpi-val' }, String(summary.idle || 0))),
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '已绑定学员'), el('div', { class: 'kpi-val' }, String(summary.issued || 0))),
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '挂失 / 报废'), el('div', { class: 'kpi-val' }, String((summary.lost || 0) + (summary.damaged || 0))))
    );

    const statusBar = quickPillsBar([
      { key: '', label: '全部', count: summary.total || 0 },
      { key: 'idle', label: '空闲', tone: 'ok', count: summary.idle || 0 },
      { key: 'issued', label: '已绑定', tone: 'info', count: summary.issued || 0 },
      { key: 'lost', label: '挂失', tone: 'danger', count: summary.lost || 0 },
      { key: 'damaged', label: '报废', tone: 'warn', count: summary.damaged || 0 },
    ], statusFilter, (v) => { statusFilter = v; renderTableAndLogs(); });

    const kwInp = el('input', { type: 'search', class: 'input input-sm filter-kw', value: kw, placeholder: '搜校园卡号 / 持卡人 / 手机号 / 班级…' });
    const dtCards = createDataTable({
      rowId: c => c.id,
      columns: [
        { key: 'card_no', label: '校园卡号', sortable: true, class: 'num nowrap', render: c => el('strong', {}, c.card_no) },
        { key: 'campus', label: '校区', sortable: true, class: 'nowrap', render: c => c.campus || el('span', { class: 'muted' }, '未归属') },
        { key: 'status', label: '状态', sortable: true, render: c => wcBadge(c.status) },
        {
          key: 'student_name', label: '持卡学员', sortable: true,
          render: c => c.student_id && c.student_name
            ? (canViewStu
              ? el('button', { type: 'button', class: 'link-btn', onclick: () => state.openStudentDrawer && state.openStudentDrawer(c.student_id) }, c.student_name)
              : el('strong', {}, c.student_name))
            : el('span', { class: 'muted' }, '—'),
        },
        { key: 'student_class', label: '班级', class: 'muted', render: c => c.student_class || '—' },
        { key: 'issued_at', label: '发放时间', class: 'num muted nowrap', render: c => (c.status === 'idle' ? '—' : (fmtDT(c.issued_at).slice(5, 16) || '—')) },
        { key: 'note', label: '备注', class: 'muted', render: c => c.note || '—' },
        {
          key: 'ops', label: '操作', class: 'nowrap',
          render: c => el('div', { class: 'row gap-1' },
            c.status === 'issued' && canReturn ? btn('退卡回库', {
              size: 'sm', variant: 'outline',
              onClick: async (e) => {
                const target = e && e.currentTarget;
                if (!(await askConfirm('退卡回库？', `收回 ${c.student_name || ''} 的校园卡「${c.card_no}」？`))) return;
                const r = await runAction(target, () => api('/api/watercards/return', { card_id: c.id }), { okMsg: '校园卡已退回库存' });
                if (r !== undefined) await reload(true);
              },
            }) : null,
            c.status === 'issued' && (canIssue || canManage) ? btn('挂失补卡', {
              size: 'sm', variant: 'outline', onClick: () => openReplaceDialog(c),
            }) : null,
            c.status === 'issued' && (canIssue || canManage) ? btn('挂失', {
              size: 'sm', variant: 'destructive-outline',
              onClick: async (e) => {
                const target = e && e.currentTarget;
                if (!(await askConfirm('挂失校园卡？', `标记校园卡「${c.card_no}」为已挂失并解绑学员？`, { danger: true }))) return;
                const r = await runAction(target, () => api('/api/watercards/status', { card_id: c.id, action: 'lost' }), { okMsg: '已登记挂失' });
                if (r !== undefined) await reload(true);
              },
            }) : null,
            (c.status === 'lost' || c.status === 'damaged') && canManage ? btn('恢复可用', {
              size: 'sm', variant: 'outline', iconName: 'rotate-ccw',
              onClick: async (e) => {
                const r = await runAction(e && e.currentTarget, () => api('/api/watercards/status', { card_id: c.id, action: 'restore' }), { okMsg: '已恢复为空闲可用' });
                if (r !== undefined) await reload(true);
              },
            }) : null,
            c.status === 'idle' && canManage ? btn('报废', {
              size: 'sm', variant: 'ghost',
              onClick: async (e) => {
                const target = e && e.currentTarget;
                if (!(await askConfirm('标记报废？', `确认将校园卡「${c.card_no}」标为已报废？`, { danger: true }))) return;
                const r = await runAction(target, () => api('/api/watercards/status', { card_id: c.id, action: 'damaged' }), { okMsg: '已标记报废' });
                if (r !== undefined) await reload(true);
              },
            }) : null,
            c.status !== 'issued' && canManage ? btn('删除', {
              size: 'sm', variant: 'destructive-outline',
              onClick: async (e) => {
                const target = e && e.currentTarget;
                if (!(await askConfirm('删除校园卡？', `彻底删除校园卡记录「${c.card_no}」？`, { danger: true }))) return;
                const r = await runAction(target, () => api('/api/watercards/delete', { card_id: c.id }), { okMsg: '已删除' });
                if (r !== undefined) await reload(true);
              },
            }) : null
          ),
        },
      ],
      emptyIcon: 'radio',
      emptyTitle: '暂无校园卡记录',
    });

    const refreshRows = () => dtCards.setRows(cards.filter(c => {
      if (statusFilter && c.status !== statusFilter) return false;
      return matchKw(kw, c.card_no, c.campus, c.student_name, c.student_phone, c.student_class, c.note);
    }), { resetPage: true });
    kwInp.addEventListener('input', () => { kw = kwInp.value; refreshRows(); });
    refreshRows();

    tableHost.replaceChildren(el('section', { class: 'panel stack-sm' },
      el('div', { class: 'row-between', style: 'align-items:center' },
        statusBar,
        btn('刷新', { size: 'sm', variant: 'outline', iconName: 'refresh', onClick: () => reload(false) })
      ),
      el('div', { class: 'filter-bar' }, kwInp, densityButton()),
      dtCards.el
    ));

    // 校园卡流转日志
    const dtLogs = createDataTable({
      rowId: l => l.id,
      columns: [
        { key: 'at', label: '时间', sortable: true, class: 'num muted nowrap', render: l => fmtDT(l.at).slice(5, 16) || '—' },
        { key: 'card_no', label: '卡号', class: 'num', render: l => el('strong', {}, l.card_no) },
        { key: 'campus', label: '校区', class: 'muted nowrap', render: l => l.campus || '未归属' },
        { key: 'action', label: '动作', render: l => pill(l.action, wcActionTone(l.action)) },
        { key: 'student_name', label: '学员', render: l => l.student_name || '—' },
        { key: 'note', label: '备注', class: 'muted', render: l => l.note || '—' },
        { key: 'by_name', label: '经办人', class: 'muted nowrap', render: l => opText(l) },
      ],
      emptyIcon: 'radio',
      emptyTitle: '暂无校园卡流转日志',
    });
    dtLogs.setRows(logs, { resetPage: true });
    logsHost.replaceChildren(el('details', { class: 'panel stack-sm', open: false },
      el('summary', { style: 'cursor:pointer;font-weight:600;font-size:var(--text-sm)' }, `校园卡流转日志（最近 ${logs.length} 条）`),
      dtLogs.el
    ));
  }

  async function reload(silent = false) {
    const my = ++loadSeq;
    try {
      const qs = activeCampus ? `?campus=${encodeURIComponent(activeCampus)}` : '';
      const [j, cps] = await Promise.all([
        api('/api/watercards/list' + qs, undefined, 'GET', { silent }),
        getCampusItems(true).catch(() => campusItems),
      ]);
      if (my !== loadSeq) return;
      campusItems = cps || [];
      cards = j.cards || [];
      logs = j.logs || [];
      summary = j.summary || { total: 0, idle: 0, issued: 0, lost: 0, damaged: 0 };
      const hasUnassigned = cards.some(c => !c.campus);
      buildCampusBar(campusBarHost, campusItems, activeCampus, hasUnassigned, (next) => {
        activeCampus = next;
        reload(false);
      });
      renderQuickPanels();
      renderTableAndLogs();
    } catch (e) {
      if (my === loadSeq) toast(e.message, 'err');
    }
  }

  const unsub = onDataChange(['watercards', 'students', 'campuses'], () => reload(true));
  state.cleanup = () => unsub();
  host.replaceChildren(el('div', { class: 'stack' }, campusBarHost, kpiHost, quickHost, tableHost, logsHost));
  await reload(false);
}

/* ============================================================================
 * 独立子模块导出（供 campus_hub.js 直接挂载）
 * ============================================================================ */
export async function renderOfficeLoans(m) {
  return mountOfficeTab(m);
}

export async function renderCampusCards(m) {
  return mountWaterCardsTab(m);
}

/* ============================================================================
 * 统一库管中心容器（导出 inventoryHub）
 * ============================================================================ */
export async function inventoryHub(m) {
  const tabDefs = [
    { key: 'supplies', label: '宿舍物资', iconName: 'package', ok: has(['student.view', 'supply.record']) },
    { key: 'books', label: '教材发书', iconName: 'book-open', ok: has(['student.view', 'book.give']) },
    { key: 'office', label: '办公借还', iconName: 'clipboard-list', ok: has(['office.manage', 'office.loan', 'report.view']) },
    { key: 'watercards', label: '校园卡库', iconName: 'radio', ok: has(['watercard.manage', 'watercard.issue', 'depart.process', 'report.view']) },
  ].filter(t => t.ok);

  if (!tabDefs.length) {
    m.append(emptyState('package', '无库管访问权限', '请联系校长分配物资、教材、办公物资或校园卡相关权限'));
    return;
  }

  const reqTab = getHashParams().get('tab') || '';
  let activeTab = tabDefs.some(t => t.key === reqTab) ? reqTab : tabDefs[0].key;
  let activeCleanup = null;
  let mountSeq = 0;
  let hubCancelled = false;

  const tabHost = el('div');

  const cleanupCurrentSub = () => {
    if (typeof activeCleanup === 'function') {
      try { activeCleanup(); } catch {}
      activeCleanup = null;
    }
  };

  const hubCleanup = () => {
    hubCancelled = true;
    mountSeq++;
    cleanupCurrentSub();
  };

  async function mountTab(tabKey) {
    const my = ++mountSeq;
    cleanupCurrentSub();
    state.cleanup = hubCleanup;
    tabHost.replaceChildren();
    setTabInHash(tabKey);

    try {
      if (tabKey === 'supplies') await supplies(tabHost);
      else if (tabKey === 'books') await books(tabHost);
      else if (tabKey === 'office') await mountOfficeTab(tabHost);
      else if (tabKey === 'watercards') await mountWaterCardsTab(tabHost);
    } catch (e) {
      toast((e && e.message) || '加载页签失败', 'err');
    }

    if (hubCancelled || my !== mountSeq || !tabHost.isConnected) {
      return;
    }
    if (typeof state.cleanup === 'function' && state.cleanup !== hubCleanup) {
      activeCleanup = state.cleanup;
    }
    state.cleanup = hubCleanup;
  }

  const tabSeg = segControl(
    tabDefs.map(t => ({ value: t.key, label: t.label, iconName: t.iconName })),
    activeTab,
    (v) => {
      if (v === activeTab) return;
      activeTab = v;
      mountTab(v);
    }
  );

  m.append(
    el('div', { class: 'inv-hub-bar' },
      el('div', { class: 'row-between gap-2', style: 'flex-wrap:wrap;align-items:center' },
        tabSeg,
        el('span', { class: 'muted-sm' }, '统一库管中心 · 宿舍物资 / 教材发书 / 办公物资借还 / 校园卡库 ID 读卡器采集')
      )
    ),
    tabHost
  );
  await mountTab(activeTab);
}
