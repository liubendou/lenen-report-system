'use strict';
// 统一测试入口：语法检查 + 冒烟 + 综合 + 全功能实操 + 安全与一致性专项回归
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function run(label, args, env = {}) {
  console.log(`\n========== ${label} ==========`);
  const r = spawnSync(process.execPath, args, {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: 'inherit',
  });
  if (r.status !== 0) {
    console.error(`\n[STOP] ${label} 失败（exit=${r.status}）`);
    process.exit(r.status || 1);
  }
}

async function runWithTempServer(label, port, script) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'lenen-run-'));
  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: { ...process.env, LENEN_PORT: String(port), LENEN_DATA: data },
    stdio: 'ignore',
  });
  let up = false;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) { up = true; break; }
    } catch {}
    await sleep(100);
  }
  try {
    if (!up) throw new Error('临时服务启动超时');
    run(label, [script], { LENEN_PORT: String(port), AUDIT_DATA: data });
  } finally {
    srv.kill('SIGTERM');
    await new Promise(res => srv.once('exit', res));
    try { fs.rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch {}
  }
}

(async () => {
  run('1/17 语法检查', ['test/check-syntax.js']);
  await runWithTempServer('2/17 冒烟测试', 8791, 'test/smoke.js');
  run('3/17 综合测试', ['test/full.js']);
  run('4/17 全功能实操测试', ['test/audit.js']);
  run('5/17 安全与一致性专项回归', ['test/security-regression.js']);
  run('6/17 v3.0 新功能与边界回归', ['test/v3-regression.js']);
  run('7/17 v4.0 Phase 1 专项回归', ['test/v4-phase1-regression.js']);
  run('8/17 v4.1.0 Phase 2A 专项回归', ['test/v4-phase2a-regression.js']);
  run('9/17 v4.2.0 Phase 2B 专项回归', ['test/v4-phase2b-regression.js']);
  run('10/17 v4.3.0 Phase 3 专项回归', ['test/v4-phase3-regression.js']);
  run('11/17 v4.4.0 Phase 4 专项回归', ['test/v4-phase4-regression.js']);
  run('12/17 v4.4.1 盲测加固专项回归', ['test/v4-blind-hardening-regression.js']);
  run('13/17 v4.5.0 教室按学校指定列排座专项回归', ['test/v4-school-seating-regression.js']);
  run('14/17 v4.5.1 盲审安全与一致性修复专项回归', ['test/v4-5-1-blind-review-regression.js']);
  run('15/17 v5.0.0 自定义字段与流水线专岗专项回归', ['test/v5-custom-fields-pipeline-regression.js']);
  run('16/17 v5.1.0 乐恩教育九大导航与业务闭环专项回归', ['test/v5-1-leen-edu-ia-regression.js']);
  run('17/17 v5.2.0 四级树分校区与多分区一条龙排座专项回归', ['test/v5-2-tree-assign-and-zone-seating-regression.js']);
  console.log('\nALL TEST SUITES PASSED ✓');
})();
