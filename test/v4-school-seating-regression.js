'use strict';
/* 乐恩办公系统 v4.5.0 教室按学校指定列排座与损坏/墙体缺座双态升级专项回归测试：
   1. broken（坏座）与 wall（墙体无座）及旧 disabled/aisle 持久化、容量统计（broken_count/wall_count）、col_tb 重编号跳过非 seat 位置、占位改态 400、seat/assign 精准中文拒选提示
   2. 学校指定列（zones[].cols）绑定、同列重叠去重、移列清 zone、layout 返回 col_schools / schools / stats
   3. auto-seat (mode: 'by_school_cols')：
      - 两校指定不同列（混有坏座与墙体无座），严格按报名先后从前往后跳过坏座/墙体落座
      - dry_run: true 零写库并返回精确 by_school / unmatched_by_school
      - fallback_public: false 不乱排未指定学校；fallback_public: true 仅排入公共列空座（绝不侵占他校专属列空座）
      - only_paid: true 跳过未缴齐学员并准报 skipped_unpaid
      - seat_order: 'col_front_to_back' 逐列从前到后排座
      - 跨校区权限隔离（东校区账号不能给西校区教室排座 403）
   4. 前端静态检查：classrooms.js / checkin.js / print.js 零 .innerHTML、无残留「影院」文案、保留审计锚点
   运行：node test/v4-school-seating-regression.js   （自起自停临时实例） */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.LENEN_V45_PORT) || 8832;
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
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lenen-v45-'));
  const proc = startServer(PORT, dataDir);
  try {
    if (!(await waitUp(BASE))) throw new Error('v4.5 测试服务启动超时');
    const adm = jar();
    await adm.call('POST', '/api/login', { username: 'admin', password: 'change-me-on-first-login' });
    await adm.call('POST', '/api/my/password', { old: 'change-me-on-first-login', new: 'AdminV45Pass!' });

    const cpEast = (await adm.call('POST', '/api/campuses/save', { name: '东校区' })).j.id;
    const cpWest = (await adm.call('POST', '/api/campuses/save', { name: '西校区' })).j.id;
    const clEast = (await adm.call('POST', '/api/classes/save', { name: '东集训班', campus_id: cpEast })).j.id;
    await adm.call('POST', '/api/classes/save', { name: '西集训班', campus_id: cpWest });

    // 东校区受限账号
    await adm.call('POST', '/api/positions/save', {
      name: '东校教务',
      perms: ['student.view', 'classroom.view', 'classroom.manage', 'classroom.assign'],
      scope: { type: 'custom', campuses: ['东校区'], classes: [], buildings: [], dorms: [] },
    });
    const pidE = (await adm.call('GET', '/api/positions')).j.positions.find(p => p.name === '东校教务').id;
    const uEastAdd = await adm.call('POST', '/api/users/add', { name: '东校老师', phone: '13800007001', position_id: pidE });
    const pwEast = uEastAdd.j.initpass;
    const uEast = jar();
    await uEast.call('POST', '/api/login', { username: '13800007001', password: pwEast });
    await uEast.call('POST', '/api/my/password', { old: pwEast, new: 'EastV45Pass!' });

    // ================= 1. 坏座/墙体无座双态 + col_tb 重编号 + 学校指定列模型 =================
    console.log('1. 坏座/墙体无座双态与学校指定列模型');
    // 建 3 排 × 4 列 = 12 格（col 1,2 拟给师大；col 3 拟给河大；col 4 公共列）
    const crEast = (await adm.call('POST', '/api/classrooms/save', {
      campus: '东校区', name: 'A301', location: '教学楼3层', rows: 3, cols: 4, class_id: clEast,
    })).j.id;
    const crWest = (await adm.call('POST', '/api/classrooms/save', {
      campus: '西校区', name: 'W101', location: '西楼1层', rows: 2, cols: 2,
    })).j.id;

    // 标记：(1,1)=wall、(2,2)=broken、(3,3)=aisle、(3,4)=disabled；重叠测试：col 2 同时出现在两校中（后者河大胜出，随后再切回 1,2=师大, 3=河大）
    const buOverlap = await adm.call('POST', '/api/classroom/seats/batch-update', {
      classroom_id: crEast,
      zones: [
        { name: '师大', school: '师大', color: 'teal', cols: [1, 2] },
        { name: '河大', school: '河大', color: 'blue', cols: [2, 3] },
      ],
      updates: [
        { r: 1, c: 1, status: 'wall', note: '承重柱' },
        { r: 2, c: 2, status: 'broken', note: '椅子坏' },
        { r: 3, c: 3, status: 'aisle' },
        { r: 3, c: 4, status: 'disabled', note: '临时封存' },
      ],
      auto_renumber: true,
      renumber_mode: 'col_tb',
    });
    const lay1 = (await adm.call('GET', `/api/classroom/layout?classroom_id=${crEast}`)).j;
    const roomList = (await adm.call('GET', '/api/classrooms?campus=' + encodeURIComponent('东校区'))).j.classrooms;
    const crRow = roomList.find(r => r.id === crEast);
    const s = (r, c) => lay1.seats.find(x => x.r === r && x.c === c);
    // 可用座位共 12 - 4 = 8；col_tb 顺序：
    // col1: (2,1)=1, (3,1)=2
    // col2: (1,2)=3, (3,2)=4
    // col3: (1,3)=5, (2,3)=6
    // col4: (1,4)=7, (2,4)=8
    ok('broken/wall/aisle/disabled 双态持久化、broken_count/wall_count 准确、col_tb 跳过非座位重编',
      buOverlap.status === 200 && buOverlap.j.capacity === 8 &&
      crRow && crRow.broken_count === 1 && crRow.wall_count === 1 &&
      lay1.stats.seat === 8 && lay1.stats.broken === 1 && lay1.stats.wall === 1 && lay1.stats.aisle === 1 && lay1.stats.disabled === 1 &&
      s(1, 1).status === 'wall' && !s(1, 1).seat_no && !s(1, 1).zone &&
      s(2, 2).status === 'broken' && !s(2, 2).seat_no && !s(2, 2).zone &&
      s(2, 1).seat_no === '1' && s(3, 1).seat_no === '2' && s(1, 2).seat_no === '3' && s(3, 2).seat_no === '4' &&
      s(1, 3).seat_no === '5' && s(2, 3).seat_no === '6' && s(1, 4).seat_no === '7' && s(2, 4).seat_no === '8',
      JSON.stringify({ cap: buOverlap.j.capacity, crRow, stats: lay1.stats, nos: lay1.seats.map(x => `${x.r},${x.c}:${x.status}:${x.seat_no}`) }));

    // 验证重叠去重：col 2 归后保存者「河大」所有，不重复出现在「师大」
    const zSD = lay1.classroom.zones.find(z => z.school === '师大');
    const zHD = lay1.classroom.zones.find(z => z.school === '河大');
    ok('同列重叠自动去重（后保存者河大胜出）且 col_schools 映射准确',
      JSON.stringify(zSD.cols) === '[1]' && JSON.stringify(zHD.cols) === '[2,3]' &&
      lay1.col_schools['1'].school === '师大' && lay1.col_schools['2'].school === '河大' && lay1.col_schools['3'].school === '河大' && !lay1.col_schools['4'],
      JSON.stringify({ zSD, zHD, colSchools: lay1.col_schools }));

    // 移列清 zone：将 col 2 改回仅师大独占（cols:[1,2]），河大仅 cols:[3]，验证移除列自动同步
    const buFixCols = await adm.call('POST', '/api/classroom/seats/batch-update', {
      classroom_id: crEast,
      zones: [
        { name: '师大', school: '师大', color: 'teal', cols: [1, 2] },
        { name: '河大', school: '河大', color: 'blue', cols: [3] },
      ],
      updates: [],
    });
    const lay2 = (await adm.call('GET', `/api/classroom/layout?classroom_id=${crEast}`)).j;
    const s12After = lay2.seats.find(x => x.r === 1 && x.c === 2);
    ok('重配学校列同步更新 seat.zone（col 2 切回师大）',
      buFixCols.status === 200 && s12After.zone === '师大' && lay2.col_schools['2'].school === '师大',
      JSON.stringify({ s12After, colSchools: lay2.col_schools }));

    // 准备学员（均缴费以测排座顺序，另备 1 名未缴学员测 only_paid）
    const addStu = async (name, phone, school, signupAt, paid = true) => {
      const id = (await adm.call('POST', '/api/student/add', {
        name, phone, sex: '男', campus: '东校区', class_name: '东集训班', school, signup_at: signupAt, checkin: true,
      })).j.student.id;
      if (paid) {
        await adm.call('POST', '/api/fees/batch-set', {
          student_id: id,
          items: [
            { item: '报名费', amount: 100, paid: true, method: '微信' },
            { item: '住宿费', amount: 100, paid: true, method: '微信' },
            { item: '书费', amount: 100, paid: true, method: '微信' },
            { item: '学费', amount: 100, paid: true, method: '微信' },
          ],
        });
      }
      return id;
    };
    const sd1 = await addStu('师大早1', '13966660001', '师大', '2026-12-01T08:00:00Z', true);
    const sd2 = await addStu('师大中2', '13966660002', '师大', '2026-12-02T08:00:00Z', true);
    const sd3 = await addStu('师大晚3', '13966660003', '师大', '2026-12-03T08:00:00Z', true);
    const hd1 = await addStu('河大早1', '13966660004', '河大', '2026-12-01T09:00:00Z', true);
    const hdUnpaid = await addStu('河大未缴', '13966660005', '河大', '2026-12-02T09:00:00Z', false);
    const other1 = await addStu('北师未指', '13966660006', '北师', '2026-12-01T10:00:00Z', true);
    const other2 = await addStu('北师未指2', '13966660007', '北师', '2026-12-02T10:00:00Z', true);
    const other3 = await addStu('北师溢出', '13966660008', '北师', '2026-12-03T10:00:00Z', true);

    // 验证 seat/assign 针对 broken / wall / aisle / disabled 返回精准中文提示
    const rWall = await adm.call('POST', '/api/seat/assign', { student_id: sd1, classroom_id: crEast, seat_id: s(1, 1).id });
    const rBroken = await adm.call('POST', '/api/seat/assign', { student_id: sd1, classroom_id: crEast, seat_id: s(2, 2).id });
    const rAisle = await adm.call('POST', '/api/seat/assign', { student_id: sd1, classroom_id: crEast, seat_id: s(3, 3).id });
    const rDis = await adm.call('POST', '/api/seat/assign', { student_id: sd1, classroom_id: crEast, seat_id: s(3, 4).id });
    ok('POST /api/seat/assign 对墙体/坏座/过道/禁用返回精准中文拦截提示 (400)',
      rWall.status === 400 && /墙体|无此座位/.test(rWall.j.error) &&
      rBroken.status === 400 && /损坏/.test(rBroken.j.error) &&
      rAisle.status === 400 && /过道/.test(rAisle.j.error) &&
      rDis.status === 400 && /不可用/.test(rDis.j.error),
      JSON.stringify([rWall.j, rBroken.j, rAisle.j, rDis.j]));

    // 验证 layout.schools 聚合统计准确
    const laySch = (await adm.call('GET', `/api/classroom/layout?classroom_id=${crEast}`)).j;
    const scSD = laySch.schools.find(x => x.school === '师大');
    const scHD = laySch.schools.find(x => x.school === '河大');
    ok('GET /api/classroom/layout schools 聚合统计准确（师大 3待/4空，河大 2待/2空）',
      scSD && scSD.total === 3 && scSD.unseated === 3 && scSD.available_seats === 4 &&
      scHD && scHD.total === 2 && scHD.unseated === 2 && scHD.available_seats === 2,
      JSON.stringify({ scSD, scHD }));

    // ================= 2. by_school_cols 自动排座全面验证 =================
    console.log('2. 按学校指定列自动排座 (by_school_cols)');
    // 2a. dry_run: true + only_paid: true + fallback_public: false
    const dryRes = await adm.call('POST', '/api/classroom/auto-seat', {
      classroom_id: crEast,
      mode: 'by_school_cols',
      only_paid: true,
      fallback_public: false,
      dry_run: true,
    });
    const layAfterDry = (await adm.call('GET', `/api/classroom/layout?classroom_id=${crEast}`)).j;
    ok('by_school_cols dry_run 零写库、跳过未缴并精准返回 by_school / unmatched_by_school',
      dryRes.status === 200 && dryRes.j.dry_run === true &&
      dryRes.j.count === 4 && dryRes.j.skipped_unpaid === 1 &&
      dryRes.j.by_school.find(b => b.school === '师大').assigned_count === 3 &&
      dryRes.j.by_school.find(b => b.school === '河大').assigned_count === 1 &&
      dryRes.j.unmatched_by_school.some(u => u.school === '北师' && u.count === 3) &&
      layAfterDry.seats.every(x => !x.occupant),
      JSON.stringify(dryRes.j));

    // 2b. 真实排座：fallback_public: true + only_paid: true + front_to_back
    // 预期：
    // 师大 (cols 1,2，可用 (1,2),(2,1),(3,1),(3,2)，跳过 (1,1)wall 与 (2,2)broken)：
    //   front_to_back → sd1→(1,2), sd2→(2,1), sd3→(3,1)（留 (3,2) 空）
    // 河大 (col 3，可用 (1,3),(2,3))：
    //   only_paid 跳过 hdUnpaid → hd1→(1,3)（留 (2,3) 空）
    // 北师 (未指定列，fallback_public=true 只能用公共列 col 4：(1,4),(2,4)，绝不能侵占 (3,2)/(2,3)！)：
    //   other1→(1,4), other2→(2,4), other3 留未排！
    const realRes = await adm.call('POST', '/api/classroom/auto-seat', {
      classroom_id: crEast,
      mode: 'by_school_cols',
      only_paid: true,
      fallback_public: true,
      seat_order: 'front_to_back',
      dry_run: false,
    });
    const layAfterReal = (await adm.call('GET', `/api/classroom/layout?classroom_id=${crEast}`)).j;
    const seatOf = (sid) => layAfterReal.seats.find(x => x.occupant && x.occupant.student_id === sid);
    ok('by_school_cols 严格按报名先后跳过坏座/墙体，且 fallback_public 绝不侵占他校专属列空座',
      realRes.status === 200 && realRes.j.count === 6 && realRes.j.skipped_unpaid === 1 &&
      seatOf(sd1).r === 1 && seatOf(sd1).c === 2 &&
      seatOf(sd2).r === 2 && seatOf(sd2).c === 1 &&
      seatOf(sd3).r === 3 && seatOf(sd3).c === 1 &&
      seatOf(hd1).r === 1 && seatOf(hd1).c === 3 &&
      !seatOf(hdUnpaid) &&
      seatOf(other1).r === 1 && seatOf(other1).c === 4 &&
      seatOf(other2).r === 2 && seatOf(other2).c === 4 &&
      !seatOf(other3) &&
      !layAfterReal.seats.find(x => x.r === 3 && x.c === 2).occupant &&
      !layAfterReal.seats.find(x => x.r === 2 && x.c === 3).occupant,
      JSON.stringify({ res: realRes.j, seats: layAfterReal.seats.filter(x => x.occupant).map(x => `${x.occupant.name}@${x.r},${x.c}`) }));

    // 占位改态（坏座/墙体）均拦截 400
    const blkBroken = await adm.call('POST', '/api/classroom/seats/batch-update', {
      classroom_id: crEast, updates: [{ r: 1, c: 2, status: 'broken' }],
    });
    const blkWall = await adm.call('POST', '/api/classroom/seats/batch-update', {
      classroom_id: crEast, updates: [{ r: 1, c: 2, status: 'wall' }],
    });
    ok('已占座位置改坏座/墙体均拦截 400', blkBroken.status === 400 && blkWall.status === 400, JSON.stringify([blkBroken.status, blkWall.status]));

    // 2c. 验证 col_front_to_back（先退回全部师大座位，再用逐列从前到后排）
    for (const sid of [sd1, sd2, sd3]) {
      await adm.call('POST', '/api/seat/unassign', { student_id: sid });
    }
    const colOrderRes = await adm.call('POST', '/api/classroom/auto-seat', {
      classroom_id: crEast,
      mode: 'by_school_cols',
      school: '师大',
      seat_order: 'col_front_to_back',
      dry_run: false,
    });
    const layCol = (await adm.call('GET', `/api/classroom/layout?classroom_id=${crEast}`)).j;
    const seatOfC = (sid) => layCol.seats.find(x => x.occupant && x.occupant.student_id === sid);
    // 师大 cols:[1,2]，col_front_to_back 顺序：(2,1) → (3,1) → (1,2) → (3,2)
    ok('seat_order=col_front_to_back 逐列从前到后排座（先填满第1列再排第2列）',
      colOrderRes.status === 200 &&
      seatOfC(sd1).r === 2 && seatOfC(sd1).c === 1 &&
      seatOfC(sd2).r === 3 && seatOfC(sd2).c === 1 &&
      seatOfC(sd3).r === 1 && seatOfC(sd3).c === 2,
      JSON.stringify([seatOfC(sd1), seatOfC(sd2), seatOfC(sd3)]));

    // 2d. 跨校区权限隔离（东校区账号给西校区教室排座 403）
    const crossAuto = await uEast.call('POST', '/api/classroom/auto-seat', {
      classroom_id: crWest, mode: 'by_school_cols', dry_run: true,
    });
    ok('东校区账号给西校区教室执行 auto-seat 返回 403', crossAuto.status === 403, crossAuto.status);

    // ================= 3. 前端静态检查与审计锚点 =================
    console.log('3. 前端静态检查与审计锚点');
    const crJs = fs.readFileSync(path.join(ROOT, 'public/js/pages/classrooms.js'), 'utf8');
    const ckJs = fs.readFileSync(path.join(ROOT, 'public/js/pages/checkin.js'), 'utf8');
    const prJs = fs.readFileSync(path.join(ROOT, 'public/js/print.js'), 'utf8');
    ok('classrooms.js / checkin.js / print.js 零 .innerHTML、无残留「影院」文案且 checkin 审计锚点完整',
      ![crJs, ckJs, prJs].some(t => /\.innerHTML\b/.test(t)) &&
      !/影院/.test(crJs) && !/影院/.test(ckJs) &&
      ckJs.includes('state.cleanup = stopCam;') && ckJs.includes('photoB64 = null;'),
      'check static assertions');
    ok('测试期间服务无 unhandledRejection', !proc.getStderr().includes('unhandledRejection'), proc.getStderr().slice(0, 200));

    console.log('\n========================================');
    console.log(`V4-SCHOOL-SEATING-REGRESSION: ${passed} passed, ${failed} failed`);
    if (fails.length) { console.log('失败清单:'); fails.forEach(f => console.log(' -', f)); }
    process.exitCode = failed ? 1 : 0;
  } finally {
    await stopServer(proc.srv);
    try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch {}
  }
})().catch((e) => {
  console.error('V4-SCHOOL-SEATING CRASH:', e);
  process.exit(2);
});
