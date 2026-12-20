// 系统管理：员工管理（待激活置顶/改名/导入预览）、岗位权限（5 套预设模板/高危标注/班级勾选）、审计日志
import {
  api, state, has, fmtDT, downloadFile, readFileB64, getClasses, getHashParams, onDataChange,
} from '../api.js';
import {
  el, btn, pill, pageHeader, askConfirm, showSecretDialog, openDialog,
  toast, fillSelect, matchKw, formatAuditDetail, runAction, truncatedNotice,
} from '../ui.js';
import { createDataTable, densityButton } from '../table.js';
import { autoList, pageEnter } from '../fx.js';

function colLetter(i) {
  let n = i;
  let s = '';
  while (n >= 0) {
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26) - 1;
  }
  return s;
}

const DANGER_PERMS = new Set(['fee.edit', 'deposit.refund', 'score.edit', 'admin.users', 'admin.positions', 'audit.view']);

const ROLE_PRESETS = [
  {
    name: '前台接待',
    desc: '刷卡报到、核对信息、看考勤与代请假',
    perms: ['student.view', 'student.edit', 'att.view', 'leave.record'],
  },
  {
    name: '财务出纳',
    desc: '登记与修改缴费、退押金、看报表与对账导出',
    perms: ['student.view', 'fee.record', 'fee.edit', 'deposit.refund', 'report.view', 'report.export'],
  },
  {
    name: '宿管后勤',
    desc: '建楼分宿、发物资发书、离校核验与报表',
    perms: ['student.view', 'dorm.manage', 'dorm.assign', 'supply.record', 'book.give', 'depart.process', 'report.view'],
  },
  {
    name: '班主任',
    desc: '管理所带班级学生、考勤补卡、请假销假与成绩',
    perms: ['student.view', 'student.edit', 'att.view', 'att.manual', 'leave.record', 'leave.close', 'score.view', 'score.import', 'score.edit', 'report.view'],
    hintClasses: true,
  },
  {
    name: '副校长',
    desc: '拥有全部业务与管理权限（不含系统设置与备份）',
    all: true,
  },
];

