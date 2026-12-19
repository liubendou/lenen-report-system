// 物资登记与教材发书页面（含多条件筛选学生总表与经办人显示）
import { api, has, fmtDT, statusTone } from '../api.js?v=21';
import { icon } from '../icons.js?v=21';
import {
  el, btn, pill, pageHeader, emptyState, skeletonRows, askConfirm, toast,
  STUDENT_STATUSES, fillSelect, opText, matchKw,
} from '../ui.js?v=21';
import { autoList, pageEnter } from '../fx.js?v=21';

export async function supplies(m) {
  const canWrite = has('supply.record');
  const catWrap = el('div');
  const editor = el('div', { hidden: true });
  const listWrap = el('div');
  const countMeta = el('span', { class: 'filter-meta num' }, '');

  const kwInput = el('input', {
    type: 'search', class: 'input input-sm filter-kw',
    placeholder: '搜索姓名、手机号、班级或经办人…',
    'aria-label': '搜索学生物资记录',
  });
  const itemSel = el('select', { class: 'select select-sm', 'aria-label': '按指定物资筛选' },
    el('option', { value: '' }, '全部物资项')
  );
  const supStateSel = el('select', { class: 'select select-sm', 'aria-label': '按领取情况筛选' },
    el('option', { value: '' }, '全部领取情况'),
    el('option', { value: 'got' }, '有已领（未还）'),
    el('option', { value: 'lack' }, '有缺项'),
    el('option', { value: 'pending' }, '有未领'),
    el('option', { value: 'all_got' }, '全部已领/已还')
  );
  const stSel = el('select', { class: 'select select-sm', 'aria-label': '按学生状态筛选' },
    el('option', { value: '' }, '全部学生状态'),
    ...STUDENT_STATUSES.map(s => el('option', { value: s }, s))
  );
  const sexSel = el('select', { class: 'select select-sm', 'aria-label': '按性别筛选' },
    el('option', { value: '' }, '全部性别'),
    el('option', { value: '男' }, '男'),
    el('option', { value: '女' }, '女')
  );
  const clsSel = el('select', { class: 'select select-sm', 'aria-label': '按班级筛选' },
    el('option', { value: '' }, '全部班级')
  );

  let catalog = [];
  let allStudents = [];
  let currentSid = null;
  let seq = 0;

  function renderCatalog() {
    const chips = el('div', { class: 'chip-list' }, ...catalog.map(item => el('span', { class: 'chip' },
      el('span', {}, item.name),
      canWrite ? el('button', {
        type: 'button', class: 'chip-del', 'aria-label': `删除物资 ${item.name}`,
        onclick: async () => {
          const ok = await askConfirm('移除该物资项？', `将从目录移除「${item.name}」。若已有学生领取记录，系统会自动归档保留以供离校核对。`, { danger: true, ok: '确认移除' });
          if (!ok) return;
          try {
            const r = await api('/api/supplies/catalog', { delete_id: item.id });
            toast(r.archived ? '已有历史记录，已安全归档' : '已从目录移除', 'ok');
            await loadAll();
            if (currentSid) edit(currentSid);
          } catch (e) { toast(e.message, 'err'); }
        },
      }, icon('x', 13)) : null
    )));
    autoList(chips, 160);
    catWrap.replaceChildren(catalog.length ? chips : el('p', { class: 'muted', style: 'margin:0' }, '暂未维护物资目录'));
  }

  function renderTable() {
    const kw = kwInput.value;
    const itemId = itemSel.value;
    const ssv = supStateSel.value;
    const sv = stSel.value;
    const sx = sexSel.value;
    const cl = clsSel.value;

    const rows = allStudents.filter(s => {
      if (sv && s.status !== sv) return false;
      if (sx && s.sex !== sx) return false;
      if (cl === '__none__' && s.class_name) return false;
      if (cl && cl !== '__none__' && s.class_name !== cl) return false;
      if (itemId) {
        const rec = s.items[itemId];
        const st = rec ? rec.status : '未领';
        if (ssv === 'got' && st !== '已领') return false;
        if (ssv === 'lack' && st !== '缺') return false;
        if (ssv === 'pending' && st !== '未领') return false;
        if (ssv === 'all_got' && st !== '已领' && st !== '已还') return false;
      } else {
        const ungot = Math.max(0, catalog.length - s.got - s.ret - s.lack);
        if (ssv === 'got' && s.got <= 0) return false;
        if (ssv === 'lack' && s.lack <= 0) return false;
        if (ssv === 'pending' && catalog.length > 0 && ungot <= 0) return false;
        if (ssv === 'all_got' && (catalog.length === 0 || (s.got + s.ret) < catalog.length)) return false;
      }
      return matchKw(kw, s.name, s.phone, s.idcard_mask, s.class_name, s.latest_by_name);
    });

    countMeta.textContent = rows.length === allStudents.length ? `共 ${allStudents.length} 人` : `显示 ${rows.length} / ${allStudents.length} 人`;
    if (!rows.length) {
      listWrap.replaceChildren(emptyState(
        'package',
        allStudents.length ? '没有匹配的学生记录' : '暂无学生记录',
        allStudents.length ? '尝试清空或调整筛选条件' : '请先导入或在报到页添加学生'
      ));
      return;
    }

    const pickedItem = itemId ? catalog.find(x => String(x.id) === itemId) : null;
    const tbl = el('table', { class: 'tbl' },
      el('thead', {}, el('tr', {},
        el('th', {}, '姓名'), el('th', {}, '性别'), el('th', {}, '班级'), el('th', {}, '状态'),
        el('th', {}, pickedItem ? `「${pickedItem.name}」状态` : '领取概览'),
        el('th', {}, '最近登记'), el('th', {}, '经办人'), el('th', {}, '操作')
      )),
      el('tbody', {}, rows.map(s => {
        let summaryCell;
        if (pickedItem) {
          const rec = s.items[pickedItem.id];
          const st = rec ? rec.status : '未领';
          const tone = st === '已领' || st === '已还' ? 'ok' : (st === '缺' ? 'danger' : 'neutral');
          summaryCell = el('td', { class: 'nowrap' }, pill(st, tone), rec && rec.note ? el('span', { class: 'muted', style: 'margin-left:6px' }, rec.note) : null);
        } else {
          const ungot = Math.max(0, catalog.length - s.got - s.ret - s.lack);
          summaryCell = el('td', { class: 'nowrap' }, el('div', { class: 'row', style: 'gap:6px' },
            s.got > 0 ? pill(`已领 ${s.got}`, 'ok') : null,
            s.lack > 0 ? pill(`缺 ${s.lack}`, 'danger') : null,
            s.ret > 0 ? pill(`已还 ${s.ret}`, 'neutral') : null,
            catalog.length > 0 && ungot > 0 ? pill(`未领 ${ungot}`, 'warn') : null,
            catalog.length === 0 ? el('span', { class: 'muted' }, '未建目录') : null
          ));
        }
        return el('tr', {},
          el('td', {}, el('button', { type: 'button', class: 'link-btn', onclick: () => edit(s.id, true) }, s.name)),
          el('td', {}, s.sex),
          el('td', {}, s.class_name || el('span', { class: 'muted' }, '未分班')),
          el('td', { class: 'nowrap' }, pill(s.status, statusTone(s.status))),
          summaryCell,
          el('td', { class: 'num muted nowrap' }, fmtDT(s.latest_at) || '未登记'),
          el('td', { class: 'muted nowrap' }, s.latest_by_name || '—'),
          el('td', { class: 'nowrap' }, btn(canWrite ? '登记' : '查看', { size: 'sm', variant: 'outline', onClick: () => edit(s.id, true) }))
        );
      }))
    );
    listWrap.replaceChildren(el('div', { class: 'table-wrap' }, tbl));
  }

  async function loadAll() {
    const my = ++seq;
    listWrap.replaceChildren(skeletonRows(4));
    try {
      const j = await api('/api/supplies/overview');
      if (my !== seq) return;
      catalog = j.catalog || [];
      allStudents = j.students || [];
      renderCatalog();
      fillSelect(itemSel, '全部物资项', catalog.map(x => [String(x.id), x.name]));
      fillSelect(clsSel, '全部班级', j.classes || [], [['__none__', '未分班']]);
      renderTable();
    } catch (e) {
      if (my !== seq) return;
      listWrap.replaceChildren(el('div', { class: 'text-danger' }, e.message));
    }
  }

  async function edit(sid, scroll = false) {
    currentSid = sid;
    let j, s;
    try {
      [j, s] = await Promise.all([api('/api/supply/list', { student_id: sid }), api('/api/student/detail', { id: sid }).then(x => x.student)]);
    } catch (e) { toast(e.message, 'err'); return; }

    const rows = catalog.map(it => {
      const rec = (j.records || []).find(r => r.item_id === it.id) || { status: '未领', note: '', at: '', by: '', by_name: '' };
      if (rec.status === '已还') {
        return el('tr', {},
          el('td', {}, it.name),
          el('td', {}, pill('已还', 'ok')),
          el('td', { class: 'muted' }, rec.note || ''),
          el('td', { class: 'num muted nowrap' }, fmtDT(rec.at) || '—'),
          el('td', { class: 'muted nowrap' }, opText(rec)),
          el('td', {})
        );
      }
      const sel = el('select', { class: 'select select-sm', disabled: !canWrite, 'aria-label': `${it.name}状态` },
        ...['已领', '未领', '缺'].map(st => el('option', { value: st, selected: st === rec.status }, st))
      );
      const note = el('input', { class: 'input input-sm', value: rec.note || '', placeholder: '备注（缺什么可写明）', style: 'min-width:160px', disabled: !canWrite });
      const save = canWrite ? btn('保存', {
        size: 'sm',
        onClick: async () => {
          try {
            await api('/api/supply/set', { student_id: sid, item_id: it.id, status: sel.value, note: note.value.trim() });
            toast(`${it.name} 已更新为「${sel.value}」`, 'ok');
            edit(sid);
            loadAll();
          } catch (e) { toast(e.message, 'err'); }
        },
      }) : el('span', { class: 'muted' }, '只读');
      return el('tr', {},
        el('td', {}, el('strong', {}, it.name)),
        el('td', {}, sel),
        el('td', {}, note),
        el('td', { class: 'num muted nowrap' }, fmtDT(rec.at) || '未登记'),
        el('td', { class: 'muted nowrap' }, rec.at ? opText(rec) : '—'),
        el('td', { class: 'nowrap' }, save)
      );
    });

    const card = el('section', { class: 'panel' },
      el('div', { class: 'panel-head' },
        el('div', { class: 'row' },
          el('h2', { class: 'panel-title' }, `${s.name}（${s.class_name || '未分班'}）的物资`),
          pill(s.status, statusTone(s.status))
        ),
        btn('收起', { size: 'sm', variant: 'ghost', iconName: 'x', onClick: () => { currentSid = null; editor.replaceChildren(); editor.hidden = true; } })
      ),
      rows.length
        ? el('div', { class: 'table-wrap' }, el('table', { class: 'tbl' },
            el('thead', {}, el('tr', {},
              el('th', {}, '物资'), el('th', {}, '领取状态'), el('th', {}, '备注'),
              el('th', {}, '登记时间'), el('th', {}, '经办人'), el('th', {}, '操作')
            )),
            el('tbody', {}, rows)))
        : emptyState('package', '请先添加物资目录', '在上方添加物资名称后即可逐项登记')
    );
    editor.hidden = false;
    editor.replaceChildren(card);
    pageEnter(card);
    if (scroll) editor.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  kwInput.addEventListener('input', renderTable);
  [itemSel, supStateSel, stSel, sexSel, clsSel].forEach(sel => sel.addEventListener('change', renderTable));

  const nameInput = el('input', { class: 'input', placeholder: '输入新物资名称（如 床单被罩）', style: 'width:260px;flex:0 1 280px' });
  const addForm = canWrite ? el('form', {
    class: 'row',
    onsubmit: async (e) => {
      e.preventDefault();
      if (!nameInput.value.trim()) return;
      try {
        const r = await api('/api/supplies/catalog', { name: nameInput.value.trim() });
        nameInput.value = '';
        toast(r.restored ? '已恢复曾归档的物资项' : '已添加物资', 'ok');
        await loadAll();
        if (currentSid) edit(currentSid);
      } catch (err) { toast(err.message, 'err'); }
    },
  }, nameInput, btn('添加物资', { type: 'submit', iconName: 'plus', variant: 'outline' })) : null;

  m.append(
    pageHeader('物资登记', '维护物资目录后按学生逐项登记；下方展示全员领取状态，离校时仅要求收回「已领」物资'),
    el('div', { class: 'stack' },
      el('section', { class: 'panel stack-sm' },
        el('h2', { class: 'panel-title' }, '物资目录'),
        catWrap,
        addForm
      ),
      editor,
      el('section', { class: 'panel' },
        el('div', { class: 'panel-head' },
          el('div', {},
            el('h2', { class: 'panel-title' }, '学生物资列表'),
            el('p', { class: 'panel-sub' }, '支持按单项物资、领取状态、班级与经办人筛选，点击姓名在上方逐项登记')
          ),
          btn('刷新', { size: 'sm', variant: 'outline', iconName: 'refresh', onClick: loadAll })
        ),
        el('div', { class: 'filter-bar' },
          kwInput, itemSel, supStateSel, stSel, sexSel, clsSel,
          btn('重置', {
            size: 'sm', variant: 'ghost',
            onClick: () => { kwInput.value = ''; itemSel.value = ''; supStateSel.value = ''; stSel.value = ''; sexSel.value = ''; clsSel.value = ''; renderTable(); },
          }),
          countMeta
        ),
        listWrap
      )
    )
  );
  await loadAll();
}

export async function books(m) {
  const canWrite = has('book.give');
  const catWrap = el('div');
  const editor = el('div', { hidden: true });
  const listWrap = el('div');
  const countMeta = el('span', { class: 'filter-meta num' }, '');

  const kwInput = el('input', {
    type: 'search', class: 'input input-sm filter-kw',
    placeholder: '搜索姓名、手机号、班级、书名或经办人…',
    'aria-label': '搜索学生发书记录',
  });
  const bookSel = el('select', { class: 'select select-sm', 'aria-label': '按指定书目筛选' },
    el('option', { value: '' }, '全部书目')
  );
  const giveSel = el('select', { class: 'select select-sm', 'aria-label': '按发书情况筛选' },
    el('option', { value: '' }, '全部发书情况'),
    el('option', { value: 'yes' }, '已发书'),
    el('option', { value: 'no' }, '未发书')
  );
  const stSel = el('select', { class: 'select select-sm', 'aria-label': '按学生状态筛选' },
    el('option', { value: '' }, '全部学生状态'),
    ...STUDENT_STATUSES.map(s => el('option', { value: s }, s))
  );
  const sexSel = el('select', { class: 'select select-sm', 'aria-label': '按性别筛选' },
    el('option', { value: '' }, '全部性别'),
    el('option', { value: '男' }, '男'),
    el('option', { value: '女' }, '女')
  );
  const clsSel = el('select', { class: 'select select-sm', 'aria-label': '按班级筛选' },
    el('option', { value: '' }, '全部班级')
  );

  let catalog = [];
  let allStudents = [];
  let currentSid = null;
  let seq = 0;

  function renderCatalog() {
    const chips = el('div', { class: 'chip-list' }, ...catalog.map(bk => el('span', { class: 'chip' },
      el('span', {}, bk.name),
      canWrite ? el('button', {
        type: 'button', class: 'chip-del', 'aria-label': `删除书目 ${bk.name}`,
        onclick: async () => {
          const ok = await askConfirm('移除该书目？', `将从目录移除「${bk.name}」。已有发书记录将自动归档保留。`, { danger: true, ok: '确认移除' });
          if (!ok) return;
          try {
            const r = await api('/api/books/catalog', { delete_id: bk.id });
            toast(r.archived ? '已有历史记录，已安全归档' : '已移除书目', 'ok');
            await loadAll();
            if (currentSid) edit(currentSid);
          } catch (e) { toast(e.message, 'err'); }
        },
      }, icon('x', 13)) : null
    )));
    autoList(chips, 160);
    catWrap.replaceChildren(catalog.length ? chips : el('p', { class: 'muted', style: 'margin:0' }, '暂未维护教材书目'));
  }

  function renderTable() {
    const kw = kwInput.value;
    const bookId = bookSel.value;
    const gv = giveSel.value;
    const sv = stSel.value;
    const sx = sexSel.value;
    const cl = clsSel.value;

    const rows = allStudents.filter(s => {
      if (sv && s.status !== sv) return false;
      if (sx && s.sex !== sx) return false;
      if (cl === '__none__' && s.class_name) return false;
      if (cl && cl !== '__none__' && s.class_name !== cl) return false;
      if (bookId) {
        const cnt = (s.items[bookId] && s.items[bookId].count) || 0;
        if (gv === 'yes' && cnt <= 0) return false;
        if (gv === 'no' && cnt > 0) return false;
      } else {
        if (gv === 'yes' && s.total_count <= 0) return false;
        if (gv === 'no' && s.total_count > 0) return false;
      }
      const bookNames = catalog.filter(b => s.items[b.id] && s.items[b.id].count > 0).map(b => b.name).join(' ');
      return matchKw(kw, s.name, s.phone, s.idcard_mask, s.class_name, s.latest_by_name, bookNames);
    });

    countMeta.textContent = rows.length === allStudents.length ? `共 ${allStudents.length} 人` : `显示 ${rows.length} / ${allStudents.length} 人`;
    if (!rows.length) {
      listWrap.replaceChildren(emptyState(
        'book-open',
        allStudents.length ? '没有匹配的发书记录' : '暂无学生记录',
        allStudents.length ? '尝试清空或调整筛选条件' : '请先导入或在报到页添加学生'
      ));
      return;
    }

    const pickedBook = bookId ? catalog.find(x => String(x.id) === bookId) : null;
    const tbl = el('table', { class: 'tbl' },
      el('thead', {}, el('tr', {},
        el('th', {}, '姓名'), el('th', {}, '性别'), el('th', {}, '班级'), el('th', {}, '状态'),
        el('th', {}, pickedBook ? `「${pickedBook.name}」` : '已发种数 / 本数'),
        el('th', {}, '发书明细'), el('th', {}, '最近发放'), el('th', {}, '经办人'), el('th', {}, '操作')
      )),
      el('tbody', {}, rows.map(s => {
        const detail = catalog
          .filter(b => s.items[b.id] && s.items[b.id].count > 0)
          .map(b => `${b.name}×${s.items[b.id].count}`)
          .join('、');
        const pickedCnt = pickedBook ? ((s.items[pickedBook.id] && s.items[pickedBook.id].count) || 0) : 0;
        return el('tr', {},
          el('td', {}, el('button', { type: 'button', class: 'link-btn', onclick: () => edit(s.id, true) }, s.name)),
          el('td', {}, s.sex),
          el('td', {}, s.class_name || el('span', { class: 'muted' }, '未分班')),
          el('td', { class: 'nowrap' }, pill(s.status, statusTone(s.status))),
          el('td', { class: 'num nowrap' }, pickedBook
            ? (pickedCnt > 0 ? pill(`${pickedCnt} 本`, 'ok') : pill('未发', 'neutral'))
            : (s.total_count > 0 ? pill(`${s.kinds} 种 / ${s.total_count} 本`, 'ok') : pill('未发', 'neutral'))),
          el('td', { class: 'muted' }, detail || '暂无'),
          el('td', { class: 'num muted nowrap' }, fmtDT(s.latest_at) || '未发放'),
          el('td', { class: 'muted nowrap' }, s.latest_by_name || '—'),
          el('td', { class: 'nowrap' }, btn(canWrite ? '发书' : '查看', { size: 'sm', variant: 'outline', onClick: () => edit(s.id, true) }))
        );
      }))
    );
    listWrap.replaceChildren(el('div', { class: 'table-wrap' }, tbl));
  }

  async function loadAll() {
    const my = ++seq;
    listWrap.replaceChildren(skeletonRows(4));
    try {
      const j = await api('/api/books/overview');
      if (my !== seq) return;
      catalog = j.catalog || [];
      allStudents = j.students || [];
      renderCatalog();
      fillSelect(bookSel, '全部书目', catalog.map(x => [String(x.id), x.name]));
      fillSelect(clsSel, '全部班级', j.classes || [], [['__none__', '未分班']]);
      renderTable();
    } catch (e) {
      if (my !== seq) return;
      listWrap.replaceChildren(el('div', { class: 'text-danger' }, e.message));
    }
  }

  async function edit(sid, scroll = false) {
    currentSid = sid;
    let j, s;
    try {
      [j, s] = await Promise.all([api('/api/book/list', { student_id: sid }), api('/api/student/detail', { id: sid }).then(x => x.student)]);
    } catch (e) { toast(e.message, 'err'); return; }

    const rows = catalog.map(bk => {
      const rec = (j.records || []).find(r => r.book_id === bk.id);
      const count = rec ? rec.count : 0;
      return el('tr', {},
        el('td', {}, el('strong', {}, bk.name)),
        el('td', { class: 'num nowrap' }, count > 0 ? pill(`已发 ${count} 本`, 'ok') : pill('未发', 'neutral')),
        el('td', { class: 'num muted nowrap' }, rec && rec.at ? fmtDT(rec.at) : '未发放'),
        el('td', { class: 'muted nowrap' }, rec && rec.at ? opText(rec) : '—'),
        el('td', { class: 'nowrap' }, canWrite ? el('div', { class: 'row', style: 'gap:6px' },
          btn('发一本', {
            size: 'sm', iconName: 'plus',
            onClick: async () => {
              try { const r = await api('/api/book/give', { student_id: sid, book_id: bk.id, delta: 1 }); toast(`已发 1 本（累计 ${r.count} 本）`, 'ok'); edit(sid); loadAll(); }
              catch (e) { toast(e.message, 'err'); }
            },
          }),
          count > 0 ? btn('退一本', {
            size: 'sm', variant: 'outline', iconName: 'minus',
            onClick: async () => {
              try { const r = await api('/api/book/give', { student_id: sid, book_id: bk.id, delta: -1 }); toast(`已扣减 1 本（剩余 ${r.count} 本）`, 'ok'); edit(sid); loadAll(); }
              catch (e) { toast(e.message, 'err'); }
            },
          }) : null
        ) : el('span', { class: 'muted' }, '只读'))
      );
    });

    const card = el('section', { class: 'panel' },
      el('div', { class: 'panel-head' },
        el('div', { class: 'row' },
          el('h2', { class: 'panel-title' }, `给 ${s.name} 发书`),
          pill(s.status, statusTone(s.status))
        ),
        btn('收起', { size: 'sm', variant: 'ghost', iconName: 'x', onClick: () => { currentSid = null; editor.replaceChildren(); editor.hidden = true; } })
      ),
      rows.length
        ? el('div', { class: 'table-wrap' }, el('table', { class: 'tbl' },
            el('thead', {}, el('tr', {},
              el('th', {}, '教材名称'), el('th', {}, '已发数量'), el('th', {}, '最近发放'),
              el('th', {}, '经办人'), el('th', {}, '操作')
            )),
            el('tbody', {}, rows)))
        : emptyState('book-open', '请先添加书目', '在上方添加教材名称后即可计数发放')
    );
    editor.hidden = false;
    editor.replaceChildren(card);
    pageEnter(card);
    if (scroll) editor.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  kwInput.addEventListener('input', renderTable);
  [bookSel, giveSel, stSel, sexSel, clsSel].forEach(sel => sel.addEventListener('change', renderTable));

  const nameInput = el('input', { class: 'input', placeholder: '输入新书名（如 解剖学教材）', style: 'width:260px;flex:0 1 280px' });
  const addForm = canWrite ? el('form', {
    class: 'row',
    onsubmit: async (e) => {
      e.preventDefault();
      if (!nameInput.value.trim()) return;
      try {
        const r = await api('/api/books/catalog', { name: nameInput.value.trim() });
        nameInput.value = '';
        toast(r.restored ? '已恢复曾归档的书目' : '已添加书目', 'ok');
        await loadAll();
        if (currentSid) edit(currentSid);
      } catch (err) { toast(err.message, 'err'); }
    },
  }, nameInput, btn('添加书目', { type: 'submit', iconName: 'plus', variant: 'outline' })) : null;

  m.append(
    pageHeader('教材发书', '发一本点一下自动累加，支持误点退回 1 本；下方展示全员发书明细与经办人'),
    el('div', { class: 'stack' },
      el('section', { class: 'panel stack-sm' },
        el('h2', { class: 'panel-title' }, '教材书目'),
        catWrap,
        addForm
      ),
      editor,
      el('section', { class: 'panel' },
        el('div', { class: 'panel-head' },
          el('div', {},
            el('h2', { class: 'panel-title' }, '学生发书列表'),
            el('p', { class: 'panel-sub' }, '支持按书目、发书情况、班级与经办人筛选，点击姓名在上方计数发书')
          ),
          btn('刷新', { size: 'sm', variant: 'outline', iconName: 'refresh', onClick: loadAll })
        ),
        el('div', { class: 'filter-bar' },
          kwInput, bookSel, giveSel, stSel, sexSel, clsSel,
          btn('重置', {
            size: 'sm', variant: 'ghost',
            onClick: () => { kwInput.value = ''; bookSel.value = ''; giveSel.value = ''; stSel.value = ''; sexSel.value = ''; clsSel.value = ''; renderTable(); },
          }),
          countMeta
        ),
        listWrap
      )
    )
  );
  await loadAll();
}
