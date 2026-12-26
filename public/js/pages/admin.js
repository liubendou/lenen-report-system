// 系统管理：员工管理（待激活置顶/改名/导入预览）、岗位权限（5 套预设模板/高危标注/班级勾选）、审计日志
import {
  api, state, has, fmtDT, downloadFile, readFileB64, getClasses, getHashParams, onDataChange,
  formatScopeSummary, navigate,
} from '../api.js';
import {
  el, btn, pill, pageHeader, emptyState, askConfirm, showSecretDialog, openDialog,
  toast, fillSelect, matchKw, formatAuditAction, formatAuditDetail, runAction, truncatedNotice, segControl,
} from '../ui.js';
import { createDataTable, densityButton } from '../table.js';
import { autoList, pageEnter } from '../fx.js';
import { settings } from './settings.js';

function colLetter(i) {
  let n = i;
  let s = '';
  while (n >= 0) {
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26) - 1;
  }
  return s;
}

const DANGER_PERMS = new Set([
  'fee.edit', 'deposit.refund', 'fee.override', 'score.edit',
  'sms.send', 'admin.users', 'admin.positions', 'audit.view',
]);

const ROLE_PRESETS = [
  {
    name: '前台接待',
    desc: '查学员、到校报到、看教室座位、办校园卡、发报到短信、看考勤与代请假（不含新建学员）',
    perms: ['student.view', 'student.edit', 'classroom.view', 'watercard.issue', 'sms.send', 'att.view', 'leave.record'],
  },
  {
    name: '教务建档员',
    desc: '新建/编辑/批量导入学员档案、管理教室座位、借还办公物资、办校园卡、发报到短信与查看报表',
    perms: ['student.view', 'student.create', 'student.edit', 'student.import', 'classroom.view', 'classroom.manage', 'classroom.assign', 'office.loan', 'watercard.issue', 'sms.send', 'report.view'],
  },
  {
    name: '财务出纳',
    desc: '登记与修改缴费、离校退押金/退费、看报表与对账导出',
    perms: ['student.view', 'fee.record', 'fee.edit', 'deposit.refund', 'report.view', 'report.export'],
  },
  {
    name: '宿管后勤',
    desc: '查看/管理宿舍与分宿、发物资发书、办公借还与校园卡库管理、维修巡查问题上报、离校核验与报表',
    perms: ['student.view', 'dorm.view', 'dorm.manage', 'dorm.assign', 'supply.record', 'book.give', 'office.manage', 'office.loan', 'watercard.manage', 'watercard.issue', 'repair.report', 'patrol.record', 'issue.report', 'depart.process', 'report.view'],
  },
  {
    name: '班主任',
    desc: '管理所带班级学员、查看/分配教室座位、发报到短信、考勤上报与补卡、请假销假、问题维修上报与成绩',
    perms: ['student.view', 'student.edit', 'classroom.view', 'classroom.assign', 'sms.send', 'att.view', 'att.manual', 'att.report', 'leave.record', 'leave.close', 'repair.report', 'issue.report', 'score.view', 'score.import', 'score.edit', 'report.view'],
    hintScope: true,
  },
  {
    name: '维修师傅',
    desc: '上报故障与接单维修、上传完工照片结案',
    perms: ['repair.report', 'repair.handle'],
  },
  {
    name: '校园巡查员',
    desc: '执行现场巡查拍照打卡，发现异常可转报维修或问题',
    perms: ['patrol.record', 'repair.report', 'issue.report'],
  },
  {
    name: '后勤主管',
    desc: '统筹维修、巡查派单、问题跟进、离校办理与考勤上报查看',
    perms: ['repair.report', 'repair.handle', 'patrol.assign', 'patrol.record', 'issue.report', 'issue.handle', 'depart.process', 'att.report', 'report.view'],
  },
  {
    name: '报到采集专岗',
    desc: '专岗极速工位：仅负责报到现场核验、身份证拍照、校区班级采集与打印报到票据',
    perms: ['student.view', 'student.edit', 'student.create'],
  },
  {
    name: '分宿宿管专岗',
    desc: '专岗极速工位：仅负责查看房态与按户型分配宿舍床位',
    perms: ['student.view', 'dorm.view', 'dorm.assign'],
  },
  {
    name: '教室排座专岗',
    desc: '专岗极速工位：仅负责查看教室与分配/调整学员座位',
    perms: ['student.view', 'classroom.view', 'classroom.assign'],
  },
  {
    name: '物资发放专岗',
    desc: '专岗极速工位：仅负责宿舍物资领用登记与发放',
    perms: ['student.view', 'supply.record'],
  },
  {
    name: '校园卡专员',
    desc: '专岗极速工位：仅负责校园卡读卡绑定、挂失补卡与退卡',
    perms: ['student.view', 'watercard.issue'],
  },
  {
    name: '教材发放专岗',
    desc: '专岗极速工位：仅负责教材书目发放与退补登记',
    perms: ['student.view', 'book.give'],
  },
  {
    name: '副校长',
    desc: '拥有全部业务与管理权限（不含系统设置与备份）',
    all: true,
  },
];

