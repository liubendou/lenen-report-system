// 物资登记与教材发书：库存看板 + 出入库调整 + 误操作修正全链路 + 出入库流水台账与撤销修正
import {
  api, state, has, fmtDT, statusTone, downloadFile,
  getCampusItems, getHashParams, setHashParams, invalidateMetaCache, onDataChange, navigate,
} from '../api.js';
import { icon } from '../icons.js';
import {
  el, btn, pill, pageHeader, emptyState, askConfirm, openDialog, toast,
  STUDENT_STATUSES, fillSelect, opText, matchKw, segControl, quickPillsBar, runAction, truncatedNotice,
} from '../ui.js';
import { createDataTable, densityButton } from '../table.js';
import { autoList, pageEnter, sfx } from '../fx.js';
import { parseCatalogNames, openCatalogBatchDialog, openCatalogEditDialog } from '../catalog_dialog.js';
import { openStockAdjustDialog, openSupplyFixDialog, openBookFixDialog, openBatchSupplyFixDialog } from '../gear_dialogs.js';

const INV_ACTIONS = ['初始入库', '入库', '出库', '盘点调整', '发放', '退回', '离校收回', '撤销收回', '误操作修正'];
const REVERT_REASONS = ['误点错人', '数量录错', '重复操作', '学生退回', '操作撤回'];

function invActionTone(act) {
  if (['初始入库', '入库', '退回', '离校收回'].includes(act)) return 'ok';
  if (['出库', '发放', '撤销收回'].includes(act)) return 'warn';
  if (act === '盘点调整') return 'info';
  if (act === '误操作修正') return 'danger';
  return 'neutral';
}

function stockBadge(item) {
  const st = Number(item.stock) || 0;
  if (st < 0) return pill('负库存', 'danger');
  if (st === 0) return pill('库存不足', 'danger');
  if (item.low_stock) return pill('低库存', 'warn');
  return null;
}

function isFeeGateStrict() {
  return !state.settings || state.settings.fee_gate_strict !== '0';
}

function resolveFeeOk(det, localRow) {
  if (det && det.student && typeof det.student.fee_ok === 'boolean') return det.student.fee_ok;
  if (det && typeof det.fee_ok === 'boolean') return det.fee_ok;
  if (localRow && typeof localRow.fee_ok === 'boolean') return localRow.fee_ok;
  return true;
}

function fmtBatchSkip(ret, baseMsg, unit = '本') {
  const parts = [];
  const skDup = Number(ret && ret.skipped) || 0;
  const skUnpaid = Number(ret && ret.skipped_unpaid) || 0;
  if (skDup) parts.push(`跳过已领 ${skDup} ${unit}`);
  if (skUnpaid) parts.push(`跳过未缴 ${skUnpaid} 人`);
  return parts.length ? `${baseMsg}（${parts.join('，')}）` : baseMsg;
}

function openGearFeeOverrideDialog({ studentName, actionLabel, onConfirm }) {
  const canOverride = has('fee.override');
  const reasonInp = el('input', {
    class: 'input',
    maxlength: 120,
    placeholder: '请填写未缴特批发放原因（必填，写入审计日志）',
  });
  const nodes = [
    el('div', { class: 'fee-gate-banner is-unpaid' },
      el('div', { class: 'stack-sm', style: 'gap:2px' },
        el('strong', {}, '该生尚未交清必缴费用，请先前往缴费'),
        el('span', { class: 'muted-sm' }, `按系统缴费门禁设置，${studentName} 未缴齐前拦截「${actionLabel}」。`)
      ),
      btn('去缴费', {
        size: 'sm', variant: 'outline',
        onClick: () => navigate('#fees', { q: studentName }),
      })
    ),
  ];
  const actions = [{ label: '取消', variant: 'outline' }];
  if (canOverride && onConfirm) {
    nodes.push(el('div', { class: 'field' },
      el('label', {}, '特批原因（拥有「未缴特批放行」权限）'),
      reasonInp
    ));
    actions.push({
      label: '未缴特批发放',
      variant: 'primary',
      onClick: async ({ event }) => {
        const reason = reasonInp.value.trim();
        if (!reason) { toast('请填写未缴特批发放原因', 'warn'); reasonInp.focus(); return false; }
        return onConfirm(reason, event && event.currentTarget);
      },
    });
  }
  openDialog({
    title: `缴费门禁提醒：${studentName}`,
    content: el('div', { class: 'stack-sm' }, ...nodes),
    actions,
  });
  if (canOverride) setTimeout(() => reasonInp.focus(), 30);
}

function buildFeeGateBanner({ studentName, actionLabel, onOverrideClick }) {
  const canOverride = has('fee.override');
  return el('div', { class: 'fee-gate-banner is-unpaid' },
    el('div', { class: 'stack-sm', style: 'gap:2px' },
      el('strong', {}, '该生尚未交清必缴费用，请先前往缴费'),
      el('span', { class: 'muted-sm' }, `按系统设置，未缴齐前暂不能直接${actionLabel}${canOverride ? '（可填原因特批发放）' : ''}`)
    ),
    el('div', { class: 'row gap-1' },
      btn('去缴费', { size: 'sm', variant: 'outline', onClick: () => navigate('#fees', { q: studentName }) }),
      canOverride && onOverrideClick ? btn('未缴特批发放', { size: 'sm', variant: 'primary', onClick: onOverrideClick }) : null
    )
  );
}

function buildStockTile({ kind, item, canWrite, showCampusBadge = false, editCampusOpts = {}, onSaved, onDelete, metaNode, progressBar }) {
  const st = Number(item.stock) || 0;
  const unit = item.unit || (kind === 'book' ? '本' : '件');
  const cls = ['stock-tile', st <= 0 ? 'is-empty' : (item.low_stock ? 'is-low' : '')].filter(Boolean).join(' ');
  const badge = stockBadge(item);
  const cp = String(item.campus || '').trim();

  return el('article', { class: cls },
    el('div', { class: 'row-between gap-1', style: 'align-items:flex-start;flex-wrap:nowrap' },
      el('div', { class: 'stack-sm', style: 'gap:3px;min-width:0' },
        el('strong', { style: 'font-size:var(--text-sm);word-break:break-word' }, item.name),
        showCampusBadge ? el('div', { class: 'row gap-1' }, cp ? pill(cp, 'info') : pill('未归属', 'neutral')) : null
      ),
      el('div', { class: 'row gap-1', style: 'flex-shrink:0;flex-wrap:nowrap;align-items:center' },
        badge,
        canWrite ? el('button', {
          type: 'button',
          class: 'chip-del',
          'aria-label': `${kind === 'book' ? '删除书目' : '删除物资'} ${item.name}`,
          title: '移除或安全归档',
          onclick: (e) => onDelete(item, e && e.currentTarget),
        }, icon('x', 13)) : null
      )
    ),
    el('div', { class: 'row', style: 'align-items:baseline;gap:2px' },
      el('span', { class: 'stock-val' }, String(st)),
      el('span', { class: 'stock-unit' }, unit),
      (Number(item.min_stock) || 0) > 0 ? el('span', { class: 'muted-sm', style: 'margin-left:auto' }, `预警 ${item.min_stock}`) : null
    ),
    progressBar || null,
    metaNode,
    canWrite ? el('div', { class: 'stock-actions' },
      btn('+ 入库', {
        size: 'sm', variant: 'outline',
        onClick: () => openStockAdjustDialog({ kind, item, defaultMode: 'in', onSaved }),
      }),
      btn('出库/盘点', {
        size: 'sm', variant: 'ghost',
        onClick: () => openStockAdjustDialog({ kind, item, defaultMode: 'out', onSaved }),
      }),
      btn('编辑', {
        size: 'sm', variant: 'ghost',
        onClick: () => openCatalogEditDialog(kind, item, onSaved, (it) => openStockAdjustDialog({ kind, item: it, defaultMode: 'in', onSaved }), editCampusOpts),
      })
    ) : null
  );
}

