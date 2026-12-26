// 统计报表：缴费汇总、收银日结对账、报到、宿舍、物资教材、成绩、缺勤（支持 Excel/CSV 导出与打印）
import {
  api, state, has, downloadFile, fmtDT, fmtMoney, todaySh, getHashParams, setHashParams, getCampuses,
} from '../api.js';
import { el, btn, pill, pageHeader, emptyState, skeletonRows, toast, opText, matchKw, runAction, truncatedNotice, fillSelect } from '../ui.js';
import { icon } from '../icons.js';
import {
  printTableSheet, printDormAllocationSheet, printHandoverChecklist, printCampRoster,
} from '../print.js';

export async function reports(m) {
  const canExport = has('report.export');
  const hp = getHashParams();
  const tabs = [
    { key: 'fees', label: '缴费汇总', url: '/api/report/fees' },
    { key: 'reconcile', label: '收银对账', url: '/api/report/reconcile' },
    { key: 'checkin', label: '报到情况', url: '/api/report/checkin' },
    { key: 'dorm', label: '宿舍占用', url: '/api/report/dorm' },
    { key: 'dorm-assign', label: '分宿名单', url: '/api/report/dorm-assign' },
    { key: 'supplies', label: '物资教材统计', url: '/api/report/supplies' },
    ...(has('score.view') ? [{ key: 'scores', label: '成绩总表', url: '/api/report/scores' }] : []),
    { key: 'attendance', label: '缺勤名单', url: '/api/report/attendance' },
  ];

  const CAMPUS_TABS = new Set(['dorm', 'dorm-assign', 'supplies']);
  const initKey = hp.get('tab') || '';
  let cur = tabs.find(t => t.key === initKey) || tabs[0];
  let seq = 0;
  let selectedExam = hp.get('exam') || '';
  let selectedCampus = hp.get('campus') || '';
  let lastHeads = [];
  let lastRows = [];
  let lastPayload = null;

  const dateInput = el('input', { type: 'date', class: 'input input-sm', value: hp.get('date') || todaySh(), style: 'width:150px', 'aria-label': '缺勤查询日期' });
  const fromInput = el('input', { type: 'date', class: 'input input-sm', value: hp.get('from') || todaySh(), style: 'width:150px', 'aria-label': '开始日期' });
  const toInput = el('input', { type: 'date', class: 'input input-sm', value: hp.get('to') || todaySh(), style: 'width:150px', 'aria-label': '结束日期' });
  const examSel = el('select', { class: 'select select-sm', style: 'width:auto;min-width:150px', 'aria-label': '筛选考试' }, el('option', { value: '' }, '全部考试'));
  const campusSel = el('select', { class: 'select select-sm', style: 'width:auto;min-width:140px', 'aria-label': '筛选校区' }, el('option', { value: '' }, '全部校区'));
  const kwInput = el('input', { type: 'search', class: 'input input-sm filter-kw', placeholder: '筛选当前报表（支持空格多词）…', 'aria-label': '筛选报表' });
  const countMeta = el('span', { class: 'filter-meta num' }, '');
  const filterBar = el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' });
  const statWrap = el('div', { class: 'grid-kpi' });
  const extraWrap = el('div');
  const truncHost = el('div');
  const tableWrap = el('div');

  const tabBar = el('div', { class: 'seg-tabs', role: 'tablist', 'aria-label': '报表类别', style: 'flex-wrap:wrap' },
    ...tabs.map(t => el('button', {
      type: 'button', class: 'seg-tab', role: 'tab', 'aria-selected': String(t.key === cur.key),
      'data-key': t.key,
      onclick: () => show(t),
    }, t.label))
  );

  function buildUrl(t, fmt) {
    const qs = new URLSearchParams();
    if (fmt) qs.set('format', fmt);
    if (t.key === 'attendance' && dateInput.value) qs.set('date', dateInput.value);
    if (t.key === 'reconcile') {
      if (fromInput.value) qs.set('from', fromInput.value);
      if (toInput.value) qs.set('to', toInput.value);
    }
    if (t.key === 'scores' && selectedExam) qs.set('exam', selectedExam);
    if (CAMPUS_TABS.has(t.key) && selectedCampus) qs.set('campus', selectedCampus);
    const s = qs.toString();
    return s ? `${t.url}?${s}` : t.url;
  }

  function setRecRange(days) {
    const end = todaySh();
    if (days === 0) {
      fromInput.value = end;
      toInput.value = end;
    } else if (days === 'month') {
      fromInput.value = end.slice(0, 8) + '01';
      toInput.value = end;
    } else {
      fromInput.value = todaySh(-days + 1);
      toInput.value = end;
    }
    if (cur.key === 'reconcile') show(cur);
  }

  function renderSimpleTable(heads, rows, opts = {}) {
    return el('div', { class: 'table-wrap is-sticky' }, el('table', { class: 'tbl' },
      el('thead', {}, el('tr', {}, ...heads.map(h => el('th', {}, h)))),
      el('tbody', {}, ...rows.map((r, ri) => el('tr', { class: opts.totalRow && ri === rows.length - 1 ? 'is-dirty' : '' },
        ...r.map(c => el('td', { class: 'num nowrap' }, c && c.nodeType ? c : String(c ?? '')))
      )))
    ));
  }

  async function show(t) {
    cur = t;
    setHashParams({
      tab: t.key === 'fees' ? '' : t.key,
      campus: CAMPUS_TABS.has(t.key) && selectedCampus ? selectedCampus : '',
    });
    tabBar.querySelectorAll('.seg-tab').forEach(b => b.setAttribute('aria-selected', String(b.dataset.key === t.key)));
    filterBar.replaceChildren();
    if (CAMPUS_TABS.has(t.key)) filterBar.append(el('label', { class: 'muted' }, '校区：'), campusSel);
    if (t.key === 'attendance') filterBar.append(el('label', { class: 'muted' }, '日期：'), dateInput);
    if (t.key === 'scores') filterBar.append(el('label', { class: 'muted' }, '考试：'), examSel);
    if (t.key === 'reconcile') {
      filterBar.append(
        el('label', { class: 'muted' }, '日期：'), fromInput, el('span', { class: 'muted' }, '至'), toInput,
        btn('今天', { size: 'sm', variant: 'outline', onClick: () => setRecRange(0) }),
        btn('近7天', { size: 'sm', variant: 'outline', onClick: () => setRecRange(7) }),
        btn('本月', { size: 'sm', variant: 'outline', onClick: () => setRecRange('month') })
      );
    }

    const my = ++seq;
    tableWrap.replaceChildren(skeletonRows(4));
    truncHost.replaceChildren();
    extraWrap.replaceChildren();
    statWrap.replaceChildren();
    statWrap.hidden = true;

    try {
      const j = await api(buildUrl(t, ''));
      if (my !== seq) return;
      lastPayload = j;
      let heads = [];
      let rows = [];
      let stats = [];

      if (t.key === 'fees') {
        const items = j.items || [];
        const regCnt = items.reduce((a, x) => a + (Number(x.n) || 0), 0);
        const sumN = items.reduce((a, x) => a + (Number(x.paid_sum) || 0), 0);
        const paidCnt = items.reduce((a, x) => a + (Number(x.paid_n) || 0), 0);
        heads = ['费用项目', '登记人数', '已缴人数', '已缴金额'];
        rows = items.map(x => [x.item, x.n, x.paid_n, fmtMoney(x.paid_sum)]);
        if (rows.length) rows.push(['合计', regCnt, paidCnt, fmtMoney(sumN)]);
        stats = [['已收总额', fmtMoney(sumN)], ...(j.byStatus || []).map(x => [x.status, x.n])];
      } else if (t.key === 'reconcile') {
        const logs = j.logs || [];
        const opCountSum = (j.byOperator || []).reduce((a, x) => a + (Number(x.count) || 0), 0);
        const nonCashDiff = Math.max(0, logs.length - opCountSum);
        stats = [
          ['实收合计', fmtMoney(j.totalIn)],
          ['退押金合计', fmtMoney(j.totalRefund)],
          ['净收入', fmtMoney(j.net)],
          ['流水笔数', nonCashDiff > 0 ? `${logs.length}（含${nonCashDiff}笔0元/免缴）` : String(logs.length)],
        ];
        const mRows = (j.byMethod || []).map(x => [x.key, x.count, fmtMoney(x.in_sum), fmtMoney(x.refund_sum)]);
        const oRows = (j.byOperator || []).map(x => [x.key, x.count, fmtMoney(x.in_sum), fmtMoney(x.refund_sum), fmtMoney((x.in_sum || 0) - (x.refund_sum || 0))]);
        extraWrap.replaceChildren(el('div', { class: 'grid-2', style: 'margin-bottom:14px' },
          el('section', { class: 'panel' },
            el('h3', { class: 'panel-title', style: 'margin-bottom:10px' }, '按收款方式汇总'),
            mRows.length ? renderSimpleTable(['方式', '笔数', '实收', '退还'], mRows) : emptyState('wallet', '该时段无收款方式记录')
          ),
          el('section', { class: 'panel' },
            el('h3', { class: 'panel-title', style: 'margin-bottom:10px' }, '按经办人交班汇总'),
            oRows.length ? renderSimpleTable(['经办人', '笔数', '实收', '退还', '净收'], oRows) : emptyState('users', '该时段无经办记录')
          )
        ));
        heads = ['时间（北京时间）', '学生', '班级', '项目', '动作', '方式', '金额', '经办人'];
        rows = logs.map(l => ({
          raw: [fmtDT(l.at), l.name, l.class_name || '未分班', l.item, l.action, l.method || '未填', fmtMoney(l.amount), l.by_name || l.by || '—'],
          cells: [
            fmtDT(l.at),
            el('button', { type: 'button', class: 'link-btn', onclick: () => state.openStudentDrawer && state.openStudentDrawer(l.student_id, { tab: 'fees' }) }, l.name),
            l.class_name || '未分班',
            l.item,
            String(l.action || '').startsWith('退还') ? pill(l.action, 'warn') : l.action,
            l.method || '未填',
            fmtMoney(l.amount),
            l.by_name || l.by || '—',
          ],
        }));
      } else if (t.key === 'checkin') {
        heads = ['班级', '状态', '人数'];
        rows = (j.rows || []).map(r => [r.class_name || '未分班', r.status, r.n]);
      } else if (t.key === 'dorm') {
        const list = j.rows || [];
        const totalBeds = list.reduce((a, r) => a + (r.beds || 0), 0);
        const usedBeds = list.reduce((a, r) => a + (r.used || 0), 0);
        const freeBeds = list.reduce((a, r) => a + (r.bad ? 0 : Math.max(0, (r.beds || 0) - (r.used || 0))), 0);
        const badBeds = list.reduce((a, r) => a + (r.bad ? Math.max(0, (r.beds || 0) - (r.used || 0)) : 0), 0);
        stats = [
          ['总房间', list.length],
          ['总床位', totalBeds],
          ['已住', usedBeds],
          ['可用空床', freeBeds],
          ...(badBeds > 0 ? [['停用/故障床', badBeds]] : []),
        ];
        heads = ['校区', '楼栋', '楼层', '宿舍', '性别', '已住 / 床位', '状态'];
        rows = list.map(r => [r.campus || '未归属', r.building, `${r.floor} 层`, r.room, r.sex, `${r.used} / ${r.beds}`, r.bad ? '坏' : '好']);
      } else if (t.key === 'dorm-assign') {
        heads = ['姓名', '性别', '班级', '手机号', '校区', '楼栋', '楼层', '宿舍号', '状态', '分配时间', '经办人'];
        rows = (j.rows || []).map(r => [r.name, r.sex, r.class_name || '未分班', r.phone || '', r.campus || '未归属', r.building, `${r.floor} 层`, r.room, r.status, fmtDT(r.at) || '—', opText(r)]);
      } else if (t.key === 'supplies') {
        const fmtStock = (r, defUnit) => {
          const stock = Number(r.stock) || 0;
          const unit = r.unit || defUnit;
          const text = `${stock} ${unit}`;
          const isLow = !!r.low_stock || (Number(r.min_stock) > 0 && stock <= Number(r.min_stock));
          const node = stock <= 0
            ? pill(text, 'danger')
            : (isLow ? pill(text, 'warn') : el('span', { class: 'num' }, text));
          return { text, node };
        };
        stats = [['在营未离校学生', j.activeTotal || 0], ['物资品类', (j.supplies || []).length], ['教材品类', (j.books || []).length]];
        heads = ['类别', '校区', '名称', '当前剩余库存', '已领 / 已发人数', '总本数', '缺项人数', '已还人数', '未领人数'];
        rows = [
          ...(j.supplies || []).map(r => {
            const st = fmtStock(r, '件');
            const cp = r.campus || '未归属';
            return {
              raw: ['物资', cp, r.name, st.text, r.got, '—', r.lack, r.ret, r.unissued],
              cells: ['物资', cp, r.name, st.node, r.got, '—', r.lack, r.ret, r.unissued],
            };
          }),
          ...(j.books || []).map(r => {
            const st = fmtStock(r, '本');
            const cp = r.campus || '未归属';
            return {
              raw: ['教材', cp, r.name, st.text, r.student_count, r.total_count, '—', '—', '—'],
              cells: ['教材', cp, r.name, st.node, r.student_count, r.total_count, '—', '—', '—'],
            };
          }),
        ];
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
      const notices = [];
      const tn = truncatedNotice(j);
      if (tn) {
        notices.push(tn);
      } else if (t.key === 'reconcile' && j.logs_truncated) {
        const shown = (j.logs || []).length;
        notices.push(el('div', { class: 'notice trunc-notice', 'data-tone': 'info', role: 'status' },
          el('span', {}, `共 ${j.logs_total} 条流水，下方明细仅展示前 ${shown} 条；上方汇总为完整数据，导出可查看全量流水`)
        ));
      }
      truncHost.replaceChildren(...notices);
      renderTable();
    } catch (e) {
      if (my !== seq) return;
      tableWrap.replaceChildren(el('div', { class: 'text-danger' }, e.message));
    }
  }

  function rowText(r) {
    return Array.isArray(r) ? r : r.raw;
  }

  function renderTable() {
    const filtered = kwInput.value.trim()
      ? lastRows.filter(r => matchKw(kwInput.value, ...rowText(r)))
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
    const displayRows = filtered.map(r => (Array.isArray(r) ? r : r.cells));
    tableWrap.replaceChildren(renderSimpleTable(lastHeads, displayRows, {
      totalRow: cur.key === 'fees' && !kwInput.value.trim(),
    }));
  }

  kwInput.addEventListener('input', renderTable);
  dateInput.addEventListener('change', () => { if (cur.key === 'attendance') show(cur); });
  [fromInput, toInput].forEach(i => i.addEventListener('change', () => { if (cur.key === 'reconcile') show(cur); }));
  examSel.addEventListener('change', () => { selectedExam = examSel.value; if (cur.key === 'scores') show(cur); });
  campusSel.addEventListener('change', () => { selectedCampus = campusSel.value; if (CAMPUS_TABS.has(cur.key)) show(cur); });

  function fileSuffix() {
    if (cur.key === 'attendance') return `_${dateInput.value}`;
    if (cur.key === 'reconcile') return `_${fromInput.value}_${toInput.value}`;
    if (cur.key === 'scores' && selectedExam) return `_${selectedExam}`;
    if (CAMPUS_TABS.has(cur.key) && selectedCampus) return `_${selectedCampus === '__none__' ? '未归属' : selectedCampus}`;
    return '';
  }

  async function doExport(fmt, btnEl) {
    const ext = fmt === 'xlsx' ? 'xlsx' : 'csv';
    await runAction(btnEl, () => downloadFile(buildUrl(cur, fmt), `${cur.label}${fileSuffix()}.${ext}`), {
      okMsg: `已开始下载 ${ext.toUpperCase()}`,
    });
  }

  const headRight = el('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap' },
    btn('查询 / 刷新', {
      variant: 'outline', iconName: 'refresh',
      onClick: (ev) => runAction(ev.currentTarget, () => show(cur)),
    }),
    btn('打印', {
      variant: 'outline', iconName: 'printer',
      onClick: () => {
        const filtered = kwInput.value.trim() ? lastRows.filter(r => matchKw(kwInput.value, ...rowText(r))) : lastRows;
        if (!filtered.length) { toast('当前没有可打印的数据', 'warn'); return; }
        const sub = cur.key === 'reconcile' && lastPayload
          ? `日期：${lastPayload.from} 至 ${lastPayload.to} · 实收 ${fmtMoney(lastPayload.totalIn)} · 退押金 ${fmtMoney(lastPayload.totalRefund)} · 净收 ${fmtMoney(lastPayload.net)}`
          : `导出条数：${filtered.length}`;
        printTableSheet(cur.label, sub, lastHeads, filtered.map(rowText));
      },
    }),
    canExport ? btn('导出 Excel', { variant: 'outline', iconName: 'file-spreadsheet', onClick: (ev) => doExport('xlsx', ev.currentTarget) }) : null,
    canExport ? btn('导出 CSV', { variant: 'ghost', iconName: 'download', onClick: (ev) => doExport('csv', ev.currentTarget) }) : null
  );

  function standardUrl(endpoint, fmt) {
    const qs = new URLSearchParams();
    if (fmt) qs.set('format', fmt);
    if (selectedCampus) qs.set('campus', selectedCampus);
    const s = qs.toString();
    return s ? `/api/export/${endpoint}?${s}` : `/api/export/${endpoint}`;
  }

  function printBeddingSummary(data) {
    const src = Array.isArray(data) ? { items: data } : (data || {});
    const items = Array.isArray(src.items) ? src.items : [];
    const summary = Array.isArray(src.summary) ? src.summary : [];
    const heads = ['分区', '校区', '物资名称', '单位', '累计发放', '已收回', '未收回', '缺项', '剩余库存'];
    let matrix = [];
    if (items.length && items[0].issued_f !== undefined) {
      matrix = [
        ...items.map(r => ['女生宿舍', r.campus || '未归属', r.name, r.unit || '件', r.issued_f, r.returned_f, r.unreturned_f, r.lack_f, '']),
        ...items.map(r => ['男生宿舍', r.campus || '未归属', r.name, r.unit || '件', r.issued_m, r.returned_m, r.unreturned_m, r.lack_m, '']),
        ...items.map(r => ['合计', r.campus || '未归属', r.name, r.unit || '件', r.issued_total, r.returned_total, r.unreturned_total, r.lack_total, r.stock ?? '']),
      ];
    } else if (summary.length) {
      matrix = summary.map(r => [r.label || '', '—', '全部物资汇总', '件', r.issued ?? 0, r.returned ?? 0, r.unreturned ?? 0, r.lack ?? 0, r.stock ?? '']);
    }
    const subParts = summary.map(s => `${s.label}：发${s.issued ?? 0} / 还${s.returned ?? 0} / 未还${s.unreturned ?? 0}`);
    printTableSheet(
      src.title || '男女生被褥物资汇总表',
      src.subtitle || subParts.join(' · ') || `共 ${matrix.length} 条汇总记录`,
      heads,
      matrix
    );
  }

  const standardSheets = [
    {
      endpoint: 'camp-roster',
      title: '《集训营报到及离校总表》',
      desc: '横向 A4 完整 23 列（报到/收据/宿舍/离校/退押金）',
      icon: 'users',
      filename: '集训营报到及离校总表.xlsx',
      print: printCampRoster,
    },
    {
      endpoint: 'dorm-sheet',
      title: '《宿舍分配表》',
      desc: '按房还原 8 床上下铺、钥匙编号与签字栏',
      icon: 'bed-double',
      filename: '宿舍分配表.xlsx',
      print: printDormAllocationSheet,
    },
    {
      endpoint: 'handover-sheet',
      title: '《宿舍交接清单》',
      desc: '双层表头 8 项房间/家具/电器/钥匙验收表',
      icon: 'clipboard-list',
      filename: '宿舍交接清单.xlsx',
      print: printHandoverChecklist,
    },
    {
      endpoint: 'bedding-summary',
      title: '《男女生被褥物资汇总表》',
      desc: '按女生宿舍 / 男生宿舍 / 合计汇总发放与余量',
      icon: 'package',
      filename: '男女生被褥物资汇总表.xlsx',
      print: printBeddingSummary,
    },
  ];

  const standardBar = el('section', { class: 'panel', style: 'margin-bottom:14px' },
    el('div', { class: 'panel-head', style: 'margin-bottom:10px' },
      el('div', {},
        el('h2', { class: 'panel-title' }, '乐恩标准纸质表（一键原样打印 / Excel 导出）'),
        el('div', { class: 'muted', style: 'font-size:12px' }, '与线下纸质台账格式一致，自动遵循当前账号数据范围；若下方选择了校区筛选则同步生效')
      )
    ),
    el('div', { class: 'grid-2', style: 'gap:10px' },
      ...standardSheets.map(sh => el('div', {
        style: 'display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 12px;border:1px solid var(--border);border-radius:var(--radius);background:var(--card);flex-wrap:wrap',
      },
        el('div', { class: 'row', style: 'gap:10px;min-width:0;flex:1' },
          icon(sh.icon, 18),
          el('div', { class: 'stack-xs', style: 'min-width:0' },
            el('strong', { style: 'font-size:13.5px' }, sh.title),
            el('span', { class: 'muted', style: 'font-size:12px' }, sh.desc)
          )
        ),
        el('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap' },
          btn('在线打印', {
            size: 'sm', variant: 'outline', iconName: 'printer',
            onClick: async (ev) => {
              const target = ev.currentTarget;
              const data = await runAction(target, () => api(standardUrl(sh.endpoint, ''), undefined, 'GET'));
              if (data !== undefined) sh.print(data);
            },
          }),
          canExport ? btn('导出 .xlsx', {
            size: 'sm', variant: 'primary', iconName: 'download',
            onClick: async (ev) => {
              const target = ev.currentTarget;
              const suffix = selectedCampus ? `_${selectedCampus === '__none__' ? '未归属' : selectedCampus}` : '';
              const name = sh.filename.replace(/\.xlsx$/, `${suffix}.xlsx`);
              await runAction(target, () => downloadFile(standardUrl(sh.endpoint, 'xlsx'), name), {
                okMsg: `已开始下载 ${name}`,
              });
            },
          }) : null
        )
      ))
    )
  );

  m.append(
    pageHeader('数据报表', '按当前账号数据范围统计；支持收银日结对账、表内多词筛选、Excel/CSV 导出与打印（内置公式注入防护）', headRight),
    standardBar,
    el('div', { class: 'stack-sm', style: 'margin-bottom:14px' }, tabBar, filterBar),
    el('div', { style: 'margin-bottom:14px' }, statWrap),
    extraWrap,
    el('section', { class: 'panel' },
      el('div', { class: 'filter-bar' },
        kwInput,
        btn('重置', { size: 'sm', variant: 'ghost', className: 'btn-reset', onClick: () => { kwInput.value = ''; renderTable(); } }),
        countMeta
      ),
      truncHost,
      tableWrap
    )
  );
  const campuses = await getCampuses().catch(() => []);
  fillSelect(campusSel, '全部校区', campuses, [['__none__', '未归属校区']]);
  if (selectedCampus) campusSel.value = selectedCampus;
  await show(cur);
}