function inferPermOp(p) {
  if (p && p.op) return p.op;
  const k = String((p && p.k) || '');
  if (k.endsWith('.view')) return 'view';
  if (k.endsWith('.delete')) return 'delete';
  if (k === 'deposit.refund' || k === 'fee.override') return 'special';
  if (k.endsWith('.create') || k.endsWith('.import') || k.endsWith('.record') || k.endsWith('.give')) return 'create';
  return 'edit';
}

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
            if (Array.isArray(rr.passwords) && rr.passwords.length > 0) {
              const pwList = rr.passwords;
              const copyText = pwList.map(p => `${p.name || ''}\t${p.username || ''}\t${p.initpass || ''}`).join('\n');
              const csvEsc = (v) => {
                let s = String(v ?? '');
                if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
                return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
              };
              const downloadCsv = () => {
                const lines = [
                  ['姓名', '账号(手机号)', '初始密码(首登强制修改)'],
                  ...pwList.map(p => [p.name || '', p.username || '', p.initpass || '']),
                ].map(row => row.map(csvEsc).join(',')).join('\r\n');
                const blob = new Blob(['\uFEFF' + lines], { type: 'text/csv;charset=utf-8' });
                const url = URL.createObjectURL(blob);
                const a = el('a', { href: url, download: '新导入员工初始密码.csv' });
                document.body.append(a);
                a.click();
                a.remove();
                setTimeout(() => URL.revokeObjectURL(url), 1000);
                toast('已下载初始密码 CSV', 'ok');
              };
              const copyAll = async () => {
                try {
                  await navigator.clipboard.writeText(copyText);
                  toast(`已复制 ${pwList.length} 条初始密码`, 'ok');
                } catch {
                  toast('浏览器限制剪贴板写入，请点击「下载初始密码 CSV」保存', 'warn');
                }
              };
              const pwTable = el('div', { class: 'table-wrap', style: 'max-height:320px;overflow:auto' },
                el('table', { class: 'tbl' },
                  el('thead', {}, el('tr', {},
                    el('th', {}, '姓名'),
                    el('th', {}, '账号（手机号）'),
                    el('th', {}, '初始随机密码')
                  )),
                  el('tbody', {}, ...pwList.map(p => el('tr', {},
                    el('td', {}, p.name || ''),
                    el('td', { class: 'mono nowrap' }, p.username || ''),
                    el('td', { class: 'mono nowrap' }, el('strong', {}, p.initpass || ''))
                  )))
                )
              );
              setTimeout(() => {
                openDialog({
                  title: `新导入 ${pwList.length} 名员工初始密码（仅展示一次）`,
                  description: '系统已为每位新员工生成独立随机强初始密码，首次登录将强制修改。请立即复制或下载 CSV 妥善分发，关闭窗口后将无法再次查看明文。',
                  size: 'lg',
                  content: el('div', { class: 'stack-sm' },
                    el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' },
                      btn('一键复制全部', { size: 'sm', variant: 'primary', iconName: 'copy', onClick: copyAll }),
                      btn('下载初始密码 CSV', { size: 'sm', variant: 'outline', iconName: 'download', onClick: downloadCsv })
                    ),
                    pwTable
                  ),
                  actions: [{ label: '我已妥善保存，关闭', variant: 'primary' }],
                });
              }, 0);
            }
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
            return el('span', { class: 'muted', style: 'font-size:12.5px' }, '系统账号受保护（请由校长通过左下角「改密码」修改）');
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
      await showSecretDialog('员工已创建', `${r.msg}。账号：${r.username}`, r.initpass, '系统将自动生成 12 位随机强初始密码（创建后一次性展示），首次登录强制修改。');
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

  function normalizeCampuses(list) {
    return [...new Set((list || []).map(x => typeof x === 'string' ? x : (x && x.name) || '').filter(Boolean))]
      .sort((a, b) => a.localeCompare(b, 'zh-CN'));
  }

  function normalizeClasses(list) {
    const out = [];
    const seen = new Set();
    for (const x of list || []) {
      const name = typeof x === 'string' ? x : (x && x.name) || '';
      const campus_name = (typeof x === 'object' && x) ? (x.campus_name || x.campus || '') : '';
      if (!name || seen.has(name)) continue;
      seen.add(name);
      out.push({ name, campus_name });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  }

  function normalizeDorms(list) {
    return (list || []).filter(d => d && d.id).map(d => ({
      id: Number(d.id),
      campus: String(d.campus || ''),
      building: String(d.building || ''),
      floor: Number(d.floor) || 1,
      room: String(d.room || ''),
      sex: String(d.sex || ''),
      class_name: String(d.class_name || ''),
    }));
  }

  function openEditor(pos) {
    const perms = new Set(pos ? pos.perms : []);
    const name = el('input', { class: 'input', value: pos ? pos.name : '', placeholder: '如 副校长 / 前台 / 教务建档员 / 宿管', style: 'min-width:240px' });

    const origScope = (pos && pos.scope) || { type: 'all' };
    const initCustom = origScope.type === 'classes' || origScope.type === 'custom';
    const rName = 'scope-' + (pos ? pos.id : 'new');
    const isAll = el('input', { type: 'radio', name: rName, checked: !initCustom });
    const isCustom = el('input', { type: 'radio', name: rName, checked: initCustom });

    const campusList = normalizeCampuses(data.campuses || []);
    const rawClasses = normalizeClasses(data.classes && data.classes.length ? data.classes : knownClasses);
    const dormList = normalizeDorms(data.dorms || []);

    const selectedCampuses = new Set(origScope.type === 'custom' ? (origScope.campuses || []) : []);
    const selectedClasses = new Set(
      (origScope.type === 'classes' || origScope.type === 'custom') ? (origScope.classes || []) : []
    );
    const selectedBuildings = new Set(origScope.type === 'custom' ? (origScope.buildings || []) : []);
    const selectedDorms = new Set(
      origScope.type === 'custom' ? (origScope.dorms || []).map(Number).filter(Boolean) : []
    );
    const manualClasses = [];
    for (const cn of selectedClasses) {
      if (!rawClasses.some(c => c.name === cn)) manualClasses.push({ name: cn, campus_name: '' });
    }
    const expandedBuildings = new Set();

    const campusBoxWrap = el('div', { class: 'row gap-1' });
    const clsBoxWrap = el('div', { class: 'row gap-1' });
    const dormBoxWrap = el('div', { class: 'stack-sm' });
    const summaryBox = el('div', { class: 'scope-summary-box' });
    const newClsInput = el('input', { class: 'input input-sm', placeholder: '输入新班级名（支持逗号分隔）', style: 'width:220px' });

    function buildCurrentScope() {
      if (!isCustom.checked) return { type: 'all' };
      const sc = {
        type: 'custom',
        campuses: [...selectedCampuses],
        classes: [...selectedClasses],
        buildings: [...selectedBuildings],
        dorms: [...selectedDorms],
      };
      if (!sc.campuses.length && !sc.classes.length && !sc.buildings.length && !sc.dorms.length) {
        return { type: 'all' };
      }
      return sc;
    }

    function updateSummary() {
      const sc = buildCurrentScope();
      const text = formatScopeSummary(sc, dormList);
      summaryBox.replaceChildren(
        el('strong', {}, '数据范围预览：'),
        el('span', {}, isCustom.checked && sc.type === 'all' ? '已选指定范围但尚未勾选具体项（保存时等同于全校数据）' : text)
      );
    }

    function renderCampusChips() {
      const choices = [...new Set([...campusList, ...selectedCampuses])].sort((a, b) => a.localeCompare(b, 'zh-CN'));
      if (!choices.length) {
        campusBoxWrap.replaceChildren(el('span', { class: 'muted-sm' }, '暂无校区（请先在「校区班级」中创建）'));
        return;
      }
      campusBoxWrap.replaceChildren(...choices.map(cp => {
        const on = selectedCampuses.has(cp);
        return el('button', {
          type: 'button',
          class: on ? 'qp-btn is-active' : 'qp-btn',
          onclick: () => {
            if (selectedCampuses.has(cp)) selectedCampuses.delete(cp);
            else selectedCampuses.add(cp);
            renderCampusChips();
            renderClassChips();
            renderDormTree();
            updateSummary();
          },
        }, cp);
      }));
    }

    function renderClassChips() {
      const merged = [...rawClasses, ...manualClasses];
      const filtered = merged.filter(c => {
        if (selectedClasses.has(c.name)) return true;
        if (!selectedCampuses.size) return true;
        return !c.campus_name || selectedCampuses.has(c.campus_name);
      });
      if (!filtered.length) {
        clsBoxWrap.replaceChildren(el('span', { class: 'muted-sm' }, selectedCampuses.size ? '所选校区下暂无班级，可在下方手动添加' : '暂无已有班级，可在下方直接添加'));
        return;
      }
      clsBoxWrap.replaceChildren(...filtered.map(c => {
        const on = selectedClasses.has(c.name);
        return el('button', {
          type: 'button',
          class: on ? 'qp-btn is-active' : 'qp-btn',
          title: c.campus_name ? `所属校区：${c.campus_name}` : '未绑定校区',
          onclick: () => {
            if (selectedClasses.has(c.name)) selectedClasses.delete(c.name);
            else selectedClasses.add(c.name);
            renderClassChips();
            updateSummary();
          },
        }, c.name, c.campus_name && !selectedCampuses.size ? el('span', { class: 'fs-xs', style: 'opacity:0.75;margin-left:4px' }, `(${c.campus_name})`) : null);
      }));
    }

    function renderDormTree() {
      const filtered = dormList.filter(d => {
        const bKey = `${d.campus || ''}||${d.building}`;
        if (selectedDorms.has(d.id) || selectedBuildings.has(bKey) || selectedBuildings.has(d.building)) return true;
        if (!selectedCampuses.size) return true;
        return !d.campus || selectedCampuses.has(d.campus);
      });
      if (!filtered.length) {
        dormBoxWrap.replaceChildren(el('span', { class: 'muted-sm' }, selectedCampuses.size ? '所选校区下暂无宿舍房间' : '暂无已建宿舍房间'));
        return;
      }
      const byBld = new Map();
      for (const d of filtered) {
        const key = `${d.campus || ''}||${d.building}`;
        if (!byBld.has(key)) byBld.set(key, { campus: d.campus, building: d.building, rooms: [] });
        byBld.get(key).rooms.push(d);
      }
      const blocks = [];
      for (const grp of byBld.values()) {
        const bKey = `${grp.campus || ''}||${grp.building}`;
        const bOn = selectedBuildings.has(bKey) || selectedBuildings.has(grp.building);
        const selInGrp = grp.rooms.filter(r => selectedDorms.has(r.id)).length;
        const expanded = expandedBuildings.has(bKey);
        const label = `${grp.campus ? grp.campus + ' · ' : ''}${grp.building}`;
        const roomWrap = el('div', { class: 'row gap-1 mt-1', hidden: !expanded },
          ...grp.rooms.map(r => {
            const on = selectedDorms.has(r.id);
            return el('button', {
              type: 'button',
              class: on ? 'qp-btn is-active' : 'qp-btn',
              disabled: bOn,
              title: `${r.floor}层 · ${r.sex}${r.class_name ? ' · ' + r.class_name : ' · 混合'}`,
              onclick: () => {
                if (selectedDorms.has(r.id)) selectedDorms.delete(r.id);
                else selectedDorms.add(r.id);
                renderDormTree();
                updateSummary();
              },
            }, `${r.room}`, el('span', { class: 'fs-xs', style: 'opacity:0.75;margin-left:3px' }, r.sex));
          })
        );
        blocks.push(el('div', { style: 'padding:6px 10px;border:1px solid var(--border);border-radius:var(--radius);background:var(--card)' },
          el('div', { class: 'row-between gap-2' },
            el('div', { class: 'row gap-2' },
              el('button', {
                type: 'button',
                class: bOn ? 'qp-btn is-active' : 'qp-btn',
                onclick: () => {
                  if (selectedBuildings.has(bKey) || selectedBuildings.has(grp.building)) {
                    selectedBuildings.delete(bKey);
                    selectedBuildings.delete(grp.building);
                  } else {
                    selectedBuildings.add(bKey);
                    for (const r of grp.rooms) selectedDorms.delete(r.id);
                  }
                  renderDormTree();
                  updateSummary();
                },
              }, bOn ? `已选整栋：${label}` : `整栋：${label}`),
              el('span', { class: 'muted-sm num' }, bOn ? `含全部 ${grp.rooms.length} 间` : `${grp.rooms.length} 间${selInGrp ? ` · 已选 ${selInGrp} 间` : ''}`)
            ),
            btn(expanded ? '收起房间' : '展开选单间', {
              size: 'sm', variant: 'ghost',
              onClick: () => {
                if (expandedBuildings.has(bKey)) expandedBuildings.delete(bKey);
                else expandedBuildings.add(bKey);
                renderDormTree();
              },
            })
          ),
          roomWrap
        ));
      }
      dormBoxWrap.replaceChildren(...blocks);
    }

    const addNewClass = () => {
      const parts = newClsInput.value.split(/[,，、\s]+/).map(x => x.trim()).filter(Boolean);
      if (!parts.length) return;
      for (const p of parts) {
        if (!rawClasses.some(c => c.name === p) && !manualClasses.some(c => c.name === p)) {
          manualClasses.push({ name: p, campus_name: '' });
        }
        selectedClasses.add(p);
      }
      newClsInput.value = '';
      renderClassChips();
      updateSummary();
    };
    newClsInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addNewClass(); } });

    const scopePanel = el('div', { class: 'scope-tree stack-sm', hidden: !isCustom.checked },
      el('div', { class: 'scope-branch stack-sm' },
        el('div', { class: 'row-between' },
          el('strong', { class: 'fs-xs' }, '1. 指定校区（不选表示不限校区）'),
          selectedCampuses.size ? btn('清空校区', { size: 'sm', variant: 'ghost', onClick: () => { selectedCampuses.clear(); renderCampusChips(); renderClassChips(); renderDormTree(); updateSummary(); } }) : null
        ),
        campusBoxWrap
      ),
      el('div', { class: 'scope-branch stack-sm' },
        el('div', { class: 'row-between' },
          el('strong', { class: 'fs-xs' }, '2. 指定班级（不选表示不限班级）'),
          selectedClasses.size ? btn('清空班级', { size: 'sm', variant: 'ghost', onClick: () => { selectedClasses.clear(); renderClassChips(); updateSummary(); } }) : null
        ),
        clsBoxWrap,
        el('div', { class: 'row gap-1' }, newClsInput, btn('添加班级', { size: 'sm', variant: 'outline', iconName: 'plus', onClick: addNewClass }))
      ),
      el('div', { class: 'scope-branch stack-sm' },
        el('div', { class: 'row-between' },
          el('strong', { class: 'fs-xs' }, '3. 指定宿舍（可整栋勾选或展开选单间；不选表示不限宿舍）'),
          (selectedBuildings.size || selectedDorms.size) ? btn('清空宿舍', { size: 'sm', variant: 'ghost', onClick: () => { selectedBuildings.clear(); selectedDorms.clear(); renderDormTree(); updateSummary(); } }) : null
        ),
        dormBoxWrap
      )
    );

    renderCampusChips();
    renderClassChips();
    renderDormTree();
    updateSummary();

    isAll.addEventListener('change', () => { scopePanel.hidden = true; updateSummary(); });
    isCustom.addEventListener('change', () => { scopePanel.hidden = false; updateSummary(); });

    // 模块 × CRUD 权限矩阵
    const matrix = el('div', { class: 'perm-matrix' });
    matrix.append(el('div', { class: 'perm-matrix-head' },
      el('div', {}, '业务模块'),
      el('div', {}, '查看'),
      el('div', {}, '新建'),
      el('div', {}, '编辑'),
      el('div', {}, '删除 / 敏感特权'),
      el('div', {}, '全选')
    ));
    const allBoxes = new Map();
    const rowToggles = [];
    const PL = data.permList || [];
    const myPerms = new Set((state.me && state.me.perms) || []);
    const isSysMe = !!(state.me && state.me.system);

    const makeChip = (p) => {
      const cb = el('input', {
        type: 'checkbox', value: p.k,
        checked: perms.has(p.k),
        disabled: !isSysMe && !myPerms.has(p.k),
      });
      allBoxes.set(p.k, cb);
      const isDanger = DANGER_PERMS.has(p.k);
      const chip = el('label', {
        class: isDanger ? 'perm-op-chip perm-danger' : 'perm-op-chip',
        title: isDanger ? '高危敏感权限，请谨慎授予' : p.k,
      }, cb, el('span', {}, p.t), isDanger ? el('span', { class: 'fs-xs', style: 'opacity:0.85' }, '[敏]') : null);
      return { cb, chip };
    };

    for (const g of data.groups || []) {
      const items = PL.filter(p => p.g === g);
      if (!items.length) continue;
      const buckets = { view: [], create: [], edit: [], danger: [] };
      const rowBoxes = [];
      for (const p of items) {
        const op = inferPermOp(p);
        const { cb, chip } = makeChip(p);
        rowBoxes.push(cb);
        if (op === 'view') buckets.view.push(chip);
        else if (op === 'create') buckets.create.push(chip);
        else if (op === 'delete' || op === 'special') buckets.danger.push(chip);
        else buckets.edit.push(chip);
      }
      const toggle = btn('全选', {
        size: 'sm', variant: 'ghost',
        onClick: () => {
          const enabled = rowBoxes.filter(b => !b.disabled);
          const allOn = enabled.length > 0 && enabled.every(b => b.checked);
          enabled.forEach(b => { b.checked = !allOn; });
          syncToggle();
        },
      });
      const syncToggle = () => {
        const enabled = rowBoxes.filter(b => !b.disabled);
        toggle.textContent = enabled.length > 0 && enabled.every(b => b.checked) ? '清空' : '全选';
      };
      rowToggles.push(syncToggle);
      rowBoxes.forEach(b => b.addEventListener('change', syncToggle));
      syncToggle();

      const colNode = (nodes) => el('div', { class: 'perm-col' }, ...(nodes.length ? nodes : [el('span', { class: 'muted-sm' }, '—')]));
      matrix.append(el('div', { class: 'perm-matrix-row' },
        el('div', { class: 'perm-mod-name' }, g),
        colNode(buckets.view),
        colNode(buckets.create),
        colNode(buckets.edit),
        colNode(buckets.danger),
        el('div', { class: 'perm-col', style: 'align-items:center' }, toggle)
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
      if (pr.hintScope && isAll.checked) {
        toast(`已套用「${pr.name}」模板，如需限制所带校区/班级/宿舍请切换「指定范围」`, 'info', { duration: 4000 });
      } else {
        toast(`已套用「${pr.name}」模板（可在矩阵中微调）`, 'ok', { duration: 2200 });
      }
    };

    const presetBar = el('div', { class: 'row gap-1', style: 'align-items:center' },
      el('span', { class: 'muted-sm' }, '一键套用模板：'),
      ...ROLE_PRESETS.map(pr => btn(pr.name, { size: 'sm', variant: 'outline', title: pr.desc, onClick: () => applyPreset(pr) }))
    );

    const card = el('section', { class: 'panel stack-sm', style: 'margin-bottom:16px' },
      el('div', { class: 'panel-head', style: 'margin-bottom:0' },
        el('div', {},
          el('h2', { class: 'panel-title' }, pos ? `编辑角色：${pos.name}` : '新建角色'),
          el('p', { class: 'panel-sub' }, '标红 [敏] 为敏感特权（改额/退押金/未缴特批/改成绩/角色与员工管理/审计日志）')
        )
      ),
      el('div', { class: 'row gap-2' }, el('label', { style: 'font-weight:500' }, '角色名称：'), name),
      presetBar,
      matrix,
      el('div', { class: 'row gap-2', style: 'margin-top:4px' },
        el('span', { style: 'font-weight:500' }, '数据范围：'),
        el('label', { class: 'check-label' }, isAll, '所有校区（全校数据）'),
        el('label', { class: 'check-label' }, isCustom, '指定范围（校区 / 班级 / 宿舍）')
      ),
      scopePanel,
      summaryBox,
      el('div', { class: 'row' },
        btn('保存角色', {
          onClick: async (ev) => {
            if (!name.value.trim()) { toast('请填写角色名称', 'warn'); return; }
            if (newClsInput.value.trim()) addNewClass();
            const chosen = [...matrix.querySelectorAll('input:checked')].map(i => i.value);
            const scope = buildCurrentScope();
            const res = await runAction(ev.currentTarget, () => api('/api/positions/save', { id: pos ? pos.id : undefined, name: name.value.trim(), perms: chosen, scope }), { okMsg: '角色权限已保存' });
            if (res !== undefined) {
              editorWrap.replaceChildren();
              reload();
            }
          },
        }),
        btn('取消', { variant: 'outline', onClick: () => editorWrap.replaceChildren() }),
        pos && !pos.system ? btn('删除角色', {
          variant: 'destructive-outline',
          onClick: async (ev) => {
            const btnEl = ev.currentTarget;
            const ok = await askConfirm('删除角色？', `「${pos.name}」（需先移走该角色下的全部员工）`, { danger: true, ok: '确认删除' });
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
    const dormsForLabel = data.dorms || [];
    const rows = (data.positions || []).map(p => el('tr', {},
      el('td', { class: 'nowrap' }, el('strong', {}, p.name)),
      el('td', { class: 'num nowrap' }, `${p.perms.length} 项`),
      el('td', {}, formatScopeSummary(p.scope, dormsForLabel)),
      el('td', { class: 'nowrap' }, p.system ? el('span', { class: 'muted' }, '系统角色') : btn('编辑', { size: 'sm', variant: 'outline', onClick: () => openEditor(p) }))
    ));
    listWrap.replaceChildren(el('section', { class: 'panel' },
      el('div', { class: 'table-wrap' }, el('table', { class: 'tbl' },
        el('thead', {}, el('tr', {}, el('th', {}, '角色'), el('th', {}, '权限数'), el('th', {}, '数据范围'), el('th', {}, '操作'))),
        el('tbody', {}, rows)
      ))
    ));
  }

  m.append(
    pageHeader('角色权限', '模块 × CRUD 权限矩阵与三维数据范围（校区 / 班级 / 宿舍）；「校长」为系统角色不可修改', btn('新建角色', { iconName: 'plus', onClick: () => openEditor(null) })),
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
      { key: 'action', label: '动作', sortable: true, class: 'nowrap', render: r => el('strong', { title: r.action || '' }, formatAuditAction(r.action)) },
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
      fillSelect(actSel, '全部动作', [...new Set(allRows.map(r => r.action).filter(Boolean))].sort().map(a => [a, formatAuditAction(a)]));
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

export async function adminHub(m) {
  const isSys = !!(state.me && state.me.system);
  const tabDefs = [
    { key: 'users', label: '人员管理', iconName: 'users', ok: has('admin.users') },
    { key: 'positions', label: '角色权限', iconName: 'shield-check', ok: has('admin.positions') },
    { key: 'audit', label: '审计日志', iconName: 'scroll-text', ok: has('audit.view') },
    { key: 'settings', label: '系统与备份', iconName: 'settings', ok: isSys },
  ].filter(t => t.ok);

  if (!tabDefs.length) {
    m.append(emptyState('shield-alert', '无系统管理访问权限', '请联系校长分配员工管理、角色权限或审计日志权限'));
    return;
  }

  const reqTab = getHashParams().get('tab') || '';
  let activeTab = tabDefs.some(t => t.key === reqTab) ? reqTab : tabDefs[0].key;
  let activeCleanup = null;
  let mountSeq = 0;
  let hubCancelled = false;

  const tabHost = el('div');

  const cleanupSub = () => {
    if (typeof activeCleanup === 'function') {
      try { activeCleanup(); } catch {}
      activeCleanup = null;
    }
  };
  const hubCleanup = () => {
    hubCancelled = true;
    mountSeq++;
    cleanupSub();
  };

  async function mountTab(tabKey) {
    const my = ++mountSeq;
    cleanupSub();
    state.cleanup = hubCleanup;
    tabHost.replaceChildren();
    const qs = getHashParams();
    qs.set('tab', tabKey);
    const next = `#admin?${qs.toString()}`;
    if (location.hash !== next) history.replaceState(null, '', next);
    if (typeof state.syncNavHighlight === 'function') state.syncNavHighlight();

    try {
      if (tabKey === 'users') await users(tabHost);
      else if (tabKey === 'positions') await positions(tabHost);
      else if (tabKey === 'audit') await audit(tabHost);
      else if (tabKey === 'settings') await settings(tabHost);
    } catch (e) {
      toast((e && e.message) || '加载系统管理页签失败', 'err');
    }

    if (hubCancelled || my !== mountSeq || !tabHost.isConnected) return;
    if (typeof state.cleanup === 'function' && state.cleanup !== hubCleanup) {
      activeCleanup = state.cleanup;
    }
    state.cleanup = hubCleanup;
  }

  const tabSeg = segControl(
    tabDefs.map(t => ({ value: t.key, label: t.label, iconName: t.iconName })),
    activeTab,
    (v) => {
      if (v === activeTab) return;
      activeTab = v;
      mountTab(v);
    }
  );

  const quickLinks = [
    has('student.edit') ? btn('自定义学员字段', {
      size: 'sm', variant: 'outline', iconName: 'sliders',
      onClick: () => navigate('#students', { view: 'all', open_fields: '1' }),
    }) : null,
    has('report.view') ? btn('数据报表', {
      size: 'sm', variant: 'outline', iconName: 'bar-chart-3',
      onClick: () => navigate('#reports'),
    }) : null,
  ].filter(Boolean);

  m.append(
    el('div', { class: 'inv-hub-bar' },
      el('div', { class: 'row-between gap-2', style: 'flex-wrap:wrap;align-items:center' },
        tabSeg,
        quickLinks.length ? el('div', { class: 'row gap-1', style: 'flex-wrap:wrap' }, ...quickLinks) : null
      )
    ),
    tabHost
  );
  await mountTab(activeTab);
}

export { adminHub as admin };
