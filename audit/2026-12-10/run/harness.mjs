#!/usr/bin/env node
/**
 * 审计测试基建（audit/2026-12-10）：
 *   起隔离的 in-process 服务端（lan / personal 双模式）+ N 台 agent-node 模拟设备。
 *   全部产物落 tmp/audit-<name>-<pid>/（已 gitignore），不触碰真实配置/证书。
 *
 * 用法（被 api.mjs / cli.mjs 导入）：
 *   const env = await startEnv({ name: 'lan', mode: 'lan', devices: 3, identityPort: 8137 });
 *   await env.req('GET', '/api/health');            // https 请求（rejectUnauthorized:false）
 *   env.owner / env.cliBearer                        // 便捷鉴权头
 *   await env.close();
 */
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServerApp } from '../../../server/src/server.js';
import { sha256Hex, hashMasterPassphrase } from '../../../server/src/auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '../../..');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function makeCert(certDir) {
  fs.mkdirSync(certDir, { recursive: true });
  const certPath = path.join(certDir, 'server.crt');
  const keyPath = path.join(certDir, 'server.key');
  const cnfPath = path.join(certDir, 'openssl.cnf');
  if (!fs.existsSync(certPath)) {
    fs.writeFileSync(cnfPath, `[req]\ndistinguished_name = req_dn\nx509_extensions = v3_req\nprompt = no\n\n[req_dn]\nCN = 127.0.0.1\n\n[v3_req]\nsubjectAltName = IP:127.0.0.1\n`, 'ascii');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-config', cnfPath], { stdio: 'pipe' });
  }
  const fp = execFileSync('openssl', ['x509', '-in', certPath, '-noout', '-fingerprint', '-sha256'], { encoding: 'utf8' }).replace(/^.*=/, '').replace(/:/g, '').trim().toLowerCase();
  return { certPath, keyPath, certFingerprint: fp };
}

/**
 * @param opts
 *  - name: 子目录名（tmp/audit-<name>-<pid>）
 *  - mode: 'lan' | 'personal'
 *  - devices: [{ label, online(默认true), identityPort }]
 *  - ownerTokenScopes / cliTokenScopes：apiTokens 两个角色的 scopes
 *  - masterPass: personal 模式主口令
 */
