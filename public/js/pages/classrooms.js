// 教室管理与影院式可视化选座工作台（v4.2.0：画笔编排 + 双视角切换 + 按报名先后排座 + 横向 A4 打印）
import {
  api, state, has, fmtDT, getCampusItems, getClassItems,
  getHashParams, setHashParams, onDataChange,
} from '../api.js';
import {
  el, btn, pill, pageHeader, emptyState, openDialog, askConfirm, toast,
  matchKw, segControl, quickPillsBar, runAction,
} from '../ui.js';
import { icon } from '../icons.js';
import { printClassroomSeatChart } from '../print.js';
import { celebrate, sfx } from '../fx.js';

const ZONE_COLORS = [
  { key: 'teal', label: '松青', cls: 'zone-teal' },
  { key: 'amber', label: '琥珀', cls: 'zone-amber' },
  { key: 'blue', label: '海蓝', cls: 'zone-blue' },
  { key: 'purple', label: '堇紫', cls: 'zone-purple' },
  { key: 'rose', label: '玫瑰', cls: 'zone-rose' },
];

const ORDER_SOURCE_TONE = {
  '报名时间': 'ok',
  '缴清时间': 'info',
  '建档顺序': 'neutral',
};

function getZoneCls(zoneName, zones) {
  const zn = String(zoneName || '').trim();
  if (!zn) return '';
  const hit = (zones || []).find(z => z && String(z.name || '').trim() === zn);
  const key = hit && hit.color ? hit.color : 'teal';
  const match = ZONE_COLORS.find(c => c.key === key);
  return match ? match.cls : 'zone-teal';
}

function getSeatKey(r, c) {
  return `${Number(r)}_${Number(c)}`;
}

function shortSeatText(seat) {
  return String(seat.seat_no || `${seat.r}-${seat.c}`);
}

