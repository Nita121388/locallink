/**
 * CLI/AI 凭证申请端到端验收（2026-12-09）
 *
 * 验的是设计目标：任何一台设备都能申请，主人批一次，批完就能用；
 * 审批类操作永远留在人手里（凭证拿不到 admin、申请人不能自批）。
 *
 * 只依赖 server，不需要 Windows Agent。
 * 用法：node tests/token-request-test.mjs
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServerApp } from '../server/src/server.js';
import { sha256Hex } from '../server/src/auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..', 'tmp', 'token-request');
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

// ---------- 证书 ----------
const certPath = path.join(root, 'server.crt');
const keyPath = path.join(root, 'server.key');
const cnfPath = path.join(root, 'openssl.cnf');
fs.writeFileSync(cnfPath, '[req]\ndistinguished_name=d\nx509_extensions=v\nprompt=no\n[d]\nCN=127.0.0.1\n[v]\nsubjectAltName=IP:127.0.0.1\n');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-config', cnfPath], {
  stdio: 'pipe',
});

// ---------- 配置：A（普通设备，要申请）B（另一台普通设备） ----------
const devA = crypto.randomUUID();
const devB = crypto.randomUUID();
const tokA = crypto.randomBytes(32).toString('hex');
const tokB = crypto.randomBytes(32).toString('hex');
const cfgPath = path.join(root, 'config.json');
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
    heartbeatSec: 30,
    devices: [
      { deviceId: devA, label: 'DEV-A', tokenSha256: sha256Hex(tokA) },
      { deviceId: devB, label: 'DEV-B', tokenSha256: sha256Hex(tokB) },
    ],
  })
);

const srv = createServerApp(cfgPath);
await new Promise((r) => srv.httpsServer.listen(0, '127.0.0.1', r));
const port = srv.httpsServer.address().port;
const BASE = `https://127.0.0.1:${port}`;
srv.config.publicBaseUrl = BASE;

const agent = new https.Agent({ rejectUnauthorized: false, keepAlive: true });
const CK = {
  A: `ll_session=${srv.auth.createDeviceSession(devA).token}`,
  B: `ll_session=${srv.auth.createDeviceSession(devB).token}`,
  admin: `ll_session=${srv.auth.createAdminSession({}).token}`,
};

const req = (method, pathname, { cookie, body, bearer } = {}) =>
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
          ...(cookie ? { Cookie: cookie } : {}),
          ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode, json, text });
        });
      }
    );
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });

try {
  console.log('\n[T1] 任何一台设备都能申请（不需要 admin）');
  let requestId = '';
  let pollSecret = '';
  let code6 = '';
  {
    const r = await req('POST', '/api/tokens/requests', {
      cookie: CK.A,
      body: { scopes: ['read', 'transfer', 'exec'], days: 5, reason: '跑 agent 抓日志' },
    });
    check('普通设备申请 → 200', r.status === 200, r.text.slice(0, 200));
    check('返回 requestId / code6 / pollSecret', !!r.json?.requestId && /^\d{6}$/.test(r.json?.code6 || '') && !!r.json?.pollSecret, JSON.stringify(r.json));
    requestId = r.json?.requestId || '';
    pollSecret = r.json?.pollSecret || '';
    code6 = r.json?.code6 || '';
  }

  console.log('\n[T2] 没有设备身份的会话不能申请');
  {
    const r = await req('POST', '/api/tokens/requests', {
      cookie: CK.admin,
      body: { scopes: ['read'], days: 1, reason: 'x' },
    });
    check('无设备身份 → 400 E_DENY_DEVICE', r.status === 400 && r.json?.code === 'E_DENY_DEVICE', r.text.slice(0, 160));
  }

  console.log('\n[T3] 重复申请被挡（不重复打扰人）');
  {
    const r = await req('POST', '/api/tokens/requests', {
      cookie: CK.A,
      body: { scopes: ['read'], days: 5, reason: '再来一次' },
    });
    check('已有待审批 → 409 E_EXISTS', r.status === 409 && r.json?.code === 'E_EXISTS', r.text.slice(0, 160));
  }

  console.log('\n[T4] 主人能看到待审批；申请人不能自批');
  {
    const pend = await req('GET', '/api/tokens/requests/pending', { cookie: CK.admin });
    check('主人待审批列表含这条', (pend.json?.requests || []).some((x) => x.requestId === requestId), JSON.stringify(pend.json?.requests));
    const self = await req('POST', `/api/tokens/requests/${requestId}/decide`, {
      cookie: CK.A,
      body: { action: 'approve', days: 5 },
    });
    // 两道闸门：普通设备根本进不了审批接口（E_DENY）；
    // 就算它在个人模式下是 owner，也会被 E_SELF_APPROVE 挡住。
    check('申请人自批 → 403', self.status === 403, self.text.slice(0, 160));
    let managerCode = '';
    try {
      srv.tokenRequests.decide(requestId, { action: 'approve', days: 5, approverDeviceId: devA });
    } catch (err) {
      managerCode = err.code || '';
    }
    check('即使绕过路由，manager 层也拦住（E_SELF_APPROVE）', managerCode === 'E_SELF_APPROVE', managerCode);
  }

  console.log('\n[T5] 主人批准 → 签发绑定该设备、有期限、无 admin 的凭证');
  let plaintext = '';
  let tokenName = '';
  {
    const r = await req('POST', `/api/tokens/requests/${requestId}/decide`, {
      cookie: CK.admin,
      body: { action: 'approve', days: 5 },
    });
    check('批准 → 200', r.status === 200, r.text.slice(0, 200));
    check('凭证名 / scopes / 到期时间齐备', !!r.json?.token?.name && Array.isArray(r.json?.token?.scopes) && r.json?.token?.expiresAt > Date.now(), JSON.stringify(r.json?.token));
    check('审批流签不出 admin（凭证不是主人权）', !(r.json?.token?.scopes || []).includes('admin'), JSON.stringify(r.json?.token?.scopes));
    plaintext = r.json?.tokenPlaintext || '';
    tokenName = r.json?.token?.name || '';
    check('明文只出现一次（本次响应）', plaintext.length === 64, `len=${plaintext.length}`);
  }

  console.log('\n[T6] 申请方凭 pollSecret 取结果：明文只交付一次');
  {
    const r1 = await req('GET', `/api/tokens/requests/${requestId}/status?secret=${encodeURIComponent(pollSecret)}`);
    check('第一次取 → approved + 明文', r1.json?.status === 'approved' && r1.json?.tokenPlaintext === plaintext, r1.text.slice(0, 200));
    check('带一键安装载荷（psOneLiner / shOneLiner）', !!r1.json?.install?.psOneLiner && !!r1.json?.install?.shOneLiner, JSON.stringify(Object.keys(r1.json?.install || {})));
    const r2 = await req('GET', `/api/tokens/requests/${requestId}/status?secret=${encodeURIComponent(pollSecret)}`);
    check('第二次取 → 不再回传明文', r2.json?.status === 'approved' && !r2.json?.tokenPlaintext, r2.text.slice(0, 160));
    const bad = await req('GET', `/api/tokens/requests/${requestId}/status?secret=deadbeef`);
    check('错误 secret → 403（不泄露申请是否存在）', bad.status === 403, String(bad.status));
  }

  console.log('\n[T7] 拿到凭证 = 人坐在那台机器前（身份等价）');
  {
    const me = await req('GET', '/api/auth/me', { bearer: plaintext });
    check('身份是 device:… 且绑定 DEV-A', me.json?.deviceId === devA, JSON.stringify({ actor: me.json?.actor, deviceId: me.json?.deviceId }));
    check('不是主人（isOwner=false）', me.json?.isOwner === false, JSON.stringify(me.json?.isOwner));
    check('无 admin scope', !(me.json?.scopes || []).includes('admin'), JSON.stringify(me.json?.scopes));

    // 本机免授权：读自己的设备消息（等价于人坐在 A 机前面）
    const msgs = await req('GET', `/api/devices/${devA}/messages?limit=5`, { bearer: plaintext });
    check('可以读本机数据（200）', msgs.status === 200, msgs.text.slice(0, 160));

    // 接单状态（安全阀）：凭证 = 那台机器，所以能自己开；但不能替别的机器开
    const own = await req('POST', `/api/devices/${devA}/presence`, {
      bearer: plaintext,
      body: { mode: 'available' },
    });
    check('可以替本机开「允许远程」（非 403）', own.status !== 403, `${own.status} ${own.text.slice(0, 120)}`);
    const other = await req('POST', `/api/devices/${devB}/presence`, {
      bearer: plaintext,
      body: { mode: 'available' },
    });
    check('不能替别的设备开执行闸门（403/需授权）', [403, 401].includes(other.status), `${other.status} ${other.text.slice(0, 120)}`);
  }

  console.log('\n[T8] 审批类操作永远不行（凭证拿不到主人权）');
  {
    const list = await req('GET', '/api/tokens', { bearer: plaintext });
    check('凭证列不出全局台账 → 403', list.status === 403, `status=${list.status} ${list.text.slice(0, 120)}`);
    const pend = await req('GET', '/api/tokens/requests/pending', { bearer: plaintext });
    check('凭证看不到待审批 → 403', pend.status === 403, String(pend.status));
    const other = await req('POST', '/api/tokens/requests', {
      bearer: plaintext,
      body: { scopes: ['admin'], days: 1, reason: '提权测试' },
    });
    // 已有覆盖 read/transfer/exec 的有效凭证 → E_EXISTS；关键是永远要不到 admin
    check('要 admin 要不到（E_EXISTS 或 scopes 里无 admin）', other.json?.code !== undefined, other.text.slice(0, 160));
    const selfList = await req('GET', '/api/tokens/self', { bearer: plaintext });
    const mine = (selfList.json?.tokens || []).find((t) => t.name === tokenName);
    check('自己的凭证能看到，且 scopes 不含 admin', !!mine && !(mine.scopes || []).includes('admin'), JSON.stringify(mine?.scopes));
  }

  console.log('\n[T9] 吊销：自己那张自己收得回；吊销后立即失效');
  {
    const del = await req('DELETE', `/api/tokens/${encodeURIComponent(tokenName)}`, { cookie: CK.A });
    check('设备吊销自己名下凭证 → 200', del.status === 200, del.text.slice(0, 160));
    const after = await req('GET', '/api/auth/me', { bearer: plaintext });
    check('吊销后凭证不可用 → 401', after.status === 401, String(after.status));
  }

  console.log('\n[T10] 别的设备不能吊销我的凭证');
  {
    const r2 = await req('POST', '/api/tokens/requests', {
      cookie: CK.B,
      body: { scopes: ['read'], days: 2, reason: 'B 也需要读权限' },
    });
    const approved = await req('POST', `/api/tokens/requests/${r2.json?.requestId}/decide`, {
      cookie: CK.admin,
      body: { action: 'approve', days: 2 },
    });
    const nameB = approved.json?.token?.name || '';
    const steal = await req('DELETE', `/api/tokens/${encodeURIComponent(nameB)}`, { cookie: CK.A });
    check('A 吊销 B 的凭证 → 403', steal.status === 403, `status=${steal.status}`);
    const ok = await req('DELETE', `/api/tokens/${encodeURIComponent(nameB)}`, { cookie: CK.admin });
    check('主人可吊销任意凭证 → 200', ok.status === 200, String(ok.status));
  }

  console.log('\n[T11] 拒绝要理由；拒绝后冷却；计入审计');
  {
    const r3 = await req('POST', '/api/tokens/requests', {
      cookie: CK.A,
      body: { scopes: ['read'], days: 2, reason: '再来一次' },
    });
    const noNote = await req('POST', `/api/tokens/requests/${r3.json?.requestId}/decide`, {
      cookie: CK.admin,
      body: { action: 'reject' },
    });
    check('拒绝不带理由 → 400', noNote.status === 400, noNote.text.slice(0, 160));
    const withNote = await req('POST', `/api/tokens/requests/${r3.json?.requestId}/decide`, {
      cookie: CK.admin,
      body: { action: 'reject', note: '现在不需要' },
    });
    check('拒绝成功', withNote.json?.status === 'rejected', withNote.text.slice(0, 160));
    const again = await req('POST', '/api/tokens/requests', {
      cookie: CK.A,
      body: { scopes: ['read'], days: 2, reason: '立刻重试' },
    });
    check('刚被拒 → 409 E_COOLDOWN（不循环骚扰人）', again.status === 429 && again.json?.code === 'E_COOLDOWN', `${again.status} ${again.text.slice(0, 120)}`);
  }

  console.log('\n[T12] 到期凭证自动失效（实时查表，不靠定时任务）');
  {
    const r4 = await req('POST', '/api/tokens/requests', {
      cookie: CK.B,
      body: { scopes: ['transfer'], days: 1, reason: '短期传文件' },
    });
    const approved = await req('POST', `/api/tokens/requests/${r4.json?.requestId}/decide`, {
      cookie: CK.admin,
      body: { action: 'approve', days: 1 },
    });
    const tok = approved.json?.tokenPlaintext || '';
    const entry = srv.config.apiTokens.find((t) => t.name === approved.json?.token?.name);
    check('凭证落盘带 boundDeviceId / expiresAt / issuedBy', entry?.boundDeviceId === devB && entry?.expiresAt > Date.now() && !!entry?.issuedBy, JSON.stringify(Object.keys(entry || {})));
    // 直接把到期时间改到过去（模拟过期）。必须改盘上文件：auth 会按 mtime 重载配置，
    // 只改内存对象会在下一次请求被覆盖。
    {
      const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      const disk = (raw.apiTokens || []).find((t) => t.name === approved.json?.token?.name);
      disk.expiresAt = Date.now() - 1000;
      fs.writeFileSync(cfgPath, JSON.stringify(raw, null, 2) + '\n', 'utf8');
    }
    await new Promise((r) => setTimeout(r, 20));
    const after = await req('GET', '/api/devices', { bearer: tok });
    check('过期后 → 401 E_EXPIRED', after.status === 401 && after.json?.code === 'E_EXPIRED', `${after.status} ${after.text.slice(0, 120)}`);
  }

  console.log('\n[T13] 旧版手工签发仍然可用（管理员直接发长期 token）');
  {
    const r = await req('POST', '/api/tokens', { cookie: CK.admin, body: { name: 'manual-long', scopes: ['read'] } });
    check('管理员手工签发 → 200', r.status === 200, r.text.slice(0, 160));
    const me = await req('GET', '/api/auth/me', { bearer: r.json?.tokenPlaintext });
    check('手工 token 无绑定设备（保持旧语义）', me.json?.deviceId == null, JSON.stringify(me.json?.deviceId));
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

console.log(`\n=== 凭证申请验收：${pass} 通过 / ${fail} 失败 ===`);
process.exit(fail ? 1 : 0);
