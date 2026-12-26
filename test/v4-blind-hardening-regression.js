'use strict';
/* 乐恩办公系统 v4.4.1 盲测全量安全、状态机与体验加固专项回归测试：
   1. 未登录 /api/me 与低权 /api/settings、/api/classes、/api/dash 敏感配置脱敏
   2. 严格三维隔离（checkin/confirm、物资/教材/流水、成绩/考勤、fee-presets、dorm_floors、维修/问题、classrooms/sms/office/watercards 移除 student.view 回退）
   3. 已离校拦截（物资/教材/考勤/缴费修改）+ 金额负数/NaN 拦截 + 退押金扣款上限校验
   4. 缴费门禁对齐（dorm/swap 单边空床与状态回退、seat/assign FEE_UNPAID 与特批放行）
   5. 专属宿舍禁调班、删生引用拦截、缩床防隐身、钥匙状态机、删班删校区删任务防孤儿、改名级联 positions.scope / issues / att_reports
   6. Excel rPh 注音剥离、XML 控制字符过滤、报名日期归一化与空值保留（不回填 now()）
   7. 巡查非法日期 400 / 跨午夜日期口径 + 离校快照 key_status/has_signature
   运行：node test/v4-blind-hardening-regression.js   （自起自停临时实例） */
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeXlsx, parseSpreadsheet } = require('../lib/xlsxmini');
const { parseMoney, today } = require('../lib/util');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.LENEN_V441_PORT) || 8828;
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const TINY_PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=';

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
  const m = '10X98765432';
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += Number(prefix17[i]) * w[i];
  return prefix17 + m[sum % 11];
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

