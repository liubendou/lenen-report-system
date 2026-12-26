'use strict';
// SQLite (node:sqlite) 初始化、增量迁移与种子数据；备份用 VACUUM INTO
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const { hashPasswordSync } = require('./auth');
const { PERM_KEYS } = require('./perm');
const { today, shStamp } = require('./util');

let db = null;
const stmtCache = new Map();
const MAX_STMT_CACHE = 200;

function hasColumn(table, col) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  return cols.some(c => c.name === col);
}

function init(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  db = new DatabaseSync(path.join(dataDir, 'lenen.db'));
  stmtCache.clear();
  db.exec('PRAGMA journal_mode=WAL');
  db.exec('PRAGMA foreign_keys=ON');
  db.exec('PRAGMA busy_timeout=5000');
  db.exec('PRAGMA synchronous=NORMAL');

  db.exec(`
CREATE TABLE IF NOT EXISTS positions(
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL,
  perms TEXT NOT NULL, scope TEXT NOT NULL, system INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL, pass TEXT NOT NULL, position_id INTEGER,
  status TEXT NOT NULL DEFAULT 'pending', created_at TEXT, must_change INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS students(
  id INTEGER PRIMARY KEY AUTOINCREMENT, idcard TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL, sex TEXT NOT NULL, phone TEXT DEFAULT '',
  campus TEXT DEFAULT '', class_name TEXT DEFAULT '', status TEXT NOT NULL DEFAULT '已导入',
  checkin_at TEXT, checkin_by TEXT DEFAULT '', created_at TEXT, created_by TEXT,
  contact2_name TEXT NOT NULL DEFAULT '', contact2_phone TEXT NOT NULL DEFAULT '',
  major TEXT NOT NULL DEFAULT '', health_status TEXT NOT NULL DEFAULT '',
  requests TEXT NOT NULL DEFAULT '', signup_at TEXT DEFAULT '', arrived_at TEXT DEFAULT '',
  report_no TEXT NOT NULL DEFAULT '', course_type TEXT NOT NULL DEFAULT '',
  ethnicity TEXT NOT NULL DEFAULT '', school TEXT NOT NULL DEFAULT '',
  grade TEXT NOT NULL DEFAULT '', receipts_json TEXT NOT NULL DEFAULT '{}',
  orig_major TEXT NOT NULL DEFAULT '', lodging TEXT NOT NULL DEFAULT '',
  room_type TEXT NOT NULL DEFAULT '', stay_days INTEGER NOT NULL DEFAULT 0, lodging_fee_target REAL NOT NULL DEFAULT 0,
  face_deposit REAL NOT NULL DEFAULT 0, face_audit TEXT NOT NULL DEFAULT '',
  extra_json TEXT NOT NULL DEFAULT '{}',
  source_class TEXT NOT NULL DEFAULT '', recruit_director TEXT NOT NULL DEFAULT '',
  followup_status TEXT NOT NULL DEFAULT '', expected_arrival_date TEXT NOT NULL DEFAULT '',
  expected_arrival_note TEXT NOT NULL DEFAULT '', noshow_reason TEXT NOT NULL DEFAULT '',
  followup_at TEXT NOT NULL DEFAULT '', followup_by TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS student_followups(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  student_id INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT '',
  expected_arrival_date TEXT NOT NULL DEFAULT '',
  expected_arrival_note TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  at TEXT NOT NULL,
  by TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS photos(
  student_id INTEGER PRIMARY KEY, blob BLOB NOT NULL, taken_at TEXT, by TEXT);
CREATE TABLE IF NOT EXISTS fee_state(
  student_id INTEGER, item TEXT, amount REAL DEFAULT 0, paid INTEGER DEFAULT 0,
  method TEXT DEFAULT '', at TEXT, by TEXT, PRIMARY KEY(student_id, item));
CREATE TABLE IF NOT EXISTS fee_log(
  id INTEGER PRIMARY KEY AUTOINCREMENT, student_id INTEGER, item TEXT,
  action TEXT, amount REAL, method TEXT DEFAULT '', at TEXT, by TEXT);
CREATE TABLE IF NOT EXISTS dorm_floors(
  id INTEGER PRIMARY KEY AUTOINCREMENT, campus TEXT NOT NULL DEFAULT '',
  building TEXT NOT NULL, floor INTEGER NOT NULL, sex TEXT NOT NULL,
  UNIQUE(campus, building, floor));
CREATE TABLE IF NOT EXISTS dorms(
  id INTEGER PRIMARY KEY AUTOINCREMENT, campus TEXT NOT NULL DEFAULT '',
  building TEXT NOT NULL, floor INTEGER NOT NULL,
  room TEXT NOT NULL, sex TEXT NOT NULL, beds INTEGER NOT NULL, bad INTEGER DEFAULT 0,
  note TEXT DEFAULT '', class_id INTEGER DEFAULT NULL, bed_names TEXT NOT NULL DEFAULT '[]',
  key_code TEXT NOT NULL DEFAULT '', key_holder_id INTEGER DEFAULT NULL,
  key_status TEXT NOT NULL DEFAULT 'idle', key_updated_at TEXT DEFAULT '', key_updated_by TEXT DEFAULT '',
  room_type TEXT NOT NULL DEFAULT '', stay_days INTEGER NOT NULL DEFAULT 0,
  UNIQUE(campus, building, room));
CREATE TABLE IF NOT EXISTS dorm_key_logs(
  id INTEGER PRIMARY KEY AUTOINCREMENT, dorm_id INTEGER NOT NULL, action TEXT NOT NULL,
  from_student_id INTEGER, to_student_id INTEGER, key_code TEXT DEFAULT '',
  deduct_amount REAL DEFAULT 0, note TEXT DEFAULT '',
  sign_from TEXT DEFAULT '', sign_to TEXT DEFAULT '',
  at TEXT NOT NULL, by TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS classrooms(
  id INTEGER PRIMARY KEY AUTOINCREMENT, campus TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL, location TEXT NOT NULL DEFAULT '',
  rows INTEGER NOT NULL DEFAULT 8, cols INTEGER NOT NULL DEFAULT 10,
  capacity INTEGER NOT NULL DEFAULT 80, manager_id INTEGER DEFAULT NULL,
  class_id INTEGER DEFAULT NULL, zones_json TEXT NOT NULL DEFAULT '[]',
  note TEXT NOT NULL DEFAULT '', created_at TEXT, created_by TEXT DEFAULT '',
  UNIQUE(campus, name));
CREATE TABLE IF NOT EXISTS classroom_seats(
  id INTEGER PRIMARY KEY AUTOINCREMENT, classroom_id INTEGER NOT NULL,
  r INTEGER NOT NULL, c INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'seat',
  zone TEXT NOT NULL DEFAULT '', seat_no TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  UNIQUE(classroom_id, r, c));
CREATE TABLE IF NOT EXISTS seat_assign(
  id INTEGER PRIMARY KEY AUTOINCREMENT, classroom_id INTEGER NOT NULL,
  seat_id INTEGER NOT NULL, student_id INTEGER NOT NULL,
  at TEXT NOT NULL, by TEXT DEFAULT '', active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS sms_logs(
  id INTEGER PRIMARY KEY AUTOINCREMENT, student_id INTEGER,
  phone TEXT NOT NULL DEFAULT '', provider TEXT NOT NULL DEFAULT 'offline',
  content TEXT NOT NULL DEFAULT '', params_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'copied', error TEXT NOT NULL DEFAULT '',
  request_id TEXT NOT NULL DEFAULT '', at TEXT NOT NULL, by TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS dorm_assign(
  id INTEGER PRIMARY KEY AUTOINCREMENT, student_id INTEGER, dorm_id INTEGER,
  at TEXT, by TEXT, active INTEGER DEFAULT 1,
  bed_no INTEGER NOT NULL DEFAULT 0, override_reason TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS supplies_catalog(
  id INTEGER PRIMARY KEY AUTOINCREMENT, campus TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL, archived INTEGER DEFAULT 0,
  stock INTEGER DEFAULT 0, min_stock INTEGER DEFAULT 0, unit TEXT DEFAULT '件',
  UNIQUE(campus, name));
CREATE TABLE IF NOT EXISTS supply_state(
  student_id INTEGER, item_id INTEGER, status TEXT DEFAULT '未领', note TEXT DEFAULT '',
  at TEXT, by TEXT, PRIMARY KEY(student_id, item_id));
CREATE TABLE IF NOT EXISTS books_catalog(
  id INTEGER PRIMARY KEY AUTOINCREMENT, campus TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL, archived INTEGER DEFAULT 0,
  stock INTEGER DEFAULT 0, min_stock INTEGER DEFAULT 0, unit TEXT DEFAULT '本',
  UNIQUE(campus, name));
CREATE TABLE IF NOT EXISTS book_state(
  student_id INTEGER, book_id INTEGER, count INTEGER DEFAULT 0, at TEXT, by TEXT,
  PRIMARY KEY(student_id, book_id));
CREATE TABLE IF NOT EXISTS campuses(
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL,
  note TEXT DEFAULT '', sort_order INTEGER DEFAULT 0,
  created_at TEXT, created_by TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS classes(
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL,
  campus_id INTEGER REFERENCES campuses(id) ON DELETE SET NULL,
  note TEXT DEFAULT '', sort_order INTEGER DEFAULT 0,
  created_at TEXT, created_by TEXT DEFAULT '', head_teacher_id INTEGER DEFAULT NULL,
  class_code TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS student_fields(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT UNIQUE NOT NULL,
  label TEXT NOT NULL,
  field_type TEXT NOT NULL DEFAULT 'text',
  options_json TEXT NOT NULL DEFAULT '[]',
  rule TEXT NOT NULL DEFAULT 'optional',
  category TEXT NOT NULL DEFAULT 'import',
  is_builtin INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT);
CREATE TABLE IF NOT EXISTS inventory_log(
  id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL,
  item_id INTEGER NOT NULL, item_name TEXT DEFAULT '',
  action TEXT NOT NULL, delta INTEGER NOT NULL,
  stock_before INTEGER NOT NULL, stock_after INTEGER NOT NULL,
  student_id INTEGER, ref_log_id INTEGER, note TEXT DEFAULT '',
  campus TEXT NOT NULL DEFAULT '', at TEXT NOT NULL, by TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS attendance(
  id INTEGER PRIMARY KEY AUTOINCREMENT, student_id INTEGER, date TEXT, at TEXT,
  by TEXT, manual INTEGER DEFAULT 0, note TEXT DEFAULT '', UNIQUE(student_id, date));
CREATE TABLE IF NOT EXISTS leaves(
  id INTEGER PRIMARY KEY AUTOINCREMENT, student_id INTEGER, from_d TEXT, to_d TEXT,
  reason TEXT DEFAULT '', by TEXT, at TEXT, status TEXT DEFAULT 'open',
  closed_at TEXT, closed_by TEXT);
CREATE TABLE IF NOT EXISTS scores(
  id INTEGER PRIMARY KEY AUTOINCREMENT, student_id INTEGER, exam TEXT, subject TEXT,
  value REAL, at TEXT, by TEXT, UNIQUE(student_id, exam, subject));
CREATE TABLE IF NOT EXISTS departures(
  student_id INTEGER PRIMARY KEY, supplies_ok INTEGER DEFAULT 0, clean_ok INTEGER DEFAULT 0,
  clean_note TEXT DEFAULT '', refund REAL DEFAULT 0, refund_note TEXT DEFAULT '',
  refund_method TEXT NOT NULL DEFAULT '',
  done INTEGER DEFAULT 0, at TEXT, by TEXT,
  inspect_json TEXT NOT NULL DEFAULT '{}', deduct_key REAL NOT NULL DEFAULT 0,
  deduct_damage REAL NOT NULL DEFAULT 0, deduct_supply REAL NOT NULL DEFAULT 0,
  deduct_hygiene INTEGER NOT NULL DEFAULT 0,
  receipt_signed INTEGER NOT NULL DEFAULT 0, receipt_note TEXT NOT NULL DEFAULT '',
  sign_png TEXT NOT NULL DEFAULT '', dorm_snapshot TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS audit(
  id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT, user TEXT, action TEXT,
  target TEXT DEFAULT '', detail TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS sessions(
  sid TEXT PRIMARY KEY, uid INTEGER NOT NULL, exp INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS settings(
  key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '',
  updated_at TEXT, updated_by TEXT);
CREATE TABLE IF NOT EXISTS fee_presets(
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL,
  class_name TEXT DEFAULT '', items_json TEXT NOT NULL,
  sort_order INTEGER DEFAULT 0, is_default INTEGER DEFAULT 0,
  updated_at TEXT, updated_by TEXT);

CREATE INDEX IF NOT EXISTS idx_att_date ON attendance(date);
CREATE INDEX IF NOT EXISTS idx_students_status ON students(status);
CREATE INDEX IF NOT EXISTS idx_students_class ON students(class_name);
CREATE INDEX IF NOT EXISTS idx_students_checkin ON students(checkin_at);
CREATE INDEX IF NOT EXISTS idx_da_student ON dorm_assign(student_id, active);
CREATE INDEX IF NOT EXISTS idx_da_dorm ON dorm_assign(dorm_id, active);
CREATE INDEX IF NOT EXISTS idx_scores_exam ON scores(exam);
CREATE INDEX IF NOT EXISTS idx_leaves_stu ON leaves(student_id, status);
CREATE INDEX IF NOT EXISTS idx_leaves_range ON leaves(status, from_d, to_d);
CREATE INDEX IF NOT EXISTS idx_leaves_status ON leaves(status);
CREATE INDEX IF NOT EXISTS idx_audit_at ON audit(at);
CREATE INDEX IF NOT EXISTS idx_users_pos ON users(position_id);
CREATE INDEX IF NOT EXISTS idx_sessions_exp ON sessions(exp);
CREATE INDEX IF NOT EXISTS idx_sessions_uid ON sessions(uid);
CREATE INDEX IF NOT EXISTS idx_fee_item_paid ON fee_state(item, paid);
CREATE INDEX IF NOT EXISTS idx_feelog_stu ON fee_log(student_id);
CREATE INDEX IF NOT EXISTS idx_feelog_at ON fee_log(at);
CREATE INDEX IF NOT EXISTS idx_supply_state_item ON supply_state(item_id);
CREATE INDEX IF NOT EXISTS idx_book_state_book ON book_state(book_id);
CREATE INDEX IF NOT EXISTS idx_classes_campus ON classes(campus_id);
CREATE INDEX IF NOT EXISTS idx_invlog_item ON inventory_log(kind, item_id, id);
CREATE INDEX IF NOT EXISTS idx_invlog_at ON inventory_log(at);
CREATE INDEX IF NOT EXISTS idx_invlog_stu ON inventory_log(student_id);
CREATE INDEX IF NOT EXISTS idx_invlog_ref ON inventory_log(ref_log_id, action);
CREATE INDEX IF NOT EXISTS idx_audit_target ON audit(target);
  `);

  migrate();
  // 幂等补列与安全索引（兼容存量 v20 库原地升级而不破坏既有迁移版本号校验）
  try {
    const sessCols = db.prepare('PRAGMA table_info(sessions)').all().map(c => c.name);
    if (!sessCols.includes('created_at')) {
      db.exec('ALTER TABLE sessions ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0');
    }
  } catch {}
  try {
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_da_stu_active ON dorm_assign(student_id) WHERE active=1');
  } catch {}
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_dorms_campus ON dorms(campus);
    CREATE INDEX IF NOT EXISTS idx_dorms_class ON dorms(class_id);
    CREATE INDEX IF NOT EXISTS idx_supplies_campus ON supplies_catalog(campus);
    CREATE INDEX IF NOT EXISTS idx_books_campus ON books_catalog(campus);
    CREATE INDEX IF NOT EXISTS idx_invlog_campus ON inventory_log(campus);
    CREATE INDEX IF NOT EXISTS idx_students_phone ON students(phone);
    CREATE INDEX IF NOT EXISTS idx_students_report_no ON students(report_no);
    CREATE INDEX IF NOT EXISTS idx_dorms_key_holder ON dorms(key_holder_id);
    CREATE INDEX IF NOT EXISTS idx_keylog_dorm ON dorm_key_logs(dorm_id, id);
    CREATE INDEX IF NOT EXISTS idx_classrooms_campus ON classrooms(campus);
    CREATE INDEX IF NOT EXISTS idx_classrooms_class ON classrooms(class_id);
    CREATE INDEX IF NOT EXISTS idx_cseats_room ON classroom_seats(classroom_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_sa_seat_active ON seat_assign(seat_id) WHERE active=1;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_sa_stu_active ON seat_assign(student_id) WHERE active=1;
    CREATE INDEX IF NOT EXISTS idx_sa_room ON seat_assign(classroom_id, active);
    CREATE INDEX IF NOT EXISTS idx_sms_stu ON sms_logs(student_id);
    CREATE INDEX IF NOT EXISTS idx_sms_at ON sms_logs(at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_students_idcard_nonempty ON students(idcard) WHERE idcard != '';
    CREATE UNIQUE INDEX IF NOT EXISTS idx_da_dorm_bed ON dorm_assign(dorm_id, bed_no) WHERE active=1 AND bed_no > 0;
  `);
  seed();
  dailyBackup(dataDir);
  return db;
}

function migrate() {
  const cur = db.prepare('PRAGMA user_version').get().user_version || 0;
  if (cur < 9) {
    tx(() => {
      if (!hasColumn('departures', 'refund_note')) {
        db.exec("ALTER TABLE departures ADD COLUMN refund_note TEXT DEFAULT ''");
      }
      if (!hasColumn('supplies_catalog', 'archived')) {
        db.exec('ALTER TABLE supplies_catalog ADD COLUMN archived INTEGER DEFAULT 0');
      }
      if (!hasColumn('books_catalog', 'archived')) {
        db.exec('ALTER TABLE books_catalog ADD COLUMN archived INTEGER DEFAULT 0');
      }
      db.exec('UPDATE attendance SET manual = 1 WHERE manual = -1');
      db.exec('PRAGMA user_version = 9');
    });
  }
  if (cur < 10) {
    tx(() => {
      if (!hasColumn('students', 'checkin_by')) {
        db.exec("ALTER TABLE students ADD COLUMN checkin_by TEXT DEFAULT ''");
      }
      db.exec(
        "UPDATE students SET checkin_by = COALESCE(created_by, '') WHERE checkin_at IS NOT NULL AND checkin_at != '' AND (checkin_by IS NULL OR checkin_by = '')"
      );
      db.exec('PRAGMA user_version = 10');
    });
  }
  if (cur < 11) {
    tx(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS settings(
          key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '',
          updated_at TEXT, updated_by TEXT);
        CREATE TABLE IF NOT EXISTS fee_presets(
          id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL,
          class_name TEXT DEFAULT '', items_json TEXT NOT NULL,
          sort_order INTEGER DEFAULT 0, is_default INTEGER DEFAULT 0,
          updated_at TEXT, updated_by TEXT);
        CREATE INDEX IF NOT EXISTS idx_students_checkin ON students(checkin_at);
        CREATE INDEX IF NOT EXISTS idx_leaves_status ON leaves(status);
        CREATE INDEX IF NOT EXISTS idx_feelog_at ON fee_log(at);
      `);
      db.exec('PRAGMA user_version = 11');
    });
  }
  if (cur < 12) {
    tx(() => {
      if (!hasColumn('students', 'campus')) {
        db.exec("ALTER TABLE students ADD COLUMN campus TEXT DEFAULT ''");
      }
      db.exec('CREATE INDEX IF NOT EXISTS idx_students_campus ON students(campus)');
      db.exec('PRAGMA user_version = 12');
    });
  }
  if (cur < 13) {
    tx(() => {
      if (!hasColumn('fee_log', 'method')) {
        db.exec("ALTER TABLE fee_log ADD COLUMN method TEXT DEFAULT ''");
      }
      db.exec('CREATE INDEX IF NOT EXISTS idx_supply_state_item ON supply_state(item_id)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_book_state_book ON book_state(book_id)');
      db.exec('PRAGMA user_version = 13');
    });
  }
  if (cur < 14) {
    tx(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS campuses(
          id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL,
          note TEXT DEFAULT '', sort_order INTEGER DEFAULT 0,
          created_at TEXT, created_by TEXT DEFAULT '');
        CREATE TABLE IF NOT EXISTS classes(
          id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL,
          campus_id INTEGER REFERENCES campuses(id) ON DELETE SET NULL,
          note TEXT DEFAULT '', sort_order INTEGER DEFAULT 0,
          created_at TEXT, created_by TEXT DEFAULT '');
        CREATE TABLE IF NOT EXISTS inventory_log(
          id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL,
          item_id INTEGER NOT NULL, item_name TEXT DEFAULT '',
          action TEXT NOT NULL, delta INTEGER NOT NULL,
          stock_before INTEGER NOT NULL, stock_after INTEGER NOT NULL,
          student_id INTEGER, ref_log_id INTEGER, note TEXT DEFAULT '',
          at TEXT NOT NULL, by TEXT DEFAULT '');
        CREATE INDEX IF NOT EXISTS idx_classes_campus ON classes(campus_id);
        CREATE INDEX IF NOT EXISTS idx_invlog_item ON inventory_log(kind, item_id, id);
        CREATE INDEX IF NOT EXISTS idx_invlog_at ON inventory_log(at);
        CREATE INDEX IF NOT EXISTS idx_invlog_stu ON inventory_log(student_id);
      `);
      if (!hasColumn('supplies_catalog', 'stock')) db.exec('ALTER TABLE supplies_catalog ADD COLUMN stock INTEGER DEFAULT 0');
      if (!hasColumn('supplies_catalog', 'min_stock')) db.exec('ALTER TABLE supplies_catalog ADD COLUMN min_stock INTEGER DEFAULT 0');
      if (!hasColumn('supplies_catalog', 'unit')) db.exec("ALTER TABLE supplies_catalog ADD COLUMN unit TEXT DEFAULT '件'");
      if (!hasColumn('books_catalog', 'stock')) db.exec('ALTER TABLE books_catalog ADD COLUMN stock INTEGER DEFAULT 0');
      if (!hasColumn('books_catalog', 'min_stock')) db.exec('ALTER TABLE books_catalog ADD COLUMN min_stock INTEGER DEFAULT 0');
      if (!hasColumn('books_catalog', 'unit')) db.exec("ALTER TABLE books_catalog ADD COLUMN unit TEXT DEFAULT '本'");

      // 无损回填既有 students.campus 与 students/fee_presets 班级到实体表
      const ts = new Date().toISOString();
      const stuCampuses = db.prepare("SELECT DISTINCT campus FROM students WHERE campus != '' AND campus IS NOT NULL").all();
      const insCampus = db.prepare("INSERT OR IGNORE INTO campuses(name,created_at,created_by) VALUES(?,?,'migration')");
      for (const r of stuCampuses) insCampus.run(r.campus, ts);

      const campusIdByName = new Map(db.prepare('SELECT id, name FROM campuses').all().map(r => [r.name, r.id]));
      const stuClassRows = db.prepare("SELECT DISTINCT class_name, campus FROM students WHERE class_name != '' AND class_name IS NOT NULL").all();
      const classCampuses = new Map();
      for (const r of stuClassRows) {
        let set = classCampuses.get(r.class_name);
        if (!set) { set = new Set(); classCampuses.set(r.class_name, set); }
        if (r.campus) set.add(r.campus);
      }
      const presetClasses = db.prepare("SELECT DISTINCT class_name FROM fee_presets WHERE class_name != '' AND class_name IS NOT NULL").all();
      for (const r of presetClasses) {
        if (!classCampuses.has(r.class_name)) classCampuses.set(r.class_name, new Set());
      }
      const insClass = db.prepare("INSERT OR IGNORE INTO classes(name,campus_id,created_at,created_by) VALUES(?,?,?,'migration')");
      for (const [cls, cset] of classCampuses) {
        const cid = cset.size === 1 ? (campusIdByName.get([...cset][0]) || null) : null;
        insClass.run(cls, cid, ts);
      }
      db.exec('PRAGMA user_version = 14');
    });
  }
  if (cur < 15) {
    tx(() => {
      if (!hasColumn('dorms', 'campus')) {
        db.exec(`
          CREATE TABLE dorms_new(
            id INTEGER PRIMARY KEY AUTOINCREMENT, campus TEXT NOT NULL DEFAULT '',
            building TEXT NOT NULL, floor INTEGER NOT NULL,
            room TEXT NOT NULL, sex TEXT NOT NULL, beds INTEGER NOT NULL, bad INTEGER DEFAULT 0,
            note TEXT DEFAULT '', UNIQUE(campus, building, room));
          INSERT INTO dorms_new(id,campus,building,floor,room,sex,beds,bad,note)
            SELECT id,'',building,floor,room,sex,beds,bad,note FROM dorms;
          DROP TABLE dorms;
          ALTER TABLE dorms_new RENAME TO dorms;
        `);
      }
      if (!hasColumn('supplies_catalog', 'campus')) {
        db.exec(`
          CREATE TABLE supplies_catalog_new(
            id INTEGER PRIMARY KEY AUTOINCREMENT, campus TEXT NOT NULL DEFAULT '',
            name TEXT NOT NULL, archived INTEGER DEFAULT 0,
            stock INTEGER DEFAULT 0, min_stock INTEGER DEFAULT 0, unit TEXT DEFAULT '件',
            UNIQUE(campus, name));
          INSERT INTO supplies_catalog_new(id,campus,name,archived,stock,min_stock,unit)
            SELECT id,'',name,archived,stock,min_stock,unit FROM supplies_catalog;
          DROP TABLE supplies_catalog;
          ALTER TABLE supplies_catalog_new RENAME TO supplies_catalog;
        `);
      }
      if (!hasColumn('books_catalog', 'campus')) {
        db.exec(`
          CREATE TABLE books_catalog_new(
            id INTEGER PRIMARY KEY AUTOINCREMENT, campus TEXT NOT NULL DEFAULT '',
            name TEXT NOT NULL, archived INTEGER DEFAULT 0,
            stock INTEGER DEFAULT 0, min_stock INTEGER DEFAULT 0, unit TEXT DEFAULT '本',
            UNIQUE(campus, name));
          INSERT INTO books_catalog_new(id,campus,name,archived,stock,min_stock,unit)
            SELECT id,'',name,archived,stock,min_stock,unit FROM books_catalog;
          DROP TABLE books_catalog;
          ALTER TABLE books_catalog_new RENAME TO books_catalog;
        `);
      }
      if (!hasColumn('inventory_log', 'campus')) {
        db.exec("ALTER TABLE inventory_log ADD COLUMN campus TEXT NOT NULL DEFAULT ''");
      }
      db.exec(`
        UPDATE inventory_log SET campus = COALESCE((SELECT sc.campus FROM supplies_catalog sc WHERE sc.id=inventory_log.item_id), '')
          WHERE kind='supply' AND campus='';
        UPDATE inventory_log SET campus = COALESCE((SELECT bc.campus FROM books_catalog bc WHERE bc.id=inventory_log.item_id), '')
          WHERE kind='book' AND campus='';
        CREATE INDEX IF NOT EXISTS idx_dorms_campus ON dorms(campus);
        CREATE INDEX IF NOT EXISTS idx_supplies_campus ON supplies_catalog(campus);
        CREATE INDEX IF NOT EXISTS idx_books_campus ON books_catalog(campus);
        CREATE INDEX IF NOT EXISTS idx_invlog_campus ON inventory_log(campus);
        PRAGMA user_version = 15;
      `);
    });
  }
  if (cur < 16) {
    tx(() => {
      // a) 重建 students：取消 idcard 列级 UNIQUE，允许空身份证预建档，补 7 个扩展列
      if (!hasColumn('students', 'contact2_name')) {
        const hasCampus = hasColumn('students', 'campus');
        const hasCheckinBy = hasColumn('students', 'checkin_by');
        db.exec(`
          CREATE TABLE students_new(
            id INTEGER PRIMARY KEY AUTOINCREMENT, idcard TEXT NOT NULL DEFAULT '',
            name TEXT NOT NULL, sex TEXT NOT NULL, phone TEXT DEFAULT '',
            campus TEXT DEFAULT '', class_name TEXT DEFAULT '', status TEXT NOT NULL DEFAULT '已导入',
            checkin_at TEXT, checkin_by TEXT DEFAULT '', created_at TEXT, created_by TEXT,
            contact2_name TEXT NOT NULL DEFAULT '', contact2_phone TEXT NOT NULL DEFAULT '',
            major TEXT NOT NULL DEFAULT '', health_status TEXT NOT NULL DEFAULT '',
            requests TEXT NOT NULL DEFAULT '', signup_at TEXT DEFAULT '', arrived_at TEXT DEFAULT '');
          INSERT INTO students_new(
            id,idcard,name,sex,phone,campus,class_name,status,checkin_at,checkin_by,created_at,created_by,
            signup_at,arrived_at
          )
          SELECT
            id, COALESCE(idcard,''), name, sex, COALESCE(phone,''),
            ${hasCampus ? "COALESCE(campus,'')" : "''"},
            COALESCE(class_name,''), status, checkin_at,
            ${hasCheckinBy ? "COALESCE(checkin_by,'')" : "''"},
            created_at, created_by,
            COALESCE(created_at,''), COALESCE(checkin_at,'')
          FROM students;
          DROP TABLE students;
          ALTER TABLE students_new RENAME TO students;
          CREATE INDEX IF NOT EXISTS idx_students_status ON students(status);
          CREATE INDEX IF NOT EXISTS idx_students_class ON students(class_name);
          CREATE INDEX IF NOT EXISTS idx_students_checkin ON students(checkin_at);
          CREATE INDEX IF NOT EXISTS idx_students_campus ON students(campus);
          CREATE INDEX IF NOT EXISTS idx_students_phone ON students(phone);
          CREATE UNIQUE INDEX IF NOT EXISTS idx_students_idcard_nonempty ON students(idcard) WHERE idcard != '';
        `);
      }

      // b) classes 增 head_teacher_id
      if (!hasColumn('classes', 'head_teacher_id')) {
        db.exec('ALTER TABLE classes ADD COLUMN head_teacher_id INTEGER DEFAULT NULL');
      }

      // c) 新建 dorm_floors 并按现有 dorms 回填
      db.exec(`
        CREATE TABLE IF NOT EXISTS dorm_floors(
          id INTEGER PRIMARY KEY AUTOINCREMENT, campus TEXT NOT NULL DEFAULT '',
          building TEXT NOT NULL, floor INTEGER NOT NULL, sex TEXT NOT NULL,
          UNIQUE(campus, building, floor));
      `);
      const flRows = db.prepare('SELECT campus, building, floor, sex FROM dorms ORDER BY id ASC').all();
      const insFl = db.prepare('INSERT OR IGNORE INTO dorm_floors(campus,building,floor,sex) VALUES(?,?,?,?)');
      for (const r of flRows) insFl.run(r.campus || '', r.building, r.floor, r.sex === '女' ? '女' : '男');

      // d) dorms 增 class_id / bed_names
      if (!hasColumn('dorms', 'class_id')) db.exec('ALTER TABLE dorms ADD COLUMN class_id INTEGER DEFAULT NULL');
      if (!hasColumn('dorms', 'bed_names')) db.exec("ALTER TABLE dorms ADD COLUMN bed_names TEXT NOT NULL DEFAULT '[]'");
      db.exec('CREATE INDEX IF NOT EXISTS idx_dorms_class ON dorms(class_id)');

      // e) dorm_assign 增 bed_no / override_reason，并为现有在宿记录按房编顺号
      if (!hasColumn('dorm_assign', 'bed_no')) db.exec('ALTER TABLE dorm_assign ADD COLUMN bed_no INTEGER NOT NULL DEFAULT 0');
      if (!hasColumn('dorm_assign', 'override_reason')) db.exec("ALTER TABLE dorm_assign ADD COLUMN override_reason TEXT NOT NULL DEFAULT ''");
      const bedsByDorm = new Map(db.prepare('SELECT id, beds FROM dorms').all().map(r => [r.id, Number(r.beds) || 0]));
      const activeRows = db.prepare('SELECT id, dorm_id, bed_no FROM dorm_assign WHERE active=1 ORDER BY dorm_id ASC, id ASC').all();
      const usedByDorm = new Map();
      for (const r of activeRows) {
        if (r.bed_no > 0) {
          let s = usedByDorm.get(r.dorm_id);
          if (!s) { s = new Set(); usedByDorm.set(r.dorm_id, s); }
          s.add(Number(r.bed_no));
        }
      }
      const updBed = db.prepare('UPDATE dorm_assign SET bed_no=? WHERE id=?');
      for (const r of activeRows) {
        if (r.bed_no > 0) continue;
        const maxBeds = bedsByDorm.get(r.dorm_id) || 0;
        let s = usedByDorm.get(r.dorm_id);
        if (!s) { s = new Set(); usedByDorm.set(r.dorm_id, s); }
        let pick = 0;
        for (let i = 1; i <= maxBeds; i++) {
          if (!s.has(i)) { pick = i; break; }
        }
        if (pick > 0) {
          s.add(pick);
          updBed.run(pick, r.id);
        }
      }
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_da_dorm_bed ON dorm_assign(dorm_id, bed_no) WHERE active=1 AND bed_no > 0');

      // f) 非系统岗位平滑补权
      const posRows = db.prepare('SELECT id, perms, system FROM positions WHERE system=0').all();
      const updPos = db.prepare('UPDATE positions SET perms=? WHERE id=?');
      for (const p of posRows) {
        let perms = [];
        try { perms = JSON.parse(p.perms || '[]'); } catch {}
        if (!Array.isArray(perms)) perms = [];
        const set = new Set(perms);
        let changed = false;
        if (set.has('student.edit')) {
          if (!set.has('student.create')) { set.add('student.create'); changed = true; }
          if (!set.has('student.delete')) { set.add('student.delete'); changed = true; }
        }
        if (set.has('dorm.assign') || set.has('dorm.manage')) {
          if (!set.has('dorm.view')) { set.add('dorm.view'); changed = true; }
        }
        if (changed) updPos.run(JSON.stringify([...set]), p.id);
      }

      db.exec('PRAGMA user_version = 16');
    });
  }

  if (cur < 17) {
    tx(() => {
      // a) students 增 6 列（真实《集训营报到表》字段）
      const stuCols = [
        ['report_no', "TEXT NOT NULL DEFAULT ''"],
        ['course_type', "TEXT NOT NULL DEFAULT ''"],
        ['ethnicity', "TEXT NOT NULL DEFAULT ''"],
        ['school', "TEXT NOT NULL DEFAULT ''"],
        ['grade', "TEXT NOT NULL DEFAULT ''"],
        ['receipts_json', "TEXT NOT NULL DEFAULT '{}'"],
      ];
      for (const [col, ddl] of stuCols) {
        if (!hasColumn('students', col)) db.exec(`ALTER TABLE students ADD COLUMN ${col} ${ddl}`);
      }
      db.exec('CREATE INDEX IF NOT EXISTS idx_students_report_no ON students(report_no)');

      // b) dorms 增 5 列（钥匙/锁编号与交接状态）
      const dormCols = [
        ['key_code', "TEXT NOT NULL DEFAULT ''"],
        ['key_holder_id', 'INTEGER DEFAULT NULL'],
        ['key_status', "TEXT NOT NULL DEFAULT 'idle'"],
        ['key_updated_at', "TEXT DEFAULT ''"],
        ['key_updated_by', "TEXT DEFAULT ''"],
      ];
      for (const [col, ddl] of dormCols) {
        if (!hasColumn('dorms', col)) db.exec(`ALTER TABLE dorms ADD COLUMN ${col} ${ddl}`);
      }
      db.exec('CREATE INDEX IF NOT EXISTS idx_dorms_key_holder ON dorms(key_holder_id)');

      // c) 新建 dorm_key_logs
      db.exec(`
        CREATE TABLE IF NOT EXISTS dorm_key_logs(
          id INTEGER PRIMARY KEY AUTOINCREMENT, dorm_id INTEGER NOT NULL, action TEXT NOT NULL,
          from_student_id INTEGER, to_student_id INTEGER, key_code TEXT DEFAULT '',
          deduct_amount REAL DEFAULT 0, note TEXT DEFAULT '',
          sign_from TEXT DEFAULT '', sign_to TEXT DEFAULT '',
          at TEXT NOT NULL, by TEXT DEFAULT '');
        CREATE INDEX IF NOT EXISTS idx_keylog_dorm ON dorm_key_logs(dorm_id, id);
      `);

      // d) departures 增 8 列（8 项查房、扣款汇总、收据签字与电子签名快照）
      const depCols = [
        ['inspect_json', "TEXT NOT NULL DEFAULT '{}'"],
        ['deduct_key', 'REAL NOT NULL DEFAULT 0'],
        ['deduct_damage', 'REAL NOT NULL DEFAULT 0'],
        ['deduct_supply', 'REAL NOT NULL DEFAULT 0'],
        ['receipt_signed', 'INTEGER NOT NULL DEFAULT 0'],
        ['receipt_note', "TEXT NOT NULL DEFAULT ''"],
        ['sign_png', "TEXT NOT NULL DEFAULT ''"],
        ['dorm_snapshot', "TEXT NOT NULL DEFAULT ''"],
      ];
      for (const [col, ddl] of depCols) {
        if (!hasColumn('departures', col)) db.exec(`ALTER TABLE departures ADD COLUMN ${col} ${ddl}`);
      }

      db.exec('PRAGMA user_version = 17');
    });
  }

  if (cur < 18) {
    tx(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS classrooms(
          id INTEGER PRIMARY KEY AUTOINCREMENT, campus TEXT NOT NULL DEFAULT '',
          name TEXT NOT NULL, location TEXT NOT NULL DEFAULT '',
          rows INTEGER NOT NULL DEFAULT 8, cols INTEGER NOT NULL DEFAULT 10,
          capacity INTEGER NOT NULL DEFAULT 80, manager_id INTEGER DEFAULT NULL,
          class_id INTEGER DEFAULT NULL, zones_json TEXT NOT NULL DEFAULT '[]',
          note TEXT NOT NULL DEFAULT '', created_at TEXT, created_by TEXT DEFAULT '',
          UNIQUE(campus, name));
        CREATE INDEX IF NOT EXISTS idx_classrooms_campus ON classrooms(campus);
        CREATE INDEX IF NOT EXISTS idx_classrooms_class ON classrooms(class_id);

        CREATE TABLE IF NOT EXISTS classroom_seats(
          id INTEGER PRIMARY KEY AUTOINCREMENT, classroom_id INTEGER NOT NULL,
          r INTEGER NOT NULL, c INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'seat',
          zone TEXT NOT NULL DEFAULT '', seat_no TEXT NOT NULL DEFAULT '',
          note TEXT NOT NULL DEFAULT '',
          UNIQUE(classroom_id, r, c));
        CREATE INDEX IF NOT EXISTS idx_cseats_room ON classroom_seats(classroom_id);

        CREATE TABLE IF NOT EXISTS seat_assign(
          id INTEGER PRIMARY KEY AUTOINCREMENT, classroom_id INTEGER NOT NULL,
          seat_id INTEGER NOT NULL, student_id INTEGER NOT NULL,
          at TEXT NOT NULL, by TEXT DEFAULT '', active INTEGER NOT NULL DEFAULT 1);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_sa_seat_active ON seat_assign(seat_id) WHERE active=1;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_sa_stu_active ON seat_assign(student_id) WHERE active=1;
        CREATE INDEX IF NOT EXISTS idx_sa_room ON seat_assign(classroom_id, active);

        CREATE TABLE IF NOT EXISTS sms_logs(
          id INTEGER PRIMARY KEY AUTOINCREMENT, student_id INTEGER,
          phone TEXT NOT NULL DEFAULT '', provider TEXT NOT NULL DEFAULT 'offline',
          content TEXT NOT NULL DEFAULT '', params_json TEXT NOT NULL DEFAULT '{}',
          status TEXT NOT NULL DEFAULT 'copied', error TEXT NOT NULL DEFAULT '',
          request_id TEXT NOT NULL DEFAULT '', at TEXT NOT NULL, by TEXT DEFAULT '');
        CREATE INDEX IF NOT EXISTS idx_sms_stu ON sms_logs(student_id);
        CREATE INDEX IF NOT EXISTS idx_sms_at ON sms_logs(at);
      `);

      // 非系统岗位平滑补权
      const posRows = db.prepare('SELECT id, perms, system FROM positions WHERE system=0').all();
      const updPos = db.prepare('UPDATE positions SET perms=? WHERE id=?');
      for (const p of posRows) {
        let perms = [];
        try { perms = JSON.parse(p.perms || '[]'); } catch {}
        if (!Array.isArray(perms)) perms = [];
        const set = new Set(perms);
        let changed = false;
        if (set.has('student.edit')) {
          if (!set.has('classroom.view')) { set.add('classroom.view'); changed = true; }
          if (!set.has('sms.send')) { set.add('sms.send'); changed = true; }
        }
        if (set.has('dorm.manage') || set.has('admin.users')) {
          if (!set.has('classroom.manage')) { set.add('classroom.manage'); changed = true; }
          if (!set.has('classroom.assign')) { set.add('classroom.assign'); changed = true; }
        }
        if (changed) updPos.run(JSON.stringify([...set]), p.id);
      }

      db.exec('PRAGMA user_version = 18');
    });
  }

  if (cur < 19) {
    tx(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS office_supplies(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          campus TEXT NOT NULL DEFAULT '',
          name TEXT NOT NULL,
          unit TEXT NOT NULL DEFAULT '件',
          stock INTEGER NOT NULL DEFAULT 0,
          total_in INTEGER NOT NULL DEFAULT 0,
          min_stock INTEGER NOT NULL DEFAULT 0,
          archived INTEGER NOT NULL DEFAULT 0,
          note TEXT NOT NULL DEFAULT '',
          created_at TEXT,
          created_by TEXT DEFAULT '',
          UNIQUE(campus, name));
        CREATE INDEX IF NOT EXISTS idx_office_campus ON office_supplies(campus);

        CREATE TABLE IF NOT EXISTS office_loans(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          item_id INTEGER NOT NULL,
          campus TEXT NOT NULL DEFAULT '',
          borrower_name TEXT NOT NULL,
          borrower_user_id INTEGER DEFAULT NULL,
          qty INTEGER NOT NULL,
          returned_qty INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'borrowed',
          borrow_at TEXT NOT NULL,
          return_at TEXT DEFAULT '',
          due_at TEXT DEFAULT '',
          note TEXT NOT NULL DEFAULT '',
          by TEXT DEFAULT '',
          return_by TEXT DEFAULT '');
        CREATE INDEX IF NOT EXISTS idx_oloans_item ON office_loans(item_id, status);
        CREATE INDEX IF NOT EXISTS idx_oloans_campus ON office_loans(campus, status);

        CREATE TABLE IF NOT EXISTS office_logs(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          item_id INTEGER NOT NULL,
          item_name TEXT NOT NULL DEFAULT '',
          campus TEXT NOT NULL DEFAULT '',
          action TEXT NOT NULL,
          delta INTEGER NOT NULL,
          stock_before INTEGER NOT NULL,
          stock_after INTEGER NOT NULL,
          loan_id INTEGER DEFAULT NULL,
          borrower_name TEXT DEFAULT '',
          note TEXT NOT NULL DEFAULT '',
          at TEXT NOT NULL,
          by TEXT DEFAULT '');
        CREATE INDEX IF NOT EXISTS idx_ologs_item ON office_logs(item_id, id);
        CREATE INDEX IF NOT EXISTS idx_ologs_campus ON office_logs(campus, id);

        CREATE TABLE IF NOT EXISTS water_cards(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          campus TEXT NOT NULL DEFAULT '',
          card_no TEXT UNIQUE NOT NULL,
          status TEXT NOT NULL DEFAULT 'idle',
          student_id INTEGER DEFAULT NULL,
          issued_at TEXT DEFAULT '',
          issued_by TEXT DEFAULT '',
          returned_at TEXT DEFAULT '',
          note TEXT NOT NULL DEFAULT '',
          created_at TEXT,
          created_by TEXT DEFAULT '');
        CREATE UNIQUE INDEX IF NOT EXISTS idx_wcard_stu_issued ON water_cards(student_id) WHERE status='issued' AND student_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_wcard_campus ON water_cards(campus, status);

        CREATE TABLE IF NOT EXISTS water_card_logs(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          card_id INTEGER NOT NULL,
          card_no TEXT NOT NULL DEFAULT '',
          campus TEXT NOT NULL DEFAULT '',
          action TEXT NOT NULL,
          student_id INTEGER DEFAULT NULL,
          student_name TEXT DEFAULT '',
          note TEXT NOT NULL DEFAULT '',
          at TEXT NOT NULL,
          by TEXT DEFAULT '');
        CREATE INDEX IF NOT EXISTS idx_wclogs_card ON water_card_logs(card_id, id);
        CREATE INDEX IF NOT EXISTS idx_wclogs_stu ON water_card_logs(student_id, id);
      `);

      // 非系统岗位平滑补权
      const posRows = db.prepare('SELECT id, perms, system FROM positions WHERE system=0').all();
      const updPos = db.prepare('UPDATE positions SET perms=? WHERE id=?');
      for (const p of posRows) {
        let perms = [];
        try { perms = JSON.parse(p.perms || '[]'); } catch {}
        if (!Array.isArray(perms)) perms = [];
        const set = new Set(perms);
        let changed = false;
        if (set.has('supply.record')) {
          for (const k of ['office.manage', 'office.loan', 'watercard.manage', 'watercard.issue']) {
            if (!set.has(k)) { set.add(k); changed = true; }
          }
        }
        if (set.has('student.edit')) {
          if (!set.has('watercard.issue')) { set.add('watercard.issue'); changed = true; }
        }
        if (changed) updPos.run(JSON.stringify([...set]), p.id);
      }

      db.exec('PRAGMA user_version = 19');
    });
  }

  if (cur < 20) {
    tx(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS media_files(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          uuid TEXT UNIQUE NOT NULL,
          campus TEXT NOT NULL DEFAULT '',
          module TEXT NOT NULL DEFAULT '',
          rel_path TEXT NOT NULL,
          mime TEXT NOT NULL,
          size INTEGER NOT NULL,
          uploaded_by TEXT DEFAULT '',
          at TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS idx_media_campus ON media_files(campus, module);

        CREATE TABLE IF NOT EXISTS repairs(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          campus TEXT NOT NULL DEFAULT '',
          building TEXT NOT NULL DEFAULT '',
          room TEXT NOT NULL DEFAULT '',
          location_type TEXT NOT NULL DEFAULT 'dorm',
          dorm_id INTEGER DEFAULT NULL,
          classroom_id INTEGER DEFAULT NULL,
          description TEXT NOT NULL,
          report_media_id INTEGER DEFAULT NULL,
          status TEXT NOT NULL DEFAULT 'open',
          hold_reason TEXT NOT NULL DEFAULT '',
          fix_note TEXT NOT NULL DEFAULT '',
          fix_media_id INTEGER DEFAULT NULL,
          reported_by TEXT DEFAULT '',
          reported_at TEXT NOT NULL,
          handled_by TEXT DEFAULT '',
          handled_at TEXT DEFAULT '',
          fixed_by TEXT DEFAULT '',
          fixed_at TEXT DEFAULT '');
        CREATE INDEX IF NOT EXISTS idx_repairs_campus_status ON repairs(campus, status);

        CREATE TABLE IF NOT EXISTS patrol_tasks(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          campus TEXT NOT NULL DEFAULT '',
          location TEXT NOT NULL,
          time_slot TEXT NOT NULL DEFAULT '',
          schedule_date TEXT NOT NULL DEFAULT '',
          assignee_id INTEGER DEFAULT NULL,
          assignee_name TEXT NOT NULL DEFAULT '',
          note TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'pending',
          created_by TEXT DEFAULT '',
          created_at TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS idx_ptasks_campus_date ON patrol_tasks(campus, schedule_date, status);

        CREATE TABLE IF NOT EXISTS patrol_logs(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          task_id INTEGER DEFAULT NULL,
          campus TEXT NOT NULL DEFAULT '',
          location TEXT NOT NULL,
          time_slot TEXT NOT NULL DEFAULT '',
          content TEXT NOT NULL,
          result TEXT NOT NULL DEFAULT 'normal',
          media_id INTEGER DEFAULT NULL,
          escalated_type TEXT NOT NULL DEFAULT '',
          escalated_id INTEGER DEFAULT NULL,
          patroller_id INTEGER DEFAULT NULL,
          patroller_username TEXT NOT NULL DEFAULT '',
          patroller_name TEXT NOT NULL DEFAULT '',
          patrol_at TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS idx_plogs_campus_at ON patrol_logs(campus, patrol_at);
        CREATE INDEX IF NOT EXISTS idx_plogs_task ON patrol_logs(task_id);

        CREATE TABLE IF NOT EXISTS issues(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          campus TEXT NOT NULL DEFAULT '',
          class_name TEXT NOT NULL DEFAULT '',
          dorm_label TEXT NOT NULL DEFAULT '',
          student_id INTEGER DEFAULT NULL,
          category TEXT NOT NULL DEFAULT '其他',
          priority TEXT NOT NULL DEFAULT 'normal',
          title TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          media_id INTEGER DEFAULT NULL,
          status TEXT NOT NULL DEFAULT 'open',
          assignee_id INTEGER DEFAULT NULL,
          assignee_name TEXT NOT NULL DEFAULT '',
          handle_note TEXT NOT NULL DEFAULT '',
          handle_media_id INTEGER DEFAULT NULL,
          reported_by TEXT DEFAULT '',
          reported_at TEXT NOT NULL,
          closed_by TEXT DEFAULT '',
          closed_at TEXT DEFAULT '');
        CREATE INDEX IF NOT EXISTS idx_issues_campus_status ON issues(campus, status);

        CREATE TABLE IF NOT EXISTS att_reports(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          campus TEXT NOT NULL DEFAULT '',
          class_name TEXT NOT NULL,
          date TEXT NOT NULL,
          period TEXT NOT NULL,
          total_count INTEGER NOT NULL DEFAULT 0,
          present_count INTEGER NOT NULL DEFAULT 0,
          absent_count INTEGER NOT NULL DEFAULT 0,
          late_count INTEGER NOT NULL DEFAULT 0,
          leave_count INTEGER NOT NULL DEFAULT 0,
          note TEXT NOT NULL DEFAULT '',
          reported_by TEXT DEFAULT '',
          reported_at TEXT NOT NULL,
          UNIQUE(class_name, date, period));
        CREATE INDEX IF NOT EXISTS idx_attrep_date_cls ON att_reports(date, class_name);

        CREATE TABLE IF NOT EXISTS att_report_items(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          report_id INTEGER NOT NULL,
          student_id INTEGER NOT NULL,
          state TEXT NOT NULL DEFAULT '出勤',
          note TEXT NOT NULL DEFAULT '',
          UNIQUE(report_id, student_id));
        CREATE INDEX IF NOT EXISTS idx_attitem_rep ON att_report_items(report_id);
        CREATE INDEX IF NOT EXISTS idx_attitem_stu ON att_report_items(student_id);
      `);

      // 非系统岗位平滑补权
      const posRows = db.prepare('SELECT id, perms, system FROM positions WHERE system=0').all();
      const updPos = db.prepare('UPDATE positions SET perms=? WHERE id=?');
      for (const p of posRows) {
        let perms = [];
        try { perms = JSON.parse(p.perms || '[]'); } catch {}
        if (!Array.isArray(perms)) perms = [];
        const set = new Set(perms);
        let changed = false;
        if (set.has('dorm.manage')) {
          for (const k of ['repair.report', 'repair.handle', 'patrol.assign', 'patrol.record', 'issue.report', 'issue.handle']) {
            if (!set.has(k)) { set.add(k); changed = true; }
          }
        }
        if (set.has('student.edit')) {
          for (const k of ['repair.report', 'issue.report', 'att.report']) {
            if (!set.has(k)) { set.add(k); changed = true; }
          }
        }
        if (set.has('att.manual')) {
          if (!set.has('att.report')) { set.add('att.report'); changed = true; }
        }
        if (changed) updPos.run(JSON.stringify([...set]), p.id);
      }

      db.exec('PRAGMA user_version = 20');
    });
  }
  if (cur < 21) {
    tx(() => {
      const stuCols = [
        ['orig_major', "TEXT NOT NULL DEFAULT ''"],
        ['lodging', "TEXT NOT NULL DEFAULT ''"],
        ['room_type', "TEXT NOT NULL DEFAULT ''"],
        ['lodging_fee_target', 'REAL NOT NULL DEFAULT 0'],
        ['face_deposit', 'REAL NOT NULL DEFAULT 0'],
        ['face_audit', "TEXT NOT NULL DEFAULT ''"],
        ['extra_json', "TEXT NOT NULL DEFAULT '{}'"],
      ];
      for (const [col, def] of stuCols) {
        if (!hasColumn('students', col)) db.exec(`ALTER TABLE students ADD COLUMN ${col} ${def}`);
      }
      if (!hasColumn('classes', 'class_code')) {
        db.exec("ALTER TABLE classes ADD COLUMN class_code TEXT NOT NULL DEFAULT ''");
      }
      if (!hasColumn('dorms', 'room_type')) {
        db.exec("ALTER TABLE dorms ADD COLUMN room_type TEXT NOT NULL DEFAULT ''");
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS student_fields(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          key TEXT UNIQUE NOT NULL,
          label TEXT NOT NULL,
          field_type TEXT NOT NULL DEFAULT 'text',
          options_json TEXT NOT NULL DEFAULT '[]',
          rule TEXT NOT NULL DEFAULT 'optional',
          category TEXT NOT NULL DEFAULT 'import',
          is_builtin INTEGER NOT NULL DEFAULT 0,
          sort_order INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT
        );
      `);
      const builtins = [
        ['name', '姓名', 'text', [], 'required', 'import', 1],
        ['course_type', '课型', 'select', ['全年集训', '半年集训', '考前冲刺', 'VIP全程班'], 'optional', 'import', 2],
        ['sex', '性别', 'select', ['男', '女'], 'required', 'import', 3],
        ['ethnicity', '民族', 'select', ['汉族', '满族', '回族', '蒙古族', '壮族', '其他'], 'optional', 'import', 4],
        ['school', '学校', 'select', ['河北医科大学', '邢台医学院', '沧州医学高等专科学校', '石家庄医学高等专科学校', '廊坊卫生职业学院', '承德护理职业学院', '唐山职业技术学院', '其他'], 'optional', 'import', 5],
        ['orig_major', '原专业', 'select', ['护理', '临床医学', '药学', '医学检验技术', '医学影像技术', '康复治疗技术', '口腔医学', '助产', '其他'], 'optional', 'import', 6],
        ['grade', '年级', 'select', ['2025届', '2026届', '2027届', '2028届'], 'optional', 'import', 7],
        ['major', '报考专业', 'select', ['护理学/助产学', '临床医学', '医学检验技术', '医学影像技术', '康复治疗学', '口腔医学技术', '药学', '中医学'], 'optional', 'import', 8],
        ['phone', '本人电话', 'text', [], 'required', 'import', 9],
        ['contact2_phone', '家长电话', 'text', [], 'optional', 'import', 10],
        ['signup_at', '报名时间', 'text', [], 'optional', 'import', 11],
        ['lodging', '是否住宿', 'select', ['住宿', '走读'], 'optional', 'import', 12],
        ['room_type', '房型', 'select', ['4人间', '6人间', '8人间', '独卫4人间', '独卫6人间'], 'optional', 'import', 13],
        ['face_deposit', '面授定金（元）', 'text', [], 'optional', 'import', 14],
        ['face_audit', '面授审查', 'select', ['定金住宿费已交', '定金住宿费未交'], 'optional', 'import', 15],
        ['idcard', '身份证号', 'text', [], 'optional', 'checkin', 16],
        ['health_status', '健康状况', 'text', [], 'optional', 'checkin', 17],
        ['requests', '其它说明', 'text', [], 'optional', 'checkin', 18],
      ];
      const insField = db.prepare(
        `INSERT OR IGNORE INTO student_fields(key,label,field_type,options_json,rule,category,is_builtin,sort_order,updated_at)
         VALUES(?,?,?,?,?,?,1,?,?)`
      );
      const ts = new Date().toISOString();
      for (const [k, label, ft, opts, rule, cat, ord] of builtins) {
        insField.run(k, label, ft, JSON.stringify(opts), rule, cat, ord, ts);
      }
      db.exec('PRAGMA user_version = 21');
    });
  }
  if (cur < 22) {
    tx(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS patrol_tasks(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          campus TEXT NOT NULL DEFAULT '',
          location TEXT NOT NULL,
          time_slot TEXT NOT NULL DEFAULT '',
          schedule_date TEXT NOT NULL DEFAULT '',
          assignee_id INTEGER DEFAULT NULL,
          assignee_name TEXT NOT NULL DEFAULT '',
          note TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'pending',
          created_by TEXT DEFAULT '',
          created_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS patrol_logs(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          task_id INTEGER DEFAULT NULL,
          campus TEXT NOT NULL DEFAULT '',
          location TEXT NOT NULL,
          time_slot TEXT NOT NULL DEFAULT '',
          content TEXT NOT NULL,
          result TEXT NOT NULL DEFAULT 'normal',
          media_id INTEGER DEFAULT NULL,
          escalated_type TEXT NOT NULL DEFAULT '',
          escalated_id INTEGER DEFAULT NULL,
          patroller_id INTEGER DEFAULT NULL,
          patroller_username TEXT NOT NULL DEFAULT '',
          patroller_name TEXT NOT NULL DEFAULT '',
          patrol_at TEXT NOT NULL);
      `);
      if (!hasColumn('patrol_tasks', 'patrol_type')) {
        db.exec("ALTER TABLE patrol_tasks ADD COLUMN patrol_type TEXT NOT NULL DEFAULT 'campus'");
      }
      if (!hasColumn('patrol_tasks', 'class_name')) {
        db.exec("ALTER TABLE patrol_tasks ADD COLUMN class_name TEXT NOT NULL DEFAULT ''");
      }
      if (!hasColumn('patrol_logs', 'patrol_type')) {
        db.exec("ALTER TABLE patrol_logs ADD COLUMN patrol_type TEXT NOT NULL DEFAULT 'campus'");
      }
      if (!hasColumn('patrol_logs', 'class_name')) {
        db.exec("ALTER TABLE patrol_logs ADD COLUMN class_name TEXT NOT NULL DEFAULT ''");
      }
      if (!hasColumn('departures', 'deduct_hygiene')) {
        db.exec('ALTER TABLE departures ADD COLUMN deduct_hygiene INTEGER NOT NULL DEFAULT 0');
      }
      db.exec('CREATE INDEX IF NOT EXISTS idx_patrol_tasks_type_cls ON patrol_tasks(patrol_type, class_name)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_patrol_logs_type_cls ON patrol_logs(patrol_type, class_name)');
      db.exec('PRAGMA user_version = 22');
    });
  }
  if (cur < 23) {
    tx(() => {
      if (!hasColumn('students', 'source_class')) {
        db.exec("ALTER TABLE students ADD COLUMN source_class TEXT NOT NULL DEFAULT ''");
      }
      if (!hasColumn('students', 'recruit_director')) {
        db.exec("ALTER TABLE students ADD COLUMN recruit_director TEXT NOT NULL DEFAULT ''");
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS student_fields(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          key TEXT UNIQUE NOT NULL,
          label TEXT NOT NULL,
          field_type TEXT NOT NULL DEFAULT 'text',
          options_json TEXT NOT NULL DEFAULT '[]',
          rule TEXT NOT NULL DEFAULT 'optional',
          category TEXT NOT NULL DEFAULT 'import',
          is_builtin INTEGER NOT NULL DEFAULT 0,
          sort_order INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT
        );
      `);
      const insField = db.prepare(
        `INSERT OR IGNORE INTO student_fields(key,label,field_type,options_json,rule,category,is_builtin,sort_order,updated_at)
         VALUES(?,?,?,?,?,?,1,?,?)`
      );
      const ts = new Date().toISOString();
      insField.run('source_class', '班级（生源学校）', 'text', '[]', 'optional', 'import', 65, ts);
      insField.run('recruit_director', '招生主管', 'text', '[]', 'optional', 'import', 125, ts);
      db.exec('PRAGMA user_version = 23');
    });
  }
  // 幂等补列（保持 user_version=23 兼容既有回归基线）
  if (!hasColumn('departures', 'refund_method')) {
    db.exec("ALTER TABLE departures ADD COLUMN refund_method TEXT NOT NULL DEFAULT ''");
  }
  if (!hasColumn('students', 'stay_days')) {
    db.exec('ALTER TABLE students ADD COLUMN stay_days INTEGER NOT NULL DEFAULT 0');
  }
  if (!hasColumn('dorms', 'stay_days')) {
    db.exec('ALTER TABLE dorms ADD COLUMN stay_days INTEGER NOT NULL DEFAULT 0');
  }
  if (!hasColumn('students', 'followup_status')) {
    db.exec("ALTER TABLE students ADD COLUMN followup_status TEXT NOT NULL DEFAULT ''");
  }
  if (!hasColumn('students', 'expected_arrival_date')) {
    db.exec("ALTER TABLE students ADD COLUMN expected_arrival_date TEXT NOT NULL DEFAULT ''");
  }
  if (!hasColumn('students', 'expected_arrival_note')) {
    db.exec("ALTER TABLE students ADD COLUMN expected_arrival_note TEXT NOT NULL DEFAULT ''");
  }
  if (!hasColumn('students', 'noshow_reason')) {
    db.exec("ALTER TABLE students ADD COLUMN noshow_reason TEXT NOT NULL DEFAULT ''");
  }
  if (!hasColumn('students', 'followup_at')) {
    db.exec("ALTER TABLE students ADD COLUMN followup_at TEXT NOT NULL DEFAULT ''");
  }
  if (!hasColumn('students', 'followup_by')) {
    db.exec("ALTER TABLE students ADD COLUMN followup_by TEXT NOT NULL DEFAULT ''");
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS student_followups(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      student_id INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT '',
      expected_arrival_date TEXT NOT NULL DEFAULT '',
      expected_arrival_note TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      at TEXT NOT NULL,
      by TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_stu_followups_sid ON student_followups(student_id, id);
  `);
}

function getBackupKeep() {
  try {
    const r = db.prepare("SELECT value FROM settings WHERE key='backup_keep'").get();
    const n = Number(r && r.value);
    if (Number.isInteger(n) && n >= 5 && n <= 90) return n;
  } catch {}
  return 30;
}

/* 启动时兜底备份：当天（上海时区）还没有备份就做一份，保留最近 30 份 */
function dailyBackup(dataDir) {
  try {
    const dir = path.join(dataDir, 'backups');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const d = today();
    const isAutoBak = (f) => /^lenen-[\d-]+\.db$/.test(f);
    const have = fs.readdirSync(dir).some(f => isAutoBak(f) && f.startsWith(`lenen-${d}`));
    if (!have) {
      const target = path.join(dir, `lenen-${shStamp()}.db`);
      backupTo(target);
      try { fs.chmodSync(target, 0o600); } catch {}
      console.log('[lenen] 启动自动备份完成');
    }
    const keep = getBackupKeep();
    const files = fs.readdirSync(dir).filter(isAutoBak).sort();
    while (files.length > keep) fs.unlinkSync(path.join(dir, files.shift()));
  } catch (e) {
    console.error('[lenen] 启动备份失败(不影响运行):', e.message);
  }
}

function seed() {
  const n = db.prepare('SELECT COUNT(*) AS n FROM positions').get().n;
  if (n === 0) {
    db.prepare('INSERT INTO positions(name, perms, scope, system) VALUES(?,?,?,1)')
      .run('校长', JSON.stringify(PERM_KEYS), JSON.stringify({ type: 'all' }));
  } else {
    db.prepare('UPDATE positions SET perms=? WHERE system=1').run(JSON.stringify(PERM_KEYS));
  }
  const u = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  if (u === 0) {
    const pos = db.prepare('SELECT id FROM positions WHERE system=1').get();
    db.prepare('INSERT INTO users(username,name,pass,position_id,status,created_at,must_change) VALUES(?,?,?,?,?,?,1)')
      .run('admin', '校长', hashPasswordSync('change-me-on-first-login'), pos.id, 'active', new Date().toISOString());
  }
}

function backupTo(file) {
  db.exec(`VACUUM INTO '${String(file).replace(/'/g, "''")}'`);
}

function ping() {
  return db.prepare('SELECT 1 AS ok').get().ok === 1;
}

let txDepth = 0;
function tx(fn) {
  if (txDepth > 0) {
    const sp = `sp_${txDepth}`;
    txDepth += 1;
    db.exec(`SAVEPOINT ${sp}`);
    try {
      const out = fn();
      if (out && typeof out.then === 'function') {
        throw new Error('tx() 不允许传入异步函数（await 会破坏事务原子性）');
      }
      db.exec(`RELEASE SAVEPOINT ${sp}`);
      return out;
    } catch (e) {
      try { db.exec(`ROLLBACK TO SAVEPOINT ${sp}`); db.exec(`RELEASE SAVEPOINT ${sp}`); } catch {}
      throw e;
    } finally {
      txDepth -= 1;
    }
  }
  txDepth = 1;
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    if (out && typeof out.then === 'function') {
      throw new Error('tx() 不允许传入异步函数（await 会破坏事务原子性）');
    }
    db.exec('COMMIT');
    return out;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    throw e;
  } finally {
    txDepth = 0;
  }
}

function close() {
  stmtCache.clear();
  try { if (db) db.close(); } catch {}
}

function stmt(sql) {
  let s = stmtCache.get(sql);
  if (!s) {
    s = db.prepare(sql);
    if (stmtCache.size >= MAX_STMT_CACHE) stmtCache.delete(stmtCache.keys().next().value);
    stmtCache.set(sql, s);
  }
  return s;
}

function audit(user, action, target, detail) {
  stmt('INSERT INTO audit(at,user,action,target,detail) VALUES(?,?,?,?,?)')
    .run(new Date().toISOString(), user || '-', action || '', String(target || '').slice(0, 80), String(detail || '').slice(0, 2000));
}

const q = {
  one: (sql, ...a) => stmt(sql).get(...a),
  all: (sql, ...a) => stmt(sql).all(...a),
  run: (sql, ...a) => stmt(sql).run(...a),
};

module.exports = { init, backupTo, ping, audit, q, tx, close, getBackupKeep };
