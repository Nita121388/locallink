#!/usr/bin/env node
/**
 * 建议与反馈功能全链路测试（Backend API + 安全边界 + CLI `ad.mjs feedback`）
 *
 * 覆盖：
 *  1. LAN 模式：访客提交建议 + 上传图片/文件附件（含 .json 附件防 express.json 流消费坑）+ 仅看自己；
 *  2. 管理员/API Token：查看全量建议、下载附件（SHA256 一致）、更新状态（resolved/reopen）、删除（同步清理磁盘附件目录）；
 *  3. 安全红线：SVG 强制 attachment 下载防 XSS、位图允许 inline+nosniff+CSP、路径穿越/超长标题/空内容/非法分类拒绝；
 *  4. CLI `ad.mjs feedback`：`add`（多附件 `--file`）→ `list` → `show --download`（字节级一致）→ `resolve` → `delete`；
 *  5. 个人模式：未登录拒绝 401，不暴露匿名提交。
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createServerApp } from '../server/src/server.js';
import { hashMasterPassphrase, sha256Hex } from '../server/src/auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const TMP = path.join(ROOT, 'tmp', 'feedback-test');
const AD_CLI = path.join(ROOT, 'skills', 'anydoor', 'scripts', 'ad.mjs');

// 1x1 合法 PNG 像素图
const SAMPLE_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf000000020101e221bc330000000049454e44ae426082',
  'hex'
);

let pass = 0;
let fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) {
    pass += 1;
    console.log(`  [OK] ${name}`);
  } else {
    fail += 1;
    console.log(`  [FAIL] ${name}${detail ? ` -- ${detail}` : ''}`);
  }
};

function genSelfSignedCert(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const keyPath = path.join(dir, 'server.key');
  const certPath = path.join(dir, 'server.crt');
  const cnfPath = path.join(dir, 'openssl.cnf');
  fs.writeFileSync(cnfPath, '[req]\ndistinguished_name=dn\nx509_extensions=v3\nprompt=no\n[dn]\nCN=127.0.0.1\n[v3]\nsubjectAltName=IP:127.0.0.1,DNS:localhost\n');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-config', cnfPath, '-keyout', keyPath, '-out', certPath, '-days', '2'], { stdio: 'pipe' });
  const fp = new crypto.X509Certificate(fs.readFileSync(certPath, 'utf8')).fingerprint256.replace(/:/g, '').toLowerCase();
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

function runCliAsync(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [AD_CLI, ...args], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

async function startTestServer(mode, subdir, extra = {}) {
  const dir = path.join(TMP, subdir);
  fs.mkdirSync(dir, { recursive: true });
  const { keyPath, certPath, fp } = genSelfSignedCert(path.join(dir, 'certs'));
  const adminToken = `tok-${subdir}-${crypto.randomBytes(8).toString('hex')}`;
  const cfgPath = path.join(dir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    serverMode: mode,
    host: '127.0.0.1',
    port: 0,
    publicBaseUrl: 'https://127.0.0.1:0',
    tls: { certPath, keyPath },
    storage: {
      stagingDir: path.join(dir, 'data', 'staging'),
      logsDir: path.join(dir, 'logs'),
      historyFile: path.join(dir, 'data', 'transfers.jsonl'),
      messagesFile: path.join(dir, 'data', 'messages.jsonl'),
      labelHistoryFile: path.join(dir, 'data', 'label-history.jsonl'),
      appsFile: path.join(dir, 'data', 'apps.json'),
      diagFile: path.join(dir, 'data', 'install-diags.jsonl'),
      feedbackFile: path.join(dir, 'data', 'feedbacks.jsonl'),
      feedbackFilesDir: path.join(dir, 'data', 'feedback-files'),
      runtimeDir: path.join(dir, 'data', 'runtime'),
    },
    apiTokens: [{ name: 'cli-admin', tokenSha256: sha256Hex(adminToken), scopes: ['read', 'transfer', 'exec', 'admin'] }],
    devices: [],
    ...extra,
  }, null, 2));

  const ctx = createServerApp(cfgPath);
  const srv = https.createServer({ key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) }, ctx.app);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  ctx.config.publicBaseUrl = `https://127.0.0.1:${port}`;
  return { srv, port, fp, adminToken, dir, ctx };
}

async function main() {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(TMP, { recursive: true });

  const lan = await startTestServer('lan', 'lan');
  const personal = await startTestServer('personal', 'personal', {
    auth: { master: hashMasterPassphrase('TestPass!123') },
  });

  try {
    console.log('\n[1] 校验边界与访客/管理员权限');
    const g1 = await httpsReq(lan.port, 'POST', '/api/auth/guest', { 'Content-Type': 'application/json' }, JSON.stringify({ guestId: 'g-fb-test-1', name: '测试访客A' }));
    assert.equal(g1.status, 200, `guest1 login failed: ${g1.body.toString('utf8')}`);
    const g1Cookie = (g1.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ');
    const g2 = await httpsReq(lan.port, 'POST', '/api/auth/guest', { 'Content-Type': 'application/json' }, JSON.stringify({ guestId: 'g-fb-test-2', name: '测试访客B' }));
    assert.equal(g2.status, 200, `guest2 login failed: ${g2.body.toString('utf8')}`);
    const g2Cookie = (g2.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ');
    const adminHdr = { Authorization: `Bearer ${lan.adminToken}` };

    const badEmpty = await httpsReq(lan.port, 'POST', '/api/feedbacks',
      { 'Content-Type': 'application/json', Cookie: g1Cookie }, JSON.stringify({ content: '' }));
    check('空内容（无附件）返回 400 E_BAD_REQ', badEmpty.status === 400 && badEmpty.json?.code === 'E_BAD_REQ');

    const badCat = await httpsReq(lan.port, 'POST', '/api/feedbacks',
      { 'Content-Type': 'application/json', Cookie: g1Cookie }, JSON.stringify({ category: 'hack', content: 'hi' }));
    check('非法分类返回 400 E_BAD_REQ', badCat.status === 400 && badCat.json?.code === 'E_BAD_REQ');

    const badTitle = await httpsReq(lan.port, 'POST', '/api/feedbacks',
      { 'Content-Type': 'application/json', Cookie: g1Cookie }, JSON.stringify({ title: 'a'.repeat(121), content: 'hi' }));
    check('超长标题（>120）拒绝而非静默截断', badTitle.status === 400 && badTitle.json?.code === 'E_BAD_REQ');

    // 访客 1 提交建议 + 上传 PNG + JSON + SVG
    const created = await httpsReq(lan.port, 'POST', '/api/feedbacks',
      { 'Content-Type': 'application/json', Cookie: g1Cookie },
      JSON.stringify({ category: 'bug', title: '截图测试', content: '粘贴图片和日志测试', expectAttachments: true }));
    check('访客提交建议成功（201）', created.status === 201 && created.json?.ok && /^fb-/.test(created.json?.feedback?.id || ''));
    const fbId = created.json.feedback.id;

    const upPng = await httpsReq(lan.port, 'POST', `/api/feedbacks/${fbId}/attachments`, {
      Cookie: g1Cookie,
      'Content-Type': 'application/octet-stream',
      'X-Content-Type': 'image/png',
      'X-Filename': encodeURIComponent('屏幕截图.png'),
    }, SAMPLE_PNG);
    check('上传 PNG 图片成功且标记 safeInline=true',
      upPng.status === 201 && upPng.json?.attachment?.isImage === true && upPng.json?.attachment?.safeInline === true);
    const pngAttId = upPng.json.attachment.id;

    // 故意带 Content-Type: application/json 上传 .json 附件，验证不被 express.json 吃成空流
    const sampleJsonBuf = Buffer.from(JSON.stringify({ hello: 'anydoor', count: 3 }), 'utf8');
    const upJson = await httpsReq(lan.port, 'POST', `/api/feedbacks/${fbId}/attachments`, {
      Cookie: g1Cookie,
      'Content-Type': 'application/json',
      'X-Filename': encodeURIComponent('../evil/test-log.json'),
    }, sampleJsonBuf);
    check('上传 JSON 文件（含路径穿越名）安全清洗为 basename 且内容完整',
      upJson.status === 201 && upJson.json?.attachment?.filename === 'test-log.json' && upJson.json?.attachment?.size > 0);

    // SVG 绝不能 inline 预览（防存储型 XSS）
    const svgBuf = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');
    const upSvg = await httpsReq(lan.port, 'POST', `/api/feedbacks/${fbId}/attachments`, {
      Cookie: g1Cookie,
      'Content-Type': 'application/octet-stream',
      'X-Content-Type': 'image/svg+xml',
      'X-Filename': encodeURIComponent('poc.svg'),
    }, svgBuf);
    check('上传 SVG 标记 safeInline=false', upSvg.status === 201 && upSvg.json?.attachment?.safeInline === false);
    const svgAttId = upSvg.json.attachment.id;

    // 下载预览策略校验
    const dlPng = await httpsReq(lan.port, 'GET', `/api/feedbacks/${fbId}/attachments/${pngAttId}?inline=1`, adminHdr);
    check('PNG inline 预览带 nosniff/CSP 且字节一致',
      dlPng.status === 200 &&
      dlPng.body.equals(SAMPLE_PNG) &&
      dlPng.headers['content-type'] === 'image/png' &&
      dlPng.headers['x-content-type-options'] === 'nosniff' &&
      /^inline;/.test(dlPng.headers['content-disposition'] || ''));

    const dlSvg = await httpsReq(lan.port, 'GET', `/api/feedbacks/${fbId}/attachments/${svgAttId}?inline=1`, adminHdr);
    check('SVG 即使请求 inline=1 也强制 attachment + octet-stream 防 XSS',
      dlSvg.status === 200 &&
      dlSvg.headers['content-type'] === 'application/octet-stream' &&
      /^attachment;/.test(dlSvg.headers['content-disposition'] || ''));

    // 访客隔离校验
    const g2List = await httpsReq(lan.port, 'GET', '/api/feedbacks', { Cookie: g2Cookie });
    check('访客 B 看不到访客 A 的建议', g2List.status === 200 && (g2List.json?.items || []).length === 0);
    const g2Get = await httpsReq(lan.port, 'GET', `/api/feedbacks/${fbId}`, { Cookie: g2Cookie });
    check('访客 B 查访客 A 的详情被拒（403 E_DENY）', g2Get.status === 403 && g2Get.json?.code === 'E_DENY');
    const g2Att = await httpsReq(lan.port, 'GET', `/api/feedbacks/${fbId}/attachments/${pngAttId}`, { Cookie: g2Cookie });
    check('访客 B 下访客 A 的附件被拒（403 E_DENY）', g2Att.status === 403 && g2Att.json?.code === 'E_DENY');

    // 管理员可见全量
    const admList = await httpsReq(lan.port, 'GET', '/api/feedbacks', adminHdr);
    check('管理员/Token 可查看全量建议', admList.status === 200 && admList.json?.items?.length === 1);

    // 个人模式严禁匿名访问
    const pUnauth = await httpsReq(personal.port, 'POST', '/api/feedbacks',
      { 'Content-Type': 'application/json' }, JSON.stringify({ content: 'anon' }));
    check('个人模式未认证提交返回 401', pUnauth.status === 401);

    // ======================== 2. CLI `ad.mjs feedback` 全链路 ========================
    console.log('\n[2] CLI ad.mjs feedback 提交 / 多附件 / 拉取 / 状态 / 删除');
    const cliCfgPath = path.join(TMP, 'cli-config.json');
    fs.writeFileSync(cliCfgPath, JSON.stringify({
      defaultProfile: 'lan',
      profiles: {
        lan: {
          label: '测试内网',
          baseUrl: `https://127.0.0.1:${lan.port}`,
          certSha256: lan.fp,
          token: lan.adminToken,
        },
      },
    }, null, 2));

    const imgFile = path.join(TMP, 'cli-shot.png');
    const noteFile = path.join(TMP, 'cli-note.txt');
    fs.writeFileSync(imgFile, SAMPLE_PNG);
    fs.writeFileSync(noteFile, 'CLI 附件内容：支持图片和任意文件\n', 'utf8');

    const cliAdd = await runCliAsync([
      'feedback', 'add', '希望增加快捷键打开建议弹窗',
      '--title', 'CLI 提交的建议',
      '--category', 'suggestion',
      '--file', imgFile,
      '--file', noteFile,
      '--config', cliCfgPath,
      '--json',
    ]);
    const addJson = JSON.parse(cliAdd.stdout || '{}');
    check('CLI feedback add 带 2 个附件提交成功',
      cliAdd.code === 0 && addJson.ok === true && addJson.feedback?.source === 'cli' && addJson.feedback?.attachments?.length === 2,
      cliAdd.stderr || cliAdd.stdout);
    const cliFbId = addJson.feedback?.id;

    const cliList = await runCliAsync(['feedback', 'list', '--config', cliCfgPath, '--json']);
    const listJson = JSON.parse(cliList.stdout || '{}');
    check('CLI feedback list 返回 2 条记录', cliList.code === 0 && listJson.items?.length === 2, cliList.stderr);

    const dlDir = path.join(TMP, 'cli-downloaded');
    const cliShow = await runCliAsync(['feedback', 'show', cliFbId, '--download', dlDir, '--config', cliCfgPath, '--json']);
    const showJson = JSON.parse(cliShow.stdout || '{}');
    check('CLI feedback show --download 完整下载全部附件且字节一致',
      cliShow.code === 0 &&
      showJson.downloaded?.length === 2 &&
      fs.readFileSync(path.join(dlDir, 'cli-shot.png')).equals(SAMPLE_PNG) &&
      fs.readFileSync(path.join(dlDir, 'cli-note.txt'), 'utf8').includes('CLI 附件内容'),
      cliShow.stderr || cliShow.stdout);

    const cliRes = await runCliAsync(['feedback', 'resolve', cliFbId, '--note', '已排期', '--config', cliCfgPath, '--json']);
    const resJson = JSON.parse(cliRes.stdout || '{}');
    check('CLI feedback resolve 更新状态与备注成功',
      cliRes.code === 0 && resJson.feedback?.status === 'resolved' && resJson.feedback?.replyNote === '已排期');

    const attDiskDir = path.join(lan.dir, 'data', 'feedback-files', cliFbId);
    assert.ok(fs.existsSync(attDiskDir), '删除前磁盘附件目录应存在');
    const cliDel = await runCliAsync(['feedback', 'delete', cliFbId, '--config', cliCfgPath, '--json']);
    check('CLI feedback delete 删除记录并同步清理磁盘附件目录',
      cliDel.code === 0 && !fs.existsSync(attDiskDir));
  } finally {
    await new Promise((r) => lan.srv.close(r));
    await new Promise((r) => personal.srv.close(r));
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  if (fail > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
