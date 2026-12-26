'use strict';
// v3.0.0 全新能力与边界专项回归（SSE、批量操作、房态图接口、导入向导、导出、对账、设置备份、静态安全）
const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '..');
const { makeXlsx, parseSpreadsheet } = require(path.join(ROOT, 'lib', 'xlsxmini'));
const { today } = require(path.join(ROOT, 'lib', 'util'));
const PORT = Number(process.env.LENEN_V3_PORT) || 8799;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'lenen-v3-'));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

let passed = 0, failed = 0;
const fails = [];
function ok(name, cond, extra) {
  if (cond) { passed++; console.log('  [ok]', name); }
  else { failed++; fails.push(name); console.log('  [FAIL]', name, extra === undefined ? '' : extra); }
}

function makeId(prefix17) {
  const w = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const c = '10X98765432';
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += Number(prefix17[i]) * w[i];
  return prefix17 + c[sum % 11];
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
      if (ct.includes('json')) out.j = await r.json();
      else if (ct.includes('spreadsheetml') || ct.includes('octet-stream')) out.buf = Buffer.from(await r.arrayBuffer());
      else out.text = await r.text();
      return out;
    },
  };
}

function startServer(port = PORT) {
  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: { ...process.env, LENEN_PORT: String(port), LENEN_DATA: DATA },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  srv.stderr.on('data', d => { stderr += d.toString(); });
  return { srv, getStderr: () => stderr };
}

async function waitUp(port = PORT) {
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) return true; } catch {}
    await sleep(100);
  }
  return false;
}

async function stopServer(srv) {
  if (!srv || srv.exitCode !== null) return;
  srv.kill('SIGTERM');
  await new Promise(res => srv.once('exit', res));
}

function openSse(cookie) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: PORT, path: '/api/events', method: 'GET',
      headers: { Cookie: cookie, Accept: 'text/event-stream' },
    }, (res) => {
      let buf = '';
      const events = [];
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let ev = 'message', data = '';
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) ev = line.slice(6).trim();
            else if (line.startsWith('data:')) data += line.slice(5).trim();
          }
          if (data || ev !== 'message') events.push({ ev, data });
        }
      });
      resolve({ status: res.statusCode, headers: res.headers, events, close: () => { try { req.destroy(); } catch {} } });
    });
    req.on('error', reject);
    req.end();
  });
}

