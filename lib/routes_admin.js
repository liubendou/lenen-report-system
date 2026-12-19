'use strict';
// 路由组三：成绩 / 离校 / 报表 / 审计
const {
  ApiError,
  now,
  today,
  fmtDT,
  isValidDateStr,
  parseMoney,
  intId,
  inScope,
  scopeSql,
  getStudentScoped,
} = require('./util');
const { toCsv } = require('./xlsxmini');
const { FEE_ITEMS, maskIdcard, publicStudent } = require('./perm');

module.exports = (D) => {
  const { q, audit } = D;
  const getStudent = (c, id) => getStudentScoped(q, c, id);

  const csvOut = (c, rows, name, needPerm) => {
    if (needPerm && !c.user.perms.includes(needPerm)) {
      throw new ApiError(403, `导出需要「${needPerm}」权限`);
    }
    c.rawOut(200, toCsv(rows), 'text/csv; charset=utf-8', name);
    return { __done: true };
  };

  return [
    // ---- 成绩 ----
    { m: 'POST', p: '/api/scores/import', perm: 'score.import', audit: '导入成绩', h: (c) => {
      const exam = String(c.body.exam || '').trim();
      const subject = String(c.body.subject || '').trim();
      if (!exam || !subject) throw new ApiError(400, '考试名和科目必填');
      const rows = D.parseSpreadsheet(c.body.filename, c.body.b64);
      if (rows.length < 2) throw new ApiError(400, '文件没有数据行');
      const header = rows[0].map(x => String(x).trim());
      let iId = header.findIndex(h => ['身份证号', '身份证', '证件号'].includes(h));
      let iVal = header.findIndex(h => ['成绩', '分数', c.body.value_col].includes(h));
      if (c.body.idcard_col !== undefined && c.body.idcard_col !== '' && Number.isInteger(Number(c.body.idcard_col))) {
        iId = Number(c.body.idcard_col);
      }
      if (c.body.value_col !== undefined && c.body.value_col !== '' && Number.isInteger(Number(c.body.value_col))) {
        iVal = Number(c.body.value_col);
      }
      if (iId < 0 || iVal < 0) {
        throw new ApiError(400, `没找到身份证号列或成绩列（表头：${header.join(' | ')}）——可在高级选项里填列号`);
      }
      let okN = 0;
      const errors = [];
      const t = now();
      D.tx(() => {
        for (let r = 1; r < rows.length; r++) {
          const rowNo = r + 1;
          const idRaw = String(rows[r][iId] ?? '').trim().toUpperCase();
          const vRaw = String(rows[r][iVal] ?? '').trim();
          if (!idRaw && !vRaw) continue;
          if (!/^\d{17}[\dX]$/.test(idRaw)) { errors.push({ row: rowNo, msg: '身份证号格式不对' }); continue; }
          const s = q.one('SELECT * FROM students WHERE idcard=?', idRaw);
          if (!s) { errors.push({ row: rowNo, msg: '系统里没有该身份证号' }); continue; }
          if (!inScope(c.user, s.class_name)) { errors.push({ row: rowNo, msg: '该学生不在你的数据范围' }); continue; }
          const v = Number(vRaw);
          if (vRaw === '' || !Number.isFinite(v) || v < 0 || v > 1000) {
            errors.push({ row: rowNo, msg: `成绩「${vRaw}」不是有效数字` });
            continue;
          }
          const old = q.one('SELECT value FROM scores WHERE student_id=? AND exam=? AND subject=?', s.id, exam, subject);
          q.run(
            `INSERT INTO scores(student_id,exam,subject,value,at,by) VALUES(?,?,?,?,?,?)
             ON CONFLICT(student_id,exam,subject) DO UPDATE SET value=excluded.value, at=excluded.at, by=excluded.by`,
            s.id, exam, subject, v, t, c.user.username
          );
          if (old && old.value !== v) audit(c.user.username, '成绩覆盖', maskIdcard(s.idcard), `${exam}/${subject} ${old.value}→${v}`);
          okN += 1;
        }
      });
      return { ok: okN, errors, total: rows.length - 1, exam, subject };
    }},

    { m: 'GET', p: '/api/scores/list', perm: 'score.view', h: (c) => {
      const exams = q.all('SELECT DISTINCT exam FROM scores ORDER BY exam').map(e => e.exam);
      const exam = c.query.exam || exams[0] || '';
      const sc = scopeSql(c.user, 's.class_name');
      const rows = exam
        ? q.all(
            `SELECT sc.*, COALESCE(NULLIF(u.name,''), sc.by, '') AS by_name, s.name, s.class_name
             FROM scores sc
             JOIN students s ON s.id=sc.student_id
             LEFT JOIN users u ON u.username=sc.by
             WHERE sc.exam=? ${sc.clause ? 'AND ' + sc.clause : ''}
             ORDER BY s.class_name, s.name`,
            exam, ...sc.args
          )
        : [];
      return { exams, exam, rows };
    }},

    { m: 'POST', p: '/api/score/edit', perm: 'score.edit', h: (c) => {
      const s = getStudent(c, c.body.student_id);
      const exam = String(c.body.exam || '').trim();
      const subject = String(c.body.subject || '').trim();
      if (!exam || !subject) throw new ApiError(400, '考试名和科目必填');
      if (c.body.value === '' || c.body.value === null || c.body.value === undefined) throw new ApiError(400, '成绩必填');
      const v = Number(c.body.value);
      if (!Number.isFinite(v) || v < 0 || v > 1000) throw new ApiError(400, '成绩需为 0-1000 的数字');
      const old = q.one('SELECT value FROM scores WHERE student_id=? AND exam=? AND subject=?', s.id, exam, subject);
      q.run(
        `INSERT INTO scores(student_id,exam,subject,value,at,by) VALUES(?,?,?,?,?,?)
         ON CONFLICT(student_id,exam,subject) DO UPDATE SET value=excluded.value, at=excluded.at, by=excluded.by`,
        s.id, exam, subject, v, now(), c.user.username
      );
      audit(c.user.username, '修改成绩', maskIdcard(s.idcard), `${exam}/${subject} ${old ? old.value + '→' : ''}${v}`);
      return { ok: true };
    }},

    // ---- 离校 ----
    { m: 'GET', p: '/api/depart/list', perm: 'depart.process', h: (c) => {
      const sc = scopeSql(c.user, 's.class_name');
      const rows = q.all(
        `SELECT s.id, s.name, s.idcard, s.sex, s.phone, s.class_name, s.status,
                CASE WHEN d.id IS NOT NULL THEN (d.building || ' ' || d.room) ELSE '' END AS dorm_label,
                COALESCE(dp.clean_ok, 0) AS clean_ok,
                COALESCE(dp.refund, 0) AS refund,
                COALESCE(dp.refund_note, '') AS refund_note,
                COALESCE(dp.done, 0) AS done,
                COALESCE(dp.at, '') AS depart_at,
                COALESCE(NULLIF(u.name,''), dp.by, '') AS by_name,
                COALESCE(depfee.amount, 0) AS deposit_amount,
                COALESCE(depfee.paid, 0) AS deposit_paid,
                (SELECT COUNT(*) FROM supply_state ss
                 JOIN supplies_catalog sc2 ON sc2.id=ss.item_id
                 WHERE ss.student_id=s.id AND ss.status='已领') AS unreturned
         FROM students s
         LEFT JOIN departures dp ON dp.student_id=s.id
         LEFT JOIN users u ON u.username=dp.by
         LEFT JOIN dorm_assign da ON da.student_id=s.id AND da.active=1
         LEFT JOIN dorms d ON d.id=da.dorm_id
         LEFT JOIN fee_state depfee ON depfee.student_id=s.id AND depfee.item='押金'
         ${sc.clause ? 'WHERE ' + sc.clause : ''}
         ORDER BY CASE s.status
                    WHEN '离校办理中' THEN 0
                    WHEN '在训' THEN 1
                    WHEN '请假中' THEN 2
                    WHEN '已离校' THEN 3
                    ELSE 4 END, s.id DESC
         LIMIT 2000`,
        ...sc.args
      );
      const classes = [...new Set(rows.map(r => r.class_name).filter(Boolean))].sort();
      return { students: rows.map(publicStudent), classes };
    }},

    { m: 'POST', p: '/api/depart/start', perm: 'depart.process', audit: '离校开始', h: (c) => {
      const s = getStudent(c, c.body.student_id);
      if (!['在训', '请假中'].includes(s.status)) throw new ApiError(400, `当前状态「${s.status}」不能开始离校`);
      const t = now();
      D.tx(() => {
        q.run(`INSERT INTO departures(student_id,at,by) VALUES(?,?,?) ON CONFLICT(student_id) DO NOTHING`, s.id, t, c.user.username);
        q.run(`UPDATE leaves SET status='closed', closed_at=?, closed_by=? WHERE student_id=? AND status='open'`, t, c.user.username, s.id);
        q.run(`UPDATE students SET status='离校办理中' WHERE id=?`, s.id);
      });
      return { ok: true };
    }},

    { m: 'POST', p: '/api/depart/detail', perm: 'depart.process', h: (c) => {
      const s = getStudent(c, c.body.student_id);
      // 含已归档物资，确保已领取的旧物资仍能展示并办理收回
      const supplies = q.all(
        `SELECT ss.*, COALESCE(NULLIF(u.name,''), ss.by, '') AS by_name, sc.name, sc.archived
         FROM supply_state ss
         JOIN supplies_catalog sc ON sc.id=ss.item_id
         LEFT JOIN users u ON u.username=ss.by
         WHERE ss.student_id=?`,
        s.id
      );
      const catalog = q.all('SELECT * FROM supplies_catalog WHERE archived=0 ORDER BY id');
      const dep = q.one(
        `SELECT dp.*, COALESCE(NULLIF(u.name,''), dp.by, '') AS by_name
         FROM departures dp LEFT JOIN users u ON u.username=dp.by
         WHERE dp.student_id=?`,
        s.id
      ) || {
        student_id: s.id, supplies_ok: 0, clean_ok: 0, clean_note: '', refund: 0, refund_note: '', done: 0, by_name: '',
      };
      const deposit = q.one(`SELECT amount, paid FROM fee_state WHERE student_id=? AND item='押金'`, s.id);
      const dorm = q.one(
        `SELECT d.building, d.floor, d.room FROM dorm_assign da
         JOIN dorms d ON d.id=da.dorm_id WHERE da.student_id=? AND da.active=1`,
        s.id
      );
      return { student: publicStudent(s), supplies, catalog, departure: dep, deposit: deposit || null, dorm: dorm || null };
    }},

    { m: 'POST', p: '/api/depart/supply', perm: 'depart.process', audit: '物资收回', h: (c) => {
      const s = getStudent(c, c.body.student_id);
      if (s.status !== '离校办理中') throw new ApiError(400, `当前状态「${s.status}」不能办理物资收回`);
      const dep = q.one('SELECT done FROM departures WHERE student_id=?', s.id);
      if (!dep || dep.done) throw new ApiError(409, '离校已完成或尚未开始');
      const itemId = intId(c.body.item_id);
      // 允许收回已归档目录中的物资（防止软归档阻塞）
      const item = itemId ? q.one('SELECT * FROM supplies_catalog WHERE id=?', itemId) : null;
      if (!item) throw new ApiError(404, '找不到该物资');
      q.run(
        `INSERT INTO supply_state(student_id,item_id,status,note,at,by) VALUES(?,?,?,?,?,?)
         ON CONFLICT(student_id,item_id) DO UPDATE SET status='已还', note=excluded.note, at=excluded.at, by=excluded.by`,
        s.id, item.id, '已还', String(c.body.note || '离校收回').slice(0, 200), now(), c.user.username
      );
      return { ok: true };
    }},

    { m: 'POST', p: '/api/depart/clean', perm: 'depart.process', audit: '卫生检查', h: (c) => {
      const s = getStudent(c, c.body.student_id);
      if (s.status !== '离校办理中') throw new ApiError(400, `当前状态「${s.status}」不能登记卫生检查`);
      const dep = q.one('SELECT done FROM departures WHERE student_id=?', s.id);
      if (!dep || dep.done) throw new ApiError(409, '离校已完成或尚未开始');
      q.run(
        `INSERT INTO departures(student_id,clean_ok,clean_note,at,by) VALUES(?,?,?,?,?)
         ON CONFLICT(student_id) DO UPDATE SET clean_ok=excluded.clean_ok, clean_note=excluded.clean_note, at=excluded.at, by=excluded.by`,
        s.id, c.body.pass ? 1 : 0, String(c.body.note || '').slice(0, 200), now(), c.user.username
      );
      return { ok: true };
    }},

    { m: 'POST', p: '/api/depart/refund', perm: 'deposit.refund', audit: '退押金', h: (c) => {
      const s = getStudent(c, c.body.student_id);
      const refund = parseMoney(c.body.refund, '退款金额');
      const refundNote = String(c.body.refund_note || '').trim().slice(0, 200);
      const t = now();
      D.tx(() => {
        const dep = q.one('SELECT * FROM departures WHERE student_id=?', s.id);
        if (!dep) throw new ApiError(400, '还没开始离校办理');
        if (dep.done) throw new ApiError(409, '押金已退过，不能重复退');
        // 仅检查仍存在于目录（含软归档）且状态为「已领」的物资；「未领」「缺」不阻塞退押金
        const notReturned = q.one(
          `SELECT COUNT(*) AS n FROM supply_state ss
           JOIN supplies_catalog sc ON sc.id=ss.item_id
           WHERE ss.student_id=? AND ss.status='已领'`,
          s.id
        ).n;
        if (notReturned) throw new ApiError(400, `还有 ${notReturned} 项已领物资未收回，不能退押金`);
        if (!dep.clean_ok) throw new ApiError(400, '卫生检查未通过，不能退押金');
        const dep0 = q.one(`SELECT amount, paid FROM fee_state WHERE student_id=? AND item='押金'`, s.id);
        const cap = dep0 && dep0.paid === 1 ? Math.max(0, Number(dep0.amount) || 0) : 0;
        if (refund > cap) {
          throw new ApiError(400, cap > 0 ? `退款不能超过实缴押金（${cap} 元）` : '该生未缴押金，退款金额只能为 0');
        }
        q.run(
          'UPDATE departures SET supplies_ok=1, refund=?, refund_note=?, done=1, at=?, by=? WHERE student_id=?',
          refund, refundNote, t, c.user.username, s.id
        );
        const action = `退还（原缴 ${dep0 ? dep0.amount : 0}${refundNote ? '，备注：' + refundNote : ''}）`;
        q.run('INSERT INTO fee_log(student_id,item,action,amount,at,by) VALUES(?,?,?,?,?,?)', s.id, '押金', action, refund, t, c.user.username);
        const da = q.one('SELECT id FROM dorm_assign WHERE student_id=? AND active=1', s.id);
        if (da) q.run('UPDATE dorm_assign SET active=0 WHERE id=?', da.id);
        q.run(`UPDATE students SET status='已离校' WHERE id=?`, s.id);
      });
      return { ok: true };
    }},

    // ---- 报表 ----
    { m: 'GET', p: '/api/report/fees', perm: 'report.view', h: (c) => {
      const scJoin = scopeSql(c.user, 's.class_name');
      const scStu = scopeSql(c.user, 'class_name');
      const rows = q.all(
        `SELECT fs.item, COUNT(*) AS n, SUM(fs.paid) AS paid_n,
                SUM(CASE WHEN fs.paid=1 THEN fs.amount ELSE 0 END) AS paid_sum
         FROM fee_state fs JOIN students s ON s.id=fs.student_id
         ${scJoin.clause ? 'WHERE ' + scJoin.clause : ''}
         GROUP BY fs.item`,
        ...scJoin.args
      );
      const out = FEE_ITEMS.map(it => {
        const r = rows.find(x => x.item === it) || {};
        return { item: it, n: r.n || 0, paid_n: r.paid_n || 0, paid_sum: Math.round((r.paid_sum || 0) * 100) / 100 };
      });
      const byStatus = q.all(
        `SELECT status, COUNT(*) AS n FROM students ${scStu.clause ? 'WHERE ' + scStu.clause : ''} GROUP BY status`,
        ...scStu.args
      );
      if (c.query.format === 'csv') {
        return csvOut(c, [['项目', '登记人数', '已缴人数', '已缴金额'], ...out.map(r => [r.item, r.n, r.paid_n, r.paid_sum])], '缴费汇总.csv', 'report.export');
      }
      return { items: out, byStatus };
    }},

    { m: 'GET', p: '/api/report/checkin', perm: 'report.view', h: (c) => {
      const sc = scopeSql(c.user, 'class_name');
      const rows = q.all(
        `SELECT class_name, status, COUNT(*) AS n FROM students
         ${sc.clause ? 'WHERE ' + sc.clause : ''}
         GROUP BY class_name, status ORDER BY class_name`,
        ...sc.args
      );
      if (c.query.format === 'csv') {
        return csvOut(c, [['班级', '状态', '人数'], ...rows.map(r => [r.class_name, r.status, r.n])], '报到情况.csv', 'report.export');
      }
      return { rows };
    }},

    { m: 'GET', p: '/api/report/dorm', perm: 'report.view', h: (c) => {
      const usedMap = new Map(q.all('SELECT dorm_id, COUNT(*) AS n FROM dorm_assign WHERE active=1 GROUP BY dorm_id').map(x => [x.dorm_id, x.n]));
      const rows = q.all('SELECT * FROM dorms ORDER BY building, floor, room').map(d => ({ ...d, used: usedMap.get(d.id) || 0 }));
      if (c.query.format === 'csv') {
        return csvOut(c, [['楼栋', '楼层', '宿舍', '性别', '床位', '已住', '状态'],
          ...rows.map(r => [r.building, r.floor, r.room, r.sex, r.beds, r.used, r.bad ? '坏' : '好'])], '宿舍占用.csv', 'report.export');
      }
      return { rows };
    }},

    { m: 'GET', p: '/api/report/dorm-assign', perm: ['report.view', 'dorm.assign'], h: (c) => {
      const sc = scopeSql(c.user, 's.class_name');
      const rows = q.all(
        `SELECT da.student_id, da.dorm_id, da.at, da.by,
                COALESCE(NULLIF(u.name,''), da.by, '') AS by_name,
                s.name, s.sex, s.class_name, s.phone, s.status,
                d.building, d.floor, d.room
         FROM dorm_assign da
         JOIN students s ON s.id=da.student_id
         JOIN dorms d ON d.id=da.dorm_id
         LEFT JOIN users u ON u.username=da.by
         WHERE da.active=1 ${sc.clause ? 'AND ' + sc.clause : ''}
         ORDER BY d.building, d.floor, d.room, s.name`,
        ...sc.args
      );
      if (c.query.format === 'csv') {
        return csvOut(c, [
          ['姓名', '性别', '班级', '手机号', '状态', '楼栋', '楼层', '宿舍号', '分配时间', '经办人'],
          ...rows.map(r => [r.name, r.sex, r.class_name || '未分班', r.phone || '', r.status, r.building, r.floor, r.room, fmtDT(r.at), r.by_name || r.by || '']),
        ], '学生分宿名单.csv', 'report.export');
      }
      return { rows };
    }},

    { m: 'GET', p: '/api/report/attendance', perm: 'report.view', h: (c) => {
      const d = c.query.date ? String(c.query.date) : today();
      if (!isValidDateStr(d)) throw new ApiError(400, '日期格式不对（需 YYYY-MM-DD）');
      const isHist = d < today();
      const students = q.all(`SELECT id, name, sex, class_name, status FROM students WHERE status IN ('在训','请假中','报到中')`)
        .filter(s => inScope(c.user, s.class_name));
      const taps = new Set(q.all('SELECT student_id FROM attendance WHERE date=?', d).map(t => t.student_id));
      const leaveSql = isHist
        ? `SELECT student_id FROM leaves WHERE ? BETWEEN from_d AND to_d`
        : `SELECT student_id FROM leaves WHERE status='open' AND ? BETWEEN from_d AND to_d`;
      const leaves = new Set(q.all(leaveSql, d).map(l => l.student_id));
      const missing = students.filter(s => !taps.has(s.id) && !leaves.has(s.id));
      if (c.query.format === 'csv') {
        return csvOut(c, [['日期', d], ['姓名', '班级', '性别', '状态'], ...missing.map(s => [s.name, s.class_name, s.sex, s.status])], `缺勤名单_${d}.csv`, 'report.export');
      }
      return {
        date: d,
        total: students.length,
        present: students.filter(s => taps.has(s.id)).length,
        leave: students.filter(s => leaves.has(s.id)).length,
        missing,
      };
    }},

    { m: 'GET', p: '/api/report/scores', perm: 'report.view', h: (c) => {
      if (!c.user.perms.includes('score.view')) throw new ApiError(403, '查看成绩总表需要「score.view」权限');
      const exam = String(c.query.exam || '').trim();
      const sc = scopeSql(c.user, 's.class_name');
      const exams = q.all('SELECT DISTINCT exam FROM scores ORDER BY exam').map(e => e.exam);
      const cond = [];
      const args = [];
      if (exam) { cond.push('sc.exam=?'); args.push(exam); }
      if (sc.clause) { cond.push(sc.clause); args.push(...sc.args); }
      const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
      const rows = q.all(
        `SELECT sc.exam, sc.subject, s.class_name, s.name, sc.value
         FROM scores sc JOIN students s ON s.id=sc.student_id
         ${where} ORDER BY sc.exam, s.class_name, s.name`,
        ...args
      );
      if (c.query.format === 'csv') {
        return csvOut(c, [['考试', '科目', '班级', '姓名', '分数'], ...rows.map(r => [r.exam, r.subject, r.class_name, r.name, r.value])], '成绩总表.csv', 'report.export');
      }
      return { rows, exams };
    }},

    // ---- 审计 ----
    { m: 'GET', p: '/api/audit', perm: 'audit.view', h: (c) => {
      const limit = Math.max(1, Math.min(2000, Math.trunc(Number(c.query.limit)) || 300));
      const rows = q.all(
        `SELECT a.*, COALESCE(NULLIF(u.name,''), '') AS user_name
         FROM audit a LEFT JOIN users u ON u.username=a.user
         ORDER BY a.id DESC LIMIT ?`,
        limit
      );
      if (c.query.format === 'csv') {
        const who = (r) => (r.user_name && r.user_name !== r.user ? `${r.user_name}(${r.user})` : r.user);
        return csvOut(c, [['时间（北京时间）', '操作人', '动作', '对象', '明细'], ...rows.map(r => [fmtDT(r.at), who(r), r.action, r.target, r.detail])], '审计日志.csv', 'report.export');
      }
      return { rows };
    }},
  ];
};
