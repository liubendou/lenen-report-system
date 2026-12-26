// 复用极速费用录入组件：方案模板一键套用 + 统一方式快选 + 全单一次事务保存 + 齐备即分宿
import { api, has, fmtDT, fmtMoney } from './api.js';
import { el, btn, pill, opText, toast, runAction } from './ui.js';
import { celebrate, sfx } from './fx.js';

export const FEE_ITEMS = ['报名费', '住宿费', '书费', '学费', '押金'];
export const REQ_ITEMS = ['报名费', '住宿费', '书费', '学费'];
export const FEE_METHODS = ['微信', '支付宝', '现金', '转账', '刷卡'];

export function mountFeeEditor({ student, fees = [], fee_ok = false, dorm = null, presets = [], onSaved, onAssigned, compact = false }) {
  const canEditPaid = has('fee.edit');
  const canWrite = has('fee.record');
  const root = el('div', { class: 'stack-sm' });
  const dlId = 'fee-m-dl-' + student.id + '-' + Math.floor(Math.random() * 1e5);
  root.append(el('datalist', { id: dlId }, ...FEE_METHODS.map(x => el('option', { value: x }))));

  const controls = [];
  let unifiedMethod = '';

  const summaryEl = el('div', { class: 'row num', style: 'gap:12px;font-size:var(--text-sm)' });
  const dirtyBadge = pill('有未保存更改', 'warn');
  dirtyBadge.hidden = true;
  const quickDormWrap = el('div', { class: 'row', style: 'gap:8px' });

  function getDirtyCount() {
    let n = 0;
    for (const c of controls) {
      if (c.locked) continue;
      const amt = c.amount.value === '' ? 0 : Math.round(Math.max(0, Number(c.amount.value) || 0) * 100) / 100;
      const paid = c.paid.checked ? 1 : 0;
      const method = c.method.value.trim();
      const dirty = !c.existed
        ? (amt !== 0 || paid !== 0 || method !== '')
        : (amt !== c.orig.amount || paid !== c.orig.paid || method !== c.orig.method);
      c.tr.classList.toggle('is-dirty', dirty);
      if (dirty) n += 1;
    }
    return n;
  }

  function updateSummary() {
    const isWalkin = String((student && student.lodging) || '').trim() === '走读';
    let depSum = 0, paidSum = 0, unpaidSum = 0, paidItemCnt = 0;
    let tuitionPaid = false, lodgingPaid = isWalkin, otherArrears = false;
    for (const c of controls) {
      const amt = c.amount.value === '' ? 0 : Math.max(0, Number(c.amount.value) || 0);
      const isPaid = c.paid.checked;
      if (c.item === '押金') depSum += amt;
      if (c.item === '学费') tuitionPaid = isPaid;
      else if (c.item === '住宿费' && !isWalkin) lodgingPaid = isPaid;
      else if (c.item !== '押金' && amt > 0 && !isPaid) otherArrears = true;
      if (isPaid) { paidSum += amt; paidItemCnt += 1; }
      else if (amt > 0) unpaidSum += amt;
    }
    const coreOk = tuitionPaid && lodgingPaid && !otherArrears;
    const dirtyN = getDirtyCount();
    dirtyBadge.hidden = dirtyN === 0;
    dirtyBadge.textContent = `有 ${dirtyN} 项未保存`;
    summaryEl.replaceChildren(...[
      el('span', { class: coreOk ? 'text-ok' : 'text-warn' },
        el('strong', {}, coreOk ? (isWalkin ? '核心必缴已齐（走读免宿）' : '核心必缴（学费+住宿费）已齐') : '核心必缴未齐')
      ),
      el('span', { class: 'text-ok' }, '实缴合计：', el('strong', {}, fmtMoney(paidSum)), el('span', { class: 'muted' }, `（${paidItemCnt}项已缴）`)),
      depSum > 0 ? el('span', {}, el('span', { class: 'muted' }, '押金：'), el('strong', {}, fmtMoney(depSum))) : null,
      unpaidSum > 0 ? el('span', { class: 'text-warn' }, '待缴应收：', el('strong', {}, fmtMoney(unpaidSum))) : null,
    ].filter(Boolean));
  }

  function renderQuickDorm(nowFeeOk, curDorm) {
    quickDormWrap.replaceChildren();
    if (!nowFeeOk || curDorm || !has('dorm.assign') || ['离校办理中', '已离校'].includes(student.status)) return;
    const b = btn('立即一键秒分宿舍', {
      size: 'sm', variant: 'outline', iconName: 'sparkles',
      onClick: async () => {
        const r = await runAction(b, async () => {
          try {
            return await api('/api/dorm/quick-assign', { student_id: student.id, strategy: 'class' });
          } catch (e) {
            sfx('err');
            throw e;
          }
        });
        if (!r) return;
        sfx('ok');
        toast(`已分配宿舍：${r.dorm.building} ${r.dorm.floor}层 ${r.dorm.room}`, 'ok', { duration: 4000 });
        quickDormWrap.replaceChildren(pill(`已入住 ${r.dorm.building} ${r.dorm.room}`, 'ok'));
        if (onAssigned) onAssigned(r.dorm);
      },
    });
    quickDormWrap.append(b);
  }

  // 工具栏：收费方案模板 + 统一方式快选 + 全选已缴
  if (canWrite) {
    const matchedPreset = presets.find(p => p.class_name && p.class_name === student.class_name) || presets.find(p => p.is_default);
    const presetSel = presets.length ? el('select', {
      class: 'select select-sm', 'aria-label': '套用收费方案模板',
      onchange: () => {
        const pid = Number(presetSel.value);
        const p = presets.find(x => x.id === pid);
        if (!p) return;
        for (const c of controls) {
          if (c.locked) continue;
          const v = p.items && p.items[c.item] !== undefined ? p.items[c.item] : 0;
          c.amount.value = String(v);
        }
        updateSummary();
        toast(`已套用方案「${p.name}」（未保存，点击下方保存生效）`, 'info', { duration: 2400 });
      },
    },
      el('option', { value: '' }, '套用收费方案…'),
      ...presets.map(p => el('option', { value: p.id }, `${p.name}${p.class_name ? `（${p.class_name}）` : ''}${p.is_default ? ' · 默认' : ''}`))
    ) : null;

    const methodBtns = FEE_METHODS.map(m => el('button', {
      type: 'button', class: 'm-chip',
      onclick: () => {
        unifiedMethod = m;
        methodBtns.forEach(x => x.classList.toggle('is-on', x.textContent === m));
        for (const c of controls) {
          if (c.locked) continue;
          if (!c.method.value.trim() || c.paid.checked) c.method.value = m;
        }
        updateSummary();
      },
    }, m));

    const toolBar = el('div', { class: 'row-between', style: 'gap:8px;padding:8px 10px;background:var(--muted);border-radius:var(--radius);border:1px solid var(--border)' },
      el('div', { class: 'row', style: 'gap:6px' },
        presetSel,
        matchedPreset ? btn(`一键套用「${matchedPreset.name}」`, {
          size: 'sm', variant: 'outline', iconName: 'sparkles',
          onClick: () => {
            for (const c of controls) {
              if (c.locked) continue;
              c.amount.value = String((matchedPreset.items && matchedPreset.items[c.item]) ?? 0);
            }
            if (presetSel) presetSel.value = String(matchedPreset.id);
            updateSummary();
          },
        }) : null,
        btn('全部标为已缴', {
          size: 'sm', variant: 'outline', iconName: 'check-check',
          onClick: () => {
            for (const c of controls) {
              if (c.locked) continue;
              c.paid.checked = true;
              c.paidText.textContent = '已缴';
              if (unifiedMethod && !c.method.value.trim()) c.method.value = unifiedMethod;
            }
            updateSummary();
          },
        })
      ),
      el('div', { class: 'method-chips' }, el('span', { class: 'muted', style: 'margin-right:2px' }, '统一方式：'), ...methodBtns)
    );
    root.append(toolBar);
  }

  const tbody = el('tbody');
  for (const it of FEE_ITEMS) {
    const cur = fees.find(f => f.item === it);
    const orig = cur
      ? { amount: Math.round((Number(cur.amount) || 0) * 100) / 100, paid: cur.paid ? 1 : 0, method: String(cur.method || '').trim() }
      : { amount: 0, paid: 0, method: '' };
    const locked = !canWrite || (orig.paid === 1 && !canEditPaid);

    const amount = el('input', {
      type: 'number', min: '0', max: '100000000', step: '0.01',
      value: String(orig.amount),
      class: 'input input-sm num', style: 'width:108px',
      'aria-label': `${it}金额`, disabled: locked,
      onfocus: () => { if (amount.value === '0') amount.select(); },
    });
    const method = el('input', {
      value: orig.method, placeholder: '微信/现金…', list: dlId,
      class: 'input input-sm', style: 'width:108px',
      'aria-label': `${it}缴费方式`, disabled: !canWrite,
    });
    const paid = el('input', {
      type: 'checkbox', role: 'switch', class: 'toggle-sw',
      checked: orig.paid === 1, disabled: locked,
      'aria-label': `${it}标记已缴`,
    });
    const paidText = el('span', { class: 'muted', style: 'min-width:30px' }, orig.paid === 1 ? '已缴' : '未缴');
    paid.addEventListener('change', () => {
      paidText.textContent = paid.checked ? '已缴' : '未缴';
      if (paid.checked && unifiedMethod && !method.value.trim()) method.value = unifiedMethod;
      updateSummary();
    });
    amount.addEventListener('input', updateSummary);
    method.addEventListener('input', updateSummary);

    const isWalkinRow = String((student && student.lodging) || '').trim() === '走读';
    const itemTag = it === '学费'
      ? '（必缴）'
      : (it === '住宿费'
          ? (isWalkinRow ? '（走读免缴）' : '（住宿必缴）')
          : '（按需/可选）');
    const tr = el('tr', {},
      el('td', { class: 'nowrap' }, el('strong', {}, it), el('span', { class: 'muted fs-xs' }, itemTag)),
      el('td', {}, amount),
      el('td', {}, method),
      el('td', {}, el('label', { class: 'row', style: 'gap:7px;cursor:pointer;flex-wrap:nowrap' }, paid, paidText)),
      compact ? null : el('td', { class: 'num muted nowrap' }, cur && cur.at ? fmtDT(cur.at).slice(5, 16) : '未登记'),
      compact ? null : el('td', { class: 'muted nowrap' }, cur && cur.at ? opText(cur) : (locked && orig.paid ? '需改额权限' : '—'))
    );
    tbody.append(tr);
    controls.push({ item: it, amount, method, paid, paidText, tr, orig, existed: !!cur, locked });
  }

  root.append(el('div', { class: 'table-wrap' }, el('table', { class: 'tbl' },
    el('thead', {}, el('tr', {},
      el('th', {}, '项目'), el('th', {}, '金额（元）'), el('th', {}, '方式'), el('th', {}, '已缴'),
      compact ? null : el('th', {}, '最近登记'), compact ? null : el('th', {}, '经办人')
    )),
    tbody
  )));

  async function saveAll() {
    if (!canWrite) return;
    const payload = controls
      .filter(c => !c.locked || (c.existed && c.orig.paid === 1 && c.method.value.trim() !== c.orig.method))
      .map(c => ({
        item: c.item,
        amount: c.amount.value === '' ? 0 : Number(c.amount.value),
        paid: c.paid.checked,
        method: c.method.value.trim(),
      }));
    if (!payload.length) { toast('没有可修改的项目', 'info'); return; }
    const r = await runAction(saveBtn, async () => {
      try {
        return await api('/api/fees/batch-set', { student_id: student.id, items: payload });
      } catch (e) {
        sfx('err');
        throw e;
      }
    });
    if (!r) return;
    sfx('ok');
    if (!fee_ok && r.fee_ok) {
      celebrate();
      toast('四项必缴费用已全部齐备，可立即分配宿舍！', 'ok', { duration: 4200 });
    } else {
      toast(r.updated > 0 ? `已保存 ${r.updated} 项费用变更` : '费用无变动，无需保存', 'ok');
    }
    // 更新本地快照，避免重绘闪跳
    for (const c of controls) {
      if (c.locked) continue;
      c.orig = {
        amount: c.amount.value === '' ? 0 : Math.round(Math.max(0, Number(c.amount.value) || 0) * 100) / 100,
        paid: c.paid.checked ? 1 : 0,
        method: c.method.value.trim(),
      };
      c.existed = true;
      c.tr.classList.remove('is-dirty');
    }
    fee_ok = !!r.fee_ok;
    updateSummary();
    renderQuickDorm(fee_ok, dorm);
    if (onSaved) onSaved(r);
  }

  root.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); saveAll(); }
  });

  const saveBtn = canWrite ? btn('一键保存全部更改', { iconName: 'check', onClick: saveAll }) : null;

  root.append(el('div', { class: 'row-between', style: 'padding-top:6px;border-top:1px solid var(--border);gap:10px' },
    el('div', { class: 'row', style: 'gap:8px' }, summaryEl, dirtyBadge),
    el('div', { class: 'row', style: 'gap:8px' }, quickDormWrap, saveBtn)
  ));

  if (canWrite && !canEditPaid) {
    root.append(el('p', { class: 'field-hint', style: 'margin:0' }, '注：已登记为「已缴」的项目如需改额或撤回，需具备「修改缴费金额」权限。支持 Ctrl+Enter 快速保存。'));
  }

  updateSummary();
  renderQuickDorm(fee_ok, dorm);
  root.isDirty = () => getDirtyCount() > 0;
  root.saveAll = saveAll;
  return root;
}
