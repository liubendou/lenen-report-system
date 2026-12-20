// 共享收费方案模板管理弹窗（供缴费页与系统设置页复用，单源真相 FEE_ITEMS）
import { api, getClasses, getFeePresets, invalidateMetaCache, fmtMoney } from './api.js';
import { el, btn, pill, emptyState, openDialog, askConfirm, toast, classCombo, runAction } from './ui.js';
import { FEE_ITEMS } from './fee_editor.js';

export function openFeePresetManager(onChanged) {
  const body = el('div', { class: 'stack' });
  let presets = [];
  let classes = [];

  async function render() {
    try {
      [presets, classes] = await Promise.all([
        getFeePresets(true),
        getClasses().catch(() => classes),
      ]);
    } catch (e) {
      body.replaceChildren(el('div', { class: 'text-danger' }, e.message || '加载收费方案失败'));
      return;
    }

    let editId = null;
    const nameInp = el('input', { class: 'input input-sm flex-1', placeholder: '方案名（如 2026 协议班标准）', maxlength: 40 });
    const clsBox = classCombo('', classes, '绑定班级（可选，留空通用）', 'input input-sm');
    const sortInp = el('input', { type: 'number', class: 'input input-sm num', value: '0', style: 'width:84px', 'aria-label': '排序权重' });
    const defChk = el('input', { type: 'checkbox' });
    const amtInps = Object.fromEntries(FEE_ITEMS.map(it => [
      it,
      el('input', {
        type: 'number', min: '0', step: '0.01', value: '0',
        class: 'input input-sm num', style: 'width:100px', 'aria-label': `${it}金额`,
      }),
    ]));

    const modeTitle = el('strong', { class: 'fs-xs muted' }, '新建收费方案');
    const cancelEditBtn = btn('取消编辑', {
      size: 'sm', variant: 'ghost',
      onClick: () => resetForm(),
    });
    cancelEditBtn.hidden = true;

    const saveBtn = btn('保存方案', { size: 'sm', type: 'submit', iconName: 'plus' });

    function resetForm() {
      editId = null;
      modeTitle.textContent = '新建收费方案';
      nameInp.value = '';
      clsBox.input.value = '';
      sortInp.value = '0';
      defChk.checked = false;
      FEE_ITEMS.forEach(it => { amtInps[it].value = '0'; });
      cancelEditBtn.hidden = true;
      const lbl = saveBtn.querySelector('span:last-child');
      if (lbl) lbl.textContent = '保存方案';
    }

    function fillForm(p) {
      editId = p.id;
      modeTitle.textContent = `编辑方案：${p.name}`;
      nameInp.value = p.name || '';
      clsBox.input.value = p.class_name || '';
      sortInp.value = String(p.sort_order || 0);
      defChk.checked = !!p.is_default;
      FEE_ITEMS.forEach(it => { amtInps[it].value = String((p.items && p.items[it]) ?? 0); });
      cancelEditBtn.hidden = false;
      const lbl = saveBtn.querySelector('span:last-child');
      if (lbl) lbl.textContent = '更新方案';
      nameInp.focus();
      nameInp.select();
    }

    const form = el('form', {
      class: 'stack-sm',
      style: 'padding:12px 14px;background:var(--muted);border:1px solid var(--border);border-radius:var(--radius)',
      onsubmit: async (e) => {
        e.preventDefault();
        const name = nameInp.value.trim();
        if (!name) { toast('请填写方案名称', 'warn'); nameInp.focus(); return; }
        const items = Object.fromEntries(FEE_ITEMS.map(it => [it, Number(amtInps[it].value) || 0]));
        const res = await runAction(saveBtn, () => api('/api/fee-presets/save', {
          id: editId || undefined,
          name,
          class_name: clsBox.input.value.trim(),
          sort_order: Number(sortInp.value) || 0,
          is_default: defChk.checked,
          items,
        }), {
          okMsg: editId ? '收费方案已更新' : '收费方案已创建',
        });
        if (res === undefined) return;
        invalidateMetaCache('presets');
        if (onChanged) await onChanged();
        await render();
      },
    },
      el('div', { class: 'row-between' }, modeTitle, cancelEditBtn),
      el('div', { class: 'grid-2 gap-2' },
        el('div', { class: 'field' }, el('label', {}, '方案名称'), nameInp),
        el('div', { class: 'field' }, el('label', {}, '适用班级（留空通用）'), clsBox)
      ),
      el('div', { class: 'row gap-2' }, ...FEE_ITEMS.map(it =>
        el('div', { class: 'field', style: 'gap:3px' }, el('label', { class: 'fs-xs' }, it), amtInps[it])
      )),
      el('div', { class: 'row-between gap-2' },
        el('div', { class: 'row gap-2' },
          el('label', { class: 'check-label muted-sm' }, defChk, '设为默认优先'),
          el('label', { class: 'row gap-1 muted-sm' }, '排序：', sortInp)
        ),
        saveBtn
      )
    );

    const tableSection = presets.length
      ? el('div', { class: 'table-wrap' }, el('table', { class: 'tbl' },
          el('thead', {}, el('tr', {},
            el('th', {}, '方案'), el('th', {}, '绑定班级'),
            ...FEE_ITEMS.map(it => el('th', { class: 'text-right' }, it)),
            el('th', { class: 'text-right' }, '合计'), el('th', {}, '操作')
          )),
          el('tbody', {}, presets.map(p => {
            const sum = FEE_ITEMS.reduce((a, it) => a + (Number(p.items && p.items[it]) || 0), 0);
            return el('tr', {},
              el('td', { class: 'nowrap' }, el('strong', {}, p.name), p.is_default ? el('span', { style: 'margin-left:6px' }, pill('默认', 'ok')) : null),
              el('td', { class: 'muted nowrap' }, p.class_name || '通用'),
              ...FEE_ITEMS.map(it => el('td', { class: 'num text-right nowrap' }, fmtMoney(p.items && p.items[it]))),
              el('td', { class: 'num text-right nowrap' }, el('strong', {}, fmtMoney(sum))),
              el('td', { class: 'nowrap' }, el('div', { class: 'row gap-1' },
                btn('编辑', { size: 'sm', variant: 'outline', onClick: () => fillForm(p) }),
                btn('删除', {
                  size: 'sm', variant: 'destructive-outline',
                  onClick: async (ev) => {
                    const target = ev && ev.currentTarget;
                    const ok = await askConfirm('删除收费方案？', `「${p.name}」删除后不影响已登记的缴费记录。`, { danger: true, ok: '确认删除' });
                    if (!ok) return;
                    const res = await runAction(target, () => api('/api/fee-presets/delete', { id: p.id }), {
                      okMsg: '收费方案已删除',
                    });
                    if (res === undefined) return;
                    invalidateMetaCache('presets');
                    if (onChanged) await onChanged();
                    await render();
                  },
                })
              ))
            );
          }))
        ))
      : emptyState('tag', '暂无收费方案模板', '可在上方创建常用班型收费标准（如协议班/普通班/走读班），登记缴费时一键套用。');

    body.replaceChildren(form, tableSection);
  }

  const res = openDialog({
    title: '管理收费方案模板',
    description: '登记缴费时可一键套用各项目标准金额，仍可按学生微调',
    size: 'lg',
    content: body,
    actions: [{ label: '完成', variant: 'primary' }],
  });
  render();
  return res;
}
