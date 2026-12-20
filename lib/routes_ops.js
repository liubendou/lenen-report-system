'use strict';
// 路由组二：宿舍（含调换）/ 物资 / 发书 / 考勤 / 请假销假
const {
  ApiError,
  now,
  today,
  fmtDT,
  fmtTime,
  isValidDateStr,
  intId,
  assertStudentInScope,
  REQ_FEE_COUNT,
  reqFeePaidSql,
  inScope,
  scopeSql,
  getStudentScoped,
  getSettings,
  syncLeaveStatuses,
} = require('./util');
const { checkIdcard, publicStudent, REQUIRED_FEE_ITEMS } = require('./perm');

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
      const sc = scopeSql(c.user, 's.class_name');
      const pendingLimit = 2000;
      const pendingRaw = q.all(
        `SELECT s.id, s.name, s.idcard, s.sex, s.phone, s.class_name, s.status, s.checkin_at,
                ${reqFeePaidSql('s.id')} AS req_paid
         FROM students s
         WHERE s.status IN ('报到中','在训','已导入')
           AND NOT EXISTS (SELECT 1 FROM dorm_assign da WHERE da.student_id=s.id AND da.active=1)
           ${sc.clause ? 'AND ' + sc.clause : ''}
         ORDER BY CASE WHEN req_paid=${REQ_FEE_COUNT} THEN 0 ELSE 1 END,
                  CASE s.status WHEN '报到中' THEN 0 WHEN '在训' THEN 1 ELSE 2 END,
                  s.id ASC
         LIMIT ?`,
        ...sc.args, pendingLimit + 1
      );
      const pendingTruncated = pendingRaw.length > pendingLimit;
      const pending = (pendingTruncated ? pendingRaw.slice(0, pendingLimit) : pendingRaw).map(r => {
        const pub = publicStudent(r);
        pub.fee_ok = Number(r.req_paid) === REQ_FEE_COUNT;
        return pub;
      });
      return { dorms, occupants: occ, pending, pending_truncated: pendingTruncated, pending_limit: pendingLimit };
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
        c.emit('dorms');
        return { ok: true };
      }
      if (q.one('SELECT id FROM dorms WHERE building=? AND room=?', building, room)) {
        throw new ApiError(409, '该楼栋已有这个宿舍号');
      }
      q.run(
        'INSERT INTO dorms(building,floor,room,sex,beds,bad,note) VALUES(?,?,?,?,?,?,?)',
        building, floor, room, sex, beds, c.body.bad ? 1 : 0, String(c.body.note || '').slice(0, 200)
      );
      c.emit('dorms');
      return { ok: true };
    }},

    { m: 'POST', p: '/api/dorms/batch-create', perm: 'dorm.manage', audit: '批量建宿舍', h: (c) => {
      const rooms = Array.isArray(c.body.rooms) ? c.body.rooms : [];
      if (!rooms.length) throw new ApiError(400, '请提供要创建的宿舍列表');
      if (rooms.length > 500) throw new ApiError(400, '单次最多批量创建 500 间宿舍');
      const skipExisting = c.body.skip_existing !== false;
      let created = 0;
      let skipped = 0;
      const errors = [];
      D.tx(() => {
        for (let i = 0; i < rooms.length; i++) {
          const it = rooms[i] || {};
          const building = String(it.building || '').trim().slice(0, 40);
          const floor = Number(it.floor);
          const room = String(it.room || '').trim().slice(0, 30);
          const sex = it.sex === '女' ? '女' : '男';
          const beds = Number(it.beds);
          if (!building || !room) { errors.push({ idx: i + 1, msg: '缺楼栋或宿舍号' }); continue; }
          if (!Number.isInteger(floor) || floor < 1 || floor > 200) { errors.push({ idx: i + 1, msg: `${room} 楼层非法` }); continue; }
          if (!Number.isInteger(beds) || beds < 1 || beds > 20) { errors.push({ idx: i + 1, msg: `${room} 床位数需 1-20` }); continue; }
          if (q.one('SELECT id FROM dorms WHERE building=? AND room=?', building, room)) {
            if (skipExisting) { skipped += 1; continue; }
            errors.push({ idx: i + 1, msg: `${building} ${room} 已存在` });
            continue;
          }
          q.run(
            'INSERT INTO dorms(building,floor,room,sex,beds,bad,note) VALUES(?,?,?,?,?,?,?)',
            building, floor, room, sex, beds, it.bad ? 1 : 0, String(it.note || '').slice(0, 200)
          );
          created += 1;
        }
      });
      if (created > 0) c.emit('dorms');
      return { ok: true, created, skipped, errors };
    }},

    { m: 'POST', p: '/api/dorms/delete', perm: 'dorm.manage', audit: '宿舍删除', h: (c) => {
      const did = intId(c.body.id);
      const d = did ? q.one('SELECT * FROM dorms WHERE id=?', did) : null;
      if (!d) throw new ApiError(404, '找不到宿舍');
      if (usedBeds(d.id)) throw new ApiError(400, '宿舍有人住，不能删');
      q.run('DELETE FROM dorms WHERE id=?', d.id);
      c.emit('dorms');
      return { ok: true };
    }},

    { m: 'POST', p: '/api/dorm/unassign', perm: 'dorm.assign', h: (c) => {
      const s = getStudent(c, c.body.student_id);
      if (BLOCKED_DORM_STATUSES.includes(s.status)) {
        throw new ApiError(400, `该生状态为「${s.status}」，不能退床`);
      }
      let prev = '';
      D.tx(() => {
        const cur = activeAssign(s.id);
        if (!cur) throw new ApiError(400, '该生当前没有在住宿舍');
        const dm = q.one('SELECT building, room FROM dorms WHERE id=?', cur.dorm_id);
        prev = dm ? `${dm.building} ${dm.room}` : `#${cur.dorm_id}`;
        q.run('UPDATE dorm_assign SET active=0 WHERE id=?', cur.id);
        if (s.status === '在训') q.run("UPDATE students SET status='报到中' WHERE id=?", s.id);
        audit(c.user.username, '宿舍退床', String(s.id), `${s.name} 退离 ${prev}${c.body.note ? '：' + String(c.body.note).slice(0, 80) : ''}`);
      });
      c.emit('dorms,students');
      return { ok: true, prev };
    }},

    { m: 'POST', p: '/api/dorm/quick-assign', perm: 'dorm.assign', h: (c) => {
      const s = getStudent(c, c.body.student_id);
      if (BLOCKED_DORM_STATUSES.includes(s.status)) throw new ApiError(400, `该生状态为「${s.status}」，不能分配宿舍`);
      const strategy = c.body.strategy === 'compact' ? 'compact' : 'class';
      const bFilter = String(c.body.building || '').trim();
      let picked = null;
      D.tx(() => {
        if (activeAssign(s.id)) throw new ApiError(400, '该生已有在住宿舍，如需换房请用调换/编辑');
        const usedMap = new Map(q.all('SELECT dorm_id, COUNT(*) AS n FROM dorm_assign WHERE active=1 GROUP BY dorm_id').map(x => [x.dorm_id, x.n]));
        const dorms = q.all(
          bFilter ? 'SELECT * FROM dorms WHERE bad=0 AND sex=? AND building=? ORDER BY building, floor, room'
                  : 'SELECT * FROM dorms WHERE bad=0 AND sex=? ORDER BY building, floor, room',
          ...(bFilter ? [s.sex, bFilter] : [s.sex])
        ).filter(d => (usedMap.get(d.id) || 0) < d.beds);
        if (!dorms.length) throw new ApiError(400, `没有空的「${s.sex}」宿舍床位`);
        if (strategy === 'class' && s.class_name) {
          const mates = q.all(
            `SELECT da.dorm_id, d.building, d.floor FROM dorm_assign da
             JOIN students st ON st.id=da.student_id
             JOIN dorms d ON d.id=da.dorm_id
             WHERE da.active=1 AND st.class_name=? AND st.sex=?`,
            s.class_name, s.sex
          );
          const mateRooms = new Map();
          const mateFloors = new Set();
          for (const m of mates) {
            mateRooms.set(m.dorm_id, (mateRooms.get(m.dorm_id) || 0) + 1);
            mateFloors.add(`${m.building}#${m.floor}`);
          }
          dorms.sort((a, b) => {
            const ra = mateRooms.get(a.id) || 0;
            const rb = mateRooms.get(b.id) || 0;
            if (ra !== rb) return rb - ra;
            const fa = mateFloors.has(`${a.building}#${a.floor}`) ? 1 : 0;
            const fb = mateFloors.has(`${b.building}#${b.floor}`) ? 1 : 0;
            if (fa !== fb) return fb - fa;
            return (usedMap.get(b.id) || 0) - (usedMap.get(a.id) || 0);
          });
        }
        picked = dorms[0];
        assign(s, picked, c.user);
        if (['已导入', '报到中'].includes(s.status)) q.run("UPDATE students SET status='在训' WHERE id=?", s.id);
        audit(c.user.username, '宿舍一键分配', String(s.id), `${s.name} → ${picked.building} ${picked.room}`);
      });
      c.emit('dorms,students');
      return { ok: true, dorm: picked };
    }},

    { m: 'GET', p: '/api/dorm/history', perm: ['dorm.assign', 'student.view'], h: (c) => {
      const sid = c.query.student_id ? intId(c.query.student_id) : null;
      const did = c.query.dorm_id ? intId(c.query.dorm_id) : null;
      if (!sid && !did) throw new ApiError(400, '缺少 student_id 或 dorm_id');
      if (sid) getStudent(c, sid);
      const rows = q.all(
        `SELECT da.id, da.student_id, da.dorm_id, da.at, da.by, da.active,
                COALESCE(NULLIF(u.name,''), da.by, '') AS by_name,
                s.name, s.sex, s.class_name, s.idcard,
                d.building, d.floor, d.room
         FROM dorm_assign da
         LEFT JOIN students s ON s.id=da.student_id
         LEFT JOIN dorms d ON d.id=da.dorm_id
         LEFT JOIN users u ON u.username=da.by
         WHERE ${sid ? 'da.student_id=?' : 'da.dorm_id=?'}
         ORDER BY da.id DESC LIMIT 50`,
        sid || did
      ).filter(r => inScope(c.user, r.class_name)).map(publicStudent);
      return { rows };
    }},

    { m: 'POST', p: '/api/dorm/auto', perm: 'dorm.assign', h: (c) => {
      const dryRun = !!c.body.dry_run;
      const strategy = c.body.strategy === 'class' ? 'class' : 'compact';
      const bFilter = String(c.body.building || '').trim();
      let assigned = 0;
      const skipped = [];
      const details = [];
      const run = () => {
        const sc = scopeSql(c.user, 'class_name');
        const pend = q.all(
          `SELECT * FROM students WHERE status='报到中' ${sc.clause ? 'AND ' + sc.clause : ''} ORDER BY ${strategy === 'class' ? 'class_name, id' : 'id'}`,
          ...sc.args
        );
        const usedMap = new Map(q.all('SELECT dorm_id, COUNT(*) AS n FROM dorm_assign WHERE active=1 GROUP BY dorm_id').map(x => [x.dorm_id, x.n]));
        const hasDorm = new Set(q.all('SELECT student_id FROM dorm_assign WHERE active=1').map(x => x.student_id));
        const reqPh = REQUIRED_FEE_ITEMS.map(() => '?').join(',');
        const feePaidSet = new Set(
          q.all(
            `SELECT student_id FROM fee_state WHERE paid=1 AND item IN (${reqPh}) GROUP BY student_id HAVING COUNT(*)=?`,
            ...REQUIRED_FEE_ITEMS, REQ_FEE_COUNT
          ).map(x => x.student_id)
        );
        const dorms = q.all(
          bFilter ? 'SELECT * FROM dorms WHERE bad=0 AND building=? ORDER BY building, floor, room'
                  : 'SELECT * FROM dorms WHERE bad=0 ORDER BY building, floor, room',
          ...(bFilter ? [bFilter] : [])
        );
        const roomClasses = new Map();
        if (strategy === 'class') {
          for (const o of q.all("SELECT da.dorm_id, s.class_name FROM dorm_assign da JOIN students s ON s.id=da.student_id WHERE da.active=1 AND s.class_name!=''")) {
            let cm = roomClasses.get(o.dorm_id);
            if (!cm) { cm = new Map(); roomClasses.set(o.dorm_id, cm); }
            cm.set(o.class_name, (cm.get(o.class_name) || 0) + 1);
          }
        }

        for (const s of pend) {
          if (hasDorm.has(s.id)) { skipped.push({ id: s.id, name: s.name, why: '已有在住宿舍' }); continue; }
          if (!feePaidSet.has(s.id)) { skipped.push({ id: s.id, name: s.name, why: '缴费未齐' }); continue; }
          const cands = dorms.filter(d => d.sex === s.sex && (usedMap.get(d.id) || 0) < d.beds);
          if (!cands.length) { skipped.push({ id: s.id, name: s.name, why: `没有空的「${s.sex}」宿舍床位` }); continue; }
          let target = cands[0];
          if (strategy === 'class' && s.class_name) {
            target = cands.slice().sort((a, b) => {
              const ca = (roomClasses.get(a.id) && roomClasses.get(a.id).get(s.class_name)) || 0;
              const cb = (roomClasses.get(b.id) && roomClasses.get(b.id).get(s.class_name)) || 0;
              return cb - ca;
            })[0];
          }
          if (!dryRun) {
            assign(s, target, c.user);
            q.run(`UPDATE students SET status='在训' WHERE id=?`, s.id);
          }
          usedMap.set(target.id, (usedMap.get(target.id) || 0) + 1);
          hasDorm.add(s.id);
          if (strategy === 'class' && s.class_name) {
            let cm = roomClasses.get(target.id);
            if (!cm) { cm = new Map(); roomClasses.set(target.id, cm); }
            cm.set(s.class_name, (cm.get(s.class_name) || 0) + 1);
          }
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
        if (!dryRun) {
          audit(c.user.username, '宿舍自动分配', `${assigned}人`, `策略=${strategy}${bFilter ? ' 楼栋=' + bFilter : ''} 跳过=${skipped.length}`);
        }
      };
      if (dryRun) run();
      else D.tx(run);
      if (!dryRun && assigned > 0) c.emit('dorms,students');
      return { dry_run: dryRun, assigned, skipped, details, strategy };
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
      c.emit('dorms,students');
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
      c.emit('dorms,students');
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
          c.emit('supplies');
          return { ok: true, archived: true };
        }
        q.run('DELETE FROM supplies_catalog WHERE id=?', id);
        c.emit('supplies');
        return { ok: true };
      }
      if (Array.isArray(c.body.names)) {
        const list = [...new Set(c.body.names.map(x => String(x || '').trim()).filter(Boolean).map(x => x.slice(0, 50)))].slice(0, 100);
        if (!list.length) throw new ApiError(400, '请至少填写一个物资名称');
        let added = 0, restored = 0, skipped = 0;
        D.tx(() => {
          for (const nm of list) {
            const exist = q.one('SELECT id, archived FROM supplies_catalog WHERE name=?', nm);
            if (exist) {
              if (exist.archived) { q.run('UPDATE supplies_catalog SET archived=0 WHERE id=?', exist.id); restored += 1; }
              else skipped += 1;
            } else {
              q.run('INSERT INTO supplies_catalog(name) VALUES(?)', nm);
              added += 1;
            }
          }
        });
        if (added || restored) c.emit('supplies');
        return { ok: true, added, restored, skipped };
      }
      const name = String(c.body.name || '').trim();
      if (!name || name.length > 50) throw new ApiError(400, '物资名必填（1-50 字）');
      const archived = q.one('SELECT id FROM supplies_catalog WHERE name=? AND archived=1', name);
      if (archived) {
        q.run('UPDATE supplies_catalog SET archived=0 WHERE id=?', archived.id);
        c.emit('supplies');
        return { ok: true, restored: true };
      }
      try { q.run('INSERT INTO supplies_catalog(name) VALUES(?)', name); }
      catch { throw new ApiError(409, '物资已存在'); }
      c.emit('supplies');
      return { ok: true };
    }},

    { m: 'GET', p: '/api/supplies/overview', perm: 'student.view', h: (c) => {
      const catalog = q.all('SELECT * FROM supplies_catalog WHERE archived=0 ORDER BY id');
      const sc = scopeSql(c.user, 's.class_name');
      const wantExport = c.query.format === 'csv' || c.query.format === 'xlsx';
      const maxRows = wantExport ? 10000 : 2000;
      const stusRaw = q.all(
        `SELECT s.id, s.name, s.idcard, s.sex, s.phone, s.class_name, s.status
         FROM students s ${sc.clause ? 'WHERE ' + sc.clause : ''}
         ORDER BY CASE WHEN s.status IN ('报到中','在训') THEN 0 ELSE 1 END, s.id DESC
         LIMIT ?`,
        ...sc.args, maxRows + 1
      );
      const truncated = stusRaw.length > maxRows;
      const stus = truncated ? stusRaw.slice(0, maxRows) : stusRaw;
      const recs = q.all(
        `SELECT ss.student_id, ss.item_id, ss.status, ss.note, ss.at, ss.by,
                COALESCE(NULLIF(u.name,''), ss.by, '') AS by_name
         FROM supply_state ss
         JOIN students s ON s.id=ss.student_id
         LEFT JOIN users u ON u.username=ss.by
         ${sc.clause ? 'WHERE ' + sc.clause : ''}`,
        ...sc.args
      );
      const byStu = new Map();
      for (const r of recs) {
        let m = byStu.get(r.student_id);
        if (!m) { m = {}; byStu.set(r.student_id, m); }
        m[r.item_id] = r;
      }
      const catStats = catalog.map(it => ({ ...it, got: 0, lack: 0, ret: 0, unissued: 0 }));
      const catById = new Map(catStats.map(x => [x.id, x]));
      const students = stus.map(raw => {
        const s = publicStudent(raw);
        const im = byStu.get(s.id) || {};
        let got = 0, lack = 0, ret = 0, latestAt = '', latestBy = '';
        for (const it of catalog) {
          const r = im[it.id];
          const cs = catById.get(it.id);
          if (!r || r.status === '未领') { if (cs && s.status !== '已离校') cs.unissued += 1; continue; }
          if (r.status === '已领') { got += 1; if (cs) cs.got += 1; }
          else if (r.status === '缺') { lack += 1; if (cs) cs.lack += 1; }
          else if (r.status === '已还') { ret += 1; if (cs) cs.ret += 1; }
          if (r.at && r.at >= latestAt) { latestAt = r.at; latestBy = r.by_name || r.by || ''; }
        }
        return { ...s, items: im, got, lack, ret, latest_at: latestAt, latest_by_name: latestBy };
      });
      if (wantExport) {
        return D.sendTable(c, [
          ['姓名', '性别', '班级', '状态', ...catalog.map(x => x.name), '最近登记', '经办人'],
          ...students.map(s => [
            s.name, s.sex, s.class_name || '未分班', s.status,
            ...catalog.map(it => {
              const r = s.items[it.id];
              return r ? (r.note ? `${r.status}(${r.note})` : r.status) : '未领';
            }),
            fmtDT(s.latest_at) || '', s.latest_by_name || '',
          ]),
        ], `物资领取明细_${today()}`, '物资明细');
      }
      const classes = [...new Set(stus.map(s => s.class_name).filter(Boolean))].sort();
      return { catalog: catStats, students, classes, truncated, limit: maxRows };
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
      c.emit('supplies');
      return { ok: true };
    }},

    { m: 'POST', p: '/api/supply/batch-set', perm: 'supply.record', audit: '批量物资登记', h: (c) => {
      const t = now();
      let updated = 0;
      const validSt = (x) => (['已领', '未领', '缺'].includes(x) ? x : '未领');
      D.tx(() => {
        if (c.body.student_id && Array.isArray(c.body.items)) {
          const s = getStudent(c, c.body.student_id);
          for (const it of c.body.items.slice(0, 200)) {
            const itemId = intId(it && it.item_id);
            const item = itemId ? q.one('SELECT id FROM supplies_catalog WHERE id=? AND archived=0', itemId) : null;
            if (!item) continue;
            const cur = q.one('SELECT status, note FROM supply_state WHERE student_id=? AND item_id=?', s.id, item.id);
            if (cur && cur.status === '已还') continue;
            const st = validSt(it.status);
            const note = String(it.note || '').trim().slice(0, 200);
            if (cur && cur.status === st && String(cur.note || '') === note) continue;
            q.run(
              `INSERT INTO supply_state(student_id,item_id,status,note,at,by) VALUES(?,?,?,?,?,?)
               ON CONFLICT(student_id,item_id) DO UPDATE SET status=excluded.status, note=excluded.note, at=excluded.at, by=excluded.by`,
              s.id, item.id, st, note, t, c.user.username
            );
            updated += 1;
          }
          return;
        }
        const sids = Array.isArray(c.body.student_ids) ? [...new Set(c.body.student_ids.map(intId).filter(Boolean))] : [];
        if (!sids.length || sids.length > 500) throw new ApiError(400, '请选择 1-500 名学生');
        const st = validSt(c.body.status || '已领');
        const note = String(c.body.note || '').trim().slice(0, 200);
        const itemIds = c.body.all_items
          ? q.all('SELECT id FROM supplies_catalog WHERE archived=0').map(x => x.id)
          : [intId(c.body.item_id)].filter(Boolean);
        if (!itemIds.length) throw new ApiError(400, '请选择物资项或先维护物资目录');
        for (const sid of sids) {
          const s = getStudent(c, sid);
          for (const iid of itemIds) {
            const cur = q.one('SELECT status FROM supply_state WHERE student_id=? AND item_id=?', s.id, iid);
            if (cur && cur.status === '已还') continue;
            q.run(
              `INSERT INTO supply_state(student_id,item_id,status,note,at,by) VALUES(?,?,?,?,?,?)
               ON CONFLICT(student_id,item_id) DO UPDATE SET status=excluded.status, note=excluded.note, at=excluded.at, by=excluded.by`,
              s.id, iid, st, note, t, c.user.username
            );
            updated += 1;
          }
        }
      });
      if (updated > 0) c.emit('supplies');
      return { ok: true, updated };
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
          c.emit('books');
          return { ok: true, archived: true };
        }
        q.run('DELETE FROM books_catalog WHERE id=?', id);
        c.emit('books');
        return { ok: true };
      }
      if (Array.isArray(c.body.names)) {
        const list = [...new Set(c.body.names.map(x => String(x || '').trim()).filter(Boolean).map(x => x.slice(0, 60)))].slice(0, 100);
        if (!list.length) throw new ApiError(400, '请至少填写一个书目名称');
        let added = 0, restored = 0, skipped = 0;
        D.tx(() => {
          for (const nm of list) {
            const exist = q.one('SELECT id, archived FROM books_catalog WHERE name=?', nm);
            if (exist) {
              if (exist.archived) { q.run('UPDATE books_catalog SET archived=0 WHERE id=?', exist.id); restored += 1; }
              else skipped += 1;
            } else {
              q.run('INSERT INTO books_catalog(name) VALUES(?)', nm);
              added += 1;
            }
          }
        });
        if (added || restored) c.emit('books');
        return { ok: true, added, restored, skipped };
      }
      const name = String(c.body.name || '').trim();
      if (!name || name.length > 60) throw new ApiError(400, '书名必填（1-60 字）');
      const archived = q.one('SELECT id FROM books_catalog WHERE name=? AND archived=1', name);
      if (archived) {
        q.run('UPDATE books_catalog SET archived=0 WHERE id=?', archived.id);
        c.emit('books');
        return { ok: true, restored: true };
      }
      try { q.run('INSERT INTO books_catalog(name) VALUES(?)', name); }
      catch { throw new ApiError(409, '书目已存在'); }
      c.emit('books');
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
        c.emit('books');
        return { ok: true, count: next };
      }
      q.run(
        `INSERT INTO book_state(student_id,book_id,count,at,by) VALUES(?,?,1,?,?)
         ON CONFLICT(student_id,book_id) DO UPDATE SET count=count+1, at=excluded.at, by=excluded.by`,
        s.id, book.id, t, c.user.username
      );
      const n = q.one('SELECT count FROM book_state WHERE student_id=? AND book_id=?', s.id, book.id).count;
      c.emit('books');
      return { ok: true, count: n };
    }},

    { m: 'POST', p: '/api/book/batch-give', perm: 'book.give', audit: '批量发书', h: (c) => {
      const sids = Array.isArray(c.body.student_ids) ? [...new Set(c.body.student_ids.map(intId).filter(Boolean))] : [];
      if (!sids.length || sids.length > 500) throw new ApiError(400, '请选择 1-500 名学生');
      const delta = c.body.delta === -1 ? -1 : 1;
      const bookIds = c.body.all_books
        ? q.all('SELECT id FROM books_catalog WHERE archived=0').map(x => x.id)
        : [intId(c.body.book_id)].filter(Boolean);
      if (!bookIds.length) throw new ApiError(400, '请选择教材或先维护教材书目');
      const t = now();
      let updated = 0;
      D.tx(() => {
        for (const sid of sids) {
          const s = getStudent(c, sid);
          for (const bid of bookIds) {
            if (delta === -1) {
              const cur = q.one('SELECT count FROM book_state WHERE student_id=? AND book_id=?', s.id, bid);
              if (cur && cur.count > 0) {
                q.run('UPDATE book_state SET count=?, at=?, by=? WHERE student_id=? AND book_id=?', cur.count - 1, t, c.user.username, s.id, bid);
                updated += 1;
              }
            } else {
              q.run(
                `INSERT INTO book_state(student_id,book_id,count,at,by) VALUES(?,?,1,?,?)
                 ON CONFLICT(student_id,book_id) DO UPDATE SET count=count+1, at=excluded.at, by=excluded.by`,
                s.id, bid, t, c.user.username
              );
              updated += 1;
            }
          }
        }
      });
      if (updated > 0) c.emit('books');
      return { ok: true, updated };
    }},

    { m: 'GET', p: '/api/books/overview', perm: 'student.view', h: (c) => {
      const catalog = q.all('SELECT * FROM books_catalog WHERE archived=0 ORDER BY id');
      const sc = scopeSql(c.user, 's.class_name');
      const wantExport = c.query.format === 'csv' || c.query.format === 'xlsx';
      const maxRows = wantExport ? 10000 : 2000;
      const stusRaw = q.all(
        `SELECT s.id, s.name, s.idcard, s.sex, s.phone, s.class_name, s.status
         FROM students s ${sc.clause ? 'WHERE ' + sc.clause : ''}
         ORDER BY CASE WHEN s.status IN ('报到中','在训') THEN 0 ELSE 1 END, s.id DESC
         LIMIT ?`,
        ...sc.args, maxRows + 1
      );
      const truncated = stusRaw.length > maxRows;
      const stus = truncated ? stusRaw.slice(0, maxRows) : stusRaw;
      const recs = q.all(
        `SELECT bs.student_id, bs.book_id, bs.count, bs.at, bs.by,
                COALESCE(NULLIF(u.name,''), bs.by, '') AS by_name
         FROM book_state bs
         JOIN students s ON s.id=bs.student_id
         LEFT JOIN users u ON u.username=bs.by
         ${sc.clause ? 'WHERE ' + sc.clause : ''}`,
        ...sc.args
      );
      const byStu = new Map();
      for (const r of recs) {
        let m = byStu.get(r.student_id);
        if (!m) { m = {}; byStu.set(r.student_id, m); }
        m[r.book_id] = r;
      }
      const catStats = catalog.map(bk => ({ ...bk, total_count: 0, student_count: 0 }));
      const catById = new Map(catStats.map(x => [x.id, x]));
      const students = stus.map(raw => {
        const s = publicStudent(raw);
        const im = byStu.get(s.id) || {};
        let kinds = 0, totalCount = 0, latestAt = '', latestBy = '';
        for (const bk of catalog) {
          const r = im[bk.id];
          if (!r || !r.count) continue;
          const cnt = Number(r.count) || 0;
          kinds += 1;
          totalCount += cnt;
          const cs = catById.get(bk.id);
          if (cs) { cs.total_count += cnt; cs.student_count += 1; }
          if (r.at && r.at >= latestAt) { latestAt = r.at; latestBy = r.by_name || r.by || ''; }
        }
        return { ...s, items: im, kinds, total_count: totalCount, latest_at: latestAt, latest_by_name: latestBy };
      });
      if (wantExport) {
        return D.sendTable(c, [
          ['姓名', '性别', '班级', '状态', ...catalog.map(x => x.name), '总本数', '最近发放', '经办人'],
          ...students.map(s => [
            s.name, s.sex, s.class_name || '未分班', s.status,
            ...catalog.map(bk => (s.items[bk.id] && s.items[bk.id].count) || 0),
            s.total_count, fmtDT(s.latest_at) || '', s.latest_by_name || '',
          ]),
        ], `教材发放明细_${today()}`, '发书明细');
      }
      const classes = [...new Set(stus.map(s => s.class_name).filter(Boolean))].sort();
      return { catalog: catStats, students, classes, truncated, limit: maxRows };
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
      c.emit('attendance');
      const lateTime = getSettings(q).late_time || '';
      const isLate = !!(lateTime && fmtTime(t).slice(0, 5) > lateTime);
      return {
        known: true,
        student: safe,
        has_photo: hasPhoto,
        leave_open: !!leave,
        is_late: isLate,
        msg: isLate ? `打卡成功 ${fmtTime(t)}（迟到）` : `打卡成功 ${fmtTime(t)}`,
      };
    }},

    { m: 'GET', p: '/api/att/day', perm: 'att.view', h: (c) => {
      syncLeaveStatuses(q);
      const d = c.query.date ? String(c.query.date) : today();
      if (!isValidDateStr(d)) throw new ApiError(400, '日期格式不对（需 YYYY-MM-DD）');
      const isHist = d < today();
      const sc = scopeSql(c.user, 's.class_name');
      const lateTime = getSettings(q).late_time || '';
      const taps = q.all(
        `SELECT a.student_id, a.at, a.manual, a.note, a.by,
                COALESCE(NULLIF(u.name,''), a.by, '') AS by_name
         FROM attendance a LEFT JOIN users u ON u.username=a.by
         WHERE a.date=?`,
        d
      );
      const tapMap = new Map(taps.map(t => [t.student_id, t]));
      const activeStudents = q.all(
        `SELECT s.id, s.name, s.sex, s.phone, s.class_name, s.status,
                CASE WHEN ph.student_id IS NOT NULL THEN 1 ELSE 0 END AS has_photo
         FROM students s LEFT JOIN photos ph ON ph.student_id=s.id
         WHERE s.status IN ('在训','请假中','报到中') ${sc.clause ? 'AND ' + sc.clause : ''}`,
        ...sc.args
      );
      const byId = new Map(activeStudents.map(s => [s.id, s]));
      if (isHist && taps.length) {
        const missingIds = taps.map(t => t.student_id).filter(id => !byId.has(id));
        if (missingIds.length) {
          const ph = missingIds.map(() => '?').join(',');
          const extra = q.all(
            `SELECT s.id, s.name, s.sex, s.phone, s.class_name, s.status,
                    CASE WHEN ph.student_id IS NOT NULL THEN 1 ELSE 0 END AS has_photo
             FROM students s LEFT JOIN photos ph ON ph.student_id=s.id WHERE s.id IN (${ph})`,
            ...missingIds
          ).filter(s => inScope(c.user, s.class_name));
          for (const s of extra) byId.set(s.id, s);
        }
      }
      const leaveSql = isHist
        ? `SELECT student_id FROM leaves WHERE ? BETWEEN from_d AND to_d`
        : `SELECT student_id FROM leaves WHERE status='open' AND ? BETWEEN from_d AND to_d`;
      const leaveSet = new Set(q.all(leaveSql, d).map(l => l.student_id));
      const students = [...byId.values()];
      const rows = students.map(s => {
        const tap = tapMap.get(s.id) || null;
        const isLate = !!(tap && !tap.manual && lateTime && fmtTime(tap.at).slice(0, 5) > lateTime);
        return {
          ...s,
          has_photo: !!s.has_photo,
          tap,
          is_late: isLate,
          leave_open: leaveSet.has(s.id),
          state: tap ? '出勤' : (leaveSet.has(s.id) ? '请假' : '缺勤'),
        };
      });
      if (c.query.format === 'csv' || c.query.format === 'xlsx') {
        return D.sendTable(c, [
          ['姓名', '性别', '班级', '手机号', '状态', '是否迟到', '打卡时间', '方式', '经办人', '备注'],
          ...rows.map(r => [
            r.name, r.sex, r.class_name || '未分班', r.phone || '', r.state,
            r.is_late ? '迟到' : '', r.tap ? fmtTime(r.tap.at) : '',
            r.tap ? (r.tap.manual ? '补卡' : '刷卡') : '', r.tap ? (r.tap.by_name || r.tap.by || '') : '',
            r.tap ? (r.tap.note || '') : '',
          ]),
        ], `考勤名单_${d}`, '考勤名单');
      }
      const recent = rows
        .filter(r => r.tap)
        .sort((a, b) => String(b.tap.at).localeCompare(String(a.tap.at)))
        .slice(0, 12)
        .map(r => ({ id: r.id, name: r.name, class_name: r.class_name, at: r.tap.at, manual: !!r.tap.manual, is_late: r.is_late, leave_open: r.leave_open }));
      return { date: d, late_time: lateTime, rows, recent };
    }},

    { m: 'POST', p: '/api/att/manual', perm: 'att.manual', audit: '补卡', h: (c) => {
      const s = getStudent(c, c.body.student_id);
      const d = c.body.date ? String(c.body.date) : today();
      if (!isValidDateStr(d)) throw new ApiError(400, '日期格式不对（需 YYYY-MM-DD）');
      if (c.body.remove) {
        q.run('DELETE FROM attendance WHERE student_id=? AND date=?', s.id, d);
        c.emit('attendance');
        return { ok: true, msg: '已删除该日打卡' };
      }
      const exist = q.one('SELECT id FROM attendance WHERE student_id=? AND date=?', s.id, d);
      if (exist) throw new ApiError(409, '该生当日已有打卡记录');
      q.run(
        'INSERT INTO attendance(student_id,date,at,by,manual,note) VALUES(?,?,?,?,1,?)',
        s.id, d, now(), c.user.username, String(c.body.note || '人工补卡').slice(0, 100)
      );
      c.emit('attendance');
      return { ok: true };
    }},

    { m: 'POST', p: '/api/att/batch-manual', perm: 'att.manual', audit: '批量补卡', h: (c) => {
      const sids = Array.isArray(c.body.student_ids) ? [...new Set(c.body.student_ids.map(intId).filter(Boolean))] : [];
      if (!sids.length || sids.length > 500) throw new ApiError(400, '请选择 1-500 名学生');
      const d = c.body.date ? String(c.body.date) : today();
      if (!isValidDateStr(d)) throw new ApiError(400, '日期格式不对（需 YYYY-MM-DD）');
      const note = String(c.body.note || '批量补卡').trim().slice(0, 100);
      const t = now();
      let added = 0, skipped = 0;
      D.tx(() => {
        for (const sid of sids) {
          const s = getStudent(c, sid);
          if (q.one('SELECT id FROM attendance WHERE student_id=? AND date=?', s.id, d)) { skipped += 1; continue; }
          q.run('INSERT INTO attendance(student_id,date,at,by,manual,note) VALUES(?,?,?,?,1,?)', s.id, d, t, c.user.username, note);
          added += 1;
        }
      });
      if (added > 0) c.emit('attendance');
      return { ok: true, added, skipped };
    }},

    // ---- 请假销假 ----
    { m: 'GET', p: '/api/leaves', perm: ['leave.record', 'leave.close'], h: (c) => {
      syncLeaveStatuses(q);
      const td = today();
      const cond = [];
      const args = [];
      if (c.query.open) cond.push(`l.status='open'`);
      const sc = scopeSql(c.user, 's.class_name');
      if (sc.clause) { cond.push(sc.clause); args.push(...sc.args); }
      const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
      const maxRows = 500;
      const rowsRaw = q.all(
        `SELECT l.*, COALESCE(NULLIF(u.name,''), l.by, '') AS by_name,
                COALESCE(NULLIF(uc.name,''), l.closed_by, '') AS closed_by_name,
                s.name, s.sex, s.class_name, s.idcard
         FROM leaves l
         JOIN students s ON s.id=l.student_id
         LEFT JOIN users u ON u.username=l.by
         LEFT JOIN users uc ON uc.username=l.closed_by
         ${where} ORDER BY l.id DESC LIMIT ?`,
        ...args, maxRows + 1
      );
      const truncated = rowsRaw.length > maxRows;
      const rows = truncated ? rowsRaw.slice(0, maxRows) : rowsRaw;
      return { leaves: rows.map(r => ({ ...publicStudent(r), overdue: r.status === 'open' && r.to_d < td })), truncated, limit: maxRows };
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
      c.emit('leaves,students,attendance');
      return { ok: true };
    }},

    { m: 'POST', p: '/api/leave/edit', perm: 'leave.record', audit: '修改请假', h: (c) => {
      const lid = intId(c.body.id);
      if (!lid) throw new ApiError(404, '找不到请假单');
      const from = String(c.body.from || '').slice(0, 10);
      const to = String(c.body.to || '').slice(0, 10);
      if (!isValidDateStr(from) || !isValidDateStr(to) || to < from) throw new ApiError(400, '请假日期不对');
      const reason = String(c.body.reason ?? '').trim().slice(0, 200);
      const td = today();
      D.tx(() => {
        const l = q.one('SELECT * FROM leaves WHERE id=?', lid);
        if (!l) throw new ApiError(404, '找不到请假单');
        const s = q.one('SELECT * FROM students WHERE id=?', l.student_id);
        assertStudentInScope(c.user, s);
        if (l.status !== 'open') throw new ApiError(400, '已销假的请假单不能修改');
        const ov = q.one(`SELECT id FROM leaves WHERE student_id=? AND id<>? AND status='open' AND from_d<=? AND to_d>=?`, s.id, l.id, to, from);
        if (ov) throw new ApiError(409, '修改后的日期与其他未销假单重叠');
        q.run('UPDATE leaves SET from_d=?, to_d=?, reason=? WHERE id=?', from, to, reason, l.id);
        const coversToday = !!q.one(`SELECT id FROM leaves WHERE student_id=? AND status='open' AND from_d<=? AND to_d>=?`, s.id, td, td);
        if (coversToday && s.status === '在训') q.run("UPDATE students SET status='请假中' WHERE id=?", s.id);
        else if (!coversToday && s.status === '请假中') q.run("UPDATE students SET status='在训' WHERE id=?", s.id);
      });
      c.emit('leaves,students,attendance');
      return { ok: true };
    }},

    { m: 'POST', p: '/api/leave/delete', perm: 'leave.record', audit: '撤销请假', h: (c) => {
      const lid = intId(c.body.id);
      if (!lid) throw new ApiError(404, '找不到请假单');
      const td = today();
      D.tx(() => {
        const l = q.one('SELECT * FROM leaves WHERE id=?', lid);
        if (!l) throw new ApiError(404, '找不到请假单');
        const s = q.one('SELECT * FROM students WHERE id=?', l.student_id);
        assertStudentInScope(c.user, s);
        if (l.status !== 'open') throw new ApiError(400, '仅未销假的误录请假单可以撤销');
        q.run('DELETE FROM leaves WHERE id=?', l.id);
        if (s && s.status === '请假中') {
          const other = q.one(`SELECT id FROM leaves WHERE student_id=? AND status='open' AND from_d<=? AND to_d>=?`, s.id, td, td);
          if (!other) q.run("UPDATE students SET status='在训' WHERE id=?", s.id);
        }
      });
      c.emit('leaves,students,attendance');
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
      c.emit('leaves,students,attendance');
      return { ok: true };
    }},
  ];
};
