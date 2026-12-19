// 宿舍管理、自动分配、手动分配、床位调换与学生分宿明细表
import { api, has, fmtDT, statusTone, downloadFile, navigate } from '../api.js?v=21';
import {
  el, btn, pill, pageHeader, pickStudent, emptyState, openDialog, askConfirm, toast,
  STUDENT_STATUSES, fillSelect, opText, matchKw,
} from '../ui.js?v=21';
import { celebrate } from '../fx.js?v=21';

export async function dorm(m) {
  const wrap = el('div', { class: 'stack' });
  const canManage = has('dorm.manage');
  const canViewStu = has('student.view');
  const canExport = has('report.export');

  // 跨 reload 保留筛选条件
  const occFilter = { q: '', building: '', sex: '', cls: '', status: '' };
  const roomFilter = { q: '', building: '', sex: '', state: '' };
  let assignPanelRef = null;

  function openDormModal(existing) {
    const b = el('input', { class: 'input', value: existing ? existing.building : '', placeholder: '如 1号楼' });
    const f = el('input', { class: 'input num', type: 'number', min: '1', max: '200', value: existing ? existing.floor : '' });
    const r = el('input', { class: 'input', value: existing ? existing.room : '', placeholder: '如 101' });
    const sx = el('select', { class: 'select' },
      el('option', { value: '男', selected: !existing || existing.sex === '男' }, '男'),
      el('option', { value: '女', selected: existing && existing.sex === '女' }, '女')
    );
    const beds = el('input', { class: 'input num', type: 'number', min: '1', max: '20', value: existing ? existing.beds : '4' });
    const bad = el('input', { type: 'checkbox', checked: !!(existing && existing.bad) });
    const note = el('input', { class: 'input', value: existing ? (existing.note || '') : '', placeholder: '可选备注' });

    openDialog({
      title: existing ? `编辑宿舍：${existing.building} ${existing.room}` : '新建宿舍',
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'grid-2' },
          el('div', { class: 'field' }, el('label', {}, '楼栋'), b),
          el('div', { class: 'field' }, el('label', {}, '楼层'), f)
        ),
        el('div', { class: 'grid-3' },
          el('div', { class: 'field' }, el('label', {}, '宿舍号'), r),
          el('div', { class: 'field' }, el('label', {}, '性别'), sx),
          el('div', { class: 'field' }, el('label', {}, '床位数'), beds)
        ),
        el('div', { class: 'field' }, el('label', {}, '备注'), note),
        el('label', { class: 'check-label' }, bad, '标记为坏宿舍（不可分配）')
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: existing ? '保存修改' : '创建宿舍',
          variant: 'primary',
          onClick: async () => {
            try {
              await api('/api/dorms/save', {
                id: existing ? existing.id : undefined,
                building: b.value.trim(),
                floor: Number(f.value),
                room: r.value.trim(),
                sex: sx.value,
                beds: Number(beds.value),
                bad: bad.checked,
                note: note.value.trim(),
              });
              toast(existing ? '宿舍已更新' : '宿舍已创建', 'ok');
              reload();
            } catch (e) { toast(e.message, 'err'); return false; }
          },
        },
      ],
    });
  }

  async function reload(scrollToAssigned = false) {
    let j;
    try { j = await api('/api/dorms'); }
    catch (e) { wrap.replaceChildren(el('div', { class: 'panel text-danger' }, e.message)); return; }

    const allDorms = j.dorms || [];
    const allOcc = j.occupants || [];
    const buildings = [...new Set(allDorms.map(d => d.building).filter(Boolean))].sort();
    const classes = [...new Set(allOcc.map(o => o.class_name).filter(Boolean))].sort();

    const occByDorm = new Map();
    for (const o of allOcc) {
      if (!occByDorm.has(o.dorm_id)) occByDorm.set(o.dorm_id, []);
      occByDorm.get(o.dorm_id).push(o.name);
    }

    const totalBeds = allDorms.reduce((a, d) => a + d.beds, 0);
    const usedBeds = allDorms.reduce((a, d) => a + d.used, 0);
    const freeM = allDorms.filter(d => d.sex === '男' && !d.bad).reduce((a, d) => a + Math.max(0, d.beds - d.used), 0);
    const freeF = allDorms.filter(d => d.sex === '女' && !d.bad).reduce((a, d) => a + Math.max(0, d.beds - d.used), 0);

    // 手动分配
    let assignStu = null;
    const assignEcho = el('strong', {}, '未选择');
    const availDorms = allDorms.filter(d => !d.bad && d.used < d.beds);
    const dormSel = el('select', { class: 'select', 'aria-label': '目标宿舍' },
      availDorms.length
        ? availDorms.map(d => el('option', { value: d.id }, `${d.building} ${d.floor}层 ${d.room}（${d.sex} ${d.used}/${d.beds}）`))
        : el('option', { value: '' }, '暂无可用空床')
    );

    // 调换
    let swapA = null;
    let swapB = null;
    const echoA = el('strong', {}, '未选择');
    const echoB = el('strong', {}, '未选择');

    const opGrid = el('div', { class: 'grid-2' },
      el('section', { class: 'panel stack-sm' },
        el('div', { class: 'panel-head', style: 'margin-bottom:0' },
          el('div', {}, el('h2', { class: 'panel-title' }, '手动分配'), el('p', { class: 'panel-sub' }, '分配后已导入或报到中的学生自动转为在训'))
        ),
        pickStudent('搜索待分配学生…', s => { assignStu = s; assignEcho.textContent = `${s.name}（${s.sex}）`; }, { ariaLabel: '搜索待分配学生' }),
        el('div', { class: 'muted' }, '已选学生：', assignEcho),
        el('div', { class: 'row' }, dormSel, btn('分配床位', {
          disabled: !availDorms.length,
          onClick: async () => {
            if (!assignStu) { toast('请先选择学生', 'warn'); return; }
            const picked = availDorms.find(d => d.id === Number(dormSel.value));
            try {
              await api('/api/dorm/assign', { student_id: assignStu.id, dorm_id: Number(dormSel.value) });
              toast(`已将 ${assignStu.name} 分配到 ${picked ? `${picked.building} ${picked.room}` : '目标宿舍'}`, 'ok');
              reload(true);
            } catch (e) { toast(e.message, 'err'); }
          },
        }))
      ),
      el('section', { class: 'panel stack-sm' },
        el('div', { class: 'panel-head', style: 'margin-bottom:0' },
          el('div', {}, el('h2', { class: 'panel-title' }, '宿舍调换 / 转移'), el('p', { class: 'panel-sub' }, '同性别互换床位；仅一方有床时自动转移'))
        ),
        el('div', { class: 'row' },
          el('div', { style: 'flex:1;min-width:160px' },
            pickStudent('搜索学生甲…', s => { swapA = s; echoA.textContent = `${s.name}（${s.sex}）`; }, { ariaLabel: '搜索学生甲' })
          ),
          el('div', { style: 'flex:1;min-width:160px' },
            pickStudent('搜索学生乙…', s => { swapB = s; echoB.textContent = `${s.name}（${s.sex}）`; }, { ariaLabel: '搜索学生乙' })
          )
        ),
        el('div', { class: 'row-between' },
          el('div', { class: 'muted' }, '甲：', echoA, ' · 乙：', echoB),
          btn('执行调换', {
            variant: 'outline',
            iconName: 'arrow-left-right',
            onClick: async () => {
              if (!swapA || !swapB) { toast('请先分别选择甲、乙两位学生', 'warn'); return; }
              try {
                await api('/api/dorm/swap', { a: swapA.id, b: swapB.id });
                toast('调换成功', 'ok');
                reload(true);
              } catch (e) { toast(e.message, 'err'); }
            },
          })
        )
      )
    );

    // ---- 学生分宿明细表 ----
    const occQ = el('input', {
      type: 'search', class: 'input input-sm filter-kw', value: occFilter.q,
      placeholder: '搜索姓名、班级、手机号、楼栋、宿舍或经办人…',
      'aria-label': '搜索已分宿学生',
    });
    const occB = el('select', { class: 'select select-sm', 'aria-label': '按楼栋筛选学生' });
    fillSelect(occB, '全部楼栋', buildings);
    occB.value = buildings.includes(occFilter.building) ? occFilter.building : '';
    const occSx = el('select', { class: 'select select-sm', 'aria-label': '按性别筛选学生' },
      el('option', { value: '' }, '全部性别'),
      el('option', { value: '男' }, '男'),
      el('option', { value: '女' }, '女')
    );
    occSx.value = occFilter.sex;
    const occCl = el('select', { class: 'select select-sm', 'aria-label': '按班级筛选学生' });
    fillSelect(occCl, '全部班级', classes, [['__none__', '未分班']]);
    occCl.value = (occFilter.cls === '__none__' || classes.includes(occFilter.cls)) ? occFilter.cls : '';
    const occSt = el('select', { class: 'select select-sm', 'aria-label': '按状态筛选学生' },
      el('option', { value: '' }, '全部状态'),
      ...STUDENT_STATUSES.map(s => el('option', { value: s }, s))
    );
    occSt.value = occFilter.status;
    const occMeta = el('span', { class: 'filter-meta num' }, '');
    const occBody = el('div');

    function renderOcc() {
      occFilter.q = occQ.value;
      occFilter.building = occB.value;
      occFilter.sex = occSx.value;
      occFilter.cls = occCl.value;
      occFilter.status = occSt.value;

      const rows = allOcc.filter(o => {
        if (occFilter.building && o.building !== occFilter.building) return false;
        if (occFilter.sex && o.sex !== occFilter.sex) return false;
        if (occFilter.cls === '__none__' && o.class_name) return false;
        if (occFilter.cls && occFilter.cls !== '__none__' && o.class_name !== occFilter.cls) return false;
        if (occFilter.status && o.status !== occFilter.status) return false;
        return matchKw(occFilter.q, o.name, o.class_name, o.phone, o.idcard_mask, o.building, o.room, `${o.floor}层`, o.by_name, o.by);
      });
      occMeta.textContent = rows.length === allOcc.length ? `共 ${allOcc.length} 人` : `显示 ${rows.length} / ${allOcc.length} 人`;

      if (!rows.length) {
        occBody.replaceChildren(emptyState(
          allOcc.length ? 'search' : 'bed-double',
          allOcc.length ? '没有匹配的分宿记录' : '暂无已分宿学生',
          allOcc.length ? '尝试清空搜索关键字或切换楼栋/性别/班级筛选' : '点击右上角「一键自动分配」或使用上方「手动分配」为学生安排床位'
        ));
        return;
      }

      occBody.replaceChildren(el('div', { class: 'table-wrap' }, el('table', { class: 'tbl' },
        el('thead', {}, el('tr', {},
          el('th', {}, '姓名'), el('th', {}, '性别'), el('th', {}, '班级'), el('th', {}, '手机号'),
          el('th', {}, '楼栋'), el('th', {}, '楼层'), el('th', {}, '宿舍号'),
          el('th', {}, '状态'), el('th', {}, '分配时间'), el('th', {}, '经办人')
        )),
        el('tbody', {}, rows.map(o => el('tr', {},
          el('td', {}, canViewStu
            ? el('button', {
                type: 'button', class: 'link-btn',
                onclick: () => { sessionStorage.setItem('open_student_id', String(o.student_id)); navigate('#students'); },
              }, o.name)
            : el('strong', {}, o.name)),
          el('td', {}, o.sex),
          el('td', {}, o.class_name || el('span', { class: 'muted' }, '未分班')),
          el('td', { class: 'num nowrap' }, o.phone || el('span', { class: 'muted' }, '未填')),
          el('td', {}, o.building),
          el('td', { class: 'num nowrap' }, `${o.floor} 层`),
          el('td', { class: 'num nowrap' }, el('strong', {}, o.room)),
          el('td', { class: 'nowrap' }, pill(o.status, statusTone(o.status))),
          el('td', { class: 'num muted nowrap' }, fmtDT(o.at) || '—'),
          el('td', { class: 'muted nowrap' }, opText(o))
        )))
      )));
    }
    occQ.addEventListener('input', renderOcc);
    [occB, occSx, occCl, occSt].forEach(s => s.addEventListener('change', renderOcc));
    renderOcc();

    const assignPanel = el('section', { class: 'panel' },
      el('div', { class: 'panel-head' },
        el('div', {},
          el('h2', { class: 'panel-title' }, `学生分宿明细（${allOcc.length} 人）`),
          el('p', { class: 'panel-sub' }, '按学生查看已分配的楼栋、楼层、宿舍号与分宿经办人，支持多条件检索')
        ),
        canExport ? btn('导出名单 CSV', {
          size: 'sm', variant: 'outline', iconName: 'download',
          onClick: async () => {
            try { await downloadFile('/api/report/dorm-assign?format=csv', '学生分宿名单.csv'); toast('已开始下载 CSV', 'ok'); }
            catch (e) { toast(e.message, 'err'); }
          },
        }) : null
      ),
      el('div', { class: 'filter-bar' },
        occQ, occB, occSx, occCl, occSt,
        btn('重置', {
          size: 'sm', variant: 'ghost',
          onClick: () => { occQ.value = ''; occB.value = ''; occSx.value = ''; occCl.value = ''; occSt.value = ''; renderOcc(); },
        }),
        occMeta
      ),
      occBody
    );
    assignPanelRef = assignPanel;

    // ---- 宿舍一览表（多条件筛选） ----
    const rmQ = el('input', {
      type: 'search', class: 'input input-sm filter-kw', value: roomFilter.q,
      placeholder: '搜索楼栋、宿舍号、在住学生或备注…',
      'aria-label': '搜索宿舍房间',
    });
    const rmB = el('select', { class: 'select select-sm', 'aria-label': '按楼栋筛选房间' });
    fillSelect(rmB, '全部楼栋', buildings);
    rmB.value = buildings.includes(roomFilter.building) ? roomFilter.building : '';
    const rmSx = el('select', { class: 'select select-sm', 'aria-label': '按性别筛选房间' },
      el('option', { value: '' }, '全部性别'),
      el('option', { value: '男' }, '男'),
      el('option', { value: '女' }, '女')
    );
    rmSx.value = roomFilter.sex;
    const rmSt = el('select', { class: 'select select-sm', 'aria-label': '按房间状态筛选' },
      el('option', { value: '' }, '全部房间状态'),
      el('option', { value: 'free' }, '有空床'),
      el('option', { value: 'full' }, '已满'),
      el('option', { value: 'bad' }, '坏宿舍')
    );
    rmSt.value = roomFilter.state;
    const rmMeta = el('span', { class: 'filter-meta num' }, '');
    const rmBody = el('div');

    function renderRooms() {
      roomFilter.q = rmQ.value;
      roomFilter.building = rmB.value;
      roomFilter.sex = rmSx.value;
      roomFilter.state = rmSt.value;

      const rows = allDorms.filter(d => {
        if (roomFilter.building && d.building !== roomFilter.building) return false;
        if (roomFilter.sex && d.sex !== roomFilter.sex) return false;
        if (roomFilter.state === 'free' && (d.bad || d.used >= d.beds)) return false;
        if (roomFilter.state === 'full' && (d.bad || d.used < d.beds)) return false;
        if (roomFilter.state === 'bad' && !d.bad) return false;
        const names = (occByDorm.get(d.id) || []).join(' ');
        return matchKw(roomFilter.q, d.building, d.room, `${d.floor}层`, names, d.note);
      });
      rmMeta.textContent = rows.length === allDorms.length ? `共 ${allDorms.length} 间` : `显示 ${rows.length} / ${allDorms.length} 间`;

      if (!rows.length) {
        rmBody.replaceChildren(emptyState(
          'bed-double',
          allDorms.length ? '没有匹配的宿舍房间' : '还没有创建宿舍',
          allDorms.length ? '尝试清空或调整筛选条件' : (canManage ? '点击右上角「新建宿舍」开始录入楼栋与床位' : '请联系宿管或校长创建宿舍')
        ));
        return;
      }

      rmBody.replaceChildren(el('div', { class: 'table-wrap' }, el('table', { class: 'tbl' },
        el('thead', {}, el('tr', {},
          el('th', {}, '楼栋'), el('th', {}, '楼层'), el('th', {}, '宿舍号'), el('th', {}, '性别'),
          el('th', {}, '已住/床位'), el('th', {}, '状态'), el('th', {}, '在住学生'), el('th', {}, '备注'),
          canManage ? el('th', {}, '操作') : null
        )),
        el('tbody', {}, rows.map(d => el('tr', {},
          el('td', {}, d.building),
          el('td', { class: 'num nowrap' }, `${d.floor} 层`),
          el('td', { class: 'num nowrap' }, el('strong', {}, d.room)),
          el('td', {}, d.sex),
          el('td', { class: 'num nowrap' }, `${d.used} / ${d.beds}`),
          el('td', { class: 'nowrap' }, d.bad ? pill('坏宿舍', 'danger') : pill(d.used >= d.beds ? '已满' : '可用', d.used >= d.beds ? 'neutral' : 'ok')),
          el('td', { class: 'muted' }, (occByDorm.get(d.id) || []).join('、') || '空'),
          el('td', { class: 'muted' }, d.note || ''),
          canManage ? el('td', { class: 'nowrap' }, el('div', { class: 'row', style: 'gap:6px' },
            btn('编辑', { size: 'sm', variant: 'outline', onClick: () => openDormModal(d) }),
            btn('删除', {
              size: 'sm', variant: 'destructive-outline',
              onClick: async () => {
                const ok = await askConfirm('删除该宿舍？', `${d.building} ${d.room}（需无人入住）`, { danger: true, ok: '确认删除' });
                if (!ok) return;
                try { await api('/api/dorms/delete', { id: d.id }); toast('宿舍已删除', 'ok'); reload(); }
                catch (e) { toast(e.message, 'err'); }
              },
            })
          )) : null
        )))
      )));
    }
    rmQ.addEventListener('input', renderRooms);
    [rmB, rmSx, rmSt].forEach(s => s.addEventListener('change', renderRooms));
    renderRooms();

    wrap.replaceChildren(
      opGrid,
      assignPanel,
      el('section', { class: 'panel' },
        el('div', { class: 'panel-head' },
          el('div', {},
            el('h2', { class: 'panel-title' }, `宿舍一览（${allDorms.length} 间）`),
            el('p', { class: 'panel-sub num' }, `总床位 ${usedBeds}/${totalBeds} · 可用空床 男 ${freeM} / 女 ${freeF}`)
          )
        ),
        el('div', { class: 'filter-bar' },
          rmQ, rmB, rmSx, rmSt,
          btn('重置', {
            size: 'sm', variant: 'ghost',
            onClick: () => { rmQ.value = ''; rmB.value = ''; rmSx.value = ''; rmSt.value = ''; renderRooms(); },
          }),
          rmMeta
        ),
        rmBody
      )
    );
    if (scrollToAssigned && assignPanelRef) {
      assignPanelRef.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }

  const headerActions = [
    btn('一键自动分配', {
      variant: 'outline',
      iconName: 'sparkles',
      onClick: async () => {
        const ok = await askConfirm('执行自动分配？', '将为你数据范围内所有「报到中且缴费已齐」的学生，按同性别顺序分配可用空床。', { ok: '开始分配' });
        if (!ok) return;
        try {
          const r = await api('/api/dorm/auto', {});
          const details = r.details || [];
          const skipped = r.skipped || [];
          if (r.assigned > 0) celebrate();
          toast(`已自动分配 ${r.assigned} 人${skipped.length ? `，跳过 ${skipped.length} 人` : ''}`, 'ok');
          if (details.length || skipped.length) {
            const parts = [];
            if (details.length) {
              parts.push(
                el('strong', {}, `本次新分配（${details.length} 人）`),
                el('div', { class: 'table-wrap', style: 'max-height:220px;overflow-y:auto' }, el('table', { class: 'tbl' },
                  el('thead', {}, el('tr', {}, el('th', {}, '姓名'), el('th', {}, '性别'), el('th', {}, '班级'), el('th', {}, '分配宿舍'))),
                  el('tbody', {}, details.map(x => el('tr', {},
                    el('td', {}, el('strong', {}, x.name)),
                    el('td', {}, x.sex),
                    el('td', {}, x.class_name || '未分班'),
                    el('td', { class: 'num' }, `${x.building} ${x.floor}层 ${x.room}`)
                  )))
                ))
              );
            }
            if (skipped.length) {
              parts.push(
                el('strong', { style: details.length ? 'margin-top:8px' : '' }, `暂未分配（${skipped.length} 人）`),
                el('div', { class: 'stack-sm', style: 'max-height:180px;overflow-y:auto' },
                  ...skipped.map(x => el('div', { class: 'row-between' }, el('span', {}, x.name), el('span', { class: 'muted' }, x.why))))
              );
            }
            openDialog({
              title: `自动分配完成：成功 ${r.assigned} 人`,
              description: skipped.length ? `其中 ${skipped.length} 人暂未分配，详情见下表；完整名单已同步到「学生分宿明细」。` : '完整名单已同步到「学生分宿明细」。',
              content: el('div', { class: 'stack-sm' }, ...parts),
              actions: [{ label: '知道了', variant: 'primary' }],
            });
          }
          await reload(r.assigned > 0);
        } catch (e) { toast(e.message, 'err'); }
      },
    }),
  ];
  if (canManage) headerActions.push(btn('新建宿舍', { iconName: 'plus', onClick: () => openDormModal(null) }));

  m.append(pageHeader('宿舍管理', '支持同楼层男女混排标识；自动分配仅针对缴费已齐且状态为报到中的学生', headerActions), wrap);
  await reload();
}
