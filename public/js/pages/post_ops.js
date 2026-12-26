// 后期管理统一中心（v4.4.0：维修管理 + 巡查记录 + 问题上报 + 离校办理）
import {
  api, state, has, fmtDT, todaySh,
  getCampusItems, getClassItems, getHashParams, onDataChange,
} from '../api.js';
import {
  el, btn, pill, emptyState, openDialog, askConfirm, toast,
  pickStudent, matchKw, segControl, quickPillsBar, runAction,
} from '../ui.js';
import { icon } from '../icons.js';
import { createPhotoUploader, openImageLightbox } from '../photo_uploader.js';
import { departure } from './departure.js';
import { sfx } from '../fx.js';

const ISSUE_CATEGORIES = ['纪律', '安全', '卫生', '教学', '宿舍', '餐饮', '心理', '其他'];
const PATROL_SLOTS = ['早查', '午查', '晚查', '夜查', '专项'];
const CLASS_PATROL_SLOTS = ['早读', '正课', '午自习', '晚自习', '专项'];
const REPAIR_STATUS_META = {
  open: { label: '待维修', cls: 'ops-status-open' },
  hold: { label: '暂缓待料', cls: 'ops-status-hold' },
  fixed: { label: '已结案', cls: 'ops-status-fixed' },
};
const ISSUE_STATUS_META = {
  open: { label: '待处理', cls: 'ops-status-open' },
  in_progress: { label: '跟进中', cls: 'ops-status-hold' },
  resolved: { label: '已解决', cls: 'ops-status-fixed' },
  closed: { label: '已关闭', cls: 'ops-status-fixed' },
};
const ISSUE_PRIO_META = {
  urgent: { label: '紧急', cls: 'ops-prio-urgent' },
  high: { label: '高', cls: 'ops-prio-high' },
  normal: { label: '普通', cls: 'ops-prio-normal' },
  low: { label: '低', cls: 'ops-prio-low' },
};

function setTabInHash(tabKey) {
  const qs = getHashParams();
  qs.set('tab', tabKey);
  const base = (location.hash || '').split('?')[0] === '#campus-ops' ? '#campus-ops' : '#ops';
  const next = `${base}?${qs.toString()}`;
  if (location.hash !== next) history.replaceState(null, '', next);
  if (typeof state.syncNavHighlight === 'function') state.syncNavHighlight();
}

function setCampusInHash(campus) {
  const qs = getHashParams();
  if (campus) qs.set('campus', campus);
  else qs.delete('campus');
  const base = (location.hash || '').split('?')[0] === '#campus-ops' ? '#campus-ops' : '#ops';
  const qStr = qs.toString();
  const next = qStr ? `${base}?${qStr}` : base;
  if (location.hash !== next) history.replaceState(null, '', next);
}

function buildCampusBar(host, campusItems, activeCampus, onSelect) {
  const names = (campusItems || []).map(c => c.name).filter(Boolean);
  if (activeCampus && !names.includes(activeCampus)) names.push(activeCampus);
  if (!names.length) {
    host.hidden = true;
    host.replaceChildren();
    return;
  }
  host.hidden = false;
  host.replaceChildren(quickPillsBar([
    { key: '', label: '全部校区' },
    ...names.map(nm => ({ key: nm, label: nm })),
  ], activeCampus, onSelect));
}

function buildThumb(url, caption) {
  if (!url) return null;
  return el('img', {
    class: 'ops-thumb',
    src: url,
    alt: caption || '照片',
    title: `${caption || '照片'}（点击放大）`,
    loading: 'lazy',
    onclick: () => openImageLightbox(url, caption || '照片预览'),
  });
}

/* ============================================================================
 * 页签 1：维修管理（上报 / 暂缓待料 / 完工必填照结案 / 删除）
 * ============================================================================ */
