'use strict';
/* 乐恩教育 v5.1.0 九大业务导航与上下文工作台专项回归测试：
 * 1. DB v21 -> v22 幂等无损迁移（patrol_tasks/patrol_logs 补 patrol_type/class_name 与联合索引，departures 补 deduct_hygiene，老数据零丢失）
 * 2. 班级巡查 (patrol_type='class') vs 校园巡查 (patrol_type='campus') 分流、task_id 自动继承与 3D 班级范围越权拦截
 * 3. POST /api/students/report-no/batch 三模式（fill_empty 补空跳已有/未分班/已离校、resequence 整班按报名序重排、manual 批内互换/409 冲突/403 越权）
 * 4. 纯财务账号（deposit.refund + fee.record，无 depart.process）离校退费队列（GET /api/depart/list?refund_state=pending|done + summary）与 deduct_hygiene 独立扣款及退费上限校验
 * 5. 前端新增模块导出完整性、index.html「乐恩教育」品牌与全仓静态安全红线检查
 */
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '..');
const PORT = 8838;
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const TINY_PNG_DATA_URL = 'data:image/png;base64,' +
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${detail !== undefined ? '  --> ' + detail : ''}`); }
}

function makeId(prefix17) {
  const w = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const m = '10X98765432';
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += Number(prefix17[i]) * w[i];
  return prefix17 + m[sum % 11];
}

function jar(baseUrl = BASE) {
  const c = { cookie: '' };
  c.call = async (method, urlPath, body) => {
    const h = {};
    if (c.cookie) h.Cookie = c.cookie;
    let payload;
    if (body !== undefined) {
      h['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(baseUrl + urlPath, { method, headers: h, body: payload });
    const sc = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    for (const s of sc) {
      const kv = s.split(';')[0];
      if (kv.startsWith('lenen_sid=')) c.cookie = kv.endsWith('=') ? '' : kv;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const text = buf.toString('utf8');
    let j = null;
    try { j = JSON.parse(text); } catch {}
    return { status: res.status, headers: res.headers, text, buf, j };
  };
  return c;
}

function startServer(port, dataDir) {
  let stdout = '';
  let stderr = '';
  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: { ...process.env, LENEN_PORT: String(port), LENEN_DATA: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  srv.stdout.on('data', d => { stdout += d.toString(); });
  srv.stderr.on('data', d => { stderr += d.toString(); });
  return { srv, getStdout: () => stdout, getStderr: () => stderr };
}

async function waitUp(baseUrl) {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(baseUrl + '/api/health');
      if (r.ok) return true;
    } catch {}
    await sleep(100);
  }
  return false;
}

async function stopServer(srv) {
  if (!srv || srv.exitCode !== null) return;
  srv.kill('SIGTERM');
  await new Promise(res => srv.once('exit', res));
}

function walkJsFiles(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkJsFiles(full, out);
    else if (ent.isFile() && ent.name.endsWith('.js')) out.push(full);
  }
  return out;
}

(async () => {
  // ================= 1. DB v21 -> v22 幂等无损迁移 =================
  console.log('1. DB v21 -> v22 幂等无损迁移');
  const migDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lenen-v51-mig-'));
  const migDbPath = path.join(migDir, 'lenen.db');
  const mdb = new DatabaseSync(migDbPath);
  const oldSalt = crypto.randomBytes(16).toString('hex');
  const oldPw = `${oldSalt}:${crypto.scryptSync('OldV21Pass!', oldSalt, 32).toString('hex')}`;
  mdb.exec(`
    CREATE TABLE positions(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, perms TEXT NOT NULL, scope TEXT NOT NULL, system INTEGER DEFAULT 0, created_at TEXT);
    CREATE TABLE users(id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, name TEXT NOT NULL, phone TEXT DEFAULT '', pass TEXT NOT NULL, position_id INTEGER, status TEXT NOT NULL DEFAULT 'pending', must_change INTEGER DEFAULT 0, created_at TEXT);
    CREATE TABLE students(id INTEGER PRIMARY KEY AUTOINCREMENT, idcard TEXT NOT NULL DEFAULT '', name TEXT NOT NULL, sex TEXT NOT NULL, phone TEXT DEFAULT '', campus TEXT DEFAULT '', class_name TEXT DEFAULT '', status TEXT NOT NULL DEFAULT '已导入', checkin_at TEXT, checkin_by TEXT DEFAULT '', created_at TEXT, created_by TEXT DEFAULT '', contact2_name TEXT NOT NULL DEFAULT '', contact2_phone TEXT NOT NULL DEFAULT '', major TEXT NOT NULL DEFAULT '', orig_major TEXT NOT NULL DEFAULT '', lodging TEXT NOT NULL DEFAULT '', room_type TEXT NOT NULL DEFAULT '', lodging_fee_target REAL NOT NULL DEFAULT 0, face_deposit REAL NOT NULL DEFAULT 0, face_audit TEXT NOT NULL DEFAULT '', extra_json TEXT NOT NULL DEFAULT '{}', health_status TEXT NOT NULL DEFAULT '', requests TEXT NOT NULL DEFAULT '', signup_at TEXT DEFAULT '', arrived_at TEXT DEFAULT '', report_no TEXT NOT NULL DEFAULT '', course_type TEXT NOT NULL DEFAULT '', ethnicity TEXT NOT NULL DEFAULT '', school TEXT NOT NULL DEFAULT '', grade TEXT NOT NULL DEFAULT '', receipts_json TEXT NOT NULL DEFAULT '{}');
    CREATE TABLE photos(student_id INTEGER PRIMARY KEY, mime TEXT, data BLOB, at TEXT);
    CREATE TABLE fee_state(student_id INTEGER, item TEXT, amount REAL DEFAULT 0, paid INTEGER DEFAULT 0, method TEXT DEFAULT '', at TEXT, by TEXT DEFAULT '', PRIMARY KEY(student_id, item));
    CREATE TABLE fee_log(id INTEGER PRIMARY KEY AUTOINCREMENT, student_id INTEGER, item TEXT, action TEXT, amount REAL, method TEXT DEFAULT '', at TEXT, by TEXT DEFAULT '');
    CREATE TABLE dorms(id INTEGER PRIMARY KEY AUTOINCREMENT, campus TEXT NOT NULL DEFAULT '', building TEXT NOT NULL, floor INTEGER NOT NULL, room TEXT NOT NULL, sex TEXT NOT NULL, beds INTEGER NOT NULL, bad INTEGER DEFAULT 0, note TEXT DEFAULT '', class_id INTEGER DEFAULT NULL, bed_names TEXT NOT NULL DEFAULT '[]', room_type TEXT NOT NULL DEFAULT '', key_code TEXT NOT NULL DEFAULT '', key_holder_id INTEGER DEFAULT NULL, key_status TEXT NOT NULL DEFAULT 'idle', key_updated_at TEXT DEFAULT '', key_updated_by TEXT DEFAULT '', UNIQUE(campus, building, room));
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
    CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '', updated_at TEXT, updated_by TEXT);
    CREATE TABLE fee_presets(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, class_name TEXT DEFAULT '', items_json TEXT NOT NULL, sort_order INTEGER DEFAULT 0, is_default INTEGER DEFAULT 0, updated_at TEXT, updated_by TEXT);
    CREATE TABLE campuses(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, note TEXT DEFAULT '', sort_order INTEGER DEFAULT 0, created_at TEXT, created_by TEXT DEFAULT '');
    CREATE TABLE classes(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, campus_id INTEGER REFERENCES campuses(id) ON DELETE SET NULL, head_teacher_id INTEGER DEFAULT NULL, class_code TEXT NOT NULL DEFAULT '', note TEXT DEFAULT '', sort_order INTEGER DEFAULT 0, created_at TEXT, created_by TEXT DEFAULT '');
    CREATE TABLE inventory_log(id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, item_id INTEGER NOT NULL, item_name TEXT NOT NULL, action TEXT NOT NULL, delta INTEGER NOT NULL, stock_before INTEGER NOT NULL, stock_after INTEGER NOT NULL, student_id INTEGER, ref_log_id INTEGER, note TEXT DEFAULT '', campus TEXT NOT NULL DEFAULT '', at TEXT NOT NULL, by TEXT DEFAULT '');
    CREATE TABLE classrooms(id INTEGER PRIMARY KEY AUTOINCREMENT, campus TEXT NOT NULL DEFAULT '', name TEXT NOT NULL, location TEXT NOT NULL DEFAULT '', rows INTEGER NOT NULL DEFAULT 8, cols INTEGER NOT NULL DEFAULT 10, capacity INTEGER NOT NULL DEFAULT 80, manager_id INTEGER DEFAULT NULL, class_id INTEGER DEFAULT NULL, zones_json TEXT NOT NULL DEFAULT '[]', note TEXT NOT NULL DEFAULT '', created_at TEXT, created_by TEXT DEFAULT '', UNIQUE(campus, name));
    CREATE TABLE classroom_seats(id INTEGER PRIMARY KEY AUTOINCREMENT, classroom_id INTEGER NOT NULL, r INTEGER NOT NULL, c INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'seat', zone TEXT NOT NULL DEFAULT '', seat_no TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', UNIQUE(classroom_id, r, c));
    CREATE TABLE seat_assign(id INTEGER PRIMARY KEY AUTOINCREMENT, classroom_id INTEGER NOT NULL, seat_id INTEGER NOT NULL, student_id INTEGER NOT NULL, at TEXT NOT NULL, by TEXT DEFAULT '', active INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE sms_logs(id INTEGER PRIMARY KEY AUTOINCREMENT, student_id INTEGER, phone TEXT NOT NULL DEFAULT '', provider TEXT NOT NULL DEFAULT 'offline', content TEXT NOT NULL DEFAULT '', params_json TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'copied', error TEXT NOT NULL DEFAULT '', request_id TEXT NOT NULL DEFAULT '', at TEXT NOT NULL, by TEXT DEFAULT '');
    CREATE TABLE patrol_tasks(id INTEGER PRIMARY KEY AUTOINCREMENT, campus TEXT NOT NULL DEFAULT '', location TEXT NOT NULL, time_slot TEXT NOT NULL DEFAULT '', schedule_date TEXT NOT NULL DEFAULT '', assignee_id INTEGER DEFAULT NULL, assignee_name TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending', created_by TEXT DEFAULT '', created_at TEXT NOT NULL);
    CREATE TABLE patrol_logs(id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER DEFAULT NULL, campus TEXT NOT NULL DEFAULT '', location TEXT NOT NULL, time_slot TEXT NOT NULL DEFAULT '', content TEXT NOT NULL, result TEXT NOT NULL DEFAULT 'normal', media_id INTEGER DEFAULT NULL, escalated_type TEXT NOT NULL DEFAULT '', escalated_id INTEGER DEFAULT NULL, patroller_id INTEGER DEFAULT NULL, patroller_username TEXT NOT NULL DEFAULT '', patroller_name TEXT NOT NULL DEFAULT '', patrol_at TEXT NOT NULL);
    CREATE TABLE student_fields(id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT UNIQUE NOT NULL, label TEXT NOT NULL, field_type TEXT NOT NULL DEFAULT 'text', options_json TEXT NOT NULL DEFAULT '[]', rule TEXT NOT NULL DEFAULT 'optional', category TEXT NOT NULL DEFAULT 'import', is_builtin INTEGER NOT NULL DEFAULT 0, sort_order INTEGER NOT NULL DEFAULT 0, updated_at TEXT);
    PRAGMA user_version = 21;
  `);
  mdb.prepare('INSERT INTO positions(id,name,perms,scope,system,created_at) VALUES(?,?,?,?,?,?)')
    .run(1, '校长', '[]', '{"type":"all"}', 1, '2026-12-25T00:00:00Z');
  mdb.prepare('INSERT INTO users(id,username,name,phone,pass,position_id,status,must_change,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(1, 'admin', '校长', '', oldPw, 1, 'active', 0, '2026-12-25T00:00:00Z');
  mdb.prepare('INSERT INTO patrol_tasks(id,campus,location,time_slot,schedule_date,status,created_by,created_at) VALUES(?,?,?,?,?,?,?,?)')
    .run(7, '通达校区', '1号楼大厅', '早巡', '2026-12-25', 'pending', 'admin', '2026-12-25T01:00:00Z');
  mdb.prepare('INSERT INTO departures(student_id,clean_ok,refund,done) VALUES(?,?,?,?)')
    .run(99, 1, 200, 1);
  mdb.close();

  const migProc = startServer(PORT + 1, migDir);
  const migBase = `http://127.0.0.1:${PORT + 1}`;
  try {
    if (!(await waitUp(migBase))) throw new Error('v21->v22 迁移服务启动超时: ' + migProc.getStderr());
    const cdb = new DatabaseSync(migDbPath, { readOnly: true });
    const uv = cdb.prepare('PRAGMA user_version').get().user_version;
    const ptCols = new Set(cdb.prepare('PRAGMA table_info(patrol_tasks)').all().map(r => r.name));
    const plCols = new Set(cdb.prepare('PRAGMA table_info(patrol_logs)').all().map(r => r.name));
    const depCols = new Set(cdb.prepare('PRAGMA table_info(departures)').all().map(r => r.name));
    const idxs = new Set(cdb.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map(r => r.name));
    const oldTask = cdb.prepare('SELECT id, patrol_type, class_name, location FROM patrol_tasks WHERE id=7').get();
    const oldDep = cdb.prepare('SELECT student_id, deduct_hygiene, refund FROM departures WHERE student_id=99').get();
    cdb.close();
    ok('v21->v22 user_version===22、新列与联合索引全在位且老记录默认回填无损',
      uv === 22 &&
      ptCols.has('patrol_type') && ptCols.has('class_name') &&
      plCols.has('patrol_type') && plCols.has('class_name') &&
      depCols.has('deduct_hygiene') &&
      idxs.has('idx_patrol_tasks_type_cls') && idxs.has('idx_patrol_logs_type_cls') &&
      oldTask && oldTask.patrol_type === 'campus' && oldTask.class_name === '' &&
      oldDep && oldDep.deduct_hygiene === 0 && oldDep.refund === 200,
      JSON.stringify({ uv, oldTask, oldDep }));
  } finally {
    await stopServer(migProc.srv);
    try { fs.rmSync(migDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch {}
  }

  // ================= 2-4. 主服务实例 =================
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lenen-v51-'));
  const proc = startServer(PORT, dataDir);
  try {
    if (!(await waitUp(BASE))) throw new Error('v5.1.0 主测试服务启动超时: ' + proc.getStderr());
    ok('服务启动日志确认版本 5.1.0 与 169 条路由',
      proc.getStdout().includes('路由 169 条') && proc.getStdout().includes('5.1.0'),
      proc.getStdout().trim());

    const adm = jar();
    await adm.call('POST', '/api/login', { username: 'admin', password: 'change-me-on-first-login' });
    await adm.call('POST', '/api/my/password', { old: 'change-me-on-first-login', new: 'AdminV51Pass!' });

    // 基础数据：校区 + 两班（带 class_code）
    const cpTD = (await adm.call('POST', '/api/campuses/save', { name: '通达校区' })).j.id;
    await adm.call('POST', '/api/classes/save', { name: '临床一班', campus_id: cpTD, class_code: 'LC01' });
    await adm.call('POST', '/api/classes/save', { name: '临床二班', campus_id: cpTD, class_code: 'LC02' });

    // 创建单班范围班主任（仅限临床一班）
    await adm.call('POST', '/api/positions/save', {
      name: '一班班主任',
      perms: ['student.view', 'student.edit', 'patrol.assign', 'patrol.record'],
      scope: { type: 'classes', classes: ['临床一班'] },
    });
    const pCls1 = (await adm.call('GET', '/api/positions')).j.positions.find(p => p.name === '一班班主任').id;
    const uCls1 = await adm.call('POST', '/api/users/add', { name: '王班主任', phone: '13900005101', position_id: pCls1 });
    const staffCls1 = jar();
    await staffCls1.call('POST', '/api/login', { username: '13900005101', password: uCls1.j.initpass });
    await staffCls1.call('POST', '/api/my/password', { old: uCls1.j.initpass, new: 'Cls1Pass1!' });

    // 创建纯财务账号（deposit.refund + fee.record，无 depart.process）
    await adm.call('POST', '/api/positions/save', {
      name: '纯财务出纳',
      perms: ['student.view', 'fee.record', 'deposit.refund'],
      scope: { type: 'all' },
    });
    const pFin = (await adm.call('GET', '/api/positions')).j.positions.find(p => p.name === '纯财务出纳').id;
    const uFin = await adm.call('POST', '/api/users/add', { name: '李出纳', phone: '13900005102', position_id: pFin });
    const staffFin = jar();
    await staffFin.call('POST', '/api/login', { username: '13900005102', password: uFin.j.initpass });
    await staffFin.call('POST', '/api/my/password', { old: uFin.j.initpass, new: 'FinPass1!' });

    // ================= 2. 班级巡查 vs 校园巡查分流与 3D 越权 =================
    console.log('2. 班级巡查 vs 校园巡查分流与 3D 越权拦截');
    const upPatrol = await adm.call('POST', '/api/media/upload', { data_url: TINY_PNG_DATA_URL, module: 'patrol', campus: '通达校区' });
    const mediaId = upPatrol.j.id;

    // 校园巡查任务与日志
    const tCampus = await adm.call('POST', '/api/patrols/task/save', {
      patrol_type: 'campus', campus: '通达校区', location: '大门安保岗', time_slot: '晚巡',
    });
    const lCampus = await adm.call('POST', '/api/patrols/log/submit', {
      task_id: tCampus.j.id, content: '校园外围正常', result: 'normal', media_id: mediaId,
    });
    ok('校园巡查任务创建与日志继承 patrol_type=campus 成功',
      tCampus.status === 200 && tCampus.j.task.patrol_type === 'campus' &&
      lCampus.status === 200,
      JSON.stringify({ t: tCampus.status, l: lCampus.status }));

    // 一班班主任建本班班级巡查（不传 campus 与 location -> 自动补全 通达校区 / 临床一班）
    const tCls1 = await staffCls1.call('POST', '/api/patrols/task/save', {
      patrol_type: 'class', class_name: '临床一班', time_slot: '早读',
    });
    const lCls1 = await staffCls1.call('POST', '/api/patrols/log/submit', {
      task_id: tCls1.j.id, content: '早读秩序良好', result: 'normal', media_id: mediaId,
    });
    ok('单班班主任创建本班班级巡查 200 且自动补齐校区与地点',
      tCls1.status === 200 && tCls1.j.task.patrol_type === 'class' &&
      tCls1.j.task.campus === '通达校区' && tCls1.j.task.location === '临床一班' &&
      lCls1.status === 200,
      JSON.stringify({ t: tCls1.j, l: lCls1.j }));

    // 跨班越权拦截：一班班主任操作/查询临床二班全部 403
    const tCls2Deny = await staffCls1.call('POST', '/api/patrols/task/save', {
      patrol_type: 'class', class_name: '临床二班', time_slot: '早读',
    });
    const lCls2Deny = await staffCls1.call('POST', '/api/patrols/log/submit', {
      patrol_type: 'class', class_name: '临床二班', content: '越权巡查', result: 'normal', media_id: mediaId,
    });
    const qCls2Deny = await staffCls1.call('GET', '/api/patrols/list?patrol_type=class&class_name=' + encodeURIComponent('临床二班'));
    const qCls1Ok = await staffCls1.call('GET', '/api/patrols/list?patrol_type=class&class_name=' + encodeURIComponent('临床一班'));
    ok('班级巡查 3D 隔离：本班 200、跨班查/建/提交全返回 403',
      qCls1Ok.status === 200 && qCls1Ok.j.tasks.length === 1 && qCls1Ok.j.logs.length === 1 &&
      tCls2Deny.status === 403 && lCls2Deny.status === 403 && qCls2Deny.status === 403,
      JSON.stringify({ q1: qCls1Ok.status, t2: tCls2Deny.status, l2: lCls2Deny.status, q2: qCls2Deny.status }));

    // 分流查询校验：patrol_type=class vs campus 互不串扰
    const listClass = await adm.call('GET', '/api/patrols/list?patrol_type=class');
    const listCampus = await adm.call('GET', '/api/patrols/list?patrol_type=campus');
    const listAll = await adm.call('GET', '/api/patrols/list');
    ok('patrols/list 按 patrol_type=class 与 campus 严格分流且不传时全返回',
      listClass.j.tasks.every(t => t.patrol_type === 'class') && listClass.j.logs.every(l => l.patrol_type === 'class') && listClass.j.logs.length === 1 &&
      listCampus.j.tasks.every(t => t.patrol_type === 'campus') && listCampus.j.logs.every(l => l.patrol_type === 'campus') && listCampus.j.logs.length === 1 &&
      listAll.j.logs.length === 2,
      JSON.stringify({ cls: listClass.j.logs.length, camp: listCampus.j.logs.length, all: listAll.j.logs.length }));

    // ================= 3. POST /api/students/report-no/batch 三模式 =================
    console.log('3. 报到号批量编排三模式（fill_empty / resequence / manual）');
    const sLate = (await adm.call('POST', '/api/student/add', {
      name: '李晚', sex: '女', phone: '13951000002', campus: '通达校区', class_name: '临床一班', lodging: '走读', signup_at: '2026-12-05T08:00:00Z',
    })).j.student;
    const sEarly = (await adm.call('POST', '/api/student/add', {
      name: '张早', sex: '男', phone: '13951000001', campus: '通达校区', class_name: '临床一班', lodging: '走读', signup_at: '2026-12-01T08:00:00Z',
    })).j.student;
    const sKeep = (await adm.call('POST', '/api/student/add', {
      name: '王已有', sex: '男', phone: '13951000003', campus: '通达校区', class_name: '临床一班', lodging: '走读', signup_at: '2026-12-03T08:00:00Z', report_no: 'KEEP01',
    })).j.student;
    const sNoCls = (await adm.call('POST', '/api/student/add', {
      name: '赵无班', sex: '男', phone: '13951000004', campus: '通达校区', class_name: '', lodging: '走读',
    })).j.student;
    const sCls2 = (await adm.call('POST', '/api/student/add', {
      name: '孙二班', sex: '男', phone: '13951000005', campus: '通达校区', class_name: '临床二班', lodging: '走读', report_no: 'LC02001孙',
    })).j.student;
    // 造 1 名已离校学员（同属临床一班，先分宿转在训再办结离校），验证 fill_empty / resequence 均跳过已离校学员
    await adm.call('POST', '/api/dorms/save', {
      campus: '通达校区', building: '1号楼', floor: 4, room: '401', sex: '男', beds: 4, room_type: '4人间',
    });
    const d401 = (await adm.call('GET', '/api/dorms')).j.dorms.find(d => d.room === '401');
    const sDep = (await adm.call('POST', '/api/student/add', {
      name: '周已离', sex: '男', phone: '13951000006', campus: '通达校区', class_name: '临床一班', lodging: '住宿', room_type: '4人间', signup_at: '2026-11-01T08:00:00Z',
    })).j.student;
    await adm.call('POST', '/api/fees/set', { student_id: sDep.id, item: '学费', amount: 5000, paid: true, method: '微信' });
    await adm.call('POST', '/api/fees/set', { student_id: sDep.id, item: '住宿费', amount: 1800, paid: true, method: '微信' });
    await adm.call('POST', '/api/checkin/confirm', { student_id: sDep.id, phone: sDep.phone });
    await adm.call('POST', '/api/dorm/assign', { student_id: sDep.id, dorm_id: d401.id });
    await adm.call('POST', '/api/student/edit', { id: sDep.id, report_no: '' });
    await adm.call('POST', '/api/depart/start', { student_id: sDep.id });
    await adm.call('POST', '/api/depart/clean', { student_id: sDep.id, pass: true });
    await adm.call('POST', '/api/depart/refund', { student_id: sDep.id, refund: 0, sign_png: TINY_PNG_DATA_URL });

    // Mode 1: fill_empty（传 student_ids 包含一班 3 在读 + 无班 + 已离校）
    const fillRes = await adm.call('POST', '/api/students/report-no/batch', {
      mode: 'fill_empty',
      student_ids: [sLate.id, sEarly.id, sKeep.id, sNoCls.id, sDep.id],
    });
    const detEarly = (await adm.call('POST', '/api/student/detail', { id: sEarly.id })).j.student;
    const detLate = (await adm.call('POST', '/api/student/detail', { id: sLate.id })).j.student;
    const detKeep = (await adm.call('POST', '/api/student/detail', { id: sKeep.id })).j.student;
    const detDepAfter = (await adm.call('POST', '/api/student/detail', { id: sDep.id })).j.student;
    ok('fill_empty 按 signup_at 顺序补空号且跳过已有/未分班/已离校学员',
      fillRes.status === 200 && fillRes.j.updated === 2 &&
      fillRes.j.skipped_existing === 1 && fillRes.j.skipped_no_class === 1 &&
      detEarly.report_no === 'LC01001张' && detLate.report_no === 'LC01002李' &&
      detKeep.report_no === 'KEEP01' && detDepAfter.report_no === '',
      JSON.stringify({ fill: fillRes.j, early: detEarly.report_no, late: detLate.report_no, keep: detKeep.report_no, dep: detDepAfter.report_no }));

    // Mode 2: resequence（整班重排：按 signup_at 张早(12-01) -> 王已有(12-03) -> 李晚(12-05)，忽略已离校周已离）
    const reseqRes = await adm.call('POST', '/api/students/report-no/batch', {
      mode: 'resequence', class_name: '临床一班',
    });
    const afterReseq = Object.fromEntries((reseqRes.j.items || []).map(x => [x.id, x.report_no]));
    ok('resequence 整班按报名序重排（LC01001张 / LC01002王 / LC01003李）',
      reseqRes.status === 200 && reseqRes.j.updated === 3 &&
      afterReseq[sEarly.id] === 'LC01001张' && afterReseq[sKeep.id] === 'LC01002王' && afterReseq[sLate.id] === 'LC01003李',
      JSON.stringify(reseqRes.j));

    // Mode 3: manual — 批内两人互换报到号成功
    const swapMan = await adm.call('POST', '/api/students/report-no/batch', {
      mode: 'manual',
      items: [
        { id: sEarly.id, report_no: 'LC01003李' },
        { id: sLate.id, report_no: 'LC01001张' },
      ],
    });
    const earlySwapped = (await adm.call('POST', '/api/student/detail', { id: sEarly.id })).j.student.report_no;
    const lateSwapped = (await adm.call('POST', '/api/student/detail', { id: sLate.id })).j.student.report_no;
    ok('manual 同批两生互换报到号成功 200',
      swapMan.status === 200 && swapMan.j.updated === 2 &&
      earlySwapped === 'LC01003李' && lateSwapped === 'LC01001张',
      JSON.stringify({ status: swapMan.status, earlySwapped, lateSwapped }));

    // Mode 3: manual — 与库中其他在读生冲突返回 409 DUPLICATE_REPORT_NO
    const dupMan = await adm.call('POST', '/api/students/report-no/batch', {
      mode: 'manual',
      items: [{ id: sEarly.id, report_no: 'LC02001孙' }],
    });
    const dupInBatch = await adm.call('POST', '/api/students/report-no/batch', {
      mode: 'manual',
      items: [
        { id: sEarly.id, report_no: 'SAME999' },
        { id: sLate.id, report_no: 'SAME999' },
      ],
    });
    ok('manual 报到号冲突（库冲突与批内冲突）均返回 409 DUPLICATE_REPORT_NO',
      dupMan.status === 409 && dupMan.j && dupMan.j.code === 'DUPLICATE_REPORT_NO' &&
      dupInBatch.status === 409 && dupInBatch.j && dupInBatch.j.code === 'DUPLICATE_REPORT_NO',
      JSON.stringify({ db: dupMan.j, batch: dupInBatch.j }));

    // 单班班主任跨班越权调 report-no/batch 全返回 403
    const rnDenyFill = await staffCls1.call('POST', '/api/students/report-no/batch', { mode: 'fill_empty', class_name: '临床二班' });
    const rnDenyReseq = await staffCls1.call('POST', '/api/students/report-no/batch', { mode: 'resequence', class_name: '临床二班' });
    const rnDenyMan = await staffCls1.call('POST', '/api/students/report-no/batch', { mode: 'manual', items: [{ id: sCls2.id, report_no: 'HACK01' }] });
    ok('单班班主任跨班调用 report-no/batch 三模式全被拒绝 403',
      rnDenyFill.status === 403 && rnDenyReseq.status === 403 && rnDenyMan.status === 403,
      JSON.stringify({ f: rnDenyFill.status, r: rnDenyReseq.status, m: rnDenyMan.status }));

    // ================= 4. 纯财务账号离校退费队列 + deduct_hygiene 独立核算 =================
    console.log('4. 纯财务离校退费权限与宿舍卫生扣款 deduct_hygiene 独立核算');
    const sRef = (await adm.call('POST', '/api/student/add', {
      name: '钱退费', sex: '男', phone: '13951000010', campus: '通达校区', class_name: '临床一班', lodging: '住宿', room_type: '4人间',
    })).j.student;
    await adm.call('POST', '/api/fees/set', { student_id: sRef.id, item: '学费', amount: 8000, paid: true, method: '微信' });
    await adm.call('POST', '/api/fees/set', { student_id: sRef.id, item: '住宿费', amount: 1800, paid: true, method: '微信' });
    await adm.call('POST', '/api/fees/set', { student_id: sRef.id, item: '押金', amount: 200, paid: true, method: '现金' });
    await adm.call('POST', '/api/checkin/confirm', { student_id: sRef.id, phone: sRef.phone });
    await adm.call('POST', '/api/dorm/assign', { student_id: sRef.id, dorm_id: d401.id });
    await adm.call('POST', '/api/depart/start', { student_id: sRef.id });

    // 查房验收登记：资产损坏 30 + 宿舍卫生扣款 20 -> total_deduct=50, suggested_refund=150
    const inspRes = await adm.call('POST', '/api/depart/inspect', {
      student_id: sRef.id,
      items: {
        doors: { ok: false, note: '门锁松动', deduct: 30 },
        hygiene: { ok: false, note: '垃圾未清', deduct: 20 },
      },
      deduct_hygiene: 20,
      clean_ok: true,
    });
    ok('depart/inspect 独立核算 deduct_hygiene=20 并计入总扣款(50)与建议退费(150)',
      inspRes.status === 200 && inspRes.j.deduct_damage === 30 && inspRes.j.deduct_hygiene === 20 &&
      inspRes.j.total_deduct === 50 && inspRes.j.suggested_refund === 150,
      JSON.stringify(inspRes.j));

    // 纯财务账号（无 depart.process）调 GET /api/depart/list?refund_state=pending 与 POST /api/depart/detail
    const finPend = await staffFin.call('GET', '/api/depart/list?refund_state=pending');
    const finRow = (finPend.j && finPend.j.students || []).find(s => s.id === sRef.id);
    ok('纯财务账号 GET /api/depart/list?refund_state=pending 200，含 deduct_hygiene 与 summary',
      finPend.status === 200 && finRow && finRow.deduct_hygiene === 20 && finRow.deduct_total === 50 &&
      finPend.j.summary && finPend.j.summary.pending_refund_count >= 1,
      JSON.stringify({ status: finPend.status, row: finRow, summary: finPend.j && finPend.j.summary }));

    const finDet = await staffFin.call('POST', '/api/depart/detail', { student_id: sRef.id });
    ok('纯财务账号调用 POST /api/depart/detail 返回 200 且含 deduct_hygiene',
      finDet.status === 200 && finDet.j && finDet.j.departure && finDet.j.departure.deduct_hygiene === 20,
      JSON.stringify({ status: finDet.status, departure: finDet.j && finDet.j.departure }));

    // 仅存在 deduct_hygiene > 0（其余扣款全 0）时，调用 POST /api/depart/cancel 被 400 拦截
    const sHygOnly = (await adm.call('POST', '/api/student/add', {
      name: '卫扣拦撤', sex: '男', phone: '13951000011', campus: '通达校区', class_name: '临床一班', lodging: '住宿', room_type: '4人间',
    })).j.student;
    await adm.call('POST', '/api/fees/set', { student_id: sHygOnly.id, item: '学费', amount: 8000, paid: true, method: '微信' });
    await adm.call('POST', '/api/fees/set', { student_id: sHygOnly.id, item: '住宿费', amount: 1800, paid: true, method: '微信' });
    await adm.call('POST', '/api/checkin/confirm', { student_id: sHygOnly.id, phone: sHygOnly.phone });
    await adm.call('POST', '/api/dorm/assign', { student_id: sHygOnly.id, dorm_id: d401.id });
    await adm.call('POST', '/api/depart/start', { student_id: sHygOnly.id });
    await adm.call('POST', '/api/depart/inspect', {
      student_id: sHygOnly.id,
      items: { hygiene: { ok: false, note: '仅卫生未清', deduct: 15 } },
      deduct_hygiene: 15,
      clean_ok: false,
    });
    const cancelHygDeny = await adm.call('POST', '/api/depart/cancel', { student_id: sHygOnly.id });
    ok('仅存在 deduct_hygiene > 0 时调用 POST /api/depart/cancel 被 400 拦截',
      cancelHygDeny.status === 400,
      JSON.stringify({ status: cancelHygDeny.status, j: cancelHygDeny.j }));

    // 超额退费拦截（160 > 200 - 50 = 150 -> 400）
    const overRef = await staffFin.call('POST', '/api/depart/refund', {
      student_id: sRef.id, refund: 160, sign_png: TINY_PNG_DATA_URL,
    });
    ok('考虑 deduct_hygiene 后超额退费(160>150)被拦截 400',
      overRef.status === 400,
      JSON.stringify({ status: overRef.status, j: overRef.j }));

    // 正常退费 150 成功，refund_state=done 列表包含该生
    const okRef = await staffFin.call('POST', '/api/depart/refund', {
      student_id: sRef.id, refund: 150, refund_note: '扣资产30+卫生20', sign_png: TINY_PNG_DATA_URL,
    });
    const finDone = await staffFin.call('GET', '/api/depart/list?refund_state=done');
    ok('纯财务账号结清退费 150 成功且 refund_state=done 同步计入',
      okRef.status === 200 && finDone.status === 200 &&
      (finDone.j.students || []).some(s => s.id === sRef.id && s.refund_ok === true && s.deduct_hygiene === 20) &&
      finDone.j.summary && finDone.j.summary.refunded_count >= 2,
      JSON.stringify({ okRef: okRef.status, summary: finDone.j && finDone.j.summary }));

    // ================= 5. 前端新增模块导出、品牌与静态安全红线 =================
    console.log('5. 前端新增模块导出完整性、乐恩教育品牌与静态安全红线');
    const idxHtml = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
    const campusHubSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'campus_hub.js'), 'utf8');
    const classHubSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'class_hub.js'), 'utf8');
    const ccSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'campuses_classes.js'), 'utf8');
    const postOpsSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'post_ops.js'), 'utf8');
    const invSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'inventory_office_water.js'), 'utf8');
    const adminSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'admin.js'), 'utf8');
    const mainSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'main.js'), 'utf8');

    ok('index.html 品牌为「乐恩教育」且 6 大前端模块导出签名完整',
      idxHtml.includes('乐恩教育') &&
      /export\s+async\s+function\s+campusHub\s*\(/.test(campusHubSrc) &&
      /export\s+async\s+function\s+classHub\s*\(/.test(classHubSrc) &&
      /export\s+.*openCampusDialog/.test(ccSrc) && /export\s+.*openClassDialog/.test(ccSrc) &&
      /export\s+async\s+function\s+renderClassPatrol\s*\(/.test(postOpsSrc) &&
      /export\s+async\s+function\s+renderOfficeLoans\s*\(/.test(invSrc) &&
      /export\s+async\s+function\s+renderCampusCards\s*\(/.test(invSrc) &&
      /export\s+.*adminHub/.test(adminSrc) &&
      mainSrc.includes('nav-tree') && mainSrc.includes('unhandledrejection') && mainSrc.includes('openCommandPalette'));

    const jsFiles = walkJsFiles(path.join(ROOT, 'public', 'js'));
    const innerHtmlHits = [];
    const storageHits = [];
    const verHits = [];
    const nullChildHits = [];
    for (const f of jsFiles) {
      const rel = path.relative(ROOT, f);
      const src = fs.readFileSync(f, 'utf8');
      if (/\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML|document\.write\s*\(/.test(src)) innerHtmlHits.push(rel);
      const base = path.basename(f);
      if (base !== 'api.js' && base !== 'theme-init.js' && /\b(?:localStorage|sessionStorage)\b/.test(src)) {
        storageHits.push(rel);
      }
      if (/from\s+['"]\.\.?\/[^'"]+\?v=/.test(src)) verHits.push(rel);
      if (/replaceChildren\([^)]*(?:,\s*null\b|\(\s*null\s*[,)])/.test(src)) nullChildHits.push(rel);
    }
    const clsSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'classrooms.js'), 'utf8');
    const ckSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'checkin.js'), 'utf8');
    ok('全仓 public/js 严守零 .innerHTML、零裸 storage、零相对 ?v=、零 replaceChildren(null) 与零「影院」',
      innerHtmlHits.length === 0 && storageHits.length === 0 && verHits.length === 0 &&
      nullChildHits.length === 0 && !clsSrc.includes('影院') && !ckSrc.includes('影院'),
      JSON.stringify({ innerHtmlHits, storageHits, verHits, nullChildHits }));

    console.log(`\nv5.1.0 专项回归完成：${pass} 通过 / ${fail} 失败`);
  } finally {
    await stopServer(proc.srv);
    try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch {}
  }
  process.exit(fail ? 1 : 0);
})();
