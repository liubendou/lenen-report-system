// 共享物资/教材库存调整与误操作修正弹窗（零 innerHTML，零裸存储）
import { api } from './api.js';
import { el, pill, openDialog, toast, segControl, runAction } from './ui.js';

const FIX_REASONS = ['误点错人', '发错品项', '学生退还', '补录纠正', '数量核对'];
const BOOK_FIX_REASONS = ['丢书补发', '误点多发', '退回教材', '漏登记补录', '发错书目'];
const STOCK_NOTES = ['采购入库', '供应商补货', '损耗报废', '盘点校正', '退回仓库'];

function normKind(kind) {
  return (kind === 'books' || kind === 'book') ? 'book' : 'supply';
}

function quickChips(items, inputEl) {
  return el('div', { class: 'row gap-1', style: 'align-items:center' },
    el('span', { class: 'muted-sm' }, '快捷填入：'),
    ...items.map(t => el('button', {
      type: 'button',
      class: 'qp-btn',
      onclick: () => { inputEl.value = t; inputEl.dispatchEvent(new Event('input')); inputEl.focus(); },
    }, t))
  );
}

/* ---- 出入库 / 盘点调整弹窗 ---- */
export function openStockAdjustDialog({ kind, item, defaultMode = 'in', onSaved, campus }) {
  const k = normKind(kind);
  const cp = String(campus ?? item.campus ?? '').trim();
  const unit = item.unit || (k === 'book' ? '本' : '件');
  const before = Number(item.stock) || 0;
  let mode = ['in', 'out', 'set'].includes(defaultMode) ? defaultMode : 'in';

  const qtyInp = el('input', {
    type: 'number', min: mode === 'set' ? '0' : '1', max: '1000000', step: '1',
    value: mode === 'set' ? String(Math.max(0, before)) : '',
    class: 'input num',
    placeholder: mode === 'set' ? '输入盘点后的实存数量' : '输入数量（正整数）',
    'aria-label': '变动数量',
  });
  const noteInp = el('input', { class: 'input', maxlength: 120, placeholder: '可选备注（如 2026批次采购、月底盘点）' });
  const qtyLabel = el('label', {}, mode === 'set' ? `盘点后实存（${unit}）` : `调整数量（${unit}）`);
  const previewWrap = el('div', { class: 'stock-preview' });

  function calcAfter() {
    const raw = qtyInp.value.trim();
    if (raw === '') return { ok: false, after: before, delta: 0 };
    const q = Math.trunc(Number(raw));
    if (!Number.isFinite(q) || (mode === 'set' ? q < 0 : q <= 0)) return { ok: false, after: before, delta: 0 };
    if (mode === 'in') return { ok: true, after: before + q, delta: q };
    if (mode === 'out') return { ok: true, after: before - q, delta: -q };
    return { ok: true, after: q, delta: q - before };
  }

  function renderPreview() {
    const { ok, after, delta } = calcAfter();
    const deltaText = delta > 0 ? `+${delta}` : String(delta);
    const deltaCls = delta > 0 ? 'inv-delta-in' : (delta < 0 ? 'inv-delta-out' : 'muted');
    previewWrap.replaceChildren(...[
      el('div', { class: 'row-between gap-2' },
        el('div', { class: 'row gap-2' },
          el('span', { class: 'muted-sm' }, '当前库存'),
          el('strong', { class: 'num' }, `${before} ${unit}`),
          el('span', { class: 'muted' }, '→'),
          el('span', { class: 'muted-sm' }, '调整后'),
          el('strong', { class: `num ${after < 0 ? 'text-danger' : ''}` }, `${after} ${unit}`)
        ),
        ok ? el('span', { class: `num ${deltaCls}` }, `变动 ${deltaText} ${unit}`) : pill('请输入有效数量', 'neutral')
      ),
      after < 0 ? el('div', { class: 'fs-xs text-warn mt-1' }, '提示：调整后库存为负数（若系统已开启「禁止负库存」将被拦截）') : null,
    ].filter(Boolean));
  }

  const modeSeg = segControl([
    { value: 'in', label: '入库 (+)', tone: 'ok' },
    { value: 'out', label: '出库 (-)', tone: 'danger' },
    { value: 'set', label: '盘点设为 (=)', tone: 'warn' },
  ], mode, (v) => {
    mode = v;
    qtyInp.min = mode === 'set' ? '0' : '1';
    qtyInp.placeholder = mode === 'set' ? '输入盘点后的实存数量' : '输入数量（正整数）';
    qtyLabel.textContent = mode === 'set' ? `盘点后实存（${unit}）` : `调整数量（${unit}）`;
    if (mode === 'set' && qtyInp.value === '') qtyInp.value = String(Math.max(0, before));
    renderPreview();
    qtyInp.focus();
  });

  qtyInp.addEventListener('input', renderPreview);
  renderPreview();

  const res = openDialog({
    title: `库存调整：${item.name}`,
    description: `${cp ? `所属校区「${cp}」 · ` : ''}当前库存 ${before} ${unit}${item.min_stock ? ` · 预警线 ${item.min_stock} ${unit}` : ''}`,
    content: el('div', { class: 'stack-sm' },
      cp ? el('div', { class: 'row gap-1' }, el('span', { class: 'muted-sm' }, '归属校区：'), pill(cp, 'info')) : null,
      modeSeg,
      el('div', { class: 'field' }, qtyLabel, qtyInp),
      previewWrap,
      quickChips(STOCK_NOTES, noteInp),
      el('div', { class: 'field' }, el('label', {}, '出入库备注'), noteInp)
    ),
    actions: [
      { label: '取消', variant: 'outline' },
      {
        label: '确认调整库存',
        variant: 'primary',
        iconName: 'check',
        onClick: async ({ event }) => {
          const target = event && event.currentTarget;
          const raw = qtyInp.value.trim();
          const qty = Math.trunc(Number(raw));
          if (raw === '' || !Number.isFinite(qty) || (mode === 'set' ? qty < 0 : qty <= 0)) {
            toast(mode === 'set' ? '盘点数量必须为大于等于 0 的整数' : '调整数量必须为正整数', 'warn');
            qtyInp.focus();
            return false;
          }
          const r = await runAction(target, () => api('/api/inventory/adjust', {
            kind: k,
            item_id: item.id,
            mode,
            qty,
            note: noteInp.value.trim(),
          }), {
            okMsg: (ret) => ret.unchanged
              ? `库存未变化（当前 ${ret.stock ?? before} ${unit}）`
              : `库存已更新：${ret.stock_before ?? before} → ${ret.stock_after ?? ret.stock} ${unit}`,
          });
          if (r === undefined) return false;
          if (onSaved) await onSaved(r);
        },
      },
    ],
  });
  setTimeout(() => qtyInp.focus(), 30);
  return res;
}