export async function users(m) {
  const hp = getHashParams();
  const rep = el('div', { class: 'stack-sm' });
  const uKw = el('input', { type: 'search', class: 'input input-sm filter-kw', placeholder: '搜索账号、姓名或岗位…', 'aria-label': '搜索员工' });
  const uPos = el('select', { class: 'select select-sm', 'aria-label': '按岗位筛选员工' }, el('option', { value: '' }, '全部岗位'));
  const uSt = el('select', { class: 'select select-sm', 'aria-label': '按状态筛选员工' },
    el('option', { value: '' }, '全部状态'),
    el('option', { value: 'pending', selected: hp.get('status') === 'pending' }, '待激活'),
    el('option', { value: 'active', selected: hp.get('status') === 'active' }, '在职'),
    el('option', { value: 'disabled', selected: hp.get('status') === 'disabled' }, '已停用')
  );
  const uMeta = el('span', { class: 'filter-meta num' }, '');
  let allUsers = [];
  let assignable = [];
  const nameInput = el('input', { class: 'input', placeholder: '真实姓名', style: 'width:130px' });
  const phoneInput = el('input', { class: 'input num', placeholder: '手机号（11 位）', style: 'width:165px' });
  const addPosSel = el('select', { class: 'select', 'aria-label': '初始岗位' });
  const fileInput = el('input', { type: 'file', accept: '.xlsx,.csv,.txt', class: 'sr-only' });

  function openRenameDialog(u) {
    const inp = el('input', { class: 'input', value: u.name || '', maxlength: 50, placeholder: '输入真实显示姓名' });
    openDialog({
      title: `修改显示姓名`,
      description: `账号：${u.username}（仅修改显示名，不影响登录账号与密码）`,
      content: el('div', { class: 'field' }, el('label', {}, '显示姓名'), inp),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '保存',
          variant: 'primary',
          onClick: async ({ event }) => {
            const v = inp.value.trim();
            if (!v) { toast('姓名不能为空', 'warn'); return false; }
            const r = await runAction(event && event.currentTarget, () => api('/api/users/rename', { id: u.id, name: v }), { okMsg: '姓名已更新' });
            if (r === undefined) return false;
            if (state.me && u.id === state.me.id) {
              state.me.name = r.name;
              if (state.onUserUpdated) state.onUserUpdated();
            }
            reload(true);
          },
        },
      ],
    });
    setTimeout(() => { inp.focus(); inp.select(); }, 30);
  }

  async function openUserImportWizard(file) {
    let b64;
    let pv;
    try {
      b64 = await readFileB64(file);
      pv = await api('/api/users/import/preview', { filename: file.name, b64 });
    } catch (e) { toast(e.message, 'err'); return; }

    const headers = pv.headers || [];
    const makeSel = (label, initIdx, required) => {
      const sel = el('select', { class: 'select select-sm', 'aria-label': label },
        !required ? el('option', { value: -1 }, '（不导入该列）') : el('option', { value: -1 }, '— 请选择列 —'),
        ...headers.map((h, i) => el('option', { value: i, selected: i === initIdx }, `${colLetter(i)} 列：${h || '(空表头)'}`))
      );
      return sel;
    };
    const sName = makeSel('姓名列', pv.autoMap.name, true);
    const sPhone = makeSel('手机号列', pv.autoMap.phone, true);
    const sPos = makeSel('岗位列', pv.autoMap.position, false);
    const checkWrap = el('div', { class: 'stack-sm' });
    const getMap = () => ({ name: Number(sName.value), phone: Number(sPhone.value), position: Number(sPos.value) });

    async function runDry() {
      const mp = getMap();
      if (mp.name < 0 || mp.phone < 0) { toast('请先指定「姓名」和「手机号」列', 'warn'); return; }
      checkWrap.replaceChildren(el('span', { class: 'muted' }, '正在预检校验…'));
      try {
        const r = await api('/api/users/import', { filename: file.name, b64, map: mp, dry_run: true });
        checkWrap.replaceChildren(
          el('div', { class: 'notice', 'data-tone': (r.errors && r.errors.length) ? 'warn' : 'info' },
            el('span', {}, `预检完成：可导入 ${r.ok} 人（直接激活 ${r.activated} 人），跳过错误 ${(r.errors || []).length} 条，提示 ${(r.warnings || []).length} 条（共 ${r.total} 行）`)
          ),
          ...(r.warnings || []).slice(0, 8).map(x => el('div', { class: 'text-warn', style: 'font-size:12.5px' }, `第 ${x.row} 行：${x.msg}`)),
          ...(r.errors || []).slice(0, 12).map(x => el('div', { class: 'text-danger', style: 'font-size:12.5px' }, `第 ${x.row} 行：${x.msg}`))
        );
      } catch (e) { checkWrap.replaceChildren(el('div', { class: 'text-danger' }, e.message)); }
    }

    const previewTbl = el('div', { class: 'table-wrap', style: 'max-height:190px;overflow:auto' },
      el('table', { class: 'tbl' },
        el('thead', {}, el('tr', {}, ...headers.map((h, i) => el('th', {}, `${colLetter(i)} · ${h || '(空)'}`)))),
        el('tbody', {}, ...(pv.sampleRows || []).slice(0, 5).map(row => el('tr', {}, ...headers.map((_, i) => el('td', { class: 'nowrap' }, row[i] || '')))))
      )
    );

    openDialog({
      title: `员工导入预览：${file.name}`,
      description: `共检测到 ${pv.totalRows} 行数据。请核对列映射后先预检，再正式导入。`,
      size: 'lg',
      content: el('div', { class: 'stack-sm' },
        el('div', { class: 'row', style: 'gap:12px;flex-wrap:wrap' },
          el('label', { class: 'field', style: 'min-width:170px;flex:1' }, el('span', {}, '姓名（必填）'), sName),
          el('label', { class: 'field', style: 'min-width:170px;flex:1' }, el('span', {}, '手机号（必填）'), sPhone),
          el('label', { class: 'field', style: 'min-width:170px;flex:1' }, el('span', {}, '岗位（可选）'), sPos)
        ),
        previewTbl,
        el('div', { class: 'row' }, btn('预检数据（不写入）', { size: 'sm', variant: 'outline', iconName: 'search', onClick: runDry })),
        checkWrap
      ),
      actions: [
        { label: '取消', variant: 'outline' },
        {
          label: '正式导入',
          variant: 'primary',
          iconName: 'upload',
          onClick: async ({ event }) => {
            const mp = getMap();
            if (mp.name < 0 || mp.phone < 0) { toast('请先指定「姓名」和「手机号」列', 'warn'); return false; }
            const rr = await runAction(event && event.currentTarget, () => api('/api/users/import', { filename: file.name, b64, map: mp }), {
              okMsg: res => `成功导入 ${res.ok} 人（直接激活 ${res.activated} 人）`,
            });
            if (rr === undefined) return false;
            rep.replaceChildren(
              el('strong', {}, `上次导入：成功 ${rr.ok} 人（直接激活 ${rr.activated} 人 / 共 ${rr.total} 行）`),
              el('div', { class: 'muted', style: 'font-size:12.5px' }, rr.msg || ''),
              ...(rr.warnings || []).slice(0, 10).map(x => el('div', { class: 'text-warn', style: 'font-size:12.5px' }, `第 ${x.row} 行：${x.msg}`)),
              ...(rr.errors || []).slice(0, 20).map(x => el('div', { class: 'text-danger', style: 'font-size:12.5px' }, `第 ${x.row} 行：${x.msg}`))
            );
            reload(true);
          },
        },
      ],
    });
    if (pv.autoMap.name >= 0 && pv.autoMap.phone >= 0) runDry();
  }

  fileInput.addEventListener('change', () => {
    const f = fileInput.files[0];
    fileInput.value = '';
    if (f) openUserImportWizard(f);
  });

  const dt = createDataTable({
    emptyIcon: 'user-cog',
    emptyTitle: '没有匹配的员工',
    emptyDesc: '尝试清空或调整筛选条件',
    pageSize: 50,
    columns: [
      { key: 'username', label: '账号', sortable: true, class: 'num nowrap', render: u => (u.system || u.username === 'admin') ? el('strong', {}, u.username) : u.username },
      {
        key: 'name', label: '姓名', sortable: true, class: 'nowrap',
        render: u => {
          const isSys = !!(u.system || u.username === 'admin');
          const canRename = !isSys || (state.me && (state.me.system || state.me.id === u.id));
          return el('div', { class: 'row', style: 'gap:6px;align-items:center' },
            el('strong', {}, u.name),
            canRename ? btn('', { size: 'icon-sm', variant: 'ghost', iconName: 'pencil', title: '修改显示姓名', ariaLabel: `修改 ${u.name} 的姓名`, onClick: () => openRenameDialog(u) }) : null
          );
        },
      },
      { key: 'position', label: '当前岗位', sortable: true, render: u => u.position || ((u.system || u.username === 'admin') ? '校长' : el('span', { class: 'muted' }, '未分配')) },
      {
        key: 'status', label: '状态', sortable: true,
        render: u => ({
          active: pill('在职', 'ok'),
          pending: pill('待激活', 'warn'),
          disabled: pill('已停用', 'danger'),
        }[u.status] || pill(u.status, 'neutral')),
      },
      {
        key: 'actions', label: '分配与操作', class: 'nowrap',
        render: u => {
          if (u.system || u.username === 'admin') {
            return el('span', { class: 'muted', style: 'font-size:12.5px' }, '系统账号受保护（改密请点左下角或本机 reset-admin.js）');
          }
          const sel = el('select', { class: 'select select-sm', 'aria-label': `${u.name} 的岗位` },
            assignable.length
              ? assignable.map(p => el('option', { value: p.id, selected: p.name === u.position }, p.name))
              : el('option', { value: '' }, '请先新建岗位')
          );
          return el('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap' },
            sel,
            u.status === 'pending' ? btn('激活', {
              size: 'sm', disabled: !assignable.length,
              onClick: async (ev) => {
                const res = await runAction(ev.currentTarget, () => api('/api/users/set', { id: u.id, action: 'activate', position_id: Number(sel.value) }), { okMsg: `已激活 ${u.name}` });
                if (res !== undefined) reload(true);
              },
            }) : null,
            u.status !== 'pending' ? btn('改岗位', {
              size: 'sm', variant: 'outline', disabled: !assignable.length,
              onClick: async (ev) => {
                const res = await runAction(ev.currentTarget, () => api('/api/users/set', { id: u.id, action: 'setpos', position_id: Number(sel.value) }), { okMsg: '岗位已更新' });
                if (res !== undefined) reload(true);
              },
            }) : null,
            u.status === 'active' ? btn('停用', {
              size: 'sm', variant: 'destructive-outline',
              onClick: async (ev) => {
                const btnEl = ev.currentTarget;
                const ok = await askConfirm('停用该员工？', `${u.name}（${u.username}）停用后现有登录会话将立即失效。`, { danger: true, ok: '确认停用' });
                if (!ok) return;
                const res = await runAction(btnEl, () => api('/api/users/set', { id: u.id, action: 'disable' }), { okMsg: '已停用' });
                if (res !== undefined) reload(true);
              },
            }) : null,
            u.status === 'disabled' ? btn('启用', {
              size: 'sm', variant: 'outline',
              onClick: async (ev) => {
                const res = await runAction(ev.currentTarget, () => api('/api/users/set', { id: u.id, action: 'enable' }), { okMsg: '已重新启用' });
                if (res !== undefined) reload(true);
              },
            }) : null,
            btn('重置密码', {
              size: 'sm', variant: 'ghost',
              onClick: async (ev) => {
                const btnEl = ev.currentTarget;
                const ok = await askConfirm('重置员工密码？', `将为 ${u.name} 生成强随机临时密码并立即注销其已登录设备。`, { danger: true, ok: '确认重置' });
                if (!ok) return;
                const r = await runAction(btnEl, () => api('/api/users/reset-pass', { id: u.id }));
                if (r !== undefined) {
                  await showSecretDialog('密码已重置', `新密码仅显示这一次，请立即转交 ${u.name}：`, r.password, '员工下次登录后会被强制要求修改密码。');
                }
              },
            })
          );
        },
      },
    ],
  });

  function renderUsers() {
    const kw = uKw.value;
    const pv = uPos.value;
    const sv = uSt.value;
    const order = { pending: 0, active: 1, disabled: 2 };
    const filtered = allUsers
      .filter(u => {
        if (sv && u.status !== sv) return false;
        const posName = u.position || (u.system || u.username === 'admin' ? '校长' : '');
        if (pv === '__none__' && posName) return false;
        if (pv && pv !== '__none__' && posName !== pv) return false;
        return matchKw(kw, u.username, u.name, posName);
      })
      .sort((a, b) => {
        const oa = order[a.status] ?? 9;
        const ob = order[b.status] ?? 9;
        if (oa !== ob) return oa - ob;
        if ((a.system ? 1 : 0) !== (b.system ? 1 : 0)) return (b.system ? 1 : 0) - (a.system ? 1 : 0);
        return a.id - b.id;
      });
    const pendN = allUsers.filter(u => u.status === 'pending').length;
    uMeta.textContent = (filtered.length === allUsers.length ? `共 ${allUsers.length} 人` : `显示 ${filtered.length} / ${allUsers.length} 人`) + (pendN ? ` · 待激活 ${pendN} 人` : '');
    dt.setRows(filtered);
  }

  async function reload(silent = false) {
    const j = await api('/api/users', undefined, 'GET', { silent });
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
      const r = await runAction(addBtn, () => api('/api/users/add', {
        name: nameInput.value.trim(),
        phone: phoneInput.value.trim(),
        position_id: addPosSel.value ? Number(addPosSel.value) : undefined,
      }));
      if (r === undefined) return;
      nameInput.value = ''; phoneInput.value = ''; addPosSel.value = '';
      await reload(true);
      await showSecretDialog('员工已创建', `${r.msg}。账号：${r.username}`, r.initpass, '初始密码为手机号后 6 位，首次登录强制修改。');
    },
  });

  const tplLink = btn('下载员工模板', {
    variant: 'outline', iconName: 'download',
    onClick: () => downloadFile('/api/users/template', '员工导入模板.xlsx').catch(e => toast(e.message, 'err')),
  });

  m.append(
    pageHeader('员工管理', '待激活员工自动置顶；账号为手机号、首登强制改密；支持修改显示姓名与 Excel 预览预检导入', tplLink),
    el('div', { class: 'grid-2', style: 'margin-bottom:16px' },
      el('section', { class: 'panel stack-sm' },
        el('h2', { class: 'panel-title' }, '新增员工'),
        el('div', { class: 'row', style: 'flex-wrap:wrap' }, nameInput, phoneInput, addPosSel, addBtn)
      ),
      el('section', { class: 'panel stack-sm' },
        el('h2', { class: 'panel-title' }, 'Excel 批量导入（含预检）'),
        el('div', { class: 'row' },
          fileInput,
          btn('选择文件并预览', { variant: 'outline', iconName: 'upload', onClick: () => fileInput.click() }),
          el('span', { class: 'muted', style: 'font-size:12.5px' }, '支持 .xlsx / .csv')
        ),
        el('p', { class: 'field-hint', style: 'margin:0' }, '岗位列填写已有岗位名则直接激活；留空或不存在则建为待激活。'),
        rep
      )
    ),
    el('section', { class: 'panel' },
      el('div', { class: 'row-between', style: 'margin-bottom:12px' },
        el('h2', { class: 'panel-title', style: 'margin:0' }, '员工列表'),
        densityButton()
      ),
      el('div', { class: 'filter-bar' },
        uKw, uPos, uSt,
        btn('重置', { size: 'sm', variant: 'ghost', className: 'btn-reset', onClick: () => { uKw.value = ''; uPos.value = ''; uSt.value = ''; renderUsers(); } }),
        uMeta
      ),
      dt.el
    )
  );
  const unsub = onDataChange(['users'], () => reload(true));
  state.cleanup = () => unsub();
  await reload(false);
}

