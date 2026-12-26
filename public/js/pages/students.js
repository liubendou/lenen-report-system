// 学生管理：多词搜索 + 排序 + 校区/班级筛选 + 动态列显示 + 自定义字段引擎 + 批量分校区/分班 + 单个新增 + 360° 抽屉 + 导出
import {
  api, state, has, fmtDT, fmtMoney, statusTone, downloadFile,
  getHashParams, setHashParams, onDataChange, navigate,
  safeGet, safeSet, safeSessionGet, safeSessionRemove, invalidateMetaCache,
  getCampusItems, getClassItems,
} from '../api.js';
import {
  el, btn, pill, pageHeader, emptyState, skeletonRows, openDialog, askConfirm, toast,
  STUDENT_STATUSES, fillSelect, quickPillsBar, classCombo, idcardStatusHint, runAction, matchKw,
} from '../ui.js';
import { icon } from '../icons.js';
import { densityButton } from '../table.js';
import { subscribeIdCardReader, readIdCardNow, openReaderHelpDialog } from '../idcard_reader.js';

const PAGE_SIZE = 50;
const COLS_STORAGE_KEY = 'lenen-stu-cols';
const DEFAULT_VISIBLE_COLS = [
  'report_no', 'sex', 'idcard', 'campus', 'class_name',
  'lodging', 'room_type', 'status', 'fee', 'dorm', 'phone', 'checkin_at', 'op',
];
const HEALTH_OPTIONS = ['良好', '过敏史', '慢性病', '需重点关注'];
const DEFAULT_LODGING_OPTS = ['住宿', '走读'];
const DEFAULT_ROOM_TYPES = ['4人间', '6人间', '8人间', '独卫4人间', '独卫6人间'];
const DEFAULT_FACE_AUDIT_OPTS = ['定金住宿费已交', '定金住宿费未交'];

function stuOp(s) {
  if (s.checkin_at) return s.checkin_by_name || s.checkin_by || s.created_by_name || '—';
  const c = s.created_by_name || s.created_by || '';
  return c ? `${c}（导入）` : '—';
}

function parseExtra(s) {
  if (!s) return {};
  if (s.extra && typeof s.extra === 'object') return s.extra;
  if (typeof s.extra_json === 'string' && s.extra_json.trim()) {
    try {
      const obj = JSON.parse(s.extra_json);
      return obj && typeof obj === 'object' ? obj : {};
    } catch { return {}; }
  }
  return {};
}

function extractFields(resp) {
  if (Array.isArray(resp)) return resp;
  if (resp && Array.isArray(resp.fields)) return resp.fields;
  if (resp && Array.isArray(resp.items)) return resp.items;
  return [];
}

function normalizeOptions(opts) {
  if (Array.isArray(opts)) return opts.map(x => String(x || '').trim()).filter(Boolean);
  if (typeof opts === 'string' && opts.trim()) {
    try {
      const parsed = JSON.parse(opts);
      if (Array.isArray(parsed)) return parsed.map(x => String(x || '').trim()).filter(Boolean);
    } catch {
      return opts.split(/[,，\n]/).map(x => x.trim()).filter(Boolean);
    }
  }
  return [];
}