async function mountRepairsTab(host) {
  const canReport = has('repair.report');
  const canHandle = has('repair.handle');
  const canDeleteRepair = has(['dorm.manage', 'patrol.assign', 'admin.users']);

  let activeCampus = getHashParams().get('campus') || '';
  let statusFilter = '';
  let kw = '';
  let campusItems = [];
  let items = [];
  let summary = { open: 0, hold: 0, fixed: 0, total: 0 };
  let loadSeq = 0;

  const campusBarHost = el('div');
  const kpiHost = el('div', { class: 'grid-kpi' });
  const barHost = el('div');
  const listHost = el('div');

  async function openReportRepairDialog() {
    const campusNames = campusItems.map(c => c.name).filter(Boolean);
    const defCp = activeCampus || campusNames[0] || '';
    const cpSel = el('select', { class: 'select' },
      ...campusNames.map(nm => el('option', { value: nm, selected: nm === defCp }, nm)),
      el('option', { value: '', selected: defCp === '' }, '未归属校区')
    );
    let locType = 'dorm';
    const dormSel = el('select', { class: 'select' }, el('option', { value: '' }, '选择宿舍（可选）'));
    const clsroomSel = el('select', { class: 'select', hidden: true }, el('option', { value: '' }, '选择教室（可选）'));
    const bInp = el('input', { class: 'input', maxlength: 40, placeholder: '楼栋/区域（如 1号楼）' });
    const rInp = el('input', { class: 'input', maxlength: 40, placeholder: '房号/位置（如 101 / 走廊灯）' });
    const descInp = el('textarea', { class: 'input', rows: 3, maxlength: 500, placeholder: '请简要描述故障现象（必填，如空调不制冷/门锁松动）' });
    const uploader = createPhotoUploader({ module: 'repair', campus: defCp, label: '故障现场照片' });

    let dormList = [];
    let crList = [];

    const loadLocOpts = async () => {
      const cp = cpSel.value;
      const qs = cp ? `?campus=${encodeURIComponent(cp)}` : '';
      const canDormList = has(['dorm.view', 'dorm.manage', 'dorm.assign']);
      const canCrList = has(['classroom.view', 'classroom.manage', 'classroom.assign', 'student.edit', 'report.view']);
      try {
        const [dRes, cRes] = await Promise.all([
          canDormList ? api('/api/dorms' + qs, undefined, 'GET', { silent: true }).catch(() => ({ dorms: [] })) : Promise.resolve({ dorms: [] }),
          canCrList ? api('/api/classrooms' + qs, undefined, 'GET', { silent: true }).catch(() => ({ classrooms: [] })) : Promise.resolve({ classrooms: [] }),
        ]);
        dormList = dRes.dorms || [];
        crList = cRes.classrooms || [];
        dormSel.replaceChildren(
          el('option', { value: '' }, '快速选择宿舍（也可手填下方）'),
          ...dormList.map(d => el('option', { value: String(d.id) }, `${d.building} ${d.room}（${d.floor}层）`))
        );
        clsroomSel.replaceChildren(
          el('option', { value: '' }, '快速选择教室（也可手填下方）'),
          ...crList.map(cr => el('option', { value: String(cr.id) }, `${cr.name}${cr.location ? `（${cr.location}）` : ''}`))
        );
      } catch {}
    };
    dormSel.addEventListener('change', () => {
      const hit = dormList.find(d => String(d.id) === dormSel.value);
      if (hit) { bInp.value = hit.building || ''; rInp.value = hit.room || ''; }
    });
    clsroomSel.addEventListener('change', () => {
      const hit = crList.find(cr => String(cr.id) === clsroomSel.value);
      if (hit) { bInp.value = hit.location || hit.name || ''; rInp.value = hit.name || ''; }
    });
    cpSel.addEventListener('change', () => {
      uploader.setCampus(cpSel.value);
      loadLocOpts();
    });

    const locSeg = segControl([
      { value: 'dorm', label: '宿舍' },
      { value: 'classroom', label: '教室' },
      { value: 'public', label: '公共区' },
    ], locType, (v) => {
      locType = v;
      dormSel.hidden = v !== 'dorm';
      clsroomSel.hidden = v !== 'classroom';
    }, 'seg-sm');

    loadLocOpts();

    openDialog({
      title: '上报维修工单',
      description: '选择宿舍/教室或手填公共区位置，描述故障并可选拍现场照。',
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'grid-2' },
          el('div', { class: 'field' }, el('label', {}, '校区'), cpSel),
          el('div', { class: 'field' }, el('label', {}, '位置类型'), locSeg)
        ),
        dormSel,
        clsroomSel,
        el('div', { class: 'grid-2' },
          el('div', { class: 'field' }, el('label', {}, '楼栋 / 区域'), bInp),
          el('div', { class: 'field' }, el('label', {}, '房号 / 点位'), rInp)
        ),
        el('div', { class: 'field' }, el('label', {}, '故障描述（必填）'), descInp),
        uploader.el
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '提交报修',
          variant: 'primary',
          iconName: 'wrench',
          onClick: async ({ event }) => {
            if (uploader.isUploading()) { toast('照片正在上传，请稍候', 'warn'); return false; }
            const description = descInp.value.trim();
            if (!description) { toast('请填写故障描述', 'warn'); descInp.focus(); return false; }
            const r = await runAction(event && event.currentTarget, () => api('/api/repairs/report', {
              campus: cpSel.value,
              location_type: locType,
              dorm_id: locType === 'dorm' && dormSel.value ? Number(dormSel.value) : null,
              classroom_id: locType === 'classroom' && clsroomSel.value ? Number(clsroomSel.value) : null,
              building: bInp.value.trim(),
              room: rInp.value.trim(),
              description,
              report_media_id: uploader.getMediaId(),
            }), { okMsg: '维修工单已提交' });
            if (r === undefined) return false;
            sfx('ok');
            await reload(true);
          },
        },
      ],
    });
  }

  function openHoldDialog(item) {
    const reasonInp = el('input', {
      class: 'input',
      maxlength: 200,
      value: item.hold_reason || '',
      placeholder: '必填（如：缺少压缩机配件 / 需联系物业厂家）',
    });
    openDialog({
      title: `暂缓维修：${[item.building, item.room].filter(Boolean).join(' ') || '#' + item.id}`,
      content: el('div', { class: 'field' }, el('label', {}, '暂缓 / 待料原因（必填）'), reasonInp),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '确认暂缓',
          variant: 'primary',
          iconName: 'pause-circle',
          onClick: async ({ event }) => {
            const hold_reason = reasonInp.value.trim();
            if (!hold_reason) { toast('请填写暂缓原因', 'warn'); reasonInp.focus(); return false; }
            const r = await runAction(event && event.currentTarget, () => api('/api/repairs/hold', {
              id: item.id, hold_reason,
            }), { okMsg: '已标记为暂缓待料' });
            if (r === undefined) return false;
            await reload(true);
          },
        },
      ],
    });
    setTimeout(() => reasonInp.focus(), 30);
  }

  function openCompleteDialog(item) {
    const noteInp = el('textarea', { class: 'input', rows: 2, maxlength: 300, placeholder: '可选维修说明（如：已更换新开关并试机正常）' });
    const uploader = createPhotoUploader({
      module: 'repair',
      campus: item.campus || '',
      label: '完工现场照片（必填）',
      required: true,
    });
    openDialog({
      title: `确认修好结案：${[item.building, item.room].filter(Boolean).join(' ') || '#' + item.id}`,
      description: '结案前必须拍摄并上传 1 张完工验收照片。',
      content: el('div', { class: 'stack-sm' },
        uploader.el,
        el('div', { class: 'field' }, el('label', {}, '完工备注（可选）'), noteInp)
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '确认结案',
          variant: 'primary',
          iconName: 'check',
          onClick: async ({ event }) => {
            if (uploader.isUploading()) { toast('照片正在上传，请稍候', 'warn'); return false; }
            const fix_media_id = uploader.getMediaId();
            if (!fix_media_id) { toast('请先拍摄或上传完工照片', 'warn'); return false; }
            const r = await runAction(event && event.currentTarget, () => api('/api/repairs/complete', {
              id: item.id, fix_media_id, fix_note: noteInp.value.trim(),
            }), { okMsg: '维修已结案' });
            if (r === undefined) return false;
            sfx('ok');
            await reload(true);
          },
        },
      ],
    });
  }

  function render() {
    kpiHost.replaceChildren(
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '待维修'), el('div', { class: 'kpi-val' }, String(summary.open || 0))),
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '暂缓待料'), el('div', { class: 'kpi-val' }, String(summary.hold || 0))),
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '已结案'), el('div', { class: 'kpi-val' }, String(summary.fixed || 0)))
    );

    const kwInp = el('input', { type: 'search', class: 'input input-sm filter-kw', value: kw, placeholder: '搜楼栋/房号/故障/报修人/暂缓原因…' });
    kwInp.addEventListener('input', () => { kw = kwInp.value; renderCards(); });

    barHost.replaceChildren(el('section', { class: 'panel stack-sm' },
      el('div', { class: 'row-between gap-2', style: 'flex-wrap:wrap;align-items:center' },
        quickPillsBar([
          { key: '', label: '全部', count: summary.total || 0 },
          { key: 'open', label: '待维修', tone: 'warn', count: summary.open || 0 },
          { key: 'hold', label: '暂缓待料', tone: 'info', count: summary.hold || 0 },
          { key: 'fixed', label: '已结案', tone: 'ok', count: summary.fixed || 0 },
        ], statusFilter, (v) => { statusFilter = v; render(); }),
        el('div', { class: 'row gap-1', style: 'flex-wrap:wrap' },
          canReport ? btn('上报维修', { size: 'sm', variant: 'primary', iconName: 'plus', onClick: openReportRepairDialog }) : null,
          btn('刷新', { size: 'sm', variant: 'outline', iconName: 'refresh', onClick: () => reload(false) })
        )
      ),
      el('div', { class: 'filter-bar' }, kwInp)
    ));

    renderCards();
  }

  function renderCards() {
    const filtered = items.filter(it => {
      if (statusFilter && it.status !== statusFilter) return false;
      return matchKw(kw, it.campus, it.building, it.room, it.description, it.reported_by, it.hold_reason, it.fix_note, it.fixed_by);
    });
    if (!filtered.length) {
      listHost.replaceChildren(emptyState('wrench', '暂无维修工单', canReport ? '点击「上报维修」快速提交故障工单' : ''));
      return;
    }
    listHost.replaceChildren(el('div', { class: 'ops-grid' }, ...filtered.map(it => {
      const stMeta = REPAIR_STATUS_META[it.status] || { label: it.status, cls: 'ops-status-open' };
      const loc = [it.building, it.room].filter(Boolean).join(' ') || '公共区域';
      const thumbs = [
        buildThumb(it.report_media_url, `${loc} · 故障照`),
        buildThumb(it.fix_media_url, `${loc} · 完工照`),
      ].filter(Boolean);

      return el('article', { class: 'ops-card' },
        el('div', { class: 'ops-card-head' },
          el('div', { class: 'row gap-1', style: 'align-items:center;min-width:0' },
            icon('map-pin', 14),
            el('strong', { style: 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, loc)
          ),
          el('span', { class: stMeta.cls }, stMeta.label)
        ),
        el('div', { style: 'font-size:var(--text-sm);line-height:1.5;word-break:break-word' }, it.description),
        it.status === 'hold' && it.hold_reason ? el('div', { class: 'muted-sm', style: 'color:var(--tone-warn-fg, inherit)' }, `暂缓原因：${it.hold_reason}`) : null,
        it.status === 'fixed' && it.fix_note ? el('div', { class: 'muted-sm' }, `完工备注：${it.fix_note}`) : null,
        thumbs.length ? el('div', { class: 'ops-card-media' }, ...thumbs) : null,
        el('div', { class: 'ops-card-meta' },
          el('span', {}, `${it.campus ? it.campus + ' · ' : ''}报修：${it.reported_by_name || it.reported_by || '—'} · ${fmtDT(it.reported_at).slice(5, 16)}`),
          (it.fixed_by_name || it.fixed_by) ? el('span', {}, `结案：${it.fixed_by_name || it.fixed_by} · ${fmtDT(it.fixed_at).slice(5, 16)}`) : null
        ),
        (canHandle || canDeleteRepair) ? el('div', { class: 'row gap-1', style: 'flex-wrap:wrap;margin-top:4px' },
          canHandle && it.status === 'open' ? btn('暂缓并填原因', { size: 'sm', variant: 'outline', iconName: 'pause-circle', onClick: () => openHoldDialog(it) }) : null,
          canHandle && it.status !== 'fixed' ? btn('确认修好(拍完工照)', { size: 'sm', variant: 'primary', iconName: 'camera', onClick: () => openCompleteDialog(it) }) : null,
          canDeleteRepair ? btn('删除', {
            size: 'sm', variant: 'destructive-outline',
            onClick: async (e) => {
              const target = e && e.currentTarget;
              if (!(await askConfirm('删除维修工单？', `确认删除「${loc}」的维修工单？`, { danger: true }))) return;
              const r = await runAction(target, () => api('/api/repairs/delete', { id: it.id }), { okMsg: '已删除' });
              if (r !== undefined) await reload(true);
            },
          }) : null
        ) : null
      );
    })));
  }

  async function reload(silent = false) {
    const my = ++loadSeq;
    try {
      const qs = activeCampus ? `?campus=${encodeURIComponent(activeCampus)}` : '';
      const [j, cps] = await Promise.all([
        api('/api/repairs/list' + qs, undefined, 'GET', { silent }),
        getCampusItems(true).catch(() => campusItems),
      ]);
      if (my !== loadSeq) return;
      campusItems = cps || [];
      items = j.items || [];
      summary = j.summary || { open: 0, hold: 0, fixed: 0, total: 0 };
      buildCampusBar(campusBarHost, campusItems, activeCampus, (next) => { activeCampus = next; setCampusInHash(next); reload(false); });
      render();
    } catch (e) {
      if (my === loadSeq) toast(e.message, 'err');
    }
  }

  const unsub = onDataChange(['repairs', 'campuses'], () => reload(true));
  state.cleanup = () => unsub();
  host.replaceChildren(el('div', { class: 'stack' }, campusBarHost, kpiHost, barHost, listHost));
  await reload(false);
}

