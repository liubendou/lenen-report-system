// 教室排座管理工作台（v4.5.0：按学校指定列排座 + 报名先后顺排 + 坏座/墙体无座双态 + 双视角 + 横向 A4 打印）
import {
  api, state, has, fmtDT, getCampusItems, getClassItems,
  getHashParams, setHashParams, onDataChange,
} from '../api.js';
import {
  el, btn, pill, emptyState, openDialog, askConfirm, toast,
  matchKw, segControl, quickPillsBar, runAction, pageHeader,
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

const BROKEN_REASONS = ['桌椅损坏', '缺椅子', '桌面破损'];
const WALL_REASONS = ['墙体突出', '承重柱', '门/消防栓', '无此座'];

const ORDER_SOURCE_TONE = {
  '报名时间': 'ok',
  '缴清时间': 'info',
  '建档顺序': 'neutral',
};

function getColorCls(colorKey) {
  const match = ZONE_COLORS.find(c => c.key === colorKey);
  return match ? match.cls : 'zone-teal';
}

function getZoneCls(zoneName, zones) {
  const zn = String(zoneName || '').trim();
  if (!zn) return '';
  const hit = (zones || []).find(z => z && (String(z.name || '').trim() === zn || String(z.school || '').trim() === zn));
  return getColorCls(hit && hit.color ? hit.color : 'teal');
}

function getSeatKey(r, c) {
  return `${Number(r)}_${Number(c)}`;
}

function shortSeatText(seat) {
  return String(seat.seat_no || `${seat.r}-${seat.c}`);
}

function normCols(cols, maxCols) {
  const set = new Set();
  for (const x of (Array.isArray(cols) ? cols : [])) {
    const n = Math.trunc(Number(x));
    if (n >= 1 && (!maxCols || n <= maxCols)) set.add(n);
  }
  return [...set].sort((a, b) => a - b);
}

export async function classrooms(m) {
  const hp = getHashParams();
  const canManage = has('classroom.manage');
  const canAssign = has('classroom.assign');
  const canViewStu = has('student.view');

  let activeCampus = hp.get('campus') || ''; // '' | '__none__' | campusName
  const targetClass = hp.get('class_name') || '';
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
  let layout = {
    classroom: null,
    seats: [],
    pending_students: [],
    col_schools: {},
    schools: [],
    stats: { seat: 0, occupied: 0, free: 0, broken: 0, wall: 0, aisle: 0, disabled: 0 },
  };
  let listSeq = 0;
  let layoutSeq = 0;

  // 编排模式草稿状态
  let brush = 'seat'; // seat | broken | wall | aisle | zone
  let brushBrokenNote = '桌椅损坏';
  let brushWallNote = '墙体突出';
  let brushZone = '';
  let renumberMode = 'row_lr'; // row_lr | col_tb | zone_row | row_snake
  let draftZones = []; // [{ name, color, school, cols: number[] }]
  let draftMap = new Map(); // `${r}_${c}` -> mutable seat copy
  let dirtyKeys = new Set();
  let zonesDirty = false;

  const campusBarHost = el('div');
  const targetClassHost = el('div');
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
    const maxCols = cr ? Number(cr.cols) || 0 : 0;
    draftZones = Array.isArray(cr && cr.zones)
      ? cr.zones.map(z => ({
          name: String(z.name || ''),
          color: z.color || 'teal',
          school: String(z.school || z.name || ''),
          cols: normCols(z.cols, maxCols),
        }))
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
    zonesDirty = false;
    if (brushZone && !draftZones.some(z => z.name === brushZone)) {
      brushZone = draftZones[0] ? draftZones[0].name : '';
    } else if (!brushZone && draftZones[0]) {
      brushZone = draftZones[0].name;
    }
  }

  function resolveDraftColZone(c) {
    const colN = Number(c);
    return draftZones.find(z => Array.isArray(z.cols) && z.cols.includes(colN)) || null;
  }

  function resolveViewColSchool(c) {
    const colN = Number(c);
    if (layout.col_schools && layout.col_schools[colN]) return layout.col_schools[colN];
    const cr = layout.classroom;
    if (cr && Array.isArray(cr.zones)) {
      const hit = cr.zones.find(z => z && Array.isArray(z.cols) && z.cols.map(Number).includes(colN));
      if (hit) return { name: hit.name, school: hit.school || hit.name, color: hit.color || 'teal' };
    }
    return null;
  }

  function countDraftSeatsInCols(cols) {
    if (!Array.isArray(cols) || !cols.length) return 0;
    const set = new Set(cols.map(Number));
    let n = 0;
    for (const s of draftMap.values()) {
      if (set.has(s.c) && s.status === 'seat') n++;
    }
    return n;
  }

  function countDraftSeatsForZone(z) {
    if (!z) return 0;
    if (Array.isArray(z.cols) && z.cols.length) {
      return countDraftSeatsInCols(z.cols);
    }
    let n = 0;
    for (const s of draftMap.values()) {
      if (s.status === 'seat' && (s.zone === z.name || (z.school && s.zone === z.school))) n++;
    }
    return n;
  }

  function isDirty() {
    return dirtyKeys.size > 0 || zonesDirty;
  }

  async function confirmDiscardDirty() {
    if (!isDirty()) return true;
    return askConfirm('放弃未保存的座位编排？', `当前有未保存的编排改动（${dirtyKeys.size} 处格位${zonesDirty ? ' + 学校列分配' : ''}），切换将丢失这些改动。`, { danger: true, ok: '放弃改动' });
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
        canManage ? '点击右上角「新建教室」即可创建教室并按学校指定列排座' : '请联系教务或管理员先创建教室'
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
          el('span', { class: 'num', style: 'font-weight:600' }, `已排 ${cr.used_seats || 0} / ${cr.total_seats || 0}`),
          cr.disabled_count > 0 ? el('span', { class: 'muted-sm num' }, `坏/墙 ${cr.disabled_count}`) : null,
          cr.aisle_count > 0 ? el('span', { class: 'muted-sm num' }, `过道 ${cr.aisle_count}`) : null
        )
      );
    })));
  }

  /* ---- 教室新建 / 编辑弹窗 ---- */
  async function openClassroomModal(existing = null, defaults = {}) {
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
    if (!existing && defaults.defaultCampus && !campusNames.includes(defaults.defaultCampus)) campusNames.push(defaults.defaultCampus);
    const defaultCampus = existing
      ? String(existing.campus || '')
      : (defaults.defaultCampus !== undefined
        ? String(defaults.defaultCampus || '')
        : (activeCampus === '__none__' ? '' : (activeCampus || campusNames[0] || '')));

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
    syncClassOpts(existing && existing.class_id ? existing.class_id : (defaults.defaultClassId || ''));
    cpSel.addEventListener('change', () => syncClassOpts(''));

    const noteInp = el('input', { class: 'input', maxlength: 120, value: existing ? (existing.note || '') : '', placeholder: '可选备注（如 配投影仪与空调）' });

    openDialog({
      title: existing ? `编辑教室：${existing.name}` : '新建教室',
      description: '设置排数与列数生成教室网格，随后可在「画笔与学校列编排」中标坏座/墙体无座并给各学校指定列。',
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'grid-2' },
          el('div', { class: 'field' }, el('label', {}, '归属校区'), cpSel),
          el('div', { class: 'field' }, el('label', {}, '教室名称（必填）'), nameInp)
        ),
        el('div', { class: 'field' }, el('label', {}, '所在位置'), locInp),
        el('div', { class: 'grid-2' },
          el('div', { class: 'field' }, el('label', {}, '排数 / 行数（1–30）'), rowsInp),
          el('div', { class: 'field' }, el('label', {}, '列数（1–30）'), colsInp)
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

  /* ---- 一键按学校自动排座弹窗（双模式：按学校指定列 / 指定列或区域单独排） ---- */
  function openAutoSeatDialog() {
    const cr = layout.classroom;
    if (!cr) return;
    const zones = Array.isArray(cr.zones) ? cr.zones : [];
    const schoolZones = zones.filter(z => z && (z.school || z.name) && Array.isArray(z.cols) && z.cols.length > 0);
    const schoolsMeta = Array.isArray(layout.schools) ? layout.schools : [];

    let autoMode = 'by_school_cols'; // by_school_cols | zone
    const bySchoolBox = el('div', { class: 'stack-sm' });
    const singleBox = el('div', { class: 'stack-sm', hidden: true });

    // 模式 1：按学校指定列一键排座
    const bsOrderSel = el('select', { class: 'select select-sm' },
      el('option', { value: 'front_to_back' }, '前排优先（r↑ c↑，推荐）'),
      el('option', { value: 'col_front_to_back' }, '逐列往后（c↑ r↑）')
    );
    const fallbackChk = el('input', { type: 'checkbox' });
    const onlyPaidChk = el('input', { type: 'checkbox' });

    const assignedSummaryNodes = schoolZones.length
      ? schoolZones.map(z => {
          const schName = z.school || z.name;
          const meta = schoolsMeta.find(s => s.school === schName);
          const unseated = meta ? meta.unseated : '—';
          const avail = meta ? meta.available_seats : '—';
          return el('span', { class: `school-col-chip ${getColorCls(z.color)}` },
            el('strong', {}, schName),
            el('span', { class: 'muted-sm num' }, ` ${z.cols.join(',')}列 · 待排 ${unseated} / 空座 ${avail}`)
          );
        })
      : [el('span', { class: 'muted-sm text-warn' }, '当前教室尚未给任何学校指定列；请先切换到「画笔与学校列编排」点击列头绑定学校，或开启下方「顺延排入公共列」。')];

    bySchoolBox.append(
      el('div', { class: 'school-col-bar' }, ...assignedSummaryNodes),
      el('div', { class: 'row gap-2', style: 'flex-wrap:wrap;align-items:center' },
        el('label', { class: 'muted-sm' }, '排座顺序：'), bsOrderSel,
        el('label', { class: 'check-label', style: 'font-size:13px' }, fallbackChk, '未指定/溢出学校顺延排入公共列空座'),
        el('label', { class: 'check-label', style: 'font-size:13px' }, onlyPaidChk, '仅排已缴清费用学员')
      )
    );

    // 模式 2：指定列/区域单独排座
    const pickedCols = new Set();
    const colChkChips = Array.from({ length: cr.cols }, (_, i) => {
      const c = i + 1;
      const cs = resolveViewColSchool(c);
      const chip = el('button', {
        type: 'button',
        class: 'qp-btn',
        style: 'padding:2px 8px;font-size:12px',
        onclick: () => {
          if (pickedCols.has(c)) { pickedCols.delete(c); chip.classList.remove('is-active'); }
          else { pickedCols.add(c); chip.classList.add('is-active'); }
        },
      }, `${c}列${cs ? `(${(cs.school || cs.name).slice(0, 3)})` : ''}`);
      return chip;
    });
    const zoneSel = el('select', { class: 'select select-sm' },
      el('option', { value: '' }, '不限分区'),
      ...zones.map(z => el('option', { value: z.name }, `${z.name}${z.school ? `（${z.school}）` : ''}`))
    );
    const schoolList = [...new Set((layout.pending_students || []).map(p => String(p.school || '').trim()).filter(Boolean))].sort();
    const schoolSel = el('select', { class: 'select select-sm' },
      el('option', { value: '' }, '全部学校'),
      ...schoolList.map(sc => el('option', { value: sc }, sc))
    );
    const classes = [...new Set((layout.pending_students || []).map(p => String(p.class_name || '').trim()).filter(Boolean))].sort();
    const clsSel = el('select', { class: 'select select-sm' },
      el('option', { value: '' }, cr.class_name ? `默认本班（${cr.class_name}）` : '全部班级'),
      ...classes.map(cn => el('option', { value: cn }, cn))
    );
    const sgOrderSel = el('select', { class: 'select select-sm' },
      el('option', { value: 'front_to_back' }, '前排优先（r↑ c↑）'),
      el('option', { value: 'col_front_to_back' }, '逐列往后（c↑ r↑）'),
      el('option', { value: 'seat_no' }, '按座位号升序')
    );

    singleBox.append(
      el('div', { class: 'row gap-1', style: 'flex-wrap:wrap;align-items:center' },
        el('span', { class: 'muted-sm' }, '指定列号（可多选，不选则用全部空座）：'),
        ...colChkChips
      ),
      el('div', { class: 'row gap-1', style: 'flex-wrap:wrap;align-items:center' },
        schoolSel, clsSel, zoneSel, sgOrderSel
      )
    );

    const prevHost = el('div', { class: 'stack-sm' }, el('p', { class: 'muted' }, '点击「预览排座结果 (Dry-run)」查看明细'));
    let lastPreview = null;

    const getPayload = (dryRun) => {
      if (autoMode === 'by_school_cols') {
        return {
          classroom_id: cr.id,
          mode: 'by_school_cols',
          seat_order: bsOrderSel.value,
          fallback_public: fallbackChk.checked,
          only_paid: onlyPaidChk.checked,
          all_campus: allCampusFlag === 1,
          dry_run: dryRun,
        };
      }
      return {
        classroom_id: cr.id,
        mode: 'zone',
        zone: zoneSel.value || '',
        school: schoolSel.value || '',
        class_name: clsSel.value || '',
        cols: pickedCols.size ? [...pickedCols].sort((a, b) => a - b) : undefined,
        seat_order: sgOrderSel.value,
        all_campus: allCampusFlag === 1,
        dry_run: dryRun,
      };
    };

    const modeSeg = segControl([
      { value: 'by_school_cols', label: '按学校指定列一键排座' },
      { value: 'zone', label: '指定列/区域单独排座' },
    ], autoMode, (v) => {
      autoMode = v;
      bySchoolBox.hidden = v !== 'by_school_cols';
      singleBox.hidden = v !== 'zone';
      lastPreview = null;
      doPreview(null);
    }, 'seg-sm');

    async function doPreview(btnEl) {
      const r = await runAction(btnEl || null, () => api('/api/classroom/auto-seat', getPayload(true)));
      if (r === undefined) return;
      lastPreview = r;
      const rows = Array.isArray(r.details) ? r.details : (Array.isArray(r.assigned) ? r.assigned : []);
      const count = typeof r.count === 'number' ? r.count : (typeof r.assigned === 'number' ? r.assigned : rows.length);
      const bySch = Array.isArray(r.by_school) ? r.by_school : [];
      const unmatched = Array.isArray(r.unmatched_by_school) ? r.unmatched_by_school : [];
      const skipped = Array.isArray(r.skipped) ? r.skipped : [];
      const skippedUnpaid = Number(r.skipped_unpaid) || 0;

      const nodes = [
        el('div', { class: 'row gap-2', style: 'flex-wrap:wrap;align-items:center' },
          pill(`拟排入 ${count} 人`, count ? 'ok' : 'neutral'),
          skippedUnpaid > 0 ? pill(`跳过未缴 ${skippedUnpaid} 人`, 'warn') : null,
          unmatched.length ? pill(`${unmatched.length} 校有缺座/未指定列`, 'danger') : null,
          !unmatched.length && skipped.length ? pill(`跳过 ${skipped.length} 人`, 'warn') : null
        ),
      ];

      if (bySch.length) {
        nodes.push(el('div', { class: 'table-wrap', style: 'max-height:130px' }, el('table', { class: 'tbl' },
          el('thead', {}, el('tr', {}, el('th', {}, '学校'), el('th', {}, '指定列'), el('th', {}, '本次排入'), el('th', {}, '仍未排'), el('th', {}, '剩余空座'))),
          el('tbody', {}, bySch.map(b => el('tr', {},
            el('td', {}, el('strong', {}, b.school || '未填学校')),
            el('td', { class: 'num muted' }, Array.isArray(b.cols) && b.cols.length ? `${b.cols.join(',')}列` : '—'),
            el('td', { class: 'num' }, String(b.assigned_count ?? 0)),
            el('td', { class: 'num' }, b.remaining_unseated > 0 ? el('span', { class: 'text-danger' }, String(b.remaining_unseated)) : '0'),
            el('td', { class: 'num muted' }, String(b.free_seats_left ?? 0))
          )))
        )));
      }

      if (unmatched.length) {
        nodes.push(el('div', { class: 'notice', 'data-tone': 'warn', style: 'padding:6px 10px;font-size:12px' },
          `未排入提醒：${unmatched.map(u => `${u.school || '未填学校'} ${u.count}人（${u.reason}）`).join('；')}`
        ));
      }

      if (rows.length) {
        nodes.push(el('div', { class: 'table-wrap', style: 'max-height:200px' }, el('table', { class: 'tbl' },
          el('thead', {}, el('tr', {}, el('th', {}, '序号'), el('th', {}, '姓名'), el('th', {}, '学校/班级'), el('th', {}, '排序依据'), el('th', {}, '拟分座位'))),
          el('tbody', {}, rows.map((d, i) => el('tr', {},
            el('td', { class: 'num' }, `#${d.rank || i + 1}`),
            el('td', {}, el('strong', {}, d.student_name || d.name || '')),
            el('td', { class: 'muted' }, [d.school, d.class_name].filter(Boolean).join(' · ') || '—'),
            el('td', {}, pill(d.order_source || '建档顺序', ORDER_SOURCE_TONE[d.order_source] || 'neutral')),
            el('td', { class: 'num' }, el('strong', {}, `${d.c}列 ${d.r}排 · ${d.seat_no}号${d.zone ? `（${d.zone}）` : ''}`))
          )))
        )));
      }
      prevHost.replaceChildren(...nodes.filter(Boolean));
    }

    openDialog({
      title: `一键按学校自动排座 · ${cr.name}`,
      description: '严格按报名时间 → 缴清时间 → 建档顺序由前向后排入对应学校指定列；预览不会修改数据库。',
      size: 'lg',
      content: el('div', { class: 'stack-sm' },
        modeSeg,
        bySchoolBox,
        singleBox,
        el('div', { class: 'row gap-1' },
          btn('预览排座结果 (Dry-run)', { size: 'sm', variant: 'outline', iconName: 'search', onClick: (e) => doPreview(e && e.currentTarget) })
        ),
        prevHost
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '确认一键落座',
          variant: 'primary',
          iconName: 'sparkles',
          onClick: async ({ event }) => {
            const pCount = lastPreview
              ? (typeof lastPreview.count === 'number' ? lastPreview.count : (Array.isArray(lastPreview.assigned) ? lastPreview.assigned.length : (lastPreview.assigned || 0)))
              : 0;
            if (!lastPreview || !pCount) {
              toast('请先预览确认有可落座学员', 'warn');
              return false;
            }
            const r = await runAction(event && event.currentTarget, () => api('/api/classroom/auto-seat', getPayload(false)), {
              okMsg: (ret) => {
                const n = typeof ret.count === 'number' ? ret.count : (Array.isArray(ret.assigned) ? ret.assigned.length : (ret.assigned || 0));
                return `一键排座完成：已落座 ${n} 人`;
              },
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

  /* ---- 分配单个学员到指定空座（支持学校专属列确认 + FEE_UNPAID 特批） ---- */
  async function tryAssignToSeat(seat, stu, overrideExtra = {}) {
    const cr = layout.classroom;
    if (!cr || !stu) return false;

    const colSch = resolveViewColSchool(seat.c);
    const targetSchool = colSch ? String(colSch.school || colSch.name || '').trim() : String(seat.zone || '').trim();
    const stuSchool = String(stu.school || '').trim();
    if (!overrideExtra._schoolConfirmed && targetSchool && stuSchool !== targetSchool) {
      const okCross = await askConfirm(
        '跨学校列安排确认',
        `该座为「${targetSchool}」指定列，当前学员为「${stuSchool || '未填学校'}」，确认仍要安排在此座？`,
        { ok: '仍要安排' }
      );
      if (!okCross) return false;
    }

    try {
      const ret = await api('/api/seat/assign', {
        student_id: stu.id,
        seat_id: seat.id,
        ...(overrideExtra.override_fee ? { override_fee: true, override_reason: overrideExtra.override_reason } : {}),
      });
      sfx('ok');
      toast(`${stu.name} 已落座 ${cr.name} · ${ret.seat_no || shortSeatText(seat)}号座`, 'ok');
      pickedPending = null;
      highlightOccSid = stu.id;
      await loadList(true);
      return true;
    } catch (err) {
      const msg = (err && err.message) || '分配座位失败';
      if (!overrideExtra.override_fee && ((err && err.code === 'FEE_UNPAID') || /未交清|必缴|缴费/.test(msg))) {
        if (has('fee.override')) {
          const reasonInp = el('input', { class: 'input', maxlength: 120, placeholder: '请填写特批原因（必填）' });
          openDialog({
            title: `缴费门禁提醒：${stu.name}`,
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
                  return tryAssignToSeat(seat, stu, { override_fee: true, override_reason: reason, _schoolConfirmed: true });
                },
              },
            ],
          });
          setTimeout(() => reasonInp.focus(), 30);
        } else {
          toast(`${stu.name} 尚未交清必缴费用，请先缴费后再排座`, 'warn');
        }
        return false;
      }
      toast(msg, 'err');
      return false;
    }
  }

  function openSeatAssignDialog(seat) {
    const cr = layout.classroom;
    const allP = layout.pending_students || [];
    if (!allP.length) { toast('暂无未排座学员，可先切换到「全校区未落座」', 'warn'); return; }

    const colSch = resolveViewColSchool(seat.c);
    const targetSchool = colSch ? String(colSch.school || colSch.name || '').trim() : String(seat.zone || '').trim();

    const sorted = allP.slice().sort((a, b) => {
      if (targetSchool) {
        const am = String(a.school || '').trim() === targetSchool ? 0 : 1;
        const bm = String(b.school || '').trim() === targetSchool ? 0 : 1;
        if (am !== bm) return am - bm;
      }
      return (a.rank || 9999) - (b.rank || 9999);
    });

    const stuSel = el('select', { class: 'select' },
      ...sorted.map(p => {
        const isMine = targetSchool && String(p.school || '').trim() === targetSchool;
        const tags = [
          isMine ? '本校专属列' : '',
          p.class_name || '未分班',
          p.school || '',
          p.fee_ok === false ? '未缴齐' : '',
        ].filter(Boolean).join(' · ');
        return el('option', { value: p.id }, `#${p.rank || '—'} ${p.name}（${tags}）`);
      })
    );

    openDialog({
      title: `安排落座：${cr.name} · ${seat.c}列 ${seat.r}排 · ${shortSeatText(seat)}号`,
      description: targetSchool ? `本列为「${targetSchool}」指定列，已将该校学员优先排在最前。` : '当前为公共列空座，按报名先后顺序排列。',
      content: el('div', { class: 'field' }, el('label', {}, '选择学员'), stuSel),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '确认安排',
          variant: 'primary',
          onClick: async () => {
            const hit = sorted.find(p => Number(p.id) === Number(stuSel.value));
            if (!hit) return false;
            return tryAssignToSeat(seat, hit);
          },
        },
      ],
    });
  }

  /* ---- 座位详情 / 换座 / 互换 / 取消座位弹窗 ---- */
  function openSeatDetailDialog(seat) {
    const occ = seat.occupant;
    if (!occ || occ.masked) return;
    const freeSeats = (layout.seats || []).filter(s => s.status === 'seat' && !s.occupant);
    const otherSeated = (layout.seats || []).filter(s => s.status === 'seat' && s.occupant && !s.occupant.masked && Number(s.occupant.student_id) !== Number(occ.student_id));
    const colSch = resolveViewColSchool(seat.c);

    const body = el('div', { class: 'stack-sm' },
      el('div', { class: 'row gap-2', style: 'align-items:center;flex-wrap:wrap' },
        pill(`${seat.c}列 ${seat.r}排 · ${shortSeatText(seat)}号`, 'info'),
        colSch ? pill(`${colSch.school || colSch.name}指定列`, 'neutral') : (seat.zone ? pill(seat.zone, 'neutral') : pill('公共列', 'neutral')),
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
            ...freeSeats.map(fs => {
              const fcs = resolveViewColSchool(fs.c);
              return el('option', { value: fs.id }, `${fs.c}列 ${fs.r}排 · ${shortSeatText(fs)}号（${fcs ? (fcs.school || fcs.name) : '公共列'}）`);
            })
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
            ...otherSeated.map(os => el('option', { value: os.occupant.student_id }, `${os.occupant.name}（${os.c}列${os.r}排 · ${shortSeatText(os)}号${os.occupant.school ? ` · ${os.occupant.school}` : ''}）`))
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

  /* ---- 新增学校指定列/分区弹窗 ---- */
  function openNewSchoolZoneDialog(onAdded) {
    const nameInp = el('input', { class: 'input', maxlength: 40, placeholder: '输入学校名称（如 河南大学 / 一中）' });
    const colorSel = el('select', { class: 'select' },
      ...ZONE_COLORS.map((c, idx) => el('option', { value: c.key, selected: idx === (draftZones.length % ZONE_COLORS.length) }, c.label))
    );
    openDialog({
      title: '新增学校指定列',
      description: '添加后选中该学校，直接点击网格顶部的「1列 / 2列…」即可把整列划给该学校。',
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'field' }, el('label', {}, '学校 / 分区名称（必填）'), nameInp),
        el('div', { class: 'field' }, el('label', {}, '区域色条'), colorSel)
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '添加并选中',
          variant: 'primary',
          onClick: () => {
            const nm = nameInp.value.trim();
            if (!nm) { toast('请填写学校名称', 'warn'); nameInp.focus(); return false; }
            let hit = draftZones.find(z => z.name === nm || z.school === nm);
            if (!hit) {
              hit = { name: nm, school: nm, color: colorSel.value, cols: [] };
              draftZones.push(hit);
              zonesDirty = true;
            }
            brushZone = hit.name;
            brush = 'zone';
            if (onAdded) onAdded();
          },
        },
      ],
    });
  }

  /* ---- 保存编排（支持可选自动重编号） ---- */
  async function saveDraftSeats({ autoRenumber = false, modeOverride = '', btnEl = null } = {}) {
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
      renumber_mode: modeOverride || renumberMode,
    }), { okMsg: autoRenumber ? '编排已保存并自动重编座位号' : '座位与学校列编排已保存' });
    if (r === undefined) return false;
    sfx('ok');
    dirtyKeys.clear();
    zonesDirty = false;
    await loadList(true);
    return true;
  }

  function openRenumberDialog() {
    let mode = renumberMode;
    const modeSeg = segControl([
      { value: 'row_lr', label: '按排从左到右' },
      { value: 'col_tb', label: '按列从前到后' },
      { value: 'zone_row', label: '按学校分区' },
      { value: 'row_snake', label: '蛇形顺排' },
    ], mode, (v) => { mode = v; });
    openDialog({
      title: '自动重编座位号',
      description: '将先保存当前全部编排改动，再对所有正常可用座位重新编号（坏座、墙体无座与过道不计座号）。',
      content: el('div', { class: 'field' }, el('label', {}, '编号方式'), modeSeg),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '保存并重编号',
          variant: 'primary',
          onClick: async ({ event }) => {
            renumberMode = mode;
            return saveDraftSeats({
              autoRenumber: true,
              modeOverride: mode,
              btnEl: event && event.currentTarget,
            });
          },
        },
      ],
    });
  }

  /* ---- 渲染图例与统计 ---- */
  function buildLegend(zones, statsObj) {
    const st = statsObj || layout.stats || {};
    const items = [
      el('span', { class: 'row gap-1', style: 'align-items:center' }, el('i', { class: 'seat-cell is-free', style: 'width:16px;height:14px;min-height:14px;padding:0;display:inline-block' }), el('span', { class: 'muted-sm' }, `空座 ${st.free ?? ''}`)),
      el('span', { class: 'row gap-1', style: 'align-items:center' }, el('i', { class: 'seat-cell is-used', style: 'width:16px;height:14px;min-height:14px;padding:0;display:inline-block' }), el('span', { class: 'muted-sm' }, `已排 ${st.occupied ?? ''}`)),
      el('span', { class: 'row gap-1', style: 'align-items:center' }, el('i', { class: 'seat-cell is-broken', style: 'width:16px;height:14px;min-height:14px;padding:0;display:inline-block' }), el('span', { class: 'muted-sm' }, `坏座 ${st.broken ?? 0}`)),
      el('span', { class: 'row gap-1', style: 'align-items:center' }, el('i', { class: 'seat-cell is-wall', style: 'width:16px;height:14px;min-height:14px;padding:0;display:inline-block' }), el('span', { class: 'muted-sm' }, `墙体无座 ${st.wall ?? 0}`)),
      el('span', { class: 'row gap-1', style: 'align-items:center' }, el('i', { class: 'seat-cell is-aisle', style: 'width:16px;height:14px;min-height:14px;padding:0;display:inline-block;border:1px dashed var(--border)' }), el('span', { class: 'muted-sm' }, '过道')),
    ];
    if (st.disabled > 0) {
      items.push(el('span', { class: 'row gap-1', style: 'align-items:center' }, el('i', { class: 'seat-cell is-disabled', style: 'width:16px;height:14px;min-height:14px;padding:0;display:inline-block' }), el('span', { class: 'muted-sm' }, `旧禁用 ${st.disabled}`)));
    }
    for (const z of (zones || [])) {
      const zCls = getColorCls(z.color);
      const colStr = Array.isArray(z.cols) && z.cols.length ? `（${z.cols.join(',')}列）` : '';
      items.push(el('span', { class: 'row gap-1', style: 'align-items:center' },
        el('i', { class: `seat-cell is-free ${zCls}`, style: 'width:14px;height:14px;min-height:14px;padding:0;display:inline-block' }),
        el('span', { class: 'muted-sm' }, `${z.school || z.name}${colStr}`)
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
        canAssign ? btn('一键按学校自动排座', { size: 'sm', variant: 'primary', iconName: 'sparkles', onClick: openAutoSeatDialog }) : null,
        btn('打印座位表', { size: 'sm', variant: 'outline', iconName: 'printer', onClick: () => printClassroomSeatChart(cr, seats, perspective, layout.col_schools) }),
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

    // 学校余缺概览条
    const schoolsMeta = (layout.schools || []).filter(s => s.school);
    const schoolBar = schoolsMeta.length ? el('div', { class: 'school-col-bar' },
      el('span', { class: 'muted-sm', style: 'margin-right:4px' }, '生源学校：'),
      ...schoolsMeta.map(sm => {
        const hasCols = Array.isArray(sm.assigned_cols) && sm.assigned_cols.length > 0;
        const ok = hasCols && sm.available_seats >= sm.unseated;
        const chipCls = ['school-col-chip', hasCols ? (ok ? 'is-ok' : 'is-shortage') : ''].filter(Boolean).join(' ');
        const desc = hasCols
          ? `${sm.assigned_cols.join(',')}列 · 待排${sm.unseated}/空${sm.available_seats}${ok ? ' ✓' : ` 缺${sm.unseated - sm.available_seats}`}`
          : `${sm.total}人（未指定列）`;
        return el('span', { class: chipCls }, el('strong', {}, sm.school), el('span', { class: 'muted-sm num' }, ` ${desc}`));
      })
    ) : null;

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
          el('span', {}, '已选 ', el('strong', {}, pickedPending.name), pickedPending.school ? `（${pickedPending.school}）` : '', '，点右侧空座安排落座'),
          btn('取消', { size: 'sm', variant: 'ghost', onClick: () => { pickedPending = null; renderPendingList(); renderGridOnly(); } })
        ));
      } else {
        pNoticeHost.replaceChildren();
      }
      const filtered = allPending.filter(p => matchKw(pendingKw, p.name, p.phone, p.school, p.class_name, p.report_no, p.major));
      if (!filtered.length) {
        pListHost.replaceChildren(el('p', { class: 'muted', style: 'text-align:center;padding:18px 0' }, allPending.length ? '无匹配待排座学员' : '当前范围学员均已排座'));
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
          el('div', { class: 'muted-sm', style: 'margin-top:2px' }, [p.school || '未填学校', p.class_name || '未分班', p.fee_ok === false ? '未缴齐' : ''].filter(Boolean).join(' · '))
        );
      }));
    };

    const scopeSeg = cr.class_id ? segControl([
      { value: '0', label: '仅本班' },
      { value: '1', label: '全校区未排' },
    ], String(allCampusFlag), async (v) => {
      allCampusFlag = Number(v);
      await loadLayout(false);
    }, 'seg-sm') : null;

    pSearch.addEventListener('input', () => { pendingKw = pSearch.value; renderPendingList(); });

    // 右侧教室网格
    const gridHost = el('div', { class: 'seat-canvas-wrap' });
    const renderGridOnly = () => {
      const cells = [];
      const appendColHeadRow = () => {
        cells.push(el('div', { class: 'seat-row-label muted-sm', style: 'font-size:10px' }, '列'));
        for (const c of colsArr) {
          const colSeats = rowsArr.map(r => byKey.get(getSeatKey(r, c)) || { status: 'aisle' });
          const allAisle = colSeats.length > 0 && colSeats.every(s => s.status === 'aisle');
          const noUsableSeat = colSeats.length > 0 && !colSeats.some(s => s.status === 'seat');
          const cs = (!allAisle && !noUsableSeat) ? resolveViewColSchool(c) : null;
          const subLbl = allAisle ? '过道' : (noUsableSeat ? '无座' : (cs ? (cs.school || cs.name) : '公共列'));
          const titleTxt = allAisle ? `${c}列 · 过道` : (noUsableSeat ? `${c}列 · 无座` : (cs ? `${c}列 · ${cs.school || cs.name}指定列` : `${c}列 · 公共列`));
          const cls = ['seat-col-head', cs ? 'is-assigned' : '', cs ? getColorCls(cs.color) : ''].filter(Boolean).join(' ');
          cells.push(el('div', { class: cls, title: titleTxt },
            el('div', { class: 'num', style: 'font-weight:700;font-size:11px;line-height:1.1' }, `${c}列`),
            el('div', { style: 'font-size:10px;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, subLbl)
          ));
        }
      };

      if (perspective === 'student') appendColHeadRow();

      for (const r of rowsArr) {
        cells.push(el('div', { class: 'seat-row-label num' }, `${r}排`));
        for (const c of colsArr) {
          const seat = byKey.get(getSeatKey(r, c)) || { r, c, status: 'aisle', zone: '', seat_no: '', note: '', occupant: null };
          const zCls = getZoneCls(seat.zone, cr.zones);
          if (seat.status === 'aisle') {
            cells.push(el('div', { class: 'seat-cell is-aisle', 'aria-hidden': 'true' }));
          } else if (seat.status === 'broken') {
            cells.push(el('div', {
              class: 'seat-cell is-broken',
              title: `损坏不可用${seat.note ? `：${seat.note}` : ''}（修好后可在编排模式恢复）`,
            },
              el('span', { style: 'font-weight:600;font-size:11px' }, '坏座'),
              seat.note ? el('span', { class: 'muted-sm', style: 'font-size:10px;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, seat.note.slice(0, 4)) : null
            ));
          } else if (seat.status === 'wall') {
            cells.push(el('div', {
              class: 'seat-cell is-wall',
              title: `墙体/无此座${seat.note ? `：${seat.note}` : ''}`,
            },
              el('span', { style: 'font-weight:600;font-size:11px' }, seat.note ? seat.note.slice(0, 3) : '墙体')
            ));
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
                title: `${shortSeatText(seat)}号座 · 已占（数据范围外学员，无权操作）`,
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
              title: `${c}列${r}排 · ${shortSeatText(seat)}号 · ${occ.name}${occ.school ? `（${occ.school}）` : ''}`,
              onclick: () => {
                highlightOccSid = occ.student_id;
                openSeatDetailDialog(seat);
              },
            },
              el('span', { class: 'muted-sm num', style: 'font-size:10.5px;line-height:1.1' }, shortSeatText(seat)),
              el('span', { style: 'font-weight:600;font-size:12px;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, occ.name)
            ));
          } else {
            const colSch = resolveViewColSchool(c);
            const matchPicked = pickedPending && colSch && String(pickedPending.school || '').trim() === String(colSch.school || colSch.name || '').trim();
            const isHl = !!(pickedPending && canAssign && (!colSch || matchPicked));
            cells.push(el('button', {
              type: 'button',
              class: ['seat-cell is-free', zCls, isHl ? 'is-highlight' : ''].filter(Boolean).join(' '),
              title: `${c}列${r}排 · ${shortSeatText(seat)}号空座${colSch ? `（${colSch.school || colSch.name}指定列）` : '（公共列）'}`,
              onclick: async () => {
                if (!canAssign) { toast('当前为只读查看权限', 'warn'); return; }
                if (pickedPending) {
                  await tryAssignToSeat(seat, pickedPending);
                } else {
                  openSeatAssignDialog(seat);
                }
              },
            },
              el('span', { class: 'muted-sm num', style: 'font-size:11px;line-height:1.1' }, shortSeatText(seat)),
              el('span', { class: 'muted-sm', style: 'font-size:10.5px' }, seat.zone ? seat.zone.slice(0, 3) : '空')
            ));
          }
        }
      }

      if (perspective === 'teacher') appendColHeadRow();

      gridHost.replaceChildren(el('div', { class: 'seat-grid', style: `--seat-cols:${cr.cols}` }, ...cells));
    };

    const stageBar = el('div', { class: 'seat-stage' }, perspective === 'teacher' ? '讲 台 / 黑 板（老师讲台视角）' : '讲 台 / 黑 板');
    renderPendingList();
    renderGridOnly();

    stageHost.replaceChildren(
      el('section', { class: 'panel stack-sm' }, toolbar, schoolBar, buildLegend(cr.zones, layout.stats)),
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
    // 合并 layout.schools 真实学校进待选列表（不重复）
    const schoolChipItems = [];
    const seenSch = new Set();
    for (const z of draftZones) {
      const sn = z.school || z.name;
      seenSch.add(sn);
      const meta = (layout.schools || []).find(s => s.school === sn);
      schoolChipItems.push({ zone: z, name: z.name, school: sn, meta });
    }
    for (const s of (layout.schools || [])) {
      if (!s.school || seenSch.has(s.school)) continue;
      seenSch.add(s.school);
      schoolChipItems.push({ zone: null, name: s.school, school: s.school, meta: s });
    }

    const reasonBrokenInp = el('input', { class: 'input input-sm', value: brushBrokenNote, placeholder: '损坏原因', style: 'width:110px' });
    reasonBrokenInp.addEventListener('input', () => { brushBrokenNote = reasonBrokenInp.value.trim() || '桌椅损坏'; });

    const reasonWallInp = el('input', { class: 'input input-sm', value: brushWallNote, placeholder: '墙体说明', style: 'width:110px' });
    reasonWallInp.addEventListener('input', () => { brushWallNote = reasonWallInp.value.trim() || '墙体突出'; });

    const brushOptionsHost = el('div', { class: 'row gap-1', style: 'flex-wrap:wrap;align-items:center' });
    const schoolPanelHost = el('div');
    const dirtyHost = el('span', { class: 'muted-sm num' }, '');
    const saveBtn = btn('保存编排', {
      size: 'sm', variant: 'primary', iconName: 'check',
      onClick: (e) => saveDraftSeats({ autoRenumber: false, btnEl: e && e.currentTarget }),
    });
    const discardBtn = btn('放弃改动', {
      size: 'sm', variant: 'ghost',
      onClick: async () => {
        if (!isDirty()) return;
        if (!(await askConfirm('放弃全部未保存改动？', '恢复为上次保存的座位与学校列配置。', { danger: true }))) return;
        resetDraftFromLayout();
        renderEditStage(cr);
      },
    });

    const syncDirtyUi = () => {
      const dCount = dirtyKeys.size;
      const dirty = isDirty();
      dirtyHost.textContent = dirty ? `未保存改动 ${dCount} 处${zonesDirty ? ' · 学校列已改' : ''}` : '所有改动已保存';
      dirtyHost.className = dirty ? 'muted-sm num text-warn' : 'muted-sm num';
      discardBtn.disabled = !dirty;
    };

    const ensureSchoolZone = (schName) => {
      let hit = draftZones.find(z => z.name === schName || z.school === schName);
      if (!hit) {
        const nextColor = ZONE_COLORS[draftZones.length % ZONE_COLORS.length].key;
        hit = { name: schName, school: schName, color: nextColor, cols: [] };
        draftZones.push(hit);
        zonesDirty = true;
      }
      return hit;
    };

    const renderSchoolPanel = () => {
      const nodes = [
        el('span', { class: 'muted-sm', style: 'font-weight:600' }, '学校指定列：'),
        ...schoolChipItems.map(item => {
          const z = item.zone;
          const isAct = z && brush === 'zone' && brushZone === z.name;
          const assignedSeats = z ? countDraftSeatsForZone(z) : 0;
          const needed = item.meta ? item.meta.total : 0;
          const unseated = item.meta ? item.meta.unseated : 0;
          const ok = assignedSeats >= needed && assignedSeats > 0;
          const colTxt = z && z.cols && z.cols.length ? `${z.cols.join(',')}列 · ` : '';
          const statusTxt = item.meta
            ? `${item.meta.total}人 · ${assignedSeats > 0 ? `已划${assignedSeats}座${ok ? ' ✓' : ` 缺${needed - assignedSeats}座`}` : '点列头指派'}`
            : (assignedSeats > 0 ? `${colTxt}已划${assignedSeats}座` : '点列头指派');
          const cls = [
            'school-col-chip',
            z ? getColorCls(z.color) : '',
            isAct ? 'is-active' : '',
            z && assignedSeats > 0 ? (ok || !item.meta ? 'is-ok' : 'is-shortage') : '',
          ].filter(Boolean).join(' ');
          return el('button', {
            type: 'button',
            class: cls,
            title: z && z.cols.length ? `已指定：${z.cols.join(',')}列（选中后点击网格顶部列头切换）` : '选中后点击网格顶部列头将整列指定给该学校',
            onclick: () => {
              const targetZ = ensureSchoolZone(item.school);
              brushZone = targetZ.name;
              brush = 'zone';
              renderEditStage(cr);
            },
          },
            el('strong', {}, item.school),
            el('span', { class: 'muted-sm num' }, ` · ${unseated ? `待排${unseated}/` : ''}${statusTxt}`)
          );
        }),
        btn('+ 新增学校', { size: 'sm', variant: 'outline', onClick: () => openNewSchoolZoneDialog(() => renderEditStage(cr)) }),
      ];
      schoolPanelHost.replaceChildren(el('div', { class: 'school-col-bar' }, ...nodes));
    };

    const renderBrushOptions = () => {
      if (brush === 'broken') {
        brushOptionsHost.replaceChildren(
          el('span', { class: 'muted-sm' }, '损坏原因：'),
          ...BROKEN_REASONS.map(rs => el('button', {
            type: 'button',
            class: brushBrokenNote === rs ? 'qp-btn is-active' : 'qp-btn',
            style: 'padding:2px 8px;font-size:12px',
            onclick: () => { brushBrokenNote = rs; reasonBrokenInp.value = rs; renderBrushOptions(); },
          }, rs)),
          reasonBrokenInp
        );
      } else if (brush === 'wall') {
        brushOptionsHost.replaceChildren(
          el('span', { class: 'muted-sm' }, '墙体标注：'),
          ...WALL_REASONS.map(rs => el('button', {
            type: 'button',
            class: brushWallNote === rs ? 'qp-btn is-active' : 'qp-btn',
            style: 'padding:2px 8px;font-size:12px',
            onclick: () => { brushWallNote = rs; reasonWallInp.value = rs; renderBrushOptions(); },
          }, rs)),
          reasonWallInp
        );
      } else if (brush === 'zone') {
        const curZ = draftZones.find(z => z.name === brushZone);
        const zoneNodes = [
          el('span', { class: 'muted-sm' }, curZ
            ? `已选中「${curZ.school || curZ.name}」— 直接点击下方网格顶部「1列 / 2列…」即可把整列指派/取消指派给该校`
            : '请先在下方点击某个学校胶囊或点「+ 新增学校」'),
        ];
        if (curZ && curZ.cols.length) {
          zoneNodes.push(btn('清空该校已划列', {
            size: 'sm', variant: 'ghost',
            onClick: () => {
              const oldSet = new Set(curZ.cols);
              curZ.cols = [];
              for (const s of draftMap.values()) {
                if (oldSet.has(s.c) && s.status === 'seat' && s.zone === curZ.name) {
                  s.zone = '';
                  dirtyKeys.add(getSeatKey(s.r, s.c));
                }
              }
              zonesDirty = true;
              renderEditStage(cr);
            },
          }));
        }
        brushOptionsHost.replaceChildren(...zoneNodes);
      } else {
        brushOptionsHost.replaceChildren(el('span', { class: 'muted-sm' },
          brush === 'aisle'
            ? '点击空座标为过道；点击列头/行头可切换整列/整行过道'
            : '点击任意坏座/墙体/过道恢复为正常可用座位'
        ));
      }
    };

    const brushSeg = segControl([
      { value: 'seat', label: '正常座位' },
      { value: 'broken', label: '损坏不可用', tone: 'danger' },
      { value: 'wall', label: '墙体/无此座' },
      { value: 'aisle', label: '过道' },
      { value: 'zone', label: '按学校指定列' },
    ], brush, (v) => { brush = v; renderBrushOptions(); renderSchoolPanel(); renderEditGrid(); }, 'seg-sm');

    const gridHost = el('div', { class: 'seat-canvas-wrap' });
    const renderEditGrid = () => {
      const cells = [];
      cells.push(el('div', { class: 'seat-row-label muted-sm', style: 'font-size:10px' }, '行列'));
      for (let c = 1; c <= cr.cols; c++) {
        const colSeats = Array.from({ length: cr.rows }, (_, i) => draftMap.get(getSeatKey(i + 1, c))).filter(Boolean);
        const allAisle = colSeats.length > 0 && colSeats.every(s => s.status === 'aisle');
        const noUsableSeat = colSeats.length > 0 && !colSeats.some(s => s.status === 'seat');
        const colZone = (!allAisle && !noUsableSeat) ? resolveDraftColZone(c) : null;
        const headCls = [
          'seat-col-head is-clickable',
          colZone ? `is-assigned ${getColorCls(colZone.color)}` : '',
          allAisle ? 'is-active' : '',
        ].filter(Boolean).join(' ');
        const subLbl = allAisle ? '过道' : (noUsableSeat ? '无座' : (colZone ? (colZone.school || colZone.name) : '公共列'));
        cells.push(el('button', {
          type: 'button',
          class: headCls,
          title: brush === 'zone'
            ? `点击将 ${c}列 指派/取消指派给当前选中学校`
            : (brush === 'aisle' ? `点击切换 ${c}列 整列过道` : `${c}列 · ${subLbl}`),
          onclick: () => {
            if (brush === 'zone') {
              const targetZ = draftZones.find(z => z.name === brushZone);
              if (!targetZ) {
                toast('请先在上方点击某个学校胶囊或点「+ 新增学校」', 'warn');
                return;
              }
              const alreadyMine = Array.isArray(targetZ.cols) && targetZ.cols.includes(c);
              for (const z of draftZones) {
                if (Array.isArray(z.cols)) z.cols = z.cols.filter(n => n !== c);
              }
              if (!alreadyMine) {
                targetZ.cols = normCols([...(targetZ.cols || []), c], cr.cols);
              }
              for (const s of colSeats) {
                if (s.status !== 'seat') continue;
                s.zone = alreadyMine ? '' : targetZ.name;
                dirtyKeys.add(getSeatKey(s.r, s.c));
              }
              zonesDirty = true;
              toast(alreadyMine ? `已取消 ${c}列 的学校指定（恢复公共列）` : `已将 ${c}列 指定给「${targetZ.school || targetZ.name}」`, 'ok');
              renderEditStage(cr);
              return;
            }
            if (brush === 'aisle') {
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
              return;
            }
            toast('指派学校列请选择「按学校指定列」；整列过道请选择「过道」', 'warn');
          },
        },
          el('div', { class: 'num', style: 'font-weight:700;font-size:11px;line-height:1.1' }, `${c}列`),
          el('div', { style: 'font-size:10px;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, subLbl)
        ));
      }

      for (let r = 1; r <= cr.rows; r++) {
        const rowSeats = Array.from({ length: cr.cols }, (_, i) => draftMap.get(getSeatKey(r, i + 1))).filter(Boolean);
        const allAisle = rowSeats.length > 0 && rowSeats.every(s => s.status === 'aisle');
        cells.push(el('button', {
          type: 'button',
          class: allAisle ? 'seat-row-label qp-btn is-active' : 'seat-row-label qp-btn',
          title: brush === 'zone'
            ? '点击给本行正常座位涂刷当前学校（单排微调优先于整列默认）'
            : '工具为「过道」时切换整行过道；工具为「按学校指定列」时给本行正常座位涂刷当前学校（单排微调优先于整列默认）',
          onclick: () => {
            if (brush === 'zone') {
              let painted = 0;
              for (const s of rowSeats) {
                if (s.status !== 'seat') continue;
                s.zone = brushZone;
                dirtyKeys.add(getSeatKey(s.r, s.c));
                painted++;
              }
              toast(brushZone ? `已为 ${r} 排 ${painted} 个正常座位涂刷「${brushZone}」` : `已清除 ${r} 排 ${painted} 个座位学校标签`, 'ok');
              syncDirtyUi();
              renderEditGrid();
              return;
            }
            if (brush !== 'aisle') {
              toast('切换整行过道请先选择「过道」工具；整排刷学校请选择「按学校指定列」', 'warn');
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
          const stCls = s.status === 'aisle'
            ? 'is-aisle'
            : (s.status === 'broken'
              ? 'is-broken'
              : (s.status === 'wall'
                ? 'is-wall'
                : (s.status === 'disabled'
                  ? 'is-disabled'
                  : (s.occupant ? 'is-used' : 'is-free'))));
          const cls = ['seat-cell', stCls, s.status === 'seat' ? zCls : ''].filter(Boolean).join(' ');
          const topTxt = s.status === 'aisle'
            ? '过道'
            : (s.status === 'broken'
              ? '坏座'
              : (s.status === 'wall'
                ? (s.note ? s.note.slice(0, 3) : '墙体')
                : (s.status === 'disabled' ? (s.note ? s.note.slice(0, 3) : '禁用') : shortSeatText(s))));
          const subTxt = s.occupant
            ? s.occupant.name
            : (s.status === 'broken'
              ? (s.note ? s.note.slice(0, 4) : '')
              : (s.status === 'seat' && s.zone ? s.zone.slice(0, 3) : ''));

          cells.push(el('button', {
            type: 'button',
            class: cls,
            title: `${c}列${r}排${s.occupant ? ` · 已排 ${s.occupant.name}` : ''}${s.note ? ` · ${s.note}` : ''}`,
            onclick: () => {
              if ((brush === 'aisle' || brush === 'broken' || brush === 'wall') && s.occupant) {
                toast(`该座位已排「${s.occupant.name}」，请先在排座模式取消座位再标记为坏座/墙体/过道`, 'warn');
                return;
              }
              if (brush === 'seat') {
                s.status = 'seat';
                s.note = '';
                const cz = resolveDraftColZone(s.c);
                if (cz) s.zone = cz.name;
              } else if (brush === 'broken') {
                s.status = 'broken';
                s.zone = '';
                s.note = brushBrokenNote;
              } else if (brush === 'wall') {
                s.status = 'wall';
                s.zone = '';
                s.note = brushWallNote;
              } else if (brush === 'aisle') {
                s.status = 'aisle';
                s.zone = '';
                s.note = '';
              } else if (brush === 'zone') {
                if (s.status !== 'seat') {
                  toast('只能给正常可用座位标注学校（坏座/墙体/过道自动跳过）', 'warn');
                  return;
                }
                s.zone = brushZone;
              }
              dirtyKeys.add(k);
              syncDirtyUi();
              renderSchoolPanel();
              renderEditGrid();
            },
          },
            el('span', { class: 'muted-sm num', style: 'font-size:10.5px;line-height:1.1' }, topTxt),
            subTxt ? el('span', { style: 'font-size:10px;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, subTxt) : null
          ));
        }
      }
      gridHost.replaceChildren(el('div', { class: 'seat-grid is-edit', style: `--seat-cols:${cr.cols}` }, ...cells));
    };

    renderBrushOptions();
    renderSchoolPanel();
    syncDirtyUi();
    renderEditGrid();

    stageHost.replaceChildren(
      el('section', { class: 'panel stack-sm' },
        el('div', { class: 'brush-toolbar' },
          brushSeg,
          brushOptionsHost,
          el('div', { class: 'row gap-1', style: 'margin-left:auto;align-items:center;flex-wrap:wrap' },
            dirtyHost,
            btn('自动重编座号', { size: 'sm', variant: 'outline', iconName: 'sliders', onClick: openRenumberDialog }),
            discardBtn,
            saveBtn
          )
        ),
        schoolPanelHost,
        buildLegend(draftZones, layout.stats)
      ),
      el('section', { class: 'panel stack-sm' },
        el('div', { class: 'seat-stage' }, '讲 台 / 黑 板（画笔与学校列编排模式 · 点列头一键指派学校，改完点「保存编排」）'),
        gridHost
      )
    );
  }

  /* ---- 数据加载 ---- */
  async function loadLayout(silent = false) {
    if (!activeCid) {
      layout = {
        classroom: null,
        seats: [],
        pending_students: [],
        col_schools: {},
        schools: [],
        stats: { seat: 0, occupied: 0, free: 0, broken: 0, wall: 0, aisle: 0, disabled: 0 },
      };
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
        col_schools: r.col_schools || {},
        schools: r.schools || [],
        stats: r.stats || { seat: 0, occupied: 0, free: 0, broken: 0, wall: 0, aisle: 0, disabled: 0 },
      };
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

  function renderTargetClassBar() {
    if (!targetClass) {
      targetClassHost.replaceChildren();
      return;
    }
    const bound = roomList.find(r => String(r.class_name || '') === targetClass);
    const clsObj = classItems.find(c => String(c.name || '') === targetClass);
    if (bound) {
      targetClassHost.replaceChildren(el('div', { class: 'notice', 'data-tone': 'info' },
        el('span', {}, `🪑 当前指排班级：`, el('strong', {}, targetClass), `（已绑定教室：${bound.name}）`)
      ));
      return;
    }
    const freeRooms = roomList.filter(r => !r.class_id);
    const bindNodes = [];
    if (canManage && clsObj) {
      if (freeRooms.length) {
        const freeSel = el('select', { class: 'select select-sm', 'aria-label': '选择已有空闲教室绑定本班' },
          ...freeRooms.map(r => el('option', { value: String(r.id) }, `${r.name}${r.campus ? `（${r.campus}）` : ''} · ${r.rows}×${r.cols}`))
        );
        bindNodes.push(
          freeSel,
          btn('一键绑定到本班', {
            size: 'sm', variant: 'primary', iconName: 'check',
            onClick: async (e) => {
              const chosen = freeRooms.find(r => String(r.id) === freeSel.value);
              if (!chosen) return;
              const ret = await runAction(e && e.currentTarget, () => api('/api/classrooms/save', {
                id: chosen.id,
                campus: chosen.campus || '',
                name: chosen.name,
                location: chosen.location || '',
                rows: chosen.rows,
                cols: chosen.cols,
                manager_id: chosen.manager_id || null,
                class_id: clsObj.id,
                note: chosen.note || '',
              }), { okMsg: `已将「${chosen.name}」绑定到「${targetClass}」` });
              if (ret === undefined) return;
              activeCid = chosen.id;
              await loadList(true);
            },
          })
        );
      }
      bindNodes.push(btn('+ 为本班新建专属教室', {
        size: 'sm', variant: 'outline', iconName: 'plus',
        onClick: () => openClassroomModal(null, {
          defaultCampus: clsObj.campus_name || clsObj.campus || (activeCampus === '__none__' ? '' : activeCampus),
          defaultClassId: clsObj.id,
        }),
      }));
    }
    targetClassHost.replaceChildren(el('div', { class: 'notice', 'data-tone': 'warn' },
      el('span', {}, `🪑 当前指排班级：`, el('strong', {}, targetClass), '（该班尚未绑定专属教室）'),
      bindNodes.length ? el('div', { class: 'row gap-1', style: 'flex-wrap:wrap' }, ...bindNodes) : null
    ));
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
      if (targetClass && !activeCid) {
        const hit = roomList.find(r => String(r.class_name || '') === targetClass);
        if (hit) activeCid = hit.id;
      }
      if (!activeCid || !roomList.some(r => Number(r.id) === Number(activeCid))) {
        const hit = targetClass ? roomList.find(r => String(r.class_name || '') === targetClass) : null;
        activeCid = hit ? hit.id : (roomList[0] ? roomList[0].id : 0);
      }
      renderCampusBar();
      renderTargetClassBar();
      renderStrip();
      await loadLayout(silent);
    } catch (e) {
      if (my === listSeq) toast(e.message, 'err');
    }
  }

  const modeSeg = segControl([
    { value: 'seat', label: '教室排座管理', iconName: 'grid' },
    ...(canManage ? [{ value: 'edit', label: '画笔与学校列编排', iconName: 'sliders' }] : []),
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
    if (viewMode === 'edit' && isDirty()) return;
    loadList(true);
  });
  state.cleanup = () => {
    unsub();
    document.removeEventListener('keydown', onKeyDown);
  };

  m.append(
    pageHeader('教室排座管理', '由老师按学校指定列、按报名先后顺序从前往后排座，支持标记坏座与墙体缺座', [
      modeSeg,
      canManage ? btn('新建教室', { iconName: 'plus', onClick: () => openClassroomModal(null) }) : null,
      btn('刷新', { variant: 'outline', iconName: 'refresh', onClick: () => loadList(false) }),
    ].filter(Boolean)),
    el('div', { class: 'stack' }, campusBarHost, targetClassHost, stripHost, stageHost)
  );
  await loadList(false);
}
