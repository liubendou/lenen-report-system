// 学生档案浏览、搜索、分页与详情编辑
import { api, has, fmtDT, fmtMoney, statusTone, navigate } from '../api.js?v=21';
import { icon } from '../icons.js?v=21';
import {
  el, btn, pill, pageHeader, emptyState, skeletonRows, openDialog, toast,
  STUDENT_STATUSES, fillSelect, opText,
} from '../ui.js?v=21';
import { autoList } from '../fx.js?v=21';

const PAGE_SIZE = 50;

function stuOperatorLabel(s) {
  if (s.checkin_at) return s.checkin_by_name || s.checkin_by || s.created_by_name || '—';
  const c = s.created_by_name || s.created_by || '';
  return c ? `${c}（导入）` : '—';
}

export async function students(m) {
  const initStatus = sessionStorage.getItem('stu_filter_status') || '';
  sessionStorage.removeItem('stu_filter_status');
  const openSid = sessionStorage.getItem('open_student_id');
  sessionStorage.removeItem('open_student_id');

  const qInput = el('input', { type: 'search', class: 'input input-sm filter-kw', placeholder: '搜索姓名、身份证后4位、手机号、班级、宿舍或经办人…', 'aria-label': '搜索学生' });
  const stSel = el('select', { class: 'select select-sm', 'aria-label': '按状态筛选' },
    el('option', { value: '' }, '全部状态'),
    ...STUDENT_STATUSES.map(s => el('option', { value: s, selected: s === initStatus }, s))
  );
  const sexSel = el('select', { class: 'select select-sm', 'aria-label': '按性别筛选' },
    el('option', { value: '' }, '全部性别'),
    el('option', { value: '男' }, '男'),
    el('option', { value: '女' }, '女')
  );
  const clsSel = el('select', { class: 'select select-sm', 'aria-label': '按班级筛选' },
    el('option', { value: '' }, '全部班级')
  );
  const dormSel = el('select', { class: 'select select-sm', 'aria-label': '按分宿筛选' },
    el('option', { value: '' }, '全部分宿状态'),
    el('option', { value: 'yes' }, '已分宿'),
    el('option', { value: 'no' }, '未分宿')
  );
  const countMeta = el('span', { class: 'filter-meta num' }, '');
  const drawer = el('div');
  const listWrap = el('div');
  const pager = el('div', { class: 'row-between', style: 'margin-top:12px' });
  autoList(drawer, 190);

  let offset = 0;
  let seq = 0;
  let timer = null;

  async function reload(resetPage = false) {
    if (resetPage) offset = 0;
    const my = ++seq;
    listWrap.replaceChildren(skeletonRows(5));
    try {
      const qs = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset) });
      if (qInput.value.trim()) qs.set('q', qInput.value.trim());
      if (stSel.value) qs.set('status', stSel.value);
      if (sexSel.value) qs.set('sex', sexSel.value);
      if (clsSel.value) qs.set('class_name', clsSel.value);
      if (dormSel.value) qs.set('dorm', dormSel.value);
      const j = await api('/api/students?' + qs.toString());
      if (my !== seq) return;
      fillSelect(clsSel, '全部班级', j.classes || [], [['__none__', '未分班']]);
      const rows = j.students || [];
      const total = j.total ?? rows.length;
      countMeta.textContent = `共 ${total} 人`;
      const hasFilter = !!(qInput.value.trim() || stSel.value || sexSel.value || clsSel.value || dormSel.value);
      if (!rows.length) {
        listWrap.replaceChildren(emptyState('users', '没有符合条件的学生', hasFilter ? '尝试清空筛选条件或更换关键字' : '可以先在「学生导入」页面批量导入，或在「报到」页刷卡建档'));
        pager.replaceChildren();
        return;
      }
      const tbl = el('table', { class: 'tbl' },
        el('thead', {}, el('tr', {},
          el('th', {}, '姓名'), el('th', {}, '性别'), el('th', {}, '身份证号'),
          el('th', {}, '班级'), el('th', {}, '宿舍'), el('th', {}, '状态'),
          el('th', {}, '手机号'), el('th', {}, '报到时间'), el('th', {}, '经办人')
        )),
        el('tbody', {}, rows.map(s => el('tr', {},
          el('td', {}, el('button', { type: 'button', class: 'link-btn', onclick: () => showDetail(s.id) }, s.name)),
          el('td', {}, s.sex),
          el('td', { class: 'num muted nowrap' }, s.idcard_mask || ''),
          el('td', {}, s.class_name || el('span', { class: 'muted' }, '未分班')),
          el('td', { class: 'muted nowrap' }, s.dorm_label || '未分配'),
          el('td', { class: 'nowrap' }, pill(s.status, statusTone(s.status))),
          el('td', { class: 'num nowrap' }, s.phone || el('span', { class: 'muted' }, '未填')),
          el('td', { class: 'num muted nowrap' }, fmtDT(s.checkin_at) || '未报到'),
          el('td', { class: 'muted nowrap' }, stuOperatorLabel(s))
        )))
      );
      listWrap.replaceChildren(el('div', { class: 'table-wrap' }, tbl));

      const pageNo = Math.floor(offset / PAGE_SIZE) + 1;
      const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
      pager.replaceChildren(...[
        el('span', { class: 'muted num' }, `共 ${total} 人 · 第 ${pageNo} / ${pageCount} 页`),
        pageCount > 1 ? el('div', { class: 'row' },
          btn('上一页', { size: 'sm', variant: 'outline', disabled: offset <= 0, onClick: () => { offset = Math.max(0, offset - PAGE_SIZE); reload(); } }),
          btn('下一页', { size: 'sm', variant: 'outline', disabled: offset + PAGE_SIZE >= total, onClick: () => { offset += PAGE_SIZE; reload(); } })
        ) : null,
      ].filter(Boolean));
    } catch (e) {
      if (my !== seq) return;
      listWrap.replaceChildren(el('div', { class: 'text-danger' }, e.message));
    }
  }

  async function showDetail(sid) {
    let j;
    try { j = await api('/api/student/detail', { id: sid }); }
    catch (e) { toast(e.message, 'err'); return; }
    const s = j.student;

    const feeTbl = j.fees.length
      ? el('div', { class: 'table-wrap' }, el('table', { class: 'tbl' },
          el('thead', {}, el('tr', {}, el('th', {}, '费用项目'), el('th', {}, '金额'), el('th', {}, '状态'), el('th', {}, '方式'), el('th', {}, '时间'), el('th', {}, '经办人'))),
          el('tbody', {}, j.fees.map(f => el('tr', {},
            el('td', {}, f.item),
            el('td', { class: 'num' }, fmtMoney(f.amount)),
            el('td', {}, pill(f.paid ? '已缴' : '未缴', f.paid ? 'ok' : 'danger')),
            el('td', {}, f.method || '未填'),
            el('td', { class: 'num muted nowrap' }, fmtDT(f.at) || '—'),
            el('td', { class: 'muted nowrap' }, opText(f))
          )))))
      : el('p', { class: 'muted' }, '暂无缴费登记记录');

    const ledCount = j.supplies.filter(x => x.status === '已领').length;
    const bookCount = j.books.reduce((a, b) => a + (b.count || 0), 0);

    const openEdit = () => {
      const nm = el('input', { class: 'input', value: s.name });
      const ph = el('input', { class: 'input num', value: s.phone || '', placeholder: '11 位手机号' });
      const cl = el('input', { class: 'input', value: s.class_name || '', placeholder: '留空为未分班' });
      openDialog({
        title: `编辑学生：${s.name}`,
        content: el('div', { class: 'stack-sm' },
          el('div', { class: 'field' }, el('label', {}, '姓名'), nm),
          el('div', { class: 'field' }, el('label', {}, '手机号'), ph),
          el('div', { class: 'field' }, el('label', {}, '班级'), cl)
        ),
        actions: [
          { label: '取消', variant: 'outline' },
          {
            label: '保存修改',
            variant: 'primary',
            onClick: async () => {
              try {
                await api('/api/student/edit', { id: s.id, name: nm.value, phone: ph.value, class_name: cl.value });
                toast('学生信息已更新', 'ok');
                reload();
                showDetail(s.id);
              } catch (e2) { toast(e2.message, 'err'); return false; }
            },
          },
        ],
      });
    };

    const card = el('section', { class: 'panel', style: 'margin-bottom:16px' },
      el('div', { class: 'panel-head' },
        el('div', { class: 'row' },
          el('h2', { class: 'panel-title' }, s.name),
          pill(s.status, statusTone(s.status)),
          pill(j.fee_ok ? '缴费已齐' : '缴费未齐', j.fee_ok ? 'ok' : 'warn')
        ),
        el('div', { class: 'row' },
          has('fee.record') ? btn('登记缴费', { size: 'sm', variant: 'outline', onClick: () => { sessionStorage.setItem('fee_sid', String(s.id)); navigate('#fees'); } }) : null,
          has('student.edit') ? btn('编辑资料', { size: 'sm', variant: 'outline', iconName: 'pencil', onClick: openEdit }) : null,
          btn('收起', { size: 'sm', variant: 'ghost', iconName: 'x', onClick: () => drawer.replaceChildren() })
        )
      ),
      el('div', { class: 'row', style: 'align-items:flex-start;gap:18px' },
        j.has_photo
          ? el('img', { class: 'photo-box', src: `/api/photo?sid=${s.id}`, alt: `${s.name}的报到照片` })
          : el('div', { class: 'photo-empty' }, icon('user', 24), el('span', {}, '无照片')),
        el('div', { class: 'stack-sm', style: 'flex:1;min-width:220px' },
          el('div', { class: 'row muted num' },
            `身份证 ${s.idcard_mask || ''} · ${s.sex} · 班级 ${s.class_name || '未分班'} · 手机 ${s.phone || '未填'}`
          ),
          el('div', { class: 'row muted num' },
            `宿舍：${j.dorm ? `${j.dorm.building} ${j.dorm.floor}层 ${j.dorm.room}（经办：${opText(j.dorm)}）` : '未分配'} · 录入：${fmtDT(s.created_at).slice(0, 10)}${s.created_by_name ? `（${s.created_by_name}）` : ''} · 报到：${s.checkin_at ? `${fmtDT(s.checkin_at)}（${s.checkin_by_name || s.created_by_name || '—'}）` : '未报到'}`
          ),
          el('div', { class: 'row muted num' },
            `物资已领 ${ledCount} 项 · 发书 ${bookCount} 本 · 请假 ${j.leaves.length} 条 · 考勤 ${j.att.length} 条`
          ),
          j.scores && j.scores.length
            ? el('div', { class: 'num' }, el('strong', {}, '成绩：'), j.scores.map(x => `${x.exam}/${x.subject} ${x.value}`).join('，'))
            : null,
          j.departure && j.departure.done
            ? el('div', { class: 'muted num' }, `已办结离校：退押金 ${fmtMoney(j.departure.refund)}${j.departure.refund_note ? '（' + j.departure.refund_note + '）' : ''} · 经办：${opText(j.departure)}`)
            : null
        )
      ),
      el('hr', { class: 'divider' }),
      el('h3', { class: 'panel-title', style: 'margin-bottom:8px' }, '缴费明细'),
      feeTbl
    );
    drawer.replaceChildren(card);
    drawer.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  qInput.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => reload(true), 220); });
  [stSel, sexSel, clsSel, dormSel].forEach(sel => sel.addEventListener('change', () => reload(true)));

  const right = has('student.import') ? btn('导入学生', { variant: 'outline', iconName: 'upload', onClick: () => navigate('#import') }) : null;
  m.append(
    pageHeader('学生管理', '浏览、多条件搜索全部学生档案，点击姓名查看完整记录与编辑资料', right),
    drawer,
    el('section', { class: 'panel' },
      el('div', { class: 'filter-bar' }, qInput, stSel, sexSel, clsSel, dormSel,
        btn('重置', { variant: 'ghost', size: 'sm', onClick: () => { qInput.value = ''; stSel.value = ''; sexSel.value = ''; clsSel.value = ''; dormSel.value = ''; reload(true); } }),
        countMeta
      ),
      listWrap,
      pager
    )
  );
  await reload();
  if (openSid) showDetail(Number(openSid));
}
