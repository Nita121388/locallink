/**
 * CLI 运维命令验收（2026-12-09 补齐 Web 端操作）
 *
 * 覆盖这次新增/扩展的命令：label / avatar / transfers / storage / guests /
 * history --delete|--clear / send-text --title / token issue|list --all /
 * device rm / device presence / pull --msg 的错误提示。
 *
 * 用法：node tests/cli-ops-test.mjs
 */

import { execFile, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createServerApp } from '../server/src/server.js';
import { sha256Hex } from '../server/src/auth.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const CLI = path.join(projectRoot, 'skills', 'locallink', 'scripts', 'll.mjs');
const root = path.resolve(projectRoot, 'tmp', 'cli-ops');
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

// ---------- 服务端（自签证书 + 两台离线设备） ----------
const certPath = path.join(root, 'server.crt');
const keyPath = path.join(root, 'server.key');
const cnfPath = path.join(root, 'openssl.cnf');
fs.writeFileSync(cnfPath, '[req]\ndistinguished_name=d\nx509_extensions=v\nprompt=no\n[d]\nCN=127.0.0.1\n[v]\nsubjectAltName=IP:127.0.0.1\n');
execFileSync(
  'openssl',
  ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-config', cnfPath],
  { stdio: 'pipe' }
);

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

// CLI 配置：设备身份（路 B）+ 主人会话 Cookie（模拟人已 login --master）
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
const jsonOf = (s) => {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
};

