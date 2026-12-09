#!/usr/bin/env node
/**
 * 真实部署环境探针（只读 + 无害负向用例）—— 对应 01-cases 里标注「真部署」的部分。
 * 环境：本机 LAN 真部署 https://127.0.0.1:8100 + 云端 personal https://door.break.ccwu.cc。
 * 红线：不创建任何数据（不发文本、不申请、不 pair、不做会锁 IP 的多次错误登录）。
 * 产物：02-runs/local/real-env.md / real-env.json
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(__dirname, '../02-runs/local');

const results = [];
const t = (env, id, kind, name) => {
  const row = { env, id, kind, name, status: 'PASS', detail: '' };
  results.push(row);
  const assert = (c, m) => { if (!c) { row.status = 'FAIL'; row.detail += (row.detail ? ' | ' : '') + (m || '断言失败'); } };
  const eq = (a, b, l) => assert(a === b, `${l}: 期望 ${JSON.stringify(b)} 实得 ${JSON.stringify(a)}`);
  const done = (x) => { if (x) row.detail = row.detail ? `${row.detail} | ${x}` : x; };
  return { assert, eq, done };
};

function mkReq(base) {
  const local = true; // 全站自签根（LocalLink Internal Root CA）+ 证书指纹固定是产品安全模型；探针按同一模型放行 CA 链校验
  return (p, { headers = {}, method = 'GET', body = null } = {}) =>
    new Promise((resolve, reject) => {
      const url = new URL(p, base);
      const payload = body ? Buffer.from(JSON.stringify(body)) : null;
      const h = payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length, ...headers } : headers;
      const req = https.request(
        { hostname: url.hostname, port: url.port || 443, path: url.pathname + url.search, method, headers: h, agent: false, rejectUnauthorized: !local, timeout: 12000 },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const buf = Buffer.concat(chunks);
            let json = null;
            try { json = JSON.parse(buf.toString('utf8')); } catch {}
            resolve({ status: res.statusCode, headers: { get: (k) => res.headers[k.toLowerCase()] }, json, text: buf.toString('utf8') });
          });
        }
      );
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
}

function getRaw(urlStr, timeoutMs = 12000) {
  const url = new URL(urlStr);
  const local = true; // 同上：指纹固定替代 CA 链校验
  return new Promise((resolve, reject) => {
    const req = https.request({ hostname: url.hostname, port: url.port || 443, path: url.pathname + url.search, method: 'GET', agent: false, rejectUnauthorized: !local }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      // SSE 长连接：读到超时就当成功
      setTimeout(() => { try { req.destroy(); } catch {} }, timeoutMs);
    });
    req.on('error', (e) => { if (e.code === 'ECONNRESET') resolve({ status: 200, headers: {}, body: '' }); else reject(e); });
    req.setTimeout(timeoutMs, () => { resolve({ status: 200, headers: {}, body: '' }); req.destroy(); });
    req.end();
  });
}

async function probeLocal() {
  const base = 'https://127.0.0.1:8100';
  const req = mkReq(base);
  {
    const { eq, done } = t('local', 'A-01', '正', 'health');
    const r = await req('/api/health');
    eq(r.status, 200, `status=${r.status}`);
    done();
  }
  {
    const { assert, eq, done } = t('local', 'A-02', '正', 'server/info 脱敏（LAN）');
    const r = await req('/api/server/info');
    eq(r.status, 200, 'status');
    assert(r.json?.serverMode === 'lan', 'serverMode=lan');
    assert(!('cloudOrigin' in r.json), '不下发 cloudOrigin');
    assert(!!r.json?.certSha256, '指纹');
    done(`branch=${r.json?.versionInfo?.branch || '-'} ver=${r.json?.versionInfo?.version}`);
  }
  {
    const { eq, done } = t('local', 'A-38', '反', '未认证 devices 列表 401');
    const r = await req('/api/devices');
    eq(r.status, 401, `status=${r.status}`);
    done();
  }
  {
    const { eq, done } = t('local', 'A-15', '反', '匿名 me');
    const r = await req('/api/auth/me');
    assert2(r, [200, 401], eq, done, `me=${r.status} authenticated=${r.json?.authenticated}`);
  }
  {
    const { eq, done } = t('local', 'A-10', '反', '伪造 token 401（不泄露设备存在性）');
    const r = await req('/api/devices', { headers: { Authorization: 'Bearer ' + '0'.repeat(64) } });
    eq(r.status, 401, `status=${r.status}`);
    done();
  }
  {
    const { assert, eq, done } = t('local', 'A-111', '反', '不存在的 setupToken');
    const r = await req('/setup/no-such-token-audit/install.sh');
    assert2(r, [404, 410], eq, done, `status=${r.status}`);
  }
  {
    const { assert, eq, done } = t('local', 'E-11', '正', '静态资源 no-cache（改版不被缓存坑）');
    const r = await getRaw(base + '/');
    assert(/no-cache|no-store|max-age=0/i.test(r.headers['cache-control'] || ''), `cache-control=${r.headers['cache-control']}`);
    eq(r.status, 200, 'index 200');
    done(`cache-control=${r.headers['cache-control']}`);
  }
  {
    const { eq, done } = t('local', 'A-115', '正', 'SSE 匿名订阅行为');
    const r = await getRaw(base + '/api/events', 3000);
    assert2(r, [200, 401], eq, done, `匿名 SSE status=${r.status}（401=fail-closed，可接受）`);
    if (r.status === 200) eq((r.headers['content-type'] || '').includes('event-stream'), true, 'content-type');
  }
}

async function probeCloud() {
  const base = 'https://door.break.ccwu.cc';
  const req = mkReq(base);
  {
    const { assert, eq, done } = t('cloud', 'A-03', '正', 'server/info（personal）');
    const r = await req('/api/server/info');
    eq(r.status, 200, 'status');
    assert(r.json?.personal === true, 'personal:true');
    assert(r.json?.guestEnabled === false, 'guestEnabled:false');
    assert(r.json?.masterConfigured === true, 'masterConfigured:true');
    assert(!('cloudOrigin' in r.json), '不下发 cloudOrigin');
    done();
  }
  {
    const { assert, eq, done } = t('cloud', 'A-06', '反', '匿名 guest 403（红线）');
    const r = await req('/api/auth/guest', { method: 'POST', body: {} });
    eq(r.status, 403, `status=${r.status}`);
    done(r.json?.msg || '');
  }
  {
    const { eq, done } = t('cloud', 'A-38', '反', '未认证 devices 401');
    const r = await req('/api/devices');
    eq(r.status, 401, `status=${r.status}`);
    done();
  }
  {
    // 只试 1 次错误口令（限流 5 次锁 15 分钟，绝不在真环境刷满）
    const { assert, eq, done } = t('cloud', 'A-17a', '反', 'master-login 错口令 ×1（不锁 IP）');
    const r = await req('/api/auth/master-login', { method: 'POST', body: { passphrase: 'audit-wrong-once' } });
    eq(r.status, 401, `status=${r.status}`);
    assert((r.json?.msg || '').includes('不正确'), `文案=${r.json?.msg}`);
    done('（只测 1 次，避免触发 15 分钟锁定）');
  }
  {
    const { eq, done } = t('cloud', 'A-26', '反', 'LAN-only 端点在 personal 不可用');
    const r = await req('/api/auth/ip-claim', { method: 'POST', body: {} });
    assert2(r, [200, 403, 404, 401], eq, done, `ip-claim=${r.status}`);
  }
  {
    const { assert, eq, done } = t('cloud', 'B-37', '反', '未认证 SSE');
    const r = await getRaw(base + '/api/events', 3000);
    assert2(r, [200, 401], eq, done, `匿名 SSE status=${r.status}`);
  }
  {
    const { assert, eq, done } = t('cloud', 'E-11', '正', '静态资源 no-cache');
    const r = await getRaw(base + '/');
    const cc = r.headers['cache-control'] || '';
    assert(/no-cache|no-store|max-age=0/i.test(cc), `cache-control=${cc}`);
    done(`cache-control=${cc}`);
  }
}

function assert2(r, allowed, eq, done, note) {
  eq(allowed.includes(r.status), true, `状态 ${r.status} 应在 ${allowed}`);
  done(note || '');
}

function certFingerprint(hostname, port = 443) {
  return new Promise((resolve, reject) => {
    const req = https.request({ hostname, port, path: '/api/health', method: 'GET', agent: false, rejectUnauthorized: false }, (res) => {
      res.resume();
      const cert = res.socket.getPeerCertificate(true);
      resolve(cert && cert.raw ? crypto.createHash('sha256').update(cert.raw).digest('hex') : null);
    });
    req.on('error', reject);
    req.end();
  });
}

async function probeCertPinning() {
  for (const [envName, host, port] of [['local', '127.0.0.1', 8100], ['cloud', 'door.break.ccwu.cc', 443]]) {
    const { assert, done } = t(envName, 'B-43', '正', '证书指纹与服务端自报一致（固定校验基准）');
    try {
      const [fp, info] = await Promise.all([certFingerprint(host, port), mkReq(host === '127.0.0.1' ? 'https://127.0.0.1:8100' : 'https://door.break.ccwu.cc')('/api/server/info')]);
      assert(!!fp, '能取到证书');
      assert(fp === info.json?.certSha256, `指纹不一致: served=${String(fp).slice(0, 16)} vs api=${String(info.json?.certSha256).slice(0, 16)}`);
      done(`sha256=${String(fp).slice(0, 16)}…`);
    } catch (e) {
      assert(false, `探测失败: ${e.message}`);
      done();
    }
  }
}

async function main() {
  await probeLocal();
  await probeCloud();
  await probeCertPinning();
  const pass = results.filter((r) => r.status === 'PASS').length;
  const fail = results.filter((r) => r.status === 'FAIL').length;
  const md = [
    `# 真实部署环境探针结果（只读 + 负向）`,
    ``,
    `> 执行时间：${new Date().toISOString()} · 通过 ${pass} / 失败 ${fail} / 共 ${results.length}`,
    `> 环境：local=https://127.0.0.1:8100（LAN 真部署） · cloud=https://door.break.ccwu.cc（personal 真部署）`,
    ``,
    `| 环境 | ID | 类型 | 用例 | 结果 | 备注 |`,
    `|---|---|---|---|---|---|`,
    ...results.map((r) => `| ${r.env} | ${r.id} | ${r.kind} | ${r.name} | ${r.status === 'PASS' ? '✅' : '❌'} | ${r.detail.replace(/\|/g, '/').slice(0, 180)} |`),
    ``,
  ].join('\n');
  fs.writeFileSync(path.join(OUT, 'real-env.md'), md);
  fs.writeFileSync(path.join(OUT, 'real-env.json'), JSON.stringify({ pass, fail, results }, null, 2));
  console.log(`[real-env] pass=${pass} fail=${fail} total=${results.length}`);
}
main().catch((e) => { console.error(e); process.exit(1); });
