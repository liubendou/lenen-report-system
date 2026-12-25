// 校区与班级管理工作台：校区/班级 CRUD（改名级联）+ 粘性批量分学生面板
import {
  api, state, has, statusTone, navigate,
  getCampusItems, getClassItems, invalidateMetaCache,
  getHashParams, setHashParams, onDataChange,
} from '../api.js';
import {
  el, btn, pill, pageHeader, emptyState, skeletonRows, openDialog, askConfirm, toast,
  STUDENT_STATUSES, segControl, quickPillsBar, runAction,
} from '../ui.js';
import { densityButton } from '../table.js';

const PAGE_SIZE = 50;

function parseNames(raw) {
  return [...new Set(String(raw || '').split(/[\n\r,，、;；]+/).map(x => x.trim()).filter(Boolean))];
}

/* ---- 独立导出弹窗：新建 / 编辑校区（供 campus_hub.js 复用） ---- */
export function openCampusDialog({ existing = null, onSaved = null } = {}) {
  const nameInp = existing
    ? el('input', { class: 'input', value: existing.name || '', maxlength: 40, placeholder: '如 石家庄总校' })
    : el('textarea', {
        class: 'textarea input',
        rows: 3,
        style: 'min-height:80px;width:100%;resize:vertical',
        placeholder: '输入校区名称；支持一次建多个（逗号/顿号/换行分隔）\n如：石家庄总校, 保定分校',
      });
  const noteInp = el('input', { class: 'input', value: existing ? (existing.note || '') : '', maxlength: 200, placeholder: '可选备注（地址或负责人）' });
  const sortInp = el('input', { class: 'input num', type: 'number', value: existing ? String(existing.sort_order || 0) : '0', style: 'width:110px' });

  openDialog({
    title: existing ? `编辑校区：${existing.name}` : '新建校区',
    description: existing ? '修改名称会自动同步更新所有关联学生的校区字段' : '支持单建或一次批量创建多个校区',
    content: el('div', { class: 'stack-sm' },
      el('div', { class: 'field' }, el('label', {}, existing ? '校区名称' : '校区名称（支持批量）'), nameInp),
      el('div', { class: 'field' }, el('label', {}, '备注（可选）'), noteInp),
      el('div', { class: 'field' }, el('label', {}, '排序权重（数值越小越靠前）'), sortInp)
    ),
    actions: [
      { label: '取消', variant: 'outline' },
      {
        label: existing ? '保存修改' : '确认创建',
        variant: 'primary',
        iconName: 'check',
        onClick: async ({ event }) => {
          const target = event && event.currentTarget;
          const note = noteInp.value.trim();
          const sortOrder = Number(sortInp.value) || 0;
          let savedName = '';
          if (existing) {
            const name = nameInp.value.trim();
            if (!name) { toast('请填写校区名称', 'warn'); nameInp.focus(); return false; }
            const r = await runAction(target, () => api('/api/campuses/save', { id: existing.id, name, note, sort_order: sortOrder }), {
              okMsg: '校区已更新',
            });
            if (r === undefined) return false;
            savedName = name;
          } else {
            const names = parseNames(nameInp.value);
            if (!names.length) { toast('请填写至少一个校区名称', 'warn'); nameInp.focus(); return false; }
            const r = await runAction(target, async () => {
              let ok = 0;
              const errs = [];
              for (const nm of names) {
                try {
                  await api('/api/campuses/save', { name: nm.slice(0, 40), note, sort_order: sortOrder });
                  ok += 1;
                  if (!savedName) savedName = nm.slice(0, 40);
                } catch (e) {
                  errs.push(`${nm}：${e.message}`);
                }
              }
              if (!ok && errs.length) throw new Error(errs[0]);
              return { ok, errs };
            });
            if (r === undefined) return false;
            if (r.errs.length) {
              toast(`已创建 ${r.ok} 个校区，${r.errs.length} 个跳过（${r.errs[0]}）`, 'warn', { duration: 4200 });
            } else {
              toast(`已创建 ${r.ok} 个校区`, 'ok');
            }
          }
          invalidateMetaCache('campuses');
          invalidateMetaCache('classes');
          if (typeof onSaved === 'function') await onSaved({ name: savedName, existing });
        },
      },
    ],
  });
  setTimeout(() => nameInp.focus(), 30);
}

