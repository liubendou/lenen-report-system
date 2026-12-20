// 共享物资/教材目录批量维护弹窗（供 supplies_books.js 与 checkin.js 复用）
import { api } from './api.js';
import { el, openDialog, toast, runAction } from './ui.js';

export const SUPPLY_PRESETS = ['床单被罩', '枕芯被芯', '门禁卡套', '水杯脸盆', '校服/马甲', '宿舍钥匙'];
export const BOOK_PRESETS = ['公共英语', '高等数学', '政治', '医学综合', '真题模拟卷', '讲义笔记本'];

export function parseCatalogNames(raw) {
  return [...new Set(String(raw || '').split(/[\n\r,，、;；]+/).map(x => x.trim()).filter(Boolean))];
}

/* kind: 'supplies' | 'books'（兼容 'supply' | 'book'） */
export function openCatalogBatchDialog(kind, onSaved) {
  const isBook = kind === 'books' || kind === 'book';
  const title = isBook ? '添加 / 批量维护教材书目' : '添加 / 批量维护物资目录';
  const endpoint = isBook ? '/api/books/catalog' : '/api/supplies/catalog';
  const presets = isBook ? BOOK_PRESETS : SUPPLY_PRESETS;

  const ta = el('textarea', {
    class: 'textarea input',
    rows: 4,
    style: 'min-height:96px;padding:8px 10px;resize:vertical;width:100%',
    placeholder: isBook
      ? '输入书名，支持一次添加多本（每行一本，或用逗号/顿号分隔）\n例如：\n公共英语\n高等数学'
      : '输入物资名称，支持一次添加多项（每行一项，或用逗号/顿号分隔）\n例如：\n床单被罩\n门禁卡套',
  });

  const addPreset = (nm) => {
    const cur = parseCatalogNames(ta.value);
    if (!cur.includes(nm)) {
      ta.value = cur.length ? `${cur.join('\n')}\n${nm}` : nm;
    }
    ta.focus();
  };

  const res = openDialog({
    title,
    description: '可点击下方常用项快速填入，或直接手动输入多行后一键保存',
    content: el('div', { class: 'stack-sm' },
      el('div', { class: 'row gap-1', style: 'align-items:center' },
        el('span', { class: 'muted-sm' }, '常用快捷填入：'),
        ...presets.map(p => el('button', { type: 'button', class: 'qp-btn', onclick: () => addPreset(p) }, `+ ${p}`))
      ),
      el('div', { class: 'field' }, el('label', {}, isBook ? '书目名称列表' : '物资名称列表'), ta)
    ),
    actions: [
      { label: '取消', variant: 'outline' },
      {
        label: isBook ? '确认添加书目' : '确认添加物资',
        variant: 'primary',
        iconName: 'plus',
        onClick: async ({ event }) => {
          const names = parseCatalogNames(ta.value);
          if (!names.length) {
            toast(isBook ? '请输入至少一个书名' : '请输入至少一个物资名', 'warn');
            ta.focus();
            return false;
          }
          const r = await runAction(event && event.currentTarget, () => api(endpoint, { names }), {
            okMsg: (ret) => `新增 ${ret.added || 0} 项` + (ret.restored ? `，恢复 ${ret.restored} 项` : '') + (ret.skipped ? `，跳过已存在 ${ret.skipped} 项` : ''),
          });
          if (r === undefined) return false;
          if (onSaved) await onSaved(r);
        },
      },
    ],
  });
  setTimeout(() => ta.focus(), 30);
  return res;
}
