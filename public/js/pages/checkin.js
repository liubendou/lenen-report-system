// 前台报到工作台（读卡器键盘仿真 + 多条件搜索列表 + 居中裁剪 3:4 拍照 + 经办人）
import { api, state, has, fmtDT, fmtMoney, statusTone, navigate } from '../api.js?v=21';
import { icon } from '../icons.js?v=21';
import {
  el, btn, pill, pageHeader, emptyState, skeletonRows, toast,
  STUDENT_STATUSES, fillSelect, opText,
} from '../ui.js?v=21';
import { pageEnter, celebrate, sfx, shake } from '../fx.js?v=21';

const PAGE_SIZE = 50;
const IDCARD_RE = /^\d{17}[\dXx]$/;

// 按 3:4 比例居中裁剪，避免照片被拉伸变形
function captureCropped3x4(source, sw, sh) {
  const tw = 360, th = 480;
  const targetRatio = tw / th;
  const srcRatio = sw / sh;
  let sx = 0, sy = 0, cw = sw, ch = sh;
  if (srcRatio > targetRatio) {
    cw = sh * targetRatio;
    sx = (sw - cw) / 2;
  } else {
    ch = sw / targetRatio;
    sy = (sh - ch) / 2;
  }
  const cv = document.createElement('canvas');
  cv.width = tw; cv.height = th;
  cv.getContext('2d').drawImage(source, sx, sy, cw, ch, 0, 0, tw, th);
  return cv.toDataURL('image/jpeg', 0.82);
}

function checkinOperatorLabel(s) {
  if (s.checkin_at) return s.checkin_by_name || s.checkin_by || s.created_by_name || '—';
  const creator = s.created_by_name || s.created_by || '';
  return creator ? `${creator}（导入）` : '—';
}

