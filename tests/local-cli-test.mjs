/**
 * CLI `local` 命令验收（本机组件档案 / 数据目录读写）
 *
 * 用本地桩服务模拟两种被控端，不依赖真实 Agent / 服务端 / 证书：
 *   - C# 版 AnyDoorAgent：/local/config 读 dataDir，POST 只认 dataDir（inbox 固定 <dataDir>\inbox）
 *   - agent-node：读 inboxDir（没有 dataDir 概念），POST 只认 inboxDir
 *
 * 覆盖：local info / local get-dir / local set-dir（含 --no-keep-old）/
 *       --device/--port 选实例 / 多实例不说清 → 报错列候选 / 本机无组件 → E_NO_AGENT
 *
 * 用法：node tests/local-cli-test.mjs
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

/** 桩：模拟一个本机 Agent（identity + /local/config） */
function startStub({ port, kind, deviceId, label, agentVer = '0.1.0', webLoginKey = 'k-' + port }) {
  const state = {
    kind, // 'win' | 'node'
    dataDir: kind === 'win' ? '/stub/data' : '',
    inboxDir: kind === 'win' ? '/stub/data/inbox' : '/stub/node-inbox',
    logsDir: '/stub/logs',
    installDir: kind === 'win' ? '/stub/install' : '/stub/node-install',
    configPath: kind === 'win' ? '/stub/install/config.json' : '/stub/node-agent/config.json',
    posts: [],
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const send = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };
    if (url.pathname === '/identity') {
      return send(200, {
        deviceId,
        hostname: label,
        label,
        platform: kind === 'win' ? 'windows' : 'linux',
        agentVer,
        webLoginKey,
        identityPort: port,
        profile: kind === 'node' ? 'personal' : 'default',
        baseUrl: 'https://example.test:8100',
      });
    }
    if (url.pathname === '/local/config' && req.method === 'GET') {
      if (req.headers['x-web-login-key'] !== webLoginKey) return send(403, { ok: false, msg: '本机凭据无效' });
      return send(
        200,
        kind === 'win'
          ? {
              ok: true,
              platform: 'windows',
              configPath: state.configPath,
              installDir: state.installDir,
              dataDir: state.dataDir,
              inboxDir: state.inboxDir,
              allowedRoots: [state.inboxDir],
              logsDir: state.logsDir,
            }
          : {
              ok: true,
              profile: 'personal',
              platform: 'linux',
              configPath: state.configPath,
              installDir: state.installDir,
              inboxDir: state.inboxDir,
              allowedRoots: [state.inboxDir],
              logsDir: state.logsDir,
            }
      );
    }
    if (url.pathname === '/local/config' && req.method === 'POST') {
      if (req.headers['x-web-login-key'] !== webLoginKey) return send(403, { ok: false, msg: '本机凭据无效' });
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        let parsed = {};
        try {
          parsed = JSON.parse(body || '{}');
        } catch {}
        state.posts.push(parsed);
        if (kind === 'win') {
          // 与 C# 组件同语义：只认 dataDir，inbox = <dataDir>\inbox（尾行 /inbox 自动剥一层）
          if (parsed.dataDir) {
            let d = String(parsed.dataDir).replace(/[\\/]+$/, '');
            if (/[\\/]inbox$/i.test(d)) d = d.replace(/[\\/]inbox$/i, '');
            state.dataDir = d;
            state.inboxDir = `${d}/inbox`;
          }
          return send(200, { ok: true, persisted: true, dataDir: state.dataDir, inboxDir: state.inboxDir, logsDir: state.logsDir });
        }
        if (parsed.inboxDir) state.inboxDir = String(parsed.inboxDir);
        return send(200, { ok: true, persisted: true, inboxDir: state.inboxDir, logsDir: state.logsDir });
      });
      return;
    }
    send(404, { ok: false, msg: 'not found' });
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({ server, state })));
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

const P_WIN = 18137;
const P_NODE = 18138;
const P_EMPTY = 18139;

const win = await startStub({ port: P_WIN, kind: 'win', deviceId: 'dev-win-1', label: 'WIN-PC' });
const node = await startStub({ port: P_NODE, kind: 'node', deviceId: 'dev-node-1', label: 'NODE-PC' });
const onlyWin = { LOCALLINK_IDENTITY_PORTS: String(P_WIN) };
const onlyNode = { LOCALLINK_IDENTITY_PORTS: String(P_NODE) };
const both = { LOCALLINK_IDENTITY_PORTS: `${P_WIN},${P_NODE}` };

