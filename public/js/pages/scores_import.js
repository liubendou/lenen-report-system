// 成绩管理（多科目宽表导入 + 统计条 + 总分视图 + 手动补录）与可视化 3 步学生导入向导
import { api, state, has, downloadFile, downloadCsvRows, readFileB64, getClasses, getCampuses, getHashParams, navigate, onDataChange } from '../api.js';
import { el, btn, pill, pageHeader, emptyState, pickStudent, openDialog, toast, fillSelect, opText, matchKw, segControl, classCombo, runAction } from '../ui.js';
import { createDataTable, densityButton } from '../table.js';
import { celebrate, sfx } from '../fx.js';
import { openLodgingStandardsDialog, parseLodgingStandardsFE } from '../lodging_standards.js';

function excelCol(idx) {
  let s = '', n = idx + 1;
  while (n > 0) { s = String.fromCharCode(65 + (n - 1) % 26) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

function bindDropzone(zone, fileInput, onFile) {
  ['dragenter', 'dragover'].forEach(ev => zone.addEventListener(ev, (e) => { e.preventDefault(); zone.classList.add('drag'); }));
  ['dragleave', 'drop'].forEach(ev => zone.addEventListener(ev, (e) => { e.preventDefault(); zone.classList.remove('drag'); }));
  zone.addEventListener('drop', (e) => {
    const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) onFile(f);
  });
  fileInput.addEventListener('change', () => { if (fileInput.files[0]) onFile(fileInput.files[0]); });
}

function previewTable(headers, sampleRows) {
  return el('div', { class: 'table-wrap', style: 'max-height:220px' }, el('table', { class: 'tbl' },
    el('thead', {}, el('tr', {}, ...headers.map((h, i) => el('th', { class: 'nowrap' }, `${excelCol(i)} · ${h || '(空)'}`)))),
    el('tbody', {}, sampleRows.slice(0, 6).map(r => el('tr', {}, ...headers.map((_, i) => el('td', { class: 'num muted nowrap' }, r[i] ?? '')))))
  ));
}

function colSelect(headers, autoIdx, allowNone = false) {
  return el('select', { class: 'select select-sm' },
    allowNone ? el('option', { value: '-1', selected: autoIdx < 0 }, '（不导入此列）') : el('option', { value: '-1', selected: autoIdx < 0 }, '请选择列…'),
    ...headers.map((h, i) => el('option', { value: String(i), selected: i === autoIdx }, `${excelCol(i)} 列 · ${h || '(空表头)'}`))
  );
}

/* ---- 学生批量导入：可视化 3 步向导（支持整体批量 / 单班锁定双模式 + 无身份证预建档） ---- */
export async function importStudents(m) {
  const hp = getHashParams();
  const lockedCampusInit = hp.get('campus') || '';
  const lockedClassInit = hp.get('class_name') || '';
  let singleClassMode = hp.get('lock') === '1' && Boolean(lockedClassInit);
  let curStep = 1;

  const modeBanner = el('div');
  const stepBar = el('div', { class: 'stepper' });
  const stage = el('section', { class: 'panel stack' });
  let chosen = null; // { name, size, b64, preview }

  function renderModeBanner() {
    if (!singleClassMode) {
      modeBanner.replaceChildren();
      return;
    }
    modeBanner.replaceChildren(el('div', { class: 'notice', 'data-tone': 'info' },
      el('div', { class: 'row-between', style: 'gap:10px;flex-wrap:wrap' },
        el('strong', {}, `当前正在向「${lockedCampusInit ? lockedCampusInit + ' · ' : ''}${lockedClassInit}」直接导入学员，Excel 无需填班级/校区列`),
        btn('切换为整体批量导入', {
          size: 'sm', variant: 'outline',
          onClick: () => {
            singleClassMode = false;
            renderModeBanner();
            if (curStep === 2 && chosen) showStep2();
          },
        })
      )
    ));
  }

  function renderStep(n) {
    curStep = n;
    stepBar.replaceChildren(
      ...['上传表格文件', '列映射与预校验', '导入结果'].map((t, i) =>
        el('div', { class: `step-btn ${i + 1 === n ? 'is-active' : (i + 1 < n ? 'is-done' : '')}` },
          el('span', { class: 'step-num' }, i + 1 < n ? '✓' : String(i + 1)),
          el('span', {}, t)
        )
      )
    );
  }

  function showStep1() {
    renderStep(1);
    const fi = el('input', { type: 'file', accept: '.xlsx,.csv,.txt', class: 'sr-only', hidden: true, tabindex: -1, 'aria-hidden': 'true' });
    const label = el('span', { class: 'muted' }, '将 .xlsx / .csv / .txt 拖到此处，或点击选择（自动识别表头与 GBK 编码）');
    const zone = el('div', { class: 'dropzone' }, label, el('div', { class: 'row' }, fi, btn('选择文件', { iconName: 'upload', onClick: () => fi.click() })));
    bindDropzone(zone, fi, async (f) => {
      label.textContent = `正在解析 ${f.name}…`;
      try {
        const b64 = await readFileB64(f);
        const preview = await api('/api/students/import/preview', { filename: f.name, b64 });
        chosen = { name: f.name, size: f.size, b64, preview };
        showStep2();
      } catch (e) {
        label.textContent = '解析失败：' + e.message;
        toast(e.message, 'err');
      }
    });
    stage.replaceChildren(
      zone,
      el('div', { class: 'notice', 'data-tone': 'info' },
        el('div', { class: 'stack-sm', style: 'gap:4px' },
          el('strong', {}, 'v5.0 采集分离与报到号生成说明'),
          el('div', { class: 'muted-sm' }, '① 前半段导入信息（本页）：姓名、课型、性别、民族、学校、班级（生源学校）、原专业、年级、报考专业、招生主管、本人/家长电话、学费、报名时间、面授定金、是否住宿、房型、住宿费金额、面授审查、班级及已启用的自定义导入字段；'),
          el('div', { class: 'muted-sm' }, '② 后半段报到现场采集（报到台）：身份证号、拍照、健康状况、校园卡、其它说明；报到号由系统在学员到校确认报到时自动生成（班级已设编号按「班级编号+序号+姓氏」如 01001张，未设编号按「年份+序号+姓氏」如 2026001张），Excel 无需填写！')
        )
      ),
      el('p', { class: 'field-hint', style: 'margin:0' }, '支持双行合并表头（如「住宿费 → 房型 / 金额」、「联系方式 → 学生本人电话 / 家长电话」）；也可先点右上角下载新版仅导入模板。')
    );
  }

  async function showStep2() {
    renderStep(2);
    const { headers, sampleRows, totalRows, autoMap, mergedSubHeader, skippedBannerRows } = chosen.preview;
    const [knownClasses, knownCampuses, fieldResp] = await Promise.all([
      getClasses().catch(() => []),
      getCampuses().catch(() => []),
      api('/api/student-fields', undefined, 'GET', { silent: true }).catch(() => null),
    ]);
    const allFields = (fieldResp && (fieldResp.fields || fieldResp.items))
      || (state.me && state.me.student_fields)
      || [];
    const customImportFields = allFields.filter(f => !f.is_builtin && f.category === 'import' && f.rule !== 'closed');

    const sId = colSelect(headers, autoMap.idcard ?? -1, true);
    const sName = colSelect(headers, autoMap.name ?? -1, false);
    const sSex = colSelect(headers, autoMap.sex ?? -1, true);
    const sPhone = colSelect(headers, autoMap.phone ?? -1, true);
    const sCampus = colSelect(headers, autoMap.campus ?? -1, true);
    const sCls = colSelect(headers, autoMap.class_name ?? -1, true);
    const sReportNo = colSelect(headers, autoMap.report_no ?? -1, true);
    const sCourseType = colSelect(headers, autoMap.course_type ?? -1, true);
    const sEthnicity = colSelect(headers, autoMap.ethnicity ?? -1, true);
    const sSchool = colSelect(headers, autoMap.school ?? -1, true);
    const sSourceClass = colSelect(headers, autoMap.source_class ?? -1, true);
    const sOrigMajor = colSelect(headers, autoMap.orig_major ?? -1, true);
    const sGrade = colSelect(headers, autoMap.grade ?? -1, true);
    const sMajor = colSelect(headers, autoMap.major ?? -1, true);
    const sRecruitDirector = colSelect(headers, autoMap.recruit_director ?? -1, true);
    const sContact2Phone = colSelect(headers, autoMap.contact2_phone ?? -1, true);
    const sContact2Name = colSelect(headers, autoMap.contact2_name ?? -1, true);
    const sTuition = colSelect(headers, autoMap.tuition ?? -1, true);
    const sLodging = colSelect(headers, autoMap.lodging ?? -1, true);
    const sRoomType = colSelect(headers, autoMap.room_type ?? -1, true);
    const sStayDays = colSelect(headers, autoMap.stay_days ?? -1, true);
    const sLodgingFee = colSelect(headers, autoMap.lodging_fee_target ?? autoMap.lodging_fee ?? -1, true);
    const sFaceDeposit = colSelect(headers, autoMap.face_deposit ?? -1, true);
    const sFaceAudit = colSelect(headers, autoMap.face_audit ?? -1, true);
    const sHealth = colSelect(headers, autoMap.health_status ?? -1, true);
    const sSignupAt = colSelect(headers, autoMap.signup_at ?? -1, true);

    const customSelects = customImportFields.map(f => {
      const autoIdx = autoMap[f.key] !== undefined ? autoMap[f.key]
        : headers.findIndex(h => String(h || '').trim() === f.label);
      return { field: f, sel: colSelect(headers, autoIdx, true) };
    });

    const hasExtAuto = [
      autoMap.report_no, autoMap.course_type, autoMap.ethnicity, autoMap.school, autoMap.source_class, autoMap.orig_major,
      autoMap.grade, autoMap.major, autoMap.recruit_director, autoMap.contact2_phone, autoMap.contact2_name,
      autoMap.tuition, autoMap.lodging, autoMap.room_type, autoMap.lodging_fee_target,
      autoMap.face_deposit, autoMap.face_audit, autoMap.health_status, autoMap.signup_at,
      ...customSelects.map(x => Number(x.sel.value)),
    ].some(v => v !== undefined && Number(v) >= 0);
    const defCampus = classCombo(singleClassMode ? lockedCampusInit : '', knownCampuses, '可选：统一默认校区（表格未填时生效）', 'input input-sm');
    const defCls = classCombo(singleClassMode ? lockedClassInit : '', knownClasses, '可选：统一默认班级（表格未填时生效）', 'input input-sm');
    if (singleClassMode) {
      defCampus.input.disabled = true;
      defCls.input.disabled = true;
    }
    const dupSel = el('select', { class: 'select select-sm' },
      el('option', { value: 'skip' }, '重复身份证/姓名+手机：跳过并提示'),
      el('option', { value: 'update' }, '重复记录：更新手机、校区、班级与新字段')
    );
    const dryBox = el('div');

    const getMap = () => {
      const mp = {
        idcard: Number(sId.value),
        name: Number(sName.value),
        sex: Number(sSex.value),
        phone: Number(sPhone.value),
        campus: Number(sCampus.value),
        class_name: Number(sCls.value),
        report_no: Number(sReportNo.value),
        course_type: Number(sCourseType.value),
        ethnicity: Number(sEthnicity.value),
        school: Number(sSchool.value),
        source_class: Number(sSourceClass.value),
        orig_major: Number(sOrigMajor.value),
        grade: Number(sGrade.value),
        major: Number(sMajor.value),
        recruit_director: Number(sRecruitDirector.value),
        contact2_name: Number(sContact2Name.value),
        contact2_phone: Number(sContact2Phone.value),
        tuition: Number(sTuition.value),
        lodging: Number(sLodging.value),
        room_type: Number(sRoomType.value),
        stay_days: Number(sStayDays.value),
        lodging_fee_target: Number(sLodgingFee.value),
        face_deposit: Number(sFaceDeposit.value),
        face_audit: Number(sFaceAudit.value),
        health_status: Number(sHealth.value),
        signup_at: Number(sSignupAt.value),
      };
      for (const item of customSelects) {
        const idx = Number(item.sel.value);
        if (idx >= 0) mp[item.field.key] = idx;
      }
      return mp;
    };

    function renderImportErrorPanel(r, { dryRun }) {
      const errCnt = (r.errors || []).length;
      if (!errCnt) return null;
      return el('div', { class: 'stack-sm' },
        el('div', { class: 'notice', 'data-tone': 'danger' },
          el('div', { class: 'row-between', style: 'gap:10px;flex-wrap:wrap;align-items:center' },
            el('div', { class: 'stack-sm', style: 'gap:2px' },
              el('strong', {}, dryRun
                ? `发现 ${errCnt} 行错误，存在错误将不允许导入`
                : `导入已中止：发现 ${errCnt} 行错误，本次 0 人入库`
              ),
              el('span', { style: 'font-size:var(--text-sm)' }, '请根据下方提示修正表格（或下载错误行 CSV 核对）后重新上传导入。')
            ),
            btn('下载错误行 CSV（改完重导）', {
              size: 'sm', variant: 'outline', iconName: 'download',
              onClick: () => downloadCsvRows([r.errorHeaders || ['原行号', '错误原因'], ...(r.errorRows || r.errors.map(x => [x.row, x.msg]))], '学生导入错误行.csv'),
            })
          )
        ),
        el('div', { class: 'import-err-list' },
          ...r.errors.slice(0, 200).map(x => el('div', { class: 'text-danger', style: 'font-size:var(--text-sm)' }, `第 ${x.row} 行：${x.msg}`)),
          r.errors.length > 200 ? el('div', { class: 'muted-sm' }, `…共 ${r.errors.length} 条错误，请点击上方按钮下载完整错误行 CSV`) : null
        )
      );
    }

    async function run(dryRun, btnEl) {
      const mp = getMap();
      if (mp.name < 0 || (mp.idcard < 0 && mp.phone < 0)) {
        toast('请先指定「姓名」列，且「身份证号」或「手机号」至少映射一列', 'warn');
        return;
      }
      dryBox.replaceChildren(el('p', { class: 'muted' }, dryRun ? '正在预校验全部数据行…' : '正在校验并正式写入数据库…'));
      const payload = {
        filename: chosen.name, b64: chosen.b64, map: mp,
        default_campus: singleClassMode ? lockedCampusInit : defCampus.input.value.trim(),
        default_class: singleClassMode ? lockedClassInit : defCls.input.value.trim(),
        dup_mode: dupSel.value, dry_run: dryRun,
      };
      if (singleClassMode) payload.force_class = true;
      const r = await runAction(btnEl, () => api('/api/students/import', payload));
      if (r === undefined) {
        dryBox.replaceChildren(el('div', { class: 'text-danger' }, '操作失败，请重试'));
        return;
      }
      const errCnt = Array.isArray(r.errors) ? r.errors.length : 0;
      const isBlocked = Boolean(r.blocked || errCnt > 0);
      if (!dryRun && !isBlocked) {
        if (r.ok + (r.updated || 0) > 0) celebrate();
        showStep3(r);
        return;
      }
      if (!dryRun && isBlocked) {
        sfx('err');
        toast(r.msg || `发现 ${errCnt} 行错误，不允许导入（0 人入库），请修正后重试`, 'err');
      } else if (dryRun && errCnt > 0) {
        toast(`预校验发现 ${errCnt} 行错误，请修正后再正式导入`, 'warn');
      }
      const lodgingSummaryNodes = (Array.isArray(r.lodging_summary) && r.lodging_summary.length)
        ? el('div', { class: 'row gap-1', style: 'flex-wrap:wrap;margin-bottom:8px;align-items:center' },
            el('span', { class: 'muted-sm', style: 'font-weight:600' }, '住宿档位识别汇总：'),
            ...r.lodging_summary.map(x => pill(`${x.label} · ${x.count}人`, 'info'))
          )
        : null;
      const lodgingWarnList = Array.isArray(r.lodging_warnings) ? r.lodging_warnings : [];
      const lodgingWarnBox = lodgingWarnList.length
        ? el('div', { class: 'notice', 'data-tone': 'warn', style: 'margin-bottom:8px' },
            el('div', { class: 'stack-sm', style: 'gap:4px' },
              el('strong', {}, `⚠️ 发现 ${lodgingWarnList.length} 条房型/价格核对异常（建议先核对，避免分错宿舍）：`),
              ...lodgingWarnList.slice(0, 20).map(w => el('div', { style: 'font-size:var(--text-sm)' }, `第 ${w.row} 行（${w.name}）：${w.msg}`)),
              lodgingWarnList.length > 20 ? el('div', { class: 'muted-sm' }, `…其余 ${lodgingWarnList.length - 20} 条异常请核对表格或标准价目表`) : null
            )
          )
        : null;
      const validOk = r.valid_ok ?? r.ok ?? 0;
      const validUpd = r.valid_updated ?? r.updated ?? 0;
      dryBox.replaceChildren(...[
        el('div', { class: 'row', style: 'gap:8px;margin-bottom:8px;flex-wrap:wrap' },
          !dryRun && isBlocked
            ? pill('已中止导入 · 0 人入库', 'danger')
            : pill(`可新增 ${validOk} 人`, 'ok'),
          validUpd ? pill(`可更新 ${validUpd} 人`, 'info') : null,
          errCnt ? pill(`错误 ${errCnt} 行（禁止导入）`, 'danger') : pill('零错误 · 可正式导入', 'ok'),
          lodgingWarnList.length ? pill(`价型预警 ${lodgingWarnList.length} 条`, 'warn') : null
        ),
        renderImportErrorPanel(r, { dryRun }),
        lodgingSummaryNodes,
        lodgingWarnBox,
      ].filter(Boolean));
    }

    const stdList = parseLodgingStandardsFE(chosen.preview.lodgingStandards);
    const pricedStds = stdList.filter(x => x.price > 0);
    const stdSummaryBar = el('div', { class: 'notice', 'data-tone': pricedStds.length ? 'info' : 'warn' },
      el('div', { class: 'row-between', style: 'gap:10px;flex-wrap:wrap;align-items:center' },
        el('span', { style: 'font-size:var(--text-sm)' },
          pricedStds.length
            ? `已启用住宿价目自动校对：${pricedStds.map(x => `${x.room_type}${x.stay_days ? '·' + x.stay_days + '天' : ''} ¥${x.price}`).join(' ｜ ')}`
            : '尚未填写「6人间/8人间 × 32天/42天」标准价格，建议先配置标准价目表，导入时可自动按金额识别天数并拦截错价'
        ),
        has('dorm.manage') ? btn('配置房型价目标准', {
          size: 'sm', variant: 'outline',
          onClick: () => openLodgingStandardsDialog({
            standards: stdList,
            onSaved: (next) => {
              chosen.preview.lodgingStandards = next;
              showStep2();
            },
          }),
        }) : null
      )
    );

    const mergedNotice = (mergedSubHeader || Number(skippedBannerRows) > 0)
      ? el('div', { class: 'notice', 'data-tone': 'ok' },
          '已自动识别大标题行与双行合并表头（如「住宿费 → 房型 / 金额」、「学生本人电话 / 家长电话」），核对下方映射即可直接导入'
        )
      : null;

    stage.replaceChildren(...[
      el('div', { class: 'row-between' },
        el('div', {}, el('strong', {}, `${chosen.name}`), el('span', { class: 'muted num', style: 'margin-left:8px' }, `共 ${totalRows} 行 · ${headers.length} 列`)),
        btn('重选文件', { size: 'sm', variant: 'outline', onClick: showStep1 })
      ),
      mergedNotice,
      stdSummaryBar,
      el('div', { class: 'muted-sm' }, '身份证号或手机号至少映射一列；无身份证时需同时有姓名、性别和手机号（报到号将在报到时自动生成）'),
      el('div', { class: 'stack-sm' },
        el('div', { class: 'muted-sm', style: 'font-weight:600' }, '基础映射列'),
        el('div', { class: 'grid-3' },
          el('div', { class: 'field' }, el('label', {}, '姓名列（必填）'), sName),
          el('div', { class: 'field' }, el('label', {}, '性别列（无身份证时必填）'), sSex),
          el('div', { class: 'field' }, el('label', {}, '学生手机号列（与身份证至少选一）'), sPhone),
          el('div', { class: 'field' }, el('label', {}, '身份证号列（报到可补采）'), sId),
          el('div', { class: 'field' }, el('label', {}, '校区列（可选）'), sCampus),
          el('div', { class: 'field' }, el('label', {}, '班级列（可选）'), sCls),
          el('div', { class: 'field' }, el('label', {}, '重复处理策略'), dupSel)
        )
      ),
      el('details', { open: hasExtAuto ? true : undefined, style: 'border:1px solid var(--border);border-radius:var(--radius);padding:10px 12px' },
        el('summary', { class: 'muted-sm', style: 'cursor:pointer;font-weight:600' }, '住宿、缴费与学籍扩展列（学费 / 是否住宿 / 房型 / 住宿费金额 / 面授定金 / 面授审查 / 生源校班级 / 招生主管 / 原专业 / 院校 / 课型 / 自定义字段）'),
        el('div', { class: 'grid-3 mt-2' },
          el('div', { class: 'field' }, el('label', {}, '学费状态列（已交清/未交清）'), sTuition),
          el('div', { class: 'field' }, el('label', {}, '是否住宿列（住宿/走读）'), sLodging),
          el('div', { class: 'field' }, el('label', {}, '住宿费-房型列'), sRoomType),
          el('div', { class: 'field' }, el('label', {}, '住期天数列（可选，也可由金额自动识别）'), sStayDays),
          el('div', { class: 'field' }, el('label', {}, '住宿费-金额列'), sLodgingFee),
          el('div', { class: 'field' }, el('label', {}, '面授定金（元）列'), sFaceDeposit),
          el('div', { class: 'field' }, el('label', {}, '面授审查列'), sFaceAudit),
          el('div', { class: 'field' }, el('label', {}, '课型列'), sCourseType),
          el('div', { class: 'field' }, el('label', {}, '民族列'), sEthnicity),
          el('div', { class: 'field' }, el('label', {}, '在读/毕业学校列'), sSchool),
          el('div', { class: 'field' }, el('label', {}, '班级（生源学校）列'), sSourceClass),
          el('div', { class: 'field' }, el('label', {}, '原专业列'), sOrigMajor),
          el('div', { class: 'field' }, el('label', {}, '年级列'), sGrade),
          el('div', { class: 'field' }, el('label', {}, '报考专业列'), sMajor),
          el('div', { class: 'field' }, el('label', {}, '招生主管列'), sRecruitDirector),
          el('div', { class: 'field' }, el('label', {}, '家长电话/备用电话列'), sContact2Phone),
          el('div', { class: 'field' }, el('label', {}, '第二联系人姓名列'), sContact2Name),
          el('div', { class: 'field' }, el('label', {}, '报名时间列'), sSignupAt),
          el('div', { class: 'field' }, el('label', {}, '报到号列（留空报到时自动生成）'), sReportNo),
          el('div', { class: 'field' }, el('label', {}, '健康状况列（报到可采集）'), sHealth),
          ...customSelects.map(item => el('div', { class: 'field' },
            el('label', {}, `${item.field.label}${item.field.rule === 'required' ? '（必填）' : '（自定义）'}`),
            item.sel
          ))
        )
      ),
      el('div', { class: 'grid-2', style: 'gap:10px;padding:12px;border-radius:var(--radius);background:var(--muted)' },
        el('div', { class: 'field' }, el('label', {}, singleClassMode ? '单班模式已锁定校区' : '导入时统一分配校区（可选，导入后也可分）'), defCampus),
        el('div', { class: 'field' }, el('label', {}, singleClassMode ? '单班模式已锁定班级' : '导入时统一分配班级（可选，导入后也可分）'), defCls)
      ),
      el('div', {}, el('div', { class: 'muted', style: 'margin-bottom:6px' }, '前 6 行数据预览'), previewTable(headers, sampleRows)),
      el('div', { class: 'row', style: 'gap:8px' },
        btn('先预校验（不入库）', { variant: 'outline', iconName: 'shield-check', onClick: (ev) => run(true, ev.currentTarget) }),
        btn('确认正式导入', { iconName: 'check', onClick: (ev) => run(false, ev.currentTarget) })
      ),
      dryBox
    ].filter(Boolean));
  }

  async function showStep3(r) {
    renderStep(3);
    const ids = Array.isArray(r.importedIds) ? r.importedIds : [];
    const canAssign = has('student.edit') && ids.length > 0;
    let assignCard = null;
    if (canAssign) {
      const [knownClasses, knownCampuses] = await Promise.all([getClasses(true).catch(() => []), getCampuses(true).catch(() => [])]);
      const cp = classCombo('', knownCampuses, '选择已有校区或输入新校区（如 石家庄总校）');
      const cl = classCombo('', knownClasses, '选择已有班级或输入新班级（如 临床一班）');
      const statusMsg = el('span', { class: 'muted', style: 'font-size:var(--text-sm)' }, '');
      const applyBtn = btn(`一键分给本次导入的 ${ids.length} 人`, {
        iconName: 'building-2',
        onClick: async () => {
          const payload = { ids, skip_blocked: true };
          if (cp.input.value.trim()) payload.campus = cp.input.value.trim();
          if (cl.input.value.trim()) payload.class_name = cl.input.value.trim();
          if (!payload.campus && !payload.class_name) { toast('请至少填写目标校区或目标班级', 'warn'); return; }
          const res = await runAction(applyBtn, () => api('/api/students/batch-assign', payload), {
            okMsg: (rr) => {
              const sk = Array.isArray(rr.skipped) ? rr.skipped : [];
              if (rr.updated === 0 && sk.length > 0) return `未能分配：拦截 ${sk.length} 人（未交清学费不能分校区）`;
              return sk.length
                ? `已分配 ${rr.updated} 人；拦截 ${sk.length} 名未交学费或受限学员`
                : `已为 ${rr.updated} 名学生分配校区/班级`;
            },
          });
          if (res === undefined) return;
          const sk = Array.isArray(res.skipped) ? res.skipped : [];
          const skNames = sk.slice(0, 3).map(x => x.name).join('、');
          statusMsg.className = sk.length && res.updated === 0 ? 'text-danger' : 'muted';
          statusMsg.textContent = res.updated === 0 && sk.length > 0
            ? `已拦截 ${sk.length} 人（${skNames}${sk.length > 3 ? '等' : ''}）：未交清学费不能分配校区，请先前往财务缴费`
            : `已完成分配：${[payload.campus ? `校区「${payload.campus}」` : '', payload.class_name ? `班级「${payload.class_name}」` : ''].filter(Boolean).join(' · ')}（更新 ${res.updated} 人${sk.length ? `；跳过未交学费/受限 ${sk.length} 人：${skNames}${sk.length > 3 ? '等' : ''}` : ''}）`;
        },
      });
      assignCard = el('div', { class: 'stack-sm', style: 'padding:14px;border:1.5px solid var(--primary);border-radius:var(--radius);background:var(--accent)' },
        el('div', { class: 'row-between' },
          el('strong', {}, `下一步：给本次导入的 ${ids.length} 位学生分校区 / 分班级`),
          btn('去学生列表逐个勾选分组', { size: 'sm', variant: 'outline', iconName: 'users', onClick: () => navigate('#students', { campus: '__none__' }) })
        ),
        el('div', { class: 'grid-2', style: 'gap:10px' },
          el('div', { class: 'field' }, el('label', {}, '分配校区（留空则不改）'), cp),
          el('div', { class: 'field' }, el('label', {}, '分配班级（留空则不改）'), cl)
        ),
        el('div', { class: 'row', style: 'gap:10px' }, applyBtn, statusMsg)
      );
    }

    const step3Summary = (Array.isArray(r.lodging_summary) && r.lodging_summary.length)
      ? el('div', { class: 'row gap-1', style: 'flex-wrap:wrap;align-items:center' },
          el('span', { class: 'muted-sm', style: 'font-weight:600' }, '本次住宿档位归档：'),
          ...r.lodging_summary.map(x => pill(`${x.label} · ${x.count}人`, 'info'))
        )
      : null;
    const step3Warns = Array.isArray(r.lodging_warnings) && r.lodging_warnings.length
      ? el('div', { class: 'notice', 'data-tone': 'warn' },
          el('div', { class: 'stack-sm', style: 'gap:4px' },
            el('strong', {}, `⚠️ 有 ${r.lodging_warnings.length} 条记录房型与标准价格存在差异，建议分宿前复核：`),
            ...r.lodging_warnings.slice(0, 15).map(w => el('div', { style: 'font-size:var(--text-sm)' }, `第 ${w.row} 行（${w.name}）：${w.msg}`))
          )
        )
      : null;
    stage.replaceChildren(...[
      el('div', { class: 'row', style: 'gap:10px;flex-wrap:wrap' },
        pill(`成功新增 ${r.ok} 人`, 'ok'),
        r.updated ? pill(`已更新 ${r.updated} 人`, 'info') : null,
        r.errors.length ? pill(`跳过错误 ${r.errors.length} 行`, 'danger') : pill('全部导入成功', 'ok')
      ),
      step3Summary,
      step3Warns,
      assignCard,
      r.errors.length ? el('div', { class: 'stack-sm' },
        el('div', { class: 'row' },
          btn('下载错误行 CSV（改完重导）', {
            size: 'sm', variant: 'outline', iconName: 'download',
            onClick: () => downloadCsvRows([r.errorHeaders || ['行号', '原因'], ...(r.errorRows || r.errors.map(x => [x.row, x.msg]))], '学生导入错误行.csv'),
          })
        ),
        el('div', { class: 'import-err-list' },
          ...r.errors.slice(0, 200).map(x => el('div', { class: 'text-danger', style: 'font-size:var(--text-sm)' }, `第 ${x.row} 行：${x.msg}`)))
      ) : null,
      el('div', { class: 'row', style: 'gap:8px' },
        btn('继续导入下一份', { variant: 'outline', onClick: showStep1 }),
        btn('查看学生管理', { variant: 'ghost', onClick: () => navigate('#students') })
      ),
    ].filter(Boolean));
  }

  const tplBtn = el('a', { href: '/api/students/template', class: 'btn', 'data-variant': 'outline', style: 'text-decoration:none' }, '下载 Excel 模板');
  m.append(
    pageHeader('学生批量导入', '采集分离架构：先导学籍/缴费/住宿意向，报到现场再采身份证/健康/校园卡并自动生成报到号', tplBtn),
    modeBanner,
    stepBar,
    stage
  );
  renderModeBanner();
  showStep1();
}

/* ---- 成绩管理 ---- */
export async function scores(m) {
  const canImport = has('score.import');
  const canEdit = has('score.edit');
  const canExport = has('report.view') && has('report.export');

  let activeExam = '';
  let viewMode = 'detail'; // detail | total
  let allExams = [];
  let allRows = [];
  let allStats = [];

  const examSel = el('select', { class: 'select select-sm', 'aria-label': '选择考试' });
  const statStrip = el('div', { class: 'stat-strip' });
  const tblHost = el('div');
  const kwInput = el('input', { type: 'search', class: 'input input-sm filter-kw', placeholder: '搜索姓名、班级、科目或经办人…' });
  const subSel = el('select', { class: 'select select-sm' }, el('option', { value: '' }, '全部科目'));
  const clsSel = el('select', { class: 'select select-sm' }, el('option', { value: '' }, '全部班级'));
  const minInp = el('input', { type: 'number', class: 'input input-sm filter-num num', placeholder: '最低分' });
  const maxInp = el('input', { type: 'number', class: 'input input-sm filter-num num', placeholder: '最高分' });
  const countMeta = el('span', { class: 'filter-meta num' }, '');

  // 顶层缓存明细表与总分排名表实例，避免筛选/搜索时重建表格丢失排序和每页条数
  const detailDt = createDataTable({
    rowId: r => `${r.student_id}-${r.subject}`,
    columns: [
      { key: 'class_name', label: '班级', sortable: true, render: r => r.class_name || '未分班' },
      { key: 'name', label: '姓名', sortable: true, render: r => el('button', { type: 'button', class: 'link-btn', onclick: () => state.openStudentDrawer && state.openStudentDrawer(r.student_id, { tab: 'scores' }) }, r.name) },
      { key: 'subject', label: '科目', sortable: true },
      { key: 'value', label: '分数', sortable: true, align: 'right', class: 'num', render: r => el('strong', {}, String(r.value)) },
      { key: 'by_name', label: '经办人', class: 'muted nowrap', render: r => opText(r) },
      ...(canEdit ? [{
        key: 'edit', label: '修改',
        render: r => {
          const inp = el('input', { type: 'number', min: '0', max: '1000', step: '0.5', value: String(r.value), class: 'input input-sm num', style: 'width:84px' });
          return el('div', { class: 'row', style: 'gap:4px' }, inp, btn('保存', {
            size: 'sm', variant: 'outline',
            onClick: async (ev) => {
              const rawVal = inp.value.trim();
              if (rawVal === '') { toast('请输入有效分数（不能留空）', 'warn'); return; }
              const res = await runAction(ev.currentTarget, () => api('/api/score/edit', { student_id: r.student_id, exam: r.exam, subject: r.subject, value: Number(rawVal) }), { okMsg: '已保存' });
              if (res !== undefined) loadScores(activeExam, true);
            },
          }));
        },
      }] : []),
    ],
  });
  let totalDt = null;
  let totalSubsKey = '';

  function openManualAdd() {
    let stu = null;
    const echo = el('strong', {}, '未选择');
    const exInp = el('input', { class: 'input', value: activeExam, placeholder: '考试名（如 摸底考）' });
    const sbInp = el('input', { class: 'input', placeholder: '科目（如 英语）' });
    const vlInp = el('input', { type: 'number', step: '0.5', min: '0', max: '1000', class: 'input num', placeholder: '分数' });
    openDialog({
      title: '单人补录 / 修改成绩',
      content: el('div', { class: 'stack-sm' },
        pickStudent('搜索学生…', s => { stu = s; echo.textContent = `${s.name}（${s.class_name || '未分班'}）`; }),
        el('div', { class: 'muted' }, '已选：', echo),
        el('div', { class: 'grid-3' },
          el('div', { class: 'field' }, el('label', {}, '考试名'), exInp),
          el('div', { class: 'field' }, el('label', {}, '科目'), sbInp),
          el('div', { class: 'field' }, el('label', {}, '分数'), vlInp)
        )
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '保存成绩', variant: 'primary',
          onClick: async ({ event }) => {
            if (!stu) { toast('请先选择学生', 'warn'); return false; }
            const res = await runAction(event && event.currentTarget, () => api('/api/score/edit', { student_id: stu.id, exam: exInp.value.trim(), subject: sbInp.value.trim(), value: vlInp.value === '' ? '' : Number(vlInp.value) }), { okMsg: '成绩已保存' });
            if (res === undefined) return false;
            loadScores(exInp.value.trim());
          },
        },
      ],
    });
  }

  function openImportDialog() {
    const body = el('div', { class: 'stack' });
    let chosen = null;
    const renderPick = () => {
      const fi = el('input', { type: 'file', accept: '.xlsx,.csv,.txt', class: 'sr-only', hidden: true, tabindex: -1, 'aria-hidden': 'true' });
      const lb = el('span', { class: 'muted' }, '拖入阅卷机导出的 .xlsx / .csv 成绩单（支持多科目宽表一次导入）');
      const zone = el('div', { class: 'dropzone' }, lb, el('div', { class: 'row' }, fi, btn('选择文件', { iconName: 'upload', onClick: () => fi.click() })));
      bindDropzone(zone, fi, async (f) => {
        lb.textContent = `解析 ${f.name}…`;
        try {
          const b64 = await readFileB64(f);
          const preview = await api('/api/scores/import/preview', { filename: f.name, b64 });
          chosen = { name: f.name, b64, preview };
          renderMap();
        } catch (e) { lb.textContent = e.message; toast(e.message, 'err'); }
      });
      body.replaceChildren(zone);
    };
    const renderMap = () => {
      const { headers, sampleRows, totalRows, autoIdCol } = chosen.preview;
      const exInp = el('input', { class: 'input input-sm', value: activeExam, placeholder: '考试名（必填）' });
      const idSel = colSelect(headers, autoIdCol, false);
      const subChecks = headers.map((h, i) => {
        const isGuess = i !== autoIdCol && h && !/^(姓名|名字|班级|学号|序号|性别|手机|电话|考号|总分|排名)$/.test(h);
        const chk = el('input', { type: 'checkbox', checked: isGuess });
        const nameInp = el('input', { class: 'input input-sm', value: h || `科目${i + 1}`, style: 'width:110px' });
        return { i, chk, nameInp };
      });
      const rep = el('div', { class: 'stack-sm' });
      const run = async (dryRun, btnEl) => {
        const subjects = subChecks.filter(x => x.chk.checked && x.i !== Number(idSel.value)).map(x => ({ col: x.i, subject: x.nameInp.value.trim() })).filter(x => x.subject);
        if (!exInp.value.trim()) { toast('请填写考试名', 'warn'); return; }
        if (Number(idSel.value) < 0) { toast('请选择身份证号列', 'warn'); return; }
        if (!subjects.length) { toast('请至少勾选 1 个科目列', 'warn'); return; }
        const r = await runAction(btnEl, () => api('/api/scores/import', {
          filename: chosen.name, b64: chosen.b64, exam: exInp.value.trim(),
          idcard_col: Number(idSel.value), subjects, dry_run: dryRun,
        }), {
          okMsg: res => dryRun ? '' : `成功导入 ${res.ok} 条成绩`,
        });
        if (r === undefined) return;
        if (!dryRun) {
          if (r.ok > 0 && !r.errors.length) celebrate();
          loadScores(r.exam);
        }
        rep.replaceChildren(
          el('div', { class: 'row', style: 'gap:8px' },
            pill(`${dryRun ? '预计导入' : '已导入'} ${r.ok} 条`, 'ok'),
            r.overwrites ? pill(`覆盖 ${r.overwrites} 条`, 'warn') : null,
            r.errors.length ? pill(`错误 ${r.errors.length} 条`, 'danger') : pill('零错误', 'ok'),
            r.errors.length ? btn('下载错误行', { size: 'sm', variant: 'outline', onClick: () => downloadCsvRows([r.errorHeaders || ['行号', '原因'], ...(r.errorRows || r.errors.map(x => [x.row, x.msg]))], '成绩导入错误.csv') }) : null
          ),
          ...r.errors.slice(0, 20).map(x => el('div', { class: 'text-danger', style: 'font-size:12px' }, `第 ${x.row} 行：${x.msg}`))
        );
      };
      body.replaceChildren(
        el('div', { class: 'row-between' }, el('strong', {}, `${chosen.name}（${totalRows} 行）`), btn('重选文件', { size: 'sm', variant: 'outline', onClick: renderPick })),
        el('div', { class: 'grid-2' },
          el('div', { class: 'field' }, el('label', {}, '考试名'), exInp),
          el('div', { class: 'field' }, el('label', {}, '身份证号列'), idSel)
        ),
        el('div', {},
          el('div', { class: 'muted', style: 'margin-bottom:6px' }, '勾选要导入的科目列（支持一次多科宽表，可修改科目名）：'),
          el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' }, ...subChecks.map(x => el('label', { class: 'chip', style: 'cursor:pointer' }, x.chk, el('span', { class: 'muted' }, excelCol(x.i)), x.nameInp)))
        ),
        previewTable(headers, sampleRows),
        el('div', { class: 'row', style: 'gap:8px' },
          btn('先预校验', { variant: 'outline', onClick: (ev) => run(true, ev.currentTarget) }),
          btn('确认导入', { iconName: 'check', onClick: (ev) => run(false, ev.currentTarget) })
        ),
        rep
      );
    };
    openDialog({ title: '可视化导入成绩（支持多科目）', size: 'lg', content: body, actions: [{ label: '关闭', variant: 'outline' }] });
    renderPick();
  }

  function renderTable(resetPage = false) {
    if (!activeExam || !allRows.length) {
      tblHost.replaceChildren(emptyState('clipboard-list', allExams.length ? '该考试暂无成绩' : '暂无成绩记录', canImport ? '点击右上角「导入成绩」支持多科目一键导入' : ''));
      countMeta.textContent = '';
      return;
    }
    const minV = minInp.value === '' ? null : Number(minInp.value);
    const maxV = maxInp.value === '' ? null : Number(maxInp.value);

    if (viewMode === 'total') {
      const subs = [...new Set(allRows.map(r => r.subject))].sort();
      const map = new Map();
      for (const r of allRows) {
        let row = map.get(r.student_id);
        if (!row) { row = { student_id: r.student_id, name: r.name, class_name: r.class_name, total: 0, count: 0, map: {} }; map.set(r.student_id, row); }
        row.map[r.subject] = Number(r.value);
        row.total += Number(r.value) || 0;
        row.count += 1;
      }
      const list = [...map.values()].map(x => ({ ...x, total: Math.round(x.total * 100) / 100 }))
        .sort((a, b) => b.total - a.total)
        .map((x, i) => ({ ...x, rank: i + 1 }))
        .filter(x => {
          if (clsSel.value === '__none__' && x.class_name) return false;
          if (clsSel.value && clsSel.value !== '__none__' && x.class_name !== clsSel.value) return false;
          if (minV !== null && x.total < minV) return false;
          if (maxV !== null && x.total > maxV) return false;
          return matchKw(kwInput.value, x.name, x.class_name);
        });
      countMeta.textContent = `共 ${list.length} 人（按总分降序）`;
      const subsKey = subs.join('\x00');
      if (!totalDt || totalSubsKey !== subsKey) {
        totalSubsKey = subsKey;
        totalDt = createDataTable({
          rowId: x => x.student_id,
          columns: [
            { key: 'rank', label: '名次', sortable: true, class: 'num' },
            { key: 'class_name', label: '班级', sortable: true, render: x => x.class_name || '未分班' },
            { key: 'name', label: '姓名', sortable: true, render: x => el('button', { type: 'button', class: 'link-btn', onclick: () => state.openStudentDrawer && state.openStudentDrawer(x.student_id, { tab: 'scores' }) }, x.name) },
            ...subs.map(sb => ({ key: 's_' + sb, label: sb, sortable: true, align: 'right', class: 'num', sortVal: x => x.map[sb] ?? -1, render: x => x.map[sb] !== undefined ? String(x.map[sb]) : '—' })),
            { key: 'total', label: '总分', sortable: true, align: 'right', class: 'num', render: x => el('strong', {}, String(x.total)) },
          ],
        });
      }
      totalDt.setRows(list, { resetPage });
      if (tblHost.firstChild !== totalDt.el) tblHost.replaceChildren(totalDt.el);
      return;
    }

    const rows = allRows.filter(r => {
      if (subSel.value && r.subject !== subSel.value) return false;
      if (clsSel.value === '__none__' && r.class_name) return false;
      if (clsSel.value && clsSel.value !== '__none__' && r.class_name !== clsSel.value) return false;
      if (minV !== null && Number.isFinite(minV) && Number(r.value) < minV) return false;
      if (maxV !== null && Number.isFinite(maxV) && Number(r.value) > maxV) return false;
      return matchKw(kwInput.value, r.name, r.class_name, r.subject, r.by_name, r.by);
    });
    countMeta.textContent = `显示 ${rows.length} / ${allRows.length} 条`;
    detailDt.setRows(rows, { resetPage });
    if (tblHost.firstChild !== detailDt.el) tblHost.replaceChildren(detailDt.el);
  }

  async function loadScores(targetExam, silent = false) {
    const j = await api('/api/scores/list' + (targetExam ? '?exam=' + encodeURIComponent(targetExam) : ''), undefined, 'GET', { silent });
    allExams = j.exams || [];
    activeExam = targetExam || j.exam || allExams[0] || '';
    allRows = j.rows || [];
    allStats = j.stats || [];
    examSel.replaceChildren(...(allExams.length ? allExams.map(x => el('option', { value: x, selected: x === activeExam }, x)) : [el('option', { value: '' }, '暂无考试')]));
    fillSelect(subSel, '全部科目', [...new Set(allRows.map(r => r.subject).filter(Boolean))].sort());
    fillSelect(clsSel, '全部班级', [...new Set(allRows.map(r => r.class_name).filter(Boolean))].sort(), [['__none__', '未分班']]);
    statStrip.replaceChildren(...allStats.map(st => el('div', { class: 'stat-tile' },
      el('strong', { style: 'font-size:var(--text-sm)' }, st.subject),
      el('div', { class: 'num', style: 'font-size:1.15rem;font-weight:700' }, `均 ${st.avg}`),
      el('div', { class: 'muted num', style: 'font-size:12px' }, `高 ${st.max} · 低 ${st.min} · ${st.count} 人`)
    )));
    renderTable();
  }

  examSel.addEventListener('change', () => loadScores(examSel.value));
  [kwInput, minInp, maxInp].forEach(i => i.addEventListener('input', () => renderTable(true)));
  [subSel, clsSel].forEach(s => s.addEventListener('change', () => renderTable(true)));
  const unsub = onDataChange(['scores'], () => loadScores(activeExam, true));
  state.cleanup = () => unsub();

  const viewSeg = segControl([
    { value: 'detail', label: '单科明细' },
    { value: 'total', label: '总分汇总排名' },
  ], viewMode, v => { viewMode = v; renderTable(true); }, 'seg-sm');

  m.append(
    pageHeader('成绩管理', '支持多科目宽表可视化导入、科目均分统计、总分汇总排名与单人补录改分', [
      viewSeg,
      canEdit ? btn('单人补录', { variant: 'outline', iconName: 'plus', onClick: openManualAdd }) : null,
      canImport ? btn('导入成绩', { iconName: 'upload', onClick: openImportDialog }) : null,
      canExport ? btn('导出 Excel', {
        variant: 'outline', iconName: 'download',
        onClick: (ev) => activeExam && runAction(ev.currentTarget, () => downloadFile(`/api/report/scores?format=xlsx&exam=${encodeURIComponent(activeExam)}`, `成绩_${activeExam}.xlsx`)),
      }) : null,
    ].filter(Boolean)),
    el('div', { class: 'stack' },
      statStrip,
      el('section', { class: 'panel' },
        el('div', { class: 'filter-bar' },
          examSel, kwInput, subSel, clsSel, minInp, maxInp,
          btn('重置', {
            size: 'sm', variant: 'ghost', className: 'btn-reset',
            onClick: () => {
              kwInput.value = ''; subSel.value = ''; clsSel.value = ''; minInp.value = ''; maxInp.value = '';
              renderTable(true);
            },
          }),
          densityButton(), countMeta
        ),
        tblHost
      )
    )
  );
  await loadScores();
}
