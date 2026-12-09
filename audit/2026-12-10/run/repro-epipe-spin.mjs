#!/usr/bin/env node
/**
 * F-01 复现脚本：父进程崩溃后 agent-node 是否 100% CPU 死转。
 * 用法：node audit/2026-12-10/run/repro-epipe-spin.mjs
 *
 * 本进程 3 秒后 kill -9 自身（模拟启动器崩溃），agent-node 被系统收养。
 * 然后外部观察：
 *   ps -o pid,%cpu,stat -p $(cat audit/2026-12-10/02-runs/local/spin-repro/agent-pids.txt)
 * 修复后期望：%CPU 0.0、STAT S；修复前：≈99%、STAT R（sample 可见异常处理器递归）。
 * 观察完清理：pkill -f audit-epipe-repro
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startEnv } from './harness.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(__dirname, '../02-runs/local/spin-repro');

const env = await startEnv({ name: 'epipe-repro', mode: 'lan' });
const tag = `audit-epipe-repro-${process.pid}`;
const agents = execFileSync('pgrep', ['-f', tag], { encoding: 'utf8' })
  .trim()
  .split('\n')
  .filter((p) => p && Number(p) !== process.pid);
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, 'agent-pids.txt'), agents.join('\n'));
console.log(`agent PIDs 已写入 ${OUT}/agent-pids.txt（${agents.join(', ')}）`);
console.log('3 秒后父进程 kill -9 自身，模拟启动器崩溃……');
setTimeout(() => process.kill(process.pid, 'SIGKILL'), 3000);
// 保持事件循环存活到定时器触发
setInterval(() => {}, 10000);
