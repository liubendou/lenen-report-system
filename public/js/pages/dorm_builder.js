// 宿舍建楼与单间维护弹窗（从 dorm.js 拆出，v4.0 支持楼层分男女、专属/混合宿舍与自定义床铺名）
import { api, getCampusItems, getClassItems, invalidateMetaCache } from '../api.js';
import {
  el, btn, openDialog, toast, segControl, classCombo, runAction,
} from '../ui.js';
import { celebrate } from '../fx.js';
import {
  parseLodgingStandardsFE,
  getRoomTypePresetsFE,
  getStayDaysPresetsFE,
  inferBedsFromRoomTypeFE,
} from '../lodging_standards.js';

const QUICK_REASONS = ['厕所', '水房', '杂物间', '宿管室', '维修中'];
const BUILDER_REASONS = ['厕所', '水房', '杂物间', '宿管室', '维修中', '不可用'];

function buildStayDaysSelect(selectedVal, standards, compact = false) {
  const days = getStayDaysPresetsFE(standards);
  const cur = Number(selectedVal) || 0;
  if (cur > 0 && !days.includes(cur)) days.push(cur);
  days.sort((a, b) => a - b);
  return el('select', { class: compact ? 'select input-sm' : 'select', 'aria-label': '住期限定' },
    el('option', { value: '0', selected: cur === 0 }, '不限住期（自动随首住学员，推荐）'),
    ...days.map(d => el('option', { value: String(d), selected: cur === d }, `仅限 ${d} 天（固定住期）`))
  );
}

function defaultRoomTypeForBeds(beds) {
  const n = Math.max(1, Math.min(20, Math.trunc(Number(beds) || 4)));
  return `${n}人间`;
}

export function makeBedNames(beds, template = 'default') {
  const n = Math.max(1, Math.min(20, Math.trunc(Number(beds) || 4)));
  if (template === 'alt_bunk') {
    return Array.from({ length: n }, (_, i) => `${i + 1}${i % 2 === 0 ? '上' : '下'}`);
  }
  if (template === 'bunk') {
    return Array.from({ length: n }, (_, i) => `${Math.floor(i / 2) + 1}${i % 2 === 0 ? '上' : '下'}`);
  }
  return Array.from({ length: n }, (_, i) => `${i + 1}号床`);
}

function isDefaultBedNames(arr) {
  if (!Array.isArray(arr) || !arr.length) return true;
  return arr.every((nm, i) => String(nm || '').trim() === `${i + 1}号床`);
}

function parseBedNamesInput(raw) {
  return String(raw || '')
    .split(/[,，、\s]+/)
    .map(x => x.trim().slice(0, 20))
    .filter(Boolean);
}

function buildCampusSelect(campusNames, defaultVal, disabled = false) {
  const opts = campusNames.map(nm => el('option', { value: nm, selected: nm === defaultVal }, nm));
  opts.push(el('option', { value: '', selected: defaultVal === '' }, '未归属校区'));
  return el('select', { class: 'select', 'aria-label': '归属校区', disabled }, ...opts);
}

function populateClassSelect(sel, classItems, campusVal, selectedId, extraName = '') {
  const cp = String(campusVal || '').trim();
  const filtered = (classItems || []).filter(c => {
    const cCp = String(c.campus_name || c.campus || '').trim();
    if (!cp) return true;
    return cCp === cp;
  });
  const opts = [el('option', { value: '' }, '混合宿舍（本校区所有班级可用）')];
  const seen = new Set();
  for (const c of filtered) {
    const cid = String(c.id);
    seen.add(cid);
    const cCp = String(c.campus_name || c.campus || '').trim();
    const label = !cp && cCp ? `专属 · ${c.name}（${cCp}）` : `专属 · ${c.name}`;
    opts.push(el('option', { value: cid, selected: cid === String(selectedId || '') }, label));
  }
  if (selectedId && !seen.has(String(selectedId))) {
    opts.push(el('option', { value: String(selectedId), selected: true }, `专属 · ${extraName || ('班级 #' + selectedId)}`));
  }
  sel.replaceChildren(...opts);
  sel.value = selectedId ? String(selectedId) : '';
}

function findFloorSex(floors, dorms, campusVal, building, floorNum, excludeDormId = null) {
  const cp = String(campusVal || '').trim();
  const bStr = String(building || '').trim();
  const fl = Number(floorNum);
  if (!bStr || !Number.isInteger(fl) || fl < 1) return null;
  const peers = (dorms || []).filter(d => (
    String(d.campus || '').trim() === cp
    && String(d.building || '').trim() === bStr
    && Number(d.floor) === fl
    && (excludeDormId === null || Number(d.id) !== Number(excludeDormId))
  ));
  if (peers.length > 0) {
    const sexes = [...new Set(peers.map(d => d.sex).filter(Boolean))];
    return { sex: sexes.length > 1 ? '混' : (sexes[0] || '男'), peerCount: peers.length };
  }
  const row = (floors || []).find(x => (
    String(x.campus || '').trim() === cp
    && String(x.building || '').trim() === bStr
    && Number(x.floor) === fl
  ));
  if (row && (excludeDormId === null)) return { sex: row.sex, peerCount: 0 };
  return null;
}

