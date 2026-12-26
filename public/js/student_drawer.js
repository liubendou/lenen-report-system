// 全站 360° 学生档案右侧滑出抽屉：7 页签 + ↑/↓ 切换 + 直接办理 + 打印回执
import {
  api, state, has, fmtDT, fmtTime, fmtMoney, statusTone, photoUrl,
  getClasses, getCampuses, getFeePresets, invalidateMetaCache, recordRecentStudent, navigate,
} from './api.js';
import { icon } from './icons.js';
import {
  el, btn, pill, skeletonRows, segControl, classCombo,
  openDialog, askConfirm, toast, opText, formatAuditAction, formatAuditDetail, runAction, idcardStatusHint,
} from './ui.js';
import { openDrawer } from './drawer.js';
import { mountFeeEditor } from './fee_editor.js';
import { openSupplyFixDialog, openBookFixDialog } from './gear_dialogs.js';
import { printReceipt } from './print.js';
import { sfx } from './fx.js';
import { followupPill, openFollowupDialog, canRecordFollowup } from './pages/noshow.js';

export async function openStudentDrawer(studentId, opts = {}) {
  const listIds = Array.isArray(opts.listIds) ? opts.listIds.map(Number) : [];
  let curId = Number(studentId);
  let activeTab = opts.tab || 'overview';
  let seq = 0;

  const dlg = openDrawer({
    title: '加载学生档案…',
    size: 'lg',
    body: skeletonRows(5),
  });

  function updateNav() {
    const idx = listIds.indexOf(curId);
    if (idx >= 0 && listIds.length > 1) {
      dlg.update({
        hasPrev: idx > 0,
        hasNext: idx < listIds.length - 1,
        onPrev: () => { if (idx > 0) { curId = listIds[idx - 1]; load(); } },
        onNext: () => { if (idx < listIds.length - 1) { curId = listIds[idx + 1]; load(); } },
      });
    } else {
      dlg.update({ onPrev: null, onNext: null });
    }
  }

  const HEALTH_OPTIONS = ['良好', '过敏史', '慢性病', '需重点关注'];
  const DEFAULT_LODGING_OPTS = ['住宿', '走读'];
  const DEFAULT_ROOM_TYPES = ['4人间', '6人间', '8人间', '独卫4人间', '独卫6人间'];
  const DEFAULT_FACE_AUDIT_OPTS = ['定金住宿费已交', '定金住宿费未交'];

  function normalizeOptions(raw) {
    if (Array.isArray(raw)) return raw.map(x => String(x || '').trim()).filter(Boolean);
    if (typeof raw === 'string' && raw.trim()) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed.map(x => String(x || '').trim()).filter(Boolean);
      } catch {
        return raw.split(/[,，\n]/).map(x => x.trim()).filter(Boolean);
      }
    }
    return [];
  }

  function extractFields(resp) {
    const arr = Array.isArray(resp) ? resp : (resp && Array.isArray(resp.fields) ? resp.fields : (resp && Array.isArray(resp.items) ? resp.items : []));
    return arr.map(f => ({ ...f, options: normalizeOptions(f.options) }));
  }

  let studentFields = extractFields(state.me && state.me.student_fields);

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

  function parseExtra(stu) {
    if (!stu) return {};
    if (stu.extra && typeof stu.extra === 'object') return stu.extra;
    if (typeof stu.extra_json === 'string' && stu.extra_json.trim()) {
      try {
        const obj = JSON.parse(stu.extra_json);
        return obj && typeof obj === 'object' ? obj : {};
      } catch { return {}; }
    }
    return {};
  }

  function fieldLabel(text, required) {
    return el('label', {}, text, required ? el('span', { class: 'text-danger' }, ' *') : null);
  }

  function makeFieldControl(cfg, curVal, { placeholder = '', type = 'text', defaultOpts = [], className = 'input' } = {}) {
    const valStr = curVal == null ? '' : String(curVal);
    const opts = cfg && cfg.field_type === 'select'
      ? (normalizeOptions(cfg.options).length ? normalizeOptions(cfg.options) : defaultOpts)
      : (defaultOpts.length && (!cfg || cfg.field_type === 'select') ? defaultOpts : []);
    if (opts.length) {
      const merged = valStr && !opts.includes(valStr) ? [valStr, ...opts] : opts;
      return el('select', { class: 'select' },
        el('option', { value: '' }, placeholder || '请选择'),
        ...merged.map(o => el('option', { value: o, selected: o === valStr }, o))
      );
    }
    return el('input', { class: className, type, value: valStr, placeholder });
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

  async function openSmsDialog(s) {
    let pv;
    try {
      pv = await api('/api/sms/preview', { student_id: s.id }, 'POST');
    } catch (e) {
      toast(e.message || '加载短信预览失败', 'err');
      return;
    }
    const msgBox = el('textarea', {
      class: 'textarea input',
      rows: 4,
      style: 'width:100%;min-height:96px;resize:vertical',
      value: pv.content || '',
    });
    const phoneVal = pv.phone || s.phone || '';
    const logs = (pv.recent_logs || []).slice(0, 5);
    openDialog({
      title: `预览 / 发送报到短信：${s.name}`,
      description: phoneVal ? `目标手机号：${phoneVal}` : '当前未填写手机号，可先复制文案或补充手机号',
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'sms-preview-box' },
          el('div', { class: 'row gap-2 mb-2' },
            pill(pv.configured ? `已启用 ${pv.provider}` : '未配置网关（支持一键复制）', pv.configured ? 'ok' : 'warn')
          ),
          msgBox
        ),
        logs.length ? el('div', { class: 'stack-sm' },
          el('div', { class: 'muted-sm', style: 'font-weight:600' }, `最近记录（${logs.length} 条）`),
          ...logs.map(lg => el('div', { class: 'row-between fs-xs' },
            el('span', { class: 'muted' }, `${fmtDT(lg.at)} · ${lg.provider || 'offline'}`),
            pill(lg.status === 'copied' ? '已复制' : (lg.status === 'sent' ? '已发送' : lg.status), lg.status === 'failed' ? 'danger' : 'ok')
          ))
        ) : null
      ),
      actions: [
        { label: '关闭', variant: 'outline' },
        {
          label: '一键复制文案',
          variant: 'outline',
          iconName: 'copy',
          onClick: async ({ event }) => {
            const target = event && event.currentTarget;
            const r = await runAction(target, async () => {
              const text = msgBox.value.trim();
              if (!text) throw new Error('短信内容不能为空');
              try {
                if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(text);
              } catch {}
              return await api('/api/sms/send', { student_id: s.id, mode: 'copy', content: text });
            }, { okMsg: '已复制通知文案并记录留痕' });
            if (r === undefined) return false;
          },
        },
        ...(has('sms.send') ? [{
          label: '发送短信',
          variant: 'primary',
          iconName: 'check',
          onClick: async ({ event }) => {
            if (!pv.configured) {
              toast('尚未配置短信网关，请先使用一键复制或由校长在系统设置配置', 'warn', { duration: 4200 });
              return false;
            }
            if (!phoneVal) {
              toast('该学员无手机号，请先编辑补填', 'warn');
              return false;
            }
            const r = await runAction(event && event.currentTarget, () => api('/api/sms/send', {
              student_id: s.id, mode: 'send', content: msgBox.value.trim(),
            }));
            if (r === undefined) return false;
            if (r && r.ok && r.status !== 'failed') {
              toast('短信已提交发送', 'ok');
            } else {
              toast((r && r.error) || '短信发送失败', 'err');
              return false;
            }
          },
        }] : []),
      ],
    });
  }

  function openWaterCardDialog(s, curCard) {
    const canWc = has(['watercard.issue', 'watercard.manage']);
    if (!canWc) return;
    const cardInp = el('input', {
      class: 'input reader-input num',
      placeholder: '将校园卡贴近 ID 读卡器自动刷入，或手动输入校园卡号',
      maxlength: 40,
      autocomplete: 'off',
    });
    const noteInp = el('input', { class: 'input input-sm', placeholder: '备注（可选）' });
    const doBind = async (btnEl) => {
      const cno = cardInp.value.trim();
      if (!cno) { toast('请刷入或输入校园卡号', 'warn'); cardInp.focus(); return false; }
      const r = await runAction(btnEl, () => api('/api/watercards/issue', {
        student_id: s.id,
        card_no: cno,
        note: noteInp.value.trim(),
      }), {
        okMsg: `已绑定校园卡 ${cno}`,
        onDone: () => {
          load();
          if (opts.onChanged) opts.onChanged();
        },
      });
      if (r === undefined) return false;
      return true;
    };
    const dlgRef = openDialog({
      title: curCard ? `校园卡管理：${s.name}（${curCard.card_no}）` : `刷卡绑定校园卡：${s.name}`,
      description: curCard
        ? '当前学员已绑定校园卡，可办理退卡回库；如需换新卡请前往「校园卡管理」办理挂失补卡'
        : '支持 ID 读卡器直刷自动入库并绑定给该学员',
      content: curCard
        ? el('div', { class: 'row gap-2' },
            el('span', { class: 'muted-sm' }, '当前绑定卡号：'),
            el('span', { class: 'wc-badge is-issued num' }, curCard.card_no)
          )
        : el('div', { class: 'stack-sm' },
            el('div', { class: 'field' }, el('label', {}, '校园卡号（ID 读卡器直刷）'), cardInp),
            el('div', { class: 'field' }, el('label', {}, '备注'), noteInp)
          ),
      actions: curCard
        ? [
            { label: '关闭', variant: 'outline' },
            {
              label: '退卡回库',
              variant: 'destructive',
              onClick: async ({ event }) => {
                const target = event && event.currentTarget;
                const ok = await askConfirm('确认退卡回库？', `将 ${s.name} 的校园卡「${curCard.card_no}」解绑并退回空闲校园卡库。`, { danger: true, ok: '确认退卡' });
                if (!ok) return false;
                const r = await runAction(target, () => api('/api/watercards/return', {
                  card_id: curCard.id,
                  student_id: s.id,
                  note: '学员档案退卡',
                }), {
                  okMsg: '已退卡回库',
                  onDone: () => {
                    load();
                    if (opts.onChanged) opts.onChanged();
                  },
                });
                if (r === undefined) return false;
              },
            },
          ]
        : [
            { label: '取消', variant: 'outline' },
            {
              label: '确认绑定',
              variant: 'primary',
              iconName: 'check',
              onClick: async ({ event }) => doBind(event && event.currentTarget),
            },
          ],
    });
    if (!curCard) {
      cardInp.addEventListener('keydown', async (ev) => {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          const ok = await doBind(null);
          if (ok && dlgRef && dlgRef.close) dlgRef.close();
        }
      });
      setTimeout(() => cardInp.focus(), 40);
    }
  }

  function bedSuffix(d) {
    if (!d) return '';
    if (d.bed_name) return ` · ${d.bed_name}`;
    return Number(d.bed_no) > 0 ? ` · ${d.bed_no}号床` : '';
  }

  function toDtLocal(val) {
    const raw = String(val || '').trim();
    if (!raw) return '';
    if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw)) {
      const sh = fmtDT(raw);
      const sm = sh.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}(?::\d{2})?)/);
      if (sm) return `${sm[1]}T${sm[2]}`;
    }
    const m = raw.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)/);
    return m ? `${m[1]}T${m[2]}` : raw.slice(0, 19);
  }

  function fromDtLocal(val) {
    const raw = String(val || '').trim();
    if (!raw) return '';
    const m = raw.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::(\d{2}))?/);
    if (m) {
      const dt = new Date(`${m[1]}T${m[2]}:${m[3] || '00'}+08:00`);
      if (!Number.isNaN(dt.getTime())) return dt.toISOString();
    }
    return raw.replace('T', ' ').slice(0, 19);
  }

  async function openEditModal(s, hasDorm = false) {
    const [classes, campuses, fieldsResp] = await Promise.all([
      getClasses().catch(() => []),
      getCampuses().catch(() => []),
      api('/api/student-fields', undefined, 'GET', { silent: true }).catch(() => null),
    ]);
    if (fieldsResp) {
      studentFields = extractFields(fieldsResp);
      if (state.me) state.me.student_fields = studentFields;
    }
    const canSeeFeeEdit = has(['fee.record', 'fee.edit', 'fee.override', 'deposit.refund', 'depart.process', 'report.view']);
    const curExtra = parseExtra(s);
    const requiredChecks = [];

    const bindField = (key, fallbackLabel, curVal, opts = {}) => {
      const cfg = getFieldCfg(key);
      if (cfg && cfg.rule === 'closed') return null;
      const lbl = (cfg && cfg.label) || fallbackLabel;
      const req = Boolean(opts.forceRequired || (cfg && cfg.rule === 'required'));
      const ctrl = opts.ctrl || makeFieldControl(cfg, curVal, opts);
      if (req) requiredChecks.push({ key, label: lbl, ctrl });
      return {
        ctrl,
        node: el('div', { class: 'field' }, fieldLabel(lbl, req), ctrl, opts.extraNode || null),
      };
    };

    const missingId = !s.has_idcard && !s.idcard_mask;
    const idClosed = isFieldClosed('idcard');
    const idInp = el('input', {
      class: 'input num',
      maxlength: 18,
      disabled: !missingId,
      placeholder: missingId ? '可选补录：18 位身份证号' : (s.idcard_mask || '已采集身份证'),
    });
    const idHint = el('div', { class: missingId ? 'idcard-hint is-err' : 'idcard-hint', 'aria-live': 'polite' },
      missingId ? '未采身份证：可在此补录 18 位身份证号' : `已采集：${s.idcard_mask || '—'}`
    );
    const canEditSex = missingId && !hasDorm;
    const sexSel = el('select', { class: 'select', disabled: !canEditSex, 'aria-label': '性别' },
      el('option', { value: '男', selected: s.sex === '男' }, '男'),
      el('option', { value: '女', selected: s.sex === '女' }, '女')
    );
    let sexTouched = false;
    sexSel.addEventListener('change', () => { sexTouched = true; });
    if (missingId) {
      idInp.addEventListener('input', () => {
        const v = idInp.value.trim();
        if (!v) {
          idHint.textContent = '未采身份证：可在此补录 18 位身份证号';
          idHint.className = 'idcard-hint is-err';
          return;
        }
        const h = idcardStatusHint(v);
        idHint.textContent = h.msg;
        idHint.className = h.tone === 'ok' ? 'idcard-hint is-ok' : (h.tone === 'danger' ? 'idcard-hint is-err' : 'idcard-hint');
        if (h.valid && h.gender && !sexTouched && canEditSex) sexSel.value = h.gender;
      });
    }
    const nm = el('input', { class: 'input', value: s.name });
    const ph = el('input', { class: 'input num', value: s.phone || '', placeholder: '11 位手机号' });
    const repNo = el('input', { class: 'input num', value: s.report_no || '', placeholder: '报到号' });
    const c2n = el('input', { class: 'input', value: s.contact2_name || '', placeholder: '第二联系人姓名' });

    const cTypeF = bindField('course_type', '课型', s.course_type || '', { placeholder: '课型' });
    const ethF = bindField('ethnicity', '民族', s.ethnicity || '', { placeholder: '民族' });
    const schF = bindField('school', '学校', s.school || '', { placeholder: '学校' });
    const srcClsF = bindField('source_class', '班级（生源学校）', s.source_class || '', { placeholder: '如 23级护理1班' });
    const origMajF = bindField('orig_major', '原专业', s.orig_major || '', { placeholder: '原专业' });
    const grdF = bindField('grade', '年级', s.grade || '', { placeholder: '年级' });
    const majF = bindField('major', '报考专业', s.major || '', { placeholder: '报考专业' });
    const recDirF = bindField('recruit_director', '招生主管', s.recruit_director || '', { placeholder: '招生主管姓名' });
    const c2pF = bindField('contact2_phone', '第二联系人电话', s.contact2_phone || '', { placeholder: '第二联系人电话', className: 'input num' });
    const lodgingF = bindField('lodging', '是否住宿', s.lodging || '', {
      placeholder: '请选择住宿 / 走读',
      defaultOpts: DEFAULT_LODGING_OPTS,
      extraNode: hasDorm ? el('div', { class: 'muted-sm' }, '该生当前已分配宿舍，若需改走读请先办理退宿') : null,
    });
    const roomTypeF = bindField('room_type', '意向房型', s.room_type || '', {
      placeholder: '请选择意向房型',
      defaultOpts: DEFAULT_ROOM_TYPES,
    });
    const lodgingFeeInp = canSeeFeeEdit ? el('input', {
      class: 'input num', type: 'number', min: 0, step: '0.01',
      value: s.lodging_fee_target != null && Number(s.lodging_fee_target) > 0 ? String(s.lodging_fee_target) : '',
      placeholder: '住宿费应收金额（元）',
    }) : null;
    const faceDepF = canSeeFeeEdit ? bindField('face_deposit', '面授定金（元）', s.face_deposit != null && Number(s.face_deposit) > 0 ? String(s.face_deposit) : '', {
      type: 'number', placeholder: '0', className: 'input num',
    }) : null;
    const faceAuditF = canSeeFeeEdit ? bindField('face_audit', '面授审查', s.face_audit || '', {
      placeholder: '请选择审查状态', defaultOpts: DEFAULT_FACE_AUDIT_OPTS,
    }) : null;

    const hlth = el('input', { class: 'input', value: s.health_status || '', placeholder: '如良好 / 过敏史 / 慢性病' });
    const healthChips = el('div', { class: 'row gap-1 mt-1', style: 'flex-wrap:wrap' },
      ...HEALTH_OPTIONS.map(opt => el('button', {
        type: 'button', class: 'qp-btn',
        onclick: () => { hlth.value = opt; },
      }, opt))
    );
    const hlthF = bindField('health_status', '健康状况', s.health_status || '', { ctrl: hlth, extraNode: healthChips });
    const reqsF = bindField('requests', '学生诉求', s.requests || '', { placeholder: '学生诉求' });
    const signupInp = el('input', { class: 'input num', type: 'datetime-local', step: '1', value: toDtLocal(s.signup_at || '') });
    const signupF = bindField('signup_at', '报名时间', s.signup_at || '', { ctrl: signupInp });
    const arrivedInp = el('input', { class: 'input num', type: 'datetime-local', step: '1', value: toDtLocal(s.arrived_at || s.checkin_at || '') });
    const cp = classCombo(s.campus || '', campuses, '选已有校区或输入新校区');
    const cl = classCombo(s.class_name || '', classes, '选已有班级或输入新班级');
    const rcs = parseReceipts(s);
    const rcDep = el('input', { type: 'checkbox', checked: rcs.deposit_receipt });
    const rcDorm = el('input', { type: 'checkbox', checked: rcs.dorm_receipt });
    const rcSign = el('input', { type: 'checkbox', checked: rcs.signed });
    const rcPromiseNo = el('input', {
      type: 'text',
      class: 'input input-sm num',
      style: 'width:160px',
      maxlength: 40,
      value: rcs.promise_no || '',
      placeholder: '纸质承诺书编号',
      'aria-label': '纸质承诺书编号',
      oninput: () => { if (rcPromiseNo.value.trim()) rcSign.checked = true; },
    });

    const customEntries = getCustomActiveFields().map(f => {
      const ctrl = makeFieldControl(f, curExtra[f.key] || '', {
        placeholder: f.field_type === 'select' ? `请选择${f.label}` : `请输入${f.label}`,
      });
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

    openDialog({
      title: `编辑学生：${s.name}`,
      size: 'lg',
      content: el('div', { class: 'stack-sm' },
        pairRow(
          !idClosed ? el('div', { class: 'field' }, fieldLabel('身份证号', missingId && isFieldRequired('idcard')), idInp, idHint) : null,
          el('div', { class: 'field' }, fieldLabel(canEditSex ? '性别（未采身份证且未分宿可改）' : '性别', true), sexSel)
        ),
        pairRow(
          el('div', { class: 'field' }, fieldLabel('姓名', true), nm),
          !isFieldClosed('phone') ? el('div', { class: 'field' }, fieldLabel('手机号', isFieldRequired('phone')), ph) : null
        ),
        pairRow(
          el('div', { class: 'field' }, el('label', {}, '报到号'), repNo),
          cTypeF && cTypeF.node
        ),
        pairRow(ethF && ethF.node, schF && schF.node),
        pairRow(srcClsF && srcClsF.node, origMajF && origMajF.node),
        pairRow(grdF && grdF.node, majF && majF.node),
        pairRow(recDirF && recDirF.node, lodgingF && lodgingF.node),
        pairRow(
          roomTypeF && roomTypeF.node,
          lodgingFeeInp ? el('div', { class: 'field' }, el('label', {}, '住宿费应收（元）'), lodgingFeeInp) : null
        ),
        canSeeFeeEdit ? pairRow(faceDepF && faceDepF.node, faceAuditF && faceAuditF.node) : null,
        pairRow(
          el('div', { class: 'field' }, el('label', {}, '第二联系人姓名'), c2n),
          c2pF && c2pF.node
        ),
        el('div', { class: 'grid-2', style: 'gap:10px' },
          el('div', { class: 'field' }, el('label', {}, '校区'), cp),
          el('div', { class: 'field' }, el('label', {}, '班级'), cl)
        ),
        hlthF && hlthF.node,
        reqsF && reqsF.node,
        pairRow(
          signupF && signupF.node,
          el('div', { class: 'field' }, el('label', {}, '到校时间'), arrivedInp)
        ),
        customEntries.length ? el('div', { class: 'grid-2', style: 'gap:10px' }, ...customEntries.map(x => x.node)) : null,
        el('div', { class: 'receipt-check-bar' },
          el('strong', { class: 'muted-sm' }, '凭证与承诺书：'),
          el('label', { class: 'check-label' }, rcSign, '已签承诺书'),
          rcPromiseNo,
          el('label', { class: 'check-label' }, rcDep, '押金票据'),
          el('label', { class: 'check-label' }, rcDorm, '住宿票据')
        )
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '保存修改', variant: 'primary',
          onClick: async ({ event }) => {
            if (!nm.value.trim()) { toast('请填写学生姓名', 'warn'); nm.focus(); return false; }
            if (!isFieldClosed('phone') && isFieldRequired('phone') && !ph.value.trim()) {
              toast('请填写手机号', 'warn'); ph.focus(); return false;
            }
            for (const chk of requiredChecks) {
              if (!String(chk.ctrl.value || '').trim()) {
                toast(`请填写必填项：${chk.label}`, 'warn');
                chk.ctrl.focus();
                return false;
              }
            }
            const nextExtra = { ...curExtra };
            for (const item of customEntries) {
              const v = String(item.ctrl.value || '').trim();
              if (v) nextExtra[item.field.key] = v;
              else delete nextExtra[item.field.key];
            }
            const payload = {
              id: s.id,
              name: nm.value.trim(),
              phone: isFieldClosed('phone') ? (s.phone || '') : ph.value.trim(),
              report_no: repNo.value.trim(),
              course_type: cTypeF ? cTypeF.ctrl.value.trim() : (s.course_type || ''),
              ethnicity: ethF ? ethF.ctrl.value.trim() : (s.ethnicity || ''),
              school: schF ? schF.ctrl.value.trim() : (s.school || ''),
              source_class: srcClsF ? srcClsF.ctrl.value.trim() : (s.source_class || ''),
              orig_major: origMajF ? origMajF.ctrl.value.trim() : (s.orig_major || ''),
              grade: grdF ? grdF.ctrl.value.trim() : (s.grade || ''),
              recruit_director: recDirF ? recDirF.ctrl.value.trim() : (s.recruit_director || ''),
              receipts: {
                deposit_receipt: rcDep.checked,
                dorm_receipt: rcDorm.checked,
                signed: rcSign.checked,
                promise_no: rcPromiseNo.value.trim(),
              },
              contact2_name: c2n.value.trim(),
              contact2_phone: c2pF ? c2pF.ctrl.value.trim() : (s.contact2_phone || ''),
              major: majF ? majF.ctrl.value.trim() : (s.major || ''),
              lodging: lodgingF ? lodgingF.ctrl.value.trim() : (s.lodging || ''),
              room_type: roomTypeF ? roomTypeF.ctrl.value.trim() : (s.room_type || ''),
              health_status: hlthF ? hlthF.ctrl.value.trim() : (s.health_status || ''),
              requests: reqsF ? reqsF.ctrl.value.trim() : (s.requests || ''),
              signup_at: signupF ? fromDtLocal(signupInp.value) : (s.signup_at || ''),
              arrived_at: fromDtLocal(arrivedInp.value),
              campus: cp.input.value.trim(),
              class_name: cl.input.value.trim(),
              extra: nextExtra,
            };
            if (lodgingFeeInp) {
              payload.lodging_fee_target = lodgingFeeInp.value.trim() === '' ? 0 : (Number(lodgingFeeInp.value) || 0);
            }
            if (faceDepF) {
              payload.face_deposit = faceDepF.ctrl.value.trim() === '' ? 0 : (Number(faceDepF.ctrl.value) || 0);
            }
            if (faceAuditF) {
              payload.face_audit = faceAuditF.ctrl.value.trim();
            }
            if (!idClosed && missingId && idInp.value.trim()) payload.idcard = idInp.value.trim().toUpperCase();
            if (canEditSex) payload.sex = sexSel.value;
            const r = await runAction(event && event.currentTarget, () => api('/api/student/edit', payload), { okMsg: '学生资料已更新' });
            if (r === undefined) return false;
            invalidateMetaCache('classes');
            invalidateMetaCache('campuses');
            load();
            if (opts.onChanged) opts.onChanged();
          },
        },
      ],
    });
  }

  async function load() {
    const my = ++seq;
    updateNav();
    let j, presets = [], knownCampuses = [], bookList = null, fieldsResp = null;
    try {
      [j, presets, knownCampuses, bookList, fieldsResp] = await Promise.all([
        api('/api/student/detail', { id: curId }),
        has('fee.record') ? getFeePresets().catch(() => []) : Promise.resolve([]),
        getCampuses().catch(() => []),
        has('book.give') ? api('/api/book/list', { student_id: curId }, undefined, { silent: true }).catch(() => null) : Promise.resolve(null),
        api('/api/student-fields', undefined, 'GET', { silent: true }).catch(() => null),
      ]);
    } catch (e) {
      if (my !== seq) return;
      dlg.update({ title: '加载失败', body: el('div', { class: 'text-danger' }, e.message) });
      return;
    }
    if (my !== seq || !dlg.open) return;
    if (fieldsResp) {
      studentFields = extractFields(fieldsResp);
      if (state.me) state.me.student_fields = studentFields;
    } else if (!studentFields.length && state.me && Array.isArray(state.me.student_fields)) {
      studentFields = extractFields(state.me.student_fields);
    }
    const s = j.student;
    const extraObj = parseExtra(s);
    recordRecentStudent(s);

    const canSeeFee = has(['fee.record', 'fee.edit', 'fee.override', 'deposit.refund', 'depart.process', 'report.view']);
    const tabs = [
      { value: 'overview', label: '概览' },
      ...(canSeeFee ? [{ value: 'fees', label: `缴费${j.fee_ok ? ' ✓' : ''}` }] : []),
      { value: 'dorm', label: '宿舍' },
      { value: 'gear', label: '物资/发书' },
      { value: 'att', label: '考勤/请假' },
      ...(j.scores !== undefined ? [{ value: 'scores', label: `成绩(${j.scores.length})` }] : []),
      ...(j.audit !== undefined ? [{ value: 'audit', label: '轨迹' }] : []),
    ];
    if (!tabs.some(t => t.value === activeTab)) activeTab = 'overview';

    const contentWrap = el('div', { class: 'stack' });

    function renderTab() {
      if (activeTab === 'overview') {
        const paidSum = (j.fees || []).filter(f => f.paid === 1).reduce((a, b) => a + (Number(b.amount) || 0), 0);
        const ledN = (j.supplies || []).filter(x => x.status === '已领').length;
        const bookN = (j.books || []).reduce((a, b) => a + (b.count || 0), 0);
        const canDel = has('student.delete') && s.status === '已导入' && !j.fees.length && !j.dorm && !j.supplies.length && !j.books.length && !j.att.length && !j.leaves.length;

        contentWrap.replaceChildren(...[
          el('div', { class: 'row', style: 'align-items:flex-start;gap:16px' },
            j.has_photo
              ? el('img', { class: 'photo-box', src: photoUrl(s.id, j.photo_at), alt: `${s.name}照片` })
              : el('div', { class: 'photo-empty' }, icon('user', 24), el('span', {}, '无照片')),
            el('div', { class: 'stack-sm', style: 'flex:1;min-width:200px' },
              el('div', { class: 'grid-2', style: 'gap:8px' },
                !isFieldClosed('idcard') ? el('div', {}, el('div', { class: 'muted' }, '身份证号'), s.has_idcard === false || !s.idcard_mask ? pill('未采身份证', 'warn') : el('div', { class: 'num' }, s.idcard_mask)) : null,
                !isFieldClosed('phone') ? el('div', {}, el('div', { class: 'muted' }, '手机号'), s.phone ? el('a', { href: `tel:${s.phone}`, class: 'link-btn num' }, s.phone) : el('span', { class: 'muted' }, '未填')) : null,
                el('div', {}, el('div', { class: 'muted' }, '报到号 / 课型'), el('div', { class: 'num' }, `${s.report_no || '—'} · ${s.course_type || '—'}`)),
                el('div', {}, el('div', { class: 'muted' }, '民族 / 学校 / 年级'), el('div', {}, `${s.ethnicity || '—'} · ${s.school || '—'} · ${s.grade || '—'}`)),
                !isFieldClosed('source_class') ? el('div', {}, el('div', { class: 'muted' }, '班级（生源学校）'), el('div', {}, s.source_class || '—')) : null,
                !isFieldClosed('orig_major') ? el('div', {}, el('div', { class: 'muted' }, '原专业'), el('div', {}, s.orig_major || '—')) : null,
                !isFieldClosed('major') ? el('div', {}, el('div', { class: 'muted' }, '报考专业'), el('div', {}, s.major || '—')) : null,
                !isFieldClosed('recruit_director') ? el('div', {}, el('div', { class: 'muted' }, '招生主管'), el('div', {}, s.recruit_director || '—')) : null,
                !isFieldClosed('lodging') ? el('div', {}, el('div', { class: 'muted' }, '是否住宿'),
                  s.lodging === '走读'
                    ? el('span', { class: 'badge-walkin' }, '走读')
                    : (s.lodging ? pill(s.lodging, 'info') : el('div', {}, '—'))
                ) : null,
                !isFieldClosed('room_type') ? el('div', {}, el('div', { class: 'muted' }, '意向房型'),
                  s.room_type ? el('span', { class: 'room-type-pill' }, s.room_type) : el('div', {}, '—')
                ) : null,
                canSeeFee && (!isFieldClosed('face_deposit') || !isFieldClosed('face_audit')) ? el('div', {},
                  el('div', { class: 'muted' }, '面授定金 / 审查'),
                  el('div', { class: 'row gap-1', style: 'flex-wrap:wrap;align-items:center' },
                    el('span', { class: 'num' }, Number(s.face_deposit) > 0 ? fmtMoney(s.face_deposit) : '—'),
                    s.face_audit ? pill(s.face_audit, s.face_audit.includes('已交') ? 'ok' : 'warn') : null
                  )
                ) : null,
                canSeeFee && Number(s.lodging_fee_target) > 0 ? el('div', {},
                  el('div', { class: 'muted' }, '住宿费应收标准'),
                  el('div', { class: 'num' }, fmtMoney(s.lodging_fee_target))
                ) : null,
                el('div', {}, el('div', { class: 'muted' }, '第二联系人'), el('div', {}, s.contact2_name || s.contact2_phone ? `${s.contact2_name || '—'}${s.contact2_phone ? `（${s.contact2_phone}）` : ''}` : '—')),
                el('div', {}, el('div', { class: 'muted' }, '性别 / 校区 / 班级'), el('div', {}, `${s.sex} · ${s.campus || '未分校区'} · ${s.class_name || '未分班'}`)),
                el('div', {}, el('div', { class: 'muted' }, '当前宿舍'), el('div', {}, j.dorm ? `${j.dorm.campus ? j.dorm.campus + ' · ' : ''}${j.dorm.building} ${j.dorm.floor}层 ${j.dorm.room}${bedSuffix(j.dorm)}` : (s.lodging === '走读' ? '走读免分宿' : '未分配'))),
                el('div', {}, el('div', { class: 'muted' }, '教室座位'),
                  el('div', { class: 'row gap-1', style: 'flex-wrap:wrap;align-items:center' },
                    el('span', {}, j.seat && j.seat.seat_no ? `${j.seat.classroom_name || ''} · ${j.seat.seat_no}号座` : (s.seat_no ? `${s.classroom_name || ''} · ${s.seat_no}号座` : '未排座')),
                    has(['classroom.view', 'classroom.assign', 'classroom.manage']) ? btn('排座', {
                      size: 'sm', variant: 'ghost', iconName: 'grid',
                      onClick: () => {
                        const cid = (j.seat && j.seat.classroom_id) || s.classroom_id || '';
                        dlg.close();
                        navigate('#classrooms', { ...(cid ? { cid } : {}), sid: s.id });
                      },
                    }) : null
                  )
                ),
                (() => {
                  const wc = (j.water_card && j.water_card.card_no)
                    ? j.water_card
                    : (s.water_card_no ? { id: s.water_card_id, card_no: s.water_card_no, status: 'issued' } : null);
                  const canWc = has(['watercard.issue', 'watercard.manage']);
                  return el('div', {},
                    el('div', { class: 'muted' }, '校园卡号'),
                    el('div', { class: 'row gap-1', style: 'flex-wrap:wrap;align-items:center' },
                      wc ? el('span', { class: 'wc-badge is-issued num' }, wc.card_no) : el('span', { class: 'muted' }, '未绑定'),
                      canWc ? btn(wc ? '退卡回库' : '刷卡绑定', {
                        size: 'sm', variant: 'ghost', iconName: 'radio',
                        onClick: () => openWaterCardDialog(s, wc),
                      }) : null
                    )
                  );
                })(),
                !isFieldClosed('health_status') ? el('div', {}, el('div', { class: 'muted' }, '健康状况'), el('div', {}, s.health_status || '—')) : null,
                !isFieldClosed('requests') ? el('div', {}, el('div', { class: 'muted' }, '学生诉求'), el('div', {}, s.requests || '—')) : null,
                !isFieldClosed('signup_at') ? el('div', {}, el('div', { class: 'muted' }, '报名时间'), el('div', { class: 'num' }, fmtDT(s.signup_at) || '—')) : null,
                el('div', {}, el('div', { class: 'muted' }, '到校时间'), el('div', { class: 'num' }, fmtDT(s.arrived_at || s.checkin_at) || '未到校')),
                el('div', {}, el('div', { class: 'muted' }, '报到 / 录入经办'), el('div', {}, s.checkin_at ? (s.checkin_by_name || s.created_by_name || '—') : `${s.created_by_name || '—'}（导入）`)),
                ...getCustomActiveFields().map(f => el('div', {},
                  el('div', { class: 'muted' }, f.label),
                  el('div', {}, extraObj[f.key] ? String(extraObj[f.key]) : '—')
                )),
                (() => {
                  const rcs = parseReceipts(s);
                  return el('div', {},
                    el('div', { class: 'muted' }, '凭证与签到'),
                    el('div', { class: 'row gap-1 mt-1', style: 'flex-wrap:wrap' },
                      pill(rcs.signed ? (rcs.promise_no ? `承诺书✓ (${rcs.promise_no})` : '承诺书已签✓') : '承诺书未签', rcs.signed ? 'ok' : 'neutral'),
                      pill(rcs.deposit_receipt ? '押金票据✓' : '押金票据未领', rcs.deposit_receipt ? 'ok' : 'neutral'),
                      pill(rcs.dorm_receipt ? '住宿票据✓' : '住宿票据未领', rcs.dorm_receipt ? 'ok' : 'neutral')
                    )
                  );
                })()
              )
            )
          ),
          (s.status === '已导入' || s.followup_status || (Array.isArray(j.followups) && j.followups.length > 0)) ? (() => {
            const fuLogs = Array.isArray(j.followups) ? j.followups : [];
            const expStr = [s.expected_arrival_date, s.expected_arrival_note].filter(Boolean).join(' ');
            return el('div', { class: 'followup-card stack-sm' },
              el('div', { class: 'row-between gap-2', style: 'flex-wrap:wrap;align-items:center' },
                el('div', { class: 'row gap-2', style: 'align-items:center;flex-wrap:wrap' },
                  icon('phone', 15),
                  el('strong', { style: 'font-size:var(--text-sm)' }, '未报到联系跟进'),
                  followupPill(s.followup_status),
                  expStr ? el('span', { class: 'num fs-xs', style: 'font-weight:600' }, `预计报到：${expStr}`) : null
                ),
                canRecordFollowup() ? btn(s.followup_status ? '更新跟进' : '联系登记', {
                  size: 'sm', variant: 'outline', iconName: 'phone',
                  onClick: () => openFollowupDialog(s, {
                    history: fuLogs,
                    onSaved: () => { load(); if (opts.onChanged) opts.onChanged(); },
                  }),
                }) : null
              ),
              s.noshow_reason ? el('div', { class: 'fs-sm' }, '原因说明：', s.noshow_reason) : null,
              fuLogs.length ? el('div', { class: 'muted-sm fs-xs num' }, `最近联系：${fmtDT(fuLogs[0].at).slice(5, 16)} · ${fuLogs[0].by_name || fuLogs[0].by || ''}（共 ${fuLogs.length} 条记录）`) : null
            );
          })() : null,
          el('div', { class: 'grid-kpi' },
            canSeeFee ? el('div', { class: 'kpi' },
              el('div', { class: 'kpi-label' }, '实缴合计'),
              el('div', { class: 'kpi-val', style: 'font-size:1.25rem' }, fmtMoney(paidSum)),
              el('div', { class: 'kpi-sub' }, j.fee_ok
                ? (s.lodging === '走读' ? '学费已交清（走读免宿）' : '核心必缴（学费/住宿费）已齐')
                : ((Array.isArray(j.arrears_tags) && j.arrears_tags.length) ? j.arrears_tags.join(' · ') : '必缴未齐'))
            ) : null,
            el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '已领物资'), el('div', { class: 'kpi-val', style: 'font-size:1.25rem' }, `${ledN} 项`)),
            el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '已发教材'), el('div', { class: 'kpi-val', style: 'font-size:1.25rem' }, `${bookN} 本`)),
            el('div', { class: 'kpi' }, el('div', { class: 'kpi-label' }, '考勤 / 请假'), el('div', { class: 'kpi-val', style: 'font-size:1.25rem' }, `${j.att.length} / ${j.leaves.length}`))
          ),
          el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' },
            has('student.edit') && ['已导入', '报到中'].includes(s.status) ? btn('去一站式报到', {
              size: 'sm', iconName: 'scan-line',
              onClick: () => { dlg.close(); navigate('#checkin', { sid: s.id }); },
            }) : null,
            has('fee.record') ? btn('登记缴费', { size: 'sm', variant: 'outline', iconName: 'wallet', onClick: () => { activeTab = 'fees'; seg.setValue('fees'); renderTab(); } }) : null,
            has('dorm.assign') && !['离校办理中', '已离校'].includes(s.status) ? btn(j.dorm ? '查看/调宿' : '分配宿舍', {
              size: 'sm', variant: 'outline', iconName: 'bed-double',
              onClick: () => { activeTab = 'dorm'; seg.setValue('dorm'); renderTab(); },
            }) : null,
            has('depart.process') && ['在训', '请假中', '离校办理中'].includes(s.status) ? btn('离校办理', {
              size: 'sm', variant: 'outline', iconName: 'door-open',
              onClick: () => { dlg.close(); navigate('#departure', { sid: s.id }); },
            }) : null,
            btn('打印入住回执', { size: 'sm', variant: 'outline', iconName: 'printer', onClick: () => printReceipt(j) }),
            has(['student.view', 'sms.send']) ? btn('预览/发报到短信', { size: 'sm', variant: 'outline', iconName: 'copy', onClick: () => openSmsDialog(s) }) : null,
            canDel ? btn('删除误录学生', {
              size: 'sm', variant: 'destructive-outline', iconName: 'trash',
              onClick: async (e) => {
                const target = e && e.currentTarget;
                const ok = await askConfirm('删除误录学生？', `将永久删除「${s.name}」（仅限无任何流水的已导入学生）。`, { danger: true, ok: '确认删除' });
                if (!ok) return;
                await runAction(target, () => api('/api/student/delete', { id: s.id }), {
                  okMsg: '已删除',
                  onDone: () => {
                    dlg.close();
                    if (opts.onChanged) opts.onChanged();
                  },
                });
              },
            }) : null
          ),
          j.departure && j.departure.done ? (() => {
            const dp = j.departure;
            const deductSum = (Number(dp.deduct_key) || 0) + (Number(dp.deduct_damage) || 0) + (Number(dp.deduct_supply) || 0);
            const hasSign = Boolean(dp.has_sign || dp.sign_png);
            return el('div', { class: 'notice', 'data-tone': 'info' },
              el('div', { class: 'row gap-2', style: 'flex-wrap:wrap;align-items:center' },
                el('span', {},
                  `已办结离校（${fmtDT(dp.at)}）${dp.dorm_snapshot ? ` · 原宿 ${dp.dorm_snapshot}` : ''}：退押金 ${fmtMoney(dp.refund)}${deductSum > 0 ? `（扣款合计 ${fmtMoney(deductSum)}：钥匙${fmtMoney(dp.deduct_key)}/设施${fmtMoney(dp.deduct_damage)}/物资${fmtMoney(dp.deduct_supply)}）` : ''}${dp.refund_note ? ' · ' + dp.refund_note : ''} · 经办：${opText(dp)}`
                ),
                pill(hasSign ? '已电子签字' : '未签字', hasSign ? 'ok' : 'neutral')
              )
            );
          })() : null,
        ].filter(Boolean));
      } else if (activeTab === 'fees') {
        const editor = mountFeeEditor({
          student: s, fees: j.fees, fee_ok: j.fee_ok, dorm: j.dorm, presets, compact: true,
          onSaved: () => { load(); if (opts.onChanged) opts.onChanged(); },
          onAssigned: () => { load(); if (opts.onChanged) opts.onChanged(); },
        });
        const logRows = j.fee_log || [];
        contentWrap.replaceChildren(
          editor,
          el('hr', { class: 'divider', style: 'margin:6px 0' }),
          el('h3', { class: 'panel-title' }, `财务流水（${logRows.length} 条）`),
          logRows.length ? el('div', { class: 'table-wrap' }, el('table', { class: 'tbl' },
            el('thead', {}, el('tr', {}, el('th', {}, '时间'), el('th', {}, '项目'), el('th', {}, '动作'), el('th', {}, '金额'), el('th', {}, '经办人'))),
            el('tbody', {}, logRows.map(l => el('tr', {},
              el('td', { class: 'num muted nowrap' }, fmtDT(l.at).slice(5)),
              el('td', {}, l.item),
              el('td', {}, l.action),
              el('td', { class: 'num' }, fmtMoney(l.amount)),
              el('td', { class: 'muted nowrap' }, opText(l))
            )))
          )) : el('p', { class: 'muted' }, '暂无财务流水记录')
        );
      } else if (activeTab === 'dorm') {
        const hist = j.dorm_history || [];
        const canDorm = has('dorm.assign') && !['离校办理中', '已离校'].includes(s.status);
        const missingCampus = !String(s.campus || '').trim() && knownCampuses.length > 0;
        contentWrap.replaceChildren(...[
          missingCampus && !j.dorm ? el('div', { class: 'notice', 'data-tone': 'warn' },
            '该生尚未分配校区，请先点右上角「编辑」选择所属校区后再分宿舍。'
          ) : null,
          el('div', { class: 'row-between' },
            j.dorm
              ? el('div', {}, el('strong', { style: 'font-size:1.1rem' }, `${j.dorm.campus ? j.dorm.campus + ' · ' : ''}${j.dorm.building} ${j.dorm.floor}层 ${j.dorm.room}${bedSuffix(j.dorm)}`), el('div', { class: 'muted num' }, `入住时间 ${fmtDT(j.dorm.at)} · 经办 ${opText(j.dorm)}`))
              : el('div', { class: 'muted' }, '当前尚未分配宿舍'),
            canDorm ? el('div', { class: 'row', style: 'gap:6px' },
              !j.dorm ? btn('同班优先秒分', {
                size: 'sm', iconName: 'sparkles', disabled: missingCampus,
                onClick: (e) => runAction(e.currentTarget, () => api('/api/dorm/quick-assign', { student_id: s.id, strategy: 'class' }), {
                  onDone: (r) => {
                    sfx('ok');
                    toast(`已分配至 ${r.dorm.building} ${r.dorm.room}`, 'ok');
                    load();
                    if (opts.onChanged) opts.onChanged();
                  },
                }),
              }) : btn('办理退床', {
                size: 'sm', variant: 'destructive-outline',
                onClick: async (e) => {
                  const target = e && e.currentTarget;
                  const ok = await askConfirm('确认退床？', `将 ${s.name} 移出 ${j.dorm.building} ${j.dorm.room}（保留历史记录）。`, { danger: true, ok: '确认退床' });
                  if (!ok) return;
                  await runAction(target, () => api('/api/dorm/unassign', { student_id: s.id }), {
                    okMsg: '已退床',
                    onDone: () => {
                      load();
                      if (opts.onChanged) opts.onChanged();
                    },
                  });
                },
              }),
              btn('去房态图选择', { size: 'sm', variant: 'outline', onClick: () => { dlg.close(); navigate('#dorm', { assign: s.id, campus: s.campus || '' }); } })
            ) : null
          ),
          el('h3', { class: 'panel-title' }, `住宿 / 调宿历史（${hist.length} 条）`),
          hist.length ? el('div', { class: 'timeline' }, ...hist.map(h => el('div', { class: 'tl-item' },
            el('span', { class: 'tl-dot', style: h.active ? '' : 'background:var(--muted-foreground)' }),
            el('div', { style: 'flex:1' },
              el('div', { class: 'row-between' },
                el('strong', {}, h.building ? `${h.campus ? h.campus + ' · ' : ''}${h.building} ${h.floor}层 ${h.room}${bedSuffix(h)}` : `宿舍#${h.dorm_id}（已删）`),
                pill(h.active ? '当前在住' : '历史记录', h.active ? 'ok' : 'neutral')
              ),
              el('div', { class: 'muted num' }, `${fmtDT(h.at)} · 经办：${opText(h)}`)
            )
          ))) : el('p', { class: 'muted' }, '暂无分宿历史'),
        ].filter(Boolean));
      } else if (activeTab === 'gear') {
        const canSup = has('supply.record');
        const canBook = has('book.give');
        const stuCampus = String(s.campus || '').trim();
        const isOtherCampus = (rc) => rc !== undefined && String(rc || '').trim() !== stuCampus;
        const bookCat = (bookList && Array.isArray(bookList.catalog)) ? bookList.catalog : [];
        const bookCounts = new Map(((bookList && bookList.records) || j.books || []).map(x => [x.book_id, Number(x.count) || 0]));
        const allBooksGot = bookCat.length > 0 && bookCat.every(bk => (bookCounts.get(bk.id) || 0) >= 1);
        contentWrap.replaceChildren(
          el('div', { class: 'muted-sm' }, `当前显示「${stuCampus || '未分校区'}」的物资与教材目录（跨校区历史记录将标出原校区便于纠偏）`),
          el('div', { class: 'row-between' },
            el('h3', { class: 'panel-title' }, '物资领取'),
            canSup ? btn('全套一键已领', {
              size: 'sm', variant: 'outline', iconName: 'check-check',
              onClick: (e) => runAction(e.currentTarget, () => api('/api/supply/batch-set', { student_ids: [s.id], all_items: true, status: '已领' }), {
                okMsg: (r) => `已更新 ${r.updated} 项物资`,
                onDone: () => {
                  load();
                  if (opts.onChanged) opts.onChanged();
                },
              }),
            }) : null
          ),
          j.supplies.length ? el('div', { class: 'table-wrap' }, el('table', { class: 'tbl' },
            el('thead', {}, el('tr', {},
              el('th', {}, '物资'), el('th', {}, '状态'), el('th', {}, '备注'), el('th', {}, '经办人'),
              canSup ? el('th', {}, '操作') : null
            )),
            el('tbody', {}, j.supplies.map(x => el('tr', {},
              el('td', {},
                el('span', {}, x.name),
                isOtherCampus(x.campus) ? el('span', { style: 'margin-left:6px' }, pill(x.campus || '未归属', 'warn')) : null,
                x.archived ? el('span', { class: 'muted' }, '（归档）') : null,
                x.stock !== undefined ? el('span', { class: 'muted fs-xs num', style: 'margin-left:6px' }, `库存 ${x.stock}${x.unit || ''}`) : null
              ),
              el('td', {}, pill(x.status, x.status === '已领' || x.status === '已还' ? 'ok' : (x.status === '缺' ? 'danger' : 'neutral'))),
              el('td', { class: 'muted' }, x.note || '—'),
              el('td', { class: 'muted nowrap' }, opText(x)),
              canSup ? el('td', { class: 'nowrap' }, btn('修正', {
                size: 'sm', variant: 'outline', iconName: 'rotate-ccw',
                onClick: () => openSupplyFixDialog({
                  studentId: s.id,
                  studentName: s.name,
                  item: x,
                  campus: x.campus !== undefined ? x.campus : stuCampus,
                  currentStatus: x.status,
                  currentNote: x.note || '',
                  onSaved: () => { load(); if (opts.onChanged) opts.onChanged(); },
                }),
              })) : null
            )))
          )) : el('p', { class: 'muted' }, '暂无物资记录'),
          el('hr', { class: 'divider', style: 'margin:4px 0' }),
          el('div', { class: 'row-between' },
            el('h3', { class: 'panel-title' }, '教材发书'),
            canBook ? btn(allBooksGot ? '已领齐' : '全套各发 1 本', {
              size: 'sm', variant: 'outline', iconName: allBooksGot ? 'check' : 'plus',
              disabled: allBooksGot,
              onClick: (e) => runAction(e.currentTarget, () => api('/api/book/batch-give', { student_ids: [s.id], all_books: true, delta: 1 }), {
                okMsg: (r) => {
                  const upd = Number(r.updated) || 0;
                  const skip = Number(r.skipped) || 0;
                  if (upd === 0 && skip > 0) return `全部书目均已领过（跳过 ${skip} 本）`;
                  return `已发 ${upd} 本${skip ? `，跳过已领 ${skip} 本` : ''}`;
                },
                onDone: () => {
                  load();
                  if (opts.onChanged) opts.onChanged();
                },
              }),
            }) : null
          ),
          j.books.length ? el('div', { class: 'table-wrap' }, el('table', { class: 'tbl' },
            el('thead', {}, el('tr', {},
              el('th', {}, '教材'), el('th', {}, '已发本数'), el('th', {}, '最近发放'), el('th', {}, '经办人'),
              canBook ? el('th', {}, '操作') : null
            )),
            el('tbody', {}, j.books.map(b => el('tr', {},
              el('td', {},
                el('span', {}, b.name),
                isOtherCampus(b.campus) ? el('span', { style: 'margin-left:6px' }, pill(b.campus || '未归属', 'warn')) : null,
                b.stock !== undefined ? el('span', { class: 'muted fs-xs num', style: 'margin-left:6px' }, `库存 ${b.stock}${b.unit || ''}`) : null
              ),
              el('td', { class: 'num' }, pill(`${b.count} 本`, b.count > 0 ? 'ok' : 'neutral')),
              el('td', { class: 'num muted nowrap' }, fmtDT(b.at).slice(5)),
              el('td', { class: 'muted nowrap' }, opText(b)),
              canBook ? el('td', { class: 'nowrap' }, btn('修正', {
                size: 'sm', variant: 'outline', iconName: 'rotate-ccw',
                onClick: () => openBookFixDialog({
                  studentId: s.id,
                  studentName: s.name,
                  book: b,
                  campus: b.campus !== undefined ? b.campus : stuCampus,
                  currentCount: b.count,
                  onSaved: () => { load(); if (opts.onChanged) opts.onChanged(); },
                }),
              })) : null
            )))
          )) : el('p', { class: 'muted' }, '暂无发书记录')
        );
      } else if (activeTab === 'att') {
        contentWrap.replaceChildren(
          el('h3', { class: 'panel-title' }, `请假记录（${j.leaves.length} 条）`),
          j.leaves.length ? el('div', { class: 'table-wrap' }, el('table', { class: 'tbl' },
            el('thead', {}, el('tr', {}, el('th', {}, '起止日期'), el('th', {}, '事由'), el('th', {}, '状态'), el('th', {}, '经办人'))),
            el('tbody', {}, j.leaves.map(l => el('tr', {},
              el('td', { class: 'num nowrap' }, `${l.from_d} ~ ${l.to_d}`),
              el('td', {}, l.reason || '—'),
              el('td', {}, pill(l.status === 'open' ? '未销假' : '已销假', l.status === 'open' ? 'warn' : 'ok')),
              el('td', { class: 'muted nowrap' }, opText(l))
            )))
          )) : el('p', { class: 'muted' }, '暂无请假记录'),
          el('h3', { class: 'panel-title' }, `近期打卡（最近 ${j.att.length} 条）`),
          j.att.length ? el('div', { class: 'table-wrap' }, el('table', { class: 'tbl' },
            el('thead', {}, el('tr', {}, el('th', {}, '日期'), el('th', {}, '时间'), el('th', {}, '方式'), el('th', {}, '备注'), el('th', {}, '经办人'))),
            el('tbody', {}, j.att.map(a => el('tr', {},
              el('td', { class: 'num' }, a.date),
              el('td', { class: 'num' }, fmtTime(a.at)),
              el('td', {}, pill(a.manual ? '补卡' : '刷卡', a.manual ? 'warn' : 'ok')),
              el('td', { class: 'muted' }, a.note || '—'),
              el('td', { class: 'muted nowrap' }, opText(a))
            )))
          )) : el('p', { class: 'muted' }, '暂无打卡记录')
        );
      } else if (activeTab === 'scores') {
        const sc = j.scores || [];
        contentWrap.replaceChildren(
          sc.length ? el('div', { class: 'table-wrap' }, el('table', { class: 'tbl' },
            el('thead', {}, el('tr', {}, el('th', {}, '考试'), el('th', {}, '科目'), el('th', {}, '分数'), el('th', {}, '经办人'))),
            el('tbody', {}, sc.map(x => el('tr', {},
              el('td', {}, x.exam), el('td', {}, x.subject), el('td', { class: 'num' }, el('strong', {}, String(x.value))), el('td', { class: 'muted nowrap' }, opText(x))
            )))
          )) : el('p', { class: 'muted' }, '暂无成绩记录')
        );
      } else if (activeTab === 'audit') {
        const aud = j.audit || [];
        contentWrap.replaceChildren(
          aud.length ? el('div', { class: 'timeline' }, ...aud.map(a => el('div', { class: 'tl-item' },
            el('span', { class: 'tl-dot' }),
            el('div', { style: 'flex:1' },
              el('div', { class: 'row-between' }, el('strong', {}, formatAuditAction(a.action)), el('span', { class: 'muted num' }, fmtDT(a.at))),
              el('div', { class: 'muted' }, `${a.user_name || a.user} · ${formatAuditDetail(a.action, a.detail)}`)
            )
          ))) : el('p', { class: 'muted' }, '暂无关联操作轨迹')
        );
      }
    }

    const seg = segControl(tabs, activeTab, (v) => { activeTab = v; renderTab(); });
    renderTab();

    dlg.update({
      title: s.name,
      subtitle: `${s.sex} · ${s.campus ? s.campus + ' · ' : ''}${s.class_name || '未分班'} · ${s.has_idcard === false || !s.idcard_mask ? '未采身份证' : s.idcard_mask}${listIds.length > 1 ? ` · 第 ${listIds.indexOf(curId) + 1}/${listIds.length} 位` : ''}`,
      badges: [
        pill(s.status, statusTone(s.status)),
        ...(s.lodging === '走读' ? [el('span', { class: 'badge-walkin' }, '走读')] : []),
        ...(canSeeFee ? [pill(j.fee_ok ? '必缴已齐' : '缴费未齐', j.fee_ok ? 'ok' : 'warn')] : []),
      ],
      actions: [
        has('student.edit') ? btn('编辑', { size: 'sm', variant: 'outline', iconName: 'pencil', onClick: () => openEditModal(s, Boolean(j.dorm)) }) : null,
      ],
      body: [seg, contentWrap],
      resetScroll: false,
    });
  }

  await load();
  return dlg;
}