export async function classrooms(m) {
  const hp = getHashParams();
  const canManage = has('classroom.manage');
  const canAssign = has('classroom.assign');
  const canViewStu = has('student.view');

  let activeCampus = hp.get('campus') || ''; // '' | '__none__' | campusName
  let activeCid = Number(hp.get('cid') || 0) || 0;
  let initialSid = Number(hp.get('sid') || 0) || 0;
  let viewMode = (hp.get('mode') === 'edit' && canManage) ? 'edit' : 'seat'; // seat | edit
  let perspective = 'student'; // student | teacher
  let allCampusFlag = 0; // 0 = 仅本班(当教室绑班时), 1 = 全校区未落座
  let pendingKw = '';
  let pickedPending = null;
  let highlightOccSid = initialSid || 0;

  let campusItems = [];
  let classItems = [];
  let teachers = [];
  let roomList = [];
  let layout = { classroom: null, seats: [], pending_students: [] };
  let listSeq = 0;
  let layoutSeq = 0;

  // 编排模式草稿状态
  let brush = 'seat'; // seat | aisle | disabled | zone
  let brushNote = '柱子';
  let brushZone = '';
  let draftZones = [];
  let draftMap = new Map(); // `${r}_${c}` -> mutable seat copy
  let dirtyKeys = new Set();

  const campusBarHost = el('div');
  const stripHost = el('div');
  const stageHost = el('div', { class: 'stack' });

  function syncHash() {
    setHashParams({
      campus: activeCampus,
      cid: activeCid ? String(activeCid) : '',
      mode: viewMode === 'edit' ? 'edit' : '',
    });
  }

  function resetDraftFromLayout() {
    const cr = layout.classroom;
    draftZones = Array.isArray(cr && cr.zones)
      ? cr.zones.map(z => ({ name: String(z.name || ''), color: z.color || 'teal', school: String(z.school || '') }))
      : [];
    draftMap = new Map();
    for (const s of (layout.seats || [])) {
      draftMap.set(getSeatKey(s.r, s.c), {
        id: s.id,
        r: Number(s.r),
        c: Number(s.c),
        status: s.status || 'seat',
        zone: s.zone || '',
        seat_no: s.seat_no || '',
        note: s.note || '',
        occupant: s.occupant || null,
      });
    }
    dirtyKeys = new Set();
    if (brushZone && !draftZones.some(z => z.name === brushZone)) {
      brushZone = draftZones[0] ? draftZones[0].name : '';
    } else if (!brushZone && draftZones[0]) {
      brushZone = draftZones[0].name;
    }
  }

  async function confirmDiscardDirty() {
    if (!dirtyKeys.size) return true;
    return askConfirm('放弃未保存的座位编排？', `当前有 ${dirtyKeys.size} 处座位改动尚未保存，切换将丢失这些改动。`, { danger: true, ok: '放弃改动' });
  }

  /* ---- 校区切换条 ---- */
  function renderCampusBar() {
    const names = campusItems.map(c => c.name).filter(Boolean);
    if (activeCampus && activeCampus !== '__none__' && !names.includes(activeCampus)) names.push(activeCampus);
    const hasUnassigned = roomList.some(r => !r.campus);
    if (!names.length && !hasUnassigned && activeCampus !== '__none__') {
      campusBarHost.hidden = true;
      campusBarHost.replaceChildren();
      return;
    }
    campusBarHost.hidden = false;
    const pills = [
      { key: '', label: '全部校区' },
      ...names.map(nm => ({ key: nm, label: nm })),
    ];
    if (hasUnassigned || activeCampus === '__none__') {
      pills.push({ key: '__none__', label: '未归属校区', tone: 'warn' });
    }
    campusBarHost.replaceChildren(quickPillsBar(pills, activeCampus, async (next) => {
      if (next === activeCampus) return;
      if (!(await confirmDiscardDirty())) return;
      activeCampus = next;
      activeCid = 0;
      pickedPending = null;
      syncHash();
      await loadList(false);
    }));
  }

  /* ---- 教室卡片条 ---- */
  function renderStrip() {
    if (!roomList.length) {
      stripHost.replaceChildren(emptyState(
        'building-2',
        '暂无教室',
        canManage ? '点击右上角「新建教室」即可创建教室并生成影院式座位图' : '请联系教务或管理员先创建教室'
      ));
      return;
    }
    stripHost.replaceChildren(el('div', { class: 'classroom-card-strip' }, ...roomList.map(cr => {
      const isAct = Number(cr.id) === Number(activeCid);
      const cls = isAct ? 'classroom-card is-active' : 'classroom-card';
      return el('button', {
        type: 'button',
        class: cls,
        onclick: async () => {
          if (Number(cr.id) === Number(activeCid)) return;
          if (!(await confirmDiscardDirty())) return;
          activeCid = cr.id;
          pickedPending = null;
          allCampusFlag = 0;
          syncHash();
          renderStrip();
          await loadLayout(false);
        },
      },
        el('div', { class: 'row-between gap-1', style: 'align-items:center' },
          el('strong', { style: 'font-size:var(--text-sm)' }, cr.name),
          cr.class_name ? pill(cr.class_name, 'info') : pill('通用', 'neutral')
        ),
        el('div', { class: 'muted-sm', style: 'margin-top:2px' }, [
          !activeCampus && cr.campus ? cr.campus : '',
          cr.location || '',
          cr.manager_name ? `负责：${cr.manager_name}` : '',
        ].filter(Boolean).join(' · ') || `${cr.rows}排 × ${cr.cols}列`),
        el('div', { class: 'row gap-1', style: 'margin-top:4px;font-size:12px' },
          el('span', { class: 'num', style: 'font-weight:600' }, `已坐 ${cr.used_seats || 0} / ${cr.total_seats || 0}`),
          cr.disabled_count > 0 ? el('span', { class: 'muted-sm num' }, `禁用 ${cr.disabled_count}`) : null,
          cr.aisle_count > 0 ? el('span', { class: 'muted-sm num' }, `过道 ${cr.aisle_count}`) : null
        )
      );
    })));
  }

  /* ---- 教室新建 / 编辑弹窗 ---- */
  async function openClassroomModal(existing = null) {
    if (!campusItems.length || !classItems.length) {
      const [cps, cls] = await Promise.all([
        getCampusItems().catch(() => campusItems),
        getClassItems().catch(() => classItems),
      ]);
      campusItems = cps || [];
      classItems = cls || [];
    }
    const campusNames = campusItems.map(c => c.name).filter(Boolean);
    if (existing && existing.campus && !campusNames.includes(existing.campus)) campusNames.push(existing.campus);
    const defaultCampus = existing
      ? String(existing.campus || '')
      : (activeCampus === '__none__' ? '' : (activeCampus || campusNames[0] || ''));

    const cpSel = el('select', { class: 'select', disabled: !!(existing && Number(existing.used_seats) > 0) },
      ...campusNames.map(nm => el('option', { value: nm, selected: nm === defaultCampus }, nm)),
      el('option', { value: '', selected: defaultCampus === '' }, '未归属校区')
    );
    const nameInp = el('input', { class: 'input', maxlength: 40, value: existing ? existing.name : '', placeholder: '如 大教室101 / A302' });
    const locInp = el('input', { class: 'input', maxlength: 60, value: existing ? (existing.location || '') : '', placeholder: '如 教学楼 3 楼西侧' });
    const rowsInp = el('input', { class: 'input num', type: 'number', min: '1', max: '30', value: String(existing ? existing.rows : 8) });
    const colsInp = el('input', { class: 'input num', type: 'number', min: '1', max: '30', value: String(existing ? existing.cols : 10) });
    const mgrSel = el('select', { class: 'select' },
      el('option', { value: '' }, '暂不指定负责人'),
      ...teachers.map(t => el('option', { value: String(t.id), selected: existing && Number(existing.manager_id) === Number(t.id) }, `${t.name}${t.position ? `（${t.position}）` : ''}`))
    );
    const clsSel = el('select', { class: 'select' });
    const syncClassOpts = (selectedId) => {
      const cp = String(cpSel.value || '').trim();
      const filtered = (classItems || []).filter(c => {
        const cCp = String(c.campus_name || c.campus || '').trim();
        return !cp || cCp === cp;
      });
      const opts = [el('option', { value: '' }, '通用教室（不限班级）')];
      for (const c of filtered) {
        const cCp = String(c.campus_name || c.campus || '').trim();
        const label = !cp && cCp ? `${c.name}（${cCp}）` : c.name;
        opts.push(el('option', { value: String(c.id), selected: String(c.id) === String(selectedId || '') }, label));
      }
      clsSel.replaceChildren(...opts);
      clsSel.value = selectedId ? String(selectedId) : '';
    };
    syncClassOpts(existing && existing.class_id ? existing.class_id : '');
    cpSel.addEventListener('change', () => syncClassOpts(''));

    const noteInp = el('input', { class: 'input', maxlength: 120, value: existing ? (existing.note || '') : '', placeholder: '可选备注（如 配投影仪与空调）' });

    openDialog({
      title: existing ? `编辑教室：${existing.name}` : '新建教室',
      description: '设置行列数后自动生成影院式座椅网格，创建后可用画笔工具设置过道、不可用柱位与分区。',
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'grid-2' },
          el('div', { class: 'field' }, el('label', {}, '归属校区'), cpSel),
          el('div', { class: 'field' }, el('label', {}, '教室名称（必填）'), nameInp)
        ),
        el('div', { class: 'field' }, el('label', {}, '所在位置'), locInp),
        el('div', { class: 'grid-2' },
          el('div', { class: 'field' }, el('label', {}, '排数 / 行数（1–30）'), rowsInp),
          el('div', { class: 'field' }, el('label', {}, '每排列数（1–30）'), colsInp)
        ),
        el('div', { class: 'grid-2' },
          el('div', { class: 'field' }, el('label', {}, '教室负责人'), mgrSel),
          el('div', { class: 'field' }, el('label', {}, '绑定班级'), clsSel)
        ),
        el('div', { class: 'field' }, el('label', {}, '备注'), noteInp)
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: existing ? '保存修改' : '创建教室',
          variant: 'primary',
          onClick: async ({ event }) => {
            const nm = nameInp.value.trim();
            const rows = Math.trunc(Number(rowsInp.value));
            const cols = Math.trunc(Number(colsInp.value));
            if (!nm) { toast('请填写教室名称', 'warn'); nameInp.focus(); return false; }
            if (!Number.isInteger(rows) || rows < 1 || rows > 30) { toast('排数须为 1–30 整数', 'warn'); return false; }
            if (!Number.isInteger(cols) || cols < 1 || cols > 30) { toast('列数须为 1–30 整数', 'warn'); return false; }
            const r = await runAction(event && event.currentTarget, () => api('/api/classrooms/save', {
              id: existing ? existing.id : undefined,
              campus: existing && Number(existing.used_seats) > 0 ? String(existing.campus || '') : cpSel.value,
              name: nm,
              location: locInp.value.trim(),
              rows,
              cols,
              manager_id: mgrSel.value ? Number(mgrSel.value) : null,
              class_id: clsSel.value ? Number(clsSel.value) : null,
              note: noteInp.value.trim(),
            }), { okMsg: existing ? '教室信息已更新' : '教室已创建' });
            if (r === undefined) return false;
            sfx('ok');
            if (!existing && r && r.id) activeCid = r.id;
            else if (!existing && r && r.classroom && r.classroom.id) activeCid = r.classroom.id;
            syncHash();
            await loadList(true);
          },
        },
      ],
    });
  }

  /* ---- 按报名顺序一键排座（Dry-run 预览 + 落座） ---- */
  function openAutoSeatDialog() {
    const cr = layout.classroom;
    if (!cr) return;
    const zones = Array.isArray(cr.zones) ? cr.zones : [];
    const zoneSel = el('select', { class: 'select select-sm' },
      el('option', { value: '' }, '全部可用空座'),
      ...zones.map(z => el('option', { value: z.name }, `${z.name}${z.school ? `（${z.school}）` : ''}`))
    );
    const schools = [...new Set((layout.pending_students || []).map(p => String(p.school || '').trim()).filter(Boolean))].sort();
    const schoolSel = el('select', { class: 'select select-sm' },
      el('option', { value: '' }, '全部院校'),
      ...schools.map(sc => el('option', { value: sc }, sc))
    );
    const schoolInp = el('input', { class: 'input input-sm', placeholder: '或手动输入学校过滤…', style: 'width:150px' });
    const classes = [...new Set((layout.pending_students || []).map(p => String(p.class_name || '').trim()).filter(Boolean))].sort();
    const clsSel = el('select', { class: 'select select-sm' },
      el('option', { value: '' }, cr.class_name ? `默认本班（${cr.class_name}）` : '全部班级'),
      ...classes.map(cn => el('option', { value: cn }, cn))
    );
    const orderSel = el('select', { class: 'select select-sm' },
      el('option', { value: 'front_to_back' }, '前排优先（从前到后、从左到右）'),
      el('option', { value: 'seat_no' }, '按座位号升序')
    );

    const prevHost = el('div', { class: 'stack-sm' }, el('p', { class: 'muted' }, '点击「预览排座名单」查看报名先后排序与拟落座位置'));
    let lastPreview = null;

    const getPayload = (dryRun) => ({
      classroom_id: cr.id,
      zone: zoneSel.value || '',
      school: schoolInp.value.trim() || schoolSel.value || '',
      class_name: clsSel.value || '',
      seat_order: orderSel.value,
      dry_run: dryRun,
    });

    async function doPreview(btnEl) {
      const r = await runAction(btnEl || null, () => api('/api/classroom/auto-seat', getPayload(true)));
      if (r === undefined) return;
      lastPreview = r;
      const details = r.details || [];
      const skipped = r.skipped || [];
      const nodes = [
        el('div', { class: 'row gap-2' },
          pill(`拟排座 ${r.assigned || details.length} 人`, details.length ? 'ok' : 'neutral'),
          skipped.length ? pill(`跳过 ${skipped.length} 人`, 'warn') : null
        ),
      ];
      if (details.length) {
        nodes.push(el('div', { class: 'table-wrap', style: 'max-height:240px' }, el('table', { class: 'tbl' },
          el('thead', {}, el('tr', {}, el('th', {}, '序号'), el('th', {}, '姓名'), el('th', {}, '班级/学校'), el('th', {}, '排序依据'), el('th', {}, '拟分座位'))),
          el('tbody', {}, details.map((d, i) => el('tr', {},
            el('td', { class: 'num' }, `#${d.rank || i + 1}`),
            el('td', {}, el('strong', {}, d.name)),
            el('td', { class: 'muted' }, [d.class_name, d.school].filter(Boolean).join(' · ') || '—'),
            el('td', {}, pill(d.order_source || '建档顺序', ORDER_SOURCE_TONE[d.order_source] || 'neutral')),
            el('td', { class: 'num' }, el('strong', {}, `${d.seat_no}号座${d.zone ? `（${d.zone}）` : ''}`))
          )))
        )));
      }
      if (skipped.length) {
        nodes.push(el('div', { class: 'muted-sm' }, `跳过原因：${skipped.slice(0, 8).map(x => `${x.name}（${x.why || x.reason || '无空座'}）`).join('、')}${skipped.length > 8 ? '…' : ''}`));
      }
      prevHost.replaceChildren(...nodes.filter(Boolean));
    }

    openDialog({
      title: `按报名顺序一键排座 · ${cr.name}`,
      description: '排序优先级：报名时间 → 四项必缴缴清时间 → 建档顺序；预览模式不会改动数据库。',
      size: 'lg',
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'row gap-1', style: 'flex-wrap:wrap;align-items:center' },
          zoneSel, clsSel, schoolSel, schoolInp, orderSel,
          btn('预览排座名单', { size: 'sm', variant: 'outline', iconName: 'search', onClick: (e) => doPreview(e && e.currentTarget) })
        ),
        prevHost
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '确认执行排座',
          variant: 'primary',
          iconName: 'sparkles',
          onClick: async ({ event }) => {
            if (!lastPreview || !(lastPreview.assigned || (lastPreview.details && lastPreview.details.length))) {
              toast('请先点击「预览排座名单」确认有可落座学员', 'warn');
              return false;
            }
            const r = await runAction(event && event.currentTarget, () => api('/api/classroom/auto-seat', getPayload(false)), {
              okMsg: (ret) => `自动排座完成：已落座 ${ret.assigned} 人${ret.skipped && ret.skipped.length ? `，跳过 ${ret.skipped.length} 人` : ''}`,
            });
            if (r === undefined) return false;
            celebrate();
            sfx('ok');
            await loadList(true);
          },
        },
      ],
    });
    doPreview(null);
  }

  /* ---- 座位详情 / 换座 / 互换 / 取消座位弹窗 ---- */
  function openSeatDetailDialog(seat) {
    const occ = seat.occupant;
    if (!occ || occ.masked) return;
    const freeSeats = (layout.seats || []).filter(s => s.status === 'seat' && !s.occupant);
    const otherSeated = (layout.seats || []).filter(s => s.status === 'seat' && s.occupant && !s.occupant.masked && Number(s.occupant.student_id) !== Number(occ.student_id));

    const body = el('div', { class: 'stack-sm' },
      el('div', { class: 'row gap-2', style: 'align-items:center' },
        pill(`${seat.seat_no || `${seat.r}-${seat.c}`}号座`, 'info'),
        seat.zone ? pill(seat.zone, 'neutral') : null,
        pill(occ.status || '在训', 'ok')
      ),
      el('div', { style: 'padding:10px 12px;border-radius:var(--radius);background:var(--muted);line-height:1.7;font-size:var(--text-sm)' },
        el('div', {}, '姓名：', el('strong', {}, occ.name), occ.sex ? `（${occ.sex}）` : ''),
        occ.report_no ? el('div', {}, `报到号：${occ.report_no}`) : null,
        el('div', {}, `班级：${occ.class_name || '未分班'}${occ.school ? ` · ${occ.school}` : ''}`),
        occ.phone ? el('div', {}, `电话：${occ.phone}`) : null,
        occ.signup_at ? el('div', { class: 'muted-sm' }, `报名时间：${fmtDT(occ.signup_at) || occ.signup_at}`) : null,
        occ.arrived_at ? el('div', { class: 'muted-sm' }, `到校时间：${fmtDT(occ.arrived_at) || occ.arrived_at}`) : null
      )
    );

    const actions = [{ label: '关闭', variant: 'outline' }];
    if (canViewStu) {
      actions.push({
        label: '查看档案',
        variant: 'ghost',
        iconName: 'user',
        onClick: () => { if (state.openStudentDrawer) state.openStudentDrawer(occ.student_id); },
      });
    }
    if (canAssign) {
      actions.push({
        label: '换到空座',
        variant: 'outline',
        onClick: () => {
          if (!freeSeats.length) { toast('当前教室暂无其他空座', 'warn'); return false; }
          const nextSel = el('select', { class: 'select' },
            ...freeSeats.map(fs => el('option', { value: fs.id }, `${shortSeatText(fs)}号座${fs.zone ? `（${fs.zone}）` : ''}`))
          );
          openDialog({
            title: `换座：${occ.name}（现 ${shortSeatText(seat)}号座）`,
            content: el('div', { class: 'field' }, el('label', {}, '选择目标空座'), nextSel),
            actions: [
              { label: '取消', variant: 'outline' },
              {
                label: '确认换座',
                variant: 'primary',
                onClick: async ({ event }) => {
                  const r = await runAction(event && event.currentTarget, () => api('/api/seat/assign', {
                    student_id: occ.student_id,
                    seat_id: Number(nextSel.value),
                  }), { okMsg: (ret) => `${occ.name} 已换至 ${ret.seat_no}号座` });
                  if (r === undefined) return false;
                  sfx('ok');
                  await loadList(true);
                },
              },
            ],
          });
        },
      });
      actions.push({
        label: '互换座位',
        variant: 'outline',
        iconName: 'arrow-left-right',
        onClick: () => {
          if (!otherSeated.length) { toast('当前教室暂无其他可互换同学', 'warn'); return false; }
          const targetSel = el('select', { class: 'select' },
            ...otherSeated.map(os => el('option', { value: os.occupant.student_id }, `${os.occupant.name}（${shortSeatText(os)}号座${os.occupant.class_name ? ` · ${os.occupant.class_name}` : ''}）`))
          );
          openDialog({
            title: `互换座位：${occ.name}（${shortSeatText(seat)}号座）`,
            content: el('div', { class: 'field' }, el('label', {}, '选择要互换座位的同学'), targetSel),
            actions: [
              { label: '取消', variant: 'outline' },
              {
                label: '确认互换',
                variant: 'primary',
                onClick: async ({ event }) => {
                  const r = await runAction(event && event.currentTarget, () => api('/api/seat/swap', {
                    a_student_id: occ.student_id,
                    b_student_id: Number(targetSel.value),
                  }), { okMsg: '座位互换完成' });
                  if (r === undefined) return false;
                  sfx('ok');
                  await loadList(true);
                },
              },
            ],
          });
        },
      });
      actions.push({
        label: '取消座位',
        variant: 'destructive-outline',
        onClick: async ({ event }) => {
          const target = event && event.currentTarget;
          if (!(await askConfirm('取消座位？', `将 ${occ.name} 移出 ${layout.classroom.name} · ${shortSeatText(seat)}号座？`, { danger: true }))) return false;
          const r = await runAction(target, () => api('/api/seat/unassign', { student_id: occ.student_id }), { okMsg: '已取消座位' });
          if (r === undefined) return false;
          await loadList(true);
        },
      });
    }

    openDialog({
      title: `座位详情 · ${layout.classroom.name} ${shortSeatText(seat)}号座`,
      content: body,
      actions,
    });
  }

  /* ---- 快捷新建区域弹窗 ---- */
  function openNewZoneDialog(onAdded) {
    const nameInp = el('input', { class: 'input', maxlength: 20, placeholder: '如 A区 / 前排VIP / 一中专座' });
    const colorSel = el('select', { class: 'select' },
      ...ZONE_COLORS.map(c => el('option', { value: c.key }, c.label))
    );
    const schoolInp = el('input', { class: 'input', maxlength: 40, placeholder: '可选：关联学校名称' });
    openDialog({
      title: '新建座位区域',
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'field' }, el('label', {}, '区域名称（必填）'), nameInp),
        el('div', { class: 'field' }, el('label', {}, '区域色条'), colorSel),
        el('div', { class: 'field' }, el('label', {}, '可选指定学校'), schoolInp)
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '添加区域',
          variant: 'primary',
          onClick: () => {
            const nm = nameInp.value.trim();
            if (!nm) { toast('请填写区域名称', 'warn'); nameInp.focus(); return false; }
            if (draftZones.some(z => z.name === nm)) { toast('区域名称已存在', 'warn'); return false; }
            draftZones.push({ name: nm, color: colorSel.value, school: schoolInp.value.trim() });
            brushZone = nm;
            brush = 'zone';
            if (onAdded) onAdded();
          },
        },
      ],
    });
  }

  /* ---- 保存编排（支持可选自动重编号） ---- */
  async function saveDraftSeats({ autoRenumber = false, renumberMode = 'row_lr', btnEl = null } = {}) {
    const cr = layout.classroom;
    if (!cr) return false;
    const updates = [];
    for (const k of dirtyKeys) {
      const s = draftMap.get(k);
      if (!s) continue;
      updates.push({
        seat_id: s.id || undefined,
        r: s.r,
        c: s.c,
        status: s.status,
        zone: s.zone || '',
        seat_no: s.seat_no || '',
        note: s.note || '',
      });
    }
    const r = await runAction(btnEl, () => api('/api/classroom/seats/batch-update', {
      classroom_id: cr.id,
      updates,
      zones: draftZones,
      auto_renumber: autoRenumber,
      renumber_mode: renumberMode,
    }), { okMsg: autoRenumber ? '编排已保存并自动重编座位号' : '座位编排已保存' });
    if (r === undefined) return false;
    sfx('ok');
    dirtyKeys.clear();
    await loadList(true);
    return true;
  }

  function openRenumberDialog() {
    let mode = 'row_lr';
    const modeSeg = segControl([
      { value: 'row_lr', label: '前排左→右' },
      { value: 'row_snake', label: '蛇形顺排' },
      { value: 'zone_row', label: '按区域顺序' },
    ], mode, (v) => { mode = v; });
    openDialog({
      title: '自动重编座位号',
      description: '将先保存当前全部未提交的编排改动，再对所有可用座位重新编号（过道与不可用位清空座号）。',
      content: el('div', { class: 'field' }, el('label', {}, '编号方式'), modeSeg),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '保存并重编号',
          variant: 'primary',
          onClick: async ({ event }) => saveDraftSeats({
            autoRenumber: true,
            renumberMode: mode,
            btnEl: event && event.currentTarget,
          }),
        },
      ],
    });
  }

  /* ---- 渲染图例 ---- */
  function buildLegend(zones) {
    const items = [
      el('span', { class: 'row gap-1', style: 'align-items:center' }, el('i', { class: 'seat-cell is-free', style: 'width:16px;height:14px;min-height:14px;padding:0;display:inline-block' }), el('span', { class: 'muted-sm' }, '空座')),
      el('span', { class: 'row gap-1', style: 'align-items:center' }, el('i', { class: 'seat-cell is-used', style: 'width:16px;height:14px;min-height:14px;padding:0;display:inline-block' }), el('span', { class: 'muted-sm' }, '已落座')),
      el('span', { class: 'row gap-1', style: 'align-items:center' }, el('i', { class: 'seat-cell is-aisle', style: 'width:16px;height:14px;min-height:14px;padding:0;display:inline-block;border:1px dashed var(--border)' }), el('span', { class: 'muted-sm' }, '过道')),
      el('span', { class: 'row gap-1', style: 'align-items:center' }, el('i', { class: 'seat-cell is-disabled', style: 'width:16px;height:14px;min-height:14px;padding:0;display:inline-block' }), el('span', { class: 'muted-sm' }, '不可用')),
    ];
    for (const z of (zones || [])) {
      const zCls = getZoneCls(z.name, zones);
      items.push(el('span', { class: 'row gap-1', style: 'align-items:center' },
        el('i', { class: `seat-cell is-free ${zCls}`, style: 'width:14px;height:14px;min-height:14px;padding:0;display:inline-block' }),
        el('span', { class: 'muted-sm' }, `${z.name}${z.school ? `（${z.school}）` : ''}`)
      ));
    }
    return el('div', { class: 'seat-legend' }, ...items);
  }

  /* ---- 主舞台渲染 ---- */
  function renderStage() {
    const cr = layout.classroom;
    if (!cr) {
      stageHost.replaceChildren();
      return;
    }

    if (viewMode === 'edit' && canManage) {
      renderEditStage(cr);
    } else {
      renderSeatStage(cr);
    }
  }

  function renderSeatStage(cr) {
    const seats = layout.seats || [];
    const byKey = new Map(seats.map(s => [getSeatKey(s.r, s.c), s]));
    const rowsArr = Array.from({ length: cr.rows }, (_, i) => i + 1);
    const colsArr = Array.from({ length: cr.cols }, (_, i) => i + 1);
    if (perspective === 'teacher') {
      rowsArr.reverse();
      colsArr.reverse();
    }

    const perspSeg = segControl([
      { value: 'student', label: '讲台在上（学生视角）' },
      { value: 'teacher', label: '讲台在下（老师视角）' },
    ], perspective, (v) => { perspective = v; renderSeatStage(cr); }, 'seg-sm');

    const toolbar = el('div', { class: 'row-between gap-2', style: 'flex-wrap:wrap;align-items:center' },
      el('div', { class: 'row gap-2', style: 'flex-wrap:wrap;align-items:center' },
        el('h2', { class: 'panel-title', style: 'margin:0' }, cr.name),
        cr.class_name ? pill(`绑定班级：${cr.class_name}`, 'info') : null,
        perspSeg
      ),
      el('div', { class: 'row gap-1', style: 'flex-wrap:wrap' },
        canAssign ? btn('按报名顺序一键排座', { size: 'sm', variant: 'primary', iconName: 'sparkles', onClick: openAutoSeatDialog }) : null,
        btn('打印座位表', { size: 'sm', variant: 'outline', iconName: 'printer', onClick: () => printClassroomSeatChart(cr, seats, perspective) }),
        canManage ? btn('编辑教室', { size: 'sm', variant: 'outline', iconName: 'pencil', onClick: () => openClassroomModal(cr) }) : null,
        canManage ? btn('删除教室', {
          size: 'sm',
          variant: 'destructive-outline',
          iconName: 'trash',
          disabled: Number(cr.used_seats) > 0,
          title: Number(cr.used_seats) > 0 ? '教室内已有学员落座，请先取消座位后再删' : '删除该空教室',
          onClick: async (e) => {
            const target = e && e.currentTarget;
            if (!(await askConfirm('删除教室？', `确认删除「${cr.name}」及其全部座位配置？`, { danger: true, ok: '确认删除' }))) return;
            const r = await runAction(target, () => api('/api/classrooms/delete', { id: cr.id }), { okMsg: '教室已删除' });
            if (r === undefined) return;
            activeCid = 0;
            syncHash();
            await loadList(true);
          },
        }) : null
      )
    );

    // 左侧待排座队列
    const pSearch = el('input', { type: 'search', class: 'input input-sm', value: pendingKw, placeholder: '搜姓名/手机/学校/班级…', style: 'width:100%' });
    const pListHost = el('div', { class: 'pend-list' });
    const pNoticeHost = el('div');

    const renderPendingList = () => {
      const allPending = layout.pending_students || [];
      if (pickedPending && !allPending.some(p => Number(p.id) === Number(pickedPending.id))) {
        pickedPending = null;
      }
      if (pickedPending) {
        pNoticeHost.replaceChildren(el('div', { class: 'notice', 'data-tone': 'info', style: 'padding:6px 10px;font-size:12px' },
          el('span', {}, '已选 ', el('strong', {}, pickedPending.name), '，点右侧空座直接落座'),
          btn('取消', { size: 'sm', variant: 'ghost', onClick: () => { pickedPending = null; renderPendingList(); renderGridOnly(); } })
        ));
      } else {
        pNoticeHost.replaceChildren();
      }
      const filtered = allPending.filter(p => matchKw(pendingKw, p.name, p.phone, p.school, p.class_name, p.report_no, p.major));
      if (!filtered.length) {
        pListHost.replaceChildren(el('p', { class: 'muted', style: 'text-align:center;padding:18px 0' }, allPending.length ? '无匹配待排座学员' : '当前范围学员均已落座'));
        return;
      }
      pListHost.replaceChildren(...filtered.map(p => {
        const isPicked = pickedPending && Number(pickedPending.id) === Number(p.id);
        return el('button', {
          type: 'button',
          class: isPicked ? 'pend-item is-picked' : 'pend-item',
          onclick: () => {
            if (!canAssign) { toast('当前为只读查看权限，无法分配座位', 'warn'); return; }
            pickedPending = isPicked ? null : p;
            renderPendingList();
            renderGridOnly();
          },
        },
          el('div', { class: 'row-between gap-1', style: 'align-items:center' },
            el('div', { class: 'row gap-1', style: 'align-items:center;min-width:0' },
              el('span', { class: 'seat-order-badge num' }, `#${p.rank || '—'}`),
              el('strong', { style: 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, p.name)
            ),
            pill(p.order_source || '建档顺序', ORDER_SOURCE_TONE[p.order_source] || 'neutral')
          ),
          el('div', { class: 'muted-sm', style: 'margin-top:2px' }, [p.class_name || '未分班', p.school || '', p.major || ''].filter(Boolean).join(' · '))
        );
      }));
    };

    const scopeSeg = cr.class_id ? segControl([
      { value: '0', label: `仅本班` },
      { value: '1', label: '全校区未落座' },
    ], String(allCampusFlag), async (v) => {
      allCampusFlag = Number(v);
      await loadLayout(false);
    }, 'seg-sm') : null;

    pSearch.addEventListener('input', () => { pendingKw = pSearch.value; renderPendingList(); });

    // 右侧影院画布
    const gridHost = el('div', { class: 'seat-canvas-wrap' });
    const renderGridOnly = () => {
      const cells = [];
      for (const r of rowsArr) {
        cells.push(el('div', { class: 'seat-row-label num' }, `${r}排`));
        for (const c of colsArr) {
          const seat = byKey.get(getSeatKey(r, c)) || { r, c, status: 'aisle', zone: '', seat_no: '', note: '', occupant: null };
          const zCls = getZoneCls(seat.zone, cr.zones);
          if (seat.status === 'aisle') {
            cells.push(el('div', { class: 'seat-cell is-aisle', 'aria-hidden': 'true' }));
          } else if (seat.status === 'disabled') {
            cells.push(el('div', {
              class: 'seat-cell is-disabled',
              title: `不可用${seat.note ? `：${seat.note}` : ''}`,
            }, el('span', { class: 'muted-sm', style: 'font-size:11px' }, seat.note ? seat.note.slice(0, 3) : '禁用')));
          } else if (seat.occupant) {
            const occ = seat.occupant;
            if (occ.masked) {
              cells.push(el('button', {
                type: 'button',
                class: ['seat-cell is-used', zCls].filter(Boolean).join(' '),
                style: 'opacity:.72;cursor:not-allowed',
                title: `${shortSeatText(seat)}号座 · 已占（数据范围外学员，无权查看/操作）`,
                onclick: () => toast('该座位由数据范围外学员占用，无权操作', 'warn'),
              },
                el('span', { class: 'muted-sm num', style: 'font-size:10.5px;line-height:1.1' }, shortSeatText(seat)),
                el('span', { class: 'muted-sm', style: 'font-size:11.5px;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, '已占·无权')
              ));
              continue;
            }
            const isSel = highlightOccSid && Number(occ.student_id) === Number(highlightOccSid);
            cells.push(el('button', {
              type: 'button',
              class: ['seat-cell is-used', zCls, isSel ? 'is-selected' : ''].filter(Boolean).join(' '),
              title: `${shortSeatText(seat)}号座 · ${occ.name}${occ.class_name ? `（${occ.class_name}）` : ''}${seat.zone ? ` · ${seat.zone}` : ''}`,
              onclick: () => {
                highlightOccSid = occ.student_id;
                openSeatDetailDialog(seat);
              },
            },
              el('span', { class: 'muted-sm num', style: 'font-size:10.5px;line-height:1.1' }, shortSeatText(seat)),
              el('span', { style: 'font-weight:600;font-size:12px;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, occ.name)
            ));
          } else {
            const isHl = !!(pickedPending && canAssign);
            cells.push(el('button', {
              type: 'button',
              class: ['seat-cell is-free', zCls, isHl ? 'is-highlight' : ''].filter(Boolean).join(' '),
              title: `${shortSeatText(seat)}号座 · 空座${seat.zone ? `（${seat.zone}）` : ''}${isHl ? ' · 点击落座' : ''}`,
              onclick: async (e) => {
                if (!canAssign) { toast('当前为只读查看权限', 'warn'); return; }
                const trySeatAssign = async (studentId, studentName, overrideExtra = {}) => {
                  try {
                    const ret = await api('/api/seat/assign', {
                      student_id: studentId,
                      seat_id: seat.id,
                      ...overrideExtra,
                    });
                    sfx('ok');
                    toast(studentName ? `${studentName} 已落座 ${cr.name} · ${shortSeatText(seat)}号座` : `已落座 ${ret.seat_no}号座`, 'ok');
                    pickedPending = null;
                    highlightOccSid = studentId;
                    await loadList(true);
                    return true;
                  } catch (err) {
                    const msg = (err && err.message) || '分配座位失败';
                    if (!overrideExtra.override_fee && ((err && err.code === 'FEE_UNPAID') || /未交清|必缴|缴费/.test(msg))) {
                      if (has('fee.override')) {
                        const reasonInp = el('input', { class: 'input', maxlength: 120, placeholder: '请填写特批原因（必填）' });
                        openDialog({
                          title: `缴费门禁提醒：${studentName || '该学员'}`,
                          description: `${msg}；拥有「未缴特批放行」权限可填写原因后继续落座。`,
                          content: el('div', { class: 'field' }, el('label', {}, '特批放行原因（必填）'), reasonInp),
                          actions: [
                            { label: '取消', variant: 'outline' },
                            {
                              label: '特批放行并落座',
                              variant: 'primary',
                              onClick: async () => {
                                const reason = reasonInp.value.trim();
                                if (!reason) { toast('请填写特批原因', 'warn'); reasonInp.focus(); return false; }
                                return trySeatAssign(studentId, studentName, { override_fee: true, override_reason: reason });
                              },
                            },
                          ],
                        });
                        setTimeout(() => reasonInp.focus(), 30);
                      } else {
                        toast(`${studentName || '该学员'} 尚未交清必缴费用，请先缴费后再排座`, 'warn');
                      }
                      return false;
                    }
                    toast(msg, 'err');
                    return false;
                  }
                };
                if (pickedPending) {
                  await trySeatAssign(pickedPending.id, pickedPending.name);
                } else {
                  const allP = layout.pending_students || [];
                  if (!allP.length) { toast('暂无未落座学员，可先切换到「全校区未落座」', 'warn'); return; }
                  const stuSel = el('select', { class: 'select' },
                    ...allP.map(p => el('option', { value: p.id }, `#${p.rank || '—'} ${p.name}（${p.class_name || '未分班'}${p.school ? ` · ${p.school}` : ''}${p.fee_ok === false ? ' · 未缴齐' : ''}）`))
                  );
                  openDialog({
                    title: `安排落座：${cr.name} · ${shortSeatText(seat)}号座`,
                    content: el('div', { class: 'field' }, el('label', {}, '选择学员（按报名先后排序）'), stuSel),
                    actions: [
                      { label: '取消', variant: 'outline' },
                      {
                        label: '确认落座',
                        variant: 'primary',
                        onClick: async () => {
                          const sid = Number(stuSel.value);
                          const hit = allP.find(p => Number(p.id) === sid);
                          return trySeatAssign(sid, hit ? hit.name : '');
                        },
                      },
                    ],
                  });
                }
              },
            },
              el('span', { class: 'muted-sm num', style: 'font-size:11px;line-height:1.1' }, shortSeatText(seat)),
              el('span', { class: 'muted-sm', style: 'font-size:10.5px' }, seat.zone ? seat.zone.slice(0, 3) : '空')
            ));
          }
        }
      }
      gridHost.replaceChildren(el('div', { class: 'seat-grid', style: `--seat-cols:${cr.cols}` }, ...cells));
    };

    const stageBar = el('div', { class: 'seat-stage' }, perspective === 'teacher' ? '讲 台 / 黑 板（当前为老师讲台视角）' : '讲 台 / 黑 板');
    renderPendingList();
    renderGridOnly();

    stageHost.replaceChildren(
      el('section', { class: 'panel stack-sm' }, toolbar, buildLegend(cr.zones)),
      el('div', { class: 'classroom-shell' },
        el('section', { class: 'panel stack-sm' },
          el('div', { class: 'row-between', style: 'align-items:center' },
            el('h3', { class: 'panel-title', style: 'margin:0;font-size:var(--text-sm)' }, `待排座学员（${(layout.pending_students || []).length}）`),
            scopeSeg
          ),
          pSearch,
          pNoticeHost,
          pListHost
        ),
        el('section', { class: 'panel stack-sm' },
          perspective === 'student' ? stageBar : null,
          gridHost,
          perspective === 'teacher' ? stageBar : null
        )
      )
    );
  }

  function renderEditStage(cr) {
    const reasonInp = el('input', { class: 'input input-sm', value: brushNote, placeholder: '原因如 柱子/坏座', style: 'width:110px' });
    reasonInp.addEventListener('input', () => { brushNote = reasonInp.value.trim() || '不可用'; });

    const brushOptionsHost = el('div', { class: 'row gap-1', style: 'flex-wrap:wrap;align-items:center' });
    const dirtyHost = el('span', { class: 'muted-sm num' }, '');
    const saveBtn = btn('保存编排', {
      size: 'sm', variant: 'primary', iconName: 'check',
      onClick: (e) => saveDraftSeats({ autoRenumber: false, btnEl: e && e.currentTarget }),
    });
    const discardBtn = btn('放弃改动', {
      size: 'sm', variant: 'ghost',
      onClick: async () => {
        if (!dirtyKeys.size) return;
        if (!(await askConfirm('放弃全部未保存改动？', `恢复为上次保存的座位布局。`, { danger: true }))) return;
        resetDraftFromLayout();
        renderEditStage(cr);
      },
    });

    const syncDirtyUi = () => {
      dirtyHost.textContent = dirtyKeys.size ? `未保存改动 ${dirtyKeys.size} 处` : '所有改动已保存';
      dirtyHost.className = dirtyKeys.size ? 'muted-sm num text-warn' : 'muted-sm num';
      discardBtn.disabled = !dirtyKeys.size;
    };

    const renderBrushOptions = () => {
      if (brush === 'disabled') {
        brushOptionsHost.replaceChildren(el('span', { class: 'muted-sm' }, '禁用备注：'), reasonInp);
      } else if (brush === 'zone') {
        const zSel = el('select', { class: 'select select-sm' },
          el('option', { value: '' }, '清除区域'),
          ...draftZones.map(z => el('option', { value: z.name, selected: z.name === brushZone }, `${z.name}${z.school ? `（${z.school}）` : ''}`))
        );
        zSel.addEventListener('change', () => { brushZone = zSel.value; });
        brushOptionsHost.replaceChildren(
          el('span', { class: 'muted-sm' }, '当前区域：'),
          zSel,
          btn('+ 新建区域', { size: 'sm', variant: 'outline', onClick: () => openNewZoneDialog(() => renderEditStage(cr)) })
        );
      } else {
        brushOptionsHost.replaceChildren(el('span', { class: 'muted-sm' }, brush === 'aisle' ? '点任意空座即可标为过道；也可点行/列头整排切换' : '点任意格子恢复为正常可用座位'));
      }
    };

    const brushSeg = segControl([
      { value: 'seat', label: '正常座位' },
      { value: 'aisle', label: '无此座位（过道）' },
      { value: 'disabled', label: '不能用（柱子/坏座）', tone: 'danger' },
      { value: 'zone', label: '涂刷区域' },
    ], brush, (v) => { brush = v; renderBrushOptions(); }, 'seg-sm');

    const gridHost = el('div', { class: 'seat-canvas-wrap' });
    const renderEditGrid = () => {
      const cells = [];
      // 顶部列过道快捷栏
      cells.push(el('div', { class: 'seat-row-label muted-sm', style: 'font-size:10px' }, '行列'));
      for (let c = 1; c <= cr.cols; c++) {
        const colSeats = Array.from({ length: cr.rows }, (_, i) => draftMap.get(getSeatKey(i + 1, c))).filter(Boolean);
        const allAisle = colSeats.length > 0 && colSeats.every(s => s.status === 'aisle');
        cells.push(el('button', {
          type: 'button',
          class: allAisle ? 'seat-col-bar qp-btn is-active' : 'seat-col-bar qp-btn',
          title: `整列切换为${allAisle ? '正常座位' : '过道'}`,
          onclick: () => {
            let blocked = 0;
            for (const s of colSeats) {
              if (!allAisle && s.occupant) { blocked++; continue; }
              s.status = allAisle ? 'seat' : 'aisle';
              if (s.status === 'aisle') { s.zone = ''; s.note = ''; }
              dirtyKeys.add(getSeatKey(s.r, s.c));
            }
            if (blocked) toast(`已跳过 ${blocked} 个已落座位置`, 'warn');
            syncDirtyUi();
            renderEditGrid();
          },
        }, `${c}列`));
      }

      for (let r = 1; r <= cr.rows; r++) {
        const rowSeats = Array.from({ length: cr.cols }, (_, i) => draftMap.get(getSeatKey(r, i + 1))).filter(Boolean);
        const allAisle = rowSeats.length > 0 && rowSeats.every(s => s.status === 'aisle');
        cells.push(el('button', {
          type: 'button',
          class: allAisle ? 'seat-row-label qp-btn is-active' : 'seat-row-label qp-btn',
          title: '当工具为「过道」时切换整行过道；当工具为「涂刷区域」时为本行所有正常座位涂刷当前区域',
          onclick: () => {
            if (brush === 'zone') {
              let painted = 0;
              for (const s of rowSeats) {
                if (s.status !== 'seat') continue;
                s.zone = brushZone;
                dirtyKeys.add(getSeatKey(s.r, s.c));
                painted++;
              }
              toast(brushZone ? `已为 ${r} 排 ${painted} 个正常座位涂刷「${brushZone}」` : `已清除 ${r} 排 ${painted} 个座位区域`, 'ok');
              syncDirtyUi();
              renderEditGrid();
              return;
            }
            if (brush !== 'aisle') {
              toast('切换整行过道请先选择「无此座位（过道）」工具；批量刷区域请选择「涂刷区域」', 'warn');
              return;
            }
            let blocked = 0;
            for (const s of rowSeats) {
              if (!allAisle && s.occupant) { blocked++; continue; }
              s.status = allAisle ? 'seat' : 'aisle';
              if (s.status === 'aisle') { s.zone = ''; s.note = ''; }
              dirtyKeys.add(getSeatKey(s.r, s.c));
            }
            if (blocked) toast(`已跳过 ${blocked} 个已落座位置`, 'warn');
            syncDirtyUi();
            renderEditGrid();
          },
        }, `${r}排`));

        for (let c = 1; c <= cr.cols; c++) {
          const k = getSeatKey(r, c);
          const s = draftMap.get(k);
          if (!s) continue;
          const zCls = getZoneCls(s.zone, draftZones);
          const cls = [
            'seat-cell',
            s.status === 'aisle' ? 'is-aisle' : (s.status === 'disabled' ? 'is-disabled' : (s.occupant ? 'is-used' : 'is-free')),
            zCls,
          ].filter(Boolean).join(' ');
          const topTxt = s.status === 'aisle' ? '过道' : (s.status === 'disabled' ? (s.note ? s.note.slice(0, 3) : '禁用') : shortSeatText(s));
          const subTxt = s.occupant ? s.occupant.name : (s.status === 'seat' && s.zone ? s.zone.slice(0, 3) : '');

          cells.push(el('button', {
            type: 'button',
            class: cls,
            style: s.status === 'aisle' ? 'border:1px dashed var(--border);opacity:.55' : '',
            title: `${r}排${c}列${s.occupant ? ` · 已坐 ${s.occupant.name}` : ''}`,
            onclick: () => {
              if ((brush === 'aisle' || brush === 'disabled') && s.occupant) {
                toast(`该座位已坐「${s.occupant.name}」，请先在选座模式取消座位再改为过道/不可用`, 'warn');
                return;
              }
              if (brush === 'seat') {
                s.status = 'seat';
                s.note = '';
              } else if (brush === 'aisle') {
                s.status = 'aisle';
                s.zone = '';
                s.note = '';
              } else if (brush === 'disabled') {
                s.status = 'disabled';
                s.note = brushNote;
              } else if (brush === 'zone') {
                if (s.status !== 'seat') s.status = 'seat';
                s.zone = brushZone;
              }
              dirtyKeys.add(k);
              syncDirtyUi();
              renderEditGrid();
            },
          },
            el('span', { class: 'muted-sm num', style: 'font-size:10.5px;line-height:1.1' }, topTxt),
            subTxt ? el('span', { style: 'font-size:10.5px;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, subTxt) : null
          ));
        }
      }
      gridHost.replaceChildren(el('div', { class: 'seat-grid', style: `--seat-cols:${cr.cols}` }, ...cells));
    };

    renderBrushOptions();
    syncDirtyUi();
    renderEditGrid();

    stageHost.replaceChildren(
      el('section', { class: 'panel stack-sm' },
        el('div', { class: 'brush-toolbar' },
          brushSeg,
          brushOptionsHost,
          el('div', { class: 'row gap-1', style: 'margin-left:auto;align-items:center;flex-wrap:wrap' },
            dirtyHost,
            btn('自动重编座位号', { size: 'sm', variant: 'outline', iconName: 'sliders', onClick: openRenumberDialog }),
            discardBtn,
            saveBtn
          )
        ),
        buildLegend(draftZones)
      ),
      el('section', { class: 'panel stack-sm' },
        el('div', { class: 'seat-stage' }, '讲 台 / 黑 板（画笔编排模式 · 改完记得点「保存编排」）'),
        gridHost
      )
    );
  }

  /* ---- 数据加载 ---- */
  async function loadLayout(silent = false) {
    if (!activeCid) {
      layout = { classroom: null, seats: [], pending_students: [] };
      resetDraftFromLayout();
      renderStage();
      return;
    }
    const my = ++layoutSeq;
    try {
      const r = await api(`/api/classroom/layout?classroom_id=${encodeURIComponent(activeCid)}&all_campus=${allCampusFlag}`, undefined, 'GET', { silent });
      if (my !== layoutSeq) return;
      layout = {
        classroom: r.classroom || null,
        seats: r.seats || [],
        pending_students: r.pending_students || [],
      };
      // 如果 URL 传了 sid，自动预选该未落座学员或高亮已落座学员
      if (initialSid) {
        const hitPend = layout.pending_students.find(p => Number(p.id) === initialSid);
        if (hitPend && canAssign) pickedPending = hitPend;
        else highlightOccSid = initialSid;
        initialSid = 0;
      }
      resetDraftFromLayout();
      renderStage();
    } catch (e) {
      if (my === layoutSeq) toast(e.message, 'err');
    }
  }

  async function loadList(silent = false) {
    const my = ++listSeq;
    try {
      const qs = activeCampus ? `?campus=${encodeURIComponent(activeCampus)}` : '';
      const [j, cps, cls] = await Promise.all([
        api('/api/classrooms' + qs, undefined, 'GET', { silent }),
        getCampusItems(true).catch(() => campusItems),
        getClassItems(true).catch(() => classItems),
      ]);
      if (my !== listSeq) return;
      campusItems = cps || [];
      classItems = cls || [];
      teachers = j.teachers || [];
      roomList = j.classrooms || [];
      if (!activeCid || !roomList.some(r => Number(r.id) === Number(activeCid))) {
        activeCid = roomList[0] ? roomList[0].id : 0;
      }
      renderCampusBar();
      renderStrip();
      await loadLayout(silent);
    } catch (e) {
      if (my === listSeq) toast(e.message, 'err');
    }
  }

  const modeSeg = segControl([
    { value: 'seat', label: '影院式选座排座', iconName: 'grid' },
    ...(canManage ? [{ value: 'edit', label: '画笔式座位编排', iconName: 'sliders' }] : []),
  ], viewMode, async (v) => {
    if (v === viewMode) return;
    if (viewMode === 'edit' && !(await confirmDiscardDirty())) {
      modeSeg.setValue('edit');
      return;
    }
    viewMode = v;
    syncHash();
    renderStage();
  });

  const onKeyDown = (e) => {
    if (e.key !== 'Escape' || !pickedPending) return;
    if (document.querySelector('dialog[open]') || document.querySelector('.drawer-host.on')) return;
    e.preventDefault();
    pickedPending = null;
    renderStage();
  };
  document.addEventListener('keydown', onKeyDown);

  const unsub = onDataChange(['students', 'classes', 'campuses', 'classrooms'], () => {
    if (viewMode === 'edit' && dirtyKeys.size) return; // 编辑草稿期间不打断用户
    loadList(true);
  });
  state.cleanup = () => {
    unsub();
    document.removeEventListener('keydown', onKeyDown);
  };

  m.append(
    pageHeader('教室座位', '影院式可视化选座、双视角切换（学生/老师讲台视角）、画笔编排过道区域及按报名先后一键排座', [
      modeSeg,
      canManage ? btn('新建教室', { iconName: 'plus', onClick: () => openClassroomModal(null) }) : null,
      btn('刷新', { variant: 'outline', iconName: 'refresh', onClick: () => loadList(false) }),
    ].filter(Boolean)),
    el('div', { class: 'stack' }, campusBarHost, stripHost, stageHost)
  );
  await loadList(false);
}
