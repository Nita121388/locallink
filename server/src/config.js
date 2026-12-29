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
    // 已废弃（2026-12-08）：不再通过任何接口下发，也不再驱动前端「去我的云端」入口。
    // 原因：那只是个被人手填进配置的地址，连从没加入过该网的机器也会挂上入口，
    // 把主人云端地址泄露给内网所有访问者。现在入口按「本机 agent 真加入过哪个网」判断。
    // 保留解析仅为兼容旧 config.json 不报错；新部署可直接删除该字段。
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
      // 设备改名历史（PRD 12-11-label-history）：独立小 JSONL，按设备过滤查询
      labelHistoryFile: resolveRel(raw.storage?.labelHistoryFile, './data/label-history.jsonl'),
      // 设备小程序清单快照（PRD 12-12-device-apps）：每设备一份，整文件覆盖写
      appsFile: resolveRel(raw.storage?.appsFile, './data/apps.json'),
      // 内置插件市场目录与跨设备安装申请队列（Phase 2）
      pluginsCatalogDir: raw.storage?.pluginsCatalogDir
        ? resolveRel(raw.storage.pluginsCatalogDir, '../plugins')
        : path.resolve(SERVER_ROOT, '../plugins'),
      pluginRequestsFile: resolveRel(raw.storage?.pluginRequestsFile, './data/plugin-requests.jsonl'),
      // 服务端本地缓存的运行时安装包（Node 22 便携包 / .NET 4.8 离线包），目标机缺环境时优先从本机下
      runtimeDir: resolveRel(raw.storage?.runtimeDir, './data/runtime'),
      // 安装/连接失败时目标机自动回传的诊断报告（脱敏落盘，按条数自动轮转）
      diagFile: resolveRel(raw.storage?.diagFile, './data/install-diags.jsonl'),
      // 用户/CLI 手动提交的建议与附件（图片/文件）
      feedbackFile: resolveRel(raw.storage?.feedbackFile, './data/feedbacks.jsonl'),
      feedbackFilesDir: resolveRel(raw.storage?.feedbackFilesDir, './data/feedback-files'),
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
    // 设备授权（Grant，设计 docs/design/2026-12-08-设备授权-grant.md）
    // 缺省为空数组 / auto：旧 config.json 不写这两项也能跑，且 lan、personal 行为与今天一致
    grants: Array.isArray(raw.grants) ? raw.grants : [],
    grantPolicy: {
      // auto   = lan 生效、personal 维持现状（推荐，零回归）
      // always = 所有模式都强制校验；never = 完全关闭（排障/回退）
      enforce: ['auto', 'always', 'never'].includes(raw.grantPolicy?.enforce)
        ? raw.grantPolicy.enforce
        : 'auto',
      defaultDays: Number(raw.grantPolicy?.defaultDays || 7),
      maxDays: Number(raw.grantPolicy?.maxDays || 90),
      requestTtlSec: Number(raw.grantPolicy?.requestTtlSec || 3600),
      // 被拒后的冷却：防止 agent 循环申请骚扰审批人
      rejectCooldownSec:
        Number(raw.grantPolicy?.rejectCooldownSec) >= 0 ? Number(raw.grantPolicy.rejectCooldownSec) : 600,
      // 是否连 exec 也要求授权。默认 false —— 现状的闸门是目标机 presence，改变它会破坏「目标机自己开门」
      execRequiresGrant: raw.grantPolicy?.execRequiresGrant === true,
    },
    // CLI/AI 凭证申请（设计 2026-12-09：任何设备可申请，人审批后使用）
    // 缺省值即可跑：旧 config.json 不写这项也不影响行为
    tokenPolicy: {
      defaultDays: Number(raw.tokenPolicy?.defaultDays || 30),
      maxDays: Number(raw.tokenPolicy?.maxDays || 90),
      requestTtlSec: Number(raw.tokenPolicy?.requestTtlSec || 3600),
      rejectCooldownSec:
        Number(raw.tokenPolicy?.rejectCooldownSec) >= 0 ? Number(raw.tokenPolicy.rejectCooldownSec) : 600,
    },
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
    // 可选运行时覆盖（如运维替换 Node 版本或测试注入轻量运行时包）
    runtime: raw.runtime && typeof raw.runtime === 'object' ? raw.runtime : {},
  };
}
