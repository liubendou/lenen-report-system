// 离校办理：3 步进度条 + 一键收回全部物资 + 撤销离校 + 批量开始离校 + 押金汇总
import { api, state, has, fmtDT, fmtMoney, statusTone, getHashParams, onDataChange } from '../api.js';
import {
  el, btn, pill, pageHeader, askConfirm, openDialog, toast,
  fillSelect, opText, matchKw, quickPillsBar, runAction, truncatedNotice,
} from '../ui.js';
import { createDataTable, densityButton } from '../table.js';
import { pageEnter, celebrate, sfx } from '../fx.js';

export async function departure(m) {
  const canRefund = has('deposit.refund');
  const canProcess = has('depart.process');
  const hp = getHashParams();
  const panel = el('div', { hidden: true });
  const kpiWrap = el('div', { class: 'grid-kpi' });
  const qpHost = el('div');
  const truncHost = el('div');
  const countMeta = el('span', { class: 'filter-meta num' }, '');

  const kwInput = el('input', { type: 'search', class: 'input input-sm filter-kw', placeholder: '搜索姓名、手机、班级、宿舍或经办人…' });
  const sexSel = el('select', { class: 'select select-sm' }, el('option', { value: '' }, '全部性别'), el('option', { value: '男' }, '男'), el('option', { value: '女' }, '女'));
  const clsSel = el('select', { class: 'select select-sm' }, el('option', { value: '' }, '全部班级'));

  let allStudents = [];
  let depQuick = 'all';
  let seq = 0;

  const dt = createDataTable({
    selectable: true,
    bulkActions: [
      {
        label: '批量开始离校', iconName: 'door-open', variant: 'primary',
        onClick: async (ids, _, clear) => {
          if (!(await askConfirm('批量开始离校？', `将为所选 ${ids.length} 名在训/请假中学生进入离校办理流程（未销假单自动结清）。`))) return;
          const r = await runAction(null, () => api('/api/depart/batch-start', { student_ids: ids }), {
            okMsg: res => `已开始 ${res.started} 人${res.skipped ? `，跳过 ${res.skipped} 人` : ''}`,
          });
          if (r !== undefined) {
            clear();
            loadList(true);
          }
        },
      },
    ],
    columns: [
      { key: 'name', label: '姓名', sortable: true, render: s => el('button', { type: 'button', class: 'link-btn', onclick: () => show(s.id, true) }, s.name) },
      { key: 'sex', label: '性别', sortable: true },
      { key: 'class_name', label: '班级', sortable: true, render: s => s.class_name || el('span', { class: 'muted' }, '未分班') },
      { key: 'dorm_label', label: '宿舍', sortable: true, class: 'muted nowrap', render: s => s.dorm_label || '无' },
      { key: 'status', label: '状态', sortable: true, render: s => pill(s.status, statusTone(s.status)) },
      { key: 'unreturned', label: '未还物资', sortable: true, render: s => s.unreturned > 0 ? pill(`待还 ${s.unreturned}`, 'danger') : pill('已清', 'ok') },
      {
        key: 'clean_ok', label: '卫生', sortable: true,
        render: s => ['离校办理中', '已离校'].includes(s.status) ? (s.clean_ok ? pill('通过', 'ok') : pill('未通过', 'warn')) : el('span', { class: 'muted' }, '—'),
      },
      {
        key: 'deposit', label: '押金 / 实退', class: 'num muted nowrap',
        render: s => s.deposit_paid
          ? (s.done ? `${fmtMoney(s.deposit_amount)} / 退 ${fmtMoney(s.refund)}` : `${fmtMoney(s.deposit_amount)}（待退）`)
          : (s.done ? '未缴 / 退 ¥0' : '未缴'),
      },
      { key: 'by_name', label: '经办人', class: 'muted nowrap', render: s => s.by_name || '—' },
      {
        key: 'ops', label: '操作', class: 'nowrap',
        render: s => btn(s.status === '离校办理中' ? '继续办理' : (s.status === '已离校' ? '查看' : (['在训', '请假中'].includes(s.status) ? '办理离校' : '查看')), {
          size: 'sm', variant: s.status === '离校办理中' ? undefined : 'outline',
          onClick: () => show(s.id, true),
        }),
      },
    ],
    emptyIcon: 'door-open',
    emptyTitle: '没有匹配的离校记录',
  });

  function renderKpis() {
    const ing = allStudents.filter(s => s.status === '离校办理中').length;
    const ready = allStudents.filter(s => s.status === '离校办理中' && s.unreturned === 0 && s.clean_ok).length;
    const doneRows = allStudents.filter(s => s.done);
    const depOrig = doneRows.filter(s => s.deposit_paid).reduce((a, b) => a + (Number(b.deposit_amount) || 0), 0);
    const depRef = doneRows.reduce((a, b) => a + (Number(b.refund) || 0), 0);
    kpiWrap.replaceChildren(
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '离校办理中'), el('div', { class: 'kpi-val' }, `${ing}`), el('div', { class: 'kpi-sub num' }, `可退押金 ${ready} 人`)),
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '已办结离校'), el('div', { class: 'kpi-val' }, `${doneRows.length}`)),
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '累计实退押金'), el('div', { class: 'kpi-val' }, fmtMoney(depRef))),
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '累计扣损留存'), el('div', { class: 'kpi-val' }, fmtMoney(Math.max(0, depOrig - depRef))))
    );
  }

  function renderPills() {
    qpHost.replaceChildren(quickPillsBar([
      { key: 'all', label: '全部', count: allStudents.length },
      { key: 'ing', label: '离校办理中', tone: 'warn', count: allStudents.filter(s => s.status === '离校办理中').length },
      { key: 'ready', label: '可退押金', tone: 'ok', count: allStudents.filter(s => s.status === '离校办理中' && s.unreturned === 0 && s.clean_ok).length },
      { key: 'unret', label: '有未还物资', tone: 'danger', count: allStudents.filter(s => s.unreturned > 0).length },
      { key: 'done', label: '已离校', count: allStudents.filter(s => s.status === '已离校').length },
    ], depQuick, k => { depQuick = k; renderTable(true); }));
  }

  function renderTable(resetPage = false) {
    const rows = allStudents.filter(s => {
      if (depQuick === 'ing' && s.status !== '离校办理中') return false;
      if (depQuick === 'ready' && !(s.status === '离校办理中' && s.unreturned === 0 && s.clean_ok)) return false;
      if (depQuick === 'unret' && !(s.unreturned > 0)) return false;
      if (depQuick === 'done' && s.status !== '已离校') return false;
      if (sexSel.value && s.sex !== sexSel.value) return false;
      if (clsSel.value === '__none__' && s.class_name) return false;
      if (clsSel.value && clsSel.value !== '__none__' && s.class_name !== clsSel.value) return false;
      return matchKw(kwInput.value, s.name, s.phone, s.idcard_mask, s.class_name, s.dorm_label, s.by_name);
    });
    countMeta.textContent = `显示 ${rows.length} / ${allStudents.length} 人`;
    dt.setRows(rows, { resetPage });
  }

  function openSupplyUndoDialog(sid, studentName, item) {
    const reasonInp = el('input', {
      class: 'input',
      maxlength: 120,
      placeholder: '必填：请说明撤回原因（如误点已收回）',
    });
    const presets = ['误点已收回', '学生暂未归还', '拿错物品需重收'];
    openDialog({
      title: `撤回物资收回：${item.name}`,
      description: `将 ${studentName} 的「${item.name}」从已收回撤回为已领，系统会同步扣回 1 件库存并记录修正流水。`,
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap' },
          ...presets.map(p => btn(p, {
            size: 'sm', variant: 'outline',
            onClick: () => { reasonInp.value = p; reasonInp.focus(); },
          }))
        ),
        el('div', { class: 'field' }, el('label', {}, '撤回原因（必填）'), reasonInp)
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '确认撤回',
          variant: 'destructive',
          onClick: async ({ event }) => {
            const target = event && event.currentTarget;
            const reason = reasonInp.value.trim();
            if (!reason) { toast('请填写撤回原因', 'warn'); reasonInp.focus(); return false; }
            const res = await runAction(target, () => api('/api/depart/supply-undo', {
              student_id: sid,
              item_id: item.item_id,
              reason,
            }), {
              okMsg: `已撤回「${item.name}」收回状态，库存已同步扣回`,
            });
            if (res === undefined) return false;
            show(sid);
            loadList(true);
          },
        },
      ],
    });
    setTimeout(() => reasonInp.focus(), 30);
  }

  async function show(sid, scroll = false) {
    let j;
    try { j = await api('/api/depart/detail', { student_id: sid }); }
    catch (e) { toast(e.message, 'err'); return; }
    const s = j.student;
    const closeBtn = btn('收起', { size: 'sm', variant: 'ghost', iconName: 'x', onClick: () => { panel.replaceChildren(); panel.hidden = true; } });
    const body = [];

    if (s.status === '已离校') {
      body.push(el('p', { class: 'muted num', style: 'margin:0' },
        j.departure && j.departure.done
          ? `已退押金 ${fmtMoney(j.departure.refund)}${j.departure.refund_note ? `（${j.departure.refund_note}）` : ''}，床位已释放。办理时间：${fmtDT(j.departure.at)} · 经办人：${opText(j.departure)}`
          : '该生已完成离校。'
      ));
    } else if (!['在训', '请假中', '离校办理中'].includes(s.status)) {
      body.push(el('p', { class: 'muted', style: 'margin:0' }, `${s.name} 当前状态为「${s.status}」，暂不能办理离校。`));
    } else if (s.status !== '离校办理中') {
      body.push(
        el('p', { class: 'muted', style: 'margin:0 0 12px' }, '开始离校后，系统自动结清该生未销假的请假单，进入物资收回与卫生检查环节。'),
        btn('开始离校办理', {
          iconName: 'door-open',
          onClick: async (ev) => {
            const res = await runAction(ev.currentTarget, () => api('/api/depart/start', { student_id: sid }), { okMsg: '已进入离校办理' });
            if (res !== undefined) { show(sid); loadList(true); }
          },
        })
      );
    } else {
      const sups = j.supplies || [];
      const blocking = sups.filter(x => x.status === '已领').length;
      const cleanOk = !!j.departure.clean_ok;
      body.push(
        el('div', { class: 'stepper' },
          el('div', { class: `step-btn ${blocking === 0 ? 'is-done' : 'is-active'}` }, el('span', { class: 'step-num' }, blocking === 0 ? '✓' : '1'), el('span', {}, `物资收回${blocking ? `（剩 ${blocking}）` : ''}`)),
          el('div', { class: `step-btn ${cleanOk ? 'is-done' : (blocking === 0 ? 'is-active' : '')}` }, el('span', { class: 'step-num' }, cleanOk ? '✓' : '2'), el('span', {}, '卫生检查')),
          el('div', { class: `step-btn ${blocking === 0 && cleanOk ? 'is-active' : ''}` }, el('span', { class: 'step-num' }, '3'), el('span', {}, '退还押金'))
        ),
        el('div', { class: 'row-between' },
          el('h3', { class: 'panel-title' }, '① 物资收回'),
          blocking > 0 ? btn(`一键收回全部 (${blocking} 项)`, {
            size: 'sm', iconName: 'check-check',
            onClick: async (ev) => {
              const r = await runAction(ev.currentTarget, () => api('/api/depart/supply-all', { student_id: sid }), {
                okMsg: res => `已一键收回 ${res.count} 项物资`,
              });
              if (r !== undefined) { sfx('ok'); show(sid); loadList(true); }
            },
          }) : null
        ),
        sups.length ? el('div', { class: 'table-wrap' }, el('table', { class: 'tbl' },
          el('thead', {}, el('tr', {}, el('th', {}, '物资'), el('th', {}, '状态'), el('th', {}, '备注'), el('th', {}, '经办'), el('th', {}, '操作'))),
          el('tbody', {}, sups.map(x => el('tr', {},
            el('td', {}, x.name, x.archived ? el('span', { class: 'muted' }, '（归档）') : null),
            el('td', {}, pill(x.status, x.status === '已还' ? 'ok' : (x.status === '已领' ? 'danger' : 'neutral'))),
            el('td', { class: 'muted' }, x.note || ''),
            el('td', { class: 'muted nowrap' }, x.at ? opText(x) : '—'),
            el('td', {}, x.status === '已领' ? btn('确认收回', {
              size: 'sm', variant: 'outline',
              onClick: async (ev) => {
                const res = await runAction(ev.currentTarget, () => api('/api/depart/supply', { student_id: sid, item_id: x.item_id }), { okMsg: `已收回「${x.name}」` });
                if (res !== undefined) { show(sid); loadList(true); }
              },
            }) : (x.status === '已还'
              ? el('div', { class: 'row gap-1' },
                  el('span', { class: 'muted' }, '已收回'),
                  (!j.departure.done && canProcess) ? btn('撤回', {
                    size: 'sm',
                    variant: 'ghost',
                    iconName: 'rotate-ccw',
                    title: '误操作撤回收回（库存同步扣回）',
                    onClick: () => openSupplyUndoDialog(sid, s.name, x),
                  }) : null
                )
              : el('span', { class: 'muted' }, '无需收回')))
          )))
        )) : el('p', { class: 'muted' }, '无物资领取记录，无需收回'),
        el('hr', { class: 'divider' }),
        el('h3', { class: 'panel-title' }, '② 卫生检查')
      );
      const cleanNote = el('input', { class: 'input input-sm', value: j.departure.clean_note || '', placeholder: '卫生备注（可选）', style: 'min-width:220px' });
      body.push(
        el('div', { class: 'row' },
          cleanOk ? pill('已通过', 'ok') : pill('未通过 / 未检', 'danger'),
          cleanNote,
          btn('通过', {
            size: 'sm', variant: 'outline',
            onClick: async (ev) => {
              const res = await runAction(ev.currentTarget, () => api('/api/depart/clean', { student_id: sid, pass: true, note: cleanNote.value.trim() }), { okMsg: '卫生已通过' });
              if (res !== undefined) { sfx('ok'); show(sid); loadList(true); }
            },
          }),
          btn('不通过', {
            size: 'sm', variant: 'destructive-outline',
            onClick: async (ev) => {
              const res = await runAction(ev.currentTarget, () => api('/api/depart/clean', { student_id: sid, pass: false, note: cleanNote.value.trim() }));
              if (res !== undefined) { toast('已标记不通过', 'warn'); show(sid); loadList(true); }
            },
          })
        ),
        el('hr', { class: 'divider' }),
        el('h3', { class: 'panel-title' }, '③ 退还押金')
      );
      const paidDep = j.deposit && j.deposit.paid ? (Number(j.deposit.amount) || 0) : 0;
      const refInp = el('input', { type: 'number', min: '0', max: String(paidDep), step: '0.01', value: String(paidDep), class: 'input input-sm num', style: 'width:120px', disabled: !canRefund });
      const refNote = el('input', { class: 'input input-sm', placeholder: '扣损或退款备注', style: 'min-width:220px;flex:1', disabled: !canRefund });
      body.push(
        el('p', { class: 'num muted', style: 'margin:0' }, `原押金：${j.deposit ? `${fmtMoney(j.deposit.amount)}（${j.deposit.paid ? '已缴，最高可退 ' + fmtMoney(paidDep) : '未缴'}）` : '未登记'}${j.dorm ? ` · 宿舍 ${j.dorm.building} ${j.dorm.room}（完成后自动释放）` : ''}`),
        el('div', { class: 'row' }, el('label', { class: 'muted' }, '实退金额：'), refInp, refNote),
        el('div', { class: 'row-between' },
          canRefund ? btn('确认退押金并完成离校', {
            variant: 'destructive',
            disabled: blocking > 0 || !cleanOk,
            onClick: async (ev) => {
              const btnEl = ev.currentTarget;
              const val = refInp.value === '' ? 0 : Number(refInp.value);
              if (!(await askConfirm('确认退押金并完成离校？', `实退 ${fmtMoney(val)}，操作后自动释放床位且不可撤销。`, { danger: true, ok: '确认退押金' }))) return;
              const res = await runAction(btnEl, () => api('/api/depart/refund', { student_id: sid, refund: val, refund_note: refNote.value.trim() }), {
                okMsg: `${s.name} 已完成离校`,
              });
              if (res !== undefined) {
                celebrate();
                sfx('ok');
                show(sid);
                loadList(true);
              }
            },
          }) : el('span', { class: 'text-warn' }, '缺少「退还押金」权限，请交由财务/校长完成'),
          btn('撤销离校办理', {
            size: 'sm', variant: 'ghost', iconName: 'undo-2',
            onClick: async (ev) => {
              const btnEl = ev.currentTarget;
              if (!(await askConfirm('撤销离校办理？', `将 ${s.name} 退回「在训」状态。`))) return;
              const res = await runAction(btnEl, () => api('/api/depart/cancel', { student_id: sid }), { okMsg: '已撤销离校办理' });
              if (res !== undefined) {
                panel.hidden = true;
                loadList(true);
              }
            },
          })
        )
      );
    }

    const card = el('section', { class: 'panel stack-sm', style: 'border-color:var(--primary)' },
      el('div', { class: 'panel-head', style: 'margin-bottom:0' },
        el('div', { class: 'row' }, el('h2', { class: 'panel-title' }, `${s.name}（${s.class_name || '未分班'}）`), pill(s.status, statusTone(s.status))),
        closeBtn
      ),
      ...body
    );
    panel.hidden = false;
    panel.replaceChildren(card);
    pageEnter(card);
    if (scroll) panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  async function loadList(silent = false) {
    const my = ++seq;
    try {
      const j = await api('/api/depart/list', undefined, 'GET', { silent });
      if (my !== seq) return;
      allStudents = j.students || [];
      const tn = truncatedNotice(j);
      truncHost.replaceChildren(...(tn ? [tn] : []));
      fillSelect(clsSel, '全部班级', j.classes || [], [['__none__', '未分班']]);
      renderKpis();
      renderPills();
      renderTable(false);
    } catch (e) { if (my === seq) toast(e.message, 'err'); }
  }

  kwInput.addEventListener('input', () => renderTable(true));
  [sexSel, clsSel].forEach(s => s.addEventListener('change', () => renderTable(true)));
  const unsub = onDataChange(['depart', 'students', 'supplies'], () => loadList(true));
  state.cleanup = () => unsub();

  m.append(
    pageHeader('离校办理', '三步可视化流程，支持一键收回全部物资、撤销误点离校与勾选批量开始离校'),
    el('div', { class: 'stack' },
      kpiWrap,
      panel,
      el('section', { class: 'panel' },
        qpHost,
        el('div', { class: 'filter-bar' },
          kwInput, sexSel, clsSel,
          btn('重置', {
            size: 'sm', variant: 'ghost', className: 'btn-reset',
            onClick: () => {
              kwInput.value = ''; sexSel.value = ''; clsSel.value = ''; depQuick = 'all';
              renderPills();
              renderTable(true);
            },
          }),
          densityButton(),
          btn('刷新', { size: 'sm', variant: 'outline', iconName: 'refresh', onClick: () => loadList(false) }),
          countMeta
        ),
        truncHost,
        dt.el
      )
    )
  );
  await loadList(false);
  const preSid = Number(hp.get('sid') || 0);
  if (preSid) show(preSid, true);
}
