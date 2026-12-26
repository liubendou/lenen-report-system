// 考勤与请假中心（3 页签：刷卡打卡 | 考勤上报 | 请假销假）+ 向后兼容 leaves(m)
import {
  api, state, has, fmtDT, fmtTime, todaySh, photoUrl, getClasses,
  downloadFile, getHashParams, setHashParams, onDataChange,
} from '../api.js';
import { icon } from '../icons.js';
import {
  el, btn, pill, pageHeader, emptyState, skeletonRows, pickStudent, askConfirm, openDialog, toast,
  fillSelect, opText, matchKw, quickPillsBar, segControl, runAction, truncatedNotice,
} from '../ui.js';
import { createDataTable, densityButton } from '../table.js';
import { parseScanInput, attachGlobalScanner } from '../scanner.js';
import { subscribeIdCardReader, createReaderStatusPill } from '../idcard_reader.js';
import { printTableSheet } from '../print.js';
import { pageEnter, sfx, shake, speak, isTtsEnabled, toggleTts } from '../fx.js';

const ATT_PERIODS = ['早自习', '上午', '下午', '晚自习', '查寝'];
const ATT_STATES = [
  { key: '出勤', label: '出勤', cls: 'att-st-present' },
  { key: '缺勤', label: '缺勤', cls: 'att-st-absent' },
  { key: '迟到', label: '迟到', cls: 'att-st-late' },
  { key: '请假', label: '请假', cls: 'att-st-leave' },
];