/* ---- 共享出入库流水台账视图 ---- */
function createInventoryLogsPanel({ defaultKind, initialCampus = '', getCampusNames, getOwnCatalog, canExport, onReverted }) {
  const root = el('section', { class: 'panel stack-sm' });
  const truncHost = el('div');
  const countMeta = el('span', { class: 'filter-meta num' }, '');

  const cpSel = el('select', { class: 'select select-sm', 'aria-label': '按校区筛选' },
    el('option', { value: '' }, '全部校区')
  );
  const kindSel = el('select', { class: 'select select-sm', 'aria-label': '按品类筛选' },
    el('option', { value: 'supply', selected: defaultKind === 'supply' }, '物资'),
    el('option', { value: 'book', selected: defaultKind === 'book' }, '教材'),
    el('option', { value: '' }, '全部品类')
  );
  const itemSel = el('select', { class: 'select select-sm', 'aria-label': '按品项筛选' }, el('option', { value: '' }, '全部品项'));
  const actSel = el('select', { class: 'select select-sm', 'aria-label': '按动作类型筛选' },
    el('option', { value: '' }, '全部动作'),
    ...INV_ACTIONS.map(a => el('option', { value: a }, a))
  );
  const fromInp = el('input', { type: 'date', class: 'input input-sm', 'aria-label': '开始日期' });
  const toInp = el('input', { type: 'date', class: 'input input-sm', 'aria-label': '结束日期' });
  const kwInp = el('input', { type: 'search', class: 'input input-sm filter-kw', placeholder: '搜索品名、学生、原因或经办人…', 'aria-label': '搜索流水' });

  let seq = 0;
  let timer = null;
  let allRows = [];
  let pendingCampus = initialCampus || '';

  function syncCampusOptions(forceVal) {
    const names = (getCampusNames && getCampusNames()) || [];
    const prev = forceVal !== undefined ? forceVal : (pendingCampus || cpSel.value);
    pendingCampus = '';
    const extra = [['__none__', '未归属']];
    fillSelect(cpSel, '全部校区', names, extra);
    if (prev && [...cpSel.options].some(o => o.value === prev)) cpSel.value = prev;
    else cpSel.value = '';
  }

  function canWriteKind(k) {
    return k === 'book' ? has('book.give') : has('supply.record');
  }

  function syncItemOptions() {
    const prev = itemSel.value;
    const showCp = !cpSel.value;
    if (kindSel.value === defaultKind) {
      const cat = getOwnCatalog() || [];
      fillSelect(itemSel, '全部品项', cat.map(x => {
        const cp = String(x.campus || '').trim();
        return [String(x.id), showCp && cp ? `${x.name}（${cp}）` : x.name];
      }));
    } else {
      const seen = new Map();
      for (const r of allRows) {
        const key = String(r.item_id);
        if (!seen.has(key)) {
          const cp = String(r.campus || '').trim();
          const tags = [];
          if (showCp && cp) tags.push(cp);
          if (kindSel.value === '') tags.push(r.kind === 'book' ? '教材' : '物资');
          seen.set(key, `${r.item_name || ('#' + r.item_id)}${tags.length ? `（${tags.join('·')}）` : ''}`);
        }
      }
      fillSelect(itemSel, '全部品项', [...seen.entries()]);
    }
    if (prev && [...itemSel.options].some(o => o.value === prev)) itemSel.value = prev;
  }

  function buildQs(format = '') {
    const qs = new URLSearchParams();
    if (cpSel.value) qs.set('campus', cpSel.value);
    if (kindSel.value) qs.set('kind', kindSel.value);
    if (itemSel.value) qs.set('item_id', itemSel.value);
    if (actSel.value) qs.set('action', actSel.value);
    if (fromInp.value) qs.set('from', fromInp.value);
    if (toInp.value) qs.set('to', toInp.value);
    if (kwInp.value.trim()) qs.set('q', kwInp.value.trim());
    if (format) qs.set('format', format);
    else qs.set('limit', '500');
    return qs;
  }

  function openRevertDialog(row) {
    const reasonInp = el('input', { class: 'input', maxlength: 120, placeholder: '请填写撤销修正原因（必填，留痕审计）' });
    openDialog({
      title: `撤销修正流水 #${row.id}`,
      description: `${row.item_name} · ${row.action}（变动 ${row.delta > 0 ? '+' : ''}${row.delta}）${row.student_name ? ` · 学生：${row.student_name}` : ''}。系统将同步回滚库存${row.student_id ? '与学生记录' : ''}并写入反向流水。`,
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'row gap-1', style: 'align-items:center' },
          el('span', { class: 'muted-sm' }, '快捷填入：'),
          ...REVERT_REASONS.map(t => el('button', {
            type: 'button', class: 'qp-btn',
            onclick: () => { reasonInp.value = t; reasonInp.focus(); },
          }, t))
        ),
        el('div', { class: 'field' }, el('label', {}, '撤销原因（必填）'), reasonInp)
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '确认撤销修正',
          variant: 'destructive',
          iconName: 'rotate-ccw',
          onClick: async ({ event }) => {
            const target = event && event.currentTarget;
            const reason = reasonInp.value.trim();
            if (!reason) { toast('请填写撤销修正原因', 'warn'); reasonInp.focus(); return false; }
            const r = await runAction(target, () => api('/api/inventory/revert', {
              log_id: row.id, reason,
            }), {
              okMsg: (ret) => `已撤销修正，当前库存 ${ret.stock}`,
            });
            if (r === undefined) return false;
            sfx('ok');
            await load(true);
            if (onReverted) await onReverted(r);
          },
        },
      ],
    });
    setTimeout(() => reasonInp.focus(), 30);
  }

  const dt = createDataTable({
    pageSize: 50,
    columns: [
      {
        key: 'at', label: '时间', sortable: true, class: 'num muted nowrap',
        render: r => {
          const full = fmtDT(r.at);
          return full ? el('span', { title: full }, full.slice(5, 16)) : '—';
        },
      },
      {
        key: 'kind', label: '品类', sortable: true, class: 'nowrap',
        render: r => pill(r.kind === 'book' ? '教材' : '物资', r.kind === 'book' ? 'info' : 'neutral'),
      },
      {
        key: 'item_name', label: '品项', sortable: true, class: 'nowrap',
        render: r => {
          const cp = String(r.campus || '').trim();
          const title = `${r.item_name || '#' + r.item_id}${cp ? ` · ${cp}` : ''}`;
          return el('div', { style: 'line-height:1.25', title },
            el('strong', {}, r.item_name || `#${r.item_id}`),
            cp ? el('div', { class: 'muted-sm', style: 'font-size:11.5px' }, cp) : null
          );
        },
      },
      {
        key: 'action', label: '动作', sortable: true, class: 'nowrap',
        render: r => pill(r.action, invActionTone(r.action)),
      },
      {
        key: 'delta', label: '变动', sortable: true, align: 'right', class: 'num nowrap',
        render: r => {
          const d = Number(r.delta) || 0;
          const cls = d > 0 ? 'inv-delta-in' : (d < 0 ? 'inv-delta-out' : 'muted');
          return el('span', { class: cls }, d > 0 ? `+${d}` : String(d));
        },
      },
      {
        key: 'stock_after', label: '库存变化', sortable: true, align: 'right', class: 'num muted nowrap',
        render: r => `${r.stock_before} → ${r.stock_after}`,
      },
      {
        key: 'student_name', label: '学生', sortable: true, class: 'nowrap',
        render: r => {
          if (!r.student_id || !r.student_name) return el('span', { class: 'muted' }, '—');
          const full = `${r.student_name}${r.class_name ? `（${r.class_name}）` : ''}`;
          return el('button', {
            type: 'button',
            class: 'link-btn',
            title: full,
            style: 'max-width:140px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;vertical-align:bottom',
            onclick: () => state.openStudentDrawer && state.openStudentDrawer(r.student_id, { tab: 'gear' }),
          }, r.student_name);
        },
      },
      {
        key: 'note', label: '备注', class: 'muted',
        render: r => r.note
          ? el('span', {
              title: r.note,
              style: 'display:inline-block;max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;vertical-align:bottom',
            }, r.note)
          : '—',
      },
      { key: 'by_name', label: '经办人', sortable: true, class: 'muted nowrap', render: r => opText(r) },
      {
        key: 'ops', label: '操作', class: 'nowrap',
        render: r => {
          if (r.reverted) return pill('已撤销', 'neutral');
          if (canWriteKind(r.kind) && r.action !== '误操作修正' && Number(r.delta) !== 0) {
            return btn('撤销', {
              size: 'sm', variant: 'outline', iconName: 'rotate-ccw',
              title: '撤销修正此条流水',
              ariaLabel: `撤销修正流水 #${r.id}`,
              onClick: () => openRevertDialog(r),
            });
          }
          return el('span', { class: 'muted' }, '—');
        },
      },
    ],
    emptyIcon: 'history',
    emptyTitle: '暂无出入库流水',
    emptyDesc: '入库、出库、盘点、发放、退回、离校收回与误操作修正均会自动记录在此',
  });

  async function load(silent = false) {
    const my = ++seq;
    try {
      const j = await api('/api/inventory/logs?' + buildQs().toString(), undefined, 'GET', { silent });
      if (my !== seq) return;
      allRows = j.rows || [];
      const tn = truncatedNotice(j);
      truncHost.replaceChildren(...(tn ? [tn] : []));
      syncItemOptions();
      countMeta.textContent = `共 ${allRows.length} 条`;
      dt.setRows(allRows, { resetPage: !silent });
    } catch (e) {
      if (my === seq) toast(e.message, 'err');
    }
  }

  cpSel.addEventListener('change', () => { itemSel.value = ''; load(false); });
  kindSel.addEventListener('change', () => { itemSel.value = ''; load(false); });
  [itemSel, actSel, fromInp, toInp].forEach(c => c.addEventListener('change', () => load(false)));
  kwInp.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => load(false), 220);
  });

  const resetBtn = btn('重置', {
    size: 'sm', variant: 'ghost', className: 'btn-reset',
    onClick: () => {
      cpSel.value = '';
      kindSel.value = defaultKind;
      itemSel.value = '';
      actSel.value = '';
      fromInp.value = '';
      toInp.value = '';
      kwInp.value = '';
      load(false);
    },
  });

  root.append(
    el('div', { class: 'panel-head', style: 'margin-bottom:4px' },
      el('div', {},
        el('h2', { class: 'panel-title' }, '出入库与误操作修正流水'),
        el('p', { class: 'panel-sub' }, '全部库存变动仅追加不可物理删除；支持按校区筛选与按流水一键反向撤销修正')
      ),
      el('div', { class: 'row gap-1' },
        canExport ? btn('导出 Excel', {
          size: 'sm', variant: 'outline', iconName: 'download',
          onClick: () => downloadFile('/api/inventory/logs?' + buildQs('xlsx').toString(), `出入库流水.xlsx`).catch(e => toast(e.message, 'err')),
        }) : null,
        canExport ? btn('导出 CSV', {
          size: 'sm', variant: 'ghost', iconName: 'file-spreadsheet',
          onClick: () => downloadFile('/api/inventory/logs?' + buildQs('csv').toString(), `出入库流水.csv`).catch(e => toast(e.message, 'err')),
        }) : null,
        btn('刷新', { size: 'sm', variant: 'outline', iconName: 'refresh', onClick: () => load(false) })
      )
    ),
    truncHost,
    el('div', { class: 'filter-bar' },
      cpSel, kindSel, itemSel, actSel, fromInp, el('span', { class: 'muted' }, '至'), toInp, kwInp, resetBtn, densityButton(), countMeta
    ),
    dt.el
  );

  return {
    el: root,
    load,
    syncItemOptions,
    syncCampusOptions,
    dispose: () => clearTimeout(timer),
  };
}

