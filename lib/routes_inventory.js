'use strict';
// 路由组六：统一库管中心 — 办公物资借还台账 + 水卡库与 ID 读卡器采集
const {
  ApiError,
  now,
  intId,
  scopeOf,
  inScope,
  campusInScope,
  campusScopeSql,
  assertStudentInScope,
  getStudentScoped,
  assertFeePaidOrOverride,
  assertSameCampus,
  isValidDateStr,
} = require('./util');

const CARD_NO_RE = /^[A-Za-z0-9_-]{2,40}$/;

function normCampus(raw) {
  return String(raw || '').trim().slice(0, 40);
}

// 统一复用 lib/util.js 的 Fail-Closed 校区推导校验（覆盖 type:'classes' 与仅配楼栋/宿舍的 custom 范围）
function assertCampusScope(user, campus, q) {
  if (!campusInScope(user, campus, q)) {
    throw new ApiError(403, `校区「${campus || '未归属'}」不在你的数据范围内`);
  }
}

function campusSql(user, col = 'campus', q) {
  return campusScopeSql(user, col, q);
}

function cleanCardNo(raw) {
  return String(raw ?? '').trim();
}

function parseCardActionLabel(action) {
  if (action === 'lost') return '挂失';
  if (action === 'damaged') return '报废';
  if (action === 'restore') return '恢复可用';
  return action;
}

