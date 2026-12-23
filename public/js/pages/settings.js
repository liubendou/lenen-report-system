// 系统设置、安全健康体检、数据库热备份管理与收费方案模板（仅校长系统账号可见）
import {
  api, state, applySettings, fmtDT, fmtBytes, fmtUptime, fmtMoney,
  downloadFile, onDataChange, navigate,
} from '../api.js';
import {
  el, btn, pill, pageHeader, emptyState, skeletonRows, toast, runAction,
} from '../ui.js';
import { FEE_ITEMS } from '../fee_editor.js';
import { openFeePresetManager } from '../fee_presets.js';

export async function settings(m) {
  if (!state.me || !state.me.system) {
    m.append(
      pageHeader('系统设置', '仅校长系统账号可访问'),
      el('section', { class: 'panel' }, emptyState('shield-alert', '暂无权限', '系统设置、运行体检与数据库备份仅限校长系统账号操作。'))
    );
    return;
  }

  const body = el('div', { class: 'stack' }, skeletonRows(4));
  m.append(
    pageHeader('系统设置与运维', '配置机构品牌、考勤迟到线、打印纸型、收费方案模板，并管理数据库热备份（VACUUM INTO，不阻塞读写）',
      btn('刷新状态', { variant: 'outline', iconName: 'refresh', onClick: () => load(false) })
    ),
    body
  );

  async function load(silent = false) {
    let sj, pj;
    try {
      [sj, pj] = await Promise.all([
        api('/api/settings', undefined, 'GET', { silent }),
        api('/api/fee-presets', undefined, 'GET', { silent }),
      ]);
    } catch (e) {
      body.replaceChildren(el('div', { class: 'panel text-danger' }, e.message));
      return;
    }

    const cfg = sj.settings || {};
    const sys = sj.system || {};
    const presets = (pj && pj.presets) || [];
    applySettings(cfg);

    // 1. 运行健康与安全状态
    const kpi = (label, val, sub) => el('div', { class: 'kpi' },
      el('div', { class: 'kpi-label' }, label),
      el('div', { class: 'kpi-val', style: 'font-size:1.35rem' }, String(val)),
      sub ? el('div', { class: 'kpi-sub num' }, sub) : null
    );
    const counts = sys.counts || {};
    const healthSec = el('section', { class: 'panel stack-sm' },
      el('div', { class: 'panel-head', style: 'margin-bottom:0' },
        el('div', {},
          el('h2', { class: 'panel-title' }, '运行健康与安全体检'),
          el('p', { class: 'panel-sub num' }, `版本 v${sys.version || state.version} · Node ${sys.node || ''} · 已连续运行 ${fmtUptime(sys.uptime)}`)
        ),
        el('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap' },
          sys.https ? pill('HTTPS 已启用', 'ok') : pill('当前为 HTTP 明文', 'warn'),
          sys.adminDefaultPending ? pill('校长待修改初始密码', 'danger') : pill('校长密码已修改', 'ok'),
          pill(`实时连接 ${sys.sseClients || 0}（${sys.sseUsers || 0} 人）`, 'info')
        )
      ),
      !sys.https ? el('div', { class: 'notice' }, el('span', {}, '提示：检测到当前通过 HTTP 访问。公网部署建议在 Nginx / Caddy 前置配置 HTTPS 证书，开启后登录 Cookie 会自动启用 Secure 标记。')) : null,
      el('div', { class: 'grid-kpi' },
        kpi('数据库体积', fmtBytes(sys.dbBytes), 'SQLite WAL 模式'),
        kpi('历史备份', `${sys.backupCount || 0} 份`, `共占 ${fmtBytes(sys.backupBytes)}`),
        kpi('学生总数', counts.students || 0, `宿舍 ${counts.dorms || 0} 间`),
        kpi('员工账号', counts.users || 0, `审计 ${counts.audit || 0} 条`)
      )
    );

    // 2. 基础配置表单
    const fOrg = el('input', { class: 'input', value: cfg.org_name || '', maxlength: 40 });
    const fCamp = el('input', { class: 'input', value: cfg.camp_name || '', maxlength: 40 });
    const fLate = el('input', { type: 'time', class: 'input num', value: cfg.late_time || '', style: 'flex:1;min-width:0' });
    const fPaper = el('select', { class: 'select' },
      el('option', { value: 'a4', selected: cfg.print_paper !== 'thermal' }, 'A4 标准纸'),
      el('option', { value: 'thermal', selected: cfg.print_paper === 'thermal' }, '80mm 热敏小票纸')
    );
    const fKeep = el('input', { type: 'number', min: 5, max: 90, class: 'input num', value: cfg.backup_keep || '30' });
    const fKeyLostFee = el('input', { type: 'number', min: 0, max: 1000, step: '0.01', class: 'input num', value: cfg.key_lost_fee !== undefined && cfg.key_lost_fee !== '' ? String(cfg.key_lost_fee) : '10' });
    const fFooter = el('input', { class: 'input', value: cfg.print_footer || '', maxlength: 120, placeholder: '打印在报到回执单底部的温馨提示' });
    const fAutoNext = el('input', { type: 'checkbox', checked: cfg.checkin_auto_next === '1' });
    const fStrictStock = el('input', { type: 'checkbox', checked: cfg.strict_stock === '1' });
    const fFeeGate = el('input', { type: 'checkbox', checked: cfg.fee_gate_strict !== '0' });

    const saveBtn = btn('保存系统设置', {
      type: 'submit', iconName: 'check',
    });
    const cfgForm = el('form', {
      class: 'stack-sm',
      onsubmit: async (e) => {
        e.preventDefault();
        const r = await runAction(saveBtn, () => api('/api/settings/save', {
          org_name: fOrg.value.trim(),
          camp_name: fCamp.value.trim(),
          late_time: fLate.value.trim(),
          print_paper: fPaper.value,
          backup_keep: Number(fKeep.value) || 30,
          key_lost_fee: fKeyLostFee.value.trim() === '' ? '10' : String(Math.max(0, Math.min(1000, Number(fKeyLostFee.value) || 0))),
          print_footer: fFooter.value.trim(),
          checkin_auto_next: fAutoNext.checked ? '1' : '0',
          strict_stock: fStrictStock.checked ? '1' : '0',
          fee_gate_strict: fFeeGate.checked ? '1' : '0',
        }), {
          okMsg: '系统设置已保存并同步到所有在线终端',
        });
        if (r && r.settings) applySettings(r.settings);
      },
    },
      el('div', { class: 'grid-2', style: 'gap:12px' },
        el('div', { class: 'field' }, el('label', {}, '机构名称（显示在登录页、侧栏与打印回执）'), fOrg),
        el('div', { class: 'field' }, el('label', {}, '营期 / 系统副标题'), fCamp),
        el('div', { class: 'field' },
          el('label', {}, '考勤迟到判定线（HH:MM，留空不判定迟到）'),
          el('div', { class: 'row', style: 'gap:6px;flex-wrap:nowrap' }, fLate, btn('清空', { size: 'sm', variant: 'outline', onClick: () => { fLate.value = ''; } }))
        ),
        el('div', { class: 'field' }, el('label', {}, '默认回执打印纸型'), fPaper),
        el('div', { class: 'field' }, el('label', {}, '每日自动备份保留份数（5-90 份）'), fKeep),
        el('div', { class: 'field' }, el('label', {}, '宿舍钥匙/锁丢失默认扣押金（元，0-1000）'), fKeyLostFee),
        el('div', { class: 'field' }, el('label', {}, '回执单页脚提示语'), fFooter)
      ),
      el('label', { class: 'check-label' }, fAutoNext, '报到工作台默认开启「办完自动切换下一位」'),
      el('div', { class: 'stack-sm', style: 'gap:4px' },
        el('label', { class: 'check-label' }, fStrictStock, '库存不足时禁止发放物资/教材（严格库存模式）'),
        el('span', { class: 'field-hint', style: 'margin:0;padding-left:24px' }, '默认关闭：允许先发放后补入库并红标预警；开启后若扣减会导致负库存则拦截并提示先入库。')
      ),
      el('div', { class: 'stack-sm', style: 'gap:4px' },
        el('label', { class: 'check-label' }, fFeeGate, '未交清必缴费用时拦截分宿舍/领物资/发教材（推荐开启）'),
        el('span', { class: 'field-hint', style: 'margin:0;padding-left:24px' }, '开启后未交清学生需先缴费；具备「未缴特批放行」权限的账号仍可填写原因特批办理。')
      ),
      el('div', { class: 'row' }, saveBtn)
    );
    const cfgSec = el('section', { class: 'panel stack-sm' },
      el('h2', { class: 'panel-title', style: 'margin:0' }, '基础参数设置'),
      cfgForm
    );

    // 3. 备份管理
    const bkBtn = btn('立即热备份', {
      iconName: 'database',
      onClick: async () => {
        const r = await runAction(bkBtn, () => api('/api/backups/create', {}), {
          okMsg: res => `备份已生成：${res.name}（${fmtBytes(res.size)}）`,
        });
        if (r !== undefined) load(true);
      },
    });
    const backups = sys.backups || [];
    const bkTbl = backups.length
      ? el('div', { class: 'table-wrap', style: 'max-height:280px;overflow:auto' }, el('table', { class: 'tbl' },
          el('thead', {}, el('tr', {}, el('th', {}, '备份文件'), el('th', {}, '大小'), el('th', {}, '生成时间'), el('th', {}, '操作'))),
          el('tbody', {}, ...backups.map(b => el('tr', {},
            el('td', { class: 'num nowrap' }, el('strong', {}, b.name)),
            el('td', { class: 'num nowrap' }, fmtBytes(b.size)),
            el('td', { class: 'num muted nowrap' }, fmtDT(b.mtime)),
            el('td', { class: 'nowrap' }, btn('下载', {
              size: 'sm', variant: 'outline', iconName: 'download',
              onClick: () => downloadFile(`/api/backups/download?name=${encodeURIComponent(b.name)}`, b.name).catch(e => toast(e.message, 'err')),
            }))
          )))
        ))
      : emptyState('database', '暂无备份文件', '点击右上角「立即热备份」创建第一份快照，或等待系统每日 03:00 自动备份。');

    const bkSec = el('section', { class: 'panel stack-sm' },
      el('div', { class: 'panel-head', style: 'margin-bottom:0' },
        el('div', {},
          el('h2', { class: 'panel-title' }, '数据库备份管理'),
          el('p', { class: 'panel-sub' }, `采用 SQLite VACUUM INTO 在线热备，不中断业务；最多保留 ${cfg.backup_keep || 30} 份`)
        ),
        bkBtn
      ),
      bkTbl
    );

    // 4. 收费方案模板
    const prTbl = presets.length
      ? el('div', { class: 'table-wrap' }, el('table', { class: 'tbl' },
          el('thead', {}, el('tr', {},
            el('th', {}, '方案名称'), el('th', {}, '适用班级'),
            ...FEE_ITEMS.map(it => el('th', {}, it)),
            el('th', {}, '合计'), el('th', {}, '操作')
          )),
          el('tbody', {}, ...presets.map(p => {
            const sum = FEE_ITEMS.reduce((a, it) => a + (Number(p.items[it]) || 0), 0);
            return el('tr', {},
              el('td', { class: 'nowrap' }, el('strong', {}, p.name), ' ', p.is_default ? pill('默认', 'ok') : null),
              el('td', { class: 'nowrap' }, p.class_name || el('span', { class: 'muted' }, '通用')),
              ...FEE_ITEMS.map(it => el('td', { class: 'num nowrap' }, fmtMoney(p.items[it]))),
              el('td', { class: 'num nowrap' }, el('strong', {}, fmtMoney(sum))),
              el('td', { class: 'nowrap' }, btn('编辑 / 管理', {
                size: 'sm', variant: 'outline',
                onClick: () => openFeePresetManager(() => load(true)),
              }))
            );
          }))
        ))
      : emptyState('wallet', '暂无收费方案模板', '可新建常用班型收费标准，前台登记缴费时一键套用。');

    const prSec = el('section', { class: 'panel stack-sm' },
      el('div', { class: 'panel-head', style: 'margin-bottom:0' },
        el('div', {}, el('h2', { class: 'panel-title' }, '收费方案模板'), el('p', { class: 'panel-sub' }, '与缴费页面实时共享，一键填入各项目标准金额')),
        el('div', { class: 'row', style: 'gap:6px' },
          btn('前往缴费页', { size: 'sm', variant: 'outline', onClick: () => navigate('#fees') }),
          btn('管理收费方案', { size: 'sm', iconName: 'plus', onClick: () => openFeePresetManager(() => load(true)) })
        )
      ),
      prTbl
    );

    body.replaceChildren(healthSec, cfgSec, bkSec, prSec);
  }

  const unsub = onDataChange(['settings'], () => load(true));
  state.cleanup = () => unsub();
  await load(false);
}
