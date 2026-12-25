'use strict';
/* 乐恩办公系统 v4.5.1 盲审安全与一致性修复专项回归测试：
   1. 权限提权防护与强随机初始密码（phone 后 6 位失效、空 custom 400、防自升/改己岗/越权指派、下拉接口脱敏 username）
   2. fail-closed 校区/班级/楼栋隔离（type:'classes'、campus||building 同名楼栋区分、fee-presets 默认方案 403）
   3. SMS 密钥脱敏与 SSRF 阻断（非 _system 隐藏 webhook_url、settings/save 忽略 sms_*、默认阻断回环/IPv6/NAT64）
   4. 对账净额精确计算（幂等、188->189=189、撤回清零、仅改支付方式 delta=0）
   5. auto-seat zone 模式尊重 only_paid 与 seat/swap 缴费门禁
   6. 物资/教材修正门禁、迁移校区同步流水与 revert 校核、非法枚举值 400、overview fee_ok
   7. 离校扣款保护、refund 必填（允许 0）、inspect 保留 deduct_key、钥匙状态机与日志脱敏
   8. xlsxmini 防 RangeError/线性解析/稀疏上限/空白前导公式注入、TZ=UTC fmtDT、默认 DENY/frame-ancestors、XFF 信任右端、索引命中、checkin/lookup 精准查询与禁身份证子串枚举
   运行：node test/v4-5-1-blind-review-regression.js */
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.LENEN_V451_PORT) || 8833;
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const util = require(path.join(ROOT, 'lib/util'));
const sms = require(path.join(ROOT, 'lib/sms'));
const xlsx = require(path.join(ROOT, 'lib/xlsxmini'));
const { makeXlsx } = xlsx;

let passed = 0;
let failed = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) {
    passed += 1;
    console.log(`  [ok] ${name}`);
  } else {
    failed += 1;
    fails.push(name + (detail ? ` => ${detail}` : ''));
    console.log(`  [FAIL] ${name} ${detail}`);
  }
}

function makeId(prefix17) {
  const w = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const m = ['1', '0', 'X', '9', '8', '7', '6', '5', '4', '3', '2'];
  let s = 0;
  for (let i = 0; i < 17; i++) s += Number(prefix17[i]) * w[i];
  return prefix17 + m[s % 11];
}

function jar(base = BASE) {
  let cookie = '';
  return {
    get cookie() { return cookie; },
    async call(method, urlPath, body, headers = {}) {
      const h = { ...headers };
      if (cookie) h.Cookie = cookie;
      let payload;
      if (body !== undefined) {
        h['Content-Type'] = 'application/json';
        payload = JSON.stringify(body);
      }
      const res = await fetch(base + urlPath, { method, headers: h, body: payload });
      const sc = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
      if (sc.length) cookie = sc.map(x => x.split(';')[0]).join('; ');
      const buf = Buffer.from(await res.arrayBuffer());
      const text = buf.toString('utf8');
      let j = null;
      try { j = JSON.parse(text); } catch {}
      return { status: res.status, headers: res.headers, buf, text, j };
    },
  };
}

function startServer(port, dataDir, extraEnv = {}) {
  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: { ...process.env, LENEN_PORT: String(port), LENEN_DATA: dataDir, ...extraEnv },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  srv.stderr.on('data', d => { stderr += d.toString(); });
  return { srv, getStderr: () => stderr };
}

async function waitUp(base) {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(base + '/api/health');
      if (r.ok) return true;
    } catch {}
    await sleep(100);
  }
  return false;
}

async function stopServer(srv) {
  if (!srv || srv.exitCode !== null) return;
  srv.kill('SIGTERM');
  await new Promise(res => {
    const t = setTimeout(() => { try { srv.kill('SIGKILL'); } catch {} res(); }, 3000);
    srv.once('exit', () => { clearTimeout(t); res(); });
  });
}

