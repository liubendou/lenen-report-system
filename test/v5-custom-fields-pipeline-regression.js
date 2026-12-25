'use strict';
/* 乐恩办公系统 v5.0.0 学员自定义字段引擎、新表头直导、流水线专岗门禁与房型匹配专项回归测试：
 * 1. v20 -> v21 无损迁移（7 新列、classes.class_code、dorms.room_type、student_fields 18 内置字段、老数据零丢失）
 * 2. 字段管理 CRUD（改名/改选项/改规则、name/sex 禁关闭、内置禁删、新增/删除自定义字段 cf_*、导入与报到必填校验、camp-roster 含自定义列）
 * 3. 新双行合并表头直导（住宿费->房型/金额正反序、学费已交清/末交清、是否住宿、面授定金、面授审查已交/末交、纯备注行跳过）
 * 4. 报到页学费硬拦截（TUITION_UNPAID 400、无 fee.override 传 override_fee 403、有权限特批或交清学费后 200）
 * 5. report_no 自动生成（LC01001张 / LC01002李、已有 BD001 保留原值）
 * 6. 走读/住宿分流 + 财务欠费筛选（arrears_lodging/arrears_summary）+ 交住宿费自动联动 face_audit + 房型匹配与跨户型 409/强排审计
 * 7. 静态红线检查（零 .innerHTML、零裸 localStorage/sessionStorage、零源码相对 ?v=）
 */
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '..');
const { makeXlsx, parseSpreadsheet } = require(path.join(ROOT, 'lib', 'xlsxmini'));
const PORT = 8836;
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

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
  let stderr = '';
  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: { ...process.env, LENEN_PORT: String(port), LENEN_DATA: dataDir },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  srv.stderr.on('data', d => { stderr += d.toString(); });
  return { srv, getStderr: () => stderr };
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
  // ================= 1. v20 -> v21 无损迁移测试 =================
  console.log('1. v20 -> v21 数据库无损迁移');
  const migDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lenen-v50-mig-'));
  const migDbPath = path.join(migDir, 'lenen.db');
  const mdb = new DatabaseSync(migDbPath);
  const oldSalt = crypto.randomBytes(16).toString('hex');
  const oldPw = `${oldSalt}:${crypto.scryptSync('OldV20Pass!', oldSalt, 32).toString('hex')}`;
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
    CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '', updated_at TEXT, updated_by TEXT);
    CREATE TABLE fee_presets(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, class_name TEXT DEFAULT '', items_json TEXT NOT NULL, sort_order INTEGER DEFAULT 0, is_default INTEGER DEFAULT 0, updated_at TEXT, updated_by TEXT);
    CREATE TABLE campuses(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, note TEXT DEFAULT '', sort_order INTEGER DEFAULT 0, created_at TEXT, created_by TEXT DEFAULT '');
    CREATE TABLE classes(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, campus_id INTEGER REFERENCES campuses(id) ON DELETE SET NULL, head_teacher_id INTEGER DEFAULT NULL, note TEXT DEFAULT '', sort_order INTEGER DEFAULT 0, created_at TEXT, created_by TEXT DEFAULT '');
    CREATE TABLE inventory_log(id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, item_id INTEGER NOT NULL, item_name TEXT NOT NULL, action TEXT NOT NULL, delta INTEGER NOT NULL, stock_before INTEGER NOT NULL, stock_after INTEGER NOT NULL, student_id INTEGER, ref_log_id INTEGER, note TEXT DEFAULT '', campus TEXT NOT NULL DEFAULT '', at TEXT NOT NULL, by TEXT DEFAULT '');
    CREATE TABLE classrooms(id INTEGER PRIMARY KEY AUTOINCREMENT, campus TEXT NOT NULL DEFAULT '', name TEXT NOT NULL, location TEXT NOT NULL DEFAULT '', rows INTEGER NOT NULL DEFAULT 8, cols INTEGER NOT NULL DEFAULT 10, capacity INTEGER NOT NULL DEFAULT 80, manager_id INTEGER DEFAULT NULL, class_id INTEGER DEFAULT NULL, zones_json TEXT NOT NULL DEFAULT '[]', note TEXT NOT NULL DEFAULT '', created_at TEXT, created_by TEXT DEFAULT '', UNIQUE(campus, name));
    CREATE TABLE classroom_seats(id INTEGER PRIMARY KEY AUTOINCREMENT, classroom_id INTEGER NOT NULL, r INTEGER NOT NULL, c INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'seat', zone TEXT NOT NULL DEFAULT '', seat_no TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', UNIQUE(classroom_id, r, c));
    CREATE TABLE seat_assign(id INTEGER PRIMARY KEY AUTOINCREMENT, classroom_id INTEGER NOT NULL, seat_id INTEGER NOT NULL, student_id INTEGER NOT NULL, at TEXT NOT NULL, by TEXT DEFAULT '', active INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE sms_logs(id INTEGER PRIMARY KEY AUTOINCREMENT, student_id INTEGER, phone TEXT NOT NULL DEFAULT '', provider TEXT NOT NULL DEFAULT 'offline', content TEXT NOT NULL DEFAULT '', params_json TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'copied', error TEXT NOT NULL DEFAULT '', request_id TEXT NOT NULL DEFAULT '', at TEXT NOT NULL, by TEXT DEFAULT '');
    PRAGMA user_version = 20;
  `);
  mdb.prepare('INSERT INTO positions(id,name,perms,scope,system,created_at) VALUES(?,?,?,?,?,?)')
    .run(1, '校长', '[]', '{"type":"all"}', 1, '2026-12-20T00:00:00Z');
  mdb.prepare('INSERT INTO users(id,username,name,phone,pass,position_id,status,must_change,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(1, 'admin', '校长', '', oldPw, 1, 'active', 0, '2026-12-20T00:00:00Z');
  mdb.prepare('INSERT INTO students(id,idcard,name,sex,phone,campus,class_name,status,created_at,created_by) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(51, makeId('13050320000101501'), '老生V20', '男', '13800005050', '通达校区', '老班V20', '在训', '2026-12-20T00:00:00Z', 'admin');
  mdb.close();

  const migProc = startServer(PORT + 1, migDir);
  const migBase = `http://127.0.0.1:${PORT + 1}`;
  try {
    if (!(await waitUp(migBase))) throw new Error('v20->v21 迁移服务启动超时: ' + migProc.getStderr());
    const cdb = new DatabaseSync(migDbPath, { readOnly: true });
    const uv = cdb.prepare('PRAGMA user_version').get().user_version;
    const s51 = cdb.prepare('SELECT id, name, extra_json, lodging, room_type, orig_major, face_audit FROM students WHERE id=51').get();
    const stuCols = new Set(cdb.prepare('PRAGMA table_info(students)').all().map(r => r.name));
    const clsCols = new Set(cdb.prepare('PRAGMA table_info(classes)').all().map(r => r.name));
    const dormCols = new Set(cdb.prepare('PRAGMA table_info(dorms)').all().map(r => r.name));
    const sfRows = cdb.prepare('SELECT key, category, is_builtin FROM student_fields ORDER BY sort_order').all();
    cdb.close();
    ok('v20->v21+ user_version>=21、新增列与老生数据完整无损',
      uv >= 21 && s51 && s51.name === '老生V20' && s51.extra_json === '{}' &&
      ['orig_major', 'lodging', 'room_type', 'lodging_fee_target', 'face_deposit', 'face_audit', 'extra_json'].every(c => stuCols.has(c)) &&
      clsCols.has('class_code') && dormCols.has('room_type'),
      JSON.stringify({ uv, s51 }));
    ok('v20->v21+ 预置内置学员字段（v5.2 起为 20 项：17 导入 + 3 报到）',
      sfRows.length >= 18 &&
      sfRows.every(f => f.is_builtin === 1) &&
      sfRows.filter(f => f.category === 'import').length >= 15 &&
      sfRows.filter(f => f.category === 'checkin').length === 3,
      JSON.stringify({ total: sfRows.length, cats: sfRows.map(f => f.category) }));
  } finally {
    await stopServer(migProc.srv);
    try { fs.rmSync(migDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch {}
  }

  // ================= 2-6. 主服务实例 =================
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lenen-v50-'));
  const proc = startServer(PORT, dataDir);
  try {
    if (!(await waitUp(BASE))) throw new Error('v5.0.0 主测试服务启动超时: ' + proc.getStderr());
    const adm = jar();
    await adm.call('POST', '/api/login', { username: 'admin', password: 'change-me-on-first-login' });
    await adm.call('POST', '/api/my/password', { old: 'change-me-on-first-login', new: 'AdminV50Pass!' });

    // 基础数据：校区 + 带编码的班级
    const cpId = (await adm.call('POST', '/api/campuses/save', { name: '通达校区' })).j.id;
    const clsRes = await adm.call('POST', '/api/classes/save', { name: '临床冲刺班', campus_id: cpId, class_code: 'LC01' });
    ok('新建班级支持 class_code="LC01"', clsRes.status === 200 && clsRes.j.id > 0, JSON.stringify(clsRes.j));

    // 创建普通报到员（有 student.edit/create，但无 fee.override 权限）
    await adm.call('POST', '/api/positions/save', {
      name: '专岗报到员',
      perms: ['student.view', 'student.create', 'student.edit'],
      scope: { type: 'all' },
    });
    const pCk = (await adm.call('GET', '/api/positions')).j.positions.find(p => p.name === '专岗报到员').id;
    const uCkAdd = await adm.call('POST', '/api/users/add', { name: '小报到', phone: '13900005001', position_id: pCk });
    const staffCk = jar();
    await staffCk.call('POST', '/api/login', { username: '13900005001', password: uCkAdd.j.initpass });
    await staffCk.call('POST', '/api/my/password', { old: uCkAdd.j.initpass, new: 'StaffCkPass1!' });

    // ================= 2. 自定义字段引擎 CRUD + 必填拦截 + 导出自定义列 =================
    console.log('2. 自定义字段引擎 CRUD、必填校验与总表导出');
    const sfInit = await adm.call('GET', '/api/student-fields');
    ok('GET /api/student-fields 返回内置字段（>=18 项）', sfInit.status === 200 && sfInit.j.fields.length >= 18);

    const fName = sfInit.j.fields.find(f => f.key === 'name');
    const fSex = sfInit.j.fields.find(f => f.key === 'sex');
    const fOrig = sfInit.j.fields.find(f => f.key === 'orig_major');
    const fSchool = sfInit.j.fields.find(f => f.key === 'school');

    const closeName = await adm.call('POST', '/api/student-fields/save', { id: fName.id, rule: 'closed' });
    const closeSex = await adm.call('POST', '/api/student-fields/save', { id: fSex.id, rule: 'closed' });
    const delBuiltin = await adm.call('POST', '/api/student-fields/delete', { id: fOrig.id });
    ok('name/sex 禁止关闭 400 且内置字段禁止删除 400',
      closeName.status === 400 && closeSex.status === 400 && delBuiltin.status === 400,
      JSON.stringify({ cn: closeName.status, cs: closeSex.status, db: delBuiltin.status }));

    // 改名 + 改选项 + 改规则
    const updOrig = await adm.call('POST', '/api/student-fields/save', { id: fOrig.id, label: '本科原专业', rule: 'optional' });
    const updSch = await adm.call('POST', '/api/student-fields/save', { id: fSchool.id, options: [...fSchool.options, '乐恩合作医学院'] });
    ok('内置字段支持改名与扩展单选选项',
      updOrig.status === 200 && updOrig.j.field.label === '本科原专业' &&
      updSch.status === 200 && updSch.j.field.options.includes('乐恩合作医学院'),
      JSON.stringify({ orig: updOrig.j.field && updOrig.j.field.label, opts: updSch.j.field && updSch.j.field.options }));

    // 新增自定义导入字段（必填）+ 自定义报到字段（必填）+ 临时待删字段
    const cfShirt = await adm.call('POST', '/api/student-fields/save', {
      key: 'cf_tshirt', label: '营服尺码', field_type: 'select', options: ['M', 'L', 'XL'], rule: 'required', category: 'import',
    });
    const cfAllergy = await adm.call('POST', '/api/student-fields/save', {
      key: 'cf_allergy', label: '过敏补充', field_type: 'text', rule: 'required', category: 'checkin',
    });
    const cfTmp = await adm.call('POST', '/api/student-fields/save', {
      key: 'cf_temp_del', label: '临时字段', field_type: 'text', rule: 'optional', category: 'import',
    });
    const delTmp = await adm.call('POST', '/api/student-fields/delete', { id: cfTmp.j.field.id });
    ok('新增自定义字段 cf_* 与删除自定义字段均生效',
      cfShirt.status === 200 && cfShirt.j.field.key === 'cf_tshirt' && cfShirt.j.field.is_builtin === false &&
      cfAllergy.status === 200 && cfAllergy.j.field.key === 'cf_allergy' &&
      delTmp.status === 200 && !delTmp.j.fields.some(f => f.key === 'cf_temp_del'),
      JSON.stringify({ s: cfShirt.status, a: cfAllergy.status, d: delTmp.status }));

    // 导入缺失必填自定义字段拦截 + 补齐后成功
    const impMissingCf = await adm.call('POST', '/api/students/import', {
      filename: 'miss_cf.xlsx',
      b64: makeXlsx([
        ['姓名', '性别', '本人电话', '班级'],
        ['缺尺码生', '男', '13911110001', '临床冲刺班'],
      ]).toString('base64'),
    });
    ok('导入缺失必填自定义字段「营服尺码」被拦截报错',
      impMissingCf.status === 200 && impMissingCf.j.ok === 0 && impMissingCf.j.errors.length === 1 && /营服尺码/.test(impMissingCf.j.errors[0].msg),
      JSON.stringify(impMissingCf.j));

    const impWithCf = await adm.call('POST', '/api/students/import', {
      filename: 'with_cf.xlsx',
      b64: makeXlsx([
        ['姓名', '性别', '本人电话', '本科原专业', '营服尺码', '是否住宿', '房型', '学费', '面授定金', '面授审查', '班级', '报到号'],
        ['王三', '男', '13911110002', '护理', 'XL', '住宿', '4人间', '已交清', '500', '定金住宿费已交', '临床冲刺班', 'BD001'],
      ]).toString('base64'),
    });
    ok('带自定义列与改名列导入成功',
      impWithCf.status === 200 && impWithCf.j.ok === 1 && impWithCf.j.errors.length === 0,
      JSON.stringify(impWithCf.j));

    const stuWang3 = (await adm.call('GET', '/api/students?q=王三')).j.students[0];
    // 报到缺少必填 checkin 自定义字段拦截，补齐后 200 且保留 BD001
    const ckMissAllergy = await adm.call('POST', '/api/checkin/confirm', {
      student_id: stuWang3.id, phone: '13911110002',
    });
    ok('报到缺失必填报到字段「过敏补充」拦截 400',
      ckMissAllergy.status === 400 && /过敏补充/.test(ckMissAllergy.j.error || ''),
      JSON.stringify(ckMissAllergy.j));

    const ckWang3 = await adm.call('POST', '/api/checkin/confirm', {
      student_id: stuWang3.id, phone: '13911110002', extra: { cf_allergy: '无过敏史' },
    });
    ok('报到补齐自定义字段成功且已有报到号 BD001 保留原值',
      ckWang3.status === 200 && ckWang3.j.student.report_no === 'BD001' &&
      ckWang3.j.student.extra && ckWang3.j.student.extra.cf_tshirt === 'XL' && ckWang3.j.student.extra.cf_allergy === '无过敏史',
      JSON.stringify(ckWang3.j));

    // camp-roster JSON 与 XLSX 包含自定义字段与 v5 新列
    const rosterJson = await adm.call('GET', '/api/export/camp-roster');
    const rosterXlsx = await adm.call('GET', '/api/export/camp-roster?format=xlsx');
    const parsedRoster = parseSpreadsheet('roster.xlsx', rosterXlsx.buf.toString('base64'));
    const hdrRow = parsedRoster[0] || [];
    const wangRow = parsedRoster.find(r => r.includes('王三')) || [];
    ok('camp-roster 导出（JSON/XLSX）包含 v5 新列与启用自定义字段列',
      rosterJson.status === 200 && rosterXlsx.status === 200 &&
      ['原专业', '是否住宿', '房型', '面授定金', '面授审查', '营服尺码', '过敏补充'].every(col => hdrRow.includes(col)) &&
      wangRow[hdrRow.indexOf('营服尺码')] === 'XL' &&
      wangRow[hdrRow.indexOf('过敏补充')] === '无过敏史' &&
      wangRow[hdrRow.indexOf('报到号')] === 'BD001',
      JSON.stringify({ hdrRow, wangRow }));

    // 将两个测试自定义字段放宽为 optional，以便后续场景聚焦测试表头/门禁/房型
    await adm.call('POST', '/api/student-fields/save', { id: cfShirt.j.field.id, rule: 'optional' });
    await adm.call('POST', '/api/student-fields/save', { id: cfAllergy.j.field.id, rule: 'optional' });

    // ================= 3. 新双行合并表头直导（正反序 + 错别字兼容 + 纯备注行跳过） =================
    console.log('3. 新双行合并表头直导（住宿费->房型/金额正反序 + 末交清/末交 + 纯备注跳过）');
    const xlsxForward = makeXlsx([
      ['2026乐恩集训营新生总表'],
      ['姓名', '课型', '性别', '本科原专业', '本人电话', '是否住宿', '学费', '住宿费', '', '面授定金', '面授审查', '班级'],
      ['', '', '', '', '', '', '', '房型', '金额', '', '', ''],
      ['张一', '全年集训', '男', '临床医学', '13922220001', '住宿', '已交清', '4人间', '1800', '500', '定金住宿费已交', '临床冲刺班'],
      ['李二', '全年集训', '男', '药学', '13922220002', '住宿', '已交清', '4人间', '1800', '500', '定金住宿费末交', '临床冲刺班'],
      ['赵未缴', '半年集训', '男', '护理', '13922220003', '住宿', '末交清', '4人间', '1800', '500', '定金住宿费末交', '临床冲刺班'],
      ['孙特批', '半年集训', '男', '护理', '13922220004', '住宿', '末交清', '6人间', '1200', '300', '定金住宿费末交', '临床冲刺班'],
      ['周走读', '考前冲刺', '男', '口腔医学', '13922220005', '走读', '已交清', '', '', '0', '', '临床冲刺班'],
      ['注：以上为首批集训名单，请在报到日前完成核验'],
    ]);
    const impFwd = await adm.call('POST', '/api/students/import', {
      filename: 'forward.xlsx', b64: xlsxForward.toString('base64'), default_campus: '通达校区',
    });
    ok('正序双行合并表头（住宿费->房型/金额）直导 5 人且自动跳过纯备注行',
      impFwd.status === 200 && impFwd.j.ok === 5 && impFwd.j.errors.length === 0,
      JSON.stringify(impFwd.j));

    // 反序双行合并表头：住宿费 -> 金额 / 房型
    const xlsxReverse = makeXlsx([
      ['姓名', '性别', '本人电话', '是否住宿', '学费', '住宿费', '', '面授定金', '面授审查', '班级'],
      ['', '', '', '', '', '金额', '房型', '', '', ''],
      ['吴反序', '男', '13922220006', '住宿', '已交清', '2400', '4人间', '600', '定金住宿费已交', '临床冲刺班'],
      ['备注：本行无手机号与姓名字段，应被跳过'],
    ]);
    const impRev = await adm.call('POST', '/api/students/import', {
      filename: 'reverse.xlsx', b64: xlsxReverse.toString('base64'), default_campus: '通达校区',
    });
    const stuRev = (await adm.call('GET', '/api/students?q=吴反序')).j.students[0];
    ok('反序双行合并表头（住宿费->金额/房型）正确落库房型/金额/定金/审查',
      impRev.status === 200 && impRev.j.ok === 1 && impRev.j.errors.length === 0 &&
      stuRev && stuRev.room_type === '4人间' && Number(stuRev.lodging_fee_target) === 2400 &&
      Number(stuRev.face_deposit) === 600 && stuRev.face_audit === '定金住宿费已交',
      JSON.stringify({ imp: impRev.j, stuRev }));

    const allStus = (await adm.call('GET', '/api/students')).j.students;
    const byName = Object.fromEntries(allStus.map(s => [s.name, s]));
    ok('错别字「末交清」「定金住宿费末交」归一化准确',
      byName['李二'].face_audit === '定金住宿费未交' &&
      byName['赵未缴'].face_audit === '定金住宿费未交' &&
      byName['张一'].face_audit === '定金住宿费已交' &&
      byName['周走读'].lodging === '走读',
      JSON.stringify({ li: byName['李二'].face_audit, zhao: byName['赵未缴'].face_audit, zhang: byName['张一'].face_audit, zhou: byName['周走读'].lodging }));

    // ================= 4. 报到页学费硬拦截 + fee.override 权限校验 =================
    console.log('4. 报到学费硬拦截与特批权限校验');
    const ckUnpaid = await adm.call('POST', '/api/checkin/confirm', { student_id: byName['赵未缴'].id, phone: '13922220003' });
    ok('未交清学费报到被拦截 400 (code=TUITION_UNPAID)',
      ckUnpaid.status === 400 && ckUnpaid.j && ckUnpaid.j.code === 'TUITION_UNPAID',
      JSON.stringify(ckUnpaid.j));

    const ckStaffOverride = await staffCk.call('POST', '/api/checkin/confirm', {
      student_id: byName['赵未缴'].id, phone: '13922220003', override_fee: true, override_reason: '无权越权特批',
    });
    ok('无 fee.override 权限员工传 override_fee:true 返回 403',
      ckStaffOverride.status === 403,
      JSON.stringify({ status: ckStaffOverride.status, j: ckStaffOverride.j }));

    const ckAdminOverride = await adm.call('POST', '/api/checkin/confirm', {
      student_id: byName['孙特批'].id, phone: '13922220004', override_fee: true, override_reason: '校长现场特批',
    });
    ok('校长（有 fee.override）填写特批原因后可放行未交学费报到 200',
      ckAdminOverride.status === 200 && ckAdminOverride.j.student.status === '报到中',
      JSON.stringify(ckAdminOverride.j));

    // 赵未缴交清学费后，普通报到员可直接办理报到 200
    await adm.call('POST', '/api/fees/set', { student_id: byName['赵未缴'].id, item: '学费', amount: 8800, paid: true, method: '微信' });
    const ckAfterPay = await staffCk.call('POST', '/api/checkin/confirm', { student_id: byName['赵未缴'].id, phone: '13922220003' });
    ok('补交学费后普通报到员可直接办理报到 200',
      ckAfterPay.status === 200 && ckAfterPay.j.student.status === '报到中',
      JSON.stringify(ckAfterPay.j));

    // ================= 5. report_no 自动生成规则 =================
    console.log('5. report_no 自动生成规则（LC01001张 / LC01002李）');
    // 清除赵未缴/孙特批自动生成的序号干扰：先测独立班级 LC02 或直接观察 LC01 连续递增
    const cls2Res = await adm.call('POST', '/api/classes/save', { name: '编号验证班', campus_id: cpId, class_code: 'LC01' });
    // 注：上面临床冲刺班已用 LC01，孙特批/赵未缴已占 LC01001孙 / LC01002赵；我们再建独立 class_code='LC99' 测从 001 起步，并验证临床冲刺班继续顺编
    const cls99 = await adm.call('POST', '/api/classes/save', { name: '独立编码班', campus_id: cpId, class_code: 'LC99' });
    const sA = (await adm.call('POST', '/api/student/add', {
      name: '张甲', sex: '男', phone: '13933330001', campus: '通达校区', class_name: '独立编码班', lodging: '走读',
    })).j.student;
    const sB = (await adm.call('POST', '/api/student/add', {
      name: '李乙', sex: '女', phone: '13933330002', campus: '通达校区', class_name: '独立编码班', lodging: '走读',
    })).j.student;
    const sC = (await adm.call('POST', '/api/student/add', {
      name: '陈保留', sex: '男', phone: '13933330003', campus: '通达校区', class_name: '独立编码班', lodging: '走读', report_no: 'BD001',
    })).j.student;
    for (const st of [sA, sB, sC]) {
      await adm.call('POST', '/api/fees/set', { student_id: st.id, item: '学费', amount: 6000, paid: true, method: '微信' });
    }
    const ckA = await adm.call('POST', '/api/checkin/confirm', { student_id: sA.id, phone: sA.phone });
    const ckB = await adm.call('POST', '/api/checkin/confirm', { student_id: sB.id, phone: sB.phone });
    const ckC = await adm.call('POST', '/api/checkin/confirm', { student_id: sC.id, phone: sC.phone });
    ok('class_code 自动按班内顺编 LC99001张 / LC99002李 且保留已有 BD001',
      cls2Res.status === 200 && cls99.status === 200 &&
      ckA.j.student.report_no === 'LC99001张' &&
      ckB.j.student.report_no === 'LC99002李' &&
      ckC.j.student.report_no === 'BD001',
      JSON.stringify({ a: ckA.j.student.report_no, b: ckB.j.student.report_no, c: ckC.j.student.report_no }));

    // 临床冲刺班：张一、李二、周走读、吴反序办理报到（学费均已交清）
    const ckZhang1 = await adm.call('POST', '/api/checkin/confirm', { student_id: byName['张一'].id, phone: '13922220001' });
    const ckLi2 = await adm.call('POST', '/api/checkin/confirm', { student_id: byName['李二'].id, phone: '13922220002' });
    const ckZhou = await adm.call('POST', '/api/checkin/confirm', { student_id: byName['周走读'].id, phone: '13922220005' });
    const ckRev = await adm.call('POST', '/api/checkin/confirm', { student_id: byName['吴反序'].id, phone: '13922220006' });
    ok('住宿生欠住宿费（李二）与走读生（周走读）学费已交清均可顺利报到',
      ckZhang1.status === 200 && ckLi2.status === 200 && ckZhou.status === 200 && ckRev.status === 200 &&
      /^LC01\d{3}张$/.test(ckZhang1.j.student.report_no) && /^LC01\d{3}李$/.test(ckLi2.j.student.report_no),
      JSON.stringify({ z1: ckZhang1.j.student.report_no, l2: ckLi2.j.student.report_no }));

    // ================= 6. 走读/住宿分流 + 财务欠费筛选 + face_audit 联动 + 房型匹配 =================
    console.log('6. 走读/住宿分流、财务欠费队列、face_audit 自动同步与宿舍房型匹配');
    // 建男宿：6人间 (601) 先建，4人间 (401) 后建，验证自动/一键分宿不会误落 6人间
    await adm.call('POST', '/api/dorms/save', { campus: '通达校区', building: '1号楼', floor: 6, room: '601', sex: '男', beds: 6, room_type: '6人间' });
    await adm.call('POST', '/api/dorms/save', { campus: '通达校区', building: '1号楼', floor: 4, room: '401', sex: '男', beds: 4, room_type: '4人间' });
    const dormList = (await adm.call('GET', '/api/dorms')).j.dorms;
    const d601 = dormList.find(d => d.room === '601');
    const d401 = dormList.find(d => d.room === '401');

    // 财务欠费筛选（/api/fees 与 /api/fees/list 双入口）
    const feesLodg = await adm.call('GET', '/api/fees?filter=arrears_lodging');
    const feesLodgAlias = await adm.call('GET', '/api/fees/list?filter=arrears_lodging');
    const lodgNames = (feesLodg.j.students || []).map(s => s.name);
    ok('财务欠住宿费筛选包含李二且排除走读生周走读，且返回 arrears_summary',
      feesLodg.status === 200 && feesLodgAlias.status === 200 &&
      lodgNames.includes('李二') && !lodgNames.includes('周走读') &&
      feesLodg.j.arrears_summary && feesLodg.j.arrears_summary.lodging_unpaid >= 1 &&
      feesLodgAlias.j.students.length === feesLodg.j.students.length,
      JSON.stringify({ lodgNames, summary: feesLodg.j.arrears_summary }));

    // 走读生缴报名费+书费+学费（不缴住宿费）即 fee_ok=true
    for (const it of ['报名费', '书费']) {
      await adm.call('POST', '/api/fees/set', { student_id: byName['周走读'].id, item: it, amount: 500, paid: true, method: '微信' });
    }
    const zhouDet = (await adm.call('POST', '/api/student/detail', { id: byName['周走读'].id })).j;
    ok('走读生免住宿费：交齐报名费/书费/学费后 fee_ok===true',
      zhouDet.fee_ok === true,
      JSON.stringify({ fee_ok: zhouDet.fee_ok, fees: zhouDet.fees }));

    // 走读生分宿拦截 400 WALKIN_NO_DORM
    const walkAssign = await adm.call('POST', '/api/dorm/assign', { student_id: byName['周走读'].id, dorm_id: d401.id });
    const walkQuick = await adm.call('POST', '/api/dorm/quick-assign', { student_id: byName['周走读'].id });
    ok('走读生调用 dorm/assign 与 quick-assign 均返回 400 WALKIN_NO_DORM',
      walkAssign.status === 400 && walkAssign.j.code === 'WALKIN_NO_DORM' &&
      walkQuick.status === 400 && walkQuick.j.code === 'WALKIN_NO_DORM',
      JSON.stringify({ a: walkAssign.j, q: walkQuick.j }));

    // 住宿生李二未交住宿费分宿拦截 400 LODGING_FEE_UNPAID
    const unpaidLodgAssign = await adm.call('POST', '/api/dorm/assign', { student_id: byName['李二'].id, dorm_id: d401.id });
    ok('住宿生未交住宿费分宿拦截 400 LODGING_FEE_UNPAID',
      unpaidLodgAssign.status === 400 && unpaidLodgAssign.j.code === 'LODGING_FEE_UNPAID',
      JSON.stringify(unpaidLodgAssign.j));

    // 张一/吴反序补齐报名费与书费，以便参与 quick-assign 与 auto（住宿费+学费已由导入同步 paid=1）
    for (const nm of ['张一', '吴反序']) {
      for (const it of ['报名费', '书费']) {
        await adm.call('POST', '/api/fees/set', { student_id: byName[nm].id, item: it, amount: 500, paid: true, method: '微信' });
      }
    }

    // 4人间学员张一：quick-assign 只分进 401（4人间），不会落入先建的 601（6人间）
    const qaZ1 = await adm.call('POST', '/api/dorm/quick-assign', { student_id: byName['张一'].id });
    ok('4人间学员 quick-assign 精准匹配 4人间(401)',
      qaZ1.status === 200 && qaZ1.j.dorm && qaZ1.j.dorm.room === '401',
      JSON.stringify(qaZ1.j));

    // dorm/auto：走读生周走读计入 skipped_walkin，未交住宿费李二计入 skipped_unpaid_lodging，4人间吴反序精准分入 401
    const autoRes = await adm.call('POST', '/api/dorm/auto', { campus: '通达校区' });
    const revDet = (await adm.call('POST', '/api/student/detail', { id: byName['吴反序'].id })).j;
    ok('dorm/auto 跳过走读与欠住宿费，并将 4人间吴反序精准分入 401',
      autoRes.status === 200 &&
      autoRes.j.skipped_walkin >= 1 &&
      autoRes.j.skipped_unpaid_lodging >= 1 &&
      revDet.dorm && revDet.dorm.room === '401',
      JSON.stringify({ auto: autoRes.j, revDorm: revDet.dorm }));

    // 李二补交住宿费 -> face_audit 自动从「定金住宿费未交」同步为「定金住宿费已交」
    await adm.call('POST', '/api/fees/set', { student_id: byName['李二'].id, item: '住宿费', amount: 1800, paid: true, method: '微信' });
    for (const it of ['报名费', '书费']) {
      await adm.call('POST', '/api/fees/set', { student_id: byName['李二'].id, item: it, amount: 500, paid: true, method: '微信' });
    }
    const li2AfterPay = (await adm.call('POST', '/api/student/detail', { id: byName['李二'].id })).j.student;
    ok('登记住宿费已缴后 face_audit 自动同步为「定金住宿费已交」',
      li2AfterPay.face_audit === '定金住宿费已交',
      JSON.stringify({ face_audit: li2AfterPay.face_audit }));

    // 4人间学员李二手动分入 6人间(601) -> 409 ROOM_TYPE_MISMATCH
    const mismatch409 = await adm.call('POST', '/api/dorm/assign', { student_id: byName['李二'].id, dorm_id: d601.id });
    ok('4人间学员手动分入 6人间返回 409 ROOM_TYPE_MISMATCH',
      mismatch409.status === 409 && mismatch409.j && mismatch409.j.code === 'ROOM_TYPE_MISMATCH',
      JSON.stringify(mismatch409.j));

    // 二次确认 allow_room_type_mismatch: true -> 200 并写入 dorm.room_type_mismatch 审计
    const mismatchOk = await adm.call('POST', '/api/dorm/assign', {
      student_id: byName['李二'].id, dorm_id: d601.id, allow_room_type_mismatch: true,
    });
    const audRows = (await adm.call('GET', '/api/audit?limit=30')).j.rows || [];
    const hasMismatchAud = audRows.some(r => r.action === 'dorm.room_type_mismatch' && String(r.target) === String(byName['李二'].id));
    ok('传 allow_room_type_mismatch:true 跨户型分宿成功且落盘 dorm.room_type_mismatch 审计',
      mismatchOk.status === 200 && hasMismatchAud,
      JSON.stringify({ status: mismatchOk.status, hasMismatchAud }));

    // ================= 7. P1/P2 审查专项防回归断言 =================
    console.log('7. P1/P2 审查专项防回归（feeOkSql 统一口径 / 受限账号禁改全校字段 / 01与011报到号前缀防跳号 / 更新导入不降级已缴）');
    // 7.1 新模板导入且仅缴学费的走读生 + 仅缴学费与住宿费的住宿生（均无报名费/书费）在 classroom/auto-seat(only_paid:true) 与 dorm/auto 中均为已缴齐
    const clsNF = (await adm.call('POST', '/api/classes/save', { name: '新流专班', campus_id: cpId, class_code: 'NF01' })).j.id;
    const crV5 = (await adm.call('POST', '/api/classrooms/save', {
      campus: '通达校区', name: 'V5教室', location: '教学楼5层', rows: 2, cols: 4, class_id: clsNF,
    })).j.id;
    await adm.call('POST', '/api/dorms/save', {
      campus: '通达校区', building: '1号楼', floor: 4, room: '402', sex: '男', beds: 4, room_type: '4人间',
    });
    const nfXlsx = makeXlsx([
      ['姓名', '性别', '本人电话', '是否住宿', '学费', '住宿费', '', '面授审查', '班级'],
      ['', '', '', '', '', '房型', '金额', '', ''],
      ['新流走读', '男', '13944440001', '走读', '已交清', '', '', '', '新流专班'],
      ['新流住宿', '男', '13944440002', '住宿', '已交清', '4人间', '1800', '定金住宿费已交', '新流专班'],
    ]);
    await adm.call('POST', '/api/students/import', {
      filename: 'newflow.xlsx', b64: nfXlsx.toString('base64'), default_campus: '通达校区',
    });
    const nfList = (await adm.call('GET', '/api/students?q=新流')).j.students;
    const stuNfWalk = nfList.find(s => s.name === '新流走读');
    const stuNfDorm = nfList.find(s => s.name === '新流住宿');
    await adm.call('POST', '/api/checkin/confirm', { student_id: stuNfWalk.id, phone: '13944440001' });
    await adm.call('POST', '/api/checkin/confirm', { student_id: stuNfDorm.id, phone: '13944440002' });

    const autoSeatNf = await adm.call('POST', '/api/classroom/auto-seat', {
      classroom_id: crV5, only_paid: true, dry_run: false,
    });
    const layNf = (await adm.call('GET', `/api/classroom/layout?classroom_id=${crV5}`)).j;
    const seatedIds = new Set((layNf.seats || []).filter(s => s.occupant).map(s => s.occupant.student_id));
    const autoDormNf = await adm.call('POST', '/api/dorm/auto', { campus: '通达校区' });
    const nfDormDet = (await adm.call('POST', '/api/student/detail', { id: stuNfDorm.id })).j;
    ok('v5 新模板仅缴学费走读生与学费+住宿费住宿生在 classroom/auto-seat(only_paid) 与 dorm/auto 中均识别为已缴齐',
      autoSeatNf.status === 200 && autoSeatNf.j.skipped_unpaid === 0 &&
      seatedIds.has(stuNfWalk.id) && seatedIds.has(stuNfDorm.id) &&
      autoDormNf.status === 200 && nfDormDet.dorm && ['401', '402'].includes(nfDormDet.dorm.room),
      JSON.stringify({ seat: autoSeatNf.j, seatedIds: [...seatedIds], dorm: nfDormDet.dorm }));

    // 7.2 单班范围账号（scope.type !== 'all'，持 student.edit）调 student-fields/save 与 /delete 均返回 403
    await adm.call('POST', '/api/positions/save', {
      name: '单班班主任',
      perms: ['student.view', 'student.edit'],
      scope: { type: 'classes', classes: ['临床冲刺班'] },
    });
    const pScoped = (await adm.call('GET', '/api/positions')).j.positions.find(p => p.name === '单班班主任').id;
    const uScopedAdd = await adm.call('POST', '/api/users/add', { name: '单班师', phone: '13900005009', position_id: pScoped });
    const scopedStaff = jar();
    await scopedStaff.call('POST', '/api/login', { username: '13900005009', password: uScopedAdd.j.initpass });
    await scopedStaff.call('POST', '/api/my/password', { old: uScopedAdd.j.initpass, new: 'ScopedPass1!' });
    const sfSave403 = await scopedStaff.call('POST', '/api/student-fields/save', { id: fOrig.id, rule: 'closed' });
    const sfDel403 = await scopedStaff.call('POST', '/api/student-fields/delete', { id: cfShirt.j.field.id });
    ok('单班范围账号调用 student-fields/save 与 /delete 均被拒绝 403',
      sfSave403.status === 403 && sfDel403.status === 403,
      JSON.stringify({ save: sfSave403.status, del: sfDel403.status }));

    // 7.3 class_code 前缀包含（01 vs 011）不跳号：011 班先出 011001杨，01 班须出 01001马
    await adm.call('POST', '/api/classes/save', { name: '前缀011班', campus_id: cpId, class_code: '011' });
    await adm.call('POST', '/api/classes/save', { name: '前缀01班', campus_id: cpId, class_code: '01' });
    const s011 = (await adm.call('POST', '/api/student/add', {
      name: '杨一', sex: '男', phone: '13955550011', campus: '通达校区', class_name: '前缀011班', lodging: '走读',
    })).j.student;
    const s01 = (await adm.call('POST', '/api/student/add', {
      name: '马二', sex: '女', phone: '13955550001', campus: '通达校区', class_name: '前缀01班', lodging: '走读',
    })).j.student;
    await adm.call('POST', '/api/fees/set', { student_id: s011.id, item: '学费', amount: 6000, paid: true, method: '微信' });
    await adm.call('POST', '/api/fees/set', { student_id: s01.id, item: '学费', amount: 6000, paid: true, method: '微信' });
    const ck011 = await adm.call('POST', '/api/checkin/confirm', { student_id: s011.id, phone: s011.phone });
    const ck01 = await adm.call('POST', '/api/checkin/confirm', { student_id: s01.id, phone: s01.phone });
    ok('01 班与 011 班并存时，01 班新报到生成 01001马（不被 011001杨 误扰跳号）',
      ck011.status === 200 && ck011.j.student.report_no === '011001杨' &&
      ck01.status === 200 && ck01.j.student.report_no === '01001马',
      JSON.stringify({ r011: ck011.j && ck011.j.student && ck011.j.student.report_no, r01: ck01.j && ck01.j.student && ck01.j.student.report_no }));

    // 7.4 students/import (dup_mode: 'update') 用旧表「未交清」重导已缴清学费学员时，不得将 paid=1 降级为 0
    const downgradeXlsx = makeXlsx([
      ['姓名', '性别', '本人电话', '是否住宿', '学费', '班级'],
      ['新流走读', '男', '13944440001', '走读', '未交清', '新流专班'],
    ]);
    const impDowngrade = await adm.call('POST', '/api/students/import', {
      filename: 'old_table.xlsx', b64: downgradeXlsx.toString('base64'), default_campus: '通达校区', dup_mode: 'update',
    });
    const walkAfterUpd = (await adm.call('POST', '/api/student/detail', { id: stuNfWalk.id })).j;
    const tuitionRow = (walkAfterUpd.fees || []).find(f => f.item === '学费');
    ok('dup_mode=update 用旧表「未交清」重导已缴学费学员不降级 paid=1',
      impDowngrade.status === 200 && tuitionRow && tuitionRow.paid === 1,
      JSON.stringify({ imp: impDowngrade.j, tuitionRow }));

    // ================= 8. 静态红线检查 =================
    console.log('8. 前端静态安全红线检查');
    const jsFiles = walkJsFiles(path.join(ROOT, 'public', 'js'));
    const innerHtmlHits = [];
    const storageHits = [];
    const verHits = [];
    for (const f of jsFiles) {
      const rel = path.relative(ROOT, f);
      const src = fs.readFileSync(f, 'utf8');
      if (/\.innerHTML\b/.test(src)) innerHtmlHits.push(rel);
      const base = path.basename(f);
      if (base !== 'api.js' && base !== 'theme-init.js' && /\b(?:localStorage|sessionStorage)\b/.test(src)) {
        storageHits.push(rel);
      }
      if (/from\s+['"]\.\.?\/[^'"]+\?v=/.test(src)) verHits.push(rel);
    }
    ok('public/js 全量零 .innerHTML、零裸 localStorage/sessionStorage（api.js/theme-init.js 除外）、零硬编码相对 ?v=',
      innerHtmlHits.length === 0 && storageHits.length === 0 && verHits.length === 0,
      JSON.stringify({ innerHtmlHits, storageHits, verHits }));

    console.log(`\nv5.0.0 专项回归完成：${pass} 通过 / ${fail} 失败`);
  } finally {
    await stopServer(proc.srv);
    try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch {}
  }
  process.exit(fail ? 1 : 0);
})();
