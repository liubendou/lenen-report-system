// 一站式报到接待大厅：全局刷卡监听 + 5 步按权限流水线向导 + 一键队列胶囊 + 实时列表
import {
  api, state, has, fmtDT, statusTone, photoUrl, bumpPhoto,
  getClasses, getCampuses, getCampusItems, getFeePresets, invalidateMetaCache,
  getHashParams, setHashParams, onDataChange, navigate,
  safeGet, safeSet, safeSessionGet, safeSessionRemove,
} from '../api.js';
import { icon } from '../icons.js';
import {
  el, btn, pill, pageHeader, emptyState, skeletonRows, toast, askConfirm,
  fillSelect, quickPillsBar, segControl, classCombo, opText,
  idcardStatusHint, runAction,
} from '../ui.js';
import { pageEnter, celebrate, sfx, shake } from '../fx.js';
import { parseScanInput, attachGlobalScanner } from '../scanner.js';
import { mountFeeEditor } from '../fee_editor.js';
import { openCatalogBatchDialog } from '../catalog_dialog.js';
import { printReceipt } from '../print.js';
import { densityButton } from '../table.js';
import { createCamController } from './checkin_cam.js';

const PAGE_SIZE = 50;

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
    placeholder: '刷身份证、或输入报到号 / 水卡号 / 院校 / 手机号 / 姓名搜索报到…',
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
    el('option', { value: 'id_desc', selected: sortVal === 'id_desc' }, '最新录入优先'),
    el('option', { value: 'name_asc', selected: sortVal === 'name_asc' }, '按姓名 A→Z'),
    el('option', { value: 'class_asc', selected: sortVal === 'class_asc' }, '按班级排序')
  );
  const countMeta = el('span', { class: 'filter-meta num' }, '');
  const scanHint = el('div', { class: 'idcard-hint', 'aria-live': 'polite', hidden: true });
  const qpHost = el('div');
  const workbench = el('div', { hidden: true });
  const listWrap = el('div');
  const pager = el('div', { class: 'dt-pager' });

  let photoB64 = null;
  let searchTimer = null;
  let countsTimer = null;
  let lastCountsAt = 0;
  let listSeq = 0;
  let currentIds = [];
  let cachedClasses = [];
  let cachedCampuses = [];
  let cachedPresets = [];
  let detachScanner = null;
  let unsubSse = null;
  let onKeyHandler = null;
  let activeWizard = null; // { switchByIndex }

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
      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}`;
    }
    const m = raw.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})/);
    if (m) return `${m[1]}T${m[2]}`;
    return raw.slice(0, 16);
  }

  function fromDatetimeLocal(val) {
    const raw = String(val || '').trim();
    if (!raw) return '';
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
    if (!stu) return { deposit_receipt: false, dorm_receipt: false, signed: false };
    let obj = stu.receipts;
    if (!obj && stu.receipts_json) {
      try { obj = typeof stu.receipts_json === 'string' ? JSON.parse(stu.receipts_json) : stu.receipts_json; } catch { obj = {}; }
    }
    obj = obj && typeof obj === 'object' ? obj : {};
    return {
      deposit_receipt: Boolean(obj.deposit_receipt),
      dorm_receipt: Boolean(obj.dorm_receipt),
      signed: Boolean(obj.signed),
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

  function showMatchListCard(queryText, matches) {
    releaseCamOnly();
    photoB64 = null;
    activeWizard = null;
    const list = el('div', { class: 'checkin-match-list' }, ...matches.map(s => el('button', {
      type: 'button',
      class: 'checkin-match-card',
      onclick: () => {
        sfx('ok');
        const start = ['已导入', '报到中'].includes(s.status) ? 'info' : (has('fee.record') && !s.fee_ok ? 'fees' : 'info');
        openWizard(s.id, start, false);
      },
    },
      el('div', { class: 'row-between' },
        el('strong', {}, `${s.name}（${s.sex || '未知'}）`),
        pill(s.fee_ok ? '费用已齐' : '缴费未齐', s.fee_ok ? 'ok' : 'warn')
      ),
      el('div', { class: 'muted-sm num' }, `手机：${s.phone || '未填'} · ${s.has_idcard === false || !s.idcard_mask ? '未采身份证' : s.idcard_mask}`),
      el('div', { class: 'row gap-1' },
        pill(s.campus || '未分校区', 'neutral'),
        pill(s.class_name || '未分班', 'neutral'),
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
  function openNewStudentCard(idcard = '', sex = '', prefillName = '', prefillPhone = '') {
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
    const repNo = el('input', { class: 'input num', placeholder: '报到号（可选）' });
    const cType = el('input', { class: 'input', placeholder: '课型（可选，如全程班/冲刺班）' });
    const eth = el('input', { class: 'input', placeholder: '民族（可选，如汉族）' });
    const sch = el('input', { class: 'input', placeholder: '学校（可选）' });
    const grd = el('input', { class: 'input', placeholder: '年级（可选，如2026届）' });
    const c2n = el('input', { class: 'input', placeholder: '家长/备用联系人姓名（可选）' });
    const c2p = el('input', { class: 'input num', placeholder: '备用联系电话（可选）' });
    const maj = el('input', { class: 'input', placeholder: '报考专业（可选）' });
    const hlth = el('input', { class: 'input', placeholder: '健康状况（如良好 / 过敏史 / 慢性病）' });
    const reqs = el('input', { class: 'input', placeholder: '学生诉求（如靠窗/下铺/同舍等）' });
    const arrInp = el('input', { class: 'input num', type: 'datetime-local', value: toDatetimeLocal('') });
    const cp = classCombo('', cachedCampuses, '选已有校区或输入新校区');
    const cl = classCombo('', cachedClasses, '选已有班级或输入新班级');
    const rcDep = el('input', { type: 'checkbox' });
    const rcDorm = el('input', { type: 'checkbox' });
    const rcSign = el('input', { type: 'checkbox' });
    const camArea = el('div');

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
            grade: grd.value.trim(),
            receipts: {
              deposit_receipt: rcDep.checked,
              dorm_receipt: rcDorm.checked,
              signed: rcSign.checked,
            },
            contact2_name: c2n.value.trim(),
            contact2_phone: c2p.value.trim(),
            major: maj.value.trim(),
            health_status: hlth.value.trim(),
            requests: reqs.value.trim(),
            arrived_at: fromDatetimeLocal(arrInp.value),
            campus: cp.input.value.trim(),
            class_name: cl.input.value.trim(),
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
          toast(`${r.student.name} 已建档并完成报到`, 'ok');
          loadQueueCounts();
          loadList(false, true);
          openWizard(r.student.id, has('fee.record') ? 'fees' : 'info');
        },
      }),
    });
    const onEnter = (e) => { if (e.key === 'Enter') { e.preventDefault(); submit.click(); } };
    [nm, ph, idInp, repNo, cType, eth, sch, grd, cp.input, cl.input, c2n, c2p, maj, hlth, reqs].forEach(x => x.addEventListener('keydown', onEnter));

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
        el('div', { class: 'field' }, el('label', {}, '课型'), cType),
        el('div', { class: 'field' }, el('label', {}, '民族'), eth),
        el('div', { class: 'field' }, el('label', {}, '学校'), sch),
        el('div', { class: 'field' }, el('label', {}, '年级'), grd),
        el('div', { class: 'field' }, el('label', {}, '报考专业'), maj),
        el('div', { class: 'field' }, el('label', {}, '第二联系人姓名'), c2n),
        el('div', { class: 'field' }, el('label', {}, '第二联系人电话'), c2p),
        el('div', { class: 'field' }, el('label', {}, '校区'), cp),
        el('div', { class: 'field' }, el('label', {}, '班级'), cl),
        el('div', { class: 'field' }, el('label', {}, '到校时间'), arrInp),
        el('div', { class: 'field' }, el('label', {}, '健康状况'), hlth, buildHealthChips(hlth)),
        el('div', { class: 'field' }, el('label', {}, '学生诉求'), reqs)
      ),
      el('div', { class: 'receipt-check-bar' },
        el('strong', { class: 'muted-sm' }, '领取凭证与签到：'),
        el('label', { class: 'check-label' }, rcDep, '定金收据已核验'),
        el('label', { class: 'check-label' }, rcDorm, '住宿收据已核验'),
        el('label', { class: 'check-label' }, rcSign, '学员本人已签到')
      ),
      camArea,
      el('div', { class: 'row' }, submit)
    );
    workbench.hidden = false;
    workbench.replaceChildren(card);
    renderCamControls(camArea, '');
    pageEnter(card);
    (prefillName ? ph : nm).focus();
  }

  /* ---- 一站式 5 步流水线向导 ---- */
  async function openWizard(sid, startStep = 'info', fromScan = false) {
    releaseCamOnly();
    photoB64 = null;
    let detail;
    try {
      const [d, cls, cps, prs] = await Promise.all([
        api('/api/student/detail', { id: sid }),
        getClasses().catch(() => []),
        getCampuses().catch(() => []),
        has('fee.record') ? getFeePresets().catch(() => []) : Promise.resolve([]),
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
    const steps = [
      { key: 'info', label: '核对/拍照', done: () => !!detail.student.checkin_at },
      ...(has('fee.record') ? [{ key: 'fees', label: '极速缴费', done: () => !!detail.fee_ok }] : []),
      ...(has('dorm.assign') ? [{ key: 'dorm', label: '秒分宿舍', done: () => !!detail.dorm }] : []),
      ...(has(['classroom.assign', 'classroom.view']) ? [{ key: 'seat', label: '分配教室座位', done: () => Boolean(detail.seat && detail.seat.seat_id) }] : []),
      ...(has('supply.record') ? [{ key: 'supplies', label: '领物资', done: () => (detail.supplies || []).some(x => x.status === '已领') }] : []),
      ...(has(['watercard.issue', 'watercard.manage']) ? [{ key: 'watercard', label: '登记水卡', done: () => Boolean((detail.water_card && detail.water_card.card_no) || detail.student.water_card_no) }] : []),
      ...(has('book.give') ? [{ key: 'books', label: '发教材', done: () => (detail.books || []).some(x => x.count > 0) }] : []),
      { key: 'sms', label: '通知短信', done: () => smsNotified },
    ];
    let curStep = steps.some(x => x.key === startStep) ? startStep : steps[0].key;
    const stepBar = el('div', { class: 'stepper' });
    const feeBanner = el('div');
    const stepBody = el('div');
    const headBadges = el('div', { class: 'row', style: 'gap:6px' });
    const stepOverride = {}; // { dorm: reason, supplies: reason, books: reason }

    function isGateLocked(stepKey) {
      return !detail.fee_ok && state.settings.fee_gate_strict !== '0' && !stepOverride[stepKey];
    }

    function overridePayload(stepKey) {
      const reason = stepOverride[stepKey];
      return reason ? { override_fee: true, override_reason: reason } : {};
    }

    function renderFeeBanner() {
      if (detail.fee_ok) {
        feeBanner.replaceChildren(el('div', { class: 'fee-gate-banner is-paid' },
          el('div', { class: 'row gap-2' },
            icon('check-circle', 16),
            el('span', {}, '费用已交清，可依次办理：分配宿舍 → 分配教室座位 → 领物资 → 登记水卡 → 领教材')
          )
        ));
      } else {
        const goPay = () => {
          if (steps.some(x => x.key === 'fees')) switchStep('fees');
          else navigate('#fees', { sid: s.id });
        };
        feeBanner.replaceChildren(el('div', { class: 'fee-gate-banner is-unpaid' },
          el('div', { class: 'row gap-2' },
            icon('alert-triangle', 16),
            el('span', {}, '费用未交清，请先交清费用后再办理：分配宿舍 → 分配教室座位 → 领物资 → 登记水卡 → 领教材')
          ),
          btn('去缴费', { size: 'sm', variant: 'outline', iconName: 'wallet', onClick: goPay })
        ));
      }
    }

    function renderFeeGateLock(stepKey, stepLabel) {
      const goPay = () => {
        if (steps.some(x => x.key === 'fees')) switchStep('fees');
        else navigate('#fees', { sid: s.id });
      };
      const reasonInp = el('input', { class: 'input input-sm', placeholder: '请输入特批放行原因（必填，如助学贷款/领导批示）' });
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
            switchStep(stepKey);
          },
        })
      );
      const canOverride = has('fee.override');
      const prevIdx = steps.findIndex(x => x.key === stepKey) - 1;
      return el('div', { class: 'stack-sm' },
        el('div', { class: 'fee-gate-lock' },
          el('div', { class: 'row gap-2' },
            icon('shield-alert', 20),
            el('strong', {}, `当前未交清费用，暂不可办理「${stepLabel}」`)
          ),
          el('p', { class: 'muted', style: 'margin:0' }, '系统已开启缴费门禁。请先完成必缴费用，或由具备「未缴特批放行」权限的老师填写原因后特批办理。'),
          el('div', { class: 'row gap-2' },
            btn('先去缴费', { size: 'sm', iconName: 'wallet', onClick: goPay }),
            canOverride ? btn('特批放行（需填原因）', {
              size: 'sm',
              variant: 'outline',
              iconName: 'shield-alert',
              onClick: () => { overrideBox.hidden = !overrideBox.hidden; if (!overrideBox.hidden) reasonInp.focus(); },
            }) : null
          ),
          canOverride ? overrideBox : null
        ),
        el('div', { class: 'row-between' },
          prevIdx >= 0 ? btn('上一步', { size: 'sm', variant: 'outline', iconName: 'arrow-left', onClick: () => switchStep(steps[prevIdx].key) }) : el('span'),
          nextStepKey() ? btn('跳过', { size: 'sm', variant: 'ghost', onClick: () => switchStep(nextStepKey()) }) : null
        )
      );
    }

    function refreshHeadBadges() {
      const seatTxt = seatLabel(detail.seat) || seatLabel(detail.student);
      const wcNo = (detail.water_card && detail.water_card.card_no) || detail.student.water_card_no || '';
      headBadges.replaceChildren(...[
        pill(detail.student.status, statusTone(detail.student.status)),
        detail.student.has_idcard === false ? pill('未采身份证', 'warn') : null,
        pill(detail.fee_ok ? '必缴已齐' : '缴费未齐', detail.fee_ok ? 'ok' : 'warn'),
        detail.dorm ? pill(dormFullLabel(detail.dorm), 'info') : pill('未分宿', 'neutral'),
        seatTxt ? pill(seatTxt, 'info') : pill('未排座', 'neutral'),
        wcNo ? pill(`水卡 ${wcNo}`, 'ok') : pill('未绑水卡', 'neutral'),
      ].filter(Boolean));
      renderFeeBanner();
    }

    function nextStepKey() {
      const idx = steps.findIndex(x => x.key === curStep);
      return idx >= 0 && idx < steps.length - 1 ? steps[idx + 1].key : null;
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
      stepBar.replaceChildren(...steps.map((st, idx) => {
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
      }));
    }

    function advanceOrFinish() {
      const nk = nextStepKey();
      if (nk) { switchStep(nk); return; }
      toast(`${detail.student.name} 接待流程已完成`, 'ok');
      if (autoNext) closeWorkbench(true);
    }

    async function switchStep(key) {
      releaseCamOnly();
      curStep = key;
      renderStepBar();
      const stu = detail.student;

      if (key === 'info') {
        const canConfirm = has('student.edit') && ['已导入', '报到中'].includes(stu.status);
        const missingId = !stu.has_idcard;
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
        const repNo = el('input', { class: 'input num', value: stu.report_no || '', placeholder: '报到号', disabled: !canConfirm });
        const cType = el('input', { class: 'input', value: stu.course_type || '', placeholder: '课型（如全程班/冲刺班）', disabled: !canConfirm });
        const eth = el('input', { class: 'input', value: stu.ethnicity || '', placeholder: '民族（如汉族）', disabled: !canConfirm });
        const sch = el('input', { class: 'input', value: stu.school || '', placeholder: '学校', disabled: !canConfirm });
        const grd = el('input', { class: 'input', value: stu.grade || '', placeholder: '年级', disabled: !canConfirm });
        const c2n = el('input', { class: 'input', value: stu.contact2_name || '', placeholder: '家长/备用联系人姓名', disabled: !canConfirm });
        const c2p = el('input', { class: 'input num', value: stu.contact2_phone || '', placeholder: '备用联系电话', disabled: !canConfirm });
        const maj = el('input', { class: 'input', value: stu.major || '', placeholder: '报考专业', disabled: !canConfirm });
        const hlth = el('input', { class: 'input', value: stu.health_status || '', placeholder: '如良好 / 过敏史 / 慢性病 / 需重点关注', disabled: !canConfirm });
        const reqs = el('input', { class: 'input', value: stu.requests || '', placeholder: '学生诉求（如床位偏好等）', disabled: !canConfirm });
        const arrInp = el('input', { class: 'input num', type: 'datetime-local', value: toDatetimeLocal(stu.arrived_at || stu.checkin_at || ''), disabled: !canConfirm });
        const cp = classCombo(stu.campus || '', cachedCampuses, '选已有校区或输入新校区');
        const cl = classCombo(stu.class_name || '', cachedClasses, '选已有班级或输入新班级');
        cp.input.disabled = !canConfirm;
        cl.input.disabled = !canConfirm;
        const rcs = parseReceipts(stu);
        const rcDep = el('input', { type: 'checkbox', checked: rcs.deposit_receipt, disabled: !canConfirm });
        const rcDorm = el('input', { type: 'checkbox', checked: rcs.dorm_receipt, disabled: !canConfirm });
        const rcSign = el('input', { type: 'checkbox', checked: rcs.signed, disabled: !canConfirm });
        const camArea = el('div');
        const canUndo = has('student.edit') && stu.status === '报到中' && !detail.fees.length && !detail.dorm && !detail.supplies.length && !detail.books.length && !detail.att.length && !detail.leaves.length;

        const confirmBtn = canConfirm ? btn(stu.status === '已导入' ? '确认报到并下一步' : '保存核对并下一步', {
          iconName: 'check',
          onClick: () => runAction(confirmBtn, async () => {
            const payload = {
              student_id: stu.id,
              name: nm.value.trim(),
              phone: ph.value.trim(),
              report_no: repNo.value.trim(),
              course_type: cType.value.trim(),
              ethnicity: eth.value.trim(),
              school: sch.value.trim(),
              grade: grd.value.trim(),
              receipts: {
                deposit_receipt: rcDep.checked,
                dorm_receipt: rcDorm.checked,
                signed: rcSign.checked,
              },
              contact2_name: c2n.value.trim(),
              contact2_phone: c2p.value.trim(),
              major: maj.value.trim(),
              health_status: hlth.value.trim(),
              requests: reqs.value.trim(),
              arrived_at: fromDatetimeLocal(arrInp.value),
              campus: cp.input.value.trim(),
              class_name: cl.input.value.trim(),
              photo_b64: photoB64,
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
              invalidateMetaCache('classes');
              invalidateMetaCache('campuses');
              bumpPhoto(stu.id);
              sfx('ok');
              if (r.fee_ok) celebrate();
              toast(`${r.student.name} 报到已确认`, 'ok');
              await refreshDetail();
              loadQueueCounts();
              loadList(false, true);
              advanceOrFinish();
            },
          }),
        }) : null;
        if (canConfirm) {
          [idInp, nm, ph, repNo, cType, eth, sch, grd, c2n, c2p, maj, hlth, reqs, cp.input, cl.input].forEach(x => x.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') { e.preventDefault(); confirmBtn.click(); }
          }));
        }

        stepBody.replaceChildren(el('div', { class: 'stack' },
          !canConfirm ? el('div', { class: 'notice', 'data-tone': 'info' }, `该生当前状态为「${stu.status}」，可直接切换上方步骤查看或办理缴费/宿舍/物资/发书。`) : null,
          el('div', { class: 'grid-2' },
            el('div', { class: 'field' }, el('label', {}, '身份证号'), idInp, idHint),
            el('div', { class: 'field' }, el('label', {}, '姓名'), nm),
            el('div', { class: 'field' }, el('label', {}, '手机号（二次确认）'), ph),
            el('div', { class: 'field' }, el('label', {}, '报到号'), repNo),
            el('div', { class: 'field' }, el('label', {}, '课型'), cType),
            el('div', { class: 'field' }, el('label', {}, '民族'), eth),
            el('div', { class: 'field' }, el('label', {}, '学校'), sch),
            el('div', { class: 'field' }, el('label', {}, '年级'), grd),
            el('div', { class: 'field' }, el('label', {}, '报考专业'), maj),
            el('div', { class: 'field' }, el('label', {}, '第二联系人姓名'), c2n),
            el('div', { class: 'field' }, el('label', {}, '第二联系人电话'), c2p),
            el('div', { class: 'field' }, el('label', {}, '校区'), cp),
            el('div', { class: 'field' }, el('label', {}, '班级'), cl),
            el('div', { class: 'field' }, el('label', {}, '健康状况'), hlth, buildHealthChips(hlth, !canConfirm)),
            el('div', { class: 'field' }, el('label', {}, '学生诉求'), reqs),
            el('div', { class: 'field' }, el('label', {}, '到校时间'), arrInp)
          ),
          el('div', { class: 'receipt-check-bar' },
            el('strong', { class: 'muted-sm' }, '领取凭证与签到：'),
            el('label', { class: 'check-label' }, rcDep, '定金收据已核验'),
            el('label', { class: 'check-label' }, rcDorm, '住宿收据已核验'),
            el('label', { class: 'check-label' }, rcSign, '学员本人已签到')
          ),
          camArea,
          el('div', { class: 'row-between' },
            el('div', { class: 'row', style: 'gap:8px' },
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
          setTimeout(() => (missingId ? idInp : ph).focus(), 20);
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
            btn('上一步', { size: 'sm', variant: 'outline', iconName: 'arrow-left', onClick: () => switchStep('info') }),
            nextStepKey() ? btn('下一步：分宿 / 物资', { size: 'sm', variant: 'outline', iconName: 'arrow-right', onClick: () => switchStep(nextStepKey()) }) : null
          )
        ));
      } else if (key === 'seat') {
        const curSeat = detail.seat && detail.seat.seat_id ? detail.seat : (stu.seat_no ? {
          seat_id: stu.seat_id,
          seat_no: stu.seat_no,
          classroom_id: stu.classroom_id,
          classroom_name: stu.classroom_name,
        } : null);
        if (!curSeat && isGateLocked('seat')) {
          stepBody.replaceChildren(renderFeeGateLock('seat', '分配教室座位'));
          return;
        }
        stepBody.replaceChildren(skeletonRows(2));
        let crResp;
        try {
          const qs = stu.campus ? `?campus=${encodeURIComponent(stu.campus)}` : '';
          crResp = await api('/api/classrooms' + qs, undefined, 'GET', { silent: true });
        } catch (e) {
          stepBody.replaceChildren(el('div', { class: 'text-danger' }, e.message || '加载教室列表失败'));
          return;
        }
        const rooms = crResp.classrooms || crResp.items || [];
        const matchedRoom = (detail.seat && rooms.find(r => Number(r.id) === Number(detail.seat.classroom_id)))
          || rooms.find(r => stu.class_name && r.class_name === stu.class_name)
          || rooms[0]
          || null;
        const stuSchool = String(stu.school || '').trim();
        let recSeats = [];
        let onlyOtherCols = false;
        if (matchedRoom && has(['classroom.assign', 'classroom.view'])) {
          try {
            const detailCr = await api(`/api/classroom/layout?classroom_id=${encodeURIComponent(matchedRoom.id)}&all_campus=0`, undefined, 'GET', { silent: true });
            const allSeats = detailCr.seats || [];
            const colSchools = detailCr.col_schools || {};
            const free = allSeats.filter(st => st.status === 'seat' && !st.occupant);
            const sortFront = (a, b) => (Number(a.r) - Number(b.r)) || (Number(a.c) - Number(b.c));
            const mine = [];
            const pub = [];
            const other = [];
            for (const st of free) {
              const cs = colSchools[st.c] || colSchools[String(st.c)] || null;
              const ownerSchool = String((cs && cs.school) || '').trim();
              const ownerName = String((cs && cs.name) || st.zone || '').trim();
              const ownerLabel = ownerSchool || ownerName;
              const isMine = Boolean(stuSchool && (
                ownerSchool === stuSchool
                || ownerName === stuSchool
                || String(st.zone || '').trim() === stuSchool
              ));
              const isOther = !isMine && Boolean(ownerLabel);
              const wrapped = { st, tier: isMine ? 0 : (isOther ? 2 : 1), ownerLabel };
              if (wrapped.tier === 0) mine.push(wrapped);
              else if (wrapped.tier === 1) pub.push(wrapped);
              else other.push(wrapped);
            }
            mine.sort((a, b) => sortFront(a.st, b.st));
            pub.sort((a, b) => sortFront(a.st, b.st));
            other.sort((a, b) => sortFront(a.st, b.st));
            if (mine.length || pub.length) {
              recSeats = [...mine, ...pub].slice(0, 16);
              onlyOtherCols = false;
            } else {
              recSeats = other.slice(0, 16);
              onlyOtherCols = other.length > 0;
            }
          } catch { recSeats = []; }
        }
        const canSeatAssign = has('classroom.assign');
        const prevIdx = steps.findIndex(x => x.key === 'seat') - 1;
        stepBody.replaceChildren(...[el('div', { class: 'stack' },
          stepOverride.seat ? el('div', { class: 'notice', 'data-tone': 'warn' },
            el('div', { class: 'row-between' },
              el('span', {}, `已启用未缴特批放行（原因：${stepOverride.seat}）`),
              btn('取消特批', { size: 'sm', variant: 'ghost', onClick: () => { delete stepOverride.seat; switchStep('seat'); } })
            )
          ) : null,
          el('div', { class: 'row-between', style: 'flex-wrap:wrap;gap:8px' },
            el('div', { class: 'muted-sm' }, matchedRoom
              ? `当前推荐教室：「${matchedRoom.name}」${matchedRoom.class_name ? `（绑定 ${matchedRoom.class_name}）` : ''}${stuSchool ? ` · 学员学校：${stuSchool}` : ''}`
              : `「${stu.campus || '未分校区'}」暂未创建教室`),
            btn('打开教室排座大图', {
              size: 'sm', variant: 'outline', iconName: 'grid',
              onClick: () => navigate('#classrooms', { cid: matchedRoom ? matchedRoom.id : '', sid: stu.id }),
            })
          ),
          curSeat
            ? el('div', { class: 'row-between', style: 'padding:12px 14px;background:var(--tone-ok-bg);border:1px solid var(--tone-ok-bd);border-radius:var(--radius)' },
                el('div', {},
                  el('strong', { style: 'font-size:1.05rem' }, `已安排座位：${seatLabel(curSeat)}`),
                  el('div', { class: 'muted-sm' }, '如需调整座位，可点击右上角「打开教室排座大图」由老师统一调座或互换')
                ),
                canSeatAssign ? btn('取消座位', {
                  size: 'sm', variant: 'outline',
                  onClick: (e) => runAction(e.currentTarget, () => api('/api/seat/unassign', { student_id: stu.id }), {
                    okMsg: '已取消教室座位',
                    onDone: async () => {
                      await refreshDetail();
                      loadList(false, true);
                      switchStep('seat');
                    },
                  }),
                }) : null
              )
            : (matchedRoom && canSeatAssign && recSeats.length
                ? el('div', { class: 'stack-sm' },
                    el('div', { class: 'muted-sm' }, onlyOtherCols
                      ? '提示：本校指定列与公共列均已满，以下为其余学校列空座兜底（点击分配）：'
                      : '推荐空座（优先本校指定列 → 公共列，按前排顺序，点击一键分配）：'),
                    el('div', { class: 'bed-picker-grid' }, ...recSeats.map(({ st, tier, ownerLabel }) => el('button', {
                      type: 'button',
                      class: tier === 0
                        ? 'bed-pick-chip is-priority is-exclusive'
                        : (tier === 1 ? 'bed-pick-chip is-mixed' : 'bed-pick-chip'),
                      onclick: (e) => runAction(e.currentTarget, () => api('/api/seat/assign', { student_id: stu.id, seat_id: st.id, ...overridePayload('seat') }), {
                        onDone: async (r) => {
                          if (!r) return;
                          sfx('ok');
                          toast(`已排座：${r.classroom_name || matchedRoom.name} · ${r.seat_no}号座`, 'ok');
                          await refreshDetail();
                          loadList(false, true);
                          advanceOrFinish();
                        },
                      }),
                    },
                      el('strong', {}, `第${st.c}列 · ${st.r}排 · ${st.seat_no || `${st.r}-${st.c}`}号`),
                      el('span', { class: 'muted-sm' }, tier === 0
                        ? `${stuSchool}指定列`
                        : (tier === 1 ? '公共列' : `其他学校列${ownerLabel ? `（${ownerLabel}）` : ''}`))
                    )))
                  )
                : el('div', { class: 'notice', 'data-tone': 'info' },
                    matchedRoom
                      ? (canSeatAssign ? '该教室暂无推荐空座，可点击右上角「打开教室排座大图」切换其他教室。' : '当前账号为只读查看教室权限，如需排座请联系有「分配座位」权限的老师。')
                      : '当前校区尚未建立教室，可先跳过或前往「教室座位」页新建教室。'
                  )),
          el('div', { class: 'row-between' },
            prevIdx >= 0 ? btn('上一步', { size: 'sm', variant: 'outline', iconName: 'arrow-left', onClick: () => switchStep(steps[prevIdx].key) }) : el('span'),
            nextStepKey() ? btn('下一步', { size: 'sm', variant: 'outline', iconName: 'arrow-right', onClick: () => switchStep(nextStepKey()) }) : null
          )
        )].filter(Boolean));
      } else if (key === 'sms') {
        stepBody.replaceChildren(skeletonRows(2));
        let pv;
        try {
          pv = await api('/api/sms/preview', { student_id: stu.id }, 'POST', { silent: true });
        } catch (e) {
          stepBody.replaceChildren(el('div', { class: 'text-danger' }, e.message || '加载短信预览失败'));
          return;
        }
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
              el('div', { class: 'row gap-2' },
                el('strong', {}, '报到完成通知短信'),
                pill(pv.configured ? `已启用 ${pv.provider}` : '未配置网关（可一键复制）', pv.configured ? 'ok' : 'warn')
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
                  try {
                    if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(text);
                  } catch {}
                  return await api('/api/sms/send', { student_id: stu.id, mode: 'copy', content: text });
                }, {
                  okMsg: '通知文案已复制并记录留痕',
                  onDone: async () => {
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
              btn('打印入住回执', { variant: 'outline', iconName: 'printer', onClick: () => printReceipt(detail) }),
              btn('完成并接待下一位', { iconName: 'check', onClick: () => { toast(`${stu.name} 接待完成`, 'ok'); closeWorkbench(true); } })
            )
          )
        ));
      } else if (key === 'dorm' || key === 'supplies' || key === 'watercard' || key === 'books') {
        const campusItems = await getCampusItems().catch(() => []);
        if (campusItems.length > 0 && !String(stu.campus || '').trim()) {
          const stepLabel = key === 'dorm' ? '分宿舍' : (key === 'supplies' ? '领物资' : (key === 'watercard' ? '登记水卡' : '发教材'));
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
          if (!detail.dorm && isGateLocked('dorm')) {
            stepBody.replaceChildren(renderFeeGateLock('dorm', '分配宿舍及床铺'));
            return;
          }
          stepBody.replaceChildren(skeletonRows(2));
          let dj;
          const dormQs = stu.campus ? `?campus=${encodeURIComponent(stu.campus)}` : '?campus=__none__';
          try { dj = await api('/api/dorms' + dormQs, undefined, 'GET', { silent: true }); }
          catch (e) { stepBody.replaceChildren(el('div', { class: 'text-danger' }, e.message)); return; }
          const stuCampus = String(stu.campus || '').trim();
          const stuClass = String(stu.class_name || '').trim();
          const occByDorm = new Map();
          (dj.occupants || []).forEach(o => {
            if (!occByDorm.has(o.dorm_id)) occByDorm.set(o.dorm_id, new Set());
            if (Number(o.bed_no) > 0) occByDorm.get(o.dorm_id).add(Number(o.bed_no));
          });
          const getFreeBeds = (d) => {
            if (Array.isArray(d.beds_map) && d.beds_map.length) {
              return d.beds_map.filter(b => !b.occupant && !b.student_id).map(b => ({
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
          const allAvail = (dj.dorms || []).filter(d => !d.bad && d.sex === stu.sex && d.used < d.beds && String(d.campus || '').trim() === stuCampus);
          const classDorms = allAvail.filter(d => d.class_id && stuClass && d.class_name === stuClass);
          const mixedDorms = allAvail.filter(d => !d.class_id);
          const avail = [...classDorms, ...mixedDorms];

          const assignBed = (btnEl, dormObj, bedObj) => runAction(btnEl, async () => {
            try {
              return await api('/api/dorm/assign', {
                student_id: stu.id,
                dorm_id: dormObj.id,
                ...(bedObj ? { bed_no: bedObj.bed_no } : {}),
                ...overridePayload('dorm'),
              });
            } catch (err) {
              sfx('err');
              throw err;
            }
          }, {
            onDone: async (r) => {
              if (!r) return;
              sfx('ok');
              toast(`已分配：${dormObj.building} ${dormObj.room} · ${r.bed_name || (r.bed_no ? `${r.bed_no}号床` : '')}`, 'ok');
              await refreshDetail();
              loadQueueCounts();
              loadList(false, true);
              advanceOrFinish();
            },
          });

          const sel = el('select', { class: 'select', 'aria-label': '选择同性空床宿舍' },
            avail.length
              ? avail.map(d => el('option', { value: d.id }, `${d.class_id ? '[本班优先] ' : '[混合宿舍] '}${d.building} ${d.floor}层 ${d.room}（${d.sex} ${d.used}/${d.beds}）`))
              : el('option', { value: '' }, `「${stuCampus || '未分校区'}」暂无可分配的「${stu.sex}」宿舍床位`)
          );
          const quickAssign = (btnEl, strategy) => runAction(btnEl, async () => {
            try {
              return await api('/api/dorm/quick-assign', {
                student_id: stu.id,
                strategy,
                ...overridePayload('dorm'),
              });
            } catch (e) {
              sfx('err');
              throw e;
            }
          }, {
            onDone: async (r) => {
              if (!r) return;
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
              for (const b of freeBeds.slice(0, 8)) {
                chips.push(el('button', {
                  type: 'button',
                  class: isClassTier ? 'bed-pick-chip is-priority is-exclusive' : 'bed-pick-chip is-mixed',
                  onclick: (e) => assignBed(e.currentTarget, d, b),
                },
                  el('strong', {}, `${d.building} ${d.room} · ${b.bed_name}`),
                  el('span', { class: 'muted-sm' }, isClassTier ? '本班优先' : '混合宿舍')
                ));
              }
            }
            if (!chips.length) return null;
            return el('div', { class: 'stack-sm' },
              el('div', { class: 'row gap-1' },
                pill(isClassTier ? '本班优先' : '混合宿舍', isClassTier ? 'info' : 'neutral'),
                el('span', { class: 'muted-sm' }, title)
              ),
              el('div', { class: 'bed-picker-grid' }, ...chips)
            );
          };

          stepBody.replaceChildren(...[el('div', { class: 'stack' },
            stepOverride.dorm ? el('div', { class: 'notice', 'data-tone': 'warn' },
              el('div', { class: 'row-between' },
                el('span', {}, `已启用未缴特批放行（原因：${stepOverride.dorm}）`),
                btn('取消特批', { size: 'sm', variant: 'ghost', onClick: () => { delete stepOverride.dorm; switchStep('dorm'); } })
              )
            ) : null,
            stuCampus ? el('div', { class: 'muted-sm' }, `仅显示「${stuCampus}」同性别可分配床位（优先本班专属宿舍，其次混合宿舍）`) : null,
            detail.dorm
              ? el('div', { class: 'row-between', style: 'padding:12px 14px;background:var(--tone-ok-bg);border:1px solid var(--tone-ok-bd);border-radius:var(--radius)' },
                  el('div', {},
                    el('strong', { style: 'font-size:1.1rem' }, `已入住：${dormFullLabel(detail.dorm)}`),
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
                    btn('一键优先分宿（含床号）', { iconName: 'sparkles', disabled: !avail.length, onClick: (e) => quickAssign(e.currentTarget, 'class') }),
                    btn('顺序紧凑一键秒分', { variant: 'outline', disabled: !avail.length, onClick: (e) => quickAssign(e.currentTarget, 'compact') })
                  ),
                  renderBedGroup(`本班（${stuClass || '—'}）专属空铺`, classDorms, true),
                  renderBedGroup('本校区混合宿舍空铺', mixedDorms, false),
                  !avail.length ? el('div', { class: 'notice', 'data-tone': 'warn' }, `「${stuCampus || '未分校区'}」暂无可分配给该生的空床（请前往宿舍页建房或设置混合/本班专属宿舍）`) : null,
                  el('div', { class: 'row gap-2' },
                    sel,
                    btn('分配到选定宿舍', {
                      variant: 'outline', disabled: !avail.length,
                      onClick: (e) => {
                        const targetDorm = avail.find(x => String(x.id) === sel.value);
                        if (targetDorm) assignBed(e.currentTarget, targetDorm, null);
                      },
                    })
                  )
                ),
            el('div', { class: 'row-between' },
              btn('上一步', { size: 'sm', variant: 'outline', iconName: 'arrow-left', onClick: () => switchStep(steps[steps.findIndex(x => x.key === 'dorm') - 1].key) }),
              nextStepKey() ? btn('下一步', { size: 'sm', variant: 'outline', iconName: 'arrow-right', onClick: () => switchStep(nextStepKey()) }) : null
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
              btn('上一步', { size: 'sm', variant: 'outline', iconName: 'arrow-left', onClick: () => switchStep(steps[steps.findIndex(x => x.key === 'supplies') - 1].key) }),
              el('div', { class: 'row gap-2' },
                cat.length ? btn('保存物资并下一步', {
                  iconName: 'check',
                  onClick: (e) => runAction(e.currentTarget, () => api('/api/supply/batch-set', { student_id: stu.id, items: items.map(x => x.get()), ...overridePayload('supplies') }), {
                    onDone: async () => {
                      sfx('ok');
                      toast('物资已保存', 'ok');
                      await refreshDetail();
                      advanceOrFinish();
                    },
                  }),
                }) : null,
                nextStepKey() ? btn('跳过', { size: 'sm', variant: 'ghost', onClick: () => switchStep(nextStepKey()) }) : null
              )
            )
          ));
        } else if (key === 'watercard') {
          const curCard = (detail.water_card && detail.water_card.card_no)
            ? detail.water_card
            : (stu.water_card_no ? { id: stu.water_card_id, card_no: stu.water_card_no, status: 'issued' } : null);
          if (!curCard && isGateLocked('watercard')) {
            stepBody.replaceChildren(renderFeeGateLock('watercard', '登记水卡'));
            return;
          }
          const prevIdx = steps.findIndex(x => x.key === 'watercard') - 1;
          const canIssueWc = has(['watercard.issue', 'watercard.manage']);
          if (curCard) {
            const openReplaceDlg = () => {
              const newInp = el('input', {
                class: 'input reader-input num',
                placeholder: '请将新水卡贴近 ID 读卡器自动刷入，或手输新卡号',
                maxlength: 40,
              });
              const noteInp = el('input', { class: 'input input-sm', placeholder: '备注（如挂失补卡原因，可选）' });
              const submitReplace = async (targetBtn) => {
                const nextNo = newInp.value.trim();
                if (!nextNo) { toast('请刷入或输入新水卡号', 'warn'); newInp.focus(); return false; }
                const r = await runAction(targetBtn, () => api('/api/watercards/status', {
                  card_id: curCard.id,
                  action: 'replace',
                  new_card_no: nextNo,
                  note: noteInp.value.trim() || '报到现场挂失补卡',
                }), {
                  okMsg: `已补换为水卡 ${nextNo}`,
                  onDone: async () => {
                    sfx('ok');
                    await refreshDetail();
                    loadList(false, true);
                    switchStep('watercard');
                  },
                });
                if (r === undefined) return false;
                return true;
              };
              const dlgRef = openDialog({
                title: `挂失补卡（原卡：${curCard.card_no}）`,
                description: '保存后原水卡自动标记为挂失并释放，新水卡（未入库将自动建卡）绑定给当前学员',
                content: el('div', { class: 'stack-sm' },
                  el('div', { class: 'field' }, el('label', {}, '新水卡号（ID 读卡器直刷）'), newInp),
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
                  el('strong', {}, '已绑定水卡：'),
                  el('span', { class: 'wc-badge is-issued num' }, curCard.card_no)
                ),
                canIssueWc ? el('div', { class: 'row gap-2' },
                  btn('挂失补卡', { size: 'sm', variant: 'outline', iconName: 'rotate-ccw', onClick: openReplaceDlg }),
                  btn('退卡回库', {
                    size: 'sm', variant: 'destructive-outline',
                    onClick: async (e) => {
                      const target = e && e.currentTarget;
                      const ok = await askConfirm('确认退卡回库？', `将 ${stu.name} 的水卡「${curCard.card_no}」解绑并退回空闲水卡库。`, { danger: true, ok: '确认退卡' });
                      if (!ok) return;
                      await runAction(target, () => api('/api/watercards/return', {
                        card_id: curCard.id,
                        student_id: stu.id,
                        note: '报到工作台退卡',
                      }), {
                        okMsg: '已退卡回库',
                        onDone: async () => {
                          await refreshDetail();
                          loadList(false, true);
                          switchStep('watercard');
                        },
                      });
                    },
                  })
                ) : null
              ),
              el('div', { class: 'row-between' },
                prevIdx >= 0 ? btn('上一步', { size: 'sm', variant: 'outline', iconName: 'arrow-left', onClick: () => switchStep(steps[prevIdx].key) }) : el('span'),
                nextStepKey() ? btn('下一步', { iconName: 'arrow-right', onClick: () => switchStep(nextStepKey()) }) : null
              )
            ));
            return;
          }
          const cardInp = el('input', {
            class: 'input reader-input num',
            placeholder: '将水卡贴近 ID 读卡器自动刷入，或手动输入水卡号回车',
            maxlength: 40,
            autocomplete: 'off',
            'aria-label': '水卡号读卡器输入',
          });
          const doIssue = (btnEl) => runAction(btnEl, async () => {
            const cno = cardInp.value.trim();
            if (!cno) throw new Error('请刷入或输入水卡号');
            try {
              return await api('/api/watercards/issue', {
                student_id: stu.id,
                card_no: cno,
                ...overridePayload('watercard'),
              });
            } catch (err) {
              sfx('err');
              throw err;
            }
          }, {
            onDone: async (r) => {
              if (!r) return;
              sfx('ok');
              toast(`已绑定水卡 ${r.card && r.card.card_no ? r.card.card_no : cardInp.value.trim()}${r.auto_created ? '（已自动入库）' : ''}`, 'ok');
              await refreshDetail();
              loadList(false, true);
              advanceOrFinish();
            },
          });
          const bindBtn = btn('确认绑定水卡', {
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
            stepOverride.watercard ? el('div', { class: 'notice', 'data-tone': 'warn' },
              el('div', { class: 'row-between' },
                el('span', {}, `已启用未缴特批放行（原因：${stepOverride.watercard}）`),
                btn('取消特批', { size: 'sm', variant: 'ghost', onClick: () => { delete stepOverride.watercard; switchStep('watercard'); } })
              )
            ) : null,
            el('div', { class: 'stack-sm' },
              el('div', { class: 'row gap-1 muted-sm' },
                icon('radio', 15),
                el('span', {}, 'ID 读卡器已就绪：将水卡贴近读卡器自动刷入，或手动输入卡号后按回车（未入库新卡将自动入库到当前校区）')
              ),
              el('div', { class: 'row gap-2' }, cardInp, bindBtn)
            ),
            el('div', { class: 'row-between' },
              prevIdx >= 0 ? btn('上一步', { size: 'sm', variant: 'outline', iconName: 'arrow-left', onClick: () => switchStep(steps[prevIdx].key) }) : el('span'),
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
              btn('上一步', { size: 'sm', variant: 'outline', iconName: 'arrow-left', onClick: () => switchStep(steps[steps.findIndex(x => x.key === 'books') - 1].key) }),
              el('div', { class: 'row', style: 'gap:8px' },
                btn('打印入住回执', { variant: 'outline', iconName: 'printer', onClick: () => printReceipt(detail) }),
                nextStepKey() ? btn('下一步：通知短信', { iconName: 'arrow-right', onClick: () => switchStep(nextStepKey()) }) : btn('完成并接待下一位', { iconName: 'check', onClick: () => { toast(`${stu.name} 接待完成`, 'ok'); closeWorkbench(true); } })
              )
            )
          ));
        }
      }
    }

    activeWizard = {
      switchByIndex: (i) => { if (steps[i]) switchStep(steps[i].key); },
    };

    refreshHeadBadges();
    renderStepBar();
    const card = el('section', { class: 'panel', style: 'border-color:var(--primary);box-shadow:var(--shadow-sm)' },
      el('div', { class: 'panel-head', style: 'margin-bottom:10px' },
        el('div', { class: 'row', style: 'gap:10px' },
          el('h2', { class: 'panel-title', style: 'font-size:1.1rem' }, `${s.name}（${s.sex} · ${s.class_name || '未分班'}）`),
          headBadges
        ),
        el('div', { class: 'row', style: 'gap:6px' },
          btn('打印回执', { size: 'sm', variant: 'outline', iconName: 'printer', onClick: () => printReceipt(detail) }),
          btn('完整档案', { size: 'sm', variant: 'outline', onClick: () => state.openStudentDrawer && state.openStudentDrawer(s.id, { listIds: currentIds }) }),
          btn('收起', { size: 'sm', variant: 'ghost', iconName: 'x', onClick: () => closeWorkbench(true) })
        )
      ),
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
        const start = ['已导入', '报到中'].includes(j.student.status) ? 'info' : (has('fee.record') && !j.fee_ok ? 'fees' : 'info');
        await openWizard(j.student.id, start, false);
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
      const start = ['已导入', '报到中'].includes(j.student.status) ? 'info' : (has('fee.record') && !j.fee_ok ? 'fees' : 'info');
      await openWizard(j.student.id, start, fromScan);
    } catch (e) {
      sfx('err');
      shake(input);
      toast(e.message, 'err');
    }
  }

  function renderQuickPills(counts = {}) {
    qpHost.replaceChildren(quickPillsBar([
      { key: 'all', label: '全部', count: counts.all },
      { key: 'imported', label: '待报到', count: counts.imported },
      { key: 'unpaid', label: '报到中·待缴费', tone: 'warn', count: counts.unpaid },
      { key: 'ready', label: '已缴齐·待分宿', tone: 'ok', count: counts.ready },
      { key: 'today', label: '今日新报到', count: counts.today },
      { key: 'enrolled', label: '在训已完成', count: counts.enrolled },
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
      renderQuickPills({
        all: by.reduce((a, b) => a + b.n, 0),
        imported: cnt('已导入'),
        unpaid: q.unpaidCheckin ?? 0,
        ready: q.readyForDorm ?? 0,
        today: q.todayCheckins ?? 0,
        enrolled: cnt('在训'),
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
    setHashParams({ queue: queueKey === 'all' ? '' : queueKey, q: kw, sort: sortVal === 'checkin' ? '' : sortVal });
    if (!silent) listWrap.replaceChildren(skeletonRows(4));
    try {
      const qs = new URLSearchParams({ sort: sortVal, limit: String(PAGE_SIZE), offset: String(offset) });
      if (kw) qs.set('q', kw);
      if (sexSel.value) qs.set('sex', sexSel.value);
      if (clsSel.value) qs.set('class_name', clsSel.value);
      if (queueKey === 'imported') qs.set('status', '已导入');
      else if (queueKey === 'unpaid') { qs.set('status', '报到中'); qs.set('fee', 'unpaid'); }
      else if (queueKey === 'ready') { qs.set('status', '报到中'); qs.set('fee', 'ok'); qs.set('dorm', 'no'); }
      else if (queueKey === 'today') qs.set('today', '1');
      else if (queueKey === 'enrolled') qs.set('status', '在训');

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

      const canEdit = has('student.edit');
      const tbl = el('table', { class: 'tbl' },
        el('thead', {}, el('tr', {},
          el('th', {}, '姓名'), el('th', {}, '性别'), el('th', {}, '班级'), el('th', {}, '手机号'),
          el('th', {}, '状态'), el('th', {}, '缴费'), el('th', {}, '宿舍'),
          el('th', {}, '报到时间'), el('th', {}, '经办人'), el('th', {}, '操作')
        )),
        el('tbody', {}, rows.map(s => {
          const pending = ['已导入', '报到中'].includes(s.status);
          return el('tr', {},
            el('td', {}, el('button', {
              type: 'button', class: 'link-btn',
              onclick: () => pending && canEdit ? openWizard(s.id, 'info') : (state.openStudentDrawer && state.openStudentDrawer(s.id, { listIds: currentIds, onChanged: () => loadList(false, true) })),
            }, s.name)),
            el('td', {}, s.sex),
            el('td', {}, s.class_name || el('span', { class: 'muted' }, '未分班')),
            el('td', { class: 'num nowrap' }, s.phone || el('span', { class: 'muted' }, '未填')),
            el('td', { class: 'nowrap' }, pill(s.status, statusTone(s.status))),
            el('td', { class: 'nowrap' }, s.fee_ok ? pill('已齐', 'ok') : pill(`${s.req_paid || 0}/4`, s.req_paid ? 'warn' : 'neutral')),
            el('td', { class: 'muted nowrap' }, s.dorm_label ? `${s.dorm_label}${bedText(s) ? ` · ${bedText(s)}` : ''}` : '未分配'),
            el('td', { class: 'num muted nowrap' }, fmtDT(s.checkin_at) || '未报到'),
            el('td', { class: 'muted nowrap' }, checkinOp(s)),
            el('td', { class: 'nowrap' }, el('div', { class: 'row', style: 'gap:6px;flex-wrap:nowrap' },
              pending && canEdit
                ? btn(s.status === '已导入' ? '办理报到' : '继续接待', { size: 'sm', onClick: () => openWizard(s.id, s.status === '报到中' && !s.fee_ok && has('fee.record') ? 'fees' : (s.fee_ok && !s.dorm_label && has('dorm.assign') ? 'dorm' : 'info')) })
                : btn('接待/档案', { size: 'sm', variant: 'outline', onClick: () => openWizard(s.id, 'info') })
            ))
          );
        }))
      );
      const cards = el('div', { class: 'dt-mobile' }, ...rows.map(s => el('article', { class: 'm-card' },
        el('div', { class: 'm-card-head' },
          el('span', {}, s.name, el('span', { class: 'muted', style: 'margin-left:6px;font-weight:400' }, `${s.sex} · ${s.class_name || '未分班'}`)),
          pill(s.status, statusTone(s.status))
        ),
        el('div', { class: 'm-card-grid' },
          el('div', { class: 'm-card-kv' }, el('span', { class: 'm-card-k' }, '手机'), el('span', { class: 'num' }, s.phone || '未填')),
          el('div', { class: 'm-card-kv' }, el('span', { class: 'm-card-k' }, '缴费 / 宿舍'), el('span', {}, `${s.fee_ok ? '已齐' : `${s.req_paid || 0}/4`} · ${s.dorm_label ? `${s.dorm_label}${bedText(s) ? ` · ${bedText(s)}` : ''}` : '未分'}`))
        ),
        el('div', { class: 'row' },
          btn('一站式接待', { size: 'sm', onClick: () => openWizard(s.id, 'info') }),
          btn('360° 档案', { size: 'sm', variant: 'outline', onClick: () => state.openStudentDrawer && state.openStudentDrawer(s.id, { listIds: currentIds }) })
        )
      )));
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

  detachScanner = attachGlobalScanner((parsed) => {
    if (scanLive) lookupScan(parsed, true);
  });

  unsubSse = onDataChange(['students', 'checkin', 'fees', 'dorms'], () => {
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

  m.append(
    pageHeader('报到接待大厅', '1 屏走完「建档拍照 → 缴费 → 分宿床位 → 分配教室座位 → 领物资 → 登记水卡 → 发教材 → 通知短信」，按账号权限自动裁剪', [
      liveBtn,
      el('label', { class: 'check-label', style: 'font-size:var(--text-sm)' }, autoChk, '办完自动下一位'),
    ]),
    el('div', { class: 'stack' },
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
          el('div', {}, el('h2', { class: 'panel-title' }, '报到接待列表'), el('p', { class: 'panel-sub' }, '支持 Alt+1~8 切换步骤，支持「姓名 18位身份证」格式直接刷卡')),
          btn('刷新', { size: 'sm', variant: 'outline', iconName: 'refresh', onClick: () => loadList(false) })
        ),
        listWrap,
        pager
      )
    )
  );

  renderQuickPills();
  loadQueueCounts(true);
  await loadList(true);
  const preSid = Number(hp.get('sid') || safeSessionGet('checkin_sid', '') || 0);
  safeSessionRemove('checkin_sid');
  if (preSid) openWizard(preSid, hp.get('step') || 'info');
  else input.focus();
}
