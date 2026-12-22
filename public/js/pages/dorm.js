// 宿舍楼控中心：批量建楼（已拆至 dorm_builder.js）+ 可视化房态图 + 待分宿联动 + 房间抽屉 + 智能预演分宿 + 门贴打印
import {
  api, state, has, fmtDT, statusTone, downloadFile,
  getCampusItems, getHashParams, setHashParams, invalidateMetaCache, onDataChange, navigate,
} from '../api.js';
import {
  el, btn, pill, pageHeader, emptyState, openDialog, askConfirm, toast,
  STUDENT_STATUSES, fillSelect, opText, matchKw, segControl, quickPillsBar, runAction, truncatedNotice,
} from '../ui.js';
import { openDrawer } from '../drawer.js';
import { createDataTable, densityButton } from '../table.js';
import { printDormDoorCards, printTableSheet } from '../print.js';
import { celebrate, sfx } from '../fx.js';
import { openDormModal, openSmartDormBuilder } from './dorm_builder.js';

export async function dorm(m) {
  const hp = getHashParams();
  const canManage = has('dorm.manage');
  const canViewStu = has('student.view');
  const canExport = has('report.export');

  let viewMode = hp.get('view') || 'grid'; // grid | occ | rooms
  let activeCampus = hp.get('campus') || ''; // '' = 全部, '__none__' = 未归属, else 校区名
  let activeBuilding = hp.get('b') || '';
  let pickedPending = null; // 选中的待分宿学生，用于高亮可入住房间
  let pendQuick = 'all'; // all | ready | unpaid
  let pendingKw = '';
  let roomKw = '';
  let campusItems = [];
  let unassignedCount = 0;
  const occFilter = { kw: '', b: '', sex: '', cls: '', status: '' };
  const roomFilter = { kw: '', b: '', sex: '', status: '' };
  let data = { dorms: [], occupants: [], pending: [], pending_truncated: false, pending_limit: 2000 };
  let loadSeq = 0;
  let clearPickedUi = null;

  const campusBarHost = el('div');
  const claimBarHost = el('div', { hidden: true });
  const summaryWrap = el('div', { class: 'grid-kpi' });
  const stageWrap = el('div', { class: 'stack' });

  function currentCampusParam() {
    return activeCampus === '__none__' ? '' : activeCampus;
  }

  function launchSingleDorm(existing, onDone) {
    openDormModal({
      existing,
      activeBuilding,
      campus: existing ? undefined : currentCampusParam(),
      onSaved: () => reload(true),
      onDone,
    });
  }

  function launchSmartBuilder() {
    openSmartDormBuilder({
      dorms: data.dorms,
      activeBuilding,
      campus: currentCampusParam(),
      onCreated: async (building, _r, selectedCampus) => {
        activeBuilding = building;
        if (selectedCampus !== undefined && activeCampus && activeCampus !== (selectedCampus || '__none__')) {
          activeCampus = selectedCampus || '__none__';
        }
        await reload(true);
      },
      onSingleCreate: () => launchSingleDorm(null),
    });
  }

  /* ---- 顶部校区胶囊切换条 ---- */
  function renderCampusBar() {
    const names = campusItems.map(c => c.name).filter(Boolean);
    if (activeCampus && activeCampus !== '__none__' && !names.includes(activeCampus)) {
      names.push(activeCampus);
    }
    if (!names.length && !unassignedCount && activeCampus !== '__none__') {
      campusBarHost.hidden = true;
      campusBarHost.replaceChildren();
      return;
    }
    campusBarHost.hidden = false;
    const pills = [
      { key: '', label: '全部校区' },
      ...names.map(nm => ({ key: nm, label: nm })),
    ];
    if (unassignedCount > 0 || activeCampus === '__none__') {
      pills.push({ key: '__none__', label: '未归属校区', tone: 'warn', count: unassignedCount > 0 ? unassignedCount : undefined });
    }
    campusBarHost.replaceChildren(quickPillsBar(pills, activeCampus, (next) => {
      if (next === activeCampus) return;
      activeCampus = next;
      activeBuilding = '';
      pickedPending = null;
      occFilter.b = '';
      roomFilter.b = '';
      setHashParams({ view: viewMode === 'grid' ? '' : viewMode, b: '', campus: activeCampus });
      reload(false);
    }));
  }

  /* ---- 未归属历史宿舍一键归属行动条 ---- */
  function renderClaimBar() {
    const canClaim = activeCampus === '__none__'
      && data.dorms.length > 0
      && canManage
      && campusItems.length > 0
      && (!state.me || !state.me.scope || state.me.scope.type !== 'classes');
    if (!canClaim) {
      claimBarHost.hidden = true;
      claimBarHost.replaceChildren();
      return;
    }
    const targetSel = el('select', { class: 'select select-sm', 'aria-label': '选择归属目标校区' },
      ...campusItems.map(c => el('option', { value: c.name }, c.name))
    );
    const claimBtn = btn('一键归属空房到该校区', {
      size: 'sm',
      variant: 'primary',
      iconName: 'building-2',
      onClick: async (e) => {
        const cp = targetSel.value;
        if (!cp) { toast('请选择目标校区', 'warn'); return; }
        const r = await runAction(e && e.currentTarget, () => api('/api/campus/claim-unassigned', {
          kind: 'dorm', campus: cp,
        }), {
          okMsg: (ret) => {
            const parts = [`已归属 ${ret.moved || 0} 间空房到「${cp}」`];
            if (ret.skipped_occupied) parts.push(`跳过 ${ret.skipped_occupied} 间已有人入住`);
            if (ret.skipped_conflict) parts.push(`跳过 ${ret.skipped_conflict} 间同名冲突`);
            return parts.join('（') + (parts.length > 1 ? '）' : '');
          },
        });
        if (r === undefined) return;
        invalidateMetaCache('campuses');
        await reload(true);
      },
    });
    claimBarHost.hidden = false;
    claimBarHost.replaceChildren(el('div', { class: 'notice', 'data-tone': 'warn' },
      el('span', {}, `发现 `, el('strong', { class: 'num' }, String(data.dorms.length)), ` 间未归属校区的历史宿舍，可一键批量归属全部空房（已有人入住或重名的房间会自动跳过）`),
      el('div', { class: 'row gap-1' }, targetSel, claimBtn)
    ));
  }

  /* ---- 智能自动分配（Dry-run 预览 + 策略 + 校区联动） ---- */
  function openAutoAssignDialog() {
    const campusNames = campusItems.map(c => c.name).filter(Boolean);
    const initCp = activeCampus === '__none__' ? '' : activeCampus;
    const cpSel = el('select', { class: 'select select-sm', 'aria-label': '选择分配校区' },
      el('option', { value: '', selected: !initCp }, '全部校区'),
      ...campusNames.map(nm => el('option', { value: nm, selected: nm === initCp }, nm))
    );
    const stratSel = el('select', { class: 'select select-sm' },
      el('option', { value: 'class' }, '同班优先同屋（推荐）'),
      el('option', { value: 'compact' }, '按楼栋顺序紧凑填满')
    );
    const bSel = el('select', { class: 'select select-sm' }, el('option', { value: '' }, '全部楼栋'));
    const syncBuildings = () => {
      const cp = cpSel.value;
      const blds = [...new Set(
        data.dorms
          .filter(d => !cp || (d.campus || '') === cp)
          .map(d => d.building)
          .filter(Boolean)
      )].sort();
      fillSelect(bSel, '全部楼栋', blds);
    };
    syncBuildings();

    const prevWrap = el('div', { class: 'stack-sm' });
    let lastPreview = null;

    async function runPreview() {
      prevWrap.replaceChildren(el('p', { class: 'muted' }, '正在计算分配方案…'));
      try {
        const payload = { dry_run: true, strategy: stratSel.value, building: bSel.value };
        if (cpSel.value) payload.campus = cpSel.value;
        const r = await api('/api/dorm/auto', payload);
        lastPreview = r;
        const parts = [
          el('div', { class: 'row gap-2' },
            pill(`预计分配 ${r.assigned} 人`, r.assigned ? 'ok' : 'neutral'),
            r.skipped.length ? pill(`跳过 ${r.skipped.length} 人`, 'warn') : null
          ),
        ];
        if (r.details.length) {
          parts.push(el('div', { class: 'table-wrap', style: 'max-height:220px' }, el('table', { class: 'tbl' },
            el('thead', {}, el('tr', {}, el('th', {}, '姓名'), el('th', {}, '性别'), el('th', {}, '校区'), el('th', {}, '班级'), el('th', {}, '预计宿舍'))),
            el('tbody', {}, r.details.map(x => el('tr', {},
              el('td', {}, el('strong', {}, x.name)), el('td', {}, x.sex),
              el('td', { class: 'muted' }, x.campus || '未归属'),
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
    cpSel.addEventListener('change', () => { syncBuildings(); runPreview(); });
    stratSel.addEventListener('change', runPreview);
    bSel.addEventListener('change', runPreview);

    openDialog({
      title: '智能自动分配（预览模式）',
      description: '严格按同校区匹配「报到中且必缴四项已齐」的未分宿学生；预览不会改动数据库',
      size: 'lg',
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'row gap-1' },
          campusNames.length ? el('label', { class: 'muted' }, '校区：') : null,
          campusNames.length ? cpSel : null,
          el('label', { class: 'muted' }, '策略：'), stratSel,
          el('label', { class: 'muted' }, '楼栋：'), bSel
        ),
        prevWrap
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '确认执行分配',
          variant: 'primary',
          iconName: 'sparkles',
          onClick: async ({ event }) => {
            if (!lastPreview || !lastPreview.assigned) { toast('没有可分配的学生', 'warn'); return false; }
            const payload = { dry_run: false, strategy: stratSel.value, building: bSel.value };
            if (cpSel.value) payload.campus = cpSel.value;
            const r = await runAction(event && event.currentTarget, () => api('/api/dorm/auto', payload), {
              okMsg: (ret) => `自动分配完成：成功 ${ret.assigned} 人`,
            });
            if (r === undefined) return false;
            celebrate();
            sfx('ok');
            await reload(true);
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
      const rmCampus = String(rm.campus || '');
      const compatPending = sortPending(data.pending.filter(p => p.sex === rm.sex && String(p.campus || '') === rmCampus));
      const freeBeds = Math.max(0, rm.beds - rm.used);
      let hist = [];
      try { hist = (await api(`/api/dorm/history?dorm_id=${rm.id}`, undefined, 'GET', { silent: true })).rows || []; } catch {}

      const pendSel = el('select', { class: 'select select-sm flex-1' },
        compatPending.length
          ? compatPending.map(p => el('option', { value: p.id }, `${p.name}（${p.class_name || '未分班'} · ${p.fee_ok ? '已缴齐' : '未齐'}）`))
          : el('option', { value: '' }, `暂无同校区待分宿${rm.sex}生`)
      );

      dlg.update({
        title: `${rm.building} · ${rm.room}`,
        subtitle: `${rmCampus || '未归属校区'} · ${rm.floor} 层 · ${rm.sex}生宿舍 · 已住 ${rm.used}/${rm.beds} 床${rm.note ? ` · 备注：${rm.note}` : ''}`,
        badges: [
          rmCampus ? pill(rmCampus, 'info') : pill('未归属', 'warn'),
          rm.bad ? pill(`不可用${rm.note ? ' · ' + rm.note : ''}`, 'danger') : pill(freeBeds ? `空 ${freeBeds} 床` : '已满', freeBeds ? 'ok' : 'neutral'),
        ],
        actions: canManage ? [
          btn('编辑', { size: 'sm', variant: 'outline', iconName: 'pencil', onClick: () => launchSingleDorm(rm, renderRoom) }),
          btn('删除', {
            size: 'sm',
            variant: 'destructive-outline',
            iconName: 'trash',
            disabled: occ.length > 0,
            title: occ.length > 0 ? '房间有人入住，请先退床后再删' : '删除该空房间',
            onClick: async (e) => {
              const target = e && e.currentTarget;
              if (!(await askConfirm('删除宿舍？', `${rmCampus ? rmCampus + ' · ' : ''}${rm.building} ${rm.room}`, { danger: true, ok: '确认删除' }))) return;
              const r = await runAction(target, () => api('/api/dorms/delete', { id: rm.id }), { okMsg: '宿舍已删除' });
              if (r === undefined) return;
              invalidateMetaCache('campuses');
              dlg.close();
              await reload(true);
            },
          }),
          btn(rm.bad ? '恢复可用' : '标为不可用', {
            size: 'sm', variant: rm.bad ? 'outline' : 'destructive-outline',
            onClick: async (e) => {
              if (rm.bad) {
                const r = await runAction(e && e.currentTarget, () => api('/api/dorms/save', { ...rm, bad: false, note: '' }), { okMsg: '已恢复可用' });
                if (r === undefined) return;
                await reload(true);
                renderRoom();
                return;
              }
              const rInp = el('input', { class: 'input', value: rm.note || '厕所', placeholder: '如 厕所 / 水房 / 维修中' });
              openDialog({
                title: `标为不可用：${rm.building} ${rm.room}`,
                description: '标为不可用后将禁止分配学生且不计入空床数',
                content: el('div', { class: 'stack-sm' },
                  el('div', { class: 'row gap-1' },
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
                    label: '确认标为不可用',
                    variant: 'destructive',
                    onClick: async ({ event }) => {
                      const r = await runAction(event && event.currentTarget, () => api('/api/dorms/save', {
                        ...rm, bad: true, note: rInp.value.trim() || '不可用',
                      }), { okMsg: '已标为不可用' });
                      if (r === undefined) return false;
                      await reload(true);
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
                el('td', { class: 'nowrap' }, el('div', { class: 'row gap-1' },
                  btn('调宿', { size: 'sm', variant: 'outline', onClick: () => openSwapDialog(o, renderRoom) }),
                  btn('退床', {
                    size: 'sm', variant: 'destructive-outline',
                    onClick: async (e) => {
                      const target = e && e.currentTarget;
                      if (!(await askConfirm('办理退床？', `将 ${o.name} 移出 ${rm.building} ${rm.room}？`, { danger: true }))) return;
                      const r = await runAction(target, () => api('/api/dorm/unassign', { student_id: o.student_id }), { okMsg: '已退床' });
                      if (r === undefined) return;
                      await reload(true);
                      renderRoom();
                    },
                  })
                ))
              )))
            )) : el('p', { class: 'muted' }, '当前房间空置')
          ),
          !rm.bad && freeBeds > 0 ? el('div', { class: 'stack-sm', style: 'padding:12px;background:var(--muted);border-radius:var(--radius)' },
            el('strong', { style: 'font-size:var(--text-sm)' }, `快捷安排${rm.sex}生入住`),
            el('div', { class: 'row gap-1' },
              pendSel,
              btn('安排入住', {
                size: 'sm', disabled: !compatPending.length,
                onClick: async (e) => {
                  if (!pendSel.value) return;
                  const r = await runAction(e && e.currentTarget, () => api('/api/dorm/assign', {
                    student_id: Number(pendSel.value), dorm_id: rm.id,
                  }), { okMsg: '已安排入住' });
                  if (r === undefined) return;
                  sfx('ok');
                  await reload(true);
                  renderRoom();
                },
              })
            )
          ) : null,
          el('div', { class: 'row gap-1' },
            btn('打印本房门贴', { size: 'sm', variant: 'outline', iconName: 'printer', onClick: () => printDormDoorCards([rm], occ) }),
            canManage && occ.length === 0 ? btn('删除宿舍', {
              size: 'sm', variant: 'destructive-outline', iconName: 'trash',
              onClick: async (e) => {
                const target = e && e.currentTarget;
                if (!(await askConfirm('删除宿舍？', `${rm.building} ${rm.room}`, { danger: true }))) return;
                const r = await runAction(target, () => api('/api/dorms/delete', { id: rm.id }), { okMsg: '已删除' });
                if (r === undefined) return;
                dlg.close();
                await reload(true);
              },
            }) : null
          ),
          el('hr', { class: 'divider', style: 'margin:4px 0' }),
          el('h3', { class: 'panel-title' }, `本房入住历史（${hist.length} 条）`),
          hist.length ? el('div', { class: 'timeline' }, ...hist.slice(0, 15).map(h => el('div', { class: 'tl-item' },
            el('span', { class: 'tl-dot', style: h.active ? '' : 'background:var(--muted-foreground)' }),
            el('div', { class: 'flex-1' },
              el('div', { class: 'row-between' }, el('strong', {}, h.name || `#${h.student_id}`), pill(h.active ? '在住' : '已离', h.active ? 'ok' : 'neutral')),
              el('div', { class: 'muted num' }, `${fmtDT(h.at)} · ${opText(h)}`)
            )
          ))) : el('p', { class: 'muted' }, '暂无历史记录')
        ],
      });
    }
    await renderRoom();
  }

  async function openSwapDialog(occA, onDone) {
    const aCampus = String(occA.student_campus !== undefined ? occA.student_campus : (occA.campus || ''));
    const curDormCampus = String(occA.campus || '');
    let scopeData = data;
    if (activeCampus !== '' && activeCampus !== (aCampus || '__none__')) {
      try {
        scopeData = await api('/api/dorms?campus=' + encodeURIComponent(aCampus || '__none__'));
      } catch (e) {
        toast((e && e.message) || '加载学生所属校区宿舍失败', 'err');
        return;
      }
    }
    const scDorms = scopeData.dorms || [];
    const scOccs = scopeData.occupants || [];
    const others = scOccs.filter(o => (
      o.sex === occA.sex
      && String(o.student_campus ?? o.campus ?? '') === aCampus
      && String(o.campus || '') === aCampus
      && o.student_id !== occA.student_id
      && o.dorm_id !== occA.dorm_id
    ));
    const rooms = scDorms.filter(d => (
      !d.bad
      && d.sex === occA.sex
      && String(d.campus || '') === aCampus
      && d.id !== occA.dorm_id
      && d.used < d.beds
    ));
    const modeSel = el('select', { class: 'select select-sm' },
      el('option', { value: 'move' }, '移入同校区其他空床'),
      el('option', { value: 'swap' }, '与同校区同性学生互换')
    );
    const roomSel = el('select', { class: 'select' },
      rooms.length ? rooms.map(d => el('option', { value: d.id }, `${d.building} ${d.floor}层 ${d.room}（${d.used}/${d.beds}）`)) : el('option', { value: '' }, '该校区暂无可用空床')
    );
    const emptyHint = !rooms.length
      ? el('p', { class: 'field-hint text-warn', style: 'margin:0' }, '该校区暂无可用空床，可先将未归属历史空房一键归属到该校区，或新建宿舍。')
      : null;
    const stuSel = el('select', { class: 'select', hidden: true },
      others.length ? others.map(o => el('option', { value: o.student_id }, `${o.name}（${o.building} ${o.room} · ${o.class_name || '未分班'}）`)) : el('option', { value: '' }, '同校区无其他同性在住生')
    );
    const mismatchNotice = curDormCampus !== aCampus
      ? el('div', { class: 'notice', 'data-tone': 'warn' },
          `该生属「${aCampus || '未分校区'}」，当前暂住「${curDormCampus || '未归属校区'} · ${occA.building} ${occA.room}」，可直接移入所属校区的空床。`
        )
      : null;
    modeSel.addEventListener('change', () => {
      const sw = modeSel.value === 'swap';
      roomSel.hidden = sw;
      if (emptyHint) emptyHint.hidden = sw;
      stuSel.hidden = !sw;
    });
    openDialog({
      title: `调宿 / 互换：${occA.name}`,
      description: `学生所属：${aCampus || '未分校区'} · 当前入住：${curDormCampus || '未归属校区'} · ${occA.building} ${occA.room}（仅限同校区同性别）`,
      content: el('div', { class: 'stack-sm' }, mismatchNotice, modeSel, roomSel, emptyHint, stuSel),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '确认执行',
          variant: 'primary',
          onClick: async ({ event }) => {
            if (modeSel.value === 'move' && !roomSel.value) { toast('该校区暂无可用的目标宿舍', 'warn'); return false; }
            if (modeSel.value === 'swap' && !stuSel.value) { toast('该校区暂无可互换的同性在住生', 'warn'); return false; }
            const r = await runAction(event && event.currentTarget, () => (
              modeSel.value === 'move'
                ? api('/api/dorm/assign', { student_id: occA.student_id, dorm_id: Number(roomSel.value) })
                : api('/api/dorm/swap', { a: occA.student_id, b: Number(stuSel.value) })
            ), { okMsg: '调宿成功' });
            if (r === undefined) return false;
            sfx('ok');
            await reload(true);
            if (onDone) onDone();
          },
        },
      ],
    });
  }

  function sortPending(list) {
    return list.slice().sort((a, b) => {
      const feeDiff = (b.fee_ok ? 1 : 0) - (a.fee_ok ? 1 : 0);
      if (feeDiff !== 0) return feeDiff;
      return String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN');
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
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '待分宿学生'), el('div', { class: 'kpi-val' }, `${data.pending.length}${data.pending_truncated ? '+' : ''}`), el('div', { class: 'kpi-sub num' }, `其中已缴齐 ${readyPend} 人`))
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

    // 左侧待分宿队列（保留筛选词）
    const pKw = el('input', { type: 'search', class: 'input input-sm', value: pendingKw, placeholder: '搜待分宿姓名/班级…', style: 'width:100%' });
    const pList = el('div', { class: 'pend-list' });
    const pBanner = el('div', { class: 'notice', 'data-tone': 'info', hidden: true });
    const pTruncHost = el('div');

    const renderPending = () => {
      if (pickedPending && !data.pending.some(x => x.id === pickedPending.id)) pickedPending = null;
      pBanner.hidden = !pickedPending;
      if (pickedPending) {
        const missingCampus = campusItems.length > 0 && !String(pickedPending.campus || '').trim();
        pBanner.dataset.tone = missingCampus ? 'warn' : 'info';
        if (missingCampus) {
          pBanner.replaceChildren(
            el('span', {}, `「`, el('strong', {}, pickedPending.name), `」尚未分校区，请先为其分配校区后再分配宿舍`, el('span', { class: 'muted-sm', style: 'margin-left:6px' }, '按 Esc 取消')),
            el('div', { class: 'row gap-1' },
              btn('去分校区', {
                size: 'sm', variant: 'outline', iconName: 'building-2',
                onClick: () => navigate('#classes', { tab: 'assign', filter: 'unassigned_campus' }),
              }),
              btn('取消', { size: 'sm', variant: 'ghost', onClick: () => { pickedPending = null; renderPending(); renderFloors(); } })
            )
          );
        } else {
          const cpLabel = pickedPending.campus ? ` · ${pickedPending.campus}` : '';
          pBanner.replaceChildren(
            el('span', {}, `已选 `, el('strong', {}, pickedPending.name), `（${pickedPending.sex}${cpLabel}），点击右侧同校区高亮房间即可入住`, el('span', { class: 'muted-sm', style: 'margin-left:6px' }, '按 Esc 取消')),
            el('div', { class: 'row gap-1' },
              btn('同班秒分', {
                size: 'sm',
                onClick: async (e) => {
                  if (!pickedPending) return;
                  const stu = pickedPending;
                  const r = await runAction(e && e.currentTarget, () => api('/api/dorm/quick-assign', {
                    student_id: stu.id, strategy: 'class', building: activeBuilding,
                  }), {
                    okMsg: (ret) => `${stu.name} → ${ret.dorm.building} ${ret.dorm.room}`,
                  });
                  if (r === undefined) return;
                  sfx('ok');
                  pickedPending = null;
                  reload(true);
                },
              }),
              btn('取消', { size: 'sm', variant: 'ghost', onClick: () => { pickedPending = null; renderPending(); renderFloors(); } })
            )
          );
        }
      }

      const tn = truncatedNotice({ truncated: data.pending_truncated, limit: data.pending_limit }, '待分宿列表已截断');
      pTruncHost.replaceChildren(...(tn ? [tn] : []));

      const list = sortPending(data.pending.filter(p => {
        if (pendQuick === 'ready' && !p.fee_ok) return false;
        if (pendQuick === 'unpaid' && p.fee_ok) return false;
        return matchKw(pendingKw, p.name, p.campus, p.class_name, p.sex, p.phone);
      }));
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
        el('div', { class: 'muted-sm' }, `${!activeCampus && p.campus ? p.campus + ' · ' : (campusItems.length && !p.campus ? '未分校区 · ' : '')}${p.class_name || '未分班'} · ${p.status}`)
      )));
    };
    pKw.addEventListener('input', () => { pendingKw = pKw.value; renderPending(); });

    // 右侧房态图（保留搜索词，切换楼栋不重建搜索框）
    const floorHost = el('div');
    const bTabsHost = el('div');
    const doorBtnHost = el('div');
    const rmSearch = el('input', { type: 'search', class: 'input input-sm', value: roomKw, placeholder: '筛选房号/学生…', style: 'width:160px' });

    const renderBuildingTabs = () => {
      if (!buildings.length) {
        bTabsHost.replaceChildren(el('h2', { class: 'panel-title' }, '房态总览'));
        doorBtnHost.replaceChildren();
        return;
      }
      bTabsHost.replaceChildren(quickPillsBar(
        buildings.map(b => ({ key: b, label: b, count: data.dorms.filter(d => d.building === b).length })),
        activeBuilding,
        (b) => {
          activeBuilding = b;
          setHashParams({ view: viewMode === 'grid' ? '' : viewMode, b, campus: activeCampus });
          renderBuildingTabs();
          renderFloors();
        }
      ));
      const printNodes = [];
      if (activeBuilding) {
        const bLabel = `${activeCampus && activeCampus !== '__none__' ? activeCampus + ' · ' : ''}${activeBuilding}`;
        printNodes.push(btn('打印本楼门贴', {
          size: 'sm', variant: 'outline', iconName: 'printer',
          onClick: () => printDormDoorCards(data.dorms.filter(d => d.building === activeBuilding), data.occupants, bLabel),
        }));
        if (canManage) {
          const bRooms = data.dorms.filter(d => d.building === activeBuilding);
          const freeIds = bRooms.filter(d => d.used === 0).map(d => d.id);
          const occCnt = bRooms.length - freeIds.length;
          printNodes.push(btn('删除本楼空房', {
            size: 'sm',
            variant: 'destructive-outline',
            iconName: 'trash',
            disabled: !freeIds.length,
            title: freeIds.length ? `删除 ${freeIds.length} 间空房（跳过 ${occCnt} 间有人入住）` : '当前楼栋没有可删除的空房',
            onClick: async (e) => {
              const target = e && e.currentTarget;
              const scopeTip = activeCampus === '' ? '（当前为全部校区视图，仅删除下方可见楼栋空房）' : '';
              const msg = `将删除「${bLabel}」的 ${freeIds.length} 间空房${occCnt ? `，自动跳过 ${occCnt} 间有人入住的房间` : ''}${scopeTip}。删除后不可恢复。`;
              if (!(await askConfirm('删除本楼空房？', msg, { danger: true, ok: '确认批量删除' }))) return;
              const r = await runAction(target, () => api('/api/dorms/batch-delete', { ids: freeIds }), {
                okMsg: (ret) => `已删除 ${ret.deleted} 间空房${ret.skipped_occupied ? `（跳过 ${ret.skipped_occupied} 间有人入住）` : ''}`,
              });
              if (r === undefined) return;
              invalidateMetaCache('campuses');
              await reload(true);
            },
          }));
        }
      }
      doorBtnHost.replaceChildren(...printNodes);
    };

    const renderFloors = () => {
      if (!data.dorms.length) {
        floorHost.replaceChildren(emptyState('building-2', '还没有创建宿舍', canManage ? '点击右上角「新建宿舍」即可 3 秒生成整栋楼房态' : '请联系宿管或校长创建宿舍'));
        return;
      }
      const list = data.dorms.filter(d => {
        if (activeBuilding && d.building !== activeBuilding) return false;
        const names = (occByDorm.get(d.id) || []).map(o => o.name).join(' ');
        return matchKw(roomKw, d.room, `${d.floor}层`, d.sex, names, d.note);
      });
      const byFloor = new Map();
      for (const d of list) {
        if (!byFloor.has(d.floor)) byFloor.set(d.floor, []);
        byFloor.get(d.floor).push(d);
      }
      const floors = [...byFloor.keys()].sort((a, b) => a - b);
      if (!floors.length) {
        floorHost.replaceChildren(emptyState('search', '该楼栋下没有匹配的房间', roomKw ? '可点击「重置」清空筛选关键词' : ''));
        return;
      }
      floorHost.replaceChildren(...floors.map(fl => {
        const rms = byFloor.get(fl);
        const usable = rms.filter(d => !d.bad);
        const totalBeds = usable.reduce((a, d) => a + (Number(d.beds) || 0), 0);
        const usedBeds = usable.reduce((a, d) => a + (Number(d.used) || 0), 0);
        const freeN = Math.max(0, totalBeds - usedBeds);
        const occPct = totalBeds > 0 ? Math.round((usedBeds / totalBeds) * 100) : 0;
        const fillCls = occPct >= 100 ? 'floor-occ-fill is-full' : (occPct >= 80 ? 'floor-occ-fill is-high' : 'floor-occ-fill');
        const fillBar = el('div', {
          class: 'floor-occ-bar',
          role: 'progressbar',
          'aria-valuemin': '0',
          'aria-valuemax': '100',
          'aria-valuenow': String(occPct),
          'aria-label': `${fl}层入住率 ${occPct}%`,
          title: `本层入住率 ${occPct}%（${usedBeds}/${totalBeds} 床）`,
        }, el('div', { class: fillCls, style: `width:${Math.min(100, occPct)}%` }));

        return el('div', { class: 'floor-band' },
          el('h3', { class: 'floor-title num' },
            el('span', {}, `${activeBuilding || ''} · ${fl} 层`),
            fillBar,
            el('span', { class: 'muted-sm' }, `${rms.length} 间 · 入住 ${usedBeds}/${totalBeds}（${occPct}%）· 空 ${freeN} 床`)
          ),
          el('div', { class: 'room-grid' }, ...rms.map(d => {
            const occ = occByDorm.get(d.id) || [];
            const full = !d.bad && d.used >= d.beds;
            const sameCampus = pickedPending && (String(d.campus || '') === String(pickedPending.campus || ''));
            const compat = pickedPending && !d.bad && !full && d.sex === pickedPending.sex && sameCampus;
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
              onclick: async (e) => {
                if (compat && pickedPending) {
                  const stu = pickedPending;
                  const r = await runAction(e && e.currentTarget, () => api('/api/dorm/assign', {
                    student_id: stu.id, dorm_id: d.id,
                  }), {
                    okMsg: `已将 ${stu.name} 分入 ${d.building} ${d.room}`,
                  });
                  if (r === undefined) return;
                  sfx('ok');
                  pickedPending = null;
                  reload(true);
                } else {
                  openRoomDrawer(d.id);
                }
              },
            },
              el('div', { class: 'room-head' },
                el('span', { class: 'room-no' }, d.room),
                el('span', { class: 'muted-sm num' }, d.bad ? '不可用' : `${d.sex} ${d.used}/${d.beds}`)
              ),
              (!activeCampus && d.campus) ? el('div', { class: 'muted-sm', style: 'margin-top:-2px' }, d.campus) : null,
              el('div', { class: 'bed-dots' }, ...Array.from({ length: d.beds }, (_, i) => {
                const p = occ[i];
                return el('i', {
                  class: i < d.used ? 'bed-dot is-used' : 'bed-dot',
                  title: p ? `${i + 1}号床：${p.name}` : `${i + 1}号床：空床`,
                });
              })),
              el('div', { class: 'room-names' }, d.bad ? (d.note || '不可用') : (occ.map(o => o.name).join('、') || '空房'))
            );
          }))
        );
      }));
    };
    rmSearch.addEventListener('input', () => { roomKw = rmSearch.value; renderFloors(); });

    const pSeg = segControl([
      { value: 'all', label: `全部(${data.pending.length})` },
      { value: 'ready', label: `已缴齐(${data.pending.filter(p => p.fee_ok).length})` },
      { value: 'unpaid', label: '未齐' },
    ], pendQuick, v => { pendQuick = v; renderPending(); }, 'seg-sm');

    const resetRmBtn = btn('重置', {
      size: 'sm', variant: 'ghost', className: 'btn-reset',
      onClick: () => { roomKw = ''; rmSearch.value = ''; renderFloors(); },
    });

    clearPickedUi = () => {
      if (!pickedPending) return;
      pickedPending = null;
      renderPending();
      renderFloors();
    };

    renderBuildingTabs();
    renderPending();
    renderFloors();

    stageWrap.replaceChildren(
      pBanner,
      el('div', { class: 'dorm-layout' },
        el('section', { class: 'panel stack-sm' },
          el('h2', { class: 'panel-title' }, '待分宿队列（已缴齐优先）'),
          pSeg,
          pKw,
          pTruncHost,
          pList
        ),
        el('section', { class: 'panel stack-sm' },
          el('div', { class: 'row-between' },
            bTabsHost,
            el('div', { class: 'row gap-1' },
              rmSearch,
              resetRmBtn,
              doorBtnHost
            )
          ),
          floorHost
        )
      )
    );
  }

  function renderOccView() {
    clearPickedUi = null;
    const kw = el('input', { type: 'search', class: 'input input-sm filter-kw', value: occFilter.kw, placeholder: '搜索姓名、班级、手机、楼栋、宿舍或经办人…' });
    const bSel = el('select', { class: 'select select-sm' });
    const sxSel = el('select', { class: 'select select-sm' },
      el('option', { value: '' }, '全部性别'),
      el('option', { value: '男', selected: occFilter.sex === '男' }, '男'),
      el('option', { value: '女', selected: occFilter.sex === '女' }, '女')
    );
    const clSel = el('select', { class: 'select select-sm' });
    const stSel = el('select', { class: 'select select-sm' },
      el('option', { value: '' }, '全部状态'),
      ...STUDENT_STATUSES.map(s => el('option', { value: s, selected: occFilter.status === s }, s))
    );
    fillSelect(bSel, '全部楼栋', [...new Set(data.dorms.map(d => d.building).filter(Boolean))].sort());
    if (occFilter.b) bSel.value = occFilter.b;
    fillSelect(clSel, '全部班级', [...new Set(data.occupants.map(o => o.class_name).filter(Boolean))].sort(), [['__none__', '未分班']]);
    if (occFilter.cls) clSel.value = occFilter.cls;

    const dt = createDataTable({
      rowId: o => o.student_id,
      columns: [
        { key: 'name', label: '姓名', sortable: true, render: o => canViewStu ? el('button', { type: 'button', class: 'link-btn', onclick: () => state.openStudentDrawer && state.openStudentDrawer(o.student_id, { tab: 'dorm' }) }, o.name) : el('strong', {}, o.name) },
        { key: 'sex', label: '性别', sortable: true },
        {
          key: 'campus', label: '校区', sortable: true, class: 'nowrap',
          render: o => {
            const mismatch = o.student_campus && o.student_campus !== o.campus;
            if (!mismatch) return o.campus || el('span', { class: 'muted' }, '未归属');
            return el('div', { class: 'stack-sm', style: 'gap:2px' },
              el('span', {}, o.campus || el('span', { class: 'muted' }, '未归属')),
              el('span', { class: 'fs-xs text-warn' }, `学生属 ${o.student_campus}`)
            );
          },
        },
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
          render: o => el('div', { class: 'row gap-1' },
            btn('调宿', { size: 'sm', variant: 'outline', onClick: () => openSwapDialog(o) }),
            btn('退床', {
              size: 'sm', variant: 'destructive-outline',
              onClick: async (e) => {
                const target = e && e.currentTarget;
                if (!(await askConfirm('办理退床？', `${o.name}（${o.building} ${o.room}）`, { danger: true }))) return;
                const r = await runAction(target, () => api('/api/dorm/unassign', { student_id: o.student_id }), { okMsg: '已退床' });
                if (r !== undefined) reload(true);
              },
            })
          ),
        },
      ],
      emptyIcon: 'bed-double',
      emptyTitle: '暂无已分宿学生',
    });

    const getFiltered = () => data.occupants.filter(o => {
      if (occFilter.b && o.building !== occFilter.b) return false;
      if (occFilter.sex && o.sex !== occFilter.sex) return false;
      if (occFilter.cls === '__none__' && o.class_name) return false;
      if (occFilter.cls && occFilter.cls !== '__none__' && o.class_name !== occFilter.cls) return false;
      if (occFilter.status && o.status !== occFilter.status) return false;
      return matchKw(occFilter.kw, o.name, o.class_name, o.phone, o.idcard_mask, o.building, o.room, `${o.floor}层`, o.by_name, o.by);
    });
    const refresh = () => dt.setRows(getFiltered(), { resetPage: true });
    kw.addEventListener('input', () => { occFilter.kw = kw.value; refresh(); });
    bSel.addEventListener('change', () => { occFilter.b = bSel.value; refresh(); });
    sxSel.addEventListener('change', () => { occFilter.sex = sxSel.value; refresh(); });
    clSel.addEventListener('change', () => { occFilter.cls = clSel.value; refresh(); });
    stSel.addEventListener('change', () => { occFilter.status = stSel.value; refresh(); });
    refresh();

    const resetBtn = btn('重置', {
      size: 'sm', variant: 'ghost', className: 'btn-reset',
      onClick: () => {
        occFilter.kw = ''; occFilter.b = ''; occFilter.sex = ''; occFilter.cls = ''; occFilter.status = '';
        kw.value = ''; bSel.value = ''; sxSel.value = ''; clSel.value = ''; stSel.value = '';
        refresh();
      },
    });

    stageWrap.replaceChildren(el('section', { class: 'panel' },
      el('div', { class: 'panel-head' },
        el('h2', { class: 'panel-title' }, `学生分宿明细（${data.occupants.length} 人）`),
        el('div', { class: 'row gap-1' },
          btn('打印分宿表', {
            size: 'sm', variant: 'outline', iconName: 'printer',
            onClick: () => {
              const rows = getFiltered();
              printTableSheet('学生分宿名单', `共 ${rows.length} 人`, ['姓名', '性别', '校区', '班级', '楼栋', '楼层', '宿舍号', '手机号', '经办人'],
                rows.map(o => [o.name, o.sex, o.campus || '未归属', o.class_name || '未分班', o.building, o.floor, o.room, o.phone || '', opText(o)]));
            },
          }),
          canExport ? btn('导出 Excel', { size: 'sm', variant: 'outline', iconName: 'download', onClick: () => downloadFile('/api/report/dorm-assign?format=xlsx', '学生分宿名单.xlsx').catch(e => toast(e.message, 'err')) }) : null
        )
      ),
      el('div', { class: 'filter-bar' }, kw, bSel, sxSel, clSel, stSel, resetBtn, densityButton()),
      dt.el
    ));
  }

  function renderRoomsView() {
    clearPickedUi = null;
    const occByDorm = new Map();
    for (const o of data.occupants) {
      if (!occByDorm.has(o.dorm_id)) occByDorm.set(o.dorm_id, []);
      occByDorm.get(o.dorm_id).push(o.name);
    }
    const kw = el('input', { type: 'search', class: 'input input-sm filter-kw', value: roomFilter.kw, placeholder: '搜楼栋、房号、在住学生或备注…' });
    const bSel = el('select', { class: 'select select-sm' });
    const sxSel = el('select', { class: 'select select-sm' },
      el('option', { value: '' }, '全部性别'),
      el('option', { value: '男', selected: roomFilter.sex === '男' }, '男'),
      el('option', { value: '女', selected: roomFilter.sex === '女' }, '女')
    );
    const stSel = el('select', { class: 'select select-sm' },
      el('option', { value: '' }, '全部状态'),
      el('option', { value: 'free', selected: roomFilter.status === 'free' }, '有空床'),
      el('option', { value: 'full', selected: roomFilter.status === 'full' }, '已满'),
      el('option', { value: 'bad', selected: roomFilter.status === 'bad' }, '不可用')
    );
    fillSelect(bSel, '全部楼栋', [...new Set(data.dorms.map(d => d.building).filter(Boolean))].sort());
    if (roomFilter.b) bSel.value = roomFilter.b;

    const dt = createDataTable({
      rowId: d => d.id,
      selectable: canManage,
      bulkActions: canManage ? [
        {
          label: '批量删除所选空房',
          iconName: 'trash',
          variant: 'destructive',
          onClick: async (ids, rows, clear) => {
            const freeCnt = rows.filter(d => d.used === 0).length;
            const occCnt = rows.length - freeCnt;
            if (!freeCnt) {
              toast('所选房间均有人入住，请先退床后再删除', 'warn');
              return;
            }
            const msg = `共选 ${rows.length} 间：将删除 ${freeCnt} 间空房${occCnt ? `，自动跳过 ${occCnt} 间有人入住的房间` : ''}。删除后不可恢复。`;
            if (!(await askConfirm('批量删除所选空房？', msg, { danger: true, ok: '确认删除' }))) return;
            const r = await runAction(null, () => api('/api/dorms/batch-delete', { ids }), {
              okMsg: (ret) => `已删除 ${ret.deleted} 间空房${ret.skipped_occupied ? `（跳过 ${ret.skipped_occupied} 间有人入住）` : ''}`,
            });
            if (r === undefined) return;
            clear();
            invalidateMetaCache('campuses');
            await reload(true);
          },
        },
      ] : [],
      columns: [
        { key: 'campus', label: '校区', sortable: true, class: 'nowrap', render: d => d.campus || el('span', { class: 'muted' }, '未归属') },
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
          render: d => el('div', { class: 'row gap-1' },
            btn('详情', { size: 'sm', variant: 'outline', onClick: () => openRoomDrawer(d.id) }),
            canManage ? btn('编辑', { size: 'sm', variant: 'outline', onClick: () => launchSingleDorm(d) }) : null,
            canManage ? btn('删除', {
              size: 'sm',
              variant: 'destructive-outline',
              disabled: d.used > 0,
              title: d.used > 0 ? '房间有人入住，请先退床后再删' : '删除该空房间',
              onClick: async (e) => {
                const target = e && e.currentTarget;
                if (!(await askConfirm('删除宿舍？', `${d.campus ? d.campus + ' · ' : ''}${d.building} ${d.room}`, { danger: true, ok: '确认删除' }))) return;
                const r = await runAction(target, () => api('/api/dorms/delete', { id: d.id }), { okMsg: '宿舍已删除' });
                if (r === undefined) return;
                invalidateMetaCache('campuses');
                await reload(true);
              },
            }) : null
          ),
        },
      ],
      emptyIcon: 'building-2',
      emptyTitle: '暂无匹配宿舍',
    });
    const refresh = () => dt.setRows(data.dorms.filter(d => {
      if (roomFilter.b && d.building !== roomFilter.b) return false;
      if (roomFilter.sex && d.sex !== roomFilter.sex) return false;
      if (roomFilter.status === 'free' && (d.bad || d.used >= d.beds)) return false;
      if (roomFilter.status === 'full' && (d.bad || d.used < d.beds)) return false;
      if (roomFilter.status === 'bad' && !d.bad) return false;
      return matchKw(roomFilter.kw, d.building, d.room, `${d.floor}层`, (occByDorm.get(d.id) || []).join(' '), d.note);
    }), { resetPage: true });
    kw.addEventListener('input', () => { roomFilter.kw = kw.value; refresh(); });
    bSel.addEventListener('change', () => { roomFilter.b = bSel.value; refresh(); });
    sxSel.addEventListener('change', () => { roomFilter.sex = sxSel.value; refresh(); });
    stSel.addEventListener('change', () => { roomFilter.status = stSel.value; refresh(); });
    refresh();

    const resetBtn = btn('重置', {
      size: 'sm', variant: 'ghost', className: 'btn-reset',
      onClick: () => {
        roomFilter.kw = ''; roomFilter.b = ''; roomFilter.sex = ''; roomFilter.status = '';
        kw.value = ''; bSel.value = ''; sxSel.value = ''; stSel.value = '';
        refresh();
      },
    });

    stageWrap.replaceChildren(el('section', { class: 'panel' },
      el('div', { class: 'filter-bar' }, kw, bSel, sxSel, stSel, resetBtn, densityButton()),
      dt.el
    ));
  }

  function renderView() {
    setHashParams({ view: viewMode === 'grid' ? '' : viewMode, b: activeBuilding, campus: activeCampus });
    if (viewMode === 'grid') renderGridView();
    else if (viewMode === 'occ') renderOccView();
    else renderRoomsView();
  }

  async function reload(silent = false) {
    const my = ++loadSeq;
    try {
      const qs = activeCampus ? `?campus=${encodeURIComponent(activeCampus)}` : '';
      const [j, cps] = await Promise.all([
        api('/api/dorms' + qs, undefined, 'GET', { silent }),
        getCampusItems(true).catch(() => campusItems),
      ]);
      if (my !== loadSeq) return;
      campusItems = cps || [];
      if (typeof j.unassigned_count === 'number') {
        unassignedCount = j.unassigned_count;
      } else if (!activeCampus) {
        unassignedCount = (j.dorms || []).filter(d => !d.campus).length + (j.pending || []).filter(p => !p.campus).length;
      }
      data = {
        dorms: j.dorms || [],
        occupants: j.occupants || [],
        pending: j.pending || [],
        pending_truncated: !!j.pending_truncated,
        pending_limit: j.pending_limit || 2000,
      };
      renderCampusBar();
      renderClaimBar();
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

  const onKeyDown = (e) => {
    if (e.key !== 'Escape' || !pickedPending) return;
    if (document.querySelector('dialog[open]') || document.querySelector('.drawer-host.on')) return;
    e.preventDefault();
    if (clearPickedUi) clearPickedUi();
  };
  document.addEventListener('keydown', onKeyDown);

  state.openDormDrawer = (did) => openRoomDrawer(did);
  const unsub = onDataChange(['dorms', 'students', 'fees'], () => reload(true));
  state.cleanup = () => {
    unsub();
    document.removeEventListener('keydown', onKeyDown);
    state.openDormDrawer = null;
  };

  const actions = [
    modeSeg,
    btn('智能自动分配', { variant: 'outline', iconName: 'sparkles', onClick: openAutoAssignDialog }),
    canManage ? btn('单间补充', { variant: 'outline', iconName: 'plus', onClick: () => launchSingleDorm(null) }) : null,
    canManage ? btn('新建宿舍', { iconName: 'building-2', onClick: launchSmartBuilder }) : null,
  ].filter(Boolean);

  m.append(
    pageHeader('宿舍楼控', '按校区独立管理宿舍与待分宿队列；点击「新建宿舍」智能生成房号', actions),
    el('div', { class: 'stack' }, campusBarHost, claimBarHost, summaryWrap, stageWrap)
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