/* ---- 单个新建 / 编辑宿舍 ---- */
export async function openDormModal({ existing = null, activeBuilding = '', campus = '', defaultSex = '男', floors = [], dorms = [], onSaved, onDone } = {}) {
  const [campusItems, classItems] = await Promise.all([
    getCampusItems().catch(() => []),
    getClassItems().catch(() => []),
  ]);
  const campusNames = campusItems.map(c => c.name).filter(Boolean);
  if (existing && existing.campus && !campusNames.includes(existing.campus)) campusNames.push(existing.campus);
  if (!existing && campus && !campusNames.includes(campus)) campusNames.push(campus);

  const defaultCampus = existing
    ? String(existing.campus || '')
    : (campus || campusNames[0] || '');
  const lockedCampus = !!(existing && Number(existing.used) > 0);
  const cpSel = buildCampusSelect(campusNames, defaultCampus, lockedCampus);

  const initSex = existing ? existing.sex : (defaultSex === '女' ? '女' : '男');
  // 从男生/女生宿舍页新建时，优先定位该楼栋中同性别已有楼层或首个空闲楼层，绝不默认带出异性楼层
  const pickSmartInitFloor = (cpVal, bVal) => {
    if (existing) return String(existing.floor);
    const cpStr = String(cpVal || '').trim();
    const bStr = String(bVal || '').trim();
    if (!bStr) return '1';
    const f1Info = findFloorSex(floors, dorms, cpStr, bStr, 1, null);
    if (!f1Info || f1Info.sex === initSex) return '1';
    const sameSexFloors = new Set();
    const usedFloors = new Set();
    for (const d of (dorms || [])) {
      if (String(d.campus || '').trim() === cpStr && String(d.building || '').trim() === bStr) {
        const fl = Number(d.floor) || 1;
        usedFloors.add(fl);
        if (d.sex === initSex) sameSexFloors.add(fl);
      }
    }
    for (const flRow of (floors || [])) {
      if (String(flRow.campus || '').trim() === cpStr && String(flRow.building || '').trim() === bStr) {
        const fl = Number(flRow.floor) || 1;
        usedFloors.add(fl);
        if (flRow.sex === initSex) sameSexFloors.add(fl);
      }
    }
    if (sameSexFloors.size) return String(Math.min(...sameSexFloors));
    for (let cand = 2; cand <= 99; cand++) {
      if (!usedFloors.has(cand)) return String(cand);
    }
    return '2';
  };
  const b = el('input', { class: 'input', value: existing ? existing.building : activeBuilding, placeholder: '如 1号楼' });
  const f = el('input', { class: 'input num', type: 'number', min: '1', max: '200', value: pickSmartInitFloor(defaultCampus, activeBuilding) });
  const r = el('input', { class: 'input', value: existing ? existing.room : '', placeholder: '如 101' });
  const sx = el('select', { class: 'select' },
    el('option', { value: '男', selected: initSex === '男' }, '男'),
    el('option', { value: '女', selected: initSex === '女' }, '女')
  );
  const standards = parseLodgingStandardsFE();
  const roomTypePresets = getRoomTypePresetsFE(standards);
  const initBeds = existing ? Number(existing.beds) || 6 : 6;
  const beds = el('input', { class: 'input num', type: 'number', min: '1', max: '20', value: String(initBeds) });
  const initRoomType = existing ? (existing.room_type || '') : defaultRoomTypeForBeds(initBeds);
  const roomTypeCombo = classCombo(initRoomType, roomTypePresets, '如 6人间 / 8人间 / 4人间');
  const stayDaysSel = buildStayDaysSelect(existing ? existing.stay_days : 0, standards, false);
  const bedTypeWarn = el('div', { class: 'field-hint text-warn', hidden: true });
  const syncBedTypeWarn = () => {
    const expected = inferBedsFromRoomTypeFE(roomTypeCombo.input.value, standards);
    const actual = Number(beds.value) || 0;
    if (expected > 0 && actual > 0 && expected !== actual) {
      bedTypeWarn.hidden = false;
      bedTypeWarn.textContent = `⚠️ 防错提醒：所选户型「${roomTypeCombo.input.value.trim()}」标准床数为 ${expected} 床，当前填写 ${actual} 床，请确认是否手滑填错`;
    } else {
      bedTypeWarn.hidden = true;
      bedTypeWarn.textContent = '';
    }
  };
  let roomTypeTouched = !!(existing && existing.room_type);
  roomTypeCombo.input.addEventListener('input', () => {
    roomTypeTouched = true;
    const expected = inferBedsFromRoomTypeFE(roomTypeCombo.input.value, standards);
    if (expected > 0 && !(existing && Number(existing.used) > 0)) {
      beds.value = String(expected);
    }
    syncBedTypeWarn();
  });
  beds.addEventListener('input', () => {
    if (!roomTypeTouched) roomTypeCombo.input.value = defaultRoomTypeForBeds(beds.value);
    syncBedTypeWarn();
  });
  syncBedTypeWarn();
  const clsSel = el('select', { class: 'select', 'aria-label': '宿舍归属' });
  populateClassSelect(
    clsSel,
    classItems,
    defaultCampus,
    existing && existing.class_id ? existing.class_id : '',
    existing ? (existing.class_name || '') : ''
  );

  const initBedNames = existing && Array.isArray(existing.bed_names) && !isDefaultBedNames(existing.bed_names)
    ? existing.bed_names.join(', ')
    : '';
  const bedNamesInp = el('input', {
    class: 'input',
    value: initBedNames,
    placeholder: '留空默认 1号床..N号床，或逗号分隔如 1上,2下,3上,4下',
  });
  const keyCodeInp = el('input', {
    class: 'input',
    maxlength: 30,
    value: existing ? (existing.key_code || '') : '',
    placeholder: '如 K-101（可选）',
  });
  const floorHint = el('div', { class: 'field-hint', hidden: true });
  const bad = el('input', { type: 'checkbox', checked: !!(existing && existing.bad) });
  const note = el('input', { class: 'input', value: existing ? (existing.note || '') : '', placeholder: '可选备注（如 厕所 / 水房 / 维修中）' });

  const syncFloorHint = () => {
    const info = findFloorSex(floors, dorms, cpSel.value, b.value, f.value, existing ? existing.id : null);
    if (info && info.sex) {
      floorHint.hidden = false;
      const isMixed = info.sex === '混' || sx.value !== info.sex;
      floorHint.className = 'field-hint';
      floorHint.textContent = isMixed
        ? `提示：该楼层已有${info.sex === '混' ? '男女分区' : `${info.sex}生`}宿舍，支持同层分区（如楼道中间加门隔离）`
        : `该楼层当前已有${info.sex}生宿舍（与当前选择一致）`;
    } else {
      floorHint.hidden = true;
      floorHint.textContent = '';
    }
  };

  cpSel.addEventListener('change', () => {
    populateClassSelect(clsSel, classItems, cpSel.value, '', '');
    syncFloorHint();
  });
  b.addEventListener('input', () => syncFloorHint());
  f.addEventListener('input', () => syncFloorHint());
  sx.addEventListener('change', () => syncFloorHint());
  syncFloorHint();

  openDialog({
    title: existing ? `编辑宿舍：${existing.building} ${existing.room}` : '单间补充宿舍',
    content: el('div', { class: 'stack-sm' },
      el('div', { class: 'field' },
        el('label', {}, '归属校区'),
        cpSel,
        lockedCampus ? el('span', { class: 'field-hint text-warn' }, '已有学生入住，请先退床后再调校区') : null
      ),
      el('div', { class: 'grid-2' },
        el('div', { class: 'field' }, el('label', {}, '楼栋'), b),
        el('div', { class: 'field' }, el('label', {}, '楼层'), f)
      ),
      el('div', { class: 'grid-3' },
        el('div', { class: 'field' }, el('label', {}, '宿舍号'), r),
        el('div', { class: 'field' }, el('label', {}, '性别'), sx),
        el('div', { class: 'field' }, el('label', {}, '床位数'), beds)
      ),
      floorHint,
      bedTypeWarn,
      el('div', { class: 'grid-2' },
        el('div', { class: 'field' },
          el('label', {}, '宿舍户型（与导入标准统一）'),
          roomTypeCombo
        ),
        el('div', { class: 'field' },
          el('label', {}, '住期限定（32天/42天隔离）'),
          stayDaysSel
        )
      ),
      el('div', { class: 'grid-2' },
        el('div', { class: 'field' },
          el('label', {}, '宿舍归属'),
          clsSel
        ),
        el('div', { class: 'field' },
          el('label', {}, '钥匙 / 锁编号（可选）'),
          keyCodeInp
        )
      ),
      el('div', { class: 'field' },
        el('div', { class: 'row-between', style: 'align-items:center' },
          el('label', {}, '床铺名称（可选）'),
          el('div', { class: 'row gap-1' },
            btn('8人标准上下铺', {
              size: 'sm', variant: 'ghost',
              onClick: () => {
                if ((Number(beds.value) || 0) < 8) beds.value = '8';
                bedNamesInp.value = makeBedNames(beds.value, 'alt_bunk').join(',');
              },
            }),
            btn('上下铺命名', {
              size: 'sm', variant: 'ghost',
              onClick: () => {
                bedNamesInp.value = makeBedNames(beds.value, 'bunk').join(',');
              },
            }),
            btn('恢复默认', {
              size: 'sm', variant: 'ghost',
              onClick: () => { bedNamesInp.value = ''; },
            })
          )
        ),
        bedNamesInp
      ),
      el('label', { class: 'check-label' }, bad, '标记为不可用（如厕所/水房/维修，禁止分宿）'),
      el('div', { class: 'row gap-1', style: 'align-items:center' },
        el('span', { class: 'muted-sm' }, '快捷原因：'),
        ...QUICK_REASONS.map(rs => el('button', {
          type: 'button', class: 'qp-btn', style: 'padding:2px 8px;font-size:12px',
          onclick: () => { bad.checked = true; note.value = rs; },
        }, rs))
      ),
      el('div', { class: 'field' }, el('label', {}, '备注 / 不可用原因'), note)
    ),
    actions: [
      { label: '取消', variant: 'outline' },
      {
        label: existing ? '保存修改' : '创建宿舍',
        variant: 'primary',
        onClick: async ({ event }) => {
          const building = b.value.trim();
          const room = r.value.trim();
          if (!building) { toast('请填写楼栋', 'warn'); b.focus(); return false; }
          if (!room) { toast('请填写宿舍号', 'warn'); r.focus(); return false; }
          const nextCampus = lockedCampus ? String(existing.campus || '') : cpSel.value;
          const bedCount = Number(beds.value);
          const customNames = parseBedNamesInput(bedNamesInp.value);
          const ret = await runAction(event && event.currentTarget, () => api('/api/dorms/save', {
            id: existing ? existing.id : undefined,
            campus: nextCampus,
            building,
            floor: Number(f.value),
            room,
            sex: sx.value,
            beds: bedCount,
            room_type: roomTypeCombo.input.value.trim().slice(0, 20),
            stay_days: Number(stayDaysSel.value) || 0,
            class_id: clsSel.value ? Number(clsSel.value) : null,
            bed_names: customNames,
            key_code: keyCodeInp.value.trim().slice(0, 30),
            bad: bad.checked,
            note: note.value.trim(),
          }), {
            okMsg: existing ? '宿舍已更新' : '宿舍已创建',
          });
          if (ret === undefined) return false;
          invalidateMetaCache('campuses');
          if (onSaved) await onSaved(ret);
          if (onDone) await onDone(ret);
        },
      },
    ],
  });
}

