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
import { openReaderHelpDialog } from '../idcard_reader.js';
import { openLodgingStandardsDialog, parseLodgingStandardsFE } from '../lodging_standards.js';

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
    let sj, pj, smsj;
    try {
      [sj, pj, smsj] = await Promise.all([
        api('/api/settings', undefined, 'GET', { silent }),
        api('/api/fee-presets', undefined, 'GET', { silent }),
        api('/api/sms/config', undefined, 'GET', { silent: true }).catch(() => ({})),
      ]);
    } catch (e) {
      body.replaceChildren(el('div', { class: 'panel text-danger' }, e.message));
      return;
    }

    const cfg = sj.settings || {};
    const sys = sj.system || {};
    const presets = (pj && pj.presets) || [];
    const smsCfg = (smsj && (smsj.config || smsj)) || {};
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
    const fReportDate = el('input', { type: 'date', class: 'input num', value: cfg.report_date || '', style: 'flex:1;min-width:0' });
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
          report_date: fReportDate.value.trim(),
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
          el('label', {}, '本期报到日期（报到当天自动提醒联系未到学员，可随时修改）'),
          el('div', { class: 'row', style: 'gap:6px;flex-wrap:nowrap' }, fReportDate, btn('清空', { size: 'sm', variant: 'outline', onClick: () => { fReportDate.value = ''; } }))
        ),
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

    // 5. 报到完成短信通知网关配置
    const SMS_PROVIDER_META = {
      aliyun: { label: '已启用阿里云', tone: 'ok' },
      tencent: { label: '已启用腾讯云', tone: 'ok' },
      webhook: { label: '已启用 Webhook', tone: 'ok' },
    };
    const initProvider = smsCfg.sms_provider || cfg.sms_provider || '';
    const smsConfigured = !!(smsCfg.configured && initProvider && SMS_PROVIDER_META[initProvider]);
    const smsStatusBadge = smsConfigured
      ? el('span', { class: 'sms-status-pill' }, pill(SMS_PROVIDER_META[initProvider].label, SMS_PROVIDER_META[initProvider].tone))
      : el('span', { class: 'sms-status-pill' }, pill('未配置（使用一键复制文案兜底）', 'warn'));

    const sProvider = el('select', { class: 'select' },
      el('option', { value: '', selected: !initProvider }, '暂不启用真发（仅一键复制文案兜底）'),
      el('option', { value: 'aliyun', selected: initProvider === 'aliyun' }, '阿里云短信（Dysmsapi）'),
      el('option', { value: 'tencent', selected: initProvider === 'tencent' }, '腾讯云短信（TC3）'),
      el('option', { value: 'webhook', selected: initProvider === 'webhook' }, '通用 HTTP Webhook')
    );
    const sSignName = el('input', { class: 'input', value: smsCfg.sms_sign_name || cfg.sms_sign_name || '', maxlength: 40, placeholder: '如：乐恩教育' });
    const sTplCode = el('input', { class: 'input', value: smsCfg.sms_template_code || cfg.sms_template_code || '', maxlength: 80, placeholder: '阿里云 TemplateCode / 腾讯云 TemplateId' });
    const sSdkAppId = el('input', { class: 'input num', value: smsCfg.sms_sdk_app_id || cfg.sms_sdk_app_id || '', maxlength: 40, placeholder: '如：1400000000' });
    const sRegion = el('input', { class: 'input', value: smsCfg.sms_region || cfg.sms_region || 'ap-guangzhou', maxlength: 40, placeholder: '默认 ap-guangzhou' });
    const sKeyId = el('input', {
      class: 'input',
      value: '',
      maxlength: 120,
      autocomplete: 'off',
      placeholder: smsCfg.access_key_id_mask ? `已配置：${smsCfg.access_key_id_mask}（留空保持不变）` : '请输入 AccessKey ID / SecretId',
    });
    const sKeySecret = el('input', {
      type: 'password',
      class: 'input',
      value: '',
      maxlength: 160,
      autocomplete: 'new-password',
      placeholder: smsCfg.has_secret ? '已配置，留空保持不变' : '请输入 AccessKey Secret / SecretKey',
    });
    const sClearSecret = el('input', { type: 'checkbox' });
    const sWebhookUrl = el('input', {
      class: 'input',
      value: smsCfg.sms_webhook_url || cfg.sms_webhook_url || '',
      maxlength: 300,
      placeholder: 'https://example.com/sms-hook',
    });
    const sWebhookToken = el('input', {
      type: 'password',
      class: 'input',
      value: '',
      maxlength: 200,
      autocomplete: 'new-password',
      placeholder: smsCfg.has_webhook_token ? '已配置，留空保持不变' : 'Bearer Token 或签名密钥（可选）',
    });
    const sClearToken = el('input', { type: 'checkbox' });

    const defaultSmsTpl = '【{org}】{name}同学您好，您已完成报到！班级：{class}，教室：{classroom}，座位号：{seat}，宿舍：{dorm}。祝学习顺利！';
    const sMsgTpl = el('textarea', {
      class: 'input',
      rows: 3,
      maxlength: 500,
      style: 'resize:vertical;min-height:76px;font:inherit',
    }, smsCfg.sms_message_tpl || cfg.sms_message_tpl || defaultSmsTpl);
    sMsgTpl.value = smsCfg.sms_message_tpl || cfg.sms_message_tpl || defaultSmsTpl;

    const previewTextEl = el('div', { style: 'white-space:pre-wrap;line-height:1.6' }, '');
    const sampleVars = {
      org: cfg.org_name || '乐恩教育',
      name: '张小明',
      class: '强化一班',
      classroom: '大教室101',
      seat: 'A03',
      dorm: '1号楼201 · 1上',
      report_no: 'B012',
    };
    const updateSmsPreview = () => {
      const tpl = sMsgTpl.value || '';
      previewTextEl.textContent = tpl.replace(/\{(org|name|class|classroom|seat|dorm|report_no)\}/g, (_, k) => sampleVars[k] || '');
    };
    sMsgTpl.addEventListener('input', updateSmsPreview);
    updateSmsPreview();

    const tplVars = ['{org}', '{name}', '{class}', '{classroom}', '{seat}', '{dorm}', '{report_no}'];
    const insertVar = (token) => {
      const start = sMsgTpl.selectionStart ?? sMsgTpl.value.length;
      const end = sMsgTpl.selectionEnd ?? sMsgTpl.value.length;
      const v = sMsgTpl.value;
      sMsgTpl.value = v.slice(0, start) + token + v.slice(end);
      sMsgTpl.focus();
      const pos = start + token.length;
      try { sMsgTpl.setSelectionRange(pos, pos); } catch {}
      updateSmsPreview();
    };

    const signField = el('div', { class: 'field' }, el('label', {}, '短信签名（sms_sign_name）'), sSignName);
    const tplCodeField = el('div', { class: 'field' }, el('label', {}, '模板 Code / ID（sms_template_code）'), sTplCode);
    const sdkAppField = el('div', { class: 'field' }, el('label', {}, 'SmsSdkAppId（腾讯云必填）'), sSdkAppId);
    const regionField = el('div', { class: 'field' }, el('label', {}, '地域（sms_region）'), sRegion);
    const keyIdField = el('div', { class: 'field' }, el('label', {}, 'AccessKey ID / SecretId'), sKeyId);
    const keySecretField = el('div', { class: 'field' },
      el('label', {}, 'AccessKey Secret / SecretKey'),
      sKeySecret,
      (smsCfg.has_secret || smsCfg.has_access_key_id) ? el('label', { class: 'check-label', style: 'margin-top:4px;font-size:12px' }, sClearSecret, '清空已保存的 Secret / ID') : null
    );
    const webhookUrlField = el('div', { class: 'field' }, el('label', {}, 'Webhook URL（POST JSON）'), sWebhookUrl);
    const webhookTokenField = el('div', { class: 'field' },
      el('label', {}, 'Bearer Token / 签名密钥（可选）'),
      sWebhookToken,
      smsCfg.has_webhook_token ? el('label', { class: 'check-label', style: 'margin-top:4px;font-size:12px' }, sClearToken, '清空已保存的 Webhook Token') : null
    );

    const dynamicFields = el('div', { class: 'grid-2', style: 'gap:12px' },
      signField, tplCodeField, sdkAppField, regionField, keyIdField, keySecretField, webhookUrlField, webhookTokenField
    );
    const syncSmsFields = () => {
      const pv = sProvider.value;
      const isAli = pv === 'aliyun';
      const isTx = pv === 'tencent';
      const isWh = pv === 'webhook';
      dynamicFields.hidden = !pv;
      signField.hidden = !(isAli || isTx);
      tplCodeField.hidden = !(isAli || isTx);
      sdkAppField.hidden = !isTx;
      regionField.hidden = !isTx;
      keyIdField.hidden = !(isAli || isTx);
      keySecretField.hidden = !(isAli || isTx);
      webhookUrlField.hidden = !isWh;
      webhookTokenField.hidden = !isWh;
    };
    sProvider.addEventListener('change', syncSmsFields);
    syncSmsFields();

    const smsSaveBtn = btn('保存短信网关设置', { type: 'submit', iconName: 'check' });
    const smsForm = el('form', {
      class: 'stack-sm',
      onsubmit: async (e) => {
        e.preventDefault();
        const payload = {
          sms_provider: sProvider.value,
          sms_sign_name: sSignName.value.trim(),
          sms_template_code: sTplCode.value.trim(),
          sms_sdk_app_id: sSdkAppId.value.trim(),
          sms_region: sProvider.value === 'tencent' ? (sRegion.value.trim() || 'ap-guangzhou') : (sProvider.value === 'aliyun' ? 'cn-hangzhou' : ''),
          sms_webhook_url: sWebhookUrl.value.trim(),
          sms_message_tpl: sMsgTpl.value.trim() || defaultSmsTpl,
        };
        if (sClearSecret.checked) {
          payload.clear_secret = true;
          payload.sms_access_key_id = '';
          payload.sms_access_key_secret = '';
        } else {
          if (sKeyId.value.trim()) payload.sms_access_key_id = sKeyId.value.trim();
          if (sKeySecret.value.trim()) payload.sms_access_key_secret = sKeySecret.value.trim();
        }
        if (sClearToken.checked) {
          payload.clear_webhook_token = true;
          payload.sms_webhook_token = '';
        } else if (sWebhookToken.value.trim()) {
          payload.sms_webhook_token = sWebhookToken.value.trim();
        }
        const r = await runAction(smsSaveBtn, () => api('/api/sms/config', payload), {
          okMsg: '短信网关设置已保存',
        });
        if (r !== undefined) load(true);
      },
    },
      el('div', { class: 'field', style: 'max-width:420px' }, el('label', {}, '短信服务商'), sProvider),
      dynamicFields,
      el('div', { class: 'field' },
        el('label', {}, '报到完成通知文案模板（支持点击下方变量插入）'),
        el('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap;margin-bottom:6px' },
          ...tplVars.map(tv => btn(tv, { size: 'sm', variant: 'outline', onClick: () => insertVar(tv) }))
        ),
        sMsgTpl
      ),
      el('div', { class: 'sms-preview-box' },
        el('div', { class: 'muted', style: 'font-size:12px;margin-bottom:4px;font-weight:600' }, '实时示例预览：'),
        previewTextEl
      ),
      el('div', { class: 'row' }, smsSaveBtn)
    );
    const smsSec = el('section', { class: 'panel stack-sm' },
      el('div', { class: 'panel-head', style: 'margin-bottom:0' },
        el('div', {},
          el('h2', { class: 'panel-title' }, '报到完成短信通知网关'),
          el('p', { class: 'panel-sub' }, '零依赖原生对接阿里云 / 腾讯云 / Webhook；密钥仅写入受保护配置，绝不回显或进入审计日志')
        ),
        smsStatusBadge
      ),
      smsForm
    );

    // 4.5 住宿房型标准价目表快捷入口
    const stdItems = parseLodgingStandardsFE(cfg.lodging_standards);
    const stdPriced = stdItems.filter(x => x.price > 0);
    const lodgingStdSec = el('section', { class: 'panel stack-sm' },
      el('div', { class: 'panel-head', style: 'margin-bottom:0' },
        el('div', {},
          el('h2', { class: 'panel-title' }, '封训住宿房型标准价目表（6/8人间 · 32/42天）'),
          el('p', { class: 'panel-sub' },
            stdPriced.length
              ? `当前已设价目：${stdPriced.map(x => `${x.room_type}${x.stay_days ? '·' + x.stay_days + '天' : ''} ¥${x.price}`).join(' ｜ ')}`
              : '配置本期 6人间/8人间 × 32天/42天 标准价格后，导入自动双向校对防错，分宿舍严格做到「富裕期不混住、最后尾房可混住」'
          )
        ),
        btn('配置住宿标准价目', {
          size: 'sm',
          variant: 'primary',
          onClick: () => openLodgingStandardsDialog({ standards: stdItems, onSaved: () => load(true) }),
        })
      )
    );

    // 5. 现场硬件读卡助手下载
    const readerSec = el('section', { class: 'panel stack-sm' },
      el('div', { class: 'panel-head', style: 'margin-bottom:0' },
        el('div', {},
          el('h2', { class: 'panel-title' }, '现场硬件工具 · 二代身份证读卡助手'),
          el('p', { class: 'panel-sub' }, '适用山东卡尔 KT8003(M) 及标准公安部 USB-SAM 读卡器；支持 Windows 电脑一键安装与 Android 手机 OTG 免驱直连')
        ),
        el('div', { class: 'row gap-2', style: 'flex-wrap:wrap' },
          btn('安装与使用指引', { size: 'sm', variant: 'outline', iconName: 'info', onClick: () => openReaderHelpDialog() }),
          btn('下载 Windows 版 (.exe)', {
            size: 'sm',
            iconName: 'download',
            onClick: (e) => runAction(e.currentTarget, () => downloadFile('/api/tools/idcard-reader-win', '乐恩身份证读卡助手-安装包.exe'), {
              okMsg: '开始下载 Windows 读卡助手安装包',
            }),
          }),
          btn('下载安卓版 (.apk)', {
            size: 'sm',
            variant: 'primary',
            iconName: 'download',
            onClick: () => {
              const a = document.createElement('a');
              a.href = '/api/tools/idcard-reader-android';
              a.download = '乐恩身份证读卡助手-安卓版.apk';
              document.body.appendChild(a);
              a.click();
              a.remove();
              toast('开始下载安卓版读卡助手 (.apk)', 'ok');
            },
          })
        )
      )
    );

    body.replaceChildren(healthSec, cfgSec, smsSec, lodgingStdSec, readerSec, bkSec, prSec);
  }

  const unsub = onDataChange(['settings'], () => load(true));
  state.cleanup = () => unsub();
  await load(false);
}
