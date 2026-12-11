/**
 * 设备改名历史验收（PRD 12-11-label-history）
 *
 * 覆盖：
 *   S. LabelHistoryStore 单元：append/list 倒序、limit、跨设备隔离、坏行跳过、
 *      from 空串、文件不存在、compact 兜底、写失败不影响主流程
 *   P. 性能：1 万行（含坏行）时 list() < 50ms（最坏情形：目标设备无任何记录）
 *   A. API 契约：改名→查历史（from 正确）、新→旧有序、limit 回落/截断、404、
 *      空历史 200、跨设备无授权 403 E_NO_GRANT、有授权可读
 *   C. CLI：label history 人读 / --json / 空历史 / --limit / --help 可见
 *
 * 用法：node tests/label-history-test.mjs
 */

import { execFile, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createServerApp } from '../server/src/server.js';
import { sha256Hex } from '../server/src/auth.js';
import { LabelHistoryStore } from '../server/src/labelHistory.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const CLI = path.join(projectRoot, 'skills', 'locallink', 'scripts', 'll.mjs');
const root = path.resolve(projectRoot, 'tmp', 'label-history');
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
const jsonOf = (s) => {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
};

/** append 是异步的：轮询等条件成立（默认 3s），等不到返回 null */
const waitFor = async (fn, { timeoutMs = 3000, stepMs = 20 } = {}) => {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - start >= timeoutMs) return null;
    await new Promise((r) => setTimeout(r, stepMs));
  }
};
const lineCount = (file) =>
  fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).length : 0;

// ================================================================ S. Store 单元

console.log('\n[S1] append 3 条 → list 倒序 / limit / 跨设备隔离 / from 空串');
{
  const file = path.join(root, 'store', 'history.jsonl');
  const store = new LabelHistoryStore(file);
  store.append({ deviceId: 'dev-x', from: '', to: '第一次', actor: 'device:dev-x' });
  store.append({ deviceId: 'dev-x', from: '第一次', to: '第二次', actor: 'admin:ssh' });
  store.append({ deviceId: 'dev-x', from: '第二次', to: '第三次', actor: 'admin:ssh' });
  store.append({ deviceId: 'dev-y', from: '', to: '别的设备', actor: 'device:dev-y' });
  const flushed = await waitFor(() => lineCount(file) >= 4);
  check('异步 append 全部落盘', !!flushed, `lines=${lineCount(file)}`);

  const all = store.list('dev-x', { limit: 50 });
  check('返回 3 条且新→旧', all.length === 3 && all[0].to === '第三次' && all[2].to === '第一次', JSON.stringify(all));
  check('首条 from 为空串（原本没名字）', all[2].from === '', JSON.stringify(all[2]));
  check('字段完整 {ts, deviceId→过滤后, from, to, actor}', all.every((r) => r.ts && r.from !== undefined && r.to && r.actor), JSON.stringify(all));
  check('limit=2 取最新两条', JSON.stringify(store.list('dev-x', { limit: 2 }).map((r) => r.to)) === '["第三次","第二次"]');
  check('跨设备隔离：dev-y 只有 1 条', store.list('dev-y', { limit: 50 }).length === 1);
  check('不存在的设备返回 []', store.list('dev-zzz', { limit: 50 }).length === 0);
}

console.log('\n[S2] 坏行跳过 / 文件不存在 / 无效参数');
{
  const file = path.join(root, 'store', 'bad.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    [
      '{"ts":"2026-12-11T02:00:00.000Z","deviceId":"dev-x","from":"a","to":"b","actor":"u1"}',
      '{坏行 nope',
      '',
      '{"ts":"2026-12-11T03:00:00.000Z","deviceId":"dev-x","from":"b","to":"c","actor":"u1"}',
      'null',
      '{"ts":"2026-12-11T04:00:00.000Z","deviceId":"dev-y","from":"","to":"z","actor":"u1"}',
      '',
    ].join('\n'),
    'utf8'
  );
  const store = new LabelHistoryStore(file);
  const rows = store.list('dev-x', { limit: 50 });
  check('坏行/空行/异设备行全跳过，只回 2 条', rows.length === 2 && rows[0].to === 'c' && rows[1].to === 'b', JSON.stringify(rows));

  const emptyStore = new LabelHistoryStore(path.join(root, 'store', 'not-exist.jsonl'));
  check('文件不存在 → [] 不抛错', emptyStore.list('dev-x', { limit: 50 }).length === 0);
  check('空 deviceId → []', store.list('', { limit: 50 }).length === 0);
}