/* ---- 独立导出弹窗：新建 / 编辑班级（供 class_hub.js 复用） ---- */
export function openClassDialog({ existing = null, defaultCampusId = null, campusItems = [], teacherItems = [], onSaved = null } = {}) {
  const nameInp = existing
    ? el('input', { class: 'input', value: existing.name || '', maxlength: 40, placeholder: '如 理26-1班' })
    : el('textarea', {
        class: 'textarea input',
        rows: 3,
        style: 'min-height:80px;width:100%;resize:vertical',
        placeholder: '输入班级名称；支持一次建多个（逗号/顿号/换行分隔）\n如：理26-1班, 理26-2班',
      });
  const autoCid = defaultCampusId
    ? String(defaultCampusId)
    : (campusItems.length ? String(campusItems[0].id) : '');
  const initCid = existing ? (existing.campus_id ? String(existing.campus_id) : '') : autoCid;
  const cpSel = el('select', { class: 'select', 'aria-label': '所属校区' },
    el('option', { value: '', selected: initCid === '' }, '暂不绑定校区'),
    ...campusItems.map(cp => el('option', { value: String(cp.id), selected: initCid === String(cp.id) }, cp.name))
  );
  const initTid = existing && existing.head_teacher_id ? String(existing.head_teacher_id) : '';
  const htSel = el('select', { class: 'select', 'aria-label': '班主任' },
    el('option', { value: '', selected: initTid === '' }, '暂不指定班主任'),
    ...teacherItems.map(t => el('option', { value: String(t.id), selected: initTid === String(t.id) }, `${t.name}${t.position ? `（${t.position}）` : ''}`))
  );
  const classCodeInp = el('input', {
    class: 'input num',
    value: existing ? (existing.class_code || '') : '',
    maxlength: 20,
    placeholder: '如 01 或 LC01（可选）',
    'aria-label': '班级编号',
  });
  const noteInp = el('input', { class: 'input', value: existing ? (existing.note || '') : '', maxlength: 200, placeholder: '可选备注（教室等）' });
  const sortInp = el('input', { class: 'input num', type: 'number', value: existing ? String(existing.sort_order || 0) : '0', style: 'width:110px' });

  openDialog({
    title: existing ? `编辑班级：${existing.name}` : '新建班级',
    description: existing ? '修改名称会自动同步更新关联学生与收费方案的班级字段' : '支持选择所属校区、班主任、班级编号，并可一次批量创建多个班级',
    content: el('div', { class: 'stack-sm' },
      el('div', { class: 'field' }, el('label', {}, '所属校区（可选）'), cpSel),
      el('div', { class: 'field' }, el('label', {}, existing ? '班级名称' : '班级名称（支持批量）'), nameInp),
      el('div', { class: 'field' },
        el('label', {}, '班级编号（可选）'),
        classCodeInp,
        el('span', { class: 'field-hint' }, '如 01 或 LC01，用于报到确认时自动生成报到号「班级编号+序号+姓氏」（批量建多班时请逐班编辑编号）')
      ),
      el('div', { class: 'field' }, el('label', {}, '班主任（可选）'), htSel),
      el('div', { class: 'field' }, el('label', {}, '备注（可选）'), noteInp),
      el('div', { class: 'field' }, el('label', {}, '排序权重（数值越小越靠前）'), sortInp)
    ),
    actions: [
      { label: '取消', variant: 'outline' },
      {
        label: existing ? '保存修改' : '确认创建',
        variant: 'primary',
        iconName: 'check',
        onClick: async ({ event }) => {
          const target = event && event.currentTarget;
          const campusId = cpSel.value ? Number(cpSel.value) : null;
          const headTeacherId = htSel.value ? Number(htSel.value) : null;
          const classCode = classCodeInp.value.trim().slice(0, 20);
          const note = noteInp.value.trim();
          const sortOrder = Number(sortInp.value) || 0;
          let savedName = '';
          if (existing) {
            const name = nameInp.value.trim();
            if (!name) { toast('请填写班级名称', 'warn'); nameInp.focus(); return false; }
            const r = await runAction(target, () => api('/api/classes/save', {
              id: existing.id, name, campus_id: campusId, head_teacher_id: headTeacherId, class_code: classCode, note, sort_order: sortOrder,
            }), { okMsg: '班级已更新' });
            if (r === undefined) return false;
            savedName = name;
          } else {
            const names = parseNames(nameInp.value);
            if (!names.length) { toast('请填写至少一个班级名称', 'warn'); nameInp.focus(); return false; }
            const r = await runAction(target, async () => {
              let ok = 0;
              const errs = [];
              for (const nm of names) {
                try {
                  await api('/api/classes/save', {
                    name: nm.slice(0, 40),
                    campus_id: campusId,
                    head_teacher_id: headTeacherId,
                    class_code: names.length === 1 ? classCode : '',
                    note,
                    sort_order: sortOrder,
                  });
                  ok += 1;
                  if (!savedName) savedName = nm.slice(0, 40);
                } catch (e) {
                  errs.push(`${nm}：${e.message}`);
                }
              }
              if (!ok && errs.length) throw new Error(errs[0]);
              return { ok, errs };
            });
            if (r === undefined) return false;
            if (r.errs.length) {
              toast(`已创建 ${r.ok} 个班级，${r.errs.length} 个跳过（${r.errs[0]}）`, 'warn', { duration: 4200 });
            } else {
              toast(`已创建 ${r.ok} 个班级`, 'ok');
            }
          }
          invalidateMetaCache('classes');
          invalidateMetaCache('campuses');
          if (typeof onSaved === 'function') await onSaved({ name: savedName, existing });
        },
      },
    ],
  });
  setTimeout(() => nameInp.focus(), 30);
}

