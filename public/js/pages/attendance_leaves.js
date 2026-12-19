// 考勤刷卡与请假销假页面
import { api, has, fmtDT, fmtTime, todaySh } from '../api.js?v=21';
import { icon } from '../icons.js?v=21';
import { el, btn, pill, pageHeader, pickStudent, emptyState, askConfirm, toast, fillSelect, opText, matchKw } from '../ui.js?v=21';
import { pageEnter, sfx, shake } from '../fx.js?v=21';

export async function attendance(m) {
  const canManual = has('att.manual');
  const dateInput = el('input', { type: 'date', class: 'input', value: todaySh(), 'aria-label': '考勤日期' });
  const input = el('input', {
    class: 'input scan-input',
    placeholder: '刷身份证或输入 18 位号码后回车打卡',
    'aria-label': '刷卡身份证号',
    autocomplete: 'off',
    maxlength: 24,
    autofocus: true,
  });
  const resultWrap = el('div');
  const dayTitle = el('h2', { class: 'panel-title num' }, `${todaySh()} 考勤名单`);
  const daySub = el('p', { class: 'panel-sub num' }, '');
  const dayBody = el('div');
  const aKw = el('input', { type: 'search', class: 'input input-sm filter-kw', placeholder: '搜索姓名、班级、备注或经办人…', 'aria-label': '搜索考勤名单' });
  const aSt = el('select', { class: 'select select-sm', 'aria-label': '按考勤状态筛选' },
    el('option', { value: '' }, '全部考勤状态'),
    el('option', { value: '出勤' }, '出勤'),
    el('option', { value: '请假' }, '请假'),
    el('option', { value: '缺勤' }, '缺勤')
  );
  const aCls = el('select', { class: 'select select-sm', 'aria-label': '按班级筛选' }, el('option', { value: '' }, '全部班级'));
  const aSex = el('select', { class: 'select select-sm', 'aria-label': '按性别筛选' },
    el('option', { value: '' }, '全部性别'),
    el('option', { value: '男' }, '男'),
    el('option', { value: '女' }, '女')
  );
  const aMode = el('select', { class: 'select select-sm', 'aria-label': '按打卡方式筛选' },
    el('option', { value: '' }, '全部方式'),
    el('option', { value: 'scan' }, '刷卡'),
    el('option', { value: 'manual' }, '人工补卡')
  );
  const aMeta = el('span', { class: 'filter-meta num' }, '');
  let dayData = { date: todaySh(), rows: [] };
  let seq = 0;

  async function doTap() {
    const idcard = input.value.trim().toUpperCase();
    input.value = '';
    if (!idcard) { input.focus(); return; }
    try {
      const j = await api('/api/att/tap', { idcard });
      let tone = 'ok';
      if (!j.known || j.refused) { tone = 'danger'; sfx('err'); }
      else if (j.duplicate || j.leave_open) { tone = 'warn'; sfx('warn'); }
      else { sfx('ok'); }

      const card = el('div', { class: 'panel', style: 'margin-top:14px' },
        el('div', { class: 'row', style: 'align-items:flex-start;gap:16px' },
          j.known
            ? (j.has_photo
                ? el('img', { class: 'photo-box', src: `/api/photo?sid=${j.student.id}`, alt: `${j.student.name}照片` })
                : el('div', { class: 'photo-empty' }, icon('user', 24), el('span', {}, '无照片')))
            : el('div', { class: 'photo-empty text-danger' }, icon('alert-triangle', 26), el('span', {}, '非本校')),
          el('div', { class: 'stack-sm', style: 'flex:1;min-width:180px' },
            el('div', { class: 'row' }, pill(j.msg, tone)),
            j.known
              ? el('div', {},
                  el('strong', { style: 'font-size:1.125rem' }, j.student.name),
                  el('div', { class: 'muted', style: 'margin-top:4px' }, `${j.student.sex} · ${j.student.class_name || '未分班'} · ${j.student.status}`),
                  j.leave_open ? el('div', { class: 'text-warn', style: 'margin-top:4px' }, '提醒：该生当前在请假区间内刷卡，请确认是否已销假返校') : null
                )
              : el('p', { class: 'muted', style: 'margin:0' }, '请人工核验该人员身份证件与身份信息。')
          )
        )
      );
      resultWrap.replaceChildren(card);
      pageEnter(card);
      if (j.known && !j.refused && !j.duplicate && dateInput.value === todaySh()) loadDay();
    } catch (e) {
      sfx('err');
      shake(input);
      resultWrap.replaceChildren(el('div', { class: 'notice', style: 'margin-top:14px' }, e.message));
    }
    input.focus();
  }

  function renderDay() {
    const j = dayData;
    const allRows = j.rows || [];
    const present = allRows.filter(r => r.state === '出勤').length;
    const leave = allRows.filter(r => r.state === '请假').length;
    const absent = allRows.filter(r => r.state === '缺勤').length;

    const kw = aKw.value;
    const sv = aSt.value;
    const cl = aCls.value;
    const sx = aSex.value;
    const md = aMode.value;
    const rows = allRows.filter(r => {
      if (sv && r.state !== sv) return false;
      if (cl === '__none__' && r.class_name) return false;
      if (cl && cl !== '__none__' && r.class_name !== cl) return false;
      if (sx && r.sex !== sx) return false;
      if (md === 'scan' && (!r.tap || r.tap.manual)) return false;
      if (md === 'manual' && (!r.tap || !r.tap.manual)) return false;
      return matchKw(kw, r.name, r.class_name, r.tap && r.tap.note, r.tap && r.tap.by_name, r.tap && r.tap.by);
    });
    aMeta.textContent = allRows.length
      ? (rows.length === allRows.length ? `共 ${allRows.length} 人` : `显示 ${rows.length} / ${allRows.length} 人`)
      : '';

    const body = rows.length
      ? el('div', { class: 'table-wrap' }, el('table', { class: 'tbl' },
          el('thead', {}, el('tr', {},
            el('th', {}, '姓名'), el('th', {}, '性别'), el('th', {}, '班级'), el('th', {}, '状态'),
            el('th', {}, '打卡时间（北京时间）'), el('th', {}, '经办人'), el('th', {}, '备注'),
            canManual ? el('th', {}, '补卡') : null
          )),
          el('tbody', {}, rows.map(r => {
            const tone = { '出勤': 'ok', '请假': 'warn', '缺勤': 'danger' }[r.state] || 'neutral';
            return el('tr', {},
              el('td', {}, el('strong', {}, r.name)),
              el('td', {}, r.sex),
              el('td', {}, r.class_name || el('span', { class: 'muted' }, '未分班')),
              el('td', { class: 'nowrap' }, pill(r.state, tone)),
              el('td', { class: 'num muted nowrap' }, r.tap ? fmtTime(r.tap.at) : '未打卡'),
              el('td', { class: 'muted nowrap' }, r.tap ? opText(r.tap) : '—'),
              el('td', { class: 'muted' }, r.tap ? (r.tap.manual ? `[补] ${r.tap.note || ''}` : (r.tap.note || '')) : ''),
              canManual ? el('td', { class: 'nowrap' }, btn(r.tap ? '删卡' : '补卡', {
                size: 'sm',
                variant: r.tap ? 'destructive-outline' : 'outline',
                onClick: async () => {
                  try {
                    if (r.tap) {
                      const ok = await askConfirm('删除打卡记录？', `${r.name} · ${j.date}`, { danger: true, ok: '确认删除' });
                      if (!ok) return;
                      await api('/api/att/manual', { student_id: r.id, date: j.date, remove: true });
                      toast('已删除打卡记录', 'ok');
                    } else {
                      await api('/api/att/manual', { student_id: r.id, date: j.date, note: '人工补卡' });
                      toast(`已为 ${r.name} 补卡`, 'ok');
                    }
                    loadDay();
                  } catch (e) { toast(e.message, 'err'); }
                },
              })) : null
            );
          }))))
      : emptyState(
          'fingerprint',
          allRows.length ? '没有匹配的考勤记录' : '该日暂无应到学生',
          allRows.length ? '尝试清空或调整筛选条件' : '报到中、在训或请假中的学生会自动出现在考勤名单中'
        );

    dayTitle.textContent = `${j.date} 考勤名单`;
    daySub.textContent = `应到 ${allRows.length} · 出勤 ${present} · 请假 ${leave} · 缺勤 ${absent}`;
    dayBody.replaceChildren(body);
  }

  async function loadDay() {
    const my = ++seq;
    const d = dateInput.value || todaySh();
    try {
      const j = await api('/api/att/day?date=' + encodeURIComponent(d));
      if (my !== seq) return;
      dayData = j;
      fillSelect(aCls, '全部班级', [...new Set((j.rows || []).map(r => r.class_name).filter(Boolean))].sort(), [['__none__', '未分班']]);
      renderDay();
    } catch (e) {
      if (my !== seq) return;
      dayBody.replaceChildren(el('div', { class: 'text-danger' }, e.message));
    }
  }

  aKw.addEventListener('input', renderDay);
  [aSt, aCls, aSex, aMode].forEach(s => s.addEventListener('change', renderDay));

  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doTap(); } });
  dateInput.addEventListener('change', loadDay);

  m.append(
    pageHeader('考勤打卡', '光标在输入框内直接刷身份证；历史日期会自动兼容已销假的过往请假单'),
    el('section', { class: 'panel' },
      el('div', { class: 'scan-bar' }, input, btn('打卡', { iconName: 'fingerprint', size: 'lg', onClick: doTap })),
      resultWrap
    ),
    el('div', { class: 'row', style: 'margin:16px 0 12px' },
      el('label', { class: 'muted' }, '查看日期：'), dateInput,
      btn('今天', { size: 'sm', variant: 'outline', onClick: () => { dateInput.value = todaySh(); loadDay(); } })
    ),
    el('section', { class: 'panel' },
      el('div', { class: 'panel-head' }, el('div', {}, dayTitle, daySub)),
      el('div', { class: 'filter-bar' },
        aKw, aSt, aCls, aSex, aMode,
        btn('重置', {
          size: 'sm', variant: 'ghost',
          onClick: () => { aKw.value = ''; aSt.value = ''; aCls.value = ''; aSex.value = ''; aMode.value = ''; renderDay(); },
        }),
        aMeta
      ),
      dayBody
    )
  );
  input.focus();
  await loadDay();
}

