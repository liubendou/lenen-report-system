// 系统管理：员工管理、岗位权限、审计日志
import { api, has, fmtDT, downloadFile, readFileB64 } from '../api.js?v=21';
import { el, btn, pill, pageHeader, emptyState, askConfirm, showSecretDialog, toast, fillSelect, matchKw } from '../ui.js?v=21';
import { autoList, pageEnter } from '../fx.js?v=21';

export async function users(m) {
  const tableWrap = el('div');
  const rep = el('div', { class: 'stack-sm' });
  const uKw = el('input', { type: 'search', class: 'input input-sm filter-kw', placeholder: '搜索账号、姓名或岗位…', 'aria-label': '搜索员工' });
  const uPos = el('select', { class: 'select select-sm', 'aria-label': '按岗位筛选员工' }, el('option', { value: '' }, '全部岗位'));
  const uSt = el('select', { class: 'select select-sm', 'aria-label': '按状态筛选员工' },
    el('option', { value: '' }, '全部状态'),
    el('option', { value: 'active' }, '在职'),
    el('option', { value: 'pending' }, '待激活'),
    el('option', { value: 'disabled' }, '已停用')
  );
  const uMeta = el('span', { class: 'filter-meta num' }, '');
  let allUsers = [];
  let assignable = [];
  const nameInput = el('input', { class: 'input', placeholder: '真实姓名', style: 'width:130px' });
  const phoneInput = el('input', { class: 'input num', placeholder: '手机号（11 位）', style: 'width:165px' });
  const addPosSel = el('select', { class: 'select', 'aria-label': '初始岗位' });
  const fileInput = el('input', { type: 'file', accept: '.xlsx,.csv,.txt', class: 'sr-only' });
  const fileLabel = el('span', { class: 'muted' }, '未选择文件（.xlsx / .csv）');
  let chosenFile = null;
  fileInput.addEventListener('change', () => {
    chosenFile = fileInput.files[0] || null;
    fileLabel.textContent = chosenFile ? `已选：${chosenFile.name}` : '未选择文件（.xlsx / .csv）';
  });

  function renderUsers() {
    const kw = uKw.value;
    const pv = uPos.value;
    const sv = uSt.value;
    const filtered = allUsers.filter(u => {
      if (sv && u.status !== sv) return false;
      const posName = u.position || (u.system || u.username === 'admin' ? '校长' : '');
      if (pv === '__none__' && posName) return false;
      if (pv && pv !== '__none__' && posName !== pv) return false;
      return matchKw(kw, u.username, u.name, posName);
    });
    uMeta.textContent = filtered.length === allUsers.length ? `共 ${allUsers.length} 人` : `显示 ${filtered.length} / ${allUsers.length} 人`;
    if (!filtered.length) {
      tableWrap.replaceChildren(emptyState('user-cog', '没有匹配的员工', '尝试清空或调整筛选条件'));
      return;
    }

    const rows = filtered.map(u => {
      const stPill = {
        active: pill('在职', 'ok'),
        pending: pill('待激活', 'warn'),
        disabled: pill('已停用', 'danger'),
      }[u.status] || pill(u.status, 'neutral');

      if (u.system || u.username === 'admin') {
        return el('tr', {},
          el('td', { class: 'num' }, el('strong', {}, u.username)),
          el('td', {}, u.name),
          el('td', {}, u.position || '校长'),
          el('td', {}, stPill),
          el('td', { class: 'muted' }, '系统账号受保护（请在本机通过 deploy/reset-admin.js 重置）')
        );
      }

      const sel = el('select', { class: 'select select-sm', 'aria-label': `${u.name} 的岗位` },
        assignable.length
          ? assignable.map(p => el('option', { value: p.id, selected: p.name === u.position }, p.name))
          : el('option', { value: '' }, '请先新建岗位')
      );

      return el('tr', {},
        el('td', { class: 'num' }, u.username),
        el('td', {}, el('strong', {}, u.name)),
        el('td', {}, u.position || el('span', { class: 'muted' }, '未分配')),
        el('td', {}, stPill),
        el('td', { class: 'nowrap' }, el('div', { class: 'row', style: 'gap:6px' },
          sel,
          u.status === 'pending' ? btn('激活', {
            size: 'sm', disabled: !assignable.length,
            onClick: async () => {
              try { await api('/api/users/set', { id: u.id, action: 'activate', position_id: Number(sel.value) }); toast(`已激活 ${u.name}`, 'ok'); reload(); }
              catch (e) { toast(e.message, 'err'); }
            },
          }) : null,
          u.status !== 'pending' ? btn('改岗位', {
            size: 'sm', variant: 'outline', disabled: !assignable.length,
            onClick: async () => {
              try { await api('/api/users/set', { id: u.id, action: 'setpos', position_id: Number(sel.value) }); toast('岗位已更新', 'ok'); reload(); }
              catch (e) { toast(e.message, 'err'); }
            },
          }) : null,
          u.status === 'active' ? btn('停用', {
            size: 'sm', variant: 'destructive-outline',
            onClick: async () => {
              const ok = await askConfirm('停用该员工？', `${u.name}（${u.username}）停用后现有登录会话将立即失效。`, { danger: true, ok: '确认停用' });
              if (!ok) return;
              try { await api('/api/users/set', { id: u.id, action: 'disable' }); toast('已停用', 'ok'); reload(); }
              catch (e) { toast(e.message, 'err'); }
            },
          }) : null,
          u.status === 'disabled' ? btn('启用', {
            size: 'sm', variant: 'outline',
            onClick: async () => {
              try { await api('/api/users/set', { id: u.id, action: 'enable' }); toast('已重新启用', 'ok'); reload(); }
              catch (e) { toast(e.message, 'err'); }
            },
          }) : null,
          btn('重置密码', {
            size: 'sm', variant: 'ghost',
            onClick: async () => {
              const ok = await askConfirm('重置员工密码？', `将为 ${u.name} 生成强随机临时密码并立即注销其已登录设备。`, { danger: true, ok: '确认重置' });
              if (!ok) return;
              try {
                const r = await api('/api/users/reset-pass', { id: u.id });
                await showSecretDialog('密码已重置', `新密码仅显示这一次，请立即转交 ${u.name}：`, r.password, '员工下次登录后会被强制要求修改密码。');
              } catch (e) { toast(e.message, 'err'); }
            },
          })
        ))
      );
    });

    tableWrap.replaceChildren(el('div', { class: 'table-wrap' }, el('table', { class: 'tbl' },
      el('thead', {}, el('tr', {}, el('th', {}, '账号'), el('th', {}, '姓名'), el('th', {}, '当前岗位'), el('th', {}, '状态'), el('th', {}, '分配与操作'))),
      el('tbody', {}, rows)
    )));
  }

  async function reload() {
    const j = await api('/api/users');
    allUsers = j.users || [];
    assignable = (j.positions || []).filter(p => !p.system);
    addPosSel.replaceChildren(
      el('option', { value: '' }, '待激活（先不分岗）'),
      ...assignable.map(p => el('option', { value: p.id }, p.name))
    );
    fillSelect(uPos, '全部岗位', (j.positions || []).map(p => p.name), [['__none__', '未分配']]);
    renderUsers();
  }

  uKw.addEventListener('input', renderUsers);
  [uPos, uSt].forEach(s => s.addEventListener('change', renderUsers));

  const addBtn = btn('添加员工', {
    iconName: 'plus',
    onClick: async () => {
      addBtn.disabled = true;
      try {
        const r = await api('/api/users/add', {
          name: nameInput.value.trim(),
          phone: phoneInput.value.trim(),
          position_id: addPosSel.value ? Number(addPosSel.value) : undefined,
        });
        nameInput.value = ''; phoneInput.value = ''; addPosSel.value = '';
        await reload();
        await showSecretDialog('员工已创建', `${r.msg}。账号：${r.username}`, r.initpass, '初始密码为手机号后 6 位，首次登录强制修改。');
      } catch (e) { toast(e.message, 'err'); }
      finally { addBtn.disabled = false; }
    },
  });

  const impBtn = btn('开始导入', {
    onClick: async () => {
      const f = chosenFile || fileInput.files[0];
      if (!f) { toast('请先选择文件', 'warn'); return; }
      impBtn.disabled = true;
      rep.replaceChildren(el('p', { class: 'muted' }, '正在导入员工…'));
      try {
        const b64 = await readFileB64(f);
        const rr = await api('/api/users/import', { filename: f.name, b64 });
        const warns = rr.warnings || [];
        const errs = rr.errors || [];
        rep.replaceChildren(
          el('strong', {}, `成功导入 ${rr.ok} 人（直接激活 ${rr.activated} 人，文件共 ${rr.total} 行）`),
          el('div', { class: 'muted' }, rr.msg),
          ...warns.map(x => el('div', { class: 'text-warn', style: 'font-size:var(--text-sm)' }, `第 ${x.row} 行（提示）：${x.msg}`)),
          ...errs.slice(0, 200).map(x => el('div', { class: 'text-danger', style: 'font-size:var(--text-sm)' }, `第 ${x.row} 行（跳过）：${x.msg}`))
        );
        await reload();
      } catch (e) { rep.replaceChildren(el('div', { class: 'text-danger' }, e.message)); }
      finally { impBtn.disabled = false; }
    },
  });

  const tplLink = el('a', { href: '/api/users/template', class: 'btn', 'data-variant': 'outline', style: 'text-decoration:none' }, '下载员工模板');

  m.append(
    pageHeader('员工管理', '账号为手机号，初始密码为后 6 位且首登强制改密；停用或重置密码会立即踢掉旧会话', tplLink),
    el('div', { class: 'grid-2', style: 'margin-bottom:16px' },
      el('section', { class: 'panel stack-sm' },
        el('h2', { class: 'panel-title' }, '新增员工'),
        el('div', { class: 'row' }, nameInput, phoneInput, addPosSel, addBtn)
      ),
      el('section', { class: 'panel stack-sm' },
        el('h2', { class: 'panel-title' }, 'Excel 批量导入'),
        el('div', { class: 'row' }, fileInput, btn('选择文件', { variant: 'outline', iconName: 'upload', onClick: () => fileInput.click() }), impBtn, fileLabel),
        el('p', { class: 'field-hint', style: 'margin:0' }, '岗位列填写已有岗位名则直接激活；留空或不存在则建为待激活。'),
        rep
      )
    ),
    el('section', { class: 'panel' },
      el('h2', { class: 'panel-title', style: 'margin-bottom:12px' }, '员工列表'),
      el('div', { class: 'filter-bar' },
        uKw, uPos, uSt,
        btn('重置', { size: 'sm', variant: 'ghost', onClick: () => { uKw.value = ''; uPos.value = ''; uSt.value = ''; renderUsers(); } }),
        uMeta
      ),
      tableWrap
    )
  );
  await reload();
}

