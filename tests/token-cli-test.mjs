/**
 * CLI/AI 凭证 CLI 侧验收（2026-12-09）
 *
 * 验的是最核心的一句：**agent 自己申请 → 人批 → agent 立刻就能用**，中间不需要人复制粘贴任何东西。
 *
 * 用法：node tests/token-cli-test.mjs
 */

import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createServerApp } from '../server/src/server.js';
import { sha256Hex } from '../server/src/auth.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const CLI = path.join(projectRoot, 'skills', 'locallink', 'scripts', 'll.mjs');
const root = path.resolve(projectRoot, 'tmp', 'token-cli');
fs.rmSync(root, { recursive: true, force: true });
fs.mkdirSync(root, { recursive: true });

let pass = 0;
let fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) {
    pass++;
    console.log('  [OK] ' + name);
  } else {
    fail++;
    console.log('  [FAIL] ' + name + (detail ? ' -- ' + detail : ''));
  }
};

// ---------- 服务端 ----------
const certPath = path.join(root, 'server.crt');
const keyPath = path.join(root, 'server.key');
const cnfPath = path.join(root, 'openssl.cnf');
fs.writeFileSync(cnfPath, '[req]\ndistinguished_name=d\nx509_extensions=v\nprompt=no\n[d]\nCN=127.0.0.1\n[v]\nsubjectAltName=IP:127.0.0.1\n');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-config', cnfPath], {
  stdio: 'pipe',
});

const devA = crypto.randomUUID();
const devB = crypto.randomUUID();
const tokA = crypto.randomBytes(32).toString('hex');
const tokB = crypto.randomBytes(32).toString('hex');
const cfgPath = path.join(root, 'server-config.json');
fs.writeFileSync(
  cfgPath,
  JSON.stringify({
    host: '127.0.0.1',
    port: 0,
    publicBaseUrl: 'https://127.0.0.1:0',
    tls: { certPath, keyPath },
    storage: {
      stagingDir: path.join(root, 'staging'),
      logsDir: path.join(root, 'logs'),
      historyFile: path.join(root, 'transfers.jsonl'),
      messagesFile: path.join(root, 'messages.jsonl'),
    },
    devices: [
      { deviceId: devA, label: 'AGENT-PC', tokenSha256: sha256Hex(tokA) },
      { deviceId: devB, label: 'TARGET-PC', tokenSha256: sha256Hex(tokB) },
    ],
  })
);
const srv = createServerApp(cfgPath);
await new Promise((r) => srv.httpsServer.listen(0, '127.0.0.1', r));
const port = srv.httpsServer.address().port;
const BASE = `https://127.0.0.1:${port}`;
srv.config.publicBaseUrl = BASE;

const certFp = execFileSync('openssl', ['x509', '-in', certPath, '-noout', '-fingerprint', '-sha256'], { encoding: 'utf8' })
  .replace(/^.*=/, '')
  .replace(/:/g, '')
  .trim()
  .toLowerCase();

// ---------- CLI 配置（路 B：设备令牌换会话，模拟没有 Agent 的机器） ----------
const cliCfg = path.join(root, 'cli-config.json');
const writeCliCfg = (extra = {}) =>
  fs.writeFileSync(
    cliCfg,
    JSON.stringify(
      {
        defaultProfile: 'test',
        profiles: {
          test: {
            label: '测试环境',
            baseUrl: BASE,
            certSha256: certFp,
            deviceId: devA,
            deviceToken: tokA,
            offlineCache: false,
            cacheDir: path.join(root, 'cache'),
            ...extra,
          },
        },
      },
      null,
      2
    )
  );
writeCliCfg();

const grantStore = path.join(root, 'grants.json');
const run = async (args, { config = cliCfg, env = {} } = {}) => {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args, '--config', config], {
      env: { ...process.env, LOCALLINK_GRANTS_FILE: grantStore, ...env },
      cwd: root,
      timeout: 60000,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code === undefined ? 1 : err.code, stdout: err.stdout || '', stderr: err.stderr || '' };
  }
};
const jsonOf = (s) => {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
};

// ---------- 主人会话（模拟人在网页上批准） ----------
const agent = new https.Agent({ rejectUnauthorized: false });
const adminCookie = `ll_session=${srv.auth.createAdminSession({}).token}`;
const httpsReq = (method, pathname, body) =>
  new Promise((resolve, reject) => {
    const payload = body == null ? null : JSON.stringify(body);
    const r = https.request(
      {
        method,
        hostname: '127.0.0.1',
        port,
        path: pathname,
        agent,
        headers: {
          Cookie: adminCookie,
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {}
          resolve({ status: res.statusCode, json });
        });
      }
    );
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });

try {
  console.log('\n[K1] agent 自己申请（不需要人做任何事），JSON 模式 exit 0 表示待审批（D-01）');
  let requestId = '';
  let code6 = '';
  {
    const r = await run(['token', 'request', '--scopes', 'read,transfer,exec', '--days', '3', '--reason', 'agent 要抓日志', '--no-wait', '--json']);
    const j = jsonOf(r.stdout);
    check('退出码 0（待批也算成功）', r.code === 0, `exit=${r.code} ${r.stderr.slice(0, 200)}`);
    check('status=pending 区分待批', j?.status === 'pending', JSON.stringify(j?.status));
    check('返回 requestId 与校验码', !!j?.requestId && /^\d{6}$/.test(j?.code6 || ''), JSON.stringify(j));
    requestId = j?.requestId || '';
    code6 = j?.code6 || '';
    check('pollSecret 落盘（可断点续等）', !!jsonOf(fs.readFileSync(grantStore, 'utf8'))?.tokenRequests?.[requestId]?.pollSecret);
    const pend = srv.tokenRequests.listPending();
    check('服务端确实收到申请', pend.length === 1 && pend[0].deviceId === devA, JSON.stringify(pend.length));
  }

  console.log('\n[K2] 人批准（网页/手机/CLI 任一），agent 用 token wait 收尾');
  {
    const dec = await httpsReq('POST', `/api/tokens/requests/${requestId}/decide`, { action: 'approve', days: 3 });
    check('主人批准成功', dec.status === 200 && dec.json?.status === 'approved', JSON.stringify(dec.json?.status));
    const w = await run(['token', 'wait', '--json']);
    const j = jsonOf(w.stdout);
    check('token wait 退出码 0（已获批）', w.code === 0, `exit=${w.code} ${w.stderr.slice(0, 300)}`);
    check('拿到凭证明文', (j?.tokenPlaintext || '').length === 64, `len=${(j?.tokenPlaintext || '').length}`);
    check('清单里写明已写入本机配置', j?.configUpdated === true, JSON.stringify(j?.configUpdated));
    const disk = jsonOf(fs.readFileSync(cliCfg, 'utf8'));
    check('凭证已写进 ~/.locallink/config.json（获批即可用）', disk?.profiles?.test?.token === j?.tokenPlaintext, 'flag not written');
    check('待审批申请出队（不会重复等）', !jsonOf(fs.readFileSync(grantStore, 'utf8'))?.tokenRequests?.[requestId]);
  }

  console.log('\n[K3] 只带这张凭证也能认出家门口（身份等价）');
  {
    // 换一份配置：去掉 deviceId/deviceToken，只留 token —— 证明凭证自己就代表那台设备
    const tokenOnlyCfg = path.join(root, 'cli-token-only.json');
    const disk = jsonOf(fs.readFileSync(cliCfg, 'utf8'));
    fs.writeFileSync(
      tokenOnlyCfg,
      JSON.stringify(
        {
          defaultProfile: 'test',
          profiles: {
            test: { ...disk.profiles.test, deviceId: '', deviceToken: '' },
          },
        },
        null,
        2
      )
    );
    const w = await run(['whoami', '--json'], { config: tokenOnlyCfg });
    const j = jsonOf(w.stdout);
    const me = j?.profiles?.[0] || {};
    check('whoami 报出绑定设备', me.deviceId === devA, JSON.stringify({ deviceId: me.deviceId }));
    // actor 仍写成 token:<name>（审计要能区分「人坐在机器前」与「agent 拿着凭证」），
    // 但 loginMode 已归为 device —— 身份等价靠的是 deviceId，不是标签
    check('loginMode 归为 device（不再当匿名 Token）', me.loginMode === 'device', String(me.loginMode));
    check('actor 带凭证名（可审计）', String(me.actor || '').startsWith('token:'), String(me.actor));
    check('scopes 不含 admin（凭证不是主人权）', !(me.scopes || []).includes('admin'), JSON.stringify(me.scopes));
  }

  console.log('\n[K4] token list 能看到自己的凭证与有效期');
  {
    const r = await run(['token', 'list', '--json']);
    const j = jsonOf(r.stdout);
    const self = j?.profiles?.[0]?.self || {};
    const mine = (self.tokens || [])[0];
    check('列表里有这张凭证', !!mine, JSON.stringify(self.tokens));
    check('状态 active + 有到期时间', mine?.status === 'active' && mine?.expiresAt > Date.now(), JSON.stringify(mine));
    check('没有待审批申请了', (self.requests || []).length === 0, JSON.stringify(self.requests));
  }

  console.log('\n[K5] 凭证过期 → CLI 自动降级为设备身份并提示重新申请（不硬崩）');
  {
    const disk = jsonOf(fs.readFileSync(cliCfg, 'utf8'));
    const name = (srv.auth.listTokensForDevice(devA)[0] || {}).name;
    // 改盘上文件让它过期（auth 按 mtime 重载配置）
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    raw.apiTokens.find((t) => t.name === name).expiresAt = Date.now() - 1000;
    fs.writeFileSync(cfgPath, JSON.stringify(raw, null, 2) + '\n', 'utf8');
    await new Promise((r) => setTimeout(r, 20));
    const r = await run(['devices', '--json'], { config: cliCfg });
    check('过期凭证不阻塞命令（仍然成功）', r.code === 0, `exit=${r.code} ${(r.stderr || '').slice(0, 200)}`);
    check('明确提示凭证过期并给出恢复命令', /token request/.test(r.stderr || ''), (r.stderr || '').slice(0, 200));
  }

  console.log('\n[K6] 吊销后同一份配置也不可用，但设备身份仍能救场');
  {
    const name = (srv.auth.listTokensForDevice(devA)[0] || {}).name;
    const del = await httpsReq('DELETE', `/api/tokens/${encodeURIComponent(name)}`);
    check('主人吊销 → 200', del.status === 200, String(del.status));
    writeCliCfg({ token: '' });
    const r = await run(['token', 'list', '--json']);
    check('吊销后 token list 仍可用（走设备身份）', r.code === 0, `exit=${r.code}`);
  }
} catch (err) {
  fail++;
  console.log('  [FAIL] 未捕获异常: ' + err.message);
  console.error(err);
} finally {
  try {
    srv.httpsServer.close();
  } catch {}
}

console.log(`\n=== 凭证 CLI 验收：${pass} 通过 / ${fail} 失败 ===`);
process.exit(fail ? 1 : 0);