/* ============================================================================
 * 页签 2：巡查记录（分配巡查任务 + 现场拍照打卡 + 异常一键转报维修/问题）
 * ============================================================================ */
async function mountPatrolsTab(host) {
  const canAssign = has('patrol.assign');
  const canRecord = has('patrol.record');

  let activeCampus = getHashParams().get('campus') || '';
  let filterDate = '';
  let onlyMine = false;
  let campusItems = [];
  let tasks = [];
  let logs = [];
  let assignees = [];
  let summary = { pendingTasks: 0, doneTasks: 0, todayLogs: 0, abnormalLogs: 0 };
  let loadSeq = 0;

  const campusBarHost = el('div');
  const kpiHost = el('div', { class: 'grid-kpi' });
  const barHost = el('div');
  const taskHost = el('div', { class: 'stack-sm' });
  const logHost = el('div', { class: 'stack-sm' });

  function openAssignTaskDialog() {
    const campusNames = campusItems.map(c => c.name).filter(Boolean);
    const defCp = activeCampus || campusNames[0] || '';
    const cpSel = el('select', { class: 'select' },
      ...campusNames.map(nm => el('option', { value: nm, selected: nm === defCp }, nm)),
      el('option', { value: '', selected: defCp === '' }, '未归属校区')
    );
    const locInp = el('input', { class: 'input', maxlength: 60, placeholder: '如 1号宿舍楼 / 教学楼3层 / 食堂' });
    const slotInp = el('input', { class: 'input', maxlength: 30, value: '晚查', placeholder: '如 早查 / 午查 / 晚查 / 夜查' });
    const dateInp = el('input', { class: 'input', type: 'date', value: filterDate || todaySh() });
    const assSel = el('select', { class: 'select' },
      el('option', { value: '' }, '暂不指定执行人'),
      ...assignees.map(u => el('option', { value: String(u.id) }, `${u.name || u.username}${u.position_name ? `（${u.position_name}）` : ''}`))
    );
    const noteInp = el('input', { class: 'input', maxlength: 120, placeholder: '可选巡查重点提示' });

    openDialog({
      title: '分配巡查任务',
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'grid-2' },
          el('div', { class: 'field' }, el('label', {}, '校区'), cpSel),
          el('div', { class: 'field' }, el('label', {}, '日期'), dateInp)
        ),
        el('div', { class: 'field' }, el('label', {}, '巡查地点（必填）'), locInp),
        el('div', { class: 'row gap-1', style: 'flex-wrap:wrap;align-items:center' },
          el('span', { class: 'muted-sm' }, '快捷时段：'),
          ...PATROL_SLOTS.map(sl => el('button', {
            type: 'button', class: 'qp-btn', style: 'padding:2px 8px;font-size:12px',
            onclick: () => { slotInp.value = sl; },
          }, sl))
        ),
        el('div', { class: 'grid-2' },
          el('div', { class: 'field' }, el('label', {}, '时段（必填）'), slotInp),
          el('div', { class: 'field' }, el('label', {}, '指派巡查员'), assSel)
        ),
        el('div', { class: 'field' }, el('label', {}, '任务备注'), noteInp)
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '保存任务',
          variant: 'primary',
          iconName: 'clipboard-check',
          onClick: async ({ event }) => {
            const location = locInp.value.trim();
            const time_slot = slotInp.value.trim();
            if (!location) { toast('请填写巡查地点', 'warn'); locInp.focus(); return false; }
            if (!time_slot) { toast('请填写巡查时段', 'warn'); slotInp.focus(); return false; }
            const hitUser = assignees.find(u => String(u.id) === assSel.value);
            const r = await runAction(event && event.currentTarget, () => api('/api/patrols/task/save', {
              campus: cpSel.value,
              patrol_type: 'campus',
              location,
              time_slot,
              schedule_date: dateInp.value || todaySh(),
              assignee_id: hitUser ? hitUser.id : null,
              assignee_name: hitUser ? (hitUser.name || hitUser.username) : '',
              note: noteInp.value.trim(),
            }), { okMsg: '校园巡查任务已发布' });
            if (r === undefined) return false;
            sfx('ok');
            await reload(true);
          },
        },
      ],
    });
  }

  function openCheckinDialog(task = null) {
    const campusNames = campusItems.map(c => c.name).filter(Boolean);
    const defCp = task ? String(task.campus || '') : (activeCampus || campusNames[0] || '');
    const cpSel = el('select', { class: 'select', disabled: !!task },
      ...campusNames.map(nm => el('option', { value: nm, selected: nm === defCp }, nm)),
      el('option', { value: '', selected: defCp === '' }, '未归属校区')
    );
    const locInp = el('input', { class: 'input', maxlength: 60, value: task ? task.location : '', placeholder: '巡查地点（必填）' });
    const slotInp = el('input', { class: 'input', maxlength: 30, value: task ? task.time_slot : '晚查', placeholder: '时段' });
    const contentInp = el('textarea', { class: 'input', rows: 3, maxlength: 500, placeholder: '请记录现场情况（必填，如门禁正常/卫生整洁/发现异常）' });
    const uploader = createPhotoUploader({ module: 'patrol', campus: defCp, label: '巡查现场照片（选填，建议上传）', required: false });
    cpSel.addEventListener('change', () => uploader.setCampus(cpSel.value));

    let resultVal = 'normal';
    const escalateSel = el('select', { class: 'select select-sm' },
      el('option', { value: '' }, '不转报工单'),
      el('option', { value: 'repair' }, '一键同时转报「维修单」'),
      el('option', { value: 'issue' }, '一键同时转报「问题上报」')
    );
    const escWrap = el('div', { class: 'field', hidden: true }, el('label', {}, '异常处理联动'), escalateSel);
    const resSeg = segControl([
      { value: 'normal', label: '巡查正常', tone: 'ok' },
      { value: 'abnormal', label: '发现异常', tone: 'danger' },
    ], resultVal, (v) => {
      resultVal = v;
      escWrap.hidden = v !== 'abnormal';
    }, 'seg-sm');

    openDialog({
      title: task ? `任务打卡：${task.location}` : '校园巡查记录',
      description: '支持电脑端纯文字记录，或手机端随手拍上传现场照片；巡查人员与打卡时间由系统自动记录。',
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'grid-2' },
          el('div', { class: 'field' }, el('label', {}, '校区'), cpSel),
          el('div', { class: 'field' }, el('label', {}, '时段'), slotInp)
        ),
        el('div', { class: 'field' }, el('label', {}, '巡查地点（必填）'), locInp),
        uploader.el,
        el('div', { class: 'field' }, el('label', {}, '巡查结论'), resSeg),
        escWrap,
        el('div', { class: 'field' }, el('label', {}, '现场情况说明（必填）'), contentInp)
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '提交打卡',
          variant: 'primary',
          iconName: 'check',
          onClick: async ({ event }) => {
            if (uploader.isUploading()) { toast('照片正在上传，请稍候', 'warn'); return false; }
            const location = locInp.value.trim();
            const content = contentInp.value.trim();
            const media_id = uploader.getMediaId() || null;
            if (!location) { toast('请填写巡查地点', 'warn'); locInp.focus(); return false; }
            if (!content) { toast('请填写巡查说明', 'warn'); contentInp.focus(); return false; }
            const r = await runAction(event && event.currentTarget, () => api('/api/patrols/log/submit', {
              task_id: task ? task.id : null,
              campus: cpSel.value,
              patrol_type: 'campus',
              location,
              time_slot: slotInp.value.trim(),
              content,
              result: resultVal,
              media_id,
              escalate: resultVal === 'abnormal' ? escalateSel.value : '',
            }), { okMsg: (ret) => ret.escalated_type ? `打卡成功，已自动转报${ret.escalated_type === 'repair' ? '维修单' : '问题单'}` : '校园巡查打卡成功' });
            if (r === undefined) return false;
            sfx('ok');
            await reload(true);
          },
        },
      ],
    });
  }

  function render() {
    kpiHost.replaceChildren(
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '待巡查任务'), el('div', { class: 'kpi-val' }, String(summary.pendingTasks || 0))),
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '已完成任务'), el('div', { class: 'kpi-val' }, String(summary.doneTasks || 0))),
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '今日打卡'), el('div', { class: 'kpi-val' }, String(summary.todayLogs || 0))),
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '发现异常'), el('div', { class: 'kpi-val' }, String(summary.abnormalLogs || 0)))
    );

    const dateInp = el('input', { type: 'date', class: 'input input-sm', value: filterDate, 'aria-label': '按日期筛选巡查任务', placeholder: '选择巡查日期' });
    dateInp.addEventListener('change', () => { filterDate = dateInp.value; reload(false); });
    const mineChk = el('input', { type: 'checkbox', checked: onlyMine });
    mineChk.addEventListener('change', () => { onlyMine = mineChk.checked; reload(false); });

    barHost.replaceChildren(el('section', { class: 'panel row-between gap-2', style: 'flex-wrap:wrap;align-items:center' },
      el('div', { class: 'row gap-2', style: 'flex-wrap:wrap;align-items:center' },
        dateInp,
        el('label', { class: 'check-label' }, mineChk, '仅看我的任务')
      ),
      el('div', { class: 'row gap-1', style: 'flex-wrap:wrap' },
        canAssign ? btn('分配巡查任务', { size: 'sm', variant: 'outline', iconName: 'plus', onClick: openAssignTaskDialog }) : null,
        canRecord ? btn('现场巡查打卡', { size: 'sm', variant: 'primary', iconName: 'camera', onClick: () => openCheckinDialog(null) }) : null,
        btn('刷新', { size: 'sm', variant: 'outline', iconName: 'refresh', onClick: () => reload(false) })
      )
    ));

    // 待办任务卡
    taskHost.replaceChildren(
      el('h3', { class: 'panel-title', style: 'margin:0' }, `巡查任务（${tasks.length}）`),
      tasks.length ? el('div', { class: 'ops-grid' }, ...tasks.map(t => el('article', { class: 'ops-card' },
        el('div', { class: 'ops-card-head' },
          el('div', { class: 'row gap-1', style: 'align-items:center;min-width:0' },
            icon('map-pin', 14),
            el('strong', {}, t.location)
          ),
          el('span', { class: t.status === 'done' ? 'ops-status-fixed' : 'ops-status-open' }, t.status === 'done' ? '已完成' : '待打卡')
        ),
        el('div', { class: 'ops-card-meta' }, `${t.campus ? t.campus + ' · ' : ''}${t.schedule_date || ''} · ${t.time_slot || ''}`),
        el('div', { class: 'muted-sm' }, `执行人：${t.assignee_name || '未指定'}${t.note ? ` · ${t.note}` : ''}`),
        el('div', { class: 'row gap-1', style: 'flex-wrap:wrap;margin-top:4px' },
          t.status !== 'done' && canRecord ? btn('立即打卡', { size: 'sm', variant: 'primary', iconName: 'camera', onClick: () => openCheckinDialog(t) }) : null,
          canAssign ? btn('删除', {
            size: 'sm', variant: 'destructive-outline',
            disabled: t.status === 'done',
            title: t.status === 'done' ? '已打卡完成的巡查任务不可删除' : '',
            onClick: async (e) => {
              const target = e && e.currentTarget;
              if (!(await askConfirm('删除巡查任务？', `确认删除「${t.location} · ${t.time_slot}」？`, { danger: true }))) return;
              const r = await runAction(target, () => api('/api/patrols/task/delete', { id: t.id }), { okMsg: '已删除' });
              if (r !== undefined) await reload(true);
            },
          }) : null
        )
      ))) : el('div', { class: 'muted-sm' }, '当前日期暂无分配的巡查任务')
    );

    // 巡查打卡记录流
    logHost.replaceChildren(
      el('h3', { class: 'panel-title', style: 'margin:0' }, `巡查打卡记录（${logs.length}）`),
      logs.length ? el('div', { class: 'ops-grid' }, ...logs.map(lg => el('article', { class: 'ops-card' },
        el('div', { class: 'ops-card-head' },
          el('div', { class: 'row gap-1', style: 'align-items:center' },
            icon('clipboard-check', 14),
            el('strong', {}, lg.location)
          ),
          el('span', { class: lg.result === 'abnormal' ? 'ops-status-open' : 'ops-status-fixed' }, lg.result === 'abnormal' ? '异常' : '正常')
        ),
        el('div', { style: 'font-size:var(--text-sm);line-height:1.5;word-break:break-word' }, lg.content),
        lg.escalated_type ? pill(`已转报${lg.escalated_type === 'repair' ? '维修' : '问题'} #${lg.escalated_id || ''}`, 'warn') : null,
        lg.media_url ? el('div', { class: 'ops-card-media' }, buildThumb(lg.media_url, `${lg.location} · 巡查照`)) : null,
        el('div', { class: 'ops-card-meta' },
          el('span', {}, `${lg.campus ? lg.campus + ' · ' : ''}${lg.time_slot || ''} · 巡查人：${lg.patroller_name || lg.patroller_username || '—'}`),
          el('span', { class: 'num' }, fmtDT(lg.patrol_at).slice(5, 16))
        )
      ))) : emptyState('clipboard-check', '暂无巡查记录', canRecord ? '点击「现场巡查打卡」拍照提交首条记录' : '')
    );
  }

  async function reload(silent = false) {
    const my = ++loadSeq;
    try {
      const qs = new URLSearchParams();
      qs.set('patrol_type', 'campus');
      if (activeCampus) qs.set('campus', activeCampus);
      if (filterDate) qs.set('date', filterDate);
      if (onlyMine) qs.set('mine', '1');
      const [j, cps] = await Promise.all([
        api('/api/patrols/list?' + qs.toString(), undefined, 'GET', { silent }),
        getCampusItems(true).catch(() => campusItems),
      ]);
      if (my !== loadSeq) return;
      campusItems = cps || [];
      tasks = j.tasks || [];
      logs = j.logs || [];
      assignees = j.assignees || [];
      summary = j.summary || { pendingTasks: 0, doneTasks: 0, todayLogs: 0, abnormalLogs: 0 };
      buildCampusBar(campusBarHost, campusItems, activeCampus, (next) => { activeCampus = next; setCampusInHash(next); reload(false); });
      render();
    } catch (e) {
      if (my === loadSeq) toast(e.message, 'err');
    }
  }

  const unsub = onDataChange(['patrols', 'campuses'], () => reload(true));
  state.cleanup = () => unsub();
  host.replaceChildren(el('div', { class: 'stack' }, campusBarHost, kpiHost, barHost, taskHost, logHost));
  await reload(false);
}

