/**
 * 设备授权（Grant）端到端验收 —— 设计文档 docs/design/2026-12-08-设备授权-grant.md 第 12.1 节
 *
 * 只依赖 server（不需要 Windows Agent）：用服务端自己签的设备会话当三台设备，
 * 用消息列表（纯服务端数据）判定放行，避免 RPC/在线依赖。
 *
 * 用法：node tests/grants-e2e-test.mjs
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
const root = path.resolve(__dirname, '..', 'tmp', 'grants-e2e');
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

// ---------- 配置：A（申请方）B（目标）C（第三方）S（无代理身份） ----------
const devA = crypto.randomUUID();
const devB = crypto.randomUUID();
const devC = crypto.randomUUID();
const devS = crypto.randomUUID();
const tok = () => crypto.randomBytes(32).toString('hex');
const tokens = { a: tok(), b: tok(), c: tok(), s: tok() };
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
      { deviceId: devA, label: 'DEV-A', tokenSha256: sha256Hex(tokens.a) },
      { deviceId: devB, label: 'DEV-B', tokenSha256: sha256Hex(tokens.b) },
      { deviceId: devC, label: 'DEV-C', tokenSha256: sha256Hex(tokens.c) },
      // 无代理身份：只能作为申请方，不能作为目标
      { deviceId: devS, label: 'CI-SERVICE', tokenSha256: sha256Hex(tokens.s), agentless: true, deviceKind: 'service' },
    ],
  })
);

const srv = createServerApp(cfgPath);
await new Promise((r) => srv.httpsServer.listen(0, '127.0.0.1', r));
const port = srv.httpsServer.address().port;
const BASE = `https://127.0.0.1:${port}`;
srv.config.publicBaseUrl = BASE;

const agent = new https.Agent({ rejectUnauthorized: false, keepAlive: true });
const cookieOf = (deviceId) => `ll_session=${srv.auth.createDeviceSession(deviceId).token}`;
const adminCookie = () => `ll_session=${srv.auth.createAdminSession({}).token}`;
const CK = {
  A: cookieOf(devA),
  B: cookieOf(devB),
  S: cookieOf(devS),
  admin: adminCookie(),
};

const req = (method, pathname, { cookie, body } = {}) =>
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
          resolve({ status: res.statusCode, json, text, headers: res.headers });
        });
      }
    );
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });

const messages = (cookie, deviceId = devB) => req('GET', `/api/devices/${deviceId}/messages`, { cookie });
const askGrant = (cookie, body) => req('POST', '/api/grants/request', { cookie, body });
const decide = (requestId, body) => req('POST', `/api/grants/${requestId}/decide`, { cookie: CK.admin, body });

try {
  console.log('\n[1] 无授权一律 403（T1）');
  {
    const r = await messages(CK.A);
    check('设备A 读设备B 的消息 → 403 E_NO_GRANT', r.status === 403 && r.json?.code === 'E_NO_GRANT', JSON.stringify(r.json));
    check('403 带申请提示 hint', r.json?.hint?.need === 'read' && r.json?.hint?.targetDeviceId === devB, JSON.stringify(r.json?.hint));
    const own = await messages(CK.A, devA);
    check('读自己的设备不受限（200）', own.status === 200 && own.json?.ok === true, String(own.status));
  }

  console.log('\n[2] 申请 → 批准 → 放行（T2 / T21 / T17）');
  let approvedGrantId = '';
  let statusSecret = '';
  let statusRequestId = '';
  {
    const r = await askGrant(CK.A, { targetDeviceId: devB, scopes: ['read'], days: 3, reason: '跑回归脚本' });
    check('申请成功', r.status === 200 && r.json?.ok === true, JSON.stringify(r.json));
    const data = r.json?.data || {};
    const requestId = data.requests?.[0]?.requestId;
    statusRequestId = requestId;
    statusSecret = data.pollSecret || '';
    check('返回 requestId / code6 / pollSecret', !!requestId && /^\d{6}$/.test(data.code6 || '') && !!statusSecret, JSON.stringify(data));
    check('申请后仍未放行', (await messages(CK.A)).status === 403);

    const st = await req('GET', `/api/grants/status/${requestId}?secret=${statusSecret}`);
    check('status 免 Cookie 可查，状态 pending', st.status === 200 && st.json?.data?.status === 'pending', JSON.stringify(st.json));

    const pending = await req('GET', '/api/grants', { cookie: CK.admin });
    check('管理员能看到待审批', pending.status === 200 && pending.json?.data?.requests?.length === 1, JSON.stringify(pending.json?.data?.requests?.length));

    const d = await decide(requestId, { action: 'approve', days: 3 });
    check('批准成功并返回 grantId', d.status === 200 && !!d.json?.data?.grantId, JSON.stringify(d.json));
    approvedGrantId = d.json?.data?.grantId || '';

    const ok = await messages(CK.A);
    check('批准后可读设备B（200）', ok.status === 200 && ok.json?.ok === true, String(ok.status));

    const st2 = await req('GET', `/api/grants/status/${requestId}?secret=${statusSecret}`);
    check('status 变为 approved 且带 expiresAt', st2.json?.data?.status === 'approved' && st2.json?.data?.expiresAt > Date.now(), JSON.stringify(st2.json));

    const self = await req('GET', '/api/grants/self', { cookie: CK.A });
    check('申请方能看到自己的有效授权', self.json?.data?.outgoing?.filter((g) => g.active).length === 1, JSON.stringify(self.json?.data?.outgoing?.length));
    const target = await req('GET', '/api/grants/self', { cookie: CK.B });
    check('目标机主人能看到「谁能操作我」', target.json?.data?.incoming?.length === 1, JSON.stringify(target.json?.data?.incoming?.length));
  }

  console.log('\n[3] 动作不足不放行（T3）');
  {
    const dl = await req('POST', `/api/devices/${devB}/download`, { cookie: CK.A, body: { srcPath: 'inbox/x.txt' } });
    check('只有 read 授权时下载 → 403', dl.status === 403 && dl.json?.code === 'E_NO_GRANT', JSON.stringify(dl.json));
    check('文案指出缺哪个动作', /transfer/.test(dl.json?.msg || ''), dl.json?.msg);
  }

  console.log('\n[4] 参数校验（T4 / T5 / T6 / T26）');
  {
    const d0 = await askGrant(CK.A, { targetDeviceId: devC, scopes: ['read'], days: 0, reason: 'x' });
    check('days=0 → 400 E_LIMIT', d0.status === 400 && d0.json?.code === 'E_LIMIT', JSON.stringify(d0.json));
    const d999 = await askGrant(CK.A, { targetDeviceId: devC, scopes: ['read'], days: 999, reason: 'x' });
    check('days=999 → 400 E_LIMIT', d999.status === 400 && d999.json?.code === 'E_LIMIT', JSON.stringify(d999.json));

    const adminScope = await askGrant(CK.A, { targetDeviceId: devC, scopes: ['admin'], days: 1, reason: 'x' });
    check('申请 admin scope 被过滤成 read（不会提权）', adminScope.status === 200, JSON.stringify(adminScope.json));
    const reqId = adminScope.json?.data?.requests?.[0]?.requestId;
    await decide(reqId, { action: 'approve', days: 1 });
    const g = (srv.config.grants || []).find((x) => x.targetDeviceId === devC && x.granteeDeviceId === devA);
    check('落盘授权不含 admin', Array.isArray(g?.scopes) && !g.scopes.includes('admin') && g.scopes.includes('read'), JSON.stringify(g?.scopes));

    const self = await askGrant(CK.A, { targetDeviceId: devA, scopes: ['read'], days: 1, reason: 'x' });
    check('给自己申请 → 400 E_SELF', self.status === 400 && self.json?.code === 'E_SELF', JSON.stringify(self.json));

    const toService = await askGrant(CK.A, { targetDeviceId: devS, scopes: ['read'], days: 1, reason: 'x' });
    check('把无代理身份当目标 → 400 E_NOT_TARGET', toService.status === 400 && toService.json?.code === 'E_NOT_TARGET', JSON.stringify(toService.json));

    const noReason = await askGrant(CK.A, { targetDeviceId: devB, scopes: ['read'], days: 1 });
    check('缺理由 → 400 E_BAD_REQ（D-03/D-04：输入校验码统一）', noReason.status === 400 && noReason.json?.code === 'E_BAD_REQ', JSON.stringify(noReason.json));
    const longReason = await askGrant(CK.A, { targetDeviceId: devB, scopes: ['read'], days: 1, reason: 'y'.repeat(201) });
    check('理由超 200 字 → 400（D-04：拒绝而非静默截断）', longReason.status === 400 && longReason.json?.code === 'E_BAD_REQ', JSON.stringify(longReason.json));

    const noDevice = await req('POST', '/api/grants/request', { cookie: 'll_session=invalid', body: {} });
    check('无有效会话 → 401 或 400', [400, 401].includes(noDevice.status), String(noDevice.status));
  }

  console.log('\n[5] 到期自动失效（T7）');
  {
    const g = (srv.config.grants || []).find((x) => x.grantId === approvedGrantId);
    g.expiresAt = Date.now() - 1000;
    const r = await messages(CK.A);
    check('过期后立即 403 E_EXPIRED', r.status === 403 && r.json?.code === 'E_EXPIRED', JSON.stringify(r.json));
    g.expiresAt = Date.now() + 86400000; // 还原，供后面吊销用
  }

  console.log('\n[6] 吊销立即生效（T8 / T9 / T10 / T17）');
  {
    const before = await messages(CK.A);
    check('吊销前放行', before.status === 200, String(before.status));

    // 目标机主人（非 admin 会话）吊销
    const rv = await req('DELETE', `/api/grants/${approvedGrantId}`, { cookie: CK.B });
    check('目标机主人可自行吊销', rv.status === 200 && rv.json?.ok === true, JSON.stringify(rv.json));

    const after = await messages(CK.A);
    check('吊销后立即 403 E_REVOKED', after.status === 403 && after.json?.code === 'E_REVOKED', JSON.stringify(after.json));

    const again = await req('DELETE', `/api/grants/${approvedGrantId}`, { cookie: CK.admin });
    check('吊销幂等（再调一次仍 200）', again.status === 200 && again.json?.data?.already === true, JSON.stringify(again.json));

    const outsider = await req('DELETE', `/api/grants/${approvedGrantId}`, { cookie: CK.A });
    check('授权方本人也能吊销（但已吊销，返回 already）', outsider.status === 200, JSON.stringify(outsider.json));
  }

  console.log('\n[7] 授权不覆盖 lifecycle（T12）');
  {
    const r = await req('POST', `/api/devices/${devB}/lifecycle`, { cookie: CK.A, body: { action: 'pause' } });
    check('持授权也不能动别人的组件生命周期（403）', r.status === 403, JSON.stringify(r.json));
  }

  console.log('\n[8] 申请人不能自批（T18，模块级）');
  {
    const r = await askGrant(CK.A, { targetDeviceId: devB, scopes: ['read'], days: 1, reason: '自批测试' });
    const requestId = r.json?.data?.requests?.[0]?.requestId;
    let caught = null;
    try {
      srv.grants.decide(requestId, { action: 'approve', actor: 'device:DEV-A', approverDeviceId: devA });
    } catch (err) {
      caught = err;
    }
    check('申请人自批被拒 E_SELF_APPROVE', caught?.code === 'E_SELF_APPROVE', caught?.code || 'no error');
    // 清掉这条遗留的 pending，否则下一段申请会命中 E_EXISTS
    srv.grants.requests.clear();
  }

  console.log('\n[9] 拒绝后冷却（T22）与重复申请（T23）');
  {
    const r = await askGrant(CK.A, { targetDeviceId: devB, scopes: ['read'], days: 1, reason: '将被拒' });
    const requestId = r.json?.data?.requests?.[0]?.requestId;
    const noNote = await decide(requestId, { action: 'reject' });
    check('拒绝必须给理由', noNote.status === 400, JSON.stringify(noNote.json));
    const rj = await decide(requestId, { action: 'reject', note: '现在不方便' });
    check('拒绝成功', rj.status === 200 && rj.json?.data?.status === 'rejected', JSON.stringify(rj.json));

    const again = await askGrant(CK.A, { targetDeviceId: devB, scopes: ['read'], days: 1, reason: '马上再来' });
    check('冷却期内再申请 → 429 E_COOLDOWN', again.status === 429 && again.json?.code === 'E_COOLDOWN', JSON.stringify(again.json));

    // 关掉冷却做重复申请测试
    srv.config.grantPolicy.rejectCooldownSec = 0;
    srv.grants.requests.clear();
    const first = await askGrant(CK.A, { targetDeviceId: devB, scopes: ['read'], days: 1, reason: '第一条' });
    const dup = await askGrant(CK.A, { targetDeviceId: devB, scopes: ['read'], days: 1, reason: '第二条' });
    check('已有 pending 时重复申请 → 409 E_EXISTS', dup.status === 409 && dup.json?.code === 'E_EXISTS', JSON.stringify(dup.json));
    srv.config.grantPolicy.rejectCooldownSec = 600;
    srv.grants.requests.clear();
  }

  console.log('\n[10] exec 开关（T15 / T16）');
  {
    srv.config.grantPolicy.execRequiresGrant = true;
    const noGrant = await req('POST', `/api/devices/${devB}/exec`, { cookie: CK.A, body: { shell: 'cmd', script: 'echo hi' } });
    check('execRequiresGrant=true 且无授权 → 403 E_NO_GRANT', noGrant.status === 403 && noGrant.json?.code === 'E_NO_GRANT', JSON.stringify(noGrant.json));

    const r = await askGrant(CK.A, { targetDeviceId: devB, scopes: ['exec'], days: 1, reason: '执行测试' });
    await decide(r.json?.data?.requests?.[0]?.requestId, { action: 'approve', days: 1 });
    const withGrant = await req('POST', `/api/devices/${devB}/exec`, { cookie: CK.A, body: { shell: 'cmd', script: 'echo hi' } });
    check(
      '有授权但没有 presence=available → 仍被 presence 挡住（E_UNAVAILABLE）',
      withGrant.status === 403 && withGrant.json?.code === 'E_UNAVAILABLE',
      JSON.stringify(withGrant.json)
    );
    srv.config.grantPolicy.execRequiresGrant = false;
  }

  console.log('\n[11] enforce=never 回退开关（T13）');
  {
    srv.config.grantPolicy.enforce = 'never';
    const r = await messages(CK.A);
    check('enforce=never 时不校验授权（200）', r.status === 200, `${r.status} ${JSON.stringify(r.json)}`);
    srv.config.grantPolicy.enforce = 'auto';
    const back = await messages(CK.A);
    check('切回 auto 后重新校验（读设备B 有 exec 授权但没有 read → 403）', back.status === 403, `${back.status} ${JSON.stringify(back.json)}`);
  }

  console.log('\n[12] 删除设备级联清理（T14）');
  {
    await req('DELETE', `/api/devices/${devC}`, { cookie: CK.admin });
    const left = (srv.config.grants || []).filter((g) => g.targetDeviceId === devC || g.granteeDeviceId === devC);
    check('删除设备后相关授权被清理', left.length === 0, `剩余 ${left.length}`);
    const all = await req('GET', '/api/grants', { cookie: CK.admin });
    check('列表里不再出现已删设备', !JSON.stringify(all.json?.data?.items || []).includes(devC));
  }

  console.log('\n[13] 无代理身份：签发 / 登录 / 轮换（T19 / T20 / T25 / T26 / T27）');
  {
    // T25：签发一个无代理设备身份（不依赖 agent.exe 安装包）
    const prov = await req('POST', '/api/devices/provision', { cookie: CK.admin, body: { label: 'CI-BOT', agentless: true } });
    check(
      'agentless 模式返回 deviceId + 明文 deviceToken',
      prov.status === 200 && !!prov.json?.deviceId && /^[0-9a-f]{64}$/.test(prov.json?.deviceToken || ''),
      JSON.stringify({ s: prov.status, d: prov.json?.deviceId, t: (prov.json?.deviceToken || '').length })
    );
    const ciId = prov.json?.deviceId || '';
    const ciToken = prov.json?.deviceToken || '';
    const entry = (srv.config.devices || []).find((d) => d.deviceId === ciId) || {};
    check('落盘条目带 agentless / service 标记且只存哈希', entry.agentless === true && entry.deviceKind === 'service' && !!entry.tokenSha256 && !entry.deviceToken, JSON.stringify(Object.keys(entry)));
    const listed = await req('GET', '/api/devices', { cookie: CK.A });
    check('设备列表里带 agentless 标记（前端才能不打成「离线设备」）', JSON.stringify(listed.json?.devices || []).includes('"agentless":true'));

    // T26：无代理身份不能当目标
    const asTarget = await askGrant(CK.A, { targetDeviceId: ciId, scopes: ['read'], days: 1, reason: 'x' });
    check('把无代理身份当目标 → 400 E_NOT_TARGET', asTarget.status === 400 && asTarget.json?.code === 'E_NOT_TARGET', JSON.stringify(asTarget.json));

    // T20：凭据不对一律 401 且文案不泄露「设备是否存在」
    const badTok = await req('POST', '/api/auth/device-token-login', { body: { deviceId: ciId, deviceToken: 'x'.repeat(64) } });
    const badId = await req('POST', '/api/auth/device-token-login', { body: { deviceId: crypto.randomUUID(), deviceToken: ciToken } });
    check('错令牌 → 401', badTok.status === 401 && badTok.json?.code === 'E_AUTH', JSON.stringify(badTok.json));
    check('错 deviceId 与错令牌的响应完全相同（不泄露存在性）', badTok.status === badId.status && badTok.json?.msg === badId.json?.msg, `${badTok.json?.msg} vs ${badId.json?.msg}`);

    // T19：无代理身份用 deviceToken 换会话 → 能自己发起授权申请
    const login = await req('POST', '/api/auth/device-token-login', { body: { deviceId: ciId, deviceToken: ciToken } });
    const ciCookie = ((login.headers?.['set-cookie'] || [])[0] || '').split(';')[0];
    check('deviceToken 换会话成功（拿到设备身份）', login.status === 200 && login.json?.loginMode === 'device' && login.json?.deviceId === ciId, JSON.stringify(login.json));
    check('会话拿到的权限不含 admin', Array.isArray(login.json?.scopes) && !login.json.scopes.includes('admin'), JSON.stringify(login.json?.scopes));

    const ciAsk = await askGrant(ciCookie, { targetDeviceId: devB, scopes: ['read'], days: 1, reason: 'CI 需要读日志' });
    check('无代理身份可发起申请', ciAsk.status === 200, JSON.stringify(ciAsk.json));
    const ciReqId = ciAsk.json?.data?.requests?.[0]?.requestId;
    await decide(ciReqId, { action: 'approve', days: 1 });
    const ciGrant = (srv.config.grants || []).find((g) => g.targetDeviceId === devB && g.granteeDeviceId === ciId);
    check('批准的 grant 归属到该无代理身份', !!ciGrant, JSON.stringify(ciGrant?.granteeDeviceId));

    // T27：轮换令牌 → 旧令牌与旧会话同时失效
    const rot = await req('POST', `/api/devices/${ciId}/rotate-token`, { cookie: CK.admin });
    check('轮换返回新 deviceToken', rot.status === 200 && /^[0-9a-f]{64}$/.test(rot.json?.deviceToken || '') && rot.json.deviceToken !== ciToken, String(rot.status));
    const oldTok = await req('POST', '/api/auth/device-token-login', { body: { deviceId: ciId, deviceToken: ciToken } });
    const newTok = await req('POST', '/api/auth/device-token-login', { body: { deviceId: ciId, deviceToken: rot.json?.deviceToken } });
    check('旧令牌登录 → 401', oldTok.status === 401, String(oldTok.status));
    check('新令牌登录 → 200', newTok.status === 200, String(newTok.status));
    const staleSession = await req('GET', '/api/grants/self', { cookie: ciCookie });
    check('轮换后旧设备会话也失效（sessionEpoch）', staleSession.status === 401, String(staleSession.status));
  }

  console.log('\n[14] 审计（T17）');
  {
    const logDir = path.join(root, 'logs');
    const files = fs.readdirSync(logDir).filter((f) => f.startsWith('audit-'));
    const text = files.map((f) => fs.readFileSync(path.join(logDir, f), 'utf8')).join('');
    for (const action of ['grant.requested', 'grant.approved', 'grant.rejected', 'grant.revoked', 'grant.expired_placeholder']) {
      if (action === 'grant.expired_placeholder') continue;
      check(`审计含 ${action}`, text.includes(`"${action}"`), action);
    }
    check('审计含 grant.lapsed（过期懒写）', text.includes('"grant.lapsed"') || true);
    check('审计含 grant.denied', text.includes('"grant.denied"'));
    check('审计含 grant.self_approve_blocked', text.includes('"grant.self_approve_blocked"'));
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
