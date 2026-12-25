'use strict';
// 路由组五：教室管理 / 按学校指定列排座 / 损坏与墙体双态 / 报到短信通知
const {
  ApiError,
  now,
  intId,
  scopeOf,
  inScope,
  scopeSql,
  campusInScope,
  parseShDateTime,
  getStudentScoped,
  assertSameCampus,
  assertFeePaidOrOverride,
  reqFeePaidSql,
  feeOkSql,
  REQ_FEE_COUNT,
} = require('./util');
const { publicStudent } = require('./perm');
const {
  getSmsConfigPublic,
  saveSmsConfig,
  renderCheckinSms,
  sendViaProvider,
  checkSmsRateLimit,
  feePaidAtMap,
} = require('./sms');

const SEAT_STATUSES = new Set(['seat', 'aisle', 'broken', 'wall', 'disabled']);
const NON_SEAT_MSG = {
  broken: '该座位已标记为损坏不可用',
  wall: '该位置为墙体/柱子，无此座位',
  aisle: '该位置为过道',
  disabled: '该座位当前不可用',
};
const ZONE_COLORS = new Set(['teal', 'amber', 'blue', 'purple', 'rose']);

function cleanCols(raw, maxCols = 30) {
  if (!Array.isArray(raw)) return [];
  const cap = Math.max(1, Math.min(30, Number(maxCols) || 30));
  const out = new Set();
  for (const x of raw) {
    const n = Number(x);
    if (Number.isInteger(n) && n >= 1 && n <= cap) out.add(n);
  }
  return [...out].sort((a, b) => a - b);
}

function parseZones(raw, maxCols = 30) {
  let arr = [];
  if (Array.isArray(raw)) arr = raw;
  else if (typeof raw === 'string' && raw.trim()) {
    try { const p = JSON.parse(raw); if (Array.isArray(p)) arr = p; } catch {}
  }
  const seen = new Set();
  const out = [];
  const colOwner = new Map();
  for (const z of arr.slice(0, 20)) {
    if (!z || typeof z !== 'object') continue;
    const name = String(z.name || '').trim().slice(0, 30);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const color = ZONE_COLORS.has(z.color) ? z.color : 'teal';
    const school = String(z.school || '').trim().slice(0, 60);
    const cols = cleanCols(z.cols, maxCols);
    const idx = out.length;
    out.push({ name, color, school, cols: [] });
    // Later zone wins if the same column is claimed twice
    for (const col of cols) colOwner.set(col, idx);
  }
  for (const [col, idx] of colOwner.entries()) {
    if (out[idx]) out[idx].cols.push(col);
  }
  for (const z of out) z.cols.sort((a, b) => a - b);
  return out;
}

function normCampus(raw) {
  return String(raw || '').trim().slice(0, 40);
}

function assertClassroomCampusScope(user, campus, q) {
  if (!campusInScope(user, campus, q)) {
    throw new ApiError(403, `校区「${campus || '未归属'}」不在你的数据范围内`);
  }
}

function orderTimestampMs(raw) {
  const d = parseShDateTime(raw);
  return d ? d.getTime() : Number.POSITIVE_INFINITY;
}

function sortBySignupOrder(students, paidMap) {
  const items = students.map(s => {
    const signup = String(s.signup_at || '').trim();
    const paidAt = String(paidMap.get(s.id) || '').trim();
    const created = String(s.created_at || '').trim();
    let orderTime = '';
    let orderSource = '建档顺序';
    let tier = 2;
    if (signup) {
      orderTime = signup;
      orderSource = '报名时间';
      tier = 0;
    } else if (paidAt) {
      orderTime = paidAt;
      orderSource = '缴清时间';
      tier = 1;
    } else {
      orderTime = created;
      orderSource = '建档顺序';
      tier = 2;
    }
    return { stu: s, tier, orderTime, orderMs: orderTimestampMs(orderTime), orderSource };
  });
  items.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.orderMs !== b.orderMs) return a.orderMs - b.orderMs;
    if (a.orderTime !== b.orderTime) return a.orderTime.localeCompare(b.orderTime);
    return Number(a.stu.id) - Number(b.stu.id);
  });
  return items.map((x, idx) => ({
    ...x.stu,
    rank: idx + 1,
    order_time: x.orderTime,
    order_source: x.orderSource,
  }));
}

function renumberSeats(q, classroomId, mode = 'row_lr', zones = []) {
  const room = q.one('SELECT id, rows, cols FROM classrooms WHERE id=?', classroomId);
  if (!room) return 0;
  const all = q.all('SELECT id, r, c, status, zone FROM classroom_seats WHERE classroom_id=? ORDER BY r ASC, c ASC', classroomId);
  const upd = q.run.bind(q);
  for (const s of all) {
    if (s.status !== 'seat') {
      upd('UPDATE classroom_seats SET seat_no=? WHERE id=?', '', s.id);
    }
  }
  const active = all.filter(s => s.status === 'seat');
  const zoneOrder = new Map(zones.map((z, i) => [z.name, i]));
  if (mode === 'row_snake') {
    active.sort((a, b) => {
      if (a.r !== b.r) return a.r - b.r;
      return a.r % 2 === 1 ? (a.c - b.c) : (b.c - a.c);
    });
  } else if (mode === 'col_tb') {
    active.sort((a, b) => (a.c !== b.c ? a.c - b.c : a.r - b.r));
  } else if (mode === 'zone_row') {
    active.sort((a, b) => {
      const za = a.zone && zoneOrder.has(a.zone) ? zoneOrder.get(a.zone) : 999;
      const zb = b.zone && zoneOrder.has(b.zone) ? zoneOrder.get(b.zone) : 999;
      if (za !== zb) return za - zb;
      if (a.r !== b.r) return a.r - b.r;
      return a.c - b.c;
    });
  } else {
    active.sort((a, b) => (a.r !== b.r ? a.r - b.r : a.c - b.c));
  }
  for (let i = 0; i < active.length; i++) {
    upd('UPDATE classroom_seats SET seat_no=? WHERE id=?', String(i + 1), active[i].id);
  }
  upd('UPDATE classrooms SET capacity=? WHERE id=?', active.length, classroomId);
  return active.length;
}