/* ============================================================================
 * 页签 3：问题上报（上报 / 分类优先级 / 跟进指派 / 结案）
 * ============================================================================ */
async function mountIssuesTab(host) {
  const canReport = has('issue.report');
  const canHandle = has('issue.handle');

  let activeCampus = getHashParams().get('campus') || '';
  let statusFilter = '';
  let prioFilter = '';
  let kw = '';
  let campusItems = [];
  let classItems = [];
  let items = [];
  let handlers = [];
  let summary = { open: 0, in_progress: 0, resolved: 0, closed: 0, urgent: 0, total: 0 };
  let loadSeq = 0;

  const campusBarHost = el('div');
  const kpiHost = el('div', { class: 'grid-kpi' });
  const barHost = el('div');
  const listHost = el('div');

  function openReportIssueDialog() {
    const campusNames = campusItems.map(c => c.name).filter(Boolean);
    const defCp = activeCampus || campusNames[0] || '';
    const cpSel = el('select', { class: 'select' },
      ...campusNames.map(nm => el('option', { value: nm, selected: nm === defCp }, nm)),
      el('option', { value: '', selected: defCp === '' }, '未归属校区')
    );
    let pickedStu = null;
    const clsInp = el('input', { class: 'input', maxlength: 40, placeholder: '可选班级' });
    const dormInp = el('input', { class: 'input', maxlength: 40, placeholder: '可选宿舍号' });
    const stuPicker = pickStudent('可选：搜索关联学员（自动回填班级/校区）', (s) => {
      pickedStu = s;
      if (s.campus) cpSel.value = s.campus;
      if (s.class_name) clsInp.value = s.class_name;
      if (s.dorm_label) dormInp.value = s.dorm_label;
      uploader.setCampus(cpSel.value);
    }, { fillInput: true });
    const catSel = el('select', { class: 'select' }, ...ISSUE_CATEGORIES.map(c => el('option', { value: c }, c)));
    const prioSel = el('select', { class: 'select' },
      el('option', { value: 'urgent' }, '紧急'),
      el('option', { value: 'high' }, '高'),
      el('option', { value: 'normal', selected: true }, '普通'),
      el('option', { value: 'low' }, '低')
    );
    const titleInp = el('input', { class: 'input', maxlength: 80, placeholder: '问题标题（必填，简明一句话）' });
    const descInp = el('textarea', { class: 'input', rows: 3, maxlength: 500, placeholder: '详细描述经过或需要协调的事项…' });
    const uploader = createPhotoUploader({ module: 'issue', campus: defCp, label: '问题现场照片' });
    cpSel.addEventListener('change', () => uploader.setCampus(cpSel.value));

    openDialog({
      title: '上报问题',
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'field' }, el('label', {}, '关联学员（可选）'), stuPicker),
        el('div', { class: 'grid-3' },
          el('div', { class: 'field' }, el('label', {}, '校区'), cpSel),
          el('div', { class: 'field' }, el('label', {}, '分类'), catSel),
          el('div', { class: 'field' }, el('label', {}, '优先级'), prioSel)
        ),
        el('div', { class: 'grid-2' },
          el('div', { class: 'field' }, el('label', {}, '班级'), clsInp),
          el('div', { class: 'field' }, el('label', {}, '宿舍'), dormInp)
        ),
        el('div', { class: 'field' }, el('label', {}, '问题标题（必填）'), titleInp),
        el('div', { class: 'field' }, el('label', {}, '详情描述'), descInp),
        uploader.el
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '提交上报',
          variant: 'primary',
          iconName: 'flag',
          onClick: async ({ event }) => {
            if (uploader.isUploading()) { toast('照片正在上传，请稍候', 'warn'); return false; }
            const title = titleInp.value.trim();
            if (!title) { toast('请填写问题标题', 'warn'); titleInp.focus(); return false; }
            const r = await runAction(event && event.currentTarget, () => api('/api/issues/report', {
              campus: cpSel.value,
              student_id: pickedStu ? pickedStu.id : null,
              class_name: clsInp.value.trim(),
              dorm_label: dormInp.value.trim(),
              category: catSel.value,
              priority: prioSel.value,
              title,
              description: descInp.value.trim(),
              media_id: uploader.getMediaId(),
            }), { okMsg: '问题已上报' });
            if (r === undefined) return false;
            sfx('ok');
            await reload(true);
          },
        },
      ],
    });
  }

  function openHandleIssueDialog(item) {
    const stSel = el('select', { class: 'select' },
      el('option', { value: 'open', selected: item.status === 'open' }, '待处理'),
      el('option', { value: 'in_progress', selected: item.status === 'in_progress' }, '跟进中'),
      el('option', { value: 'resolved', selected: item.status === 'resolved' }, '已解决'),
      el('option', { value: 'closed', selected: item.status === 'closed' }, '已关闭')
    );
    const assSel = el('select', { class: 'select' },
      el('option', { value: '' }, '未指派'),
      ...handlers.map(h => el('option', { value: String(h.id), selected: Number(item.assignee_id) === Number(h.id) }, h.name || h.username))
    );
    const noteInp = el('textarea', { class: 'input', rows: 3, maxlength: 500, value: item.handle_note || '', placeholder: '填写跟进记录或处理结果说明…' });
    const uploader = createPhotoUploader({
      module: 'issue',
      campus: item.campus || '',
      label: '处理结果照片',
      initialMediaId: item.handle_media_id || null,
      initialUrl: item.handle_media_url || '',
    });

    openDialog({
      title: `跟进 / 结案：${item.title}`,
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'grid-2' },
          el('div', { class: 'field' }, el('label', {}, '状态'), stSel),
          el('div', { class: 'field' }, el('label', {}, '责任人'), assSel)
        ),
        el('div', { class: 'field' }, el('label', {}, '处理说明'), noteInp),
        uploader.el
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '保存处理进度',
          variant: 'primary',
          iconName: 'check',
          onClick: async ({ event }) => {
            if (uploader.isUploading()) { toast('照片正在上传，请稍候', 'warn'); return false; }
            const hit = handlers.find(h => String(h.id) === assSel.value);
            const r = await runAction(event && event.currentTarget, () => api('/api/issues/update', {
              id: item.id,
              status: stSel.value,
              assignee_id: hit ? hit.id : null,
              assignee_name: hit ? (hit.name || hit.username) : '',
              handle_note: noteInp.value.trim(),
              handle_media_id: uploader.getMediaId(),
            }), { okMsg: '处理进度已更新' });
            if (r === undefined) return false;
            sfx('ok');
            await reload(true);
          },
        },
      ],
    });
  }

  function render() {
    kpiHost.replaceChildren(
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '待处理'), el('div', { class: 'kpi-val' }, String(summary.open || 0))),
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '跟进中'), el('div', { class: 'kpi-val' }, String(summary.in_progress || 0))),
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '已解决 / 已关闭'), el('div', { class: 'kpi-val' }, String((summary.resolved || 0) + (summary.closed || 0)))),
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '紧急未结'), el('div', { class: 'kpi-val' }, String(summary.urgent || 0)))
    );

    const kwInp = el('input', { type: 'search', class: 'input input-sm filter-kw', value: kw, placeholder: '搜标题/描述/班级/宿舍/责任人…' });
    kwInp.addEventListener('input', () => { kw = kwInp.value; renderCards(); });
    const pSel = el('select', { class: 'select select-sm' },
      el('option', { value: '' }, '全部优先级'),
      el('option', { value: 'urgent', selected: prioFilter === 'urgent' }, '紧急'),
      el('option', { value: 'high', selected: prioFilter === 'high' }, '高'),
      el('option', { value: 'normal', selected: prioFilter === 'normal' }, '普通'),
      el('option', { value: 'low', selected: prioFilter === 'low' }, '低')
    );
    pSel.addEventListener('change', () => { prioFilter = pSel.value; renderCards(); });

    barHost.replaceChildren(el('section', { class: 'panel stack-sm' },
      el('div', { class: 'row-between gap-2', style: 'flex-wrap:wrap;align-items:center' },
        quickPillsBar([
          { key: '', label: '全部', count: summary.total || 0 },
          { key: 'open', label: '待处理', tone: 'warn', count: summary.open || 0 },
          { key: 'in_progress', label: '跟进中', tone: 'info', count: summary.in_progress || 0 },
          { key: 'resolved', label: '已解决', tone: 'ok', count: summary.resolved || 0 },
          { key: 'closed', label: '已关闭', count: summary.closed || 0 },
        ], statusFilter, (v) => { statusFilter = v; render(); }),
        el('div', { class: 'row gap-1', style: 'flex-wrap:wrap' },
          canReport ? btn('上报问题', { size: 'sm', variant: 'primary', iconName: 'plus', onClick: openReportIssueDialog }) : null,
          btn('刷新', { size: 'sm', variant: 'outline', iconName: 'refresh', onClick: () => reload(false) })
        )
      ),
      el('div', { class: 'filter-bar' }, kwInp, pSel)
    ));

    renderCards();
  }

  function renderCards() {
    const filtered = items.filter(it => {
      if (statusFilter && it.status !== statusFilter) return false;
      if (prioFilter && it.priority !== prioFilter) return false;
      return matchKw(kw, it.title, it.description, it.category, it.class_name, it.dorm_label, it.assignee_name, it.reported_by, it.handle_note);
    });
    if (!filtered.length) {
      listHost.replaceChildren(emptyState('flag', '暂无问题上报', canReport ? '点击「上报问题」快速反馈现场事项' : ''));
      return;
    }
    listHost.replaceChildren(el('div', { class: 'ops-grid' }, ...filtered.map(it => {
      const stMeta = ISSUE_STATUS_META[it.status] || { label: it.status, cls: 'ops-status-open' };
      const prMeta = ISSUE_PRIO_META[it.priority] || { label: it.priority, cls: 'ops-prio-normal' };
      const thumbs = [
        buildThumb(it.media_url, `${it.title} · 现场照`),
        buildThumb(it.handle_media_url, `${it.title} · 处理照`),
      ].filter(Boolean);

      return el('article', { class: 'ops-card' },
        el('div', { class: 'ops-card-head' },
          el('div', { class: 'row gap-1', style: 'align-items:center;min-width:0;flex-wrap:wrap' },
            el('span', { class: prMeta.cls }, prMeta.label),
            pill(it.category || '其他', 'neutral'),
            el('strong', { style: 'word-break:break-word' }, it.title)
          ),
          el('span', { class: stMeta.cls }, stMeta.label)
        ),
        it.description ? el('div', { style: 'font-size:var(--text-sm);line-height:1.5;word-break:break-word' }, it.description) : null,
        it.handle_note ? el('div', { class: 'muted-sm' }, `跟进说明：${it.handle_note}`) : null,
        thumbs.length ? el('div', { class: 'ops-card-media' }, ...thumbs) : null,
        el('div', { class: 'ops-card-meta' },
          el('span', {}, [it.campus, it.class_name, it.dorm_label].filter(Boolean).join(' · ') || '全校'),
          el('span', {}, `上报：${it.reported_by_name || it.reported_by || '—'} · ${fmtDT(it.reported_at).slice(5, 16)}`),
          it.assignee_name ? el('span', {}, `责任人：${it.assignee_name}`) : null,
          (it.closed_by_name || it.closed_by) ? el('span', {}, `结案：${it.closed_by_name || it.closed_by}`) : null
        ),
        canHandle ? el('div', { class: 'row gap-1', style: 'flex-wrap:wrap;margin-top:4px' },
          btn('跟进 / 结案', { size: 'sm', variant: 'primary', iconName: 'check', onClick: () => openHandleIssueDialog(it) }),
          btn('删除', {
            size: 'sm', variant: 'destructive-outline',
            onClick: async (e) => {
              const target = e && e.currentTarget;
              if (!(await askConfirm('删除问题记录？', `确认删除「${it.title}」？`, { danger: true }))) return;
              const r = await runAction(target, () => api('/api/issues/delete', { id: it.id }), { okMsg: '已删除' });
              if (r !== undefined) await reload(true);
            },
          })
        ) : null
      );
    })));
  }

  async function reload(silent = false) {
    const my = ++loadSeq;
    try {
      const qs = activeCampus ? `?campus=${encodeURIComponent(activeCampus)}` : '';
      const [j, cps, cls] = await Promise.all([
        api('/api/issues/list' + qs, undefined, 'GET', { silent }),
        getCampusItems(true).catch(() => campusItems),
        getClassItems(true).catch(() => classItems),
      ]);
      if (my !== loadSeq) return;
      campusItems = cps || [];
      classItems = cls || [];
      items = j.items || [];
      handlers = j.handlers || [];
      summary = j.summary || { open: 0, in_progress: 0, resolved: 0, closed: 0, urgent: 0, total: 0 };
      buildCampusBar(campusBarHost, campusItems, activeCampus, (next) => { activeCampus = next; setCampusInHash(next); reload(false); });
      render();
    } catch (e) {
      if (my === loadSeq) toast(e.message, 'err');
    }
  }

  const unsub = onDataChange(['issues', 'campuses'], () => reload(true));
  state.cleanup = () => unsub();
  host.replaceChildren(el('div', { class: 'stack' }, campusBarHost, kpiHost, barHost, listHost));
  await reload(false);
}