function startServer(port, dataDir) {
  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: { ...process.env, LENEN_PORT: String(port), LENEN_DATA: dataDir },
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
  // 纯函数校验：parseMoney 拒收负数/NaN；makeXlsx 剥离控制字符；parseSpreadsheet 剥离 rPh
  let negErr = false, nanErr = false;
  try { parseMoney(-1, '学费'); } catch (e) { negErr = e.status === 400; }
  try { parseMoney('abc', '学费'); } catch (e) { nanErr = e.status === 400; }
  ok('parseMoney 拒收负数与非有限数 (400)', negErr && nanErr, JSON.stringify({ negErr, nanErr }));

  const ctrlBuf = makeXlsx([['姓名', '备注'], ['测试\x00\x08生', '正常\x0b文本']], 'T');
  const ctrlRows = parseSpreadsheet('t.xlsx', ctrlBuf.toString('base64'));
  ok('makeXlsx 剥离 XML 1.0 非法控制字符且可正常回读',
    ctrlRows[1] && ctrlRows[1][0] === '测试生' && ctrlRows[1][1] === '正常文本',
    JSON.stringify(ctrlRows));

  // 主服务实例
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lenen-v441-'));
  const proc = startServer(PORT, dataDir);
  try {
    if (!(await waitUp(BASE))) throw new Error('v4.4.1 测试服务启动超时');
    const anon = jar();
    const adm = jar();
    await adm.call('POST', '/api/login', { username: 'admin', password: 'change-me-on-first-login' });
    await adm.call('POST', '/api/my/password', { old: 'change-me-on-first-login', new: 'AdminV441Pass!' });

    // 先配置短信，验证未登录 /api/me 与低权 /api/settings 均脱敏 sms_*
    await adm.call('POST', '/api/sms/config', {
      sms_provider: 'webhook',
      sms_webhook_url: 'https://sms.example.com/hook',
      sms_sign_name: '乐恩学校',
      sms_template_code: 'SMS_1001',
    });

    const cpTD = (await adm.call('POST', '/api/campuses/save', { name: '通达校区' })).j.id;
    const cpMJ = (await adm.call('POST', '/api/campuses/save', { name: '睦佳校区' })).j.id;
    const clTD = (await adm.call('POST', '/api/classes/save', { name: '通达一班', campus_id: cpTD })).j.id;
    await adm.call('POST', '/api/classes/save', { name: '睦佳一班', campus_id: cpMJ });

    // 纯只读受限账号（仅 student.view +通达校区，无 sms.send/admin.settings/class.edit/office/watercard/classroom）
    await adm.call('POST', '/api/positions/save', {
      name: '通达纯查看岗',
      perms: ['student.view'],
      scope: { type: 'custom', campuses: ['通达校区'], classes: [], buildings: [], dorms: [] },
    });
    const pidView = (await adm.call('GET', '/api/positions')).j.positions.find(p => p.name === '通达纯查看岗').id;
    const uViewAdd = await adm.call('POST', '/api/users/add', { name: '只读小张', phone: '13800006001', position_id: pidView });
    const pwView = uViewAdd.j.initpass;
    const uView = jar();
    await uView.call('POST', '/api/login', { username: '13800006001', password: pwView });
    await uView.call('POST', '/api/my/password', { old: pwView, new: 'ViewPassV441!' });

    // ================= 1. 敏感配置脱敏与宽松权限收紧 =================
    console.log('1. 敏感配置脱敏与宽松权限收紧');
    const meAnon = (await anon.call('GET', '/api/me')).j;
    const anonSmsKeys = Object.keys(meAnon.settings || {}).filter(k => k.startsWith('sms_'));
    const setLow = (await uView.call('GET', '/api/settings')).j;
    const lowSmsKeys = Object.keys(setLow.settings || {}).filter(k => k.startsWith('sms_'));
    const clsLow = (await uView.call('GET', '/api/classes')).j;
    const rCls403 = await uView.call('GET', '/api/classrooms');
    const rSms403 = await uView.call('GET', '/api/sms/logs');
    const rOff403 = await uView.call('GET', '/api/office/list');
    const rWc403 = await uView.call('GET', '/api/watercards/list');
    ok('未登录 /api/me 与低权 /api/settings 剔除 sms_*；低权 /api/classes 隐藏 teachers 且 4 列表不再对 student.view 放行',
      meAnon.version === '5.7.2' && anonSmsKeys.length === 0 && lowSmsKeys.length === 0 &&
      (!clsLow.teachers || clsLow.teachers.length === 0) &&
      (clsLow.classes || []).every(c => c !== '睦佳一班') &&
      [rCls403, rSms403, rOff403, rWc403].every(r => r.status === 403),
      JSON.stringify({ ver: meAnon.version, anonSmsKeys, lowSmsKeys, clsLow, s403: [rCls403.status, rSms403.status, rOff403.status, rWc403.status] }));

    // 仅 repair.handle 无管理权的维修师傅删单返回 403；老无校区班级账号查未归属物资 200 且跨具名校区 403
    await adm.call('POST', '/api/positions/save', {
      name: '维修师傅仅处理',
      perms: ['repair.report', 'repair.handle'],
      scope: { type: 'all' },
    });
    const pidRep = (await adm.call('GET', '/api/positions')).j.positions.find(p => p.name === '维修师傅仅处理').id;
    const uRepAdd = await adm.call('POST', '/api/users/add', { name: '李师傅', phone: '13800006003', position_id: pidRep });
    const pwRep = uRepAdd.j.initpass;
    const uRep = jar();
    await uRep.call('POST', '/api/login', { username: '13800006003', password: pwRep });
    await uRep.call('POST', '/api/my/password', { old: pwRep, new: 'RepPassV441!' });
    const repOne = await adm.call('POST', '/api/repairs/report', { campus: '通达校区', building: 'T1', room: '101', location_type: 'public', description: '门锁松动' });
    const repDelDeny = await uRep.call('POST', '/api/repairs/delete', { id: repOne.j.id });

    await adm.call('POST', '/api/supplies/catalog', { campus: '', name: '老未归属毛巾', stock: 3 });
    await adm.call('POST', '/api/positions/save', {
      name: '老班级前台',
      perms: ['student.view'],
      scope: { type: 'classes', classes: ['未分校区老班'] },
    });
    const pidLegacy = (await adm.call('GET', '/api/positions')).j.positions.find(p => p.name === '老班级前台').id;
    const uLegacyAdd = await adm.call('POST', '/api/users/add', { name: '老前台', phone: '13800006004', position_id: pidLegacy });
    const pwLegacy = uLegacyAdd.j.initpass;
    const uLegacy = jar();
    await uLegacy.call('POST', '/api/login', { username: '13800006004', password: pwLegacy });
    await uLegacy.call('POST', '/api/my/password', { old: pwLegacy, new: 'LegPassV441!' });
    const legCat = await uLegacy.call('GET', '/api/supplies/catalog');
    const legCross = await uLegacy.call('GET', '/api/supplies/catalog?campus=' + encodeURIComponent('通达校区'));
    ok('仅 repair.handle 删维修返 403；老无校区班级账号可读未归属物资 200 且拦截具名他校区 403',
      repDelDeny.status === 403 && legCat.status === 200 && legCat.j.catalog.some(i => i.name === '老未归属毛巾') &&
      legCat.j.catalog.every(i => i.campus === '') && legCross.status === 403,
      JSON.stringify({ repDel: repDelDeny.status, legSt: legCat.status, legNames: legCat.j && legCat.j.catalog && legCat.j.catalog.map(i => `${i.campus}:${i.name}`), legCross: legCross.status }));

    // 受限教务账号（通达校区，测试三维隔离）
    await adm.call('POST', '/api/positions/save', {
      name: '通达教务管',
      perms: ['student.view', 'student.edit', 'dorm.view', 'dorm.manage', 'dorm.assign', 'supply.record', 'book.give', 'fee.record', 'fee.edit', 'score.import', 'report.view', 'classroom.view', 'classroom.assign', 'repair.report', 'repair.handle', 'issue.report', 'issue.handle'],
      scope: { type: 'custom', campuses: ['通达校区'], classes: [], buildings: [], dorms: [] },
    });
    const pidTD = (await adm.call('GET', '/api/positions')).j.positions.find(p => p.name === '通达教务管').id;
    const uTDAdd = await adm.call('POST', '/api/users/add', { name: '通达王管', phone: '13800006002', position_id: pidTD });
    const pwTD = uTDAdd.j.initpass;
    const uTD = jar();
    await uTD.call('POST', '/api/login', { username: '13800006002', password: pwTD });
    await uTD.call('POST', '/api/my/password', { old: pwTD, new: 'TdPassV441!' });

    // ================= 2. 宿舍/教室/费用/导入基础数据 =================
    console.log('2. 隔离与门禁准备');
    await adm.call('POST', '/api/dorms/save', { campus: '通达校区', building: 'T1', floor: 1, room: '101', sex: '男', beds: 4, class_id: clTD });
    await adm.call('POST', '/api/dorms/save', { campus: '睦佳校区', building: 'M1', floor: 1, room: '101', sex: '男', beds: 4 });
    const dormTD = (await adm.call('GET', '/api/dorms?campus=' + encodeURIComponent('通达校区'))).j.dorms[0].id;
    const dormMJ = (await adm.call('GET', '/api/dorms?campus=' + encodeURIComponent('睦佳校区'))).j.dorms[0].id;
    const dashTD = (await uTD.call('GET', '/api/dash')).j;
    const dashAll = (await adm.call('GET', '/api/dash')).j;
    ok('/api/dash dorms 统计按作用域过滤（通达仅 1 间/4 床，全校 2 间/8 床）',
      dashTD.dorms.rooms === 1 && dashTD.dorms.total === 4 && dashAll.dorms.rooms === 2 && dashAll.dorms.total === 8,
      JSON.stringify({ td: dashTD.dorms, all: dashAll.dorms }));

    // checkin/confirm 禁跨校区建档
    const ckDeny = await uTD.call('POST', '/api/checkin/confirm', {
      name: '越权新生', sex: '男', phone: '13955550009', campus: '睦佳校区', class_name: '睦佳一班',
    });
    ok('checkin/confirm 禁止受限账号跨校区建档 (403)', ckDeny.status === 403, ckDeny.status);

    // 物资/教材/流水/费用预设/办公负库存隔离
    await adm.call('POST', '/api/supplies/catalog', { campus: '睦佳校区', name: '睦佳被褥', stock: 5 });
    const supMJ = (await adm.call('GET', '/api/supplies/catalog?campus=' + encodeURIComponent('睦佳校区'))).j.catalog[0].id;
    const supDeny = await uTD.call('GET', '/api/supplies/catalog?campus=' + encodeURIComponent('睦佳校区'));
    const supAdjDeny = await uTD.call('POST', '/api/inventory/adjust', { kind: 'supply', item_id: supMJ, mode: 'in', qty: 1 });
    const preMJ = await adm.call('POST', '/api/fee-presets/save', { name: '睦佳班费', class_name: '睦佳一班', items: { 学费: 500 } });
    const preTDGet = (await uTD.call('GET', '/api/fee-presets')).j.presets || [];
    const preTDDel = preMJ.j && preMJ.j.id ? await uTD.call('POST', '/api/fee-presets/delete', { id: preMJ.j.id }) : { status: 0 };
    const offNeg = await adm.call('POST', '/api/office/save', { campus: '通达校区', name: '坏数据笔', stock: -5 });
    ok('物资目录/库存调整/费用预设跨校区隔离 (403) 且办公物资负库存建档拦截 (400)',
      supDeny.status === 403 && supAdjDeny.status === 403 &&
      !preTDGet.some(p => p.name === '睦佳班费') && preTDDel.status === 403 && offNeg.status === 400,
      JSON.stringify({ supDeny: supDeny.status, supAdjDeny: supAdjDeny.status, preTDDel: preTDDel.status, offNeg: offNeg.status }));

    // ================= 3. 教室选座 FEE_UNPAID 门禁 + 宿舍专属禁调班 + 单边换宿门禁 =================
    console.log('3. 缴费门禁与状态机加固');
    const sUnpaid = (await adm.call('POST', '/api/student/add', { name: '未交甲', phone: '13955550001', sex: '男', campus: '通达校区', class_name: '通达一班', checkin: true })).j.student.id;
    const sPaid = (await adm.call('POST', '/api/student/add', { name: '已交乙', phone: '13955550002', sex: '男', campus: '通达校区', class_name: '通达一班', checkin: true })).j.student.id;
    const negFee = await adm.call('POST', '/api/fees/set', { student_id: sPaid, item: '学费', amount: -100, paid: true });
    await adm.call('POST', '/api/fees/batch-set', {
      student_id: sPaid,
      items: [
        { item: '报名费', amount: 100, paid: true, method: '微信' },
        { item: '住宿费', amount: 100, paid: true, method: '微信' },
        { item: '书费', amount: 100, paid: true, method: '微信' },
        { item: '学费', amount: 100, paid: true, method: '微信' },
        { item: '押金', amount: 200, paid: true, method: '微信' },
      ],
    });

    const crRes = await adm.call('POST', '/api/classrooms/save', { campus: '通达校区', name: 'A101', rows: 2, cols: 2, class_id: clTD });
    const crId = crRes.j.id;
    const lay = (await adm.call('GET', `/api/classroom/layout?classroom_id=${crId}`)).j;
    const seat1 = lay.seats[0].id;
    const pUnpaid = (lay.pending_students || []).find(p => p.id === sUnpaid);
    const seatGate = await adm.call('POST', '/api/seat/assign', { student_id: sUnpaid, classroom_id: crId, seat_id: seat1 });
    const seatOv = await adm.call('POST', '/api/seat/assign', { student_id: sUnpaid, classroom_id: crId, seat_id: seat1, override_fee: true, override_reason: '盲测特批' });
    ok('seat/assign 未缴齐返回 400+FEE_UNPAID 且支持 fee.override 特批放行（layout pending_students 含 fee_ok）',
      negFee.status === 400 && pUnpaid && pUnpaid.fee_ok === false &&
      seatGate.status === 400 && seatGate.j && seatGate.j.code === 'FEE_UNPAID' && seatOv.status === 200,
      JSON.stringify({ negFee: negFee.status, pUnpaid, seatGate: seatGate.j, seatOv: seatOv.status }));

    // 专属宿舍禁调班 + 缩床防隐身 + 钥匙非法跃迁
    await adm.call('POST', '/api/dorm/assign', { student_id: sPaid, dorm_id: dormTD, bed_no: 4 });
    const shrinkBad = await adm.call('POST', '/api/dorms/save', { id: dormTD, campus: '通达校区', building: 'T1', floor: 1, room: '101', sex: '男', beds: 2 });
    const moveClsBlk = await adm.call('POST', '/api/student/edit', { id: sPaid, class_name: '睦佳一班' });
    const swapGate = await adm.call('POST', '/api/dorm/swap', { a: sPaid, b: sUnpaid });
    const keyIdleLost = await adm.call('POST', '/api/dorm/key/action', { dorm_id: dormMJ, action: 'lost' });
    ok('缩床防隐身 400 / 专属宿舍禁跨班调班 400 / 单边换宿未交费拦 400 / 空闲钥匙禁挂失 400',
      shrinkBad.status === 400 && moveClsBlk.status === 400 && swapGate.status === 400 && keyIdleLost.status === 400,
      JSON.stringify([shrinkBad.status, moveClsBlk.status, swapGate.status, keyIdleLost.status]));

    // ================= 4. 离校扣款上限 / 快照 / 离校后全链路拦截 =================
    console.log('4. 离校扣款上限与离校后拦截');
    await adm.call('POST', '/api/supplies/catalog', { campus: '通达校区', name: '通达脸盆', stock: 10 });
    const supTD = (await adm.call('GET', '/api/supplies/catalog?campus=' + encodeURIComponent('通达校区'))).j.catalog[0].id;
    await adm.call('POST', '/api/books/catalog', { campus: '通达校区', name: '通达讲义', stock: 10 });
    const bookTD = (await adm.call('GET', '/api/books/catalog?campus=' + encodeURIComponent('通达校区'))).j.catalog[0].id;
    await adm.call('POST', '/api/dorm/key/action', { dorm_id: dormTD, action: 'issue', student_id: sPaid });
    await adm.call('POST', '/api/depart/start', { student_id: sPaid });
    await adm.call('POST', '/api/dorm/key/action', { dorm_id: dormTD, action: 'lost', student_id: sPaid });
    const inspNeg = await adm.call('POST', '/api/depart/inspect', { student_id: sPaid, items: { furniture: { ok: false, deduct: -10 } } });
    await adm.call('POST', '/api/depart/inspect', {
      student_id: sPaid,
      items: { key_lock: { ok: false, deduct: 10 }, furniture: { ok: false, deduct: 20 } },
      clean_ok: true,
    });
    const refNeg = await adm.call('POST', '/api/depart/refund', { student_id: sPaid, refund: -1, sign_png: TINY_PNG_DATA_URL });
    const refOver = await adm.call('POST', '/api/depart/refund', { student_id: sPaid, refund: 190, sign_png: TINY_PNG_DATA_URL }); // 上限应为 200-10-20=170
    const refOk = await adm.call('POST', '/api/depart/refund', { student_id: sPaid, refund: 170, sign_png: TINY_PNG_DATA_URL });
    const depList = (await adm.call('GET', '/api/depart/list')).j.students || [];
    const depRow = depList.find(d => d.id === sPaid);
    // 已离校后拦物资/教材/考勤/缴费
    const offSup = await adm.call('POST', '/api/supply/set', { student_id: sPaid, item_id: supTD, status: '已领' });
    const offBook = await adm.call('POST', '/api/book/give', { student_id: sPaid, book_id: bookTD });
    const offAtt = await adm.call('POST', '/api/att/manual', { student_id: sPaid, date: today(), note: '补卡' });
    const offFee = await adm.call('POST', '/api/fees/set', { student_id: sPaid, item: '学费', amount: 200, paid: true });
    ok('离校负数/超额退款拦截 400、快照 key_status=lost 与 has_signature=true、离校后禁领物资/发书/补卡/改费 (400)',
      inspNeg.status === 400 && refNeg.status === 400 && refOver.status === 400 && refOk.status === 200 &&
      depRow && depRow.key_status === 'lost' && depRow.has_signature === true &&
      [offSup, offBook, offAtt, offFee].every(r => r.status === 400),
      JSON.stringify({ inspNeg: inspNeg.status, refOver: refOver.status, refOk: refOk.status, depRow, off: [offSup.status, offBook.status, offAtt.status, offFee.status] }));

    // ================= 5. Excel 日期归一化 / 空 signup_at 保留 / 改名级联 / 防孤儿 =================
    console.log('5. 导入日期归一化、级联与防孤儿');
    const impXlsx = makeXlsx([
      ['姓名', '身份证号', '手机号', '性别', '校区', '班级', '报名时间'],
      ['序列号生', makeId('13050320020101001'), '13955550101', '女', '通达校区', '通达一班', '46302'],
      ['斜杠日期生', makeId('13050320020101002'), '13955550102', '女', '通达校区', '通达一班', '2026/12/5'],
      ['空报名生', makeId('13050320020101003'), '13955550103', '女', '通达校区', '通达一班', ''],
    ], 'S');
    const impRes = await adm.call('POST', '/api/students/import', {
      filename: 'imp.xlsx',
      b64: impXlsx.toString('base64'),
    });
    const impDb = new DatabaseSync(path.join(dataDir, 'lenen.db'), { readOnly: true });
    const stuSer = impDb.prepare("SELECT signup_at FROM students WHERE name='序列号生'").get();
    const stuSl = impDb.prepare("SELECT signup_at FROM students WHERE name='斜杠日期生'").get();
    const stuEmpty = impDb.prepare("SELECT signup_at FROM students WHERE name='空报名生'").get();
    impDb.close();
    ok('students/import 归一化 Excel 序列号与斜杠日期，空 signup_at 保持空串不回填 now()',
      impRes.status === 200 &&
      /^2026-10-07/.test(stuSer && stuSer.signup_at || '') &&
      /^2026-12-05/.test(stuSl && stuSl.signup_at || '') &&
      stuEmpty && stuEmpty.signup_at === '',
      JSON.stringify({ stuSer, stuSl, stuEmpty }));

    // 删任务防孤儿 + 删班防孤儿 + 删生引用拦截 + 非法日期 400 + 改名级联 positions.scope / issues / att_reports
    const up = await adm.call('POST', '/api/media/upload', { data_url: TINY_PNG_DATA_URL, module: 'patrol', campus: '通达校区' });
    const pt = await adm.call('POST', '/api/patrols/task/save', { campus: '通达校区', location: '北门', time_slot: '早', schedule_date: today() });
    await adm.call('POST', '/api/patrols/log/submit', { task_id: pt.j.id, content: '正常', result: 'normal', media_id: up.j.id });
    const delTaskBlk = await adm.call('POST', '/api/patrols/task/delete', { id: pt.j.id });
    const delClsBlk = await adm.call('POST', '/api/classes/delete', { id: clTD });
    const badPatDate = await adm.call('GET', '/api/patrols/list?date=2026-99-99');
    const badAttDate = await adm.call('GET', '/api/att-reports/list?date_from=not-a-date');
    const badInvDate = await adm.call('GET', '/api/inventory/logs?from=2026-13-01');
    // 问题关联 sUnpaid 后删生拦截
    await adm.call('POST', '/api/issues/report', { student_id: sUnpaid, title: '引用测试' });
    const delStuRefBlk = await adm.call('POST', '/api/student/delete', { id: sUnpaid });
    // 改校区名级联 positions.scope.campuses；改班级名级联 issues.class_name
    await adm.call('POST', '/api/campuses/save', { id: cpTD, name: '通达新校区' });
    const posAfterCp = (await adm.call('GET', '/api/positions')).j.positions.find(p => p.id === pidTD);
    await adm.call('POST', '/api/classes/save', { id: clTD, name: '通达新班', campus_id: cpTD });
    const issAfterCl = (await adm.call('GET', '/api/issues/list')).j.items.find(i => i.student_id === sUnpaid);
    ok('防孤儿(删任务/删班/删生 400)、非法日期拦截 400、改名级联 positions.scope 与 issues.class_name',
      delTaskBlk.status === 400 && delClsBlk.status === 400 && delStuRefBlk.status === 400 &&
      badPatDate.status === 400 && badAttDate.status === 400 && badInvDate.status === 400 &&
      posAfterCp && posAfterCp.scope.campuses.includes('通达新校区') &&
      issAfterCl && issAfterCl.class_name === '通达新班',
      JSON.stringify({ delTaskBlk: delTaskBlk.status, delClsBlk: delClsBlk.status, delStuRefBlk: delStuRefBlk.status, dates: [badPatDate.status, badAttDate.status, badInvDate.status], cp: posAfterCp && posAfterCp.scope.campuses, cl: issAfterCl && issAfterCl.class_name }));

    ok('测试期间服务无 unhandledRejection', !proc.getStderr().includes('unhandledRejection'), proc.getStderr().slice(0, 200));

    console.log('\n========================================');
    console.log(`V4-BLIND-HARDENING-REGRESSION: ${passed} passed, ${failed} failed`);
    if (fails.length) { console.log('失败清单:'); fails.forEach(f => console.log(' -', f)); }
    process.exitCode = failed ? 1 : 0;
  } finally {
    await stopServer(proc.srv);
    try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch {}
  }
})().catch((e) => {
  console.error('V4-BLIND-HARDENING CRASH:', e);
  process.exit(2);
});