/* ---- 页签 1：刷卡打卡 ---- */
async function mountCheckinTab(m, hp) {
  const canManual = has('att.manual');
  const canLeave = has('leave.record');
  const canExport = has('report.export');

  const dateInput = el('input', { type: 'date', class: 'input input-sm', value: hp.get('date') || todaySh(), 'aria-label': '考勤日期' });
  const input = el('input', {
    class: 'input scan-input',
    placeholder: '刷二代身份证 / 校园卡 / 输入报到号后回车打卡（支持全局持续监听）',
    'aria-label': '刷卡身份证号或校园卡号',
    autocomplete: 'off',
    maxlength: 60,
    autofocus: true,
  });
  const resultWrap = el('div');
  const kpiWrap = el('div', { class: 'grid-kpi' });
  const qpHost = el('div');
  const countMeta = el('span', { class: 'filter-meta num' }, '');
  const aKw = el('input', { type: 'search', class: 'input input-sm filter-kw', placeholder: '搜索姓名、手机、班级、备注或经办人…' });
  const aCls = el('select', { class: 'select select-sm' }, el('option', { value: '' }, '全部班级'));
  const aSex = el('select', { class: 'select select-sm' }, el('option', { value: '' }, '全部性别'), el('option', { value: '男' }, '男'), el('option', { value: '女' }, '女'));

  let dayData = { date: dateInput.value, late_time: '', rows: [], recent: [] };
  let attQuick = hp.get('state') || 'all';
  let seq = 0;
  let scanLive = true;
  let kioskEl = null;
  let kioskStage = null;
  let kioskFeed = null;

  function openQuickLeave(row) {
    const from = el('input', { type: 'date', class: 'input', value: dayData.date });
    const to = el('input', { type: 'date', class: 'input', value: dayData.date });
    const reason = el('input', { class: 'input', placeholder: '事由（如 病假/事假）' });
    openDialog({
      title: `代登记请假：${row.name}`,
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'grid-2' }, el('div', { class: 'field' }, el('label', {}, '开始日期'), from), el('div', { class: 'field' }, el('label', {}, '结束日期'), to)),
        el('div', { class: 'field' }, el('label', {}, '事由'), reason)
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '确认请假', variant: 'primary',
          onClick: async ({ event }) => {
            const res = await runAction(event && event.currentTarget, () => api('/api/leave/add', { student_id: row.id, from: from.value, to: to.value, reason: reason.value.trim() }), {
              okMsg: `已为 ${row.name} 登记请假`,
            });
            if (res === undefined) return false;
            loadDay(true);
          },
        },
      ],
    });
  }

  function renderKioskFeed() {
    if (!kioskFeed) return;
    const list = dayData.recent || [];
    kioskFeed.replaceChildren(...(list.length ? list.map(x => el('div', { class: 'kiosk-feed-item' },
      el('div', {}, el('strong', {}, x.name), el('span', { class: 'muted', style: 'margin-left:6px' }, x.class_name || '未分班')),
      el('div', { class: 'row', style: 'gap:4px' },
        x.is_late ? pill('迟到', 'warn') : null,
        x.leave_open ? pill('请假中', 'warn') : null,
        el('span', { class: 'num muted' }, fmtTime(x.at))
      )
    )) : [el('p', { class: 'muted', style: 'text-align:center;margin-top:20px' }, '今日暂无刷卡记录')]));
  }

  function updateKioskStage(j, tone, errMsg) {
    if (!kioskStage) return;
    kioskStage.dataset.tone = tone || '';
    if (errMsg) {
      kioskStage.replaceChildren(icon('alert-triangle', 56), el('div', { class: 'kiosk-msg text-danger' }, errMsg));
      return;
    }
    if (!j.known) {
      kioskStage.replaceChildren(
        icon('x-circle', 64),
        el('h2', { class: 'kiosk-name text-danger' }, '非本校人员'),
        el('div', { class: 'kiosk-msg' }, j.msg)
      );
      return;
    }
    kioskStage.replaceChildren(...[
      j.has_photo
        ? el('img', { class: 'kiosk-photo', src: photoUrl(j.student.id), alt: j.student.name })
        : el('div', { class: 'kiosk-photo photo-empty' }, icon('user', 48), el('span', {}, '无照片')),
      el('h2', { class: 'kiosk-name' }, j.student.name),
      el('div', { class: 'muted', style: 'font-size:1.1rem' }, `${j.student.sex} · ${j.student.class_name || '未分班'} · ${j.student.status}`),
      pill(j.msg, tone),
      j.leave_open ? el('div', { class: 'text-warn', style: 'font-weight:600' }, '提醒：该生当前处于请假区间，请确认是否销假返校') : null,
    ].filter(Boolean));
  }

  function closeKiosk() {
    if (kioskEl) { kioskEl.remove(); kioskEl = null; kioskStage = null; kioskFeed = null; }
  }

  function openKiosk() {
    if (kioskEl) return;
    const kInput = el('input', {
      class: 'input scan-input', placeholder: '直接刷二代身份证 / 校园卡（无需点框）…',
      style: 'max-width:360px;min-height:40px',
      onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); const v = kInput.value; kInput.value = ''; doTap(v); } },
    });
    const ttsBtn = btn(isTtsEnabled() ? '语音播报：开' : '语音播报：关', {
      size: 'sm', variant: 'outline', iconName: isTtsEnabled() ? 'volume-2' : 'volume-x',
      onClick: () => {
        const on = toggleTts();
        ttsBtn.replaceChildren(icon(on ? 'volume-2' : 'volume-x', 15), el('span', {}, on ? '语音播报：开' : '语音播报：关'));
      },
    });
    kioskStage = el('div', { class: 'kiosk-stage' },
      icon('scan-line', 64),
      el('h2', { class: 'kiosk-name', style: 'font-size:1.75rem' }, '请刷二代身份证或校园卡打卡'),
      el('div', { class: 'muted' }, `${todaySh()} · ${state.settings.org_name || '乐恩教育'}${dayData.late_time ? ` · 迟到线 ${dayData.late_time}` : ''}`)
    );
    kioskFeed = el('div', { class: 'kiosk-feed-list' });
    const statLbl = el('span', { class: 'muted num' }, '');
    const updStat = () => {
      const p = dayData.rows.filter(r => r.state === '出勤').length;
      statLbl.textContent = `已到 ${p} / ${dayData.rows.length}`;
    };
    updStat();
    kioskEl = el('div', { class: 'kiosk-overlay' },
      el('div', { class: 'row-between' },
        el('div', { class: 'row', style: 'gap:12px' },
          el('strong', { style: 'font-size:1.1rem' }, '全屏门禁打卡模式'),
          statLbl
        ),
        el('div', { class: 'row', style: 'gap:8px' },
          kInput,
          ttsBtn,
          btn('退出全屏', { size: 'sm', variant: 'outline', iconName: 'minimize-2', onClick: closeKiosk })
        )
      ),
      el('div', { class: 'kiosk-grid' },
        kioskStage,
        el('aside', { class: 'kiosk-feed' }, el('strong', {}, '最近刷卡流水'), kioskFeed)
      )
    );
    kioskEl.updStat = updStat;
    document.body.appendChild(kioskEl);
    renderKioskFeed();
    setTimeout(() => kInput.focus(), 30);
  }

  async function doTap(raw) {
    const val = raw !== undefined ? raw : input.value;
    if (raw === undefined) input.value = '';
    const parsed = parseScanInput(val);
    const idcard = parsed ? parsed.idcard : String(val || '').trim().toUpperCase();
    if (!idcard) { input.focus(); return; }
    try {
      const j = await api('/api/att/tap', { idcard });
      let tone = 'ok';
      if (!j.known || j.refused) { tone = 'danger'; sfx('err'); speak(j.known ? `${j.student.name}，已离校，拒绝通行` : '非本校人员，请核验'); }
      else if (j.duplicate || j.leave_open || j.is_late) {
        tone = 'warn'; sfx('warn');
        if (j.duplicate) speak(`${j.student.name}，今日已打卡`);
        else if (j.leave_open) speak(`${j.student.name}，请假期间打卡`);
        else speak(`${j.student.name}，迟到`);
      } else {
        sfx('ok');
        speak(`${j.student.name}，打卡成功`);
      }

      const card = el('div', { class: 'panel', style: 'margin-top:14px' },
        el('div', { class: 'row', style: 'align-items:flex-start;gap:16px' },
          j.known
            ? (j.has_photo
                ? el('img', { class: 'photo-box', src: photoUrl(j.student.id), alt: `${j.student.name}照片` })
                : el('div', { class: 'photo-empty' }, icon('user', 24), el('span', {}, '无照片')))
            : el('div', { class: 'photo-empty text-danger' }, icon('alert-triangle', 26), el('span', {}, '非本校')),
          el('div', { class: 'stack-sm', style: 'flex:1;min-width:180px' },
            el('div', { class: 'row' }, pill(j.msg, tone)),
            j.known
              ? el('div', {},
                  el('strong', { style: 'font-size:1.15rem' }, j.student.name),
                  el('div', { class: 'muted', style: 'margin-top:4px' }, `${j.student.sex} · ${j.student.class_name || '未分班'} · ${j.student.status}`),
                  j.leave_open ? el('div', { class: 'text-warn', style: 'margin-top:4px' }, '提醒：请假区间内刷卡，请确认是否销假') : null
                )
              : el('p', { class: 'muted', style: 'margin:0' }, '请人工核验该人员身份证件。')
          )
        )
      );
      resultWrap.replaceChildren(card);
      pageEnter(card);
      updateKioskStage(j, tone);
      if (j.known && !j.refused && !j.duplicate && dateInput.value === todaySh()) loadDay(true);
    } catch (e) {
      sfx('err');
      shake(input);
      resultWrap.replaceChildren(el('div', { class: 'notice', style: 'margin-top:14px' }, e.message));
      updateKioskStage(null, 'danger', e.message);
    }
    if (!kioskEl) input.focus();
  }

  const dt = createDataTable({
    selectable: canManual,
    bulkActions: canManual ? [{
      label: '批量补卡', iconName: 'check-check', variant: 'primary',
      onClick: async (ids, _, clear) => {
        const note = el('input', { class: 'input', value: '批量人工补卡' });
        openDialog({
          title: `批量补卡（已选 ${ids.length} 人 · ${dayData.date}）`,
          content: el('div', { class: 'field' }, el('label', {}, '补卡备注'), note),
          actions: [
            { label: '取消', variant: 'outline' },
            {
              label: '确认补卡', variant: 'primary',
              onClick: async ({ event }) => {
                const r = await runAction(event && event.currentTarget, () => api('/api/att/batch-manual', { student_ids: ids, date: dayData.date, note: note.value.trim() }), {
                  okMsg: res => `已补卡 ${res.added} 人${res.skipped ? `，跳过已有 ${res.skipped} 人` : ''}`,
                });
                if (r === undefined) return false;
                clear();
                loadDay(true);
              },
            },
          ],
        });
      },
    }] : [],
    columns: [
      { key: 'name', label: '姓名', sortable: true, render: r => el('button', { type: 'button', class: 'link-btn', onclick: () => state.openStudentDrawer && state.openStudentDrawer(r.id, { tab: 'att' }) }, r.name) },
      { key: 'sex', label: '性别', sortable: true },
      { key: 'class_name', label: '班级', sortable: true, render: r => r.class_name || el('span', { class: 'muted' }, '未分班') },
      { key: 'phone', label: '手机号', class: 'num nowrap', render: r => r.phone ? el('a', { href: `tel:${r.phone}`, class: 'link-btn' }, r.phone) : el('span', { class: 'muted' }, '未填') },
      {
        key: 'state', label: '考勤状态', sortable: true, class: 'nowrap',
        render: r => {
          const tone = { '出勤': 'ok', '请假': 'warn', '缺勤': 'danger' }[r.state] || 'neutral';
          return el('div', { class: 'row', style: 'gap:4px' }, pill(r.state, tone), r.is_late ? pill('迟到', 'warn') : null);
        },
      },
      { key: 'time', label: '打卡时间', sortable: true, sortVal: r => (r.tap && r.tap.at) || '', class: 'num muted nowrap', render: r => r.tap ? fmtTime(r.tap.at) : '未打卡' },
      { key: 'by', label: '经办人', class: 'muted nowrap', render: r => r.tap ? opText(r.tap) : '—' },
      { key: 'note', label: '备注', class: 'muted', render: r => r.tap ? (r.tap.manual ? `[补] ${r.tap.note || ''}` : (r.tap.note || '')) : '' },
      {
        key: 'ops', label: '操作', class: 'nowrap',
        render: r => el('div', { class: 'row', style: 'gap:4px' },
          canManual ? btn(r.tap ? '删卡' : '补卡', {
            size: 'sm', variant: r.tap ? 'destructive-outline' : 'outline',
            onClick: async (ev) => {
              const btnEl = ev.currentTarget;
              if (r.tap) {
                if (!(await askConfirm('删除打卡记录？', `${r.name} · ${dayData.date}`, { danger: true }))) return;
                const res = await runAction(btnEl, () => api('/api/att/manual', { student_id: r.id, date: dayData.date, remove: true }), { okMsg: '已删卡' });
                if (res !== undefined) loadDay(true);
              } else {
                const res = await runAction(btnEl, () => api('/api/att/manual', { student_id: r.id, date: dayData.date, note: '人工补卡' }), { okMsg: `已为 ${r.name} 补卡` });
                if (res !== undefined) loadDay(true);
              }
            },
          }) : null,
          canLeave && r.state === '缺勤' ? btn('代请假', { size: 'sm', variant: 'ghost', onClick: () => openQuickLeave(r) }) : null
        ),
      },
    ],
    emptyIcon: 'fingerprint',
    emptyTitle: '没有匹配的考勤记录',
  });

  function getFiltered() {
    return (dayData.rows || []).filter(r => {
      if (attQuick === 'late' && !r.is_late) return false;
      if (['出勤', '请假', '缺勤'].includes(attQuick) && r.state !== attQuick) return false;
      if (aCls.value === '__none__' && r.class_name) return false;
      if (aCls.value && aCls.value !== '__none__' && r.class_name !== aCls.value) return false;
      if (aSex.value && r.sex !== aSex.value) return false;
      return matchKw(aKw.value, r.name, r.phone, r.class_name, r.tap && r.tap.note, r.tap && r.tap.by_name);
    });
  }

  function renderDay(resetPage = false) {
    const all = dayData.rows || [];
    const present = all.filter(r => r.state === '出勤').length;
    const leave = all.filter(r => r.state === '请假').length;
    const absent = all.filter(r => r.state === '缺勤').length;
    const late = all.filter(r => r.is_late).length;
    const pct = all.length ? Math.round(present / all.length * 100) : 0;
    kpiWrap.replaceChildren(
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '应到人数'), el('div', { class: 'kpi-val' }, `${all.length}`), el('div', { class: 'kpi-sub num' }, dayData.late_time ? `仅计已到校 · 迟到线 ${dayData.late_time}` : '仅计已到校学员（不含未报到）')),
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '实到 / 出勤率'), el('div', { class: 'kpi-val' }, `${present}`), el('div', { class: 'kpi-sub num' }, `${pct}%`)),
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '请假'), el('div', { class: 'kpi-val' }, `${leave}`)),
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '缺勤'), el('div', { class: 'kpi-val text-danger' }, `${absent}`), late ? el('div', { class: 'kpi-sub num' }, `迟到 ${late} 人`) : null)
    );
    qpHost.replaceChildren(quickPillsBar([
      { key: 'all', label: '全部', count: all.length },
      { key: '缺勤', label: '缺勤', tone: 'danger', count: absent },
      { key: '出勤', label: '出勤', tone: 'ok', count: present },
      { key: '请假', label: '请假', tone: 'warn', count: leave },
      ...(late ? [{ key: 'late', label: '迟到', tone: 'warn', count: late }] : []),
    ], attQuick, k => { attQuick = k; renderDay(true); }));

    const rows = getFiltered();
    countMeta.textContent = `显示 ${rows.length} / ${all.length} 人`;
    dt.setRows(rows, { resetPage });
    renderKioskFeed();
    if (kioskEl && kioskEl.updStat) kioskEl.updStat();
  }

  async function loadDay(silent = false) {
    const my = ++seq;
    const d = dateInput.value || todaySh();
    try {
      const j = await api('/api/att/day?date=' + encodeURIComponent(d), undefined, 'GET', { silent });
      if (my !== seq) return;
      dayData = j;
      fillSelect(aCls, '全部班级', [...new Set((j.rows || []).map(r => r.class_name).filter(Boolean))].sort(), [['__none__', '未分班']]);
      renderDay(false);
    } catch (e) { if (my === seq) toast(e.message, 'err'); }
  }

  aKw.addEventListener('input', () => renderDay(true));
  [aCls, aSex].forEach(s => s.addEventListener('change', () => renderDay(true)));
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doTap(); } });
  dateInput.addEventListener('change', () => loadDay(false));

  const detach = attachGlobalScanner((p) => { if (scanLive) doTap(p.idcard); });
  const unsubHw = subscribeIdCardReader((card) => { if (scanLive && card && card.idcard) doTap(card.idcard); });
  const readerPill = createReaderStatusPill({
    onCard: (card) => { if (card && card.idcard) doTap(card.idcard); },
  });
  const unsub = onDataChange(['attendance', 'leaves', 'students'], () => loadDay(true));
  const onEsc = (e) => { if (e.key === 'Escape' && kioskEl) closeKiosk(); };
  document.addEventListener('keydown', onEsc);

  const liveBtn = el('button', {
    type: 'button', class: 'scan-live',
    onclick: () => {
      scanLive = !scanLive;
      liveBtn.classList.toggle('is-paused', !scanLive);
      liveBtn.replaceChildren(icon('radio', 13), el('span', {}, scanLive ? '持续监听刷卡：开' : '持续监听刷卡：暂停'));
    },
  }, icon('radio', 13), el('span', {}, '持续监听刷卡：开'));

  const toolbar = el('div', { class: 'row gap-2', style: 'flex-wrap:wrap;justify-content:flex-end' },
    readerPill.el,
    liveBtn,
    btn('全屏门禁打卡', { size: 'sm', iconName: 'maximize-2', onClick: openKiosk }),
    btn('打印点名表', {
      size: 'sm', variant: 'outline', iconName: 'printer',
      onClick: () => {
        const rows = getFiltered();
        printTableSheet(`考勤点名签字表（${dayData.date}）`, `共 ${rows.length} 人`, ['序号', '姓名', '性别', '班级', '手机号', '当前状态', '本人签字'],
          rows.map((r, i) => [i + 1, r.name, r.sex, r.class_name || '未分班', r.phone || '', r.state, '']));
      },
    }),
    canExport ? btn('导出 Excel', {
      size: 'sm', variant: 'outline', iconName: 'download',
      onClick: () => downloadFile(`/api/att/day?date=${encodeURIComponent(dateInput.value)}&format=xlsx`, `考勤名单_${dateInput.value}.xlsx`).catch(e => toast(e.message, 'err')),
    }) : null
  );

  m.append(
    el('div', { class: 'stack' },
      el('section', { class: 'panel stack-sm' },
        toolbar,
        el('div', { class: 'scan-bar' }, input, btn('打卡', { iconName: 'fingerprint', size: 'lg', onClick: () => doTap() })),
        resultWrap
      ),
      kpiWrap,
      el('section', { class: 'panel' },
        el('div', { class: 'row-between', style: 'margin-bottom:10px' },
          qpHost,
          el('div', { class: 'row', style: 'gap:6px' },
            dateInput,
            btn('今天', { size: 'sm', variant: 'outline', onClick: () => { dateInput.value = todaySh(); loadDay(false); } })
          )
        ),
        el('div', { class: 'filter-bar' },
          aKw, aCls, aSex,
          btn('重置', {
            size: 'sm', variant: 'ghost', className: 'btn-reset',
            onClick: () => {
              aKw.value = ''; aCls.value = ''; aSex.value = ''; attQuick = 'all';
              renderDay(true);
            },
          }),
          densityButton(),
          btn('刷新', { size: 'sm', variant: 'outline', iconName: 'refresh', onClick: () => loadDay(false) }),
          countMeta
        ),
        dt.el
      )
    )
  );
  input.focus();
  await loadDay(false);
  if (hp.get('kiosk') === '1') openKiosk();

  return () => { detach(); unsubHw(); readerPill.destroy(); unsub(); closeKiosk(); document.removeEventListener('keydown', onEsc); };
}