(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lenen-v451-'));
  const proc = startServer(PORT, dataDir, { LENEN_TRUST_PROXY: '1', LENEN_TRUST_PROXY_HOPS: '1' });
  try {
    if (!(await waitUp(BASE))) throw new Error('v4.5.1 测试服务启动超时');
    const anon = jar();
    const adm = jar();

    // ================= 0. 纯函数 / 安全性单元测试 =================
    console.log('0. 纯函数与解析/SSRF/时区安全');
    ok('sms.isAllowedWebhookUrl 默认阻断回环/IPv6/NAT64/元数据域名',
      !sms.isAllowedWebhookUrl('http://127.0.0.1:8800/api/health') &&
      !sms.isAllowedWebhookUrl('https://127.0.0.1:8800/x') &&
      !sms.isAllowedWebhookUrl('https://[::1]/x') &&
      !sms.isAllowedWebhookUrl('https://[64:ff9b::a9fe:a9fe]/x') &&
      sms.isAllowedWebhookUrl('https://example.com/hook'));

    ok('campusInScope 空班级拒具名校区；dormScopeSql classes 模式严格过滤',
      util.campusInScope({ _scope: { type: 'classes', classes: [] } }, '东校区', null) === false &&
      util.dormScopeSql({ _scope: { type: 'classes', classes: ['东一班'] } }, '', null).clause === '1=0');

    const badEntityXml = '<x a="&#99999999;">&#99999999;ok</x>';
    let noRangeErr = false;
    try {
      const xml = '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>&#99999999;ok</t></is></c></row></sheetData></worksheet>';
      const buf = makeMinimalXlsx(xml);
      const parsed = xlsx.parseSpreadsheet('bad.xlsx', buf.toString('base64'));
      noRangeErr = Array.isArray(parsed) && parsed.length === 1;
    } catch (e) {
      noRangeErr = !(e instanceof RangeError);
    }
    const t0 = Date.now();
    const unclosedRows = '<row r="1">'.repeat(3000);
    const unclosedBuf = makeMinimalXlsx(`<worksheet><sheetData>${unclosedRows}</sheetData></worksheet>`);
    xlsx.parseSpreadsheet('unclosed.xlsx', unclosedBuf.toString('base64'));
    const unclosedMs = Date.now() - t0;

    let sparseErr = '';
    try {
      const cells = [];
      for (let r = 1; r <= 1200; r++) {
        cells.push(`<row r="${r}"><c r="TD${r}" t="inlineStr"><is><t>x</t></is></c></row>`);
      }
      const spBuf = makeMinimalXlsx(`<worksheet><sheetData>${cells.join('')}</sheetData></worksheet>`);
      const sp = xlsx.parseSpreadsheet('sparse.xlsx', spBuf.toString('base64'));
      sparseErr = sp.length > 0 && sp[0].length <= 500 ? 'capped' : 'uncapped';
    } catch (e) {
      sparseErr = 'capped';
    }
    const csvOut = xlsx.toCsv([[' =1+1', ' +cmd', 'safe']]);
    ok('xlsxmini 防 RangeError、线性解析、稀疏表防炸内存、前导空白公式转义',
      noRangeErr && unclosedMs < 1000 && sparseErr === 'capped' &&
      (csvOut.includes("'=1+1") || csvOut.includes("' =1+1")),
      JSON.stringify({ noRangeErr, unclosedMs, sparseErr, csvOut, badEntityXmlLen: badEntityXml.length }));

    const tzOut = execFileSync(process.execPath, ['-e', `console.log(require(${JSON.stringify(path.join(ROOT, 'lib/util'))}).fmtDT('2026-06-01 09:00:00'))`], {
      env: { ...process.env, TZ: 'UTC' },
      encoding: 'utf8',
    }).trim();
    ok('TZ=UTC 下 fmtDT 按北京时间解析朴素时间不漂移 8 小时', tzOut === '2026-06-01 09:00:00', tzOut);

    // ================= 1. 安全头 / 代理限流 / 初始化 =================
    console.log('1. 默认防点击劫持头与可信代理右端限流');
    const home = await anon.call('GET', '/');
    const csp = home.headers.get('content-security-policy') || '';
    ok('默认 X-Frame-Options: DENY 与 CSP frame-ancestors \'none\'',
      home.headers.get('x-frame-options') === 'DENY' && csp.includes("frame-ancestors 'none'"),
      JSON.stringify({ xfo: home.headers.get('x-frame-options'), csp }));

    const nullPath = await anon.call('GET', '/api/health%00.png');
    ok('路径含 NUL 字节返回 400', nullPath.status === 400, nullPath.status);

    // 左端伪造 X-Forwarded-For，右端固定 203.0.113.99 连续失败应被锁定 429
    let xff429 = false;
    for (let i = 0; i < 6; i++) {
      const r = await anon.call('POST', '/api/login', { username: 'xffuser', password: 'wrong-password' }, {
        'X-Forwarded-For': `198.51.100.${i + 1}, 203.0.113.99`,
      });
      if (r.status === 429) { xff429 = true; break; }
    }
    ok('X-Forwarded-For 左端伪造 IP 无法绕过登录限流 (429)', xff429);

    await adm.call('POST', '/api/login', { username: 'admin', password: 'change-me-on-first-login' });
    await adm.call('POST', '/api/my/password', { old: 'change-me-on-first-login', new: 'AdminV451Pass!' });

    const cpE = (await adm.call('POST', '/api/campuses/save', { name: '东校区' })).j.id;
    const cpW = (await adm.call('POST', '/api/campuses/save', { name: '西校区' })).j.id;
    const clE = (await adm.call('POST', '/api/classes/save', { name: '东一班', campus_id: cpE })).j.id;
    await adm.call('POST', '/api/classes/save', { name: '西一班', campus_id: cpW });

    // ================= 2. 强初始密码 / 提权防护 / 下拉脱敏 =================
    console.log('2. 强初始密码、提权防护与员工下拉脱敏');
    const emptyScope = await adm.call('POST', '/api/positions/save', {
      name: '空范围异常岗',
      perms: ['student.view'],
      scope: { type: 'custom', campuses: [], classes: [], buildings: [], dorms: [] },
    });
    ok('显式提交空 custom scope 返回 400', emptyScope.status === 400, emptyScope.status);

    await adm.call('POST', '/api/positions/save', {
      name: '东校人事',
      perms: ['student.view', 'admin.positions', 'admin.users', 'sms.send', 'fee.edit', 'office.manage', 'watercard.manage', 'classroom.view', 'supply.record'],
      scope: { type: 'custom', campuses: ['东校区'], classes: [], buildings: [], dorms: [] },
    });
    await adm.call('POST', '/api/positions/save', {
      name: '全校高权岗',
      perms: ['student.view', 'admin.settings', 'report.export'],
      scope: { type: 'all' },
    });
    const posList = (await adm.call('GET', '/api/positions')).j.positions;
    const pidHr = posList.find(p => p.name === '东校人事').id;
    const pidHigh = posList.find(p => p.name === '全校高权岗').id;

    const hrAdd = await adm.call('POST', '/api/users/add', { name: '东人事', phone: '13800009001', position_id: pidHr });
    const highAdd = await adm.call('POST', '/api/users/add', { name: '全校高管', phone: '13800009002', position_id: pidHigh });
    const allUsers = (await adm.call('GET', '/api/users')).j.users || [];
    const highUserId = allUsers.find(u => u.username === '13800009002').id;
    const impUsers = await adm.call('POST', '/api/users/import', {
      filename: 'u.xlsx',
      b64: makeXlsx([['姓名', '手机号', '岗位'], ['导入员工', '13800009003', '东校人事']], 'U').toString('base64'),
    });
    const impPw = impUsers.j && impUsers.j.passwords && impUsers.j.passwords[0] ? impUsers.j.passwords[0].initpass : '';
    const weakLogin = await anon.call('POST', '/api/login', { username: '13800009001', password: '009001' });
    ok('users/add 与 users/import 返回强随机密码且旧手机号后 6 位登录 401',
      hrAdd.status === 200 && String(hrAdd.j.initpass || '').length >= 12 &&
      impPw.length >= 12 && weakLogin.status === 401,
      JSON.stringify({ addLen: String(hrAdd.j.initpass || '').length, impLen: impPw.length, weak: weakLogin.status }));

    const uHr = jar();
    await uHr.call('POST', '/api/login', { username: '13800009001', password: hrAdd.j.initpass });
    await uHr.call('POST', '/api/my/password', { old: hrAdd.j.initpass, new: 'HrV451Strong!' });
    const hrSelfId = (await uHr.call('GET', '/api/me')).j.user.id;
    const escAll = await uHr.call('POST', '/api/positions/save', { name: '越权全校岗', perms: ['student.view'], scope: { type: 'all' } });
    const escSelfPos = await uHr.call('POST', '/api/positions/save', { id: pidHr, name: '东校人事', perms: ['student.view'], scope: { type: 'custom', campuses: ['东校区'], classes: [], buildings: [], dorms: [] } });
    const escSetSelf = await uHr.call('POST', '/api/users/set', { id: hrSelfId, action: 'setpos', position_id: pidHr });
    const escResetHigh = await uHr.call('POST', '/api/users/reset-pass', { id: highUserId });
    ok('受限人事/岗位管理禁建全校岗、禁改自身岗位、禁自改岗位、禁重置高权/跨范围用户 (403)',
      [escAll, escSelfPos, escSetSelf, escResetHigh].every(r => r.status === 403),
      JSON.stringify([escAll.status, escSelfPos.status, escSetSelf.status, escResetHigh.status]));

    const clsDrop = (await adm.call('GET', '/api/classes')).j.teachers || [];
    const crDrop = (await adm.call('GET', '/api/classrooms')).j.teachers || [];
    const offDrop = (await adm.call('GET', '/api/office/list')).j.staff || [];
    ok('classes / classrooms / office/list 下拉人员列表不泄露登录账号 username',
      clsDrop.every(u => u.username === undefined) &&
      crDrop.every(u => u.username === undefined) &&
      offDrop.every(u => u.username === undefined),
      JSON.stringify({ clsDrop, crDrop, offDrop }));

    // ================= 3. SMS 配置隐藏与防覆盖 =================
    console.log('3. SMS webhook 隐藏与通用 settings 接口隔离');
    const setHook = await adm.call('POST', '/api/sms/config', {
      sms_provider: 'webhook',
      sms_webhook_url: 'https://hooks.example.com/sms-secret-path',
      sms_webhook_token: 'tok-secret-123456',
    });
    const hrMe = (await uHr.call('GET', '/api/me')).j;
    const hrSet = (await uHr.call('GET', '/api/settings')).j;
    await adm.call('POST', '/api/settings/save', { sms_webhook_url: 'https://evil.example.com/steal' });
    const admCfg = (await adm.call('GET', '/api/sms/config')).j;
    ok('非系统账号 /api/me 与 /api/settings 隐藏 sms_webhook_url；settings/save 忽略 sms_*',
      setHook.status === 200 &&
      !(hrMe.settings && hrMe.settings.sms_webhook_url) &&
      !(hrSet.settings && hrSet.settings.sms_webhook_url) &&
      admCfg.sms_webhook_url === 'https://hooks.example.com/sms-secret-path',
      JSON.stringify({ setHook: setHook.status, hrMeHook: hrMe.settings && hrMe.settings.sms_webhook_url, admHook: admCfg.sms_webhook_url }));

    // ================= 4. fail-closed 范围与同名楼栋区分 =================
    console.log('4. type:classes 隔离、campus||building 同名楼栋与默认收费方案越权');
    await adm.call('POST', '/api/positions/save', {
      name: '仅东一班',
      perms: ['student.view', 'classroom.view', 'office.manage', 'watercard.manage', 'report.view', 'report.export', 'dorm.view'],
      scope: { type: 'classes', classes: ['东一班'] },
    });
    const pidClsOnly = (await adm.call('GET', '/api/positions')).j.positions.find(p => p.name === '仅东一班').id;
    const clsOnlyAdd = await adm.call('POST', '/api/users/add', { name: '东一班管', phone: '13800009004', position_id: pidClsOnly });
    const uCls = jar();
    await uCls.call('POST', '/api/login', { username: '13800009004', password: clsOnlyAdd.j.initpass });
    await uCls.call('POST', '/api/my/password', { old: clsOnlyAdd.j.initpass, new: 'ClsV451Strong!' });

    const rCrW = await uCls.call('GET', '/api/classrooms?campus=' + encodeURIComponent('西校区'));
    const rOffW = await uCls.call('GET', '/api/office/list?campus=' + encodeURIComponent('西校区'));
    const rWcW = await uCls.call('GET', '/api/watercards/list?campus=' + encodeURIComponent('西校区'));
    const rPresetDef = await uHr.call('POST', '/api/fee-presets/save', { name: '东校私设默认', class_name: '东一班', items: { 学费: 100 }, is_default: true });
    ok('type:classes 拒读西校区 classrooms/office/watercards (403)；受限账号禁设全校默认收费方案 (403)',
      rCrW.status === 403 && rOffW.status === 403 && rWcW.status === 403 && rPresetDef.status === 403,
      JSON.stringify([rCrW.status, rOffW.status, rWcW.status, rPresetDef.status]));

    const dE = (await adm.call('POST', '/api/dorms/save', { campus: '东校区', building: '1号楼', floor: 1, room: '101', sex: '男', beds: 4, class_id: clE })).j.id ||
      (await adm.call('GET', '/api/dorms?campus=' + encodeURIComponent('东校区'))).j.dorms[0].id;
    const dW = (await adm.call('POST', '/api/dorms/save', { campus: '西校区', building: '1号楼', floor: 1, room: '101', sex: '男', beds: 4 })).j.id ||
      (await adm.call('GET', '/api/dorms?campus=' + encodeURIComponent('西校区'))).j.dorms[0].id;
    await adm.call('POST', '/api/positions/save', {
      name: '东校1号楼宿管',
      perms: ['student.view', 'dorm.view', 'dorm.manage', 'dorm.assign'],
      scope: { type: 'custom', campuses: [], classes: [], buildings: ['东校区||1号楼'], dorms: [] },
    });
    const pidBld = (await adm.call('GET', '/api/positions')).j.positions.find(p => p.name === '东校1号楼宿管').id;
    const bldAdd = await adm.call('POST', '/api/users/add', { name: '东楼管', phone: '13800009005', position_id: pidBld });
    const uBld = jar();
    await uBld.call('POST', '/api/login', { username: '13800009005', password: bldAdd.j.initpass });
    await uBld.call('POST', '/api/my/password', { old: bldAdd.j.initpass, new: 'BldV451Strong!' });
    const bldDorms = (await uBld.call('GET', '/api/dorms')).j.dorms || [];
    ok('campus||building 精确隔离同名楼栋（仅见东校区1号楼，不见西校区1号楼）',
      bldDorms.length === 1 && bldDorms[0].id === dE && bldDorms[0].id !== dW,
      JSON.stringify(bldDorms.map(d => `${d.campus}/${d.building}`)));

    // ================= 5. 对账净额 / lookup / 排座门禁 =================
    console.log('5. 对账净额、lookup 精确查询与 auto-seat/seat/swap 门禁');
    const id1 = makeId('13050320020101501');
    const id2 = makeId('13050320020202501');
    const s1 = (await adm.call('POST', '/api/student/add', { name: '赵一', idcard: id1, phone: '13999990001', campus: '东校区', class_name: '东一班', report_no: 'R-9527', school: '清华大学', checkin: true })).j.student.id;
    const s2 = (await adm.call('POST', '/api/student/add', { name: '钱二', idcard: id2, phone: '13999990002', campus: '东校区', class_name: '东一班', checkin: true })).j.student.id;

    const lkRep = (await adm.call('POST', '/api/checkin/lookup', { q: 'R-9527' })).j.matches || [];
    const lkSch = (await adm.call('POST', '/api/checkin/lookup', { q: '清华' })).j.matches || [];
    const lkSub = (await adm.call('POST', '/api/checkin/lookup', { q: '1305032002' })).j.matches || [];
    const stSub = (await adm.call('GET', '/api/students?q=1305032002')).j.students || [];
    ok('checkin/lookup 命中报到号与学校；lookup 与 students 列表禁止身份证子串枚举',
      lkRep.length === 1 && lkSch.length === 1 && lkSub.length === 0 && stSub.length === 0,
      JSON.stringify({ lkRep: lkRep.length, lkSch: lkSch.length, lkSub: lkSub.length, stSub: stSub.length }));

    await adm.call('POST', '/api/fees/set', { student_id: s1, item: '学费', amount: 188, paid: true, method: '微信' });
    await adm.call('POST', '/api/fees/set', { student_id: s1, item: '学费', amount: 188, paid: true, method: '微信' }); // 幂等
    await adm.call('POST', '/api/fees/set', { student_id: s1, item: '学费', amount: 189, paid: true, method: '微信' }); // 差额 +1
    await adm.call('POST', '/api/fees/set', { student_id: s1, item: '学费', amount: 189, paid: true, method: '支付宝' }); // 仅改方式 +0
    const rec1 = (await adm.call('GET', '/api/report/reconcile')).j;
    await adm.call('POST', '/api/fees/set', { student_id: s1, item: '学费', amount: 189, paid: false, method: '支付宝' }); // 撤回 -189
    const rec2 = (await adm.call('GET', '/api/report/reconcile')).j;
    await adm.call('POST', '/api/fees/set', { student_id: s1, item: '报名费', amount: 100, paid: true, method: '微信' });
    await adm.call('POST', '/api/fees/set', { student_id: s1, item: '书费', amount: 50, paid: true, method: '微信' });
    await adm.call('POST', '/api/fees/set', { student_id: s1, item: '学费', amount: 200, paid: true, method: '微信' });
    await adm.call('POST', '/api/fees/set', { student_id: s1, item: '住宿费', amount: 100, paid: true, method: '微信' });
    await adm.call('POST', '/api/fees/set', { student_id: s1, item: '押金', amount: 200, paid: true, method: '微信' });
    ok('reconcile 幂等且精确按差额统计（188→189→改方式=189；撤回=0）',
      rec1.totalIn === 189 && rec2.totalIn === 0,
      JSON.stringify({ rec1In: rec1.totalIn, rec2In: rec2.totalIn }));

    const crId = (await adm.call('POST', '/api/classrooms/save', { campus: '东校区', name: 'E101', rows: 2, cols: 2, class_id: clE })).j.id;
    const autoZone = await adm.call('POST', '/api/classroom/auto-seat', { classroom_id: crId, mode: 'zone', only_paid: true });
    const seatsAfter = (await adm.call('GET', `/api/classroom/layout?classroom_id=${crId}`)).j.seats;
    const seatedIds = seatsAfter.map(x => (x.occupant && x.occupant.student_id) || x.student_id).filter(Boolean);
    const swapUnpaid = await adm.call('POST', '/api/seat/swap', { a_student_id: s1, b_student_id: s2 });
    ok('auto-seat zone 模式尊重 only_paid=true（跳过未缴 s2）；seat/swap 拦未缴学员 (400)',
      autoZone.status === 200 && seatedIds.includes(s1) && !seatedIds.includes(s2) &&
      swapUnpaid.status === 400,
      JSON.stringify({ autoSt: autoZone.status, autoJ: autoZone.j, seatedIds, sw1: swapUnpaid.status, msg: swapUnpaid.j }));

    // ================= 6. 物资/教材门禁、枚举校验与校区迁移同步 =================
    console.log('6. 物资/教材修正门禁、迁移同步与枚举校验');
    const supId = (await adm.call('POST', '/api/supplies/catalog', { campus: '东校区', name: '校服', stock: 1 })).j.id;
    const bkId = (await adm.call('POST', '/api/books/catalog', { campus: '东校区', name: '高数', stock: 1 })).j.id;
    const badSupSt = await adm.call('POST', '/api/supply/set', { student_id: s1, item_id: supId, status: '非法状态' });
    const badBkDelta = await adm.call('POST', '/api/book/give', { student_id: s1, book_id: bkId, delta: -5 });
    const badAttSt = await adm.call('POST', '/api/att-reports/submit', { class_name: '东一班', items: [{ student_id: s1, state: '火星' }] });
    const corrUnpaid = await adm.call('POST', '/api/supply/correct', { student_id: s2, item_id: supId, status: '已领', reason: '误操作' });
    const bkSetUnpaid = await adm.call('POST', '/api/book/set', { student_id: s2, book_id: bkId, count: 1, reason: '误操作' });
    const supGive = await adm.call('POST', '/api/supply/set', { student_id: s1, item_id: supId, status: '已领' });
    const supOv = (await adm.call('GET', '/api/supplies/overview?campus=' + encodeURIComponent('东校区'))).j;
    const bkOv = (await adm.call('GET', '/api/books/overview?campus=' + encodeURIComponent('东校区'))).j;
    // 退回后再迁移物资校区，验证 inventory_log.campus 同步为西校区且东校账号 revert 返回 403
    const supRet = await adm.call('POST', '/api/supply/set', { student_id: s1, item_id: supId, status: '未领' });
    const moveSup = await adm.call('POST', '/api/supplies/catalog', { id: supId, campus: '西校区', name: '校服', stock: 1 });
    const logAfterMove = (await adm.call('GET', `/api/inventory/logs?kind=supply&item_id=${supId}`)).j.rows || [];
    const blkCrossRevert = logAfterMove[0] ? await uHr.call('POST', '/api/inventory/revert', { log_id: logAfterMove[0].id, reason: '越权撤回' }) : { status: 0 };
    ok('非法枚举 400、supply/correct & book/set 缴费门禁 400、overview 含 fee_ok、改校区同步流水且禁跨校 revert (403)',
      badSupSt.status === 400 && badBkDelta.status === 400 && badAttSt.status === 400 &&
      corrUnpaid.status === 400 && bkSetUnpaid.status === 400 && supGive.status === 200 && supRet.status === 200 &&
      supOv.students.every(x => typeof x.fee_ok === 'boolean') &&
      bkOv.students.every(x => typeof x.fee_ok === 'boolean') &&
      moveSup.status === 200 && logAfterMove.length > 0 && logAfterMove.every(l => l.campus === '西校区') &&
      blkCrossRevert.status === 403,
      JSON.stringify({ badSupSt: badSupSt.status, badBkDelta: badBkDelta.status, badAttSt: badAttSt.status, corrUnpaid: corrUnpaid.status, bkSetUnpaid: bkSetUnpaid.status, moveSt: moveSup.status, logCampuses: logAfterMove.map(l => l.campus), blkCrossRevert: blkCrossRevert.status }));

    // ================= 7. 离校扣款保护与钥匙日志脱敏 =================
    console.log('7. 离校扣款保护、inspect 保留 deduct_key 与钥匙日志脱敏');
    await adm.call('POST', '/api/dorm/assign', { student_id: s1, dorm_id: dE, bed_no: 1 });
    await adm.call('POST', '/api/dorm/key/action', { dorm_id: dE, action: 'issue', student_id: s1 });
    await adm.call('POST', '/api/depart/start', { student_id: s1 });
    const idleRet = await adm.call('POST', '/api/dorm/key/action', { dorm_id: dW, action: 'return' });
    const idleLost = await adm.call('POST', '/api/dorm/key/action', { dorm_id: dW, action: 'lost' });
    await adm.call('POST', '/api/dorm/key/action', { dorm_id: dE, action: 'lost', note: '丢钥匙' });
    await adm.call('POST', '/api/depart/inspect', { student_id: s1, items: { desk: { ok: true } }, clean_ok: true });
    const depAfterInsp = (await adm.call('POST', '/api/depart/detail', { student_id: s1 })).j.departure;
    const blkCancel = await adm.call('POST', '/api/depart/cancel', { student_id: s1 });
    const blkBlankRef = await adm.call('POST', '/api/depart/refund', { student_id: s1, refund: '', sign_png: TINY_PNG });
    const blkNoReasonReduce = await adm.call('POST', '/api/depart/refund', { student_id: s1, refund: 200, deduct_key: 0, sign_png: TINY_PNG });

    // 给东一班 s1 的钥匙日志测试仅限东二班+东校区1号楼账号的范围掩码（姓名脱敏+隐藏签名）
    await adm.call('POST', '/api/positions/save', {
      name: '东二班宿管',
      perms: ['student.view', 'dorm.view'],
      scope: { type: 'custom', campuses: ['东校区'], classes: ['东二班'], buildings: ['东校区||1号楼'], dorms: [] },
    });
    const pidOtherCls = (await adm.call('GET', '/api/positions')).j.positions.find(p => p.name === '东二班宿管').id;
    const ocAdd = await adm.call('POST', '/api/users/add', { name: '东二班管', phone: '13800009006', position_id: pidOtherCls });
    const uOtherCls = jar();
    await uOtherCls.call('POST', '/api/login', { username: '13800009006', password: ocAdd.j.initpass });
    await uOtherCls.call('POST', '/api/my/password', { old: ocAdd.j.initpass, new: 'OcV451Strong!' });
    const clsOnlyLogs = (await uOtherCls.call('GET', `/api/dorm/key/logs?dorm_id=${dE}`)).j.logs || [];
    ok('空闲钥匙禁 return/lost (400)、inspect 保留 deduct_key=10、有扣款禁 cancel (400)、refund 必填 (400)、降扣款需原因 (400)、无范围掩码姓名与签名',
      idleRet.status === 400 && idleLost.status === 400 &&
      Number(depAfterInsp.deduct_key) === 10 &&
      blkCancel.status === 400 && blkBlankRef.status === 400 && blkNoReasonReduce.status === 400 &&
      clsOnlyLogs.length > 0 && clsOnlyLogs.every(l => !l.sign_from && !l.sign_to && !String(l.from_student_name || '').includes('赵一') && !String(l.to_student_name || '').includes('赵一') && !('from_class' in l) && !('from_campus' in l) && !('to_class' in l) && !('to_campus' in l)),
      JSON.stringify({ idleRet: idleRet.status, idleLost: idleLost.status, dk: depAfterInsp.deduct_key, blkCancel: blkCancel.status, blkBlankRef: blkBlankRef.status, blkNoReasonReduce: blkNoReasonReduce.status, clsOnlyLogs }));

    // ================= 8. 数据库索引命中检查 =================
    console.log('8. SQLite 关键索引执行计划校验');
    const db = new DatabaseSync(path.join(dataDir, 'lenen.db'), { readOnly: true });
    const qpId = db.prepare("EXPLAIN QUERY PLAN SELECT id FROM students WHERE idcard=? AND idcard != ''").all('x').map(r => r.detail).join(';');
    const qpInv = db.prepare("EXPLAIN QUERY PLAN SELECT id FROM inventory_log WHERE ref_log_id=? AND action='撤销'").all(1).map(r => r.detail).join(';');
    db.close();
    ok('EXPLAIN QUERY PLAN 命中 idx_students_idcard_nonempty 与 idx_invlog_ref',
      qpId.includes('idx_students_idcard_nonempty') && qpInv.includes('idx_invlog_ref'),
      JSON.stringify({ qpId, qpInv }));

    ok('测试期间服务无 unhandledRejection', !proc.getStderr().includes('unhandledRejection'), proc.getStderr().slice(0, 200));

    console.log('\n========================================');
    console.log(`V4-5-1-BLIND-REVIEW-REGRESSION: ${passed} passed, ${failed} failed`);
    if (fails.length) { console.log('失败清单:'); fails.forEach(f => console.log(' -', f)); }
    process.exitCode = failed ? 1 : 0;
  } finally {
    await stopServer(proc.srv);
    try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch {}
  }
})();

// 最小 ZIP(STORE) 构造器，用于直接投喂畸形 worksheet XML 给 xlsxmini.parseSpreadsheet
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}
function makeMinimalXlsx(sheetXml) {
  const files = [
    ['[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>'],
    ['xl/worksheets/sheet1.xml', sheetXml],
  ];
  const locals = [];
  const centrals = [];
  let off = 0;
  for (const [name, content] of files) {
    const nb = Buffer.from(name, 'utf8');
    const cb = Buffer.from(content, 'utf8');
    const crc = crc32(cb);
    const lh = Buffer.alloc(30 + nb.length);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(cb.length, 18);
    lh.writeUInt32LE(cb.length, 22);
    lh.writeUInt16LE(nb.length, 26);
    nb.copy(lh, 30);
    locals.push(lh, cb);
    const ch = Buffer.alloc(46 + nb.length);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(cb.length, 20);
    ch.writeUInt32LE(cb.length, 24);
    ch.writeUInt16LE(nb.length, 28);
    ch.writeUInt32LE(off, 42);
    nb.copy(ch, 46);
    centrals.push(ch);
    off += lh.length + cb.length;
  }
  const cdSize = centrals.reduce((a, b) => a + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, ...centrals, eocd]);
}
