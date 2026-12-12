/**
 * CLI 反向矩阵验收（任务 12-13-full-test-marathon P2）
 *
 * 覆盖（coverage-matrix §2「反向专项」）：
 *  U. 用法错误：未知命令 / 未知参数 / 缺参数 → exit 1 + 提示（--json 时 E_USAGE 信封）
 *  C. 连接性：不可达 profile / 未知 profile / 缺配置文件 → 非零退出 + 诚实文案
 *  D. 设备解析：不存在的设备名 → 未找到设备 + 非零退出
 *  S. 权限：只读 Token 做 exec/push/device rm → 403 E_DENY → **exit 3**（已确认的退出码契约）
 *  A. 凭证：过期 Token → 自动降级提示 + 非零退出（不静默当成功）
 *
 * 纯本地：自签证书 + createServerApp，不起 agent（离线/拒绝路径天然确定性）。
 * 用法：node tests/cli-matrix-test.mjs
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
const root = path.join(projectRoot, 'tmp', `cli-matrix-${process.pid}`);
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

// ---------- 服务端：一台离线设备 + 只读 Token ----------
const certPath = path.join(root, 'server.crt');
const keyPath = path.join(root, 'server.key');
const cnfPath = path.join(root, 'openssl.cnf');
fs.writeFileSync(cnfPath, '[req]\ndistinguished_name=d\nx509_extensions=v\nprompt=no\n[d]\nCN=127.0.0.1\n[v]\nsubjectAltName=IP:127.0.0.1\n');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-config', cnfPath], { stdio: 'pipe' });

const deviceId = crypto.randomUUID();
const deviceToken = crypto.randomBytes(32).toString('hex');
const readToken = crypto.randomBytes(32).toString('hex');
const expiredToken = crypto.randomBytes(32).toString('hex');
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
    devices: [{ deviceId, label: 'CLI-PC', tokenSha256: sha256Hex(deviceToken) }],
    apiTokens: [
      { name: 'cli-read', tokenSha256: sha256Hex(readToken), scopes: ['read'] },
      { name: 'cli-expired', tokenSha256: sha256Hex(expiredToken), scopes: ['read'], expiresAt: Date.now() - 1000 },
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

const cliCfg = path.join(root, 'cli-config.json');
fs.writeFileSync(cliCfg, JSON.stringify({ defaultProfile: 'test', profiles: { test: { label: '只读环境', baseUrl: BASE, certSha256: certFp, token: readToken, offlineCache: false, cacheDir: path.join(root, 'cache') } } }, null, 2));
// 过期/死环境单独配置：避免多 profile 聚合命令（devices 等）被它们的降级警告污染输出
const expiredCfg = path.join(root, 'cli-config-expired.json');
fs.writeFileSync(
  expiredCfg,
  JSON.stringify(
    { defaultProfile: 'expired', profiles: { expired: { label: '过期凭证环境', baseUrl: BASE, certSha256: certFp, token: expiredToken, offlineCache: false, cacheDir: path.join(root, 'cache2') } } },
    null,
    2
  )
);
const deadCfg = path.join(root, 'cli-config-dead.json');
fs.writeFileSync(
  deadCfg,
  JSON.stringify(
    { defaultProfile: 'dead', profiles: { dead: { label: '死环境', baseUrl: 'https://127.0.0.1:1', certSha256: certFp, token: readToken, offlineCache: false, cacheDir: path.join(root, 'cache3') } } },
    null,
    2
  )
);

const run = async (args, cfg = cliCfg) => {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...(cfg ? [...args, '--config', cfg] : args)], {
      env: { ...process.env, LOCALLINK_CONFIG: cfg || path.join(root, 'nope.json') },
      cwd: root,
      timeout: 60000,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code === undefined ? 1 : err.code, stdout: err.stdout || '', stderr: err.stderr || '' };
  }
};

try {
  console.log('\n[U] 用法错误 → exit 1 + 提示');
  {
    const noArgs = await run([]);
    check('无参数打印用法且 exit 1', noArgs.code === 1 && /用法|Usage|locallink/i.test(noArgs.stdout + noArgs.stderr), `${noArgs.code} ${(noArgs.stderr || noArgs.stdout).slice(0, 100)}`);

    const bogus = await run(['bogus-cmd', '--json']);
    const jb = jsonOf(bogus.stdout);
    check('未知命令 --json → ok:false code E_USAGE，exit 1', bogus.code === 1 && jb?.ok === false && jb?.code === 'E_USAGE', `${bogus.code} ${bogus.stdout.slice(0, 120)}`);

    const badFlag = await run(['devices', '--nope', '--json']);
    const jf = jsonOf(badFlag.stdout);
    check('未知参数 --json → E_USAGE，exit 1', badFlag.code === 1 && jf?.code === 'E_USAGE', `${badFlag.code} ${badFlag.stdout.slice(0, 120)}`);

    for (const [name, args, re] of [
      ['ls 缺设备名', ['ls'], /未指定设备|用法/],
      ['push 缺参数', ['push', 'CLI-PC'], /本地文件不存在|用法/],
      ['exec 缺脚本', ['exec', 'CLI-PC'], /用法/],
      ['label 缺新名字', ['label', 'CLI-PC'], /用法/],
      ['pull 缺远端路径', ['pull', 'CLI-PC'], /用法/],
      ['send-text 缺文本', ['send-text', 'CLI-PC'], /用法/],
    ]) {
      const r = await run(args);
      check(`${name} → 非零退出 + 指引性提示`, r.code !== 0 && re.test(r.stdout + r.stderr), `${r.code} ${(r.stderr || r.stdout).slice(0, 120)}`);
    }
  }

  console.log('\n[C] 连接 / 配置错误 → 非零退出 + 诚实文案');
  {
    // devices 是多 profile 聚合命令（不可达的环境只标注不报错），所以用单 profile 的 ls 验证连接性
    const dead = await run(['ls', 'CLI-PC'], deadCfg);
    check('不可达 profile → 非零退出且说明连不上', dead.code !== 0 && /连不上|不可达|ECONNREFUSED|连接失败/.test(dead.stdout + dead.stderr), `${dead.code} ${(dead.stderr || dead.stdout).slice(0, 160)}`);

    const deadJson = await run(['ls', 'CLI-PC', '--json'], deadCfg);
    const jd = jsonOf(deadJson.stdout);
    check('不可达 profile --json → ok:false 且带 code', deadJson.code !== 0 && jd?.ok === false && !!jd?.code, `${deadJson.code} ${deadJson.stdout.slice(0, 140)}`);

    const unknownProfile = await run(['ls', 'CLI-PC', '--profile', 'no-such-profile', '--json']);
    const ju = jsonOf(unknownProfile.stdout);
    check('未知 profile → E_USAGE，exit 1', unknownProfile.code === 1 && ju?.code === 'E_USAGE', `${unknownProfile.code} ${unknownProfile.stdout.slice(0, 140)}`);

    const missingCfg = await run(['devices'], path.join(root, 'definitely-missing.json'));
    check('缺配置文件 → 非零退出且说明 E_NOCONFIG/配置文件', missingCfg.code !== 0 && /E_NOCONFIG|配置文件/.test(missingCfg.stdout + missingCfg.stderr), `${missingCfg.code} ${(missingCfg.stderr || missingCfg.stdout).slice(0, 160)}`);
  }

  console.log('\n[D] 设备解析 → 未找到设备');
  {
    const lsUnknown = await run(['ls', 'no-such-device', '--json']);
    const j = jsonOf(lsUnknown.stdout);
    check('ls 不存在设备 → 非零退出且提到未找到', lsUnknown.code !== 0 && /未找到设备|E_NODEVICE/.test(lsUnknown.stdout + lsUnknown.stderr), `${lsUnknown.code} ${(lsUnknown.stdout || lsUnknown.stderr).slice(0, 160)}`);
    const sendUnknown = await run(['send-text', 'no-such-device', 'hi']);
    check('send-text 不存在设备 → 非零退出', sendUnknown.code !== 0, `${sendUnknown.code}`);
  }

  console.log('\n[S] 权限 → 403 E_DENY → exit 3');
  {
    const execDenied = await run(['exec', 'CLI-PC', 'echo hi', '--json']);
    const je = jsonOf(execDenied.stdout);
    check('只读 Token exec → E_DENY，exit 3', execDenied.code === 3 && je?.code === 'E_DENY', `${execDenied.code} ${execDenied.stdout.slice(0, 160)}`);

    const rmDenied = await run(['device', 'rm', 'CLI-PC', '--yes', '--json']);
    const jr = jsonOf(rmDenied.stdout);
    check('只读 Token device rm --yes → E_DENY，exit 3', rmDenied.code === 3 && jr?.code === 'E_DENY', `${rmDenied.code} ${rmDenied.stdout.slice(0, 160)}`);
  }

  console.log('\n[A] 凭证过期 → 降级提示 + 非零退出');
  {
    const exp = await run(['ls', 'CLI-PC'], expiredCfg);
    check('过期 Token → 非零退出（不静默成功）', exp.code !== 0, `${exp.code} ${(exp.stdout || exp.stderr).slice(0, 160)}`);
    check('过期 Token → stderr 提示已到期/换设备身份', /到期|吊销|token request/.test(exp.stdout + exp.stderr), (exp.stderr || exp.stdout).slice(0, 200));
  }

  console.log('\n[P] 正向冒烟（同一 CLI 走通）');
  {
    const who = await run(['whoami', '--json']);
    const jw = jsonOf(who.stdout);
    check('whoami --json → ok:true 且列出 profile', who.code === 0 && jw?.ok === true && Array.isArray(jw?.profiles) && jw.profiles[0]?.profile === 'test', `${who.code} ${who.stdout.slice(0, 120)}`);
    check('whoami 报告的 scopes 与凭证一致（只读）', Array.isArray(jw?.profiles?.[0]?.scopes) && jw.profiles[0].scopes.join(',') === 'read', JSON.stringify(jw?.profiles?.[0]?.scopes));
    const devs = await run(['devices', '--json']);
    const jdv = jsonOf(devs.stdout);
    check('devices --json → 列出一台离线设备', devs.code === 0 && jdv?.ok === true && JSON.stringify(jdv).includes('CLI-PC'), `${devs.code} ${devs.stdout.slice(0, 160)}`);
  }
} finally {
  srv.httpsServer.close();
  fs.rmSync(root, { recursive: true, force: true });
}
console.log(`\nCLI 矩阵结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
