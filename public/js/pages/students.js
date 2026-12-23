// 学生管理：多词搜索 + 排序 + 校区/班级筛选 + 勾选批量分校区/分班 + 单个新增 + 右侧 360° 抽屉 + 导出
import {
  api, state, has, fmtDT, statusTone, downloadFile,
  getHashParams, setHashParams, onDataChange, navigate,
  safeSessionGet, safeSessionRemove, invalidateMetaCache,
  getCampusItems, getClassItems,
} from '../api.js';
import {
  el, btn, pill, pageHeader, emptyState, skeletonRows, openDialog, toast,
  STUDENT_STATUSES, fillSelect, quickPillsBar, classCombo, idcardStatusHint, runAction,
} from '../ui.js';
import { densityButton } from '../table.js';

const PAGE_SIZE = 50;

function stuOp(s) {
  if (s.checkin_at) return s.checkin_by_name || s.checkin_by || s.created_by_name || '—';
  const c = s.created_by_name || s.created_by || '';
  return c ? `${c}（导入）` : '—';
}

export async function students(m) {
  const hp = getHashParams();
  const initStatus = hp.get('status') || safeSessionGet('stu_filter_status', '') || '';
  safeSessionRemove('stu_filter_status');
  const openSid = Number(hp.get('sid') || safeSessionGet('open_student_id', '') || 0);
  safeSessionRemove('open_student_id');

  const qInput = el('input', { type: 'search', value: hp.get('q') || '', class: 'input input-sm filter-kw', placeholder: '支持空格多词：姓名 / 报到号 / 水卡号 / 院校 / 手机 / 身份证 / 专业 / 校区 / 班级…', 'aria-label': '搜索学生' });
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
  let initCampus = hp.get('campus') || '';
  let initCls = hp.get('class_name') || '';
  let offset = Math.max(0, Number(hp.get('offset')) || 0);
  let seq = 0;
  let timer = null;
  let currentRows = [];
  let cachedCampuses = [];
  let cachedClasses = [];
  let cachedCampusItems = [];
  let cachedClassItems = [];
  const selected = new Set();

  const qpHost = el('div');
  const countMeta = el('span', { class: 'filter-meta num' }, '');
  const listWrap = el('div');
  const pager = el('div', { class: 'dt-pager' });
  const bulkBar = el('div', { class: 'bulk-bar', hidden: true });
  const canEdit = has('student.edit');
  const canCreate = has('student.create');
  const canExport = has('report.export');
  const canSeeFee = has(['fee.record', 'fee.edit', 'fee.override', 'deposit.refund', 'depart.process', 'report.view']);

  const HEALTH_OPTIONS = ['良好', '过敏史', '慢性病', '需重点关注'];

  function dormCellLabel(s) {
    const dormPart = s.dorm_label
      ? `${s.dorm_label}${s.dorm_bed_name || (Number(s.dorm_bed_no) > 0 ? `${s.dorm_bed_no}号床` : '') ? ` · ${s.dorm_bed_name || `${s.dorm_bed_no}号床`}` : ''}`
      : '未分配';
    const seatPart = s.seat_no ? `${s.classroom_name ? `${s.classroom_name} ` : ''}${s.seat_no}座` : '';
    return seatPart ? `${dormPart} / ${seatPart}` : dormPart;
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

  async function openAddStudent() {
    const [cpItems, clItems] = await Promise.all([
      getCampusItems().catch(() => cachedCampusItems),
      getClassItems().catch(() => cachedClassItems),
    ]);
    cachedCampusItems = cpItems || [];
    cachedClassItems = clItems || [];
    const cpNames = [...new Set([...cachedCampuses, ...cachedCampusItems.map(x => x.name)])].sort((a, b) => a.localeCompare(b, 'zh-CN'));
    const clNames = [...new Set([...cachedClasses, ...cachedClassItems.map(x => x.name)])].sort((a, b) => a.localeCompare(b, 'zh-CN'));

    const idInp = el('input', { class: 'input num', placeholder: '可选：18 位身份证号（无身份证时需填性别+手机号）', maxlength: 18 });
    const idHint = el('div', { class: 'idcard-hint', 'aria-live': 'polite' }, '留空可先凭「姓名 + 性别 + 11位手机号」预建档');
    const sexSelNew = el('select', { class: 'select', 'aria-label': '性别' },
      el('option', { value: '' }, '请选择性别（无身份证必填）'),
      el('option', { value: '男' }, '男'),
      el('option', { value: '女' }, '女')
    );
    let sexTouched = false;
    sexSelNew.addEventListener('change', () => { sexTouched = true; });
    const syncIdHint = () => {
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
    };
    idInp.addEventListener('input', syncIdHint);

    const nmInp = el('input', { class: 'input', placeholder: '真实姓名（必填）' });
    const phInp = el('input', { class: 'input num', placeholder: '11 位手机号（无身份证时必填）' });
    const repNoInp = el('input', { class: 'input num', placeholder: '报到号（可选）' });
    const cTypeInp = el('input', { class: 'input', placeholder: '课型（可选，如全程班/冲刺班）' });
    const ethInp = el('input', { class: 'input', placeholder: '民族（可选，如汉族）' });
    const schInp = el('input', { class: 'input', placeholder: '学校（可选）' });
    const grdInp = el('input', { class: 'input', placeholder: '年级（可选，如2026届）' });
    const c2nInp = el('input', { class: 'input', placeholder: '家长/备用联系人姓名（可选）' });
    const c2pInp = el('input', { class: 'input num', placeholder: '备用联系电话（可选）' });
    const majInp = el('input', { class: 'input', placeholder: '报考专业（可选）' });
    const hlthInp = el('input', { class: 'input', placeholder: '健康状况（如良好 / 过敏史 / 慢性病）' });
    const reqsInp = el('input', { class: 'input', placeholder: '学生诉求（可选）' });
    const signupInp = el('input', { class: 'input num', type: 'datetime-local' });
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
    const healthChips = el('div', { class: 'row gap-1 mt-1', style: 'flex-wrap:wrap' },
      ...HEALTH_OPTIONS.map(opt => el('button', {
        type: 'button', class: 'qp-btn',
        onclick: () => { hlthInp.value = opt; },
      }, opt))
    );
    const ckChk = el('input', { type: 'checkbox' });
    openDialog({
      title: '新增单个学生',
      description: '填写身份证号将自动推导性别；无身份证号时请填 11 位手机号并选择性别预建档',
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'grid-2', style: 'gap:10px' },
          el('div', { class: 'field' }, el('label', {}, '身份证号（可选）'), idInp, idHint),
          el('div', { class: 'field' }, el('label', {}, '性别（无身份证必填）'), sexSelNew)
        ),
        el('div', { class: 'grid-2', style: 'gap:10px' },
          el('div', { class: 'field' }, el('label', {}, '真实姓名（必填）'), nmInp),
          el('div', { class: 'field' }, el('label', {}, '手机号'), phInp)
        ),
        el('div', { class: 'grid-2', style: 'gap:10px' },
          el('div', { class: 'field' }, el('label', {}, '报到号'), repNoInp),
          el('div', { class: 'field' }, el('label', {}, '课型'), cTypeInp)
        ),
        el('div', { class: 'grid-2', style: 'gap:10px' },
          el('div', { class: 'field' }, el('label', {}, '民族'), ethInp),
          el('div', { class: 'field' }, el('label', {}, '学校'), schInp)
        ),
        el('div', { class: 'grid-2', style: 'gap:10px' },
          el('div', { class: 'field' }, el('label', {}, '年级'), grdInp),
          el('div', { class: 'field' }, el('label', {}, '报考专业'), majInp)
        ),
        el('div', { class: 'grid-2', style: 'gap:10px' },
          el('div', { class: 'field' }, el('label', {}, '第二联系人姓名'), c2nInp),
          el('div', { class: 'field' }, el('label', {}, '第二联系人电话'), c2pInp)
        ),
        el('div', { class: 'grid-2', style: 'gap:10px' },
          el('div', { class: 'field' }, el('label', {}, '校区'), cp),
          el('div', { class: 'field' }, el('label', {}, '班级'), cl)
        ),
        linkHint,
        el('div', { class: 'field' }, el('label', {}, '报名时间'), signupInp),
        el('div', { class: 'field' }, el('label', {}, '健康状况'), hlthInp, healthChips),
        el('div', { class: 'field' }, el('label', {}, '学生诉求'), reqsInp),
        el('label', { class: 'check-label' }, ckChk, '同时标记为「报到中」（需填手机号）')
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '确认添加', variant: 'primary',
          onClick: async ({ event }) => {
            const ic = idInp.value.trim().toUpperCase();
            const phoneVal = phInp.value.trim();
            const sexVal = sexSelNew.value;
            if (!nmInp.value.trim()) { toast('请填写学生姓名', 'warn'); nmInp.focus(); return false; }
            if (!ic && (!/^1[3-9]\d{9}$/.test(phoneVal) || !sexVal)) {
              toast('无身份证号时请填写 11 位手机号并选择性别', 'warn');
              return false;
            }
            const signupVal = signupInp.value.trim() ? signupInp.value.trim().replace('T', ' ').slice(0, 19) : '';
            const r = await runAction(event && event.currentTarget, () => api('/api/student/add', {
              idcard: ic, sex: sexVal, name: nmInp.value.trim(),
              phone: phoneVal,
              report_no: repNoInp.value.trim(),
              course_type: cTypeInp.value.trim(),
              ethnicity: ethInp.value.trim(),
              school: schInp.value.trim(),
              grade: grdInp.value.trim(),
              contact2_name: c2nInp.value.trim(),
              contact2_phone: c2pInp.value.trim(),
              major: majInp.value.trim(),
              health_status: hlthInp.value.trim(),
              requests: reqsInp.value.trim(),
              signup_at: signupVal,
              campus: cp.input.value.trim(),
              class_name: cl.input.value.trim(), checkin: ckChk.checked,
            }), {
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
    if (qInput.value.trim()) qs.set('q', qInput.value.trim());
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

  function openStu(id) {
    if (state.openStudentDrawer) {
      state.openStudentDrawer(id, { listIds: currentRows.map(x => x.id), onChanged: () => reload(false, true) });
    }
  }

  function renderCurrent() {
    const rows = currentRows;
    if (!rows.length) {
      listWrap.replaceChildren(emptyState('users', '没有符合条件的学生', '可清空筛选条件，或在上方新增/导入学生'));
      updateBulkBar();
      return;
    }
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
    const tbl = el('table', { class: 'tbl' },
      el('thead', {}, el('tr', {},
        canEdit ? el('th', { class: 'dt-col-chk' }, headChk) : null,
        el('th', {}, '姓名'), el('th', {}, '报到号'), el('th', {}, '性别'), el('th', {}, '身份证号'),
        el('th', {}, '校区'), el('th', {}, '班级'), el('th', {}, '状态'),
        canSeeFee ? el('th', {}, '缴费') : null, el('th', {}, '宿舍 / 座位'), el('th', {}, '手机号'),
        el('th', {}, '报到时间'), el('th', {}, '经办人')
      )),
      el('tbody', {}, rows.map(s => {
        const isSel = selected.has(s.id);
        const subMeta = [s.course_type, s.school].filter(Boolean).join(' · ');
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
              s.water_card_no ? el('span', { class: 'wc-badge is-issued num', style: 'margin-left:6px' }, `水卡 ${s.water_card_no}`) : null,
              subMeta ? el('div', { class: 'muted fs-xs' }, subMeta) : null
            )
          ),
          el('td', { class: 'num muted nowrap' }, s.report_no || '—'),
          el('td', {}, s.sex),
          el('td', { class: 'num muted nowrap' }, s.has_idcard === false || !s.idcard_mask ? pill('未采身份证', 'warn') : s.idcard_mask),
          el('td', { class: 'nowrap' }, s.campus || el('span', { class: 'muted' }, '未分校区')),
          el('td', { class: 'nowrap' }, s.class_name || el('span', { class: 'muted' }, '未分班')),
          el('td', { class: 'nowrap' }, pill(s.status, statusTone(s.status))),
          canSeeFee ? el('td', { class: 'nowrap' }, s.fee_ok ? pill('已齐', 'ok') : pill(`${s.req_paid || 0}/4`, s.req_paid ? 'warn' : 'neutral')) : null,
          el('td', { class: 'muted nowrap' }, dormCellLabel(s)),
          el('td', { class: 'num nowrap' }, s.phone || el('span', { class: 'muted' }, '未填')),
          el('td', { class: 'num muted nowrap' }, fmtDT(s.checkin_at) || '未报到'),
          el('td', { class: 'muted nowrap' }, stuOp(s))
        );
      }))
    );
    const cards = el('div', { class: 'dt-mobile' }, ...rows.map(s => el('article', { class: 'm-card', onclick: () => openStu(s.id) },
      el('div', { class: 'm-card-head' }, el('span', {}, s.name, el('span', { class: 'muted', style: 'margin-left:6px;font-weight:400' }, `${s.sex} · ${s.campus || '未分校区'} · ${s.class_name || '未分班'}`)), pill(s.status, statusTone(s.status))),
      el('div', { class: 'm-card-grid' },
        el('div', { class: 'm-card-kv' }, el('span', { class: 'm-card-k' }, '手机'), el('span', { class: 'num' }, s.phone || '未填')),
        el('div', { class: 'm-card-kv' }, el('span', { class: 'm-card-k' }, canSeeFee ? '缴费 / 宿舍·座位' : '宿舍·座位'), el('span', {}, canSeeFee ? `${s.fee_ok ? '已齐' : `${s.req_paid || 0}/4`} · ${dormCellLabel(s)}` : dormCellLabel(s))),
        s.water_card_no ? el('div', { class: 'm-card-kv' }, el('span', { class: 'm-card-k' }, '水卡'), el('span', { class: 'wc-badge is-issued num' }, `水卡 ${s.water_card_no}`)) : null
      )
    )));
    listWrap.replaceChildren(el('div', { class: 'table-wrap dt-desktop is-sticky' }, tbl), cards);
    updateBulkBar();
  }

  async function reload(resetPage = false, silent = false) {
    if (resetPage) offset = 0;
    const my = ++seq;
    const cpParam = initCampus || campusSel.value;
    const clParam = initCls || clsSel.value;
    setHashParams({
      status: statusFilter, q: qInput.value.trim(), sex: sexSel.value,
      campus: cpParam, class_name: clParam, dorm: dormSel.value, fee: feeSel.value,
      sort: sortSel.value === 'id_desc' ? '' : sortSel.value, offset: offset || '',
    });
    if (!silent) listWrap.replaceChildren(skeletonRows(5));
    try {
      const j = await api('/api/students?' + buildQs().toString(), undefined, 'GET', { silent });
      if (my !== seq) return;
      cachedCampuses = j.campuses || [];
      cachedClasses = j.classes || [];
      fillSelect(campusSel, '全部校区', cachedCampuses, [['__none__', '未分校区']]);
      fillSelect(clsSel, '全部班级', cachedClasses, [['__none__', '未分班']]);
      if (initCampus) { campusSel.value = initCampus; initCampus = ''; }
      if (initCls) { clsSel.value = initCls; initCls = ''; }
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
  [sexSel, campusSel, clsSel, dormSel, feeSel, sortSel].forEach(s => s.addEventListener('change', () => { renderPills(); reload(true); }));

  const unsub = onDataChange(['students', 'fees', 'dorms', 'leaves'], () => reload(false, true));
  state.cleanup = () => { clearTimeout(timer); unsub(); };

  const right = [
    btn('校区与班级', { variant: 'outline', iconName: 'building-2', onClick: () => navigate('#classes') }),
    canCreate ? btn('新增学生', { iconName: 'user-plus', onClick: openAddStudent }) : null,
    has('student.import') ? btn('批量导入', { variant: 'outline', iconName: 'upload', onClick: () => navigate('#import') }) : null,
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
  m.append(
    pageHeader('学生管理', '点击任意行滑出 360° 档案抽屉；勾选学生可一键「批量分校区 / 分班级」，或前往「校区与班级」集中管理', right),
    el('section', { class: 'panel' },
      qpHost,
      el('div', { class: 'filter-bar' },
        qInput, sexSel, campusSel, clsSel, dormSel, canSeeFee ? feeSel : null, sortSel,
        canEdit ? btn('分配校区/班级', {
          variant: 'outline', size: 'sm', iconName: 'building-2',
          onClick: () => {
            if (selected.size > 0) openBatchAssign('both');
            else toast('可勾选学生后直接分配，或前往工作台集中分班', 'info', { actionLabel: '去分班工作台', onAction: () => navigate('#classes', { tab: 'assign' }), duration: 4200 });
          },
        }) : null,
        btn('重置', { variant: 'ghost', size: 'sm', className: 'btn-reset', onClick: () => { qInput.value = ''; statusFilter = ''; sexSel.value = ''; campusSel.value = ''; clsSel.value = ''; dormSel.value = ''; feeSel.value = ''; sortSel.value = 'id_desc'; renderPills(); reload(true); } }),
        densityButton(),
        countMeta
      ),
      listWrap,
      pager,
      bulkBar
    )
  );
  await reload(false);
  if (openSid) openStu(openSid);
}
