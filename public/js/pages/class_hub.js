// 班级管理上下文工作台（先创建后选择：选定班级 → 指排座位 / 学员考勤 / 班级巡查）
import {
  api, state, has, safeGet, safeSet,
  getHashParams, onDataChange, invalidateMetaCache,
} from '../api.js';
import {
  el, btn, pill, emptyState, skeletonRows, askConfirm, toast, runAction,
} from '../ui.js';
import { openClassDialog } from './campuses_classes.js';
import { classrooms } from './classrooms.js';
import { attendance } from './attendance_leaves.js';
import { renderClassPatrol } from './post_ops.js';

const CTX_CLASS_KEY = 'lenen_ctx_class';
const CTX_CAMPUS_KEY = 'lenen_ctx_campus';

const CLASS_TABS = [
  { key: 'seats', label: '指排座位', ico: 'grid', perm: ['classroom.view', 'classroom.manage', 'classroom.assign'] },
  { key: 'attendance', label: '学员考勤', ico: 'fingerprint', perm: ['att.view', 'att.manual', 'att.report', 'leave.record', 'leave.close'] },
  { key: 'patrol', label: '班级巡查', ico: 'clipboard-check', perm: ['patrol.assign', 'patrol.record', 'report.view'] },
];

export async function classHub(m) {
  const canEdit = has('student.edit');
  const visibleTabs = CLASS_TABS.filter(t => !t.perm || has(t.perm));

  const hp = getHashParams();
  let activeTab = hp.get('tab') || 'classes';
  if (activeTab !== 'classes' && !visibleTabs.some(t => t.key === activeTab)) {
    activeTab = visibleTabs.length ? visibleTabs[0].key : 'classes';
  }

  let campusItems = [];
  let classItems = [];
  let teacherItems = [];
  let filterCampus = hp.get('campus') || '';
  let selectedClassName = hp.get('class_name') || safeGet(CTX_CLASS_KEY, '');
  let hubCancelled = false;
  let mountSeq = 0;
  let subCleanup = null;

  const barHost = el('div');
  const subtabsHost = el('div');
  const stageHost = el('div', { class: 'stack' });

  function runSubCleanup() {
    if (typeof subCleanup === 'function') {
      try { subCleanup(); } catch {}
    }
    subCleanup = null;
  }

  const unsubMeta = onDataChange(['classes', 'campuses'], () => {
    if (!hubCancelled) refreshMeta(true);
  });

  const hubCleanup = () => {
    hubCancelled = true;
    mountSeq++;
    runSubCleanup();
    try { unsubMeta(); } catch {}
  };
  state.cleanup = hubCleanup;

  function getCurClassObj() {
    return classItems.find(cl => cl.name === selectedClassName) || null;
  }

  function getFilteredClasses() {
    if (!filterCampus) return classItems;
    return classItems.filter(cl => (cl.campus_name || '') === filterCampus);
  }

  function syncUrlState() {
    const cur = new URLSearchParams(location.hash.includes('?') ? location.hash.slice(location.hash.indexOf('?') + 1) : '');
    const clsObj = getCurClassObj();
    const effCampus = (clsObj && clsObj.campus_name) || filterCampus || '';
    cur.set('tab', activeTab);
    if (selectedClassName) cur.set('class_name', selectedClassName);
    else cur.delete('class_name');
    if (effCampus) cur.set('campus', effCampus);
    else cur.delete('campus');
    const nextHash = `#class-hub?${cur.toString()}`;
    if (location.hash !== nextHash) {
      history.replaceState(null, '', nextHash);
    }
    if (typeof state.syncNavHighlight === 'function') state.syncNavHighlight();
  }

  function formatClassOption(cl) {
    const parts = [cl.name];
    if (cl.class_code) parts.push(`[${cl.class_code}]`);
    if (cl.head_teacher_name) parts.push(`· ${cl.head_teacher_name}`);
    parts.push(`· ${cl.student_count || 0}人`);
    return parts.join(' ');
  }

  function renderHeaderBar() {
    const cur = getCurClassObj();
    const filtered = getFilteredClasses();

    const campusSel = el('select', {
      class: 'select select-sm ctx-hub-select',
      'aria-label': '按校区筛选班级',
      onchange: () => {
        filterCampus = campusSel.value;
        if (filterCampus) safeSet(CTX_CAMPUS_KEY, filterCampus);
        if (selectedClassName && filterCampus) {
          const curObj = getCurClassObj();
          if (curObj && (curObj.campus_name || '') !== filterCampus) {
            selectedClassName = '';
            safeSet(CTX_CLASS_KEY, '');
          }
        }
        renderAll();
      },
    },
      el('option', { value: '', selected: !filterCampus }, '全部校区'),
      ...campusItems.map(cp => el('option', { value: cp.name, selected: cp.name === filterCampus }, cp.name))
    );

    const classSel = el('select', {
      class: 'select select-sm ctx-hub-select',
      'aria-label': '选择当前班级',
      onchange: () => {
        selectedClassName = classSel.value;
        safeSet(CTX_CLASS_KEY, selectedClassName);
        const picked = getCurClassObj();
        if (picked && picked.campus_name) filterCampus = picked.campus_name;
        if (selectedClassName && activeTab === 'classes' && visibleTabs.length) {
          activeTab = visibleTabs[0].key;
        }
        renderAll();
      },
    },
      el('option', { value: '', selected: !selectedClassName }, filtered.length ? '— 请先选择班级 —' : '暂无班级（请先新建）'),
      ...filtered.map(cl => el('option', { value: cl.name, selected: cl.name === selectedClassName }, formatClassOption(cl)))
    );

    const statsNodes = cur ? [
      cur.campus_name ? pill(cur.campus_name, 'info') : pill('未绑校区', 'warn'),
      cur.class_code ? pill(`编号 ${cur.class_code}`, 'neutral') : null,
      cur.head_teacher_name ? pill(`班主任：${cur.head_teacher_name}`, 'neutral') : null,
      pill(`${cur.student_count || 0} 学员`, cur.student_count ? 'ok' : 'neutral'),
      cur.classroom_name ? pill(`教室：${cur.classroom_name}`, 'ok') : pill('未绑教室', 'neutral'),
    ].filter(Boolean) : [
      pill(`共 ${filtered.length} 个班级`, 'neutral'),
    ];

    const defaultCampusObj = campusItems.find(cp => cp.name === filterCampus) || null;
    const actionNodes = [
      btn('选择班级', {
        size: 'sm',
        variant: activeTab === 'classes' ? 'primary' : 'outline',
        iconName: 'clipboard-list',
        onClick: () => {
          activeTab = 'classes';
          renderAll();
        },
      }),
      canEdit ? btn('新建班级', {
        size: 'sm',
        variant: 'primary',
        iconName: 'plus',
        onClick: () => openClassDialog({
          defaultCampusId: defaultCampusObj ? defaultCampusObj.id : null,
          campusItems,
          teacherItems,
          onSaved: async ({ name }) => {
            if (name) {
              selectedClassName = name;
              safeSet(CTX_CLASS_KEY, name);
            }
            await refreshMeta(false);
          },
        }),
      }) : null,
      (canEdit && cur) ? btn('编辑班级', {
        size: 'sm',
        variant: 'outline',
        iconName: 'pencil',
        onClick: () => openClassDialog({
          existing: cur,
          campusItems,
          teacherItems,
          onSaved: async ({ name }) => {
            if (name) {
              selectedClassName = name;
              safeSet(CTX_CLASS_KEY, name);
            }
            await refreshMeta(false);
          },
        }),
      }) : null,
    ].filter(Boolean);

    barHost.replaceChildren(
      el('section', { class: 'ctx-hub-bar' },
        el('div', { class: 'ctx-hub-title' },
          el('strong', {}, '班级管理'),
          campusSel,
          classSel
        ),
        el('div', { class: 'ctx-hub-stats' }, ...statsNodes),
        el('div', { class: 'ctx-hub-actions' }, ...actionNodes)
      )
    );
  }

  function renderSubTabs() {
    if (!selectedClassName || activeTab === 'classes' || !visibleTabs.length) {
      subtabsHost.replaceChildren();
      return;
    }

    subtabsHost.replaceChildren(
      el('div', { class: 'ctx-subtabs', role: 'tablist', 'aria-label': '班级管理子模块' },
        ...visibleTabs.map(t => el('button', {
          type: 'button',
          role: 'tab',
          'aria-selected': String(t.key === activeTab),
          class: t.key === activeTab ? 'ctx-subtab is-active active' : 'ctx-subtab',
          onclick: () => {
            if (activeTab === t.key) return;
            activeTab = t.key;
            renderAll();
          },
        }, t.label))
      )
    );
  }

  function renderClassPicker() {
    runSubCleanup();
    const filtered = getFilteredClasses();
    const defaultCampusObj = campusItems.find(cp => cp.name === filterCampus) || null;

    if (!filtered.length) {
      stageHost.replaceChildren(
        el('section', { class: 'panel ctx-hub-empty' },
          emptyState(
            'clipboard-list',
            filterCampus ? `「${filterCampus}」下暂无班级` : '尚未创建任何班级',
            '先创建班级，再选定班级进行指排座位、学员考勤和班级巡查。',
            canEdit ? btn('立即新建班级', {
              variant: 'primary',
              iconName: 'plus',
              onClick: () => openClassDialog({
                defaultCampusId: defaultCampusObj ? defaultCampusObj.id : null,
                campusItems,
                teacherItems,
                onSaved: async ({ name }) => {
                  if (name) {
                    selectedClassName = name;
                    safeSet(CTX_CLASS_KEY, name);
                    if (visibleTabs.length) activeTab = visibleTabs[0].key;
                  }
                  await refreshMeta(false);
                },
              }),
            }) : null
          )
        )
      );
      return;
    }

    const cards = filtered.map(cl => {
      const isCur = cl.name === selectedClassName;
      const enterClass = (tabKey) => {
        selectedClassName = cl.name;
        safeSet(CTX_CLASS_KEY, cl.name);
        if (cl.campus_name) filterCampus = cl.campus_name;
        activeTab = tabKey || (visibleTabs[0] ? visibleTabs[0].key : 'classes');
        renderAll();
      };
      const ops = [
        visibleTabs.length ? btn('进入管理本班 →', {
          size: 'sm',
          variant: 'primary',
          onClick: () => enterClass(visibleTabs[0].key),
        }) : null,
        has(['classroom.view', 'classroom.manage', 'classroom.assign']) ? btn('指排座位', {
          size: 'sm',
          variant: 'outline',
          iconName: 'grid',
          onClick: () => enterClass('seats'),
        }) : null,
        has(['att.view', 'att.manual', 'att.report', 'leave.record', 'leave.close']) ? btn('考勤', {
          size: 'sm',
          variant: 'outline',
          iconName: 'fingerprint',
          onClick: () => enterClass('attendance'),
        }) : null,
        has(['patrol.assign', 'patrol.record', 'report.view']) ? btn('班级巡查', {
          size: 'sm',
          variant: 'outline',
          iconName: 'clipboard-check',
          onClick: () => enterClass('patrol'),
        }) : null,
        canEdit ? btn('编辑', {
          size: 'sm',
          variant: 'outline',
          iconName: 'pencil',
          onClick: () => openClassDialog({
            existing: cl,
            campusItems,
            teacherItems,
            onSaved: async ({ name }) => {
              if (isCur && name) {
                selectedClassName = name;
                safeSet(CTX_CLASS_KEY, name);
              }
              await refreshMeta(false);
            },
          }),
        }) : null,
        canEdit ? btn('删除', {
          size: 'sm',
          variant: 'destructive-outline',
          iconName: 'trash',
          onClick: async (ev) => {
            const target = ev && ev.currentTarget;
            if ((cl.student_count || 0) > 0) {
              toast(`「${cl.name}」仍有 ${cl.student_count} 名学生，请先调班后再删除`, 'warn', { duration: 4200 });
              return;
            }
            const ok = await askConfirm('删除班级？', `确定删除班级「${cl.name}」吗？`, { danger: true, ok: '确认删除' });
            if (!ok) return;
            const r = await runAction(target, () => api('/api/classes/delete', { id: cl.id }), { okMsg: '班级已删除' });
            if (r === undefined) return;
            if (selectedClassName === cl.name) {
              selectedClassName = '';
              safeSet(CTX_CLASS_KEY, '');
            }
            invalidateMetaCache('classes');
            invalidateMetaCache('campuses');
            await refreshMeta(false);
          },
        }) : null,
      ].filter(Boolean);

      return el('article', {
        class: isCur ? 'cc-card is-active' : 'cc-card',
        style: 'cursor:pointer',
        onclick: (e) => {
          if (e.target.closest('button')) return;
          enterClass(visibleTabs[0] ? visibleTabs[0].key : 'classes');
        },
      },
        el('div', { class: 'cc-card-head' },
          el('div', { class: 'row gap-1', style: 'flex-wrap:wrap' },
            el('strong', {}, cl.name),
            cl.class_code ? pill(`编号 ${cl.class_code}`, 'neutral') : null,
            cl.campus_name ? pill(cl.campus_name, 'info') : pill('未绑校区', 'warn')
          ),
          el('div', { class: 'row gap-1' },
            isCur ? pill('当前选中', 'ok') : null,
            pill(`${cl.student_count || 0} 人`, cl.student_count ? 'ok' : 'neutral')
          )
        ),
        el('div', { class: 'row gap-1', style: 'flex-wrap:wrap' },
          cl.head_teacher_name ? pill(`班主任：${cl.head_teacher_name}`, 'neutral') : null,
          cl.classroom_name ? pill(`教室：${cl.classroom_name}`, 'ok') : pill('未绑教室', 'neutral'),
          pill(`${cl.dorm_count || 0} 宿舍 / ${cl.dorm_beds || 0} 床`, cl.dorm_count ? 'info' : 'neutral')
        ),
        cl.note ? el('div', { class: 'cc-card-meta' }, cl.note) : null,
        el('div', { class: 'cc-card-ops' }, ...ops)
      );
    });

    stageHost.replaceChildren(
      el('section', { class: 'panel stack-sm' },
        el('div', { class: 'row-between', style: 'flex-wrap:wrap;gap:8px' },
          el('div', {},
            el('h2', { class: 'panel-title' }, filterCampus ? `${filterCampus} · 班级列表` : '选择或创建班级'),
            el('p', { class: 'panel-sub' }, '先创建班级，再选定班级进行指排座位、学员考勤和班级巡查')
          ),
          canEdit ? btn('新建班级', {
            size: 'sm',
            iconName: 'plus',
            onClick: () => openClassDialog({
              defaultCampusId: defaultCampusObj ? defaultCampusObj.id : null,
              campusItems,
              teacherItems,
              onSaved: async ({ name }) => {
                if (name) {
                  selectedClassName = name;
                  safeSet(CTX_CLASS_KEY, name);
                }
                await refreshMeta(false);
              },
            }),
          }) : null
        ),
        el('div', { class: 'grid-2', style: 'gap:12px' }, ...cards)
      )
    );
  }

  async function mountClassView() {
    const my = ++mountSeq;
    runSubCleanup();
    state.cleanup = hubCleanup;
    const cur = getCurClassObj();
    if (!cur) {
      renderClassPicker();
      return;
    }

    const subHost = el('div', { class: 'stack' });
    stageHost.replaceChildren(subHost);

    try {
      state.cleanup = hubCleanup;
      if (activeTab === 'seats') {
        await classrooms(subHost);
      } else if (activeTab === 'attendance') {
        await attendance(subHost);
      } else if (activeTab === 'patrol') {
        await renderClassPatrol(subHost, {
          className: cur.name,
          campus: cur.campus_name || '',
        });
      } else {
        stageHost.replaceChildren(emptyState('shield-alert', '暂无模块权限', '当前岗位未分配该班级管理权限'));
        state.cleanup = hubCleanup;
        return;
      }

      const childCleanup = (typeof state.cleanup === 'function' && state.cleanup !== hubCleanup) ? state.cleanup : null;
      if (hubCancelled || my !== mountSeq || !subHost.isConnected) {
        if (childCleanup) {
          try { childCleanup(); } catch {}
        }
        return;
      }
      subCleanup = childCleanup;
      state.cleanup = hubCleanup;
    } catch (e) {
      if (hubCancelled || my !== mountSeq) return;
      state.cleanup = hubCleanup;
      stageHost.replaceChildren(el('section', { class: 'panel text-danger' }, e.message || '加载班级模块失败'));
    }
  }

  function renderAll() {
    if (hubCancelled) return;
    if (selectedClassName && !classItems.some(cl => cl.name === selectedClassName)) {
      selectedClassName = '';
    }
    if (!selectedClassName && classItems.length === 1 && activeTab !== 'classes') {
      selectedClassName = classItems[0].name;
      safeSet(CTX_CLASS_KEY, selectedClassName);
    }
    syncUrlState();
    renderHeaderBar();
    renderSubTabs();
    if (!classItems.length || !selectedClassName || activeTab === 'classes') {
      renderClassPicker();
    } else {
      mountClassView();
    }
  }

  async function refreshMeta(silent = false) {
    try {
      const [cj, clj] = await Promise.all([
        api('/api/campuses', undefined, 'GET', { silent }),
        api('/api/classes', undefined, 'GET', { silent }),
      ]);
      if (hubCancelled) return;
      campusItems = cj.items || [];
      classItems = clj.items || [];
      teacherItems = clj.teachers || [];
      if (silent) {
        renderHeaderBar();
        if (!selectedClassName || activeTab === 'classes') renderClassPicker();
      } else {
        renderAll();
      }
    } catch (e) {
      if (!hubCancelled && !silent) {
        stageHost.replaceChildren(el('section', { class: 'panel text-danger' }, e.message || '加载班级数据失败'));
      }
    }
  }

  m.append(
    el('div', { class: 'stack-sm' }, barHost, subtabsHost, stageHost)
  );
  stageHost.replaceChildren(skeletonRows(4));
  await refreshMeta(false);
}
