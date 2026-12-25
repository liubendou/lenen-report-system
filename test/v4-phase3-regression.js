'use strict';
/* 乐恩办公系统 v4.3.0 (Phase 3) 专项回归测试：
   1. DB v18 → v19 无损迁移（老数据零丢失、校长35项/12组、老岗位平滑补权、5张新表及索引）
   2. 办公物资借还闭环（CRUD/重名409/出入库与负库存400/借用扣库存/超借400/在借防删400/部分与全额归还/流水/跨校区403）
   3. 水卡库与 ID 读卡器采集闭环（批量入库与去重非法过滤/缴费门禁400+无权特批403+有权特批200/读卡器自动建卡绑定/防双卡409/跨校区400/原子挂失补卡/恢复403/在持禁删400/水卡号搜学生与checkin lookup/禁换校区与禁删生400/离校自动退卡/camp-roster含水卡号/无明文身份证）
   4. 校区计数、改名与删除（force_clear）级联 5 张新表
   5. 全量前端 JS 静态红线（含 inventory_office_water.js）与服务无 unhandledRejection
   运行：node test/v4-phase3-regression.js   （自起自停临时实例） */
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { hashPasswordSync } = require('../lib/auth');
const { parseSpreadsheet } = require('../lib/xlsxmini');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.LENEN_V43_PORT) || 8820;
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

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
  // ================= 1. DB v18 -> v19 无损迁移 =================
  console.log('1. DB v18 -> v19 无损迁移');
  const migDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lenen-v43mig-'));
  const migDbPath = path.join(migDir, 'lenen.db');
  const mdb = new DatabaseSync(migDbPath);
  const oldPw = hashPasswordSync('OldV18Pass!');
  mdb.exec(`
    CREATE TABLE positions(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, perms TEXT NOT NULL, scope TEXT NOT NULL, system INTEGER DEFAULT 0, created_at TEXT);
    CREATE TABLE users(id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, name TEXT NOT NULL, phone TEXT DEFAULT '', pass TEXT NOT NULL, position_id INTEGER, status TEXT NOT NULL DEFAULT 'pending', must_change INTEGER DEFAULT 0, created_at TEXT);
    CREATE TABLE students(id INTEGER PRIMARY KEY AUTOINCREMENT, idcard TEXT NOT NULL DEFAULT '', name TEXT NOT NULL, sex TEXT NOT NULL, phone TEXT DEFAULT '', campus TEXT DEFAULT '', class_name TEXT DEFAULT '', status TEXT NOT NULL DEFAULT '已导入', checkin_at TEXT, checkin_by TEXT DEFAULT '', created_at TEXT, created_by TEXT DEFAULT '', contact2_name TEXT NOT NULL DEFAULT '', contact2_phone TEXT NOT NULL DEFAULT '', major TEXT NOT NULL DEFAULT '', health_status TEXT NOT NULL DEFAULT '', requests TEXT NOT NULL DEFAULT '', signup_at TEXT DEFAULT '', arrived_at TEXT DEFAULT '', report_no TEXT NOT NULL DEFAULT '', course_type TEXT NOT NULL DEFAULT '', ethnicity TEXT NOT NULL DEFAULT '', school TEXT NOT NULL DEFAULT '', grade TEXT NOT NULL DEFAULT '', receipts_json TEXT NOT NULL DEFAULT '{}');
    CREATE TABLE photos(student_id INTEGER PRIMARY KEY, mime TEXT, data BLOB, at TEXT);
    CREATE TABLE fee_state(student_id INTEGER, item TEXT, amount REAL DEFAULT 0, paid INTEGER DEFAULT 0, method TEXT DEFAULT '', at TEXT, by TEXT DEFAULT '', PRIMARY KEY(student_id, item));
    CREATE TABLE fee_log(id INTEGER PRIMARY KEY AUTOINCREMENT, student_id INTEGER, item TEXT, action TEXT, amount REAL, method TEXT DEFAULT '', at TEXT, by TEXT DEFAULT '');
    CREATE TABLE dorms(id INTEGER PRIMARY KEY AUTOINCREMENT, campus TEXT NOT NULL DEFAULT '', building TEXT NOT NULL, floor INTEGER NOT NULL, room TEXT NOT NULL, sex TEXT NOT NULL, beds INTEGER NOT NULL, bad INTEGER DEFAULT 0, note TEXT DEFAULT '', class_id INTEGER DEFAULT NULL, bed_names TEXT NOT NULL DEFAULT '[]', key_code TEXT NOT NULL DEFAULT '', key_holder_id INTEGER DEFAULT NULL, key_status TEXT NOT NULL DEFAULT 'idle', key_updated_at TEXT DEFAULT '', key_updated_by TEXT DEFAULT '', UNIQUE(campus, building, room));
    CREATE TABLE dorm_floors(id INTEGER PRIMARY KEY AUTOINCREMENT, campus TEXT NOT NULL DEFAULT '', building TEXT NOT NULL, floor INTEGER NOT NULL, sex TEXT NOT NULL, UNIQUE(campus, building, floor));
    CREATE TABLE dorm_key_logs(id INTEGER PRIMARY KEY AUTOINCREMENT, dorm_id INTEGER NOT NULL, action TEXT NOT NULL, from_student_id INTEGER, to_student_id INTEGER, key_code TEXT DEFAULT '', deduct_amount REAL DEFAULT 0, note TEXT DEFAULT '', sign_from TEXT DEFAULT '', sign_to TEXT DEFAULT '', at TEXT NOT NULL, by TEXT DEFAULT '');
    CREATE TABLE dorm_assign(id INTEGER PRIMARY KEY AUTOINCREMENT, student_id INTEGER, dorm_id INTEGER, bed_no INTEGER NOT NULL DEFAULT 0, active INTEGER DEFAULT 1, at TEXT, by TEXT DEFAULT '', note TEXT DEFAULT '', override_reason TEXT NOT NULL DEFAULT '');
    CREATE TABLE supplies_catalog(id INTEGER PRIMARY KEY AUTOINCREMENT, campus TEXT NOT NULL DEFAULT '', name TEXT NOT NULL, stock INTEGER NOT NULL DEFAULT 0, min_stock INTEGER NOT NULL DEFAULT 0, unit TEXT NOT NULL DEFAULT '件', archived INTEGER DEFAULT 0, UNIQUE(campus, name));
    CREATE TABLE supply_state(student_id INTEGER, item_id INTEGER, status TEXT DEFAULT '未领', note TEXT DEFAULT '', at TEXT, by TEXT DEFAULT '', PRIMARY KEY(student_id, item_id));
    CREATE TABLE books_catalog(id INTEGER PRIMARY KEY AUTOINCREMENT, campus TEXT NOT NULL DEFAULT '', name TEXT NOT NULL, stock INTEGER NOT NULL DEFAULT 0, min_stock INTEGER NOT NULL DEFAULT 0, unit TEXT NOT NULL DEFAULT '本', archived INTEGER DEFAULT 0, UNIQUE(campus, name));
    CREATE TABLE book_state(student_id INTEGER, book_id INTEGER, count INTEGER DEFAULT 0, at TEXT, by TEXT DEFAULT '', PRIMARY KEY(student_id, book_id));
    CREATE TABLE attendance(student_id INTEGER, date TEXT, at TEXT, manual INTEGER DEFAULT 0, note TEXT DEFAULT '', by TEXT DEFAULT '', PRIMARY KEY(student_id, date));
    CREATE TABLE leaves(id INTEGER PRIMARY KEY AUTOINCREMENT, student_id INTEGER, from_d TEXT, to_d TEXT, reason TEXT, status TEXT DEFAULT 'open', closed_at TEXT, closed_by TEXT DEFAULT '', at TEXT, by TEXT DEFAULT '');
    CREATE TABLE scores(student_id INTEGER, exam TEXT, subject TEXT, value REAL, at TEXT, by TEXT DEFAULT '', PRIMARY KEY(student_id, exam, subject));
    CREATE TABLE departures(student_id INTEGER PRIMARY KEY, clean_ok INTEGER DEFAULT 0, clean_note TEXT DEFAULT '', clean_by TEXT DEFAULT '', refund REAL DEFAULT 0, refund_note TEXT DEFAULT '', done INTEGER DEFAULT 0, at TEXT, by TEXT DEFAULT '', inspect_json TEXT NOT NULL DEFAULT '{}', deduct_key REAL NOT NULL DEFAULT 0, deduct_damage REAL NOT NULL DEFAULT 0, deduct_supply REAL NOT NULL DEFAULT 0, receipt_signed INTEGER NOT NULL DEFAULT 0, receipt_note TEXT NOT NULL DEFAULT '', sign_png TEXT NOT NULL DEFAULT '', dorm_snapshot TEXT NOT NULL DEFAULT '');
    CREATE TABLE audit(id INTEGER PRIMARY KEY AUTOINCREMENT, user TEXT, action TEXT, target TEXT, detail TEXT, at TEXT);
    CREATE TABLE sessions(sid TEXT PRIMARY KEY, uid INTEGER, exp INTEGER);
    CREATE TABLE settings(k TEXT PRIMARY KEY, v TEXT);
    CREATE TABLE fee_presets(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, class_name TEXT DEFAULT '', items TEXT NOT NULL, is_default INTEGER DEFAULT 0, at TEXT, by TEXT DEFAULT '');
    CREATE TABLE campuses(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, note TEXT DEFAULT '', sort_order INTEGER DEFAULT 0, created_at TEXT, created_by TEXT DEFAULT '');
    CREATE TABLE classes(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, campus_id INTEGER REFERENCES campuses(id) ON DELETE SET NULL, head_teacher_id INTEGER DEFAULT NULL, note TEXT DEFAULT '', sort_order INTEGER DEFAULT 0, created_at TEXT, created_by TEXT DEFAULT '');
    CREATE TABLE inventory_log(id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, item_id INTEGER NOT NULL, item_name TEXT NOT NULL, action TEXT NOT NULL, delta INTEGER NOT NULL, stock_before INTEGER NOT NULL, stock_after INTEGER NOT NULL, student_id INTEGER, ref_log_id INTEGER, note TEXT DEFAULT '', campus TEXT NOT NULL DEFAULT '', at TEXT NOT NULL, by TEXT DEFAULT '');
    CREATE TABLE classrooms(id INTEGER PRIMARY KEY AUTOINCREMENT, campus TEXT NOT NULL DEFAULT '', name TEXT NOT NULL, location TEXT NOT NULL DEFAULT '', rows INTEGER NOT NULL DEFAULT 8, cols INTEGER NOT NULL DEFAULT 10, capacity INTEGER NOT NULL DEFAULT 80, manager_id INTEGER DEFAULT NULL, class_id INTEGER DEFAULT NULL, zones_json TEXT NOT NULL DEFAULT '[]', note TEXT NOT NULL DEFAULT '', created_at TEXT, created_by TEXT DEFAULT '', UNIQUE(campus, name));
    CREATE TABLE classroom_seats(id INTEGER PRIMARY KEY AUTOINCREMENT, classroom_id INTEGER NOT NULL, r INTEGER NOT NULL, c INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'seat', zone TEXT NOT NULL DEFAULT '', seat_no TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', UNIQUE(classroom_id, r, c));
    CREATE TABLE seat_assign(id INTEGER PRIMARY KEY AUTOINCREMENT, classroom_id INTEGER NOT NULL, seat_id INTEGER NOT NULL, student_id INTEGER NOT NULL, at TEXT NOT NULL, by TEXT DEFAULT '', active INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE sms_logs(id INTEGER PRIMARY KEY AUTOINCREMENT, student_id INTEGER, phone TEXT NOT NULL DEFAULT '', provider TEXT NOT NULL DEFAULT 'offline', content TEXT NOT NULL DEFAULT '', params_json TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'copied', error TEXT NOT NULL DEFAULT '', request_id TEXT NOT NULL DEFAULT '', at TEXT NOT NULL, by TEXT DEFAULT '');
    PRAGMA user_version = 18;
  `);
  mdb.prepare('INSERT INTO positions(id,name,perms,scope,system,created_at) VALUES(?,?,?,?,?,?)')
    .run(1, '校长', '[]', JSON.stringify({ type: 'all' }), 1, '2026-12-01T00:00:00Z');
  mdb.prepare('INSERT INTO positions(id,name,perms,scope,system,created_at) VALUES(?,?,?,?,?,?)')
    .run(2, '老库管岗', JSON.stringify(['student.view', 'supply.record']), JSON.stringify({ type: 'all' }), 0, '2026-12-01T00:00:00Z');
  mdb.prepare('INSERT INTO positions(id,name,perms,scope,system,created_at) VALUES(?,?,?,?,?,?)')
    .run(3, '老前台岗', JSON.stringify(['student.view', 'student.edit']), JSON.stringify({ type: 'all' }), 0, '2026-12-01T00:00:00Z');
  mdb.prepare('INSERT INTO users(id,username,name,phone,pass,position_id,status,must_change,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(1, 'admin', '校长', '', oldPw, 1, 'active', 0, '2026-12-01T00:00:00Z');
  mdb.prepare('INSERT INTO students(id,idcard,name,sex,phone,campus,class_name,status,created_at,created_by) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(31, makeId('13050320000101501'), '老生V18', '男', '13800009999', '主校区', '旧班', '在训', '2026-12-01T00:00:00Z', 'admin');
  mdb.close();

  const migProc = startServer(PORT + 1, migDir);
  const migBase = `http://127.0.0.1:${PORT + 1}`;
  try {
    if (!(await waitUp(migBase))) throw new Error('v18->v19 迁移服务启动超时');
    const migAdm = jar(migBase);
    const lres = await migAdm.call('POST', '/api/login', { username: 'admin', password: 'OldV18Pass!' });
    const posRes = await migAdm.call('GET', '/api/positions');
    const cdb = new DatabaseSync(migDbPath, { readOnly: true });
    const uv = cdb.prepare('PRAGMA user_version').get().user_version;
    const s31 = cdb.prepare('SELECT id, name FROM students WHERE id=31').get();
    const tbls = new Set(cdb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
    const idxs = new Set(cdb.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map(r => r.name));
    const oldSup = JSON.parse(cdb.prepare('SELECT perms FROM positions WHERE id=2').get().perms);
    const oldFront = JSON.parse(cdb.prepare('SELECT perms FROM positions WHERE id=3').get().perms);
    cdb.close();
    ok('v18->v19+ schema user_version >= 19、老数据零丢失、5 张新表及关键索引全在位',
      uv >= 19 && s31 && s31.name === '老生V18' &&
      ['office_supplies', 'office_loans', 'office_logs', 'water_cards', 'water_card_logs'].every(t => tbls.has(t)) &&
      ['idx_office_campus', 'idx_oloans_item', 'idx_oloans_campus', 'idx_ologs_item', 'idx_ologs_campus', 'idx_wcard_stu_issued', 'idx_wcard_campus', 'idx_wclogs_card', 'idx_wclogs_stu'].every(i => idxs.has(i)),
      JSON.stringify({ uv, s31 }));
    ok('v18->v19+ 校长自动同步全量 42 项权限 / 13 组，且老岗位平滑补权',
      lres.status === 200 && lres.j.user.perms.length === 42 &&
      posRes.j.permList.length === 42 && posRes.j.groups.length === 13 &&
      ['office.manage', 'office.loan', 'watercard.manage', 'watercard.issue'].every(p => oldSup.includes(p)) &&
      oldFront.includes('watercard.issue') && !oldFront.includes('office.manage'),
      JSON.stringify({ admLen: lres.j && lres.j.user && lres.j.user.perms.length, gLen: posRes.j && posRes.j.groups.length, oldSup, oldFront }));
  } finally {
    await stopServer(migProc.srv);
    try { fs.rmSync(migDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch {}
  }

  // ================= 2-5. 主服务实例 =================
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lenen-v43-'));
  const proc = startServer(PORT, dataDir);
  try {
    if (!(await waitUp(BASE))) throw new Error('v4.3 主测试服务启动超时');
    const adm = jar();
    await adm.call('POST', '/api/login', { username: 'admin', password: 'change-me-on-first-login' });
    await adm.call('POST', '/api/my/password', { old: 'change-me-on-first-login', new: 'AdminV43Pass!' });

    const cpTD = (await adm.call('POST', '/api/campuses/save', { name: '通达校区' })).j.id;
    const cpMJ = (await adm.call('POST', '/api/campuses/save', { name: '睦佳校区' })).j.id;
    await adm.call('POST', '/api/classes/save', { name: '集训一班', campus_id: cpTD });
    await adm.call('POST', '/api/classes/save', { name: '睦佳一班', campus_id: cpMJ });

    // 受限范围账号（通达校区，无 fee.override，无 watercard.manage）
    await adm.call('POST', '/api/positions/save', {
      name: '通达库管前台',
      perms: ['student.view', 'office.manage', 'office.loan', 'watercard.issue'],
      scope: { type: 'custom', campuses: ['通达校区'], classes: [], buildings: [], dorms: [] },
    });
    const pidTD = (await adm.call('GET', '/api/positions')).j.positions.find(p => p.name === '通达库管前台').id;
    const pwTD = (await adm.call('POST', '/api/users/add', { name: '通达小李', phone: '13800004001', position_id: pidTD })).j.initpass;
    const uTD = jar();
    await uTD.call('POST', '/api/login', { username: '13800004001', password: pwTD });
    await uTD.call('POST', '/api/my/password', { old: pwTD, new: 'TdPassV43!' });

    // ================= 2. 办公物资借还闭环 =================
    console.log('2. 办公物资借还闭环');
    const oSave1 = await adm.call('POST', '/api/office/save', { campus: '通达校区', name: '签字笔', unit: '支', stock: 10, min_stock: 5, note: '黑色0.5' });
    const oDup = await adm.call('POST', '/api/office/save', { campus: '通达校区', name: '签字笔', unit: '支', stock: 5 });
    const oMJ = await adm.call('POST', '/api/office/save', { campus: '睦佳校区', name: '对讲机', unit: '台', stock: 4, min_stock: 2 });
    const penId = oSave1.j && oSave1.j.id;
    const radioMJId = oMJ.j && oMJ.j.id;
    ok('办公物资建档入库成功且同校区重名拦截 409',
      oSave1.status === 200 && penId > 0 && oDup.status === 409 && oMJ.status === 200,
      JSON.stringify({ s1: oSave1.status, dup: oDup.status, mj: oMJ.status }));

    const stIn = await adm.call('POST', '/api/office/stock', { item_id: penId, mode: 'in', qty: 5, note: '补购' });
    const stNeg = await adm.call('POST', '/api/office/stock', { item_id: penId, mode: 'out', qty: 99 });
    const stOut = await adm.call('POST', '/api/office/stock', { item_id: penId, mode: 'out', qty: 3, note: '领用' });
    ok('办公物资入库/出库生效且负库存拦截 400',
      stIn.status === 200 && stIn.j.stock_after === 15 && stNeg.status === 400 && stOut.status === 200 && stOut.j.stock_after === 12,
      JSON.stringify({ stIn: stIn.j, neg: stNeg.status, stOut: stOut.j }));

    const brOver = await adm.call('POST', '/api/office/borrow', { item_id: penId, borrower_name: '王老师', qty: 20 });
    const brOk = await adm.call('POST', '/api/office/borrow', { item_id: penId, borrower_name: '王老师', qty: 7, due_at: '2026-12-30', note: '监考用' });
    const loanId = brOk.j && brOk.j.id;
    const delBlk = await adm.call('POST', '/api/office/delete', { id: penId });
    const listMid = (await adm.call('GET', '/api/office/list?campus=' + encodeURIComponent('通达校区'))).j;
    const penMid = listMid.items.find(i => i.id === penId);
    ok('办公借用扣库存（超借 400）、低库存预警准确且在借防删 400',
      brOver.status === 400 && brOk.status === 200 && loanId > 0 && delBlk.status === 400 &&
      penMid.stock === 5 && penMid.borrowed_qty === 7 && penMid.low_stock === true &&
      listMid.summary.active_loans === 1 && listMid.summary.active_qty === 7,
      JSON.stringify({ brOver: brOver.status, delBlk: delBlk.status, penMid, sum: listMid.summary }));

    const retPart = await adm.call('POST', '/api/office/return', { loan_id: loanId, qty: 3, note: '先还3支' });
    const retOver = await adm.call('POST', '/api/office/return', { loan_id: loanId, qty: 5 });
    const retRest = await adm.call('POST', '/api/office/return', { loan_id: loanId, note: '还清' });
    const listAfterRet = (await adm.call('GET', '/api/office/list?campus=' + encodeURIComponent('通达校区'))).j;
    const penAfterRet = listAfterRet.items.find(i => i.id === penId);
    const hasAllLogs = ['入库', '出库', '借用', '归还'].every(act => listAfterRet.logs.some(l => l.action === act));
    ok('部分归还与全额归还库存精准回增且流水完整',
      retPart.status === 200 && retPart.j.done === false && retOver.status === 400 &&
      retRest.status === 200 && retRest.j.done === true && retRest.j.returned_qty === 4 &&
      penAfterRet.stock === 12 && penAfterRet.borrowed_qty === 0 && hasAllLogs,
      JSON.stringify({ retPart: retPart.j, retOver: retOver.status, retRest: retRest.j, penAfterRet, actions: listAfterRet.logs.map(l => l.action) }));

    // 三维范围跨校区拦截（通达账号访问/修改/借用/删除睦佳物资）
    const offDenyList = await uTD.call('GET', '/api/office/list?campus=' + encodeURIComponent('睦佳校区'));
    const offDenyStock = await uTD.call('POST', '/api/office/stock', { item_id: radioMJId, mode: 'in', qty: 1 });
    const offDenyBorrow = await uTD.call('POST', '/api/office/borrow', { item_id: radioMJId, borrower_name: '越权', qty: 1 });
    const offDenyDel = await uTD.call('POST', '/api/office/delete', { id: radioMJId });
    ok('办公物资三维范围拦截跨校区读/出入库/借用/删除 (403)',
      [offDenyList, offDenyStock, offDenyBorrow, offDenyDel].every(r => r.status === 403),
      JSON.stringify([offDenyList.status, offDenyStock.status, offDenyBorrow.status, offDenyDel.status]));

    const delAfterRet = await adm.call('POST', '/api/office/delete', { id: penId });
    const listAfterDel = (await adm.call('GET', '/api/office/list?campus=' + encodeURIComponent('通达校区'))).j;
    const histLoan = (listAfterDel.loans || []).find(l => l.id === loanId);
    ok('办公物资还清后允许删除，且历史借用记录保留原品名',
      delAfterRet.status === 200 && histLoan && histLoan.item_name === '签字笔',
      JSON.stringify({ del: delAfterRet.j, histLoan }));

    // ================= 3. 水卡库与 ID 读卡器采集闭环 =================
    console.log('3. 水卡库与 ID 读卡器采集闭环');
    const batchAdd = await adm.call('POST', '/api/watercards/batch-add', {
      campus: '通达校区',
      card_nos: ['WC1001', 'WC1001', 'WC1002', 'bad card!', 'x', 'WC1003'],
      note: '首批入库',
    });
    const batchMJ = await adm.call('POST', '/api/watercards/batch-add', { campus: '睦佳校区', card_nos: ['MJ2001'] });
    ok('水卡批量入库自动去重并过滤非法卡号',
      batchAdd.status === 200 && batchAdd.j.added === 3 && batchAdd.j.skipped === 1 && batchAdd.j.invalid === 2 &&
      batchMJ.status === 200 && batchMJ.j.added === 1,
      JSON.stringify({ batchAdd: batchAdd.j, batchMJ: batchMJ.j }));

    const idB = makeId('13050320010506001');
    const sA = (await adm.call('POST', '/api/student/add', { name: '未缴生A', phone: '13933330001', sex: '男', campus: '通达校区', class_name: '集训一班', checkin: true })).j.student.id;
    const sB = (await adm.call('POST', '/api/student/add', { name: '已缴生B', idcard: idB, phone: '13933330002', sex: '男', campus: '通达校区', class_name: '集训一班', checkin: true })).j.student.id;
    await adm.call('POST', '/api/fees/batch-set', {
      student_id: sB,
      items: [
        { item: '报名费', amount: 100, paid: true, method: '微信' },
        { item: '住宿费', amount: 100, paid: true, method: '微信' },
        { item: '书费', amount: 100, paid: true, method: '微信' },
        { item: '学费', amount: 100, paid: true, method: '微信' },
        { item: '押金', amount: 200, paid: true, method: '微信' },
      ],
    });

    // 缴费门禁：默认拦未缴齐 400；无 fee.override 特批 403；有 fee.override 特批 200
    const gateBlk = await adm.call('POST', '/api/watercards/issue', { student_id: sA, card_no: 'WC1001' });
    const gateDeny = await uTD.call('POST', '/api/watercards/issue', { student_id: sA, card_no: 'WC1001', override_fee: true, override_reason: '无权尝试' });
    const gateOv = await adm.call('POST', '/api/watercards/issue', { student_id: sA, card_no: 'WC1001', override_fee: true, override_reason: '校长特批先领卡' });
    ok('水卡缴费门禁默认拦截 400、无权特批 403、有权特批放行 200',
      gateBlk.status === 400 && gateDeny.status === 403 && gateOv.status === 200 && gateOv.j.card.card_no === 'WC1001',
      JSON.stringify({ blk: gateBlk.status, deny: gateDeny.status, ov: gateOv.status }));

    // 读卡器未入库新卡自动入库并绑定 + 防双卡 409 + 跨校区水卡拦截 400
    const autoIssue = await adm.call('POST', '/api/watercards/issue', { student_id: sB, card_no: 'READER_9988' });
    const dupStuCard = await adm.call('POST', '/api/watercards/issue', { student_id: sB, card_no: 'WC1002' });
    const sC = (await adm.call('POST', '/api/student/add', { name: '同校生C', phone: '13933330003', sex: '男', campus: '通达校区', class_name: '集训一班', checkin: true })).j.student.id;
    await adm.call('POST', '/api/fees/batch-set', {
      student_id: sC,
      items: [
        { item: '报名费', amount: 100, paid: true, method: '微信' },
        { item: '住宿费', amount: 100, paid: true, method: '微信' },
        { item: '书费', amount: 100, paid: true, method: '微信' },
        { item: '学费', amount: 100, paid: true, method: '微信' },
      ],
    });
    const crossCard = await adm.call('POST', '/api/watercards/issue', { student_id: sC, card_no: 'MJ2001' });
    ok('读卡器新卡自动入库绑定、同生防双卡 409、跨校区水卡拦截 400',
      autoIssue.status === 200 && autoIssue.j.auto_created === true && autoIssue.j.card.card_no === 'READER_9988' &&
      dupStuCard.status === 409 && crossCard.status === 400,
      JSON.stringify({ auto: autoIssue.j, dup: dupStuCard.status, cross: crossCard.status }));

    const cardBId = autoIssue.j.card.id;
    // 原子挂失补卡 + 非 watercard.manage 恢复返回 403 + 在持水卡禁删 400
    const repRes = await adm.call('POST', '/api/watercards/status', { card_id: cardBId, action: 'replace', new_card_no: 'WC1002', note: '丢失补卡' });
    const restoreDeny = await uTD.call('POST', '/api/watercards/status', { card_id: cardBId, action: 'restore' });
    const wcList1 = await adm.call('GET', '/api/watercards/list?campus=' + encodeURIComponent('通达校区'));
    const cardBNew = wcList1.j.cards.find(c => c.card_no === 'WC1002');
    const cardBOld = wcList1.j.cards.find(c => c.card_no === 'READER_9988');
    const delIssuedBlk = await adm.call('POST', '/api/watercards/delete', { id: cardBNew && cardBNew.id });
    const noPlainId = !wcList1.text.includes(idB);
    ok('原子挂失补卡成功、非管理岗恢复 403、在持禁删 400 且水卡列表无明文身份证',
      repRes.status === 200 && repRes.j.old_card_no === 'READER_9988' && repRes.j.new_card_no === 'WC1002' &&
      cardBOld && cardBOld.status === 'lost' && cardBNew && cardBNew.status === 'issued' && cardBNew.student_id === sB &&
      restoreDeny.status === 403 && delIssuedBlk.status === 400 && noPlainId,
      JSON.stringify({ rep: repRes.j, restoreDeny: restoreDeny.status, delIssuedBlk: delIssuedBlk.status, noPlainId }));

    // 管理员恢复挂失卡为空闲
    const restoreOk = await adm.call('POST', '/api/watercards/status', { card_id: cardBId, action: 'restore' });
    ok('拥有 watercard.manage 可将挂失卡恢复为空闲', restoreOk.status === 200 && restoreOk.j.status === 'idle', JSON.stringify(restoreOk.j));

    // 水卡号搜学生、checkin/lookup 命中、禁换校区与禁删生 400、camp-roster 含水卡号
    const stuSearch = await adm.call('GET', '/api/students?q=WC1002');
    const ckLook = await adm.call('POST', '/api/checkin/lookup', { q: 'WC1002' });
    const moveCpBlk = await adm.call('POST', '/api/student/edit', { id: sB, campus: '睦佳校区' });
    const delStuBlk = await adm.call('POST', '/api/student/delete', { id: sB });
    const rosterJson = await adm.call('GET', '/api/export/camp-roster');
    const rosterXlsx = await adm.call('GET', '/api/export/camp-roster?format=xlsx');
    const xRows = rosterXlsx.status === 200 && rosterXlsx.buf[0] === 0x50 && rosterXlsx.buf[1] === 0x4b
      ? parseSpreadsheet('camp-roster.xlsx', rosterXlsx.buf.toString('base64')) : [];
    const wcCol = (xRows[0] || []).indexOf('水卡号');
    const xNameCol = (xRows[0] || []).indexOf('姓名');
    const xRowB = xRows.slice(1).find(r => r[xNameCol] === '已缴生B');
    const jRowB = ((rosterJson.j && rosterJson.j.rows) || []).find(r => r.id === sB);
    ok('水卡号搜学生/checkin/lookup命中、持卡禁换校区与禁删生 400、camp-roster JSON/XLSX 含水卡号',
      stuSearch.status === 200 && stuSearch.j.students.some(s => s.id === sB && s.water_card_no === 'WC1002') &&
      ckLook.status === 200 && ckLook.j.found === true && ckLook.j.student.id === sB && ckLook.j.water_card.card_no === 'WC1002' &&
      moveCpBlk.status === 400 && delStuBlk.status === 400 &&
      jRowB && jRowB.water_card_no === 'WC1002' && wcCol >= 0 && xRowB && xRowB[wcCol] === 'WC1002',
      JSON.stringify({ stuHits: stuSearch.j.students.length, ckFound: ckLook.j.found, moveCp: moveCpBlk.status, delStu: delStuBlk.status, wcCol, xWc: xRowB && xRowB[wcCol] }));

    // 离校退押金自动退卡回库
    await adm.call('POST', '/api/dorms/save', { campus: '通达校区', building: '水卡测试宿', floor: 1, room: '101', sex: '男', beds: 2 });
    const dId = (await adm.call('GET', '/api/dorms?campus=' + encodeURIComponent('通达校区'))).j.dorms[0].id;
    await adm.call('POST', '/api/dorm/assign', { student_id: sB, dorm_id: dId });
    await adm.call('POST', '/api/depart/start', { student_id: sB });
    await adm.call('POST', '/api/depart/clean', { student_id: sB, pass: true });
    const refB = await adm.call('POST', '/api/depart/refund', { student_id: sB, refund: 200 });
    const dBAfter = (await adm.call('POST', '/api/student/detail', { id: sB })).j.water_card;
    const wcAfterOff = (await adm.call('GET', '/api/watercards/list?campus=' + encodeURIComponent('通达校区'))).j.cards.find(c => c.card_no === 'WC1002');
    ok('depart/refund 办结离校自动退卡回库',
      refB.status === 200 && !dBAfter && wcAfterOff && wcAfterOff.status === 'idle' && !wcAfterOff.student_id,
      JSON.stringify({ ref: refB.status, dBAfter, wcAfterOff }));

    const issueDeparted = await adm.call('POST', '/api/watercards/issue', { student_id: sB, card_no: 'WC1003' });
    ok('已离校学员调 POST /api/watercards/issue 返回 400',
      issueDeparted.status === 400,
      JSON.stringify({ st: issueDeparted.status, j: issueDeparted.j }));

    // ================= 4. 校区计数、改名与删除级联 5 张新表 =================
    console.log('4. 校区计数、改名与删除级联 5 张新表');
    const cpTempId = (await adm.call('POST', '/api/campuses/save', { name: '临时校区' })).j.id;
    const oTemp = (await adm.call('POST', '/api/office/save', { campus: '临时校区', name: '白板笔', unit: '盒', stock: 6 })).j.id;
    await adm.call('POST', '/api/office/borrow', { item_id: oTemp, borrower_name: '赵老师', qty: 1 });
    await adm.call('POST', '/api/watercards/batch-add', { campus: '临时校区', card_nos: ['TMP001'] });
    const cps1 = (await adm.call('GET', '/api/campuses')).j.items.find(c => c.id === cpTempId);
    await adm.call('POST', '/api/campuses/save', { id: cpTempId, name: '临时校区改' });
    const dbCas = new DatabaseSync(path.join(dataDir, 'lenen.db'), { readOnly: true });
    const renCounts = {
      sup: dbCas.prepare("SELECT COUNT(*) AS n FROM office_supplies WHERE campus='临时校区改'").get().n,
      loan: dbCas.prepare("SELECT COUNT(*) AS n FROM office_loans WHERE campus='临时校区改'").get().n,
      olog: dbCas.prepare("SELECT COUNT(*) AS n FROM office_logs WHERE campus='临时校区改'").get().n,
      wc: dbCas.prepare("SELECT COUNT(*) AS n FROM water_cards WHERE campus='临时校区改'").get().n,
      wlog: dbCas.prepare("SELECT COUNT(*) AS n FROM water_card_logs WHERE campus='临时校区改'").get().n,
    };
    dbCas.close();
    const delCpBlk = await adm.call('POST', '/api/campuses/delete', { id: cpTempId });
    const delCpForce = await adm.call('POST', '/api/campuses/delete', { id: cpTempId, force_clear: true });
    const dbClr = new DatabaseSync(path.join(dataDir, 'lenen.db'), { readOnly: true });
    const leftOld = ['office_supplies', 'office_loans', 'office_logs', 'water_cards', 'water_card_logs']
      .map(t => dbClr.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE campus='临时校区改'`).get().n);
    dbClr.close();
    ok('校区计数准确、改名级联 5 张新表、删除拦截 400 且 force_clear 清空归属',
      cps1.office_count === 1 && cps1.watercard_count === 1 &&
      Object.values(renCounts).every(n => n >= 1) &&
      delCpBlk.status === 400 && delCpForce.status === 200 &&
      delCpForce.j.cleared_office === 1 && delCpForce.j.cleared_watercards === 1 &&
      leftOld.every(n => n === 0),
      JSON.stringify({ cps1, renCounts, blk: delCpBlk.status, force: delCpForce.j, leftOld }));

    // ================= 5. 全量前端静态红线 =================
    console.log('5. 全量前端静态红线');
    const jsRoot = path.join(ROOT, 'public', 'js');
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.js') ? [path.join(d, e.name)] : []);
    const allJs = walk(jsRoot);
    const innerHits = allJs.filter(f => /\.innerHTML\b/.test(fs.readFileSync(f, 'utf8')));
    const storageAllow = new Set([path.join(jsRoot, 'api.js'), path.join(jsRoot, 'theme-init.js')]);
    const rawStorageHits = allJs.filter(f => !storageAllow.has(f) && /\b(localStorage|sessionStorage)\./.test(fs.readFileSync(f, 'utf8')));
    const verImpHits = allJs.filter(f => /from\s+['"]\.\.?\/[^'"]+\?v=/.test(fs.readFileSync(f, 'utf8')));
    ok('全量 public/js/**/*.js（含 inventory_office_water.js）零 .innerHTML / 零裸 storage / 零手写 ?v=',
      allJs.some(f => f.endsWith('inventory_office_water.js')) &&
      innerHits.length === 0 && rawStorageHits.length === 0 && verImpHits.length === 0,
      JSON.stringify({ innerHits, rawStorageHits, verImpHits }));
    ok('测试期间服务无 unhandledRejection', !proc.getStderr().includes('unhandledRejection'), proc.getStderr().slice(0, 200));

    console.log('\n========================================');
    console.log(`V4-PHASE3-REGRESSION: ${passed} passed, ${failed} failed`);
    if (fails.length) { console.log('失败清单:'); fails.forEach(f => console.log(' -', f)); }
    process.exitCode = failed ? 1 : 0;
  } finally {
    await stopServer(proc.srv);
    try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch {}
  }
})().catch((e) => {
  console.error('V4-PHASE3 CRASH:', e);
  process.exit(2);
});
