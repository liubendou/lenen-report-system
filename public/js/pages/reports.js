// 统计报表与 CSV 导出（带 seq 竞态保护、成绩考试筛选与权限收敛）
import { api, has, downloadFile, fmtDT, fmtMoney, todaySh } from '../api.js?v=21';
import { el, btn, pageHeader, emptyState, skeletonRows, toast, opText, matchKw } from '../ui.js?v=21';

export async function reports(m) {
  const canExport = has('report.export');
  const tabs = [
    { key: 'fees', label: '缴费汇总', url: '/api/report/fees' },
    { key: 'checkin', label: '报到情况', url: '/api/report/checkin' },
    { key: 'dorm', label: '宿舍占用', url: '/api/report/dorm' },
    { key: 'dorm-assign', label: '分宿名单', url: '/api/report/dorm-assign' },
    ...(has('score.view') ? [{ key: 'scores', label: '成绩总表', url: '/api/report/scores' }] : []),
    { key: 'attendance', label: '缺勤名单', url: '/api/report/attendance' },
  ];

  let cur = tabs[0];
  let seq = 0;
  let selectedExam = '';
  let lastHeads = [];
  let lastRows = [];

  const dateInput = el('input', { type: 'date', class: 'input input-sm', value: todaySh(), 'aria-label': '缺勤查询日期' });
  const examSel = el('select', { class: 'select select-sm', 'aria-label': '筛选考试' }, el('option', { value: '' }, '全部考试'));
  const kwInput = el('input', { type: 'search', class: 'input input-sm filter-kw', placeholder: '筛选当前报表（支持空格多词）…', 'aria-label': '筛选报表' });
  const countMeta = el('span', { class: 'filter-meta num' }, '');
  const filterBar = el('div', { class: 'row' });
  const statWrap = el('div', { class: 'grid-kpi' });
  const tableWrap = el('div');

  const tabBar = el('div', { class: 'seg-tabs', role: 'tablist', 'aria-label': '报表类别' },
    ...tabs.map(t => el('button', {
      type: 'button', class: 'seg-tab', role: 'tab', 'aria-selected': String(t.key === cur.key),
      'data-key': t.key,
      onclick: () => show(t),
    }, t.label))
  );

  function buildUrl(t, isCsv) {
    const qs = new URLSearchParams();
    if (isCsv) qs.set('format', 'csv');
    if (t.key === 'attendance' && dateInput.value) qs.set('date', dateInput.value);
    if (t.key === 'scores' && selectedExam) qs.set('exam', selectedExam);
    const s = qs.toString();
    return s ? `${t.url}?${s}` : t.url;
  }

  async function show(t) {
    cur = t;
    tabBar.querySelectorAll('.seg-tab').forEach(b => b.setAttribute('aria-selected', String(b.dataset.key === t.key)));
    filterBar.replaceChildren();
    if (t.key === 'attendance') filterBar.append(el('label', { class: 'muted' }, '日期：'), dateInput);
    if (t.key === 'scores') filterBar.append(el('label', { class: 'muted' }, '考试：'), examSel);

    const my = ++seq;
    tableWrap.replaceChildren(skeletonRows(4));
    statWrap.replaceChildren();
    statWrap.hidden = true;

    try {
      const j = await api(buildUrl(t, false));
      if (my !== seq) return;
      let heads = [];
      let rows = [];
      let stats = [];

      if (t.key === 'fees') {
        heads = ['费用项目', '登记人数', '已缴人数', '已缴金额'];
        rows = (j.items || []).map(x => [x.item, x.n, x.paid_n, fmtMoney(x.paid_sum)]);
        stats = (j.byStatus || []).map(x => [x.status, x.n]);
      } else if (t.key === 'checkin') {
        heads = ['班级', '状态', '人数'];
        rows = (j.rows || []).map(r => [r.class_name || '未分班', r.status, r.n]);
      } else if (t.key === 'dorm') {
        heads = ['楼栋', '楼层', '宿舍', '性别', '已住 / 床位', '状态'];
        rows = (j.rows || []).map(r => [r.building, `${r.floor} 层`, r.room, r.sex, `${r.used} / ${r.beds}`, r.bad ? '坏' : '好']);
      } else if (t.key === 'dorm-assign') {
        heads = ['姓名', '性别', '班级', '手机号', '楼栋', '楼层', '宿舍号', '状态', '分配时间', '经办人'];
        rows = (j.rows || []).map(r => [r.name, r.sex, r.class_name || '未分班', r.phone || '', r.building, `${r.floor} 层`, r.room, r.status, fmtDT(r.at) || '—', opText(r)]);
      } else if (t.key === 'scores') {
        const exams = j.exams || [];
        examSel.replaceChildren(el('option', { value: '' }, '全部考试'), ...exams.map(e => el('option', { value: e, selected: e === selectedExam }, e)));
        heads = ['考试', '科目', '班级', '姓名', '分数'];
        rows = (j.rows || []).map(r => [r.exam, r.subject, r.class_name || '未分班', r.name, r.value]);
      } else if (t.key === 'attendance') {
        heads = ['姓名', '班级', '性别', '状态'];
        rows = (j.missing || []).map(r => [r.name, r.class_name || '未分班', r.sex, r.status]);
        stats = [['应到', j.total], ['出勤', j.present], ['请假', j.leave], ['缺勤', (j.missing || []).length]];
      }

      if (stats.length) {
        statWrap.hidden = false;
        statWrap.replaceChildren(...stats.map(([label, val]) => el('div', { class: 'kpi' },
          el('div', { class: 'kpi-label' }, label),
          el('div', { class: 'kpi-val' }, String(val))
        )));
      }

      lastHeads = heads;
      lastRows = rows;
      renderTable();
    } catch (e) {
      if (my !== seq) return;
      tableWrap.replaceChildren(el('div', { class: 'text-danger' }, e.message));
    }
  }

  function renderTable() {
    const filtered = kwInput.value.trim()
      ? lastRows.filter(r => matchKw(kwInput.value, ...r))
      : lastRows;
    countMeta.textContent = lastRows.length
      ? (filtered.length === lastRows.length ? `共 ${lastRows.length} 条` : `显示 ${filtered.length} / ${lastRows.length} 条`)
      : '';
    if (!filtered.length) {
      tableWrap.replaceChildren(emptyState(
        'bar-chart-3',
        lastRows.length ? '没有匹配的数据' : '本页无数据',
        lastRows.length ? '尝试清空或更换筛选关键词' : (cur.key === 'attendance' ? '该日期无缺勤人员' : '当前筛选条件下暂无记录')
      ));
      return;
    }
    tableWrap.replaceChildren(el('div', { class: 'table-wrap' }, el('table', { class: 'tbl' },
      el('thead', {}, el('tr', {}, lastHeads.map(h => el('th', {}, h)))),
      el('tbody', {}, filtered.map(r => el('tr', {}, r.map(c => el('td', { class: 'num nowrap' }, String(c))))))
    )));
  }

  kwInput.addEventListener('input', renderTable);
  dateInput.addEventListener('change', () => { if (cur.key === 'attendance') show(cur); });
  examSel.addEventListener('change', () => { selectedExam = examSel.value; if (cur.key === 'scores') show(cur); });

  const exportBtn = canExport ? btn('导出当前 CSV', {
    variant: 'outline', iconName: 'download',
    onClick: async () => {
      try {
        const suffix = cur.key === 'attendance' ? `_${dateInput.value}` : (cur.key === 'scores' && selectedExam ? `_${selectedExam}` : '');
        await downloadFile(buildUrl(cur, true), `${cur.label}${suffix}.csv`);
        toast('已开始下载 CSV', 'ok');
      } catch (e) { toast(e.message, 'err'); }
    },
  }) : null;

  m.append(
    pageHeader('统计报表', '所有报表按你的数据范围统计；支持表内关键词筛选与 CSV 导出（内置公式注入防护与 UTF-8 BOM）', exportBtn),
    el('div', { class: 'row-between', style: 'margin-bottom:14px' }, tabBar, filterBar),
    el('div', { style: 'margin-bottom:14px' }, statWrap),
    el('section', { class: 'panel' },
      el('div', { class: 'filter-bar' },
        kwInput,
        btn('重置', { size: 'sm', variant: 'ghost', onClick: () => { kwInput.value = ''; renderTable(); } }),
        countMeta
      ),
      tableWrap
    )
  );
  await show(cur);
}