function buildCampusPillsBar({ host, campusItems, unassignedCount, activeCampus, onSelect }) {
  const names = (campusItems || []).map(c => c.name).filter(Boolean);
  if (activeCampus && activeCampus !== '__none__' && !names.includes(activeCampus)) {
    names.push(activeCampus);
  }
  if (!names.length && !unassignedCount && activeCampus !== '__none__') {
    host.hidden = true;
    host.replaceChildren();
    return;
  }
  host.hidden = false;
  const pills = [
    { key: '', label: '全部校区' },
    ...names.map(nm => ({ key: nm, label: nm })),
  ];
  if (unassignedCount > 0 || activeCampus === '__none__') {
    pills.push({ key: '__none__', label: '未归属', tone: 'warn', count: unassignedCount > 0 ? unassignedCount : undefined });
  }
  host.replaceChildren(quickPillsBar(pills, activeCampus, onSelect));
}

function buildGearClaimBar({ host, kind, catalog, campusItems, activeCampus, canWrite, onClaimed }) {
  const isBook = kind === 'book';
  const label = isBook ? '教材' : '物资';
  const canClaim = activeCampus === '__none__'
    && (catalog || []).length > 0
    && canWrite
    && (campusItems || []).length > 0
    && (!state.me || !state.me.scope || state.me.scope.type !== 'classes');
  if (!canClaim) {
    host.hidden = true;
    host.replaceChildren();
    return;
  }
  const targetSel = el('select', { class: 'select select-sm', 'aria-label': `选择${label}归属目标校区` },
    ...campusItems.map(c => el('option', { value: c.name }, c.name))
  );
  const claimBtn = btn('一键归属未发放项到该校区', {
    size: 'sm',
    variant: 'primary',
    iconName: 'building-2',
    onClick: async (e) => {
      const cp = targetSel.value;
      if (!cp) { toast('请选择目标校区', 'warn'); return; }
      const r = await runAction(e && e.currentTarget, () => api('/api/campus/claim-unassigned', {
        kind, campus: cp,
      }), {
        okMsg: (ret) => {
          const parts = [`已归属 ${ret.moved || 0} 项未发放${label}到「${cp}」`];
          if (ret.skipped_in_use) parts.push(`跳过 ${ret.skipped_in_use} 项已有发放记录`);
          if (ret.skipped_conflict) parts.push(`跳过 ${ret.skipped_conflict} 项同名冲突`);
          return parts.join('（') + (parts.length > 1 ? '）' : '');
        },
      });
      if (r === undefined) return;
      invalidateMetaCache('campuses');
      if (onClaimed) await onClaimed(r);
    },
  });
  host.hidden = false;
  host.replaceChildren(el('div', { class: 'notice', 'data-tone': 'warn' },
    el('span', {}, `发现 `, el('strong', { class: 'num' }, String(catalog.length)), ` 项未归属校区的历史${label}，可一键批量归属未发放项（已有发放记录或重名的项会自动跳过）`),
    el('div', { class: 'row gap-1' }, targetSel, claimBtn)
  ));
}

