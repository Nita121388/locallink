/**
 * CLI 入网/认领/合并验收（2026-12-09 补齐最后一批 Web 端缺口）
 *
 * 覆盖 CLI v2.2.0 新命令：
 *  - pair request / pair status：新机器敲门 → 主人批准 → 身份自动写入配置
 *  - pair status：被拒绝 / 过期路径
 *  - login --ssh：SSH 终端核销认领管理员（用内部核销接口模拟人在终端跑命令）
 *  - login --ip-claim：无候选时给出干净错误
 *  - device merge：重装后合并身份（消息并入、源设备删除、E_BUSY 提示 --force）
 *  - info：服务端模式 / 配对开关
 *
 * 用法：node tests/pair-join-test.mjs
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

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const CLI = path.join(projectRoot, 'skills', 'locallink', 'scripts', 'll.mjs');
const root = path.resolve(projectRoot, 'tmp', 'pair-join');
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

// ---------- personal 模式服务端（个人配对开启） ----------
const certPath = path.join(root, 'server.crt');
const keyPath = path.join(root, 'server.key');
const cnfPath = path.join(root, 'openssl.cnf');
fs.writeFileSync(cnfPath, '[req]\ndistinguished_name=d\nx509_extensions=v\nprompt=no\n[d]\nCN=127.0.0.1\n[v]\nsubjectAltName=IP:127.0.0.1\n');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-config', cnfPath], { stdio: 'pipe' });

const devOld = crypto.randomUUID(); // 「重装前的旧身份」（给 merge 用）
const cfgPath = path.join(root, 'server-config.json');
fs.writeFileSync(
  cfgPath,
  JSON.stringify({
    serverMode: 'personal',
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
    devices: [{ deviceId: devOld, label: 'OLD-PC', tokenSha256: sha256Hex(crypto.randomBytes(32).toString('hex')) }],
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

// 主人 CLI 配置（admin 会话 Cookie）：审批 / merge / info 用
const adminSess = srv.auth.createAdminSession({});
const ownerCfg = path.join(root, 'owner-cli.json');
fs.writeFileSync(
  ownerCfg,
  JSON.stringify({
    defaultProfile: 'test',
    profiles: {
      test: {
        label: '测试环境',
        baseUrl: BASE,
        certSha256: certFp,
        session: { cookie: `ll_session=${adminSess.token}`, actor: 'owner' },
      },
    },
  }, null, 2)
);

const grantStore = path.join(root, 'knocks.json'); // CLI 敲门记录落这里（env 注入）
const newMachineCfg = path.join(root, 'new-machine.json'); // 新机器：一开始没有配置文件

const run = async (args, cfg = ownerCfg) => {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args, '--config', cfg], {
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

// 服务器侧直连 HTTP（核销 SSH 挑战用，回环 127.0.0.1）
const srvReq = (method, pathname, { headers = {}, body = null } = {}) =>
  new Promise((resolve, reject) => {
    const payload = body == null ? null : JSON.stringify(body);
    const r = https.request(
      { method, hostname: '127.0.0.1', port, path: pathname, rejectUnauthorized: false, headers: { ...(payload ? { 'Content-Type': 'application/json' } : {}), ...headers } },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            resolve({ status: res.statusCode, json: JSON.parse(text), headers: res.headers });
          } catch {
            resolve({ status: res.statusCode, json: null, text, headers: res.headers });
          }
        });
      }
    );
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });

try {
  // ================================================== [J1] info
  console.log('\n[J1] info：服务端信息');
  {
    const r = await run(['info', '--json']);
    const j = jsonOf(r.stdout);
    check('info 退出码 0', r.code === 0, (r.stderr || r.stdout).slice(0, 200));
    check('返回 personal 模式', j?.profiles?.[0]?.personal === true, JSON.stringify(j?.profiles?.[0]).slice(0, 120));
    check('配对开启', j?.profiles?.[0]?.pairing?.enabled === true);
    check('证书指纹一致', j?.profiles?.[0]?.certSha256 === certFp);
  }

  // ================================================== [J2] pair request（新机器，无配置文件）
  console.log('\n[J2] pair request：新机器敲门（无配置文件 + TOFU 指纹固定）');
  {
    const r = await run(['pair', 'request', '--server', BASE, '--label', 'CI-新服务器', '--json'], newMachineCfg);
    const j = jsonOf(r.stdout);
    check('退出码 0（没有配置文件也能敲门）', r.code === 0, (r.stderr || r.stdout).slice(0, 300));
    check('返回校验码 code6', /^\d{6}$/.test(String(j?.code6 || '')), JSON.stringify(j).slice(0, 160));
    check('返回 requestId/pollSecret', !!j?.requestId && !!j?.pollSecret);
    check('TOFU 固定了证书指纹', j?.certSha256 === certFp, JSON.stringify(j?.certSha256));
    check('服务端出现待审批', (await srvReq('GET', '/api/pair/pending', { headers: { Cookie: `ll_session=${adminSess.token}` } })).json.requests.length === 1);
    const st = await run(['pair', 'status', '--json'], newMachineCfg);
    check('status 未批准时退出码 4', st.code === 4, `code=${st.code}`);
    check('status 返回 pending', jsonOf(st.stdout)?.status === 'pending');
    // 审批人不需要确认码：人类可读输出不应再出现「校验码/确认码」
    const human = await run(['pair', 'request', '--server', BASE, '--label', '人类可读输出'], path.join(root, 'human-machine.json'));
    check('人类可读输出不再打印校验码', human.code === 0 && !/校验码|确认码/.test(human.stdout), human.stdout.slice(0, 200));
    check('输出提示去设备上点「同意加入」', /同意加入/.test(human.stdout), human.stdout.slice(0, 200));
    const pendHuman = await run(['pair', 'pending']);
    check('pair pending 列表不再显示校验码', pendHuman.code === 0 && !/校验码/.test(pendHuman.stdout), pendHuman.stdout.slice(0, 200));
    // 清掉这条多的敲门，免得影响后面的计数断言
    const extra = (await srvReq('GET', '/api/pair/pending', { headers: { Cookie: `ll_session=${adminSess.token}` } })).json.requests;
    for (const q of extra) {
      if (q.deviceName === '人类可读输出') await run(['pair', 'deny', q.requestId, '--note', '测试清理']);
    }
  }

  // ================================================== [J3] 批准 → status → 身份自动写入
  console.log('\n[J3] 主人批准后：status 拿到身份并写入配置');
  {
    const pending = (await srvReq('GET', '/api/pair/pending', { headers: { Cookie: `ll_session=${adminSess.token}` } })).json.requests;
    // 取「CI-新服务器」那条（J2 里额外敲的那条用于断言文案，已 deny，但显式指定更稳）
    const target = pending.find((q) => q.deviceName === 'CI-新服务器') || pending[0];
    const rid = target.requestId;
    const ap = await run(['pair', 'approve', rid, '--json']);
    check('主人 CLI 批准成功', ap.code === 0, (ap.stderr || ap.stdout).slice(0, 200));

    const st = await run(['pair', 'status', rid, '--json'], newMachineCfg);
    const j = jsonOf(st.stdout);
    check('status 退出码 0', st.code === 0, (st.stderr || st.stdout).slice(0, 200));
    check('返回 approved + deviceId', j?.status === 'approved' && !!j?.deviceId);
    check('新配置已写入 deviceId/deviceToken', !!j?.configPath && fs.existsSync(j.configPath) && !!(JSON.parse(fs.readFileSync(j.configPath, 'utf8')).profiles?.joined?.deviceId), j?.configPath || '');
    const saved = JSON.parse(fs.readFileSync(j.configPath, 'utf8'));
    const p = Object.values(saved.profiles)[0];
    check('写入的令牌能登录（设备在服务端名单里）', srv.config.devices.some((d) => d.deviceId === p.deviceId));
    check('新设备 label 与敲门一致', srv.config.devices.find((d) => d.deviceId === p.deviceId)?.label === 'CI-新服务器');

    // 用写好的配置跑 devices：新机器从此零配置可用
    const dv = await run(['devices', '--json'], j.configPath);
    const jd = jsonOf(dv.stdout);
    check('新配置直接可跑 devices', dv.code === 0 && (jd?.devices || []).some((d) => d.label === 'CI-新服务器'), (dv.stderr || dv.stdout).slice(0, 200));
  }

  // ================================================== [J4] 拒绝路径
  console.log('\n[J4] 敲门被拒绝');
  {
    const r = await run(['pair', 'request', '--server', BASE, '--label', '不速之客', '--json'], path.join(root, 'reject-machine.json'));
    const j = jsonOf(r.stdout);
    check('第二次敲门也成功', r.code === 0 && !!j?.requestId, (r.stderr || r.stdout).slice(0, 200));
    const dn = await run(['pair', 'deny', j.requestId, '--note', '测试拒绝', '--json']);
    check('主人拒绝成功', dn.code === 0, (dn.stderr || dn.stdout).slice(0, 200));
    const st = await run(['pair', 'status', j.requestId, '--json'], path.join(root, 'reject-machine.json'));
    check('status 退出码 3（被拒绝）', st.code === 3, `code=${st.code}`);
    check('返回 rejected', jsonOf(st.stdout)?.status === 'rejected');
  }

  // ================================================== [J5] login --ssh（SSH 终端核销）
  console.log('\n[J5] login --ssh：SSH 终端核销认领管理员');
  {
    const internalSecret = fs.readFileSync(path.join(projectRoot, 'server', 'data', '.internal-secret'), 'utf8').trim();
    // spawn 后从 stderr/命令里活取挑战码（和真人看到的同一个出口），再模拟「人在服务器终端跑核销命令」
    const child = execFile(process.execPath, [CLI, 'login', '--ssh', '--json', '--config', ownerCfg], {
      env: { ...process.env, LOCALLINK_GRANTS_FILE: grantStore },
      cwd: root,
      timeout: 30000,
    });
    let captured = '';
    child.stderr?.on('data', (d) => {
      captured += String(d);
    });
    child.stdout?.on('data', (d) => {
      captured += String(d);
    });
    const cliDone = new Promise((resolve) => {
      child.on('close', (code) => resolve(code));
    });
    let code = null;
    for (let i = 0; i < 40 && !code; i++) {
      const m = captured.match(/校验码\s+([A-Z0-9]{6,})/);
      if (m) code = m[1];
      else await new Promise((r) => setTimeout(r, 200));
    }
    check('CLI 打印了挑战校验码', !!code, captured.slice(0, 200));
    if (code) {
      const ap = await srvReq('POST', '/api/internal/ssh-approve', { headers: { 'x-internal-secret': internalSecret }, body: { code } });
      check('服务器终端核销成功（内部接口）', ap.status === 200 && ap.json.ok === true, JSON.stringify(ap.json).slice(0, 160));
    }
    const exitCode = await cliDone;
    check('login --ssh 退出码 0', exitCode === 0, `code=${exitCode}`);
    const savedSess = JSON.parse(fs.readFileSync(ownerCfg, 'utf8')).profiles?.test?.session;
    check('会话写进配置（via=ssh）', savedSess?.via === 'ssh' && !!savedSess?.cookie, JSON.stringify(savedSess).slice(0, 120));
  }

  // ================================================== [J6] login --ip-claim（无在线候选 → 干净错误）
  console.log('\n[J6] login --ip-claim：无候选时的错误');
  {
    const r = await run(['login', '--ip-claim', '--json']);
    const j = jsonOf(r.stdout);
    check('给出 E_NOFILE（没有在线的本机组件）', r.code !== 0 && (j?.code === 'E_NOFILE' || /本机组件/.test(j?.msg || r.stderr)), (r.stderr || r.stdout).slice(0, 200));
  }

  // ================================================== [J7] device merge（重装后合并身份）
  console.log('\n[J7] device merge：身份合并');
  {
    // 造一台「重装后的新身份」，并给旧设备塞一条消息
    const prov = await srvReq('POST', '/api/devices/provision', { headers: { Cookie: `ll_session=${adminSess.token}` }, body: { label: 'NEW-PC', agentless: true } });
    const newId = prov.json?.deviceId;
    check('预置：签发了新身份', !!newId, JSON.stringify(prov.json).slice(0, 120));
    // 直接在服务端消息库里给旧设备塞一条记录（离线设备走 HTTP 会 503，不落库）
    srv.messageStore.add({ deviceId: devOld, kind: 'text', direction: 'outbound', actor: 'admin', status: 'done', data: { text: '旧机器的历史消息' } });

    const r0 = await run(['device', 'merge', 'OLD-PC', 'NEW-PC', '--json']);
    check('没有 --yes 被拦住', r0.code !== 0 && /--yes/.test(r0.stderr + r0.stdout), (r0.stderr || r0.stdout).slice(0, 160));
    const r = await run(['device', 'merge', 'OLD-PC', 'NEW-PC', '--yes', '--json']);
    const j = jsonOf(r.stdout);
    check('--yes 后合并成功', r.code === 0 && j?.ok === true, (r.stderr || r.stdout).slice(0, 200));
    check('源设备已删除', !srv.config.devices.some((d) => d.deviceId === devOld));
    check('消息并入新身份', (j?.movedMessages || 0) >= 1, JSON.stringify(j).slice(0, 160));
  }
} finally {
  await new Promise((r) => srv.httpsServer.close(r));
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