export async function campusesClasses(m) {
  const hp = getHashParams();
  const canEdit = has('student.edit');

  let activeTab = hp.get('tab') === 'assign' ? 'assign' : 'manage';
  let selectedCampusId = ''; // '' = 全部, '__none__' = 未归属校区, else stringified id
  let assignFilter = hp.get('filter') || 'all'; // all | unassigned_campus | unassigned_class
  let preTargetCampus = hp.get('campus') || '';
  let preTargetClass = hp.get('class_name') || '';

  let campusItems = [];
  let classItems = [];
  let teacherItems = [];
  let unassignedCampusCnt = 0;
  let unassignedClassCnt = 0;
  let totalStuCnt = 0;

  let stuRows = [];
  let stuTotal = 0;
  let offset = 0;
  let stuSeq = 0;
  let metaSeq = 0;
  let searchTimer = null;
  const selected = new Set();

  const kpiWrap = el('div', { class: 'grid-kpi' });
  const stageWrap = el('div', { class: 'stack' });

  // 持久化筛选与分配面板状态（跨重绘保留输入）
  const stuKw = el('input', {
    type: 'search',
    class: 'input input-sm filter-kw',
    placeholder: '搜索姓名、手机、后 4 位、校区或班级…',
    'aria-label': '搜索学生',
  });
  const stuSex = el('select', { class: 'select select-sm', 'aria-label': '性别筛选' },
    el('option', { value: '' }, '全部性别'),
    el('option', { value: '男' }, '男'),
    el('option', { value: '女' }, '女')
  );
  const stuStatus = el('select', { class: 'select select-sm', 'aria-label': '状态筛选' },
    el('option', { value: '' }, '全部状态'),
    ...STUDENT_STATUSES.map(st => el('option', { value: st }, st))
  );
  const targetUseCampus = el('input', { type: 'checkbox', checked: true });
  const targetUseClass = el('input', { type: 'checkbox', checked: true });
  const targetCampusSel = el('select', { class: 'select', 'aria-label': '目标校区' });
  const targetClassSel = el('select', { class: 'select', 'aria-label': '目标班级' });

  const tabSeg = segControl([
    { value: 'manage', label: '校区与班级', iconName: 'building-2' },
    { value: 'assign', label: '批量分学生', iconName: 'users' },
  ], activeTab, (v) => {
    activeTab = v;
    syncHash();
    renderStage();
    if (activeTab === 'assign') loadStudents(true);
  });

  function syncHash() {
    setHashParams({
      tab: activeTab === 'manage' ? '' : activeTab,
      filter: activeTab === 'assign' && assignFilter !== 'all' ? assignFilter : '',
    });
  }

  function renderKpis() {
    const kpiCard = (label, val, sub, onClick, tone) => el(onClick ? 'button' : 'div', {
      type: onClick ? 'button' : undefined,
      class: 'kpi',
      'data-clickable': onClick ? 'true' : undefined,
      onclick: onClick,
    },
      el('div', { class: 'kpi-label' }, label),
      el('div', { class: `kpi-val${tone === 'warn' && Number(val) > 0 ? ' text-warn' : ''}` }, String(val)),
      sub ? el('div', { class: 'kpi-sub num' }, sub) : null
    );
    kpiWrap.replaceChildren(
      kpiCard('校区总数', campusItems.length, '点击查看', () => {
        activeTab = 'manage';
        tabSeg.setValue('manage');
        syncHash();
        renderStage();
      }),
      kpiCard('班级总数', classItems.length, '点击查看', () => {
        activeTab = 'manage';
        selectedCampusId = '';
        tabSeg.setValue('manage');
        syncHash();
        renderStage();
      }),
      kpiCard('未分校区人数', unassignedCampusCnt, unassignedCampusCnt > 0 ? '点此一键分配' : '已全部分配', () => {
        activeTab = 'assign';
        assignFilter = 'unassigned_campus';
        tabSeg.setValue('assign');
        syncHash();
        renderStage();
        loadStudents(true);
      }, 'warn'),
      kpiCard('未分班人数', unassignedClassCnt, unassignedClassCnt > 0 ? '点此一键分配' : '已全部分配', () => {
        activeTab = 'assign';
        assignFilter = 'unassigned_class';
        tabSeg.setValue('assign');
        syncHash();
        renderStage();
        loadStudents(true);
      }, 'warn')
    );
  }

  /* ---- 弹窗：新建 / 编辑校区 ---- */
  function openCampusModal(existing = null) {
    openCampusDialog({
      existing,
      onSaved: async () => {
        await loadMeta(true);
        if (activeTab === 'assign') loadStudents(false, true);
      },
    });
  }

  /* ---- 弹窗：新建 / 编辑班级 ---- */
  function openClassModal(existing = null, defaultCampusId = null) {
    openClassDialog({
      existing,
      defaultCampusId,
      campusItems,
      teacherItems,
      onSaved: async () => {
        await loadMeta(true);
        if (activeTab === 'assign') loadStudents(false, true);
      },
    });
  }

  async function openAssignDormsModal(cl) {
    if (!cl.campus_id) {
      toast(`「${cl.name}」尚未绑定校区，请先点击「编辑」绑定所属校区后再分配专属宿舍`, 'warn', { duration: 4200 });
      return;
    }
    let dj;
    try {
      dj = await api(`/api/classes/dorms?class_id=${encodeURIComponent(cl.id)}`, undefined, 'GET');
    } catch (e) {
      toast(e.message || '加载班级宿舍列表失败', 'err');
      return;
    }
    const dorms = dj.dorms || [];
    const checkedIds = new Set(dorms.filter(d => Number(d.class_id) === Number(cl.id)).map(d => Number(d.id)));
    const otherOwnerIds = new Set(dorms.filter(d => d.class_id && Number(d.class_id) !== Number(cl.id)).map(d => Number(d.id)));

    const listWrap = dorms.length
      ? el('div', { class: 'stack-sm', style: 'max-height:360px;overflow-y:auto;padding-right:4px' }, ...dorms.map(d => {
          const isCur = Number(d.class_id) === Number(cl.id);
          const isOther = Boolean(d.class_id && Number(d.class_id) !== Number(cl.id));
          const chk = el('input', {
            type: 'checkbox',
            class: 'dt-chk',
            checked: checkedIds.has(Number(d.id)),
            onchange: () => {
              if (chk.checked) checkedIds.add(Number(d.id));
              else checkedIds.delete(Number(d.id));
            },
          });
          return el('label', {
            class: 'check-label row-between',
            style: 'padding:8px 10px;border:1px solid var(--border);border-radius:var(--radius);cursor:pointer',
          },
            el('div', { class: 'row gap-2' },
              chk,
              el('strong', {}, `${d.building} ${d.floor}层 ${d.room}`),
              pill(`${d.sex} · ${d.used || 0}/${d.beds}`, 'neutral')
            ),
            isCur
              ? pill('当前本班', 'info')
              : (isOther ? pill(`已属他班：${d.class_name}`, 'warn') : pill('混合宿舍', 'neutral'))
          );
        }))
      : emptyState('bed-double', `「${cl.campus_name || '该校区'}」暂无可分配宿舍`, '请先在「宿舍管理」创建房间');

    openDialog({
      title: `为「${cl.name}」分配专属宿舍`,
      description: `勾选要划为「${cl.name}」专属的宿舍；取消勾选的宿舍将恢复为混合宿舍`,
      content: listWrap,
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '保存分配',
          variant: 'primary',
          iconName: 'check',
          onClick: async ({ event }) => {
            const target = event && event.currentTarget;
            const dormIds = [...checkedIds];
            const claimsOther = dormIds.some(id => otherOwnerIds.has(id));
            let force = false;
            if (claimsOther) {
              const ok = await askConfirm('确认改占他班宿舍？', '您勾选了已属于其他班级的专属宿舍，保存后这些宿舍将被改划到当前班级。', { danger: true, ok: '强制改划并保存' });
              if (!ok) return false;
              force = true;
            }
            const r = await runAction(target, async () => {
              try {
                return await api('/api/classes/assign-dorms', { class_id: cl.id, dorm_ids: dormIds, force });
              } catch (err) {
                if (!force && err && (err.status === 409 || /已绑定|请勾选覆盖|他班|其他班|冲突|已属/.test(err.message || ''))) {
                  const ok2 = await askConfirm('检测到宿舍归属冲突', err.message || '部分宿舍已属于其他班级，是否强制改划到本班？', { danger: true, ok: '强制改划' });
                  if (!ok2) return null;
                  return await api('/api/classes/assign-dorms', { class_id: cl.id, dorm_ids: dormIds, force: true });
                }
                throw err;
              }
            });
            if (r === undefined || r === null) return false;
            toast(`已更新「${cl.name}」专属宿舍（共 ${dormIds.length} 间）`, 'ok');
            invalidateMetaCache('classes');
            await loadMeta(true);
          },
        },
      ],
    });
  }

  function jumpToAssignWithClass(cl) {
    activeTab = 'assign';
    assignFilter = 'all';
    preTargetClass = cl.name || '';
    preTargetCampus = cl.campus_name || '';
    tabSeg.setValue('assign');
    syncHash();
    renderStage();
    loadStudents(true);
  }

  /* ---- 视图 A：校区与班级双栏 ---- */
  function renderManageView() {
    const unboundClsCnt = classItems.filter(cl => !cl.campus_id).length;
    if (selectedCampusId && selectedCampusId !== '__none__' && !campusItems.some(c => String(c.id) === selectedCampusId)) {
      selectedCampusId = '';
    }

    const campusCards = [
      el('button', {
        type: 'button',
        class: selectedCampusId === '' ? 'cc-card is-active' : 'cc-card',
        onclick: () => { selectedCampusId = ''; renderManageView(); },
      },
        el('div', { class: 'cc-card-head' },
          el('strong', {}, '全部校区'),
          pill(`${classItems.length} 班`, 'neutral')
        ),
        el('div', { class: 'cc-card-meta' }, `共 ${campusItems.length} 个校区 · 学生 ${totalStuCnt} 人`)
      ),
      ...campusItems.map(cp => el('div', {
        class: selectedCampusId === String(cp.id) ? 'cc-card is-active' : 'cc-card',
        style: 'cursor:pointer',
        onclick: (e) => {
          if (e.target.closest('button')) return;
          selectedCampusId = String(cp.id);
          renderManageView();
        },
      },
        el('div', { class: 'cc-card-head' },
          el('strong', {}, cp.name),
          el('div', { class: 'row gap-1' },
            pill(`${cp.class_count} 班`, 'info'),
            pill(`${cp.student_count} 人`, cp.student_count ? 'ok' : 'neutral')
          )
        ),
        el('div', { class: 'row gap-1' },
          pill(`${cp.dorm_count || 0} 间宿舍`, 'neutral'),
          pill(`${cp.supply_count || 0} 项物资`, 'neutral'),
          pill(`${cp.book_count || 0} 本教材`, 'neutral')
        ),
        cp.note ? el('div', { class: 'cc-card-meta' }, cp.note) : null,
        (has(['dorm.assign', 'dorm.manage']) || has('supply.record') || has('book.give') || canEdit) ? el('div', { class: 'cc-card-ops' },
          has(['dorm.assign', 'dorm.manage']) ? btn('宿舍', { size: 'sm', variant: 'outline', iconName: 'bed-double', onClick: () => navigate('#dorm', { campus: cp.name }) }) : null,
          has('supply.record') ? btn('物资', { size: 'sm', variant: 'outline', iconName: 'package', onClick: () => navigate('#supplies', { campus: cp.name }) }) : null,
          has('book.give') ? btn('教材', { size: 'sm', variant: 'outline', iconName: 'book-open', onClick: () => navigate('#books', { campus: cp.name }) }) : null,
          canEdit ? btn('编辑', { size: 'sm', variant: 'outline', iconName: 'pencil', onClick: () => openCampusModal(cp) }) : null,
          canEdit ? btn('删除', {
            size: 'sm', variant: 'destructive-outline', iconName: 'trash',
            onClick: async (e) => {
              const target = e && e.currentTarget;
              const stuN = Number(cp.student_count) || 0;
              const clsN = Number(cp.class_count) || 0;
              const dormN = Number(cp.dorm_count) || 0;
              const supN = Number(cp.supply_count) || 0;
              const bkN = Number(cp.book_count) || 0;
              const hasRefs = stuN > 0 || dormN > 0 || supN > 0 || bkN > 0;
              const parts = [];
              if (stuN > 0) parts.push(`${stuN} 名学生`);
              if (clsN > 0) parts.push(`${clsN} 个班级`);
              if (dormN > 0) parts.push(`${dormN} 间宿舍`);
              if (supN > 0) parts.push(`${supN} 项物资`);
              if (bkN > 0) parts.push(`${bkN} 本教材`);
              const msg = parts.length
                ? `「${cp.name}」当前关联：${parts.join('、')}。确认删除后，关联学生/宿舍/物资/教材的校区归属将被清空为「未归属」，班级将变为「未绑定校区」（如与已有未归属记录重名将被安全拦截）。`
                : `确定删除校区「${cp.name}」吗？`;
              const ok = await askConfirm('删除校区？', msg, { danger: true, ok: hasRefs ? '清空归属并删除' : '确认删除' });
              if (!ok) return;
              let deleted = false;
              try {
                const r = await runAction(target, () => api('/api/campuses/delete', { id: cp.id, force_clear: hasRefs }), {
                  okMsg: hasRefs ? '已删除校区并清空关联归属' : '校区已删除',
                  silentError: !hasRefs,
                });
                deleted = r !== undefined;
              } catch (err) {
                if (!hasRefs && err && /仍有|归属|清理/.test(String(err.message || ''))) {
                  const okForce = await askConfirm(
                    '存在历史/归档关联记录，确认强制删除？',
                    `${err.message}\n\n确认后将清空所有历史/归档记录的校区归属并永久删除「${cp.name}」。`,
                    { danger: true, ok: '清空历史归属并删除' }
                  );
                  if (!okForce) return;
                  const r2 = await runAction(target, () => api('/api/campuses/delete', { id: cp.id, force_clear: true }), {
                    okMsg: '已清空历史归属并删除校区',
                  });
                  deleted = r2 !== undefined;
                } else {
                  toast((err && err.message) || '删除校区失败', 'err');
                  return;
                }
              }
              if (!deleted) return;
              if (selectedCampusId === String(cp.id)) selectedCampusId = '';
              invalidateMetaCache('campuses');
              invalidateMetaCache('classes');
              await loadMeta(true);
            },
          }) : null
        ) : null
      )),
      unboundClsCnt > 0 ? el('button', {
        type: 'button',
        class: selectedCampusId === '__none__' ? 'cc-card is-active' : 'cc-card',
        onclick: () => { selectedCampusId = '__none__'; renderManageView(); },
      },
        el('div', { class: 'cc-card-head' },
          el('strong', { class: 'muted' }, '未归属校区的班级'),
          pill(`${unboundClsCnt} 班`, 'warn')
        ),
        el('div', { class: 'cc-card-meta' }, '点此查看并编辑所属校区')
      ) : null,
    ].filter(Boolean);

    const activeCampusObj = selectedCampusId && selectedCampusId !== '__none__'
      ? campusItems.find(c => String(c.id) === selectedCampusId)
      : null;

    const visibleClasses = classItems.filter(cl => {
      if (selectedCampusId === '__none__') return !cl.campus_id;
      if (selectedCampusId) return String(cl.campus_id || '') === selectedCampusId;
      return true;
    });

    const rightTitle = selectedCampusId === '__none__'
      ? '未归属校区的班级'
      : (activeCampusObj ? `${activeCampusObj.name} · 班级列表` : '全部班级');

    const canAssignDorms = has(['dorm.manage', 'student.edit']);
    const canImport = has('student.import');
    const canClassrooms = has(['classroom.view', 'classroom.assign', 'classroom.manage']);
    const classCards = visibleClasses.length
      ? visibleClasses.map(cl => el('div', { class: 'cc-card' },
          el('div', { class: 'cc-card-head' },
            el('div', { class: 'row gap-1' },
              el('strong', {}, cl.name),
              cl.class_code ? pill(`编号 ${cl.class_code}`, 'neutral') : null,
              cl.campus_name ? pill(cl.campus_name, 'info') : pill('未绑定校区', 'warn')
            ),
            pill(`${cl.student_count} 人`, cl.student_count ? 'ok' : 'neutral')
          ),
          el('div', { class: 'row gap-1', style: 'flex-wrap:wrap' },
            cl.head_teacher_name ? pill(`班主任：${cl.head_teacher_name}`, 'neutral') : null,
            pill(`${cl.dorm_count || 0} 间宿舍 / ${cl.dorm_beds || 0} 床`, cl.dorm_count ? 'info' : 'neutral'),
            cl.classroom_name ? pill(`教室：${cl.classroom_name}`, 'ok') : null
          ),
          cl.note ? el('div', { class: 'cc-card-meta' }, cl.note) : null,
          el('div', { class: 'cc-card-ops' },
            canClassrooms ? btn('教室排座', { size: 'sm', variant: 'outline', iconName: 'grid', onClick: () => navigate('#classrooms', cl.classroom_id ? { cid: cl.classroom_id } : {}) }) : null,
            canAssignDorms ? btn('分宿舍', { size: 'sm', variant: 'outline', iconName: 'bed-double', onClick: () => openAssignDormsModal(cl) }) : null,
            canImport ? btn('导入本班学员', { size: 'sm', variant: 'outline', iconName: 'upload', onClick: () => navigate('#import', { campus: cl.campus_name || '', class_name: cl.name, lock: '1' }) }) : null,
            canEdit ? btn('去分学生', { size: 'sm', iconName: 'users', onClick: () => jumpToAssignWithClass(cl) }) : null,
            canEdit ? btn('编辑', { size: 'sm', variant: 'outline', iconName: 'pencil', onClick: () => openClassModal(cl) }) : null,
            canEdit ? btn('删除', {
              size: 'sm', variant: 'destructive-outline', iconName: 'trash',
              onClick: async (e) => {
                const target = e && e.currentTarget;
                if (cl.student_count > 0) {
                  toast(`「${cl.name}」仍有 ${cl.student_count} 名学生，请先点击「去分学生」调班后再删除`, 'warn', { duration: 4200 });
                  return;
                }
                const ok = await askConfirm('删除班级？', `确定删除班级「${cl.name}」吗？`, { danger: true, ok: '确认删除' });
                if (!ok) return;
                const r = await runAction(target, () => api('/api/classes/delete', { id: cl.id }), {
                  okMsg: '班级已删除',
                });
                if (r === undefined) return;
                invalidateMetaCache('classes');
                invalidateMetaCache('campuses');
                await loadMeta(true);
              },
            }) : null
          )
        ))
      : [emptyState(
          'building-2',
          selectedCampusId ? '该筛选下暂无班级' : '还没有创建任何班级',
          canEdit ? '点击右上角「新建班级」即可快速建立（支持批量填入多个班级名）' : '请联系有编辑权限的老师新建班级',
          canEdit ? btn('新建班级', { size: 'sm', iconName: 'plus', onClick: () => openClassModal(null, activeCampusObj ? activeCampusObj.id : null) }) : null
        )];

    stageWrap.replaceChildren(
      el('div', { class: 'cc-layout' },
        el('section', { class: 'panel stack-sm' },
          el('div', { class: 'row-between' },
            el('h2', { class: 'panel-title' }, '校区列表'),
            canEdit ? btn('新建校区', { size: 'sm', iconName: 'plus', onClick: () => openCampusModal(null) }) : null
          ),
          el('div', { class: 'cc-list' }, ...campusCards)
        ),
        el('section', { class: 'panel stack-sm' },
          el('div', { class: 'row-between' },
            el('h2', { class: 'panel-title' }, `${rightTitle}（${visibleClasses.length}）`),
            canEdit ? btn('新建班级', { size: 'sm', iconName: 'plus', onClick: () => openClassModal(null, activeCampusObj ? activeCampusObj.id : null) }) : null
          ),
          el('div', { class: 'cc-list' }, ...classCards)
        )
      )
    );
  }

  /* ---- 视图 B：批量分学生（左多选表 + 右粘性面板） ---- */
  const qpHost = el('div');
  const stuListWrap = el('div');
  const stuPager = el('div', { class: 'dt-pager' });
  const stuMeta = el('span', { class: 'filter-meta num' }, '');
  const selSummary = el('div', { class: 'muted-sm num' }, '请先在左侧勾选需要分配的学生');
  const modeHint = el('div', { class: 'muted-sm' }, '');
  const linkTip = el('div', { class: 'muted-sm' }, '');
  const applyAssignBtn = btn('确认分配给所选学生', { iconName: 'check' });

  function refillTargetSelects() {
    const prevCp = preTargetCampus || targetCampusSel.value;
    const prevCl = preTargetClass || targetClassSel.value;
    preTargetCampus = '';
    preTargetClass = '';

    targetCampusSel.replaceChildren(
      el('option', { value: '' }, '（清空为未分校区）'),
      ...campusItems.map(cp => el('option', { value: cp.name }, cp.name))
    );
    if (prevCp && campusItems.some(cp => cp.name === prevCp)) targetCampusSel.value = prevCp;

    targetClassSel.replaceChildren(
      el('option', { value: '' }, '（清空为未分班）'),
      ...classItems.map(cl => el('option', { value: cl.name }, cl.campus_name ? `${cl.name}（${cl.campus_name}）` : cl.name))
    );
    if (prevCl && classItems.some(cl => cl.name === prevCl)) targetClassSel.value = prevCl;
    syncTargetState();
  }

  function syncTargetState() {
    targetCampusSel.disabled = !targetUseCampus.checked;
    targetClassSel.disabled = !targetUseClass.checked;
    const uc = targetUseCampus.checked;
    const ul = targetUseClass.checked;
    if (uc && ul) modeHint.textContent = '模式：同时分校区和班级';
    else if (uc) modeHint.textContent = '模式：仅分校区（保持学生原班级不变）';
    else if (ul) modeHint.textContent = '模式：仅分班级（保持学生原校区不变）';
    else modeHint.textContent = '请至少勾选「校区」或「班级」之一';

    selSummary.replaceChildren(
      selected.size > 0
        ? el('strong', { class: 'text-ok num' }, `已选 ${selected.size} 名学生`)
        : el('span', { class: 'muted-sm' }, '请先在左侧勾选学生')
    );
    applyAssignBtn.disabled = !canEdit || !selected.size || (!uc && !ul);
  }

  targetUseCampus.onchange = syncTargetState;
  targetUseClass.onchange = syncTargetState;
  targetClassSel.onchange = () => {
    const clObj = classItems.find(x => x.name === targetClassSel.value);
    if (clObj && clObj.campus_name) {
      targetCampusSel.value = clObj.campus_name;
      targetUseCampus.checked = true;
      linkTip.textContent = `已自动联动所属校区「${clObj.campus_name}」（可手动修改）`;
    } else {
      linkTip.textContent = '';
    }
    syncTargetState();
  };

  applyAssignBtn.onclick = () => {
    if (!selected.size) { toast('请先勾选至少一名学生', 'warn'); return; }
    if (!targetUseCampus.checked && !targetUseClass.checked) { toast('请至少勾选校区或班级之一', 'warn'); return; }
    const payload = { ids: [...selected] };
    if (targetUseCampus.checked) payload.campus = targetCampusSel.value;
    if (targetUseClass.checked) payload.class_name = targetClassSel.value;
    runAction(applyAssignBtn, () => api('/api/students/batch-assign', payload), {
      okMsg: (r) => `已更新 ${r.updated} 名学生的校区/班级`,
      onDone: async () => {
        selected.clear();
        invalidateMetaCache('campuses');
        invalidateMetaCache('classes');
        await loadMeta(true);
        await loadStudents(false, true);
      },
    });
  };

  function renderAssignPills() {
    qpHost.replaceChildren(quickPillsBar([
      { key: 'all', label: '全部学生', count: totalStuCnt },
      { key: 'unassigned_campus', label: '未分校区', tone: 'warn', count: unassignedCampusCnt },
      { key: 'unassigned_class', label: '未分班', tone: 'warn', count: unassignedClassCnt },
    ], assignFilter, (k) => {
      assignFilter = k;
      syncHash();
      renderAssignPills();
      loadStudents(true);
    }));
  }

  function renderStudentTable() {
    syncTargetState();
    if (!stuRows.length) {
      stuListWrap.replaceChildren(emptyState('users', '没有符合条件的学生', '可切换筛选条件或点击重置'));
      return;
    }
    const headChk = el('input', {
      type: 'checkbox',
      class: 'dt-chk',
      'aria-label': '全选当前页',
      checked: stuRows.every(r => selected.has(r.id)),
      onchange: () => {
        if (headChk.checked) stuRows.forEach(r => selected.add(r.id));
        else stuRows.forEach(r => selected.delete(r.id));
        renderStudentTable();
      },
    });
    const hitN = stuRows.filter(r => selected.has(r.id)).length;
    headChk.indeterminate = hitN > 0 && hitN < stuRows.length;

    const tbl = el('table', { class: 'tbl' },
      el('thead', {}, el('tr', {},
        el('th', { class: 'dt-col-chk' }, headChk),
        el('th', {}, '姓名'), el('th', {}, '性别'), el('th', {}, '校区'),
        el('th', {}, '班级'), el('th', {}, '状态'), el('th', {}, '手机号')
      )),
      el('tbody', {}, stuRows.map(s => {
        const isSel = selected.has(s.id);
        return el('tr', {
          class: isSel ? 'is-sel is-click' : 'is-click',
          onclick: (e) => {
            if (e.target.closest('button,input,a')) return;
            if (selected.has(s.id)) selected.delete(s.id);
            else selected.add(s.id);
            renderStudentTable();
          },
        },
          el('td', { class: 'dt-col-chk' }, el('input', {
            type: 'checkbox',
            class: 'dt-chk',
            checked: isSel,
            'aria-label': `选择 ${s.name}`,
            onchange: (e) => {
              if (e.target.checked) selected.add(s.id);
              else selected.delete(s.id);
              renderStudentTable();
            },
          })),
          el('td', {}, el('button', {
            type: 'button', class: 'link-btn',
            onclick: () => state.openStudentDrawer && state.openStudentDrawer(s.id, { listIds: stuRows.map(x => x.id), onChanged: () => { loadMeta(true); loadStudents(false, true); } }),
          }, s.name)),
          el('td', {}, s.sex),
          el('td', { class: 'nowrap' }, s.campus || pill('未分校区', 'warn')),
          el('td', { class: 'nowrap' }, s.class_name || pill('未分班', 'warn')),
          el('td', { class: 'nowrap' }, pill(s.status, statusTone(s.status))),
          el('td', { class: 'num nowrap' }, s.phone || el('span', { class: 'muted' }, '未填'))
        );
      }))
    );

    const cards = el('div', { class: 'dt-mobile' }, ...stuRows.map(s => {
      const isSel = selected.has(s.id);
      return el('article', {
        class: isSel ? 'm-card is-sel' : 'm-card',
        onclick: () => {
          if (selected.has(s.id)) selected.delete(s.id);
          else selected.add(s.id);
          renderStudentTable();
        },
      },
        el('div', { class: 'm-card-head' },
          el('span', {}, el('strong', {}, s.name), el('span', { class: 'muted', style: 'margin-left:6px;font-weight:400' }, `${s.sex}`)),
          pill(s.status, statusTone(s.status))
        ),
        el('div', { class: 'm-card-grid' },
          el('div', { class: 'm-card-kv' }, el('span', { class: 'm-card-k' }, '校区'), el('span', {}, s.campus || '未分校区')),
          el('div', { class: 'm-card-kv' }, el('span', { class: 'm-card-k' }, '班级'), el('span', {}, s.class_name || '未分班'))
        )
      );
    }));

    stuListWrap.replaceChildren(el('div', { class: 'table-wrap dt-desktop is-sticky' }, tbl), cards);
  }

  function renderAssignView() {
    refillTargetSelects();
    renderAssignPills();
    renderStudentTable();

    const clearSelBtn = btn('清空勾选', {
      size: 'sm', variant: 'ghost',
      onClick: () => { selected.clear(); renderStudentTable(); },
    });

    stageWrap.replaceChildren(
      el('div', { class: 'cc-assign-layout' },
        el('section', { class: 'panel stack-sm' },
          qpHost,
          el('div', { class: 'filter-bar' },
            stuKw, stuSex, stuStatus,
            btn('重置', {
              size: 'sm', variant: 'ghost', className: 'btn-reset',
              onClick: () => {
                stuKw.value = ''; stuSex.value = ''; stuStatus.value = '';
                assignFilter = 'all';
                syncHash();
                renderAssignPills();
                loadStudents(true);
              },
            }),
            densityButton(),
            stuMeta
          ),
          stuListWrap,
          stuPager
        ),
        el('aside', { class: 'panel stack-sm cc-assign-side' },
          el('div', { class: 'row-between' },
            el('h2', { class: 'panel-title' }, '批量分配面板'),
            clearSelBtn
          ),
          selSummary,
          modeHint,
          el('div', { class: 'field' },
            el('label', { class: 'check-label' }, targetUseCampus, '分配 / 调整校区'),
            targetCampusSel
          ),
          el('div', { class: 'field' },
            el('label', { class: 'check-label' }, targetUseClass, '分配 / 调整班级'),
            targetClassSel
          ),
          linkTip,
          applyAssignBtn,
          canEdit ? el('div', { class: 'row gap-1 mt-1' },
            btn('新建校区', { size: 'sm', variant: 'outline', iconName: 'plus', onClick: () => openCampusModal(null) }),
            btn('新建班级', { size: 'sm', variant: 'outline', iconName: 'plus', onClick: () => openClassModal(null) })
          ) : null,
          !canEdit ? el('p', { class: 'muted-sm' }, '当前账号无编辑学生权限，仅支持查看。') : null
        )
      )
    );
  }

  function renderStage() {
    if (activeTab === 'assign') renderAssignView();
    else renderManageView();
  }

  async function loadStudents(resetPage = false, silent = false) {
    if (resetPage) offset = 0;
    const my = ++stuSeq;
    if (!silent) stuListWrap.replaceChildren(skeletonRows(4));
    try {
      const qs = new URLSearchParams({ sort: 'id_desc', limit: String(PAGE_SIZE), offset: String(offset) });
      if (stuKw.value.trim()) qs.set('q', stuKw.value.trim());
      if (stuSex.value) qs.set('sex', stuSex.value);
      if (stuStatus.value) qs.set('status', stuStatus.value);
      if (assignFilter === 'unassigned_campus') qs.set('campus', '__none__');
      else if (assignFilter === 'unassigned_class') qs.set('class_name', '__none__');
      const j = await api('/api/students?' + qs.toString(), undefined, 'GET', { silent });
      if (my !== stuSeq) return;
      stuRows = j.students || [];
      stuTotal = j.total ?? stuRows.length;
      stuMeta.textContent = `共 ${stuTotal} 人`;
      renderStudentTable();
      const pageNo = Math.floor(offset / PAGE_SIZE) + 1;
      const pageCount = Math.max(1, Math.ceil(stuTotal / PAGE_SIZE));
      stuPager.replaceChildren(...[
        el('span', { class: 'muted num' }, `共 ${stuTotal} 人 · 第 ${pageNo} / ${pageCount} 页`),
        pageCount > 1 ? el('div', { class: 'row gap-1' },
          btn('上一页', { size: 'sm', variant: 'outline', disabled: offset <= 0, onClick: () => { offset = Math.max(0, offset - PAGE_SIZE); loadStudents(); } }),
          btn('下一页', { size: 'sm', variant: 'outline', disabled: offset + PAGE_SIZE >= stuTotal, onClick: () => { offset += PAGE_SIZE; loadStudents(); } })
        ) : null,
      ].filter(Boolean));
    } catch (e) {
      if (my !== stuSeq) return;
      stuListWrap.replaceChildren(el('div', { class: 'text-danger' }, e.message || '加载学生失败'));
    }
  }

  async function loadMeta(silent = false) {
    const my = ++metaSeq;
    try {
      const [cps, clsResp, allJ, unCpJ, unClJ] = await Promise.all([
        getCampusItems(true),
        api('/api/classes', undefined, 'GET', { silent: true }),
        api('/api/students?limit=1', undefined, 'GET', { silent: true }),
        api('/api/students?campus=__none__&limit=1', undefined, 'GET', { silent: true }),
        api('/api/students?class_name=__none__&limit=1', undefined, 'GET', { silent: true }),
      ]);
      if (my !== metaSeq) return;
      campusItems = cps || [];
      classItems = (clsResp && clsResp.items) || [];
      teacherItems = (clsResp && clsResp.teachers) || [];
      totalStuCnt = Number(allJ && allJ.total) || 0;
      unassignedCampusCnt = Number(unCpJ && unCpJ.total) || 0;
      unassignedClassCnt = Number(unClJ && unClJ.total) || 0;
      renderKpis();
      if (activeTab === 'manage') renderManageView();
      else {
        refillTargetSelects();
        renderAssignPills();
      }
    } catch (e) {
      if (my === metaSeq && !silent) toast(e.message || '加载校区班级失败', 'err');
    }
  }

  stuKw.addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => loadStudents(true), 220); });
  [stuSex, stuStatus].forEach(s => s.addEventListener('change', () => loadStudents(true)));

  const unsub = onDataChange(['students', 'settings'], () => {
    loadMeta(true);
    if (activeTab === 'assign') loadStudents(false, true);
  });
  state.cleanup = () => { clearTimeout(searchTimer); unsub(); };

  const actions = [
    tabSeg,
    canEdit ? btn('新建校区', { variant: 'outline', iconName: 'plus', onClick: () => openCampusModal(null) }) : null,
    canEdit ? btn('新建班级', { iconName: 'plus', onClick: () => openClassModal(null) }) : null,
  ].filter(Boolean);

  m.append(
    pageHeader('校区与班级管理', '先建校区与班级，再一键将学生分配到对应校区和班级；改名自动级联同步', actions),
    el('div', { class: 'stack' }, kpiWrap, stageWrap)
  );

  await loadMeta(false);
  renderStage();
  if (activeTab === 'assign') await loadStudents(true);
}
