// 纯 CSS @media print 打印引擎（零 PDF 依赖）：报到回执条、宿舍门贴、通用表及乐恩 4 套标准纸质表
import { state, fmtDT, fmtMoney } from './api.js';
import { el, openDialog, segControl } from './ui.js';

const DEFAULT_INSPECT_ITEMS = [
  { k: 'hygiene', label: '卫生情况', group: 'hygiene' },
  { k: 'doors', label: '门窗情况', group: 'asset' },
  { k: 'glass', label: '玻璃情况', group: 'asset' },
  { k: 'power', label: '插座电源', group: 'asset' },
  { k: 'furniture', label: '桌椅情况', group: 'asset' },
  { k: 'lights', label: '电灯', group: 'asset' },
  { k: 'ac', label: '空调', group: 'asset' },
  { k: 'key_lock', label: '钥匙/锁', group: 'asset' },
];

const KEY_STATUS_TEXT = {
  idle: '未领取',
  held: '保管中',
  returned: '已归还',
  lost: '已丢失',
};

const SAFE_SIGN_RE = /^data:image\/(png|webp);base64,[A-Za-z0-9+/=]+$/;

function getOrgLabel() {
  return `${state.settings.org_name || '乐恩教育'}${state.settings.camp_name ? ' · ' + state.settings.camp_name : ''}`;
}

function triggerPrint(node, paper = 'a4', orientation = 'portrait') {
  let root = document.getElementById('print-root');
  if (!root) {
    root = el('div', { id: 'print-root', class: 'print-root' });
    document.body.appendChild(root);
  }
  root.dataset.paper = paper;
  root.dataset.orientation = orientation;
  root.replaceChildren(node);

  const oldStyle = document.getElementById('print-page-style');
  if (oldStyle) oldStyle.remove();
  let pageStyle = null;
  if (orientation === 'landscape') {
    pageStyle = el('style', { id: 'print-page-style' }, '@media print { @page { size: A4 landscape; margin: 7mm; } }');
    document.head.appendChild(pageStyle);
  }

  document.body.classList.add('is-printing');
  const cleanup = () => {
    document.body.classList.remove('is-printing');
    if (pageStyle && pageStyle.parentNode) pageStyle.remove();
    window.removeEventListener('afterprint', cleanup);
  };
  window.addEventListener('afterprint', cleanup);
  setTimeout(() => window.print(), 60);
  setTimeout(cleanup, 10_000);
}