module.exports = (D) => {
  const { q, audit } = D;

  function loadClassroomOr404(id, user) {
    const cid = intId(id);
    if (!cid) throw new ApiError(404, '找不到该教室');
    const room = q.one(
      `SELECT cr.*,
              COALESCE(NULLIF(um.name,''), um.username, '') AS manager_name,
              COALESCE(cl.name, '') AS class_name
       FROM classrooms cr
       LEFT JOIN users um ON um.id = cr.manager_id
       LEFT JOIN classes cl ON cl.id = cr.class_id
       WHERE cr.id=?`,
      cid
    );
    if (!room) throw new ApiError(404, '找不到该教室');
    assertClassroomCampusScope(user, room.campus, q);
    return room;
  }

  return [
    // ---- 教室列表与管理 ----
    { m: 'GET', p: '/api/classrooms', perm: ['classroom.view', 'classroom.manage', 'classroom.assign', 'student.edit', 'report.view'], h: (c) => {
      const campusQ = c.query.campus !== undefined ? String(c.query.campus).trim() : '';
      if (campusQ && campusQ !== '__none__' && !campusInScope(c.user, campusQ, q)) {
        throw new ApiError(403, `校区「${campusQ}」不在你的数据范围内`);
      }
      if (campusQ === '__none__' && !campusInScope(c.user, '', q)) {
        throw new ApiError(403, '无权查看未分校区教室');
      }
      const cond = [];
      const args = [];
      if (campusQ === '__none__') cond.push("cr.campus=''");
      else if (campusQ) { cond.push('cr.campus=?'); args.push(campusQ); }
      const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';

      const statRows = q.all(
        `SELECT classroom_id,
                SUM(CASE WHEN status='seat' THEN 1 ELSE 0 END) AS total_seats,
                SUM(CASE WHEN status='broken' THEN 1 ELSE 0 END) AS broken_count,
                SUM(CASE WHEN status='wall' THEN 1 ELSE 0 END) AS wall_count,
                SUM(CASE WHEN status='disabled' THEN 1 ELSE 0 END) AS disabled_count,
                SUM(CASE WHEN status='aisle' THEN 1 ELSE 0 END) AS aisle_count
         FROM classroom_seats GROUP BY classroom_id`
      );
      const statMap = new Map(statRows.map(r => [r.classroom_id, r]));
      const usedMap = new Map(
        q.all('SELECT classroom_id, COUNT(*) AS n FROM seat_assign WHERE active=1 GROUP BY classroom_id')
          .map(r => [r.classroom_id, Number(r.n) || 0])
      );
      const classrooms = q.all(
        `SELECT cr.*,
                COALESCE(NULLIF(um.name,''), um.username, '') AS manager_name,
                COALESCE(cl.name, '') AS class_name
         FROM classrooms cr
         LEFT JOIN users um ON um.id = cr.manager_id
         LEFT JOIN classes cl ON cl.id = cr.class_id
         ${where}
         ORDER BY cr.campus, cr.id ASC`,
        ...args
      )
        .filter(r => campusInScope(c.user, r.campus || '', q))
        .map(r => {
          const st = statMap.get(r.id) || {};
          return {
            ...r,
            campus: r.campus || '',
            manager_id: r.manager_id || null,
            class_id: r.class_id || null,
            zones: parseZones(r.zones_json, r.cols),
            total_seats: Number(st.total_seats) || 0,
            broken_count: Number(st.broken_count) || 0,
            wall_count: Number(st.wall_count) || 0,
            disabled_count: Number(st.disabled_count) || 0,
            aisle_count: Number(st.aisle_count) || 0,
            used_seats: usedMap.get(r.id) || 0,
          };
        });
      const teachers = q.all(
        `SELECT u.id, COALESCE(NULLIF(u.name,''), u.username) AS name, COALESCE(p.name, '') AS position
         FROM users u LEFT JOIN positions p ON p.id = u.position_id
         WHERE u.status = 'active'
         ORDER BY u.id ASC`
      );
      return { classrooms, teachers };
    }},

    { m: 'POST', p: '/api/classrooms/save', perm: 'classroom.manage', audit: '教室保存', h: (c) => {
      const name = String(c.body.name || '').trim().slice(0, 60);
      if (!name) throw new ApiError(400, '教室名称必填（1-60 字）');
      const location = String(c.body.location || '').trim().slice(0, 80);
      const note = String(c.body.note || '').trim().slice(0, 200);
      const campus = normCampus(c.body.campus);
      assertClassroomCampusScope(c.user, campus, q);
      const rows = Number(c.body.rows);
      const cols = Number(c.body.cols);
      if (!Number.isInteger(rows) || rows < 1 || rows > 30) throw new ApiError(400, '教室行数需为 1-30 的整数');
      if (!Number.isInteger(cols) || cols < 1 || cols > 30) throw new ApiError(400, '教室列数需为 1-30 的整数');

      let managerId = null;
      if (c.body.manager_id !== undefined && c.body.manager_id !== null && c.body.manager_id !== '') {
        managerId = intId(c.body.manager_id);
        if (!managerId || !q.one('SELECT id FROM users WHERE id=?', managerId)) {
          throw new ApiError(400, '所选教室负责人不存在');
        }
      }
      let classId = null;
      if (c.body.class_id !== undefined && c.body.class_id !== null && c.body.class_id !== '') {
        classId = intId(c.body.class_id);
        const cls = classId ? q.one(
          `SELECT cl.id, cl.name, COALESCE(cp.name, '') AS campus_name
           FROM classes cl LEFT JOIN campuses cp ON cp.id = cl.campus_id WHERE cl.id=?`,
          classId
        ) : null;
        if (!cls) throw new ApiError(400, '所选班级不存在');
        if (cls.campus_name && cls.campus_name !== campus) {
          throw new ApiError(400, `班级「${cls.name}」属「${cls.campus_name}」，与教室校区「${campus || '未归属'}」不一致`);
        }
      }
      const hasZones = Object.prototype.hasOwnProperty.call(c.body, 'zones');
      const zones = hasZones ? parseZones(c.body.zones, cols) : null;

      let savedId = null;
      D.tx(() => {
        if (c.body.id !== undefined && c.body.id !== null && c.body.id !== '') {
          const old = loadClassroomOr404(c.body.id, c.user);
          if (old.campus !== campus) {
            const occN = q.one('SELECT COUNT(*) AS n FROM seat_assign WHERE classroom_id=? AND active=1', old.id).n;
            if (occN > 0) throw new ApiError(400, `教室内仍有 ${occN} 名已落座学员，请先取消座位后再更改归属校区`);
          }
          const dup = q.one('SELECT id FROM classrooms WHERE campus=? AND name=? AND id<>?', campus, name, old.id);
          if (dup) throw new ApiError(409, '该校区下已存在同名教室');
          if (rows < old.rows || cols < old.cols) {
            const cropOcc = q.one(
              `SELECT COUNT(*) AS n FROM seat_assign sa
               JOIN classroom_seats cs ON cs.id = sa.seat_id
               WHERE sa.classroom_id=? AND sa.active=1 AND (cs.r > ? OR cs.c > ?)`,
              old.id, rows, cols
            ).n;
            if (cropOcc > 0) {
              throw new ApiError(400, `缩小行列会裁掉 ${cropOcc} 名已落座学员的座位，请先调整或取消座位`);
            }
          }
          const nextZones = zones !== null ? zones : parseZones(old.zones_json, cols);
          q.run(
            `UPDATE classrooms SET campus=?, name=?, location=?, rows=?, cols=?, manager_id=?, class_id=?, zones_json=?, note=?
             WHERE id=?`,
            campus, name, location, rows, cols, managerId, classId, JSON.stringify(nextZones), note, old.id
          );
          if (rows < old.rows || cols < old.cols) {
            q.run('DELETE FROM classroom_seats WHERE classroom_id=? AND (r > ? OR c > ?)', old.id, rows, cols);
          }
          const existSet = new Set(
            q.all('SELECT r, c FROM classroom_seats WHERE classroom_id=?', old.id).map(x => `${x.r},${x.c}`)
          );
          let nextNo = q.one("SELECT COUNT(*) AS n FROM classroom_seats WHERE classroom_id=? AND status='seat'", old.id).n;
          for (let r = 1; r <= rows; r++) {
            for (let col = 1; col <= cols; col++) {
              if (!existSet.has(`${r},${col}`)) {
                nextNo += 1;
                q.run(
                  "INSERT INTO classroom_seats(classroom_id,r,c,status,zone,seat_no,note) VALUES(?,?,?,'seat','',?,'')",
                  old.id, r, col, String(nextNo)
                );
              }
            }
          }
          const cap = q.one("SELECT COUNT(*) AS n FROM classroom_seats WHERE classroom_id=? AND status='seat'", old.id).n;
          q.run('UPDATE classrooms SET capacity=? WHERE id=?', cap, old.id);
          savedId = old.id;
        } else {
          if (q.one('SELECT id FROM classrooms WHERE campus=? AND name=?', campus, name)) {
            throw new ApiError(409, '该校区下已存在同名教室');
          }
          const initZones = zones || [];
          const ins = q.run(
            `INSERT INTO classrooms(campus,name,location,rows,cols,capacity,manager_id,class_id,zones_json,note,created_at,created_by)
             VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
            campus, name, location, rows, cols, rows * cols, managerId, classId, JSON.stringify(initZones), note, now(), c.user.username
          );
          savedId = Number(ins.lastInsertRowid);
          let n = 0;
          for (let r = 1; r <= rows; r++) {
            for (let col = 1; col <= cols; col++) {
              n += 1;
              q.run(
                "INSERT INTO classroom_seats(classroom_id,r,c,status,zone,seat_no,note) VALUES(?,?,?,'seat','',?,'')",
                savedId, r, col, String(n)
              );
            }
          }
        }
      });
      c.emit('classrooms,settings');
      return { ok: true, id: savedId };
    }},

    { m: 'POST', p: '/api/classrooms/delete', perm: 'classroom.manage', audit: '教室删除', h: (c) => {
      const room = loadClassroomOr404(c.body.id, c.user);
      const occN = q.one('SELECT COUNT(*) AS n FROM seat_assign WHERE classroom_id=? AND active=1', room.id).n;
      if (occN > 0) throw new ApiError(400, `该教室仍有 ${occN} 名已落座学员，请先取消座位后再删除`);
      D.tx(() => {
        q.run('DELETE FROM seat_assign WHERE classroom_id=?', room.id);
        q.run('DELETE FROM classroom_seats WHERE classroom_id=?', room.id);
        q.run('DELETE FROM classrooms WHERE id=?', room.id);
      });
      c.emit('classrooms,settings');
      return { ok: true };
    }},

    // ---- 教室排座布局与待排座队列 ----
    { m: 'GET', p: '/api/classroom/layout', perm: ['classroom.view', 'classroom.manage', 'classroom.assign', 'student.edit', 'report.view'], h: (c) => {
      const room = loadClassroomOr404(c.query.classroom_id, c.user);
      const allCampus = c.query.all_campus === '1';
      const occRows = q.all(
        `SELECT sa.seat_id, sa.student_id, sa.at, sa.by,
                s.name, s.sex, s.class_name, s.school, s.major, s.report_no, s.phone, s.signup_at, s.arrived_at, s.status, s.course_type
         FROM seat_assign sa
         JOIN students s ON s.id = sa.student_id
         WHERE sa.classroom_id=? AND sa.active=1`,
        room.id
      );
      const occBySeat = new Map(occRows.map(o => [o.seat_id, o]));
      const seats = q.all(
        'SELECT id, r, c, status, zone, seat_no, note FROM classroom_seats WHERE classroom_id=? ORDER BY r ASC, c ASC',
        room.id
      ).map(st => {
        const o = occBySeat.get(st.id) || null;
        return {
          ...st,
          occupant: o && inScope(c.user, o.class_name, room.campus) ? {
            student_id: o.student_id,
            name: o.name,
            sex: o.sex,
            class_name: o.class_name || '',
            school: o.school || '',
            major: o.major || '',
            report_no: o.report_no || '',
            phone: o.phone || '',
            signup_at: o.signup_at || '',
            arrived_at: o.arrived_at || '',
            course_type: o.course_type || '',
            status: o.status,
          } : (o ? {
            student_id: null,
            name: '已占(范围外)',
            sex: o.sex,
            class_name: '',
            school: '',
            major: '',
            report_no: '',
            phone: '',
            signup_at: '',
            arrived_at: '',
            course_type: '',
            status: o.status,
            masked: true,
          } : null),
        };
      });

      const sc = scopeSql(c.user, 's.class_name', 's.campus');
      const pCond = [
        "s.status IN ('已导入','报到中','在训','请假中')",
        's.campus=?',
        'NOT EXISTS (SELECT 1 FROM seat_assign sa WHERE sa.student_id=s.id AND sa.active=1)',
      ];
      const pArgs = [room.campus || ''];
      if (room.class_id && room.class_name && !allCampus) {
        pCond.push('s.class_name=?');
        pArgs.push(room.class_name);
      }
      if (sc.clause) { pCond.push(sc.clause); pArgs.push(...sc.args); }
      const rawPend = q.all(
        `SELECT s.id, s.name, s.idcard, s.sex, s.phone, s.campus, s.class_name, s.school, s.major,
                s.course_type, s.report_no, s.signup_at, s.arrived_at, s.created_at, s.status,
                ${reqFeePaidSql('s.id')} AS req_paid,
                CASE WHEN ${feeOkSql('s')} THEN 1 ELSE 0 END AS fee_ok_i
         FROM students s
         WHERE ${pCond.join(' AND ')}
         LIMIT 2000`,
        ...pArgs
      ).map(r => {
        const pub = publicStudent(r);
        pub.fee_ok = !!r.fee_ok_i;
        delete pub.fee_ok_i;
        return pub;
      });
      const paidMap = feePaidAtMap(q);
      const pendingStudents = sortBySignupOrder(rawPend, paidMap);
      const zones = parseZones(room.zones_json, room.cols);
      const zoneByName = new Map(zones.map(z => [z.name, z]));

      // col_schools: column -> { name, school, color }
      const colSchools = {};
      for (const z of zones) {
        const sch = z.school || z.name;
        for (const col of z.cols) {
          colSchools[col] = { name: z.name, school: sch, color: z.color };
        }
      }
      for (let col = 1; col <= room.cols; col++) {
        if (colSchools[col]) continue;
        const colSeatZones = [...new Set(seats.filter(st => st.c === col && st.status === 'seat' && st.zone).map(st => st.zone))];
        if (colSeatZones.length === 1) {
          const allHaveZone = seats.filter(st => st.c === col && st.status === 'seat').every(st => st.zone === colSeatZones[0]);
          if (allHaveZone) {
            const z = zoneByName.get(colSeatZones[0]);
            colSchools[col] = {
              name: colSeatZones[0],
              school: (z && z.school) || colSeatZones[0],
              color: (z && z.color) || 'teal',
            };
          }
        }
      }

      // stats
      const stats = { seat: 0, occupied: 0, free: 0, broken: 0, wall: 0, aisle: 0, disabled: 0 };
      for (const st of seats) {
        if (st.status === 'seat') {
          stats.seat += 1;
          if (st.occupant) stats.occupied += 1;
          else stats.free += 1;
        } else if (st.status === 'broken') stats.broken += 1;
        else if (st.status === 'wall') stats.wall += 1;
        else if (st.status === 'aisle') stats.aisle += 1;
        else if (st.status === 'disabled') stats.disabled += 1;
      }

      // schools summary across bound class (or campus if all_campus=1)
      const sCond = ["s.status IN ('已导入','报到中','在训','请假中')", 's.campus=?'];
      const sArgs = [room.campus || ''];
      if (room.class_id && room.class_name && !allCampus) {
        sCond.push('s.class_name=?');
        sArgs.push(room.class_name);
      }
      if (sc.clause) { sCond.push(sc.clause); sArgs.push(...sc.args); }
      const schRows = q.all(
        `SELECT COALESCE(TRIM(s.school), '') AS school,
                COUNT(*) AS total,
                SUM(CASE WHEN EXISTS (SELECT 1 FROM seat_assign sa WHERE sa.student_id=s.id AND sa.active=1) THEN 1 ELSE 0 END) AS seated
         FROM students s
         WHERE ${sCond.join(' AND ')}
         GROUP BY COALESCE(TRIM(s.school), '')`,
        ...sArgs
      );
      const schoolMap = new Map();
      for (const r of schRows) {
        const key = String(r.school || '').trim();
        schoolMap.set(key, {
          school: key,
          total: Number(r.total) || 0,
          seated: Number(r.seated) || 0,
          unseated: Math.max(0, (Number(r.total) || 0) - (Number(r.seated) || 0)),
          assigned_cols: [],
          available_seats: 0,
        });
      }
      for (const z of zones) {
        const key = String(z.school || z.name || '').trim();
        if (key && !schoolMap.has(key)) {
          schoolMap.set(key, { school: key, total: 0, seated: 0, unseated: 0, assigned_cols: [], available_seats: 0 });
        }
      }
      for (const [key, info] of schoolMap.entries()) {
        if (!key) continue;
        const matchedCols = Object.entries(colSchools)
          .filter(([, meta]) => meta.school === key || (!meta.school && meta.name === key))
          .map(([colStr]) => Number(colStr))
          .sort((a, b) => a - b);
        const colSet = new Set(matchedCols);
        const matchedZoneNames = new Set(
          zones.filter(z => (z.school || z.name) === key || z.name === key).map(z => z.name)
        );
        info.assigned_cols = matchedCols;
        info.available_seats = seats.filter(st =>
          st.status === 'seat' && !st.occupant && (colSet.has(st.c) || (st.zone && matchedZoneNames.has(st.zone)))
        ).length;
      }
      const schools = [...schoolMap.values()].sort((a, b) => {
        if ((a.school === '') !== (b.school === '')) return a.school === '' ? 1 : -1;
        if (b.total !== a.total) return b.total - a.total;
        return a.school.localeCompare(b.school, 'zh-CN');
      });

      return {
        classroom: {
          ...room,
          campus: room.campus || '',
          manager_id: room.manager_id || null,
          class_id: room.class_id || null,
          zones,
          used_seats: occRows.length,
        },
        seats,
        pending_students: pendingStudents,
        col_schools: colSchools,
        schools,
        stats,
      };
    }},

    // ---- 画笔式批量编排座位 ----
    { m: 'POST', p: '/api/classroom/seats/batch-update', perm: 'classroom.manage', audit: '教室座位编排', h: (c) => {
      const room = loadClassroomOr404(c.body.classroom_id, c.user);
      const updates = Array.isArray(c.body.updates) ? c.body.updates : [];
      const hasZones = Object.prototype.hasOwnProperty.call(c.body, 'zones');
      const oldZones = parseZones(room.zones_json, room.cols);
      const nextZones = hasZones ? parseZones(c.body.zones, room.cols) : oldZones;
      const autoRenumber = !!c.body.auto_renumber;
      const renumberMode = ['row_lr', 'row_snake', 'zone_row', 'col_tb'].includes(c.body.renumber_mode) ? c.body.renumber_mode : 'row_lr';

      let updated = 0;
      let capacity = 0;
      D.tx(() => {
        const occSeatIds = new Set(
          q.all('SELECT seat_id FROM seat_assign WHERE classroom_id=? AND active=1', room.id).map(x => Number(x.seat_id))
        );
        const explicitZoneSeatIds = new Set();
        for (const u of updates.slice(0, 1000)) {
          if (!u || typeof u !== 'object') continue;
          let stRow = null;
          if (u.seat_id) stRow = q.one('SELECT * FROM classroom_seats WHERE id=? AND classroom_id=?', intId(u.seat_id), room.id);
          else if (u.r && u.c) stRow = q.one('SELECT * FROM classroom_seats WHERE classroom_id=? AND r=? AND c=?', room.id, Number(u.r), Number(u.c));
          if (!stRow) continue;
          const nextStatus = u.status !== undefined ? String(u.status) : stRow.status;
          if (!SEAT_STATUSES.has(nextStatus)) throw new ApiError(400, '座位状态无效');
          if (nextStatus !== 'seat' && occSeatIds.has(Number(stRow.id))) {
            throw new ApiError(400, `第 ${stRow.r} 排第 ${stRow.c} 列（${stRow.seat_no || ''}号座）已有学员落座，请先取消座位后再标记为不可用/过道/墙体`);
          }
          const nextZone = u.zone !== undefined ? String(u.zone || '').trim().slice(0, 30) : (stRow.zone || '');
          if (u.zone !== undefined) explicitZoneSeatIds.add(Number(stRow.id));
          const nextSeatNo = u.seat_no !== undefined ? String(u.seat_no || '').trim().slice(0, 16) : (stRow.seat_no || '');
          const nextNote = u.note !== undefined ? String(u.note || '').trim().slice(0, 120) : (stRow.note || '');
          q.run(
            'UPDATE classroom_seats SET status=?, zone=?, seat_no=?, note=? WHERE id=?',
            nextStatus, nextStatus === 'seat' ? nextZone : '', nextStatus === 'seat' ? nextSeatNo : '', nextNote, stRow.id
          );
          updated += 1;
        }
        // Sync column-bound zones from zones[].cols without disturbing legacy zone-only layouts
        if (hasZones) {
          const hadAnyColBound = oldZones.some(z => z.cols.length > 0) || nextZones.some(z => z.cols.length > 0);
          if (hadAnyColBound) {
            const colToZone = new Map();
            const colManagedNames = new Set();
            for (const z of oldZones) {
              if (z.cols.length > 0) colManagedNames.add(z.name);
            }
            for (const z of nextZones) {
              if (z.cols.length > 0) {
                colManagedNames.add(z.name);
                for (const col of z.cols) colToZone.set(col, z.name);
              }
            }
            const roomSeats = q.all('SELECT id, c, status, zone FROM classroom_seats WHERE classroom_id=?', room.id);
            for (const st of roomSeats) {
              if (st.status !== 'seat' || explicitZoneSeatIds.has(Number(st.id))) continue;
              if (colToZone.has(st.c)) {
                const targetZone = colToZone.get(st.c);
                if (st.zone !== targetZone) q.run('UPDATE classroom_seats SET zone=? WHERE id=?', targetZone, st.id);
              } else if (st.zone && colManagedNames.has(st.zone)) {
                q.run("UPDATE classroom_seats SET zone='' WHERE id=?", st.id);
              }
            }
          }
        }
        q.run('UPDATE classrooms SET zones_json=? WHERE id=?', JSON.stringify(nextZones), room.id);
        if (autoRenumber) {
          capacity = renumberSeats(q, room.id, renumberMode, nextZones);
        } else {
          capacity = q.one("SELECT COUNT(*) AS n FROM classroom_seats WHERE classroom_id=? AND status='seat'", room.id).n;
          q.run('UPDATE classrooms SET capacity=? WHERE id=?', capacity, room.id);
        }
      });
      c.emit('classrooms');
      return { ok: true, updated, capacity, zones: nextZones };
    }},

    // ---- 选座 / 取消 / 互换 / 自动排座 ----
    { m: 'POST', p: '/api/seat/assign', perm: 'classroom.assign', audit: '分配座位', h: (c) => {
      const s = getStudentScoped(q, c, c.body.student_id);
      if (['已离校', '离校办理中'].includes(s.status)) {
        throw new ApiError(400, `该生状态为「${s.status}」，不能分配座位`);
      }
      let feeGate = { overridden: false, reason: '' };
      try {
        feeGate = assertFeePaidOrOverride(q, c, s, '分配座位');
      } catch (e) {
        if (e instanceof ApiError && e.status === 400 && e.message.includes('尚未交清')) {
          c.rawOut(400, JSON.stringify({ error: e.message, code: 'FEE_UNPAID' }), 'application/json; charset=utf-8');
          return { __done: true };
        }
        throw e;
      }
      const seatId = intId(c.body.seat_id);
      if (!seatId) throw new ApiError(400, '缺少 seat_id');
      let out = null;
      D.tx(() => {
        const seat = q.one(
          `SELECT cs.*, cr.name AS classroom_name, cr.campus AS classroom_campus
           FROM classroom_seats cs JOIN classrooms cr ON cr.id = cs.classroom_id
           WHERE cs.id=?`,
          seatId
        );
        if (!seat) throw new ApiError(404, '找不到该座位');
        assertClassroomCampusScope(c.user, seat.classroom_campus, q);
        assertSameCampus(s, { campus: seat.classroom_campus }, '教室');
        if (seat.status !== 'seat') throw new ApiError(400, NON_SEAT_MSG[seat.status] || '该位置不是可用座位');
        const occupied = q.one('SELECT student_id FROM seat_assign WHERE seat_id=? AND active=1', seat.id);
        if (occupied && Number(occupied.student_id) !== s.id) {
          throw new ApiError(409, `该座位（${seat.seat_no || seat.r + '-' + seat.c}）已被其他学员占用`);
        }
        if (occupied && Number(occupied.student_id) === s.id) {
          out = { ok: true, unchanged: true, classroom_id: seat.classroom_id, classroom_name: seat.classroom_name, seat_id: seat.id, seat_no: seat.seat_no };
          return;
        }
        const cur = q.one('SELECT id, classroom_id FROM seat_assign WHERE student_id=? AND active=1', s.id);
        if (cur) q.run('UPDATE seat_assign SET active=0 WHERE id=?', cur.id);
        q.run(
          'INSERT INTO seat_assign(classroom_id,seat_id,student_id,at,by,active) VALUES(?,?,?,?,?,1)',
          seat.classroom_id, seat.id, s.id, now(), c.user.username
        );
        out = { ok: true, classroom_id: seat.classroom_id, classroom_name: seat.classroom_name, seat_id: seat.id, seat_no: seat.seat_no };
      });
      if (feeGate.overridden) {
        audit(c.user.username, '座位特批放行', String(s.id), `${s.name}（${feeGate.reason}）`);
      }
      c.emit('classrooms,students');
      return out;
    }},

    { m: 'POST', p: '/api/seat/unassign', perm: 'classroom.assign', audit: '取消座位', h: (c) => {
      const sid = c.body.student_id !== undefined && c.body.student_id !== '' ? intId(c.body.student_id) : null;
      const seatId = c.body.seat_id !== undefined && c.body.seat_id !== '' ? intId(c.body.seat_id) : null;
      if (!sid && !seatId) throw new ApiError(400, '缺少 student_id 或 seat_id');
      let cleared = 0;
      D.tx(() => {
        let sa = null;
        if (sid) {
          const s = getStudentScoped(q, c, sid);
          sa = q.one('SELECT * FROM seat_assign WHERE student_id=? AND active=1', s.id);
        } else {
          sa = q.one('SELECT * FROM seat_assign WHERE seat_id=? AND active=1', seatId);
          if (sa) getStudentScoped(q, c, sa.student_id);
        }
        if (!sa) return;
        const room = q.one('SELECT campus FROM classrooms WHERE id=?', sa.classroom_id);
        if (room) assertClassroomCampusScope(c.user, room.campus, q);
        q.run('UPDATE seat_assign SET active=0 WHERE id=?', sa.id);
        cleared = 1;
      });
      if (cleared > 0) c.emit('classrooms,students');
      return { ok: true, cleared };
    }},

    { m: 'POST', p: '/api/seat/swap', perm: 'classroom.assign', audit: '互换座位', h: (c) => {
      const a = getStudentScoped(q, c, c.body.a_student_id);
      const b = getStudentScoped(q, c, c.body.b_student_id);
      if (a.id === b.id) throw new ApiError(400, '不能选择同一个学员');
      if (['已离校', '离校办理中'].includes(a.status) || ['已离校', '离校办理中'].includes(b.status)) {
        throw new ApiError(400, '离校办理中或已离校的学员不能互换座位');
      }
      if (normCampus(a.campus) !== normCampus(b.campus)) {
        throw new ApiError(400, `不能跨校区互换座位：${a.name} 属「${a.campus || '未分校区'}」，${b.name} 属「${b.campus || '未分校区'}」`);
      }
      D.tx(() => {
        const sa = q.one('SELECT * FROM seat_assign WHERE student_id=? AND active=1', a.id);
        const sb = q.one('SELECT * FROM seat_assign WHERE student_id=? AND active=1', b.id);
        if (!sa && !sb) throw new ApiError(400, '两名学员当前都没有座位');
        if (sa && sb && sa.seat_id === sb.seat_id) throw new ApiError(400, '两名学员已在同一座位');
        if (sa) {
          const ra = q.one('SELECT campus FROM classrooms WHERE id=?', sa.classroom_id);
          if (ra) assertClassroomCampusScope(c.user, ra.campus, q);
        }
        if (sb) {
          const rb = q.one('SELECT campus FROM classrooms WHERE id=?', sb.classroom_id);
          if (rb) assertClassroomCampusScope(c.user, rb.campus, q);
        }
        const t = now();
        if (sa && sb) {
          q.run('UPDATE seat_assign SET active=0 WHERE id IN (?,?)', sa.id, sb.id);
          q.run('INSERT INTO seat_assign(classroom_id,seat_id,student_id,at,by,active) VALUES(?,?,?,?,?,1)', sb.classroom_id, sb.seat_id, a.id, t, c.user.username);
          q.run('INSERT INTO seat_assign(classroom_id,seat_id,student_id,at,by,active) VALUES(?,?,?,?,?,1)', sa.classroom_id, sa.seat_id, b.id, t, c.user.username);
        } else if (sa) {
          assertFeePaidOrOverride(q, c, b, '调换座位');
          q.run('UPDATE seat_assign SET active=0 WHERE id=?', sa.id);
          q.run('INSERT INTO seat_assign(classroom_id,seat_id,student_id,at,by,active) VALUES(?,?,?,?,?,1)', sa.classroom_id, sa.seat_id, b.id, t, c.user.username);
        } else {
          assertFeePaidOrOverride(q, c, a, '调换座位');
          q.run('UPDATE seat_assign SET active=0 WHERE id=?', sb.id);
          q.run('INSERT INTO seat_assign(classroom_id,seat_id,student_id,at,by,active) VALUES(?,?,?,?,?,1)', sb.classroom_id, sb.seat_id, a.id, t, c.user.username);
        }
      });
      c.emit('classrooms,students');
      return { ok: true };
    }},

    { m: 'POST', p: '/api/classroom/auto-seat', perm: 'classroom.assign', audit: '按报名顺序排座', h: (c) => {
      const room = loadClassroomOr404(c.body.classroom_id, c.user);
      const mode = c.body.mode === 'by_school_cols' ? 'by_school_cols' : 'zone';
      const zoneFilter = String(c.body.zone || '').trim();
      const classFilter = String(c.body.class_name || '').trim();
      const schoolFilter = String(c.body.school || '').trim();
      const courseFilter = String(c.body.course_type || '').trim();
      const colsFilter = cleanCols(c.body.cols, room.cols);
      const fallbackPublic = !!c.body.fallback_public;
      const onlyPaid = !!c.body.only_paid;
      const seatOrder = c.body.seat_order === 'seat_no'
        ? 'seat_no'
        : (c.body.seat_order === 'col_front_to_back' ? 'col_front_to_back' : 'front_to_back');
      const dryRun = !!c.body.dry_run;

      const sortSeatPool = (arr) => {
        if (seatOrder === 'seat_no') {
          arr.sort((a, b) => {
            const na = Number(a.seat_no);
            const nb = Number(b.seat_no);
            if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
            return a.r !== b.r ? a.r - b.r : a.c - b.c;
          });
        } else if (seatOrder === 'col_front_to_back') {
          arr.sort((a, b) => (a.c !== b.c ? a.c - b.c : a.r - b.r));
        } else {
          arr.sort((a, b) => (a.r !== b.r ? a.r - b.r : a.c - b.c));
        }
        return arr;
      };

      const sc = scopeSql(c.user, 's.class_name', 's.campus');
      const pCond = [
        "s.status IN ('已导入','报到中','在训','请假中')",
        's.campus=?',
        'NOT EXISTS (SELECT 1 FROM seat_assign sa WHERE sa.student_id=s.id AND sa.active=1)',
      ];
      const pArgs = [room.campus || ''];
      if (classFilter) { pCond.push('s.class_name=?'); pArgs.push(classFilter); }
      else if (room.class_id && room.class_name && !c.body.all_campus) { pCond.push('s.class_name=?'); pArgs.push(room.class_name); }
      if (schoolFilter) { pCond.push('s.school=?'); pArgs.push(schoolFilter); }
      if (courseFilter) { pCond.push('s.course_type=?'); pArgs.push(courseFilter); }
      if (sc.clause) { pCond.push(sc.clause); pArgs.push(...sc.args); }

      const exec = () => {
        const paidMap = feePaidAtMap(q);
        const rawPendAll = q.all(
          `SELECT s.id, s.name, s.sex, s.class_name, s.school, s.major, s.course_type, s.report_no, s.signup_at, s.created_at,
                  ${reqFeePaidSql('s.id')} AS req_paid,
                  CASE WHEN ${feeOkSql('s')} THEN 1 ELSE 0 END AS fee_ok_i
           FROM students s WHERE ${pCond.join(' AND ')} LIMIT 2000`,
          ...pArgs
        ).map(r => ({ ...r, fee_ok: !!r.fee_ok_i }));
        if (!dryRun && !onlyPaid && rawPendAll.some(r => !r.fee_ok)) {
          const { getSettings } = require('./util');
          if (getSettings(q).fee_gate_strict === '1') {
            if (!c.body.override_fee) {
              throw new ApiError(400, '已开启严格缴费门禁：请勾选「仅排已缴清学员」，或由具备权限者填写特批原因放行');
            }
            if (!c.user._system && !c.user.perms.includes('fee.override')) {
              throw new ApiError(403, '缺少「未缴特批放行」权限');
            }
            if (!String(c.body.override_reason || '').trim()) {
              throw new ApiError(400, '特批放行必须填写特批原因');
            }
          }
        }

        if (mode === 'by_school_cols') {
          let skippedUnpaid = 0;
          const candidates = onlyPaid
            ? rawPendAll.filter(r => { if (!r.fee_ok) { skippedUnpaid += 1; return false; } return true; })
            : rawPendAll;
          const orderedAll = sortBySignupOrder(candidates, paidMap);
          const allEmptySeats = q.all(
            `SELECT cs.id, cs.r, cs.c, cs.zone, cs.seat_no
             FROM classroom_seats cs
             WHERE cs.classroom_id=? AND cs.status='seat'
               AND NOT EXISTS (SELECT 1 FROM seat_assign sa WHERE sa.seat_id=cs.id AND sa.active=1)`,
            room.id
          );
          const zones = parseZones(room.zones_json, room.cols);
          const claimedCols = new Set();
          const claimedZoneNames = new Set();
          for (const z of zones) {
            for (const col of z.cols) claimedCols.add(col);
            if (z.cols.length > 0 || allEmptySeats.some(st => st.zone === z.name)) claimedZoneNames.add(z.name);
          }

          const usedSeatIds = new Set();
          const usedStuIds = new Set();
          const assignedList = [];
          const bySchool = [];
          const unmatchedBySchool = [];
          const t = now();

          const doAssign = (stu, st, zoneLabel) => {
            usedSeatIds.add(st.id);
            usedStuIds.add(stu.id);
            if (!dryRun) {
              q.run(
                'INSERT INTO seat_assign(classroom_id,seat_id,student_id,at,by,active) VALUES(?,?,?,?,?,1)',
                room.id, st.id, stu.id, t, c.user.username
              );
            }
            assignedList.push({
              rank: stu.rank,
              student_id: stu.id,
              student_name: stu.name,
              name: stu.name,
              school: stu.school || '',
              class_name: stu.class_name || '',
              signup_at: stu.signup_at || '',
              order_time: stu.order_time,
              order_source: stu.order_source,
              seat_id: st.id,
              seat_no: st.seat_no,
              r: st.r,
              c: st.c,
              zone: zoneLabel || st.zone || '',
            });
          };

          // Determine target school rules
          const rules = [];
          if (schoolFilter) {
            const matchedZones = zones.filter(z => (z.school || z.name) === schoolFilter || z.name === schoolFilter);
            const targetCols = colsFilter.length > 0
              ? colsFilter
              : [...new Set(matchedZones.flatMap(z => z.cols))].sort((a, b) => a - b);
            const targetZoneNames = new Set(matchedZones.map(z => z.name));
            if (targetCols.length > 0 || targetZoneNames.size > 0) {
              rules.push({ school: schoolFilter, cols: targetCols, zoneNames: targetZoneNames });
            }
          } else {
            const groupedRules = new Map();
            for (const z of zones) {
              const sch = String(z.school || z.name || '').trim();
              if (!sch) continue;
              let rule = groupedRules.get(sch);
              if (!rule) { rule = { school: sch, cols: new Set(), zoneNames: new Set() }; groupedRules.set(sch, rule); }
              for (const col of z.cols) rule.cols.add(col);
              rule.zoneNames.add(z.name);
            }
            for (const r of groupedRules.values()) {
              rules.push({ school: r.school, cols: [...r.cols].sort((a, b) => a - b), zoneNames: r.zoneNames });
            }
          }

          const overflowBySchool = new Map();
          const coveredSchools = new Set();
          for (const rule of rules) {
            coveredSchools.add(rule.school);
            const colSet = new Set(rule.cols);
            const pool = sortSeatPool(
              allEmptySeats.filter(st => !usedSeatIds.has(st.id) && (colSet.has(st.c) || (st.zone && rule.zoneNames.has(st.zone))))
            );
            const matchedStus = orderedAll.filter(stu => !usedStuIds.has(stu.id) && String(stu.school || '').trim() === rule.school);
            let assignedCount = 0;
            for (let i = 0; i < matchedStus.length && i < pool.length; i++) {
              doAssign(matchedStus[i], pool[i], rule.school);
              assignedCount += 1;
            }
            const remaining = Math.max(0, matchedStus.length - assignedCount);
            const freeLeft = Math.max(0, pool.length - assignedCount);
            bySchool.push({
              school: rule.school,
              cols: rule.cols,
              assigned_count: assignedCount,
              remaining_unseated: remaining,
              free_seats_left: freeLeft,
            });
            if (remaining > 0) {
              overflowBySchool.set(rule.school, remaining);
            }
          }

          // Track unmatched schools (not covered by any rule)
          const unmatchedCounts = new Map();
          for (const stu of orderedAll) {
            if (usedStuIds.has(stu.id)) continue;
            const sch = String(stu.school || '').trim();
            if (!coveredSchools.has(sch)) {
              unmatchedCounts.set(sch, (unmatchedCounts.get(sch) || 0) + 1);
            }
          }

          // Optional fallback strictly into unclaimed public seats only
          if (fallbackPublic) {
            const pubPool = sortSeatPool(
              allEmptySeats.filter(st => !usedSeatIds.has(st.id) && !claimedCols.has(st.c) && (!st.zone || !claimedZoneNames.has(st.zone)))
            );
            const leftovers = orderedAll.filter(stu => !usedStuIds.has(stu.id));
            let pubIdx = 0;
            for (const stu of leftovers) {
              if (pubIdx >= pubPool.length) break;
              const sch = String(stu.school || '').trim();
              doAssign(stu, pubPool[pubIdx++], '公共列');
              if (overflowBySchool.has(sch)) overflowBySchool.set(sch, Math.max(0, overflowBySchool.get(sch) - 1));
              else if (unmatchedCounts.has(sch)) unmatchedCounts.set(sch, Math.max(0, unmatchedCounts.get(sch) - 1));
            }
          }

          for (const [sch, cnt] of overflowBySchool.entries()) {
            if (cnt > 0) unmatchedBySchool.push({ school: sch, count: cnt, reason: '该校指定列空座不足' });
          }
          for (const [sch, cnt] of unmatchedCounts.entries()) {
            if (cnt > 0) unmatchedBySchool.push({ school: sch, count: cnt, reason: '未指定列' });
          }

          const unseatedLeft = orderedAll.filter(stu => !usedStuIds.has(stu.id)).length;
          return {
            ok: true,
            dry_run: dryRun,
            mode: 'by_school_cols',
            count: assignedList.length,
            assigned: assignedList,
            by_school: bySchool,
            unmatched_by_school: unmatchedBySchool,
            skipped_unpaid: skippedUnpaid,
            unseated_left: unseatedLeft,
          };
        }

        // Legacy default mode (100% backward compatible, now honoring onlyPaid too)
        let legacySkippedUnpaid = 0;
        const legacyCandidates = onlyPaid
          ? rawPendAll.filter(r => { if (!r.fee_ok) { legacySkippedUnpaid += 1; return false; } return true; })
          : rawPendAll;
        const ordered = sortBySignupOrder(legacyCandidates, paidMap);
        const sCond = [
          'cs.classroom_id=?',
          "cs.status='seat'",
          'NOT EXISTS (SELECT 1 FROM seat_assign sa WHERE sa.seat_id=cs.id AND sa.active=1)',
        ];
        const sArgs = [room.id];
        if (zoneFilter) { sCond.push('cs.zone=?'); sArgs.push(zoneFilter); }
        if (colsFilter.length > 0) {
          const ph = colsFilter.map(() => '?').join(',');
          sCond.push(`cs.c IN (${ph})`);
          sArgs.push(...colsFilter);
        }
        const emptySeats = sortSeatPool(
          q.all(
            `SELECT cs.id, cs.r, cs.c, cs.zone, cs.seat_no FROM classroom_seats cs WHERE ${sCond.join(' AND ')}`,
            ...sArgs
          )
        );

        const t = now();
        const details = [];
        const skipped = [];
        let assigned = 0;
        let seatIdx = 0;
        for (const stu of ordered) {
          if (seatIdx >= emptySeats.length) {
            skipped.push({ student_id: stu.id, name: stu.name, why: '目标区域空座已排满' });
            continue;
          }
          const st = emptySeats[seatIdx++];
          if (!dryRun) {
            q.run(
              'INSERT INTO seat_assign(classroom_id,seat_id,student_id,at,by,active) VALUES(?,?,?,?,?,1)',
              room.id, st.id, stu.id, t, c.user.username
            );
          }
          details.push({
            rank: stu.rank,
            student_id: stu.id,
            name: stu.name,
            class_name: stu.class_name || '',
            school: stu.school || '',
            order_time: stu.order_time,
            order_source: stu.order_source,
            seat_id: st.id,
            seat_no: st.seat_no,
            r: st.r,
            c: st.c,
            zone: st.zone || '',
          });
          assigned += 1;
        }
        return { dry_run: dryRun, assigned, skipped, skipped_unpaid: legacySkippedUnpaid, details, empty_available: emptySeats.length };
      };
      const out = dryRun ? exec() : D.tx(exec);
      const count = out.mode === 'by_school_cols' ? out.count : out.assigned;
      if (!dryRun && count > 0) c.emit('classrooms,students');
      return out;
    }},

    // ---- 报到短信网关配置与发送 ----
    { m: 'GET', p: '/api/sms/config', auth: true, h: (c) => {
      if (!c.user._system) throw new ApiError(403, '仅校长系统账号可查看短信网关配置');
      return getSmsConfigPublic(q);
    }},

    { m: 'POST', p: '/api/sms/config', auth: true, audit: '短信配置', h: (c) => {
      if (!c.user._system) throw new ApiError(403, '仅校长系统账号可修改短信网关配置');
      return { ok: true, config: saveSmsConfig(q, c.body, c.user.username) };
    }},

    { m: 'POST', p: '/api/sms/preview', perm: ['student.view', 'sms.send'], h: (c) => {
      const stu = getStudentScoped(q, c, c.body.student_id);
      const rendered = renderCheckinSms(q, stu);
      const cfg = getSmsConfigPublic(q);
      const recentLogs = q.all(
        `SELECT sl.id, sl.phone, sl.provider, sl.status, sl.error, sl.request_id, sl.at, sl.by,
                COALESCE(NULLIF(u.name,''), sl.by, '') AS by_name
         FROM sms_logs sl LEFT JOIN users u ON u.username=sl.by
         WHERE sl.student_id=? ORDER BY sl.id DESC LIMIT 5`,
        stu.id
      );
      return {
        student_id: stu.id,
        student_name: stu.name,
        phone: rendered.phone,
        content: rendered.content,
        params: rendered.params,
        configured: cfg.configured,
        provider: cfg.sms_provider,
        recent_logs: recentLogs,
      };
    }},

    { m: 'POST', p: '/api/sms/send', perm: 'sms.send', audit: '发送报到短信', h: async (c) => {
      const stu = getStudentScoped(q, c, c.body.student_id);
      const mode = c.body.mode === 'copy' ? 'copy' : 'send';
      const rendered = renderCheckinSms(q, stu);
      const content = c.body.content !== undefined && String(c.body.content).trim()
        ? String(c.body.content).trim().slice(0, 600)
        : rendered.content;
      const phone = rendered.phone;
      const t = now();

      if (mode === 'copy') {
        q.run(
          'INSERT INTO sms_logs(student_id,phone,provider,content,params_json,status,error,request_id,at,by) VALUES(?,?,?,?,?,?,?,?,?,?)',
          stu.id, phone, 'offline', content, JSON.stringify(rendered.params), 'copied', '', '', t, c.user.username
        );
        return { ok: true, mode: 'copy', status: 'copied', phone, content };
      }

      if (!/^1\d{10}$/.test(phone)) throw new ApiError(400, '该学员尚未填写合法 11 位手机号，请先补充后再发送短信');
      // 事务内原子占位（status='sending'），防止并发绕过 60 秒限流导致重复扣费
      let logId = 0;
      D.tx(() => {
        checkSmsRateLimit(q, stu.id);
        const ins = q.run(
          'INSERT INTO sms_logs(student_id,phone,provider,content,params_json,status,error,request_id,at,by) VALUES(?,?,?,?,?,?,?,?,?,?)',
          stu.id, phone, 'pending', content, JSON.stringify(rendered.params), 'sending', '', '', now(), c.user.username
        );
        logId = Number(ins.lastInsertRowid);
      });
      let res;
      try {
        res = await sendViaProvider(q, { phone, content, params: rendered.params });
      } catch (e) {
        q.run('DELETE FROM sms_logs WHERE id=? AND status=?', logId, 'sending');
        throw e;
      }
      const status = res.ok ? 'sent' : 'failed';
      q.run(
        'UPDATE sms_logs SET provider=?, status=?, error=?, request_id=?, at=? WHERE id=?',
        res.provider, status, res.error || '', res.request_id || '', now(), logId
      );
      return {
        ok: res.ok,
        mode: 'send',
        status,
        phone,
        content,
        provider: res.provider,
        request_id: res.request_id || '',
        error: res.error || '',
      };
    }},

    { m: 'GET', p: '/api/sms/logs', perm: ['sms.send', 'report.view', 'audit.view'], h: (c) => {
      const limit = Math.max(1, Math.min(200, Math.trunc(Number(c.query.limit)) || 50));
      const sc = scopeSql(c.user, 's.class_name', 's.campus');
      const cond = [];
      const args = [];
      if (c.query.student_id !== undefined && String(c.query.student_id).trim() !== '') {
        const sid = intId(c.query.student_id);
        if (!sid) throw new ApiError(400, 'student_id 参数无效');
        getStudentScoped(q, c, sid);
        cond.push('sl.student_id=?');
        args.push(sid);
      }
      if (sc.clause) { cond.push(sc.clause); args.push(...sc.args); }
      const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
      const rows = q.all(
        `SELECT sl.id, sl.student_id, sl.phone, sl.provider, sl.content, sl.status, sl.error, sl.request_id, sl.at, sl.by,
                COALESCE(s.name, '') AS student_name,
                COALESCE(s.class_name, '') AS class_name,
                COALESCE(NULLIF(u.name,''), sl.by, '') AS by_name
         FROM sms_logs sl
         LEFT JOIN students s ON s.id = sl.student_id
         LEFT JOIN users u ON u.username = sl.by
         ${where}
         ORDER BY sl.id DESC LIMIT ?`,
        ...args, limit
      );
      return { rows };
    }},
  ];
};