export async function positions(m) {
  const editorWrap = el('div');
  const listWrap = el('div');
  autoList(editorWrap, 180);
  let data = null;

  function openEditor(pos) {
    const perms = new Set(pos ? pos.perms : []);
    const name = el('input', { class: 'input', value: pos ? pos.name : '', placeholder: '如 副校长 / 前台 / 宿管', style: 'min-width:220px' });
    const rName = 'scope-' + (pos ? pos.id : 'new');
    const isAll = el('input', { type: 'radio', name: rName, checked: !pos || pos.scope.type === 'all' });
    const isCls = el('input', { type: 'radio', name: rName, checked: !!(pos && pos.scope.type === 'classes') });
    const classes = el('input', { class: 'input', value: pos && pos.scope.classes ? pos.scope.classes.join(', ') : '', placeholder: '临床一班, 临床二班', style: 'min-width:240px', disabled: !isCls.checked });
    isAll.addEventListener('change', () => { classes.disabled = true; });
    isCls.addEventListener('change', () => { classes.disabled = false; classes.focus(); });

    const grid = el('div');
    const PL = data.permList || [];
    for (const g of data.groups || []) {
      const items = PL.filter(p => p.g === g);
      if (!items.length) continue;
      const boxes = items.map(p => el('input', { type: 'checkbox', value: p.k, checked: perms.has(p.k) }));
      const toggle = btn(boxes.every(b => b.checked) ? '清空' : '全选', {
        size: 'sm', variant: 'ghost',
        onClick: () => {
          const allOn = boxes.every(b => b.checked);
          boxes.forEach(b => { b.checked = !allOn; });
          toggle.textContent = allOn ? '全选' : '清空';
        },
      });
      boxes.forEach(b => b.addEventListener('change', () => { toggle.textContent = boxes.every(x => x.checked) ? '清空' : '全选'; }));
      grid.append(el('div', { class: 'perm-row' },
        el('div', { class: 'perm-group-name' }, g),
        el('div', { class: 'perm-items' }, ...items.map((p, i) => el('label', { class: 'check-label' }, boxes[i], p.t))),
        toggle
      ));
    }

    const card = el('section', { class: 'panel stack-sm', style: 'margin-bottom:16px' },
      el('div', { class: 'panel-head', style: 'margin-bottom:0' },
        el('h2', { class: 'panel-title' }, pos ? `编辑岗位：${pos.name}` : '新建岗位')
      ),
      el('div', { class: 'row' }, el('label', {}, '岗位名：'), name),
      grid,
      el('div', { class: 'row' },
        el('span', { style: 'font-weight:500' }, '数据范围：'),
        el('label', { class: 'check-label' }, isAll, '全部学生'),
        el('label', { class: 'check-label' }, isCls, '仅指定班级'),
        classes
      ),
      el('div', { class: 'row' },
        btn('保存岗位', {
          onClick: async () => {
            if (!name.value.trim()) { toast('请填写岗位名', 'warn'); return; }
            const chosen = [...grid.querySelectorAll('input:checked')].map(i => i.value);
            const scope = isCls.checked
              ? { type: 'classes', classes: classes.value.split(/[,，、]/).map(x => x.trim()).filter(Boolean) }
              : { type: 'all' };
            try {
              await api('/api/positions/save', { id: pos ? pos.id : undefined, name: name.value.trim(), perms: chosen, scope });
              toast('岗位已保存', 'ok');
              editorWrap.replaceChildren();
              reload();
            } catch (e) { toast(e.message, 'err'); }
          },
        }),
        btn('取消', { variant: 'outline', onClick: () => editorWrap.replaceChildren() }),
        pos && !pos.system ? btn('删除岗位', {
          variant: 'destructive-outline',
          onClick: async () => {
            const ok = await askConfirm('删除岗位？', `「${pos.name}」（需先移走该岗位上的全部员工）`, { danger: true, ok: '确认删除' });
            if (!ok) return;
            try { await api('/api/positions/delete', { id: pos.id }); toast('已删除', 'ok'); editorWrap.replaceChildren(); reload(); }
            catch (e) { toast(e.message, 'err'); }
          },
        }) : null
      )
    );
    editorWrap.replaceChildren(card);
    pageEnter(card);
  }

  async function reload() {
    data = await api('/api/positions');
    const rows = (data.positions || []).map(p => el('tr', {},
      el('td', {}, el('strong', {}, p.name)),
      el('td', { class: 'num' }, `${p.perms.length} 项`),
      el('td', {}, p.scope.type === 'all' ? '全部学生' : `班级：${(p.scope.classes || []).join('、') || '无（仅未分班）'}`),
      el('td', {}, p.system ? el('span', { class: 'muted' }, '系统岗位') : btn('编辑', { size: 'sm', variant: 'outline', onClick: () => openEditor(p) }))
    ));
    listWrap.replaceChildren(el('section', { class: 'panel' },
      el('div', { class: 'table-wrap' }, el('table', { class: 'tbl' },
        el('thead', {}, el('tr', {}, el('th', {}, '岗位'), el('th', {}, '权限数'), el('th', {}, '数据范围'), el('th', {}, '操作'))),
        el('tbody', {}, rows)
      ))
    ));
  }

  m.append(
    pageHeader('岗位权限', '自定义岗位 = 勾选权限点 + 选择数据范围；「校长」为系统岗位不可修改', btn('新建岗位', { iconName: 'plus', onClick: () => openEditor(null) })),
    editorWrap,
    listWrap
  );
  await reload();
}