console.log('\n[S3] compact 兜底：超 maxBytes 保留最近 keepLines 行（原子替换）');
{
  const file = path.join(root, 'store', 'compact.jsonl');
  // maxBytes 调小到 300B（每行约 90B，4 行即触发），keepLines=3
  const store = new LabelHistoryStore(file, { maxBytes: 300, keepLines: 3 });
  // append 返回串行队列的 Promise（仅测试使用）：全等 10 次写完，最后一笔回调里已跑完 compact
  for (let i = 1; i <= 10; i++) {
    await store.append({ deviceId: 'dev-c', from: `old-${i - 1}`, to: `name-${i}`, actor: 't' });
  }
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  check('compact 触发且行数 ≤ keepLines', lines.length <= 3 && lines.length > 0, `lines=${lines.length}`);
  check('保留的是最后 3 行', JSON.stringify(lines.map((l) => jsonOf(l).to)) === '["name-8","name-9","name-10"]', lines.join('|'));
  check('compact 后查询仍正确', store.list('dev-c', { limit: 50 }).length === 3);
  check('无 .tmp 残留', !fs.readdirSync(path.dirname(file)).some((f) => f.includes('.tmp')), fs.readdirSync(path.dirname(file)).join(','));
}

console.log('\n[S4] append 写失败不影响主流程（append 不抛错）');
{
  const badStore = new LabelHistoryStore(path.join(root, 'store', `missing-dir-${crypto.randomUUID()}`, 'h.jsonl'));
  // 正常创建过目录的 store 才可写；这里指向一个被删除的父目录模拟磁盘失败
  fs.rmSync(path.dirname(badStore.file), { recursive: true, force: true });
  let threw = false;
  try {
    badStore.append({ deviceId: 'd', from: 'a', to: 'b', actor: 'x' });
  } catch {
    threw = true;
  }
  check('append 调用本身不抛错（异步回调里只打日志）', !threw);
}

// ================================================================ P. 性能

console.log('\n[P1] 1 万行时 list() < 50ms（最坏情形：目标设备 0 记录，需全量扫过）');
{
  const file = path.join(root, 'store', 'perf.jsonl');
  const lines = [];
  for (let i = 0; i < 10000; i++) {
    lines.push(
      JSON.stringify({ ts: new Date(2026, 0, 1 + (i % 28)).toISOString(), deviceId: 'dev-noise', from: `old-${i}`, to: `name-${i}`, actor: 'perf' })
    );
  }
  lines.push('{"ts":"2026-12-11T02:00:00.000Z","deviceId":"dev-target","from":"","to":"目标设备仅 1 条","actor":"perf"}');
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');
  check('灌入 10000 行', lineCount(file) === 10001, String(lineCount(file)));

  const store = new LabelHistoryStore(file);
  // 预热一次（JIT/文件缓存），再取正式测量
  store.list('dev-target', { limit: 50 });
  const t0 = process.hrtime.bigint();
  const rows = store.list('dev-target', { limit: 50 });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  check('目标设备 1 条被正确捞出（需扫过全部 1 万行噪声）', rows.length === 1 && rows[0].to === '目标设备仅 1 条');
  check(`list() 耗时 < 50ms（实测 ${ms.toFixed(2)}ms）`, ms < 50, `${ms.toFixed(2)}ms`);
  console.log(`  ⏱  10001 行全量扫描 list() = ${ms.toFixed(2)}ms`);
}

// ================================================================ 服务端（自签证书 + 两台离线设备）

const certPath = path.join(root, 'server.crt');
const keyPath = path.join(root, 'server.key');
const cnfPath = path.join(root, 'openssl.cnf');
fs.writeFileSync(cnfPath, '[req]\ndistinguished_name=d\nx509_extensions=v\nprompt=no\n[d]\nCN=127.0.0.1\n[v]\nsubjectAltName=IP:127.0.0.1\n');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-config', cnfPath], { stdio: 'pipe' });

const devA = crypto.randomUUID();
const devB = crypto.randomUUID();
const tokA = crypto.randomBytes(32).toString('hex');
const tokB = crypto.randomBytes(32).toString('hex');
const labelHistoryFile = path.join(root, 'label-history.jsonl');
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
      labelHistoryFile,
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

const adminCookie = `ll_session=${srv.auth.createAdminSession({}).token}`;
const devBCookie = `ll_session=${srv.auth.createDeviceSession(devB, { admin: false }).token}`;
const agent = new https.Agent({ rejectUnauthorized: false });
const httpsReq = (method, pathname, body, cookie = adminCookie) =>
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
          Cookie: cookie,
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

