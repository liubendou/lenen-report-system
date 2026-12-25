'use strict';
// 路由组七：后期管理（磁盘媒体引擎 / 维修管理 / 巡查任务与打卡 / 问题上报）+ 学员考勤上报
const {
  ApiError,
  now,
  today,
  intId,
  isValidDateStr,
  inScope,
  scopeOf,
  scopeSql,
  campusInScope,
  campusScopeSql,
  assertDormInScope,
  getStudentScoped,
  syncLeaveStatuses,
} = require('./util');
const { saveMediaFile, assertMediaInScope, readMediaSafe } = require('./media');

const REPAIR_STATUSES = new Set(['open', 'hold', 'fixed']);
const REPAIR_LOC_TYPES = new Set(['dorm', 'classroom', 'public']);
const PATROL_RESULTS = new Set(['normal', 'abnormal']);
const PATROL_TYPES = new Set(['campus', 'class']);
const ISSUE_STATUSES = new Set(['open', 'in_progress', 'resolved', 'closed']);
const ISSUE_PRIORITIES = new Set(['low', 'normal', 'high', 'urgent']);
const ATT_PERIODS = ['早自习', '上午', '下午', '晚自习', '查寝'];
const ATT_PERIOD_SET = new Set(ATT_PERIODS);
const ATT_STATES = new Set(['出勤', '缺勤', '迟到', '请假']);

function normCampus(raw) {
  return String(raw || '').trim().slice(0, 40);
}

function userHasAnyPerm(user, list) {
  if (!user) return false;
  if (user._system) return true;
  const perms = Array.isArray(user.perms) ? user.perms : [];
  return list.some(k => perms.includes(k));
}

function parsePosPerms(raw) {
  try {
    const p = JSON.parse(raw || '[]');
    return Array.isArray(p) ? p : [];
  } catch {
    return [];
  }
}