function buildReceiptNode(detail) {
  const s = detail.student || {};
  const org = getOrgLabel();
  const fees = detail.fees || [];
  const paidItems = fees.filter(f => f.paid === 1);
  const paidSum = paidItems.reduce((a, b) => a + (Number(b.amount) || 0), 0);
  const lodging = String(s.lodging || '').trim();
  const isWalkin = lodging === '走读';
  const roomType = String(s.room_type || '').trim();
  const lodgingTxt = isWalkin
    ? '走读（免住宿）'
    : (lodging ? `${lodging}${roomType ? ` · ${roomType}` : ''}` : (roomType ? `住宿 · ${roomType}` : '未注明'));

  const tuitionRow = fees.find(f => f.item === '学费');
  const lodgingRow = fees.find(f => f.item === '住宿费');
  const ff = detail.fee_flags || {};
  const tuitionPaid = typeof detail.tuition_paid === 'boolean' ? detail.tuition_paid
    : (typeof ff.tuition_paid === 'boolean' ? ff.tuition_paid
    : (typeof s.tuition_paid === 'boolean' ? s.tuition_paid
    : (tuitionRow ? Number(tuitionRow.paid) === 1 : Boolean(detail.fee_ok))));
  const lodgingPaid = isWalkin ? true
    : (typeof detail.lodging_paid === 'boolean' ? detail.lodging_paid
    : (typeof ff.lodging_paid === 'boolean' ? ff.lodging_paid
    : (typeof s.lodging_paid === 'boolean' ? s.lodging_paid
    : (lodgingRow ? Number(lodgingRow.paid) === 1 : Boolean(detail.fee_ok)))));
  const feeVerifyTxt = `学费${tuitionPaid ? '已交清' : '未交清'} · 住宿费${isWalkin ? '走读免缴' : (lodgingPaid ? '已交清' : '未交清')}`;

  const dormBase = detail.dorm ? `${detail.dorm.building} ${detail.dorm.floor}层 ${detail.dorm.room}` : '暂未分配';
  const bedPart = detail.dorm && (detail.dorm.bed_name || detail.dorm.bed_no)
    ? ` · ${detail.dorm.bed_name || `${detail.dorm.bed_no}号床`}`
    : '';
  const dormRtPart = detail.dorm && detail.dorm.room_type ? `（${detail.dorm.room_type}）` : '';
  const dormTxt = isWalkin ? '走读生（无需分宿）' : `${dormBase}${bedPart}${dormRtPart}`;

  const seatObj = detail.seat || null;
  const seatCls = (seatObj && seatObj.classroom_name) || s.classroom_name || '';
  const seatNo = (seatObj && seatObj.seat_no) || s.seat_no || '';
  const seatTxt = seatObj || seatNo ? `${seatCls ? seatCls + ' · ' : ''}${seatNo ? `${seatNo}号座` : '已分配'}` : '暂未分配';
  const wcNo = (detail.water_card && detail.water_card.card_no) || s.water_card_no || '';
  const supList = (detail.supplies || []).filter(x => x.status === '已领');
  const supTxt = supList.map(x => x.name).join('、') || '暂无';
  const bookList = (detail.books || []).filter(x => x.count > 0);
  const bookTxt = bookList.map(x => `${x.name}×${x.count}`).join('、') || '暂无';

  let rcs = s.receipts;
  if (!rcs && s.receipts_json) {
    try { rcs = typeof s.receipts_json === 'string' ? JSON.parse(s.receipts_json) : s.receipts_json; } catch { rcs = {}; }
  }
  rcs = rcs && typeof rcs === 'object' ? rcs : {};
  const promiseTxt = rcs.signed
    ? (rcs.promise_no ? `已签（编号 ${rcs.promise_no}）` : '已签')
    : (rcs.promise_no ? `编号 ${rcs.promise_no}` : '待签');
  const ticketParts = [
    rcs.deposit_receipt ? '押金票据已领' : '押金票据待领',
    isWalkin ? '走读免住宿票据' : (rcs.dorm_receipt ? '住宿票据已领' : '住宿票据待领'),
  ];
  const ticketTxt = ticketParts.join(' / ');

  const row = (k, v) => el('div', { class: 'pr-row' }, el('span', { class: 'pr-k' }, k), el('strong', { class: 'pr-v' }, v));

  const stamps = [
    { label: '1. 学员报到', status: s.checkin_at ? '✓ 已报到' : '□ 待报到' },
    { label: '2. 财务核验', status: tuitionPaid && lodgingPaid ? '✓ 已核验' : '□ 待交费' },
    { label: '3. 分配宿舍', status: isWalkin ? '— 走读免' : (detail.dorm ? '✓ 已分宿' : '□ 待分宿') },
    { label: '4. 领取物资', status: supList.length > 0 ? '✓ 已领取' : '□ 待领取' },
    { label: '5. 领取教材', status: bookList.length > 0 ? '✓ 已领书' : '□ 待领书' },
    { label: '6. 校园卡办理', status: wcNo ? `✓ ${wcNo}` : '□ 待办理' },
    { label: '7. 承诺书/票据', status: rcs.signed ? '✓ 已签领' : '□ 待签领' },
    { label: '8. 入营确认', status: s.status === '在训' ? '✓ 已完成' : '□ 签章确认' },
  ];

  return el('article', { class: 'pr-receipt' },
    el('div', { class: 'pr-head' },
      el('div', { class: 'pr-org' }, org),
      el('div', { class: 'pr-title' }, '报到入住票据'),
      el('div', { class: 'pr-report-no' }, `报到号：${s.report_no || '待生成'}`)
    ),
    el('div', { class: 'pr-grid' },
      row('姓名', `${s.name || ''}${s.sex ? `（${s.sex}）` : ''}`),
      row('报到号', s.report_no || '待生成'),
      row('校区 / 班级', `${s.campus ? s.campus + ' · ' : ''}${s.class_name || '未分班'}`),
      row('是否住宿 / 房型', lodgingTxt),
      s.course_type ? row('课型', s.course_type) : null,
      s.school ? row('就读学校', s.school) : null,
      s.orig_major ? row('原专业', s.orig_major) : null,
      s.major ? row('报考专业', s.major) : null,
      row('手机号', s.phone || '未填'),
      row('身份证号', s.idcard_mask || '未采集'),
      row('分配宿舍', dormTxt),
      row('已排教室座位', seatTxt),
      row('校园卡号', wcNo || '暂未办理'),
      row('纸质承诺书', promiseTxt),
      row('票据领取状态', ticketTxt),
      row('费用核验', `${feeVerifyTxt}（实缴 ${fmtMoney(paidSum)}）`),
      row('报到时间', fmtDT(s.checkin_at) || '未报到'),
      row('经办人', s.checkin_by_name || (state.me && state.me.name) || '—')
    ),
    paidItems.length ? el('div', { class: 'pr-line' }, '已缴明细：', paidItems.map(f => `${f.item} ${fmtMoney(f.amount)}`).join(' · ')) : null,
    el('div', { class: 'pr-line' }, '已领物资：', supTxt),
    el('div', { class: 'pr-line' }, '已发教材：', bookTxt),
    el('div', { class: 'pr-line', style: 'font-weight:700;margin-top:8px' }, '报到流水线各专岗签章打卡栏'),
    el('div', { class: 'pr-stamp-grid' }, ...stamps.map(st => el('div', { class: 'pr-stamp-box' },
      el('div', { class: 'pr-stamp-title' }, st.label),
      el('div', { class: 'pr-stamp-meta' }, `${st.status} · 签章：____`)
    ))),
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
    title: `打印报到票据：${detail.student.name}${detail.student.report_no ? `（${detail.student.report_no}）` : ''}`,
    description: '含报到号、费用核验、宿舍/座位与各专岗签章栏，支持 A4 常规纸与 80mm 热敏小票纸切换',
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
          ...(() => {
            const byBed = new Map();
            const extra = [];
            for (const o of occ) {
              const bn = Number(o.bed_no) || 0;
              if (bn >= 1 && bn <= d.beds && !byBed.has(bn)) byBed.set(bn, o);
              else extra.push(o);
            }
            const names = Array.isArray(d.bed_names) ? d.bed_names : [];
            return Array.from({ length: d.beds }, (_, i) => {
              const bn = i + 1;
              const p = byBed.get(bn) || extra.shift() || null;
              const label = names[i] || `${bn}号床`;
              return el('li', {},
                el('span', { class: 'num' }, label),
                el('strong', {}, p ? p.name : '（空床）'),
                el('span', { class: 'pr-door-cls' }, p ? (p.class_name || '未分班') : '')
              );
            });
          })()
        )
      );
    })
  );
  triggerPrint(sheet, 'a4');
}

export function printTableSheet(title, subtitle, heads, rows) {
  const org = getOrgLabel();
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

function parseBedLabels(raw, count) {
  let list = [];
  if (Array.isArray(raw)) {
    list = raw.map(x => String(x ?? '').trim());
  } else if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed.map(x => String(x ?? '').trim());
    } catch (_) {
      list = raw.split(/[,，、\n]/).map(x => x.trim());
    }
  }
  const n = Math.max(Number(count) || 0, list.length, 8);
  return Array.from({ length: n }, (_, i) => list[i] || `${Math.floor(i / 2) + 1}${i % 2 === 0 ? '上' : '下'}`);
}

