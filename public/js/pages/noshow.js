// 报到日期管理 + 未报到学员联系跟进工作台（晚报到 / 退报 / 预计到校时间与原因全留痕）
import {
  api, state, has, applySettings, fmtDT, fmtMoney, todaySh,
  downloadFile, navigate, getHashParams, setHashParams, onDataChange,
} from '../api.js';
import { icon } from '../icons.js';
import {
  el, btn, pill, pageHeader, emptyState, skeletonRows, openDialog,
  toast, quickPillsBar, fillSelect, runAction,
} from '../ui.js';
import { sfx } from '../fx.js';

export const FOLLOWUP_OPTIONS = [
  { value: '晚报到', label: '晚报到', tone: 'warn' },
  { value: '按时报到', label: '按时报到（稍晚到）', tone: 'info' },
  { value: '联系中', label: '联系中（未接通）', tone: 'neutral' },
  { value: '拟退营', label: '拟退营（意向退）', tone: 'danger' },
  { value: '已退报', label: '已退报（确定不来）', tone: 'danger' },
  { value: '', label: '重置为未联系', tone: 'neutral' },
];

const FOLLOWUP_TONE = {
  '': 'neutral',
  '联系中': 'neutral',
  '按时报到': 'info',
  '晚报到': 'warn',
  '拟退营': 'danger',
  '已退报': 'danger',
};

const REASON_PRESETS = {
  '晚报到': ['学校还没放假', '期末考试/补考', '车票/交通延误', '生病/身体不适', '家中有事延后', '家长陪同晚到'],
  '按时报到': ['已在路上', '今晚晚些时候到', '已购票今天到校'],
  '联系中': ['电话未接通', '占线/挂断待重拨', '已发微信待回复', '需与家长商量后再回'],
  '拟退营': ['还在犹豫/与家长商量', '时间冲突不确定', '费用顾虑', '身体/家庭原因待定'],
  '已退报': ['放弃集训/不考了', '改报其他机构', '时间冲突无法参训', '家庭/健康原因退报', '费用原因退报', '多次联系不上'],
};

const TIME_SLOTS = ['上午', '中午', '下午', '晚上'];

function addDaysYmd(baseYmd, delta) {
  const base = /^\d{4}-\d{2}-\d{2}$/.test(baseYmd) ? baseYmd : todaySh();
  const ms = Date.parse(`${base}T00:00:00Z`);
  if (!Number.isFinite(ms)) return todaySh();
  const d = new Date(ms + delta * 86400000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

function diffDaysYmd(aYmd, bYmd) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(aYmd || '') || !/^\d{4}-\d{2}-\d{2}$/.test(bYmd || '')) return null;
  const ma = Date.parse(`${aYmd}T00:00:00Z`);
  const mb = Date.parse(`${bYmd}T00:00:00Z`);
  if (!Number.isFinite(ma) || !Number.isFinite(mb)) return null;
  return Math.round((ma - mb) / 86400000);
}

export function canEditReportDate() {
  if (state.me && state.me.system) return true;
  if (!has(['student.edit', 'admin.users', 'admin.positions'])) return false;
  return !state.me || !state.me.scope || state.me.scope.type === 'all';
}

export function canRecordFollowup() {
  return Boolean((state.me && state.me.system) || has(['student.edit', 'student.create', 'att.report']));
}

export function followupPill(status) {
  const st = String(status || '').trim();
  return pill(st || '未联系', FOLLOWUP_TONE[st] || 'neutral');
}

