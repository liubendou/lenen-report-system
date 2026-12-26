// 住宿房型标准价目表配置与前端防错辅助（统一导入校验、建宿舍联动与分宿防错）
import { api, state } from './api.js';
import { el, btn, openDialog, toast, runAction } from './ui.js';

export const DEFAULT_LODGING_STANDARDS = [
  { room_type: '6人间', beds: 6, stay_days: 32, price: 0 },
  { room_type: '6人间', beds: 6, stay_days: 42, price: 0 },
  { room_type: '8人间', beds: 8, stay_days: 32, price: 0 },
  { room_type: '8人间', beds: 8, stay_days: 42, price: 0 },
];

export function normRoomTypeFE(s) {
  const raw = String(s ?? '').trim().replace(/\s+/g, '');
  if (!raw) return '';
  const map = { '二': '2', '两': '2', '三': '3', '四': '4', '五': '5', '六': '6', '七': '7', '八': '8', '九': '9', '十': '10' };
  return raw.replace(/([二两三四五六七八九十])人间/g, (_, ch) => `${map[ch] || ch}人间`).slice(0, 30);
}

export function inferBedsFromRoomTypeFE(roomType, standards = []) {
  const rt = normRoomTypeFE(roomType);
  if (rt && Array.isArray(standards)) {
    const hit = standards.find(x => normRoomTypeFE(x.room_type) === rt && Number(x.beds) > 0);
    if (hit) return Number(hit.beds);
  }
  const m = rt.match(/(\d{1,2})人间/);
  if (m) {
    const n = Number(m[1]);
    if (Number.isInteger(n) && n >= 1 && n <= 20) return n;
  }
  return 0;
}

export function parseLodgingStandardsFE(raw) {
  let arr = raw;
  if (arr === undefined || arr === null) {
    arr = state.settings && state.settings.lodging_standards;
  }
  if (typeof arr === 'string') {
    try { arr = JSON.parse(arr); } catch { arr = null; }
  }
  if (!Array.isArray(arr) || !arr.length) {
    return DEFAULT_LODGING_STANDARDS.map(x => ({ ...x }));
  }
  return arr
    .filter(x => x && typeof x === 'object' && String(x.room_type || '').trim())
    .map(x => ({
      room_type: normRoomTypeFE(x.room_type),
      beds: Math.max(1, Math.min(20, Math.trunc(Number(x.beds) || inferBedsFromRoomTypeFE(x.room_type) || 6))),
      stay_days: Math.max(0, Math.min(365, Math.trunc(Number(x.stay_days) || 0))),
      price: Math.max(0, Math.round((Number(x.price) || 0) * 100) / 100),
    }));
}