export async function positions(m) {
  const editorWrap = el('div');
  const listWrap = el('div');
  autoList(editorWrap, 180);
  let data = null;
  let knownClasses = [];

  function openEditor(pos) {
    const perms = new Set(pos ? pos.perms : []);
    const name = el('input', { class: 'input', value: pos ? pos.name : '', placeholder: '如 副校长 / 前台 / 宿管', style: 'min-width:220px' });
    const rName = 'scope-' + (pos ? pos.id : 'new');
    const isAll = el('input', { type: 'radio', name: rName, checked: !pos || pos.scope.type === 'all' });
    const isCls = el('input', { type: 'radio', name: rName, checked: !!(pos && pos.scope.type === 'classes') });

    const selectedClasses = new Set(pos && pos.scope.type === 'classes' ? (pos.scope.classes || []) : []);
    const allClassChoices = [...new Set([...knownClasses, ...selectedClasses])].sort((a, b) => a.localeCompare(b, 'zh-CN'));
    const clsBoxWrap = el('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap' });
    const newClsInput = el('input', { class: 'input input-sm', placeholder: '输入新班级名（支持逗号分隔）', style: 'width:220px' });
    const clsPanel = el('div', { class: 'stack-sm', style: 'padding:10px 12px;border:1px solid var(--border);border-radius:var(--radius);background:var(--muted)', hidden: !isCls.checked });

    function renderClassChips() {
      if (!allClassChoices.length) {
        clsBoxWrap.replaceChildren(el('span', { class: 'muted', style: 'font-size:12.5px' }, '暂无已有班级，可在下方直接添加'));
        return;
      }
      clsBoxWrap.replaceChildren(...allClassChoices.map(cn => {
        const on = selectedClasses.has(cn);
        return el('button', {
          type: 'button',
          class: on ? 'qp-btn is-active' : 'qp-btn',
          onclick: () => {
            if (selectedClasses.has(cn)) selectedClasses.delete(cn);
            else selectedClasses.add(cn);
            renderClassChips();
          },
        }, cn);
      }));
    }
    const addNewClass = () => {
      const parts = newClsInput.value.split(/[,，、\s]+/).map(x => x.trim()).filter(Boolean);
      if (!parts.length) return;
      for (const p of parts) {
        if (!allClassChoices.includes(p)) allClassChoices.push(p);
        selectedClasses.add(p);
      }
      allClassChoices.sort((a, b) => a.localeCompare(b, 'zh-CN'));
      newClsInput.value = '';
      renderClassChips();
    };
    newClsInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addNewClass(); } });
    clsPanel.append(
      el('div', { class: 'muted', style: 'font-size:12.5px' }, '点击选择允许查看/操作的班级（未勾选时仅能看到未分班学生）：'),
      clsBoxWrap,
      el('div', { class: 'row', style: 'gap:6px' }, newClsInput, btn('添加班级', { size: 'sm', variant: 'outline', iconName: 'plus', onClick: addNewClass }))
    );
    renderClassChips();

    isAll.addEventListener('change', () => { clsPanel.hidden = true; });
    isCls.addEventListener('change', () => { clsPanel.hidden = false; });

    const grid = el('div');
    const allBoxes = new Map();
    const rowToggles = [];
    const PL = data.permList || [];
    const myPerms = new Set((state.me && state.me.perms) || []);
    const isSysMe = !!(state.me && state.me.system);

    for (const g of data.groups || []) {
      const items = PL.filter(p => p.g === g);
      if (!items.length) continue;
      const boxes = items.map(p => {
        const cb = el('input', { type: 'checkbox', value: p.k, checked: perms.has(p.k), disabled: !isSysMe && !myPerms.has(p.k) });
        allBoxes.set(p.k, cb);
        return cb;
      });
      const toggle = btn('全选', {
        size: 'sm', variant: 'ghost',
        onClick: () => {
          const enabled = boxes.filter(b => !b.disabled);
          const allOn = enabled.length > 0 && enabled.every(b => b.checked);
          enabled.forEach(b => { b.checked = !allOn; });
          syncToggle();
        },
      });
      const syncToggle = () => {
        const enabled = boxes.filter(b => !b.disabled);
        toggle.textContent = enabled.length > 0 && enabled.every(b => b.checked) ? '清空' : '全选';
      };
      rowToggles.push(syncToggle);
      boxes.forEach(b => b.addEventListener('change', syncToggle));
      syncToggle();

      grid.append(el('div', { class: 'perm-row' },
        el('div', { class: 'perm-group-name' }, g),
        el('div', { class: 'perm-items' }, ...items.map((p, i) => {
          const isDanger = DANGER_PERMS.has(p.k);
          return el('label', {
            class: isDanger ? 'check-label perm-danger' : 'check-label',
            title: isDanger ? '高危敏感权限，请谨慎授予' : '',
          }, boxes[i], p.t, isDanger ? el('span', { style: 'font-size:11px;opacity:0.8' }, ' [敏]') : null);
        })),
        toggle
      ));
    }

    const applyPreset = (pr) => {
      if (!name.value.trim()) name.value = pr.name;
      const target = new Set(pr.all ? (data.allPerms || []) : pr.perms);
      for (const [k, cb] of allBoxes) {
        if (cb.disabled) continue;
        cb.checked = target.has(k);
      }
      rowToggles.forEach(fn => fn());
      if (pr.hintClasses && isAll.checked) {
        toast(`已套用「${pr.name}」模板，如需限制所带班级请在下方勾选「仅指定班级」`, 'info', { duration: 4000 });
      } else {
        toast(`已套用「${pr.name}」模板（可在下方微调）`, 'ok', { duration: 2000 });
      }
    };

    const presetBar = el('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap;align-items:center' },
      el('span', { class: 'muted', style: 'font-size:12.5px' }, '一键套用模板：'),
      ...ROLE_PRESETS.map(pr => btn(pr.name, { size: 'sm', variant: 'outline', title: pr.desc, onClick: () => applyPreset(pr) }))
    );

    const card = el('section', { class: 'panel stack-sm', style: 'margin-bottom:16px' },
      el('div', { class: 'panel-head', style: 'margin-bottom:0' },
        el('div', {},
          el('h2', { class: 'panel-title' }, pos ? `编辑岗位：${pos.name}` : '新建岗位'),
          el('p', { class: 'panel-sub' }, '标红 [敏] 为高危权限（改金额/退押金/改成绩/员工岗位管理/审计日志）')
        )
      ),
      el('div', { class: 'row', style: 'gap:12px;flex-wrap:wrap' }, el('label', { style: 'font-weight:500' }, '岗位名：'), name),
      presetBar,
      grid,
      el('div', { class: 'row', style: 'gap:12px;flex-wrap:wrap' },
        el('span', { style: 'font-weight:500' }, '数据范围：'),
        el('label', { class: 'check-label' }, isAll, '全部学生'),
        el('label', { class: 'check-label' }, isCls, '仅指定班级')
      ),
      clsPanel,
      el('div', { class: 'row' },
        btn('保存岗位', {
          onClick: async (ev) => {
            if (!name.value.trim()) { toast('请填写岗位名', 'warn'); return; }
            if (newClsInput.value.trim()) addNewClass();
            const chosen = [...grid.querySelectorAll('input:checked')].map(i => i.value);
            const scope = isCls.checked
              ? { type: 'classes', classes: [...selectedClasses] }
              : { type: 'all' };
            const res = await runAction(ev.currentTarget, () => api('/api/positions/save', { id: pos ? pos.id : undefined, name: name.value.trim(), perms: chosen, scope }), { okMsg: '岗位已保存' });
            if (res !== undefined) {
              editorWrap.replaceChildren();
              reload();
            }
          },
        }),
        btn('取消', { variant: 'outline', onClick: () => editorWrap.replaceChildren() }),
        pos && !pos.system ? btn('删除岗位', {
          variant: 'destructive-outline',
          onClick: async (ev) => {
            const btnEl = ev.currentTarget;
            const ok = await askConfirm('删除岗位？', `「${pos.name}」（需先移走该岗位上的全部员工）`, { danger: true, ok: '确认删除' });
            if (!ok) return;
            const res = await runAction(btnEl, () => api('/api/positions/delete', { id: pos.id }), { okMsg: '已删除' });
            if (res !== undefined) {
              editorWrap.replaceChildren();
              reload();
            }
          },
        }) : null
      )
    );
    editorWrap.replaceChildren(card);
    pageEnter(card);
  }

  async function reload() {
    const [d, cls] = await Promise.all([api('/api/positions'), getClasses(true).catch(() => [])]);
    data = d;
    knownClasses = cls || [];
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
    pageHeader('岗位权限', '支持 5 套常用岗位一键模板、高危权限标红与班级多选；「校长」为系统岗位不可修改', btn('新建岗位', { iconName: 'plus', onClick: () => openEditor(null) })),
    editorWrap,
    listWrap
  );
  await reload();
}

