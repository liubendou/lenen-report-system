'use strict';
// 权限点目录（内置枚举，岗位=勾选组合；校长=全量，不可改）
const { isValidDateStr, REQUIRED_FEE_ITEMS } = require('./util');

const GROUPS = ['学生', '缴费', '宿舍', '物资书', '考勤', '请假', '成绩', '离校', '报表', '系统'];
const PERMS = [
  { k: 'student.import',  g: '学生',   t: '导入学生' },
  { k: 'student.view',    g: '学生',   t: '查看学生' },
  { k: 'student.edit',    g: '学生',   t: '编辑学生' },
  { k: 'fee.record',      g: '缴费',   t: '登记缴费' },
  { k: 'fee.edit',        g: '缴费',   t: '修改缴费金额' },
  { k: 'deposit.refund',  g: '缴费',   t: '退还押金' },
  { k: 'dorm.manage',     g: '宿舍',   t: '宿舍楼管理' },
  { k: 'dorm.assign',     g: '宿舍',   t: '分配与调换' },
  { k: 'supply.record',   g: '物资书', t: '物资登记' },
  { k: 'book.give',       g: '物资书', t: '发书' },
  { k: 'att.view',        g: '考勤',   t: '查看考勤' },
  { k: 'att.manual',      g: '考勤',   t: '补卡改卡' },
  { k: 'leave.record',    g: '请假',   t: '登记请假' },
  { k: 'leave.close',     g: '请假',   t: '销假' },
  { k: 'score.view',      g: '成绩',   t: '查看成绩' },
  { k: 'score.import',    g: '成绩',   t: '导入成绩' },
  { k: 'score.edit',      g: '成绩',   t: '修改成绩' },
  { k: 'depart.process',  g: '离校',   t: '离校办理' },
  { k: 'report.view',     g: '报表',   t: '查看报表' },
  { k: 'report.export',   g: '报表',   t: '导出数据' },
  { k: 'admin.users',     g: '系统',   t: '员工管理' },
  { k: 'admin.positions', g: '系统',   t: '岗位权限管理' },
  { k: 'audit.view',      g: '系统',   t: '审计日志' },
];
const PERM_KEYS = PERMS.map(p => p.k);
const FEE_ITEMS = [...REQUIRED_FEE_ITEMS, '押金'];
const STATUSES = ['已导入', '报到中', '在训', '请假中', '离校办理中', '已离校'];

// 身份证 18 位校验（格式 + 真实出生日期 + GB 11643 MOD 11-2 校验码）；sex 由第 17 位奇偶推导
function checkIdcard(id) {
  const s = String(id || '').toUpperCase().trim();
  if (!/^\d{17}[\dX]$/.test(s)) return { ok: false, why: '身份证号格式不对（需 18 位）' };
  const birth = `${s.slice(6, 10)}-${s.slice(10, 12)}-${s.slice(12, 14)}`;
  const year = Number(s.slice(6, 10));
  const maxYear = new Date().getUTCFullYear() + 1;
  if (year < 1900 || year > maxYear || !isValidDateStr(birth)) {
    return { ok: false, why: '身份证出生日期不合法' };
  }
  const w = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const c = '10X98765432';
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += Number(s[i]) * w[i];
  if (c[sum % 11] !== s[17]) return { ok: false, why: '身份证校验码不匹配（号码疑似有误）' };
  const sex = Number(s[16]) % 2 === 1 ? '男' : '女';
  return { ok: true, sex, id: s };
}

function maskIdcard(id) {
  const s = String(id || '');
  return s.length === 18 ? s.slice(0, 4) + '**********' + s.slice(14) : s;
}

function publicStudent(s) {
  if (!s) return null;
  const out = { ...s, idcard_mask: maskIdcard(s.idcard) };
  delete out.idcard;
  return out;
}

module.exports = { PERMS, PERM_KEYS, GROUPS, REQUIRED_FEE_ITEMS, FEE_ITEMS, STATUSES, checkIdcard, maskIdcard, publicStudent };
