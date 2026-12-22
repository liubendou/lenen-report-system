// 共享物资/教材目录新建、批量维护与元数据编辑弹窗（供 supplies_books.js 与 checkin.js 复用）
import { api, getCampusItems, invalidateMetaCache } from './api.js';
import { el, btn, openDialog, toast, segControl, runAction } from './ui.js';
import { openStockAdjustDialog } from './gear_dialogs.js';

export const SUPPLY_PRESETS = ['床单被罩', '枕芯被芯', '门禁卡套', '水杯脸盆', '校服/马甲', '宿舍钥匙'];
export const BOOK_PRESETS = ['公共英语', '高等数学', '政治', '医学综合', '真题模拟卷', '讲义笔记本'];

export function parseCatalogNames(raw) {
  return [...new Set(String(raw || '').split(/[\n\r,，、;；]+/).map(x => x.trim()).filter(Boolean))];
}

/* 解析批量快填行：支持 "名称" 或 "名称 初始数量"（如 "被褥一套 100"） */
export function parseCatalogLines(raw, defaultUnit = '件') {
  const seen = new Set();
  const items = [];
  for (const line of String(raw || '').split(/[\n\r,，、;；]+/)) {
    const t = line.trim();
    if (!t) continue;
    let name = t;
    let init_stock = 0;
    const m = t.match(/^(.+?)\s+(\d+)$/);
    if (m && m[1].trim()) {
      name = m[1].trim();
      init_stock = Math.max(0, Math.min(1_000_000, Math.trunc(Number(m[2]) || 0)));
    }
    if (seen.has(name)) continue;
    seen.add(name);
    items.push({ name, unit: defaultUnit, init_stock, min_stock: 0 });
  }
  return items;
}

function fillCampusSelect(sel, campusNames, selectedVal) {
  const uniq = [...new Set((campusNames || []).map(x => String(x || '').trim()).filter(Boolean))];
  if (selectedVal && !uniq.includes(selectedVal)) uniq.unshift(selectedVal);
  const opts = [
    ...uniq.map(n => el('option', { value: n }, n)),
    el('option', { value: '' }, '未归属校区'),
  ];
  sel.replaceChildren(...opts);
  if (selectedVal !== undefined && selectedVal !== null && (selectedVal === '' || uniq.includes(selectedVal))) {
    sel.value = selectedVal;
  } else {
    sel.value = uniq.length ? uniq[0] : '';
  }
}

/* kind: 'supplies' | 'books'（兼容 'supply' | 'book'）
 * opts: { campus?: string, campuses?: string[] } */
