// 成绩管理与学生批量导入页面
import { api, has, downloadFile, readFileB64 } from '../api.js?v=21';
import { el, btn, pageHeader, emptyState, toast, fillSelect, opText, matchKw } from '../ui.js?v=21';
import { celebrate } from '../fx.js?v=21';

function bindDropzone(zone, fileInput, onFile) {
  ['dragenter', 'dragover'].forEach(ev => zone.addEventListener(ev, (e) => { e.preventDefault(); zone.classList.add('drag'); }));
  ['dragleave', 'drop'].forEach(ev => zone.addEventListener(ev, (e) => { e.preventDefault(); zone.classList.remove('drag'); }));
  zone.addEventListener('drop', (e) => {
    const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) onFile(f);
  });
  fileInput.addEventListener('change', () => {
    if (fileInput.files[0]) onFile(fileInput.files[0]);
  });
}

export async function scores(m) {
  const canImport = has('score.import');
  const canEdit = has('score.edit');
  const canExport = has('report.view') && has('report.export');

  const listWrap = el('div');
  let activeExam = '';

  async function reload(targetExam) {
    const j = await api('/api/scores/list' + (targetExam ? '?exam=' + encodeURIComponent(targetExam) : ''));
    const exams = j.exams || [];
    activeExam = targetExam || j.exam || exams[0] || '';

    const examSel = el('select', { class: 'select', 'aria-label': '选择考试' },
      exams.length
        ? exams.map(x => el('option', { value: x, selected: x === activeExam }, x))
        : el('option', { value: '' }, '暂无考试')
    );
    const tblWrap = el('div');
    const kwInput = el('input', { type: 'search', class: 'input input-sm filter-kw', placeholder: '搜索学生姓名、班级、科目或经办人…', 'aria-label': '搜索成绩' });
    const subSel = el('select', { class: 'select select-sm', 'aria-label': '按科目筛选' }, el('option', { value: '' }, '全部科目'));
    const clsSel = el('select', { class: 'select select-sm', 'aria-label': '按班级筛选' }, el('option', { value: '' }, '全部班级'));
    const minInp = el('input', { type: 'number', class: 'input input-sm filter-num num', placeholder: '最低分', 'aria-label': '最低分' });
    const maxInp = el('input', { type: 'number', class: 'input input-sm filter-num num', placeholder: '最高分', 'aria-label': '最高分' });
    const countMeta = el('span', { class: 'filter-meta num' }, '');
    let allRows = [];

    function renderRows() {
      const kw = kwInput.value;
      const sv = subSel.value;
      const cl = clsSel.value;
      const minV = minInp.value === '' ? null : Number(minInp.value);
      const maxV = maxInp.value === '' ? null : Number(maxInp.value);
      const rows = allRows.filter(r => {
        if (sv && r.subject !== sv) return false;
        if (cl === '__none__' && r.class_name) return false;
        if (cl && cl !== '__none__' && r.class_name !== cl) return false;
        if (minV !== null && Number.isFinite(minV) && Number(r.value) < minV) return false;
        if (maxV !== null && Number.isFinite(maxV) && Number(r.value) > maxV) return false;
        return matchKw(kw, r.name, r.class_name, r.subject, r.by_name, r.by);
      });
      countMeta.textContent = allRows.length
        ? (rows.length === allRows.length ? `共 ${allRows.length} 条` : `显示 ${rows.length} / ${allRows.length} 条`)
        : '';
      if (!rows.length) {
        tblWrap.replaceChildren(emptyState(
          'clipboard-list',
          allRows.length ? '没有匹配的成绩记录' : '该考试暂无成绩',
          allRows.length ? '尝试清空或调整筛选条件' : '你的数据范围内没有匹配记录'
        ));
        return;
      }
      tblWrap.replaceChildren(el('div', { class: 'table-wrap' }, el('table', { class: 'tbl' },
        el('thead', {}, el('tr', {},
          el('th', {}, '班级'), el('th', {}, '姓名'), el('th', {}, '科目'),
          el('th', {}, '当前分数'), el('th', {}, '经办人'), canEdit ? el('th', {}, '修改分数') : null
        )),
        el('tbody', {}, rows.map(r => {
          const inp = el('input', {
            type: 'number', min: '0', max: '1000', step: '0.5',
            value: r.value, class: 'input input-sm num', style: 'width:88px',
            'aria-label': `${r.name} ${r.subject} 分数`,
          });
          const save = btn('保存', {
            size: 'sm', variant: 'outline',
            onClick: async () => {
              try {
                await api('/api/score/edit', { student_id: r.student_id, exam: r.exam, subject: r.subject, value: inp.value === '' ? '' : Number(inp.value) });
                toast(`已将 ${r.name} ${r.subject} 改为 ${inp.value}`, 'ok');
                loadRows(activeExam);
              } catch (e) { toast(e.message, 'err'); }
            },
          });
          return el('tr', {},
            el('td', {}, r.class_name || el('span', { class: 'muted' }, '未分班')),
            el('td', {}, el('strong', {}, r.name)),
            el('td', {}, r.subject),
            el('td', { class: 'num' }, el('strong', {}, String(r.value))),
            el('td', { class: 'muted nowrap' }, opText(r)),
            canEdit ? el('td', {}, el('div', { class: 'row', style: 'gap:6px' }, inp, save)) : null
          );
        }))
      )));
    }

    async function loadRows(ex) {
      activeExam = ex;
      if (!ex) {
        allRows = [];
        countMeta.textContent = '';
        tblWrap.replaceChildren(emptyState('clipboard-list', '暂无成绩记录', canImport ? '可在上方导入阅卷机导出的 Excel 或 CSV 成绩文件' : '等待教务导入成绩'));
        return;
      }
      const rj = await api('/api/scores/list?exam=' + encodeURIComponent(ex));
      allRows = rj.rows || [];
      fillSelect(subSel, '全部科目', [...new Set(allRows.map(r => r.subject).filter(Boolean))].sort());
      fillSelect(clsSel, '全部班级', [...new Set(allRows.map(r => r.class_name).filter(Boolean))].sort(), [['__none__', '未分班']]);
      renderRows();
    }

    examSel.addEventListener('change', () => loadRows(examSel.value));
    [kwInput, minInp, maxInp].forEach(i => i.addEventListener('input', renderRows));
    [subSel, clsSel].forEach(s => s.addEventListener('change', renderRows));

    listWrap.replaceChildren(el('section', { class: 'panel' },
      el('div', { class: 'panel-head' },
        el('div', { class: 'row' }, el('h2', { class: 'panel-title' }, '成绩查询'), examSel),
        canExport && exams.length ? btn('导出 CSV', {
          size: 'sm', variant: 'outline', iconName: 'download',
          onClick: async () => {
            try {
              await downloadFile(`/api/report/scores?format=csv&exam=${encodeURIComponent(activeExam)}`, `成绩总表_${activeExam}.csv`);
              toast('已开始下载', 'ok');
            } catch (e) { toast(e.message, 'err'); }
          },
        }) : null
      ),
      exams.length ? el('div', { class: 'filter-bar' },
        kwInput, subSel, clsSel, minInp, maxInp,
        btn('重置', {
          size: 'sm', variant: 'ghost',
          onClick: () => { kwInput.value = ''; subSel.value = ''; clsSel.value = ''; minInp.value = ''; maxInp.value = ''; renderRows(); },
        }),
        countMeta
      ) : null,
      tblWrap
    ));
    await loadRows(activeExam);
  }

  let importPanel = null;
  if (canImport) {
    const exam = el('input', { class: 'input', placeholder: '考试名（如 入学模考一）' });
    const subject = el('input', { class: 'input', placeholder: '科目（如 行测）' });
    const c1 = el('input', { class: 'input num', placeholder: '身份证列号（可空）', style: 'width:155px' });
    const c2 = el('input', { class: 'input num', placeholder: '成绩列号（可空）', style: 'width:145px' });
    const fileInput = el('input', { type: 'file', accept: '.xlsx,.csv,.txt', class: 'sr-only' });
    const pickedLabel = el('span', { class: 'muted' }, '未选择文件（支持拖拽 .xlsx / .csv，兼容 GBK）');
    const rep = el('div');
    let chosenFile = null;

    const pickBtn = btn('选择文件', { variant: 'outline', iconName: 'upload', onClick: () => fileInput.click() });
    const runBtn = btn('开始导入', {
      onClick: async () => {
        if (!chosenFile) { toast('请先选择文件', 'warn'); return; }
        if (!exam.value.trim() || !subject.value.trim()) { toast('请填写考试名和科目', 'warn'); return; }
        runBtn.disabled = true;
        rep.replaceChildren(el('p', { class: 'muted' }, '正在导入成绩…'));
        try {
          const b64 = await readFileB64(chosenFile);
          const j = await api('/api/scores/import', {
            filename: chosenFile.name, b64,
            exam: exam.value.trim(), subject: subject.value.trim(),
            idcard_col: c1.value.trim(), value_col: c2.value.trim(),
          });
          if (j.ok > 0 && !j.errors.length) celebrate();
          rep.replaceChildren(
            el('p', { style: 'margin:0 0 6px' }, el('strong', {}, `成功导入 ${j.ok} 条 / 共 ${j.total} 行`)),
            ...j.errors.slice(0, 100).map(x => el('div', { class: 'text-danger', style: 'font-size:var(--text-sm)' }, `第 ${x.row} 行：${x.msg}`))
          );
          await reload(j.exam);
        } catch (e) { rep.replaceChildren(el('div', { class: 'text-danger' }, e.message)); }
        finally { runBtn.disabled = false; }
      },
    });
    const zone = el('div', { class: 'dropzone' }, pickedLabel, el('div', { class: 'row' }, fileInput, pickBtn, runBtn));
    bindDropzone(zone, fileInput, (f) => { chosenFile = f; pickedLabel.textContent = `已选：${f.name}（${Math.max(1, Math.round(f.size / 1024))} KB）`; });

    importPanel = el('section', { class: 'panel stack-sm' },
      el('h2', { class: 'panel-title' }, '导入成绩'),
      el('div', { class: 'row' }, exam, subject, c1, c2),
      el('p', { class: 'field-hint', style: 'margin:0' }, '列号从 0 开始；留空时自动按表头查找「身份证号」与「成绩/分数」列。'),
      zone,
      rep
    );
  }

  m.append(...[pageHeader('成绩管理', '支持导入阅卷机导出的 Excel/CSV 成绩单，同科目重复导入会自动覆盖并写入审计'), importPanel, listWrap].filter(Boolean));
  await reload();
}