export async function checkin(m) {
  const input = el('input', {
    class: 'input scan-input',
    type: 'search',
    placeholder: '刷身份证、或搜姓名 / 手机号 / 班级 / 宿舍 / 经办人（18 位号码回车可现场建档）',
    'aria-label': '刷身份证或搜索学生',
    autocomplete: 'off',
    maxlength: 40,
    autofocus: true,
  });
  const queryBtn = btn('查询 / 建档', { iconName: 'search', size: 'lg', onClick: () => handleSearchSubmit() });
  const clearBtn = btn('重置', { variant: 'outline', size: 'lg', onClick: () => resetFilters() });

  const stSel = el('select', { class: 'select select-sm', 'aria-label': '按状态筛选' },
    el('option', { value: '' }, '全部状态'),
    ...STUDENT_STATUSES.map(s => el('option', { value: s }, s))
  );
  const sexSel = el('select', { class: 'select select-sm', 'aria-label': '按性别筛选' },
    el('option', { value: '' }, '全部性别'),
    el('option', { value: '男' }, '男'),
    el('option', { value: '女' }, '女')
  );
  const clsSel = el('select', { class: 'select select-sm', 'aria-label': '按班级筛选' },
    el('option', { value: '' }, '全部班级')
  );
  const dormSel = el('select', { class: 'select select-sm', 'aria-label': '按分宿筛选' },
    el('option', { value: '' }, '全部分宿状态'),
    el('option', { value: 'yes' }, '已分宿'),
    el('option', { value: 'no' }, '未分宿')
  );
  const countMeta = el('span', { class: 'filter-meta num' }, '');

  const panel = el('div', { hidden: true });
  const listWrap = el('div');
  const pager = el('div', { class: 'row-between', style: 'margin-top:12px' });

  let cam = null;
  let photoB64 = null;
  let photoVer = 0;
  let searchTimer = null;
  let listSeq = 0;
  let offset = 0;

  function stopCam() {
    clearTimeout(searchTimer);
    if (cam) {
      cam.getTracks().forEach(t => t.stop());
      cam = null;
    }
  }
  state.cleanup = stopCam;

  function closePanel() {
    stopCam();
    photoB64 = null;
    panel.replaceChildren();
    panel.hidden = true;
  }

  function showPanelCard(card, scroll = false) {
    panel.hidden = false;
    panel.replaceChildren(card);
    pageEnter(card);
    if (scroll) panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function mountFilePicker(area) {
    const fileInput = el('input', {
      type: 'file', accept: 'image/jpeg,image/png,image/webp', class: 'input',
      onchange: (e) => {
        const f = e.target.files[0];
        if (!f) return;
        const r = new FileReader();
        r.onload = () => {
          const img = new Image();
          img.onload = () => {
            const url = captureCropped3x4(img, img.naturalWidth, img.naturalHeight);
            photoB64 = url.split(',')[1];
            renderPreview(area, url);
            toast('照片已就绪', 'ok');
          };
          img.onerror = () => toast('无法解析该图片文件', 'err');
          img.src = String(r.result || '');
        };
        r.onerror = () => toast('读取照片失败', 'err');
        r.readAsDataURL(f);
      },
    });
    area.replaceChildren(
      el('div', { class: 'stack-sm' },
        el('div', { class: 'muted' }, '未检测到可用摄像头，可直接选择照片文件（自动裁剪为 3:4）'),
        fileInput
      )
    );
  }

  function renderPreview(area, dataUrl) {
    area.replaceChildren(el('div', { class: 'row', style: 'align-items:flex-end' },
      el('img', { class: 'photo-box', src: dataUrl, alt: '已拍摄的报到照片' }),
      el('div', { class: 'stack-sm' },
        btn('重新拍照', { size: 'sm', variant: 'outline', iconName: 'camera', onClick: () => { photoB64 = null; startCam(area); } }),
        btn('清除照片', { size: 'sm', variant: 'ghost', onClick: () => { photoB64 = null; area.replaceChildren(btn('开启拍照', { size: 'sm', variant: 'outline', iconName: 'camera', onClick: () => startCam(area) })); } })
      )
    ));
  }

  async function startCam(area) {
    stopCam();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      mountFilePicker(area);
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 640 }, facingMode: 'user' } });
      if (!document.contains(area)) { stream.getTracks().forEach(t => t.stop()); return; }
      cam = stream;
      const v = el('video', { class: 'cam-view', autoplay: true, playsinline: true, muted: true });
      v.srcObject = stream;
      area.replaceChildren(el('div', { class: 'stack-sm' },
        v,
        el('div', { class: 'row' },
          btn('拍照', {
            iconName: 'camera',
            onClick: () => {
              if (!v.videoWidth || !v.videoHeight) { toast('摄像头画面尚未就绪，请稍候', 'warn'); return; }
              const url = captureCropped3x4(v, v.videoWidth, v.videoHeight);
              photoB64 = url.split(',')[1];
              stopCam();
              renderPreview(area, url);
              sfx('ok');
            },
          }),
          btn('改选图片', { variant: 'outline', onClick: () => { stopCam(); mountFilePicker(area); } }),
          btn('暂不拍照', { variant: 'ghost', onClick: () => { stopCam(); area.replaceChildren(el('span', { class: 'muted' }, '未拍照')); } })
        )
      ));
    } catch {
      mountFilePicker(area);
    }
  }

  async function showProfile(sid, scroll = false) {
    stopCam();
    let j;
    try { j = await api('/api/student/detail', { id: sid }); }
    catch (e) { toast(e.message, 'err'); return; }
    const s = j.student;
    photoVer += 1;

    const feeTbl = j.fees.length
      ? el('div', { class: 'table-wrap' }, el('table', { class: 'tbl' },
          el('thead', {}, el('tr', {},
            el('th', {}, '项目'), el('th', {}, '金额'), el('th', {}, '状态'),
            el('th', {}, '方式'), el('th', {}, '登记时间'), el('th', {}, '经办人')
          )),
          el('tbody', {}, j.fees.map(f => el('tr', {},
            el('td', {}, f.item),
            el('td', { class: 'num' }, fmtMoney(f.amount)),
            el('td', {}, pill(f.paid ? '已缴' : '未缴', f.paid ? 'ok' : 'danger')),
            el('td', {}, f.method || '未填'),
            el('td', { class: 'num muted nowrap' }, fmtDT(f.at) || '—'),
            el('td', { class: 'muted nowrap' }, opText(f))
          )))))
      : el('p', { class: 'muted', style: 'margin:0' }, '尚未登记任何缴费项目');

    const card = el('section', { class: 'panel' },
      el('div', { class: 'panel-head' },
        el('div', { class: 'row' },
          el('h2', { class: 'panel-title' }, s.name),
          pill(s.status, statusTone(s.status)),
          pill(j.fee_ok ? '缴费已齐' : '缴费未齐', j.fee_ok ? 'ok' : 'warn')
        ),
        el('div', { class: 'row' },
          has('student.edit') && ['已导入', '报到中'].includes(s.status) ? btn('核对/补拍照', {
            size: 'sm', variant: 'outline', iconName: 'camera',
            onClick: () => lookup({ student_id: s.id }, false, true),
          }) : null,
          has('fee.record') ? btn('去登记缴费', {
            size: 'sm', iconName: 'wallet',
            onClick: () => { sessionStorage.setItem('fee_sid', String(s.id)); navigate('#fees'); },
          }) : null,
          has('dorm.assign') && j.fee_ok && !j.dorm ? btn('去分配宿舍', {
            size: 'sm', variant: 'outline', iconName: 'bed-double',
            onClick: () => navigate('#dorm'),
          }) : null,
          btn('收起', { size: 'sm', variant: 'ghost', iconName: 'x', onClick: closePanel })
        )
      ),
      el('div', { class: 'row', style: 'align-items:flex-start;gap:18px' },
        j.has_photo
          ? el('img', { class: 'photo-box', src: `/api/photo?sid=${s.id}&t=${photoVer}`, alt: `${s.name}的报到照片` })
          : el('div', { class: 'photo-empty' }, icon('user', 24), el('span', {}, '无照片')),
        el('div', { class: 'stack-sm', style: 'flex:1;min-width:220px' },
          el('div', { class: 'num' }, `身份证 ${s.idcard_mask || ''} · ${s.sex} · ${s.class_name || '未分班'}`),
          el('div', { class: 'num muted' }, `手机 ${s.phone || '未填'} · 报到时间 ${fmtDT(s.checkin_at) || '未报到'} · 经办人：${checkinOperatorLabel(s)}`),
          el('div', { class: 'muted' }, j.dorm
            ? `宿舍：${j.dorm.building} ${j.dorm.floor}层 ${j.dorm.room}（分宿经办：${opText(j.dorm)}）`
            : '宿舍：未分配')
        )
      ),
      el('hr', { class: 'divider' }),
      feeTbl
    );
    showPanelCard(card, scroll);
  }

  async function lookup(payload, fromScan = false, scroll = false) {
    // 每次刷卡/切换前务必停止上一位摄像头并清空照片缓存，杜绝照片串人
    stopCam();
    photoB64 = null;

    let j;
    try { j = await api('/api/checkin/lookup', payload); }
    catch (e) {
      if (fromScan) { sfx('err'); shake(input); input.focus(); }
      toast(e.message, 'err');
      return;
    }

    if (!j.found) {
      if (!has('student.edit')) {
        sfx('warn');
        toast('系统无此学生，且当前账号无建档权限', 'warn');
        return;
      }
      const name = el('input', { class: 'input', placeholder: '真实姓名（必填）', autofocus: true });
      const phone = el('input', { class: 'input num', placeholder: '11 位手机号（必填）' });
      const klass = el('input', { class: 'input', placeholder: '班级（可选）' });
      const camArea = el('div');
      const save = btn('确认建档并报到', {
        iconName: 'check',
        onClick: async () => {
          save.disabled = true;
          try {
            const r = await api('/api/checkin/confirm', {
              idcard: j.idcard,
              name: name.value.trim(),
              phone: phone.value.trim(),
              class_name: klass.value.trim(),
              photo_b64: photoB64,
            });
            photoB64 = null;
            sfx('ok');
            toast(`${r.student.name} 已建档并完成报到`, 'ok');
            input.value = '';
            loadList(true);
            showProfile(r.student.id, true);
          } catch (e2) { sfx('err'); toast(e2.message, 'err'); }
          finally { save.disabled = false; }
        },
      });
      const card = el('section', { class: 'panel stack' },
        el('div', { class: 'panel-head', style: 'margin-bottom:0' },
          el('div', {},
            el('h2', { class: 'panel-title' }, '新学生建档'),
            el('p', { class: 'panel-sub num' }, `身份证校验通过 · ${j.sex} · ${j.idcard.slice(0, 4)}**********${j.idcard.slice(14)} · 经办人：${(state.me && state.me.name) || ''}`)
          ),
          btn('取消', { size: 'sm', variant: 'ghost', iconName: 'x', onClick: closePanel })
        ),
        el('div', { class: 'grid-3' },
          el('div', { class: 'field' }, el('label', {}, '姓名'), name),
          el('div', { class: 'field' }, el('label', {}, '手机号'), phone),
          el('div', { class: 'field' }, el('label', {}, '班级'), klass)
        ),
        camArea,
        el('div', { class: 'row' }, save)
      );
      showPanelCard(card, scroll);
      startCam(camArea);
      name.focus();
      return;
    }

    const s = j.student;
    if (['在训', '离校办理中', '已离校'].includes(s.status)) {
      if (fromScan) {
        sfx('warn');
        const card = el('section', { class: 'panel stack-sm' },
          el('div', { class: 'panel-head', style: 'margin-bottom:0' },
            el('div', { class: 'row' }, el('h2', { class: 'panel-title' }, s.name), pill(s.status, statusTone(s.status))),
            btn('收起', { size: 'sm', variant: 'ghost', iconName: 'x', onClick: closePanel })
          ),
          el('p', { class: 'text-warn', style: 'margin:0' }, `该生已完成报到或已进入离校流程，不能重复报到（报到经办：${checkinOperatorLabel(s)}）。`),
          el('div', { class: 'row' }, btn('查看档案', { variant: 'outline', onClick: () => showProfile(s.id, true) }))
        );
        showPanelCard(card, scroll);
      } else {
        showProfile(s.id, scroll);
      }
      return;
    }

    const phone = el('input', { class: 'input num', value: s.phone || '', placeholder: '11 位手机号（必填）' });
    const camArea = el('div');
    const confirmBtn = has('student.edit') ? btn('二次确认并登记报到', {
      iconName: 'check',
      onClick: async () => {
        confirmBtn.disabled = true;
        try {
          const r = await api('/api/checkin/confirm', {
            student_id: s.id,
            phone: phone.value.trim(),
            photo_b64: photoB64,
          });
          photoB64 = null;
          sfx('ok');
          if (r.fee_ok) celebrate();
          toast(`${r.student.name} 报到登记完成`, 'ok');
          loadList(false);
          showProfile(r.student.id, true);
        } catch (e2) { sfx('err'); toast(e2.message, 'err'); }
        finally { confirmBtn.disabled = false; }
      },
    }) : null;

    const card = el('section', { class: 'panel stack' },
      el('div', { class: 'panel-head', style: 'margin-bottom:0' },
        el('div', {},
          el('h2', { class: 'panel-title' }, `核对报到：${s.name}`),
          el('p', { class: 'panel-sub num' }, `${s.sex} · ${s.class_name || '未分班'} · ${s.idcard_mask || ''}${s.checkin_at ? ` · 上次经办：${checkinOperatorLabel(s)}` : ''}`)
        ),
        el('div', { class: 'row' },
          pill(s.status, statusTone(s.status)),
          btn('收起', { size: 'sm', variant: 'ghost', iconName: 'x', onClick: closePanel })
        )
      ),
      el('div', { class: 'field', style: 'max-width:300px' }, el('label', {}, '确认手机号'), phone),
      camArea,
      el('div', { class: 'row' }, confirmBtn, btn('仅查看档案', { variant: 'outline', onClick: () => showProfile(s.id, true) }))
    );
    showPanelCard(card, scroll);
    if (has('student.edit')) startCam(camArea);
    phone.focus();
  }

  async function loadList(resetPage = false) {
    if (resetPage) offset = 0;
    const my = ++listSeq;
    listWrap.replaceChildren(skeletonRows(4));
    try {
      const qs = new URLSearchParams({ sort: 'checkin', limit: String(PAGE_SIZE), offset: String(offset) });
      const kw = input.value.trim();
      if (kw) qs.set('q', kw);
      if (stSel.value) qs.set('status', stSel.value);
      if (sexSel.value) qs.set('sex', sexSel.value);
      if (clsSel.value) qs.set('class_name', clsSel.value);
      if (dormSel.value) qs.set('dorm', dormSel.value);

      const j = await api('/api/students?' + qs.toString());
      if (my !== listSeq) return;
      fillSelect(clsSel, '全部班级', j.classes || [], [['__none__', '未分班']]);

      const rows = j.students || [];
      const total = j.total ?? rows.length;
      countMeta.textContent = `共 ${total} 人`;

      if (!rows.length) {
        const hasFilter = !!(kw || stSel.value || sexSel.value || clsSel.value || dormSel.value);
        listWrap.replaceChildren(emptyState(
          'scan-line',
          hasFilter ? '没有匹配的学生' : '暂无学生记录',
          hasFilter
            ? '可调整上方筛选条件；若为未入库新生，请刷卡或输入完整 18 位身份证号回车建档'
            : '请先在「学生导入」批量导入，或直接在上方刷身份证现场建档'
        ));
        pager.replaceChildren();
        return;
      }

      const canEdit = has('student.edit');
      const canFee = has('fee.record');
      const tbl = el('table', { class: 'tbl' },
        el('thead', {}, el('tr', {},
          el('th', {}, '姓名'), el('th', {}, '性别'), el('th', {}, '班级'),
          el('th', {}, '手机号'), el('th', {}, '身份证号'), el('th', {}, '状态'),
          el('th', {}, '宿舍'), el('th', {}, '报到时间'), el('th', {}, '经办人'), el('th', {}, '操作')
        )),
        el('tbody', {}, rows.map(s => {
          const pendingCheckin = ['已导入', '报到中'].includes(s.status);
          return el('tr', {},
            el('td', {}, el('button', {
              type: 'button', class: 'link-btn',
              onclick: () => (pendingCheckin && canEdit ? lookup({ student_id: s.id }, false, true) : showProfile(s.id, true)),
            }, s.name)),
            el('td', {}, s.sex),
            el('td', {}, s.class_name || el('span', { class: 'muted' }, '未分班')),
            el('td', { class: 'num nowrap' }, s.phone || el('span', { class: 'muted' }, '未填')),
            el('td', { class: 'num muted nowrap' }, s.idcard_mask || ''),
            el('td', { class: 'nowrap' }, pill(s.status, statusTone(s.status))),
            el('td', { class: 'muted nowrap' }, s.dorm_label || '未分配'),
            el('td', { class: 'num muted nowrap' }, fmtDT(s.checkin_at) || '未报到'),
            el('td', { class: 'muted nowrap' }, checkinOperatorLabel(s)),
            el('td', { class: 'nowrap' }, el('div', { class: 'row', style: 'gap:6px;flex-wrap:nowrap' },
              pendingCheckin && canEdit
                ? btn(s.status === '已导入' ? '办理报到' : '核对报到', { size: 'sm', onClick: () => lookup({ student_id: s.id }, false, true) })
                : btn('查看', { size: 'sm', variant: 'outline', onClick: () => showProfile(s.id, true) }),
              canFee && s.status === '报到中'
                ? btn('缴费', { size: 'sm', variant: 'outline', onClick: () => { sessionStorage.setItem('fee_sid', String(s.id)); navigate('#fees'); } })
                : null
            ))
          );
        }))
      );
      listWrap.replaceChildren(el('div', { class: 'table-wrap' }, tbl));

      const pageNo = Math.floor(offset / PAGE_SIZE) + 1;
      const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
      pager.replaceChildren(...[
        el('span', { class: 'muted num' }, `共 ${total} 人 · 第 ${pageNo} / ${pageCount} 页（最近报到优先显示）`),
        pageCount > 1 ? el('div', { class: 'row' },
          btn('上一页', { size: 'sm', variant: 'outline', disabled: offset <= 0, onClick: () => { offset = Math.max(0, offset - PAGE_SIZE); loadList(); } }),
          btn('下一页', { size: 'sm', variant: 'outline', disabled: offset + PAGE_SIZE >= total, onClick: () => { offset += PAGE_SIZE; loadList(); } })
        ) : null,
      ].filter(Boolean));
    } catch (e) {
      if (my !== listSeq) return;
      listWrap.replaceChildren(el('div', { class: 'text-danger' }, e.message));
    }
  }

  function handleSearchSubmit() {
    clearTimeout(searchTimer);
    const val = input.value.trim();
    if (IDCARD_RE.test(val)) {
      const idc = val.toUpperCase();
      input.value = '';
      loadList(true);
      lookup({ idcard: idc }, true, false);
      return;
    }
    loadList(true);
  }

  function resetFilters() {
    clearTimeout(searchTimer);
    input.value = '';
    stSel.value = '';
    sexSel.value = '';
    clsSel.value = '';
    dormSel.value = '';
    loadList(true);
    input.focus();
  }

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); handleSearchSubmit(); }
  });
  input.addEventListener('input', () => {
    clearTimeout(searchTimer);
    const val = input.value.trim();
    if (IDCARD_RE.test(val)) return;
    searchTimer = setTimeout(() => loadList(true), 200);
  });
  [stSel, sexSel, clsSel, dormSel].forEach(sel => sel.addEventListener('change', () => loadList(true)));

  const searchPanel = el('section', { class: 'panel stack-sm' },
    el('div', { class: 'scan-bar' }, input, queryBtn, clearBtn),
    el('div', { class: 'filter-bar', style: 'margin-bottom:0' }, stSel, sexSel, clsSel, dormSel, countMeta)
  );

  const listPanel = el('section', { class: 'panel' },
    el('div', { class: 'panel-head' },
      el('div', {},
        el('h2', { class: 'panel-title' }, '报到学生列表'),
        el('p', { class: 'panel-sub' }, '点击姓名或右侧按钮即可在上方核对报到、拍照或查看缴费档案')
      ),
      btn('刷新', { size: 'sm', variant: 'outline', iconName: 'refresh', onClick: () => loadList(false) })
    ),
    listWrap,
    pager
  );

  m.append(
    pageHeader('报到登记', '支持二代证阅读器刷卡建档，也支持上方多条件实时搜索，下方展示全部报到学生'),
    el('div', { class: 'stack' }, searchPanel, panel, listPanel)
  );
  input.focus();
  await loadList(true);
}
