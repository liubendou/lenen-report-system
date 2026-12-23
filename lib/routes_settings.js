'use strict';
// 路由组四：系统设置 / 收费方案模板 / 实时待办角标 / 班级列表 / 备份管理
const fs = require('node:fs');
const path = require('node:path');
const {
  ApiError,
  now,
  today,
  shStamp,
  intId,
  parseMoney,
  scopeOf,
  inScope,
  scopeSql,
  campusScopeSql,
  dormScopeSql,
  assertDormInScope,
  REQ_FEE_COUNT,
  reqFeePaidSql,
  SETTING_DEFAULTS,
  getSettings,
  invalidateSettingsCache,
  syncLeaveStatuses,
} = require('./util');
const { FEE_ITEMS } = require('./perm');

function listBackups(dataDir) {
  const dir = path.join(dataDir, 'backups');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter(f => /^lenen-[\d-]+\.db$/.test(f))
    .map(name => {
      try {
        const st = fs.statSync(path.join(dir, name));
        return { name, size: st.size, mtime: st.mtime.toISOString() };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => b.name.localeCompare(a.name));
}

function parsePresetRow(r) {
  let items = {};
  try { items = JSON.parse(r.items_json || '{}') || {}; } catch {}
  const clean = {};
  for (const it of FEE_ITEMS) clean[it] = Number(items[it]) || 0;
  return {
    id: r.id,
    name: r.name,
    class_name: r.class_name || '',
    items: clean,
    sort_order: Number(r.sort_order) || 0,
    is_default: !!r.is_default,
    updated_at: r.updated_at || '',
    updated_by: r.updated_by || '',
    updated_by_name: r.updated_by_name || r.updated_by || '',
  };
}

module.exports = (D) => {
  const { q, audit } = D;

  return [
    // ---- 实时侧栏待办角标 ----
    { m: 'GET', p: '/api/badges', auth: true, h: (c) => {
      syncLeaveStatuses(q);
      const out = {
        checkin: 0, dormReady: 0, leaves: 0, overdueLeaves: 0, departing: 0, pendingUsers: 0,
        openRepairs: 0, pendingPatrols: 0, openIssues: 0, opsTotal: 0,
      };
      const sc = scopeSql(c.user, 's.class_name');
      const sw = sc.clause ? 'AND ' + sc.clause : '';
      const cs = campusScopeSql(c.user, 'campus', q);
      const cw = cs.clause ? 'AND ' + cs.clause : '';
      if (c.user.perms.includes('student.view') || c.user.perms.includes('student.edit')) {
        out.checkin = q.one(`SELECT COUNT(*) AS n FROM students s WHERE s.status='报到中' ${sw}`, ...sc.args).n;
      }
      if (c.user.perms.includes('dorm.assign')) {
        out.dormReady = q.one(
          `SELECT COUNT(*) AS n FROM students s
           WHERE s.status='报到中' ${sw}
             AND NOT EXISTS (SELECT 1 FROM dorm_assign da WHERE da.student_id=s.id AND da.active=1)
             AND ${reqFeePaidSql('s.id')} = ${REQ_FEE_COUNT}`,
          ...sc.args
        ).n;
      }
      if (c.user.perms.includes('leave.record') || c.user.perms.includes('leave.close')) {
        const d = today();
        const lr = q.one(
          `SELECT COUNT(*) AS total, SUM(CASE WHEN l.to_d < ? THEN 1 ELSE 0 END) AS overdue
           FROM leaves l JOIN students s ON s.id=l.student_id
           WHERE l.status='open' ${sw}`,
          d, ...sc.args
        );
        out.leaves = lr.total || 0;
        out.overdueLeaves = lr.overdue || 0;
      }
      if (c.user.perms.includes('depart.process')) {
        out.departing = q.one(`SELECT COUNT(*) AS n FROM students s WHERE s.status='离校办理中' ${sw}`, ...sc.args).n;
      }
      if (c.user.perms.includes('admin.users')) {
        out.pendingUsers = q.one(`SELECT COUNT(*) AS n FROM users WHERE status='pending'`).n;
      }
      if (c.user.perms.includes('repair.report') || c.user.perms.includes('repair.handle') || c.user.perms.includes('dorm.manage')) {
        out.openRepairs = q.one(`SELECT COUNT(*) AS n FROM repairs WHERE status IN ('open','hold') ${cw}`, ...cs.args).n;
      }
      if (c.user.perms.includes('patrol.assign') || c.user.perms.includes('patrol.record')) {
        out.pendingPatrols = q.one(`SELECT COUNT(*) AS n FROM patrol_tasks WHERE status='pending' ${cw}`, ...cs.args).n;
      }
      if (c.user.perms.includes('issue.report') || c.user.perms.includes('issue.handle')) {
        out.openIssues = q.one(`SELECT COUNT(*) AS n FROM issues WHERE status IN ('open','in_progress') ${cw}`, ...cs.args).n;
      }
      out.opsTotal = out.openRepairs + out.pendingPatrols + out.openIssues + out.departing;
      return out;
    }},

    // ---- 已有班级列表（合并 classes 实体表、学生表与收费方案绑定的班级） ----
    { m: 'GET', p: '/api/classes', auth: true, h: (c) => {
      const sc = scopeOf(c.user);
      const allowCampuses = sc.type === 'custom' && Array.isArray(sc.campuses) && sc.campuses.length ? new Set(sc.campuses) : null;
      const classRows = q.all(
        `SELECT cl.id, cl.name, cl.campus_id, COALESCE(cp.name, '') AS campus_name,
                cl.note, cl.sort_order, cl.head_teacher_id,
                COALESCE(NULLIF(ut.name,''), ut.username, '') AS head_teacher_name
         FROM classes cl
         LEFT JOIN campuses cp ON cp.id = cl.campus_id
         LEFT JOIN users ut ON ut.id = cl.head_teacher_id
         ORDER BY cl.sort_order ASC, cl.id ASC`
      );
      const campusByClassName = new Map(classRows.map(r => [r.name, r.campus_name || '']));
      const set = new Set();
      for (const r of classRows) set.add(r.name);
      for (const r of q.all("SELECT DISTINCT class_name FROM students WHERE class_name != ''")) set.add(r.class_name);
      for (const r of q.all("SELECT DISTINCT class_name FROM fee_presets WHERE class_name != ''")) set.add(r.class_name);
      const classes = [...set]
        .filter(cl => {
          if (!inScope(c.user, cl)) return false;
          if (allowCampuses) {
            const cp = campusByClassName.get(cl);
            if (cp && !allowCampuses.has(cp)) return false;
          }
          return true;
        })
        .sort((a, b) => a.localeCompare(b, 'zh-CN'));
      const stuCnt = new Map(
        q.all("SELECT class_name, COUNT(*) AS n FROM students WHERE class_name != '' GROUP BY class_name")
          .map(r => [r.class_name, r.n])
      );
      const dormStats = new Map(
        q.all('SELECT class_id, COUNT(*) AS n, COALESCE(SUM(beds), 0) AS beds FROM dorms WHERE class_id IS NOT NULL GROUP BY class_id')
          .map(r => [r.class_id, { n: r.n, beds: Number(r.beds) || 0 }])
      );
      const classroomByClass = new Map(
        q.all('SELECT id, name, class_id FROM classrooms WHERE class_id IS NOT NULL ORDER BY id ASC')
          .map(r => [r.class_id, { id: r.id, name: r.name }])
      );
      const items = classRows
        .filter(r => {
          if (!inScope(c.user, r.name)) return false;
          if (allowCampuses && r.campus_name && !allowCampuses.has(r.campus_name)) return false;
          return true;
        })
        .map(r => {
          const ds = dormStats.get(r.id) || { n: 0, beds: 0 };
          const cr = classroomByClass.get(r.id) || null;
          return {
            id: r.id,
            name: r.name,
            campus_id: r.campus_id || null,
            campus_name: r.campus_name || '',
            head_teacher_id: r.head_teacher_id || null,
            head_teacher_name: r.head_teacher_name || '',
            classroom_id: cr ? cr.id : null,
            classroom_name: cr ? cr.name : '',
            note: r.note || '',
            sort_order: Number(r.sort_order) || 0,
            student_count: stuCnt.get(r.name) || 0,
            dorm_count: ds.n,
            dorm_beds: ds.beds,
          };
        });
      const canSeeTeachers = c.user._system || ['student.edit', 'admin.users', 'dorm.manage', 'patrol.assign'].some(k => c.user.perms.includes(k));
      const teachers = canSeeTeachers
        ? q.all(
            `SELECT u.id, u.name, u.username, COALESCE(p.name, '') AS position
             FROM users u LEFT JOIN positions p ON p.id = u.position_id
             WHERE u.status = 'active'
             ORDER BY u.id ASC`
          )
        : [];
      return { classes, items, teachers };
    }},

    { m: 'GET', p: '/api/classes/dorms', perm: ['student.view', 'dorm.view', 'dorm.assign', 'dorm.manage'], h: (c) => {
      const cid = intId(c.query.class_id);
      if (!cid) throw new ApiError(400, '缺少 class_id');
      const cls = q.one(
        `SELECT cl.*, COALESCE(cp.name, '') AS campus_name
         FROM classes cl LEFT JOIN campuses cp ON cp.id = cl.campus_id
         WHERE cl.id=?`,
        cid
      );
      if (!cls) throw new ApiError(404, '找不到该班级');
      if (!inScope(c.user, cls.name, cls.campus_name)) throw new ApiError(403, '该班级不在你的数据范围内');
      const dsc = dormScopeSql(c.user, 'd');
      const usedMap = new Map(q.all('SELECT dorm_id, COUNT(*) AS n FROM dorm_assign WHERE active=1 GROUP BY dorm_id').map(x => [x.dorm_id, x.n]));
      const dorms = q.all(
        `SELECT d.*, COALESCE(cl.name, '') AS class_name
         FROM dorms d LEFT JOIN classes cl ON cl.id = d.class_id
         WHERE d.campus = ? ${dsc.clause ? 'AND ' + dsc.clause : ''}
         ORDER BY d.building, d.floor, d.room`,
        cls.campus_name || '', ...dsc.args
      ).map(d => ({
        ...d,
        campus: d.campus || '',
        used: usedMap.get(d.id) || 0,
        class_id: d.class_id || null,
        class_name: d.class_name || '',
      }));
      return { class_item: cls, dorms };
    }},

    { m: 'POST', p: '/api/classes/assign-dorms', perm: ['dorm.manage', 'student.edit'], audit: '班级分配宿舍', h: (c) => {
      const cid = intId(c.body.class_id);
      if (!cid) throw new ApiError(400, '缺少 class_id');
      const cls = q.one(
        `SELECT cl.*, COALESCE(cp.name, '') AS campus_name
         FROM classes cl LEFT JOIN campuses cp ON cp.id = cl.campus_id
         WHERE cl.id=?`,
        cid
      );
      if (!cls) throw new ApiError(404, '找不到该班级');
      if (!cls.campus_id || !cls.campus_name) throw new ApiError(400, '请先为该班级绑定所属校区，再分配专属宿舍');
      if (!inScope(c.user, cls.name, cls.campus_name)) throw new ApiError(403, '该班级不在你的数据范围内');
      const dormIds = Array.isArray(c.body.dorm_ids)
        ? [...new Set(c.body.dorm_ids.map(intId).filter(Boolean))].slice(0, 500)
        : [];
      const force = !!c.body.force;
      let bound = 0;
      let unbound = 0;
      D.tx(() => {
        const targets = [];
        for (const did of dormIds) {
          const d = q.one('SELECT d.*, COALESCE(cl.name, \'\') AS class_name FROM dorms d LEFT JOIN classes cl ON cl.id = d.class_id WHERE d.id=?', did);
          if (!d) throw new ApiError(404, `找不到宿舍 #${did}`);
          assertDormInScope(c.user, d);
          if ((d.campus || '') !== cls.campus_name) {
            throw new ApiError(400, `宿舍 ${d.building} ${d.room} 不属于「${cls.campus_name}」，不能绑定到该班级`);
          }
          if (d.class_id && Number(d.class_id) !== cls.id && !force) {
            throw new ApiError(409, `宿舍 ${d.building} ${d.room} 当前已绑定「${d.class_name || '#' + d.class_id}」，确认强制改绑请勾选覆盖`);
          }
          targets.push(d);
        }
        const keepSet = new Set(targets.map(d => d.id));
        const current = q.all('SELECT * FROM dorms WHERE class_id=?', cls.id);
        for (const d of current) {
          if (!keepSet.has(d.id)) {
            assertDormInScope(c.user, d);
            q.run('UPDATE dorms SET class_id=NULL WHERE id=?', d.id);
            unbound += 1;
          }
        }
        for (const d of targets) {
          if (Number(d.class_id) !== cls.id) {
            q.run('UPDATE dorms SET class_id=? WHERE id=?', cls.id, d.id);
            bound += 1;
          }
        }
      });
      c.emit('dorms,settings');
      return { ok: true, bound, unbound, total: dormIds.length };
    }},

    { m: 'POST', p: '/api/classes/save', perm: 'student.edit', audit: '班级保存', h: (c) => {
      const name = String(c.body.name || '').trim().slice(0, 40);
      if (!name) throw new ApiError(400, '班级名称必填（1-40 字）');
      const note = String(c.body.note || '').trim().slice(0, 200);
      const sortOrder = Math.max(-999, Math.min(999, Math.trunc(Number(c.body.sort_order)) || 0));
      let campusId = null;
      let campusName = '';
      if (c.body.campus_id !== undefined && c.body.campus_id !== null && c.body.campus_id !== '') {
        campusId = intId(c.body.campus_id);
        const cp = campusId ? q.one('SELECT id, name FROM campuses WHERE id=?', campusId) : null;
        if (!cp) throw new ApiError(400, '所选校区不存在');
        campusName = cp.name || '';
      }
      if (!inScope(c.user, name, campusName)) throw new ApiError(403, `班级「${name}」不在你的数据范围内`);
      const hasTeacher = Object.prototype.hasOwnProperty.call(c.body, 'head_teacher_id');
      let headTeacherId = null;
      if (hasTeacher && c.body.head_teacher_id !== '' && c.body.head_teacher_id !== null && c.body.head_teacher_id !== undefined) {
        headTeacherId = intId(c.body.head_teacher_id);
        if (!headTeacherId || !q.one('SELECT id FROM users WHERE id=?', headTeacherId)) {
          throw new ApiError(400, '所选班主任账号不存在');
        }
      }
      let savedId = null;
      const t = now();
      D.tx(() => {
        if (c.body.id !== undefined && c.body.id !== null && c.body.id !== '') {
          const cid = intId(c.body.id);
          const old = cid
            ? q.one('SELECT cl.*, COALESCE(cp.name, \'\') AS campus_name FROM classes cl LEFT JOIN campuses cp ON cp.id = cl.campus_id WHERE cl.id=?', cid)
            : null;
          if (!old) throw new ApiError(404, '找不到该班级');
          if (!inScope(c.user, old.name, old.campus_name || '')) throw new ApiError(403, `班级「${old.name}」不在你的数据范围内`);
          const nextTeacher = hasTeacher ? headTeacherId : (old.head_teacher_id || null);
          try {
            q.run(
              'UPDATE classes SET name=?, campus_id=?, note=?, sort_order=?, head_teacher_id=? WHERE id=?',
              name, campusId, note, sortOrder, nextTeacher, old.id
            );
          } catch (e) {
            if (/UNIQUE/i.test(String(e.message))) throw new ApiError(409, '班级名称已存在');
            throw e;
          }
          if (old.name !== name) {
            q.run('UPDATE students SET class_name=? WHERE class_name=?', name, old.name);
            q.run('UPDATE fee_presets SET class_name=? WHERE class_name=?', name, old.name);
            q.run('UPDATE issues SET class_name=? WHERE class_name=?', name, old.name);
            q.run('UPDATE att_reports SET class_name=? WHERE class_name=?', name, old.name);
            for (const p of q.all('SELECT id, scope FROM positions')) {
              try {
                const scObj = JSON.parse(p.scope || '{}');
                if (scObj && Array.isArray(scObj.classes) && scObj.classes.includes(old.name)) {
                  scObj.classes = [...new Set(scObj.classes.map(x => x === old.name ? name : x))];
                  q.run('UPDATE positions SET scope=? WHERE id=?', JSON.stringify(scObj), p.id);
                }
              } catch {}
            }
          }
          savedId = old.id;
        } else {
          try {
            const r = q.run(
              'INSERT INTO classes(name,campus_id,note,sort_order,created_at,created_by,head_teacher_id) VALUES(?,?,?,?,?,?,?)',
              name, campusId, note, sortOrder, t, c.user.username, headTeacherId
            );
            savedId = Number(r.lastInsertRowid);
          } catch (e) {
            if (/UNIQUE/i.test(String(e.message))) throw new ApiError(409, '班级名称已存在');
            throw e;
          }
        }
      });
      c.emit('settings,students');
      return { ok: true, id: savedId };
    }},

    { m: 'POST', p: '/api/classes/delete', perm: 'student.edit', audit: '班级删除', h: (c) => {
      const cid = intId(c.body.id);
      const old = cid
        ? q.one("SELECT cl.*, COALESCE(cp.name, '') AS campus_name FROM classes cl LEFT JOIN campuses cp ON cp.id=cl.campus_id WHERE cl.id=?", cid)
        : null;
      if (!old) throw new ApiError(404, '找不到该班级');
      if (!inScope(c.user, old.name, old.campus_name || '')) throw new ApiError(403, `班级「${old.name}」不在你的数据范围内`);
      const used = q.one('SELECT COUNT(*) AS n FROM students WHERE class_name=?', old.name).n;
      if (used > 0) throw new ApiError(400, `该班级仍有 ${used} 名学生，请先调班后再删除`);
      const usedDorm = q.one('SELECT COUNT(*) AS n FROM dorms WHERE class_id=?', old.id).n;
      if (usedDorm > 0) throw new ApiError(400, `该班级仍绑定 ${usedDorm} 间专属宿舍，请先解绑后再删除`);
      const usedRoom = q.one('SELECT COUNT(*) AS n FROM classrooms WHERE class_id=?', old.id).n;
      if (usedRoom > 0) throw new ApiError(400, `该班级仍绑定 ${usedRoom} 间教室，请先解绑后再删除`);
      q.run('DELETE FROM classes WHERE id=?', old.id);
      c.emit('settings,students');
      return { ok: true };
    }},

    // ---- 已有校区列表（合并 campuses 实体表与学生表） ----
    { m: 'GET', p: '/api/campuses', auth: true, h: (c) => {
      const uSc = scopeOf(c.user);
      const allowCampuses = uSc.type === 'custom' && Array.isArray(uSc.campuses) && uSc.campuses.length ? new Set(uSc.campuses) : null;
      const sc = scopeSql(c.user, 'class_name');
      const set = new Set();
      for (const r of q.all('SELECT name FROM campuses')) set.add(r.name);
      const stuRows = q.all(
        `SELECT campus, COUNT(*) AS n FROM students WHERE campus != '' ${sc.clause ? 'AND ' + sc.clause : ''} GROUP BY campus`,
        ...sc.args
      );
      const stuCnt = new Map();
      for (const r of stuRows) {
        set.add(r.campus);
        stuCnt.set(r.campus, r.n);
      }
      const clsCnt = new Map(
        q.all('SELECT campus_id, COUNT(*) AS n FROM classes WHERE campus_id IS NOT NULL GROUP BY campus_id')
          .map(r => [r.campus_id, r.n])
      );
      const dormCnt = new Map(
        q.all("SELECT campus, COUNT(*) AS n FROM dorms WHERE campus != '' GROUP BY campus")
          .map(r => [r.campus, r.n])
      );
      const supCnt = new Map(
        q.all("SELECT campus, COUNT(*) AS n FROM supplies_catalog WHERE archived=0 AND campus != '' GROUP BY campus")
          .map(r => [r.campus, r.n])
      );
      const bookCnt = new Map(
        q.all("SELECT campus, COUNT(*) AS n FROM books_catalog WHERE archived=0 AND campus != '' GROUP BY campus")
          .map(r => [r.campus, r.n])
      );
      const officeCnt = new Map(
        q.all("SELECT campus, COUNT(*) AS n FROM office_supplies WHERE archived=0 AND campus != '' GROUP BY campus")
          .map(r => [r.campus, r.n])
      );
      const wcCnt = new Map(
        q.all("SELECT campus, COUNT(*) AS n FROM water_cards WHERE campus != '' GROUP BY campus")
          .map(r => [r.campus, r.n])
      );
      const repCnt = new Map(
        q.all("SELECT campus, COUNT(*) AS n FROM repairs WHERE campus != '' GROUP BY campus")
          .map(r => [r.campus, r.n])
      );
      const patCnt = new Map(
        q.all("SELECT campus, COUNT(*) AS n FROM patrol_tasks WHERE campus != '' GROUP BY campus")
          .map(r => [r.campus, r.n])
      );
      const issCnt = new Map(
        q.all("SELECT campus, COUNT(*) AS n FROM issues WHERE campus != '' GROUP BY campus")
          .map(r => [r.campus, r.n])
      );
      const attRepCnt = new Map(
        q.all("SELECT campus, COUNT(*) AS n FROM att_reports WHERE campus != '' GROUP BY campus")
          .map(r => [r.campus, r.n])
      );
      const campuses = [...set]
        .filter(n => Boolean(n) && (!allowCampuses || allowCampuses.has(n)))
        .sort((a, b) => a.localeCompare(b, 'zh-CN'));
      const items = q.all('SELECT id, name, note, sort_order FROM campuses ORDER BY sort_order ASC, id ASC')
        .filter(r => !allowCampuses || allowCampuses.has(r.name))
        .map(r => ({
          id: r.id,
          name: r.name,
          note: r.note || '',
          sort_order: Number(r.sort_order) || 0,
          class_count: clsCnt.get(r.id) || 0,
          student_count: stuCnt.get(r.name) || 0,
          dorm_count: dormCnt.get(r.name) || 0,
          supply_count: supCnt.get(r.name) || 0,
          book_count: bookCnt.get(r.name) || 0,
          office_count: officeCnt.get(r.name) || 0,
          watercard_count: wcCnt.get(r.name) || 0,
          repair_count: repCnt.get(r.name) || 0,
          patrol_count: patCnt.get(r.name) || 0,
          issue_count: issCnt.get(r.name) || 0,
          att_report_count: attRepCnt.get(r.name) || 0,
        }));
      return { campuses, items };
    }},

    { m: 'POST', p: '/api/campuses/save', perm: 'student.edit', audit: '校区保存', h: (c) => {
      const name = String(c.body.name || '').trim().slice(0, 40);
      if (!name) throw new ApiError(400, '校区名称必填（1-40 字）');
      const note = String(c.body.note || '').trim().slice(0, 200);
      const sortOrder = Math.max(-999, Math.min(999, Math.trunc(Number(c.body.sort_order)) || 0));
      let savedId = null;
      const t = now();
      const isAllScope = !c.user._scope || c.user._scope.type === 'all';
      D.tx(() => {
        if (c.body.id !== undefined && c.body.id !== null && c.body.id !== '') {
          const cid = intId(c.body.id);
          const old = cid ? q.one('SELECT * FROM campuses WHERE id=?', cid) : null;
          if (!old) throw new ApiError(404, '找不到该校区');
          if (!isAllScope) {
            throw new ApiError(403, '仅全校数据范围账号可修改或删除校区');
          }
          try {
            q.run('UPDATE campuses SET name=?, note=?, sort_order=? WHERE id=?', name, note, sortOrder, old.id);
          } catch (e) {
            if (/UNIQUE/i.test(String(e.message))) throw new ApiError(409, '校区名称已存在');
            throw e;
          }
          if (old.name !== name) {
            try {
              q.run('UPDATE students SET campus=? WHERE campus=?', name, old.name);
              q.run('UPDATE dorms SET campus=? WHERE campus=?', name, old.name);
              q.run('UPDATE dorm_floors SET campus=? WHERE campus=?', name, old.name);
              q.run('UPDATE classrooms SET campus=? WHERE campus=?', name, old.name);
              q.run('UPDATE supplies_catalog SET campus=? WHERE campus=?', name, old.name);
              q.run('UPDATE books_catalog SET campus=? WHERE campus=?', name, old.name);
              q.run('UPDATE inventory_log SET campus=? WHERE campus=?', name, old.name);
              q.run('UPDATE office_supplies SET campus=? WHERE campus=?', name, old.name);
              q.run('UPDATE office_loans SET campus=? WHERE campus=?', name, old.name);
              q.run('UPDATE office_logs SET campus=? WHERE campus=?', name, old.name);
              q.run('UPDATE water_cards SET campus=? WHERE campus=?', name, old.name);
              q.run('UPDATE water_card_logs SET campus=? WHERE campus=?', name, old.name);
              q.run('UPDATE media_files SET campus=? WHERE campus=?', name, old.name);
              q.run('UPDATE repairs SET campus=? WHERE campus=?', name, old.name);
              q.run('UPDATE patrol_tasks SET campus=? WHERE campus=?', name, old.name);
              q.run('UPDATE patrol_logs SET campus=? WHERE campus=?', name, old.name);
              q.run('UPDATE issues SET campus=? WHERE campus=?', name, old.name);
              q.run('UPDATE att_reports SET campus=? WHERE campus=?', name, old.name);
              for (const p of q.all('SELECT id, scope FROM positions')) {
                try {
                  const scObj = JSON.parse(p.scope || '{}');
                  if (scObj && Array.isArray(scObj.campuses) && scObj.campuses.includes(old.name)) {
                    scObj.campuses = [...new Set(scObj.campuses.map(x => x === old.name ? name : x))];
                    q.run('UPDATE positions SET scope=? WHERE id=?', JSON.stringify(scObj), p.id);
                  }
                } catch {}
              }
            } catch (e) {
              if (/UNIQUE/i.test(String(e.message))) {
                throw new ApiError(409, '目标校区名下已存在同名宿舍、楼层、物资、教材或办公物资，请先清理冲突后再改名');
              }
              throw e;
            }
          }
          savedId = old.id;
        } else {
          if (!isAllScope) {
            throw new ApiError(403, '仅全校数据范围账号可新建校区');
          }
          try {
            const r = q.run(
              'INSERT INTO campuses(name,note,sort_order,created_at,created_by) VALUES(?,?,?,?,?)',
              name, note, sortOrder, t, c.user.username
            );
            savedId = Number(r.lastInsertRowid);
          } catch (e) {
            if (/UNIQUE/i.test(String(e.message))) throw new ApiError(409, '校区名称已存在');
            throw e;
          }
        }
      });
      c.emit('settings,students,dorms,supplies,books,office,watercards,repairs,patrols,issues,att_reports');
      return { ok: true, id: savedId };
    }},

    { m: 'POST', p: '/api/campuses/delete', perm: 'student.edit', audit: '校区删除', h: (c) => {
      if (c.user._scope && c.user._scope.type !== 'all') {
        throw new ApiError(403, '仅全校数据范围账号可修改或删除校区');
      }
      const cid = intId(c.body.id);
      const old = cid ? q.one('SELECT * FROM campuses WHERE id=?', cid) : null;
      if (!old) throw new ApiError(404, '找不到该校区');
      const usedStu = q.one('SELECT COUNT(*) AS n FROM students WHERE campus=?', old.name).n;
      const usedDorm = q.one('SELECT COUNT(*) AS n FROM dorms WHERE campus=?', old.name).n;
      const usedRoom = q.one('SELECT COUNT(*) AS n FROM classrooms WHERE campus=?', old.name).n;
      const usedSup = q.one('SELECT COUNT(*) AS n FROM supplies_catalog WHERE campus=?', old.name).n;
      const usedBook = q.one('SELECT COUNT(*) AS n FROM books_catalog WHERE campus=?', old.name).n;
      const usedOffice = q.one('SELECT COUNT(*) AS n FROM office_supplies WHERE campus=?', old.name).n;
      const usedWater = q.one('SELECT COUNT(*) AS n FROM water_cards WHERE campus=?', old.name).n;
      const usedRepairs = q.one('SELECT COUNT(*) AS n FROM repairs WHERE campus=?', old.name).n;
      const usedPatrols = q.one('SELECT COUNT(*) AS n FROM patrol_tasks WHERE campus=?', old.name).n;
      const usedPatrolLogs = q.one('SELECT COUNT(*) AS n FROM patrol_logs WHERE campus=?', old.name).n;
      const usedIssues = q.one('SELECT COUNT(*) AS n FROM issues WHERE campus=?', old.name).n;
      const usedAttReps = q.one('SELECT COUNT(*) AS n FROM att_reports WHERE campus=?', old.name).n;
      const totalUsed = usedStu + usedDorm + usedRoom + usedSup + usedBook + usedOffice + usedWater + usedRepairs + usedPatrols + usedPatrolLogs + usedIssues + usedAttReps;
      if (totalUsed > 0 && !c.body.force_clear) {
        const parts = [];
        if (usedStu) parts.push(`${usedStu} 名学生`);
        if (usedDorm) parts.push(`${usedDorm} 间宿舍`);
        if (usedRoom) parts.push(`${usedRoom} 间教室`);
        if (usedSup) parts.push(`${usedSup} 项物资`);
        if (usedBook) parts.push(`${usedBook} 本教材`);
        if (usedOffice) parts.push(`${usedOffice} 项办公物资`);
        if (usedWater) parts.push(`${usedWater} 张水卡`);
        if (usedRepairs) parts.push(`${usedRepairs} 条维修单`);
        if (usedPatrols) parts.push(`${usedPatrols} 条巡查任务`);
        if (usedPatrolLogs) parts.push(`${usedPatrolLogs} 条巡查记录`);
        if (usedIssues) parts.push(`${usedIssues} 条问题记录`);
        if (usedAttReps) parts.push(`${usedAttReps} 条考勤上报`);
        throw new ApiError(400, `该校区下仍有 ${parts.join('、')}，请先转移/清理或确认清空校区归属后再删除`);
      }
      D.tx(() => {
        try {
          if (usedStu > 0) q.run("UPDATE students SET campus='' WHERE campus=?", old.name);
          if (usedDorm > 0) q.run("UPDATE dorms SET campus='' WHERE campus=?", old.name);
          q.run("INSERT OR IGNORE INTO dorm_floors(campus,building,floor,sex) SELECT '',building,floor,sex FROM dorm_floors WHERE campus=?", old.name);
          q.run('DELETE FROM dorm_floors WHERE campus=?', old.name);
          q.run("UPDATE classrooms SET campus='' WHERE campus=?", old.name);
          if (usedSup > 0) q.run("UPDATE supplies_catalog SET campus='' WHERE campus=?", old.name);
          if (usedBook > 0) q.run("UPDATE books_catalog SET campus='' WHERE campus=?", old.name);
          q.run("UPDATE inventory_log SET campus='' WHERE campus=?", old.name);
          if (usedOffice > 0) q.run("UPDATE office_supplies SET campus='' WHERE campus=?", old.name);
          q.run("UPDATE office_loans SET campus='' WHERE campus=?", old.name);
          q.run("UPDATE office_logs SET campus='' WHERE campus=?", old.name);
          if (usedWater > 0) q.run("UPDATE water_cards SET campus='' WHERE campus=?", old.name);
          q.run("UPDATE water_card_logs SET campus='' WHERE campus=?", old.name);
          q.run("UPDATE media_files SET campus='' WHERE campus=?", old.name);
          q.run("UPDATE repairs SET campus='' WHERE campus=?", old.name);
          q.run("UPDATE patrol_tasks SET campus='' WHERE campus=?", old.name);
          q.run("UPDATE patrol_logs SET campus='' WHERE campus=?", old.name);
          q.run("UPDATE issues SET campus='' WHERE campus=?", old.name);
          q.run("UPDATE att_reports SET campus='' WHERE campus=?", old.name);
        } catch (e) {
          if (/UNIQUE/i.test(String(e.message))) {
            throw new ApiError(409, '清空校区归属时与未分校区的同名宿舍/物资/教材/办公物资冲突，请先手动处理');
          }
          throw e;
        }
        q.run('DELETE FROM campuses WHERE id=?', old.id);
      });
      c.emit('settings,students,dorms,supplies,books,office,watercards,repairs,patrols,issues,att_reports');
      return {
        ok: true, cleared: usedStu, cleared_dorms: usedDorm, cleared_supplies: usedSup, cleared_books: usedBook,
        cleared_office: usedOffice, cleared_watercards: usedWater,
        cleared_repairs: usedRepairs, cleared_patrols: usedPatrols, cleared_issues: usedIssues, cleared_att_reports: usedAttReps,
      };
    }},

    // ---- 收费方案模板 ----
    { m: 'GET', p: '/api/fee-presets', perm: ['fee.record', 'fee.edit', 'student.view'], h: (c) => {
      const classCampusMap = new Map(
        q.all("SELECT cl.name, COALESCE(cp.name, '') AS campus_name FROM classes cl LEFT JOIN campuses cp ON cp.id=cl.campus_id")
          .map(r => [r.name, r.campus_name || ''])
      );
      const rows = q.all(
        `SELECT fp.*, COALESCE(NULLIF(u.name,''), fp.updated_by, '') AS updated_by_name
         FROM fee_presets fp LEFT JOIN users u ON u.username=fp.updated_by
         ORDER BY fp.is_default DESC, fp.sort_order ASC, fp.id ASC`
      ).filter(r => {
        if (!r.class_name) return true;
        return inScope(c.user, r.class_name, classCampusMap.get(r.class_name) || '');
      });
      return { presets: rows.map(parsePresetRow) };
    }},

    { m: 'POST', p: '/api/fee-presets/save', perm: 'fee.edit', audit: '收费方案保存', h: (c) => {
      const name = String(c.body.name || '').trim();
      if (!name || name.length > 40) throw new ApiError(400, '方案名称必填（1-40 字）');
      const className = String(c.body.class_name || '').trim().slice(0, 40);
      const clsCampus = (cls) => {
        if (!cls) return '';
        const r = q.one("SELECT COALESCE(cp.name, '') AS campus_name FROM classes cl LEFT JOIN campuses cp ON cp.id=cl.campus_id WHERE cl.name=?", cls);
        return r ? (r.campus_name || '') : '';
      };
      if (className && !inScope(c.user, className, clsCampus(className))) {
        throw new ApiError(403, `班级「${className}」不在你的数据范围内`);
      }
      if (!className && c.user._scope && c.user._scope.type !== 'all') {
        throw new ApiError(403, '受限数据范围账号不能创建或修改全校通用收费方案');
      }
      const rawItems = c.body.items && typeof c.body.items === 'object' ? c.body.items : {};
      const items = {};
      for (const it of FEE_ITEMS) items[it] = parseMoney(rawItems[it], it);
      const isDefault = c.body.is_default ? 1 : 0;
      const sortOrder = Math.max(-999, Math.min(999, Math.trunc(Number(c.body.sort_order)) || 0));
      const t = now();
      let savedId = null;

      D.tx(() => {
        if (isDefault) q.run('UPDATE fee_presets SET is_default=0 WHERE is_default=1');
        if (c.body.id !== undefined && c.body.id !== null && c.body.id !== '') {
          const pid = intId(c.body.id);
          const old = pid ? q.one('SELECT id, class_name FROM fee_presets WHERE id=?', pid) : null;
          if (!old) throw new ApiError(404, '找不到该收费方案');
          if (old.class_name && !inScope(c.user, old.class_name, clsCampus(old.class_name))) {
            throw new ApiError(403, '该收费方案不在你的数据范围内');
          }
          if (!old.class_name && c.user._scope && c.user._scope.type !== 'all') {
            throw new ApiError(403, '受限数据范围账号不能修改全校通用收费方案');
          }
          try {
            q.run(
              'UPDATE fee_presets SET name=?, class_name=?, items_json=?, sort_order=?, is_default=?, updated_at=?, updated_by=? WHERE id=?',
              name, className, JSON.stringify(items), sortOrder, isDefault, t, c.user.username, old.id
            );
          } catch (e) {
            if (/UNIQUE/i.test(String(e.message))) throw new ApiError(409, '方案名称已存在');
            throw e;
          }
          savedId = old.id;
        } else {
          try {
            const r = q.run(
              'INSERT INTO fee_presets(name,class_name,items_json,sort_order,is_default,updated_at,updated_by) VALUES(?,?,?,?,?,?,?)',
              name, className, JSON.stringify(items), sortOrder, isDefault, t, c.user.username
            );
            savedId = Number(r.lastInsertRowid);
          } catch (e) {
            if (/UNIQUE/i.test(String(e.message))) throw new ApiError(409, '方案名称已存在');
            throw e;
          }
        }
      });
      c.emit('settings');
      return { ok: true, id: savedId };
    }},

    { m: 'POST', p: '/api/fee-presets/delete', perm: 'fee.edit', audit: '收费方案删除', h: (c) => {
      const pid = intId(c.body.id);
      const old = pid ? q.one('SELECT id, class_name FROM fee_presets WHERE id=?', pid) : null;
      if (!old) throw new ApiError(404, '找不到该收费方案');
      if (old.class_name) {
        const cr = q.one("SELECT COALESCE(cp.name, '') AS campus_name FROM classes cl LEFT JOIN campuses cp ON cp.id=cl.campus_id WHERE cl.name=?", old.class_name);
        if (!inScope(c.user, old.class_name, cr ? (cr.campus_name || '') : '')) {
          throw new ApiError(403, '该收费方案不在你的数据范围内');
        }
      } else if (c.user._scope && c.user._scope.type !== 'all') {
        throw new ApiError(403, '受限数据范围账号不能删除全校通用收费方案');
      }
      q.run('DELETE FROM fee_presets WHERE id=?', old.id);
      c.emit('settings');
      return { ok: true };
    }},

    // ---- 系统设置与备份管理 ----
    { m: 'GET', p: '/api/settings', auth: true, h: (c) => {
      const rawSettings = getSettings(q);
      const canSms = c.user._system || c.user.perms.includes('sms.send');
      const settings = {};
      for (const [k, v] of Object.entries(rawSettings)) {
        if (!canSms && k.startsWith('sms_')) continue;
        settings[k] = v;
      }
      if (!c.user._system) return { settings };
      const dbFile = path.join(D.dataDir, 'lenen.db');
      let dbBytes = 0;
      for (const f of [dbFile, dbFile + '-wal', dbFile + '-shm']) {
        try { dbBytes += fs.statSync(f).size; } catch {}
      }
      const backups = listBackups(D.dataDir);
      const backupBytes = backups.reduce((a, b) => a + b.size, 0);
      const adminRow = q.one("SELECT must_change FROM users WHERE username='admin'");
      const evStats = D.events.stats();
      const counts = {
        students: q.one('SELECT COUNT(*) AS n FROM students').n,
        dorms: q.one('SELECT COUNT(*) AS n FROM dorms').n,
        users: q.one('SELECT COUNT(*) AS n FROM users').n,
        audit: q.one('SELECT COUNT(*) AS n FROM audit').n,
      };
      return {
        settings,
        system: {
          version: D.version,
          node: process.version,
          uptime: Math.round(process.uptime()),
          dbBytes,
          backupCount: backups.length,
          backupBytes,
          backups: backups.slice(0, 60),
          https: !!c.secure,
          sseClients: evStats.clients,
          sseUsers: evStats.users,
          adminDefaultPending: !!(adminRow && adminRow.must_change),
          counts,
        },
      };
    }},

    { m: 'POST', p: '/api/settings/save', auth: true, audit: '系统设置保存', h: (c) => {
      if (!c.user._system) throw new ApiError(403, '仅校长系统账号可修改系统设置');
      const updates = [];
      for (const k of Object.keys(SETTING_DEFAULTS)) {
        if (!Object.prototype.hasOwnProperty.call(c.body, k)) continue;
        let v = String(c.body[k] ?? '').trim();
        if (k === 'org_name' || k === 'camp_name') {
          if (v.length > 40) throw new ApiError(400, '名称长度不能超过 40 字');
          if (!v) v = SETTING_DEFAULTS[k];
        } else if (k === 'late_time') {
          if (v && !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) throw new ApiError(400, '迟到线格式需为 HH:MM（如 08:30）');
        } else if (k === 'print_paper') {
          if (v !== 'a4' && v !== 'thermal') throw new ApiError(400, '打印纸型仅支持 a4 或 thermal');
        } else if (k === 'print_footer') {
          v = v.slice(0, 120);
        } else if (k === 'backup_keep') {
          const n = Math.trunc(Number(v));
          if (!Number.isInteger(n) || n < 5 || n > 90) throw new ApiError(400, '备份保留份数需在 5-90 之间');
          v = String(n);
        } else if (k === 'checkin_auto_next' || k === 'strict_stock' || k === 'fee_gate_strict') {
          v = (c.body[k] === true || v === '1' || v === 'true') ? '1' : '0';
        } else if (k === 'key_lost_fee') {
          const n = Number(v);
          if (!Number.isFinite(n) || n < 0 || n > 1000) throw new ApiError(400, '钥匙/锁丢失默认扣款需在 0-1000 元之间');
          v = String(Math.round(n * 100) / 100);
        }
        updates.push([k, v]);
      }
      const t = now();
      D.tx(() => {
        for (const [k, v] of updates) {
          q.run(
            `INSERT INTO settings(key,value,updated_at,updated_by) VALUES(?,?,?,?)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at, updated_by=excluded.updated_by`,
            k, v, t, c.user.username
          );
        }
      });
      invalidateSettingsCache();
      c.emit('settings');
      return { ok: true, settings: getSettings(q) };
    }},

    { m: 'POST', p: '/api/backups/create', auth: true, audit: '手动备份', h: (c) => {
      if (!c.user._system) throw new ApiError(403, '仅校长系统账号可执行备份');
      const dir = path.join(D.dataDir, 'backups');
      fs.mkdirSync(dir, { recursive: true });
      const name = `lenen-${shStamp()}.db`;
      const target = path.join(dir, name);
      D.backupTo(target);
      const keep = D.getBackupKeep();
      const files = fs.readdirSync(dir).filter(f => /^lenen-[\d-]+\.db$/.test(f)).sort();
      while (files.length > keep) {
        try { fs.unlinkSync(path.join(dir, files.shift())); } catch {}
      }
      const size = fs.statSync(target).size;
      return { ok: true, name, size };
    }},

    { m: 'GET', p: '/api/backups/download', auth: true, h: (c) => {
      if (!c.user._system) throw new ApiError(403, '仅校长系统账号可下载备份');
      const name = String(c.query.name || '').trim();
      if (!/^lenen-[\d-]+\.db$/.test(name)) throw new ApiError(400, '备份文件名不合法');
      const dir = path.resolve(D.dataDir, 'backups');
      const full = path.resolve(dir, name);
      if (path.dirname(full) !== dir || !fs.existsSync(full)) throw new ApiError(404, '找不到该备份文件');
      const st = fs.statSync(full);
      audit(c.user.username, '下载备份', name, `${st.size} bytes`);
      c.res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
        'Content-Length': st.size,
        'Cache-Control': 'no-store',
      });
      const stream = fs.createReadStream(full);
      stream.on('error', () => { try { c.res.destroy(); } catch {} });
      stream.pipe(c.res);
      return { __done: true };
    }},
  ];
};