export function openReportDateDialog({ currentDate = '', onSaved } = {}) {
  const initVal = String(currentDate || (state.settings && state.settings.report_date) || '').trim();
  const tStr = todaySh();
  const dateInp = el('input', {
    type: 'date',
    class: 'input num',
    value: initVal,
    'aria-label': '本期报到日期',
  });
  const quickRow = el('div', { class: 'row gap-1', style: 'flex-wrap:wrap;align-items:center' },
    el('span', { class: 'muted-sm' }, '快捷选择：'),
    ...[
      { label: `今天（${tStr.slice(5)}）`, val: tStr },
      { label: '明天', val: addDaysYmd(tStr, 1) },
      { label: '后天', val: addDaysYmd(tStr, 2) },
      { label: '+7天', val: addDaysYmd(tStr, 7) },
      { label: '清空日期', val: '' },
    ].map(item => el('button', {
      type: 'button',
      class: 'qp-btn',
      style: 'padding:2px 9px;font-size:12px',
      onclick: () => { dateInp.value = item.val; },
    }, item.label))
  );

  openDialog({
    title: initVal ? '修改本期报到日期' : '设置本期报到日期',
    description: '设置后，工作台与学员到校页会按报到日期自动提醒联系未报到学员；随时可修改，不影响已保存的学员数据。',
    content: el('div', { class: 'stack-sm' },
      el('div', { class: 'field' }, el('label', {}, '报到日期（北京时间）'), dateInp),
      quickRow
    ),
    actions: [
      { label: '取消', variant: 'outline' },
      {
        label: '保存报到日期',
        variant: 'primary',
        iconName: 'check',
        onClick: async ({ event }) => {
          const val = dateInp.value.trim();
          const r = await runAction(event && event.currentTarget, () => api('/api/report-date/save', {
            report_date: val,
          }), {
            okMsg: val ? `本期报到日期已设为 ${val}` : '已清空本期报到日期',
          });
          if (r === undefined) return false;
          if (r.settings) applySettings(r.settings);
          else if (state.settings) state.settings.report_date = val;
          sfx('ok');
          if (onSaved) await onSaved(val);
        },
      },
    ],
  });
}

export function buildReportDateBanner({
  reportDate = '',
  todayStr = '',
  unarrived = 0,
  uncontacted = 0,
  late = 0,
  quit = 0,
  arrivedToday = 0,
  onDateSaved,
  showGoBtn = true,
} = {}) {
  const rd = String(reportDate || (state.settings && state.settings.report_date) || '').trim();
  const td = todayStr || todaySh();
  const diff = rd ? diffDaysYmd(td, rd) : null;
  const canEdit = canEditReportDate();

  let tone = 'info';
  let titleTxt = '';
  let subTxt = '';
  if (!rd) {
    tone = 'neutral';
    titleTxt = '尚未设置本期报到日期';
    subTxt = unarrived > 0
      ? `当前有 ${unarrived} 名已导入未报到学员，设置报到日期后可在报到当天集中提醒联系未到学生`
      : '点击右侧设置本期集训营报到日期，支持随时修改';
  } else if (diff < 0) {
    tone = 'info';
    titleTxt = `本期报到日期：${rd}（距报到还有 ${Math.abs(diff)} 天）`;
    subTxt = `当前待报到 ${unarrived} 人${late ? ` · 已知晚报到 ${late} 人` : ''}${quit ? ` · 退报/拟退 ${quit} 人` : ''}`;
  } else if (diff === 0) {
    tone = unarrived > 0 ? 'warn' : 'ok';
    titleTxt = `今天是报到日（${rd}）`;
    subTxt = unarrived > 0
      ? `今日已报到 ${arrivedToday} 人 · 仍有 ${unarrived} 人未到校（未联系 ${uncontacted} · 晚报到 ${late} · 拟退/已退 ${quit}）— 下午/晚些时候请及时联系确认`
      : `今日已报到 ${arrivedToday} 人，所有已导入学员均已到校报到！`;
  } else {
    tone = unarrived > 0 ? 'danger' : 'ok';
    titleTxt = `报到日（${rd}）已过 ${diff} 天`;
    subTxt = unarrived > 0
      ? `仍有 ${unarrived} 人未报到（未联系 ${uncontacted} · 晚报到 ${late} · 拟退/已退 ${quit}），请跟进预计到校时间与退报情况`
      : '全部已导入学员均已到校完成报到';
  }

  const actions = [];
  if (showGoBtn && has(['student.view', 'student.edit', 'report.view'])) {
    actions.push(btn(
      unarrived > 0 ? `联系未报到学员（${unarrived}）` : '未报到跟进',
      {
        size: 'sm',
        variant: (diff !== null && diff >= 0 && unarrived > 0) ? 'primary' : 'outline',
        iconName: 'phone',
        onClick: () => navigate('#noshow'),
      }
    ));
  }
  if (canEdit) {
    actions.push(btn(rd ? '修改报到日期' : '设置报到日期', {
      size: 'sm',
      variant: rd ? 'outline' : 'primary',
      iconName: 'pencil',
      onClick: () => openReportDateDialog({ currentDate: rd, onSaved: onDateSaved }),
    }));
  }

  return el('section', { class: 'report-date-banner', 'data-tone': tone },
    el('div', { class: 'row gap-2', style: 'align-items:flex-start;min-width:0;flex:1' },
      el('div', { class: 'rdb-icon' }, icon(diff !== null && diff >= 0 && unarrived > 0 ? 'phone' : 'clock', 18)),
      el('div', { class: 'stack-sm', style: 'gap:2px;min-width:0' },
        el('div', { class: 'row gap-2', style: 'flex-wrap:wrap;align-items:center' },
          el('strong', { class: 'num' }, titleTxt),
          rd && diff === 0 ? pill('报到当天', 'warn') : null,
          rd && diff > 0 && unarrived > 0 ? pill(`已逾期 ${diff} 天`, 'danger') : null
        ),
        el('div', { class: 'muted-sm' }, subTxt)
      )
    ),
    actions.length ? el('div', { class: 'row gap-1', style: 'flex-wrap:wrap;flex-shrink:0' }, ...actions) : null
  );
}