export function openCatalogBatchDialog(kind, onSaved, opts = {}) {
  const isBook = kind === 'books' || kind === 'book';
  const defUnit = isBook ? '本' : '件';
  const title = isBook ? '添加 / 批量维护教材书目' : '添加 / 批量维护物资目录';
  const endpoint = isBook ? '/api/books/catalog' : '/api/supplies/catalog';
  const presets = isBook ? BOOK_PRESETS : SUPPLY_PRESETS;

  const initCampuses = Array.isArray(opts.campuses) ? opts.campuses : [];
  const hasExplicitCampus = opts.campus !== undefined && opts.campus !== null;
  const preferredCampus = hasExplicitCampus ? String(opts.campus).trim() : undefined;
  const campusSel = el('select', { class: 'select', 'aria-label': '归属校区' });
  fillCampusSelect(campusSel, initCampuses, preferredCampus !== undefined && preferredCampus !== '' ? preferredCampus : (preferredCampus === '' && !initCampuses.length ? '' : undefined));
  if (!initCampuses.length) {
    getCampusItems().then(list => {
      const names = (list || []).map(x => x.name).filter(Boolean);
      const keep = preferredCampus !== undefined && preferredCampus !== ''
        ? preferredCampus
        : (campusSel.value || (names.length ? names[0] : ''));
      fillCampusSelect(campusSel, names, keep);
    }).catch(() => {});
  } else if (preferredCampus === '') {
    campusSel.value = initCampuses[0];
  }

  let mode = 'single'; // single | batch
  const singleWrap = el('div', { class: 'stack-sm' });
  const batchWrap = el('div', { class: 'stack-sm', hidden: true });

  // 单品精细新建表单
  const nameInp = el('input', { class: 'input', maxlength: 40, placeholder: isBook ? '如 公共英语' : '如 床单被罩' });
  const unitInp = el('input', { class: 'input', maxlength: 10, value: defUnit, placeholder: defUnit });
  const initStockInp = el('input', { type: 'number', min: '0', max: '1000000', step: '1', value: '0', class: 'input num' });
  const minStockInp = el('input', { type: 'number', min: '0', max: '1000000', step: '1', value: '0', class: 'input num' });

  singleWrap.append(
    el('div', { class: 'row gap-1', style: 'align-items:center' },
      el('span', { class: 'muted-sm' }, '常用填入：'),
      ...presets.map(p => el('button', {
        type: 'button', class: 'qp-btn',
        onclick: () => { nameInp.value = p; nameInp.focus(); },
      }, p))
    ),
    el('div', { class: 'grid-2 gap-2' },
      el('div', { class: 'field' }, el('label', {}, isBook ? '教材名称（必填）' : '物资名称（必填）'), nameInp),
      el('div', { class: 'field' }, el('label', {}, '计量单位'), unitInp)
    ),
    el('div', { class: 'grid-2 gap-2' },
      el('div', { class: 'field' }, el('label', {}, '初始入库库存'), initStockInp, el('span', { class: 'field-hint' }, '大于 0 时自动写入「初始入库」流水')),
      el('div', { class: 'field' }, el('label', {}, '低库存预警线'), minStockInp, el('span', { class: 'field-hint' }, '库存 ≤ 预警线时卡片自动标黄提醒'))
    )
  );

  // 批量快填表单
  const ta = el('textarea', {
    class: 'textarea input',
    rows: 5,
    style: 'min-height:110px;padding:8px 10px;resize:vertical;width:100%',
    placeholder: isBook
      ? '每行一本，支持带初始数量，如：\n公共英语 120\n高等数学 100\n政治'
      : '每行一项，支持带初始数量，如：\n床单被罩 100\n门禁卡套 150\n水杯脸盆',
  });
  const addPreset = (nm) => {
    const cur = parseCatalogLines(ta.value, defUnit);
    if (!cur.some(x => x.name === nm)) {
      ta.value = ta.value.trim() ? `${ta.value.trim()}\n${nm}` : nm;
    }
    ta.focus();
  };
  batchWrap.append(
    el('div', { class: 'row gap-1', style: 'align-items:center' },
      el('span', { class: 'muted-sm' }, '快捷追加：'),
      ...presets.map(p => el('button', { type: 'button', class: 'qp-btn', onclick: () => addPreset(p) }, `+ ${p}`))
    ),
    el('div', { class: 'field' },
      el('label', {}, isBook ? '书目清单（支持「书名 数量」）' : '物资清单（支持「名称 数量」）'),
      ta,
      el('span', { class: 'field-hint' }, '多行或逗号/顿号分隔；名称后跟空格与数字会自动识别为初始入库数')
    )
  );

  const modeSeg = segControl([
    { value: 'single', label: '单品精细新建' },
    { value: 'batch', label: '批量快填' },
  ], mode, (v) => {
    mode = v;
    singleWrap.hidden = mode !== 'single';
    batchWrap.hidden = mode !== 'batch';
    setTimeout(() => (mode === 'single' ? nameInp : ta).focus(), 20);
  });

  const res = openDialog({
    title,
    description: isBook ? '可设置计量单位、初始入库数与低库存预警线，后续随时可入库/出库调整' : '可设置计量单位、初始入库数与低库存预警线，后续随时可入库/出库调整',
    content: el('div', { class: 'stack-sm' },
      el('div', { class: 'field' },
        el('label', {}, '归属校区'),
        campusSel,
        el('span', { class: 'field-hint' }, '物资/教材按校区强隔离，仅可发放给同校区学生')
      ),
      modeSeg, singleWrap, batchWrap
    ),
    actions: [
      { label: '取消', variant: 'outline' },
      {
        label: isBook ? '确认添加书目' : '确认添加物资',
        variant: 'primary',
        iconName: 'plus',
        onClick: async ({ event }) => {
          const target = event && event.currentTarget;
          const campus = campusSel.value;
          let items;
          if (mode === 'single') {
            const name = nameInp.value.trim();
            if (!name) {
              toast(isBook ? '请输入教材名称' : '请输入物资名称', 'warn');
              nameInp.focus();
              return false;
            }
            const unit = unitInp.value.trim() || defUnit;
            const init_stock = Math.max(0, Math.min(1_000_000, Math.trunc(Number(initStockInp.value) || 0)));
            const min_stock = Math.max(0, Math.min(1_000_000, Math.trunc(Number(minStockInp.value) || 0)));
            items = [{ name, unit, init_stock, min_stock, campus }];
          } else {
            const parsed = parseCatalogLines(ta.value, defUnit);
            if (!parsed.length) {
              toast(isBook ? '请输入至少一个书名' : '请输入至少一个物资名', 'warn');
              ta.focus();
              return false;
            }
            items = parsed.map(x => ({ ...x, campus }));
          }
          const r = await runAction(target, () => api(endpoint, { campus, items }), {
            okMsg: (ret) => `新增 ${ret.added || 0} 项` + (ret.restored ? `，恢复 ${ret.restored} 项` : '') + (ret.skipped ? `，跳过已存在 ${ret.skipped} 项` : ''),
          });
          if (r === undefined) return false;
          invalidateMetaCache('campuses');
          if (onSaved) await onSaved(r);
        },
      },
    ],
  });
  setTimeout(() => nameInp.focus(), 30);
  return res;
}

