// 学员到校：5 站工作台（学员报到 / 分配宿舍 / 领取物资 / 领取教材 / 校园卡办理）+ 一人一岗专岗模式 + 双层费用硬门禁
import {
  api, state, has, fmtDT, statusTone, photoUrl, bumpPhoto,
  getClasses, getCampuses, getCampusItems, getFeePresets, invalidateMetaCache,
  getHashParams, setHashParams, onDataChange, navigate,
  safeGet, safeSet, safeSessionGet, safeSessionRemove,
} from '../api.js';
import { icon } from '../icons.js';
import {
  el, btn, pill, pageHeader, emptyState, skeletonRows, toast, askConfirm, openDialog,
  fillSelect, quickPillsBar, segControl, classCombo, opText,
  idcardStatusHint, runAction,
} from '../ui.js';
import { pageEnter, celebrate, sfx, shake } from '../fx.js';
import { parseScanInput, attachGlobalScanner } from '../scanner.js';
import { subscribeIdCardReader, createReaderStatusPill, readIdCardNow, cardPhotoToJpegB64 } from '../idcard_reader.js';
import { mountFeeEditor } from '../fee_editor.js';
import { openCatalogBatchDialog } from '../catalog_dialog.js';
import { printReceipt } from '../print.js';
import { densityButton } from '../table.js';
import { createCamController } from './checkin_cam.js';
import { buildReportDateBanner, followupPill, openFollowupDialog, canRecordFollowup } from './noshow.js';

const PAGE_SIZE = 50;
const STATION_LOCK_KEY = 'lenen-station-lock';
const DEFAULT_ROOM_TYPES = ['4人间', '6人间', '8人间', '独卫4人间', '独卫6人间'];

// 严格对齐 lib/perm.js 真实权限键：导图 5 大到校站点（不含现场排座，座位已在「班级管理 → 指排座位」预排）
const STATION_DEFS = [
  { key: 'register', label: '学员报到',   stationName: '学员报到专岗', actionLabel: '办理报到',   perms: ['student.edit', 'student.create'],      iconName: 'clipboard-check' },
  { key: 'dorm',     label: '分配宿舍',   stationName: '分配宿舍专岗', actionLabel: '分配宿舍',   perms: ['dorm.assign', 'dorm.manage'],          iconName: 'bed-double' },
  { key: 'supplies', label: '领取物资',   stationName: '领取物资专岗', actionLabel: '领取物资',   perms: ['supply.record'],                       iconName: 'package' },
  { key: 'books',    label: '领取教材',   stationName: '领取教材专岗', actionLabel: '领取教材',   perms: ['book.give'],                           iconName: 'book-open' },
  { key: 'card',     label: '校园卡办理', stationName: '校园卡专岗',   actionLabel: '校园卡办理', perms: ['watercard.issue', 'watercard.manage'], iconName: 'radio' },
];
const FINANCE_STATION_DEF = { key: 'fees', label: '财务快捷收款', stationName: '财务收费专岗', actionLabel: '快捷收款', perms: ['fee.record', 'fee.edit'], iconName: 'wallet' };
const SMS_STATION_DEF = { key: 'sms', label: '通知短信', stationName: '短信通知专岗', actionLabel: '发送短信', perms: ['sms.send'], iconName: 'phone' };

function normalizeStationKey(raw) {
  const k = String(raw || '').trim().toLowerCase();
  if (!k) return '';
  if (k === 'info' || k === 'register') return 'register';
  if (k === 'watercard' || k === 'card') return 'card';
  if (k === 'dorm' || k === 'supplies' || k === 'books' || k === 'fees' || k === 'sms') return k;
  return '';
}

const CN_ROOM_NUM = { '二': '2', '四': '4', '六': '6', '八': '8' };
function normRoomTypeFE(s) {
  const raw = String(s || '').trim();
  if (!raw) return '';
  const m = raw.match(/^([二四六八])人间$/);
  if (m) return `${CN_ROOM_NUM[m[1]]}人间`;
  return raw;
}

function parseExtraObj(stu) {
  if (!stu) return {};
  if (stu.extra && typeof stu.extra === 'object' && !Array.isArray(stu.extra)) return { ...stu.extra };
  if (stu.extra_json) {
    try {
      const o = typeof stu.extra_json === 'string' ? JSON.parse(stu.extra_json) : stu.extra_json;
      if (o && typeof o === 'object' && !Array.isArray(o)) return { ...o };
    } catch {}
  }
  return {};
}

function parseFieldOptions(f) {
  if (!f) return [];
  if (Array.isArray(f.options)) return f.options.map(x => String(x || '').trim()).filter(Boolean);
  if (f.options_json) {
    try {
      const arr = typeof f.options_json === 'string' ? JSON.parse(f.options_json) : f.options_json;
      if (Array.isArray(arr)) return arr.map(x => String(x || '').trim()).filter(Boolean);
    } catch {}
  }
  return [];
}

function resolveFeeFlags(d) {
  const s = (d && d.student) || d || {};
  const ff = (d && d.fee_flags) || {};
  const fees = (d && Array.isArray(d.fees)) ? d.fees : [];
  const tuitionRow = fees.find(f => f.item === '学费');
  const lodgingRow = fees.find(f => f.item === '住宿费');
  const lodging = String(s.lodging || '').trim();
  const isWalkin = lodging === '走读';
  const tuition_paid = (d && typeof d.tuition_paid === 'boolean') ? d.tuition_paid
    : (typeof ff.tuition_paid === 'boolean' ? ff.tuition_paid
    : (typeof s.tuition_paid === 'boolean' ? s.tuition_paid
    : (tuitionRow ? Number(tuitionRow.paid) === 1 : Boolean(d && d.fee_ok))));
  const lodging_exempt = isWalkin || Boolean((d && d.lodging_exempt) || ff.lodging_exempt || s.lodging_exempt);
  const lodging_paid = lodging_exempt ? true
    : ((d && typeof d.lodging_paid === 'boolean') ? d.lodging_paid
    : (typeof ff.lodging_paid === 'boolean' ? ff.lodging_paid
    : (typeof s.lodging_paid === 'boolean' ? s.lodging_paid
    : (lodgingRow ? Number(lodgingRow.paid) === 1 : Boolean(d && d.fee_ok)))));
  const arrears_tags = Array.isArray(d && d.arrears_tags) ? d.arrears_tags
    : (Array.isArray(ff.arrears_tags) ? ff.arrears_tags
    : (Array.isArray(s.arrears_tags) ? s.arrears_tags : []));
  return { tuition_paid, lodging_exempt, lodging_paid, isWalkin, arrears_tags };
}

function canOverrideFee() {
  return has('fee.override') || Boolean(state.me && state.me._system);
}

function checkinOp(s) {
  if (s.checkin_at) return s.checkin_by_name || s.checkin_by || s.created_by_name || '—';
  const c = s.created_by_name || s.created_by || '';
  return c ? `${c}（导入）` : '—';
}