export async function leaves(m) {
  const canAdd = has('leave.record');
  const canClose = has('leave.close');
  const leaveTitle = el('h2', { class: 'panel-title' }, '请假单');
  const leaveBody = el('div');

  const lKw = el('input', { type: 'search', class: 'input input-sm filter-kw', placeholder: '搜索学生、班级、事由或经办人…', 'aria-label': '搜索请假单' });
  const lSt = el('select', { class: 'select select-sm', 'aria-label': '按请假状态筛选' },
    el('option', { value: '' }, '全部状态'),
    el('option', { value: 'open' }, '未销假'),
    el('option', { value: 'closed' }, '已销假')
  );
  const lCls = el('select', { class: 'select select-sm', 'aria-label': '按班级筛选' }, el('option', { value: '' }, '全部班级'));
  const lSex = el('select', { class: 'select select-sm', 'aria-label': '按性别筛选' },
    el('option', { value: '' }, '全部性别'),
    el('option', { value: '男' }, '男'),
    el('option', { value: '女' }, '女')
  );
  const lMeta = el('span', { class: 'filter-meta num' }, '');
  let allLeaves = [];

  let selected = null;
  const echo = el('strong', {}, '未选择');
  const from = el('input', { type: 'date', class: 'input', value: todaySh(), 'aria-label': '开始日期' });
  const to = el('input', { type: 'date', class: 'input', value: todaySh(), 'aria-label': '结束日期' });
  const reason = el('input', { class: 'input', placeholder: '请假事由', style: 'min-width:220px;flex:1', 'aria-label': '请假事由' });

  function renderLeaves() {
    const kw = lKw.value;
    const sv = lSt.value;
    const cl = lCls.value;
    const sx = lSex.value;
    const rows = allLeaves.filter(l => {
      if (sv && l.status !== sv) return false;
      if (cl === '__none__' && l.class_name) return false;
      if (cl && cl !== '__none__' && l.class_name !== cl) return false;
      if (sx && l.sex !== sx) return false;
      return matchKw(kw, l.name, l.class_name, l.reason, l.from_d, l.to_d, l.by_name, l.by, l.closed_by_name, l.closed_by);
    });
    lMeta.textContent = allLeaves.length
      ? (rows.length === allLeaves.length ? `共 ${allLeaves.length} 条` : `显示 ${rows.length} / ${allLeaves.length} 条`)
      : '';

    const body = rows.length
      ? el('div', { class: 'table-wrap' }, el('table', { class: 'tbl' },
          el('thead', {}, el('tr', {},
            el('th', {}, '学生'), el('th', {}, '性别'), el('th', {}, '班级'), el('th', {}, '起止日期'),
            el('th', {}, '事由'), el('th', {}, '状态'), el('th', {}, '经办人'), el('th', {}, '销假时间 / 销假人'),
            canClose ? el('th', {}, '操作') : null
          )),
          el('tbody', {}, rows.map(l => el('tr', {},
            el('td', {}, el('strong', {}, l.name)),
            el('td', {}, l.sex || ''),
            el('td', {}, l.class_name || el('span', { class: 'muted' }, '未分班')),
            el('td', { class: 'num nowrap' }, `${l.from_d} 至 ${l.to_d}`),
            el('td', {}, l.reason || el('span', { class: 'muted' }, '未填')),
            el('td', { class: 'nowrap' }, l.status === 'open' ? pill('未销假', 'warn') : pill('已销假', 'ok')),
            el('td', { class: 'muted nowrap' }, opText(l)),
            el('td', { class: 'num muted nowrap' }, l.closed_at
              ? `${fmtDT(l.closed_at)}${l.closed_by_name ? `（${l.closed_by_name}）` : ''}`
              : '—'),
            canClose ? el('td', { class: 'nowrap' }, l.status === 'open' ? btn('销假', {
              size: 'sm',
              onClick: async () => {
                const ok = await askConfirm('确认销假？', `${l.name}（${l.from_d} 至 ${l.to_d}）`, { ok: '确认销假' });
                if (!ok) return;
                try { await api('/api/leave/close', { id: l.id }); toast('已销假', 'ok'); reload(); }
                catch (e) { toast(e.message, 'err'); }
              },
            }) : el('span', { class: 'muted' }, '已完结')) : null
          )))))
      : emptyState(
          'calendar-minus',
          allLeaves.length ? '没有匹配的请假记录' : '暂无请假记录',
          allLeaves.length ? '尝试清空或调整筛选条件' : (canAdd ? '可在上方为学生登记请假' : '当前数据范围内没有请假单')
        );

    leaveTitle.textContent = `请假单（${allLeaves.length} 条）`;
    leaveBody.replaceChildren(body);
  }

  async function reload() {
    try {
      const j = await api('/api/leaves');
      allLeaves = j.leaves || [];
      fillSelect(lCls, '全部班级', [...new Set(allLeaves.map(l => l.class_name).filter(Boolean))].sort(), [['__none__', '未分班']]);
      renderLeaves();
    } catch (e) {
      leaveBody.replaceChildren(el('div', { class: 'text-danger' }, e.message));
    }
  }

  lKw.addEventListener('input', renderLeaves);
  [lSt, lCls, lSex].forEach(s => s.addEventListener('change', renderLeaves));

  const addPanel = canAdd ? el('section', { class: 'panel stack-sm' },
    el('h2', { class: 'panel-title' }, '登记请假'),
    el('div', { class: 'row' },
      pickStudent('搜索请假学生…', s => { selected = s; echo.textContent = `${s.name}（${s.class_name || '未分班'}）`; }),
      el('span', { class: 'muted' }, '已选：', echo)
    ),
    el('div', { class: 'row' }, from, el('span', { class: 'muted' }, '至'), to, reason,
      btn('提交请假', {
        onClick: async () => {
          if (!selected) { toast('请先选择学生', 'warn'); return; }
          if (!from.value || !to.value) { toast('请选择起止日期', 'warn'); return; }
          if (to.value < from.value) { toast('结束日期不能早于开始日期', 'warn'); return; }
          try {
            await api('/api/leave/add', { student_id: selected.id, from: from.value, to: to.value, reason: reason.value.trim() });
            reason.value = '';
            toast('请假已登记', 'ok');
            reload();
          } catch (e) { toast(e.message, 'err'); }
        },
      })
    ),
    el('p', { class: 'field-hint', style: 'margin:0' }, '仅当请假区间覆盖今天时，学生状态会立即切换为「请假中」；未来日期请假不影响今日考勤。')
  ) : null;

  const listPanel = el('section', { class: 'panel' },
    el('div', { class: 'panel-head' }, leaveTitle),
    el('div', { class: 'filter-bar' },
      lKw, lSt, lCls, lSex,
      btn('重置', {
        size: 'sm', variant: 'ghost',
        onClick: () => { lKw.value = ''; lSt.value = ''; lCls.value = ''; lSex.value = ''; renderLeaves(); },
      }),
      lMeta
    ),
    leaveBody
  );

  m.append(...[pageHeader('请假销假', '员工代学生登记请假与返校销假，同一学生日期重叠的未销假单会自动拦截'), addPanel, listPanel].filter(Boolean));
  await reload();
}
