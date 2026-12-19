'use strict';
// 路由组二：宿舍（含调换）/ 物资 / 发书 / 考勤 / 请假销假
const {
  ApiError,
  now,
  today,
  fmtTime,
  isValidDateStr,
  intId,
  assertStudentInScope,
  feeAllPaid,
  inScope,
  scopeSql,
  getStudentScoped,
} = require('./util');
const { checkIdcard, publicStudent } = require('./perm');

const BLOCKED_DORM_STATUSES = ['离校办理中', '已离校'];

module.exports = (D) => {
  const { q, audit } = D;
  const getStudent = (c, id) => getStudentScoped(q, c, id);
  const activeAssign = (sid) => q.one('SELECT * FROM dorm_assign WHERE student_id=? AND active=1', sid);
  const usedBeds = (dormId) => q.one('SELECT COUNT(*) AS n FROM dorm_assign WHERE dorm_id=? AND active=1', dormId).n;

  function assign(student, dorm, user) {
    const old = activeAssign(student.id);
    if (old) q.run('UPDATE dorm_assign SET active=0 WHERE id=?', old.id);
    q.run('INSERT INTO dorm_assign(student_id,dorm_id,at,by,active) VALUES(?,?,?,?,1)', student.id, dorm.id, now(), user.username);
  }

  return [
    // ---- 宿舍 ----
    { m: 'GET', p: '/api/dorms', perm: 'dorm.assign', h: (c) => {
      const usedMap = new Map(q.all('SELECT dorm_id, COUNT(*) AS n FROM dorm_assign WHERE active=1 GROUP BY dorm_id').map(x => [x.dorm_id, x.n]));
      const dorms = q.all('SELECT * FROM dorms ORDER BY building, floor, room').map(d => ({ ...d, used: usedMap.get(d.id) || 0 }));
      const occ = q.all(
        `SELECT da.student_id, da.dorm_id, da.at, da.by,
                COALESCE(NULLIF(u.name,''), da.by, '') AS by_name,
                s.name, s.class_name, s.sex, s.phone, s.status, s.idcard,
                d.building, d.floor, d.room
         FROM dorm_assign da
         JOIN students s ON s.id=da.student_id
         JOIN dorms d ON d.id=da.dorm_id
         LEFT JOIN users u ON u.username=da.by
         WHERE da.active=1
         ORDER BY d.building, d.floor, d.room, s.name`
      ).filter(o => inScope(c.user, o.class_name)).map(publicStudent);
      return { dorms, occupants: occ };
    }},

    { m: 'POST', p: '/api/dorms/save', perm: 'dorm.manage', audit: '宿舍保存', h: (c) => {
      const building = String(c.body.building || '').trim();
      const floor = Number(c.body.floor);
      const room = String(c.body.room || '').trim();
      const sex = c.body.sex === '女' ? '女' : '男';
      const beds = Number(c.body.beds);
      if (!building || !room) throw new ApiError(400, '楼栋和宿舍号必填');
      if (!Number.isInteger(floor) || floor < 1 || floor > 200) throw new ApiError(400, '楼层需为 ≥1 的整数');
      if (!Number.isInteger(beds) || beds < 1 || beds > 20) throw new ApiError(400, '床位数人工输入，范围 1-20');
      if (c.body.id !== undefined && c.body.id !== null && c.body.id !== '') {
        const did = intId(c.body.id);
        const old = did ? q.one('SELECT * FROM dorms WHERE id=?', did) : null;
        if (!old) throw new ApiError(404, '找不到宿舍');
        const used = usedBeds(old.id);
        if (sex !== old.sex && used > 0) throw new ApiError(400, '宿舍已有人入住，不能改性别');
        if (beds < used) throw new ApiError(400, `已住 ${used} 人，床位数不能小于在住人数`);
        try {
          q.run(
            'UPDATE dorms SET building=?, floor=?, room=?, sex=?, beds=?, bad=?, note=? WHERE id=?',
            building, floor, room, sex, beds, c.body.bad ? 1 : 0, String(c.body.note || '').slice(0, 200), old.id
          );
        } catch (e) {
          if (/UNIQUE/i.test(String(e.message))) throw new ApiError(409, '该楼栋已有这个宿舍号（不能与现有宿舍重名）');
          throw e;
        }
        return { ok: true };
      }
      if (q.one('SELECT id FROM dorms WHERE building=? AND room=?', building, room)) {
        throw new ApiError(409, '该楼栋已有这个宿舍号');
      }
      q.run(
        'INSERT INTO dorms(building,floor,room,sex,beds,bad,note) VALUES(?,?,?,?,?,?,?)',
        building, floor, room, sex, beds, c.body.bad ? 1 : 0, String(c.body.note || '').slice(0, 200)
      );
      return { ok: true };
    }},

    { m: 'POST', p: '/api/dorms/delete', perm: 'dorm.manage', audit: '宿舍删除', h: (c) => {
      const did = intId(c.body.id);
      const d = did ? q.one('SELECT * FROM dorms WHERE id=?', did) : null;
      if (!d) throw new ApiError(404, '找不到宿舍');
      if (usedBeds(d.id)) throw new ApiError(400, '宿舍有人住，不能删');
      q.run('DELETE FROM dorms WHERE id=?', d.id);
      return { ok: true };
    }},

    { m: 'POST', p: '/api/dorm/auto', perm: 'dorm.assign', audit: '宿舍自动分配', h: (c) => {
      let assigned = 0;
      const skipped = [];
      const details = [];
      D.tx(() => {
        const sc = scopeSql(c.user, 'class_name');
        const pend = q.all(
          `SELECT * FROM students WHERE status='报到中' ${sc.clause ? 'AND ' + sc.clause : ''} ORDER BY id`,
          ...sc.args
        );
        const usedMap = new Map(q.all('SELECT dorm_id, COUNT(*) AS n FROM dorm_assign WHERE active=1 GROUP BY dorm_id').map(x => [x.dorm_id, x.n]));
        const hasDorm = new Set(q.all('SELECT student_id FROM dorm_assign WHERE active=1').map(x => x.student_id));
        const dorms = q.all('SELECT * FROM dorms WHERE bad=0 ORDER BY building, floor, room');

        for (const s of pend) {
          if (hasDorm.has(s.id)) { skipped.push({ id: s.id, name: s.name, why: '已有在住宿舍' }); continue; }
          if (!feeAllPaid(q, s.id)) { skipped.push({ id: s.id, name: s.name, why: '缴费未齐' }); continue; }
          const target = dorms.find(d => d.sex === s.sex && (usedMap.get(d.id) || 0) < d.beds);
          if (!target) { skipped.push({ id: s.id, name: s.name, why: `没有空的「${s.sex}」宿舍床位` }); continue; }
          assign(s, target, c.user);
          usedMap.set(target.id, (usedMap.get(target.id) || 0) + 1);
          hasDorm.add(s.id);
          q.run(`UPDATE students SET status='在训' WHERE id=?`, s.id);
          details.push({
            id: s.id,
            name: s.name,
            sex: s.sex,
            class_name: s.class_name,
            building: target.building,
            floor: target.floor,
            room: target.room,
          });
          assigned += 1;
        }
      });
      return { assigned, skipped, details };
    }},

    { m: 'POST', p: '/api/dorm/assign', perm: 'dorm.assign', audit: '宿舍分配', h: (c) => {
      const s = getStudent(c, c.body.student_id);
      if (BLOCKED_DORM_STATUSES.includes(s.status)) throw new ApiError(400, `该生状态为「${s.status}」，不能分配宿舍`);
      const did = intId(c.body.dorm_id);
      if (!did) throw new ApiError(404, '找不到宿舍');
      D.tx(() => {
        const d = q.one('SELECT * FROM dorms WHERE id=?', did);
        if (!d) throw new ApiError(404, '找不到宿舍');
        if (d.bad) throw new ApiError(400, '该宿舍已标记为坏宿舍，不能分配');
        if (d.sex !== s.sex) throw new ApiError(400, `性别不符：${s.sex} 生只能分「${d.sex}」宿舍`);
        const old = activeAssign(s.id);
        if (old && old.dorm_id === d.id) throw new ApiError(400, '该生已在这个宿舍');
        if (usedBeds(d.id) >= d.beds) throw new ApiError(400, '该宿舍床位已满');
        assign(s, d, c.user);
        if (['已导入', '报到中'].includes(s.status)) q.run(`UPDATE students SET status='在训' WHERE id=?`, s.id);
      });
      return { ok: true };
    }},

    { m: 'POST', p: '/api/dorm/swap', perm: 'dorm.assign', h: (c) => {
      const a = getStudent(c, c.body.a);
      const b = getStudent(c, c.body.b);
      if (a.id === b.id) throw new ApiError(400, '不能选择同一个学生');
      if (BLOCKED_DORM_STATUSES.includes(a.status) || BLOCKED_DORM_STATUSES.includes(b.status)) {
        throw new ApiError(400, '离校办理中或已离校的学生不能调换宿舍');
      }
      if (a.sex !== b.sex) throw new ApiError(400, '只能同性别学生之间调换宿舍');
      D.tx(() => {
        const aa = activeAssign(a.id);
        const bb = activeAssign(b.id);
        if (!aa && !bb) throw new ApiError(400, '两人都没有宿舍，请用「分配」');
        if (aa && bb && aa.dorm_id === bb.dorm_id) throw new ApiError(400, '两人已在同一宿舍');
        const t = now();
        if (aa && bb) {
          // 保留调宿历史：先停用旧记录再插入新记录
          q.run('UPDATE dorm_assign SET active=0 WHERE id IN (?,?)', aa.id, bb.id);
          q.run('INSERT INTO dorm_assign(student_id,dorm_id,at,by,active) VALUES(?,?,?,?,1)', a.id, bb.dorm_id, t, c.user.username);
          q.run('INSERT INTO dorm_assign(student_id,dorm_id,at,by,active) VALUES(?,?,?,?,1)', b.id, aa.dorm_id, t, c.user.username);
        } else if (aa) {
          q.run('UPDATE dorm_assign SET active=0 WHERE id=?', aa.id);
          q.run('INSERT INTO dorm_assign(student_id,dorm_id,at,by,active) VALUES(?,?,?,?,1)', b.id, aa.dorm_id, t, c.user.username);
          if (['已导入', '报到中'].includes(b.status)) q.run(`UPDATE students SET status='在训' WHERE id=?`, b.id);
        } else {
          q.run('UPDATE dorm_assign SET active=0 WHERE id=?', bb.id);
          q.run('INSERT INTO dorm_assign(student_id,dorm_id,at,by,active) VALUES(?,?,?,?,1)', a.id, bb.dorm_id, t, c.user.username);
          if (['已导入', '报到中'].includes(a.status)) q.run(`UPDATE students SET status='在训' WHERE id=?`, a.id);
        }
        audit(c.user.username, '宿舍调换', `${a.id}/${b.id}`, `${a.name} ↔ ${b.name}`);
      });
      return { ok: true };
    }},

    // ---- 物资 ----
    { m: 'GET', p: '/api/supplies/catalog', perm: 'student.view', h: () => ({
      catalog: q.all('SELECT * FROM supplies_catalog WHERE archived=0 ORDER BY id'),
    })},

    { m: 'POST', p: '/api/supplies/catalog', perm: 'supply.record', audit: '物资目录', h: (c) => {
      if (c.body.delete_id !== undefined && c.body.delete_id !== null && c.body.delete_id !== '') {
        const id = intId(c.body.delete_id);
        if (!id) throw new ApiError(404, '找不到该物资');
        const refs = q.one('SELECT COUNT(*) AS n FROM supply_state WHERE item_id=?', id).n;
        if (refs > 0) {
          // 已有领取记录时软归档，防止离校退押金被孤儿记录永久卡死
          q.run('UPDATE supplies_catalog SET archived=1 WHERE id=?', id);
          return { ok: true, archived: true };
        }
        q.run('DELETE FROM supplies_catalog WHERE id=?', id);
        return { ok: true };
      }
      const name = String(c.body.name || '').trim();
      if (!name || name.length > 50) throw new ApiError(400, '物资名必填（1-50 字）');
      const archived = q.one('SELECT id FROM supplies_catalog WHERE name=? AND archived=1', name);
      if (archived) {
        q.run('UPDATE supplies_catalog SET archived=0 WHERE id=?', archived.id);
        return { ok: true, restored: true };
      }
      try { q.run('INSERT INTO supplies_catalog(name) VALUES(?)', name); }
      catch { throw new ApiError(409, '物资已存在'); }
      return { ok: true };
    }},

    { m: 'GET', p: '/api/supplies/overview', perm: 'student.view', h: (c) => {
      const catalog = q.all('SELECT * FROM supplies_catalog WHERE archived=0 ORDER BY id');
      const sc = scopeSql(c.user, 's.class_name');
      const stus = q.all(
        `SELECT s.id, s.name, s.idcard, s.sex, s.phone, s.class_name, s.status
         FROM students s ${sc.clause ? 'WHERE ' + sc.clause : ''}
         ORDER BY CASE WHEN s.status IN ('报到中','在训') THEN 0 ELSE 1 END, s.id DESC
         LIMIT 2000`,
        ...sc.args
      );
      const recs = q.all(
        `SELECT ss.student_id, ss.item_id, ss.status, ss.note, ss.at, ss.by,
                COALESCE(NULLIF(u.name,''), ss.by, '') AS by_name
         FROM supply_state ss LEFT JOIN users u ON u.username=ss.by`
      );
      const byStu = new Map();
      for (const r of recs) {
        let m = byStu.get(r.student_id);
        if (!m) { m = {}; byStu.set(r.student_id, m); }
        m[r.item_id] = r;
      }
      const students = stus.map(raw => {
        const s = publicStudent(raw);
        const im = byStu.get(s.id) || {};
        let got = 0, lack = 0, ret = 0, latestAt = '', latestBy = '';
        for (const it of catalog) {
          const r = im[it.id];
          if (!r) continue;
          if (r.status === '已领') got += 1;
          else if (r.status === '缺') lack += 1;
          else if (r.status === '已还') ret += 1;
          if (r.at && r.at >= latestAt) { latestAt = r.at; latestBy = r.by_name || r.by || ''; }
        }
        return { ...s, items: im, got, lack, ret, latest_at: latestAt, latest_by_name: latestBy };
      });
      const classes = [...new Set(stus.map(s => s.class_name).filter(Boolean))].sort();
      return { catalog, students, classes };
    }},

    { m: 'POST', p: '/api/supply/list', perm: 'student.view', h: (c) => {
      const s = getStudent(c, c.body.student_id);
      return {
        records: q.all(
          `SELECT ss.*, COALESCE(NULLIF(u.name,''), ss.by, '') AS by_name, sc.name, sc.archived
           FROM supply_state ss
           JOIN supplies_catalog sc ON sc.id=ss.item_id
           LEFT JOIN users u ON u.username=ss.by
           WHERE ss.student_id=?`,
          s.id
        ),
        catalog: q.all('SELECT * FROM supplies_catalog WHERE archived=0 ORDER BY id'),
      };
    }},

    { m: 'POST', p: '/api/supply/set', perm: 'supply.record', audit: '物资登记', h: (c) => {
      const s = getStudent(c, c.body.student_id);
      const itemId = intId(c.body.item_id);
      const item = itemId ? q.one('SELECT * FROM supplies_catalog WHERE id=? AND archived=0', itemId) : null;
      if (!item) throw new ApiError(404, '找不到该物资');
      const st = ['已领', '未领', '缺'].includes(c.body.status) ? c.body.status : '未领';
      q.run(
        `INSERT INTO supply_state(student_id,item_id,status,note,at,by) VALUES(?,?,?,?,?,?)
         ON CONFLICT(student_id,item_id) DO UPDATE SET status=excluded.status, note=excluded.note, at=excluded.at, by=excluded.by`,
        s.id, item.id, st, String(c.body.note || '').slice(0, 200), now(), c.user.username
      );
      return { ok: true };
    }},

    // ---- 发书 ----
    { m: 'GET', p: '/api/books/catalog', perm: 'student.view', h: () => ({
      catalog: q.all('SELECT * FROM books_catalog WHERE archived=0 ORDER BY id'),
    })},

    { m: 'POST', p: '/api/books/catalog', perm: 'book.give', audit: '书目维护', h: (c) => {
      if (c.body.delete_id !== undefined && c.body.delete_id !== null && c.body.delete_id !== '') {
        const id = intId(c.body.delete_id);
        if (!id) throw new ApiError(404, '找不到该书');
        const refs = q.one('SELECT COUNT(*) AS n FROM book_state WHERE book_id=?', id).n;
        if (refs > 0) {
          q.run('UPDATE books_catalog SET archived=1 WHERE id=?', id);
          return { ok: true, archived: true };
        }
        q.run('DELETE FROM books_catalog WHERE id=?', id);
        return { ok: true };
      }
      const name = String(c.body.name || '').trim();
      if (!name || name.length > 60) throw new ApiError(400, '书名必填（1-60 字）');
      const archived = q.one('SELECT id FROM books_catalog WHERE name=? AND archived=1', name);
      if (archived) {
        q.run('UPDATE books_catalog SET archived=0 WHERE id=?', archived.id);
        return { ok: true, restored: true };
      }
      try { q.run('INSERT INTO books_catalog(name) VALUES(?)', name); }
      catch { throw new ApiError(409, '书目已存在'); }
      return { ok: true };
    }},

    { m: 'POST', p: '/api/book/give', perm: 'book.give', audit: '发书', h: (c) => {
      const s = getStudent(c, c.body.student_id);
      const bookId = intId(c.body.book_id);
      const book = bookId ? q.one('SELECT * FROM books_catalog WHERE id=? AND archived=0', bookId) : null;
      if (!book) throw new ApiError(404, '找不到该书');
      const delta = c.body.delta === -1 ? -1 : 1;
      const t = now();
      if (delta === -1) {
        const cur = q.one('SELECT count FROM book_state WHERE student_id=? AND book_id=?', s.id, book.id);
        const next = Math.max(0, (cur ? cur.count : 0) - 1);
        q.run('UPDATE book_state SET count=?, at=?, by=? WHERE student_id=? AND book_id=?', next, t, c.user.username, s.id, book.id);
        return { ok: true, count: next };
      }
      q.run(
        `INSERT INTO book_state(student_id,book_id,count,at,by) VALUES(?,?,1,?,?)
         ON CONFLICT(student_id,book_id) DO UPDATE SET count=count+1, at=excluded.at, by=excluded.by`,
        s.id, book.id, t, c.user.username
      );
      const n = q.one('SELECT count FROM book_state WHERE student_id=? AND book_id=?', s.id, book.id).count;
      return { ok: true, count: n };
    }},

    { m: 'GET', p: '/api/books/overview', perm: 'student.view', h: (c) => {
      const catalog = q.all('SELECT * FROM books_catalog WHERE archived=0 ORDER BY id');
      const sc = scopeSql(c.user, 's.class_name');
      const stus = q.all(
        `SELECT s.id, s.name, s.idcard, s.sex, s.phone, s.class_name, s.status
         FROM students s ${sc.clause ? 'WHERE ' + sc.clause : ''}
         ORDER BY CASE WHEN s.status IN ('报到中','在训') THEN 0 ELSE 1 END, s.id DESC
         LIMIT 2000`,
        ...sc.args
      );
      const recs = q.all(
        `SELECT bs.student_id, bs.book_id, bs.count, bs.at, bs.by,
                COALESCE(NULLIF(u.name,''), bs.by, '') AS by_name
         FROM book_state bs LEFT JOIN users u ON u.username=bs.by`
      );
      const byStu = new Map();
      for (const r of recs) {
        let m = byStu.get(r.student_id);
        if (!m) { m = {}; byStu.set(r.student_id, m); }
        m[r.book_id] = r;
      }
      const students = stus.map(raw => {
        const s = publicStudent(raw);
        const im = byStu.get(s.id) || {};
        let kinds = 0, totalCount = 0, latestAt = '', latestBy = '';
        for (const bk of catalog) {
          const r = im[bk.id];
          if (!r || !r.count) continue;
          kinds += 1;
          totalCount += Number(r.count) || 0;
          if (r.at && r.at >= latestAt) { latestAt = r.at; latestBy = r.by_name || r.by || ''; }
        }
        return { ...s, items: im, kinds, total_count: totalCount, latest_at: latestAt, latest_by_name: latestBy };
      });
      const classes = [...new Set(stus.map(s => s.class_name).filter(Boolean))].sort();
      return { catalog, students, classes };
    }},

    { m: 'POST', p: '/api/book/list', perm: 'student.view', h: (c) => {
      const s = getStudent(c, c.body.student_id);
      return {
        records: q.all(
          `SELECT bs.*, COALESCE(NULLIF(u.name,''), bs.by, '') AS by_name, bc.name
           FROM book_state bs
           JOIN books_catalog bc ON bc.id=bs.book_id
           LEFT JOIN users u ON u.username=bs.by
           WHERE bs.student_id=?`,
          s.id
        ),
        catalog: q.all('SELECT * FROM books_catalog WHERE archived=0 ORDER BY id'),
      };
    }},

    // ---- 考勤 ----
    { m: 'POST', p: '/api/att/tap', perm: 'att.view', audit: '刷卡打卡', h: (c) => {
      const chk = checkIdcard(c.body.idcard);
      if (!chk.ok) throw new ApiError(400, chk.why);
      const s = q.one('SELECT * FROM students WHERE idcard=?', chk.id);
      if (!s) return { known: false, msg: '系统里没有这个身份证号，不是我们的学生' };
      assertStudentInScope(c.user, s);
      const hasPhoto = !!q.one('SELECT student_id FROM photos WHERE student_id=?', s.id);
      const safe = { id: s.id, name: s.name, sex: s.sex, class_name: s.class_name, status: s.status };
      if (s.status === '已离校') {
        return { known: true, student: safe, has_photo: hasPhoto, msg: '该学生已离校，打卡拒绝', refused: true };
      }
      const d = today();
      const exist = q.one('SELECT * FROM attendance WHERE student_id=? AND date=?', s.id, d);
      if (exist) {
        return { known: true, student: safe, has_photo: hasPhoto, msg: `今日已打卡（${fmtTime(exist.at)}）`, duplicate: true };
      }
      const leave = q.one(`SELECT id FROM leaves WHERE student_id=? AND status='open' AND ? BETWEEN from_d AND to_d`, s.id, d);
      const t = now();
      q.run(
        'INSERT INTO attendance(student_id,date,at,by,note) VALUES(?,?,?,?,?)',
        s.id, d, t, c.user.username, leave ? '请假期间刷卡' : ''
      );
      return {
        known: true,
        student: safe,
        has_photo: hasPhoto,
        leave_open: !!leave,
        msg: `打卡成功 ${fmtTime(t)}`,
      };
    }},

    { m: 'GET', p: '/api/att/day', perm: 'att.view', h: (c) => {
      const d = c.query.date ? String(c.query.date) : today();
      if (!isValidDateStr(d)) throw new ApiError(400, '日期格式不对（需 YYYY-MM-DD）');
      const isHist = d < today();
      const sc = scopeSql(c.user, 'class_name');
      const taps = q.all(
        `SELECT a.student_id, a.at, a.manual, a.note, a.by,
                COALESCE(NULLIF(u.name,''), a.by, '') AS by_name
         FROM attendance a LEFT JOIN users u ON u.username=a.by
         WHERE a.date=?`,
        d
      );
      const tapMap = new Map(taps.map(t => [t.student_id, t]));
      const activeStudents = q.all(
        `SELECT id, name, sex, class_name, status FROM students
         WHERE status IN ('在训','请假中','报到中') ${sc.clause ? 'AND ' + sc.clause : ''}`,
        ...sc.args
      );
      const byId = new Map(activeStudents.map(s => [s.id, s]));
      if (isHist && taps.length) {
        const missingIds = taps.map(t => t.student_id).filter(id => !byId.has(id));
        if (missingIds.length) {
          const ph = missingIds.map(() => '?').join(',');
          const extra = q.all(`SELECT id, name, sex, class_name, status FROM students WHERE id IN (${ph})`, ...missingIds)
            .filter(s => inScope(c.user, s.class_name));
          for (const s of extra) byId.set(s.id, s);
        }
      }
      // 历史日期兼容已销假请假单，避免过往请假被误统计为缺勤
      const leaveSql = isHist
        ? `SELECT student_id FROM leaves WHERE ? BETWEEN from_d AND to_d`
        : `SELECT student_id FROM leaves WHERE status='open' AND ? BETWEEN from_d AND to_d`;
      const leaveSet = new Set(q.all(leaveSql, d).map(l => l.student_id));
      const students = [...byId.values()];
      return {
        date: d,
        rows: students.map(s => ({
          ...s,
          tap: tapMap.get(s.id) || null,
          leave_open: leaveSet.has(s.id),
          state: tapMap.get(s.id) ? '出勤' : (leaveSet.has(s.id) ? '请假' : '缺勤'),
        })),
      };
    }},

    { m: 'POST', p: '/api/att/manual', perm: 'att.manual', audit: '补卡', h: (c) => {
      const s = getStudent(c, c.body.student_id);
      const d = c.body.date ? String(c.body.date) : today();
      if (!isValidDateStr(d)) throw new ApiError(400, '日期格式不对（需 YYYY-MM-DD）');
      if (c.body.remove) {
        q.run('DELETE FROM attendance WHERE student_id=? AND date=?', s.id, d);
        return { ok: true, msg: '已删除该日打卡' };
      }
      const exist = q.one('SELECT id FROM attendance WHERE student_id=? AND date=?', s.id, d);
      if (exist) throw new ApiError(409, '该生当日已有打卡记录');
      q.run(
        'INSERT INTO attendance(student_id,date,at,by,manual,note) VALUES(?,?,?,?,1,?)',
        s.id, d, now(), c.user.username, String(c.body.note || '人工补卡').slice(0, 100)
      );
      return { ok: true };
    }},

    // ---- 请假销假 ----
    { m: 'GET', p: '/api/leaves', perm: ['leave.record', 'leave.close'], h: (c) => {
      const cond = [];
      const args = [];
      if (c.query.open) cond.push(`l.status='open'`);
      const sc = scopeSql(c.user, 's.class_name');
      if (sc.clause) { cond.push(sc.clause); args.push(...sc.args); }
      const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
      const rows = q.all(
        `SELECT l.*, COALESCE(NULLIF(u.name,''), l.by, '') AS by_name,
                COALESCE(NULLIF(uc.name,''), l.closed_by, '') AS closed_by_name,
                s.name, s.sex, s.class_name, s.idcard
         FROM leaves l
         JOIN students s ON s.id=l.student_id
         LEFT JOIN users u ON u.username=l.by
         LEFT JOIN users uc ON uc.username=l.closed_by
         ${where} ORDER BY l.id DESC LIMIT 500`,
        ...args
      );
      return { leaves: rows.map(publicStudent) };
    }},

    { m: 'POST', p: '/api/leave/add', perm: 'leave.record', audit: '登记请假', h: (c) => {
      const s = getStudent(c, c.body.student_id);
      if (['已导入', '离校办理中', '已离校'].includes(s.status)) {
        throw new ApiError(400, `当前状态「${s.status}」不能登记请假`);
      }
      const from = String(c.body.from || '').slice(0, 10);
      const to = String(c.body.to || '').slice(0, 10);
      if (!isValidDateStr(from) || !isValidDateStr(to) || to < from) throw new ApiError(400, '请假日期不对');
      const td = today();
      D.tx(() => {
        const ov = q.one(`SELECT id FROM leaves WHERE student_id=? AND status='open' AND from_d<=? AND to_d>=?`, s.id, to, from);
        if (ov) throw new ApiError(409, '该生在所选日期已有未销假的请假单，请先销假或调整日期');
        q.run(
          'INSERT INTO leaves(student_id,from_d,to_d,reason,by,at) VALUES(?,?,?,?,?,?)',
          s.id, from, to, String(c.body.reason || '').slice(0, 200), c.user.username, now()
        );
        // 仅当今日落入请假区间时才立即切为「请假中」
        if (s.status === '在训' && from <= td && td <= to) {
          q.run(`UPDATE students SET status='请假中' WHERE id=?`, s.id);
        }
      });
      return { ok: true };
    }},

    { m: 'POST', p: '/api/leave/close', perm: 'leave.close', audit: '销假', h: (c) => {
      const lid = intId(c.body.id);
      if (!lid) throw new ApiError(404, '找不到请假单');
      const td = today();
      D.tx(() => {
        const l = q.one('SELECT * FROM leaves WHERE id=?', lid);
        if (!l) throw new ApiError(404, '找不到请假单');
        const s = q.one('SELECT * FROM students WHERE id=?', l.student_id);
        assertStudentInScope(c.user, s);
        if (l.status === 'closed') throw new ApiError(409, '已销过假');
        q.run(`UPDATE leaves SET status='closed', closed_at=?, closed_by=? WHERE id=?`, now(), c.user.username, l.id);
        if (s && s.status === '请假中') {
          const other = q.one(
            `SELECT id FROM leaves WHERE student_id=? AND status='open' AND from_d<=? AND to_d>=?`,
            s.id, td, td
          );
          if (!other) q.run(`UPDATE students SET status='在训' WHERE id=?`, s.id);
        }
      });
      return { ok: true };
    }},
  ];
};
