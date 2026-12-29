#!/usr/bin/env node
/**
 * 干净机环境与运行时自举验收套件
 *
 * 覆盖：
 *  1. bundle.json 动态包含全部 agent-node/src/*.js（含 apps.js）+ 内联 ws，脱离仓库零 npm install 可加载；
 *  2. 服务端运行时分发器（白名单防穿越、一次性 token 鉴权、未缓存 404、已缓存流式 200 + HEAD + X-Content-SHA256）；
 *  3. 静态与语法硬门禁（PS 5.1 AST 解析、bash -n、禁 ServerCertificateValidationCallback / HttpClientHandler / EncodedCommand、.cmd 纯 ASCII、.ps1 UTF-8 BOM）；
 *  4. Windows PowerShell 5.1 实跑：C# AnyDoorBootPin 对自签 HTTPS 放行匹配指纹 + 拒绝错误指纹；
 *  5. Windows PowerShell 5.1 实跑：pairInstallPs1 全链路（校验指纹 → 拉 bundle → 落盘含 ws → 跳过 npm → 生成 ad.cmd）以及 SHA256 篡改拒绝。
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createServerApp } from '../server/src/server.js';
import { hashMasterPassphrase } from '../server/src/auth.js';
import { buildAgentNodeBundle, buildAgentNodeInstallSh } from '../server/src/agentNodePackager.js';
import { buildPairBundle, buildPairInstallSh, buildPairInstallPs1, buildPairInstallCmd } from '../server/src/pairPackager.js';
import { buildOnlineInstallPs1, buildSingleFileCmd } from '../server/src/agentPackager.js';
import { buildSkillInstallPs1, buildSkillInstallSh, buildSkillOneLiners } from '../server/src/skillPackager.js';
import { buildPsBootPinStatements } from '../server/src/installerCommon.js';
import { DEFAULT_RUNTIME_PACKAGES } from '../server/src/runtimeDistributor.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const TMP_ROOT = path.join(REPO_ROOT, 'tmp', 'installer-clean-env-test');

let pass = 0;
let fail = 0;

function check(name, cond, detail = '') {
  if (cond) {
    pass += 1;
    console.log(`  [OK] ${name}`);
  } else {
    fail += 1;
    console.log(`  [FAIL] ${name}${detail ? ` -- ${detail}` : ''}`);
  }
}

function findBash() {
  const cands = process.platform === 'win32'
    ? ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe']
    : ['/bin/bash', '/usr/bin/bash', '/bin/sh'];
  for (const c of cands) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function genSelfSignedCert(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const keyPath = path.join(dir, 'server.key');
  const certPath = path.join(dir, 'server.crt');
  const cnfPath = path.join(dir, 'openssl.cnf');
  fs.writeFileSync(cnfPath, [
    '[req]',
    'distinguished_name = dn',
    'x509_extensions = v3',
    'prompt = no',
    '[dn]',
    'CN = 127.0.0.1',
    '[v3]',
    'subjectAltName = IP:127.0.0.1,DNS:localhost',
    '',
  ].join('\n'));
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-config', cnfPath,
    '-keyout', keyPath, '-out', certPath,
    '-days', '2',
  ], { stdio: 'pipe' });
  const pem = fs.readFileSync(certPath, 'utf8');
  const fp = new crypto.X509Certificate(pem).fingerprint256.replace(/:/g, '').toLowerCase();
  return { keyPath, certPath, fp };
}

function httpsReq(port, method, reqPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers,
      rejectUnauthorized: false,
      agent: false,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString('utf8')); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, body: buf, json });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function assertPsSyntax(filePath) {
  const r = spawnSync('powershell', [
    '-NoProfile', '-Command',
    `$err=$null; [System.Management.Automation.Language.Parser]::ParseFile('${filePath.replace(/'/g, "''")}', [ref]$null, [ref]$err) | Out-Null; if($err.Count -gt 0){ Write-Error $err[0].Message; exit 1 }`,
  ], { encoding: 'utf8' });
  return { ok: r.status === 0, msg: (r.stderr || r.stdout || '').trim() };
}

/** 异步启动子进程（避免阻塞当前进程里跑着的 httpsServer 事件循环） */
function runCmdAsync(cmd, args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      resolve({ status: -1, stdout, stderr: stderr + '\n[TIMEOUT]' });
    }, options.timeoutMs || 60000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ status: code ?? -1, stdout, stderr });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ status: -1, stdout, stderr: err.message });
    });
  });
}