/* ---- 智能新建宿舍（楼层独立分男女 + 默认床铺模板 + 专属/混合归属 + 标不可用/跳过） ---- */
export async function openSmartDormBuilder({ dorms = [], floors = [], activeBuilding = '', campus = '', defaultSex = '男', onCreated, onSingleCreate } = {}) {
  const [campusItems, classItems] = await Promise.all([
    getCampusItems().catch(() => []),
    getClassItems().catch(() => []),
  ]);
  const campusNames = campusItems.map(c => c.name).filter(Boolean);
  if (campus && !campusNames.includes(campus)) campusNames.push(campus);
  const defaultCampus = campus || campusNames[0] || '';
  const cpSel = buildCampusSelect(campusNames, defaultCampus, false);
  cpSel.className = 'select input-sm';

  const allBuildings = [...new Set(dorms.map(d => d.building).filter(Boolean))].sort();
  const sameSexBuildings = [...new Set(dorms.filter(d => d.sex === defaultSex).map(d => d.building).filter(Boolean))].sort();
  const fallbackBld = sameSexBuildings[0]
    || (defaultSex === '女' && allBuildings.includes('1号楼') ? '2号楼' : (allBuildings[0] || '1号楼'));
  const initBld = (activeBuilding && sameSexBuildings.includes(activeBuilding)) ? activeBuilding : fallbackBld;
  const bCombo = classCombo(initBld, sameSexBuildings.length ? sameSexBuildings : allBuildings, '如 1号楼 / 2号楼 / A栋', 'input input-sm');
  const fStart = el('input', { class: 'input input-sm num', type: 'number', min: '1', max: '100', value: '1' });
  const fEnd = el('input', { class: 'input input-sm num', type: 'number', min: '1', max: '100', value: '1' });
  const numStart = el('input', { class: 'input input-sm num', type: 'number', min: '1', max: '999', value: '1' });
  const numEnd = el('input', { class: 'input input-sm num', type: 'number', min: '1', max: '999', value: '12' });
  const prefix = el('input', { class: 'input input-sm', value: '', placeholder: '可选前缀如 A' });
  const defSex = el('select', { class: 'select input-sm' },
    el('option', { value: '男', selected: defaultSex !== '女' }, '男生层'),
    el('option', { value: '女', selected: defaultSex === '女' }, '女生层')
  );
  const standards = parseLodgingStandardsFE();
  const roomTypePresets = getRoomTypePresetsFE(standards);
  const defBeds = el('input', { class: 'input input-sm num', type: 'number', min: '1', max: '20', value: '6' });
  const defRoomType = classCombo(defaultRoomTypeForBeds(6), roomTypePresets, '如 6人间 / 8人间 / 4人间', 'input input-sm');
  const defStayDays = buildStayDaysSelect(0, standards, true);
  const batchBedWarn = el('div', { class: 'field-hint text-warn', hidden: true });
  const syncBatchBedWarn = () => {
    const expected = inferBedsFromRoomTypeFE(defRoomType.input.value, standards);
    const actual = Number(defBeds.value) || 0;
    if (expected > 0 && actual > 0 && expected !== actual) {
      batchBedWarn.hidden = false;
      batchBedWarn.textContent = `⚠️ 防错提醒：批量户型「${defRoomType.input.value.trim()}」标准为 ${expected} 床，当前床位为 ${actual} 床，请确认是否一致`;
    } else {
      batchBedWarn.hidden = true;
      batchBedWarn.textContent = '';
    }
  };
  let roomTypeTouched = false;
  const paritySel = el('select', { class: 'select input-sm' },
    el('option', { value: 'all' }, '连续编号'),
    el('option', { value: 'odd' }, '仅单号'),
    el('option', { value: 'even' }, '仅双号')
  );
  const fmtSel = el('select', { class: 'select input-sm' },
    el('option', { value: 'fl2' }, '楼层+2位（101..112）'),
    el('option', { value: 'fl3' }, '楼层+3位（1001..1012）'),
    el('option', { value: 'plain' }, '纯序号（1..12）')
  );
  const bedTplSel = el('select', { class: 'select input-sm', 'aria-label': '默认床铺命名模板' },
    el('option', { value: 'default' }, '默认（1号床..N号床）'),
    el('option', { value: 'alt_bunk' }, '8 人标准上下铺（1上,2下,3上,4下,5上,6下,7上,8下）'),
    el('option', { value: 'bunk' }, '成对上下铺（1上/1下/2上/2下…）')
  );
  const keyPrefixInp = el('input', {
    class: 'input input-sm',
    maxlength: 20,
    value: '',
    placeholder: '如 K-（留空则不自动填）',
    'aria-label': '钥匙编号前缀',
  });
  const clsSel = el('select', { class: 'select input-sm', 'aria-label': '默认归属班级' });
  populateClassSelect(clsSel, classItems, defaultCampus, '', '');

  // 每层楼独立男女映射：floor -> '男' | '女'
  const floorSexMap = new Map();

  function getFloorSex(fl) {
    if (floorSexMap.has(fl)) return floorSexMap.get(fl);
    const sx = defSex.value === '女' ? '女' : '男';
    floorSexMap.set(fl, sx);
    return sx;
  }

  let brush = 'bad'; // bad | skip | beds
  let activeReason = '厕所';
  const customReasonInp = el('input', { class: 'input input-sm', value: '厕所', placeholder: '自定义原因', style: 'width:110px' });
  customReasonInp.addEventListener('input', () => {
    activeReason = customReasonInp.value.trim() || '不可用';
    renderReasonChips();
  });

  const reasonBar = el('div', { class: 'row gap-1', style: 'align-items:center' });
  const colBatchBar = el('div', { class: 'row gap-1', style: 'align-items:center' });
  const previewWrap = el('div', { class: 'stack-sm' });
  const meta = el('span', { class: 'muted num' }, '');
  let generated = []; // [{ building, floor, idx, room, sex, beds, bad, note, skip }]

  function renderReasonChips() {
    reasonBar.hidden = brush !== 'bad';
    reasonBar.replaceChildren(
      el('span', { class: 'muted-sm' }, '标记原因：'),
      ...BUILDER_REASONS.map(rs => el('button', {
        type: 'button',
        class: activeReason === rs ? 'qp-btn is-active' : 'qp-btn',
        style: 'padding:2px 9px;font-size:12px',
        onclick: () => { activeReason = rs; customReasonInp.value = rs; renderReasonChips(); },
      }, rs)),
      customReasonInp
    );
  }

  const brushSeg = segControl([
    { value: 'bad', label: '标为不可用(厕所等)', tone: 'danger' },
    { value: 'skip', label: '跳过不建', tone: 'warn' },
    { value: 'beds', label: '改单间床位' },
    { value: 'sex', label: '切单间男女(同层分区)' },
  ], brush, (v) => { brush = v; renderReasonChips(); }, 'seg-sm');
  renderReasonChips();

  function applyFloorPreset(s, e) {
    fStart.value = String(s);
    fEnd.value = String(e);
    rebuild();
  }

  function formatRoom(fl, i, pre, fmt, maxN) {
    if (fmt === 'plain') return `${pre}${i}`;
    const pad = fmt === 'fl3' ? 3 : (maxN >= 100 ? 3 : 2);
    return `${pre}${fl}${String(i).padStart(pad, '0')}`;
  }

  function rebuild() {
    const b = bCombo.input.value.trim();
    const s = Math.max(1, Math.trunc(Number(fStart.value) || 1));
    const e = Math.max(s, Math.min(s + 49, Math.trunc(Number(fEnd.value) || s)));
    const n1 = Math.max(1, Math.trunc(Number(numStart.value) || 1));
    const n2 = Math.max(n1, Math.min(n1 + 199, Math.trunc(Number(numEnd.value) || n1)));
    const pre = prefix.value.trim();
    const bd = Math.max(1, Math.min(20, Math.trunc(Number(defBeds.value) || 4)));
    const par = paritySel.value;
    const fmt = fmtSel.value;
    const prevMap = new Map(generated.map(x => [`${x.floor}#${x.idx}`, x]));
    const list = [];
    for (let fl = s; fl <= e; fl++) {
      const flSex = getFloorSex(fl);
      for (let i = n1; i <= n2; i++) {
        if (par === 'odd' && i % 2 === 0) continue;
        if (par === 'even' && i % 2 === 1) continue;
        if (list.length >= 500) break;
        const old = prevMap.get(`${fl}#${i}`);
        const room = formatRoom(fl, i, pre, fmt, n2);
        list.push(old ? { ...old, building: b, floor: fl, room } : {
          building: b, floor: fl, idx: i, room, sex: flSex, beds: bd, room_type: defRoomType.input.value.trim().slice(0, 20), bad: false, note: '', skip: false,
        });
      }
    }
    generated = list;
    renderGrid();
  }

  function applyDefaultSexToAll() {
    const sx = defSex.value;
    for (const x of generated) {
      floorSexMap.set(x.floor, sx);
      x.sex = sx;
    }
    renderGrid();
  }

  function applyDefaultBedsToAll() {
    const bd = Math.max(1, Math.min(20, Math.trunc(Number(defBeds.value) || 4)));
    if (!roomTypeTouched) defRoomType.input.value = defaultRoomTypeForBeds(bd);
    const rt = defRoomType.input.value.trim().slice(0, 20);
    generated.forEach(x => {
      x.beds = bd;
      if (!roomTypeTouched) x.room_type = rt;
    });
    renderGrid();
  }

  function applyDefaultRoomTypeToAll() {
    const rt = defRoomType.input.value.trim().slice(0, 20);
    generated.forEach(x => { x.room_type = rt; });
    renderGrid();
  }

  function renderGrid() {
    const active = generated.filter(x => !x.skip);
    const mN = active.filter(x => !x.bad && x.sex === '男').length;
    const fN = active.filter(x => !x.bad && x.sex === '女').length;
    const bN = active.filter(x => x.bad).length;
    const skN = generated.length - active.length;
    meta.textContent = `将创建 ${active.length} 间（男 ${mN} / 女 ${fN} / 不可用 ${bN}${skN ? ` · 跳过 ${skN}` : ''}）· 支持同层男女分区（楼道隔门），点下方房间可标不可用/跳过/床位/切男女`;

    const floorNums = [...new Set(generated.map(x => x.floor))].sort((a, b) => a - b);
    const idxs = [...new Set(generated.map(x => x.idx))];
    if (floorNums.length > 1 && idxs.length <= 24) {
      colBatchBar.hidden = false;
      colBatchBar.replaceChildren(
        el('span', { class: 'muted-sm' }, `整列全标「${activeReason}」（如每层固定厕所）：`),
        ...idxs.map(idx => {
          const colItems = generated.filter(x => x.idx === idx && !x.skip);
          const allBad = colItems.length > 0 && colItems.every(x => x.bad);
          return el('button', {
            type: 'button',
            class: allBad ? 'qp-btn is-active' : 'qp-btn',
            'data-tone': 'danger',
            style: 'padding:1px 7px;font-size:12px',
            title: `一键切换所有尾号 ${String(idx).padStart(2, '0')} 房间为「${activeReason}」`,
            onclick: () => {
              const toBad = !allBad;
              for (const it of generated) {
                if (it.idx !== idx) continue;
                it.skip = false;
                it.bad = toBad;
                it.note = toBad ? activeReason : '';
              }
              renderGrid();
            },
          }, `${String(idx).padStart(2, '0')}`);
        })
      );
    } else {
      colBatchBar.hidden = true;
    }

    const byFloor = new Map();
    for (const it of generated) {
      if (!byFloor.has(it.floor)) byFloor.set(it.floor, []);
      byFloor.get(it.floor).push(it);
    }

    previewWrap.replaceChildren(...floorNums.map(fl => {
      const flSex = getFloorSex(fl);
      const flItems = byFloor.get(fl) || [];
      const existFloorInfo = findFloorSex(floors, dorms, cpSel.value, bCombo.input.value, fl, null);
      const flSexSet = new Set(flItems.filter(x => !x.skip && !x.bad).map(x => x.sex));
      const isFlMixed = flSexSet.size > 1;
      const badgeCls = isFlMixed ? 'pill' : (flSex === '男' ? 'floor-sex-badge is-m' : 'floor-sex-badge is-f');
      const nextSex = flSex === '男' ? '女' : '男';

      return el('div', { class: 'stack-sm', style: 'gap:6px;padding:8px 10px;border:1px solid var(--border);border-radius:var(--radius)' },
        el('div', { class: 'row-between gap-1', style: 'align-items:center' },
          el('div', { class: 'row gap-1', style: 'align-items:center;flex-wrap:wrap' },
            el('strong', { class: 'num', style: 'font-size:var(--text-sm)' }, `${fl} 层`),
            el('span', { class: badgeCls }, isFlMixed ? '男女分区层' : (flSex === '男' ? '男生层' : '女生层')),
            existFloorInfo && (existFloorInfo.sex === '混' || existFloorInfo.sex !== flSex)
              ? el('span', { class: 'fs-xs muted' }, `同层已有${existFloorInfo.sex === '混' ? '男女分区' : `${existFloorInfo.sex}生`}宿舍（支持楼道加门分区）`)
              : null
          ),
          btn(`整层设为${nextSex}生`, {
            size: 'sm',
            variant: 'outline',
            onClick: () => {
              floorSexMap.set(fl, nextSex);
              flItems.forEach(x => { x.sex = nextSex; });
              renderGrid();
            },
          })
        ),
        el('div', { class: 'bgen-grid' }, ...flItems.map(it => {
          const cls = it.skip
            ? 'bgen-cell is-skip'
            : (it.bad ? 'bgen-cell is-bad' : (it.sex === '男' ? 'bgen-cell is-m' : 'bgen-cell is-f'));
          const subTxt = it.skip ? '跳过不建' : (it.bad ? `不可用·${it.note || '不可用'}` : `${it.sex}·${it.beds}床`);
          return el('button', {
            type: 'button',
            class: cls,
            onclick: () => {
              if (brush === 'bad') {
                it.skip = false;
                if (it.bad && it.note === activeReason) { it.bad = false; it.note = ''; }
                else { it.bad = true; it.note = activeReason; }
              } else if (brush === 'skip') {
                it.skip = !it.skip;
                if (it.skip) { it.bad = false; it.note = ''; }
              } else if (brush === 'sex') {
                it.sex = it.sex === '男' ? '女' : '男';
                it.skip = false;
                it.bad = false;
              } else if (brush === 'beds') {
                const cycle = [2, 4, 6, 8];
                const oldDefaultRt = defaultRoomTypeForBeds(it.beds);
                const next = cycle[(cycle.indexOf(it.beds) + 1) % cycle.length];
                it.beds = next;
                if (!it.room_type || it.room_type === oldDefaultRt) it.room_type = defaultRoomTypeForBeds(next);
                it.skip = false;
                it.bad = false;
              }
              renderGrid();
            },
          }, el('strong', { class: 'num' }, it.room), el('div', { class: 'fs-xs', style: 'white-space:nowrap;overflow:hidden;text-overflow:ellipsis' }, subTxt));
        }))
      );
    }));
  }

  cpSel.addEventListener('change', () => {
    populateClassSelect(clsSel, classItems, cpSel.value, '', '');
    floorSexMap.clear();
    rebuild();
  });
  bCombo.input.addEventListener('input', () => {
    floorSexMap.clear();
    rebuild();
  });
  bCombo.input.addEventListener('change', () => {
    floorSexMap.clear();
    rebuild();
  });
  [fStart, fEnd, numStart, numEnd, prefix].forEach(x => x.addEventListener('input', rebuild));
  [paritySel, fmtSel].forEach(x => x.addEventListener('change', rebuild));
  defSex.addEventListener('change', applyDefaultSexToAll);
  defBeds.addEventListener('change', () => { applyDefaultBedsToAll(); syncBatchBedWarn(); });
  defBeds.addEventListener('input', syncBatchBedWarn);
  defRoomType.input.addEventListener('input', () => {
    roomTypeTouched = true;
    const expected = inferBedsFromRoomTypeFE(defRoomType.input.value, standards);
    if (expected > 0) {
      defBeds.value = String(expected);
      applyDefaultBedsToAll();
    }
    applyDefaultRoomTypeToAll();
    syncBatchBedWarn();
  });
  syncBatchBedWarn();
  rebuild();

  openDialog({
    title: '智能新建宿舍（楼层分男女 + 批量生成）',
    description: '楼栋不再整体限性别，每层楼可独立设为男生层或女生层；点下方房间可标不可用（厕所/水房等）、跳过或改床位数',
    size: 'lg',
    content: el('div', { class: 'stack-sm' },
      el('div', { style: 'display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:8px;align-items:end' },
        el('div', { class: 'field' }, el('label', {}, '归属校区'), cpSel),
        el('div', { class: 'field' }, el('label', {}, '楼号'), bCombo),
        el('div', { class: 'field' }, el('label', {}, '起始楼层'), fStart),
        el('div', { class: 'field' }, el('label', {}, '结束楼层'), fEnd),
        el('div', { class: 'field' }, el('label', {}, '默认楼层性别'), defSex),
        el('div', { class: 'field' }, el('label', {}, '默认床位'), defBeds),
        el('div', { class: 'field' }, el('label', {}, '宿舍户型'), defRoomType),
        el('div', { class: 'field' }, el('label', {}, '住期限定'), defStayDays)
      ),
      batchBedWarn,
      el('div', { class: 'row gap-1', style: 'align-items:center' },
        el('span', { class: 'muted-sm' }, '快捷楼层：'),
        btn('仅 1 层', { size: 'sm', variant: 'ghost', onClick: () => applyFloorPreset(1, 1) }),
        btn('1~3 层', { size: 'sm', variant: 'ghost', onClick: () => applyFloorPreset(1, 3) }),
        btn('1~5 层', { size: 'sm', variant: 'ghost', onClick: () => applyFloorPreset(1, 5) }),
        btn('1~6 层', { size: 'sm', variant: 'ghost', onClick: () => applyFloorPreset(1, 6) })
      ),
      el('div', { style: 'display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:8px;align-items:end;padding:10px;border-radius:var(--radius);background:var(--muted)' },
        el('div', { class: 'field' }, el('label', {}, '起始序号'), numStart),
        el('div', { class: 'field' }, el('label', {}, '结束序号'), numEnd),
        el('div', { class: 'field' }, el('label', {}, '房号前缀'), prefix),
        el('div', { class: 'field' }, el('label', {}, '编号规则'), paritySel),
        el('div', { class: 'field' }, el('label', {}, '格式样式'), fmtSel)
      ),
      el('div', { style: 'display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:8px;align-items:end' },
        el('div', { class: 'field' }, el('label', {}, '默认床铺命名模板'), bedTplSel),
        el('div', { class: 'field' }, el('label', {}, '默认归属班级'), clsSel),
        el('div', { class: 'field' }, el('label', {}, '钥匙编号前缀（可选）'), keyPrefixInp)
      ),
      el('div', { class: 'row-between gap-1' },
        brushSeg,
        btn('重置标注', {
          size: 'sm', variant: 'ghost', className: 'btn-reset',
          onClick: () => {
            const bd = Math.max(1, Math.min(20, Math.trunc(Number(defBeds.value) || 4)));
            generated.forEach(x => { x.bad = false; x.note = ''; x.skip = false; x.beds = bd; x.sex = getFloorSex(x.floor); });
            renderGrid();
          },
        })
      ),
      reasonBar,
      colBatchBar,
      meta,
      previewWrap
    ),
    actions: [
      { label: '单间补充', variant: 'ghost', onClick: () => { if (onSingleCreate) setTimeout(onSingleCreate, 20); } },
      { label: '取消', variant: 'outline' },
      {
        label: '一键创建全部宿舍',
        variant: 'primary',
        iconName: 'sparkles',
        onClick: async ({ event }) => {
          const selectedCampus = cpSel.value;
          const building = bCombo.input.value.trim();
          if (!building) { toast('请填写楼号', 'warn'); bCombo.input.focus(); return false; }
          const activeList = generated.filter(x => !x.skip);
          if (!activeList.length) { toast('没有可创建的宿舍（全部被跳过）', 'warn'); return false; }
          const tpl = bedTplSel.value;
          const keyPrefix = keyPrefixInp.value.trim().slice(0, 20);
          const defClassId = clsSel.value ? Number(clsSel.value) : null;
          const toCreate = activeList.map(({ building: bName, floor, room, sex: roomSex, beds, room_type, bad, note }) => {
            const effSex = roomSex === '女' ? '女' : '男';
            return {
              campus: selectedCampus,
              building: bName,
              floor,
              room,
              sex: effSex,
              beds,
              room_type: String(room_type || defRoomType.input.value || '').trim().slice(0, 20),
              stay_days: Number(defStayDays.value) || 0,
              bad,
              note,
              class_id: defClassId,
              key_code: keyPrefix ? `${keyPrefix}${room}`.slice(0, 30) : '',
              bed_names: tpl === 'default' ? [] : makeBedNames(beds, tpl),
            };
          });
          const badN = toCreate.filter(x => x.bad).length;
          const r = await runAction(event && event.currentTarget, () => api('/api/dorms/batch-create', {
            campus: selectedCampus,
            rooms: toCreate,
            skip_existing: true,
          }), {
            okMsg: (ret) => `已创建 ${ret.created} 间宿舍${badN ? `（含不可用 ${badN} 间）` : ''}${ret.skipped ? `，跳过已存在 ${ret.skipped} 间` : ''}`,
          });
          if (r === undefined) return false;
          invalidateMetaCache('campuses');
          if (r.created > 0) celebrate();
          if (onCreated) await onCreated(building, r, selectedCampus);
        },
      },
    ],
  });
}
