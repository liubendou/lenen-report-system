'use strict';
// v2.0.0 安全与数据一致性专项回归（覆盖审查报告全部 P0/P1 实测缺陷）
const { spawn, spawnSync } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '..');
const { checkIdcard } = require(path.join(ROOT, 'lib', 'perm'));
const { toCsv, parseSpreadsheet } = require(path.join(ROOT, 'lib', 'xlsxmini'));
const PORT = Number(process.env.LENEN_SEC_PORT) || 8798;
const BASE = 'http://127.0.0.1:' + PORT;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'lenen-sec-'));
const TINY_JPEG_B64 = '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPDs0NDT/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==';

let passed = 0, failed = 0;
const fails = [];
function ok(name, cond, extra) {
  if (cond) { passed++; console.log('  [ok]', name); }
  else { failed++; fails.push(name); console.log('  [FAIL]', name, extra === undefined ? '' : extra); }
}

function jar() {
  let cookie = '';
  return {
    get cookie() { return cookie; },
    async call(m, p, body, hdr = {}) {
      const headers = { ...hdr };
      if (cookie) headers.Cookie = cookie;
      let payload;
      if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
      const r = await fetch(BASE + p, { method: m, headers, body: payload });
      const sc = r.headers.get('set-cookie');
      if (sc) cookie = sc.split(';')[0];
      const ct = r.headers.get('content-type') || '';
      const out = { status: r.status, headers: r.headers, ct };
      if (r.status === 304) return out;
      if (ct.includes('json')) out.j = await r.json();
      else out.text = await r.text();
      return out;
    },
  };
}

function rawGet(rawPath) {
  return new Promise(res => {
    const req = http.request({ host: '127.0.0.1', port: PORT, path: rawPath, method: 'GET' }, r => {
      let d = ''; r.on('data', x => d += x); r.on('end', () => res({ status: r.statusCode, d }));
    });
    req.setTimeout(1500, () => { req.destroy(); res({ status: 'TIMEOUT' }); });
    req.on('error', e => res({ status: 'ERR:' + e.code }));
    req.end();
  });
}

