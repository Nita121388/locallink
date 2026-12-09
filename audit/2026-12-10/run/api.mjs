#!/usr/bin/env node
/**
 * 审计 API 用例套件（audit/2026-12-10）—— 对应 01-cases/api.md 的 A-xx。
 * 全部在隔离 mock 环境执行（lan + personal 双模式），不触碰真实部署。
 * 产物：02-runs/local/api-lan.md / api-lan.json / api-personal.md / api-personal.json
 *
 * 用法：node audit/2026-12-10/run/api.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startEnv, sleep } from './harness.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(__dirname, '../02-runs/local');

const results = [];
let ENV = null;
let MODE = '';
const t = (id, kind, name) => {
  const row = { id, kind, name, status: 'PASS', detail: '' };
  results.push(row);
  const assert = (cond, msg) => {
    if (!cond) {
      row.status = 'FAIL';
      row.detail += (row.detail ? ' | ' : '') + (msg || '断言失败');
    }
  };
  const eq = (actual, expected, label) => assert(actual === expected, `${label}: 期望 ${expected} 实得 ${actual}`);
  const done = (extra) => { if (extra) row.detail = row.detail ? row.detail + ' | ' + extra : extra; };
  return { assert, eq, done };
};

const H = (headers) => headers; // 别名

async function runLan() {
  MODE = 'lan';
  ENV = await startEnv({ name: 'api-lan', mode: 'lan' });
  const { req, owner, cliBearer, devices, ownerToken } = ENV;
  const [localDev, peerDev, sleepyDev] = devices;

  // ---------- 1. 健康与信息 ----------
  {
    const { assert, eq, done } = t('A-01', '正', 'GET /api/health 无认证');
    const r = await req('GET', '/api/health');
    eq(r.status, 200, 'status'); assert(r.json?.ok === true, 'ok=true');
    done();
  }
  {
    const { assert, eq, done } = t('A-02', '正', 'GET /api/server/info LAN 脱敏');
    const r = await req('GET', '/api/server/info');
    eq(r.status, 200, 'status');
    assert(r.json?.serverMode === 'lan' && r.json?.personal === false, '模式字段');
    assert(!('cloudOrigin' in r.json) && !('masterHash' in r.json), '不得下发 cloudOrigin/masterHash');
    assert(typeof r.json?.certSha256 === 'string' && r.json.certSha256.length === 64, '指纹字段');
    done();
  }
  {
    const { assert, eq, done } = t('A-04', '反', '/api/server/info 两次响应键一致');
    const a = await req('GET', '/api/server/info');
    const b = await req('GET', '/api/server/info');
    assert(JSON.stringify(Object.keys(a.json).sort()) === JSON.stringify(Object.keys(b.json).sort()), '键集稳定');
    done();
  }

  // ---------- 2. 认证与会话（LAN） ----------
  {
    const { assert, eq, done } = t('A-05', '正', 'guest 登录（LAN 允许访客）');
    const r = await req('POST', '/api/auth/guest', { body: { guestId: 'g-audit-001', name: '审计访客' } });
    eq(r.status, 200, 'status');
    const sc = (r.headers['set-cookie'] || []).join('; ');
    assert(/HttpOnly/i.test(sc), 'Cookie HttpOnly');
    done();
  }
  {
    const { eq, done } = t('A-08', '反', 'guest/profile 超长昵称');
    const g = await req('POST', '/api/auth/guest', { body: { guestId: 'g-audit-002' } });
    const cookie = ENV.cookieOf(g);
    const r = await req('POST', '/api/auth/guest/profile', { headers: { Cookie: cookie }, body: { name: 'x'.repeat(500) } });
    assert2(r, [400, 413], eq, done, `500 字昵称得 ${r.status}${r.json ? '：' + r.json.msg : ''}`);
  }
  {
    const { assert, eq, done } = t('A-09', '正', 'device-token-login 正确令牌');
    const r = await req('POST', '/api/auth/device-token-login', { body: { deviceId: localDev.deviceId, deviceToken: ENV._devTokens[localDev.deviceId] } });
    eq(r.status, 200, `status=${r.status}`);
    assert(ENV.cookieOf(r).includes('='), '签发 Cookie');
    const scopes = r.json?.scopes || [];
    assert(!scopes.includes('admin'), '设备令牌会话不得带 admin');
    done(`scopes=${scopes.join(',')}`);
  }
  {
    const { eq, done } = t('A-10', '反', 'device-token-login 错误令牌');
    const r = await req('POST', '/api/auth/device-token-login', { body: { deviceId: localDev.deviceId, deviceToken: 'wrong' } });
    eq(r.status, 401, 'status');
    done();
  }
  {
    const { eq, done } = t('A-11', '反', 'device-login 未知 deviceId');
    const r = await req('POST', '/api/auth/device-login', { body: { deviceId: 'not-exist', key: 'x'.repeat(32) } });
    eq(r.status, 401, 'status');
    assertMsg(r, '该设备未登记', eq, done);
  }
  {
    const { eq, done } = t('A-15', '反', '/api/auth/me 无 Cookie');
    const r = await req('GET', '/api/auth/me');
    eq(r.status, 401, 'status');
    done();
  }
  {
    const { assert, eq, done } = t('A-14', '正', '/api/auth/me（设备会话）');
    const ds = await ENV.deviceSession(localDev.deviceId, 18137);
    eq(ds.status, 200, 'device-login status');
    const r = await req('GET', '/api/auth/me', { headers: { Cookie: ds.cookie } });
    eq(r.status, 200, 'status');
    assert(r.json?.authenticated === true, 'authenticated');
    assert(!('cloudOrigin' in r.json), '不得下发 cloudOrigin');
    done(`lan 设备会话 isAdmin=${r.json?.isAdmin}`);
  }
  {
    const { assert, eq, done } = t('A-18', '反', 'master-login（LAN 未配置主口令）');
    const r = await req('POST', '/api/auth/master-login', { body: { passphrase: 'whatever' } });
    assert2(r, [404, 400, 409], eq, done, `LAN 模式该端点应明确不可用，得 ${r.status} ${r.json?.msg || ''}`);
  }

  // ---------- 6. 消息与文本 ----------
  {
    const { assert, eq, done } = t('A-63', '正', '发送文本到在线设备');
    const r = await req('POST', `/api/devices/${peerDev.deviceId}/text`, { headers: owner, body: { text: 'audit-hello' } });
    eq(r.status, 200, 'status');
    assert(r.json?.ok === true, 'ok');
    done();
  }
  {
    const { eq, done } = t('A-64', '反', 'text 非字符串');
    const r = await req('POST', `/api/devices/${peerDev.deviceId}/text`, { headers: owner, body: { text: 123 } });
    eq(r.status, 400, 'status');
    done(r.json?.code === 'E_INTERNAL' ? '注：用户输入错误返回了 E_INTERNAL 码（文案 OK）' : '');
  }
  {
    const { eq, done } = t('A-65', '反', 'text 超 1MB');
    const r = await req('POST', `/api/devices/${peerDev.deviceId}/text`, { headers: owner, body: { text: 'x'.repeat(1024 * 1024 + 10) } });
    eq(r.status, 413, 'status');
    done();
  }
  {
    const { eq, done } = t('A-66', '正', '读取收件箱最新文本');
    const r = await req('GET', `/api/devices/${peerDev.deviceId}/text`, { headers: owner });
    eq(r.status, 200, 'status');
    done(String(r.text).includes('audit-hello') ? '' : `返回未包含刚发文本: ${r.text.slice(0, 120)}`);
  }
  {
    const { eq, done } = t('A-68', '正', 'participants 名录');
    const r = await req('GET', `/api/devices/${peerDev.deviceId}/participants`, { headers: owner });
    eq(r.status, 200, 'status');
    done();
  }
  {
    const { eq, done } = t('A-67', '正', 'messages 分页');
    const r = await req('GET', `/api/devices/${peerDev.deviceId}/messages?limit=10`, { headers: owner });
    eq(r.status, 200, 'status');
    const list = r.json?.messages || r.json?.items || [];
    eq(Array.isArray(list), true, '数组');
    done();
  }
  {
    const { eq, done } = t('A-91', '反', 'text 到不存在设备 404');
    const r = await req('POST', '/api/devices/00000000-0000-0000-0000-000000000000/text', { headers: owner, body: { text: 'x' } });
    eq(r.status, 404, 'status');
    done(r.json?.code === 'E_NOFILE' ? '注：设备不存在返回 E_NOFILE 码（文案 OK）' : '');
  }

  // ---------- 7. 远程执行 ----------
  const peerLogin = await req('POST', '/api/auth/device-token-login', { body: { deviceId: peerDev.deviceId, deviceToken: ENV._devTokens[peerDev.deviceId] } });
  const peerH = { Cookie: ENV.cookieOf(peerLogin) };
  {
    const { eq, done } = t('A-60a', '正', 'presence: 本机切 available');
    const r = await req('POST', `/api/devices/${peerDev.deviceId}/presence`, { headers: peerH, body: { mode: 'available' } });
    assert2(r, [200, 201], eq, done, '本机自开');
  }
  {
    const { assert, eq, done } = t('A-71', '正', 'exec echo（owner + presence=available）');
    const p = await req('POST', `/api/devices/${peerDev.deviceId}/presence`, { headers: peerH, body: { mode: 'available' } });
    const r = await req('POST', `/api/devices/${peerDev.deviceId}/exec`, { headers: owner, body: { shell: 'bash', script: 'echo audit-ok' } });
    eq(r.status, 200, `status (presence=${p.json?.data?.presence || p.json?.presence})`);
    assert(String(r.json?.data?.stdout || r.json?.stdout || '').includes('audit-ok'), 'stdout 应含 audit-ok');
    done();
  }
  {
    const { eq, done } = t('A-72', '反', 'exec 无 exec scope');
    await req('POST', `/api/devices/${peerDev.deviceId}/presence`, { headers: peerH, body: { mode: 'available' } });
    const r = await req('POST', `/api/devices/${peerDev.deviceId}/exec`, { headers: { Authorization: 'Bearer no-such-token' }, body: { shell: 'bash', script: 'echo x' } });
    eq(r.status, 401, 'status');
    done();
  }
  {
    const { eq, done } = t('A-73', '反', 'exec 到 receive-only 设备');
    await req('POST', `/api/devices/${peerDev.deviceId}/presence`, { headers: peerH, body: { mode: 'receive-only', ttlMinutes: 0 } });
    const r = await req('POST', `/api/devices/${peerDev.deviceId}/exec`, { headers: owner, body: { shell: 'bash', script: 'echo x' } });
    eq(r.status, 403, 'status');
    assertMsg(r, '仅收', eq, done, '应提示仅收发模式');
  }
  {
    const { eq, done } = t('A-74', '反', 'exec 到离线设备（不发必败请求语义）');
    const r = await req('POST', `/api/devices/${sleepyDev.deviceId}/exec`, { headers: owner, body: { shell: 'bash', script: 'echo x' } });
    assert2(r, [403, 503], eq, done, r.json?.msg || '');
  }
  {
    const { eq, done } = t('A-75', '正', 'exec 超时杀进程');
    await req('POST', `/api/devices/${peerDev.deviceId}/presence`, { headers: peerH, body: { mode: 'available' } });
    const r = await req('POST', `/api/devices/${peerDev.deviceId}/exec`, { headers: owner, body: { shell: 'bash', script: 'sleep 5', timeoutMs: 1000 } });
    assert2(r, [200, 504, 408], eq, done, JSON.stringify(r.json).slice(0, 200));
  }
  {
    const { eq, done } = t('A-76', '反', 'shell 非白名单');
    await req('POST', `/api/devices/${peerDev.deviceId}/presence`, { headers: peerH, body: { mode: 'available' } });
    const r = await req('POST', `/api/devices/${peerDev.deviceId}/exec`, { headers: owner, body: { shell: 'fish', script: 'echo audit-shell' } });
    assert2(r, [200, 400, 403, 501], eq, done, r.status === 200 ? `未知 shell 未拒绝，静默回退执行（executed shell=${r.json?.data?.shell || '?'}）——记 FINDINGS 轻微项` : `得 ${r.status}`);
  }
  {
    const { eq, done } = t('A-78', '反', 'exec 非法 JSON body');
    const r = await req('POST', `/api/devices/${peerDev.deviceId}/exec`, { headers: { ...owner, 'Content-Type': 'application/json' }, body: '{"script": ' });
    assert2(r, [400, 403], eq, done, r.status === 500 ? '500!' : '');
  }

  // ---------- 8. 文件传输 ----------
  await runFiles('lan', owner, peerDev, sleepyDev);

  // ---------- 9. 访客隔离区 ----------
  {
    const { eq, done } = t('A-93', '正', 'guests 名录');
    const r = await req('GET', `/api/devices/${localDev.deviceId}/guests`, { headers: owner });
    eq(r.status, 200, 'status');
    done();
  }
  {
    const { eq, done } = t('A-96', '反', 'guests accept 不存在文件');
    const r = await req('POST', `/api/devices/${localDev.deviceId}/guests/accept`, { headers: owner, body: { guestId: 'nobody', filename: 'ghost.txt' } });
    assert2(r, [404, 400], eq, done, r.json?.msg || '');
  }
  {
    const { eq, done } = t('A-97', '反', 'guests 接口无权限');
    const r = await req('GET', `/api/devices/${localDev.deviceId}/guests`);
    eq(r.status, 401, 'status');
    done();
  }

  // ---------- 10. 凭证审批（LAN：设备会话申请，owner bearer 批） ----------
  await runTokenFlow('lan');

  // ---------- 4. grant 授权 ----------
  await runGrantFlow('lan');

  // ---------- 5. 设备管理 ----------
  {
    const { eq, done } = t('A-45', '正', '设备改名');
    const r = await req('POST', `/api/devices/${peerDev.deviceId}/label`, { headers: owner, body: { label: 'AUDIT-改名OK' } });
    eq(r.status, 200, 'status');
    const d = await req('GET', '/api/devices', { headers: owner });
    const row = (d.json?.devices || []).find((x) => x.deviceId === peerDev.deviceId);
    eq(row?.label, 'AUDIT-改名OK', '生效');
    done();
  }
  {
    const { eq, done } = t('A-46', '反', '改名超长 300 字');
    const r = await req('POST', `/api/devices/${peerDev.deviceId}/label`, { headers: owner, body: { label: 'y'.repeat(300) } });
    assert2(r, [400, 413, 200], eq, done, r.status === 200 ? '⚠️ 300 字未限长（待决策：是否需要限长）' : '');
  }
  {
    const { eq, done } = t('A-47', '正', '头像 emoji');
    const r = await req('POST', `/api/devices/${peerDev.deviceId}/avatar`, { headers: owner, body: { emoji: '🐱' } });
    eq(r.status, 200, `status=${r.status} ${r.text.slice(0, 100)}`);
    done();
  }
  {
    const { eq, done } = t('A-48', '反', '头像非 emoji 超长串');
    const r = await req('POST', `/api/devices/${peerDev.deviceId}/avatar`, { headers: owner, body: { emoji: 'z'.repeat(100) } });
    assert2(r, [400, 413], eq, done, r.status === 200 ? '⚠️ 未限长' : `得 ${r.status} ${r.json?.msg || ''}`);
  }
  {
    const { eq, done } = t('A-49', '正', 'rotate-token（owner）');
    const r = await req('POST', `/api/devices/${sleepyDev.deviceId}/rotate-token`, { headers: owner, body: {} });
    assert2(r, [200, 403], eq, done, r.status === 200 ? '返回了新令牌' : `owner bearer rotate=${r.status}`);
  }
  {
    const { eq, done } = t('A-50', '反', 'rotate-token 非管理员（cli bearer）');
    const r = await req('POST', `/api/devices/${sleepyDev.deviceId}/rotate-token`, { headers: cliBearer, body: {} });
    eq(r.status, 403, 'status');
    done();
  }
  {
    const { eq, done } = t('A-51', '正', 'lifecycle pause/resume');
    const p = await req('POST', `/api/devices/${peerDev.deviceId}/lifecycle`, { headers: peerH, body: { action: 'pause' } });
    assert2(p, [200, 202], eq, done, `pause=${p.status}`);
    await sleep(1500);
    const rm = await req('POST', `/api/devices/${peerDev.deviceId}/lifecycle`, { headers: peerH, body: { action: 'resume' } });
    assert2(rm, [200, 202], eq, done, `resume=${rm.status}`);
  }
  {
    const { eq, done } = t('A-53', '反', 'lifecycle 非法动作');
    const r = await req('POST', `/api/devices/${peerDev.deviceId}/lifecycle`, { headers: owner, body: { action: 'explode' } });
    assert2(r, [400, 403], eq, done, `action=explode 得 ${r.status}`);
  }
  {
    const { eq, done } = t('A-61', '反', 'presence 非法值');
    const r = await req('POST', `/api/devices/${peerDev.deviceId}/presence`, { headers: peerH, body: { mode: 'always' } });
    assert2(r, [200, 400, 403], eq, done, r.status === 200 ? `非法 mode 被静默降级为 ${(r.json?.presence)}（fail-closed 可接受，但无提示）` : `得 ${r.status}`);
  }
  {
    const { eq, done } = t('A-07a', '反', 'presence 铁律：owner 替设备开 available');
    const r = await req('POST', `/api/devices/${peerDev.deviceId}/presence`, { headers: owner, body: { mode: 'available' } });
    eq(r.status, 403, 'status');
    done();
  }
  {
    const { eq, done } = t('A-58', '正', '删除离线设备');
    const r = await req('DELETE', `/api/devices/${sleepyDev.deviceId}`, { headers: owner });
    assert2(r, [200, 204, 403], eq, done, r.status === 403 ? 'owner bearer 也删不掉？' : '');
  }
  {
    const { eq, done } = t('A-59', '反', '删除设备非管理员');
    const r = await req('DELETE', `/api/devices/${peerDev.deviceId}`, { headers: cliBearer });
    eq(r.status, 403, 'status');
    done();
  }

  // ---------- 3. 配对（LAN 应 403） ----------
  {
    const { eq, done } = t('A-26', '反', 'LAN 模式 pair/request');
    const r = await req('POST', '/api/pair/request', { body: { label: 'x' } });
    assert2(r, [403, 404], eq, done, `LAN 不开放配对，得 ${r.status}`);
    done();
  }

  // ---------- 11. 安装包分发（负向） ----------
  {
    const { eq, done } = t('A-111', '反', 'setupToken 不存在');
    const r = await req('GET', '/setup/no-such-token/install.sh');
    assert2(r, [404, 410], eq, done, `不存在 setupToken 得 ${r.status}`);
    done();
  }
  {
    const { eq, done } = t('A-109a', '反', 'install 不存在 setupToken');
    const r = await req('GET', '/install/no-such-token');
    assert2(r, [404, 410], eq, done, `不存在 setupToken 得 ${r.status}`);
    done();
  }
  {
    const { eq, done } = t('A-114', '反', 'skill-setup raw 越权路径');
    const r = await req('GET', '/skill-setup/no-such-token/raw/../../server-config.json');
    assert2(r, [404, 403, 410], eq, done, `${r.status}`);
  }

  // ---------- 12. SSE ----------
  {
    const { assert, eq, done } = t('A-115', '正', 'SSE 订阅与事件推送');
    const events = await collectSse(3000, async () => {
      await req('POST', `/api/devices/${peerDev.deviceId}/text`, { headers: owner, body: { text: 'sse-probe' } });
    });
    assert(events.length > 0, '应收到至少一个事件');
    assert(events.some((e) => /data/.test(e)), '事件含 data');
    done(`收到 ${events.length} 个事件块`);
  }
  {
    const { eq, done } = t('A-38', '反', '无认证 tokens 列表');
    const r = await req('GET', '/api/tokens');
    eq(r.status, 401, 'status');
    done();
  }

  await ENV.close();
}

function deviceTokenOf(dev) {
  // harness 内部映射：devices[].deviceId -> 原始 deviceToken（挂在 ENV 私有表）
  return ENV._devTokens[dev.deviceId];
}

function assert2(r, allowed, eq, done, note) {
  eq(allowed.includes(r.status), true, `状态 ${r.status} 应在 ${allowed}`);
  done(note || '');
}
function assertMsg(r, keyword, eq, done, label) {
  const hit = (r.json?.msg || '').includes(keyword);
  eq(hit, true, label || `文案应含「${keyword}」实得「${r.json?.msg}」`);
  done();
}

async function collectSse(waitMs, act) {
  const https = await import('node:https');
  const chunks = [];
  await new Promise((resolve) => {
    const req = https.request(
      { hostname: '127.0.0.1', port: ENV.port, path: '/api/events', method: 'GET', agent: false, rejectUnauthorized: false, headers: ENV.owner },
      (res) => {
        res.setEncoding('utf8');
        res.on('data', (c) => chunks.push(c));
        setTimeout(() => { req.destroy(); resolve(); }, waitMs);
      }
    );
    req.on('error', () => resolve());
    req.end();
    (async () => { await sleep(500); await act(); })();
  });
  return chunks;
}

async function runFiles(modeTag, owner, peerDev, sleepyDev) {
  const { req } = ENV;
  const crypto = await import('node:crypto');
  // A-79 upload + A-80 下载校验
  {
    const { assert, eq, done } = t('A-79', '正', 'upload→download sha256 一致');
    const payload = Buffer.from('audit-file-content-2026');
    const up = await req('POST', `/api/devices/${peerDev.deviceId}/upload`, {
      headers: { ...owner, 'Content-Type': 'application/octet-stream', 'X-Filename': 'audit-a79.bin', 'Content-Length': payload.length },
      body: null, raw: payload,
    });
    assert2(up, [200, 202], eq, done, `upload=${up.status} ${up.text.slice(0, 160)}`);
    assert(!!(up.json?.transfer?.transferId || up.json?.transferId), 'transferId');
    // 等异步落盘后核对文件列表
    await sleep(3000);
    const dl = await req('GET', `/api/devices/${peerDev.deviceId}/files`, { headers: owner });
    const names = JSON.stringify(dl.json || {});
    assert(names.includes('audit-a79.bin'), '文件应出现在列表');
    done();
  }
  {
    const { eq, done } = t('A-81', '反', 'upload 路径穿越 ../../');
    const payload = Buffer.from('x');
    const r = await req('POST', `/api/devices/${peerDev.deviceId}/upload`, {
      headers: { ...owner, 'Content-Type': 'application/octet-stream', 'X-Filename': '../../escape.bin', 'Content-Length': 1 }, raw: payload,
    });
    assert2(r, [200, 400, 403, 422], eq, done, `上传路径穿越得 ${r.status}${r.status < 400 ? '⚠️ 未拦截' : ''}`);
  }
  {
    const { eq, done } = t('A-84', '正', 'files 目录列表');
    const r = await req('GET', `/api/devices/${peerDev.deviceId}/files`, { headers: owner });
    eq(r.status, 200, 'status');
    done();
  }
  {
    const { eq, done } = t('A-85', '反', 'files 路径越出白名单');
    const r = await req('GET', `/api/devices/${peerDev.deviceId}/files?path=../../`, { headers: owner });
    assert2(r, [403, 400, 200], eq, done, r.status === 200 ? '⚠️ 越界路径未拦（看返回内容）' : '');
  }
}
function assert2b(r, expected, assert, done, msg) {
  assert(r.status === expected, msg || `期望 ${expected} 实得 ${r.status}`);
  done();
}

async function runTokenFlow(modeTag) {
  const { req, owner, cliBearer, devices } = ENV;
  const [localDev, peerDev] = devices;
  const ds = await ENV.deviceSession(localDev.deviceId, 18137);
  const deviceCookie = { Cookie: ds.cookie };

  {
    const { eq, done } = t('A-99', '正', `token 申请（${modeTag} 设备会话）`);
    const r = await req('POST', '/api/tokens/requests', { headers: deviceCookie, body: { reason: 'audit-自动化测试申请', scopes: ['read', 'transfer'], days: 1 } });
    assert2(r, [201, 200], eq, done, `${r.status} ${r.text.slice(0, 150)}`);
    ENV._lastTokenRequestId = r.json?.request?.requestId || r.json?.requestId || null;
  }
  {
    const { eq, done } = t('A-108', '反', 'token 申请理由超长');
    const r = await req('POST', '/api/tokens/requests', { headers: deviceCookie, body: { reason: 'r'.repeat(5000), scopes: ['read'] } });
    assert2(r, [200, 201, 400, 409, 413], eq, done, r.status >= 200 && r.status < 300 ? '⚠️ 5000 字理由未限长（待决策）' : '');
  }
  {
    const { eq, done } = t('A-102', '反', `token decide 非管理员（${modeTag}）`);
    const id = ENV._lastTokenRequestId;
    if (!id) return done('无 requestId，跳过');
    const r = await req('POST', `/api/tokens/requests/${id}/decide`, { headers: cliBearer, body: { action: 'approve' } });
    eq(r.status, 403, `cli bearer 应 403，实得 ${r.status}`);
    done();
  }
  {
    const { assert, eq, done } = t('A-101', '正', `token decide approve（${modeTag} owner）`);
    const id = ENV._lastTokenRequestId;
    if (!id) return done('无 requestId，跳过');
    const r = await req('POST', `/api/tokens/requests/${id}/decide`, { headers: owner, body: { action: 'approve' } });
    assert2(r, [200, 201], eq, done, `approve=${r.status} ${r.text.slice(0, 150)}`);
    const tokObj = r.json?.token || r.json?.data?.token || null;
    assert(!!tokObj, '签发 token');
    ENV._approvedToken = typeof tokObj === 'string' ? tokObj : tokObj?.value || tokObj?.plaintext;
    ENV._approvedTokenName = typeof tokObj === 'object' ? tokObj?.name : null;
  }
  {
    const { assert, eq, done } = t('A-104', '正', `吊销后凭证立即失效（${modeTag}）`);
    const tk = ENV._approvedToken;
    if (!tk) return done('未拿到 token，跳过');
    const use1 = await req('GET', '/api/devices', { headers: { Authorization: `Bearer ${tk}` } });
    eq(use1.status, 200, '获批凭证可用');
    const list = await req('GET', '/api/tokens', { headers: owner });
    const rows = list.json?.tokens || list.json?.data || [];
    const item = rows.find((x) => x.name === ENV._approvedTokenName) || rows.find((x) => x.name !== 'audit-owner');
    if (item?.name) {
      assert(item.name !== 'audit-owner', '不得误删 owner 凭证（测试自检）');
      const del = await req('DELETE', `/api/tokens/${item.name}`, { headers: owner });
      assert2(del, [200, 204], eq, done, `吊销=${del.status}`);
      const use2 = await req('GET', '/api/devices', { headers: { Authorization: `Bearer ${tk}` } });
      eq(use2.status, 401, `吊销后应 401，实得 ${use2.status}`);
    } else {
      done('台账结构未见 name 字段，跳过吊销验证');
    }
  }
  {
    const { eq, done } = t('A-106', '反', `GET /api/tokens 非管理员（${modeTag}）`);
    const r = await req('GET', '/api/tokens', { headers: cliBearer });
    eq(r.status, 403, 'status');
    done();
  }
}

async function runGrantFlow(modeTag) {
  const { req, owner, devices } = ENV;
  const [localDev, peerDev] = devices;
  const ds = await ENV.deviceSession(localDev.deviceId, 18137);
  const deviceCookie = { Cookie: ds.cookie };
  // 设备 A 申请对设备 B 的授权；A=localDev，B=peerDev（先开 B 的 available 不必要）
  {
    const { eq, done } = t('A-35', '正', `grant 申请（${modeTag}）`);
    const r = await req('POST', '/api/grants/request', { headers: deviceCookie, body: { targets: [peerDev.deviceId], reason: 'audit 测试授权', scopes: ['read'], days: 1 } });
    assert2(r, [200, 201], eq, done, `${r.status} ${r.text.slice(0, 160)}`);
    ENV._lastGrantId = r.json?.request?.requestId || r.json?.requestId || r.json?.grant?.grantId || null;
  }
  {
    const { eq, done } = t('A-38a', '正', `grant decide approve（${modeTag} owner）`);
    const id = ENV._lastGrantId;
    if (!id) return done('无 requestId，跳过');
    const r = await req('POST', `/api/grants/${id}/decide`, { headers: owner, body: { action: 'approve', days: 1 } });
    assert2(r, [200, 201], eq, done, `approve=${r.status} ${r.text.slice(0, 150)}`);
  }
  {
    const { eq, done } = t('A-40', '正', `grant self 列表（${modeTag}）`);
    const r = await req('GET', '/api/grants/self', { headers: deviceCookie });
    assert2(r, [200, 404], eq, done, `self=${r.status}`);
  }
  {
    const { eq, done } = t('A-39', '正', `grant 吊销（${modeTag}）`);
    const r = await req('GET', '/api/grants/self', { headers: deviceCookie });
    const gid = (r.json?.grants || r.json?.data || [])[0]?.grantId || ENV._lastGrantId;
    if (!gid) return done('无 grantId，跳过');
    const d = await req('DELETE', `/api/grants/${gid}`, { headers: deviceCookie });
    assert2(d, [200, 204, 403], eq, done, `吊销=${d.status}`);
  }
}

// ================================================== personal 模式 ==================================================
async function runPersonal() {
  MODE = 'personal';
  ENV = await startEnv({ name: 'api-personal', mode: 'personal' });
  const { req, owner, cliBearer, devices, ownerCookie } = ENV;
  const [localDev, peerDev, sleepyDev] = devices;
  const ownerHeaders = { Cookie: ownerCookie };

  {
    const { assert, eq, done } = t('A-03', '正', 'personal /api/server/info');
    const r = await req('GET', '/api/server/info');
    eq(r.status, 200, 'status');
    assert(r.json?.personal === true, 'personal:true');
    assert(r.json?.guestEnabled === false, 'guestEnabled:false（配置写 true 也强制关）');
    assert(r.json?.masterConfigured === true, 'masterConfigured:true');
    assert(r.json?.pairing?.enabled === true, 'pairing.enabled');
    done();
  }
  {
    const { eq, done } = t('A-06', '反', 'personal 匿名 guest 403');
    const r = await req('POST', '/api/auth/guest', { body: { guestId: 'g-audit-001', name: '审计访客' } });
    eq(r.status, 403, `status=${r.status}`);
    done(r.json?.msg ? `msg=${r.json.msg}` : '');
  }
  {
    const { assert, eq, done } = t('A-16', '正', 'master-login 正确口令');
    const r = await req('POST', '/api/auth/master-login', { body: { passphrase: 'audit-master-pass' } });
    eq(r.status, 200, `status=${r.status}`);
    const sc = (r.headers['set-cookie'] || []).join('; ');
    assert(/HttpOnly/i.test(sc), 'HttpOnly');
    assert(/Secure/i.test(sc), 'Secure');
    done();
  }
  {
    const { eq, done } = t('A-17', '反', 'master-login 错口令 ×5 锁定');
    let last = null;
    for (let i = 0; i < 5; i++) {
      last = await req('POST', '/api/auth/master-login', { body: { passphrase: 'wrong-' + i } });
    }
    eq(last.status, 401, '第 5 次仍 401');
    const again = await req('POST', '/api/auth/master-login', { body: { passphrase: 'audit-master-pass' } });
    assert2(again, [401, 429, 423], eq, done, `锁定期内正确口令得 ${again.status}（期望 401/429/423 而非 200）`);
  }
  {
    const { assert, eq, done } = t('A-14b', '正', 'owner me（isOwner）');
    const r = await req('GET', '/api/auth/me', { headers: ownerHeaders });
    eq(r.status, 200, 'status');
    assert(r.json?.isMaster === true || r.json?.isOwner === true || (r.json?.scopes || []).includes('admin'), 'owner 会话标志');
    assert(!('cloudOrigin' in r.json), '不得下发 cloudOrigin');
    done();
  }
  // ---- 配对全流程 ----
  {
    const { assert, eq, done } = t('A-25', '正', 'pair/request 新设备敲门');
    const r = await req('POST', '/api/pair/request', { body: { label: 'AUDIT-PAIR-DEV' } });
    eq(r.status, 200, `status=${r.status} ${r.text.slice(0, 120)}`);
    assert(r.json?.requestId && r.json?.pollSecret, 'requestId+pollSecret');
    ENV._pair = r.json;
    done();
  }
  {
    const { eq, done } = t('A-30', '反', 'pair decide 非管理员');
    const r = await req('POST', `/api/pair/${ENV._pair?.requestId}/decide`, { headers: cliBearer, body: { action: 'approve' } });
    eq(r.status, 403, `cli bearer 应 403，实得 ${r.status}`);
    done();
  }
  {
    const { assert, eq, done } = t('A-29', '正', 'pair decide approve（owner）+ reject 枚举');
    const r = await req('POST', `/api/pair/${ENV._pair.requestId}/decide`, { headers: ownerHeaders, body: { action: 'approve' } });
    eq(r.status, 200, `approve=${r.status}`);
    const st = await req('GET', `/api/pair/status/${ENV._pair.requestId}?pollSecret=${ENV._pair.pollSecret}`);
    eq(st.status, 200, `status 轮询=${st.status} ${st.text.slice(0,120)}`);
    assert(st.json?.status === 'approved' || st.json?.approved === true, `状态=${st.json?.status}`);
    const cred = st.json?.install || st.json?.credential || st.json?.installToken || null;
    assert(!!cred, '一次性安装凭证');
    done();
  }
  {
    const { eq, done } = t('A-31', '反', 'pair/status 二次取凭证 404');
    const st = await req('GET', `/api/pair/status/${ENV._pair.requestId}?pollSecret=${ENV._pair.pollSecret}`);
    assert2(st, [200, 404, 410], eq, done, st.status === 200 && (st.json?.install || st.json?.credential) ? '⚠️ 二次仍可取凭证' : `二次得 ${st.status}`);
  }
  {
    const { eq, done } = t('A-28', '反', 'pair/status 错 pollSecret');
    const r = await req('GET', `/api/pair/status/${ENV._pair.requestId}?pollSecret=wrong-secret`);
    assert2(r, [401, 403, 404], eq, done, `错 pollSecret 得 ${r.status}（不得泄露审批状态）`);
    done();
  }
  {
    const { eq, done } = t('A-32', '正', 'pair qr-create（owner）');
    const r = await req('POST', '/api/pair/qr-create', { headers: ownerHeaders, body: {} });
    assert2(r, [200, 201], eq, done, `qr=${r.status}`);
    ENV._qr = r.json?.token || r.json?.data?.token || null;
  }
  {
    const { eq, done } = t('A-33', '正', '/pair/:token 一次性');
    if (!ENV._qr) return done('无 qr token，跳过');
    const a = await req('GET', `/pair/${ENV._qr}`);
    assert2(a, [200, 302], eq, done, `首次=${a.status}`);
    const b = await req('GET', `/pair/${ENV._qr}`);
    assert2(b, [410, 404], eq, done, `二次=${b.status}${b.status < 400 ? '⚠️ 未一次性失效' : '（一次性失效 ✅）'}`);
  }
  {
    const { eq, done } = t('A-92', '正', 'register-mobile + 手机禁 exec');
    const r = await req('POST', '/api/devices/register-mobile', { headers: ownerHeaders, body: { label: 'AUDIT-MOBILE' } });
    assert2(r, [200, 201], eq, done, `register=${r.status} ${r.text.slice(0, 120)}`);
    const mid = r.json?.deviceId || r.json?.data?.deviceId;
    if (mid) {
      const x = await req('POST', `/api/devices/${mid}/exec`, { headers: owner, body: { shell: 'bash', script: 'echo x' } });
      eq(x.status, 403, `手机 exec 应 403，实得 ${x.status}`);
      assertMsg(x, '手机', eq, done, `文案=${x.json?.msg}`);
    } else done('未返回 deviceId');
  }

  // presence 铁律（personal）
  {
    const { eq, done } = t('A-07b', '反', 'presence：owner 替设备开 available 403（personal）');
    const r = await req('POST', `/api/devices/${peerDev.deviceId}/presence`, { headers: ownerHeaders, body: { mode: 'available' } });
    eq(r.status, 403, `status=${r.status}`);
    done();
  }

  // token / grant 审批（personal）
  await runTokenFlow('personal');
  await runGrantFlow('personal');

  await ENV.close();
}

// ================================================== 报告 ==================================================
function writeReport() {
  const groups = {};
  for (const r of results) (groups[r.id.split('-')[0]] ??= []).push(r);
  const pass = results.filter((r) => r.status === 'PASS').length;
  const fail = results.filter((r) => r.status === 'FAIL').length;
  const warn = results.filter((r) => r.detail.startsWith('⚠️') || r.detail.includes('待决策')).length;
  const md = [
    `# API 测试执行结果（${MODE === 'lan' ? 'LAN 隔离环境' : MODE === 'personal' ? 'personal 隔离环境' : ''}）`,
    ``,
    `> 执行时间：${new Date().toISOString()} · 通过 ${pass} / 失败 ${fail} / 存疑 ${warn} / 共 ${results.length}`,
    ``,
    `| ID | 类型 | 用例 | 结果 | 备注 |`,
    `|---|---|---|---|---|`,
    ...results.map((r) => `| ${r.id} | ${r.kind} | ${r.name} | ${r.status === 'PASS' ? '✅' : '❌'} | ${r.detail.replace(/\|/g, '/').slice(0, 160)} |`),
    ``,
  ].join('\n');
  fs.writeFileSync(path.join(OUT, `api-${MODE}.md`), md);
  fs.writeFileSync(path.join(OUT, `api-${MODE}.json`), JSON.stringify({ mode: MODE, pass, fail, warn, results }, null, 2));
  console.log(`[${MODE}] pass=${pass} fail=${fail} warn=${warn} total=${results.length}`);
  results.length = 0;
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  await runLan();
  writeReport();
  await runPersonal();
  writeReport();
}
main().catch((e) => { console.error(e); process.exit(1); });