// CLI 配置：设备身份（路 B）+ 主人会话 Cookie（模拟人已 login --master，与 cli-ops-test 同构）
const adminSess = srv.auth.createAdminSession({});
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
          session: { cookie: `ll_session=${adminSess.token}`, actor: 'owner' },
          offlineCache: false,
          cacheDir: path.join(root, 'cache'),
        },
      },
    },
    null,
    2
  )
);

const grantStore = path.join(root, 'grants.json');
const run = async (args) => {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args, '--config', cliCfg], {
      env: { ...process.env, LOCALLINK_GRANTS_FILE: grantStore },
      cwd: root,
      timeout: 60000,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code === undefined ? 1 : err.code, stdout: err.stdout || '', stderr: err.stderr || '' };
  }
};

try {
  // ============================================================ A. API 契约

  console.log('\n[A1] 连续改名 3 次 → 历史新→旧有序、from 是旧名');
  {
    for (const name of ['客厅小主机', '打盹的水獭', '最终形态']) {
      const r = await httpsReq('POST', `/api/devices/${devA}/label`, { label: name });
      check(`改名成功：${name}`, r.status === 200 && r.json?.label === name, JSON.stringify(r.json));
    }
    const flushed = await waitFor(() => lineCount(labelHistoryFile) >= 3);
    check('label-history.jsonl 追加 3 行', !!flushed, `lines=${lineCount(labelHistoryFile)}`);

    const q = await httpsReq('GET', `/api/devices/${devA}/label-history`);
    const hist = q.json?.history || [];
    check('返回 3 条且 ok:true', q.status === 200 && q.json?.ok === true && hist.length === 3, JSON.stringify(q.json)?.slice(0, 240));
    check('新→旧（最新在前）', JSON.stringify(hist.map((h) => h.to)) === '["最终形态","打盹的水獭","客厅小主机"]', JSON.stringify(hist.map((h) => h.to)));
    check('from 是改名前的旧名（首条 = 配置里原有的 AGENT-PC）', hist[2].from === 'AGENT-PC' && hist[1].from === '客厅小主机' && hist[0].from === '打盹的水獭', JSON.stringify(hist));
    check('每条带 actor', hist.every((h) => typeof h.actor === 'string' && h.actor), JSON.stringify(hist.map((h) => h.actor)));
    const raw = fs.readFileSync(labelHistoryFile, 'utf8').trim().split('\n').map((l) => jsonOf(l));
    check('文件字段 {ts, deviceId, from, to, actor} 完整', raw.every((r) => r.ts && r.deviceId === devA && r.from !== undefined && r.to && r.actor !== undefined), JSON.stringify(raw[0]));
  }

  console.log('\n[A2] limit：截断 / 越界 / 非法回落');
  {
    const q2 = await httpsReq('GET', `/api/devices/${devA}/label-history?limit=2`);
    check('limit=2 返回 2 条', q2.status === 200 && q2.json?.history?.length === 2, JSON.stringify(q2.json?.history?.length));
    for (const [label, qs] of [['abc', 'limit=abc'], ['0', 'limit=0'], ['-5', 'limit=-5'], ['null', 'limit=null'], ['0.5', 'limit=0.5']]) {
      const r = await httpsReq('GET', `/api/devices/${devA}/label-history?${qs}`);
      check(`limit=${label} 回落默认且不 500`, r.status === 200 && r.json?.history?.length === 3, `status=${r.status} len=${r.json?.history?.length}`);
    }
    const rBig = await httpsReq('GET', `/api/devices/${devA}/label-history?limit=999999`);
    check('limit 超上限截到 500（不 500）', rBig.status === 200 && Array.isArray(rBig.json?.history), `status=${rBig.status}`);
  }

  console.log('\n[A3] 设备不存在 → 404 E_NODEVICE');
  {
    const r = await httpsReq('GET', '/api/devices/no-such-device/label-history');
    check('404 + E_NODEVICE', r.status === 404 && r.json?.code === 'E_NODEVICE', JSON.stringify(r.json));
  }

  console.log('\n[A4] 空历史 → 200 + history: []（不 404）');
  {
    const r = await httpsReq('GET', `/api/devices/${devB}/label-history`);
    check('200 且空数组', r.status === 200 && r.json?.ok === true && Array.isArray(r.json?.history) && r.json.history.length === 0, JSON.stringify(r.json));
  }

  console.log('\n[A5] 跨设备无授权 → 403 E_NO_GRANT；有授权可读');
  {
    const denied = await httpsReq('GET', `/api/devices/${devA}/label-history`, null, devBCookie);
    check('无授权 403', denied.status === 403, `status=${denied.status}`);
    check('code=E_NO_GRANT 且带申请提示', denied.json?.code === 'E_NO_GRANT' && denied.json?.hint?.requestUrl === '/api/grants/request', JSON.stringify(denied.json));

    // 给 devB 发放覆盖 devA 的 read 授权（与 grants.js 的存储形状一致），同进程立即生效
    srv.config.grants.push({
      grantId: 'g-test-1',
      granteeDeviceId: devB,
      targetDeviceId: devA,
      scopes: ['read'],
      createdAt: Date.now(),
      expiresAt: Date.now() + 86400_000,
    });
    const allowed = await httpsReq('GET', `/api/devices/${devA}/label-history`, null, devBCookie);
    check('有 read 授权后 200 可读', allowed.status === 200 && allowed.json?.history?.length === 3, `status=${allowed.status} ${JSON.stringify(allowed.json)?.slice(0, 120)}`);
  }

  // ============================================================ C. CLI

  console.log('\n[C1] CLI label history：人读输出');
  {
    const r = await run(['label', 'history', devA]);
    check('退出码 0', r.code === 0, r.stderr.slice(0, 200));
    check('3 行历史且新在前', r.stdout.includes('最终形态') && r.stdout.indexOf('最终形态') < r.stdout.indexOf('客厅小主机'), r.stdout.slice(0, 300));
    check('行格式含「旧」→「新」与时间', /\d{4}-\d{2}-\d{2} \d{2}:\d{2}  「.*」→「.*」/.test(r.stdout), r.stdout.slice(0, 300));
    const r2 = await run(['label', 'history', devA, '--limit', '1']);
    check('--limit 1 只回一行历史', r2.code === 0 && r2.stdout.trim().split('\n').filter(Boolean).length === 1, r2.stdout.slice(0, 200));
    const r3 = await run(['label', 'history', devA, '--limit', 'abc']);
    check('--limit 非法回落默认 20 不报错', r3.code === 0 && r3.stdout.includes('客厅小主机'), (r3.stderr || r3.stdout).slice(0, 200));
  }

  console.log('\n[C2] CLI label history --json：{ok, profile, deviceId, history}');
  {
    const r = await run(['label', 'history', devA, '--json']);
    const j = jsonOf(r.stdout);
    check('退出码 0 且 ok:true', r.code === 0 && j?.ok === true, r.stdout.slice(0, 200));
    check('结构含 profile/deviceId/history', j?.profile === 'test' && j?.deviceId === devA && Array.isArray(j?.history) && j.history.length === 3, JSON.stringify(j)?.slice(0, 200));
    check('history 新→旧', j.history[0].to === '最终形态' && j.history[2].to === '客厅小主机', JSON.stringify(j.history.map((h) => h.to)));
  }

  console.log('\n[C3] CLI 空历史：退出码 0 + 固定文案');
  {
    const r = await run(['label', 'history', 'TARGET-PC']);
    check('人读空历史提示且退出码 0', r.code === 0 && r.stdout.includes('（这台设备还没有改过名）'), `${r.code} ${r.stdout.slice(0, 160)}`);
    const r2 = await run(['label', 'history', 'TARGET-PC', '--json']);
    const j2 = jsonOf(r2.stdout);
    check('--json 空历史 ok:true + history: []', r2.code === 0 && j2?.ok === true && j2?.history?.length === 0, r2.stdout.slice(0, 200));
  }

  console.log('\n[C4] --help 列出 label history');
  {
    const r = await run(['--help']);
    check('help 含 label history 行', r.code === 0 && /^\s+label history <dev>/m.test(r.stdout), r.stdout.slice(0, 300));
  }

  console.log('\n[C5] CLI 改名后历史同步（改名与查历史同一环境路由）');
  {
    const r = await run(['label', devA, 'CLI 改的名', '--json']);
    check('CLI 改名成功', r.code === 0 && jsonOf(r.stdout)?.label === 'CLI 改的名', (r.stderr || r.stdout).slice(0, 160));
    const flushed = await waitFor(() => lineCount(labelHistoryFile) >= 4);
    check('改名事件追加（异步落盘）', !!flushed, `lines=${lineCount(labelHistoryFile)}`);
    const q = await httpsReq('GET', `/api/devices/${devA}/label-history`);
    check('查历史第一条 from=最终形态 to=CLI 改的名', q.json?.history?.[0]?.from === '最终形态' && q.json.history[0].to === 'CLI 改的名', JSON.stringify(q.json?.history?.[0]));
  }
} finally {
  await new Promise((r) => srv.httpsServer.close(r));
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
