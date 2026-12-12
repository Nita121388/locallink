/**
 * 内部 CA 分发验收（PRD 12-12-ca-install-ai-handoff / Step 1）
 *
 * 覆盖：
 *   M. caDistributor 模块单元：readCaCert（存在/缺失/损坏）、readScript（ps1/sh/非法 kind）
 *      —— 指纹必须是「小写无冒号 hex」，与 deploy/lib.sh cert_fp、agent pinnedCertSha256 同口径
 *   A. HTTP 契约（公开免登录）：/ca.crt 200 且指纹与文件一致 + Cache-Control: no-store；
 *      certs/ca.crt 缺失 → 404 E_NOFILE（不 500）；/ca/install-ca.ps1、/ca/install-ca.sh 200
 *
 * 用法：node tests/ca-distributor-test.mjs
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServerApp } from '../server/src/server.js';
import { caCertPathOf, readCaCert, readScript } from '../server/src/caDistributor.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const root = path.resolve(projectRoot, 'tmp', 'ca-distributor-test');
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

const sha256HexOfFile = (file) =>
  crypto
    .createHash('sha256')
    .update(new crypto.X509Certificate(fs.readFileSync(file)).raw)
    .digest('hex');

// ================================================================ M. 模块单元

console.log('\n== M. caDistributor 模块 ==');

const certDir = path.join(root, 'certs');
fs.mkdirSync(certDir, { recursive: true });
const cnf = path.join(root, 'openssl.cnf');
fs.writeFileSync(
  cnf,
  '[req]\ndistinguished_name=d\nx509_extensions=v\nprompt=no\n[d]\nCN=LocalLink Internal Root CA\n[v]\nbasicConstraints=critical,CA:TRUE\nsubjectKeyIdentifier=hash\n'
);
const caPath = path.join(certDir, 'ca.crt');
const caKey = path.join(certDir, 'ca.key');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '3650', '-keyout', caKey, '-out', caPath, '-config', cnf], { stdio: 'pipe' });
const serverCertPath = path.join(certDir, 'server.crt');
execFileSync(
  'openssl',
  ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '365', '-keyout', path.join(certDir, 'server.key'), '-out', serverCertPath, '-config', cnf],
  { stdio: 'pipe' }
);

const fakeConfig = { tls: { certPath: serverCertPath } };
check('caCertPathOf 取 server.crt 同目录的 ca.crt', caCertPathOf(fakeConfig) === path.join(certDir, 'ca.crt'));

const ca = readCaCert(fakeConfig);
check('readCaCert 读到 CA', !!ca && typeof ca.pem === 'string' && ca.pem.includes('BEGIN CERTIFICATE'));
check('readCaCert sha256 = 小写无冒号 hex（64 位）', !!ca && /^[0-9a-f]{64}$/.test(ca.sha256), ca && ca.sha256);
check('readCaCert sha256 与 openssl 计算一致', !!ca && ca.sha256 === sha256HexOfFile(caPath));
check('readCaCert subject 是 CA 的 CN', !!ca && /LocalLink Internal Root CA/.test(ca.subject), ca && ca.subject);
check('readCaCert notAfter 非空', !!ca && typeof ca.notAfter === 'string' && ca.notAfter.length > 0, ca && ca.notAfter);

const missingConfig = { tls: { certPath: path.join(root, 'nope', 'server.crt') } };
check('CA 文件缺失 → null（不抛）', readCaCert(missingConfig) === null);

const badDir = path.join(root, 'bad');
fs.mkdirSync(badDir, { recursive: true });
fs.writeFileSync(path.join(badDir, 'server.crt'), 'x');
fs.writeFileSync(path.join(badDir, 'ca.crt'), 'not a certificate\n');
check('CA 文件损坏 → null（端点回落 404，不 500）', readCaCert({ tls: { certPath: path.join(badDir, 'server.crt') } }) === null);

const ps1 = readScript('ps1');
const sh = readScript('sh');
check('readScript("ps1") 读到脚本', typeof ps1 === 'string' && ps1.length > 1000);
check('ps1 带 UTF-8 BOM（PowerShell 5.1 中文不截断）', typeof ps1 === 'string' && ps1.charCodeAt(0) === 0xfeff);
check('readScript("sh") 读到脚本', typeof sh === 'string' && sh.startsWith('#!'));
check('readScript 白名单外返回 null（防路径穿越）', readScript('../package.json') === null && readScript('PS1') === null);

// ================================================================ A. HTTP 契约

console.log('\n== A. HTTP 公开端点 ==');

const mkConfig = (name, port, withCa) => {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(serverCertPath, path.join(dir, 'server.crt'));
  fs.copyFileSync(path.join(certDir, 'server.key'), path.join(dir, 'server.key'));
  if (withCa) fs.copyFileSync(caPath, path.join(dir, 'ca.crt'));
  const cfgPath = path.join(dir, 'config.json');
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      host: '127.0.0.1',
      port,
      publicBaseUrl: `https://127.0.0.1:${port}`,
      tls: { certPath: path.join(dir, 'server.crt'), keyPath: path.join(dir, 'server.key') },
      storage: {
        stagingDir: path.join(dir, 'staging'),
        logsDir: path.join(dir, 'logs'),
        historyFile: path.join(dir, 'transfers.jsonl'),
        messagesFile: path.join(dir, 'messages.jsonl'),
        labelHistoryFile: path.join(dir, 'label-history.jsonl'),
      },
      devices: [],
    })
  );
  return cfgPath;
};

const start = async (cfgPath) => {
  const srv = createServerApp(cfgPath);
  await new Promise((r) => srv.httpsServer.listen(0, '127.0.0.1', r));
  return { srv, port: srv.httpsServer.address().port };
};

const agent = new https.Agent({ rejectUnauthorized: false });
const get = (port, pathname) =>
  new Promise((resolve, reject) => {
    const req = https.request({ method: 'GET', hostname: '127.0.0.1', port, path: pathname, agent }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () =>
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') })
      );
    });
    req.on('error', reject);
    req.end();
  });

const withCa = await start(mkConfig('with-ca', 0, true));
const withoutCa = await start(mkConfig('without-ca', 0, false));

try {
  // --- /ca.crt 正常态
  const r1 = await get(withCa.port, '/ca.crt');
  check('/ca.crt 200（免登录，不带 Cookie）', r1.status === 200, `status=${r1.status}`);
  check('/ca.crt Content-Type 是证书类型', /application\/x-x509-ca-cert/.test(r1.headers['content-type'] || ''), r1.headers['content-type']);
  check('/ca.crt Cache-Control: no-store（防旧 CA 缓存造成坑 3）', r1.headers['cache-control'] === 'no-store', r1.headers['cache-control']);
  let servedFp = '';
  try {
    servedFp = crypto
      .createHash('sha256')
      .update(new crypto.X509Certificate(r1.body).raw)
      .digest('hex');
  } catch (err) {
    servedFp = 'parse-error:' + err.message;
  }
  check('/ca.crt 正文是有效 CA 且指纹 == certs/ca.crt 指纹', servedFp === sha256HexOfFile(caPath), servedFp);
  check('/ca.crt 正文不含私钥材料', !/PRIVATE KEY/.test(r1.body));

  // --- 脚本分发
  const rPs1 = await get(withCa.port, '/ca/install-ca.ps1');
  check('/ca/install-ca.ps1 200', rPs1.status === 200, `status=${rPs1.status}`);
  check('ps1 响应 no-store + 文本类型', rPs1.headers['cache-control'] === 'no-store' && /text\/plain/.test(rPs1.headers['content-type'] || ''));
  check('ps1 响应正文与 deploy/install-ca.ps1 同源（首行 BOM + 关键标记）', rPs1.body.charCodeAt(0) === 0xfeff && rPs1.body.includes('LocalLink 内部 CA 一键安装'));
  check('ps1 正文不含 -EncodedCommand（CI 硬约束）', !/^-EncodedCommand/m.test(rPs1.body));

  const rSh = await get(withCa.port, '/ca/install-ca.sh');
  check('/ca/install-ca.sh 200', rSh.status === 200, `status=${rSh.status}`);
  check('sh 响应 no-store + shellscript 类型', rSh.headers['cache-control'] === 'no-store' && /x-shellscript/.test(rSh.headers['content-type'] || ''));
  check('sh 响应正文以 shebang 开头', rSh.body.startsWith('#!/usr/bin/env bash'));

  // --- /ca.crt 缺失态
  const r404 = await get(withoutCa.port, '/ca.crt');
  check('certs/ca.crt 缺失 → 404（不是 500）', r404.status === 404, `status=${r404.status}`);
  let body404 = null;
  try {
    body404 = JSON.parse(r404.body);
  } catch {
    body404 = null;
  }
  check('404 信封带 ok:false + code:E_NOFILE + 可读 msg', body404?.ok === false && body404?.code === 'E_NOFILE' && !!body404?.msg, r404.body.slice(0, 120));

  // --- 端点不泄露配置
  const rInfo = await get(withoutCa.port, '/api/server/info');
  check('/api/server/info 仍可用（未被打断）', rInfo.status === 200, `status=${rInfo.status}`);
} finally {
  withCa.srv.shutdown();
  withoutCa.srv.shutdown();
  agent.destroy();
}

fs.rmSync(root, { recursive: true, force: true });

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
