#!/usr/bin/env node
// 一次性探针：P6 错误信封一致性 v2——列出所有 res.json 首键分布，人工判定哪些没有 ok
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const files = ['server/src/server.js', 'server/src/transfers.js', 'server/src/deploy.js', 'server/src/pairing.js'].filter(
  (f) => fs.existsSync(path.join(ROOT, f))
);
for (const rel of files) {
  const SRC = fs.readFileSync(path.join(ROOT, rel), 'utf8').split('\n');
  console.log(`\n### ${rel}`);
  const firstKeys = new Map();
  SRC.forEach((line, i) => {
    if (!line.includes('.json(')) return;
    // 单行: json({ ok: ...
    let m = line.match(/\.json\(\s*\{\s*([a-zA-Z_]+)\s*[:,}]/);
    if (m) { const k = m[1]; firstKeys.set(k, (firstKeys.get(k) || []).concat([i + 1])); return; }
    // 多行: json({ 换行
    if (/\.json\(\s*\{\s*$/.test(line)) {
      const next = (SRC[i + 1] || '').trim().replace(/^['"]|['"]:?.*$/g, '');
      const m2 = (SRC[i + 1] || '').trim().match(/^([a-zA-Z_]+)\s*:/);
      const k = m2 ? m2[1] : `?${next.slice(0, 20)}`;
      firstKeys.set(k, (firstKeys.get(k) || []).concat([i + 1]));
    }
  });
  for (const [k, lines] of [...firstKeys.entries()].sort((a, b) => b[1].length - a[1].length)) {
    console.log(`  ${k}: ${lines.length} 处  (${lines.slice(0, 8).join(',')}${lines.length > 8 ? ',…' : ''})`);
  }
}
