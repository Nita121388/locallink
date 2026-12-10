/**
 * CLI（agent 侧）验收 —— 设计文档 §12.2（C1–C7）
 *
 * 「agent 负责申请，人负责审批」这条链路，不打开任何网页就能验完：
 * 用一个临时服务端 + 一份临时 CLI 配置（profile 里直接带设备令牌，走「无 Agent 机器」那条路）。
 *
 * 用法：node tests/grants-cli-test.mjs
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
const root = path.resolve(projectRoot, 'tmp', 'grants-cli');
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

const devA = crypto.randomUUID(); // CLI 的身份
const devB = crypto.randomUUID(); // 目标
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
      { deviceId: devA, label: 'CI-RUNNER', tokenSha256: sha256Hex(tokA) },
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

// ---------- CLI 配置（路 B：直接带设备令牌，不依赖本机 Agent） ----------
const cliCfg = path.join(root, 'cli-config.json');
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
          offlineCache: true,
          cacheDir: path.join(root, 'cache'),
        },
      },
    },
    null,
    2
  )
);
const noIdentityCfg = path.join(root, 'cli-config-no-identity.json');
fs.writeFileSync(
  noIdentityCfg,
  JSON.stringify(
    {
      defaultProfile: 'test',
      profiles: { test: { label: '无身份环境', baseUrl: BASE, certSha256: certFp, cacheDir: path.join(root, 'cache2') } },
    },
    null,
    2
  )
);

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

// 管理员会话（模拟「人在网页上批准」）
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

const jsonOf = (s) => {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
};

try {
  console.log('\n[C4] 没有授权时，CLI 直接给出可复制的申请命令（自愈，不自动执行）');
  {
    const r = await run(['ls', 'TARGET-PC', '--json']);
    const j = jsonOf(r.stdout);
    check('无授权访问 → 非 0 退出', r.code !== 0, `exit=${r.code}`);
    check('JSON 里带 code=E_NO_GRANT', j?.code === 'E_NO_GRANT', JSON.stringify(j));
    const r2 = await run(['ls', 'TARGET-PC']);
    check('人读输出提示可以申请', /grant request/.test(r2.stderr) || /grant request/.test(r2.stdout), (r2.stderr || r2.stdout).slice(0, 200));
    check('只提示不自动执行（没有产生 pending 申请）', Object.keys(JSON.parse(fs.existsSync(grantStore) ? fs.readFileSync(grantStore, 'utf8') : '{"requests":{}}').requests || {}).length === 0);
  }

  console.log('\n[C1] grant request --no-wait：拿到 requestId + 校验码，退出码 0（D-01：待批不算失败）');
  let firstRequestId = '';
  {
    const r = await run(['grant', 'request', 'TARGET-PC', '--scopes', 'read', '--days', '1', '--reason', '跑回归脚本', '--no-wait', '--json']);
    const j = jsonOf(r.stdout);
    check('退出码 0（JSON 模式待批也算成功）', r.code === 0, `exit=${r.code} ${r.stderr.slice(0, 200)}`);
    check('status=pending 区分待批', j?.status === 'pending', JSON.stringify(j?.status));
    check('返回 requestIds 与 6 位校验码', Array.isArray(j?.requestIds) && j.requestIds.length === 1 && /^\d{6}$/.test(j?.code6 || ''), JSON.stringify(j));
    firstRequestId = j?.requestIds?.[0] || '';
    check('申请落盘到 grants.json（可断点续等）', !!jsonOf(fs.readFileSync(grantStore, 'utf8'))?.requests?.[firstRequestId]);
    const pending = srv.grants.listPending();
    check('服务端确实收到待审批申请', pending.length === 1 && pending[0].granteeDeviceId === devA, JSON.stringify(pending.length));
    check('申请理由被带上（审批人要有上下文）', pending[0]?.reason === '跑回归脚本', pending[0]?.reason);
  }

  console.log('\n[C6] 换一个进程 grant wait（无参数）也能续等');
  console.log('     （先由管理员在服务端批准）');
  {
    await httpsReq('POST', `/api/grants/${firstRequestId}/decide`, { action: 'approve', days: 1 });
    const r = await run(['grant', 'wait', '--json']);
    const j = jsonOf(r.stdout);
    check('grant wait 退出码 0（已获批）', r.code === 0, `exit=${r.code} ${r.stderr.slice(0, 200)}`);
    check('返回 grantId', !!j?.approved?.[0]?.grantId, JSON.stringify(j));
    check('已获批的申请从 grants.json 移除', !jsonOf(fs.readFileSync(grantStore, 'utf8')).requests[firstRequestId]);
  }

  console.log('\n[C2 / C5] 授权生效后原命令能跑通；grant list 能看到');
  {
    const r = await run(['grant', 'list', '--json']);
    const j = jsonOf(r.stdout);
    const self = j?.profiles?.[0]?.self || {};
    check('grant list 含 outgoing/incoming/pendingMine', Array.isArray(self.outgoing) && Array.isArray(self.incoming) && Array.isArray(self.pendingMine), JSON.stringify(Object.keys(self)));
    check('outgoing 里有 1 条有效授权', self.outgoing?.filter((g) => g.active).length === 1, JSON.stringify(self.outgoing?.length));
    check('强制模式可见（lan → auto）', self.enforce === 'auto', String(self.enforce));

    // 有 read 授权后，ls 不再被授权挡住（设备离线会报 E_OFFLINE，但不是 E_NO_GRANT）
    const ls = await run(['ls', 'TARGET-PC', '--json']);
    const lj = jsonOf(ls.stdout);
    check('授权后不再报 E_NO_GRANT', lj?.code !== 'E_NO_GRANT', JSON.stringify(lj?.code || ls.stderr.slice(0, 120)));
  }

  console.log('\n[C3] 被拒绝时退出码 3');
  {
    const r = await run(['grant', 'request', 'TARGET-PC', '--scopes', 'exec', '--days', '1', '--reason', '需要执行权限', '--no-wait', '--json']);
    const j = jsonOf(r.stdout);
    const reqId = j?.requestIds?.[0];
    check('第二条申请建立', r.code === 0 && !!reqId, `exit=${r.code}`);
    const deny = await httpsReq('POST', `/api/grants/${reqId}/decide`, { action: 'reject', note: '现在不方便' });
    check('管理员拒绝成功', deny.status === 200, String(deny.status));
    const w = await run(['grant', 'wait', reqId, '--json']);
    const wj = jsonOf(w.stdout);
    check('grant wait 被拒 → 退出码 3', w.code === 3, `exit=${w.code}`);
    check('输出带拒绝理由', wj?.rejected?.[0]?.note === '现在不方便', JSON.stringify(wj?.rejected));
  }

  console.log('\n[C7] 既没有 Agent 也没有设备令牌 → 给出两条明确的路');
  {
    const r = await run(['grant', 'request', 'TARGET-PC', '--scopes', 'read', '--reason', 'x', '--no-wait'], { config: noIdentityCfg });
    check('退出码非 0', r.code !== 0, `exit=${r.code}`);
    const text = `${r.stdout}\n${r.stderr}`;
    check('提示装本机组件（路 A）', /装本机组件/.test(text), text.slice(0, 300));
    check('提示让管理员签发无代理身份（路 B）', /agentless/.test(text), text.slice(0, 300));
  }

  console.log('\n[附加] whoami / doctor 能报授权状态');
  {
    const w = await run(['whoami', '--json']);
    const wj = jsonOf(w.stdout);
    check('whoami 报出设备身份与授权计数', wj?.profiles?.[0]?.deviceId === devA && !!wj.profiles[0].grants, JSON.stringify(wj?.profiles?.[0]?.grants));
    const d = await run(['doctor', '--json']);
    const dj = jsonOf(d.stdout);
    const chk = (dj?.profiles?.[0]?.checks || []).find((c) => c.name === '设备身份');
    check('doctor 有「设备身份」检查项', !!chk && chk.ok === true, JSON.stringify(chk));
  }

  console.log('\n[附加] 管理员用 CLI 走完审批闭环');
  {
    // 清掉上一段留下的拒绝冷却，模拟「过了一段时间」
    srv.config.grantPolicy.rejectCooldownSec = 0;
    const r = await run(['grant', 'request', 'TARGET-PC', '--scopes', 'exec', '--days', '2', '--reason', 'CLI 审批闭环', '--no-wait', '--json']);
    const reqId = jsonOf(r.stdout)?.requestIds?.[0];
    // 管理员的 API Token（CLI 用 Bearer 身份审批）
    const opToken = crypto.randomBytes(32).toString('hex');
    srv.config.apiTokens.push({ name: 'cli-admin', tokenSha256: sha256Hex(opToken), scopes: ['read', 'transfer', 'exec', 'admin'] });
    const adminCfg = path.join(root, 'cli-config-admin.json');
    fs.writeFileSync(
      adminCfg,
      JSON.stringify({ defaultProfile: 'test', profiles: { test: { label: '管理员', baseUrl: BASE, certSha256: certFp, token: opToken, cacheDir: path.join(root, 'cache3') } } }, null, 2)
    );
    const pend = await run(['grant', 'pending', '--json'], { config: adminCfg });
    check('grant pending 列出待审批', Array.isArray(jsonOf(pend.stdout)?.profiles?.[0]?.requests), JSON.stringify(jsonOf(pend.stdout)?.profiles?.[0]?.requests?.length));
    const appr = await run(['grant', 'approve', reqId, '--days', '2', '--json'], { config: adminCfg });
    check('grant approve 成功', appr.code === 0 && !!jsonOf(appr.stdout)?.grantId, `${appr.code} ${(appr.stdout || appr.stderr).slice(0, 200)}`);
    const g = (srv.config.grants || []).find((x) => x.grantId === jsonOf(appr.stdout)?.grantId);
    check('批准的授权带上 2 天有效期', g && g.expiresAt - g.issuedAt >= 2 * 86400000 - 60000, String(g?.expiresAt));
    const rv = await run(['grant', 'revoke', g.grantId, '--json'], { config: adminCfg });
    check('grant revoke 成功', rv.code === 0, `${rv.code} ${(rv.stdout || rv.stderr).slice(0, 300)}`);
    check('吊销后授权失效', !!srv.config.grants.find((x) => x.grantId === g.grantId)?.revokedAt);
  }
} finally {
  try {
    agent.destroy();
  } catch {}
  try {
    srv.shutdown();
  } catch {}
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
