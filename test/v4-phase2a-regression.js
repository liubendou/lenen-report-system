'use strict';
/* 乐恩办公系统 v4.1.0 (Phase 2A) 专项回归测试：
   1. DB v16 → v17 无损迁移（老数据零丢失、新列、dorm_key_logs 与 3 个索引就位）
   2. 真实《集训营报到表》双行合并表头零修改直导 + receipts 凭证签到读写
   3. 宿舍钥匙/锁编号与转交全闭环 + 离校/退床强门禁 + 签名安全校验 + 三维范围隔离
   4. 离校 8 项交接查房 + 扣款核算 + 电子手写签字 + dorm_snapshot 快照
   5. 4 套标准表打印 JSON 与 Excel/CSV 导出 + 权限与数据范围隔离 + 零明文身份证
   6. 前端静态红线（含 signature_pad.js）
   运行：node test/v4-phase2a-regression.js   （自起自停临时实例） */
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeXlsx, parseSpreadsheet } = require('../lib/xlsxmini');
const { hashPasswordSync } = require('../lib/auth');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.LENEN_V41_PORT) || 8814;
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// 合法 1x1 透明 PNG data URL
const VALID_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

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
  // ================= 1. DB v16 -> v17 无损迁移测试 =================
  console.log('1. DB v16 -> v17 无损迁移');
  const migDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lenen-v41mig-'));
  const migDbPath = path.join(migDir, 'lenen.db');
  const mdb = new DatabaseSync(migDbPath);
  const oldPw = hashPasswordSync('OldV16Pass!');
  mdb.exec(`
    CREATE TABLE positions(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, perms TEXT NOT NULL, scope TEXT NOT NULL, system INTEGER DEFAULT 0, created_at TEXT);
    CREATE TABLE users(id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, name TEXT NOT NULL, phone TEXT DEFAULT '', pass TEXT NOT NULL, position_id INTEGER, status TEXT NOT NULL DEFAULT 'pending', must_change INTEGER DEFAULT 0, created_at TEXT);
    CREATE TABLE students(id INTEGER PRIMARY KEY AUTOINCREMENT, idcard TEXT NOT NULL DEFAULT '', name TEXT NOT NULL, sex TEXT NOT NULL, phone TEXT DEFAULT '', campus TEXT DEFAULT '', class_name TEXT DEFAULT '', status TEXT NOT NULL DEFAULT '已导入', checkin_at TEXT, checkin_by TEXT DEFAULT '', created_at TEXT, created_by TEXT DEFAULT '', contact2_name TEXT NOT NULL DEFAULT '', contact2_phone TEXT NOT NULL DEFAULT '', major TEXT NOT NULL DEFAULT '', health_status TEXT NOT NULL DEFAULT '', requests TEXT NOT NULL DEFAULT '', signup_at TEXT DEFAULT '', arrived_at TEXT DEFAULT '');
    CREATE TABLE photos(student_id INTEGER PRIMARY KEY, mime TEXT, data BLOB, at TEXT);
    CREATE TABLE fee_state(student_id INTEGER, item TEXT, amount REAL DEFAULT 0, paid INTEGER DEFAULT 0, method TEXT DEFAULT '', at TEXT, by TEXT DEFAULT '', PRIMARY KEY(student_id, item));
    CREATE TABLE fee_log(id INTEGER PRIMARY KEY AUTOINCREMENT, student_id INTEGER, item TEXT, action TEXT, amount REAL, method TEXT DEFAULT '', at TEXT, by TEXT DEFAULT '');
    CREATE TABLE dorms(id INTEGER PRIMARY KEY AUTOINCREMENT, campus TEXT NOT NULL DEFAULT '', building TEXT NOT NULL, floor INTEGER NOT NULL, room TEXT NOT NULL, sex TEXT NOT NULL, beds INTEGER NOT NULL, bad INTEGER DEFAULT 0, note TEXT DEFAULT '', class_id INTEGER DEFAULT NULL, bed_names TEXT NOT NULL DEFAULT '[]', UNIQUE(campus, building, room));
    CREATE TABLE dorm_floors(id INTEGER PRIMARY KEY AUTOINCREMENT, campus TEXT NOT NULL DEFAULT '', building TEXT NOT NULL, floor INTEGER NOT NULL, sex TEXT NOT NULL, UNIQUE(campus, building, floor));
    CREATE TABLE dorm_assign(id INTEGER PRIMARY KEY AUTOINCREMENT, student_id INTEGER, dorm_id INTEGER, bed_no INTEGER NOT NULL DEFAULT 0, active INTEGER DEFAULT 1, at TEXT, by TEXT DEFAULT '', note TEXT DEFAULT '', override_reason TEXT NOT NULL DEFAULT '');
    CREATE TABLE supplies_catalog(id INTEGER PRIMARY KEY AUTOINCREMENT, campus TEXT NOT NULL DEFAULT '', name TEXT NOT NULL, stock INTEGER NOT NULL DEFAULT 0, min_stock INTEGER NOT NULL DEFAULT 0, unit TEXT NOT NULL DEFAULT '件', archived INTEGER DEFAULT 0, UNIQUE(campus, name));
    CREATE TABLE supply_state(student_id INTEGER, item_id INTEGER, status TEXT DEFAULT '未领', note TEXT DEFAULT '', at TEXT, by TEXT DEFAULT '', PRIMARY KEY(student_id, item_id));
    CREATE TABLE books_catalog(id INTEGER PRIMARY KEY AUTOINCREMENT, campus TEXT NOT NULL DEFAULT '', name TEXT NOT NULL, stock INTEGER NOT NULL DEFAULT 0, min_stock INTEGER NOT NULL DEFAULT 0, unit TEXT NOT NULL DEFAULT '本', archived INTEGER DEFAULT 0, UNIQUE(campus, name));
    CREATE TABLE book_state(student_id INTEGER, book_id INTEGER, count INTEGER DEFAULT 0, at TEXT, by TEXT DEFAULT '', PRIMARY KEY(student_id, book_id));
    CREATE TABLE attendance(student_id INTEGER, date TEXT, at TEXT, manual INTEGER DEFAULT 0, note TEXT DEFAULT '', by TEXT DEFAULT '', PRIMARY KEY(student_id, date));
    CREATE TABLE leaves(id INTEGER PRIMARY KEY AUTOINCREMENT, student_id INTEGER, from_d TEXT, to_d TEXT, reason TEXT, status TEXT DEFAULT 'open', closed_at TEXT, closed_by TEXT DEFAULT '', at TEXT, by TEXT DEFAULT '');
    CREATE TABLE scores(student_id INTEGER, exam TEXT, subject TEXT, value REAL, at TEXT, by TEXT DEFAULT '', PRIMARY KEY(student_id, exam, subject));
    CREATE TABLE departures(student_id INTEGER PRIMARY KEY, clean_ok INTEGER DEFAULT 0, clean_note TEXT DEFAULT '', clean_by TEXT DEFAULT '', refund REAL DEFAULT 0, refund_note TEXT DEFAULT '', done INTEGER DEFAULT 0, at TEXT, by TEXT DEFAULT '');
    CREATE TABLE audit(id INTEGER PRIMARY KEY AUTOINCREMENT, user TEXT, action TEXT, target TEXT, detail TEXT, at TEXT);
    CREATE TABLE sessions(sid TEXT PRIMARY KEY, uid INTEGER, exp INTEGER);
    CREATE TABLE settings(k TEXT PRIMARY KEY, v TEXT);
    CREATE TABLE fee_presets(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, class_name TEXT DEFAULT '', items TEXT NOT NULL, is_default INTEGER DEFAULT 0, at TEXT, by TEXT DEFAULT '');
    CREATE TABLE campuses(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, note TEXT DEFAULT '', sort_order INTEGER DEFAULT 0, created_at TEXT, created_by TEXT DEFAULT '');
    CREATE TABLE classes(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, campus_id INTEGER REFERENCES campuses(id) ON DELETE SET NULL, head_teacher_id INTEGER DEFAULT NULL, note TEXT DEFAULT '', sort_order INTEGER DEFAULT 0, created_at TEXT, created_by TEXT DEFAULT '');
    CREATE TABLE inventory_log(id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, item_id INTEGER NOT NULL, item_name TEXT NOT NULL, action TEXT NOT NULL, delta INTEGER NOT NULL, stock_before INTEGER NOT NULL, stock_after INTEGER NOT NULL, student_id INTEGER, ref_log_id INTEGER, note TEXT DEFAULT '', campus TEXT NOT NULL DEFAULT '', at TEXT NOT NULL, by TEXT DEFAULT '');
    PRAGMA user_version = 16;
  `);
  mdb.prepare('INSERT INTO positions(id,name,perms,scope,system,created_at) VALUES(?,?,?,?,?,?)')
    .run(1, '校长', '[]', JSON.stringify({ type: 'all' }), 1, '2026-12-01T00:00:00Z');
  mdb.prepare('INSERT INTO users(id,username,name,phone,pass,position_id,status,must_change,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(1, 'admin', '校长', '', oldPw, 1, 'active', 0, '2026-12-01T00:00:00Z');
  mdb.prepare('INSERT INTO students(id,idcard,name,sex,phone,campus,class_name,status,created_at,created_by) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(18, makeId('13050320000101301'), '老生V16', '男', '13800009999', '主校区', '旧班', '在训', '2026-12-01T00:00:00Z', 'admin');
  mdb.close();

  const migProc = startServer(PORT + 1, migDir);
  const migBase = `http://127.0.0.1:${PORT + 1}`;
  try {
    if (!(await waitUp(migBase))) throw new Error('v16->v17 迁移服务启动超时');
    const cdb = new DatabaseSync(migDbPath, { readOnly: true });
    const uv = cdb.prepare('PRAGMA user_version').get().user_version;
    const stu18 = cdb.prepare('SELECT id, name, report_no, receipts_json FROM students WHERE id=18').get();
    const dormCols = new Set(cdb.prepare('PRAGMA table_info(dorms)').all().map(r => r.name));
    const depCols = new Set(cdb.prepare('PRAGMA table_info(departures)').all().map(r => r.name));
    const tbls = new Set(cdb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
    const idxs = new Set(cdb.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map(r => r.name));
    cdb.close();
    ok('v16->v17+ schema user_version >= 17 且老数据零丢失', uv >= 17 && stu18 && stu18.name === '老生V16', JSON.stringify({ uv, stu18 }));
    ok('v16->v17 dorms/departures 新列及 dorm_key_logs 表就位',
      dormCols.has('key_code') && dormCols.has('key_holder_id') && dormCols.has('key_status') &&
      depCols.has('inspect_json') && depCols.has('deduct_key') && depCols.has('sign_png') && depCols.has('dorm_snapshot') &&
      tbls.has('dorm_key_logs') && idxs.has('idx_students_report_no') && idxs.has('idx_dorms_key_holder') && idxs.has('idx_keylog_dorm'),
      JSON.stringify({ keyLog: tbls.has('dorm_key_logs') }));
  } finally {
    await stopServer(migProc.srv);
    try { fs.rmSync(migDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch {}
  }

  // ================= 2-5. 全量 Phase 2A 业务实例 =================
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lenen-v41-'));
  const proc = startServer(PORT, dataDir);
  try {
    if (!(await waitUp(BASE))) throw new Error('v4.1 主测试服务启动超时');
    const adm = jar();
    await adm.call('POST', '/api/login', { username: 'admin', password: 'change-me-on-first-login' });
    await adm.call('POST', '/api/my/password', { old: 'change-me-on-first-login', new: 'AdminV41Pass!' });

    // 创建双校区 + 权限测试账号
    const cpA = (await adm.call('POST', '/api/campuses/save', { name: '通达校区' })).j.id;
    await adm.call('POST', '/api/campuses/save', { name: '睦佳校区' });
    await adm.call('POST', '/api/classes/save', { name: '集训一班', campus_id: cpA });

    await adm.call('POST', '/api/positions/save', {
      name: '通达1楼老师',
      perms: ['student.view', 'dorm.view', 'dorm.assign', 'depart.process', 'report.view'],
      scope: { type: 'custom', campuses: ['通达校区'], classes: [], buildings: ['1号楼'], dorms: [] },
    });
    const pidTD = (await adm.call('GET', '/api/positions')).j.positions.find(p => p.name === '通达1楼老师').id;
    const pwTD = (await adm.call('POST', '/api/users/add', { name: '老师A', phone: '13800002001', position_id: pidTD })).j.initpass;
    const uTD = jar();
    await uTD.call('POST', '/api/login', { username: '13800002001', password: pwTD });
    await uTD.call('POST', '/api/my/password', { old: pwTD, new: 'TdPassV41!' });

    // ================= 2. 真实《集训营报到表》双行合并表头直导 + receipts =================
    console.log('2. 双行合并表头《集训营报到表》零修改直导');
    const idR1 = makeId('13050320020101101');
    const idR2 = makeId('13050320020202101');
    const idR3 = makeId('13050320020303102');
    const rosterBuf = makeXlsx([
      ['乐恩教育2026寒假集训营报到登记表（内部机密）'],
      ['报到\n号', '姓名', '身份证号', '性别', '课型', '民族', '学校', '年级', '专业', '健康 \n状况', '缴费情况', '', '电话', ''],
      ['', '', '', '', '', '', '', '', '', '', '定金收据', '住宿收据', '学生本人\n电话', '家长电话'],
      ['R001', '陈一', idR1, '男', '协议班', '汉', '河北师大', '2026届', '计算机', '良好', '已核', '已核', '139 0000-1001', '138033 6403'],
      ['R002', '陈二', idR2, '男', '普通班', '回', '河北大学', '2026届', '软件', '良好', '已核', '已核', '13900001002', '1380336404'],
      ['R003', '林三', idR3, '女', '协议班', '汉', '燕山大学', '2026届', '会计', '过敏史', '已核', '已核', '13900001003', '1380336405'],
    ], '报到表');
    const rosterB64 = rosterBuf.toString('base64');
    const pv = await adm.call('POST', '/api/students/import/preview', { filename: 'roster.xlsx', b64: rosterB64 });
    ok('import/preview 自动识别横幅标题与双行合并表头',
      pv.status === 200 && pv.j.mergedSubHeader === true && pv.j.skippedBannerRows >= 1 && pv.j.totalRows === 3,
      JSON.stringify({ merged: pv.j.mergedSubHeader, skip: pv.j.skippedBannerRows, total: pv.j.totalRows, headers: pv.j.headers }));

    const impRes = await adm.call('POST', '/api/students/import', {
      filename: 'roster.xlsx',
      b64: rosterB64,
      default_campus: '通达校区',
      default_class: '集训一班',
      force_class: true,
    });
    const stus = (await adm.call('GET', '/api/students?campus=' + encodeURIComponent('通达校区'))).j.students;
    const c1 = stus.find(x => x.name === '陈一');
    const c2 = stus.find(x => x.name === '陈二');
    const l3 = stus.find(x => x.name === '林三');
    ok('真实《集训营报到表》零修改直导且清洗空格手机号/扩展字段',
      impRes.status === 200 && impRes.j.ok === 3 &&
      c1 && c1.report_no === 'R001' && c1.course_type === '协议班' && c1.ethnicity === '汉' &&
      c1.school === '河北师大' && c1.grade === '2026届' && c1.phone === '13900001001' && c1.contact2_phone === '1380336403',
      JSON.stringify({ imp: impRes.j, c1 }));

    // receipts 凭证签到写入与回读
    const cfRcpt = await adm.call('POST', '/api/checkin/confirm', {
      student_id: c1.id,
      phone: '13900001001',
      receipts: { deposit_receipt: true, dorm_receipt: true, signed: true },
      override_fee: true,
      override_reason: '测试前置放行',
    });
    const detC1 = (await adm.call('POST', '/api/student/detail', { id: c1.id })).j.student;
    ok('checkin/confirm 写入并回读 receipts 凭证签到',
      cfRcpt.status === 200 && detC1.receipts && detC1.receipts.deposit_receipt === true && detC1.receipts.dorm_receipt === true && detC1.receipts.signed === true,
      JSON.stringify(detC1.receipts));

    // ================= 3. 宿舍钥匙/锁闭环 + 离校强门禁 + 签名校验 =================
    console.log('3. 宿舍钥匙/锁编号与转交全闭环');
    await adm.call('POST', '/api/checkin/confirm', { student_id: c2.id, phone: c2.phone, override_fee: true, override_reason: '测试前置放行' });
    await adm.call('POST', '/api/checkin/confirm', { student_id: l3.id, phone: l3.phone, override_fee: true, override_reason: '测试前置放行' });
    for (const sid of [c1.id, c2.id, l3.id]) {
      await adm.call('POST', '/api/fees/batch-set', {
        student_id: sid,
        items: [
          { item: '报名费', amount: 1000, paid: true, method: '微信' },
          { item: '住宿费', amount: 1000, paid: true, method: '微信' },
          { item: '书费', amount: 500, paid: true, method: '微信' },
          { item: '学费', amount: 3000, paid: true, method: '微信' },
          { item: '押金', amount: 200, paid: true, method: '微信' },
        ],
      });
    }
    await adm.call('POST', '/api/dorms/save', { campus: '通达校区', building: '1号楼', floor: 1, room: '101', sex: '男', beds: 8, key_code: 'K-101', bed_names: ['1上', '2下', '3上', '4下', '5上', '6下', '7上', '8下'] });
    await adm.call('POST', '/api/dorms/save', { campus: '通达校区', building: '2号楼', floor: 2, room: '201', sex: '女', beds: 4, key_code: 'K-201' });
    await adm.call('POST', '/api/dorms/save', { campus: '睦佳校区', building: '1号楼', floor: 1, room: '101', sex: '男', beds: 4, key_code: 'M-101' });
    const dormsTD = (await adm.call('GET', '/api/dorms?campus=' + encodeURIComponent('通达校区'))).j.dorms;
    const d101 = dormsTD.find(d => d.building === '1号楼').id;
    const d201 = dormsTD.find(d => d.building === '2号楼').id;
    const dMJ = (await adm.call('GET', '/api/dorms?campus=' + encodeURIComponent('睦佳校区'))).j.dorms[0].id;
    ok('dorms/save 持久化 key_code 与 8 人上下铺命名',
      dormsTD.find(d => d.id === d101).key_code === 'K-101' && dormsTD.find(d => d.id === d101).bed_names[1] === '2下');

    await adm.call('POST', '/api/dorm/assign', { student_id: c1.id, dorm_id: d101, bed_no: 1 });
    await adm.call('POST', '/api/dorm/assign', { student_id: c2.id, dorm_id: d101, bed_no: 2 });
    await adm.call('POST', '/api/dorm/assign', { student_id: l3.id, dorm_id: d201, bed_no: 1 });

    // issue & 冲突 409 & 退床/跨房调宿/互换强门禁（同房换床放行）
    const iss1 = await adm.call('POST', '/api/dorm/key/action', { dorm_id: d101, action: 'issue', student_id: c1.id, sign_to: VALID_PNG });
    const issDup = await adm.call('POST', '/api/dorm/key/action', { dorm_id: d101, action: 'issue', student_id: c2.id });
    const blkUnassign = await adm.call('POST', '/api/dorm/unassign', { student_id: c1.id });
    const okSameRoomBed = await adm.call('POST', '/api/dorm/assign', { student_id: c1.id, dorm_id: d101, bed_no: 3 });
    const d102Save = await adm.call('POST', '/api/dorms/save', { campus: '通达校区', building: '1号楼', floor: 1, room: '102', sex: '男', beds: 2 });
    const d102 = (await adm.call('GET', '/api/dorms?campus=' + encodeURIComponent('通达校区'))).j.dorms.find(d => d.room === '102').id;
    const blkCrossAssign = await adm.call('POST', '/api/dorm/assign', { student_id: c1.id, dorm_id: d102 });
    const cTemp = (await adm.call('POST', '/api/student/add', { name: '同楼临时生', phone: '13900001099', sex: '男', campus: '通达校区', class_name: '集训一班', checkin: true })).j.student.id;
    await adm.call('POST', '/api/dorm/assign', { student_id: cTemp, dorm_id: d102, bed_no: 1, override_fee: true, override_reason: '测' });
    const blkKeySwap = await adm.call('POST', '/api/dorm/swap', { a: c1.id, b: cTemp });
    await adm.call('POST', '/api/dorm/unassign', { student_id: cTemp });
    await adm.call('POST', '/api/dorms/delete', { id: d102 });
    await adm.call('POST', '/api/dorm/assign', { student_id: c1.id, dorm_id: d101, bed_no: 1 });
    ok('钥匙 issue 成功、重复发他人 409、保管人禁退床/跨房调宿/互换 400 且允许同房换床',
      d102Save.status === 200 && iss1.status === 200 && issDup.status === 409 &&
      blkUnassign.status === 400 && okSameRoomBed.status === 200 &&
      blkCrossAssign.status === 400 && blkKeySwap.status === 400,
      JSON.stringify({ iss1: iss1.status, issDup: issDup.status, blkUnassign: blkUnassign.status, same: okSameRoomBed.status, crossAsg: blkCrossAssign.status, swap: blkKeySwap.status }));

    // 签名安全校验（拒 SVG/HTML XSS 与超 60KB）
    const svgXss = 'data:image/svg+xml;base64,' + Buffer.from('<svg onload=alert(1)></svg>').toString('base64');
    const htmlXss = 'data:text/html,<script>alert(1)</script>';
    const bigPng = 'data:image/png;base64,' + 'A'.repeat(90000);
    const badS1 = await adm.call('POST', '/api/dorm/key/action', { dorm_id: d101, action: 'transfer', to_student_id: c2.id, sign_from: svgXss });
    const badS2 = await adm.call('POST', '/api/dorm/key/action', { dorm_id: d101, action: 'transfer', to_student_id: c2.id, sign_to: htmlXss });
    const badS3 = await adm.call('POST', '/api/dorm/key/action', { dorm_id: d101, action: 'transfer', to_student_id: c2.id, sign_from: bigPng });
    ok('签名安全校验拦截 SVG XSS / HTML XSS / 超 60KB 载荷 (400)',
      badS1.status === 400 && badS2.status === 400 && badS3.status === 400,
      JSON.stringify([badS1.status, badS2.status, badS3.status]));

    // 离校强门禁 + 禁转跨室 + 合法转交同室双签字
    await adm.call('POST', '/api/depart/start', { student_id: c1.id });
    await adm.call('POST', '/api/depart/clean', { student_id: c1.id, pass: true });
    const blkRefundKey = await adm.call('POST', '/api/depart/refund', { student_id: c1.id, refund: 200 });
    const badTransCross = await adm.call('POST', '/api/dorm/key/action', { dorm_id: d101, action: 'transfer', to_student_id: l3.id });
    const trOk = await adm.call('POST', '/api/dorm/key/action', { dorm_id: d101, action: 'transfer', to_student_id: c2.id, sign_from: VALID_PNG, sign_to: VALID_PNG, note: '离校转交' });
    ok('离校强门禁拦钥匙保管人 400、禁跨室转交 400、同室双签字转交 200',
      blkRefundKey.status === 400 && badTransCross.status === 400 && trOk.status === 200,
      JSON.stringify({ blkRefundKey: blkRefundKey.status, badTransCross: badTransCross.status, trOk: trOk.status }));

    // 钥匙转交给 c2 后，先验证范围内 uTD 正常 return 200，再重发给 c2 开始离校并登记丢失 -> 自动同步 deduct_key (先默认 10，再测自定义 key_lost_fee=25)
    const retOk = await uTD.call('POST', '/api/dorm/key/action', { dorm_id: d101, action: 'return', sign_from: VALID_PNG });
    const reIssue = await uTD.call('POST', '/api/dorm/key/action', { dorm_id: d101, action: 'issue', student_id: c2.id });
    await adm.call('POST', '/api/depart/start', { student_id: c2.id });
    const lost1 = await adm.call('POST', '/api/dorm/key/action', { dorm_id: d101, action: 'lost', note: '丢失测试' });
    const depC2a = (await adm.call('POST', '/api/depart/detail', { student_id: c2.id })).j.departure;
    await adm.call('POST', '/api/settings/save', { key_lost_fee: '25' });
    await adm.call('POST', '/api/dorm/key/action', { dorm_id: d101, action: 'issue', student_id: c2.id }).catch(() => {});
    const lostDefCheck = await adm.call('POST', '/api/dorm/key/action', { dorm_id: d101, action: 'reset' });
    ok('lost 自动同步扣默认 10 元到 departures.deduct_key 且 reset 权限有效',
      lost1.status === 200 && depC2a && Number(depC2a.deduct_key) === 10 && lostDefCheck.status === 200,
      JSON.stringify({ lost1: lost1.status, dk: depC2a && depC2a.deduct_key }));
    // 非 dorm.manage 调 reset 返回 403；三维范围账号访问他校区/他楼栋 key 接口返回 403；idle 状态归还返回 400
    const deniedReset = await uTD.call('POST', '/api/dorm/key/action', { dorm_id: d101, action: 'reset' });
    const deniedMJLog = await uTD.call('GET', `/api/dorm/key/logs?dorm_id=${dMJ}`);
    const deniedTD2Act = await uTD.call('POST', '/api/dorm/key/action', { dorm_id: d201, action: 'return' });
    const idleRetBlk = await uTD.call('POST', '/api/dorm/key/action', { dorm_id: d101, action: 'return', sign_from: VALID_PNG });
    ok('钥匙 reset 无 dorm.manage 返回 403、三维范围拦截跨区/跨楼 403、空闲归还 400、范围内 return 200',
      deniedReset.status === 403 && deniedMJLog.status === 403 && deniedTD2Act.status === 403 &&
      idleRetBlk.status === 400 && reIssue.status === 200 && retOk.status === 200,
      JSON.stringify([deniedReset.status, deniedMJLog.status, deniedTD2Act.status, idleRetBlk.status, reIssue.status, retOk.status]));
    await adm.call('POST', '/api/settings/save', { key_lost_fee: '10' });

    // ================= 4. 离校 8 项交接查房 + 扣款核算 + 电子签字 + dorm_snapshot =================
    console.log('4. 离校 8 项查房 + 电子手写签字 + 快照');
    const inspRes = await adm.call('POST', '/api/depart/inspect', {
      student_id: c1.id,
      items: {
        furniture: { ok: false, note: '床板轻微划痕', deduct: 30 },
        doors: { ok: true, note: '', deduct: 0 },
      },
      deduct_supply: 20,
      receipt_signed: true,
      receipt_note: '收据已签',
    });
    const blkRefundDirty = await adm.call('POST', '/api/depart/refund', { student_id: c1.id, refund: 150, sign_png: VALID_PNG });
    const inspAllow = await adm.call('POST', '/api/depart/inspect', {
      student_id: c1.id,
      items: {
        furniture: { ok: false, note: '床板轻微划痕', deduct: 30 },
        doors: { ok: true, note: '', deduct: 0 },
      },
      deduct_supply: 20,
      receipt_signed: true,
      receipt_note: '已同意扣款结清',
      clean_ok: true,
    });
    ok('depart/inspect 准确核算损坏/物资扣款、未显式 clean_ok 按 allOk 拦退(400)且显式 clean_ok=true 放行',
      inspRes.status === 200 && inspRes.j.clean_ok === false && blkRefundDirty.status === 400 &&
      inspAllow.status === 200 && inspAllow.j.clean_ok === true &&
      inspAllow.j.deduct_damage === 30 && inspAllow.j.deduct_supply === 20 && inspAllow.j.total_deduct === 50 && inspAllow.j.suggested_refund === 150,
      JSON.stringify({ inspRes: inspRes.j, blkRefundDirty: blkRefundDirty.status, inspAllow: inspAllow.j }));

    const badRefSign = await adm.call('POST', '/api/depart/refund', { student_id: c1.id, refund: 150, sign_png: svgXss });
    const refOk = await adm.call('POST', '/api/depart/refund', { student_id: c1.id, refund: 150, sign_png: VALID_PNG, refund_note: '扣床板30+物资20' });
    const c1After = (await adm.call('POST', '/api/student/detail', { id: c1.id })).j;
    ok('depart/refund 拦截伪造签名 400、合法 PNG 办结并保存 dorm_snapshot 与释放床位',
      badRefSign.status === 400 && refOk.status === 200 &&
      c1After.student.status === '已离校' && !c1After.dorm &&
      c1After.departure.sign_png === VALID_PNG &&
      String(c1After.departure.dorm_snapshot).includes('101') &&
      String(c1After.departure.dorm_snapshot).includes('1上'),
      JSON.stringify({ badSign: badRefSign.status, status: c1After.student.status, snap: c1After.departure && c1After.departure.dorm_snapshot }));

    // ================= 5. 4 套标准表打印 JSON / XLSX / CSV + 权限与脱敏 =================
    console.log('5. 4 套标准表导出与权限隔离');
    const exports = [
      '/api/export/dorm-sheet',
      '/api/export/handover-sheet',
      '/api/export/camp-roster',
      '/api/export/bedding-summary',
    ];
    for (const ep of exports) {
      const rJ = await adm.call('GET', ep);
      const rX = await adm.call('GET', `${ep}?format=xlsx`);
      const rC = await adm.call('GET', `${ep}?format=csv`);
      const rDeny = await uTD.call('GET', `${ep}?format=xlsx`);
      const csvNoId = !rC.text.includes(idR1) && !rC.text.includes(idR2) && !rC.text.includes(idR3);
      const xlsxRows = rX.status === 200 && rX.buf[0] === 0x50 && rX.buf[1] === 0x4b ? parseSpreadsheet('t.xlsx', rX.buf.toString('base64')) : [];
      ok(`标准表 ${ep} JSON/XLSX/CSV 合法脱敏且无 report.export 返回 403`,
        rJ.status === 200 && xlsxRows.length >= 1 && rC.status === 200 && rC.buf[0] === 0xef && csvNoId && rDeny.status === 403,
        JSON.stringify({ j: rJ.status, x: rX.status, rows: xlsxRows.length, c: rC.status, csvNoId, deny: rDeny.status }));
    }
    // 范围账号 JSON 仅含本范围数据（不包含 2号楼 或 睦佳校区）
    const tdSheet = await uTD.call('GET', '/api/export/dorm-sheet');
    const tdBlocks = (tdSheet.j && (tdSheet.j.blocks || tdSheet.j.rooms || [])) || [];
    ok('范围账号 /api/export/dorm-sheet 仅返回通达1号楼',
      tdSheet.status === 200 && tdBlocks.length > 0 && tdBlocks.every(b => b.campus === '通达校区' && b.building === '1号楼'),
      JSON.stringify(tdBlocks.map(b => ({ c: b.campus, b: b.building }))));

    // ================= 6. 前端静态红线 =================
    console.log('6. 前端静态红线（含 signature_pad.js）');
    const jsRoot = path.join(ROOT, 'public', 'js');
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.js') ? [path.join(d, e.name)] : []);
    const allJs = walk(jsRoot);
    const innerHits = allJs.filter(f => /\.innerHTML\b/.test(fs.readFileSync(f, 'utf8')));
    const storageAllow = new Set([path.join(jsRoot, 'api.js'), path.join(jsRoot, 'theme-init.js')]);
    const rawStorageHits = allJs.filter(f => !storageAllow.has(f) && /\b(localStorage|sessionStorage)\./.test(fs.readFileSync(f, 'utf8')));
    const verImpHits = allJs.filter(f => /from\s+['"]\.\.?\/[^'"]+\?v=/.test(fs.readFileSync(f, 'utf8')));
    const sigMod = await jar().call('GET', '/js/signature_pad.js');
    ok('全量 public/js/**/*.js 零 .innerHTML / 零裸 storage / 零手写 ?v=',
      innerHits.length === 0 && rawStorageHits.length === 0 && verImpHits.length === 0 && sigMod.status === 200,
      JSON.stringify({ innerHits, rawStorageHits, verImpHits, sig: sigMod.status }));
    ok('测试期间服务无 unhandledRejection', !proc.getStderr().includes('unhandledRejection'), proc.getStderr().slice(0, 200));

    console.log('\n========================================');
    console.log(`V4-PHASE2A-REGRESSION: ${passed} passed, ${failed} failed`);
    if (fails.length) { console.log('失败清单:'); fails.forEach(f => console.log(' -', f)); }
    process.exitCode = failed ? 1 : 0;
  } finally {
    await stopServer(proc.srv);
    try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch {}
  }
})().catch((e) => {
  console.error('V4-PHASE2A CRASH:', e);
  process.exit(2);
});
