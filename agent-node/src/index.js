#!/usr/bin/env node
/**
 * LocalLink agent-node（macOS / Linux 通用被控端，Node >= 22）
 *
 * 用法：
 *   node src/index.js --config ~/.anydoor/agent-node/config.json [--profile personal]
 *
 * 特性（设计 09 §4.2 / §5）：
 *  - 多 Profile 独立连接 / 独立收件箱 / 独立 presence；
 *  - 离线指数退避（3s → 10s → 30s → 60s → 300s），网卡变化立即重连；
 *  - connectPolicy: always | pauseWhenWorkOnline（work 在线时挂起 personal，回家自动恢复）；
 *  - 低功耗电源策略：battery-friendly（默认）/ always-on（macOS 插电 caffeinate -s）；
 *  - 本机只读离线缓存 cache/<profile>/messages.jsonl（绝不上传其他 Profile）。
 */

import path from 'node:path';
import fs from 'node:fs';
import { loadAgentConfig } from './config.js';
import { ProfileAgent } from './agent.js';

const args = process.argv.slice(2);
const argValue = (name) => {
  const idx = args.indexOf(name);
  if (idx >= 0 && idx + 1 < args.length && !args[idx + 1].startsWith('--')) return args[idx + 1];
  const withEq = args.find((a) => a.startsWith(`${name}=`));
  return withEq ? withEq.slice(name.length + 1) : null;
};

const HOME = process.env.HOME || '~';
// 路径统一（2026-12-08）：新装 ~/.anydoor；旧装 ~/.locallink 继续认，避免升级断连
const configPath =
  argValue('--config') ||
  process.env.ANYDOOR_AGENT_CONFIG ||
  process.env.LOCALLINK_AGENT_CONFIG ||
  (fs.existsSync(path.join(HOME, '.anydoor', 'agent-node', 'config.json'))
    ? path.join(HOME, '.anydoor', 'agent-node', 'config.json')
    : fs.existsSync(path.join(HOME, '.locallink', 'agent-node', 'config.json'))
      ? path.join(HOME, '.locallink', 'agent-node', 'config.json')
      : path.join(HOME, '.anydoor', 'agent-node', 'config.json'));
const profileFilter = argValue('--profile') || null;

if (args.includes('--help') || args.includes('-h')) {
  console.log('用法: node src/index.js --config <config.json> [--profile <name>] [--print-ports]');
  console.log('  --config   配置文件路径（默认 ~/.anydoor/agent-node/config.json（旧 ~/.locallink 自动沿用））');
  console.log('  --profile 只运行指定 Profile（缺省运行全部）');
  process.exit(0);
}

const cfg = loadAgentConfig(configPath, {
  profile: profileFilter,
  // 测试/多实例可显式指定身份记文件；默认落在机器级目录（跨重装保留身份）
  ...(process.env.LOCALLINK_IDENTITY_FILE ? { identityFile: process.env.LOCALLINK_IDENTITY_FILE } : {}),
});
const agents = [];
const byName = new Map();

const startAll = async () => {
  for (const [name, profile] of Object.entries(cfg.profiles)) {
    const agent = new ProfileAgent(profile, { configPath: cfg.configPath });
    byName.set(name, agent);
    agents.push(agent);
    agent.on('state', () => applyConnectPolicy());
    await agent.start();
  }
  applyConnectPolicy();
};

/**
 * connectPolicy = pauseWhenWorkOnline 的 Profile：
 * 只要「work」Profile 在线就挂起自己（严格隔离偏好），离开公司自动恢复。
 */
function applyConnectPolicy() {
  const work = byName.get('work');
  const workOnline = !!(work && work.connected);
  for (const [name, agent] of byName) {
    if (name === 'work') continue;
    if (agent.profile.connectPolicy === 'pauseWhenWorkOnline') {
      agent.setSuspended(workOnline);
    }
  }
}

const shutdown = (signal) => {
  for (const agent of agents) {
    try { agent.stop(); } catch {}
  }
  setTimeout(() => process.exit(0), 300);
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('uncaughtException', (err) => {
  console.error('[agent-node] uncaught:', err && err.stack ? err.stack : err);
});
process.on('unhandledRejection', (err) => {
  console.error('[agent-node] unhandled rejection:', err && err.stack ? err.stack : err);
});

startAll().catch((err) => {
  console.error(`[agent-node] 启动失败: ${err.message}`);
  process.exit(1);
});
