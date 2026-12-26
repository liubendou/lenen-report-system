// 校区管理上下文工作台（先创建后选择：选定校区 → 宿舍管理 / 教室管理 / 物资管理 / 教材管理）
import {
  api, state, has, safeGet, safeSet,
  getHashParams, onDataChange, invalidateMetaCache,
} from '../api.js';
import {
  el, btn, pill, emptyState, skeletonRows, askConfirm, toast, runAction,
} from '../ui.js';
import { openCampusDialog } from './campuses_classes.js';
import { dorm } from './dorm.js';
import { classrooms } from './classrooms.js';
import { supplies, books } from './supplies_books.js';
import { renderOfficeLoans, renderCampusCards } from './inventory_office_water.js';

const CTX_CAMPUS_KEY = 'lenen_ctx_campus';

const RESOURCE_TABS = [
  { key: 'dorm', label: '宿舍管理', ico: 'bed-double', perm: ['dorm.view', 'dorm.assign', 'dorm.manage'] },
  { key: 'classrooms', label: '教室管理', ico: 'grid', perm: ['classroom.view', 'classroom.manage', 'classroom.assign'] },
  { key: 'supplies', label: '物资管理', ico: 'package', perm: ['student.view', 'supply.record', 'office.manage', 'office.loan', 'watercard.manage', 'watercard.issue'] },
  { key: 'books', label: '教材管理', ico: 'book-open', perm: ['student.view', 'book.give'] },
];

const DORM_SUBPILLS = [
  { key: 'male', label: '男生宿舍' },
  { key: 'female', label: '女生宿舍' },
];

const SUPPLY_SUBPILLS = [
  { key: 'dorm_supplies', label: '宿舍物资', perm: ['student.view', 'supply.record'] },
  { key: 'office', label: '办公物资借还', perm: ['office.manage', 'office.loan', 'report.view'] },
  { key: 'cards', label: '校园卡库', perm: ['watercard.manage', 'watercard.issue', 'depart.process'] },
];