export async function supplies(m) {
  const hp = getHashParams();
  const canWrite = has('supply.record');
  const canExport = has('report.export');
  const campusBarHost = el('div');
  const claimBarHost = el('div', { hidden: true });
  const catWrap = el('div');
  const stripWrap = el('div', { style: 'display:grid;grid-template-columns:repeat(auto-fill,minmax(232px,1fr));gap:12px' });
  autoList(stripWrap, 160);
  const editor = el('div', { hidden: true });
  const qpHost = el('div');
  const truncHost = el('div');
  const countMeta = el('span', { class: 'filter-meta num' }, '');
  const overviewWrap = el('div', { class: 'stack' });
  const logsWrap = el('div', { hidden: true });

  const kwInput = el('input', { type: 'search', class: 'input input-sm filter-kw', placeholder: '搜索姓名、手机、班级或经办人…' });
  const itemSel = el('select', { class: 'select select-sm' }, el('option', { value: '' }, '全部物资项'));
  const stSel = el('select', { class: 'select select-sm' }, el('option', { value: '' }, '全部状态'), ...STUDENT_STATUSES.map(s => el('option', { value: s }, s)));
  const sexSel = el('select', { class: 'select select-sm' }, el('option', { value: '' }, '全部性别'), el('option', { value: '男' }, '男'), el('option', { value: '女' }, '女'));
  const clsSel = el('select', { class: 'select select-sm' }, el('option', { value: '' }, '全部班级'));

  let activeTab = 'stock'; // stock | logs
  let activeCampus = hp.get('campus') || '';
  let campusItems = [];
  let unassignedCount = 0;
  let catalog = [];
  let allStudents = [];
  let supQuick = 'all';
  let currentSid = null;
  let seq = 0;

  const currentCampusParam = () => (activeCampus === '__none__' ? '' : activeCampus);
  const currentCampusLabel = () => (activeCampus === '__none__' ? '未归属校区' : activeCampus);

  const logsPanel = createInventoryLogsPanel({
    defaultKind: 'supply',
    initialCampus: activeCampus,
    getCampusNames: () => campusItems.map(c => c.name).filter(Boolean),
    getOwnCatalog: () => catalog,
    canExport,
    onReverted: () => loadAll(true),
  });
  logsWrap.append(logsPanel.el);

  function renderCampusBar() {
    if ((location.hash || '').startsWith('#campus-hub') && activeCampus && activeCampus !== '__none__') {
      campusBarHost.hidden = true;
      campusBarHost.replaceChildren();
      return;
    }
    buildCampusPillsBar({
      host: campusBarHost,
      campusItems,
      unassignedCount,
      activeCampus,
      onSelect: (next) => {
        if (next === activeCampus) return;
        activeCampus = next;
        currentSid = null;
        editor.replaceChildren();
        editor.hidden = true;
        itemSel.value = '';
        setHashParams({ campus: activeCampus });
        logsPanel.syncCampusOptions(activeCampus);
        loadAll(false);
        if (activeTab === 'logs') logsPanel.load(false);
      },
    });
  }

  async function refreshAllAfterGear() {
    await loadAll(true);
    if (currentSid) await edit(currentSid);
    if (activeTab === 'logs') await logsPanel.load(true);
  }

  async function batchApply(ids, mode, clear) {
    if (mode === 'all') {
      const r = await runAction(null, () => api('/api/supply/batch-set', {
        student_ids: ids, all_items: true, status: '已领',
      }), {
        okMsg: (ret) => fmtBatchSkip(ret, `已为 ${ids.length} 人批量领齐全部物资（更新 ${ret.updated || 0} 条）`, '条'),
      });
      if (r === undefined) return;
      sfx('ok');
      clear();
      loadAll(true);
      return;
    }
    if (!catalog.length) { toast('请先添加物资目录', 'warn'); return; }
    const iSel = el('select', { class: 'select' }, ...catalog.map(c => el('option', { value: c.id }, `${c.name}（库存 ${c.stock ?? 0}${c.unit || '件'}）`)));
    const sSel = el('select', { class: 'select' }, ...['已领', '未领', '缺'].map(x => el('option', { value: x }, x)));
    openDialog({
      title: `批量登记物资（${ids.length} 人）`,
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'field' }, el('label', {}, '物资项'), iSel),
        el('div', { class: 'field' }, el('label', {}, '目标状态'), sSel)
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '确认执行',
          variant: 'primary',
          onClick: async ({ event }) => {
            const target = event && event.currentTarget;
            const r = await runAction(target, () => api('/api/supply/batch-set', {
              student_ids: ids, item_id: Number(iSel.value), status: sSel.value,
            }), {
              okMsg: (ret) => fmtBatchSkip(ret, `已更新 ${ret.updated || 0} 条`, '条'),
            });
            if (r === undefined) return false;
            sfx('ok');
            clear();
            loadAll(true);
          },
        },
      ],
    });
  }

  const dt = createDataTable({
    selectable: canWrite,
    bulkActions: canWrite ? [
      { label: '批量全套已领', iconName: 'check-check', variant: 'primary', onClick: (ids, _, clr) => batchApply(ids, 'all', clr) },
      { label: '批量改单项状态', onClick: (ids, _, clr) => batchApply(ids, 'one', clr) },
      {
        label: '批量改状态 / 误操作撤回', iconName: 'rotate-ccw', variant: 'outline',
        onClick: (ids, _, clr) => openBatchSupplyFixDialog({
          studentIds: ids,
          catalog,
          campus: activeCampus === '__none__' ? '' : (activeCampus || undefined),
          onSaved: () => { clr(); loadAll(true); },
        }),
      },
    ] : [],
    columns: [
      { key: 'name', label: '姓名', sortable: true, render: s => el('button', { type: 'button', class: 'link-btn', onclick: () => edit(s.id, true) }, s.name) },
      { key: 'sex', label: '性别', sortable: true },
      { key: 'class_name', label: '班级', sortable: true, render: s => s.class_name || el('span', { class: 'muted' }, '未分班') },
      { key: 'status', label: '状态', sortable: true, render: s => pill(s.status, statusTone(s.status)) },
      {
        key: 'summary', label: '领取概览',
        render: s => {
          const picked = itemSel.value ? catalog.find(x => String(x.id) === itemSel.value) : null;
          if (picked) {
            const rec = s.items[picked.id];
            const st = rec ? rec.status : '未领';
            return el('span', {}, pill(st, st === '已领' || st === '已还' ? 'ok' : (st === '缺' ? 'danger' : 'neutral')), rec && rec.note ? el('span', { class: 'muted', style: 'margin-left:6px' }, rec.note) : null);
          }
          const ungot = Math.max(0, catalog.length - s.got - s.ret - s.lack);
          return el('div', { class: 'row', style: 'gap:4px' },
            s.got > 0 ? pill(`已领 ${s.got}`, 'ok') : null,
            s.lack > 0 ? pill(`缺 ${s.lack}`, 'danger') : null,
            s.ret > 0 ? pill(`已还 ${s.ret}`, 'neutral') : null,
            catalog.length > 0 && ungot > 0 ? pill(`未领 ${ungot}`, 'warn') : null,
            catalog.length === 0 ? el('span', { class: 'muted' }, '未建目录') : null
          );
        },
      },
      { key: 'latest_at', label: '最近登记', sortable: true, class: 'num muted nowrap', render: s => fmtDT(s.latest_at).slice(5, 16) || '未登记' },
      { key: 'latest_by_name', label: '经办人', class: 'muted nowrap', render: s => s.latest_by_name || '—' },
      {
        key: 'ops', label: '操作', class: 'nowrap',
        render: s => el('div', { class: 'row', style: 'gap:4px' },
          btn(canWrite ? '登记' : '查看', { size: 'sm', variant: 'outline', onClick: () => edit(s.id, true) }),
          canWrite && catalog.length && (s.got + s.ret) < catalog.length ? btn('全领', {
            size: 'sm',
            onClick: async (e) => {
              const target = e && e.currentTarget;
              const doAll = async (extra = {}, btnEl = target) => {
                const r = await runAction(btnEl, () => api('/api/supply/batch-set', {
                  student_ids: [s.id], all_items: true, status: '已领', ...extra,
                }), {
                  okMsg: (ret) => fmtBatchSkip(ret, `${s.name} 全套已领（更新 ${ret.updated || 0} 条）`, '条'),
                });
                if (r === undefined) return false;
                sfx('ok');
                loadAll(true);
                return true;
              };
              if (s.fee_ok === false && isFeeGateStrict()) {
                openGearFeeOverrideDialog({
                  studentName: s.name,
                  actionLabel: '全套物资发放',
                  onConfirm: (reason, btnEl) => doAll({ override_fee: true, override_reason: reason }, btnEl),
                });
                return;
              }
              await doAll();
            },
          }) : null
        ),
      },
    ],
    emptyIcon: 'package',
    emptyTitle: '没有匹配的物资记录',
  });

  async function handleDeleteCatalog(item, targetBtn) {
    if (!(await askConfirm('移除该物资项？', `将移除「${item.name}」（有记录会自动归档保护离校流程）。`, { danger: true }))) return;
    const r = await runAction(targetBtn, () => api('/api/supplies/catalog', { delete_id: item.id }), {
      okMsg: (ret) => (ret.archived ? '已有历史记录，已安全归档' : '已移除'),
    });
    if (r === undefined) return;
    await loadAll(true);
    if (currentSid) edit(currentSid);
  }

  function renderCatalogAndStrip() {
    quickInBtn.disabled = !catalog.length;
    if (!catalog.length) {
      catWrap.hidden = false;
      const emptyMsg = activeCampus
        ? `「${currentCampusLabel()}」暂未建立物资目录，点上方「新建 / 批量添加」即可创建。`
        : '暂未维护物资目录，请先添加物资项并设置初始库存。';
      catWrap.replaceChildren(el('div', { class: 'row gap-2' },
        el('span', { class: 'muted' }, emptyMsg),
        canWrite ? btn('立即添加物资', { size: 'sm', iconName: 'plus', onClick: () => openCatalogBatchDialog('supply', refreshAllAfterGear, { campus: currentCampusParam() }) }) : null
      ));
      stripWrap.replaceChildren();
      return;
    }
    catWrap.hidden = true;
    catWrap.replaceChildren();
    stripWrap.hidden = false;
    stripWrap.replaceChildren(...catalog.map(it => {
      const itCampus = String(it.campus || '');
      const got = Number(it.got) || 0;
      const lack = Number(it.lack) || 0;
      let unissued = Number(it.unissued) || 0;
      if (!activeCampus) {
        const sameCampusActive = allStudents.filter(
          st => String(st.campus || '') === itCampus && st.status !== '已离校'
        );
        const activeGot = sameCampusActive.filter(st => st.items && st.items[it.id] && st.items[it.id].status === '已领').length;
        const activeLack = sameCampusActive.filter(st => st.items && st.items[it.id] && st.items[it.id].status === '缺').length;
        const activeRet = sameCampusActive.filter(st => st.items && st.items[it.id] && st.items[it.id].status === '已还').length;
        unissued = Math.max(0, sameCampusActive.length - activeGot - activeLack - activeRet);
      }
      const denom = got + lack + unissued;
      const pct = denom > 0 ? Math.round((got / denom) * 100) : 0;
      return buildStockTile({
        kind: 'supply',
        item: it,
        canWrite,
        showCampusBadge: !activeCampus && (campusItems.length > 0 || unassignedCount > 0 || !!itCampus),
        editCampusOpts: { campus: currentCampusParam() },
        onSaved: refreshAllAfterGear,
        onDelete: handleDeleteCatalog,
        progressBar: el('div', { class: 'bar-track', title: `发放进度 ${pct}%` }, el('div', { class: 'bar-fill', style: `width:${pct}%` })),
        metaNode: el('div', { class: 'stock-meta' }, `已领 ${got} · 缺 ${lack} · 未领 ${unissued}（${pct}%）`),
      });
    }));
  }

  function renderPills() {
    const lackN = allStudents.filter(s => s.lack > 0).length;
    const pendN = allStudents.filter(s => catalog.length > 0 && (catalog.length - s.got - s.ret - s.lack) > 0).length;
    const gotN = allStudents.filter(s => catalog.length > 0 && (s.got + s.ret) >= catalog.length).length;
    qpHost.replaceChildren(quickPillsBar([
      { key: 'all', label: '全部', count: allStudents.length },
      { key: 'pending', label: '有未领', tone: 'warn', count: pendN },
      { key: 'lack', label: '有缺项', tone: 'danger', count: lackN },
      { key: 'all_got', label: '全套已领/已还', tone: 'ok', count: gotN },
    ], supQuick, k => { supQuick = k; renderTable(true); }));
  }

  function renderTable(resetPage = false) {
    const itemId = itemSel.value;
    const rows = allStudents.filter(s => {
      if (stSel.value && s.status !== stSel.value) return false;
      if (sexSel.value && s.sex !== sexSel.value) return false;
      if (clsSel.value === '__none__' && s.class_name) return false;
      if (clsSel.value && clsSel.value !== '__none__' && s.class_name !== clsSel.value) return false;
      if (itemId) {
        const st = (s.items[itemId] && s.items[itemId].status) || '未领';
        if (supQuick === 'lack' && st !== '缺') return false;
        if (supQuick === 'pending' && st !== '未领') return false;
        if (supQuick === 'all_got' && st !== '已领' && st !== '已还') return false;
      } else {
        const ungot = Math.max(0, catalog.length - s.got - s.ret - s.lack);
        if (supQuick === 'lack' && s.lack <= 0) return false;
        if (supQuick === 'pending' && (catalog.length === 0 || ungot <= 0)) return false;
        if (supQuick === 'all_got' && (catalog.length === 0 || (s.got + s.ret) < catalog.length)) return false;
      }
      return matchKw(kwInput.value, s.name, s.phone, s.idcard_mask, s.class_name, s.latest_by_name);
    });
    countMeta.textContent = `显示 ${rows.length} / ${allStudents.length} 人`;
    dt.setRows(rows, { resetPage });
  }

  async function edit(sid, scroll = false) {
    currentSid = sid;
    let j, det;
    try {
      [j, det] = await Promise.all([api('/api/supply/list', { student_id: sid }), api('/api/student/detail', { id: sid })]);
    } catch (e) {
      toast((e && e.message) || '加载学生物资失败', 'err');
      return;
    }
    const s = det.student;
    const localRow = allStudents.find(x => x.id === sid);
    const feeOk = resolveFeeOk(det, localRow);
    const feeBlocked = !feeOk && isFeeGateStrict();
    const draft = [];

    const stuCat = Array.isArray(j.catalog) && j.catalog.length ? j.catalog : catalog.filter(x => String(x.campus || '') === String(s.campus || ''));
    const rows = stuCat.map(it => {
      const rec = (j.records || []).find(r => r.item_id === it.id) || { status: '未领', note: '', at: '', by: '', by_name: '' };
      const stockInfo = el('span', { class: `muted-sm num ${(Number(it.stock) || 0) <= 0 ? 'text-danger' : ''}`, style: 'margin-left:6px' }, `库存 ${it.stock ?? 0}${it.unit || '件'}`);
      const fixBtn = canWrite ? btn('误操作修正', {
        size: 'sm', variant: 'outline', iconName: 'rotate-ccw',
        onClick: () => openSupplyFixDialog({
          studentId: sid,
          studentName: s.name,
          item: it,
          currentStatus: rec.status,
          currentNote: rec.note || '',
          onSaved: async () => { await loadAll(true); await edit(sid); },
        }),
      }) : null;

      if (rec.status === '已还') {
        return el('tr', {},
          el('td', {}, el('strong', {}, it.name), stockInfo),
          el('td', {},
            el('div', { class: 'stack-sm', style: 'gap:3px' },
              el('div', { class: 'row gap-1' }, pill('已还', 'ok')),
              el('span', { class: 'muted-sm' }, '离校已收回，如需误操作修改请点右侧「误操作修正」')
            )
          ),
          el('td', { class: 'muted' }, rec.note || '—'),
          el('td', { class: 'muted nowrap' }, opText(rec)),
          el('td', { class: 'nowrap' }, fixBtn || el('span', { class: 'muted' }, '只读'))
        );
      }
      let curSt = rec.status;
      const seg = segControl([
        { value: '已领', label: '已领', tone: 'ok', disabled: !canWrite },
        { value: '未领', label: '未领', disabled: !canWrite },
        { value: '缺', label: '缺', tone: 'danger', disabled: !canWrite },
      ], curSt, v => { curSt = v; }, 'seg-sm');
      const note = el('input', { class: 'input input-sm', value: rec.note || '', placeholder: '缺什么可写明', disabled: !canWrite });
      draft.push({ get: () => ({ item_id: it.id, status: curSt, note: note.value.trim() }), setGot: () => { curSt = '已领'; seg.setValue('已领'); } });
      return el('tr', {},
        el('td', {}, el('strong', {}, it.name), stockInfo),
        el('td', {}, seg),
        el('td', {}, note),
        el('td', { class: 'muted nowrap' }, rec.at ? opText(rec) : '—'),
        el('td', { class: 'nowrap' }, fixBtn || el('span', { class: 'muted' }, '只读'))
      );
    });

    const saveSupplyDraft = async (extra = {}, btnEl = null) => {
      const r = await runAction(btnEl, () => api('/api/supply/batch-set', {
        student_id: sid, items: draft.map(d => d.get()), ...extra,
      }), {
        okMsg: (ret) => fmtBatchSkip(ret, ret.updated ? `已保存 ${ret.updated} 项` : '无变动', '项'),
      });
      if (r === undefined) return false;
      sfx('ok');
      await loadAll(true);
      await edit(sid);
      return true;
    };

    const card = el('section', { class: 'panel stack-sm', style: 'border-color:var(--primary)' },
      el('div', { class: 'panel-head', style: 'margin-bottom:0' },
        el('div', { class: 'row' }, el('h2', { class: 'panel-title' }, `${s.name}（${s.class_name || '未分班'}）的物资`), pill(s.status, statusTone(s.status))),
        el('div', { class: 'row gap-1' },
          canWrite && draft.length ? btn('全套选已领', { size: 'sm', variant: 'outline', onClick: () => draft.forEach(d => d.setGot()) }) : null,
          canWrite && draft.length ? btn('一键保存全部', {
            size: 'sm', iconName: 'check',
            onClick: async (e) => {
              const target = e && e.currentTarget;
              const hasGot = draft.some(d => d.get().status === '已领');
              if (feeBlocked && hasGot) {
                openGearFeeOverrideDialog({
                  studentName: s.name,
                  actionLabel: '发放物资',
                  onConfirm: (reason, btnEl) => saveSupplyDraft({ override_fee: true, override_reason: reason }, btnEl),
                });
                return;
              }
              await saveSupplyDraft({}, target);
            },
          }) : null,
          btn('收起', { size: 'sm', variant: 'ghost', iconName: 'x', onClick: () => { currentSid = null; editor.replaceChildren(); editor.hidden = true; } })
        )
      ),
      feeBlocked && canWrite ? buildFeeGateBanner({
        studentName: s.name,
        actionLabel: '发放物资',
        onOverrideClick: () => openGearFeeOverrideDialog({
          studentName: s.name,
          actionLabel: '全套物资特批发放',
          onConfirm: (reason, btnEl) => {
            draft.forEach(d => d.setGot());
            return saveSupplyDraft({ override_fee: true, override_reason: reason }, btnEl);
          },
        }),
      }) : null,
      rows.length ? el('div', { class: 'table-wrap' }, el('table', { class: 'tbl' },
        el('thead', {}, el('tr', {}, el('th', {}, '物资'), el('th', {}, '状态'), el('th', {}, '备注'), el('th', {}, '经办人'), el('th', {}, '修正'))),
        el('tbody', {}, rows)
      )) : emptyState('package', '请先添加物资目录', '添加物资项后即可在此为该学生勾选领取状态',
        canWrite ? btn('立即添加物资', { size: 'sm', iconName: 'plus', onClick: () => openCatalogBatchDialog('supply', refreshAllAfterGear, { campus: s.campus || (activeCampus === '__none__' ? '' : activeCampus) }) }) : null
      )
    );
    editor.hidden = false;
    editor.replaceChildren(card);
    pageEnter(card);
    if (scroll) editor.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  async function loadAll(silent = false) {
    const my = ++seq;
    try {
      const qs = activeCampus ? `?campus=${encodeURIComponent(activeCampus)}` : '';
      const [j, cps] = await Promise.all([
        api('/api/supplies/overview' + qs, undefined, 'GET', { silent }),
        getCampusItems(true).catch(() => campusItems),
      ]);
      if (my !== seq) return;
      campusItems = cps || [];
      catalog = j.catalog || [];
      allStudents = j.students || [];
      if (typeof j.unassigned_count === 'number') {
        unassignedCount = j.unassigned_count;
      } else if (!activeCampus) {
        unassignedCount = catalog.filter(x => !x.campus).length;
      }
      renderCampusBar();
      buildGearClaimBar({
        host: claimBarHost,
        kind: 'supply',
        catalog,
        campusItems,
        activeCampus,
        canWrite,
        onClaimed: refreshAllAfterGear,
      });
      logsPanel.syncCampusOptions(activeCampus);
      const tn = truncatedNotice(j);
      truncHost.replaceChildren(...(tn ? [tn] : []));
      renderCatalogAndStrip();
      fillSelect(itemSel, '全部物资项', catalog.map(x => {
        const cp = String(x.campus || '').trim();
        return [String(x.id), !activeCampus && cp ? `${x.name}（${cp}）` : x.name];
      }));
      fillSelect(clsSel, '全部班级', j.classes || [], [['__none__', '未分班']]);
      renderPills();
      renderTable(false);
      logsPanel.syncItemOptions();
    } catch (e) { if (my === seq) toast(e.message, 'err'); }
  }

  kwInput.addEventListener('input', () => renderTable(true));
  [itemSel, stSel, sexSel, clsSel].forEach(s => s.addEventListener('change', () => renderTable(true)));
  const unsub = onDataChange(['supplies', 'students', 'depart'], () => {
    loadAll(true);
    if (activeTab === 'logs') logsPanel.load(true);
  });
  state.cleanup = () => { unsub(); logsPanel.dispose(); };

  const quickInBtn = btn('快速入库', {
    size: 'sm', variant: 'outline', iconName: 'package-plus', disabled: true,
    onClick: () => {
      if (!catalog.length) { toast('请先新建物资品项', 'warn'); return; }
      openStockAdjustDialog({ kind: 'supply', item: catalog[0], defaultMode: 'in', onSaved: refreshAllAfterGear });
    },
  });

  const nameInp = el('input', { class: 'input input-sm', placeholder: '快捷新建：输入物资名（逗号/顿号可加多个）', style: 'width:260px' });
  const addSubmitBtn = btn('快加', { type: 'submit', size: 'sm', variant: 'outline', iconName: 'plus' });
  const addForm = canWrite ? el('form', {
    class: 'row gap-1',
    onsubmit: async (e) => {
      e.preventDefault();
      const names = parseCatalogNames(nameInp.value);
      if (!names.length) {
        openCatalogBatchDialog('supply', refreshAllAfterGear, { campus: currentCampusParam() });
        return;
      }
      const cp = currentCampusParam();
      const r = await runAction(addSubmitBtn, () => (
        names.length === 1
          ? api('/api/supplies/catalog', { name: names[0], campus: cp })
          : api('/api/supplies/catalog', { names, campus: cp })
      ), {
        okMsg: (ret) => (names.length === 1
          ? (ret.restored ? '已恢复归档物资' : '已添加物资')
          : `已新增 ${ret.added || 0} 项物资` + (ret.skipped ? `（跳过重复 ${ret.skipped} 项）` : '')),
      });
      if (r === undefined) return;
      invalidateMetaCache('campuses');
      nameInp.value = '';
      await refreshAllAfterGear();
    },
  }, nameInp, addSubmitBtn) : null;

  const resetBtn = btn('重置', {
    size: 'sm', variant: 'ghost', className: 'btn-reset',
    onClick: () => {
      kwInput.value = '';
      itemSel.value = '';
      stSel.value = '';
      sexSel.value = '';
      clsSel.value = '';
      supQuick = 'all';
      renderPills();
      renderTable(true);
    },
  });

  const tabSeg = segControl([
    { value: 'stock', label: '发放与库存', iconName: 'package' },
    { value: 'logs', label: '出入库流水', iconName: 'history' },
  ], activeTab, (v) => {
    activeTab = v;
    overviewWrap.hidden = v !== 'stock';
    logsWrap.hidden = v !== 'logs';
    if (v === 'logs') logsPanel.load(false);
  });

  overviewWrap.append(
    el('section', { class: 'panel stack-sm' },
      el('div', { class: 'row-between gap-2' },
        el('div', {},
          el('h2', { class: 'panel-title' }, '物资库存与发放进度'),
          el('p', { class: 'panel-sub' }, '实时追踪剩余库存与低库存预警；支持单品入库、出库/盘点与属性编辑')
        ),
        canWrite ? el('div', { class: 'row gap-1' },
          quickInBtn,
          btn('新建 / 批量添加', { size: 'sm', iconName: 'plus', onClick: () => openCatalogBatchDialog('supply', refreshAllAfterGear, { campus: currentCampusParam() }) })
        ) : null
      ),
      catWrap,
      stripWrap,
      addForm ? el('div', { class: 'row-between gap-1', style: 'padding-top:6px;border-top:1px dashed var(--border)' }, addForm, el('span', { class: 'muted-sm' }, '提示：需设初始库存或预警线请点「新建 / 批量添加」')) : null
    ),
    editor,
    el('section', { class: 'panel' },
      qpHost,
      truncHost,
      el('div', { class: 'filter-bar' }, kwInput, itemSel, stSel, sexSel, clsSel, resetBtn, densityButton(), btn('刷新', { size: 'sm', variant: 'outline', iconName: 'refresh', onClick: () => loadAll(false) }), countMeta),
      dt.el
    )
  );

  m.append(
    pageHeader('物资管理', '按校区独立管理宿舍物资库存与发放；支持预警看板、出入库盘点、误操作修正与流水撤销', [
      tabSeg,
      canExport ? btn('导出 Excel', {
        variant: 'outline', iconName: 'download',
        onClick: () => {
          const qs = activeCampus ? `?format=xlsx&campus=${encodeURIComponent(activeCampus)}` : '?format=xlsx';
          downloadFile('/api/supplies/overview' + qs, '物资领取明细.xlsx').catch(e => toast(e.message, 'err'));
        },
      }) : null,
    ].filter(Boolean)),
    el('div', { class: 'stack' }, campusBarHost, claimBarHost, overviewWrap, logsWrap)
  );
  await loadAll(false);
}