export async function audit(m) {
  const canExport = has('report.export');
  const limitSel = el('select', { class: 'select select-sm', 'aria-label': '显示条数' },
    ...[200, 500, 1000, 2000].map(n => el('option', { value: n, selected: n === 500 }, `最近 ${n} 条`))
  );
  const filterInput = el('input', { type: 'search', class: 'input input-sm filter-kw', placeholder: '筛选操作人、动作、对象或明细…', 'aria-label': '筛选审计日志' });
  const actSel = el('select', { class: 'select select-sm', 'aria-label': '按动作筛选' }, el('option', { value: '' }, '全部动作'));
  const actorSel = el('select', { class: 'select select-sm', 'aria-label': '按操作人筛选' }, el('option', { value: '' }, '全部操作人'));
  const countMeta = el('span', { class: 'filter-meta num' }, '');
  const wrap = el('div');
  let allRows = [];

  const actorLabel = (r) => (r.user_name && r.user_name !== r.user ? `${r.user_name}（${r.user}）` : (r.user || '—'));

  function render() {
    const kw = filterInput.value;
    const av = actSel.value;
    const uv = actorSel.value;
    const rows = allRows.filter(r => {
      if (av && r.action !== av) return false;
      if (uv && r.user !== uv) return false;
      return matchKw(kw, r.user, r.user_name, r.action, r.target, r.detail);
    });
    countMeta.textContent = allRows.length
      ? (rows.length === allRows.length ? `共 ${allRows.length} 条` : `显示 ${rows.length} / ${allRows.length} 条`)
      : '';
    if (!rows.length) {
      wrap.replaceChildren(emptyState('scroll-text', '暂无匹配审计记录'));
      return;
    }
    wrap.replaceChildren(el('div', { class: 'table-wrap' }, el('table', { class: 'tbl' },
      el('thead', {}, el('tr', {}, el('th', {}, '时间（北京时间）'), el('th', {}, '操作人'), el('th', {}, '动作'), el('th', {}, '对象'), el('th', {}, '明细'))),
      el('tbody', {}, rows.map(r => el('tr', {},
        el('td', { class: 'num muted nowrap' }, fmtDT(r.at)),
        el('td', { class: 'nowrap' }, actorLabel(r)),
        el('td', { class: 'nowrap' }, el('strong', {}, r.action)),
        el('td', { class: 'num muted nowrap' }, r.target || ''),
        el('td', { class: 'muted' }, r.detail || '')
      )))
    )));
  }

  async function reload() {
    const j = await api('/api/audit?limit=' + encodeURIComponent(limitSel.value));
    allRows = j.rows || [];
    fillSelect(actSel, '全部动作', [...new Set(allRows.map(r => r.action).filter(Boolean))].sort());
    const actorMap = new Map();
    for (const r of allRows) {
      if (r.user && !actorMap.has(r.user)) actorMap.set(r.user, actorLabel(r));
    }
    fillSelect(actorSel, '全部操作人', [...actorMap.entries()]);
    render();
  }

  limitSel.addEventListener('change', reload);
  filterInput.addEventListener('input', render);
  [actSel, actorSel].forEach(s => s.addEventListener('change', render));

  const exportBtn = canExport ? btn('导出 CSV', {
    variant: 'outline', iconName: 'download',
    onClick: async () => {
      try { await downloadFile('/api/audit?format=csv&limit=2000', '审计日志.csv'); toast('已开始下载', 'ok'); }
      catch (e) { toast(e.message, 'err'); }
    },
  }) : null;

  m.append(
    pageHeader('审计日志', '关键操作自动留痕，身份证号已脱敏，只增不改', exportBtn),
    el('section', { class: 'panel' },
      el('div', { class: 'filter-bar' },
        filterInput, actSel, actorSel, limitSel,
        btn('重置', { size: 'sm', variant: 'ghost', onClick: () => { filterInput.value = ''; actSel.value = ''; actorSel.value = ''; render(); } }),
        countMeta
      ),
      wrap
    )
  );
  await reload();
}
