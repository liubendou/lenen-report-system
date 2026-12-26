// 宿舍楼控中心（v4.0：楼层独立分男女 + 专属/混合宿舍 + 床铺级可视化分配 + 缴费门禁）
import {
  api, state, has, fmtDT, statusTone, downloadFile,
  getCampusItems, getHashParams, setHashParams, invalidateMetaCache, onDataChange, navigate,
} from '../api.js';
import {
  el, btn, pill, pageHeader, emptyState, skeletonRows, openDialog, askConfirm, toast,
  STUDENT_STATUSES, fillSelect, opText, matchKw, segControl, quickPillsBar, runAction, truncatedNotice,
} from '../ui.js';
import { icon } from '../icons.js';
import { openDrawer } from '../drawer.js';
import { createDataTable, densityButton } from '../table.js';
import { printDormDoorCards, printTableSheet, printDormAllocationSheet, printHandoverChecklist } from '../print.js';
import { createSignaturePad } from '../signature_pad.js';
import { celebrate, sfx } from '../fx.js';
import { openDormModal, openSmartDormBuilder } from './dorm_builder.js';
import { openLodgingStandardsDialog, buildStayDaysPill, normRoomTypeFE } from '../lodging_standards.js';

const KEY_ACTION_LABELS = {
  issue: '登记领取',
  transfer: '钥匙转交',
  return: '归还老师',
  lost: '丢失扣款',
  reset: '补配重置',
};

function buildKeyBadge(rm, compact = false) {
  const code = String(rm.key_code || '').trim();
  const st = rm.key_status || 'idle';
  if (!code && st === 'idle') return null;
  if (st === 'held') {
    const holder = rm.key_holder_name || '保管中';
    const label = compact ? shortStuName(holder) : `保管中 · ${holder}`;
    return el('span', {
      class: 'key-badge is-held',
      title: `钥匙${code ? ' ' + code : ''}：由 ${holder} 保管`,
    }, icon('key-round', 11), el('span', {}, label));
  }
  if (st === 'returned') {
    return el('span', {
      class: 'key-badge is-returned',
      title: `钥匙${code ? ' ' + code : ''}：已归还老师`,
    }, icon('key-round', 11), el('span', {}, compact ? '已还' : '已归还老师'));
  }
  if (st === 'lost') {
    return el('span', {
      class: 'key-badge is-lost',
      title: `钥匙${code ? ' ' + code : ''}：已丢失，需补配重置`,
    }, icon('key-round', 11), el('span', {}, compact ? '丢失' : '钥匙/锁丢失'));
  }
  return el('span', {
    class: 'key-badge is-idle',
    title: `钥匙/锁编号：${code}（未领取）`,
  }, icon('key-round', 11), el('span', {}, code || '未领'));
}

function isFeeGateStrict() {
  return !state.settings || state.settings.fee_gate_strict !== '0';
}

function normRoomTypeFront(s) {
  const raw = String(s || '').trim();
  if (!raw) return '';
  const map = { '二人间': '2人间', '四人间': '4人间', '六人间': '6人间', '八人间': '8人间' };
  return map[raw] || raw;
}

function buildRoomTypePill(roomType, studentRoomType = '') {
  const rt = String(roomType || '').trim();
  if (!rt) return null;
  const stuRt = normRoomTypeFront(studentRoomType);
  let cls = 'room-type-pill';
  let title = `宿舍户型：${rt}`;
  if (stuRt) {
    if (normRoomTypeFront(rt) === stuRt) {
      cls = 'room-type-pill is-match';
      title = `户型匹配：${rt}`;
    } else {
      cls = 'room-type-pill is-mismatch';
      title = `跨户型提醒：宿舍为 ${rt}，学员意向 ${studentRoomType}`;
    }
  }
  return el('span', { class: cls, title }, rt);
}

function isLodgingUnpaid(stu) {
  if (!stu || stu.lodging === '走读') return false;
  if (stu.lodging_paid === false || stu.arrears_lodging === true) return true;
  return false;
}

function getBedName(rm, bedNo) {
  const idx = Number(bedNo) - 1;
  if (idx >= 0 && Array.isArray(rm.bed_names) && rm.bed_names[idx]) {
    return String(rm.bed_names[idx]);
  }
  return `${bedNo}号床`;
}

function shortBedLabel(name, bedNo) {
  const s = String(name || `${bedNo}号床`).trim();
  if (/^\d+号床$/.test(s)) return s.replace('号床', '床');
  return s.length > 4 ? s.slice(0, 4) : s;
}

function shortStuName(name) {
  const s = String(name || '').trim();
  if (s.length <= 3) return s;
  return s.slice(-2);
}

function buildBedsMap(rm, occ) {
  const count = Math.max(0, Number(rm.beds) || 0);
  if (Array.isArray(rm.beds_map) && rm.beds_map.length) {
    return rm.beds_map.map((b, i) => {
      const bn = Number(b.bed_no) || (i + 1);
      const isMasked = !!b.masked || (!!b.occupied && !b.student_id);
      const hitOcc = b.student_id ? occ.find(o => Number(o.student_id) === Number(b.student_id)) : (isMasked ? null : occ.find(o => Number(o.bed_no) === bn));
      return {
        bed_no: bn,
        bed_name: b.bed_name || getBedName(rm, bn),
        masked: isMasked,
        occ: hitOcc || (b.student_id || isMasked ? { student_id: b.student_id || null, name: b.student_name || b.name || (isMasked ? '已占(他班)' : ''), class_name: b.class_name || '', status: b.status || '', masked: isMasked, bed_no: bn, bed_name: b.bed_name || getBedName(rm, bn) } : null),
      };
    });
  }
  const byBed = new Map();
  for (const o of occ) {
    const bn = Number(o.bed_no) || 0;
    if (bn > 0 && bn <= count) byBed.set(bn, o);
  }
  return Array.from({ length: count }, (_, i) => {
    const bn = i + 1;
    return {
      bed_no: bn,
      bed_name: getBedName(rm, bn),
      occ: byBed.get(bn) || null,
    };
  });
}

function isClassCompatible(rm, stu) {
  if (!rm.class_id) return true;
  if (!stu || !stu.class_name) return false;
  return String(rm.class_name || '') === String(stu.class_name || '');
}

function roomPriorityClass(rm, stu) {
  if (!stu) return 'none';
  if (String(rm.campus || '') !== String(stu.campus || '')) return 'dim';
  if (rm.sex !== stu.sex) return 'dim';
  const hasFree = !rm.bad && rm.used < rm.beds;
  if (rm.class_id) {
    if (stu.class_name && String(rm.class_name || '') === String(stu.class_name)) {
      return hasFree ? 'priority-class' : 'dim';
    }
    return 'other-class';
  }
  return hasFree ? 'priority-mixed' : 'dim';
}