// 1. 乐恩《宿舍分配表》原样打印
export function printDormAllocationSheet(data) {
  const org = getOrgLabel();
  const src = Array.isArray(data) ? { dorms: data } : (data || {});
  const dorms = src.dorms || src.rooms || src.items || [];
  const keyLostFee = src.key_lost_fee ?? state.settings.key_lost_fee ?? 10;
  const title = src.title || '宿舍分配表';
  const printTime = fmtDT(new Date().toISOString());

  const blocks = dorms.map(d => {
    const bedCount = Math.max(Number(d.beds) || (d.rows ? d.rows.length : 0) || 8, (d.occupants || d.rows || []).length);
    const labels = parseBedLabels(d.bed_names, bedCount);
    const occList = d.occupants || d.rows || [];
    const byBed = new Map();
    occList.forEach((o, idx) => {
      const bno = Number(o.bed_no) || (idx + 1);
      byBed.set(bno, o);
    });
    const roomTitle = `${d.campus ? d.campus + ' · ' : ''}${d.building || ''} ${d.floor ? `${d.floor}层 ` : ''}${d.room || ''}`.trim();
    const keyStateTxt = KEY_STATUS_TEXT[d.key_status] || d.key_status || '未领取';
    const keyHolder = d.key_holder_name ? `（保管人：${d.key_holder_name}）` : '';

    return el('section', { class: 'pr-dorm-block' },
      el('table', {},
        el('thead', {},
          el('tr', {},
            el('th', { colspan: '8', style: 'font-size:13px;padding:6px 8px;text-align:left' },
              `${org} ${title} — ${roomTitle}（${d.sex || ''}生宿舍 · ${bedCount} 床）`,
              el('span', { style: 'float:right;font-weight:500;font-size:11px' }, `钥匙/锁编号：${d.key_code || '__________'} · ${keyStateTxt}${keyHolder}`)
            )
          ),
          el('tr', {},
            el('th', { style: 'width:10%' }, '床位'),
            el('th', { style: 'width:11%' }, '报到号'),
            el('th', { style: 'width:12%' }, '姓名'),
            el('th', { style: 'width:13%' }, '班级'),
            el('th', { style: 'width:12%' }, '分配老师'),
            el('th', { style: 'width:13%' }, '退宿签字'),
            el('th', { style: 'width:12%' }, '办理老师'),
            el('th', { style: 'width:17%' }, '备注')
          )
        ),
        el('tbody', {},
          ...Array.from({ length: bedCount }, (_, i) => {
            const p = byBed.get(i + 1) || null;
            const bedTxt = (p && p.bed_name) || labels[i] || `${i + 1}号床`;
            const signCell = p && p.sign_png && SAFE_SIGN_RE.test(p.sign_png)
              ? el('img', { class: 'pr-sign-img', src: p.sign_png, alt: '退宿签字', style: 'max-height:24px' })
              : (p ? (p.depart_status || (p.status === '已离校' ? '已退宿' : '')) : '');
            return el('tr', {},
              el('td', {}, bedTxt),
              el('td', {}, p ? (p.report_no || '') : ''),
              el('td', { style: 'font-weight:600' }, p ? (p.name || '') : ''),
              el('td', {}, p ? (p.class_name || '') : ''),
              el('td', {}, p ? (p.assign_by_name || p.assign_by || p.by_name || '') : ''),
              el('td', {}, signCell),
              el('td', {}, p ? (p.checkout_by_name || p.depart_by_name || p.depart_by || '') : ''),
              el('td', {}, p ? (p.note || (p.status && p.status !== '在训' ? p.status : '')) : '')
            );
          })
        )
      ),
      el('div', { class: 'pr-dorm-notes' },
        el('strong', {}, `物品配发说明：钥匙1把，锁1个（若钥匙或锁丢失扣 ${keyLostFee} 元押金）`),
        src.subtitle ? el('span', { style: 'float:right' }, src.subtitle) : null
      ),
      el('div', { class: 'pr-dorm-kv' },
        el('div', {}, '领取人签字：'),
        el('div', {}, '转交人签字：'),
        el('div', {}, '接收人签字：'),
        el('div', {}, '钥匙归还接收老师：')
      ),
      el('div', { class: 'pr-dorm-notes' },
        el('div', {}, '注意事项：1. 入住期间请爱护公物、保持宿舍整洁，严禁私自调换床位或转借钥匙。'),
        el('div', {}, '2. 离校时须按清单完成物资归还、卫生及设施检查并交回钥匙，否则影响押金退还。'),
        el('div', {}, `3. 本表由宿管与经办老师共同核对留存，钥匙或锁丢失按规定扣除 ${keyLostFee} 元押金。　打印时间：${printTime}`)
      )
    );
  });

  const sheet = el('div', { class: 'pr-dorm-sheet' },
    blocks.length ? blocks : el('div', { class: 'pr-sheet' }, el('p', {}, '暂无可打印的宿舍分配数据'))
  );
  triggerPrint(sheet, 'a4', 'portrait');
}

function formatInspectCell(val) {
  if (val === undefined || val === null || val === '') return '—';
  if (val === true || val === 1 || val === 'ok' || val === '正常' || val === '通过') return '✓';
  if (val === false || val === 0 || val === 'bad' || val === '异常' || val === '不通过') return '✗';
  if (typeof val === 'object') {
    if (val.ok === undefined) return val.note || '—';
    const mark = val.ok ? '✓' : '✗';
    const extra = [val.note || '', Number(val.deduct) > 0 ? `扣${fmtMoney(val.deduct)}` : ''].filter(Boolean).join(' ');
    return extra ? `${mark} ${extra}` : mark;
  }
  return String(val);
}

