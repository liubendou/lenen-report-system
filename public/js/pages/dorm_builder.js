// 宿舍建楼与单间维护弹窗（从 dorm.js 拆出）
import { api, getCampusItems, invalidateMetaCache } from '../api.js';
import {
  el, btn, openDialog, toast, segControl, classCombo, runAction,
} from '../ui.js';
import { celebrate } from '../fx.js';

const QUICK_REASONS = ['厕所', '水房', '杂物间', '宿管室', '维修中'];
const BUILDER_REASONS = ['厕所', '水房', '杂物间', '宿管室', '维修中', '不可用'];

function buildCampusSelect(campusNames, defaultVal, disabled = false) {
  const opts = campusNames.map(nm => el('option', { value: nm, selected: nm === defaultVal }, nm));
  opts.push(el('option', { value: '', selected: defaultVal === '' }, '未归属校区'));
  return el('select', { class: 'select', 'aria-label': '归属校区', disabled }, ...opts);
}

/* ---- 单个新建 / 编辑宿舍 ---- */
export async function openDormModal({ existing = null, activeBuilding = '', campus = '', onSaved, onDone } = {}) {
  const campusItems = await getCampusItems().catch(() => []);
  const campusNames = campusItems.map(c => c.name).filter(Boolean);
  if (existing && existing.campus && !campusNames.includes(existing.campus)) campusNames.push(existing.campus);
  if (!existing && campus && !campusNames.includes(campus)) campusNames.push(campus);

  const defaultCampus = existing
    ? String(existing.campus || '')
    : (campus || campusNames[0] || '');
  const lockedCampus = !!(existing && Number(existing.used) > 0);
  const cpSel = buildCampusSelect(campusNames, defaultCampus, lockedCampus);

  const b = el('input', { class: 'input', value: existing ? existing.building : activeBuilding, placeholder: '如 1号楼' });
  const f = el('input', { class: 'input num', type: 'number', min: '1', max: '200', value: existing ? existing.floor : '1' });
  const r = el('input', { class: 'input', value: existing ? existing.room : '', placeholder: '如 101' });
  const sx = el('select', { class: 'select' },
    el('option', { value: '男', selected: !existing || existing.sex === '男' }, '男'),
    el('option', { value: '女', selected: existing && existing.sex === '女' }, '女')
  );
  const beds = el('input', { class: 'input num', type: 'number', min: '1', max: '20', value: existing ? existing.beds : '4' });
  const bad = el('input', { type: 'checkbox', checked: !!(existing && existing.bad) });
  const note = el('input', { class: 'input', value: existing ? (existing.note || '') : '', placeholder: '可选备注（如 厕所 / 水房 / 维修中）' });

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
          const ret = await runAction(event && event.currentTarget, () => api('/api/dorms/save', {
            id: existing ? existing.id : undefined,
            campus: nextCampus,
            building,
            floor: Number(f.value),
            room,
            sex: sx.value,
            beds: Number(beds.value),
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

/* ---- 智能新建宿舍（楼号 + 楼层 + 男女 + 智能生成宿舍号 + 标不可用/厕所/跳过） ---- */
export async function openSmartDormBuilder({ dorms = [], activeBuilding = '', campus = '', onCreated, onSingleCreate } = {}) {
  const campusItems = await getCampusItems().catch(() => []);
  const campusNames = campusItems.map(c => c.name).filter(Boolean);
  if (campus && !campusNames.includes(campus)) campusNames.push(campus);
  const defaultCampus = campus || campusNames[0] || '';
  const cpSel = buildCampusSelect(campusNames, defaultCampus, false);
  cpSel.className = 'select input-sm';

  const existingBuildings = [...new Set(dorms.map(d => d.building).filter(Boolean))].sort();
  const bCombo = classCombo(activeBuilding || existingBuildings[0] || '1号楼', existingBuildings, '如 1号楼 / A栋', 'input input-sm');
  const fStart = el('input', { class: 'input input-sm num', type: 'number', min: '1', max: '100', value: '1' });
  const fEnd = el('input', { class: 'input input-sm num', type: 'number', min: '1', max: '100', value: '1' });
  const numStart = el('input', { class: 'input input-sm num', type: 'number', min: '1', max: '999', value: '1' });
  const numEnd = el('input', { class: 'input input-sm num', type: 'number', min: '1', max: '999', value: '12' });
  const prefix = el('input', { class: 'input input-sm', value: '', placeholder: '可选前缀如 A' });
  const defSex = el('select', { class: 'select input-sm' },
    el('option', { value: '男' }, '男生宿舍'),
    el('option', { value: '女' }, '女生宿舍')
  );
  const defBeds = el('input', { class: 'input input-sm num', type: 'number', min: '1', max: '20', value: '4' });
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

  let brush = 'bad'; // bad | sex | skip | beds
  let activeReason = '厕所';
  const customReasonInp = el('input', { class: 'input input-sm', value: '厕所', placeholder: '自定义原因', style: 'width:110px' });
  customReasonInp.addEventListener('input', () => {
    activeReason = customReasonInp.value.trim() || '不可用';
    renderReasonChips();
  });

  const reasonBar = el('div', { class: 'row gap-1', style: 'align-items:center' });
  const colBatchBar = el('div', { class: 'row gap-1', style: 'align-items:center' });
  const previewWrap = el('div', { class: 'bgen-grid' });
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
    { value: 'sex', label: '切换男/女' },
    { value: 'skip', label: '跳过不建', tone: 'warn' },
    { value: 'beds', label: '改单间床位' },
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
    const sx = defSex.value;
    const bd = Math.max(1, Math.min(20, Math.trunc(Number(defBeds.value) || 4)));
    const par = paritySel.value;
    const fmt = fmtSel.value;
    const prevMap = new Map(generated.map(x => [`${x.floor}#${x.idx}`, x]));
    const list = [];
    for (let fl = s; fl <= e; fl++) {
      for (let i = n1; i <= n2; i++) {
        if (par === 'odd' && i % 2 === 0) continue;
        if (par === 'even' && i % 2 === 1) continue;
        if (list.length >= 500) break;
        const old = prevMap.get(`${fl}#${i}`);
        const room = formatRoom(fl, i, pre, fmt, n2);
        list.push(old ? { ...old, building: b, floor: fl, room } : {
          building: b, floor: fl, idx: i, room, sex: sx, beds: bd, bad: false, note: '', skip: false,
        });
      }
    }
    generated = list;
    renderGrid();
  }

  function applyDefaultsToAll() {
    const sx = defSex.value;
    const bd = Math.max(1, Math.min(20, Math.trunc(Number(defBeds.value) || 4)));
    generated.forEach(x => { x.sex = sx; x.beds = bd; });
    renderGrid();
  }

  function renderGrid() {
    const active = generated.filter(x => !x.skip);
    const mN = active.filter(x => !x.bad && x.sex === '男').length;
    const fN = active.filter(x => !x.bad && x.sex === '女').length;
    const bN = active.filter(x => x.bad).length;
    const skN = generated.length - active.length;
    meta.textContent = `将创建 ${active.length} 间（男 ${mN} / 女 ${fN} / 不可用 ${bN}${skN ? ` · 跳过 ${skN}` : ''}）· 直接点击下方房间即可标注`;

    const floors = [...new Set(generated.map(x => x.floor))];
    const idxs = [...new Set(generated.map(x => x.idx))];
    if (floors.length > 1 && idxs.length <= 24) {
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

    previewWrap.replaceChildren(...generated.map(it => {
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
          } else if (brush === 'sex') {
            it.skip = false;
            it.bad = false;
            it.note = '';
            it.sex = it.sex === '男' ? '女' : '男';
          } else if (brush === 'skip') {
            it.skip = !it.skip;
            if (it.skip) { it.bad = false; it.note = ''; }
          } else if (brush === 'beds') {
            const cycle = [2, 4, 6, 8];
            const next = cycle[(cycle.indexOf(it.beds) + 1) % cycle.length];
            it.beds = next;
            it.skip = false;
            it.bad = false;
          }
          renderGrid();
        },
      }, el('strong', { class: 'num' }, it.room), el('div', { class: 'fs-xs', style: 'white-space:nowrap;overflow:hidden;text-overflow:ellipsis' }, subTxt));
    }));
  }

  [bCombo.input, fStart, fEnd, numStart, numEnd, prefix].forEach(x => x.addEventListener('input', rebuild));
  [paritySel, fmtSel].forEach(x => x.addEventListener('change', rebuild));
  [defSex, defBeds].forEach(x => x.addEventListener('change', applyDefaultsToAll));
  rebuild();

  openDialog({
    title: '智能新建宿舍（批量生成 + 标不可用）',
    description: '填好楼号、楼层、性别后自动生成宿舍号；点选下方房间即可将厕所/水房/维修房标为「不可用」或直接跳过',
    size: 'lg',
    content: el('div', { class: 'stack-sm' },
      el('div', { style: 'display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:8px;align-items:end' },
        el('div', { class: 'field' }, el('label', {}, '归属校区'), cpSel),
        el('div', { class: 'field' }, el('label', {}, '楼号'), bCombo),
        el('div', { class: 'field' }, el('label', {}, '起始楼层'), fStart),
        el('div', { class: 'field' }, el('label', {}, '结束楼层'), fEnd),
        el('div', { class: 'field' }, el('label', {}, '默认性别'), defSex),
        el('div', { class: 'field' }, el('label', {}, '默认床位'), defBeds)
      ),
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
      el('div', { class: 'row-between gap-1' },
        brushSeg,
        btn('重置标注', {
          size: 'sm', variant: 'ghost', className: 'btn-reset',
          onClick: () => {
            const sx = defSex.value;
            const bd = Math.max(1, Math.min(20, Math.trunc(Number(defBeds.value) || 4)));
            generated.forEach(x => { x.bad = false; x.note = ''; x.skip = false; x.sex = sx; x.beds = bd; });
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
          const toCreate = generated.filter(x => !x.skip).map(({ building: bName, floor, room, sex, beds, bad, note }) => ({
            campus: selectedCampus, building: bName, floor, room, sex, beds, bad, note,
          }));
          if (!toCreate.length) { toast('没有可创建的宿舍（全部被跳过）', 'warn'); return false; }
          const badN = toCreate.filter(x => x.bad).length;
          const r = await runAction(event && event.currentTarget, () => api('/api/dorms/batch-create', {
            campus: selectedCampus, rooms: toCreate, skip_existing: true,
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