/* ---- 单人物资误操作修改弹窗 ---- */
export function openSupplyFixDialog({ studentId, studentName, item, currentStatus = '未领', currentNote = '', onSaved, campus }) {
  const itemId = item.item_id ?? item.id;
  const cp = String(campus ?? item.campus ?? '').trim();
  const unit = item.unit || '件';
  let nextStatus = currentStatus;

  const noteInp = el('input', { class: 'input', value: currentNote || '', maxlength: 120, placeholder: '物资备注（可选）' });
  const reasonInp = el('input', { class: 'input', maxlength: 120, placeholder: '请填写修正原因（必填，留痕审计）' });
  const previewWrap = el('div', { class: 'stock-preview' });

  function renderPreview() {
    const wasOut = currentStatus === '已领';
    const willOut = nextStatus === '已领';
    let msg = '库存不变';
    let cls = 'muted';
    if (wasOut && !willOut) { msg = `库存将自动 +1 ${unit}（退回）`; cls = 'inv-delta-in'; }
    else if (!wasOut && willOut) { msg = `库存将自动 -1 ${unit}（扣减）`; cls = 'inv-delta-out'; }
    previewWrap.replaceChildren(
      el('div', { class: 'row-between gap-2' },
        el('div', { class: 'row gap-2' },
          el('span', { class: 'muted-sm' }, '状态变更'),
          pill(currentStatus, currentStatus === '已领' || currentStatus === '已还' ? 'ok' : (currentStatus === '缺' ? 'danger' : 'neutral')),
          el('span', { class: 'muted' }, '→'),
          pill(nextStatus, nextStatus === '已领' || nextStatus === '已还' ? 'ok' : (nextStatus === '缺' ? 'danger' : 'neutral'))
        ),
        el('span', { class: `num fs-xs ${cls}` }, msg)
      )
    );
  }

  const stSeg = segControl([
    { value: '已领', label: '已领', tone: 'ok' },
    { value: '未领', label: '未领' },
    { value: '缺', label: '缺', tone: 'danger' },
    { value: '已还', label: '已还', tone: 'ok' },
  ], nextStatus, (v) => { nextStatus = v; renderPreview(); });

  renderPreview();

  const res = openDialog({
    title: `误操作修正：${studentName || ''} · ${item.name}`,
    description: `${cp ? `所属校区「${cp}」 · ` : ''}修正结果与库存变更将在同一事务内完成，并写入「误操作修正」流水留痕`,
    content: el('div', { class: 'stack-sm' },
      cp ? el('div', { class: 'row gap-1' }, el('span', { class: 'muted-sm' }, '归属校区：'), pill(cp, 'info')) : null,
      el('div', { class: 'field' }, el('label', {}, '修正为目标状态'), stSeg),
      previewWrap,
      el('div', { class: 'field' }, el('label', {}, '物资备注'), noteInp),
      quickChips(FIX_REASONS, reasonInp),
      el('div', { class: 'field' }, el('label', {}, '修正原因（必填）'), reasonInp)
    ),
    actions: [
      { label: '取消', variant: 'outline' },
      {
        label: '确认修正',
        variant: 'primary',
        iconName: 'rotate-ccw',
        onClick: async ({ event }) => {
          const target = event && event.currentTarget;
          const reason = reasonInp.value.trim();
          if (!reason) { toast('请填写修正原因', 'warn'); reasonInp.focus(); return false; }
          const r = await runAction(target, () => api('/api/supply/correct', {
            student_id: Number(studentId),
            item_id: Number(itemId),
            status: nextStatus,
            note: noteInp.value.trim(),
            reason,
          }), {
            okMsg: '物资状态已修正并同步库存',
          });
          if (r === undefined) return false;
          if (onSaved) await onSaved(r);
        },
      },
    ],
  });
  setTimeout(() => reasonInp.focus(), 30);
  return res;
}

