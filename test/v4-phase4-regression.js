'use strict';
/* 乐恩办公系统 v4.4.0 (Phase 4) 专项回归测试：
   1. DB v19 → v20 无损迁移（老数据零丢失、校长42项/13组、老岗位平滑补权、7张新表及索引）
   2. 磁盘媒体引擎（JPEG/PNG 落盘、ETag/304/nosniff、拒收 SVG/HTML 400、拒收超 600KB 400、防路径穿越、跨校区 403、未登录 401）
   3. 维修管理闭环（宿舍/公共区上报、暂缓无原因400/有原因成功、结案无完工照400/有完工照成功、删除）
   4. 巡查记录闭环（分配任务、打卡无照400/带照成功自动标done、后端强制写入登录人、异常一键转报维修单/问题单）
   5. 问题上报闭环（关联学员自动回填校区/班级/宿舍、指派跟进结案、跨校区403）
   6. 学员考勤上报闭环（请假自动预标、拦外班400、缺省出勤、幂等更新、abnormal_items 明细）
   7. 徽标/总览新队列 + 校区改名/force_clear 删除级联 6 张新表 + 全量前端静态红线
   运行：node test/v4-phase4-regression.js   （自起自停临时实例） */
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { hashPasswordSync } = require('../lib/auth');
const { readMediaSafe } = require('../lib/media');
const { today } = require('../lib/util');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.LENEN_V44_PORT) || 8824;
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// 最小合法 JPEG / PNG 测试字节（仅 1x1 像素，远小于 600KB）
const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=';
const TINY_JPEG_BUF = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);
const TINY_JPEG_DATA_URL = `data:image/jpeg;base64,${TINY_JPEG_BUF.toString('base64')}`;
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_B64}`;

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
  // ================= 1. DB v19 -> v20 无损迁移 =================
  console.log('1. DB v19 -> v20 无损迁移');
  const migDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lenen-v44mig-'));
  const migDbPath = path.join(migDir, 'lenen.db');
  const mdb = new DatabaseSync(migDbPath);
  const oldPw = hashPasswordSync('OldV19Pass!');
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
    CREATE TABLE office_supplies(id INTEGER PRIMARY KEY AUTOINCREMENT, campus TEXT NOT NULL DEFAULT '', name TEXT NOT NULL, unit TEXT NOT NULL DEFAULT '件', stock INTEGER NOT NULL DEFAULT 0, total_in INTEGER NOT NULL DEFAULT 0, min_stock INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0, note TEXT NOT NULL DEFAULT '', created_at TEXT, created_by TEXT DEFAULT '', UNIQUE(campus, name));
    CREATE TABLE office_loans(id INTEGER PRIMARY KEY AUTOINCREMENT, item_id INTEGER NOT NULL, campus TEXT NOT NULL DEFAULT '', borrower_name TEXT NOT NULL, borrower_user_id INTEGER DEFAULT NULL, qty INTEGER NOT NULL, returned_qty INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'borrowed', borrow_at TEXT NOT NULL, return_at TEXT DEFAULT '', due_at TEXT DEFAULT '', note TEXT NOT NULL DEFAULT '', by TEXT DEFAULT '', return_by TEXT DEFAULT '');
    CREATE TABLE office_logs(id INTEGER PRIMARY KEY AUTOINCREMENT, item_id INTEGER NOT NULL, item_name TEXT NOT NULL DEFAULT '', campus TEXT NOT NULL DEFAULT '', action TEXT NOT NULL, delta INTEGER NOT NULL, stock_before INTEGER NOT NULL, stock_after INTEGER NOT NULL, loan_id INTEGER DEFAULT NULL, borrower_name TEXT DEFAULT '', note TEXT NOT NULL DEFAULT '', at TEXT NOT NULL, by TEXT DEFAULT '');
    CREATE TABLE water_cards(id INTEGER PRIMARY KEY AUTOINCREMENT, campus TEXT NOT NULL DEFAULT '', card_no TEXT UNIQUE NOT NULL, status TEXT NOT NULL DEFAULT 'idle', student_id INTEGER DEFAULT NULL, issued_at TEXT DEFAULT '', issued_by TEXT DEFAULT '', returned_at TEXT DEFAULT '', note TEXT NOT NULL DEFAULT '', created_at TEXT, created_by TEXT DEFAULT '');
    CREATE TABLE water_card_logs(id INTEGER PRIMARY KEY AUTOINCREMENT, card_id INTEGER NOT NULL, card_no TEXT NOT NULL DEFAULT '', campus TEXT NOT NULL DEFAULT '', action TEXT NOT NULL, student_id INTEGER DEFAULT NULL, student_name TEXT DEFAULT '', note TEXT NOT NULL DEFAULT '', at TEXT NOT NULL, by TEXT DEFAULT '');
    PRAGMA user_version = 19;
  `);
  mdb.prepare('INSERT INTO positions(id,name,perms,scope,system,created_at) VALUES(?,?,?,?,?,?)')
    .run(1, '校长', '[]', JSON.stringify({ type: 'all' }), 1, '2026-12-01T00:00:00Z');
  mdb.prepare('INSERT INTO positions(id,name,perms,scope,system,created_at) VALUES(?,?,?,?,?,?)')
    .run(2, '老宿管岗', JSON.stringify(['student.view', 'dorm.manage']), JSON.stringify({ type: 'all' }), 0, '2026-12-01T00:00:00Z');
  mdb.prepare('INSERT INTO positions(id,name,perms,scope,system,created_at) VALUES(?,?,?,?,?,?)')
    .run(3, '老教务岗', JSON.stringify(['student.view', 'student.edit']), JSON.stringify({ type: 'all' }), 0, '2026-12-01T00:00:00Z');
  mdb.prepare('INSERT INTO positions(id,name,perms,scope,system,created_at) VALUES(?,?,?,?,?,?)')
    .run(4, '老考勤岗', JSON.stringify(['att.view', 'att.manual']), JSON.stringify({ type: 'all' }), 0, '2026-12-01T00:00:00Z');
  mdb.prepare('INSERT INTO users(id,username,name,phone,pass,position_id,status,must_change,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(1, 'admin', '校长', '', oldPw, 1, 'active', 0, '2026-12-01T00:00:00Z');
  mdb.prepare('INSERT INTO students(id,idcard,name,sex,phone,campus,class_name,status,created_at,created_by) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(41, makeId('13050320000101601'), '老生V19', '女', '13800007777', '主校区', '旧班', '在训', '2026-12-01T00:00:00Z', 'admin');
  mdb.close();

  const migProc = startServer(PORT + 1, migDir);
  const migBase = `http://127.0.0.1:${PORT + 1}`;
  try {
    if (!(await waitUp(migBase))) throw new Error('v19->v20 迁移服务启动超时');
    const migAdm = jar(migBase);
    const lres = await migAdm.call('POST', '/api/login', { username: 'admin', password: 'OldV19Pass!' });
    const posRes = await migAdm.call('GET', '/api/positions');
    const cdb = new DatabaseSync(migDbPath, { readOnly: true });
    const uv = cdb.prepare('PRAGMA user_version').get().user_version;
    const s41 = cdb.prepare('SELECT id, name FROM students WHERE id=41').get();
    const tbls = new Set(cdb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
    const idxs = new Set(cdb.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map(r => r.name));
    const oldDorm = JSON.parse(cdb.prepare('SELECT perms FROM positions WHERE id=2').get().perms);
    const oldEdit = JSON.parse(cdb.prepare('SELECT perms FROM positions WHERE id=3').get().perms);
    const oldAtt = JSON.parse(cdb.prepare('SELECT perms FROM positions WHERE id=4').get().perms);
    cdb.close();
    ok('v19->v20+ schema user_version >= 20、老数据零丢失、7 张新表及关键索引全在位',
      uv >= 20 && s41 && s41.name === '老生V19' &&
      ['media_files', 'repairs', 'patrol_tasks', 'patrol_logs', 'issues', 'att_reports', 'att_report_items'].every(t => tbls.has(t)) &&
      ['idx_media_campus', 'idx_repairs_campus_status', 'idx_ptasks_campus_date', 'idx_plogs_campus_at', 'idx_plogs_task', 'idx_issues_campus_status', 'idx_attrep_date_cls', 'idx_attitem_rep', 'idx_attitem_stu'].every(i => idxs.has(i)),
      JSON.stringify({ uv, s41 }));
    ok('v19->v20 校长自动同步 42 项权限 / 13 组，且三类老岗位平滑补权',
      lres.status === 200 && lres.j.user.perms.length === 42 &&
      posRes.j.permList.length === 42 && posRes.j.groups.length === 13 &&
      ['repair.report', 'repair.handle', 'patrol.assign', 'patrol.record', 'issue.report', 'issue.handle'].every(p => oldDorm.includes(p)) &&
      ['repair.report', 'issue.report', 'att.report'].every(p => oldEdit.includes(p)) &&
      !oldEdit.includes('repair.handle') &&
      oldAtt.includes('att.report'),
      JSON.stringify({ admLen: lres.j.user.perms.length, gLen: posRes.j.groups.length, oldDorm, oldEdit, oldAtt }));
  } finally {
    await stopServer(migProc.srv);
    try { fs.rmSync(migDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch {}
  }

  // ================= 2-7. 主服务实例 =================
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lenen-v44-'));
  const proc = startServer(PORT, dataDir);
  try {
    if (!(await waitUp(BASE))) throw new Error('v4.4 主测试服务启动超时');
    const anon = jar();
    const adm = jar();
    await adm.call('POST', '/api/login', { username: 'admin', password: 'change-me-on-first-login' });
    await adm.call('POST', '/api/my/password', { old: 'change-me-on-first-login', new: 'AdminV44Pass!' });

    const cpTD = (await adm.call('POST', '/api/campuses/save', { name: '通达校区' })).j.id;
    const cpMJ = (await adm.call('POST', '/api/campuses/save', { name: '睦佳校区' })).j.id;
    await adm.call('POST', '/api/classes/save', { name: '集训一班', campus_id: cpTD });
    await adm.call('POST', '/api/classes/save', { name: '睦佳一班', campus_id: cpMJ });

    // 受限范围账号（仅通达校区）
    await adm.call('POST', '/api/positions/save', {
      name: '通达后期员',
      perms: ['student.view', 'repair.report', 'repair.handle', 'patrol.assign', 'patrol.record', 'issue.report', 'issue.handle', 'att.report'],
      scope: { type: 'custom', campuses: ['通达校区'], classes: [], buildings: [], dorms: [] },
    });
    const pidTD = (await adm.call('GET', '/api/positions')).j.positions.find(p => p.name === '通达后期员').id;
    const pwTD = (await adm.call('POST', '/api/users/add', { name: '通达张工', phone: '13800005001', position_id: pidTD })).j.initpass;
    const uTD = jar();
    await uTD.call('POST', '/api/login', { username: '13800005001', password: pwTD });
    await uTD.call('POST', '/api/my/password', { old: pwTD, new: 'TdPassV44!' });

    // 双校区受限账号（用于验证不传 campus 上传返回 403）
    await adm.call('POST', '/api/positions/save', {
      name: '双校区后期员',
      perms: ['repair.report', 'patrol.record'],
      scope: { type: 'custom', campuses: ['通达校区', '睦佳校区'], classes: [], buildings: [], dorms: [] },
    });
    const pidDual = (await adm.call('GET', '/api/positions')).j.positions.find(p => p.name === '双校区后期员').id;
    const pwDual = (await adm.call('POST', '/api/users/add', { name: '双校李工', phone: '13800005002', position_id: pidDual })).j.initpass;
    const uDual = jar();
    await uDual.call('POST', '/api/login', { username: '13800005002', password: pwDual });
    await uDual.call('POST', '/api/my/password', { old: pwDual, new: 'DualPassV44!' });

    // ================= 2. 磁盘媒体引擎 =================
    console.log('2. 磁盘媒体引擎');
    const upJpg = await adm.call('POST', '/api/media/upload', { data_url: TINY_JPEG_DATA_URL, module: 'repair', campus: '通达校区' });
    const upPng = await adm.call('POST', '/api/media/upload', { data_url: TINY_PNG_DATA_URL, module: 'patrol', campus: '通达校区' });
    const upMJ = await adm.call('POST', '/api/media/upload', { data_url: TINY_PNG_DATA_URL, module: 'issue', campus: '睦佳校区' });
    const upSingleAuto = await uTD.call('POST', '/api/media/upload', { data_url: TINY_PNG_DATA_URL, module: 'repair' });
    const upSingleGet = upSingleAuto.j && upSingleAuto.j.id ? await uTD.call('GET', `/api/media?id=${upSingleAuto.j.id}`) : { status: 0 };
    const upDualNoCp = await uDual.call('POST', '/api/media/upload', { data_url: TINY_PNG_DATA_URL, module: 'repair' });
    const dbAuto = new DatabaseSync(path.join(dataDir, 'lenen.db'), { readOnly: true });
    const autoRow = upSingleAuto.j && upSingleAuto.j.id ? dbAuto.prepare('SELECT campus FROM media_files WHERE id=?').get(upSingleAuto.j.id) : null;
    dbAuto.close();
    ok('单校区范围账号不传 campus 自动回填且本人可读 200；双校区不传 campus 返回 403',
      upSingleAuto.status === 200 && autoRow && autoRow.campus === '通达校区' && upSingleGet.status === 200 && upDualNoCp.status === 403,
      JSON.stringify({ upSingle: upSingleAuto.status, autoRow, getSt: upSingleGet.status, dualSt: upDualNoCp.status }));
    const jpgId = upJpg.j && upJpg.j.id;
    const pngId = upPng.j && upPng.j.id;
    const mjMediaId = upMJ.j && upMJ.j.id;

    const mdbCheck = new DatabaseSync(path.join(dataDir, 'lenen.db'), { readOnly: true });
    const jpgRow = mdbCheck.prepare('SELECT rel_path, mime FROM media_files WHERE id=?').get(jpgId);
    mdbCheck.close();
    const diskExists = jpgRow && /^\d{4}-\d{2}\/.+\.jpg$/.test(jpgRow.rel_path) && fs.existsSync(path.join(dataDir, 'uploads', jpgRow.rel_path));

    const getAnon = await anon.call('GET', `/api/media?id=${jpgId}`);
    const getOk = await adm.call('GET', `/api/media?id=${jpgId}`);
    const etag = getOk.headers.get('etag');
    const get304 = await adm.call('GET', `/api/media?id=${jpgId}`, undefined, { 'If-None-Match': etag });
    const getCross403 = await uTD.call('GET', `/api/media?id=${mjMediaId}`);
    const getTrav400 = await adm.call('GET', '/api/media?id=../../etc/passwd');

    ok('媒体上传落盘 uploads/YYYY-MM/ 且 GET /api/media?id= 返回正确 MIME/ETag/304/nosniff/401/403',
      upJpg.status === 200 && upPng.status === 200 && diskExists &&
      getAnon.status === 401 && getOk.status === 200 &&
      getOk.headers.get('content-type') === 'image/jpeg' &&
      getOk.headers.get('x-content-type-options') === 'nosniff' &&
      !!etag && get304.status === 304 &&
      getCross403.status === 403 && getTrav400.status === 400,
      JSON.stringify({ up: upJpg.status, diskExists, anon: getAnon.status, okSt: getOk.status, mime: getOk.headers.get('content-type'), st304: get304.status, cross: getCross403.status, trav: getTrav400.status }));

    // SVG / HTML / >600KB 拦截 + readMediaSafe 路径穿越防护
    const svgData = 'data:image/svg+xml;base64,' + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString('base64');
    const htmlData = 'data:text/html;base64,' + Buffer.from('<h1>hi</h1>').toString('base64');
    const fakeSvg = 'data:image/png;base64,' + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>').toString('base64');
    const bigPng = 'data:image/png;base64,' + Buffer.alloc(605 * 1024, 0x41).toString('base64');
    const rSvg = await adm.call('POST', '/api/media/upload', { data_url: svgData, module: 'repair', campus: '通达校区' });
    const rHtml = await adm.call('POST', '/api/media/upload', { data_url: htmlData, module: 'repair', campus: '通达校区' });
    const rFake = await adm.call('POST', '/api/media/upload', { data_url: fakeSvg, module: 'repair', campus: '通达校区' });
    const rBig = await adm.call('POST', '/api/media/upload', { data_url: bigPng, module: 'repair', campus: '通达校区' });
    let travBlocked = false;
    try { readMediaSafe(dataDir, '../../etc/passwd'); } catch (e) { travBlocked = e && (e.status === 403 || e.status === 400); }
    ok('媒体引擎拒收 SVG/HTML/伪造魔数/超600KB (400) 且 readMediaSafe 防路径穿越',
      rSvg.status === 400 && rHtml.status === 400 && rFake.status === 400 && rBig.status === 400 && travBlocked,
      JSON.stringify([rSvg.status, rHtml.status, rFake.status, rBig.status, travBlocked]));

    // ================= 3. 维修管理闭环 =================
    console.log('3. 维修管理闭环');
    await adm.call('POST', '/api/dorms/save', { campus: '通达校区', building: 'A栋', floor: 1, room: '101', sex: '男', beds: 4 });
    const dormId = (await adm.call('GET', '/api/dorms?campus=' + encodeURIComponent('通达校区'))).j.dorms[0].id;
    const repDorm = await adm.call('POST', '/api/repairs/report', { dorm_id: dormId, description: '水龙头漏水', report_media_id: jpgId });
    const repPub = await adm.call('POST', '/api/repairs/report', { campus: '通达校区', building: '教学楼走廊', room: '2F西', location_type: 'public', description: '灯管闪烁' });
    const repId = repDorm.j && repDorm.j.id;
    const repPubId = repPub.j && repPub.j.id;
    const holdNoReason = await adm.call('POST', '/api/repairs/hold', { id: repId, hold_reason: '' });
    const holdOk = await adm.call('POST', '/api/repairs/hold', { id: repId, hold_reason: '等待五金配件到货' });
    const compNoPhoto = await adm.call('POST', '/api/repairs/complete', { id: repId, fix_note: '已换芯' });
    const compOk = await adm.call('POST', '/api/repairs/complete', { id: repId, fix_note: '已换阀芯不漏', fix_media_id: pngId });
    const repList = (await adm.call('GET', '/api/repairs/list?campus=' + encodeURIComponent('通达校区'))).j;
    const fixedItem = repList.items.find(i => i.id === repId);
    const delPub = await adm.call('POST', '/api/repairs/delete', { id: repPubId });
    ok('维修上报(宿舍+公共区)/挂起必填原因/结案强制完工照并记 fixed_by/fixed_at/删除',
      repDorm.status === 200 && repPub.status === 200 && repPub.j.item.location_type === 'public' &&
      holdNoReason.status === 400 && holdOk.status === 200 &&
      compNoPhoto.status === 400 && compOk.status === 200 &&
      fixedItem && fixedItem.status === 'fixed' && fixedItem.fixed_by === 'admin' && !!fixedItem.fixed_at &&
      !!fixedItem.fix_media_url && delPub.status === 200,
      JSON.stringify({ pubType: repPub.j && repPub.j.item && repPub.j.item.location_type, holdNoReason: holdNoReason.status, compNoPhoto: compNoPhoto.status, fixedItem }));

    // ================= 4. 巡查记录闭环 =================
    console.log('4. 巡查记录闭环');
    const uTDId = (await adm.call('GET', '/api/users')).j.users.find(u => u.username === '13800005001').id;
    const ptSave = await adm.call('POST', '/api/patrols/task/save', {
      campus: '通达校区', location: '操场东门', time_slot: '晚22:00', schedule_date: today(), assignee_id: uTDId,
    });
    const taskId = ptSave.j && ptSave.j.id;
    const pNoPhoto = await uTD.call('POST', '/api/patrols/log/submit', { task_id: taskId, content: '已巡查正常（电脑端纯文字）', result: 'normal' });
    const pOk = await uTD.call('POST', '/api/patrols/log/submit', {
      task_id: taskId, content: '东门锁具正常', result: 'normal', media_id: jpgId, patroller_name: '伪造姓名',
    });
    const pEscRep = await uTD.call('POST', '/api/patrols/log/submit', {
      campus: '通达校区', location: '2楼男卫', time_slot: '午13:00', content: '水管爆裂', result: 'abnormal', escalate: 'repair', media_id: pngId,
    });
    const pEscIss = await uTD.call('POST', '/api/patrols/log/submit', {
      campus: '通达校区', location: '南门', time_slot: '晚22:30', content: '围栏松动隐患', result: 'abnormal', escalate: 'issue', media_id: pngId,
    });
    const pList = (await adm.call('GET', '/api/patrols/list?campus=' + encodeURIComponent('通达校区'))).j;
    const doneTask = pList.tasks.find(t => t.id === taskId);
    const normalLog = pList.logs.find(l => l.task_id === taskId);
    ok('巡查打卡(照片可选、后端记登录人并标任务 done) + 异常一键转报维修单与问题单',
      ptSave.status === 200 && pNoPhoto.status === 200 && pOk.status === 200 &&
      doneTask && doneTask.status === 'done' &&
      normalLog && normalLog.patroller_name === '通达张工' && normalLog.patroller_username === '13800005001' &&
      pEscRep.status === 200 && pEscRep.j.escalated_type === 'repair' && pEscRep.j.escalated_id > 0 &&
      pEscIss.status === 200 && pEscIss.j.escalated_type === 'issue' && pEscIss.j.escalated_id > 0,
      JSON.stringify({ noPh: pNoPhoto.status, doneTask, normalLog, escRep: pEscRep.j, escIss: pEscIss.j }));

    // ================= 5. 问题上报闭环 =================
    console.log('5. 问题上报闭环');
    const s1 = (await adm.call('POST', '/api/student/add', { name: '张三', phone: '13944440001', sex: '男', campus: '通达校区', class_name: '集训一班', checkin: true })).j.student.id;
    const s2 = (await adm.call('POST', '/api/student/add', { name: '李四', phone: '13944440002', sex: '男', campus: '通达校区', class_name: '集训一班', checkin: true })).j.student.id;
    const sOther = (await adm.call('POST', '/api/student/add', { name: '外班王', phone: '13944440009', sex: '男', campus: '睦佳校区', class_name: '睦佳一班', checkin: true })).j.student.id;
    await adm.call('POST', '/api/fees/batch-set', {
      student_id: s1,
      items: [
        { item: '报名费', amount: 100, paid: true, method: '微信' },
        { item: '住宿费', amount: 100, paid: true, method: '微信' },
        { item: '书费', amount: 100, paid: true, method: '微信' },
        { item: '学费', amount: 100, paid: true, method: '微信' },
      ],
    });
    await adm.call('POST', '/api/dorm/assign', { student_id: s1, dorm_id: dormId });

    const issTD = await adm.call('POST', '/api/issues/report', { student_id: s1, title: '情绪焦虑', category: '心理关怀', priority: 'urgent', description: '已约谈' });
    const issMJ = await adm.call('POST', '/api/issues/report', { campus: '睦佳校区', title: '睦佳问题', priority: 'normal' });
    const issId = issTD.j && issTD.j.id;
    const issMJId = issMJ.j && issMJ.j.id;
    const issUpd = await adm.call('POST', '/api/issues/update', { id: issId, status: 'closed', assignee_id: uTDId, handle_note: '已沟通安抚完成', handle_media_id: jpgId });
    const issDenyList = await uTD.call('GET', '/api/issues/list?campus=' + encodeURIComponent('睦佳校区'));
    const issDenyUpd = await uTD.call('POST', '/api/issues/update', { id: issMJId, status: 'closed' });
    const issTDList = (await adm.call('GET', '/api/issues/list?campus=' + encodeURIComponent('通达校区'))).j;
    const closedIss = issTDList.items.find(i => i.id === issId);
    ok('问题上报自动回填学员校区/班级/宿舍、跟进指派结案(closed_by/at)及跨校区 403 拦截',
      issTD.status === 200 && issTD.j.item.campus === '通达校区' && issTD.j.item.class_name === '集训一班' && issTD.j.item.dorm_label === 'A栋 101' &&
      issUpd.status === 200 && closedIss && closedIss.status === 'closed' && closedIss.closed_by === 'admin' && !!closedIss.closed_at &&
      issDenyList.status === 403 && issDenyUpd.status === 403,
      JSON.stringify({ item: issTD.j.item, closedIss, deny: [issDenyList.status, issDenyUpd.status] }));

    const issClrMedia = await adm.call('POST', '/api/issues/update', { id: issId, handle_media_id: null });
    const issAfterClr = (await adm.call('GET', '/api/issues/list?campus=' + encodeURIComponent('通达校区'))).j.items.find(i => i.id === issId);
    ok('POST /api/issues/update 传 handle_media_id: null 可清空处理照',
      issClrMedia.status === 200 && issAfterClr && !issAfterClr.handle_media_id && !issAfterClr.handle_media_url,
      JSON.stringify({ st: issClrMedia.status, issAfterClr }));

    // ================= 6. 学员考勤上报闭环 =================
    console.log('6. 学员考勤上报闭环');
    const td = today();
    const lvRes = await adm.call('POST', '/api/leave/add', { student_id: s1, from: td, to: td, reason: '病假就医' });
    const roster1 = await adm.call('GET', `/api/att-reports/roster?class_name=${encodeURIComponent('集训一班')}&date=${td}&period=${encodeURIComponent('早自习')}`);
    const rs1 = (roster1.j.students || []).find(s => s.id === s1);
    const rs2 = (roster1.j.students || []).find(s => s.id === s2);
    const badSub = await adm.call('POST', '/api/att-reports/submit', {
      class_name: '集训一班', date: td, period: '早自习',
      items: [{ student_id: sOther, state: '缺勤' }],
    });
    const sub1 = await adm.call('POST', '/api/att-reports/submit', {
      class_name: '集训一班', date: td, period: '早自习',
      items: [{ student_id: s1, state: '请假', note: '病假' }, { student_id: s2, state: '迟到', note: '迟到5分钟' }],
    });
    const sub2 = await adm.call('POST', '/api/att-reports/submit', {
      class_name: '集训一班', date: td, period: '早自习',
      items: [{ student_id: s2, state: '缺勤', note: '未到' }],
    });
    const arList = (await adm.call('GET', `/api/att-reports/list?class_name=${encodeURIComponent('集训一班')}&date_from=${td}&date_to=${td}`)).j;
    const arRow = (arList.items || []).find(r => r.period === '早自习');
    ok('考勤上报请假预标、拦外班400、缺省出勤、幂等更新且 list 含 abnormal_items',
      lvRes.status === 200 && roster1.status === 200 && rs1 && rs1.on_leave === true && rs1.state === '请假' &&
      rs2 && rs2.on_leave === false && rs2.state === '出勤' &&
      badSub.status === 400 && sub1.status === 200 && sub2.status === 200 &&
      sub2.j.id === sub1.j.id && sub2.j.summary.present_count === 1 && sub2.j.summary.absent_count === 1 &&
      arRow && Array.isArray(arRow.abnormal_items) && arRow.abnormal_items.some(a => a.student_id === s2 && a.state === '缺勤'),
      JSON.stringify({ lv: lvRes.status, rs1, badSub: badSub.status, sub2: sub2.j, arRow }));

    // 未绑 classes 表的游离跨校区班级 IDOR 防护 + att-reports/list?limit=1 生效
    await adm.call('POST', '/api/student/add', { name: '游离睦佳生', phone: '13944440077', sex: '男', campus: '睦佳校区', class_name: '游离睦佳班', checkin: true });
    const idorRoster = await uTD.call('GET', `/api/att-reports/roster?class_name=${encodeURIComponent('游离睦佳班')}&date=${td}&period=${encodeURIComponent('上午')}`);
    const idorSub = await uTD.call('POST', '/api/att-reports/submit', { class_name: '游离睦佳班', date: td, period: '上午', items: [] });
    await adm.call('POST', '/api/att-reports/submit', { class_name: '集训一班', date: td, period: '下午', items: [] });
    const lim1 = await adm.call('GET', '/api/att-reports/list?limit=1');
    ok('游离跨校区班 roster/submit 拦截 403 且 att-reports/list?limit=1 仅返 1 条',
      idorRoster.status === 403 && idorSub.status === 403 && lim1.status === 200 && lim1.j.items.length === 1,
      JSON.stringify({ idorRoster: idorRoster.status, idorSub: idorSub.status, limLen: lim1.j && lim1.j.items && lim1.j.items.length }));

    // ================= 7. 徽标/总览新队列 + 校区 6 表级联 + 前端静态红线 =================
    console.log('7. 徽标/总览/校区6表级联/前端红线');
    const badges = (await adm.call('GET', '/api/badges')).j;
    const dash = (await adm.call('GET', '/api/dash')).j;
    ok('/api/badges 与 /api/dash 返回后期管理实时计数队列',
      badges.openRepairs >= 1 && badges.pendingPatrols >= 0 && badges.openIssues >= 1 &&
      badges.opsTotal === badges.openRepairs + badges.pendingPatrols + badges.openIssues + badges.departing &&
      dash.queues.openRepairs === badges.openRepairs &&
      dash.queues.pendingPatrols === badges.pendingPatrols &&
      dash.queues.openIssues === badges.openIssues,
      JSON.stringify({ badges, q: dash.queues }));

    // 校区改名 + force_clear 删除级联 6 张新表
    const cpTmpId = (await adm.call('POST', '/api/campuses/save', { name: '后期临校' })).j.id;
    const upTmp = await adm.call('POST', '/api/media/upload', { data_url: TINY_JPEG_DATA_URL, module: 'repair', campus: '后期临校' });
    await adm.call('POST', '/api/repairs/report', { campus: '后期临校', building: '临时楼', room: '101', description: '测试维修', report_media_id: upTmp.j.id });
    const ptTmp = await adm.call('POST', '/api/patrols/task/save', { campus: '后期临校', location: '临时门', time_slot: '早', schedule_date: td });
    await adm.call('POST', '/api/patrols/log/submit', { task_id: ptTmp.j.id, content: '正常', result: 'normal', media_id: upTmp.j.id });
    await adm.call('POST', '/api/issues/report', { campus: '后期临校', title: '临时问题', priority: 'low' });
    await adm.call('POST', '/api/classes/save', { name: '临校班', campus_id: cpTmpId });
    await adm.call('POST', '/api/student/add', { name: '临校生', phone: '13944440099', sex: '女', campus: '后期临校', class_name: '临校班', checkin: true });
    await adm.call('POST', '/api/att-reports/submit', { class_name: '临校班', date: td, period: '上午', items: [] });

    await adm.call('POST', '/api/campuses/save', { id: cpTmpId, name: '后期临校改' });
    const dbRen = new DatabaseSync(path.join(dataDir, 'lenen.db'), { readOnly: true });
    const newTables6 = ['media_files', 'repairs', 'patrol_tasks', 'patrol_logs', 'issues', 'att_reports'];
    const renCnts = newTables6.map(t => dbRen.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE campus='后期临校改'`).get().n);
    dbRen.close();

    const delBlk = await adm.call('POST', '/api/campuses/delete', { id: cpTmpId });
    const delForce = await adm.call('POST', '/api/campuses/delete', { id: cpTmpId, force_clear: true });
    const dbClr = new DatabaseSync(path.join(dataDir, 'lenen.db'), { readOnly: true });
    const leftCnts = newTables6.map(t => dbClr.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE campus='后期临校改'`).get().n);
    dbClr.close();
    ok('校区改名与 force_clear 删除完整级联 6 张 Phase 4 新表',
      renCnts.every(n => n >= 1) && delBlk.status === 400 && delForce.status === 200 && leftCnts.every(n => n === 0),
      JSON.stringify({ renCnts, delBlk: delBlk.status, delForce: delForce.j, leftCnts }));

    // 全量前端静态红线
    const jsRoot = path.join(ROOT, 'public', 'js');
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.js') ? [path.join(d, e.name)] : []);
    const allJs = walk(jsRoot);
    const innerHits = allJs.filter(f => /\.innerHTML\b/.test(fs.readFileSync(f, 'utf8')));
    const storageAllow = new Set([path.join(jsRoot, 'api.js'), path.join(jsRoot, 'theme-init.js')]);
    const rawStorageHits = allJs.filter(f => !storageAllow.has(f) && /\b(localStorage|sessionStorage)\./.test(fs.readFileSync(f, 'utf8')));
    const verImpHits = allJs.filter(f => /from\s+['"]\.\.?\/[^'"]+\?v=/.test(fs.readFileSync(f, 'utf8')));
    ok('全量前端 JS（含 photo_uploader.js、post_ops.js）零 .innerHTML / 零裸 storage / 零手写 ?v=',
      allJs.some(f => f.endsWith('photo_uploader.js')) &&
      allJs.some(f => f.endsWith('post_ops.js')) &&
      innerHits.length === 0 && rawStorageHits.length === 0 && verImpHits.length === 0,
      JSON.stringify({ innerHits, rawStorageHits, verImpHits }));
    ok('测试期间服务无 unhandledRejection', !proc.getStderr().includes('unhandledRejection'), proc.getStderr().slice(0, 200));

    console.log('\n========================================');
    console.log(`V4-PHASE4-REGRESSION: ${passed} passed, ${failed} failed`);
    if (fails.length) { console.log('失败清单:'); fails.forEach(f => console.log(' -', f)); }
    process.exitCode = failed ? 1 : 0;
  } finally {
    await stopServer(proc.srv);
    try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch {}
  }
})().catch((e) => {
  console.error('V4-PHASE4 CRASH:', e);
  process.exit(2);
});
