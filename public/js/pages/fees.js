// 缴费登记（含多条件筛选总表、五项录入与经办人显示）
import { api, has, fmtDT, fmtMoney, statusTone, navigate } from '../api.js?v=21';
import {
  el, btn, pill, pageHeader, emptyState, skeletonRows, toast,
  STUDENT_STATUSES, fillSelect, opText, matchKw,
} from '../ui.js?v=21';
import { pageEnter, celebrate } from '../fx.js?v=21';

const ITEMS = ['报名费', '住宿费', '书费', '学费', '押金'];
const METHODS = ['微信', '支付宝', '现金', '转账', '刷卡'];

export async function fees(m) {
  const preId = sessionStorage.getItem('fee_sid');
  sessionStorage.removeItem('fee_sid');

  const editor = el('div', { hidden: true });
  const listWrap = el('div');
  const countMeta = el('span', { class: 'filter-meta num' }, '');
  const datalist = el('datalist', { id: 'fee-methods' }, ...METHODS.map(x => el('option', { value: x })));

  const kwInput = el('input', {
    type: 'search', class: 'input input-sm filter-kw',
    placeholder: '搜索姓名、手机号、身份证后4位、班级、宿舍或经办人…',
    'aria-label': '搜索学生',
  });
  const feeSel = el('select', { class: 'select select-sm', 'aria-label': '按缴费状态筛选' },
    el('option', { value: '' }, '全部缴费状态'),
    el('option', { value: 'unpaid' }, '缴费未齐'),
    el('option', { value: 'ok' }, '必缴四项已齐'),
    el('option', { value: 'none' }, '尚未登记')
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

  let allStudents = [];
  let loadSeq = 0;

  function renderFeeCell(f) {
    if (!f) return el('td', { class: 'fee-cell is-unpaid' }, '未登');
    if (f.paid === 1) return el('td', { class: 'fee-cell is-paid num' }, `¥${f.amount}`);
    return el('td', { class: 'fee-cell is-due num' }, f.amount ? `待缴 ¥${f.amount}` : '未缴');
  }

  function renderTable() {
    const kw = kwInput.value;
    const fv = feeSel.value;
    const sv = stSel.value;
    const sx = sexSel.value;
    const cl = clsSel.value;

    const rows = allStudents.filter(s => {
      if (fv === 'ok' && !s.fee_ok) return false;
      if (fv === 'unpaid' && s.fee_ok) return false;
      if (fv === 'none' && s.rec_count > 0) return false;
      if (sv && s.status !== sv) return false;
      if (sx && s.sex !== sx) return false;
      if (cl === '__none__' && s.class_name) return false;
      if (cl && cl !== '__none__' && s.class_name !== cl) return false;
      const opNames = ITEMS.map(it => (s.fees[it] && (s.fees[it].by_name || s.fees[it].by)) || '').join(' ');
      return matchKw(kw, s.name, s.phone, s.idcard_mask, s.class_name, s.dorm_label, s.latest_by_name, opNames);
    });

    countMeta.textContent = rows.length === allStudents.length
      ? `共 ${allStudents.length} 人`
      : `显示 ${rows.length} / ${allStudents.length} 人`;

    if (!rows.length) {
      listWrap.replaceChildren(emptyState(
        'wallet',
        allStudents.length ? '没有匹配的缴费记录' : '暂无学生记录',
        allStudents.length ? '尝试清空或放宽上方筛选条件' : '请先在「学生导入」或「报到登记」添加学生'
      ));
      return;
    }

    const tbl = el('table', { class: 'tbl' },
      el('thead', {}, el('tr', {},
        el('th', {}, '姓名'), el('th', {}, '性别'), el('th', {}, '班级'), el('th', {}, '学生状态'),
        ...ITEMS.map(it => el('th', {}, it)),
        el('th', {}, '缴费进度'), el('th', {}, '最近登记'), el('th', {}, '经办人'), el('th', {}, '操作')
      )),
      el('tbody', {}, rows.map(s => el('tr', {},
        el('td', {}, el('button', { type: 'button', class: 'link-btn', onclick: () => edit(s.id, true) }, s.name)),
        el('td', {}, s.sex),
        el('td', {}, s.class_name || el('span', { class: 'muted' }, '未分班')),
        el('td', { class: 'nowrap' }, pill(s.status, statusTone(s.status))),
        ...ITEMS.map(it => renderFeeCell(s.fees[it])),
        el('td', { class: 'nowrap' }, s.fee_ok ? pill('必缴已齐', 'ok') : pill(`${s.req_paid}/4 未齐`, s.rec_count ? 'warn' : 'neutral')),
        el('td', { class: 'num muted nowrap' }, fmtDT(s.latest_at) || '未登记'),
        el('td', { class: 'muted nowrap' }, s.latest_by_name || '—'),
        el('td', { class: 'nowrap' }, btn('登记', { size: 'sm', variant: 'outline', onClick: () => edit(s.id, true) }))
      )))
    );
    listWrap.replaceChildren(el('div', { class: 'table-wrap' }, tbl));
  }

  async function loadList() {
    const my = ++loadSeq;
    listWrap.replaceChildren(skeletonRows(4));
    try {
      const j = await api('/api/fees/list');
      if (my !== loadSeq) return;
      allStudents = j.students || [];
      fillSelect(clsSel, '全部班级', j.classes || [], [['__none__', '未分班']]);
      renderTable();
    } catch (e) {
      if (my !== loadSeq) return;
      listWrap.replaceChildren(el('div', { class: 'text-danger' }, e.message));
    }
  }

  async function edit(sid, scroll = false) {
    let j;
    try { j = await api('/api/student/detail', { id: sid }); }
    catch (e) { toast(e.message, 'err'); return; }
    const s = j.student;
    const canEditPaid = has('fee.edit');
    const wasOk = j.fee_ok;

    const rows = ITEMS.map(it => {
      const cur = j.fees.find(f => f.item === it) || { amount: 0, paid: 0, method: '', at: '', by: '', by_name: '' };
      const locked = !!cur.paid && !canEditPaid;
      const amount = el('input', {
        type: 'number', min: '0', max: '100000000', step: '0.01',
        value: cur.amount || 0,
        class: 'input input-sm num',
        style: 'width:112px',
        'aria-label': `${it}金额`,
        disabled: locked,
      });
      const method = el('input', {
        value: cur.method || '',
        placeholder: '如 微信/现金',
        list: 'fee-methods',
        class: 'input input-sm',
        style: 'width:118px',
        'aria-label': `${it}缴费方式`,
      });
      const paid = el('input', {
        type: 'checkbox',
        role: 'switch',
        class: 'toggle-sw',
        checked: !!cur.paid,
        disabled: locked,
        'aria-label': `${it}标记已缴`,
      });
      const paidText = el('span', { class: 'muted', style: 'min-width:34px' }, cur.paid ? '已缴' : '未缴');
      paid.addEventListener('change', () => { paidText.textContent = paid.checked ? '已缴' : '未缴'; });

      const save = btn('保存', {
        size: 'sm',
        onClick: async () => {
          save.disabled = true;
          try {
            const r = await api('/api/fees/set', {
              student_id: sid,
              item: it,
              amount: amount.value === '' ? 0 : Number(amount.value),
              paid: paid.checked,
              method: method.value.trim(),
            });
            toast(`${it} 已保存`, 'ok');
            if (!wasOk && r.fee_ok) {
              celebrate();
              toast('四项必缴费用已全部齐备，可分配宿舍', 'ok', { duration: 4500 });
            }
            edit(sid);
            loadList();
          } catch (e2) { toast(e2.message, 'err'); }
          finally { save.disabled = false; }
        },
      });

      return el('tr', {},
        el('td', { class: 'nowrap' }, el('strong', {}, it), it === '押金' ? el('span', { class: 'muted' }, '（不阻塞分宿）') : null),
        el('td', {}, amount),
        el('td', {}, method),
        el('td', {}, el('label', { class: 'row', style: 'gap:8px;cursor:pointer;flex-wrap:nowrap' }, paid, paidText)),
        el('td', { class: 'nowrap' }, pill(cur.paid ? '已缴' : '未缴', cur.paid ? 'ok' : 'danger')),
        el('td', { class: 'num muted nowrap' }, fmtDT(cur.at) || '未登记'),
        el('td', { class: 'muted nowrap' }, cur.at ? opText(cur) : '—'),
        el('td', { class: 'nowrap' }, locked ? el('span', { class: 'muted' }, '需改额权限') : save)
      );
    });

    const card = el('section', { class: 'panel' },
      el('div', { class: 'panel-head' },
        el('div', { class: 'row' },
          el('h2', { class: 'panel-title' }, `${s.name}（${s.class_name || '未分班'}）`),
          pill(s.status, statusTone(s.status)),
          pill(j.fee_ok ? '必缴四项已齐' : '缴费未齐', j.fee_ok ? 'ok' : 'warn'),
          el('span', { class: 'muted num' }, `实缴合计 ${fmtMoney(j.fees.filter(f => f.paid === 1).reduce((a, b) => a + (Number(b.amount) || 0), 0))}`)
        ),
        el('div', { class: 'row' },
          has('dorm.assign') && j.fee_ok && !j.dorm
            ? btn('去分配宿舍', { size: 'sm', variant: 'outline', iconName: 'bed-double', onClick: () => navigate('#dorm') })
            : null,
          btn('收起', { size: 'sm', variant: 'ghost', iconName: 'x', onClick: () => { editor.replaceChildren(); editor.hidden = true; } })
        )
      ),
      el('div', { class: 'table-wrap' }, el('table', { class: 'tbl' },
        el('thead', {}, el('tr', {},
          el('th', {}, '项目'), el('th', {}, '金额（元）'), el('th', {}, '缴费方式'),
          el('th', {}, '是否已缴'), el('th', {}, '当前状态'), el('th', {}, '最近登记'),
          el('th', {}, '经办人'), el('th', {}, '操作')
        )),
        el('tbody', {}, rows)
      )),
      !canEditPaid ? el('p', { class: 'field-hint', style: 'margin-top:10px' }, '提示：已登记为「已缴」的项目如需更改金额或撤回，需具备「修改缴费金额」权限。') : null
    );
    editor.hidden = false;
    editor.replaceChildren(card);
    pageEnter(card);
    if (scroll) editor.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  kwInput.addEventListener('input', renderTable);
  [feeSel, stSel, sexSel, clsSel].forEach(sel => sel.addEventListener('change', renderTable));

  const listPanel = el('section', { class: 'panel' },
    el('div', { class: 'panel-head' },
      el('div', {},
        el('h2', { class: 'panel-title' }, '学生缴费列表'),
        el('p', { class: 'panel-sub' }, '点击姓名或「登记」即可在上方展开五项费用录入')
      ),
      btn('刷新', { size: 'sm', variant: 'outline', iconName: 'refresh', onClick: loadList })
    ),
    el('div', { class: 'filter-bar' },
      kwInput, feeSel, stSel, sexSel, clsSel,
      btn('重置', {
        size: 'sm', variant: 'ghost',
        onClick: () => { kwInput.value = ''; feeSel.value = ''; stSel.value = ''; sexSel.value = ''; clsSel.value = ''; renderTable(); },
      }),
      countMeta
    ),
    listWrap
  );

  m.append(
    pageHeader('缴费登记', '五项费用人工录入（金额可为 0）；前四项必缴齐后即可参与自动分配宿舍'),
    datalist,
    el('div', { class: 'stack' }, editor, listPanel)
  );
  await loadList();
  if (preId) edit(Number(preId), true);
}
