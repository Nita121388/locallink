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
    // 运行模式（设计 09 §3.1）：缺省/未知值一律视为 "lan"，公司内网版行为 100% 不变
    serverMode: raw.serverMode === 'personal' ? 'personal' : 'lan',
    host: process.env.LOCALLINK_HOST || raw.host || '0.0.0.0',
    port: Number(process.env.LOCALLINK_PORT || raw.port || 8100),
    publicBaseUrl: (process.env.LOCALLINK_PUBLIC_URL || raw.publicBaseUrl || `https://127.0.0.1:${raw.port || 8100}`).replace(/\/+$/, ''),
    // 内网页「🏠 去我的云端」跳转地址（纯跳转、无缓存）：留空则不显示该入口；公网 cloudcone 地址由部署方填写
    cloudOrigin: String(raw.cloudOrigin || '').trim().replace(/\/+$/, ''),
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
    // 个人模式默认 60 秒心跳（低功耗）；lan 模式维持 15 秒
    heartbeatSec: Number(
      raw.heartbeatSec || (raw.serverMode === 'personal' ? 60 : 15)
    ),
    rpcTimeoutMs: Number(raw.rpcTimeoutMs || 15000),
    transferTokenTtlSec: Number(raw.transferTokenTtlSec || 1800),
    apiTokens: Array.isArray(raw.apiTokens) ? raw.apiTokens : [],
    devices: Array.isArray(raw.devices) ? raw.devices : [],
    // 去账号化（设计 07）：账号体系已移除；旧 config.json 残留的 users/admin 字段直接忽略
    users: [],
    auth: raw.auth && typeof raw.auth === 'object' ? raw.auth : {},
    // 配对（6 位码反向审批 / 5 分钟一次性二维码 / 合体安装脚本）
    pair: {
      requestTtlSec: Number(raw.pair?.requestTtlSec || 300),
      qrTtlSec: Number(raw.pair?.qrTtlSec || 300),
      installTokenTtlSec: Number(raw.pair?.installTokenTtlSec || 1800),
    },
    // WoL 魔术包默认参数（服务端只下发信令，实际广播由同局域网在线 Agent 执行）
    wol: {
      port: Number(raw.wol?.port || 9),
      broadcastIp: String(raw.wol?.broadcastIp || '255.255.255.255'),
    },
    // mobile 设备（纯 Web/PWA，无 WS 连接）接收内容的服务端暂存目录
    mobileStagingDir: resolveRel(raw.mobileStagingDir || raw.storage?.mobileStagingDir, './data/mobile-staging'),
  };
}
