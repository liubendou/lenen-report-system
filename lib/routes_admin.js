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
  dormScopeSql,
  normalizeBedNames,
  getStudentScoped,
  multiWordCond,
  shDayRangeUtc,
  isLowStock,
  adjustStock,
} = require('./util');
const { toCsv } = require('./xlsxmini');
const { FEE_ITEMS, maskIdcard, publicStudent } = require('./perm');

module.exports = (D) => {
  const { q, audit } = D;
  const getStudent = (c, id) => getStudentScoped(q, c, id);

  const exportOut = (c, rows, baseName, sheetName, needPerm) => {
    const cleanBase = String(baseName).replace(/\.(csv|xlsx)$/i, '');
    return D.sendTable(c, rows, cleanBase, sheetName || '报表', needPerm);
  };
  const isExport = (c) => c.query.format === 'csv' || c.query.format === 'xlsx';

  return [
    // ---- 成绩 ----
    { m: 'POST', p: '/api/scores/import/preview', perm: 'score.import', h: (c) => {
      const rows = D.parseSpreadsheet(c.body.filename, c.body.b64);
      if (!rows.length) throw new ApiError(400, '文件是空的');
      const headers = rows[0].map(x => String(x ?? '').trim());
      const autoIdCol = headers.findIndex(h => ['身份证号', '身份证', '证件号', '身份证号码'].includes(h));
      const autoValCol = headers.findIndex(h => ['成绩', '分数', '总分'].includes(h));
      return {
        headers,
        sampleRows: rows.slice(1, 11).map(r => headers.map((_, i) => String((r && r[i]) ?? ''))),
        totalRows: Math.max(0, rows.length - 1),
        autoIdCol,
        autoValCol,
      };
    }},

    { m: 'POST', p: '/api/scores/import', perm: 'score.import', audit: '导入成绩', h: (c) => {
      const exam = String(c.body.exam || '').trim().slice(0, 60);
      const wideSubs = Array.isArray(c.body.subjects)
        ? c.body.subjects
            .map(x => ({ col: Number(x && x.col), subject: String((x && x.subject) || '').trim().slice(0, 40) }))
            .filter(x => Number.isInteger(x.col) && x.col >= 0 && x.col < 500 && x.subject)
        : [];
      const singleSub = String(c.body.subject || '').trim().slice(0, 40);
      if (!exam || (!singleSub && !wideSubs.length)) throw new ApiError(400, '考试名和科目必填');
      const rows = D.parseSpreadsheet(c.body.filename, c.body.b64);
      if (rows.length < 2) throw new ApiError(400, '文件没有数据行');
      const header = rows[0].map(x => String(x).trim());
      let iId = header.findIndex(h => ['身份证号', '身份证', '证件号', '身份证号码'].includes(h));
      if (c.body.idcard_col !== undefined && c.body.idcard_col !== '' && Number.isInteger(Number(c.body.idcard_col))) {
        iId = Number(c.body.idcard_col);
      }
      let targets = wideSubs;
      if (!targets.length) {
        let iVal = header.findIndex(h => ['成绩', '分数', c.body.value_col].includes(h));
        if (c.body.value_col !== undefined && c.body.value_col !== '' && Number.isInteger(Number(c.body.value_col))) {
          iVal = Number(c.body.value_col);
        }
        if (iVal < 0) throw new ApiError(400, `没找到成绩列（表头：${header.join(' | ')}）`);
        targets = [{ col: iVal, subject: singleSub }];
      }
      if (iId < 0) throw new ApiError(400, `没找到身份证号列（表头：${header.join(' | ')}）`);
      const dryRun = !!c.body.dry_run;
      let okN = 0;
      let overwriteN = 0;
      const errors = [];
      const errorRows = [];
      const t = now();
      const pushErr = (rowNo, msg, rawRow) => {
        errors.push({ row: rowNo, msg });
        if (errorRows.length < 2000) errorRows.push([rowNo, msg, ...(Array.isArray(rawRow) ? rawRow.slice(0, 20) : [])]);
      };
      const exec = () => {
        for (let r = 1; r < rows.length; r++) {
          const rowNo = r + 1;
          const rawRow = rows[r] || [];
          const idRaw = String(rawRow[iId] ?? '').trim().toUpperCase();
          const anyVal = targets.some(tg => String(rawRow[tg.col] ?? '').trim() !== '');
          if (!idRaw && !anyVal) continue;
          if (!/^\d{17}[\dX]$/.test(idRaw)) { pushErr(rowNo, '身份证号格式不对', rawRow); continue; }
          const s = q.one('SELECT * FROM students WHERE idcard=?', idRaw);
          if (!s) { pushErr(rowNo, '系统里没有该身份证号', rawRow); continue; }
          if (!inScope(c.user, s.class_name)) { pushErr(rowNo, '该学生不在你的数据范围', rawRow); continue; }
          for (const tg of targets) {
            const vRaw = String(rawRow[tg.col] ?? '').trim();
            if (vRaw === '' && targets.length > 1) continue;
            const v = Number(vRaw);
            if (vRaw === '' || !Number.isFinite(v) || v < 0 || v > 1000) {
              pushErr(rowNo, `${tg.subject}成绩「${vRaw}」不是有效数字`, rawRow);
              continue;
            }
            const old = q.one('SELECT value FROM scores WHERE student_id=? AND exam=? AND subject=?', s.id, exam, tg.subject);
            if (old && old.value !== v) {
              overwriteN += 1;
              if (!dryRun) audit(c.user.username, '成绩覆盖', maskIdcard(s.idcard), `${exam}/${tg.subject} ${old.value}→${v}`);
            }
            if (!dryRun) {
              q.run(
                `INSERT INTO scores(student_id,exam,subject,value,at,by) VALUES(?,?,?,?,?,?)
                 ON CONFLICT(student_id,exam,subject) DO UPDATE SET value=excluded.value, at=excluded.at, by=excluded.by`,
                s.id, exam, tg.subject, v, t, c.user.username
              );
            }
            okN += 1;
          }
        }
      };
      if (dryRun) exec();
      else D.tx(exec);
      if (!dryRun && okN > 0) c.emit('scores');
      return {
        dry_run: dryRun, ok: okN, overwrites: overwriteN, errors,
        errorHeaders: ['原行号', '错误原因', ...header.slice(0, 20)], errorRows,
        total: rows.length - 1, exam, subject: singleSub || targets.map(x => x.subject).join('、'),
      };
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
      const bySub = new Map();
      for (const r of rows) {
        const v = Number(r.value);
        if (!Number.isFinite(v)) continue;
        let st = bySub.get(r.subject);
        if (!st) { st = { subject: r.subject, count: 0, sum: 0, max: v, min: v }; bySub.set(r.subject, st); }
        st.count += 1; st.sum += v; if (v > st.max) st.max = v; if (v < st.min) st.min = v;
      }
      const stats = [...bySub.values()].map(s => ({
        subject: s.subject, count: s.count,
        avg: Math.round((s.sum / s.count) * 100) / 100,
        max: s.max, min: s.min,
      }));
      return { exams, exam, rows, subjects: stats.map(s => s.subject), stats };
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
      c.emit('scores');
      return { ok: true };
    }},

    // ---- 离校 ----
    { m: 'GET', p: '/api/depart/list', perm: 'depart.process', h: (c) => {
      const sc = scopeSql(c.user, 's.class_name');
      const maxRows = 2000;
      const rowsRaw = q.all(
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
         LIMIT ?`,
        ...sc.args, maxRows + 1
      );
      const truncated = rowsRaw.length > maxRows;
      const rows = truncated ? rowsRaw.slice(0, maxRows) : rowsRaw;
      const classes = [...new Set(rows.map(r => r.class_name).filter(Boolean))].sort();
      return { students: rows.map(publicStudent), classes, truncated, limit: maxRows };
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
      c.emit('depart,students,leaves');
      return { ok: true };
    }},

    { m: 'POST', p: '/api/depart/batch-start', perm: 'depart.process', audit: '批量离校开始', h: (c) => {
      const sids = Array.isArray(c.body.student_ids) ? [...new Set(c.body.student_ids.map(intId).filter(Boolean))] : [];
      if (!sids.length || sids.length > 500) throw new ApiError(400, '请选择 1-500 名学生');
      const t = now();
      let started = 0, skipped = 0;
      D.tx(() => {
        for (const sid of sids) {
          const s = getStudent(c, sid);
          if (!['在训', '请假中'].includes(s.status)) { skipped += 1; continue; }
          q.run('INSERT INTO departures(student_id,at,by) VALUES(?,?,?) ON CONFLICT(student_id) DO NOTHING', s.id, t, c.user.username);
          q.run("UPDATE leaves SET status='closed', closed_at=?, closed_by=? WHERE student_id=? AND status='open'", t, c.user.username, s.id);
          q.run("UPDATE students SET status='离校办理中' WHERE id=?", s.id);
          started += 1;
        }
      });
      if (started > 0) c.emit('depart,students,leaves');
      return { ok: true, started, skipped };
    }},

    { m: 'POST', p: '/api/depart/cancel', perm: 'depart.process', h: (c) => {
      const s = getStudent(c, c.body.student_id);
      if (s.status !== '离校办理中') throw new ApiError(400, `仅「离校办理中」状态可撤销（当前：${s.status}）`);
      D.tx(() => {
        const dep = q.one('SELECT done FROM departures WHERE student_id=?', s.id);
        if (dep && dep.done) throw new ApiError(409, '该生已完成离校并退押金，不能撤销');
        q.run('DELETE FROM departures WHERE student_id=?', s.id);
        q.run("UPDATE students SET status='在训' WHERE id=?", s.id);
        audit(c.user.username, '撤销离校', maskIdcard(s.idcard), s.name);
      });
      c.emit('depart,students');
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
      const dormRaw = q.one(
        `SELECT da.dorm_id, da.bed_no, d.building, d.floor, d.room, d.beds, d.bed_names,
                d.class_id, COALESCE(cl.name, '') AS class_name
         FROM dorm_assign da
         JOIN dorms d ON d.id=da.dorm_id
         LEFT JOIN classes cl ON cl.id=d.class_id
         WHERE da.student_id=? AND da.active=1`,
        s.id
      );
      let dorm = null;
      if (dormRaw) {
        const bn = Number(dormRaw.bed_no) || 0;
        const bedName = bn > 0 ? (normalizeBedNames(dormRaw.bed_names, dormRaw.beds)[bn - 1] || `${bn}号床`) : '';
        dorm = { ...dormRaw, bed_no: bn, bed_name: bedName, class_id: dormRaw.class_id || null };
        delete dorm.bed_names;
        delete dorm.beds;
      }
      return { student: publicStudent(s), supplies, catalog, departure: dep, deposit: deposit || null, dorm };
    }},

    { m: 'POST', p: '/api/depart/supply', perm: 'depart.process', audit: '物资收回', h: (c) => {
      const s = getStudent(c, c.body.student_id);
      if (s.status !== '离校办理中') throw new ApiError(400, `当前状态「${s.status}」不能办理物资收回`);
      const itemId = intId(c.body.item_id);
      // 允许收回已归档目录中的物资（防止软归档阻塞）
      const item = itemId ? q.one('SELECT * FROM supplies_catalog WHERE id=?', itemId) : null;
      if (!item) throw new ApiError(404, '找不到该物资');
      const note = String(c.body.note || '离校收回').slice(0, 200);
      let returnedStock = false;
      D.tx(() => {
        const dep = q.one('SELECT done FROM departures WHERE student_id=?', s.id);
        if (!dep || dep.done) throw new ApiError(409, '离校已完成或尚未开始');
        const cur = q.one('SELECT status FROM supply_state WHERE student_id=? AND item_id=?', s.id, item.id);
        q.run(
          `INSERT INTO supply_state(student_id,item_id,status,note,at,by) VALUES(?,?,?,?,?,?)
           ON CONFLICT(student_id,item_id) DO UPDATE SET status='已还', note=excluded.note, at=excluded.at, by=excluded.by`,
          s.id, item.id, '已还', note, now(), c.user.username
        );
        // 仅从「已领」→「已还」时回增库存，防重复点击虚增
        if (cur && cur.status === '已领') {
          adjustStock(q, { kind: 'supply', itemId: item.id, delta: 1, action: '离校收回', studentId: s.id, note: `${s.name} ${note}`, user: c.user.username });
          returnedStock = true;
        }
      });
      c.emit('depart,supplies');
      return { ok: true, returned_stock: returnedStock };
    }},

    { m: 'POST', p: '/api/depart/supply-all', perm: 'depart.process', audit: '物资一键收回', h: (c) => {
      const s = getStudent(c, c.body.student_id);
      if (s.status !== '离校办理中') throw new ApiError(400, `当前状态「${s.status}」不能办理物资收回`);
      const note = String(c.body.note || '离校一键收回').slice(0, 200);
      const t = now();
      let count = 0;
      D.tx(() => {
        const dep = q.one('SELECT done FROM departures WHERE student_id=?', s.id);
        if (!dep || dep.done) throw new ApiError(409, '离校已完成或尚未开始');
        const issued = q.all("SELECT item_id FROM supply_state WHERE student_id=? AND status='已领'", s.id);
        count = issued.length;
        if (count > 0) {
          q.run("UPDATE supply_state SET status='已还', note=?, at=?, by=? WHERE student_id=? AND status='已领'", note, t, c.user.username, s.id);
          for (const row of issued) {
            adjustStock(q, { kind: 'supply', itemId: row.item_id, delta: 1, action: '离校收回', studentId: s.id, note: `${s.name} ${note}`, user: c.user.username });
          }
        }
      });
      c.emit('depart,supplies');
      return { ok: true, count };
    }},

    { m: 'POST', p: '/api/depart/supply-undo', perm: 'depart.process', audit: '撤销物资收回', h: (c) => {
      const s = getStudent(c, c.body.student_id);
      if (s.status !== '离校办理中') throw new ApiError(400, `当前状态「${s.status}」不能撤销物资收回`);
      const itemId = intId(c.body.item_id);
      const item = itemId ? q.one('SELECT * FROM supplies_catalog WHERE id=?', itemId) : null;
      if (!item) throw new ApiError(404, '找不到该物资');
      const reason = String(c.body.reason || '').trim().slice(0, 120);
      if (!reason) throw new ApiError(400, '请填写撤销收回原因');
      let nextStock = Number(item.stock) || 0;
      D.tx(() => {
        const dep = q.one('SELECT done FROM departures WHERE student_id=?', s.id);
        if (!dep || dep.done) throw new ApiError(409, '离校已完成或尚未开始，不能撤销收回');
        const cur = q.one('SELECT status FROM supply_state WHERE student_id=? AND item_id=?', s.id, item.id);
        if (!cur || cur.status !== '已还') throw new ApiError(400, '该物资当前不是「已还」状态，无法撤销收回');
        q.run("UPDATE supply_state SET status='已领', note=?, at=?, by=? WHERE student_id=? AND item_id=?", `撤销收回：${reason}`, now(), c.user.username, s.id, item.id);
        const sr = adjustStock(q, { kind: 'supply', itemId: item.id, delta: -1, action: '撤销收回', studentId: s.id, note: `${s.name} ${reason}`, user: c.user.username, strict: false });
        nextStock = sr.stockAfter;
        audit(c.user.username, '撤销收回', maskIdcard(s.idcard), `${s.name} ${item.name} 原因：${reason}`);
      });
      c.emit('depart,supplies');
      return { ok: true, stock: nextStock };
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
      c.emit('depart');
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
        q.run('INSERT INTO fee_log(student_id,item,action,amount,method,at,by) VALUES(?,?,?,?,?,?,?)', s.id, '押金', action, refund, '押金退还', t, c.user.username);
        const da = q.one('SELECT id FROM dorm_assign WHERE student_id=? AND active=1', s.id);
        if (da) q.run('UPDATE dorm_assign SET active=0 WHERE id=?', da.id);
        q.run(`UPDATE students SET status='已离校' WHERE id=?`, s.id);
      });
      c.emit('depart,students,dorms,fees');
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
      if (isExport(c)) {
        const sumN = out.reduce((a, r) => a + r.paid_sum, 0);
        return exportOut(c, [['项目', '登记人数', '已缴人数', '已缴金额'], ...out.map(r => [r.item, r.n, r.paid_n, r.paid_sum]), ['合计', '', '', Math.round(sumN * 100) / 100]], '缴费汇总', '缴费汇总', 'report.export');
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
      if (isExport(c)) {
        return exportOut(c, [['班级', '状态', '人数'], ...rows.map(r => [r.class_name || '未分班', r.status, r.n])], '报到情况', '报到情况', 'report.export');
      }
      return { rows };
    }},

    { m: 'GET', p: '/api/report/dorm', perm: 'report.view', h: (c) => {
      const campusQ = String(c.query.campus || '').trim();
      const usedMap = new Map(q.all('SELECT dorm_id, COUNT(*) AS n FROM dorm_assign WHERE active=1 GROUP BY dorm_id').map(x => [x.dorm_id, x.n]));
      const dsc = dormScopeSql(c.user, 'd');
      const cond = [];
      const args = [];
      if (campusQ === '__none__') cond.push("d.campus=''");
      else if (campusQ) { cond.push('d.campus=?'); args.push(campusQ); }
      if (dsc.clause) { cond.push(dsc.clause); args.push(...dsc.args); }
      const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
      const rows = q.all(
        `SELECT d.*, COALESCE(cl.name, '') AS class_name
         FROM dorms d LEFT JOIN classes cl ON cl.id=d.class_id
         ${where} ORDER BY d.campus, d.building, d.floor, d.room`,
        ...args
      ).map(d => ({ ...d, class_id: d.class_id || null, class_name: d.class_name || '', used: usedMap.get(d.id) || 0 }));
      if (isExport(c)) {
        return exportOut(c, [['校区', '楼栋', '楼层', '宿舍', '性别', '专属班级', '床位', '已住', '状态'],
          ...rows.map(r => [r.campus || '未归属', r.building, r.floor, r.room, r.sex, r.class_name || '混合', r.beds, r.used, r.bad ? '坏' : '好'])], '宿舍占用', '宿舍占用', 'report.export');
      }
      return { rows };
    }},

    { m: 'GET', p: '/api/report/dorm-assign', perm: ['report.view', 'dorm.assign'], h: (c) => {
      const campusQ = String(c.query.campus || '').trim();
      const sc = scopeSql(c.user, 's.class_name', 's.campus');
      const dsc = dormScopeSql(c.user, 'd');
      const cond = ['da.active=1'];
      const args = [];
      if (campusQ === '__none__') cond.push("d.campus=''");
      else if (campusQ) { cond.push('d.campus=?'); args.push(campusQ); }
      if (sc.clause) { cond.push(sc.clause); args.push(...sc.args); }
      if (dsc.clause) { cond.push(dsc.clause); args.push(...dsc.args); }
      const rows = q.all(
        `SELECT da.student_id, da.dorm_id, da.bed_no, da.at, da.by,
                COALESCE(NULLIF(u.name,''), da.by, '') AS by_name,
                s.name, s.sex, s.campus AS student_campus, s.class_name, s.phone, s.status,
                d.campus, d.building, d.floor, d.room, d.beds, d.bed_names,
                COALESCE(cl.name, '') AS dorm_class_name
         FROM dorm_assign da
         JOIN students s ON s.id=da.student_id
         JOIN dorms d ON d.id=da.dorm_id
         LEFT JOIN classes cl ON cl.id=d.class_id
         LEFT JOIN users u ON u.username=da.by
         WHERE ${cond.join(' AND ')}
         ORDER BY d.campus, d.building, d.floor, d.room, da.bed_no, s.name`,
        ...args
      ).map(r => {
        const bn = Number(r.bed_no) || 0;
        const bedName = bn > 0 ? (normalizeBedNames(r.bed_names, r.beds)[bn - 1] || `${bn}号床`) : '';
        const out = { ...r, bed_no: bn, bed_name: bedName };
        delete out.bed_names;
        delete out.beds;
        return out;
      });
      if (isExport(c)) {
        return exportOut(c, [
          ['校区', '姓名', '性别', '班级', '手机号', '状态', '楼栋', '楼层', '宿舍号', '床位', '分配时间', '经办人'],
          ...rows.map(r => [r.campus || '未归属', r.name, r.sex, r.class_name || '未分班', r.phone || '', r.status, r.building, r.floor, r.room, r.bed_name || '', fmtDT(r.at), r.by_name || r.by || '']),
        ], '学生分宿名单', '分宿名单', 'report.export');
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
      if (isExport(c)) {
        return exportOut(c, [['日期', d], ['姓名', '班级', '性别', '状态'], ...missing.map(s => [s.name, s.class_name, s.sex, s.status])], `缺勤名单_${d}`, '缺勤名单', 'report.export');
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
      if (isExport(c)) {
        return exportOut(c, [['考试', '科目', '班级', '姓名', '分数'], ...rows.map(r => [r.exam, r.subject, r.class_name || '未分班', r.name, r.value])], '成绩总表', '成绩总表', 'report.export');
      }
      return { rows, exams };
    }},

    { m: 'GET', p: '/api/report/reconcile', perm: 'report.view', h: (c) => {
      const fromD = isValidDateStr(c.query.from) ? c.query.from : today();
      const toD = isValidDateStr(c.query.to) ? c.query.to : fromD;
      const rStart = shDayRangeUtc(fromD);
      const rEnd = shDayRangeUtc(toD);
      const sc = scopeSql(c.user, 's.class_name');
      const cond = ['fl.at >= ?', 'fl.at < ?'];
      const args = [rStart.start, rEnd.end];
      if (sc.clause) { cond.push(sc.clause); args.push(...sc.args); }
      if (c.query.by) { cond.push('fl.by=?'); args.push(String(c.query.by)); }
      const maxLogs = 2000;
      const logsRaw = q.all(
        `SELECT fl.id, fl.student_id, fl.item, fl.action, fl.amount, fl.at, fl.by,
                COALESCE(NULLIF(u.name,''), fl.by, '') AS by_name,
                COALESCE(NULLIF(fl.method,''), NULLIF(fs.method,''), '未填') AS method,
                s.name, s.class_name
         FROM fee_log fl
         JOIN students s ON s.id=fl.student_id
         LEFT JOIN fee_state fs ON fs.student_id=fl.student_id AND fs.item=fl.item
         LEFT JOIN users u ON u.username=fl.by
         WHERE ${cond.join(' AND ')}
         ORDER BY fl.id DESC LIMIT ?`,
        ...args, maxLogs + 1
      );
      const truncated = logsRaw.length > maxLogs;
      const logs = truncated ? logsRaw.slice(0, maxLogs) : logsRaw;
      const byMethod = new Map();
      const byOperator = new Map();
      let totalIn = 0, totalRefund = 0;
      const addMap = (mp, k, inV, refV) => {
        const cur = mp.get(k) || { key: k, count: 0, in_sum: 0, refund_sum: 0 };
        cur.count += 1; cur.in_sum += inV; cur.refund_sum += refV;
        mp.set(k, cur);
      };
      for (const l of logs) {
        const amt = Number(l.amount) || 0;
        const isRef = String(l.action || '').startsWith('退还');
        const isPaid = String(l.action || '').includes('已缴') || l.action === '改登';
        if (isRef) {
          totalRefund += amt;
          addMap(byMethod, '押金退还', 0, amt);
          addMap(byOperator, l.by_name || l.by || '未知', 0, amt);
        } else if (isPaid) {
          totalIn += amt;
          addMap(byMethod, l.method || '未填', amt, 0);
          addMap(byOperator, l.by_name || l.by || '未知', amt, 0);
        }
      }
      const round2 = (n) => Math.round(n * 100) / 100;
      if (isExport(c)) {
        return exportOut(c, [
          ['时间(北京时间)', '学生', '班级', '项目', '动作', '方式', '金额', '经办人'],
          ...logs.map(l => [fmtDT(l.at), l.name, l.class_name || '未分班', l.item, l.action, l.method, l.amount, l.by_name]),
        ], `收银对账_${fromD}_${toD}`, '收银流水', 'report.export');
      }
      return {
        from: fromD, to: toD,
        totalIn: round2(totalIn),
        totalRefund: round2(totalRefund),
        net: round2(totalIn - totalRefund),
        byMethod: [...byMethod.values()].map(x => ({ ...x, in_sum: round2(x.in_sum), refund_sum: round2(x.refund_sum) })),
        byOperator: [...byOperator.values()].map(x => ({ ...x, in_sum: round2(x.in_sum), refund_sum: round2(x.refund_sum) })),
        logs: logs.slice(0, 500),
        logs_total: logs.length,
        logs_truncated: logs.length > 500,
        truncated,
        limit: maxLogs,
      };
    }},

    { m: 'GET', p: '/api/report/supplies', perm: 'report.view', h: (c) => {
      const campusQ = String(c.query.campus || '').trim();
      const sc = scopeSql(c.user, 's.class_name');
      const stuCond = [];
      const stuArgs = [];
      if (campusQ === '__none__') stuCond.push("s.campus=''");
      else if (campusQ) { stuCond.push('s.campus=?'); stuArgs.push(campusQ); }
      if (sc.clause) { stuCond.push(sc.clause); stuArgs.push(...sc.args); }
      const sw = stuCond.length ? 'WHERE ' + stuCond.join(' AND ') : '';
      const activeTotal = q.one(`SELECT COUNT(*) AS n FROM students s ${sw ? sw + " AND s.status!='已离校'" : "WHERE s.status!='已离校'"}`, ...stuArgs).n;
      const catWhereSup = campusQ === '__none__' ? "AND sc.campus=''" : (campusQ ? 'AND sc.campus=?' : '');
      const catArgsSup = campusQ && campusQ !== '__none__' ? [campusQ] : [];
      const supRows = q.all(
        `SELECT sc.id, sc.campus, sc.name, sc.stock, sc.min_stock, sc.unit,
                SUM(CASE WHEN ss.status='已领' THEN 1 ELSE 0 END) AS got,
                SUM(CASE WHEN ss.status='缺' THEN 1 ELSE 0 END) AS lack,
                SUM(CASE WHEN ss.status='已还' THEN 1 ELSE 0 END) AS ret
         FROM supplies_catalog sc
         LEFT JOIN (
           SELECT ss.* FROM supply_state ss JOIN students s ON s.id=ss.student_id ${sw}
         ) ss ON ss.item_id=sc.id
         WHERE sc.archived=0 ${catWhereSup}
         GROUP BY sc.id ORDER BY sc.campus, sc.id`,
        ...stuArgs, ...catArgsSup
      ).map(r => {
        const stock = Number(r.stock) || 0;
        const min_stock = Number(r.min_stock) || 0;
        return {
          id: r.id, campus: r.campus || '', name: r.name, stock, min_stock, unit: r.unit || '件',
          low_stock: isLowStock({ stock, min_stock }),
          got: r.got || 0, lack: r.lack || 0, ret: r.ret || 0,
          unissued: Math.max(0, activeTotal - (r.got || 0) - (r.lack || 0)),
        };
      });
      const catWhereBook = campusQ === '__none__' ? "AND bc.campus=''" : (campusQ ? 'AND bc.campus=?' : '');
      const catArgsBook = campusQ && campusQ !== '__none__' ? [campusQ] : [];
      const bookRows = q.all(
        `SELECT bc.id, bc.campus, bc.name, bc.stock, bc.min_stock, bc.unit,
                COALESCE(SUM(bs.count), 0) AS total_count,
                SUM(CASE WHEN bs.count > 0 THEN 1 ELSE 0 END) AS student_count
         FROM books_catalog bc
         LEFT JOIN (
           SELECT bs.* FROM book_state bs JOIN students s ON s.id=bs.student_id ${sw}
         ) bs ON bs.book_id=bc.id
         WHERE bc.archived=0 ${catWhereBook}
         GROUP BY bc.id ORDER BY bc.campus, bc.id`,
        ...stuArgs, ...catArgsBook
      ).map(r => {
        const stock = Number(r.stock) || 0;
        const min_stock = Number(r.min_stock) || 0;
        return {
          id: r.id, campus: r.campus || '', name: r.name, stock, min_stock, unit: r.unit || '本',
          low_stock: isLowStock({ stock, min_stock }),
          total_count: r.total_count || 0, student_count: r.student_count || 0,
        };
      });
      if (isExport(c)) {
        const warnTxt = (r) => r.stock <= 0 ? '缺货' : (r.low_stock ? '预警' : '正常');
        return exportOut(c, [
          ['类别', '校区', '名称', '剩余库存', '单位', '预警', '已领/已发人数', '总本数', '缺项人数', '已还人数', '未领人数'],
          ...supRows.map(r => ['物资', r.campus || '未归属', r.name, r.stock, r.unit, warnTxt(r), r.got, '', r.lack, r.ret, r.unissued]),
          ...bookRows.map(r => ['教材', r.campus || '未归属', r.name, r.stock, r.unit, warnTxt(r), r.student_count, r.total_count, '', '', '']),
        ], `物资教材统计_${today()}`, '物资教材统计', 'report.export');
      }
      return { supplies: supRows, books: bookRows, activeTotal };
    }},

    // ---- 审计 ----
    { m: 'GET', p: '/api/audit', perm: 'audit.view', h: (c) => {
      const limit = Math.max(1, Math.min(2000, Math.trunc(Number(c.query.limit)) || 300));
      const cond = [];
      const args = [];
      if (isValidDateStr(c.query.from)) {
        cond.push('a.at >= ?');
        args.push(shDayRangeUtc(c.query.from).start);
      }
      if (isValidDateStr(c.query.to)) {
        cond.push('a.at < ?');
        args.push(shDayRangeUtc(c.query.to).end);
      }
      if (c.query.action) { cond.push('a.action=?'); args.push(String(c.query.action)); }
      if (c.query.user) { cond.push('a.user=?'); args.push(String(c.query.user)); }
      if (c.query.q) {
        const mw = multiWordCond(c.query.q, ['a.user', "COALESCE(u.name,'')", 'a.action', 'a.target', 'a.detail']);
        if (mw.clause) { cond.push(mw.clause); args.push(...mw.args); }
      }
      const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
      const rowsRaw = q.all(
        `SELECT a.*, COALESCE(NULLIF(u.name,''), '') AS user_name
         FROM audit a LEFT JOIN users u ON u.username=a.user
         ${where} ORDER BY a.id DESC LIMIT ?`,
        ...args, limit + 1
      );
      const truncated = rowsRaw.length > limit;
      const rows = truncated ? rowsRaw.slice(0, limit) : rowsRaw;
      if (isExport(c)) {
        const who = (r) => (r.user_name && r.user_name !== r.user ? `${r.user_name}(${r.user})` : r.user);
        return exportOut(c, [['时间（北京时间）', '操作人', '动作', '对象', '明细'], ...rows.map(r => [fmtDT(r.at), who(r), r.action, r.target, r.detail])], '审计日志', '审计日志', 'report.export');
      }
      return { rows, truncated, limit };
    }},
  ];
};