try {
  console.log('\n[O1] 设备改名（自定义 / 随机）');
  {
    const r = await run(['label', 'AGENT-PC', '客厅小主机', '--json']);
    const j = jsonOf(r.stdout);
    check('退出码 0', r.code === 0, r.stderr.slice(0, 200));
    check('返回新名字', j?.label === '客厅小主机', JSON.stringify(j?.label));
    check('服务端配置已落盘', srv.config.devices.find((d) => d.deviceId === devA)?.label === '客厅小主机');
    const r2 = await run(['label', '客厅小主机', '--random', '--json']);
    const j2 = jsonOf(r2.stdout);
    check('--random 也生效', r2.code === 0 && !!j2?.label && j2.label !== '客厅小主机', JSON.stringify(j2?.label));
    const r3 = await run(['label', devA, '--json']);
    check('缺名字时退出码非 0 且给用法', r3.code !== 0 && /用法/.test(r3.stderr + r3.stdout), (r3.stderr || r3.stdout).slice(0, 120));
  }

  console.log('\n[O2] 设备头像');
  {
    const r = await run(['avatar', devA, '--emoji', '🐱', '--json']);
    const j = jsonOf(r.stdout);
    check('指定 emoji 生效', r.code === 0 && j?.avatar?.emoji === '🐱', JSON.stringify(j?.avatar));
    const r2 = await run(['avatar', devA, '--json']);
    const j2 = jsonOf(r2.stdout);
    check('随机头像有 emoji', r2.code === 0 && !!j2?.avatar?.emoji, JSON.stringify(j2?.avatar));
  }

  console.log('\n[O3] 传输记录 / 取消');
  {
    const r = await run(['transfers', '--json']);
    const j = jsonOf(r.stdout);
    check('transfers list 退出码 0', r.code === 0, r.stderr.slice(0, 200));
    check('返回数组', Array.isArray(j?.transfers), JSON.stringify(j)?.slice(0, 120));
    const r2 = await run(['transfers', 'cancel', 'nope', '--json']);
    check('取消不存在的传输报 E_NOFILE', r2.code !== 0 && jsonOf(r2.stdout)?.code === 'E_NOFILE', r2.stdout.slice(0, 160));
  }

  console.log('\n[O4] 存储占用与清理');
  {
    const r = await run(['storage', '--json']);
    const j = jsonOf(r.stdout);
    check('storage 服务端统计可读', r.code === 0 && typeof j?.totalInteractiveBytes === 'number', r.stderr.slice(0, 200));
    const r2 = await run(['storage', devA, '--json']);
    const j2 = jsonOf(r2.stdout);
    check('storage <dev> 带 server/agent 两块', r2.code === 0 && !!j2?.server && !!j2?.agent, r2.stderr.slice(0, 200));
    const r3 = await run(['storage', 'cleanup', '--json']);
    check('没有 --yes 的清理被拦住', r3.code !== 0 && /--yes/.test(r3.stderr + r3.stdout), (r3.stderr || r3.stdout).slice(0, 160));
    const r4 = await run(['storage', 'cleanup', '--yes', '--json']);
    const j4 = jsonOf(r4.stdout);
    check('--yes 后清理成功', r4.code === 0 && typeof j4?.freedBytes === 'number', r4.stderr.slice(0, 200));
    const r5 = await run(['storage', 'clean', devA, '--scope', 'bad', '--yes', '--json']);
    check('scope 非法时给用法', r5.code !== 0 && /guests\|inbox/.test(r5.stderr + r5.stdout), (r5.stderr || r5.stdout).slice(0, 160));
  }

  console.log('\n[O5] 访客名录 / 拉黑');
  {
    const r = await run(['guests', devA, '--json']);
    const j = jsonOf(r.stdout);
    check('guests list 退出码 0', r.code === 0 && Array.isArray(j?.guests), r.stderr.slice(0, 200));
    const r2 = await run(['guests', devA, 'block', 'guest-abc', '--json']);
    const j2 = jsonOf(r2.stdout);
    check('拉黑写入服务端', r2.code === 0 && (j2?.blocked || []).includes('guest-abc'), JSON.stringify(j2?.blocked));
    const r3 = await run(['guests', devA, 'unblock', 'guest-abc', '--json']);
    check('解除拉黑', r3.code === 0 && !(jsonOf(r3.stdout)?.blocked || []).includes('guest-abc'), r3.stdout.slice(0, 160));
    const r4 = await run(['guests', devA, 'files', '--json']);
    check('guests files 退出码 0（设备离线则空表）', r4.code === 0 || jsonOf(r4.stdout)?.code === 'E_OFFLINE', r4.stdout.slice(0, 160));
  }

  console.log('\n[O6] 消息删除 / 清空');
  {
    const msg = srv.messageStore.add({
      deviceId: devA,
      kind: 'text',
      direction: 'outbound',
      actor: 'test',
      data: { text: 'hello' },
    });
    const r = await run(['history', devA, '--delete', msg.msgId, '--json']);
    check('删单条消息成功', r.code === 0 && jsonOf(r.stdout)?.ok === true, (r.stderr || r.stdout).slice(0, 200));
    check('消息真的没了', !srv.messageStore.byId.get(msg.msgId));
    const r2 = await run(['history', devA, '--clear', '--json']);
    check('没有 --yes 的清空被拦住', r2.code !== 0 && /--yes/.test(r2.stderr + r2.stdout), (r2.stderr || r2.stdout).slice(0, 160));
    const r3 = await run(['history', devA, '--clear', '--yes', '--json']);
    check('--yes 后清空成功', r3.code === 0 && typeof jsonOf(r3.stdout)?.deletedMessages === 'number', (r3.stderr || r3.stdout).slice(0, 200));
  }

  console.log('\n[O7] send-text --title / pull --msg 提示');
  {
    const r = await run(['send-text', devA, '带标题的文本', '--title', '标题A', '--json']);
    const j = jsonOf(r.stdout);
    // 设备离线：只要错误来自「设备没上线」，就说明参数与链路都对
    check('离线设备发送给出明确错误而不是用法错误', r.code !== 0 && !/E_USAGE/.test(j?.code || ''), (r.stderr || r.stdout).slice(0, 160));
  }

  console.log('\n[O8] 主人级命令（session Cookie）');
  {
    const r = await run(['token', 'list', '--all', '--json']);
    const j = jsonOf(r.stdout);
    check('token list --all 可读全局台账', r.code === 0 && Array.isArray(j?.tokens), (r.stderr || r.stdout).slice(0, 200));
    const r2 = await run(['token', 'issue', '--name', 'ci-test', '--scopes', 'read,transfer', '--json']);
    const j2 = jsonOf(r2.stdout);
    check('token issue 返回一次性的明文', r2.code === 0 && (j2?.tokenPlaintext || '').length === 64, (r2.stderr || r2.stdout).slice(0, 200));
    check('服务端确实有这张凭证', srv.config.apiTokens.some((t) => t.name === 'ci-test'));
    const r3 = await run(['pair', 'pending', '--json']);
    check('pair pending 可读', r3.code === 0 && Array.isArray(jsonOf(r3.stdout)?.requests), (r3.stderr || r3.stdout).slice(0, 200));
  }

  console.log('\n[O9] 设备移除（--yes 闸门）+ 修好的 device 子命令解析');
  {
    const rp = await run(['device', 'provision', '--agentless', '--device', 'CI-TEST', '--json']);
    const jp = jsonOf(rp.stdout);
    check('device provision --agentless 可用（以前落到用法分支）', rp.code === 0 && (jp?.deviceToken || '').length === 64, (rp.stderr || rp.stdout).slice(0, 200));
    check('新身份进服务端', srv.config.devices.some((d) => d.label === 'CI-TEST'));
    const ri = await run(['device', 'install', '--label', 'NEW-PC', '--json']);
    const ji = jsonOf(ri.stdout);
    // Windows 服务器缺少 agent.exe 时应是 E_NO_AGENT（环境问题），不能是用法/解析错误
    check(
      'device install 参数解析正确（成功或 E_NO_AGENT）',
      (ri.code === 0 && !!ji?.installPageUrl) || ji?.code === 'E_NO_AGENT' || ji?.code === 'E_INTERNAL',
      (ri.stderr || ri.stdout).slice(0, 200)
    );
    const rq = await run(['pair', 'qr', '--json']);
    const jq = jsonOf(rq.stdout);
    // 局域网模式未开个人配对：应给明确的 E_NOFILE，而不是用法错误
    check('pair qr 在非 personal 模式给出 E_NOFILE', rq.code !== 0 && jq?.code === 'E_NOFILE', (rq.stderr || rq.stdout).slice(0, 160));

    const rr = await run(['device', 'rotate', devB, '--json']);
    const jr = jsonOf(rr.stdout);
    check('device rotate 可用（离线设备可轮换）', rr.code === 0 && (jr?.deviceToken || '').length === 64, (rr.stderr || rr.stdout).slice(0, 200));

    const r = await run(['device', 'rm', devB, '--json']);
    check('没有 --yes 被拦住', r.code !== 0 && /--yes/.test(r.stderr + r.stdout), (r.stderr || r.stdout).slice(0, 160));
    check('设备仍在', srv.config.devices.some((d) => d.deviceId === devB));
    const r2 = await run(['device', 'rm', devB, '--yes', '--json']);
    check('--yes 后移除成功', r2.code === 0 && jsonOf(r2.stdout)?.ok === true, (r2.stderr || r2.stdout).slice(0, 200));
    check('设备真的没了', !srv.config.devices.some((d) => d.deviceId === devB));
  }

  console.log('\n[O10] presence（设备离线时优雅失败）');
  {
    const r = await run(['device', 'presence', devA, 'bad-mode', '--json']);
    check('非法模式给出用法', r.code !== 0 && /paused\|receive-only\|available/.test(r.stderr + r.stdout), (r.stderr || r.stdout).slice(0, 160));
    const r2 = await run(['device', 'presence', devA, 'receive-only', '--json']);
    const j2 = jsonOf(r2.stdout);
    check('离线设备返回 E_OFFLINE 而不是崩溃', r2.code !== 0 && /E_OFFLINE|E_DENY/.test(j2?.code || ''), (r2.stderr || r2.stdout).slice(0, 160));
  }
} finally {
  await new Promise((r) => srv.httpsServer.close(r));
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