export function getRoomTypePresetsFE(standards) {
  const list = parseLodgingStandardsFE(standards);
  const out = [];
  const seen = new Set();
  for (const x of list) {
    if (x.room_type && !seen.has(x.room_type)) {
      seen.add(x.room_type);
      out.push(x.room_type);
    }
  }
  for (const p of ['6人间', '8人间', '4人间', '独卫4人间', '独卫6人间']) {
    if (!seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  }
  return out;
}

export function getStayDaysPresetsFE(standards) {
  const list = parseLodgingStandardsFE(standards);
  const set = new Set([32, 42]);
  for (const x of list) {
    if (Number(x.stay_days) > 0) set.add(Number(x.stay_days));
  }
  return [...set].sort((a, b) => a - b);
}

export function buildStayDaysPill(days, { isMixed = false, occDays = [], stuDays = 0, fixed = false } = {}) {
  const d = Number(days) || 0;
  const arr = Array.isArray(occDays) ? occDays.map(Number).filter(n => n > 0) : [];
  if (isMixed || arr.length > 1) {
    const label = arr.length ? `混住 ${arr.join('/')}天` : '异期混住';
    return el('span', { class: 'stay-days-pill is-mix', title: `该宿舍存在不同住期学员混住（${arr.join('/')}天）` }, label);
  }
  const eff = d > 0 ? d : (arr.length === 1 ? arr[0] : 0);
  if (!eff) return null;
  const sd = Number(stuDays) || 0;
  let cls = eff <= 35 ? 'stay-days-pill is-32' : 'stay-days-pill is-42';
  let title = fixed ? `宿舍限定住期：${eff}天` : `当前在住宿期：${eff}天`;
  if (sd > 0) {
    if (sd === eff) {
      cls += ' is-match';
      title = `住期匹配：${eff}天`;
    } else {
      cls = 'stay-days-pill is-conflict';
      title = `住期不同：宿舍为 ${eff}天，所选学员为 ${sd}天（宿舍富裕时禁止混住）`;
    }
  }
  return el('span', { class: cls, title }, fixed ? `限${eff}天` : `${eff}天`);
}

export function openLodgingStandardsDialog({ standards = null, onSaved } = {}) {
  const rows = parseLodgingStandardsFE(standards).map(x => ({ ...x }));
  const tbody = el('tbody');

  const renderRows = () => {
    tbody.replaceChildren(...rows.map((row, idx) => {
      const rtInp = el('input', {
        class: 'input input-sm',
        value: row.room_type,
        placeholder: '如 6人间 / 8人间',
        style: 'min-width:105px',
      });
      const bedsInp = el('input', {
        class: 'input input-sm num',
        type: 'number',
        min: '1',
        max: '20',
        value: String(row.beds),
        style: 'width:70px',
      });
      const daysInp = el('input', {
        class: 'input input-sm num',
        type: 'number',
        min: '0',
        max: '365',
        value: String(row.stay_days || ''),
        placeholder: '如 32',
        style: 'width:78px',
      });
      const priceInp = el('input', {
        class: 'input input-sm num',
        type: 'number',
        min: '0',
        max: '100000',
        step: '0.01',
        value: row.price > 0 ? String(row.price) : '',
        placeholder: '输入金额',
        style: 'width:96px',
      });
      rtInp.addEventListener('input', () => {
        row.room_type = normRoomTypeFE(rtInp.value);
        const inferred = inferBedsFromRoomTypeFE(row.room_type);
        if (inferred > 0) {
          row.beds = inferred;
          bedsInp.value = String(inferred);
        }
      });
      bedsInp.addEventListener('input', () => { row.beds = Math.max(1, Math.min(20, Math.trunc(Number(bedsInp.value) || 1))); });
      daysInp.addEventListener('input', () => { row.stay_days = Math.max(0, Math.min(365, Math.trunc(Number(daysInp.value) || 0))); });
      priceInp.addEventListener('input', () => { row.price = Math.max(0, Number(priceInp.value) || 0); });

      return el('tr', {},
        el('td', {}, rtInp),
        el('td', {}, bedsInp),
        el('td', {}, daysInp),
        el('td', {}, priceInp),
        el('td', { class: 'nowrap' }, btn('删', {
          size: 'sm',
          variant: 'ghost',
          onClick: () => {
            rows.splice(idx, 1);
            renderRows();
          },
        }))
      );
    }));
  };
  renderRows();

  openDialog({
    title: '住宿房型标准价目表（导入 / 建宿舍 / 分宿统一口径）',
    description: '填好本期封训各房型与天数的标准价格后，导入表格自动按「房型+金额」识别 32天/42天 并对错价标红预警，建宿舍自动联动床位数，彻底避免分错。',
    size: 'lg',
    content: el('div', { class: 'stack-sm' },
      el('div', { class: 'notice', 'data-tone': 'info' },
        '规则说明：① 6人间 / 8人间为物理房型（硬隔离）；② 32天 / 42天为住期，宿舍富裕时禁止混住，仅剩最后尾房时弹窗确认后可混住；③ 若某档位价格填 0 则暂不按该价校验。'
      ),
      el('div', { class: 'table-wrap' },
        el('table', { class: 'tbl' },
          el('thead', {}, el('tr', {},
            el('th', {}, '物理房型'),
            el('th', {}, '标准床数'),
            el('th', {}, '住期（天）'),
            el('th', {}, '标准住宿费（元）'),
            el('th', {}, '操作')
          )),
          tbody
        )
      ),
      el('div', { class: 'row gap-2', style: 'flex-wrap:wrap' },
        btn('+ 新增档位', {
          size: 'sm',
          variant: 'outline',
          onClick: () => {
            rows.push({ room_type: '6人间', beds: 6, stay_days: 32, price: 0 });
            renderRows();
          },
        }),
        btn('恢复封训 6/8人间 × 32/42天 默认模板', {
          size: 'sm',
          variant: 'ghost',
          onClick: () => {
            rows.splice(0, rows.length, ...DEFAULT_LODGING_STANDARDS.map(x => ({ ...x })));
            renderRows();
          },
        })
      )
    ),
    actions: [
      { label: '取消', variant: 'outline' },
      {
        label: '保存标准价目',
        variant: 'primary',
        onClick: async ({ event }) => {
          const cleaned = rows
            .map(r => ({
              room_type: normRoomTypeFE(r.room_type),
              beds: Math.max(1, Math.min(20, Math.trunc(Number(r.beds) || 6))),
              stay_days: Math.max(0, Math.min(365, Math.trunc(Number(r.stay_days) || 0))),
              price: Math.max(0, Math.round((Number(r.price) || 0) * 100) / 100),
            }))
            .filter(r => r.room_type);
          if (!cleaned.length) {
            toast('请至少保留一条有效房型标准', 'warn');
            return false;
          }
          const ret = await runAction(event && event.currentTarget, () => api('/api/lodging-standards/save', { standards: cleaned }), {
            okMsg: '住宿房型标准已保存并同步至导入、建宿舍与分宿模块',
          });
          if (ret === undefined) return false;
          if (!state.settings) state.settings = {};
          state.settings.lodging_standards = JSON.stringify(ret.standards || cleaned);
          if (onSaved) await onSaved(ret.standards || cleaned);
        },
      },
    ],
  });
}
