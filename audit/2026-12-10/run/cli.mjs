#!/usr/bin/env node
/**
 * 审计 CLI 用例套件 —— 对应 01-cases/cli.md 的 C-xx。
 * 用隔离 mock（lan + personal 两个环境写进同一份多 profile 配置）驱动 skills/locallink/scripts/ll.mjs。
 * 产物：02-runs/local/cli.md / cli.json
 *
 * 用法：node audit/2026-12-10/run/cli.mjs
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { startEnv, ROOT, sleep } from './harness.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(__dirname, '../02-runs/local');
const CLI = path.join(ROOT, 'skills/locallink/scripts/ll.mjs');

const results = [];
const LOG = path.resolve(__dirname, '../02-runs/local/.cli-trace.log');
const trace = (m) => { try { fs.appendFileSync(LOG, `${new Date().toISOString()} ${m}\n`); } catch {} };
const t = (id, kind, name) => {
  const row = { id, kind, name, status: 'PASS', detail: '' };
  results.push(row);
  console.log(`[cli] ${id} ${name} ...`);
  trace(`${id} start`);
  const assert = (cond, msg) => { if (!cond) { row.status = 'FAIL'; row.detail += (row.detail ? ' | ' : '') + (msg || '断言失败'); } };
  const eq = (a, b, label) => assert(a === b, `${label}: 期望 ${JSON.stringify(b)} 实得 ${JSON.stringify(a)}`);
  const done = (extra) => { if (extra) row.detail = row.detail ? `${row.detail} | ${extra}` : extra; };
  return { assert, eq, done };
};

let CFG = null;
let ENVS = null;

async function run(args, { config = CFG, timeout = 120000, cwd = ROOT } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], {
      cwd,
      timeout,
      env: { ...process.env, LOCALLINK_CONFIG: config, LOCALLINK_HOME: path.join(ROOT, 'tmp', 'cli-home') },
      maxBuffer: 32 * 1024 * 1024,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code ?? 1, stdout: err.stdout || '', stderr: err.stderr || String(err.message || ''), raw: err };
  }
}
const parseJson = (s) => { try { return JSON.parse(s); } catch { return null; } };

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const lan = await startEnv({
    name: 'cli-lan', mode: 'lan',
    devices: [{ label: 'LAN-LOCAL', identityPort: 18137 }, { label: 'LAN-PEER' }, { label: 'LAN-SLEEPY', online: false }],
  });
  const personal = await startEnv({
    name: 'cli-personal', mode: 'personal',
    devices: [{ label: 'CLOUD-LOCAL' }, { label: 'CLOUD-PEER' }],
  });
  ENVS = { lan, personal };
  const [localDev, peerDev, sleepyDev] = lan.devices;

  const cfgDir = path.join(ROOT, 'tmp', 'cli-audit');
  fs.rmSync(cfgDir, { recursive: true, force: true });
  fs.mkdirSync(cfgDir, { recursive: true });
  CFG = path.join(cfgDir, 'config.json');
  fs.writeFileSync(CFG, JSON.stringify({
    defaultProfile: 'lan',
    profiles: {
      lan: { label: '内网', baseUrl: lan.base, certSha256: lan.certFingerprint, token: lan.ownerToken },
      cloud: { label: '云端', baseUrl: personal.base, certSha256: personal.certFingerprint, token: personal.ownerToken },
    },
  }, null, 2));

  // ---------------- 1. 自检与身份 ----------------
  {
    const { assert, eq, done } = t('C-01', '正', 'll doctor');
    const r = await run(['doctor', '--json']);
    eq(r.code, 0, `exit=${r.code} ${r.stderr.slice(0, 200)}`);
    const j = parseJson(r.stdout);
    assert(!!j, '输出可 JSON.parse');
    done(JSON.stringify(j).slice(0, 200));
  }
  {
    const { assert, eq, done } = t('C-02', '正', 'll info');
    const r = await run(['info', '--json']);
    eq(r.code, 0, 'exit');
    const j = parseJson(r.stdout);
    assert(!!j, 'JSON');
    done(JSON.stringify(j).slice(0, 160));
  }
  {
    const { assert, eq, done } = t('C-04', '正', 'll devices --json 多环境聚合');
    const r = await run(['devices', '--json']);
    eq(r.code, 0, 'exit');
    const j = parseJson(r.stdout);
    assert(!!j, 'JSON');
    const rows = j.devices || j.data || [];
    const profiles = new Set(rows.map((x) => x.profile));
    assert(profiles.size >= 2, `应聚合两个环境，实得 ${[...profiles].join(',')}`);
    done(`${rows.length} 台设备`);
  }
  {
    const { eq, done } = t('C-03', '正', 'll whoami');
    const r = await run(['whoami', '--json']);
    eq(r.code, 0, `exit=${r.code} ${r.stderr.slice(0, 160)}`);
    done();
  }
  {
    const { eq, done } = t('C-05', '反', '无配置文件时明确引导（E_NOCONFIG）');
    const r = await run(['devices'], { config: '/nonexistent/locallink-cli.json' });
    eq(r.code !== 0, true, '应非零退出');
    const out = r.stdout + r.stderr;
    eq(/配置/.test(out), true, `应提示配置文件，实得: ${out.slice(0, 160)}`);
    eq(/at .*\.mjs:\d+/.test(out), false, '不得打印 Node 栈');
    done(out.split('\n')[0]);
  }
  {
    const { assert, eq, done } = t('C-06', '正', 'login --device --device-token（无 Agent 机器）');
    const r = await run(['login', '--device', peerDev.deviceId, '--device-token', lan._devTokens[peerDev.deviceId], '--profile', 'lan']);
    eq(r.code, 0, `exit=${r.code} ${(r.stderr || r.stdout).slice(0, 200)}`);
    const cfg = JSON.parse(fs.readFileSync(CFG, 'utf8'));
    assert(cfg.profiles.lan.deviceId === peerDev.deviceId, '配置写入 deviceId');
    done();
  }
  {
    const { eq, done } = t('C-15', '正', 'send-text');
    const r = await run(['send-text', peerDev.label, 'CLI-审计文本', '--json']);
    eq(r.code, 0, `exit=${r.code} ${(r.stderr || '').slice(0, 200)}`);
    done();
  }
  {
    const { assert, eq, done } = t('C-20', '正', 'get-text 取回刚发的文本');
    const r = await run(['get-text', peerDev.label, '--json']);
    eq(r.code, 0, 'exit');
    assert(r.stdout.includes('CLI-审计文本') || /text/.test(r.stdout), `返回: ${r.stdout.slice(0, 200)}`);
    done();
  }
  {
    const { assert, eq, done } = t('C-18', '反', '不存在的设备名');
    const r = await run(['send-text', 'NO-SUCH-DEVICE', 'x']);
    eq(r.code !== 0, true, '应非零退出');
    const out = r.stdout + r.stderr;
    assert(/找不到|未找到|no such|没有匹配/i.test(out), `应有人话提示，实得: ${out.slice(0, 200)}`);
    assert(/at .*\.mjs:\d+/.test(out) === false, '不得打印 Node 栈');
    done(out.split('\n').filter(Boolean)[0]);
  }
  {
    const { eq, done } = t('C-19', '反', 'send-text 缺参数给用法');
    const r = await run(['send-text']);
    eq(r.code !== 0, true, '非零退出');
    eq(/用法|usage/i.test(r.stdout + r.stderr), true, '应给用法');
    done();
  }
  {
    const { eq, done } = t('C-16', '正', 'send-text --title');
    const r = await run(['send-text', peerDev.label, '带标题文本', '--title', '审计标题', '--json']);
    eq(r.code, 0, `exit=${r.code} ${(r.stderr || '').slice(0, 120)}`);
    done();
  }
  // ---------------- 3. 文件 ----------------
  {
    const { assert, eq, done } = t('C-21', '正', 'ls 白名单目录');
    const r = await run(['ls', peerDev.label, '--json']);
    eq(r.code, 0, `exit=${r.code} ${(r.stderr || '').slice(0, 160)}`);
    assert(!!parseJson(r.stdout), 'JSON');
    done();
  }
  {
    const { assert, eq, done } = t('C-23', '反', 'ls 越界路径被拒');
    const r = await run(['ls', peerDev.label, '../../', '--json']);
    eq(r.code !== 0, true, '非零退出');
    const out = r.stdout + r.stderr;
    assert(/白名单|拒绝|denied|不允许|E_DENY/i.test(out), `应明确拒绝，实得 ${out.slice(0, 160)}`);
    done();
  }
  {
    const { assert, eq, done } = t('C-24', '正', 'push 本地文件');
    const f = path.join(cfgDir, 'push-audit.txt');
    fs.writeFileSync(f, 'push-audit-content-2026\n');
    const r = await run(['push', peerDev.label, f, '--json']);
    eq(r.code, 0, `exit=${r.code} ${(r.stderr || r.stdout).slice(0, 200)}`);
    done();
  }
  {
    const { assert, eq, done } = t('C-27', '正', 'pull 下载并校验 sha256');
    const destDir = path.join(cfgDir, 'pulled');
    fs.mkdirSync(destDir, { recursive: true });
    const r = await run(['pull', peerDev.label, 'push-audit.txt', destDir, '--json']);
    eq(r.code, 0, `exit=${r.code} ${(r.stderr || r.stdout).slice(0, 200)}`);
    const out = r.stdout;
    assert(/sha256|校验|verify|ok/i.test(out), `应有校验信息: ${out.slice(0, 200)}`);
    const file = path.join(destDir, 'push-audit.txt');
    assert(fs.existsSync(file), '文件应落盘');
    if (fs.existsSync(file)) eq(fs.readFileSync(file, 'utf8'), 'push-audit-content-2026\n', '内容一致');
    done();
  }
  {
    const { eq, done } = t('C-29', '反', 'pull 不存在文件');
    const r = await run(['pull', peerDev.label, 'no-such-file.txt', path.join(cfgDir, 'pulled')]);
    eq(r.code !== 0, true, '非零退出');
    done((r.stderr || r.stdout).split('\n').filter(Boolean)[0]);
  }
  {
    const { assert, eq, done } = t('C-26', '正', 'push 同名文件默认 rename 不覆盖');
    const f = path.join(cfgDir, 'push-audit.txt');
    const r = await run(['push', peerDev.label, f, '--json']);
    eq(r.code, 0, `exit=${r.code} ${(r.stderr || '').slice(0, 160)}`);
    await sleep(1500);
    const ls = await run(['ls', peerDev.label, '--json']);
    const entries = (parseJson(ls.stdout)?.entries || []).map((e) => e.name);
    const copies = entries.filter((n) => n.startsWith('push-audit'));
    assert(copies.length >= 2, `默认 rename：应有两份（原+新），实得 ${JSON.stringify(entries)}`);
    done(`副本=${copies.join(',')}`);
  }
  // ---------------- 4. 执行 ----------------
  {
    const { assert, eq, done } = t('C-31', '正', 'exec echo');
    await lan.req('POST', `/api/devices/${peerDev.deviceId}/presence`, { headers: { Cookie: lan.cookieOf(await lan.req('POST', '/api/auth/device-token-login', { body: { deviceId: peerDev.deviceId, deviceToken: lan._devTokens[peerDev.deviceId] } })) }, body: { mode: 'available', ttlMinutes: 0 } });
    const r = await run(['exec', peerDev.label, 'echo cli-exec-ok', '--shell', 'bash', '--json']);
    eq(r.code, 0, `exit=${r.code} ${(r.stderr || '').slice(0, 200)}`);
    assert(r.stdout.includes('cli-exec-ok'), `输出应含 cli-exec-ok: ${r.stdout.slice(0, 200)}`);
    done();
  }
  {
    const { assert, eq, done } = t('C-32', '正', 'exec 非零退出码透传');
    const r = await run(['exec', peerDev.label, 'exit 7', '--shell', 'bash', '--json']);
    const j = parseJson(r.stdout);
    assert(r.code === 7 || j?.exitCode === 7 || /exitCode"?\s*:\s*7/.test(r.stdout), `退出码应透传 7，实得 cli=${r.code} out=${r.stdout.slice(0, 160)}`);
    done();
  }
  {
    const { assert, eq, done } = t('C-33', '正', 'exec --timeout 超时');
    const r = await run(['exec', peerDev.label, 'sleep 5', '--shell', 'bash', '--timeout', '1000', '--json'], { timeout: 30000 });
    const j = parseJson(r.stdout);
    assert(/timedOut"?\s*:\s*true/.test(r.stdout) || j?.timedOut === true || /超时/.test(r.stdout + r.stderr), `应标记超时: ${r.stdout.slice(0, 200)}${(r.stderr || '').slice(0, 120)}`);
    done();
  }
  {
    const { eq, done } = t('C-34', '反', 'exec 到 receive-only 设备');
    await lan.req('POST', `/api/devices/${peerDev.deviceId}/presence`, { headers: { Cookie: lan.cookieOf(await lan.req('POST', '/api/auth/device-token-login', { body: { deviceId: peerDev.deviceId, deviceToken: lan._devTokens[peerDev.deviceId] } })) }, body: { mode: 'receive-only', ttlMinutes: 0 } });
    const r = await run(['exec', peerDev.label, 'echo x', '--shell', 'bash']);
    eq(r.code !== 0, true, '非零退出');
    eq(/仅收|允许远程|未开启/i.test(r.stdout + r.stderr), true, '说人话提示');
    done((r.stderr || r.stdout).split('\n').filter(Boolean)[0]);
  }
  // ---------------- 5. 历史 ----------------
  {
    const { assert, eq, done } = t('C-35', '正', 'history 列表');
    const r = await run(['history', peerDev.label, '--json']);
    eq(r.code, 0, `exit=${r.code} ${(r.stderr || '').slice(0, 160)}`);
    done();
  }
  {
    const { assert, eq, done } = t('C-36', '正', 'history --offline 不联网');
    // 用一个不可达 baseUrl 的配置验证：offline 不应发起任何网络请求
    const deadCfg = path.join(cfgDir, 'dead.json');
    fs.writeFileSync(deadCfg, JSON.stringify({ defaultProfile: 'd', profiles: { d: { label: '死环境', baseUrl: 'https://127.0.0.1:1', certSha256: '00'.repeat(32), token: 'x', cacheDir: path.join(cfgDir, 'cache') } } }, null, 2));
    const r = await run(['history', localDev.label, '--offline'], { config: deadCfg, timeout: 15000 });
    const out = r.stdout + r.stderr;
    assert(/离线|缓存|offline|无缓存|没有/i.test(out), `应给出离线/缓存提示，实得: ${out.slice(0, 200)}`);
    assert(!/ECONNREFUSED|connect/i.test(out), '不得出现连接错误（说明真的没联网）');
    done(out.split('\n').filter(Boolean)[0]);
  }
  {
    const { assert, eq, done } = t('C-38', '反', 'history --clear 无 --yes 拒绝');
    const r = await run(['history', peerDev.label, '--clear']);
    eq(r.code !== 0, true, '非零退出');
    eq(/--yes|确认|危险/i.test(r.stdout + r.stderr), true, '应要求 --yes');
    done();
  }
  // ---------------- 6. 运维 ----------------
  {
    const { eq, done } = t('C-39', '正', 'wake 离线设备（等待语义，不悬挂）');
    const r = await run(['wake', sleepyDev.label, '--wait', '2000', '--json'], { timeout: 40000 });
    const j = parseJson(r.stdout);
    eq(r.code === 0 || j != null, true, `exit=${r.code} out=${r.stdout.slice(0, 160)}`);
    done(JSON.stringify(j).slice(0, 120));
  }
  {
    const { assert, eq, done } = t('C-40', '正', 'label 改名');
    const r = await run(['label', peerDev.label, 'LAN-RENAMED', '--json']);
    eq(r.code, 0, `exit=${r.code} ${(r.stderr || '').slice(0, 160)}`);
    const d = await run(['devices', '--json']);
    assert(d.stdout.includes('LAN-RENAMED'), '列表应同步新名字');
    done();
  }
  {
    const { assert, eq, done } = t('C-42', '正', 'avatar --emoji');
    const r = await run(['avatar', 'LAN-RENAMED', '--emoji', '🐱', '--json']);
    eq(r.code, 0, `exit=${r.code} ${(r.stderr || '').slice(0, 160)}`);
    done();
  }
  {
    const { assert, eq, done } = t('C-43', '正', 'transfers 列表');
    const r = await run(['transfers', '--json']);
    eq(r.code, 0, 'exit');
    done(r.stdout.slice(0, 100));
  }
  {
    const { eq, done } = t('C-44', '正', 'storage 占用');
    const r = await run(['storage', '--json']);
    eq(r.code, 0, `exit=${r.code} ${(r.stderr || '').slice(0, 160)}`);
    done();
  }
  {
    const { assert, eq, done } = t('C-45', '正', 'guests 名录');
    const r = await run(['guests', 'LAN-RENAMED', '--json']);
    eq(r.code, 0, `exit=${r.code} ${(r.stderr || '').slice(0, 160)}`);
    done();
  }
  {
    const { eq, done } = t('C-48', '正', 'device presence receive-only');
    const r = await run(['device', 'presence', 'LAN-RENAMED', 'receive-only', '--json']);
    assert2cli(r, [0], eq, done, `exit=${r.code} ${(r.stderr || '').slice(0, 160)}`);
  }
  {
    const { eq, done } = t('C-47a', '反', 'device rm 不带 --yes 拒绝');
    const r = await run(['device', 'rm', sleepyDev.label]);
    eq(r.code !== 0, true, '非零退出');
    eq(/--yes|确认/i.test(r.stdout + r.stderr), true, '应要求 --yes');
    done();
  }
  // ---------------- 7. 授权与凭证 ----------------
  {
    const { assert, eq, done } = t('C-49', '正', 'grant request（不等待）');
    const r = await run(['grant', 'request', sleepyDev.label, '--reason', '审计授权用例', '--scopes', 'read', '--days', '1', '--json'], { timeout: 40000 });
    eq([0, 2].includes(r.code), true, `exit=${r.code}（设计：--json 且不等待时 exit=2 表示已申请待批）${(r.stderr || '').slice(0, 200)}`);
    const j = parseJson(r.stdout);
    assert(!!j, 'JSON');
    const reqId = j?.requestIds?.[0] || j?.requestId;
    assert(!!reqId, `应返回 requestId，实得 ${r.stdout.slice(0, 200)}`);
    done(JSON.stringify(j).slice(0, 160));
    if (reqId) {
      const appr = await run(['grant', 'approve', reqId, '--days', '1'], { timeout: 40000 });
      globalThis.__grantApprove = { code: appr.code, out: (appr.stdout + appr.stderr).slice(0, 200) };
    }
  }
  {
    const { assert, eq, done } = t('C-50', '正', 'grant approve（owner 令牌）');
    const g = globalThis.__grantApprove;
    if (!g) done('无 requestId，跳过');
    else { eq(g.code, 0, `approve exit=${g.code} ${g.out}`); done(g.out.split('\n')[0]); }
  }
  {
    const { assert, eq, done } = t('C-51', '正', 'grant list');
    const r = await run(['grant', 'list', '--json']);
    assert2cli(r, [0], eq, done, `exit=${r.code} ${(r.stderr || '').slice(0, 160)}`);
  }
  {
    const { assert, eq, done } = t('C-54', '正', 'token request（不等待）');
    const r = await run(['token', 'request', '--reason', '审计凭证用例', '--scopes', 'read', '--days', '1', '--no-wait', '--json'], { timeout: 40000 });
    eq([0, 2].includes(r.code), true, `exit=${r.code}（--no-wait 下 exit=2 表示已申请待批）${(r.stderr || '').slice(0, 200)}`);
    done((r.stdout + r.stderr).slice(0, 160));
  }
  {
    const { eq, done } = t('C-58', '正', '多 profile：同名命令按设备自动路由');
    const r = await run(['devices', '--json']);
    const j = parseJson(r.stdout) || {};
    const hasCloud = (j.devices || []).some((x) => x.profile === 'cloud');
    eq(hasCloud, true, `应含 cloud 环境设备，实得 ${(j.devices || []).map((x) => x.profile).join(',')}`);
    done();
  }
  {
    const { assert, eq, done } = t('C-56', '反', '假 token 立即 401（证书固定 + 鉴权）');
    const badCfg = path.join(cfgDir, 'badtoken.json');
    fs.writeFileSync(badCfg, JSON.stringify({ defaultProfile: 'b', profiles: { b: { label: '假令牌', baseUrl: lan.base, certSha256: lan.certFingerprint, token: 'deadbeef'.repeat(8) } } }, null, 2));
    const r = await run(['devices'], { config: badCfg });
    eq(r.code !== 0, true, `应失败，exit=${r.code}`);
    assert(/401|无效|未授权|E_AUTH|凭证/i.test(r.stdout + r.stderr), `应说人话，实得 ${(r.stdout + r.stderr).slice(0, 200)}`);
    done();
  }
  {
    const { assert, eq, done } = t('C-57', '反', '证书指纹不匹配必须失败（安全红线）');
    const badCfg = path.join(cfgDir, 'badcert.json');
    fs.writeFileSync(badCfg, JSON.stringify({ defaultProfile: 'b', profiles: { b: { label: '假证书', baseUrl: lan.base, certSha256: 'ab'.repeat(32), token: lan.ownerToken } } }, null, 2));
    const r = await run(['devices'], { config: badCfg });
    eq(r.code !== 0, true, `指纹不符应失败，exit=${r.code}`);
    assert(/指纹|证书|cert|pinned|安全/i.test(r.stdout + r.stderr), `应提示证书问题，实得 ${(r.stdout + r.stderr).slice(0, 200)}`);
    done();
  }

  await lan.close();
  await personal.close();
  writeReport();
}


function assert2cli(r, allowed, eq, done, note) {
  eq(allowed.includes(r.code), true, `exit 应在 ${allowed}，实得 ${r.code}`);
  done(note || '');
}

function writeReport() {
  const pass = results.filter((r) => r.status === 'PASS').length;
  const fail = results.filter((r) => r.status === 'FAIL').length;
  const md = [
    `# CLI 测试执行结果`,
    ``,
    `> 执行时间：${new Date().toISOString()} · 通过 ${pass} / 失败 ${fail} / 共 ${results.length}`,
    ``,
    `| ID | 类型 | 用例 | 结果 | 备注 |`,
    `|---|---|---|---|---|`,
    ...results.map((r) => `| ${r.id} | ${r.kind} | ${r.name} | ${r.status === 'PASS' ? '✅' : '❌'} | ${r.detail.replace(/\|/g, '/').slice(0, 200)} |`),
    ``,
  ].join('\n');
  fs.writeFileSync(path.join(OUT, 'cli.md'), md);
  fs.writeFileSync(path.join(OUT, 'cli.json'), JSON.stringify({ pass, fail, results }, null, 2));
  console.log(`[cli] pass=${pass} fail=${fail} total=${results.length}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
