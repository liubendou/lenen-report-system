// 教室排座管理工作台（v5.2.0：多分区自动留过道 + 生源学校→报考专业树形勾选 + 指定列按报名序一条龙接排 + 双Sheet导出）
import {
  api, state, has, fmtDT, downloadFile, getCampusItems, getClassItems,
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

function fmtSeatTitle(seatNo) {
  const s = String(seatNo || '').trim();
  if (!s) return '座位';
  return /[排列座号]$/.test(s) ? s : `${s}号座`;
}

function getEffectiveSeatCols(cr) {
  if (!cr) return 0;
  if (cr.seat_cols !== undefined && cr.seat_cols !== null && Number.isFinite(Number(cr.seat_cols))) {
    return Number(cr.seat_cols);
  }
  const zones = Array.isArray(cr.zones) ? cr.zones : [];
  const zoneColSet = new Set();
  for (const z of zones) {
    if (Array.isArray(z.cols)) z.cols.forEach(c => zoneColSet.add(Number(c)));
  }
  if (zoneColSet.size > 0 && Number(cr.aisle_count) > 0) return zoneColSet.size;
  return Number(cr.cols) || 0;
}

function formatAisleBadge(cr) {
  const aCols = Number(cr && cr.aisle_cols) || 0;
  const aCells = Number(cr && cr.aisle_count) || 0;
  const rows = Number(cr && cr.rows) || 0;
  if (aCols > 0) {
    const extra = Math.max(0, aCells - aCols * rows);
    return extra > 0 ? `${aCols}列过道+${extra}格` : `${aCols}列过道`;
  }
  if (aCells > 0) return `过道 ${aCells}格`;
  return '';
}

function normCols(cols, maxCols) {
  const set = new Set();
  for (const x of (Array.isArray(cols) ? cols : [])) {
    const n = Math.trunc(Number(x));
    if (n >= 1 && (!maxCols || n <= maxCols)) set.add(n);
  }
  return [...set].sort((a, b) => a - b);
}

const DEFAULT_ZONE_LETTERS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'];

function buildFallbackColMeta(cr, seats, zones) {
  const colsCount = Number(cr && cr.cols) || 0;
  const byCol = new Map();
  for (const st of (seats || [])) {
    const c = Number(st.c);
    if (!byCol.has(c)) byCol.set(c, []);
    byCol.get(c).push(st);
  }
  const colZoneMap = new Map();
  const colZoneIdxMap = new Map();
  for (const z of (zones || [])) {
    (z.cols || []).forEach((col, i) => {
      colZoneMap.set(Number(col), z.name);
      colZoneIdxMap.set(Number(col), i + 1);
    });
  }
  const out = [];
  let displayCol = 0;
  for (let c = 1; c <= colsCount; c++) {
    const colSeats = byCol.get(c) || [];
    const isAisle = colSeats.length > 0 && colSeats.every(s => s.status === 'aisle');
    if (isAisle) {
      out.push({ c, is_aisle: true, zone_name: '', display_col: 0, zone_col_index: 0, label: '过道' });
      continue;
    }
    displayCol += 1;
    const zoneName = colZoneMap.get(c) || '';
    const zoneColIdx = colZoneIdxMap.get(c) || 0;
    out.push({
      c,
      is_aisle: false,
      zone_name: zoneName,
      display_col: displayCol,
      zone_col_index: zoneColIdx,
      label: zoneName ? `${zoneName}${displayCol}列` : `${displayCol}列`,
    });
  }
  return out;
}

function inferZoneDefsFromClassroom(existing) {
  if (!existing || !Array.isArray(existing.zones) || !existing.zones.length) return null;
  const valid = existing.zones.filter(z => z && z.name && Array.isArray(z.cols) && z.cols.length > 0);
  if (!valid.length) return null;
  const sorted = valid.slice().sort((a, b) => (Number(a.cols[0]) || 0) - (Number(b.cols[0]) || 0));
  let hasAisles = false;
  for (let i = 1; i < sorted.length; i++) {
    const prevEnd = Number(sorted[i - 1].cols[sorted[i - 1].cols.length - 1]) || 0;
    const curStart = Number(sorted[i].cols[0]) || 0;
    if (curStart - prevEnd > 1) hasAisles = true;
  }
  return {
    insertAisles: sorted.length > 1 ? hasAisles : true,
    defs: sorted.map((z, i) => ({
      name: String(z.name || `${DEFAULT_ZONE_LETTERS[i] || (i + 1)}区`),
      cols: z.cols.length,
      color: z.color || ZONE_COLORS[i % ZONE_COLORS.length].key,
      school: String(z.school || ''),
    })),
  };
}

export async function classrooms(m) {
  const hp = getHashParams();
  const canManage = has('classroom.manage');
  const canAssign = has('classroom.assign');
  const canViewStu = has('student.view');
  const canExportSeat = has(['classroom.view', 'classroom.assign', 'classroom.manage', 'report.export']);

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
  let quickBrush = ''; // '' | 'broken' | 'wall' | 'seat'
  let snakeOnlyPaid = !state.settings || state.settings.fee_gate_strict !== '0';
  const selectedStudentIds = new Set();
  const selectedCols = new Set();
  const expandedSchools = new Set();
  const expandedMajors = new Set();

  let campusItems = [];
  let classItems = [];
  let teachers = [];
  let roomList = [];
  let layout = {
    classroom: null,
    seats: [],
    pending_students: [],
    col_schools: {},
    col_meta: [],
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

  // 仅当列明确绑定了具体生源学校（z.school 非空）时才视为「学校专属列」，避免 A区/B区/C区 物理分区误弹跨校提醒
  function resolveBoundSchoolForCol(c) {
    const colN = Number(c);
    const cr = layout.classroom;
    if (cr && Array.isArray(cr.zones)) {
      const hit = cr.zones.find(z => z && Array.isArray(z.cols) && z.cols.map(Number).includes(colN));
      if (hit) return String(hit.school || '').trim();
    }
    const cs = layout.col_schools && layout.col_schools[colN];
    if (cs && cs.school && cs.school !== cs.name) return String(cs.school).trim();
    return '';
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

  const inCampusHubCr = (location.hash || '').startsWith('#campus-hub');
  const inClassHubCr = (location.hash || '').startsWith('#class-hub');
  /* ---- 校区切换条（已在校区/班级工作台选定上下文时隐藏，防双层选校区） ---- */
  function renderCampusBar() {
    if ((inCampusHubCr || inClassHubCr) && activeCampus && activeCampus !== '__none__') {
      campusBarHost.hidden = true;
      campusBarHost.replaceChildren();
      return;
    }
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
          selectedCols.clear();
          selectedStudentIds.clear();
          quickBrush = '';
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
          `${cr.rows}排 × ${getEffectiveSeatCols(cr)}列`,
          cr.manager_name ? `负责：${cr.manager_name}` : '',
        ].filter(Boolean).join(' · ')),
        el('div', { class: 'row gap-1', style: 'margin-top:4px;font-size:12px' },
          el('span', { class: 'num', style: 'font-weight:600' }, `已排 ${cr.used_seats || 0} / ${cr.total_seats || 0}`),
          cr.disabled_count > 0 ? el('span', { class: 'muted-sm num' }, `坏/墙 ${cr.disabled_count}`) : null,
          formatAisleBadge(cr) ? el('span', { class: 'muted-sm num' }, formatAisleBadge(cr)) : null
        )
      );
    })));
  }

  /* ---- 教室新建 / 编辑弹窗（多分区自动留过道构建器） ---- */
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
    const rowsInp = el('input', { class: 'input num', type: 'number', min: '1', max: '30', value: String(existing ? existing.rows : 10) });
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
      const curRoomId = existing ? Number(existing.id) : 0;
      for (const c of filtered) {
        const cCp = String(c.campus_name || c.campus || '').trim();
        const otherCr = (roomList || []).find(r => Number(r.class_id) === Number(c.id) && Number(r.id) !== curRoomId)
          || (c.classroom_id && Number(c.classroom_id) !== curRoomId ? { id: c.classroom_id, name: c.classroom_name || '其他教室' } : null);
        const baseLabel = !cp && cCp ? `${c.name}（${cCp}）` : c.name;
        const label = otherCr ? `${baseLabel}（已绑 ${otherCr.name}）` : baseLabel;
        const isSelected = String(c.id) === String(selectedId || '');
        opts.push(el('option', { value: String(c.id), selected: isSelected, disabled: !!(otherCr && !isSelected) }, label));
      }
      clsSel.replaceChildren(...opts);
      clsSel.value = selectedId ? String(selectedId) : '';
    };
    syncClassOpts(existing && existing.class_id ? existing.class_id : (defaults.defaultClassId || ''));
    cpSel.addEventListener('change', () => syncClassOpts(''));

    const noteInp = el('input', { class: 'input', maxlength: 120, value: existing ? (existing.note || '') : '', placeholder: '可选备注（如 配投影仪与空调）' });

    // 分区布局构建器状态
    const inferred = inferZoneDefsFromClassroom(existing);
    let layoutMode = (existing && !inferred) ? 'plain' : 'zones';
    let zoneDefs = inferred
      ? inferred.defs
      : [
          { name: 'A区', cols: 3, color: 'teal', school: '' },
          { name: 'B区', cols: 2, color: 'blue', school: '' },
          { name: 'C区', cols: 4, color: 'amber', school: '' },
        ];
    const insertAislesChk = el('input', { type: 'checkbox', checked: inferred ? inferred.insertAisles : true });
    const zoneListHost = el('div', { class: 'zone-builder-list' });
    const zonePreviewHost = el('div', { class: 'muted-sm num' });
    const zoneModeBox = el('div', { class: 'stack-sm', hidden: layoutMode !== 'zones' });
    const plainModeBox = el('div', { class: 'field', hidden: layoutMode !== 'plain' }, el('label', {}, '列数（1–30）'), colsInp);

    const updateZonePreview = () => {
      const rCnt = Math.max(1, Math.min(30, Math.trunc(Number(rowsInp.value) || 10)));
      const withAisle = insertAislesChk.checked;
      let logCol = 0;
      let physCol = 0;
      const parts = [];
      for (let i = 0; i < zoneDefs.length; i++) {
        const z = zoneDefs[i];
        const cNum = Math.max(1, Math.min(20, Math.trunc(Number(z.cols) || 1)));
        if (i > 0 && withAisle) {
          physCol += 1;
          parts.push('过道');
        }
        const startLog = logCol + 1;
        logCol += cNum;
        physCol += cNum;
        const rangeTxt = startLog === logCol ? `${startLog}列` : `${startLog}~${logCol}列`;
        parts.push(`${(z.name || `区${i + 1}`).trim()}(${rangeTxt})`);
      }
      const seatCnt = logCol * rCnt;
      const over = physCol > 30;
      zonePreviewHost.className = over ? 'muted-sm num text-danger' : 'muted-sm num';
      zonePreviewHost.textContent = over
        ? `${parts.join(' | ')} · 物理总列数 ${physCol} 列超出上限 30 列，请减少分区列数`
        : `${parts.join(' | ')} · 共 ${rCnt} 排 · 可用座位 ${seatCnt} 个`;
    };

    const renderZoneRows = () => {
      const rowsNodes = zoneDefs.map((z, idx) => {
        const zNameInp = el('input', {
          class: 'input input-sm',
          maxlength: 20,
          value: z.name,
          placeholder: '如 A区',
          style: 'width:110px',
          oninput: () => { z.name = zNameInp.value; updateZonePreview(); },
        });
        const zColsInp = el('input', {
          class: 'input input-sm num',
          type: 'number',
          min: '1',
          max: '20',
          value: String(z.cols),
          style: 'width:76px',
          oninput: () => { z.cols = Math.max(1, Math.min(20, Math.trunc(Number(zColsInp.value) || 1))); updateZonePreview(); },
        });
        const zColorSel = el('select', {
          class: 'select select-sm',
          style: 'width:82px',
          onchange: () => { z.color = zColorSel.value; },
        }, ...ZONE_COLORS.map(c => el('option', { value: c.key, selected: c.key === z.color }, c.label)));
        const delBtn = btn('删除', {
          size: 'sm',
          variant: 'ghost',
          disabled: zoneDefs.length <= 1,
          onClick: () => {
            if (zoneDefs.length <= 1) return;
            zoneDefs.splice(idx, 1);
            renderZoneRows();
          },
        });
        return el('div', { class: 'zone-builder-row' },
          el('span', { class: 'muted-sm num' }, `#${idx + 1}`),
          zNameInp,
          el('span', { class: 'muted-sm' }, '列数'),
          zColsInp,
          zColorSel,
          delBtn
        );
      });
      zoneListHost.replaceChildren(...rowsNodes);
      updateZonePreview();
    };

    rowsInp.addEventListener('input', updateZonePreview);
    insertAislesChk.addEventListener('change', updateZonePreview);

    const addZoneBtn = btn('+ 新增分区', {
      size: 'sm',
      variant: 'outline',
      iconName: 'plus',
      onClick: () => {
        if (zoneDefs.length >= 10) { toast('最多支持 10 个分区', 'warn'); return; }
        const idx = zoneDefs.length;
        const letter = DEFAULT_ZONE_LETTERS[idx] || String(idx + 1);
        zoneDefs.push({ name: `${letter}区`, cols: 2, color: ZONE_COLORS[idx % ZONE_COLORS.length].key, school: '' });
        renderZoneRows();
      },
    });

    zoneModeBox.append(
      el('div', { class: 'row-between gap-2', style: 'align-items:center;flex-wrap:wrap' },
        el('label', { class: 'check-label', style: 'font-size:13px' }, insertAislesChk, '区与区之间自动插入过道'),
        addZoneBtn
      ),
      zoneListHost,
      zonePreviewHost
    );
    renderZoneRows();

    const layoutModeSeg = segControl([
      { value: 'zones', label: '分区布局（自动留过道）' },
      { value: 'plain', label: '自定义行列' },
    ], layoutMode, (v) => {
      layoutMode = v;
      zoneModeBox.hidden = v !== 'zones';
      plainModeBox.hidden = v !== 'plain';
    }, 'seg-sm');

    openDialog({
      title: existing ? `编辑教室：${existing.name}` : '新建教室',
      description: '支持按 A区/B区/C区 多分区自动插过道建教室，也可按行列直接创建。',
      size: 'lg',
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'grid-2' },
          el('div', { class: 'field' }, el('label', {}, '归属校区'), cpSel),
          el('div', { class: 'field' }, el('label', {}, '教室名称（必填）'), nameInp)
        ),
        el('div', { class: 'grid-2' },
          el('div', { class: 'field' }, el('label', {}, '所在位置'), locInp),
          el('div', { class: 'field' }, el('label', {}, '排数 / 行数（1–30）'), rowsInp)
        ),
        el('div', { class: 'field' }, el('label', {}, '教室布局模式'), layoutModeSeg),
        zoneModeBox,
        plainModeBox,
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
            const target = event && event.currentTarget;
            const nm = nameInp.value.trim();
            const rows = Math.trunc(Number(rowsInp.value));
            if (!nm) { toast('请填写教室名称', 'warn'); nameInp.focus(); return false; }
            if (!Number.isInteger(rows) || rows < 1 || rows > 30) { toast('排数须为 1–30 整数', 'warn'); return false; }
            const payload = {
              id: existing ? existing.id : undefined,
              campus: existing && Number(existing.used_seats) > 0 ? String(existing.campus || '') : cpSel.value,
              name: nm,
              location: locInp.value.trim(),
              rows,
              manager_id: mgrSel.value ? Number(mgrSel.value) : null,
              class_id: clsSel.value ? Number(clsSel.value) : null,
              note: noteInp.value.trim(),
            };
            if (layoutMode === 'zones') {
              const cleaned = [];
              const seen = new Set();
              for (const z of zoneDefs) {
                const zn = String(z.name || '').trim();
                const cn = Math.trunc(Number(z.cols));
                if (!zn) { toast('每个分区名称不能为空', 'warn'); return false; }
                if (seen.has(zn)) { toast(`分区名称「${zn}」重复`, 'warn'); return false; }
                seen.add(zn);
                if (!Number.isInteger(cn) || cn < 1 || cn > 20) { toast(`分区「${zn}」列数须为 1–20 整数`, 'warn'); return false; }
                cleaned.push({ name: zn, cols: cn, color: z.color, school: z.school || '' });
              }
              const withAisles = insertAislesChk.checked;
              const totCols = cleaned.reduce((a, b) => a + b.cols, 0) + (withAisles ? Math.max(0, cleaned.length - 1) : 0);
              if (totCols < 1 || totCols > 30) { toast(`总列数（${totCols}）超出 1–30 上限`, 'warn'); return false; }
              payload.zone_defs = cleaned;
              payload.insert_aisles = withAisles;
              payload.cols = totCols;
            } else {
              const cols = Math.trunc(Number(colsInp.value));
              if (!Number.isInteger(cols) || cols < 1 || cols > 30) { toast('列数须为 1–30 整数', 'warn'); return false; }
              payload.cols = cols;
            }
            const r = await runAction(target, () => api('/api/classrooms/save', payload), {
              okMsg: existing ? '教室信息已更新' : '教室已创建',
            });
            if (r === undefined) return false;
            sfx('ok');
            if (!existing && r && r.id) activeCid = r.id;
            else if (!existing && r && r.classroom && r.classroom.id) activeCid = r.classroom.id;
            selectedCols.clear();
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

    // 模式 2：指定列/区域单独排座（自动过滤整列过道并显示逻辑列号）
    const autoColMeta = (Array.isArray(layout.col_meta) && layout.col_meta.length === cr.cols)
      ? layout.col_meta
      : buildFallbackColMeta(cr, layout.seats || [], zones);
    const pickedCols = new Set([...selectedCols]);
    const colChkChips = autoColMeta.filter(cm => !cm.is_aisle).map(cm => {
      const c = Number(cm.c);
      const boundSch = resolveBoundSchoolForCol(c);
      const chip = el('button', {
        type: 'button',
        class: pickedCols.has(c) ? 'qp-btn is-active' : 'qp-btn',
        style: 'padding:2px 8px;font-size:12px',
        onclick: () => {
          if (pickedCols.has(c)) { pickedCols.delete(c); chip.classList.remove('is-active'); }
          else { pickedCols.add(c); chip.classList.add('is-active'); }
        },
      }, `${cm.label}${boundSch ? `(${boundSch.slice(0, 3)})` : ''}`);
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

    const targetSchool = resolveBoundSchoolForCol(seat.c);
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
      toast(`${stu.name} 已落座 ${cr.name} · ${fmtSeatTitle(ret.seat_no || shortSeatText(seat))}`, 'ok');
      pickedPending = null;
      selectedStudentIds.delete(Number(stu.id));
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

  async function updateSingleSeatStatus(seat, nextStatus, nextNote, btnEl = null) {
    const cr = layout.classroom;
    if (!cr || !canManage) return false;
    if (seat.status === 'aisle') return false;
    if (seat.occupant && nextStatus !== 'seat') {
      toast(`该座已排「${seat.occupant.name}」，请先取消座位再标为不可用`, 'warn');
      return false;
    }
    const cmList = (Array.isArray(layout.col_meta) && layout.col_meta.length)
      ? layout.col_meta
      : buildFallbackColMeta(cr, layout.seats || [], cr.zones || []);
    const cm = cmList.find(x => Number(x.c) === Number(seat.c));
    const restoreZone = seat.zone || (cm && !cm.is_aisle ? (cm.zone_name || '') : '');
    const restoreSeatNo = seat.seat_no || (cm && !cm.is_aisle ? `${seat.r}排${cm.display_col}列` : `${seat.r}-${seat.c}`);
    const r = await runAction(btnEl, () => api('/api/classroom/seats/batch-update', {
      classroom_id: cr.id,
      updates: [{
        seat_id: seat.id || undefined,
        r: seat.r,
        c: seat.c,
        status: nextStatus,
        zone: nextStatus === 'seat' ? restoreZone : '',
        seat_no: nextStatus === 'seat' ? restoreSeatNo : '',
        note: String(nextNote || '').trim().slice(0, 40),
      }],
    }), {
      okMsg: nextStatus === 'seat' ? '座位已恢复可用' : (nextStatus === 'broken' ? '已标为损坏不可用' : '已标为墙体/无此座位'),
    });
    if (r === undefined) return false;
    sfx('ok');
    await loadList(true);
    return true;
  }

  function openUnusableSeatDialog(seat) {
    const cr = layout.classroom;
    if (!cr) return;
    if (!canManage) {
      toast(`该座位当前状态：${seat.status === 'broken' ? '损坏不可用' : (seat.status === 'wall' ? '无此座位' : '不可用')}${seat.note ? `（${seat.note}）` : ''}`, 'info');
      return;
    }
    const statusLabel = seat.status === 'broken' ? '损坏不可用' : (seat.status === 'wall' ? '墙体/无此座位' : '旧禁用');
    const noteInp = el('input', {
      class: 'input input-sm',
      maxlength: 40,
      value: seat.note || '',
      placeholder: '原因备注（如 桌椅损坏 / 墙体突出 / 承重柱）',
    });
    const presetRow = el('div', { class: 'row gap-1', style: 'flex-wrap:wrap;align-items:center' },
      el('span', { class: 'muted-sm' }, '快捷原因：'),
      ...[...BROKEN_REASONS, ...WALL_REASONS].map(rs => el('button', {
        type: 'button',
        class: 'qp-btn',
        style: 'padding:2px 8px;font-size:12px',
        onclick: () => { noteInp.value = rs; },
      }, rs))
    );
    const cmListU = (Array.isArray(layout.col_meta) && layout.col_meta.length)
      ? layout.col_meta
      : buildFallbackColMeta(cr, layout.seats || [], cr.zones || []);
    const cmU = cmListU.find(x => Number(x.c) === Number(seat.c));
    const dispColU = cmU && !cmU.is_aisle && cmU.display_col ? cmU.display_col : seat.c;
    openDialog({
      title: `不可用座位管理：${cr.name} · ${seat.r}排 ${dispColU}列`,
      description: `当前状态：${statusLabel}${seat.note ? `（${seat.note}）` : ''}。可直接恢复为正常可用座位，或修改不可用类型。`,
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'field' }, el('label', {}, '原因备注'), noteInp),
        presetRow
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '标为损坏不可用',
          variant: 'outline',
          onClick: async ({ event }) => updateSingleSeatStatus(seat, 'broken', noteInp.value.trim() || '桌椅损坏', event && event.currentTarget),
        },
        {
          label: '标为墙体/无此座',
          variant: 'outline',
          onClick: async ({ event }) => updateSingleSeatStatus(seat, 'wall', noteInp.value.trim() || '墙体突出', event && event.currentTarget),
        },
        {
          label: '恢复为可用座位',
          variant: 'primary',
          onClick: async ({ event }) => updateSingleSeatStatus(seat, 'seat', '', event && event.currentTarget),
        },
      ],
    });
  }

  function openSeatAssignDialog(seat, batchTrigger = null) {
    const cr = layout.classroom;
    const allP = layout.pending_students || [];
    if (!allP.length && !canManage) {
      toast('暂无未排座学员，可先切换到「全校区未落座」', 'warn');
      return;
    }

    const targetSchool = resolveBoundSchoolForCol(seat.c);

    const sorted = allP.slice().sort((a, b) => {
      const aSel = selectedStudentIds.has(Number(a.id)) ? 0 : 1;
      const bSel = selectedStudentIds.has(Number(b.id)) ? 0 : 1;
      if (aSel !== bSel) return aSel - bSel;
      if (targetSchool) {
        const am = String(a.school || '').trim() === targetSchool ? 0 : 1;
        const bm = String(b.school || '').trim() === targetSchool ? 0 : 1;
        if (am !== bm) return am - bm;
      }
      return (a.rank || 9999) - (b.rank || 9999);
    });

    const stuSel = sorted.length ? el('select', { class: 'select' },
      ...sorted.map((p, idx) => {
        const isChecked = selectedStudentIds.has(Number(p.id));
        const isMine = targetSchool && String(p.school || '').trim() === targetSchool;
        const tags = [
          isChecked ? '★已勾选' : '',
          isMine ? '本校专属列' : '',
          p.class_name || '未分班',
          p.school || '',
          p.fee_ok === false ? '未缴齐' : '',
        ].filter(Boolean).join(' · ');
        return el('option', { value: p.id, selected: idx === 0 }, `#${p.rank || '—'} ${p.name}（${tags}）`);
      })
    ) : null;

    const noteInp = canManage ? el('input', {
      class: 'input input-sm',
      maxlength: 40,
      value: '',
      placeholder: '可选原因：桌椅损坏 / 墙体突出 / 承重柱',
    }) : null;

    const bodyParts = [];
    if (batchTrigger && canAssign && selectedStudentIds.size > 0 && selectedCols.size > 0) {
      bodyParts.push(el('div', { class: 'notice', 'data-tone': 'ok', style: 'justify-content:space-between;flex-wrap:wrap;gap:8px' },
        el('span', {}, `当前已勾选 `, el('strong', {}, `${selectedStudentIds.size} 名学员`), ` 与目标列 `, el('strong', {}, batchTrigger.colLabels), `，可直接按报名顺序批量排入目标列。`)
      ));
    }
    if (stuSel && canAssign) {
      bodyParts.push(el('div', { class: 'field' }, el('label', {}, '安排学员落座'), stuSel));
    } else if (!sorted.length) {
      bodyParts.push(el('div', { class: 'notice', 'data-tone': 'info' },
        el('span', {}, '当前暂无未排座学员（若需排座可先导入学员或切「全校区未落座」）；若该座不能用，可直接下方一键标记。')
      ));
    }
    if (canManage && noteInp) {
      bodyParts.push(
        el('div', { class: 'stack-sm', style: 'padding-top:10px;border-top:1px dashed var(--border)' },
          el('div', { class: 'muted-sm', style: 'font-weight:600' }, '或将该座位标记为不可用（排座时自动跳过）：'),
          noteInp,
          el('div', { class: 'row gap-1', style: 'flex-wrap:wrap;align-items:center' },
            ...[...BROKEN_REASONS, ...WALL_REASONS].map(rs => el('button', {
              type: 'button',
              class: 'qp-btn',
              style: 'padding:2px 8px;font-size:12px',
              onclick: () => { noteInp.value = rs; },
            }, rs))
          )
        )
      );
    }

    const actions = [{ label: '取消', variant: 'outline' }];
    if (canManage) {
      actions.push(
        {
          label: '标为损坏不可用',
          variant: 'destructive-outline',
          onClick: async ({ event }) => updateSingleSeatStatus(seat, 'broken', (noteInp && noteInp.value.trim()) || '桌椅损坏', event && event.currentTarget),
        },
        {
          label: '标为墙体/无此座',
          variant: 'outline',
          onClick: async ({ event }) => updateSingleSeatStatus(seat, 'wall', (noteInp && noteInp.value.trim()) || '墙体突出', event && event.currentTarget),
        }
      );
    }
    if (stuSel && canAssign) {
      actions.push({
        label: '仅此座排1人',
        variant: batchTrigger ? 'outline' : 'primary',
        onClick: async () => {
          const hit = sorted.find(p => Number(p.id) === Number(stuSel.value));
          if (!hit) return false;
          return tryAssignToSeat(seat, hit);
        },
      });
    }
    if (batchTrigger && canAssign && selectedStudentIds.size > 0 && selectedCols.size > 0) {
      actions.push({
        label: `⚡ 批量排入已选 ${selectedStudentIds.size} 人到目标列`,
        variant: 'primary',
        onClick: async ({ event }) => batchTrigger.run(event && event.currentTarget),
      });
    }

    openDialog({
      title: `座位操作：${cr.name} · ${fmtSeatTitle(shortSeatText(seat))}`,
      description: targetSchool ? `本列为「${targetSchool}」指定列；可安排学员落座，或直接标记为损坏/无此座位。` : '可为该空座安排学员，或直接标记为损坏不可用 / 墙体无此座位。',
      content: el('div', { class: 'stack-sm' }, ...bodyParts),
      actions,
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
        pill(fmtSeatTitle(shortSeatText(seat)), 'info'),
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
          const cmListF = (Array.isArray(layout.col_meta) && layout.col_meta.length)
            ? layout.col_meta
            : buildFallbackColMeta(cr, layout.seats || [], cr.zones || []);
          const cmByCF = new Map(cmListF.map(cm => [Number(cm.c), cm]));
          const nextSel = el('select', { class: 'select' },
            ...freeSeats.map(fs => {
              const fcs = resolveViewColSchool(fs.c);
              const fcm = cmByCF.get(Number(fs.c));
              const posLabel = fs.seat_no ? fs.seat_no : `${fs.r}排${fcm && fcm.display_col ? fcm.display_col : fs.c}列`;
              return el('option', { value: fs.id }, `${posLabel}（${fcs ? (fcs.school || fcs.name) : '公共列'}）`);
            })
          );
          openDialog({
            title: `换座：${occ.name}（现 ${fmtSeatTitle(shortSeatText(seat))}）`,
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
                  }), { okMsg: (ret) => `${occ.name} 已换至 ${fmtSeatTitle(ret.seat_no)}` });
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
            ...otherSeated.map(os => el('option', { value: os.occupant.student_id }, `${os.occupant.name}（${shortSeatText(os)}${os.zone ? ` · ${os.zone}` : ''}${os.occupant.school ? ` · ${os.occupant.school}` : ''}）`))
          );
          openDialog({
            title: `互换座位：${occ.name}（${fmtSeatTitle(shortSeatText(seat))}）`,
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
          if (!(await askConfirm('取消座位？', `将 ${occ.name} 移出 ${layout.classroom.name} · ${fmtSeatTitle(shortSeatText(seat))}？`, { danger: true }))) return false;
          const r = await runAction(target, () => api('/api/seat/unassign', { student_id: occ.student_id }), { okMsg: '已取消座位' });
          if (r === undefined) return false;
          await loadList(true);
        },
      });
    }

    openDialog({
      title: `座位详情 · ${layout.classroom.name} ${fmtSeatTitle(shortSeatText(seat))}`,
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
    const cmList = (Array.isArray(layout.col_meta) && layout.col_meta.length)
      ? layout.col_meta
      : buildFallbackColMeta(layout.classroom, layout.seats || [], zones || []);
    const cmByC = new Map(cmList.map(cm => [Number(cm.c), cm]));
    for (const z of (zones || [])) {
      const zCls = getColorCls(z.color);
      const dispCols = Array.isArray(z.cols)
        ? z.cols.map(c => {
            const cm = cmByC.get(Number(c));
            return cm && cm.display_col ? cm.display_col : c;
          })
        : [];
      const colStr = dispCols.length
        ? (dispCols.length > 1 && dispCols[dispCols.length - 1] - dispCols[0] === dispCols.length - 1
          ? `（${dispCols[0]}~${dispCols[dispCols.length - 1]}列）`
          : `（${dispCols.join(',')}列）`)
        : '';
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

    const colMetaList = (Array.isArray(layout.col_meta) && layout.col_meta.length === cr.cols)
      ? layout.col_meta
      : buildFallbackColMeta(cr, seats, cr.zones || []);
    const colMetaMap = new Map(colMetaList.map(cm => [Number(cm.c), cm]));
    const nonAisleCols = colMetaList.filter(cm => !cm.is_aisle);

    // 清理已经不在当前教室的选列
    for (const c of [...selectedCols]) {
      const cm = colMetaMap.get(Number(c));
      if (!cm || cm.is_aisle) selectedCols.delete(c);
    }
    // 清理已不再待排的选中学生
    const pendIdSet = new Set((layout.pending_students || []).map(p => Number(p.id)));
    for (const sid of [...selectedStudentIds]) {
      if (!pendIdSet.has(Number(sid))) selectedStudentIds.delete(sid);
    }

    const perspSeg = segControl([
      { value: 'student', label: '讲台在上（学生视角）' },
      { value: 'teacher', label: '讲台在下（老师视角）' },
    ], perspective, (v) => { perspective = v; renderSeatStage(cr); }, 'seg-sm');

    const occInRoom = seats.filter(s => s.status === 'seat' && s.occupant && !s.occupant.masked);

    async function runSeatBatchUnassign(payload, desc, btnEl = null) {
      const r = await runAction(btnEl, () => api('/api/seat/batch-unassign', {
        classroom_id: cr.id,
        ...payload,
      }), {
        okMsg: (ret) => {
          const n = Number(ret && ret.cleared) || 0;
          const sk = Array.isArray(ret && ret.skipped) ? ret.skipped : [];
          if (!n && sk.length) return `未能取消：跳过 ${sk.length} 人（${sk.slice(0, 2).map(x => `${x.name}：${x.reason}`).join('；')}）`;
          if (!n) return `${desc}：当前没有可取消的已排座位`;
          return `${desc}：已取消 ${n} 人座位，学员已退回左侧待排名单${sk.length ? `（跳过 ${sk.length} 人）` : ''}`;
        },
      });
      if (r === undefined) return false;
      sfx('ok');
      await loadList(true);
      return true;
    }

    function openBatchUnassignSeatDialog() {
      const curOcc = seats.filter(s => s.status === 'seat' && s.occupant && !s.occupant.masked);
      if (!curOcc.length) {
        toast('当前教室没有可取消的已排座位', 'warn');
        return;
      }
      const pickedColsArr = [...selectedCols].sort((a, b) => a - b);
      const pickedSet = new Set(pickedColsArr);
      const occInCols = curOcc.filter(s => pickedSet.has(Number(s.c)));
      const schoolCounts = new Map();
      for (const s of curOcc) {
        const key = String(s.occupant.school || '').trim() || '__empty__';
        schoolCounts.set(key, (schoolCounts.get(key) || 0) + 1);
      }
      const schoolEntries = [...schoolCounts.entries()].sort((a, b) => b[1] - a[1]);

      let cancelMode = occInCols.length > 0 ? 'cols' : (schoolEntries.length > 0 ? 'school' : 'all');
      const schoolSel = el('select', { class: 'select select-sm' },
        ...schoolEntries.map(([k, cnt]) => el('option', { value: k }, `${k === '__empty__' ? '未填生源学校' : k}（已排 ${cnt} 人）`))
      );
      const colsTip = el('div', { class: 'notice', 'data-tone': occInCols.length ? 'warn' : 'info' },
        occInCols.length
          ? `将取消当前已选列（${pickedColsArr.map(c => { const cm = colMetaMap.get(Number(c)); return cm ? cm.label : `${c}列`; }).join('、')}）内的 ${occInCols.length} 名已排学员座位。`
          : '当前未勾选包含已排学员的列；可先在座位图列头勾选目标列，或改用下方按学校/全教室清空。'
      );
      const schoolBox = el('div', { class: 'field' }, el('label', {}, '选择要取消座位的生源学校'), schoolSel);
      const allTip = el('div', { class: 'notice', 'data-tone': 'danger' },
        `将清空「${cr.name}」全部 ${curOcc.length} 名在权限范围内的已排座位，所有学员将立即退回左侧待排名单，方便重新分配。`
      );
      const syncModeUi = () => {
        colsTip.hidden = cancelMode !== 'cols';
        schoolBox.hidden = cancelMode !== 'school';
        allTip.hidden = cancelMode !== 'all';
      };
      const modeSeg = segControl([
        { value: 'cols', label: `取消已选列（${occInCols.length}人）` },
        { value: 'school', label: '按学校批量取消' },
        { value: 'all', label: `清空本教室（${curOcc.length}人）` },
      ], cancelMode, (v) => { cancelMode = v; syncModeUi(); }, 'seg-sm');
      syncModeUi();

      openDialog({
        title: `批量取消座位 · ${cr.name}`,
        description: '取消后学员会自动回到左侧「待排座学员」树形名单中，可随时重新排座。',
        content: el('div', { class: 'stack-sm' }, modeSeg, colsTip, schoolBox, allTip),
        actions: [
          { label: '取消', variant: 'outline' },
          {
            label: '确认批量取消座位',
            variant: 'destructive',
            iconName: 'rotate-ccw',
            onClick: async ({ event }) => {
              const target = event && event.currentTarget;
              if (cancelMode === 'cols') {
                if (!occInCols.length) { toast('所选列内没有已排学员', 'warn'); return false; }
                return runSeatBatchUnassign({ cols: pickedColsArr }, '取消已选列座位', target);
              }
              if (cancelMode === 'school') {
                const sch = schoolSel.value;
                if (!sch) { toast('请选择生源学校', 'warn'); return false; }
                return runSeatBatchUnassign({ school: sch }, `取消「${sch === '__empty__' ? '未填生源学校' : sch}」座位`, target);
              }
              const okAll = await askConfirm(
                `清空「${cr.name}」全部座位？`,
                `确认将本教室内全部 ${curOcc.length} 名已排学员取消座位并退回待排队列？`,
                { danger: true, ok: '确认清空' }
              );
              if (!okAll) return false;
              return runSeatBatchUnassign({ clear_all: true }, `清空「${cr.name}」座位`, target);
            },
          },
        ],
      });
    }

    const toolbar = el('div', { class: 'row-between gap-2', style: 'flex-wrap:wrap;align-items:center' },
      el('div', { class: 'row gap-2', style: 'flex-wrap:wrap;align-items:center' },
        el('h2', { class: 'panel-title', style: 'margin:0' }, cr.name),
        cr.class_name ? pill(`绑定班级：${cr.class_name}`, 'info') : null,
        perspSeg
      ),
      el('div', { class: 'row gap-1', style: 'flex-wrap:wrap' },
        canAssign ? btn('高级自动排座', { size: 'sm', variant: 'outline', iconName: 'sparkles', onClick: openAutoSeatDialog }) : null,
        canAssign && occInRoom.length > 0 ? btn(`批量取消座位（${occInRoom.length}）`, {
          size: 'sm', variant: 'destructive-outline', iconName: 'rotate-ccw',
          onClick: openBatchUnassignSeatDialog,
        }) : null,
        canExportSeat ? btn('📥 导出座位表 Excel', {
          size: 'sm', variant: 'outline',
          onClick: (e) => runAction(e && e.currentTarget, () => downloadFile(
            `/api/classroom/export?classroom_id=${encodeURIComponent(cr.id)}`,
            `${cr.name}_座位表.xlsx`
          ), { okMsg: '已开始下载座位表 Excel' }),
        }) : null,
        btn('🖨️ 打印座位图', {
          size: 'sm', variant: 'outline',
          onClick: () => printClassroomSeatChart({ ...cr, col_meta: colMetaList }, seats, perspective, layout.col_schools, colMetaList),
        }),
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
            selectedCols.clear();
            selectedStudentIds.clear();
            syncHash();
            await loadList(true);
          },
        }) : null
      )
    );

    // 教室平面图上方快捷不可用座位标注画笔工具条
    const brushTip = el('span', { class: 'muted-sm' }, '');
    const brushBarCls = () => `seat-brush-bar${quickBrush ? ` is-active is-${quickBrush}` : ''}`;
    const syncBrushTip = () => {
      if (!quickBrushBar) return;
      quickBrushBar.className = brushBarCls();
      if (quickBrush === 'broken') brushTip.textContent = '画笔已开启：连续点击下方空座位格，一键标为「损坏不可用」并自动保存';
      else if (quickBrush === 'wall') brushTip.textContent = '画笔已开启：连续点击下方空座位格，一键标为「墙体/无此座位」并自动保存';
      else if (quickBrush === 'seat') brushTip.textContent = '画笔已开启：点击下方不可用座位格，一键恢复为正常可用座';
      else brushTip.textContent = '提示：可直接点任意座位弹窗标不可用，或切换右侧画笔批量连点标记';
    };
    const quickBrushBar = canManage ? el('div', { class: brushBarCls() },
      el('span', { class: 'seat-brush-label' }, '不可用座位标记画笔：'),
      segControl([
        { value: '', label: '正常排座' },
        { value: 'broken', label: '标损坏不可用', tone: 'danger' },
        { value: 'wall', label: '标墙体/无此座', tone: 'warn' },
        { value: 'seat', label: '恢复可用', tone: 'ok' },
      ], quickBrush, (v) => {
        quickBrush = v;
        syncBrushTip();
        renderGridOnly();
      }, 'seg-sm'),
      brushTip
    ) : null;
    syncBrushTip();

    async function applyQuickBrushToSeat(seat) {
      if (!canManage || !quickBrush) return;
      const nextStatus = quickBrush;
      const nextNote = nextStatus === 'broken' ? '桌椅损坏' : (nextStatus === 'wall' ? '无此座位' : '');
      await updateSingleSeatStatus(seat, nextStatus, nextNote, null);
    }

    // 执行「按报名顺序一条龙分配座位」
    async function runSelectedToCols(btnEl, overrideExtra = {}) {
      const stuIds = [...selectedStudentIds];
      const cols = [...selectedCols].sort((a, b) => a - b);
      if (!stuIds.length) { toast('请先在左侧勾选要排座的学员（可按学校或专业勾选）', 'warn'); return false; }
      if (!cols.length) { toast('请先在座位图列头或操作栏勾选至少 1 个目标列', 'warn'); return false; }
      const colSetCheck = new Set(cols);
      const freeInCols = seats.filter(s => s.status === 'seat' && !s.occupant && colSetCheck.has(Number(s.c))).length;
      if (stuIds.length > freeInCols) {
        sfx('err');
        toast(`选定人数（${stuIds.length}人）多于所选列可用空座数（${freeInCols}座），不能排座，请增选目标列或减少勾选人数`, 'warn', { duration: 4800 });
        return false;
      }
      if (btnEl) {
        if (btnEl.disabled) return false;
        btnEl.disabled = true;
        btnEl.classList.add('is-loading');
      }
      try {
        const effectiveOnlyPaid = overrideExtra.only_paid !== undefined ? !!overrideExtra.only_paid : snakeOnlyPaid;
        const ret = await api('/api/classroom/auto-seat', {
          classroom_id: cr.id,
          mode: 'selected_to_cols',
          student_ids: stuIds,
          cols,
          only_paid: effectiveOnlyPaid,
          ...overrideExtra,
        });
        const assignedN = Number(ret.assigned) || 0;
        const unseatedList = Array.isArray(ret.unseated_students) ? ret.unseated_students : [];
        const skippedUnpaid = Number(ret.skipped_unpaid) || 0;
        const skippedUnpaidList = Array.isArray(ret.skipped_unpaid_students) ? ret.skipped_unpaid_students : [];
        const unpaidNames = skippedUnpaidList.map(u => u.name).filter(Boolean).join('、');

        if (assignedN === 0 && skippedUnpaid > 0 && effectiveOnlyPaid) {
          const desc = `${unpaidNames ? `学员「${unpaidNames}」` : `所选 ${skippedUnpaid} 名学员`}尚未交清费用，当前已勾选「仅排已交费学员」，因此被自动跳过未排入。`;
          if (has('fee.override')) {
            const reasonInp = el('input', { class: 'input', maxlength: 120, placeholder: '如：先预排班级座位，报到当日补交学费' });
            openDialog({
              title: '所选学员含未交清费用，未排入座位',
              description: desc,
              content: el('div', { class: 'field' }, el('label', {}, '如需先预排座位，请填写特批放行原因'), reasonInp),
              actions: [
                { label: '暂不排座', variant: 'outline' },
                {
                  label: '特批放行并立即排座',
                  variant: 'primary',
                  onClick: async ({ event }) => {
                    const reason = reasonInp.value.trim();
                    if (!reason) { toast('请填写特批放行原因', 'warn'); reasonInp.focus(); return false; }
                    return runSelectedToCols(event && event.currentTarget, { only_paid: false, override_fee: true, override_reason: reason });
                  },
                },
              ],
            });
            setTimeout(() => reasonInp.focus(), 30);
          } else {
            toast(`${desc}请先在「财务管理」交费后再排座，或联系校长特批放行。`, 'warn', { duration: 5200 });
          }
          return false;
        }

        if (assignedN > 0) {
          celebrate();
          sfx('ok');
        }
        const parts = [`已按报名顺序一条龙排入 ${assignedN} 人`];
        if (skippedUnpaid > 0) {
          parts.push(`跳过未交费 ${skippedUnpaid} 人${unpaidNames ? `（${unpaidNames}，已保留勾选，取消「仅排已交费」可特批预排）` : ''}`);
        }
        if (unseatedList.length > 0) parts.push(`剩余 ${unseatedList.length} 人空座已满未排入（已保留勾选，请继续勾选下一列接排）`);
        toast(parts.join('；'), assignedN > 0 ? 'ok' : 'warn', { duration: 5400 });

        selectedStudentIds.clear();
        for (const u of unseatedList) {
          if (u && u.student_id) selectedStudentIds.add(Number(u.student_id));
        }
        for (const u of skippedUnpaidList) {
          if (u && u.student_id) selectedStudentIds.add(Number(u.student_id));
        }
        if (!skippedUnpaidList.length && !unseatedList.length) selectedCols.clear();
        await loadList(true);
        return true;
      } catch (err) {
        const msg = (err && err.message) || '一条龙排座失败';
        const effectiveOnlyPaid = overrideExtra.only_paid !== undefined ? !!overrideExtra.only_paid : snakeOnlyPaid;
        if (!overrideExtra.override_fee && !effectiveOnlyPaid && /缴费门禁|未缴|交费/.test(msg)) {
          if (has('fee.override')) {
            const reasonInp = el('input', { class: 'input', maxlength: 120, placeholder: '请填写特批原因（必填）' });
            openDialog({
              title: '缴费门禁提醒（一条龙排座）',
              description: `${msg}；可勾选「仅排已交费学员」，或由具权限者填因特批放行。`,
              content: el('div', { class: 'field' }, el('label', {}, '特批放行原因（必填）'), reasonInp),
              actions: [
                { label: '取消', variant: 'outline' },
                {
                  label: '特批放行并排座',
                  variant: 'primary',
                  onClick: async ({ event }) => {
                    const reason = reasonInp.value.trim();
                    if (!reason) { toast('请填写特批原因', 'warn'); reasonInp.focus(); return false; }
                    return runSelectedToCols(event && event.currentTarget, { only_paid: false, override_fee: true, override_reason: reason });
                  },
                },
              ],
            });
            setTimeout(() => reasonInp.focus(), 30);
          } else {
            toast(msg, 'warn', { duration: 4500 });
          }
          return false;
        }
        toast(msg, 'err');
        return false;
      } finally {
        if (btnEl) {
          btnEl.disabled = false;
          btnEl.classList.remove('is-loading');
        }
      }
    }

    // 「指定列 + 按报名顺序一条龙排座」操作栏（顶部汇总 + 左侧即时按钮 + 底部吸底常驻确认栏）
    const snakeBarHost = el('div');
    const pActionHost = el('div');
    const actionDockHost = el('div', { class: 'seat-action-dock', hidden: true });
    const renderSnakeBar = () => {
      const allPending = layout.pending_students || [];
      const selStuCount = selectedStudentIds.size;
      const selUnpaidCount = allPending.filter(p => selectedStudentIds.has(Number(p.id)) && p.fee_ok === false).length;
      const pickedColsSorted = [...selectedCols].sort((a, b) => a - b);
      const pickedLabels = pickedColsSorted.map(c => {
        const cm = colMetaMap.get(Number(c));
        return cm ? cm.label : `${c}列`;
      });
      const pickedColSet = new Set(pickedColsSorted);
      const freeInPicked = seats.filter(s => s.status === 'seat' && !s.occupant && pickedColSet.has(Number(s.c))).length;
      const occInPicked = seats.filter(s => s.status === 'seat' && s.occupant && !s.occupant.masked && pickedColSet.has(Number(s.c))).length;
      const seatShortfall = pickedColsSorted.length > 0 && selStuCount > 0 ? Math.max(0, selStuCount - freeInPicked) : 0;
      const seatsInsufficient = seatShortfall > 0;
      const readyToAssign = selStuCount > 0 && pickedColsSorted.length > 0 && !seatsInsufficient;

      const onlyPaidChk = el('input', {
        type: 'checkbox',
        checked: snakeOnlyPaid,
        onchange: () => { snakeOnlyPaid = onlyPaidChk.checked; renderSnakeBar(); },
      });

      const makeColChips = () => nonAisleCols.map(cm => {
        const isPicked = selectedCols.has(cm.c);
        const freeN = seats.filter(s => s.status === 'seat' && !s.occupant && Number(s.c) === Number(cm.c)).length;
        const occN = seats.filter(s => s.status === 'seat' && s.occupant && !s.occupant.masked && Number(s.c) === Number(cm.c)).length;
        const zCls = cm.zone_name ? getZoneCls(cm.zone_name, cr.zones) : '';
        return el('button', {
          type: 'button',
          class: ['qp-btn', isPicked ? 'is-active' : '', zCls].filter(Boolean).join(' '),
          style: 'padding:2px 8px;font-size:12px',
          title: `${cm.label}（空座 ${freeN}，已排 ${occN}）`,
          onclick: () => {
            if (selectedCols.has(cm.c)) selectedCols.delete(cm.c);
            else selectedCols.add(cm.c);
            renderSnakeBar();
            renderGridOnly();
          },
        }, `${isPicked ? '☑ ' : ''}${cm.label}(空${freeN})`);
      });
      const quickColBtns = makeColChips();

      const cancelPickedColsBtn = (canAssign && occInPicked > 0) ? () => btn(`取消所选列座位（${occInPicked}人）`, {
        size: 'sm',
        variant: 'destructive-outline',
        iconName: 'rotate-ccw',
        onClick: async (e) => {
          const target = e && e.currentTarget;
          if (!(await askConfirm(
            '批量取消所选列座位？',
            `将取消 ${pickedLabels.join('、')} 中全部 ${occInPicked} 名已排学员的座位，并退回左侧待排名单？`,
            { danger: true, ok: '确认取消座位' }
          ))) return;
          await runSeatBatchUnassign({ cols: pickedColsSorted }, `取消 ${pickedLabels.join('、')} 座位`, target);
        },
      }) : null;

      const barChildren = [
        el('div', { class: 'row-between gap-2', style: 'flex-wrap:wrap;align-items:center' },
          el('div', { class: 'row gap-2', style: 'flex-wrap:wrap;align-items:center' },
            el('span', { class: 'num', style: 'font-weight:600;font-size:var(--text-sm)' }, `已选待排学员 `, el('strong', { style: 'color:var(--primary)' }, String(selStuCount)), ` 人`),
            selUnpaidCount > 0 ? pill(`含 ${selUnpaidCount} 人未交清费用`, 'warn') : null,
            el('span', { class: 'muted-sm num' }, pickedLabels.length
              ? `已指定列：${pickedLabels.join('、')}（空座 ${freeInPicked} / 已排 ${occInPicked}）`
              : (selStuCount === 1 ? '可直接点右侧任意空座落座，或点下方胶囊/列头选目标列' : '尚未指定目标列（请点下方胶囊或右侧列头勾选）')),
            seatsInsufficient ? pill(`空座不足：差 ${seatShortfall} 座，不能排座`, 'danger') : null
          ),
          el('div', { class: 'row gap-2', style: 'flex-wrap:wrap;align-items:center' },
            el('label', { class: 'check-label', style: 'font-size:12.5px' }, onlyPaidChk, '仅排已交费学员'),
            selectedCols.size ? btn('清空选列', { size: 'sm', variant: 'ghost', onClick: () => { selectedCols.clear(); renderSnakeBar(); renderGridOnly(); } }) : null,
            selectedStudentIds.size ? btn('清空选人', { size: 'sm', variant: 'ghost', onClick: () => { selectedStudentIds.clear(); renderPendingList(); renderSnakeBar(); renderGridOnly(); } }) : null,
            cancelPickedColsBtn ? cancelPickedColsBtn() : null,
            canAssign ? btn(seatsInsufficient ? `空座不足（差 ${seatShortfall} 座）` : '⚡ 按报名顺序一条龙分配座位', {
              size: 'sm',
              variant: 'primary',
              disabled: !readyToAssign,
              title: seatsInsufficient ? `选定人数（${selStuCount}人）多于所选列可用空座数（${freeInPicked}座），不能排座` : '',
              onClick: (e) => runSelectedToCols(e && e.currentTarget),
            }) : null
          )
        ),
        quickColBtns.length ? el('div', { class: 'row gap-1', style: 'flex-wrap:wrap;align-items:center' },
          el('span', { class: 'muted-sm' }, '快捷选列：'),
          ...quickColBtns
        ) : null,
        el('div', { class: 'muted-sm', style: 'font-size:12px' }, '按报名时间先后顺序，在所选列内从第 1 排往后横向逐排一条龙依次接排（勾选1人也可直接点右侧任意空座落座；选中已有学员的列可一键批量取消重排）'),
      ].filter(Boolean);

      snakeBarHost.replaceChildren(el('div', { class: 'seat-snake-bar stack-sm' }, ...barChildren));

      // 左侧待排栏内嵌快捷确认条（滚动到网格中部时紧贴学校列表即可一键确认）
      if (canAssign && selStuCount > 0) {
        pActionHost.replaceChildren(el('div', { class: 'seat-left-action' },
          el('div', { class: 'row-between gap-1', style: 'flex-wrap:wrap;align-items:center' },
            el('span', { class: 'num fs-xs', style: 'font-weight:600' },
              `已选 ${selStuCount} 人${selUnpaidCount > 0 ? `（含${selUnpaidCount}未缴）` : ''}`
            ),
            el('span', { class: 'muted-sm num', style: 'font-size:12px' },
              pickedLabels.length ? `→ ${pickedLabels.join('、')}` : (selStuCount === 1 ? '点右侧空座直排 / 选列' : '请选目标列')
            )
          ),
          btn(
            seatsInsufficient
              ? `空座不足（选 ${selStuCount} 人 > 空 ${freeInPicked} 座，不能排座）`
              : (readyToAssign
                  ? `⚡ 确认分配座位（${selStuCount}人 → ${pickedLabels.join('、')}）`
                  : (selStuCount === 1 ? '点右侧空座直接落座，或点底部快捷选列' : '请点右侧列头或底部快捷选列')),
            {
              size: 'sm',
              variant: 'primary',
              className: 'w-full',
              disabled: !readyToAssign,
              onClick: (e) => runSelectedToCols(e && e.currentTarget),
            }
          )
        ));
      } else {
        pActionHost.replaceChildren();
      }

      // 底部吸底常驻确认条（内嵌快捷选列胶囊 + 批量取消选列，滚屏无需上下找列头）
      if (canAssign && (selStuCount > 0 || pickedColsSorted.length > 0)) {
        const dockOnlyPaidChk = el('input', {
          type: 'checkbox',
          checked: snakeOnlyPaid,
          onchange: () => { snakeOnlyPaid = dockOnlyPaidChk.checked; renderSnakeBar(); },
        });
        const dockColBtns = makeColChips();
        actionDockHost.hidden = false;
        actionDockHost.replaceChildren(
          el('div', { class: 'seat-dock-main' },
            el('div', { class: 'row gap-2', style: 'flex-wrap:wrap;align-items:center' },
              el('strong', { class: 'num' }, selStuCount > 0 ? `已勾选 ${selStuCount} 人` : '尚未勾选左侧学员'),
              selUnpaidCount > 0 ? pill(`含 ${selUnpaidCount} 人未交清`, 'warn') : null,
              el('span', { class: 'muted-sm' }, '→'),
              el('strong', { class: 'num' }, pickedLabels.length
                ? `目标列：${pickedLabels.join('、')}（空 ${freeInPicked} 座${occInPicked ? ` / 已排 ${occInPicked}` : ''}）`
                : (selStuCount === 1 ? '点下方选列，或直接点右侧空座' : '请点下方目标列胶囊')),
              seatsInsufficient ? pill(`空座不足（差 ${seatShortfall} 座）`, 'danger') : null
            ),
            el('div', { class: 'row gap-2', style: 'flex-wrap:wrap;align-items:center' },
              el('label', { class: 'check-label', style: 'font-size:12.5px;color:inherit' }, dockOnlyPaidChk, '仅排已交费'),
              cancelPickedColsBtn ? cancelPickedColsBtn() : null,
              btn('清空', {
                size: 'sm', variant: 'ghost',
                onClick: () => { selectedStudentIds.clear(); selectedCols.clear(); renderPendingList(); renderSnakeBar(); renderGridOnly(); },
              }),
              btn(
                seatsInsufficient
                  ? `空座不足（差 ${seatShortfall} 座，不能排座）`
                  : (readyToAssign ? `⚡ 确认分配座位（${selStuCount}人）` : '请先点下方目标列'),
                {
                  size: 'sm',
                  variant: 'primary',
                  disabled: !readyToAssign,
                  onClick: (e) => runSelectedToCols(e && e.currentTarget),
                }
              )
            )
          ),
          dockColBtns.length ? el('div', { class: 'seat-dock-cols' },
            el('span', { class: 'muted-sm', style: 'font-size:12px;font-weight:600' }, '目标列快选：'),
            ...dockColBtns
          ) : null
        );
      } else {
        actionDockHost.hidden = true;
        actionDockHost.replaceChildren();
      }
    };

    // 左侧待排座学员面板：生源学校 → 报考专业人数 → 学员名单三层树形勾选
    const pSearch = el('input', { type: 'search', class: 'input input-sm', value: pendingKw, placeholder: '搜学校 / 报考专业 / 姓名 / 手机…', style: 'width:100%' });
    const pListHost = el('div', { class: 'seat-pending-tree' });
    const pNoticeHost = el('div');

    const renderPendingList = () => {
      const allPending = layout.pending_students || [];
      if (pickedPending && !allPending.some(p => Number(p.id) === Number(pickedPending.id))) {
        pickedPending = null;
      }
      if (pickedPending) {
        pNoticeHost.replaceChildren(el('div', { class: 'notice', 'data-tone': 'info', style: 'padding:6px 10px;font-size:12px' },
          el('span', {}, '单人落座模式：已选 ', el('strong', {}, pickedPending.name), pickedPending.school ? `（${pickedPending.school}）` : '', '，点右侧空座即可落座'),
          btn('取消', { size: 'sm', variant: 'ghost', onClick: () => { pickedPending = null; renderPendingList(); renderGridOnly(); } })
        ));
      } else {
        pNoticeHost.replaceChildren();
      }
      const filtered = allPending.filter(p => matchKw(pendingKw, p.name, p.phone, p.school, p.major, p.class_name, p.source_class, p.report_no));
      if (!filtered.length) {
        pListHost.replaceChildren(el('p', { class: 'muted', style: 'text-align:center;padding:18px 0' }, allPending.length ? '无匹配待排座学员' : '当前范围学员均已排座'));
        return;
      }

      // 按 生源学校 → 报考专业 分组并按人数降序
      const schoolMap = new Map();
      for (const p of filtered) {
        const sch = String(p.school || '').trim() || '未填生源学校';
        const maj = String(p.major || '').trim() || '未填报考专业';
        if (!schoolMap.has(sch)) schoolMap.set(sch, { school: sch, students: [], majorMap: new Map() });
        const sNode = schoolMap.get(sch);
        sNode.students.push(p);
        if (!sNode.majorMap.has(maj)) sNode.majorMap.set(maj, { major: maj, students: [] });
        sNode.majorMap.get(maj).students.push(p);
      }
      const schoolGroups = [...schoolMap.values()].sort((a, b) => {
        if ((a.school === '未填生源学校') !== (b.school === '未填生源学校')) return a.school === '未填生源学校' ? 1 : -1;
        if (b.students.length !== a.students.length) return b.students.length - a.students.length;
        return a.school.localeCompare(b.school, 'zh-CN');
      });

      const treeNodes = schoolGroups.map(sg => {
        const sIds = sg.students.map(x => Number(x.id));
        const sSelCnt = sIds.filter(id => selectedStudentIds.has(id)).length;
        const sAll = sSelCnt > 0 && sSelCnt === sIds.length;
        const sPart = sSelCnt > 0 && sSelCnt < sIds.length;
        const isSchOpen = expandedSchools.has(sg.school) || Boolean(pendingKw.trim());

        const schChk = el('input', {
          type: 'checkbox',
          class: 'assign-node-chk',
          checked: sAll,
          'aria-label': `全选 ${sg.school}`,
          onclick: (e) => {
            e.stopPropagation();
            if (sAll) sIds.forEach(id => selectedStudentIds.delete(id));
            else sIds.forEach(id => selectedStudentIds.add(id));
            renderPendingList();
            renderSnakeBar();
            renderGridOnly();
          },
        });
        schChk.indeterminate = sPart;

        const majorGroups = [...sg.majorMap.values()].sort((a, b) => {
          if (b.students.length !== a.students.length) return b.students.length - a.students.length;
          return a.major.localeCompare(b.major, 'zh-CN');
        });

        const majorListNode = isSchOpen ? el('div', { class: 'seat-major-list' }, ...majorGroups.map(mg => {
          const mKey = `${sg.school}\x00${mg.major}`;
          const mIds = mg.students.map(x => Number(x.id));
          const mSelCnt = mIds.filter(id => selectedStudentIds.has(id)).length;
          const mAll = mSelCnt > 0 && mSelCnt === mIds.length;
          const mPart = mSelCnt > 0 && mSelCnt < mIds.length;
          const isMajOpen = expandedMajors.has(mKey) || Boolean(pendingKw.trim());

          const majChk = el('input', {
            type: 'checkbox',
            class: 'assign-node-chk',
            checked: mAll,
            'aria-label': `全选 ${sg.school} ${mg.major}`,
            onclick: (e) => {
              e.stopPropagation();
              if (mAll) mIds.forEach(id => selectedStudentIds.delete(id));
              else mIds.forEach(id => selectedStudentIds.add(id));
              renderPendingList();
              renderSnakeBar();
              renderGridOnly();
            },
          });
          majChk.indeterminate = mPart;

          const stuNodes = isMajOpen ? el('div', { class: 'stack-sm', style: 'gap:4px;padding:4px 0 4px 18px' }, ...mg.students.map(p => {
            const sid = Number(p.id);
            const checked = selectedStudentIds.has(sid);
            const isSingle = pickedPending && Number(pickedPending.id) === sid;
            return el('div', {
              class: ['row-between gap-1', isSingle ? 'pend-item is-picked' : ''].filter(Boolean).join(' '),
              style: 'align-items:center;padding:4px 6px;border-radius:var(--radius-sm);font-size:12.5px',
            },
              el('label', { class: 'row gap-1', style: 'align-items:center;cursor:pointer;min-width:0;flex:1' },
                el('input', {
                  type: 'checkbox',
                  class: 'assign-node-chk',
                  checked,
                  onchange: () => {
                    if (selectedStudentIds.has(sid)) selectedStudentIds.delete(sid);
                    else selectedStudentIds.add(sid);
                    renderPendingList();
                    renderSnakeBar();
                    renderGridOnly();
                  },
                }),
                el('span', { class: 'seat-order-badge num' }, `#${p.rank || '—'}`),
                el('strong', { style: 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, p.name),
                p.fee_ok === false ? pill('未缴', 'warn') : null
              ),
              canAssign ? btn(isSingle ? '已点' : '单排', {
                size: 'sm',
                variant: isSingle ? 'primary' : 'ghost',
                onClick: () => {
                  pickedPending = isSingle ? null : p;
                  renderPendingList();
                  renderGridOnly();
                },
              }) : null
            );
          })) : null;

          return el('div', { class: 'stack-sm', style: 'gap:2px' },
            el('div', {
              class: 'assign-node-head',
              style: 'cursor:pointer',
              onclick: () => {
                if (expandedMajors.has(mKey)) expandedMajors.delete(mKey);
                else expandedMajors.add(mKey);
                renderPendingList();
              },
            },
              majChk,
              el('span', { class: 'assign-node-chevron' }, isMajOpen ? '▾' : '▸'),
              el('span', { class: 'assign-node-title' }, mg.major),
              el('span', { class: 'assign-node-count num' }, mSelCnt > 0 ? `已选 ${mSelCnt}/${mg.students.length}人` : `${mg.students.length}人`)
            ),
            stuNodes
          );
        })) : null;

        const sUnpaidCnt = sg.students.filter(x => x.fee_ok === false).length;
        return el('div', { class: 'assign-tree-lv1' },
          el('div', {
            class: 'assign-node-head',
            style: 'cursor:pointer',
            onclick: () => {
              if (expandedSchools.has(sg.school)) expandedSchools.delete(sg.school);
              else expandedSchools.add(sg.school);
              renderPendingList();
            },
          },
            schChk,
            el('span', { class: 'assign-node-chevron' }, isSchOpen ? '▾' : '▸'),
            el('span', { class: 'assign-node-title' }, sg.school),
            sUnpaidCnt > 0 ? pill(`含${sUnpaidCnt}未缴`, 'warn') : null,
            el('span', { class: 'assign-node-count num' }, sSelCnt > 0 ? `已选 ${sSelCnt}/${sg.students.length}人` : `${sg.students.length}人`)
          ),
          majorListNode
        );
      });

      pListHost.replaceChildren(...treeNodes);
    };

    const scopeSeg = cr.class_id ? segControl([
      { value: '0', label: '仅本班' },
      { value: '1', label: '全校区未排' },
    ], String(allCampusFlag), async (v) => {
      allCampusFlag = Number(v);
      selectedStudentIds.clear();
      await loadLayout(false);
    }, 'seg-sm') : null;

    pSearch.addEventListener('input', () => { pendingKw = pSearch.value; renderPendingList(); });

    // 右侧教室网格（顶部分区带 + 逻辑列号勾选头 + 目标列高亮）
    const gridHost = el('div', { class: 'seat-canvas-wrap' });
    const renderGridOnly = () => {
      const cells = [];

      // 计算沿 colsArr 排列的分区连续段
      const buildZoneRuns = () => {
        const runs = [];
        for (const c of colsArr) {
          const cm = colMetaMap.get(Number(c)) || { c, is_aisle: false, zone_name: '', display_col: c, label: `${c}列` };
          const key = cm.is_aisle ? '__aisle__' : (cm.zone_name || '__public__');
          const last = runs[runs.length - 1];
          if (last && last.key === key) {
            last.cols.push(c);
          } else {
            runs.push({ key, isAisle: !!cm.is_aisle, zoneName: cm.zone_name || '', cols: [c] });
          }
        }
        return runs;
      };

      const appendZoneBandRow = () => {
        const runs = buildZoneRuns();
        const hasNamedZones = runs.some(rn => rn.zoneName || rn.isAisle);
        if (!hasNamedZones) return;
        cells.push(el('div', { class: 'seat-row-label muted-sm', style: 'font-size:10px' }, '分区'));
        for (const rn of runs) {
          if (rn.isAisle) {
            cells.push(el('div', {
              class: 'seat-zone-band is-aisle',
              style: `grid-column:span ${rn.cols.length}`,
            }, '过道'));
          } else {
            const allPicked = rn.cols.every(col => selectedCols.has(col));
            const somePicked = rn.cols.some(col => selectedCols.has(col));
            const zCls = rn.zoneName ? getZoneCls(rn.zoneName, cr.zones) : '';
            const label = rn.zoneName || '公共区';
            cells.push(el('button', {
              type: 'button',
              class: ['seat-zone-band', zCls, allPicked ? 'is-picked' : ''].filter(Boolean).join(' '),
              style: `grid-column:span ${rn.cols.length}`,
              title: `点击一键${allPicked ? '取消选中' : '全选'}「${label}」的 ${rn.cols.length} 列`,
              onclick: () => {
                if (allPicked) rn.cols.forEach(col => selectedCols.delete(col));
                else rn.cols.forEach(col => selectedCols.add(col));
                renderSnakeBar();
                renderGridOnly();
              },
            }, `${allPicked ? '☑ ' : (somePicked ? '◐ ' : '')}${label}`));
          }
        }
      };

      const appendColHeadRow = () => {
        cells.push(el('div', { class: 'seat-row-label muted-sm', style: 'font-size:10px' }, '列'));
        for (const c of colsArr) {
          const cm = colMetaMap.get(Number(c)) || { c, is_aisle: false, zone_name: '', display_col: c, label: `${c}列` };
          if (cm.is_aisle) {
            cells.push(el('div', { class: 'seat-col-head is-aisle', title: '过道列' },
              el('div', { class: 'muted-sm', style: 'font-size:10px' }, '过道')
            ));
            continue;
          }
          const isPicked = selectedCols.has(c);
          const cs = resolveViewColSchool(c);
          const zCls = cm.zone_name ? getZoneCls(cm.zone_name, cr.zones) : (cs ? getColorCls(cs.color) : '');
          const freeN = seats.filter(s => s.status === 'seat' && !s.occupant && Number(s.c) === Number(c)).length;
          const titleTxt = `${cm.label}（空座 ${freeN} 个，点击${isPicked ? '取消指定' : '指定为排座目标列'}）`;
          cells.push(el('button', {
            type: 'button',
            class: ['seat-col-check', zCls, isPicked ? 'is-picked' : ''].filter(Boolean).join(' '),
            title: titleTxt,
            onclick: () => {
              if (selectedCols.has(c)) selectedCols.delete(c);
              else selectedCols.add(c);
              renderSnakeBar();
              renderGridOnly();
            },
          },
            el('span', { class: 'num', style: 'font-weight:700;font-size:11px;line-height:1.1' }, `${isPicked ? '☑' : '☐'} ${cm.display_col}列`),
            el('span', { style: 'font-size:10px;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, `空${freeN}`)
          ));
        }
      };

      if (perspective === 'student') {
        appendZoneBandRow();
        appendColHeadRow();
      }

      for (const r of rowsArr) {
        cells.push(el('div', { class: 'seat-row-label num' }, `${r}排`));
        for (const c of colsArr) {
          const seat = byKey.get(getSeatKey(r, c)) || { r, c, status: 'aisle', zone: '', seat_no: '', note: '', occupant: null };
          const cm = colMetaMap.get(Number(c));
          const colLabel = cm && !cm.is_aisle ? cm.label : `${c}列`;
          const inPickedCol = selectedCols.has(c);
          const zCls = getZoneCls(seat.zone || (cm && cm.zone_name), cr.zones);

          if (seat.status === 'aisle') {
            cells.push(el('div', { class: 'seat-cell is-aisle', 'aria-hidden': 'true' }));
          } else if (seat.status === 'broken') {
            cells.push(el(canManage ? 'button' : 'div', {
              type: canManage ? 'button' : undefined,
              class: 'seat-cell is-broken',
              title: `损坏不可用${seat.note ? `：${seat.note}` : ''}${quickBrush ? '（点击应用画笔）' : (canManage ? '（点击可恢复可用或改备注）' : '')}`,
              onclick: canManage ? () => (quickBrush ? applyQuickBrushToSeat(seat) : openUnusableSeatDialog(seat)) : undefined,
            },
              el('span', { style: 'font-weight:600;font-size:11px' }, '不可用'),
              seat.note ? el('span', { class: 'muted-sm', style: 'font-size:10px;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, seat.note.slice(0, 4)) : null
            ));
          } else if (seat.status === 'wall') {
            cells.push(el(canManage ? 'button' : 'div', {
              type: canManage ? 'button' : undefined,
              class: 'seat-cell is-wall',
              title: `无此座位${seat.note ? `：${seat.note}` : ''}${quickBrush ? '（点击应用画笔）' : (canManage ? '（点击可恢复可用或改备注）' : '')}`,
              onclick: canManage ? () => (quickBrush ? applyQuickBrushToSeat(seat) : openUnusableSeatDialog(seat)) : undefined,
            },
              el('span', { style: 'font-weight:600;font-size:11px' }, seat.note ? seat.note.slice(0, 4) : '无此座')
            ));
          } else if (seat.status === 'disabled') {
            cells.push(el(canManage ? 'button' : 'div', {
              type: canManage ? 'button' : undefined,
              class: 'seat-cell is-disabled',
              title: `不可用${seat.note ? `：${seat.note}` : ''}${canManage ? '（点击可恢复可用）' : ''}`,
              onclick: canManage ? () => (quickBrush ? applyQuickBrushToSeat(seat) : openUnusableSeatDialog(seat)) : undefined,
            }, el('span', { class: 'muted-sm', style: 'font-size:11px' }, seat.note ? seat.note.slice(0, 3) : '禁用')));
          } else if (seat.occupant) {
            const occ = seat.occupant;
            if (occ.masked) {
              cells.push(el('button', {
                type: 'button',
                class: ['seat-cell is-used', zCls].filter(Boolean).join(' '),
                style: 'opacity:.72;cursor:not-allowed',
                title: `${shortSeatText(seat)} · 已占（数据范围外学员，无权操作）`,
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
              title: `${r}排${colLabel} · ${shortSeatText(seat)} · ${occ.name}${occ.school ? `（${occ.school}）` : ''}`,
              onclick: () => {
                if (quickBrush) { applyQuickBrushToSeat(seat); return; }
                highlightOccSid = occ.student_id;
                openSeatDetailDialog(seat);
              },
            },
              el('span', { class: 'muted-sm num', style: 'font-size:10.5px;line-height:1.1' }, shortSeatText(seat)),
              el('span', { style: 'font-weight:600;font-size:12px;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, occ.name)
            ));
          } else {
            const singleCheckedStu = (!pickedPending && selectedStudentIds.size === 1 && selectedCols.size === 0)
              ? (layout.pending_students || []).find(p => Number(p.id) === Number([...selectedStudentIds][0])) || null
              : null;
            const activeSingle = pickedPending || singleCheckedStu;
            const colSch = resolveViewColSchool(c);
            const matchPicked = activeSingle && colSch && String(activeSingle.school || '').trim() === String(colSch.school || colSch.name || '').trim();
            const isHl = !!(activeSingle && canAssign && (!colSch || matchPicked));
            cells.push(el('button', {
              type: 'button',
              class: ['seat-cell is-free', zCls, isHl ? 'is-highlight' : '', inPickedCol ? 'in-picked-col' : ''].filter(Boolean).join(' '),
              title: activeSingle
                ? `${r}排${colLabel} · ${shortSeatText(seat)} 空座（点击直接将「${activeSingle.name}」落座）`
                : `${r}排${colLabel} · ${shortSeatText(seat)} 空座${inPickedCol ? '（已选为目标列）' : ''}`,
              onclick: async () => {
                if (quickBrush) { await applyQuickBrushToSeat(seat); return; }
                if (!canAssign && !canManage) { toast('当前为只读查看权限', 'warn'); return; }
                if (activeSingle && canAssign) {
                  await tryAssignToSeat(seat, activeSingle);
                } else {
                  const batchInfo = (inPickedCol && canAssign && selectedStudentIds.size > 0 && selectedCols.size > 0)
                    ? {
                        colLabels: [...selectedCols].sort((a, b) => a - b).map(colN => {
                          const m = colMetaMap.get(Number(colN));
                          return m ? m.label : `${colN}列`;
                        }).join('、'),
                        run: (btnEl) => runSelectedToCols(btnEl),
                      }
                    : null;
                  openSeatAssignDialog(seat, batchInfo);
                }
              },
            },
              el('span', { class: 'muted-sm num', style: 'font-size:11px;line-height:1.1' }, shortSeatText(seat)),
              el('span', { class: 'muted-sm', style: 'font-size:10.5px' }, inPickedCol ? '目标' : (seat.zone ? seat.zone.slice(0, 3) : '空'))
            ));
          }
        }
      }

      if (perspective === 'teacher') {
        appendColHeadRow();
        appendZoneBandRow();
      }

      gridHost.replaceChildren(el('div', { class: 'seat-grid', style: `--seat-cols:${cr.cols}` }, ...cells));
    };

    const stageBar = el('div', { class: 'seat-stage' }, perspective === 'teacher' ? '【 讲 台 】（老师讲台视角）' : '【 讲 台 】');
    renderPendingList();
    renderSnakeBar();
    renderGridOnly();

    const headerPanelNodes = [toolbar, quickBrushBar, buildLegend(cr.zones, layout.stats)].filter(Boolean);
    const rightPanelNodes = [];
    if (perspective === 'student') rightPanelNodes.push(stageBar);
    rightPanelNodes.push(gridHost);
    if (perspective === 'teacher') rightPanelNodes.push(stageBar);

    const leftHeadNodes = [
      el('h3', { class: 'panel-title', style: 'margin:0;font-size:var(--text-sm)' }, `待排座学员（${(layout.pending_students || []).length}）`),
    ];
    if (scopeSeg) leftHeadNodes.push(scopeSeg);

    stageHost.replaceChildren(
      el('section', { class: 'panel stack-sm' }, ...headerPanelNodes),
      snakeBarHost,
      el('div', { class: 'classroom-shell' },
        el('section', { class: 'panel stack-sm' },
          el('div', { class: 'row-between', style: 'align-items:center' }, ...leftHeadNodes),
          pSearch,
          pNoticeHost,
          pActionHost,
          pListHost
        ),
        el('section', { class: 'panel stack-sm classroom-seat-stage' }, ...rightPanelNodes)
      ),
      actionDockHost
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
          const cmEditMap = new Map(buildFallbackColMeta(cr, [...draftMap.values()], draftZones).map(cm => [Number(cm.c), cm]));
          const dispZoneCols = z && z.cols && z.cols.length
            ? z.cols.map(c => { const cm = cmEditMap.get(Number(c)); return cm && cm.display_col ? cm.display_col : c; })
            : [];
          const colTxt = dispZoneCols.length ? `${dispZoneCols.join(',')}列 · ` : '';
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
            title: dispZoneCols.length ? `已指定：${dispZoneCols.join(',')}列（选中后点击网格顶部列头切换）` : '选中后点击网格顶部列头将整列指定给该学校',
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
        col_meta: [],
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
        col_meta: Array.isArray(r.col_meta) ? r.col_meta : [],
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
          ...freeRooms.map(r => el('option', { value: String(r.id) }, `${r.name}${r.campus ? `（${r.campus}）` : ''} · ${r.rows}排×${getEffectiveSeatCols(r)}列`))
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
    pageHeader(
      inCampusHubCr ? '教室管理' : (inClassHubCr ? '指排座位' : '教室排座管理'),
      inCampusHubCr
        ? '维护教室多分区与过道布局、标记坏座与墙体无座；按班级集中排座请前往「班级管理 → 指排座位」'
        : '由老师按学校/专业勾选学员并指定目标列，按报名先后顺序从前往后一条龙排座，支持标记坏座与墙体无座',
      [
        modeSeg,
        canManage ? btn('新建教室', { iconName: 'plus', onClick: () => openClassroomModal(null) }) : null,
        btn('刷新', { variant: 'outline', iconName: 'refresh', onClick: () => loadList(false) }),
      ].filter(Boolean)
    ),
    el('div', { class: 'stack' }, campusBarHost, targetClassHost, stripHost, stageHost)
  );
  await loadList(false);
}
