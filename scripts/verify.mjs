#!/usr/bin/env node
// verify.mjs —— 静态检查 → 单测 → stdio/http MCP 冒烟（全部离线，无真实上游）
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const OUT_DIR = path.join(ROOT, 'verify-results');
const CFG = JSON.parse(fs.readFileSync(path.join(HERE, 'verify.config.json'), 'utf8'));

function walk(dir, exts, out = []) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name === '.git') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, exts, out);
    else if (e.isFile() && exts.includes(path.extname(e.name).toLowerCase())) out.push(full);
  }
  return out;
}

const steps = [];
if (CFG.syntax) steps.push({ name: 'syntax', type: 'syntax', ...CFG.syntax });
for (const s of CFG.verify || []) steps.push({ name: s.name, ...s });

function runStep(step) {
  const started = Date.now();
  if (step.type === 'syntax') {
    const files = step.dirs.flatMap((d) => walk(path.join(ROOT, d), step.exts));
    const bad = [];
    for (const f of files) {
      const r = spawnSync(process.execPath, ['--check', f], { encoding: 'utf8' });
      if (r.status !== 0) bad.push({ file: path.relative(ROOT, f), error: (r.stderr || '').trim().split('\n').slice(0, 4).join('\n') });
    }
    return { ok: bad.length === 0, ms: Date.now() - started, checked: files.length, failed: bad };
  }
  const r = spawnSync(step.cmd, { shell: true, cwd: ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, env: { ...process.env, ...(step.env || {}) } });
  return {
    ok: r.status === 0,
    code: r.status,
    ms: Date.now() - started,
    tail: ((r.stdout || '') + (r.stderr || '')).trim().split('\n').slice(-30).join('\n'),
  };
}

const report = { at: new Date().toISOString(), cwd: ROOT, steps: [] };
let failed = 0;
console.log(`verify @ ${path.basename(ROOT)}  (${steps.length} 步)`);
for (const step of steps) {
  process.stdout.write(`→ ${step.name} ... `);
  const res = runStep(step);
  report.steps.push({ name: step.name, ...res });
  if (res.ok) console.log(`ok (${res.ms}ms)${res.checked ? `，${res.checked} 文件` : ''}`);
  else { console.log(`FAIL (${res.ms}ms)`); failed++; }
}
report.summary = { total: steps.length, failed, ok: failed === 0 };
if (report.summary.ok) console.log('✅ 全部通过');
try {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  fs.writeFileSync(path.join(OUT_DIR, `${stamp}.json`), JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(OUT_DIR, 'latest.json'), JSON.stringify(report, null, 2));
  console.log(`结果：${path.relative(ROOT, OUT_DIR)}/latest.json`);
} catch (e) {
  console.error(`结果写入失败：${e.message}`);
}
for (const s of report.steps.filter((x) => !x.ok)) {
  console.error(`\n── ${s.name} 输出（尾部）──\n${s.tail || JSON.stringify(s.failed || [], null, 2)}`);
}
process.exit(failed ? 1 : 0);