export async function importStudents(m) {
  const fileInput = el('input', { type: 'file', accept: '.xlsx,.csv,.txt', class: 'sr-only' });
  const pickedLabel = el('span', { class: 'muted' }, '将 .xlsx / .csv 文件拖到此处，或点击右侧选择（兼容 GBK 编码）');
  const rep = el('div', { class: 'stack-sm' });
  let chosenFile = null;

  const pickBtn = btn('选择文件', { variant: 'outline', iconName: 'upload', onClick: () => fileInput.click() });
  const runBtn = btn('开始导入', {
    onClick: async () => {
      if (!chosenFile) { toast('请先选择文件', 'warn'); return; }
      runBtn.disabled = true;
      rep.replaceChildren(el('p', { class: 'muted' }, '正在校验并导入…'));
      try {
        const b64 = await readFileB64(chosenFile);
        const j = await api('/api/students/import', { filename: chosenFile.name, b64 });
        if (j.ok > 0 && !j.errors.length) celebrate();
        rep.replaceChildren(
          el('div', {}, el('strong', {}, `成功导入 ${j.ok} 人（文件共 ${j.total} 行${j.errors.length ? `，失败 ${j.errors.length} 行` : ''}）`)),
          ...j.errors.slice(0, 200).map(x => el('div', { class: 'text-danger', style: 'font-size:var(--text-sm)' }, `第 ${x.row} 行：${x.msg}`))
        );
      } catch (e) { rep.replaceChildren(el('div', { class: 'text-danger' }, e.message)); }
      finally { runBtn.disabled = false; }
    },
  });

  const zone = el('div', { class: 'dropzone' }, pickedLabel, el('div', { class: 'row' }, fileInput, pickBtn, runBtn));
  bindDropzone(zone, fileInput, (f) => { chosenFile = f; pickedLabel.textContent = `已选：${f.name}（${Math.max(1, Math.round(f.size / 1024))} KB）`; });

  const tplBtn = el('a', { href: '/api/students/template', class: 'btn', 'data-variant': 'outline', style: 'text-decoration:none' }, '下载 Excel 模板');

  m.append(
    pageHeader('学生批量导入', '模板中身份证列已设为文本格式以防科学计数法截断；错误行逐条提示，不会静默跳过', tplBtn),
    el('section', { class: 'panel stack' }, zone, rep)
  );
}
