'use strict';
// 路由组一：认证 / 概览 / 员工 / 岗位 / 学生 / 导入 / 报到 / 缴费 / 照片
const {
  ApiError,
  now,
  today,
  fmtDT,
  inScope,
  scopeSql,
  assertStudentInScope,
  getStudentScoped,
  REQ_FEE_COUNT,
  reqFeePaidSql,
  feeAllPaid,
  sanitizeScope,
  parseMoney,
  intId,
  multiWordCond,
  shDayRangeUtc,
  safeSort,
  getSettings,
  syncLeaveStatuses,
} = require('./util');
const { checkIdcard, maskIdcard, publicStudent, REQUIRED_FEE_ITEMS, FEE_ITEMS } = require('./perm');
const { parseSpreadsheet, makeXlsx } = require('./xlsxmini');

function detectImageMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return 'image/png';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}

module.exports = (D) => {
  const { q, audit } = D;

  /* 注册限流：每 IP 每小时最多 30 次尝试 */
  const regFails = new Map();
  const regHit = (ip) => {
    const t = Date.now();
    let f = regFails.get(ip);
    if (f && f.until > t && f.n >= 30) return false;
    if (!f || f.until <= t) { f = { n: 0, until: t + 3600e3 }; regFails.set(ip, f); }
    f.n += 1;
    if (regFails.size > 500) {
      for (const [k, v] of regFails) if (v.until <= t) regFails.delete(k);
    }
    return true;
  };

  function userInfo(id) {
    const u = q.one(
      `SELECT u.*, p.name AS position_name, p.perms AS perms_json, p.scope AS scope_json, p.system AS pos_system
       FROM users u LEFT JOIN positions p ON p.id=u.position_id WHERE u.id=?`,
      id
    );
    if (!u) return null;
    const perms = u.status === 'active' && u.perms_json ? JSON.parse(u.perms_json) : [];
    const scope = u.scope_json ? JSON.parse(u.scope_json) : { type: 'all' };
    return {
      id: u.id,
      username: u.username,
      name: u.name,
      status: u.status,
      position: u.position_name || '',
      system: !!u.pos_system,
      perms,
      scope,
      must_change: !!u.must_change,
    };
  }

  function getUserByLogin(username) {
    return q.one('SELECT * FROM users WHERE username=?', String(username || '').toLowerCase().trim());
  }

  function isSystemUser(u) {
    if (!u) return false;
    if (u.username === 'admin') return true;
    if (!u.position_id) return false;
    const p = q.one('SELECT system FROM positions WHERE id=?', u.position_id);
    return !!(p && p.system);
  }

  function userDisplay(username) {
    if (!username) return '';
    const u = q.one('SELECT name FROM users WHERE username=?', username);
    return (u && u.name) || username;
  }

  function enrichStudent(s) {
    if (!s) return null;
    const out = publicStudent(s);
    out.created_by_name = userDisplay(s.created_by);
    out.checkin_by_name = s.checkin_at ? userDisplay(s.checkin_by || s.created_by) : '';
    return out;
  }

  function lookupCampusByClass(className) {
    if (!className) return '';
    const r = q.one(
      `SELECT cp.name AS campus_name FROM classes cl
       JOIN campuses cp ON cp.id = cl.campus_id
       WHERE cl.name = ?`,
      className
    );
    return (r && r.campus_name) || '';
  }

  return [
    // ---- 健康检查与认证 ----
    { m: 'GET', p: '/api/health', h: () => {
      const dbOk = D.ping();
      return { ok: dbOk, db: dbOk ? 'ok' : 'error', version: D.version, uptime: Math.round(process.uptime()), time: now() };
    }},

    { m: 'POST', p: '/api/login', h: async (c) => {
      const un = String(c.body.username || '').trim();
      const pw = String(c.body.password ?? '');
      const lock = D.auth.loginBlocked(un, c.ip);
      if (lock) throw new ApiError(429, `失败次数过多，${lock} 秒后再试`);
      const u = getUserByLogin(un);
      if (!u) {
        await D.auth.equalizeTiming();
        D.auth.loginFail(un, c.ip);
        audit(un.slice(0, 40), '登录失败', '', '账号不存在 ip=' + c.ip);
        throw new ApiError(401, '账号或密码不对');
      }
      if (!(await D.auth.verifyPassword(pw, u.pass))) {
        D.auth.loginFail(un, c.ip);
        audit(un.slice(0, 40), '登录失败', '', '密码错误 ip=' + c.ip);
        throw new ApiError(401, '账号或密码不对');
      }
      if (u.status !== 'active') throw new ApiError(403, u.status === 'pending' ? '账号待校长激活' : '账号已停用');
      D.auth.loginOk(un, c.ip);
      if (c.sid) D.auth.dropSession(c.sid);
      const sid = D.auth.createSession(u.id);
      c.setCookie(sid);
      audit(u.username, '登录', u.username, '');
      return { user: userInfo(u.id) };
    }},

    { m: 'POST', p: '/api/logout', h: (c) => {
      if (c.sid) D.auth.dropSession(c.sid);
      c.clearCookie();
      return { ok: true };
    }},

    { m: 'GET', p: '/api/me', h: (c) => ({ user: c.user ? userInfo(c.user.id) : null, version: D.version, settings: getSettings(q) }) },

    { m: 'POST', p: '/api/my/password', auth: true, h: async (c) => {
      const u = q.one('SELECT * FROM users WHERE id=?', c.user.id);
      if (!u) throw new ApiError(401, '请先登录');
      const oldPw = String(c.body.old ?? '');
      const newPw = String(c.body.new ?? '');
      if (!(await D.auth.verifyPassword(oldPw, u.pass))) throw new ApiError(400, '原密码不对');
      if (newPw.length < 8) throw new ApiError(400, '新密码至少 8 位');
      if (newPw.length > D.auth.MAX_PW_LEN) throw new ApiError(400, `新密码不能超过 ${D.auth.MAX_PW_LEN} 位`);
      const hashed = await D.auth.hashPassword(newPw);
      q.run('UPDATE users SET pass=?, must_change=0 WHERE id=?', hashed, u.id);
      // 轮换当前会话并撤销该账号其他全部会话
      const newSid = D.auth.createSession(u.id);
      D.auth.dropUserSessions(u.id, newSid);
      c.setCookie(newSid);
      audit(u.username, '改密码', u.username, '');
      return { ok: true };
    }},

    { m: 'POST', p: '/api/register', h: async (c) => {
      if (!regHit(c.ip)) throw new ApiError(429, '注册过于频繁，请 1 小时后再试');
      const un = String(c.body.username || '').toLowerCase().trim();
      if (!/^[a-z0-9_]{3,20}$/.test(un)) throw new ApiError(400, '账号限小写字母/数字/下划线，3-20 位');
      const name = String(c.body.name || '').trim();
      if (!name || name.length > 50) throw new ApiError(400, '必须填写真实姓名（1-50 字）');
      const pw = String(c.body.password ?? '');
      if (pw.length < 8) throw new ApiError(400, '密码至少 8 位');
      if (pw.length > D.auth.MAX_PW_LEN) throw new ApiError(400, `密码不能超过 ${D.auth.MAX_PW_LEN} 位`);
      if (getUserByLogin(un)) throw new ApiError(409, '账号已存在');
      const hashed = await D.auth.hashPassword(pw);
      try {
        q.run('INSERT INTO users(username,name,pass,status,created_at) VALUES(?,?,?,?,?)', un, name, hashed, 'pending', now());
      } catch (e) {
        if (/UNIQUE/i.test(String(e.message))) throw new ApiError(409, '账号已存在');
        throw e;
      }
      audit(un, '自助注册', un, name);
      c.emit('users');
      return { ok: true, msg: '已提交，等待校长激活并分配岗位' };
    }},

    // ---- 概览（按登录者实际权限与数据范围返回，不越权、不出现 undefined） ----
    { m: 'GET', p: '/api/dash', auth: true, h: (c) => {
      syncLeaveStatuses(q);
      const d = today();
      const out = { date: d, byStatus: null, fees: null, attendance: null, dorms: null, pendingUsers: null, queues: {}, recent: [] };
      const sc = scopeSql(c.user, 'class_name');
      const where = sc.clause ? 'WHERE ' + sc.clause : '';
      const scS = scopeSql(c.user, 's.class_name');
      const andS = scS.clause ? 'AND ' + scS.clause : '';
      if (c.user.perms.includes('student.view') || c.user.perms.includes('report.view')) {
        out.byStatus = q.all(`SELECT status, COUNT(*) AS n FROM students ${where} GROUP BY status`, ...sc.args);
        const rng = shDayRangeUtc(d);
        out.queues.todayCheckins = rng
          ? q.one(`SELECT COUNT(*) AS n FROM students s WHERE s.checkin_at >= ? AND s.checkin_at < ? ${andS}`, rng.start, rng.end, ...scS.args).n
          : 0;
        out.queues.unpaidCheckin = q.one(
          `SELECT COUNT(*) AS n FROM students s WHERE s.status='报到中' ${andS}
           AND ${reqFeePaidSql('s.id')} < ${REQ_FEE_COUNT}`,
          ...scS.args
        ).n;
        out.queues.readyForDorm = q.one(
          `SELECT COUNT(*) AS n FROM students s WHERE s.status='报到中' ${andS}
           AND NOT EXISTS (SELECT 1 FROM dorm_assign da WHERE da.student_id=s.id AND da.active=1)
           AND ${reqFeePaidSql('s.id')} = ${REQ_FEE_COUNT}`,
          ...scS.args
        ).n;
      }
      if (c.user.perms.includes('leave.record') || c.user.perms.includes('leave.close') || c.user.perms.includes('report.view')) {
        out.queues.overdueLeaves = q.one(
          `SELECT COUNT(*) AS n FROM leaves l JOIN students s ON s.id=l.student_id
           WHERE l.status='open' AND l.to_d < ? ${andS}`,
          d, ...scS.args
        ).n;
      }
      if (c.user.perms.includes('depart.process') || c.user.perms.includes('report.view')) {
        out.queues.departing = q.one(`SELECT COUNT(*) AS n FROM students s WHERE s.status='离校办理中' ${andS}`, ...scS.args).n;
      }
      if (c.user.perms.includes('audit.view')) {
        out.recent = q.all(
          `SELECT a.id, a.at, a.user, COALESCE(NULLIF(u.name,''), a.user, '') AS user_name, a.action, a.target, a.detail
           FROM audit a LEFT JOIN users u ON u.username=a.user
           WHERE a.action NOT IN ('登录') ORDER BY a.id DESC LIMIT 8`
        );
      } else {
        out.recent = q.all(
          `SELECT a.id, a.at, a.user, ? AS user_name, a.action, a.target, a.detail
           FROM audit a WHERE a.user=? AND a.action NOT IN ('登录') ORDER BY a.id DESC LIMIT 8`,
          c.user.name || c.user.username, c.user.username
        );
      }
      if (c.user.perms.includes('report.view')) {
        const scJoin = scopeSql(c.user, 's.class_name');
        const rows = q.all(
          `SELECT fs.item, COUNT(*) AS n, SUM(fs.paid) AS paid_n,
                  SUM(CASE WHEN fs.paid=1 THEN fs.amount ELSE 0 END) AS paid_sum
           FROM fee_state fs JOIN students s ON s.id=fs.student_id
           ${scJoin.clause ? 'WHERE ' + scJoin.clause : ''}
           GROUP BY fs.item`,
          ...scJoin.args
        );
        out.fees = FEE_ITEMS.map(it => {
          const r = rows.find(x => x.item === it) || {};
          return { item: it, n: r.n || 0, paid_n: r.paid_n || 0, paid_sum: Math.round((r.paid_sum || 0) * 100) / 100 };
        });
      }
      if (c.user.perms.includes('att.view') || c.user.perms.includes('report.view')) {
        const students = q.all(
          `SELECT id, name, sex, class_name, status FROM students
           WHERE status IN ('在训','请假中','报到中') ${sc.clause ? 'AND ' + sc.clause : ''}`,
          ...sc.args
        );
        const taps = new Set(q.all('SELECT student_id FROM attendance WHERE date=?', d).map(t => t.student_id));
        const leaves = new Set(q.all(`SELECT student_id FROM leaves WHERE status='open' AND ? BETWEEN from_d AND to_d`, d).map(l => l.student_id));
        const missing = students.filter(s => !taps.has(s.id) && !leaves.has(s.id));
        out.attendance = {
          date: d,
          total: students.length,
          present: students.filter(s => taps.has(s.id)).length,
          leave: students.filter(s => leaves.has(s.id)).length,
          missing: missing.slice(0, 30),
          missingTotal: missing.length,
        };
      }
      if (c.user.perms.includes('dorm.assign') || c.user.perms.includes('report.view')) {
        const usedMap = new Map(q.all('SELECT dorm_id, COUNT(*) AS n FROM dorm_assign WHERE active=1 GROUP BY dorm_id').map(x => [x.dorm_id, x.n]));
        const dorms = q.all('SELECT id, sex, beds, bad FROM dorms');
        let total = 0, used = 0, freeM = 0, freeF = 0;
        for (const rm of dorms) {
          const u2 = usedMap.get(rm.id) || 0;
          total += rm.beds;
          used += u2;
          if (!rm.bad) {
            if (rm.sex === '男') freeM += Math.max(0, rm.beds - u2);
            else freeF += Math.max(0, rm.beds - u2);
          }
        }
        out.dorms = { rooms: dorms.length, total, used, freeM, freeF };
      }
      if (c.user.perms.includes('admin.users')) {
        out.pendingUsers = q.one(`SELECT COUNT(*) AS n FROM users WHERE status='pending'`).n;
        out.queues.pendingUsers = out.pendingUsers;
      }
      return out;
    }},

    // ---- 员工管理 ----
    { m: 'GET', p: '/api/users', perm: 'admin.users', h: () => ({
      users: q.all(
        `SELECT u.id, u.username, u.name, u.status, u.created_at, p.name AS position, COALESCE(p.system, 0) AS system
         FROM users u LEFT JOIN positions p ON p.id=u.position_id ORDER BY u.id`
      ),
      positions: q.all('SELECT id, name, system FROM positions ORDER BY id'),
    })},

    { m: 'POST', p: '/api/users/set', perm: 'admin.users', audit: '员工设置', h: (c) => {
      const uid = intId(c.body.id);
      if (!uid) throw new ApiError(404, '找不到员工');
      const u = q.one('SELECT * FROM users WHERE id=?', uid);
      if (!u) throw new ApiError(404, '找不到员工');
      const a = c.body.action;
      if (isSystemUser(u)) {
        if (a === 'disable') throw new ApiError(400, '不能停用校长账号');
        throw new ApiError(403, '校长系统账号受保护，不能修改岗位或状态');
      }
      const checkPos = () => {
        const pid = intId(c.body.position_id);
        if (!pid) throw new ApiError(400, '缺岗位');
        const p = q.one('SELECT * FROM positions WHERE id=?', pid);
        if (!p) throw new ApiError(404, '找不到岗位');
        if (p.system) throw new ApiError(400, '校长是系统岗位，不能分配');
        return pid;
      };
      if (a === 'activate') {
        if (!c.body.position_id) throw new ApiError(400, '激活时必须分配岗位');
        const pid = checkPos();
        q.run(`UPDATE users SET status='active', position_id=? WHERE id=?`, pid, u.id);
      } else if (a === 'disable') {
        q.run(`UPDATE users SET status='disabled' WHERE id=?`, u.id);
        D.auth.dropUserSessions(u.id);
      } else if (a === 'enable') {
        if (u.status !== 'disabled') throw new ApiError(400, '只能启用已停用的账号；待激活账号请先分配岗位并激活');
        if (!u.position_id) throw new ApiError(400, '该账号尚未分配岗位，请先使用「激活」分配岗位');
        q.run(`UPDATE users SET status='active' WHERE id=?`, u.id);
      } else if (a === 'setpos') {
        const pid = checkPos();
        q.run('UPDATE users SET position_id=? WHERE id=?', pid, u.id);
      } else {
        throw new ApiError(400, '未知操作');
      }
      c.emit('users');
      return { ok: true };
    }},

    { m: 'POST', p: '/api/users/rename', auth: true, audit: '员工改名', h: (c) => {
      const name = String(c.body.name || '').trim();
      if (!name || name.length > 50) throw new ApiError(400, '姓名必填（1-50 字）');
      const uid = c.body.id !== undefined && c.body.id !== '' ? intId(c.body.id) : c.user.id;
      if (!uid) throw new ApiError(404, '找不到员工');
      const u = q.one('SELECT * FROM users WHERE id=?', uid);
      if (!u) throw new ApiError(404, '找不到员工');
      const isSelf = u.id === c.user.id;
      if (isSystemUser(u) && !c.user._system) throw new ApiError(403, '仅校长本人可修改系统账号显示名');
      if (!isSelf && !c.user.perms.includes('admin.users') && !c.user._system) {
        throw new ApiError(403, '缺少「admin.users」权限');
      }
      q.run('UPDATE users SET name=? WHERE id=?', name, u.id);
      c.emit('users');
      return { ok: true, id: u.id, name };
    }},

    { m: 'POST', p: '/api/users/reset-pass', perm: 'admin.users', audit: '重置密码', h: async (c) => {
      const uid = intId(c.body.id);
      if (!uid) throw new ApiError(404, '找不到员工');
      const u = q.one('SELECT * FROM users WHERE id=?', uid);
      if (!u) throw new ApiError(404, '找不到员工');
      if (isSystemUser(u)) {
        throw new ApiError(403, '校长账号受保护，请通过「改密码」或在服务器本机运行 deploy/reset-admin.js 重置');
      }
      const pw = D.auth.strongPassword();
      const hashed = await D.auth.hashPassword(pw);
      q.run('UPDATE users SET pass=?, must_change=1 WHERE id=?', hashed, u.id);
      D.auth.dropUserSessions(u.id);
      return { ok: true, password: pw };
    }},

    { m: 'POST', p: '/api/users/add', perm: 'admin.users', audit: '新增员工', h: async (c) => {
      const name = String(c.body.name || '').trim();
      const phone = String(c.body.phone || '').trim();
      if (!name || name.length > 50) throw new ApiError(400, '姓名必填（1-50 字）');
      if (!/^1\d{10}$/.test(phone)) throw new ApiError(400, '手机号格式不对（11 位数字）');
      if (getUserByLogin(phone)) throw new ApiError(409, '该手机号已是账号');
      let position_id = null;
      let status = 'pending';
      if (c.body.position_id !== undefined && c.body.position_id !== '' && c.body.position_id !== null) {
        const pid = intId(c.body.position_id);
        const p = pid ? q.one('SELECT * FROM positions WHERE id=?', pid) : null;
        if (!p) throw new ApiError(404, '找不到岗位');
        if (p.system) throw new ApiError(400, '不能把人加成校长岗位');
        position_id = p.id;
        status = 'active';
      }
      const initpass = phone.slice(-6);
      const hashed = await D.auth.hashPassword(initpass);
      try {
        q.run(
          'INSERT INTO users(username,name,pass,status,position_id,must_change,created_at) VALUES(?,?,?,?,?,?,?)',
          phone, name, hashed, status, position_id, 1, now()
        );
      } catch (e) {
        if (/UNIQUE/i.test(String(e.message))) throw new ApiError(409, '该手机号已是账号');
        throw e;
      }
      c.emit('users');
      return {
        ok: true,
        username: phone,
        initpass,
        msg: status === 'active' ? '已创建并激活' : '已创建（待激活：去员工列表分配岗位）',
      };
    }},

    { m: 'GET', p: '/api/users/template', perm: 'admin.users', raw: () => ({
      text: makeXlsx([['姓名', '手机号', '岗位'], ['李前台', '13800000001', '前台'], ['王宿管', '13900000002', '宿管']], '员工'),
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      download: '员工导入模板.xlsx',
    })},

    { m: 'POST', p: '/api/users/import/preview', perm: 'admin.users', h: (c) => {
      const rows = parseSpreadsheet(c.body.filename, c.body.b64);
      if (!rows.length) throw new ApiError(400, '文件是空的');
      const headers = rows[0].map(x => String(x ?? '').trim());
      const find = (names) => headers.findIndex(h => names.includes(h));
      return {
        headers,
        sampleRows: rows.slice(1, 11).map(r => headers.map((_, i) => String((r && r[i]) ?? ''))),
        totalRows: Math.max(0, rows.length - 1),
        autoMap: {
          name: find(['姓名', '名字', '员工姓名']),
          phone: find(['手机号', '手机', '电话', '账号']),
          position: find(['岗位', '职位', '岗位名']),
        },
      };
    }},

    { m: 'POST', p: '/api/users/import', perm: 'admin.users', audit: '批量导入员工', h: async (c) => {
      const rows = parseSpreadsheet(c.body.filename, c.body.b64);
      if (!rows.length) throw new ApiError(400, '文件是空的');
      if (rows.length > 501) throw new ApiError(400, '单次最多导入 500 名员工');
      const header = rows[0].map(x => String(x).trim());
      const m = c.body.map && typeof c.body.map === 'object' ? c.body.map : null;
      const pickCol = (k, names) => {
        if (m && m[k] !== undefined && m[k] !== '' && m[k] !== null) {
          const n = Number(m[k]);
          return Number.isInteger(n) && n >= -1 && n < 500 ? n : -1;
        }
        return header.findIndex(h => names.includes(h));
      };
      const iName = pickCol('name', ['姓名', '名字', '员工姓名']);
      const iPhone = pickCol('phone', ['手机号', '手机', '电话', '账号']);
      const iPos = pickCol('position', ['岗位', '职位', '岗位名']);
      if (iName < 0 || iPhone < 0) throw new ApiError(400, '表头必须包含「姓名」和「手机号」列（可选「岗位」列）');

      const posCache = new Map();
      const posByName = (nm) => {
        nm = String(nm || '').trim();
        if (!nm) return null;
        if (!posCache.has(nm)) posCache.set(nm, q.one('SELECT * FROM positions WHERE name=? AND system=0', nm) || null);
        return posCache.get(nm);
      };

      const errors = [];
      const warnings = [];
      const staged = [];
      const seen = new Set();
      for (let r = 1; r < rows.length; r++) {
        const rowNo = r + 1;
        const name = String(rows[r][iName] ?? '').trim();
        const phone = String(rows[r][iPhone] ?? '').trim();
        if (!name && !phone) continue;
        if (!name) { errors.push({ row: rowNo, msg: '缺姓名' }); continue; }
        if (!/^1\d{10}$/.test(phone)) { errors.push({ row: rowNo, msg: `手机号「${phone}」格式不对` }); continue; }
        if (seen.has(phone)) { errors.push({ row: rowNo, msg: `${phone} 文件内重复，跳过` }); continue; }
        seen.add(phone);
        if (getUserByLogin(phone)) { errors.push({ row: rowNo, msg: `${phone} 已是账号，跳过` }); continue; }
        let pid = null;
        let st = 'pending';
        if (iPos >= 0) {
          const pName = String(rows[r][iPos] ?? '').trim();
          if (pName) {
            const p = posByName(pName);
            if (p) { pid = p.id; st = 'active'; }
            else warnings.push({ row: rowNo, msg: `岗位「${pName}」不存在，账号已建为待激活` });
          }
        }
        staged.push({ rowNo, name, phone, pid, st });
      }
      if (c.body.dry_run) {
        return { dry_run: true, ok: staged.length, activated: staged.filter(x => x.st === 'active').length, errors, warnings, total: rows.length - 1 };
      }

      // 在事务外异步计算 scrypt 哈希，避免阻塞事件循环或产生跨 await 事务
      const hashedList = await Promise.all(staged.map(x => D.auth.hashPassword(x.phone.slice(-6))));
      const t = now();
      let okN = 0;
      let activated = 0;
      D.tx(() => {
        for (let i = 0; i < staged.length; i++) {
          const x = staged[i];
          if (getUserByLogin(x.phone)) {
            errors.push({ row: x.rowNo, msg: `${x.phone} 已是账号，跳过` });
            continue;
          }
          q.run(
            'INSERT INTO users(username,name,pass,status,position_id,must_change,created_at) VALUES(?,?,?,?,?,?,?)',
            x.phone, x.name, hashedList[i], x.st, x.pid, 1, t
          );
          okN += 1;
          if (x.st === 'active') activated += 1;
        }
      });
      if (okN > 0) c.emit('users');
      return { ok: okN, activated, errors, warnings, total: rows.length - 1, msg: '初始密码=手机号后6位，首次登录强制改密' };
    }},

    // ---- 岗位 ----
    { m: 'GET', p: '/api/positions', perm: 'admin.positions', h: () => ({
      positions: q.all('SELECT * FROM positions ORDER BY id').map(p => ({ ...p, perms: JSON.parse(p.perms), scope: JSON.parse(p.scope) })),
      allPerms: D.allPerms,
      permList: D.permList || [],
      groups: D.groups,
    })},

    { m: 'POST', p: '/api/positions/save', perm: 'admin.positions', audit: '岗位保存', h: (c) => {
      const name = String(c.body.name || '').trim();
      if (!name || name.length > 40) throw new ApiError(400, '岗位名必填（1-40 字）');
      if (!Array.isArray(c.body.perms)) throw new ApiError(400, '权限列表必须是数组');
      const perms = [...new Set(c.body.perms.filter(k => D.allPerms.includes(k)))];
      const scope = sanitizeScope(c.body.scope);
      // 非系统岗位不可授出超出自身范围的权限
      if (!c.user._system && perms.some(k => !c.user.perms.includes(k))) {
        throw new ApiError(403, '不能授予超出自身拥有的权限');
      }
      if (c.body.id !== undefined && c.body.id !== null && c.body.id !== '') {
        const pid = intId(c.body.id);
        const old = pid ? q.one('SELECT * FROM positions WHERE id=?', pid) : null;
        if (!old) throw new ApiError(404, '找不到岗位');
        if (old.system) throw new ApiError(400, '系统岗位（校长）不可修改');
        try {
          q.run('UPDATE positions SET name=?, perms=?, scope=? WHERE id=?', name, JSON.stringify(perms), JSON.stringify(scope), old.id);
        } catch (e) {
          if (/UNIQUE/i.test(String(e.message))) throw new ApiError(409, '岗位名已存在');
          throw e;
        }
        c.emit('users');
        return { ok: true };
      }
      try {
        q.run('INSERT INTO positions(name,perms,scope) VALUES(?,?,?)', name, JSON.stringify(perms), JSON.stringify(scope));
      } catch (e) {
        if (/UNIQUE/i.test(String(e.message))) throw new ApiError(409, '岗位名已存在');
        throw e;
      }
      c.emit('users');
      return { ok: true };
    }},

    { m: 'POST', p: '/api/positions/delete', perm: 'admin.positions', audit: '岗位删除', h: (c) => {
      const pid = intId(c.body.id);
      const old = pid ? q.one('SELECT * FROM positions WHERE id=?', pid) : null;
      if (!old) throw new ApiError(404, '找不到岗位');
      if (old.system) throw new ApiError(400, '系统岗位不可删除');
      const used = q.one('SELECT COUNT(*) AS n FROM users WHERE position_id=?', old.id).n;
      if (used) throw new ApiError(400, `仍有 ${used} 名员工在该岗位上，先移走再删`);
      q.run('DELETE FROM positions WHERE id=?', old.id);
      c.emit('users');
      return { ok: true };
    }},

    // ---- 学生 ----
    { m: 'GET', p: '/api/students', perm: 'student.view', h: (c) => {
      syncLeaveStatuses(q);
      const cond = [];
      const args = [];
      if (c.query.status) { cond.push('s.status=?'); args.push(c.query.status); }
      if (c.query.sex === '男' || c.query.sex === '女') { cond.push('s.sex=?'); args.push(c.query.sex); }
      if (c.query.campus === '__none__') {
        cond.push("(s.campus='' OR s.campus IS NULL)");
      } else if (c.query.campus) {
        cond.push('s.campus=?');
        args.push(c.query.campus);
      }
      if (c.query.class_name === '__none__') {
        cond.push("(s.class_name='' OR s.class_name IS NULL)");
      } else if (c.query.class_name) {
        cond.push('s.class_name=?');
        args.push(c.query.class_name);
      }
      if (c.query.dorm === 'yes') cond.push('d.id IS NOT NULL');
      else if (c.query.dorm === 'no') cond.push('d.id IS NULL');
      const reqPaidExpr = reqFeePaidSql('s.id');
      if (c.query.fee === 'ok') cond.push(`${reqPaidExpr} = ${REQ_FEE_COUNT}`);
      else if (c.query.fee === 'unpaid') cond.push(`${reqPaidExpr} < ${REQ_FEE_COUNT}`);
      if (c.query.today === '1') {
        const rng = shDayRangeUtc(today());
        if (rng) { cond.push('s.checkin_at >= ? AND s.checkin_at < ?'); args.push(rng.start, rng.end); }
      }
      if (c.query.q) {
        const mw = multiWordCond(c.query.q, [
          's.name', 's.idcard', 's.phone', 's.campus', 's.class_name',
          "COALESCE(uck.name,'')", "COALESCE(uc.name,'')",
          "COALESCE(d.building,'')", "COALESCE(d.room,'')",
          "COALESCE(d.building || ' ' || d.room,'')", "COALESCE(d.building || d.room,'')",
        ]);
        if (mw.clause) { cond.push(mw.clause); args.push(...mw.args); }
      }
      const sc = scopeSql(c.user, 's.class_name');
      if (sc.clause) { cond.push(sc.clause); args.push(...sc.args); }
      const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
      const wantExport = c.query.format === 'csv' || c.query.format === 'xlsx';
      const limit = wantExport ? 10000 : Math.max(1, Math.min(2000, Math.trunc(Number(c.query.limit)) || 2000));
      const offset = wantExport ? 0 : Math.max(0, Math.trunc(Number(c.query.offset)) || 0);
      const orderBy = safeSort(c.query.sort, {
        checkin: "CASE WHEN s.checkin_at IS NOT NULL AND s.checkin_at != '' THEN 0 ELSE 1 END, s.checkin_at DESC, s.id DESC",
        checkin_desc: "CASE WHEN s.checkin_at IS NOT NULL AND s.checkin_at != '' THEN 0 ELSE 1 END, s.checkin_at DESC, s.id DESC",
        checkin_asc: "CASE WHEN s.checkin_at IS NOT NULL AND s.checkin_at != '' THEN 0 ELSE 1 END, s.checkin_at ASC, s.id ASC",
        id_desc: 's.id DESC',
        id_asc: 's.id ASC',
        name_asc: 's.name ASC, s.id DESC',
        name_desc: 's.name DESC, s.id DESC',
        campus_asc: "CASE WHEN s.campus='' THEN 1 ELSE 0 END, s.campus ASC, s.class_name ASC, s.name ASC",
        class_asc: "CASE WHEN s.class_name='' THEN 1 ELSE 0 END, s.class_name ASC, s.name ASC",
        class_desc: 's.class_name DESC, s.name ASC',
        status_asc: 's.status ASC, s.id DESC',
        dorm_asc: 'CASE WHEN d.id IS NULL THEN 1 ELSE 0 END, d.building ASC, d.floor ASC, d.room ASC',
      }, 's.id DESC');
      const joins = `
         FROM students s
         LEFT JOIN users uc ON uc.username = s.created_by
         LEFT JOIN users uck ON uck.username = s.checkin_by
         LEFT JOIN dorm_assign da ON da.student_id = s.id AND da.active = 1
         LEFT JOIN dorms d ON d.id = da.dorm_id
         LEFT JOIN photos ph ON ph.student_id = s.id`;
      const total = q.one(`SELECT COUNT(*) AS n ${joins} ${where}`, ...args).n;
      const rows = q.all(
        `SELECT s.id, s.name, s.idcard, s.sex, s.phone, s.campus, s.class_name, s.status,
                s.checkin_at, s.checkin_by, s.created_by, s.created_at,
                COALESCE(NULLIF(uc.name,''), s.created_by, '') AS created_by_name,
                CASE WHEN s.checkin_at IS NOT NULL AND s.checkin_at != ''
                     THEN COALESCE(NULLIF(uck.name,''), NULLIF(s.checkin_by,''), NULLIF(uc.name,''), s.created_by, '')
                     ELSE '' END AS checkin_by_name,
                CASE WHEN d.id IS NOT NULL THEN (d.building || ' ' || d.room) ELSE '' END AS dorm_label,
                COALESCE(d.id, 0) AS dorm_id,
                CASE WHEN ph.student_id IS NOT NULL THEN 1 ELSE 0 END AS has_photo,
                COALESCE(ph.taken_at, '') AS photo_at,
                ${reqPaidExpr} AS req_paid
         ${joins}
         ${where} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
        ...args, limit, offset
      ).map(r => {
        const pub = publicStudent(r);
        pub.has_photo = !!r.has_photo;
        pub.fee_ok = Number(r.req_paid) === REQ_FEE_COUNT;
        return pub;
      });
      if (wantExport) {
        return D.sendTable(c, [
          ['姓名', '性别', '身份证号(脱敏)', '手机号', '校区', '班级', '状态', '缴费进度', '宿舍', '报到时间', '经办人'],
          ...rows.map(s => [
            s.name, s.sex, s.idcard_mask, s.phone || '', s.campus || '未分校区', s.class_name || '未分班', s.status,
            s.fee_ok ? '必缴已齐' : `${s.req_paid}/${REQ_FEE_COUNT}`, s.dorm_label || '未分配',
            fmtDT(s.checkin_at) || '未报到', s.checkin_by_name || s.created_by_name || '',
          ]),
        ], `学生名单_${today()}`, '学生名单');
      }
      const classes = q.all("SELECT DISTINCT class_name FROM students WHERE class_name != '' ORDER BY class_name")
        .map(r => r.class_name).filter(cl => inScope(c.user, cl));
      const campuses = q.all(
        `SELECT DISTINCT campus FROM students WHERE campus != '' ${sc.clause ? 'AND ' + sc.clause.replace(/s\.class_name/g, 'class_name') : ''} ORDER BY campus`,
        ...sc.args
      ).map(r => r.campus);
      return { students: rows, total, limit, offset, classes, campuses };
    }},

    { m: 'POST', p: '/api/student/add', perm: 'student.edit', h: (c) => {
      const chk = checkIdcard(c.body.idcard);
      if (!chk.ok) throw new ApiError(400, chk.why);
      const name = String(c.body.name || '').trim();
      if (!name || name.length > 50) throw new ApiError(400, '姓名必填（1-50 字）');
      const phone = String(c.body.phone || '').trim();
      if (phone && !/^1\d{10}$/.test(phone)) throw new ApiError(400, '手机号格式不对（需 11 位）');
      const campus = String(c.body.campus || '').trim().slice(0, 40);
      const klass = String(c.body.class_name || '').trim().slice(0, 40);
      if (klass && !inScope(c.user, klass)) throw new ApiError(403, `班级「${klass}」不在你的数据范围内`);
      const doCheckin = !!c.body.checkin;
      if (doCheckin && !phone) throw new ApiError(400, '直接报到需填写 11 位手机号');
      const exist = q.one('SELECT id FROM students WHERE idcard=?', chk.id);
      if (exist) throw new ApiError(409, '系统里已有该身份证号的学生');
      const t = now();
      const r = q.run(
        'INSERT INTO students(idcard,name,sex,phone,campus,class_name,status,checkin_at,checkin_by,created_at,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
        chk.id, name, chk.sex, phone, campus, klass, doCheckin ? '报到中' : '已导入',
        doCheckin ? t : null, doCheckin ? c.user.username : '', t, c.user.username
      );
      const s = q.one('SELECT * FROM students WHERE id=?', r.lastInsertRowid);
      audit(c.user.username, doCheckin ? '报到' : '新增学生', maskIdcard(chk.id), `${name} ${campus || ''} ${klass || '未分班'}`.trim());
      c.emit('students,checkin');
      return { ok: true, student: enrichStudent(s) };
    }},

    { m: 'POST', p: '/api/student/delete', perm: 'student.edit', h: (c) => {
      const s = getStudentScoped(q, c, c.body.id);
      if (s.status !== '已导入') throw new ApiError(400, `仅「已导入」且无业务流水的误录学生允许删除（当前状态：${s.status}）`);
      const tables = ['fee_state', 'fee_log', 'dorm_assign', 'supply_state', 'book_state', 'attendance', 'leaves', 'scores', 'departures'];
      for (const tb of tables) {
        if (q.one(`SELECT 1 AS x FROM ${tb} WHERE student_id=? LIMIT 1`, s.id)) {
          throw new ApiError(400, '该学生已有业务记录，不能删除');
        }
      }
      D.tx(() => {
        q.run('DELETE FROM photos WHERE student_id=?', s.id);
        q.run('DELETE FROM students WHERE id=?', s.id);
      });
      audit(c.user.username, '删除学生', maskIdcard(s.idcard), `${s.name} (id=${s.id})`);
      c.emit('students,checkin');
      return { ok: true };
    }},

    { m: 'POST', p: '/api/students/batch-class', perm: 'student.edit', h: (c) => {
      const ids = Array.isArray(c.body.ids) ? [...new Set(c.body.ids.map(intId).filter(Boolean))] : [];
      if (!ids.length) throw new ApiError(400, '请先勾选学生');
      if (ids.length > 500) throw new ApiError(400, '单次最多批量调整 500 人');
      const klass = String(c.body.class_name || '').trim().slice(0, 40);
      if (klass && !inScope(c.user, klass)) throw new ApiError(403, `不能调往范围外班级「${klass}」`);
      let updated = 0;
      D.tx(() => {
        for (const id of ids) {
          const s = getStudentScoped(q, c, id);
          if (s.class_name !== klass) {
            q.run('UPDATE students SET class_name=? WHERE id=?', klass, s.id);
            updated += 1;
          }
        }
        audit(c.user.username, '批量分班', `${ids.length}人`, `目标班级：${klass || '未分班'}（实际变更 ${updated} 人）`);
      });
      c.emit('students');
      return { ok: true, updated };
    }},

    { m: 'POST', p: '/api/students/batch-assign', perm: 'student.edit', h: (c) => {
      const ids = Array.isArray(c.body.ids) ? [...new Set(c.body.ids.map(intId).filter(Boolean))] : [];
      if (!ids.length) throw new ApiError(400, '请先勾选学生');
      if (ids.length > 500) throw new ApiError(400, '单次最多批量调整 500 人');
      const hasCampus = Object.prototype.hasOwnProperty.call(c.body, 'campus');
      const hasClass = Object.prototype.hasOwnProperty.call(c.body, 'class_name');
      if (!hasCampus && !hasClass) throw new ApiError(400, '请至少指定目标校区或目标班级');
      let campus = hasCampus ? String(c.body.campus || '').trim().slice(0, 40) : null;
      const klass = hasClass ? String(c.body.class_name || '').trim().slice(0, 40) : null;
      if (hasClass && klass && !inScope(c.user, klass)) throw new ApiError(403, `不能调往范围外班级「${klass}」`);
      const autoCampus = hasClass && klass ? lookupCampusByClass(klass) : '';
      let effectiveHasCampus = hasCampus;
      if (autoCampus && ((!hasCampus) || (c.body.auto_campus && !campus))) {
        campus = autoCampus;
        effectiveHasCampus = true;
      }
      let updated = 0;
      D.tx(() => {
        for (const id of ids) {
          const s = getStudentScoped(q, c, id);
          const nextCampus = effectiveHasCampus ? campus : (s.campus || '');
          const nextClass = hasClass ? klass : (s.class_name || '');
          if ((s.campus || '') !== nextCampus) {
            const activeDorm = q.one(
              `SELECT d.building, d.room FROM dorm_assign da JOIN dorms d ON d.id=da.dorm_id WHERE da.student_id=? AND da.active=1`,
              s.id
            );
            if (activeDorm) {
              throw new ApiError(400, `学生 ${s.name} 当前仍住在宿舍（${activeDorm.building} ${activeDorm.room}），请先办理退床后再更换校区`);
            }
          }
          if ((s.campus || '') !== nextCampus || (s.class_name || '') !== nextClass) {
            q.run('UPDATE students SET campus=?, class_name=? WHERE id=?', nextCampus, nextClass, s.id);
            updated += 1;
          }
        }
        const desc = [
          effectiveHasCampus ? `校区：${campus || '未分校区'}` : '',
          hasClass ? `班级：${klass || '未分班'}` : '',
        ].filter(Boolean).join('，');
        audit(c.user.username, '批量分校区分班', `${ids.length}人`, `${desc}（实际变更 ${updated} 人）`);
      });
      c.emit('students');
      return { ok: true, updated };
    }},

    { m: 'GET', p: '/api/students/template', perm: 'student.import', raw: () => ({
      text: makeXlsx([['姓名', '身份证号', '手机号', '校区', '班级'], ['张三', '110101199003077774', '13800000000', '石家庄总校', '临床一班']], '学生'),
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      download: '学生导入模板.xlsx',
    })},

    { m: 'POST', p: '/api/students/import/preview', perm: 'student.import', h: (c) => {
      const rows = parseSpreadsheet(c.body.filename, c.body.b64);
      if (!rows.length) throw new ApiError(400, '文件是空的');
      const headers = rows[0].map(x => String(x ?? '').trim());
      const find = (names) => headers.findIndex(h => names.includes(h));
      return {
        headers,
        sampleRows: rows.slice(1, 11).map(r => headers.map((_, i) => String((r && r[i]) ?? ''))),
        totalRows: Math.max(0, rows.length - 1),
        autoMap: {
          name: find(['姓名', '名字', '学生姓名']),
          idcard: find(['身份证号', '身份证', '证件号', '身份证号码']),
          phone: find(['手机号', '电话', '联系电话', '手机']),
          campus: find(['校区', '分校', '教学点', '营区']),
          class_name: find(['班级', '班型', '专业班级']),
        },
      };
    }},

    { m: 'POST', p: '/api/students/import', perm: 'student.import', audit: '导入学生', h: (c) => {
      const rows = parseSpreadsheet(c.body.filename, c.body.b64);
      if (!rows.length) throw new ApiError(400, '文件是空的');
      const header = rows[0].map(x => String(x).trim());
      const mp = c.body.map && typeof c.body.map === 'object' ? c.body.map : null;
      const col = (k, names) => {
        if (mp && mp[k] !== undefined && mp[k] !== '' && mp[k] !== null) {
          const n = Number(mp[k]);
          return Number.isInteger(n) && n >= -1 && n < 500 ? n : -1;
        }
        return header.findIndex(h => names.includes(h));
      };
      const iName = col('name', ['姓名', '名字', '学生姓名']);
      const iId = col('idcard', ['身份证号', '身份证', '证件号', '身份证号码']);
      const iPhone = col('phone', ['手机号', '电话', '联系电话', '手机']);
      const iCampus = col('campus', ['校区', '分校', '教学点', '营区']);
      const iClass = col('class_name', ['班级', '班型', '专业班级']);
      if (iId < 0) throw new ApiError(400, '表头必须包含「身份证号」列（模板列：姓名/身份证号/手机号/校区/班级）');
      const defCampus = String(c.body.default_campus || '').trim().slice(0, 40);
      const defClass = String(c.body.default_class || '').trim().slice(0, 40);
      if (defClass && !inScope(c.user, defClass)) throw new ApiError(403, `默认班级「${defClass}」不在你的数据范围内`);
      const dupMode = c.body.dup_mode === 'update' ? 'update' : 'skip';
      const dryRun = !!c.body.dry_run;
      const errors = [];
      const errorRows = [];
      const importedIds = [];
      const seen = new Set();
      let okN = 0;
      let updatedN = 0;
      const pushErr = (rowNo, msg, rawRow) => {
        errors.push({ row: rowNo, msg });
        if (errorRows.length < 2000) errorRows.push([rowNo, msg, ...(Array.isArray(rawRow) ? rawRow.slice(0, 20) : [])]);
      };
      const exec = () => {
        for (let r = 1; r < rows.length; r++) {
          const rowNo = r + 1;
          const rawRow = rows[r] || [];
          const name = iName >= 0 ? String(rawRow[iName] ?? '').trim() : '';
          const idRaw = String(rawRow[iId] ?? '').trim();
          const phone = iPhone >= 0 ? String(rawRow[iPhone] ?? '').trim() : '';
          const campus = (iCampus >= 0 ? String(rawRow[iCampus] ?? '').trim().slice(0, 40) : '') || defCampus;
          const klass = (iClass >= 0 ? String(rawRow[iClass] ?? '').trim().slice(0, 40) : '') || defClass;
          if (!name && !idRaw) continue;
          const chk = checkIdcard(idRaw);
          if (!chk.ok) { pushErr(rowNo, chk.why, rawRow); continue; }
          if (!name) { pushErr(rowNo, '缺姓名', rawRow); continue; }
          if (phone && !/^1\d{10}$/.test(phone)) { pushErr(rowNo, `手机号「${phone}」格式不对`, rawRow); continue; }
          if (klass && !inScope(c.user, klass)) { pushErr(rowNo, `班级「${klass}」不在你的数据范围内`, rawRow); continue; }
          if (seen.has(chk.id)) { pushErr(rowNo, '文件内身份证号重复', rawRow); continue; }
          seen.add(chk.id);
          const exist = q.one('SELECT id, campus, class_name, phone FROM students WHERE idcard=?', chk.id);
          if (exist) {
            if (dupMode === 'update') {
              if (!inScope(c.user, exist.class_name)) { pushErr(rowNo, '已有学生不在你的数据范围内，无法更新', rawRow); continue; }
              if (campus && campus !== (exist.campus || '')) {
                const activeDorm = q.one(
                  'SELECT d.campus, d.building, d.room FROM dorm_assign da JOIN dorms d ON d.id=da.dorm_id WHERE da.student_id=? AND da.active=1',
                  exist.id
                );
                if (activeDorm && (activeDorm.campus || '') !== campus) {
                  pushErr(rowNo, `在住宿舍（${activeDorm.building} ${activeDorm.room}）未退床，禁止导入更换校区`, rawRow);
                  continue;
                }
              }
              if (!dryRun) {
                q.run(
                  "UPDATE students SET phone=COALESCE(NULLIF(?, ''), phone), campus=COALESCE(NULLIF(?, ''), campus), class_name=COALESCE(NULLIF(?, ''), class_name) WHERE id=?",
                  phone, campus, klass, exist.id
                );
                if (importedIds.length < 500) importedIds.push(exist.id);
              }
              updatedN += 1;
            } else {
              pushErr(rowNo, `系统里已有该学生(id=${exist.id})，跳过`, rawRow);
            }
            continue;
          }
          if (!dryRun) {
            const ins = q.run(
              'INSERT INTO students(idcard,name,sex,phone,campus,class_name,status,created_at,created_by) VALUES(?,?,?,?,?,?,?,?,?)',
              chk.id, name, chk.sex, phone, campus, klass, '已导入', now(), c.user.username
            );
            if (importedIds.length < 500) importedIds.push(Number(ins.lastInsertRowid));
          }
          okN += 1;
        }
      };
      if (dryRun) exec();
      else D.tx(exec);
      if (!dryRun && (okN > 0 || updatedN > 0)) c.emit('students');
      return {
        dry_run: dryRun, ok: okN, updated: updatedN, importedIds,
        errors, errorHeaders: ['原行号', '错误原因', ...header.slice(0, 20)], errorRows, total: rows.length - 1,
      };
    }},

    { m: 'POST', p: '/api/student/detail', perm: 'student.view', h: (c) => {
      const s = getStudentScoped(q, c, c.body.id);
      const fees = q.all(
        `SELECT fs.*, COALESCE(NULLIF(u.name,''), fs.by, '') AS by_name
         FROM fee_state fs LEFT JOIN users u ON u.username = fs.by
         WHERE fs.student_id=? ORDER BY fs.item`,
        s.id
      );
      const da = q.one(
        `SELECT da.id, da.at, da.by, COALESCE(NULLIF(u.name,''), da.by, '') AS by_name,
                d.campus, d.building, d.floor, d.room, d.sex
         FROM dorm_assign da
         JOIN dorms d ON d.id=da.dorm_id
         LEFT JOIN users u ON u.username=da.by
         WHERE da.student_id=? AND da.active=1`,
        s.id
      );
      const supplies = q.all(
        `SELECT ss.*, COALESCE(NULLIF(u.name,''), ss.by, '') AS by_name, sc.name, sc.archived,
                sc.campus, sc.stock, sc.min_stock, sc.unit
         FROM supply_state ss
         JOIN supplies_catalog sc ON sc.id=ss.item_id
         LEFT JOIN users u ON u.username=ss.by
         WHERE ss.student_id=?`,
        s.id
      );
      const books = q.all(
        `SELECT bs.*, COALESCE(NULLIF(u.name,''), bs.by, '') AS by_name, bc.name,
                bc.campus, bc.stock, bc.min_stock, bc.unit
         FROM book_state bs
         JOIN books_catalog bc ON bc.id=bs.book_id
         LEFT JOIN users u ON u.username=bs.by
         WHERE bs.student_id=?`,
        s.id
      );
      const leaves = q.all(
        `SELECT l.*, COALESCE(NULLIF(u.name,''), l.by, '') AS by_name,
                COALESCE(NULLIF(uc.name,''), l.closed_by, '') AS closed_by_name
         FROM leaves l
         LEFT JOIN users u ON u.username=l.by
         LEFT JOIN users uc ON uc.username=l.closed_by
         WHERE l.student_id=? ORDER BY l.id DESC LIMIT 20`,
        s.id
      );
      const att = q.all(
        `SELECT a.date, a.at, a.manual, a.note, a.by, COALESCE(NULLIF(u.name,''), a.by, '') AS by_name
         FROM attendance a LEFT JOIN users u ON u.username=a.by
         WHERE a.student_id=? ORDER BY a.date DESC LIMIT 30`,
        s.id
      );
      const dep = q.one(
        `SELECT dp.*, COALESCE(NULLIF(u.name,''), dp.by, '') AS by_name
         FROM departures dp LEFT JOIN users u ON u.username=dp.by
         WHERE dp.student_id=?`,
        s.id
      );
      const scores = c.user.perms.includes('score.view')
        ? q.all(
            `SELECT sc.exam, sc.subject, sc.value, sc.at, sc.by, COALESCE(NULLIF(u.name,''), sc.by, '') AS by_name
             FROM scores sc LEFT JOIN users u ON u.username=sc.by
             WHERE sc.student_id=? ORDER BY sc.exam, sc.subject`,
            s.id
          )
        : undefined;
      const feeLog = q.all(
        `SELECT fl.*, COALESCE(NULLIF(u.name,''), fl.by, '') AS by_name
         FROM fee_log fl LEFT JOIN users u ON u.username=fl.by
         WHERE fl.student_id=? ORDER BY fl.id DESC LIMIT 60`,
        s.id
      );
      const dormHistory = q.all(
        `SELECT da.id, da.dorm_id, da.at, da.by, da.active,
                COALESCE(NULLIF(u.name,''), da.by, '') AS by_name,
                d.building, d.floor, d.room
         FROM dorm_assign da
         LEFT JOIN dorms d ON d.id=da.dorm_id
         LEFT JOIN users u ON u.username=da.by
         WHERE da.student_id=? ORDER BY da.id DESC LIMIT 30`,
        s.id
      );
      const phRow = q.one('SELECT taken_at FROM photos WHERE student_id=?', s.id);
      const mask = maskIdcard(s.idcard);
      const stuAudit = c.user.perms.includes('audit.view')
        ? q.all(
            `SELECT a.id, a.at, a.user, COALESCE(NULLIF(u.name,''), a.user, '') AS user_name, a.action, a.target, a.detail
             FROM audit a LEFT JOIN users u ON u.username=a.user
             WHERE a.target=? OR a.target=? ORDER BY a.id DESC LIMIT 20`,
            mask, String(s.id)
          )
        : undefined;
      return {
        student: enrichStudent(s),
        fees,
        fee_log: feeLog,
        dorm: da || null,
        dorm_history: dormHistory,
        supplies,
        books,
        leaves,
        att,
        departure: dep || null,
        scores,
        audit: stuAudit,
        fee_ok: feeAllPaid(q, s.id),
        has_photo: !!phRow,
        photo_at: phRow ? phRow.taken_at : '',
      };
    }},

    { m: 'POST', p: '/api/student/edit', perm: 'student.edit', h: (c) => {
      const s = getStudentScoped(q, c, c.body.id);
      const name = c.body.name !== undefined ? String(c.body.name).trim() : s.name;
      const phone = c.body.phone !== undefined ? String(c.body.phone).trim() : s.phone;
      let campus = c.body.campus !== undefined ? String(c.body.campus).trim().slice(0, 40) : (s.campus || '');
      const klass = c.body.class_name !== undefined ? String(c.body.class_name).trim().slice(0, 40) : s.class_name;
      if (!name || name.length > 50) throw new ApiError(400, '姓名不能为空');
      if (phone && !/^1\d{10}$/.test(phone)) throw new ApiError(400, '手机号格式不对（需 11 位）');
      if (klass && !inScope(c.user, klass)) throw new ApiError(403, `不能将学生调往范围外班级「${klass}」`);
      if (c.body.class_name !== undefined && klass && (c.body.campus === undefined || (c.body.auto_campus && !campus))) {
        const linked = lookupCampusByClass(klass);
        if (linked) campus = linked;
      }
      if ((s.campus || '') !== campus) {
        const activeDorm = q.one(
          `SELECT d.building, d.room FROM dorm_assign da JOIN dorms d ON d.id=da.dorm_id WHERE da.student_id=? AND da.active=1`,
          s.id
        );
        if (activeDorm) {
          throw new ApiError(400, `学生 ${s.name} 当前仍住在宿舍（${activeDorm.building} ${activeDorm.room}），请先办理退床后再更换校区`);
        }
      }
      q.run('UPDATE students SET name=?, phone=?, campus=?, class_name=? WHERE id=?', name, phone, campus, klass, s.id);
      audit(c.user.username, '编辑学生', maskIdcard(s.idcard), JSON.stringify({ id: s.id, name, phone, campus, class: klass }));
      c.emit('students');
      return { ok: true };
    }},

    // ---- 报到 ----
    { m: 'POST', p: '/api/checkin/lookup', perm: 'student.view', h: (c) => {
      let s = null;
      if (c.body.student_id !== undefined && c.body.student_id !== null && c.body.student_id !== '') {
        s = getStudentScoped(q, c, c.body.student_id);
      } else {
        const chk = checkIdcard(c.body.idcard);
        if (!chk.ok) throw new ApiError(400, chk.why);
        s = q.one('SELECT * FROM students WHERE idcard=?', chk.id);
        if (!s) return { found: false, idcard: chk.id, sex: chk.sex };
        assertStudentInScope(c.user, s);
      }
      const fees = q.all(
        `SELECT fs.*, COALESCE(NULLIF(u.name,''), fs.by, '') AS by_name
         FROM fee_state fs LEFT JOIN users u ON u.username=fs.by
         WHERE fs.student_id=? ORDER BY fs.item`,
        s.id
      );
      return {
        found: true,
        student: enrichStudent(s),
        fees,
        fee_ok: feeAllPaid(q, s.id),
        has_photo: !!q.one('SELECT student_id FROM photos WHERE student_id=?', s.id),
        dorm: q.one(
          `SELECT d.building, d.floor, d.room, da.at, da.by,
                  COALESCE(NULLIF(u.name,''), da.by, '') AS by_name
           FROM dorm_assign da
           JOIN dorms d ON d.id=da.dorm_id
           LEFT JOIN users u ON u.username=da.by
           WHERE da.student_id=? AND da.active=1`,
          s.id
        ) || null,
      };
    }},

    { m: 'POST', p: '/api/checkin/confirm', perm: 'student.edit', h: (c) => {
      const phone = String(c.body.phone || '').trim();
      if (!/^1\d{10}$/.test(phone)) throw new ApiError(400, '手机号格式不对（需 11 位）');
      let photoBuf = null;
      if (c.body.photo_b64) {
        photoBuf = Buffer.from(String(c.body.photo_b64), 'base64');
        if (photoBuf.length > 300 * 1024) throw new ApiError(400, '照片太大（>300KB），请压缩后再拍');
        if (!detectImageMime(photoBuf)) throw new ApiError(400, '照片格式无效，仅支持 JPG/PNG/WebP');
      }

      const sid = c.body.student_id !== undefined ? intId(c.body.student_id) : null;
      let chk = null;
      if (!sid) {
        chk = checkIdcard(c.body.idcard);
        if (!chk.ok) throw new ApiError(400, chk.why);
      }

      const t = now();
      let s = null;
      D.tx(() => {
        s = sid
          ? q.one('SELECT * FROM students WHERE id=?', sid)
          : q.one('SELECT * FROM students WHERE idcard=?', chk.id);
        if (!s) {
          if (sid) throw new ApiError(404, '找不到该学生');
          const name = String(c.body.name || '').trim();
          if (!name || name.length > 50) throw new ApiError(400, '系统里没有该身份证号，需录入姓名建档');
          const campus = String(c.body.campus || '').trim().slice(0, 40);
          const klass = String(c.body.class_name || '').trim().slice(0, 40);
          if (klass && !inScope(c.user, klass)) throw new ApiError(403, `班级「${klass}」不在你的数据范围内`);
          try {
            const r = q.run(
              'INSERT INTO students(idcard,name,sex,phone,campus,class_name,status,checkin_at,checkin_by,created_at,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
              chk.id, name, chk.sex, phone, campus, klass, '报到中', t, c.user.username, t, c.user.username
            );
            s = q.one('SELECT * FROM students WHERE id=?', r.lastInsertRowid);
          } catch (e) {
            if (/UNIQUE/i.test(String(e.message))) throw new ApiError(409, '该身份证号已存在，请重新查询');
            throw e;
          }
        } else {
          assertStudentInScope(c.user, s);
          if (['在训', '离校办理中', '已离校'].includes(s.status)) {
            throw new ApiError(409, `该学生状态为「${s.status}」，不能重复报到（如有异常请联系校长）`);
          }
          const nextName = c.body.name !== undefined && String(c.body.name).trim()
            ? String(c.body.name).trim().slice(0, 50)
            : s.name;
          const nextCampus = c.body.campus !== undefined
            ? String(c.body.campus).trim().slice(0, 40)
            : (s.campus || '');
          const nextClass = c.body.class_name !== undefined
            ? String(c.body.class_name).trim().slice(0, 40)
            : s.class_name;
          if (nextClass && !inScope(c.user, nextClass)) {
            throw new ApiError(403, `班级「${nextClass}」不在你的数据范围内`);
          }
          q.run(
            `UPDATE students SET name=?, campus=?, class_name=?, phone=?, checkin_at=COALESCE(NULLIF(checkin_at,''),?), checkin_by=?,
             status=CASE WHEN status='已导入' THEN '报到中' ELSE status END WHERE id=?`,
            nextName, nextCampus, nextClass, phone, t, c.user.username, s.id
          );
          s = q.one('SELECT * FROM students WHERE id=?', s.id);
        }
        if (photoBuf) {
          q.run(
            `INSERT INTO photos(student_id,blob,taken_at,by) VALUES(?,?,?,?)
             ON CONFLICT(student_id) DO UPDATE SET blob=excluded.blob, taken_at=excluded.taken_at, by=excluded.by`,
            s.id, photoBuf, t, c.user.username
          );
        }
        audit(c.user.username, '报到', maskIdcard(s.idcard), `${s.name} 手机${phone}${photoBuf ? ' 含照' : ''}`);
      });
      c.emit('students,checkin');
      return { ok: true, student: enrichStudent(s), fee_ok: feeAllPaid(q, s.id) };
    }},

    { m: 'POST', p: '/api/checkin/undo', perm: 'student.edit', h: (c) => {
      const s = getStudentScoped(q, c, c.body.student_id);
      D.tx(() => {
        const cur = q.one('SELECT * FROM students WHERE id=?', s.id);
        if (!cur) throw new ApiError(404, '找不到该学生');
        if (cur.status !== '报到中') throw new ApiError(400, `仅「报到中」状态可撤销报到（当前：${cur.status}）`);
        for (const tb of ['fee_state', 'dorm_assign', 'supply_state', 'book_state', 'attendance', 'leaves', 'departures']) {
          if (q.one(`SELECT 1 AS x FROM ${tb} WHERE student_id=? LIMIT 1`, cur.id)) {
            throw new ApiError(400, '该生已有后续业务记录（缴费/分宿/物资/考勤等），不能直接撤销报到');
          }
        }
        q.run("UPDATE students SET status='已导入', checkin_at=NULL, checkin_by='' WHERE id=?", cur.id);
        audit(c.user.username, '撤销报到', maskIdcard(cur.idcard), cur.name);
      });
      c.emit('students,checkin');
      return { ok: true };
    }},

    // ---- 缴费（纯人工登记） ----
    { m: 'GET', p: '/api/fees/list', perm: 'fee.record', h: (c) => {
      const sc = scopeSql(c.user, 's.class_name');
      const wantExport = c.query.format === 'csv' || c.query.format === 'xlsx';
      const maxRows = wantExport ? 10000 : 2000;
      const stusRaw = q.all(
        `SELECT s.id, s.name, s.idcard, s.sex, s.phone, s.class_name, s.status, s.checkin_at,
                CASE WHEN d.id IS NOT NULL THEN (d.building || ' ' || d.room) ELSE '' END AS dorm_label
         FROM students s
         LEFT JOIN dorm_assign da ON da.student_id=s.id AND da.active=1
         LEFT JOIN dorms d ON d.id=da.dorm_id
         ${sc.clause ? 'WHERE ' + sc.clause : ''}
         ORDER BY CASE WHEN s.status='报到中' THEN 0 WHEN s.status='在训' THEN 1 ELSE 2 END, s.id DESC
         LIMIT ?`,
        ...sc.args, maxRows + 1
      );
      const truncated = stusRaw.length > maxRows;
      const stus = truncated ? stusRaw.slice(0, maxRows) : stusRaw;
      const feeRows = q.all(
        `SELECT fs.student_id, fs.item, fs.amount, fs.paid, fs.method, fs.at, fs.by,
                COALESCE(NULLIF(u.name,''), fs.by, '') AS by_name
         FROM fee_state fs
         JOIN students s ON s.id=fs.student_id
         LEFT JOIN users u ON u.username=fs.by
         ${sc.clause ? 'WHERE ' + sc.clause : ''}`,
        ...sc.args
      );
      const byStu = new Map();
      for (const f of feeRows) {
        let m = byStu.get(f.student_id);
        if (!m) { m = {}; byStu.set(f.student_id, m); }
        m[f.item] = f;
      }
      const reqItems = REQUIRED_FEE_ITEMS;
      const list = stus.map(raw => {
        const s = publicStudent(raw);
        const fm = byStu.get(s.id) || {};
        let paidCount = 0;
        let recCount = 0;
        let paidSum = 0;
        let latestAt = '';
        let latestBy = '';
        for (const it of FEE_ITEMS) {
          const f = fm[it];
          if (!f) continue;
          recCount += 1;
          if (f.paid === 1) {
            paidSum += Number(f.amount) || 0;
            if (reqItems.includes(it)) paidCount += 1;
          }
          if (f.at && f.at >= latestAt) {
            latestAt = f.at;
            latestBy = f.by_name || f.by || '';
          }
        }
        return {
          ...s,
          fees: fm,
          fee_ok: paidCount === reqItems.length,
          req_paid: paidCount,
          rec_count: recCount,
          paid_sum: Math.round(paidSum * 100) / 100,
          latest_at: latestAt,
          latest_by_name: latestBy,
        };
      });
      const classes = [...new Set(stus.map(s => s.class_name).filter(Boolean))].sort();
      if (wantExport) {
        return D.sendTable(c, [
          ['姓名', '性别', '班级', '状态', ...FEE_ITEMS, '实缴合计', '必缴进度', '最近登记', '经办人'],
          ...list.map(s => [
            s.name, s.sex, s.class_name || '未分班', s.status,
            ...FEE_ITEMS.map(it => {
              const f = s.fees[it];
              if (!f) return '未登';
              return f.paid === 1 ? f.amount : `未缴(${f.amount})`;
            }),
            s.paid_sum, s.fee_ok ? '已齐' : `${s.req_paid}/${REQ_FEE_COUNT}`, fmtDT(s.latest_at) || '', s.latest_by_name || '',
          ]),
        ], `学生缴费明细_${today()}`, '缴费明细');
      }
      return { students: list, classes, truncated, limit: maxRows };
    }},

    { m: 'POST', p: '/api/fees/set', perm: 'fee.record', audit: '缴费登记', h: (c) => {
      const s = getStudentScoped(q, c, c.body.student_id);
      if (!FEE_ITEMS.includes(c.body.item)) throw new ApiError(400, '费用项目必须是：' + FEE_ITEMS.join('/'));
      const amount = parseMoney(c.body.amount, '金额');
      const paid = c.body.paid ? 1 : 0;
      const method = String(c.body.method || '').trim().slice(0, 40);
      const t = now();
      D.tx(() => {
        const old = q.one('SELECT * FROM fee_state WHERE student_id=? AND item=?', s.id, c.body.item);
        if (old && old.paid === 1 && (amount !== old.amount || paid === 0) && !c.user.perms.includes('fee.edit')) {
          throw new ApiError(403, '该项已登记已缴，修改金额或取消已缴状态需要「修改缴费金额」权限');
        }
        q.run(
          `INSERT INTO fee_state(student_id,item,amount,paid,method,at,by) VALUES(?,?,?,?,?,?,?)
           ON CONFLICT(student_id,item) DO UPDATE SET amount=excluded.amount, paid=excluded.paid, method=excluded.method, at=excluded.at, by=excluded.by`,
          s.id, c.body.item, amount, paid, method, t, c.user.username
        );
        q.run(
          'INSERT INTO fee_log(student_id,item,action,amount,method,at,by) VALUES(?,?,?,?,?,?,?)',
          s.id, c.body.item, paid ? (old ? '改登' : '登记已缴') : '登记未缴', amount, method, t, c.user.username
        );
      });
      c.emit('fees,students');
      return { ok: true, fee_ok: feeAllPaid(q, s.id) };
    }},

    { m: 'POST', p: '/api/fees/batch-set', perm: 'fee.record', audit: '批量缴费登记', h: (c) => {
      const s = getStudentScoped(q, c, c.body.student_id);
      if (!Array.isArray(c.body.items) || !c.body.items.length || c.body.items.length > 10) {
        throw new ApiError(400, '请提交有效的费用项目列表');
      }
      const parsed = [];
      for (const row of c.body.items) {
        if (!row || typeof row !== 'object' || !FEE_ITEMS.includes(row.item)) {
          throw new ApiError(400, '费用项目必须是：' + FEE_ITEMS.join('/'));
        }
        parsed.push({
          item: row.item,
          amount: parseMoney(row.amount, row.item),
          paid: row.paid ? 1 : 0,
          method: String(row.method || '').trim().slice(0, 40),
        });
      }
      const t = now();
      let updated = 0;
      const canEdit = c.user.perms.includes('fee.edit');
      D.tx(() => {
        for (const p of parsed) {
          const old = q.one('SELECT * FROM fee_state WHERE student_id=? AND item=?', s.id, p.item);
          if (old && old.amount === p.amount && old.paid === p.paid && String(old.method || '') === p.method) {
            continue;
          }
          if (old && old.paid === 1 && (p.amount !== old.amount || p.paid === 0) && !canEdit) {
            throw new ApiError(403, `「${p.item}」已登记已缴，修改金额或取消已缴需要「修改缴费金额」权限`);
          }
          q.run(
            `INSERT INTO fee_state(student_id,item,amount,paid,method,at,by) VALUES(?,?,?,?,?,?,?)
             ON CONFLICT(student_id,item) DO UPDATE SET amount=excluded.amount, paid=excluded.paid, method=excluded.method, at=excluded.at, by=excluded.by`,
            s.id, p.item, p.amount, p.paid, p.method, t, c.user.username
          );
          q.run(
            'INSERT INTO fee_log(student_id,item,action,amount,method,at,by) VALUES(?,?,?,?,?,?,?)',
            s.id, p.item, p.paid ? (old ? '改登' : '登记已缴') : '登记未缴', p.amount, p.method, t, c.user.username
          );
          updated += 1;
        }
      });
      if (updated > 0) c.emit('fees,students');
      return { ok: true, updated, fee_ok: feeAllPaid(q, s.id) };
    }},

    { m: 'GET', p: '/api/photo', auth: true, perm: ['att.view', 'student.view'], h: (c) => {
      const sid = intId(c.query.sid);
      const stu = sid ? q.one('SELECT * FROM students WHERE id=?', sid) : null;
      if (!stu) { c.res.writeHead(404, { 'Content-Type': 'text/plain' }); c.res.end('no photo'); return { __done: true }; }
      assertStudentInScope(c.user, stu);
      const p = q.one('SELECT blob, taken_at FROM photos WHERE student_id=?', sid);
      if (!p) { c.res.writeHead(404, { 'Content-Type': 'text/plain' }); c.res.end('no photo'); return { __done: true }; }
      const etag = `W/"p-${sid}-${p.taken_at || ''}"`;
      if (c.req.headers['if-none-match'] === etag) {
        c.res.writeHead(304, { ETag: etag, 'Cache-Control': 'private, no-cache' });
        c.res.end();
        return { __done: true };
      }
      const buf = Buffer.from(p.blob);
      const mime = detectImageMime(buf) || 'image/jpeg';
      c.res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'private, no-cache', ETag: etag, 'Content-Length': buf.length });
      c.res.end(buf);
      return { __done: true };
    }},
  ];
};
