// 一站式报到接待大厅：全局刷卡监听 + 5 步按权限流水线向导 + 一键队列胶囊 + 实时列表
import {
  api, state, has, fmtDT, statusTone, photoUrl, bumpPhoto,
  getClasses, getCampuses, getCampusItems, getFeePresets, invalidateMetaCache,
  getHashParams, setHashParams, onDataChange,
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
    placeholder: '刷身份证（支持「姓名 18位」）、或搜姓名 / 手机 / 班级 / 宿舍 / 经办人…',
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

  /* ---- 新生建档卡 ---- */
  function openNewStudentCard(idcard, sex, prefillName = '') {
    releaseCamOnly();
    photoB64 = null;
    if (!has('student.edit')) {
      sfx('warn');
      toast('系统无此学生，且当前账号无建档权限', 'warn');
      return;
    }
    const idHint = idcardStatusHint(idcard);
    const displaySex = idHint.gender || sex;
    const nm = el('input', { class: 'input', value: prefillName || '', placeholder: '真实姓名（必填）' });
    const ph = el('input', { class: 'input num', placeholder: '11 位手机号（必填）' });
    const cp = classCombo('', cachedCampuses, '选已有校区或输入新校区');
    const cl = classCombo('', cachedClasses, '选已有班级或输入新班级');
    const camArea = el('div');

    const submit = btn('确认建档并进入下一步', {
      iconName: 'check',
      onClick: () => runAction(submit, async () => {
        try {
          return await api('/api/checkin/confirm', {
            idcard,
            name: nm.value.trim(),
            phone: ph.value.trim(),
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
    [nm, ph, cp.input, cl.input].forEach(x => x.addEventListener('keydown', onEnter));

    const card = el('section', { class: 'panel stack' },
      el('div', { class: 'panel-head', style: 'margin-bottom:0' },
        el('div', {},
          el('h2', { class: 'panel-title' }, '新学生现场建档'),
          el('p', { class: 'panel-sub num' }, `身份证 · ${displaySex} · ${idcard.slice(0, 4)}**********${idcard.slice(14)}${prefillName ? ` · 已自动识别姓名「${prefillName}」` : ''}`),
          idHint.msg ? el('div', { class: idHint.tone === 'ok' ? 'idcard-hint is-ok' : 'idcard-hint is-err' }, idHint.msg) : null
        ),
        btn('取消', { size: 'sm', variant: 'ghost', iconName: 'x', onClick: () => closeWorkbench(true) })
      ),
      el('div', { class: 'grid-2' },
        el('div', { class: 'field' }, el('label', {}, '真实姓名'), nm),
        el('div', { class: 'field' }, el('label', {}, '手机号（二次确认）'), ph),
        el('div', { class: 'field' }, el('label', {}, '校区'), cp),
        el('div', { class: 'field' }, el('label', {}, '班级'), cl)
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

    const steps = [
      { key: 'info', label: '核对/拍照', done: () => !!detail.student.checkin_at },
      ...(has('fee.record') ? [{ key: 'fees', label: '极速缴费', done: () => !!detail.fee_ok }] : []),
      ...(has('dorm.assign') ? [{ key: 'dorm', label: '秒分宿舍', done: () => !!detail.dorm }] : []),
      ...(has('supply.record') ? [{ key: 'supplies', label: '领物资', done: () => (detail.supplies || []).some(x => x.status === '已领') }] : []),
      ...(has('book.give') ? [{ key: 'books', label: '发教材', done: () => (detail.books || []).some(x => x.count > 0) }] : []),
    ];
    let curStep = steps.some(x => x.key === startStep) ? startStep : steps[0].key;
    const stepBar = el('div', { class: 'stepper' });
    const stepBody = el('div');
    const headBadges = el('div', { class: 'row', style: 'gap:6px' });

    function refreshHeadBadges() {
      headBadges.replaceChildren(
        pill(detail.student.status, statusTone(detail.student.status)),
        pill(detail.fee_ok ? '必缴已齐' : '缴费未齐', detail.fee_ok ? 'ok' : 'warn'),
        detail.dorm ? pill(`${detail.dorm.building} ${detail.dorm.room}`, 'info') : pill('未分宿', 'neutral')
      );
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
        const nm = el('input', { class: 'input', value: stu.name, disabled: !canConfirm });
        const ph = el('input', { class: 'input num', value: stu.phone || '', placeholder: '11 位手机号', disabled: !canConfirm });
        const cp = classCombo(stu.campus || '', cachedCampuses, '选已有校区或输入新校区');
        const cl = classCombo(stu.class_name || '', cachedClasses, '选已有班级或输入新班级');
        cp.input.disabled = !canConfirm;
        cl.input.disabled = !canConfirm;
        const camArea = el('div');
        const canUndo = has('student.edit') && stu.status === '报到中' && !detail.fees.length && !detail.dorm && !detail.supplies.length && !detail.books.length && !detail.att.length && !detail.leaves.length;

        const confirmBtn = canConfirm ? btn(stu.status === '已导入' ? '确认报到并下一步' : '保存核对并下一步', {
          iconName: 'check',
          onClick: () => runAction(confirmBtn, async () => {
            try {
              return await api('/api/checkin/confirm', {
                student_id: stu.id,
                name: nm.value.trim(),
                phone: ph.value.trim(),
                campus: cp.input.value.trim(),
                class_name: cl.input.value.trim(),
                photo_b64: photoB64,
              });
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
          [nm, ph, cp.input, cl.input].forEach(x => x.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') { e.preventDefault(); confirmBtn.click(); }
          }));
        }

        stepBody.replaceChildren(el('div', { class: 'stack' },
          !canConfirm ? el('div', { class: 'notice', 'data-tone': 'info' }, `该生当前状态为「${stu.status}」，可直接切换上方步骤查看或办理缴费/宿舍/物资/发书。`) : null,
          el('div', { class: 'grid-2' },
            el('div', { class: 'field' }, el('label', {}, '姓名'), nm),
            el('div', { class: 'field' }, el('label', {}, '手机号（二次确认）'), ph),
            el('div', { class: 'field' }, el('label', {}, '校区'), cp),
            el('div', { class: 'field' }, el('label', {}, '班级'), cl)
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
          setTimeout(() => ph.focus(), 20);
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
      } else if (key === 'dorm' || key === 'supplies' || key === 'books') {
        const campusItems = await getCampusItems().catch(() => []);
        if (campusItems.length > 0 && !String(stu.campus || '').trim()) {
          const stepLabel = key === 'dorm' ? '分宿舍' : (key === 'supplies' ? '领物资' : '发教材');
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
          stepBody.replaceChildren(skeletonRows(2));
          let dj;
          const dormQs = stu.campus ? `?campus=${encodeURIComponent(stu.campus)}` : '?campus=__none__';
          try { dj = await api('/api/dorms' + dormQs, undefined, 'GET', { silent: true }); }
          catch (e) { stepBody.replaceChildren(el('div', { class: 'text-danger' }, e.message)); return; }
          const stuCampus = String(stu.campus || '').trim();
          const avail = (dj.dorms || []).filter(d => !d.bad && d.sex === stu.sex && d.used < d.beds && String(d.campus || '').trim() === stuCampus);
          const sel = el('select', { class: 'select', 'aria-label': '选择同性空床宿舍' },
            avail.length
              ? avail.map(d => el('option', { value: d.id }, `${d.campus ? d.campus + ' · ' : ''}${d.building} ${d.floor}层 ${d.room}（${d.sex} ${d.used}/${d.beds}）`))
              : el('option', { value: '' }, `「${stuCampus || '未分校区'}」暂无空的「${stu.sex}」宿舍床位`)
          );
          const quickAssign = (btnEl, strategy) => runAction(btnEl, async () => {
            try {
              return await api('/api/dorm/quick-assign', { student_id: stu.id, strategy });
            } catch (e) {
              sfx('err');
              throw e;
            }
          }, {
            onDone: async (r) => {
              if (!r) return;
              sfx('ok');
              toast(`已分配：${r.dorm.building} ${r.dorm.floor}层 ${r.dorm.room}`, 'ok');
              await refreshDetail();
              loadQueueCounts();
              loadList(false, true);
              advanceOrFinish();
            },
          });
          stepBody.replaceChildren(el('div', { class: 'stack' },
            stuCampus ? el('div', { class: 'muted-sm' }, `仅显示「${stuCampus}」的同性别空床宿舍`) : null,
            !detail.fee_ok ? el('div', { class: 'notice' }, '提示：该生必缴四项费用尚未齐备。自动分配会跳过未缴齐学生；如确需现场安排，可手动指定宿舍。') : null,
            detail.dorm
              ? el('div', { class: 'row-between', style: 'padding:12px 14px;background:var(--tone-ok-bg);border:1px solid var(--tone-ok-bd);border-radius:var(--radius)' },
                  el('div', {},
                    el('strong', { style: 'font-size:1.1rem' }, `已入住：${detail.dorm.campus ? detail.dorm.campus + ' · ' : ''}${detail.dorm.building} ${detail.dorm.floor}层 ${detail.dorm.room}`),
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
              : el('div', { class: 'stack-sm' },
                  el('div', { class: 'row gap-2' },
                    btn('同班优先一键秒分', { iconName: 'sparkles', disabled: !avail.length, onClick: (e) => quickAssign(e.currentTarget, 'class') }),
                    btn('顺序紧凑一键秒分', { variant: 'outline', disabled: !avail.length, onClick: (e) => quickAssign(e.currentTarget, 'compact') })
                  ),
                  el('div', { class: 'row gap-2' },
                    sel,
                    btn('分配到选定宿舍', {
                      variant: 'outline', disabled: !avail.length,
                      onClick: (e) => runAction(e.currentTarget, async () => {
                        try {
                          return await api('/api/dorm/assign', { student_id: stu.id, dorm_id: Number(sel.value) });
                        } catch (err) {
                          sfx('err');
                          throw err;
                        }
                      }, {
                        onDone: async (r) => {
                          if (!r) return;
                          sfx('ok');
                          toast('宿舍已分配', 'ok');
                          await refreshDetail();
                          loadQueueCounts();
                          loadList(false, true);
                          advanceOrFinish();
                        },
                      }),
                    })
                  )
                ),
            el('div', { class: 'row-between' },
              btn('上一步', { size: 'sm', variant: 'outline', iconName: 'arrow-left', onClick: () => switchStep(steps[steps.findIndex(x => x.key === 'dorm') - 1].key) }),
              nextStepKey() ? btn('下一步', { size: 'sm', variant: 'outline', iconName: 'arrow-right', onClick: () => switchStep(nextStepKey()) }) : null
            )
          ));
        } else if (key === 'supplies') {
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
            el('div', { class: 'row-between' },
              el('span', { class: 'muted' }, `仅显示「${stu.campus || '未分校区'}」物资，点击分段按钮切换状态后保存`),
              cat.length ? btn('全套一键标记已领', {
                size: 'sm', variant: 'outline', iconName: 'check-check',
                onClick: (e) => runAction(e.currentTarget, () => api('/api/supply/batch-set', { student_ids: [stu.id], all_items: true, status: '已领' }), {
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
                  onClick: (e) => runAction(e.currentTarget, () => api('/api/supply/batch-set', { student_id: stu.id, items: items.map(x => x.get()) }), {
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
        } else if (key === 'books') {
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
              onClick: (e) => runAction(e.currentTarget, () => api('/api/book/batch-give', { student_ids: [stu.id], all_books: true, delta: 1 }), {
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
              const give = (btnEl, delta) => runAction(btnEl, () => api('/api/book/give', { student_id: stu.id, book_id: bk.id, delta }), {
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
                btn('完成并接待下一位', { iconName: 'check', onClick: () => { toast(`${stu.name} 接待完成`, 'ok'); closeWorkbench(true); } })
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
      stepBar,
      stepBody
    );
    workbench.hidden = false;
    workbench.replaceChildren(card);
    pageEnter(card);
    await switchStep(curStep);
  }

  async function lookupScan(parsed, fromScan = true) {
    releaseCamOnly();
    photoB64 = null;
    try {
      const j = await api('/api/checkin/lookup', { idcard: parsed.idcard });
      if (!j.found) {
        [cachedClasses, cachedCampuses] = await Promise.all([
          getClasses().catch(() => cachedClasses),
          getCampuses().catch(() => cachedCampuses),
        ]);
        openNewStudentCard(j.idcard, j.sex, parsed.name || '');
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
            el('td', { class: 'muted nowrap' }, s.dorm_label || '未分配'),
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
          el('div', { class: 'm-card-kv' }, el('span', { class: 'm-card-k' }, '缴费 / 宿舍'), el('span', {}, `${s.fee_ok ? '已齐' : `${s.req_paid || 0}/4`} · ${s.dorm_label || '未分'}`))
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
    if (e.altKey && activeWizard && e.key >= '1' && e.key <= '5') {
      e.preventDefault();
      activeWizard.switchByIndex(Number(e.key) - 1);
    } else if (e.key === 'Escape' && !workbench.hidden && !document.querySelector('dialog[open]') && !document.querySelector('.drawer-host.on')) {
      closeWorkbench(true);
    }
  };
  document.addEventListener('keydown', onKeyHandler);

  m.append(
    pageHeader('报到接待大厅', '1 屏 5 步走完「建档拍照 → 缴费 → 秒分宿 → 领物资 → 发教材」，按账号权限自动裁剪', [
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
          el('div', {}, el('h2', { class: 'panel-title' }, '报到接待列表'), el('p', { class: 'panel-sub' }, '支持 Alt+1~5 切换步骤，支持「姓名 18位身份证」格式直接刷卡')),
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
