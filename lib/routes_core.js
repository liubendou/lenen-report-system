'use strict';
// 路由组一：认证 / 概览 / 员工 / 岗位 / 学生 / 导入 / 报到 / 缴费 / 照片
const {
  ApiError,
  now,
  today,
  fmtDT,
  inScope,
  scopeOf,
  scopeSql,
  dormScopeSql,
  campusScopeSql,
  assertStudentInScope,
  getStudentScoped,
  REQ_FEE_COUNT,
  reqFeePaidSql,
  feeOkSql,
  feeAllPaid,
  normRoomType,
  parseStayDaysVal,
  parseRoomTypeAndDays,
  getLodgingStandards,
  resolveLodgingInfo,
  formatLodgingTag,
  parseExtraJson,
  cleanExtraObject,
  getStudentFields,
  computeStudentFeeFlags,
  getStudentFeeFlags,
  assertTuitionPaidOrOverride,
  generateReportNo,
  normalizeBedNames,
  parseReceipts,
  cleanReceiptsJson,
  sanitizeScope,
  scopeIsSubset,
  parseShDateTime,
  isValidDateStr,
  parseMoney,
  intId,
  multiWordCond,
  shDayRangeUtc,
  safeSort,
  getSettings,
  syncLeaveStatuses,
} = require('./util');
const { checkIdcard, maskIdcard, publicStudent, REQUIRED_FEE_ITEMS, FEE_ITEMS } = require('./perm');
const { parseSpreadsheet, normalizeTableRows, makeXlsx } = require('./xlsxmini');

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
  const MAX_REG_IPS = 2000;
  const regHit = (ip) => {
    const t = Date.now();
    let f = regFails.get(ip);
    if (f && f.until > t && f.n >= 30) return false;
    if (!f || f.until <= t) { f = { n: 0, until: t + 3600e3 }; regFails.set(ip, f); }
    f.n += 1;
    if (regFails.size > 500) {
      for (const [k, v] of regFails) if (v.until <= t) regFails.delete(k);
      while (regFails.size > MAX_REG_IPS) regFails.delete(regFails.keys().next().value);
    }
    return true;
  };

  function safeJson(str, fallback) {
    try { const v = JSON.parse(str); return v ?? fallback; } catch { return fallback; }
  }

  function userInfo(id) {
    const u = q.one(
      `SELECT u.*, p.name AS position_name, p.perms AS perms_json, p.scope AS scope_json, p.system AS pos_system
       FROM users u LEFT JOIN positions p ON p.id=u.position_id WHERE u.id=?`,
      id
    );
    if (!u) return null;
    const perms = u.status === 'active' && u.perms_json ? safeJson(u.perms_json, []) : [];
    const scope = u.scope_json ? safeJson(u.scope_json, { type: 'all' }) : { type: 'all' };
    return {
      id: u.id,
      username: u.username,
      name: u.name,
      status: u.status,
      position: u.position_name || '',
      system: !!u.pos_system,
      perms: Array.isArray(perms) ? perms : [],
      scope,
      must_change: !!u.must_change,
    };
  }

  function assertCanManageTargetPos(actor, pos) {
    if (actor._system) return;
    if (!pos) throw new ApiError(404, '找不到岗位');
    if (pos.system) throw new ApiError(403, '校长系统岗位受保护');
    const pPerms = safeJson(pos.perms, []);
    const pScope = safeJson(pos.scope, { type: 'all' });
    if (Array.isArray(pPerms) && pPerms.some(k => !actor.perms.includes(k))) {
      throw new ApiError(403, '不能操作权限高于自身的岗位');
    }
    if (!scopeIsSubset(pScope, actor._scope, q)) {
      throw new ApiError(403, '不能操作数据范围超出自身的岗位');
    }
  }

  function assertCanManageTargetUser(actor, targetUser) {
    if (actor._system) return;
    if (!targetUser || !targetUser.position_id) return;
    const pos = q.one('SELECT * FROM positions WHERE id=?', targetUser.position_id);
    if (pos) assertCanManageTargetPos(actor, pos);
  }

  function assertStudentPlacementChange(s, nextCampus, nextClass, { checkTuition = false } = {}) {
    const curCampus = String(s.campus || '');
    const curClass = String(s.class_name || '');
    const activeDorm = q.one(
      `SELECT d.building, d.room, d.sex, d.class_id, COALESCE(cl.name, '') AS dorm_class_name
       FROM dorm_assign da
       JOIN dorms d ON d.id=da.dorm_id
       LEFT JOIN classes cl ON cl.id=d.class_id
       WHERE da.student_id=? AND da.active=1`,
      s.id
    );
    if (curCampus !== nextCampus) {
      if (checkTuition && nextCampus && getSettings(q).fee_gate_strict !== '0') {
        const flags = getStudentFeeFlags(q, s);
        if (!flags.tuition_paid) {
          throw new ApiError(400, `学生 ${s.name} 学费未交清，不能分配校区，请先提示学生前往财务交费`, 'TUITION_UNPAID');
        }
      }
      if (activeDorm) {
        throw new ApiError(400, `学生 ${s.name} 当前仍住在宿舍（${activeDorm.building} ${activeDorm.room}），请先办理退床后再更换校区`);
      }
      const activeSeat = q.one(
        `SELECT cr.name AS classroom_name, cs.seat_no FROM seat_assign sa JOIN classrooms cr ON cr.id=sa.classroom_id JOIN classroom_seats cs ON cs.id=sa.seat_id WHERE sa.student_id=? AND sa.active=1`,
        s.id
      );
      if (activeSeat) {
        throw new ApiError(400, `该生当前在教室（${activeSeat.classroom_name}）有座位，请先取消座位后再更换校区`);
      }
      const activeCard = q.one("SELECT card_no, campus FROM water_cards WHERE student_id=? AND status='issued'", s.id);
      if (activeCard && String(activeCard.campus || '') !== nextCampus) {
        throw new ApiError(400, `该生当前持有水卡（${activeCard.card_no}），请先退卡后再更换校区`);
      }
    }
    if (curClass !== nextClass && activeDorm && activeDorm.class_id && activeDorm.dorm_class_name && activeDorm.dorm_class_name !== nextClass) {
      throw new ApiError(400, '该学员当前入住班级专属宿舍，请先办理退床或换宿后再调班');
    }
    return activeDorm;
  }

  function strictColIdx(mp, key, header, names) {
    if (mp && mp[key] !== undefined && mp[key] !== '' && mp[key] !== null) {
      if (typeof mp[key] === 'boolean' || typeof mp[key] === 'object') return -1;
      const n = Number(mp[key]);
      return Number.isInteger(n) && n >= -1 && n < 500 ? n : -1;
    }
    return header.findIndex(h => names.includes(h));
  }

  function normalizeDateToIso(raw, { strict = false, label = '日期' } = {}) {
    const s = String(raw ?? '').trim();
    if (!s) return '';
    if (/^\d{4,6}(\.\d+)?$/.test(s)) {
      const num = Number(s);
      if (Number.isFinite(num) && num >= 20000 && num <= 80000) {
        const wholeDays = Math.floor(num);
        const frac = num - wholeDays;
        const ms = Date.UTC(1899, 11, 30) + wholeDays * 86400000 + Math.round(frac * 86400000);
        const dt = new Date(ms);
        const pad = (n) => String(n).padStart(2, '0');
        const ymd = `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
        if (frac > 0.00001) {
          const sh = `${ymd}T${pad(dt.getUTCHours())}:${pad(dt.getUTCMinutes())}:${pad(dt.getUTCSeconds())}+08:00`;
          return new Date(sh).toISOString();
        }
        return ymd;
      }
    }
    const m = s.match(/^(\d{4})[\/\.\-](\d{1,2})[\/\.\-](\d{1,2})(?:[T\s]+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?(Z|[+-]\d{2}:?\d{2})?)?$/i);
    if (m) {
      const pad = (n) => String(n).padStart(2, '0');
      const ymd = `${m[1]}-${pad(m[2])}-${pad(m[3])}`;
      if (!isValidDateStr(ymd)) {
        if (strict) throw new ApiError(400, `${label}「${s}」不是有效日期`);
        return '';
      }
      if (m[4] !== undefined) {
        const hh = Number(m[4]); const mm = Number(m[5]); const ss = Number(m[6] || '0');
        if (hh > 23 || mm > 59 || ss > 59) {
          if (strict) throw new ApiError(400, `${label}「${s}」时间不合法`);
          return '';
        }
        const tz = m[7] ? (m[7].toUpperCase() === 'Z' ? 'Z' : (m[7].includes(':') ? m[7] : `${m[7].slice(0, 3)}:${m[7].slice(3)}`)) : '+08:00';
        const d = new Date(`${ymd}T${pad(hh)}:${pad(mm)}:${pad(ss)}${tz}`);
        return Number.isNaN(d.getTime()) ? '' : d.toISOString();
      }
      return ymd;
    }
    if (strict) {
      const d = parseShDateTime(s);
      if (!d) throw new ApiError(400, `${label}「${s}」格式不对`);
      return d.toISOString();
    }
    return '';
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

  function parseOptionalMoney(raw) {
    const s = String(raw ?? '').replace(/[¥￥元,\s]/g, '').trim();
    if (!s) return 0;
    const n = Number(s);
    if (!Number.isFinite(n) || n < 0 || n > 1e7) return 0;
    return Math.round(n * 100) / 100;
  }

  function parseLodgingVal(raw, { strict = false } = {}) {
    const s = String(raw ?? '').trim();
    if (!s) return '';
    if (/走读|不住|^否$/.test(s)) return '走读';
    if (/住宿|住校|^是$/.test(s)) return '住宿';
    if (strict) throw new ApiError(400, '是否住宿仅支持「住宿」或「走读」');
    return '';
  }

  function parseTuitionCell(raw) {
    const s = String(raw ?? '').trim();
    if (!s) return null;
    if (/^(未|末)|欠费|^否$|^×$|^0$/.test(s)) return { paid: 0 };
    if (/已交|已缴|交清|缴清|已付|^是$|^√$|^1$/.test(s)) return { paid: 1 };
    return null;
  }

  function parseFaceAuditCell(raw) {
    const s = String(raw ?? '').trim();
    if (!s) return null;
    if (/未交|末交|未缴|末缴|欠/.test(s)) return { face_audit: '定金住宿费未交', lodging_paid: 0 };
    if (/已交|已缴|已付/.test(s)) return { face_audit: '定金住宿费已交', lodging_paid: 1 };
    return { face_audit: s.slice(0, 40), lodging_paid: null };
  }

  function buildImportFieldAliases(fields) {
    const labelOf = (k) => {
      const f = fields.find(x => x.key === k);
      return f && f.label ? f.label : '';
    };
    const withLabel = (k, base) => {
      const lb = labelOf(k);
      return lb && !base.includes(lb) ? [...base, lb] : base;
    };
    return {
      report_no: ['报到号', '报道号', '学号', '序号编号', '编号'],
      course_type: withLabel('course_type', ['课型', '班型', '课程类型', '班级类型']),
      name: withLabel('name', ['姓名', '名字', '学生姓名']),
      idcard: withLabel('idcard', ['身份证号', '身份证', '证件号', '身份证号码']),
      sex: withLabel('sex', ['性别']),
      ethnicity: withLabel('ethnicity', ['民族']),
      school: withLabel('school', ['学校', '在读学校', '毕业学校', '院校']),
      source_class: withLabel('source_class', ['班级（生源学校）', '班级(生源学校)', '生源校班级', '生源学校班级', '原班级', '在校班级']),
      orig_major: withLabel('orig_major', ['原专业', '专科专业', '毕业专业']),
      grade: withLabel('grade', ['年级', '届别']),
      major: withLabel('major', ['报考专业', '专业', '报读专业']),
      recruit_director: withLabel('recruit_director', ['招生主管', '招生负责人', '市场主管', '区域主管']),
      health_status: withLabel('health_status', ['健康状况', '健康', '身体状况']),
      requests: withLabel('requests', ['其它说明', '其他说明', '特殊说明', '备注']),
      phone: withLabel('phone', ['学生本人电话', '本人电话', '手机号', '电话', '联系电话', '手机']),
      contact2_name: ['第二联系人', '备用联系人', '紧急联系人', '家长姓名'],
      contact2_phone: withLabel('contact2_phone', ['家长电话', '第二联系人电话', '父母电话', '备用电话', '紧急联系电话']),
      tuition_status: ['学费', '学费状态', '学费缴纳', '学费情况'],
      face_deposit: withLabel('face_deposit', ['面授定金（元）', '面授定金(元)', '面授定金', '定金', '定金（元）']),
      lodging: withLabel('lodging', ['是否住宿', '住宿情况', '住宿方式', '住校/走读']),
      room_type: withLabel('room_type', ['住宿费-房型', '房型', '户型', '意向房型', '宿舍房型', '宿舍户型']),
      stay_days: ['住期', '住宿天数', '天数', '集训天数', '封训天数', '住宿费-天数'],
      lodging_fee_target: ['住宿费-金额', '住宿费金额', '住宿费（元）', '住宿费(元)', '住宿费', '金额'],
      face_audit: withLabel('face_audit', ['面授审查', '面授审核', '定金住宿费审查']),
      campus: ['校区', '分校', '教学点', '营区'],
      class_name: ['班级', '专业班级'],
      signup_at: withLabel('signup_at', ['报名时间', '报名日期', '报到时间']),
    };
  }

  function findMissingRequiredFields(fields, category, vals, extraObj, opts = {}) {
    const missing = [];
    for (const f of fields) {
      if (f.category !== category || f.rule !== 'required') continue;
      if (opts.skipPhoneIfIdcard && f.key === 'phone' && opts.hasIdcard && opts.noPhoneCol) continue;
      const v = f.is_builtin ? vals[f.key] : (extraObj ? extraObj[f.key] : '');
      const str = v === undefined || v === null ? '' : String(v).trim();
      if (!str || (f.key === 'face_deposit' && str === '0' && vals._face_deposit_empty)) {
        missing.push(f.label);
      }
    }
    return missing;
  }

  function enrichStudent(s, feeMapOverride = null) {
    if (!s) return null;
    const out = publicStudent(s);
    out.receipts = parseReceipts(s.receipts_json);
    delete out.receipts_json;
    out.extra = parseExtraJson(s.extra_json);
    delete out.extra_json;
    out.orig_major = s.orig_major || '';
    out.source_class = s.source_class || '';
    out.recruit_director = s.recruit_director || '';
    out.lodging = s.lodging || '';
    out.room_type = s.room_type || '';
    out.stay_days = Number(s.stay_days) || 0;
    out.lodging_fee_target = Number(s.lodging_fee_target) || 0;
    out.face_deposit = Number(s.face_deposit) || 0;
    out.face_audit = s.face_audit || '';
    out.followup_status = s.followup_status || '';
    out.expected_arrival_date = s.expected_arrival_date || '';
    out.expected_arrival_note = s.expected_arrival_note || '';
    out.noshow_reason = s.noshow_reason || '';
    out.followup_at = s.followup_at || '';
    out.followup_by = s.followup_by || '';
    const flags = getStudentFeeFlags(q, s, feeMapOverride);
    Object.assign(out, flags);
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
      const passSnap = u.pass;
      if (!(await D.auth.verifyPassword(pw, passSnap))) {
        D.auth.loginFail(un, c.ip);
        audit(un.slice(0, 40), '登录失败', '', '密码错误 ip=' + c.ip);
        throw new ApiError(401, '账号或密码不对');
      }
      // 跨 await 复核账号状态与密码快照，防止密码重置/停用并发交错签发旧会话
      const fresh = q.one('SELECT * FROM users WHERE id=?', u.id);
      if (!fresh || fresh.pass !== passSnap) throw new ApiError(401, '账号或密码不对');
      if (fresh.status !== 'active') throw new ApiError(403, fresh.status === 'pending' ? '账号待校长激活' : '账号已停用');
      D.auth.loginOk(un, c.ip);
      if (c.sid) D.auth.dropSession(c.sid);
      const sid = D.auth.createSession(fresh.id);
      c.setCookie(sid);
      audit(fresh.username, '登录', fresh.username, '');
      return { user: userInfo(fresh.id) };
    }},

    { m: 'POST', p: '/api/logout', h: (c) => {
      if (c.sid) D.auth.dropSession(c.sid);
      c.clearCookie();
      return { ok: true };
    }},

    { m: 'GET', p: '/api/me', h: (c) => {
      const rawSettings = getSettings(q);
      if (!c.user) {
        return {
          user: null,
          version: D.version,
          settings: {
            org_name: rawSettings.org_name,
            camp_name: rawSettings.camp_name,
          },
        };
      }
      const info = userInfo(c.user.id);
      const isSys = !!(info && info.system);
      const canSms = info && (isSys || (Array.isArray(info.perms) && info.perms.includes('sms.send')));
      const safeSettings = {};
      for (const [k, v] of Object.entries(rawSettings)) {
        if (!canSms && k.startsWith('sms_')) continue;
        if (!isSys && k === 'sms_webhook_url') continue;
        safeSettings[k] = v;
      }
      return { user: info, version: D.version, settings: safeSettings, student_fields: getStudentFields(q) };
    }},

    { m: 'POST', p: '/api/my/password', auth: true, h: async (c) => {
      const u = q.one('SELECT * FROM users WHERE id=?', c.user.id);
      if (!u) throw new ApiError(401, '请先登录');
      const passSnap = u.pass;
      const oldPw = String(c.body.old ?? '');
      const newPw = String(c.body.new ?? '');
      if (!(await D.auth.verifyPassword(oldPw, passSnap))) throw new ApiError(400, '原密码不对');
      if (newPw.length < 8) throw new ApiError(400, '新密码至少 8 位');
      if (newPw.length > D.auth.MAX_PW_LEN) throw new ApiError(400, `新密码不能超过 ${D.auth.MAX_PW_LEN} 位`);
      if (newPw === oldPw) throw new ApiError(400, '新密码不能与原密码相同');
      if (newPw.toLowerCase() === 'change-me-on-first-login') throw new ApiError(400, '不能使用系统默认初始密码');
      const hashed = await D.auth.hashPassword(newPw);
      let newSid = '';
      D.tx(() => {
        const fresh = q.one('SELECT status, pass FROM users WHERE id=?', u.id);
        if (!fresh || fresh.status !== 'active' || fresh.pass !== passSnap || (c.sid && !D.auth.getSession(c.sid))) {
          throw new ApiError(401, '会话或密码已变更，请重新登录');
        }
        q.run('UPDATE users SET pass=?, must_change=0 WHERE id=?', hashed, u.id);
        newSid = D.auth.createSession(u.id);
        D.auth.dropUserSessions(u.id, newSid);
      });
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
      const reportDate = String(getSettings(q).report_date || '').trim();
      const out = { date: d, report_date: reportDate, byStatus: null, fees: null, attendance: null, dorms: null, pendingUsers: null, queues: {}, recent: [] };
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
        const fuRow = q.one(
          `SELECT COUNT(*) AS total,
                  SUM(CASE WHEN COALESCE(s.followup_status,'')='' THEN 1 ELSE 0 END) AS uncontacted,
                  SUM(CASE WHEN s.followup_status='晚报到' THEN 1 ELSE 0 END) AS late,
                  SUM(CASE WHEN s.followup_status IN ('拟退营','已退报') THEN 1 ELSE 0 END) AS quit
           FROM students s WHERE s.status='已导入' ${andS}`,
          ...scS.args
        );
        out.queues.unarrived = Number(fuRow && fuRow.total) || 0;
        out.queues.unarrivedUncontacted = Number(fuRow && fuRow.uncontacted) || 0;
        out.queues.lateArrival = Number(fuRow && fuRow.late) || 0;
        out.queues.quitCount = Number(fuRow && fuRow.quit) || 0;
        out.queues.unpaidCheckin = q.one(
          `SELECT COUNT(*) AS n FROM students s WHERE s.status='报到中' ${andS}
           AND NOT ${feeOkSql('s')}`,
          ...scS.args
        ).n;
        out.queues.readyForDorm = q.one(
          `SELECT COUNT(*) AS n FROM students s WHERE s.status='报到中' ${andS}
           AND s.lodging != '走读'
           AND NOT EXISTS (SELECT 1 FROM dorm_assign da WHERE da.student_id=s.id AND da.active=1)
           AND ${feeOkSql('s')}`,
          ...scS.args
        ).n;
        const dormQRow = q.one(
          `SELECT
             SUM(CASE WHEN COALESCE(s.lodging,'') != '走读' AND da.id IS NULL THEN 1 ELSE 0 END) AS pending_all,
             SUM(CASE WHEN da.id IS NOT NULL THEN 1 ELSE 0 END) AS assigned_all,
             SUM(CASE WHEN s.lodging = '走读' THEN 1 ELSE 0 END) AS walkin_all
           FROM students s
           LEFT JOIN dorm_assign da ON da.student_id=s.id AND da.active=1
           WHERE s.status != '已离校' ${andS}`,
          ...scS.args
        );
        out.queues.dormPendingAll = Number(dormQRow && dormQRow.pending_all) || 0;
        out.queues.dormAssignedAll = Number(dormQRow && dormQRow.assigned_all) || 0;
        out.queues.walkinAll = Number(dormQRow && dormQRow.walkin_all) || 0;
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
        const dsc = dormScopeSql(c.user, '', q);
        const usedMap = new Map(q.all('SELECT dorm_id, COUNT(*) AS n FROM dorm_assign WHERE active=1 GROUP BY dorm_id').map(x => [x.dorm_id, x.n]));
        const dorms = q.all(
          `SELECT id, sex, beds, bad FROM dorms ${dsc.clause ? 'WHERE ' + dsc.clause : ''}`,
          ...dsc.args
        );
        let total = 0, used = 0, freeM = 0, freeF = 0, badBeds = 0, badRooms = 0;
        for (const rm of dorms) {
          const u2 = usedMap.get(rm.id) || 0;
          total += rm.beds;
          used += u2;
          if (rm.bad) {
            badRooms += 1;
            badBeds += Math.max(0, rm.beds - u2);
          } else {
            if (rm.sex === '男') freeM += Math.max(0, rm.beds - u2);
            else freeF += Math.max(0, rm.beds - u2);
          }
        }
        out.dorms = { rooms: dorms.length, total, used, freeM, freeF, badBeds, badRooms };
      }
      if (c.user.perms.includes('admin.users')) {
        out.pendingUsers = q.one(`SELECT COUNT(*) AS n FROM users WHERE status='pending'`).n;
        out.queues.pendingUsers = out.pendingUsers;
      }
      const cs = campusScopeSql(c.user, 'campus', q);
      const cw = cs.clause ? 'AND ' + cs.clause : '';
      if (c.user.perms.includes('repair.report') || c.user.perms.includes('repair.handle') || c.user.perms.includes('dorm.manage') || c.user.perms.includes('report.view')) {
        out.queues.openRepairs = q.one(`SELECT COUNT(*) AS n FROM repairs WHERE status IN ('open','hold') ${cw}`, ...cs.args).n;
      }
      if (c.user.perms.includes('patrol.assign') || c.user.perms.includes('patrol.record') || c.user.perms.includes('report.view')) {
        out.queues.pendingPatrols = q.one(`SELECT COUNT(*) AS n FROM patrol_tasks WHERE status='pending' ${cw}`, ...cs.args).n;
      }
      if (c.user.perms.includes('issue.report') || c.user.perms.includes('issue.handle') || c.user.perms.includes('report.view')) {
        out.queues.openIssues = q.one(`SELECT COUNT(*) AS n FROM issues WHERE status IN ('open','in_progress') ${cw}`, ...cs.args).n;
      }
      if (c.user.perms.includes('att.report') || c.user.perms.includes('att.view') || c.user.perms.includes('att.manual') || c.user.perms.includes('report.view')) {
        const scAr = scopeSql(c.user, 'class_name', 'campus');
        const aw = scAr.clause ? 'AND ' + scAr.clause : '';
        out.queues.todayAttReports = q.one(`SELECT COUNT(*) AS n FROM att_reports WHERE date=? ${aw}`, d, ...scAr.args).n;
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
        assertCanManageTargetPos(c.user, p);
        return pid;
      };
      if (a === 'activate') {
        if (!c.body.position_id) throw new ApiError(400, '激活时必须分配岗位');
        const pid = checkPos();
        q.run(`UPDATE users SET status='active', position_id=? WHERE id=?`, pid, u.id);
      } else if (a === 'disable') {
        assertCanManageTargetUser(c.user, u);
        if (u.id === c.user.id) throw new ApiError(400, '不能停用自己的账号');
        q.run(`UPDATE users SET status='disabled' WHERE id=?`, u.id);
        D.auth.dropUserSessions(u.id);
      } else if (a === 'enable') {
        assertCanManageTargetUser(c.user, u);
        if (u.status !== 'disabled') throw new ApiError(400, '只能启用已停用的账号；待激活账号请先分配岗位并激活');
        if (!u.position_id) throw new ApiError(400, '该账号尚未分配岗位，请先使用「激活」分配岗位');
        q.run(`UPDATE users SET status='active' WHERE id=?`, u.id);
      } else if (a === 'setpos') {
        if (!c.user._system && u.id === c.user.id) throw new ApiError(403, '不能修改自己的岗位');
        assertCanManageTargetUser(c.user, u);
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
      assertCanManageTargetUser(c.user, u);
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
        assertCanManageTargetPos(c.user, p);
        position_id = p.id;
        status = 'active';
      }
      const initpass = D.auth.strongPassword();
      const hashed = await D.auth.hashPassword(initpass);
      try {
        D.tx(() => {
          if (position_id) {
            const pFresh = q.one('SELECT * FROM positions WHERE id=?', position_id);
            if (!pFresh || pFresh.system) throw new ApiError(409, '目标岗位已变更或删除，请重试');
            assertCanManageTargetPos(c.user, pFresh);
          }
          q.run(
            'INSERT INTO users(username,name,pass,status,position_id,must_change,created_at) VALUES(?,?,?,?,?,?,?)',
            phone, name, hashed, status, position_id, 1, now()
          );
        });
      } catch (e) {
        if (/UNIQUE/i.test(String(e.message))) throw new ApiError(409, '该手机号已是账号');
        throw e;
      }
      c.emit('users');
      return {
        ok: true,
        username: phone,
        initpass,
        msg: status === 'active' ? '已创建并激活（请妥善转交随机初始密码，首次登录强制改密）' : '已创建（待激活：去员工列表分配岗位）',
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
      const pickCol = (k, names) => strictColIdx(m, k, header, names);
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
            if (p) {
              if (!c.user._system) {
                try { assertCanManageTargetPos(c.user, p); }
                catch { errors.push({ row: rowNo, msg: `无权分配高于自身权限或范围的岗位「${pName}」` }); continue; }
              }
              pid = p.id; st = 'active';
            }
            else warnings.push({ row: rowNo, msg: `岗位「${pName}」不存在，账号已建为待激活` });
          }
        }
        staged.push({ rowNo, name, phone, pid, st });
      }
      if (c.body.dry_run) {
        return { dry_run: true, ok: staged.length, activated: staged.filter(x => x.st === 'active').length, errors, warnings, total: rows.length - 1 };
      }

      const initPasses = staged.map(() => D.auth.strongPassword());
      const hashedList = new Array(staged.length);
      for (let i = 0; i < staged.length; i += 4) {
        const out = await Promise.all(staged.slice(i, i + 4).map((_, bi) => D.auth.hashPassword(initPasses[i + bi])));
        for (let bi = 0; bi < out.length; bi++) hashedList[i + bi] = out[bi];
      }
      const t = now();
      let okN = 0;
      let activated = 0;
      const createdPasswords = [];
      D.tx(() => {
        for (let i = 0; i < staged.length; i++) {
          const x = staged[i];
          if (getUserByLogin(x.phone)) {
            errors.push({ row: x.rowNo, msg: `${x.phone} 已是账号，跳过` });
            continue;
          }
          if (x.pid) {
            const pFresh = q.one('SELECT * FROM positions WHERE id=?', x.pid);
            if (!pFresh || pFresh.system) {
              errors.push({ row: x.rowNo, msg: `${x.phone} 目标岗位已变更或删除，跳过` });
              continue;
            }
            assertCanManageTargetPos(c.user, pFresh);
          }
          q.run(
            'INSERT INTO users(username,name,pass,status,position_id,must_change,created_at) VALUES(?,?,?,?,?,?,?)',
            x.phone, x.name, hashedList[i], x.st, x.pid, 1, t
          );
          okN += 1;
          if (x.st === 'active') activated += 1;
          createdPasswords.push({ username: x.phone, name: x.name, initpass: initPasses[i] });
        }
      });
      if (okN > 0) c.emit('users');
      return { ok: okN, activated, errors, warnings, total: rows.length - 1, passwords: createdPasswords, msg: '已为每位新员工生成独立随机初始密码，首次登录强制改密' };
    }},

    // ---- 岗位 ----
    { m: 'GET', p: '/api/positions', perm: 'admin.positions', h: () => {
      const campSet = new Set();
      for (const r of q.all('SELECT name FROM campuses ORDER BY sort_order ASC, id ASC')) campSet.add(r.name);
      for (const r of q.all("SELECT DISTINCT campus FROM students WHERE campus != ''")) campSet.add(r.campus);
      for (const r of q.all("SELECT DISTINCT campus FROM dorms WHERE campus != ''")) campSet.add(r.campus);
      const clsRows = q.all(
        `SELECT cl.id, cl.name, COALESCE(cp.name, '') AS campus_name
         FROM classes cl LEFT JOIN campuses cp ON cp.id = cl.campus_id
         ORDER BY cl.sort_order ASC, cl.id ASC`
      );
      const clsNames = new Set(clsRows.map(r => r.name));
      for (const r of q.all("SELECT DISTINCT class_name FROM students WHERE class_name != '' ORDER BY class_name")) {
        if (!clsNames.has(r.class_name)) {
          clsRows.push({ id: null, name: r.class_name, campus_name: '' });
          clsNames.add(r.class_name);
        }
      }
      const dorms = q.all(
        `SELECT d.id, d.campus, d.building, d.floor, d.room, d.sex, d.class_id, COALESCE(cl.name, '') AS class_name
         FROM dorms d LEFT JOIN classes cl ON cl.id = d.class_id
         ORDER BY d.campus, d.building, d.floor, d.room`
      );
      return {
        positions: q.all('SELECT * FROM positions ORDER BY id').map(p => ({ ...p, perms: JSON.parse(p.perms), scope: JSON.parse(p.scope) })),
        allPerms: D.allPerms,
        permList: D.permList || [],
        groups: D.groups,
        campuses: [...campSet].filter(Boolean).sort((a, b) => a.localeCompare(b, 'zh-CN')),
        classes: clsRows,
        dorms,
      };
    }},

    { m: 'POST', p: '/api/positions/save', perm: 'admin.positions', audit: '岗位保存', h: (c) => {
      const name = String(c.body.name || '').trim();
      if (!name || name.length > 40) throw new ApiError(400, '岗位名必填（1-40 字）');
      if (!Array.isArray(c.body.perms)) throw new ApiError(400, '权限列表必须是数组');
      const perms = [...new Set(c.body.perms.filter(k => D.allPerms.includes(k)))];
      const scope = sanitizeScope(c.body.scope);
      if (!c.user._system) {
        if (perms.some(k => !c.user.perms.includes(k))) {
          throw new ApiError(403, '不能授予超出自身拥有的权限');
        }
        if (!scopeIsSubset(scope, c.user._scope, q)) {
          throw new ApiError(403, '不能设置超出自身范围的数据范围');
        }
      }
      if (c.body.id !== undefined && c.body.id !== null && c.body.id !== '') {
        const pid = intId(c.body.id);
        const old = pid ? q.one('SELECT * FROM positions WHERE id=?', pid) : null;
        if (!old) throw new ApiError(404, '找不到岗位');
        if (old.system) throw new ApiError(400, '系统岗位（校长）不可修改');
        if (!c.user._system) {
          const actorRow = q.one('SELECT position_id FROM users WHERE id=?', c.user.id);
          if (actorRow && Number(actorRow.position_id) === Number(old.id)) {
            throw new ApiError(403, '不能修改自己当前所属的岗位');
          }
          assertCanManageTargetPos(c.user, old);
        }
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
      if (c.query.lodging === '住宿' || c.query.lodging === '走读') {
        cond.push('s.lodging=?');
        args.push(c.query.lodging);
      } else if (c.query.lodging === 'not_walkin') {
        cond.push("COALESCE(s.lodging,'') != '走读'");
      }
      if (c.query.source_class) {
        cond.push('s.source_class=?');
        args.push(String(c.query.source_class).trim());
      }
      if (c.query.recruit_director) {
        cond.push('s.recruit_director=?');
        args.push(String(c.query.recruit_director).trim());
      }
      const reqPaidExpr = reqFeePaidSql('s.id');
      const feeOkExpr = feeOkSql('s');
      if (c.query.fee === 'ok') cond.push(feeOkExpr);
      else if (c.query.fee === 'unpaid') cond.push(`NOT ${feeOkExpr}`);
      if (c.query.today === '1') {
        const rng = shDayRangeUtc(today());
        if (rng) { cond.push('s.checkin_at >= ? AND s.checkin_at < ?'); args.push(rng.start, rng.end); }
      }
      if (c.query.q) {
        const rawQ = String(c.query.q).trim();
        const exactId = /^\d{17}[\dXx]$/.test(rawQ) ? rawQ.toUpperCase() : '';
        const mw = multiWordCond(c.query.q, [
          's.name', 's.phone', 's.contact2_name', 's.contact2_phone', 's.major', 's.orig_major',
          's.report_no', 's.course_type', 's.school', 's.source_class', 's.recruit_director', 's.lodging', 's.room_type',
          's.campus', 's.class_name',
          "COALESCE(uck.name,'')", "COALESCE(uc.name,'')",
          "COALESCE(d.building,'')", "COALESCE(d.room,'')",
          "COALESCE(d.building || ' ' || d.room,'')", "COALESCE(d.building || d.room,'')",
          "COALESCE(wc.card_no,'')",
        ]);
        if (exactId) {
          cond.push("s.idcard=? AND s.idcard != ''");
          args.push(exactId);
        } else if (mw.clause) {
          cond.push(mw.clause);
          args.push(...mw.args);
        }
      }
      const sc = scopeSql(c.user, 's.class_name', 's.campus');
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
        dorm_pending: "CASE WHEN s.lodging='走读' THEN 2 WHEN d.id IS NULL THEN 0 ELSE 1 END, CASE WHEN s.checkin_at IS NOT NULL AND s.checkin_at != '' THEN 0 ELSE 1 END, s.checkin_at DESC, s.id DESC",
      }, 's.id DESC');
      const joins = `
         FROM students s
         LEFT JOIN users uc ON uc.username = s.created_by
         LEFT JOIN users uck ON uck.username = s.checkin_by
         LEFT JOIN dorm_assign da ON da.student_id = s.id AND da.active = 1
         LEFT JOIN dorms d ON d.id = da.dorm_id
         LEFT JOIN seat_assign sa ON sa.student_id = s.id AND sa.active = 1
         LEFT JOIN classroom_seats cs ON cs.id = sa.seat_id
         LEFT JOIN classrooms cr ON cr.id = sa.classroom_id
         LEFT JOIN water_cards wc ON wc.student_id = s.id AND wc.status = 'issued'
         LEFT JOIN photos ph ON ph.student_id = s.id`;
      const total = q.one(`SELECT COUNT(*) AS n ${joins} ${where}`, ...args).n;
      const rawList = q.all(
        `SELECT s.id, s.name, s.idcard, s.sex, s.phone, s.campus, s.class_name, s.status,
                s.contact2_name, s.contact2_phone, s.major, s.health_status, s.requests,
                s.report_no, s.course_type, s.ethnicity, s.school, s.grade, s.receipts_json,
                s.orig_major, s.source_class, s.recruit_director, s.lodging, s.room_type, s.stay_days, s.lodging_fee_target, s.face_deposit, s.face_audit, s.extra_json,
                s.signup_at, s.arrived_at,
                s.checkin_at, s.checkin_by, s.created_by, s.created_at,
                COALESCE(NULLIF(uc.name,''), s.created_by, '') AS created_by_name,
                CASE WHEN s.checkin_at IS NOT NULL AND s.checkin_at != ''
                     THEN COALESCE(NULLIF(uck.name,''), NULLIF(s.checkin_by,''), NULLIF(uc.name,''), s.created_by, '')
                     ELSE '' END AS checkin_by_name,
                CASE WHEN d.id IS NOT NULL THEN (d.building || ' ' || d.room) ELSE '' END AS dorm_label,
                COALESCE(d.id, 0) AS dorm_id,
                COALESCE(da.bed_no, 0) AS dorm_bed_no,
                d.bed_names AS dorm_bed_names,
                d.beds AS dorm_beds,
                COALESCE(sa.seat_id, 0) AS seat_id,
                COALESCE(cs.seat_no, '') AS seat_no,
                COALESCE(cs.zone, '') AS seat_zone,
                COALESCE(sa.classroom_id, 0) AS classroom_id,
                COALESCE(cr.name, '') AS classroom_name,
                COALESCE(cr.location, '') AS classroom_location,
                COALESCE(wc.id, 0) AS water_card_id,
                COALESCE(wc.card_no, '') AS water_card_no,
                CASE WHEN ph.student_id IS NOT NULL THEN 1 ELSE 0 END AS has_photo,
                COALESCE(ph.taken_at, '') AS photo_at,
                ${reqPaidExpr} AS req_paid
         ${joins}
         ${where} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
        ...args, limit, offset
      );
      const feeByStu = new Map();
      if (rawList.length) {
        const ids = rawList.map(r => r.id);
        for (let i = 0; i < ids.length; i += 500) {
          const chunk = ids.slice(i, i + 500);
          const ph = chunk.map(() => '?').join(',');
          for (const fr of q.all(`SELECT student_id, item, amount, paid FROM fee_state WHERE student_id IN (${ph})`, ...chunk)) {
            let m = feeByStu.get(fr.student_id);
            if (!m) { m = {}; feeByStu.set(fr.student_id, m); }
            m[fr.item] = fr;
          }
        }
      }
      const rows = rawList.map(r => {
        const bedNo = Number(r.dorm_bed_no) || 0;
        const bedName = bedNo > 0 && r.dorm_id
          ? (normalizeBedNames(r.dorm_bed_names, r.dorm_beds)[bedNo - 1] || `${bedNo}号床`)
          : '';
        const pub = publicStudent(r);
        pub.receipts = parseReceipts(r.receipts_json);
        delete pub.receipts_json;
        pub.extra = parseExtraJson(r.extra_json);
        delete pub.extra_json;
        delete pub.dorm_bed_names;
        delete pub.dorm_beds;
        pub.orig_major = r.orig_major || '';
        pub.source_class = r.source_class || '';
        pub.recruit_director = r.recruit_director || '';
        pub.lodging = r.lodging || '';
        pub.room_type = r.room_type || '';
        pub.stay_days = Number(r.stay_days) || 0;
        pub.lodging_fee_target = Number(r.lodging_fee_target) || 0;
        pub.face_deposit = Number(r.face_deposit) || 0;
        pub.face_audit = r.face_audit || '';
        pub.dorm_bed_no = bedNo;
        pub.dorm_bed_name = bedName;
        pub.has_photo = !!r.has_photo;
        Object.assign(pub, computeStudentFeeFlags(r, feeByStu.get(r.id) || {}));
        return pub;
      });
      if (wantExport) {
        return D.sendTable(c, [
          ['姓名', '性别', '身份证号(脱敏)', '手机号', '校区', '班级', '状态', '缴费进度', '宿舍', '报到时间', '经办人', '班级（生源学校）', '招生主管'],
          ...rows.map(s => [
            s.name, s.sex, s.idcard_mask, s.phone || '', s.campus || '未分校区', s.class_name || '未分班', s.status,
            s.fee_ok ? '必缴已齐' : `${s.req_paid}/${REQ_FEE_COUNT}`, s.dorm_label || '未分配',
            fmtDT(s.checkin_at) || '未报到', s.checkin_by_name || s.created_by_name || '',
            s.source_class || '', s.recruit_director || '',
          ]),
        ], `学生名单_${today()}`, '学生名单');
      }
      const scPlain = scopeSql(c.user, 'class_name', 'campus');
      const classes = q.all(
        `SELECT DISTINCT class_name FROM students WHERE class_name != '' ${scPlain.clause ? 'AND ' + scPlain.clause : ''} ORDER BY class_name`,
        ...scPlain.args
      ).map(r => r.class_name).filter(cl => inScope(c.user, cl));
      const campuses = q.all(
        `SELECT DISTINCT campus FROM students WHERE campus != '' ${scPlain.clause ? 'AND ' + scPlain.clause : ''} ORDER BY campus`,
        ...scPlain.args
      ).map(r => r.campus);
      return { students: rows, total, limit, offset, classes, campuses };
    }},

    { m: 'POST', p: '/api/student/add', perm: 'student.create', h: (c) => {
      const idRaw = String(c.body.idcard || '').trim();
      let idVal = '';
      let sex = c.body.sex === '女' ? '女' : (c.body.sex === '男' ? '男' : '');
      const phone = String(c.body.phone || '').trim();
      if (idRaw) {
        const chk = checkIdcard(idRaw);
        if (!chk.ok) throw new ApiError(400, chk.why);
        idVal = chk.id;
        sex = chk.sex;
      } else {
        if (!/^1\d{10}$/.test(phone)) throw new ApiError(400, '未填身份证号时，必须填写 11 位手机号');
        if (!sex) throw new ApiError(400, '未填身份证号时，必须选择性别（男/女）');
      }
      const name = String(c.body.name || '').trim();
      if (!name || name.length > 50) throw new ApiError(400, '姓名必填（1-50 字）');
      if (phone && !/^1\d{10}$/.test(phone)) throw new ApiError(400, '手机号格式不对（需 11 位）');
      const contact2Name = String(c.body.contact2_name || '').trim().slice(0, 50);
      const contact2Phone = String(c.body.contact2_phone || '').trim();
      if (contact2Phone && !/^1\d{10}$/.test(contact2Phone)) throw new ApiError(400, '第二联系人电话格式不对（需 11 位）');
      const major = String(c.body.major || '').trim().slice(0, 60);
      const origMajor = String(c.body.orig_major || '').trim().slice(0, 60);
      const sourceClass = String(c.body.source_class || '').trim().slice(0, 60);
      const recruitDirector = String(c.body.recruit_director || '').trim().slice(0, 40);
      const lodging = parseLodgingVal(c.body.lodging, { strict: true });
      const rawLodgingFee = parseOptionalMoney(c.body.lodging_fee_target);
      const lodgingResolved = resolveLodgingInfo(c.body.room_type, rawLodgingFee, c.body.stay_days, getLodgingStandards(q));
      const roomType = lodging === '走读' ? '' : lodgingResolved.room_type;
      const stayDays = lodging === '走读' ? 0 : lodgingResolved.stay_days;
      const lodgingFeeTarget = lodging === '走读' ? 0 : lodgingResolved.amount;
      const faceDeposit = parseOptionalMoney(c.body.face_deposit);
      const faceAudit = String(c.body.face_audit || '').trim().slice(0, 40);
      const extraObj = cleanExtraObject(c.body.extra, {});
      const healthStatus = String(c.body.health_status || '').trim().slice(0, 200);
      const requests = String(c.body.requests || '').trim().slice(0, 300);
      const reportNo = String(c.body.report_no || '').trim().slice(0, 40);
      const courseType = String(c.body.course_type || '').trim().slice(0, 40);
      const ethnicity = String(c.body.ethnicity || '').trim().slice(0, 20);
      const school = String(c.body.school || '').trim().slice(0, 80);
      const grade = String(c.body.grade || '').trim().slice(0, 30);
      const receiptsJson = cleanReceiptsJson(c.body.receipts, '{}');
      const campus = String(c.body.campus || '').trim().slice(0, 40);
      const klass = String(c.body.class_name || '').trim().slice(0, 40);
      if (!inScope(c.user, klass, campus)) {
        throw new ApiError(403, `班级或校区「${campus || '未分校区'}${klass ? ' ' + klass : ''}」不在你的数据范围内`);
      }
      const doCheckin = !!c.body.checkin;
      if (doCheckin && !phone) throw new ApiError(400, '直接报到需填写 11 位手机号');
      if (idVal) {
        const exist = q.one("SELECT id FROM students WHERE idcard=? AND idcard != ''", idVal);
        if (exist) throw new ApiError(409, '系统里已有该身份证号的学生');
      }
      const t = now();
      const signupAt = String(c.body.signup_at || '').trim().slice(0, 32) || t;
      const arrivedAt = String(c.body.arrived_at || '').trim().slice(0, 32) || (doCheckin ? t : '');
      const fields = getStudentFields(q);
      const missingReq = findMissingRequiredFields(fields, 'import', {
        name, course_type: courseType, sex, ethnicity, school, source_class: sourceClass, orig_major: origMajor,
        grade, major, phone, contact2_phone: contact2Phone, signup_at: signupAt, recruit_director: recruitDirector,
        lodging, room_type: roomType, face_deposit: faceDeposit,
        _face_deposit_empty: c.body.face_deposit === undefined || c.body.face_deposit === '' || c.body.face_deposit === null,
        face_audit: faceAudit,
      }, extraObj, { skipPhoneIfIdcard: true, hasIdcard: !!idVal, noPhoneCol: c.body.phone === undefined || c.body.phone === '' });
      if (missingReq.length) {
        throw new ApiError(400, `请填写必填项：${missingReq.join('、')}`);
      }
      const r = q.run(
        `INSERT INTO students(idcard,name,sex,phone,campus,class_name,contact2_name,contact2_phone,major,orig_major,source_class,recruit_director,lodging,room_type,stay_days,lodging_fee_target,face_deposit,face_audit,extra_json,health_status,requests,report_no,course_type,ethnicity,school,grade,receipts_json,signup_at,arrived_at,status,checkin_at,checkin_by,created_at,created_by)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        idVal, name, sex, phone, campus, klass, contact2Name, contact2Phone, major,
        origMajor, sourceClass, recruitDirector, lodging, roomType, stayDays, lodgingFeeTarget, faceDeposit, faceAudit, JSON.stringify(extraObj),
        healthStatus, requests, reportNo, courseType, ethnicity, school, grade, receiptsJson,
        signupAt, arrivedAt, doCheckin ? '报到中' : '已导入',
        doCheckin ? t : null, doCheckin ? c.user.username : '', t, c.user.username
      );
      const s = q.one('SELECT * FROM students WHERE id=?', r.lastInsertRowid);
      const targetTag = idVal ? maskIdcard(idVal) : (phone || String(s.id));
      audit(c.user.username, doCheckin ? '报到' : '新增学生', targetTag, `${name} ${campus || ''} ${klass || '未分班'}`.trim());
      c.emit('students,checkin');
      return { ok: true, student: enrichStudent(s) };
    }},

    { m: 'POST', p: '/api/student/delete', perm: 'student.delete', h: (c) => {
      const s = getStudentScoped(q, c, c.body.id);
      if (s.status !== '已导入') throw new ApiError(400, `仅「已导入」且无业务流水的误录学生允许删除（当前状态：${s.status}）`);
      const tables = ['fee_state', 'fee_log', 'dorm_assign', 'seat_assign', 'supply_state', 'book_state', 'attendance', 'leaves', 'scores', 'departures'];
      for (const tb of tables) {
        if (q.one(`SELECT 1 AS x FROM ${tb} WHERE student_id=? LIMIT 1`, s.id)) {
          throw new ApiError(400, '该学生已有业务记录，不能删除');
        }
      }
      if (q.one("SELECT 1 AS x FROM water_cards WHERE student_id=? AND status='issued' LIMIT 1", s.id)) {
        throw new ApiError(400, '该学生当前持有水卡，请先退卡后再删除');
      }
      for (const tb of ['issues', 'att_report_items', 'water_card_logs']) {
        if (q.one(`SELECT 1 AS x FROM ${tb} WHERE student_id=? LIMIT 1`, s.id)) {
          throw new ApiError(400, '该学生已有业务关联记录（问题/考勤上报/水卡日志），不能删除');
        }
      }
      D.tx(() => {
        q.run('DELETE FROM photos WHERE student_id=?', s.id);
        q.run('DELETE FROM students WHERE id=?', s.id);
      });
      audit(c.user.username, '删除学生', s.idcard ? maskIdcard(s.idcard) : (s.phone || String(s.id)), `${s.name} (id=${s.id})`);
      c.emit('students,checkin');
      return { ok: true };
    }},

    { m: 'POST', p: '/api/students/batch-class', perm: 'student.edit', h: (c) => {
      const ids = Array.isArray(c.body.ids) ? [...new Set(c.body.ids.map(intId).filter(Boolean))] : [];
      if (!ids.length) throw new ApiError(400, '请先勾选学生');
      if (ids.length > 500) throw new ApiError(400, '单次最多批量调整 500 人');
      const klass = String(c.body.class_name || '').trim().slice(0, 40);
      if (klass) {
        const linked = lookupCampusByClass(klass);
        if (!inScope(c.user, klass, linked || undefined)) throw new ApiError(403, `不能调往范围外班级「${klass}」`);
      }
      let updated = 0;
      D.tx(() => {
        for (const id of ids) {
          const s = getStudentScoped(q, c, id);
          if (s.class_name !== klass) {
            const exclDorm = q.one(
              `SELECT d.class_id, COALESCE(cl.name, '') AS dorm_class_name
               FROM dorm_assign da
               JOIN dorms d ON d.id=da.dorm_id
               LEFT JOIN classes cl ON cl.id=d.class_id
               WHERE da.student_id=? AND da.active=1 AND d.class_id IS NOT NULL`,
              s.id
            );
            if (exclDorm && exclDorm.dorm_class_name && exclDorm.dorm_class_name !== klass) {
              throw new ApiError(400, '该学员当前入住班级专属宿舍，请先办理退床或换宿后再调班');
            }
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
      const autoCampus = hasClass && klass ? lookupCampusByClass(klass) : '';
      let effectiveHasCampus = hasCampus;
      if (autoCampus && ((!hasCampus) || (c.body.auto_campus && !campus))) {
        campus = autoCampus;
        effectiveHasCampus = true;
      }
      if (hasClass && klass && !inScope(c.user, klass, effectiveHasCampus ? campus : undefined)) {
        throw new ApiError(403, `不能调往范围外班级「${klass}」`);
      }
      if (effectiveHasCampus && campus && !inScope(c.user, hasClass ? klass : '', campus)) {
        throw new ApiError(403, `不能调往范围外校区「${campus}」`);
      }
      const skipBlocked = !!c.body.skip_blocked;
      let updated = 0;
      const skipped = [];
      D.tx(() => {
        for (const id of ids) {
          const s = getStudentScoped(q, c, id);
          const nextCampus = effectiveHasCampus ? campus : (s.campus || '');
          const nextClass = hasClass
            ? klass
            : (effectiveHasCampus && nextCampus === '' ? '' : (s.class_name || ''));
          try {
            assertStudentPlacementChange(s, nextCampus, nextClass, { checkTuition: true });
          } catch (e) {
            if (skipBlocked && e instanceof ApiError && e.status === 400) {
              skipped.push({ id: s.id, name: s.name, reason: e.message });
              continue;
            }
            throw e;
          }
          if ((s.campus || '') !== nextCampus || (s.class_name || '') !== nextClass) {
            q.run('UPDATE students SET campus=?, class_name=? WHERE id=?', nextCampus, nextClass, s.id);
            updated += 1;
          }
        }
        const desc = [
          effectiveHasCampus ? `校区：${campus || '未分校区'}` : '',
          hasClass || (effectiveHasCampus && campus === '') ? `班级：${klass || '未分班'}` : '',
        ].filter(Boolean).join('，');
        audit(
          c.user.username,
          '批量分校区分班',
          `${ids.length}人`,
          `${desc}（实际变更 ${updated} 人${skipped.length ? `，跳过 ${skipped.length} 人` : ''}）`
        );
      });
      if (updated > 0) c.emit('students');
      return { ok: true, updated, skipped };
    }},

    // ---- 未报到联系跟进清单与记录 ----
    { m: 'GET', p: '/api/students/noshow', perm: ['student.view', 'student.edit', 'report.view'], h: (c) => {
      const reportDate = String(getSettings(q).report_date || '').trim();
      const d = today();
      let daysDiff = null;
      if (reportDate && isValidDateStr(reportDate)) {
        const msToday = Date.parse(`${d}T00:00:00Z`);
        const msRep = Date.parse(`${reportDate}T00:00:00Z`);
        if (Number.isFinite(msToday) && Number.isFinite(msRep)) {
          daysDiff = Math.round((msToday - msRep) / 86400000);
        }
      }
      const sc = scopeSql(c.user, 's.class_name', 's.campus');
      const andSc = sc.clause ? 'AND ' + sc.clause : '';
      const totalAll = q.one(`SELECT COUNT(*) AS n FROM students s WHERE 1=1 ${andSc}`, ...sc.args).n;
      const arrivedTotal = q.one(`SELECT COUNT(*) AS n FROM students s WHERE s.status != '已导入' ${andSc}`, ...sc.args).n;
      const rng = shDayRangeUtc(d);
      const arrivedToday = rng
        ? q.one(`SELECT COUNT(*) AS n FROM students s WHERE s.checkin_at >= ? AND s.checkin_at < ? ${andSc}`, rng.start, rng.end, ...sc.args).n
        : 0;

      const rawUnarrived = q.all(
        `SELECT s.*,
                COALESCE(NULLIF(uf.name,''), s.followup_by, '') AS followup_by_name,
                (SELECT COUNT(*) FROM student_followups sf WHERE sf.student_id=s.id) AS followup_count
         FROM students s
         LEFT JOIN users uf ON uf.username=s.followup_by
         WHERE s.status='已导入' ${andSc}
         ORDER BY s.id ASC`,
        ...sc.args
      );

      const summary = {
        total_all: totalAll,
        arrived_total: arrivedTotal,
        arrived_today: arrivedToday,
        total_unarrived: rawUnarrived.length,
        uncontacted: 0,
        contacting: 0,
        on_time: 0,
        late: 0,
        maybe_quit: 0,
        quit: 0,
      };
      const campusSet = new Set();
      const classSet = new Set();
      const schoolSet = new Set();
      for (const r of rawUnarrived) {
        if (r.campus) campusSet.add(r.campus);
        if (r.class_name) classSet.add(r.class_name);
        if (r.school) schoolSet.add(r.school);
        const fs = String(r.followup_status || '').trim();
        if (!fs) summary.uncontacted += 1;
        else if (fs === '联系中') summary.contacting += 1;
        else if (fs === '按时报到') summary.on_time += 1;
        else if (fs === '晚报到') summary.late += 1;
        else if (fs === '拟退营') summary.maybe_quit += 1;
        else if (fs === '已退报') summary.quit += 1;
      }

      const feeMapAll = new Map();
      if (rawUnarrived.length) {
        const sids = rawUnarrived.map(r => r.id);
        for (let i = 0; i < sids.length; i += 400) {
          const chunk = sids.slice(i, i + 400);
          const fRows = q.all(
            `SELECT student_id, item, paid, amount FROM fee_state WHERE student_id IN (${chunk.map(() => '?').join(',')})`,
            ...chunk
          );
          for (const fr of fRows) {
            let obj = feeMapAll.get(fr.student_id);
            if (!obj) { obj = {}; feeMapAll.set(fr.student_id, obj); }
            obj[fr.item] = { item: fr.item, paid: Number(fr.paid) || 0, amount: Number(fr.amount) || 0 };
          }
        }
      }

      const kwQ = String(c.query.q || '').trim().toLowerCase();
      const cpQ = String(c.query.campus || '').trim();
      const clQ = String(c.query.class_name || '').trim();
      const schQ = String(c.query.school || '').trim();
      const stQ = String(c.query.followup_status || '').trim();

      const STATUS_ORDER = { '': 0, '联系中': 1, '晚报到': 2, '按时报到': 3, '拟退营': 4, '已退报': 5 };
      const list = [];
      for (const r of rawUnarrived) {
        if (cpQ === '__none__' && r.campus) continue;
        if (cpQ && cpQ !== '__none__' && r.campus !== cpQ) continue;
        if (clQ === '__none__' && r.class_name) continue;
        if (clQ && clQ !== '__none__' && r.class_name !== clQ) continue;
        if (schQ && r.school !== schQ) continue;
        const fs = String(r.followup_status || '').trim();
        if (stQ === '__none__' && fs !== '') continue;
        else if (stQ === '__quit__' && fs !== '拟退营' && fs !== '已退报') continue;
        else if (stQ && stQ !== '__none__' && stQ !== '__quit__' && fs !== stQ) continue;
        if (kwQ) {
          const hay = [
            r.name, r.phone, r.contact2_name, r.contact2_phone, r.campus, r.class_name,
            r.school, r.major, r.recruit_director, r.noshow_reason, r.expected_arrival_date, r.expected_arrival_note,
          ].filter(Boolean).join(' ').toLowerCase();
          if (!hay.includes(kwQ)) continue;
        }
        const fm = feeMapAll.get(r.id) || {};
        const paidTotal = Object.values(fm).reduce((acc, v) => acc + (v && Number(v.paid) === 1 ? (Number(v.amount) || 0) : 0), 0);
        const enriched = enrichStudent(r, fm);
        enriched.paid_total = Math.round(paidTotal * 100) / 100;
        enriched.followup_by_name = r.followup_by_name || '';
        enriched.followup_count = Number(r.followup_count) || 0;
        list.push(enriched);
      }

      list.sort((a, b) => {
        const oa = STATUS_ORDER[a.followup_status || ''] ?? 9;
        const ob = STATUS_ORDER[b.followup_status || ''] ?? 9;
        if (oa !== ob) return oa - ob;
        if (a.followup_status === '晚报到' && b.followup_status === '晚报到') {
          const da = a.expected_arrival_date || '9999-99-99';
          const db = b.expected_arrival_date || '9999-99-99';
          if (da !== db) return da.localeCompare(db);
        }
        return Number(a.id) - Number(b.id);
      });

      if (c.query.format === 'xlsx') {
        if (!c.user._system && !c.user.perms.includes('report.export')) {
          throw new ApiError(403, '缺少「导出数据」权限');
        }
        const headers = [
          '姓名', '性别', '本人电话', '家长/第二联系人', '家长电话', '校区', '班级', '生源学校', '招生主管',
          '是否住宿', '意向房型', '缴费状态', '已缴合计(元)', '跟进状态', '预计报到日期', '预计时段/备注',
          '未报到/晚到/退报原因', '最近联系时间', '联系经办人',
        ];
        const rows = list.map(s => [
          s.name, s.sex, s.phone || '', s.contact2_name || '', s.contact2_phone || '',
          s.campus || '未分校区', s.class_name || '未分班', s.school || '', s.recruit_director || '',
          s.lodging || '', s.room_type || '', s.fee_ok ? '已缴齐' : '未缴齐', s.paid_total || 0,
          s.followup_status || '未联系', s.expected_arrival_date || '', s.expected_arrival_note || '',
          s.noshow_reason || '', fmtDT(s.followup_at) || '', s.followup_by_name || s.followup_by || '',
        ]);
        const buf = makeXlsx('未报到跟进', headers, rows);
        c.rawOut(
          200,
          buf,
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          { 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(`未报到跟进_${reportDate || d}.xlsx`)}` }
        );
        return { __done: true };
      }

      return {
        report_date: reportDate,
        today: d,
        days_diff: daysDiff,
        is_report_day: Boolean(reportDate && d === reportDate),
        is_overdue: Boolean(reportDate && d > reportDate),
        summary,
        campuses: [...campusSet].sort((a, b) => a.localeCompare(b, 'zh-CN')),
        classes: [...classSet].sort((a, b) => a.localeCompare(b, 'zh-CN')),
        schools: [...schoolSet].sort((a, b) => a.localeCompare(b, 'zh-CN')),
        students: list,
      };
    }},

    { m: 'POST', p: '/api/student/followup', perm: ['student.edit', 'student.create', 'att.report'], h: (c) => {
      const s = getStudentScoped(q, c, c.body.student_id);
      const ALLOW_FU = new Set(['', '联系中', '按时报到', '晚报到', '拟退营', '已退报']);
      const st = String(c.body.followup_status ?? '').trim();
      if (!ALLOW_FU.has(st)) {
        throw new ApiError(400, '跟进状态无效（支持：未联系/联系中/按时报到/晚报到/拟退营/已退报）');
      }
      let expDate = String(c.body.expected_arrival_date ?? '').trim();
      if (expDate && !isValidDateStr(expDate)) {
        throw new ApiError(400, '预计报到日期格式需为 YYYY-MM-DD');
      }
      let expNote = String(c.body.expected_arrival_note ?? '').trim().slice(0, 80);
      let reason = String(c.body.reason ?? '').trim().slice(0, 200);
      if (st === '') {
        expDate = '';
        expNote = '';
        reason = '';
      } else if (st === '已退报' || st === '拟退营') {
        expDate = '';
        expNote = '';
      }
      const t = now();
      let updated = null;
      let history = [];
      D.tx(() => {
        q.run(
          `UPDATE students
           SET followup_status=?, expected_arrival_date=?, expected_arrival_note=?, noshow_reason=?,
               followup_at=?, followup_by=?
           WHERE id=?`,
          st, expDate, expNote, reason, st ? t : '', st ? c.user.username : '', s.id
        );
        if (st || reason || expDate) {
          q.run(
            `INSERT INTO student_followups(student_id,status,expected_arrival_date,expected_arrival_note,reason,at,by)
             VALUES(?,?,?,?,?,?,?)`,
            s.id, st || '未联系', expDate, expNote, reason, t, c.user.username
          );
        }
        const detailParts = [
          `${s.name}：${st || '重置为未联系'}`,
          expDate || expNote ? `预计报到 ${[expDate, expNote].filter(Boolean).join(' ')}` : '',
          reason ? `原因：${reason}` : '',
        ].filter(Boolean);
        audit(c.user.username, '未报到跟进', String(s.id), detailParts.join(' · '));
        updated = q.one('SELECT * FROM students WHERE id=?', s.id);
        history = q.all(
          `SELECT f.id, f.status, f.expected_arrival_date, f.expected_arrival_note, f.reason, f.at, f.by,
                  COALESCE(NULLIF(u.name,''), f.by, '') AS by_name
           FROM student_followups f
           LEFT JOIN users u ON u.username=f.by
           WHERE f.student_id=?
           ORDER BY f.id DESC LIMIT 30`,
          s.id
        );
      });
      c.emit('students,checkin');
      return { ok: true, student: enrichStudent(updated), history };
    }},

    { m: 'POST', p: '/api/students/report-no/batch', perm: 'student.edit', h: (c) => {
      const mode = String(c.body.mode || '').trim();
      if (!['fill_empty', 'resequence', 'manual'].includes(mode)) {
        throw new ApiError(400, 'mode 必须是 fill_empty、resequence 或 manual');
      }

      const sortSignupOrder = (list) => list.sort((a, b) => {
        const ae = a.signup_at && String(a.signup_at).trim() ? 0 : 1;
        const be = b.signup_at && String(b.signup_at).trim() ? 0 : 1;
        if (ae !== be) return ae - be;
        const sa = String(a.signup_at || '');
        const sb = String(b.signup_at || '');
        if (sa !== sb) return sa.localeCompare(sb);
        return Number(a.id) - Number(b.id);
      });

      if (mode === 'fill_empty') {
        const className = String(c.body.class_name || '').trim().slice(0, 40);
        const campus = String(c.body.campus || '').trim().slice(0, 40);
        const ids = Array.isArray(c.body.student_ids)
          ? [...new Set(c.body.student_ids.map(intId).filter(Boolean))]
          : [];
        if (!className && !ids.length) {
          throw new ApiError(400, '请指定班级或勾选需要生成报到号的学员');
        }
        if (ids.length > 500) throw new ApiError(400, '单次最多处理 500 名学员');
        if (className) {
          const linkedCampus = lookupCampusByClass(className);
          if (!inScope(c.user, className, campus || linkedCampus)) {
            throw new ApiError(403, `班级「${className}」不在你的数据范围内`);
          }
        }
        if (campus && !inScope(c.user, className || '', campus)) {
          throw new ApiError(403, `校区「${campus}」不在你的数据范围内`);
        }

        let updated = 0;
        let skippedExisting = 0;
        let skippedNoClass = 0;
        const items = [];
        D.tx(() => {
          let targets = [];
          if (ids.length) {
            for (const id of ids) {
              const s = getStudentScoped(q, c, id);
              if (s.status === '已离校') continue;
              if (className && (s.class_name || '') !== className) continue;
              if (campus && (s.campus || '') !== campus) continue;
              targets.push(s);
            }
            sortSignupOrder(targets);
          } else {
            const cond = ["status != '已离校'", 'class_name=?'];
            const args = [className];
            if (campus) { cond.push('campus=?'); args.push(campus); }
            targets = q.all(
              `SELECT * FROM students WHERE ${cond.join(' AND ')}
               ORDER BY CASE WHEN signup_at IS NOT NULL AND signup_at != '' THEN 0 ELSE 1 END, signup_at ASC, id ASC`,
              ...args
            );
            for (const s of targets) assertStudentInScope(c.user, s);
          }

          for (const stu of targets) {
            if (String(stu.report_no || '').trim()) {
              skippedExisting += 1;
              continue;
            }
            if (!String(stu.class_name || '').trim()) {
              skippedNoClass += 1;
              continue;
            }
            const rn = generateReportNo(q, stu);
            q.run('UPDATE students SET report_no=? WHERE id=?', rn, stu.id);
            updated += 1;
            items.push({ id: stu.id, name: stu.name, class_name: stu.class_name, report_no: rn });
          }
          audit(
            c.user.username,
            'student.report_no_fill',
            className || `${ids.length}人`,
            `补齐报到号：更新 ${updated} 人，已有跳过 ${skippedExisting} 人，未分班跳过 ${skippedNoClass} 人`
          );
        });
        if (updated > 0) c.emit('students');
        return {
          ok: true,
          updated,
          skipped_existing: skippedExisting,
          skipped_no_class: skippedNoClass,
          items,
        };
      }

      if (mode === 'resequence') {
        const className = String(c.body.class_name || '').trim().slice(0, 40);
        if (!className) throw new ApiError(400, '整班重排报到号必须指定单个班级');
        const clsRow = q.one(
          `SELECT cl.*, COALESCE(cp.name, '') AS campus_name
           FROM classes cl LEFT JOIN campuses cp ON cp.id = cl.campus_id
           WHERE cl.name=?`,
          className
        );
        if (!clsRow) throw new ApiError(404, `找不到班级「${className}」`);
        if (!inScope(c.user, clsRow.name, clsRow.campus_name || '')) {
          throw new ApiError(403, `班级「${clsRow.name}」不在你的数据范围内`);
        }
        const classCode = String(clsRow.class_code || '').trim().slice(0, 20);
        const items = [];
        D.tx(() => {
          const targets = q.all(
            `SELECT * FROM students
             WHERE status != '已离校' AND class_name=?
             ORDER BY CASE WHEN signup_at IS NOT NULL AND signup_at != '' THEN 0 ELSE 1 END, signup_at ASC, id ASC`,
            clsRow.name
          );
          for (const stu of targets) assertStudentInScope(c.user, stu);
          const planned = targets.map((stu, idx) => {
            const nameStr = String(stu.name || '').trim();
            const surname = nameStr ? Array.from(nameStr)[0] : '';
            const rn = `${classCode}${String(idx + 1).padStart(3, '0')}${surname}`;
            return { stu, rn };
          });
          for (const { rn } of planned) {
            const conflict = q.one(
              "SELECT id, name FROM students WHERE status != '已离校' AND report_no=? AND class_name != ? LIMIT 1",
              rn, clsRow.name
            );
            if (conflict) {
              throw new ApiError(409, `报到号重复：${rn}（已被其他班级学员「${conflict.name}」占用）`, 'DUPLICATE_REPORT_NO');
            }
          }
          for (const { stu, rn } of planned) {
            q.run('UPDATE students SET report_no=? WHERE id=?', rn, stu.id);
            items.push({ id: stu.id, name: stu.name, report_no: rn });
          }
          audit(
            c.user.username,
            'student.report_no_resequence',
            clsRow.name,
            `整班重排报到号：class_code=${classCode || '(空)'}，共 ${items.length} 人`
          );
        });
        if (items.length > 0) c.emit('students');
        return { ok: true, updated: items.length, class_code: classCode, items };
      }

      // mode === 'manual'
      const rawItems = Array.isArray(c.body.items) ? c.body.items : [];
      if (!rawItems.length) throw new ApiError(400, '请提交要修改的报到号列表');
      if (rawItems.length > 500) throw new ApiError(400, '单次最多手工修改 500 条报到号');
      const entries = [];
      const seenIds = new Set();
      const seenNos = new Set();
      for (const it of rawItems) {
        if (!it || typeof it !== 'object') throw new ApiError(400, '列表项格式无效');
        const id = intId(it.id);
        if (!id) throw new ApiError(400, '存在无效的学员 ID');
        if (seenIds.has(id)) throw new ApiError(400, `提交列表中存在重复的学员 ID（${id}）`);
        seenIds.add(id);
        const rn = String(it.report_no ?? '').trim().slice(0, 40);
        if (rn) {
          if (seenNos.has(rn)) {
            throw new ApiError(409, `报到号重复：${rn}（本次提交内重复）`, 'DUPLICATE_REPORT_NO');
          }
          seenNos.add(rn);
        }
        entries.push({ id, report_no: rn });
      }
      let updated = 0;
      D.tx(() => {
        const targets = [];
        for (const e of entries) {
          const s = getStudentScoped(q, c, e.id);
          if (s.status === '已离校') {
            throw new ApiError(400, `学员「${s.name}」已离校，不可修改报到号`);
          }
          targets.push({ stu: s, report_no: e.report_no });
        }
        const idList = entries.map(e => e.id);
        const ph = idList.map(() => '?').join(',');
        for (const t of targets) {
          if (!t.report_no) continue;
          const conflict = q.one(
            `SELECT id, name FROM students WHERE status != '已离校' AND report_no=? AND id NOT IN (${ph}) LIMIT 1`,
            t.report_no, ...idList
          );
          if (conflict) {
            throw new ApiError(409, `报到号重复：${t.report_no}（已被「${conflict.name}」占用）`, 'DUPLICATE_REPORT_NO');
          }
        }
        for (const t of targets) {
          if (String(t.stu.report_no || '') !== t.report_no) {
            q.run('UPDATE students SET report_no=? WHERE id=?', t.report_no, t.stu.id);
            updated += 1;
          }
        }
        audit(
          c.user.username,
          'student.report_no_manual',
          `${entries.length}人`,
          `手工调整报到号：实际更新 ${updated} 人`
        );
      });
      if (updated > 0) c.emit('students');
      return { ok: true, updated };
    }},

    { m: 'GET', p: '/api/students/template', perm: 'student.import', raw: () => {
      const fields = getStudentFields(q);
      const customImport = fields.filter(f => !f.is_builtin && f.category === 'import' && f.rule !== 'closed');
      const headers = [
        '姓名', '课型', '性别', '民族', '学校', '班级（生源学校）', '原专业', '年级', '报考专业',
        '本人电话', '家长电话', '学费', '报名时间', '招生主管', '面授定金（元）', '是否住宿', '房型', '住宿费金额', '面授审查', '班级',
        ...customImport.map(f => f.label),
      ];
      const sample1 = [
        '张三', '全年集训', '男', '汉族', '河北医科大学', '24护理3班', '护理', '2026届', '护理学/助产学',
        '13800000001', '13900000001', '已交清', '2026-06-01', '王主管', '500', '住宿', '6人间', '1800', '定金住宿费已交', '护理1班',
        ...customImport.map(f => (f.options && f.options[0]) || ''),
      ];
      const sample2 = [
        '李四', '半年集训', '女', '汉族', '邢台医学院', '24临床1班', '临床医学', '2026届', '临床医学',
        '13800000002', '13900000002', '未交清', '2026-06-02', '李主管', '0', '走读', '', '', '', '临床1班',
        ...customImport.map(f => (f.options && f.options[0]) || ''),
      ];
      return {
        text: makeXlsx([headers, sample1, sample2], '学生'),
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        download: '学生导入模板.xlsx',
      };
    }},

    { m: 'POST', p: '/api/students/import/preview', perm: 'student.import', h: (c) => {
      const rawRows = parseSpreadsheet(c.body.filename, c.body.b64);
      if (!rawRows.length) throw new ApiError(400, '文件是空的');
      const norm = normalizeTableRows(rawRows);
      const headers = norm.headers;
      const fields = getStudentFields(q);
      const aliases = buildImportFieldAliases(fields);
      const find = (names) => headers.findIndex(h => names.includes(h));
      const autoMap = {};
      for (const [k, names] of Object.entries(aliases)) {
        autoMap[k] = find(names);
      }
      autoMap.tuition = autoMap.tuition_status;
      const customFields = fields.filter(f => !f.is_builtin && f.rule !== 'closed');
      for (const cf of customFields) {
        autoMap[cf.key] = find([cf.label, cf.key]);
      }
      return {
        headers,
        sampleRows: norm.dataRows.slice(0, 10).map(r => headers.map((_, i) => String((r && r[i]) ?? ''))),
        totalRows: norm.dataRows.length,
        mergedSubHeader: norm.mergedSubHeader,
        skippedBannerRows: norm.skippedBannerRows,
        customFields,
        autoMap,
        lodgingStandards: getLodgingStandards(q),
      };
    }},

    { m: 'POST', p: '/api/students/import', perm: 'student.import', audit: '导入学生', h: (c) => {
      const rawRows = parseSpreadsheet(c.body.filename, c.body.b64);
      if (!rawRows.length) throw new ApiError(400, '文件是空的');
      const norm = normalizeTableRows(rawRows);
      const header = norm.headers;
      const dataRows = norm.dataRows;
      if (dataRows.length > 5000) throw new ApiError(400, '单次最多导入 5000 名学生，请拆分为多批上传');
      const fields = getStudentFields(q);
      const aliases = buildImportFieldAliases(fields);
      const mp = c.body.map && typeof c.body.map === 'object' ? c.body.map : null;
      const col = (k) => strictColIdx(mp, k, header, aliases[k] || []);
      const iReportNo = col('report_no');
      const iCourse = col('course_type');
      const iName = col('name');
      const iId = col('idcard');
      const iSex = col('sex');
      const iEthnicity = col('ethnicity');
      const iSchool = col('school');
      const iSourceClass = col('source_class');
      const iOrigMajor = col('orig_major');
      const iGrade = col('grade');
      const iPhone = col('phone');
      const iCampus = col('campus');
      const iClass = col('class_name');
      const iC2Name = col('contact2_name');
      const iC2Phone = col('contact2_phone');
      const iMajor = col('major');
      const iRecruitDirector = col('recruit_director');
      const iHealth = col('health_status');
      const iRequests = col('requests');
      const iSignup = col('signup_at');
      const iTuition = (mp && mp.tuition !== undefined && mp.tuition !== '' && mp.tuition !== null)
        ? strictColIdx(mp, 'tuition', header, aliases.tuition_status)
        : col('tuition_status');
      const iFaceDeposit = col('face_deposit');
      const iLodging = col('lodging');
      const iRoomType = col('room_type');
      const iStayDays = col('stay_days');
      const iLodgingFee = col('lodging_fee_target');
      const iFaceAudit = col('face_audit');
      const lodgingStandards = getLodgingStandards(q);
      const customFields = fields.filter(f => !f.is_builtin && f.rule !== 'closed');
      const customCols = customFields.map(cf => ({
        field: cf,
        idx: strictColIdx(mp, cf.key, header, [cf.label, cf.key]),
      }));
      if (iId < 0 && iPhone < 0) throw new ApiError(400, '表头至少需要包含「身份证号」或「手机号」列');
      const defCampus = String(c.body.default_campus || '').trim().slice(0, 40);
      const defClass = String(c.body.default_class || '').trim().slice(0, 40);
      const forceClass = !!c.body.force_class;
      if ((defClass || defCampus) && !inScope(c.user, defClass, defCampus || undefined)) {
        throw new ApiError(403, `默认班级或校区「${defCampus || '未分校区'}${defClass ? ' ' + defClass : ''}」不在你的数据范围内`);
      }
      const dupMode = c.body.dup_mode === 'update' ? 'update' : 'skip';
      const dryRun = !!c.body.dry_run;
      const errors = [];
      const errorRows = [];
      const lodgingWarnings = [];
      const lodgingSummaryMap = new Map();
      const importedIds = [];
      const seenId = new Set();
      const seenPhoneName = new Set();
      let okN = 0;
      let updatedN = 0;
      const cleanPhone = (v) => String(v ?? '').replace(/[\s-]+/g, '').trim();
      const pushErr = (rowNo, msg, rawRow) => {
        errors.push({ row: rowNo, msg });
        if (errorRows.length < 2000) errorRows.push([rowNo, msg, ...(Array.isArray(rawRow) ? rawRow.slice(0, 20) : [])]);
      };
      const syncImportFees = (stuId, lodgingVal, tuitionParsed, lodgingFeeTarget, faceAuditParsed, ts) => {
        if (tuitionParsed) {
          const oldT = q.one("SELECT amount, paid FROM fee_state WHERE student_id=? AND item='学费'", stuId);
          const amt = oldT ? Number(oldT.amount) || 0 : 0;
          q.run(
            `INSERT INTO fee_state(student_id,item,amount,paid,method,at,by) VALUES(?,?,?,?,?,?,?)
             ON CONFLICT(student_id,item) DO UPDATE SET paid=MAX(fee_state.paid, excluded.paid), at=CASE WHEN excluded.paid > fee_state.paid THEN excluded.at ELSE fee_state.at END, by=CASE WHEN excluded.paid > fee_state.paid THEN excluded.by ELSE fee_state.by END`,
            stuId, '学费', amt, tuitionParsed.paid, '导入同步', ts, c.user.username
          );
        }
        if (lodgingVal !== '走读') {
          if (faceAuditParsed && faceAuditParsed.lodging_paid !== null) {
            const oldL = q.one("SELECT amount FROM fee_state WHERE student_id=? AND item='住宿费'", stuId);
            const amt = lodgingFeeTarget > 0 ? lodgingFeeTarget : (oldL ? Number(oldL.amount) || 0 : 0);
            q.run(
              `INSERT INTO fee_state(student_id,item,amount,paid,method,at,by) VALUES(?,?,?,?,?,?,?)
               ON CONFLICT(student_id,item) DO UPDATE SET amount=CASE WHEN excluded.amount>0 THEN excluded.amount ELSE fee_state.amount END, paid=MAX(fee_state.paid, excluded.paid), at=CASE WHEN excluded.paid > fee_state.paid THEN excluded.at ELSE fee_state.at END, by=CASE WHEN excluded.paid > fee_state.paid THEN excluded.by ELSE fee_state.by END`,
              stuId, '住宿费', amt, faceAuditParsed.lodging_paid, '导入同步', ts, c.user.username
            );
          } else if (lodgingFeeTarget > 0) {
            q.run(
              `INSERT INTO fee_state(student_id,item,amount,paid,method,at,by) VALUES(?,?,?,?,?,?,?)
               ON CONFLICT(student_id,item) DO UPDATE SET amount=excluded.amount, at=excluded.at, by=excluded.by`,
              stuId, '住宿费', lodgingFeeTarget, 0, '导入同步', ts, c.user.username
            );
          }
        }
      };
      const exec = () => {
        const t = now();
        for (let r = 0; r < dataRows.length; r++) {
          const rowNo = norm.headerRowIdx + (norm.mergedSubHeader ? 2 : 1) + r + 1;
          const rawRow = dataRows[r] || [];
          const reportNo = iReportNo >= 0 ? String(rawRow[iReportNo] ?? '').trim().slice(0, 40) : '';
          const courseType = iCourse >= 0 ? String(rawRow[iCourse] ?? '').trim().slice(0, 40) : '';
          const name = iName >= 0 ? String(rawRow[iName] ?? '').trim().slice(0, 50) : '';
          const idRaw = iId >= 0 ? String(rawRow[iId] ?? '').trim() : '';
          const phone = iPhone >= 0 ? cleanPhone(rawRow[iPhone]) : '';
          const sexRaw = iSex >= 0 ? String(rawRow[iSex] ?? '').trim().replace(/生$/, '') : '';
          const ethnicity = iEthnicity >= 0 ? String(rawRow[iEthnicity] ?? '').trim().slice(0, 20) : '';
          const school = iSchool >= 0 ? String(rawRow[iSchool] ?? '').trim().slice(0, 80) : '';
          const sourceClass = iSourceClass >= 0 ? String(rawRow[iSourceClass] ?? '').trim().slice(0, 60) : '';
          const origMajor = iOrigMajor >= 0 ? String(rawRow[iOrigMajor] ?? '').trim().slice(0, 60) : '';
          const grade = iGrade >= 0 ? String(rawRow[iGrade] ?? '').trim().slice(0, 30) : '';
          const c2Name = iC2Name >= 0 ? String(rawRow[iC2Name] ?? '').trim().slice(0, 50) : '';
          const c2Phone = iC2Phone >= 0 ? cleanPhone(rawRow[iC2Phone]).slice(0, 40) : '';
          const major = iMajor >= 0 ? String(rawRow[iMajor] ?? '').trim().slice(0, 60) : '';
          const recruitDirector = iRecruitDirector >= 0 ? String(rawRow[iRecruitDirector] ?? '').trim().slice(0, 40) : '';
          const healthStatus = iHealth >= 0 ? String(rawRow[iHealth] ?? '').trim().slice(0, 200) : '';
          const requests = iRequests >= 0 ? String(rawRow[iRequests] ?? '').trim().slice(0, 300) : '';
          const signupAt = iSignup >= 0 ? normalizeDateToIso(rawRow[iSignup]) : '';
          const tuitionParsed = iTuition >= 0 ? parseTuitionCell(rawRow[iTuition]) : null;
          const faceDepositRaw = iFaceDeposit >= 0 ? String(rawRow[iFaceDeposit] ?? '').trim() : '';
          const faceDeposit = iFaceDeposit >= 0 ? parseOptionalMoney(faceDepositRaw) : 0;
          const rawRoomTypeCell = iRoomType >= 0 ? String(rawRow[iRoomType] ?? '').trim() : '';
          const rawLodgingFeeCell = iLodgingFee >= 0 ? parseOptionalMoney(rawRow[iLodgingFee]) : 0;
          const rawStayDaysCell = iStayDays >= 0 ? rawRow[iStayDays] : 0;
          const faceAuditParsed = iFaceAudit >= 0 ? parseFaceAuditCell(rawRow[iFaceAudit]) : null;
          const faceAudit = faceAuditParsed ? faceAuditParsed.face_audit : '';
          let lodging = iLodging >= 0 ? parseLodgingVal(rawRow[iLodging]) : '';
          const lodgingResolved = resolveLodgingInfo(rawRoomTypeCell, rawLodgingFeeCell, rawStayDaysCell, lodgingStandards);
          const roomType = lodging === '走读' ? '' : lodgingResolved.room_type;
          const stayDays = lodging === '走读' ? 0 : lodgingResolved.stay_days;
          const lodgingFeeTarget = lodging === '走读' ? 0 : lodgingResolved.amount;
          if (!lodging && (roomType || stayDays > 0 || lodgingFeeTarget > 0 || faceAudit)) {
            lodging = '住宿';
          }
          const rowExtra = {};
          for (const { field, idx } of customCols) {
            if (idx >= 0) {
              const v = String(rawRow[idx] ?? '').trim().slice(0, 300);
              if (v !== '') rowExtra[field.key] = v;
            }
          }
          const campus = forceClass
            ? defCampus
            : ((iCampus >= 0 ? String(rawRow[iCampus] ?? '').trim().slice(0, 40) : '') || defCampus);
          const klass = forceClass
            ? defClass
            : ((iClass >= 0 ? String(rawRow[iClass] ?? '').trim().slice(0, 40) : '') || defClass);
          if (!name && !idRaw && !phone) continue;
          if (!name) { pushErr(rowNo, '缺姓名', rawRow); continue; }
          if (phone && !/^1\d{10}$/.test(phone)) { pushErr(rowNo, `手机号「${phone}」格式不对`, rawRow); continue; }
          if (c2Phone && !/^\d{7,15}$/.test(c2Phone)) { pushErr(rowNo, `第二联系人电话「${c2Phone}」格式不对`, rawRow); continue; }

          let finalId = '';
          let finalSex = '';
          if (idRaw) {
            const chk = checkIdcard(idRaw);
            if (!chk.ok) { pushErr(rowNo, chk.why, rawRow); continue; }
            finalId = chk.id;
            finalSex = chk.sex;
            if (seenId.has(finalId)) { pushErr(rowNo, '文件内身份证号重复', rawRow); continue; }
            seenId.add(finalId);
          } else {
            if (!/^1\d{10}$/.test(phone)) { pushErr(rowNo, '无身份证号时必须填写合法 11 位手机号', rawRow); continue; }
            if (sexRaw !== '男' && sexRaw !== '女') { pushErr(rowNo, '无身份证号时性别必须填「男」或「女」', rawRow); continue; }
            finalSex = sexRaw;
            const pk = `${phone}\0${name}`;
            if (seenPhoneName.has(pk)) { pushErr(rowNo, '文件内手机号+姓名重复', rawRow); continue; }
            seenPhoneName.add(pk);
          }

          const missingReq = findMissingRequiredFields(fields, 'import', {
            name, course_type: courseType, sex: finalSex, ethnicity, school, source_class: sourceClass, orig_major: origMajor,
            grade, major, phone, contact2_phone: c2Phone, signup_at: signupAt, recruit_director: recruitDirector,
            lodging, room_type: roomType, face_deposit: faceDeposit,
            _face_deposit_empty: !faceDepositRaw, face_audit: faceAudit,
          }, rowExtra, { skipPhoneIfIdcard: true, hasIdcard: !!finalId, noPhoneCol: iPhone < 0 });
          if (missingReq.length) {
            pushErr(rowNo, `缺必填项：${missingReq.join('、')}`, rawRow);
            continue;
          }

          if (!inScope(c.user, klass, campus)) {
            pushErr(rowNo, `班级或校区「${klass || campus || '未分校区'}」不在你的数据范围内`, rawRow);
            continue;
          }
          if (lodging !== '走读') {
            if (lodgingResolved.warning) {
              lodgingWarnings.push({
                row: rowNo,
                name,
                raw_room_type: rawRoomTypeCell,
                amount: lodgingFeeTarget,
                room_type: roomType,
                stay_days: stayDays,
                msg: lodgingResolved.warning,
              });
            }
            const tag = formatLodgingTag(roomType, stayDays);
            if (tag) {
              lodgingSummaryMap.set(tag, (lodgingSummaryMap.get(tag) || 0) + 1);
            }
          }
          const exist = finalId
            ? q.one("SELECT id, idcard, campus, class_name, phone, status, name, lodging, extra_json FROM students WHERE idcard=? AND idcard != ''", finalId)
            : q.one("SELECT id, idcard, campus, class_name, phone, status, name, lodging, extra_json FROM students WHERE idcard='' AND phone=? AND name=?", phone, name);
          if (exist) {
            if (dupMode === 'update') {
              if (!inScope(c.user, exist.class_name, exist.campus)) { pushErr(rowNo, '已有学生不在你的数据范围内，无法更新', rawRow); continue; }
              if (exist.status === '已离校') { pushErr(rowNo, '已离校学员不允许通过导入覆盖信息', rawRow); continue; }
              const nextCamp = campus || (exist.campus || '');
              const nextCls = klass || (exist.class_name || '');
              let activeDorm = null;
              try { activeDorm = assertStudentPlacementChange(exist, nextCamp, nextCls); }
              catch (pe) { pushErr(rowNo, pe.message, rawRow); continue; }
              if (lodging === '走读' && activeDorm) {
                pushErr(rowNo, '该学员当前已分配宿舍，请先办理退床后再改为「走读」', rawRow);
                continue;
              }
              if (!dryRun) {
                const mergedExtra = cleanExtraObject(rowExtra, exist.extra_json);
                q.run(
                  `UPDATE students SET
                     phone=COALESCE(NULLIF(?, ''), phone),
                     campus=COALESCE(NULLIF(?, ''), campus),
                     class_name=COALESCE(NULLIF(?, ''), class_name),
                     report_no=COALESCE(NULLIF(?, ''), report_no),
                     course_type=COALESCE(NULLIF(?, ''), course_type),
                     ethnicity=COALESCE(NULLIF(?, ''), ethnicity),
                     school=COALESCE(NULLIF(?, ''), school),
                     source_class=COALESCE(NULLIF(?, ''), source_class),
                     orig_major=COALESCE(NULLIF(?, ''), orig_major),
                     grade=COALESCE(NULLIF(?, ''), grade),
                     contact2_name=COALESCE(NULLIF(?, ''), contact2_name),
                     contact2_phone=COALESCE(NULLIF(?, ''), contact2_phone),
                     major=COALESCE(NULLIF(?, ''), major),
                     recruit_director=COALESCE(NULLIF(?, ''), recruit_director),
                     health_status=COALESCE(NULLIF(?, ''), health_status),
                     requests=COALESCE(NULLIF(?, ''), requests),
                     lodging=COALESCE(NULLIF(?, ''), lodging),
                     room_type=COALESCE(NULLIF(?, ''), room_type),
                     stay_days=CASE WHEN ? > 0 THEN ? ELSE stay_days END,
                     lodging_fee_target=CASE WHEN ? > 0 THEN ? ELSE lodging_fee_target END,
                     face_deposit=CASE WHEN ? > 0 THEN ? ELSE face_deposit END,
                     face_audit=COALESCE(NULLIF(?, ''), face_audit),
                     extra_json=?,
                     signup_at=CASE WHEN signup_at IS NULL OR signup_at='' THEN ? ELSE signup_at END
                   WHERE id=?`,
                  phone, campus, klass, reportNo, courseType, ethnicity, school, sourceClass, origMajor, grade,
                  c2Name, c2Phone, major, recruitDirector, healthStatus, requests,
                  lodging, roomType, stayDays, stayDays, lodgingFeeTarget, lodgingFeeTarget, faceDeposit, faceDeposit, faceAudit,
                  JSON.stringify(mergedExtra), signupAt, exist.id
                );
                syncImportFees(exist.id, lodging || exist.lodging || '', tuitionParsed, lodgingFeeTarget, faceAuditParsed, t);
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
              `INSERT INTO students(idcard,name,sex,phone,campus,class_name,report_no,course_type,ethnicity,school,source_class,orig_major,grade,contact2_name,contact2_phone,major,recruit_director,health_status,requests,lodging,room_type,stay_days,lodging_fee_target,face_deposit,face_audit,extra_json,signup_at,status,created_at,created_by)
               VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
              finalId, name, finalSex, phone, campus, klass, reportNo, courseType, ethnicity, school, sourceClass, origMajor, grade,
              c2Name, c2Phone, major, recruitDirector, healthStatus, requests,
              lodging, roomType, stayDays, lodgingFeeTarget, faceDeposit, faceAudit, JSON.stringify(rowExtra),
              signupAt, '已导入', t, c.user.username
            );
            const newId = Number(ins.lastInsertRowid);
            syncImportFees(newId, lodging, tuitionParsed, lodgingFeeTarget, faceAuditParsed, t);
            if (importedIds.length < 500) importedIds.push(newId);
          }
          okN += 1;
        }
      };
      const IMPORT_ROLLBACK_ERR = Symbol('IMPORT_ROLLBACK');
      if (dryRun) {
        exec();
      } else {
        try {
          D.tx(() => {
            exec();
            if (errors.length > 0) throw IMPORT_ROLLBACK_ERR;
          });
        } catch (err) {
          if (err !== IMPORT_ROLLBACK_ERR) throw err;
        }
      }
      const blocked = errors.length > 0;
      if (!dryRun && !blocked && (okN > 0 || updatedN > 0)) c.emit('students,fees');
      return {
        dry_run: dryRun,
        blocked,
        ok: (!dryRun && blocked) ? 0 : okN,
        updated: (!dryRun && blocked) ? 0 : updatedN,
        valid_ok: okN,
        valid_updated: updatedN,
        importedIds: (!dryRun && blocked) ? [] : importedIds,
        mergedSubHeader: norm.mergedSubHeader, skippedBannerRows: norm.skippedBannerRows,
        lodging_warnings: lodgingWarnings,
        lodging_summary: [...lodgingSummaryMap.entries()].map(([label, count]) => ({ label, count })).sort((a, b) => a.label.localeCompare(b.label, 'zh-CN')),
        errors, errorHeaders: ['原行号', '错误原因', ...header.slice(0, 20)], errorRows, total: dataRows.length,
        ...(!dryRun && blocked ? { msg: `发现 ${errors.length} 行错误，不允许导入（0 人入库），请修正表格后重新导入` } : {}),
      };
    }},

    { m: 'POST', p: '/api/student/detail', perm: 'student.view', h: (c) => {
      const s = getStudentScoped(q, c, c.body.id);
      const canSeeFees = c.user._system || ['fee.record', 'fee.edit', 'fee.override', 'deposit.refund', 'depart.process', 'report.view'].some(p => c.user.perms.includes(p));
      const canSeeDepSign = c.user._system || ['depart.process', 'deposit.refund', 'report.view'].some(p => c.user.perms.includes(p));
      const fees = canSeeFees
        ? q.all(
            `SELECT fs.*, COALESCE(NULLIF(u.name,''), fs.by, '') AS by_name
             FROM fee_state fs LEFT JOIN users u ON u.username = fs.by
             WHERE fs.student_id=? ORDER BY fs.item`,
            s.id
          )
        : [];
      const daRaw = q.one(
        `SELECT da.id, da.dorm_id, da.bed_no, da.at, da.by, da.override_reason,
                COALESCE(NULLIF(u.name,''), da.by, '') AS by_name,
                d.campus, d.building, d.floor, d.room, d.sex, d.beds, d.bed_names,
                d.class_id, COALESCE(cl.name, '') AS class_name
         FROM dorm_assign da
         JOIN dorms d ON d.id=da.dorm_id
         LEFT JOIN classes cl ON cl.id=d.class_id
         LEFT JOIN users u ON u.username=da.by
         WHERE da.student_id=? AND da.active=1`,
        s.id
      );
      let da = null;
      if (daRaw) {
        const bedNo = Number(daRaw.bed_no) || 0;
        const bedName = bedNo > 0 ? (normalizeBedNames(daRaw.bed_names, daRaw.beds)[bedNo - 1] || `${bedNo}号床`) : '';
        da = { ...daRaw, bed_no: bedNo, bed_name: bedName, class_id: daRaw.class_id || null };
        delete da.bed_names;
        delete da.beds;
      }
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
      const depRaw = q.one(
        `SELECT dp.*, COALESCE(NULLIF(u.name,''), dp.by, '') AS by_name
         FROM departures dp LEFT JOIN users u ON u.username=dp.by
         WHERE dp.student_id=?`,
        s.id
      );
      const dep = depRaw && !canSeeDepSign ? { ...depRaw, sign_png: '' } : depRaw;
      const scores = c.user.perms.includes('score.view')
        ? q.all(
            `SELECT sc.exam, sc.subject, sc.value, sc.at, sc.by, COALESCE(NULLIF(u.name,''), sc.by, '') AS by_name
             FROM scores sc LEFT JOIN users u ON u.username=sc.by
             WHERE sc.student_id=? ORDER BY sc.exam, sc.subject`,
            s.id
          )
        : undefined;
      const feeLog = canSeeFees
        ? q.all(
            `SELECT fl.*, COALESCE(NULLIF(u.name,''), fl.by, '') AS by_name
             FROM fee_log fl LEFT JOIN users u ON u.username=fl.by
             WHERE fl.student_id=? ORDER BY fl.id DESC LIMIT 60`,
            s.id
          )
        : [];
      const dormHistory = q.all(
        `SELECT da.id, da.dorm_id, da.bed_no, da.at, da.by, da.active, da.override_reason,
                COALESCE(NULLIF(u.name,''), da.by, '') AS by_name,
                d.building, d.floor, d.room
         FROM dorm_assign da
         LEFT JOIN dorms d ON d.id=da.dorm_id
         LEFT JOIN users u ON u.username=da.by
         WHERE da.student_id=? ORDER BY da.id DESC LIMIT 30`,
        s.id
      );
      const phRow = q.one('SELECT taken_at FROM photos WHERE student_id=?', s.id);
      const mask = s.idcard ? maskIdcard(s.idcard) : '';
      // 严格限定学员关联动作白名单，避免班级/校区/教室/岗位/员工等其他实体的同自增 ID 日志串入学员个人轨迹
      const STU_AUDIT_ACTIONS = [
        '报到', '报到确认', '撤销报到', '新生建档', '新增学生', '编辑学生', '删除学生', '导入学生',
        '批量改状态', '批量分班', '批量归属校区', '批量生成报到号',
        '缴费登记', '批量缴费登记', '特批放行',
        '宿舍分配', '宿舍退床', '同房换床', '宿舍调换', '特批分宿', '特批调宿', 'dorm.room_type_mismatch',
        '物资登记', '批量物资登记', '物资收回', '物资一键收回', '撤销物资收回', '特批领物资',
        '发书', '批量发书', '特批发书',
        '水卡绑定发卡', '校园卡绑定发卡', '水卡退回', '校园卡退回', '水卡状态变更', '校园卡状态变更',
        '分配座位', '取消座位', '互换座位', '按报名顺序排座',
        '刷卡打卡', '补卡', '批量补卡', '登记请假', '修改请假', '销假', '撤销请假', '导入成绩',
        '离校开始', '批量离校开始', '离校查房交接', '卫生检查', '退押金', '退押金扣款调整', '取消离校',
        '发送报到短信', '流水撤销修正', '未报到跟进',
      ];
      const actPlaceholders = STU_AUDIT_ACTIONS.map(() => '?').join(',');
      const stuAudit = c.user.perms.includes('audit.view')
        ? (mask
            ? q.all(
                `SELECT a.id, a.at, a.user, COALESCE(NULLIF(u.name,''), a.user, '') AS user_name, a.action, a.target, a.detail
                 FROM audit a LEFT JOIN users u ON u.username=a.user
                 WHERE a.target=? OR (a.target=? AND a.action IN (${actPlaceholders}))
                 ORDER BY a.id DESC LIMIT 20`,
                mask, String(s.id), ...STU_AUDIT_ACTIONS
              )
            : q.all(
                `SELECT a.id, a.at, a.user, COALESCE(NULLIF(u.name,''), a.user, '') AS user_name, a.action, a.target, a.detail
                 FROM audit a LEFT JOIN users u ON u.username=a.user
                 WHERE (a.target=? AND ? != '') OR (a.target=? AND a.action IN (${actPlaceholders}))
                 ORDER BY a.id DESC LIMIT 20`,
                s.phone || '', s.phone || '', String(s.id), ...STU_AUDIT_ACTIONS
              ))
        : undefined;
      const seat = q.one(
        `SELECT sa.seat_id, sa.classroom_id, sa.at, sa.by,
                cs.seat_no, cs.zone AS seat_zone, cs.r, cs.c,
                cr.name AS classroom_name, cr.location AS classroom_location, cr.campus AS classroom_campus
         FROM seat_assign sa
         JOIN classroom_seats cs ON cs.id=sa.seat_id
         JOIN classrooms cr ON cr.id=sa.classroom_id
         WHERE sa.student_id=? AND sa.active=1`,
        s.id
      ) || null;
      const waterCard = q.one(
        `SELECT id, card_no, campus, status, issued_at, issued_by, note
         FROM water_cards WHERE student_id=? AND status='issued'`,
        s.id
      ) || null;
      const followups = q.all(
        `SELECT f.id, f.status, f.expected_arrival_date, f.expected_arrival_note, f.reason, f.at, f.by,
                COALESCE(NULLIF(u.name,''), f.by, '') AS by_name
         FROM student_followups f
         LEFT JOIN users u ON u.username=f.by
         WHERE f.student_id=?
         ORDER BY f.id DESC LIMIT 30`,
        s.id
      );
      const stuDetail = enrichStudent(s);
      stuDetail.water_card_id = waterCard ? waterCard.id : 0;
      stuDetail.water_card_no = waterCard ? waterCard.card_no : '';
      return {
        student: stuDetail,
        followups,
        fees,
        fee_log: feeLog,
        dorm: da || null,
        dorm_history: dormHistory,
        seat,
        water_card: waterCard,
        supplies,
        books,
        leaves,
        att,
        departure: dep || null,
        scores,
        audit: stuAudit,
        fee_ok: stuDetail.fee_ok,
        tuition_paid: stuDetail.tuition_paid,
        lodging_exempt: stuDetail.lodging_exempt,
        lodging_paid: stuDetail.lodging_paid,
        arrears_tags: stuDetail.arrears_tags,
        has_photo: !!phRow,
        photo_at: phRow ? phRow.taken_at : '',
      };
    }},

    { m: 'POST', p: '/api/student/edit', perm: 'student.edit', h: (c) => {
      const s = getStudentScoped(q, c, c.body.id);
      const name = c.body.name !== undefined ? String(c.body.name).trim().slice(0, 50) : s.name;
      const phone = c.body.phone !== undefined ? String(c.body.phone).trim() : s.phone;
      let campus = c.body.campus !== undefined ? String(c.body.campus).trim().slice(0, 40) : (s.campus || '');
      const klass = c.body.class_name !== undefined ? String(c.body.class_name).trim().slice(0, 40) : s.class_name;
      const contact2Name = c.body.contact2_name !== undefined ? String(c.body.contact2_name || '').trim().slice(0, 50) : (s.contact2_name || '');
      const contact2Phone = c.body.contact2_phone !== undefined ? String(c.body.contact2_phone || '').trim() : (s.contact2_phone || '');
      const major = c.body.major !== undefined ? String(c.body.major || '').trim().slice(0, 60) : (s.major || '');
      const origMajor = c.body.orig_major !== undefined ? String(c.body.orig_major || '').trim().slice(0, 60) : (s.orig_major || '');
      const sourceClass = c.body.source_class !== undefined ? String(c.body.source_class || '').trim().slice(0, 60) : (s.source_class || '');
      const recruitDirector = c.body.recruit_director !== undefined ? String(c.body.recruit_director || '').trim().slice(0, 40) : (s.recruit_director || '');
      const lodging = c.body.lodging !== undefined ? parseLodgingVal(c.body.lodging, { strict: true }) : (s.lodging || '');
      const parsedUpdRt = c.body.room_type !== undefined
        ? parseRoomTypeAndDays(c.body.room_type, c.body.stay_days !== undefined ? c.body.stay_days : s.stay_days)
        : { room_type: s.room_type || '', stay_days: c.body.stay_days !== undefined ? parseStayDaysVal(c.body.stay_days) : (Number(s.stay_days) || 0) };
      const roomType = lodging === '走读' ? '' : parsedUpdRt.room_type;
      const stayDays = lodging === '走读' ? 0 : (c.body.stay_days !== undefined ? parseStayDaysVal(c.body.stay_days) : parsedUpdRt.stay_days);
      const lodgingFeeTarget = c.body.lodging_fee_target !== undefined ? parseOptionalMoney(c.body.lodging_fee_target) : (Number(s.lodging_fee_target) || 0);
      const faceDeposit = c.body.face_deposit !== undefined ? parseOptionalMoney(c.body.face_deposit) : (Number(s.face_deposit) || 0);
      const faceAudit = c.body.face_audit !== undefined ? String(c.body.face_audit || '').trim().slice(0, 40) : (s.face_audit || '');
      const extraJson = c.body.extra !== undefined ? JSON.stringify(cleanExtraObject(c.body.extra, s.extra_json)) : (s.extra_json || '{}');
      const healthStatus = c.body.health_status !== undefined ? String(c.body.health_status || '').trim().slice(0, 200) : (s.health_status || '');
      const requests = c.body.requests !== undefined ? String(c.body.requests || '').trim().slice(0, 300) : (s.requests || '');
      const reportNo = c.body.report_no !== undefined ? String(c.body.report_no || '').trim().slice(0, 40) : (s.report_no || '');
      const courseType = c.body.course_type !== undefined ? String(c.body.course_type || '').trim().slice(0, 40) : (s.course_type || '');
      const ethnicity = c.body.ethnicity !== undefined ? String(c.body.ethnicity || '').trim().slice(0, 20) : (s.ethnicity || '');
      const school = c.body.school !== undefined ? String(c.body.school || '').trim().slice(0, 80) : (s.school || '');
      const grade = c.body.grade !== undefined ? String(c.body.grade || '').trim().slice(0, 30) : (s.grade || '');
      const receiptsJson = cleanReceiptsJson(c.body.receipts, s.receipts_json || '{}');
      const signupAt = c.body.signup_at !== undefined ? String(c.body.signup_at || '').trim().slice(0, 32) : (s.signup_at || '');
      const arrivedAt = c.body.arrived_at !== undefined ? String(c.body.arrived_at || '').trim().slice(0, 32) : (s.arrived_at || '');
      if (!name || name.length > 50) throw new ApiError(400, '姓名不能为空');
      if (phone && !/^1\d{10}$/.test(phone)) throw new ApiError(400, '手机号格式不对（需 11 位）');
      if (contact2Phone && !/^1\d{10}$/.test(contact2Phone)) throw new ApiError(400, '第二联系人电话格式不对（需 11 位）');
      if (c.body.class_name !== undefined && klass && (c.body.campus === undefined || (c.body.auto_campus && !campus))) {
        const linked = lookupCampusByClass(klass);
        if (linked) campus = linked;
      }
      if (!inScope(c.user, klass, campus)) {
        throw new ApiError(403, `目标班级或校区「${campus || '未分校区'}${klass ? ' · ' + klass : ''}」不在你的数据范围内`);
      }
      const activeDorm = q.one(
        `SELECT d.building, d.room, d.sex, d.class_id, COALESCE(cl.name, '') AS dorm_class_name
         FROM dorm_assign da
         JOIN dorms d ON d.id=da.dorm_id
         LEFT JOIN classes cl ON cl.id=d.class_id
         WHERE da.student_id=? AND da.active=1`,
        s.id
      );
      if (lodging === '走读' && activeDorm) {
        throw new ApiError(400, `该学员当前已分配宿舍（${activeDorm.building} ${activeDorm.room}），请先办理退床后再改为「走读」`);
      }
      if ((s.campus || '') !== campus && activeDorm) {
        throw new ApiError(400, `学生 ${s.name} 当前仍住在宿舍（${activeDorm.building} ${activeDorm.room}），请先办理退床后再更换校区`);
      }
      if ((s.class_name || '') !== klass && activeDorm && activeDorm.class_id && activeDorm.dorm_class_name && activeDorm.dorm_class_name !== klass) {
        throw new ApiError(400, '该学员当前入住班级专属宿舍，请先办理退床或换宿后再调班');
      }
      if ((s.campus || '') !== campus) {
        if (campus && getSettings(q).fee_gate_strict !== '0' && !getStudentFeeFlags(q, s).tuition_paid) {
          throw new ApiError(400, `学生 ${s.name} 学费未交清，不能分配校区，请先提示学生前往财务交费`, 'TUITION_UNPAID');
        }
        const activeSeat = q.one(
          `SELECT cr.name AS classroom_name, cs.seat_no FROM seat_assign sa JOIN classrooms cr ON cr.id=sa.classroom_id JOIN classroom_seats cs ON cs.id=sa.seat_id WHERE sa.student_id=? AND sa.active=1`,
          s.id
        );
        if (activeSeat) {
          throw new ApiError(400, `该生当前在教室（${activeSeat.classroom_name}）有座位，请先取消座位后再更换校区`);
        }
        const activeCard = q.one("SELECT card_no, campus FROM water_cards WHERE student_id=? AND status='issued'", s.id);
        if (activeCard && (activeCard.campus || '') !== campus) {
          throw new ApiError(400, `该生当前持有水卡（${activeCard.card_no}），请先退卡后再更换校区`);
        }
      }
      let nextIdcard = s.idcard || '';
      let nextSex = s.sex;
      if (!s.idcard && c.body.idcard !== undefined && String(c.body.idcard || '').trim()) {
        const chk = checkIdcard(c.body.idcard);
        if (!chk.ok) throw new ApiError(400, chk.why);
        const dup = q.one("SELECT id FROM students WHERE idcard=? AND idcard != '' AND id<>?", chk.id, s.id);
        if (dup) throw new ApiError(409, '系统里已有该身份证号的学生');
        if (activeDorm && chk.sex !== s.sex) {
          throw new ApiError(400, `该生当前住在「${activeDorm.sex}」宿舍，身份证性别不符，请先退床后再补录`);
        }
        nextIdcard = chk.id;
        if (!activeDorm) nextSex = chk.sex;
      } else if (!s.idcard && (c.body.sex === '男' || c.body.sex === '女') && c.body.sex !== s.sex) {
        if (activeDorm) throw new ApiError(400, '该生当前已入住，请先退床后再修改性别');
        nextSex = c.body.sex;
      }
      q.run(
        `UPDATE students SET name=?, idcard=?, sex=?, phone=?, campus=?, class_name=?,
           contact2_name=?, contact2_phone=?, major=?, orig_major=?, source_class=?, recruit_director=?, lodging=?, room_type=?, stay_days=?,
           lodging_fee_target=?, face_deposit=?, face_audit=?, extra_json=?,
           health_status=?, requests=?,
           report_no=?, course_type=?, ethnicity=?, school=?, grade=?, receipts_json=?,
           signup_at=?, arrived_at=?
         WHERE id=?`,
        name, nextIdcard, nextSex, phone, campus, klass,
        contact2Name, contact2Phone, major, origMajor, sourceClass, recruitDirector, lodging, roomType, stayDays,
        lodgingFeeTarget, faceDeposit, faceAudit, extraJson,
        healthStatus, requests,
        reportNo, courseType, ethnicity, school, grade, receiptsJson,
        signupAt, arrivedAt, s.id
      );
      audit(c.user.username, '编辑学生', nextIdcard ? maskIdcard(nextIdcard) : (phone || String(s.id)), JSON.stringify({ id: s.id, name, phone, campus, class: klass, lodging, room_type: roomType }));
      c.emit('students,fees');
      return { ok: true };
    }},

    // ---- 报到 ----
    { m: 'POST', p: '/api/checkin/lookup', perm: 'student.view', h: (c) => {
      const buildHit = (stu, matches = null) => {
        const fees = q.all(
          `SELECT fs.*, COALESCE(NULLIF(u.name,''), fs.by, '') AS by_name
           FROM fee_state fs LEFT JOIN users u ON u.username=fs.by
           WHERE fs.student_id=? ORDER BY fs.item`,
          stu.id
        );
        const dRaw = q.one(
          `SELECT da.dorm_id, da.bed_no, d.building, d.floor, d.room, d.sex, d.room_type, d.beds, d.bed_names,
                  da.at, da.by, COALESCE(NULLIF(u.name,''), da.by, '') AS by_name
           FROM dorm_assign da
           JOIN dorms d ON d.id=da.dorm_id
           LEFT JOIN users u ON u.username=da.by
           WHERE da.student_id=? AND da.active=1`,
          stu.id
        );
        let dorm = null;
        if (dRaw) {
          const bedNo = Number(dRaw.bed_no) || 0;
          const bedName = bedNo > 0 ? (normalizeBedNames(dRaw.bed_names, dRaw.beds)[bedNo - 1] || `${bedNo}号床`) : '';
          dorm = { ...dRaw, bed_no: bedNo, bed_name: bedName };
          delete dorm.bed_names;
          delete dorm.beds;
        }
        const seat = q.one(
          `SELECT sa.seat_id, sa.classroom_id, sa.at, sa.by,
                  cs.seat_no, cs.zone AS seat_zone, cs.r, cs.c,
                  cr.name AS classroom_name, cr.location AS classroom_location
           FROM seat_assign sa
           JOIN classroom_seats cs ON cs.id=sa.seat_id
           JOIN classrooms cr ON cr.id=sa.classroom_id
           WHERE sa.student_id=? AND sa.active=1`,
          stu.id
        ) || null;
        const waterCard = q.one(
          `SELECT id, card_no, campus, status, issued_at, issued_by, note
           FROM water_cards WHERE student_id=? AND status='issued'`,
          stu.id
        ) || null;
        const stuOut = enrichStudent(stu);
        stuOut.water_card_id = waterCard ? waterCard.id : 0;
        stuOut.water_card_no = waterCard ? waterCard.card_no : '';
        return {
          found: true,
          student: stuOut,
          fees,
          fee_ok: stuOut.fee_ok,
          tuition_paid: stuOut.tuition_paid,
          lodging_exempt: stuOut.lodging_exempt,
          lodging_paid: stuOut.lodging_paid,
          arrears_tags: stuOut.arrears_tags,
          has_photo: !!q.one('SELECT student_id FROM photos WHERE student_id=?', stu.id),
          dorm,
          seat,
          water_card: waterCard,
          ...(matches ? { matches } : {}),
        };
      };

      if (c.body.student_id !== undefined && c.body.student_id !== null && c.body.student_id !== '') {
        return buildHit(getStudentScoped(q, c, c.body.student_id));
      }
      if (c.body.q !== undefined && c.body.q !== null && String(c.body.q).trim() !== '') {
        const rawQ = String(c.body.q).trim();
        if (/^\d{17}[\dXx]$/.test(rawQ)) {
          const chk = checkIdcard(rawQ);
          if (!chk.ok) throw new ApiError(400, chk.why);
          const stu = q.one("SELECT * FROM students WHERE idcard=? AND idcard != ''", chk.id);
          if (!stu) return { found: false, idcard: chk.id, sex: chk.sex, matches: [], query: rawQ };
          assertStudentInScope(c.user, stu);
          return buildHit(stu, [enrichStudent(stu)]);
        }
        const sc = scopeSql(c.user, 's.class_name', 's.campus');
        const like = `%${rawQ.replace(/[\\%_]/g, ch => '\\' + ch)}%`;
        const rows = q.all(
          `SELECT s.* FROM students s
           LEFT JOIN water_cards wc ON wc.student_id=s.id AND wc.status='issued'
           WHERE (s.phone=? OR s.phone LIKE ? ESCAPE '\\' OR s.name LIKE ? ESCAPE '\\'
                  OR s.report_no=? OR s.report_no LIKE ? ESCAPE '\\'
                  OR s.school LIKE ? ESCAPE '\\'
                  OR wc.card_no=? OR wc.card_no LIKE ? ESCAPE '\\')
             ${sc.clause ? 'AND ' + sc.clause : ''}
           ORDER BY CASE WHEN s.phone=? THEN 0 WHEN s.report_no=? THEN 0 WHEN wc.card_no=? THEN 0 WHEN s.name=? THEN 1 ELSE 2 END, s.checkin_at DESC, s.id DESC
           LIMIT 20`,
          rawQ, like, like, rawQ, like, like, rawQ, like, ...sc.args, rawQ, rawQ, rawQ, rawQ
        );
        if (!rows.length) return { found: false, matches: [], query: rawQ };
        const enriched = rows.map(enrichStudent);
        if (rows.length === 1) return buildHit(rows[0], enriched);
        const exactPhone = rows.filter(r => r.phone === rawQ || r.report_no === rawQ);
        if (exactPhone.length === 1) return buildHit(exactPhone[0], enriched);
        return { found: false, multiple: true, matches: enriched, query: rawQ };
      }
      const chk = checkIdcard(c.body.idcard);
      if (!chk.ok) throw new ApiError(400, chk.why);
      const s = q.one("SELECT * FROM students WHERE idcard=? AND idcard != ''", chk.id);
      if (s) {
        assertStudentInScope(c.user, s);
        return { ...buildHit(s), matched_by: 'idcard' };
      }
      // 读卡器带姓名时：智能匹配尚未采集身份证号的预导入学员，方便现场直接回填证件号与证件照
      const scanName = String(c.body.name || '').trim();
      if (scanName) {
        const sc = scopeSql(c.user, 's.class_name', 's.campus');
        const candAll = q.all(
          `SELECT s.* FROM students s
           WHERE s.name=? AND (s.idcard IS NULL OR s.idcard='')
             ${sc.clause ? 'AND ' + sc.clause : ''}
           ORDER BY CASE WHEN s.status='已导入' THEN 0 WHEN s.status='报到中' THEN 1 ELSE 2 END, s.id DESC
           LIMIT 20`,
          scanName, ...sc.args
        );
        const scanSex = String(c.body.sex || chk.sex || '').trim();
        const candSex = scanSex ? candAll.filter(r => !r.sex || r.sex === scanSex) : candAll;
        const cands = candSex.length ? candSex : candAll;
        if (cands.length === 1) {
          return {
            ...buildHit(cands[0]),
            matched_by: 'name_no_idcard',
            scanned_idcard: chk.id,
            scanned_sex: chk.sex,
          };
        }
        if (cands.length > 1) {
          return {
            found: false,
            multiple: true,
            matches: cands.map(enrichStudent),
            idcard: chk.id,
            sex: chk.sex,
            matched_by: 'name_multiple',
          };
        }
      }
      return { found: false, idcard: chk.id, sex: chk.sex };
    }},

    { m: 'POST', p: '/api/checkin/confirm', perm: ['student.edit', 'student.create'], h: (c) => {
      const phone = String(c.body.phone || '').trim();
      if (!/^1\d{10}$/.test(phone)) throw new ApiError(400, '手机号格式不对（需 11 位）');
      const contact2Name = c.body.contact2_name !== undefined ? String(c.body.contact2_name || '').trim().slice(0, 50) : undefined;
      const contact2Phone = c.body.contact2_phone !== undefined ? String(c.body.contact2_phone || '').trim() : undefined;
      if (contact2Phone && !/^1\d{10}$/.test(contact2Phone)) throw new ApiError(400, '第二联系人电话格式不对（需 11 位）');
      const major = c.body.major !== undefined ? String(c.body.major || '').trim().slice(0, 60) : undefined;
      const origMajor = c.body.orig_major !== undefined ? String(c.body.orig_major || '').trim().slice(0, 60) : undefined;
      const lodgingParam = c.body.lodging !== undefined ? parseLodgingVal(c.body.lodging, { strict: true }) : undefined;
      const roomTypeParam = c.body.room_type !== undefined ? normRoomType(c.body.room_type) : undefined;
      const healthStatus = c.body.health_status !== undefined ? String(c.body.health_status || '').trim().slice(0, 200) : undefined;
      const requests = c.body.requests !== undefined ? String(c.body.requests || '').trim().slice(0, 300) : undefined;
      const reportNo = c.body.report_no !== undefined ? String(c.body.report_no || '').trim().slice(0, 40) : undefined;
      const courseType = c.body.course_type !== undefined ? String(c.body.course_type || '').trim().slice(0, 40) : undefined;
      const ethnicity = c.body.ethnicity !== undefined ? String(c.body.ethnicity || '').trim().slice(0, 20) : undefined;
      const school = c.body.school !== undefined ? String(c.body.school || '').trim().slice(0, 80) : undefined;
      const grade = c.body.grade !== undefined ? String(c.body.grade || '').trim().slice(0, 30) : undefined;
      let photoBuf = null;
      if (c.body.photo_b64) {
        photoBuf = Buffer.from(String(c.body.photo_b64), 'base64');
        if (photoBuf.length > 300 * 1024) throw new ApiError(400, '照片太大（>300KB），请压缩后再拍');
        if (!detectImageMime(photoBuf)) throw new ApiError(400, '照片格式无效，仅支持 JPG/PNG/WebP');
      }

      const sid = c.body.student_id !== undefined && c.body.student_id !== null && c.body.student_id !== '' ? intId(c.body.student_id) : null;
      const idRaw = String(c.body.idcard || '').trim();
      let chk = null;
      if (idRaw) {
        chk = checkIdcard(idRaw);
        if (!chk.ok) throw new ApiError(400, chk.why);
      }

      const fields = getStudentFields(q);
      const t = now();
      let s = null;
      D.tx(() => {
        s = sid
          ? q.one('SELECT * FROM students WHERE id=?', sid)
          : (chk ? q.one("SELECT * FROM students WHERE idcard=? AND idcard != ''", chk.id) : null);
        if (!s) {
          if (sid) throw new ApiError(404, '找不到该学生');
          if (!c.user._system && !c.user.perms.includes('student.create')) {
            throw new ApiError(403, '信息库无此学员，请联系有「新建学员」权限的老师先录入信息');
          }
          const name = String(c.body.name || '').trim().slice(0, 50);
          if (!name) throw new ApiError(400, '系统里没有该学员，需录入姓名建档');
          const sex = chk ? chk.sex : (c.body.sex === '女' ? '女' : (c.body.sex === '男' ? '男' : ''));
          if (!sex) throw new ApiError(400, '未填身份证号时，必须选择性别（男/女）');
          let campus = String(c.body.campus || '').trim().slice(0, 40);
          const klass = String(c.body.class_name || '').trim().slice(0, 40);
          if (!campus && klass) campus = lookupCampusByClass(klass);
          if (!campus) {
            const sc = scopeOf(c.user);
            if (sc.type === 'custom' && Array.isArray(sc.campuses)) {
              const uniq = [...new Set(sc.campuses.filter(Boolean))];
              if (uniq.length === 1) campus = uniq[0];
            }
          }
          if (!inScope(c.user, klass, campus)) {
            throw new ApiError(403, `班级或校区「${campus || klass || '未分校区'}」不在你的数据范围内`);
          }
          assertTuitionPaidOrOverride(q, c, { id: 0, lodging: lodgingParam || '' }, '办理报到');
          const extraObj = cleanExtraObject(c.body.extra, {});
          const missingCheckin = findMissingRequiredFields(fields, 'checkin', {
            idcard: chk ? chk.id : '',
            health_status: healthStatus || '',
            requests: requests || '',
            lodging: lodgingParam || '',
            room_type: roomTypeParam || '',
            orig_major: origMajor || '',
            major: major || '',
            school: school || '',
            grade: grade || '',
            ethnicity: ethnicity || '',
            course_type: courseType || '',
            phone,
            contact2_phone: contact2Phone || '',
          }, extraObj);
          if (missingCheckin.length) {
            throw new ApiError(400, `报到现场必填项未填写：${missingCheckin.join('、')}`);
          }
          const finalReportNo = generateReportNo(q, { report_no: reportNo || '', class_name: klass, name });
          const signupAt = String(c.body.signup_at || '').trim().slice(0, 32) || t;
          const arrivedAt = String(c.body.arrived_at || '').trim().slice(0, 32) || t;
          try {
            const r = q.run(
              `INSERT INTO students(idcard,name,sex,phone,campus,class_name,contact2_name,contact2_phone,major,orig_major,lodging,room_type,extra_json,health_status,requests,report_no,course_type,ethnicity,school,grade,receipts_json,signup_at,arrived_at,status,checkin_at,checkin_by,created_at,created_by)
               VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
              chk ? chk.id : '', name, sex, phone, campus, klass,
              contact2Name || '', contact2Phone || '', major || '', origMajor || '',
              lodgingParam || '', roomTypeParam || '', JSON.stringify(extraObj),
              healthStatus || '', requests || '',
              finalReportNo, courseType || '', ethnicity || '', school || '', grade || '',
              cleanReceiptsJson(c.body.receipts, '{}'),
              signupAt, arrivedAt, '报到中', t, c.user.username, t, c.user.username
            );
            s = q.one('SELECT * FROM students WHERE id=?', r.lastInsertRowid);
          } catch (e) {
            if (/UNIQUE/i.test(String(e.message))) throw new ApiError(409, '该身份证号已存在，请重新查询');
            throw e;
          }
        } else {
          if (!c.user._system && !c.user.perms.includes('student.edit')) {
            throw new ApiError(403, '缺少「编辑学员」权限');
          }
          assertStudentInScope(c.user, s);
          if (['在训', '请假中', '离校办理中', '已离校'].includes(s.status)) {
            throw new ApiError(409, `该学生状态为「${s.status}」，不能重复报到（如有异常请联系校长）`);
          }
          assertTuitionPaidOrOverride(q, c, s, '办理报到');
          let nextIdcard = s.idcard || '';
          let nextSex = s.sex;
          if (!s.idcard && chk) {
            const dup = q.one("SELECT id FROM students WHERE idcard=? AND idcard != '' AND id<>?", chk.id, s.id);
            if (dup) throw new ApiError(409, '该身份证号已绑定其他学员，请核对');
            const activeDorm = q.one('SELECT d.sex FROM dorm_assign da JOIN dorms d ON d.id=da.dorm_id WHERE da.student_id=? AND da.active=1', s.id);
            if (activeDorm && chk.sex !== activeDorm.sex) {
              throw new ApiError(400, `该生当前住在「${activeDorm.sex}」宿舍，身份证性别不符，请先退床后再补录`);
            }
            nextIdcard = chk.id;
            if (!activeDorm) nextSex = chk.sex;
          }
          const nextName = c.body.name !== undefined && String(c.body.name).trim()
            ? String(c.body.name).trim().slice(0, 50)
            : s.name;
          let nextCampus = c.body.campus !== undefined
            ? String(c.body.campus).trim().slice(0, 40)
            : (s.campus || '');
          const nextClass = c.body.class_name !== undefined
            ? String(c.body.class_name).trim().slice(0, 40)
            : s.class_name;
          if (!nextCampus && nextClass) nextCampus = lookupCampusByClass(nextClass);
          if (!inScope(c.user, nextClass, nextCampus)) {
            throw new ApiError(403, `班级或校区「${nextCampus || nextClass || '未分校区'}」不在你的数据范围内`);
          }
          const activeDorm = assertStudentPlacementChange(s, nextCampus, nextClass);
          const nextLodging = lodgingParam !== undefined ? lodgingParam : (s.lodging || '');
          if (nextLodging === '走读' && activeDorm) {
            throw new ApiError(400, `该学员当前已分配宿舍（${activeDorm.building} ${activeDorm.room}），请先办理退床后再改为「走读」`);
          }
          const nextRoomType = roomTypeParam !== undefined ? roomTypeParam : (s.room_type || '');
          const nextOrigMajor = origMajor !== undefined ? origMajor : (s.orig_major || '');
          const nextHealth = healthStatus !== undefined ? healthStatus : (s.health_status || '');
          const nextRequests = requests !== undefined ? requests : (s.requests || '');
          const nextExtraObj = c.body.extra !== undefined
            ? cleanExtraObject(c.body.extra, s.extra_json)
            : parseExtraJson(s.extra_json);
          const missingCheckin = findMissingRequiredFields(fields, 'checkin', {
            idcard: nextIdcard,
            health_status: nextHealth,
            requests: nextRequests,
            lodging: nextLodging,
            room_type: nextRoomType,
            orig_major: nextOrigMajor,
            major: major !== undefined ? major : (s.major || ''),
            school: school !== undefined ? school : (s.school || ''),
            grade: grade !== undefined ? grade : (s.grade || ''),
            ethnicity: ethnicity !== undefined ? ethnicity : (s.ethnicity || ''),
            course_type: courseType !== undefined ? courseType : (s.course_type || ''),
            phone,
            contact2_phone: contact2Phone !== undefined ? contact2Phone : (s.contact2_phone || ''),
          }, nextExtraObj);
          if (missingCheckin.length) {
            throw new ApiError(400, `报到现场必填项未填写：${missingCheckin.join('、')}`);
          }
          const candidateReportNo = reportNo !== undefined && reportNo !== '' ? reportNo : (s.report_no || '');
          const finalReportNo = generateReportNo(q, { report_no: candidateReportNo, class_name: nextClass, name: nextName });
          const arrivedVal = c.body.arrived_at !== undefined && String(c.body.arrived_at).trim()
            ? normalizeDateToIso(c.body.arrived_at, { strict: true, label: '到校时间' })
            : t;
          q.run(
            `UPDATE students SET name=?, idcard=?, sex=?, campus=?, class_name=?, phone=?,
               contact2_name=?, contact2_phone=?, major=?, orig_major=?, lodging=?, room_type=?, extra_json=?,
               health_status=?, requests=?,
               report_no=?, course_type=?, ethnicity=?, school=?, grade=?, receipts_json=?,
               arrived_at=COALESCE(NULLIF(arrived_at,''),?),
               checkin_at=COALESCE(NULLIF(checkin_at,''),?),
               checkin_by=COALESCE(NULLIF(checkin_by,''),?),
               status=CASE WHEN status='已导入' THEN '报到中' ELSE status END
             WHERE id=?`,
            nextName, nextIdcard, nextSex, nextCampus, nextClass, phone,
            contact2Name !== undefined ? contact2Name : (s.contact2_name || ''),
            contact2Phone !== undefined ? contact2Phone : (s.contact2_phone || ''),
            major !== undefined ? major : (s.major || ''),
            nextOrigMajor, nextLodging, nextRoomType, JSON.stringify(nextExtraObj),
            nextHealth, nextRequests,
            finalReportNo,
            courseType !== undefined ? courseType : (s.course_type || ''),
            ethnicity !== undefined ? ethnicity : (s.ethnicity || ''),
            school !== undefined ? school : (s.school || ''),
            grade !== undefined ? grade : (s.grade || ''),
            cleanReceiptsJson(c.body.receipts, s.receipts_json || '{}'),
            arrivedVal, t, c.user.username, s.id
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
        audit(c.user.username, '报到', s.idcard ? maskIdcard(s.idcard) : (s.phone || String(s.id)), `${s.name} 报到号${s.report_no || ''} 手机${phone}${photoBuf ? ' 含照' : ''}`);
      });
      c.emit('students,checkin');
      const enriched = enrichStudent(s);
      return { ok: true, student: enriched, report_no: s.report_no || '', fee_ok: enriched.fee_ok };
    }},

    { m: 'POST', p: '/api/checkin/undo', perm: 'student.edit', h: (c) => {
      const s = getStudentScoped(q, c, c.body.student_id);
      D.tx(() => {
        const cur = q.one('SELECT * FROM students WHERE id=?', s.id);
        if (!cur) throw new ApiError(404, '找不到该学生');
        if (cur.status !== '报到中') throw new ApiError(400, `仅「报到中」状态可撤销报到（当前：${cur.status}）`);
        for (const tb of ['fee_state', 'dorm_assign', 'seat_assign', 'supply_state', 'book_state', 'attendance', 'leaves', 'departures']) {
          if (q.one(`SELECT 1 AS x FROM ${tb} WHERE student_id=? LIMIT 1`, cur.id)) {
            throw new ApiError(400, '该生已有后续业务记录（缴费/分宿/物资/考勤等），不能直接撤销报到');
          }
        }
        if (q.one("SELECT 1 AS x FROM water_cards WHERE student_id=? AND status='issued' LIMIT 1", cur.id)) {
          throw new ApiError(400, '该生当前持有水卡，请先退卡后再撤销报到');
        }
        q.run("UPDATE students SET status='已导入', checkin_at=NULL, checkin_by='' WHERE id=?", cur.id);
        audit(c.user.username, '撤销报到', maskIdcard(cur.idcard), cur.name);
      });
      c.emit('students,checkin');
      return { ok: true };
    }},

    // ---- 缴费（纯人工登记 + v5.0 欠费待办队列） ----
    ...(() => {
      const handleFeesList = (c) => {
        const sc = scopeSql(c.user, 's.class_name', 's.campus');
        const wantExport = c.query.format === 'csv' || c.query.format === 'xlsx';
        const maxRows = wantExport ? 10000 : 2000;
        const stusRaw = q.all(
          `SELECT s.id, s.name, s.idcard, s.sex, s.phone, s.campus, s.class_name, s.status, s.checkin_at,
                  s.report_no, s.lodging, s.room_type, s.lodging_fee_target, s.face_deposit, s.face_audit,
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
        const arrears_summary = { total_arrears: 0, tuition_unpaid: 0, lodging_unpaid: 0, other_unpaid: 0 };
        const fullList = stus.map(raw => {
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
          const flags = computeStudentFeeFlags(raw, fm);
          if (raw.status !== '已离校') {
            if (flags.is_arrears) arrears_summary.total_arrears += 1;
            if (flags.arrears_tuition) arrears_summary.tuition_unpaid += 1;
            if (flags.arrears_lodging) arrears_summary.lodging_unpaid += 1;
            if (flags.arrears_other) arrears_summary.other_unpaid += 1;
          }
          return {
            ...s,
            campus: raw.campus || '',
            report_no: raw.report_no || '',
            lodging: raw.lodging || '',
            room_type: raw.room_type || '',
            lodging_fee_target: Number(raw.lodging_fee_target) || 0,
            face_deposit: Number(raw.face_deposit) || 0,
            face_audit: raw.face_audit || '',
            fees: fm,
            ...flags,
            req_paid: paidCount,
            rec_count: recCount,
            paid_sum: Math.round(paidSum * 100) / 100,
            latest_at: latestAt,
            latest_by_name: latestBy,
          };
        });
        const flt = String(c.query.filter || '').trim();
        let list = fullList;
        if (flt === 'arrears') list = fullList.filter(s => s.is_arrears);
        else if (flt === 'arrears_tuition') list = fullList.filter(s => s.arrears_tuition);
        else if (flt === 'arrears_lodging') list = fullList.filter(s => s.arrears_lodging);
        else if (flt === 'paid') list = fullList.filter(s => s.fee_ok && !s.is_arrears);
        const classes = [...new Set(stus.map(s => s.class_name).filter(Boolean))].sort();
        if (wantExport) {
          return D.sendTable(c, [
            ['报到号', '姓名', '性别', '校区', '班级', '是否住宿', '意向房型', '面授定金', '面授审查', '状态', ...FEE_ITEMS, '实缴合计', '欠费标记', '最近登记', '经办人'],
            ...list.map(s => [
              s.report_no || '', s.name, s.sex, s.campus || '', s.class_name || '未分班',
              s.lodging || '', s.room_type || '', s.face_deposit || 0, s.face_audit || '', s.status,
              ...FEE_ITEMS.map(it => {
                if (it === '住宿费' && s.lodging_exempt) return '走读免缴';
                const f = s.fees[it];
                if (!f) return '未登';
                return f.paid === 1 ? f.amount : `未缴(${f.amount})`;
              }),
              s.paid_sum, s.arrears_tags.join('、') || (s.fee_ok ? '已齐' : `${s.req_paid}/${REQ_FEE_COUNT}`),
              fmtDT(s.latest_at) || '', s.latest_by_name || '',
            ]),
          ], `学生缴费明细_${today()}`, '缴费明细');
        }
        return { students: list, classes, arrears_summary, truncated, limit: maxRows };
      };
      return [
        { m: 'GET', p: '/api/fees', perm: 'fee.record', h: handleFeesList },
        { m: 'GET', p: '/api/fees/list', perm: 'fee.record', h: handleFeesList },
      ];
    })(),

    { m: 'POST', p: '/api/fees/set', perm: 'fee.record', audit: '缴费登记', h: (c) => {
      const s = getStudentScoped(q, c, c.body.student_id);
      if (s.status === '已离校') throw new ApiError(400, '已离校学员不可修改缴费记录');
      if (!FEE_ITEMS.includes(c.body.item)) throw new ApiError(400, '费用项目必须是：' + FEE_ITEMS.join('/'));
      const amount = parseMoney(c.body.amount, '金额', { required: true });
      const paid = c.body.paid ? 1 : 0;
      const method = String(c.body.method || '').trim().slice(0, 40);
      const t = now();
      let changed = false;
      D.tx(() => {
        const old = q.one('SELECT * FROM fee_state WHERE student_id=? AND item=?', s.id, c.body.item);
        const needSyncAudit = c.body.item === '住宿费' && paid === 1 && s.face_audit === '定金住宿费未交';
        if (old && old.amount === amount && old.paid === paid && String(old.method || '') === method) {
          if (needSyncAudit) {
            q.run("UPDATE students SET face_audit='定金住宿费已交' WHERE id=?", s.id);
            changed = true;
          }
          return;
        }
        if (old && old.paid === 1 && (amount !== old.amount || paid === 0) && !c.user.perms.includes('fee.edit')) {
          throw new ApiError(403, '该项已登记已缴，修改金额或取消已缴状态需要「修改缴费金额」权限');
        }
        q.run(
          `INSERT INTO fee_state(student_id,item,amount,paid,method,at,by) VALUES(?,?,?,?,?,?,?)
           ON CONFLICT(student_id,item) DO UPDATE SET amount=excluded.amount, paid=excluded.paid, method=excluded.method, at=excluded.at, by=excluded.by`,
          s.id, c.body.item, amount, paid, method, t, c.user.username
        );
        const action = !paid ? '登记未缴' : (old && old.paid === 1 ? (amount === old.amount ? '改支付方式' : '改登') : '登记已缴');
        q.run(
          'INSERT INTO fee_log(student_id,item,action,amount,method,at,by) VALUES(?,?,?,?,?,?,?)',
          s.id, c.body.item, action, amount, method, t, c.user.username
        );
        if (needSyncAudit) {
          q.run("UPDATE students SET face_audit='定金住宿费已交' WHERE id=?", s.id);
        }
        changed = true;
      });
      if (changed) c.emit('fees,students');
      return { ok: true, fee_ok: feeAllPaid(q, s.id) };
    }},

    { m: 'POST', p: '/api/fees/batch-set', perm: 'fee.record', audit: '批量缴费登记', h: (c) => {
      const s = getStudentScoped(q, c, c.body.student_id);
      if (s.status === '已离校') throw new ApiError(400, '已离校学员不可修改缴费记录');
      if (!Array.isArray(c.body.items) || !c.body.items.length || c.body.items.length > 10) {
        throw new ApiError(400, '请提交有效的费用项目列表');
      }
      const parsed = [];
      const seenItems = new Set();
      for (const row of c.body.items) {
        if (!row || typeof row !== 'object' || !FEE_ITEMS.includes(row.item)) {
          throw new ApiError(400, '费用项目必须是：' + FEE_ITEMS.join('/'));
        }
        if (seenItems.has(row.item)) throw new ApiError(400, `费用项目「${row.item}」重复提交`);
        seenItems.add(row.item);
        parsed.push({
          item: row.item,
          amount: parseMoney(row.amount, row.item, { required: true }),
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
          const needSyncAudit = p.item === '住宿费' && p.paid === 1 && s.face_audit === '定金住宿费未交';
          if (old && old.amount === p.amount && old.paid === p.paid && String(old.method || '') === p.method) {
            if (needSyncAudit) {
              q.run("UPDATE students SET face_audit='定金住宿费已交' WHERE id=?", s.id);
              updated += 1;
            }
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
          const action = !p.paid ? '登记未缴' : (old && old.paid === 1 ? (p.amount === old.amount ? '改支付方式' : '改登') : '登记已缴');
          q.run(
            'INSERT INTO fee_log(student_id,item,action,amount,method,at,by) VALUES(?,?,?,?,?,?,?)',
            s.id, p.item, action, p.amount, p.method, t, c.user.username
          );
          if (needSyncAudit) {
            q.run("UPDATE students SET face_audit='定金住宿费已交' WHERE id=?", s.id);
          }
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
