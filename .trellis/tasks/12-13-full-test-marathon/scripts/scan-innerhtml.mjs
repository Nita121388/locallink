#!/usr/bin/env node
// 一次性探针：P6 转义红线扫描——找出所有非清空式 innerHTML 赋值并人工复核是否有用户内容
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const WEB = path.join(ROOT, 'web');

const files = [];
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (/\.(js|html)$/.test(e.name)) files.push(p);
  }
})(WEB);

const hits = [];
for (const f of files) {
  const lines = fs.readFileSync(f, 'utf8').split('\n');
  lines.forEach((line, i) => {
    const m = line.match(/innerHTML\s*=\s*(.+)/);
    if (!m) return;
    const rhs0 = m[1].trim();
    const rhs = rhs0.replace(/;$/, '').trim();
    if (rhs === "''" || rhs === '""' || rhs === '``') return; // 清空，安全
    hits.push({ file: path.relative(ROOT, f), line: i + 1, rhs: rhs.slice(0, 120), raw: line.trim().slice(0, 160) });
  });
}
console.log(`非清空式 innerHTML 赋值：${hits.length} 处`);
for (const h of hits) console.log(`\n${h.file}:${h.line}\n  RHS: ${h.rhs}`);