export async function students(m) {
  const hp = getHashParams();
  const initStatus = hp.get('status') || safeSessionGet('stu_filter_status', '') || '';
  safeSessionRemove('stu_filter_status');
  const openSid = Number(hp.get('sid') || safeSessionGet('open_student_id', '') || 0);
  safeSessionRemove('open_student_id');
  const openFieldsParam = hp.get('open_fields') === '1';
  const rawView = hp.get('view') || 'all';
  let activeView = ['all', 'assign_campus', 'assign_class', 'report_no'].includes(rawView) ? rawView : 'all';

  const qInput = el('input', {
    type: 'search',
    value: hp.get('q') || '',
    class: 'input input-sm filter-kw',
    placeholder: '支持空格多词：姓名 / 报到号 / 校园卡号 / 院校 / 生源班 / 原专业 / 招生主管 / 房型 / 手机 / 校区 / 班级…',
    'aria-label': '搜索学生',
  });
  const assignSchoolInp = el('input', {
    type: 'search',
    class: 'input input-sm',
    style: 'width:150px',
    placeholder: '按院校筛选…',
    'aria-label': '按院校筛选',
  });
  const assignMajorInp = el('input', {
    type: 'search',
    class: 'input input-sm',
    style: 'width:150px',
    placeholder: '按专业筛选…',
    'aria-label': '按专业筛选',
  });
  const sexSel = el('select', { class: 'select select-sm', 'aria-label': '按性别筛选' },
    el('option', { value: '' }, '全部性别'),
    el('option', { value: '男', selected: hp.get('sex') === '男' }, '男'),
    el('option', { value: '女', selected: hp.get('sex') === '女' }, '女')
  );
  const campusSel = el('select', { class: 'select select-sm', 'aria-label': '按校区筛选' }, el('option', { value: '' }, '全部校区'));
  const clsSel = el('select', { class: 'select select-sm', 'aria-label': '按班级筛选' }, el('option', { value: '' }, '全部班级'));
  const dormSel = el('select', { class: 'select select-sm', 'aria-label': '按分宿筛选' },
    el('option', { value: '' }, '全部分宿'),
    el('option', { value: 'yes', selected: hp.get('dorm') === 'yes' }, '已分宿'),
    el('option', { value: 'no', selected: hp.get('dorm') === 'no' }, '未分宿')
  );
  const feeSel = el('select', { class: 'select select-sm', 'aria-label': '按缴费筛选' },
    el('option', { value: '' }, '全部缴费'),
    el('option', { value: 'ok', selected: hp.get('fee') === 'ok' }, '必缴已齐'),
    el('option', { value: 'unpaid', selected: hp.get('fee') === 'unpaid' }, '必缴未齐')
  );
  const sortSel = el('select', { class: 'select select-sm', 'aria-label': '排序方式' },
    el('option', { value: 'id_desc' }, '最新录入优先'),
    el('option', { value: 'checkin' }, '最近报到优先'),
    el('option', { value: 'name_asc' }, '按姓名 A→Z'),
    el('option', { value: 'campus_asc' }, '按校区排序'),
    el('option', { value: 'class_asc' }, '按班级排序'),
    el('option', { value: 'dorm_asc' }, '按宿舍排序')
  );
  sortSel.value = hp.get('sort') || 'id_desc';

  let statusFilter = initStatus;
  let initCampus = hp.get('campus') || (activeView === 'assign_campus' ? '__none__' : '');
  let initCls = hp.get('class_name') || (activeView === 'assign_class' ? '__none__' : '');
  let offset = Math.max(0, Number(hp.get('offset')) || 0);
  let seq = 0;
  let timer = null;
  let currentRows = [];
  let cachedCampuses = [];
  let cachedClasses = [];
  let cachedCampusItems = [];
  let cachedClassItems = [];
  let studentFields = extractFields(state.me && state.me.student_fields);
  const selected = new Set();

  const viewTabsHost = el('div', { class: 'stu-view-tabs', role: 'tablist', 'aria-label': '学员管理工作流视图' });
  const assignBarHost = el('div');
  const assignTreePanel = el('section', { class: 'stack-sm', hidden: true });
  const rosterPanel = el('section', { class: 'panel' });
  const reportNoPanel = el('section', { class: 'report-no-panel', hidden: true });
  const qpHost = el('div');
  const countMeta = el('span', { class: 'filter-meta num' }, '');
  const listWrap = el('div');
  const pager = el('div', { class: 'dt-pager' });
  const bulkBar = el('div', { class: 'bulk-bar', hidden: true });
  const canEdit = has('student.edit');
  const canCreate = has('student.create');
  const canExport = has('report.export');
  const canCfgFields = has(['student.edit', 'admin.positions', 'admin.users']);
  const canSeeFee = has(['fee.record', 'fee.edit', 'fee.override', 'deposit.refund', 'depart.process', 'report.view']);

  function getFieldCfg(key) {
    return studentFields.find(f => f.key === key) || null;
  }
  function isFieldClosed(key) {
    const cfg = getFieldCfg(key);
    return Boolean(cfg && cfg.rule === 'closed');
  }
  function isFieldRequired(key) {
    const cfg = getFieldCfg(key);
    return Boolean(cfg && cfg.rule === 'required');
  }
  function getCustomActiveFields() {
    return studentFields.filter(f => !f.is_builtin && f.rule !== 'closed');
  }

  function loadSavedCols() {
    const raw = safeGet(COLS_STORAGE_KEY, '');
    if (raw) {
      try {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr) && arr.length) return { custom: true, set: new Set(arr) };
      } catch {}
    }
    return { custom: false, set: new Set(DEFAULT_VISIBLE_COLS) };
  }

  const colPref = loadSavedCols();
  let hasCustomColPref = colPref.custom;
  let visibleCols = colPref.set;

  function saveVisibleCols() {
    hasCustomColPref = true;
    safeSet(COLS_STORAGE_KEY, JSON.stringify([...visibleCols]));
  }

  async function loadStudentFields(silent = true) {
    try {
      const resp = await api('/api/student-fields', undefined, 'GET', { silent });
      const list = extractFields(resp);
      if (list.length || resp) {
        studentFields = list.map(f => ({ ...f, options: normalizeOptions(f.options) }));
        if (state.me) state.me.student_fields = studentFields;
      }
    } catch {
      if (!studentFields.length && state.me && Array.isArray(state.me.student_fields)) {
        studentFields = state.me.student_fields.map(f => ({ ...f, options: normalizeOptions(f.options) }));
      }
    }
    if (!hasCustomColPref) {
      visibleCols = new Set([...DEFAULT_VISIBLE_COLS, ...getCustomActiveFields().map(f => f.key)]);
    }
  }

  function dormCellLabel(s) {
    if (s.lodging === '走读' && !s.dorm_label) {
      const seatPart = s.seat_no ? `${s.classroom_name ? `${s.classroom_name} ` : ''}${s.seat_no}座` : '';
      return seatPart ? `走读 / ${seatPart}` : '走读免分宿';
    }
    const dormPart = s.dorm_label
      ? `${s.dorm_label}${s.dorm_bed_name || (Number(s.dorm_bed_no) > 0 ? `${s.dorm_bed_no}号床` : '') ? ` · ${s.dorm_bed_name || `${s.dorm_bed_no}号床`}` : ''}`
      : '未分配';
    const seatPart = s.seat_no ? `${s.classroom_name ? `${s.classroom_name} ` : ''}${s.seat_no}座` : '';
    return seatPart ? `${dormPart} / ${seatPart}` : dormPart;
  }

  function getColumnDefs() {
    const defs = [
      {
        key: 'report_no', label: '报到号',
        render: (s) => el('td', { class: 'num muted nowrap' }, s.report_no || '—'),
      },
      {
        key: 'sex', label: '性别',
        render: (s) => el('td', {}, s.sex || '—'),
      },
      {
        key: 'idcard', label: '身份证号',
        render: (s) => el('td', { class: 'num muted nowrap' }, s.has_idcard === false || !s.idcard_mask ? pill('未采身份证', 'warn') : s.idcard_mask),
      },
      {
        key: 'campus', label: '校区',
        render: (s) => el('td', { class: 'nowrap' }, s.campus || el('span', { class: 'muted' }, '未分校区')),
      },
      {
        key: 'class_name', label: '班级',
        render: (s) => el('td', { class: 'nowrap' }, s.class_name || el('span', { class: 'muted' }, '未分班')),
      },
      {
        key: 'school', label: '学校',
        render: (s) => el('td', { class: 'nowrap' }, s.school || el('span', { class: 'muted' }, '—')),
      },
      {
        key: 'source_class', label: '班级（生源学校）',
        render: (s) => el('td', { class: 'nowrap' }, s.source_class || el('span', { class: 'muted' }, '—')),
      },
      {
        key: 'orig_major', label: '原专业',
        render: (s) => el('td', { class: 'nowrap' }, s.orig_major || el('span', { class: 'muted' }, '—')),
      },
      {
        key: 'grade', label: '年级',
        render: (s) => el('td', { class: 'nowrap' }, s.grade || el('span', { class: 'muted' }, '—')),
      },
      {
        key: 'major', label: '报考专业',
        render: (s) => el('td', { class: 'nowrap' }, s.major || el('span', { class: 'muted' }, '—')),
      },
      {
        key: 'recruit_director', label: '招生主管',
        render: (s) => el('td', { class: 'nowrap' }, s.recruit_director || el('span', { class: 'muted' }, '—')),
      },
      {
        key: 'course_type', label: '课型',
        render: (s) => el('td', { class: 'nowrap' }, s.course_type || el('span', { class: 'muted' }, '—')),
      },
      {
        key: 'phone', label: '手机号',
        render: (s) => el('td', { class: 'num nowrap' }, s.phone || el('span', { class: 'muted' }, '未填')),
      },
      {
        key: 'lodging', label: '是否住宿',
        render: (s) => {
          if (s.lodging === '走读') return el('td', { class: 'nowrap' }, el('span', { class: 'badge-walkin' }, '走读'));
          if (s.lodging === '住宿') return el('td', { class: 'nowrap' }, pill('住宿', 'info'));
          return el('td', { class: 'muted nowrap' }, '—');
        },
      },
      {
        key: 'room_type', label: '意向房型',
        render: (s) => el('td', { class: 'nowrap' },
          s.room_type ? el('span', { class: 'room-type-pill' }, s.room_type) : el('span', { class: 'muted' }, '—')
        ),
      },
      ...(canSeeFee ? [
        {
          key: 'face_deposit', label: '面授定金',
          render: (s) => el('td', { class: 'num nowrap' }, Number(s.face_deposit) > 0 ? fmtMoney(s.face_deposit) : el('span', { class: 'muted' }, '—')),
        },
        {
          key: 'face_audit', label: '面授审查',
          render: (s) => el('td', { class: 'nowrap' }, s.face_audit ? pill(s.face_audit, s.face_audit.includes('已交') ? 'ok' : 'warn') : el('span', { class: 'muted' }, '—')),
        },
      ] : []),
      {
        key: 'status', label: '状态',
        render: (s) => el('td', { class: 'nowrap' }, pill(s.status, statusTone(s.status))),
      },
      ...(canSeeFee ? [{
        key: 'fee', label: '缴费',
        render: (s) => el('td', { class: 'nowrap' }, s.fee_ok ? pill('已齐', 'ok') : pill(`${s.req_paid || 0}/4`, s.req_paid ? 'warn' : 'neutral')),
      }] : []),
      {
        key: 'dorm', label: '宿舍 / 座位',
        render: (s) => el('td', { class: 'muted nowrap' }, dormCellLabel(s)),
      },
      {
        key: 'checkin_at', label: '报到时间',
        render: (s) => el('td', { class: 'num muted nowrap' }, fmtDT(s.checkin_at) || '未报到'),
      },
      {
        key: 'op', label: '经办人',
        render: (s) => el('td', { class: 'muted nowrap' }, stuOp(s)),
      },
    ];
    for (const f of getCustomActiveFields()) {
      defs.push({
        key: f.key,
        label: f.label,
        isCustom: true,
        render: (s) => {
          const val = parseExtra(s)[f.key];
          return el('td', { class: 'nowrap' }, val ? String(val) : el('span', { class: 'muted' }, '—'));
        },
      });
    }
    return defs;
  }

  // 列显示齿轮弹出菜单
  const colPickerPop = el('div', { class: 'col-picker-pop', hidden: true });
  const colPickerBtn = btn('列显示', {
    variant: 'outline', size: 'sm', iconName: 'settings',
    onClick: (e) => {
      e.stopPropagation();
      const willShow = colPickerPop.hidden;
      colPickerPop.hidden = !willShow;
      if (willShow) renderColPicker();
    },
  });
  const colPickerWrap = el('div', { class: 'col-picker-wrap' }, colPickerBtn, colPickerPop);

  function renderColPicker() {
    const defs = getColumnDefs();
    colPickerPop.replaceChildren(
      el('div', { class: 'col-picker-head' },
        el('strong', { class: 'fs-sm' }, '显示列'),
        btn('恢复默认', {
          size: 'sm', variant: 'ghost',
          onClick: () => {
            hasCustomColPref = false;
            visibleCols = new Set([...DEFAULT_VISIBLE_COLS, ...getCustomActiveFields().map(f => f.key)]);
            safeSet(COLS_STORAGE_KEY, '');
            renderColPicker();
            renderCurrent();
          },
        })
      ),
      el('label', { class: 'col-picker-item is-locked' },
        el('input', { type: 'checkbox', checked: true, disabled: true }),
        el('span', {}, '姓名（固定）')
      ),
      ...defs.map(col => {
        const chk = el('input', {
          type: 'checkbox',
          checked: visibleCols.has(col.key),
          onchange: () => {
            if (chk.checked) visibleCols.add(col.key);
            else visibleCols.delete(col.key);
            saveVisibleCols();
            renderCurrent();
          },
        });
        return el('label', { class: 'col-picker-item' },
          chk,
          el('span', {}, col.label),
          col.isCustom ? pill('自定义', 'info') : null
        );
      })
    );
  }

  const onDocClick = (e) => {
    if (!colPickerPop.hidden && !colPickerWrap.contains(e.target)) {
      colPickerPop.hidden = true;
    }
  };
  const onDocKey = (e) => {
    if (e.key === 'Escape' && !colPickerPop.hidden) {
      colPickerPop.hidden = true;
    }
  };
  document.addEventListener('click', onDocClick);
  document.addEventListener('keydown', onDocKey);

  // 自定义字段引擎：新增/编辑单个字段弹窗
  function openEditFieldDialog(existing, onSaved) {
    const isLockedRule = Boolean(existing && (existing.key === 'name' || existing.key === 'sex'));
    const labelInp = el('input', { class: 'input', value: existing ? existing.label : '', placeholder: '例如：来源渠道 / 是否带电脑 / 原专业' });
    const catSel = el('select', { class: 'select' },
      el('option', { value: 'import', selected: !existing || existing.category === 'import' }, '导入预置（校前表格 / 建档）'),
      el('option', { value: 'checkin', selected: existing && existing.category === 'checkin' }, '报到采集（现场报到页）')
    );
    const typeSel = el('select', { class: 'select', disabled: isLockedRule },
      el('option', { value: 'text', selected: !existing || existing.field_type === 'text' }, '单行文本'),
      el('option', { value: 'select', selected: existing && existing.field_type === 'select' }, '单选下拉框')
    );
    const ruleSel = el('select', { class: 'select' },
      el('option', { value: 'required', selected: existing && existing.rule === 'required' }, '必填'),
      el('option', { value: 'optional', selected: !existing || existing.rule === 'optional' }, '非必填'),
      el('option', { value: 'closed', selected: existing && existing.rule === 'closed', disabled: isLockedRule }, isLockedRule ? '关闭（核心字段不可关闭）' : '关闭（隐藏）')
    );

    const optValues = existing && existing.field_type === 'select' ? [...normalizeOptions(existing.options)] : [''];
    const optList = el('div', { class: 'field-opt-list' });
    const optSection = el('div', { class: 'field' });

    function renderOptRows() {
      if (!optValues.length) optValues.push('');
      optList.replaceChildren(...optValues.map((val, idx) => {
        const inp = el('input', {
          class: 'input input-sm',
          value: val,
          placeholder: `选项 ${idx + 1}`,
          oninput: () => { optValues[idx] = inp.value; },
        });
        const delBtn = btn('', {
          size: 'sm', variant: 'ghost', iconName: 'minus', ariaLabel: '删除选项',
          disabled: optValues.length <= 1,
          onClick: () => {
            optValues.splice(idx, 1);
            renderOptRows();
          },
        });
        return el('div', { class: 'field-opt-row' }, inp, delBtn);
      }));
    }

    const addOptBtn = btn('新增选项', {
      size: 'sm', variant: 'outline', iconName: 'plus',
      onClick: () => {
        optValues.push('');
        renderOptRows();
        const inputs = optList.querySelectorAll('input');
        if (inputs.length) inputs[inputs.length - 1].focus();
      },
    });
    optSection.append(el('label', {}, '单选下拉选项'), optList, el('div', { class: 'mt-1' }, addOptBtn));
    renderOptRows();

    const syncOptVisibility = () => {
      optSection.hidden = typeSel.value !== 'select';
    };
    typeSel.addEventListener('change', syncOptVisibility);
    syncOptVisibility();

    openDialog({
      title: existing ? `编辑字段：${existing.label}` : '新增自定义字段',
      description: existing && existing.is_builtin
        ? `内置字段（键名 ${existing.key}），可自定义显示名称、采集阶段、类型及选项`
        : '新增字段将自动同步到学生建档、360° 档案、批量导入（导入预置类）、现场报到（报到采集类）及导出总表',
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'field' }, el('label', {}, '字段名称 *'), labelInp),
        el('div', { class: 'grid-2', style: 'gap:10px' },
          el('div', { class: 'field' }, el('label', {}, '采集阶段'), catSel),
          el('div', { class: 'field' }, el('label', {}, '字段类型'), typeSel)
        ),
        el('div', { class: 'field' }, el('label', {}, '管理规则'), ruleSel),
        optSection
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '保存字段', variant: 'primary', iconName: 'check',
          onClick: async ({ event }) => {
            const label = labelInp.value.trim();
            if (!label) { toast('请填写字段名称', 'warn'); labelInp.focus(); return false; }
            const opts = typeSel.value === 'select'
              ? [...new Set(optValues.map(x => String(x || '').trim()).filter(Boolean))]
              : [];
            if (typeSel.value === 'select' && !opts.length) {
              toast('单选下拉框至少填写 1 个有效选项', 'warn');
              return false;
            }
            const payload = {
              ...(existing ? { id: existing.id, key: existing.key, sort_order: existing.sort_order } : {}),
              label,
              category: catSel.value,
              field_type: typeSel.value,
              options: opts,
              rule: ruleSel.value,
            };
            const r = await runAction(event && event.currentTarget, () => api('/api/student-fields/save', payload), {
              okMsg: existing ? `字段「${label}」已更新` : `已新增字段「${label}」`,
            });
            if (r === undefined) return false;
            const createdKey = !existing && r && r.field && r.field.key;
            if (createdKey && hasCustomColPref) {
              visibleCols.add(createdKey);
              saveVisibleCols();
            }
            await loadStudentFields(true);
            renderColPicker();
            renderCurrent();
            if (onSaved) await onSaved();
          },
        },
      ],
    });
    setTimeout(() => labelInp.focus(), 30);
  }

  // 字段设置管理总弹窗
  async function openFieldSettingsDialog() {
    await loadStudentFields(false);
    const bodyWrap = el('div', { class: 'stack-sm' });

    function renderTable() {
      const topBar = el('div', { class: 'row-between', style: 'gap:8px;flex-wrap:wrap' },
        el('div', { class: 'muted-sm' }, `共 ${studentFields.length} 个字段（内置 ${studentFields.filter(f => f.is_builtin).length} · 自定义 ${studentFields.filter(f => !f.is_builtin).length}）`),
        btn('新增字段', {
          size: 'sm', variant: 'primary', iconName: 'plus',
          onClick: () => openEditFieldDialog(null, () => { renderTable(); }),
        })
      );
      const tbl = el('table', { class: 'tbl field-cfg-table' },
        el('thead', {}, el('tr', {},
          el('th', {}, '字段名称'),
          el('th', {}, '采集阶段'),
          el('th', {}, '类型 / 选项'),
          el('th', {}, '管理规则'),
          el('th', {}, '操作')
        )),
        el('tbody', {}, studentFields.map(f => {
          const isLocked = f.key === 'name' || f.key === 'sex';
          const optsArr = normalizeOptions(f.options);
          const ruleSel = el('select', {
            class: 'select select-sm field-rule-sel',
            'aria-label': `${f.label}管理规则`,
            onchange: async () => {
              const nextRule = ruleSel.value;
              const prevRule = f.rule;
              const r = await runAction(ruleSel, () => api('/api/student-fields/save', {
                id: f.id,
                key: f.key,
                label: f.label,
                category: f.category,
                field_type: f.field_type,
                options: optsArr,
                rule: nextRule,
                sort_order: f.sort_order,
              }), { okMsg: `已更新「${f.label}」规则` });
              if (r === undefined) {
                ruleSel.value = prevRule;
                return;
              }
              await loadStudentFields(true);
              renderColPicker();
              renderCurrent();
              renderTable();
            },
          },
            el('option', { value: 'required', selected: f.rule === 'required' }, '必填'),
            el('option', { value: 'optional', selected: f.rule === 'optional' }, '非必填'),
            el('option', { value: 'closed', selected: f.rule === 'closed', disabled: isLocked }, isLocked ? '不可关闭' : '关闭')
          );

          return el('tr', {},
            el('td', {},
              el('div', { class: 'row', style: 'gap:6px;align-items:center;flex-wrap:wrap' },
                el('strong', {}, f.label),
                pill(f.is_builtin ? '内置' : '自定义', f.is_builtin ? 'neutral' : 'info')
              ),
              el('div', { class: 'muted fs-xs num' }, f.key)
            ),
            el('td', { class: 'nowrap' }, pill(f.category === 'checkin' ? '报到采集' : '导入预置', f.category === 'checkin' ? 'warn' : 'info')),
            el('td', {},
              el('div', { class: 'fs-sm' }, f.field_type === 'select' ? '单选下拉' : '文本'),
              f.field_type === 'select' && optsArr.length
                ? el('div', { class: 'muted fs-xs', title: optsArr.join(' / ') }, optsArr.slice(0, 4).join(' / ') + (optsArr.length > 4 ? ` 等${optsArr.length}项` : ''))
                : null
            ),
            el('td', {}, ruleSel),
            el('td', { class: 'nowrap' },
              el('div', { class: 'row', style: 'gap:4px' },
                btn('编辑', {
                  size: 'sm', variant: 'outline', iconName: 'pencil',
                  onClick: () => openEditFieldDialog(f, () => { renderTable(); }),
                }),
                !f.is_builtin ? btn('删除', {
                  size: 'sm', variant: 'destructive-outline', iconName: 'trash',
                  onClick: async (e) => {
                    const target = e && e.currentTarget;
                    const ok = await askConfirm('删除自定义字段？', `确定删除自定义字段「${f.label}」？已存历史数据不会丢失，但该字段将不再展示。`, { danger: true, ok: '确认删除' });
                    if (!ok) return;
                    const r = await runAction(target, () => api('/api/student-fields/delete', { id: f.id }), {
                      okMsg: `已删除字段「${f.label}」`,
                    });
                    if (r === undefined) return;
                    visibleCols.delete(f.key);
                    if (hasCustomColPref) saveVisibleCols();
                    await loadStudentFields(true);
                    renderColPicker();
                    renderCurrent();
                    renderTable();
                  },
                }) : null
              )
            )
          );
        }))
      );
      bodyWrap.replaceChildren(topBar, el('div', { class: 'table-wrap' }, tbl));
    }

    renderTable();
    openDialog({
      title: '学生字段设置',
      description: '支持切换字段「必填 / 非必填 / 关闭」、维护单选选项及新增自定义字段；核心字段「姓名 / 性别」不可关闭',
      size: 'lg',
      content: bodyWrap,
      actions: [{ label: '完成', variant: 'primary' }],
    });
  }

  function updateBulkBar() {
    if (!canEdit || !selected.size) { bulkBar.hidden = true; bulkBar.replaceChildren(); return; }
    bulkBar.hidden = false;
    bulkBar.replaceChildren(
      el('div', { class: 'bulk-info' }, el('strong', { class: 'num' }, `已选 ${selected.size} 名学生`)),
      el('div', { class: 'bulk-actions' },
        btn('批量分校区 / 分班级', { size: 'sm', variant: 'primary', iconName: 'building-2', onClick: () => openBatchAssign('both') }),
        btn('仅分校区', { size: 'sm', variant: 'outline', onClick: () => openBatchAssign('campus') }),
        btn('仅分班级', { size: 'sm', variant: 'outline', onClick: () => openBatchAssign('class') }),
        btn('批量取消校区', {
          size: 'sm', variant: 'destructive-outline', iconName: 'rotate-ccw',
          onClick: (e) => confirmCancelCampus([...selected], `所选 ${selected.size} 名学生`, () => { selected.clear(); reload(false); }, e && e.currentTarget),
        }),
        btn('批量取消分班', {
          size: 'sm', variant: 'destructive-outline', iconName: 'rotate-ccw',
          onClick: (e) => confirmCancelClass([...selected], `所选 ${selected.size} 名学生`, () => { selected.clear(); reload(false); }, e && e.currentTarget),
        }),
        btn('取消', { size: 'sm', variant: 'ghost', onClick: () => { selected.clear(); renderCurrent(); } })
      )
    );
  }

  async function openBatchAssign(mode = 'both') {
    const [cpItems, clItems] = await Promise.all([
      getCampusItems().catch(() => cachedCampusItems),
      getClassItems().catch(() => cachedClassItems),
    ]);
    cachedCampusItems = cpItems || [];
    cachedClassItems = clItems || [];
    const cpNames = [...new Set([...cachedCampuses, ...cachedCampusItems.map(x => x.name)])].sort((a, b) => a.localeCompare(b, 'zh-CN'));
    const clNames = [...new Set([...cachedClasses, ...cachedClassItems.map(x => x.name)])].sort((a, b) => a.localeCompare(b, 'zh-CN'));

    const useCampus = el('input', { type: 'checkbox', checked: mode === 'both' || mode === 'campus' });
    const useClass = el('input', { type: 'checkbox', checked: mode === 'both' || mode === 'class' });
    const cpCombo = classCombo('', cpNames, '选已有校区或输入新校区（留空为未分校区）');
    const clCombo = classCombo('', clNames, '选已有班级或输入新班级（留空为未分班）');
    const linkHint = el('div', { class: 'muted-sm' }, '');
    const syncDis = () => {
      cpCombo.input.disabled = !useCampus.checked;
      clCombo.input.disabled = !useClass.checked;
    };
    const tryLinkCampus = () => {
      const clObj = cachedClassItems.find(x => x.name === clCombo.input.value.trim());
      if (clObj && clObj.campus_name && mode === 'both') {
        useCampus.checked = true;
        cpCombo.input.value = clObj.campus_name;
        cpCombo.input.disabled = false;
        linkHint.textContent = `已自动联动该班所属校区「${clObj.campus_name}」（可手动修改）`;
      } else {
        linkHint.textContent = '';
      }
    };
    useCampus.addEventListener('change', syncDis);
    useClass.addEventListener('change', syncDis);
    clCombo.input.addEventListener('change', tryLinkCampus);
    syncDis();

    const titleMap = {
      both: `批量分校区 / 分班级（已选 ${selected.size} 人）`,
      campus: `批量分校区（已选 ${selected.size} 人）`,
      class: `批量分班级（已选 ${selected.size} 人）`,
    };
    openDialog({
      title: titleMap[mode] || titleMap.both,
      description: '勾选需要统一调整的项，未勾选的字段保持学生原值不变',
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'field' },
          el('label', { class: 'check-label' }, useCampus, '分配 / 调整校区'),
          cpCombo
        ),
        el('div', { class: 'field' },
          el('label', { class: 'check-label' }, useClass, '分配 / 调整班级'),
          clCombo,
          linkHint
        )
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '确认分配', variant: 'primary', iconName: 'check',
          onClick: async ({ event }) => {
            if (!useCampus.checked && !useClass.checked) { toast('请至少勾选校区或班级之一', 'warn'); return false; }
            const payload = { ids: [...selected] };
            if (useCampus.checked) payload.campus = cpCombo.input.value.trim();
            if (useClass.checked) payload.class_name = clCombo.input.value.trim();
            const r = await runAction(event && event.currentTarget, () => api('/api/students/batch-assign', payload), {
              okMsg: (res) => `已更新 ${res.updated} 名学生的校区/班级`,
            });
            if (r === undefined) return false;
            invalidateMetaCache('classes');
            invalidateMetaCache('campuses');
            selected.clear();
            reload(false);
          },
        },
      ],
    });
    setTimeout(() => (useCampus.checked ? cpCombo.input : clCombo.input).focus(), 30);
  }

  function makeFieldControl(cfg, { placeholder = '', type = 'text', defaultOpts = [], className = 'input' } = {}) {
    const opts = cfg && cfg.field_type === 'select'
      ? (normalizeOptions(cfg.options).length ? normalizeOptions(cfg.options) : defaultOpts)
      : (defaultOpts.length && (!cfg || cfg.field_type === 'select') ? defaultOpts : []);
    if (opts.length) {
      return el('select', { class: 'select' },
        el('option', { value: '' }, placeholder || '请选择'),
        ...opts.map(o => el('option', { value: o }, o))
      );
    }
    return el('input', { class: className, type, placeholder });
  }

  function fieldLabel(text, required) {
    return el('label', {}, text, required ? el('span', { class: 'text-danger' }, ' *') : null);
  }

  async function openAddStudent() {
    const [cpItems, clItems] = await Promise.all([
      getCampusItems().catch(() => cachedCampusItems),
      getClassItems().catch(() => cachedClassItems),
      loadStudentFields(true),
    ]);
    cachedCampusItems = cpItems || [];
    cachedClassItems = clItems || [];
    const cpNames = [...new Set([...cachedCampuses, ...cachedCampusItems.map(x => x.name)])].sort((a, b) => a.localeCompare(b, 'zh-CN'));
    const clNames = [...new Set([...cachedClasses, ...cachedClassItems.map(x => x.name)])].sort((a, b) => a.localeCompare(b, 'zh-CN'));

    const requiredChecks = [];
    const bindField = (key, fallbackLabel, opts = {}) => {
      const cfg = getFieldCfg(key);
      if (cfg && cfg.rule === 'closed') return null;
      const lbl = (cfg && cfg.label) || fallbackLabel;
      const req = Boolean(opts.forceRequired || (cfg && cfg.rule === 'required'));
      const ctrl = opts.ctrl || makeFieldControl(cfg, opts);
      if (req) requiredChecks.push({ key, label: lbl, ctrl });
      return {
        ctrl,
        node: el('div', { class: 'field' }, fieldLabel(lbl, req), ctrl, opts.extraNode || null),
      };
    };

    const idClosed = isFieldClosed('idcard');
    const idInp = el('input', { class: 'input num', placeholder: '可选：18 位身份证号（无身份证时需填性别+手机号）', maxlength: 18 });
    const idHint = el('div', { class: 'idcard-hint', 'aria-live': 'polite' }, '留空可先凭「姓名 + 性别 + 11位手机号」预建档');
    const sexSelNew = el('select', { class: 'select', 'aria-label': '性别' },
      el('option', { value: '' }, '请选择性别'),
      el('option', { value: '男' }, '男'),
      el('option', { value: '女' }, '女')
    );
    let sexTouched = false;
    sexSelNew.addEventListener('change', () => { sexTouched = true; });
    idInp.addEventListener('input', () => {
      const val = idInp.value.trim();
      if (!val) {
        idHint.textContent = '留空可先凭「姓名 + 性别 + 11位手机号」预建档';
        idHint.className = 'idcard-hint';
        return;
      }
      const h = idcardStatusHint(val);
      idHint.textContent = h.msg;
      idHint.className = h.tone === 'ok' ? 'idcard-hint is-ok' : (h.tone === 'danger' ? 'idcard-hint is-err' : 'idcard-hint');
      if (h.valid && h.gender && !sexTouched) sexSelNew.value = h.gender;
    });

    const nmInp = el('input', { class: 'input', placeholder: '真实姓名（必填）' });
    const phInp = el('input', { class: 'input num', placeholder: '11 位手机号' });
    const repNoInp = el('input', { class: 'input num', placeholder: '留空则报到时按「班级编号+序号+姓氏」自动生成' });
    const c2nInp = el('input', { class: 'input', placeholder: '家长/备用联系人姓名（可选）' });

    const cTypeF = bindField('course_type', '课型', { placeholder: '如全程班 / 冲刺班' });
    const ethF = bindField('ethnicity', '民族', { placeholder: '如汉族' });
    const schF = bindField('school', '学校', { placeholder: '就读院校' });
    const srcClsF = bindField('source_class', '班级（生源学校）', { placeholder: '如 23级护理1班' });
    const origMajF = bindField('orig_major', '原专业', { placeholder: '专科/本科原专业' });
    const grdF = bindField('grade', '年级', { placeholder: '如 2026 届' });
    const majF = bindField('major', '报考专业', { placeholder: '报考专业' });
    const recDirF = bindField('recruit_director', '招生主管', { placeholder: '招生主管姓名' });
    const c2pF = bindField('contact2_phone', '第二联系人电话', { placeholder: '备用联系电话', className: 'input num' });
    const lodgingF = bindField('lodging', '是否住宿', { placeholder: '请选择住宿 / 走读', defaultOpts: DEFAULT_LODGING_OPTS });
    const roomTypeF = bindField('room_type', '意向房型', { placeholder: '请选择意向房型', defaultOpts: DEFAULT_ROOM_TYPES });
    const lodgingFeeInp = canSeeFee ? el('input', { class: 'input num', type: 'number', min: 0, step: '0.01', placeholder: '住宿费应收金额（元）' }) : null;
    const faceDepF = canSeeFee ? bindField('face_deposit', '面授定金（元）', { type: 'number', placeholder: '0', className: 'input num' }) : null;
    const faceAuditF = canSeeFee ? bindField('face_audit', '面授审查', { placeholder: '请选择审查状态', defaultOpts: DEFAULT_FACE_AUDIT_OPTS }) : null;

    const hlthInp = el('input', { class: 'input', placeholder: '健康状况（如良好 / 过敏史 / 慢性病）' });
    const healthChips = el('div', { class: 'row gap-1 mt-1', style: 'flex-wrap:wrap' },
      ...HEALTH_OPTIONS.map(opt => el('button', {
        type: 'button', class: 'qp-btn',
        onclick: () => { hlthInp.value = opt; },
      }, opt))
    );
    const hlthF = bindField('health_status', '健康状况', { ctrl: hlthInp, extraNode: healthChips });
    const reqsF = bindField('requests', '学生诉求', { placeholder: '学生诉求（可选）' });
    const signupInp = el('input', { class: 'input num', type: 'datetime-local' });
    const signupF = bindField('signup_at', '报名时间', { ctrl: signupInp });

    const cp = classCombo('', cpNames, '选已有校区或输入新校区');
    const cl = classCombo('', clNames, '选已有班级或输入新班级');
    const linkHint = el('div', { class: 'muted-sm' }, '');
    cl.input.addEventListener('change', () => {
      const clObj = cachedClassItems.find(x => x.name === cl.input.value.trim());
      if (clObj && clObj.campus_name) {
        cp.input.value = clObj.campus_name;
        linkHint.textContent = `已自动带出所属校区「${clObj.campus_name}」`;
      } else {
        linkHint.textContent = '';
      }
    });

    // 动态自定义字段
    const customEntries = getCustomActiveFields().map(f => {
      const ctrl = makeFieldControl(f, { placeholder: f.field_type === 'select' ? `请选择${f.label}` : `请输入${f.label}` });
      if (f.rule === 'required') requiredChecks.push({ key: f.key, label: f.label, ctrl });
      return {
        field: f,
        ctrl,
        node: el('div', { class: 'field' }, fieldLabel(f.label, f.rule === 'required'), ctrl),
      };
    });

    const pairRow = (a, b) => {
      const items = [a, b].filter(Boolean);
      if (!items.length) return null;
      return items.length === 2
        ? el('div', { class: 'grid-2', style: 'gap:10px' }, items[0], items[1])
        : items[0];
    };

    const applyCardToAddForm = (card) => {
      if (!card) return;
      if (card.name) nmInp.value = card.name;
      if (card.sex && (card.sex === '男' || card.sex === '女')) {
        sexSelNew.value = card.sex;
        sexTouched = true;
      }
      if (!idClosed && card.idcard) {
        idInp.value = String(card.idcard).trim().toUpperCase();
        idInp.dispatchEvent(new Event('input'));
      }
      if (ethF && ethF.ctrl && card.ethnicity) {
        const ctrl = ethF.ctrl;
        if (ctrl.tagName === 'SELECT') {
          const opts = Array.from(ctrl.options).map(o => o.value);
          const shortEth = card.ethnicity.replace(/族$/, '');
          const hit = opts.find(v => v === card.ethnicity) || opts.find(v => v === shortEth);
          if (hit) ctrl.value = hit;
        } else {
          ctrl.value = card.ethnicity;
        }
      }
      toast(`已读取身份证：${card.name || card.idcard}，已自动填入姓名、性别与证件号`, 'ok');
    };

    const readIdCardBtn = btn('刷身份证填入', {
      size: 'sm',
      variant: 'outline',
      iconName: 'scan-line',
      onClick: async () => {
        readIdCardBtn.disabled = true;
        try {
          const r = await readIdCardNow();
          if (r.ok && r.card) applyCardToAddForm(r.card);
          else {
            toast(r.error || '未检测到身份证，请放卡后重试', 'warn');
            if (r.code === 'BRIDGE_OFFLINE' || r.code === 'PNA_BLOCKED') openReaderHelpDialog();
          }
        } finally {
          readIdCardBtn.disabled = false;
        }
      },
    });
    const readerTopBar = el('div', { class: 'reader-bar-inline' },
      el('div', { class: 'row gap-2', style: 'align-items:center' },
        icon('scan-line', 15),
        el('span', {}, '已接身份证读卡器时，直接放卡即可自动填入姓名、性别、身份证号与民族')
      ),
      readIdCardBtn
    );

    const unsubCardAdd = subscribeIdCardReader((card) => applyCardToAddForm(card));
    const ckChk = el('input', { type: 'checkbox' });
    const addDlg = openDialog({
      title: '新增单个学生',
      description: '已按「字段设置」动态渲染；支持直接刷二代身份证填入，报到号留空则在现场报到时自动生成',
      size: 'lg',
      content: el('div', { class: 'stack-sm' },
        readerTopBar,
        pairRow(
          el('div', { class: 'field' }, fieldLabel('真实姓名', true), nmInp),
          el('div', { class: 'field' }, fieldLabel('性别', true), sexSelNew)
        ),
        pairRow(
          !idClosed ? el('div', { class: 'field' }, fieldLabel('身份证号', isFieldRequired('idcard')), idInp, idHint) : null,
          !isFieldClosed('phone') ? el('div', { class: 'field' }, fieldLabel('手机号', isFieldRequired('phone')), phInp) : null
        ),
        pairRow(
          el('div', { class: 'field' }, fieldLabel('报到号（可选）', false), repNoInp),
          cTypeF && cTypeF.node
        ),
        pairRow(ethF && ethF.node, schF && schF.node),
        pairRow(srcClsF && srcClsF.node, origMajF && origMajF.node),
        pairRow(grdF && grdF.node, majF && majF.node),
        pairRow(recDirF && recDirF.node, lodgingF && lodgingF.node),
        pairRow(
          roomTypeF && roomTypeF.node,
          lodgingFeeInp ? el('div', { class: 'field' }, fieldLabel('住宿费应收（元）', false), lodgingFeeInp) : null
        ),
        canSeeFee ? pairRow(faceDepF && faceDepF.node, faceAuditF && faceAuditF.node) : null,
        pairRow(
          el('div', { class: 'field' }, fieldLabel('第二联系人姓名', false), c2nInp),
          c2pF && c2pF.node
        ),
        el('div', { class: 'grid-2', style: 'gap:10px' },
          el('div', { class: 'field' }, el('label', {}, '校区'), cp),
          el('div', { class: 'field' }, el('label', {}, '班级'), cl)
        ),
        linkHint,
        signupF && signupF.node,
        hlthF && hlthF.node,
        reqsF && reqsF.node,
        customEntries.length ? el('div', { class: 'grid-2', style: 'gap:10px' }, ...customEntries.map(x => x.node)) : null,
        el('label', { class: 'check-label' }, ckChk, '同时标记为「报到中」（需填手机号）')
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '确认添加', variant: 'primary',
          onClick: async ({ event }) => {
            const ic = idClosed ? '' : idInp.value.trim().toUpperCase();
            const phoneVal = isFieldClosed('phone') ? '' : phInp.value.trim();
            const sexVal = sexSelNew.value;
            if (!nmInp.value.trim()) { toast('请填写学生姓名', 'warn'); nmInp.focus(); return false; }
            if (!sexVal) { toast('请选择性别', 'warn'); sexSelNew.focus(); return false; }
            if (!idClosed && isFieldRequired('idcard') && !ic) { toast('请填写身份证号', 'warn'); idInp.focus(); return false; }
            if (!isFieldClosed('phone') && isFieldRequired('phone') && !phoneVal) { toast('请填写手机号', 'warn'); phInp.focus(); return false; }
            if (!ic && (!/^1[3-9]\d{9}$/.test(phoneVal) || !sexVal)) {
              toast('无身份证号时请填写 11 位手机号并选择性别', 'warn');
              return false;
            }
            for (const chk of requiredChecks) {
              if (!String(chk.ctrl.value || '').trim()) {
                toast(`请填写必填项：${chk.label}`, 'warn');
                chk.ctrl.focus();
                return false;
              }
            }
            const extra = {};
            for (const item of customEntries) {
              const v = String(item.ctrl.value || '').trim();
              if (v) extra[item.field.key] = v;
            }
            const signupVal = signupF && signupInp.value.trim() ? signupInp.value.trim().replace('T', ' ').slice(0, 19) : '';
            const payload = {
              idcard: ic,
              sex: sexVal,
              name: nmInp.value.trim(),
              phone: phoneVal,
              report_no: repNoInp.value.trim(),
              course_type: cTypeF ? cTypeF.ctrl.value.trim() : '',
              ethnicity: ethF ? ethF.ctrl.value.trim() : '',
              school: schF ? schF.ctrl.value.trim() : '',
              source_class: srcClsF ? srcClsF.ctrl.value.trim() : '',
              orig_major: origMajF ? origMajF.ctrl.value.trim() : '',
              grade: grdF ? grdF.ctrl.value.trim() : '',
              recruit_director: recDirF ? recDirF.ctrl.value.trim() : '',
              contact2_name: c2nInp.value.trim(),
              contact2_phone: c2pF ? c2pF.ctrl.value.trim() : '',
              major: majF ? majF.ctrl.value.trim() : '',
              lodging: lodgingF ? lodgingF.ctrl.value.trim() : '',
              room_type: roomTypeF ? roomTypeF.ctrl.value.trim() : '',
              health_status: hlthF ? hlthF.ctrl.value.trim() : '',
              requests: reqsF ? reqsF.ctrl.value.trim() : '',
              signup_at: signupVal,
              campus: cp.input.value.trim(),
              class_name: cl.input.value.trim(),
              checkin: ckChk.checked,
              extra,
            };
            if (lodgingFeeInp && lodgingFeeInp.value.trim() !== '') {
              payload.lodging_fee_target = Number(lodgingFeeInp.value) || 0;
            }
            if (faceDepF && faceDepF.ctrl.value.trim() !== '') {
              payload.face_deposit = Number(faceDepF.ctrl.value) || 0;
            }
            if (faceAuditF) {
              payload.face_audit = faceAuditF.ctrl.value.trim();
            }
            const r = await runAction(event && event.currentTarget, () => api('/api/student/add', payload), {
              okMsg: (res) => `已添加 ${res.student.name}`,
            });
            if (r === undefined) return false;
            invalidateMetaCache('classes');
            invalidateMetaCache('campuses');
            reload(true);
          },
        },
      ],
    });
    addDlg.promise.finally(() => unsubCardAdd());
    setTimeout(() => nmInp.focus(), 30);
  }

  function renderPills() {
    const bar = quickPillsBar([
      { key: '', label: '全部状态' },
      ...STUDENT_STATUSES.map(st => ({ key: st, label: st })),
    ], statusFilter, (k) => { statusFilter = k; reload(true); });
    const quickUnassigned = el('div', { class: 'row', style: 'gap:6px;margin-left:auto' },
      el('button', {
        type: 'button',
        class: (initCampus || campusSel.value) === '__none__' ? 'qp-btn is-active' : 'qp-btn',
        'data-tone': 'warn',
        onclick: () => {
          initCampus = '';
          campusSel.value = campusSel.value === '__none__' ? '' : '__none__';
          renderPills();
          reload(true);
        },
      }, '仅看未分校区'),
      el('button', {
        type: 'button',
        class: (initCls || clsSel.value) === '__none__' ? 'qp-btn is-active' : 'qp-btn',
        'data-tone': 'warn',
        onclick: () => {
          initCls = '';
          clsSel.value = clsSel.value === '__none__' ? '' : '__none__';
          renderPills();
          reload(true);
        },
      }, '仅看未分班')
    );
    bar.append(quickUnassigned);
    qpHost.replaceChildren(bar);
  }

  function buildQs(extra = {}) {
    const qs = new URLSearchParams({ sort: sortSel.value, limit: String(PAGE_SIZE), offset: String(offset) });
    const qParts = [qInput.value.trim()];
    if (activeView === 'assign_campus' || activeView === 'assign_class') {
      if (assignSchoolInp.value.trim()) qParts.push(assignSchoolInp.value.trim());
      if (assignMajorInp.value.trim()) qParts.push(assignMajorInp.value.trim());
    }
    const mergedQ = qParts.filter(Boolean).join(' ');
    if (mergedQ) qs.set('q', mergedQ);
    if (statusFilter) qs.set('status', statusFilter);
    if (sexSel.value) qs.set('sex', sexSel.value);
    const cpVal = initCampus || campusSel.value;
    const clVal = initCls || clsSel.value;
    if (cpVal) qs.set('campus', cpVal);
    if (clVal) qs.set('class_name', clVal);
    if (dormSel.value) qs.set('dorm', dormSel.value);
    if (canSeeFee && feeSel.value) qs.set('fee', feeSel.value);
    for (const [k, v] of Object.entries(extra)) if (v) qs.set(k, v);
    return qs;
  }

  // 快捷分校区 / 分班级：四级树形钻取全选工作台（默认）+ 平铺列表切换
  let assignDisplayMode = 'tree'; // 'tree' | 'list'
  let assignTargetCampus = '';
  let assignTargetClass = '';
  let assignTreeScope = 'unassigned'; // 'unassigned' | 'assigned' | 'all'
  let assignLv2Dim = 'room_type'; // 'room_type' | 'major'
  let assignTreeCampusFilter = hp.get('campus') && hp.get('campus') !== '__none__' ? hp.get('campus') : '';
  let assignTreeAllRows = [];
  let assignTreeSeq = 0;
  const treeSelected = new Set();
  const treeExpanded = new Set();
  const treeLv4Toggled = new Map(); // key -> boolean override

  const treeKwInp = el('input', {
    type: 'search',
    class: 'input input-sm',
    style: 'width:210px',
    placeholder: '筛选学校 / 房型 / 招生主管 / 生源班 / 姓名…',
    'aria-label': '树形视图关键词筛选',
  });
  let treeKwTimer = null;
  treeKwInp.addEventListener('input', () => {
    clearTimeout(treeKwTimer);
    treeKwTimer = setTimeout(() => renderAssignTree(), 140);
  });

  async function batchAssignChunked(ids, extraPayload) {
    const uniq = [...new Set(ids.map(Number).filter(Boolean))];
    let totalUpdated = 0;
    const allSkipped = [];
    for (let i = 0; i < uniq.length; i += 500) {
      const chunk = uniq.slice(i, i + 500);
      const res = await api('/api/students/batch-assign', { ids: chunk, ...extraPayload });
      totalUpdated += Number(res && res.updated) || 0;
      if (Array.isArray(res && res.skipped)) allSkipped.push(...res.skipped);
    }
    return { ok: true, updated: totalUpdated, skipped: allSkipped };
  }

  function formatPlacementCancelMsg(label, res) {
    const n = Number(res && res.updated) || 0;
    const sk = Array.isArray(res && res.skipped) ? res.skipped : [];
    const skSample = sk.slice(0, 2).map(x => `${x.name}（${x.reason}）`).join('；');
    if (n === 0 && sk.length > 0) {
      return `未能${label}：跳过 ${sk.length} 人 — ${skSample}`;
    }
    if (n === 0) return `所选学员均处于未分配状态，无需${label}`;
    return `已${label} ${n} 人${sk.length ? `；跳过 ${sk.length} 人：${skSample}` : ''}`;
  }

  async function confirmCancelCampus(ids, labelText, onDone, btnEl = null, { single = false } = {}) {
    const uniq = [...new Set(ids.map(Number).filter(Boolean))];
    if (!uniq.length) { toast('请先选择需要取消分校区的学员', 'warn'); return false; }
    const ok = await askConfirm(
      '取消分校区？',
      `将 ${labelText} 退回「未分校区」状态（同时清空已分配班级）？若学员当前仍住在宿舍、占有教室座位或持有水卡，系统会安全拦截并保留原状态。`,
      { danger: true, ok: '确认取消校区' }
    );
    if (!ok) return false;
    const r = await runAction(btnEl, () => batchAssignChunked(uniq, {
      campus: '',
      class_name: '',
      skip_blocked: !single,
    }), {
      okMsg: (res) => formatPlacementCancelMsg('取消分校区', res),
    });
    if (r === undefined) return false;
    invalidateMetaCache('campuses');
    invalidateMetaCache('classes');
    if (onDone) await onDone(r);
    return true;
  }

  async function confirmCancelClass(ids, labelText, onDone, btnEl = null, { single = false } = {}) {
    const uniq = [...new Set(ids.map(Number).filter(Boolean))];
    if (!uniq.length) { toast('请先选择需要取消分班的学员', 'warn'); return false; }
    const ok = await askConfirm(
      '取消分班？',
      `将 ${labelText} 移出当前班级并退回「未分班」状态（保留所属校区）？若学员当前入住班级专属宿舍，请先退床或换宿。`,
      { danger: true, ok: '确认取消分班' }
    );
    if (!ok) return false;
    const r = await runAction(btnEl, () => batchAssignChunked(uniq, {
      class_name: '',
      skip_blocked: !single,
    }), {
      okMsg: (res) => formatPlacementCancelMsg('取消分班', res),
    });
    if (r === undefined) return false;
    invalidateMetaCache('classes');
    if (onDone) await onDone(r);
    return true;
  }

  function formatRoomTierLabel(s) {
    if (String(s.lodging || '').trim() === '走读') return '走读（不住宿）';
    const feeNum = Number(s.lodging_fee_target) || 0;
    const rt = String(s.room_type || '').trim();
    if (feeNum > 0 && rt) return `${feeNum}元房型（${rt}）`;
    if (feeNum > 0) return `${feeNum}元房型`;
    if (rt) return rt;
    return '未指定房型';
  }

  function getLv2Label(s) {
    if (assignLv2Dim === 'major') return String(s.major || '').trim() || '未填报考专业';
    return formatRoomTierLabel(s);
  }

  function sortTreeGroups(entries, fallbackPrefix = '未') {
    return entries.sort((a, b) => {
      const aEmpty = a[0].startsWith(fallbackPrefix);
      const bEmpty = b[0].startsWith(fallbackPrefix);
      if (aEmpty !== bEmpty) return aEmpty ? 1 : -1;
      if (b[1].ids.length !== a[1].ids.length) return b[1].ids.length - a[1].ids.length;
      return a[0].localeCompare(b[0], 'zh-CN');
    });
  }

  function isAssignTreeActive() {
    return (activeView === 'assign_campus' || activeView === 'assign_class') && assignDisplayMode === 'tree';
  }

  function getAssignTreeScopedRows() {
    const isCampusView = activeView === 'assign_campus';
    const activeRows = assignTreeAllRows.filter(s => s.status !== '已离校');
    const campusFiltered = (!isCampusView && assignTreeCampusFilter)
      ? activeRows.filter(s => String(s.campus || '').trim() === assignTreeCampusFilter)
      : activeRows;
    const unassignedCnt = campusFiltered.filter(s => !(isCampusView ? String(s.campus || '').trim() : String(s.class_name || '').trim())).length;
    const assignedCnt = campusFiltered.length - unassignedCnt;
    const allCnt = campusFiltered.length;

    let scoped = campusFiltered;
    if (assignTreeScope === 'unassigned') {
      scoped = campusFiltered.filter(s => !(isCampusView ? String(s.campus || '').trim() : String(s.class_name || '').trim()));
    } else if (assignTreeScope === 'assigned') {
      scoped = campusFiltered.filter(s => Boolean(isCampusView ? String(s.campus || '').trim() : String(s.class_name || '').trim()));
    }
    const kw = treeKwInp.value.trim();
    if (kw) {
      scoped = scoped.filter(s => matchKw(
        kw,
        s.school, formatRoomTierLabel(s), s.room_type, s.lodging,
        s.major, s.orig_major, s.recruit_director, s.source_class,
        s.name, s.phone, s.report_no, s.campus, s.class_name
      ));
    }
    return { scoped, unassignedCnt, assignedCnt, allCnt };
  }

  function buildAssignTreeData(rows) {
    const lv1Map = new Map();
    for (const s of rows) {
      const k1 = String(s.school || '').trim() || '未填生源学校';
      const k2 = getLv2Label(s);
      const k3 = String(s.recruit_director || '').trim() || '未填招生主管';
      const k4 = String(s.source_class || '').trim() || '未填生源校班级';

      if (!lv1Map.has(k1)) lv1Map.set(k1, { ids: [], students: [], children: new Map() });
      const n1 = lv1Map.get(k1);
      n1.ids.push(s.id);
      n1.students.push(s);

      if (!n1.children.has(k2)) n1.children.set(k2, { ids: [], students: [], children: new Map() });
      const n2 = n1.children.get(k2);
      n2.ids.push(s.id);
      n2.students.push(s);

      if (!n2.children.has(k3)) n2.children.set(k3, { ids: [], students: [], children: new Map() });
      const n3 = n2.children.get(k3);
      n3.ids.push(s.id);
      n3.students.push(s);

      if (!n3.children.has(k4)) n3.children.set(k4, { ids: [], students: [] });
      const n4 = n3.children.get(k4);
      n4.ids.push(s.id);
      n4.students.push(s);
    }
    return lv1Map;
  }

  function getCampusScopedClasses(campusName) {
    const cp = String(campusName || '').trim();
    const knownNames = new Set();
    const allKnown = [];
    for (const cl of cachedClassItems) {
      if (!cl || !cl.name) continue;
      knownNames.add(cl.name);
      allKnown.push({
        ...cl,
        campus_name: String(cl.campus_name || cl.campus || '').trim(),
      });
    }
    for (const name of cachedClasses) {
      if (name && !knownNames.has(name)) {
        knownNames.add(name);
        allKnown.push({ name, campus_name: '', class_code: '' });
      }
    }
    const filtered = (cp && cp !== '__none__')
      ? allKnown.filter(cl => cl.campus_name === cp)
      : allKnown;
    return filtered.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  }

  function renderAssignTree() {
    if (!isAssignTreeActive()) return;
    const isCampusView = activeView === 'assign_campus';
    const { scoped, unassignedCnt, assignedCnt, allCnt } = getAssignTreeScopedRows();
    const isCampusAssignBlocked = (s) => isCampusView && assignTreeScope !== 'assigned' && !s.tuition_paid;
    const selectableIdSet = new Set(scoped.filter(s => !isCampusAssignBlocked(s)).map(s => s.id));
    for (const id of [...treeSelected]) {
      if (!selectableIdSet.has(id)) treeSelected.delete(id);
    }

    const cpNames = [...new Set([...cachedCampuses, ...cachedCampusItems.map(x => x.name), ...cachedClassItems.map(x => x.campus_name).filter(Boolean)])]
      .sort((a, b) => a.localeCompare(b, 'zh-CN'));
    const allClsChoices = getCampusScopedClasses(assignTreeCampusFilter);
    if (assignTargetClass && !allClsChoices.some(cl => cl.name === assignTargetClass)) {
      assignTargetClass = '';
    }

    const lv1Map = buildAssignTreeData(scoped);

    const expandAllTree = () => {
      for (const [k1, n1] of lv1Map) {
        const p1 = `1|${k1}`;
        treeExpanded.add(p1);
        for (const [k2, n2] of n1.children) {
          const p2 = `${p1}|2|${k2}`;
          treeExpanded.add(p2);
          for (const [k3, n3] of n2.children) {
            const p3 = `${p2}|3|${k3}`;
            treeExpanded.add(p3);
            for (const [k4] of n3.children) {
              treeLv4Toggled.set(`${p3}|4|${k4}`, true);
            }
          }
        }
      }
      renderAssignTree();
    };
    const collapseAllTree = () => {
      treeExpanded.clear();
      treeLv4Toggled.clear();
      renderAssignTree();
    };

    const modeSwitch = el('div', { class: 'row', style: 'gap:4px' },
      el('button', { type: 'button', class: 'qp-btn is-active', onclick: () => {} }, '四级树形'),
      el('button', {
        type: 'button',
        class: 'qp-btn',
        onclick: () => {
          assignDisplayMode = 'list';
          if (!isCampusView) {
            initCampus = '';
            campusSel.value = assignTreeCampusFilter || '';
          }
          renderViewTabs(false);
          renderAssignBar();
          reload(false);
        },
      }, '平铺列表')
    );

    const scopeBar = el('div', { class: 'row', style: 'gap:4px;flex-wrap:wrap' },
      el('button', {
        type: 'button',
        class: assignTreeScope === 'unassigned' ? 'qp-btn is-active' : 'qp-btn',
        'data-tone': 'warn',
        onclick: () => { assignTreeScope = 'unassigned'; treeSelected.clear(); renderAssignTree(); },
      }, `${isCampusView ? '仅看未分校区' : '仅看未分班'}（${unassignedCnt}）`),
      el('button', {
        type: 'button',
        class: assignTreeScope === 'assigned' ? 'qp-btn is-active' : 'qp-btn',
        onclick: () => { assignTreeScope = 'assigned'; treeSelected.clear(); renderAssignTree(); },
      }, `已分配（${assignedCnt}）`),
      el('button', {
        type: 'button',
        class: assignTreeScope === 'all' ? 'qp-btn is-active' : 'qp-btn',
        onclick: () => { assignTreeScope = 'all'; treeSelected.clear(); renderAssignTree(); },
      }, `全部在读（${allCnt}）`)
    );

    const cpFilterSel = !isCampusView ? el('select', {
      class: 'select select-sm',
      'aria-label': '所属校区筛选',
      onchange: () => {
        assignTreeCampusFilter = cpFilterSel.value;
        assignTargetClass = '';
        treeSelected.clear();
        renderAssignTree();
      },
    },
      el('option', { value: '' }, '全部校区'),
      ...cpNames.map(c => el('option', { value: c, selected: c === assignTreeCampusFilter }, c))
    ) : null;

    const lv2Switch = el('div', { class: 'row', style: 'gap:4px' },
      el('button', {
        type: 'button',
        class: assignLv2Dim === 'room_type' ? 'qp-btn is-active' : 'qp-btn',
        onclick: () => { if (assignLv2Dim !== 'room_type') { assignLv2Dim = 'room_type'; treeExpanded.clear(); renderAssignTree(); } },
      }, '第二级：按房型'),
      el('button', {
        type: 'button',
        class: assignLv2Dim === 'major' ? 'qp-btn is-active' : 'qp-btn',
        onclick: () => { if (assignLv2Dim !== 'major') { assignLv2Dim = 'major'; treeExpanded.clear(); renderAssignTree(); } },
      }, '第二级：按报考专业')
    );

    const targetSel = isCampusView
      ? el('select', {
          class: 'select select-sm',
          'aria-label': '选择目标校区',
          onchange: () => { assignTargetCampus = targetSel.value; },
        },
          el('option', { value: '' }, '选择目标校区…'),
          ...cpNames.map(c => el('option', { value: c, selected: c === assignTargetCampus }, c))
        )
      : el('select', {
          class: 'select select-sm',
          'aria-label': '选择目标班级',
          onchange: () => { assignTargetClass = targetSel.value; },
        },
          el('option', { value: '' }, allClsChoices.length ? '选择目标班级…' : (assignTreeCampusFilter ? `「${assignTreeCampusFilter}」暂无班级` : '暂无可选班级')),
          ...allClsChoices.map(cl => el('option', { value: cl.name, selected: cl.name === assignTargetClass },
            (!assignTreeCampusFilter && cl.campus_name) ? `${cl.name}（${cl.campus_name}）` : cl.name
          ))
        );

    const confirmBtn = canEdit ? btn('确认分配', {
      size: 'sm',
      variant: 'primary',
      iconName: 'check',
      disabled: treeSelected.size === 0,
      onClick: async (e) => {
        const ids = [...treeSelected];
        if (!ids.length) { toast('请先勾选需要分配的学员或学校/房型/主管节点', 'warn'); return; }
        const val = targetSel.value.trim();
        if (!val) {
          toast(isCampusView ? '请先选择目标校区' : '请先选择目标班级', 'warn');
          targetSel.focus();
          return;
        }
        const extraPayload = isCampusView
          ? { campus: val }
          : (() => {
              const clObj = cachedClassItems.find(x => x.name === val);
              return clObj && clObj.campus_name ? { class_name: val, campus: clObj.campus_name } : { class_name: val };
            })();
        const r = await runAction(e && e.currentTarget, () => batchAssignChunked(ids, extraPayload), {
          okMsg: (res) => `已将 ${res.updated} 名学员分配至「${val}」`,
        });
        if (r === undefined) return;
        invalidateMetaCache('campuses');
        invalidateMetaCache('classes');
        treeSelected.clear();
        await loadAssignTreeData(true);
      },
    }) : null;

    const selectedAssignedIds = scoped
      .filter(s => treeSelected.has(s.id) && Boolean(isCampusView ? String(s.campus || '').trim() : String(s.class_name || '').trim()))
      .map(s => s.id);

    const batchCancelBtn = (canEdit && selectedAssignedIds.length > 0) ? btn(
      isCampusView ? `批量取消校区（${selectedAssignedIds.length}）` : `批量取消分班（${selectedAssignedIds.length}）`,
      {
        size: 'sm',
        variant: 'destructive-outline',
        iconName: 'rotate-ccw',
        onClick: (e) => {
          const onAfter = async () => {
            treeSelected.clear();
            await loadAssignTreeData(true);
          };
          if (isCampusView) confirmCancelCampus(selectedAssignedIds, `已勾选的 ${selectedAssignedIds.length} 名已分校区学员`, onAfter, e && e.currentTarget);
          else confirmCancelClass(selectedAssignedIds, `已勾选的 ${selectedAssignedIds.length} 名已分班学员`, onAfter, e && e.currentTarget);
        },
      }
    ) : null;

    const controlBar = el('div', { class: 'stu-assign-bar', style: 'margin-bottom:0' },
      modeSwitch,
      cpFilterSel,
      scopeBar,
      lv2Switch,
      treeKwInp,
      el('div', { class: 'row', style: 'gap:4px' },
        btn('全部展开', { size: 'sm', variant: 'ghost', onClick: expandAllTree }),
        btn('全部收起', { size: 'sm', variant: 'ghost', onClick: collapseAllTree })
      ),
      canEdit ? el('div', { class: 'row', style: 'gap:8px;margin-left:auto;flex-wrap:wrap;align-items:center' },
        el('strong', { class: 'num' }, `已勾选 ${treeSelected.size} 人`),
        treeSelected.size > 0 ? btn('清空', { size: 'sm', variant: 'ghost', onClick: () => { treeSelected.clear(); renderAssignTree(); } }) : null,
        batchCancelBtn,
        targetSel,
        confirmBtn
      ) : null
    );

    const makeTriCheckbox = (studentsArr) => {
      const eligibleIds = studentsArr.filter(s => !isCampusAssignBlocked(s)).map(s => s.id);
      const blockedCnt = studentsArr.length - eligibleIds.length;
      const selN = eligibleIds.filter(id => treeSelected.has(id)).length;
      const allSel = eligibleIds.length > 0 && selN === eligibleIds.length;
      const partSel = selN > 0 && selN < eligibleIds.length;
      const allBlocked = eligibleIds.length === 0 && blockedCnt > 0;
      const chk = el('input', {
        type: 'checkbox',
        class: 'assign-node-chk',
        checked: allSel,
        disabled: !canEdit || allBlocked,
        title: allBlocked ? '该组学员均未交清学费，暂不可分配校区' : '',
        onclick: (e) => { e.stopPropagation(); },
        onchange: (e) => {
          e.stopPropagation();
          if (chk.checked) eligibleIds.forEach(id => treeSelected.add(id));
          else eligibleIds.forEach(id => treeSelected.delete(id));
          renderAssignTree();
        },
      });
      chk.indeterminate = partSel;
      return { chk, selN, eligibleCnt: eligibleIds.length, blockedCnt, allSel, partSel, allBlocked };
    };

    const countBadgeText = (selN, total) => {
      if (selN > 0 && selN < total) return `已选 ${selN}/${total} 人`;
      if (selN === total && total > 0) return `已全选 ${total}人`;
      return `${total}人`;
    };

    const unpaidPillFor = (tri) => {
      if (!isCampusView || assignTreeScope === 'assigned' || !tri.blockedCnt) return null;
      return el('span', { class: 'badge-arrears-tuition', style: 'font-size:11px;flex-shrink:0' },
        tri.allBlocked ? '全欠学费·不可分' : `含${tri.blockedCnt}欠学费`
      );
    };

    let treeBody;
    if (!scoped.length) {
      treeBody = el('section', { class: 'panel' }, emptyState(
        'users',
        assignTreeScope === 'unassigned'
          ? (isCampusView ? '当前没有未分配校区的在读学员' : '当前没有未分班的在读学员')
          : '没有符合筛选条件的学员',
        '可切换上方「已分配 / 全部在读」查看，或清空筛选关键词'
      ));
    } else {
      const lv1Nodes = sortTreeGroups([...lv1Map.entries()]).map(([k1, n1]) => {
        const p1 = `1|${k1}`;
        const open1 = treeExpanded.has(p1);
        const tri1 = makeTriCheckbox(n1.students);

        const lv2Nodes = open1 ? sortTreeGroups([...n1.children.entries()]).map(([k2, n2]) => {
          const p2 = `${p1}|2|${k2}`;
          const open2 = treeExpanded.has(p2);
          const tri2 = makeTriCheckbox(n2.students);

          const lv3Nodes = open2 ? sortTreeGroups([...n2.children.entries()]).map(([k3, n3]) => {
            const p3 = `${p2}|3|${k3}`;
            const open3 = treeExpanded.has(p3);
            const tri3 = makeTriCheckbox(n3.students);

            const lv4Nodes = open3 ? sortTreeGroups([...n3.children.entries()]).map(([k4, n4]) => {
              const p4 = `${p3}|4|${k4}`;
              const open4 = treeLv4Toggled.has(p4) ? treeLv4Toggled.get(p4) : n4.students.length <= 20;
              const tri4 = makeTriCheckbox(n4.students);

              const leafGrid = open4 ? el('div', { class: 'assign-leaf-grid' },
                ...n4.students.map(s => {
                  const blocked = isCampusAssignBlocked(s);
                  const isChk = !blocked && treeSelected.has(s.id);
                  const phoneTail = s.phone && s.phone.length >= 4 ? s.phone.slice(-4) : '';
                  const subInfo = [s.sex, s.major, phoneTail ? `尾号${phoneTail}` : ''].filter(Boolean).join(' · ');
                  const curTag = isCampusView ? s.campus : s.class_name;
                  return el('label', {
                    class: blocked ? 'assign-leaf-item is-blocked' : (isChk ? 'assign-leaf-item is-checked' : 'assign-leaf-item'),
                    title: blocked ? '未交清学费，不能分配校区（请先前往财务管理交费）' : '',
                  },
                    el('input', {
                      type: 'checkbox',
                      checked: isChk,
                      disabled: !canEdit || blocked,
                      onchange: (e) => {
                        if (blocked) { e.target.checked = false; return; }
                        if (e.target.checked) treeSelected.add(s.id);
                        else treeSelected.delete(s.id);
                        renderAssignTree();
                      },
                    }),
                    el('div', { style: 'min-width:0;flex:1' },
                      el('div', { class: 'row', style: 'gap:4px;align-items:center;flex-wrap:wrap' },
                        el('span', { style: 'font-weight:600' }, `${k4 === '未填生源校班级' ? '' : `${k4}：`}${s.name}`),
                        !s.tuition_paid ? el('span', { class: 'badge-arrears-tuition', style: 'font-size:11px' }, blocked ? '欠学费·禁分' : '欠学费') : null,
                        curTag ? pill(curTag, 'info') : null
                      ),
                      subInfo ? el('div', { class: 'muted fs-xs', style: 'margin-top:1px' }, subInfo) : null
                    ),
                    canEdit && curTag ? el('button', {
                      type: 'button',
                      class: 'link-btn fs-xs text-danger',
                      style: 'flex-shrink:0',
                      title: isCampusView ? `取消「${s.name}」的校区分配（${s.campus}）` : `取消「${s.name}」的班级分配（${s.class_name}）`,
                      onclick: (e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        const onAfter = async () => {
                          treeSelected.delete(s.id);
                          await loadAssignTreeData(true);
                        };
                        if (isCampusView) confirmCancelCampus([s.id], `「${s.name}」（现属 ${s.campus}${s.class_name ? ` / ${s.class_name}` : ''}）`, onAfter, e.currentTarget, { single: true });
                        else confirmCancelClass([s.id], `「${s.name}」（现属 ${s.class_name}）`, onAfter, e.currentTarget, { single: true });
                      },
                    }, isCampusView ? '取消校区' : '取消分班') : null,
                    el('button', {
                      type: 'button',
                      class: 'link-btn fs-xs',
                      style: 'flex-shrink:0',
                      onclick: (e) => { e.preventDefault(); e.stopPropagation(); openStu(s.id); },
                    }, '档案')
                  );
                })
              ) : null;

              return el('div', { class: open4 ? 'assign-tree-lv4 is-open' : 'assign-tree-lv4' },
                el('div', {
                  class: tri4.allSel ? 'assign-node-head is-checked' : 'assign-node-head',
                  onclick: () => { treeLv4Toggled.set(p4, !open4); renderAssignTree(); },
                },
                  tri4.chk,
                  el('span', { class: 'assign-node-chevron' }, icon('chevron-right', 14)),
                  el('span', { class: 'assign-node-title' }, `${k4}`),
                  el('span', { class: tri4.selN > 0 ? 'assign-node-count is-picked' : 'assign-node-count' }, countBadgeText(tri4.selN, n4.ids.length)),
                  unpaidPillFor(tri4)
                ),
                leafGrid
              );
            }) : [];

            return el('div', { class: open3 ? 'assign-tree-lv3 is-open' : 'assign-tree-lv3' },
              el('div', {
                class: tri3.allSel ? 'assign-node-head is-checked' : 'assign-node-head',
                onclick: () => {
                  if (open3) treeExpanded.delete(p3);
                  else treeExpanded.add(p3);
                  renderAssignTree();
                },
              },
                tri3.chk,
                el('span', { class: 'assign-node-chevron' }, icon('chevron-right', 14)),
                el('span', { class: 'assign-node-title' }, k3),
                el('span', { class: tri3.selN > 0 ? 'assign-node-count is-picked' : 'assign-node-count' }, countBadgeText(tri3.selN, n3.ids.length)),
                unpaidPillFor(tri3)
              ),
              ...lv4Nodes
            );
          }) : [];

          return el('div', { class: open2 ? 'assign-tree-lv2 is-open' : 'assign-tree-lv2' },
            el('div', {
              class: tri2.allSel ? 'assign-node-head is-checked' : 'assign-node-head',
              onclick: () => {
                if (open2) treeExpanded.delete(p2);
                else treeExpanded.add(p2);
                renderAssignTree();
              },
            },
              tri2.chk,
              el('span', { class: 'assign-node-chevron' }, icon('chevron-right', 14)),
              el('span', { class: 'assign-node-title' }, k2),
              el('span', { class: tri2.selN > 0 ? 'assign-node-count is-picked' : 'assign-node-count' }, countBadgeText(tri2.selN, n2.ids.length)),
              unpaidPillFor(tri2)
            ),
            ...lv3Nodes
          );
        }) : [];

        const lv1Cls = ['assign-tree-lv1'];
        if (open1) lv1Cls.push('is-open');
        if (tri1.allSel) lv1Cls.push('is-checked');
        else if (tri1.partSel) lv1Cls.push('is-partial');

        return el('div', { class: lv1Cls.join(' ') },
          el('div', {
            class: tri1.allSel ? 'assign-node-head is-checked' : 'assign-node-head',
            onclick: () => {
              if (open1) treeExpanded.delete(p1);
              else treeExpanded.add(p1);
              renderAssignTree();
            },
          },
            tri1.chk,
            el('span', { class: 'assign-node-chevron' }, icon('chevron-right', 15)),
            el('span', { class: 'assign-node-title' }, k1),
            el('span', { class: tri1.selN > 0 ? 'assign-node-count is-picked' : 'assign-node-count' }, countBadgeText(tri1.selN, n1.ids.length)),
            unpaidPillFor(tri1)
          ),
          ...lv2Nodes
        );
      });

      const unpaidTotalInScope = isCampusView ? scoped.filter(s => !s.tuition_paid).length : 0;
      const hintText = `层级结构：生源学校 → ${assignLv2Dim === 'room_type' ? '房型档位' : '报考专业'} → 招生主管 → 生源校班级与个人（点左侧复选框全选整组；需撤销重分请切上方「已分配」单个或批量取消${isCampusView ? '；未交清学费学员禁止分配校区' : ''}）`;
      treeBody = el('div', { class: 'assign-tree-hub' },
        el('div', { class: 'muted-sm', style: 'padding:0 2px' },
          `${hintText} · 当前共 ${lv1Nodes.length} 所学校，${scoped.length} 名学员${unpaidTotalInScope > 0 ? `（其中 ${unpaidTotalInScope} 人欠学费不可分校区）` : ''}`
        ),
        ...lv1Nodes
      );
    }

    const hadKwFocus = document.activeElement === treeKwInp;
    const kwStart = hadKwFocus ? treeKwInp.selectionStart : null;
    const kwEnd = hadKwFocus ? treeKwInp.selectionEnd : null;
    assignTreePanel.replaceChildren(controlBar, treeBody);
    if (hadKwFocus) {
      treeKwInp.focus();
      if (kwStart !== null && kwEnd !== null) {
        try { treeKwInp.setSelectionRange(kwStart, kwEnd); } catch {}
      }
    }
  }

  async function loadAssignTreeData(silent = false) {
    const my = ++assignTreeSeq;
    if (!silent) assignTreePanel.replaceChildren(skeletonRows(5));
    try {
      const [j, cpItems, clItems] = await Promise.all([
        api('/api/students?limit=2000&offset=0&sort=id_desc', undefined, 'GET', { silent }),
        getCampusItems(true).catch(() => cachedCampusItems),
        getClassItems(true).catch(() => cachedClassItems),
      ]);
      if (my !== assignTreeSeq) return;
      cachedCampuses = j.campuses || cachedCampuses;
      cachedClasses = j.classes || cachedClasses;
      cachedCampusItems = cpItems || cachedCampusItems;
      cachedClassItems = clItems || cachedClassItems;
      assignTreeAllRows = j.students || [];
      renderAssignTree();
    } catch (e) {
      if (my !== assignTreeSeq) return;
      assignTreePanel.replaceChildren(el('div', { class: 'panel text-danger' }, e.message));
    }
  }

  function renderAssignBar() {
    if (activeView !== 'assign_campus' && activeView !== 'assign_class') {
      assignBarHost.replaceChildren();
      return;
    }
    if (assignDisplayMode === 'tree') {
      assignBarHost.replaceChildren();
      return;
    }
    const cpNames = [...new Set([...cachedCampuses, ...cachedCampusItems.map(x => x.name)])].sort((a, b) => a.localeCompare(b, 'zh-CN'));
    const curCpVal = initCampus || campusSel.value;
    const curClVal = initCls || clsSel.value;
    const backTreeBtn = el('button', {
      type: 'button',
      class: 'qp-btn',
      onclick: async () => {
        assignDisplayMode = 'tree';
        if (activeView === 'assign_class') {
          assignTreeCampusFilter = (curCpVal && curCpVal !== '__none__') ? curCpVal : '';
        }
        renderViewTabs(false);
        await loadAssignTreeData(false);
      },
    }, '切回四级树形');

    if (activeView === 'assign_campus') {
      const targetCpSel = el('select', {
        class: 'select select-sm',
        'aria-label': '选择目标校区',
        onchange: () => { assignTargetCampus = targetCpSel.value; },
      },
        el('option', { value: '' }, '选择目标校区…'),
        ...cpNames.map(c => el('option', { value: c, selected: c === assignTargetCampus }, c))
      );
      const isUnassigned = curCpVal === '__none__';
      assignBarHost.replaceChildren(
        el('div', { class: 'stu-assign-bar' },
          backTreeBtn,
          el('strong', {}, '批量分配校区'),
          el('div', { class: 'row', style: 'gap:4px' },
            el('button', {
              type: 'button',
              class: isUnassigned ? 'qp-btn is-active' : 'qp-btn',
              'data-tone': 'warn',
              onclick: () => { initCampus = ''; campusSel.value = '__none__'; renderAssignBar(); renderPills(); reload(true); },
            }, '未分配校区'),
            el('button', {
              type: 'button',
              class: !isUnassigned ? 'qp-btn is-active' : 'qp-btn',
              onclick: () => { initCampus = ''; campusSel.value = ''; renderAssignBar(); renderPills(); reload(true); },
            }, '全部学员')
          ),
          assignSchoolInp,
          assignMajorInp,
          canEdit ? el('div', { class: 'row', style: 'gap:6px;margin-left:auto;flex-wrap:wrap' },
            selected.size > 0 ? btn(`批量取消分校区（${selected.size}）`, {
              size: 'sm',
              variant: 'destructive-outline',
              iconName: 'rotate-ccw',
              onClick: (e) => confirmCancelCampus([...selected], `所选 ${selected.size} 名学员`, () => { selected.clear(); reload(false); }, e && e.currentTarget),
            }) : null,
            targetCpSel,
            btn(selected.size ? `一键分配校区（已选 ${selected.size} 人）` : '请先勾选学员', {
              size: 'sm',
              variant: 'primary',
              iconName: 'building-2',
              disabled: !selected.size,
              onClick: async (e) => {
                const cpVal = targetCpSel.value.trim();
                if (!cpVal) { toast('请先选择目标校区', 'warn'); targetCpSel.focus(); return; }
                const r = await runAction(e && e.currentTarget, () => batchAssignChunked([...selected], {
                  campus: cpVal,
                }), { okMsg: (res) => `已将 ${res.updated} 名学员分配至「${cpVal}」` });
                if (r === undefined) return;
                invalidateMetaCache('campuses');
                selected.clear();
                reload(false);
              },
            })
          ) : null
        )
      );
      return;
    }

    // activeView === 'assign_class' (list mode)
    const filterCp = curCpVal && curCpVal !== '__none__' ? curCpVal : '';
    const cpFilterSel = el('select', {
      class: 'select select-sm',
      'aria-label': '先选校区筛选',
      onchange: () => {
        initCampus = '';
        campusSel.value = cpFilterSel.value;
        assignTargetClass = '';
        renderAssignBar();
        renderPills();
        reload(true);
      },
    },
      el('option', { value: '' }, '全部校区'),
      ...cpNames.map(c => el('option', { value: c, selected: c === filterCp }, c))
    );
    const allClsChoices = getCampusScopedClasses(filterCp);
    if (assignTargetClass && !allClsChoices.some(cl => cl.name === assignTargetClass)) {
      assignTargetClass = '';
    }
    const targetClSel = el('select', {
      class: 'select select-sm',
      'aria-label': '选择目标班级',
      onchange: () => { assignTargetClass = targetClSel.value; },
    },
      el('option', { value: '' }, allClsChoices.length ? '选择目标班级…' : (filterCp ? `「${filterCp}」暂无班级` : '暂无可选班级')),
      ...allClsChoices.map(cl => el('option', { value: cl.name, selected: cl.name === assignTargetClass },
        (!filterCp && cl.campus_name) ? `${cl.name}（${cl.campus_name}）` : cl.name
      ))
    );
    const isUnassignedCl = curClVal === '__none__';
    assignBarHost.replaceChildren(
      el('div', { class: 'stu-assign-bar' },
        backTreeBtn,
        el('strong', {}, '批量分配班级'),
        cpFilterSel,
        el('div', { class: 'row', style: 'gap:4px' },
          el('button', {
            type: 'button',
            class: isUnassignedCl ? 'qp-btn is-active' : 'qp-btn',
            'data-tone': 'warn',
            onclick: () => { initCls = ''; clsSel.value = '__none__'; renderAssignBar(); renderPills(); reload(true); },
          }, '未分班'),
          el('button', {
            type: 'button',
            class: !isUnassignedCl ? 'qp-btn is-active' : 'qp-btn',
            onclick: () => { initCls = ''; clsSel.value = ''; renderAssignBar(); renderPills(); reload(true); },
          }, '全部学员')
        ),
        assignSchoolInp,
        assignMajorInp,
        canEdit ? el('div', { class: 'row', style: 'gap:6px;margin-left:auto;flex-wrap:wrap' },
          selected.size > 0 ? btn(`批量取消分班（${selected.size}）`, {
            size: 'sm',
            variant: 'destructive-outline',
            iconName: 'rotate-ccw',
            onClick: (e) => confirmCancelClass([...selected], `所选 ${selected.size} 名学员`, () => { selected.clear(); reload(false); }, e && e.currentTarget),
          }) : null,
          targetClSel,
          btn(selected.size ? `一键分配班级（已选 ${selected.size} 人）` : '请先勾选学员', {
            size: 'sm',
            variant: 'primary',
            iconName: 'users',
            disabled: !selected.size,
            onClick: async (e) => {
              const clVal = targetClSel.value.trim();
              if (!clVal) { toast('请先选择目标班级', 'warn'); targetClSel.focus(); return; }
              const clObj = cachedClassItems.find(x => x.name === clVal);
              const payload = { class_name: clVal };
              if (clObj && clObj.campus_name) payload.campus = clObj.campus_name;
              const r = await runAction(e && e.currentTarget, () => batchAssignChunked([...selected], payload), {
                okMsg: (res) => `已将 ${res.updated} 名学员分配至「${clVal}」`,
              });
              if (r === undefined) return;
              invalidateMetaCache('classes');
              invalidateMetaCache('campuses');
              selected.clear();
              reload(false);
            },
          })
        ) : null
      )
    );
  }

  // 报到号管理专版面板（.report-no-panel）
  let rnCampus = hp.get('campus') && hp.get('campus') !== '__none__' ? hp.get('campus') : '';
  let rnClass = hp.get('class_name') && hp.get('class_name') !== '__none__' ? hp.get('class_name') : '';
  let rnStudents = [];
  let rnEdits = new Map();
  let rnConflictNo = '';
  let rnSeq = 0;

  function sortBySignupOrder(list) {
    return [...list].sort((a, b) => {
      const ae = a.signup_at && String(a.signup_at).trim() ? 0 : 1;
      const be = b.signup_at && String(b.signup_at).trim() ? 0 : 1;
      if (ae !== be) return ae - be;
      const sa = String(a.signup_at || '');
      const sb = String(b.signup_at || '');
      if (sa !== sb) return sa.localeCompare(sb);
      return Number(a.id) - Number(b.id);
    });
  }

  function computeRnDupSet() {
    const counts = new Map();
    for (const s of rnStudents) {
      const val = (rnEdits.has(s.id) ? rnEdits.get(s.id) : (s.report_no || '')).trim();
      if (!val) continue;
      counts.set(val, (counts.get(val) || 0) + 1);
    }
    const dups = new Set();
    for (const [k, n] of counts) if (n > 1) dups.add(k);
    return dups;
  }

  function renderReportNoPanel() {
    const cpNames = [...new Set([...cachedCampuses, ...cachedCampusItems.map(x => x.name), ...cachedClassItems.map(x => x.campus_name).filter(Boolean)])]
      .sort((a, b) => a.localeCompare(b, 'zh-CN'));
    const allCls = cachedClassItems.length
      ? cachedClassItems
      : cachedClasses.map(name => ({ name, campus_name: '', class_code: '' }));
    const filteredCls = rnCampus ? allCls.filter(c => String(c.campus_name || '').trim() === rnCampus) : allCls;

    if (rnClass && !filteredCls.some(c => c.name === rnClass)) {
      rnClass = filteredCls[0] ? filteredCls[0].name : '';
    }
    if (!rnClass && filteredCls.length) {
      rnClass = filteredCls[0].name;
    }

    const activeClsObj = allCls.find(c => c.name === rnClass) || null;
    const classCode = (activeClsObj && activeClsObj.class_code) ? String(activeClsObj.class_code).trim() : '';
    const firstSurname = rnStudents.length && String(rnStudents[0].name || '').trim()
      ? Array.from(String(rnStudents[0].name).trim())[0]
      : '张';
    const previewNo = `${classCode}001${firstSurname}`;

    const cpSelRn = el('select', {
      class: 'select select-sm',
      'aria-label': '报到号校区筛选',
      onchange: () => {
        rnCampus = cpSelRn.value;
        rnClass = '';
        rnEdits.clear();
        rnConflictNo = '';
        loadReportNoClass(false);
      },
    },
      el('option', { value: '' }, '全部校区'),
      ...cpNames.map(c => el('option', { value: c, selected: c === rnCampus }, c))
    );
    const clSelRn = el('select', {
      class: 'select select-sm',
      'aria-label': '选择班级管理报到号',
      onchange: () => {
        rnClass = clSelRn.value;
        rnEdits.clear();
        rnConflictNo = '';
        loadReportNoClass(false);
      },
    },
      ...(filteredCls.length
        ? filteredCls.map(c => el('option', { value: c.name, selected: c.name === rnClass },
            `${c.name}${c.class_code ? ` [${c.class_code}]` : ''}${c.campus_name ? ` · ${c.campus_name}` : ''}`
          ))
        : [el('option', { value: '' }, '暂无班级')])
    );

    const dupSet = computeRnDupSet();
    const totalN = rnStudents.length;
    const assignedN = rnStudents.filter(s => String(rnEdits.has(s.id) ? rnEdits.get(s.id) : (s.report_no || '')).trim()).length;
    const emptyN = totalN - assignedN;
    const dirtyItems = [];
    for (const s of rnStudents) {
      if (!rnEdits.has(s.id)) continue;
      const nextVal = String(rnEdits.get(s.id) || '').trim();
      const origVal = String(s.report_no || '').trim();
      if (nextVal !== origVal) dirtyItems.push({ id: s.id, report_no: nextVal });
    }

    const saveManualBtn = btn(dirtyItems.length ? `保存手动修改（${dirtyItems.length}）` : '保存手动修改', {
      size: 'sm', variant: 'primary', iconName: 'check',
      disabled: dirtyItems.length === 0 || dupSet.size > 0,
      onClick: async (e) => {
        const curDirty = [];
        for (const s of rnStudents) {
          if (!rnEdits.has(s.id)) continue;
          const nv = String(rnEdits.get(s.id) || '').trim();
          if (nv !== String(s.report_no || '').trim()) curDirty.push({ id: s.id, report_no: nv });
        }
        const curDups = computeRnDupSet();
        if (curDups.size > 0) {
          toast(`存在重复报到号：${[...curDups].join('、')}`, 'warn');
          return;
        }
        if (!curDirty.length) return;
        const target = e && e.currentTarget;
        if (target) target.disabled = true;
        rnConflictNo = '';
        try {
          const r = await api('/api/students/report-no/batch', {
            mode: 'manual',
            items: curDirty,
          });
          toast(`已保存 ${r.updated} 条报到号修改`, 'ok');
          rnEdits.clear();
          loadReportNoClass(true);
        } catch (err) {
          if (err && (err.code === 'DUPLICATE_REPORT_NO' || err.status === 409)) {
            const mDup = String(err.message || '').match(/报到号重复[：:]\s*([^\s（(]+)/);
            rnConflictNo = mDup ? mDup[1] : '';
            renderReportNoPanel();
          }
          toast((err && err.message) || '保存失败', 'err');
        } finally {
          if (target) target.disabled = false;
        }
      },
    });

    const syncSaveBtnLive = () => {
      let dirtyCnt = 0;
      for (const s of rnStudents) {
        if (!rnEdits.has(s.id)) continue;
        if (String(rnEdits.get(s.id) || '').trim() !== String(s.report_no || '').trim()) dirtyCnt += 1;
      }
      const nextDups = computeRnDupSet();
      saveManualBtn.disabled = dirtyCnt === 0 || nextDups.size > 0;
      const span = saveManualBtn.querySelector('span');
      const nextText = dirtyCnt ? `保存手动修改（${dirtyCnt}）` : '保存手动修改';
      if (span) span.textContent = nextText;
      else saveManualBtn.textContent = nextText;
    };

    const topControls = el('div', { class: 'row-between', style: 'flex-wrap:wrap;gap:10px' },
      el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;align-items:center' },
        el('strong', {}, '报到号编排'),
        cpSelRn,
        clSelRn,
        btn('刷新', { size: 'sm', variant: 'outline', iconName: 'refresh', onClick: () => loadReportNoClass(false) }),
        btn('班级编号设置', { size: 'sm', variant: 'ghost', iconName: 'settings', onClick: () => navigate('#class-hub', { tab: 'classes' }) })
      ),
      canEdit && rnClass ? el('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap' },
        btn('自动补齐空报到号', {
          size: 'sm', variant: 'outline', iconName: 'sparkles',
          disabled: emptyN === 0,
          onClick: async (e) => {
            const r = await runAction(e && e.currentTarget, () => api('/api/students/report-no/batch', {
              mode: 'fill_empty',
              class_name: rnClass,
              ...(rnCampus ? { campus: rnCampus } : {}),
            }), {
              okMsg: (res) => `已补齐 ${res.updated} 人报到号（已有跳过 ${res.skipped_existing || 0} 人）`,
            });
            if (r === undefined) return;
            rnEdits.clear();
            rnConflictNo = '';
            loadReportNoClass(true);
          },
        }),
        btn('按报名顺序重排全班报到号', {
          size: 'sm', variant: 'outline', iconName: 'refresh',
          disabled: totalN === 0,
          onClick: async (e) => {
            const target = e && e.currentTarget;
            const ok = await askConfirm(
              `重排「${rnClass}」全班报到号？`,
              `将按报名时间顺位重新覆盖该班全部 ${totalN} 名在读学员的报到号（规则：${classCode ? `前缀「${classCode}」+` : '无前缀 '}3位序号+姓氏，如 ${previewNo}）。已有报到号将被覆写，确认继续？`,
              { danger: true, ok: '确认整班重排' }
            );
            if (!ok) return;
            const r = await runAction(target, () => api('/api/students/report-no/batch', {
              mode: 'resequence',
              class_name: rnClass,
            }), {
              okMsg: (res) => `已按报名顺序重排 ${res.updated} 名学员报到号`,
            });
            if (r === undefined) return;
            rnEdits.clear();
            rnConflictNo = '';
            loadReportNoClass(true);
          },
        }),
        dirtyItems.length ? btn('还原修改', {
          size: 'sm', variant: 'ghost',
          onClick: () => { rnEdits.clear(); rnConflictNo = ''; renderReportNoPanel(); },
        }) : null,
        saveManualBtn
      ) : null
    );

    const metaStrip = rnClass ? el('div', { class: 'stu-assign-bar', style: 'margin-bottom:0' },
      el('span', {}, '班级编号：', el('strong', { class: 'num' }, classCode || '未设置')),
      el('span', { class: 'muted-sm' }, `规则预览：${previewNo}`),
      pill(`在读 ${totalN} 人`, 'neutral'),
      pill(`已编 ${assignedN} 人`, 'ok'),
      pill(`空号 ${emptyN} 人`, emptyN > 0 ? 'warn' : 'neutral'),
      dupSet.size > 0 ? pill(`班内重号预警：${[...dupSet].join('、')}`, 'danger') : null,
      rnConflictNo ? pill(`跨班冲突：${rnConflictNo}`, 'danger') : null
    ) : null;

    let bodyNode;
    if (!filteredCls.length) {
      bodyNode = emptyState('users', '暂无可编排报到号的班级', '请先前往「班级管理」创建班级并配置班级编号，再为在读学员编排报到号');
    } else if (!rnStudents.length) {
      bodyNode = emptyState('users', `「${rnClass}」暂无在读学员`, '可先在「分配班级」视图将学员划入本班');
    } else {
      const tbl = el('table', { class: 'tbl' },
        el('thead', {}, el('tr', {},
          el('th', { style: 'width:54px' }, '顺位'),
          el('th', {}, '姓名'),
          el('th', {}, '性别'),
          el('th', {}, '报名时间'),
          el('th', {}, '状态'),
          el('th', {}, '当前已存报到号'),
          el('th', {}, '报到号编辑')
        )),
        el('tbody', {}, rnStudents.map((s, idx) => {
          const orig = String(s.report_no || '').trim();
          const cur = rnEdits.has(s.id) ? String(rnEdits.get(s.id)) : orig;
          const trimmed = cur.trim();
          const isDirty = trimmed !== orig;
          const isDup = Boolean(trimmed && dupSet.has(trimmed));
          const isErr = Boolean(trimmed && rnConflictNo && trimmed === rnConflictNo);
          const clsList = ['report-no-input'];
          if (isErr) clsList.push('is-err');
          else if (isDup) clsList.push('is-dup');
          else if (isDirty) clsList.push('is-dirty');

          const inp = el('input', {
            type: 'text',
            class: clsList.join(' '),
            value: cur,
            maxlength: 40,
            disabled: !canEdit,
            placeholder: `${classCode}${String(idx + 1).padStart(3, '0')}${Array.from(String(s.name || '').trim())[0] || ''}`,
            'aria-label': `${s.name}报到号`,
            oninput: () => {
              rnEdits.set(s.id, inp.value);
              if (rnConflictNo && inp.value.trim() !== rnConflictNo) rnConflictNo = '';
              // 轻量局部刷新状态类与按钮，避免重建 DOM 丢焦点
              const nextTrim = inp.value.trim();
              const nextDupSet = computeRnDupSet();
              const nowDup = Boolean(nextTrim && nextDupSet.has(nextTrim));
              const nowDirty = nextTrim !== orig;
              inp.className = ['report-no-input', nowDup ? 'is-dup' : (nowDirty ? 'is-dirty' : '')].filter(Boolean).join(' ');
              syncSaveBtnLive();
            },
            onchange: () => { renderReportNoPanel(); },
          });

          return el('tr', {},
            el('td', { class: 'num muted' }, String(idx + 1)),
            el('td', {}, el('button', { type: 'button', class: 'link-btn', onclick: () => openStu(s.id) }, s.name)),
            el('td', {}, s.sex || '—'),
            el('td', { class: 'num muted nowrap' }, fmtDT(s.signup_at) || '—'),
            el('td', { class: 'nowrap' }, pill(s.status, statusTone(s.status))),
            el('td', { class: 'num muted nowrap' }, orig || el('span', { class: 'muted' }, '未编')),
            el('td', {},
              el('div', { class: 'row', style: 'gap:6px;align-items:center' },
                inp,
                isErr ? el('span', { class: 'text-danger fs-xs' }, '跨班重号') : (isDup ? el('span', { class: 'text-danger fs-xs' }, '班内重号') : null)
              )
            )
          );
        }))
      );
      bodyNode = el('div', { class: 'table-wrap is-sticky' }, tbl);
    }

    reportNoPanel.replaceChildren(...[topControls, metaStrip, bodyNode].filter(Boolean));
  }

  async function loadReportNoClass(silent = false, reuseMeta = false) {
    const my = ++rnSeq;
    if (!silent) reportNoPanel.replaceChildren(skeletonRows(5));
    if (!reuseMeta) {
      const [cpItems, clItems] = await Promise.all([
        getCampusItems(true).catch(() => cachedCampusItems),
        getClassItems(true).catch(() => cachedClassItems),
      ]);
      if (my !== rnSeq) return;
      cachedCampusItems = cpItems || [];
      cachedClassItems = clItems || [];
    }
    const allCls = cachedClassItems.length
      ? cachedClassItems
      : cachedClasses.map(name => ({ name, campus_name: '', class_code: '' }));
    const filteredCls = rnCampus ? allCls.filter(c => String(c.campus_name || '').trim() === rnCampus) : allCls;
    if (!rnClass || !filteredCls.some(c => c.name === rnClass)) {
      rnClass = filteredCls[0] ? filteredCls[0].name : '';
    }
    if (!rnClass) {
      rnStudents = [];
      renderReportNoPanel();
      return;
    }
    try {
      const qs = new URLSearchParams({ class_name: rnClass, limit: '500', offset: '0' });
      if (rnCampus) qs.set('campus', rnCampus);
      const j = await api('/api/students?' + qs.toString(), undefined, 'GET', { silent });
      if (my !== rnSeq) return;
      cachedCampuses = j.campuses || cachedCampuses;
      cachedClasses = j.classes || cachedClasses;
      rnStudents = sortBySignupOrder((j.students || []).filter(s => s.status !== '已离校'));
      renderReportNoPanel();
    } catch (e) {
      if (my !== rnSeq) return;
      reportNoPanel.replaceChildren(el('div', { class: 'text-danger' }, e.message));
    }
  }

  function renderViewTabs(pushUrl = false) {
    const tabs = [
      { key: 'all', label: '学员导入' },
      { key: 'assign_campus', label: '分配校区' },
      { key: 'assign_class', label: '分配班级' },
      { key: 'report_no', label: '报到号管理' },
    ];
    viewTabsHost.replaceChildren(...tabs.map(t => el('button', {
      type: 'button',
      role: 'tab',
      'aria-selected': activeView === t.key ? 'true' : 'false',
      class: activeView === t.key ? 'is-active' : '',
      onclick: async () => {
        if (activeView === t.key) return;
        activeView = t.key;
        selected.clear();
        treeSelected.clear();
        if (activeView === 'assign_campus') {
          assignDisplayMode = 'tree';
          assignTreeScope = 'unassigned';
          initCampus = '';
          campusSel.value = '__none__';
          initCls = '';
          clsSel.value = '';
        } else if (activeView === 'assign_class') {
          assignDisplayMode = 'tree';
          assignTreeScope = 'unassigned';
          if (campusSel.value === '__none__') campusSel.value = '';
          initCls = '';
          clsSel.value = '__none__';
        } else if (activeView === 'all') {
          if (campusSel.value === '__none__') campusSel.value = '';
          if (clsSel.value === '__none__') clsSel.value = '';
        }
        renderViewTabs(true);
        if (activeView === 'report_no') {
          await loadReportNoClass(false);
        } else if (isAssignTreeActive()) {
          await loadAssignTreeData(false);
        } else {
          renderAssignBar();
          await reload(true);
        }
      },
    }, t.label)));

    const showTree = isAssignTreeActive();
    assignTreePanel.hidden = !showTree;
    rosterPanel.hidden = activeView === 'report_no' || showTree;
    reportNoPanel.hidden = activeView !== 'report_no';

    if (pushUrl) {
      const next = new URLSearchParams(getHashParams());
      if (activeView === 'all') next.delete('view');
      else next.set('view', activeView);
      next.delete('open_fields');
      const qs = next.toString();
      history.replaceState(null, '', qs ? `#students?${qs}` : '#students');
      if (typeof state.syncNavHighlight === 'function') state.syncNavHighlight();
    }
  }

  function openStu(id) {
    if (state.openStudentDrawer) {
      state.openStudentDrawer(id, {
        listIds: isAssignTreeActive() ? assignTreeAllRows.map(x => x.id) : currentRows.map(x => x.id),
        onChanged: () => {
          if (isAssignTreeActive()) loadAssignTreeData(true);
          else if (activeView === 'report_no') loadReportNoClass(true);
          else reload(false, true);
        },
      });
    }
  }

  function renderCurrent() {
    const rows = currentRows;
    if (!rows.length) {
      listWrap.replaceChildren(emptyState('users', '没有符合条件的学生', '可清空筛选条件，或在上方新增/导入学生'));
      updateBulkBar();
      return;
    }
    const activeCols = getColumnDefs().filter(c => visibleCols.has(c.key));
    const headChk = canEdit ? el('input', {
      type: 'checkbox', class: 'dt-chk', 'aria-label': '全选当前页',
      checked: rows.every(r => selected.has(r.id)),
      onchange: () => {
        if (headChk.checked) rows.forEach(r => selected.add(r.id));
        else rows.forEach(r => selected.delete(r.id));
        renderCurrent();
      },
    }) : null;
    if (headChk) {
      const hit = rows.filter(r => selected.has(r.id)).length;
      headChk.indeterminate = hit > 0 && hit < rows.length;
    }
    const showAssignRowOp = canEdit && (activeView === 'assign_campus' || activeView === 'assign_class');
    const tbl = el('table', { class: 'tbl' },
      el('thead', {}, el('tr', {},
        canEdit ? el('th', { class: 'dt-col-chk' }, headChk) : null,
        el('th', {}, '姓名'),
        ...activeCols.map(c => el('th', {}, c.label)),
        showAssignRowOp ? el('th', { class: 'nowrap' }, '撤销重分') : null
      )),
      el('tbody', {}, rows.map(s => {
        const isSel = selected.has(s.id);
        const subMeta = [s.course_type, s.school].filter(Boolean).join(' · ');
        const isCpMode = activeView === 'assign_campus';
        const canCancelRow = isCpMode ? Boolean(s.campus) : Boolean(s.class_name);
        return el('tr', {
          class: isSel ? 'is-sel is-click' : 'is-click',
          onclick: (e) => { if (!e.target.closest('button,input,a')) openStu(s.id); },
        },
          canEdit ? el('td', { class: 'dt-col-chk' }, el('input', {
            type: 'checkbox', class: 'dt-chk', checked: isSel, 'aria-label': `选择 ${s.name}`,
            onchange: (e) => { if (e.target.checked) selected.add(s.id); else selected.delete(s.id); renderCurrent(); },
          })) : null,
          el('td', {},
            el('div', {},
              el('button', { type: 'button', class: 'link-btn', onclick: () => openStu(s.id) }, s.name),
              s.water_card_no ? el('span', { class: 'wc-badge is-issued num', style: 'margin-left:6px' }, `校园卡 ${s.water_card_no}`) : null,
              subMeta ? el('div', { class: 'muted fs-xs' }, subMeta) : null
            )
          ),
          ...activeCols.map(c => c.render(s)),
          showAssignRowOp ? el('td', { class: 'nowrap' }, canCancelRow ? btn(isCpMode ? '取消校区' : '取消分班', {
            size: 'sm',
            variant: 'destructive-outline',
            onClick: (e) => {
              const onAfter = () => { selected.delete(s.id); reload(false); };
              if (isCpMode) confirmCancelCampus([s.id], `「${s.name}」（现属 ${s.campus}${s.class_name ? ` / ${s.class_name}` : ''}）`, onAfter, e && e.currentTarget, { single: true });
              else confirmCancelClass([s.id], `「${s.name}」（现属 ${s.class_name}）`, onAfter, e && e.currentTarget, { single: true });
            },
          }) : el('span', { class: 'muted fs-xs' }, '未分配')) : null
        );
      }))
    );
    const cards = el('div', { class: 'dt-mobile' }, ...rows.map(s => el('article', { class: 'm-card', onclick: () => openStu(s.id) },
      el('div', { class: 'm-card-head' }, el('span', {}, s.name, el('span', { class: 'muted', style: 'margin-left:6px;font-weight:400' }, `${s.sex} · ${s.campus || '未分校区'} · ${s.class_name || '未分班'}`)), pill(s.status, statusTone(s.status))),
      el('div', { class: 'm-card-grid' },
        el('div', { class: 'm-card-kv' }, el('span', { class: 'm-card-k' }, '手机'), el('span', { class: 'num' }, s.phone || '未填')),
        el('div', { class: 'm-card-kv' }, el('span', { class: 'm-card-k' }, canSeeFee ? '缴费 / 宿舍·座位' : '宿舍·座位'), el('span', {}, canSeeFee ? `${s.fee_ok ? '已齐' : `${s.req_paid || 0}/4`} · ${dormCellLabel(s)}` : dormCellLabel(s))),
        s.lodging || s.room_type ? el('div', { class: 'm-card-kv' }, el('span', { class: 'm-card-k' }, '住宿 / 房型'), el('span', {}, [s.lodging, s.room_type].filter(Boolean).join(' · '))) : null,
        s.water_card_no ? el('div', { class: 'm-card-kv' }, el('span', { class: 'm-card-k' }, '校园卡'), el('span', { class: 'wc-badge is-issued num' }, `校园卡 ${s.water_card_no}`)) : null
      )
    )));
    listWrap.replaceChildren(el('div', { class: 'table-wrap dt-desktop is-sticky' }, tbl), cards);
    updateBulkBar();
    renderAssignBar();
  }

  async function reload(resetPage = false, silent = false) {
    if (resetPage) {
      offset = 0;
      selected.clear();
    }
    const my = ++seq;
    const cpParam = initCampus || campusSel.value;
    const clParam = initCls || clsSel.value;
    setHashParams({
      view: activeView === 'all' ? '' : activeView,
      status: statusFilter, q: qInput.value.trim(), sex: sexSel.value,
      campus: cpParam, class_name: clParam, dorm: dormSel.value, fee: feeSel.value,
      sort: sortSel.value === 'id_desc' ? '' : sortSel.value, offset: offset || '',
    });
    if (!silent) listWrap.replaceChildren(skeletonRows(5));
    try {
      const [j, cpItems, clItems] = await Promise.all([
        api('/api/students?' + buildQs().toString(), undefined, 'GET', { silent }),
        getCampusItems().catch(() => cachedCampusItems),
        getClassItems().catch(() => cachedClassItems),
      ]);
      if (my !== seq) return;
      cachedCampusItems = Array.isArray(cpItems) ? cpItems : cachedCampusItems;
      cachedClassItems = Array.isArray(clItems) ? clItems : cachedClassItems;
      cachedCampuses = [...new Set([...(j.campuses || []), ...cachedCampusItems.map(x => x.name).filter(Boolean)])]
        .sort((a, b) => a.localeCompare(b, 'zh-CN'));
      cachedClasses = [...new Set([...(j.classes || []), ...cachedClassItems.map(x => x.name).filter(Boolean)])]
        .sort((a, b) => a.localeCompare(b, 'zh-CN'));
      fillSelect(campusSel, '全部校区', cachedCampuses, [['__none__', '未分校区']]);
      if (initCampus) { campusSel.value = initCampus; initCampus = ''; }
      const activeCpFilter = campusSel.value && campusSel.value !== '__none__' ? campusSel.value : '';
      const scopedClsNames = activeCpFilter ? getCampusScopedClasses(activeCpFilter).map(x => x.name) : cachedClasses;
      fillSelect(clsSel, '全部班级', scopedClsNames, [['__none__', '未分班']]);
      if (initCls) { clsSel.value = initCls; initCls = ''; }
      if (activeCpFilter && clsSel.value && clsSel.value !== '__none__' && !scopedClsNames.includes(clsSel.value)) {
        clsSel.value = '';
      }
      renderPills();
      currentRows = j.students || [];
      const total = j.total ?? currentRows.length;
      countMeta.textContent = `共 ${total} 人`;
      renderCurrent();
      const pageNo = Math.floor(offset / PAGE_SIZE) + 1;
      const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
      pager.replaceChildren(...[
        el('span', { class: 'muted num' }, `共 ${total} 人 · 第 ${pageNo} / ${pageCount} 页`),
        pageCount > 1 ? el('div', { class: 'row', style: 'gap:6px' },
          btn('上一页', { size: 'sm', variant: 'outline', disabled: offset <= 0, onClick: () => { offset = Math.max(0, offset - PAGE_SIZE); reload(); } }),
          btn('下一页', { size: 'sm', variant: 'outline', disabled: offset + PAGE_SIZE >= total, onClick: () => { offset += PAGE_SIZE; reload(); } })
        ) : null,
      ].filter(Boolean));
    } catch (e) {
      if (my !== seq) return;
      listWrap.replaceChildren(el('div', { class: 'text-danger' }, e.message));
    }
  }

  qInput.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => reload(true), 220); });
  assignSchoolInp.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => reload(true), 220); });
  assignMajorInp.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => reload(true), 220); });
  campusSel.addEventListener('change', () => {
    const activeCp = campusSel.value && campusSel.value !== '__none__' ? campusSel.value : '';
    const scopedClsNames = activeCp ? getCampusScopedClasses(activeCp).map(x => x.name) : cachedClasses;
    if (activeCp && clsSel.value && clsSel.value !== '__none__' && !scopedClsNames.includes(clsSel.value)) {
      clsSel.value = '';
    }
    fillSelect(clsSel, '全部班级', scopedClsNames, [['__none__', '未分班']]);
    renderPills();
    renderAssignBar();
    reload(true);
  });
  [sexSel, clsSel, dormSel, feeSel, sortSel].forEach(s => s.addEventListener('change', () => { renderPills(); renderAssignBar(); reload(true); }));

  const unsub = onDataChange(['students', 'fees', 'dorms', 'leaves', 'settings'], async (ev) => {
    if (ev && ev.kind === 'settings') {
      await loadStudentFields(true);
      renderColPicker();
      renderCurrent();
      return;
    }
    if (activeView === 'report_no') {
      if (rnEdits.size === 0) loadReportNoClass(true);
      return;
    }
    if (isAssignTreeActive()) {
      loadAssignTreeData(true);
      return;
    }
    reload(false, true);
  });
  state.cleanup = () => {
    clearTimeout(timer);
    clearTimeout(treeKwTimer);
    unsub();
    document.removeEventListener('click', onDocClick);
    document.removeEventListener('keydown', onDocKey);
  };

  const right = [
    has('student.import') ? btn('批量导入 Excel', { variant: 'primary', iconName: 'upload', onClick: () => navigate('#import') }) : null,
    canCreate ? btn('+ 新增单个学员', { variant: 'outline', iconName: 'user-plus', onClick: openAddStudent }) : null,
    canCfgFields ? btn('字段设置', { variant: 'outline', iconName: 'sliders', onClick: openFieldSettingsDialog }) : null,
    canExport ? btn('导出报到离校总表 (.xlsx)', {
      variant: 'outline', iconName: 'file-spreadsheet',
      onClick: () => downloadFile('/api/export/camp-roster?' + buildQs({ format: 'xlsx' }).toString(), '集训营报到及离校总表.xlsx').catch(e => toast(e.message, 'err')),
    }) : null,
    canExport ? btn('导出 Excel', {
      variant: 'outline', iconName: 'download',
      onClick: () => downloadFile('/api/students?' + buildQs({ format: 'xlsx' }).toString(), '学生名单.xlsx').catch(e => toast(e.message, 'err')),
    }) : null,
  ].filter(Boolean);

  renderPills();
  rosterPanel.append(
    assignBarHost,
    qpHost,
    el('div', { class: 'filter-bar' },
      qInput, sexSel, campusSel, clsSel, dormSel, canSeeFee ? feeSel : null, sortSel,
      canEdit ? btn('批量分校区/班', {
        variant: 'outline', size: 'sm', iconName: 'building-2',
        onClick: () => {
          if (selected.size > 0) openBatchAssign('both');
          else toast('请先勾选学员，或切换上方「分配校区 / 分配班级」视图集中划拨', 'info', { duration: 3600 });
        },
      }) : null,
      btn('重置', { variant: 'ghost', size: 'sm', className: 'btn-reset', onClick: () => { qInput.value = ''; assignSchoolInp.value = ''; assignMajorInp.value = ''; statusFilter = ''; sexSel.value = ''; campusSel.value = ''; clsSel.value = ''; dormSel.value = ''; feeSel.value = ''; sortSel.value = 'id_desc'; renderPills(); renderAssignBar(); reload(true); } }),
      colPickerWrap,
      densityButton(),
      countMeta
    ),
    listWrap,
    pager,
    bulkBar
  );

  m.append(
    pageHeader('学员管理', '四步工作流：学员导入建档 → 四级树形分配校区 → 四级树形分配班级 → 报到号编排；点击任意行滑出 360° 档案抽屉', right),
    viewTabsHost,
    assignTreePanel,
    rosterPanel,
    reportNoPanel
  );

  // 首帧立即渲染 4-Tab 工作流导航并切换显隐，避免直达 #students?view=report_no 闪出空白空壳
  renderViewTabs(false);
  if (activeView === 'report_no') reportNoPanel.replaceChildren(skeletonRows(5));
  else if (isAssignTreeActive()) assignTreePanel.replaceChildren(skeletonRows(5));
  else listWrap.replaceChildren(skeletonRows(5));

  await Promise.all([
    loadStudentFields(true),
    getCampusItems(true).then(x => { cachedCampusItems = x || []; }).catch(() => {}),
    getClassItems(true).then(x => { cachedClassItems = x || []; }).catch(() => {}),
  ]);
  renderColPicker();
  if (activeView === 'report_no') {
    await loadReportNoClass(false, true);
  } else if (isAssignTreeActive()) {
    await loadAssignTreeData(false);
  } else {
    renderAssignBar();
    await reload(false);
  }
  if (openSid) openStu(openSid);
  if (openFieldsParam && canCfgFields) openFieldSettingsDialog();
}
