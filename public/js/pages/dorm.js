// 宿舍楼控中心：批量建楼（1..x 预览）+ 可视化房态图 + 待分宿联动 + 房间抽屉 + 智能预演分宿 + 门贴打印
import { api, state, has, fmtDT, statusTone, downloadFile, getHashParams, setHashParams, onDataChange } from '../api.js';
import { icon } from '../icons.js';
import {
  el, btn, pill, pageHeader, emptyState, openDialog, askConfirm, toast,
  STUDENT_STATUSES, fillSelect, opText, matchKw, segControl, quickPillsBar, classCombo,
} from '../ui.js';
import { openDrawer } from '../drawer.js';
import { createDataTable, densityButton } from '../table.js';
import { printDormDoorCards, printTableSheet } from '../print.js';
import { celebrate, sfx } from '../fx.js';

export async function dorm(m) {
  const hp = getHashParams();
  const canManage = has('dorm.manage');
  const canViewStu = has('student.view');
  const canExport = has('report.export');

  let viewMode = hp.get('view') || 'grid'; // grid | occ | rooms
  let activeBuilding = hp.get('b') || '';
  let pickedPending = null; // 选中的待分宿学生，用于高亮可入住房间
  let pendQuick = 'all'; // all | ready | unpaid
  let data = { dorms: [], occupants: [], pending: [] };
  let loadSeq = 0;

  const summaryWrap = el('div', { class: 'grid-kpi' });
  const stageWrap = el('div', { class: 'stack' });

  /* ---- 单个新建 / 编辑宿舍 ---- */
  function openDormModal(existing, onDone) {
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
    const quickReasons = ['厕所', '水房', '杂物间', '宿管室', '维修中'];

    openDialog({
      title: existing ? `编辑宿舍：${existing.building} ${existing.room}` : '单间补充宿舍',
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'grid-2' }, el('div', { class: 'field' }, el('label', {}, '楼栋'), b), el('div', { class: 'field' }, el('label', {}, '楼层'), f)),
        el('div', { class: 'grid-3' }, el('div', { class: 'field' }, el('label', {}, '宿舍号'), r), el('div', { class: 'field' }, el('label', {}, '性别'), sx), el('div', { class: 'field' }, el('label', {}, '床位数'), beds)),
        el('label', { class: 'check-label' }, bad, '标记为不可用（如厕所/水房/维修，禁止分宿）'),
        el('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap;align-items:center' },
          el('span', { class: 'muted', style: 'font-size:12px' }, '快捷原因：'),
          ...quickReasons.map(rs => el('button', {
            type: 'button', class: 'qp-btn', style: 'padding:2px 8px;font-size:12px',
            onclick: () => { bad.checked = true; note.value = rs; },
          }, rs))
        ),
        el('div', { class: 'field' }, el('label', {}, '备注 / 不可用原因'), note)
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: existing ? '保存修改' : '创建宿舍', variant: 'primary',
          onClick: async () => {
            try {
              await api('/api/dorms/save', {
                id: existing ? existing.id : undefined,
                building: b.value.trim(), floor: Number(f.value), room: r.value.trim(),
                sex: sx.value, beds: Number(beds.value), bad: bad.checked, note: note.value.trim(),
              });
              toast(existing ? '宿舍已更新' : '宿舍已创建', 'ok');
              await reload();
              if (onDone) onDone();
            } catch (e) { toast(e.message, 'err'); return false; }
          },
        },
      ],
    });
  }

  /* ---- 智能新建宿舍（楼号 + 楼层 + 男女 + 智能生成宿舍号 + 标不可用/厕所/跳过） ---- */
  function openSmartDormBuilder() {
    const existingBuildings = [...new Set(data.dorms.map(d => d.building).filter(Boolean))].sort();
    const bCombo = classCombo(activeBuilding || existingBuildings[0] || '1号楼', existingBuildings, '如 1号楼 / A栋', 'input input-sm');
    const fStart = el('input', { class: 'input input-sm num', type: 'number', min: '1', max: '100', value: '1' });
    const fEnd = el('input', { class: 'input input-sm num', type: 'number', min: '1', max: '100', value: '1' });
    const numStart = el('input', { class: 'input input-sm num', type: 'number', min: '1', max: '999', value: '1' });
    const numEnd = el('input', { class: 'input input-sm num', type: 'number', min: '1', max: '999', value: '12' });
    const prefix = el('input', { class: 'input input-sm', value: '', placeholder: '可选前缀如 A' });
    const defSex = el('select', { class: 'select input-sm' }, el('option', { value: '男' }, '男生宿舍'), el('option', { value: '女' }, '女生宿舍'));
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

    const REASONS = ['厕所', '水房', '杂物间', '宿管室', '维修中', '不可用'];
    let brush = 'bad'; // bad | sex | skip | beds
    let activeReason = '厕所';
    const customReasonInp = el('input', { class: 'input input-sm', value: '厕所', placeholder: '自定义原因', style: 'width:110px' });
    customReasonInp.addEventListener('input', () => { activeReason = customReasonInp.value.trim() || '不可用'; renderReasonChips(); });

    const reasonBar = el('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap;align-items:center' });
    const colBatchBar = el('div', { class: 'row', style: 'gap:5px;flex-wrap:wrap;align-items:center' });
    const previewWrap = el('div', { class: 'bgen-grid' });
    const meta = el('span', { class: 'muted num', style: 'font-size:var(--text-sm)' }, '');
    let generated = []; // [{ building, floor, idx, room, sex, beds, bad, note, skip }]

    function renderReasonChips() {
      reasonBar.hidden = brush !== 'bad';
      reasonBar.replaceChildren(
        el('span', { class: 'muted', style: 'font-size:12px' }, '标记原因：'),
        ...REASONS.map(rs => el('button', {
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

      // 多层时提供“按尾号整列标为不可用”快捷按钮
      const floors = [...new Set(generated.map(x => x.floor))];
      const idxs = [...new Set(generated.map(x => x.idx))];
      if (floors.length > 1 && idxs.length <= 24) {
        colBatchBar.hidden = false;
        colBatchBar.replaceChildren(
          el('span', { class: 'muted', style: 'font-size:12px' }, `整列全标「${activeReason}」（如每层固定厕所）：`),
          ...idxs.map(idx => {
            const colItems = generated.filter(x => x.idx === idx && !x.skip);
            const allBad = colItems.length > 0 && colItems.every(x => x.bad);
            return el('button', {
              type: 'button',
              class: allBad ? 'qp-btn is-active' : 'qp-btn',
              'data-tone': 'danger',
              style: 'padding:1px 7px;font-size:11.5px',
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
        }, el('strong', { class: 'num' }, it.room), el('div', { style: 'font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis' }, subTxt));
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
          el('div', { class: 'field' }, el('label', {}, '楼号'), bCombo),
          el('div', { class: 'field' }, el('label', {}, '起始楼层'), fStart),
          el('div', { class: 'field' }, el('label', {}, '结束楼层'), fEnd),
          el('div', { class: 'field' }, el('label', {}, '默认性别'), defSex),
          el('div', { class: 'field' }, el('label', {}, '默认床位'), defBeds)
        ),
        el('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap;align-items:center' },
          el('span', { class: 'muted', style: 'font-size:12px' }, '快捷楼层：'),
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
        el('div', { class: 'row-between', style: 'gap:8px;flex-wrap:wrap' },
          brushSeg,
          btn('重置标注', {
            size: 'sm', variant: 'ghost',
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
        { label: '单间补充', variant: 'ghost', onClick: () => { setTimeout(() => openDormModal(null), 20); } },
        { label: '取消', variant: 'outline' },
        {
          label: '一键创建全部宿舍', variant: 'primary', iconName: 'sparkles',
          onClick: async () => {
            if (!bCombo.input.value.trim()) { toast('请填写楼号', 'warn'); return false; }
            const toCreate = generated.filter(x => !x.skip).map(({ building, floor, room, sex, beds, bad, note }) => ({
              building, floor, room, sex, beds, bad, note,
            }));
            if (!toCreate.length) { toast('没有可创建的宿舍（全部被跳过）', 'warn'); return false; }
            try {
              const r = await api('/api/dorms/batch-create', { rooms: toCreate, skip_existing: true });
              if (r.created > 0) celebrate();
              const badN = toCreate.filter(x => x.bad).length;
              toast(`已创建 ${r.created} 间宿舍${badN ? `（含不可用 ${badN} 间）` : ''}${r.skipped ? `，跳过已存在 ${r.skipped} 间` : ''}`, 'ok');
              activeBuilding = bCombo.input.value.trim();
              await reload();
            } catch (e) { toast(e.message, 'err'); return false; }
          },
        },
      ],
    });
  }

  /* ---- 智能自动分配（Dry-run 预览 + 策略） ---- */
  function openAutoAssignDialog() {
    const buildings = [...new Set(data.dorms.map(d => d.building).filter(Boolean))].sort();
    const stratSel = el('select', { class: 'select select-sm' },
      el('option', { value: 'class' }, '同班优先同屋（推荐）'),
      el('option', { value: 'compact' }, '按楼栋顺序紧凑填满')
    );
    const bSel = el('select', { class: 'select select-sm' },
      el('option', { value: '' }, '全部楼栋'),
      ...buildings.map(b => el('option', { value: b }, b))
    );
    const prevWrap = el('div', { class: 'stack-sm' });
    let lastPreview = null;

    async function runPreview() {
      prevWrap.replaceChildren(el('p', { class: 'muted' }, '正在计算分配方案…'));
      try {
        const r = await api('/api/dorm/auto', { dry_run: true, strategy: stratSel.value, building: bSel.value });
        lastPreview = r;
        const parts = [
          el('div', { class: 'row', style: 'gap:10px' },
            pill(`预计分配 ${r.assigned} 人`, r.assigned ? 'ok' : 'neutral'),
            r.skipped.length ? pill(`跳过 ${r.skipped.length} 人`, 'warn') : null
          ),
        ];
        if (r.details.length) {
          parts.push(el('div', { class: 'table-wrap', style: 'max-height:220px' }, el('table', { class: 'tbl' },
            el('thead', {}, el('tr', {}, el('th', {}, '姓名'), el('th', {}, '性别'), el('th', {}, '班级'), el('th', {}, '预计宿舍'))),
            el('tbody', {}, r.details.map(x => el('tr', {},
              el('td', {}, el('strong', {}, x.name)), el('td', {}, x.sex),
              el('td', {}, x.class_name || '未分班'),
              el('td', { class: 'num' }, `${x.building} ${x.floor}层 ${x.room}`)
            )))
          )));
        }
        if (r.skipped.length) {
          parts.push(
            el('strong', { style: 'font-size:var(--text-sm)' }, `跳过原因（${r.skipped.length} 人）`),
            el('div', { class: 'stack-sm', style: 'max-height:140px;overflow-y:auto' },
              ...r.skipped.map(x => el('div', { class: 'row-between', style: 'font-size:var(--text-sm)' }, el('span', {}, x.name), el('span', { class: 'muted' }, x.why))))
          );
        }
        prevWrap.replaceChildren(...parts);
      } catch (e) { prevWrap.replaceChildren(el('div', { class: 'text-danger' }, e.message)); }
    }
    stratSel.addEventListener('change', runPreview);
    bSel.addEventListener('change', runPreview);

    openDialog({
      title: '智能自动分配（预览模式）',
      description: '仅针对「报到中且必缴四项已齐」的未分宿学生；预览不会改动数据库，确认后一次事务提交',
      size: 'lg',
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'row', style: 'gap:8px' }, el('label', { class: 'muted' }, '策略：'), stratSel, el('label', { class: 'muted' }, '楼栋：'), bSel),
        prevWrap
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '确认执行分配', variant: 'primary', iconName: 'sparkles',
          onClick: async () => {
            if (!lastPreview || !lastPreview.assigned) { toast('没有可分配的学生', 'warn'); return false; }
            try {
              const r = await api('/api/dorm/auto', { dry_run: false, strategy: stratSel.value, building: bSel.value });
              celebrate();
              sfx('ok');
              toast(`自动分配完成：成功 ${r.assigned} 人`, 'ok');
              await reload();
            } catch (e) { toast(e.message, 'err'); return false; }
          },
        },
      ],
    });
    runPreview();
  }

  /* ---- 房间右侧抽屉 ---- */
  async function openRoomDrawer(dormId) {
    const dlg = openDrawer({ title: '加载宿舍…', size: 'md' });
    async function renderRoom() {
      const rm = data.dorms.find(d => d.id === Number(dormId));
      if (!rm) { dlg.close(); return; }
      const occ = data.occupants.filter(o => o.dorm_id === rm.id);
      const compatPending = data.pending.filter(p => p.sex === rm.sex);
      const freeBeds = Math.max(0, rm.beds - rm.used);
      let hist = [];
      try { hist = (await api(`/api/dorm/history?dorm_id=${rm.id}`, undefined, 'GET', { silent: true })).rows || []; } catch {}

      const pendSel = el('select', { class: 'select select-sm', style: 'flex:1' },
        compatPending.length
          ? compatPending.map(p => el('option', { value: p.id }, `${p.name}（${p.class_name || '未分班'} · ${p.fee_ok ? '已缴齐' : '未齐'}）`))
          : el('option', { value: '' }, `暂无待分宿${rm.sex}生`)
      );

      dlg.update({
        title: `${rm.building} · ${rm.room}`,
        subtitle: `${rm.floor} 层 · ${rm.sex}生宿舍 · 已住 ${rm.used}/${rm.beds} 床${rm.note ? ` · 备注：${rm.note}` : ''}`,
        badges: [
          rm.bad ? pill(`不可用${rm.note ? ' · ' + rm.note : ''}`, 'danger') : pill(freeBeds ? `空 ${freeBeds} 床` : '已满', freeBeds ? 'ok' : 'neutral'),
        ],
        actions: canManage ? [
          btn('编辑', { size: 'sm', variant: 'outline', iconName: 'pencil', onClick: () => openDormModal(rm, renderRoom) }),
          btn(rm.bad ? '恢复可用' : '标为不可用', {
            size: 'sm', variant: rm.bad ? 'outline' : 'destructive-outline',
            onClick: async () => {
              if (rm.bad) {
                await api('/api/dorms/save', { ...rm, bad: false, note: '' });
                toast('已恢复可用', 'ok');
                await reload();
                renderRoom();
                return;
              }
              const rInp = el('input', { class: 'input', value: rm.note || '厕所', placeholder: '如 厕所 / 水房 / 维修中' });
              openDialog({
                title: `标为不可用：${rm.building} ${rm.room}`,
                description: '标为不可用后将禁止分配学生且不计入空床数',
                content: el('div', { class: 'stack-sm' },
                  el('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap' },
                    ...['厕所', '水房', '杂物间', '宿管室', '维修中'].map(rs => el('button', {
                      type: 'button', class: 'qp-btn', style: 'padding:2px 9px;font-size:12px',
                      onclick: () => { rInp.value = rs; },
                    }, rs))
                  ),
                  el('div', { class: 'field' }, el('label', {}, '不可用原因'), rInp)
                ),
                actions: [
                  { label: '取消', variant: 'outline' },
                  {
                    label: '确认标为不可用', variant: 'destructive',
                    onClick: async () => {
                      await api('/api/dorms/save', { ...rm, bad: true, note: rInp.value.trim() || '不可用' });
                      toast('已标为不可用', 'ok');
                      await reload();
                      renderRoom();
                    },
                  },
                ],
              });
            },
          }),
        ] : [],
        body: [
          el('div', { class: 'stack-sm' },
            el('h3', { class: 'panel-title' }, `在住学生（${occ.length} 人）`),
            occ.length ? el('div', { class: 'table-wrap' }, el('table', { class: 'tbl' },
              el('thead', {}, el('tr', {}, el('th', {}, '姓名'), el('th', {}, '班级'), el('th', {}, '状态'), el('th', {}, '经办'), el('th', {}, '操作'))),
              el('tbody', {}, occ.map(o => el('tr', {},
                el('td', {}, canViewStu
                  ? el('button', { type: 'button', class: 'link-btn', onclick: () => { dlg.close(); state.openStudentDrawer && state.openStudentDrawer(o.student_id, { tab: 'dorm' }); } }, o.name)
                  : el('strong', {}, o.name)),
                el('td', {}, o.class_name || '未分班'),
                el('td', {}, pill(o.status, statusTone(o.status))),
                el('td', { class: 'muted nowrap' }, opText(o)),
                el('td', { class: 'nowrap' }, el('div', { class: 'row', style: 'gap:4px' },
                  btn('调宿', { size: 'sm', variant: 'outline', onClick: () => openSwapDialog(o, renderRoom) }),
                  btn('退床', {
                    size: 'sm', variant: 'destructive-outline',
                    onClick: async () => {
                      if (!(await askConfirm('办理退床？', `将 ${o.name} 移出 ${rm.building} ${rm.room}？`, { danger: true }))) return;
                      try { await api('/api/dorm/unassign', { student_id: o.student_id }); toast('已退床', 'ok'); await reload(); renderRoom(); }
                      catch (e) { toast(e.message, 'err'); }
                    },
                  })
                ))
              )))
            )) : el('p', { class: 'muted' }, '当前房间空置')
          ),
          !rm.bad && freeBeds > 0 ? el('div', { class: 'stack-sm', style: 'padding:12px;background:var(--muted);border-radius:var(--radius)' },
            el('strong', { style: 'font-size:var(--text-sm)' }, `快捷安排${rm.sex}生入住`),
            el('div', { class: 'row', style: 'gap:8px' },
              pendSel,
              btn('安排入住', {
                size: 'sm', disabled: !compatPending.length,
                onClick: async () => {
                  try {
                    await api('/api/dorm/assign', { student_id: Number(pendSel.value), dorm_id: rm.id });
                    sfx('ok');
                    toast('已安排入住', 'ok');
                    await reload();
                    renderRoom();
                  } catch (e) { toast(e.message, 'err'); }
                },
              })
            )
          ) : null,
          el('div', { class: 'row', style: 'gap:8px' },
            btn('打印本房门贴', { size: 'sm', variant: 'outline', iconName: 'printer', onClick: () => printDormDoorCards([rm], occ) }),
            canManage && occ.length === 0 ? btn('删除宿舍', {
              size: 'sm', variant: 'destructive-outline', iconName: 'trash',
              onClick: async () => {
                if (!(await askConfirm('删除宿舍？', `${rm.building} ${rm.room}`, { danger: true }))) return;
                await api('/api/dorms/delete', { id: rm.id });
                toast('已删除', 'ok');
                dlg.close();
                await reload();
              },
            }) : null
          ),
          el('hr', { class: 'divider', style: 'margin:4px 0' }),
          el('h3', { class: 'panel-title' }, `本房入住历史（${hist.length} 条）`),
          hist.length ? el('div', { class: 'timeline' }, ...hist.slice(0, 15).map(h => el('div', { class: 'tl-item' },
            el('span', { class: 'tl-dot', style: h.active ? '' : 'background:var(--muted-foreground)' }),
            el('div', { style: 'flex:1' },
              el('div', { class: 'row-between' }, el('strong', {}, h.name || `#${h.student_id}`), pill(h.active ? '在住' : '已离', h.active ? 'ok' : 'neutral')),
              el('div', { class: 'muted num' }, `${fmtDT(h.at)} · ${opText(h)}`)
            )
          ))) : el('p', { class: 'muted' }, '暂无历史记录')
        ],
      });
    }
    await renderRoom();
  }

  function openSwapDialog(occA, onDone) {
    const others = data.occupants.filter(o => o.sex === occA.sex && o.student_id !== occA.student_id && o.dorm_id !== occA.dorm_id);
    const rooms = data.dorms.filter(d => !d.bad && d.sex === occA.sex && d.id !== occA.dorm_id && d.used < d.beds);
    const modeSel = el('select', { class: 'select select-sm' },
      el('option', { value: 'move' }, '移入其他空床'),
      el('option', { value: 'swap' }, '与另一位同性学生互换')
    );
    const roomSel = el('select', { class: 'select' },
      rooms.length ? rooms.map(d => el('option', { value: d.id }, `${d.building} ${d.floor}层 ${d.room}（${d.used}/${d.beds}）`)) : el('option', { value: '' }, '无可用空床')
    );
    const stuSel = el('select', { class: 'select', hidden: true },
      others.length ? others.map(o => el('option', { value: o.student_id }, `${o.name}（${o.building} ${o.room} · ${o.class_name || '未分班'}）`)) : el('option', { value: '' }, '无其他同性在住生')
    );
    modeSel.addEventListener('change', () => {
      const sw = modeSel.value === 'swap';
      roomSel.hidden = sw;
      stuSel.hidden = !sw;
    });
    openDialog({
      title: `调宿 / 互换：${occA.name}`,
      description: `当前位于 ${occA.building} ${occA.room}（仅限同性别操作）`,
      content: el('div', { class: 'stack-sm' }, modeSel, roomSel, stuSel),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '确认执行', variant: 'primary',
          onClick: async () => {
            try {
              if (modeSel.value === 'move') {
                if (!roomSel.value) return false;
                await api('/api/dorm/assign', { student_id: occA.student_id, dorm_id: Number(roomSel.value) });
              } else {
                if (!stuSel.value) return false;
                await api('/api/dorm/swap', { a: occA.student_id, b: Number(stuSel.value) });
              }
              sfx('ok');
              toast('调宿成功', 'ok');
              await reload();
              if (onDone) onDone();
            } catch (e) { toast(e.message, 'err'); return false; }
          },
        },
      ],
    });
  }

  /* ---- 渲染三视图 ---- */
  function renderSummary() {
    const total = data.dorms.reduce((a, d) => a + d.beds, 0);
    const used = data.dorms.reduce((a, d) => a + d.used, 0);
    const freeM = data.dorms.filter(d => d.sex === '男' && !d.bad).reduce((a, d) => a + Math.max(0, d.beds - d.used), 0);
    const freeF = data.dorms.filter(d => d.sex === '女' && !d.bad).reduce((a, d) => a + Math.max(0, d.beds - d.used), 0);
    const readyPend = data.pending.filter(p => p.fee_ok).length;
    summaryWrap.replaceChildren(
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '宿舍总间数'), el('div', { class: 'kpi-val' }, `${data.dorms.length}`), el('div', { class: 'kpi-sub num' }, `不可用 ${data.dorms.filter(d => d.bad).length} 间`)),
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '床位占用'), el('div', { class: 'kpi-val' }, `${used}/${total}`), el('div', { class: 'kpi-sub num' }, `入住率 ${total ? Math.round(used / total * 100) : 0}%`)),
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '男生空床'), el('div', { class: 'kpi-val' }, `${freeM}`)),
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '女生空床'), el('div', { class: 'kpi-val' }, `${freeF}`)),
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '待分宿学生'), el('div', { class: 'kpi-val' }, `${data.pending.length}`), el('div', { class: 'kpi-sub num' }, `其中已缴齐 ${readyPend} 人`))
    );
  }

  function renderGridView() {
    const buildings = [...new Set(data.dorms.map(d => d.building).filter(Boolean))].sort();
    if (activeBuilding && !buildings.includes(activeBuilding)) activeBuilding = '';
    if (!activeBuilding && buildings.length) activeBuilding = buildings[0];

    const occByDorm = new Map();
    for (const o of data.occupants) {
      if (!occByDorm.has(o.dorm_id)) occByDorm.set(o.dorm_id, []);
      occByDorm.get(o.dorm_id).push(o);
    }

    // 左侧待分宿队列
    const pKw = el('input', { type: 'search', class: 'input input-sm', placeholder: '搜待分宿姓名/班级…', style: 'width:100%' });
    const pList = el('div', { class: 'pend-list' });
    const pBanner = el('div', { class: 'notice', 'data-tone': 'info', hidden: true });

    const renderPending = () => {
      if (pickedPending && !data.pending.some(x => x.id === pickedPending.id)) pickedPending = null;
      pBanner.hidden = !pickedPending;
      if (pickedPending) {
        pBanner.replaceChildren(
          el('span', {}, `已选 `, el('strong', {}, pickedPending.name), `（${pickedPending.sex}），点击右侧高亮房间即可入住`),
          el('div', { class: 'row', style: 'gap:6px' },
            btn('同班秒分', {
              size: 'sm',
              onClick: async () => {
                try {
                  const r = await api('/api/dorm/quick-assign', { student_id: pickedPending.id, strategy: 'class', building: activeBuilding });
                  sfx('ok');
                  toast(`${pickedPending.name} → ${r.dorm.building} ${r.dorm.room}`, 'ok');
                  pickedPending = null;
                  reload();
                } catch (e) { toast(e.message, 'err'); }
              },
            }),
            btn('取消', { size: 'sm', variant: 'ghost', onClick: () => { pickedPending = null; renderPending(); renderFloors(); } })
          )
        );
      }
      const list = data.pending.filter(p => {
        if (pendQuick === 'ready' && !p.fee_ok) return false;
        if (pendQuick === 'unpaid' && p.fee_ok) return false;
        return matchKw(pKw.value, p.name, p.class_name, p.sex, p.phone);
      });
      if (!list.length) {
        pList.replaceChildren(el('p', { class: 'muted', style: 'text-align:center;padding:18px 0' }, data.pending.length ? '无匹配待分宿学生' : '所有学生均已分配宿舍'));
        return;
      }
      pList.replaceChildren(...list.map(p => el('button', {
        type: 'button',
        class: pickedPending && pickedPending.id === p.id ? 'pend-item is-picked' : 'pend-item',
        onclick: () => {
          pickedPending = (pickedPending && pickedPending.id === p.id) ? null : p;
          renderPending();
          renderFloors();
        },
      },
        el('div', { class: 'row-between' },
          el('strong', {}, p.name, el('span', { class: 'muted', style: 'margin-left:5px;font-weight:400' }, p.sex)),
          p.fee_ok ? pill('已缴齐', 'ok') : pill(`${p.req_paid}/4`, 'warn')
        ),
        el('div', { class: 'muted', style: 'font-size:12px' }, `${p.class_name || '未分班'} · ${p.status}`)
      )));
    };
    pKw.addEventListener('input', renderPending);

    // 右侧房态图
    const floorHost = el('div');
    const rmSearch = el('input', { type: 'search', class: 'input input-sm', placeholder: '筛选房号/学生…', style: 'width:160px' });
    const renderFloors = () => {
      if (!data.dorms.length) {
        floorHost.replaceChildren(emptyState('building-2', '还没有创建宿舍', canManage ? '点击右上角「批量建楼」即可 3 秒生成整栋楼房态' : '请联系宿管或校长创建宿舍'));
        return;
      }
      const list = data.dorms.filter(d => {
        if (activeBuilding && d.building !== activeBuilding) return false;
        const names = (occByDorm.get(d.id) || []).map(o => o.name).join(' ');
        return matchKw(rmSearch.value, d.room, `${d.floor}层`, d.sex, names, d.note);
      });
      const byFloor = new Map();
      for (const d of list) {
        if (!byFloor.has(d.floor)) byFloor.set(d.floor, []);
        byFloor.get(d.floor).push(d);
      }
      const floors = [...byFloor.keys()].sort((a, b) => a - b);
      if (!floors.length) {
        floorHost.replaceChildren(emptyState('search', '该楼栋下没有匹配的房间'));
        return;
      }
      floorHost.replaceChildren(...floors.map(fl => {
        const rms = byFloor.get(fl);
        const freeN = rms.filter(d => !d.bad).reduce((a, d) => a + Math.max(0, d.beds - d.used), 0);
        return el('div', { class: 'floor-band' },
          el('h3', { class: 'floor-title num' }, `${activeBuilding || ''} · ${fl} 层`, el('span', { class: 'muted' }, `${rms.length} 间 · 空 ${freeN} 床`)),
          el('div', { class: 'room-grid' }, ...rms.map(d => {
            const occ = occByDorm.get(d.id) || [];
            const full = !d.bad && d.used >= d.beds;
            const compat = pickedPending && !d.bad && !full && d.sex === pickedPending.sex;
            const dim = pickedPending && !compat;
            const cls = [
              'room-card',
              d.sex === '男' ? 'is-male' : 'is-female',
              full ? 'is-full' : '',
              d.bad ? 'is-bad' : '',
              compat ? 'is-target' : '',
              dim ? 'is-dim' : '',
            ].filter(Boolean).join(' ');
            return el('button', {
              type: 'button', class: cls,
              onclick: async () => {
                if (compat && pickedPending) {
                  try {
                    await api('/api/dorm/assign', { student_id: pickedPending.id, dorm_id: d.id });
                    sfx('ok');
                    toast(`已将 ${pickedPending.name} 分入 ${d.building} ${d.room}`, 'ok');
                    pickedPending = null;
                    reload();
                  } catch (e) { toast(e.message, 'err'); }
                } else {
                  openRoomDrawer(d.id);
                }
              },
            },
              el('div', { class: 'room-head' },
                el('span', { class: 'room-no' }, d.room),
                el('span', { class: 'muted num', style: 'font-size:12px' }, d.bad ? '不可用' : `${d.sex} ${d.used}/${d.beds}`)
              ),
              el('div', { class: 'bed-dots' }, ...Array.from({ length: d.beds }, (_, i) => el('i', { class: i < d.used ? 'bed-dot is-used' : 'bed-dot' }))),
              el('div', { class: 'room-names' }, d.bad ? (d.note || '不可用') : (occ.map(o => o.name).join('、') || '空房'))
            );
          }))
        );
      }));
    };
    rmSearch.addEventListener('input', renderFloors);

    const bTabs = buildings.length ? quickPillsBar(
      buildings.map(b => ({ key: b, label: b, count: data.dorms.filter(d => d.building === b).length })),
      activeBuilding,
      (b) => { activeBuilding = b; setHashParams({ view: viewMode, b }); renderGridView(); }
    ) : null;

    const pSeg = segControl([
      { value: 'all', label: `全部(${data.pending.length})` },
      { value: 'ready', label: `已缴齐(${data.pending.filter(p => p.fee_ok).length})` },
      { value: 'unpaid', label: '未齐' },
    ], pendQuick, v => { pendQuick = v; renderPending(); }, 'seg-sm');

    renderPending();
    renderFloors();

    stageWrap.replaceChildren(
      pBanner,
      el('div', { class: 'dorm-layout' },
        el('section', { class: 'panel stack-sm' },
          el('h2', { class: 'panel-title' }, '待分宿队列'),
          pSeg,
          pKw,
          pList
        ),
        el('section', { class: 'panel stack-sm' },
          el('div', { class: 'row-between' },
            bTabs || el('h2', { class: 'panel-title' }, '房态总览'),
            el('div', { class: 'row', style: 'gap:6px' },
              rmSearch,
              activeBuilding ? btn('打印本楼门贴', {
                size: 'sm', variant: 'outline', iconName: 'printer',
                onClick: () => printDormDoorCards(data.dorms.filter(d => d.building === activeBuilding), data.occupants, activeBuilding),
              }) : null
            )
          ),
          floorHost
        )
      )
    );
  }

  function renderOccView() {
    const kw = el('input', { type: 'search', class: 'input input-sm filter-kw', placeholder: '搜索姓名、班级、手机、楼栋、宿舍或经办人…' });
    const bSel = el('select', { class: 'select select-sm' });
    const sxSel = el('select', { class: 'select select-sm' }, el('option', { value: '' }, '全部性别'), el('option', { value: '男' }, '男'), el('option', { value: '女' }, '女'));
    const clSel = el('select', { class: 'select select-sm' });
    const stSel = el('select', { class: 'select select-sm' }, el('option', { value: '' }, '全部状态'), ...STUDENT_STATUSES.map(s => el('option', { value: s }, s)));
    fillSelect(bSel, '全部楼栋', [...new Set(data.dorms.map(d => d.building).filter(Boolean))].sort());
    fillSelect(clSel, '全部班级', [...new Set(data.occupants.map(o => o.class_name).filter(Boolean))].sort(), [['__none__', '未分班']]);

    const dt = createDataTable({
      rowId: o => o.student_id,
      columns: [
        { key: 'name', label: '姓名', sortable: true, render: o => canViewStu ? el('button', { type: 'button', class: 'link-btn', onclick: () => state.openStudentDrawer && state.openStudentDrawer(o.student_id, { tab: 'dorm' }) }, o.name) : el('strong', {}, o.name) },
        { key: 'sex', label: '性别', sortable: true },
        { key: 'class_name', label: '班级', sortable: true, render: o => o.class_name || el('span', { class: 'muted' }, '未分班') },
        { key: 'phone', label: '手机号', class: 'num nowrap', render: o => o.phone || '—' },
        { key: 'building', label: '楼栋', sortable: true },
        { key: 'floor', label: '楼层', sortable: true, class: 'num nowrap', render: o => `${o.floor} 层` },
        { key: 'room', label: '宿舍号', sortable: true, class: 'num nowrap', render: o => el('button', { type: 'button', class: 'link-btn', onclick: () => openRoomDrawer(o.dorm_id) }, o.room) },
        { key: 'status', label: '状态', sortable: true, render: o => pill(o.status, statusTone(o.status)) },
        { key: 'at', label: '分配时间', sortable: true, class: 'num muted nowrap', render: o => fmtDT(o.at) || '—' },
        { key: 'by_name', label: '经办人', class: 'muted nowrap', render: o => opText(o) },
        {
          key: 'ops', label: '操作', class: 'nowrap',
          render: o => el('div', { class: 'row', style: 'gap:4px' },
            btn('调宿', { size: 'sm', variant: 'outline', onClick: () => openSwapDialog(o) }),
            btn('退床', {
              size: 'sm', variant: 'destructive-outline',
              onClick: async () => {
                if (!(await askConfirm('办理退床？', `${o.name}（${o.building} ${o.room}）`, { danger: true }))) return;
                await api('/api/dorm/unassign', { student_id: o.student_id });
                toast('已退床', 'ok');
                reload();
              },
            })
          ),
        },
      ],
      emptyIcon: 'bed-double',
      emptyTitle: '暂无已分宿学生',
    });

    const getFiltered = () => data.occupants.filter(o => {
      if (bSel.value && o.building !== bSel.value) return false;
      if (sxSel.value && o.sex !== sxSel.value) return false;
      if (clSel.value === '__none__' && o.class_name) return false;
      if (clSel.value && clSel.value !== '__none__' && o.class_name !== clSel.value) return false;
      if (stSel.value && o.status !== stSel.value) return false;
      return matchKw(kw.value, o.name, o.class_name, o.phone, o.idcard_mask, o.building, o.room, `${o.floor}层`, o.by_name, o.by);
    });
    const refresh = () => dt.setRows(getFiltered(), { resetPage: true });
    kw.addEventListener('input', refresh);
    [bSel, sxSel, clSel, stSel].forEach(s => s.addEventListener('change', refresh));
    refresh();

    stageWrap.replaceChildren(el('section', { class: 'panel' },
      el('div', { class: 'panel-head' },
        el('h2', { class: 'panel-title' }, `学生分宿明细（${data.occupants.length} 人）`),
        el('div', { class: 'row', style: 'gap:6px' },
          btn('打印分宿表', {
            size: 'sm', variant: 'outline', iconName: 'printer',
            onClick: () => {
              const rows = getFiltered();
              printTableSheet('学生分宿名单', `共 ${rows.length} 人`, ['姓名', '性别', '班级', '楼栋', '楼层', '宿舍号', '手机号', '经办人'],
                rows.map(o => [o.name, o.sex, o.class_name || '未分班', o.building, o.floor, o.room, o.phone || '', opText(o)]));
            },
          }),
          canExport ? btn('导出 Excel', { size: 'sm', variant: 'outline', iconName: 'download', onClick: () => downloadFile('/api/report/dorm-assign?format=xlsx', '学生分宿名单.xlsx').catch(e => toast(e.message, 'err')) }) : null
        )
      ),
      el('div', { class: 'filter-bar' }, kw, bSel, sxSel, clSel, stSel, densityButton()),
      dt.el
    ));
  }

  function renderRoomsView() {
    const occByDorm = new Map();
    for (const o of data.occupants) {
      if (!occByDorm.has(o.dorm_id)) occByDorm.set(o.dorm_id, []);
      occByDorm.get(o.dorm_id).push(o.name);
    }
    const kw = el('input', { type: 'search', class: 'input input-sm filter-kw', placeholder: '搜楼栋、房号、在住学生或备注…' });
    const bSel = el('select', { class: 'select select-sm' });
    const sxSel = el('select', { class: 'select select-sm' }, el('option', { value: '' }, '全部性别'), el('option', { value: '男' }, '男'), el('option', { value: '女' }, '女'));
    const stSel = el('select', { class: 'select select-sm' }, el('option', { value: '' }, '全部状态'), el('option', { value: 'free' }, '有空床'), el('option', { value: 'full' }, '已满'), el('option', { value: 'bad' }, '不可用'));
    fillSelect(bSel, '全部楼栋', [...new Set(data.dorms.map(d => d.building).filter(Boolean))].sort());

    const dt = createDataTable({
      columns: [
        { key: 'building', label: '楼栋', sortable: true },
        { key: 'floor', label: '楼层', sortable: true, class: 'num', render: d => `${d.floor} 层` },
        { key: 'room', label: '宿舍号', sortable: true, class: 'num', render: d => el('button', { type: 'button', class: 'link-btn', onclick: () => openRoomDrawer(d.id) }, d.room) },
        { key: 'sex', label: '性别', sortable: true },
        { key: 'used', label: '已住/床位', sortable: true, class: 'num', render: d => `${d.used} / ${d.beds}` },
        { key: 'bad', label: '状态', sortable: true, render: d => d.bad ? pill(d.note ? `不可用·${d.note}` : '不可用', 'danger') : pill(d.used >= d.beds ? '已满' : '可用', d.used >= d.beds ? 'neutral' : 'ok') },
        { key: 'occ', label: '在住学生', class: 'muted', render: d => (occByDorm.get(d.id) || []).join('、') || '空' },
        { key: 'note', label: '备注', class: 'muted', render: d => d.note || '' },
        {
          key: 'ops', label: '操作', class: 'nowrap',
          render: d => el('div', { class: 'row', style: 'gap:4px' },
            btn('详情', { size: 'sm', variant: 'outline', onClick: () => openRoomDrawer(d.id) }),
            canManage ? btn('编辑', { size: 'sm', variant: 'outline', onClick: () => openDormModal(d) }) : null
          ),
        },
      ],
      emptyIcon: 'building-2',
      emptyTitle: '暂无匹配宿舍',
    });
    const refresh = () => dt.setRows(data.dorms.filter(d => {
      if (bSel.value && d.building !== bSel.value) return false;
      if (sxSel.value && d.sex !== sxSel.value) return false;
      if (stSel.value === 'free' && (d.bad || d.used >= d.beds)) return false;
      if (stSel.value === 'full' && (d.bad || d.used < d.beds)) return false;
      if (stSel.value === 'bad' && !d.bad) return false;
      return matchKw(kw.value, d.building, d.room, `${d.floor}层`, (occByDorm.get(d.id) || []).join(' '), d.note);
    }), { resetPage: true });
    kw.addEventListener('input', refresh);
    [bSel, sxSel, stSel].forEach(s => s.addEventListener('change', refresh));
    refresh();

    stageWrap.replaceChildren(el('section', { class: 'panel' },
      el('div', { class: 'filter-bar' }, kw, bSel, sxSel, stSel, densityButton()),
      dt.el
    ));
  }

  function renderView() {
    setHashParams({ view: viewMode === 'grid' ? '' : viewMode, b: activeBuilding });
    if (viewMode === 'grid') renderGridView();
    else if (viewMode === 'occ') renderOccView();
    else renderRoomsView();
  }

  async function reload(silent = false) {
    const my = ++loadSeq;
    try {
      const j = await api('/api/dorms', undefined, 'GET', { silent });
      if (my !== loadSeq) return;
      data = { dorms: j.dorms || [], occupants: j.occupants || [], pending: j.pending || [] };
      renderSummary();
      renderView();
    } catch (e) {
      if (my !== loadSeq) return;
      toast(e.message, 'err');
    }
  }

  const modeSeg = segControl([
    { value: 'grid', label: '房态图', iconName: 'grid' },
    { value: 'occ', label: '分宿明细', iconName: 'users' },
    { value: 'rooms', label: '房间列表', iconName: 'list' },
  ], viewMode, (v) => { viewMode = v; renderView(); });

  state.openDormDrawer = (did) => openRoomDrawer(did);
  const unsub = onDataChange(['dorms', 'students', 'fees'], () => reload(true));
  state.cleanup = () => { unsub(); state.openDormDrawer = null; };

  const actions = [
    modeSeg,
    btn('智能自动分配', { variant: 'outline', iconName: 'sparkles', onClick: openAutoAssignDialog }),
    canManage ? btn('单间补充', { variant: 'outline', iconName: 'plus', onClick: () => openDormModal(null) }) : null,
    canManage ? btn('新建宿舍', { iconName: 'building-2', onClick: openSmartDormBuilder }) : null,
  ].filter(Boolean);

  m.append(
    pageHeader('宿舍楼控', '点击「新建宿舍」填楼号/楼层/男女即可智能生成房号，支持将厕所/水房等一键标为不可用或跳过', actions),
    el('div', { class: 'stack' }, summaryWrap, stageWrap)
  );
  await reload(false);

  const preAssign = Number(hp.get('assign') || 0);
  if (preAssign) {
    const hit = data.pending.find(p => p.id === preAssign);
    if (hit) { pickedPending = hit; viewMode = 'grid'; modeSeg.setValue('grid'); renderView(); }
  }
  const preRoom = Number(hp.get('room') || 0);
  if (preRoom) openRoomDrawer(preRoom);
}