/* ---- 编辑已有目录元数据（名称、单位、预警线、归属校区） ----
 * opts: { campuses?: string[] } */
export function openCatalogEditDialog(kind, item, onSaved, onOpenAdjust, opts = {}) {
  const isBook = kind === 'books' || kind === 'book';
  const defUnit = isBook ? '本' : '件';
  const endpoint = isBook ? '/api/books/catalog' : '/api/supplies/catalog';

  const curCampus = String(item.campus || '').trim();
  const initCampuses = Array.isArray(opts.campuses) ? opts.campuses : [];
  const campusSel = el('select', { class: 'select', 'aria-label': '归属校区' });
  fillCampusSelect(campusSel, initCampuses, curCampus);
  if (!initCampuses.length) {
    getCampusItems().then(list => {
      const names = (list || []).map(x => x.name).filter(Boolean);
      fillCampusSelect(campusSel, names, campusSel.value !== undefined ? campusSel.value : curCampus);
    }).catch(() => {});
  }

  const nameInp = el('input', { class: 'input', maxlength: 40, value: item.name || '' });
  const unitInp = el('input', { class: 'input', maxlength: 10, value: item.unit || defUnit, placeholder: defUnit });
  const minInp = el('input', { type: 'number', min: '0', max: '1000000', step: '1', value: String(item.min_stock ?? 0), class: 'input num' });

  let dlgRef = null;
  const adjustBtn = btn('去入库 / 出库调整库存', {
    size: 'sm', variant: 'outline', iconName: 'package-plus',
    onClick: () => {
      if (dlgRef) dlgRef.close();
      if (onOpenAdjust) onOpenAdjust(item);
      else openStockAdjustDialog({ kind: isBook ? 'book' : 'supply', item, defaultMode: 'in', onSaved });
    },
  });

  dlgRef = openDialog({
    title: `编辑${isBook ? '教材' : '物资'}：${item.name}`,
    description: `${curCampus ? `当前归属「${curCampus}」 · ` : '未归属校区 · '}库存 ${item.stock ?? 0} ${item.unit || defUnit}`,
    content: el('div', { class: 'stack-sm' },
      el('div', { class: 'field' }, el('label', {}, '名称'), nameInp),
      el('div', { class: 'field' },
        el('label', {}, '归属校区'),
        campusSel,
        el('span', { class: 'field-hint' }, '已有发放记录时不可更改所属校区；历史未归属品项可在此归类')
      ),
      el('div', { class: 'grid-2 gap-2' },
        el('div', { class: 'field' }, el('label', {}, '计量单位'), unitInp),
        el('div', { class: 'field' }, el('label', {}, '低库存预警线'), minInp)
      ),
      el('div', { class: 'row-between', style: 'padding-top:4px' },
        el('span', { class: 'muted-sm' }, '此处仅修改属性，不直接改库存数量'),
        adjustBtn
      )
    ),
    actions: [
      { label: '取消', variant: 'outline' },
      {
        label: '保存修改',
        variant: 'primary',
        iconName: 'check',
        onClick: async ({ event }) => {
          const target = event && event.currentTarget;
          const name = nameInp.value.trim();
          if (!name) { toast('名称不能为空', 'warn'); nameInp.focus(); return false; }
          const r = await runAction(target, () => api(endpoint, {
            id: item.id,
            name,
            campus: campusSel.value,
            unit: unitInp.value.trim() || defUnit,
            min_stock: Math.max(0, Math.min(1_000_000, Math.trunc(Number(minInp.value) || 0))),
          }), {
            okMsg: '已保存修改',
          });
          if (r === undefined) return false;
          invalidateMetaCache('campuses');
          if (onSaved) await onSaved(r);
        },
      },
    ],
  });
  setTimeout(() => { nameInp.focus(); nameInp.select(); }, 30);
  return dlgRef;
}
