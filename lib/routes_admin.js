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
  campusInScope,
  campusScopeSql,
  dormScopeSql,
  normalizeBedNames,
  getSettings,
  INSPECT_ITEMS,
  validateSignDataUrl,
  parseReceipts,
  parseInspect,
  getStudentScoped,
  multiWordCond,
  shDayRangeUtc,
  isLowStock,
  isStrictStock,
  assertSameCampus,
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
        ? (() => {
            if (c.body.subjects.length > 50) throw new ApiError(400, '单次最多导入 50 个科目列');
            const out = [];
            const seenSub = new Set();
            for (const x of c.body.subjects) {
              if (!x || typeof x !== 'object' || x.col === '' || x.col === null || x.col === undefined || typeof x.col === 'boolean') continue;
              const col = Number(x.col);
              const subject = String(x.subject || '').trim().slice(0, 40);
              if (!Number.isInteger(col) || col < 0 || col >= 500 || !subject) continue;
              if (seenSub.has(subject)) throw new ApiError(400, `导入科目「${subject}」重复，请检查列映射`);
              seenSub.add(subject);
              out.push({ col, subject });
            }
            return out;
          })()
        : [];
      const singleSub = String(c.body.subject || '').trim().slice(0, 40);
      if (!exam || (!singleSub && !wideSubs.length)) throw new ApiError(400, '考试名和科目必填');
      const rows = D.parseSpreadsheet(c.body.filename, c.body.b64);
      if (rows.length < 2) throw new ApiError(400, '文件没有数据行');
      if (rows.length > 10001) throw new ApiError(400, '单次最多导入 10000 行成绩，请拆分后导入');
      const header = rows[0].map(x => String(x).trim());
      const parseColOpt = (raw) => {
        if (raw === undefined || raw === '' || raw === null || typeof raw === 'boolean' || typeof raw === 'object') return null;
        const n = Number(raw);
        return Number.isInteger(n) && n >= 0 && n < 500 ? n : null;
      };
      let iId = header.findIndex(h => ['身份证号', '身份证', '证件号', '身份证号码'].includes(h));
      const idColOpt = parseColOpt(c.body.idcard_col);
      if (idColOpt !== null) iId = idColOpt;
      let targets = wideSubs;
      if (!targets.length) {
        let iVal = header.findIndex(h => ['成绩', '分数', c.body.value_col].includes(h));
        const valColOpt = parseColOpt(c.body.value_col);
        if (valColOpt !== null) iVal = valColOpt;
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
          const s = q.one("SELECT * FROM students WHERE idcard=? AND idcard != ''", idRaw);
          if (!s) { pushErr(rowNo, '系统里没有该身份证号', rawRow); continue; }
          if (!inScope(c.user, s.class_name, s.campus)) { pushErr(rowNo, '该学生不在你的数据范围', rawRow); continue; }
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
      const sc = scopeSql(c.user, 's.class_name', 's.campus');
      const exams = q.all(
        `SELECT DISTINCT sc.exam FROM scores sc JOIN students s ON s.id=sc.student_id ${sc.clause ? 'WHERE ' + sc.clause : ''} ORDER BY sc.exam`,
        ...sc.args
      ).map(e => e.exam);
      const exam = c.query.exam || exams[0] || '';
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
    { m: 'GET', p: '/api/depart/list', perm: ['depart.process', 'deposit.refund', 'fee.record', 'fee.edit'], h: (c) => {
      const sc = scopeSql(c.user, 's.class_name', 's.campus');
      const refundStateQ = c.query.refund_state !== undefined ? String(c.query.refund_state).trim() : '';
      if (refundStateQ && refundStateQ !== 'pending' && refundStateQ !== 'done') {
        throw new ApiError(400, 'refund_state 仅支持 pending 或 done');
      }
      const maxRows = 2000;
      const rowsRaw = q.all(
        `SELECT s.id, s.name, s.idcard, s.sex, s.phone, s.campus, s.class_name, s.status, s.report_no,
                COALESCE(d.id, 0) AS dorm_id,
                COALESCE(da.bed_no, 0) AS bed_no,
                d.bed_names AS dorm_bed_names,
                COALESCE(d.beds, 0) AS dorm_beds,
                COALESCE(d.key_code, '') AS key_code,
                d.key_holder_id,
                COALESCE(d.key_status, 'idle') AS key_status,
                CASE WHEN d.id IS NOT NULL THEN (d.building || ' ' || d.room) ELSE '' END AS dorm_label,
                CASE WHEN dp.student_id IS NOT NULL THEN 1 ELSE 0 END AS has_depart,
                COALESCE(dp.dorm_snapshot, '') AS dorm_snapshot,
                COALESCE(dp.clean_ok, 0) AS clean_ok,
                COALESCE(dp.deduct_key, 0) AS deduct_key,
                COALESCE(dp.deduct_damage, 0) AS deduct_damage,
                COALESCE(dp.deduct_supply, 0) AS deduct_supply,
                COALESCE(dp.deduct_hygiene, 0) AS deduct_hygiene,
                COALESCE(dp.receipt_signed, 0) AS receipt_signed,
                CASE WHEN dp.sign_png IS NOT NULL AND dp.sign_png != '' THEN 1 ELSE 0 END AS has_sign,
                COALESCE(dp.refund, 0) AS refund,
                COALESCE(dp.refund_note, '') AS refund_note,
                COALESCE(dp.refund_method, '') AS refund_method,
                COALESCE(dp.done, 0) AS done,
                COALESCE(dp.at, '') AS depart_at,
                COALESCE(NULLIF(u.name,''), dp.by, '') AS by_name,
                COALESCE(depfee.amount, 0) AS deposit_amount,
                COALESCE(depfee.paid, 0) AS deposit_paid,
                COALESCE(wc.id, 0) AS water_card_id,
                COALESCE(wc.card_no, '') AS water_card_no,
                (SELECT COUNT(*) FROM supply_state ss
                 JOIN supplies_catalog sc2 ON sc2.id=ss.item_id
                 WHERE ss.student_id=s.id AND ss.status='已领') AS unreturned
         FROM students s
         LEFT JOIN departures dp ON dp.student_id=s.id
         LEFT JOIN users u ON u.username=dp.by
         LEFT JOIN dorm_assign da ON da.student_id=s.id AND da.active=1
         LEFT JOIN dorms d ON d.id=da.dorm_id
         LEFT JOIN water_cards wc ON wc.student_id=s.id AND wc.status='issued'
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
      const keyLogStuIds = new Set();
      try {
        for (const k of q.all('SELECT from_student_id, to_student_id FROM dorm_key_logs')) {
          if (k.from_student_id) keyLogStuIds.add(Number(k.from_student_id));
          if (k.to_student_id) keyLogStuIds.add(Number(k.to_student_id));
        }
      } catch {}
      const allRows = (truncated ? rowsRaw.slice(0, maxRows) : rowsRaw).map(r => {
        const bn = Number(r.bed_no) || 0;
        const bedName = bn > 0 && r.dorm_id ? (normalizeBedNames(r.dorm_bed_names, r.dorm_beds)[bn - 1] || `${bn}号床`) : '';
        const deductHygiene = Math.round((Number(r.deduct_hygiene) || 0) * 100) / 100;
        const deductTotal = Math.round(((Number(r.deduct_key) || 0) + (Number(r.deduct_damage) || 0) + (Number(r.deduct_supply) || 0) + deductHygiene) * 100) / 100;
        const keyBlocking = !!r.dorm_id && r.key_status === 'held' && Number(r.key_holder_id) === r.id;
        const pub = publicStudent(r);
        delete pub.dorm_bed_names;
        delete pub.dorm_beds;
        pub.bed_no = bn;
        pub.bed_name = bedName;
        pub.key_blocking = keyBlocking;
        pub.deduct_hygiene = deductHygiene;
        pub.deduct_total = deductTotal;
        pub.refund_ok = !!r.done;
        pub.has_sign = !!r.has_sign;
        pub.has_signature = !!r.has_sign;
        if (r.done || r.status === '已离校') {
          pub.key_status = (Number(r.deduct_key) || 0) > 0
            ? 'lost'
            : ((r.dorm_snapshot && /钥匙|锁/.test(r.dorm_snapshot)) || keyLogStuIds.has(Number(r.id)) ? 'returned' : 'idle');
        }
        pub.receipt_signed = !!r.receipt_signed;
        return pub;
      });
      const isPendingRefund = (r) => !r.done && (r.status === '离校办理中' || !!r.has_depart);
      const summary = {
        pending_refund_count: allRows.filter(isPendingRefund).length,
        refunded_count: allRows.filter(r => !!r.done).length,
      };
      const rows = refundStateQ === 'pending'
        ? allRows.filter(isPendingRefund)
        : (refundStateQ === 'done' ? allRows.filter(r => !!r.done) : allRows);
      const classes = [...new Set(allRows.map(r => r.class_name).filter(Boolean))].sort();
      return { students: rows, classes, summary, truncated, limit: maxRows };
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
        const dep = q.one('SELECT done, deduct_key, deduct_damage, deduct_supply, deduct_hygiene FROM departures WHERE student_id=?', s.id);
        if (dep && dep.done) throw new ApiError(409, '该生已完成离校并退押金，不能撤销');
        if (dep && ((Number(dep.deduct_key) || 0) > 0 || (Number(dep.deduct_damage) || 0) > 0 || (Number(dep.deduct_supply) || 0) > 0 || (Number(dep.deduct_hygiene) || 0) > 0)) {
          throw new ApiError(400, '该生离校单已登记损坏/丢失/卫生扣款，请先核对并将扣款清零后再撤销离校');
        }
        q.run('DELETE FROM departures WHERE student_id=?', s.id);
        q.run("UPDATE students SET status='在训' WHERE id=?", s.id);
        audit(c.user.username, '撤销离校', maskIdcard(s.idcard), s.name);
      });
      c.emit('depart,students');
      return { ok: true };
    }},

    { m: 'POST', p: '/api/depart/detail', perm: ['depart.process', 'deposit.refund', 'fee.record', 'fee.edit'], h: (c) => {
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
      const stuCp = String(s.campus || '').trim();
      const catalog = campusInScope(c.user, stuCp, q)
        ? q.all('SELECT * FROM supplies_catalog WHERE archived=0 AND campus=? ORDER BY id', stuCp)
        : [];
      const depRaw = q.one(
        `SELECT dp.*, COALESCE(NULLIF(u.name,''), dp.by, '') AS by_name
         FROM departures dp LEFT JOIN users u ON u.username=dp.by
         WHERE dp.student_id=?`,
        s.id
      ) || {
        student_id: s.id, supplies_ok: 0, clean_ok: 0, clean_note: '', refund: 0, refund_note: '', refund_method: '', done: 0, by_name: '',
        inspect_json: '{}', deduct_key: 0, deduct_damage: 0, deduct_supply: 0, deduct_hygiene: 0,
        receipt_signed: 0, receipt_note: '', sign_png: '', dorm_snapshot: '',
      };
      const dep = {
        ...depRaw,
        inspect: parseInspect(depRaw.inspect_json),
        deduct_key: Number(depRaw.deduct_key) || 0,
        deduct_damage: Number(depRaw.deduct_damage) || 0,
        deduct_supply: Number(depRaw.deduct_supply) || 0,
        deduct_hygiene: Number(depRaw.deduct_hygiene) || 0,
        refund_method: depRaw.refund_method || '',
        receipt_signed: !!depRaw.receipt_signed,
        receipt_note: depRaw.receipt_note || '',
        sign_png: depRaw.sign_png || '',
        has_sign: !!depRaw.sign_png,
        dorm_snapshot: depRaw.dorm_snapshot || '',
      };
      const deposit = q.one(`SELECT amount, paid FROM fee_state WHERE student_id=? AND item='押金'`, s.id);
      const dormRaw = q.one(
        `SELECT da.dorm_id, da.bed_no, d.id, d.campus, d.building, d.floor, d.room, d.sex, d.beds, d.bed_names,
                d.class_id, COALESCE(cl.name, '') AS class_name,
                d.key_code, d.key_holder_id, d.key_status,
                COALESCE(kh.name, '') AS key_holder_name
         FROM dorm_assign da
         JOIN dorms d ON d.id=da.dorm_id
         LEFT JOIN classes cl ON cl.id=d.class_id
         LEFT JOIN students kh ON kh.id=d.key_holder_id
         WHERE da.student_id=? AND da.active=1`,
        s.id
      );
      let dorm = null;
      let roommates = [];
      let keyLogs = [];
      let keyBlocking = false;
      if (dormRaw) {
        const bedNames = normalizeBedNames(dormRaw.bed_names, dormRaw.beds);
        const bn = Number(dormRaw.bed_no) || 0;
        const bedName = bn > 0 ? (bedNames[bn - 1] || `${bn}号床`) : '';
        dorm = {
          ...dormRaw,
          bed_no: bn,
          bed_name: bedName,
          class_id: dormRaw.class_id || null,
          key_code: dormRaw.key_code || '',
          key_holder_id: dormRaw.key_holder_id || null,
          key_holder_name: dormRaw.key_holder_name || '',
          key_status: dormRaw.key_status || 'idle',
        };
        delete dorm.bed_names;
        keyBlocking = dorm.key_status === 'held' && Number(dorm.key_holder_id) === s.id;
        roommates = q.all(
          `SELECT s2.id AS student_id, s2.name, da2.bed_no, s2.status
           FROM dorm_assign da2 JOIN students s2 ON s2.id=da2.student_id
           WHERE da2.dorm_id=? AND da2.active=1 AND s2.id<>? AND s2.status NOT IN ('离校办理中','已离校')
           ORDER BY da2.bed_no, s2.name`,
          dorm.id, s.id
        ).map(rm => ({
          ...rm,
          bed_no: Number(rm.bed_no) || 0,
          bed_name: rm.bed_no > 0 ? (bedNames[Number(rm.bed_no) - 1] || `${rm.bed_no}号床`) : '',
        }));
        keyLogs = q.all(
          `SELECT kl.*, COALESCE(sf.name,'') AS from_student_name, COALESCE(st.name,'') AS to_student_name,
                  COALESCE(NULLIF(u.name,''), kl.by, '') AS by_name
           FROM dorm_key_logs kl
           LEFT JOIN students sf ON sf.id=kl.from_student_id
           LEFT JOIN students st ON st.id=kl.to_student_id
           LEFT JOIN users u ON u.username=kl.by
           WHERE kl.dorm_id=? ORDER BY kl.id DESC LIMIT 20`,
          dorm.id
        );
      }
      const waterCard = q.one(
        `SELECT id, card_no, campus, status, issued_at, issued_by, note
         FROM water_cards WHERE student_id=? AND status='issued'`,
        s.id
      ) || null;
      const keyLostFee = Number(getSettings(q).key_lost_fee);
      const stuOut = publicStudent(s);
      stuOut.receipts = parseReceipts(s.receipts_json);
      stuOut.water_card_id = waterCard ? waterCard.id : 0;
      stuOut.water_card_no = waterCard ? waterCard.card_no : '';
      delete stuOut.receipts_json;
      return {
        student: stuOut,
        supplies,
        catalog,
        departure: dep,
        deposit: deposit || null,
        dorm,
        water_card: waterCard,
        roommates,
        key_logs: keyLogs,
        key_blocking: keyBlocking,
        key_lost_fee: Number.isFinite(keyLostFee) && keyLostFee >= 0 ? keyLostFee : 10,
        inspect_items: INSPECT_ITEMS,
      };
    }},

    { m: 'POST', p: '/api/depart/supply', perm: 'depart.process', audit: '物资收回', h: (c) => {
      const s = getStudent(c, c.body.student_id);
      if (s.status !== '离校办理中') throw new ApiError(400, `当前状态「${s.status}」不能办理物资收回`);
      const itemId = intId(c.body.item_id);
      // 允许收回已归档目录中的物资（防止软归档阻塞）
      const item = itemId ? q.one('SELECT * FROM supplies_catalog WHERE id=?', itemId) : null;
      if (!item) throw new ApiError(404, '找不到该物资');
      if (!campusInScope(c.user, item.campus, q)) {
        throw new ApiError(403, `物资所属校区「${item.campus || '未归属'}」不在你的数据范围内`);
      }
      assertSameCampus(s, item, '物资');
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
      if (!campusInScope(c.user, item.campus, q)) {
        throw new ApiError(403, `物资所属校区「${item.campus || '未归属'}」不在你的数据范围内`);
      }
      assertSameCampus(s, item, '物资');
      const reason = String(c.body.reason || '').trim().slice(0, 120);
      if (!reason) throw new ApiError(400, '请填写撤销收回原因');
      let nextStock = Number(item.stock) || 0;
      D.tx(() => {
        const dep = q.one('SELECT done FROM departures WHERE student_id=?', s.id);
        if (!dep || dep.done) throw new ApiError(409, '离校已完成或尚未开始，不能撤销收回');
        const cur = q.one('SELECT status FROM supply_state WHERE student_id=? AND item_id=?', s.id, item.id);
        if (!cur || cur.status !== '已还') throw new ApiError(400, '该物资当前不是「已还」状态，无法撤销收回');
        q.run("UPDATE supply_state SET status='已领', note=?, at=?, by=? WHERE student_id=? AND item_id=?", `撤销收回：${reason}`, now(), c.user.username, s.id, item.id);
        const sr = adjustStock(q, { kind: 'supply', itemId: item.id, delta: -1, action: '撤销收回', studentId: s.id, note: `${s.name} ${reason}`, user: c.user.username, strict: isStrictStock(q) });
        nextStock = sr.stockAfter;
        audit(c.user.username, '撤销收回', maskIdcard(s.idcard), `${s.name} ${item.name} 原因：${reason}`);
      });
      c.emit('depart,supplies');
      return { ok: true, stock: nextStock };
    }},

    { m: 'POST', p: '/api/depart/inspect', perm: 'depart.process', audit: '离校查房交接', h: (c) => {
      const s = getStudent(c, c.body.student_id);
      if (s.status !== '离校办理中') throw new ApiError(400, `当前状态「${s.status}」不能登记查房验收`);
      const itemsIn = c.body.items && typeof c.body.items === 'object' ? c.body.items : {};
      for (const it of INSPECT_ITEMS) {
        const v = itemsIn[it.k];
        if (v && typeof v === 'object' && v.deduct !== undefined && v.deduct !== null && v.deduct !== '') {
          parseMoney(v.deduct, `${it.label || it.k}扣款`);
        }
      }
      const curDep = q.one('SELECT done, inspect_json, deduct_key, deduct_supply, deduct_hygiene FROM departures WHERE student_id=?', s.id);
      if (!curDep || curDep.done) throw new ApiError(409, '离校已完成或尚未开始');
      const prevInspect = parseInspect(curDep.inspect_json);
      const topKey = c.body.deduct_key !== undefined && c.body.deduct_key !== '' && c.body.deduct_key !== null
        ? parseMoney(c.body.deduct_key, '钥匙扣款') : null;
      const topDamage = c.body.deduct_damage !== undefined && c.body.deduct_damage !== '' && c.body.deduct_damage !== null
        ? parseMoney(c.body.deduct_damage, '损坏扣款') : null;
      const topHygiene = c.body.deduct_hygiene !== undefined && c.body.deduct_hygiene !== '' && c.body.deduct_hygiene !== null
        ? parseMoney(c.body.deduct_hygiene, '卫生扣款') : null;
      if (topHygiene !== null && !Number.isInteger(topHygiene)) {
        throw new ApiError(400, '卫生扣款必须为非负整数');
      }
      const hasItemsKey = Object.prototype.hasOwnProperty.call(itemsIn, 'key_lock');
      const hasItemsHygiene = Object.prototype.hasOwnProperty.call(itemsIn, 'hygiene');
      const inspect = parseInspect(itemsIn);
      // 未传入 key_lock 明细时保留原已登记的钥匙丢失扣款，若传顶层 deduct_key 则以顶层值为准
      if (!hasItemsKey && (Number(curDep.deduct_key) || 0) > 0 && topKey === null) {
        inspect.key_lock = prevInspect.key_lock.deduct > 0 ? prevInspect.key_lock : { ok: false, note: '钥匙/锁丢失', deduct: Number(curDep.deduct_key) || 0 };
      } else if (topKey !== null) {
        inspect.key_lock.deduct = topKey;
      }
      if (!hasItemsHygiene && (Number(curDep.deduct_hygiene) || 0) > 0 && topHygiene === null) {
        inspect.hygiene = prevInspect.hygiene.deduct > 0 ? prevInspect.hygiene : { ok: false, note: '卫生扣款', deduct: Number(curDep.deduct_hygiene) || 0 };
      } else if (topHygiene !== null) {
        inspect.hygiene.deduct = topHygiene;
      }
      let deductDamage = 0;
      for (const it of INSPECT_ITEMS) {
        if (it.k === 'key_lock' || it.k === 'hygiene') continue;
        deductDamage += Number(inspect[it.k].deduct) || 0;
      }
      deductDamage = Math.round(deductDamage * 100) / 100;
      if (topDamage !== null && deductDamage === 0 && topDamage > 0) deductDamage = topDamage;
      const deductKey = Math.round((Number(inspect.key_lock.deduct) || 0) * 100) / 100;
      const deductHygiene = Math.round(Number(inspect.hygiene.deduct) || 0);
      const deductSupply = c.body.deduct_supply !== undefined
        ? parseMoney(c.body.deduct_supply, '物资遗失扣款')
        : (Number(curDep.deduct_supply) || 0);
      const totalDeduct = Math.round((deductKey + deductDamage + deductSupply + deductHygiene) * 100) / 100;
      const receiptSigned = c.body.receipt_signed ? 1 : 0;
      const receiptNote = String(c.body.receipt_note || '').trim().slice(0, 200);
      const cleanNote = String(c.body.note || '').trim().slice(0, 200);
      const allOk = INSPECT_ITEMS.every(it => inspect[it.k].ok);
      const cleanOk = c.body.clean_ok !== undefined ? (c.body.clean_ok ? 1 : 0) : (allOk ? 1 : 0);
      const dep0 = q.one("SELECT amount, paid FROM fee_state WHERE student_id=? AND item='押金'", s.id);
      const cap = dep0 && dep0.paid === 1 ? Math.max(0, Number(dep0.amount) || 0) : 0;
      const suggestedRefund = Math.max(0, Math.round((cap - totalDeduct) * 100) / 100);
      D.tx(() => {
        const dep = q.one('SELECT done FROM departures WHERE student_id=?', s.id);
        if (!dep || dep.done) throw new ApiError(409, '离校已完成或尚未开始');
        q.run(
          `UPDATE departures SET clean_ok=?, clean_note=?, inspect_json=?, deduct_key=?, deduct_damage=?, deduct_supply=?,
             deduct_hygiene=?, receipt_signed=?, receipt_note=?, at=?, by=? WHERE student_id=?`,
          cleanOk, cleanNote, JSON.stringify(inspect), deductKey, deductDamage, deductSupply,
          deductHygiene, receiptSigned, receiptNote, now(), c.user.username, s.id
        );
      });
      c.emit('depart');
      return {
        ok: true,
        clean_ok: !!cleanOk,
        inspect,
        deduct_key: deductKey,
        deduct_damage: deductDamage,
        deduct_supply: deductSupply,
        deduct_hygiene: deductHygiene,
        total_deduct: totalDeduct,
        suggested_refund: suggestedRefund,
      };
    }},

    { m: 'POST', p: '/api/depart/clean', perm: 'depart.process', audit: '卫生检查', h: (c) => {
      const s = getStudent(c, c.body.student_id);
      if (s.status !== '离校办理中') throw new ApiError(400, `当前状态「${s.status}」不能登记卫生检查`);
      const dep = q.one('SELECT done, inspect_json FROM departures WHERE student_id=?', s.id);
      if (!dep || dep.done) throw new ApiError(409, '离校已完成或尚未开始');
      const pass = c.body.pass ? 1 : 0;
      const curInspect = parseInspect(dep.inspect_json);
      if (pass && !c.body.confirm_override_inspect) {
        const failed = INSPECT_ITEMS.filter(it => !curInspect[it.k].ok).map(it => it.label);
        if (failed.length > 0 && dep.inspect_json && dep.inspect_json !== '{}') {
          throw new ApiError(400, `查房验收存在异常项（${failed.join('、')}），请先在查房验收表核对处理后再标为通过`);
        }
      }
      let nextInspectJson = dep.inspect_json || '{}';
      if (pass && (!nextInspectJson || nextInspectJson === '{}')) {
        nextInspectJson = JSON.stringify(parseInspect({}));
      }
      q.run(
        `INSERT INTO departures(student_id,clean_ok,clean_note,inspect_json,at,by) VALUES(?,?,?,?,?,?)
         ON CONFLICT(student_id) DO UPDATE SET clean_ok=excluded.clean_ok, clean_note=excluded.clean_note, inspect_json=excluded.inspect_json, at=excluded.at, by=excluded.by`,
        s.id, pass, String(c.body.note || '').slice(0, 200), nextInspectJson, now(), c.user.username
      );
      c.emit('depart');
      return { ok: true };
    }},

    { m: 'POST', p: '/api/depart/refund', perm: 'deposit.refund', audit: '退押金', h: (c) => {
      const s = getStudent(c, c.body.student_id);
      const preDep = q.one('SELECT done FROM departures WHERE student_id=?', s.id);
      if (preDep && preDep.done) throw new ApiError(409, '押金已退过，不能重复退');
      if (s.status !== '离校办理中') throw new ApiError(400, `当前状态「${s.status}」不能办理退押金（需处于离校办理中）`);
      const refund = parseMoney(c.body.refund, '退款金额', { required: true });
      const refundNote = String(c.body.refund_note || '').trim().slice(0, 200);
      const refundMethod = String(c.body.refund_method || '').trim().slice(0, 20);
      const signPng = validateSignDataUrl(c.body.sign_png);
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
        const da = q.one(
          `SELECT da.id, da.bed_no, d.id AS dorm_id, d.building, d.room, d.beds, d.bed_names, d.key_holder_id, d.key_status
           FROM dorm_assign da JOIN dorms d ON d.id=da.dorm_id
           WHERE da.student_id=? AND da.active=1`,
          s.id
        );
        if (da && da.key_status === 'held' && Number(da.key_holder_id) === s.id) {
          throw new ApiError(400, '该生为本宿舍钥匙保管人，请先归还老师、转交同室同学或登记丢失扣款后再完成退押金');
        }
        const dep0 = q.one(`SELECT amount, paid FROM fee_state WHERE student_id=? AND item='押金'`, s.id);
        const cap = dep0 && dep0.paid === 1 ? Math.max(0, Number(dep0.amount) || 0) : 0;
        const nextDeductKey = c.body.deduct_key !== undefined ? parseMoney(c.body.deduct_key, '钥匙扣款') : (Number(dep.deduct_key) || 0);
        const nextDeductDamage = c.body.deduct_damage !== undefined ? parseMoney(c.body.deduct_damage, '损坏扣款') : (Number(dep.deduct_damage) || 0);
        const nextDeductSupply = c.body.deduct_supply !== undefined ? parseMoney(c.body.deduct_supply, '物资扣款') : (Number(dep.deduct_supply) || 0);
        const nextDeductHygiene = c.body.deduct_hygiene !== undefined ? parseMoney(c.body.deduct_hygiene, '卫生扣款') : (Number(dep.deduct_hygiene) || 0);
        if (!Number.isInteger(nextDeductHygiene)) {
          throw new ApiError(400, '卫生扣款必须为非负整数');
        }
        const oldDk = Number(dep.deduct_key) || 0;
        const oldDd = Number(dep.deduct_damage) || 0;
        const oldDs = Number(dep.deduct_supply) || 0;
        const oldDh = Number(dep.deduct_hygiene) || 0;
        const deductChanged = nextDeductKey !== oldDk || nextDeductDamage !== oldDd || nextDeductSupply !== oldDs || nextDeductHygiene !== oldDh;
        const deductReduced = nextDeductKey < oldDk || nextDeductDamage < oldDd || nextDeductSupply < oldDs || nextDeductHygiene < oldDh;
        if (deductReduced && !String(c.body.override_deduct_reason || refundNote || '').trim()) {
          throw new ApiError(400, '调减已登记的损坏/钥匙/物资/卫生扣款必须填写说明原因');
        }
        let nextInspectJson = dep.inspect_json || '{}';
        if (nextDeductKey !== oldDk || nextDeductHygiene !== oldDh) {
          const insp = parseInspect(nextInspectJson);
          if (nextDeductKey !== oldDk) {
            insp.key_lock.deduct = nextDeductKey;
            if (nextDeductKey > 0) insp.key_lock.ok = false;
          }
          if (nextDeductHygiene !== oldDh) {
            insp.hygiene.deduct = nextDeductHygiene;
            if (nextDeductHygiene > 0) insp.hygiene.ok = false;
          }
          nextInspectJson = JSON.stringify(insp);
        }
        if (deductChanged) {
          audit(
            c.user.username,
            '退押金扣款调整',
            maskIdcard(s.idcard) || String(s.id),
            `${s.name} 钥匙 ${oldDk}→${nextDeductKey} 损坏 ${oldDd}→${nextDeductDamage} 物资 ${oldDs}→${nextDeductSupply} 卫生 ${oldDh}→${nextDeductHygiene} 原因：${String(c.body.override_deduct_reason || refundNote || '').slice(0, 80)}`
          );
        }
        const totalDeduct = Math.round((nextDeductKey + nextDeductDamage + nextDeductSupply + nextDeductHygiene) * 100) / 100;
        const maxRefund = Math.max(0, Math.round((cap - totalDeduct) * 100) / 100);
        if (refund > maxRefund) {
          throw new ApiError(400, cap > 0
            ? `实退金额（${refund} 元）不能超过实缴押金减扣款上限（${maxRefund} 元）`
            : '该生未缴押金，退款金额只能为 0');
        }
        let dormSnap = dep.dorm_snapshot || '';
        if (da) {
          const bn = Number(da.bed_no) || 0;
          const bedName = bn > 0 ? (normalizeBedNames(da.bed_names, da.beds)[bn - 1] || `${bn}号床`) : '';
          dormSnap = `${da.building} ${da.room}${bedName ? ' · ' + bedName : ''}`;
        }
        const nextReceiptSigned = c.body.receipt_signed !== undefined ? (c.body.receipt_signed ? 1 : 0) : (Number(dep.receipt_signed) || 0);
        const nextReceiptNote = c.body.receipt_note !== undefined ? String(c.body.receipt_note || '').trim().slice(0, 200) : (dep.receipt_note || '');
        const nextSign = signPng || (dep.sign_png || '');
        q.run(
          `UPDATE departures SET supplies_ok=1, refund=?, refund_note=?, refund_method=?, done=1, at=?, by=?,
             deduct_key=?, deduct_damage=?, deduct_supply=?, deduct_hygiene=?, inspect_json=?, receipt_signed=?, receipt_note=?,
             sign_png=?, dorm_snapshot=?
           WHERE student_id=?`,
          refund, refundNote, refundMethod, t, c.user.username,
          nextDeductKey, nextDeductDamage, nextDeductSupply, nextDeductHygiene, nextInspectJson, nextReceiptSigned, nextReceiptNote,
          nextSign, dormSnap, s.id
        );
        const action = `退还（原缴 ${dep0 ? dep0.amount : 0}${refundNote ? '，备注：' + refundNote : ''}）`;
        q.run('INSERT INTO fee_log(student_id,item,action,amount,method,at,by) VALUES(?,?,?,?,?,?,?)', s.id, '押金', action, refund, refundMethod || '押金退还', t, c.user.username);
        if (da) q.run('UPDATE dorm_assign SET active=0 WHERE id=?', da.id);
        q.run('UPDATE seat_assign SET active=0 WHERE student_id=? AND active=1', s.id);
        const heldCard = q.one("SELECT * FROM water_cards WHERE student_id=? AND status='issued'", s.id);
        if (heldCard) {
          q.run("UPDATE water_cards SET status='idle', student_id=NULL, returned_at=? WHERE id=?", t, heldCard.id);
          q.run(
            `INSERT INTO water_card_logs(card_id,card_no,campus,action,student_id,student_name,note,at,by)
             VALUES(?,?,?,?,?,?,?,?,?)`,
            heldCard.id, heldCard.card_no, heldCard.campus, '退卡回库', s.id, s.name, '离校自动退卡', t, c.user.username
          );
        }
        q.run(`UPDATE students SET status='已离校' WHERE id=?`, s.id);
      });
      c.emit('depart,students,dorms,classrooms,watercards,fees');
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
      const dsc = dormScopeSql(c.user, 'd', q);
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
      const dsc = dormScopeSql(c.user, 'd', q);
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
      const students = q.all(`SELECT id, name, sex, campus, class_name, status FROM students WHERE status IN ('在训','请假中','报到中')`)
        .filter(s => inScope(c.user, s.class_name, s.campus));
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
      const sc = scopeSql(c.user, 's.class_name', 's.campus');
      const exams = q.all(
        `SELECT DISTINCT sc.exam FROM scores sc JOIN students s ON s.id=sc.student_id ${sc.clause ? 'WHERE ' + sc.clause : ''} ORDER BY sc.exam`,
        ...sc.args
      ).map(e => e.exam);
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
      if (c.query.from !== undefined && String(c.query.from).trim() !== '' && !isValidDateStr(String(c.query.from).trim())) {
        throw new ApiError(400, '开始日期格式不对（需 YYYY-MM-DD）');
      }
      if (c.query.to !== undefined && String(c.query.to).trim() !== '' && !isValidDateStr(String(c.query.to).trim())) {
        throw new ApiError(400, '结束日期格式不对（需 YYYY-MM-DD）');
      }
      const fromD = c.query.from ? String(c.query.from).trim() : today();
      const toD = c.query.to ? String(c.query.to).trim() : fromD;
      const rStart = shDayRangeUtc(fromD);
      const rEnd = shDayRangeUtc(toD);
      const sc = scopeSql(c.user, 's.class_name');
      const cond = ['fl.at >= ?', 'fl.at < ?'];
      const args = [rStart.start, rEnd.end];
      if (sc.clause) { cond.push(sc.clause); args.push(...sc.args); }
      if (c.query.by) { cond.push('fl.by=?'); args.push(String(c.query.by)); }
      // 按 (student_id, item) 历史状态转移计算每条流水真实收支差额，避免重复登记/改登虚增与 2000 条截断失真
      const allHistArgs = [rEnd.end];
      const histCond = ['fl.at < ?'];
      if (sc.clause) { histCond.push(sc.clause); allHistArgs.push(...sc.args); }
      const byMethod = new Map();
      const byOperator = new Map();
      const byLogDelta = new Map();
      let totalInCents = 0;
      let totalRefundCents = 0;
      const addMap = (mp, k, inCents, refCents) => {
        const cur = mp.get(k) || { key: k, count: 0, in_cents: 0, refund_cents: 0 };
        cur.count += 1; cur.in_cents += inCents; cur.refund_cents += refCents;
        mp.set(k, cur);
      };
      const prevPaidMap = new Map(); // `${student_id}|${item}` -> cents (0 if unpaid)
      const histRows = q.all(
        `SELECT fl.id, fl.student_id, fl.item, fl.action, fl.amount, fl.at, fl.by,
                COALESCE(NULLIF(u.name,''), fl.by, '') AS by_name,
                COALESCE(NULLIF(fl.method,''), NULLIF(fs.method,''), '未填') AS method
         FROM fee_log fl
         JOIN students s ON s.id=fl.student_id
         LEFT JOIN fee_state fs ON fs.student_id=fl.student_id AND fs.item=fl.item
         LEFT JOIN users u ON u.username=fl.by
         WHERE ${histCond.join(' AND ')}
         ORDER BY fl.id ASC`,
        ...allHistArgs
      );
      const byFilter = c.query.by ? String(c.query.by) : '';
      let matchedTotal = 0;
      for (const l of histRows) {
        const act = String(l.action || '');
        const key = `${l.student_id}|${l.item}`;
        const cents = Math.round((Number(l.amount) || 0) * 100);
        const prevCents = prevPaidMap.get(key) || 0;
        const isRef = act.startsWith('退还');
        let deltaCents = 0;
        if (isRef) {
          deltaCents = 0;
        } else if (act === '登记未缴') {
          deltaCents = -prevCents;
          prevPaidMap.set(key, 0);
        } else if (act === '改支付方式') {
          deltaCents = 0;
        } else if (act.includes('已缴') || act === '改登') {
          deltaCents = cents - prevCents;
          prevPaidMap.set(key, cents);
        }
        const inWindow = l.at >= rStart.start && l.at < rEnd.end && (!byFilter || l.by === byFilter);
        if (!inWindow) continue;
        matchedTotal += 1;
        byLogDelta.set(l.id, isRef ? -cents : deltaCents);
        if (isRef) {
          totalRefundCents += cents;
          addMap(byMethod, l.method || '押金退还', 0, cents);
          addMap(byOperator, l.by_name || l.by || '未知', 0, cents);
        } else if (deltaCents !== 0) {
          totalInCents += deltaCents;
          addMap(byMethod, l.method || '未填', deltaCents, 0);
          addMap(byOperator, l.by_name || l.by || '未知', deltaCents, 0);
        }
      }
      const round2 = (cents) => Math.round(cents) / 100;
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
      const logs = (truncated ? logsRaw.slice(0, maxLogs) : logsRaw).map(l => ({
        ...l,
        delta: byLogDelta.has(l.id) ? round2(byLogDelta.get(l.id)) : 0,
      }));
      if (isExport(c)) {
        return exportOut(c, [
          ['时间(北京时间)', '学生', '班级', '项目', '动作', '方式', '快照金额', '净变动额', '经办人'],
          ...logs.map(l => [fmtDT(l.at), l.name, l.class_name || '未分班', l.item, l.action, l.method, l.amount, l.delta, l.by_name]),
        ], `收银对账_${fromD}_${toD}`, '收银流水', 'report.export');
      }
      return {
        from: fromD, to: toD,
        totalIn: round2(totalInCents),
        totalRefund: round2(totalRefundCents),
        net: round2(totalInCents - totalRefundCents),
        byMethod: [...byMethod.values()].map(x => ({ key: x.key, count: x.count, in_sum: round2(x.in_cents), refund_sum: round2(x.refund_cents) })),
        byOperator: [...byOperator.values()].map(x => ({ key: x.key, count: x.count, in_sum: round2(x.in_cents), refund_sum: round2(x.refund_cents) })),
        logs: logs.slice(0, 500),
        logs_total: matchedTotal,
        logs_truncated: matchedTotal > 500,
        truncated,
        limit: maxLogs,
      };
    }},

    { m: 'GET', p: '/api/report/supplies', perm: 'report.view', h: (c) => {
      const campusQ = String(c.query.campus || '').trim();
      if (campusQ && campusQ !== '__none__' && !campusInScope(c.user, campusQ, q)) {
        throw new ApiError(403, `校区「${campusQ}」不在你的数据范围内`);
      }
      const sc = scopeSql(c.user, 's.class_name', 's.campus');
      const stuCond = [];
      const stuArgs = [];
      if (campusQ === '__none__') stuCond.push("s.campus=''");
      else if (campusQ) { stuCond.push('s.campus=?'); stuArgs.push(campusQ); }
      if (sc.clause) { stuCond.push(sc.clause); stuArgs.push(...sc.args); }
      const sw = stuCond.length ? 'WHERE ' + stuCond.join(' AND ') : '';
      const activeWhere = sw ? sw + " AND s.status!='已离校'" : "WHERE s.status!='已离校'";
      const activeByCampus = new Map(
        q.all(`SELECT COALESCE(s.campus,'') AS campus, COUNT(*) AS n FROM students s ${activeWhere} GROUP BY COALESCE(s.campus,'')`, ...stuArgs)
          .map(r => [String(r.campus || ''), Number(r.n) || 0])
      );
      const activeTotal = [...activeByCampus.values()].reduce((a, b) => a + b, 0);
      const csSup = campusScopeSql(c.user, 'sc.campus', q);
      const catWherePartsSup = [];
      const catArgsSup = [];
      if (campusQ === '__none__') catWherePartsSup.push("sc.campus=''");
      else if (campusQ) { catWherePartsSup.push('sc.campus=?'); catArgsSup.push(campusQ); }
      if (csSup.clause) { catWherePartsSup.push(csSup.clause); catArgsSup.push(...csSup.args); }
      const catWhereSup = catWherePartsSup.length ? 'AND ' + catWherePartsSup.join(' AND ') : '';
      const supRows = q.all(
        `SELECT sc.id, sc.campus, sc.name, sc.stock, sc.min_stock, sc.unit,
                SUM(CASE WHEN ss.status='已领' AND ss.s_status!='已离校' THEN 1 ELSE 0 END) AS got,
                SUM(CASE WHEN ss.status='缺' AND ss.s_status!='已离校' THEN 1 ELSE 0 END) AS lack,
                SUM(CASE WHEN ss.status='已还' THEN 1 ELSE 0 END) AS ret
         FROM supplies_catalog sc
         LEFT JOIN (
           SELECT ss.*, s.status AS s_status, COALESCE(s.campus,'') AS s_campus
           FROM supply_state ss JOIN students s ON s.id=ss.student_id ${sw}
         ) ss ON ss.item_id=sc.id AND ss.s_campus=COALESCE(sc.campus,'')
         WHERE sc.archived=0 ${catWhereSup}
         GROUP BY sc.id ORDER BY sc.campus, sc.id`,
        ...stuArgs, ...catArgsSup
      ).map(r => {
        const stock = Number(r.stock) || 0;
        const min_stock = Number(r.min_stock) || 0;
        const campActive = activeByCampus.get(String(r.campus || '')) || 0;
        return {
          id: r.id, campus: r.campus || '', name: r.name, stock, min_stock, unit: r.unit || '件',
          low_stock: isLowStock({ stock, min_stock }),
          got: r.got || 0, lack: r.lack || 0, ret: r.ret || 0,
          unissued: Math.max(0, campActive - (r.got || 0) - (r.lack || 0)),
        };
      });
      const csBook = campusScopeSql(c.user, 'bc.campus', q);
      const catWherePartsBook = [];
      const catArgsBook = [];
      if (campusQ === '__none__') catWherePartsBook.push("bc.campus=''");
      else if (campusQ) { catWherePartsBook.push('bc.campus=?'); catArgsBook.push(campusQ); }
      if (csBook.clause) { catWherePartsBook.push(csBook.clause); catArgsBook.push(...csBook.args); }
      const catWhereBook = catWherePartsBook.length ? 'AND ' + catWherePartsBook.join(' AND ') : '';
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
      if (c.query.from !== undefined && String(c.query.from).trim() !== '') {
        if (!isValidDateStr(String(c.query.from).trim())) throw new ApiError(400, '开始日期格式不对（需 YYYY-MM-DD）');
        cond.push('a.at >= ?');
        args.push(shDayRangeUtc(String(c.query.from).trim()).start);
      }
      if (c.query.to !== undefined && String(c.query.to).trim() !== '') {
        if (!isValidDateStr(String(c.query.to).trim())) throw new ApiError(400, '结束日期格式不对（需 YYYY-MM-DD）');
        cond.push('a.at < ?');
        args.push(shDayRangeUtc(String(c.query.to).trim()).end);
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

    // ---- 4 套乐恩标准表导出/打印 ----
    { m: 'GET', p: '/api/export/dorm-sheet', perm: ['report.view', 'dorm.view', 'dorm.assign', 'dorm.manage'], h: (c) => {
      const cfg = getSettings(q);
      const campusQ = String(c.query.campus || '').trim();
      const bldQ = String(c.query.building || '').trim();
      const sexQ = (c.query.sex === '男' || c.query.sex === '女') ? c.query.sex : '';
      const dsc = dormScopeSql(c.user, 'd', q);
      const cond = [];
      const args = [];
      if (campusQ === '__none__') cond.push("d.campus=''");
      else if (campusQ) { cond.push('d.campus=?'); args.push(campusQ); }
      if (bldQ) { cond.push('d.building=?'); args.push(bldQ); }
      if (sexQ) { cond.push('d.sex=?'); args.push(sexQ); }
      if (dsc.clause) { cond.push(dsc.clause); args.push(...dsc.args); }
      const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
      const dorms = q.all(
        `SELECT d.*, COALESCE(cl.name, '') AS class_name, COALESCE(kh.name, '') AS key_holder_name,
                COALESCE(kh.class_name, '') AS key_holder_class, COALESCE(kh.campus, '') AS key_holder_campus
         FROM dorms d
         LEFT JOIN classes cl ON cl.id=d.class_id
         LEFT JOIN students kh ON kh.id=d.key_holder_id
         ${where} ORDER BY d.campus, d.building, d.floor, d.room`,
        ...args
      );
      const occAll = q.all(
        `SELECT da.dorm_id, da.bed_no, da.student_id, da.at, da.by,
                COALESCE(NULLIF(u.name,''), da.by, '') AS assign_by_name,
                s.name, s.report_no, s.sex, s.campus, s.class_name, s.status,
                COALESCE(dp.done, 0) AS depart_done,
                COALESCE(dp.at, '') AS depart_at,
                COALESCE(NULLIF(ud.name,''), dp.by, '') AS depart_by_name,
                COALESCE(dp.receipt_note, '') AS depart_note
         FROM dorm_assign da
         JOIN students s ON s.id=da.student_id
         LEFT JOIN users u ON u.username=da.by
         LEFT JOIN departures dp ON dp.student_id=s.id
         LEFT JOIN users ud ON ud.username=dp.by
         WHERE da.active=1
         ORDER BY da.dorm_id, da.bed_no, s.name`
      );
      const occMap = new Map();
      for (const o of occAll) {
        if (!inScope(c.user, o.class_name, o.campus)) continue;
        let list = occMap.get(o.dorm_id);
        if (!list) { list = []; occMap.set(o.dorm_id, list); }
        list.push(o);
      }
      const rooms = dorms.map(d => {
        const bedNames = normalizeBedNames(d.bed_names, d.beds);
        const occ = occMap.get(d.id) || [];
        const byBed = new Map();
        const extra = [];
        for (const o of occ) {
          const bn = Number(o.bed_no) || 0;
          if (bn >= 1 && bn <= bedNames.length && !byBed.has(bn)) byBed.set(bn, o);
          else extra.push(o);
        }
        const rows = bedNames.map((bnLabel, idx) => {
          const bn = idx + 1;
          const o = byBed.get(bn) || extra.shift() || null;
          return {
            bed_no: bn,
            bed_name: bnLabel,
            report_no: o ? (o.report_no || '') : '',
            name: o ? o.name : '',
            class_name: o ? (o.class_name || '') : '',
            assign_by_name: o ? (o.assign_by_name || '') : '',
            depart_status: o ? (o.depart_done ? '已退宿' : (o.status === '离校办理中' ? '办理中' : '')) : '',
            depart_by_name: o ? (o.depart_by_name || '') : '',
            note: o ? (o.depart_note || '') : '',
          };
        });
        const kLogs = q.all(
          `SELECT kl.action, kl.key_code, kl.deduct_amount, kl.at,
                  COALESCE(sf.name,'') AS from_student_name, COALESCE(sf.class_name,'') AS from_class, COALESCE(sf.campus,'') AS from_campus,
                  COALESCE(st.name,'') AS to_student_name, COALESCE(st.class_name,'') AS to_class, COALESCE(st.campus,'') AS to_campus,
                  COALESCE(NULLIF(u.name,''), kl.by, '') AS by_name
           FROM dorm_key_logs kl
           LEFT JOIN students sf ON sf.id=kl.from_student_id
           LEFT JOIN students st ON st.id=kl.to_student_id
           LEFT JOIN users u ON u.username=kl.by
           WHERE kl.dorm_id=? ORDER BY kl.id DESC LIMIT 5`,
          d.id
        ).map(kl => ({
          action: kl.action, key_code: kl.key_code, deduct_amount: kl.deduct_amount, at: kl.at, by_name: kl.by_name,
          from_student_name: (!kl.from_student_name || inScope(c.user, kl.from_class, kl.from_campus)) ? kl.from_student_name : '他班学员',
          to_student_name: (!kl.to_student_name || inScope(c.user, kl.to_class, kl.to_campus)) ? kl.to_student_name : '他班学员',
        }));
        const holderInScope = !d.key_holder_id || inScope(c.user, d.key_holder_class, d.key_holder_campus);
        return {
          id: d.id, campus: d.campus || '', building: d.building, floor: d.floor, room: d.room,
          sex: d.sex, beds: d.beds, class_name: d.class_name || '混合',
          key_code: d.key_code || '', key_holder_id: holderInScope ? (d.key_holder_id || null) : null,
          key_holder_name: holderInScope ? (d.key_holder_name || '') : '他班学员', key_status: d.key_status || 'idle',
          key_updated_at: d.key_updated_at || '', key_updated_by: d.key_updated_by || '',
          key_logs: kLogs,
          rows,
        };
      });
      if (isExport(c)) {
        const keyTxt = { idle: '未领', held: '保管中', returned: '已归还', lost: '已丢失' };
        const flat = [['校区', '楼栋', '楼层', '宿舍号', '性别', '归属班级', '钥匙/锁编号', '钥匙状态', '钥匙保管人', '床位', '报到号', '姓名', '班级', '分配老师', '退宿状态', '退宿办理老师', '备注']];
        for (const rm of rooms) {
          for (const br of rm.rows) {
            flat.push([
              rm.campus || '未归属', rm.building, rm.floor, rm.room, rm.sex, rm.class_name,
              rm.key_code, keyTxt[rm.key_status] || rm.key_status, rm.key_holder_name,
              br.bed_name, br.report_no, br.name, br.class_name, br.assign_by_name,
              br.depart_status, br.depart_by_name, br.note,
            ]);
          }
        }
        const sexLabel = sexQ ? `${sexQ}生` : '';
        return exportOut(c, flat, `${sexLabel}宿舍分配表_${today()}`, `${sexLabel}宿舍分配表`, 'report.export');
      }
      const sexLabel = sexQ ? `${sexQ}生` : '';
      return {
        title: `${cfg.org_name || '乐恩学校'}${sexLabel}宿舍分配表`,
        org_name: cfg.org_name || '乐恩学校',
        camp_name: cfg.camp_name || '办公系统',
        sex: sexQ,
        key_lost_fee: Number(cfg.key_lost_fee) || 10,
        generated_at: now(),
        rooms,
      };
    }},

    { m: 'GET', p: '/api/export/handover-sheet', perm: ['report.view', 'depart.process', 'dorm.view', 'dorm.assign'], h: (c) => {
      const cfg = getSettings(q);
      const campusQ = String(c.query.campus || '').trim();
      const bldQ = String(c.query.building || '').trim();
      const sexQ = (c.query.sex === '男' || c.query.sex === '女') ? c.query.sex : '';
      const dsc = dormScopeSql(c.user, 'd', q);
      const cond = [];
      const args = [];
      if (campusQ === '__none__') cond.push("d.campus=''");
      else if (campusQ) { cond.push('d.campus=?'); args.push(campusQ); }
      if (bldQ) { cond.push('d.building=?'); args.push(bldQ); }
      if (sexQ) { cond.push('d.sex=?'); args.push(sexQ); }
      if (dsc.clause) { cond.push(dsc.clause); args.push(...dsc.args); }
      const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
      const dorms = q.all(
        `SELECT d.*, COALESCE(kh.name, '') AS key_holder_name,
                COALESCE(kh.class_name, '') AS key_holder_class, COALESCE(kh.campus, '') AS key_holder_campus
         FROM dorms d LEFT JOIN students kh ON kh.id=d.key_holder_id
         ${where} ORDER BY d.campus, d.building, d.floor, d.room`,
        ...args
      );
      const keyTxt = { idle: '未领', held: '保管中', returned: '已归还', lost: '已丢失' };
      const rooms = dorms.map(d => {
        const latestDep = q.one(
          `SELECT dp.inspect_json, dp.clean_note, dp.at, s.name AS student_name, s.class_name, s.campus
           FROM dorm_assign da
           JOIN departures dp ON dp.student_id=da.student_id
           JOIN students s ON s.id=da.student_id
           WHERE da.dorm_id=?
           ORDER BY dp.at DESC, da.id DESC LIMIT 1`,
          d.id
        );
        const depInScope = !latestDep || inScope(c.user, latestDep.class_name, latestDep.campus);
        const holderInScope = !d.key_holder_id || inScope(c.user, d.key_holder_class, d.key_holder_campus);
        const inspect = depInScope ? parseInspect(latestDep ? latestDep.inspect_json : '{}') : parseInspect('{}');
        const noteParts = [];
        if (depInScope) {
          for (const it of INSPECT_ITEMS) {
            if (!inspect[it.k].ok) {
              noteParts.push(`${it.label}:${inspect[it.k].note || '异常'}${inspect[it.k].deduct > 0 ? `(扣${inspect[it.k].deduct}元)` : ''}`);
            }
          }
          if (latestDep && latestDep.clean_note) noteParts.push(latestDep.clean_note);
        }
        return {
          id: d.id, campus: d.campus || '', building: d.building, floor: d.floor, room: d.room,
          sex: d.sex, key_code: d.key_code || '', key_status: d.key_status || 'idle',
          key_status_label: keyTxt[d.key_status || 'idle'] || d.key_status,
          key_holder_name: holderInScope ? (d.key_holder_name || '') : '他班学员',
          inspect,
          note: noteParts.join('；'),
          last_checked_at: depInScope && latestDep ? latestDep.at : '',
        };
      });
      if (isExport(c)) {
        const fmtIt = (obj) => (obj.ok ? '正常' : (`异常${obj.deduct > 0 ? `(扣${obj.deduct})` : ''}${obj.note ? ':' + obj.note : ''}`));
        const flat = [
          ['校区', '楼栋', '楼层', '宿舍号', '性别', ...INSPECT_ITEMS.map(x => x.label), '钥匙编号', '钥匙状态', '保管人', '备注'],
          ...rooms.map(r => [
            r.campus || '未归属', r.building, r.floor, r.room, r.sex,
            ...INSPECT_ITEMS.map(it => fmtIt(r.inspect[it.k])),
            r.key_code, r.key_status_label, r.key_holder_name, r.note,
          ]),
        ];
        const sexLabel = sexQ ? `${sexQ}生` : '';
        return exportOut(c, flat, `${sexLabel}宿舍交接清单_${today()}`, `${sexLabel}宿舍交接清单`, 'report.export');
      }
      const sexLabel = sexQ ? `${sexQ}生` : '';
      return {
        title: `${cfg.org_name || '乐恩学校'}${sexLabel}宿舍交接清单`,
        org_name: cfg.org_name || '乐恩学校',
        camp_name: cfg.camp_name || '办公系统',
        sex: sexQ,
        inspect_items: INSPECT_ITEMS,
        key_lost_fee: Number(cfg.key_lost_fee) || 10,
        generated_at: now(),
        rooms,
      };
    }},

    { m: 'GET', p: '/api/export/camp-roster', perm: ['report.view', 'student.view'], h: (c) => {
      const cfg = getSettings(q);
      const sc = scopeSql(c.user, 's.class_name', 's.campus');
      const cond = [];
      const args = [];
      if (c.query.campus === '__none__') cond.push("(s.campus='' OR s.campus IS NULL)");
      else if (c.query.campus) { cond.push('s.campus=?'); args.push(String(c.query.campus)); }
      if (c.query.class_name) { cond.push('s.class_name=?'); args.push(String(c.query.class_name)); }
      if (c.query.status) { cond.push('s.status=?'); args.push(String(c.query.status)); }
      if (sc.clause) { cond.push(sc.clause); args.push(...sc.args); }
      const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
      const stus = q.all(
        `SELECT s.id, s.report_no, s.course_type, s.name, s.sex, s.ethnicity, s.school, s.orig_major, s.grade,
                s.major, s.source_class, s.recruit_director, s.lodging, s.room_type, s.lodging_fee_target, s.face_deposit, s.face_audit, s.extra_json,
                s.health_status, s.requests, s.phone, s.contact2_phone, s.campus, s.class_name,
                s.status, s.arrived_at, s.checkin_at, s.receipts_json, s.idcard,
                COALESCE(d.building || ' ' || d.room, '') AS dorm_room,
                COALESCE(da.bed_no, 0) AS bed_no, d.beds AS dorm_beds, d.bed_names AS dorm_bed_names,
                COALESCE(cr.name, '') AS classroom_name,
                COALESCE(cs.seat_no, '') AS seat_no,
                COALESCE(wc.card_no, '') AS water_card_no,
                COALESCE(dp.dorm_snapshot, '') AS dorm_snapshot,
                COALESCE(dp.done, 0) AS depart_done,
                COALESCE(dp.at, '') AS depart_at,
                COALESCE(dp.refund, 0) AS refund,
                COALESCE(dp.deduct_key, 0) AS deduct_key,
                COALESCE(dp.deduct_damage, 0) AS deduct_damage,
                COALESCE(dp.deduct_supply, 0) AS deduct_supply,
                COALESCE(dp.refund_note, '') AS refund_note,
                COALESCE(NULLIF(ud.name,''), dp.by, '') AS depart_by_name
         FROM students s
         LEFT JOIN dorm_assign da ON da.student_id=s.id AND da.active=1
         LEFT JOIN dorms d ON d.id=da.dorm_id
         LEFT JOIN seat_assign sa ON sa.student_id=s.id AND sa.active=1
         LEFT JOIN classroom_seats cs ON cs.id=sa.seat_id
         LEFT JOIN classrooms cr ON cr.id=sa.classroom_id
         LEFT JOIN water_cards wc ON wc.student_id=s.id AND wc.status='issued'
         LEFT JOIN departures dp ON dp.student_id=s.id
         LEFT JOIN users ud ON ud.username=dp.by
         ${where}
         ORDER BY s.campus, s.class_name, s.report_no, s.id ASC
         LIMIT 10000`,
        ...args
      );
      let customFields = [];
      try {
        customFields = q.all("SELECT key, label FROM student_fields WHERE is_builtin=0 AND rule != 'closed' ORDER BY sort_order ASC, id ASC");
      } catch {}
      const feeMap = new Map();
      const feeRows = stus.length
        ? q.all(
            `SELECT fs.student_id, fs.item, fs.amount, fs.paid
             FROM fee_state fs JOIN students s ON s.id=fs.student_id
             ${where}`,
            ...args
          )
        : [];
      for (const f of feeRows) {
        let m = feeMap.get(f.student_id);
        if (!m) { m = {}; feeMap.set(f.student_id, m); }
        m[f.item] = f.paid === 1 ? Number(f.amount) || 0 : 0;
      }
      const rows = stus.map(s => {
        const fm = feeMap.get(s.id) || {};
        const rc = parseReceipts(s.receipts_json);
        const rcParts = [];
        if (rc.deposit_receipt) rcParts.push('押金票据');
        if (rc.dorm_receipt) rcParts.push('住宿票据');
        if (rc.signed) rcParts.push(rc.promise_no ? `承诺书(${rc.promise_no})` : '已签承诺书');
        else if (rc.promise_no) rcParts.push(`承诺书(${rc.promise_no})`);
        const bn = Number(s.bed_no) || 0;
        const bedName = bn > 0 && s.dorm_room ? (normalizeBedNames(s.dorm_bed_names, s.dorm_beds)[bn - 1] || `${bn}号床`) : '';
        const dormLabel = s.dorm_room ? `${s.dorm_room}${bedName ? ' · ' + bedName : ''}` : (s.dorm_snapshot || '');
        const deductTotal = Math.round(((Number(s.deduct_key) || 0) + (Number(s.deduct_damage) || 0) + (Number(s.deduct_supply) || 0)) * 100) / 100;
        let extra = {};
        try { const parsed = JSON.parse(s.extra_json || '{}'); if (parsed && typeof parsed === 'object') extra = parsed; } catch {}
        return {
          id: s.id,
          report_no: s.report_no || '',
          course_type: s.course_type || '',
          name: s.name,
          sex: s.sex,
          ethnicity: s.ethnicity || '',
          school: s.school || '',
          orig_major: s.orig_major || '',
          grade: s.grade || '',
          major: s.major || '',
          lodging: s.lodging || '',
          room_type: s.room_type || '',
          face_deposit: Number(s.face_deposit) || 0,
          face_audit: s.face_audit || '',
          source_class: s.source_class || '',
          recruit_director: s.recruit_director || '',
          extra,
          fee_signup: fm['报名费'] || 0,
          fee_dorm: fm['住宿费'] || 0,
          fee_book: fm['书费'] || 0,
          fee_tuition: fm['学费'] || 0,
          fee_deposit: fm['押金'] || 0,
          health_status: s.health_status || '',
          arrived_at: fmtDT(s.arrived_at || s.checkin_at) || '',
          receipts_label: rcParts.join('/'),
          phone: s.phone || '',
          contact2_phone: s.contact2_phone || '',
          classroom_name: s.classroom_name || '',
          seat_no: s.seat_no || '',
          water_card_no: s.water_card_no || '',
          dorm_label: dormLabel,
          depart_at: s.depart_done ? (fmtDT(s.depart_at) || '') : '',
          refund: s.depart_done ? (Number(s.refund) || 0) : '',
          deduct_total: s.depart_done ? deductTotal : (deductTotal || ''),
          depart_by_name: s.depart_done ? (s.depart_by_name || '') : '',
          note: [s.requests, s.refund_note].filter(Boolean).join('；'),
          idcard_mask: s.idcard ? maskIdcard(s.idcard) : '',
        };
      });
      const headers = [
        '报到号', '座位号', '课型', '姓名', '性别', '民族', '学校', '原专业', '年级', '专业',
        '是否住宿', '房型', '面授定金', '面授审查',
        '报名费', '住宿费', '书费', '学费', '押金', '健康状况', '报到时间', '收据/签到',
        '学生电话', '家长电话', '教室', '宿舍床位', '水卡号', '离校时间', '公物押金退还', '扣款', '退宿经办人/备注',
        ...customFields.map(f => f.label),
        '班级（生源学校）', '招生主管',
      ];
      if (isExport(c)) {
        const flat = [
          headers,
          ...rows.map(r => [
            r.report_no, r.seat_no, r.course_type, r.name, r.sex, r.ethnicity, r.school, r.orig_major, r.grade, r.major,
            r.lodging, r.room_type, r.face_deposit, r.face_audit,
            r.fee_signup, r.fee_dorm, r.fee_book, r.fee_tuition, r.fee_deposit,
            r.health_status, r.arrived_at, r.receipts_label, r.phone, r.contact2_phone,
            r.classroom_name, r.dorm_label, r.water_card_no, r.depart_at, r.refund, r.deduct_total,
            [r.depart_by_name, r.note].filter(Boolean).join(' · '),
            ...customFields.map(f => String((r.extra && r.extra[f.key]) ?? '')),
            r.source_class, r.recruit_director,
          ]),
        ];
        return exportOut(c, flat, `集训营报到及离校总表_${today()}`, '报到离校总表', 'report.export');
      }
      return {
        title: `${cfg.org_name || '乐恩学校'}集训营报到及离校总表`,
        org_name: cfg.org_name || '乐恩学校',
        camp_name: cfg.camp_name || '办公系统',
        headers,
        generated_at: now(),
        rows,
      };
    }},

    { m: 'GET', p: '/api/export/bedding-summary', perm: ['report.view', 'depart.process', 'supply.record'], h: (c) => {
      const cfg = getSettings(q);
      const campusQ = String(c.query.campus || '').trim();
      if (campusQ && campusQ !== '__none__' && !campusInScope(c.user, campusQ, q)) {
        throw new ApiError(403, `校区「${campusQ}」不在你的数据范围内`);
      }
      const sc = scopeSql(c.user, 's.class_name', 's.campus');
      const stuCond = [];
      const stuArgs = [];
      if (campusQ === '__none__') stuCond.push("(s.campus='' OR s.campus IS NULL)");
      else if (campusQ) { stuCond.push('s.campus=?'); stuArgs.push(campusQ); }
      if (sc.clause) { stuCond.push(sc.clause); stuArgs.push(...sc.args); }
      const sw = stuCond.length ? 'WHERE ' + stuCond.join(' AND ') : '';
      const csCat = campusScopeSql(c.user, 'sc.campus', q);
      const catWhereParts = [];
      const catArgs = [];
      if (campusQ === '__none__') catWhereParts.push("sc.campus=''");
      else if (campusQ) { catWhereParts.push('sc.campus=?'); catArgs.push(campusQ); }
      if (csCat.clause) { catWhereParts.push(csCat.clause); catArgs.push(...csCat.args); }
      const catWhere = catWhereParts.length ? 'AND ' + catWhereParts.join(' AND ') : '';
      const items = q.all(
        `SELECT sc.id, sc.campus, sc.name, sc.stock, sc.unit,
                SUM(CASE WHEN s.sex='女' AND ss.status IN ('已领','已还') THEN 1 ELSE 0 END) AS issued_f,
                SUM(CASE WHEN s.sex='女' AND ss.status='已还' THEN 1 ELSE 0 END) AS returned_f,
                SUM(CASE WHEN s.sex='女' AND ss.status='缺' THEN 1 ELSE 0 END) AS lack_f,
                SUM(CASE WHEN s.sex='男' AND ss.status IN ('已领','已还') THEN 1 ELSE 0 END) AS issued_m,
                SUM(CASE WHEN s.sex='男' AND ss.status='已还' THEN 1 ELSE 0 END) AS returned_m,
                SUM(CASE WHEN s.sex='男' AND ss.status='缺' THEN 1 ELSE 0 END) AS lack_m
         FROM supplies_catalog sc
         LEFT JOIN (
           SELECT ss.*, s.sex FROM supply_state ss JOIN students s ON s.id=ss.student_id ${sw}
         ) ss ON ss.item_id=sc.id
         LEFT JOIN students s ON s.id=ss.student_id
         WHERE sc.archived=0 ${catWhere}
         GROUP BY sc.id ORDER BY sc.campus, sc.id`,
        ...stuArgs, ...catArgs
      ).map(r => {
        const issuedF = Number(r.issued_f) || 0;
        const retF = Number(r.returned_f) || 0;
        const lackF = Number(r.lack_f) || 0;
        const issuedM = Number(r.issued_m) || 0;
        const retM = Number(r.returned_m) || 0;
        const lackM = Number(r.lack_m) || 0;
        return {
          id: r.id, campus: r.campus || '', name: r.name, stock: Number(r.stock) || 0, unit: r.unit || '件',
          issued_f: issuedF, returned_f: retF, unreturned_f: Math.max(0, issuedF - retF), lack_f: lackF,
          issued_m: issuedM, returned_m: retM, unreturned_m: Math.max(0, issuedM - retM), lack_m: lackM,
          issued_total: issuedF + issuedM, returned_total: retF + retM, unreturned_total: Math.max(0, (issuedF + issuedM) - (retF + retM)), lack_total: lackF + lackM,
        };
      });
      const sum = (k) => items.reduce((a, r) => a + (Number(r[k]) || 0), 0);
      const summary = [
        { label: '女生宿舍', issued: sum('issued_f'), returned: sum('returned_f'), unreturned: sum('unreturned_f'), lack: sum('lack_f') },
        { label: '男生宿舍', issued: sum('issued_m'), returned: sum('returned_m'), unreturned: sum('unreturned_m'), lack: sum('lack_m') },
        { label: '合计', issued: sum('issued_total'), returned: sum('returned_total'), unreturned: sum('unreturned_total'), lack: sum('lack_total'), stock: sum('stock') },
      ];
      if (isExport(c)) {
        const flat = [
          ['分区', '校区', '物资名称', '单位', '累计发放', '已收回', '未收回', '缺项', '剩余库存'],
          ...items.map(r => ['女生宿舍', r.campus || '未归属', r.name, r.unit, r.issued_f, r.returned_f, r.unreturned_f, r.lack_f, '']),
          ...items.map(r => ['男生宿舍', r.campus || '未归属', r.name, r.unit, r.issued_m, r.returned_m, r.unreturned_m, r.lack_m, '']),
          ...items.map(r => ['合计', r.campus || '未归属', r.name, r.unit, r.issued_total, r.returned_total, r.unreturned_total, r.lack_total, r.stock]),
        ];
        return exportOut(c, flat, `宿舍物资汇总表_${today()}`, '物资汇总', 'report.export');
      }
      return {
        title: `${cfg.org_name || '乐恩学校'}宿舍物资汇总表`,
        org_name: cfg.org_name || '乐恩学校',
        camp_name: cfg.camp_name || '办公系统',
        generated_at: now(),
        summary,
        items,
      };
    }},
  ];
};