export async function books(m) {
  const hp = getHashParams();
  const canWrite = has('book.give');
  const canExport = has('report.export');
  const campusBarHost = el('div');
  const claimBarHost = el('div', { hidden: true });
  const catWrap = el('div');
  const stripWrap = el('div', { style: 'display:grid;grid-template-columns:repeat(auto-fill,minmax(232px,1fr));gap:12px' });
  autoList(stripWrap, 160);
  const editor = el('div', { hidden: true });
  const qpHost = el('div');
  const truncHost = el('div');
  const countMeta = el('span', { class: 'filter-meta num' }, '');
  const overviewWrap = el('div', { class: 'stack' });
  const logsWrap = el('div', { hidden: true });

  const kwInput = el('input', { type: 'search', class: 'input input-sm filter-kw', placeholder: '搜索姓名、手机、班级、书名或经办人…' });
  const bookSel = el('select', { class: 'select select-sm' }, el('option', { value: '' }, '全部书目'));
  const stSel = el('select', { class: 'select select-sm' }, el('option', { value: '' }, '全部状态'), ...STUDENT_STATUSES.map(s => el('option', { value: s }, s)));
  const sexSel = el('select', { class: 'select select-sm' }, el('option', { value: '' }, '全部性别'), el('option', { value: '男' }, '男'), el('option', { value: '女' }, '女'));
  const clsSel = el('select', { class: 'select select-sm' }, el('option', { value: '' }, '全部班级'));

  let activeTab = 'stock'; // stock | logs
  let activeCampus = hp.get('campus') || '';
  let campusItems = [];
  let unassignedCount = 0;
  let catalog = [];
  let allStudents = [];
  let bkQuick = 'all';
  let currentSid = null;
  let seq = 0;

  const currentCampusParam = () => (activeCampus === '__none__' ? '' : activeCampus);
  const currentCampusLabel = () => (activeCampus === '__none__' ? '未归属校区' : activeCampus);

  const logsPanel = createInventoryLogsPanel({
    defaultKind: 'book',
    initialCampus: activeCampus,
    getCampusNames: () => campusItems.map(c => c.name).filter(Boolean),
    getOwnCatalog: () => catalog,
    canExport,
    onReverted: () => loadAll(true),
  });
  logsWrap.append(logsPanel.el);

  function renderCampusBar() {
    if ((location.hash || '').startsWith('#campus-hub') && activeCampus && activeCampus !== '__none__') {
      campusBarHost.hidden = true;
      campusBarHost.replaceChildren();
      return;
    }
    buildCampusPillsBar({
      host: campusBarHost,
      campusItems,
      unassignedCount,
      activeCampus,
      onSelect: (next) => {
        if (next === activeCampus) return;
        activeCampus = next;
        currentSid = null;
        editor.replaceChildren();
        editor.hidden = true;
        bookSel.value = '';
        setHashParams({ campus: activeCampus });
        logsPanel.syncCampusOptions(activeCampus);
        loadAll(false);
        if (activeTab === 'logs') logsPanel.load(false);
      },
    });
  }

  async function refreshAllAfterBook() {
    await loadAll(true);
    if (currentSid) await edit(currentSid);
    if (activeTab === 'logs') await logsPanel.load(true);
  }

  const fmtSkip = (ret) => {
    const sk = Number(ret && ret.skipped) || 0;
    return sk ? `（跳过已领 ${sk} 本）` : '';
  };

  function stuCatalog(stuCampus) {
    const cp = String(stuCampus || '').trim();
    return catalog.filter(b => !b.archived && String(b.campus || '').trim() === cp);
  }

  async function batchGive(ids, mode, clear) {
    if (mode === 'all') {
      const r = await runAction(null, () => api('/api/book/batch-give', {
        student_ids: ids, all_books: true, delta: 1,
      }), {
        okMsg: (ret) => fmtBatchSkip(ret, `已为 ${ids.length} 人批量发放全套教材：已发 ${ret.updated || 0} 本`, '本'),
      });
      if (r === undefined) return;
      sfx('ok');
      clear();
      loadAll(true);
      return;
    }
    if (!catalog.length) { toast('请先维护书目', 'warn'); return; }
    const bSel = el('select', { class: 'select' }, ...catalog.map(c => el('option', { value: c.id }, `${c.name}（库存 ${c.stock ?? 0}${c.unit || '本'}）`)));
    openDialog({
      title: `批量发书（${ids.length} 人）`,
      content: el('div', { class: 'field' }, el('label', {}, '选择教材（每人限发 1 本，自动跳过已领与未缴）'), bSel),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '确认发放',
          variant: 'primary',
          onClick: async ({ event }) => {
            const target = event && event.currentTarget;
            const r = await runAction(target, () => api('/api/book/batch-give', {
              student_ids: ids, book_id: Number(bSel.value), delta: 1,
            }), {
              okMsg: (ret) => fmtBatchSkip(ret, `已发 ${ret.updated || 0} 本`, '本'),
            });
            if (r === undefined) return false;
            sfx('ok');
            clear();
            loadAll(true);
          },
        },
      ],
    });
  }

  const dt = createDataTable({
    selectable: canWrite,
    bulkActions: canWrite ? [
      { label: '批量发全套（跳过已领）', iconName: 'check-check', variant: 'primary', onClick: (ids, _, clr) => batchGive(ids, 'all', clr) },
      { label: '批量发指定教材', onClick: (ids, _, clr) => batchGive(ids, 'one', clr) },
    ] : [],
    columns: [
      { key: 'name', label: '姓名', sortable: true, render: s => el('button', { type: 'button', class: 'link-btn', onclick: () => edit(s.id, true) }, s.name) },
      { key: 'sex', label: '性别', sortable: true },
      { key: 'class_name', label: '班级', sortable: true, render: s => s.class_name || el('span', { class: 'muted' }, '未分班') },
      { key: 'status', label: '状态', sortable: true, render: s => pill(s.status, statusTone(s.status)) },
      {
        key: 'total_count', label: '已发数量', sortable: true, class: 'num nowrap',
        render: s => s.total_count > 0 ? pill(`${s.kinds} 种 / ${s.total_count} 本`, 'ok') : pill('未发', 'neutral'),
      },
      {
        key: 'detail', label: '明细', class: 'muted',
        render: s => catalog.filter(b => s.items[b.id] && s.items[b.id].count > 0).map(b => `${b.name}×${s.items[b.id].count}`).join('、') || '暂无',
      },
      { key: 'latest_at', label: '最近发放', sortable: true, class: 'num muted nowrap', render: s => fmtDT(s.latest_at).slice(5, 16) || '未发放' },
      { key: 'latest_by_name', label: '经办人', class: 'muted nowrap', render: s => s.latest_by_name || '—' },
      {
        key: 'ops', label: '操作', class: 'nowrap',
        render: s => {
          const stuBooks = stuCatalog(s.campus);
          const allGot = stuBooks.length > 0 && stuBooks.every(b => s.items && s.items[b.id] && s.items[b.id].count >= 1);
          return el('div', { class: 'row', style: 'gap:4px;align-items:center' },
            btn(canWrite ? '发书' : '查看', { size: 'sm', variant: 'outline', onClick: () => edit(s.id, true) }),
            canWrite && stuBooks.length ? (
              allGot
                ? pill('已领齐', 'ok')
                : btn('全套', {
                    size: 'sm',
                    onClick: async (e) => {
                      const target = e && e.currentTarget;
                      const doAll = async (extra = {}, btnEl = target) => {
                        const r = await runAction(btnEl, () => api('/api/book/batch-give', {
                          student_ids: [s.id], all_books: true, delta: 1, ...extra,
                        }), {
                          okMsg: (ret) => fmtBatchSkip(ret, `已发 ${ret.updated || 0} 本`, '本'),
                        });
                        if (r === undefined) return false;
                        sfx('ok');
                        loadAll(true);
                        return true;
                      };
                      if (s.fee_ok === false && isFeeGateStrict()) {
                        openGearFeeOverrideDialog({
                          studentName: s.name,
                          actionLabel: '全套教材发放',
                          onConfirm: (reason, btnEl) => doAll({ override_fee: true, override_reason: reason }, btnEl),
                        });
                        return;
                      }
                      await doAll();
                    },
                  })
            ) : null
          );
        },
      },
    ],
    emptyIcon: 'book-open',
    emptyTitle: '没有匹配的发书记录',
  });

  async function handleDeleteCatalog(bk, targetBtn) {
    if (!(await askConfirm('移除该书目？', `「${bk.name}」（有记录会自动归档）。`, { danger: true }))) return;
    const r = await runAction(targetBtn, () => api('/api/books/catalog', { delete_id: bk.id }), {
      okMsg: (ret) => (ret.archived ? '已有记录，已归档' : '已移除'),
    });
    if (r === undefined) return;
    await loadAll(true);
    if (currentSid) edit(currentSid);
  }

  function renderCatalogAndStrip() {
    quickInBtn.disabled = !catalog.length;
    if (!catalog.length) {
      catWrap.hidden = false;
      const emptyMsg = activeCampus
        ? `「${currentCampusLabel()}」暂未建立教材书目，点上方「新建 / 批量添加」即可创建。`
        : '暂未维护教材书目，请先添加书目并设置初始库存。';
      catWrap.replaceChildren(el('div', { class: 'row gap-2' },
        el('span', { class: 'muted' }, emptyMsg),
        canWrite ? btn('立即添加书目', { size: 'sm', iconName: 'plus', onClick: () => openCatalogBatchDialog('book', refreshAllAfterBook, { campus: currentCampusParam() }) }) : null
      ));
      stripWrap.replaceChildren();
      return;
    }
    catWrap.hidden = true;
    catWrap.replaceChildren();
    stripWrap.hidden = false;
    stripWrap.replaceChildren(...catalog.map(bk => buildStockTile({
      kind: 'book',
      item: bk,
      canWrite,
      showCampusBadge: !activeCampus && (campusItems.length > 0 || unassignedCount > 0 || !!String(bk.campus || '').trim()),
      editCampusOpts: { campus: currentCampusParam() },
      onSaved: refreshAllAfterBook,
      onDelete: handleDeleteCatalog,
      metaNode: el('div', { class: 'stock-meta' }, `累计已发 ${bk.total_count || 0} ${bk.unit || '本'} · 已领 ${bk.student_count || 0} 人`),
    })));
  }

  function renderPills() {
    qpHost.replaceChildren(quickPillsBar([
      { key: 'all', label: '全部', count: allStudents.length },
      { key: 'no', label: '未发书', tone: 'warn', count: allStudents.filter(s => s.total_count === 0).length },
      { key: 'yes', label: '已发书', tone: 'ok', count: allStudents.filter(s => s.total_count > 0).length },
    ], bkQuick, k => { bkQuick = k; renderTable(true); }));
  }

  function renderTable(resetPage = false) {
    const bid = bookSel.value;
    const rows = allStudents.filter(s => {
      if (stSel.value && s.status !== stSel.value) return false;
      if (sexSel.value && s.sex !== sexSel.value) return false;
      if (clsSel.value === '__none__' && s.class_name) return false;
      if (clsSel.value && clsSel.value !== '__none__' && s.class_name !== clsSel.value) return false;
      const cnt = bid ? ((s.items[bid] && s.items[bid].count) || 0) : s.total_count;
      if (bkQuick === 'yes' && cnt <= 0) return false;
      if (bkQuick === 'no' && cnt > 0) return false;
      const bNames = catalog.filter(b => s.items[b.id] && s.items[b.id].count > 0).map(b => b.name).join(' ');
      return matchKw(kwInput.value, s.name, s.phone, s.idcard_mask, s.class_name, s.latest_by_name, bNames);
    });
    countMeta.textContent = `显示 ${rows.length} / ${allStudents.length} 人`;
    dt.setRows(rows, { resetPage });
  }

  async function edit(sid, scroll = false) {
    currentSid = sid;
    let j, det;
    try {
      [j, det] = await Promise.all([api('/api/book/list', { student_id: sid }), api('/api/student/detail', { id: sid })]);
    } catch (e) {
      toast((e && e.message) || '加载学生发书记录失败', 'err');
      return;
    }
    const s = det.student;
    const localStu = allStudents.find(x => x.id === sid);
    const feeOk = resolveFeeOk(det, localStu);
    const feeBlocked = !feeOk && isFeeGateStrict();
    const counts = new Map((j.records || []).map(r => [r.book_id, r.count]));
    const tbody = el('tbody');
    const headActions = el('div', { class: 'row gap-1', style: 'align-items:center' });
    const doBatchAllBooks = async (extra = {}, btnEl = null) => {
      const r = await runAction(btnEl, () => api('/api/book/batch-give', {
        student_ids: [sid], all_books: true, delta: 1, ...extra,
      }), {
        okMsg: (ret) => fmtBatchSkip(ret, `已发 ${ret.updated || 0} 本`, '本'),
      });
      if (r === undefined) return false;
      sfx('ok');
      await loadAll(true);
      await edit(sid);
      return true;
    };
    const renderHeadActions = () => {
      const stuBooks = stuCatalog(s.campus);
      const allGot = stuBooks.length > 0 && stuBooks.every(b => (counts.get(b.id) || 0) >= 1);
      const nodes = [];
      if (canWrite && stuBooks.length) {
        if (allGot) {
          nodes.push(pill('已领齐', 'ok'));
        } else {
          nodes.push(btn('全套各发 1 本', {
            size: 'sm', variant: 'outline', iconName: 'check-check',
            onClick: async (e) => {
              const target = e && e.currentTarget;
              if (feeBlocked) {
                openGearFeeOverrideDialog({
                  studentName: s.name,
                  actionLabel: '全套教材发放',
                  onConfirm: (reason, btnEl) => doBatchAllBooks({ override_fee: true, override_reason: reason }, btnEl),
                });
                return;
              }
              await doBatchAllBooks({}, target);
            },
          }));
        }
      }
      nodes.push(btn('收起', { size: 'sm', variant: 'ghost', iconName: 'x', onClick: () => { currentSid = null; editor.replaceChildren(); editor.hidden = true; } }));
      headActions.replaceChildren(...nodes);
    };
    const renderRows = () => {
      const stuCat = catalog.filter(x => String(x.campus || '') === String(s.campus || ''));
      tbody.replaceChildren(...stuCat.map(bk => {
        const cnt = counts.get(bk.id) || 0;
        const unit = bk.unit || '本';
        const doGive = async (delta, btnEl, overrideExtra = {}) => {
          const r = await runAction(btnEl, () => api('/api/book/give', {
            student_id: sid, book_id: bk.id, delta, ...overrideExtra,
          }));
          if (r === undefined) return false;
          counts.set(bk.id, r.count);
          if (typeof r.stock === 'number') {
            bk.stock = r.stock;
            const minS = Number(bk.min_stock || 0);
            bk.low_stock = bk.stock <= 0 || (minS > 0 && bk.stock <= minS);
          }
          sfx('ok');
          renderCatalogAndStrip();
          renderRows();
          const local = allStudents.find(x => x.id === sid);
          if (local) {
            local.items[bk.id] = { ...(local.items[bk.id] || {}), count: r.count, at: new Date().toISOString(), by_name: state.me && state.me.name };
            local.total_count = catalog.reduce((a, b) => a + ((local.items[b.id] && local.items[b.id].count) || 0), 0);
            local.kinds = catalog.filter(b => local.items[b.id] && local.items[b.id].count > 0).length;
            local.latest_at = new Date().toISOString();
            local.latest_by_name = state.me && state.me.name;
            dt.refresh();
          }
          return true;
        };
        return el('tr', {},
          el('td', {},
            el('strong', {}, bk.name),
            el('span', { class: `muted-sm num ${(Number(bk.stock) || 0) <= 0 ? 'text-danger' : ''}`, style: 'margin-left:6px' }, `库存 ${bk.stock ?? 0}${unit}`)
          ),
          el('td', { class: 'num' }, pill(cnt > 0 ? `已领 ${cnt} ${unit}` : '未发', cnt > 0 ? 'ok' : 'neutral')),
          el('td', {}, canWrite ? el('div', { class: 'row gap-1', style: 'align-items:center' },
            cnt === 0 ? btn('发 1 本', {
              size: 'sm', variant: 'primary', iconName: 'plus',
              onClick: (e) => {
                const target = e && e.currentTarget;
                if (feeBlocked) {
                  openGearFeeOverrideDialog({
                    studentName: s.name,
                    actionLabel: `发放《${bk.name}》`,
                    onConfirm: (reason, btnEl) => doGive(1, btnEl, { override_fee: true, override_reason: reason }),
                  });
                  return;
                }
                doGive(1, target);
              },
            }) : null,
            cnt >= 1 ? pill(`已领 ${cnt} ${unit}`, 'ok') : null,
            cnt >= 1 ? btn('退一本', {
              size: 'sm', variant: 'outline', iconName: 'minus',
              onClick: (e) => doGive(-1, e && e.currentTarget),
            }) : null,
            cnt >= 1 ? btn('补发/改数量', {
              size: 'sm', variant: 'outline', iconName: 'rotate-ccw',
              onClick: () => openBookFixDialog({
                studentId: sid,
                studentName: s.name,
                book: bk,
                currentCount: cnt,
                onSaved: async () => { await loadAll(true); await edit(sid); },
              }),
            }) : null
          ) : el('span', { class: 'muted' }, '只读'))
        );
      }));
      renderHeadActions();
    };
    renderRows();
    const card = el('section', { class: 'panel stack-sm', style: 'border-color:var(--primary)' },
      el('div', { class: 'panel-head', style: 'margin-bottom:0' },
        el('div', { class: 'row' }, el('h2', { class: 'panel-title' }, `给 ${s.name} 发书`), pill(s.status, statusTone(s.status))),
        headActions
      ),
      feeBlocked && canWrite ? buildFeeGateBanner({
        studentName: s.name,
        actionLabel: '发放教材',
        onOverrideClick: () => openGearFeeOverrideDialog({
          studentName: s.name,
          actionLabel: '全套教材特批发放',
          onConfirm: (reason, btnEl) => doBatchAllBooks({ override_fee: true, override_reason: reason }, btnEl),
        }),
      }) : null,
      catalog.length ? el('div', { class: 'table-wrap' }, el('table', { class: 'tbl' }, el('thead', {}, el('tr', {}, el('th', {}, '教材'), el('th', {}, '数量'), el('th', {}, '操作'))), tbody)) : emptyState('book-open', '请先添加书目', '添加教材书目后即可在此给学生发书',
        canWrite ? btn('立即添加书目', { size: 'sm', iconName: 'plus', onClick: () => openCatalogBatchDialog('book', refreshAllAfterBook, { campus: s.campus || (activeCampus === '__none__' ? '' : activeCampus) }) }) : null
      )
    );
    editor.hidden = false;
    editor.replaceChildren(card);
    pageEnter(card);
    if (scroll) editor.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  async function loadAll(silent = false) {
    const my = ++seq;
    try {
      const qs = activeCampus ? `?campus=${encodeURIComponent(activeCampus)}` : '';
      const [j, cps] = await Promise.all([
        api('/api/books/overview' + qs, undefined, 'GET', { silent }),
        getCampusItems(true).catch(() => campusItems),
      ]);
      if (my !== seq) return;
      campusItems = cps || [];
      catalog = j.catalog || [];
      allStudents = j.students || [];
      if (typeof j.unassigned_count === 'number') {
        unassignedCount = j.unassigned_count;
      } else if (!activeCampus) {
        unassignedCount = catalog.filter(x => !x.campus).length;
      }
      renderCampusBar();
      buildGearClaimBar({
        host: claimBarHost,
        kind: 'book',
        catalog,
        campusItems,
        activeCampus,
        canWrite,
        onClaimed: refreshAllAfterBook,
      });
      logsPanel.syncCampusOptions(activeCampus);
      const tn = truncatedNotice(j);
      truncHost.replaceChildren(...(tn ? [tn] : []));
      renderCatalogAndStrip();
      fillSelect(bookSel, '全部书目', catalog.map(x => {
        const cp = String(x.campus || '').trim();
        return [String(x.id), !activeCampus && cp ? `${x.name}（${cp}）` : x.name];
      }));
      fillSelect(clsSel, '全部班级', j.classes || [], [['__none__', '未分班']]);
      renderPills();
      renderTable(false);
      logsPanel.syncItemOptions();
    } catch (e) { if (my === seq) toast(e.message, 'err'); }
  }

  kwInput.addEventListener('input', () => renderTable(true));
  [bookSel, stSel, sexSel, clsSel].forEach(s => s.addEventListener('change', () => renderTable(true)));
  const unsub = onDataChange(['books', 'students'], () => {
    loadAll(true);
    if (activeTab === 'logs') logsPanel.load(true);
  });
  state.cleanup = () => { unsub(); logsPanel.dispose(); };

  const quickInBtn = btn('快速入库', {
    size: 'sm', variant: 'outline', iconName: 'package-plus', disabled: true,
    onClick: () => {
      if (!catalog.length) { toast('请先新建教材书目', 'warn'); return; }
      openStockAdjustDialog({ kind: 'book', item: catalog[0], defaultMode: 'in', onSaved: refreshAllAfterBook });
    },
  });

  const nameInp = el('input', { class: 'input input-sm', placeholder: '快捷新建：输入书名（逗号/顿号可加多本）', style: 'width:260px' });
  const addSubmitBtn = btn('快加', { type: 'submit', size: 'sm', variant: 'outline', iconName: 'plus' });
  const addForm = canWrite ? el('form', {
    class: 'row gap-1',
    onsubmit: async (e) => {
      e.preventDefault();
      const names = parseCatalogNames(nameInp.value);
      if (!names.length) {
        openCatalogBatchDialog('book', refreshAllAfterBook, { campus: currentCampusParam() });
        return;
      }
      const cp = currentCampusParam();
      const r = await runAction(addSubmitBtn, () => (
        names.length === 1
          ? api('/api/books/catalog', { name: names[0], campus: cp })
          : api('/api/books/catalog', { names, campus: cp })
      ), {
        okMsg: (ret) => (names.length === 1
          ? (ret.restored ? '已恢复归档书目' : '已添加书目')
          : `已新增 ${ret.added || 0} 本书目` + (ret.skipped ? `（跳过重复 ${ret.skipped} 项）` : '')),
      });
      if (r === undefined) return;
      invalidateMetaCache('campuses');
      nameInp.value = '';
      await refreshAllAfterBook();
    },
  }, nameInp, addSubmitBtn) : null;

  const resetBtn = btn('重置', {
    size: 'sm', variant: 'ghost', className: 'btn-reset',
    onClick: () => {
      kwInput.value = '';
      bookSel.value = '';
      stSel.value = '';
      sexSel.value = '';
      clsSel.value = '';
      bkQuick = 'all';
      renderPills();
      renderTable(true);
    },
  });

  const tabSeg = segControl([
    { value: 'stock', label: '发放与库存', iconName: 'book-open' },
    { value: 'logs', label: '出入库流水', iconName: 'history' },
  ], activeTab, (v) => {
    activeTab = v;
    overviewWrap.hidden = v !== 'stock';
    logsWrap.hidden = v !== 'logs';
    if (v === 'logs') logsPanel.load(false);
  });

  overviewWrap.append(
    el('section', { class: 'panel stack-sm' },
      el('div', { class: 'row-between gap-2' },
        el('div', {},
          el('h2', { class: 'panel-title' }, '教材库存与发放进度'),
          el('p', { class: 'panel-sub' }, '实时追踪教材余量与低库存预警；支持单品入库、出库/盘点与属性编辑')
        ),
        canWrite ? el('div', { class: 'row gap-1' },
          quickInBtn,
          btn('新建 / 批量添加', { size: 'sm', iconName: 'plus', onClick: () => openCatalogBatchDialog('book', refreshAllAfterBook, { campus: currentCampusParam() }) })
        ) : null
      ),
      catWrap,
      stripWrap,
      addForm ? el('div', { class: 'row-between gap-1', style: 'padding-top:6px;border-top:1px dashed var(--border)' }, addForm, el('span', { class: 'muted-sm' }, '提示：需设初始库存或预警线请点「新建 / 批量添加」')) : null
    ),
    editor,
    el('section', { class: 'panel' },
      qpHost,
      truncHost,
      el('div', { class: 'filter-bar' }, kwInput, bookSel, stSel, sexSel, clsSel, resetBtn, densityButton(), btn('刷新', { size: 'sm', variant: 'outline', iconName: 'refresh', onClick: () => loadAll(false) }), countMeta),
      dt.el
    )
  );

  m.append(
    pageHeader('教材管理', '按校区独立管理教材库存与发放；支持预警看板、出入库盘点、改数量修正与流水撤销', [
      tabSeg,
      canExport ? btn('导出 Excel', {
        variant: 'outline', iconName: 'download',
        onClick: () => {
          const qs = activeCampus ? `?format=xlsx&campus=${encodeURIComponent(activeCampus)}` : '?format=xlsx';
          downloadFile('/api/books/overview' + qs, '教材发放明细.xlsx').catch(e => toast(e.message, 'err'));
        },
      }) : null,
    ].filter(Boolean)),
    el('div', { class: 'stack' }, campusBarHost, claimBarHost, overviewWrap, logsWrap)
  );
  await loadAll(false);
}