// 2. 《宿舍交接清单》原样打印（双层合并表头）
export function printHandoverChecklist(data) {
  const org = getOrgLabel();
  const src = Array.isArray(data) ? { rows: data } : (data || {});
  const rows = src.rows || src.rooms || src.dorms || [];
  const title = src.title || '宿舍交接清单';
  const subtitle = src.subtitle || `共 ${rows.length} 间宿舍`;

  const bodyRows = rows.map(r => {
    const ins = r.inspect || {};
    const roomLabel = r.room_label || `${r.campus ? r.campus + ' ' : ''}${r.building || ''} ${r.room || ''}`.trim() || '—';
    const keyInfo = [
      KEY_STATUS_TEXT[r.key_status] || r.key_status || '',
      r.key_code ? `#${r.key_code}` : '',
      r.key_holder_name ? r.key_holder_name : '',
    ].filter(Boolean).join(' ') || '—';
    const noteText = [r.note || '', r.last_student ? `最近离校：${r.last_student}` : ''].filter(Boolean).join(' · ');
    return el('tr', {},
      el('td', { style: 'font-weight:600;text-align:left' }, roomLabel),
      el('td', {}, formatInspectCell(ins.hygiene ?? r.hygiene)),
      el('td', {}, formatInspectCell(ins.doors ?? r.doors)),
      el('td', {}, formatInspectCell(ins.glass ?? r.glass)),
      el('td', {}, formatInspectCell(ins.power ?? r.power)),
      el('td', {}, formatInspectCell(ins.furniture ?? r.furniture)),
      el('td', {}, formatInspectCell(ins.lights ?? r.lights)),
      el('td', {}, formatInspectCell(ins.ac ?? r.ac)),
      el('td', {}, ins.key_lock !== undefined ? `${formatInspectCell(ins.key_lock)} ${keyInfo !== '—' ? `(${keyInfo})` : ''}` : keyInfo),
      el('td', { style: 'text-align:left' }, noteText)
    );
  });

  const sheet = el('div', { class: 'pr-sheet' },
    el('div', { class: 'pr-sheet-head' },
      el('div', {}, el('h2', {}, title), el('div', { class: 'pr-sheet-sub' }, subtitle)),
      el('div', { class: 'pr-sheet-org' }, org, el('div', {}, `打印时间：${fmtDT(new Date().toISOString())}`))
    ),
    el('table', { class: 'pr-handover-tbl' },
      el('thead', {},
        el('tr', {},
          el('th', { rowspan: '2', style: 'width:15%' }, '宿舍'),
          el('th', { colspan: '4' }, '房间状态'),
          el('th', { colspan: '1' }, '家具设备'),
          el('th', { colspan: '2' }, '电器设备'),
          el('th', { rowspan: '2', style: 'width:14%' }, '钥匙'),
          el('th', { rowspan: '2', style: 'width:16%' }, '备注')
        ),
        el('tr', {},
          el('th', { style: 'width:8%' }, '卫生'),
          el('th', { style: 'width:8%' }, '门窗'),
          el('th', { style: 'width:8%' }, '玻璃'),
          el('th', { style: 'width:8%' }, '插座电源'),
          el('th', { style: 'width:8%' }, '桌椅'),
          el('th', { style: 'width:7.5%' }, '电灯'),
          el('th', { style: 'width:7.5%' }, '空调')
        )
      ),
      el('tbody', {}, bodyRows.length ? bodyRows : [el('tr', {}, el('td', { colspan: '10' }, '暂无宿舍交接数据'))])
    ),
    el('div', { class: 'pr-sign' },
      el('span', {}, '查房老师签字：____________'),
      el('span', {}, '宿管复核签字：____________'),
      el('span', {}, '日期：____ 年 __ 月 __ 日')
    )
  );
  triggerPrint(sheet, 'a4', 'landscape');
}

// 3. 横向 A4《集训营报到及离校总表》
export function printCampRoster(data) {
  const org = getOrgLabel();
  const src = Array.isArray(data) ? { rows: data } : (data || {});
  const title = src.title || '集训营报到及离校总表';
  const rows = src.rows || src.students || [];

  let heads = src.heads || src.headers || null;
  let matrix = [];

  if (heads && Array.isArray(heads) && rows.every(r => Array.isArray(r))) {
    matrix = rows.map(r => r.map(c => String(c ?? '')));
  } else {
    heads = [
      '报到号', '座位号', '课型', '姓名', '性别', '民族', '学校', '年级', '专业',
      '报名费', '住宿费', '书费', '学费', '押金', '健康状况', '报到时间',
      '收据/签到', '学生电话', '家长电话', '教室', '宿舍床位', '校园卡号', '离校时间', '公物押金退还',
      '扣款', '退宿经办人/备注',
    ];
    matrix = rows.map(r => {
      if (Array.isArray(r)) return r.map(c => String(c ?? ''));
      const receiptTxt = r.receipts_label || r.receipt_summary || (r.receipt_signed ? '押金条已签' : '');
      const deductVal = r.deduct_total !== undefined && r.deduct_total !== ''
        ? Number(r.deduct_total) || 0
        : (Number(r.deduct_key) || 0) + (Number(r.deduct_damage) || 0) + (Number(r.deduct_hygiene) || 0) + (Number(r.deduct_supply) || 0);
      const moneyCell = (v) => (v !== undefined && v !== null && v !== '' && Number(v) > 0 ? String(Number(v)) : (v === 0 ? '' : String(v ?? '')));
      return [
        r.report_no || '',
        r.seat_no || '',
        r.course_type || '',
        r.name || '',
        r.sex || '',
        r.ethnicity || '',
        r.school || '',
        r.grade || '',
        r.major || '',
        moneyCell(r.fee_signup),
        moneyCell(r.fee_dorm),
        moneyCell(r.fee_book),
        moneyCell(r.fee_tuition),
        moneyCell(r.fee_deposit),
        r.health_status || r.health || '',
        r.arrived_at || fmtDT(r.checkin_at) || '',
        receiptTxt,
        r.phone || '',
        r.contact2_phone || r.parent_phone || '',
        r.classroom_name || '',
        r.dorm_label || r.dorm_snapshot || '',
        r.water_card_no || '',
        r.depart_at || '',
        r.refund !== undefined && r.refund !== null && r.refund !== '' ? fmtMoney(r.refund) : '',
        deductVal > 0 ? fmtMoney(deductVal) : '',
        [r.depart_by_name || r.depart_by || '', r.note || r.refund_note || ''].filter(Boolean).join(' · '),
      ];
    });
  }

  const sheet = el('div', { class: 'pr-sheet' },
    el('div', { class: 'pr-sheet-head' },
      el('div', {},
        el('h2', {}, title),
        el('div', { class: 'pr-sheet-sub' }, src.subtitle || `共 ${matrix.length} 名学员`)
      ),
      el('div', { class: 'pr-sheet-org' }, org, el('div', {}, `打印时间：${fmtDT(new Date().toISOString())}`))
    ),
    el('table', { class: 'pr-roster-tbl' },
      el('thead', {}, el('tr', {}, ...heads.map(h => el('th', {}, h)))),
      el('tbody', {}, matrix.length
        ? matrix.map(r => el('tr', {}, ...r.map(c => el('td', {}, String(c ?? '')))))
        : [el('tr', {}, el('td', { colspan: String(heads.length) }, '暂无学员记录'))])
    )
  );
  triggerPrint(sheet, 'a4', 'landscape');
}