/* ---- 单人教材精确本数修正弹窗 ---- */
export function openBookFixDialog({ studentId, studentName, book, currentCount = 0, onSaved, campus }) {
  const bookId = book.book_id ?? book.id;
  const cp = String(campus ?? book.campus ?? '').trim();
  const unit = book.unit || '本';
  const cur = Math.max(0, Number(currentCount) || 0);

  const cntInp = el('input', {
    type: 'number', min: '0', max: '999', step: '1',
    value: String(cur),
    class: 'input num',
    'aria-label': '修正后实发本数',
  });
  const reasonInp = el('input', { class: 'input', maxlength: 120, placeholder: '请填写修正原因（必填，留痕审计）' });
  const previewWrap = el('div', { class: 'stock-preview' });

  function renderPreview() {
    const nxt = Math.max(0, Math.min(999, Math.trunc(Number(cntInp.value) || 0)));
    const stockDelta = -(nxt - cur);
    const msg = stockDelta > 0
      ? `库存将自动 +${stockDelta} ${unit}（退回）`
      : (stockDelta < 0 ? `库存将自动 ${stockDelta} ${unit}（扣减）` : '库存不变');
    const cls = stockDelta > 0 ? 'inv-delta-in' : (stockDelta < 0 ? 'inv-delta-out' : 'muted');
    previewWrap.replaceChildren(
      el('div', { class: 'row-between gap-2' },
        el('div', { class: 'row gap-2' },
          el('span', { class: 'muted-sm' }, '实发数量'),
          el('strong', { class: 'num' }, `${cur} ${unit}`),
          el('span', { class: 'muted' }, '→'),
          el('strong', { class: 'num' }, `${nxt} ${unit}`)
        ),
        el('span', { class: `num fs-xs ${cls}` }, msg)
      )
    );
  }
  cntInp.addEventListener('input', renderPreview);
  renderPreview();

  const res = openDialog({
    title: `改数量 / 补发修正：${studentName || ''} · ${book.name}`,
    description: `${cp ? `所属校区「${cp}」 · ` : ''}每人同书默认限发 1 本；如丢书需补发或误操作退书，请在此填原因修正，系统自动按差值调整库存并留痕`,
    content: el('div', { class: 'stack-sm' },
      cp ? el('div', { class: 'row gap-1' }, el('span', { class: 'muted-sm' }, '归属校区：'), pill(cp, 'info')) : null,
      el('div', { class: 'field' }, el('label', {}, `修正后实发数量（0–999 ${unit}）`), cntInp),
      previewWrap,
      quickChips(BOOK_FIX_REASONS, reasonInp),
      el('div', { class: 'field' }, el('label', {}, '修正原因（必填）'), reasonInp)
    ),
    actions: [
      { label: '取消', variant: 'outline' },
      {
        label: '确认修正',
        variant: 'primary',
        iconName: 'rotate-ccw',
        onClick: async ({ event }) => {
          const target = event && event.currentTarget;
          const raw = cntInp.value.trim();
          const count = Math.trunc(Number(raw));
          if (raw === '' || !Number.isFinite(count) || count < 0 || count > 999) {
            toast('实发本数须为 0–999 的整数', 'warn');
            cntInp.focus();
            return false;
          }
          const reason = reasonInp.value.trim();
          if (!reason) { toast('请填写修正原因', 'warn'); reasonInp.focus(); return false; }
          const r = await runAction(target, () => api('/api/book/set', {
            student_id: Number(studentId),
            book_id: Number(bookId),
            count,
            reason,
          }), {
            okMsg: '教材数量已修正并同步库存',
          });
          if (r === undefined) return false;
          if (onSaved) await onSaved(r);
        },
      },
    ],
  });
  setTimeout(() => { cntInp.focus(); cntInp.select(); }, 30);
  return res;
}

