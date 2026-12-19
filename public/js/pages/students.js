// 学生管理：多词搜索 + 排序 + 勾选批量分班 + 单个新增 + 右侧 360° 抽屉 + 双格式导出
import {
  api, state, has, fmtDT, statusTone, downloadFile,
  getClasses, getHashParams, setHashParams, onDataChange, navigate,
} from '../api.js';
import {
  el, btn, pill, pageHeader, emptyState, skeletonRows, openDialog, toast,
  STUDENT_STATUSES, fillSelect, quickPillsBar, classCombo,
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
  const initStatus = hp.get('status') || sessionStorage.getItem('stu_filter_status') || '';
  sessionStorage.removeItem('stu_filter_status');
  const openSid = Number(hp.get('sid') || sessionStorage.getItem('open_student_id') || 0);
  sessionStorage.removeItem('open_student_id');

  const qInput = el('input', { type: 'search', value: hp.get('q') || '', class: 'input input-sm filter-kw', placeholder: '支持空格多词：姓名 / 手机 / 后4位 / 班级 / 1号楼 201 / 经办人…', 'aria-label': '搜索学生' });
  const sexSel = el('select', { class: 'select select-sm', 'aria-label': '按性别筛选' },
    el('option', { value: '' }, '全部性别'),
    el('option', { value: '男', selected: hp.get('sex') === '男' }, '男'),
    el('option', { value: '女', selected: hp.get('sex') === '女' }, '女')
  );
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
    el('option', { value: 'class_asc' }, '按班级排序'),
    el('option', { value: 'dorm_asc' }, '按宿舍排序')
  );
  sortSel.value = hp.get('sort') || 'id_desc';

  let statusFilter = initStatus;
  let initCls = hp.get('class_name') || '';
  let offset = Math.max(0, Number(hp.get('offset')) || 0);
  let seq = 0;
  let timer = null;
  let currentRows = [];
  let cachedClasses = [];
  const selected = new Set();

  const qpHost = el('div');
  const countMeta = el('span', { class: 'filter-meta num' }, '');
  const listWrap = el('div');
  const pager = el('div', { class: 'dt-pager' });
  const bulkBar = el('div', { class: 'bulk-bar', hidden: true });
  const canEdit = has('student.edit');
  const canExport = has('report.export');

  function updateBulkBar() {
    if (!canEdit || !selected.size) { bulkBar.hidden = true; bulkBar.replaceChildren(); return; }
    bulkBar.hidden = false;
    bulkBar.replaceChildren(
      el('div', { class: 'bulk-info' }, el('strong', { class: 'num' }, `已选 ${selected.size} 名学生`)),
      el('div', { class: 'bulk-actions' },
        btn('批量分班 / 调班', { size: 'sm', variant: 'outline', onClick: openBatchClass }),
        btn('取消', { size: 'sm', variant: 'ghost', onClick: () => { selected.clear(); renderCurrent(); } })
      )
    );
  }

  function openBatchClass() {
    const combo = classCombo('', cachedClasses, '留空表示设为「未分班」');
    openDialog({
      title: `批量分班（已选 ${selected.size} 人）`,
      content: el('div', { class: 'field' }, el('label', {}, '目标班级'), combo),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '确认调整', variant: 'primary',
          onClick: async () => {
            try {
              const r = await api('/api/students/batch-class', { ids: [...selected], class_name: combo.input.value.trim() });
              toast(`已调整 ${r.updated} 名学生班级`, 'ok');
              selected.clear();
              reload(false);
            } catch (e) { toast(e.message, 'err'); return false; }
          },
        },
      ],
    });
    setTimeout(() => combo.input.focus(), 30);
  }

  function openAddStudent() {
    const idInp = el('input', { class: 'input num', placeholder: '18 位身份证号（必填）' });
    const nmInp = el('input', { class: 'input', placeholder: '真实姓名（必填）' });
    const phInp = el('input', { class: 'input num', placeholder: '11 位手机号（可选）' });
    const cl = classCombo('', cachedClasses, '选已有班级或输入新班级');
    const ckChk = el('input', { type: 'checkbox' });
    openDialog({
      title: '新增单个学生',
      description: '性别将自动从身份证号第 17 位推导',
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'field' }, el('label', {}, '身份证号'), idInp),
        el('div', { class: 'field' }, el('label', {}, '真实姓名'), nmInp),
        el('div', { class: 'field' }, el('label', {}, '手机号'), phInp),
        el('div', { class: 'field' }, el('label', {}, '班级'), cl),
        el('label', { class: 'check-label' }, ckChk, '同时标记为「报到中」（需填手机号）')
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '确认添加', variant: 'primary',
          onClick: async () => {
            try {
              const r = await api('/api/student/add', {
                idcard: idInp.value.trim(), name: nmInp.value.trim(),
                phone: phInp.value.trim(), class_name: cl.input.value.trim(),
                checkin: ckChk.checked,
              });
              toast(`已添加 ${r.student.name}`, 'ok');
              reload(true);
            } catch (e) { toast(e.message, 'err'); return false; }
          },
        },
      ],
    });
    setTimeout(() => idInp.focus(), 30);
  }

  function renderPills() {
    qpHost.replaceChildren(quickPillsBar([
      { key: '', label: '全部状态' },
      ...STUDENT_STATUSES.map(st => ({ key: st, label: st })),
    ], statusFilter, (k) => { statusFilter = k; reload(true); }));
  }

  function buildQs(extra = {}) {
    const qs = new URLSearchParams({ sort: sortSel.value, limit: String(PAGE_SIZE), offset: String(offset) });
    if (qInput.value.trim()) qs.set('q', qInput.value.trim());
    if (statusFilter) qs.set('status', statusFilter);
    if (sexSel.value) qs.set('sex', sexSel.value);
    if (clsSel.value) qs.set('class_name', clsSel.value);
    if (dormSel.value) qs.set('dorm', dormSel.value);
    if (feeSel.value) qs.set('fee', feeSel.value);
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
        el('th', {}, '姓名'), el('th', {}, '性别'), el('th', {}, '身份证号'),
        el('th', {}, '班级'), el('th', {}, '状态'), el('th', {}, '缴费'),
        el('th', {}, '宿舍'), el('th', {}, '手机号'), el('th', {}, '报到时间'), el('th', {}, '经办人')
      )),
      el('tbody', {}, rows.map(s => {
        const isSel = selected.has(s.id);
        return el('tr', {
          class: isSel ? 'is-sel is-click' : 'is-click',
          onclick: (e) => { if (!e.target.closest('button,input,a')) openStu(s.id); },
        },
          canEdit ? el('td', { class: 'dt-col-chk' }, el('input', {
            type: 'checkbox', class: 'dt-chk', checked: isSel, 'aria-label': `选择 ${s.name}`,
            onchange: (e) => { if (e.target.checked) selected.add(s.id); else selected.delete(s.id); renderCurrent(); },
          })) : null,
          el('td', {}, el('button', { type: 'button', class: 'link-btn', onclick: () => openStu(s.id) }, s.name)),
          el('td', {}, s.sex),
          el('td', { class: 'num muted nowrap' }, s.idcard_mask || ''),
          el('td', {}, s.class_name || el('span', { class: 'muted' }, '未分班')),
          el('td', { class: 'nowrap' }, pill(s.status, statusTone(s.status))),
          el('td', { class: 'nowrap' }, s.fee_ok ? pill('已齐', 'ok') : pill(`${s.req_paid || 0}/4`, s.req_paid ? 'warn' : 'neutral')),
          el('td', { class: 'muted nowrap' }, s.dorm_label || '未分配'),
          el('td', { class: 'num nowrap' }, s.phone || el('span', { class: 'muted' }, '未填')),
          el('td', { class: 'num muted nowrap' }, fmtDT(s.checkin_at) || '未报到'),
          el('td', { class: 'muted nowrap' }, stuOp(s))
        );
      }))
    );
    const cards = el('div', { class: 'dt-mobile' }, ...rows.map(s => el('article', { class: 'm-card', onclick: () => openStu(s.id) },
      el('div', { class: 'm-card-head' }, el('span', {}, s.name, el('span', { class: 'muted', style: 'margin-left:6px;font-weight:400' }, `${s.sex} · ${s.class_name || '未分班'}`)), pill(s.status, statusTone(s.status))),
      el('div', { class: 'm-card-grid' },
        el('div', { class: 'm-card-kv' }, el('span', { class: 'm-card-k' }, '手机'), el('span', { class: 'num' }, s.phone || '未填')),
        el('div', { class: 'm-card-kv' }, el('span', { class: 'm-card-k' }, '缴费 / 宿舍'), el('span', {}, `${s.fee_ok ? '已齐' : `${s.req_paid || 0}/4`} · ${s.dorm_label || '未分'}`))
      )
    )));
    listWrap.replaceChildren(el('div', { class: 'table-wrap dt-desktop is-sticky' }, tbl), cards);
    updateBulkBar();
  }

  async function reload(resetPage = false, silent = false) {
    if (resetPage) offset = 0;
    const my = ++seq;
    setHashParams({
      status: statusFilter, q: qInput.value.trim(), sex: sexSel.value,
      class_name: clsSel.value, dorm: dormSel.value, fee: feeSel.value,
      sort: sortSel.value === 'id_desc' ? '' : sortSel.value, offset: offset || '',
    });
    if (!silent) listWrap.replaceChildren(skeletonRows(5));
    try {
      const j = await api('/api/students?' + buildQs().toString(), undefined, 'GET', { silent });
      if (my !== seq) return;
      cachedClasses = j.classes || [];
      fillSelect(clsSel, '全部班级', cachedClasses, [['__none__', '未分班']]);
      if (initCls) { clsSel.value = initCls; initCls = ''; }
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
  [sexSel, clsSel, dormSel, feeSel, sortSel].forEach(s => s.addEventListener('change', () => reload(true)));

  const unsub = onDataChange(['students', 'fees', 'dorms', 'leaves'], () => reload(false, true));
  state.cleanup = () => { clearTimeout(timer); unsub(); };

  const right = [
    canEdit ? btn('新增学生', { iconName: 'user-plus', onClick: openAddStudent }) : null,
    has('student.import') ? btn('批量导入', { variant: 'outline', iconName: 'upload', onClick: () => navigate('#import') }) : null,
    canExport ? btn('导出 Excel', {
      variant: 'outline', iconName: 'download',
      onClick: () => downloadFile('/api/students?' + buildQs({ format: 'xlsx' }).toString(), '学生名单.xlsx').catch(e => toast(e.message, 'err')),
    }) : null,
  ].filter(Boolean);

  renderPills();
  m.append(
    pageHeader('学生管理', '点击任意行从右侧滑出 360° 档案抽屉（支持 ↑/↓ 切换）；勾选可批量分班，筛选状态自动同步 URL', right),
    el('section', { class: 'panel' },
      qpHost,
      el('div', { class: 'filter-bar' },
        qInput, sexSel, clsSel, dormSel, feeSel, sortSel,
        btn('重置', { variant: 'ghost', size: 'sm', onClick: () => { qInput.value = ''; statusFilter = ''; sexSel.value = ''; clsSel.value = ''; dormSel.value = ''; feeSel.value = ''; sortSel.value = 'id_desc'; renderPills(); reload(true); } }),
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