export async function dorm(m) {
  const hp = getHashParams();
  const canAssign = has('dorm.assign');
  const canManage = has('dorm.manage');
  const canKey = has(['dorm.assign', 'dorm.manage', 'depart.process']);
  const canOverrideFee = has('fee.override');
  const canViewStu = has('student.view');
  const canExport = has('report.export');

  function getKeyLostFee() {
    const v = Number(state.settings && state.settings.key_lost_fee);
    return Number.isFinite(v) && v >= 0 ? v : 10;
  }

  function buildSheetQuery(withFormat = '') {
    const qs = new URLSearchParams();
    if (withFormat) qs.set('format', withFormat);
    if (activeCampus) qs.set('campus', activeCampus);
    if (activeSex) qs.set('sex', activeSex);
    if (viewMode === 'grid' && activeBuilding) qs.set('building', activeBuilding);
    const s = qs.toString();
    return s ? `?${s}` : '';
  }

  /* ---- 钥匙 / 锁 5 种交接弹窗 ---- */
  function openKeyIssueDialog(rm, occ, onDone) {
    if (!occ.length) { toast('该宿舍暂无在宿学生可领取钥匙', 'warn'); return; }
    const stuSel = el('select', { class: 'select' },
      ...occ.map(o => el('option', { value: o.student_id }, `${o.name}（${o.bed_name || (o.bed_no ? o.bed_no + '号床' : '在宿')}）`))
    );
    const codeInp = el('input', { class: 'input', maxlength: 30, value: rm.key_code || '', placeholder: '如 K-101（可选）' });
    const noteInp = el('input', { class: 'input', maxlength: 120, placeholder: '可选备注（如含锁1个钥匙1把）' });
    const sigPad = createSignaturePad({ width: 420, height: 130, label: '领取人手写签字（可选）' });
    openDialog({
      title: `登记领取钥匙：${rm.building} ${rm.room}`,
      description: `钥匙 1 把、锁 1 个；若丢失需扣 ${getKeyLostFee()} 元押金。`,
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'field' }, el('label', {}, '领取学生'), stuSel),
        el('div', { class: 'field' }, el('label', {}, '钥匙 / 锁编号'), codeInp),
        el('div', { class: 'field' }, el('label', {}, '备注'), noteInp),
        sigPad.el
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '确认领取',
          variant: 'primary',
          iconName: 'key-round',
          onClick: async ({ event }) => {
            const r = await runAction(event && event.currentTarget, () => api('/api/dorm/key/action', {
              dorm_id: rm.id,
              action: 'issue',
              student_id: Number(stuSel.value),
              key_code: codeInp.value.trim().slice(0, 30),
              note: noteInp.value.trim(),
              sign_to: sigPad.isEmpty() ? '' : sigPad.toDataUrl(),
            }), { okMsg: '已登记钥匙领取' });
            if (r === undefined) return false;
            sfx('ok');
            await reload(true);
            if (onDone) await onDone();
          },
        },
      ],
    });
  }

  function openKeyTransferDialog(rm, occ, onDone) {
    const candidates = occ.filter(o => (
      Number(o.student_id) !== Number(rm.key_holder_id)
      && o.status !== '离校办理中'
      && o.status !== '已离校'
    ));
    if (!candidates.length) {
      toast('同宿舍暂无其他可接收钥匙的在宿同学', 'warn');
      return;
    }
    const toSel = el('select', { class: 'select' },
      ...candidates.map(o => el('option', { value: o.student_id }, `${o.name}（${o.bed_name || (o.bed_no ? o.bed_no + '号床' : '在宿')}）`))
    );
    const noteInp = el('input', { class: 'input', maxlength: 120, placeholder: '可选备注（如原保管人先离校）' });
    const sigFrom = createSignaturePad({ width: 420, height: 110, label: `转交人签字：${rm.key_holder_name || '原保管人'}（可选）` });
    const sigTo = createSignaturePad({ width: 420, height: 110, label: '接收同学签字（可选）' });
    openDialog({
      title: `钥匙转交同室同学：${rm.building} ${rm.room}`,
      description: `当前保管人：${rm.key_holder_name || '未知'}。领取钥匙本人若不再管理，须转交同宿舍其他同学且二人交接确认。`,
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'field' }, el('label', {}, '接收同学'), toSel),
        sigFrom.el,
        sigTo.el,
        el('div', { class: 'field' }, el('label', {}, '交接备注'), noteInp)
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '确认二人交接转交',
          variant: 'primary',
          iconName: 'arrow-left-right',
          onClick: async ({ event }) => {
            const r = await runAction(event && event.currentTarget, () => api('/api/dorm/key/action', {
              dorm_id: rm.id,
              action: 'transfer',
              student_id: rm.key_holder_id,
              to_student_id: Number(toSel.value),
              note: noteInp.value.trim(),
              sign_from: sigFrom.isEmpty() ? '' : sigFrom.toDataUrl(),
              sign_to: sigTo.isEmpty() ? '' : sigTo.toDataUrl(),
            }), { okMsg: '已完成钥匙转交' });
            if (r === undefined) return false;
            sfx('ok');
            await reload(true);
            if (onDone) await onDone();
          },
        },
      ],
    });
  }

  function openKeyReturnDialog(rm, onDone) {
    const noteInp = el('input', { class: 'input', maxlength: 120, placeholder: '可选备注（如锁具完好）' });
    const sigFrom = createSignaturePad({ width: 420, height: 120, label: `归还人签字：${rm.key_holder_name || '学生'}（可选）` });
    openDialog({
      title: `归还钥匙给老师：${rm.building} ${rm.room}`,
      description: `当前保管人：${rm.key_holder_name || '未知'}${rm.key_code ? ` · 编号 ${rm.key_code}` : ''}`,
      content: el('div', { class: 'stack-sm' },
        sigFrom.el,
        el('div', { class: 'field' }, el('label', {}, '归还备注'), noteInp)
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '确认收回钥匙',
          variant: 'primary',
          onClick: async ({ event }) => {
            const r = await runAction(event && event.currentTarget, () => api('/api/dorm/key/action', {
              dorm_id: rm.id,
              action: 'return',
              note: noteInp.value.trim(),
              sign_from: sigFrom.isEmpty() ? '' : sigFrom.toDataUrl(),
            }), { okMsg: '已登记钥匙归还' });
            if (r === undefined) return false;
            sfx('ok');
            await reload(true);
            if (onDone) await onDone();
          },
        },
      ],
    });
  }

  function openKeyLostDialog(rm, onDone) {
    const feeInp = el('input', { class: 'input num', type: 'number', min: '0', max: '1000', step: '0.01', value: String(getKeyLostFee()) });
    const noteInp = el('input', { class: 'input', maxlength: 120, placeholder: '原因说明（如钥匙丢失/锁损坏）' });
    openDialog({
      title: `登记钥匙 / 锁丢失：${rm.building} ${rm.room}`,
      description: `${rm.key_holder_name ? `原保管人：${rm.key_holder_name} · ` : ''}若原保管人正在办理离校，将同步计入其离校扣款。`,
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'field' }, el('label', {}, '应扣押金金额（元）'), feeInp),
        el('div', { class: 'field' }, el('label', {}, '丢失说明'), noteInp)
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '确认登记丢失',
          variant: 'destructive',
          onClick: async ({ event }) => {
            const deduct = Number(feeInp.value);
            if (!Number.isFinite(deduct) || deduct < 0 || deduct > 1000) {
              toast('扣款金额须在 0–1000 元之间', 'warn');
              feeInp.focus();
              return false;
            }
            const r = await runAction(event && event.currentTarget, () => api('/api/dorm/key/action', {
              dorm_id: rm.id,
              action: 'lost',
              deduct_amount: deduct,
              note: noteInp.value.trim(),
            }), { okMsg: `已登记钥匙/锁丢失（扣押金 ¥${deduct}）` });
            if (r === undefined) return false;
            await reload(true);
            if (onDone) await onDone();
          },
        },
      ],
    });
  }

  function openKeyResetDialog(rm, onDone) {
    const codeInp = el('input', { class: 'input', maxlength: 30, value: rm.key_code || '', placeholder: '新钥匙/锁编号（如 K-101B）' });
    const noteInp = el('input', { class: 'input', maxlength: 120, placeholder: '如：已更换新锁并配钥匙' });
    openDialog({
      title: `补配重置钥匙 / 锁：${rm.building} ${rm.room}`,
      description: '重置后状态恢复为「未领取」，可重新登记给新保管学生。',
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'field' }, el('label', {}, '新钥匙 / 锁编号'), codeInp),
        el('div', { class: 'field' }, el('label', {}, '备注'), noteInp)
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '确认重置',
          variant: 'primary',
          onClick: async ({ event }) => {
            const r = await runAction(event && event.currentTarget, () => api('/api/dorm/key/action', {
              dorm_id: rm.id,
              action: 'reset',
              key_code: codeInp.value.trim().slice(0, 30),
              note: noteInp.value.trim(),
            }), { okMsg: '钥匙/锁状态已重置' });
            if (r === undefined) return false;
            await reload(true);
            if (onDone) await onDone();
          },
        },
      ],
    });
  }

  const inCampusHub = (location.hash || '').startsWith('#campus-hub');
  let activeSex = (hp.get('sub') === 'female' || hp.get('sex') === '女') ? '女' : '男';
  let viewMode = hp.get('view') || 'grid'; // grid | occ | rooms
  let activeCampus = hp.get('campus') || ''; // '' = 全部, '__none__' = 未归属, else 校区名
  let activeBuilding = hp.get('b') || '';
  let pickedPending = null; // 选中的待分宿学生，用于高亮可入住房间与床位
  let pendQuick = 'all'; // all | ready | unpaid
  let pendingKw = '';
  let roomKw = '';
  let gridRoomType = '';
  let gridStayDays = '';
  let campusItems = [];
  let unassignedCount = 0;
  const occFilter = { kw: '', b: '', cls: '', status: '' };
  const roomFilter = { kw: '', b: '', status: '', cls: '', rt: '' };
  let data = { dorms: [], floors: [], occupants: [], pending: [], pending_truncated: false, pending_limit: 2000 };
  let loadSeq = 0;
  let clearPickedUi = null;

  const getScopedDorms = () => data.dorms.filter(d => d.sex === activeSex);
  const getScopedOccupants = () => data.occupants.filter(o => o.sex === activeSex);
  const getScopedPending = () => data.pending.filter(p => p.sex === activeSex);
  const sexTitle = () => (activeSex === '女' ? '女生宿舍' : '男生宿舍');
  const syncDormHash = () => {
    const params = { view: viewMode === 'grid' ? '' : viewMode, b: activeBuilding, campus: activeCampus };
    if (!inCampusHub) params.sex = activeSex;
    setHashParams(params);
  };

  const campusBarHost = el('div');
  const claimBarHost = el('div', { hidden: true });
  const summaryWrap = el('div', { class: 'grid-kpi' });
  const stageWrap = el('div', { class: 'stack' });

  function currentCampusParam() {
    return activeCampus === '__none__' ? '' : activeCampus;
  }

  function getFloorSex(campusVal, building, floorNum, fallbackSex = '男') {
    const cp = String(campusVal || '');
    const row = (data.floors || []).find(f => (
      String(f.campus || '') === cp
      && String(f.building || '') === String(building || '')
      && Number(f.floor) === Number(floorNum)
    ));
    return (row && row.sex) ? row.sex : fallbackSex;
  }

  function launchSingleDorm(existing, onDone) {
    openDormModal({
      existing,
      activeBuilding,
      campus: existing ? undefined : currentCampusParam(),
      defaultSex: activeSex,
      floors: data.floors,
      dorms: data.dorms,
      onSaved: () => reload(true),
      onDone,
    });
  }

  function launchSmartBuilder() {
    openSmartDormBuilder({
      dorms: data.dorms,
      floors: data.floors,
      activeBuilding,
      campus: currentCampusParam(),
      defaultSex: activeSex,
      onCreated: async (building, _r, selectedCampus) => {
        activeBuilding = building;
        if (selectedCampus !== undefined && activeCampus && activeCampus !== (selectedCampus || '__none__')) {
          activeCampus = selectedCampus || '__none__';
        }
        await reload(true);
      },
      onSingleCreate: () => launchSingleDorm(null),
    });
  }

  /* ---- 缴费门禁提醒与特批放行弹窗 ---- */
  function openFeeGateDialog(stu, actionDesc, onOverride, customMsg = '') {
    const reasonInp = el('input', {
      class: 'input',
      maxlength: 120,
      placeholder: '请填写特批放行原因（必填，写入审计日志）',
    });
    const titleMsg = customMsg || (isLodgingUnpaid(stu)
      ? '该住宿生尚未交清住宿费，请提示先去财务交费（不能操作分宿舍）'
      : '该生尚未交清必缴费用，请先前往缴费');
    const bodyNodes = [
      el('div', { class: 'fee-gate-banner is-unpaid' },
        el('div', { class: 'stack-sm', style: 'gap:2px' },
          el('strong', {}, titleMsg),
          el('span', { class: 'muted-sm' }, `按系统缴费门禁设置，${stu.name} 未缴清前拦截「${actionDesc}」。`)
        ),
        btn('去缴费', {
          size: 'sm', variant: 'outline',
          onClick: () => navigate('#fees', { q: stu.name }),
        })
      ),
    ];
    const actions = [{ label: '取消', variant: 'outline' }];
    if (canOverrideFee && onOverride) {
      bodyNodes.push(
        el('div', { class: 'field' },
          el('label', {}, '特批放行原因（拥有「未缴特批放行」权限）'),
          reasonInp
        )
      );
      actions.push({
        label: '特批放行并分配',
        variant: 'primary',
        onClick: async ({ event }) => {
          const reason = reasonInp.value.trim();
          if (!reason) { toast('请填写特批放行原因', 'warn'); reasonInp.focus(); return false; }
          return onOverride(reason, event && event.currentTarget);
        },
      });
    }
    openDialog({
      title: `缴费门禁提醒：${stu.name}`,
      content: el('div', { class: 'stack-sm' }, ...bodyNodes),
      actions,
    });
    if (canOverrideFee) setTimeout(() => reasonInp.focus(), 30);
  }

  async function assignStudentToBed(stu, rm, bedNo, targetBtn, onAfter) {
    if (stu && stu.lodging === '走读') {
      toast('该学员为走读生，无需分配宿舍', 'warn');
      return false;
    }
    const actionDesc = `入住 ${rm.building} ${rm.room}${bedNo ? ' · ' + getBedName(rm, bedNo) : ''}`;
    const doAssign = async (overrideExtra = {}, btnEl = targetBtn) => {
      const payload = {
        student_id: stu.id,
        dorm_id: rm.id,
        ...(bedNo ? { bed_no: Number(bedNo) } : {}),
        ...overrideExtra,
      };
      if (btnEl) {
        if (btnEl.disabled) return false;
        btnEl.disabled = true;
        btnEl.classList.add('is-loading');
      }
      try {
        const ret = await api('/api/dorm/assign', payload);
        const bLabel = (ret && ret.bed_name) || (bedNo ? getBedName(rm, bedNo) : '');
        toast(`已将 ${stu.name} 分入 ${rm.building} ${rm.room}${bLabel ? ` · ${bLabel}` : ''}`, 'ok');
        sfx('ok');
        pickedPending = null;
        await reload(true);
        if (onAfter) await onAfter(ret);
        return true;
      } catch (err) {
        const msg = (err && err.message) || '分配失败';
        const code = err && err.code;
        if (!overrideExtra.allow_room_type_mismatch && err && err.code === 'ROOM_TYPE_MISMATCH') {
          const ok = await askConfirm(
            '跨户型调配确认',
            `${msg}。是否确认跨户型分配？（请提醒核对住宿费差价）`,
            { ok: '确认跨户型分配' }
          );
          if (!ok) return false;
          return doAssign({ ...overrideExtra, allow_room_type_mismatch: true }, null);
        }
        if (!overrideExtra.allow_stay_days_mix && err && (err.code === 'STAY_DAYS_MIX_CONFIRM' || err.code === 'STAY_DAYS_MISMATCH')) {
          const isTail = err.code === 'STAY_DAYS_MIX_CONFIRM';
          const ok = await askConfirm(
            isTail ? '尾房异期混住确认' : '住期冲突提醒（宿舍仍富裕）',
            isTail
              ? msg
              : `${msg}。如确有特殊原因需强行混住，请确认并留存审计记录。`,
            { ok: isTail ? '确认尾房混住' : '仍要特批混住', danger: !isTail }
          );
          if (!ok) return false;
          return doAssign({ ...overrideExtra, allow_stay_days_mix: true }, null);
        }
        if (!overrideExtra.override_fee && (code === 'LODGING_FEE_UNPAID' || code === 'FEE_UNPAID' || /住宿费|必缴|未交清/.test(msg))) {
          if (canOverrideFee) {
            openFeeGateDialog(
              stu,
              actionDesc,
              (reason, ovBtn) => doAssign({ ...overrideExtra, override_fee: true, override_reason: reason }, ovBtn),
              msg
            );
          } else {
            toast(msg, 'warn', { duration: 4500 });
          }
          return false;
        }
        toast(msg, 'err');
        return false;
      } finally {
        if (btnEl) {
          btnEl.disabled = false;
          btnEl.classList.remove('is-loading');
        }
      }
    };

    if ((isLodgingUnpaid(stu) || !stu.fee_ok) && isFeeGateStrict()) {
      openFeeGateDialog(
        stu,
        actionDesc,
        (reason, btnEl) => doAssign({ override_fee: true, override_reason: reason }, btnEl)
      );
      return false;
    }
    return doAssign();
  }

  /* ---- 快捷选床弹窗（点击整张高亮房卡时弹出） ---- */
  function openBedQuickPicker(stu, rm, occ) {
    const bedsMap = buildBedsMap(rm, occ);
    const freeBeds = bedsMap.filter(b => !b.occ);
    if (!freeBeds.length) {
      openRoomDrawer(rm.id);
      return;
    }
    const sexTxt = rm.sex === '男' ? '男生房' : (rm.sex === '女' ? '女生房' : '');
    const dlg = openDialog({
      title: `为「${stu.name}」选择床位 · ${rm.building} ${rm.room}${sexTxt ? `（${sexTxt}）` : ''}`,
      description: `${sexTxt ? `${sexTxt} · ` : ''}${rm.class_name ? `专属宿舍 · ${rm.class_name}` : '跨班混住宿舍（本性别）'} · 点击具体空床直接完成入住`,
      content: el('div', { class: 'bed-picker-grid' },
        ...freeBeds.map(b => el('button', {
          type: 'button',
          class: `bed-pick-chip ${rm.class_id ? 'is-exclusive' : ''}`,
          onclick: async (e) => {
            const ok = await assignStudentToBed(stu, rm, b.bed_no, e && e.currentTarget);
            if (ok && dlg && dlg.close) dlg.close();
          },
        },
          el('strong', { class: 'num' }, b.bed_name),
          el('div', { class: 'row gap-1', style: 'align-items:center' },
            sexTxt ? el('span', { class: rm.sex === '男' ? 'floor-sex-badge is-m' : 'floor-sex-badge is-f' }, rm.sex === '男' ? '男生' : '女生') : null,
            el('span', { class: 'muted-sm' }, '空床 · 点击入住')
          )
        ))
      ),
      actions: [
        { label: '查看房间详情', variant: 'ghost', onClick: () => setTimeout(() => openRoomDrawer(rm.id), 20) },
        { label: '取消', variant: 'outline' },
      ],
    });
  }

  /* ---- 楼层性别快捷修改弹窗 ---- */
  function openFloorSexDialog(campusVal, building, floorNum, curSex) {
    const nextSex = curSex === '男' ? '女' : '男';
    let chosenSex = nextSex;
    const sexSeg = segControl([
      { value: '男', label: '男生层' },
      { value: '女', label: '女生层' },
    ], chosenSex, (v) => { chosenSex = v; });

    openDialog({
      title: `修改楼层性别：${building} · ${floorNum} 层`,
      description: `${campusVal ? `校区「${campusVal}」 · ` : ''}修改后将同步更新本层全部房间性别；若本层已有学生入住，系统将自动拦截。`,
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'row gap-1', style: 'align-items:center' },
          el('span', { class: 'muted-sm' }, '当前：'),
          el('span', { class: curSex === '男' ? 'floor-sex-badge is-m' : 'floor-sex-badge is-f' }, curSex === '男' ? '男生层' : '女生层'),
          el('span', { class: 'muted' }, '→'),
          sexSeg
        )
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '保存楼层性别',
          variant: 'primary',
          onClick: async ({ event }) => {
            const r = await runAction(event && event.currentTarget, () => api('/api/dorms/floor-sex', {
              campus: campusVal || '',
              building,
              floor: Number(floorNum),
              sex: chosenSex,
            }), {
              okMsg: `${building} ${floorNum} 层已设为${chosenSex}生层`,
            });
            if (r === undefined) return false;
            await reload(true);
          },
        },
      ],
    });
  }

  /* ---- 顶部校区胶囊切换条（已在校区管理页选中校区时自动隐藏，避免双层选校区） ---- */
  function renderCampusBar() {
    if (inCampusHub && activeCampus && activeCampus !== '__none__') {
      campusBarHost.hidden = true;
      campusBarHost.replaceChildren();
      return;
    }
    const names = campusItems.map(c => c.name).filter(Boolean);
    if (activeCampus && activeCampus !== '__none__' && !names.includes(activeCampus)) {
      names.push(activeCampus);
    }
    if (!names.length && !unassignedCount && activeCampus !== '__none__') {
      campusBarHost.hidden = true;
      campusBarHost.replaceChildren();
      return;
    }
    campusBarHost.hidden = false;
    const pills = [
      { key: '', label: '全部校区' },
      ...names.map(nm => ({ key: nm, label: nm })),
    ];
    if (unassignedCount > 0 || activeCampus === '__none__') {
      pills.push({ key: '__none__', label: '未归属校区', tone: 'warn', count: unassignedCount > 0 ? unassignedCount : undefined });
    }
    campusBarHost.replaceChildren(quickPillsBar(pills, activeCampus, (next) => {
      if (next === activeCampus) return;
      activeCampus = next;
      activeBuilding = '';
      pickedPending = null;
      occFilter.b = '';
      roomFilter.b = '';
      syncDormHash();
      reload(false);
    }));
  }

  /* ---- 未归属历史宿舍一键归属行动条 ---- */
  function renderClaimBar() {
    const canClaim = activeCampus === '__none__'
      && data.dorms.length > 0
      && canManage
      && campusItems.length > 0
      && (!state.me || !state.me.scope || state.me.scope.type === 'all');
    if (!canClaim) {
      claimBarHost.hidden = true;
      claimBarHost.replaceChildren();
      return;
    }
    const targetSel = el('select', { class: 'select select-sm', 'aria-label': '选择归属目标校区' },
      ...campusItems.map(c => el('option', { value: c.name }, c.name))
    );
    const claimBtn = btn('一键归属空房到该校区', {
      size: 'sm',
      variant: 'primary',
      iconName: 'building-2',
      onClick: async (e) => {
        const cp = targetSel.value;
        if (!cp) { toast('请选择目标校区', 'warn'); return; }
        const r = await runAction(e && e.currentTarget, () => api('/api/campus/claim-unassigned', {
          kind: 'dorm', campus: cp,
        }), {
          okMsg: (ret) => {
            const parts = [`已归属 ${ret.moved || 0} 间空房到「${cp}」`];
            if (ret.skipped_occupied) parts.push(`跳过 ${ret.skipped_occupied} 间已有人入住`);
            if (ret.skipped_conflict) parts.push(`跳过 ${ret.skipped_conflict} 间同名冲突`);
            return parts.join('（') + (parts.length > 1 ? '）' : '');
          },
        });
        if (r === undefined) return;
        invalidateMetaCache('campuses');
        await reload(true);
      },
    });
    claimBarHost.hidden = false;
    claimBarHost.replaceChildren(el('div', { class: 'notice', 'data-tone': 'warn' },
      el('span', {}, '发现 ', el('strong', { class: 'num' }, String(data.dorms.length)), ' 间未归属校区的历史宿舍，可一键批量归属全部空房（已有人入住或重名的房间会自动跳过）'),
      el('div', { class: 'row gap-1' }, targetSel, claimBtn)
    ));
  }

  /* ---- 智能自动分配（Dry-run 预览 + 策略 + 校区联动） ---- */
  function openAutoAssignDialog() {
    const campusNames = campusItems.map(c => c.name).filter(Boolean);
    const initCp = activeCampus === '__none__' ? '' : activeCampus;
    const cpSel = el('select', { class: 'select select-sm', 'aria-label': '选择分配校区' },
      el('option', { value: '', selected: !initCp }, '全部校区'),
      ...campusNames.map(nm => el('option', { value: nm, selected: nm === initCp }, nm))
    );
    const stratSel = el('select', { class: 'select select-sm' },
      el('option', { value: 'class' }, '本班专属优先，其次同班混合（推荐）'),
      el('option', { value: 'compact' }, '按楼栋顺序紧凑填满')
    );
    const bSel = el('select', { class: 'select select-sm' }, el('option', { value: '' }, '全部楼栋'));
    const tailMixChk = el('input', { type: 'checkbox' });
    const syncBuildings = () => {
      const cp = cpSel.value;
      const blds = [...new Set(
        getScopedDorms()
          .filter(d => !cp || (d.campus || '') === cp)
          .map(d => d.building)
          .filter(Boolean)
      )].sort();
      fillSelect(bSel, '全部楼栋', blds);
    };
    syncBuildings();

    const prevWrap = el('div', { class: 'stack-sm' });
    let lastPreview = null;

    async function runPreview() {
      prevWrap.replaceChildren(el('p', { class: 'muted' }, '正在计算分配方案…'));
      try {
        const payload = {
          dry_run: true,
          strategy: stratSel.value,
          building: bSel.value,
          sex: activeSex,
          allow_tail_mix: tailMixChk.checked,
        };
        if (cpSel.value) payload.campus = cpSel.value;
        const r = await api('/api/dorm/auto', payload);
        lastPreview = r;
        const parts = [
          el('div', { class: 'row gap-2', style: 'flex-wrap:wrap' },
            pill(`预计分配 ${r.assigned} 人`, r.assigned ? 'ok' : 'neutral'),
            r.tail_mixed_count ? pill(`尾房异期混住 ${r.tail_mixed_count} 人`, 'warn') : null,
            r.skipped_tail_mix ? pill(`待尾房确认 ${r.skipped_tail_mix} 人`, 'warn') : null,
            r.skipped.length ? pill(`跳过 ${r.skipped.length} 人`, 'warn') : null
          ),
        ];
        if (r.details.length) {
          parts.push(el('div', { class: 'table-wrap', style: 'max-height:220px' }, el('table', { class: 'tbl' },
            el('thead', {}, el('tr', {}, el('th', {}, '姓名'), el('th', {}, '性别'), el('th', {}, '房型/住期'), el('th', {}, '班级'), el('th', {}, '预计宿舍与床位'))),
            el('tbody', {}, r.details.map(x => el('tr', {},
              el('td', {}, el('strong', {}, x.name)), el('td', {}, x.sex),
              el('td', { class: 'muted nowrap' }, `${x.room_type || '-'}${x.stay_days ? `·${x.stay_days}天` : ''}${x.mixed_days ? ' (尾房混住)' : ''}`),
              el('td', {}, x.class_name || '未分班'),
              el('td', { class: 'num' }, `${x.building} ${x.floor}层 ${x.room}${x.bed_name ? ` · ${x.bed_name}` : (x.bed_no ? ` · ${x.bed_no}号床` : '')}`)
            )))
          )));
        }
        if (r.skipped.length) {
          parts.push(
            el('strong', { style: 'font-size:var(--text-sm)' }, `跳过原因（${r.skipped.length} 人）`),
            el('div', { class: 'stack-sm', style: 'max-height:140px;overflow-y:auto' },
              ...r.skipped.map(x => el('div', { class: 'row-between', style: 'font-size:var(--text-sm)' }, el('span', {}, x.name), el('span', { class: 'muted' }, x.why))))
          );
        }
        prevWrap.replaceChildren(...parts.filter(Boolean));
      } catch (e) { prevWrap.replaceChildren(el('div', { class: 'text-danger' }, e.message)); }
    }
    cpSel.addEventListener('change', () => { syncBuildings(); runPreview(); });
    stratSel.addEventListener('change', runPreview);
    bSel.addEventListener('change', runPreview);
    tailMixChk.addEventListener('change', runPreview);

    openDialog({
      title: `${sexTitle()} · 智能自动分配（预览模式）`,
      description: `严格按同校区、同物理房型（6/8人间绝不错分）、富裕期同住期隔离原则分配；仅当无纯同住期空床和整间空房时才可勾选尾房混住`,
      size: 'lg',
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'row gap-1', style: 'flex-wrap:wrap' },
          campusNames.length ? el('label', { class: 'muted' }, '校区：') : null,
          campusNames.length ? cpSel : null,
          el('label', { class: 'muted' }, '策略：'), stratSel,
          el('label', { class: 'muted' }, '楼栋：'), bSel
        ),
        el('label', { class: 'check-label' }, tailMixChk, '仅剩最后尾房时允许不同住期（32天/42天）混住（仍严禁跨 6/8 人间）'),
        prevWrap
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '确认执行分配',
          variant: 'primary',
          iconName: 'sparkles',
          onClick: async ({ event }) => {
            if (!lastPreview || !lastPreview.assigned) { toast('没有可分配的学生', 'warn'); return false; }
            const payload = {
              dry_run: false,
              strategy: stratSel.value,
              building: bSel.value,
              sex: activeSex,
              allow_tail_mix: tailMixChk.checked,
            };
            if (cpSel.value) payload.campus = cpSel.value;
            const r = await runAction(event && event.currentTarget, () => api('/api/dorm/auto', payload), {
              okMsg: (ret) => `自动分配完成：成功 ${ret.assigned} 人${ret.tail_mixed_count ? `（其中尾房混住 ${ret.tail_mixed_count} 人）` : ''}`,
            });
            if (r === undefined) return false;
            celebrate();
            sfx('ok');
            await reload(true);
          },
        },
      ],
    });
    runPreview();
  }

  /* ---- 安排学生到指定空床弹窗 ---- */
  function openAssignToBedDialog(rm, bedNo, bedName, onAfter) {
    const rmCampus = String(rm.campus || '');
    const compatPending = sortPending(data.pending.filter(p => (
      p.lodging !== '走读'
      && p.sex === rm.sex
      && String(p.campus || '') === rmCampus
      && isClassCompatible(rm, p)
    )));
    if (!compatPending.length) {
      toast(rm.class_id ? `暂无可入住「${rm.class_name}」专属房的待分宿${rm.sex}生` : `暂无同校区待分宿${rm.sex}生`, 'warn');
      return;
    }
    const stuSel = el('select', { class: 'select' },
      ...compatPending.map(p => {
        const feeTag = isLodgingUnpaid(p) ? '欠住宿费' : (p.fee_ok ? '已缴齐' : '未齐');
        const rtTag = p.room_type ? ` · 意向 ${p.room_type}` : '';
        return el('option', { value: p.id }, `${p.name}（${p.class_name || '未分班'}${rtTag} · ${feeTag}）`);
      })
    );
    openDialog({
      title: `安排入住：${rm.building} ${rm.room}${rm.room_type ? `（${rm.room_type}）` : ''} · ${bedName}`,
      description: `${rm.class_name ? `专属宿舍（${rm.class_name}）` : '跨班混住宿舍（本性别）'} · 已自动过滤走读生，仅列出同校区同性别且符合归属规则的待分宿学员`,
      content: el('div', { class: 'field' }, el('label', {}, '选择学员'), stuSel),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '确认安排到此床位',
          variant: 'primary',
          onClick: async ({ event }) => {
            const stu = compatPending.find(p => Number(p.id) === Number(stuSel.value));
            if (!stu) return false;
            const ok = await assignStudentToBed(stu, rm, bedNo, event && event.currentTarget, onAfter);
            if (!ok) return false;
          },
        },
      ],
    });
  }

  /* ---- 同房换床弹窗 ---- */
  function openSameRoomMoveBedDialog(occA, rm, bedsMap, onAfter) {
    const freeBeds = bedsMap.filter(b => !b.occ);
    if (!freeBeds.length) {
      toast('本房间暂无其他空床', 'warn');
      return;
    }
    const dlg = openDialog({
      title: `同房换床：${occA.name}（${rm.building} ${rm.room}）`,
      description: `当前床位：${occA.bed_name || (occA.bed_no ? getBedName(rm, occA.bed_no) : '待编床')} · 选择要换入的空床铺`,
      content: el('div', { class: 'bed-picker-grid' },
        ...freeBeds.map(b => el('button', {
          type: 'button',
          class: 'bed-pick-chip',
          onclick: async (e) => {
            const r = await runAction(e && e.currentTarget, () => api('/api/dorm/assign', {
              student_id: occA.student_id,
              dorm_id: rm.id,
              bed_no: b.bed_no,
            }), { okMsg: `${occA.name} 已换至 ${b.bed_name}` });
            if (r === undefined) return;
            sfx('ok');
            if (dlg && dlg.close) dlg.close();
            await reload(true);
            if (onAfter) await onAfter();
          },
        }, el('strong', { class: 'num' }, b.bed_name), el('span', { class: 'muted-sm' }, '点击换入')))
      ),
      actions: [{ label: '关闭', variant: 'outline' }],
    });
  }

  /* ---- 房间右侧抽屉（逐床管理） ---- */
  async function openRoomDrawer(dormId) {
    const dlg = openDrawer({ title: '加载宿舍…', size: 'md' });
    async function renderRoom() {
      const rm = data.dorms.find(d => d.id === Number(dormId));
      if (!rm) { dlg.close(); return; }
      const occ = data.occupants.filter(o => o.dorm_id === rm.id);
      const bedsMap = buildBedsMap(rm, occ);
      const mappedIds = new Set(bedsMap.filter(b => b.occ).map(b => Number(b.occ.student_id)));
      const unmappedOcc = occ.filter(o => !mappedIds.has(Number(o.student_id)));
      const rmCampus = String(rm.campus || '');
      const floorSex = getFloorSex(rmCampus, rm.building, rm.floor, rm.sex);
      const freeBeds = bedsMap.filter(b => !b.occ).length;
      let hist = [];
      let keyLogs = [];
      await Promise.all([
        api(`/api/dorm/history?dorm_id=${rm.id}`, undefined, 'GET', { silent: true })
          .then(r => { hist = r.rows || []; }).catch(() => {}),
        api(`/api/dorm/key/logs?dorm_id=${rm.id}`, undefined, 'GET', { silent: true })
          .then(r => { keyLogs = r.logs || []; }).catch(() => {}),
      ]);

      const keyRoommates = occ.filter(o => (
        Number(o.student_id) !== Number(rm.key_holder_id)
        && o.status !== '离校办理中'
        && o.status !== '已离校'
      ));
      const keySection = el('div', { class: 'stack-sm', style: 'padding:12px;border:1px solid var(--border);border-radius:var(--radius);background:var(--muted)' },
        el('div', { class: 'row-between gap-1', style: 'align-items:center' },
          el('div', { class: 'row gap-1', style: 'align-items:center' },
            icon('key-round', 15),
            el('h3', { class: 'panel-title', style: 'margin:0;font-size:var(--text-sm)' }, '宿舍钥匙 / 锁管理'),
            buildKeyBadge(rm, false) || pill('未领取', 'neutral')
          ),
          el('span', { class: 'muted-sm num' }, rm.key_code ? `编号：${rm.key_code}` : '未设编号')
        ),
        el('div', { class: 'muted-sm' }, rm.key_status === 'held'
          ? `当前保管人：${rm.key_holder_name || '未知'}${rm.key_updated_at ? ` · ${fmtDT(rm.key_updated_at).slice(5, 16)}` : ''}`
          : (rm.key_status === 'lost' ? '钥匙/锁已登记丢失，补配后可由管理员重置' : (rm.key_status === 'returned' ? '钥匙已归还老师，待下次领取' : '暂无学生保管钥匙'))),
        canKey ? el('div', { class: 'row gap-1', style: 'flex-wrap:wrap' },
          rm.key_status !== 'held' && !rm.bad && occ.length > 0 ? btn('登记领取', {
            size: 'sm', variant: 'primary', iconName: 'key-round',
            onClick: () => openKeyIssueDialog(rm, occ, renderRoom),
          }) : null,
          rm.key_status === 'held' ? btn('钥匙转交同室同学', {
            size: 'sm', variant: 'outline', iconName: 'arrow-left-right',
            disabled: !keyRoommates.length,
            title: keyRoommates.length ? '转交给同宿舍其他在宿同学（二人确认）' : '同宿舍暂无其他可接收同学',
            onClick: () => openKeyTransferDialog(rm, occ, renderRoom),
          }) : null,
          rm.key_status === 'held' ? btn('归还老师', {
            size: 'sm', variant: 'outline',
            onClick: () => openKeyReturnDialog(rm, renderRoom),
          }) : null,
          rm.key_status !== 'lost' ? btn(`登记丢失（扣${getKeyLostFee()}元）`, {
            size: 'sm', variant: 'destructive-outline',
            onClick: () => openKeyLostDialog(rm, renderRoom),
          }) : null,
          canManage ? btn('补配重置', {
            size: 'sm', variant: 'ghost', iconName: 'rotate-ccw',
            onClick: () => openKeyResetDialog(rm, renderRoom),
          }) : null
        ) : null,
        keyLogs.length ? el('div', { class: 'key-log-list' }, ...keyLogs.slice(0, 8).map(lg => {
          const actTxt = KEY_ACTION_LABELS[lg.action] || lg.action;
          const who = lg.action === 'transfer'
            ? `${lg.from_student_name || '原保管人'} → ${lg.to_student_name || '接收人'}`
            : (lg.to_student_name || lg.from_student_name || '');
          const feeTxt = Number(lg.deduct_amount) > 0 ? ` · 扣 ¥${lg.deduct_amount}` : '';
          return el('div', { class: 'key-log-item' },
            el('div', { class: 'row-between gap-1' },
              el('strong', { style: 'font-size:12px' }, actTxt, who ? ` · ${who}` : '', feeTxt),
              el('span', { class: 'muted-sm num', style: 'font-size:11px' }, fmtDT(lg.at).slice(5, 16))
            ),
            el('div', { class: 'muted-sm', style: 'font-size:11.5px' }, `${lg.key_code ? `[${lg.key_code}] ` : ''}${lg.note ? lg.note + ' · ' : ''}经办：${opText({ by: lg.by, by_name: lg.by_name })}`)
          );
        })) : el('div', { class: 'muted-sm' }, '暂无钥匙交接记录')
      );

      const bedRows = bedsMap.map(b => {
        const o = b.occ;
        if (!o) {
          return el('tr', {},
            el('td', { class: 'num nowrap' }, el('strong', {}, b.bed_name)),
            el('td', { class: 'muted' }, '空床'),
            el('td', { class: 'muted' }, '—'),
            el('td', { class: 'nowrap' }, !rm.bad && canAssign ? btn('安排学生至此床位', {
              size: 'sm', variant: 'outline', iconName: 'plus',
              onClick: () => openAssignToBedDialog(rm, b.bed_no, b.bed_name, renderRoom),
            }) : el('span', { class: 'muted' }, rm.bad ? '不可用' : '—'))
          );
        }
        return el('tr', {},
          el('td', { class: 'num nowrap' }, el('strong', {}, b.bed_name)),
          el('td', {}, canViewStu
            ? el('button', { type: 'button', class: 'link-btn', onclick: () => { dlg.close(); state.openStudentDrawer && state.openStudentDrawer(o.student_id, { tab: 'dorm' }); } }, o.name)
            : el('strong', {}, o.name),
          el('div', { class: 'muted-sm' }, o.class_name || '未分班')),
          el('td', {}, pill(o.status || '在住', statusTone(o.status || '在训'))),
          el('td', { class: 'nowrap' }, canAssign ? el('div', { class: 'row gap-1' },
            freeBeds > 0 ? btn('换床', {
              size: 'sm', variant: 'ghost',
              onClick: () => openSameRoomMoveBedDialog(o, rm, bedsMap, renderRoom),
            }) : null,
            btn('调宿', { size: 'sm', variant: 'outline', onClick: () => openSwapDialog(o, renderRoom) }),
            btn('退床', {
              size: 'sm', variant: 'destructive-outline',
              onClick: async (e) => {
                const target = e && e.currentTarget;
                if (!(await askConfirm('办理退床？', `将 ${o.name} 移出 ${rm.building} ${rm.room} · ${b.bed_name}？`, { danger: true }))) return;
                const r = await runAction(target, () => api('/api/dorm/unassign', { student_id: o.student_id }), { okMsg: '已退床' });
                if (r === undefined) return;
                await reload(true);
                renderRoom();
              },
            })
          ) : el('span', { class: 'muted' }, '只读'))
        );
      });

      unmappedOcc.forEach(o => {
        bedRows.push(el('tr', {},
          el('td', { class: 'muted nowrap' }, '待编床'),
          el('td', {}, canViewStu
            ? el('button', { type: 'button', class: 'link-btn', onclick: () => { dlg.close(); state.openStudentDrawer && state.openStudentDrawer(o.student_id, { tab: 'dorm' }); } }, o.name)
            : el('strong', {}, o.name),
          el('div', { class: 'muted-sm' }, o.class_name || '未分班')),
          el('td', {}, pill(o.status, statusTone(o.status))),
          el('td', { class: 'nowrap' }, canAssign ? el('div', { class: 'row gap-1' },
            freeBeds > 0 ? btn('编床', { size: 'sm', variant: 'ghost', onClick: () => openSameRoomMoveBedDialog(o, rm, bedsMap, renderRoom) }) : null,
            btn('调宿', { size: 'sm', variant: 'outline', onClick: () => openSwapDialog(o, renderRoom) }),
            btn('退床', {
              size: 'sm', variant: 'destructive-outline',
              onClick: async (e) => {
                const target = e && e.currentTarget;
                if (!(await askConfirm('办理退床？', `将 ${o.name} 移出 ${rm.building} ${rm.room}？`, { danger: true }))) return;
                const r = await runAction(target, () => api('/api/dorm/unassign', { student_id: o.student_id }), { okMsg: '已退床' });
                if (r === undefined) return;
                await reload(true);
                renderRoom();
              },
            })
          ) : el('span', { class: 'muted' }, '只读'))
        ));
      });

      dlg.update({
        title: `${rm.building} · ${rm.room}`,
        subtitle: `${rmCampus || '未归属校区'} · ${rm.floor} 层（${floorSex === '混' ? `同层分区·${rm.sex}生房` : `${floorSex}生层`}）· 已住 ${rm.used}/${rm.beds} 床${rm.note ? ` · 备注：${rm.note}` : ''}`,
        badges: [
          rmCampus ? pill(rmCampus, 'info') : pill('未归属', 'warn'),
          rm.room_type ? el('span', { class: 'room-type-pill' }, rm.room_type) : null,
          rm.class_id && rm.class_name
            ? el('span', { class: 'room-class-tag is-exclusive' }, `专属 · ${rm.class_name}`)
            : el('span', { class: 'room-class-tag is-mixed' }, '跨班混住'),
          rm.bad ? pill(`不可用${rm.note ? ' · ' + rm.note : ''}`, 'danger') : pill(freeBeds ? `空 ${freeBeds} 床` : '已满', freeBeds ? 'ok' : 'neutral'),
        ].filter(Boolean),
        actions: canManage ? [
          btn('编辑', { size: 'sm', variant: 'outline', iconName: 'pencil', onClick: () => launchSingleDorm(rm, renderRoom) }),
          btn('删除', {
            size: 'sm',
            variant: 'destructive-outline',
            iconName: 'trash',
            disabled: occ.length > 0,
            title: occ.length > 0 ? '房间有人入住，请先退床后再删' : '删除该空房间',
            onClick: async (e) => {
              const target = e && e.currentTarget;
              if (!(await askConfirm('删除宿舍？', `${rmCampus ? rmCampus + ' · ' : ''}${rm.building} ${rm.room}`, { danger: true, ok: '确认删除' }))) return;
              const r = await runAction(target, () => api('/api/dorms/delete', { id: rm.id }), { okMsg: '宿舍已删除' });
              if (r === undefined) return;
              invalidateMetaCache('campuses');
              dlg.close();
              await reload(true);
            },
          }),
          btn(rm.bad ? '恢复可用' : '标为不可用', {
            size: 'sm', variant: rm.bad ? 'outline' : 'destructive-outline',
            onClick: async (e) => {
              if (rm.bad) {
                const r = await runAction(e && e.currentTarget, () => api('/api/dorms/save', { ...rm, bad: false, note: '' }), { okMsg: '已恢复可用' });
                if (r === undefined) return;
                await reload(true);
                renderRoom();
                return;
              }
              const rInp = el('input', { class: 'input', value: rm.note || '厕所', placeholder: '如 厕所 / 水房 / 维修中' });
              openDialog({
                title: `标为不可用：${rm.building} ${rm.room}`,
                description: '标为不可用后将禁止分配学生且不计入空床数',
                content: el('div', { class: 'stack-sm' },
                  el('div', { class: 'row gap-1' },
                    ...['厕所', '水房', '杂物间', '宿管室', '维修中'].map(rs => el('button', {
                      type: 'button', class: 'qp-btn', style: 'padding:2px 9px;font-size:12px',
                      onclick: () => { rInp.value = rs; },
                    }, rs))
                  ),
                  el('div', { class: 'field' }, el('label', {}, '不可用原因'), rInp)
                ),
                actions: [
                  { label: '取消', variant: 'outline' },
                  {
                    label: '确认标为不可用',
                    variant: 'destructive',
                    onClick: async ({ event }) => {
                      const r = await runAction(event && event.currentTarget, () => api('/api/dorms/save', {
                        ...rm, bad: true, note: rInp.value.trim() || '不可用',
                      }), { okMsg: '已标为不可用' });
                      if (r === undefined) return false;
                      await reload(true);
                      renderRoom();
                    },
                  },
                ],
              });
            },
          }),
        ] : [],
        body: [
          el('div', { class: 'stack-sm' },
            el('div', { class: 'row-between gap-2', style: 'align-items:center;flex-wrap:wrap' },
              el('h3', { class: 'panel-title', style: 'margin:0' }, `逐床位明细（${occ.length}/${rm.beds}）`),
              canAssign && occ.length > 0 ? btn(`清空本房床位（${occ.length}人）`, {
                size: 'sm',
                variant: 'destructive-outline',
                iconName: 'rotate-ccw',
                onClick: async (e) => {
                  const target = e && e.currentTarget;
                  if (!(await askConfirm(
                    `清空 ${rm.building} ${rm.room} 全部床位？`,
                    `将本房当前 ${occ.length} 名入住学生全部退床并退回待分宿队列？（若房间存在未归还的钥匙保管人，系统会自动跳过并保留该生）`,
                    { danger: true, ok: '确认清空床位' }
                  ))) return;
                  const r = await runAction(target, () => api('/api/dorm/batch-unassign', { dorm_id: rm.id }), {
                    okMsg: (ret) => {
                      const n = Number(ret && ret.cleared) || 0;
                      const sk = Array.isArray(ret && ret.skipped) ? ret.skipped : [];
                      if (!n && sk.length) return `未退床：跳过 ${sk.length} 人（${sk.slice(0, 2).map(x => `${x.name}：${x.reason}`).join('；')}）`;
                      return `已清空 ${n} 个床位${sk.length ? `；跳过 ${sk.length} 人（${sk.slice(0, 2).map(x => `${x.name}：${x.reason}`).join('；')}）` : ''}`;
                    },
                  });
                  if (r === undefined) return;
                  await reload(true);
                  renderRoom();
                },
              }) : null
            ),
            el('div', { class: 'table-wrap' }, el('table', { class: 'tbl' },
              el('thead', {}, el('tr', {}, el('th', {}, '床铺'), el('th', {}, '入住学生'), el('th', {}, '状态'), el('th', {}, '操作'))),
              el('tbody', {}, bedRows)
            ))
          ),
          keySection,
          el('div', { class: 'row gap-1' },
            btn('打印本房门贴', { size: 'sm', variant: 'outline', iconName: 'printer', onClick: () => printDormDoorCards([rm], occ) })
          ),
          el('hr', { class: 'divider', style: 'margin:4px 0' }),
          el('h3', { class: 'panel-title' }, `本房入住历史（${hist.length} 条）`),
          hist.length ? el('div', { class: 'timeline' }, ...hist.slice(0, 15).map(h => el('div', { class: 'tl-item' },
            el('span', { class: 'tl-dot', style: h.active ? '' : 'background:var(--muted-foreground)' }),
            el('div', { class: 'flex-1' },
              el('div', { class: 'row-between' },
                el('strong', {}, h.name || `#${h.student_id}`, h.bed_no ? el('span', { class: 'muted-sm', style: 'margin-left:6px' }, `${h.bed_no}号床`) : null),
                pill(h.active ? '在住' : '已离', h.active ? 'ok' : 'neutral')
              ),
              el('div', { class: 'muted num' }, `${fmtDT(h.at)} · ${opText(h)}`)
            )
          ))) : el('p', { class: 'muted' }, '暂无历史记录')
        ],
      });
    }
    await renderRoom();
  }

  async function openSwapDialog(occA, onDone) {
    const aCampus = String(occA.student_campus !== undefined ? occA.student_campus : (occA.campus || ''));
    const curDormCampus = String(occA.campus || '');
    let scopeData = data;
    if (activeCampus !== '' && activeCampus !== (aCampus || '__none__')) {
      try {
        scopeData = await api('/api/dorms?campus=' + encodeURIComponent(aCampus || '__none__'));
      } catch (e) {
        toast((e && e.message) || '加载学生所属校区宿舍失败', 'err');
        return;
      }
    }
    const scDorms = scopeData.dorms || [];
    const scOccs = scopeData.occupants || [];
    const dormById = new Map(scDorms.map(d => [d.id, d]));
    const others = scOccs.filter(o => {
      if (o.sex !== occA.sex) return false;
      if (String(o.student_campus ?? o.campus ?? '') !== aCampus) return false;
      if (String(o.campus || '') !== aCampus) return false;
      if (o.student_id === occA.student_id || o.dorm_id === occA.dorm_id) return false;
      const dA = dormById.get(occA.dorm_id);
      const dB = dormById.get(o.dorm_id);
      if (dB && dB.class_id && dB.class_name !== occA.class_name) return false;
      if (dA && dA.class_id && dA.class_name !== o.class_name) return false;
      return true;
    });
    const rooms = scDorms.filter(d => (
      !d.bad
      && d.sex === occA.sex
      && String(d.campus || '') === aCampus
      && d.id !== occA.dorm_id
      && d.used < d.beds
      && isClassCompatible(d, occA)
    ));
    const modeSel = el('select', { class: 'select select-sm' },
      el('option', { value: 'move' }, '移入同校区其他空床'),
      el('option', { value: 'swap' }, '与同校区同性学生互换（含床铺）')
    );
    const roomSel = el('select', { class: 'select' },
      rooms.length ? rooms.map(d => el('option', { value: d.id }, `${d.building} ${d.floor}层 ${d.room} [${d.class_name ? `专属·${d.class_name}` : '混合'}]（${d.used}/${d.beds}）`)) : el('option', { value: '' }, '该校区暂无可用空床')
    );
    const emptyHint = !rooms.length
      ? el('p', { class: 'field-hint text-warn', style: 'margin:0' }, '该校区暂无符合班级归属的可用空床，可先新增或分配宿舍。')
      : null;
    const stuSel = el('select', { class: 'select', hidden: true },
      others.length ? others.map(o => el('option', { value: o.student_id }, `${o.name}（${o.building} ${o.room}${o.bed_name ? '·' + o.bed_name : ''} · ${o.class_name || '未分班'}）`)) : el('option', { value: '' }, '同校区无符合条件的可互换在住生')
    );
    const mismatchNotice = curDormCampus !== aCampus
      ? el('div', { class: 'notice', 'data-tone': 'warn' },
          `该生属「${aCampus || '未分校区'}」，当前暂住「${curDormCampus || '未归属校区'} · ${occA.building} ${occA.room}」，可直接移入所属校区的空床。`
        )
      : null;
    modeSel.addEventListener('change', () => {
      const sw = modeSel.value === 'swap';
      roomSel.hidden = sw;
      if (emptyHint) emptyHint.hidden = sw;
      stuSel.hidden = !sw;
    });
    openDialog({
      title: `调宿 / 互换：${occA.name}`,
      description: `学生所属：${aCampus || '未分校区'} · 当前入住：${occA.building} ${occA.room}${occA.bed_name ? ' · ' + occA.bed_name : ''}（仅限同校区同性别且满足专属/混合规则）`,
      content: el('div', { class: 'stack-sm' }, mismatchNotice, modeSel, roomSel, emptyHint, stuSel),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '确认执行',
          variant: 'primary',
          onClick: async ({ event }) => {
            if (modeSel.value === 'move' && !roomSel.value) { toast('该校区暂无可用的目标宿舍', 'warn'); return false; }
            if (modeSel.value === 'swap' && !stuSel.value) { toast('该校区暂无可互换的同性在住生', 'warn'); return false; }
            const execSwap = async (extra = {}) => {
              try {
                return modeSel.value === 'move'
                  ? await api('/api/dorm/assign', { student_id: occA.student_id, dorm_id: Number(roomSel.value), ...extra })
                  : await api('/api/dorm/swap', { a: occA.student_id, b: Number(stuSel.value), ...extra });
              } catch (err) {
                if (!extra.allow_room_type_mismatch && err && err.code === 'ROOM_TYPE_MISMATCH') {
                  const ok = await askConfirm('跨户型调宿确认', `${err.message}。确认继续调宿吗？`, { ok: '确认跨户型调宿' });
                  if (!ok) return { _cancelled: true };
                  return execSwap({ ...extra, allow_room_type_mismatch: true });
                }
                if (!extra.allow_stay_days_mix && err && (err.code === 'STAY_DAYS_MIX_CONFIRM' || err.code === 'STAY_DAYS_MISMATCH')) {
                  const isTail = err.code === 'STAY_DAYS_MIX_CONFIRM';
                  const ok = await askConfirm(
                    isTail ? '尾房异期混住确认' : '住期冲突提醒（宿舍仍富裕）',
                    err.message,
                    { ok: isTail ? '确认尾房混住' : '仍要特批混住', danger: !isTail }
                  );
                  if (!ok) return { _cancelled: true };
                  return execSwap({ ...extra, allow_stay_days_mix: true });
                }
                throw err;
              }
            };
            const r = await runAction(event && event.currentTarget, () => execSwap(), { okMsg: (ret) => (ret && ret._cancelled) ? '' : '调宿成功' });
            if (r === undefined || (r && r._cancelled)) return false;
            sfx('ok');
            await reload(true);
            if (onDone) onDone();
          },
        },
      ],
    });
  }

  function sortPending(list) {
    return list.slice().sort((a, b) => {
      const feeDiff = (b.fee_ok ? 1 : 0) - (a.fee_ok ? 1 : 0);
      if (feeDiff !== 0) return feeDiff;
      return String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN');
    });
  }

  /* ---- 渲染三视图 ---- */
  function renderSummary() {
    const dormsList = getScopedDorms();
    const pendList = getScopedPending();
    const usableDorms = dormsList.filter(d => !d.bad);
    const usableBeds = usableDorms.reduce((a, d) => a + (Number(d.beds) || 0), 0);
    const badBeds = dormsList.filter(d => d.bad).reduce((a, d) => a + (Number(d.beds) || 0), 0);
    const used = usableDorms.reduce((a, d) => a + (Number(d.used) || 0), 0);
    const freeBeds = usableDorms.reduce((a, d) => a + Math.max(0, (Number(d.beds) || 0) - (Number(d.used) || 0)), 0);
    const readyPend = pendList.filter(p => p.fee_ok && !isLodgingUnpaid(p)).length;
    const exclusiveCnt = dormsList.filter(d => d.class_id).length;
    const sLbl = `${activeSex}生`;
    summaryWrap.replaceChildren(
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, `${sLbl}宿舍间数`), el('div', { class: 'kpi-val' }, `${dormsList.length}`), el('div', { class: 'kpi-sub num' }, `专属 ${exclusiveCnt} · 不可用 ${dormsList.filter(d => d.bad).length}`)),
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, `${sLbl}可用床位占用`), el('div', { class: 'kpi-val' }, `${used}/${usableBeds}`), el('div', { class: 'kpi-sub num' }, `入住率 ${usableBeds ? Math.round(used / usableBeds * 100) : 0}%${badBeds > 0 ? ` · 另不可用 ${badBeds} 床` : ''}`)),
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, `${sLbl}空床`), el('div', { class: 'kpi-val' }, `${freeBeds}`)),
      el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, `待分宿${sLbl}`), el('div', { class: 'kpi-val' }, `${pendList.length}${data.pending_truncated ? '+' : ''}`), el('div', { class: 'kpi-sub num' }, `其中可分宿 ${readyPend} 人`))
    );
  }

  function renderGridView() {
    const scopedDorms = getScopedDorms();
    const scopedOccs = getScopedOccupants();
    const scopedPend = getScopedPending();
    const buildings = [...new Set(scopedDorms.map(d => d.building).filter(Boolean))].sort();
    if (activeBuilding && !buildings.includes(activeBuilding)) activeBuilding = '';
    if (!activeBuilding && buildings.length) activeBuilding = buildings[0];

    const occByDorm = new Map();
    for (const o of scopedOccs) {
      if (!occByDorm.has(o.dorm_id)) occByDorm.set(o.dorm_id, []);
      occByDorm.get(o.dorm_id).push(o);
    }

    // 左侧待分宿队列（保留筛选词）
    const pKw = el('input', { type: 'search', class: 'input input-sm', value: pendingKw, placeholder: `搜待分宿${activeSex}生姓名/班级…`, style: 'width:100%' });
    const pList = el('div', { class: 'pend-list' });
    const pBanner = el('div', { class: 'notice', 'data-tone': 'info', hidden: true });
    const pTruncHost = el('div');

    const renderPending = () => {
      if (pickedPending && !scopedPend.some(x => x.id === pickedPending.id)) pickedPending = null;
      pBanner.hidden = !pickedPending;
      if (pickedPending) {
        const missingCampus = campusItems.length > 0 && !String(pickedPending.campus || '').trim();
        const feeBlocked = !pickedPending.fee_ok && isFeeGateStrict();
        pBanner.dataset.tone = (missingCampus || feeBlocked) ? 'warn' : 'info';
        if (missingCampus) {
          pBanner.replaceChildren(
            el('span', {}, '「', el('strong', {}, pickedPending.name), '」尚未分校区，请先为其分配校区后再分配宿舍', el('span', { class: 'muted-sm', style: 'margin-left:6px' }, '按 Esc 取消')),
            el('div', { class: 'row gap-1' },
              btn('去分校区', {
                size: 'sm', variant: 'outline', iconName: 'building-2',
                onClick: () => navigate('#students', { view: 'assign_campus' }),
              }),
              btn('取消', { size: 'sm', variant: 'ghost', onClick: () => { pickedPending = null; renderPending(); renderFloors(); } })
            )
          );
        } else {
          const cpLabel = pickedPending.campus ? ` · ${pickedPending.campus}` : '';
          const clsLabel = pickedPending.class_name ? ` · ${pickedPending.class_name}` : ' · 未分班';
          pBanner.replaceChildren(
            el('span', {}, '已选 ', el('strong', {}, pickedPending.name), `（${pickedPending.sex}${cpLabel}${clsLabel}），直接点击右侧`, el('strong', {}, '空床铺'), '即可一步入住', feeBlocked ? el('span', { class: 'text-warn', style: 'margin-left:6px' }, '（未缴齐）') : null, el('span', { class: 'muted-sm', style: 'margin-left:6px' }, '按 Esc 取消')),
            el('div', { class: 'row gap-1' },
              feeBlocked ? btn('去缴费', { size: 'sm', variant: 'outline', onClick: () => navigate('#fees', { q: pickedPending.name }) }) : null,
              canAssign ? btn('优先秒分', {
                size: 'sm',
                onClick: async (e) => {
                  if (!pickedPending) return;
                  const stu = pickedPending;
                  const runQuick = async (overrideExtra = {}, btnEl = e && e.currentTarget) => {
                    const execQuick = async (extra) => {
                      try {
                        return await api('/api/dorm/quick-assign', {
                          student_id: stu.id, strategy: 'class', building: activeBuilding, ...extra,
                        });
                      } catch (err) {
                        if (!extra.allow_stay_days_mix && err && err.code === 'STAY_DAYS_MIX_CONFIRM') {
                          const ok = await askConfirm('尾房异期混住确认', err.message, { ok: '确认尾房混住' });
                          if (!ok) return { _cancelled: true };
                          return execQuick({ ...extra, allow_stay_days_mix: true });
                        }
                        throw err;
                      }
                    };
                    const r = await runAction(btnEl, () => execQuick(overrideExtra), {
                      okMsg: (ret) => (ret && ret._cancelled) ? '' : `${stu.name} → ${ret.dorm.building} ${ret.dorm.room}${ret.bed_name ? ` · ${ret.bed_name}` : ''}`,
                    });
                    if (r === undefined || (r && r._cancelled)) return false;
                    sfx('ok');
                    pickedPending = null;
                    await reload(true);
                    return true;
                  };
                  if (!stu.fee_ok && isFeeGateStrict()) {
                    openFeeGateDialog(stu, '快速分配宿舍', (reason, btnEl) => runQuick({ override_fee: true, override_reason: reason }, btnEl));
                    return;
                  }
                  await runQuick();
                },
              }) : null,
              btn('取消', { size: 'sm', variant: 'ghost', onClick: () => { pickedPending = null; renderPending(); renderFloors(); } })
            )
          );
        }
      }

      const tn = truncatedNotice({ truncated: data.pending_truncated, limit: data.pending_limit }, '待分宿列表已截断');
      pTruncHost.replaceChildren(...(tn ? [tn] : []));

      const list = sortPending(scopedPend.filter(p => {
        if (p.lodging === '走读') return false;
        if (pendQuick === 'ready' && (!p.fee_ok || isLodgingUnpaid(p))) return false;
        if (pendQuick === 'unpaid' && p.fee_ok && !isLodgingUnpaid(p)) return false;
        return matchKw(pendingKw, p.name, p.campus, p.class_name, p.sex, p.phone, p.room_type);
      }));
      if (!list.length) {
        pList.replaceChildren(el('p', { class: 'muted', style: 'text-align:center;padding:18px 0' }, scopedPend.length ? `无匹配待分宿${activeSex}生` : `所有${activeSex}生均已分配宿舍`));
        return;
      }
      pList.replaceChildren(...list.map(p => el('button', {
        type: 'button',
        class: pickedPending && pickedPending.id === p.id ? 'pend-item is-picked' : 'pend-item',
        onclick: () => {
          if (!canAssign) {
            toast('当前为只读宿舍查看权限，无法分配宿舍', 'warn');
            return;
          }
          pickedPending = (pickedPending && pickedPending.id === p.id) ? null : p;
          renderPending();
          renderFloors();
        },
      },
        el('div', { class: 'row-between' },
          el('strong', {}, p.name, el('span', { class: 'muted', style: 'margin-left:5px;font-weight:400' }, p.sex)),
          el('div', { class: 'row gap-1', style: 'flex-wrap:wrap' },
            p.room_type ? el('span', { class: 'room-type-pill', title: `意向房型：${p.room_type}` }, p.room_type) : null,
            p.stay_days ? buildStayDaysPill(p.stay_days) : null,
            isLodgingUnpaid(p)
              ? el('span', { class: 'pill badge-arrears-lodging', 'data-tone': 'danger' }, '欠住宿费')
              : (p.fee_ok ? pill('已缴齐', 'ok') : pill('未缴齐', 'warn'))
          )
        ),
        el('div', { class: 'muted-sm' }, `${!activeCampus && p.campus ? p.campus + ' · ' : (campusItems.length && !p.campus ? '未分校区 · ' : '')}${p.class_name || '未分班'}${Number(p.lodging_fee_target) > 0 ? ` · ¥${p.lodging_fee_target}` : ''} · ${p.status}`)
      )));
    };
    pKw.addEventListener('input', () => { pendingKw = pKw.value; renderPending(); });

    // 右侧房态图（保留搜索词，切换楼栋不重建搜索框）
    const floorHost = el('div');
    const bTabsHost = el('div');
    const doorBtnHost = el('div');
    const rmSearch = el('input', { type: 'search', class: 'input input-sm', value: roomKw, placeholder: '筛选房号/户型/班级/学生…', style: 'width:168px' });
    const gridRtSel = el('select', { class: 'select select-sm', 'aria-label': '按户型筛选' });
    fillSelect(gridRtSel, '全部户型', [...new Set(scopedDorms.map(d => d.room_type).filter(Boolean))].sort());
    if (gridRoomType) gridRtSel.value = gridRoomType;
    const stayDayOpts = [...new Set([
      ...(data.stay_days_options || []),
      ...scopedDorms.flatMap(d => [d.stay_days, ...(d.occ_days || [])]),
    ].map(Number).filter(n => n > 0))].sort((a, b) => a - b);
    const gridStaySel = el('select', { class: 'select select-sm', 'aria-label': '按住期筛选' },
      el('option', { value: '' }, '全部住期'),
      ...stayDayOpts.map(dy => el('option', { value: String(dy), selected: gridStayDays === String(dy) }, `${dy}天`)),
      el('option', { value: '__empty__', selected: gridStayDays === '__empty__' }, '整间空房'),
      el('option', { value: '__mix__', selected: gridStayDays === '__mix__' }, '异期混住')
    );

    const renderBuildingTabs = () => {
      if (!buildings.length) {
        bTabsHost.replaceChildren(el('h2', { class: 'panel-title' }, `${sexTitle()}房态总览`));
        doorBtnHost.replaceChildren();
        return;
      }
      bTabsHost.replaceChildren(quickPillsBar(
        buildings.map(b => ({ key: b, label: b, count: scopedDorms.filter(d => d.building === b).length })),
        activeBuilding,
        (b) => {
          activeBuilding = b;
          syncDormHash();
          renderBuildingTabs();
          renderFloors();
        }
      ));
      const printNodes = [];
      if (activeBuilding) {
        const bLabel = `${activeCampus && activeCampus !== '__none__' ? activeCampus + ' · ' : ''}${activeBuilding}（${sexTitle()}）`;
        const bRooms = scopedDorms.filter(d => d.building === activeBuilding);
        const bOccRows = scopedOccs.filter(o => o.building === activeBuilding);
        printNodes.push(btn('打印本楼门贴', {
          size: 'sm', variant: 'outline', iconName: 'printer',
          onClick: () => printDormDoorCards(bRooms, scopedOccs, bLabel),
        }));
        if (canAssign && bOccRows.length > 0) {
          printNodes.push(btn(`批量退床（${bOccRows.length}）`, {
            size: 'sm',
            variant: 'destructive-outline',
            iconName: 'rotate-ccw',
            onClick: () => {
              const flCounts = new Map();
              for (const o of bOccRows) flCounts.set(Number(o.floor), (flCounts.get(Number(o.floor)) || 0) + 1);
              const flList = [...flCounts.entries()].sort((a, b) => a[0] - b[0]);
              let scopeMode = flList.length > 1 ? 'floor' : 'building';
              const flSel = el('select', { class: 'select select-sm' },
                ...flList.map(([fl, cnt]) => el('option', { value: String(fl) }, `${fl} 层（已住 ${cnt} 人）`))
              );
              const flBox = el('div', { class: 'field' }, el('label', {}, '选择要清空入住的楼层'), flSel);
              const bldTip = el('div', { class: 'notice', 'data-tone': 'danger' },
                `将退离「${bLabel}」当前全部 ${bOccRows.length} 名入住学生，学生将立即回到左侧待分宿队列（钥匙保管人与离校办理中学员会自动跳过）。`
              );
              const syncScope = () => {
                flBox.hidden = scopeMode !== 'floor';
                bldTip.hidden = scopeMode !== 'building';
              };
              const scopeSeg = segControl([
                { value: 'floor', label: '按楼层批量退床' },
                { value: 'building', label: `清空本楼全部（${bOccRows.length}人）` },
              ], scopeMode, (v) => { scopeMode = v; syncScope(); }, 'seg-sm');
              syncScope();
              openDialog({
                title: `批量退床 · ${bLabel}`,
                description: '退床后学员将退回左侧「待分宿」队列，可随时重新分配宿舍；已领取钥匙的保管人会被自动保护跳过。',
                content: el('div', { class: 'stack-sm' }, scopeSeg, flBox, bldTip),
                actions: [
                  { label: '取消', variant: 'outline' },
                  {
                    label: '确认批量退床',
                    variant: 'destructive',
                    iconName: 'rotate-ccw',
                    onClick: async ({ event }) => {
                      const target = event && event.currentTarget;
                      const payload = {
                        building: activeBuilding,
                        sex: activeSex,
                        ...(activeCampus ? { campus: activeCampus } : {}),
                        ...(scopeMode === 'floor' ? { floor: Number(flSel.value) } : {}),
                      };
                      const r = await runAction(target, () => api('/api/dorm/batch-unassign', payload), {
                        okMsg: (ret) => {
                          const n = Number(ret && ret.cleared) || 0;
                          const sk = Array.isArray(ret && ret.skipped) ? ret.skipped : [];
                          if (!n && sk.length) return `未退床：跳过 ${sk.length} 人（${sk.slice(0, 2).map(x => `${x.name}：${x.reason}`).join('；')}）`;
                          return `已批量退床 ${n} 人${sk.length ? `；跳过 ${sk.length} 人（${sk.slice(0, 2).map(x => `${x.name}：${x.reason}`).join('；')}）` : ''}`;
                        },
                      });
                      if (r === undefined) return false;
                      sfx('ok');
                      await reload(true);
                    },
                  },
                ],
              });
            },
          }));
        }
        if (canManage) {
          const freeIds = bRooms.filter(d => d.used === 0).map(d => d.id);
          const occCnt = bRooms.length - freeIds.length;
          printNodes.push(btn('删除本楼空房', {
            size: 'sm',
            variant: 'destructive-outline',
            iconName: 'trash',
            disabled: !freeIds.length,
            title: freeIds.length ? `删除 ${freeIds.length} 间${activeSex}生空房（跳过 ${occCnt} 间有人入住）` : `当前楼栋没有可删除的${activeSex}生空房`,
            onClick: async (e) => {
              const target = e && e.currentTarget;
              const scopeTip = activeCampus === '' ? '（当前为全部校区视图，仅删除下方可见楼栋空房）' : '';
              const msg = `将删除「${bLabel}」的 ${freeIds.length} 间空房${occCnt ? `，自动跳过 ${occCnt} 间有人入住的房间` : ''}${scopeTip}。删除后不可恢复。`;
              if (!(await askConfirm('删除本楼空房？', msg, { danger: true, ok: '确认批量删除' }))) return;
              const r = await runAction(target, () => api('/api/dorms/batch-delete', { ids: freeIds }), {
                okMsg: (ret) => `已删除 ${ret.deleted} 间空房${ret.skipped_occupied ? `（跳过 ${ret.skipped_occupied} 间有人入住）` : ''}`,
              });
              if (r === undefined) return;
              invalidateMetaCache('campuses');
              await reload(true);
            },
          }));
        }
      }
      doorBtnHost.replaceChildren(...printNodes);
    };

    const renderFloors = () => {
      if (!scopedDorms.length) {
        floorHost.replaceChildren(emptyState('building-2', `还没有创建${sexTitle()}`, canManage ? `点击右上角「新建宿舍」即可直接生成${sexTitle()}房态` : `请联系宿管或校长创建${sexTitle()}`));
        return;
      }
      const list = scopedDorms.filter(d => {
        if (activeBuilding && d.building !== activeBuilding) return false;
        if (gridRoomType && String(d.room_type || '') !== gridRoomType) return false;
        if (gridStayDays === '__empty__' && (d.used > 0 || d.bad)) return false;
        if (gridStayDays === '__mix__' && !d.is_mixed_days) return false;
        if (gridStayDays && gridStayDays !== '__empty__' && gridStayDays !== '__mix__') {
          const targetD = Number(gridStayDays);
          const hasD = Number(d.stay_days) === targetD || (Array.isArray(d.occ_days) && d.occ_days.includes(targetD));
          if (!hasD) return false;
        }
        const names = (occByDorm.get(d.id) || []).map(o => o.name).join(' ');
        return matchKw(roomKw, d.room, `${d.floor}层`, d.sex, d.room_type, d.stay_days_label, d.class_name || '混合', names, d.note, d.key_code, d.key_holder_name);
      });
      const byFloor = new Map();
      for (const d of list) {
        if (!byFloor.has(d.floor)) byFloor.set(d.floor, []);
        byFloor.get(d.floor).push(d);
      }
      const floors = [...byFloor.keys()].sort((a, b) => a - b);
      if (!floors.length) {
        floorHost.replaceChildren(emptyState('search', '该楼栋下没有匹配的房间', roomKw ? '可点击「重置」清空筛选关键词' : ''));
        return;
      }
      floorHost.replaceChildren(...floors.map(fl => {
        const rms = byFloor.get(fl);
        const usable = rms.filter(d => !d.bad);
        const totalBeds = usable.reduce((a, d) => a + (Number(d.beds) || 0), 0);
        const usedBeds = usable.reduce((a, d) => a + (Number(d.used) || 0), 0);
        const freeN = Math.max(0, totalBeds - usedBeds);
        const occPct = totalBeds > 0 ? Math.round((usedBeds / totalBeds) * 100) : 0;
        const flCampus = rms[0] ? String(rms[0].campus || '') : currentCampusParam();
        const flBld = activeBuilding || (rms[0] && rms[0].building);
        const flAllSexes = new Set(
          (data.dorms || [])
            .filter(x => String(x.campus || '') === flCampus && String(x.building || '') === String(flBld || '') && Number(x.floor) === Number(fl))
            .map(x => x.sex)
        );
        const isMixedFloor = flAllSexes.has('男') && flAllSexes.has('女');
        const flSex = rms[0] ? rms[0].sex : activeSex;
        const fillCls = occPct >= 100 ? 'floor-occ-fill is-full' : (occPct >= 80 ? 'floor-occ-fill is-high' : 'floor-occ-fill');
        const fillBar = el('div', {
          class: 'floor-occ-bar',
          role: 'progressbar',
          'aria-valuemin': '0',
          'aria-valuemax': '100',
          'aria-valuenow': String(occPct),
          'aria-label': `${fl}层入住率 ${occPct}%`,
          title: `本层入住率 ${occPct}%（${usedBeds}/${totalBeds} 床）`,
        }, el('div', { class: fillCls, style: `width:${Math.min(100, occPct)}%` }));

        return el('div', { class: 'floor-band' },
          el('h3', { class: 'floor-title num' },
            el('span', { class: flSex === '男' ? 'floor-sex-badge is-m' : 'floor-sex-badge is-f' }, flSex === '男' ? '男生区' : '女生区'),
            isMixedFloor ? pill('同层分区·楼道隔门', 'info') : null,
            el('span', {}, `${activeBuilding || ''} · ${fl} 层`),
            fillBar,
            el('span', { class: 'muted-sm' }, `${rms.length} 间 · 入住 ${usedBeds}/${totalBeds}（${occPct}%）· 空 ${freeN} 床`),
            canManage ? btn('改层性别', {
              size: 'sm', variant: 'ghost',
              onClick: () => openFloorSexDialog(flCampus, flBld, fl, flSex),
            }) : null
          ),
          el('div', { class: 'room-grid' }, ...rms.map(d => {
            const occ = occByDorm.get(d.id) || [];
            const full = !d.bad && d.used >= d.beds;
            const prio = canAssign ? roomPriorityClass(d, pickedPending) : 'none';
            const compat = prio === 'priority-class' || prio === 'priority-mixed';
            const cls = [
              'room-card',
              d.sex === '男' ? 'is-male' : 'is-female',
              full ? 'is-full' : '',
              d.bad ? 'is-bad' : '',
              prio === 'priority-class' ? 'is-priority-class' : '',
              prio === 'priority-mixed' ? 'is-priority-mixed' : '',
              prio === 'other-class' ? 'is-other-class' : '',
              prio === 'dim' ? 'is-dim' : '',
            ].filter(Boolean).join(' ');

            const bedsMap = buildBedsMap(d, occ);
            const prioLabel = prio === 'priority-class'
              ? el('span', { class: 'fs-xs', style: 'color:var(--primary);font-weight:600' }, '本班优先')
              : (prio === 'priority-mixed'
                ? el('span', { class: 'fs-xs', style: 'color:var(--info, var(--primary))' }, '混合可用')
                : null);

            return el('div', {
              class: cls,
              role: 'group',
              'aria-label': `${d.building} ${d.room}`,
              onclick: () => {
                if (compat && pickedPending) {
                  openBedQuickPicker(pickedPending, d, occ);
                } else {
                  openRoomDrawer(d.id);
                }
              },
            },
              el('div', { class: 'room-head' },
                el('div', { class: 'row gap-1', style: 'align-items:center;flex-wrap:wrap' },
                  el('span', { class: 'room-no' }, d.room),
                  buildRoomTypePill(d.room_type, pickedPending && pickedPending.room_type),
                  buildStayDaysPill(d.effective_stay_days || d.stay_days, {
                    isMixed: d.is_mixed_days,
                    occDays: d.occ_days,
                    stuDays: pickedPending && pickedPending.stay_days,
                    fixed: Number(d.stay_days) > 0,
                  })
                ),
                d.class_id && d.class_name
                  ? el('span', { class: 'room-class-tag is-exclusive', title: `专属班级：${d.class_name}` }, d.class_name)
                  : el('span', { class: 'room-class-tag is-mixed', title: '本性别跨班混住宿舍' }, '跨班混住')
              ),
              el('div', { class: 'row-between', style: 'gap:4px;margin-top:-2px;align-items:center' },
                el('span', { class: 'muted-sm num' }, `${!activeCampus && d.campus ? d.campus + ' · ' : ''}${d.bad ? '不可用' : `${d.used}/${d.beds}`}`),
                prioLabel || buildKeyBadge(d, true)
              ),
              d.bad
                ? el('div', { class: 'room-names' }, d.note || '不可用')
                : el('div', { class: 'bed-grid' }, ...bedsMap.map(b => {
                    const o = b.occ;
                    const bedTitle = o ? `${b.bed_name}：${o.name}${o.class_name ? `（${o.class_name}）` : ''}` : `${b.bed_name}：空床${compat ? '（点击直接入住）' : ''}`;
                    return el('button', {
                      type: 'button',
                      class: o ? 'bed-slot is-used' : 'bed-slot is-free',
                      title: bedTitle,
                      onclick: async (e) => {
                        e.stopPropagation();
                        if (!o && compat && pickedPending) {
                          await assignStudentToBed(pickedPending, d, b.bed_no, e.currentTarget);
                        } else if (!o && prio === 'other-class' && pickedPending) {
                          toast(`该宿舍为「${d.class_name}」专属宿舍，请选择本班或混合宿舍`, 'warn');
                        } else {
                          openRoomDrawer(d.id);
                        }
                      },
                    },
                      el('span', { class: 'muted-sm num', style: 'font-size:11px;flex-shrink:0' }, shortBedLabel(b.bed_name, b.bed_no)),
                      el('span', { style: 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, o ? shortStuName(o.name) : '空')
                    );
                  }))
            );
          }))
        );
      }));
    };
    rmSearch.addEventListener('input', () => { roomKw = rmSearch.value; renderFloors(); });
    gridRtSel.addEventListener('change', () => { gridRoomType = gridRtSel.value; renderFloors(); });
    gridStaySel.addEventListener('change', () => { gridStayDays = gridStaySel.value; renderFloors(); });

    const scopedBoardingPend = scopedPend.filter(p => p.lodging !== '走读');
    const pSeg = segControl([
      { value: 'all', label: `全部(${scopedBoardingPend.length})` },
      { value: 'ready', label: `已缴齐(${scopedBoardingPend.filter(p => p.fee_ok && !isLodgingUnpaid(p)).length})` },
      { value: 'unpaid', label: '未齐' },
    ], pendQuick, v => { pendQuick = v; renderPending(); }, 'seg-sm');

    const resetRmBtn = btn('重置', {
      size: 'sm', variant: 'ghost', className: 'btn-reset',
      onClick: () => { roomKw = ''; gridRoomType = ''; gridStayDays = ''; rmSearch.value = ''; gridRtSel.value = ''; gridStaySel.value = ''; renderFloors(); },
    });

    clearPickedUi = () => {
      if (!pickedPending) return;
      pickedPending = null;
      renderPending();
      renderFloors();
    };

    renderBuildingTabs();
    renderPending();
    renderFloors();

    stageWrap.replaceChildren(
      pBanner,
      el('div', { class: 'dorm-layout' },
        el('section', { class: 'panel stack-sm' },
          el('h2', { class: 'panel-title' }, `待分宿${activeSex}生（已缴齐优先）`),
          pSeg,
          pKw,
          pTruncHost,
          pList
        ),
        el('section', { class: 'panel stack-sm' },
          el('div', { class: 'row-between' },
            bTabsHost,
            el('div', { class: 'row gap-1', style: 'flex-wrap:wrap' },
              gridRtSel,
              gridStaySel,
              rmSearch,
              resetRmBtn,
              doorBtnHost
            )
          ),
          floorHost
        )
      )
    );
  }

  function renderOccView() {
    clearPickedUi = null;
    const scopedDorms = getScopedDorms();
    const scopedOccs = getScopedOccupants();
    const kw = el('input', { type: 'search', class: 'input input-sm filter-kw', value: occFilter.kw, placeholder: `搜索${activeSex}生姓名、班级、手机、楼栋、宿舍或经办人…` });
    const bSel = el('select', { class: 'select select-sm' });
    const clSel = el('select', { class: 'select select-sm' });
    const stSel = el('select', { class: 'select select-sm' },
      el('option', { value: '' }, '全部状态'),
      ...STUDENT_STATUSES.map(s => el('option', { value: s, selected: occFilter.status === s }, s))
    );
    fillSelect(bSel, '全部楼栋', [...new Set(scopedDorms.map(d => d.building).filter(Boolean))].sort());
    if (occFilter.b) bSel.value = occFilter.b;
    fillSelect(clSel, '全部班级', [...new Set(scopedOccs.map(o => o.class_name).filter(Boolean))].sort(), [['__none__', '未分班']]);
    if (occFilter.cls) clSel.value = occFilter.cls;

    const dt = createDataTable({
      rowId: o => o.student_id,
      selectable: canAssign,
      bulkActions: canAssign ? [
        {
          label: '批量退床',
          iconName: 'rotate-ccw',
          variant: 'destructive',
          onClick: async (ids, rows, clear) => {
            if (!(await askConfirm(
              `批量退床（${rows.length}人）？`,
              `确认将所选 ${rows.length} 名学员批量退床，退回待分宿队列？（钥匙保管人及离校办理中学员会自动跳过）`,
              { danger: true, ok: '确认批量退床' }
            ))) return;
            const r = await runAction(null, () => api('/api/dorm/batch-unassign', { student_ids: ids }), {
              okMsg: (ret) => {
                const n = Number(ret && ret.cleared) || 0;
                const sk = Array.isArray(ret && ret.skipped) ? ret.skipped : [];
                if (!n && sk.length) return `未退床：跳过 ${sk.length} 人（${sk.slice(0, 2).map(x => `${x.name}：${x.reason}`).join('；')}）`;
                return `已批量退床 ${n} 人${sk.length ? `；跳过 ${sk.length} 人（${sk.slice(0, 2).map(x => `${x.name}：${x.reason}`).join('；')}）` : ''}`;
              },
            });
            if (r === undefined) return;
            clear();
            await reload(true);
          },
        },
      ] : [],
      columns: [
        { key: 'name', label: '姓名', sortable: true, render: o => canViewStu ? el('button', { type: 'button', class: 'link-btn', onclick: () => state.openStudentDrawer && state.openStudentDrawer(o.student_id, { tab: 'dorm' }) }, o.name) : el('strong', {}, o.name) },
        { key: 'sex', label: '性别', sortable: true },
        {
          key: 'campus', label: '校区', sortable: true, class: 'nowrap',
          render: o => {
            const mismatch = o.student_campus && o.student_campus !== o.campus;
            if (!mismatch) return o.campus || el('span', { class: 'muted' }, '未归属');
            return el('div', { class: 'stack-sm', style: 'gap:2px' },
              el('span', {}, o.campus || el('span', { class: 'muted' }, '未归属')),
              el('span', { class: 'fs-xs text-warn' }, `学生属 ${o.student_campus}`)
            );
          },
        },
        { key: 'class_name', label: '班级', sortable: true, render: o => o.class_name || el('span', { class: 'muted' }, '未分班') },
        { key: 'phone', label: '手机号', class: 'num nowrap', render: o => o.phone || '—' },
        { key: 'building', label: '楼栋', sortable: true },
        { key: 'floor', label: '楼层', sortable: true, class: 'num nowrap', render: o => `${o.floor} 层` },
        { key: 'room', label: '宿舍号', sortable: true, class: 'num nowrap', render: o => el('button', { type: 'button', class: 'link-btn', onclick: () => openRoomDrawer(o.dorm_id) }, o.room) },
        { key: 'bed_no', label: '床位', sortable: true, class: 'num nowrap', render: o => o.bed_name || (o.bed_no ? `${o.bed_no}号床` : el('span', { class: 'muted' }, '待编床')) },
        { key: 'status', label: '状态', sortable: true, render: o => pill(o.status, statusTone(o.status)) },
        { key: 'at', label: '分配时间', sortable: true, class: 'num muted nowrap', render: o => fmtDT(o.at) || '—' },
        { key: 'by_name', label: '经办人', class: 'muted nowrap', render: o => opText(o) },
        ...(canAssign ? [{
          key: 'ops', label: '操作', class: 'nowrap',
          render: o => el('div', { class: 'row gap-1' },
            btn('调宿', { size: 'sm', variant: 'outline', onClick: () => openSwapDialog(o) }),
            btn('退床', {
              size: 'sm', variant: 'destructive-outline',
              onClick: async (e) => {
                const target = e && e.currentTarget;
                if (!(await askConfirm('办理退床？', `${o.name}（${o.building} ${o.room}${o.bed_name ? ' · ' + o.bed_name : ''}）`, { danger: true }))) return;
                const r = await runAction(target, () => api('/api/dorm/unassign', { student_id: o.student_id }), { okMsg: '已退床' });
                if (r !== undefined) reload(true);
              },
            })
          ),
        }] : []),
      ],
      emptyIcon: 'bed-double',
      emptyTitle: '暂无已分宿学生',
    });

    const getFiltered = () => scopedOccs.filter(o => {
      if (occFilter.b && o.building !== occFilter.b) return false;
      if (occFilter.cls === '__none__' && o.class_name) return false;
      if (occFilter.cls && occFilter.cls !== '__none__' && o.class_name !== occFilter.cls) return false;
      if (occFilter.status && o.status !== occFilter.status) return false;
      return matchKw(occFilter.kw, o.name, o.class_name, o.phone, o.idcard_mask, o.building, o.room, o.bed_name, `${o.floor}层`, o.by_name, o.by);
    });
    const refresh = () => dt.setRows(getFiltered(), { resetPage: true });
    kw.addEventListener('input', () => { occFilter.kw = kw.value; refresh(); });
    bSel.addEventListener('change', () => { occFilter.b = bSel.value; refresh(); });
    clSel.addEventListener('change', () => { occFilter.cls = clSel.value; refresh(); });
    stSel.addEventListener('change', () => { occFilter.status = stSel.value; refresh(); });
    refresh();

    const resetBtn = btn('重置', {
      size: 'sm', variant: 'ghost', className: 'btn-reset',
      onClick: () => {
        occFilter.kw = ''; occFilter.b = ''; occFilter.cls = ''; occFilter.status = '';
        kw.value = ''; bSel.value = ''; clSel.value = ''; stSel.value = '';
        refresh();
      },
    });

    stageWrap.replaceChildren(el('section', { class: 'panel' },
      el('div', { class: 'panel-head' },
        el('h2', { class: 'panel-title' }, `${activeSex}生分宿明细（${scopedOccs.length} 人）`),
        el('div', { class: 'row gap-1' },
          btn('打印分宿表', {
            size: 'sm', variant: 'outline', iconName: 'printer',
            onClick: () => {
              const rows = getFiltered();
              printTableSheet(`${activeSex}生分宿名单`, `共 ${rows.length} 人`, ['姓名', '性别', '校区', '班级', '楼栋', '楼层', '宿舍号', '床位', '手机号', '经办人'],
                rows.map(o => [o.name, o.sex, o.campus || '未归属', o.class_name || '未分班', o.building, o.floor, o.room, o.bed_name || (o.bed_no ? `${o.bed_no}号床` : '待编床'), o.phone || '', opText(o)]));
            },
          }),
          canExport ? btn('导出 Excel', { size: 'sm', variant: 'outline', iconName: 'download', onClick: () => downloadFile('/api/export/dorm-sheet' + buildSheetQuery('xlsx'), `${sexTitle()}分配表.xlsx`).catch(e => toast(e.message, 'err')) }) : null
        )
      ),
      el('div', { class: 'filter-bar' }, kw, bSel, clSel, stSel, resetBtn, densityButton()),
      dt.el
    ));
  }

  function renderRoomsView() {
    clearPickedUi = null;
    const scopedDorms = getScopedDorms();
    const scopedOccs = getScopedOccupants();
    const occByDorm = new Map();
    for (const o of scopedOccs) {
      if (!occByDorm.has(o.dorm_id)) occByDorm.set(o.dorm_id, []);
      occByDorm.get(o.dorm_id).push(o.name);
    }
    const kw = el('input', { type: 'search', class: 'input input-sm filter-kw', value: roomFilter.kw, placeholder: `搜${sexTitle()}楼栋、房号、班级、在住学生或备注…` });
    const bSel = el('select', { class: 'select select-sm' });
    const clsSel = el('select', { class: 'select select-sm' });
    const rtSel = el('select', { class: 'select select-sm', 'aria-label': '按户型筛选' });
    const stSel = el('select', { class: 'select select-sm' },
      el('option', { value: '' }, '全部状态'),
      el('option', { value: 'free', selected: roomFilter.status === 'free' }, '有空床'),
      el('option', { value: 'full', selected: roomFilter.status === 'full' }, '已满'),
      el('option', { value: 'bad', selected: roomFilter.status === 'bad' }, '不可用')
    );
    fillSelect(bSel, '全部楼栋', [...new Set(scopedDorms.map(d => d.building).filter(Boolean))].sort());
    if (roomFilter.b) bSel.value = roomFilter.b;
    const exclNames = [...new Set(scopedDorms.map(d => d.class_name).filter(Boolean))].sort();
    fillSelect(clsSel, '全部归属', exclNames, [['__mixed__', '仅跨班混住']]);
    if (roomFilter.cls) clsSel.value = roomFilter.cls;
    fillSelect(rtSel, '全部户型', [...new Set(scopedDorms.map(d => d.room_type).filter(Boolean))].sort());
    if (roomFilter.rt) rtSel.value = roomFilter.rt;

    const dt = createDataTable({
      rowId: d => d.id,
      selectable: canManage || canAssign,
      bulkActions: [
        ...(canAssign ? [{
          label: '批量清空所选房间床位',
          iconName: 'rotate-ccw',
          variant: 'destructive-outline',
          onClick: async (ids, rows, clear) => {
            const occRooms = rows.filter(d => d.used > 0);
            const totalOcc = occRooms.reduce((a, d) => a + (Number(d.used) || 0), 0);
            if (!totalOcc) {
              toast('所选房间当前均为空房，无需退床', 'warn');
              return;
            }
            if (!(await askConfirm(
              `批量清空所选房间床位？`,
              `所选 ${rows.length} 间房中共住 ${totalOcc} 人，确认全部退床并退回待分宿队列？（钥匙保管人会自动跳过）`,
              { danger: true, ok: '确认清空床位' }
            ))) return;
            const r = await runAction(null, () => api('/api/dorm/batch-unassign', { dorm_ids: ids }), {
              okMsg: (ret) => {
                const n = Number(ret && ret.cleared) || 0;
                const sk = Array.isArray(ret && ret.skipped) ? ret.skipped : [];
                if (!n && sk.length) return `未退床：跳过 ${sk.length} 人（${sk.slice(0, 2).map(x => `${x.name}：${x.reason}`).join('；')}）`;
                return `已清空 ${n} 个床位${sk.length ? `；跳过 ${sk.length} 人（${sk.slice(0, 2).map(x => `${x.name}：${x.reason}`).join('；')}）` : ''}`;
              },
            });
            if (r === undefined) return;
            clear();
            await reload(true);
          },
        }] : []),
        ...(canManage ? [{
          label: '批量删除所选空房',
          iconName: 'trash',
          variant: 'destructive',
          onClick: async (ids, rows, clear) => {
            const freeCnt = rows.filter(d => d.used === 0).length;
            const occCnt = rows.length - freeCnt;
            if (!freeCnt) {
              toast('所选房间均有人入住，请先退床后再删除', 'warn');
              return;
            }
            const msg = `共选 ${rows.length} 间：将删除 ${freeCnt} 间空房${occCnt ? `，自动跳过 ${occCnt} 间有人入住的房间` : ''}。删除后不可恢复。`;
            if (!(await askConfirm('批量删除所选空房？', msg, { danger: true, ok: '确认删除' }))) return;
            const r = await runAction(null, () => api('/api/dorms/batch-delete', { ids }), {
              okMsg: (ret) => `已删除 ${ret.deleted} 间空房${ret.skipped_occupied ? `（跳过 ${ret.skipped_occupied} 间有人入住）` : ''}`,
            });
            if (r === undefined) return;
            clear();
            invalidateMetaCache('campuses');
            await reload(true);
          },
        }] : []),
      ],
      columns: [
        { key: 'campus', label: '校区', sortable: true, class: 'nowrap', render: d => d.campus || el('span', { class: 'muted' }, '未归属') },
        { key: 'building', label: '楼栋', sortable: true },
        { key: 'floor', label: '楼层', sortable: true, class: 'num', render: d => `${d.floor} 层` },
        { key: 'room', label: '宿舍号', sortable: true, class: 'num', render: d => el('button', { type: 'button', class: 'link-btn', onclick: () => openRoomDrawer(d.id) }, d.room) },
        { key: 'sex', label: '性别', sortable: true, render: d => el('span', { class: d.sex === '男' ? 'floor-sex-badge is-m' : 'floor-sex-badge is-f' }, d.sex) },
        {
          key: 'room_type', label: '户型', sortable: true, class: 'nowrap',
          render: d => d.room_type ? el('span', { class: 'room-type-pill' }, d.room_type) : el('span', { class: 'muted' }, '未设'),
        },
        {
          key: 'class_name', label: '归属班级', sortable: true, class: 'nowrap',
          render: d => (d.class_id && d.class_name)
            ? el('span', { class: 'room-class-tag is-exclusive' }, d.class_name)
            : el('span', { class: 'room-class-tag is-mixed' }, '跨班混住'),
        },
        { key: 'used', label: '已住/床位', sortable: true, class: 'num', render: d => `${d.used} / ${d.beds}` },
        {
          key: 'key_code', label: '钥匙/锁', sortable: true, class: 'nowrap',
          render: d => buildKeyBadge(d, false) || el('span', { class: 'muted' }, '未编号'),
        },
        { key: 'bad', label: '状态', sortable: true, render: d => d.bad ? pill(d.note ? `不可用·${d.note}` : '不可用', 'danger') : pill(d.used >= d.beds ? '已满' : '可用', d.used >= d.beds ? 'neutral' : 'ok') },
        { key: 'occ', label: '在住学生', class: 'muted', render: d => (occByDorm.get(d.id) || []).join('、') || '空' },
        { key: 'note', label: '备注', class: 'muted', render: d => d.note || '' },
        {
          key: 'ops', label: '操作', class: 'nowrap',
          render: d => el('div', { class: 'row gap-1' },
            btn('详情', { size: 'sm', variant: 'outline', onClick: () => openRoomDrawer(d.id) }),
            canManage ? btn('编辑', { size: 'sm', variant: 'outline', onClick: () => launchSingleDorm(d) }) : null,
            canManage ? btn('删除', {
              size: 'sm',
              variant: 'destructive-outline',
              disabled: d.used > 0,
              title: d.used > 0 ? '房间有人入住，请先退床后再删' : '删除该空房间',
              onClick: async (e) => {
                const target = e && e.currentTarget;
                if (!(await askConfirm('删除宿舍？', `${d.campus ? d.campus + ' · ' : ''}${d.building} ${d.room}`, { danger: true, ok: '确认删除' }))) return;
                const r = await runAction(target, () => api('/api/dorms/delete', { id: d.id }), { okMsg: '宿舍已删除' });
                if (r === undefined) return;
                invalidateMetaCache('campuses');
                await reload(true);
              },
            }) : null
          ),
        },
      ],
      emptyIcon: 'building-2',
      emptyTitle: '暂无匹配宿舍',
    });
    const refresh = () => dt.setRows(scopedDorms.filter(d => {
      if (roomFilter.b && d.building !== roomFilter.b) return false;
      if (roomFilter.rt && String(d.room_type || '') !== roomFilter.rt) return false;
      if (roomFilter.cls === '__mixed__' && d.class_id) return false;
      if (roomFilter.cls && roomFilter.cls !== '__mixed__' && d.class_name !== roomFilter.cls) return false;
      if (roomFilter.status === 'free' && (d.bad || d.used >= d.beds)) return false;
      if (roomFilter.status === 'full' && (d.bad || d.used < d.beds)) return false;
      if (roomFilter.status === 'bad' && !d.bad) return false;
      return matchKw(roomFilter.kw, d.building, d.room, d.room_type, d.class_name || '混合', `${d.floor}层`, (occByDorm.get(d.id) || []).join(' '), d.note, d.key_code, d.key_holder_name);
    }), { resetPage: true });
    kw.addEventListener('input', () => { roomFilter.kw = kw.value; refresh(); });
    bSel.addEventListener('change', () => { roomFilter.b = bSel.value; refresh(); });
    rtSel.addEventListener('change', () => { roomFilter.rt = rtSel.value; refresh(); });
    clsSel.addEventListener('change', () => { roomFilter.cls = clsSel.value; refresh(); });
    stSel.addEventListener('change', () => { roomFilter.status = stSel.value; refresh(); });
    refresh();

    const resetBtn = btn('重置', {
      size: 'sm', variant: 'ghost', className: 'btn-reset',
      onClick: () => {
        roomFilter.kw = ''; roomFilter.b = ''; roomFilter.rt = ''; roomFilter.cls = ''; roomFilter.status = '';
        kw.value = ''; bSel.value = ''; rtSel.value = ''; clsSel.value = ''; stSel.value = '';
        refresh();
      },
    });

    stageWrap.replaceChildren(el('section', { class: 'panel' },
      el('div', { class: 'filter-bar' }, kw, bSel, rtSel, clsSel, stSel, resetBtn, densityButton()),
      dt.el
    ));
  }

  function renderView() {
    syncDormHash();
    if (viewMode === 'grid') renderGridView();
    else if (viewMode === 'occ') renderOccView();
    else renderRoomsView();
  }

  async function reload(silent = false) {
    const my = ++loadSeq;
    if (!silent) stageWrap.replaceChildren(skeletonRows(4));
    try {
      const qs = activeCampus ? `?campus=${encodeURIComponent(activeCampus)}` : '';
      const [j, cps] = await Promise.all([
        api('/api/dorms' + qs, undefined, 'GET', { silent }),
        getCampusItems(true).catch(() => campusItems),
      ]);
      if (my !== loadSeq) return;
      campusItems = cps || [];
      if (typeof j.unassigned_count === 'number') {
        unassignedCount = j.unassigned_count;
      } else if (!activeCampus) {
        unassignedCount = (j.dorms || []).filter(d => !d.campus).length + (j.pending || []).filter(p => !p.campus).length;
      }
      if (Array.isArray(j.lodging_standards)) {
        if (!state.settings) state.settings = {};
        state.settings.lodging_standards = JSON.stringify(j.lodging_standards);
      }
      data = {
        dorms: j.dorms || [],
        stay_days_options: j.stay_days_options || [],
        lodging_standards: j.lodging_standards || [],
        floors: j.floors || [],
        occupants: j.occupants || [],
        pending: j.pending || [],
        pending_truncated: !!j.pending_truncated,
        pending_limit: j.pending_limit || 2000,
      };
      renderCampusBar();
      renderClaimBar();
      renderSummary();
      renderView();
    } catch (e) {
      if (my !== loadSeq) return;
      toast(e.message, 'err');
      if (!silent) {
        stageWrap.replaceChildren(el('section', { class: 'panel stack-sm' },
          el('div', { class: 'text-danger' }, e.message || '加载宿舍数据失败'),
          el('div', {}, btn('重新加载', { size: 'sm', variant: 'outline', onClick: () => reload(false) }))
        ));
      }
    }
  }

  const modeSeg = segControl([
    { value: 'grid', label: '房态图', iconName: 'grid' },
    { value: 'occ', label: '分宿明细', iconName: 'users' },
    { value: 'rooms', label: '房间列表', iconName: 'list' },
  ], viewMode, (v) => { viewMode = v; renderView(); });

  const onKeyDown = (e) => {
    if (e.key !== 'Escape' || !pickedPending) return;
    if (document.querySelector('dialog[open]') || document.querySelector('.drawer-host.on')) return;
    e.preventDefault();
    if (clearPickedUi) clearPickedUi();
  };
  document.addEventListener('keydown', onKeyDown);

  state.openDormDrawer = (did) => openRoomDrawer(did);
  const unsub = onDataChange(['dorms', 'students', 'fees'], () => reload(true));
  state.cleanup = () => {
    unsub();
    document.removeEventListener('keydown', onKeyDown);
    state.openDormDrawer = null;
  };

  const headerHost = el('div');
  const sexSeg = !inCampusHub ? segControl([
    { value: '男', label: '男生宿舍' },
    { value: '女', label: '女生宿舍' },
  ], activeSex, (v) => {
    if (v === activeSex) return;
    activeSex = v;
    activeBuilding = '';
    pickedPending = null;
    occFilter.b = '';
    roomFilter.b = '';
    renderDormHeader();
    renderSummary();
    renderView();
  }) : null;

  const actions = [
    sexSeg,
    modeSeg,
    canManage ? btn('住宿标准价目', { variant: 'outline', iconName: 'sliders', onClick: () => openLodgingStandardsDialog({ standards: data.lodging_standards, onSaved: () => reload(true) }) }) : null,
    canAssign ? btn('智能自动分配', { variant: 'outline', iconName: 'sparkles', onClick: openAutoAssignDialog }) : null,
    canManage ? btn('单间补充', { variant: 'outline', iconName: 'plus', onClick: () => launchSingleDorm(null) }) : null,
    canManage ? btn('新建宿舍', { iconName: 'building-2', onClick: launchSmartBuilder }) : null,
  ].filter(Boolean);

  function renderDormHeader() {
    const sLbl = sexTitle();
    headerHost.replaceChildren(
      pageHeader(
        sLbl,
        `独立展示「${sLbl}」房态、空床与待分宿${activeSex}生，支持班级专属/跨班混住、床铺级分配与钥匙交接`,
        actions
      )
    );
  }
  renderDormHeader();

  const sheetBar = el('div', { class: 'row-between gap-2', style: 'flex-wrap:wrap;align-items:center' },
    el('div', { class: 'muted-sm' }, '标准表单打印与导出（仅含当前性别、校区与楼栋）：'),
    el('div', { class: 'row gap-1', style: 'flex-wrap:wrap' },
      btn('打印宿舍分配表', {
        size: 'sm', variant: 'outline', iconName: 'printer',
        onClick: async (e) => {
          const r = await runAction(e && e.currentTarget, () => api('/api/export/dorm-sheet' + buildSheetQuery()));
          if (r === undefined) return;
          printDormAllocationSheet(r);
        },
      }),
      canExport ? btn('导出宿舍分配表(.xlsx)', {
        size: 'sm', variant: 'outline', iconName: 'download',
        onClick: () => downloadFile('/api/export/dorm-sheet' + buildSheetQuery('xlsx'), `${sexTitle()}分配表.xlsx`).catch(e => toast(e.message, 'err')),
      }) : null,
      btn('打印/导出交接清单', {
        size: 'sm', variant: 'outline', iconName: 'clipboard-list',
        onClick: () => openDialog({
          title: `${sexTitle()}交接清单（打印 / 导出）`,
          description: `按当前「${sexTitle()}」、校区与楼栋筛选生成标准《宿舍交接清单》`,
          content: el('p', { class: 'muted' }, '可直接浏览器 A4 打印，或下载标准 Excel (.xlsx) 表格存档。'),
          actions: [
            { label: '关闭', variant: 'outline' },
            ...(canExport ? [{
              label: '导出 Excel (.xlsx)',
              variant: 'outline',
              iconName: 'download',
              onClick: () => {
                downloadFile('/api/export/handover-sheet' + buildSheetQuery('xlsx'), `${sexTitle()}交接清单.xlsx`).catch(e => toast(e.message, 'err'));
              },
            }] : []),
            {
              label: '立即打印',
              variant: 'primary',
              iconName: 'printer',
              onClick: async ({ event }) => {
                const r = await runAction(event && event.currentTarget, () => api('/api/export/handover-sheet' + buildSheetQuery()));
                if (r === undefined) return false;
                printHandoverChecklist(r);
              },
            },
          ],
        }),
      })
    )
  );

  m.append(
    headerHost,
    el('div', { class: 'stack' }, campusBarHost, claimBarHost, sheetBar, summaryWrap, stageWrap)
  );
  await reload(false);

  const preAssign = Number(hp.get('assign') || 0);
  if (preAssign) {
    const hit = data.pending.find(p => p.id === preAssign);
    if (hit) {
      if (hit.sex === '男' || hit.sex === '女') {
        activeSex = hit.sex;
        if (sexSeg) sexSeg.setValue(activeSex);
        renderDormHeader();
        renderSummary();
      }
      pickedPending = hit; viewMode = 'grid'; modeSeg.setValue('grid'); renderView();
    }
  }
  const preRoom = Number(hp.get('room') || 0);
  if (preRoom) openRoomDrawer(preRoom);
}
