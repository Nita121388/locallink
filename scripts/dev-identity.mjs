#!/usr/bin/env node
/**
 * 开发期「假本机 Agent 自证服务」——只为在浏览器里验证「设备网入口」的显示规则。
 *
 * 背景（2026-12-08）：设备网下拉框 / 「去 X ↗」入口的唯一依据，是本机 Agent 在
 * 127.0.0.1:8137-8146 的 /identity 里自报的 { profile, baseUrl }。真 Agent 需要安装包、
 * 证书、设备 Token，验证界面规则时太重，所以这里起一个只说身份的替身。
 *
 * 用法（端口要与真 Agent 避开，页面默认只探 8137-8146）：
 *   node scripts/dev-identity.mjs --port 8137 --profile personal --base-url https://my-cloud.example.com
 *   node scripts/dev-identity.mjs --port 8138 --profile work     --base-url https://192.168.1.100:8100
 *
 * 起两个（两个端口）就等价于「这台机器加入了两个网」→ 个人页出现下拉框；
 * 只起一个、且 base-url 就是当前正在看的那个地址 → 入口整块隐藏（没有别的网可去）。
 *
 * 只监听 loopback、只返回身份字段，不含 deviceToken / webLoginKey 以外的凭据。
 */
import http from 'node:http';
import os from 'node:os';

const argv = process.argv.slice(2);
const argOf = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

const port = Number(argOf('port', 8137));
const profile = argOf('profile', 'personal');
const baseUrl = String(argOf('base-url', 'https://my-cloud.example.com')).replace(/\/+$/, '');
const deviceId = argOf('device-id', `dev-${profile}-0001`);
const label = argOf('label', `DEV-${profile.toUpperCase()}`);
const lanGroup = argOf('lan-group', '');

if (!(port >= 1 && port <= 65535)) {
  console.error('用法: node scripts/dev-identity.mjs --port 8137 --profile personal --base-url https://example.com');
  process.exit(1);
}

const payload = {
  deviceId,
  hostname: os.hostname(),
  label,
  platform: process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux',
  agentVer: 'dev',
  webLoginKey: 'dev-identity-not-a-real-credential',
  profile,
  baseUrl,
  lanGroup,
};

const server = http.createServer((req, res) => {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Private-Network': 'true',
  };
  if (req.method === 'OPTIONS') {
    res.writeHead(204, headers);
    return res.end();
  }
  if (!req.url || !req.url.startsWith('/identity')) {
    res.writeHead(404, headers);
    return res.end('{"ok":false}');
  }
  res.writeHead(200, headers);
  res.end(JSON.stringify({ ...payload, identityPort: port }));
});

server.once('error', (err) => {
  console.error(`端口 ${port} 不可用（${err.code}）：换一个端口，或先停掉同端口的真 Agent。`);
  process.exit(1);
});

server.listen(port, '127.0.0.1', () => {
  console.log(`假身份已就绪: http://127.0.0.1:${port}/identity`);
  console.log(`  设备网: ${profile} → ${baseUrl}`);
  console.log('  浏览器刷新页面即可看到设备网入口的变化（Ctrl+C 结束）');
});