export async function openFollowupDialog(student, { onSaved, history: initialHistory = null } = {}) {
  if (!student || !student.id) return;
  let stu = student;
  let history = Array.isArray(initialHistory) ? initialHistory : [];
  if (!initialHistory) {
    try {
      const det = await api('/api/student/detail', { id: student.id }, 'POST', { silent: true });
      if (det && det.student) stu = { ...student, ...det.student };
      if (det && Array.isArray(det.followups)) history = det.followups;
    } catch {}
  }

  let chosenStatus = stu.followup_status || '晚报到';
  const baseDate = (state.settings && state.settings.report_date) || todaySh();
  const dateInp = el('input', {
    type: 'date',
    class: 'input num',
    value: stu.expected_arrival_date || (chosenStatus === '晚报到' ? addDaysYmd(baseDate, 1) : ''),
  });
  const noteInp = el('input', {
    class: 'input',
    maxlength: 80,
    value: stu.expected_arrival_note || '',
    placeholder: '如 下午3点高铁到 / 上午10点前',
  });
  const reasonInp = el('textarea', {
    class: 'textarea input',
    rows: 3,
    maxlength: 200,
    style: 'width:100%;min-height:76px;resize:vertical',
    value: stu.noshow_reason || '',
    placeholder: '请记录沟通情况：为什么晚报到，或者退报原因…',
  });

  const arrivalBox = el('div', { class: 'stack-sm followup-subbox' });
  const reasonChipsHost = el('div', { class: 'row gap-1', style: 'flex-wrap:wrap;align-items:center' });
  const quitFeeTip = el('div', { class: 'notice', 'data-tone': 'warn', hidden: true });
  const statusBtnsHost = el('div', { class: 'row gap-1', style: 'flex-wrap:wrap' });

  const renderStatusChips = () => {
    statusBtnsHost.replaceChildren(...FOLLOWUP_OPTIONS.map(opt => {
      const active = chosenStatus === opt.value;
      return el('button', {
        type: 'button',
        class: active ? 'qp-btn is-active' : 'qp-btn',
        'data-tone': opt.tone,
        onclick: () => {
          chosenStatus = opt.value;
          if (chosenStatus === '晚报到' && !dateInp.value) {
            dateInp.value = addDaysYmd(todaySh(), 1);
          } else if (chosenStatus === '按时报到' && !dateInp.value) {
            dateInp.value = todaySh();
          }
          renderStatusChips();
          syncFormSections();
        },
      }, opt.label);
    }));
  };

  const syncFormSections = () => {
    const needDate = chosenStatus === '晚报到' || chosenStatus === '按时报到';
    arrivalBox.hidden = !needDate;
    const isQuit = chosenStatus === '拟退营' || chosenStatus === '已退报';
    const paidTotal = Number(stu.paid_total) || 0;
    if (isQuit && (paidTotal > 0 || stu.fee_ok || stu.tuition_paid)) {
      quitFeeTip.hidden = false;
      quitFeeTip.replaceChildren(
        el('span', {}, `提醒：该学员已有缴费记录${paidTotal > 0 ? `（实缴 ${fmtMoney(paidTotal)}）` : ''}，标记「${chosenStatus}」后请同步通知财务核对退费。`)
      );
    } else if (isQuit) {
      quitFeeTip.hidden = false;
      quitFeeTip.replaceChildren(
        el('span', {}, `标记为「${chosenStatus}」后仍会保留完整学员档案与联系记录，不会误删数据；如后续改变主意回校，仍可直接办理报到。`)
      );
    } else {
      quitFeeTip.hidden = true;
      quitFeeTip.replaceChildren();
    }

    const presets = REASON_PRESETS[chosenStatus] || [];
    if (presets.length) {
      reasonChipsHost.hidden = false;
      reasonChipsHost.replaceChildren(
        el('span', { class: 'muted-sm' }, '快捷原因：'),
        ...presets.map(txt => el('button', {
          type: 'button',
          class: 'qp-btn',
          style: 'padding:2px 8px;font-size:12px',
          onclick: () => {
            const cur = reasonInp.value.trim();
            if (!cur) reasonInp.value = txt;
            else if (!cur.includes(txt)) reasonInp.value = `${cur}；${txt}`;
          },
        }, txt))
      );
    } else {
      reasonChipsHost.hidden = true;
      reasonChipsHost.replaceChildren();
    }
  };

  const tNow = todaySh();
  arrivalBox.append(
    el('div', { class: 'grid-2', style: 'gap:10px' },
      el('div', { class: 'field' },
        el('label', {}, '预计什么时候报到（日期）'),
        dateInp,
        el('div', { class: 'row gap-1 mt-1', style: 'flex-wrap:wrap' },
          ...[
            { label: '今天', val: tNow },
            { label: '明天', val: addDaysYmd(tNow, 1) },
            { label: '后天', val: addDaysYmd(tNow, 2) },
            { label: '+3天', val: addDaysYmd(tNow, 3) },
          ].map(q => el('button', {
            type: 'button',
            class: 'qp-btn',
            style: 'padding:1px 7px;font-size:11.5px',
            onclick: () => { dateInp.value = q.val; },
          }, q.label))
        )
      ),
      el('div', { class: 'field' },
        el('label', {}, '预计时段 / 补充说明'),
        noteInp,
        el('div', { class: 'row gap-1 mt-1', style: 'flex-wrap:wrap' },
          ...TIME_SLOTS.map(slot => el('button', {
            type: 'button',
            class: 'qp-btn',
            style: 'padding:1px 7px;font-size:11.5px',
            onclick: () => { noteInp.value = slot; },
          }, slot))
        )
      )
    )
  );

  const contactCard = el('div', { class: 'followup-contact-card' },
    el('div', { class: 'row-between gap-2', style: 'flex-wrap:wrap;align-items:center' },
      el('div', { class: 'row gap-2', style: 'flex-wrap:wrap;align-items:center' },
        el('strong', { style: 'font-size:var(--text-base)' }, stu.name),
        el('span', { class: 'muted-sm' }, [stu.sex, stu.campus || '未分校区', stu.class_name || '未分班', stu.school].filter(Boolean).join(' · ')),
        stu.recruit_director ? pill(`招生主管：${stu.recruit_director}`, 'neutral') : null
      ),
      followupPill(stu.followup_status)
    ),
    el('div', { class: 'row gap-3 mt-1', style: 'flex-wrap:wrap;font-size:var(--text-sm)' },
      el('span', {}, '本人电话：', stu.phone ? el('a', { href: `tel:${stu.phone}`, class: 'link-btn num', style: 'font-weight:700' }, stu.phone) : el('span', { class: 'muted' }, '未填')),
      el('span', {}, '家长/第二联系人：', stu.contact2_phone
        ? el('span', {}, stu.contact2_name ? `${stu.contact2_name} ` : '', el('a', { href: `tel:${stu.contact2_phone}`, class: 'link-btn num', style: 'font-weight:700' }, stu.contact2_phone))
        : el('span', { class: 'muted' }, stu.contact2_name || '未填'))
    )
  );

  const historyNode = history.length ? el('div', { class: 'stack-sm', style: 'padding-top:8px;border-top:1px dashed var(--border)' },
    el('div', { class: 'muted-sm', style: 'font-weight:600' }, `历史联系记录（${history.length} 次）`),
    el('div', { class: 'stack-sm', style: 'max-height:150px;overflow-y:auto' }, ...history.slice(0, 10).map(h => el('div', { class: 'followup-log-item' },
      el('div', { class: 'row-between gap-1', style: 'flex-wrap:wrap' },
        el('div', { class: 'row gap-1', style: 'align-items:center' },
          followupPill(h.status),
          h.expected_arrival_date || h.expected_arrival_note
            ? el('span', { class: 'num fs-xs', style: 'font-weight:600' }, `预计 ${[h.expected_arrival_date, h.expected_arrival_note].filter(Boolean).join(' ')}`)
            : null
        ),
        el('span', { class: 'muted-sm num fs-xs' }, `${fmtDT(h.at).slice(5, 16)} · ${h.by_name || h.by || ''}`)
      ),
      h.reason ? el('div', { class: 'fs-xs', style: 'margin-top:2px' }, h.reason) : null
    )))
  ) : null;

  renderStatusChips();
  syncFormSections();

  openDialog({
    title: `联系未报到学员 · ${stu.name}`,
    description: '记录联系结果：确定什么时候报到、晚报到原因，或确认退报及原因。',
    size: 'lg',
    content: el('div', { class: 'stack-sm' },
      contactCard,
      el('div', { class: 'field' }, el('label', {}, '联系结果 / 状态分类'), statusBtnsHost),
      arrivalBox,
      quitFeeTip,
      el('div', { class: 'field' }, el('label', {}, '原因与沟通备注'), reasonChipsHost, reasonInp),
      historyNode
    ),
    actions: [
      { label: '取消', variant: 'outline' },
      {
        label: '保存跟进记录',
        variant: 'primary',
        iconName: 'check',
        onClick: async ({ event }) => {
          const st = chosenStatus;
          const expDate = (st === '晚报到' || st === '按时报到') ? dateInp.value.trim() : '';
          const expNote = (st === '晚报到' || st === '按时报到') ? noteInp.value.trim() : '';
          const reason = st ? reasonInp.value.trim() : '';
          if (st === '晚报到' && !expDate && !expNote) {
            toast('晚报到请填写预计报到日期或时间说明', 'warn');
            dateInp.focus();
            return false;
          }
          if ((st === '晚报到' || st === '拟退营' || st === '已退报') && !reason) {
            toast(`请填写「${st}」的原因说明`, 'warn');
            reasonInp.focus();
            return false;
          }
          const r = await runAction(event && event.currentTarget, () => api('/api/student/followup', {
            student_id: stu.id,
            followup_status: st,
            expected_arrival_date: expDate,
            expected_arrival_note: expNote,
            reason,
          }), {
            okMsg: st ? `已记录「${stu.name}」：${st}${expDate ? `（预计 ${expDate}）` : ''}` : `已重置「${stu.name}」为未联系`,
          });
          if (r === undefined) return false;
          sfx('ok');
          if (onSaved) await onSaved(r);
        },
      },
    ],
  });
}

