/**
 * CLI `networks` 命令验收：一条命令列出本机 Agent 自报加入的设备网
 *
 * 用本地桩 /identity 模拟三种被控端，不依赖真实 Agent / 服务端 / 证书：
 *   - 新版 Agent：/identity 带 profiles 数组（一台机器可有多个网、多个实例）
 *   - 旧版 / 单网 agent-node：没有 profiles，退化为顶层单条
 *   - 同网多实例：按 baseUrl 去重（含尾斜杠差异）
 *
 * 覆盖：networks 人读输出 / networks --json 稳定结构 / 去重 / 无 Agent → E_NO_AGENT / --help 列出命令 / 无配置文件仍可跑
 *
 * 用法：node tests/networks-cli-test.mjs
 */

import { execFile } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(__dirname, '..', 'skills', 'locallink', 'scripts', 'll.mjs');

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

const jsonOf = (text) => {
  try {
    return JSON.parse(String(text || '').trim());
  } catch {
    return null;
  }
};

/** 桩：模拟一个本机 Agent 的 /identity（只测 networks，不需要 /local/*） */
function startStub({ port, payload }) {
  const server = http.createServer((req, res) => {
    if (req.url === '/identity') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ hostname: 'STUB-PC', platform: 'windows', agentVer: '0.1.0', webLoginKey: 'k-' + port, identityPort: port, ...payload }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, msg: 'not found' }));
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({ server })));
}

const run = async (args, env = {}) => {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], {
      env: { ...process.env, ...env },
      timeout: 30000,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code === undefined ? 1 : err.code, stdout: err.stdout || '', stderr: err.stderr || '' };
  }
};

const P_WIN = 18151; // 新版 Agent：多条 profiles
const P_NODE = 18152; // 旧版 / 单网：没有 profiles
const P_DUP = 18153; // 同网第二实例，baseUrl 多一个尾斜杠 → 应被去重
const P_EMPTY = 18159;

const win = await startStub({
  port: P_WIN,
  payload: {
    deviceId: 'dev-win-1',
    profile: 'default',
    baseUrl: 'https://a.test:8100',
    profiles: [
      { profile: 'default', baseUrl: 'https://a.test:8100', deviceId: 'dev-win-1' },
      { profile: 'default', baseUrl: 'https://b.test:8100', deviceId: 'dev-win-2' },
    ],
  },
});
const node = await startStub({
  port: P_NODE,
  payload: { deviceId: 'dev-node-1', profile: 'personal', baseUrl: 'https://c.test:8100' },
});
const dup = await startStub({
  port: P_DUP,
  payload: {
    deviceId: 'dev-win-1',
    profile: 'default',
    baseUrl: 'https://a.test:8100',
    profiles: [{ profile: 'default', baseUrl: 'https://a.test:8100/', deviceId: 'dev-win-1' }],
  },
});

const allPorts = { LOCALLINK_IDENTITY_PORTS: `${P_WIN},${P_NODE},${P_DUP}` };

try {
  console.log('\n[N1] networks --json：聚合 profiles 数组 + 旧版顶层单条 + 按 baseUrl 去重');
  {
    const r = await run(['networks', '--json'], allPorts);
    const j = jsonOf(r.stdout);
    const nets = j?.networks || [];
    check('exit=0 且 ok:true', r.code === 0 && j?.ok === true, `exit=${r.code} ${r.stdout.slice(0, 200)}`);
    check('3 个网（同网两实例去重后）', nets.length === 3, JSON.stringify(nets.map((n) => n.baseUrl)));
    check(
      'a.test 只出现一次且尾斜杠被规范掉',
      nets.filter((n) => n.baseUrl === 'https://a.test:8100').length === 1,
      JSON.stringify(nets.map((n) => n.baseUrl))
    );
    check('每条含 profile/baseUrl/deviceId/label/identityPort', nets.every((n) => n.profile && n.baseUrl && n.deviceId && n.label && Number(n.identityPort) > 0), JSON.stringify(nets).slice(0, 300));
    check(
      '旧版单网的 profile 从顶层取到',
      nets.some((n) => n.baseUrl === 'https://c.test:8100' && n.profile === 'personal'),
      JSON.stringify(nets.map((n) => `${n.profile}@${n.baseUrl}`))
    );
  }

  console.log('\n[N2] networks（人读输出）');
  {
    const r = await run(['networks'], allPorts);
    check('exit=0 且报出网数', r.code === 0 && r.stdout.includes('本机加入 3 个设备网'), `${r.code} ${r.stdout.slice(0, 200)}`);
    check('每行带 profile 名与 baseUrl', r.stdout.includes('default') && r.stdout.includes('https://a.test:8100') && r.stdout.includes('https://c.test:8100'), r.stdout.slice(0, 240));
  }

  console.log('\n[N3] 无 Agent → E_NO_AGENT');
  {
    const r = await run(['networks'], { LOCALLINK_IDENTITY_PORTS: String(P_EMPTY) });
    check('非 0 退出且提示本机组件', r.code === 1 && /本机没有正在运行的本机组件/.test(r.stderr), `${r.code} ${r.stderr.slice(0, 200)}`);
  }
  {
    const r = await run(['networks', '--json'], { LOCALLINK_IDENTITY_PORTS: String(P_EMPTY) });
    const j = jsonOf(r.stdout);
    check('--json 时 ok:false + code=E_NO_AGENT', r.code === 1 && j?.ok === false && j?.code === 'E_NO_AGENT', `${r.code} ${r.stdout.slice(0, 160)}`);
  }

  console.log('\n[N4] --help 列出 networks 命令');
  {
    const r = await run(['--help']);
    check('help 含 networks 行', r.code === 0 && /^\s+networks\s+/m.test(r.stdout), r.stdout.slice(0, 300));
  }

  console.log('\n[N5] 无 ~/.locallink/config.json 也能跑（localOnly 分支回归）');
  {
    const r = await run(['networks', '--json'], {
      ...allPorts,
      // 指向一个必定不存在的路径（不写任何文件）：仅验证 localOnly 分支不被配置文件缺失卡住
      LOCALLINK_CONFIG: path.resolve(__dirname, '..', 'tmp', `no-such-config-${Date.now()}.json`),
    });
    const j = jsonOf(r.stdout);
    check('配置缺失时 networks 仍 exit=0 且输出网', r.code === 0 && (j?.networks || []).length === 3, `${r.code} ${r.stdout.slice(0, 200)}`);
  }
} finally {
  win.server.close();
  node.server.close();
  dup.server.close();
}

console.log(`\n设备网 CLI 验收：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