/* ============================================================================
 * 班级巡查独立视图（供 class_hub.js 挂载：patrol_type='class'）
 * ============================================================================ */
export async function renderClassPatrol(m, { className = '', campus = '' } = {}) {
  const canAssign = has('patrol.assign');
  const canRecord = has('patrol.record');
  const clsName = String(className || getHashParams().get('class_name') || '').trim();
  const cpName = String(campus || getHashParams().get('campus') || '').trim();

  if (!clsName) {
    m.replaceChildren(emptyState('clipboard-check', '请先选择班级', '选定班级后即可查看并记录该班级的日常巡查情况'));
    return;
  }

  let tasks = [];
  let logs = [];
  let assignees = [];
  let summary = { pendingTasks: 0, doneTasks: 0, todayLogs: 0, abnormalLogs: 0 };
  let loadSeq = 0;

  const kpiHost = el('div', { class: 'grid-kpi' });
  const formHost = el('div');
  const taskHost = el('div', { class: 'stack-sm' });
  const logHost = el('div', { class: 'stack-sm' });

  function openClassTaskDialog() {
    const slotInp = el('input', { class: 'input', maxlength: 30, value: '晚自习', placeholder: '如 早读 / 正课 / 午自习 / 晚自习' });
    const dateInp = el('input', { class: 'input', type: 'date', value: todaySh() });
    const assSel = el('select', { class: 'select' },
      el('option', { value: '' }, '暂不指定巡查人'),
      ...assignees.map(u => el('option', { value: String(u.id) }, `${u.name || u.username}${u.position_name ? `（${u.position_name}）` : ''}`))
    );
    const noteInp = el('input', { class: 'input', maxlength: 120, placeholder: '可选巡查重点（如晚自习纪律/考勤核对）' });
    openDialog({
      title: `新增班级巡查排班：${clsName}`,
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'row gap-1', style: 'flex-wrap:wrap;align-items:center' },
          el('span', { class: 'muted-sm' }, '快捷时段：'),
          ...CLASS_PATROL_SLOTS.map(sl => el('button', {
            type: 'button', class: 'qp-btn', style: 'padding:2px 8px;font-size:12px',
            onclick: () => { slotInp.value = sl; },
          }, sl))
        ),
        el('div', { class: 'grid-2' },
          el('div', { class: 'field' }, el('label', {}, '日期'), dateInp),
          el('div', { class: 'field' }, el('label', {}, '时段（必填）'), slotInp)
        ),
        el('div', { class: 'field' }, el('label', {}, '指派巡查员'), assSel),
        el('div', { class: 'field' }, el('label', {}, '备注'), noteInp)
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '保存排班',
          variant: 'primary',
          iconName: 'clipboard-check',
          onClick: async ({ event }) => {
            const time_slot = slotInp.value.trim();
            if (!time_slot) { toast('请填写巡查时段', 'warn'); slotInp.focus(); return false; }
            const hitUser = assignees.find(u => String(u.id) === assSel.value);
            const r = await runAction(event && event.currentTarget, () => api('/api/patrols/task/save', {
              campus: cpName,
              patrol_type: 'class',
              class_name: clsName,
              location: clsName,
              time_slot,
              schedule_date: dateInp.value || todaySh(),
              assignee_id: hitUser ? hitUser.id : null,
              assignee_name: hitUser ? (hitUser.name || hitUser.username) : '',
              note: noteInp.value.trim(),
            }), { okMsg: '班级巡查排班已发布' });
            if (r === undefined) return false;
            sfx('ok');
            await reload(true);
          },
        },
      ],
    });
  }

  function renderQuickForm() {
    if (!canRecord) {
      formHost.replaceChildren();
      return;
    }
    const slotInp = el('input', { class: 'input input-sm', maxlength: 30, value: '正课', style: 'width:130px', 'aria-label': '巡查时段' });
    const contentInp = el('textarea', {
      class: 'input',
      rows: 2,
      maxlength: 500,
      placeholder: '记录课堂纪律、学习状态、到课情况或异常说明（必填）…',
    });
    const uploader = createPhotoUploader({ module: 'patrol', campus: cpName, label: '巡查现场照片（选填，建议上传）', required: false });
    let resultVal = 'normal';
    const escSel = el('select', { class: 'select select-sm' },
      el('option', { value: '' }, '不转报工单'),
      el('option', { value: 'issue' }, '一键同时转报「问题上报」'),
      el('option', { value: 'repair' }, '一键同时转报「维修单」')
    );
    const escWrap = el('div', { class: 'row gap-1', style: 'align-items:center', hidden: true },
      el('span', { class: 'muted-sm' }, '异常联动：'),
      escSel
    );
    const resSeg = segControl([
      { value: 'normal', label: '正常', tone: 'ok' },
      { value: 'abnormal', label: '异常', tone: 'danger' },
    ], resultVal, (v) => {
      resultVal = v;
      escWrap.hidden = v !== 'abnormal';
    }, 'seg-sm');

    const submitBtn = btn('提交班级巡查', {
      size: 'sm',
      variant: 'primary',
      iconName: 'check',
      onClick: async (e) => {
        const target = e && e.currentTarget;
        if (uploader.isUploading()) { toast('照片正在上传，请稍候', 'warn'); return; }
        const content = contentInp.value.trim();
        const media_id = uploader.getMediaId() || null;
        if (!content) { toast('请填写课堂纪律与巡查说明', 'warn'); contentInp.focus(); return; }
        const r = await runAction(target, () => api('/api/patrols/log/submit', {
          campus: cpName,
          patrol_type: 'class',
          class_name: clsName,
          location: clsName,
          time_slot: slotInp.value.trim() || '正课',
          content,
          result: resultVal,
          media_id,
          escalate: resultVal === 'abnormal' ? escSel.value : '',
        }), {
          okMsg: (ret) => ret.escalated_type ? `班级巡查已提交，并已转报${ret.escalated_type === 'repair' ? '维修单' : '问题单'}` : '班级巡查已记录',
        });
        if (r === undefined) return;
        sfx('ok');
        renderQuickForm();
        await reload(true);
      },
    });

    formHost.replaceChildren(el('section', { class: 'panel stack-sm' },
      el('div', { class: 'row-between gap-2', style: 'flex-wrap:wrap;align-items:center' },
        el('h3', { class: 'panel-title', style: 'margin:0' }, `+ 记录班级巡查（${clsName}）`),
        el('div', { class: 'row gap-1', style: 'flex-wrap:wrap' },
          canAssign ? btn('新增排班', { size: 'sm', variant: 'outline', iconName: 'plus', onClick: openClassTaskDialog }) : null,
          btn('刷新', { size: 'sm', variant: 'outline', iconName: 'refresh', onClick: () => reload(false) })
        )
      ),
      el('div', { class: 'row gap-1', style: 'flex-wrap:wrap;align-items:center' },
        el('span', { class: 'muted-sm' }, '时段：'),
        ...CLASS_PATROL_SLOTS.map(sl => el('button', {
          type: 'button', class: 'qp-btn', style: 'padding:2px 8px;font-size:12px',
          onclick: () => { slotInp.value = sl; },
        }, sl)),
        slotInp,
        resSeg,
        escWrap
      ),
      contentInp,
      el('div', { class: 'row-between gap-2', style: 'flex-wrap:wrap;align-items:flex-end' },
        uploader.el,
        submitBtn
      )
    ));
  }

  function render() {
    const normalCnt = logs.filter(l => l.result !== 'abnormal').length;
    kpiHost.replaceChildren(
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '今日巡查'), el('div', { class: 'kpi-val' }, String(summary.todayLogs || 0))),
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '巡查正常'), el('div', { class: 'kpi-val' }, String(normalCnt))),
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '发现异常'), el('div', { class: 'kpi-val' }, String(summary.abnormalLogs || 0))),
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '待巡查排班'), el('div', { class: 'kpi-val' }, String(summary.pendingTasks || 0)))
    );

    if (tasks.length) {
      taskHost.replaceChildren(
        el('h3', { class: 'panel-title', style: 'margin:0' }, `班级巡查排班（${tasks.length}）`),
        el('div', { class: 'ops-grid' }, ...tasks.map(t => el('article', { class: 'ops-card' },
          el('div', { class: 'ops-card-head' },
            el('strong', {}, `${t.schedule_date || ''} · ${t.time_slot || ''}`),
            el('span', { class: t.status === 'done' ? 'ops-status-fixed' : 'ops-status-open' }, t.status === 'done' ? '已完成' : '待打卡')
          ),
          el('div', { class: 'muted-sm' }, `巡查员：${t.assignee_name || '未指定'}${t.note ? ` · ${t.note}` : ''}`),
          canAssign ? el('div', { class: 'row gap-1', style: 'margin-top:4px' },
            btn('删除', {
              size: 'sm', variant: 'destructive-outline',
              disabled: t.status === 'done',
              title: t.status === 'done' ? '已打卡完成的排班不可删除' : '',
              onClick: async (e) => {
                const target = e && e.currentTarget;
                if (!(await askConfirm('删除排班？', `确认删除「${clsName} · ${t.time_slot}」排班？`, { danger: true }))) return;
                const r = await runAction(target, () => api('/api/patrols/task/delete', { id: t.id }), { okMsg: '已删除' });
                if (r !== undefined) await reload(true);
              },
            })
          ) : null
        )))
      );
    } else {
      taskHost.replaceChildren();
    }

    logHost.replaceChildren(
      el('h3', { class: 'panel-title', style: 'margin:0' }, `班级巡查时间轴（${logs.length}）`),
      logs.length ? el('div', { class: 'ops-grid' }, ...logs.map(lg => el('article', { class: 'ops-card' },
        el('div', { class: 'ops-card-head' },
          el('div', { class: 'row gap-1', style: 'align-items:center' },
            icon('clipboard-check', 14),
            el('strong', {}, `${lg.time_slot || '课堂巡查'}`)
          ),
          el('span', { class: lg.result === 'abnormal' ? 'ops-status-open' : 'ops-status-fixed' }, lg.result === 'abnormal' ? '异常' : '正常')
        ),
        el('div', { style: 'font-size:var(--text-sm);line-height:1.5;word-break:break-word' }, lg.content),
        lg.escalated_type ? pill(`已转报${lg.escalated_type === 'repair' ? '维修' : '问题'} #${lg.escalated_id || ''}`, 'warn') : null,
        lg.media_url ? el('div', { class: 'ops-card-media' }, buildThumb(lg.media_url, `${clsName} · 巡查照`)) : null,
        el('div', { class: 'ops-card-meta' },
          el('span', {}, `巡查人：${lg.patroller_name || lg.patroller_username || '—'}`),
          el('span', { class: 'num' }, fmtDT(lg.patrol_at).slice(5, 16))
        )
      ))) : emptyState('clipboard-check', '暂无班级巡查记录', canRecord ? '可在上方快捷表单提交首条班级巡查记录' : '')
    );
  }

  async function reload(silent = false) {
    const my = ++loadSeq;
    try {
      const qs = new URLSearchParams();
      qs.set('patrol_type', 'class');
      qs.set('class_name', clsName);
      if (cpName) qs.set('campus', cpName);
      const j = await api('/api/patrols/list?' + qs.toString(), undefined, 'GET', { silent });
      if (my !== loadSeq) return;
      tasks = j.tasks || [];
      logs = j.logs || [];
      assignees = j.assignees || [];
      summary = j.summary || { pendingTasks: 0, doneTasks: 0, todayLogs: 0, abnormalLogs: 0 };
      render();
    } catch (e) {
      if (my === loadSeq) toast(e.message, 'err');
    }
  }

  renderQuickForm();
  const unsub = onDataChange(['patrols'], () => reload(true));
  state.cleanup = () => unsub();
  m.replaceChildren(el('div', { class: 'stack' }, kpiHost, formHost, taskHost, logHost));
  await reload(false);
}

