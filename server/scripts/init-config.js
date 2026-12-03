import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashPasswordScrypt, sha256Hex } from '../src/auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverRoot = path.resolve(__dirname, '..');
const targetPath = path.join(serverRoot, 'config.json');

if (fs.existsSync(targetPath) && !process.argv.includes('--force')) {
  console.error(`config.json 已存在: ${targetPath}（如需覆盖请加 --force）`);
  process.exit(1);
}

const adminPassword = process.env.ADMIN_PASSWORD || crypto.randomBytes(12).toString('base64url');
const deviceId = process.env.DEVICE_ID || crypto.randomUUID();
const deviceLabel = process.env.DEVICE_LABEL || 'DESKTOP-S09MO6O';
const deviceToken = crypto.randomBytes(32).toString('hex');
const apiToken = crypto.randomBytes(32).toString('hex');
const publicBaseUrl = process.env.PUBLIC_URL || 'https://192.168.11.15:8100';

const { salt, hash } = hashPasswordScrypt(adminPassword);

const config = {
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
  heartbeatSec: 15,
  rpcTimeoutMs: 15000,
  transferTokenTtlSec: 1800,
  admin: {
    username: 'admin',
    passwordSalt: salt,
    passwordHash: hash,
    sessionTtlHours: 12,
  },
  apiTokens: [
    {
      name: 'cli-default',
      tokenSha256: sha256Hex(apiToken),
      scopes: ['read', 'transfer'],
    },
  ],
  devices: [
    {
      deviceId,
      label: deviceLabel,
      tokenSha256: sha256Hex(deviceToken),
    },
  ],
};

fs.writeFileSync(targetPath, JSON.stringify(config, null, 2) + '\n', 'utf8');

console.log('=== LocalLink 服务端配置初始化完成 ===');
console.log(`配置文件: ${targetPath}`);
console.log('');
console.log('请妥善保存以下一次性明文凭证（服务端仅保存哈希）：');
console.log(`  Web 管理员账号 : admin`);
console.log(`  Web 管理员密码 : ${adminPassword}`);
console.log(`  CLI API Token  : ${apiToken}`);
console.log(`  初始设备 ID    : ${deviceId}`);
console.log(`  初始设备名称   : ${deviceLabel}`);
console.log(`  初始设备 Token : ${deviceToken}`);
