'use strict';
/* 乐恩办公系统 v4.0 Phase 1 专项回归测试：
   1. DB v15 → v16 无损迁移（学生保留id、dorm_floors回填、bed_no顺编、校长27项、老岗位平滑补权）
   2. CRUD 细粒度权限与 custom 三维数据范围（校区/班级/楼栋/宿舍）+ dorm.view 只读
   3. 无身份证预建档、多空身份证共存、force_class 单班导入、checkin/lookup 多候选与补采脱敏
   4. 班主任绑定、班级分配专属宿舍（冲突409/force）、楼层分男女、床铺号、Tier 0→1 分配与互换
   5. 未交清费用门禁、特批权限/原因校验/审计留痕、fee_gate_strict='0' 开关
   6. 前端静态红线（零 .innerHTML、零裸 storage、零手写相对 import ?v=）
   运行：node test/v4-phase1-regression.js   （自起自停临时实例） */
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.LENEN_V4_PORT) || 8812;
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
  // ================= 1. DB v15 -> v16 无损迁移测试 =================
  console.log('1. DB v15 -> v16 无损迁移');
  const migDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lenen-v4mig-'));
  const migDbPath = path.join(migDir, 'lenen.db');
  const mdb = new DatabaseSync(migDbPath);
  const { hashPasswordSync } = require('../lib/auth');
  const OLD_ADMIN_PW = hashPasswordSync('OldV15Pass!');
  const idOld1 = makeId('13050320000101201');
  const idOld2 = makeId('13050320000202201');
  mdb.exec(`
    CREATE TABLE positions(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, perms TEXT NOT NULL, scope TEXT NOT NULL, system INTEGER DEFAULT 0, created_at TEXT);
    CREATE TABLE users(id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, name TEXT NOT NULL, phone TEXT DEFAULT '', pass TEXT NOT NULL, position_id INTEGER, status TEXT NOT NULL DEFAULT 'pending', must_change INTEGER DEFAULT 0, created_at TEXT);
    CREATE TABLE students(id INTEGER PRIMARY KEY AUTOINCREMENT, idcard TEXT UNIQUE NOT NULL, name TEXT NOT NULL, sex TEXT NOT NULL, phone TEXT DEFAULT '', campus TEXT DEFAULT '', class_name TEXT DEFAULT '', status TEXT NOT NULL DEFAULT '已导入', checkin_at TEXT, checkin_by TEXT DEFAULT '', created_at TEXT, created_by TEXT DEFAULT '');
    CREATE TABLE photos(student_id INTEGER PRIMARY KEY, mime TEXT, data BLOB, at TEXT);
    CREATE TABLE fee_state(student_id INTEGER, item TEXT, amount REAL DEFAULT 0, paid INTEGER DEFAULT 0, method TEXT DEFAULT '', at TEXT, by TEXT DEFAULT '', PRIMARY KEY(student_id, item));
    CREATE TABLE fee_log(id INTEGER PRIMARY KEY AUTOINCREMENT, student_id INTEGER, item TEXT, action TEXT, amount REAL, method TEXT DEFAULT '', at TEXT, by TEXT DEFAULT '');
    CREATE TABLE dorms(id INTEGER PRIMARY KEY AUTOINCREMENT, campus TEXT NOT NULL DEFAULT '', building TEXT NOT NULL, floor INTEGER NOT NULL, room TEXT NOT NULL, sex TEXT NOT NULL, beds INTEGER NOT NULL, bad INTEGER DEFAULT 0, note TEXT DEFAULT '', UNIQUE(campus, building, room));
    CREATE TABLE dorm_assign(id INTEGER PRIMARY KEY AUTOINCREMENT, student_id INTEGER, dorm_id INTEGER, active INTEGER DEFAULT 1, at TEXT, by TEXT DEFAULT '', note TEXT DEFAULT '');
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
    CREATE TABLE classes(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, campus_id INTEGER REFERENCES campuses(id) ON DELETE SET NULL, note TEXT DEFAULT '', sort_order INTEGER DEFAULT 0, created_at TEXT, created_by TEXT DEFAULT '');
    CREATE TABLE inventory_log(id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, item_id INTEGER NOT NULL, item_name TEXT NOT NULL, action TEXT NOT NULL, delta INTEGER NOT NULL, stock_before INTEGER NOT NULL, stock_after INTEGER NOT NULL, student_id INTEGER, ref_log_id INTEGER, note TEXT DEFAULT '', campus TEXT NOT NULL DEFAULT '', at TEXT NOT NULL, by TEXT DEFAULT '');
    PRAGMA user_version = 15;
  `);
  mdb.prepare('INSERT INTO positions(id,name,perms,scope,system,created_at) VALUES(?,?,?,?,?,?)')
    .run(1, '校长', JSON.stringify(['student.view', 'student.edit']), JSON.stringify({ type: 'all' }), 1, '2026-12-01T00:00:00Z');
  mdb.prepare('INSERT INTO positions(id,name,perms,scope,system,created_at) VALUES(?,?,?,?,?,?)')
    .run(2, '旧班主任岗', JSON.stringify(['student.view', 'student.edit', 'dorm.assign']), JSON.stringify({ type: 'all' }), 0, '2026-12-01T00:00:00Z');
  mdb.prepare('INSERT INTO users(id,username,name,phone,pass,position_id,status,must_change,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(1, 'admin', '老校长', '', OLD_ADMIN_PW, 1, 'active', 0, '2026-12-01T00:00:00Z');
  mdb.prepare('INSERT INTO campuses(id,name,note,sort_order,created_at,created_by) VALUES(?,?,?,?,?,?)')
    .run(1, '总校区', '', 0, '2026-12-01T00:00:00Z', 'admin');
  mdb.prepare('INSERT INTO classes(id,name,campus_id,note,sort_order,created_at,created_by) VALUES(?,?,?,?,?,?,?)')
    .run(1, '老一班', 1, '', 0, '2026-12-01T00:00:00Z', 'admin');
  mdb.prepare('INSERT INTO students(id,idcard,name,sex,phone,campus,class_name,status,checkin_at,checkin_by,created_at,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(42, idOld1, '老生甲', '男', '13811112222', '总校区', '老一班', '在训', '2026-12-02T01:00:00Z', 'admin', '2026-12-01T01:00:00Z', 'admin');
  mdb.prepare('INSERT INTO students(id,idcard,name,sex,phone,campus,class_name,status,checkin_at,checkin_by,created_at,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(43, idOld2, '老生乙', '男', '13811113333', '总校区', '老一班', '在训', '2026-12-02T02:00:00Z', 'admin', '2026-12-01T02:00:00Z', 'admin');
  mdb.prepare('INSERT INTO dorms(id,campus,building,floor,room,sex,beds,bad,note) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(7, '总校区', '老楼', 2, '201', '男', 4, 0, '');
  mdb.prepare('INSERT INTO dorm_assign(id,student_id,dorm_id,active,at,by,note) VALUES(?,?,?,?,?,?,?)')
    .run(1, 42, 7, 1, '2026-12-02T03:00:00Z', 'admin', '');
  mdb.prepare('INSERT INTO dorm_assign(id,student_id,dorm_id,active,at,by,note) VALUES(?,?,?,?,?,?,?)')
    .run(2, 43, 7, 1, '2026-12-02T03:01:00Z', 'admin', '');
  mdb.close();

  const migProc = startServer(PORT + 1, migDir);
  const migBase = `http://127.0.0.1:${PORT + 1}`;
  try {
    if (!(await waitUp(migBase))) throw new Error('v15->v16 迁移服务启动超时');
    const migAdm = jar(migBase);
    const lres = await migAdm.call('POST', '/api/login', { username: 'admin', password: 'OldV15Pass!' });
    ok('v15->v16+ 升级后校长自动同步全量权限 (42 项)', lres.status === 200 && lres.j.user.perms.length === 42, JSON.stringify(lres.j && lres.j.user && lres.j.user.perms.length));
    const checkDb = new DatabaseSync(migDbPath, { readOnly: true });
    const uv = checkDb.prepare('PRAGMA user_version').get().user_version;
    const s42 = checkDb.prepare('SELECT id, name, signup_at, arrived_at FROM students WHERE id=42').get();
    const fl = checkDb.prepare("SELECT * FROM dorm_floors WHERE campus='总校区' AND building='老楼' AND floor=2").get();
    const das = checkDb.prepare('SELECT student_id, bed_no FROM dorm_assign WHERE dorm_id=7 AND active=1 ORDER BY id ASC').all();
    const oldPos = JSON.parse(checkDb.prepare('SELECT perms FROM positions WHERE id=2').get().perms);
    checkDb.close();
    ok('v15->v16->v17 schema user_version >= 16 且学生 id/时间零丢失', uv >= 16 && s42 && s42.name === '老生甲' && s42.signup_at === '2026-12-01T01:00:00Z' && s42.arrived_at === '2026-12-02T01:00:00Z', JSON.stringify({ uv, s42 }));
    ok('v15->v16 dorm_floors 自动回填', fl && fl.sex === '男', JSON.stringify(fl));
    ok('v15->v16 老在宿人员 bed_no 自动顺编 1..2', das.length === 2 && das[0].bed_no === 1 && das[1].bed_no === 2, JSON.stringify(das));
    ok('v15->v16 旧岗位平滑补齐 student.create/student.delete/dorm.view',
      oldPos.includes('student.create') && oldPos.includes('student.delete') && oldPos.includes('dorm.view'),
      JSON.stringify(oldPos));
  } finally {
    await stopServer(migProc.srv);
    try { fs.rmSync(migDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch {}
  }

  // ================= 2-5. 全量功能测试实例 =================
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lenen-v4-'));
  const proc = startServer(PORT, dataDir);
  try {
    if (!(await waitUp(BASE))) throw new Error('v4 主测试服务启动超时');
    const adm = jar();
    await adm.call('POST', '/api/login', { username: 'admin', password: 'change-me-on-first-login' });
    await adm.call('POST', '/api/my/password', { old: 'change-me-on-first-login', new: 'AdminV4Pass!' });

    // 基础校区、班级与班主任账号
    const cpA = (await adm.call('POST', '/api/campuses/save', { name: 'A校区' })).j.id;
    const cpB = (await adm.call('POST', '/api/campuses/save', { name: 'B校区' })).j.id;
    const posRes = await adm.call('GET', '/api/positions');
    ok('GET /api/positions 返回 42 项 op 标注权限与三维选项',
      posRes.j.permList.length === 42 && posRes.j.permList.every(p => ['view', 'create', 'edit', 'delete', 'special'].includes(p.op)) &&
      Array.isArray(posRes.j.campuses) && Array.isArray(posRes.j.classes) && Array.isArray(posRes.j.dorms),
      JSON.stringify({ len: posRes.j.permList.length }));

    await adm.call('POST', '/api/positions/save', {
      name: '受限编辑前台',
      perms: ['student.view', 'student.edit', 'dorm.assign', 'supply.record', 'book.give'],
      scope: { type: 'custom', campuses: ['A校区'], classes: ['A一班'], buildings: ['1号楼'], dorms: [] },
    });
    await adm.call('POST', '/api/positions/save', {
      name: '宿舍只读',
      perms: ['student.view', 'dorm.view'],
      scope: { type: 'custom', campuses: ['A校区'], classes: [], buildings: ['1号楼'], dorms: [] },
    });
    await adm.call('POST', '/api/positions/save', {
      name: '特批主管',
      perms: ['student.view', 'dorm.view', 'dorm.assign', 'supply.record', 'book.give', 'fee.override'],
      scope: { type: 'all' },
    });
    const pList = (await adm.call('GET', '/api/positions')).j.positions;
    const pidFront = pList.find(p => p.name === '受限编辑前台').id;
    const pidDormRo = pList.find(p => p.name === '宿舍只读').id;
    const pidOverride = pList.find(p => p.name === '特批主管').id;

    const pwFront = (await adm.call('POST', '/api/users/add', { name: '前台A', phone: '13800001001', position_id: pidFront })).j.initpass;
    const pwDormRo = (await adm.call('POST', '/api/users/add', { name: '宿管只读', phone: '13800001002', position_id: pidDormRo })).j.initpass;
    const pwOver = (await adm.call('POST', '/api/users/add', { name: '主管T', phone: '13800001003', position_id: pidOverride })).j.initpass;
    const users = (await adm.call('GET', '/api/users')).j.users;
    const uidTeacher = users.find(u => u.name === '前台A').id;

    const uFront = jar();
    await uFront.call('POST', '/api/login', { username: '13800001001', password: pwFront });
    await uFront.call('POST', '/api/my/password', { old: pwFront, new: 'FrontV4Pass!' });
    const uDormRo = jar();
    await uDormRo.call('POST', '/api/login', { username: '13800001002', password: pwDormRo });
    await uDormRo.call('POST', '/api/my/password', { old: pwDormRo, new: 'DormRoV4Pass!' });
    const uOverride = jar();
    await uOverride.call('POST', '/api/login', { username: '13800001003', password: pwOver });
    await uOverride.call('POST', '/api/my/password', { old: pwOver, new: 'OverV4Pass!' });

    // ================= 2. 班主任 + 班级分宿舍 + 楼层分男女 + 具体床铺 =================
    console.log('2. 班级班主任 + 专属宿舍 + 楼层分男女 + 床铺号');
    const cA1 = (await adm.call('POST', '/api/classes/save', { name: 'A一班', campus_id: cpA, head_teacher_id: uidTeacher })).j.id;
    const cA2 = (await adm.call('POST', '/api/classes/save', { name: 'A二班', campus_id: cpA })).j.id;
    const cB1 = (await adm.call('POST', '/api/classes/save', { name: 'B一班', campus_id: cpB })).j.id;
    const clsMeta = (await adm.call('GET', '/api/classes')).j;
    const cA1Row = clsMeta.items.find(x => x.id === cA1);
    ok('班级绑定班主任并返回 teachers 列表', cA1Row && cA1Row.head_teacher_id === uidTeacher && cA1Row.head_teacher_name === '前台A' && Array.isArray(clsMeta.teachers));

    await adm.call('POST', '/api/dorms/save', { campus: 'A校区', building: '1号楼', floor: 1, room: '101', sex: '男', beds: 2, bed_names: ['1上', '1下'] });
    await adm.call('POST', '/api/dorms/save', { campus: 'A校区', building: '1号楼', floor: 1, room: '102', sex: '男', beds: 2 });
    await adm.call('POST', '/api/dorms/save', { campus: 'A校区', building: '2号楼', floor: 1, room: '101', sex: '男', beds: 2 });
    await adm.call('POST', '/api/dorms/save', { campus: 'B校区', building: '1号楼', floor: 1, room: '101', sex: '男', beds: 2 });
    const dAll = (await adm.call('GET', '/api/dorms')).j.dorms;
    const dA101 = dAll.find(d => d.campus === 'A校区' && d.building === '1号楼' && d.room === '101').id;
    const dA102 = dAll.find(d => d.campus === 'A校区' && d.building === '1号楼' && d.room === '102').id;
    const dA2_101 = dAll.find(d => d.campus === 'A校区' && d.building === '2号楼' && d.room === '101').id;
    const dB101 = dAll.find(d => d.campus === 'B校区' && d.building === '1号楼' && d.room === '101').id;

    // 同层支持男女分区（楼道中间加门）+ 重名仍返回 409
    const mixFloorRoom = await adm.call('POST', '/api/dorms/save', { campus: 'A校区', building: '1号楼', floor: 1, room: '103', sex: '女', beds: 2 });
    const floorsAfterMix = (await adm.call('GET', '/api/dorms')).j.floors || [];
    const fl1Mix = floorsAfterMix.find(f => f.campus === 'A校区' && f.building === '1号楼' && Number(f.floor) === 1);
    ok('同楼层支持男女分区建房 200 且楼层标记为混', mixFloorRoom.status === 200 && fl1Mix && fl1Mix.sex === '混', JSON.stringify({ j: mixFloorRoom.j, fl1Mix }));
    if (mixFloorRoom.j && mixFloorRoom.j.id) {
      await adm.call('POST', '/api/dorms/delete', { id: mixFloorRoom.j.id });
    }
    const dupRoom优先 = await adm.call('POST', '/api/dorms/save', { campus: 'A校区', building: '1号楼', floor: 1, room: '101', sex: '女', beds: 2 });
    ok('重名冲突返回 409', dupRoom优先.status === 409, JSON.stringify(dupRoom优先.j));
    const bcMixFloor = await adm.call('POST', '/api/dorms/batch-create', {
      campus: 'A校区',
      rooms: [
        { building: '3号楼', floor: 1, room: '101', sex: '男', beds: 2 },
        { building: '3号楼', floor: 1, room: '102', sex: '女', beds: 2 },
      ],
    });
    ok('batch-create 支持同层男女分区建房 200', bcMixFloor.status === 200 && bcMixFloor.j.created === 2, JSON.stringify(bcMixFloor.j));
    const fSexOk = await adm.call('POST', '/api/dorms/floor-sex', { campus: 'A校区', building: '2号楼', floor: 1, sex: '女' });
    ok('空层可修改整层性别 200', fSexOk.status === 200);
    await adm.call('POST', '/api/dorms/floor-sex', { campus: 'A校区', building: '2号楼', floor: 1, sex: '男' });

    // 班级分配专属宿舍 & 冲突 409 / force:true
    const asgD1 = await adm.call('POST', '/api/classes/assign-dorms', { class_id: cA1, dorm_ids: [dA101] });
    ok('班级绑定专属宿舍 dA101 成功', asgD1.status === 200);
    const asgDConflict = await adm.call('POST', '/api/classes/assign-dorms', { class_id: cA2, dorm_ids: [dA101] });
    ok('他班抢绑已专属宿舍返回 409', asgDConflict.status === 409, JSON.stringify(asgDConflict.j));
    const asgDForce = await adm.call('POST', '/api/classes/assign-dorms', { class_id: cA2, dorm_ids: [dA101], force: true });
    ok('force=true 可强行转绑专属宿舍', asgDForce.status === 200);
    await adm.call('POST', '/api/classes/assign-dorms', { class_id: cA1, dorm_ids: [dA101], force: true });

    // ================= 3. 无身份证预建档 + 单班导入 + 多候选 + 现场补采 =================
    console.log('3. 无身份证预建档 + 单班导入 + 多候选 + 补采身份证');
    const pre1 = await adm.call('POST', '/api/student/add', { name: '张三无证', phone: '13999000001', sex: '男', campus: 'A校区', class_name: 'A一班', major: '计算机' });
    const pre2 = await adm.call('POST', '/api/student/add', { name: '张三无证二', phone: '13999000002', sex: '男', campus: 'A校区', class_name: 'A一班', major: '英语' });
    const dupId = makeId('13050320010505101');
    const withId1 = await adm.call('POST', '/api/student/add', { name: '李四有证', idcard: dupId, phone: '13999000003', campus: 'A校区', class_name: 'A一班' });
    const withIdDup = await adm.call('POST', '/api/student/add', { name: '王五重证', idcard: dupId, phone: '13999000004', campus: 'A校区', class_name: 'A一班' });
    ok('允许多个无身份证预建档共存且重复非空身份证 409',
      pre1.status === 200 && pre1.j.student.has_idcard === false && pre1.j.student.idcard_mask === '' &&
      pre2.status === 200 && withId1.status === 200 && withIdDup.status === 409,
      JSON.stringify({ pre1: pre1.status, pre2: pre2.status, dup: withIdDup.status }));

    // 无身份证 CSV + force_class 单班锁定导入
    const noIdCsv = ['姓名,手机号,性别,班型,专业', '单班生甲,13988000001,男,错误班级,法学', '单班生乙,13988000002,女,另一班,护理'].join('\n');
    const impFc = await adm.call('POST', '/api/students/import', {
      filename: 'fc.csv',
      b64: Buffer.from(noIdCsv, 'utf8').toString('base64'),
      default_campus: 'A校区',
      default_class: 'A一班',
      force_class: true,
    });
    const impStus = (await adm.call('GET', '/api/students?q=' + encodeURIComponent('单班生'))).j.students;
    ok('无身份证导入 + force_class=true 强制落入 A一班',
      impFc.status === 200 && impFc.j.ok === 2 && impStus.length === 2 && impStus.every(s => s.class_name === 'A一班' && !s.has_idcard),
      JSON.stringify({ impFc: impFc.j, impStus }));

    // checkin/lookup 0/1/多条
    const lk0 = await adm.call('POST', '/api/checkin/lookup', { q: '不存在的学员999' });
    const lk1 = await adm.call('POST', '/api/checkin/lookup', { q: '13999000001' });
    const lkM = await adm.call('POST', '/api/checkin/lookup', { q: '张三无证' });
    ok('checkin/lookup q 准确返回 0 / 1 / 多条候选',
      lk0.j.found === false && !lk0.j.multiple &&
      lk1.j.found === true && lk1.j.student.id === pre1.j.student.id &&
      lkM.j.multiple === true && lkM.j.matches.length === 2,
      JSON.stringify({ lk0: lk0.j, lk1: lk1.j.found, lkM: lkM.j }));

    // 现场补采身份证 + 扩展字段（脱敏不泄漏明文）
    const idCollect = makeId('13050320010606101');
    const cf = await adm.call('POST', '/api/checkin/confirm', {
      student_id: pre1.j.student.id,
      idcard: idCollect,
      phone: '13999000001',
      contact2_name: '张父',
      contact2_phone: '13700000001',
      major: '软件工程',
      health_status: '过敏史',
      requests: '靠窗下铺',
      arrived_at: '2026-12-23T09:00:00Z',
      override_fee: true,
      override_reason: '测试前置放行',
    });
    const cfDet = (await adm.call('POST', '/api/student/detail', { id: pre1.j.student.id })).j.student;
    ok('报到现场补采身份证及扩展字段成功且零明文泄露',
      cf.status === 200 && cfDet.has_idcard === true && !('idcard' in cfDet) &&
      cfDet.contact2_name === '张父' && cfDet.major === '软件工程' && cfDet.health_status === '过敏史' && cfDet.requests === '靠窗下铺',
      JSON.stringify(cfDet));

    // ================= 4. CRUD 权限与 custom 三维数据范围 =================
    console.log('4. CRUD 细粒度权限与 custom 三维数据范围');
    const stuB1 = (await adm.call('POST', '/api/student/add', { name: 'B校生', phone: '13977000001', sex: '男', campus: 'B校区', class_name: 'B一班' })).j.student.id;
    const stuA2 = (await adm.call('POST', '/api/student/add', { name: 'A二班生', phone: '13977000002', sex: '男', campus: 'A校区', class_name: 'A二班', checkin: true })).j.student.id;
    ok('无 student.create 禁调用 student/add (403)', (await uFront.call('POST', '/api/student/add', { name: '越权生', phone: '13966000001', sex: '男', campus: 'A校区', class_name: 'A一班' })).status === 403);
    ok('无 student.create 禁经 checkin/confirm 新建 (403)', (await uFront.call('POST', '/api/checkin/confirm', { idcard: makeId('13050320010707101'), name: '越权报到', phone: '13966000002', campus: 'A校区', class_name: 'A一班' })).status === 403);
    ok('无 student.delete 禁删除学生 (403)', (await uFront.call('POST', '/api/student/delete', { id: pre2.j.student.id })).status === 403);

    const frontStus = (await uFront.call('GET', '/api/students')).j.students;
    const frontDorms = (await uFront.call('GET', '/api/dorms')).j.dorms;
    ok('custom 三维范围严格隔离跨校区/跨班学生与跨楼栋宿舍',
      frontStus.every(s => s.campus === 'A校区' && (!s.class_name || s.class_name === 'A一班')) &&
      frontStus.every(s => s.id !== stuB1 && s.id !== stuA2) &&
      frontDorms.every(d => d.campus === 'A校区' && d.building === '1号楼') &&
      frontDorms.every(d => d.id !== dA2_101 && d.id !== dB101),
      JSON.stringify({ stus: frontStus.map(s => s.id), dorms: frontDorms.map(d => d.id) }));
    ok('custom 范围禁分配跨楼栋宿舍 (403)', (await uFront.call('POST', '/api/dorm/assign', { student_id: pre1.j.student.id, dorm_id: dA2_101, override_fee: true, override_reason: '测' })).status === 403);
    ok('dorm.view 只读账号可查 GET /api/dorms 但禁 assign/save (403)',
      (await uDormRo.call('GET', '/api/dorms')).status === 200 &&
      (await uDormRo.call('POST', '/api/dorm/assign', { student_id: pre1.j.student.id, dorm_id: dA101 })).status === 403 &&
      (await uDormRo.call('POST', '/api/dorms/save', { campus: 'A校区', building: '1号楼', floor: 1, room: '199', sex: '男', beds: 2 })).status === 403);

    // ================= 5. 专属优先 + 床位号 + 缴费门禁 + 特批放行 =================
    console.log('5. 专属优先 + 床位号 + 缴费门禁 + 特批放行');
    const supA = (await adm.call('POST', '/api/supplies/catalog', { name: 'v4物资', init_stock: 10, unit: '件', campus: 'A校区' })).j.id;
    const bkA = (await adm.call('POST', '/api/books/catalog', { name: 'v4教材', init_stock: 10, unit: '本', campus: 'A校区' })).j.id;
    // 未缴齐门禁测试
    ok('未缴齐默认拦截 dorm/assign (400)', (await adm.call('POST', '/api/dorm/assign', { student_id: pre1.j.student.id, dorm_id: dA101 })).status === 400);
    ok('未缴齐默认拦截 dorm/quick-assign (400)', (await adm.call('POST', '/api/dorm/quick-assign', { student_id: pre1.j.student.id })).status === 400);
    ok('未缴齐默认拦截 supply/set (400)', (await adm.call('POST', '/api/supply/set', { student_id: pre1.j.student.id, item_id: supA, status: '已领' })).status === 400);
    ok('未缴齐默认拦截 book/give (400)', (await adm.call('POST', '/api/book/give', { student_id: pre1.j.student.id, book_id: bkA })).status === 400);
    ok('无 fee.override 硬传 override_fee=true 返回 403', (await uFront.call('POST', '/api/dorm/assign', { student_id: pre1.j.student.id, dorm_id: dA101, override_fee: true, override_reason: '越权' })).status === 403);
    ok('有 fee.override 但缺特批原因返回 400', (await uOverride.call('POST', '/api/dorm/assign', { student_id: pre1.j.student.id, dorm_id: dA101, override_fee: true })).status === 400);
    const ovOk = await uOverride.call('POST', '/api/dorm/assign', { student_id: pre1.j.student.id, dorm_id: dA101, bed_no: 2, override_fee: true, override_reason: '主管审批先住' });
    const audOv = (await adm.call('GET', '/api/audit?limit=100')).j.rows || [];
    ok('有 fee.override 且填原因放行 200 并写入 bed_name 与审计',
      ovOk.status === 200 && ovOk.j.bed_no === 2 && ovOk.j.bed_name === '1下' &&
      audOv.some(a => JSON.stringify(a).includes('主管审批先住')),
      JSON.stringify(ovOk.j));

    // 他班入专属宿舍拦截 400 + 重复占同床 409 + 同房换床 200
    ok('他班学生禁入 A一班 专属宿舍 (400)', (await adm.call('POST', '/api/dorm/assign', { student_id: stuA2, dorm_id: dA101, override_fee: true, override_reason: '测' })).status === 400);
    ok('重复占同床号 2 返回 409', (await adm.call('POST', '/api/dorm/assign', { student_id: pre2.j.student.id, dorm_id: dA101, bed_no: 2, override_fee: true, override_reason: '测' })).status === 409);
    const mvBed = await adm.call('POST', '/api/dorm/assign', { student_id: pre1.j.student.id, dorm_id: dA101, bed_no: 1 });
    ok('同房换床 2→1 成功', mvBed.status === 200 && mvBed.j.bed_no === 1 && mvBed.j.bed_name === '1上', JSON.stringify(mvBed.j));

    // Tier 0 (A一班专属 dA101) -> 满后 Tier 1 (混合 dA102)
    await adm.call('POST', '/api/checkin/confirm', { student_id: pre2.j.student.id, phone: '13999000002' });
    const stuM = impStus.find(x => x.sex === '男');
    for (const sid of [pre1.j.student.id, pre2.j.student.id, stuM.id]) {
      await adm.call('POST', '/api/fees/batch-set', {
        student_id: sid,
        items: [
          { item: '报名费', amount: 100, paid: true, method: '微信' },
          { item: '住宿费', amount: 100, paid: true, method: '微信' },
          { item: '书费', amount: 100, paid: true, method: '微信' },
          { item: '学费', amount: 100, paid: true, method: '微信' },
        ],
      });
    }
    const qaTier0 = await adm.call('POST', '/api/dorm/quick-assign', { student_id: pre2.j.student.id });
    await adm.call('POST', '/api/checkin/confirm', { student_id: stuM.id, phone: stuM.phone });
    const qaTier1 = await adm.call('POST', '/api/dorm/quick-assign', { student_id: stuM.id });
    ok('quick-assign 严格优先 Tier 0 专属(dA101)，满后落 Tier 1 混合(dA102)',
      qaTier0.status === 200 && qaTier0.j.dorm && qaTier0.j.dorm.id === dA101 && qaTier0.j.bed_no === 2 &&
      qaTier1.status === 200 && qaTier1.j.dorm && qaTier1.j.dorm.id === dA102 && qaTier1.j.bed_no === 1,
      JSON.stringify({ t0: qaTier0.j, t1: qaTier1.j }));

    // 额外验证 dorm/auto 也遵循 Tier 0 专属 -> Tier 1 混合 + 具体床号
    await adm.call('POST', '/api/dorm/unassign', { student_id: pre2.j.student.id });
    await adm.call('POST', '/api/dorm/unassign', { student_id: stuM.id });
    const autoP = await adm.call('POST', '/api/dorm/auto', { campus: 'A校区' });
    const p2Auto = (await adm.call('POST', '/api/student/detail', { id: pre2.j.student.id })).j.dorm;
    const smAuto = (await adm.call('POST', '/api/student/detail', { id: stuM.id })).j.dorm;
    ok('dorm/auto 严格优先 Tier 0 专属(dA101) 满后落 Tier 1 混合(dA102) 且带 bed_no',
      autoP.status === 200 && p2Auto && p2Auto.dorm_id === dA101 && smAuto && smAuto.dorm_id === dA102 && p2Auto.bed_no > 0 && smAuto.bed_no > 0,
      JSON.stringify({ autoP: autoP.j, p2Auto, smAuto }));

    // 有人住的楼层禁止切换性别 400
    ok('有人入住楼层禁改层性别 (400)', (await adm.call('POST', '/api/dorms/floor-sex', { campus: 'A校区', building: '1号楼', floor: 1, sex: '女' })).status === 400);

    // dorm/swap 连同 bed_no 互换 & 拦截跨专属调换
    const swOk = await adm.call('POST', '/api/dorm/swap', { a: pre1.j.student.id, b: stuM.id });
    const p1After = (await adm.call('POST', '/api/student/detail', { id: pre1.j.student.id })).j.dorm;
    const smAfter = (await adm.call('POST', '/api/student/detail', { id: stuM.id })).j.dorm;
    ok('dorm/swap 连同具体 bed_no 精确互换',
      swOk.status === 200 && p1After.dorm_id === dA102 && smAfter.dorm_id === dA101 && smAfter.bed_no === 1,
      JSON.stringify({ p1After, smAfter }));
    await adm.call('POST', '/api/dorm/assign', { student_id: stuA2, dorm_id: dA2_101, override_fee: true, override_reason: '测' });
    ok('dorm/swap 拦截跨专属宿舍调换 (400)', (await adm.call('POST', '/api/dorm/swap', { a: stuA2, b: stuM.id })).status === 400);

    // 关闭 fee_gate_strict='0' 后未缴齐直接放行
    await adm.call('POST', '/api/settings/save', { fee_gate_strict: '0' });
    const openSupply = await adm.call('POST', '/api/supply/set', { student_id: stuA2, item_id: supA, status: '已领' });
    await adm.call('POST', '/api/settings/save', { fee_gate_strict: '1' });
    ok('关闭 fee_gate_strict=0 后未缴齐允许发放', openSupply.status === 200, JSON.stringify(openSupply.j));

    // ================= 5.5 三维数据范围越权加固 + dorm_floors 清理 + batch-set 特批落盘 =================
    console.log('5.5 三维范围越权加固 & 特批落盘');
    const cpTD = (await adm.call('POST', '/api/campuses/save', { name: '通达校区' })).j.id;
    const cpMJ = (await adm.call('POST', '/api/campuses/save', { name: '睦佳校区' })).j.id;
    await adm.call('POST', '/api/dorms/save', { campus: '通达校区', building: '1号楼', floor: 1, room: '101', sex: '男', beds: 2 });
    await adm.call('POST', '/api/dorms/save', { campus: '通达校区', building: '2号楼', floor: 1, room: '101', sex: '男', beds: 2 });
    await adm.call('POST', '/api/dorms/save', { campus: '睦佳校区', building: '1号楼', floor: 1, room: '101', sex: '男', beds: 2 });
    const dTD2 = (await adm.call('GET', '/api/dorms?campus=' + encodeURIComponent('通达校区'))).j.dorms.find(d => d.building === '2号楼').id;
    const dMJ1 = (await adm.call('GET', '/api/dorms?campus=' + encodeURIComponent('睦佳校区'))).j.dorms.find(d => d.building === '1号楼').id;
    const stuTDnoCls = (await adm.call('POST', '/api/student/add', { name: '通达无班生', phone: '13955000001', sex: '男', campus: '通达校区', class_name: '', checkin: true })).j.student.id;
    await adm.call('POST', '/api/dorm/assign', { student_id: stuTDnoCls, dorm_id: dTD2, override_fee: true, override_reason: '测' });

    await adm.call('POST', '/api/positions/save', {
      name: '通达1楼宿管',
      perms: ['student.view', 'student.edit', 'dorm.view', 'dorm.manage', 'dorm.assign'],
      scope: { type: 'custom', campuses: ['通达校区'], classes: [], buildings: ['1号楼'], dorms: [] },
    });
    const pidTD = (await adm.call('GET', '/api/positions')).j.positions.find(p => p.name === '通达1楼宿管').id;
    const pwTD = (await adm.call('POST', '/api/users/add', { name: '通达宿管', phone: '13800001009', position_id: pidTD })).j.initpass;
    const uTD = jar();
    await uTD.call('POST', '/api/login', { username: '13800001009', password: pwTD });
    await uTD.call('POST', '/api/my/password', { old: pwTD, new: 'TdPassV4!' });

    const bFloorMJ = await uTD.call('POST', '/api/dorms/floor-sex', { campus: '睦佳校区', building: '1号楼', floor: 1, sex: '女' });
    const bFloorTD2 = await uTD.call('POST', '/api/dorms/floor-sex', { campus: '通达校区', building: '2号楼', floor: 1, sex: '女' });
    const bSaveNewMJ = await uTD.call('POST', '/api/dorms/save', { campus: '睦佳校区', building: '1号楼', floor: 1, room: '102', sex: '男', beds: 2 });
    const bSaveEditTD2 = await uTD.call('POST', '/api/dorms/save', { id: dTD2, campus: '通达校区', building: '2号楼', floor: 1, room: '101', sex: '男', beds: 3 });
    const bDelMJ = await uTD.call('POST', '/api/dorms/delete', { id: dMJ1 });
    const bBDelTD2 = await uTD.call('POST', '/api/dorms/batch-delete', { ids: [dTD2] });
    const bUnasgTD2 = await uTD.call('POST', '/api/dorm/unassign', { student_id: stuTDnoCls });
    ok('三维范围拦截跨校区/跨楼栋 floor-sex/save/delete/batch-delete/unassign 均返回 403',
      [bFloorMJ, bFloorTD2, bSaveNewMJ, bSaveEditTD2, bDelMJ, bBDelTD2, bUnasgTD2].every(r => r.status === 403),
      JSON.stringify([bFloorMJ, bFloorTD2, bSaveNewMJ, bSaveEditTD2, bDelMJ, bBDelTD2, bUnasgTD2].map(r => r.status)));

    const bEditStuMJ = await uTD.call('POST', '/api/student/edit', { id: stuTDnoCls, campus: '睦佳校区', class_name: '' });
    const bNewClsMJ = await uTD.call('POST', '/api/classes/save', { name: '越权睦佳班', campus_id: cpMJ });
    ok('三维范围拦截编辑无班学生跨校区及建班绑定范围外校区 (403)',
      bEditStuMJ.status === 403 && bNewClsMJ.status === 403,
      JSON.stringify({ edit: bEditStuMJ.status, newCls: bNewClsMJ.status }));

    // force_clear 删除校区后验证 dorm_floors 无旧校区残留
    await adm.call('POST', '/api/dorm/unassign', { student_id: stuTDnoCls });
    const delTD = await adm.call('POST', '/api/campuses/delete', { id: cpTD, force_clear: true });
    const checkFloorDb = new DatabaseSync(path.join(dataDir, 'lenen.db'), { readOnly: true });
    const tdFloorsLeft = checkFloorDb.prepare("SELECT COUNT(*) AS n FROM dorm_floors WHERE campus='通达校区'").get().n;
    checkFloorDb.close();
    ok('campuses/delete force_clear=true 后 dorm_floors 无旧校区残留', delTD.status === 200 && tdFloorsLeft === 0, JSON.stringify({ status: delTD.status, tdFloorsLeft }));

    // supply/batch-set 单人特批模式验证 supply_state.note 与 inventory_log.note 均落盘「特批：」原因
    const stuOvSup = (await adm.call('POST', '/api/student/add', { name: '特批物资生', phone: '13955000099', sex: '男', campus: 'A校区', class_name: 'A一班', checkin: true })).j.student.id;
    const bsOv = await uOverride.call('POST', '/api/supply/batch-set', {
      student_id: stuOvSup,
      items: [{ item_id: supA, status: '已领', note: '' }],
      override_fee: true,
      override_reason: '校长口头特批',
    });
    const ssRec = (await adm.call('POST', '/api/supply/list', { student_id: stuOvSup })).j.records.find(r => r.item_id === supA);
    const invRec = ((await adm.call('GET', `/api/inventory/logs?kind=supply&student_id=${stuOvSup}`)).j.rows || [])[0];
    ok('supply/batch-set 单人特批落盘 supply_state.note 与 inventory_log.note',
      bsOv.status === 200 && ssRec && String(ssRec.note).includes('特批：校长口头特批') &&
      invRec && String(invRec.note).includes('特批：校长口头特批'),
      JSON.stringify({ bsOv: bsOv.j, ssRec, invRec }));

    // ================= 6. 前端静态红线 =================
    console.log('6. 前端静态红线');
    const jsRoot = path.join(ROOT, 'public', 'js');
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.js') ? [path.join(d, e.name)] : []);
    const allJs = walk(jsRoot);
    const innerHits = allJs.filter(f => /\.innerHTML\b/.test(fs.readFileSync(f, 'utf8')));
    const storageAllow = new Set([path.join(jsRoot, 'api.js'), path.join(jsRoot, 'theme-init.js')]);
    const rawStorageHits = allJs.filter(f => !storageAllow.has(f) && /\b(localStorage|sessionStorage)\./.test(fs.readFileSync(f, 'utf8')));
    const verImpHits = allJs.filter(f => /from\s+['"]\.\.?\/[^'"]+\?v=/.test(fs.readFileSync(f, 'utf8')));
    ok('全量 public/js/**/*.js 零 .innerHTML', innerHits.length === 0, innerHits.join(','));
    ok('全量 public/js/**/*.js 除 api.js/theme-init.js 外零裸 storage', rawStorageHits.length === 0, rawStorageHits.join(','));
    ok('全量 public/js/**/*.js 零手写相对 import ?v=', verImpHits.length === 0, verImpHits.join(','));
    ok('测试期间服务无 unhandledRejection', !proc.getStderr().includes('unhandledRejection'), proc.getStderr().slice(0, 200));

    console.log('\n========================================');
    console.log(`V4-PHASE1-REGRESSION: ${passed} passed, ${failed} failed`);
    if (fails.length) { console.log('失败清单:'); fails.forEach(f => console.log(' -', f)); }
    process.exitCode = failed ? 1 : 0;
  } finally {
    await stopServer(proc.srv);
    try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch {}
  }
})().catch((e) => {
  console.error('V4-PHASE1 CRASH:', e);
  process.exit(2);
});
