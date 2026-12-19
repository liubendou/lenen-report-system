'use strict';
// 全仓 JS / MJS 语法扫描（含 vendor 与前端模块）
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const SKIP = new Set(['.git', 'node_modules', 'data']);
const files = [];

function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (/\.(js|mjs|cjs)$/.test(e.name)) files.push(p);
  }
}
walk(ROOT);
files.sort();

let failed = 0;
for (const f of files) {
  const rel = path.relative(ROOT, f);
  const r = spawnSync(process.execPath, ['--check', f], { encoding: 'utf8' });
  if (r.status !== 0) {
    failed += 1;
    console.error(`[FAIL] ${rel}\n${r.stderr.trim()}`);
  } else {
    console.log(`[ok]   ${rel}`);
  }
}
console.log(`\nSYNTAX: ${files.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
