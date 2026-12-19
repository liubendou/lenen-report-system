// 纯 CSS @media print 打印引擎（零 PDF 依赖）：报到回执条（A4/热敏）、宿舍门贴、分宿表、点名表
import { state, fmtDT, fmtMoney } from './api.js';
import { el, openDialog, segControl } from './ui.js';

function triggerPrint(node, paper = 'a4') {
  let root = document.getElementById('print-root');
  if (!root) {
    root = el('div', { id: 'print-root', class: 'print-root' });
    document.body.appendChild(root);
  }
  root.dataset.paper = paper;
  root.replaceChildren(node);
  document.body.classList.add('is-printing');
  const cleanup = () => {
    document.body.classList.remove('is-printing');
    window.removeEventListener('afterprint', cleanup);
  };
  window.addEventListener('afterprint', cleanup);
  setTimeout(() => window.print(), 60);
  setTimeout(cleanup, 10_000);
}

function buildReceiptNode(detail) {
  const s = detail.student;
  const org = `${state.settings.org_name || '乐恩教育'}${state.settings.camp_name ? ' · ' + state.settings.camp_name : ''}`;
  const paidItems = (detail.fees || []).filter(f => f.paid === 1);
  const paidSum = paidItems.reduce((a, b) => a + (Number(b.amount) || 0), 0);
  const dormTxt = detail.dorm ? `${detail.dorm.building} ${detail.dorm.floor}层 ${detail.dorm.room}` : '暂未分配';
  const supTxt = (detail.supplies || []).filter(x => x.status === '已领').map(x => x.name).join('、') || '暂无';
  const bookTxt = (detail.books || []).filter(x => x.count > 0).map(x => `${x.name}×${x.count}`).join('、') || '暂无';

  const row = (k, v) => el('div', { class: 'pr-row' }, el('span', { class: 'pr-k' }, k), el('strong', { class: 'pr-v' }, v));

  return el('article', { class: 'pr-receipt' },
    el('div', { class: 'pr-head' },
      el('div', { class: 'pr-org' }, org),
      el('div', { class: 'pr-title' }, '报到入住回执单')
    ),
    el('div', { class: 'pr-grid' },
      row('姓名', `${s.name}（${s.sex}）`),
      row('校区 / 班级', `${s.campus ? s.campus + ' · ' : ''}${s.class_name || '未分班'}`),
      row('手机号', s.phone || '未填'),
      row('身份证号', s.idcard_mask || ''),
      row('分配宿舍', dormTxt),
      row('缴费状态', `${detail.fee_ok ? '必缴已齐' : '未齐'}（实缴 ${fmtMoney(paidSum)}）`),
      row('报到时间', fmtDT(s.checkin_at) || '未报到'),
      row('经办人', s.checkin_by_name || (state.me && state.me.name) || '—')
    ),
    paidItems.length ? el('div', { class: 'pr-line' }, '已缴明细：', paidItems.map(f => `${f.item} ${fmtMoney(f.amount)}`).join(' · ')) : null,
    el('div', { class: 'pr-line' }, '已领物资：', supTxt),
    el('div', { class: 'pr-line' }, '已发教材：', bookTxt),
    el('div', { class: 'pr-sign' },
      el('span', {}, '学生签字：____________'),
      el('span', {}, '经办签字：____________')
    ),
    state.settings.print_footer ? el('div', { class: 'pr-foot' }, state.settings.print_footer) : null
  );
}

export function printReceipt(detail) {
  let paper = state.settings.print_paper === 'thermal' ? 'thermal' : 'a4';
  const previewWrap = el('div', { class: 'pr-preview', 'data-paper': paper });
  const render = () => {
    previewWrap.dataset.paper = paper;
    previewWrap.replaceChildren(buildReceiptNode(detail));
  };
  render();
  openDialog({
    title: `打印回执：${detail.student.name}`,
    description: '支持 A4 常规纸与 80mm 热敏小票纸切换',
    size: 'lg',
    content: el('div', { class: 'stack-sm' },
      el('div', { class: 'row-between' },
        el('span', { class: 'muted' }, '纸型：'),
        segControl([
          { value: 'a4', label: 'A4 标准纸' },
          { value: 'thermal', label: '80mm 热敏纸' },
        ], paper, (v) => { paper = v; render(); })
      ),
      previewWrap
    ),
    actions: [
      { label: '关闭', variant: 'outline' },
      {
        label: '立即打印',
        variant: 'primary',
        iconName: 'printer',
        onClick: () => { triggerPrint(buildReceiptNode(detail), paper); },
      },
    ],
  });
}

export function printDormDoorCards(dorms, occupants, subtitle = '') {
  const byDorm = new Map();
  for (const o of occupants || []) {
    if (!byDorm.has(o.dorm_id)) byDorm.set(o.dorm_id, []);
    byDorm.get(o.dorm_id).push(o);
  }
  const org = state.settings.org_name || '乐恩教育';
  const list = (dorms || []).filter(d => !d.bad);
  const sheet = el('div', { class: 'pr-doors' },
    ...list.map(d => {
      const occ = byDorm.get(d.id) || [];
      return el('article', { class: 'pr-door-card' },
        el('div', { class: 'pr-door-org' }, org, subtitle ? ` · ${subtitle}` : ''),
        el('div', { class: 'pr-door-room' }, `${d.building} · ${d.room}`),
        el('div', { class: 'pr-door-meta' }, `${d.floor} 层 · ${d.sex}生宿舍 · ${occ.length}/${d.beds} 床`),
        el('ul', { class: 'pr-door-list' },
          ...Array.from({ length: d.beds }, (_, i) => {
            const p = occ[i];
            return el('li', {},
              el('span', { class: 'num' }, `${i + 1}号床`),
              el('strong', {}, p ? p.name : '（空床）'),
              el('span', { class: 'pr-door-cls' }, p ? (p.class_name || '未分班') : '')
            );
          })
        )
      );
    })
  );
  triggerPrint(sheet, 'a4');
}

export function printTableSheet(title, subtitle, heads, rows) {
  const org = `${state.settings.org_name || '乐恩教育'}${state.settings.camp_name ? ' · ' + state.settings.camp_name : ''}`;
  const sheet = el('div', { class: 'pr-sheet' },
    el('div', { class: 'pr-sheet-head' },
      el('div', {}, el('h2', {}, title), subtitle ? el('div', { class: 'pr-sheet-sub' }, subtitle) : null),
      el('div', { class: 'pr-sheet-org' }, org, el('div', {}, `打印时间：${fmtDT(new Date().toISOString())}`))
    ),
    el('table', { class: 'pr-tbl' },
      el('thead', {}, el('tr', {}, ...heads.map(h => el('th', {}, h)))),
      el('tbody', {}, ...rows.map(r => el('tr', {}, ...r.map(c => el('td', {}, String(c ?? ''))))))
    )
  );
  triggerPrint(sheet, 'a4');
}