module.exports = (D) => {
  const { q, audit } = D;

  const hasPerm = (user, key) => !!user && (user._system || (Array.isArray(user.perms) && user.perms.includes(key)));

  const logOffice = (item, action, delta, before, after, extra = {}) => {
    q.run(
      `INSERT INTO office_logs(item_id,item_name,campus,action,delta,stock_before,stock_after,loan_id,borrower_name,note,at,by)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      item.id, String(item.name || ''), String(item.campus || ''),
      String(action || ''), Number(delta) || 0,
      Number(before) || 0, Number(after) || 0,
      extra.loan_id || null, String(extra.borrower_name || '').slice(0, 60),
      String(extra.note || '').slice(0, 200),
      extra.at || now(), String(extra.by || '')
    );
  };

  const logCard = (card, action, extra = {}) => {
    q.run(
      `INSERT INTO water_card_logs(card_id,card_no,campus,action,student_id,student_name,note,at,by)
       VALUES(?,?,?,?,?,?,?,?,?)`,
      card.id, String(card.card_no || ''), String(card.campus || ''),
      String(action || ''),
      extra.student_id || null, String(extra.student_name || '').slice(0, 60),
      String(extra.note || '').slice(0, 200),
      extra.at || now(), String(extra.by || '')
    );
  };

  return [
    // ================= 办公物资借还 =================
    { m: 'GET', p: '/api/office/list', perm: ['office.manage', 'office.loan', 'report.view'], h: (c) => {
      const campusQ = c.query.campus !== undefined ? String(c.query.campus).trim() : '';
      const includeArchived = c.query.include_archived === '1';
      if (campusQ && campusQ !== '__none__') assertCampusScope(c.user, campusQ, q);

      const csItem = campusSql(c.user, 'o.campus', q);
      const itemCond = [];
      const itemArgs = [];
      if (campusQ === '__none__') itemCond.push("(o.campus='' OR o.campus IS NULL)");
      else if (campusQ) { itemCond.push('o.campus=?'); itemArgs.push(campusQ); }
      if (!includeArchived) itemCond.push('o.archived=0');
      if (csItem.clause) { itemCond.push(csItem.clause); itemArgs.push(...csItem.args); }
      const itemWhere = itemCond.length ? 'WHERE ' + itemCond.join(' AND ') : '';

      const items = q.all(
        `SELECT o.*,
                COALESCE((SELECT SUM(l.qty - l.returned_qty) FROM office_loans l WHERE l.item_id=o.id AND l.status='borrowed'), 0) AS borrowed_qty
         FROM office_supplies o
         ${itemWhere}
         ORDER BY o.archived ASC, o.campus ASC, o.id DESC`,
        ...itemArgs
      ).map(it => {
        const stock = Number(it.stock) || 0;
        const minStock = Number(it.min_stock) || 0;
        const borrowedQty = Number(it.borrowed_qty) || 0;
        return {
          ...it,
          stock,
          total_in: Number(it.total_in) || 0,
          min_stock: minStock,
          archived: Number(it.archived) || 0,
          borrowed_qty: borrowedQty,
          low_stock: !it.archived && minStock > 0 && stock <= minStock,
        };
      });

      const csLoan = campusSql(c.user, 'l.campus', q);
      const loanCond = [];
      const loanArgs = [];
      if (campusQ === '__none__') loanCond.push("(l.campus='' OR l.campus IS NULL)");
      else if (campusQ) { loanCond.push('l.campus=?'); loanArgs.push(campusQ); }
      if (csLoan.clause) { loanCond.push(csLoan.clause); loanArgs.push(...csLoan.args); }
      const loanWhere = loanCond.length ? 'WHERE ' + loanCond.join(' AND ') : '';

      const loans = q.all(
        `SELECT l.*,
                COALESCE(NULLIF(o.name, ''), (SELECT lg2.item_name FROM office_logs lg2 WHERE lg2.loan_id=l.id AND lg2.item_name!='' ORDER BY lg2.id DESC LIMIT 1), '已删除物资') AS item_name,
                COALESCE(o.unit, '件') AS unit,
                COALESCE(NULLIF(ub.name,''), l.by, '') AS by_name,
                COALESCE(NULLIF(ur.name,''), l.return_by, '') AS return_by_name
         FROM office_loans l
         LEFT JOIN office_supplies o ON o.id=l.item_id
         LEFT JOIN users ub ON ub.username=l.by
         LEFT JOIN users ur ON ur.username=l.return_by
         ${loanWhere}
         ORDER BY CASE WHEN l.status='borrowed' THEN 0 ELSE 1 END, l.id DESC
         LIMIT 500`,
        ...loanArgs
      ).map(l => ({
        ...l,
        qty: Number(l.qty) || 0,
        returned_qty: Number(l.returned_qty) || 0,
        remaining_qty: Math.max(0, (Number(l.qty) || 0) - (Number(l.returned_qty) || 0)),
      }));

      const csLog = campusSql(c.user, 'lg.campus', q);
      const logCond = [];
      const logArgs = [];
      if (campusQ === '__none__') logCond.push("(lg.campus='' OR lg.campus IS NULL)");
      else if (campusQ) { logCond.push('lg.campus=?'); logArgs.push(campusQ); }
      if (csLog.clause) { logCond.push(csLog.clause); logArgs.push(...csLog.args); }
      const logWhere = logCond.length ? 'WHERE ' + logCond.join(' AND ') : '';

      const logs = q.all(
        `SELECT lg.*, COALESCE(NULLIF(u.name,''), lg.by, '') AS by_name
         FROM office_logs lg
         LEFT JOIN users u ON u.username=lg.by
         ${logWhere}
         ORDER BY lg.id DESC
         LIMIT 100`,
        ...logArgs
      );

      const staff = q.all(
        `SELECT u.id, COALESCE(NULLIF(u.name,''), u.username) AS name, COALESCE(p.name, '') AS position
         FROM users u LEFT JOIN positions p ON p.id=u.position_id
         WHERE u.status='active' ORDER BY name ASC, u.id ASC`
      );

      const activeLoans = loans.filter(l => l.status === 'borrowed' && l.remaining_qty > 0);
      const summary = {
        total_items: items.filter(i => !i.archived).length,
        low_stock: items.filter(i => i.low_stock).length,
        active_loans: activeLoans.length,
        active_qty: activeLoans.reduce((sum, l) => sum + l.remaining_qty, 0),
      };

      return { items, loans, logs, staff, summary };
    }},

    { m: 'POST', p: '/api/office/save', perm: 'office.manage', audit: '办公物资维护', h: (c) => {
      const name = String(c.body.name || '').trim().slice(0, 60);
      if (!name) throw new ApiError(400, '办公物资名称必填');
      const campus = normCampus(c.body.campus);
      assertCampusScope(c.user, campus, q);
      const unit = String(c.body.unit || '件').trim().slice(0, 12) || '件';
      let minStock = 0;
      if (c.body.min_stock !== undefined && c.body.min_stock !== null && c.body.min_stock !== '') {
        const ms = Number(c.body.min_stock);
        if (!Number.isInteger(ms) || ms < 0 || ms > 100000) {
          throw new ApiError(400, '预警库存必须为 0-100000 的整数');
        }
        minStock = ms;
      }
      const note = String(c.body.note || '').trim().slice(0, 200);
      const archived = c.body.archived ? 1 : 0;
      const t = now();
      let savedId = null;

      D.tx(() => {
        if (c.body.id !== undefined && c.body.id !== null && c.body.id !== '') {
          const id = intId(c.body.id);
          const old = id ? q.one('SELECT * FROM office_supplies WHERE id=?', id) : null;
          if (!old) throw new ApiError(404, '找不到该办公物资');
          assertCampusScope(c.user, old.campus, q);
          try {
            q.run(
              'UPDATE office_supplies SET campus=?, name=?, unit=?, min_stock=?, note=?, archived=? WHERE id=?',
              campus, name, unit, minStock, note, c.body.archived !== undefined ? archived : old.archived, old.id
            );
          } catch (e) {
            if (/UNIQUE/i.test(String(e.message))) throw new ApiError(409, '该校区已存在同名办公物资');
            throw e;
          }
          if (old.campus !== campus) {
            q.run('UPDATE office_loans SET campus=? WHERE item_id=?', campus, old.id);
            q.run('UPDATE office_logs SET campus=? WHERE item_id=?', campus, old.id);
          }
          savedId = old.id;
        } else {
          let initStock = 0;
          if (c.body.stock !== undefined && c.body.stock !== null && c.body.stock !== '') {
            const st = Number(c.body.stock);
            if (!Number.isInteger(st) || st < 0 || st > 1000000) {
              throw new ApiError(400, '初始库存必须为 0-1000000 的整数');
            }
            initStock = st;
          }
          try {
            const r = q.run(
              `INSERT INTO office_supplies(campus,name,unit,stock,total_in,min_stock,archived,note,created_at,created_by)
               VALUES(?,?,?,?,?,?,?,?,?,?)`,
              campus, name, unit, initStock, initStock, minStock, 0, note, t, c.user.username
            );
            savedId = Number(r.lastInsertRowid);
          } catch (e) {
            if (/UNIQUE/i.test(String(e.message))) throw new ApiError(409, '该校区已存在同名办公物资');
            throw e;
          }
          if (initStock > 0) {
            logOffice(
              { id: savedId, name, campus },
              '入库', initStock, 0, initStock,
              { note: note || '初始建档入库', at: t, by: c.user.username }
            );
          }
        }
      });

      const item = q.one('SELECT * FROM office_supplies WHERE id=?', savedId);
      c.emit('office');
      return { ok: true, id: savedId, item };
    }},

    { m: 'POST', p: '/api/office/stock', perm: 'office.manage', audit: '办公物资出入库', h: (c) => {
      const id = intId(c.body.item_id);
      const item = id ? q.one('SELECT * FROM office_supplies WHERE id=?', id) : null;
      if (!item) throw new ApiError(404, '找不到该办公物资');
      assertCampusScope(c.user, item.campus, q);
      const mode = String(c.body.mode || '').trim();
      if (!['in', 'out', 'set'].includes(mode)) throw new ApiError(400, '操作类型无效（in/out/set）');
      const qtyRaw = Number(c.body.qty);
      if (!Number.isInteger(qtyRaw) || qtyRaw < 0 || qtyRaw > 1000000) {
        throw new ApiError(400, '数量必须为 0-1000000 的整数');
      }
      if ((mode === 'in' || mode === 'out') && qtyRaw <= 0) {
        throw new ApiError(400, '出入库数量必须大于 0');
      }
      const note = String(c.body.note || '').trim().slice(0, 200);
      const t = now();
      let before = 0, after = 0, delta = 0;

      D.tx(() => {
        const cur = q.one('SELECT * FROM office_supplies WHERE id=?', item.id);
        before = Number(cur.stock) || 0;
        if (mode === 'in') {
          delta = qtyRaw;
          after = before + qtyRaw;
          q.run('UPDATE office_supplies SET stock=?, total_in=total_in+? WHERE id=?', after, qtyRaw, cur.id);
          logOffice(cur, '入库', delta, before, after, { note, at: t, by: c.user.username });
        } else if (mode === 'out') {
          delta = -qtyRaw;
          after = before - qtyRaw;
          if (after < 0) throw new ApiError(400, `可用库存不足（当前 ${before} ${cur.unit}，无法出库 ${qtyRaw}）`);
          q.run('UPDATE office_supplies SET stock=? WHERE id=?', after, cur.id);
          logOffice(cur, '出库', delta, before, after, { note, at: t, by: c.user.username });
        } else {
          after = qtyRaw;
          delta = after - before;
          q.run('UPDATE office_supplies SET stock=? WHERE id=?', after, cur.id);
          logOffice(cur, '盘点调整', delta, before, after, { note, at: t, by: c.user.username });
        }
      });

      c.emit('office');
      return { ok: true, stock_before: before, stock_after: after, delta };
    }},

    { m: 'POST', p: '/api/office/delete', perm: 'office.manage', audit: '办公物资删除', h: (c) => {
      const id = intId(c.body.id || c.body.item_id);
      const item = id ? q.one('SELECT * FROM office_supplies WHERE id=?', id) : null;
      if (!item) throw new ApiError(404, '找不到该办公物资');
      assertCampusScope(c.user, item.campus, q);
      const activeLoan = q.one("SELECT COUNT(*) AS n FROM office_loans WHERE item_id=? AND status='borrowed'", item.id).n;
      if (activeLoan > 0) {
        throw new ApiError(400, `该物资仍有 ${activeLoan} 条未归还借用记录，请先归还后再删除`);
      }
      q.run('DELETE FROM office_supplies WHERE id=?', item.id);
      c.emit('office');
      return { ok: true };
    }},

    { m: 'POST', p: '/api/office/borrow', perm: 'office.loan', audit: '办公物资借用', h: (c) => {
      const id = intId(c.body.item_id);
      const item = id ? q.one('SELECT * FROM office_supplies WHERE id=?', id) : null;
      if (!item) throw new ApiError(404, '找不到该办公物资');
      assertCampusScope(c.user, item.campus, q);
      if (item.archived) throw new ApiError(400, '已归档物资不能借用');

      const borrowerUserId = intId(c.body.borrower_user_id) || null;
      let borrowerName = String(c.body.borrower_name || '').trim().slice(0, 60);
      if (borrowerUserId) {
        const u = q.one('SELECT id, username, name FROM users WHERE id=?', borrowerUserId);
        if (!u) throw new ApiError(404, '找不到所选员工');
        if (!borrowerName) borrowerName = String(u.name || u.username || '').trim().slice(0, 60);
      }
      if (!borrowerName) throw new ApiError(400, '请填写或选择借用人');

      const qty = Number(c.body.qty);
      if (!Number.isInteger(qty) || qty <= 0 || qty > 1000000) {
        throw new ApiError(400, '借用数量必须为正整数');
      }
      const dueAtRaw = String(c.body.due_at || '').trim().slice(0, 32);
      if (dueAtRaw && /^\d{4}-\d{2}-\d{2}$/.test(dueAtRaw) && !isValidDateStr(dueAtRaw)) {
        throw new ApiError(400, '预计归还日期无效');
      }
      const note = String(c.body.note || '').trim().slice(0, 200);
      const t = now();
      let loanId = null;

      D.tx(() => {
        const cur = q.one('SELECT * FROM office_supplies WHERE id=?', item.id);
        const before = Number(cur.stock) || 0;
        if (qty > before) throw new ApiError(400, `可用库存不足（当前 ${before} ${cur.unit}，申请借用 ${qty}）`);
        const after = before - qty;
        q.run('UPDATE office_supplies SET stock=? WHERE id=?', after, cur.id);
        const r = q.run(
          `INSERT INTO office_loans(item_id,campus,borrower_name,borrower_user_id,qty,returned_qty,status,borrow_at,due_at,note,by)
           VALUES(?,?,?,?,?,0,'borrowed',?,?,?,?)`,
          cur.id, cur.campus, borrowerName, borrowerUserId, qty, t, dueAtRaw, note, c.user.username
        );
        loanId = Number(r.lastInsertRowid);
        logOffice(cur, '借用', -qty, before, after, {
          loan_id: loanId, borrower_name: borrowerName, note, at: t, by: c.user.username,
        });
      });

      c.emit('office');
      return { ok: true, id: loanId };
    }},

    { m: 'POST', p: '/api/office/return', perm: 'office.loan', audit: '办公物资归还', h: (c) => {
      const loanId = intId(c.body.loan_id);
      const loan = loanId ? q.one('SELECT * FROM office_loans WHERE id=?', loanId) : null;
      if (!loan) throw new ApiError(404, '找不到该借用记录');
      assertCampusScope(c.user, loan.campus, q);
      if (loan.status !== 'borrowed') throw new ApiError(400, '该借用记录已全部归还');
      const remaining = (Number(loan.qty) || 0) - (Number(loan.returned_qty) || 0);
      if (remaining <= 0) throw new ApiError(400, '该借用记录已无待归还数量');

      let retQty = remaining;
      if (c.body.qty !== undefined && c.body.qty !== null && c.body.qty !== '') {
        const n = Number(c.body.qty);
        if (!Number.isInteger(n) || n < 1 || n > remaining) {
          throw new ApiError(400, `归还数量需为 1-${remaining} 的整数`);
        }
        retQty = n;
      }
      const note = String(c.body.note || '').trim().slice(0, 200);
      const t = now();
      let done = false;

      D.tx(() => {
        const curLoan = q.one('SELECT * FROM office_loans WHERE id=?', loan.id);
        const curRem = (Number(curLoan.qty) || 0) - (Number(curLoan.returned_qty) || 0);
        if (curLoan.status !== 'borrowed' || retQty > curRem) {
          throw new ApiError(409, '借用记录状态已变化，请刷新后重试');
        }
        const nextReturned = (Number(curLoan.returned_qty) || 0) + retQty;
        done = nextReturned >= (Number(curLoan.qty) || 0);
        q.run(
          `UPDATE office_loans SET returned_qty=?, status=?, return_at=?, return_by=? WHERE id=?`,
          nextReturned,
          done ? 'returned' : 'borrowed',
          done ? t : (curLoan.return_at || ''),
          done ? c.user.username : (curLoan.return_by || ''),
          curLoan.id
        );
        const curItem = q.one('SELECT * FROM office_supplies WHERE id=?', curLoan.item_id);
        if (curItem) {
          const before = Number(curItem.stock) || 0;
          const after = before + retQty;
          q.run('UPDATE office_supplies SET stock=? WHERE id=?', after, curItem.id);
          logOffice(curItem, '归还', retQty, before, after, {
            loan_id: curLoan.id,
            borrower_name: curLoan.borrower_name,
            note: note || (done ? '全部归还' : `部分归还 ${retQty}，剩余 ${curLoan.qty - nextReturned}`),
            at: t,
            by: c.user.username,
          });
        }
      });

      c.emit('office');
      return { ok: true, returned_qty: retQty, done };
    }},

    // ================= 水卡库（ID 读卡器采集） =================
    { m: 'GET', p: '/api/watercards/list', perm: ['watercard.manage', 'watercard.issue', 'depart.process', 'report.view'], h: (c) => {
      const campusQ = c.query.campus !== undefined ? String(c.query.campus).trim() : '';
      const statusQ = c.query.status !== undefined ? String(c.query.status).trim() : '';
      const kw = String(c.query.q || '').trim().toLowerCase();
      if (campusQ && campusQ !== '__none__') assertCampusScope(c.user, campusQ, q);

      const cs = campusSql(c.user, 'wc.campus', q);
      const cond = [];
      const args = [];
      if (campusQ === '__none__') cond.push("(wc.campus='' OR wc.campus IS NULL)");
      else if (campusQ) { cond.push('wc.campus=?'); args.push(campusQ); }
      if (cs.clause) { cond.push(cs.clause); args.push(...cs.args); }
      const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';

      const allCards = q.all(
        `SELECT wc.id, wc.campus, wc.card_no, wc.status, wc.student_id,
                wc.issued_at, wc.issued_by, wc.returned_at, wc.note, wc.created_at, wc.created_by,
                COALESCE(s.name, '') AS student_name,
                COALESCE(s.phone, '') AS student_phone,
                COALESCE(s.class_name, '') AS student_class,
                COALESCE(s.campus, '') AS student_campus,
                COALESCE(s.status, '') AS student_status,
                COALESCE(NULLIF(ui.name,''), wc.issued_by, '') AS issued_by_name,
                COALESCE(NULLIF(uc.name,''), wc.created_by, '') AS created_by_name
         FROM water_cards wc
         LEFT JOIN students s ON s.id=wc.student_id
         LEFT JOIN users ui ON ui.username=wc.issued_by
         LEFT JOIN users uc ON uc.username=wc.created_by
         ${where}
         ORDER BY CASE wc.status
                    WHEN 'issued' THEN 0
                    WHEN 'idle' THEN 1
                    WHEN 'lost' THEN 2
                    ELSE 3 END, wc.id DESC`,
        ...args
      ).filter(r => {
        if (r.status === 'issued' && r.student_id) {
          return inScope(c.user, r.student_class, r.student_campus);
        }
        return true;
      }).map(r => {
        const out = { ...r };
        delete out.student_campus;
        return out;
      });

      const summary = {
        total: allCards.length,
        idle: 0,
        issued: 0,
        lost: 0,
        damaged: 0,
      };
      for (const r of allCards) {
        if (r.status === 'idle') summary.idle += 1;
        else if (r.status === 'issued') summary.issued += 1;
        else if (r.status === 'lost') summary.lost += 1;
        else if (r.status === 'damaged') summary.damaged += 1;
      }

      const cards = allCards.filter(r => {
        if (statusQ && r.status !== statusQ) return false;
        if (kw) {
          const hay = `${r.card_no} ${r.student_name} ${r.student_phone} ${r.student_class} ${r.note}`.toLowerCase();
          if (!hay.includes(kw)) return false;
        }
        return true;
      });

      const csLog = campusSql(c.user, 'lg.campus', q);
      const logCond = [];
      const logArgs = [];
      if (campusQ === '__none__') logCond.push("(lg.campus='' OR lg.campus IS NULL)");
      else if (campusQ) { logCond.push('lg.campus=?'); logArgs.push(campusQ); }
      if (csLog.clause) { logCond.push(csLog.clause); logArgs.push(...csLog.args); }
      const logWhere = logCond.length ? 'WHERE ' + logCond.join(' AND ') : '';

      const logs = q.all(
        `SELECT lg.*, COALESCE(NULLIF(u.name,''), lg.by, '') AS by_name,
                s.class_name AS _stu_class, s.campus AS _stu_campus
         FROM water_card_logs lg
         LEFT JOIN users u ON u.username=lg.by
         LEFT JOIN students s ON s.id=lg.student_id
         ${logWhere}
         ORDER BY lg.id DESC
         LIMIT 150`,
        ...logArgs
      ).filter(lg => {
        if (lg.student_id && lg._stu_class !== null && lg._stu_campus !== null) {
          return inScope(c.user, lg._stu_class, lg._stu_campus);
        }
        return true;
      }).slice(0, 100).map(lg => {
        const out = { ...lg };
        delete out._stu_class;
        delete out._stu_campus;
        return out;
      });

      return { cards, logs, summary };
    }},

    { m: 'POST', p: '/api/watercards/batch-add', perm: 'watercard.manage', audit: '水卡批量入库', h: (c) => {
      const campus = normCampus(c.body.campus);
      assertCampusScope(c.user, campus, q);
      const rawList = Array.isArray(c.body.card_nos) ? c.body.card_nos : [];
      if (!rawList.length || rawList.length > 500) {
        throw new ApiError(400, '单次批量入库需 1-500 张水卡');
      }
      const note = String(c.body.note || '').trim().slice(0, 200);
      const t = now();
      let added = 0, skipped = 0, invalid = 0;
      const seen = new Set();

      D.tx(() => {
        for (const raw of rawList) {
          const cardNo = cleanCardNo(raw);
          if (!CARD_NO_RE.test(cardNo)) { invalid += 1; continue; }
          if (seen.has(cardNo)) { skipped += 1; continue; }
          seen.add(cardNo);
          const exist = q.one('SELECT id FROM water_cards WHERE card_no=?', cardNo);
          if (exist) { skipped += 1; continue; }
          const r = q.run(
            `INSERT INTO water_cards(campus,card_no,status,note,created_at,created_by)
             VALUES(?,?,'idle',?,?,?)`,
            campus, cardNo, note, t, c.user.username
          );
          logCard({ id: Number(r.lastInsertRowid), card_no: cardNo, campus }, '入库', {
            note: note || '批量入库', at: t, by: c.user.username,
          });
          added += 1;
        }
      });

      if (added > 0) c.emit('watercards');
      return { ok: true, added, skipped, invalid };
    }},

    { m: 'POST', p: '/api/watercards/issue', perm: 'watercard.issue', audit: '水卡绑定发卡', h: (c) => {
      const stu = getStudentScoped(q, c, c.body.student_id);
      if (['已离校', '离校办理中'].includes(stu.status)) {
        throw new ApiError(400, `该生状态为「${stu.status}」，不能绑定发放水卡`);
      }
      const feeGate = assertFeePaidOrOverride(q, c, stu, '登记水卡');
      const cardNo = cleanCardNo(c.body.card_no);
      if (!CARD_NO_RE.test(cardNo)) {
        throw new ApiError(400, '水卡号格式无效（需 2-40 位字母、数字、下划线或短横线）');
      }
      const note = String(c.body.note || '').trim().slice(0, 200);
      const logNote = [note, feeGate.overridden ? `特批放行：${feeGate.reason}` : ''].filter(Boolean).join('；');
      const t = now();
      let autoCreated = false;
      let savedCard = null;

      D.tx(() => {
        const curCard = q.one("SELECT id, card_no FROM water_cards WHERE student_id=? AND status='issued'", stu.id);
        if (curCard) {
          throw new ApiError(409, `该生已绑定水卡「${curCard.card_no}」，如需换卡请先退卡或挂失补卡`);
        }
        const exist = q.one('SELECT * FROM water_cards WHERE card_no=?', cardNo);
        if (exist) {
          assertCampusScope(c.user, exist.campus, q);
          assertSameCampus(stu, exist, '水卡');
          if (exist.status !== 'idle') {
            const label = exist.status === 'issued' ? '已绑定其他学员' : parseCardActionLabel(exist.status);
            throw new ApiError(409, `水卡「${cardNo}」当前状态为「${label}」，无法发放`);
          }
          q.run(
            `UPDATE water_cards SET status='issued', student_id=?, issued_at=?, issued_by=?, returned_at='', note=CASE WHEN ?<>'' THEN ? ELSE note END
             WHERE id=?`,
            stu.id, t, c.user.username, note, note, exist.id
          );
          savedCard = q.one('SELECT * FROM water_cards WHERE id=?', exist.id);
          logCard(savedCard, '发卡绑定', {
            student_id: stu.id, student_name: stu.name, note: logNote, at: t, by: c.user.username,
          });
        } else {
          const stuCampus = normCampus(stu.campus);
          assertCampusScope(c.user, stuCampus, q);
          const r = q.run(
            `INSERT INTO water_cards(campus,card_no,status,student_id,issued_at,issued_by,note,created_at,created_by)
             VALUES(?,?,'issued',?,?,?,?,?,?)`,
            stuCampus, cardNo, stu.id, t, c.user.username, note, t, c.user.username
          );
          autoCreated = true;
          savedCard = q.one('SELECT * FROM water_cards WHERE id=?', Number(r.lastInsertRowid));
          logCard(savedCard, '入库', { note: '读卡器刷卡自动入库', at: t, by: c.user.username });
          logCard(savedCard, '发卡绑定', {
            student_id: stu.id, student_name: stu.name,
            note: [logNote, '读卡器自动入库'].filter(Boolean).join('；'),
            at: t, by: c.user.username,
          });
        }
      });

      if (feeGate.overridden) {
        audit(c.user.username, '水卡特批放行', cardNo, `${stu.name}（${feeGate.reason}）`);
      }
      c.emit('watercards,students,checkin');
      return { ok: true, card: savedCard, auto_created: autoCreated };
    }},

    { m: 'POST', p: '/api/watercards/return', perm: ['watercard.issue', 'depart.process'], audit: '水卡退回', h: (c) => {
      const cardId = intId(c.body.card_id);
      const stuId = intId(c.body.student_id);
      let card = null;
      if (cardId) {
        card = q.one('SELECT * FROM water_cards WHERE id=?', cardId);
      } else if (stuId) {
        getStudentScoped(q, c, stuId);
        card = q.one("SELECT * FROM water_cards WHERE student_id=? AND status='issued'", stuId);
      } else {
        throw new ApiError(400, '请指定水卡或学员');
      }
      if (!card) throw new ApiError(404, '未找到对应的在持水卡');
      assertCampusScope(c.user, card.campus, q);
      let stu = null;
      if (card.student_id) {
        stu = q.one('SELECT * FROM students WHERE id=?', card.student_id);
        if (stu) assertStudentInScope(c.user, stu);
      }
      if (card.status !== 'issued') throw new ApiError(400, '该水卡当前未处于已绑定状态');
      const note = String(c.body.note || '').trim().slice(0, 200);
      const t = now();

      D.tx(() => {
        q.run(
          "UPDATE water_cards SET status='idle', student_id=NULL, returned_at=? WHERE id=?",
          t, card.id
        );
        logCard(card, '退卡回库', {
          student_id: stu ? stu.id : card.student_id,
          student_name: stu ? stu.name : '',
          note: note || '退卡回库',
          at: t,
          by: c.user.username,
        });
      });

      c.emit('watercards,students,checkin,depart');
      return { ok: true, card_no: card.card_no };
    }},

    { m: 'POST', p: '/api/watercards/status', perm: ['watercard.manage', 'watercard.issue'], audit: '水卡状态变更', h: (c) => {
      const cardId = intId(c.body.card_id);
      const card = cardId ? q.one('SELECT * FROM water_cards WHERE id=?', cardId) : null;
      if (!card) throw new ApiError(404, '找不到该水卡');
      assertCampusScope(c.user, card.campus, q);
      const action = String(c.body.action || '').trim();
      if (!['lost', 'damaged', 'restore', 'replace'].includes(action)) {
        throw new ApiError(400, '状态操作无效（lost/damaged/restore/replace）');
      }
      const note = String(c.body.note || '').trim().slice(0, 200);
      const t = now();

      let stu = null;
      if (card.student_id) {
        stu = q.one('SELECT * FROM students WHERE id=?', card.student_id);
        if (stu) assertStudentInScope(c.user, stu);
      }

      if (action === 'restore') {
        if (!hasPerm(c.user, 'watercard.manage')) {
          throw new ApiError(403, '缺少「水卡入库与维护」权限，无法恢复水卡');
        }
        if (card.status !== 'lost' && card.status !== 'damaged') {
          throw new ApiError(400, '仅挂失或报废的水卡可恢复为空闲可用');
        }
        D.tx(() => {
          q.run("UPDATE water_cards SET status='idle', student_id=NULL WHERE id=?", card.id);
          logCard(card, '恢复可用', { note: note || '恢复空闲可用', at: t, by: c.user.username });
        });
        c.emit('watercards');
        return { ok: true, card_no: card.card_no, status: 'idle' };
      }

      if (action === 'lost' || action === 'damaged') {
        if (card.status === 'lost' || card.status === 'damaged') {
          throw new ApiError(400, `该水卡当前已为「${card.status === 'lost' ? '挂失' : '损坏'}」状态，无需重复登记`);
        }
        if (card.status === 'idle' && !c.user._system && !c.user.perms.includes('watercard.manage')) {
          throw new ApiError(403, '对空闲库存卡登记挂失/损坏需要「水卡入库与维护」权限');
        }
        D.tx(() => {
          q.run(
            'UPDATE water_cards SET status=?, student_id=NULL, returned_at=? WHERE id=?',
            action, t, card.id
          );
          logCard(card, parseCardActionLabel(action), {
            student_id: stu ? stu.id : card.student_id,
            student_name: stu ? stu.name : '',
            note: note || parseCardActionLabel(action),
            at: t,
            by: c.user.username,
          });
        });
        c.emit('watercards,students,checkin,depart');
        return { ok: true, card_no: card.card_no, status: action };
      }

      // action === 'replace'：先挂失旧卡并释放原学员，再绑同校区新卡（空闲或自动入库）
      if (card.status !== 'issued' || !card.student_id || !stu) {
        throw new ApiError(400, '仅已绑定学员的水卡支持挂失补卡');
      }
      if (['已离校', '离校办理中'].includes(stu.status)) {
        throw new ApiError(400, `该生状态为「${stu.status}」，不能绑定发放水卡`);
      }
      const newCardNo = cleanCardNo(c.body.new_card_no);
      if (!CARD_NO_RE.test(newCardNo)) {
        throw new ApiError(400, '新水卡号格式无效（需 2-40 位字母、数字、下划线或短横线）');
      }
      if (newCardNo === card.card_no) {
        throw new ApiError(400, '新水卡号不能与原卡号相同');
      }

      let autoCreated = false;
      D.tx(() => {
        // 先校验新卡再挂失旧卡（避免抛出时回滚外也更清晰）
        const existNew = q.one('SELECT * FROM water_cards WHERE card_no=?', newCardNo);
        if (existNew) {
          assertCampusScope(c.user, existNew.campus, q);
          assertSameCampus(stu, existNew, '新水卡');
          if (existNew.status !== 'idle') {
            throw new ApiError(409, `新水卡「${newCardNo}」当前不可用（${existNew.status}）`);
          }
        }
        q.run("UPDATE water_cards SET status='lost', student_id=NULL, returned_at=? WHERE id=?", t, card.id);
        logCard(card, '挂失补卡', {
          student_id: stu.id, student_name: stu.name,
          note: [note, `补发新卡：${newCardNo}`].filter(Boolean).join('；'),
          at: t, by: c.user.username,
        });
        if (existNew) {
          q.run(
            "UPDATE water_cards SET status='issued', student_id=?, issued_at=?, issued_by=?, returned_at='' WHERE id=?",
            stu.id, t, c.user.username, existNew.id
          );
          logCard(existNew, '补卡绑定', {
            student_id: stu.id, student_name: stu.name,
            note: [note, `原卡挂失：${card.card_no}`].filter(Boolean).join('；'),
            at: t, by: c.user.username,
          });
        } else {
          const stuCampus = normCampus(stu.campus);
          assertCampusScope(c.user, stuCampus, q);
          const r = q.run(
            `INSERT INTO water_cards(campus,card_no,status,student_id,issued_at,issued_by,note,created_at,created_by)
             VALUES(?,?,'issued',?,?,?,?,?,?)`,
            stuCampus, newCardNo, stu.id, t, c.user.username, `补卡（原卡 ${card.card_no}）`, t, c.user.username
          );
          autoCreated = true;
          const nc = { id: Number(r.lastInsertRowid), card_no: newCardNo, campus: stuCampus };
          logCard(nc, '入库', { note: '补卡读卡器自动入库', at: t, by: c.user.username });
          logCard(nc, '补卡绑定', {
            student_id: stu.id, student_name: stu.name,
            note: [note, `原卡挂失：${card.card_no}`].filter(Boolean).join('；'),
            at: t, by: c.user.username,
          });
        }
      });

      c.emit('watercards,students,checkin,depart');
      return { ok: true, old_card_no: card.card_no, new_card_no: newCardNo, auto_created: autoCreated };
    }},

    { m: 'POST', p: '/api/watercards/delete', perm: 'watercard.manage', audit: '删除水卡', h: (c) => {
      const cardId = intId(c.body.id || c.body.card_id);
      const card = cardId ? q.one('SELECT * FROM water_cards WHERE id=?', cardId) : null;
      if (!card) throw new ApiError(404, '找不到该水卡');
      assertCampusScope(c.user, card.campus, q);
      if (card.status === 'issued') {
        throw new ApiError(400, '已绑定学员的水卡不能删除，请先退卡或挂失');
      }
      q.run('DELETE FROM water_cards WHERE id=?', card.id);
      c.emit('watercards');
      return { ok: true };
    }},
  ];
};