(async () => {
  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: { ...process.env, LENEN_PORT: String(PORT), LENEN_DATA: DATA },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  srv.stderr.on('data', d => stderr += d.toString());

  try {
    for (let i = 0; i < 60; i++) {
      try { const r = await fetch(BASE + '/api/health'); if (r.ok) break; } catch {}
      await new Promise(r => setTimeout(r, 100));
    }

    // 1. 畸形 URL 不挂起、畸形 Cookie 不 500、未登录改密 401
    const badUrl = await rawGet('/%E0%A4%A');
    ok('畸形 URL 返回 400 且不挂起', badUrl.status === 400, badUrl.status);
    ok('畸形 URL 不触发 unhandledRejection', !stderr.includes('unhandledRejection'));
    const anon = jar();
    ok('畸形 Cookie 不返回 500', (await anon.call('GET', '/api/me', undefined, { Cookie: 'a=%E0%A4%A' })).status === 200);
    ok('未登录 POST /api/my/password 返回 401', (await anon.call('POST', '/api/my/password', {})).status === 401);
    ok('静态资源拒绝 PUT (405)', (await anon.call('PUT', '/index.html', {})).status === 405);
    ok('健康检查含 db:ok', (await anon.call('GET', '/api/health')).j.db === 'ok');

    // 2. 登录并改密 + 非 JSON 对象拦截
    const adm = jar();
    await adm.call('POST', '/api/login', { username: 'admin', password: 'change-me-on-first-login' });
    ok('超长密码登录被拒绝 401', (await jar().call('POST', '/api/login', { username: 'admin', password: 'a'.repeat(500) })).status === 401);
    ok('改密超长被拒绝 400', (await adm.call('POST', '/api/my/password', { old: 'change-me-on-first-login', new: 'x'.repeat(200) })).status === 400);
    const oldAdmCookie = adm.cookie;
    await adm.call('POST', '/api/my/password', { old: 'change-me-on-first-login', new: 'AdminPass123!' });
    ok('改密后轮换会话 sid', adm.cookie && adm.cookie !== oldAdmCookie);
    ok('改密后旧会话立即失效', (await fetch(BASE + '/api/users', { headers: { Cookie: oldAdmCookie } })).status === 401);
    ok('JSON 数组请求体被拒 400', (await adm.call('POST', '/api/positions/save', [])).status === 400);

    // 3. 身份证日期校验 + CSV 公式注入 + GBK CSV + 非法扩展名 + Zip 炸弹
    const w = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2], c = '10X98765432';
    const fakeBase = '11010120260231001';
    let sum = 0; for (let i = 0; i < 17; i++) sum += Number(fakeBase[i]) * w[i];
    ok('checkIdcard 拒绝 2026-02-31', checkIdcard(fakeBase + c[sum % 11]).ok === false);
    const csvSafe = toCsv([['=CMD()', '+1+1', '-5', '@SUM', '正常']]);
    ok('CSV 公式注入转义且保留纯负数', csvSafe.includes("'=CMD()") && csvSafe.includes("'+1+1") && csvSafe.includes(',-5,') && csvSafe.includes("'@SUM"), csvSafe);
    ok('不支持 .xls 返回 400 而非 500', (await adm.call('POST', '/api/students/import', { filename: 'a.xls', b64: Buffer.from('abc').toString('base64') })).status === 400);
    // 构造声明 50MB 未压缩体积的伪 zip 炸弹条目
    const payload = zlib.deflateRawSync(Buffer.alloc(1024, 0x41));
    const nm = Buffer.from('xl/worksheets/sheet1.xml');
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(8, 8); lh.writeUInt32LE(payload.length, 18); lh.writeUInt32LE(50 * 1024 * 1024, 22); lh.writeUInt16LE(nm.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(8, 10); ch.writeUInt32LE(payload.length, 20); ch.writeUInt32LE(50 * 1024 * 1024, 24); ch.writeUInt16LE(nm.length, 28); ch.writeUInt32LE(0, 42);
    const cd = Buffer.concat([ch, nm]);
    const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10); eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(30 + nm.length + payload.length, 16);
    const bomb = Buffer.concat([lh, nm, payload, cd, eocd]);
    ok('Zip 炸弹返回 400', (await adm.call('POST', '/api/students/import', { filename: 'bomb.xlsx', b64: bomb.toString('base64') })).status === 400);
    // GBK CSV（"姓名,身份证号\n张三,110101199003077774"）
    const gbkBuf = Buffer.from('d0d5c3fb2cc9edb7ddd6a4bac50ad5c5c8fd2c313130313031313939303033303737373734', 'hex');
    const gbkRows = parseSpreadsheet('t.csv', gbkBuf.toString('base64'));
    ok('GBK 编码 CSV 自动解码', gbkRows[0][0] === '姓名' && gbkRows[1][0] === '张三', JSON.stringify(gbkRows));

    // 4. 岗位校验与校长保护
    await adm.call('POST', '/api/positions/save', { name: '收费岗', perms: ['student.view', 'fee.record', 'report.view', 'student.edit', 'dorm.assign'], scope: { type: 'classes', classes: ['一班'] } });
    ok('岗位重名返回 409', (await adm.call('POST', '/api/positions/save', { name: '收费岗', perms: [] })).status === 409);
    ok('岗位 perms 非数组 400', (await adm.call('POST', '/api/positions/save', { name: '坏岗1', perms: 'student.view' })).status === 400);
    ok('岗位 scope 非法 400', (await adm.call('POST', '/api/positions/save', { name: '坏岗2', perms: [], scope: { type: 'bogus' } })).status === 400);
    ok('岗位 scope.classes 非数组 400', (await adm.call('POST', '/api/positions/save', { name: '坏岗3', perms: [], scope: { type: 'classes', classes: '一班' } })).status === 400);
    await adm.call('POST', '/api/positions/save', { name: '人事岗', perms: ['admin.users', 'admin.positions'], scope: { type: 'all' } });
    const pos = (await adm.call('GET', '/api/positions')).j.positions;
    const pFee = pos.find(x => x.name === '收费岗').id;
    const pHr = pos.find(x => x.name === '人事岗').id;

    const pwFee = (await adm.call('POST', '/api/users/add', { name: '收费员', phone: '13800000011', position_id: pFee })).j.initpass;
    const pwHr = (await adm.call('POST', '/api/users/add', { name: '人事', phone: '13800000015', position_id: pHr })).j.initpass;
    await adm.call('POST', '/api/users/add', { name: '待激活', phone: '13800000014' });
    const uPend = (await adm.call('GET', '/api/users')).j.users.find(u => u.username === '13800000014');
    ok('enable 不能跳过待激活/无岗位校验 (400)', (await adm.call('POST', '/api/users/set', { id: uPend.id, action: 'enable' })).status === 400);

    const hr = jar();
    await hr.call('POST', '/api/login', { username: '13800000015', password: pwHr });
    await hr.call('POST', '/api/my/password', { old: pwHr, new: 'HrPass123!' });
    ok('非校长重置 admin 密码被拒 403', (await hr.call('POST', '/api/users/reset-pass', { id: 1 })).status === 403);
    ok('非校长降级 admin 岗位被拒 403', (await hr.call('POST', '/api/users/set', { id: 1, action: 'setpos', position_id: pHr })).status === 403);
    ok('非校长不能授予超出自身权限的岗位 403', (await hr.call('POST', '/api/positions/save', { name: '越权岗', perms: ['deposit.refund'], scope: { type: 'all' } })).status === 403);

    // 5. 假照片拒收 + 列表无明文身份证 + ETag 304
    ok('假 JPEG 字节被拒 400', (await adm.call('POST', '/api/checkin/confirm', { idcard: '130503196704015618', name: '张一', phone: '13900000001', photo_b64: Buffer.from('notjpeg').toString('base64'), override_fee: true, override_reason: '测试前置放行' })).status === 400);
    const s1 = (await adm.call('POST', '/api/checkin/confirm', { idcard: '130503196704015618', name: '张一', phone: '13900000001', class_name: '一班', photo_b64: TINY_JPEG_B64, override_fee: true, override_reason: '测试前置放行' })).j.student;
    const s2 = (await adm.call('POST', '/api/checkin/confirm', { idcard: '110101199003077774', name: '王二', phone: '13900000002', class_name: '二班', override_fee: true, override_reason: '测试前置放行' })).j.student;
    ok('报到返回不含明文 idcard', !('idcard' in s1) && s1.idcard_mask === '1305**********5618');
    const stList = (await adm.call('GET', '/api/students')).j.students;
    ok('学生列表不含明文 idcard', stList.every(x => !('idcard' in x) && !!x.idcard_mask));
    const ph1 = await adm.call('GET', `/api/photo?sid=${s1.id}`);
    const etag = ph1.headers.get('etag');
    const ph2 = await adm.call('GET', `/api/photo?sid=${s1.id}`, undefined, { 'If-None-Match': etag });
    ok('照片支持 ETag 与 304 复用', !!etag && ph2.status === 304, `${etag}/${ph2.status}`);

    // 6. fee.edit 两步绕过拦截 + Infinity 金额拦截 + 目标班级范围拦截
    await adm.call('POST', '/api/fees/set', { student_id: s1.id, item: '学费', amount: 5000, paid: true });
    const uf = jar();
    await uf.call('POST', '/api/login', { username: '13800000011', password: pwFee });
    await uf.call('POST', '/api/my/password', { old: pwFee, new: 'FeePass123!' });
    ok('无 fee.edit 将已缴改为未缴被拒 403', (await uf.call('POST', '/api/fees/set', { student_id: s1.id, item: '学费', amount: 5000, paid: false })).status === 403);
    ok('金额 1e999 (Infinity) 被拒 400', (await adm.call('POST', '/api/fees/set', { student_id: s1.id, item: '书费', amount: '1e999', paid: true })).status === 400);
    ok('金额超大被拒 400', (await adm.call('POST', '/api/fees/set', { student_id: s1.id, item: '书费', amount: 9e12, paid: true })).status === 400);
    ok('范围岗不能把学生调到范围外班级 403', (await uf.call('POST', '/api/student/edit', { id: s1.id, class_name: '二班' })).status === 403);

    // 7. 成绩报表权限与范围隔离
    await adm.call('POST', '/api/score/edit', { student_id: s2.id, exam: 'E1', subject: '数学', value: 99 });
    ok('无 score.view 调 /api/report/scores 403', (await uf.call('GET', '/api/report/scores?exam=E1')).status === 403);
    ok('/api/report/scores 无 exam 返回全部考试与 exams 列表', (await adm.call('GET', '/api/report/scores')).j.rows.length === 1);

    // 8. 宿舍坏房拦截、打卡上海时间、补卡 manual=1 与日期校验、历史请假不误算缺勤
    await adm.call('POST', '/api/dorms/save', { building: 'B', floor: 1, room: '101', sex: '男', beds: 2, bad: true });
    const dBad = (await adm.call('GET', '/api/dorms')).j.dorms[0];
    ok('分配坏宿舍被拒 400', (await adm.call('POST', '/api/dorm/assign', { student_id: s1.id, dorm_id: dBad.id })).status === 400);
    await adm.call('POST', '/api/dorms/save', { building: 'B', floor: 1, room: '102', sex: '男', beds: 2, bad: false });
    await adm.call('POST', '/api/dorms/save', { building: 'B', floor: 1, room: '103', sex: '男', beds: 2, bad: false });
    const dorms = (await adm.call('GET', '/api/dorms')).j.dorms;
    const d102 = dorms.find(d => d.room === '102'), d103 = dorms.find(d => d.room === '103');
    await adm.call('POST', '/api/dorm/assign', { student_id: s1.id, dorm_id: d102.id, override_fee: true, override_reason: '测试特批' });
    await adm.call('POST', '/api/dorm/assign', { student_id: s2.id, dorm_id: d103.id, override_fee: true, override_reason: '测试特批' });
    await adm.call('POST', '/api/dorm/swap', { a: s1.id, b: s2.id, override_fee: true, override_reason: '测试特批' });

    const tap = await adm.call('POST', '/api/att/tap', { idcard: '130503196704015618' });
    const shHour = new Date().toLocaleTimeString('sv-SE', { timeZone: 'Asia/Shanghai' }).slice(0, 2);
    ok('打卡文案为北京时间小时', tap.j.msg.includes(` ${shHour}:`), `${tap.j.msg} vs sh=${shHour}`);
    ok('补卡非法日期被拒 400', (await adm.call('POST', '/api/att/manual', { student_id: s2.id, date: 'not-a-date' })).status === 400);
    const yday = new Date(Date.now() - 86400000).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
    await adm.call('POST', '/api/att/manual', { student_id: s2.id, date: yday });
    // s1 昨日请假并销假 -> 查昨日考勤应为「请假」而非「缺勤」
    await adm.call('POST', '/api/leave/add', { student_id: s1.id, from: yday, to: yday, reason: '病假' });
    const lvId = (await adm.call('GET', '/api/leaves?open=1')).j.leaves[0].id;
    await adm.call('POST', '/api/leave/close', { id: lvId });
    const histRow = (await adm.call('GET', `/api/att/day?date=${yday}`)).j.rows.find(r => r.id === s1.id);
    ok('历史日期已销假请假单不被误判缺勤', histRow && histRow.state === '请假', JSON.stringify(histRow));

    // 9. 未来日期请假不立即改请假中
    const nextW = new Date(Date.now() + 7 * 86400000).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
    await adm.call('POST', '/api/leave/add', { student_id: s2.id, from: nextW, to: nextW, reason: '提前请假' });
    const s2Det = (await adm.call('POST', '/api/student/detail', { id: s2.id })).j.student;
    ok('未来请假不立即改变在训状态', s2Det.status === '在训', s2Det.status);

    // 10. 物资软归档不卡死离校 + 未领不阻塞 + refund_note 落盘 + 离校后禁止再改卫生/分宿
    await adm.call('POST', '/api/supplies/catalog', { name: '枕头' });
    await adm.call('POST', '/api/supplies/catalog', { name: '盆' });
    const cats = (await adm.call('GET', '/api/supplies/catalog')).j.catalog;
    const idPillow = cats.find(x => x.name === '枕头').id;
    const idBasin = cats.find(x => x.name === '盆').id;
    await adm.call('POST', '/api/supply/set', { student_id: s1.id, item_id: idPillow, status: '已领', override_fee: true, override_reason: '测试特批' });
    await adm.call('POST', '/api/supply/set', { student_id: s1.id, item_id: idBasin, status: '未领' });
    const delR = await adm.call('POST', '/api/supplies/catalog', { delete_id: idPillow });
    ok('删除已用物资自动软归档（无需占位 name）', delR.status === 200 && delR.j.archived === true);
    await adm.call('POST', '/api/fees/set', { student_id: s1.id, item: '押金', amount: 200, paid: true });
    await adm.call('POST', '/api/depart/start', { student_id: s1.id });
    const depDet = (await adm.call('POST', '/api/depart/detail', { student_id: s1.id })).j;
    ok('离校详情仍可见已归档的已领物资', depDet.supplies.some(x => x.item_id === idPillow && x.archived === 1));
    await adm.call('POST', '/api/depart/supply', { student_id: s1.id, item_id: idPillow });
    await adm.call('POST', '/api/depart/clean', { student_id: s1.id, pass: true });
    const refR = await adm.call('POST', '/api/depart/refund', { student_id: s1.id, refund: 150, refund_note: '扣枕套损毁50' });
    ok('收回归档物资后可退押金（未领不阻塞）', refR.status === 200, JSON.stringify(refR.j));
    ok('已离校不能再改卫生检查 400', (await adm.call('POST', '/api/depart/clean', { student_id: s1.id, pass: false })).status === 400);
    ok('已离校不能再分配宿舍 400', (await adm.call('POST', '/api/dorm/assign', { student_id: s1.id, dorm_id: d102.id })).status === 400);

    // 11. /api/dash + audit limit=-1 + 无重复审计 + 无明文身份证 + CSP 无 unsafe-inline
    const dashR = await uf.call('GET', '/api/dash');
    ok('/api/dash 返回上海日期且有 byStatus', dashR.status === 200 && /^\d{4}-\d{2}-\d{2}$/.test(dashR.j.date) && Array.isArray(dashR.j.byStatus));
    const audNeg = await adm.call('GET', '/api/audit?limit=-1');
    ok('audit?limit=-1 被钳制为 ≥1 且 ≤2000', audNeg.status === 200 && audNeg.j.rows.length === 1, audNeg.j.rows.length);
    const idxHtml = await fetch(BASE + '/');
    const csp = idxHtml.headers.get('content-security-policy') || '';
    ok("CSP script-src 不含 'unsafe-inline'", /script-src 'self'/.test(csp) && !/script-src[^;]*unsafe-inline/.test(csp), csp);

    // 12. 数据库内部核对
    const db = new DatabaseSync(path.join(DATA, 'lenen.db'), { readOnly: true });
    const attRow = db.prepare('SELECT manual FROM attendance WHERE student_id=? AND date=?').get(s2.id, yday);
    ok('补卡 manual=1（非 -1）', attRow && attRow.manual === 1, JSON.stringify(attRow));
    const depRow = db.prepare('SELECT refund, refund_note FROM departures WHERE student_id=?').get(s1.id);
    ok('departures.refund_note 已落盘', depRow && depRow.refund === 150 && depRow.refund_note === '扣枕套损毁50', JSON.stringify(depRow));
    const swapHist = db.prepare('SELECT COUNT(*) AS n FROM dorm_assign WHERE student_id=?').get(s1.id).n;
    ok('宿舍互换保留历史记录', swapHist >= 2, swapHist);
    const ckAud = db.prepare("SELECT COUNT(*) AS n FROM audit WHERE action IN ('报到','报到确认')").get().n;
    ok('报到审计不重复写入（2 次=2 条）', ckAud === 2, ckAud);
    const plainAud = db.prepare("SELECT COUNT(*) AS n FROM audit WHERE target='130503196704015618' OR detail LIKE '%130503196704015618%'").get().n;
    ok('审计日志不含明文身份证号', plainAud === 0, plainAud);
    const uv = db.prepare('PRAGMA user_version').get().user_version;
    ok('schema user_version=21', uv === 21, uv);
    const tbls = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
    ok('v3.3~v5.0 新表全在位', ['campuses', 'classes', 'inventory_log', 'dorm_floors', 'dorm_key_logs', 'classrooms', 'classroom_seats', 'seat_assign', 'sms_logs', 'office_supplies', 'office_loans', 'office_logs', 'water_cards', 'water_card_logs', 'media_files', 'repairs', 'patrol_tasks', 'patrol_logs', 'issues', 'att_reports', 'att_report_items', 'student_fields'].every(t => tbls.has(t)), [...tbls].join(','));
    const idxs = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map(r => r.name));
    ok('v3.2~v4.4 关键索引存在',
      ['idx_supply_state_item', 'idx_book_state_book', 'idx_classes_campus', 'idx_invlog_item', 'idx_invlog_at', 'idx_invlog_stu', 'idx_dorms_campus', 'idx_supplies_campus', 'idx_books_campus', 'idx_invlog_campus', 'idx_students_phone', 'idx_students_idcard_nonempty', 'idx_dorms_class', 'idx_da_dorm_bed', 'idx_students_report_no', 'idx_dorms_key_holder', 'idx_keylog_dorm', 'idx_sa_room', 'idx_sms_stu', 'idx_sms_at', 'idx_office_campus', 'idx_oloans_item', 'idx_oloans_campus', 'idx_ologs_item', 'idx_ologs_campus', 'idx_wcard_stu_issued', 'idx_wcard_campus', 'idx_wclogs_card', 'idx_wclogs_stu', 'idx_media_campus', 'idx_repairs_campus_status', 'idx_ptasks_campus_date', 'idx_plogs_campus_at', 'idx_plogs_task', 'idx_issues_campus_status', 'idx_attrep_date_cls', 'idx_attitem_rep', 'idx_attitem_stu'].every(n => idxs.has(n)),
      [...idxs].join(','));
    const hasCampusCol = (t) => new Set(db.prepare(`PRAGMA table_info(${t})`).all().map(r => r.name)).has('campus');
    ok('v3.4 dorms/supplies_catalog/books_catalog/inventory_log 均含 campus 列',
      ['dorms', 'supplies_catalog', 'books_catalog', 'inventory_log'].every(hasCampusCol));
    const feeCols = new Set(db.prepare('PRAGMA table_info(fee_log)').all().map(r => r.name));
    ok('v3.2 fee_log.method 列存在', feeCols.has('method'), [...feeCols].join(','));
    const ckBy = db.prepare('SELECT checkin_by FROM students WHERE id=?').get(s1.id);
    ok('students.checkin_by 已写入经办账号', ckBy && ckBy.checkin_by === 'admin', JSON.stringify(ckBy));
    db.close();

    // 13. backup.js 对缺失库返回非 0（不静默建 0 字节库）
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lenen-empty-'));
    const bkMiss = spawnSync(process.execPath, [path.join(ROOT, 'backup.js')], { env: { ...process.env, LENEN_DATA: emptyDir } });
    ok('backup.js 缺失库时退出码非 0 且不创建空库', bkMiss.status !== 0 && !fs.existsSync(path.join(emptyDir, 'lenen.db')));
    fs.rmSync(emptyDir, { recursive: true, force: true });

    // 14. v2.0.1：多条件筛选、student_id 报到查询、经办人姓名、分宿明细与总览接口
    const lkOk = await uf.call('POST', '/api/checkin/lookup', { student_id: s1.id });
    ok('checkin/lookup 支持 student_id 且返回脱敏与经办人姓名', lkOk.status === 200 && lkOk.j.found && !('idcard' in lkOk.j.student) && lkOk.j.student.checkin_by_name === '校长', JSON.stringify(lkOk.j));
    ok('checkin/lookup student_id 跨班 403', (await uf.call('POST', '/api/checkin/lookup', { student_id: s2.id })).status === 403);
    ok('checkin/lookup student_id 非法 404', (await adm.call('POST', '/api/checkin/lookup', { student_id: 'abc' })).status === 404);
    const stFilt = await adm.call('GET', '/api/students?sort=checkin&class_name=' + encodeURIComponent('二班') + '&dorm=yes&sex=' + encodeURIComponent('男'));
    ok('students 多条件筛选返回宿舍标签、经办人与 classes', stFilt.status === 200 && stFilt.j.students.length === 1 && stFilt.j.students[0].id === s2.id && stFilt.j.students[0].dorm_label === 'B 102' && stFilt.j.students[0].checkin_by_name === '校长' && Array.isArray(stFilt.j.classes), JSON.stringify(stFilt.j));
    const feeList = await adm.call('GET', '/api/fees/list');
    const fl1 = feeList.j.students.find(x => x.id === s1.id);
    ok('fees/list 返回经办人姓名且无明文 idcard', feeList.status === 200 && fl1 && !('idcard' in fl1) && fl1.latest_by_name === '校长' && fl1.fees['学费'].by_name === '校长', JSON.stringify(fl1));
    const feeListScoped = await uf.call('GET', '/api/fees/list');
    ok('fees/list 遵循班级数据范围', feeListScoped.status === 200 && feeListScoped.j.students.every(x => x.class_name === '一班' || !x.class_name));
    const supOv = await uf.call('GET', '/api/supplies/overview');
    const bkOv = await uf.call('GET', '/api/books/overview');
    ok('supplies/overview 与 books/overview 按范围返回', supOv.status === 200 && bkOv.status === 200 && supOv.j.students.every(x => x.id !== s2.id) && bkOv.j.students.every(x => x.id !== s2.id));
    const depList = await adm.call('GET', '/api/depart/list');
    const dl1 = depList.j.students.find(x => x.id === s1.id);
    ok('depart/list 返回离校经办人姓名且无明文 idcard', depList.status === 200 && dl1 && !('idcard' in dl1) && dl1.by_name === '校长' && dl1.done === 1, JSON.stringify(dl1));
    const dormsAll = await adm.call('GET', '/api/dorms');
    const occS2 = dormsAll.j.occupants.find(o => o.student_id === s2.id);
    ok('dorms occupants 含楼栋/楼层/宿舍/时间/经办人且无明文 idcard', occS2 && occS2.building === 'B' && occS2.room === '102' && occS2.by_name === '校长' && !!occS2.at && !('idcard' in occS2), JSON.stringify(occS2));
    const daRep = await adm.call('GET', '/api/report/dorm-assign');
    ok('report/dorm-assign JSON 返回分宿明细', daRep.status === 200 && daRep.j.rows.some(r => r.student_id === s2.id && r.by_name === '校长'));
    const daCsv = await adm.call('GET', '/api/report/dorm-assign?format=csv');
    ok('report/dorm-assign CSV 可导出且含经办人列', daCsv.status === 200 && daCsv.text.includes('经办人') && daCsv.text.includes('王二') && daCsv.text.includes('102'));
    const daScoped = await uf.call('GET', '/api/report/dorm-assign');
    ok('范围岗调 report/dorm-assign 仅见本班（不含二班 s2）', daScoped.status === 200 && daScoped.j.rows.every(r => r.student_id !== s2.id));
    ok('无 report.export 导出 report/dorm-assign CSV 403', (await uf.call('GET', '/api/report/dorm-assign?format=csv')).status === 403);
    ok('无权限岗访问 report/dorm-assign 403', (await hr.call('GET', '/api/report/dorm-assign')).status === 403);
    ok('无权限岗访问 fees/list 与 depart/list 403', (await hr.call('GET', '/api/fees/list')).status === 403 && (await hr.call('GET', '/api/depart/list')).status === 403);
    // 自动分配返回 details 列表
    const s3 = (await adm.call('POST', '/api/checkin/confirm', { idcard: '11010519491231002X', name: '李三', phone: '13900000003', class_name: '一班', override_fee: true, override_reason: '测试前置放行' })).j.student;
    for (const it of ['报名费', '住宿费', '书费', '学费']) {
      await adm.call('POST', '/api/fees/set', { student_id: s3.id, item: it, amount: 100, paid: true });
    }
    await adm.call('POST', '/api/dorms/save', { building: 'C', floor: 2, room: '205', sex: '女', beds: 2 });
    const autoR = await adm.call('POST', '/api/dorm/auto', {});
    ok('dorm/auto 返回 details 明细', autoR.status === 200 && autoR.j.assigned === 1 && Array.isArray(autoR.j.details) && autoR.j.details[0].name === '李三' && autoR.j.details[0].room === '205', JSON.stringify(autoR.j));
    // 审计日志返回 user_name
    const aud1 = await adm.call('GET', '/api/audit?limit=5');
    ok('audit 返回操作人 user_name', aud1.status === 200 && aud1.j.rows.some(r => r.user === 'admin' && r.user_name === '校长'));

    console.log(`\nSECURITY-REGRESSION: ${passed} passed, ${failed} failed${failed ? '\n失败: ' + fails.join(' | ') : ''}`);
    process.exitCode = failed ? 1 : 0;
  } finally {
    srv.kill('SIGTERM');
    await new Promise(r => srv.once('exit', r));
    try { fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch {}
  }
})();