/* ============================================================================
 * 校园管理中心容器（导出 postOps(m, defaultTab)）
 * ============================================================================ */
export async function postOps(m, defaultTab = '') {
  const reqTab = defaultTab || getHashParams().get('tab') || '';

  // 兼容旧链接 #ops?tab=departure 直接渲染离校页面（顶栏不再显示第 4 个离校页签）
  if (reqTab === 'departure' && has('depart.process')) {
    await departure(m);
    return;
  }

  const tabDefs = [
    { key: 'repairs', label: '维修管理', iconName: 'wrench', ok: has(['repair.report', 'repair.handle', 'dorm.manage', 'report.view']) },
    { key: 'patrols', label: '校园巡查', iconName: 'clipboard-check', ok: has(['patrol.assign', 'patrol.record', 'report.view']) },
    { key: 'issues', label: '问题上报', iconName: 'flag', ok: has(['issue.report', 'issue.handle', 'report.view']) },
  ].filter(t => t.ok);

  if (!tabDefs.length) {
    m.append(emptyState('wrench', '无校园管理访问权限', '请联系校长分配维修、巡查或问题上报相关权限'));
    return;
  }

  let activeTab = tabDefs.some(t => t.key === reqTab) ? reqTab : tabDefs[0].key;
  let activeCleanup = null;
  let mountSeq = 0;
  let hubCancelled = false;

  const tabHost = el('div');

  const cleanupCurrentSub = () => {
    if (typeof activeCleanup === 'function') {
      try { activeCleanup(); } catch {}
      activeCleanup = null;
    }
  };

  const hubCleanup = () => {
    hubCancelled = true;
    mountSeq++;
    cleanupCurrentSub();
  };

  async function mountTab(tabKey) {
    const my = ++mountSeq;
    cleanupCurrentSub();
    state.cleanup = hubCleanup;
    tabHost.replaceChildren(skeletonRows(4));
    setTabInHash(tabKey);

    try {
      tabHost.replaceChildren();
      if (tabKey === 'repairs') await mountRepairsTab(tabHost);
      else if (tabKey === 'patrols') await mountPatrolsTab(tabHost);
      else if (tabKey === 'issues') await mountIssuesTab(tabHost);
    } catch (e) {
      toast((e && e.message) || '加载校园管理页签失败', 'err');
    }

    if (hubCancelled || my !== mountSeq || !tabHost.isConnected) {
      return;
    }
    if (typeof state.cleanup === 'function' && state.cleanup !== hubCleanup) {
      activeCleanup = state.cleanup;
    }
    state.cleanup = hubCleanup;
  }

  const tabSeg = segControl(
    tabDefs.map(t => ({ value: t.key, label: t.label, iconName: t.iconName })),
    activeTab,
    (v) => {
      if (v === activeTab) return;
      activeTab = v;
      mountTab(v);
    }
  );

  m.append(
    el('div', { class: 'inv-hub-bar' },
      el('div', { class: 'row-between gap-2', style: 'flex-wrap:wrap;align-items:center' },
        tabSeg,
        el('span', { class: 'muted-sm' }, '校园管理中心 · 维修工单 / 校园巡查打卡 / 问题上报')
      )
    ),
    tabHost
  );
  await mountTab(activeTab);
}