// 4. 单人离校退宿/退费确认凭证（拆分展示宿舍资产检查与宿舍卫生检查、含卫生扣款与电子手写签名图）
export function printDepartureReceipt(detail) {
  const s = detail.student || {};
  const dep = detail.departure || {};
  const inspectItems = (detail.inspect_items && detail.inspect_items.length ? detail.inspect_items : DEFAULT_INSPECT_ITEMS)
    .map(it => ({ ...it, group: it.group || ((it.k || it.key) === 'hygiene' ? 'hygiene' : 'asset') }));
  const assetItems = inspectItems.filter(it => it.group !== 'hygiene');
  const hygieneItems = inspectItems.filter(it => it.group === 'hygiene');
  const inspect = dep.inspect || {};
  const paidDep = detail.deposit && detail.deposit.paid ? (Number(detail.deposit.amount) || 0) : 0;
  const dKey = Number(dep.deduct_key) || 0;
  const dDmg = Number(dep.deduct_damage) || 0;
  const dHyg = Number(dep.deduct_hygiene) || 0;
  const dSup = Number(dep.deduct_supply) || 0;
  const dTotal = dKey + dDmg + dHyg + dSup;
  const refundAmt = dep.refund !== undefined && dep.refund !== null ? (Number(dep.refund) || 0) : Math.max(0, paidDep - dTotal);
  const dormTxt = dep.dorm_snapshot || (detail.dorm
    ? `${detail.dorm.building} ${detail.dorm.room}${detail.dorm.bed_name ? ` · ${detail.dorm.bed_name}` : ''}`
    : '无宿舍');
  const keyTxt = detail.dorm
    ? `${KEY_STATUS_TEXT[detail.dorm.key_status] || detail.dorm.key_status || '未登记'}${detail.dorm.key_code ? `（#${detail.dorm.key_code}）` : ''}`
    : '无需交接';
  const cardNo = (detail.water_card && detail.water_card.card_no) || detail.water_card_no || s.water_card_no || '';
  const signOk = dep.sign_png && SAFE_SIGN_RE.test(dep.sign_png);
  const row = (k, v) => el('div', { class: 'pr-row' }, el('span', { class: 'pr-k' }, k), el('strong', { class: 'pr-v' }, v));

  const renderInspectRows = (list) => list.map(it => {
    const itemKey = it.k || it.key;
    const v = inspect[itemKey];
    const ok = v === undefined ? (dep.clean_ok ? true : null) : !!v.ok;
    const itemDed = itemKey === 'hygiene'
      ? Math.max(dHyg, Number(v && v.deduct) || 0)
      : (Number(v && v.deduct) || 0);
    return el('tr', {},
      el('td', {}, it.label),
      el('td', { style: ok === false ? 'color:#b91c1c;font-weight:700' : '' }, ok === true ? '✓ 正常' : (ok === false ? '✗ 异常' : '—')),
      el('td', {}, v && v.note ? v.note : ''),
      el('td', {}, itemDed > 0 ? fmtMoney(itemDed) : '—')
    );
  });

  const sheet = el('article', { class: 'pr-receipt' },
    el('div', { class: 'pr-head' },
      el('div', { class: 'pr-org' }, getOrgLabel()),
      el('div', { class: 'pr-title' }, '离校交接与押金退还凭证')
    ),
    el('div', { class: 'pr-grid' },
      row('姓名', `${s.name || ''}${s.sex ? `（${s.sex}）` : ''}`),
      row('报到号', s.report_no || '—'),
      row('校区 / 班级', `${s.campus ? s.campus + ' · ' : ''}${s.class_name || '未分班'}`),
      row('退宿床位', dormTxt),
      row('钥匙/锁状态', keyTxt),
      cardNo ? row('校园卡号', `${cardNo}（离校退回）`) : null,
      row('收据/押金条核验', dep.receipt_signed ? `已签字核验${dep.receipt_note ? `（${dep.receipt_note}）` : ''}` : `未勾选${dep.receipt_note ? `（${dep.receipt_note}）` : ''}`),
      row('离校办理时间', fmtDT(dep.at) || fmtDT(new Date().toISOString())),
      row('经办老师', dep.by_name || dep.by || (state.me && state.me.name) || '—')
    ),
    el('div', { class: 'pr-line', style: 'font-weight:700;margin-top:8px' }, '一、宿舍资产检查'),
    el('table', { class: 'pr-tbl', style: 'margin:4px 0 8px' },
      el('thead', {},
        el('tr', {},
          el('th', { style: 'width:22%' }, '资产检查项目'),
          el('th', { style: 'width:14%' }, '结果'),
          el('th', {}, '损坏/异常说明'),
          el('th', { style: 'width:18%' }, '损坏/丢失扣款')
        )
      ),
      el('tbody', {}, ...renderInspectRows(assetItems))
    ),
    el('div', { class: 'pr-line', style: 'font-weight:700;margin-top:6px' }, '二、宿舍卫生检查'),
    el('table', { class: 'pr-tbl', style: 'margin:4px 0 10px' },
      el('thead', {},
        el('tr', {},
          el('th', { style: 'width:22%' }, '卫生检查项目'),
          el('th', { style: 'width:14%' }, '结果'),
          el('th', {}, '卫生验收说明'),
          el('th', { style: 'width:18%' }, '卫生扣款')
        )
      ),
      el('tbody', {}, ...renderInspectRows(hygieneItems))
    ),
    el('div', { class: 'pr-grid', style: 'margin-top:8px' },
      row('实缴公物押金', detail.deposit && detail.deposit.paid ? fmtMoney(paidDep) : '未缴（¥0.00）'),
      row('钥匙/锁丢失扣款', fmtMoney(dKey)),
      row('宿舍资产损坏扣款', fmtMoney(dDmg)),
      row('宿舍卫生扣款', fmtMoney(dHyg)),
      row('物资遗失扣款', fmtMoney(dSup)),
      row('扣款合计', fmtMoney(dTotal)),
      row('实际退还押金', fmtMoney(refundAmt))
    ),
    dep.refund_note ? el('div', { class: 'pr-line' }, '退费/扣损备注：', dep.refund_note) : null,
    el('div', { class: 'pr-sign', style: 'align-items:flex-end' },
      el('span', {},
        '学生/家长签字：',
        signOk
          ? el('img', { class: 'pr-sign-img', src: dep.sign_png, alt: '离校退费手写签字' })
          : '____________'
      ),
      el('span', {}, `经办老师签字：${dep.by_name || '____________'}`)
    ),
    state.settings.print_footer ? el('div', { class: 'pr-foot' }, state.settings.print_footer) : null
  );

  triggerPrint(sheet, 'a4', 'portrait');
}