/* ---- 页签 2：学员考勤上报（5 秒极速点名网格） ---- */
async function mountReportTab(m, hp) {
  const canSubmit = has('att.report');
  let curDate = hp.get('date') || todaySh();
  let curPeriod = ATT_PERIODS.includes(hp.get('period')) ? hp.get('period') : '上午';
  let curClass = hp.get('class_name') || '';
  let classList = [];
  let roster = [];
  let itemStateMap = new Map(); // student_id -> { state, note }
  let existingReport = null;
  let rosterSeq = 0;
  let listSeq = 0;

  const clsSel = el('select', { class: 'select select-sm', 'aria-label': '选择班级' });
  const dateInp = el('input', { type: 'date', class: 'input input-sm', value: curDate, 'aria-label': '上报日期' });
  const periodBarHost = el('div', { class: 'row gap-1', style: 'flex-wrap:wrap' });
  const summaryHost = el('div', { class: 'att-summary-bar' });
  const statusBadgeHost = el('span');
  const noteInp = el('input', { class: 'input input-sm', placeholder: '整时段备注（可选，如自习纪律良好）', style: 'min-width:200px;flex:1' });
  const rollHost = el('div');
  const historyHost = el('div', { class: 'stack-sm' });
  const submitBtn = canSubmit ? btn('提交考勤上报', {
    iconName: 'check',
    onClick: () => doSubmit(),
  }) : null;

  function renderPeriodPills() {
    periodBarHost.replaceChildren(...ATT_PERIODS.map(p => el('button', {
      type: 'button',
      class: p === curPeriod ? 'qp-btn is-active' : 'qp-btn',
      onclick: () => {
        if (curPeriod === p) return;
        curPeriod = p;
        renderPeriodPills();
        loadRoster(false);
      },
    }, p)));
  }

  function renderSummary() {
    const total = roster.length;
    let present = 0, absent = 0, late = 0, leave = 0;
    for (const s of roster) {
      const sid = Number(s.id || s.student_id);
      const st = (itemStateMap.get(sid) || { state: '出勤' }).state;
      if (st === '缺勤') absent++;
      else if (st === '迟到') late++;
      else if (st === '请假') leave++;
      else present++;
    }
    statusBadgeHost.replaceChildren(...(existingReport
      ? [pill('已上报 · 可修改更新', 'ok')]
      : (total ? [pill('待上报', 'warn')] : [])));
    summaryHost.replaceChildren(
      el('div', { class: 'row gap-2', style: 'flex-wrap:wrap;align-items:center' },
        pill(`应到 ${total}`, 'neutral'),
        pill(`实到 ${present}`, 'ok'),
        pill(`缺勤 ${absent}`, absent > 0 ? 'danger' : 'neutral'),
        pill(`迟到 ${late}`, late > 0 ? 'warn' : 'neutral'),
        pill(`请假 ${leave}`, leave > 0 ? 'info' : 'neutral'),
        statusBadgeHost
      )
    );
  }

  function renderRoster() {
    renderSummary();
    if (!curClass) {
      rollHost.replaceChildren(emptyState('users', '请先选择班级', '系统暂未获取到可选班级，请先在「校区与班级」新建班级'));
      return;
    }
    if (!roster.length) {
      rollHost.replaceChildren(emptyState('users', `「${curClass}」暂无在籍学员`, '切换其他班级或确认班级内有未离校学员'));
      return;
    }
    const cards = roster.map(s => {
      const sid = Number(s.id || s.student_id);
      if (!itemStateMap.has(sid)) {
        itemStateMap.set(sid, { state: s.on_leave ? '请假' : '出勤', note: '' });
      }
      const entry = itemStateMap.get(sid);
      const noteEl = el('input', {
        class: 'input input-sm mt-1',
        value: entry.note || '',
        placeholder: '异常说明（选填）',
        disabled: !canSubmit,
        hidden: entry.state === '出勤',
        oninput: () => { entry.note = noteEl.value; },
      });
      const pillsWrap = el('div', { class: 'att-state-pills' });
      const drawPills = () => {
        pillsWrap.replaceChildren(...ATT_STATES.map(st => {
          const isAct = entry.state === st.key;
          return el('button', {
            type: 'button',
            disabled: !canSubmit,
            class: ['qp-btn', st.cls, isAct ? 'is-active' : ''].filter(Boolean).join(' '),
            onclick: () => {
              if (!canSubmit) return;
              entry.state = st.key;
              noteEl.hidden = entry.state === '出勤';
              drawPills();
              renderSummary();
            },
          }, st.label);
        }));
      };
      drawPills();
      return el('div', { class: 'att-stu-card' },
        el('div', { class: 'row-between gap-1', style: 'flex-wrap:wrap' },
          el('div', { class: 'row gap-1' },
            el('strong', {}, s.name),
            s.status === '已导入' ? pill('未到校', 'neutral') : null,
            s.on_leave ? pill(`请假${s.leave_type ? `·${s.leave_type}` : ''}`, 'warn') : null
          ),
          el('span', { class: 'muted fs-xs' }, s.sex || '')
        ),
        pillsWrap,
        noteEl
      );
    });
    rollHost.replaceChildren(el('div', { class: 'att-roll-grid' }, ...cards));
  }

  async function doSubmit() {
    if (!canSubmit) return;
    if (!curClass) { toast('请先选择班级', 'warn'); return; }
    if (!roster.length) { toast('当前班级无在籍学员', 'warn'); return; }
    const items = roster.map(s => {
      const sid = Number(s.id || s.student_id);
      const entry = itemStateMap.get(sid) || { state: '出勤', note: '' };
      return { student_id: sid, state: entry.state, note: (entry.note || '').trim() };
    });
    const r = await runAction(submitBtn, () => api('/api/att-reports/submit', {
      class_name: curClass,
      date: curDate,
      period: curPeriod,
      note: noteInp.value.trim(),
      items,
    }), {
      okMsg: existingReport ? '考勤上报已更新' : '考勤上报已提交',
      onDone: async () => {
        sfx('ok');
        await Promise.all([loadRoster(true), loadHistory(true)]);
      },
    });
    if (r === undefined) sfx('err');
  }

  async function loadRoster(silent = false) {
    if (!curClass) {
      roster = [];
      existingReport = null;
      renderRoster();
      return;
    }
    const my = ++rosterSeq;
    if (!silent) rollHost.replaceChildren(skeletonRows(3));
    try {
      const qs = new URLSearchParams({ class_name: curClass, date: curDate, period: curPeriod });
      const j = await api('/api/att-reports/roster?' + qs.toString(), undefined, 'GET', { silent });
      if (my !== rosterSeq) return;
      roster = j.roster || j.students || j.items || [];
      existingReport = j.report || j.existing || null;
      noteInp.value = existingReport ? (existingReport.note || '') : '';
      itemStateMap = new Map();
      const prevItems = new Map();
      if (j.items && Array.isArray(j.items) && j.roster) {
        j.items.forEach(it => prevItems.set(Number(it.student_id), it));
      }
      for (const s of roster) {
        const sid = Number(s.id || s.student_id);
        const saved = prevItems.get(sid) || (s.state ? s : null);
        if (saved && saved.state) {
          itemStateMap.set(sid, { state: saved.state, note: saved.note || '' });
        } else {
          itemStateMap.set(sid, { state: s.on_leave ? '请假' : '出勤', note: '' });
        }
      }
      renderRoster();
    } catch (e) {
      if (my !== rosterSeq) return;
      rollHost.replaceChildren(el('div', { class: 'text-danger' }, e.message || '加载班级点名名单失败'));
    }
  }

  async function loadHistory(silent = false) {
    const my = ++listSeq;
    try {
      const j = await api('/api/att-reports/list?limit=30', undefined, 'GET', { silent });
      if (my !== listSeq) return;
      const list = j.items || j.reports || j.list || [];
      if (!list.length) {
        historyHost.replaceChildren(emptyState('clipboard-list', '暂无近期考勤上报记录', '在上方完成点名并点击「提交考勤上报」即可生成记录'));
        return;
      }
      const tbl = el('table', { class: 'tbl' },
        el('thead', {}, el('tr', {},
          el('th', {}, '日期 / 时段'),
          el('th', {}, '班级'),
          el('th', {}, '出勤统计'),
          el('th', {}, '异常学员'),
          el('th', {}, '上报人 / 时间'),
          el('th', {}, '操作')
        )),
        el('tbody', {}, ...list.map(r => {
          const abn = Array.isArray(r.abnormal_items) ? r.abnormal_items : [];
          return el('tr', {},
            el('td', { class: 'num nowrap' }, el('strong', {}, r.date), ' ', pill(r.period, 'info')),
            el('td', { class: 'nowrap' }, r.class_name),
            el('td', { class: 'nowrap' },
              el('div', { class: 'row gap-1' },
                pill(`实${r.present_count ?? 0}/${r.total_count ?? 0}`, 'ok'),
                r.absent_count ? pill(`缺${r.absent_count}`, 'danger') : null,
                r.late_count ? pill(`迟${r.late_count}`, 'warn') : null,
                r.leave_count ? pill(`假${r.leave_count}`, 'info') : null
              )
            ),
            el('td', {}, abn.length
              ? el('div', { class: 'row gap-1', style: 'flex-wrap:wrap' },
                  ...abn.slice(0, 8).map(it => pill(`${it.name || it.student_name || ''}·${it.state}`, it.state === '缺勤' ? 'danger' : (it.state === '迟到' ? 'warn' : 'info'))),
                  abn.length > 8 ? el('span', { class: 'muted fs-xs' }, `等${abn.length}人`) : null
                )
              : el('span', { class: 'muted fs-xs' }, '全勤')),
            el('td', { class: 'muted nowrap fs-xs num' }, `${r.reported_by_name || r.reported_by || '—'} · ${fmtDT(r.reported_at)}`),
            el('td', { class: 'nowrap' }, btn('查看/修改', {
              size: 'sm', variant: 'outline',
              onClick: () => {
                curClass = r.class_name;
                curDate = r.date;
                curPeriod = r.period;
                if ([...clsSel.options].some(o => o.value === curClass)) clsSel.value = curClass;
                else {
                  clsSel.appendChild(el('option', { value: curClass }, curClass));
                  clsSel.value = curClass;
                }
                dateInp.value = curDate;
                renderPeriodPills();
                loadRoster(false);
                m.scrollIntoView({ behavior: 'smooth', block: 'start' });
              },
            }))
          );
        }))
      );
      historyHost.replaceChildren(el('div', { class: 'table-wrap tbl-wrap' }, tbl));
    } catch (e) {
      if (my === listSeq && !silent) historyHost.replaceChildren(el('div', { class: 'text-danger' }, e.message || '加载上报记录失败'));
    }
  }

  clsSel.addEventListener('change', () => {
    curClass = clsSel.value;
    loadRoster(false);
  });
  dateInp.addEventListener('change', () => {
    curDate = dateInp.value || todaySh();
    loadRoster(false);
  });

  const resetAllPresentBtn = canSubmit ? btn('全员恢复出勤', {
    size: 'sm', variant: 'outline',
    onClick: () => {
      for (const s of roster) {
        const sid = Number(s.id || s.student_id);
        itemStateMap.set(sid, { state: '出勤', note: '' });
      }
      renderRoster();
    },
  }) : null;

  const inClassHubReport = (location.hash || '').startsWith('#class-hub') && Boolean(curClass);
  m.append(
    el('div', { class: 'stack' },
      el('section', { class: 'panel stack-sm' },
        el('div', { class: 'att-period-bar' },
          el('div', { class: 'row gap-2', style: 'flex-wrap:wrap;align-items:center' },
            inClassHubReport ? pill(`当前班级：${curClass}`, 'info') : clsSel,
            dateInp,
            btn('今天', { size: 'sm', variant: 'outline', onClick: () => { curDate = todaySh(); dateInp.value = curDate; loadRoster(false); } })
          ),
          periodBarHost
        ),
        summaryHost,
        el('div', { class: 'row gap-2', style: 'flex-wrap:wrap;align-items:center' },
          noteInp,
          resetAllPresentBtn,
          submitBtn
        ),
        rollHost
      ),
      el('section', { class: 'panel stack-sm' },
        el('div', { class: 'row-between' },
          el('h2', { class: 'panel-title', style: 'margin:0' }, '近期考勤上报记录'),
          btn('刷新', { size: 'sm', variant: 'outline', iconName: 'refresh', onClick: () => loadHistory(false) })
        ),
        historyHost
      )
    )
  );

  renderPeriodPills();
  try {
    const cls = await getClasses().catch(() => []);
    classList = Array.isArray(cls) ? cls : [];
    if (!curClass || !classList.includes(curClass)) curClass = classList[0] || '';
    clsSel.replaceChildren(...(classList.length
      ? classList.map(c => el('option', { value: c, selected: c === curClass }, c))
      : [el('option', { value: '' }, '暂无可选班级')]));
  } catch {}

  const unsub = onDataChange(['att_reports', 'leaves', 'students', 'attendance'], () => {
    loadHistory(true);
  });
  await Promise.all([loadRoster(false), loadHistory(false)]);
  return () => unsub();
}