export async function checkin(m) {
  const hp = getHashParams();
  let queueKey = hp.get('queue') || 'all';
  let sortVal = hp.get('sort') || 'checkin';
  let offset = 0;
  let scanLive = true;
  const savedAutoNext = safeGet('lenen-auto-next', null);
  let autoNext = (savedAutoNext !== null ? savedAutoNext : state.settings.checkin_auto_next) === '1';

  const input = el('input', {
    class: 'input scan-input',
    type: 'search',
    value: hp.get('q') || '',
    placeholder: '刷身份证、或输入报到号 / 校园卡号 / 院校 / 手机号 / 姓名搜索报到…',
    'aria-label': '刷身份证或搜索学生',
    autocomplete: 'off',
    maxlength: 60,
    autofocus: true,
  });

  const sexSel = el('select', { class: 'select select-sm', 'aria-label': '按性别筛选' },
    el('option', { value: '' }, '全部性别'),
    el('option', { value: '男' }, '男'),
    el('option', { value: '女' }, '女')
  );
  const clsSel = el('select', { class: 'select select-sm', 'aria-label': '按班级筛选' },
    el('option', { value: '' }, '全部班级')
  );
  const sortSel = el('select', { class: 'select select-sm', 'aria-label': '排序方式' },
    el('option', { value: 'checkin', selected: sortVal === 'checkin' }, '最近报到优先'),
    el('option', { value: 'dorm_pending', selected: sortVal === 'dorm_pending' }, '未分宿优先（已分配靠后）'),
    el('option', { value: 'id_desc', selected: sortVal === 'id_desc' }, '最新录入优先'),
    el('option', { value: 'name_asc', selected: sortVal === 'name_asc' }, '按姓名 A→Z'),
    el('option', { value: 'class_asc', selected: sortVal === 'class_asc' }, '按班级排序')
  );
  const countMeta = el('span', { class: 'filter-meta num' }, '');
  const scanHint = el('div', { class: 'idcard-hint', 'aria-live': 'polite', hidden: true });
  const stationBarHost = el('div');
  const reportDateHost = el('div');
  const qpHost = el('div');
  const workbench = el('div', { hidden: true });
  const listWrap = el('div');
  const pager = el('div', { class: 'dt-pager' });

  let photoB64 = null;
  let searchTimer = null;
  let countsTimer = null;
  let lastCountsAt = 0;
  let lastQuickCounts = {};
  let listSeq = 0;
  let currentIds = [];
  let cachedClasses = [];
  let cachedCampuses = [];
  let cachedPresets = [];
  let cachedFields = Array.isArray(state.student_fields)
    ? state.student_fields
    : (Array.isArray(state.me && state.me.student_fields) ? state.me.student_fields : []);
  let detachScanner = null;
  let detachHwReader = null;
  let readerPill = null;
  let unsubSse = null;
  let onKeyHandler = null;
  let activeWizard = null; // { switchByIndex, onStationModeChanged }

  // 计算当前账号可操作工位（严格对齐 5 大到校站点；单岗财务自动进入财务快捷收款引导）
  const myCoreStations = STATION_DEFS.filter(d => has(d.perms));
  const hasFinancePerm = has(FINANCE_STATION_DEF.perms);
  const pureFinanceStation = myCoreStations.length === 0 && hasFinancePerm;
  const myStations = pureFinanceStation
    ? [FINANCE_STATION_DEF]
    : [...myCoreStations, ...(has(SMS_STATION_DEF.perms) ? [SMS_STATION_DEF] : [])];
  const effectiveStations = myStations.length ? myStations : [STATION_DEFS[0]];
  const autoSingleStation = myCoreStations.length === 1 || pureFinanceStation;
  const urlStation = normalizeStationKey(hp.get('station') || hp.get('step'));
  const savedLock = normalizeStationKey(safeGet(STATION_LOCK_KEY, ''));
  let lockedStationKey = autoSingleStation
    ? (pureFinanceStation ? 'fees' : myCoreStations[0].key)
    : (urlStation && effectiveStations.some(d => d.key === urlStation)
        ? urlStation
        : (savedLock && effectiveStations.some(d => d.key === savedLock) ? savedLock : ''));

  if (!hp.get('sort') && lockedStationKey === 'dorm') {
    sortVal = 'dorm_pending';
    sortSel.value = 'dorm_pending';
  }

  function isSingleStationMode() {
    return autoSingleStation || Boolean(lockedStationKey);
  }

  function getActiveStationDef() {
    const k = autoSingleStation ? (pureFinanceStation ? 'fees' : myCoreStations[0].key) : lockedStationKey;
    return effectiveStations.find(d => d.key === k) || null;
  }

  function defaultStartStepFor(stu) {
    const stDef = getActiveStationDef();
    if (stDef) return stDef.key;
    const hasKey = (k) => effectiveStations.some(d => d.key === k);
    if (stu) {
      if (['已导入', '报到中'].includes(stu.status) && hasKey('register')) return 'register';
      if (stu.lodging !== '走读' && !stu.dorm_label && hasKey('dorm')) return 'dorm';
    }
    return effectiveStations[0].key;
  }

  function setLockedStation(nextKey) {
    if (autoSingleStation) return;
    const nk = normalizeStationKey(nextKey);
    lockedStationKey = effectiveStations.some(d => d.key === nk) ? nk : '';
    safeSet(STATION_LOCK_KEY, lockedStationKey);
    if (lockedStationKey === 'dorm') {
      if (sortVal === 'checkin') {
        sortVal = 'dorm_pending';
        sortSel.value = 'dorm_pending';
      }
      if (!['all', 'dorm_pending', 'dorm_done', 'dorm_walkin'].includes(queueKey)) {
        queueKey = 'all';
      }
    } else {
      if (sortVal === 'dorm_pending') {
        sortVal = 'checkin';
        sortSel.value = 'checkin';
      }
      if (queueKey.startsWith('dorm_')) {
        queueKey = 'all';
      }
    }
    setHashParams({
      station: lockedStationKey,
      queue: queueKey === 'all' ? '' : queueKey,
      q: input.value.trim(),
      sort: sortVal === 'checkin' ? '' : sortVal,
    });
    renderStationBar();
    renderQuickPills(lastQuickCounts);
    if (activeWizard && activeWizard.onStationModeChanged) {
      activeWizard.onStationModeChanged();
    }
    loadList(true, true);
  }

  function renderStationBar() {
    const stDef = getActiveStationDef();
    if (pureFinanceStation) {
      stationBarHost.replaceChildren(el('div', { class: 'station-mode-bar' },
        el('div', { class: 'row gap-2', style: 'flex-wrap:wrap;align-items:center' },
          el('span', { class: 'station-badge' }, icon('wallet', 14), el('span', {}, '当前工位：财务收费专岗')),
          el('span', { class: 'muted-sm' }, '点击任意学员可直接快捷收款，或前往「财务管理 → 学员缴费」处理欠费队列')
        ),
        btn('前往财务管理 → 学员缴费', { size: 'sm', variant: 'outline', iconName: 'wallet', onClick: () => navigate('#fees', { tab: 'tuition' }) })
      ));
      return;
    }
    if (autoSingleStation && stDef) {
      stationBarHost.replaceChildren(el('div', { class: 'station-mode-bar' },
        el('div', { class: 'row gap-2', style: 'flex-wrap:wrap;align-items:center' },
          el('span', { class: 'station-badge' }, icon(stDef.iconName, 14), el('span', {}, `当前工位：${stDef.stationName}`)),
          el('span', { class: 'muted-sm' }, '专岗极速单屏模式 — 搜手机号 / 姓名 / 报到号，直接单屏秒办')
        )
      ));
      return;
    }
    if (effectiveStations.length <= 1) {
      stationBarHost.replaceChildren();
      return;
    }
    const coreCount = myCoreStations.length || effectiveStations.length;
    const lockSel = el('select', { class: 'select select-sm', 'aria-label': '锁定当前单工位' },
      el('option', { value: '', selected: !lockedStationKey }, `全部到校站点（${coreCount} 站）`),
      ...effectiveStations.map(d => el('option', { value: d.key, selected: lockedStationKey === d.key }, `专注专岗：${d.stationName}`))
    );
    lockSel.addEventListener('change', () => setLockedStation(lockSel.value));
    stationBarHost.replaceChildren(el('div', { class: 'station-mode-bar' },
      el('div', { class: 'row gap-2', style: 'flex-wrap:wrap;align-items:center' },
        stDef
          ? el('span', { class: 'station-badge' }, icon(stDef.iconName, 14), el('span', {}, `当前工位：${stDef.stationName}（专注锁定）`))
          : el('span', { class: 'muted-sm' }, `学员到校 5 大主站工作台（含财务/短信等已授权 ${effectiveStations.length} 个工位，可一键专注单工位）`)
      ),
      el('div', { class: 'row gap-2', style: 'align-items:center' },
        lockSel,
        stDef ? btn('切换为全流程', { size: 'sm', variant: 'ghost', onClick: () => setLockedStation('') }) : null
      )
    ));
  }

  async function loadStudentFields() {
    try {
      const r = await api('/api/student-fields', undefined, 'GET', { silent: true });
      const arr = Array.isArray(r) ? r : (r && (r.fields || r.items));
      if (Array.isArray(arr)) {
        cachedFields = arr;
        state.student_fields = arr;
      }
    } catch {}
  }

  function getFieldDef(key) {
    return (cachedFields || []).find(f => f && f.key === key) || null;
  }

  function getCheckinCustomFields() {
    const builtinCore = new Set(['idcard', 'health_status', 'requests']);
    return (cachedFields || []).filter(f => f && f.category === 'checkin' && f.rule !== 'closed' && !builtinCore.has(f.key));
  }

  function buildDynamicControl(f, currentVal, disabled = false) {
    const valStr = currentVal === undefined || currentVal === null ? '' : String(currentVal);
    if (f.field_type === 'select') {
      const opts = parseFieldOptions(f);
      const hasHist = valStr && !opts.includes(valStr);
      const sel = el('select', { class: 'select', disabled, 'aria-label': f.label },
        el('option', { value: '' }, `请选择${f.label}`),
        ...opts.map(o => el('option', { value: o, selected: o === valStr }, o)),
        hasHist ? el('option', { value: valStr, selected: true }, `${valStr}（历史值）`) : null
      );
      return sel;
    }
    return el('input', {
      class: 'input',
      value: valStr,
      disabled,
      placeholder: f.rule === 'required' ? `请输入${f.label}（必填）` : `请输入${f.label}`,
    });
  }

  function fieldLabelNode(text, required = false) {
    return el('label', {}, text, required ? el('span', { class: 'text-danger' }, ' *') : null);
  }

  const camCtrl = createCamController({
    onCapture: (b64) => { photoB64 = b64; },
  });

  function releaseCamOnly() {
    camCtrl.release();
  }

  function stopCam() {
    clearTimeout(searchTimer);
    clearTimeout(countsTimer);
    countsTimer = null;
    releaseCamOnly();
    if (detachScanner) { detachScanner(); detachScanner = null; }
    if (detachHwReader) { detachHwReader(); detachHwReader = null; }
    if (readerPill) { readerPill.destroy(); readerPill = null; }
    if (unsubSse) { unsubSse(); unsubSse = null; }
    if (onKeyHandler) { document.removeEventListener('keydown', onKeyHandler); onKeyHandler = null; }
  }
  state.cleanup = stopCam;

  function closeWorkbench(focusInput = false) {
    releaseCamOnly();
    photoB64 = null;
    activeWizard = null;
    workbench.replaceChildren();
    workbench.hidden = true;
    if (focusInput) setTimeout(() => input.focus(), 20);
  }

  function renderCamControls(area, existingPhotoUrl) {
    camCtrl.mount(area, existingPhotoUrl);
  }

  const HEALTH_OPTIONS = ['良好', '过敏史', '慢性病', '需重点关注'];

  function toDatetimeLocal(val) {
    const raw = String(val || '').trim();
    if (!raw) {
      const sh = fmtDT(new Date().toISOString());
      const sm = sh.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})/);
      if (sm) return `${sm[1]}T${sm[2]}`;
      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}`;
    }
    if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw)) {
      const sh = fmtDT(raw);
      const sm = sh.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})/);
      if (sm) return `${sm[1]}T${sm[2]}`;
    }
    const m = raw.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})/);
    if (m) return `${m[1]}T${m[2]}`;
    return raw.slice(0, 16);
  }

  function fromDatetimeLocal(val) {
    const raw = String(val || '').trim();
    if (!raw) return '';
    const m = raw.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::(\d{2}))?/);
    if (m) {
      const dt = new Date(`${m[1]}T${m[2]}:${m[3] || '00'}+08:00`);
      if (!Number.isNaN(dt.getTime())) return dt.toISOString();
    }
    return raw.replace('T', ' ').slice(0, 19);
  }

  function bedText(d) {
    if (!d) return '';
    if (d.bed_name) return d.bed_name;
    if (d.dorm_bed_name) return d.dorm_bed_name;
    const no = Number(d.bed_no || d.dorm_bed_no || 0);
    return no > 0 ? `${no}号床` : '';
  }

  function dormFullLabel(d) {
    if (!d) return '未分配';
    const base = `${d.campus ? d.campus + ' · ' : ''}${d.building} ${d.floor}层 ${d.room}`;
    const bt = bedText(d);
    return bt ? `${base} · ${bt}` : base;
  }

  function parseReceipts(stu) {
    if (!stu) return { deposit_receipt: false, dorm_receipt: false, signed: false, promise_no: '' };
    let obj = stu.receipts;
    if (!obj && stu.receipts_json) {
      try { obj = typeof stu.receipts_json === 'string' ? JSON.parse(stu.receipts_json) : stu.receipts_json; } catch { obj = {}; }
    }
    obj = obj && typeof obj === 'object' ? obj : {};
    return {
      deposit_receipt: Boolean(obj.deposit_receipt),
      dorm_receipt: Boolean(obj.dorm_receipt),
      signed: Boolean(obj.signed),
      promise_no: String(obj.promise_no || '').trim(),
    };
  }

  function seatLabel(obj) {
    if (!obj) return '';
    const seatNo = obj.seat_no || (obj.seat && obj.seat.seat_no) || '';
    if (!seatNo) return '';
    const roomName = obj.classroom_name || (obj.seat && obj.seat.classroom_name) || '';
    return roomName ? `${roomName} · ${seatNo}号座` : `${seatNo}号座`;
  }

  function buildHealthChips(inp, disabled = false) {
    if (disabled) return null;
    return el('div', { class: 'row gap-1 mt-1', style: 'flex-wrap:wrap' },
      ...HEALTH_OPTIONS.map(opt => el('button', {
        type: 'button',
        class: inp.value.trim() === opt ? 'qp-btn is-active' : 'qp-btn',
        onclick: () => {
          inp.value = opt;
          inp.dispatchEvent(new Event('input'));
        },
      }, opt))
    );
  }

  function showNoPermissionCreateCard(queryText = '') {
    releaseCamOnly();
    photoB64 = null;
    activeWizard = null;
    sfx('warn');
    const card = el('section', { class: 'panel stack-sm' },
      el('div', { class: 'fee-gate-lock' },
        el('div', { class: 'row gap-2' },
          icon('shield-alert', 20),
          el('strong', {}, '信息库里没有该学员')
        ),
        el('p', { class: 'muted', style: 'margin:0' },
          `未查询到${queryText ? `「${queryText}」` : '该'}学员信息。信息库里没有该学员，请联系有『新建学员』权限的老师录入信息后再缴费报到。`
        ),
        el('div', { class: 'row gap-2' },
          btn('返回继续搜索', { size: 'sm', variant: 'outline', iconName: 'search', onClick: () => closeWorkbench(true) })
        )
      )
    );
    workbench.hidden = false;
    workbench.replaceChildren(card);
    pageEnter(card);
  }

  function showMatchListCard(queryText, matches, scannedCard = null) {
    releaseCamOnly();
    photoB64 = null;
    activeWizard = null;
    const list = el('div', { class: 'checkin-match-list' }, ...matches.map(s => el('button', {
      type: 'button',
      class: 'checkin-match-card',
      onclick: () => {
        sfx('ok');
        openWizard(s.id, defaultStartStepFor(s), Boolean(scannedCard), scannedCard);
      },
    },
      el('div', { class: 'row-between' },
        el('strong', {}, `${s.name}（${s.sex || '未知'}）${s.report_no ? ` · ${s.report_no}` : ''}`),
        pill(s.fee_ok ? '费用已齐' : '缴费未齐', s.fee_ok ? 'ok' : 'warn')
      ),
      el('div', { class: 'muted-sm num' }, `手机：${s.phone || '未填'} · ${s.has_idcard === false || !s.idcard_mask ? '未采身份证' : s.idcard_mask}`),
      el('div', { class: 'row gap-1' },
        pill(s.campus || '未分校区', 'neutral'),
        pill(s.class_name || '未分班', 'neutral'),
        s.lodging ? pill(s.lodging === '走读' ? '走读' : `住宿${s.room_type ? `·${s.room_type}` : ''}`, s.lodging === '走读' ? 'neutral' : 'info') : null,
        pill(s.status, statusTone(s.status))
      )
    )));
    const card = el('section', { class: 'panel stack-sm' },
      el('div', { class: 'panel-head', style: 'margin-bottom:0' },
        el('div', {},
          el('h2', { class: 'panel-title' }, `匹配到 ${matches.length} 位学员`),
          el('p', { class: 'panel-sub' }, `搜索词「${queryText}」命中多名学员，请点击对应卡片办理报到`)
        ),
        btn('收起', { size: 'sm', variant: 'ghost', iconName: 'x', onClick: () => closeWorkbench(true) })
      ),
      list
    );
    workbench.hidden = false;
    workbench.replaceChildren(card);
    pageEnter(card);
  }

  /* ---- 新生建档卡（支持带身份证 或 无身份证+手机号+性别预建档） ---- */
  function openNewStudentCard(idcard = '', sex = '', prefillName = '', prefillPhone = '', scannedCard = null) {
    releaseCamOnly();
    photoB64 = null;
    if (!has('student.create')) {
      showNoPermissionCreateCard(prefillName || prefillPhone || idcard);
      toast('信息库里没有该学员，请联系有『新建学员』权限的老师录入信息后再缴费报到', 'warn', { duration: 4500 });
      return;
    }
    const idInp = el('input', { class: 'input num', value: idcard || '', maxlength: 18, placeholder: '可选：18 位身份证号（无身份证时需填性别+手机号）' });
    const idHint = el('div', { class: 'idcard-hint', 'aria-live': 'polite' });
    const sexSelNew = el('select', { class: 'select', 'aria-label': '性别' },
      el('option', { value: '' }, '请选择性别'),
      el('option', { value: '男', selected: sex === '男' }, '男'),
      el('option', { value: '女', selected: sex === '女' }, '女')
    );
    let sexTouched = Boolean(sex);
    sexSelNew.addEventListener('change', () => { sexTouched = true; });
    const syncIdHint = () => {
      const val = idInp.value.trim();
      if (!val) {
        idHint.textContent = '未采身份证：可先填姓名 + 性别 + 11 位手机号预建档，到校后可再补录';
        idHint.className = 'idcard-hint';
        return;
      }
      const h = idcardStatusHint(val);
      idHint.textContent = h.msg;
      idHint.className = h.tone === 'ok' ? 'idcard-hint is-ok' : (h.tone === 'danger' ? 'idcard-hint is-err' : 'idcard-hint');
      if (h.valid && h.gender && !sexTouched) sexSelNew.value = h.gender;
    };
    idInp.addEventListener('input', syncIdHint);
    syncIdHint();

    const nm = el('input', { class: 'input', value: prefillName || '', placeholder: '真实姓名（必填）' });
    const ph = el('input', { class: 'input num', value: prefillPhone || '', placeholder: '11 位手机号（必填）' });
    const repNo = el('input', { class: 'input num', placeholder: '留空则报到时自动生成（如 01001张）' });
    const cType = el('input', { class: 'input', placeholder: '课型（可选，如全程班/冲刺班）' });
    const eth = el('input', { class: 'input', value: (scannedCard && scannedCard.ethnicity) || '', placeholder: '民族（可选，如汉族）' });
    const sch = el('input', { class: 'input', placeholder: '学校（可选）' });
    const origMaj = el('input', { class: 'input', placeholder: '原专业（可选）' });
    const grd = el('input', { class: 'input', placeholder: '年级（可选，如2026届）' });
    const c2n = el('input', { class: 'input', placeholder: '家长/备用联系人姓名（可选）' });
    const c2p = el('input', { class: 'input num', placeholder: '备用联系电话（可选）' });
    const maj = el('input', { class: 'input', placeholder: '报考专业（可选）' });
    const lodgDef = getFieldDef('lodging');
    const lodgOpts = parseFieldOptions(lodgDef).length ? parseFieldOptions(lodgDef) : ['住宿', '走读'];
    const lodgSel = el('select', { class: 'select', 'aria-label': '是否住宿' },
      el('option', { value: '' }, '未注明'),
      ...lodgOpts.map(o => el('option', { value: o }, o))
    );
    const rtDef = getFieldDef('room_type');
    const rtOpts = parseFieldOptions(rtDef).length ? parseFieldOptions(rtDef) : DEFAULT_ROOM_TYPES;
    const rtSel = el('select', { class: 'select', 'aria-label': '意向房型' },
      el('option', { value: '' }, '未指定房型'),
      ...rtOpts.map(o => el('option', { value: o }, o))
    );
    lodgSel.addEventListener('change', () => {
      const walkin = lodgSel.value === '走读';
      rtSel.disabled = walkin;
      if (walkin) rtSel.value = '';
    });
    const hlth = el('input', { class: 'input', placeholder: '健康状况（如良好 / 过敏史 / 慢性病）' });
    const reqs = el('input', { class: 'input', placeholder: '其它说明 / 学生诉求（如靠窗/下铺/同舍等）' });
    const arrInp = el('input', { class: 'input num', type: 'datetime-local', value: toDatetimeLocal('') });
    const cp = classCombo('', cachedCampuses, '选已有校区或输入新校区');
    const cl = classCombo('', cachedClasses, '选已有班级或输入新班级');
    const rcDep = el('input', { type: 'checkbox' });
    const rcDorm = el('input', { type: 'checkbox' });
    const rcSign = el('input', { type: 'checkbox' });
    const rcPromiseNoNew = el('input', {
      type: 'text',
      class: 'input input-sm num promise-no-input',
      maxlength: 40,
      placeholder: '填写纸质承诺书编号',
      'aria-label': '纸质承诺书编号',
      oninput: () => { if (rcPromiseNoNew.value.trim()) rcSign.checked = true; },
    });
    const newDepBadge = el('span', { class: 'promise-report-badge num' });
    const newDormBadge = el('span', { class: 'promise-report-badge num' });
    const syncNewRepBadges = () => {
      const no = repNo.value.trim();
      const txt = no ? `报到号：${no}` : '报到号：确认建档后自动生成';
      newDepBadge.textContent = txt;
      newDormBadge.textContent = txt;
      newDepBadge.classList.toggle('is-ready', Boolean(no));
      newDormBadge.classList.toggle('is-ready', Boolean(no));
    };
    repNo.addEventListener('input', syncNewRepBadges);
    syncNewRepBadges();
    const camArea = el('div');

    const customNewFields = getCheckinCustomFields().map(f => ({
      def: f,
      ctrl: buildDynamicControl(f, '', false),
    }));

    const submit = btn('确认建档并进入下一步', {
      iconName: 'check',
      onClick: () => runAction(submit, async () => {
        const ic = idInp.value.trim().toUpperCase();
        const phoneVal = ph.value.trim();
        const sexVal = sexSelNew.value;
        if (!nm.value.trim()) throw new Error('请填写学员姓名');
        if (!ic && (!/^1[3-9]\d{9}$/.test(phoneVal) || !sexVal)) {
          throw new Error('无身份证号时，请填写正确的 11 位手机号并选择性别');
        }
        const extra = {};
        for (const cf of customNewFields) {
          const v = cf.ctrl.value.trim();
          if (cf.def.rule === 'required' && !v) throw new Error(`请填写必填项：${cf.def.label}`);
          if (v) extra[cf.def.key] = v;
        }
        try {
          return await api('/api/checkin/confirm', {
            idcard: ic,
            sex: sexVal,
            name: nm.value.trim(),
            phone: phoneVal,
            report_no: repNo.value.trim(),
            course_type: cType.value.trim(),
            ethnicity: eth.value.trim(),
            school: sch.value.trim(),
            orig_major: origMaj.value.trim(),
            grade: grd.value.trim(),
            lodging: lodgSel.value,
            room_type: lodgSel.value === '走读' ? '' : rtSel.value,
            receipts: {
              deposit_receipt: rcDep.checked,
              dorm_receipt: rcDorm.checked,
              signed: rcSign.checked,
              promise_no: rcPromiseNoNew.value.trim(),
            },
            contact2_name: c2n.value.trim(),
            contact2_phone: c2p.value.trim(),
            major: maj.value.trim(),
            health_status: hlth.value.trim(),
            requests: reqs.value.trim(),
            arrived_at: fromDatetimeLocal(arrInp.value),
            campus: cp.input.value.trim(),
            class_name: cl.input.value.trim(),
            extra,
            photo_b64: photoB64,
          });
        } catch (e) {
          sfx('err');
          throw e;
        }
      }, {
        onDone: (r) => {
          if (!r) return;
          photoB64 = null;
          invalidateMetaCache('classes');
          invalidateMetaCache('campuses');
          bumpPhoto(r.student.id);
          sfx('ok');
          toast(`${r.student.name} 已建档${r.student.report_no ? ` · 报到号 ${r.student.report_no}` : ''}`, 'ok');
          loadQueueCounts();
          loadList(false, true);
          openWizard(r.student.id, defaultStartStepFor(r.student));
        },
      }),
    });
    const onEnter = (e) => { if (e.key === 'Enter') { e.preventDefault(); submit.click(); } };
    [nm, ph, idInp, repNo, cType, eth, sch, origMaj, grd, cp.input, cl.input, c2n, c2p, maj, hlth, reqs].forEach(x => x.addEventListener('keydown', onEnter));

    const card = el('section', { class: 'panel stack' },
      el('div', { class: 'panel-head', style: 'margin-bottom:0' },
        el('div', {},
          el('h2', { class: 'panel-title' }, '信息库无此学员 — 现场新增建档'),
          el('p', { class: 'panel-sub' }, idcard ? `已识别身份证号${prefillName ? `及姓名「${prefillName}」` : ''}，可完善资料后直接进入缴费报到` : '支持刷/填 18 位身份证，或仅凭「姓名 + 性别 + 11位手机号」预建档')
        ),
        btn('取消', { size: 'sm', variant: 'ghost', iconName: 'x', onClick: () => closeWorkbench(true) })
      ),
      el('div', { class: 'grid-2' },
        el('div', { class: 'field' }, el('label', {}, '身份证号（可选）'), idInp, idHint),
        el('div', { class: 'field' }, el('label', {}, '性别（无身份证时必填）'), sexSelNew),
        el('div', { class: 'field' }, el('label', {}, '真实姓名（必填）'), nm),
        el('div', { class: 'field' }, el('label', {}, '手机号（二次确认）'), ph),
        el('div', { class: 'field' }, el('label', {}, '报到号'), repNo),
        el('div', { class: 'field' }, el('label', {}, '校区'), cp),
        el('div', { class: 'field' }, el('label', {}, '班级'), cl),
        el('div', { class: 'field' }, el('label', {}, '是否住宿'), lodgSel),
        el('div', { class: 'field' }, el('label', {}, '意向房型'), rtSel),
        el('div', { class: 'field' }, el('label', {}, '课型'), cType),
        el('div', { class: 'field' }, el('label', {}, '民族'), eth),
        el('div', { class: 'field' }, el('label', {}, '学校'), sch),
        el('div', { class: 'field' }, el('label', {}, '原专业'), origMaj),
        el('div', { class: 'field' }, el('label', {}, '年级'), grd),
        el('div', { class: 'field' }, el('label', {}, '报考专业'), maj),
        el('div', { class: 'field' }, el('label', {}, '第二联系人姓名'), c2n),
        el('div', { class: 'field' }, el('label', {}, '第二联系人电话'), c2p),
        el('div', { class: 'field' }, el('label', {}, '到校时间'), arrInp),
        el('div', { class: 'field' }, el('label', {}, '健康状况'), hlth, buildHealthChips(hlth)),
        el('div', { class: 'field' }, el('label', {}, '其它说明 / 学生诉求'), reqs),
        ...customNewFields.map(cf => el('div', { class: 'field' }, fieldLabelNode(cf.def.label, cf.def.rule === 'required'), cf.ctrl))
      ),
      el('div', { class: 'checkin-promise-card' },
        el('strong', { class: 'muted-sm' }, '📋 承诺书与票据核验：'),
        el('div', { class: 'promise-check-item' },
          el('label', { class: 'promise-check-lbl' }, rcSign, el('span', {}, '已签纸质承诺书')),
          rcPromiseNoNew
        ),
        el('div', { class: 'promise-check-item' },
          el('label', { class: 'promise-check-lbl' }, rcDep, el('span', {}, '已领押金票据')),
          newDepBadge
        ),
        el('div', { class: 'promise-check-item' },
          el('label', { class: 'promise-check-lbl' }, rcDorm, el('span', {}, '已领住宿票据')),
          newDormBadge
        )
      ),
      camArea,
      el('div', { class: 'row' }, submit)
    );
    workbench.hidden = false;
    workbench.replaceChildren(card);
    renderCamControls(camArea, '');
    if (scannedCard && scannedCard.photo_b64) {
      cardPhotoToJpegB64(scannedCard.photo_b64).then((conv) => {
        if (conv && document.contains(camArea)) {
          photoB64 = conv.b64;
          camCtrl.setPreview(conv.dataUrl, '已从身份证读取证件照');
        }
      });
    }
    pageEnter(card);
    (prefillName ? ph : nm).focus();
  }

  /* ---- 一站式流水线 / 专岗单屏向导 ---- */
  async function openWizard(sid, startStep = '', fromScan = false, pendingCard = null) {
    releaseCamOnly();
    photoB64 = null;
    let detail;
    try {
      const [d, cls, cps, prs] = await Promise.all([
        api('/api/student/detail', { id: sid }),
        getClasses().catch(() => []),
        getCampuses().catch(() => []),
        has(['fee.record', 'fee.edit']) ? getFeePresets().catch(() => []) : Promise.resolve([]),
        cachedFields.length ? Promise.resolve() : loadStudentFields(),
      ]);
      detail = d;
      cachedClasses = cls;
      cachedCampuses = cps;
      cachedPresets = prs;
    } catch (e) { toast(e.message, 'err'); return; }

    const s = detail.student;
    if (fromScan && ['离校办理中', '已离校'].includes(s.status)) {
      sfx('warn');
      toast(`${s.name} 当前状态为「${s.status}」，不能重复报到`, 'warn', { duration: 4000 });
    }

    let smsNotified = false;
    let justCheckedIn = false;
    let pendingScanCard = pendingCard || null;
    let currentRegisterFill = null;

    const doneMap = {
      register: () => Boolean(detail.student.checkin_at),
      fees: () => Boolean(detail.fee_ok),
      dorm: () => Boolean(detail.dorm) || detail.student.lodging === '走读',
      supplies: () => (detail.supplies || []).some(x => x.status === '已领'),
      books: () => (detail.books || []).some(x => x.count > 0),
      card: () => Boolean((detail.water_card && detail.water_card.card_no) || detail.student.water_card_no),
      sms: () => smsNotified,
    };

    const getVisibleSteps = () => {
      const activeSt = getActiveStationDef();
      const base = activeSt ? [activeSt] : effectiveStations;
      return base.map(d => ({ ...d, done: doneMap[d.key] || (() => false) }));
    };

    let steps = getVisibleSteps();
    const initialWanted = normalizeStationKey(startStep) || defaultStartStepFor(s);
    let curStep = steps.some(x => x.key === initialWanted) ? initialWanted : steps[0].key;
    const stepBar = el('div', { class: 'stepper' });
    const wizardStationHost = el('div');
    const feeBanner = el('div');
    const stepBody = el('div');
    const headTitle = el('h2', { class: 'panel-title', style: 'font-size:1.1rem' }, '');
    const headBadges = el('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap' });
    const stepOverride = {}; // { register: reason, dorm: reason, supplies: reason, books: reason, card: reason }

    function isGateLocked(stepKey) {
      if (stepKey === 'dorm') {
        const fl = resolveFeeFlags(detail);
        if (fl.isWalkin) return false;
        return !fl.lodging_paid && state.settings.fee_gate_strict !== '0' && !stepOverride.dorm;
      }
      return !detail.fee_ok && state.settings.fee_gate_strict !== '0' && !stepOverride[stepKey];
    }

    function overridePayload(stepKey) {
      const reason = stepOverride[stepKey];
      return reason ? { override_fee: true, override_reason: reason } : {};
    }

    function goPayFee() {
      if (pureFinanceStation || steps.some(x => x.key === 'fees')) {
        switchStep('fees');
      } else {
        navigate('#fees', { tab: 'tuition', sid: detail.student.id });
      }
    }

    function renderFeeBanner() {
      const fl = resolveFeeFlags(detail);
      if (!fl.tuition_paid) {
        feeBanner.replaceChildren(el('div', { class: 'fee-gate-banner is-unpaid' },
          el('div', { class: 'row gap-2' },
            icon('alert-triangle', 16),
            el('span', {}, '学费未交清：不能办理报到，请提示学生先去财务交费')
          ),
          btn('去财务交费', { size: 'sm', variant: 'outline', iconName: 'wallet', onClick: goPayFee })
        ));
      } else if (!fl.isWalkin && !fl.lodging_paid) {
        feeBanner.replaceChildren(el('div', { class: 'fee-gate-banner is-unpaid' },
          el('div', { class: 'row gap-2' },
            icon('alert-triangle', 16),
            el('span', {}, '学费已交清 · 住宿费未交清（住宿生不能分宿舍，请先去财务交住宿费）')
          ),
          btn('去财务交住宿费', { size: 'sm', variant: 'outline', iconName: 'wallet', onClick: goPayFee })
        ));
      } else if (detail.fee_ok) {
        feeBanner.replaceChildren(el('div', { class: 'fee-gate-banner is-paid' },
          el('div', { class: 'row gap-2' },
            icon('check-circle', 16),
            el('span', {}, fl.isWalkin
              ? '学费已交清（走读生免住宿费），可依次办理：领取物资 → 领取教材 → 校园卡办理'
              : '费用已交清，可依次办理：分配宿舍 → 领取物资 → 领取教材 → 校园卡办理')
          )
        ));
      } else {
        feeBanner.replaceChildren(el('div', { class: 'fee-gate-banner is-unpaid' },
          el('div', { class: 'row gap-2' },
            icon('alert-triangle', 16),
            el('span', {}, '学费已交清，但仍有必缴项未齐，请先交清后再办理后续环节')
          ),
          btn('去缴费', { size: 'sm', variant: 'outline', iconName: 'wallet', onClick: goPayFee })
        ));
      }
    }

    function renderHardStopGate({ title, desc, payLabel = '先去财务交费', overrideBtnLabel = '校长紧急特批放行（需填原因）', stepKey, onUnlocked, extraActions = [] }) {
      const reasonInp = el('input', { class: 'input input-sm', placeholder: '请输入特批放行原因（必填，如领导批示/助学贷款）' });
      const overrideBox = el('div', { class: 'row gap-2 mt-2', hidden: true },
        reasonInp,
        btn('确认特批放行', {
          size: 'sm',
          variant: 'outline',
          iconName: 'shield-check',
          onClick: () => {
            const rs = reasonInp.value.trim();
            if (!rs) { toast('请填写特批放行原因', 'warn'); reasonInp.focus(); return; }
            stepOverride[stepKey] = rs;
            toast(`已开启本步骤特批放行：${rs}`, 'warn');
            if (onUnlocked) onUnlocked(rs);
            else switchStep(stepKey);
          },
        })
      );
      const canOv = canOverrideFee();
      return el('div', { class: 'gate-hard-stop' },
        el('div', { class: 'gate-hard-stop-title' },
          icon('shield-alert', 20),
          el('span', {}, title)
        ),
        desc ? el('div', { class: 'gate-hard-stop-desc' }, desc) : null,
        el('div', { class: 'gate-hard-stop-actions' },
          btn(payLabel, { size: 'sm', iconName: 'wallet', onClick: goPayFee }),
          canOv ? btn(overrideBtnLabel, {
            size: 'sm',
            variant: 'outline',
            iconName: 'shield-alert',
            onClick: () => { overrideBox.hidden = !overrideBox.hidden; if (!overrideBox.hidden) reasonInp.focus(); },
          }) : null,
          ...extraActions.filter(Boolean)
        ),
        canOv ? overrideBox : null
      );
    }

    function renderFeeGateLock(stepKey, stepLabel, customTitle = '', customDesc = '') {
      const prevIdx = steps.findIndex(x => x.key === stepKey) - 1;
      const nk = nextStepKey();
      return el('div', { class: 'stack-sm' },
        renderHardStopGate({
          title: customTitle || `当前未交清费用，暂不可办理「${stepLabel}」`,
          desc: customDesc || '系统已开启缴费门禁。请先完成必缴费用，或由具备「未缴特批放行」权限的老师填写原因后特批办理。',
          stepKey,
          overrideBtnLabel: '特批放行（需填原因）',
        }),
        el('div', { class: 'row-between' },
          prevIdx >= 0 ? btn('上一步', { size: 'sm', variant: 'outline', iconName: 'arrow-left', onClick: () => switchStep(steps[prevIdx].key) }) : el('span'),
          nk ? btn('跳过', { size: 'sm', variant: 'ghost', onClick: () => switchStep(nk) }) : null
        )
      );
    }

    function refreshHeadBadges() {
      const stu = detail.student;
      const fl = resolveFeeFlags(detail);
      const seatTxt = seatLabel(detail.seat) || seatLabel(stu);
      const wcNo = (detail.water_card && detail.water_card.card_no) || stu.water_card_no || '';
      headTitle.textContent = `${stu.name}（${stu.sex || '未知'} · ${stu.class_name || '未分班'}）`;
      headBadges.replaceChildren(...[
        stu.report_no ? pill(`报到号 ${stu.report_no}`, 'info') : null,
        pill(stu.status, statusTone(stu.status)),
        fl.isWalkin
          ? el('span', { class: 'badge-walkin' }, '走读生')
          : (stu.lodging || stu.room_type ? pill(`住宿${stu.room_type ? ` · ${stu.room_type}` : ''}`, 'info') : null),
        !fl.tuition_paid ? el('span', { class: 'badge-arrears-tuition' }, '欠学费·禁报到') : null,
        !fl.isWalkin && !fl.lodging_paid ? el('span', { class: 'badge-arrears-lodging' }, '欠住宿费·禁分宿') : null,
        stu.has_idcard === false ? pill('未采身份证', 'warn') : null,
        fl.tuition_paid && fl.lodging_paid && detail.fee_ok ? pill('必缴已齐', 'ok') : null,
        fl.isWalkin ? null : (detail.dorm ? pill(dormFullLabel(detail.dorm), 'info') : pill('未分宿', 'neutral')),
        seatTxt ? pill(`座位 ${seatTxt}`, 'info') : pill('未排座', 'neutral'),
        wcNo ? pill(`校园卡 ${wcNo}`, 'ok') : pill('未办校园卡', 'neutral'),
      ].filter(Boolean));
      renderFeeBanner();
    }

    function prevStepKey() {
      const idx = steps.findIndex(x => x.key === curStep);
      return idx > 0 ? steps[idx - 1].key : null;
    }

    function nextStepKey() {
      const idx = steps.findIndex(x => x.key === curStep);
      return idx >= 0 && idx < steps.length - 1 ? steps[idx + 1].key : null;
    }

    function renderPrevBtn() {
      const pk = prevStepKey();
      return pk ? btn('上一步', { size: 'sm', variant: 'outline', iconName: 'arrow-left', onClick: () => switchStep(pk) }) : el('span');
    }

    async function refreshDetail() {
      try {
        detail = await api('/api/student/detail', { id: sid }, undefined, { silent: true });
        refreshHeadBadges();
        renderStepBar();
      } catch (e) {
        toast(e.message || '刷新档案失败', 'err');
      }
    }

    function renderStepBar() {
      const single = isSingleStationMode();
      const stDef = getActiveStationDef();
      if (single && stDef) {
        stepBar.hidden = true;
        stepBar.replaceChildren();
        wizardStationHost.replaceChildren(el('div', { class: 'station-mode-bar', style: 'margin-bottom:10px' },
          el('div', { class: 'row gap-2', style: 'align-items:center' },
            el('span', { class: 'station-badge' }, icon(stDef.iconName, 14), el('span', {}, `当前工位：${stDef.stationName}`)),
            steps[0] && steps[0].done() ? pill('本工位已办结', 'ok') : pill('待办理', 'warn')
          ),
          !autoSingleStation ? btn('展开全流程步骤', { size: 'sm', variant: 'ghost', onClick: () => setLockedStation('') }) : null
        ));
        return;
      }
      stepBar.hidden = false;
      wizardStationHost.replaceChildren();
      stepBar.replaceChildren(...[
        ...steps.map((st, idx) => {
          const isDone = st.done();
          const isAct = st.key === curStep;
          return el('button', {
            type: 'button',
            class: ['step-btn', isAct ? 'is-active' : '', isDone && !isAct ? 'is-done' : ''].filter(Boolean).join(' '),
            title: `快捷键 Alt+${idx + 1}`,
            onclick: () => switchStep(st.key),
          },
            el('span', { class: 'step-num' }, isDone ? '✓' : String(idx + 1)),
            el('span', {}, st.label)
          );
        }),
        effectiveStations.length > 1 ? btn('锁定当前单工位', {
          size: 'sm',
          variant: 'ghost',
          title: '切换为专岗极速单屏模式，仅显示当前工位',
          onClick: () => setLockedStation(curStep),
        }) : null,
      ].filter(Boolean));
    }

    function advanceOrFinish() {
      if (isSingleStationMode()) {
        const stDef = getActiveStationDef();
        toast(`${detail.student.name}「${stDef ? stDef.label : '当前工位'}」已办结`, 'ok');
        if (autoNext) closeWorkbench(true);
        else switchStep(curStep);
        return;
      }
      const nk = nextStepKey();
      if (nk) { switchStep(nk); return; }
      toast(`${detail.student.name} 接待流程已完成`, 'ok');
      if (autoNext) closeWorkbench(true);
      else switchStep(curStep);
    }

    async function switchStep(rawKey) {
      const key = normalizeStationKey(rawKey) || rawKey;
      releaseCamOnly();
      currentRegisterFill = null;
      curStep = key;
      renderStepBar();
      const stu = detail.student;

      if (key === 'register') {
        const flags = resolveFeeFlags(detail);
        const canConfirm = has('student.edit') && ['已导入', '报到中'].includes(stu.status);
        const canEditPromise = has('student.edit');
        const tuitionGateOn = state.settings.tuition_gate_checkin !== '0' && state.settings.fee_gate_strict !== '0';
        const tuitionBlocked = canConfirm && tuitionGateOn && !flags.tuition_paid && !stepOverride.register;
        const missingId = !stu.has_idcard;
        const idFieldDef = getFieldDef('idcard');
        const idClosed = idFieldDef && idFieldDef.rule === 'closed';
        const idRequired = Boolean(idFieldDef && idFieldDef.rule === 'required');
        const idInp = el('input', {
          class: 'input num',
          value: '',
          maxlength: 18,
          disabled: !canConfirm || !missingId,
          placeholder: missingId ? '未采集身份证号，请刷卡或手录 18 位身份证号' : (stu.idcard_mask || '已采集身份证号'),
        });
        const idHint = el('div', { class: missingId ? 'idcard-hint is-err' : 'idcard-hint', 'aria-live': 'polite' },
          missingId ? '未采集身份证号，请刷卡或手录 18 位身份证号' : `已采集：${stu.idcard_mask || '—'}`
        );
        if (missingId && canConfirm) {
          idInp.addEventListener('input', () => {
            const v = idInp.value.trim();
            if (!v) {
              idHint.textContent = '未采集身份证号，请刷卡或手录 18 位身份证号';
              idHint.className = 'idcard-hint is-err';
              return;
            }
            const h = idcardStatusHint(v);
            idHint.textContent = h.msg;
            idHint.className = h.tone === 'ok' ? 'idcard-hint is-ok' : (h.tone === 'danger' ? 'idcard-hint is-err' : 'idcard-hint');
          });
        }
        const nm = el('input', { class: 'input', value: stu.name, disabled: !canConfirm });
        const ph = el('input', { class: 'input num', value: stu.phone || '', placeholder: '11 位手机号', disabled: !canConfirm });
        const repNo = el('input', { class: 'input num', value: stu.report_no || '', placeholder: '留空则确认报到时自动生成（如 01001张）', disabled: !canConfirm });
        const cp = classCombo(stu.campus || '', cachedCampuses, '选已有校区或输入新校区');
        const cl = classCombo(stu.class_name || '', cachedClasses, '选已有班级或输入新班级');
        cp.input.disabled = !canConfirm;
        cl.input.disabled = !canConfirm;

        // 是否住宿 & 房型
        const lodgDef = getFieldDef('lodging');
        const lodgOpts = parseFieldOptions(lodgDef).length ? parseFieldOptions(lodgDef) : ['住宿', '走读'];
        const curLodg = String(stu.lodging || '').trim();
        const lodgSel = el('select', { class: 'select', disabled: !canConfirm, 'aria-label': '是否住宿' },
          el('option', { value: '' }, '未注明'),
          ...lodgOpts.map(o => el('option', { value: o, selected: o === curLodg }, o)),
          curLodg && !lodgOpts.includes(curLodg) ? el('option', { value: curLodg, selected: true }, `${curLodg}（历史值）`) : null
        );
        const rtDef = getFieldDef('room_type');
        const rtOpts = parseFieldOptions(rtDef).length ? parseFieldOptions(rtDef) : DEFAULT_ROOM_TYPES;
        const curRt = normRoomTypeFE(stu.room_type);
        const rtSel = el('select', { class: 'select', disabled: !canConfirm || curLodg === '走读', 'aria-label': '意向房型' },
          el('option', { value: '' }, '未指定房型'),
          ...rtOpts.map(o => el('option', { value: o, selected: normRoomTypeFE(o) === curRt || o === curRt }, o)),
          curRt && !rtOpts.some(o => normRoomTypeFE(o) === curRt || o === curRt) ? el('option', { value: curRt, selected: true }, `${curRt}（历史值）`) : null
        );
        lodgSel.addEventListener('change', () => {
          const walkin = lodgSel.value === '走读';
          rtSel.disabled = !canConfirm || walkin;
          if (walkin) rtSel.value = '';
        });

        // 健康状况 & 其它说明（尊重 student_fields 动态配置）
        const hlthDef = getFieldDef('health_status');
        const hlthClosed = hlthDef && hlthDef.rule === 'closed';
        const hlthRequired = Boolean(hlthDef && hlthDef.rule === 'required');
        const hlth = (hlthDef && hlthDef.field_type === 'select')
          ? buildDynamicControl(hlthDef, stu.health_status || '', !canConfirm)
          : el('input', { class: 'input', value: stu.health_status || '', placeholder: '如良好 / 过敏史 / 慢性病 / 需重点关注', disabled: !canConfirm });

        const reqDef = getFieldDef('requests');
        const reqClosed = reqDef && reqDef.rule === 'closed';
        const reqRequired = Boolean(reqDef && reqDef.rule === 'required');
        const reqs = (reqDef && reqDef.field_type === 'select')
          ? buildDynamicControl(reqDef, stu.requests || '', !canConfirm)
          : el('input', { class: 'input', value: stu.requests || '', placeholder: '其它说明 / 学生诉求（如床位偏好等）', disabled: !canConfirm });

        // 自定义 category='checkin' 动态字段
        const existingExtra = parseExtraObj(stu);
        const customCheckinCtrls = getCheckinCustomFields().map(f => ({
          def: f,
          ctrl: buildDynamicControl(f, existingExtra[f.key] ?? '', !canConfirm),
        }));

        // 导入预置核对字段
        const cType = el('input', { class: 'input', value: stu.course_type || '', placeholder: '课型（如全程班/冲刺班）', disabled: !canConfirm });
        const eth = el('input', { class: 'input', value: stu.ethnicity || '', placeholder: '民族（如汉族）', disabled: !canConfirm });
        const sch = el('input', { class: 'input', value: stu.school || '', placeholder: '学校', disabled: !canConfirm });
        const origMaj = el('input', { class: 'input', value: stu.orig_major || '', placeholder: '原专业', disabled: !canConfirm });
        const grd = el('input', { class: 'input', value: stu.grade || '', placeholder: '年级', disabled: !canConfirm });
        const c2n = el('input', { class: 'input', value: stu.contact2_name || '', placeholder: '家长/备用联系人姓名', disabled: !canConfirm });
        const c2p = el('input', { class: 'input num', value: stu.contact2_phone || '', placeholder: '备用联系电话', disabled: !canConfirm });
        const maj = el('input', { class: 'input', value: stu.major || '', placeholder: '报考专业', disabled: !canConfirm });
        const arrInp = el('input', { class: 'input num', type: 'datetime-local', value: toDatetimeLocal(stu.arrived_at || stu.checkin_at || ''), disabled: !canConfirm });
        const rcs = parseReceipts(stu);
        const rcDep = el('input', { type: 'checkbox', checked: rcs.deposit_receipt, disabled: !canEditPromise });
        const rcDorm = el('input', { type: 'checkbox', checked: rcs.dorm_receipt, disabled: !canEditPromise });
        const rcSign = el('input', { type: 'checkbox', checked: rcs.signed, disabled: !canEditPromise });
        const rcPromiseNo = el('input', {
          type: 'text',
          class: 'input input-sm num promise-no-input',
          maxlength: 40,
          value: rcs.promise_no || '',
          disabled: !canEditPromise,
          placeholder: '填写纸质承诺书编号',
          'aria-label': '纸质承诺书编号',
          oninput: () => { if (rcPromiseNo.value.trim()) rcSign.checked = true; },
        });
        const depReportBadge = el('span', { class: 'promise-report-badge num' });
        const dormReportBadge = el('span', { class: 'promise-report-badge num' });
        const syncPromiseReportNo = () => {
          const curNo = (repNo.value || '').trim() || String(stu.report_no || '').trim();
          const txt = curNo ? `报到号：${curNo}` : '报到号：待确认报到生成';
          depReportBadge.textContent = txt;
          dormReportBadge.textContent = txt;
          depReportBadge.classList.toggle('is-ready', Boolean(curNo));
          dormReportBadge.classList.toggle('is-ready', Boolean(curNo));
        };
        repNo.addEventListener('input', syncPromiseReportNo);
        syncPromiseReportNo();
        const camArea = el('div');
        const canUndo = has('student.edit') && stu.status === '报到中' && !detail.fees.length && !detail.dorm && !detail.supplies.length && !detail.books.length && !detail.att.length && !detail.leaves.length;

        const confirmLabel = stu.status === '已导入'
          ? (stu.report_no ? '确认完成报到' : '确认报到并生成报到号')
          : '保存现场采集';
        const confirmBtn = canConfirm ? btn(confirmLabel, {
          iconName: 'check',
          disabled: tuitionBlocked,
          title: tuitionBlocked ? '学费未交清，不能办理报到' : '',
          onClick: () => runAction(confirmBtn, async () => {
            if (tuitionBlocked) {
              throw new Error('学费未交清，请提示学生先去财务交费（不能办理报到）');
            }
            if (!idClosed && idRequired && missingId && !idInp.value.trim()) {
              throw new Error(`请填写必填项：${(idFieldDef && idFieldDef.label) || '身份证号'}`);
            }
            if (!hlthClosed && hlthRequired && !hlth.value.trim()) {
              throw new Error(`请填写必填项：${(hlthDef && hlthDef.label) || '健康状况'}`);
            }
            if (!reqClosed && reqRequired && !reqs.value.trim()) {
              throw new Error(`请填写必填项：${(reqDef && reqDef.label) || '其它说明'}`);
            }
            const nextExtra = { ...existingExtra };
            for (const cf of customCheckinCtrls) {
              const v = cf.ctrl.value.trim();
              if (cf.def.rule === 'required' && !v) {
                throw new Error(`请填写必填项：${cf.def.label}`);
              }
              nextExtra[cf.def.key] = v;
            }
            const payload = {
              student_id: stu.id,
              name: nm.value.trim(),
              phone: ph.value.trim(),
              report_no: repNo.value.trim(),
              course_type: cType.value.trim(),
              ethnicity: eth.value.trim(),
              school: sch.value.trim(),
              orig_major: origMaj.value.trim(),
              grade: grd.value.trim(),
              lodging: lodgSel.value,
              room_type: lodgSel.value === '走读' ? '' : rtSel.value,
              receipts: {
                deposit_receipt: rcDep.checked,
                dorm_receipt: rcDorm.checked,
                signed: rcSign.checked,
                promise_no: rcPromiseNo.value.trim(),
              },
              contact2_name: c2n.value.trim(),
              contact2_phone: c2p.value.trim(),
              major: maj.value.trim(),
              health_status: hlthClosed ? (stu.health_status || '') : hlth.value.trim(),
              requests: reqClosed ? (stu.requests || '') : reqs.value.trim(),
              arrived_at: fromDatetimeLocal(arrInp.value),
              campus: cp.input.value.trim(),
              class_name: cl.input.value.trim(),
              extra: nextExtra,
              photo_b64: photoB64,
              ...overridePayload('register'),
            };
            if (missingId && idInp.value.trim()) payload.idcard = idInp.value.trim().toUpperCase();
            try {
              return await api('/api/checkin/confirm', payload);
            } catch (e) {
              sfx('err');
              throw e;
            }
          }, {
            onDone: async (r) => {
              if (!r) return;
              photoB64 = null;
              justCheckedIn = true;
              invalidateMetaCache('classes');
              invalidateMetaCache('campuses');
              bumpPhoto(stu.id);
              sfx('ok');
              if (r.fee_ok) celebrate();
              const rNo = (r.student && r.student.report_no) || '';
              const sSeat = seatLabel(detail.seat) || seatLabel(r.student);
              toast(`${r.student.name} 报到已确认${rNo ? ` · 报到号 ${rNo}` : ''}${sSeat ? ` · 座位 ${sSeat}` : ''}`, 'ok');
              await refreshDetail();
              loadQueueCounts();
              loadList(false, true);
              await switchStep('register');
            },
          }),
        }) : null;
        if (canConfirm && !tuitionBlocked) {
          [idInp, nm, ph, repNo, cType, eth, sch, origMaj, grd, c2n, c2p, maj, cp.input, cl.input].forEach(x => x.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') { e.preventDefault(); confirmBtn.click(); }
          }));
        }

        // 预排教室与座位展示（座位已在「班级管理 → 指排座位」预排）
        const curSeatTxt = seatLabel(detail.seat) || seatLabel(stu);
        const preSeatBar = el('div', { class: 'row-between', style: 'padding:10px 14px;border:1px solid var(--border);border-radius:var(--radius);background:var(--muted);flex-wrap:wrap;gap:8px' },
          el('div', { class: 'row gap-2', style: 'align-items:center;flex-wrap:wrap' },
            icon('grid', 15),
            el('span', { class: 'muted-sm' }, '预排教室座位：'),
            curSeatTxt ? pill(curSeatTxt, 'info') : pill('暂未排座', 'neutral')
          ),
          !curSeatTxt && has('classroom.assign') ? btn('去班级管理指排座位', {
            size: 'sm', variant: 'outline', iconName: 'grid',
            onClick: () => navigate('#class-hub', { tab: 'seats', class_name: stu.class_name || '', campus: stu.campus || '' }),
          }) : null
        );

        // 报到号英雄展示卡（刚报到成功或已生成报到号时展示）
        const nkAfterInfo = nextStepKey();
        const nkDef = nkAfterInfo ? steps.find(x => x.key === nkAfterInfo) : null;
        const reportHero = (justCheckedIn || stu.report_no) ? el('div', { class: 'report-no-hero' },
          el('div', { class: 'stack-sm', style: 'gap:4px' },
            el('div', { class: 'report-no-lbl' }, justCheckedIn ? '报到确认成功 · 系统已生成报到号' : '学员报到号'),
            el('div', { class: 'report-no-val num' }, stu.report_no || '已确认报到'),
            el('div', { class: 'report-no-meta' },
              `${stu.campus || '未分校区'} · ${stu.class_name || '未分班'} · ${flags.isWalkin ? '走读生（免住宿）' : `${stu.lodging || '住宿'}${stu.room_type ? ` · ${stu.room_type}` : ''}`}${curSeatTxt ? ` · 教室座位 ${curSeatTxt}` : ''}`
            )
          ),
          el('div', { class: 'row gap-2', style: 'flex-wrap:wrap' },
            btn('打印报到票据', { iconName: 'printer', onClick: () => printReceipt(detail) }),
            justCheckedIn && nkDef ? btn(`下一步：${nkDef.label}`, { variant: 'outline', iconName: 'arrow-right', onClick: () => switchStep(nkDef.key) }) : null,
            justCheckedIn ? btn('接待下一位', { variant: 'outline', iconName: 'check', onClick: () => closeWorkbench(true) }) : null
          )
        ) : null;

        // 报到后补充更新「承诺书与票据核验」按钮
        const savePromiseOnlyBtn = ((!canConfirm || stu.status !== '已导入') && canEditPromise) ? btn('保存承诺书与票据核验', {
          size: 'sm', variant: 'outline', iconName: 'check',
          onClick: (e) => runAction(e.currentTarget, () => api('/api/student/edit', {
            id: stu.id,
            name: stu.name,
            phone: stu.phone || '',
            campus: stu.campus || '',
            class_name: stu.class_name || '',
            receipts: {
              signed: rcSign.checked,
              deposit_receipt: rcDep.checked,
              dorm_receipt: rcDorm.checked,
              promise_no: rcPromiseNo.value.trim(),
            },
          }), {
            okMsg: '承诺书与票据核验已更新',
            onDone: async () => {
              sfx('ok');
              await refreshDetail();
              loadList(false, true);
            },
          }),
        }) : null;

        const idReadInlineBtn = (canConfirm && missingId && !idClosed) ? btn('刷身份证填入', {
          size: 'sm',
          variant: 'outline',
          iconName: 'scan-line',
          onClick: async () => {
            const r = await readIdCardNow();
            if (r.ok && r.card) {
              applyRegisterCard(r.card, true);
            } else {
              toast(r.error || '未检测到身份证，请放卡后重试', 'warn');
            }
          },
        }) : null;

        function applyRegisterCard(card, forcePhoto = false) {
          if (!card || !canConfirm) return;
          const filled = [];
          if (missingId && !idClosed && card.idcard) {
            idInp.value = String(card.idcard).trim().toUpperCase();
            idInp.dispatchEvent(new Event('input'));
            filled.push('身份证号');
          }
          if (card.ethnicity && !eth.value.trim()) {
            eth.value = card.ethnicity;
            filled.push('民族');
          }
          if (card.photo_b64 && (forcePhoto || (!detail.has_photo && !photoB64))) {
            cardPhotoToJpegB64(card.photo_b64).then((conv) => {
              if (conv && document.contains(camArea)) {
                photoB64 = conv.b64;
                camCtrl.setPreview(conv.dataUrl, '已从身份证读取证件照');
              }
            });
            filled.push('证件照');
          }
          sfx('ok');
          if (filled.length) {
            toast(`已读取身份证（${card.name || stu.name}）：自动填入${filled.join('、')}`, 'ok');
          } else {
            toast(`已识别身份证：${card.name || stu.name}`, 'ok');
          }
        }
        currentRegisterFill = canConfirm ? applyRegisterCard : null;

        stepBody.replaceChildren(el('div', { class: 'stack' },
          tuitionBlocked ? renderHardStopGate({
            title: '学费未交清，请提示学生先去财务交费（不能办理报到）',
            desc: '系统已启用报到前学费核验硬门禁，财务交清学费后自动解锁；仅校长或具备「未缴特批放行」权限的人员可填写原因紧急特批放行。',
            payLabel: '去财务交费',
            overrideBtnLabel: '校长紧急特批放行',
            stepKey: 'register',
          }) : null,
          stepOverride.register ? el('div', { class: 'notice', 'data-tone': 'warn' },
            el('div', { class: 'row-between' },
              el('span', {}, `已启用学费未缴紧急特批放行（原因：${stepOverride.register}）`),
              btn('取消特批', { size: 'sm', variant: 'ghost', onClick: () => { delete stepOverride.register; switchStep('register'); } })
            )
          ) : null,
          reportHero,
          preSeatBar,
          !canConfirm ? el('div', { class: 'notice', 'data-tone': 'info' }, `该生当前状态为「${stu.status}」，可直接打印报到票据、补勾承诺书与票据核验，或切换其他到校站点办理。`) : null,
          el('div', { class: 'grid-2' },
            !idClosed ? el('div', { class: 'field' },
              el('div', { class: 'row-between', style: 'gap:6px;align-items:center' },
                fieldLabelNode((idFieldDef && idFieldDef.label) || '身份证号', idRequired),
                idReadInlineBtn
              ),
              idInp,
              idHint
            ) : null,
            el('div', { class: 'field' }, fieldLabelNode('姓名', true), nm),
            el('div', { class: 'field' }, fieldLabelNode('手机号（二次确认）', true), ph),
            el('div', { class: 'field' }, el('label', {}, '报到号（留空自动生成）'), repNo),
            el('div', { class: 'field' }, el('label', {}, '面授校区'), cp),
            el('div', { class: 'field' }, el('label', {}, '面授班级'), cl),
            el('div', { class: 'field' }, el('label', {}, (lodgDef && lodgDef.label) || '是否住宿'), lodgSel),
            el('div', { class: 'field' }, el('label', {}, (rtDef && rtDef.label) || '意向房型'), rtSel),
            !hlthClosed ? el('div', { class: 'field' },
              fieldLabelNode((hlthDef && hlthDef.label) || '健康状况', hlthRequired),
              hlth,
              !(hlthDef && hlthDef.field_type === 'select') ? buildHealthChips(hlth, !canConfirm) : null
            ) : null,
            !reqClosed ? el('div', { class: 'field' }, fieldLabelNode((reqDef && reqDef.label) || '其它说明 / 学生诉求', reqRequired), reqs) : null,
            ...customCheckinCtrls.map(cf => el('div', { class: 'field' }, fieldLabelNode(cf.def.label, cf.def.rule === 'required'), cf.ctrl))
          ),
          el('details', { class: 'stack-sm', open: false },
            el('summary', { class: 'muted-sm', style: 'cursor:pointer;font-weight:600' }, '展开核对导入档案信息（课型 / 学校 / 原专业 / 报考专业 / 备用联系人 / 到校时间）'),
            el('div', { class: 'grid-2 mt-2' },
              el('div', { class: 'field' }, el('label', {}, '课型'), cType),
              el('div', { class: 'field' }, el('label', {}, '民族'), eth),
              el('div', { class: 'field' }, el('label', {}, '就读学校'), sch),
              el('div', { class: 'field' }, el('label', {}, '原专业'), origMaj),
              el('div', { class: 'field' }, el('label', {}, '年级'), grd),
              el('div', { class: 'field' }, el('label', {}, '报考专业'), maj),
              el('div', { class: 'field' }, el('label', {}, '第二联系人姓名'), c2n),
              el('div', { class: 'field' }, el('label', {}, '第二联系人电话'), c2p),
              el('div', { class: 'field' }, el('label', {}, '到校时间'), arrInp)
            )
          ),
          camArea,
          el('div', { class: 'checkin-promise-card' },
            el('div', { class: 'row-between', style: 'width:100%;flex-wrap:wrap;gap:8px' },
              el('strong', {}, '📋 承诺书与票据核验'),
              savePromiseOnlyBtn
            ),
            el('div', { class: 'promise-check-item' },
              el('label', { class: 'promise-check-lbl' }, rcSign, el('span', {}, '已签纸质承诺书')),
              rcPromiseNo
            ),
            el('div', { class: 'promise-check-item' },
              el('label', { class: 'promise-check-lbl' }, rcDep, el('span', {}, '已领押金票据')),
              depReportBadge
            ),
            el('div', { class: 'promise-check-item' },
              el('label', { class: 'promise-check-lbl' }, rcDorm, el('span', {}, flags.isWalkin ? '已领住宿票据（走读可不勾）' : '已领住宿票据')),
              dormReportBadge
            )
          ),
          el('div', { class: 'row-between' },
            el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' },
              confirmBtn,
              !canConfirm && nextStepKey() ? btn('下一步', { iconName: 'arrow-right', onClick: () => switchStep(nextStepKey()) }) : null
            ),
            canUndo ? btn('撤销报到', {
              size: 'sm', variant: 'destructive-outline', iconName: 'undo-2',
              onClick: async (e) => {
                const target = e && e.currentTarget;
                const ok = await askConfirm('撤销报到？', `将 ${stu.name} 退回「已导入」状态。`, { danger: true, ok: '确认撤销' });
                if (!ok) return;
                await runAction(target, () => api('/api/checkin/undo', { student_id: stu.id }), {
                  okMsg: '已撤销报到',
                  onDone: () => {
                    loadQueueCounts();
                    loadList(false, true);
                    closeWorkbench(true);
                  },
                });
              },
            }) : null
          )
        ));
        if (canConfirm) {
          renderCamControls(camArea, detail.has_photo ? photoUrl(stu.id, detail.photo_at) : '');
          if (pendingScanCard) {
            const cardToApply = pendingScanCard;
            pendingScanCard = null;
            applyRegisterCard(cardToApply, false);
          }
          if (!tuitionBlocked) setTimeout(() => (missingId && !idClosed && !idInp.value.trim() ? idInp : ph).focus(), 20);
        } else if (detail.has_photo) {
          camArea.replaceChildren(el('img', { class: 'photo-box', src: photoUrl(stu.id, detail.photo_at), alt: `${stu.name}照片` }));
        }
      } else if (key === 'fees') {
        const editor = mountFeeEditor({
          student: stu, fees: detail.fees, fee_ok: detail.fee_ok, dorm: detail.dorm, presets: cachedPresets,
          onSaved: async () => {
            await refreshDetail();
            loadQueueCounts();
            loadList(false, true);
          },
          onAssigned: async () => {
            await refreshDetail();
            loadQueueCounts();
            loadList(false, true);
          },
        });
        stepBody.replaceChildren(el('div', { class: 'stack-sm' },
          editor,
          el('div', { class: 'row-between', style: 'margin-top:4px' },
            renderPrevBtn(),
            nextStepKey() ? btn('下一步', { size: 'sm', variant: 'outline', iconName: 'arrow-right', onClick: () => switchStep(nextStepKey()) }) : btn('完成并接待下一位', { size: 'sm', iconName: 'check', onClick: () => closeWorkbench(true) })
          )
        ));
      } else if (key === 'sms') {
        stepBody.replaceChildren(skeletonRows(2));
        let pv;
        try {
          pv = await api('/api/sms/preview', { student_id: stu.id }, 'POST', { silent: true });
        } catch (e) {
          stepBody.replaceChildren(el('div', { class: 'text-danger' }, e.message || '加载短信预览失败'));
          return;
        }
        const smsSeatTxt = seatLabel(detail.seat) || seatLabel(stu);
        const msgBox = el('textarea', {
          class: 'textarea input',
          rows: 4,
          style: 'width:100%;min-height:92px;resize:vertical',
          value: pv.content || '',
          'aria-label': '报到通知短信内容',
        });
        const phoneVal = pv.phone || stu.phone || '';
        const logsWrap = el('div', { class: 'stack-sm' });
        const renderLogs = (logs) => {
          const list = (logs || []).slice(0, 5);
          if (!list.length) {
            logsWrap.replaceChildren(el('div', { class: 'muted-sm' }, '暂无该学员的发送 / 复制留痕记录'));
            return;
          }
          logsWrap.replaceChildren(
            el('div', { class: 'muted-sm', style: 'font-weight:600' }, `最近通知记录（${list.length} 条）`),
            ...list.map(lg => el('div', { class: 'row-between', style: 'padding:6px 10px;border:1px solid var(--border);border-radius:var(--radius);font-size:var(--text-sm)' },
              el('span', {}, `${fmtDT(lg.at)} · ${lg.provider || 'offline'} · ${lg.by || '—'}`),
              pill(lg.status === 'copied' ? '已复制' : (lg.status === 'sent' ? '已发送' : lg.status), lg.status === 'failed' ? 'danger' : 'ok')
            ))
          );
        };
        renderLogs(pv.recent_logs);

        const prevIdx = steps.findIndex(x => x.key === 'sms') - 1;
        stepBody.replaceChildren(el('div', { class: 'stack' },
          el('div', { class: 'sms-preview-box' },
            el('div', { class: 'row-between', style: 'flex-wrap:wrap;gap:8px;margin-bottom:8px' },
              el('div', { class: 'row gap-2', style: 'flex-wrap:wrap' },
                el('strong', {}, '报到完成通知短信'),
                pill(pv.configured ? `已启用 ${pv.provider}` : '未配置网关（可一键复制）', pv.configured ? 'ok' : 'warn'),
                smsSeatTxt ? pill(`已排座位 ${smsSeatTxt}`, 'info') : null
              ),
              el('span', { class: 'num muted-sm' }, phoneVal ? `接收手机：${phoneVal}` : '未填写手机号')
            ),
            !phoneVal ? el('div', { class: 'notice mb-2', 'data-tone': 'warn' }, '该学员尚未填写手机号，建议返回第一步补填后再发送短信通知。') : null,
            msgBox,
            el('div', { class: 'row gap-2 mt-2', style: 'flex-wrap:wrap' },
              btn('一键复制通知文案', {
                variant: 'outline', iconName: 'copy',
                onClick: (e) => runAction(e.currentTarget, async () => {
                  const text = msgBox.value.trim();
                  if (!text) throw new Error('通知内容不能为空');
                  let copied = false;
                  try {
                    if (navigator.clipboard && navigator.clipboard.writeText) {
                      await navigator.clipboard.writeText(text);
                      copied = true;
                    }
                  } catch {}
                  if (!has('sms.send')) {
                    if (!copied) toast('当前浏览器限制自动复制，请手动全选复制文案', 'warn');
                    return { localOnly: true };
                  }
                  return await api('/api/sms/send', { student_id: stu.id, mode: 'copy', content: text });
                }, {
                  okMsg: (ret) => (ret && ret.localOnly) ? '文案已复制到剪贴板（无短信留痕权限）' : '通知文案已复制并记录留痕',
                  onDone: async (ret) => {
                    if (ret && ret.localOnly) return;
                    smsNotified = true;
                    renderStepBar();
                    try {
                      const nextPv = await api('/api/sms/preview', { student_id: stu.id }, 'POST', { silent: true });
                      renderLogs(nextPv.recent_logs);
                    } catch {}
                  },
                }),
              }),
              has('sms.send') ? btn('发送短信通知', {
                iconName: 'check',
                onClick: (e) => {
                  if (!pv.configured) {
                    toast('尚未配置短信网关，请先使用一键复制或由校长在系统设置配置', 'warn', { duration: 4200 });
                    return;
                  }
                  if (!phoneVal) {
                    toast('该学员无手机号，请先回第一步补填', 'warn');
                    return;
                  }
                  runAction(e.currentTarget, () => api('/api/sms/send', { student_id: stu.id, mode: 'send', content: msgBox.value.trim() }), {
                    onDone: async (r) => {
                      if (!r) return;
                      if (r.ok && r.status !== 'failed') {
                        smsNotified = true;
                        toast('短信已提交发送', 'ok');
                      } else {
                        toast(r.error || '短信发送失败', 'err');
                      }
                      renderStepBar();
                      try {
                        const nextPv = await api('/api/sms/preview', { student_id: stu.id }, 'POST', { silent: true });
                        renderLogs(nextPv.recent_logs);
                      } catch {}
                    },
                  });
                },
              }) : null
            )
          ),
          logsWrap,
          el('div', { class: 'row-between' },
            prevIdx >= 0 ? btn('上一步', { size: 'sm', variant: 'outline', iconName: 'arrow-left', onClick: () => switchStep(steps[prevIdx].key) }) : el('span'),
            el('div', { class: 'row', style: 'gap:8px' },
              btn('打印报到票据', { variant: 'outline', iconName: 'printer', onClick: () => printReceipt(detail) }),
              btn('完成并接待下一位', { iconName: 'check', onClick: () => { toast(`${stu.name} 接待完成`, 'ok'); closeWorkbench(true); } })
            )
          )
        ));
      } else if (key === 'dorm' || key === 'supplies' || key === 'card' || key === 'books') {
        const campusItems = await getCampusItems().catch(() => []);
        if (campusItems.length > 0 && !String(stu.campus || '').trim()) {
          const stepLabel = key === 'dorm' ? '分配宿舍' : (key === 'supplies' ? '领取物资' : (key === 'card' ? '校园卡办理' : '领取教材'));
          const cpSel = el('select', { class: 'select', 'aria-label': '选择所属校区' },
            el('option', { value: '' }, '请选择所属校区…'),
            ...campusItems.map(cp => el('option', { value: cp.name }, cp.name))
          );
          const saveCpBtn = has('student.edit') ? btn('保存校区并继续', {
            iconName: 'check',
            onClick: (e) => {
              const target = e && e.currentTarget;
              const nextCp = cpSel.value.trim();
              if (!nextCp) { toast('请先选择所属校区', 'warn'); cpSel.focus(); return; }
              runAction(target, () => api('/api/student/edit', {
                id: stu.id,
                name: stu.name,
                phone: stu.phone || '',
                campus: nextCp,
                class_name: stu.class_name || '',
              }), {
                okMsg: `已归属到「${nextCp}」`,
                onDone: async () => {
                  invalidateMetaCache('campuses');
                  invalidateMetaCache('classes');
                  await refreshDetail();
                  loadList(false, true);
                  switchStep(key);
                },
              });
            },
          }) : null;
          const prevIdx = steps.findIndex(x => x.key === key) - 1;
          stepBody.replaceChildren(el('div', { class: 'stack' },
            el('div', { class: 'notice', role: 'status' },
              el('span', {}, `该生尚未分配校区，请先选择所属校区后再办理「${stepLabel}」。`)
            ),
            has('student.edit')
              ? el('div', { class: 'row gap-2' }, cpSel, saveCpBtn)
              : el('p', { class: 'muted' }, '当前账号无编辑学生权限，请先联系接待/管理员分配校区。'),
            el('div', { class: 'row-between' },
              prevIdx >= 0 ? btn('上一步', { size: 'sm', variant: 'outline', iconName: 'arrow-left', onClick: () => switchStep(steps[prevIdx].key) }) : el('span'),
              nextStepKey() ? btn('跳过', { size: 'sm', variant: 'ghost', onClick: () => switchStep(nextStepKey()) }) : null
            )
          ));
          return;
        }
        if (key === 'dorm') {
          const flags = resolveFeeFlags(detail);
          // 1. 走读生无需分宿舍
          if (!detail.dorm && flags.isWalkin) {
            const nkDorm = nextStepKey();
            stepBody.replaceChildren(el('div', { class: 'stack' },
              el('div', { class: 'notice', 'data-tone': 'info', style: 'padding:16px' },
                el('div', { class: 'row-between', style: 'flex-wrap:wrap;gap:10px' },
                  el('div', { class: 'row gap-2', style: 'align-items:center' },
                    el('span', { class: 'badge-walkin' }, '走读生'),
                    el('strong', {}, '走读生无需分宿舍')
                  ),
                  el('div', { class: 'row gap-2' },
                    nkDorm
                      ? btn('一键跳过，进入下一步', { iconName: 'arrow-right', onClick: () => switchStep(nkDorm) })
                      : btn('完成并接待下一位', { iconName: 'check', onClick: () => closeWorkbench(true) })
                  )
                ),
                el('p', { class: 'muted-sm', style: 'margin:8px 0 0' }, '该学员住宿方式为「走读」，系统已自动豁免住宿费且禁止分配宿舍。如实际需改为住宿，请先在「学员报到」或学员档案修改住宿方式。')
              ),
              el('div', { class: 'row-between' },
                renderPrevBtn(),
                nkDorm ? btn('跳过', { size: 'sm', variant: 'ghost', onClick: () => switchStep(nkDorm) }) : null
              )
            ));
            return;
          }
          // 2. 住宿生未交清住宿费硬门禁
          if (!detail.dorm && isGateLocked('dorm')) {
            stepBody.replaceChildren(renderFeeGateLock(
              'dorm',
              '分配宿舍及床铺',
              '该住宿生尚未交清住宿费，请提示先去财务交费（不能操作分宿舍）',
              '住宿生须在财务交清住宿费后方可分配宿舍与床位；仅校长或具备「未缴特批放行」权限的人员可填因特批放行。'
            ));
            return;
          }
          stepBody.replaceChildren(skeletonRows(2));
          let dj;
          const dormQs = stu.campus ? `?campus=${encodeURIComponent(stu.campus)}` : '?campus=__none__';
          try { dj = await api('/api/dorms' + dormQs, undefined, 'GET', { silent: true }); }
          catch (e) { stepBody.replaceChildren(el('div', { class: 'text-danger' }, e.message)); return; }
          const stuCampus = String(stu.campus || '').trim();
          const stuClass = String(stu.class_name || '').trim();
          const stuRt = normRoomTypeFE(stu.room_type);
          const occByDorm = new Map();
          (dj.occupants || []).forEach(o => {
            if (!occByDorm.has(o.dorm_id)) occByDorm.set(o.dorm_id, new Set());
            if (Number(o.bed_no) > 0) occByDorm.get(o.dorm_id).add(Number(o.bed_no));
          });
          const getFreeBeds = (d) => {
            if (Array.isArray(d.beds_map) && d.beds_map.length) {
              return d.beds_map.filter(b => !b.occupied && !b.masked && !b.occupant && !b.student_id).map(b => ({
                bed_no: Number(b.bed_no),
                bed_name: b.bed_name || `${b.bed_no}号床`,
              }));
            }
            const usedSet = occByDorm.get(d.id) || new Set();
            const names = Array.isArray(d.bed_names) ? d.bed_names : [];
            const free = [];
            for (let i = 1; i <= Number(d.beds || 0); i++) {
              if (!usedSet.has(i)) free.push({ bed_no: i, bed_name: names[i - 1] || `${i}号床` });
            }
            return free;
          };
          const getDormRt = (d) => normRoomTypeFE(d.room_type) || (/^\d+人间$/.test(stuRt) ? `${d.beds}人间` : '');
          const isDormRtMatch = (d) => {
            if (!stuRt) return true;
            const dRt = getDormRt(d);
            return !dRt || dRt === stuRt;
          };
          const sortByRtMatch = (a, b) => Number(isDormRtMatch(b)) - Number(isDormRtMatch(a));

          const allAvail = (dj.dorms || []).filter(d => !d.bad && d.sex === stu.sex && d.used < d.beds && String(d.campus || '').trim() === stuCampus);
          const classDorms = allAvail.filter(d => d.class_id && stuClass && d.class_name === stuClass).sort(sortByRtMatch);
          const mixedDorms = allAvail.filter(d => !d.class_id).sort(sortByRtMatch);
          const avail = [...classDorms, ...mixedDorms];

          const assignBed = async (btnEl, dormObj, bedObj) => {
            const targetBtn = btnEl;
            const dRt = getDormRt(dormObj);
            const postAssign = (extraFlags = {}) => api('/api/dorm/assign', {
              student_id: stu.id,
              dorm_id: dormObj.id,
              ...(bedObj ? { bed_no: bedObj.bed_no } : {}),
              ...overridePayload('dorm'),
              ...extraFlags,
            });
            const r = await runAction(targetBtn, async () => {
              const execAssign = async (extraFlags = {}) => {
                try {
                  return await postAssign(extraFlags);
                } catch (err) {
                  if (!extraFlags.allow_room_type_mismatch && err && err.code === 'ROOM_TYPE_MISMATCH') {
                    const sType = err.student_room_type || (err.data && err.data.student_room_type) || stuRt || '未指定';
                    const tType = err.dorm_room_type || (err.data && err.data.dorm_room_type) || dRt || `${dormObj.beds}人间`;
                    const okMismatch = await askConfirm(
                      '确认跨户型调配宿舍？',
                      `学员意向房型为「${sType}」，目标宿舍「${dormObj.building} ${dormObj.room}」户型为「${tType}」。跨户型调配请提醒核对住宿费差价，确认继续分配吗？`,
                      { ok: '确认跨户型调配' }
                    );
                    if (!okMismatch) return { _cancelled: true };
                    return await execAssign({ ...extraFlags, allow_room_type_mismatch: true });
                  }
                  if (!extraFlags.allow_stay_days_mix && err && (err.code === 'STAY_DAYS_MIX_CONFIRM' || err.code === 'STAY_DAYS_MISMATCH')) {
                    const isTail = err.code === 'STAY_DAYS_MIX_CONFIRM';
                    const okMix = await askConfirm(
                      isTail ? '尾房异期混住确认' : '住期冲突提醒（宿舍仍富裕）',
                      err.message,
                      { ok: isTail ? '确认尾房混住' : '仍要特批混住', danger: !isTail }
                    );
                    if (!okMix) return { _cancelled: true };
                    return await execAssign({ ...extraFlags, allow_stay_days_mix: true });
                  }
                  sfx('err');
                  throw err;
                }
              };
              return execAssign();
            });
            if (!r || r._cancelled) return;
            sfx('ok');
            toast(`已分配：${dormObj.building} ${dormObj.room} · ${r.bed_name || (r.bed_no ? `${r.bed_no}号床` : '')}`, 'ok');
            await refreshDetail();
            loadQueueCounts();
            loadList(false, true);
            advanceOrFinish();
          };

          const sel = el('select', { class: 'select', 'aria-label': '选择同性空床宿舍' },
            avail.length
              ? avail.map(d => {
                  const dRt = getDormRt(d) || `${d.beds}人间`;
                  const matched = isDormRtMatch(d);
                  const rtTag = stuRt ? (matched ? ` ✓${dRt}` : ` [跨户型:${dRt}]`) : ` · ${dRt}`;
                  const daysTag = d.stay_days_label ? ` · ${d.stay_days_label}` : '';
                  return el('option', { value: d.id }, `${d.class_id ? '[本班优先] ' : '[跨班混住] '}${d.building} ${d.floor}层 ${d.room}（${d.sex} ${d.used}/${d.beds}${rtTag}${daysTag}）`);
                })
              : el('option', { value: '' }, `「${stuCampus || '未分校区'}」暂无可分配的「${stu.sex}」宿舍床位`)
          );
          const quickAssign = (btnEl, strategy) => runAction(btnEl, async () => {
            const execQuick = async (extra = {}) => {
              try {
                return await api('/api/dorm/quick-assign', {
                  student_id: stu.id,
                  strategy,
                  ...overridePayload('dorm'),
                  ...extra,
                });
              } catch (e) {
                if (!extra.allow_stay_days_mix && e && e.code === 'STAY_DAYS_MIX_CONFIRM') {
                  const okMix = await askConfirm('尾房异期混住确认', e.message, { ok: '确认尾房混住' });
                  if (!okMix) return { _cancelled: true };
                  return execQuick({ ...extra, allow_stay_days_mix: true });
                }
                sfx('err');
                throw e;
              }
            };
            return execQuick();
          }, {
            onDone: async (r) => {
              if (!r || r._cancelled) return;
              sfx('ok');
              const bTxt = r.bed_name || (r.bed_no ? `${r.bed_no}号床` : '');
              toast(`已分配：${r.dorm.building} ${r.dorm.floor}层 ${r.dorm.room}${bTxt ? ` · ${bTxt}` : ''}`, 'ok');
              await refreshDetail();
              loadQueueCounts();
              loadList(false, true);
              advanceOrFinish();
            },
          });

          const renderBedGroup = (title, dormsList, isClassTier) => {
            const chips = [];
            for (const d of dormsList) {
              const freeBeds = getFreeBeds(d);
              const dRt = getDormRt(d) || `${d.beds}人间`;
              const matched = isDormRtMatch(d);
              const sexTxt = d.sex === '男' ? '男生' : (d.sex === '女' ? '女生' : '');
              for (const b of freeBeds.slice(0, 8)) {
                chips.push(el('button', {
                  type: 'button',
                  class: [
                    'bed-pick-chip',
                    isClassTier ? 'is-priority is-exclusive' : 'is-mixed',
                    stuRt ? (matched ? 'is-match' : 'is-mismatch') : '',
                  ].filter(Boolean).join(' '),
                  onclick: (e) => assignBed(e.currentTarget, d, b),
                },
                  el('strong', {}, `${d.building} ${d.room} · ${b.bed_name}`),
                  el('div', { class: 'row gap-1', style: 'flex-wrap:wrap;align-items:center' },
                    sexTxt ? el('span', { class: d.sex === '男' ? 'floor-sex-badge is-m' : 'floor-sex-badge is-f' }, sexTxt) : null,
                    el('span', { class: 'muted-sm' }, isClassTier ? '本班优先' : '跨班混住'),
                    el('span', {
                      class: ['room-type-pill', stuRt ? (matched ? 'is-match' : 'is-mismatch') : ''].filter(Boolean).join(' '),
                    }, stuRt ? (matched ? `${dRt} · 匹配` : `${dRt} · 跨户型`) : dRt)
                  )
                ));
              }
            }
            if (!chips.length) return null;
            return el('div', { class: 'stack-sm' },
              el('div', { class: 'row gap-1' },
                pill(isClassTier ? '本班优先' : '跨班混住', isClassTier ? 'info' : 'neutral'),
                el('span', { class: 'muted-sm' }, title)
              ),
              el('div', { class: 'bed-picker-grid' }, ...chips)
            );
          };

          stepBody.replaceChildren(...[el('div', { class: 'stack' },
            stepOverride.dorm ? el('div', { class: 'notice', 'data-tone': 'warn' },
              el('div', { class: 'row-between' },
                el('span', {}, `已启用住宿费未缴特批放行（原因：${stepOverride.dorm}）`),
                btn('取消特批', { size: 'sm', variant: 'ghost', onClick: () => { delete stepOverride.dorm; switchStep('dorm'); } })
              )
            ) : null,
            el('div', { class: 'row gap-2', style: 'flex-wrap:wrap;align-items:center' },
              stuCampus ? el('span', { class: 'muted-sm' }, `仅显示「${stuCampus}」${stu.sex ? `${stu.sex}生` : '同性别'}可分配床位（优先同户型、本班专属宿舍）`) : null,
              stuRt ? el('span', { class: 'room-type-pill is-match' }, `学员意向房型：${stuRt}`) : el('span', { class: 'room-type-pill' }, '学员未指定意向房型')
            ),
            detail.dorm
              ? el('div', { class: 'row-between', style: 'padding:12px 14px;background:var(--tone-ok-bg);border:1px solid var(--tone-ok-bd);border-radius:var(--radius)' },
                  el('div', {},
                    el('div', { class: 'row gap-1', style: 'align-items:center;flex-wrap:wrap' },
                      el('strong', { style: 'font-size:1.1rem' }, `已入住：${dormFullLabel(detail.dorm)}${detail.dorm.room_type ? `（${detail.dorm.room_type}）` : ''}`),
                      detail.dorm.sex ? el('span', { class: detail.dorm.sex === '男' ? 'floor-sex-badge is-m' : 'floor-sex-badge is-f' }, `${detail.dorm.sex}生房`) : null
                    ),
                    el('div', { class: 'muted num' }, `分配时间 ${fmtDT(detail.dorm.at)} · 经办 ${opText(detail.dorm)}`)
                  ),
                  btn('退床重分', {
                    size: 'sm', variant: 'outline',
                    onClick: (e) => runAction(e.currentTarget, () => api('/api/dorm/unassign', { student_id: stu.id }), {
                      onDone: async () => {
                        await refreshDetail();
                        loadQueueCounts();
                        loadList(false, true);
                        switchStep('dorm');
                      },
                    }),
                  })
                )
              : el('div', { class: 'stack' },
                  el('div', { class: 'row gap-2' },
                    btn('一键优先分宿（严格匹配户型）', { iconName: 'sparkles', disabled: !avail.length, onClick: (e) => quickAssign(e.currentTarget, 'class') }),
                    btn('顺序紧凑一键秒分', { variant: 'outline', disabled: !avail.length, onClick: (e) => quickAssign(e.currentTarget, 'compact') })
                  ),
                  renderBedGroup(`本班（${stuClass || '—'}）专属空铺`, classDorms, true),
                  renderBedGroup('本校区跨班混住空铺（同性别）', mixedDorms, false),
                  !avail.length ? el('div', { class: 'notice', 'data-tone': 'warn' }, `「${stuCampus || '未分校区'}」暂无可分配给该生的同性别空床（请前往「校区管理 → ${stu.sex}生宿舍」建房）`) : null
                ),
            el('div', { class: 'row-between' },
              renderPrevBtn(),
              nextStepKey() ? btn('下一步', { size: 'sm', variant: 'outline', iconName: 'arrow-right', onClick: () => switchStep(nextStepKey()) }) : btn('完成并接待下一位', { size: 'sm', iconName: 'check', onClick: () => closeWorkbench(true) })
            )
          )].filter(Boolean));
        } else if (key === 'supplies') {
          if (isGateLocked('supplies')) {
            stepBody.replaceChildren(renderFeeGateLock('supplies', '领取宿舍物资'));
            return;
          }
          let sj;
          try {
            sj = await api('/api/supply/list', { student_id: stu.id }, undefined, { silent: true });
          } catch (e) {
            stepBody.replaceChildren(el('div', { class: 'text-danger' }, e.message || '加载物资失败'));
            return;
          }
          const cat = sj.catalog || [];
          const recs = new Map((sj.records || []).map(r => [r.item_id, r]));
          const items = [];
          stepBody.replaceChildren(el('div', { class: 'stack-sm' },
            stepOverride.supplies ? el('div', { class: 'notice', 'data-tone': 'warn' },
              el('div', { class: 'row-between' },
                el('span', {}, `已启用未缴特批放行（原因：${stepOverride.supplies}）`),
                btn('取消特批', { size: 'sm', variant: 'ghost', onClick: () => { delete stepOverride.supplies; switchStep('supplies'); } })
              )
            ) : null,
            detail.dorm ? el('div', { class: 'muted-sm' }, `当前宿舍：${dormFullLabel(detail.dorm)}`) : null,
            el('div', { class: 'row-between' },
              el('span', { class: 'muted' }, `仅显示「${stu.campus || '未分校区'}」物资，点击分段按钮切换状态后保存`),
              cat.length ? btn('全套一键标记已领', {
                size: 'sm', variant: 'outline', iconName: 'check-check',
                onClick: (e) => runAction(e.currentTarget, () => api('/api/supply/batch-set', { student_ids: [stu.id], all_items: true, status: '已领', ...overridePayload('supplies') }), {
                  onDone: async () => {
                    sfx('ok');
                    toast('已全套标记已领', 'ok');
                    await refreshDetail();
                    advanceOrFinish();
                  },
                }),
              }) : null
            ),
            cat.length ? el('div', { class: 'table-wrap' }, el('table', { class: 'tbl' },
              el('thead', {}, el('tr', {}, el('th', {}, '物资'), el('th', {}, '状态'), el('th', {}, '备注'))),
              el('tbody', {}, cat.map(it => {
                const r = recs.get(it.id) || { status: '未领', note: '' };
                if (r.status === '已还') return el('tr', {}, el('td', {}, it.name), el('td', {}, pill('已还', 'ok')), el('td', { class: 'muted' }, r.note || ''));
                let st = r.status;
                const seg = segControl([
                  { value: '已领', label: '已领', tone: 'ok' },
                  { value: '未领', label: '未领' },
                  { value: '缺', label: '缺', tone: 'danger' },
                ], st, v => { st = v; }, 'seg-sm');
                const note = el('input', { class: 'input input-sm', value: r.note || '', placeholder: '缺什么可备注' });
                items.push({ item_id: it.id, get: () => ({ item_id: it.id, status: st, note: note.value.trim() }) });
                return el('tr', {},
                  el('td', {}, el('div', { class: 'row gap-1' },
                    el('strong', {}, it.name),
                    it.stock !== undefined ? pill(
                      Number(it.stock) <= 0 ? `缺货/余 ${it.stock}` : (it.low_stock ? `低库存 ${it.stock}${it.unit || '件'}` : `余 ${it.stock}${it.unit || '件'}`),
                      Number(it.stock) <= 0 ? 'danger' : (it.low_stock ? 'warn' : 'neutral')
                    ) : null
                  )),
                  el('td', {}, seg),
                  el('td', {}, note)
                );
              }))
            )) : el('div', { class: 'row gap-2', style: 'padding:10px 0' },
              el('span', { class: 'muted' }, `「${stu.campus || '未分校区'}」暂未维护物资目录`),
              btn('立即添加物资', {
                size: 'sm', iconName: 'plus',
                onClick: () => openCatalogBatchDialog('supplies', () => switchStep('supplies'), { campus: stu.campus || '' }),
              })
            ),
            el('div', { class: 'row-between' },
              renderPrevBtn(),
              el('div', { class: 'row gap-2' },
                cat.length ? btn('保存物资并下一步', {
                  iconName: 'check',
                  onClick: (e) => {
                    const payloadItems = items.map(x => x.get());
                    const anyChangedOrGiven = payloadItems.some(x => x.status !== '未领' || (recs.get(x.item_id) && recs.get(x.item_id).status !== x.status));
                    if (!anyChangedOrGiven) {
                      toast('请先点击上方「已领 / 缺」标记物资，或点击右侧「跳过」进入下一站', 'warn');
                      return;
                    }
                    return runAction(e.currentTarget, () => api('/api/supply/batch-set', { student_id: stu.id, items: payloadItems, ...overridePayload('supplies') }), {
                      onDone: async () => {
                        sfx('ok');
                        toast('物资已保存', 'ok');
                        await refreshDetail();
                        advanceOrFinish();
                      },
                    });
                  },
                }) : null,
                nextStepKey() ? btn('跳过', { size: 'sm', variant: 'ghost', onClick: () => switchStep(nextStepKey()) }) : null
              )
            )
          ));
        } else if (key === 'card') {
          const curCard = (detail.water_card && detail.water_card.card_no)
            ? detail.water_card
            : (stu.water_card_no ? { id: stu.water_card_id, card_no: stu.water_card_no, status: 'issued' } : null);
          if (!curCard && isGateLocked('card')) {
            stepBody.replaceChildren(renderFeeGateLock('card', '校园卡办理'));
            return;
          }
          const canIssueWc = has(['watercard.issue', 'watercard.manage']);
          if (curCard) {
            const openReplaceDlg = () => {
              const newInp = el('input', {
                class: 'input reader-input num',
                placeholder: '请将新校园卡贴近 ID 读卡器自动刷入，或手输新卡号',
                maxlength: 40,
              });
              const noteInp = el('input', { class: 'input input-sm', placeholder: '备注（如挂失补卡原因，可选）' });
              const submitReplace = async (targetBtn) => {
                const nextNo = newInp.value.trim();
                if (!nextNo) { toast('请刷入或输入新校园卡号', 'warn'); newInp.focus(); return false; }
                const r = await runAction(targetBtn, () => api('/api/watercards/status', {
                  card_id: curCard.id,
                  action: 'replace',
                  new_card_no: nextNo,
                  note: noteInp.value.trim() || '报到现场挂失补卡',
                }), {
                  okMsg: `已补换为校园卡 ${nextNo}`,
                  onDone: async () => {
                    sfx('ok');
                    await refreshDetail();
                    loadList(false, true);
                    switchStep('card');
                  },
                });
                if (r === undefined) return false;
                return true;
              };
              const dlgRef = openDialog({
                title: `校园卡挂失补卡（原卡：${curCard.card_no}）`,
                description: '保存后原校园卡自动标记为挂失并释放，新校园卡（未入库将自动建卡）绑定给当前学员',
                content: el('div', { class: 'stack-sm' },
                  el('div', { class: 'field' }, el('label', {}, '新校园卡号（ID 读卡器直刷）'), newInp),
                  el('div', { class: 'field' }, el('label', {}, '备注'), noteInp)
                ),
                actions: [
                  { label: '取消', variant: 'outline' },
                  {
                    label: '确认补卡', variant: 'primary', iconName: 'check',
                    onClick: async ({ event }) => submitReplace(event && event.currentTarget),
                  },
                ],
              });
              newInp.addEventListener('keydown', async (ev) => {
                if (ev.key === 'Enter') {
                  ev.preventDefault();
                  const ok = await submitReplace(null);
                  if (ok && dlgRef && dlgRef.close) dlgRef.close();
                }
              });
              setTimeout(() => newInp.focus(), 40);
            };
            stepBody.replaceChildren(el('div', { class: 'stack' },
              el('div', { class: 'row-between', style: 'padding:14px 16px;background:var(--tone-ok-bg);border:1px solid var(--tone-ok-bd);border-radius:var(--radius);flex-wrap:wrap;gap:10px' },
                el('div', { class: 'row gap-2' },
                  icon('radio', 18),
                  el('strong', {}, '已办理校园卡（卡号）：'),
                  el('span', { class: 'wc-badge is-issued num' }, curCard.card_no)
                ),
                canIssueWc ? el('div', { class: 'row gap-2' },
                  btn('挂失补卡', { size: 'sm', variant: 'outline', iconName: 'rotate-ccw', onClick: openReplaceDlg }),
                  btn('退校园卡回库', {
                    size: 'sm', variant: 'destructive-outline',
                    onClick: async (e) => {
                      const target = e && e.currentTarget;
                      const ok = await askConfirm('确认退校园卡回库？', `将 ${stu.name} 的校园卡「${curCard.card_no}」解绑并退回空闲校园卡库。`, { danger: true, ok: '确认退卡' });
                      if (!ok) return;
                      await runAction(target, () => api('/api/watercards/return', {
                        card_id: curCard.id,
                        student_id: stu.id,
                        note: '到校工作台退校园卡',
                      }), {
                        okMsg: '已退校园卡回库',
                        onDone: async () => {
                          await refreshDetail();
                          loadList(false, true);
                          switchStep('card');
                        },
                      });
                    },
                  })
                ) : null
              ),
              el('div', { class: 'row-between' },
                renderPrevBtn(),
                nextStepKey() ? btn('下一步', { iconName: 'arrow-right', onClick: () => switchStep(nextStepKey()) }) : btn('完成并接待下一位', { iconName: 'check', onClick: () => closeWorkbench(true) })
              )
            ));
            return;
          }
          const cardInp = el('input', {
            class: 'input reader-input num',
            placeholder: '将校园卡贴近 ID 读卡器自动刷入，或手动输入校园卡号回车',
            maxlength: 40,
            autocomplete: 'off',
            'aria-label': '校园卡号读卡器输入',
          });
          const doIssue = (btnEl) => runAction(btnEl, async () => {
            const cno = cardInp.value.trim();
            if (!cno) throw new Error('请刷入或输入校园卡号');
            try {
              return await api('/api/watercards/issue', {
                student_id: stu.id,
                card_no: cno,
                ...overridePayload('card'),
              });
            } catch (err) {
              sfx('err');
              throw err;
            }
          }, {
            onDone: async (r) => {
              if (!r) return;
              sfx('ok');
              toast(`已办理校园卡 ${r.card && r.card.card_no ? r.card.card_no : cardInp.value.trim()}${r.auto_created ? '（已自动入库）' : ''}`, 'ok');
              await refreshDetail();
              loadList(false, true);
              advanceOrFinish();
            },
          });
          const bindBtn = btn('记录校园卡号', {
            iconName: 'check',
            onClick: (e) => doIssue(e.currentTarget),
          });
          cardInp.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              doIssue(bindBtn);
            }
          });
          stepBody.replaceChildren(...[el('div', { class: 'stack' },
            stepOverride.card ? el('div', { class: 'notice', 'data-tone': 'warn' },
              el('div', { class: 'row-between' },
                el('span', {}, `已启用未缴特批放行（原因：${stepOverride.card}）`),
                btn('取消特批', { size: 'sm', variant: 'ghost', onClick: () => { delete stepOverride.card; switchStep('card'); } })
              )
            ) : null,
            el('div', { class: 'stack-sm' },
              el('div', { class: 'row gap-1 muted-sm' },
                icon('radio', 15),
                el('span', {}, '校园卡办理（记录校园卡卡号）：将校园卡贴近 USB ID 读卡器自动刷入，或手动输入卡号后按回车（未入库新卡将自动入库到当前校区）')
              ),
              el('div', { class: 'row gap-2' }, cardInp, bindBtn)
            ),
            el('div', { class: 'row-between' },
              renderPrevBtn(),
              nextStepKey() ? btn('跳过', { size: 'sm', variant: 'ghost', onClick: () => switchStep(nextStepKey()) }) : null
            )
          )].filter(Boolean));
          setTimeout(() => cardInp.focus(), 30);
        } else if (key === 'books') {
          if (isGateLocked('books')) {
            stepBody.replaceChildren(renderFeeGateLock('books', '领取教材'));
            return;
          }
          let bj;
          try {
            bj = await api('/api/book/list', { student_id: stu.id }, undefined, { silent: true });
          } catch (e) {
            stepBody.replaceChildren(el('div', { class: 'text-danger' }, e.message || '加载书目失败'));
            return;
          }
          const cat = bj.catalog || [];
          const counts = new Map((bj.records || []).map(r => [r.book_id, r.count]));
          const tbody = el('tbody');
          const batchBtnHost = el('div');
          const renderBatchBtn = () => {
            if (!cat.length) {
              batchBtnHost.replaceChildren();
              return;
            }
            const allGot = cat.every(bk => (counts.get(bk.id) || 0) >= 1);
            batchBtnHost.replaceChildren(btn(allGot ? '已全套领齐' : '全套各发 1 本', {
              size: 'sm',
              variant: 'outline',
              iconName: allGot ? 'check' : 'check-check',
              disabled: allGot,
              onClick: (e) => runAction(e.currentTarget, () => api('/api/book/batch-give', { student_ids: [stu.id], all_books: true, delta: 1, ...overridePayload('books') }), {
                onDone: (r) => {
                  if (!r) return;
                  const updated = Number(r.updated) || 0;
                  const skipped = Number(r.skipped) || 0;
                  if (updated > 0) {
                    cat.forEach(bk => {
                      const prev = counts.get(bk.id) || 0;
                      if (prev === 0) {
                        counts.set(bk.id, 1);
                        if (bk.stock !== undefined) {
                          bk.stock = Number(bk.stock) - 1;
                          bk.low_stock = bk.min_stock > 0 && bk.stock <= bk.min_stock;
                        }
                      }
                    });
                    sfx('ok');
                    toast(`已发 ${updated} 本${skipped ? `（跳过已领 ${skipped} 本）` : ''}`, 'ok');
                  } else {
                    toast('全部书目均已领过', 'info');
                  }
                  renderBooks();
                  refreshDetail();
                },
              }),
            }));
          };
          const renderBooks = () => {
            renderBatchBtn();
            tbody.replaceChildren(...cat.map(bk => {
              const cnt = counts.get(bk.id) || 0;
              const give = (btnEl, delta) => runAction(btnEl, () => api('/api/book/give', { student_id: stu.id, book_id: bk.id, delta, ...overridePayload('books') }), {
                onDone: (r) => {
                  if (!r) return;
                  counts.set(bk.id, r.count);
                  if (r.stock !== undefined) {
                    bk.stock = r.stock;
                    bk.low_stock = bk.min_stock > 0 && r.stock <= bk.min_stock;
                  }
                  sfx('ok');
                  renderBooks();
                  refreshDetail();
                },
              });
              return el('tr', {},
                el('td', {}, el('div', { class: 'row gap-1' },
                  el('strong', {}, bk.name),
                  bk.stock !== undefined ? pill(
                    Number(bk.stock) <= 0 ? `缺货/余 ${bk.stock}` : (bk.low_stock ? `低库存 ${bk.stock}${bk.unit || '本'}` : `余 ${bk.stock}${bk.unit || '本'}`),
                    Number(bk.stock) <= 0 ? 'danger' : (bk.low_stock ? 'warn' : 'neutral')
                  ) : null
                )),
                el('td', { class: 'num' }, pill(cnt > 0 ? `${cnt} 本` : '未发', cnt > 0 ? 'ok' : 'neutral')),
                el('td', {}, el('div', { class: 'row gap-1' },
                  cnt === 0
                    ? btn('发 1 本', { size: 'sm', iconName: 'plus', onClick: (e) => give(e.currentTarget, 1) })
                    : el('span', { class: 'row gap-1' },
                        pill(`已领 ${cnt} 本`, 'ok'),
                        btn('退一本', { size: 'sm', variant: 'outline', iconName: 'minus', onClick: (e) => give(e.currentTarget, -1) })
                      )
                ))
              );
            }));
          };
          renderBooks();
          stepBody.replaceChildren(el('div', { class: 'stack-sm' },
            stepOverride.books ? el('div', { class: 'notice', 'data-tone': 'warn' },
              el('div', { class: 'row-between' },
                el('span', {}, `已启用未缴特批放行（原因：${stepOverride.books}）`),
                btn('取消特批', { size: 'sm', variant: 'ghost', onClick: () => { delete stepOverride.books; switchStep('books'); } })
              )
            ) : null,
            detail.dorm ? el('div', { class: 'muted-sm' }, `当前宿舍：${dormFullLabel(detail.dorm)}`) : null,
            el('div', { class: 'row-between' },
              el('span', { class: 'muted' }, `仅显示「${stu.campus || '未分校区'}」教材，每人同书限发 1 本`),
              batchBtnHost
            ),
            cat.length ? el('div', { class: 'table-wrap' }, el('table', { class: 'tbl' },
              el('thead', {}, el('tr', {}, el('th', {}, '教材'), el('th', {}, '已发'), el('th', {}, '操作'))),
              tbody
            )) : el('div', { class: 'row gap-2', style: 'padding:10px 0' },
              el('span', { class: 'muted' }, `「${stu.campus || '未分校区'}」暂未维护教材书目`),
              btn('立即添加书目', {
                size: 'sm', iconName: 'plus',
                onClick: () => openCatalogBatchDialog('books', () => switchStep('books'), { campus: stu.campus || '' }),
              })
            ),
            el('div', { class: 'row-between' },
              renderPrevBtn(),
              el('div', { class: 'row', style: 'gap:8px' },
                btn('打印报到票据', { variant: 'outline', iconName: 'printer', onClick: () => printReceipt(detail) }),
                (() => {
                  const nk = nextStepKey();
                  const nkDef = nk ? steps.find(x => x.key === nk) : null;
                  return nkDef
                    ? btn(`下一步：${nkDef.label}`, { iconName: 'arrow-right', onClick: () => switchStep(nkDef.key) })
                    : btn('完成并接待下一位', { iconName: 'check', onClick: () => { toast(`${stu.name} 接待完成`, 'ok'); closeWorkbench(true); } });
                })()
              )
            )
          ));
        }
      }
    }

    activeWizard = {
      switchByIndex: (i) => { if (!isSingleStationMode() && steps[i]) switchStep(steps[i].key); },
      canApplyCardInPlace: (card) => {
        if (!card || !currentRegisterFill || curStep !== 'register') return false;
        const curStu = detail && detail.student;
        if (!curStu || curStu.has_idcard) return false;
        return Boolean(card.name && curStu.name && card.name.trim() === curStu.name.trim());
      },
      applyScannedCard: (card) => {
        if (currentRegisterFill) currentRegisterFill(card, true);
      },
      onStationModeChanged: () => {
        steps = getVisibleSteps();
        if (!steps.some(x => x.key === curStep)) curStep = steps[0].key;
        renderStepBar();
        switchStep(curStep);
      },
    };

    refreshHeadBadges();
    renderStepBar();
    const card = el('section', { class: 'panel', style: 'border-color:var(--primary);box-shadow:var(--shadow-sm)' },
      el('div', { class: 'panel-head', style: 'margin-bottom:10px' },
        el('div', { class: 'row', style: 'gap:10px;flex-wrap:wrap;align-items:center' },
          headTitle,
          headBadges
        ),
        el('div', { class: 'row', style: 'gap:6px' },
          btn('打印报到票据', { size: 'sm', variant: 'outline', iconName: 'printer', onClick: () => printReceipt(detail) }),
          btn('完整档案', { size: 'sm', variant: 'outline', onClick: () => state.openStudentDrawer && state.openStudentDrawer(s.id, { listIds: currentIds }) }),
          btn('收起', { size: 'sm', variant: 'ghost', iconName: 'x', onClick: () => closeWorkbench(true) })
        )
      ),
      wizardStationHost,
      feeBanner,
      stepBar,
      stepBody
    );
    workbench.hidden = false;
    workbench.replaceChildren(card);
    pageEnter(card);
    await switchStep(curStep);
  }

  async function lookupByQuery(q) {
    releaseCamOnly();
    photoB64 = null;
    try {
      const j = await api('/api/checkin/lookup', { q });
      if (j.found) {
        sfx('ok');
        await openWizard(j.student.id, defaultStartStepFor(j.student), false);
        return;
      }
      if (j.multiple && Array.isArray(j.matches) && j.matches.length) {
        showMatchListCard(q, j.matches);
        return;
      }
      if (!has('student.create')) {
        showNoPermissionCreateCard(q);
        return;
      }
      [cachedClasses, cachedCampuses] = await Promise.all([
        getClasses().catch(() => cachedClasses),
        getCampuses().catch(() => cachedCampuses),
      ]);
      const isPhone = /^1[3-9]\d{9}$/.test(q);
      openNewStudentCard('', '', isPhone ? '' : q, isPhone ? q : '');
    } catch (e) {
      sfx('err');
      shake(input);
      toast(e.message, 'err');
    }
  }

  async function lookupScan(parsed, fromScan = true) {
    releaseCamOnly();
    photoB64 = null;
    try {
      const j = await api('/api/checkin/lookup', { idcard: parsed.idcard });
      if (!j.found) {
        if (!has('student.create')) {
          showNoPermissionCreateCard(parsed.name || parsed.idcard);
          return;
        }
        [cachedClasses, cachedCampuses] = await Promise.all([
          getClasses().catch(() => cachedClasses),
          getCampuses().catch(() => cachedCampuses),
        ]);
        openNewStudentCard(j.idcard || parsed.idcard, j.sex || '', parsed.name || '');
        return;
      }
      sfx('ok');
      await openWizard(j.student.id, defaultStartStepFor(j.student), fromScan);
    } catch (e) {
      sfx('err');
      shake(input);
      toast(e.message, 'err');
    }
  }

  async function lookupHardwareCard(card) {
    if (!card || !card.idcard) return;
    // 若当前正在给同名的「未采身份证」学员办理报到，直接在当前表单内无缝回填，不打断已填内容
    if (activeWizard && activeWizard.canApplyCardInPlace && activeWizard.canApplyCardInPlace(card)) {
      activeWizard.applyScannedCard(card);
      return;
    }
    releaseCamOnly();
    photoB64 = null;
    try {
      const j = await api('/api/checkin/lookup', {
        idcard: card.idcard,
        name: card.name || '',
        sex: card.sex || '',
      });
      if (j.found) {
        sfx('ok');
        if (j.matched_by === 'name_no_idcard') {
          toast(`已按姓名匹配预导入学员「${j.student.name}」，自动回填身份证信息`, 'ok');
        }
        await openWizard(j.student.id, defaultStartStepFor(j.student), true, card);
        return;
      }
      if (j.multiple && Array.isArray(j.matches) && j.matches.length) {
        sfx('warn');
        toast(`匹配到 ${j.matches.length} 位同名学员，请点击对应卡片自动回填身份证`, 'warn');
        showMatchListCard(card.name || card.idcard, j.matches, card);
        return;
      }
      if (!has('student.create')) {
        showNoPermissionCreateCard(card.name || card.idcard);
        return;
      }
      [cachedClasses, cachedCampuses] = await Promise.all([
        getClasses().catch(() => cachedClasses),
        getCampuses().catch(() => cachedCampuses),
      ]);
      sfx('ok');
      toast(`已读取身份证「${card.name || card.idcard}」，信息库无此人，已预填新增建档`, 'info');
      openNewStudentCard(j.idcard || card.idcard, j.sex || card.sex || '', card.name || '', '', card);
    } catch (e) {
      sfx('err');
      shake(input);
      toast(e.message, 'err');
    }
  }

  function renderQuickPills(counts = {}) {
    lastQuickCounts = counts || lastQuickCounts || {};
    const activeSt = getActiveStationDef();
    if (activeSt && activeSt.key === 'dorm') {
      qpHost.replaceChildren(quickPillsBar([
        { key: 'all', label: '全部（已分配靠后）', count: lastQuickCounts.all },
        { key: 'dorm_pending', label: '待分配宿舍', tone: 'warn', count: lastQuickCounts.dormPendingAll },
        { key: 'dorm_done', label: '已分配宿舍', tone: 'ok', count: lastQuickCounts.dormAssignedAll },
        { key: 'dorm_walkin', label: '走读免宿', count: lastQuickCounts.walkinAll },
      ], queueKey, (k) => { queueKey = k; loadList(true); }));
      return;
    }
    qpHost.replaceChildren(quickPillsBar([
      { key: 'all', label: '全部', count: lastQuickCounts.all },
      { key: 'imported', label: '待报到', count: lastQuickCounts.imported },
      { key: 'unpaid', label: '报到中·待缴费', tone: 'warn', count: lastQuickCounts.unpaid },
      { key: 'ready', label: '已缴齐·待分宿', tone: 'ok', count: lastQuickCounts.ready },
      { key: 'today', label: '今日新报到', count: lastQuickCounts.today },
      { key: 'enrolled', label: '在训已完成', count: lastQuickCounts.enrolled },
    ], queueKey, (k) => { queueKey = k; loadList(true); }));
  }

  async function fetchQueueCountsNow() {
    countsTimer = null;
    lastCountsAt = Date.now();
    try {
      const d = await api('/api/dash', undefined, 'GET', { silent: true });
      const by = d.byStatus || [];
      const cnt = (st) => (by.find(x => x.status === st) || {}).n || 0;
      const q = d.queues || {};
      reportDateHost.replaceChildren(buildReportDateBanner({
        reportDate: d.report_date || (state.settings && state.settings.report_date) || '',
        todayStr: d.date || '',
        unarrived: q.unarrived ?? cnt('已导入'),
        uncontacted: q.unarrivedUncontacted ?? 0,
        late: q.lateArrival ?? 0,
        quit: q.quitCount ?? 0,
        arrivedToday: q.todayCheckins ?? 0,
        onDateSaved: () => { loadQueueCounts(true); loadList(false, true); },
      }));
      renderQuickPills({
        all: by.reduce((a, b) => a + b.n, 0),
        imported: cnt('已导入'),
        unpaid: q.unpaidCheckin ?? 0,
        ready: q.readyForDorm ?? 0,
        today: q.todayCheckins ?? 0,
        enrolled: cnt('在训'),
        dormPendingAll: q.dormPendingAll ?? 0,
        dormAssignedAll: q.dormAssignedAll ?? 0,
        walkinAll: q.walkinAll ?? 0,
      });
    } catch { renderQuickPills(); }
  }

  function loadQueueCounts(force = false) {
    const elapsed = Date.now() - lastCountsAt;
    if (force || elapsed >= 1500) {
      clearTimeout(countsTimer);
      fetchQueueCountsNow();
      return;
    }
    if (!countsTimer) {
      countsTimer = setTimeout(fetchQueueCountsNow, Math.max(200, 1500 - elapsed));
    }
  }

  async function loadList(resetPage = false, silent = false) {
    if (resetPage) offset = 0;
    const my = ++listSeq;
    const kw = input.value.trim();
    setHashParams({
      station: lockedStationKey || '',
      queue: queueKey === 'all' ? '' : queueKey,
      q: kw,
      sort: sortVal === 'checkin' ? '' : sortVal,
    });
    if (!silent) listWrap.replaceChildren(skeletonRows(4));
    try {
      const activeSt = getActiveStationDef();
      const effectiveSort = (activeSt && activeSt.key === 'dorm' && sortVal === 'checkin') ? 'dorm_pending' : sortVal;
      const qs = new URLSearchParams({ sort: effectiveSort, limit: String(PAGE_SIZE), offset: String(offset) });
      if (kw) qs.set('q', kw);
      if (sexSel.value) qs.set('sex', sexSel.value);
      if (clsSel.value) qs.set('class_name', clsSel.value);
      if (queueKey === 'imported') qs.set('status', '已导入');
      else if (queueKey === 'unpaid') { qs.set('status', '报到中'); qs.set('fee', 'unpaid'); }
      else if (queueKey === 'ready') { qs.set('status', '报到中'); qs.set('fee', 'ok'); qs.set('dorm', 'no'); }
      else if (queueKey === 'today') qs.set('today', '1');
      else if (queueKey === 'enrolled') qs.set('status', '在训');
      else if (queueKey === 'dorm_pending') { qs.set('dorm', 'no'); qs.set('lodging', 'not_walkin'); }
      else if (queueKey === 'dorm_done') { qs.set('dorm', 'yes'); }
      else if (queueKey === 'dorm_walkin') { qs.set('lodging', '走读'); }

      const j = await api('/api/students?' + qs.toString(), undefined, 'GET', { silent });
      if (my !== listSeq) return;
      cachedClasses = j.classes || [];
      cachedCampuses = j.campuses || cachedCampuses;
      fillSelect(clsSel, '全部班级', cachedClasses, [['__none__', '未分班']]);
      const rows = j.students || [];
      currentIds = rows.map(s => s.id);
      const total = j.total ?? rows.length;
      countMeta.textContent = `共 ${total} 人`;

      if (!rows.length) {
        listWrap.replaceChildren(emptyState('scan-line', '没有匹配的学生', '可切换上方队列胶囊或直接刷 18 位身份证现场建档'));
        pager.replaceChildren();
        return;
      }

      const resolveRowAction = (s, fl) => {
        const pending = ['已导入', '报到中'].includes(s.status);
        if (activeSt && activeSt.key === 'dorm') {
          if (fl.isWalkin) return { label: '走读免宿', variant: 'ghost', iconName: '', done: true, title: '走读生无需分配宿舍' };
          if (s.dorm_label) return { label: '已分配', variant: 'outline', iconName: 'check', done: true, title: '已分配宿舍，点击可查看或退床重分' };
          return { label: '分配宿舍', variant: 'primary', iconName: '', done: false, title: '' };
        }
        if (activeSt && activeSt.key === 'register') {
          if (s.status !== '已导入' && s.checkin_at) return { label: '已报到', variant: 'outline', iconName: 'check', done: true, title: '已办理报到，点击可修改或补采信息' };
          return { label: '办理报到', variant: 'primary', iconName: '', done: false, title: '' };
        }
        if (activeSt && activeSt.key === 'card') {
          if (s.water_card_no) return { label: '已办卡', variant: 'outline', iconName: 'check', done: true, title: `已办理校园卡 ${s.water_card_no}，点击可换卡/退卡` };
          return { label: '校园卡办理', variant: 'primary', iconName: '', done: false, title: '' };
        }
        const label = activeSt
          ? activeSt.actionLabel
          : (pending ? (s.status === '已导入' ? '办理报到' : '继续接待') : '接待/档案');
        return { label, variant: (activeSt || pending) ? 'primary' : 'outline', iconName: '', done: false, title: '' };
      };

      const tbl = el('table', { class: 'tbl' },
        el('thead', {}, el('tr', {},
          el('th', {}, '报到号'), el('th', {}, '姓名'), el('th', {}, '性别'), el('th', {}, '班级'), el('th', {}, '手机号'),
          el('th', {}, '住宿 / 房型'), el('th', {}, '状态'), el('th', {}, '缴费'), el('th', {}, '宿舍'),
          el('th', {}, '报到时间'), el('th', {}, '经办人'), el('th', {}, '操作')
        )),
        el('tbody', {}, rows.map(s => {
          const pending = ['已导入', '报到中'].includes(s.status);
          const fl = resolveFeeFlags(s);
          const openForRow = () => openWizard(s.id, defaultStartStepFor(s));
          const act = resolveRowAction(s, fl);
          const lodgCell = fl.isWalkin
            ? el('span', { class: 'badge-walkin' }, '走读')
            : (s.lodging || s.room_type
                ? el('span', {}, s.lodging || '住宿', s.room_type ? el('span', { class: 'muted-sm' }, ` · ${s.room_type}`) : null)
                : el('span', { class: 'muted' }, '—'));
          const feeCell = s.fee_ok
            ? pill('已齐', 'ok')
            : (!fl.tuition_paid
                ? el('span', { class: 'badge-arrears-tuition' }, '欠学费')
                : (!fl.isWalkin && !fl.lodging_paid
                    ? el('span', { class: 'badge-arrears-lodging' }, '欠住宿费')
                    : pill(`${s.req_paid || 0}/4`, s.req_paid ? 'warn' : 'neutral')));
          const dormCell = fl.isWalkin
            ? el('span', { class: 'muted' }, '走读免宿')
            : (s.dorm_label
                ? el('div', { class: 'row gap-1', style: 'align-items:center;flex-wrap:nowrap' },
                    el('span', {}, `${s.dorm_label}${bedText(s) ? ` · ${bedText(s)}` : ''}`),
                    pill('已分配', 'ok')
                  )
                : el('span', { class: 'muted' }, '未分配'));
          return el('tr', { class: act.done ? 'is-done-row' : '' },
            el('td', { class: 'num nowrap' }, s.report_no ? el('strong', {}, s.report_no) : el('span', { class: 'muted' }, '—')),
            el('td', {}, el('button', {
              type: 'button', class: 'link-btn',
              onclick: () => (activeSt || pending) ? openForRow() : (state.openStudentDrawer && state.openStudentDrawer(s.id, { listIds: currentIds, onChanged: () => loadList(false, true) })),
            }, s.name)),
            el('td', {}, s.sex),
            el('td', {}, s.class_name || el('span', { class: 'muted' }, '未分班')),
            el('td', { class: 'num nowrap' }, s.phone || el('span', { class: 'muted' }, '未填')),
            el('td', { class: 'nowrap' }, lodgCell),
            el('td', { class: 'nowrap' }, pill(s.status, statusTone(s.status))),
            el('td', { class: 'nowrap' }, feeCell),
            el('td', { class: 'nowrap' }, dormCell),
            el('td', { class: 'num muted nowrap' }, s.checkin_at
              ? fmtDT(s.checkin_at)
              : el('div', { class: 'row gap-1', style: 'align-items:center;flex-wrap:wrap' },
                  el('span', {}, '未报到'),
                  s.followup_status ? followupPill(s.followup_status) : null,
                  s.followup_status === '晚报到' && s.expected_arrival_date ? el('span', { class: 'fs-xs num', style: 'color:var(--foreground)' }, s.expected_arrival_date.slice(5)) : null
                )),
            el('td', { class: 'muted nowrap' }, checkinOp(s)),
            el('td', { class: 'nowrap' }, el('div', { class: 'row', style: 'gap:6px;flex-wrap:nowrap' },
              btn(act.label, {
                size: 'sm',
                variant: act.variant,
                iconName: act.iconName || undefined,
                title: act.title || undefined,
                onClick: openForRow,
              }),
              s.status === '已导入' && canRecordFollowup() ? btn('联系', {
                size: 'sm',
                variant: 'outline',
                iconName: 'phone',
                title: s.noshow_reason ? `原因：${s.noshow_reason}` : '记录未报到联系/晚报到/退报情况',
                onClick: () => openFollowupDialog(s, { onSaved: () => { loadQueueCounts(true); loadList(false, true); } }),
              }) : null
            ))
          );
        }))
      );
      const cards = el('div', { class: 'dt-mobile' }, ...rows.map(s => {
        const fl = resolveFeeFlags(s);
        const act = resolveRowAction(s, fl);
        return el('article', { class: 'm-card' },
          el('div', { class: 'm-card-head' },
            el('span', {}, s.name, s.report_no ? el('span', { class: 'num muted', style: 'margin-left:6px;font-weight:600' }, s.report_no) : null, el('span', { class: 'muted', style: 'margin-left:6px;font-weight:400' }, `${s.sex} · ${s.class_name || '未分班'}`)),
            pill(s.status, statusTone(s.status))
          ),
          el('div', { class: 'm-card-grid' },
            el('div', { class: 'm-card-kv' }, el('span', { class: 'm-card-k' }, '手机'), el('span', { class: 'num' }, s.phone || '未填')),
            el('div', { class: 'm-card-kv' }, el('span', { class: 'm-card-k' }, '住宿 / 宿舍'), el('span', {}, fl.isWalkin ? '走读（免住宿）' : `${s.room_type || '住宿'} · ${s.dorm_label ? `${s.dorm_label}${bedText(s) ? ` · ${bedText(s)}` : ''}（已分配）` : '未分'}`))
          ),
          el('div', { class: 'row' },
            btn(act.label, { size: 'sm', variant: act.variant, iconName: act.iconName || undefined, onClick: () => openWizard(s.id, defaultStartStepFor(s)) }),
            btn('360° 档案', { size: 'sm', variant: 'outline', onClick: () => state.openStudentDrawer && state.openStudentDrawer(s.id, { listIds: currentIds }) })
          )
        );
      }));
      listWrap.replaceChildren(el('div', { class: 'table-wrap dt-desktop is-sticky' }, tbl), cards);

      const pageNo = Math.floor(offset / PAGE_SIZE) + 1;
      const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
      pager.replaceChildren(...[
        el('span', { class: 'muted num' }, `共 ${total} 人 · 第 ${pageNo} / ${pageCount} 页`),
        pageCount > 1 ? el('div', { class: 'row', style: 'gap:6px' },
          btn('上一页', { size: 'sm', variant: 'outline', disabled: offset <= 0, onClick: () => { offset = Math.max(0, offset - PAGE_SIZE); loadList(); } }),
          btn('下一页', { size: 'sm', variant: 'outline', disabled: offset + PAGE_SIZE >= total, onClick: () => { offset += PAGE_SIZE; loadList(); } })
        ) : null,
      ].filter(Boolean));
    } catch (e) {
      if (my !== listSeq) return;
      listWrap.replaceChildren(el('div', { class: 'text-danger' }, e.message));
    }
  }

  function handleSubmit() {
    clearTimeout(searchTimer);
    const parsed = parseScanInput(input.value);
    if (parsed) {
      input.value = '';
      lookupScan(parsed, true);
      return;
    }
    const q = input.value.trim();
    if (q) {
      lookupByQuery(q);
      loadList(true);
      return;
    }
    loadList(true);
  }

  function updateScanHint() {
    const raw = input.value.trim();
    const isPhone = /^1[3-9]\d{9}$/.test(raw);
    const looksLikeId = !isPhone && /^\d{12,17}[\dXx]?$/.test(raw);
    if (!looksLikeId) {
      scanHint.hidden = true;
      scanHint.textContent = '';
      scanHint.className = 'idcard-hint';
      return;
    }
    const h = idcardStatusHint(raw);
    scanHint.hidden = !h.msg;
    scanHint.textContent = h.msg;
    scanHint.className = h.tone === 'ok' ? 'idcard-hint is-ok' : (h.tone === 'danger' ? 'idcard-hint is-err' : 'idcard-hint');
  }

  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); handleSubmit(); } });
  input.addEventListener('input', () => {
    clearTimeout(searchTimer);
    updateScanHint();
    if (parseScanInput(input.value)) return;
    searchTimer = setTimeout(() => loadList(true), 220);
  });
  sexSel.addEventListener('change', () => loadList(true));
  clsSel.addEventListener('change', () => loadList(true));
  sortSel.addEventListener('change', () => { sortVal = sortSel.value; loadList(true); });

  const liveBtn = el('button', {
    type: 'button', class: 'scan-live',
    onclick: () => {
      scanLive = !scanLive;
      liveBtn.classList.toggle('is-paused', !scanLive);
      liveBtn.replaceChildren(icon('radio', 13), el('span', {}, scanLive ? '持续监听刷卡：开' : '持续监听刷卡：已暂停'));
    },
  }, icon('radio', 13), el('span', {}, '持续监听刷卡：开'));

  const autoChk = el('input', {
    type: 'checkbox', checked: autoNext,
    onchange: () => { autoNext = autoChk.checked; safeSet('lenen-auto-next', autoNext ? '1' : '0'); },
  });

  readerPill = createReaderStatusPill({
    onCard: (card) => lookupHardwareCard(card),
  });

  detachScanner = attachGlobalScanner((parsed) => {
    if (scanLive) lookupScan(parsed, true);
  });

  detachHwReader = subscribeIdCardReader((card) => {
    if (scanLive) lookupHardwareCard(card);
  });

  unsubSse = onDataChange(['students', 'checkin', 'fees', 'dorms', 'settings'], (ev) => {
    if (ev && ev.topic === 'settings') loadStudentFields();
    loadQueueCounts();
    if (workbench.hidden) loadList(false, true);
  });

  onKeyHandler = (e) => {
    if (e.altKey && activeWizard && e.key >= '1' && e.key <= '8') {
      e.preventDefault();
      activeWizard.switchByIndex(Number(e.key) - 1);
    } else if (e.key === 'Escape' && !workbench.hidden && !document.querySelector('dialog[open]') && !document.querySelector('.drawer-host.on')) {
      closeWorkbench(true);
    }
  };
  document.addEventListener('keydown', onKeyHandler);

  const headerSub = autoSingleStation && getActiveStationDef()
    ? `专岗极速工作台（${getActiveStationDef().stationName}）— 刷身份证或搜姓名/手机号/报到号，单屏秒办`
    : '学员到校 5 大主站：1. 学员报到 → 2. 分配宿舍 → 3. 领取物资 → 4. 领取教材 → 5. 校园卡办理（另支持财务快捷收款与短信通知）';

  m.append(
    pageHeader('学员到校', headerSub, [
      readerPill.el,
      liveBtn,
      el('label', { class: 'check-label', style: 'font-size:var(--text-sm)' }, autoChk, '办完自动下一位'),
    ]),
    el('div', { class: 'stack' },
      reportDateHost,
      stationBarHost,
      el('section', { class: 'panel stack-sm' },
        el('div', { class: 'scan-bar' },
          input,
          btn('查询 / 建档', { iconName: 'search', size: 'lg', onClick: handleSubmit }),
          btn('重置', { variant: 'outline', size: 'lg', onClick: () => { input.value = ''; updateScanHint(); sexSel.value = ''; clsSel.value = ''; queueKey = 'all'; loadList(true); input.focus(); } })
        ),
        scanHint,
        qpHost,
        el('div', { class: 'filter-bar', style: 'margin-bottom:0' }, sexSel, clsSel, sortSel, densityButton(), countMeta)
      ),
      workbench,
      el('section', { class: 'panel' },
        el('div', { class: 'panel-head' },
          el('div', {}, el('h2', { class: 'panel-title' }, '到校接待列表'), el('p', { class: 'panel-sub' }, '支持 Alt+1~6 切换站点，支持「姓名 18位身份证」格式直接刷卡')),
          btn('刷新', { size: 'sm', variant: 'outline', iconName: 'refresh', onClick: () => loadList(false) })
        ),
        listWrap,
        pager
      )
    )
  );

  renderStationBar();
  renderQuickPills();
  loadStudentFields();
  loadQueueCounts(true);
  await loadList(true);
  const preSid = Number(hp.get('sid') || safeSessionGet('checkin_sid', '') || 0);
  safeSessionRemove('checkin_sid');
  if (preSid) openWizard(preSid, normalizeStationKey(hp.get('station') || hp.get('step')) || defaultStartStepFor(null));
  else input.focus();
}
