// 物资登记与教材发书（汇总条 + 三态分段按钮 + 整单保存 + 全套一键 + 勾选批量 + 乐观更新）
import { api, state, has, fmtDT, statusTone, downloadFile, onDataChange } from '../api.js';
import { icon } from '../icons.js';
import {
  el, btn, pill, pageHeader, emptyState, askConfirm, openDialog, toast,
  STUDENT_STATUSES, fillSelect, opText, matchKw, segControl, quickPillsBar, runAction, truncatedNotice,
} from '../ui.js';
import { createDataTable, densityButton } from '../table.js';
import { autoList, pageEnter, sfx } from '../fx.js';
import { parseCatalogNames, openCatalogBatchDialog } from '../catalog_dialog.js';

export async function supplies(m) {
  const canWrite = has('supply.record');
  const canExport = has('report.export');
  const catWrap = el('div');
  const stripWrap = el('div', { class: 'stat-strip' });
  const editor = el('div', { hidden: true });
  const qpHost = el('div');
  const truncHost = el('div');
  const countMeta = el('span', { class: 'filter-meta num' }, '');

  const kwInput = el('input', { type: 'search', class: 'input input-sm filter-kw', placeholder: '搜索姓名、手机、班级或经办人…' });
  const itemSel = el('select', { class: 'select select-sm' }, el('option', { value: '' }, '全部物资项'));
  const stSel = el('select', { class: 'select select-sm' }, el('option', { value: '' }, '全部状态'), ...STUDENT_STATUSES.map(s => el('option', { value: s }, s)));
  const sexSel = el('select', { class: 'select select-sm' }, el('option', { value: '' }, '全部性别'), el('option', { value: '男' }, '男'), el('option', { value: '女' }, '女'));
  const clsSel = el('select', { class: 'select select-sm' }, el('option', { value: '' }, '全部班级'));

  let catalog = [];
  let allStudents = [];
  let supQuick = 'all';
  let currentSid = null;
  let seq = 0;

  async function batchApply(ids, mode, clear) {
    if (mode === 'all') {
      const r = await runAction(null, () => api('/api/supply/batch-set', {
        student_ids: ids, all_items: true, status: '已领',
      }), {
        okMsg: (ret) => `已为 ${ids.length} 人批量领齐全部物资（更新 ${ret.updated} 条）`,
      });
      if (r === undefined) return;
      sfx('ok');
      clear();
      loadAll(true);
      return;
    }
    if (!catalog.length) { toast('请先添加物资目录', 'warn'); return; }
    const iSel = el('select', { class: 'select' }, ...catalog.map(c => el('option', { value: c.id }, c.name)));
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
            const r = await runAction(event && event.currentTarget, () => api('/api/supply/batch-set', {
              student_ids: ids, item_id: Number(iSel.value), status: sSel.value,
            }), {
              okMsg: (ret) => `已更新 ${ret.updated} 条`,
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
              const r = await runAction(e && e.currentTarget, () => api('/api/supply/batch-set', {
                student_ids: [s.id], all_items: true, status: '已领',
              }), { okMsg: `${s.name} 全套已领` });
              if (r === undefined) return;
              sfx('ok');
              loadAll(true);
            },
          }) : null
        ),
      },
    ],
    emptyIcon: 'package',
    emptyTitle: '没有匹配的物资记录',
  });

  function renderCatalogAndStrip() {
    const chips = el('div', { class: 'chip-list' }, ...catalog.map(item => el('span', { class: 'chip' },
      el('span', {}, item.name),
      canWrite ? el('button', {
        type: 'button', class: 'chip-del', 'aria-label': `删除物资 ${item.name}`,
        onclick: async (e) => {
          const target = e && e.currentTarget;
          if (!(await askConfirm('移除该物资项？', `将移除「${item.name}」（有记录会自动归档保护离校流程）。`, { danger: true }))) return;
          const r = await runAction(target, () => api('/api/supplies/catalog', { delete_id: item.id }), {
            okMsg: (ret) => (ret.archived ? '已有历史记录，已安全归档' : '已移除'),
          });
          if (r === undefined) return;
          await loadAll(true);
          if (currentSid) edit(currentSid);
        },
      }, icon('x', 13)) : null
    )));
    autoList(chips, 160);
    catWrap.replaceChildren(catalog.length ? chips : el('div', { class: 'row gap-2' },
      el('span', { class: 'muted' }, '暂未维护物资目录，请先添加物资项后再给学生登记。'),
      canWrite ? btn('立即添加物资', { size: 'sm', iconName: 'plus', onClick: () => openCatalogBatchDialog('supply', () => loadAll(true)) }) : null
    ));
    stripWrap.replaceChildren(...catalog.map(it => {
      const tot = Math.max(1, (it.got || 0) + (it.lack || 0) + (it.unissued || 0));
      const pct = Math.round(((it.got || 0) / tot) * 100);
      return el('div', { class: 'stat-tile' },
        el('div', { class: 'row-between' }, el('strong', { style: 'font-size:var(--text-sm)' }, it.name), el('span', { class: 'muted num' }, `${pct}%`)),
        el('div', { class: 'bar-track' }, el('div', { class: 'bar-fill', style: `width:${pct}%` })),
        el('div', { class: 'muted-sm num' }, `已领 ${it.got || 0} · 缺 ${it.lack || 0} · 未领 ${it.unissued || 0}`)
      );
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
    const draft = [];

    const rows = catalog.map(it => {
      const rec = (j.records || []).find(r => r.item_id === it.id) || { status: '未领', note: '', at: '', by: '', by_name: '' };
      if (rec.status === '已还') {
        return el('tr', {}, el('td', {}, it.name), el('td', {}, pill('已还', 'ok')), el('td', { class: 'muted' }, rec.note || ''), el('td', { class: 'muted nowrap' }, opText(rec)));
      }
      let curSt = rec.status;
      const seg = segControl([
        { value: '已领', label: '已领', tone: 'ok', disabled: !canWrite },
        { value: '未领', label: '未领', disabled: !canWrite },
        { value: '缺', label: '缺', tone: 'danger', disabled: !canWrite },
      ], curSt, v => { curSt = v; }, 'seg-sm');
      const note = el('input', { class: 'input input-sm', value: rec.note || '', placeholder: '缺什么可写明', disabled: !canWrite });
      draft.push({ get: () => ({ item_id: it.id, status: curSt, note: note.value.trim() }), setGot: () => { curSt = '已领'; seg.setValue('已领'); } });
      return el('tr', {}, el('td', {}, el('strong', {}, it.name)), el('td', {}, seg), el('td', {}, note), el('td', { class: 'muted nowrap' }, rec.at ? opText(rec) : '—'));
    });

    const card = el('section', { class: 'panel stack-sm', style: 'border-color:var(--primary)' },
      el('div', { class: 'panel-head', style: 'margin-bottom:0' },
        el('div', { class: 'row' }, el('h2', { class: 'panel-title' }, `${s.name}（${s.class_name || '未分班'}）的物资`), pill(s.status, statusTone(s.status))),
        el('div', { class: 'row gap-1' },
          canWrite && draft.length ? btn('全套选已领', { size: 'sm', variant: 'outline', onClick: () => draft.forEach(d => d.setGot()) }) : null,
          canWrite && draft.length ? btn('一键保存全部', {
            size: 'sm', iconName: 'check',
            onClick: async (e) => {
              const r = await runAction(e && e.currentTarget, () => api('/api/supply/batch-set', {
                student_id: sid, items: draft.map(d => d.get()),
              }), {
                okMsg: (ret) => (ret.updated ? `已保存 ${ret.updated} 项` : '无变动'),
              });
              if (r === undefined) return;
              sfx('ok');
              loadAll(true);
            },
          }) : null,
          btn('收起', { size: 'sm', variant: 'ghost', iconName: 'x', onClick: () => { currentSid = null; editor.replaceChildren(); editor.hidden = true; } })
        )
      ),
      rows.length ? el('div', { class: 'table-wrap' }, el('table', { class: 'tbl' },
        el('thead', {}, el('tr', {}, el('th', {}, '物资'), el('th', {}, '状态'), el('th', {}, '备注'), el('th', {}, '经办人'))),
        el('tbody', {}, rows)
      )) : emptyState('package', '请先添加物资目录', '添加物资项后即可在此为该学生勾选领取状态',
        canWrite ? btn('立即添加物资', { size: 'sm', iconName: 'plus', onClick: () => openCatalogBatchDialog('supply', async () => { await loadAll(true); if (currentSid) edit(currentSid); }) }) : null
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
      const j = await api('/api/supplies/overview', undefined, 'GET', { silent });
      if (my !== seq) return;
      catalog = j.catalog || [];
      allStudents = j.students || [];
      const tn = truncatedNotice(j);
      truncHost.replaceChildren(...(tn ? [tn] : []));
      renderCatalogAndStrip();
      fillSelect(itemSel, '全部物资项', catalog.map(x => [String(x.id), x.name]));
      fillSelect(clsSel, '全部班级', j.classes || [], [['__none__', '未分班']]);
      renderPills();
      renderTable(false);
    } catch (e) { if (my === seq) toast(e.message, 'err'); }
  }

  kwInput.addEventListener('input', () => renderTable(true));
  [itemSel, stSel, sexSel, clsSel].forEach(s => s.addEventListener('change', () => renderTable(true)));
  const unsub = onDataChange(['supplies', 'students'], () => loadAll(true));
  state.cleanup = () => unsub();

  const nameInp = el('input', { class: 'input input-sm', placeholder: '输入物资名（逗号/顿号可一次加多个）', style: 'width:260px' });
  const addSubmitBtn = btn('添加物资', { type: 'submit', size: 'sm', iconName: 'plus' });
  const addForm = canWrite ? el('form', {
    class: 'row gap-1',
    onsubmit: async (e) => {
      e.preventDefault();
      const names = parseCatalogNames(nameInp.value);
      if (!names.length) {
        openCatalogBatchDialog('supply', async () => { await loadAll(true); if (currentSid) edit(currentSid); });
        return;
      }
      const r = await runAction(addSubmitBtn, () => (
        names.length === 1
          ? api('/api/supplies/catalog', { name: names[0] })
          : api('/api/supplies/catalog', { names })
      ), {
        okMsg: (ret) => (names.length === 1
          ? (ret.restored ? '已恢复归档物资' : '已添加物资')
          : `已新增 ${ret.added || 0} 项物资` + (ret.skipped ? `（跳过重复 ${ret.skipped} 项）` : '')),
      });
      if (r === undefined) return;
      nameInp.value = '';
      await loadAll(true);
      if (currentSid) edit(currentSid);
    },
  },
    nameInp,
    addSubmitBtn,
    btn('批量维护', { size: 'sm', variant: 'outline', onClick: () => openCatalogBatchDialog('supply', async () => { await loadAll(true); if (currentSid) edit(currentSid); }) })
  ) : null;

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

  m.append(
    pageHeader('物资登记', '支持三态一键切换、整单一次保存与勾选批量领齐；离校时仅要求收回「已领」物资', [
      canExport ? btn('导出 Excel', { variant: 'outline', iconName: 'download', onClick: () => downloadFile('/api/supplies/overview?format=xlsx', '物资领取明细.xlsx').catch(e => toast(e.message, 'err')) }) : null,
    ].filter(Boolean)),
    el('div', { class: 'stack' },
      el('section', { class: 'panel stack-sm' }, el('div', { class: 'row-between' }, el('h2', { class: 'panel-title' }, '物资目录与发放进度'), addForm), catWrap, stripWrap),
      editor,
      el('section', { class: 'panel' },
        qpHost,
        truncHost,
        el('div', { class: 'filter-bar' }, kwInput, itemSel, stSel, sexSel, clsSel, resetBtn, densityButton(), btn('刷新', { size: 'sm', variant: 'outline', iconName: 'refresh', onClick: () => loadAll(false) }), countMeta),
        dt.el
      )
    )
  );
  await loadAll(false);
}

export async function books(m) {
  const canWrite = has('book.give');
  const canExport = has('report.export');
  const catWrap = el('div');
  const stripWrap = el('div', { class: 'stat-strip' });
  const editor = el('div', { hidden: true });
  const qpHost = el('div');
  const truncHost = el('div');
  const countMeta = el('span', { class: 'filter-meta num' }, '');

  const kwInput = el('input', { type: 'search', class: 'input input-sm filter-kw', placeholder: '搜索姓名、手机、班级、书名或经办人…' });
  const bookSel = el('select', { class: 'select select-sm' }, el('option', { value: '' }, '全部书目'));
  const stSel = el('select', { class: 'select select-sm' }, el('option', { value: '' }, '全部状态'), ...STUDENT_STATUSES.map(s => el('option', { value: s }, s)));
  const sexSel = el('select', { class: 'select select-sm' }, el('option', { value: '' }, '全部性别'), el('option', { value: '男' }, '男'), el('option', { value: '女' }, '女'));
  const clsSel = el('select', { class: 'select select-sm' }, el('option', { value: '' }, '全部班级'));

  let catalog = [];
  let allStudents = [];
  let bkQuick = 'all';
  let seq = 0;

  async function batchGive(ids, mode, clear) {
    if (mode === 'all') {
      const r = await runAction(null, () => api('/api/book/batch-give', {
        student_ids: ids, all_books: true, delta: 1,
      }), {
        okMsg: (ret) => `已为 ${ids.length} 人批量发放全套教材（${ret.updated} 本）`,
      });
      if (r === undefined) return;
      sfx('ok');
      clear();
      loadAll(true);
      return;
    }
    if (!catalog.length) { toast('请先维护书目', 'warn'); return; }
    const bSel = el('select', { class: 'select' }, ...catalog.map(c => el('option', { value: c.id }, c.name)));
    openDialog({
      title: `批量发书（${ids.length} 人）`,
      content: el('div', { class: 'field' }, el('label', {}, '选择教材（每人 +1 本）'), bSel),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '确认发放',
          variant: 'primary',
          onClick: async ({ event }) => {
            const r = await runAction(event && event.currentTarget, () => api('/api/book/batch-give', {
              student_ids: ids, book_id: Number(bSel.value), delta: 1,
            }), {
              okMsg: (ret) => `已发放 ${ret.updated} 本`,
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
      { label: '批量全套各发 1 本', iconName: 'check-check', variant: 'primary', onClick: (ids, _, clr) => batchGive(ids, 'all', clr) },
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
        render: s => el('div', { class: 'row', style: 'gap:4px' },
          btn(canWrite ? '发书' : '查看', { size: 'sm', variant: 'outline', onClick: () => edit(s.id, true) }),
          canWrite && catalog.length ? btn('全套+1', {
            size: 'sm',
            onClick: async (e) => {
              const r = await runAction(e && e.currentTarget, () => api('/api/book/batch-give', {
                student_ids: [s.id], all_books: true, delta: 1,
              }), { okMsg: `${s.name} 全套各发 1 本` });
              if (r === undefined) return;
              sfx('ok');
              loadAll(true);
            },
          }) : null
        ),
      },
    ],
    emptyIcon: 'book-open',
    emptyTitle: '没有匹配的发书记录',
  });

  function renderCatalogAndStrip() {
    const chips = el('div', { class: 'chip-list' }, ...catalog.map(bk => el('span', { class: 'chip' },
      el('span', {}, bk.name),
      canWrite ? el('button', {
        type: 'button', class: 'chip-del', 'aria-label': `删除书目 ${bk.name}`,
        onclick: async (e) => {
          const target = e && e.currentTarget;
          if (!(await askConfirm('移除该书目？', `「${bk.name}」（有记录会自动归档）。`, { danger: true }))) return;
          const r = await runAction(target, () => api('/api/books/catalog', { delete_id: bk.id }), {
            okMsg: (ret) => (ret.archived ? '已有记录，已归档' : '已移除'),
          });
          if (r === undefined) return;
          loadAll(true);
        },
      }, icon('x', 13)) : null
    )));
    autoList(chips, 160);
    catWrap.replaceChildren(catalog.length ? chips : el('div', { class: 'row gap-2' },
      el('span', { class: 'muted' }, '暂未维护教材书目，请先添加书目后再给学生发书。'),
      canWrite ? btn('立即添加书目', { size: 'sm', iconName: 'plus', onClick: () => openCatalogBatchDialog('book', () => loadAll(true)) }) : null
    ));
    stripWrap.replaceChildren(...catalog.map(bk => el('div', { class: 'stat-tile' },
      el('strong', { style: 'font-size:var(--text-sm)' }, bk.name),
      el('div', { class: 'num', style: 'font-size:1.15rem;font-weight:700' }, `${bk.total_count || 0} 本`),
      el('div', { class: 'muted-sm num' }, `已领 ${bk.student_count || 0} 人`)
    )));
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
    let j, det;
    try {
      [j, det] = await Promise.all([api('/api/book/list', { student_id: sid }), api('/api/student/detail', { id: sid })]);
    } catch (e) {
      toast((e && e.message) || '加载学生发书记录失败', 'err');
      return;
    }
    const s = det.student;
    const counts = new Map((j.records || []).map(r => [r.book_id, r.count]));
    const tbody = el('tbody');
    const renderRows = () => {
      tbody.replaceChildren(...catalog.map(bk => {
        const cnt = counts.get(bk.id) || 0;
        const doGive = async (delta, btnEl) => {
          const r = await runAction(btnEl, () => api('/api/book/give', {
            student_id: sid, book_id: bk.id, delta,
          }));
          if (r === undefined) return;
          counts.set(bk.id, r.count);
          sfx('ok');
          renderRows();
          // 局部更新内存行，避免整表闪跳
          const local = allStudents.find(x => x.id === sid);
          if (local) {
            local.items[bk.id] = { ...(local.items[bk.id] || {}), count: r.count, at: new Date().toISOString(), by_name: state.me && state.me.name };
            local.total_count = catalog.reduce((a, b) => a + ((local.items[b.id] && local.items[b.id].count) || 0), 0);
            local.kinds = catalog.filter(b => local.items[b.id] && local.items[b.id].count > 0).length;
            local.latest_at = new Date().toISOString();
            local.latest_by_name = state.me && state.me.name;
            dt.refresh();
          }
        };
        return el('tr', {},
          el('td', {}, el('strong', {}, bk.name)),
          el('td', { class: 'num' }, pill(cnt > 0 ? `已发 ${cnt} 本` : '未发', cnt > 0 ? 'ok' : 'neutral')),
          el('td', {}, canWrite ? el('div', { class: 'row gap-1' },
            btn('发一本', { size: 'sm', iconName: 'plus', onClick: (e) => doGive(1, e && e.currentTarget) }),
            cnt > 0 ? btn('退一本', { size: 'sm', variant: 'outline', iconName: 'minus', onClick: (e) => doGive(-1, e && e.currentTarget) }) : null
          ) : el('span', { class: 'muted' }, '只读'))
        );
      }));
    };
    renderRows();
    const card = el('section', { class: 'panel stack-sm', style: 'border-color:var(--primary)' },
      el('div', { class: 'panel-head', style: 'margin-bottom:0' },
        el('div', { class: 'row' }, el('h2', { class: 'panel-title' }, `给 ${s.name} 发书`), pill(s.status, statusTone(s.status))),
        el('div', { class: 'row gap-1' },
          canWrite && catalog.length ? btn('全套各发 1 本', {
            size: 'sm', variant: 'outline', iconName: 'check-check',
            onClick: async (e) => {
              const r = await runAction(e && e.currentTarget, () => api('/api/book/batch-give', {
                student_ids: [sid], all_books: true, delta: 1,
              }), { okMsg: '全套各发 1 本完成' });
              if (r === undefined) return;
              catalog.forEach(bk => counts.set(bk.id, (counts.get(bk.id) || 0) + 1));
              sfx('ok');
              renderRows();
              loadAll(true);
            },
          }) : null,
          btn('收起', { size: 'sm', variant: 'ghost', iconName: 'x', onClick: () => { editor.replaceChildren(); editor.hidden = true; } })
        )
      ),
      catalog.length ? el('div', { class: 'table-wrap' }, el('table', { class: 'tbl' }, el('thead', {}, el('tr', {}, el('th', {}, '教材'), el('th', {}, '数量'), el('th', {}, '操作'))), tbody)) : emptyState('book-open', '请先添加书目', '添加教材书目后即可在此给学生发书',
        canWrite ? btn('立即添加书目', { size: 'sm', iconName: 'plus', onClick: () => openCatalogBatchDialog('book', async () => { await loadAll(true); edit(sid); }) }) : null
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
      const j = await api('/api/books/overview', undefined, 'GET', { silent });
      if (my !== seq) return;
      catalog = j.catalog || [];
      allStudents = j.students || [];
      const tn = truncatedNotice(j);
      truncHost.replaceChildren(...(tn ? [tn] : []));
      renderCatalogAndStrip();
      fillSelect(bookSel, '全部书目', catalog.map(x => [String(x.id), x.name]));
      fillSelect(clsSel, '全部班级', j.classes || [], [['__none__', '未分班']]);
      renderPills();
      renderTable(false);
    } catch (e) { if (my === seq) toast(e.message, 'err'); }
  }

  kwInput.addEventListener('input', () => renderTable(true));
  [bookSel, stSel, sexSel, clsSel].forEach(s => s.addEventListener('change', () => renderTable(true)));
  const unsub = onDataChange(['books', 'students'], () => loadAll(true));
  state.cleanup = () => unsub();

  const nameInp = el('input', { class: 'input input-sm', placeholder: '输入书名（逗号/顿号可一次加多本）', style: 'width:260px' });
  const addSubmitBtn = btn('添加书目', { type: 'submit', size: 'sm', iconName: 'plus' });
  const addForm = canWrite ? el('form', {
    class: 'row gap-1',
    onsubmit: async (e) => {
      e.preventDefault();
      const names = parseCatalogNames(nameInp.value);
      if (!names.length) {
        openCatalogBatchDialog('book', () => loadAll(true));
        return;
      }
      const r = await runAction(addSubmitBtn, () => (
        names.length === 1
          ? api('/api/books/catalog', { name: names[0] })
          : api('/api/books/catalog', { names })
      ), {
        okMsg: (ret) => (names.length === 1
          ? (ret.restored ? '已恢复归档书目' : '已添加书目')
          : `已新增 ${ret.added || 0} 本书目` + (ret.skipped ? `（跳过重复 ${ret.skipped} 项）` : '')),
      });
      if (r === undefined) return;
      nameInp.value = '';
      loadAll(true);
    },
  },
    nameInp,
    addSubmitBtn,
    btn('批量维护', { size: 'sm', variant: 'outline', onClick: () => openCatalogBatchDialog('book', () => loadAll(true)) })
  ) : null;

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

  m.append(
    pageHeader('教材发书', '支持发一本即时局部更新（不闪跳）、全套一键各发 1 本与勾选批量发书', [
      canExport ? btn('导出 Excel', { variant: 'outline', iconName: 'download', onClick: () => downloadFile('/api/books/overview?format=xlsx', '教材发放明细.xlsx').catch(e => toast(e.message, 'err')) }) : null,
    ].filter(Boolean)),
    el('div', { class: 'stack' },
      el('section', { class: 'panel stack-sm' }, el('div', { class: 'row-between' }, el('h2', { class: 'panel-title' }, '教材书目与发放统计'), addForm), catWrap, stripWrap),
      editor,
      el('section', { class: 'panel' },
        qpHost,
        truncHost,
        el('div', { class: 'filter-bar' }, kwInput, bookSel, stSel, sexSel, clsSel, resetBtn, densityButton(), btn('刷新', { size: 'sm', variant: 'outline', iconName: 'refresh', onClick: () => loadAll(false) }), countMeta),
        dt.el
      )
    )
  );
  await loadAll(false);
}