function stripPsComments(text) {
  return text
    .split(/\r?\n/)
    .filter((l) => !/^\s*#/.test(l))
    .join('\n');
}

async function run() {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  fs.mkdirSync(TMP_ROOT, { recursive: true });

  const certDir = path.join(TMP_ROOT, 'certs');
  const { keyPath, certPath, fp } = genSelfSignedCert(certDir);

  const runtimeDir = path.join(TMP_ROOT, 'runtime');
  fs.mkdirSync(runtimeDir, { recursive: true });

  // ======================== 1. Bundle 完整性 + 离线零 npm install 加载 ========================
  console.log('\n[1] Bundle 动态收集与离线零 npm 加载');
  const fakeConfig = {
    publicBaseUrl: 'https://127.0.0.1:8443',
    tls: { certPath, keyPath },
    storage: { runtimeDir },
    __certSha256: fp,
  };
  const fakeSess = { deviceId: 'dev-1', deviceToken: 'tok-1', label: 'CleanPC', platform: 'windows' };
  const expectedSrcFiles = fs
    .readdirSync(path.join(REPO_ROOT, 'agent-node', 'src'))
    .filter((f) => f.endsWith('.js'))
    .map((f) => `agent-node/src/${f}`);

  const pairBundle = buildPairBundle({ config: fakeConfig, sess: fakeSess, installToken: 'itok-1' });
  const lanBundle = buildAgentNodeBundle({ config: fakeConfig, sess: fakeSess });

  const pairPaths = new Set(pairBundle.files.map((f) => f.path));
  const lanPaths = new Set(lanBundle.files.map((f) => f.path));

  check('pairBundle 包含全部 agent-node/src/*.js（含 apps.js）', expectedSrcFiles.every((p) => pairPaths.has(p)),
    `missing: ${expectedSrcFiles.filter((p) => !pairPaths.has(p)).join(',')}`);
  check('lanBundle 包含全部 agent-node/src/*.js（含 apps.js）', expectedSrcFiles.every((p) => lanPaths.has(p)),
    `missing: ${expectedSrcFiles.filter((p) => !lanPaths.has(p)).join(',')}`);
  check('pairBundle 已内联 ws 依赖', pairBundle.wsBundled === true && pairPaths.has('agent-node/node_modules/ws/package.json') && pairPaths.has('agent-node/node_modules/ws/lib/websocket.js'));
  check('lanBundle 已内联 ws 依赖', lanBundle.wsBundled === true && lanPaths.has('agent-node/node_modules/ws/package.json') && lanPaths.has('agent-node/node_modules/ws/lib/websocket.js'));

  // 离线解包到全新空目录，不跑 npm install，直接 import agent.js 验证无缺模块
  const offlineDir = path.join(TMP_ROOT, 'offline-extract');
  for (const f of lanBundle.files) {
    const dest = path.join(offlineDir, f.path);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, f.content, 'utf8');
  }
  const agentModuleUrl = pathToFileURL(path.join(offlineDir, 'agent-node', 'src', 'agent.js')).href;
  const offlineImport = spawnSync(process.execPath, [
    '--input-type=module', '-e',
    `import { ProfileAgent } from ${JSON.stringify(agentModuleUrl)}; if (typeof ProfileAgent !== 'function') process.exit(2); console.log('IMPORT_OK');`,
  ], { cwd: offlineDir, encoding: 'utf8' });
  check('脱离仓库零 npm install 直接导入 agent.js 成功', offlineImport.status === 0 && offlineImport.stdout.includes('IMPORT_OK'),
    (offlineImport.stderr || offlineImport.stdout).trim());

  // ======================== 2. 静态与语法硬门禁 ========================
  console.log('\n[2] 全部安装脚本语法与安全硬约束');
  const pairPs1 = buildPairInstallPs1({ config: fakeConfig, sess: fakeSess, installToken: 'itok-1' });
  const pairCmd = buildPairInstallCmd({ config: fakeConfig, installToken: 'itok-1' });
  const pairSh = buildPairInstallSh({ config: fakeConfig, sess: fakeSess, installToken: 'itok-1' });
  const lanSh = buildAgentNodeInstallSh({ config: fakeConfig, setupToken: 'stok-1', sess: fakeSess });
  const { scriptBuffer: onlinePs1Buf } = buildOnlineInstallPs1({
    config: fakeConfig,
    setupToken: 'stok-1',
    deviceId: 'dev-1',
    deviceToken: 'tok-1',
    label: 'Lab-PC',
  });
  const onlinePs1 = onlinePs1Buf.toString('utf8');
  const { cmdBuffer: lanCmdBuf, psOneLiner: lanOneLiner } = buildSingleFileCmd({
    config: fakeConfig,
    setupToken: 'stok-1',
    label: 'Lab-PC',
  });
  const lanCmd = lanCmdBuf.toString('ascii');
  const skillPs1Buf = buildSkillInstallPs1({ config: fakeConfig, token: 'api-tok', setupToken: 'sktok-1' });
  const skillPs1 = skillPs1Buf.toString('utf8');
  const skillSh = buildSkillInstallSh({ config: fakeConfig, token: 'api-tok', setupToken: 'sktok-1' });
  const { psOneLiner: skillOneLiner } = buildSkillOneLiners({ config: fakeConfig, setupToken: 'sktok-1' });

  check('pairInstallPs1 带 UTF-8 BOM', pairPs1.charCodeAt(0) === 0xfeff);
  check('onlineInstallPs1 带 UTF-8 BOM', onlinePs1Buf[0] === 0xef && onlinePs1Buf[1] === 0xbb && onlinePs1Buf[2] === 0xbf);
  check('skillInstallPs1 带 UTF-8 BOM', skillPs1Buf[0] === 0xef && skillPs1Buf[1] === 0xbb && skillPs1Buf[2] === 0xbf);

  const allPsAndCmd = [
    ['pairInstallPs1', pairPs1],
    ['pairInstallCmd', pairCmd],
    ['onlineInstallPs1', onlinePs1],
    ['lanInstallCmd', lanCmd],
    ['lanOneLiner', lanOneLiner],
    ['skillInstallPs1', skillPs1],
    ['skillOneLiner', skillOneLiner],
  ];
  for (const [name, content] of allPsAndCmd) {
    const codeOnly = stripPsComments(content);
    check(`${name} 不含 ServerCertificateValidationCallback`, !/ServerCertificateValidationCallback/.test(codeOnly));
    check(`${name} 不含 HttpClientHandler`, !/HttpClientHandler/.test(codeOnly));
    check(`${name} 不含 EncodedCommand`, !/EncodedCommand/i.test(codeOnly));
  }
  check('pairInstallCmd 纯 ASCII', ![...pairCmd].some((c) => c.charCodeAt(0) > 0x7f));
  check('lanInstallCmd 纯 ASCII', ![...lanCmd].some((c) => c.charCodeAt(0) > 0x7f));
  check('onlineInstallPs1 含 .NET >= 4.7.2 (461808) 预检', onlinePs1.includes('461808'));
  check('deploy/install-agent.ps1 含 .NET >= 4.7.2 (461808) 预检',
    fs.readFileSync(path.join(REPO_ROOT, 'deploy', 'install-agent.ps1'), 'utf8').includes('461808'));

  if (process.platform === 'win32') {
    const psFiles = [
      ['pairInstallPs1', Buffer.from(pairPs1, 'utf8')],
      ['onlineInstallPs1', onlinePs1Buf],
      ['skillInstallPs1', skillPs1Buf],
    ];
    for (const [name, buf] of psFiles) {
      const p = path.join(TMP_ROOT, `${name}.ps1`);
      fs.writeFileSync(p, buf);
      const r = assertPsSyntax(p);
      check(`PowerShell AST 语法合法: ${name}`, r.ok, r.msg);
    }
    const deployInst = assertPsSyntax(path.join(REPO_ROOT, 'deploy', 'install-agent.ps1'));
    check('PowerShell AST 语法合法: deploy/install-agent.ps1', deployInst.ok, deployInst.msg);
  }

  const bashBin = findBash();
  if (bashBin) {
    for (const [name, content] of [
      ['pairInstallSh', pairSh],
      ['agentNodeInstallSh', lanSh],
      ['skillInstallSh', skillSh],
    ]) {
      const p = path.join(TMP_ROOT, `${name}.sh`);
      fs.writeFileSync(p, content, 'utf8');
      const r = spawnSync(bashBin, ['-n', p], { encoding: 'utf8' });
      check(`bash -n 语法合法: ${name}`, r.status === 0, (r.stderr || '').trim());
    }
    const rLib = spawnSync(bashBin, ['-n', path.join(REPO_ROOT, 'deploy', 'lib.sh')], { encoding: 'utf8' });
    check('bash -n 语法合法: deploy/lib.sh', rLib.status === 0, (rLib.stderr || '').trim());
  }

  // ======================== 3. 服务端运行时分发路由 + 真机 PS 5.1 实跑 ========================
  console.log('\n[3] 服务端运行时缓存路由与 PowerShell 5.1 实跑验证');
  const adminToken = 'test-admin-token-' + crypto.randomBytes(8).toString('hex');
  const adminTokenSha = crypto.createHash('sha256').update(adminToken).digest('hex');

  // 准备一个轻量测试包放进 runtimeDir，用来验证服务端缓存下载 + SHA256 拒绝
  const winX64File = DEFAULT_RUNTIME_PACKAGES['win-x64'].filename;
  const fakeRuntimePayload = Buffer.from('NOT-A-REAL-NODE-ZIP-FOR-TAMPER-TEST');

  const cfgPath = path.join(TMP_ROOT, 'server-config.json');
  const srvConfig = {
    serverMode: 'personal',
    host: '127.0.0.1',
    port: 0,
    publicBaseUrl: 'https://127.0.0.1:0',
    tls: { certPath, keyPath },
    storage: {
      stagingDir: path.join(TMP_ROOT, 'data', 'staging'),
      logsDir: path.join(TMP_ROOT, 'logs'),
      historyFile: path.join(TMP_ROOT, 'data', 'transfers.jsonl'),
      messagesFile: path.join(TMP_ROOT, 'data', 'messages.jsonl'),
      labelHistoryFile: path.join(TMP_ROOT, 'data', 'label-history.jsonl'),
      appsFile: path.join(TMP_ROOT, 'data', 'apps.json'),
      diagFile: path.join(TMP_ROOT, 'data', 'install-diags.jsonl'),
      runtimeDir,
    },
    apiTokens: [{ name: 'test-admin', tokenSha256: adminTokenSha, scopes: ['read', 'transfer', 'exec', 'admin'] }],
    devices: [],
    auth: {
      master: hashMasterPassphrase('TestPass123!'),
    },
    pair: { requestTtlSec: 300, qrTtlSec: 300, installTokenTtlSec: 1800 },
    // 测试中把镜像置空，确保缺 Node 时只能走服务端缓存，不依赖外网
    runtime: {
      overrides: {
        'win-x64': { mirrorUrl: '', officialUrl: '' },
        'win-arm64': { mirrorUrl: '', officialUrl: '' },
      },
    },
  };
  fs.writeFileSync(cfgPath, JSON.stringify(srvConfig, null, 2));

  const appCtx = createServerApp(cfgPath);
  const httpsServer = https.createServer(
    { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) },
    appCtx.app
  );
  await new Promise((resolve) => httpsServer.listen(0, '127.0.0.1', resolve));
  const port = httpsServer.address().port;
  appCtx.config.publicBaseUrl = `https://127.0.0.1:${port}`;

  try {
    // 3.1 无效 token → 410
    const badPairRt = await httpsReq(port, 'GET', `/pair/bad-token/runtime/${winX64File}`);
    check('无效 pair token 访问运行时返回 410 E_EXPIRED', badPairRt.status === 410 && badPairRt.json?.code === 'E_EXPIRED');
    const badSetupRt = await httpsReq(port, 'GET', `/setup/bad-token/runtime/${winX64File}`);
    check('无效 setup token 访问运行时返回 410 E_EXPIRED', badSetupRt.status === 410 && badSetupRt.json?.code === 'E_EXPIRED');

    // 3.2 登录主人 + 敲门审批拿到一次性 installToken
    const loginRes = await httpsReq(port, 'POST', '/api/auth/master-login', { 'Content-Type': 'application/json' },
      JSON.stringify({ passphrase: 'TestPass123!' }));
    assert.equal(loginRes.status, 200, 'master login 应成功');
    const cookie = (loginRes.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ');

    const knock = await httpsReq(port, 'POST', '/api/pair/request', { 'Content-Type': 'application/json' },
      JSON.stringify({ label: 'CleanWin', platform: 'windows' }));
    assert.equal(knock.status, 200);
    const dec = await httpsReq(port, 'POST', `/api/pair/${knock.json.requestId}/decide`,
      { 'Content-Type': 'application/json', Cookie: cookie },
      JSON.stringify({ action: 'approve', label: 'CleanWin' }));
    assert.equal(dec.status, 200);
    const stat = await httpsReq(port, 'GET', `/api/pair/status/${knock.json.requestId}?pollSecret=${knock.json.pollSecret}`);
    assert.equal(stat.status, 200);
    const installToken = (stat.json.install.ps1Url.match(/\/pair\/([^/]+)\//) || [])[1];
    assert.ok(installToken, '应拿到有效 installToken');

    // 3.3 路径穿越与未缓存文件 → 404 E_NOFILE
    const trav = await httpsReq(port, 'GET', `/pair/${installToken}/runtime/..%2Fserver-config.json`);
    check('运行时路由拦截路径穿越（404 E_NOFILE）', trav.status === 404 && trav.json?.code === 'E_NOFILE');
    const uncached = await httpsReq(port, 'GET', `/pair/${installToken}/runtime/${winX64File}`);
    check('未缓存的运行时返回 404 E_NOFILE', uncached.status === 404 && uncached.json?.code === 'E_NOFILE');

    // 3.4 写入缓存文件后 → GET 200 + HEAD 200 + X-Content-SHA256
    fs.writeFileSync(path.join(runtimeDir, winX64File), fakeRuntimePayload);
    const cachedHead = await httpsReq(port, 'HEAD', `/pair/${installToken}/runtime/${winX64File}`);
    check('已缓存运行时 HEAD 返回 200 且带 Content-Length',
      cachedHead.status === 200 && Number(cachedHead.headers['content-length']) === fakeRuntimePayload.length);
    const cachedGet = await httpsReq(port, 'GET', `/pair/${installToken}/runtime/${winX64File}`);
    check('已缓存运行时 GET 返回 200 且内容一致',
      cachedGet.status === 200 && cachedGet.body.equals(fakeRuntimePayload) &&
      cachedGet.headers['x-content-sha256'] === DEFAULT_RUNTIME_PACKAGES['win-x64'].sha256);

    // 3.5 配对页面一行命令修复（不再使用不带 -k 的 iwr | iex 与 curl -fsSL）
    const pairPage = await httpsReq(port, 'GET', `/pair/${installToken}`);
    const pageHtml = pairPage.body.toString('utf8');
    check('配对页 Windows 引导命令使用 curl.exe -fsSk（不再用 iwr | iex）',
      pairPage.status === 200 && pageHtml.includes('curl.exe -fsSk') && !pageHtml.includes('| iex'));

    // 3.6 Windows PowerShell 5.1 实跑测试
    if (process.platform === 'win32') {
      // 3.6a AnyDoorBootPin 对自签证书：正确指纹放行、错误指纹拒绝
      const bootOkCmd = [
        `$fp='${fp}'`,
        ...buildPsBootPinStatements(),
        `$res=(New-Object Net.WebClient).DownloadString('https://127.0.0.1:${port}/api/health')`,
        `Write-Output $res`,
      ].join('; ');
      const bootOk = await runCmdAsync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', bootOkCmd]);
      check('PS 5.1 C# AnyDoorBootPin 匹配指纹放行自签 HTTPS',
        bootOk.status === 0 && bootOk.stdout.includes('"ok":true'),
        (bootOk.stderr || bootOk.stdout).trim());

      const wrongFp = '0'.repeat(64);
      const bootBadCmd = [
        `$fp='${wrongFp}'`,
        ...buildPsBootPinStatements(),
        `(New-Object Net.WebClient).DownloadString('https://127.0.0.1:${port}/api/health')`,
      ].join('; ');
      const bootBad = await runCmdAsync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', bootBadCmd]);
      check('PS 5.1 C# AnyDoorBootPin 拒绝错误指纹', bootBad.status !== 0);

      // 3.6b 从服务端拉取真实 pairInstallPs1 并落盘
      const livePs1Res = await httpsReq(port, 'GET', `/pair/${installToken}/install.ps1`);
      assert.equal(livePs1Res.status, 200);
      const livePs1Path = path.join(TMP_ROOT, 'live-pair-install.ps1');
      fs.writeFileSync(livePs1Path, livePs1Res.body);

      // 3.6c 模拟「系统无 Node + 服务端缓存包被篡改」：必须触发 SHA256 校验失败并拒绝安装
      const tamperInstallDir = path.join(TMP_ROOT, 'install-tamper');
      const tamperHome = path.join(TMP_ROOT, 'home-tamper');
      fs.mkdirSync(tamperHome, { recursive: true });
      const cleanPath = 'C:\\Windows\\System32;C:\\Windows;C:\\Windows\\System32\\WindowsPowerShell\\v1.0';
      const tamperRun = await runCmdAsync('powershell', [
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', livePs1Path,
        '-InstallDir', tamperInstallDir, '-NoPause', '-SkipBrowser', '-SkipTask',
      ], {
        env: { ...process.env, PATH: cleanPath, Path: cleanPath, USERPROFILE: tamperHome, LOCALAPPDATA: tamperInstallDir },
      });
      const tamperOut = `${tamperRun.stdout}\n${tamperRun.stderr}`;
      check('无 Node 干净机从服务端拉取篡改包时触发 SHA256 校验拒绝',
        tamperRun.status !== 0 && /SHA256/.test(tamperOut),
        tamperOut.trim().slice(-300));
      check('SHA256 失败后已删除脏包（不留残余）',
        !fs.existsSync(path.join(tamperInstallDir, 'runtime', winX64File)));

      // 3.6c-2 验证失败时自动把诊断报告上传到服务端，且可通过 API 拉回（含脱敏校验）
      const diagList = await httpsReq(port, 'GET', '/api/install-diags?limit=10', { Cookie: cookie });
      check('安装失败后诊断报告已自动上传到服务端',
        diagList.status === 200 && Array.isArray(diagList.json?.items) && diagList.json.items.length >= 1,
        JSON.stringify(diagList.json));
      const latestDiagId = diagList.json?.items?.[0]?.id;
      const diagFull = latestDiagId
        ? await httpsReq(port, 'GET', `/api/install-diags/${latestDiagId}`, { Cookie: cookie })
        : { status: 0, json: null };
      check('远程可拉取完整诊断报告且含 SHA256 失败上下文',
        diagFull.status === 200 && /SHA256/.test(diagFull.json?.diag?.report || ''));

      // 3.6c-3 个人模式关闭匿名 /api/diag/report（403 E_DENY）；带 token 的 /pair/:token/diag 脱敏敏感字段
      const anonDiag = await httpsReq(port, 'POST', '/api/diag/report',
        { 'Content-Type': 'text/plain' }, 'anonymous test');
      check('个人模式拒绝匿名 /api/diag/report（403 E_DENY）',
        anonDiag.status === 403 && anonDiag.json?.code === 'E_DENY');
      const secretReport = 'deviceToken="superSecretDeviceToken123456"\nAuthorization: Bearer mySecretApiToken987654\nerr=boom';
      const redactUp = await httpsReq(port, 'POST', `/pair/${installToken}/diag?source=test&stage=redact`,
        { 'Content-Type': 'text/plain' }, secretReport);
      const redactGet = redactUp.json?.id
        ? await httpsReq(port, 'GET', `/api/install-diags/${redactUp.json.id}`, { Cookie: cookie })
        : { status: 0, json: null };
      const storedText = redactGet.json?.diag?.report || '';
      check('诊断报告落盘前强制脱敏敏感令牌（不泄露明文 token）',
        redactUp.status === 200 && storedText.includes('[REDACTED]') &&
        !storedText.includes('superSecretDeviceToken123456') && !storedText.includes('mySecretApiToken987654'));

      // 3.6d 正常路径（系统有 Node 22）：完整执行 pairInstallPs1（跳过计划任务与弹浏览器）
      const okInstallDir = path.join(TMP_ROOT, 'install-ok');
      const okHome = path.join(TMP_ROOT, 'home-ok');
      fs.mkdirSync(okHome, { recursive: true });
      const okRun = await runCmdAsync('powershell', [
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', livePs1Path,
        '-InstallDir', okInstallDir, '-NoPause', '-SkipBrowser', '-SkipTask',
      ], {
        env: { ...process.env, USERPROFILE: okHome, LOCALAPPDATA: okInstallDir },
      });
      const okOut = `${okRun.stdout}\n${okRun.stderr}`;
      check('PS 5.1 实跑 pairInstallPs1 全链路成功（退出码 0）', okRun.status === 0, okOut.trim().slice(-400));
      check('安装落盘含 apps.js 与内联 ws（免 npm install）',
        fs.existsSync(path.join(okInstallDir, 'agent-node', 'src', 'apps.js')) &&
        fs.existsSync(path.join(okInstallDir, 'agent-node', 'node_modules', 'ws', 'package.json')));
      check('安装生成独立 CLI 包装脚本 .anydoor/bin/ad.cmd',
        fs.existsSync(path.join(okHome, '.anydoor', 'bin', 'ad.cmd')));
    }
  } finally {
    await new Promise((resolve) => httpsServer.close(resolve));
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  if (fail > 0) process.exit(1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