export async function campusHub(m) {
  const canEdit = has('student.edit');
  const visibleTabs = RESOURCE_TABS.filter(t => !t.perm || has(t.perm));
  const visibleSupplySubs = SUPPLY_SUBPILLS.filter(t => !t.perm || has(t.perm));

  const hp = getHashParams();
  let activeTab = hp.get('tab') || 'campuses';
  if (activeTab !== 'campuses' && !visibleTabs.some(t => t.key === activeTab)) {
    activeTab = visibleTabs.length ? visibleTabs[0].key : 'campuses';
  }
  const rawSub = hp.get('sub') || '';
  const rawSex = hp.get('sex') || '';
  let dormSub = (rawSub === 'female' || rawSex === '女') ? 'female' : 'male';
  let supplySub = rawSub || (visibleSupplySubs[0] ? visibleSupplySubs[0].key : 'dorm_supplies');
  if (!visibleSupplySubs.some(s => s.key === supplySub)) {
    supplySub = visibleSupplySubs[0] ? visibleSupplySubs[0].key : 'dorm_supplies';
  }

  let campusItems = [];
  let selectedCampus = hp.get('campus') || safeGet(CTX_CAMPUS_KEY, '');
  let hubCancelled = false;
  let mountSeq = 0;
  let subCleanup = null;

  const barHost = el('div');
  const subtabsHost = el('div');
  const subpillsHost = el('div');
  const stageHost = el('div', { class: 'stack' });

  function runSubCleanup() {
    if (typeof subCleanup === 'function') {
      try { subCleanup(); } catch {}
    }
    subCleanup = null;
  }

  const unsubMeta = onDataChange(['campuses', 'classes', 'dorms', 'supplies', 'books', 'students', 'classrooms'], () => {
    if (!hubCancelled) refreshCampuses(true);
  }, { allowSelf: true });

  const hubCleanup = () => {
    hubCancelled = true;
    mountSeq++;
    runSubCleanup();
    try { unsubMeta(); } catch {}
  };
  state.cleanup = hubCleanup;

  function getCurCampusObj() {
    return campusItems.find(c => c.name === selectedCampus) || null;
  }

  function syncUrlState() {
    const cur = new URLSearchParams();
    cur.set('tab', activeTab);
    if (selectedCampus) cur.set('campus', selectedCampus);
    if (activeTab === 'supplies') cur.set('sub', supplySub);
    else if (activeTab === 'dorm') cur.set('sub', dormSub);
    const nextHash = `#campus-hub?${cur.toString()}`;
    if (location.hash !== nextHash) {
      history.replaceState(null, '', nextHash);
    }
    if (typeof state.syncNavHighlight === 'function') state.syncNavHighlight();
  }

  function renderHeaderBar() {
    const cur = getCurCampusObj();
    const sel = el('select', {
      class: 'select select-sm ctx-hub-select',
      'aria-label': '选择当前校区',
      onchange: () => {
        selectedCampus = sel.value;
        safeSet(CTX_CAMPUS_KEY, selectedCampus);
        if (selectedCampus && activeTab === 'campuses' && visibleTabs.length) {
          activeTab = visibleTabs[0].key;
        }
        renderAll();
      },
    },
      el('option', { value: '', selected: !selectedCampus }, campusItems.length ? '— 请先选择校区 —' : '暂无校区（请先新建）'),
      ...campusItems.map(cp => el('option', { value: cp.name, selected: cp.name === selectedCampus }, cp.name))
    );

    const statsNodes = cur ? [
      pill(`${cur.class_count || 0} 班`, 'info'),
      pill(`${cur.student_count || 0} 学员`, cur.student_count ? 'ok' : 'neutral'),
      pill(`${cur.dorm_count || 0} 宿舍`, 'neutral'),
      pill(`${cur.supply_count || 0} 物资`, 'neutral'),
      pill(`${cur.book_count || 0} 教材`, 'neutral'),
    ] : [
      pill(`共 ${campusItems.length} 个校区`, 'neutral'),
    ];

    const actionNodes = [
      btn('校区选择', {
        size: 'sm',
        variant: activeTab === 'campuses' ? 'primary' : 'outline',
        iconName: 'building-2',
        onClick: () => {
          activeTab = 'campuses';
          renderAll();
        },
      }),
      canEdit ? btn('新建校区', {
        size: 'sm',
        variant: 'primary',
        iconName: 'plus',
        onClick: () => openCampusDialog({
          onSaved: async ({ name }) => {
            if (name) {
              selectedCampus = name;
              safeSet(CTX_CAMPUS_KEY, name);
            }
            await refreshCampuses(false);
          },
        }),
      }) : null,
      (canEdit && cur) ? btn('编辑校区', {
        size: 'sm',
        variant: 'outline',
        iconName: 'pencil',
        onClick: () => openCampusDialog({
          existing: cur,
          onSaved: async ({ name }) => {
            if (name) {
              selectedCampus = name;
              safeSet(CTX_CAMPUS_KEY, name);
            }
            await refreshCampuses(false);
          },
        }),
      }) : null,
    ].filter(Boolean);

    barHost.replaceChildren(
      el('section', { class: 'ctx-hub-bar' },
        el('div', { class: 'ctx-hub-title' },
          el('strong', {}, '校区管理'),
          sel
        ),
        el('div', { class: 'ctx-hub-stats' }, ...statsNodes),
        el('div', { class: 'ctx-hub-actions' }, ...actionNodes)
      )
    );
  }

  function renderSubTabs() {
    if (!selectedCampus || activeTab === 'campuses' || !visibleTabs.length) {
      subtabsHost.replaceChildren();
      subpillsHost.replaceChildren();
      return;
    }

    subtabsHost.replaceChildren(
      el('div', { class: 'ctx-subtabs', role: 'tablist', 'aria-label': '校区资源模块' },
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

    if (activeTab === 'dorm') {
      subpillsHost.replaceChildren(
        el('div', { class: 'ctx-subpills', role: 'tablist', 'aria-label': '男女生宿舍页面切换' },
          ...DORM_SUBPILLS.map(sp => el('button', {
            type: 'button',
            role: 'tab',
            'aria-selected': String(sp.key === dormSub),
            class: sp.key === dormSub ? `qp-btn is-active dorm-subpill is-${sp.key}` : `qp-btn dorm-subpill is-${sp.key}`,
            onclick: () => {
              if (dormSub === sp.key) return;
              dormSub = sp.key;
              renderAll();
            },
          }, sp.label))
        )
      );
    } else if (activeTab === 'supplies' && visibleSupplySubs.length > 1) {
      subpillsHost.replaceChildren(
        el('div', { class: 'ctx-subpills', role: 'tablist', 'aria-label': '物资子分类' },
          ...visibleSupplySubs.map(sp => el('button', {
            type: 'button',
            role: 'tab',
            'aria-selected': String(sp.key === supplySub),
            class: sp.key === supplySub ? 'qp-btn is-active' : 'qp-btn',
            onclick: () => {
              if (supplySub === sp.key) return;
              supplySub = sp.key;
              renderAll();
            },
          }, sp.label))
        )
      );
    } else {
      subpillsHost.replaceChildren();
    }
  }

  function renderCampusPicker() {
    runSubCleanup();
    if (!campusItems.length) {
      stageHost.replaceChildren(
        el('section', { class: 'panel ctx-hub-empty' },
          emptyState(
            'building-2',
            '尚未创建任何校区',
            '请先创建校区，再点击选定该校区管理宿舍、教室、物资和教材。',
            canEdit ? btn('立即新建校区', {
              variant: 'primary',
              iconName: 'plus',
              onClick: () => openCampusDialog({
                onSaved: async ({ name }) => {
                  if (name) {
                    selectedCampus = name;
                    safeSet(CTX_CAMPUS_KEY, name);
                    if (visibleTabs.length) activeTab = visibleTabs[0].key;
                  }
                  await refreshCampuses(false);
                },
              }),
            }) : null
          )
        )
      );
      return;
    }

    const cards = campusItems.map(cp => {
      const isCur = cp.name === selectedCampus;
      const enterResource = (tabKey) => {
        selectedCampus = cp.name;
        safeSet(CTX_CAMPUS_KEY, cp.name);
        activeTab = tabKey || (visibleTabs[0] ? visibleTabs[0].key : 'campuses');
        renderAll();
      };
      const ops = [
        visibleTabs.length ? btn('进入管理资源 →', {
          size: 'sm',
          variant: 'primary',
          onClick: () => enterResource(visibleTabs[0].key),
        }) : null,
        canEdit ? btn('编辑', {
          size: 'sm',
          variant: 'outline',
          iconName: 'pencil',
          onClick: () => openCampusDialog({
            existing: cp,
            onSaved: async ({ name }) => {
              if (isCur && name) {
                selectedCampus = name;
                safeSet(CTX_CAMPUS_KEY, name);
              }
              await refreshCampuses(false);
            },
          }),
        }) : null,
        canEdit ? btn('删除', {
          size: 'sm',
          variant: 'destructive-outline',
          iconName: 'trash',
          onClick: async (ev) => {
            const target = ev && ev.currentTarget;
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
              ? `「${cp.name}」当前关联：${parts.join('、')}。确认删除后，关联资源的校区归属将被清空为未归属。`
              : `确定删除校区「${cp.name}」吗？`;
            const ok = await askConfirm('删除校区？', msg, { danger: true, ok: hasRefs ? '清空归属并删除' : '确认删除' });
            if (!ok) return;
            const doDelete = async (forceClear) => {
              return api('/api/campuses/delete', { id: cp.id, force_clear: forceClear });
            };
            let deleted = false;
            try {
              const r = await runAction(target, () => doDelete(hasRefs), {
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
                const r2 = await runAction(target, () => doDelete(true), { okMsg: '已清空历史归属并删除校区' });
                deleted = r2 !== undefined;
              } else {
                toast((err && err.message) || '删除校区失败', 'err');
                return;
              }
            }
            if (!deleted) return;
            if (selectedCampus === cp.name) {
              selectedCampus = '';
              safeSet(CTX_CAMPUS_KEY, '');
            }
            invalidateMetaCache('campuses');
            invalidateMetaCache('classes');
            await refreshCampuses(false);
          },
        }) : null,
      ].filter(Boolean);

      return el('article', {
        class: isCur ? 'cc-card is-active' : 'cc-card',
        style: 'cursor:pointer',
        onclick: (e) => {
          if (e.target.closest('button')) return;
          enterResource(visibleTabs[0] ? visibleTabs[0].key : 'campuses');
        },
      },
        el('div', { class: 'cc-card-head' },
          el('strong', {}, cp.name),
          el('div', { class: 'row gap-1' },
            isCur ? pill('当前选中', 'ok') : null,
            pill(`${cp.class_count || 0} 班`, 'info'),
            pill(`${cp.student_count || 0} 人`, cp.student_count ? 'ok' : 'neutral')
          )
        ),
        el('div', { class: 'row gap-1', style: 'flex-wrap:wrap' },
          pill(`${cp.dorm_count || 0} 间宿舍`, 'neutral'),
          pill(`${cp.supply_count || 0} 项物资`, 'neutral'),
          pill(`${cp.book_count || 0} 本教材`, 'neutral')
        ),
        cp.note ? el('div', { class: 'cc-card-meta' }, cp.note) : null,
        el('div', { class: 'cc-card-ops' }, ...ops)
      );
    });

    stageHost.replaceChildren(
      el('section', { class: 'panel stack-sm' },
        el('div', { class: 'row-between', style: 'flex-wrap:wrap;gap:8px' },
          el('div', {},
            el('h2', { class: 'panel-title' }, '选择或创建校区'),
            el('p', { class: 'panel-sub' }, '先创建校区，再点击选定该校区管理宿舍、教室、物资和教材')
          )
        ),
        el('div', { class: 'grid-2', style: 'gap:12px' }, ...cards)
      )
    );
  }

  async function mountResourceView() {
    const my = ++mountSeq;
    runSubCleanup();
    state.cleanup = hubCleanup;

    const subHost = el('div', { class: 'stack' }, skeletonRows(4));
    stageHost.replaceChildren(subHost);

    try {
      let mountFn = null;
      if (activeTab === 'dorm') mountFn = dorm;
      else if (activeTab === 'classrooms') mountFn = classrooms;
      else if (activeTab === 'books') mountFn = books;
      else if (activeTab === 'supplies') {
        if (supplySub === 'office') mountFn = renderOfficeLoans;
        else if (supplySub === 'cards') mountFn = renderCampusCards;
        else mountFn = supplies;
      }
      if (!mountFn) {
        stageHost.replaceChildren(emptyState('shield-alert', '暂无模块权限', '当前岗位未分配该校区资源权限'));
        return;
      }

      subHost.replaceChildren();
      state.cleanup = hubCleanup;
      await mountFn(subHost);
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
      stageHost.replaceChildren(el('section', { class: 'panel text-danger' }, e.message || '加载校区资源失败'));
    }
  }

  function renderAll() {
    if (hubCancelled) return;
    if (selectedCampus && !campusItems.some(c => c.name === selectedCampus)) {
      selectedCampus = '';
    }
    if (!selectedCampus && campusItems.length > 0 && activeTab !== 'campuses') {
      selectedCampus = campusItems[0].name;
      safeSet(CTX_CAMPUS_KEY, selectedCampus);
    }
    syncUrlState();
    renderHeaderBar();
    renderSubTabs();
    if (!campusItems.length || !selectedCampus || activeTab === 'campuses') {
      renderCampusPicker();
    } else {
      mountResourceView();
    }
  }

  async function refreshCampuses(silent = false) {
    try {
      const j = await api('/api/campuses', undefined, 'GET', { silent });
      if (hubCancelled) return;
      campusItems = j.items || [];
      if (silent) {
        renderHeaderBar();
        if (!selectedCampus || activeTab === 'campuses') renderCampusPicker();
      } else {
        renderAll();
      }
    } catch (e) {
      if (!hubCancelled && !silent) {
        stageHost.replaceChildren(el('section', { class: 'panel text-danger' }, e.message || '加载校区失败'));
      }
    }
  }

  m.append(
    el('div', { class: 'stack-sm' }, barHost, subtabsHost, subpillsHost, stageHost)
  );
  stageHost.replaceChildren(skeletonRows(4));
  await refreshCampuses(false);
}
