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
  parseMoney,
  multiWordCond,
  shDayRangeUtc,
  assertStudentInScope,
  feeOkSql,
  feeAllPaid,
  inScope,
  scopeSql,
  dormInScope,
  dormScopeSql,
  assertDormInScope,
  campusInScope,
  campusScopeSql,
  getStudentScoped,
  getSettings,
  syncLeaveStatuses,
  isStrictStock,
  isLowStock,
  assertSameCampus,
  assertFeePaidOrOverride,
  assertLodgingPaidOrOverride,
  normRoomType,
  parseStayDaysVal,
  parseRoomTypeAndDays,
  getLodgingStandards,
  formatLodgingTag,
  normalizeBedNames,
  pickMinFreeBed,
  parseInspect,
  validateSignDataUrl,
  adjustStock,
} = require('./util');
const { checkIdcard, maskIdcard, publicStudent, REQUIRED_FEE_ITEMS } = require('./perm');

const BLOCKED_DORM_STATUSES = ['离校办理中', '已离校'];
const INV_QTY_MAX = 1_000_000;

function effectiveDormRoomType(dorm, stuType) {
  const dt = normRoomType(dorm && dorm.room_type);
  if (dt) return dt;
  if (stuType && /^\d+人间$/.test(stuType) && Number(dorm && dorm.beds) > 0) {
    return `${Number(dorm.beds)}人间`;
  }
  return '';
}

function sendStructuredError(c, e) {
  if (e && e.__structured) {
    c.rawOut(e.status || 400, JSON.stringify(e.payload), 'application/json; charset=utf-8');
    return { __done: true };
  }
  if (e instanceof ApiError && e.code) {
    c.rawOut(e.status, JSON.stringify({ error: e.message, code: e.code }), 'application/json; charset=utf-8');
    return { __done: true };
  }
  throw e;
}

function makeRoomTypeMismatchErr(stu, dorm, stuType, dormType) {
  return {
    __structured: true,
    status: 409,
    payload: {
      error: `宿舍户型不匹配：学员「${stu.name}」意向户型为「${stuType}」，目标宿舍（${dorm.building} ${dorm.room}）户型为「${dormType}」，如需跨户型调配请二次确认并核对住宿费差价`,
      code: 'ROOM_TYPE_MISMATCH',
      student_room_type: stuType,
      dorm_room_type: dormType,
    },
  };
}

function summarizeDormStayDays(dorm, roomOcc, excludeStudentId = 0) {
  const fixedDays = parseStayDaysVal(dorm && dorm.stay_days);
  const occSet = new Set();
  for (const o of (roomOcc || [])) {
    if (excludeStudentId && Number(o.student_id) === Number(excludeStudentId)) continue;
    const d = parseStayDaysVal(o.stay_days);
    if (d > 0) occSet.add(d);
  }
  const occDays = [...occSet].sort((a, b) => a - b);
  const isMixedDays = occDays.length > 1 || (fixedDays > 0 && occDays.some(d => d !== fixedDays));
  const effectiveDays = fixedDays > 0 ? fixedDays : (occDays.length === 1 ? occDays[0] : 0);
  const label = isMixedDays
    ? `混住(${occDays.join('/')}天)`
    : (fixedDays > 0 ? `${fixedDays}天` : (occDays.length === 1 ? `${occDays[0]}天` : ''));
  return { fixedDays, occDays, effectiveDays, isMixedDays, label };
}

function isDormPureForStayDays(dorm, occDays, stuDays) {
  const sd = parseStayDaysVal(stuDays);
  if (sd <= 0) return true;
  const fixed = parseStayDaysVal(dorm && dorm.stay_days);
  if (fixed > 0 && fixed !== sd) return false;
  if (!occDays || occDays.length === 0) return true;
  return occDays.length === 1 && occDays[0] === sd;
}

function makeStayDaysConflictErr(stu, dorm, stuDays, targetDesc, abundantRooms) {
  const stuTag = formatLodgingTag(stu.room_type, stuDays) || `${stuDays}天`;
  const sampleRooms = abundantRooms.slice(0, 3).map(r => `${r.building} ${r.room}`);
  const isTail = abundantRooms.length === 0;
  if (!isTail) {
    return {
      __structured: true,
      status: 409,
      payload: {
        error: `住期冲突（宿舍仍富裕，禁止混住）：学员「${stu.name}」为【${stuTag}】，目标宿舍（${dorm.building} ${dorm.room}）当前为【${targetDesc}】。当前同校区还有 ${abundantRooms.length} 间同住期或空余宿舍（如 ${sampleRooms.join('、')}），请优先安排至同住期/空余房间`,
        code: 'STAY_DAYS_MISMATCH',
        is_tail_room: false,
        abundant_count: abundantRooms.length,
        sample_rooms: sampleRooms,
        student_stay_days: stuDays,
        dorm_stay_days: targetDesc,
      },
    };
  }
  return {
    __structured: true,
    status: 409,
    payload: {
      error: `尾房异期混住确认：当前【${stuTag}】已无同住期空床和整间空房，目标宿舍（${dorm.building} ${dorm.room}，当前【${targetDesc}】）属于最后剩余尾房，确认混住吗？`,
      code: 'STAY_DAYS_MIX_CONFIRM',
      is_tail_room: true,
      abundant_count: 0,
      sample_rooms: [],
      student_stay_days: stuDays,
      dorm_stay_days: targetDesc,
    },
  };
}

function parseCampusFilter(raw) {
  const s = String(raw || '').trim();
  if (!s) return { active: false, none: false, value: '' };
  if (s === '__none__') return { active: true, none: true, value: '' };
  return { active: true, none: false, value: s.slice(0, 40) };
}

function scopeOfLikeDormFloors(user, q = null) {
  const sc = (user && user._scope) || { type: 'all' };
  if (sc.type === 'all') return { clause: '', args: [] };
  if (sc.type !== 'custom') {
    return dormScopeSql(user, '', q);
  }
  const parts = [];
  const args = [];
  const campuses = Array.isArray(sc.campuses) ? sc.campuses.filter(Boolean) : [];
  const buildings = Array.isArray(sc.buildings) ? sc.buildings.filter(Boolean) : [];
  const dorms = Array.isArray(sc.dorms) ? sc.dorms.map(intId).filter(Boolean) : [];
  if (campuses.length > 0) {
    parts.push(`campus IN (${campuses.map(() => '?').join(',')})`);
    args.push(...campuses);
  }
  if (buildings.length > 0 || dorms.length > 0) {
    const orParts = [];
    for (const b of buildings) {
      const s = String(b || '').trim();
      const sep = s.indexOf('||');
      if (sep >= 0) {
        orParts.push('(campus=? AND building=?)');
        args.push(s.slice(0, sep), s.slice(sep + 2));
      } else {
        orParts.push('building=?');
        args.push(s);
      }
    }
    if (dorms.length > 0 && q) {
      const ph = dorms.map(() => '?').join(',');
      orParts.push(`EXISTS (SELECT 1 FROM dorms d2 WHERE d2.id IN (${ph}) AND d2.campus=dorm_floors.campus AND d2.building=dorm_floors.building AND d2.floor=dorm_floors.floor)`);
      args.push(...dorms);
    }
    if (orParts.length) parts.push(`(${orParts.join(' OR ')})`);
  }
  return { clause: parts.length ? parts.join(' AND ') : '', args };
}

function normCampus(raw) {
  return String(raw || '').trim().slice(0, 40);
}

function parseNonNegInt(raw, label = '数量', max = INV_QTY_MAX) {
  if (raw === '' || raw === null || raw === undefined) return 0;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > max) {
    throw new ApiError(400, `${label}需为 0-${max} 的整数`);
  }
  return n;
}

function enrichCatalogRow(row, defUnit) {
  const stock = Number(row.stock) || 0;
  const min_stock = Number(row.min_stock) || 0;
  const unit = String(row.unit || defUnit);
  return { ...row, stock, min_stock, unit, low_stock: isLowStock({ stock, min_stock }) };
}

