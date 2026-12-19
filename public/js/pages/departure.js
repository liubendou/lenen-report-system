// 离校办理（三步流 + 多条件筛选学生列表 + 经办人显示）
import { api, has, fmtDT, fmtMoney, statusTone } from '../api.js?v=21';
import {
  el, btn, pill, pageHeader, emptyState, skeletonRows, askConfirm, toast,
  STUDENT_STATUSES, fillSelect, opText, matchKw,
} from '../ui.js?v=21';
import { pageEnter, celebrate } from '../fx.js?v=21';

export async function departure(m) {
  const canRefund = has('deposit.refund');
  const panel = el('div', { hidden: true });
  const listWrap = el('div');
  const countMeta = el('span', { class: 'filter-meta num' }, '');

  const kwInput = el('input', {
    type: 'search', class: 'input input-sm filter-kw',
    placeholder: '搜索姓名、手机号、班级、宿舍或经办人…',
    'aria-label': '搜索离校学生',
  });
  const stSel = el('select', { class: 'select select-sm', 'aria-label': '按学生状态筛选' },
    el('option', { value: '' }, '全部状态'),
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
  const supSel = el('select', { class: 'select select-sm', 'aria-label': '按待还物资筛选' },
    el('option', { value: '' }, '全部物资状态'),
    el('option', { value: 'has' }, '有未还物资'),
    el('option', { value: 'clear' }, '无未还物资')
  );
  const cleanSel = el('select', { class: 'select select-sm', 'aria-label': '按卫生检查筛选' },
    el('option', { value: '' }, '全部卫生状态'),
    el('option', { value: 'ok' }, '卫生已通过'),
    el('option', { value: 'no' }, '卫生未通过')
  );

  let allStudents = [];
  let seq = 0;

  function renderTable() {
    const kw = kwInput.value;
    const sv = stSel.value;
    const sx = sexSel.value;
    const cl = clsSel.value;
    const sp = supSel.value;
    const cn = cleanSel.value;

    const rows = allStudents.filter(s => {
      if (sv && s.status !== sv) return false;
      if (sx && s.sex !== sx) return false;
      if (cl === '__none__' && s.class_name) return false;
      if (cl && cl !== '__none__' && s.class_name !== cl) return false;
      if (sp === 'has' && !(s.unreturned > 0)) return false;
      if (sp === 'clear' && s.unreturned > 0) return false;
      if (cn === 'ok' && !s.clean_ok) return false;
      if (cn === 'no' && s.clean_ok) return false;
      return matchKw(kw, s.name, s.phone, s.idcard_mask, s.class_name, s.dorm_label, s.by_name);
    });

    countMeta.textContent = rows.length === allStudents.length ? `共 ${allStudents.length} 人` : `显示 ${rows.length} / ${allStudents.length} 人`;
    if (!rows.length) {
      listWrap.replaceChildren(emptyState(
        'door-open',
        allStudents.length ? '没有匹配的学生记录' : '暂无学生记录',
        allStudents.length ? '尝试清空或调整筛选条件' : '暂无可办理离校的学生'
      ));
      return;
    }

    const tbl = el('table', { class: 'tbl' },
      el('thead', {}, el('tr', {},
        el('th', {}, '姓名'), el('th', {}, '性别'), el('th', {}, '班级'), el('th', {}, '宿舍'),
        el('th', {}, '状态'), el('th', {}, '未还物资'), el('th', {}, '卫生检查'),
        el('th', {}, '押金 / 实退'), el('th', {}, '经办人'), el('th', {}, '操作')
      )),
      el('tbody', {}, rows.map(s => {
        const canProcess = ['在训', '请假中', '离校办理中', '已离校'].includes(s.status);
        const btnLabel = s.status === '离校办理中' ? '继续办理' : (s.status === '已离校' ? '查看' : (canProcess ? '办理离校' : '查看'));
        const depText = s.deposit_paid
          ? (s.done ? `${fmtMoney(s.deposit_amount)} / 退 ${fmtMoney(s.refund)}` : `${fmtMoney(s.deposit_amount)}（待退）`)
          : (s.done ? `未缴 / 退 ¥0` : '未缴');
        return el('tr', {},
          el('td', {}, el('button', { type: 'button', class: 'link-btn', onclick: () => show(s.id, true) }, s.name)),
          el('td', {}, s.sex),
          el('td', {}, s.class_name || el('span', { class: 'muted' }, '未分班')),
          el('td', { class: 'muted nowrap' }, s.dorm_label || '无'),
          el('td', { class: 'nowrap' }, pill(s.status, statusTone(s.status))),
          el('td', { class: 'nowrap' }, s.unreturned > 0 ? pill(`待还 ${s.unreturned}`, 'danger') : pill('已清', 'ok')),
          el('td', { class: 'nowrap' }, ['离校办理中', '已离校'].includes(s.status)
            ? (s.clean_ok ? pill('通过', 'ok') : pill('未通过', 'warn'))
            : el('span', { class: 'muted' }, '—')),
          el('td', { class: 'num muted nowrap' }, depText),
          el('td', { class: 'muted nowrap' }, s.by_name || '—'),
          el('td', { class: 'nowrap' }, btn(btnLabel, {
            size: 'sm',
            variant: s.status === '离校办理中' ? undefined : 'outline',
            onClick: () => show(s.id, true),
          }))
        );
      }))
    );
    listWrap.replaceChildren(el('div', { class: 'table-wrap' }, tbl));
  }

  async function loadList() {
    const my = ++seq;
    listWrap.replaceChildren(skeletonRows(4));
    try {
      const j = await api('/api/depart/list');
      if (my !== seq) return;
      allStudents = j.students || [];
      fillSelect(clsSel, '全部班级', j.classes || [], [['__none__', '未分班']]);
      renderTable();
    } catch (e) {
      if (my !== seq) return;
      listWrap.replaceChildren(el('div', { class: 'text-danger' }, e.message));
    }
  }

  async function show(sid, scroll = false) {
    let j;
    try { j = await api('/api/depart/detail', { student_id: sid }); }
    catch (e) { toast(e.message, 'err'); return; }
    const s = j.student;
    const closeBtn = btn('收起', { size: 'sm', variant: 'ghost', iconName: 'x', onClick: () => { panel.replaceChildren(); panel.hidden = true; } });

    if (s.status === '已离校') {
      const card = el('section', { class: 'panel stack-sm' },
        el('div', { class: 'panel-head', style: 'margin-bottom:0' },
          el('div', { class: 'row' }, el('h2', { class: 'panel-title' }, s.name), pill('已离校', 'ok')),
          closeBtn
        ),
        el('p', { class: 'muted num', style: 'margin:0' },
          j.departure && j.departure.done
            ? `已退押金 ${fmtMoney(j.departure.refund)}${j.departure.refund_note ? `（备注：${j.departure.refund_note}）` : ''}，床位已释放。办理时间：${fmtDT(j.departure.at) || '—'} · 经办人：${opText(j.departure)}`
            : '该生已完成离校。'
        )
      );
      panel.hidden = false;
      panel.replaceChildren(card);
      pageEnter(card);
      if (scroll) panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      return;
    }

    if (!['在训', '请假中', '离校办理中'].includes(s.status)) {
      const card = el('section', { class: 'panel row-between' },
        el('span', {}, `${s.name} 当前状态为「${s.status}」，暂不能办理离校。`),
        closeBtn
      );
      panel.hidden = false;
      panel.replaceChildren(card);
      if (scroll) panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      return;
    }

    const body = [];
    if (s.status !== '离校办理中') {
      body.push(
        el('p', { class: 'muted', style: 'margin:0 0 12px' }, '开始离校后，系统会自动结清该生未销假的请假单，并进入物资收回与卫生检查环节。'),
        btn('开始离校办理', {
          onClick: async () => {
            try { await api('/api/depart/start', { student_id: sid }); toast('已进入离校办理', 'ok'); show(sid); loadList(); }
            catch (e) { toast(e.message, 'err'); }
          },
        })
      );
    } else {
      const supplies = j.supplies || [];
      const blocking = supplies.filter(x => x.status === '已领').length;

      body.push(
        el('h3', { class: 'panel-title' }, `① 物资收回${blocking ? `（待收回 ${blocking} 项）` : '（已清）'}`),
        supplies.length
          ? el('div', { class: 'table-wrap' }, el('table', { class: 'tbl' },
              el('thead', {}, el('tr', {}, el('th', {}, '物资'), el('th', {}, '状态'), el('th', {}, '备注'), el('th', {}, '经办人'), el('th', {}, '操作'))),
              el('tbody', {}, supplies.map(x => {
                const tone = x.status === '已还' ? 'ok' : (x.status === '已领' ? 'danger' : 'neutral');
                return el('tr', {},
                  el('td', {}, x.name, x.archived ? el('span', { class: 'muted' }, '（已归档）') : null),
                  el('td', {}, pill(x.status, tone)),
                  el('td', { class: 'muted' }, x.note || ''),
                  el('td', { class: 'muted nowrap' }, x.at ? opText(x) : '—'),
                  el('td', {}, x.status === '已领' ? btn('确认收回', {
                    size: 'sm', variant: 'outline',
                    onClick: async () => {
                      try { await api('/api/depart/supply', { student_id: sid, item_id: x.item_id }); toast(`已收回「${x.name}」`, 'ok'); show(sid); loadList(); }
                      catch (e) { toast(e.message, 'err'); }
                    },
                  }) : el('span', { class: 'muted' }, x.status === '已还' ? '已收回' : '无需收回'))
                );
              }))))
          : el('p', { class: 'muted', style: 'margin:0' }, '该生无物资领取记录，无需收回。'),
        el('p', { class: 'field-hint', style: 'margin:0' }, '仅状态为「已领」的物资会阻塞退押金；「未领」「缺」与未登记项不阻塞。'),
        el('hr', { class: 'divider' }),

        el('h3', { class: 'panel-title' }, '② 卫生检查'),
        el('div', { class: 'row' },
          j.departure.clean_ok ? pill('检查通过', 'ok') : pill('未通过 / 未检查', 'danger'),
          j.departure.clean_note ? el('span', { class: 'muted' }, `备注：${j.departure.clean_note}`) : null,
          j.departure.at ? el('span', { class: 'muted' }, `最近经办：${opText(j.departure)}`) : null
        )
      );

      const cleanNote = el('input', { class: 'input', value: j.departure.clean_note || '', placeholder: '卫生检查备注（可选）', style: 'min-width:240px' });
      body.push(
        el('div', { class: 'row' },
          cleanNote,
          btn('通过', {
            variant: 'outline',
            onClick: async () => {
              try { await api('/api/depart/clean', { student_id: sid, pass: true, note: cleanNote.value.trim() }); toast('卫生检查已通过', 'ok'); show(sid); loadList(); }
              catch (e) { toast(e.message, 'err'); }
            },
          }),
          btn('不通过（返工）', {
            variant: 'destructive-outline',
            onClick: async () => {
              try { await api('/api/depart/clean', { student_id: sid, pass: false, note: cleanNote.value.trim() }); toast('已标记卫生不通过', 'warn'); show(sid); loadList(); }
              catch (e) { toast(e.message, 'err'); }
            },
          })
        ),
        el('hr', { class: 'divider' }),

        el('h3', { class: 'panel-title' }, '③ 退还押金')
      );

      const paidDeposit = j.deposit && j.deposit.paid ? (Number(j.deposit.amount) || 0) : 0;
      const refundInput = el('input', {
        type: 'number', min: '0', max: String(paidDeposit), step: '0.01',
        value: String(paidDeposit), class: 'input num', style: 'width:130px',
        'aria-label': '实退押金金额', disabled: !canRefund,
      });
      const refundNote = el('input', {
        class: 'input', placeholder: '扣损或退款备注（将写入财务流水）',
        style: 'min-width:240px;flex:1', disabled: !canRefund,
      });

      body.push(
        el('p', { class: 'num', style: 'margin:0' },
          j.deposit
            ? `原押金登记：${fmtMoney(j.deposit.amount)}（${j.deposit.paid ? '已缴，最高可退 ' + fmtMoney(paidDeposit) : '未缴，仅可退 ¥0'}）`
            : '原押金登记：未登记（仅可退 ¥0）'
        ),
        j.dorm ? el('p', { class: 'muted', style: 'margin:0' }, `当前宿舍：${j.dorm.building} ${j.dorm.floor}层 ${j.dorm.room}（退押金后自动释放）`) : null,
        el('div', { class: 'row' },
          el('label', { class: 'muted' }, '实退金额：'), refundInput, refundNote
        ),
        canRefund ? btn('确认退押金并完成离校', {
          variant: 'destructive',
          onClick: async () => {
            const val = refundInput.value === '' ? 0 : Number(refundInput.value);
            const ok = await askConfirm(
              '确认退押金并完成离校？',
              `实退 ${fmtMoney(val)}${refundNote.value.trim() ? `（备注：${refundNote.value.trim()}）` : ''}。操作后将自动释放床位并改为已离校，不可撤销。`,
              { danger: true, ok: '确认退押金' }
            );
            if (!ok) return;
            try {
              await api('/api/depart/refund', { student_id: sid, refund: val, refund_note: refundNote.value.trim() });
              celebrate();
              toast(`${s.name} 已完成离校办理`, 'ok');
              show(sid);
              loadList();
            } catch (e) { toast(e.message, 'err'); }
          },
        }) : el('p', { class: 'text-warn', style: 'margin:0' }, '当前账号缺少「退还押金」权限，请交由校长或财务完成最后一步。')
      );
    }

    const card = el('section', { class: 'panel stack-sm' },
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

  kwInput.addEventListener('input', renderTable);
  [stSel, sexSel, clsSel, supSel, cleanSel].forEach(sel => sel.addEventListener('change', renderTable));

  m.append(
    pageHeader('离校办理', '依次完成物资收回、卫生检查与退押金；下方展示全员离校状态与经办人'),
    el('div', { class: 'stack' },
      panel,
      el('section', { class: 'panel' },
        el('div', { class: 'panel-head' },
          el('div', {},
            el('h2', { class: 'panel-title' }, '学生离校列表'),
            el('p', { class: 'panel-sub' }, '「离校办理中」优先置顶；支持按状态、未还物资、卫生检查、班级与经办人筛选')
          ),
          btn('刷新', { size: 'sm', variant: 'outline', iconName: 'refresh', onClick: loadList })
        ),
        el('div', { class: 'filter-bar' },
          kwInput, stSel, sexSel, clsSel, supSel, cleanSel,
          btn('重置', {
            size: 'sm', variant: 'ghost',
            onClick: () => { kwInput.value = ''; stSel.value = ''; sexSel.value = ''; clsSel.value = ''; supSel.value = ''; cleanSel.value = ''; renderTable(); },
          }),
          countMeta
        ),
        listWrap
      )
    )
  );
  await loadList();
}