module.exports = (D) => {
  const { q } = D;

  const listStaffWithPerm = (permKeys) => {
    const rows = q.all(
      `SELECT u.id, u.username, COALESCE(NULLIF(u.name,''), u.username) AS name,
              COALESCE(p.name, '') AS position_name,
              COALESCE(p.perms, '[]') AS perms_json,
              COALESCE(p.system, 0) AS is_system
       FROM users u
       LEFT JOIN positions p ON p.id=u.position_id
       WHERE u.status='active'
       ORDER BY u.name ASC, u.id ASC`
    );
    return rows
      .filter(r => {
        if (r.is_system) return true;
        const ps = parsePosPerms(r.perms_json);
        return permKeys.some(k => ps.includes(k));
      })
      .map(r => ({
        id: r.id,
        name: r.name,
        position_name: r.position_name,
      }));
  };

  const mediaUrl = (id) => (id ? `/api/media?id=${id}` : '');

  const repairInScope = (user, rep) => {
    if (!rep) return false;
    if (!campusInScope(user, rep.campus, q)) return false;
    const sc = scopeOf(user);
    if (sc.type !== 'custom') return true;
    const buildings = Array.isArray(sc.buildings) ? sc.buildings : [];
    const dorms = Array.isArray(sc.dorms) ? sc.dorms : [];
    if (dorms.length > 0 || buildings.length > 0) {
      const hitDorm = rep.dorm_id && dorms.includes(Number(rep.dorm_id));
      const rCamp = String(rep.campus || '').trim();
      const rBld = String(rep.building || '').trim();
      const hitBld = rBld && buildings.some(b => {
        const s = String(b || '').trim();
        const sep = s.indexOf('||');
        return sep >= 0 ? (s.slice(0, sep) === rCamp && s.slice(sep + 2) === rBld) : (s === rBld);
      });
      return Boolean(hitDorm || hitBld);
    }
    return true;
  };

  const resolveDormLabel = (stuId) => {
    const d = q.one(
      `SELECT d.building, d.room FROM dorm_assign da JOIN dorms d ON d.id=da.dorm_id WHERE da.student_id=? AND da.active=1`,
      stuId
    );
    return d ? `${d.building} ${d.room}` : '';
  };

  return [
    // ================= 磁盘媒体引擎 =================
    { m: 'POST', p: '/api/media/upload', perm: ['repair.report', 'repair.handle', 'patrol.record', 'issue.report', 'issue.handle'], h: (c) => {
      let campus = normCampus(c.body.campus);
      if (!campus) {
        const sc = scopeOf(c.user);
        if (sc.type === 'custom' && Array.isArray(sc.campuses)) {
          const uniq = [...new Set(sc.campuses.filter(Boolean))];
          if (uniq.length === 1) campus = uniq[0];
        }
      }
      if (!campusInScope(c.user, campus, q)) {
        throw new ApiError(403, `校区「${campus || '未归属'}」不在你的数据范围内`);
      }
      const saved = saveMediaFile(q, D.dataDir, {
        data_url: c.body.data_url,
        b64: c.body.b64,
        module: c.body.module,
        campus,
        user: c.user,
      });
      return {
        ok: true,
        id: saved.id,
        uuid: saved.uuid,
        url: saved.url,
        mime: saved.mime,
        size: saved.size,
      };
    }},

    { m: 'GET', p: '/api/media', perm: ['repair.report', 'repair.handle', 'patrol.assign', 'patrol.record', 'issue.report', 'issue.handle', 'dorm.manage', 'report.view'], h: (c) => {
      const id = intId(c.query.id);
      if (!id) throw new ApiError(400, '缺少有效的图片 id');
      const row = q.one('SELECT * FROM media_files WHERE id=?', id);
      if (!row) throw new ApiError(404, '找不到图片');
      if (!campusInScope(c.user, row.campus, q)) {
        throw new ApiError(403, '该图片不在你的数据范围内');
      }
      const modPerms = {
        repair: ['repair.report', 'repair.handle', 'dorm.manage', 'report.view'],
        patrol: ['patrol.assign', 'patrol.record', 'report.view'],
        issue: ['issue.report', 'issue.handle', 'report.view'],
      };
      const allowed = new Set(modPerms[row.module] || modPerms.repair);
      if (row.module === 'patrol') {
        const esc = q.one("SELECT escalated_type FROM patrol_logs WHERE media_id=? AND escalated_type IN ('repair','issue') LIMIT 1", row.id);
        if (esc && modPerms[esc.escalated_type]) {
          for (const k of modPerms[esc.escalated_type]) allowed.add(k);
        }
      }
      if (!userHasAnyPerm(c.user, [...allowed])) {
        throw new ApiError(403, '缺少查看该模块图片的权限');
      }
      const etag = `"media-${row.uuid}"`;
      if (c.req && c.req.headers && c.req.headers['if-none-match'] === etag) {
        c.rawOut(304, Buffer.alloc(0), row.mime, null, {
          ETag: etag,
          'Cache-Control': 'private, no-cache',
          'X-Content-Type-Options': 'nosniff',
        });
        return { __done: true };
      }
      const buf = readMediaSafe(D.dataDir, row.rel_path);
      c.rawOut(200, buf, row.mime, null, {
        ETag: etag,
        'Cache-Control': 'private, no-cache',
        'X-Content-Type-Options': 'nosniff',
      });
      return { __done: true };
    }},

    // ================= 维修管理 =================
    { m: 'GET', p: '/api/repairs/list', perm: ['repair.report', 'repair.handle', 'dorm.manage', 'report.view'], h: (c) => {
      const campusQ = c.query.campus !== undefined ? String(c.query.campus).trim() : '';
      const statusQ = c.query.status !== undefined ? String(c.query.status).trim() : '';
      const buildingQ = c.query.building !== undefined ? String(c.query.building).trim() : '';
      const kw = String(c.query.q || '').trim().toLowerCase();
      if (campusQ && campusQ !== '__none__' && !campusInScope(c.user, campusQ, q)) {
        throw new ApiError(403, `校区「${campusQ}」不在你的数据范围内`);
      }

      const cs = campusScopeSql(c.user, 'r.campus', q);
      const cond = [];
      const args = [];
      if (campusQ === '__none__') cond.push("(r.campus='' OR r.campus IS NULL)");
      else if (campusQ) { cond.push('r.campus=?'); args.push(campusQ); }
      if (cs.clause) { cond.push(cs.clause); args.push(...cs.args); }
      const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';

      const allItems = q.all(
        `SELECT r.*,
                COALESCE(NULLIF(ur.name,''), r.reported_by, '') AS reported_by_name,
                COALESCE(NULLIF(uh.name,''), r.handled_by, '') AS handled_by_name,
                COALESCE(NULLIF(uf.name,''), r.fixed_by, '') AS fixed_by_name
         FROM repairs r
         LEFT JOIN users ur ON ur.username=r.reported_by
         LEFT JOIN users uh ON uh.username=r.handled_by
         LEFT JOIN users uf ON uf.username=r.fixed_by
         ${where}
         ORDER BY CASE r.status WHEN 'open' THEN 0 WHEN 'hold' THEN 1 ELSE 2 END, r.id DESC
         LIMIT 500`,
        ...args
      ).filter(r => repairInScope(c.user, r)).map(r => ({
        ...r,
        report_media_url: mediaUrl(r.report_media_id),
        fix_media_url: mediaUrl(r.fix_media_id),
      }));

      const summary = { open: 0, hold: 0, fixed: 0, total: allItems.length };
      const bldSet = new Set();
      const cpSet = new Set();
      for (const r of allItems) {
        if (r.status === 'open') summary.open += 1;
        else if (r.status === 'hold') summary.hold += 1;
        else if (r.status === 'fixed') summary.fixed += 1;
        if (r.building) bldSet.add(r.building);
        if (r.campus) cpSet.add(r.campus);
      }

      const items = allItems.filter(r => {
        if (statusQ && r.status !== statusQ) return false;
        if (buildingQ && r.building !== buildingQ) return false;
        if (kw) {
          const hay = `${r.campus} ${r.building} ${r.room} ${r.description} ${r.hold_reason} ${r.fix_note} ${r.reported_by_name} ${r.fixed_by_name}`.toLowerCase();
          if (!hay.includes(kw)) return false;
        }
        return true;
      });

      return {
        ok: true,
        items,
        total: items.length,
        summary,
        buildings: [...bldSet].sort((a, b) => a.localeCompare(b, 'zh-CN')),
        campuses: [...cpSet].sort((a, b) => a.localeCompare(b, 'zh-CN')),
      };
    }},

    { m: 'POST', p: '/api/repairs/report', perm: 'repair.report', audit: '维修上报', h: (c) => {
      const description = String(c.body.description || '').trim().slice(0, 500);
      if (!description) throw new ApiError(400, '请填写故障描述');
      let campus = normCampus(c.body.campus);
      let building = String(c.body.building || '').trim().slice(0, 40);
      let room = String(c.body.room || '').trim().slice(0, 40);
      let locType = REPAIR_LOC_TYPES.has(c.body.location_type) ? c.body.location_type : 'dorm';
      const dormId = intId(c.body.dorm_id) || null;
      const classroomId = intId(c.body.classroom_id) || null;

      if (dormId) {
        const dorm = q.one('SELECT * FROM dorms WHERE id=?', dormId);
        assertDormInScope(c.user, dorm);
        campus = String(dorm.campus || '').trim();
        building = String(dorm.building || '').trim();
        room = String(dorm.room || '').trim();
        locType = 'dorm';
      } else if (classroomId) {
        const cr = q.one('SELECT * FROM classrooms WHERE id=?', classroomId);
        if (!cr) throw new ApiError(404, '找不到该教室');
        if (!campusInScope(c.user, cr.campus, q)) {
          throw new ApiError(403, '该教室不在你的数据范围内');
        }
        campus = String(cr.campus || '').trim();
        building = String(cr.location || '教学楼').trim().slice(0, 40);
        room = String(cr.name || '').trim().slice(0, 40);
        locType = 'classroom';
      } else {
        if (!campusInScope(c.user, campus, q)) {
          throw new ApiError(403, `校区「${campus || '未归属'}」不在你的数据范围内`);
        }
        if (!building && !room) throw new ApiError(400, '请填写楼栋/房间或选择宿舍/教室');
        if (!repairInScope(c.user, { campus, building, dorm_id: null })) {
          throw new ApiError(403, `楼栋「${building || '未填'}」不在你的数据范围内`);
        }
      }

      let reportMediaId = null;
      if (c.body.report_media_id) {
        reportMediaId = assertMediaInScope(q, c.body.report_media_id, c.user, campus).id;
      }

      const t = now();
      const r = q.run(
        `INSERT INTO repairs(campus,building,room,location_type,dorm_id,classroom_id,description,report_media_id,status,reported_by,reported_at)
         VALUES(?,?,?,?,?,?,?,?,'open',?,?)`,
        campus, building, room, locType, dormId, classroomId, description, reportMediaId, c.user.username, t
      );
      const id = Number(r.lastInsertRowid);
      const item = q.one('SELECT * FROM repairs WHERE id=?', id);
      c.emit('repairs');
      return {
        ok: true,
        id,
        item: { ...item, report_media_url: mediaUrl(item.report_media_id), fix_media_url: '' },
      };
    }},

    { m: 'POST', p: '/api/repairs/hold', perm: 'repair.handle', audit: '维修暂缓', h: (c) => {
      const id = intId(c.body.id);
      const rep = id ? q.one('SELECT * FROM repairs WHERE id=?', id) : null;
      if (!rep) throw new ApiError(404, '找不到该维修工单');
      if (!repairInScope(c.user, rep)) {
        throw new ApiError(403, '该维修工单不在你的数据范围内');
      }
      if (rep.status === 'fixed') throw new ApiError(400, '已结案的维修工单不能暂缓');
      const reason = String(c.body.hold_reason || '').trim().slice(0, 300);
      if (!reason) throw new ApiError(400, '请填写暂缓原因');
      const t = now();
      q.run(
        `UPDATE repairs SET status='hold', hold_reason=?, handled_by=?, handled_at=? WHERE id=?`,
        reason, c.user.username, t, rep.id
      );
      c.emit('repairs');
      return { ok: true, id: rep.id, status: 'hold' };
    }},

    { m: 'POST', p: '/api/repairs/complete', perm: 'repair.handle', audit: '维修结案', h: (c) => {
      const id = intId(c.body.id);
      const rep = id ? q.one('SELECT * FROM repairs WHERE id=?', id) : null;
      if (!rep) throw new ApiError(404, '找不到该维修工单');
      if (!repairInScope(c.user, rep)) {
        throw new ApiError(403, '该维修工单不在你的数据范围内');
      }
      if (rep.status === 'fixed') throw new ApiError(400, '该维修工单已结案');
      if (!c.body.fix_media_id) {
        throw new ApiError(400, '结案必须上传完工照片');
      }
      const media = assertMediaInScope(q, c.body.fix_media_id, c.user, rep.campus);
      const fixNote = String(c.body.fix_note || '').trim().slice(0, 300);
      const t = now();
      q.run(
        `UPDATE repairs SET status='fixed', fix_note=?, fix_media_id=?, fixed_by=?, fixed_at=?,
           handled_by=CASE WHEN handled_by='' THEN ? ELSE handled_by END,
           handled_at=CASE WHEN handled_at='' THEN ? ELSE handled_at END
         WHERE id=?`,
        fixNote, media.id, c.user.username, t, c.user.username, t, rep.id
      );
      c.emit('repairs');
      return { ok: true, id: rep.id, status: 'fixed', fix_media_url: mediaUrl(media.id) };
    }},

    { m: 'POST', p: '/api/repairs/delete', perm: ['dorm.manage', 'patrol.assign', 'admin.users'], audit: '删除维修工单', h: (c) => {
      const id = intId(c.body.id);
      const rep = id ? q.one('SELECT * FROM repairs WHERE id=?', id) : null;
      if (!rep) throw new ApiError(404, '找不到该维修工单');
      if (!repairInScope(c.user, rep)) {
        throw new ApiError(403, '该维修工单不在你的数据范围内');
      }
      q.run('DELETE FROM repairs WHERE id=?', rep.id);
      c.emit('repairs');
      return { ok: true };
    }},

    // ================= 巡查任务与记录 =================
    { m: 'GET', p: '/api/patrols/list', perm: ['patrol.assign', 'patrol.record', 'report.view'], h: (c) => {
      const campusQ = c.query.campus !== undefined ? String(c.query.campus).trim() : '';
      const patrolTypeQ = c.query.patrol_type !== undefined ? String(c.query.patrol_type).trim() : '';
      if (patrolTypeQ && !PATROL_TYPES.has(patrolTypeQ)) {
        throw new ApiError(400, '巡查类型仅支持 campus 或 class');
      }
      const classQ = c.query.class_name !== undefined ? String(c.query.class_name).trim() : '';
      const dateQ = c.query.date !== undefined ? String(c.query.date).trim() : '';
      if (dateQ && !isValidDateStr(dateQ)) throw new ApiError(400, '日期格式无效（需 YYYY-MM-DD）');
      const statusQ = c.query.status !== undefined ? String(c.query.status).trim() : '';
      const mine = c.query.mine === '1';
      const kw = String(c.query.q || '').trim().toLowerCase();

      const lookupClassCampus = (clsName) => {
        if (!clsName) return '';
        const r = q.one(
          "SELECT COALESCE(cp.name, '') AS campus_name FROM classes cl LEFT JOIN campuses cp ON cp.id=cl.campus_id WHERE cl.name=?",
          clsName
        );
        return (r && r.campus_name) || '';
      };

      if (classQ) {
        const clsCampus = lookupClassCampus(classQ);
        if (!inScope(c.user, classQ, campusQ || clsCampus)) {
          throw new ApiError(403, `班级「${classQ}」不在你的数据范围内`);
        }
      }
      if (campusQ && campusQ !== '__none__' && !campusInScope(c.user, campusQ, q)) {
        throw new ApiError(403, `校区「${campusQ}」不在你的数据范围内`);
      }

      const scUser = scopeOf(c.user);
      const userClasses = Array.isArray(scUser.classes) ? scUser.classes.filter(Boolean) : [];
      const rowVisible = (row) => {
        if (c.user._system || scUser.type === 'all') return true;
        const pt = row.patrol_type === 'class' ? 'class' : 'campus';
        const cls = String(row.class_name || '').trim();
        if (pt === 'class' || cls) {
          return inScope(c.user, cls, row.campus || '');
        }
        return campusInScope(c.user, row.campus || '', q);
      };

      const csTask = campusScopeSql(c.user, 't.campus', q);
      const tCond = [];
      const tArgs = [];
      if (campusQ === '__none__') tCond.push("(t.campus='' OR t.campus IS NULL)");
      else if (campusQ) { tCond.push('t.campus=?'); tArgs.push(campusQ); }
      if (patrolTypeQ) { tCond.push('t.patrol_type=?'); tArgs.push(patrolTypeQ); }
      if (classQ) { tCond.push('t.class_name=?'); tArgs.push(classQ); }
      if (csTask.clause) {
        if (userClasses.length > 0) {
          const ph = userClasses.map(() => '?').join(',');
          tCond.push(`((${csTask.clause}) OR (t.patrol_type='class' AND t.class_name IN (${ph})))`);
          tArgs.push(...csTask.args, ...userClasses);
        } else {
          tCond.push(csTask.clause);
          tArgs.push(...csTask.args);
        }
      }
      const tWhere = tCond.length ? 'WHERE ' + tCond.join(' AND ') : '';

      const allTasks = q.all(
        `SELECT t.*, COALESCE(NULLIF(uc.name,''), t.created_by, '') AS created_by_name
         FROM patrol_tasks t
         LEFT JOIN users uc ON uc.username=t.created_by
         ${tWhere}
         ORDER BY CASE t.status WHEN 'pending' THEN 0 ELSE 1 END, t.schedule_date DESC, t.id DESC
         LIMIT 500`,
        ...tArgs
      ).filter(rowVisible);

      const csLog = campusScopeSql(c.user, 'l.campus', q);
      const lCond = [];
      const lArgs = [];
      if (campusQ === '__none__') lCond.push("(l.campus='' OR l.campus IS NULL)");
      else if (campusQ) { lCond.push('l.campus=?'); lArgs.push(campusQ); }
      if (patrolTypeQ) { lCond.push('l.patrol_type=?'); lArgs.push(patrolTypeQ); }
      if (classQ) { lCond.push('l.class_name=?'); lArgs.push(classQ); }
      if (csLog.clause) {
        if (userClasses.length > 0) {
          const ph = userClasses.map(() => '?').join(',');
          lCond.push(`((${csLog.clause}) OR (l.patrol_type='class' AND l.class_name IN (${ph})))`);
          lArgs.push(...csLog.args, ...userClasses);
        } else {
          lCond.push(csLog.clause);
          lArgs.push(...csLog.args);
        }
      }
      const lWhere = lCond.length ? 'WHERE ' + lCond.join(' AND ') : '';

      const allLogs = q.all(
        `SELECT l.*, date(l.patrol_at, '+8 hours') AS patrol_bj_date
         FROM patrol_logs l ${lWhere} ORDER BY l.id DESC LIMIT 300`,
        ...lArgs
      ).filter(rowVisible).map(l => ({
        ...l,
        media_url: mediaUrl(l.media_id),
      }));

      const dToday = today();
      const summary = {
        pendingTasks: allTasks.filter(t => t.status === 'pending').length,
        doneTasks: allTasks.filter(t => t.status === 'done').length,
        todayLogs: allLogs.filter(l => (l.patrol_bj_date || String(l.patrol_at || '').slice(0, 10)) === dToday).length,
        abnormalLogs: allLogs.filter(l => l.result === 'abnormal').length,
      };

      const tasks = allTasks.filter(t => {
        if (dateQ && t.schedule_date !== dateQ && !(t.status === 'pending' && t.schedule_date <= dateQ)) return false;
        if (statusQ && t.status !== statusQ) return false;
        if (mine && Number(t.assignee_id) !== Number(c.user.id)) return false;
        if (kw) {
          const hay = `${t.campus} ${t.class_name || ''} ${t.location} ${t.time_slot} ${t.assignee_name} ${t.note}`.toLowerCase();
          if (!hay.includes(kw)) return false;
        }
        return true;
      });

      const logs = allLogs.filter(l => {
        if (dateQ && (l.patrol_bj_date || String(l.patrol_at || '').slice(0, 10)) !== dateQ) return false;
        if (mine && Number(l.patroller_id) !== Number(c.user.id)) return false;
        if (kw) {
          const hay = `${l.campus} ${l.class_name || ''} ${l.location} ${l.time_slot} ${l.content} ${l.patroller_name}`.toLowerCase();
          if (!hay.includes(kw)) return false;
        }
        return true;
      });

      const assignees = listStaffWithPerm(['patrol.record']);
      return { ok: true, tasks, logs, summary, assignees };
    }},

    { m: 'POST', p: '/api/patrols/task/save', perm: 'patrol.assign', audit: '巡查任务保存', h: (c) => {
      const patrolType = c.body.patrol_type === undefined || c.body.patrol_type === ''
        ? 'campus'
        : String(c.body.patrol_type).trim();
      if (!PATROL_TYPES.has(patrolType)) {
        throw new ApiError(400, '巡查类型仅支持 campus（校园巡查）或 class（班级巡查）');
      }
      const className = String(c.body.class_name || '').trim().slice(0, 40);
      let campus = normCampus(c.body.campus);
      let location = String(c.body.location || '').trim().slice(0, 80);
      const timeSlot = String(c.body.time_slot || '').trim().slice(0, 40);
      if (patrolType === 'class') {
        if (!className) throw new ApiError(400, '班级巡查必须指定班级');
        if (!campus) {
          const cr = q.one(
            "SELECT COALESCE(cp.name, '') AS campus_name FROM classes cl LEFT JOIN campuses cp ON cp.id=cl.campus_id WHERE cl.name=?",
            className
          );
          if (cr && cr.campus_name) campus = normCampus(cr.campus_name);
        }
        if (!location) location = className;
        if (!inScope(c.user, className, campus)) {
          throw new ApiError(403, `班级「${className}」不在你的数据范围内`);
        }
        if (campus && !campusInScope(c.user, campus, q)) {
          throw new ApiError(403, `校区「${campus}」不在你的数据范围内`);
        }
      } else {
        if (!campusInScope(c.user, campus, q)) {
          throw new ApiError(403, `校区「${campus || '未归属'}」不在你的数据范围内`);
        }
      }
      if (!location || !timeSlot) throw new ApiError(400, '巡查地点与时段必填');
      const scheduleDate = String(c.body.schedule_date || today()).trim();
      if (!isValidDateStr(scheduleDate)) throw new ApiError(400, '排班日期格式无效');
      const note = String(c.body.note || '').trim().slice(0, 300);
      const assigneeId = intId(c.body.assignee_id) || null;
      let assigneeName = String(c.body.assignee_name || '').trim().slice(0, 60);
      if (assigneeId) {
        const u = q.one("SELECT id, username, name FROM users WHERE id=? AND status='active'", assigneeId);
        if (!u) throw new ApiError(404, '找不到所选巡查人');
        assigneeName = String(u.name || u.username || '').trim().slice(0, 60);
      }

      let savedId = null;
      if (c.body.id !== undefined && c.body.id !== null && c.body.id !== '') {
        const id = intId(c.body.id);
        const old = id ? q.one('SELECT * FROM patrol_tasks WHERE id=?', id) : null;
        if (!old) throw new ApiError(404, '找不到该巡查任务');
        if (old.patrol_type === 'class' || old.class_name) {
          if (!inScope(c.user, old.class_name || '', old.campus || '')) {
            throw new ApiError(403, '该巡查任务不在你的数据范围内');
          }
        } else if (!campusInScope(c.user, old.campus, q)) {
          throw new ApiError(403, '该巡查任务不在你的数据范围内');
        }
        const nextStatus = c.body.status === 'done' ? 'done' : (c.body.status === 'pending' ? 'pending' : old.status);
        q.run(
          `UPDATE patrol_tasks SET campus=?, patrol_type=?, class_name=?, location=?, time_slot=?, schedule_date=?, assignee_id=?, assignee_name=?, note=?, status=?
           WHERE id=?`,
          campus, patrolType, patrolType === 'class' ? className : '', location, timeSlot, scheduleDate, assigneeId, assigneeName, note, nextStatus, old.id
        );
        savedId = old.id;
      } else {
        const r = q.run(
          `INSERT INTO patrol_tasks(campus,patrol_type,class_name,location,time_slot,schedule_date,assignee_id,assignee_name,note,status,created_by,created_at)
           VALUES(?,?,?,?,?,?,?,?,?,'pending',?,?)`,
          campus, patrolType, patrolType === 'class' ? className : '', location, timeSlot, scheduleDate, assigneeId, assigneeName, note, c.user.username, now()
        );
        savedId = Number(r.lastInsertRowid);
      }

      c.emit('patrols');
      return { ok: true, id: savedId, task: q.one('SELECT * FROM patrol_tasks WHERE id=?', savedId) };
    }},

    { m: 'POST', p: '/api/patrols/task/delete', perm: 'patrol.assign', audit: '巡查任务删除', h: (c) => {
      const id = intId(c.body.id);
      const task = id ? q.one('SELECT * FROM patrol_tasks WHERE id=?', id) : null;
      if (!task) throw new ApiError(404, '找不到该巡查任务');
      if (task.patrol_type === 'class' || task.class_name) {
        if (!inScope(c.user, task.class_name || '', task.campus || '')) {
          throw new ApiError(403, '该巡查任务不在你的数据范围内');
        }
      } else if (!campusInScope(c.user, task.campus, q)) {
        throw new ApiError(403, '该巡查任务不在你的数据范围内');
      }
      const hasLogs = q.one('SELECT COUNT(*) AS n FROM patrol_logs WHERE task_id=?', task.id).n;
      if (hasLogs > 0) {
        throw new ApiError(400, '该巡查任务已有打卡记录，不可删除');
      }
      q.run('DELETE FROM patrol_tasks WHERE id=?', task.id);
      c.emit('patrols');
      return { ok: true };
    }},

    { m: 'POST', p: '/api/patrols/log/submit', perm: 'patrol.record', audit: '提交巡查记录', h: (c) => {
      const content = String(c.body.content || '').trim().slice(0, 600);
      if (!content) throw new ApiError(400, '请填写巡查情况说明');
      const result = PATROL_RESULTS.has(c.body.result) ? c.body.result : 'normal';
      const escalate = result === 'abnormal' && (c.body.escalate === 'repair' || c.body.escalate === 'issue') ? c.body.escalate : '';
      const taskId = intId(c.body.task_id) || null;
      let patrolType = c.body.patrol_type !== undefined && c.body.patrol_type !== '' ? String(c.body.patrol_type).trim() : '';
      let className = c.body.class_name !== undefined ? String(c.body.class_name || '').trim().slice(0, 40) : '';
      let campus = normCampus(c.body.campus);
      let location = String(c.body.location || '').trim().slice(0, 80);
      let timeSlot = String(c.body.time_slot || '').trim().slice(0, 40);
      let task = null;

      if (taskId) {
        task = q.one('SELECT * FROM patrol_tasks WHERE id=?', taskId);
        if (!task) throw new ApiError(404, '找不到关联的巡查任务');
        if (task.patrol_type === 'class' || task.class_name) {
          if (!inScope(c.user, task.class_name || '', task.campus || '')) {
            throw new ApiError(403, '该巡查任务不在你的数据范围内');
          }
        } else if (!campusInScope(c.user, task.campus, q)) {
          throw new ApiError(403, '该巡查任务不在你的数据范围内');
        }
        if (!patrolType) patrolType = task.patrol_type || 'campus';
        if (!className && c.body.class_name === undefined) className = task.class_name || '';
        if (!campus) campus = task.campus || '';
        if (!location) location = task.location || '';
        if (!timeSlot) timeSlot = task.time_slot || '';
      }
      if (!patrolType) patrolType = 'campus';
      if (!PATROL_TYPES.has(patrolType)) {
        throw new ApiError(400, '巡查类型仅支持 campus（校园巡查）或 class（班级巡查）');
      }
      if (patrolType === 'class') {
        if (!className) throw new ApiError(400, '班级巡查必须指定班级');
        if (!campus) {
          const cr = q.one(
            "SELECT COALESCE(cp.name, '') AS campus_name FROM classes cl LEFT JOIN campuses cp ON cp.id=cl.campus_id WHERE cl.name=?",
            className
          );
          if (cr && cr.campus_name) campus = normCampus(cr.campus_name);
        }
        if (!location) location = className;
        if (!inScope(c.user, className, campus)) {
          throw new ApiError(403, `班级「${className}」不在你的数据范围内`);
        }
        if (campus && !campusInScope(c.user, campus, q)) {
          throw new ApiError(403, `校区「${campus}」不在你的数据范围内`);
        }
      } else {
        className = '';
        if (!campusInScope(c.user, campus, q)) {
          throw new ApiError(403, `校区「${campus || '未归属'}」不在你的数据范围内`);
        }
      }
      if (!location) throw new ApiError(400, '请填写巡查地点');
      const media = c.body.media_id ? assertMediaInScope(q, c.body.media_id, c.user, campus) : null;
      const mediaIdVal = media ? media.id : null;
      const t = now();
      let logId = null;
      let escalatedType = '';
      let escalatedId = null;

      D.tx(() => {
        if (escalate === 'repair') {
          const rr = q.run(
            `INSERT INTO repairs(campus,building,room,location_type,description,report_media_id,status,reported_by,reported_at)
             VALUES(?,?,?,'public',?,?,'open',?,?)`,
            campus, location, '', `[巡查异常] ${content}`, mediaIdVal, c.user.username, t
          );
          escalatedType = 'repair';
          escalatedId = Number(rr.lastInsertRowid);
        } else if (escalate === 'issue') {
          const ir = q.run(
            `INSERT INTO issues(campus,class_name,dorm_label,category,priority,title,description,media_id,status,reported_by,reported_at)
             VALUES(?,?,?,'其他','high',?,?,?,'open',?,?)`,
            campus, className, location, `巡查异常：${location}`.slice(0, 80), content, mediaIdVal, c.user.username, t
          );
          escalatedType = 'issue';
          escalatedId = Number(ir.lastInsertRowid);
        }
        const lr = q.run(
          `INSERT INTO patrol_logs(task_id,campus,patrol_type,class_name,location,time_slot,content,result,media_id,escalated_type,escalated_id,patroller_id,patroller_username,patroller_name,patrol_at)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          taskId, campus, patrolType, className, location, timeSlot, content, result, mediaIdVal, escalatedType, escalatedId,
          c.user.id, c.user.username, String(c.user.name || c.user.username), t
        );
        logId = Number(lr.lastInsertRowid);
        if (task) {
          q.run("UPDATE patrol_tasks SET status='done' WHERE id=?", task.id);
        }
      });

      const topics = ['patrols'];
      if (escalatedType === 'repair') topics.push('repairs');
      if (escalatedType === 'issue') topics.push('issues');
      c.emit(topics.join(','));
      return {
        ok: true,
        id: logId,
        patrol_type: patrolType,
        class_name: className,
        escalated_type: escalatedType,
        escalated_id: escalatedId,
        media_url: mediaUrl(mediaIdVal),
      };
    }},

    // ================= 问题上报 =================
    { m: 'GET', p: '/api/issues/list', perm: ['issue.report', 'issue.handle', 'report.view'], h: (c) => {
      const campusQ = c.query.campus !== undefined ? String(c.query.campus).trim() : '';
      const classQ = c.query.class_name !== undefined ? String(c.query.class_name).trim() : '';
      const catQ = c.query.category !== undefined ? String(c.query.category).trim() : '';
      const prioQ = c.query.priority !== undefined ? String(c.query.priority).trim() : '';
      const statusQ = c.query.status !== undefined ? String(c.query.status).trim() : '';
      const kw = String(c.query.q || '').trim().toLowerCase();
      if (campusQ && campusQ !== '__none__' && !campusInScope(c.user, campusQ, q)) {
        throw new ApiError(403, `校区「${campusQ}」不在你的数据范围内`);
      }

      const cs = campusScopeSql(c.user, 'i.campus', q);
      const cond = [];
      const args = [];
      if (campusQ === '__none__') cond.push("(i.campus='' OR i.campus IS NULL)");
      else if (campusQ) { cond.push('i.campus=?'); args.push(campusQ); }
      if (cs.clause) { cond.push(cs.clause); args.push(...cs.args); }
      const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';

      const allItems = q.all(
        `SELECT i.*,
                COALESCE(s.name, '') AS student_name,
                COALESCE(NULLIF(ur.name,''), i.reported_by, '') AS reported_by_name,
                COALESCE(NULLIF(uc.name,''), i.closed_by, '') AS closed_by_name
         FROM issues i
         LEFT JOIN students s ON s.id=i.student_id
         LEFT JOIN users ur ON ur.username=i.reported_by
         LEFT JOIN users uc ON uc.username=i.closed_by
         ${where}
         ORDER BY CASE i.status WHEN 'open' THEN 0 WHEN 'in_progress' THEN 1 WHEN 'resolved' THEN 2 ELSE 3 END,
                  CASE i.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END,
                  i.id DESC
         LIMIT 500`,
        ...args
      ).filter(i => inScope(c.user, i.class_name, i.campus)).map(i => ({
        ...i,
        media_url: mediaUrl(i.media_id),
        handle_media_url: mediaUrl(i.handle_media_id),
      }));

      const summary = {
        open: 0, in_progress: 0, resolved: 0, closed: 0, urgent: 0, total: allItems.length,
      };
      for (const i of allItems) {
        if (i.status === 'open') summary.open += 1;
        else if (i.status === 'in_progress') summary.in_progress += 1;
        else if (i.status === 'resolved') summary.resolved += 1;
        else if (i.status === 'closed') summary.closed += 1;
        if (i.priority === 'urgent' && (i.status === 'open' || i.status === 'in_progress')) summary.urgent += 1;
      }

      const items = allItems.filter(i => {
        if (classQ && i.class_name !== classQ) return false;
        if (catQ && i.category !== catQ) return false;
        if (prioQ && i.priority !== prioQ) return false;
        if (statusQ && i.status !== statusQ) return false;
        if (kw) {
          const hay = `${i.campus} ${i.class_name} ${i.dorm_label} ${i.student_name} ${i.category} ${i.title} ${i.description} ${i.handle_note} ${i.assignee_name}`.toLowerCase();
          if (!hay.includes(kw)) return false;
        }
        return true;
      });

      const handlers = listStaffWithPerm(['issue.handle', 'admin.users']);
      return { ok: true, items, total: items.length, summary, handlers };
    }},

    { m: 'POST', p: '/api/issues/report', perm: 'issue.report', audit: '问题上报', h: (c) => {
      const title = String(c.body.title || '').trim().slice(0, 100);
      if (!title) throw new ApiError(400, '请填写问题标题');
      const description = String(c.body.description || '').trim().slice(0, 800);
      const category = String(c.body.category || '其他').trim().slice(0, 30) || '其他';
      const priority = ISSUE_PRIORITIES.has(c.body.priority) ? c.body.priority : 'normal';

      let campus = normCampus(c.body.campus);
      let className = String(c.body.class_name || '').trim().slice(0, 40);
      let dormLabel = String(c.body.dorm_label || '').trim().slice(0, 60);
      const studentId = intId(c.body.student_id) || null;

      if (studentId) {
        const stu = getStudentScoped(q, c, studentId);
        if (!campus) campus = String(stu.campus || '').trim();
        if (!className) className = String(stu.class_name || '').trim();
        if (!dormLabel) dormLabel = resolveDormLabel(stu.id);
      }
      if (!campusInScope(c.user, campus, q)) {
        throw new ApiError(403, `校区「${campus || '未归属'}」不在你的数据范围内`);
      }
      if (className && !inScope(c.user, className, campus)) {
        throw new ApiError(403, `班级「${className}」不在你的数据范围内`);
      }

      let mediaId = null;
      if (c.body.media_id) {
        mediaId = assertMediaInScope(q, c.body.media_id, c.user, campus).id;
      }

      const r = q.run(
        `INSERT INTO issues(campus,class_name,dorm_label,student_id,category,priority,title,description,media_id,status,reported_by,reported_at)
         VALUES(?,?,?,?,?,?,?,?,?,'open',?,?)`,
        campus, className, dormLabel, studentId, category, priority, title, description, mediaId, c.user.username, now()
      );
      const id = Number(r.lastInsertRowid);
      const item = q.one('SELECT * FROM issues WHERE id=?', id);
      c.emit('issues');
      return {
        ok: true,
        id,
        item: { ...item, media_url: mediaUrl(item.media_id), handle_media_url: '' },
      };
    }},

    { m: 'POST', p: '/api/issues/update', perm: 'issue.handle', audit: '问题跟进结案', h: (c) => {
      const id = intId(c.body.id);
      const issue = id ? q.one('SELECT * FROM issues WHERE id=?', id) : null;
      if (!issue) throw new ApiError(404, '找不到该问题记录');
      if (!campusInScope(c.user, issue.campus, q) || !inScope(c.user, issue.class_name, issue.campus)) {
        throw new ApiError(403, '该问题记录不在你的数据范围内');
      }
      const nextStatus = c.body.status !== undefined ? String(c.body.status).trim() : issue.status;
      if (!ISSUE_STATUSES.has(nextStatus)) throw new ApiError(400, '状态值无效');
      const nextPriority = c.body.priority !== undefined && ISSUE_PRIORITIES.has(c.body.priority)
        ? c.body.priority : issue.priority;
      const handleNote = c.body.handle_note !== undefined
        ? String(c.body.handle_note || '').trim().slice(0, 600) : issue.handle_note;

      let assigneeId = issue.assignee_id;
      let assigneeName = issue.assignee_name || '';
      if (Object.prototype.hasOwnProperty.call(c.body, 'assignee_id')) {
        assigneeId = intId(c.body.assignee_id) || null;
        if (assigneeId) {
          const u = q.one("SELECT id, username, name FROM users WHERE id=? AND status='active'", assigneeId);
          if (!u) throw new ApiError(404, '找不到所选责任人');
          assigneeName = String(u.name || u.username || '').trim().slice(0, 60);
        } else {
          assigneeName = String(c.body.assignee_name || '').trim().slice(0, 60);
        }
      } else if (c.body.assignee_name !== undefined) {
        assigneeName = String(c.body.assignee_name || '').trim().slice(0, 60);
      }

      let handleMediaId = issue.handle_media_id;
      if (Object.prototype.hasOwnProperty.call(c.body, 'handle_media_id')) {
        if (c.body.handle_media_id === null || c.body.handle_media_id === '') {
          handleMediaId = null;
        } else {
          handleMediaId = assertMediaInScope(q, c.body.handle_media_id, c.user, issue.campus).id;
        }
      }

      const closing = nextStatus === 'resolved' || nextStatus === 'closed';
      const t = now();
      q.run(
        `UPDATE issues SET status=?, priority=?, assignee_id=?, assignee_name=?, handle_note=?, handle_media_id=?,
           closed_by=?, closed_at=?
         WHERE id=?`,
        nextStatus, nextPriority, assigneeId, assigneeName, handleNote, handleMediaId,
        closing ? c.user.username : '', closing ? t : '', issue.id
      );
      c.emit('issues');
      return { ok: true, id: issue.id, status: nextStatus };
    }},

    { m: 'POST', p: '/api/issues/delete', perm: 'issue.handle', audit: '删除问题记录', h: (c) => {
      const id = intId(c.body.id);
      const issue = id ? q.one('SELECT * FROM issues WHERE id=?', id) : null;
      if (!issue) throw new ApiError(404, '找不到该问题记录');
      if (!campusInScope(c.user, issue.campus, q) || !inScope(c.user, issue.class_name, issue.campus)) {
        throw new ApiError(403, '该问题记录不在你的数据范围内');
      }
      q.run('DELETE FROM issues WHERE id=?', issue.id);
      c.emit('issues');
      return { ok: true };
    }},

    // ================= 学员考勤上报 =================
    { m: 'GET', p: '/api/att-reports/roster', perm: ['att.report', 'att.view', 'att.manual', 'report.view'], h: (c) => {
      syncLeaveStatuses(q);
      const className = String(c.query.class_name || '').trim();
      if (!className) throw new ApiError(400, '请选择班级');
      const dateStr = String(c.query.date || today()).trim();
      if (!isValidDateStr(dateStr)) throw new ApiError(400, '日期格式无效');
      const period = String(c.query.period || '上午').trim();
      if (!ATT_PERIOD_SET.has(period)) throw new ApiError(400, '考勤时段无效');

      const clsRow = q.one(
        `SELECT cl.name, COALESCE(cp.name, '') AS campus FROM classes cl LEFT JOIN campuses cp ON cp.id=cl.campus_id WHERE cl.name=?`,
        className
      );
      const campus = clsRow ? String(clsRow.campus || '') : '';
      const rawStudents = q.all(
        `SELECT s.id, s.name, s.sex, s.phone, s.campus, s.class_name, s.status, s.report_no
         FROM students s
         WHERE s.class_name=? AND s.status NOT IN ('已导入', '已离校')
         ORDER BY s.name ASC, s.id ASC`,
        className
      );
      const stuCampus = campus || (rawStudents.find(s => s.campus)?.campus || '');
      if (!inScope(c.user, className, stuCampus)) {
        throw new ApiError(403, `班级「${className}」不在你的数据范围内`);
      }
      const scStu = scopeSql(c.user, 's.class_name', 's.campus');
      const students = scStu.clause
        ? q.all(
            `SELECT s.id, s.name, s.sex, s.phone, s.campus, s.class_name, s.status, s.report_no
             FROM students s
             WHERE s.class_name=? AND s.status != '已离校' AND ${scStu.clause}
             ORDER BY s.name ASC, s.id ASC`,
            className, ...scStu.args
          )
        : rawStudents;

      const leaveRows = q.all(
        `SELECT student_id, reason FROM leaves WHERE status='open' AND ? BETWEEN from_d AND to_d`,
        dateStr
      );
      const leaveMap = new Map(leaveRows.map(l => [l.student_id, String(l.reason || '请假')]));

      const existing = q.one(
        `SELECT r.*, COALESCE(NULLIF(u.name,''), r.reported_by, '') AS reported_by_name
         FROM att_reports r
         LEFT JOIN users u ON u.username=r.reported_by
         WHERE r.class_name=? AND r.date=? AND r.period=?`,
        className, dateStr, period
      );
      const itemMap = new Map();
      if (existing) {
        for (const it of q.all('SELECT student_id, state, note FROM att_report_items WHERE report_id=?', existing.id)) {
          itemMap.set(it.student_id, it);
        }
      }

      const roster = students.map(s => {
        const onLeave = leaveMap.has(s.id);
        const saved = itemMap.get(s.id);
        return {
          ...s,
          on_leave: onLeave,
          leave_type: onLeave ? (leaveMap.get(s.id) || '请假') : '',
          state: saved ? saved.state : (onLeave ? '请假' : '出勤'),
          note: saved ? (saved.note || '') : '',
        };
      });

      return {
        ok: true,
        class_name: className,
        campus: stuCampus,
        date: dateStr,
        period,
        periods: ATT_PERIODS,
        reported: !!existing,
        report: existing || null,
        students: roster,
      };
    }},

    { m: 'POST', p: '/api/att-reports/submit', perm: 'att.report', audit: '学员考勤上报', h: (c) => {
      const className = String(c.body.class_name || '').trim().slice(0, 40);
      if (!className) throw new ApiError(400, '班级必填');
      const dateStr = String(c.body.date || today()).trim();
      if (!isValidDateStr(dateStr)) throw new ApiError(400, '日期格式无效');
      const period = String(c.body.period || '上午').trim();
      if (!ATT_PERIOD_SET.has(period)) throw new ApiError(400, '考勤时段无效');
      const note = String(c.body.note || '').trim().slice(0, 300);

      const clsRow = q.one(
        `SELECT cl.name, COALESCE(cp.name, '') AS campus FROM classes cl LEFT JOIN campuses cp ON cp.id=cl.campus_id WHERE cl.name=?`,
        className
      );
      const roster = q.all(
        `SELECT id, campus FROM students WHERE class_name=? AND status NOT IN ('已导入', '已离校')`,
        className
      );
      const campus = (clsRow && clsRow.campus) ? String(clsRow.campus) : (roster.find(s => s.campus)?.campus || '');
      if (!inScope(c.user, className, campus)) {
        throw new ApiError(403, `班级「${className}」不在你的数据范围内`);
      }

      const rosterSet = new Set(roster.map(s => s.id));
      const inputItems = Array.isArray(c.body.items) ? c.body.items : [];
      const itemMap = new Map();
      for (const it of inputItems) {
        if (!it || typeof it !== 'object') continue;
        const sid = intId(it.student_id);
        if (!sid || !rosterSet.has(sid)) {
          throw new ApiError(400, '提交的学员列表中包含非本班或在离校学员');
        }
        if (!ATT_STATES.has(it.state)) {
          throw new ApiError(400, `考勤状态「${String(it.state ?? '')}」无效（仅支持 出勤/缺勤/迟到/请假）`);
        }
        const st = it.state;
        itemMap.set(sid, { state: st, note: String(it.note || '').trim().slice(0, 120) });
      }

      let presentCount = 0, absentCount = 0, lateCount = 0, leaveCount = 0;
      const finalItems = roster.map(s => {
        const picked = itemMap.get(s.id) || { state: '出勤', note: '' };
        if (picked.state === '出勤') presentCount += 1;
        else if (picked.state === '缺勤') absentCount += 1;
        else if (picked.state === '迟到') lateCount += 1;
        else if (picked.state === '请假') leaveCount += 1;
        return { student_id: s.id, state: picked.state, note: picked.note };
      });
      const totalCount = finalItems.length;
      const t = now();
      let reportId = null;

      D.tx(() => {
        q.run(
          `INSERT INTO att_reports(campus,class_name,date,period,total_count,present_count,absent_count,late_count,leave_count,note,reported_by,reported_at)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(class_name, date, period) DO UPDATE SET
             campus=excluded.campus,
             total_count=excluded.total_count,
             present_count=excluded.present_count,
             absent_count=excluded.absent_count,
             late_count=excluded.late_count,
             leave_count=excluded.leave_count,
             note=excluded.note,
             reported_by=excluded.reported_by,
             reported_at=excluded.reported_at`,
          campus, className, dateStr, period,
          totalCount, presentCount, absentCount, lateCount, leaveCount,
          note, c.user.username, t
        );
        reportId = q.one(
          'SELECT id FROM att_reports WHERE class_name=? AND date=? AND period=?',
          className, dateStr, period
        ).id;
        q.run('DELETE FROM att_report_items WHERE report_id=?', reportId);
        for (const it of finalItems) {
          q.run(
            `INSERT INTO att_report_items(report_id,student_id,state,note) VALUES(?,?,?,?)`,
            reportId, it.student_id, it.state, it.note
          );
        }
      });

      c.emit('att_reports');
      return {
        ok: true,
        id: reportId,
        summary: {
          total_count: totalCount,
          present_count: presentCount,
          absent_count: absentCount,
          late_count: lateCount,
          leave_count: leaveCount,
        },
      };
    }},

    { m: 'GET', p: '/api/att-reports/list', perm: ['att.report', 'att.view', 'att.manual', 'report.view'], h: (c) => {
      const campusQ = c.query.campus !== undefined ? String(c.query.campus).trim() : '';
      const classQ = c.query.class_name !== undefined ? String(c.query.class_name).trim() : '';
      const dateFrom = c.query.date_from !== undefined ? String(c.query.date_from).trim() : '';
      const dateTo = c.query.date_to !== undefined ? String(c.query.date_to).trim() : '';
      if (dateFrom && !isValidDateStr(dateFrom)) throw new ApiError(400, 'date_from 日期格式无效（需 YYYY-MM-DD）');
      if (dateTo && !isValidDateStr(dateTo)) throw new ApiError(400, 'date_to 日期格式无效（需 YYYY-MM-DD）');
      const periodQ = c.query.period !== undefined ? String(c.query.period).trim() : '';
      if (campusQ && campusQ !== '__none__' && !campusInScope(c.user, campusQ, q)) {
        throw new ApiError(403, `校区「${campusQ}」不在你的数据范围内`);
      }

      const sc = scopeSql(c.user, 'r.class_name', 'r.campus');
      const cond = [];
      const args = [];
      if (campusQ === '__none__') cond.push("(r.campus='' OR r.campus IS NULL)");
      else if (campusQ) { cond.push('r.campus=?'); args.push(campusQ); }
      if (classQ) { cond.push('r.class_name=?'); args.push(classQ); }
      if (dateFrom) { cond.push('r.date >= ?'); args.push(dateFrom); }
      if (dateTo) { cond.push('r.date <= ?'); args.push(dateTo); }
      if (periodQ) { cond.push('r.period=?'); args.push(periodQ); }
      if (sc.clause) { cond.push(sc.clause); args.push(...sc.args); }
      const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';

      const limit = Math.max(1, Math.min(200, Math.trunc(Number(c.query.limit)) || 200));
      const reports = q.all(
        `SELECT r.*, COALESCE(NULLIF(u.name,''), r.reported_by, '') AS reported_by_name
         FROM att_reports r
         LEFT JOIN users u ON u.username=r.reported_by
         ${where}
         ORDER BY r.date DESC, r.id DESC
         LIMIT ?`,
        ...args, limit
      );

      const abnMap = new Map();
      if (reports.length) {
        const ids = reports.map(r => r.id);
        const ph = ids.map(() => '?').join(',');
        const abnRows = q.all(
          `SELECT ai.report_id, ai.student_id, ai.state, ai.note, COALESCE(s.name, '') AS student_name
           FROM att_report_items ai
           LEFT JOIN students s ON s.id=ai.student_id
           WHERE ai.report_id IN (${ph}) AND ai.state <> '出勤'
           ORDER BY ai.id ASC`,
          ...ids
        );
        for (const a of abnRows) {
          let arr = abnMap.get(a.report_id);
          if (!arr) { arr = []; abnMap.set(a.report_id, arr); }
          arr.push(a);
        }
      }

      const items = reports.map(r => ({
        ...r,
        abnormal_items: abnMap.get(r.id) || [],
      }));
      return { ok: true, items, total: items.length };
    }},
  ];
};