try {
  console.log('\n[L1] local info（C# 版组件，无配置文件也能跑）');
  {
    const r = await run(['local', 'info', '--json'], onlyWin);
    const j = jsonOf(r.stdout);
    check('exit=0（不需要 ~/.locallink/config.json）', r.code === 0, `exit=${r.code} ${r.stderr.slice(0, 200)}`);
    check('agent=AnyDoorAgent + 版本', j?.agent === 'AnyDoorAgent' && j?.version === '0.1.0', JSON.stringify(j).slice(0, 160));
    check('返回安装位置', j?.installDir === '/stub/install', String(j?.installDir));
    check('返回数据目录与配置文件', j?.dataDir === '/stub/data' && /config\.json$/.test(j?.configPath || ''), `${j?.dataDir} / ${j?.configPath}`);
  }

  console.log('\n[L2] local get-dir（人读输出只有路径）');
  {
    const r = await run(['local', 'get-dir'], onlyWin);
    check('exit=0 且输出数据目录', r.code === 0 && r.stdout.trim() === '/stub/data', `${r.code} ${r.stdout.trim()}`);
  }

  console.log('\n[L3] local set-dir（C# 版：只发 dataDir，自动剥 tail inbox）');
  {
    const r = await run(['local', 'set-dir', '/new/data/inbox', '--json'], onlyWin);
    const j = jsonOf(r.stdout);
    const sent = win.state.posts.at(-1) || {};
    check('exit=0', r.code === 0, `exit=${r.code} ${r.stderr.slice(0, 200)}`);
    check('POST 只带 dataDir、不带 inboxDir', 'dataDir' in sent && !('inboxDir' in sent), JSON.stringify(sent));
    check('默认 keepOldInbox=true', sent.keepOldInbox === true, JSON.stringify(sent));
    check('新数据目录被剥掉尾行 inbox', j?.dataDir === '/new/data' && j?.inboxDir === '/new/data/inbox', JSON.stringify(j));
  }

  console.log('\n[L4] local set-dir --no-keep-old');
  {
    const r = await run(['local', 'set-dir', '/new/data2', '--no-keep-old', '--json'], onlyWin);
    const sent = win.state.posts.at(-1) || {};
    check('keepOldInbox=false', r.code === 0 && sent.keepOldInbox === false, `${JSON.stringify(sent)} exit=${r.code}`);
  }

  console.log('\n[L5] local info（agent-node 版：数据目录=收件目录）');
  {
    const r = await run(['local', 'info', '--json'], onlyNode);
    const j = jsonOf(r.stdout);
    check('agent=agent-node + profile', j?.agent === 'agent-node' && j?.profile === 'personal', JSON.stringify(j).slice(0, 160));
    check('数据目录取 inboxDir', j?.dataDir === '/stub/node-inbox', String(j?.dataDir));
  }

  console.log('\n[L6] local set-dir（agent-node 版：只发 inboxDir）');
  {
    const r = await run(['local', 'set-dir', '/srv/files/inbox', '--json'], onlyNode);
    const j = jsonOf(r.stdout);
    const sent = node.state.posts.at(-1) || {};
    check('POST 只带 inboxDir、不带 dataDir', 'inboxDir' in sent && !('dataDir' in sent), JSON.stringify(sent));
    check('返回新收件目录', r.code === 0 && j?.inboxDir === '/srv/files/inbox', JSON.stringify(j));
  }

  console.log('\n[L7] 多实例未指定 → 列候选要求 --device/--port');
  {
    const r = await run(['local', 'info', '--json'], both);
    check('非 0 退出', r.code !== 0, `exit=${r.code}`);
    check('提示用 --device / --port 且列出两个候选', /--device/.test(r.stdout) && r.stdout.includes('dev-win-1') && r.stdout.includes('dev-node-1'), r.stdout.slice(0, 240));
  }

  console.log('\n[L8] 多实例用 --device 选定');
  {
    const r = await run(['local', 'info', '--device', 'dev-node-1', '--json'], both);
    const j = jsonOf(r.stdout);
    check('选中 agent-node 实例', r.code === 0 && j?.agent === 'agent-node' && j?.deviceId === 'dev-node-1', JSON.stringify(j).slice(0, 140));
  }

  console.log('\n[L9] 多实例用 --port 选定');
  {
    const r = await run(['local', 'get-dir', '--port', String(P_WIN)], both);
    check('选中 C# 实例并输出其数据目录', r.code === 0 && r.stdout.trim() === '/new/data2', `${r.code} ${r.stdout.trim()}`);
  }

  console.log('\n[L10] 本机没有组件 → E_NO_AGENT');
  {
    const r = await run(['local', 'info', '--json'], { LOCALLINK_IDENTITY_PORTS: String(P_EMPTY) });
    const j = jsonOf(r.stdout);
    check('exit=1 且 code=E_NO_AGENT', r.code === 1 && j?.code === 'E_NO_AGENT', `${r.code} ${r.stdout.slice(0, 160)}`);
  }

  console.log('\n[L11] set-dir 缺参数 → 用法提示');
  {
    const r = await run(['local', 'set-dir', '--json'], onlyWin);
    const j = jsonOf(r.stdout);
    check('usage 错误（E_USAGE）', r.code !== 0 && j?.code === 'E_USAGE', `${r.code} ${r.stdout.slice(0, 160)}`);
  }
} finally {
  win.server.close();
  node.server.close();
}

console.log(`\n本机组件 CLI 验收：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