(async () => {
  const proc = startServer(PORT);
  try {
    if (!(await waitUp(PORT))) throw new Error('v3 测试服务启动超时');

    const anon = jar();
    const adm = jar();
    await adm.call('POST', '/api/login', { username: 'admin', password: 'change-me-on-first-login' });
    await adm.call('POST', '/api/my/password', { old: 'change-me-on-first-login', new: 'AdminV3Pass!' });

    // 1. 静态资源自动注入 ?v=63
    const html = await anon.call('GET', '/');
    ok('首页 HTML 自动注入 ?v=63 且无 __V__ 残留', html.status === 200 && html.text.includes('main.js?v=63') && !html.text.includes('__V__'));
    const mainJs = await anon.call('GET', '/js/main.js');
    ok('/js/main.js 相对 ESM import 自动注入 ?v=63', mainJs.status === 200 && mainJs.text.includes("api.js?v=63"));

    // 2. SSE 未登录拦截 + 正常连接 + 广播无 PII
    const sse401 = await anon.call('GET', '/api/events');
    ok('未登录 GET /api/events 返回 401', sse401.status === 401, sse401.status);
    const sse = await openSse(adm.cookie);
    ok('SSE 返回 200 event-stream 且禁用代理缓冲', sse.status === 200 && String(sse.headers['content-type']).includes('text/event-stream') && sse.headers['x-accel-buffering'] === 'no');

    // 创建受限员工（无 fee.edit /无 report.export / 仅限 临床一班）
    await adm.call('POST', '/api/positions/save', {
      name: '受限前台',
      perms: ['student.view', 'student.edit', 'fee.record', 'att.view', 'leave.record'],
      scope: { type: 'classes', classes: ['临床一班'] },
    });
    const pos = (await adm.call('GET', '/api/positions')).j.positions;
    const pid = pos.find(p => p.name === '受限前台').id;
    const uStaffAdd = await adm.call('POST', '/api/users/add', { name: '小前台', phone: '13800000111', position_id: pid });
    const pwStaff = uStaffAdd.j.initpass;
    const staff = jar();
    await staff.call('POST', '/api/login', { username: '13800000111', password: pwStaff });
    await staff.call('POST', '/api/my/password', { old: pwStaff, new: 'StaffV3Pass!' });

    // 3. 单个新增学生 + 撤销报到 + 安全删除 + SSE 事件验证
    const idA = makeId('13050320000101101'); // 男
    const idB = makeId('13050320000202101'); // 男
    const idC = makeId('13050320000303102'); // 女
    const idD = makeId('13050320000404101'); // 男（外班）
    const addA = await adm.call('POST', '/api/student/add', { name: '张一', idcard: idA, phone: '13900000001', class_name: '临床一班', checkin: true });
    ok('单个新增并直接报到成功且身份证脱敏', addA.status === 200 && addA.j.student.status === '报到中' && !addA.j.student.idcard && addA.j.student.idcard_mask.includes('****'));
    const sidA = addA.j.student.id;

    await sleep(300);
    const hasHello = sse.events.some(e => e.ev === 'hello');
    const changeEvs = sse.events.filter(e => e.ev === 'change');
    const noPii = changeEvs.every(e => !e.data.includes(idA) && !e.data.includes('张一') && !e.data.includes('13900000001'));
    ok('SSE 收到 hello 与 change 且绝不泄露 PII', hasHello && changeEvs.length > 0 && noPii, JSON.stringify(sse.events.slice(-3)));
    sse.close();

    // 报到中不能删除
    ok('报到中学生不能直接删除 (400)', (await adm.call('POST', '/api/student/delete', { id: sidA })).status === 400);
    // 撤销报到成功
    const undoOk = await adm.call('POST', '/api/checkin/undo', { student_id: sidA });
    ok('无后续记录的报到中可撤销回已导入', undoOk.status === 200 && undoOk.j.ok);
    // 已导入可删除
    ok('干净的已导入学生允许删除', (await adm.call('POST', '/api/student/delete', { id: sidA })).status === 200);
    // 重新添加并报到 A、B、C、D
    const sA = (await adm.call('POST', '/api/student/add', { name: '张一', idcard: idA, phone: '13900000001', class_name: '临床一班', checkin: true })).j.student.id;
    const sB = (await adm.call('POST', '/api/student/add', { name: '李二', idcard: idB, phone: '13900000002', class_name: '临床一班', checkin: true })).j.student.id;
    const sC = (await adm.call('POST', '/api/student/add', { name: '王三', idcard: idC, phone: '13900000003', class_name: '临床一班', checkin: false })).j.student.id;
    const sD = (await adm.call('POST', '/api/student/add', { name: '赵四', idcard: idD, phone: '13900000004', class_name: '临床二班', checkin: true })).j.student.id;

    // 4. 批量分班越权校验
    ok('受限员工批量调班到范围外班级返回 403', (await staff.call('POST', '/api/students/batch-class', { ids: [sC], class_name: '临床二班' })).status === 403);
    ok('校长批量分班成功', (await adm.call('POST', '/api/students/batch-class', { ids: [sC], class_name: '临床一班' })).status === 200);

    // 5. 收费方案模板 CRUD + 权限
    ok('无 fee.edit 不可保存收费方案 (403)', (await staff.call('POST', '/api/fee-presets/save', { name: '越权', items: { 报名费: 100 } })).status === 403);
    const prSave = await adm.call('POST', '/api/fee-presets/save', {
      name: '标准班型', class_name: '临床一班', is_default: true,
      items: { 报名费: 1000, 住宿费: 1500, 书费: 300, 学费: 5000, 押金: 200 },
    });
    ok('校长新建收费方案成功', prSave.status === 200 && prSave.j.id > 0);
    const prList = await staff.call('GET', '/api/fee-presets');
    ok('受限员工可读取收费方案列表', prList.status === 200 && prList.j.presets.length === 1 && prList.j.presets[0].items['学费'] === 5000);
    const prDel = await adm.call('POST', '/api/fee-presets/delete', { id: prSave.j.id });
    ok('校长删除收费方案成功', prDel.status === 200);

    // 6. fees/batch-set 原子事务回滚（无 fee.edit 改动已缴项整批回滚）
    const bf1 = await staff.call('POST', '/api/fees/batch-set', {
      student_id: sA,
      items: [
        { item: '报名费', amount: 1000, paid: true, method: '微信' },
        { item: '住宿费', amount: 1500, paid: true, method: '微信' },
      ],
    });
    ok('受限员工首次批量登记缴费成功', bf1.status === 200 && bf1.j.updated === 2 && !bf1.j.fee_ok);
    // 已有缴费记录后不能撤销报到
    ok('已有缴费记录的学生禁止撤销报到 (400)', (await adm.call('POST', '/api/checkin/undo', { student_id: sA })).status === 400);
    // 同一批次：新登记书费 + 企图修改已缴的报名费金额 → 整批 403 且书费不写入
    const bfFail = await staff.call('POST', '/api/fees/batch-set', {
      student_id: sA,
      items: [
        { item: '书费', amount: 300, paid: true, method: '现金' },
        { item: '报名费', amount: 900, paid: true, method: '微信' },
      ],
    });
    ok('无 fee.edit 批次含修改已缴项返回 403', bfFail.status === 403, bfFail.status);
    const detA = await adm.call('POST', '/api/student/detail', { id: sA });
    const bookFeeA = (detA.j.fees || []).find(f => f.item === '书费');
    ok('批量缴费 403 整批原子回滚（书费未写入）', !bookFeeA);
    // 缴齐 A 和 B 的必缴 + 押金
    await adm.call('POST', '/api/fees/batch-set', {
      student_id: sA,
      items: [
        { item: '书费', amount: 300, paid: true, method: '微信' },
        { item: '学费', amount: 5000, paid: true, method: '微信' },
        { item: '押金', amount: 200, paid: true, method: '现金' },
      ],
    });
    const bfB = await adm.call('POST', '/api/fees/batch-set', {
      student_id: sB,
      items: [
        { item: '报名费', amount: 1000, paid: true, method: '支付宝' },
        { item: '住宿费', amount: 1500, paid: true, method: '支付宝' },
        { item: '书费', amount: 300, paid: true, method: '支付宝' },
        { item: '学费', amount: 5000, paid: true, method: '支付宝' },
      ],
    });
    ok('批量缴齐 4 项必缴返回 fee_ok=true', bfB.status === 200 && bfB.j.fee_ok === true);

    // 7. 批量建宿舍 + 同班优先秒分 + 退床 + auto dry_run
    const bc = await adm.call('POST', '/api/dorms/batch-create', {
      skip_existing: true,
      rooms: [
        { building: 'A栋', floor: 1, room: '101', sex: '男', beds: 4 },
        { building: 'A栋', floor: 1, room: '102', sex: '男', beds: 4 },
        { building: 'A栋', floor: 1, room: '104', sex: '男', beds: 4, bad: true, note: '厕所' },
        { building: 'B栋', floor: 2, room: '201', sex: '女', beds: 4 },
        { building: 'A栋', floor: 1, room: '101', sex: '男', beds: 4 }, // 重复跳过
      ],
    });
    ok('批量建宿舍创建 4 间（含厕所不可用）并跳过 1 间重复', bc.status === 200 && bc.j.created === 4 && bc.j.skipped === 1, JSON.stringify(bc.j));
    const dorms = (await adm.call('GET', '/api/dorms')).j.dorms;
    const d104 = dorms.find(d => d.room === '104');
    ok('标为厕所的房间保存为 bad=1 且 note=厕所', d104 && d104.bad === 1 && d104.note === '厕所');
    const d102 = dorms.find(d => d.room === '102').id;
    // 先把 A 手动分到 A栋 102（而不是字母靠前的 101）
    await adm.call('POST', '/api/dorm/assign', { student_id: sA, dorm_id: d102 });
    // 再给同班同性别的 B 用 strategy='class' 秒分 → 应优先进 102！
    const qaB = await adm.call('POST', '/api/dorm/quick-assign', { student_id: sB, strategy: 'class' });
    ok('秒分宿舍 class 策略优先分配到同班室友房间 102', qaB.status === 200 && qaB.j.dorm && qaB.j.dorm.room === '102', JSON.stringify(qaB.j));
    // 退床 B：保留历史，状态回报到中
    const unB = await adm.call('POST', '/api/dorm/unassign', { student_id: sB, note: '调床测试' });
    ok('宿舍退床成功', unB.status === 200 && unB.j.ok);
    const detB = await adm.call('POST', '/api/student/detail', { id: sB });
    ok('退床后状态从在训回退为报到中且保留宿位历史', detB.j.student.status === '报到中' && !detB.j.dorm && detB.j.dorm_history.length === 1);
    // dorm/auto dry_run 不修改数据库
    const dryAuto = await adm.call('POST', '/api/dorm/auto', { dry_run: true, strategy: 'class' });
    const detB2 = await adm.call('POST', '/api/student/detail', { id: sB });
    ok('一键分宿 dry_run 不实际写入分配记录', dryAuto.status === 200 && !detB2.j.dorm);

    // 8. 多词搜索、筛选、排序、.xlsx 导出与权限/无明文身份证
    const qMw = await adm.call('GET', '/api/students?q=' + encodeURIComponent('A栋 102'));
    ok('学生列表支持楼栋+房号多词搜索', qMw.status === 200 && qMw.j.students.length === 1 && qMw.j.students[0].id === sA);
    const qFee = await adm.call('GET', '/api/students?fee=unpaid&sort=name_asc');
    ok('学生列表支持 fee=unpaid 筛选与排序', qFee.status === 200 && qFee.j.students.every(s => !s.fee_ok) && qFee.j.students.some(s => s.id === sC));
    ok('无 report.export 不可导出学生 xlsx (403)', (await staff.call('GET', '/api/students?format=xlsx')).status === 403);
    const sx = await adm.call('GET', '/api/students?format=xlsx');
    ok('学生导出 .xlsx 为合法 ZIP (PK 魔数)', sx.status === 200 && sx.buf && sx.buf[0] === 0x50 && sx.buf[1] === 0x4b);
    const parsedSx = parseSpreadsheet('s.xlsx', sx.buf.toString('base64'));
    ok('学生导出 .xlsx 不含 18 位明文身份证', !JSON.stringify(parsedSx).includes(idA));

    // 9. badges 与 classes
    const bg = await adm.call('GET', '/api/badges');
    ok('GET /api/badges 返回准确待办角标（dormReady=1）', bg.status === 200 && bg.j.dormReady === 1 && bg.j.checkin >= 2, JSON.stringify(bg.j));
    const cl = await staff.call('GET', '/api/classes');
    ok('GET /api/classes 受数据范围过滤（仅临床一班）', cl.status === 200 && cl.j.classes.length === 1 && cl.j.classes[0] === '临床一班', JSON.stringify(cl.j));

    // 10. 学生导入预览 + 自定义列映射 + dry_run + dup_mode=update
    const idE = makeId('13050320000505102');
    const impCsv = ['学员名,证件,联系电话,班型', `张一,${idA},13900000099,临床一班`, `新同学,${idE},13900000005,临床一班`].join('\n');
    const impB64 = Buffer.from(impCsv, 'utf8').toString('base64');
    const pv = await adm.call('POST', '/api/students/import/preview', { filename: 'u.csv', b64: impB64 });
    ok('学生导入预览返回表头与示例行', pv.status === 200 && pv.j.totalRows === 2 && pv.j.headers.length === 4);
    const colMap = { name: 0, idcard: 1, phone: 2, class_name: 3 };
    const dryImp = await adm.call('POST', '/api/students/import', { filename: 'u.csv', b64: impB64, map: colMap, dup_mode: 'update', dry_run: true });
    ok('学生导入 dry_run 不写入新学生', dryImp.status === 200 && (await adm.call('GET', '/api/students?q=' + encodeURIComponent('新同学'))).j.students.length === 0);
    // 先验证在宿学生导入更换校区会被拦截（整批回滚，防跨校区孤儿在宿数据）
    const blkImp = await adm.call('POST', '/api/students/import', { filename: 'u.csv', b64: impB64, map: colMap, default_campus: '石家庄总校', dup_mode: 'update' });
    const detABlk = (await adm.call('POST', '/api/student/detail', { id: sA })).j.student;
    ok('v3.4 在宿学生导入更换校区被记入 errors 且整批拦截不篡改原校区',
      blkImp.status === 200 && blkImp.j.blocked === true && blkImp.j.ok === 0 && Array.isArray(blkImp.j.errors) && blkImp.j.errors.some(e => /未退床|退床后再更换/.test(String(e.msg || e.reason || e))) && (detABlk.campus || '') === '',
      JSON.stringify({ errors: blkImp.j.errors, campus: detABlk.campus }));
    await adm.call('POST', '/api/dorm/unassign', { student_id: sA, note: '导入转校前退床' });
    const realImp = await adm.call('POST', '/api/students/import', { filename: 'u.csv', b64: impB64, map: colMap, default_campus: '石家庄总校', dup_mode: 'update' });
    const detA3 = (await adm.call('POST', '/api/student/detail', { id: sA })).j.student;
    ok('学生导入列映射+默认校区+update 返回 importedIds 并更新校区', realImp.status === 200 && realImp.j.updated === 1 && detA3.phone === '13900000099' && detA3.campus === '石家庄总校' && Array.isArray(realImp.j.importedIds) && realImp.j.importedIds.length === 2, JSON.stringify({ realImp: realImp.j, campus: detA3.campus }));

    // 10b. 批量分校区/分班级 + 校区筛选 + 范围校验（先缴清学费再分校区）
    for (const sid of realImp.j.importedIds) {
      await adm.call('POST', '/api/fees/set', { student_id: sid, item: '学费', amount: 1000, paid: true, method: '微信' });
    }
    const ba = await adm.call('POST', '/api/students/batch-assign', { ids: realImp.j.importedIds, campus: '保定校区', class_name: '临床一班' });
    ok('批量分校区/分班级成功', ba.status === 200 && ba.j.updated === 2);
    await adm.call('POST', '/api/dorms/save', { campus: '保定校区', building: '保定1号楼', floor: 1, room: '101', sex: '男', beds: 4 });
    const dBaoding = (await adm.call('GET', '/api/dorms?campus=' + encodeURIComponent('保定校区'))).j.dorms[0].id;
    await adm.call('POST', '/api/dorm/assign', { student_id: sA, dorm_id: dBaoding });
    ok('受限员工 batch-assign 到范围外班级返回 403', (await staff.call('POST', '/api/students/batch-assign', { ids: [sA], class_name: '临床二班' })).status === 403);
    const cpList = await adm.call('GET', '/api/campuses');
    ok('GET /api/campuses 返回已分配校区', cpList.status === 200 && cpList.j.campuses.includes('保定校区'));
    const qCp = await adm.call('GET', '/api/students?campus=' + encodeURIComponent('保定校区'));
    ok('GET /api/students 支持 ?campus= 筛选', qCp.status === 200 && qCp.j.students.length === 2 && qCp.j.students.every(x => x.campus === '保定校区'));
    const qNoCp = await adm.call('GET', '/api/students?campus=__none__');
    ok('GET /api/students 支持 ?campus=__none__ 筛选未分校区', qNoCp.status === 200 && qNoCp.j.students.every(x => !x.campus));

    // 11. 物资/教材批量目录维护与批量登记（先缴清学费再迁至保定校区，与 sA 一致）
    await adm.call('POST', '/api/fees/set', { student_id: sB, item: '学费', amount: 1000, paid: true, method: '微信' });
    await adm.call('POST', '/api/students/batch-assign', { ids: [sB], campus: '保定校区', class_name: '临床一班' });
    const supBatch = await adm.call('POST', '/api/supplies/catalog', { names: ['被褥', '水杯', '被褥'], campus: '保定校区' });
    ok('物资目录批量添加去重成功 (added=2)', supBatch.status === 200 && supBatch.j.added === 2, JSON.stringify(supBatch.j));
    const supCat = (await adm.call('GET', '/api/supplies/overview?campus=' + encodeURIComponent('保定校区'))).j.catalog;
    const sb1 = await adm.call('POST', '/api/supply/batch-set', {
      student_id: sA,
      items: supCat.map(c => ({ item_id: c.id, status: '已领', note: '全套' })),
    });
    ok('物资单人多项 batch-set 成功', sb1.status === 200 && sb1.j.updated === 2);
    const sb2 = await adm.call('POST', '/api/supply/batch-set', { student_ids: [sB], all_items: true, status: '已领' });
    ok('物资多人全套 batch-set 成功', sb2.status === 200 && sb2.j.updated === 2);

    const bkBatch = await adm.call('POST', '/api/books/catalog', { names: ['高数精讲'], campus: '保定校区' });
    ok('教材书目批量添加成功 (added=1)', bkBatch.status === 200 && bkBatch.j.added === 1);
    const bb = await adm.call('POST', '/api/book/batch-give', { student_ids: [sA, sB], all_books: true, delta: 1 });
    ok('教材 batch-give 成功', bb.status === 200 && bb.j.updated === 2);

    // 12. 考勤迟到判定、phone 返回、批量补卡
    await adm.call('POST', '/api/settings/save', { late_time: '00:01', org_name: '乐恩测试校' });
    await adm.call('POST', '/api/att/tap', { idcard: idA });
    const attDay = await adm.call('GET', '/api/att/day');
    const rowA = (attDay.j.rows || []).find(r => r.id === sA);
    ok('考勤日表含 phone 且按迟到线判定 is_late', attDay.status === 200 && rowA && rowA.phone === '13900000099' && rowA.is_late === true, JSON.stringify(rowA));
    const bm = await adm.call('POST', '/api/att/batch-manual', { student_ids: [sA, sB], note: '迟到批量补卡' });
    ok('考勤批量补卡跳过已打卡 1 人并补卡 1 人', bm.status === 200 && bm.j.added === 1 && bm.j.skipped === 1);

    // 13. 请假修改与撤销 + 宽表成绩导入 + 统计
    const td = today();
    await adm.call('POST', '/api/leave/add', { student_id: sA, from: td, to: td, reason: '复查' });
    const lvs = (await adm.call('GET', '/api/leaves?open=1')).j.leaves;
    const lid = lvs[0].id;
    const le = await adm.call('POST', '/api/leave/edit', { id: lid, from: td, to: td, reason: '复查延长' });
    ok('请假修改成功', le.status === 200);
    const ld = await adm.call('POST', '/api/leave/delete', { id: lid });
    const detA4 = (await adm.call('POST', '/api/student/detail', { id: sA })).j.student;
    ok('撤销请假后学生状态恢复在训', ld.status === 200 && detA4.status === '在训');

    const scCsv = ['身份证号,英语,政治', `${idA},88,76`, `${idB},92,84`].join('\n');
    const scB64 = Buffer.from(scCsv, 'utf8').toString('base64');
    const scPv = await adm.call('POST', '/api/scores/import/preview', { filename: 'sc.csv', b64: scB64 });
    ok('成绩导入预览正确', scPv.status === 200 && scPv.j.autoIdCol === 0);
    const scImp = await adm.call('POST', '/api/scores/import', {
      filename: 'sc.csv', b64: scB64, exam: '模考1', idcard_col: 0,
      subjects: [{ col: 1, subject: '英语' }, { col: 2, subject: '政治' }],
    });
    ok('宽表多科目成绩导入成功 (4 条)', scImp.status === 200 && scImp.j.ok === 4, JSON.stringify(scImp.j));
    const scList = await adm.call('GET', '/api/scores/list?exam=' + encodeURIComponent('模考1'));
    const engStat = Array.isArray(scList.j.stats) ? scList.j.stats.find(x => x.subject === '英语') : null;
    ok('成绩列表返回科目与统计 stats', scList.status === 200 && Array.isArray(scList.j.subjects) && scList.j.subjects.length === 2 && engStat && engStat.avg === 90, JSON.stringify(scList.j.stats));

    // 14. 离校批量开始 + 一键收物资 + 撤销离校
    const ds = await adm.call('POST', '/api/depart/batch-start', { student_ids: [sA, sC] });
    ok('批量离校开始（在训 1 成功，已导入 1 跳过）', ds.status === 200 && ds.j.started === 1 && ds.j.skipped === 1);
    const sa = await adm.call('POST', '/api/depart/supply-all', { student_id: sA });
    ok('离校物资一键收回全部 (2 项)', sa.status === 200 && sa.j.count === 2);
    const dc = await adm.call('POST', '/api/depart/cancel', { student_id: sA });
    const detA5 = (await adm.call('POST', '/api/student/detail', { id: sA })).j.student;
    ok('撤销离校办理后恢复在训', dc.status === 200 && detA5.status === '在训');

    // 15. 报表对账、物资统计、xlsx 公式注入中和
    const rec = await adm.call('GET', `/api/report/reconcile?from=${td}&to=${td}`);
    ok('收银对账返回 totalIn / byMethod / byOperator', rec.status === 200 && rec.j.totalIn > 0 && rec.j.byMethod.length > 0 && rec.j.byOperator.length > 0);
    const supRep = await adm.call('GET', '/api/report/supplies');
    ok('物资教材统计报表返回正确', supRep.status === 200 && supRep.j.supplies.length === 2 && supRep.j.books.length === 1);
    const recXlsx = await adm.call('GET', `/api/report/reconcile?from=${td}&to=${td}&format=xlsx`);
    ok('收银对账支持 .xlsx 导出', recXlsx.status === 200 && recXlsx.buf[0] === 0x50 && recXlsx.buf[1] === 0x4b);
    const fBuf = makeXlsx([['姓名', '金额'], ['=CMD|calc', -50]], 'T');
    const fRows = parseSpreadsheet('f.xlsx', fBuf.toString('base64'));
    ok('makeXlsx 公式注入字符串前置单引号且保留负数', fRows[1][0] === "'=CMD|calc" && Number(fRows[1][1]) === -50, JSON.stringify(fRows));

    // 16. 系统设置、备份创建/下载、路径遍历拦截、非系统账号拦截
    const stGet = await adm.call('GET', '/api/settings');
    ok('校长读取系统设置含 system 运行体检信息', stGet.status === 200 && stGet.j.settings.org_name === '乐恩测试校' && stGet.j.system.dbBytes > 0);
    const stStaff = await staff.call('GET', '/api/settings');
    ok('普通员工读取设置不含 system 字段', stStaff.status === 200 && !stStaff.j.system);
    ok('普通员工保存设置返回 403', (await staff.call('POST', '/api/settings/save', { org_name: '篡改' })).status === 403);
    ok('普通员工创建备份返回 403', (await staff.call('POST', '/api/backups/create', {})).status === 403);
    const bk = await adm.call('POST', '/api/backups/create', {});
    ok('校长在线热备份成功', bk.status === 200 && /^lenen-[\d-]+\.db$/.test(bk.j.name) && bk.j.size > 0);
    const bkDl = await adm.call('GET', '/api/backups/download?name=' + encodeURIComponent(bk.j.name));
    ok('校长下载备份返回合法 SQLite 文件头', bkDl.status === 200 && bkDl.buf.slice(0, 15).toString('utf8') === 'SQLite format 3');
    ok('备份下载拦截路径遍历 ../lenen.db (400)', (await adm.call('GET', '/api/backups/download?name=' + encodeURIComponent('../lenen.db'))).status === 400);
    ok('普通员工下载备份返回 403', (await staff.call('GET', '/api/backups/download?name=' + encodeURIComponent(bk.j.name))).status === 403);

    // 17. 员工改名权限校验
    const admId = (await adm.call('GET', '/api/me')).j.user.id;
    ok('普通员工不能修改校长显示名 (403)', (await staff.call('POST', '/api/users/rename', { id: admId, name: '黑客' })).status === 403);
    const rnSelf = await adm.call('POST', '/api/users/rename', { name: '李校长' });
    ok('校长可修改本人显示名', rnSelf.status === 200 && (await adm.call('GET', '/api/me')).j.user.name === '李校长');

    // 17.5 v3.2.0 回归：收银对账方式快照 + 列表截断元数据 + 新拆分模块自动注入
    const snap1 = await adm.call('POST', '/api/fees/set', {
      student_id: sA, item: '押金', amount: 188, method: '微信', paid: 1,
    });
    const snap2 = await adm.call('POST', '/api/fees/set', {
      student_id: sA, item: '押金', amount: 189, method: '支付宝', paid: 1,
    });
    const recSnap = await adm.call('GET', `/api/report/reconcile?from=${td}&to=${td}`);
    const snapLogs = (recSnap.j && Array.isArray(recSnap.j.logs)) ? recSnap.j.logs.filter(l => l.item === '押金' && (Number(l.amount) === 188 || Number(l.amount) === 189)) : [];
    const wxLog = snapLogs.find(l => Number(l.amount) === 188);
    const aliLog = snapLogs.find(l => Number(l.amount) === 189);
    ok('收银对账保留历史支付方式快照（改方式不篡改旧流水）',
      snap1.status === 200 && snap2.status === 200 && recSnap.status === 200 &&
      wxLog && wxLog.method === '微信' && aliLog && aliLog.method === '支付宝',
      JSON.stringify(snapLogs));

    const truncChecks = [
      ['/api/fees/list', j => typeof j.truncated === 'boolean' && typeof j.limit === 'number'],
      ['/api/dorms', j => typeof j.pending_truncated === 'boolean' && typeof j.pending_limit === 'number'],
      ['/api/supplies/overview', j => typeof j.truncated === 'boolean' && typeof j.limit === 'number'],
      ['/api/books/overview', j => typeof j.truncated === 'boolean' && typeof j.limit === 'number'],
      ['/api/depart/list', j => typeof j.truncated === 'boolean' && typeof j.limit === 'number'],
      ['/api/leaves', j => typeof j.truncated === 'boolean' && typeof j.limit === 'number'],
      ['/api/audit', j => typeof j.truncated === 'boolean' && typeof j.limit === 'number'],
      [`/api/report/reconcile?from=${td}&to=${td}`, j => typeof j.truncated === 'boolean' && typeof j.limit === 'number' && typeof j.logs_total === 'number' && typeof j.logs_truncated === 'boolean'],
    ];
    for (const [ep, pred] of truncChecks) {
      const rT = await adm.call('GET', ep);
      ok(`截断元数据完整: ${ep.split('?')[0]}`, rT.status === 200 && pred(rT.j), JSON.stringify({ truncated: rT.j && rT.j.truncated, limit: rT.j && rT.j.limit, pending_truncated: rT.j && rT.j.pending_truncated, pending_limit: rT.j && rT.j.pending_limit, logs_total: rT.j && rT.j.logs_total, logs_truncated: rT.j && rT.j.logs_truncated }));
    }

    for (const mod of ['/js/fee_presets.js', '/js/catalog_dialog.js', '/js/pages/checkin_cam.js', '/js/pages/dorm_builder.js', '/js/gear_dialogs.js', '/js/pages/campuses_classes.js', '/js/pages/classrooms.js', '/js/pages/inventory_office_water.js', '/js/photo_uploader.js', '/js/pages/post_ops.js', '/js/pages/noshow.js']) {
      const mr = await anon.call('GET', mod);
      const relImports = [...mr.text.matchAll(/from\s+['"](\.\.?\/[^'"]+\.(?:js|mjs)(?:\?[^'"]*)?)['"]/g)].map(m => m[1]);
      const allV52 = relImports.length > 0 && relImports.every(p => p.includes('?v=63'));
      ok(`新模块 ${mod} 200 且相对 ESM import 全带 ?v=63`, mr.status === 200 && !mr.text.includes('__V__') && allV52, JSON.stringify(relImports));
    }

    // 17.6 v3.3.0 回归：校区/班级实体 CRUD + 出入库库存闭环 + 误操作修正/双回滚撤销 + 严格库存
    // A. 校区与班级实体 CRUD & 分配联动
    const campNew = await adm.call('POST', '/api/campuses/save', { name: 'v33东校区', note: '主营地', sort_order: 1 });
    ok('v3.3 新建校区成功', campNew.status === 200 && campNew.j.id > 0, JSON.stringify(campNew.j));
    const clsNew = await adm.call('POST', '/api/classes/save', { name: 'v33冲刺一班', campus_id: campNew.j.id, note: '封闭集训' });
    ok('v3.3 新建班级绑定校区成功', clsNew.status === 200 && clsNew.j.id > 0, JSON.stringify(clsNew.j));
    await adm.call('POST', '/api/fee-presets/save', { name: 'v33班方案', class_name: 'v33冲刺一班', items: { 报名费: 300 } });
    const sV33Res = await adm.call('POST', '/api/student/add', { name: '库存测试生', idcard: makeId('13050319990303001'), phone: '13800003333', checkin: false });
    const sV33 = sV33Res.j.student.id;
    await adm.call('POST', '/api/fees/set', { student_id: sV33, item: '学费', amount: 1000, paid: true, method: '微信' });
    const baAuto = await adm.call('POST', '/api/students/batch-assign', { ids: [sV33], class_name: 'v33冲刺一班' });
    const detV33a = (await adm.call('POST', '/api/student/detail', { id: sV33 })).j.student;
    ok('v3.3 batch-assign 仅传班级自动带出绑定校区', baAuto.status === 200 && detV33a.campus === 'v33东校区' && detV33a.class_name === 'v33冲刺一班', JSON.stringify(detV33a));
    const campRn = await adm.call('POST', '/api/campuses/save', { id: campNew.j.id, name: 'v33新东校区', note: '已更名' });
    const detV33b = (await adm.call('POST', '/api/student/detail', { id: sV33 })).j.student;
    ok('v3.3 校区改名级联更新学生', campRn.status === 200 && detV33b.campus === 'v33新东校区', JSON.stringify(detV33b));
    const clsRn = await adm.call('POST', '/api/classes/save', { id: clsNew.j.id, name: 'v33旗舰一班', campus_id: campNew.j.id });
    const detV33c = (await adm.call('POST', '/api/student/detail', { id: sV33 })).j.student;
    const fpListV33 = (await adm.call('GET', '/api/fee-presets')).j.presets || [];
    ok('v3.3 班级改名级联学生与收费方案',
      clsRn.status === 200 && detV33c.class_name === 'v33旗舰一班' && fpListV33.some(p => p.name === 'v33班方案' && p.class_name === 'v33旗舰一班'),
      JSON.stringify({ cls: detV33c.class_name, fp: fpListV33.map(p => p.class_name) }));
    ok('v3.3 有学生引用删校区返回 400', (await adm.call('POST', '/api/campuses/delete', { id: campNew.j.id })).status === 400);
    ok('v3.3 有学生引用删班级返回 400', (await adm.call('POST', '/api/classes/delete', { id: clsNew.j.id })).status === 400);
    const campDelOk = await adm.call('POST', '/api/campuses/delete', { id: campNew.j.id, force_clear: true });
    const detV33d = (await adm.call('POST', '/api/student/detail', { id: sV33 })).j.student;
    ok('v3.3 force_clear=true 删除校区成功并清空学生归属', campDelOk.status === 200 && detV33d.campus === '', JSON.stringify(campDelOk.j));

    // B. 物资与教材出入库库存闭环（归属保定校区）
    const supV33 = await adm.call('POST', '/api/supplies/catalog', { name: 'v33被褥', init_stock: 10, min_stock: 3, unit: '套', campus: '保定校区' });
    const supV33Id = supV33.j.id;
    const supCat0 = (await adm.call('GET', '/api/supplies/catalog')).j.catalog.find(x => x.id === supV33Id);
    const initLogs = (await adm.call('GET', `/api/inventory/logs?kind=supply&item_id=${supV33Id}`)).j.rows || [];
    ok('v3.3 物资新建带初始库存/预警线/单位并写初始入库流水',
      supV33.status === 200 && supCat0 && supCat0.stock === 10 && supCat0.min_stock === 3 && supCat0.unit === '套' && initLogs.some(l => l.action === '初始入库' && l.delta === 10),
      JSON.stringify({ supCat0, initLogs }));
    const issue1 = await adm.call('POST', '/api/supply/set', { student_id: sA, item_id: supV33Id, status: '已领' });
    const adjIn = await adm.call('POST', '/api/inventory/adjust', { kind: 'supply', item_id: supV33Id, mode: 'in', qty: 5, note: '补货' });
    const adjOut = await adm.call('POST', '/api/inventory/adjust', { kind: 'supply', item_id: supV33Id, mode: 'out', qty: 2, note: '损耗' });
    const adjSet = await adm.call('POST', '/api/inventory/adjust', { kind: 'supply', item_id: supV33Id, mode: 'set', qty: 8, note: '盘点' });
    ok('v3.3 物资发放(-1)/入库(+5)/出库(-2)/盘点(=8)精确闭环',
      issue1.status === 200 && issue1.j.stock === 9 && adjIn.j.stock === 14 && adjOut.j.stock === 12 && adjSet.j.stock === 8,
      JSON.stringify({ issue1: issue1.j, adjIn: adjIn.j, adjOut: adjOut.j, adjSet: adjSet.j }));
    await adm.call('POST', '/api/depart/start', { student_id: sA });
    const ret1 = await adm.call('POST', '/api/depart/supply', { student_id: sA, item_id: supV33Id, status: '已还' });
    const stockAfterRet1 = (await adm.call('GET', '/api/supplies/catalog')).j.catalog.find(x => x.id === supV33Id).stock;
    const ret2 = await adm.call('POST', '/api/depart/supply', { student_id: sA, item_id: supV33Id, status: '已还' });
    const stockAfterRet2 = (await adm.call('GET', '/api/supplies/catalog')).j.catalog.find(x => x.id === supV33Id).stock;
    ok('v3.3 离校收回库存 +1 且重复收回不虚增', ret1.status === 200 && ret1.j.returned_stock === true && stockAfterRet1 === 9 && ret2.status === 200 && ret2.j.returned_stock === false && stockAfterRet2 === 9, JSON.stringify({ ret1: ret1.j, stockAfterRet1, ret2: ret2.j, stockAfterRet2 }));
    const undoRet = await adm.call('POST', '/api/depart/supply-undo', { student_id: sA, item_id: supV33Id, reason: '误点已收回' });
    const stockAfterUndo = (await adm.call('GET', '/api/supplies/catalog')).j.catalog.find(x => x.id === supV33Id).stock;
    ok('v3.3 depart/supply-undo 撤回库存 -1', undoRet.status === 200 && stockAfterUndo === 8, JSON.stringify({ undoRet: undoRet.j, stockAfterUndo }));
    await adm.call('POST', '/api/depart/cancel', { student_id: sA });

    const bkV33 = await adm.call('POST', '/api/books/catalog', { name: 'v33高数', init_stock: 5, min_stock: 2, unit: '本', campus: '保定校区' });
    const bkV33Id = bkV33.j.id;
    const bg1 = await adm.call('POST', '/api/book/give', { student_id: sA, book_id: bkV33Id, delta: 1 });
    const bg2 = await adm.call('POST', '/api/book/give', { student_id: sA, book_id: bkV33Id, delta: -1 });
    const bg0 = await adm.call('POST', '/api/book/give', { student_id: sA, book_id: bkV33Id, delta: -1 });
    const bSet = await adm.call('POST', '/api/book/set', { student_id: sA, book_id: bkV33Id, count: 3, reason: '漏登记补正' });
    ok('v3.3 教材发放(-1)/退回(+1)/0再退不改库存/book/set精确修正',
      bkV33.status === 200 && bg1.j.stock === 4 && bg2.j.stock === 5 && bg0.j.stock === 5 && bSet.status === 200 && bSet.j.stock === 2,
      JSON.stringify({ bg1: bg1.j, bg2: bg2.j, bg0: bg0.j, bSet: bSet.j }));

    // C. 误操作修正、流水双回滚撤销、日志导出脱敏 & 严格库存
    ok('v3.3 supply/correct 缺 reason 返回 400', (await adm.call('POST', '/api/supply/correct', { student_id: sA, item_id: supV33Id, status: '未领' })).status === 400);
    const scOk = await adm.call('POST', '/api/supply/correct', { student_id: sA, item_id: supV33Id, status: '未领', reason: '错标为已领' });
    ok('v3.3 supply/correct 带 reason 将已领改未领并库存 +1', scOk.status === 200 && scOk.j.stock === 9, JSON.stringify(scOk.j));
    await adm.call('POST', '/api/supply/set', { student_id: sA, item_id: supV33Id, status: '已领' });
    const bsFix = await adm.call('POST', '/api/supply/batch-set', { student_ids: [sA], item_ids: [supV33Id], status: '未领', reason: '批量误发撤回' });
    const bsFixLogs = (await adm.call('GET', `/api/inventory/logs?kind=supply&item_id=${supV33Id}&action=${encodeURIComponent('误操作修正')}`)).j.rows || [];
    ok('v3.3 supply/batch-set 带 reason 批量撤回写误操作修正流水', bsFix.status === 200 && bsFixLogs.some(l => l.note.includes('批量误发撤回')), JSON.stringify(bsFixLogs.slice(0, 2)));

    // 双回滚撤销：重新发 1 件物资 -> 撤销该发放流水 -> 检查库存回增、学生状态回退、防重复撤销 409
    await adm.call('POST', '/api/supply/set', { student_id: sA, item_id: supV33Id, status: '已领' });
    const latestIssue = ((await adm.call('GET', `/api/inventory/logs?kind=supply&item_id=${supV33Id}`)).j.rows || []).find(l => l.action === '发放' && !l.reverted);
    const rev1 = await adm.call('POST', '/api/inventory/revert', { log_id: latestIssue.id, reason: '重复点击发放' });
    const rev2 = await adm.call('POST', '/api/inventory/revert', { log_id: latestIssue.id, reason: '再次撤销' });
    const detAfterRev = (await adm.call('POST', '/api/supply/list', { student_id: sA })).j.records.find(r => r.item_id === supV33Id);
    ok('v3.3 inventory/revert 双回滚（库存回增+状态回未领+防重复撤销 409）',
      rev1.status === 200 && rev1.j.stock === 9 && detAfterRev && detAfterRev.status === '未领' && rev2.status === 409,
      JSON.stringify({ rev1: rev1.j, rev2Status: rev2.status, detAfterRev }));

    // 日志 xlsx 导出合法 ZIP 且零 18 位明文身份证
    const logXlsx = await adm.call('GET', '/api/inventory/logs?format=xlsx');
    ok('v3.3 inventory/logs?format=xlsx 返回合法 ZIP 且无明文 18 位身份证',
      logXlsx.status === 200 && logXlsx.buf[0] === 0x50 && logXlsx.buf[1] === 0x4b && !/\d{17}[\dXx]/.test(logXlsx.buf.toString('latin1')));

    // 严格库存模式拦截
    const supZero = (await adm.call('POST', '/api/supplies/catalog', { name: 'v33零库存物', init_stock: 0, min_stock: 1, unit: '件', campus: '保定校区' })).j.id;
    await adm.call('POST', '/api/settings/save', { strict_stock: '1' });
    const strictBlocked = await adm.call('POST', '/api/supply/set', { student_id: sA, item_id: supZero, status: '已领' });
    await adm.call('POST', '/api/settings/save', { strict_stock: '0' });
    ok('v3.3 strict_stock=1 库存不足拦截 400', strictBlocked.status === 400, JSON.stringify(strictBlocked.j));

    // D. 物资教材统计报表带 stock / unit / low_stock
    const supRepV33 = await adm.call('GET', '/api/report/supplies');
    const rSupRow = (supRepV33.j.supplies || []).find(x => x.id === supV33Id);
    const rBkRow = (supRepV33.j.books || []).find(x => x.id === bkV33Id);
    ok('v3.3 /api/report/supplies 附带 stock/unit/low_stock',
      rSupRow && typeof rSupRow.stock === 'number' && rSupRow.unit === '套' && typeof rSupRow.low_stock === 'boolean' &&
      rBkRow && rBkRow.stock === 2 && rBkRow.unit === '本' && rBkRow.low_stock === true,
      JSON.stringify({ rSupRow, rBkRow }));

    // 17.7 v3.4.0 回归：多校区强隔离（宿舍/物资/教材/流水/报表/改名 5 表级联/防脏数据保护）
    const cpNorth = (await adm.call('POST', '/api/campuses/save', { name: '北校区' })).j.id;
    const cpSouth = (await adm.call('POST', '/api/campuses/save', { name: '南校区' })).j.id;
    const dNorthSave = await adm.call('POST', '/api/dorms/save', { campus: '北校区', building: '1号楼', floor: 1, room: '101', sex: '男', beds: 4 });
    const dSouthSave = await adm.call('POST', '/api/dorms/save', { campus: '南校区', building: '1号楼', floor: 1, room: '101', sex: '男', beds: 4 });
    const dNorthId = (await adm.call('GET', '/api/dorms?campus=' + encodeURIComponent('北校区'))).j.dorms[0].id;
    const dSouthId = (await adm.call('GET', '/api/dorms?campus=' + encodeURIComponent('南校区'))).j.dorms[0].id;
    const sNorthItem = await adm.call('POST', '/api/supplies/catalog', { name: '军训服', init_stock: 10, min_stock: 2, unit: '套', campus: '北校区' });
    const sSouthItem = await adm.call('POST', '/api/supplies/catalog', { name: '军训服', init_stock: 20, min_stock: 2, unit: '套', campus: '南校区' });
    const bNorthItem = await adm.call('POST', '/api/books/catalog', { name: '英语真题', init_stock: 15, min_stock: 2, unit: '本', campus: '北校区' });
    const bSouthItem = await adm.call('POST', '/api/books/catalog', { name: '英语真题', init_stock: 30, min_stock: 2, unit: '本', campus: '南校区' });
    const cpMeta = (await adm.call('GET', '/api/campuses')).j.items || [];
    const northMeta = cpMeta.find(x => x.id === cpNorth);
    const southMeta = cpMeta.find(x => x.id === cpSouth);
    ok('v3.4 两校区同名楼栋/物资/教材独立共存且统计准确',
      dNorthSave.status === 200 && dSouthSave.status === 200 && dNorthId > 0 && dSouthId > 0 && dNorthId !== dSouthId &&
      sNorthItem.status === 200 && sSouthItem.status === 200 && sNorthItem.j.id !== sSouthItem.j.id &&
      bNorthItem.status === 200 && bSouthItem.status === 200 && bNorthItem.j.id !== bSouthItem.j.id &&
      northMeta && northMeta.dorm_count === 1 && northMeta.supply_count === 1 && northMeta.book_count === 1 &&
      southMeta && southMeta.dorm_count === 1 && southMeta.supply_count === 1 && southMeta.book_count === 1,
      JSON.stringify({ northMeta, southMeta }));

    const stuN = (await adm.call('POST', '/api/student/add', { name: '北校生', idcard: makeId('13050320010101101'), phone: '13911110001', campus: '北校区', class_name: '临床一班', checkin: true })).j.student.id;
    const stuS = (await adm.call('POST', '/api/student/add', { name: '南校生', idcard: makeId('13050320010202101'), phone: '13911110002', campus: '南校区', class_name: '临床一班', checkin: true })).j.student.id;
    const stuU = (await adm.call('POST', '/api/student/add', { name: '未分校生', idcard: makeId('13050320010303101'), phone: '13911110003', campus: '', class_name: '临床一班', checkin: true })).j.student.id;
    for (const sid of [stuN, stuS, stuU]) {
      await adm.call('POST', '/api/fees/batch-set', {
        student_id: sid,
        items: [
          { item: '报名费', amount: 1000, paid: true, method: '微信' },
          { item: '住宿费', amount: 1500, paid: true, method: '微信' },
          { item: '书费', amount: 300, paid: true, method: '微信' },
          { item: '学费', amount: 5000, paid: true, method: '微信' },
        ],
      });
    }

    // 全部跨校区强拦截 400
    const xDorm = await adm.call('POST', '/api/dorm/assign', { student_id: stuN, dorm_id: dSouthId });
    const xSup1 = await adm.call('POST', '/api/supply/set', { student_id: stuN, item_id: sSouthItem.j.id, status: '已领' });
    const xSup2 = await adm.call('POST', '/api/supply/batch-set', { student_ids: [stuN], item_ids: [sSouthItem.j.id], status: '已领' });
    const xSup3 = await adm.call('POST', '/api/supply/correct', { student_id: stuN, item_id: sSouthItem.j.id, status: '已领', reason: '跨校误测' });
    const xBk1 = await adm.call('POST', '/api/book/give', { student_id: stuN, book_id: bSouthItem.j.id, delta: 1 });
    const xBk2 = await adm.call('POST', '/api/book/batch-give', { student_ids: [stuN], book_id: bSouthItem.j.id, delta: 1 });
    const xBk3 = await adm.call('POST', '/api/book/set', { student_id: stuN, book_id: bSouthItem.j.id, count: 1, reason: '跨校误测' });
    const xUnDorm = await adm.call('POST', '/api/dorm/assign', { student_id: stuU, dorm_id: dNorthId });
    const xUnSup = await adm.call('POST', '/api/supply/set', { student_id: stuU, item_id: sNorthItem.j.id, status: '已领' });
    ok('v3.4 跨校区与未分校区强拦截全部返回 400',
      [xDorm, xSup1, xSup2, xSup3, xBk1, xBk2, xBk3, xUnDorm, xUnSup].every(r => r.status === 400),
      JSON.stringify([xDorm, xSup1, xSup2, xSup3, xBk1, xBk2, xBk3, xUnDorm, xUnSup].map(r => r.status)));

    // 同校区秒分与自动分配隔离 + 跨校区 swap 拦截
    const qaN = await adm.call('POST', '/api/dorm/quick-assign', { student_id: stuN });
    const autoS = await adm.call('POST', '/api/dorm/auto', { campus: '南校区' });
    const detN = (await adm.call('POST', '/api/student/detail', { id: stuN })).j.dorm;
    const detS = (await adm.call('POST', '/api/student/detail', { id: stuS })).j.dorm;
    const xSwap = await adm.call('POST', '/api/dorm/swap', { a: stuN, b: stuS });
    ok('v3.4 quick-assign/auto 严格按同校区分配且跨校 swap 返回 400',
      qaN.status === 200 && detN && detN.campus === '北校区' && detN.building === '1号楼' && detN.room === '101' &&
      autoS.status === 200 && detS && detS.campus === '南校区' && detS.building === '1号楼' && detS.room === '101' &&
      xSwap.status === 400,
      JSON.stringify({ qaN: qaN.status, detN, detS, xSwap: xSwap.status }));

    // supply/batch-set 全套发放给异校两人各自独立扣库存
    const allSup = await adm.call('POST', '/api/supply/batch-set', { student_ids: [stuN, stuS], all_items: true, status: '已领' });
    const catN = (await adm.call('GET', '/api/supplies/catalog?campus=' + encodeURIComponent('北校区'))).j.catalog.find(x => x.id === sNorthItem.j.id);
    const catS = (await adm.call('GET', '/api/supplies/catalog?campus=' + encodeURIComponent('南校区'))).j.catalog.find(x => x.id === sSouthItem.j.id);
    ok('v3.4 batch-set 全套按学生所属校区独立扣库存',
      allSup.status === 200 && catN && catN.stock === 9 && catS && catS.stock === 19,
      JSON.stringify({ allSup: allSup.j, catN, catS }));

    // 防脏数据保护：在宿学生/非空宿舍/已发物资与教材禁改校区，退床后可改
    await adm.call('POST', '/api/book/give', { student_id: stuN, book_id: bNorthItem.j.id, delta: 1 });
    const blkStuEdit = await adm.call('POST', '/api/student/edit', { id: stuN, campus: '南校区' });
    const blkStuBa = await adm.call('POST', '/api/students/batch-assign', { ids: [stuN], campus: '南校区' });
    const blkDormMove = await adm.call('POST', '/api/dorms/save', { id: dNorthId, building: '1号楼', floor: 1, room: '101', sex: '男', beds: 4, campus: '南校区' });
    const blkSupMove = await adm.call('POST', '/api/supplies/catalog', { id: sNorthItem.j.id, campus: '南校区' });
    const blkBkMove = await adm.call('POST', '/api/books/catalog', { id: bNorthItem.j.id, campus: '南校区' });
    const blkDelCp = await adm.call('POST', '/api/campuses/delete', { id: cpNorth });
    ok('v3.4 在宿学生/非空宿舍/已发资源禁改校区且有资源禁删校区 (400)',
      [blkStuEdit, blkStuBa, blkDormMove, blkSupMove, blkBkMove, blkDelCp].every(r => r.status === 400),
      JSON.stringify([blkStuEdit, blkStuBa, blkDormMove, blkSupMove, blkBkMove, blkDelCp].map(r => r.status)));

    // 校区改名级联 5 表 + 流水与 3 张报表按校区精确过滤
    const rnN = await adm.call('POST', '/api/campuses/save', { id: cpNorth, name: '新北校区' });
    const repDormN = await adm.call('GET', '/api/report/dorm?campus=' + encodeURIComponent('新北校区'));
    const repDaN = await adm.call('GET', '/api/report/dorm-assign?campus=' + encodeURIComponent('新北校区'));
    const repSupN = await adm.call('GET', '/api/report/supplies?campus=' + encodeURIComponent('新北校区'));
    const logsN = await adm.call('GET', '/api/inventory/logs?campus=' + encodeURIComponent('新北校区'));
    ok('v3.4 校区改名级联 5 表且流水与 3 报表按校区精确过滤',
      rnN.status === 200 &&
      repDormN.status === 200 && (repDormN.j.rows || []).length === 1 && repDormN.j.rows[0].campus === '新北校区' &&
      repDaN.status === 200 && (repDaN.j.rows || []).length === 1 && repDaN.j.rows[0].campus === '新北校区' &&
      repSupN.status === 200 && (repSupN.j.supplies || []).every(x => x.campus === '新北校区') &&
      logsN.status === 200 && (logsN.j.rows || []).length > 0 && logsN.j.rows.every(x => x.campus === '新北校区'),
      JSON.stringify({ rnN: rnN.status, rd: (repDormN.j.rows || []).length, rda: (repDaN.j.rows || []).length, logs: (logsN.j.rows || []).length }));

    // 退床后可改校区（先缴清学费）
    await adm.call('POST', '/api/fees/set', { student_id: stuN, item: '学费', amount: 1000, paid: true, method: '微信' });
    await adm.call('POST', '/api/dorm/unassign', { student_id: stuN });
    const okMoveAfterUnassign = await adm.call('POST', '/api/student/edit', { id: stuN, campus: '南校区' });
    ok('v3.4 学生退床后允许更换校区', okMoveAfterUnassign.status === 200, JSON.stringify(okMoveAfterUnassign.j));

    // 17.8 v3.4.1 热修回归：批量归属历史未归属资源 + dorm/swap 校验宿舍校区一致
    await adm.call('POST', '/api/dorms/save', { campus: '', building: '1号楼', floor: 1, room: '101', sex: '男', beds: 4 });
    await adm.call('POST', '/api/dorms/save', { campus: '', building: '9号楼', floor: 9, room: '901', sex: '男', beds: 4 });
    const unDormOcc = (await adm.call('GET', '/api/dorms?campus=__none__')).j.dorms.find(d => d.building === 'A栋' && d.room === '101').id;
    await adm.call('POST', '/api/dorm/assign', { student_id: stuU, dorm_id: unDormOcc });
    const claimDorm = await adm.call('POST', '/api/campus/claim-unassigned', { kind: 'dorm', campus: '南校区' });
    const claimDorm901 = (await adm.call('GET', '/api/dorms?campus=' + encodeURIComponent('南校区'))).j.dorms.some(d => d.building === '9号楼' && d.room === '901');
    ok('v3.4.1 claim-unassigned 宿舍批量归属并跳过在住/同名冲突房',
      claimDorm.status === 200 && claimDorm.j.moved >= 1 && claimDorm.j.skipped_occupied >= 1 && claimDorm.j.skipped_conflict >= 1 && claimDorm901,
      JSON.stringify(claimDorm.j));

    const supIdle = (await adm.call('POST', '/api/supplies/catalog', { name: 'v341闲置物资', init_stock: 5, min_stock: 1, unit: '件', campus: '' })).j.id;
    const supUsed = (await adm.call('POST', '/api/supplies/catalog', { name: 'v341已领物资', init_stock: 3, min_stock: 1, unit: '件', campus: '' })).j.id;
    await adm.call('POST', '/api/supply/set', { student_id: stuU, item_id: supUsed, status: '已领' });
    const claimSup = await adm.call('POST', '/api/campus/claim-unassigned', { kind: 'supply', campus: '南校区' });
    const supIdleLogs = (await adm.call('GET', `/api/inventory/logs?kind=supply&item_id=${supIdle}`)).j.rows || [];
    ok('v3.4.1 claim-unassigned 物资归属并级联流水且跳过已领项',
      claimSup.status === 200 && claimSup.j.moved >= 1 && claimSup.j.skipped_in_use >= 1 &&
      supIdleLogs.length > 0 && supIdleLogs.every(l => l.campus === '南校区'),
      JSON.stringify({ claimSup: claimSup.j, supIdleLogs }));

    const bkIdle = (await adm.call('POST', '/api/books/catalog', { name: 'v341闲置教材', init_stock: 4, min_stock: 1, unit: '本', campus: '' })).j.id;
    const claimBk = await adm.call('POST', '/api/campus/claim-unassigned', { kind: 'book', campus: '南校区' });
    const bkIdleLogs = (await adm.call('GET', `/api/inventory/logs?kind=book&item_id=${bkIdle}`)).j.rows || [];
    ok('v3.4.1 claim-unassigned 教材归属并级联流水',
      claimBk.status === 200 && claimBk.j.moved >= 1 &&
      bkIdleLogs.length > 0 && bkIdleLogs.every(l => l.campus === '南校区'),
      JSON.stringify({ claimBk: claimBk.j, bkIdleLogs }));

    // 模拟历史错位数据：stuU 仍住 unDormOcc (campus='')，通过 DB 把 stuU.campus 改成 '南校区'，再与住南校区宿舍的 stuS 互换应返回 400
    const dbSwap = new DatabaseSync(path.join(DATA, 'lenen.db'));
    dbSwap.prepare("UPDATE students SET campus='南校区' WHERE id=?").run(stuU);
    dbSwap.close();
    const badSwap = await adm.call('POST', '/api/dorm/swap', { a: stuS, b: stuU });
    ok('v3.4.1 dorm/swap 拦截双方宿舍与学生所属校区不一致 (400)', badSwap.status === 400, JSON.stringify(badSwap.j));
    // 复原 stuU 以便后续清理干净
    const dbSwapBack = new DatabaseSync(path.join(DATA, 'lenen.db'));
    dbSwapBack.prepare("UPDATE students SET campus='' WHERE id=?").run(stuU);
    dbSwapBack.close();

    // 17.9 v3.4.2 热修回归：教材防重发 + 宿舍批量删除（ids 与 building/campus 隔离模式）
    const bkDedupId = (await adm.call('POST', '/api/books/catalog', { name: 'v342防重教材', init_stock: 5, min_stock: 1, unit: '本', campus: '保定校区' })).j.id;
    const bgFirst = await adm.call('POST', '/api/book/give', { student_id: sA, book_id: bkDedupId, delta: 1 });
    const bgDupBlk = await adm.call('POST', '/api/book/give', { student_id: sA, book_id: bkDedupId, delta: 1 });
    const bgBatchDup = await adm.call('POST', '/api/book/batch-give', { student_ids: [sA], book_id: bkDedupId, delta: 1 });
    const bkStockAfterDup = (await adm.call('GET', '/api/books/catalog?campus=' + encodeURIComponent('保定校区'))).j.catalog.find(x => x.id === bkDedupId).stock;
    ok('v3.4.2 教材防重复发放（二次普通发 400 + batch-give 跳过且不扣库存）',
      bgFirst.status === 200 && bgFirst.j.count === 1 &&
      bgDupBlk.status === 400 &&
      bgBatchDup.status === 200 && bgBatchDup.j.updated === 0 && bgBatchDup.j.skipped >= 1 &&
      bkStockAfterDup === 4,
      JSON.stringify({ bgFirst: bgFirst.j, bgDupBlkStatus: bgDupBlk.status, bgBatchDup: bgBatchDup.j, bkStockAfterDup }));
    const bgForce = await adm.call('POST', '/api/book/give', { student_id: sA, book_id: bkDedupId, delta: 1, force: true });
    const bgSet3 = await adm.call('POST', '/api/book/set', { student_id: sA, book_id: bkDedupId, count: 3, reason: '丢书显式补发' });
    ok('v3.4.2 force=true 与 book/set 显式补发正常扣库存',
      bgForce.status === 200 && bgForce.j.count === 2 && bgForce.j.stock === 3 &&
      bgSet3.status === 200 && bgSet3.j.stock === 2,
      JSON.stringify({ bgForce: bgForce.j, bgSet3: bgSet3.j }));

    // 宿舍批量删除：分别在「南校区」与「新北校区」建同名「批量测试楼」验证隔离删除与跳过在住
    await adm.call('POST', '/api/dorms/save', { campus: '南校区', building: '批量测试楼', floor: 1, room: '101', sex: '男', beds: 4 });
    await adm.call('POST', '/api/dorms/save', { campus: '南校区', building: '批量测试楼', floor: 1, room: '102', sex: '男', beds: 4 });
    await adm.call('POST', '/api/dorms/save', { campus: '南校区', building: '批量测试楼', floor: 1, room: '103', sex: '男', beds: 4 });
    await adm.call('POST', '/api/dorms/save', { campus: '新北校区', building: '批量测试楼', floor: 1, room: '101', sex: '男', beds: 4 });
    const sRooms = (await adm.call('GET', '/api/dorms?campus=' + encodeURIComponent('南校区'))).j.dorms.filter(d => d.building === '批量测试楼');
    const r101 = sRooms.find(d => d.room === '101').id;
    const r102 = sRooms.find(d => d.room === '102').id;
    // 用南校区 stuS 暂住 101 制造在住跳过场景
    await adm.call('POST', '/api/dorm/unassign', { student_id: stuS });
    await adm.call('POST', '/api/dorm/assign', { student_id: stuS, dorm_id: r101 });
    const bdIds = await adm.call('POST', '/api/dorms/batch-delete', { ids: [r101, r102] });
    const bdBld = await adm.call('POST', '/api/dorms/batch-delete', { building: '批量测试楼', campus: '南校区' });
    const northLeft = (await adm.call('GET', '/api/dorms?campus=' + encodeURIComponent('新北校区'))).j.dorms.filter(d => d.building === '批量测试楼');
    ok('v3.4.2 dorms/batch-delete（ids 与 building/campus 隔离删空房且跳过在住）',
      bdIds.status === 200 && bdIds.j.deleted === 1 && bdIds.j.skipped_occupied === 1 &&
      bdBld.status === 200 && bdBld.j.deleted === 1 && bdBld.j.skipped_occupied === 1 &&
      northLeft.length === 1,
      JSON.stringify({ bdIds: bdIds.j, bdBld: bdBld.j, northLeftLen: northLeft.length }));

    // 18. syncLeaveStatuses 跨日自动生效（写入覆盖今日的 open 请假后重启服务验证）
    await stopServer(proc.srv);
    const db = new DatabaseSync(path.join(DATA, 'lenen.db'));
    db.prepare('INSERT INTO leaves(student_id,from_d,to_d,reason,by,at,status) VALUES(?,?,?,?,?,?,?)')
      .run(sA, td, td, '跨日生效测试', 'admin', new Date().toISOString(), 'open');
    db.close();
    const proc2 = startServer(PORT + 1);
    try {
      await waitUp(PORT + 1);
      const rLogin = await fetch(`http://127.0.0.1:${PORT + 1}/api/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'AdminV3Pass!' }),
      });
      const ck = rLogin.headers.get('set-cookie').split(';')[0];
      await fetch(`http://127.0.0.1:${PORT + 1}/api/dash`, { headers: { Cookie: ck } });
      const rDet = await fetch(`http://127.0.0.1:${PORT + 1}/api/student/detail`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: ck },
        body: JSON.stringify({ id: sA }),
      });
      const jDet = await rDet.json();
      ok('syncLeaveStatuses 在新进程 /api/dash 自动将覆盖今日的请假生切为请假中', jDet.student && jDet.student.status === '请假中', jDet.student && jDet.student.status);
    } finally {
      await stopServer(proc2.srv);
    }

    // 19. 静态安全：全量 public/js/**/*.js 零 .innerHTML + 零裸 localStorage/sessionStorage
    const jsRoot = path.join(ROOT, 'public', 'js');
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.js') ? [path.join(d, e.name)] : []);
    const allJs = walk(jsRoot);
    const innerHits = allJs.filter(f => /\.innerHTML\b/.test(fs.readFileSync(f, 'utf8')));
    ok('全量 public/js/**/*.js 零 .innerHTML', innerHits.length === 0, innerHits.join(','));
    const storageAllow = new Set([path.join(jsRoot, 'api.js'), path.join(jsRoot, 'theme-init.js')]);
    const rawStorageHits = allJs.filter(f => !storageAllow.has(f) && /\b(localStorage|sessionStorage)\./.test(fs.readFileSync(f, 'utf8')));
    ok('除 api.js 与 theme-init.js 外零裸 localStorage/sessionStorage', rawStorageHits.length === 0, rawStorageHits.join(','));
    ok('测试期间服务无 unhandledRejection  stderr', !proc.getStderr().includes('unhandledRejection'), proc.getStderr().slice(0, 200));

    console.log('\n========================================');
    console.log(`V3-REGRESSION: ${passed} passed, ${failed} failed`);
    if (fails.length) { console.log('失败清单:'); fails.forEach(f => console.log(' -', f)); }
    process.exitCode = failed ? 1 : 0;
  } finally {
    await stopServer(proc.srv);
    try { fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch {}
  }
})().catch((e) => {
  console.error('V3-REGRESSION CRASH:', e);
  process.exit(2);
});