export async function noshow(m) {
  const hp = getHashParams();
  let filterStatus = hp.get('status') || '';
  let filterCampus = hp.get('campus') || '';
  let filterClass = hp.get('class_name') || '';
  let filterSchool = hp.get('school') || '';
  let filterKw = hp.get('q') || '';
  let loadSeq = 0;
  let kwTimer = null;
  const canEditFu = canRecordFollowup();
  const canExport = has('report.export');

  const bannerHost = el('div');
  const pillsHost = el('div');
  const listHost = el('div', { class: 'stack-sm' }, skeletonRows(5));
  const countMeta = el('span', { class: 'filter-meta num' }, '');

  const kwInp = el('input', {
    type: 'search',
    class: 'input input-sm filter-kw',
    value: filterKw,
    placeholder: '搜姓名 / 本人电话 / 家长电话 / 招生主管 / 原因…',
  });
  const cpSel = el('select', { class: 'select select-sm', 'aria-label': '按校区筛选' }, el('option', { value: '' }, '全部校区'));
  const clSel = el('select', { class: 'select select-sm', 'aria-label': '按班级筛选' }, el('option', { value: '' }, '全部班级'));
  const schSel = el('select', { class: 'select select-sm', 'aria-label': '按学校筛选' }, el('option', { value: '' }, '全部学校'));

  function buildQs(extra = {}) {
    const qs = new URLSearchParams();
    if (filterKw.trim()) qs.set('q', filterKw.trim());
    if (filterCampus) qs.set('campus', filterCampus);
    if (filterClass) qs.set('class_name', filterClass);
    if (filterSchool) qs.set('school', filterSchool);
    if (filterStatus) qs.set('followup_status', filterStatus);
    for (const [k, v] of Object.entries(extra)) {
      if (v) qs.set(k, v);
    }
    return qs;
  }

  async function load(silent = false) {
    const my = ++loadSeq;
    setHashParams({
      status: filterStatus,
      campus: filterCampus,
      class_name: filterClass,
      school: filterSchool,
      q: filterKw.trim(),
    });
    if (!silent) listHost.replaceChildren(skeletonRows(4));
    try {
      const r = await api('/api/students/noshow?' + buildQs().toString(), undefined, 'GET', { silent });
      if (my !== loadSeq) return;

      const sum = r.summary || {};
      const td = r.today || todaySh();
      const rd = r.report_date || '';
      if (state.settings) state.settings.report_date = rd;

      bannerHost.replaceChildren(buildReportDateBanner({
        reportDate: rd,
        todayStr: td,
        unarrived: sum.total_unarrived || 0,
        uncontacted: sum.uncontacted || 0,
        late: sum.late || 0,
        quit: (sum.maybe_quit || 0) + (sum.quit || 0),
        arrivedToday: sum.arrived_today || 0,
        showGoBtn: false,
        onDateSaved: () => load(true),
      }));

      pillsHost.replaceChildren(quickPillsBar([
        { key: '', label: '全部未报到', count: sum.total_unarrived || 0 },
        { key: '__none__', label: '未联系', tone: 'warn', count: sum.uncontacted || 0 },
        { key: '联系中', label: '联系中', count: sum.contacting || 0 },
        { key: '晚报到', label: '晚报到', tone: 'warn', count: sum.late || 0 },
        { key: '按时报到', label: '按时报到', tone: 'info', count: sum.on_time || 0 },
        { key: '拟退营', label: '拟退营', tone: 'danger', count: sum.maybe_quit || 0 },
        { key: '已退报', label: '已退报', tone: 'danger', count: sum.quit || 0 },
      ], filterStatus, (k) => { filterStatus = k; load(false); }));

      fillSelect(cpSel, '全部校区', r.campuses || [], [['__none__', '未分校区']]);
      if (filterCampus) cpSel.value = filterCampus;
      fillSelect(clSel, '全部班级', r.classes || [], [['__none__', '未分班']]);
      if (filterClass) clSel.value = filterClass;
      fillSelect(schSel, '全部学校', r.schools || []);
      if (filterSchool) schSel.value = filterSchool;

      const rows = r.students || [];
      const rowIds = rows.map(x => x.id);
      countMeta.textContent = `当前筛选 ${rows.length} 人（总未报到 ${sum.total_unarrived || 0} / 已到校 ${sum.arrived_total || 0}）`;

      if (!rows.length) {
        listHost.replaceChildren(emptyState(
          'check-circle',
          sum.total_unarrived ? '当前筛选条件下没有未报到学员' : '太棒了，所有学员均已到校报到！',
          sum.total_unarrived ? '可切换上方跟进状态胶囊或清空筛选条件查看' : '目前没有处于「已导入」未报到状态的学员'
        ));
        return;
      }

      const tbl = el('table', { class: 'tbl' },
        el('thead', {}, el('tr', {},
          el('th', {}, '姓名'),
          el('th', {}, '联系电话（点号直拨）'),
          el('th', {}, '校区 / 班级 / 生源校'),
          el('th', {}, '招生主管'),
          el('th', {}, '缴费'),
          el('th', {}, '跟进状态'),
          el('th', {}, '预计报到时间'),
          el('th', {}, '晚报到 / 退报原因'),
          el('th', {}, '最近联系'),
          el('th', {}, '操作')
        )),
        el('tbody', {}, rows.map(s => {
          const expOverdue = s.followup_status === '晚报到' && s.expected_arrival_date && s.expected_arrival_date < td;
          const expTxt = [s.expected_arrival_date, s.expected_arrival_note].filter(Boolean).join(' ');
          const isQuit = s.followup_status === '已退报' || s.followup_status === '拟退营';
          return el('tr', {},
            el('td', { class: 'nowrap' },
              el('button', {
                type: 'button',
                class: 'link-btn',
                onclick: () => state.openStudentDrawer && state.openStudentDrawer(s.id, { listIds: rowIds, onChanged: () => load(true) }),
              }, s.name),
              el('div', { class: 'muted fs-xs' }, `${s.sex}${s.lodging ? ` · ${s.lodging}` : ''}${s.room_type ? `(${s.room_type})` : ''}`)
            ),
            el('td', { class: 'num nowrap' },
              s.phone ? el('div', {}, el('a', { href: `tel:${s.phone}`, class: 'link-btn num', style: 'font-weight:600' }, s.phone)) : el('div', { class: 'muted' }, '未填手机'),
              s.contact2_phone ? el('div', { class: 'fs-xs muted' }, `${s.contact2_name || '家长'}：`, el('a', { href: `tel:${s.contact2_phone}`, class: 'link-btn num' }, s.contact2_phone)) : null
            ),
            el('td', {},
              el('div', {}, `${s.campus || '未分校区'} · ${s.class_name || '未分班'}`),
              s.school ? el('div', { class: 'muted fs-xs' }, s.school) : null
            ),
            el('td', { class: 'nowrap muted' }, s.recruit_director || '—'),
            el('td', { class: 'nowrap' },
              s.fee_ok ? pill('已缴齐', 'ok') : pill(Number(s.paid_total) > 0 ? `已缴 ${fmtMoney(s.paid_total)}` : '未缴', Number(s.paid_total) > 0 ? 'warn' : 'neutral')
            ),
            el('td', { class: 'nowrap' }, followupPill(s.followup_status)),
            el('td', { class: 'num nowrap' },
              expTxt ? el('div', {}, el('strong', {}, expTxt), expOverdue ? el('div', { class: 'text-danger fs-xs' }, '已超预计日期') : null) : el('span', { class: 'muted' }, '—')
            ),
            el('td', { style: 'max-width:220px' },
              s.noshow_reason ? el('span', { class: 'fs-sm' }, s.noshow_reason) : el('span', { class: 'muted' }, '—')
            ),
            el('td', { class: 'num muted nowrap fs-xs' },
              s.followup_at
                ? el('div', {}, fmtDT(s.followup_at).slice(5, 16), el('div', {}, `${s.followup_by_name || s.followup_by || ''}${s.followup_count > 1 ? `（${s.followup_count}次）` : ''}`))
                : '未联系'
            ),
            el('td', { class: 'nowrap' }, el('div', { class: 'row gap-1', style: 'flex-wrap:nowrap' },
              canEditFu ? btn(s.followup_status ? '更新跟进' : '联系登记', {
                size: 'sm',
                variant: s.followup_status ? 'outline' : 'primary',
                iconName: 'phone',
                onClick: () => openFollowupDialog(s, { onSaved: () => load(true) }),
              }) : null,
              has('student.edit') ? btn('去报到', {
                size: 'sm', variant: 'ghost',
                onClick: () => navigate('#checkin', { sid: s.id, station: 'register' }),
              }) : null,
              isQuit && Number(s.paid_total) > 0 && has(['fee.record', 'fee.edit', 'deposit.refund']) ? btn('去财务', {
                size: 'sm', variant: 'outline',
                onClick: () => navigate('#fees', { tab: 'tuition', q: s.name }),
              }) : null
            ))
          );
        }))
      );

      const cards = el('div', { class: 'dt-mobile' }, ...rows.map(s => {
        const expTxt = [s.expected_arrival_date, s.expected_arrival_note].filter(Boolean).join(' ');
        return el('article', { class: 'm-card' },
          el('div', { class: 'm-card-head' },
            el('span', {}, s.name, el('span', { class: 'muted', style: 'margin-left:6px;font-weight:400' }, `${s.sex} · ${s.campus || '未分校区'} · ${s.class_name || '未分班'}`)),
            followupPill(s.followup_status)
          ),
          el('div', { class: 'm-card-grid' },
            el('div', { class: 'm-card-kv' }, el('span', { class: 'm-card-k' }, '本人电话'), s.phone ? el('a', { href: `tel:${s.phone}`, class: 'link-btn num' }, s.phone) : el('span', { class: 'muted' }, '未填')),
            el('div', { class: 'm-card-kv' }, el('span', { class: 'm-card-k' }, '家长电话'), s.contact2_phone ? el('a', { href: `tel:${s.contact2_phone}`, class: 'link-btn num' }, `${s.contact2_name || ''} ${s.contact2_phone}`) : el('span', { class: 'muted' }, '未填')),
            expTxt ? el('div', { class: 'm-card-kv' }, el('span', { class: 'm-card-k' }, '预计报到'), el('span', { class: 'num' }, expTxt)) : null,
            s.noshow_reason ? el('div', { class: 'm-card-kv' }, el('span', { class: 'm-card-k' }, '原因说明'), el('span', {}, s.noshow_reason)) : null
          ),
          el('div', { class: 'row gap-1' },
            canEditFu ? btn(s.followup_status ? '更新跟进' : '联系登记', { size: 'sm', variant: 'primary', iconName: 'phone', onClick: () => openFollowupDialog(s, { onSaved: () => load(true) }) }) : null,
            has('student.edit') ? btn('去报到', { size: 'sm', variant: 'outline', onClick: () => navigate('#checkin', { sid: s.id, station: 'register' }) }) : null
          )
        );
      }));

      listHost.replaceChildren(el('div', { class: 'table-wrap dt-desktop is-sticky' }, tbl), cards);
    } catch (e) {
      if (my === loadSeq) listHost.replaceChildren(el('div', { class: 'panel text-danger' }, e.message));
    }
  }

  kwInp.addEventListener('input', () => {
    clearTimeout(kwTimer);
    kwTimer = setTimeout(() => { filterKw = kwInp.value; load(false); }, 200);
  });
  cpSel.addEventListener('change', () => { filterCampus = cpSel.value; load(false); });
  clSel.addEventListener('change', () => { filterClass = clSel.value; load(false); });
  schSel.addEventListener('change', () => { filterSchool = schSel.value; load(false); });

  const unsub = onDataChange(['students', 'checkin', 'settings', 'fees'], () => load(true));
  state.cleanup = () => {
    clearTimeout(kwTimer);
    unsub();
  };

  m.append(
    pageHeader(
      '未报到联系跟进',
      '报到当天及之后集中跟进尚未到校学员：记录晚报到预计时间与原因、确认退报情况，所有联系全程留痕',
      [
        canEditReportDate() ? btn('设置/修改报到日期', {
          variant: 'outline', iconName: 'pencil',
          onClick: () => openReportDateDialog({ onSaved: () => load(true) }),
        }) : null,
        canExport ? btn('导出跟进表 (.xlsx)', {
          variant: 'outline', iconName: 'download',
          onClick: (e) => runAction(e && e.currentTarget, () => downloadFile(
            '/api/students/noshow?' + buildQs({ format: 'xlsx' }).toString(),
            `未报到联系跟进_${(state.settings && state.settings.report_date) || todaySh()}.xlsx`
          ), { okMsg: '已开始下载未报到联系跟进表' }),
        }) : null,
        btn('刷新', { variant: 'outline', iconName: 'refresh', onClick: () => load(false) }),
      ].filter(Boolean)
    ),
    el('div', { class: 'stack' },
      bannerHost,
      el('section', { class: 'panel stack-sm' },
        pillsHost,
        el('div', { class: 'filter-bar', style: 'margin-bottom:0' },
          kwInp, cpSel, clSel, schSel,
          btn('重置', {
            size: 'sm', variant: 'ghost', className: 'btn-reset',
            onClick: () => {
              filterStatus = ''; filterCampus = ''; filterClass = ''; filterSchool = ''; filterKw = '';
              kwInp.value = ''; cpSel.value = ''; clSel.value = ''; schSel.value = '';
              load(false);
            },
          }),
          countMeta
        ),
        listHost
      )
    )
  );

  await load(false);
}
