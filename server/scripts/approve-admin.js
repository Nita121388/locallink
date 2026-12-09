#!/usr/bin/env node
/**
 * LocalLink SSH 免密管理员认证 · 服务器核销脚本（设计 08 §3.2）
 *
 * 用法（在服务器上，由 ssh-challenge 生成的命令自动拼好）：
 *   node ~/primary/projects/locallink/server/scripts/approve-admin.js <8位校验码>
 *
 * 安全模型：
 *   - 只有真正 SSH 免密登录到服务器（成为运行用户）的人，才能读到 server/data/.internal-secret；
 *   - 脚本只向 127.0.0.1 回环地址的服务端 /api/internal/ssh-approve 发请求，并携带内部密钥；
 *   - 服务器端双重校验（回环 + 恒定时间比较内部密钥），校验码 2 分钟一次性有效。
 */
'use strict';

import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = path.resolve(__dirname, '..');
const SECRET_PATH = path.join(SERVER_ROOT, 'data', '.internal-secret');
const CONFIG_PATH = process.env.LOCALLINK_CONFIG || path.join(SERVER_ROOT, 'config.json');

const code = String(process.argv[2] || '').trim().toUpperCase();

function fail(msg) {
  console.error(`❌ ${msg}`);
  process.exit(1);
}

if (!/^[A-Z0-9]{8}$/.test(code)) {
  console.error('用法: node approve-admin.js <浏览器展示的 8 位校验码>');
  fail('校验码格式不对（应为 8 位大写字母/数字）');
}

let secret;
try {
  secret = fs.readFileSync(SECRET_PATH, 'utf8').trim();
} catch {
  fail(`读不到内部密钥 ${SECRET_PATH}（仅服务器运行用户可读；若服务端尚未启动，请先启动服务）`);
}
if (!/^[0-9a-f]{64}$/i.test(secret)) {
  fail(`内部密钥文件内容不合法: ${SECRET_PATH}`);
}

// 端口：config.json 里可能是 tls.port（公网 443）或 port（局域网 8100），都要认
let port = 8100;
try {
  const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  port = Number(cfg.tls?.port) || Number(cfg.port) || 8100;
} catch {
  // 配置读不到时按默认端口尝试
}

const payload = JSON.stringify({ code });
const req = https.request(
  {
    hostname: '127.0.0.1',
    port,
    path: '/api/internal/ssh-approve',
    method: 'POST',
    agent: false,
    rejectUnauthorized: false, // 中心服务端用自签证书
    timeout: 10000,
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload),
      'X-Internal-Secret': secret,
    },
  },
  (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try {
        json = JSON.parse(body);
      } catch {
        // 非 JSON 响应按原文报错
      }
      if (res.statusCode === 200 && json?.ok) {
        console.log('✅ 已批准管理员登录，请回到浏览器查看');
        process.exit(0);
      }
      fail(`核销失败 (HTTP ${res.statusCode}): ${json?.msg || body.slice(0, 200)}`);
    });
  }
);
req.on('timeout', () => {
  req.destroy();
  fail('连接服务端超时（请确认 locallink-server.service 正在运行）');
});
req.on('error', (err) => {
  fail(`无法连接服务端: ${err.message}`);
});
req.write(payload);
req.end();