/* ---- 页签 3：请假销假 ---- */
async function mountLeavesTab(m, hp) {
  const canAdd = has('leave.record');
  const canClose = has('leave.close');
  let lvQuick = hp.get('overdue') === '1' ? 'overdue' : (hp.get('open') === '1' ? 'open' : 'all');

  const qpHost = el('div');
  const truncHost = el('div');
  const countMeta = el('span', { class: 'filter-meta num' }, '');
  const lKw = el('input', { type: 'search', class: 'input input-sm filter-kw', placeholder: '搜索学生、班级、事由或经办人…' });
  const lCls = el('select', { class: 'select select-sm' }, el('option', { value: '' }, '全部班级'));
  let allLeaves = [];

  let selected = null;
  const echo = el('strong', {}, '未选择');
  const from = el('input', { type: 'date', class: 'input input-sm', value: todaySh(), 'aria-label': '开始日期' });
  const to = el('input', { type: 'date', class: 'input input-sm', value: todaySh(), 'aria-label': '结束日期' });
  const reason = el('input', { class: 'input input-sm', placeholder: '请假事由', style: 'min-width:200px;flex:1' });

  function setSpan(offsetStart, days) {
    from.value = todaySh(offsetStart);
    to.value = todaySh(offsetStart + days - 1);
  }

  function openEditLeave(l) {
    const f = el('input', { type: 'date', class: 'input', value: l.from_d });
    const t = el('input', { type: 'date', class: 'input', value: l.to_d });
    const r = el('input', { class: 'input', value: l.reason || '' });
    openDialog({
      title: `修改请假：${l.name}`,
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'grid-2' }, el('div', { class: 'field' }, el('label', {}, '开始日期'), f), el('div', { class: 'field' }, el('label', {}, '结束日期'), t)),
        el('div', { class: 'field' }, el('label', {}, '事由'), r)
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '保存修改', variant: 'primary',
          onClick: async ({ event }) => {
            const res = await runAction(event && event.currentTarget, () => api('/api/leave/edit', { id: l.id, from: f.value, to: t.value, reason: r.value.trim() }), { okMsg: '已修改' });
            if (res === undefined) return false;
            reload(true);
          },
        },
      ],
    });
  }

  const dt = createDataTable({
    columns: [
      { key: 'name', label: '学生', sortable: true, render: l => el('button', { type: 'button', class: 'link-btn', onclick: () => state.openStudentDrawer && state.openStudentDrawer(l.student_id, { tab: 'att' }) }, l.name) },
      { key: 'sex', label: '性别', sortable: true },
      { key: 'class_name', label: '班级', sortable: true, render: l => l.class_name || el('span', { class: 'muted' }, '未分班') },
      { key: 'from_d', label: '起止日期', sortable: true, class: 'num nowrap', render: l => `${l.from_d} ~ ${l.to_d}` },
      { key: 'reason', label: '事由', render: l => l.reason || el('span', { class: 'muted' }, '未填') },
      {
        key: 'status', label: '状态', sortable: true, class: 'nowrap',
        render: l => l.status === 'open' ? (l.overdue ? pill('超期未销假', 'danger') : pill('未销假', 'warn')) : pill('已销假', 'ok'),
      },
      { key: 'by_name', label: '经办人', class: 'muted nowrap', render: l => opText(l) },
      { key: 'closed_at', label: '销假信息', class: 'num muted nowrap', render: l => l.closed_at ? `${fmtDT(l.closed_at).slice(5, 16)}${l.closed_by_name ? ` (${l.closed_by_name})` : ''}` : '—' },
      {
        key: 'ops', label: '操作', class: 'nowrap',
        render: l => l.status !== 'open' ? el('span', { class: 'muted' }, '已完结') : el('div', { class: 'row', style: 'gap:4px' },
          canClose ? btn('销假', {
            size: 'sm',
            onClick: async (ev) => {
              const btnEl = ev.currentTarget;
              if (!(await askConfirm('确认销假？', `${l.name}（${l.from_d} ~ ${l.to_d}）`))) return;
              const res = await runAction(btnEl, () => api('/api/leave/close', { id: l.id }), { okMsg: '已销假' });
              if (res !== undefined) reload(true);
            },
          }) : null,
          canAdd ? btn('改期', { size: 'sm', variant: 'outline', onClick: () => openEditLeave(l) }) : null,
          canAdd ? btn('撤销', {
            size: 'sm', variant: 'destructive-outline',
            onClick: async (ev) => {
              const btnEl = ev.currentTarget;
              if (!(await askConfirm('撤销误录请假？', `${l.name}（${l.from_d} ~ ${l.to_d}）`, { danger: true }))) return;
              const res = await runAction(btnEl, () => api('/api/leave/delete', { id: l.id }), { okMsg: '已撤销' });
              if (res !== undefined) reload(true);
            },
          }) : null
        ),
      },
    ],
    emptyIcon: 'calendar-minus',
    emptyTitle: '暂无匹配的请假记录',
  });

  function renderPills() {
    qpHost.replaceChildren(quickPillsBar([
      { key: 'all', label: '全部', count: allLeaves.length },
      { key: 'open', label: '未销假', tone: 'warn', count: allLeaves.filter(l => l.status === 'open').length },
      { key: 'overdue', label: '超期未销假', tone: 'danger', count: allLeaves.filter(l => l.overdue).length },
      { key: 'closed', label: '已销假', tone: 'ok', count: allLeaves.filter(l => l.status === 'closed').length },
    ], lvQuick, k => { lvQuick = k; renderLeaves(true); }));
  }

  function renderLeaves(resetPage = false) {
    const rows = allLeaves.filter(l => {
      if (lvQuick === 'open' && l.status !== 'open') return false;
      if (lvQuick === 'overdue' && !l.overdue) return false;
      if (lvQuick === 'closed' && l.status !== 'closed') return false;
      if (lCls.value === '__none__' && l.class_name) return false;
      if (lCls.value && lCls.value !== '__none__' && l.class_name !== lCls.value) return false;
      return matchKw(lKw.value, l.name, l.class_name, l.reason, l.from_d, l.to_d, l.by_name, l.closed_by_name);
    });
    countMeta.textContent = `显示 ${rows.length} / ${allLeaves.length} 条`;
    dt.setRows(rows, { resetPage });
  }

  async function reload(silent = false) {
    try {
      const j = await api('/api/leaves', undefined, 'GET', { silent });
      allLeaves = j.leaves || [];
      const tn = truncatedNotice(j);
      truncHost.replaceChildren(...(tn ? [tn] : []));
      fillSelect(lCls, '全部班级', [...new Set(allLeaves.map(l => l.class_name).filter(Boolean))].sort(), [['__none__', '未分班']]);
      renderPills();
      renderLeaves(false);
    } catch (e) { toast(e.message, 'err'); }
  }

  lKw.addEventListener('input', () => renderLeaves(true));
  lCls.addEventListener('change', () => renderLeaves(true));
  const unsub = onDataChange(['leaves', 'students'], () => reload(true));

  const addPanel = canAdd ? el('section', { class: 'panel stack-sm' },
    el('div', { class: 'row-between' },
      el('h2', { class: 'panel-title' }, '登记请假'),
      el('div', { class: 'row', style: 'gap:4px' },
        btn('今天', { size: 'sm', variant: 'ghost', onClick: () => setSpan(0, 1) }),
        btn('明天', { size: 'sm', variant: 'ghost', onClick: () => setSpan(1, 1) }),
        btn('3 天', { size: 'sm', variant: 'ghost', onClick: () => setSpan(0, 3) }),
        btn('7 天', { size: 'sm', variant: 'ghost', onClick: () => setSpan(0, 7) })
      )
    ),
    el('div', { class: 'row' },
      pickStudent('搜索请假学生…', s => { selected = s; echo.textContent = `${s.name}（${s.class_name || '未分班'}）`; }, { width: '280px' }),
      el('span', { class: 'muted' }, '已选：', echo),
      from, el('span', { class: 'muted' }, '至'), to, reason,
      btn('提交请假', {
        onClick: async (ev) => {
          if (!selected) { toast('请先选择学生', 'warn'); return; }
          const res = await runAction(ev.currentTarget, () => api('/api/leave/add', { student_id: selected.id, from: from.value, to: to.value, reason: reason.value.trim() }), { okMsg: '请假已登记' });
          if (res !== undefined) {
            reason.value = '';
            reload(true);
          }
        },
      })
    ),
    el('p', { class: 'field-hint', style: 'margin:0' }, '系统每日自动将进入请假区间的在训生同步为「请假中」；已过结束日仍未销假会标红提醒。')
  ) : null;

  m.append(...[
    addPanel,
    el('section', { class: 'panel' },
      qpHost,
      el('div', { class: 'filter-bar' },
        lKw, lCls,
        btn('重置', {
          size: 'sm', variant: 'ghost', className: 'btn-reset',
          onClick: () => {
            lKw.value = ''; lCls.value = ''; lvQuick = 'all';
            renderPills();
            renderLeaves(true);
          },
        }),
        densityButton(),
        btn('刷新', { size: 'sm', variant: 'outline', iconName: 'refresh', onClick: () => reload(false) }),
        countMeta
      ),
      truncHost,
      dt.el
    ),
  ].filter(Boolean));
  await reload(false);
  return () => unsub();
}

