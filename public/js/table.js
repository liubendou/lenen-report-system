// 超级数据视图组件：排序表头、粘性表头、密度切换、分页、多选悬浮批量条与移动端自动卡片
import { icon } from './icons.js';
import { el, btn, emptyState } from './ui.js';

let density = 'cozy'; // cozy | compact
try { density = localStorage.getItem('lenen-density') === 'compact' ? 'compact' : 'cozy'; } catch {}

export function getDensity() { return density; }
export function toggleDensity() {
  density = density === 'compact' ? 'cozy' : 'compact';
  try { localStorage.setItem('lenen-density', density); } catch {}
  document.documentElement.dataset.density = density;
  return density;
}
document.documentElement.dataset.density = density;

export function densityButton(onToggle) {
  const b = btn(density === 'compact' ? '紧凑' : '舒适', {
    size: 'sm', variant: 'ghost', iconName: 'sliders',
    title: '切换表格行高密度',
    onClick: () => {
      const next = toggleDensity();
      const span = b.querySelector('span:last-child');
      if (span) span.textContent = next === 'compact' ? '紧凑' : '舒适';
      if (onToggle) onToggle(next);
    },
  });
  return b;
}

/* 客户端表格渲染：支持排序、分页、多选悬浮条、移动端卡片 */
export function createDataTable(opts) {
  const {
    columns, // [{ key, label, sortKey?, sortVal?(row), align?, class?, render(row), cardHide? }]
    rowId = (r) => r.id,
    selectable = false,
    bulkActions = [], // [{ label, iconName?, variant?, onClick(ids, rows, clear) }]
    pageSize: initPageSize = 50,
    emptyIcon = 'info',
    emptyTitle = '暂无数据',
    emptyDesc = '',
    onRowClick = null,
    renderCard = null,
    sticky = true,
  } = opts;

  let allRows = [];
  let sortKey = opts.defaultSortKey || '';
  let sortDir = opts.defaultSortDir || 'asc'; // asc | desc
  let page = 1;
  let pageSize = initPageSize;
  const selected = new Set();

  const wrap = el('div', { class: 'dt-wrap' });
  const bodyWrap = el('div');
  const pagerWrap = el('div', { class: 'dt-pager' });
  const bulkBar = el('div', { class: 'bulk-bar', hidden: true });
  wrap.append(bodyWrap, pagerWrap, bulkBar);

  function compare(a, b, col) {
    const va = col.sortVal ? col.sortVal(a) : a[col.sortKey || col.key];
    const vb = col.sortVal ? col.sortVal(b) : b[col.sortKey || col.key];
    if (va == null && vb == null) return 0;
    if (va == null || va === '') return 1;
    if (vb == null || vb === '') return -1;
    if (typeof va === 'number' && typeof vb === 'number') return va - vb;
    return String(va).localeCompare(String(vb), 'zh-CN', { numeric: true });
  }

  function sortedRows() {
    if (!sortKey) return allRows;
    const col = columns.find(c => (c.sortKey || c.key) === sortKey && c.sortable !== false);
    if (!col) return allRows;
    const copy = allRows.slice();
    copy.sort((a, b) => sortDir === 'asc' ? compare(a, b, col) : compare(b, a, col));
    return copy;
  }

  function clearSelection() {
    selected.clear();
    updateBulkBar();
    wrap.querySelectorAll('.dt-chk').forEach(c => { c.checked = false; c.indeterminate = false; });
    wrap.querySelectorAll('tr.is-sel').forEach(tr => tr.classList.remove('is-sel'));
  }

  function updateBulkBar() {
    if (!selectable || !selected.size) {
      bulkBar.hidden = true;
      bulkBar.replaceChildren();
      return;
    }
    const ids = [...selected];
    const rows = allRows.filter(r => selected.has(rowId(r)));
    bulkBar.hidden = false;
    bulkBar.replaceChildren(
      el('div', { class: 'bulk-info' }, icon('check-check', 16), el('strong', { class: 'num' }, `已选 ${ids.length} 项`)),
      el('div', { class: 'bulk-actions' },
        ...bulkActions.map(a => btn(a.label, {
          size: 'sm',
          variant: a.variant || 'outline',
          iconName: a.iconName,
          onClick: () => a.onClick(ids, rows, clearSelection),
        })),
        btn('取消', { size: 'sm', variant: 'ghost', onClick: clearSelection })
      )
    );
  }

  function render(emptyOverride) {
    const rows = sortedRows();
    const total = rows.length;
    const pageCount = Math.max(1, Math.ceil(total / pageSize));
    if (page > pageCount) page = pageCount;
    const start = (page - 1) * pageSize;
    const slice = rows.slice(start, start + pageSize);

    // 清理已不在集合里的选中项
    const validIds = new Set(allRows.map(rowId));
    for (const id of [...selected]) if (!validIds.has(id)) selected.delete(id);

    if (!total) {
      const eo = emptyOverride || {};
      bodyWrap.replaceChildren(emptyState(
        eo.icon || emptyIcon,
        eo.title || emptyTitle,
        eo.desc !== undefined ? eo.desc : emptyDesc,
        eo.action || null
      ));
      pagerWrap.replaceChildren();
      updateBulkBar();
      return;
    }

    // 桌面表格
    let headChk = null;
    if (selectable) {
      headChk = el('input', {
        type: 'checkbox', class: 'dt-chk', 'aria-label': '全选当前页',
        onchange: () => {
          for (const r of slice) {
            const id = rowId(r);
            if (headChk.checked) selected.add(id);
            else selected.delete(id);
          }
          render();
        },
      });
      const hitN = slice.filter(r => selected.has(rowId(r))).length;
      headChk.checked = slice.length > 0 && hitN === slice.length;
      headChk.indeterminate = hitN > 0 && hitN < slice.length;
    }

    const ths = [];
    if (selectable) ths.push(el('th', { class: 'dt-col-chk' }, headChk));
    for (const col of columns) {
      const sk = col.sortKey || col.key;
      const canSort = col.sortable === true || !!col.sortKey || !!col.sortVal;
      if (canSort) {
        const active = sortKey === sk;
        const ico = active ? (sortDir === 'asc' ? 'chevron-up' : 'chevron-down') : 'arrow-up-down';
        ths.push(el('th', { class: col.align === 'right' ? 'text-right' : '' },
          el('button', {
            type: 'button',
            class: active ? 'th-sort is-active' : 'th-sort',
            onclick: () => {
              if (sortKey !== sk) { sortKey = sk; sortDir = 'asc'; }
              else if (sortDir === 'asc') sortDir = 'desc';
              else { sortKey = ''; sortDir = 'asc'; }
              page = 1;
              render();
            },
          }, el('span', {}, col.label), icon(ico, 13))
        ));
      } else {
        ths.push(el('th', { class: col.align === 'right' ? 'text-right' : '' }, col.label));
      }
    }

    const trs = slice.map(r => {
      const id = rowId(r);
      const isSel = selected.has(id);
      const tds = [];
      if (selectable) {
        const chk = el('input', {
          type: 'checkbox', class: 'dt-chk', checked: isSel, 'aria-label': `选择 ${r.name || id}`,
          onclick: (e) => e.stopPropagation(),
          onchange: () => {
            if (chk.checked) selected.add(id);
            else selected.delete(id);
            tr.classList.toggle('is-sel', chk.checked);
            if (headChk) {
              const hitN = slice.filter(x => selected.has(rowId(x))).length;
              headChk.checked = slice.length > 0 && hitN === slice.length;
              headChk.indeterminate = hitN > 0 && hitN < slice.length;
            }
            updateBulkBar();
          },
        });
        tds.push(el('td', { class: 'dt-col-chk' }, chk));
      }
      for (const col of columns) {
        const val = col.render ? col.render(r) : (r[col.key] ?? '');
        const cls = [col.class || '', col.align === 'right' ? 'text-right' : ''].filter(Boolean).join(' ');
        tds.push(el('td', { class: cls }, val));
      }
      const tr = el('tr', {
        class: [isSel ? 'is-sel' : '', onRowClick ? 'is-click' : ''].filter(Boolean).join(' '),
        onclick: onRowClick ? (e) => {
          if (e.target.closest('button,a,input,select,label')) return;
          onRowClick(r);
        } : undefined,
      }, ...tds);
      return tr;
    });

    const tableEl = el('div', { class: sticky ? 'table-wrap dt-desktop is-sticky' : 'table-wrap dt-desktop' },
      el('table', { class: 'tbl' },
        el('thead', {}, el('tr', {}, ...ths)),
        el('tbody', {}, ...trs)
      )
    );

    // 移动端卡片视图（<= 640px 自动展示）
    const cards = el('div', { class: 'dt-mobile' },
      ...slice.map(r => {
        if (renderCard) return renderCard(r);
        const visible = columns.filter(c => !c.cardHide);
        const first = visible[0];
        const rest = visible.slice(1);
        return el('article', { class: 'm-card' },
          first ? el('div', { class: 'm-card-head' }, first.render ? first.render(r) : String(r[first.key] ?? '')) : null,
          el('div', { class: 'm-card-grid' },
            ...rest.map(c => el('div', { class: 'm-card-kv' },
              el('span', { class: 'm-card-k' }, c.label),
              el('span', { class: 'm-card-v' }, c.render ? c.render(r) : String(r[c.key] ?? '—'))
            ))
          )
        );
      })
    );

    bodyWrap.replaceChildren(tableEl, cards);

    // 分页条
    const sizeSel = el('select', {
      class: 'select select-sm', 'aria-label': '每页条数',
      onchange: () => { pageSize = Number(sizeSel.value) || 50; page = 1; render(); },
    }, ...[20, 50, 100].map(n => el('option', { value: n, selected: n === pageSize }, `${n} 条/页`)));

    const selAllFiltered = selectable && total > slice.length
      ? btn(selected.size === total ? '取消全选' : `全选全部 ${total} 条`, {
          size: 'sm', variant: 'ghost',
          onClick: () => {
            if (selected.size === total) selected.clear();
            else allRows.forEach(r => selected.add(rowId(r)));
            render();
          },
        })
      : null;

    pagerWrap.replaceChildren(
      el('div', { class: 'row', style: 'gap:8px' },
        el('span', { class: 'muted num' }, `共 ${total} 条 · 第 ${page} / ${pageCount} 页`),
        selAllFiltered
      ),
      el('div', { class: 'row', style: 'gap:6px' },
        total > 20 ? sizeSel : null,
        pageCount > 1 ? btn('上一页', { size: 'sm', variant: 'outline', disabled: page <= 1, onClick: () => { page -= 1; render(); } }) : null,
        pageCount > 1 ? btn('下一页', { size: 'sm', variant: 'outline', disabled: page >= pageCount, onClick: () => { page += 1; render(); } }) : null
      )
    );
    updateBulkBar();
  }

  return {
    el: wrap,
    setRows(rows, opts2 = {}) {
      allRows = Array.isArray(rows) ? rows : [];
      if (opts2.resetPage) page = 1;
      if (opts2.clearSelection) selected.clear();
      render(opts2.empty);
    },
    getIds() { return sortedRows().map(rowId); },
    getSelectedIds() { return [...selected]; },
    clearSelection,
    refresh() { render(); },
  };
}
