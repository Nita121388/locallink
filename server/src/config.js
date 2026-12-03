import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SERVER_ROOT = path.resolve(__dirname, '..');

export function loadConfig(configPathArg) {
  const configPath = path.resolve(
    configPathArg || process.env.LOCALLINK_CONFIG || path.join(SERVER_ROOT, 'config.json')
  );
  if (!fs.existsSync(configPath)) {
    throw new Error(`配置文件不存在: ${configPath}（请先运行 npm run init-config 或设置 LOCALLINK_CONFIG）`);
  }
  const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const baseDir = path.dirname(configPath);
  const resolveRel = (p, fallback) => path.resolve(baseDir, p || fallback);

  return {
    configPath,
    host: process.env.LOCALLINK_HOST || raw.host || '0.0.0.0',
    port: Number(process.env.LOCALLINK_PORT || raw.port || 8100),
    publicBaseUrl: (process.env.LOCALLINK_PUBLIC_URL || raw.publicBaseUrl || `https://127.0.0.1:${raw.port || 8100}`).replace(/\/+$/, ''),
    tls: {
      certPath: resolveRel(raw.tls?.certPath, './certs/server.crt'),
      keyPath: resolveRel(raw.tls?.keyPath, './certs/server.key'),
    },
    storage: {
      stagingDir: resolveRel(raw.storage?.stagingDir, './data/staging'),
      logsDir: resolveRel(raw.storage?.logsDir, './logs'),
      historyFile: resolveRel(raw.storage?.historyFile, './data/transfers.jsonl'),
      messagesFile: resolveRel(raw.storage?.messagesFile, './data/messages.jsonl'),
      maxFileSizeBytes: Number(raw.storage?.maxFileSizeBytes || 2 * 1024 * 1024 * 1024),
      stagingRetentionHours: Number(raw.storage?.stagingRetentionHours || 24),
    },
    heartbeatSec: Number(raw.heartbeatSec || 15),
    rpcTimeoutMs: Number(raw.rpcTimeoutMs || 15000),
    transferTokenTtlSec: Number(raw.transferTokenTtlSec || 1800),
    admin: {
      username: raw.admin?.username || 'admin',
      passwordSalt: raw.admin?.passwordSalt || '',
      passwordHash: raw.admin?.passwordHash || '',
      sessionTtlHours: Number(raw.admin?.sessionTtlHours || 12),
    },
    apiTokens: Array.isArray(raw.apiTokens) ? raw.apiTokens : [],
    devices: Array.isArray(raw.devices) ? raw.devices : [],
    // 账号体系（v1.1）：users[] 为主，legacy admin.* 仅作迁移与兼容
    users: Array.isArray(raw.users) ? raw.users : [],
    auth: raw.auth && typeof raw.auth === 'object' ? raw.auth : {},
  };
}