module.exports = (D) => {
  const { q, audit } = D;
  const getStudent = (c, id) => getStudentScoped(q, c, id);
  const activeAssign = (sid) => q.one('SELECT * FROM dorm_assign WHERE student_id=? AND active=1', sid);
  const getActiveRoomOccDaysMap = () => {
    const m = new Map();
    for (const r of q.all('SELECT da.dorm_id, da.student_id, s.stay_days FROM dorm_assign da JOIN students s ON s.id=da.student_id WHERE da.active=1')) {
      let arr = m.get(r.dorm_id);
      if (!arr) { arr = []; m.set(r.dorm_id, arr); }
      arr.push(r);
    }
    return m;
  };
  const checkDormStayDaysRule = (c, stu, targetDorm, { allowMix = false, excludeStudentId = 0 } = {}) => {
    const stuDays = parseStayDaysVal(stu && stu.stay_days);
    if (stuDays <= 0 || !targetDorm) return { mixed: false };
    const occMap = getActiveRoomOccDaysMap();
    const targetInfo = summarizeDormStayDays(targetDorm, occMap.get(targetDorm.id) || [], excludeStudentId);
    if (isDormPureForStayDays(targetDorm, targetInfo.occDays, stuDays)) {
      return { mixed: false };
    }
    const stuCampus = normCampus(stu.campus);
    const stuType = normRoomType(stu.room_type);
    const usedMap = new Map(q.all('SELECT dorm_id, COUNT(*) AS n FROM dorm_assign WHERE active=1 GROUP BY dorm_id').map(x => [x.dorm_id, x.n]));
    const abundant = q.all(
      `SELECT d.*, COALESCE(cl.name, '') AS class_name FROM dorms d LEFT JOIN classes cl ON cl.id=d.class_id
       WHERE d.bad=0 AND d.sex=? AND d.campus=? AND d.id<>? ORDER BY d.building, d.floor, d.room`,
      stu.sex, stuCampus, targetDorm.id
    ).filter(cand => {
      if (!dormInScope(c.user, cand, q) || !isDormAllowedForStudent(stu, cand) || (usedMap.get(cand.id) || 0) >= cand.beds) return false;
      if (stuType) {
        const dt = effectiveDormRoomType(cand, stuType);
        if (dt && dt !== stuType) return false;
      }
      const cInfo = summarizeDormStayDays(cand, occMap.get(cand.id) || [], excludeStudentId);
      return isDormPureForStayDays(cand, cInfo.occDays, stuDays);
    });
    const targetDesc = targetInfo.label || '异期';
    if (!allowMix) {
      throw makeStayDaysConflictErr(stu, targetDorm, stuDays, targetDesc, abundant);
    }
    return { mixed: true, isTailRoom: abundant.length === 0, stuDays, targetDesc };
  };
  const usedBeds = (dormId) => q.one('SELECT COUNT(*) AS n FROM dorm_assign WHERE dorm_id=? AND active=1', dormId).n;
  const usedBedNos = (dormId) => new Set(
    q.all('SELECT bed_no FROM dorm_assign WHERE dorm_id=? AND active=1 AND bed_no > 0', dormId).map(r => Number(r.bed_no))
  );
  const bedNameOf = (dorm, bedNo) => {
    const n = Number(bedNo) || 0;
    if (n <= 0 || !dorm) return '';
    return normalizeBedNames(dorm.bed_names, dorm.beds)[n - 1] || `${n}号床`;
  };
  const upsertFloorSex = (campus, building, floor, sex) => {
    q.run(
      `INSERT INTO dorm_floors(campus,building,floor,sex) VALUES(?,?,?,?)
       ON CONFLICT(campus,building,floor) DO UPDATE SET sex=excluded.sex`,
      campus, building, floor, sex
    );
  };
  const assertBuildingScope = (user, campus, building, allowDormIdsOnly = false) => {
    const sc = (user && user._scope) || { type: 'all' };
    if (sc.type === 'all') return;
    if (sc.type !== 'custom') {
      if (!campusInScope(user, campus, q)) {
        throw new ApiError(403, `校区「${campus || '未归属'}」不在你的数据范围内`);
      }
      return;
    }
    const campuses = Array.isArray(sc.campuses) ? sc.campuses : [];
    const buildings = Array.isArray(sc.buildings) ? sc.buildings : [];
    const dorms = Array.isArray(sc.dorms) ? sc.dorms : [];
    const cp = String(campus || '').trim();
    const bld = String(building || '').trim();
    if (campuses.length > 0 && !campuses.includes(cp)) {
      throw new ApiError(403, `校区「${campus || '未归属'}」不在你的数据范围内`);
    }
    if (buildings.length > 0) {
      const hit = buildings.some(b => {
        const s = String(b || '').trim();
        const sep = s.indexOf('||');
        return sep >= 0 ? (s.slice(0, sep) === cp && s.slice(sep + 2) === bld) : (s === bld);
      });
      if (!hit) throw new ApiError(403, `楼栋「${building}」不在你的数据范围内`);
    } else if (dorms.length > 0 && !allowDormIdsOnly) {
      throw new ApiError(403, '你的数据范围仅限指定宿舍房间，不能新建或批量修改楼栋/楼层');
    }
  };
  const checkFloorSexConsistency = (campus, building, floor, sex, excludeDormId = null) => {
    const other = excludeDormId
      ? q.one('SELECT sex, room FROM dorms WHERE campus=? AND building=? AND floor=? AND id<>? AND sex<>? LIMIT 1', campus, building, floor, excludeDormId, sex)
      : q.one('SELECT sex, room FROM dorms WHERE campus=? AND building=? AND floor=? AND sex<>? LIMIT 1', campus, building, floor, sex);
    if (other) {
      throw new ApiError(400, `同楼层性别必须一致（${floor}层 ${other.room} 为「${other.sex}」宿舍）`);
    }
  };
  const cleanBedNamesJson = (raw, beds) => {
    if (raw === undefined || raw === null) return null;
    let arr = raw;
    if (typeof raw === 'string') {
      try { arr = JSON.parse(raw); } catch { arr = []; }
    }
    if (!Array.isArray(arr)) return '[]';
    const out = arr.slice(0, beds).map(x => String(x ?? '').trim().slice(0, 20));
    return JSON.stringify(out);
  };
  const resolveDormClassId = (raw, campus) => {
    if (raw === undefined || raw === null || raw === '') return null;
    const cid = intId(raw);
    if (!cid) throw new ApiError(400, '班级 ID 无效');
    const cls = q.one(
      `SELECT cl.id, cl.name, COALESCE(cp.name, '') AS campus_name
       FROM classes cl LEFT JOIN campuses cp ON cp.id = cl.campus_id
       WHERE cl.id=?`,
      cid
    );
    if (!cls) throw new ApiError(404, '找不到指定的班级');
    if (cls.campus_name && cls.campus_name !== campus) {
      throw new ApiError(400, `班级「${cls.name}」属「${cls.campus_name}」，与宿舍校区「${campus || '未归属'}」不一致`);
    }
    return cls.id;
  };
  const assertClassExclusivity = (student, dorm) => {
    if (!dorm || !dorm.class_id) return;
    let clsName = dorm.class_name || '';
    if (!clsName) {
      const cl = q.one('SELECT name FROM classes WHERE id=?', dorm.class_id);
      clsName = (cl && cl.name) || '';
    }
    if (clsName && String(student.class_name || '') !== clsName) {
      throw new ApiError(400, `该宿舍为「${clsName}」专属宿舍`);
    }
  };
  const isDormAllowedForStudent = (student, dorm) => {
    if (!dorm.class_id) return true;
    return !!dorm.class_name && String(student.class_name || '') === dorm.class_name;
  };

  function assign(student, dorm, user, bedNo = 0, overrideReason = '') {
    const old = activeAssign(student.id);
    const sameDormKeep = old && old.dorm_id === dorm.id;
    const used = usedBedNos(dorm.id);
    if (sameDormKeep && old.bed_no > 0) used.delete(Number(old.bed_no));
    let targetBed = Number(bedNo) || 0;
    if (targetBed <= 0) targetBed = pickMinFreeBed(dorm.beds, used);
    if (old) q.run('UPDATE dorm_assign SET active=0 WHERE id=?', old.id);
    q.run(
      'INSERT INTO dorm_assign(student_id,dorm_id,bed_no,override_reason,at,by,active) VALUES(?,?,?,?,?,?,1)',
      student.id, dorm.id, targetBed, String(overrideReason || '').slice(0, 120), now(), user.username
    );
    return targetBed;
  }

  return [
    // ---- 宿舍 ----
    { m: 'GET', p: '/api/dorms', perm: ['dorm.view', 'dorm.assign', 'dorm.manage'], h: (c) => {
      const cf = parseCampusFilter(c.query.campus);
      const unassignedCount = q.one("SELECT COUNT(*) AS n FROM dorms WHERE campus=''").n;
      const dsc = dormScopeSql(c.user, 'd', q);
      const dCond = [];
      const dArgs = [];
      if (cf.active) {
        if (cf.none) dCond.push("d.campus=''");
        else { dCond.push('d.campus=?'); dArgs.push(cf.value); }
      }
      if (dsc.clause) { dCond.push(dsc.clause); dArgs.push(...dsc.args); }
      const dWhere = dCond.length ? 'WHERE ' + dCond.join(' AND ') : '';

      const occCond = ['da.active=1'];
      const occArgs = [];
      if (cf.active) {
        if (cf.none) occCond.push("d.campus=''");
        else { occCond.push('d.campus=?'); occArgs.push(cf.value); }
      }
      if (dsc.clause) { occCond.push(dsc.clause); occArgs.push(...dsc.args); }
      const occAll = q.all(
        `SELECT da.student_id, da.dorm_id, da.bed_no, da.override_reason, da.at, da.by,
                COALESCE(NULLIF(u.name,''), da.by, '') AS by_name,
                s.name, s.campus AS student_campus, s.class_name, s.sex, s.phone, s.status, s.idcard, s.stay_days,
                d.campus, d.building, d.floor, d.room, d.beds, d.bed_names
         FROM dorm_assign da
         JOIN students s ON s.id=da.student_id
         JOIN dorms d ON d.id=da.dorm_id
         LEFT JOIN users u ON u.username=da.by
         WHERE ${occCond.join(' AND ')}
         ORDER BY d.campus, d.building, d.floor, d.room, da.bed_no, s.name`,
        ...occArgs
      );
      const usedMap = new Map();
      const occByDorm = new Map();
      for (const o of occAll) {
        usedMap.set(o.dorm_id, (usedMap.get(o.dorm_id) || 0) + 1);
        let list = occByDorm.get(o.dorm_id);
        if (!list) { list = []; occByDorm.set(o.dorm_id, list); }
        list.push(o);
      }
      const dorms = q.all(
        `SELECT d.*, COALESCE(cl.name, '') AS class_name,
                COALESCE(kh.name, '') AS key_holder_name,
                COALESCE(kh.class_name, '') AS key_holder_class,
                COALESCE(kh.campus, '') AS key_holder_campus
         FROM dorms d
         LEFT JOIN classes cl ON cl.id=d.class_id
         LEFT JOIN students kh ON kh.id=d.key_holder_id
         ${dWhere} ORDER BY d.campus, d.building, d.floor, d.room`,
        ...dArgs
      ).map(d => {
        const bedNames = normalizeBedNames(d.bed_names, d.beds);
        const roomOcc = occByDorm.get(d.id) || [];
        const occByBed = new Map();
        const unnumbered = [];
        for (const o of roomOcc) {
          const bn = Number(o.bed_no) || 0;
          if (bn >= 1 && bn <= d.beds && !occByBed.has(bn)) occByBed.set(bn, o);
          else unnumbered.push(o);
        }
        const bedsMap = bedNames.map((bnName, idx) => {
          const bn = idx + 1;
          const o = occByBed.get(bn) || null;
          if (!o) {
            return { bed_no: bn, bed_name: bnName, occupied: false, student_id: null, name: '', class_name: '', status: '' };
          }
          if (!inScope(c.user, o.class_name, o.student_campus)) {
            return { bed_no: bn, bed_name: bnName, occupied: true, masked: true, student_id: null, name: '已占(他班)', class_name: '', status: o.status };
          }
          return {
            bed_no: bn,
            bed_name: bnName,
            occupied: true,
            student_id: o.student_id,
            name: o.name,
            class_name: o.class_name || '',
            status: o.status,
          };
        });
        const holderOk = !d.key_holder_id || inScope(c.user, d.key_holder_class, d.key_holder_campus);
        const stayInfo = summarizeDormStayDays(d, roomOcc, 0);
        const out = {
          ...d,
          campus: d.campus || '',
          room_type: normRoomType(d.room_type),
          stay_days: stayInfo.fixedDays,
          occ_days: stayInfo.occDays,
          effective_stay_days: stayInfo.effectiveDays,
          is_mixed_days: stayInfo.isMixedDays,
          stay_days_label: stayInfo.label,
          class_id: d.class_id || null,
          class_name: d.class_name || '',
          is_mixed: !d.class_id,
          key_code: d.key_code || '',
          key_holder_id: holderOk ? (d.key_holder_id || null) : null,
          key_holder_name: holderOk ? (d.key_holder_name || '') : '他班学员',
          key_status: d.key_status || 'idle',
          key_updated_at: d.key_updated_at || '',
          key_updated_by: d.key_updated_by || '',
          used: usedMap.get(d.id) || 0,
          bed_names: bedNames,
          beds_map: bedsMap,
          unnumbered_count: unnumbered.length,
        };
        delete out.key_holder_class;
        delete out.key_holder_campus;
        return out;
      });
      const occ = occAll
        .filter(o => inScope(c.user, o.class_name, o.student_campus))
        .map(o => {
          const bn = Number(o.bed_no) || 0;
          const bedName = bn > 0 ? (normalizeBedNames(o.bed_names, o.beds)[bn - 1] || `${bn}号床`) : '';
          const pub = publicStudent(o);
          delete pub.bed_names;
          delete pub.beds;
          pub.bed_no = bn;
          pub.bed_name = bedName;
          pub.stay_days = parseStayDaysVal(o.stay_days);
          return pub;
        });
      const fCond = [];
      const fArgs = [];
      if (cf.active) {
        if (cf.none) fCond.push("campus=''");
        else { fCond.push('campus=?'); fArgs.push(cf.value); }
      }
      const dscF = scopeOfLikeDormFloors(c.user, q);
      if (dscF.clause) { fCond.push(dscF.clause); fArgs.push(...dscF.args); }
      const floors = q.all(
        `SELECT * FROM dorm_floors ${fCond.length ? 'WHERE ' + fCond.join(' AND ') : ''} ORDER BY campus, building, floor`,
        ...fArgs
      );
      const sc = scopeSql(c.user, 's.class_name', 's.campus');
      const pCond = [
        "s.status IN ('报到中','在训','已导入')",
        'NOT EXISTS (SELECT 1 FROM dorm_assign da WHERE da.student_id=s.id AND da.active=1)',
      ];
      const pArgs = [];
      if (cf.active) {
        if (cf.none) pCond.push("s.campus=''");
        else { pCond.push('s.campus=?'); pArgs.push(cf.value); }
      }
      if (sc.clause) { pCond.push(sc.clause); pArgs.push(...sc.args); }
      const pendingLimit = 2000;
      const pendingRaw = q.all(
        `SELECT s.id, s.name, s.idcard, s.sex, s.phone, s.campus, s.class_name, s.status, s.checkin_at,
                s.major, s.health_status, s.requests, s.lodging, s.room_type, s.stay_days, s.lodging_fee_target, s.face_audit,
                CASE WHEN ${feeOkSql('s')} THEN 1 ELSE 0 END AS fee_ok_flag,
                COALESCE((SELECT paid FROM fee_state fs WHERE fs.student_id=s.id AND fs.item='住宿费' LIMIT 1), 0) AS lodging_paid_flag
         FROM students s
         WHERE ${pCond.join(' AND ')}
         ORDER BY CASE WHEN fee_ok_flag=1 THEN 0 ELSE 1 END,
                  CASE s.status WHEN '报到中' THEN 0 WHEN '在训' THEN 1 ELSE 2 END,
                  s.id ASC
         LIMIT ?`,
        ...pArgs, pendingLimit + 1
      );
      const pendingTruncated = pendingRaw.length > pendingLimit;
      const pending = (pendingTruncated ? pendingRaw.slice(0, pendingLimit) : pendingRaw).map(r => {
        const pub = publicStudent(r);
        pub.campus = pub.campus || '';
        pub.lodging = r.lodging || '';
        pub.room_type = normRoomType(r.room_type);
        pub.stay_days = parseStayDaysVal(r.stay_days);
        pub.lodging_fee_target = Number(r.lodging_fee_target) || 0;
        pub.lodging_paid = r.lodging === '走读' || Number(r.lodging_paid_flag) === 1;
        pub.fee_ok = Number(r.fee_ok_flag) === 1;
        delete pub.fee_ok_flag;
        return pub;
      });
      const roomTypes = [...new Set(dorms.map(d => d.room_type).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh-CN'));
      const stayDayOptions = [...new Set([
        ...dorms.flatMap(d => [d.stay_days, ...(d.occ_days || [])]),
        ...pending.map(p => p.stay_days),
      ].filter(n => Number(n) > 0))].sort((a, b) => a - b);
      return {
        dorms,
        room_types: roomTypes,
        stay_days_options: stayDayOptions,
        lodging_standards: getLodgingStandards(q),
        floors,
        occupants: occ,
        pending,
        pending_truncated: pendingTruncated,
        pending_limit: pendingLimit,
        unassigned_count: unassignedCount,
      };
    }},

    { m: 'POST', p: '/api/dorms/floor-sex', perm: 'dorm.manage', audit: '楼层性别设置', h: (c) => {
      const campus = normCampus(c.body.campus);
      const building = String(c.body.building || '').trim().slice(0, 40);
      const floor = Number(c.body.floor);
      const sex = c.body.sex;
      if (!building) throw new ApiError(400, '楼栋必填');
      if (!Number.isInteger(floor) || floor < 1 || floor > 200) throw new ApiError(400, '楼层需为 ≥1 的整数');
      if (sex !== '男' && sex !== '女') throw new ApiError(400, '性别必须是「男」或「女」');
      assertBuildingScope(c.user, campus, building, true);
      let updated = 0;
      D.tx(() => {
        const floorRooms = q.all('SELECT * FROM dorms WHERE campus=? AND building=? AND floor=?', campus, building, floor);
        const sc = (c.user && c.user._scope) || { type: 'all' };
        if (sc.type === 'custom' && !(Array.isArray(sc.buildings) && sc.buildings.length) && Array.isArray(sc.dorms) && sc.dorms.length && !floorRooms.length) {
          throw new ApiError(403, '你的数据范围仅限指定宿舍房间，不能设置空楼层性别');
        }
        for (const rm of floorRooms) assertDormInScope(c.user, rm, q);
        const occRoom = q.one(
          `SELECT d.room, d.sex FROM dorms d
           WHERE d.campus=? AND d.building=? AND d.floor=? AND d.sex<>?
             AND EXISTS (SELECT 1 FROM dorm_assign da WHERE da.dorm_id=d.id AND da.active=1)
           LIMIT 1`,
          campus, building, floor, sex
        );
        if (occRoom) {
          throw new ApiError(400, `${floor}层 ${occRoom.room} 已有学生入住，请先退床后再修改楼层性别`);
        }
        upsertFloorSex(campus, building, floor, sex);
        const r = q.run('UPDATE dorms SET sex=? WHERE campus=? AND building=? AND floor=?', sex, campus, building, floor);
        updated = Number(r && r.changes) || 0;
      });
      c.emit('dorms');
      return { ok: true, updated };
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
        assertDormInScope(c.user, old, q);
        const nextCampus = c.body.campus !== undefined ? normCampus(c.body.campus) : (old.campus || '');
        assertBuildingScope(c.user, nextCampus, building, true);
        const used = usedBeds(old.id);
        const maxBedRow = q.one('SELECT COALESCE(MAX(bed_no), 0) AS m FROM dorm_assign WHERE dorm_id=? AND active=1', old.id);
        const maxBedNo = Number(maxBedRow && maxBedRow.m) || 0;
        if (nextCampus !== (old.campus || '') && used > 0) throw new ApiError(400, '宿舍已有人入住，请先退床后再更换归属校区');
        if (sex !== old.sex && used > 0) throw new ApiError(400, '宿舍已有人入住，不能改性别');
        if (beds < used) throw new ApiError(400, `已住 ${used} 人，床位数不能小于在住人数`);
        if (beds < maxBedNo) throw new ApiError(400, `当前已有 ${maxBedNo} 号床入住，床位数不能小于最大在宿床号`);
        // 先检重名（409 含「重名」字样），再检楼层性别一致性
        const dup = q.one('SELECT id FROM dorms WHERE campus=? AND building=? AND room=? AND id<>?', nextCampus, building, room, old.id);
        if (dup) throw new ApiError(409, '该校区该楼栋已有这个宿舍号（不能与现有宿舍重名）');
        checkFloorSexConsistency(nextCampus, building, floor, sex, old.id);
        const nextClassId = Object.prototype.hasOwnProperty.call(c.body, 'class_id')
          ? resolveDormClassId(c.body.class_id, nextCampus)
          : (old.class_id || null);
        const nextBedNames = cleanBedNamesJson(c.body.bed_names, beds);
        const nextKeyCode = c.body.key_code !== undefined ? String(c.body.key_code || '').trim().slice(0, 30) : (old.key_code || '');
        const parsedDormRt = c.body.room_type !== undefined
          ? parseRoomTypeAndDays(c.body.room_type, c.body.stay_days !== undefined ? c.body.stay_days : old.stay_days)
          : { room_type: normRoomType(old.room_type), stay_days: c.body.stay_days !== undefined ? parseStayDaysVal(c.body.stay_days) : parseStayDaysVal(old.stay_days) };
        const nextRoomType = parsedDormRt.room_type;
        const nextStayDays = c.body.stay_days !== undefined ? parseStayDaysVal(c.body.stay_days) : parsedDormRt.stay_days;
        try {
          D.tx(() => {
            q.run(
              'UPDATE dorms SET campus=?, building=?, floor=?, room=?, sex=?, beds=?, bad=?, note=?, class_id=?, bed_names=?, key_code=?, room_type=?, stay_days=? WHERE id=?',
              nextCampus, building, floor, room, sex, beds, c.body.bad ? 1 : 0, String(c.body.note || '').slice(0, 200),
              nextClassId, nextBedNames !== null ? nextBedNames : (old.bed_names || '[]'), nextKeyCode, nextRoomType, nextStayDays, old.id
            );
            upsertFloorSex(nextCampus, building, floor, sex);
          });
        } catch (e) {
          if (/UNIQUE/i.test(String(e.message))) throw new ApiError(409, '该校区该楼栋已有这个宿舍号（不能与现有宿舍重名）');
          throw e;
        }
        c.emit('dorms');
        return { ok: true };
      }
      const campus = normCampus(c.body.campus);
      assertBuildingScope(c.user, campus, building, false);
      // 先检重名（409 含「重名」字样），再检楼层性别一致性
      if (q.one('SELECT id FROM dorms WHERE campus=? AND building=? AND room=?', campus, building, room)) {
        throw new ApiError(409, '该校区该楼栋已有这个宿舍号（不能与现有宿舍重名）');
      }
      checkFloorSexConsistency(campus, building, floor, sex, null);
      const classId = resolveDormClassId(c.body.class_id, campus);
      const bedNamesJson = cleanBedNamesJson(c.body.bed_names, beds) || '[]';
      const keyCode = String(c.body.key_code || '').trim().slice(0, 30);
      const parsedNewRt = parseRoomTypeAndDays(c.body.room_type, c.body.stay_days);
      const roomType = parsedNewRt.room_type;
      const stayDays = parsedNewRt.stay_days;
      D.tx(() => {
        q.run(
          'INSERT INTO dorms(campus,building,floor,room,sex,beds,bad,note,class_id,bed_names,key_code,room_type,stay_days) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
          campus, building, floor, room, sex, beds, c.body.bad ? 1 : 0, String(c.body.note || '').slice(0, 200), classId, bedNamesJson, keyCode, roomType, stayDays
        );
        upsertFloorSex(campus, building, floor, sex);
      });
      c.emit('dorms');
      return { ok: true };
    }},

    { m: 'POST', p: '/api/dorms/batch-create', perm: 'dorm.manage', audit: '批量建宿舍', h: (c) => {
      const rooms = Array.isArray(c.body.rooms) ? c.body.rooms : [];
      if (!rooms.length) throw new ApiError(400, '请提供要创建的宿舍列表');
      if (rooms.length > 500) throw new ApiError(400, '单次最多批量创建 500 间宿舍');
      const defCampus = normCampus(c.body.campus);
      const skipExisting = c.body.skip_existing !== false;
      const batchFloorSex = new Map();
      if (Array.isArray(c.body.floor_sexes)) {
        for (const fs of c.body.floor_sexes) {
          if (!fs || typeof fs !== 'object') continue;
          const cp = fs.campus !== undefined ? normCampus(fs.campus) : defCampus;
          const bld = String(fs.building || '').trim().slice(0, 40);
          const fl = Number(fs.floor);
          const sx = fs.sex;
          if (!bld || !Number.isInteger(fl) || (sx !== '男' && sx !== '女')) continue;
          const fk = `${cp}\0${bld}\0${fl}`;
          if (batchFloorSex.has(fk) && batchFloorSex.get(fk) !== sx) {
            throw new ApiError(400, `同楼层性别必须一致（${bld} ${fl}层）`);
          }
          batchFloorSex.set(fk, sx);
        }
      } else if (c.body.floor_sexes && typeof c.body.floor_sexes === 'object') {
        for (const [k, sx] of Object.entries(c.body.floor_sexes)) {
          if (sx !== '男' && sx !== '女') continue;
          const parts = k.split('#');
          if (parts.length === 2) {
            batchFloorSex.set(`${defCampus}\0${parts[0].trim()}\0${Number(parts[1])}`, sx);
          } else if (parts.length === 3) {
            batchFloorSex.set(`${parts[0].trim()}\0${parts[1].trim()}\0${Number(parts[2])}`, sx);
          }
        }
      }
      let created = 0;
      let skipped = 0;
      const errors = [];
      D.tx(() => {
        for (let i = 0; i < rooms.length; i++) {
          const it = rooms[i] || {};
          const campus = it.campus !== undefined ? normCampus(it.campus) : defCampus;
          const building = String(it.building || '').trim().slice(0, 40);
          const floor = Number(it.floor);
          const room = String(it.room || '').trim().slice(0, 30);
          const sex = it.sex === '女' ? '女' : '男';
          const beds = Number(it.beds);
          if (!building || !room) { errors.push({ idx: i + 1, msg: '缺楼栋或宿舍号' }); continue; }
          if (!Number.isInteger(floor) || floor < 1 || floor > 200) { errors.push({ idx: i + 1, msg: `${room} 楼层非法` }); continue; }
          if (!Number.isInteger(beds) || beds < 1 || beds > 20) { errors.push({ idx: i + 1, msg: `${room} 床位数需 1-20` }); continue; }
          assertBuildingScope(c.user, campus, building, false);
          const fk = `${campus}\0${building}\0${floor}`;
          if (batchFloorSex.has(fk) && batchFloorSex.get(fk) !== sex) {
            throw new ApiError(400, `同楼层性别必须一致（${building} ${floor}层）`);
          }
          batchFloorSex.set(fk, sex);
        }
        for (const [fk, sx] of batchFloorSex) {
          const [cp, bld, flStr] = fk.split('\0');
          assertBuildingScope(c.user, cp, bld, false);
          checkFloorSexConsistency(cp, bld, Number(flStr), sx, null);
        }
        for (let i = 0; i < rooms.length; i++) {
          const it = rooms[i] || {};
          const campus = it.campus !== undefined ? normCampus(it.campus) : defCampus;
          const building = String(it.building || '').trim().slice(0, 40);
          const floor = Number(it.floor);
          const room = String(it.room || '').trim().slice(0, 30);
          const sex = it.sex === '女' ? '女' : '男';
          const beds = Number(it.beds);
          if (!building || !room || !Number.isInteger(floor) || floor < 1 || floor > 200 || !Number.isInteger(beds) || beds < 1 || beds > 20) {
            continue;
          }
          if (q.one('SELECT id FROM dorms WHERE campus=? AND building=? AND room=?', campus, building, room)) {
            if (skipExisting) { skipped += 1; continue; }
            errors.push({ idx: i + 1, msg: `${campus ? campus + ' ' : ''}${building} ${room} 已存在` });
            continue;
          }
          const classId = resolveDormClassId(it.class_id, campus);
          const bedNamesJson = cleanBedNamesJson(it.bed_names, beds) || '[]';
          const keyCode = String(it.key_code || '').trim().slice(0, 30);
          const parsedItRt = parseRoomTypeAndDays(
            it.room_type !== undefined ? it.room_type : c.body.room_type,
            it.stay_days !== undefined ? it.stay_days : c.body.stay_days
          );
          const roomType = parsedItRt.room_type;
          const stayDays = parsedItRt.stay_days;
          q.run(
            'INSERT INTO dorms(campus,building,floor,room,sex,beds,bad,note,class_id,bed_names,key_code,room_type,stay_days) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
            campus, building, floor, room, sex, beds, it.bad ? 1 : 0, String(it.note || '').slice(0, 200), classId, bedNamesJson, keyCode, roomType, stayDays
          );
          created += 1;
        }
        for (const [fk, sx] of batchFloorSex) {
          const [cp, bld, flStr] = fk.split('\0');
          upsertFloorSex(cp, bld, Number(flStr), sx);
        }
      });
      if (created > 0) c.emit('dorms');
      return { ok: true, created, skipped, errors };
    }},

    { m: 'POST', p: '/api/dorms/delete', perm: 'dorm.manage', audit: '宿舍删除', h: (c) => {
      const did = intId(c.body.id);
      const d = did ? q.one('SELECT * FROM dorms WHERE id=?', did) : null;
      if (!d) throw new ApiError(404, '找不到宿舍');
      assertDormInScope(c.user, d);
      if (usedBeds(d.id)) throw new ApiError(400, '宿舍有人住，不能删');
      q.run('DELETE FROM dorms WHERE id=?', d.id);
      c.emit('dorms');
      return { ok: true };
    }},

    { m: 'POST', p: '/api/dorms/batch-delete', perm: 'dorm.manage', audit: '批量删除宿舍', h: (c) => {
      const hasIds = Array.isArray(c.body.ids);
      const building = String(c.body.building || '').trim().slice(0, 40);
      if (!hasIds && !building) throw new ApiError(400, '请指定要删除的宿舍 ID 列表或楼栋名');
      let ids = [];
      if (hasIds) {
        ids = [...new Set(c.body.ids.map(intId).filter(Boolean))];
        if (!ids.length) throw new ApiError(400, '请先勾选要删除的宿舍');
        if (ids.length > 500) throw new ApiError(400, '单次最多批量删除 500 间宿舍');
      }
      let deleted = 0;
      let skippedOccupied = 0;
      D.tx(() => {
        let rows;
        if (hasIds) {
          rows = q.all(`SELECT id, campus, building FROM dorms WHERE id IN (${ids.map(() => '?').join(',')})`, ...ids);
        } else if (Object.prototype.hasOwnProperty.call(c.body, 'campus') && c.body.campus !== undefined) {
          const campusVal = c.body.campus === '__none__' ? '' : normCampus(c.body.campus);
          rows = q.all('SELECT id, campus, building FROM dorms WHERE building=? AND campus=?', building, campusVal);
        } else {
          rows = q.all('SELECT id, campus, building FROM dorms WHERE building=?', building);
        }
        for (const d of rows) assertDormInScope(c.user, d, q);
        for (const d of rows) {
          if (usedBeds(d.id) > 0) {
            skippedOccupied += 1;
            continue;
          }
          q.run('DELETE FROM dorms WHERE id=?', d.id);
          deleted += 1;
        }
      });
      if (deleted > 0) c.emit('dorms');
      return { ok: true, deleted, skipped_occupied: skippedOccupied };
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
        const dm = q.one('SELECT * FROM dorms WHERE id=?', cur.dorm_id);
        if (dm) {
          assertDormInScope(c.user, dm, q);
          if (dm.key_status === 'held' && Number(dm.key_holder_id) === s.id) {
            throw new ApiError(400, '该生为本宿舍钥匙保管人，请先将钥匙归还老师或转交同宿舍同学后再退床');
          }
        }
        prev = dm ? `${dm.building} ${dm.room}` : `#${cur.dorm_id}`;
        q.run('UPDATE dorm_assign SET active=0 WHERE id=?', cur.id);
        if (s.status === '在训') q.run("UPDATE students SET status='报到中' WHERE id=?", s.id);
        audit(c.user.username, '宿舍退床', String(s.id), `${s.name} 退离 ${prev}${c.body.note ? '：' + String(c.body.note).slice(0, 80) : ''}`);
      });
      c.emit('dorms,students');
      return { ok: true, prev };
    }},

    { m: 'POST', p: '/api/dorm/batch-unassign', perm: 'dorm.assign', h: (c) => {
      const hasStudentIds = Array.isArray(c.body.student_ids) && c.body.student_ids.length > 0;
      const hasDormId = c.body.dorm_id !== undefined && c.body.dorm_id !== null && c.body.dorm_id !== '';
      const hasDormIds = Array.isArray(c.body.dorm_ids) && c.body.dorm_ids.length > 0;
      const building = String(c.body.building || '').trim().slice(0, 40);
      if (!hasStudentIds && !hasDormId && !hasDormIds && !building) {
        throw new ApiError(400, '请指定要批量退床的学生、宿舍或楼栋');
      }

      const skipped = [];
      let cleared = 0;
      const clearedNames = [];
      const scopeDesc = [];

      D.tx(() => {
        let targets = [];
        if (hasStudentIds) {
          const sids = [...new Set(c.body.student_ids.map(intId).filter(Boolean))];
          if (!sids.length) throw new ApiError(400, '请先勾选要退床的学生');
          if (sids.length > 500) throw new ApiError(400, '单次最多批量退床 500 人');
          for (const sid of sids) {
            const stu = getStudent(c, sid);
            const row = q.one(
              `SELECT da.id AS assign_id, da.student_id, da.dorm_id,
                      s.name, s.status, s.class_name, s.campus AS student_campus,
                      d.campus AS dorm_campus, d.building, d.floor, d.room, d.sex,
                      d.key_status, d.key_holder_id
               FROM dorm_assign da
               JOIN students s ON s.id=da.student_id
               JOIN dorms d ON d.id=da.dorm_id
               WHERE da.student_id=? AND da.active=1`,
              stu.id
            );
            if (!row) {
              skipped.push({ student_id: stu.id, name: stu.name, reason: '当前没有在住宿舍' });
              continue;
            }
            targets.push(row);
          }
          scopeDesc.push(`指定学员 ${sids.length} 人`);
        } else if (hasDormId) {
          const did = intId(c.body.dorm_id);
          const dm = did ? q.one('SELECT * FROM dorms WHERE id=?', did) : null;
          if (!dm) throw new ApiError(404, '找不到宿舍');
          assertDormInScope(c.user, dm, q);
          targets = q.all(
            `SELECT da.id AS assign_id, da.student_id, da.dorm_id,
                    s.name, s.status, s.class_name, s.campus AS student_campus,
                    d.campus AS dorm_campus, d.building, d.floor, d.room, d.sex,
                    d.key_status, d.key_holder_id
             FROM dorm_assign da
             JOIN students s ON s.id=da.student_id
             JOIN dorms d ON d.id=da.dorm_id
             WHERE da.dorm_id=? AND da.active=1
             ORDER BY da.bed_no ASC, da.id ASC`,
            dm.id
          );
          scopeDesc.push(`${dm.building} ${dm.room}`);
        } else if (hasDormIds) {
          const dids = [...new Set(c.body.dorm_ids.map(intId).filter(Boolean))];
          if (!dids.length) throw new ApiError(400, '请先勾选要清空床位的宿舍');
          if (dids.length > 200) throw new ApiError(400, '单次最多同时清空 200 间宿舍');
          const dorms = q.all(`SELECT * FROM dorms WHERE id IN (${dids.map(() => '?').join(',')})`, ...dids);
          for (const dm of dorms) assertDormInScope(c.user, dm, q);
          if (dorms.length) {
            const okIds = dorms.map(d => d.id);
            targets = q.all(
              `SELECT da.id AS assign_id, da.student_id, da.dorm_id,
                      s.name, s.status, s.class_name, s.campus AS student_campus,
                      d.campus AS dorm_campus, d.building, d.floor, d.room, d.sex,
                      d.key_status, d.key_holder_id
               FROM dorm_assign da
               JOIN students s ON s.id=da.student_id
               JOIN dorms d ON d.id=da.dorm_id
               WHERE da.dorm_id IN (${okIds.map(() => '?').join(',')}) AND da.active=1
               ORDER BY d.building, d.floor, d.room, da.bed_no`,
              ...okIds
            );
          }
          scopeDesc.push(`指定 ${dids.length} 间宿舍`);
        } else {
          const cond = ['da.active=1', 'd.building=?'];
          const args = [building];
          if (Object.prototype.hasOwnProperty.call(c.body, 'campus') && c.body.campus !== undefined && c.body.campus !== '') {
            if (c.body.campus === '__none__') cond.push("d.campus=''");
            else { cond.push('d.campus=?'); args.push(normCampus(c.body.campus)); }
          }
          if (c.body.floor !== undefined && c.body.floor !== null && c.body.floor !== '') {
            const fl = Number(c.body.floor);
            if (!Number.isInteger(fl) || fl < -5 || fl > 99) throw new ApiError(400, '楼层参数无效');
            cond.push('d.floor=?');
            args.push(fl);
            scopeDesc.push(`${building} ${fl}层`);
          } else {
            scopeDesc.push(building);
          }
          if (c.body.sex === '男' || c.body.sex === '女') {
            cond.push('d.sex=?');
            args.push(c.body.sex);
            scopeDesc.push(`${c.body.sex}生`);
          }
          targets = q.all(
            `SELECT da.id AS assign_id, da.student_id, da.dorm_id,
                    s.name, s.status, s.class_name, s.campus AS student_campus,
                    d.campus AS dorm_campus, d.building, d.floor, d.room, d.sex,
                    d.key_status, d.key_holder_id
             FROM dorm_assign da
             JOIN students s ON s.id=da.student_id
             JOIN dorms d ON d.id=da.dorm_id
             WHERE ${cond.join(' AND ')}
             ORDER BY d.floor, d.room, da.bed_no`,
            ...args
          );
        }

        for (const r of targets) {
          const dormRef = { id: r.dorm_id, campus: r.dorm_campus, building: r.building };
          if (!dormInScope(c.user, dormRef, q)) {
            skipped.push({ student_id: r.student_id, name: r.name, reason: `宿舍 ${r.building} ${r.room} 不在你的数据范围内` });
            continue;
          }
          if (!inScope(c.user, r.class_name, r.student_campus)) {
            skipped.push({ student_id: null, name: '他班学员', reason: '不在你的数据范围内' });
            continue;
          }
          if (BLOCKED_DORM_STATUSES.includes(r.status)) {
            skipped.push({ student_id: r.student_id, name: r.name, reason: `状态为「${r.status}」，不能退床` });
            continue;
          }
          if (r.key_status === 'held' && Number(r.key_holder_id) === Number(r.student_id)) {
            skipped.push({ student_id: r.student_id, name: r.name, reason: `该生为 ${r.building} ${r.room} 钥匙保管人，请先归还或转交钥匙后再退床` });
            continue;
          }
          q.run('UPDATE dorm_assign SET active=0 WHERE id=?', r.assign_id);
          if (r.status === '在训') q.run("UPDATE students SET status='报到中' WHERE id=?", r.student_id);
          cleared += 1;
          clearedNames.push(r.name);
        }

        if (cleared > 0) {
          const sample = clearedNames.slice(0, 6).join('、') + (clearedNames.length > 6 ? ` 等${clearedNames.length}人` : '');
          audit(
            c.user.username,
            '批量退床',
            `${cleared}人`,
            `${scopeDesc.join('·')}：已退床 ${sample}${skipped.length ? `（跳过 ${skipped.length} 人）` : ''}${c.body.note ? ' · ' + String(c.body.note).slice(0, 80) : ''}`
          );
        }
      });
      if (cleared > 0) c.emit('dorms,students');
      return { ok: true, cleared, skipped };
    }},

    { m: 'POST', p: '/api/dorm/quick-assign', perm: 'dorm.assign', h: (c) => {
      const s = getStudent(c, c.body.student_id);
      if (BLOCKED_DORM_STATUSES.includes(s.status)) throw new ApiError(400, `该生状态为「${s.status}」，不能分配宿舍`);
      const strategy = c.body.strategy === 'compact' ? 'compact' : 'class';
      const bFilter = String(c.body.building || '').trim();
      const allowStayMix = !!c.body.allow_stay_days_mix;
      let picked = null;
      let assignedBed = 0;
      let usedTailMix = false;
      try {
        D.tx(() => {
          if (activeAssign(s.id)) throw new ApiError(400, '该生已有在住宿舍，如需换房请用调换/编辑');
          const lfg = assertLodgingPaidOrOverride(q, c, s, '分配宿舍');
          const fg = lfg.overridden ? lfg : assertFeePaidOrOverride(q, c, s, '分配宿舍');
          const stuCampus = normCampus(s.campus);
          const stuType = normRoomType(s.room_type);
          const stuDays = parseStayDaysVal(s.stay_days);
          const usedMap = new Map(q.all('SELECT dorm_id, COUNT(*) AS n FROM dorm_assign WHERE active=1 GROUP BY dorm_id').map(x => [x.dorm_id, x.n]));
          const occMap = getActiveRoomOccDaysMap();
          const dorms = q.all(
            bFilter
              ? `SELECT d.*, COALESCE(cl.name, '') AS class_name FROM dorms d LEFT JOIN classes cl ON cl.id=d.class_id WHERE d.bad=0 AND d.sex=? AND d.campus=? AND d.building=? ORDER BY d.building, d.floor, d.room`
              : `SELECT d.*, COALESCE(cl.name, '') AS class_name FROM dorms d LEFT JOIN classes cl ON cl.id=d.class_id WHERE d.bad=0 AND d.sex=? AND d.campus=? ORDER BY d.building, d.floor, d.room`,
            ...(bFilter ? [s.sex, stuCampus, bFilter] : [s.sex, stuCampus])
          ).filter(d => {
            if (!dormInScope(c.user, d, q) || !isDormAllowedForStudent(s, d) || (usedMap.get(d.id) || 0) >= d.beds) return false;
            if (stuType) {
              const dt = effectiveDormRoomType(d, stuType);
              if (dt && dt !== stuType) return false;
            }
            return true;
          });
          if (!dorms.length) {
            throw new ApiError(400, `「${stuCampus || '未分校区'}」没有适合该生的空「${s.sex}」${stuType ? `（${stuType}）` : ''}宿舍床位（专属/混合）`);
          }
          let pool = dorms;
          if (stuDays > 0) {
            const pureDorms = dorms.filter(d => {
              const info = summarizeDormStayDays(d, occMap.get(d.id) || [], 0);
              return isDormPureForStayDays(d, info.occDays, stuDays);
            });
            if (pureDorms.length > 0) {
              pool = pureDorms;
            } else {
              const firstTail = dorms[0];
              const tailInfo = summarizeDormStayDays(firstTail, occMap.get(firstTail.id) || [], 0);
              if (!allowStayMix) {
                throw makeStayDaysConflictErr(s, firstTail, stuDays, tailInfo.label || '异期', []);
              }
              usedTailMix = true;
              pool = dorms;
            }
          }
        const mateRooms = new Map();
        const mateFloors = new Set();
        if (strategy === 'class' && s.class_name) {
          const mates = q.all(
            `SELECT da.dorm_id, d.building, d.floor FROM dorm_assign da
             JOIN students st ON st.id=da.student_id
             JOIN dorms d ON d.id=da.dorm_id
             WHERE da.active=1 AND d.campus=? AND st.class_name=? AND st.sex=?`,
            stuCampus, s.class_name, s.sex
          );
          for (const m of mates) {
            mateRooms.set(m.dorm_id, (mateRooms.get(m.dorm_id) || 0) + 1);
            mateFloors.add(`${m.building}#${m.floor}`);
          }
        }
        // Tier 0 本班专属 → Tier 1 混合宿舍；同层优先拼满已开启同住期宿舍再开纯空房
        const sameDaysStarted = (d) => {
          if (stuDays <= 0) return 0;
          const info = summarizeDormStayDays(d, occMap.get(d.id) || [], 0);
          return (info.fixedDays === stuDays || info.occDays.includes(stuDays)) ? 1 : 0;
        };
        pool.sort((a, b) => {
          const ta = a.class_id ? 0 : 1;
          const tb = b.class_id ? 0 : 1;
          if (ta !== tb) return ta - tb;
          if (stuDays > 0) {
            const sa = sameDaysStarted(a);
            const sb = sameDaysStarted(b);
            if (sa !== sb) return sb - sa;
          }
          if (strategy === 'class' && s.class_name) {
            const ra = mateRooms.get(a.id) || 0;
            const rb = mateRooms.get(b.id) || 0;
            if (ra !== rb) return rb - ra;
            const fa = mateFloors.has(`${a.building}#${a.floor}`) ? 1 : 0;
            const fb = mateFloors.has(`${b.building}#${b.floor}`) ? 1 : 0;
            if (fa !== fb) return fb - fa;
            return (usedMap.get(b.id) || 0) - (usedMap.get(a.id) || 0);
          }
          return 0;
        });
        picked = pool[0];
        assignedBed = assign(s, picked, c.user, 0, fg.overridden ? fg.reason : '');
        if (['已导入', '报到中'].includes(s.status)) q.run("UPDATE students SET status='在训' WHERE id=?", s.id);
        const bedTxt = assignedBed > 0 ? ` ${bedNameOf(picked, assignedBed)}` : '';
        if (usedTailMix) {
          audit(c.user.username, 'dorm.stay_days_mix', String(s.id), `${s.name}(${stuDays}天) 尾房混住分入 ${picked.building} ${picked.room}${bedTxt}`);
        }
        audit(
          c.user.username,
          fg.overridden ? '特批分宿' : '宿舍一键分配',
          String(s.id),
          `${s.name} → ${picked.building} ${picked.room}${bedTxt}${fg.overridden ? ' 原因：' + fg.reason : ''}`
        );
        });
      } catch (e) {
        return sendStructuredError(c, e);
      }
      c.emit('dorms,students');
      return { ok: true, dorm: picked, bed_no: assignedBed, bed_name: bedNameOf(picked, assignedBed), tail_mixed: usedTailMix };
    }},

    { m: 'GET', p: '/api/dorm/history', perm: ['dorm.assign', 'dorm.view', 'student.view'], h: (c) => {
      const sid = c.query.student_id ? intId(c.query.student_id) : null;
      const did = c.query.dorm_id ? intId(c.query.dorm_id) : null;
      if (!sid && !did) throw new ApiError(400, '缺少 student_id 或 dorm_id');
      if (sid) getStudent(c, sid);
      if (did) assertDormInScope(c.user, q.one('SELECT * FROM dorms WHERE id=?', did), q);
      const rows = q.all(
        `SELECT da.id, da.student_id, da.dorm_id, da.bed_no, da.override_reason, da.at, da.by, da.active,
                COALESCE(NULLIF(u.name,''), da.by, '') AS by_name,
                s.name, s.sex, s.campus, s.class_name, s.idcard,
                d.campus AS dorm_campus, d.building, d.floor, d.room
         FROM dorm_assign da
         LEFT JOIN students s ON s.id=da.student_id
         LEFT JOIN dorms d ON d.id=da.dorm_id
         LEFT JOIN users u ON u.username=da.by
         WHERE ${sid ? 'da.student_id=?' : 'da.dorm_id=?'}
         ORDER BY da.id DESC LIMIT 50`,
        sid || did
      ).filter(r => inScope(c.user, r.class_name, r.campus) && (!r.dorm_id || dormInScope(c.user, { id: r.dorm_id, campus: r.dorm_campus, building: r.building }))).map(publicStudent);
      return { rows };
    }},

    { m: 'POST', p: '/api/dorm/auto', perm: 'dorm.assign', h: (c) => {
      const dryRun = !!c.body.dry_run;
      const strategy = c.body.strategy === 'class' ? 'class' : 'compact';
      const bFilter = String(c.body.building || '').trim();
      const sexFilter = (c.body.sex === '男' || c.body.sex === '女') ? c.body.sex : '';
      const allowTailMix = !!c.body.allow_tail_mix;
      const cf = parseCampusFilter(c.body.campus);
      let assigned = 0;
      let skippedWalkin = 0;
      let skippedUnpaidLodging = 0;
      let skippedTailMix = 0;
      let tailMixedCount = 0;
      const skipped = [];
      const details = [];
      const run = () => {
        const sc = scopeSql(c.user, 'class_name', 'campus');
        const pCond = ["status='报到中'"];
        const pArgs = [];
        if (cf.active) {
          if (cf.none) pCond.push("campus=''");
          else { pCond.push('campus=?'); pArgs.push(cf.value); }
        }
        if (sexFilter) { pCond.push('sex=?'); pArgs.push(sexFilter); }
        if (sc.clause) { pCond.push(sc.clause); pArgs.push(...sc.args); }
        const pend = q.all(
          `SELECT * FROM students WHERE ${pCond.join(' AND ')} ORDER BY ${strategy === 'class' ? 'stay_days, class_name, id' : 'stay_days, id'}`,
          ...pArgs
        );
        const activeRows = q.all('SELECT da.student_id, da.dorm_id, da.bed_no, s.stay_days FROM dorm_assign da LEFT JOIN students s ON s.id=da.student_id WHERE da.active=1');
        const usedMap = new Map();
        const usedBedSetMap = new Map();
        const roomDaysMap = new Map();
        const hasDorm = new Set();
        for (const x of activeRows) {
          hasDorm.add(x.student_id);
          usedMap.set(x.dorm_id, (usedMap.get(x.dorm_id) || 0) + 1);
          if (x.bed_no > 0) {
            let bs = usedBedSetMap.get(x.dorm_id);
            if (!bs) { bs = new Set(); usedBedSetMap.set(x.dorm_id, bs); }
            bs.add(Number(x.bed_no));
          }
          const dVal = parseStayDaysVal(x.stay_days);
          if (dVal > 0) {
            let ds = roomDaysMap.get(x.dorm_id);
            if (!ds) { ds = new Set(); roomDaysMap.set(x.dorm_id, ds); }
            ds.add(dVal);
          }
        }
        const strictFee = getSettings(q).fee_gate_strict === '1';
        const lodgingPaidSet = new Set(
          q.all("SELECT student_id FROM fee_state WHERE paid=1 AND item='住宿费'").map(x => x.student_id)
        );
        const feePaidSet = new Set(
          q.all(`SELECT s.id FROM students s WHERE ${feeOkSql('s')}`).map(x => x.id)
        );
        const dCond = ['d.bad=0'];
        const dArgs = [];
        if (cf.active) {
          if (cf.none) dCond.push("d.campus=''");
          else { dCond.push('d.campus=?'); dArgs.push(cf.value); }
        }
        if (bFilter) { dCond.push('d.building=?'); dArgs.push(bFilter); }
        if (sexFilter) { dCond.push('d.sex=?'); dArgs.push(sexFilter); }
        const dorms = q.all(
          `SELECT d.*, COALESCE(cl.name, '') AS class_name FROM dorms d LEFT JOIN classes cl ON cl.id=d.class_id WHERE ${dCond.join(' AND ')} ORDER BY d.campus, d.building, d.floor, d.room`,
          ...dArgs
        ).filter(d => dormInScope(c.user, d, q));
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
          if (s.lodging === '走读') { skippedWalkin += 1; skipped.push({ id: s.id, name: s.name, why: '走读生无需分宿' }); continue; }
          if (strictFee && !lodgingPaidSet.has(s.id)) { skippedUnpaidLodging += 1; skipped.push({ id: s.id, name: s.name, why: '缴费未齐' }); continue; }
          if (strictFee && !feePaidSet.has(s.id)) { skipped.push({ id: s.id, name: s.name, why: '缴费未齐' }); continue; }
          const stuCampus = normCampus(s.campus);
          const stuType = normRoomType(s.room_type);
          const stuDays = parseStayDaysVal(s.stay_days);
          const cands = dorms.filter(d => {
            if ((d.campus || '') !== stuCampus || d.sex !== s.sex || !isDormAllowedForStudent(s, d) || (usedMap.get(d.id) || 0) >= d.beds) return false;
            if (stuType) {
              const dt = effectiveDormRoomType(d, stuType);
              if (dt && dt !== stuType) return false;
            }
            return true;
          });
          if (!cands.length) { skipped.push({ id: s.id, name: s.name, why: `「${stuCampus || '未分校区'}」没有适合的空「${s.sex}」${stuType ? `（${stuType}）` : ''}宿舍床位` }); continue; }
          let pool = cands;
          let isTailMixed = false;
          if (stuDays > 0) {
            const pureCands = cands.filter(d => isDormPureForStayDays(d, [...(roomDaysMap.get(d.id) || [])], stuDays));
            if (pureCands.length > 0) {
              pool = pureCands;
            } else if (allowTailMix) {
              pool = cands;
              isTailMixed = true;
            } else {
              skippedTailMix += 1;
              skipped.push({ id: s.id, name: s.name, why: `仅剩异期尾房（${formatLodgingTag(stuType, stuDays)}已无同住期或整间空房，勾选「尾房允许异期混住」可合并安排）` });
              continue;
            }
          }
          // 严格遵循 Tier 0 本班专属 → Tier 1 混合宿舍；同层优先拼满已开同住期宿舍，保留整间空房
          const isStartedSameDays = (d) => {
            if (stuDays <= 0) return 0;
            const ds = roomDaysMap.get(d.id);
            return (parseStayDaysVal(d.stay_days) === stuDays || (ds && ds.has(stuDays))) ? 1 : 0;
          };
          const target = pool.slice().sort((a, b) => {
            const ta = a.class_id ? 0 : 1;
            const tb = b.class_id ? 0 : 1;
            if (ta !== tb) return ta - tb;
            if (stuDays > 0) {
              const sa = isStartedSameDays(a);
              const sb = isStartedSameDays(b);
              if (sa !== sb) return sb - sa;
            }
            if (strategy === 'class' && s.class_name) {
              const ca = (roomClasses.get(a.id) && roomClasses.get(a.id).get(s.class_name)) || 0;
              const cb = (roomClasses.get(b.id) && roomClasses.get(b.id).get(s.class_name)) || 0;
              if (ca !== cb) return cb - ca;
            }
            return 0;
          })[0];
          let bs = usedBedSetMap.get(target.id);
          if (!bs) { bs = new Set(); usedBedSetMap.set(target.id, bs); }
          const bedNo = pickMinFreeBed(target.beds, bs);
          if (!dryRun) {
            assign(s, target, c.user, bedNo, '');
            q.run(`UPDATE students SET status='在训' WHERE id=?`, s.id);
            if (isTailMixed) {
              audit(c.user.username, 'dorm.stay_days_mix', String(s.id), `${s.name}(${stuDays}天) 自动分配尾房混住至 ${target.building} ${target.room}`);
            }
          }
          if (bedNo > 0) bs.add(bedNo);
          usedMap.set(target.id, (usedMap.get(target.id) || 0) + 1);
          if (stuDays > 0) {
            let ds = roomDaysMap.get(target.id);
            if (!ds) { ds = new Set(); roomDaysMap.set(target.id, ds); }
            ds.add(stuDays);
          }
          hasDorm.add(s.id);
          if (isTailMixed) tailMixedCount += 1;
          if (strategy === 'class' && s.class_name) {
            let cm = roomClasses.get(target.id);
            if (!cm) { cm = new Map(); roomClasses.set(target.id, cm); }
            cm.set(s.class_name, (cm.get(s.class_name) || 0) + 1);
          }
          details.push({
            id: s.id,
            name: s.name,
            sex: s.sex,
            campus: target.campus || '',
            class_name: s.class_name,
            room_type: stuType,
            stay_days: stuDays,
            mixed_days: isTailMixed,
            building: target.building,
            floor: target.floor,
            room: target.room,
            bed_no: bedNo,
            bed_name: bedNameOf(target, bedNo),
          });
          assigned += 1;
        }
        if (!dryRun) {
          audit(c.user.username, '宿舍自动分配', `${assigned}人`, `策略=${strategy}${bFilter ? ' 楼栋=' + bFilter : ''}${allowTailMix ? ' 允许尾房混住' : ''} 跳过=${skipped.length}`);
        }
      };
      if (dryRun) run();
      else D.tx(run);
      if (!dryRun && assigned > 0) c.emit('dorms,students');
      return {
        dry_run: dryRun, assigned, skipped,
        skipped_walkin: skippedWalkin, skipped_unpaid_lodging: skippedUnpaidLodging,
        skipped_tail_mix: skippedTailMix, tail_mixed_count: tailMixedCount,
        details, strategy,
      };
    }},

    { m: 'POST', p: '/api/dorm/assign', perm: 'dorm.assign', audit: '宿舍分配', h: (c) => {
      const s = getStudent(c, c.body.student_id);
      if (BLOCKED_DORM_STATUSES.includes(s.status)) throw new ApiError(400, `该生状态为「${s.status}」，不能分配宿舍`);
      const did = intId(c.body.dorm_id);
      if (!did) throw new ApiError(404, '找不到宿舍');
      let out = null;
      const allowMismatch = !!c.body.allow_room_type_mismatch;
      const allowStayMix = !!c.body.allow_stay_days_mix;
      try {
        D.tx(() => {
          const d = q.one('SELECT d.*, COALESCE(cl.name, \'\') AS class_name FROM dorms d LEFT JOIN classes cl ON cl.id=d.class_id WHERE d.id=?', did);
          if (!d) throw new ApiError(404, '找不到宿舍');
          assertDormInScope(c.user, d, q);
          if (d.bad) throw new ApiError(400, '该宿舍已标记为坏宿舍，不能分配');
          assertSameCampus(s, d, '宿舍');
          if (d.sex !== s.sex) throw new ApiError(400, `性别不符：${s.sex} 生只能分「${d.sex}」宿舍`);
          assertClassExclusivity(s, d);
          const hasReqBed = c.body.bed_no !== undefined && c.body.bed_no !== null && c.body.bed_no !== '';
          const reqBed = hasReqBed ? Number(c.body.bed_no) : 0;
          if (hasReqBed && (!Number.isInteger(reqBed) || reqBed < 1 || reqBed > d.beds)) {
            throw new ApiError(400, `床位号需为 1-${d.beds} 的整数`);
          }
          const old = activeAssign(s.id);
          const used = usedBedNos(d.id);
          if (old && old.dorm_id === d.id) {
            if (!reqBed || reqBed === Number(old.bed_no)) throw new ApiError(400, '该生已在这个宿舍');
            if (used.has(reqBed)) throw new ApiError(409, `${bedNameOf(d, reqBed)}已被占用`);
            const assignedBed = assign(s, d, c.user, reqBed, old.override_reason || '');
            audit(c.user.username, '同房换床', String(s.id), `${s.name} ${d.building} ${d.room} → ${bedNameOf(d, assignedBed)}`);
            out = { ok: true, dorm_id: d.id, bed_no: assignedBed, bed_name: bedNameOf(d, assignedBed), switched: true };
            return;
          }
          if (old && old.dorm_id !== d.id) {
            const oldDorm = q.one('SELECT * FROM dorms WHERE id=?', old.dorm_id);
            if (oldDorm) assertDormInScope(c.user, oldDorm, q);
            if (oldDorm && oldDorm.key_status === 'held' && Number(oldDorm.key_holder_id) === s.id) {
              throw new ApiError(400, `该生为原宿舍（${oldDorm.building} ${oldDorm.room}）钥匙保管人，请先将钥匙归还老师或转交同宿舍同学后再换房`);
            }
          }
          const lfg = assertLodgingPaidOrOverride(q, c, s, '分配宿舍');
          const fg = lfg.overridden ? lfg : assertFeePaidOrOverride(q, c, s, '分配宿舍');
          const stuType = normRoomType(s.room_type);
          const dormType = effectiveDormRoomType(d, stuType);
          const mismatch = !!(stuType && dormType && stuType !== dormType);
          if (mismatch && !allowMismatch) {
            throw makeRoomTypeMismatchErr(s, d, stuType, dormType);
          }
          const stayRes = checkDormStayDaysRule(c, s, d, { allowMix: allowStayMix, excludeStudentId: s.id });
          if (reqBed > 0 && used.has(reqBed)) throw new ApiError(409, `${bedNameOf(d, reqBed)}已被占用`);
          if (usedBeds(d.id) >= d.beds) throw new ApiError(400, '该宿舍床位已满');
          const assignedBed = assign(s, d, c.user, reqBed, fg.overridden ? fg.reason : '');
          if (fg.overridden) {
            audit(c.user.username, '特批分宿', String(s.id), `${s.name} → ${d.building} ${d.room} ${bedNameOf(d, assignedBed)} 原因：${fg.reason}`);
          }
          if (mismatch && allowMismatch) {
            audit(c.user.username, 'dorm.room_type_mismatch', String(s.id), `${s.name} 意向「${stuType}」跨户型分入 ${d.building} ${d.room}「${dormType}」`);
          }
          if (stayRes.mixed && allowStayMix) {
            audit(c.user.username, 'dorm.stay_days_mix', String(s.id), `${s.name}(${stayRes.stuDays}天) ${stayRes.isTailRoom ? '尾房混住' : '特批混住'}分入 ${d.building} ${d.room}(${stayRes.targetDesc})`);
          }
          if (['已导入', '报到中'].includes(s.status)) q.run(`UPDATE students SET status='在训' WHERE id=?`, s.id);
          out = { ok: true, dorm_id: d.id, bed_no: assignedBed, bed_name: bedNameOf(d, assignedBed) };
        });
      } catch (e) {
        return sendStructuredError(c, e);
      }
      c.emit('dorms,students');
      return out;
    }},

    { m: 'POST', p: '/api/dorm/swap', perm: 'dorm.assign', h: (c) => {
      const a = getStudent(c, c.body.a);
      const b = getStudent(c, c.body.b);
      if (a.id === b.id) throw new ApiError(400, '不能选择同一个学生');
      if (BLOCKED_DORM_STATUSES.includes(a.status) || BLOCKED_DORM_STATUSES.includes(b.status)) {
        throw new ApiError(400, '离校办理中或已离校的学生不能调换宿舍');
      }
      if (a.sex !== b.sex) throw new ApiError(400, '只能同性别学生之间调换宿舍');
      if (normCampus(a.campus) !== normCampus(b.campus)) {
        throw new ApiError(400, `不能跨校区调换宿舍：${a.name} 属「${a.campus || '未分校区'}」，${b.name} 属「${b.campus || '未分校区'}」`);
      }
      const allowMismatch = !!c.body.allow_room_type_mismatch;
      const allowStayMix = !!c.body.allow_stay_days_mix;
      try {
        D.tx(() => {
          const aa = activeAssign(a.id);
          const bb = activeAssign(b.id);
          if (!aa && !bb) throw new ApiError(400, '两人都没有宿舍，请用「分配」');
          if (aa && bb && aa.dorm_id === bb.dorm_id) throw new ApiError(400, '两人已在同一宿舍');
          const dormA = aa ? q.one('SELECT d.*, COALESCE(cl.name, \'\') AS class_name FROM dorms d LEFT JOIN classes cl ON cl.id=d.class_id WHERE d.id=?', aa.dorm_id) : null;
          const dormB = bb ? q.one('SELECT d.*, COALESCE(cl.name, \'\') AS class_name FROM dorms d LEFT JOIN classes cl ON cl.id=d.class_id WHERE d.id=?', bb.dorm_id) : null;
          if (aa && !dormA) throw new ApiError(404, '找不到甲学生当前宿舍');
          if (bb && !dormB) throw new ApiError(404, '找不到乙学生当前宿舍');
          if (dormA) {
            assertDormInScope(c.user, dormA, q);
            assertSameCampus(b, dormA, '宿舍');
            assertClassExclusivity(b, dormA);
          }
          if (dormB) {
            assertDormInScope(c.user, dormB, q);
            assertSameCampus(a, dormB, '宿舍');
            assertClassExclusivity(a, dormB);
          }
          if (dormA && dormA.key_status === 'held' && Number(dormA.key_holder_id) === a.id) {
            throw new ApiError(400, `${a.name} 为原宿舍（${dormA.building} ${dormA.room}）钥匙保管人，请先归还或转交钥匙后再调换`);
          }
          if (dormB && dormB.key_status === 'held' && Number(dormB.key_holder_id) === b.id) {
            throw new ApiError(400, `${b.name} 为原宿舍（${dormB.building} ${dormB.room}）钥匙保管人，请先归还或转交钥匙后再调换`);
          }
          const checkRoomType = (stu, targetDorm, leavingStudentId) => {
            if (!targetDorm) return;
            const st = normRoomType(stu.room_type);
            const dt = effectiveDormRoomType(targetDorm, st);
            if (st && dt && st !== dt) {
              if (!allowMismatch) throw makeRoomTypeMismatchErr(stu, targetDorm, st, dt);
              audit(c.user.username, 'dorm.room_type_mismatch', String(stu.id), `${stu.name} 意向「${st}」跨户型调入 ${targetDorm.building} ${targetDorm.room}「${dt}」`);
            }
            const sr = checkDormStayDaysRule(c, stu, targetDorm, { allowMix: allowStayMix, excludeStudentId: leavingStudentId || 0 });
            if (sr.mixed && allowStayMix) {
              audit(c.user.username, 'dorm.stay_days_mix', String(stu.id), `${stu.name}(${sr.stuDays}天) 调宿混住入 ${targetDorm.building} ${targetDorm.room}(${sr.targetDesc})`);
            }
          };
          const t = now();
          if (aa && bb) {
            assertLodgingPaidOrOverride(q, c, a, '调换宿舍');
            assertLodgingPaidOrOverride(q, c, b, '调换宿舍');
            checkRoomType(a, dormB, b.id);
            checkRoomType(b, dormA, a.id);
            // 保留调宿历史：先停用旧记录再连同 bed_no 互换插入
            q.run('UPDATE dorm_assign SET active=0 WHERE id IN (?,?)', aa.id, bb.id);
            q.run('INSERT INTO dorm_assign(student_id,dorm_id,bed_no,at,by,active) VALUES(?,?,?,?,?,1)', a.id, bb.dorm_id, Number(bb.bed_no) || 0, t, c.user.username);
            q.run('INSERT INTO dorm_assign(student_id,dorm_id,bed_no,at,by,active) VALUES(?,?,?,?,?,1)', b.id, aa.dorm_id, Number(aa.bed_no) || 0, t, c.user.username);
          } else if (aa) {
            const lfg = assertLodgingPaidOrOverride(q, c, b, '调换宿舍');
            const fg = lfg.overridden ? lfg : assertFeePaidOrOverride(q, c, b, '调换宿舍');
            checkRoomType(b, dormA, a.id);
            q.run('UPDATE dorm_assign SET active=0 WHERE id=?', aa.id);
            q.run('INSERT INTO dorm_assign(student_id,dorm_id,bed_no,override_reason,at,by,active) VALUES(?,?,?,?,?,?,1)', b.id, aa.dorm_id, Number(aa.bed_no) || 0, fg.overridden ? fg.reason : '', t, c.user.username);
            if (['已导入', '报到中'].includes(b.status)) q.run(`UPDATE students SET status='在训' WHERE id=?`, b.id);
            if (a.status === '在训') q.run(`UPDATE students SET status='报到中' WHERE id=?`, a.id);
            if (fg.overridden) audit(c.user.username, '特批调宿', String(b.id), `${b.name} 原因：${fg.reason}`);
          } else {
            const lfg = assertLodgingPaidOrOverride(q, c, a, '调换宿舍');
            const fg = lfg.overridden ? lfg : assertFeePaidOrOverride(q, c, a, '调换宿舍');
            checkRoomType(a, dormB, b.id);
            q.run('UPDATE dorm_assign SET active=0 WHERE id=?', bb.id);
            q.run('INSERT INTO dorm_assign(student_id,dorm_id,bed_no,override_reason,at,by,active) VALUES(?,?,?,?,?,?,1)', a.id, bb.dorm_id, Number(bb.bed_no) || 0, fg.overridden ? fg.reason : '', t, c.user.username);
            if (['已导入', '报到中'].includes(a.status)) q.run(`UPDATE students SET status='在训' WHERE id=?`, a.id);
            if (b.status === '在训') q.run(`UPDATE students SET status='报到中' WHERE id=?`, b.id);
            if (fg.overridden) audit(c.user.username, '特批调宿', String(a.id), `${a.name} 原因：${fg.reason}`);
          }
          audit(c.user.username, '宿舍调换', `${a.id}/${b.id}`, `${a.name} ↔ ${b.name}`);
        });
      } catch (e) {
        return sendStructuredError(c, e);
      }
      c.emit('dorms,students');
      return { ok: true };
    }},

    { m: 'GET', p: '/api/dorm/key/logs', perm: ['dorm.view', 'dorm.assign', 'dorm.manage', 'depart.process'], h: (c) => {
      const did = intId(c.query.dorm_id);
      if (!did) throw new ApiError(400, '缺少 dorm_id');
      const dorm = q.one(
        `SELECT d.*, COALESCE(cl.name, '') AS class_name,
                COALESCE(kh.name, '') AS key_holder_name,
                COALESCE(kh.class_name, '') AS key_holder_class,
                COALESCE(kh.campus, '') AS key_holder_campus
         FROM dorms d
         LEFT JOIN classes cl ON cl.id=d.class_id
         LEFT JOIN students kh ON kh.id=d.key_holder_id
         WHERE d.id=?`,
        did
      );
      if (!dorm) throw new ApiError(404, '找不到宿舍');
      assertDormInScope(c.user, dorm, q);
      const logs = q.all(
        `SELECT kl.*,
                COALESCE(sf.name, '') AS from_student_name,
                COALESCE(sf.class_name, '') AS from_class,
                COALESCE(sf.campus, '') AS from_campus,
                COALESCE(st.name, '') AS to_student_name,
                COALESCE(st.class_name, '') AS to_class,
                COALESCE(st.campus, '') AS to_campus,
                COALESCE(NULLIF(u.name,''), kl.by, '') AS by_name
         FROM dorm_key_logs kl
         LEFT JOIN students sf ON sf.id=kl.from_student_id
         LEFT JOIN students st ON st.id=kl.to_student_id
         LEFT JOIN users u ON u.username=kl.by
         WHERE kl.dorm_id=?
         ORDER BY kl.id DESC LIMIT 50`,
        did
      ).map(kl => {
        const fromOk = !kl.from_student_id || inScope(c.user, kl.from_class, kl.from_campus);
        const toOk = !kl.to_student_id || inScope(c.user, kl.to_class, kl.to_campus);
        const out = {
          ...kl,
          from_student_id: fromOk ? kl.from_student_id : null,
          from_student_name: fromOk ? kl.from_student_name : '他班学员',
          to_student_id: toOk ? kl.to_student_id : null,
          to_student_name: toOk ? kl.to_student_name : '他班学员',
          sign_from: fromOk ? kl.sign_from : '',
          sign_to: toOk ? kl.sign_to : '',
        };
        delete out.from_class;
        delete out.from_campus;
        delete out.to_class;
        delete out.to_campus;
        return out;
      });
      const holderOk = !dorm.key_holder_id || inScope(c.user, dorm.key_holder_class, dorm.key_holder_campus);
      return {
        dorm: {
          id: dorm.id, campus: dorm.campus || '', building: dorm.building, floor: dorm.floor, room: dorm.room,
          key_code: dorm.key_code || '', key_holder_id: holderOk ? (dorm.key_holder_id || null) : null,
          key_holder_name: holderOk ? (dorm.key_holder_name || '') : '他班学员', key_status: dorm.key_status || 'idle',
          key_updated_at: dorm.key_updated_at || '', key_updated_by: dorm.key_updated_by || '',
        },
        logs,
      };
    }},

    { m: 'POST', p: '/api/dorm/key/action', perm: ['dorm.assign', 'dorm.manage', 'depart.process'], audit: '宿舍钥匙交接', h: (c) => {
      const did = intId(c.body.dorm_id);
      if (!did) throw new ApiError(400, '缺少 dorm_id');
      const action = String(c.body.action || '').trim();
      if (!['issue', 'transfer', 'return', 'lost', 'reset'].includes(action)) {
        throw new ApiError(400, '钥匙操作类型无效');
      }
      if (action === 'reset' && !c.user._system && !c.user.perms.includes('dorm.manage')) {
        throw new ApiError(403, '补配重置钥匙需要「dorm.manage」权限');
      }
      const signFrom = validateSignDataUrl(c.body.sign_from);
      const signTo = validateSignDataUrl(c.body.sign_to);
      const note = String(c.body.note || '').trim().slice(0, 200);
      const t = now();
      let outDorm = null;
      let deductAmt = 0;

      D.tx(() => {
        const d = q.one('SELECT * FROM dorms WHERE id=?', did);
        if (!d) throw new ApiError(404, '找不到宿舍');
        assertDormInScope(c.user, d, q);
        const keyCode = c.body.key_code !== undefined ? String(c.body.key_code || '').trim().slice(0, 30) : (d.key_code || '');
        let fromSid = d.key_holder_id || null;
        let toSid = null;

        if (action === 'issue') {
          const sid = intId(c.body.student_id);
          if (!sid) throw new ApiError(400, '请选择领取钥匙的在宿学员');
          if (d.key_status === 'held' && d.key_holder_id && Number(d.key_holder_id) !== sid) {
            throw new ApiError(409, '该宿舍钥匙当前已被其他同学保管，请先归还或转交');
          }
          const occ = q.one('SELECT s.id, s.name, s.status, s.class_name, s.campus FROM dorm_assign da JOIN students s ON s.id=da.student_id WHERE da.dorm_id=? AND da.student_id=? AND da.active=1', d.id, sid);
          if (!occ) throw new ApiError(400, '该学员不在本宿舍在宿名单中');
          if (!inScope(c.user, occ.class_name, occ.campus)) throw new ApiError(403, '该学员不在你的数据范围内');
          if (BLOCKED_DORM_STATUSES.includes(occ.status)) throw new ApiError(400, `学员状态为「${occ.status}」，不能领取钥匙`);
          fromSid = null;
          toSid = occ.id;
          q.run(
            "UPDATE dorms SET key_code=?, key_holder_id=?, key_status='held', key_updated_at=?, key_updated_by=? WHERE id=?",
            keyCode, occ.id, t, c.user.username, d.id
          );
        } else if (action === 'transfer') {
          if (d.key_status !== 'held' || !d.key_holder_id) {
            throw new ApiError(400, '当前宿舍钥匙不在保管状态，无需转交');
          }
          const targetId = intId(c.body.to_student_id);
          if (!targetId) throw new ApiError(400, '请选择接收钥匙的同宿舍同学');
          if (targetId === Number(d.key_holder_id)) throw new ApiError(400, '不能转交给当前保管人本人');
          const occ = q.one('SELECT s.id, s.name, s.status, s.class_name, s.campus FROM dorm_assign da JOIN students s ON s.id=da.student_id WHERE da.dorm_id=? AND da.student_id=? AND da.active=1', d.id, targetId);
          if (!occ) throw new ApiError(400, '接收人必须是本宿舍其他在宿学员');
          if (!inScope(c.user, occ.class_name, occ.campus)) throw new ApiError(403, '该接收人不在你的数据范围内');
          if (BLOCKED_DORM_STATUSES.includes(occ.status)) throw new ApiError(400, `接收人状态为「${occ.status}」，不能接收钥匙`);
          fromSid = Number(d.key_holder_id);
          toSid = occ.id;
          q.run(
            "UPDATE dorms SET key_code=?, key_holder_id=?, key_status='held', key_updated_at=?, key_updated_by=? WHERE id=?",
            keyCode, occ.id, t, c.user.username, d.id
          );
        } else if (action === 'return') {
          if (d.key_status !== 'held') throw new ApiError(400, d.key_status === 'lost' ? '钥匙已标记丢失，请先由宿管执行补配重置' : '当前钥匙不在保管状态，无需重复归还');
          if (fromSid && !c.user._system && !c.user.perms.includes('dorm.manage')) {
            const holder = q.one('SELECT class_name, campus FROM students WHERE id=?', fromSid);
            if (holder && !inScope(c.user, holder.class_name, holder.campus)) {
              throw new ApiError(403, '当前钥匙保管人不在你的数据范围内');
            }
          }
          q.run(
            "UPDATE dorms SET key_code=?, key_holder_id=NULL, key_status='returned', key_updated_at=?, key_updated_by=? WHERE id=?",
            keyCode, t, c.user.username, d.id
          );
        } else if (action === 'lost') {
          if (d.key_status !== 'held') throw new ApiError(400, '仅处于保管中的钥匙可登记丢失');
          if (fromSid && !c.user._system && !c.user.perms.includes('dorm.manage')) {
            const holder = q.one('SELECT class_name, campus FROM students WHERE id=?', fromSid);
            if (holder && !inScope(c.user, holder.class_name, holder.campus)) {
              throw new ApiError(403, '当前钥匙保管人不在你的数据范围内');
            }
          }
          const defFee = Number(getSettings(q).key_lost_fee);
          const fallbackFee = Number.isFinite(defFee) && defFee >= 0 ? defFee : 10;
          deductAmt = (c.body.deduct_amount !== undefined && c.body.deduct_amount !== '' && c.body.deduct_amount !== null)
            ? parseMoney(c.body.deduct_amount, '钥匙丢失扣款')
            : fallbackFee;
          q.run(
            "UPDATE dorms SET key_code=?, key_holder_id=NULL, key_status='lost', key_updated_at=?, key_updated_by=? WHERE id=?",
            keyCode, t, c.user.username, d.id
          );
          if (fromSid) {
            const dep = q.one('SELECT * FROM departures WHERE student_id=? AND done=0', fromSid);
            if (dep) {
              const insp = parseInspect(dep.inspect_json);
              insp.key_lock = { ok: false, note: note || '钥匙/锁丢失', deduct: deductAmt };
              q.run(
                'UPDATE departures SET deduct_key=?, clean_ok=0, inspect_json=? WHERE student_id=?',
                deductAmt, JSON.stringify(insp), fromSid
              );
            }
          }
        } else {
          q.run(
            "UPDATE dorms SET key_code=?, key_holder_id=NULL, key_status='idle', key_updated_at=?, key_updated_by=? WHERE id=?",
            keyCode, t, c.user.username, d.id
          );
        }

        q.run(
          'INSERT INTO dorm_key_logs(dorm_id,action,from_student_id,to_student_id,key_code,deduct_amount,note,sign_from,sign_to,at,by) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
          d.id, action, fromSid, toSid, keyCode, deductAmt, note, signFrom, signTo, t, c.user.username
        );
        outDorm = q.one(
          `SELECT d.*, COALESCE(kh.name, '') AS key_holder_name
           FROM dorms d LEFT JOIN students kh ON kh.id=d.key_holder_id WHERE d.id=?`,
          d.id
        );
      });
      c.emit('dorms,depart');
      return { ok: true, dorm: outDorm, deduct_amount: deductAmt };
    }},

    { m: 'POST', p: '/api/campus/claim-unassigned', auth: true, audit: '批量归属校区', h: (c) => {
      const kind = c.body.kind;
      if (!['dorm', 'supply', 'book'].includes(kind)) {
        throw new ApiError(400, '资源类型必须是 dorm / supply / book');
      }
      const needPerm = kind === 'dorm' ? 'dorm.manage' : (kind === 'supply' ? 'supply.record' : 'book.give');
      if (!c.user.perms.includes(needPerm)) throw new ApiError(403, `缺少权限「${needPerm}」`);
      if (c.user._scope && c.user._scope.type !== 'all') {
        throw new ApiError(403, '仅全校数据范围账号可批量归属校区');
      }
      const campus = normCampus(c.body.campus);
      if (!campus) throw new ApiError(400, '请选择目标校区');
      const filterIds = Array.isArray(c.body.ids)
        ? [...new Set(c.body.ids.map(intId).filter(Boolean))]
        : null;
      if (filterIds && !filterIds.length) {
        return { ok: true, moved: 0, skipped_occupied: 0, skipped_in_use: 0, skipped_conflict: 0 };
      }

      let moved = 0;
      let skippedOccupied = 0;
      let skippedInUse = 0;
      let skippedConflict = 0;
      const emitDomain = kind === 'dorm' ? 'dorms' : (kind === 'supply' ? 'supplies' : 'books');

      D.tx(() => {
        if (kind === 'dorm') {
          const rows = filterIds
            ? q.all(`SELECT * FROM dorms WHERE campus='' AND id IN (${filterIds.map(() => '?').join(',')})`, ...filterIds)
            : q.all("SELECT * FROM dorms WHERE campus='' ORDER BY building, floor, room");
          for (const d of rows) {
            if (usedBeds(d.id) > 0) { skippedOccupied += 1; continue; }
            if (q.one('SELECT id FROM dorms WHERE campus=? AND building=? AND room=?', campus, d.building, d.room)) {
              skippedConflict += 1;
              continue;
            }
            q.run('UPDATE dorms SET campus=? WHERE id=?', campus, d.id);
            q.run(
              'INSERT OR IGNORE INTO dorm_floors(campus,building,floor,sex) VALUES(?,?,?,?)',
              campus, d.building, d.floor, d.sex === '女' ? '女' : '男'
            );
            moved += 1;
          }
        } else if (kind === 'supply') {
          const rows = filterIds
            ? q.all(`SELECT * FROM supplies_catalog WHERE campus='' AND archived=0 AND id IN (${filterIds.map(() => '?').join(',')})`, ...filterIds)
            : q.all("SELECT * FROM supplies_catalog WHERE campus='' AND archived=0 ORDER BY id");
          for (const it of rows) {
            const used = q.one("SELECT COUNT(*) AS n FROM supply_state WHERE item_id=? AND status='已领'", it.id).n;
            if (used > 0) { skippedInUse += 1; continue; }
            if (q.one('SELECT id FROM supplies_catalog WHERE campus=? AND name=?', campus, it.name)) {
              skippedConflict += 1;
              continue;
            }
            q.run('UPDATE supplies_catalog SET campus=? WHERE id=?', campus, it.id);
            q.run("UPDATE inventory_log SET campus=? WHERE kind='supply' AND item_id=? AND campus=''", campus, it.id);
            moved += 1;
          }
        } else {
          const rows = filterIds
            ? q.all(`SELECT * FROM books_catalog WHERE campus='' AND archived=0 AND id IN (${filterIds.map(() => '?').join(',')})`, ...filterIds)
            : q.all("SELECT * FROM books_catalog WHERE campus='' AND archived=0 ORDER BY id");
          for (const bk of rows) {
            const used = q.one('SELECT COUNT(*) AS n FROM book_state WHERE book_id=? AND count > 0', bk.id).n;
            if (used > 0) { skippedInUse += 1; continue; }
            if (q.one('SELECT id FROM books_catalog WHERE campus=? AND name=?', campus, bk.name)) {
              skippedConflict += 1;
              continue;
            }
            q.run('UPDATE books_catalog SET campus=? WHERE id=?', campus, bk.id);
            q.run("UPDATE inventory_log SET campus=? WHERE kind='book' AND item_id=? AND campus=''", campus, bk.id);
            moved += 1;
          }
        }
      });

      if (moved > 0) c.emit(emitDomain);
      return {
        ok: true,
        moved,
        skipped_occupied: skippedOccupied,
        skipped_in_use: skippedInUse,
        skipped_conflict: skippedConflict,
      };
    }},

    // ---- 物资 ----
    { m: 'GET', p: '/api/supplies/catalog', perm: 'student.view', h: (c) => {
      const cf = parseCampusFilter(c.query.campus);
      if (cf.active && !cf.none && !campusInScope(c.user, cf.value, q)) {
        throw new ApiError(403, `校区「${cf.value}」不在你的数据范围内`);
      }
      const cs = campusScopeSql(c.user, 'campus', q);
      const unassignedCount = q.one("SELECT COUNT(*) AS n FROM supplies_catalog WHERE archived=0 AND campus=''").n;
      const cond = ['archived=0'];
      const args = [];
      if (cf.active) {
        if (cf.none) cond.push("campus=''");
        else { cond.push('campus=?'); args.push(cf.value); }
      }
      if (cs.clause) { cond.push(cs.clause); args.push(...cs.args); }
      return {
        catalog: q.all(`SELECT * FROM supplies_catalog WHERE ${cond.join(' AND ')} ORDER BY campus, id`, ...args).map(r => enrichCatalogRow(r, '件')),
        unassigned_count: unassignedCount,
      };
    }},

    { m: 'POST', p: '/api/supplies/catalog', perm: 'supply.record', audit: '物资目录', h: (c) => {
      if (c.body.delete_id !== undefined && c.body.delete_id !== null && c.body.delete_id !== '') {
        const id = intId(c.body.delete_id);
        const old = id ? q.one('SELECT * FROM supplies_catalog WHERE id=?', id) : null;
        if (!old) throw new ApiError(404, '找不到该物资');
        if (!campusInScope(c.user, old.campus, q)) {
          throw new ApiError(403, `校区「${old.campus || '未归属'}」不在你的数据范围内`);
        }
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
      if (c.body.id !== undefined && c.body.id !== null && c.body.id !== '') {
        const id = intId(c.body.id);
        const old = id ? q.one('SELECT * FROM supplies_catalog WHERE id=?', id) : null;
        if (!old) throw new ApiError(404, '找不到该物资');
        if (!campusInScope(c.user, old.campus, q)) {
          throw new ApiError(403, `校区「${old.campus || '未归属'}」不在你的数据范围内`);
        }
        const nextName = c.body.name !== undefined ? String(c.body.name || '').trim() : old.name;
        if (!nextName || nextName.length > 50) throw new ApiError(400, '物资名必填（1-50 字）');
        const nextUnit = c.body.unit !== undefined ? (String(c.body.unit || '').trim().slice(0, 10) || '件') : (old.unit || '件');
        const nextMin = c.body.min_stock !== undefined ? parseNonNegInt(c.body.min_stock, '预警线') : (Number(old.min_stock) || 0);
        const nextCampus = c.body.campus !== undefined ? normCampus(c.body.campus) : (old.campus || '');
        if (!campusInScope(c.user, nextCampus, q)) {
          throw new ApiError(403, `校区「${nextCampus || '未归属'}」不在你的数据范围内`);
        }
        if (nextCampus !== (old.campus || '')) {
          const issuedCnt = q.one("SELECT COUNT(*) AS n FROM supply_state WHERE item_id=? AND status='已领'", old.id).n;
          if (issuedCnt > 0) {
            throw new ApiError(400, `该物资仍有 ${issuedCnt} 名学生处于「已领」状态，不能直接更改归属校区`);
          }
        }
        try {
          D.tx(() => {
            q.run('UPDATE supplies_catalog SET campus=?, name=?, unit=?, min_stock=? WHERE id=?', nextCampus, nextName, nextUnit, nextMin, old.id);
            if (nextCampus !== (old.campus || '')) {
              q.run("UPDATE inventory_log SET campus=? WHERE kind='supply' AND item_id=?", nextCampus, old.id);
            }
          });
        } catch (e) {
          if (/UNIQUE/i.test(String(e.message))) throw new ApiError(409, '该校区下已存在同名物资');
          throw e;
        }
        c.emit('supplies');
        return { ok: true, id: old.id };
      }
      const defCampus = normCampus(c.body.campus);
      if (Array.isArray(c.body.items) || Array.isArray(c.body.names)) {
        const rawList = Array.isArray(c.body.items)
          ? c.body.items
          : c.body.names.map(nm => ({ name: nm }));
        const seen = new Set();
        const entries = [];
        for (const it of rawList.slice(0, 100)) {
          const obj = it && typeof it === 'object' ? it : { name: it };
          const nm = String(obj.name || '').trim().slice(0, 50);
          const cp = obj.campus !== undefined ? normCampus(obj.campus) : defCampus;
          if (!campusInScope(c.user, cp, q)) {
            throw new ApiError(403, `校区「${cp || '未归属'}」不在你的数据范围内`);
          }
          const dedupKey = cp + '\0' + nm;
          if (!nm || seen.has(dedupKey)) continue;
          seen.add(dedupKey);
          entries.push({
            campus: cp,
            name: nm,
            unit: String(obj.unit || '').trim().slice(0, 10) || '件',
            initStock: parseNonNegInt(obj.init_stock, `${nm}初始库存`),
            minStock: parseNonNegInt(obj.min_stock, `${nm}预警线`),
          });
        }
        if (!entries.length) throw new ApiError(400, '请至少填写一个物资名称');
        let added = 0, restored = 0, skipped = 0;
        D.tx(() => {
          for (const ent of entries) {
            const exist = q.one('SELECT id, archived FROM supplies_catalog WHERE campus=? AND name=?', ent.campus, ent.name);
            if (exist) {
              if (exist.archived) {
                q.run('UPDATE supplies_catalog SET archived=0, unit=?, min_stock=? WHERE id=?', ent.unit, ent.minStock, exist.id);
                if (ent.initStock > 0) {
                  adjustStock(q, { kind: 'supply', itemId: exist.id, delta: ent.initStock, action: '初始入库', note: '恢复目录初始入库', user: c.user.username });
                }
                restored += 1;
              } else skipped += 1;
            } else {
              const ins = q.run('INSERT INTO supplies_catalog(campus,name,stock,min_stock,unit) VALUES(?,?,0,?,?)', ent.campus, ent.name, ent.minStock, ent.unit);
              const newId = Number(ins.lastInsertRowid);
              if (ent.initStock > 0) {
                adjustStock(q, { kind: 'supply', itemId: newId, delta: ent.initStock, action: '初始入库', note: '新建目录初始入库', user: c.user.username });
              }
              added += 1;
            }
          }
        });
        if (added || restored) c.emit('supplies');
        return { ok: true, added, restored, skipped };
      }
      const name = String(c.body.name || '').trim();
      if (!name || name.length > 50) throw new ApiError(400, '物资名必填（1-50 字）');
      if (!campusInScope(c.user, defCampus, q)) {
        throw new ApiError(403, `校区「${defCampus || '未归属'}」不在你的数据范围内`);
      }
      const unit = String(c.body.unit || '').trim().slice(0, 10) || '件';
      const initStock = parseNonNegInt(c.body.init_stock, '初始库存');
      const minStock = parseNonNegInt(c.body.min_stock, '预警线');
      const archived = q.one('SELECT id FROM supplies_catalog WHERE campus=? AND name=? AND archived=1', defCampus, name);
      if (archived) {
        D.tx(() => {
          q.run('UPDATE supplies_catalog SET archived=0, unit=?, min_stock=? WHERE id=?', unit, minStock, archived.id);
          if (initStock > 0) {
            adjustStock(q, { kind: 'supply', itemId: archived.id, delta: initStock, action: '初始入库', note: '恢复目录初始入库', user: c.user.username });
          }
        });
        c.emit('supplies');
        return { ok: true, restored: true, id: archived.id };
      }
      let newId = null;
      D.tx(() => {
        try {
          const ins = q.run('INSERT INTO supplies_catalog(campus,name,stock,min_stock,unit) VALUES(?,?,0,?,?)', defCampus, name, minStock, unit);
          newId = Number(ins.lastInsertRowid);
        } catch (e) {
          if (/UNIQUE/i.test(String(e.message))) throw new ApiError(409, '该校区下已存在同名物资');
          throw e;
        }
        if (initStock > 0) {
          adjustStock(q, { kind: 'supply', itemId: newId, delta: initStock, action: '初始入库', note: '新建目录初始入库', user: c.user.username });
        }
      });
      c.emit('supplies');
      return { ok: true, id: newId };
    }},

    { m: 'GET', p: '/api/supplies/overview', perm: 'student.view', h: (c) => {
      const cf = parseCampusFilter(c.query.campus);
      if (cf.active && !cf.none && !campusInScope(c.user, cf.value, q)) {
        throw new ApiError(403, `校区「${cf.value}」不在你的数据范围内`);
      }
      const cs = campusScopeSql(c.user, 'campus', q);
      const unassignedCount = q.one("SELECT COUNT(*) AS n FROM supplies_catalog WHERE archived=0 AND campus=''").n;
      const catCond = ['archived=0'];
      const catArgs = [];
      if (cf.active) {
        if (cf.none) catCond.push("campus=''");
        else { catCond.push('campus=?'); catArgs.push(cf.value); }
      }
      if (cs.clause) { catCond.push(cs.clause); catArgs.push(...cs.args); }
      const catalog = q.all(`SELECT * FROM supplies_catalog WHERE ${catCond.join(' AND ')} ORDER BY campus, id`, ...catArgs);
      const sc = scopeSql(c.user, 's.class_name', 's.campus');
      const sCond = [];
      const sArgs = [];
      if (cf.active) {
        if (cf.none) sCond.push("s.campus=''");
        else { sCond.push('s.campus=?'); sArgs.push(cf.value); }
      }
      if (sc.clause) { sCond.push(sc.clause); sArgs.push(...sc.args); }
      const sWhere = sCond.length ? 'WHERE ' + sCond.join(' AND ') : '';
      const wantExport = c.query.format === 'csv' || c.query.format === 'xlsx';
      const maxRows = wantExport ? 10000 : 2000;
      const stusRaw = q.all(
        `SELECT s.id, s.name, s.idcard, s.sex, s.phone, s.campus, s.class_name, s.status,
                CASE WHEN ${feeOkSql('s')} THEN 1 ELSE 0 END AS fee_ok_flag
         FROM students s ${sWhere}
         ORDER BY CASE WHEN s.status IN ('报到中','在训') THEN 0 ELSE 1 END, s.id DESC
         LIMIT ?`,
        ...sArgs, maxRows + 1
      );
      const truncated = stusRaw.length > maxRows;
      const stus = truncated ? stusRaw.slice(0, maxRows) : stusRaw;
      const recs = q.all(
        `SELECT ss.student_id, ss.item_id, ss.status, ss.note, ss.at, ss.by,
                COALESCE(NULLIF(u.name,''), ss.by, '') AS by_name
         FROM supply_state ss
         JOIN students s ON s.id=ss.student_id
         LEFT JOIN users u ON u.username=ss.by
         ${sWhere}`,
        ...sArgs
      );
      const byStu = new Map();
      for (const r of recs) {
        let m = byStu.get(r.student_id);
        if (!m) { m = {}; byStu.set(r.student_id, m); }
        m[r.item_id] = r;
      }
      const catStats = catalog.map(it => ({ ...enrichCatalogRow(it, '件'), got: 0, lack: 0, ret: 0, unissued: 0 }));
      const catById = new Map(catStats.map(x => [x.id, x]));
      const students = stus.map(raw => {
        const s = publicStudent(raw);
        s.fee_ok = Number(raw.fee_ok_flag) === 1;
        delete s.fee_ok_flag;
        const im = byStu.get(s.id) || {};
        let got = 0, lack = 0, ret = 0, latestAt = '', latestBy = '';
        for (const it of catalog) {
          if (String(it.campus || '') !== String(s.campus || '')) continue;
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
          ['姓名', '性别', '校区', '班级', '状态', ...catalog.map(x => x.name), '最近登记', '经办人'],
          ...students.map(s => [
            s.name, s.sex, s.campus || '未分校区', s.class_name || '未分班', s.status,
            ...catalog.map(it => {
              const r = s.items[it.id];
              return r ? (r.note ? `${r.status}(${r.note})` : r.status) : '未领';
            }),
            fmtDT(s.latest_at) || '', s.latest_by_name || '',
          ]),
        ], `物资领取明细_${today()}`, '物资明细');
      }
      const classes = [...new Set(stus.map(s => s.class_name).filter(Boolean))].sort();
      return { catalog: catStats, students, classes, truncated, limit: maxRows, unassigned_count: unassignedCount };
    }},

    { m: 'POST', p: '/api/supply/list', perm: 'student.view', h: (c) => {
      const s = getStudent(c, c.body.student_id);
      const stuCampus = normCampus(s.campus);
      return {
        records: q.all(
          `SELECT ss.*, COALESCE(NULLIF(u.name,''), ss.by, '') AS by_name, sc.name, sc.archived,
                  sc.campus, sc.stock, sc.min_stock, sc.unit
           FROM supply_state ss
           JOIN supplies_catalog sc ON sc.id=ss.item_id
           LEFT JOIN users u ON u.username=ss.by
           WHERE ss.student_id=?`,
          s.id
        ),
        catalog: q.all('SELECT * FROM supplies_catalog WHERE archived=0 AND campus=? ORDER BY id', stuCampus).map(r => enrichCatalogRow(r, '件')),
      };
    }},

    { m: 'POST', p: '/api/supply/set', perm: 'supply.record', audit: '物资登记', h: (c) => {
      const s = getStudent(c, c.body.student_id);
      if (s.status === '已离校') throw new ApiError(400, '该学员已离校，不能变更物资领取状态');
      const itemId = intId(c.body.item_id);
      const item = itemId ? q.one('SELECT * FROM supplies_catalog WHERE id=? AND archived=0', itemId) : null;
      if (!item) throw new ApiError(404, '找不到该物资');
      assertSameCampus(s, item, '物资');
      if (!['已领', '未领', '缺'].includes(c.body.status)) {
        throw new ApiError(400, '目标状态必须是：已领/未领/缺');
      }
      const st = c.body.status;
      const note = String(c.body.note || '').slice(0, 200);
      const reason = String(c.body.reason || '').trim().slice(0, 120);
      const strict = isStrictStock(q);
      let nextStock = Number(item.stock) || 0;
      D.tx(() => {
        const cur = q.one('SELECT status FROM supply_state WHERE student_id=? AND item_id=?', s.id, item.id);
        const oldSt = cur ? cur.status : '未领';
        let fg = { overridden: false, reason: '' };
        if (st === '已领' && oldSt !== '已领') {
          fg = assertFeePaidOrOverride(q, c, s, '领取物资');
        }
        q.run(
          `INSERT INTO supply_state(student_id,item_id,status,note,at,by) VALUES(?,?,?,?,?,?)
           ON CONFLICT(student_id,item_id) DO UPDATE SET status=excluded.status, note=excluded.note, at=excluded.at, by=excluded.by`,
          s.id, item.id, st, fg.overridden && !note ? `特批：${fg.reason}` : note, now(), c.user.username
        );
        const delta = (oldSt !== '已领' && st === '已领') ? -1 : (oldSt === '已领' && st !== '已领' ? 1 : 0);
        if (delta !== 0) {
          const action = reason ? '误操作修正' : (delta < 0 ? '发放' : '退回');
          const logNote = reason ? `${oldSt}→${st}｜${reason}` : (fg.overridden ? `特批：${fg.reason}` : (note || `${s.name} ${oldSt}→${st}`));
          const sr = adjustStock(q, { kind: 'supply', itemId: item.id, delta, action, studentId: s.id, note: logNote, user: c.user.username, strict: delta < 0 && strict });
          nextStock = sr.stockAfter;
        }
        if (fg.overridden) audit(c.user.username, '特批领物资', String(s.id), `${s.name} ${item.name} 原因：${fg.reason}`);
      });
      c.emit('supplies');
      return { ok: true, stock: nextStock };
    }},

    { m: 'POST', p: '/api/supply/batch-set', perm: 'supply.record', audit: '批量物资登记', h: (c) => {
      const t = now();
      let updated = 0;
      let skippedUnpaid = 0;
      const reason = String(c.body.reason || '').trim().slice(0, 120);
      const strict = isStrictStock(q);
      const validSt = (x) => {
        if (!['已领', '未领', '缺'].includes(x)) throw new ApiError(400, `目标状态「${String(x ?? '')}」无效（仅支持 已领/未领/缺）`);
        return x;
      };
      D.tx(() => {
        if (c.body.student_id && Array.isArray(c.body.items)) {
          const s = getStudent(c, c.body.student_id);
          if (s.status === '已离校') throw new ApiError(400, '该学员已离校，不能批量变更物资领取状态');
          let feeChecked = false;
          let overrideReason = '';
          for (const it of c.body.items.slice(0, 200)) {
            const itemId = intId(it && it.item_id);
            const item = itemId ? q.one('SELECT id, campus FROM supplies_catalog WHERE id=? AND archived=0', itemId) : null;
            if (!item) continue;
            const cur = q.one('SELECT status, note FROM supply_state WHERE student_id=? AND item_id=?', s.id, item.id);
            if (cur && cur.status === '已还' && !reason) continue;
            const oldSt = cur ? cur.status : '未领';
            const st = validSt(it.status);
            const rawNote = String(it.note || '').trim().slice(0, 200);
            if (cur && cur.status === st && String(cur.note || '') === rawNote) continue;
            assertSameCampus(s, item, '物资');
            if (st === '已领' && oldSt !== '已领' && !feeChecked) {
              const fg = assertFeePaidOrOverride(q, c, s, '领取物资');
              if (fg.overridden) {
                overrideReason = fg.reason;
                audit(c.user.username, '特批领物资', String(s.id), `${s.name} 批量领取 原因：${fg.reason}`);
              }
              feeChecked = true;
            }
            const note = overrideReason && st === '已领' && !rawNote ? `特批：${overrideReason}` : rawNote;
            q.run(
              `INSERT INTO supply_state(student_id,item_id,status,note,at,by) VALUES(?,?,?,?,?,?)
               ON CONFLICT(student_id,item_id) DO UPDATE SET status=excluded.status, note=excluded.note, at=excluded.at, by=excluded.by`,
              s.id, item.id, st, note, t, c.user.username
            );
            const delta = (oldSt !== '已领' && st === '已领') ? -1 : (oldSt === '已领' && st !== '已领' ? 1 : 0);
            if (delta !== 0) {
              const action = reason ? '误操作修正' : (delta < 0 ? '发放' : '退回');
              const logNote = reason ? `${oldSt}→${st}｜${reason}` : (overrideReason && delta < 0 ? `特批：${overrideReason}` : (rawNote || `${s.name} ${oldSt}→${st}`));
              adjustStock(q, { kind: 'supply', itemId: item.id, delta, action, studentId: s.id, note: logNote, user: c.user.username, strict: delta < 0 && strict });
            }
            updated += 1;
          }
          return;
        }
        const sids = Array.isArray(c.body.student_ids) ? [...new Set(c.body.student_ids.map(intId).filter(Boolean))] : [];
        if (!sids.length || sids.length > 500) throw new ApiError(400, '请选择 1-500 名学生');
        const st = validSt(c.body.status || '已领');
        const note = String(c.body.note || reason || '').trim().slice(0, 200);
        const explicitItemIds = c.body.all_items
          ? null
          : (Array.isArray(c.body.item_ids)
              ? [...new Set(c.body.item_ids.map(intId).filter(Boolean))]
              : [intId(c.body.item_id)].filter(Boolean));
        if (!c.body.all_items && !explicitItemIds.length) throw new ApiError(400, '请选择物资项或先维护物资目录');
        const explicitItems = explicitItemIds
          ? explicitItemIds.map(iid => q.one('SELECT id, campus FROM supplies_catalog WHERE id=? AND archived=0', iid)).filter(Boolean)
          : null;
        if (!c.body.all_items && !explicitItems.length) throw new ApiError(400, '找不到所选物资项');
        const strictFee = st === '已领' && getSettings(q).fee_gate_strict === '1';
        for (const sid of sids) {
          const s = getStudent(c, sid);
          if (s.status === '已离校') continue;
          let stuOverridden = false;
          if (strictFee) {
            if (c.body.override_fee) {
              const fg = assertFeePaidOrOverride(q, c, s, '领取物资');
              stuOverridden = fg.overridden;
              if (stuOverridden) audit(c.user.username, '特批领物资', String(s.id), `${s.name} 批量发放 原因：${fg.reason}`);
            } else {
              // 批量未特批时跳过未缴齐学生
              if (!feeAllPaid(q, s)) { skippedUnpaid += 1; continue; }
            }
          }
          const stuCampus = normCampus(s.campus);
          const targetItems = c.body.all_items
            ? q.all('SELECT id, campus FROM supplies_catalog WHERE archived=0 AND campus=?', stuCampus)
            : explicitItems;
          if (!targetItems.length) throw new ApiError(400, `「${stuCampus || '未分校区'}」尚未配置物资目录`);
          for (const item of targetItems) {
            if (!c.body.all_items) assertSameCampus(s, item, '物资');
            const iid = item.id;
            const cur = q.one('SELECT status FROM supply_state WHERE student_id=? AND item_id=?', s.id, iid);
            if (cur && cur.status === '已还' && !reason) continue;
            const oldSt = cur ? cur.status : '未领';
            if (cur && oldSt === st && !note) continue;
            q.run(
              `INSERT INTO supply_state(student_id,item_id,status,note,at,by) VALUES(?,?,?,?,?,?)
               ON CONFLICT(student_id,item_id) DO UPDATE SET status=excluded.status, note=excluded.note, at=excluded.at, by=excluded.by`,
              s.id, iid, st, note, t, c.user.username
            );
            const delta = (oldSt !== '已领' && st === '已领') ? -1 : (oldSt === '已领' && st !== '已领' ? 1 : 0);
            if (delta !== 0) {
              const action = reason ? '误操作修正' : (delta < 0 ? '发放' : '退回');
              const logNote = reason ? `${oldSt}→${st}｜${reason}` : (note || `${s.name} ${oldSt}→${st}`);
              adjustStock(q, { kind: 'supply', itemId: iid, delta, action, studentId: s.id, note: logNote, user: c.user.username, strict: delta < 0 && strict });
            }
            updated += 1;
          }
        }
      });
      if (updated > 0) c.emit('supplies');
      return { ok: true, updated, skipped_unpaid: skippedUnpaid };
    }},

    // ---- 发书 ----
    { m: 'GET', p: '/api/books/catalog', perm: 'student.view', h: (c) => {
      const cf = parseCampusFilter(c.query.campus);
      if (cf.active && !cf.none && !campusInScope(c.user, cf.value, q)) {
        throw new ApiError(403, `校区「${cf.value}」不在你的数据范围内`);
      }
      const cs = campusScopeSql(c.user, 'campus', q);
      const unassignedCount = q.one("SELECT COUNT(*) AS n FROM books_catalog WHERE archived=0 AND campus=''").n;
      const cond = ['archived=0'];
      const args = [];
      if (cf.active) {
        if (cf.none) cond.push("campus=''");
        else { cond.push('campus=?'); args.push(cf.value); }
      }
      if (cs.clause) { cond.push(cs.clause); args.push(...cs.args); }
      return {
        catalog: q.all(`SELECT * FROM books_catalog WHERE ${cond.join(' AND ')} ORDER BY campus, id`, ...args).map(r => enrichCatalogRow(r, '本')),
        unassigned_count: unassignedCount,
      };
    }},

    { m: 'POST', p: '/api/books/catalog', perm: 'book.give', audit: '书目维护', h: (c) => {
      if (c.body.delete_id !== undefined && c.body.delete_id !== null && c.body.delete_id !== '') {
        const id = intId(c.body.delete_id);
        const old = id ? q.one('SELECT * FROM books_catalog WHERE id=?', id) : null;
        if (!old) throw new ApiError(404, '找不到该书');
        if (!campusInScope(c.user, old.campus, q)) {
          throw new ApiError(403, `校区「${old.campus || '未归属'}」不在你的数据范围内`);
        }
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
      if (c.body.id !== undefined && c.body.id !== null && c.body.id !== '') {
        const id = intId(c.body.id);
        const old = id ? q.one('SELECT * FROM books_catalog WHERE id=?', id) : null;
        if (!old) throw new ApiError(404, '找不到该书');
        if (!campusInScope(c.user, old.campus, q)) {
          throw new ApiError(403, `校区「${old.campus || '未归属'}」不在你的数据范围内`);
        }
        const nextName = c.body.name !== undefined ? String(c.body.name || '').trim() : old.name;
        if (!nextName || nextName.length > 60) throw new ApiError(400, '书名必填（1-60 字）');
        const nextUnit = c.body.unit !== undefined ? (String(c.body.unit || '').trim().slice(0, 10) || '本') : (old.unit || '本');
        const nextMin = c.body.min_stock !== undefined ? parseNonNegInt(c.body.min_stock, '预警线') : (Number(old.min_stock) || 0);
        const nextCampus = c.body.campus !== undefined ? normCampus(c.body.campus) : (old.campus || '');
        if (!campusInScope(c.user, nextCampus, q)) {
          throw new ApiError(403, `校区「${nextCampus || '未归属'}」不在你的数据范围内`);
        }
        if (nextCampus !== (old.campus || '')) {
          const issuedCnt = q.one('SELECT COUNT(*) AS n FROM book_state WHERE book_id=? AND count > 0', old.id).n;
          if (issuedCnt > 0) {
            throw new ApiError(400, `该教材已有 ${issuedCnt} 名学生持有，不能直接更改归属校区`);
          }
        }
        try {
          D.tx(() => {
            q.run('UPDATE books_catalog SET campus=?, name=?, unit=?, min_stock=? WHERE id=?', nextCampus, nextName, nextUnit, nextMin, old.id);
            if (nextCampus !== (old.campus || '')) {
              q.run("UPDATE inventory_log SET campus=? WHERE kind='book' AND item_id=?", nextCampus, old.id);
            }
          });
        } catch (e) {
          if (/UNIQUE/i.test(String(e.message))) throw new ApiError(409, '该校区下已存在同名教材');
          throw e;
        }
        c.emit('books');
        return { ok: true, id: old.id };
      }
      const defCampus = normCampus(c.body.campus);
      if (Array.isArray(c.body.items) || Array.isArray(c.body.names)) {
        const rawList = Array.isArray(c.body.items)
          ? c.body.items
          : c.body.names.map(nm => ({ name: nm }));
        const seen = new Set();
        const entries = [];
        for (const it of rawList.slice(0, 100)) {
          const obj = it && typeof it === 'object' ? it : { name: it };
          const nm = String(obj.name || '').trim().slice(0, 60);
          const cp = obj.campus !== undefined ? normCampus(obj.campus) : defCampus;
          if (!campusInScope(c.user, cp, q)) {
            throw new ApiError(403, `校区「${cp || '未归属'}」不在你的数据范围内`);
          }
          const dedupKey = cp + '\0' + nm;
          if (!nm || seen.has(dedupKey)) continue;
          seen.add(dedupKey);
          entries.push({
            campus: cp,
            name: nm,
            unit: String(obj.unit || '').trim().slice(0, 10) || '本',
            initStock: parseNonNegInt(obj.init_stock, `${nm}初始库存`),
            minStock: parseNonNegInt(obj.min_stock, `${nm}预警线`),
          });
        }
        if (!entries.length) throw new ApiError(400, '请至少填写一个书目名称');
        let added = 0, restored = 0, skipped = 0;
        D.tx(() => {
          for (const ent of entries) {
            const exist = q.one('SELECT id, archived FROM books_catalog WHERE campus=? AND name=?', ent.campus, ent.name);
            if (exist) {
              if (exist.archived) {
                q.run('UPDATE books_catalog SET archived=0, unit=?, min_stock=? WHERE id=?', ent.unit, ent.minStock, exist.id);
                if (ent.initStock > 0) {
                  adjustStock(q, { kind: 'book', itemId: exist.id, delta: ent.initStock, action: '初始入库', note: '恢复书目初始入库', user: c.user.username });
                }
                restored += 1;
              } else skipped += 1;
            } else {
              const ins = q.run('INSERT INTO books_catalog(campus,name,stock,min_stock,unit) VALUES(?,?,0,?,?)', ent.campus, ent.name, ent.minStock, ent.unit);
              const newId = Number(ins.lastInsertRowid);
              if (ent.initStock > 0) {
                adjustStock(q, { kind: 'book', itemId: newId, delta: ent.initStock, action: '初始入库', note: '新建书目初始入库', user: c.user.username });
              }
              added += 1;
            }
          }
        });
        if (added || restored) c.emit('books');
        return { ok: true, added, restored, skipped };
      }
      const name = String(c.body.name || '').trim();
      if (!name || name.length > 60) throw new ApiError(400, '书名必填（1-60 字）');
      if (!campusInScope(c.user, defCampus, q)) {
        throw new ApiError(403, `校区「${defCampus || '未归属'}」不在你的数据范围内`);
      }
      const unit = String(c.body.unit || '').trim().slice(0, 10) || '本';
      const initStock = parseNonNegInt(c.body.init_stock, '初始库存');
      const minStock = parseNonNegInt(c.body.min_stock, '预警线');
      const archived = q.one('SELECT id FROM books_catalog WHERE campus=? AND name=? AND archived=1', defCampus, name);
      if (archived) {
        D.tx(() => {
          q.run('UPDATE books_catalog SET archived=0, unit=?, min_stock=? WHERE id=?', unit, minStock, archived.id);
          if (initStock > 0) {
            adjustStock(q, { kind: 'book', itemId: archived.id, delta: initStock, action: '初始入库', note: '恢复书目初始入库', user: c.user.username });
          }
        });
        c.emit('books');
        return { ok: true, restored: true, id: archived.id };
      }
      let newId = null;
      D.tx(() => {
        try {
          const ins = q.run('INSERT INTO books_catalog(campus,name,stock,min_stock,unit) VALUES(?,?,0,?,?)', defCampus, name, minStock, unit);
          newId = Number(ins.lastInsertRowid);
        } catch (e) {
          if (/UNIQUE/i.test(String(e.message))) throw new ApiError(409, '该校区下已存在同名教材');
          throw e;
        }
        if (initStock > 0) {
          adjustStock(q, { kind: 'book', itemId: newId, delta: initStock, action: '初始入库', note: '新建书目初始入库', user: c.user.username });
        }
      });
      c.emit('books');
      return { ok: true, id: newId };
    }},

    { m: 'POST', p: '/api/book/give', perm: 'book.give', audit: '发书', h: (c) => {
      const s = getStudent(c, c.body.student_id);
      if (s.status === '已离校') throw new ApiError(400, '该学员已离校，不能发放或退回教材');
      const bookId = intId(c.body.book_id);
      const book = bookId ? q.one('SELECT * FROM books_catalog WHERE id=? AND archived=0', bookId) : null;
      if (!book) throw new ApiError(404, '找不到该书');
      assertSameCampus(s, book, '教材');
      if (c.body.delta !== undefined && c.body.delta !== 1 && c.body.delta !== -1) {
        throw new ApiError(400, '发书/退书变动量 delta 仅支持 1 或 -1');
      }
      const delta = c.body.delta === -1 ? -1 : 1;
      const t = now();
      const strict = isStrictStock(q);
      let nextCount = 0;
      let nextStock = Number(book.stock) || 0;
      D.tx(() => {
        if (delta === -1) {
          const cur = q.one('SELECT count FROM book_state WHERE student_id=? AND book_id=?', s.id, book.id);
          if (!cur || cur.count <= 0) {
            nextCount = 0;
            return;
          }
          nextCount = cur.count - 1;
          q.run('UPDATE book_state SET count=?, at=?, by=? WHERE student_id=? AND book_id=?', nextCount, t, c.user.username, s.id, book.id);
          const sr = adjustStock(q, { kind: 'book', itemId: book.id, delta: 1, action: '退回', studentId: s.id, note: `${s.name} 退回 1`, user: c.user.username });
          nextStock = sr.stockAfter;
          return;
        }
        const fg = assertFeePaidOrOverride(q, c, s, '领取教材');
        if (!c.body.force) {
          const cur = q.one('SELECT count FROM book_state WHERE student_id=? AND book_id=?', s.id, book.id);
          const oldCount = cur ? Number(cur.count) : 0;
          if (oldCount >= 1) {
            throw new ApiError(400, `该生已领过《${book.name}》（当前 ${oldCount} 本），每人同书限发 1 本；如因丢书需补发请使用「改数量 / 补发」`);
          }
        }
        q.run(
          `INSERT INTO book_state(student_id,book_id,count,at,by) VALUES(?,?,1,?,?)
           ON CONFLICT(student_id,book_id) DO UPDATE SET count=count+1, at=excluded.at, by=excluded.by`,
          s.id, book.id, t, c.user.username
        );
        nextCount = q.one('SELECT count FROM book_state WHERE student_id=? AND book_id=?', s.id, book.id).count;
        const sr = adjustStock(q, { kind: 'book', itemId: book.id, delta: -1, action: '发放', studentId: s.id, note: fg.overridden ? `特批：${fg.reason}` : `${s.name} 发放 1`, user: c.user.username, strict });
        nextStock = sr.stockAfter;
        if (fg.overridden) audit(c.user.username, '特批领书', String(s.id), `${s.name} 《${book.name}》 原因：${fg.reason}`);
      });
      c.emit('books');
      return { ok: true, count: nextCount, stock: nextStock };
    }},

    { m: 'POST', p: '/api/book/batch-give', perm: 'book.give', audit: '批量发书', h: (c) => {
      const sids = Array.isArray(c.body.student_ids) ? [...new Set(c.body.student_ids.map(intId).filter(Boolean))] : [];
      if (!sids.length || sids.length > 500) throw new ApiError(400, '请选择 1-500 名学生');
      if (c.body.delta !== undefined && c.body.delta !== 1 && c.body.delta !== -1) {
        throw new ApiError(400, '发书/退书变动量 delta 仅支持 1 或 -1');
      }
      const delta = c.body.delta === -1 ? -1 : 1;
      const explicitBookIds = c.body.all_books ? null : [intId(c.body.book_id)].filter(Boolean);
      if (!c.body.all_books && !explicitBookIds.length) throw new ApiError(400, '请选择教材或先维护教材书目');
      const explicitBooks = explicitBookIds
        ? explicitBookIds.map(bid => q.one('SELECT id, campus FROM books_catalog WHERE id=? AND archived=0', bid)).filter(Boolean)
        : null;
      if (!c.body.all_books && !explicitBooks.length) throw new ApiError(400, '找不到所选教材');
      const t = now();
      const strict = delta === 1 && isStrictStock(q);
      const strictFee = delta === 1 && getSettings(q).fee_gate_strict === '1';
      let updated = 0;
      let skipped = 0;
      let skippedUnpaid = 0;
      const force = !!c.body.force;
      D.tx(() => {
        for (const sid of sids) {
          const s = getStudent(c, sid);
          if (s.status === '已离校') { skipped += 1; continue; }
          if (strictFee) {
            if (c.body.override_fee) {
              const fg = assertFeePaidOrOverride(q, c, s, '领取教材');
              if (fg.overridden) audit(c.user.username, '特批领书', String(s.id), `${s.name} 批量发书 原因：${fg.reason}`);
            } else {
              if (!feeAllPaid(q, s)) {
                skipped += 1;
                skippedUnpaid += 1;
                continue;
              }
            }
          }
          const stuCampus = normCampus(s.campus);
          const targetBooks = c.body.all_books
            ? q.all('SELECT id, campus FROM books_catalog WHERE archived=0 AND campus=?', stuCampus)
            : explicitBooks;
          if (!targetBooks.length) throw new ApiError(400, `「${stuCampus || '未分校区'}」尚未配置教材书目`);
          for (const book of targetBooks) {
            if (!c.body.all_books) assertSameCampus(s, book, '教材');
            const bid = book.id;
            if (delta === -1) {
              const cur = q.one('SELECT count FROM book_state WHERE student_id=? AND book_id=?', s.id, bid);
              if (cur && cur.count > 0) {
                q.run('UPDATE book_state SET count=?, at=?, by=? WHERE student_id=? AND book_id=?', cur.count - 1, t, c.user.username, s.id, bid);
                adjustStock(q, { kind: 'book', itemId: bid, delta: 1, action: '退回', studentId: s.id, note: `${s.name} 批量退回 1`, user: c.user.username });
                updated += 1;
              }
            } else {
              if (!force) {
                const cur = q.one('SELECT count FROM book_state WHERE student_id=? AND book_id=?', s.id, bid);
                if (cur && Number(cur.count) >= 1) {
                  skipped += 1;
                  continue;
                }
              }
              q.run(
                `INSERT INTO book_state(student_id,book_id,count,at,by) VALUES(?,?,1,?,?)
                 ON CONFLICT(student_id,book_id) DO UPDATE SET count=count+1, at=excluded.at, by=excluded.by`,
                s.id, bid, t, c.user.username
              );
              adjustStock(q, { kind: 'book', itemId: bid, delta: -1, action: '发放', studentId: s.id, note: `${s.name} 批量发放 1`, user: c.user.username, strict });
              updated += 1;
            }
          }
        }
      });
      if (updated > 0) c.emit('books');
      return { ok: true, updated, skipped, skipped_unpaid: skippedUnpaid };
    }},

    { m: 'GET', p: '/api/books/overview', perm: 'student.view', h: (c) => {
      const cf = parseCampusFilter(c.query.campus);
      if (cf.active && !cf.none && !campusInScope(c.user, cf.value, q)) {
        throw new ApiError(403, `校区「${cf.value}」不在你的数据范围内`);
      }
      const cs = campusScopeSql(c.user, 'campus', q);
      const unassignedCount = q.one("SELECT COUNT(*) AS n FROM books_catalog WHERE archived=0 AND campus=''").n;
      const catCond = ['archived=0'];
      const catArgs = [];
      if (cf.active) {
        if (cf.none) catCond.push("campus=''");
        else { catCond.push('campus=?'); catArgs.push(cf.value); }
      }
      if (cs.clause) { catCond.push(cs.clause); catArgs.push(...cs.args); }
      const catalog = q.all(`SELECT * FROM books_catalog WHERE ${catCond.join(' AND ')} ORDER BY campus, id`, ...catArgs);
      const sc = scopeSql(c.user, 's.class_name', 's.campus');
      const sCond = [];
      const sArgs = [];
      if (cf.active) {
        if (cf.none) sCond.push("s.campus=''");
        else { sCond.push('s.campus=?'); sArgs.push(cf.value); }
      }
      if (sc.clause) { sCond.push(sc.clause); sArgs.push(...sc.args); }
      const sWhere = sCond.length ? 'WHERE ' + sCond.join(' AND ') : '';
      const wantExport = c.query.format === 'csv' || c.query.format === 'xlsx';
      const maxRows = wantExport ? 10000 : 2000;
      const stusRaw = q.all(
        `SELECT s.id, s.name, s.idcard, s.sex, s.phone, s.campus, s.class_name, s.status,
                CASE WHEN ${feeOkSql('s')} THEN 1 ELSE 0 END AS fee_ok_flag
         FROM students s ${sWhere}
         ORDER BY CASE WHEN s.status IN ('报到中','在训') THEN 0 ELSE 1 END, s.id DESC
         LIMIT ?`,
        ...sArgs, maxRows + 1
      );
      const truncated = stusRaw.length > maxRows;
      const stus = truncated ? stusRaw.slice(0, maxRows) : stusRaw;
      const recs = q.all(
        `SELECT bs.student_id, bs.book_id, bs.count, bs.at, bs.by,
                COALESCE(NULLIF(u.name,''), bs.by, '') AS by_name
         FROM book_state bs
         JOIN students s ON s.id=bs.student_id
         LEFT JOIN users u ON u.username=bs.by
         ${sWhere}`,
        ...sArgs
      );
      const byStu = new Map();
      for (const r of recs) {
        let m = byStu.get(r.student_id);
        if (!m) { m = {}; byStu.set(r.student_id, m); }
        m[r.book_id] = r;
      }
      const catStats = catalog.map(bk => ({ ...enrichCatalogRow(bk, '本'), total_count: 0, student_count: 0 }));
      const catById = new Map(catStats.map(x => [x.id, x]));
      const students = stus.map(raw => {
        const s = publicStudent(raw);
        s.fee_ok = Number(raw.fee_ok_flag) === 1;
        delete s.fee_ok_flag;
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
          ['姓名', '性别', '校区', '班级', '状态', ...catalog.map(x => x.name), '总本数', '最近发放', '经办人'],
          ...students.map(s => [
            s.name, s.sex, s.campus || '未分校区', s.class_name || '未分班', s.status,
            ...catalog.map(bk => (s.items[bk.id] && s.items[bk.id].count) || 0),
            s.total_count, fmtDT(s.latest_at) || '', s.latest_by_name || '',
          ]),
        ], `教材发放明细_${today()}`, '发书明细');
      }
      const classes = [...new Set(stus.map(s => s.class_name).filter(Boolean))].sort();
      return { catalog: catStats, students, classes, truncated, limit: maxRows, unassigned_count: unassignedCount };
    }},

    { m: 'POST', p: '/api/book/list', perm: 'student.view', h: (c) => {
      const s = getStudent(c, c.body.student_id);
      const stuCampus = normCampus(s.campus);
      return {
        records: q.all(
          `SELECT bs.*, COALESCE(NULLIF(u.name,''), bs.by, '') AS by_name, bc.name,
                  bc.campus, bc.stock, bc.min_stock, bc.unit
           FROM book_state bs
           JOIN books_catalog bc ON bc.id=bs.book_id
           LEFT JOIN users u ON u.username=bs.by
           WHERE bs.student_id=?`,
          s.id
        ),
        catalog: q.all('SELECT * FROM books_catalog WHERE archived=0 AND campus=? ORDER BY id', stuCampus).map(r => enrichCatalogRow(r, '本')),
      };
    }},

    // ---- 出入库库存与误操作修正 ----
    { m: 'POST', p: '/api/inventory/adjust', auth: true, audit: '库存调整', h: (c) => {
      const kind = c.body.kind === 'book' ? 'book' : (c.body.kind === 'supply' ? 'supply' : '');
      if (!kind) throw new ApiError(400, '品类必须是 supply 或 book');
      const needPerm = kind === 'supply' ? 'supply.record' : 'book.give';
      if (!c.user.perms.includes(needPerm)) throw new ApiError(403, `缺少权限「${needPerm}」`);
      const itemId = intId(c.body.item_id);
      if (!itemId) throw new ApiError(404, '找不到该目录项');
      const mode = c.body.mode;
      if (!['in', 'out', 'set'].includes(mode)) throw new ApiError(400, '调整模式必须是 in / out / set');
      const note = String(c.body.note || '').trim().slice(0, 200);
      const qtyRaw = Number(c.body.qty);
      if (!Number.isInteger(qtyRaw) || qtyRaw < (mode === 'set' ? 0 : 1) || qtyRaw > INV_QTY_MAX) {
        throw new ApiError(400, mode === 'set' ? `盘点库存需为 0-${INV_QTY_MAX} 的整数` : `变动数量需为 1-${INV_QTY_MAX} 的整数`);
      }
      const table = kind === 'supply' ? 'supplies_catalog' : 'books_catalog';
      const strict = mode === 'out' && isStrictStock(q);
      let out = null;
      D.tx(() => {
        const cur = q.one(`SELECT id, stock, campus FROM ${table} WHERE id=?`, itemId);
        if (!cur) throw new ApiError(404, kind === 'supply' ? '找不到该物资' : '找不到该书');
        if (!campusInScope(c.user, cur.campus, q)) {
          throw new ApiError(403, `校区「${cur.campus || '未归属'}」不在你的数据范围内`);
        }
        const stockBefore = Number(cur.stock) || 0;
        const delta = mode === 'in' ? qtyRaw : (mode === 'out' ? -qtyRaw : qtyRaw - stockBefore);
        if (delta === 0) {
          out = { ok: true, unchanged: true, stock: stockBefore, stock_before: stockBefore, stock_after: stockBefore, delta: 0 };
          return;
        }
        const action = mode === 'in' ? '入库' : (mode === 'out' ? '出库' : '盘点调整');
        const sr = adjustStock(q, { kind, itemId, delta, action, note, user: c.user.username, strict });
        out = { ok: true, stock: sr.stockAfter, stock_before: sr.stockBefore, stock_after: sr.stockAfter, delta, log_id: sr.logId };
      });
      if (out && !out.unchanged) c.emit(kind === 'supply' ? 'supplies' : 'books');
      return out;
    }},

    { m: 'GET', p: '/api/inventory/logs', perm: ['supply.record', 'book.give', 'report.view'], h: (c) => {
      const wantExport = c.query.format === 'csv' || c.query.format === 'xlsx';
      const limit = wantExport ? 10000 : Math.max(1, Math.min(2000, Math.trunc(Number(c.query.limit)) || 200));
      const cond = [];
      const args = [];
      if (c.query.kind === 'supply' || c.query.kind === 'book') {
        cond.push('il.kind=?');
        args.push(c.query.kind);
      }
      const cf = parseCampusFilter(c.query.campus);
      if (cf.active && !cf.none && !campusInScope(c.user, cf.value, q)) {
        throw new ApiError(403, `校区「${cf.value}」不在你的数据范围内`);
      }
      if (cf.active) {
        if (cf.none) cond.push("il.campus=''");
        else { cond.push('il.campus=?'); args.push(cf.value); }
      }
      const csLog = campusScopeSql(c.user, 'il.campus', q);
      if (csLog.clause) { cond.push(csLog.clause); args.push(...csLog.args); }
      if (c.query.item_id) {
        const iid = intId(c.query.item_id);
        if (iid) { cond.push('il.item_id=?'); args.push(iid); }
      }
      if (c.query.action) {
        cond.push('il.action=?');
        args.push(String(c.query.action).slice(0, 30));
      }
      if (c.query.student_id) {
        const sid = intId(c.query.student_id);
        if (sid) { cond.push('il.student_id=?'); args.push(sid); }
      }
      if (c.query.from !== undefined && String(c.query.from).trim() !== '' && !isValidDateStr(c.query.from)) {
        throw new ApiError(400, 'from 日期格式无效（需 YYYY-MM-DD）');
      }
      if (c.query.to !== undefined && String(c.query.to).trim() !== '' && !isValidDateStr(c.query.to)) {
        throw new ApiError(400, 'to 日期格式无效（需 YYYY-MM-DD）');
      }
      if (isValidDateStr(c.query.from)) {
        cond.push('il.at >= ?');
        args.push(shDayRangeUtc(c.query.from).start);
      }
      if (isValidDateStr(c.query.to)) {
        cond.push('il.at < ?');
        args.push(shDayRangeUtc(c.query.to).end);
      }
      if (c.query.q) {
        const mw = multiWordCond(c.query.q, ['il.item_name', 'il.note', 'il.action', "COALESCE(s.name,'')", "COALESCE(u.name,'')", 'il.by']);
        if (mw.clause) { cond.push(mw.clause); args.push(...mw.args); }
      }
      const sc = scopeSql(c.user, 's.class_name', 's.campus');
      if (sc.clause) {
        cond.push(`(il.student_id IS NULL OR ${sc.clause})`);
        args.push(...sc.args);
      }
      const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
      const rowsRaw = q.all(
        `SELECT il.*,
                COALESCE(NULLIF(u.name,''), il.by, '') AS by_name,
                COALESCE(s.name, '') AS student_name,
                COALESCE(s.class_name, '') AS class_name,
                CASE WHEN EXISTS (
                  SELECT 1 FROM inventory_log r WHERE r.ref_log_id=il.id AND r.action='误操作修正'
                ) THEN 1 ELSE 0 END AS reverted
         FROM inventory_log il
         LEFT JOIN students s ON s.id=il.student_id
         LEFT JOIN users u ON u.username=il.by
         ${where}
         ORDER BY il.id DESC LIMIT ?`,
        ...args, limit + 1
      );
      const truncated = rowsRaw.length > limit;
      const rows = (truncated ? rowsRaw.slice(0, limit) : rowsRaw).map(r => ({ ...r, reverted: !!r.reverted }));
      if (wantExport) {
        return D.sendTable(c, [
          ['时间(北京时间)', '校区', '品类', '品名', '类型', '变动量', '变动前', '变动后', '关联学生', '班级', '原因/备注', '经办人', '已撤销'],
          ...rows.map(r => [
            fmtDT(r.at), r.campus || '未归属', r.kind === 'supply' ? '物资' : '教材', r.item_name, r.action,
            r.delta > 0 ? `+${r.delta}` : r.delta, r.stock_before, r.stock_after,
            r.student_name, r.class_name, r.note, r.by_name, r.reverted ? '是' : '否',
          ]),
        ], `出入库流水_${today()}`, '出入库流水', 'report.export');
      }
      return { rows, truncated, limit };
    }},

    { m: 'POST', p: '/api/inventory/revert', auth: true, audit: '流水撤销修正', h: (c) => {
      const logId = intId(c.body.log_id);
      if (!logId) throw new ApiError(404, '找不到该条流水');
      const reason = String(c.body.reason || '').trim().slice(0, 120);
      if (!reason) throw new ApiError(400, '请填写撤销修正原因');
      let out = null;
      let emitDomain = 'supplies';
      D.tx(() => {
        const orig = q.one('SELECT * FROM inventory_log WHERE id=?', logId);
        if (!orig) throw new ApiError(404, '找不到该条流水');
        if (!campusInScope(c.user, orig.campus, q)) {
          throw new ApiError(403, `校区「${orig.campus || '未归属'}」不在你的数据范围内`);
        }
        const tblCat = orig.kind === 'book' ? 'books_catalog' : 'supplies_catalog';
        const curCatItem = q.one(`SELECT id, campus FROM ${tblCat} WHERE id=?`, orig.item_id);
        if (curCatItem && !campusInScope(c.user, curCatItem.campus, q)) {
          throw new ApiError(403, `该物品当前已归属校区「${curCatItem.campus || '未归属'}」，不在你的数据范围内`);
        }
        const needPerm = orig.kind === 'supply' ? 'supply.record' : 'book.give';
        if (!c.user.perms.includes(needPerm)) throw new ApiError(403, `撤销此流水需要「${needPerm}」权限`);
        if (orig.action === '误操作修正') throw new ApiError(400, '修正流水不支持再次撤销，请直接进行新的误操作修正');
        const already = q.one("SELECT id FROM inventory_log WHERE ref_log_id=? AND action='误操作修正'", orig.id);
        if (already) throw new ApiError(409, '该条流水已被撤销修正，请勿重复操作');
        if (!orig.delta) throw new ApiError(400, '该流水库存变动为 0，无需撤销');

        const t = now();
        if (orig.student_id) {
          const stu = q.one('SELECT * FROM students WHERE id=?', orig.student_id);
          if (!stu) throw new ApiError(409, '关联学员已删除，请改用盘点/库存调整修正库存');
          assertStudentInScope(c.user, stu);
          if (stu.status === '已离校') throw new ApiError(409, '关联学员已离校，不能撤销其个人领取流水');
          if (Number(orig.delta) > 0 && stu) {
            const tbl = orig.kind === 'book' ? 'books_catalog' : 'supplies_catalog';
            const catItem = q.one(`SELECT id, name, campus FROM ${tbl} WHERE id=?`, orig.item_id);
            if (catItem) assertSameCampus(stu, catItem, orig.kind === 'book' ? '教材' : '物资');
          }
          if (orig.kind === 'supply') {
            const ss = q.one('SELECT status FROM supply_state WHERE student_id=? AND item_id=?', orig.student_id, orig.item_id);
            const curSt = ss ? ss.status : '未领';
            if (orig.delta < 0) {
              if (curSt !== '已领') {
                throw new ApiError(409, `该生物资当前为「${curSt}」，与原发放流水不一致，请改用「误操作修正」`);
              }
              const rollbackSt = orig.action === '撤销收回' ? '已还' : '未领';
              q.run(
                `INSERT INTO supply_state(student_id,item_id,status,note,at,by) VALUES(?,?,?,?,?,?)
                 ON CONFLICT(student_id,item_id) DO UPDATE SET status=excluded.status, note=excluded.note, at=excluded.at, by=excluded.by`,
                orig.student_id, orig.item_id, rollbackSt, `撤销流水#${orig.id}：${reason}`, t, c.user.username
              );
            } else {
              if (curSt === '已领') {
                throw new ApiError(409, '该生物资当前已为「已领」，无法再次撤销退回/收回流水，请改用「误操作修正」');
              }
              if (orig.action === '离校收回') {
                const dep = q.one('SELECT done FROM departures WHERE student_id=?', orig.student_id);
                if (dep && dep.done) throw new ApiError(409, '该生已完成离校退押金，不能撤销离校收回流水');
              }
              q.run(
                `INSERT INTO supply_state(student_id,item_id,status,note,at,by) VALUES(?,?,?,?,?,?)
                 ON CONFLICT(student_id,item_id) DO UPDATE SET status=excluded.status, note=excluded.note, at=excluded.at, by=excluded.by`,
                orig.student_id, orig.item_id, '已领', `撤销流水#${orig.id}：${reason}`, t, c.user.username
              );
            }
          } else {
            const bs = q.one('SELECT count FROM book_state WHERE student_id=? AND book_id=?', orig.student_id, orig.item_id);
            const curCount = bs ? Number(bs.count) : 0;
            const nextCount = curCount + Number(orig.delta);
            if (nextCount < 0) {
              throw new ApiError(409, `该生教材当前仅 ${curCount} 本，不足以撤销原流水，请改用「误操作修正」`);
            }
            q.run(
              `INSERT INTO book_state(student_id,book_id,count,at,by) VALUES(?,?,?,?,?)
               ON CONFLICT(student_id,book_id) DO UPDATE SET count=excluded.count, at=excluded.at, by=excluded.by`,
              orig.student_id, orig.item_id, nextCount, t, c.user.username
            );
          }
        }
        const sr = adjustStock(q, {
          kind: orig.kind,
          itemId: orig.item_id,
          delta: -Number(orig.delta),
          action: '误操作修正',
          studentId: orig.student_id || null,
          refLogId: orig.id,
          note: `撤销流水#${orig.id}（${orig.action}）：${reason}`,
          user: c.user.username,
          strict: -Number(orig.delta) < 0 && isStrictStock(q),
          campus: (curCatItem && curCatItem.campus !== undefined) ? String(curCatItem.campus || '') : (orig.campus || ''),
        });
        emitDomain = orig.kind === 'supply' ? 'supplies,depart' : 'books';
        out = { ok: true, stock: sr.stockAfter, delta: -Number(orig.delta), log_id: sr.logId };
      });
      c.emit(emitDomain);
      return out;
    }},

    { m: 'POST', p: '/api/supply/correct', perm: 'supply.record', h: (c) => {
      const s = getStudent(c, c.body.student_id);
      if (s.status === '已离校') throw new ApiError(400, '该学员已离校，不能修正物资领取状态');
      if (s.status === '离校办理中' && !c.user._system && !c.user.perms.includes('depart.process')) {
        throw new ApiError(403, '该学员正在离校办理中，物资调整需由具备「离校办理」权限者操作');
      }
      const itemId = intId(c.body.item_id);
      const item = itemId ? q.one('SELECT * FROM supplies_catalog WHERE id=?', itemId) : null;
      if (!item) throw new ApiError(404, '找不到该物资');
      if (!campusInScope(c.user, item.campus, q)) {
        throw new ApiError(403, `物资所属校区「${item.campus || '未归属'}」不在你的数据范围内`);
      }
      assertSameCampus(s, item, '物资');
      const st = String(c.body.status || '').trim();
      if (!['已领', '未领', '缺', '已还'].includes(st)) throw new ApiError(400, '目标状态必须是：已领/未领/缺/已还');
      if (item.archived && st === '已领') throw new ApiError(400, '该物资已归档，不能继续发放');
      const reason = String(c.body.reason || '').trim().slice(0, 120);
      if (!reason) throw new ApiError(400, '请填写误操作修正原因');
      let delta = 0;
      let nextStock = Number(item.stock) || 0;
      D.tx(() => {
        const cur = q.one('SELECT status, note FROM supply_state WHERE student_id=? AND item_id=?', s.id, item.id);
        const oldSt = cur ? cur.status : '未领';
        if (st === '已领' && oldSt !== '已领') {
          const fg = assertFeePaidOrOverride(q, c, s, '领取物资');
          if (fg.overridden) audit(c.user.username, '特批领物资', String(s.id), `${s.name} ${item.name} 修正特批 原因：${fg.reason}`);
        }
        const nextNote = c.body.note !== undefined ? String(c.body.note || '').trim().slice(0, 200) : (cur ? String(cur.note || '') : '');
        q.run(
          `INSERT INTO supply_state(student_id,item_id,status,note,at,by) VALUES(?,?,?,?,?,?)
           ON CONFLICT(student_id,item_id) DO UPDATE SET status=excluded.status, note=excluded.note, at=excluded.at, by=excluded.by`,
          s.id, item.id, st, nextNote, now(), c.user.username
        );
        delta = (oldSt === '已领' && st !== '已领') ? 1 : (oldSt !== '已领' && st === '已领' ? -1 : 0);
        if (delta !== 0) {
          const sr = adjustStock(q, {
            kind: 'supply',
            itemId: item.id,
            delta,
            action: '误操作修正',
            studentId: s.id,
            note: `${oldSt}→${st}｜${reason}`,
            user: c.user.username,
            strict: delta < 0 && isStrictStock(q),
          });
          nextStock = sr.stockAfter;
        }
        audit(c.user.username, '物资修正', maskIdcard(s.idcard), `${s.name} ${item.name} ${oldSt}→${st} 原因：${reason}`);
      });
      c.emit('supplies,depart');
      return { ok: true, delta, stock: nextStock };
    }},

    { m: 'POST', p: '/api/book/set', perm: 'book.give', h: (c) => {
      const s = getStudent(c, c.body.student_id);
      if (s.status === '已离校') throw new ApiError(400, '该学员已离校，不能修正教材发放数量');
      if (s.status === '离校办理中' && !c.user._system && !c.user.perms.includes('depart.process')) {
        throw new ApiError(403, '该学员正在离校办理中，教材调整需由具备「离校办理」权限者操作');
      }
      const bookId = intId(c.body.book_id);
      const book = bookId ? q.one('SELECT * FROM books_catalog WHERE id=?', bookId) : null;
      if (!book) throw new ApiError(404, '找不到该书');
      if (!campusInScope(c.user, book.campus, q)) {
        throw new ApiError(403, `教材所属校区「${book.campus || '未归属'}」不在你的数据范围内`);
      }
      assertSameCampus(s, book, '教材');
      const count = Number(c.body.count);
      if (!Number.isInteger(count) || count < 0 || count > 999) throw new ApiError(400, '发放本数需为 0-999 的整数');
      const reason = String(c.body.reason || '').trim().slice(0, 120);
      if (!reason) throw new ApiError(400, '请填写误操作修正原因');
      let stockDelta = 0;
      let nextStock = Number(book.stock) || 0;
      D.tx(() => {
        const cur = q.one('SELECT count FROM book_state WHERE student_id=? AND book_id=?', s.id, book.id);
        const oldCount = cur ? Number(cur.count) : 0;
        const diff = count - oldCount;
        if (diff > 0) {
          if (book.archived) throw new ApiError(400, '该教材已归档，不能继续增加发放数量');
          const fg = assertFeePaidOrOverride(q, c, s, '领取教材');
          if (fg.overridden) audit(c.user.username, '特批领书', String(s.id), `${s.name} 《${book.name}》 修正特批 原因：${fg.reason}`);
        }
        q.run(
          `INSERT INTO book_state(student_id,book_id,count,at,by) VALUES(?,?,?,?,?)
           ON CONFLICT(student_id,book_id) DO UPDATE SET count=excluded.count, at=excluded.at, by=excluded.by`,
          s.id, book.id, count, now(), c.user.username
        );
        stockDelta = -diff;
        if (stockDelta !== 0) {
          const sr = adjustStock(q, {
            kind: 'book',
            itemId: book.id,
            delta: stockDelta,
            action: '误操作修正',
            studentId: s.id,
            note: `${oldCount}→${count}本｜${reason}`,
            user: c.user.username,
            strict: stockDelta < 0 && isStrictStock(q),
          });
          nextStock = sr.stockAfter;
        }
        audit(c.user.username, '教材修正', maskIdcard(s.idcard), `${s.name} ${book.name} ${oldCount}→${count}本 原因：${reason}`);
      });
      c.emit('books');
      return { ok: true, count, delta: stockDelta, stock: nextStock };
    }},

    // ---- 考勤 ----
    { m: 'POST', p: '/api/att/tap', perm: 'att.view', audit: '刷卡打卡', h: (c) => {
      const raw = String(c.body.idcard ?? c.body.code ?? '').trim();
      if (!raw) throw new ApiError(400, '请刷身份证、校园卡或输入报到号');
      const chk = checkIdcard(raw);
      let s = null;
      let via = 'idcard';
      if (chk.ok) {
        s = q.one("SELECT * FROM students WHERE idcard=? AND idcard != ''", chk.id);
        if (!s) return { known: false, msg: '系统里没有这个身份证号，不是我们的学生' };
      } else {
        // 兼容校园卡直刷与报到号打卡
        const wc = q.one('SELECT * FROM water_cards WHERE card_no=? COLLATE NOCASE', raw);
        if (wc) {
          if (wc.status === 'issued' && wc.student_id) {
            s = q.one('SELECT * FROM students WHERE id=?', wc.student_id);
            via = 'watercard';
          } else {
            return { known: false, msg: `校园卡「${wc.card_no}」当前未绑定学员（状态：${wc.status === 'lost' ? '已挂失' : '库存未发'}），请人工核验` };
          }
        }
        if (!s) {
          s = q.one("SELECT * FROM students WHERE report_no=? AND report_no != '' COLLATE NOCASE", raw);
          if (s) via = 'report_no';
        }
        if (!s) throw new ApiError(400, `${chk.why}；若使用校园卡或报到号打卡，请确认卡号已绑定学员`);
      }
      assertStudentInScope(c.user, s);
      const hasPhoto = !!q.one('SELECT student_id FROM photos WHERE student_id=?', s.id);
      const safe = { id: s.id, name: s.name, sex: s.sex, class_name: s.class_name, status: s.status };
      if (s.status === '已离校') {
        return { known: true, via, student: safe, has_photo: hasPhoto, msg: '该学生已离校，打卡拒绝', refused: true };
      }
      const dt = new Date();
      const t = dt.toISOString();
      const d = dt.toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
      const exist = q.one('SELECT * FROM attendance WHERE student_id=? AND date=?', s.id, d);
      if (exist) {
        return { known: true, via, student: safe, has_photo: hasPhoto, msg: `今日已打卡（${fmtTime(exist.at)}）`, duplicate: true };
      }
      const leave = q.one(`SELECT id FROM leaves WHERE student_id=? AND status='open' AND ? BETWEEN from_d AND to_d`, s.id, d);
      const viaNote = via === 'watercard' ? '校园卡刷卡' : (via === 'report_no' ? '报到号打卡' : '');
      const tapNote = [leave ? '请假期间刷卡' : '', viaNote].filter(Boolean).join(' · ');
      q.run(
        'INSERT INTO attendance(student_id,date,at,by,note) VALUES(?,?,?,?,?)',
        s.id, d, t, c.user.username, tapNote
      );
      c.emit('attendance');
      const lateTime = getSettings(q).late_time || '';
      const isLate = !!(lateTime && fmtTime(t).slice(0, 5) > lateTime);
      return {
        known: true,
        via,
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
            `SELECT s.id, s.name, s.sex, s.phone, s.campus, s.class_name, s.status,
                    CASE WHEN ph.student_id IS NOT NULL THEN 1 ELSE 0 END AS has_photo
             FROM students s LEFT JOIN photos ph ON ph.student_id=s.id WHERE s.id IN (${ph})`,
            ...missingIds
          ).filter(s => inScope(c.user, s.class_name, s.campus));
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
      if (s.status === '已离校') throw new ApiError(400, '该学员已离校，不能补卡或改卡');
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
          if (s.status === '已离校') { skipped += 1; continue; }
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
