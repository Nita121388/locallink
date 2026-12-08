import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256Hex, hashMasterPassphrase } from '../src/auth.js';
import { randomName } from '../src/names.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverRoot = path.resolve(__dirname, '..');
const targetPath = path.join(serverRoot, 'config.json');

// ---------------------------------------------------------------- 参数
const argv = process.argv.slice(2);
const hasFlag = (name) => argv.includes(name);
const argValue = (name, fallback = null) => {
  const idx = argv.indexOf(name);
  if (idx >= 0 && idx + 1 < argv.length && !argv[idx + 1].startsWith('--')) return argv[idx + 1];
  const withEq = argv.find((a) => a.startsWith(`${name}=`));
  if (withEq) return withEq.slice(name.length + 1);
  return fallback;
};

const mode = String(argValue('--mode', process.env.LOCALLINK_MODE || 'lan')).toLowerCase() === 'personal' ? 'personal' : 'lan';
const publicUrlArg = argValue('--public-url', process.env.PUBLIC_URL || null);
// 供部署脚本/自动化解析：--json 只输出一次性凭证 JSON（不混杂人读文案）
const jsonOut = hasFlag('--json');

if (fs.existsSync(targetPath) && !hasFlag('--force')) {
  console.error(`config.json 已存在: ${targetPath}（如需覆盖请加 --force）`);
  process.exit(1);
}

// 去账号化（设计 07）：不再生成任何管理员用户名/密码。
// 电脑即用户：装 Agent 的电脑自动是管理员，没装的默认访客。
const deviceId = process.env.DEVICE_ID || crypto.randomUUID();
// 首台设备（服务端本机）的名字：一律随机「形容词+名词」，和后来加入的设备同源。
// 2026-12-08 改：以前 personal 固定 'cloudcone'、lan 固定 'DESKTOP-S09MO6O'，
// 导致内网部署页面上出现一台叫「服务器主机名」却标着 windows 的幽灵设备。
const deviceLabel = process.env.DEVICE_LABEL || randomName();
const deviceToken = crypto.randomBytes(32).toString('hex');
const apiToken = crypto.randomBytes(32).toString('hex');
const publicBaseUrl =
  publicUrlArg ||
  process.env.PUBLIC_URL ||
  (mode === 'personal' ? 'https://203.0.113.10:8100' : 'https://192.168.1.100:8100');

const config = {
  // 运行模式（设计 09 §3.1）：缺省 lan，公司内网版行为不变
  serverMode: mode,
  host: '0.0.0.0',
  port: 8100,
  publicBaseUrl,
  tls: {
    certPath: './certs/server.crt',
    keyPath: './certs/server.key',
  },
  storage: {
    stagingDir: './data/staging',
    logsDir: './logs',
    historyFile: './data/transfers.jsonl',
    maxFileSizeBytes: 2 * 1024 * 1024 * 1024,
    stagingRetentionHours: 24,
  },
  // 个人模式默认 60 秒心跳（低功耗）；lan 模式维持 15 秒
  heartbeatSec: mode === 'personal' ? 60 : 15,
  rpcTimeoutMs: 15000,
  transferTokenTtlSec: 1800,
  pair: { requestTtlSec: 300, qrTtlSec: 300, installTokenTtlSec: 1800 },
  wol: { port: 9, broadcastIp: '255.255.255.255' },
  auth: {
    // 本机连服即管理员；访客默认可发消息（无需注册）
    deviceLogin: { enabled: true, scopes: ['read', 'transfer', 'exec'] },
    // 个人模式红线：彻底关闭匿名访客
    guest:
      mode === 'personal'
        ? { enabled: false, allowRead: false, ratePerMinute: 20, maxFileBytes: 209715200, dailyBytes: 2147483648 }
        : { enabled: true, allowRead: false, ratePerMinute: 20, maxFileBytes: 209715200, dailyBytes: 2147483648 },
  },
  apiTokens: [
    {
      name: mode === 'personal' ? 'owner-cli' : 'cli-default',
      tokenSha256: sha256Hex(apiToken),
      scopes: mode === 'personal' ? ['read', 'transfer', 'exec', 'admin'] : ['read', 'transfer'],
    },
  ],
  devices: [
    {
      deviceId,
      label: deviceLabel,
      tokenSha256: sha256Hex(deviceToken),
      // 首台设备 = 服务端这台机器自己。platform 按真实系统写，不再两种模式各写死一个值。
      platform: process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux',
      deviceKind: 'desktop',
      builtin: true,
    },
  ],
};

// ---------------------------------------------------------------- 个人主口令（scrypt）
let masterPassphrase = null;
if (mode === 'personal') {
  masterPassphrase = argValue('--master-passphrase', process.env.MASTER_PASSPHRASE || null);
  if (!masterPassphrase) {
    masterPassphrase = crypto.randomBytes(12).toString('base64url');
    console.log('未提供主口令，已自动生成（请妥善保存，服务端只存哈希，无法找回）。');
  }
  if (masterPassphrase.length < 8) {
    console.error('主口令至少 8 个字符');
    process.exit(1);
  }
  config.auth.master = hashMasterPassphrase(masterPassphrase);
}

fs.writeFileSync(targetPath, JSON.stringify(config, null, 2) + String.fromCharCode(10), 'utf8');
try {
  fs.chmodSync(targetPath, 0o600);
} catch {
  // Windows 无效果，忽略
}

const credentials = {
  ok: true,
  serverMode: mode,
  publicBaseUrl,
  apiToken,
  deviceId,
  deviceLabel,
  deviceToken,
  masterPassphrase: masterPassphrase || null,
};

if (jsonOut) {
  // 供 deploy/deploy-cloudcone.sh 等自动化脚本解析（一次性明文凭证，注意保管）
  console.log(JSON.stringify(credentials, null, 2));
} else {
  console.log('=== LocalLink 服务端配置初始化完成（去账号化） ===');
  console.log(`运行模式: ${mode}${mode === 'personal' ? '（个人公网私有网）' : '（公司内网）'}`);
  console.log(`配置文件: ${targetPath}`);
  console.log(`公网地址: ${publicBaseUrl}`);
  console.log(`心跳间隔: ${config.heartbeatSec}s   匿名访客: ${config.auth.guest.enabled ? '开启' : '关闭'}`);
  console.log('');
  if (mode !== 'personal') {
    console.log('本服务无账号密码：装 Agent 的电脑自动成为管理员（本机网页免登录）。');
  } else {
    console.log('个人模式：未认证的公网访问全部拦截在门禁页（不返回任何设备/消息/上传入口）。');
    console.log('新设备接入走「6 位码反向审批」或「手机扫码」，无需 SSH。');
  }
  console.log('请妥善保存以下一次性明文凭证（服务端仅保存哈希）：');
  console.log(`  CLI API Token  : ${apiToken}`);
  console.log(`  初始设备 ID    : ${deviceId}`);
  console.log(`  初始设备名称   : ${deviceLabel}`);
  console.log(`  初始设备 Token : ${deviceToken}`);
  if (masterPassphrase) {
    console.log(`  个人主口令      : ${masterPassphrase}`);
    console.log('');
    console.log('提示：更换主口令可用 node scripts/init-config.js --mode personal --force 重新初始化（会换设备 Token）。');
  }
}