/* ---- 批量物资误操作修正 / 撤回弹窗 ---- */
export function openBatchSupplyFixDialog({ studentIds, catalog = [], onSaved, campus }) {
  const ids = [...new Set((studentIds || []).map(Number).filter(Boolean))];
  if (!ids.length) { toast('请先勾选学生', 'warn'); return; }
  const filterCp = (campus !== undefined && campus !== null) ? String(campus).trim() : null;
  const scopedCatalog = filterCp !== null
    ? catalog.filter(c => String(c.campus || '').trim() === filterCp)
    : catalog;
  if (!scopedCatalog.length) {
    toast(filterCp ? `「${filterCp}」暂无可修正的物资目录` : '请先添加物资目录', 'warn');
    return;
  }
  const uniqCampuses = [...new Set(scopedCatalog.map(c => String(c.campus || '').trim()).filter(Boolean))];
  const cpLabel = filterCp || (uniqCampuses.length === 1 ? uniqCampuses[0] : '');

  const itemSel = el('select', { class: 'select', 'aria-label': '选择物资范围' },
    el('option', { value: '__all__' }, `全部物资（共 ${scopedCatalog.length} 项）`),
    ...scopedCatalog.map(c => el('option', { value: String(c.id) }, `${c.name}${!cpLabel && c.campus ? ` [${c.campus}]` : ''}（库存 ${c.stock ?? 0}${c.unit || '件'}）`))
  );
  let targetStatus = '未领';
  const stSeg = segControl([
    { value: '未领', label: '撤回为未领' },
    { value: '缺', label: '改为缺', tone: 'danger' },
    { value: '已领', label: '改为已领', tone: 'ok' },
  ], targetStatus, (v) => { targetStatus = v; });

  const reasonInp = el('input', { class: 'input', maxlength: 120, placeholder: '请填写批量修正/撤回原因（必填）' });

  const res = openDialog({
    title: `批量误操作修正 / 撤回（已选 ${ids.length} 人）`,
    description: `${cpLabel ? `所属校区「${cpLabel}」 · ` : ''}按真实状态跃迁自动同步扣减或退回库存，并写入「误操作修正」流水`,
    content: el('div', { class: 'stack-sm' },
      cpLabel ? el('div', { class: 'row gap-1' }, el('span', { class: 'muted-sm' }, '归属校区：'), pill(cpLabel, 'info')) : null,
      el('div', { class: 'field' }, el('label', {}, '修正物资范围'), itemSel),
      el('div', { class: 'field' }, el('label', {}, '目标状态'), stSeg),
      quickChips(FIX_REASONS, reasonInp),
      el('div', { class: 'field' }, el('label', {}, '修正原因（必填）'), reasonInp)
    ),
    actions: [
      { label: '取消', variant: 'outline' },
      {
        label: '确认批量修正',
        variant: 'primary',
        iconName: 'rotate-ccw',
        onClick: async ({ event }) => {
          const target = event && event.currentTarget;
          const reason = reasonInp.value.trim();
          if (!reason) { toast('请填写修正原因', 'warn'); reasonInp.focus(); return false; }
          const payload = {
            student_ids: ids,
            status: targetStatus,
            reason,
          };
          if (itemSel.value === '__all__') payload.all_items = true;
          else payload.item_id = Number(itemSel.value);

          const r = await runAction(target, () => api('/api/supply/batch-set', payload), {
            okMsg: (ret) => `已完成批量修正（更新 ${ret.updated || 0} 条）`,
          });
          if (r === undefined) return false;
          if (onSaved) await onSaved(r);
        },
      },
    ],
  });
  setTimeout(() => reasonInp.focus(), 30);
  return res;
}