export async function audit(m) {
  const canExport = has('report.export');
  const fromInput = el('input', { type: 'date', class: 'input input-sm', style: 'width:150px', 'aria-label': '开始日期' });
  const toInput = el('input', { type: 'date', class: 'input input-sm', style: 'width:150px', 'aria-label': '结束日期' });
  const limitSel = el('select', { class: 'select select-sm', 'aria-label': '显示条数' },
    ...[200, 500, 1000, 2000].map(n => el('option', { value: n, selected: n === 500 }, `最近 ${n} 条`))
  );
  const filterInput = el('input', { type: 'search', class: 'input input-sm filter-kw', placeholder: '筛选操作人、动作、对象或明细…', 'aria-label': '筛选审计日志' });
  const actSel = el('select', { class: 'select select-sm', 'aria-label': '按动作筛选' }, el('option', { value: '' }, '全部动作'));
  const actorSel = el('select', { class: 'select select-sm', 'aria-label': '按操作人筛选' }, el('option', { value: '' }, '全部操作人'));
  const countMeta = el('span', { class: 'filter-meta num' }, '');
  const truncHost = el('div');
  let allRows = [];

  const actorLabel = (r) => (r.user_name && r.user_name !== r.user ? `${r.user_name}（${r.user}）` : (r.user || '—'));

  const dt = createDataTable({
    emptyIcon: 'scroll-text',
    emptyTitle: '暂无匹配审计记录',
    pageSize: 50,
    columns: [
      { key: 'at', label: '时间（北京时间）', sortable: true, class: 'num muted nowrap', render: r => fmtDT(r.at) },
      { key: 'user', label: '操作人', sortable: true, class: 'nowrap', render: r => actorLabel(r) },
      { key: 'action', label: '动作', sortable: true, class: 'nowrap', render: r => el('strong', {}, r.action) },
      { key: 'target', label: '对象', class: 'num muted nowrap', render: r => r.target || '' },
      {
        key: 'detail', label: '明细（悬停看原文）', class: 'muted',
        render: r => el('span', { title: r.detail || '', style: 'word-break:break-word' }, formatAuditDetail(r.action, r.detail)),
      },
    ],
  });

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
    dt.setRows(rows, { resetPage: true });
  }

  function buildAuditUrl(fmt) {
    const qs = new URLSearchParams();
    qs.set('limit', fmt ? '2000' : limitSel.value);
    if (fromInput.value) qs.set('from', fromInput.value);
    if (toInput.value) qs.set('to', toInput.value);
    if (fmt) {
      qs.set('format', fmt);
      if (actSel.value) qs.set('action', actSel.value);
      if (actorSel.value) qs.set('user', actorSel.value);
      if (filterInput.value.trim()) qs.set('q', filterInput.value.trim());
    }
    return `/api/audit?${qs.toString()}`;
  }

  async function reload() {
    try {
      const j = await api(buildAuditUrl(''));
      allRows = j.rows || [];
      const tn = truncatedNotice(j);
      truncHost.replaceChildren(...(tn ? [tn] : []));
      fillSelect(actSel, '全部动作', [...new Set(allRows.map(r => r.action).filter(Boolean))].sort());
      const actorMap = new Map();
      for (const r of allRows) {
        if (r.user && !actorMap.has(r.user)) actorMap.set(r.user, actorLabel(r));
      }
      fillSelect(actorSel, '全部操作人', [...actorMap.entries()]);
      render();
    } catch (e) { toast(e.message, 'err'); }
  }

  [fromInput, toInput, limitSel].forEach(x => x.addEventListener('change', reload));
  filterInput.addEventListener('input', render);
  [actSel, actorSel].forEach(s => s.addEventListener('change', render));

  const exportWrap = canExport ? el('div', { class: 'row', style: 'gap:6px' },
    btn('导出 Excel', {
      variant: 'outline', iconName: 'file-spreadsheet',
      onClick: (ev) => runAction(ev.currentTarget, () => downloadFile(buildAuditUrl('xlsx'), '审计日志.xlsx'), { okMsg: '已开始下载 Excel' }),
    }),
    btn('导出 CSV', {
      variant: 'ghost', iconName: 'download',
      onClick: (ev) => runAction(ev.currentTarget, () => downloadFile(buildAuditUrl('csv'), '审计日志.csv'), { okMsg: '已开始下载 CSV' }),
    })
  ) : null;

  m.append(
    pageHeader('审计日志', '关键操作自动留痕，身份证号已脱敏，只增不改；支持按日期范围筛选与可读明细展示', exportWrap),
    el('section', { class: 'panel' },
      el('div', { class: 'filter-bar' },
        filterInput, fromInput, el('span', { class: 'muted' }, '至'), toInput, actSel, actorSel, limitSel,
        btn('重置', {
          size: 'sm', variant: 'ghost', className: 'btn-reset',
          onClick: () => {
            const needReload = fromInput.value || toInput.value;
            filterInput.value = ''; actSel.value = ''; actorSel.value = ''; fromInput.value = ''; toInput.value = '';
            if (needReload) reload();
            else render();
          },
        }),
        densityButton(),
        countMeta
      ),
      truncHost,
      dt.el
    )
  );
  await reload();
}