/* ---- 统一 3 页签中心：考勤请假 ---- */
export async function attendance(m, defaultTab = '') {
  const hp = getHashParams();
  const availTabs = [
    ...(has(['att.view', 'att.manual']) ? [{ value: 'checkin', label: '刷卡打卡', iconName: 'fingerprint' }] : []),
    ...(has(['att.report', 'att.view', 'att.manual', 'report.view']) ? [{ value: 'report', label: '考勤上报', iconName: 'clipboard-list' }] : []),
    ...(has(['leave.record', 'leave.close']) ? [{ value: 'leaves', label: '请假销假', iconName: 'calendar-minus' }] : []),
  ];

  if (!availTabs.length) {
    m.append(
      pageHeader('考勤与请假', '刷卡打卡、时段点名上报与请假销假'),
      el('section', { class: 'panel' }, emptyState('shield-alert', '暂无访问权限', '请联系校长为当前账号分配考勤或请假权限'))
    );
    return;
  }

  const inClassHub = (location.hash || '').split('?')[0] === '#class-hub';
  const reqTab = (inClassHub ? hp.get('att_tab') : hp.get('tab')) || defaultTab;
  let activeTab = availTabs.some(t => t.value === reqTab)
    ? reqTab
    : (has('att.report') && !has('att.manual') && availTabs.some(t => t.value === 'report') ? 'report' : availTabs[0].value);

  const tabHost = el('div');
  let hubCancelled = false;
  let mountSeq = 0;
  let subCleanup = null;

  const cleanupSub = () => {
    if (typeof subCleanup === 'function') {
      try { subCleanup(); } catch {}
      subCleanup = null;
    }
  };

  const hubCleanup = () => {
    hubCancelled = true;
    mountSeq++;
    cleanupSub();
  };
  state.cleanup = hubCleanup;

  let firstMount = true;
  async function mountTab(tabKey) {
    const my = ++mountSeq;
    cleanupSub();
    activeTab = tabKey;
    const isHubNow = (location.hash || '').split('?')[0] === '#class-hub';
    const liveHp = getHashParams();
    const tabHp = firstMount ? hp : new URLSearchParams();
    if (!firstMount && isHubNow) {
      if (liveHp.get('class_name')) tabHp.set('class_name', liveHp.get('class_name'));
      if (liveHp.get('campus')) tabHp.set('campus', liveHp.get('campus'));
    }
    firstMount = false;
    setHashParams(isHubNow ? { att_tab: tabKey } : { tab: tabKey });

    let fnCleanup = null;
    try {
      const wrap = el('div');
      tabHost.replaceChildren(wrap);
      if (tabKey === 'checkin') fnCleanup = await mountCheckinTab(wrap, tabHp);
      else if (tabKey === 'report') fnCleanup = await mountReportTab(wrap, tabHp);
      else fnCleanup = await mountLeavesTab(wrap, tabHp);

      if (hubCancelled || my !== mountSeq || !tabHost.isConnected) {
        if (typeof fnCleanup === 'function') {
          try { fnCleanup(); } catch {}
        }
        return;
      }
      subCleanup = fnCleanup;
      state.cleanup = hubCleanup;
    } catch (e) {
      if (typeof fnCleanup === 'function') {
        try { fnCleanup(); } catch {}
      }
      if (!hubCancelled && my === mountSeq) {
        tabHost.replaceChildren(el('section', { class: 'panel text-danger' }, e.message || '加载页签失败'));
      }
    }
  }

  const seg = segControl(availTabs, activeTab, (v) => {
    if (v === activeTab) return;
    mountTab(v);
  });

  m.append(
    pageHeader('学员考勤', '一站式处理刷卡门禁打卡、班主任 5 秒时段点名上报与请假销假'),
    el('div', { class: 'inv-hub-bar mb-2' }, seg),
    tabHost
  );

  await mountTab(activeTab);
}

/* ---- 兼容历史别名路由 #leaves ---- */
export async function leaves(m) {
  return attendance(m, 'leaves');
}