export async function startEnv(opts = {}) {
  const name = opts.name || 'env';
  const mode = opts.mode || 'lan';
  const masterPass = opts.masterPass || 'audit-master-pass';
  const tmpRoot = path.join(ROOT, 'tmp', `audit-${name}-${process.pid}`);
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  fs.mkdirSync(tmpRoot, { recursive: true });

  const { certPath, keyPath, certFingerprint } = makeCert(path.join(tmpRoot, 'certs'));
  const deviceSpecs = (opts.devices || [
    { label: 'AUDIT-LOCAL', identityPort: 18137 },
    { label: 'AUDIT-PEER' },
    { label: 'AUDIT-SLEEPY', online: false },
  ]).map((d, i) => ({ online: true, ...d, index: i }));

  const devTokens = deviceSpecs.map(() => crypto.randomBytes(32).toString('hex'));
  const ownerToken = crypto.randomBytes(32).toString('hex');
  const cliToken = crypto.randomBytes(32).toString('hex');

  const storage = (p) => ({
    stagingDir: path.join(p, 'staging'),
    logsDir: path.join(p, 'logs'),
    historyFile: path.join(p, 'transfers.jsonl'),
    messagesFile: path.join(p, 'messages.jsonl'),
    maxFileSizeBytes: 64 * 1024 * 1024,
    stagingRetentionHours: 24,
  });

  const cfg = {
    serverMode: mode,
    host: '127.0.0.1',
    port: 0,
    publicBaseUrl: 'https://127.0.0.1:0',
    tls: { certPath, keyPath },
    storage: storage(path.join(tmpRoot, 'server')),
    heartbeatSec: mode === 'personal' ? 4 : 2,
    rpcTimeoutMs: 15000,
    transferTokenTtlSec: 60,
    pair: { requestTtlSec: 300, qrTtlSec: 300, installTokenTtlSec: 1800 },
    auth: {
      ...(mode === 'personal'
        ? { guest: { enabled: true }, master: hashMasterPassphrase(masterPass), masterLogin: { limit: 5, lockMs: 800 } }
        : {}),
    },
    apiTokens: [
      { name: 'audit-owner', tokenSha256: sha256Hex(ownerToken), scopes: ['read', 'transfer', 'exec', 'admin'] },
      { name: 'audit-cli', tokenSha256: sha256Hex(cliToken), scopes: ['read', 'transfer', 'exec'] },
    ],
    devices: deviceSpecs.map((d, i) => ({
      deviceId: crypto.randomUUID(),
      label: d.label,
      tokenSha256: sha256Hex(devTokens[i]),
      platform: process.platform === 'win32' ? 'windows' : 'macos',
      deviceKind: 'desktop',
      // 有 identityPort 的设备视为「服务端本机组件」（生产 init-config 生成 builtin 记录），
      // 设备会话自动带 admin —— 与真部署「本机连服即管理员」一致。
      ...(d.identityPort ? { builtin: true } : {}),
    })),
  };
  const cfgPath = path.join(tmpRoot, 'server-config.json');
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

  const srv = createServerApp(cfgPath);
  await new Promise((r) => srv.httpsServer.listen(0, '127.0.0.1', r));
  const port = srv.httpsServer.address().port;
  const base = `https://127.0.0.1:${port}`;
  srv.config.publicBaseUrl = base;
  cfg.port = port;
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

  // ---- agent-node 设备（online:false 的不拉起，代表离线设备） ----
  const agentProcs = [];
  const onlineDevices = [];
  for (let i = 0; i < deviceSpecs.length; i++) {
    const spec = deviceSpecs[i];
    const inbox = path.join(tmpRoot, `agent-${i}-inbox`);
    fs.mkdirSync(inbox, { recursive: true });
    onlineDevices.push({ ...spec, deviceId: cfg.devices[i].deviceId, inbox });
    if (!spec.online) continue;
    const agentCfg = {
      serverWssUrl: `wss://127.0.0.1:${port}/agent`,
      deviceId: cfg.devices[i].deviceId,
      deviceToken: devTokens[i],
      pinnedCertSha256: [certFingerprint],
      inboxDir: inbox,
      allowedRoots: [inbox],
      logsDir: path.join(tmpRoot, `agent-${i}-logs`),
      maxConcurrentTransfers: 3,
      execEnabled: true,
      ...(spec.identityPort ? { identityPort: spec.identityPort } : {}),
    };
    const acfg = path.join(tmpRoot, `agent-${i}.json`);
    fs.writeFileSync(acfg, JSON.stringify(agentCfg, null, 2));
    const proc = spawn(process.execPath, [path.join(ROOT, 'agent-node/src/index.js'), '--config', acfg], { stdio: ['ignore', 'pipe', 'pipe'] });
    proc.stdout.on('data', () => {});
    proc.stderr.on('data', (b) => process.env.AUDIT_DEBUG && process.stderr.write(`[agent${i}] ${b}`));
    agentProcs.push(proc);
  }

  // ---- http(s) 请求助手 ----
  const req = (method, urlPath, { headers = {}, body = null, raw = null, timeoutMs = 20000, port: p = port } = {}) =>
    new Promise((resolve, reject) => {
      const payload = raw != null ? raw : body == null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
      const h = payload ? { 'Content-Length': payload.length, ...(body != null && typeof body !== 'string' ? { 'Content-Type': 'application/json' } : {}), ...headers } : headers;
      const r = https.request({ hostname: '127.0.0.1', port: p, path: urlPath, method, agent: false, rejectUnauthorized: false, headers: h, timeout: timeoutMs }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          let json = null;
          try { json = JSON.parse(buf.toString('utf8')); } catch {}
          resolve({ status: res.statusCode, headers: res.headers, body: buf, json, text: buf.toString('utf8') });
        });
      });
      r.on('timeout', () => r.destroy(new Error(`timeout ${method} ${urlPath}`)));
      r.on('error', reject);
      if (payload) r.write(payload);
      r.end();
    });

  // 等服务端就绪 + 在线设备上线
  for (let i = 0; i < 80; i++) {
    await sleep(250);
    const r = await req('GET', '/api/health').catch(() => null);
    if (r && r.status === 200) break;
  }
  const waitOnline = async (deviceId) => {
    for (let i = 0; i < 60; i++) {
      await sleep(500);
      const r = await req('GET', '/api/devices', { headers: { Authorization: `Bearer ${ownerToken}` } }).catch(() => null);
      const d = r?.json?.devices?.find?.((x) => x.deviceId === deviceId) || (Array.isArray(r?.json) ? r.json.find((x) => x.deviceId === deviceId) : null);
      if (d && d.online) return true;
    }
    return false;
  };
  for (const d of onlineDevices.filter((d) => d.online)) await waitOnline(d.deviceId);

  // ---- 会话助手 ----
  const cookieOf = (res) => (res.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ');
  /** owner 会话：personal=主口令登录；lan=ownerToken（admin scope 的 bearer 在 lan 即管理员） */
  let ownerCookie = null;
  if (mode === 'personal') {
    const r = await req('POST', '/api/auth/master-login', { body: { passphrase: masterPass } });
    ownerCookie = cookieOf(r);
  }
  /** 设备会话：用 identity 端口的 webLoginKey 走 device-login（模拟浏览器自动登录） */
  const deviceSession = async (deviceId, identityPort) => {
    const id = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: identityPort, path: '/identity' }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
      }).on('error', reject);
    });
    const r = await req('POST', '/api/auth/device-login', { body: { deviceId, key: id.webLoginKey } });
    return { cookie: cookieOf(r), status: r.status, json: r.json };
  };

  const close = async () => {
    for (const p of agentProcs) p.kill('SIGTERM');
    await new Promise((r) => srv.httpsServer.close(r));
    for (const p of agentProcs) { try { p.kill('SIGKILL'); } catch {} }
  };

  return {
    mode, base, port, tmpRoot, srv, req, close, sleep,
    certFingerprint,
    ownerToken, cliToken,
    ownerCookie,
    owner: { Authorization: `Bearer ${ownerToken}` },
    cliBearer: { Authorization: `Bearer ${cliToken}` },
    devices: onlineDevices,           // [{deviceId,label,online,identityPort,inbox,index}]
    _devTokens: Object.fromEntries(cfg.devices.map((d, i) => [d.deviceId, devTokens[i]])),
    deviceSession, cookieOf, waitOnline,
    cfgPath,
  };
}
