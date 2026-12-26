'use strict';
/* 乐恩教育 v5.2.0 四级树分校区/分班、多分区自动过道建教室与指定列一条龙接排专项回归测试：
 * 1. DB v22 -> v23 幂等无损迁移（students 补 source_class/recruit_director，student_fields 预置增至 20 项，老生数据零丢失）
 * 2. 导入模板含「班级（生源学校）」与「招生主管」+ 双行合并表头导入绝不混淆乐恩「班级」+ 动态必填规则校验
 * 3. 多分区创建教室（A区3列 / B区2列 / C区4列 + insert_aisles: true，10排）：物理 11 列、第 4/7 列全过道、col_meta 连续逻辑列号 1..9
 * 4. POST /api/classroom/auto-seat mode='selected_to_cols' 一条龙接排：跳过损坏座、两批无缝接排、未缴费拦截、跨校区 403
 * 5. GET /api/classroom/export 双 Sheet XLSX（座位平面图 + 座位号明细表含班级(生源学校)/招生主管）与权限隔离
 * 6. 全仓前端静态安全红线检查
 */
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const zlib = require('node:zlib');

const ROOT = path.resolve(__dirname, '..');
const { makeXlsx, parseSpreadsheet } = require(path.join(ROOT, 'lib', 'xlsxmini'));
const PORT = 8840;
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${detail !== undefined ? '  --> ' + detail : ''}`); }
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

function readZipEntries(buf) {
  const entries = new Map();
  let off = 0;
  while (off + 30 <= buf.length && buf.readUInt32LE(off) === 0x04034b50) {
    const method = buf.readUInt16LE(off + 8);
    const compSize = buf.readUInt32LE(off + 18);
    const nameLen = buf.readUInt16LE(off + 26);
    const extraLen = buf.readUInt16LE(off + 28);
    const name = buf.subarray(off + 30, off + 30 + nameLen).toString('utf8');
    const dataStart = off + 30 + nameLen + extraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    const data = method === 8 ? zlib.inflateRawSync(raw) : raw;
    entries.set(name, data.toString('utf8'));
    off = dataStart + compSize;
  }
  return entries;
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
  // ================= 1. DB v22 -> v23 幂等无损迁移 =================
  console.log('1. DB v22 -> v23 幂等无损迁移');
  const migDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lenen-v52-mig-'));
  const migDbPath = path.join(migDir, 'lenen.db');
  const mdb = new DatabaseSync(migDbPath);
  const oldSalt = crypto.randomBytes(16).toString('hex');
  const oldPw = `${oldSalt}:${crypto.scryptSync('OldV22Pass!', oldSalt, 32).toString('hex')}`;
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
    CREATE TABLE departures(student_id INTEGER PRIMARY KEY, clean_ok INTEGER DEFAULT 0, clean_note TEXT DEFAULT '', clean_by TEXT DEFAULT '', refund REAL DEFAULT 0, refund_note TEXT DEFAULT '', done INTEGER DEFAULT 0, at TEXT, by TEXT DEFAULT '', inspect_json TEXT NOT NULL DEFAULT '{}', deduct_key REAL NOT NULL DEFAULT 0, deduct_damage REAL NOT NULL DEFAULT 0, deduct_supply REAL NOT NULL DEFAULT 0, deduct_hygiene INTEGER NOT NULL DEFAULT 0, receipt_signed INTEGER NOT NULL DEFAULT 0, receipt_note TEXT NOT NULL DEFAULT '', sign_png TEXT NOT NULL DEFAULT '', dorm_snapshot TEXT NOT NULL DEFAULT '');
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
    CREATE TABLE patrol_tasks(id INTEGER PRIMARY KEY AUTOINCREMENT, campus TEXT NOT NULL DEFAULT '', patrol_type TEXT NOT NULL DEFAULT 'campus', class_name TEXT NOT NULL DEFAULT '', location TEXT NOT NULL, time_slot TEXT NOT NULL DEFAULT '', schedule_date TEXT NOT NULL DEFAULT '', assignee_id INTEGER DEFAULT NULL, assignee_name TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending', created_by TEXT DEFAULT '', created_at TEXT NOT NULL);
    CREATE TABLE patrol_logs(id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER DEFAULT NULL, campus TEXT NOT NULL DEFAULT '', patrol_type TEXT NOT NULL DEFAULT 'campus', class_name TEXT NOT NULL DEFAULT '', location TEXT NOT NULL, time_slot TEXT NOT NULL DEFAULT '', content TEXT NOT NULL, result TEXT NOT NULL DEFAULT 'normal', media_id INTEGER DEFAULT NULL, escalated_type TEXT NOT NULL DEFAULT '', escalated_id INTEGER DEFAULT NULL, patroller_id INTEGER DEFAULT NULL, patroller_username TEXT NOT NULL DEFAULT '', patroller_name TEXT NOT NULL DEFAULT '', patrol_at TEXT NOT NULL);
    CREATE TABLE student_fields(id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT UNIQUE NOT NULL, label TEXT NOT NULL, field_type TEXT NOT NULL DEFAULT 'text', options_json TEXT NOT NULL DEFAULT '[]', rule TEXT NOT NULL DEFAULT 'optional', category TEXT NOT NULL DEFAULT 'import', is_builtin INTEGER NOT NULL DEFAULT 0, sort_order INTEGER NOT NULL DEFAULT 0, updated_at TEXT);
    PRAGMA user_version = 22;
  `);
  mdb.prepare('INSERT INTO positions(id,name,perms,scope,system,created_at) VALUES(?,?,?,?,?,?)')
    .run(1, '校长', '[]', '{"type":"all"}', 1, '2026-12-25T00:00:00Z');
  mdb.prepare('INSERT INTO users(id,username,name,phone,pass,position_id,status,must_change,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(1, 'admin', '校长', '', oldPw, 1, 'active', 0, '2026-12-25T00:00:00Z');
  mdb.prepare('INSERT INTO students(id,name,sex,phone,campus,class_name,status,created_at,created_by) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(88, '老生V22', '女', '13900008888', '北一校区', '旧班', '在训', '2026-12-25T00:00:00Z', 'admin');
  const v21Keys = [
    ['name', '姓名', 'import', 1], ['course_type', '课型', 'import', 2], ['sex', '性别', 'import', 3],
    ['ethnicity', '民族', 'import', 4], ['school', '学校', 'import', 5], ['orig_major', '原专业', 'import', 6],
    ['grade', '年级', 'import', 7], ['major', '报考专业', 'import', 8], ['phone', '本人电话', 'import', 9],
    ['contact2_phone', '家长电话', 'import', 10], ['signup_at', '报名时间', 'import', 11], ['lodging', '是否住宿', 'import', 12],
    ['room_type', '房型', 'import', 13], ['face_deposit', '面授定金（元）', 'import', 14], ['face_audit', '面授审查', 'import', 15],
    ['idcard', '身份证号', 'checkin', 16], ['health_status', '健康状况', 'checkin', 17], ['requests', '其它说明', 'checkin', 18],
  ];
  const insOld = mdb.prepare("INSERT INTO student_fields(key,label,field_type,options_json,rule,category,is_builtin,sort_order,updated_at) VALUES(?,?,'text','[]','optional',?,1,?,'2026-12-25T00:00:00Z')");
  for (const [k, l, cat, ord] of v21Keys) insOld.run(k, l, cat, ord);
  mdb.close();

  const migProc = startServer(PORT + 1, migDir);
  const migBase = `http://127.0.0.1:${PORT + 1}`;
  try {
    if (!(await waitUp(migBase))) throw new Error('v22->v23 迁移服务启动超时: ' + migProc.getStderr());
    const cdb = new DatabaseSync(migDbPath, { readOnly: true });
    const uv = cdb.prepare('PRAGMA user_version').get().user_version;
    const stuCols = new Set(cdb.prepare('PRAGMA table_info(students)').all().map(r => r.name));
    const s88 = cdb.prepare('SELECT id, name, source_class, recruit_director FROM students WHERE id=88').get();
    const sfRows = cdb.prepare('SELECT key, label, category, is_builtin FROM student_fields').all();
    cdb.close();
    const fSrc = sfRows.find(f => f.key === 'source_class');
    const fRec = sfRows.find(f => f.key === 'recruit_director');
    ok('v22->v23 user_version===23、students 补 source_class/recruit_director 且老生零丢失',
      uv === 23 && stuCols.has('source_class') && stuCols.has('recruit_director') &&
      s88 && s88.name === '老生V22' && s88.source_class === '' && s88.recruit_director === '',
      JSON.stringify({ uv, s88 }));
    ok('v22->v23 内置 student_fields 增至 20 项（含「班级（生源学校）」与「招生主管」）',
      sfRows.length === 20 && sfRows.every(f => f.is_builtin === 1) &&
      fSrc && fSrc.label === '班级（生源学校）' && fSrc.category === 'import' &&
      fRec && fRec.label === '招生主管' && fRec.category === 'import',
      JSON.stringify({ total: sfRows.length, fSrc, fRec }));
  } finally {
    await stopServer(migProc.srv);
    try { fs.rmSync(migDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch {}
  }

  // ================= 2-5. 主服务实例 =================
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lenen-v52-'));
  const proc = startServer(PORT, dataDir);
  try {
    if (!(await waitUp(BASE))) throw new Error('v5.2.0 主测试服务启动超时: ' + proc.getStderr());
    ok('服务启动日志确认版本 5.7.3 与 178 条路由',
      proc.getStdout().includes('路由 178 条') && proc.getStdout().includes('5.7.3'),
      proc.getStdout().trim());

    const adm = jar();
    await adm.call('POST', '/api/login', { username: 'admin', password: 'change-me-on-first-login' });
    await adm.call('POST', '/api/my/password', { old: 'change-me-on-first-login', new: 'AdminV52Pass!' });

    // 基础数据：2 校区 + 班级
    const cp1 = (await adm.call('POST', '/api/campuses/save', { name: '北一校区' })).j.id;
    const cp2 = (await adm.call('POST', '/api/campuses/save', { name: '廊坊校区' })).j.id;
    const cls1 = (await adm.call('POST', '/api/classes/save', { name: '2026集训1班', campus_id: cp1, class_code: 'LC01' })).j.id;

    // 廊坊校区单校区账号（测跨校区 403）
    await adm.call('POST', '/api/positions/save', {
      name: '廊坊排座员',
      perms: ['student.view', 'classroom.view', 'classroom.assign'],
      scope: { type: 'custom', campuses: ['廊坊校区'], classes: [], buildings: [], dorm_ids: [] },
    });
    const pLf = (await adm.call('GET', '/api/positions')).j.positions.find(p => p.name === '廊坊排座员').id;
    const uLf = await adm.call('POST', '/api/users/add', { name: '廊坊老师', phone: '13900005299', position_id: pLf });
    const staffLf = jar();
    await staffLf.call('POST', '/api/login', { username: '13900005299', password: uLf.j.initpass });
    await staffLf.call('POST', '/api/my/password', { old: uLf.j.initpass, new: 'LfPass123!' });

    // ================= 2. 模板下载 + 双行表头导入不混淆 + 动态规则校验 =================
    console.log('2. 模板下载、双行表头导入（不混淆生源校班级与乐恩班级）与动态必填规则');
    const sfRes = await adm.call('GET', '/api/student-fields');
    ok('全新库 GET /api/student-fields 含 20 项内置字段',
      sfRes.status === 200 && sfRes.j.fields.length === 20 &&
      sfRes.j.fields.some(f => f.key === 'source_class') &&
      sfRes.j.fields.some(f => f.key === 'recruit_director'));

    const tpl = await adm.call('GET', '/api/students/template');
    const tplRows = parseSpreadsheet('tpl.xlsx', tpl.buf.toString('base64'));
    const tplHdr = tplRows[0] || [];
    const tplImp = await adm.call('POST', '/api/students/import', { filename: 'tpl.xlsx', b64: tpl.buf.toString('base64') });
    ok('导入模板含「班级（生源学校）」与「招生主管」且示例行可直接导入',
      tpl.status === 200 && tplHdr.includes('班级（生源学校）') && tplHdr.includes('招生主管') &&
      tplImp.status === 200 && tplImp.j.ok >= 2 && tplImp.j.errors.length === 0,
      JSON.stringify({ hdr: tplHdr, imp: tplImp.j }));

    // 双行合并表头导入：同时含「班级（生源学校）」「班级」「招生主管」与「住宿费 -> 房型/金额」
    const dualXlsx = makeXlsx([
      ['2026乐恩集训生源表'],
      ['姓名', '性别', '生源学校', '班级（生源学校）', '报考专业', '本人电话', '招生主管', '是否住宿', '学费', '住宿费', '', '面授审查', '班级'],
      ['', '', '', '', '', '', '', '', '', '房型', '金额', '', ''],
      ['导入甲', '女', '石家庄医高专', '23护理1班', '护理学', '13952000001', '王主管', '住宿', '已交清', '4人间', '1500', '定金住宿费已交', '2026集训1班'],
      ['导入乙', '男', '石家庄医高专', '23影像2班', '医学影像', '13952000002', '李主管', '住宿', '已交清', '6人间', '1000', '定金住宿费已交', ''],
    ]);
    const impDual = await adm.call('POST', '/api/students/import', {
      filename: 'dual.xlsx', b64: dualXlsx.toString('base64'), default_campus: '北一校区',
    });
    const listAll = (await adm.call('GET', '/api/students?q=导入')).j.students;
    const stuA = listAll.find(s => s.name === '导入甲');
    const stuB = listAll.find(s => s.name === '导入乙');
    const filtBySrc = (await adm.call('GET', '/api/students?source_class=' + encodeURIComponent('23护理1班') + '&recruit_director=' + encodeURIComponent('王主管'))).j.students;
    ok('双行表头精准分离「班级（生源学校）」与乐恩「班级」并落库招生主管/房型金额',
      impDual.status === 200 && impDual.j.ok === 2 && impDual.j.errors.length === 0 &&
      stuA && stuA.source_class === '23护理1班' && stuA.class_name === '2026集训1班' &&
      stuA.recruit_director === '王主管' && Number(stuA.lodging_fee_target) === 1500 && stuA.room_type === '4人间' &&
      stuB && stuB.source_class === '23影像2班' && stuB.class_name === '' &&
      stuB.recruit_director === '李主管' && Number(stuB.lodging_fee_target) === 1000 &&
      filtBySrc.length === 1 && filtBySrc[0].id === stuA.id,
      JSON.stringify({ imp: impDual.j, stuA, stuB, filtLen: filtBySrc.length }));

    // 动态必填规则校验：将 recruit_director 设为 required -> 缺招生主管被拒 -> 恢复 optional
    const fRec = sfRes.j.fields.find(f => f.key === 'recruit_director');
    await adm.call('POST', '/api/student-fields/save', { id: fRec.id, rule: 'required' });
    const missRecImp = await adm.call('POST', '/api/students/import', {
      filename: 'miss_rec.xlsx',
      b64: makeXlsx([
        ['姓名', '性别', '本人电话', '班级（生源学校）'],
        ['缺主管生', '男', '13952000099', '23护理1班'],
      ]).toString('base64'),
    });
    await adm.call('POST', '/api/student-fields/save', { id: fRec.id, rule: 'optional' });
    ok('将「招生主管」设为必填后，导入缺失行被动态校验拦截',
      missRecImp.status === 200 && missRecImp.j.ok === 0 &&
      missRecImp.j.errors.length === 1 && /招生主管/.test(missRecImp.j.errors[0].msg),
      JSON.stringify(missRecImp.j));

    // ================= 3. 多分区创建教室 + 自动过道 + 连续逻辑列号 =================
    console.log('3. 多分区创建教室（A区3列 / B区2列 / C区4列 + 自动过道，10排）');
    const crRes = await adm.call('POST', '/api/classrooms/save', {
      campus: '北一校区',
      name: '一楼大阶梯',
      location: '教学楼1层',
      rows: 10,
      class_id: cls1,
      insert_aisles: true,
      zone_defs: [
        { name: 'A区', cols: 3, color: '#2563eb' },
        { name: 'B区', cols: 2, color: '#16a34a' },
        { name: 'C区', cols: 4, color: '#ea580c' },
      ],
    });
    const crId = crRes.j && crRes.j.id;
    const lay = (await adm.call('GET', `/api/classroom/layout?classroom_id=${crId}`)).j;
    const colMeta = lay.col_meta || [];
    const dispCols = colMeta.map(m => m.display_col);
    const aisle4Seats = (lay.seats || []).filter(s => s.c === 4);
    const aisle7Seats = (lay.seats || []).filter(s => s.c === 7);
    ok('多分区建教室物理 11 列、第 4/7 列全为 aisle、col_meta 逻辑列号连续 1..9',
      crRes.status === 200 && lay.classroom.cols === 11 && lay.classroom.rows === 10 &&
      colMeta.length === 11 &&
      JSON.stringify(dispCols) === JSON.stringify([1, 2, 3, 0, 4, 5, 0, 6, 7, 8, 9]) &&
      colMeta[3].is_aisle === true && colMeta[6].is_aisle === true &&
      aisle4Seats.length === 10 && aisle4Seats.every(s => s.status === 'aisle') &&
      aisle7Seats.length === 10 && aisle7Seats.every(s => s.status === 'aisle') &&
      lay.classroom.capacity === 90,
      JSON.stringify({ cols: lay.classroom && lay.classroom.cols, dispCols, cap: lay.classroom && lay.classroom.capacity }));

    // ================= 4. selected_to_cols 一条龙接排（跳坏座 + 两批无缝接排 + 门禁 + 跨校区403） =================
    console.log('4. selected_to_cols 一条龙接排与边界校验');
    // 在 A区 3列 第 1 排 (r=1, c=3) 标记 1 个 broken 损坏座
    const markBroken = await adm.call('POST', '/api/classroom/seats/batch-update', {
      classroom_id: crId,
      updates: [{ r: 1, c: 3, status: 'broken', note: '桌椅损坏' }],
    });
    ok('标记 A区 1排3列 为 broken 损坏座成功', markBroken.status === 200);

    // 准备第 1 批（护理学 3 人）+ 第 2 批（医学影像 3 人）+ 1 名未缴学员
    const addStu = async (name, major, srcCls, dir, signupAt, paid = true) => {
      const st = (await adm.call('POST', '/api/student/add', {
        name, sex: '女', phone: '1395210' + String(Math.floor(1000 + Math.random() * 8999)),
        campus: '北一校区', class_name: '2026集训1班',
        school: '石家庄医高专', major, source_class: srcCls, recruit_director: dir,
        lodging: '走读', signup_at: signupAt,
      })).j.student;
      if (paid) {
        await adm.call('POST', '/api/fees/set', { student_id: st.id, item: '学费', amount: 8000, paid: true, method: '微信' });
      }
      return st;
    };
    const n1 = await addStu('护甲', '护理学', '23护理1班', '王主管', '2026-12-01T08:00:00Z', true);
    const n2 = await addStu('护乙', '护理学', '23护理1班', '王主管', '2026-12-02T08:00:00Z', true);
    const n3 = await addStu('护丙', '护理学', '23护理2班', '王主管', '2026-12-03T08:00:00Z', true);
    const y1 = await addStu('影甲', '医学影像', '23影像1班', '李主管', '2026-12-04T08:00:00Z', true);
    const y2 = await addStu('影乙', '医学影像', '23影像1班', '李主管', '2026-12-05T08:00:00Z', true);
    const y3 = await addStu('影丙', '医学影像', '23影像2班', '李主管', '2026-12-06T08:00:00Z', true);
    const unpaidStu = await addStu('未缴生', '护理学', '23护理3班', '王主管', '2026-11-01T08:00:00Z', false);

    // 故意乱序传入第 1 批 [n3, n1, n2]，指定 cols: [2, 3] -> 须按 signup_at 落入 (1,2), (2,2), (2,3)（跳过坏座 (1,3)）
    const batch1 = await adm.call('POST', '/api/classroom/auto-seat', {
      classroom_id: crId,
      mode: 'selected_to_cols',
      student_ids: [n3.id, n1.id, n2.id],
      cols: [2, 3],
      only_paid: true,
    });
    const b1Pos = Object.fromEntries((batch1.j.assignments || []).map(a => [a.name, `${a.r}-${a.c}`]));
    ok('第 1 批 selected_to_cols 按报名序坐前排并自动跳过 (1,3) 损坏座',
      batch1.status === 200 && batch1.j.assigned === 3 &&
      b1Pos['护甲'] === '1-2' && b1Pos['护乙'] === '2-2' && b1Pos['护丙'] === '2-3',
      JSON.stringify({ status: batch1.status, b1Pos }));

    // 第 2 批 [y3, y1, y2] 同样指定 cols: [2, 3] -> 须从 (3,2), (3,3), (4,2) 无缝一条龙接排
    const batch2 = await adm.call('POST', '/api/classroom/auto-seat', {
      classroom_id: crId,
      mode: 'selected_to_cols',
      student_ids: [y3.id, y1.id, y2.id],
      cols: [2, 3],
      only_paid: true,
    });
    const b2Pos = Object.fromEntries((batch2.j.assignments || []).map(a => [a.name, `${a.r}-${a.c}`]));
    const layAfter = (await adm.call('GET', `/api/classroom/layout?classroom_id=${crId}`)).j;
    const occByRC = Object.fromEntries(
      layAfter.seats.filter(s => s.occupant).map(s => [`${s.r}-${s.c}`, s.occupant.name])
    );
    ok('第 2 批 selected_to_cols 从 (3,2) 无缝一条龙接排，零覆盖零空洞',
      batch2.status === 200 && batch2.j.assigned === 3 &&
      b2Pos['影甲'] === '3-2' && b2Pos['影乙'] === '3-3' && b2Pos['影丙'] === '4-2' &&
      occByRC['1-2'] === '护甲' && occByRC['2-2'] === '护乙' && occByRC['2-3'] === '护丙' &&
      occByRC['3-2'] === '影甲' && occByRC['3-3'] === '影乙' && occByRC['4-2'] === '影丙',
      JSON.stringify({ b2Pos, occByRC }));

    // 未缴费门禁 + 跨校区 403
    const unpaidSkip = await adm.call('POST', '/api/classroom/auto-seat', {
      classroom_id: crId, mode: 'selected_to_cols', student_ids: [unpaidStu.id], cols: [2, 3], only_paid: true,
    });
    const unpaidBlock = await adm.call('POST', '/api/classroom/auto-seat', {
      classroom_id: crId, mode: 'selected_to_cols', student_ids: [unpaidStu.id], cols: [2, 3], only_paid: false,
    });
    const cross403 = await staffLf.call('POST', '/api/classroom/auto-seat', {
      classroom_id: crId, mode: 'selected_to_cols', student_ids: [n1.id], cols: [5], only_paid: true,
    });
    ok('selected_to_cols 未缴费跳过/强排 400 拦截，且跨校区排座返回 403',
      unpaidSkip.status === 200 && unpaidSkip.j.assigned === 0 && unpaidSkip.j.skipped_unpaid === 1 &&
      unpaidBlock.status === 400 && cross403.status === 403,
      JSON.stringify({ skip: unpaidSkip.j, blk: unpaidBlock.status, c403: cross403.status }));

    // ================= 5. 双 Sheet 座位表 Excel 导出与权限隔离 =================
    console.log('5. 教室座位表双 Sheet XLSX 导出与跨校区拦截');
    const expOk = await adm.call('GET', `/api/classroom/export?classroom_id=${crId}`);
    const exp403 = await staffLf.call('GET', `/api/classroom/export?classroom_id=${crId}`);
    const zipEntries = expOk.status === 200 ? readZipEntries(expOk.buf) : new Map();
    const wbXml = zipEntries.get('xl/workbook.xml') || '';
    const s1Xml = zipEntries.get('xl/worksheets/sheet1.xml') || '';
    const s2Xml = zipEntries.get('xl/worksheets/sheet2.xml') || '';
    ok('GET /api/classroom/export 返回双 Sheet XLSX（座位平面图 + 座位号明细表）且跨校区 403',
      expOk.status === 200 && expOk.buf.subarray(0, 2).toString() === 'PK' &&
      wbXml.includes('座位平面图') && wbXml.includes('座位号明细表') &&
      s1Xml.includes('【讲台】') && s1Xml.includes('过道') && s1Xml.includes('[不可用]') && s1Xml.includes('护甲') &&
      s2Xml.includes('班级（生源学校）') && s2Xml.includes('招生主管') &&
      s2Xml.includes('23护理1班') && s2Xml.includes('王主管') && s2Xml.includes('影丙') &&
      exp403.status === 403,
      JSON.stringify({ st: expOk.status, st403: exp403.status, hasWb: wbXml.includes('座位平面图'), hasS2: s2Xml.includes('招生主管') }));

    // P2-1: 无 report.export 权限导出座位表时，本人电话自动中间 4 位脱敏
    await adm.call('POST', '/api/positions/save', {
      name: '教室只看员',
      perms: ['classroom.view'],
      scope: { type: 'all' },
    });
    const pView = (await adm.call('GET', '/api/positions')).j.positions.find(p => p.name === '教室只看员').id;
    const uView = await adm.call('POST', '/api/users/add', { name: '只看师', phone: '13900005288', position_id: pView });
    const staffView = jar();
    await staffView.call('POST', '/api/login', { username: '13900005288', password: uView.j.initpass });
    await staffView.call('POST', '/api/my/password', { old: uView.j.initpass, new: 'ViewPass1!' });
    const expMasked = await staffView.call('GET', `/api/classroom/export?classroom_id=${crId}`);
    const s2Masked = expMasked.status === 200 ? (readZipEntries(expMasked.buf).get('xl/worksheets/sheet2.xml') || '') : '';
    ok('无 report.export 权限导出座位表时手机号自动脱敏（不含明文电话）',
      expMasked.status === 200 && /\d{3}\*{4}\d{4}/.test(s2Masked) && !s2Masked.includes(n1.phone),
      JSON.stringify({ st: expMasked.status, hasMask: /\d{3}\*{4}\d{4}/.test(s2Masked), leaked: s2Masked.includes(n1.phone) }));

    // v5.7.3: selected_to_cols 选定人数多于可用空座时（含 re_seat:true）直接拦截 400 SEATS_INSUFFICIENT，100% 保留原有座位零变更
    await adm.call('POST', '/api/classroom/seats/batch-update', {
      classroom_id: crId,
      updates: [2, 3, 4, 5, 6, 7, 8, 9, 10].map(r => ({ r, c: 1, status: 'broken', note: '限容测试' })),
    });
    const reSeatOver = await adm.call('POST', '/api/classroom/auto-seat', {
      classroom_id: crId,
      mode: 'selected_to_cols',
      student_ids: [n1.id, n2.id],
      cols: [1],
      re_seat: true,
      only_paid: true,
    });
    const layReSeat = (await adm.call('GET', `/api/classroom/layout?classroom_id=${crId}`)).j;
    const seatN1 = layReSeat.seats.find(s => s.occupant && s.occupant.student_id === n1.id);
    const seatN2 = layReSeat.seats.find(s => s.occupant && s.occupant.student_id === n2.id);
    ok('v5.7.3 selected_to_cols 选定人数(2)多于可用空座(1)整批拦截 400 SEATS_INSUFFICIENT 且原有座位 100% 保持不变',
      reSeatOver.status === 400 && reSeatOver.j && reSeatOver.j.code === 'SEATS_INSUFFICIENT' &&
      seatN1 && seatN1.r === 1 && seatN1.c === 2 &&
      seatN2 && seatN2.r === 2 && seatN2.c === 2,
      JSON.stringify({ res: reSeatOver.j, n1: seatN1 && [seatN1.r, seatN1.c], n2: seatN2 && [seatN2.r, seatN2.c] }));

    // ================= 5.5 v5.2.1 男女生宿舍分页面筛选与导出校验 =================
    console.log('5.5 v5.2.1 男女生宿舍分页面导出与自动分配性别隔离');
    await adm.call('POST', '/api/dorms/save', { campus: '东校区', building: '1号楼', floor: 1, room: '101', sex: '男', beds: 4 });
    await adm.call('POST', '/api/dorms/save', { campus: '东校区', building: '1号楼', floor: 2, room: '201', sex: '女', beds: 4 });
    const dmSheetM = await adm.call('GET', '/api/export/dorm-sheet?campus=%E4%B8%9C%E6%A0%A1%E5%8C%BA&sex=%E7%94%B7');
    const dmSheetF = await adm.call('GET', '/api/export/dorm-sheet?campus=%E4%B8%9C%E6%A0%A1%E5%8C%BA&sex=%E5%A5%B3');
    const hoSheetF = await adm.call('GET', '/api/export/handover-sheet?campus=%E4%B8%9C%E6%A0%A1%E5%8C%BA&sex=%E5%A5%B3');
    ok('dorm-sheet 与 handover-sheet 支持 sex=男/女 独立隔离且标题含性别',
      dmSheetM.status === 200 && dmSheetM.j.title.includes('男生宿舍分配表') && dmSheetM.j.rooms.length === 1 && dmSheetM.j.rooms[0].sex === '男' &&
      dmSheetF.status === 200 && dmSheetF.j.title.includes('女生宿舍分配表') && dmSheetF.j.rooms.length === 1 && dmSheetF.j.rooms[0].sex === '女' &&
      hoSheetF.status === 200 && hoSheetF.j.title.includes('女生宿舍交接清单') && hoSheetF.j.rooms.length === 1 && hoSheetF.j.rooms[0].sex === '女',
      JSON.stringify({ m: dmSheetM.j && dmSheetM.j.rooms.length, f: dmSheetF.j && dmSheetF.j.rooms.length, hf: hoSheetF.j && hoSheetF.j.rooms.length }));

    const autoDryF = await adm.call('POST', '/api/dorm/auto', { campus: '东校区', sex: '女', dry_run: true });
    ok('POST /api/dorm/auto 支持 sex=女 仅预分配女生宿舍',
      autoDryF.status === 200 && (autoDryF.j.details || []).every(x => x.sex === '女'),
      JSON.stringify(autoDryF.j));

    // v5.3.0: 考勤上报名单排除未到校「已导入」学员 + 无照片班级巡查允许电脑端提交
    const attUnarrived = await adm.call('GET', '/api/att-reports/roster?class_name=' + encodeURIComponent('临床1班'));
    const hasImportedInAtt = (attUnarrived.j && attUnarrived.j.roster || []).some(r => r.status === '已导入');
    const patrolTextOnly = await adm.call('POST', '/api/patrols/log/submit', {
      campus: '东校区', patrol_type: 'class', class_name: '临床1班', location: '临床1班', time_slot: '正课', content: '电脑端文字巡查正常', result: 'normal',
    });
    ok('v5.3.0 考勤上报排除未到校「已导入」学员且电脑端文字巡查(无照片)可提交 200',
      attUnarrived.status === 200 && !hasImportedInAtt && patrolTextOnly.status === 200,
      JSON.stringify({ attSt: attUnarrived.status, hasImportedInAtt, patSt: patrolTextOnly.status }));

    // ================= 6. 前端静态安全红线检查 =================
    console.log('6. 全仓前端静态安全红线检查');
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
    const prSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'print.js'), 'utf8');
    const stuSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'students.js'), 'utf8');
    const mainSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'main.js'), 'utf8');
    const dormSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'dorm.js'), 'utf8');
    ok('全仓 public/js 零 .innerHTML/裸 storage/?v=/replaceChildren(null)/影院，且含男女分宿与直接标不可用座钩子',
      innerHtmlHits.length === 0 && storageHits.length === 0 && verHits.length === 0 &&
      nullChildHits.length === 0 && !clsSrc.includes('影院') && !ckSrc.includes('影院') && !prSrc.includes('影院') &&
      stuSrc.includes('assign-tree-hub') && clsSrc.includes('selected_to_cols') && clsSrc.includes('openUnusableSeatDialog') &&
      prSrc.includes('pr-seat-zone-head') && mainSrc.includes('男生宿舍') && mainSrc.includes('女生宿舍') && dormSrc.includes('getScopedDorms'),
      JSON.stringify({ innerHtmlHits, storageHits, verHits, nullChildHits }));

    // v5.5.0: 身份证读卡器 CSP connect-src + idcard_reader.js 同源反代/PNA 零红错 + 单文件 EXE 安装包受保护下载
    const idxHtml = await fetch(BASE + '/');
    const cspHdr = idxHtml.headers.get('content-security-policy') || '';
    const readerJs = await fetch(BASE + '/js/idcard_reader.js?v=63');
    const readerJsText = await readerJs.text();
    ok('v5.7.3 入口 CSP 放行本地读卡助手 127.0.0.1:19196 且 idcard_reader.js?v=63 含同源反代与 PNA 零红错防线',
      cspHdr.includes('http://127.0.0.1:19196') && readerJs.status === 200 && readerJsText.includes('?v=63') &&
      readerJsText.includes('IS_PROXY_ORIGIN') && readerJsText.includes('PNA_BLOCKED'),
      JSON.stringify({ cspHdr, st: readerJs.status }));

    // 验证 /api/tools/idcard-reader-win 未登录 401、缺包返回 available:false & 404、放 EXE 后返回 available:true & 200 octet-stream
    const dlAnon = await fetch(BASE + '/api/tools/idcard-reader-win');
    const dlCheck0 = await adm.call('GET', '/api/tools/idcard-reader-win?check=1');
    const dlMiss = await adm.call('GET', '/api/tools/idcard-reader-win');
    const dlDir = path.join(dataDir, 'downloads');
    fs.mkdirSync(dlDir, { recursive: true });
    const fakeExe = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x54, 0x45, 0x53, 0x54]);
    fs.writeFileSync(path.join(dlDir, 'lenen-idcard-setup.exe'), fakeExe);
    const dlCheck1 = await adm.call('GET', '/api/tools/idcard-reader-win?check=1');
    const dlOk = await adm.call('GET', '/api/tools/idcard-reader-win');
    ok('v5.5.0 Windows 读卡助手单文件 EXE 下载接口鉴权(401)、探活(format=exe)与流式下载(200)均正常',
      dlAnon.status === 401 &&
      dlCheck0.status === 200 && dlCheck0.j.available === false &&
      dlMiss.status === 404 &&
      dlCheck1.status === 200 && dlCheck1.j.available === true && dlCheck1.j.format === 'exe' && dlCheck1.j.size === fakeExe.length &&
      dlOk.status === 200 && /octet-stream/.test(dlOk.headers.get('content-type') || ''),
      JSON.stringify({ anon: dlAnon.status, c0: dlCheck0.j, miss: dlMiss.status, c1: dlCheck1.j, ok: dlOk.status }));

    // v5.5.4: 验证 /api/tools/idcard-reader-android 未登录 401、缺包返回 available:false & 404、放 APK 后返回 available:true & 200 apk
    const apkAnon = await fetch(BASE + '/api/tools/idcard-reader-android');
    const apkCheck0 = await adm.call('GET', '/api/tools/idcard-reader-android?check=1');
    const apkMiss = await adm.call('GET', '/api/tools/idcard-reader-android');
    const fakeApk = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
    fs.writeFileSync(path.join(dlDir, 'lenen-idcard-android.apk'), fakeApk);
    const apkCheck1 = await adm.call('GET', '/api/tools/idcard-reader-android?check=1');
    const apkOk = await adm.call('GET', '/api/tools/idcard-reader-android');
    ok('v5.5.4 Android 读卡助手 APK 下载接口鉴权(401)、探活(format=apk)与流式下载(200)均正常',
      apkAnon.status === 401 &&
      apkCheck0.status === 200 && apkCheck0.j.available === false &&
      apkMiss.status === 404 &&
      apkCheck1.status === 200 && apkCheck1.j.available === true && apkCheck1.j.format === 'apk' && apkCheck1.j.size === fakeApk.length &&
      apkOk.status === 200 && /android\.package-archive/.test(apkOk.headers.get('content-type') || ''),
      JSON.stringify({ anon: apkAnon.status, c0: apkCheck0.j, miss: apkMiss.status, c1: apkCheck1.j, ok: apkOk.status }));

    // 预导入无身份证学员，通过读卡器传入 { idcard, name, sex } 自动唯一命中并标记 name_no_idcard
    const addNoId1 = await adm.call('POST', '/api/student/add', {
      name: '刷卡预导入甲', sex: '男', phone: '13800138901', campus: '东校区', class_name: '临床1班',
    });
    const lkUniq = await adm.call('POST', '/api/checkin/lookup', {
      idcard: '110105199901010016', name: '刷卡预导入甲', sex: '男',
    });
    // 再加一名同名无身份证学员，验证同名多候选不会误绑
    const addNoId2 = await adm.call('POST', '/api/student/add', {
      name: '刷卡预导入甲', sex: '男', phone: '13800138902', campus: '东校区', class_name: '临床1班',
    });
    const lkMulti = await adm.call('POST', '/api/checkin/lookup', {
      idcard: '110105199901010016', name: '刷卡预导入甲', sex: '男',
    });
    const lkMiss = await adm.call('POST', '/api/checkin/lookup', {
      idcard: '110105199901010016', name: '库里不存在的人', sex: '男',
    });
    ok('v5.4.0 读卡器 lookup：单人无证预导入自动命中 name_no_idcard、同名多候选返回 multiple、无此人返回 found:false',
      addNoId1.status === 200 && addNoId2.status === 200 &&
      lkUniq.status === 200 && lkUniq.j.found === true && lkUniq.j.matched_by === 'name_no_idcard' && lkUniq.j.student.id === addNoId1.j.student.id &&
      lkMulti.status === 200 && lkMulti.j.found === false && lkMulti.j.multiple === true && lkMulti.j.matched_by === 'name_multiple' && lkMulti.j.matches.length === 2 &&
      lkMiss.status === 200 && lkMiss.j.found === false && !lkMiss.j.multiple,
      JSON.stringify({ lkUniq: lkUniq.j && lkUniq.j.matched_by, lkMulti: lkMulti.j && lkMulti.j.matched_by, lkMiss: lkMiss.j }));

    // ================= 7. v5.5.0 全功能测试报告 21 项缺陷回归验收 =================
    console.log('7. v5.5.0 专项回归（审计串显隔离 / 侧栏收起样式 / 校园卡与报到号打卡 / 退费方式 / 短信教室兜底 / 手动备份审计）');
    // [H-1] 学员 #1 轨迹绝不混入同号实体（校区/班级/教室/岗位/员工 #1）的审计日志
    const det1 = await adm.call('POST', '/api/student/detail', { id: 1 });
    const badLeakActions = (det1.j && Array.isArray(det1.j.audit) ? det1.j.audit : [])
      .map(a => a.action)
      .filter(act => ['校区保存', '班级保存', '教室保存', '建岗位', '改岗位', '建员工', '改员工', '宿舍新建', '修改设置'].includes(act));
    ok('[H-1] 学员 #1 轨迹零跨实体 ID 串显（不混入校区/班级/教室/岗位审计）',
      det1.status === 200 && badLeakActions.length === 0,
      JSON.stringify({ total: det1.j && det1.j.audit && det1.j.audit.length, badLeakActions }));

    // [H-2] CSS 侧栏收起强隐藏展开子菜单 + 大括号配对平衡 + 仅 1 个 @media print
    const cssSrc = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
    let braceDepth = 0;
    for (const ch of cssSrc) {
      if (ch === '{') braceDepth++;
      else if (ch === '}') braceDepth--;
    }
    const printMatches = cssSrc.match(/@media\s+print\s*\{/g) || [];
    ok('[H-2] style.css 含收起态强隐藏子菜单规则、括号零失衡且仅 1 个 @media print 块',
      cssSrc.includes('.shell.is-collapsed .nav-domain.expanded > .nav-sublist') &&
      braceDepth === 0 && printMatches.length === 1,
      JSON.stringify({ braceDepth, printBlocks: printMatches.length }));

    // [L-8] 考勤刷卡支持已绑定校园卡与报到号，非法乱码仍返回 400
    await adm.call('POST', '/api/dorms/save', {
      campus: '北一校区', building: 'QA女楼', floor: 1, room: '101', sex: '女', beds: 4,
    });
    const tapDormId = (await adm.call('GET', '/api/dorms')).j.dorms.find(d => d.building === 'QA女楼' && d.room === '101').id;
    const tapStu = (await adm.call('POST', '/api/student/add', {
      name: '刷卡考勤测试生', sex: '女', phone: '13800138955', campus: '北一校区', class_name: '2026集训1班',
      report_no: 'QA5501刷', lodging: '住宿',
    })).j.student;
    for (const [it, amt] of [['学费', 8000], ['住宿费', 1500], ['押金', 500]]) {
      await adm.call('POST', '/api/fees/set', { student_id: tapStu.id, item: it, amount: amt, paid: true, method: '微信' });
    }
    await adm.call('POST', '/api/checkin/confirm', {
      student_id: tapStu.id, idcard: '110105199905050023', name: '刷卡考勤测试生', phone: '13800138955',
      campus: '北一校区', class_name: '2026集训1班', lodging: '住宿',
      health_status: '良好', receipts: { signed: true, promise_no: 'CN-2026-088', deposit_receipt: true, dorm_receipt: true },
    });
    await adm.call('POST', '/api/dorm/assign', { student_id: tapStu.id, dorm_id: tapDormId });
    const wcIssue = await adm.call('POST', '/api/watercards/issue', {
      student_id: tapStu.id, card_no: 'WC-QA5501', campus: '北一校区',
    });
    const tapByCard = await adm.call('POST', '/api/att/tap', { idcard: 'WC-QA5501' });
    const tapByReport = await adm.call('POST', '/api/att/tap', { idcard: 'QA5501刷' });
    const tapBad = await adm.call('POST', '/api/att/tap', { idcard: 'unknown-garbage-999' });
    ok('[L-8] /api/att/tap 支持校园卡(首次打卡)与报到号(重复识别)，无效输入保持 400',
      wcIssue.status === 200 &&
      tapByCard.status === 200 && tapByCard.j.known === true && tapByCard.j.via === 'watercard' && !tapByCard.j.duplicate &&
      tapByReport.status === 200 && tapByReport.j.known === true && tapByReport.j.via === 'report_no' && tapByReport.j.duplicate === true &&
      tapBad.status === 400,
      JSON.stringify({ card: tapByCard.j, rep: tapByReport.j, bad: tapBad.status }));

    // [L-11] 短信预览未排具体座位时，{classroom} 自动回退显示班级绑定教室而非「暂未分配」
    const smsPv = await adm.call('POST', '/api/sms/preview', { student_id: tapStu.id });
    ok('[L-11] 短信预览在未排具体座位时自动回填班级绑定教室名',
      smsPv.status === 200 && smsPv.j.params && smsPv.j.params.classroom && smsPv.j.params.classroom !== '暂未分配',
      JSON.stringify(smsPv.j && smsPv.j.params));

    // [L-9] 离校退费持久化退费方式 refund_method 并在明细/列表回显
    const dsRes = await adm.call('POST', '/api/depart/start', { student_id: tapStu.id });
    const diRes = await adm.call('POST', '/api/depart/inspect', { student_id: tapStu.id, clean_ok: true, items: {} });
    const depRef = await adm.call('POST', '/api/depart/refund', {
      student_id: tapStu.id, refund: 500, refund_method: '微信', refund_note: '全额微信原路退回',
    });
    const depDet = await adm.call('POST', '/api/depart/detail', { student_id: tapStu.id });
    const depList = await adm.call('GET', '/api/depart/list?refund_state=done');
    const depRow = (depList.j && depList.j.students || []).find(x => x.id === tapStu.id);
    ok('[L-9] 离校退费保存并回显 refund_method（微信）',
      depRef.status === 200 &&
      depDet.status === 200 && depDet.j.departure && depDet.j.departure.refund_method === '微信' &&
      depRow && depRow.refund_method === '微信',
      JSON.stringify({ ds: dsRes.j, di: diRes.j, ref: depRef.j, det: depDet.j && depDet.j.departure && depDet.j.departure.refund_method }));

    // [L-1] 手动备份审计日志记录可读明细（非空 {}）
    const bakRes = await adm.call('POST', '/api/backups/create', {});
    const audRes = await adm.call('GET', '/api/audit?limit=20');
    const bakAud = (audRes.j && audRes.j.rows || []).find(r => r.action === '手动备份');
    ok('[L-1] 手动备份写入可读审计明细（含热备份体积，非 {}）',
      bakRes.status === 200 && bakAud && bakAud.detail && bakAud.detail.includes('热备份成功') && bakAud.detail !== '{}',
      JSON.stringify(bakAud));

    // ================= 8. v5.5.1 现场反馈 3 项专项回归 =================
    // (1) 分配班级仅显示对应校区班级（无跨校区 extraClsNames 回灌）
    ok('v5.5.1 分配班级采用严格校区过滤 getCampusScopedClasses 且无跨校区 extraClsNames 泄露',
      stuSrc.includes('getCampusScopedClasses') && !stuSrc.includes('extraClsNames'),
      'students.js campus-scoped class dropdown');

    // (2) 教室接口准确区分有效座位列 seat_cols 与整列过道 aisle_cols（5排×6列而非5排×7列）
    const roomsListRes = await adm.call('GET', '/api/classrooms');
    const roomSummary = (roomsListRes.j && roomsListRes.j.classrooms || []).find(r => r.id === crId);
    const roomLayCheck = (await adm.call('GET', `/api/classroom/layout?classroom_id=${crId}`)).j;
    ok('v5.5.1 教室卡片与布局准确区分 seat_cols(9) 与 aisle_cols(2)，不把过道混入有效列数',
      roomSummary && roomSummary.cols === 11 && roomSummary.seat_cols === 9 && roomSummary.aisle_cols === 2 &&
      roomLayCheck && roomLayCheck.classroom && roomLayCheck.classroom.seat_cols === 9 && roomLayCheck.classroom.aisle_cols === 2 &&
      clsSrc.includes('getEffectiveSeatCols') && clsSrc.includes('formatAisleBadge'),
      JSON.stringify({ sum: roomSummary && { cols: roomSummary.cols, seat_cols: roomSummary.seat_cols, aisle_cols: roomSummary.aisle_cols }, lay: roomLayCheck && roomLayCheck.classroom && { seat_cols: roomLayCheck.classroom.seat_cols, aisle_cols: roomLayCheck.classroom.aisle_cols } }));

    // (3) 纸质承诺书编号 promise_no 持久化回显 + 押金/住宿票据旁展示报到号
    const tapDet = await adm.call('POST', '/api/student/detail', { id: tapStu.id });
    ok('v5.5.1 纸质承诺书编号 promise_no 落盘回显且报到页票据行带报到号徽章',
      tapDet.status === 200 && tapDet.j.student && tapDet.j.student.receipts &&
      tapDet.j.student.receipts.promise_no === 'CN-2026-088' &&
      ckSrc.includes('promise-no-input') && ckSrc.includes('promise-report-badge'),
      JSON.stringify(tapDet.j && tapDet.j.student && tapDet.j.student.receipts));

    // (4) v5.5.4 排座全链路：过道后目标列选校2人排座（含1未缴返回 skipped_unpaid_students 明细 + 特批完成2人全部落座）+ 吸底确认栏与物理分区无误拦截
    const sSeatPaid = await addStu('排座已缴甲', '护理学', '23护理1班', '王主管', '2026-12-08T08:00:00Z', true);
    const sSeatUnpaid = await addStu('排座未缴乙', '护理学', '23护理1班', '王主管', '2026-12-07T08:00:00Z', false);
    // B区第1列位于第4列过道之后，即物理第5列（逻辑4列）
    const rPart = await adm.call('POST', '/api/classroom/auto-seat', {
      classroom_id: crId, mode: 'selected_to_cols', student_ids: [sSeatPaid.id, sSeatUnpaid.id], cols: [5], only_paid: true,
    });
    const rOv = await adm.call('POST', '/api/classroom/auto-seat', {
      classroom_id: crId, mode: 'selected_to_cols', student_ids: [sSeatUnpaid.id], cols: [5], only_paid: false,
      override_fee: true, override_reason: '先预排座位报到补交',
    });
    ok('v5.6.0 选学校+选过道后列排座：先排已缴并返回 skipped_unpaid_students 明细、特批接排第2人至2排，且前端含吸底/左侧确认栏',
      rPart.status === 200 && rPart.j.assigned === 1 && rPart.j.skipped_unpaid === 1 &&
      Array.isArray(rPart.j.skipped_unpaid_students) && rPart.j.skipped_unpaid_students[0].id !== null &&
      rPart.j.skipped_unpaid_students[0].name === '排座未缴乙' &&
      rPart.j.assignments[0].r === 1 && rPart.j.assignments[0].c === 5 &&
      rOv.status === 200 && rOv.j.assigned === 1 && rOv.j.assignments[0].r === 2 && rOv.j.assignments[0].c === 5 &&
      clsSrc.includes('seat-action-dock') && clsSrc.includes('seat-left-action') && clsSrc.includes('resolveBoundSchoolForCol'),
      JSON.stringify({ rPart: rPart.j, rOv: rOv.j }));

    // (5) v5.6.0 封训住宿标准价目（6/8人间 × 32/42天）双向校验 + 宿舍富裕禁混 / 最后尾房可混全链路
    const stdSave = await adm.call('POST', '/api/lodging-standards/save', {
      standards: [
        { room_type: '6人间', beds: 6, stay_days: 32, price: 800 },
        { room_type: '6人间', beds: 6, stay_days: 42, price: 1000 },
        { room_type: '8人间', beds: 8, stay_days: 32, price: 600 },
        { room_type: '8人间', beds: 8, stay_days: 42, price: 780 },
      ],
    });
    ok('v5.6.0 保存封训 6/8人间×32/42天 住宿标准价目表成功',
      stdSave.status === 200 && Array.isArray(stdSave.j.standards) && stdSave.j.standards.length === 4,
      JSON.stringify(stdSave.j));

    // 建新校区「封训分校」避免受前序宿舍干扰：2间6人间 + 1间8人间
    await adm.call('POST', '/api/campuses/save', { name: '封训分校' });
    await adm.call('POST', '/api/dorms/save', { campus: '封训分校', building: '集训楼', floor: 1, room: '101', sex: '男', beds: 6, room_type: '6人间' });
    await adm.call('POST', '/api/dorms/save', { campus: '封训分校', building: '集训楼', floor: 1, room: '102', sex: '男', beds: 6, room_type: '6人间' });
    await adm.call('POST', '/api/dorms/save', { campus: '封训分校', building: '集训楼', floor: 1, room: '103', sex: '男', beds: 8, room_type: '8人间' });

    const impCsv = [
      '姓名,性别,本人电话,校区,班级,学费,是否住宿,房型,住宿费-金额,面授审查',
      '封训甲32,男,13911110001,封训分校,,已交清,住宿,6人间,800,定金住宿费已交',
      '封训乙42,男,13911110002,封训分校,,已交清,住宿,六人间,1000,定金住宿费已交',
      '封训错价丙,男,13911110003,封训分校,,已交清,住宿,6人间,600,定金住宿费已交',
      '封训丁8床,男,13911110004,封训分校,,已交清,住宿,8人间42天,780,定金住宿费已交',
    ].join('\n');
    const impB64 = Buffer.from(impCsv, 'utf8').toString('base64');
    const impDry = await adm.call('POST', '/api/students/import', { filename: 'camp_lodging.csv', b64: impB64, dry_run: true });
    const impCommit = await adm.call('POST', '/api/students/import', { filename: 'camp_lodging.csv', b64: impB64, dry_run: false });
    const stuMapByName = new Map();
    for (const nm of ['封训甲32', '封训乙42', '封训错价丙', '封训丁8床']) {
      const lr = await adm.call('GET', `/api/students?q=${encodeURIComponent(nm)}`);
      const hit = (lr.j.students || []).find(x => x.name === nm);
      if (hit) stuMapByName.set(nm, hit);
    }
    const s32 = stuMapByName.get('封训甲32');
    const s42 = stuMapByName.get('封训乙42');
    const s8d = stuMapByName.get('封训丁8床');
    ok('v5.6.0 导入按「房型+金额」自动识别 32天/42天 并对 6人间填8人间价(¥600) 发出精准预警',
      impDry.status === 200 && impDry.j.ok === 4 &&
      Array.isArray(impDry.j.lodging_warnings) && impDry.j.lodging_warnings.length === 1 &&
      impDry.j.lodging_warnings[0].name === '封训错价丙' && /8人间·32天/.test(impDry.j.lodging_warnings[0].msg) &&
      impCommit.status === 200 && impCommit.j.ok === 4 &&
      s32 && s32.room_type === '6人间' && s32.stay_days === 32 &&
      s42 && s42.room_type === '6人间' && s42.stay_days === 42 &&
      s8d && s8d.room_type === '8人间' && s8d.stay_days === 42,
      JSON.stringify({ warns: impDry.j.lodging_warnings, s32, s42, s8d }));

    const fxDorms = (await adm.call('GET', '/api/dorms?campus=' + encodeURIComponent('封训分校'))).j.dorms || [];
    const d101 = fxDorms.find(x => x.room === '101');
    const d102 = fxDorms.find(x => x.room === '102');
    const d103 = fxDorms.find(x => x.room === '103');
    for (const stObj of [s32, s42, s8d]) {
      for (const [it, amt] of [['报名费', 200], ['住宿费', stObj.lodging_fee_target || 800], ['书费', 100], ['学费', 3000], ['押金', 100]]) {
        await adm.call('POST', '/api/fees/set', { student_id: stObj.id, item: it, amount: amt, paid: true, method: '微信' });
      }
    }
    const asg32 = await adm.call('POST', '/api/dorm/assign', { student_id: s32.id, dorm_id: d101.id });
    const mixBlockedAbundant = await adm.call('POST', '/api/dorm/assign', { student_id: s42.id, dorm_id: d101.id });
    const crossTypeBlocked = await adm.call('POST', '/api/dorm/assign', { student_id: s42.id, dorm_id: d103.id });
    await adm.call('POST', '/api/dorms/delete', { id: d102.id });
    const tailConfirm = await adm.call('POST', '/api/dorm/assign', { student_id: s42.id, dorm_id: d101.id });
    const tailQuick = await adm.call('POST', '/api/dorm/quick-assign', { student_id: s42.id, strategy: 'class' });
    // 同时验证自动分配在尾房场景默认跳过异期混住、勾选 allow_tail_mix 才合并安排
    await adm.call('POST', '/api/checkin/confirm', {
      student_id: s42.id, idcard: '110105199905050031', name: s42.name, phone: s42.phone,
      campus: '封训分校', lodging: '住宿', room_type: '6人间',
    });
    const autoNoMix = await adm.call('POST', '/api/dorm/auto', { campus: '封训分校', sex: '男', dry_run: true, allow_tail_mix: false });
    const autoAllowMix = await adm.call('POST', '/api/dorm/auto', { campus: '封训分校', sex: '男', dry_run: true, allow_tail_mix: true });
    const tailOk = await adm.call('POST', '/api/dorm/assign', { student_id: s42.id, dorm_id: d101.id, allow_stay_days_mix: true });
    const afterMix = (await adm.call('GET', '/api/dorms?campus=' + encodeURIComponent('封训分校'))).j.dorms.find(x => x.id === d101.id);
    ok('v5.6.0 宿舍富裕时禁止 32天/42天 混住并推荐空房、严禁跨 6/8人间、仅剩最后尾房时弹窗确认/勾选尾房混住才放行并标混住徽章',
      asg32.status === 200 &&
      mixBlockedAbundant.status === 409 && mixBlockedAbundant.j.code === 'STAY_DAYS_MISMATCH' && mixBlockedAbundant.j.is_tail_room === false && mixBlockedAbundant.j.abundant_count >= 1 &&
      crossTypeBlocked.status === 409 && crossTypeBlocked.j.code === 'ROOM_TYPE_MISMATCH' &&
      tailConfirm.status === 409 && tailConfirm.j.code === 'STAY_DAYS_MIX_CONFIRM' && tailConfirm.j.is_tail_room === true &&
      tailQuick.status === 409 && tailQuick.j.code === 'STAY_DAYS_MIX_CONFIRM' && tailQuick.j.is_tail_room === true &&
      autoNoMix.status === 200 && autoNoMix.j.skipped_tail_mix === 1 && autoNoMix.j.assigned === 0 &&
      autoAllowMix.status === 200 && autoAllowMix.j.tail_mixed_count === 1 && autoAllowMix.j.assigned === 1 &&
      tailOk.status === 200 && afterMix && afterMix.is_mixed_days === true && afterMix.occ_days.join(',') === '32,42',
      JSON.stringify({ ab: mixBlockedAbundant.j, ct: crossTypeBlocked.j, tc: tailConfirm.j, tq: tailQuick.j, autoNoMix: autoNoMix.j, autoAllowMix: autoAllowMix.j, afterMix: afterMix && { is_mixed_days: afterMix.is_mixed_days, occ_days: afterMix.occ_days, label: afterMix.stay_days_label } }));

    // (6) v5.6.1 四模块撤销重来（分校区/分班级/分宿舍/分座位单个+批量取消）与排座粘性画布/底部快选列
    // 6a. 分座位：按列批量取消 + 按学校批量取消 + 清空本教室（学员立即回到待排名单）
    const layBeforeCancel = (await adm.call('GET', `/api/classroom/layout?classroom_id=${crId}`)).j;
    const occBeforeCancel = (layBeforeCancel.seats || []).filter(s => s.occupant).length;
    const cancelCol5 = await adm.call('POST', '/api/seat/batch-unassign', { classroom_id: crId, cols: [5] });
    const layAfterCol5 = (await adm.call('GET', `/api/classroom/layout?classroom_id=${crId}`)).j;
    const pendIdsAfterCol5 = new Set((layAfterCol5.pending_students || []).map(p => Number(p.id)));
    const cancelSchool = await adm.call('POST', '/api/seat/batch-unassign', { classroom_id: crId, school: '石家庄医高专' });
    const cancelAllCr = await adm.call('POST', '/api/seat/batch-unassign', { classroom_id: crId, clear_all: true });
    const layAfterAll = (await adm.call('GET', `/api/classroom/layout?classroom_id=${crId}`)).j;
    ok('v5.6.1 批量取消座位支持按列、按学校与清空全教室，取消后学员立即退回左侧待排队列',
      occBeforeCancel >= 2 &&
      cancelCol5.status === 200 && cancelCol5.j.cleared === 2 &&
      pendIdsAfterCol5.has(sSeatPaid.id) && pendIdsAfterCol5.has(sSeatUnpaid.id) &&
      cancelSchool.status === 200 && cancelSchool.j.cleared >= 1 &&
      cancelAllCr.status === 200 &&
      (layAfterAll.seats || []).filter(s => s.occupant).length === 0,
      JSON.stringify({ occBeforeCancel, c5: cancelCol5.j, cSch: cancelSchool.j, cAll: cancelAllCr.j }));

    // 6b. 分宿舍：钥匙保管人受保护跳过 + 批量退床（按房间 / 按学生 / 按楼栋楼层）
    const keyIss = await adm.call('POST', '/api/dorm/key/action', { dorm_id: d101.id, action: 'issue', student_id: s32.id, key_code: 'K-101' });
    const dormBatchRoom = await adm.call('POST', '/api/dorm/batch-unassign', { dorm_id: d101.id });
    const keyRet = await adm.call('POST', '/api/dorm/key/action', { dorm_id: d101.id, action: 'return' });
    const dormBatchStu = await adm.call('POST', '/api/dorm/batch-unassign', { student_ids: [s32.id] });
    const d101After = (await adm.call('GET', '/api/dorms?campus=' + encodeURIComponent('封训分校'))).j.dorms.find(x => x.id === d101.id);
    ok('v5.6.1 批量退床保护钥匙保管人（自动跳过并说明原因），还钥匙后按学生批量退床清零房间',
      keyIss.status === 200 && keyRet.status === 200 &&
      dormBatchRoom.status === 200 && dormBatchRoom.j.cleared === 1 &&
      Array.isArray(dormBatchRoom.j.skipped) && dormBatchRoom.j.skipped.length === 1 &&
      dormBatchRoom.j.skipped[0].student_id === s32.id && /钥匙保管人/.test(dormBatchRoom.j.skipped[0].reason) &&
      dormBatchStu.status === 200 && dormBatchStu.j.cleared === 1 &&
      d101After && d101After.used === 0,
      JSON.stringify({ keyIss: keyIss.status, dormBatchRoom: dormBatchRoom.j, dormBatchStu: dormBatchStu.j, used: d101After && d101After.used }));

    // 6c. 分班级 & 分校区：单个取消 + 批量取消（skip_blocked 跳过有住宿舍学员，清校区自动清班级）
    await adm.call('POST', '/api/dorm/assign', { student_id: s32.id, dorm_id: d101.id });
    const cancelClsBatch = await adm.call('POST', '/api/students/batch-assign', {
      ids: [sSeatPaid.id, sSeatUnpaid.id], class_name: '', skip_blocked: true,
    });
    const detAfterCancelCls = (await adm.call('POST', '/api/student/detail', { id: sSeatPaid.id })).j.student;
    const cancelCpSkip = await adm.call('POST', '/api/students/batch-assign', {
      ids: [s32.id, s42.id], campus: '', skip_blocked: true,
    });
    const detS32 = (await adm.call('POST', '/api/student/detail', { id: s32.id })).j.student;
    const detS42 = (await adm.call('POST', '/api/student/detail', { id: s42.id })).j.student;
    const dormSrc561 = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'dorm.js'), 'utf8');
    const stuSrc561 = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'students.js'), 'utf8');
    const cssSrc561 = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
    ok('v5.6.1 取消分班保留校区、批量取消校区跳过在住学员并自动清空班级，且四模块前端均含单/批量取消与粘性排座画布',
      cancelClsBatch.status === 200 && cancelClsBatch.j.updated === 2 &&
      detAfterCancelCls && detAfterCancelCls.campus === '北一校区' && detAfterCancelCls.class_name === '' &&
      cancelCpSkip.status === 200 && cancelCpSkip.j.updated === 1 &&
      Array.isArray(cancelCpSkip.j.skipped) && cancelCpSkip.j.skipped.length === 1 && cancelCpSkip.j.skipped[0].id === s32.id &&
      detS32 && detS32.campus === '封训分校' &&
      detS42 && detS42.campus === '' && detS42.class_name === '' &&
      cssSrc561.includes('.classroom-seat-stage') && cssSrc561.includes('.seat-dock-cols') &&
      clsSrc.includes('classroom-seat-stage') && clsSrc.includes('seat-dock-cols') && clsSrc.includes('/api/seat/batch-unassign') &&
      dormSrc561.includes('/api/dorm/batch-unassign') && dormSrc561.includes('清空本房床位') &&
      stuSrc561.includes('confirmCancelCampus') && stuSrc561.includes('confirmCancelClass') && stuSrc561.includes('取消校区') && stuSrc561.includes('取消分班'),
      JSON.stringify({ cancelClsBatch: cancelClsBatch.j, cancelCpSkip: cancelCpSkip.j, detAfterCancelCls: detAfterCancelCls && { cp: detAfterCancelCls.campus, cl: detAfterCancelCls.class_name }, detS42: detS42 && { cp: detS42.campus, cl: detS42.class_name } }));

    // (7) v5.7.0 报到日期配置（可修改）+ 未报到学员联系跟进（晚报到/退报/原因/历史记录/Excel导出）
    const rdBad = await adm.call('POST', '/api/report-date/save', { report_date: '2026-02-31' });
    const rdSet1 = await adm.call('POST', '/api/report-date/save', { report_date: '2026-12-26' });
    const rdSet2 = await adm.call('POST', '/api/report-date/save', { report_date: '2026-12-27' });
    const dashAfterRd = (await adm.call('GET', '/api/dash')).j;
    ok('v5.7.0 报到日期支持新建、修改与非法日期拦截(400)，/api/dash 实时同步返回 report_date 与未报到统计',
      rdBad.status === 400 &&
      rdSet1.status === 200 && rdSet1.j.report_date === '2026-12-26' &&
      rdSet2.status === 200 && rdSet2.j.report_date === '2026-12-27' &&
      dashAfterRd.report_date === '2026-12-27' && typeof dashAfterRd.queues.unarrived === 'number',
      JSON.stringify({ rdBad: rdBad.status, rdSet1: rdSet1.j, rdSet2: rdSet2.j, rd: dashAfterRd.report_date, q: dashAfterRd.queues }));

    // 记录未报到跟进：先「联系中」→ 再更新「晚报到」(预计报到日期+时段+原因)；另记 1 人「已退报」
    const fu1 = await adm.call('POST', '/api/student/followup', {
      student_id: sSeatPaid.id, followup_status: '联系中', reason: '电话暂未接通',
    });
    const fu2 = await adm.call('POST', '/api/student/followup', {
      student_id: sSeatPaid.id, followup_status: '晚报到',
      expected_arrival_date: '2026-12-29', expected_arrival_note: '下午3点到', reason: '学校期末考试未结束',
    });
    const fuQuit = await adm.call('POST', '/api/student/followup', {
      student_id: sSeatUnpaid.id, followup_status: '已退报', reason: '改报其他机构确定不来',
    });
    const noshowAll = (await adm.call('GET', '/api/students/noshow')).j;
    const noshowLate = (await adm.call('GET', '/api/students/noshow?followup_status=' + encodeURIComponent('晚报到'))).j;
    const noshowXlsx = await fetch(BASE + '/api/students/noshow?format=xlsx', { headers: { Cookie: adm.cookie } });
    const noshowXlsxBuf = Buffer.from(await noshowXlsx.arrayBuffer());
    const detFu = (await adm.call('POST', '/api/student/detail', { id: sSeatPaid.id })).j;
    const noshowSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'noshow.js'), 'utf8');
    ok('v5.7.0 未报到联系跟进记录晚报到预计时间/退报原因、保留多次联系历史并支持导出 Excel',
      fu1.status === 200 && fu2.status === 200 && fuQuit.status === 200 &&
      fu2.j.student.followup_status === '晚报到' && fu2.j.student.expected_arrival_date === '2026-12-29' &&
      fuQuit.j.student.followup_status === '已退报' && fuQuit.j.student.expected_arrival_date === '' &&
      noshowAll.report_date === '2026-12-27' && noshowAll.summary.late >= 1 && noshowAll.summary.quit >= 1 &&
      Array.isArray(noshowLate.students) && noshowLate.students.some(x => x.id === sSeatPaid.id) &&
      noshowXlsx.status === 200 && noshowXlsxBuf.subarray(0, 2).toString() === 'PK' &&
      Array.isArray(detFu.followups) && detFu.followups.length === 2 &&
      detFu.followups[0].status === '晚报到' && detFu.followups[1].status === '联系中' &&
      noshowSrc.includes('/api/report-date/save') && noshowSrc.includes('/api/student/followup'),
      JSON.stringify({ sum: noshowAll.summary, lateN: noshowLate.students && noshowLate.students.length, histN: detFu.followups && detFu.followups.length, xlsxStatus: noshowXlsx.status }));

    // (8) v5.7.1 一班一教室排他绑定 + 同楼层男女分区共存 + 盲测报告 P0/P1/P2/P3 防回归
    const clsBind1 = (await adm.call('POST', '/api/classes/save', { name: '排他测试班', campus_id: cp1 })).j.id;
    const roomEx1 = await adm.call('POST', '/api/classrooms/save', {
      campus: '北一校区', name: '100教室', class_id: clsBind1, rows: 5, cols: 6,
    });
    const roomEx2Dup = await adm.call('POST', '/api/classrooms/save', {
      campus: '北一校区', name: '200教室', class_id: clsBind1, rows: 5, cols: 6,
    });
    const roomEx1EditSelf = await adm.call('POST', '/api/classrooms/save', {
      id: roomEx1.j.id, campus: '北一校区', name: '100教室-改名', class_id: clsBind1, rows: 5, cols: 6,
    });
    const roomEx1Unbind = await adm.call('POST', '/api/classrooms/save', {
      id: roomEx1.j.id, campus: '北一校区', name: '100教室-通用', class_id: null, rows: 5, cols: 6,
    });
    const roomEx2AfterUnbind = await adm.call('POST', '/api/classrooms/save', {
      campus: '北一校区', name: '200教室', class_id: clsBind1, rows: 5, cols: 6,
    });
    ok('v5.7.1 一班一教室排他绑定：第二间教室抢绑同班拦 409，原教室自身保存 200，解绑后可改绑 200',
      roomEx1.status === 200 && roomEx2Dup.status === 409 &&
      roomEx1EditSelf.status === 200 && roomEx1Unbind.status === 200 && roomEx2AfterUnbind.status === 200,
      JSON.stringify({ r1: roomEx1.status, r2Dup: roomEx2Dup.status, r1Self: roomEx1EditSelf.status, r1Unbind: roomEx1Unbind.status, r2Ok: roomEx2AfterUnbind.status }));

    // 同楼层男女分区共存（如楼道中间加门）：batch-create 与单间 save 均允许，但单间依然严格隔绝异性入住
    const bcHalfHalf = await adm.call('POST', '/api/dorms/batch-create', {
      campus: '北一校区',
      rooms: [
        { building: '隔门测试楼', floor: 1, room: '101', sex: '男', beds: 4 },
        { building: '隔门测试楼', floor: 1, room: '102', sex: '男', beds: 4 },
        { building: '隔门测试楼', floor: 1, room: '106', sex: '女', beds: 4 },
        { building: '隔门测试楼', floor: 1, room: '107', sex: '女', beds: 4 },
      ],
    });
    const dormsHalf = (await adm.call('GET', '/api/dorms?campus=' + encodeURIComponent('北一校区'))).j;
    const flHalf = (dormsHalf.floors || []).find(f => f.building === '隔门测试楼' && Number(f.floor) === 1);
    const rm106Female = (dormsHalf.dorms || []).find(d => d.building === '隔门测试楼' && d.room === '106');
    const boyIntoFemale = rm106Female
      ? await adm.call('POST', '/api/dorm/assign', { student_id: sSeatPaid.id, dorm_id: rm106Female.id, override_fee: true, override_reason: '测单间性别拦截' })
      : { status: 0 };
    ok('v5.7.1 同楼层男女分区建房 200 且楼层记为混，但单间依然严格禁止异性入住(400)',
      bcHalfHalf.status === 200 && bcHalfHalf.j.created === 4 &&
      flHalf && flHalf.sex === '混' && boyIntoFemale.status === 400,
      JSON.stringify({ bc: bcHalfHalf.j, flHalf, boyIntoFemale: boyIntoFemale.status }));

    // 盲测报告 P0/P1/P2/P3 前端关键防线静态核验
    const settingsSrc571 = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'settings.js'), 'utf8');
    const reportsSrc571 = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'reports.js'), 'utf8');
    const adminSrc571 = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'admin.js'), 'utf8');
    const uiSrc571 = fs.readFileSync(path.join(ROOT, 'public', 'js', 'ui.js'), 'utf8');
    const dashSrc571 = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'dash.js'), 'utf8');
    ok('v5.7.1 盲测 P0/P1/P2/P3 防线：settings 无 s.lodging_standards、宿舍待分宿按性别分计数、缴费汇总含登记人数合计、Toast 顶层 popover、隐藏 reset-admin.js',
      !settingsSrc571.includes('s.lodging_standards') && settingsSrc571.includes('cfg.lodging_standards') &&
      dormSrc561.includes('scopedBoardingPend') &&
      reportsSrc571.includes("rows.push(['合计', regCnt, paidCnt, fmtMoney(sumN)])") &&
      !adminSrc571.includes('reset-admin.js') &&
      uiSrc571.includes('region.showPopover') &&
      dashSrc571.includes("att_tab: 'report'"),
      'static-guard-571');

    // (9) v5.7.2 原子导入拦截 + 未交学费禁分校区 + 分宿沉底排序/已分配状态 + 树形/排座防挤 CSS + 床位卡男女标签
    const impAtomBad = await adm.call('POST', '/api/students/import', {
      filename: 'atom_bad.csv',
      b64: Buffer.from([
        '姓名,性别,本人电话,学费,班级（生源学校）,招生主管',
        '原子正常生,女,13977770001,已交清,护理1班,李主管',
        '原子坏号生,女,12345,已交清,护理1班,李主管',
      ].join('\n'), 'utf8').toString('base64'),
    });
    const atomCheckAfterBad = (await adm.call('GET', '/api/students?q=' + encodeURIComponent('原子正常生'))).j.students || [];
    ok('v5.7.2 有错误行导入整批原子拦截：blocked=true, ok=0，连正常行也绝不入库',
      impAtomBad.status === 200 && impAtomBad.j.blocked === true && impAtomBad.j.ok === 0 &&
      impAtomBad.j.errors.length === 1 && atomCheckAfterBad.length === 0,
      JSON.stringify({ imp: impAtomBad.j, dbHits: atomCheckAfterBad.length }));

    const impTuitionSplit = await adm.call('POST', '/api/students/import', {
      filename: 'tuition_gate.csv',
      b64: Buffer.from([
        '姓名,性别,本人电话,学费,班级（生源学校）,招生主管',
        '已缴可分生,女,13977770011,已交清,护理1班,李主管',
        '欠学费禁分生,女,13977770012,未交清,护理1班,李主管',
      ].join('\n'), 'utf8').toString('base64'),
    });
    const stuPaidOk = ((await adm.call('GET', '/api/students?q=' + encodeURIComponent('已缴可分生'))).j.students || [])[0];
    const stuUnpaidNo = ((await adm.call('GET', '/api/students?q=' + encodeURIComponent('欠学费禁分生'))).j.students || [])[0];
    const baUnpaidBlk = await adm.call('POST', '/api/students/batch-assign', { ids: [stuUnpaidNo.id], campus: '北一校区' });
    const editUnpaidBlk = await adm.call('POST', '/api/student/edit', { id: stuUnpaidNo.id, campus: '北一校区' });
    const baMixedSkip = await adm.call('POST', '/api/students/batch-assign', { ids: [stuPaidOk.id, stuUnpaidNo.id], campus: '北一校区', skip_blocked: true });
    const detPaidAfter = (await adm.call('POST', '/api/student/detail', { id: stuPaidOk.id })).j.student;
    const detUnpaidAfter = (await adm.call('POST', '/api/student/detail', { id: stuUnpaidNo.id })).j.student;
    // 欠学费学生缴费后即可分校区
    await adm.call('POST', '/api/fees/set', { student_id: stuUnpaidNo.id, item: '学费', amount: 1200, paid: true, method: '微信' });
    const baAfterPay = await adm.call('POST', '/api/students/batch-assign', { ids: [stuUnpaidNo.id], campus: '北一校区' });
    ok('v5.7.2 未交学费禁分校区（batch-assign & edit 拦 400 TUITION_UNPAID，skip_blocked 仅放行已缴清，交清后 200）',
      impTuitionSplit.status === 200 && !impTuitionSplit.j.blocked &&
      baUnpaidBlk.status === 400 && baUnpaidBlk.j.code === 'TUITION_UNPAID' &&
      editUnpaidBlk.status === 400 && editUnpaidBlk.j.code === 'TUITION_UNPAID' &&
      baMixedSkip.status === 200 && baMixedSkip.j.updated === 1 && (baMixedSkip.j.skipped || []).length === 1 &&
      detPaidAfter.campus === '北一校区' && (detUnpaidAfter.campus || '') === '' &&
      baAfterPay.status === 200 && baAfterPay.j.updated === 1,
      JSON.stringify({ baBlk: baUnpaidBlk.j, editBlk: editUnpaidBlk.j, mixed: baMixedSkip.j, baAfterPay: baAfterPay.j }));

    // dorm_pending 排序：给已缴可分生分到 106 女生房，验证未分宿排在已分配前面、lookup 带 dorm.sex、dash 带分宿计数
    if (rm106Female && stuPaidOk) {
      await adm.call('POST', '/api/dorm/assign', { student_id: stuPaidOk.id, dorm_id: rm106Female.id, override_fee: true, override_reason: '测已分配沉底与sex字段' });
    }
    const dormSortRes = await adm.call('GET', '/api/students?sort=dorm_pending&limit=200');
    const dormSortRows = (dormSortRes.j && dormSortRes.j.students) || [];
    const idxUnassigned = dormSortRows.findIndex(x => x.id === stuUnpaidNo.id);
    const idxAssigned = dormSortRows.findIndex(x => x.id === stuPaidOk.id);
    const lkAssigned = await adm.call('POST', '/api/checkin/lookup', { student_id: stuPaidOk.id });
    const dash572 = (await adm.call('GET', '/api/dash')).j;
    const onlyPendingDorm = (await adm.call('GET', '/api/students?dorm=no&lodging=not_walkin&limit=200')).j.students || [];
    ok('v5.7.2 分宿沉底排序(dorm_pending)未分配在前已分配靠后、lookup 返回 dorm.sex、dash 返回分宿队列计数',
      idxUnassigned >= 0 && idxAssigned >= 0 && idxUnassigned < idxAssigned &&
      lkAssigned.status === 200 && lkAssigned.j.dorm && lkAssigned.j.dorm.sex === '女' &&
      dash572 && dash572.queues && typeof dash572.queues.dormPendingAll === 'number' && dash572.queues.dormAssignedAll >= 1 &&
      onlyPendingDorm.every(x => !x.dorm_label && x.lodging !== '走读'),
      JSON.stringify({ idxUnassigned, idxAssigned, dormSex: lkAssigned.j && lkAssigned.j.dorm && lkAssigned.j.dorm.sex, q: dash572 && dash572.queues }));

    // 静态样式与前端防回归护栏
    const cssSrc572 = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
    const importSrc572 = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'scores_import.js'), 'utf8');
    const stuSrc572 = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'students.js'), 'utf8');
    const ckSrc572 = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'checkin.js'), 'utf8');
    ok('v5.7.2 CSS/前端防回归：assign-tree-lv1 flex-shrink:0 防压扁、assign-node-title flex:0 1 auto 紧凑人数、导入错误面板不跳 Step3、分宿已分配态与男女徽章',
      /\.assign-tree-lv1\s*\{[^}]*flex-shrink:\s*0/.test(cssSrc572) &&
      /\.assign-node-title\s*\{[^}]*flex:\s*0 1 auto/.test(cssSrc572) &&
      cssSrc572.includes('.import-err-list') &&
      importSrc572.includes('renderImportErrorPanel') && importSrc572.includes('导入已中止') &&
      stuSrc572.includes('isCampusAssignBlocked') && stuSrc572.includes('欠学费·禁分') &&
      ckSrc572.includes('dorm_pending') && ckSrc572.includes("label: '已分配'") && ckSrc572.includes("floor-sex-badge"),
      'static-guard-572');

    // (10) v5.7.3 选定人数多于可用座位数不能排座（空0列/不足列整批 400 SEATS_INSUFFICIENT + 增选列后 200 + 前端禁用与提示护栏）
    await adm.call('POST', '/api/classroom/seats/batch-update', {
      classroom_id: roomEx1.j.id,
      updates: [1, 2, 3, 4, 5].map(r => ({ r, c: 1, status: 'broken', note: '空0列测试' })),
    });
    const zeroColBlk = await adm.call('POST', '/api/classroom/auto-seat', {
      classroom_id: roomEx1.j.id,
      mode: 'selected_to_cols',
      student_ids: [stuPaidOk.id, stuUnpaidNo.id],
      cols: [1],
      only_paid: false,
      override_fee: true,
      override_reason: '测空0列拦400',
    });
    await adm.call('POST', '/api/classroom/seats/batch-update', {
      classroom_id: roomEx1.j.id,
      updates: [{ r: 1, c: 1, status: 'seat', note: '' }],
    });
    const oneSeatForTwoBlk = await adm.call('POST', '/api/classroom/auto-seat', {
      classroom_id: roomEx1.j.id,
      mode: 'selected_to_cols',
      student_ids: [stuPaidOk.id, stuUnpaidNo.id],
      cols: [1],
      only_paid: false,
      override_fee: true,
      override_reason: '测2人1座拦400',
    });
    const twoColsOk = await adm.call('POST', '/api/classroom/auto-seat', {
      classroom_id: roomEx1.j.id,
      mode: 'selected_to_cols',
      student_ids: [stuPaidOk.id, stuUnpaidNo.id],
      cols: [1, 2],
      only_paid: false,
      override_fee: true,
      override_reason: '增选2列空座充足放行',
    });
    const crSrc573 = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pages', 'classrooms.js'), 'utf8');
    ok('v5.7.3 选定人数多于座位数不能排座：空0列/1座排2人均 400 SEATS_INSUFFICIENT，增选列充足后 200，前端含 seatsInsufficient 禁用提示',
      zeroColBlk.status === 400 && zeroColBlk.j && zeroColBlk.j.code === 'SEATS_INSUFFICIENT' &&
      oneSeatForTwoBlk.status === 400 && oneSeatForTwoBlk.j && oneSeatForTwoBlk.j.code === 'SEATS_INSUFFICIENT' &&
      twoColsOk.status === 200 && twoColsOk.j && twoColsOk.j.assigned === 2 &&
      crSrc573.includes('seatsInsufficient') && crSrc573.includes('seatShortfall') && crSrc573.includes('不能排座'),
      JSON.stringify({ zero: zeroColBlk.j, oneForTwo: oneSeatForTwoBlk.j, twoCols: twoColsOk.j && twoColsOk.j.assigned }));

    console.log(`\nv5.7.3 专项回归完成：${pass} 通过 / ${fail} 失败`);
  } finally {
    await stopServer(proc.srv);
    try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch {}
  }
  process.exit(fail ? 1 : 0);
})();