// 5. 横向 A4 教室座位表（支持多分区表头 A/B/C区 + 过道窄灰条 + 连续逻辑列号 + 不可用座标注 + 附按排座位名单对照表）
export function printClassroomSeatChart(classroom, seats, perspective = 'student', colSchoolsOrOpts = null, colMetaArg = null) {
  // 兼容：既支持位置参数 (room, seats, perspective, colSchools, colMeta)，也支持传完整 layout 对象或 options 对象
  let room = classroom || {};
  let list = Array.isArray(seats) ? seats : [];
  let persp = perspective || 'student';
  let colSchools = null;
  let rawColMeta = Array.isArray(colMetaArg) ? colMetaArg : null;
  let explicitZones = null;

  if (room && typeof room === 'object' && (room.classroom || room.room) && !Array.isArray(seats)) {
    const lay = room;
    room = lay.classroom || lay.room || {};
    list = Array.isArray(lay.seats) ? lay.seats : [];
    persp = lay.perspective || (typeof seats === 'string' ? seats : 'student');
    colSchools = lay.col_schools || lay.colSchools || null;
    rawColMeta = Array.isArray(lay.col_meta) ? lay.col_meta : (Array.isArray(lay.colMeta) ? lay.colMeta : rawColMeta);
    explicitZones = Array.isArray(lay.zones) ? lay.zones : null;
  } else if (colSchoolsOrOpts && typeof colSchoolsOrOpts === 'object' && (
    Array.isArray(colSchoolsOrOpts.col_meta) || Array.isArray(colSchoolsOrOpts.colMeta) ||
    colSchoolsOrOpts.col_schools || colSchoolsOrOpts.colSchools || Array.isArray(colSchoolsOrOpts.zones)
  )) {
    colSchools = colSchoolsOrOpts.col_schools || colSchoolsOrOpts.colSchools || null;
    rawColMeta = Array.isArray(colSchoolsOrOpts.col_meta) ? colSchoolsOrOpts.col_meta : (Array.isArray(colSchoolsOrOpts.colMeta) ? colSchoolsOrOpts.colMeta : rawColMeta);
    explicitZones = Array.isArray(colSchoolsOrOpts.zones) ? colSchoolsOrOpts.zones : null;
    if (colSchoolsOrOpts.perspective) persp = colSchoolsOrOpts.perspective;
  } else {
    colSchools = colSchoolsOrOpts || null;
  }

  if (!rawColMeta && Array.isArray(room.col_meta)) rawColMeta = room.col_meta;
  const zones = explicitZones || (Array.isArray(room.zones) ? room.zones : []);
  const rowsCount = Math.max(Number(room.rows) || 0, ...list.map(x => Number(x.r) || 0), 1);
  const colsCount = Math.max(
    Number(room.cols) || 0,
    ...list.map(x => Number(x.c) || 0),
    ...(rawColMeta || []).map(x => Number(x.c) || 0),
    1
  );
  const isTeacher = persp === 'teacher';

  const seatMap = new Map();
  let usableCount = 0;
  let usedCount = 0;
  let brokenCount = 0;
  let wallCount = 0;
  let disabledCount = 0;
  for (const st of list) {
    seatMap.set(`${st.r}-${st.c}`, st);
    if (st.status === 'seat') {
      usableCount++;
      const occ = st.occupant;
      const isUsed = !!(occ || st.student_id || st.student_name);
      if (isUsed) usedCount++;
    } else if (st.status === 'broken') {
      brokenCount++;
    } else if (st.status === 'wall') {
      wallCount++;
    } else if (st.status === 'disabled') {
      disabledCount++;
    }
  }

  // 构建/补全每列元数据（连续逻辑列号 1..N 跳过过道列）
  const colMetaMap = new Map();
  if (Array.isArray(rawColMeta) && rawColMeta.length) {
    for (const cm of rawColMeta) {
      if (cm && Number(cm.c) > 0) colMetaMap.set(Number(cm.c), cm);
    }
  }
  if (colMetaMap.size < colsCount) {
    const colZoneMap = new Map();
    const colZoneIdxMap = new Map();
    for (const z of zones) {
      if (!z || !Array.isArray(z.cols)) continue;
      z.cols.forEach((col, idx) => {
        colZoneMap.set(Number(col), z.name || '');
        colZoneIdxMap.set(Number(col), idx + 1);
      });
    }
    let dispCol = 0;
    for (let c = 1; c <= colsCount; c++) {
      if (colMetaMap.has(c)) {
        const existing = colMetaMap.get(c);
        if (!existing.is_aisle && Number(existing.display_col) > dispCol) dispCol = Number(existing.display_col);
        continue;
      }
      const colSeats = [];
      for (let r = 1; r <= rowsCount; r++) {
        const st = seatMap.get(`${r}-${c}`);
        if (st) colSeats.push(st);
      }
      const isAisle = colSeats.length > 0 && colSeats.every(st => st.status === 'aisle');
      if (isAisle) {
        colMetaMap.set(c, { c, is_aisle: true, zone_name: '', display_col: 0, zone_col_index: 0, label: '过道' });
      } else {
        dispCol += 1;
        let zName = colZoneMap.get(c) || '';
        if (!zName) {
          const zs = [...new Set(colSeats.filter(st => st.status === 'seat' && st.zone).map(st => st.zone))];
          if (zs.length === 1) zName = zs[0];
        }
        colMetaMap.set(c, {
          c,
          is_aisle: false,
          zone_name: zName,
          display_col: dispCol,
          zone_col_index: colZoneIdxMap.get(c) || 0,
          label: zName ? `${zName}${dispCol}列` : `${dispCol}列`,
        });
      }
    }
  }

  const getColMeta = (c) => colMetaMap.get(Number(c)) || { c: Number(c), is_aisle: false, zone_name: '', display_col: Number(c), zone_col_index: 0, label: `${c}列` };

  const resolveColSchool = (c) => {
    if (colSchools && (colSchools[c] || colSchools[String(c)])) return colSchools[c] || colSchools[String(c)];
    const hit = zones.find(z => z && Array.isArray(z.cols) && z.cols.map(Number).includes(Number(c)));
    if (hit && hit.school) return { name: hit.name, school: hit.school, color: hit.color || 'teal' };
    return null;
  };

  const rowNums = [];
  for (let r = 1; r <= rowsCount; r++) rowNums.push(r);
  if (isTeacher) rowNums.reverse();

  const colNums = [];
  for (let c = 1; c <= colsCount; c++) colNums.push(c);
  if (isTeacher) colNums.reverse();

  const hasZoneBand = colNums.some(c => {
    const cm = getColMeta(c);
    return Boolean(cm.zone_name || cm.is_aisle);
  });

  // 合并相邻同分区/过道形成顶部区间带
  const zoneRuns = [];
  for (const c of colNums) {
    const cm = getColMeta(c);
    const kind = cm.is_aisle ? 'aisle' : 'zone';
    const label = cm.is_aisle ? '过道' : (cm.zone_name || '座位区');
    const prev = zoneRuns[zoneRuns.length - 1];
    if (prev && prev.kind === kind && prev.label === label) {
      prev.span += 1;
    } else {
      zoneRuns.push({ kind, label, span: 1 });
    }
  }

  const cells = [];
  const appendZoneBandRow = () => {
    if (!hasZoneBand) return;
    cells.push(el('div', {
      class: 'pr-seat-cell pr-seat-col-head pr-seat-zone-head',
      style: 'background:#e2e8f0;font-size:8px;font-weight:700;color:#334155;padding:3px 2px',
    }, '分区'));
    for (const run of zoneRuns) {
      if (run.kind === 'aisle') {
        cells.push(el('div', {
          class: 'pr-seat-cell is-aisle pr-seat-zone-aisle',
          style: `grid-column:span ${run.span};background:#e2e8f0;color:#64748b;font-size:7.5px;font-weight:600;padding:3px 1px;border:1px dashed #cbd5e1`,
        }, '过道'));
      } else {
        cells.push(el('div', {
          class: 'pr-seat-cell pr-seat-col-head pr-seat-zone-head pr-seat-zone-band',
          style: `grid-column:span ${run.span};background:#eff6ff;color:#1e3a8a;font-size:9.5px;font-weight:800;padding:4px 2px;border:1.5px solid #93c5fd`,
        }, run.label));
      }
    }
  };

  const appendColHeaderRow = () => {
    cells.push(el('div', {
      class: 'pr-seat-cell pr-seat-col-head',
      style: 'background:#f1f5f9;font-size:8px;font-weight:700;color:#334155;padding:3px 2px',
    }, '排\\列'));
    for (const c of colNums) {
      const cm = getColMeta(c);
      const colSeats = rowNums.map(r => seatMap.get(`${r}-${c}`));
      const allAisle = cm.is_aisle || (colSeats.length > 0 && colSeats.every(st => !st || st.status === 'aisle'));
      if (allAisle) {
        cells.push(el('div', {
          class: 'pr-seat-cell is-aisle pr-seat-col-head',
          style: 'background:#e2e8f0;color:#64748b;font-size:7px;font-weight:600;padding:3px 1px;border:1px dashed #cbd5e1',
        }, '过道'));
        continue;
      }
      const noUsable = colSeats.length > 0 && !colSeats.some(st => st && st.status === 'seat');
      const cs = !noUsable ? resolveColSchool(c) : null;
      const sch = cs && cs.school && cs.school !== cm.zone_name ? cs.school : '';
      const dispCol = cm.display_col || c;
      const subLbl = noUsable ? '无座' : sch;
      cells.push(el('div', {
        class: 'pr-seat-cell pr-seat-col-head',
        style: 'background:#f1f5f9;font-size:8.5px;line-height:1.15;padding:3px 2px;font-weight:700;color:#0f172a',
      },
        el('div', {}, `${dispCol}列`),
        subLbl ? el('div', { style: 'font-size:7.5px;font-weight:500;color:#334155;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%' }, subLbl) : null
      ));
    }
  };

  if (!isTeacher) {
    appendZoneBandRow();
    appendColHeaderRow();
  }

  for (const r of rowNums) {
    cells.push(el('div', {
      class: 'pr-seat-cell pr-seat-col-head',
      style: 'background:#f8fafc;font-size:8px;font-weight:700;color:#334155;padding:2px',
    }, `${r}排`));
    for (const c of colNums) {
      const cm = getColMeta(c);
      const st = seatMap.get(`${r}-${c}`);
      if (cm.is_aisle || !st || st.status === 'aisle') {
        cells.push(el('div', {
          class: 'pr-seat-cell is-aisle',
          style: cm.is_aisle ? 'background:#f1f5f9;border:1px dashed #cbd5e1;color:#94a3b8;font-size:7px' : '',
        }, cm.is_aisle ? '│' : ''));
      } else if (st.status === 'broken') {
        cells.push(el('div', {
          class: 'pr-seat-cell is-broken',
          style: 'background:repeating-linear-gradient(-45deg,#f8fafc,#f8fafc 4px,#e2e8f0 4px,#e2e8f0 8px);color:#64748b',
        },
          el('strong', { style: 'font-size:8px;line-height:1.15' }, '[不可用]'),
          el('div', { style: 'font-size:7px;line-height:1.1' }, st.note ? String(st.note).slice(0, 6) : '坏座')
        ));
      } else if (st.status === 'wall') {
        cells.push(el('div', {
          class: 'pr-seat-cell is-wall',
          style: 'background:repeating-linear-gradient(-45deg,#e2e8f0,#e2e8f0 4px,#cbd5e1 4px,#cbd5e1 8px);color:#475569',
        },
          el('strong', { style: 'font-size:8px;line-height:1.15' }, '[不可用]'),
          el('div', { style: 'font-size:7px;line-height:1.1' }, st.note ? String(st.note).slice(0, 6) : '无此座')
        ));
      } else if (st.status === 'disabled') {
        cells.push(el('div', {
          class: 'pr-seat-cell is-disabled',
          style: 'background:repeating-linear-gradient(-45deg,#f1f5f9,#f1f5f9 4px,#e2e8f0 4px,#e2e8f0 8px);color:#64748b',
        },
          el('strong', { style: 'font-size:8px;line-height:1.15' }, '[不可用]'),
          st.note ? el('div', { style: 'font-size:7px;line-height:1.1' }, String(st.note).slice(0, 6)) : null
        ));
      } else {
        const occ = st.occupant;
        const masked = Boolean(occ && occ.masked);
        const occName = occ ? (masked ? '已占' : (occ.name || '')) : (st.student_name || st.name || '');
        const occSchool = !masked ? ((occ && occ.school) || st.school || '') : '';
        const occMajor = !masked ? ((occ && occ.major) || st.major || '') : '';
        const subMeta = [occSchool, occMajor].filter(Boolean).join('/');
        const dispNo = st.seat_no || `${r}-${cm.display_col || c}`;
        cells.push(el('div', { class: 'pr-seat-cell' },
          el('div', { style: 'font-size:7.5px;color:#475569;line-height:1.1' }, dispNo),
          el('strong', { style: 'font-size:10px;line-height:1.2;color:#0f172a' }, occName || ''),
          subMeta ? el('div', { style: 'font-size:7px;color:#475569;line-height:1.1;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, subMeta) : null
        ));
      }
    }
  }

  if (isTeacher) {
    appendColHeaderRow();
    appendZoneBandRow();
  }

  // 生成平面图下方按排/按列简明座位名单对照表（方便贴教室门口与讲台）
  const occupiedRows = [];
  for (let r = 1; r <= rowsCount; r++) {
    for (let c = 1; c <= colsCount; c++) {
      const st = seatMap.get(`${r}-${c}`);
      if (!st || st.status !== 'seat') continue;
      const occ = st.occupant;
      const occName = occ ? (occ.masked ? '他班学员' : (occ.name || '')) : (st.student_name || st.name || '');
      if (!occName) continue;
      const cm = getColMeta(c);
      const masked = Boolean(occ && occ.masked);
      occupiedRows.push({
        seat_no: st.seat_no || `${r}-${cm.display_col || c}`,
        pos: `${cm.zone_name ? `${cm.zone_name} · ` : ''}${r}排${cm.display_col || c}列`,
        name: occName,
        report_no: !masked ? ((occ && occ.report_no) || st.report_no || '—') : '—',
        school: !masked ? ((occ && occ.school) || st.school || '—') : '—',
        major: !masked ? ((occ && occ.major) || st.major || '—') : '—',
        class_name: !masked ? ((occ && occ.class_name) || st.class_name || '—') : '—',
      });
    }
  }

  const colTemplate = ['26px', ...colNums.map(c => (getColMeta(c).is_aisle ? '22px' : 'minmax(0,1fr)'))].join(' ');
  const metaParts = [
    room.campus || '',
    room.location || '',
    room.class_name ? `绑定班级：${room.class_name}` : '',
    `可用 ${usableCount} 座 · 已排 ${usedCount}`,
    brokenCount ? `坏座 ${brokenCount}` : '',
    wallCount ? `无此座 ${wallCount}` : '',
    disabledCount ? `不可用 ${disabledCount}` : '',
    isTeacher ? '视角：老师讲台视角（讲台在下）' : '视角：学生视角（讲台在上）',
  ].filter(Boolean);

  const stageNode = el('div', { class: 'pr-seat-stage' },
    isTeacher ? '【 讲 台 】（老师视角 · 面向学生）' : '【 讲 台 】（学生视角 · 面向讲台）'
  );
  const gridNode = el('div', {
    class: 'pr-seat-grid',
    style: `--seat-cols:${colsCount + 1};grid-template-columns:${colTemplate}`,
  }, ...cells);

  const legendNode = el('div', {
    style: 'display:flex;gap:14px;flex-wrap:wrap;font-size:8.5px;color:#475569;margin-top:6px',
  },
    el('span', {}, '□ 正常座（座号 + 姓名 + 学校/专业）'),
    el('span', {}, '▨ [不可用]（坏座 / 无此座，自动跳过）'),
    el('span', {}, '┆ 过道（窄条灰底，逻辑列号跳过过道连续编号）')
  );

  const rosterSection = occupiedRows.length ? el('div', { class: 'pr-seat-roster', style: 'margin-top:12px' },
    el('div', { style: 'font-size:11px;font-weight:700;color:#0f172a;margin-bottom:4px' },
      `座位名单对照表（共 ${occupiedRows.length} 人 · 按排从前到后）`
    ),
    el('table', { class: 'pr-tbl', style: 'font-size:9.5px' },
      el('thead', {}, el('tr', {},
        el('th', { style: 'width:10%' }, '座位号'),
        el('th', { style: 'width:15%' }, '分区·排列'),
        el('th', { style: 'width:12%' }, '姓名'),
        el('th', { style: 'width:13%' }, '报到号'),
        el('th', { style: 'width:22%' }, '生源学校'),
        el('th', { style: 'width:16%' }, '报考专业'),
        el('th', { style: 'width:12%' }, '班级')
      )),
      el('tbody', {}, ...occupiedRows.map(item => el('tr', {},
        el('td', {}, item.seat_no),
        el('td', {}, item.pos),
        el('td', { style: 'font-weight:700' }, item.name),
        el('td', {}, item.report_no),
        el('td', {}, item.school),
        el('td', {}, item.major),
        el('td', {}, item.class_name)
      )))
    )
  ) : null;

  const sheet = el('div', { class: 'pr-seat-sheet' },
    el('div', { class: 'pr-sheet-head' },
      el('div', {},
        el('h2', {}, `${room.name || '教室'}座位表`),
        el('div', { class: 'pr-sheet-sub' }, metaParts.join(' · '))
      ),
      el('div', { class: 'pr-sheet-org' }, getOrgLabel(), el('div', {}, `打印时间：${fmtDT(new Date().toISOString())}`))
    ),
    isTeacher ? gridNode : stageNode,
    isTeacher ? stageNode : gridNode,
    legendNode,
    rosterSection,
    room.note ? el('div', { class: 'pr-foot', style: 'margin-top:6px' }, `备注：${room.note}`) : null
  );

  triggerPrint(sheet, 'a4', 'landscape');
}
