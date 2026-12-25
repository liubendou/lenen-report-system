'use strict';
/* 乐恩办公系统 v4.2.0 (Phase 2B) 专项回归测试：
   1. DB v17 → v18 无损迁移（老数据零丢失、校长31项权限、老岗位平滑补权）
   2. 教室 CRUD、缩容/删除占位保护、画笔编排（过道/禁用/区域/row_lr/row_snake重编座号）
   3. 影院式选座、原子互换、按报名先后3级排序自动排座（dry_run + zone/school过滤）、离校自动释座、camp-roster填充
   4. 零依赖短信网关安全与闭环（仅校长配置、SSRF拦截、零密钥泄露、preview、copy、Mock Webhook Bearer+HMAC、429冷却）
   5. 三维范围越权拦截 + 前端静态红线（含 classrooms.js）
   运行：node test/v4-phase2b-regression.js   （自起自停临时实例） */
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const crypto = require('node:crypto');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { hashPasswordSync } = require('../lib/auth');
const { parseSpreadsheet } = require('../lib/xlsxmini');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.LENEN_V42_PORT) || 8816;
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
    env: { ...process.env, LENEN_PORT: String(port), LENEN_DATA: dataDir, LENEN_ALLOW_LOCAL_WEBHOOK: '1' },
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
  // ================= 1. DB v17 -> v18 无损迁移 =================
  console.log('1. DB v17 -> v18 无损迁移');
  const migDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lenen-v42mig-'));
  const migDbPath = path.join(migDir, 'lenen.db');
  const mdb = new DatabaseSync(migDbPath);
  const oldPw = hashPasswordSync('OldV17Pass!');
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
    PRAGMA user_version = 17;
  `);
  mdb.prepare('INSERT INTO positions(id,name,perms,scope,system,created_at) VALUES(?,?,?,?,?,?)')
    .run(1, '校长', '[]', JSON.stringify({ type: 'all' }), 1, '2026-12-01T00:00:00Z');
  mdb.prepare('INSERT INTO positions(id,name,perms,scope,system,created_at) VALUES(?,?,?,?,?,?)')
    .run(2, '老教务岗', JSON.stringify(['student.view', 'student.edit', 'dorm.manage', 'dorm.assign']), JSON.stringify({ type: 'all' }), 0, '2026-12-01T00:00:00Z');
  mdb.prepare('INSERT INTO users(id,username,name,phone,pass,position_id,status,must_change,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(1, 'admin', '校长', '', oldPw, 1, 'active', 0, '2026-12-01T00:00:00Z');
  mdb.prepare('INSERT INTO students(id,idcard,name,sex,phone,campus,class_name,status,created_at,created_by) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(25, makeId('13050320000101401'), '老生V17', '女', '13800008888', '主校区', '旧班', '在训', '2026-12-01T00:00:00Z', 'admin');
  mdb.close();

  const migProc = startServer(PORT + 1, migDir);
  const migBase = `http://127.0.0.1:${PORT + 1}`;
  try {
    if (!(await waitUp(migBase))) throw new Error('v17->v18 迁移服务启动超时');
    const migAdm = jar(migBase);
    const lres = await migAdm.call('POST', '/api/login', { username: 'admin', password: 'OldV17Pass!' });
    const cdb = new DatabaseSync(migDbPath, { readOnly: true });
    const uv = cdb.prepare('PRAGMA user_version').get().user_version;
    const s25 = cdb.prepare('SELECT id, name FROM students WHERE id=25').get();
    const tbls = new Set(cdb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
    const oldPos = JSON.parse(cdb.prepare('SELECT perms FROM positions WHERE id=2').get().perms);
    cdb.close();
    ok('v17->v18+ schema user_version >= 18、老数据零丢失、新表全在位',
      uv >= 18 && s25 && s25.name === '老生V17' &&
      ['classrooms', 'classroom_seats', 'seat_assign', 'sms_logs'].every(t => tbls.has(t)),
      JSON.stringify({ uv, s25 }));
    ok('v17->v18+ 校长自动同步全量 42 项权限且老岗位平滑补权',
      lres.status === 200 && lres.j.user.perms.length === 42 &&
      ['classroom.view', 'classroom.manage', 'classroom.assign', 'sms.send'].every(p => oldPos.includes(p)),
      JSON.stringify({ admLen: lres.j && lres.j.user && lres.j.user.perms.length, oldPos }));
  } finally {
    await stopServer(migProc.srv);
    try { fs.rmSync(migDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch {}
  }

  // 启动临时 Mock Webhook 服务用于真实端到端测试
  const mockReqs = [];
  const mockSrv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => { raw += d.toString(); });
    req.on('end', () => {
      mockReqs.push({ method: req.method, headers: req.headers, raw, body: (() => { try { return JSON.parse(raw); } catch { return null; } })() });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, id: 'mock-msg-001' }));
    });
  });
  await new Promise(resolve => mockSrv.listen(0, '127.0.0.1', resolve));
  const mockPort = mockSrv.address().port;
  const mockUrl = `http://127.0.0.1:${mockPort}/hook`;

  // ================= 2-5. 主服务实例 =================
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lenen-v42-'));
  const proc = startServer(PORT, dataDir);
  try {
    if (!(await waitUp(BASE))) throw new Error('v4.2 主测试服务启动超时');
    const adm = jar();
    await adm.call('POST', '/api/login', { username: 'admin', password: 'change-me-on-first-login' });
    await adm.call('POST', '/api/my/password', { old: 'change-me-on-first-login', new: 'AdminV42Pass!' });

    const cpTD = (await adm.call('POST', '/api/campuses/save', { name: '通达校区' })).j.id;
    const cpMJ = (await adm.call('POST', '/api/campuses/save', { name: '睦佳校区' })).j.id;
    const cl1 = (await adm.call('POST', '/api/classes/save', { name: '集训一班', campus_id: cpTD })).j.id;
    await adm.call('POST', '/api/classes/save', { name: '睦佳一班', campus_id: cpMJ });

    // 受限范围账号（仅限通达校区）
    await adm.call('POST', '/api/positions/save', {
      name: '通达教务',
      perms: ['student.view', 'classroom.view', 'classroom.manage', 'classroom.assign', 'sms.send'],
      scope: { type: 'custom', campuses: ['通达校区'], classes: [], buildings: [], dorms: [] },
    });
    const pidTD = (await adm.call('GET', '/api/positions')).j.positions.find(p => p.name === '通达教务').id;
    const pwTD = (await adm.call('POST', '/api/users/add', { name: '通达老师', phone: '13800003001', position_id: pidTD })).j.initpass;
    const uTD = jar();
    await uTD.call('POST', '/api/login', { username: '13800003001', password: pwTD });
    await uTD.call('POST', '/api/my/password', { old: pwTD, new: 'TdPassV42!' });

    // ================= 2. 教室 CRUD、画笔编排与缩容/占位保护 =================
    console.log('2. 教室 CRUD 与画笔编排');
    const crSave = await adm.call('POST', '/api/classrooms/save', {
      campus: '通达校区', name: '101大教室', location: '教学楼1层', rows: 2, cols: 3, class_id: cl1,
    });
    const crMJ = await adm.call('POST', '/api/classrooms/save', {
      campus: '睦佳校区', name: '201教室', location: '教学楼2层', rows: 2, cols: 2,
    });
    const crId = crSave.j && crSave.j.id;
    const crMJId = crMJ.j && crMJ.j.id;
    const lay0 = (await adm.call('GET', `/api/classroom/layout?classroom_id=${crId}`)).j;
    ok('建教室自动生成 rows×cols 座位与编号',
      crSave.status === 200 && crId > 0 && lay0.seats.length === 6 && lay0.classroom.capacity === 6,
      JSON.stringify({ st: crSave.status, len: lay0.seats && lay0.seats.length }));

    // 设为过道 (r=1,c=2) + 禁用柱子 (r=2,c=3) + 分区 + 蛇形重编
    const bu1 = await adm.call('POST', '/api/classroom/seats/batch-update', {
      classroom_id: crId,
      zones: [{ key: 'vip', name: '前排VIP', color: '#0f766e' }],
      updates: [
        { r: 1, c: 2, status: 'aisle' },
        { r: 2, c: 3, status: 'disabled', note: '承重柱' },
        { r: 1, c: 1, status: 'seat', zone: 'vip' },
        { r: 1, c: 3, status: 'seat', zone: 'vip' },
      ],
      auto_renumber: true,
      renumber_mode: 'row_snake',
    });
    const lay1 = (await adm.call('GET', `/api/classroom/layout?classroom_id=${crId}`)).j;
    const s11 = lay1.seats.find(x => x.r === 1 && x.c === 1);
    const s12 = lay1.seats.find(x => x.r === 1 && x.c === 2);
    const s13 = lay1.seats.find(x => x.r === 1 && x.c === 3);
    const s22 = lay1.seats.find(x => x.r === 2 && x.c === 2);
    const s21 = lay1.seats.find(x => x.r === 2 && x.c === 1);
    const s23 = lay1.seats.find(x => x.r === 2 && x.c === 3);
    ok('画笔编排过道/禁用/分区 + 蛇形自动重编（过道无号且 capacity=4）',
      bu1.status === 200 && bu1.j.capacity === 4 &&
      s11.seat_no === '1' && s12.status === 'aisle' && !s12.seat_no &&
      s13.seat_no === '2' && s22.seat_no === '3' && s21.seat_no === '4' &&
      s23.status === 'disabled' && !s23.seat_no,
      JSON.stringify({ cap: bu1.j.capacity, nos: lay1.seats.map(x => `${x.r},${x.c}:${x.status}:${x.seat_no}`) }));

    // ================= 3. 选座 / 互换 / 报名3级排序自动排座 / 退宿释座 =================
    console.log('3. 选座/互换/报名顺序自动排座/联动');
    // 准备 4 名学生测试 3 级排序：sA(有signup_at较晚) sB(有signup_at最早) sC(无signup_at但已缴齐) sD(无signup_at未缴齐)
    const sB = (await adm.call('POST', '/api/student/add', { name: '早报名B', phone: '13922220002', sex: '男', campus: '通达校区', class_name: '集训一班', school: '师大', signup_at: '2026-12-01T08:00:00Z', checkin: true })).j.student.id;
    const sA = (await adm.call('POST', '/api/student/add', { name: '晚报名A', phone: '13922220001', sex: '男', campus: '通达校区', class_name: '集训一班', school: '师大', signup_at: '2026-12-05T08:00:00Z', checkin: true })).j.student.id;
    const sC = (await adm.call('POST', '/api/student/add', { name: '先缴齐C', phone: '13922220003', sex: '男', campus: '通达校区', class_name: '集训一班', school: '河大', signup_at: '', checkin: true })).j.student.id;
    const sD = (await adm.call('POST', '/api/student/add', { name: '纯建档D', phone: '13922220004', sex: '男', campus: '通达校区', class_name: '集训一班', school: '河大', signup_at: '', checkin: true })).j.student.id;
    const sMJ = (await adm.call('POST', '/api/student/add', { name: '睦佳生', phone: '13922220009', sex: '男', campus: '睦佳校区', class_name: '睦佳一班', checkin: true })).j.student.id;

    // 显式清空 sC 与 sD 的 signup_at（防 backend 建档默认回填 created_at）验证第 2/3 级优先级
    const dbFix = new DatabaseSync(path.join(dataDir, 'lenen.db'));
    dbFix.prepare("UPDATE students SET signup_at='' WHERE id IN (?,?)").run(sC, sD);
    dbFix.close();
    for (const sid of [sB, sA, sC]) {
      await adm.call('POST', '/api/fees/batch-set', {
        student_id: sid,
        items: [
          { item: '报名费', amount: 100, paid: true, method: '微信' },
          { item: '住宿费', amount: 100, paid: true, method: '微信' },
          { item: '书费', amount: 100, paid: true, method: '微信' },
          { item: '学费', amount: 100, paid: true, method: '微信' },
          { item: '押金', amount: 200, paid: true, method: '微信' },
        ],
      });
    }

    // dry_run 验证 3 级排序：sB → sA → sC → sD
    const dryAuto = await adm.call('POST', '/api/classroom/auto-seat', { classroom_id: crId, dry_run: true });
    const dryIds = (dryAuto.j.details || []).map(x => x.student_id || x.id);
    const layAfterDry = (await adm.call('GET', `/api/classroom/layout?classroom_id=${crId}`)).j;
    ok('auto-seat dry_run 不写库且严格按 3 级优先级（早报名B→晚报名A→先缴齐C→纯建档D）',
      dryAuto.status === 200 && JSON.stringify(dryIds) === JSON.stringify([sB, sA, sC, sD]) &&
      layAfterDry.seats.every(s => !s.occupant),
      JSON.stringify({ dryIds, expected: [sB, sA, sC, sD], res: dryAuto.j }));

    // 按区域 vip + 学校 师大 筛选排座
    const zoneAuto = await adm.call('POST', '/api/classroom/auto-seat', { classroom_id: crId, zone: 'vip', school: '师大', dry_run: false });
    const dB = (await adm.call('POST', '/api/student/detail', { id: sB })).j.seat;
    const dA = (await adm.call('POST', '/api/student/detail', { id: sA })).j.seat;
    ok('auto-seat 支持 zone+school 过滤并真实落座',
      zoneAuto.status === 200 && dB && dB.seat_no === '1' && dA && dA.seat_no === '2',
      JSON.stringify({ zoneAuto: zoneAuto.j, dB, dA }));

    // 冲突 409 / 跨校区 400 / 在座缩容 400 / 在座删教室 400 / 在座改过道 400 / 在座换校区 400
    const dupSeat = await adm.call('POST', '/api/seat/assign', { student_id: sC, classroom_id: crId, seat_id: s11.id });
    const crossSeat = await adm.call('POST', '/api/seat/assign', { student_id: sMJ, classroom_id: crId, seat_id: s22.id });
    const shrinkBlk = await adm.call('POST', '/api/classrooms/save', { id: crId, campus: '通达校区', name: '101大教室', rows: 1, cols: 1 });
    const delCrBlk = await adm.call('POST', '/api/classrooms/delete', { id: crId });
    const aisleBlk = await adm.call('POST', '/api/classroom/seats/batch-update', { classroom_id: crId, updates: [{ seat_id: s11.id, status: 'aisle' }] });
    const moveCpBlk = await adm.call('POST', '/api/student/edit', { id: sB, campus: '睦佳校区' });
    ok('重占 409 / 跨校 400 / 缩容 400 / 删在座教室 400 / 在座改过道 400 / 在座改校区 400',
      dupSeat.status === 409 && crossSeat.status === 400 && shrinkBlk.status === 400 &&
      delCrBlk.status === 400 && aisleBlk.status === 400 && moveCpBlk.status === 400,
      JSON.stringify([dupSeat.status, crossSeat.status, shrinkBlk.status, delCrBlk.status, aisleBlk.status, moveCpBlk.status]));

    // 原子互换 + 同生移座 + 取消座位 + 离校自动释座 + camp-roster 填充真实座位号
    const sw = await adm.call('POST', '/api/seat/swap', { a_student_id: sB, b_student_id: sA });
    const dB2 = (await adm.call('POST', '/api/student/detail', { id: sB })).j.seat;
    const dA2 = (await adm.call('POST', '/api/student/detail', { id: sA })).j.seat;
    ok('seat/swap 原子互换不撞部分唯一索引', sw.status === 200 && dB2.seat_no === '2' && dA2.seat_no === '1', JSON.stringify({ sw: sw.j, dB2, dA2 }));

    const mv = await adm.call('POST', '/api/seat/assign', { student_id: sC, classroom_id: crId, seat_id: s22.id });
    const rosterJson = await adm.call('GET', '/api/export/camp-roster');
    const rowBJson = ((rosterJson.j && rosterJson.j.rows) || []).find(r => r.id === sB);
    ok('camp-roster JSON 导出自动填充真实教室与座位号',
      mv.status === 200 && rowBJson && rowBJson.classroom_name === '101大教室' && String(rowBJson.seat_no) === '2',
      JSON.stringify(rowBJson));

    const rosterXlsx = await adm.call('GET', '/api/export/camp-roster?format=xlsx');
    const xlsxRows = rosterXlsx.status === 200 && rosterXlsx.buf[0] === 0x50 && rosterXlsx.buf[1] === 0x4b
      ? parseSpreadsheet('camp-roster.xlsx', rosterXlsx.buf.toString('base64')) : [];
    const xHdr = xlsxRows[0] || [];
    const seatCol = xHdr.indexOf('座位号');
    const roomCol = xHdr.indexOf('教室');
    const nameCol = xHdr.indexOf('姓名');
    const xRowB = xlsxRows.slice(1).find(r => r[nameCol] === '早报名B');
    ok('camp-roster XLSX 导出表头含座位号(第2列)与教室，且在座行带出真实值',
      rosterXlsx.status === 200 && seatCol === 1 && roomCol >= 0 &&
      xRowB && String(xRowB[seatCol]) === '2' && xRowB[roomCol] === '101大教室',
      JSON.stringify({ st: rosterXlsx.status, seatCol, roomCol, nameCol, xRowB }));

    // 先给 sB 分配通达宿舍进入「在训」，再走完整离校退押金验证自动释放教室座位
    await adm.call('POST', '/api/dorms/save', { campus: '通达校区', building: '测试宿', floor: 1, room: '101', sex: '男', beds: 2 });
    const dTestId = (await adm.call('GET', '/api/dorms?campus=' + encodeURIComponent('通达校区'))).j.dorms[0].id;
    await adm.call('POST', '/api/dorm/assign', { student_id: sB, dorm_id: dTestId });
    await adm.call('POST', '/api/depart/start', { student_id: sB });
    await adm.call('POST', '/api/depart/clean', { student_id: sB, pass: true });
    const refB = await adm.call('POST', '/api/depart/refund', { student_id: sB, refund: 200 });
    const dBAfterOff = (await adm.call('POST', '/api/student/detail', { id: sB })).j.seat;
    const unsA = await adm.call('POST', '/api/seat/unassign', { student_id: sA });
    ok('depart/refund 自动释放教室座位且 seat/unassign 成功',
      refB.status === 200 && !dBAfterOff && unsA.status === 200,
      JSON.stringify({ refB: refB.j, seat: dBAfterOff, unsA: unsA.status }));

    // ================= 4. 零依赖短信网关安全与功能闭环 =================
    console.log('4. 零依赖短信网关安全与闭环');
    const denyCfgGet = await uTD.call('GET', '/api/sms/config');
    const denyCfgPost = await uTD.call('POST', '/api/sms/config', { sms_provider: 'webhook', sms_webhook_url: mockUrl });
    const ssrf1 = await adm.call('POST', '/api/sms/config', { sms_provider: 'webhook', sms_webhook_url: 'file:///etc/passwd' });
    const ssrf2 = await adm.call('POST', '/api/sms/config', { sms_provider: 'webhook', sms_webhook_url: 'ftp://evil.example.com/x' });
    const ssrfMeta = await adm.call('POST', '/api/sms/config', { sms_provider: 'webhook', sms_webhook_url: 'https://169.254.169.254/latest' });
    const ssrfPriv = await adm.call('POST', '/api/sms/config', { sms_provider: 'webhook', sms_webhook_url: 'https://10.0.0.1/hook' });
    ok('非校长读写 sms/config 返回 403 且 SSRF 非法协议/云元数据/私网地址返回 400',
      denyCfgGet.status === 403 && denyCfgPost.status === 403 &&
      ssrf1.status === 400 && ssrf2.status === 400 &&
      ssrfMeta.status === 400 && ssrfPriv.status === 400,
      JSON.stringify([denyCfgGet.status, denyCfgPost.status, ssrf1.status, ssrf2.status, ssrfMeta.status, ssrfPriv.status]));

    const SECRET_AK = 'LTAI_TOP_SECRET_ID_12345';
    const SECRET_SK = 'SUPER_SECRET_KEY_VALUE_999';
    const SECRET_TK = 'WEBHOOK_HMAC_TOKEN_777';
    const cfgSave = await adm.call('POST', '/api/sms/config', {
      sms_provider: 'webhook',
      sms_webhook_url: mockUrl,
      sms_access_key_id: SECRET_AK,
      sms_access_key_secret: SECRET_SK,
      sms_webhook_token: SECRET_TK,
      sms_message_tpl: '【{org}】{name}同学你好，班级：{class}，教室：{classroom} {seat}号座，宿舍：{dorm}',
    });
    const meRaw = (await adm.call('GET', '/api/me')).text;
    const setRaw = (await adm.call('GET', '/api/settings')).text;
    const cfgGet = await adm.call('GET', '/api/sms/config');
    const audRaw = (await adm.call('GET', '/api/audit?limit=100')).text;
    const leaked = [meRaw, setRaw, cfgGet.text, audRaw].some(t => t.includes(SECRET_AK) || t.includes(SECRET_SK) || t.includes(SECRET_TK));
    ok('短信密钥零泄露（/api/me, /api/settings, /api/sms/config, audit 均无明文）且脱敏字段完整',
      cfgSave.status === 200 && !leaked && cfgGet.j.has_secret === true && cfgGet.j.has_webhook_token === true &&
      String(cfgGet.j.access_key_id_mask || '').includes('****'),
      JSON.stringify({ leaked, cfg: cfgGet.j }));

    // preview + copy + Mock Webhook send + HMAC 校验 + 60s 冷却 429
    const pvSms = await adm.call('POST', '/api/sms/preview', { student_id: sC });
    ok('sms/preview 准确渲染班级/教室/座位号',
      pvSms.status === 200 && pvSms.j.configured === true &&
      pvSms.j.content.includes('先缴齐C') && pvSms.j.content.includes('集训一班') &&
      pvSms.j.content.includes('101大教室') && pvSms.j.content.includes('3号座'),
      JSON.stringify(pvSms.j));

    const cpSms = await adm.call('POST', '/api/sms/send', { student_id: sC, mode: 'copy' });
    const send1 = await adm.call('POST', '/api/sms/send', { student_id: sC, mode: 'send' });
    const send2 = await adm.call('POST', '/api/sms/send', { student_id: sC, mode: 'send' });
    const lastHook = mockReqs[mockReqs.length - 1];
    const expectedHmac = lastHook ? crypto.createHmac('sha256', SECRET_TK).update(lastHook.raw, 'utf8').digest('hex') : '';
    const smsLogs = (await adm.call('GET', `/api/sms/logs?student_id=${sC}`)).j.rows || (await adm.call('GET', `/api/sms/logs?student_id=${sC}`)).j.logs || [];
    ok('sms/send copy 留痕、Mock Webhook 收到 Bearer+合法 HMAC 签名且 60s 内重发触发 429',
      cpSms.status === 200 && cpSms.j.status === 'copied' &&
      send1.status === 200 && send2.status === 429 &&
      lastHook && lastHook.headers.authorization === `Bearer ${SECRET_TK}` &&
      lastHook.headers['x-lenen-signature'] === expectedHmac &&
      smsLogs.some(l => l.status === 'copied') && smsLogs.some(l => l.status === 'sent'),
      JSON.stringify({ cp: cpSms.status, s1: send1.status, s2: send2.status, auth: lastHook && lastHook.headers.authorization, sigMatch: lastHook && lastHook.headers['x-lenen-signature'] === expectedHmac, logStatuses: smsLogs.map(l => l.status) }));

    const badLogs = await adm.call('GET', '/api/sms/logs?student_id=abc');
    ok('GET /api/sms/logs?student_id=abc 非法参数返回 400', badLogs.status === 400, JSON.stringify({ st: badLogs.status, j: badLogs.j }));

    const clrSec = await adm.call('POST', '/api/sms/config', { clear_secret: true });
    const cfgAfterSec = (await adm.call('GET', '/api/sms/config')).j;
    const clrTok = await adm.call('POST', '/api/sms/config', { clear_webhook_token: true });
    const cfgAfterTok = (await adm.call('GET', '/api/sms/config')).j;
    ok('clear_secret 不误清 webhook token 且 clear_webhook_token 可独立清空',
      clrSec.status === 200 && cfgAfterSec.has_secret === false && cfgAfterSec.has_webhook_token === true &&
      clrTok.status === 200 && cfgAfterTok.has_webhook_token === false,
      JSON.stringify({ clrSec: clrSec.status, cfgAfterSec, clrTok: clrTok.status, cfgAfterTok }));

    // ================= 5. 三维范围越权拦截 + 前端静态红线 =================
    console.log('5. 三维范围越权与前端静态红线');
    const bMjLayout = await uTD.call('GET', `/api/classroom/layout?classroom_id=${crMJId}`);
    const bMjSave = await uTD.call('POST', '/api/classrooms/save', { id: crMJId, campus: '睦佳校区', name: '篡改', rows: 2, cols: 2 });
    const bMjSeat = await uTD.call('POST', '/api/seat/assign', { student_id: sMJ, classroom_id: crMJId, seat_id: 1 });
    const bMjSms = await uTD.call('POST', '/api/sms/preview', { student_id: sMJ });
    ok('三维范围拦截跨校区 classroom/layout / save / seat/assign / sms/preview (403)',
      [bMjLayout, bMjSave, bMjSeat, bMjSms].every(r => r.status === 403),
      JSON.stringify([bMjLayout.status, bMjSave.status, bMjSeat.status, bMjSms.status]));

    const jsRoot = path.join(ROOT, 'public', 'js');
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.js') ? [path.join(d, e.name)] : []);
    const allJs = walk(jsRoot);
    const innerHits = allJs.filter(f => /\.innerHTML\b/.test(fs.readFileSync(f, 'utf8')));
    const storageAllow = new Set([path.join(jsRoot, 'api.js'), path.join(jsRoot, 'theme-init.js')]);
    const rawStorageHits = allJs.filter(f => !storageAllow.has(f) && /\b(localStorage|sessionStorage)\./.test(fs.readFileSync(f, 'utf8')));
    const verImpHits = allJs.filter(f => /from\s+['"]\.\.?\/[^'"]+\?v=/.test(fs.readFileSync(f, 'utf8')));
    ok('全量 public/js/**/*.js（含 classrooms.js）零 .innerHTML / 零裸 storage / 零手写 ?v=',
      innerHits.length === 0 && rawStorageHits.length === 0 && verImpHits.length === 0,
      JSON.stringify({ innerHits, rawStorageHits, verImpHits }));
    ok('测试期间服务无 unhandledRejection', !proc.getStderr().includes('unhandledRejection'), proc.getStderr().slice(0, 200));

    console.log('\n========================================');
    console.log(`V4-PHASE2B-REGRESSION: ${passed} passed, ${failed} failed`);
    if (fails.length) { console.log('失败清单:'); fails.forEach(f => console.log(' -', f)); }
    process.exitCode = failed ? 1 : 0;
  } finally {
    await stopServer(proc.srv);
    try { mockSrv.close(); } catch {}
    try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch {}
  }
})().catch((e) => {
  console.error('V4-PHASE2B CRASH:', e);
  process.exit(2);
});
