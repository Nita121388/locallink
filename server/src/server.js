import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { Readable } from 'node:stream';
import express from 'express';
import { loadConfig, SERVER_ROOT } from './config.js';
import { readCaCert, readScript } from './caDistributor.js';
import { streamRuntimeFile } from './runtimeDistributor.js';
import { InstallDiagStore } from './diagStore.js';
import { FeedbackStore } from './feedbackStore.js';
import { AuditLogger } from './audit.js';
import { AuthManager, parseCookies, sha256Hex, timingSafeEqualHex } from './auth.js';
import { DeviceHub, normalizeIp } from './deviceHub.js';
import { PairingManager } from './pairing.js';
import { GrantManager } from './grants.js';
import { TokenRequestManager } from './tokenRequests.js';
import { buildPairBundle, buildPairInstallSh, buildPairInstallPs1, buildPairInstallCmd } from './pairPackager.js';
import { TransferManager } from './transferManager.js';
import { MessageStore } from './messageStore.js';
import { LabelHistoryStore } from './labelHistory.js';
import { AppsStore } from './appsStore.js';
import { AppsCatalog } from './appsCatalog.js';
import { PluginSessionBroker } from './pluginSessionBroker.js';
import { registerAppsMarketplaceRoutes } from './appsRoutes.js';
import { refreshDeviceApps, checkArtifactPermissions, finalizeRunArtifact } from './appsHelper.js';
import {
  nameFromSeed,
  randomName,
  looksLikeHostname,
  avatarFor,
  rotateAvatar,
  randomAvatar,
  sanitizeAvatarEmoji,
} from './names.js';
import {
  assertSkillSourceReady,
  buildSkillInstallPs1,
  buildSkillInstallSh,
  buildSkillOneLiners,
  readSkillRaw,
  buildSkillZip,
} from './skillPackager.js';
import {
  buildAgentInstallZip,
  buildOnlineInstallPs1,
  buildSingleFileCmd,
  getAgentExePath,
  renderInstallPageHtml,
  DEFAULT_INSTALL_DIR,
  normalizeInstallDir,
} from './agentPackager.js';
import { buildAgentNodeBundle, buildAgentNodeInstallSh } from './agentNodePackager.js';

export function createServerApp(configPathArg) {
  const config = loadConfig(configPathArg);
  const isPersonal = config.serverMode === 'personal';
  const audit = new AuditLogger(config.storage.logsDir);
  const auth = new AuthManager(config);
  const hub = new DeviceHub(config, auth, audit);
  const transfers = new TransferManager(config, hub, audit);
  const messageStore = new MessageStore(config);
  // 设备改名历史：独立小 JSONL，低频查询不常驻内存（PRD 12-11-label-history）
  const labelHistory = new LabelHistoryStore(config.storage.labelHistoryFile);
  // 设备小程序清单快照（PRD 12-12-device-apps）：设备上线自报，离线可看上次结果
  const appsStore = new AppsStore(config.storage.appsFile);
  // 内置工具市场与跨设备安装申请队列（Phase 2）
  const appsCatalog = new AppsCatalog({
    catalogDir: config.storage.pluginsCatalogDir,
    requestsFile: config.storage.pluginRequestsFile,
  });
  // 插件双向流与信令会话代理（Phase 3 & 4）
  const pluginSessions = new PluginSessionBroker({ hub, audit });
  const pairing = new PairingManager(config, auth, audit);
  // 设备授权（Grant）：操作别人的设备要申请（docs/design/2026-12-08-设备授权-grant.md）
  const grants = new GrantManager(config, auth, audit);
  // CLI/AI 凭证申请：任何设备可申请，人审批后自动签发绑定该设备的凭证
  const tokenRequests = new TokenRequestManager(config, auth, audit);
  // 安装/连接失败诊断报告：目标机出错时自动回传，运维/AI 用 ad.mjs diags 远程拉取
  const diagStore = new InstallDiagStore(config.storage.diagFile);
  const diagRateWindow = new Map(); // ip -> number[] (LAN 匿名诊断上报限流：每分钟 10 次)
  // 用户/CLI 手动提交的建议与反馈（支持图片/文件附件）
  const feedbackStore = new FeedbackStore(config.storage.feedbackFile, config.storage.feedbackFilesDir);
  const feedbackRateWindow = new Map(); // ip -> number[] (每 10 分钟最多 30 条)

  const readDiagPayload = (req) =>
    new Promise((resolve, reject) => {
      if (req.body && typeof req.body === 'object' && Object.keys(req.body).length > 0) {
        return resolve({
          source: req.body.source || req.query?.source || '',
          hostname: req.body.hostname || req.query?.hostname || '',
          platform: req.body.platform || req.query?.platform || '',
          stage: req.body.stage || req.query?.stage || '',
          reason: req.body.reason || req.query?.reason || '',
          report: req.body.report != null ? String(req.body.report) : JSON.stringify(req.body, null, 2),
        });
      }
      if (req.readableEnded) {
        return resolve({
          source: req.query?.source || '',
          hostname: req.query?.hostname || '',
          platform: req.query?.platform || '',
          stage: req.query?.stage || '',
          reason: req.query?.reason || '',
          report: '',
        });
      }
      const chunks = [];
      let total = 0;
      const MAX_RAW = 96 * 1024;
      req.on('data', (c) => {
        if (total < MAX_RAW) {
          const take = c.subarray(0, MAX_RAW - total);
          chunks.push(take);
          total += take.length;
        }
      });
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        if (raw.trim().startsWith('{')) {
          try { parsed = JSON.parse(raw); } catch {}
        }
        if (parsed && typeof parsed === 'object') {
          resolve({
            source: parsed.source || req.query?.source || '',
            hostname: parsed.hostname || req.query?.hostname || '',
            platform: parsed.platform || req.query?.platform || '',
            stage: parsed.stage || req.query?.stage || '',
            reason: parsed.reason || req.query?.reason || '',
            report: parsed.report != null ? String(parsed.report) : raw,
          });
        } else {
          resolve({
            source: req.query?.source || req.headers['x-anydoor-source'] || '',
            hostname: req.query?.hostname || req.headers['x-anydoor-host'] || '',
            platform: req.query?.platform || req.headers['x-anydoor-platform'] || '',
            stage: req.query?.stage || req.headers['x-anydoor-stage'] || '',
            reason: req.query?.reason || req.headers['x-anydoor-reason'] || '',
            report: raw,
          });
        }
      });
      req.on('error', reject);
    });

  const handleDiagUpload = async (req, res, defaults = {}) => {
    try {
      const payload = await readDiagPayload(req);
      const reportText = String(payload.report || '').trim();
      const reasonText = String(payload.reason || '').trim();
      if (!reportText && !reasonText) {
        return res.status(400).json({ ok: false, code: 'E_BAD_REQ', msg: '诊断内容不能为空' });
      }
      const remoteIp = normalizeIp(req.socket?.remoteAddress);
      const rec = diagStore.save({
        source: payload.source || defaults.source || 'unknown',
        deviceId: defaults.deviceId || '',
        label: defaults.label || '',
        hostname: payload.hostname || '',
        platform: payload.platform || defaults.platform || '',
        stage: payload.stage || 'unknown',
        reason: reasonText || reportText.split(/\r?\n/).find((l) => l.trim()) || '安装失败',
        remoteIp,
        report: reportText || reasonText,
      });
      audit.write({
        action: 'install.diag_uploaded',
        diagId: rec.id,
        source: rec.source,
        deviceId: rec.deviceId,
        hostname: rec.hostname,
        stage: rec.stage,
        remoteIp,
      });
      broadcastSse('install.diag', {
        id: rec.id,
        ts: rec.ts,
        source: rec.source,
        deviceId: rec.deviceId,
        label: rec.label,
        hostname: rec.hostname,
        stage: rec.stage,
        reason: rec.reason,
      });
      noStore(res, 'application/json; charset=utf-8');
      return res.json({ ok: true, id: rec.id, ts: rec.ts });
    } catch (err) {
      return res.status(500).json({ ok: false, code: 'E_INTERNAL', msg: '保存诊断报告失败' });
    }
  };

  /**
   * 设备视图（统一出口）：± 持久化的随机 Emoji 头像与友好名。
   * GET /api/devices 与 SSE init/device.online 必须走同一份，否则前端列表会丢头像。
   */
  const withAvatar = (d) => {
    const entry = (config.devices || []).find((x) => x.deviceId === d.deviceId) || {};
    return {
      ...d,
      avatar: entry.avatar || avatarFor(`device:${d.deviceId}`),
      name: d.label || nameFromSeed(`device:${d.deviceId}`),
      // 本机脚本安全策略：默认 safe（拦截破坏性命令），仅本机自己可切到 trust（全信任）
      execPolicy: entry.execPolicy === 'trust' ? 'trust' : 'safe',
    };
  };
  const deviceViewList = () => hub.listDevices().map(withAvatar);

  // =====================================================================
  // 个人公网模式（设计 09）：服务信息 / 主口令 / 6 位码反向审批 / 手机二维码 / WoL
  // =====================================================================

  /** 服务端证书 SHA-256（门禁页与安装脚本用于指纹固定校验） */
  const certFingerprint = (() => {
    try {
      return new crypto.X509Certificate(fs.readFileSync(config.tls.certPath))
        .fingerprint256.replace(/:/g, '')
        .toLowerCase();
    } catch {
      return '';
    }
  })();

  /**
   * 版本身份（右上角徽标数据源）：回答「我看到的这份代码是哪一版、新不新鲜」。
   * 构建期：package.json 的 version；运行期：仓库 HEAD/分支/未提交数 + 启动时间。
   * 任何一项拿不到都降级为空值，绝不抛异常（部署机上可能没有 git）。
   */
  const versionInfo = (() => {
    const repoRoot = path.resolve(SERVER_ROOT, '..');
    let version = '0.0.0';
    for (const p of [path.join(SERVER_ROOT, 'package.json'), path.join(repoRoot, 'package.json')]) {
      try {
        const v = JSON.parse(fs.readFileSync(p, 'utf8')).version;
        if (v) {
          version = String(v);
          break;
        }
      } catch {
        /* 继续试下一个 */
      }
    }
    const git = (args) => {
      try {
        const out = execFileSync('git', args, { cwd: repoRoot, stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 })
          .toString('utf8')
          .trim();
        return out || null;
      } catch {
        return null;
      }
    };
    const commit = git(['rev-parse', '--short', 'HEAD']);
    const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
    const dirtyOut = git(['status', '--porcelain']);
    return {
      version,
      commit,
      branch,
      dirty: dirtyOut === null ? null : dirtyOut.split('\n').filter(Boolean).length,
      startedAt: Date.now(),
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
    };
  })();

  const isOwnerSession = (authInfo) => {
    if (!authInfo) return false;
    if (authInfo.isMaster) return true;
    if ((authInfo.scopes || []).includes('admin')) return true;
    // CLI/agent 凭证（Bearer）永远不是主人：凭证是「设备代理权」，审批类操作只留在人手里。
    // 例外：旧版手工签发、显式带 admin 的 Token 维持原状（向后兼容）。
    if (authInfo.authType === 'bearer') return false;
    // 个人模式：已通过审批的个人设备同属同一 Owner（仍受各机本机 presence 安全阀约束）
    return isPersonal && !!authInfo.deviceId;
  };

  /**
   * 「本机身份」判定：任何**绑定到这台设备**的身份都算本机主人。
   *   - 浏览器设备会话（cookie device-login）
   *   - 绑定该设备的 CLI/AI 凭证（bearer + boundDeviceId）
   *   - 该设备的管理员会话（SSH 认证时带了 deviceId）
   * 访客（guestId）和未绑定设备的凭证/纯 admin 会话都不算 —— 它们只能替设备关，不能替它开。
   *
   * 这保证「人坐在这台机器前能做的事，agent 拿着它的凭证也能做」，同时守住
   * 铁律：别的设备/主人不能替它把执行闸门打开。
   */
  const isOwnDeviceAuth = (authInfo, deviceId) =>
    !!authInfo && !!authInfo.deviceId && String(authInfo.deviceId) === String(deviceId);

  /** 仅主人（master 会话 / 已审批个人设备 / lan 模式管理员）可调 */
  const ownerGuard = (req, res, next) => {
    const result = auth.authenticateRequest(req, 'read');
    if (!result.ok) {
      return res.status(result.status).json({ ok: false, code: result.code, msg: result.msg });
    }
    if (!isOwnerSession(result)) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '仅管理员可以执行此操作' });
    }
    req.auth = result;
    next();
  };

  /** 向指定会话子集广播 SSE（例：pair.request 只给已登录主人） */
  const broadcastSseWhere = (predicate, event, payload) => {
    for (const [res, client] of sseClients) {
      if (!predicate(client && client.auth)) continue;
      try {
        res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
      } catch {
        sseClients.delete(res);
      }
    }
  };

  pairing.on('pair.request', (payload) => {
    broadcastSseWhere((a) => isOwnerSession(a), 'pair.request', payload);
  });
  pairing.on('pair.decided', (payload) => {
    broadcastSseWhere((a) => isOwnerSession(a), 'pair.decided', payload);
  });
  pairing.on('device.added', (payload) => {
    broadcastSseWhere((a) => isOwnerSession(a), 'device.added', payload);
  });

  // 授权申请：审批人（owner）收到待办；结果只回给涉事两台设备
  grants.on('grant.request', (payload) => {
    broadcastSseWhere((a) => isOwnerSession(a), 'grant.request', payload);
  });
  grants.on('grant.decided', (payload) => {
    broadcastSseWhere(
      (a) => isOwnerSession(a) || (a && a.deviceId === payload.granteeDeviceId),
      'grant.decided',
      payload
    );
  });
  grants.on('grant.revoked', (payload) => {
    broadcastSseWhere(
      (a) =>
        isOwnerSession(a) ||
        (a && (a.deviceId === payload.granteeDeviceId || a.deviceId === payload.targetDeviceId)),
      'grant.revoked',
      payload
    );
  });

  // CLI/AI 凭证申请：主人收待办，结果回给申请设备
  tokenRequests.on('token.request', (payload) => {
    broadcastSseWhere((a) => isOwnerSession(a), 'token.request', payload);
  });
  tokenRequests.on('token.decided', (payload) => {
    broadcastSseWhere(
      (a) => isOwnerSession(a) || (a && a.deviceId === payload.deviceId),
      'token.decided',
      payload
    );
  });

  // =====================================================================
  // SSH 免密管理员认证（设计 08 §3）：本地内部密钥 + 一次性挑战
  // =====================================================================

  /** 读取/生成本地内部密钥 server/data/.internal-secret（0600）：只有真正 SSH 登录服务器的人能读到 */
  const internalSecretPath = path.join(SERVER_ROOT, 'data', '.internal-secret');
  const ensureInternalSecret = () => {
    try {
      const existing = fs.readFileSync(internalSecretPath, 'utf8').trim();
      if (/^[0-9a-f]{64}$/i.test(existing)) return existing;
    } catch {
      // 不存在或不可读：重新生成
    }
    try {
      fs.mkdirSync(path.dirname(internalSecretPath), { recursive: true });
      const secret = crypto.randomBytes(32).toString('hex');
      fs.writeFileSync(internalSecretPath, secret + '\n', { encoding: 'utf8', mode: 0o600 });
      try { fs.chmodSync(internalSecretPath, 0o600); } catch { /* Windows 无效，忽略 */ }
      console.log('[LocalLink Server] 已生成内部密钥 server/data/.internal-secret（SSH 管理员认证用）');
      return secret;
    } catch {
      // 生成失败（只读目录等）：退化为进程内随机密钥（重启后旧挑战失效，不影响核心功能）
      return crypto.randomBytes(32).toString('hex');
    }
  };
  const internalSecret = ensureInternalSecret();

  // 一次性挑战（2 分钟过期，定期清理）
  const SSH_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 无易混淆字符
  const genSshCode = () =>
    Array.from({ length: 8 }, () => SSH_CODE_ALPHABET[crypto.randomInt(SSH_CODE_ALPHABET.length)]).join('');
  const sshChallenges = new Map(); // challengeId -> { challengeId, code, createdAt, expiresAt, status }
  const sshSweep = setInterval(() => {
    const now = Date.now();
    for (const [id, ch] of sshChallenges) {
      if (now > ch.expiresAt + 60_000) sshChallenges.delete(id);
    }
  }, 30_000);
  sshSweep.unref();

  // 消息 -> SSE（聊天视图实时滑动）
  const pushMessage = (rec) => {
    if (!rec) return;
    broadcastSse('device.message', rec);
    return rec;
  };
  const pushMessageUpdate = (rec) => {
    if (!rec) return;
    broadcastSse('device.message.update', rec);
    return rec;
  };

  // 服务端交互数据占用缓存（10 秒，传 refresh=1 强制刷新；清理操作后自动失效）
  const storageStatsCache = { at: 0, data: null };
  const invalidateStorageCache = () => {
    storageStatsCache.at = 0;
    storageStatsCache.data = null;
  };

  const auditLogStats = () => {
    let bytes = 0;
    let files = 0;
    try {
      for (const name of fs.readdirSync(config.storage.logsDir)) {
        if (!/^audit-.*\.jsonl$/.test(name)) continue;
        const full = path.join(config.storage.logsDir, name);
        const st = fs.statSync(full);
        if (!st.isFile()) continue;
        files += 1;
        bytes += st.size;
      }
    } catch {
      // 日志目录不可读时保持 0
    }
    // 审计日志为合规保留，仅展示占用，严禁一键清理
    return { bytes, files, readonly: true };
  };

  const diskStats = () => {
    try {
      const st = fs.statfsSync(config.storage.stagingDir);
      const totalBytes = Number(st.blocks) * Number(st.bsize);
      const freeBytes = Number(st.bavail) * Number(st.bsize);
      return { totalBytes, freeBytes, usedBytes: Math.max(0, totalBytes - freeBytes) };
    } catch {
      return { totalBytes: 0, freeBytes: 0, usedBytes: 0 };
    }
  };

  /** 服务端全局交互数据占用（staging / messages / transfers 历史 / audit / 磁盘） */
  const collectServerStorageStats = () => {
    const msgStats = messageStore.stats();
    const tStats = transfers.getStorageStats();
    const auditStats = auditLogStats();
    return {
      ok: true,
      time: Date.now(),
      staging: {
        totalBytes: tStats.stagingTotalBytes,
        fileCount: tStats.stagingFileCount,
        activeBytes: tStats.stagingActiveBytes,
        activeCount: tStats.stagingActiveCount,
        reclaimableBytes: tStats.stagingReclaimableBytes,
        reclaimableCount: tStats.stagingReclaimableCount,
      },
      messages: {
        fileBytes: msgStats.fileBytes,
        totalCount: msgStats.totalCount,
        estimatedActiveBytes: msgStats.estimatedActiveBytes,
        reclaimableBytes: msgStats.reclaimableBytes,
        byDevice: msgStats.byDevice,
      },
      transfersHistory: { bytes: tStats.historyFileBytes },
      auditLogs: auditStats,
      totalInteractiveBytes:
        tStats.stagingTotalBytes + msgStats.fileBytes + tStats.historyFileBytes,
      disk: diskStats(),
    };
  };

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '2mb' }));

  // SSE 连接集合
  const sseClients = new Map(); // res -> { auth }
  const broadcastSse = (event, payload) => {
    const isMessageEvent = event === 'device.message' || event === 'device.message.update';
    for (const [res, client] of sseClients) {
      try {
        if (isMessageEvent) {
          const view = visibleMessageFor(client && client.auth, payload);
          if (!view) continue;
          res.write(`event: ${event}\ndata: ${JSON.stringify(view)}\n\n`);
        } else {
          res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
        }
      } catch {
        sseClients.delete(res);
      }
    }
  };

  /** 访客只能看到：别人的文本气泡 + 自己发送的消息（不含 finalPath / exec / 他人文件） */
  const visibleMessageFor = (viewer, msg) => {
    if (!msg) return null;
    const isGuestViewer = !!(viewer && viewer.guestId);
    if (!isGuestViewer) return msg;
    if (msg.sender && msg.sender.id === `guest:${viewer.guestId}`) {
      // 自己的消息：去掉服务端绝对路径
      return { ...msg, data: { ...(msg.data || {}), finalPath: undefined, scriptPath: undefined } };
    }
    if (msg.kind === 'text' && msg.visibility !== 'self') {
      return { ...msg, data: { ...(msg.data || {}), savedPath: undefined } };
    }
    return null;
  };

  /** 当前请求者发送者的快照（写进消息，人走了历史仍在） */
  // ========== 手机设备（纯 Web/PWA，无 WS 连接）接收内容的服务端暂存 ==========
  const isMobileDevice = (deviceId) =>
    ((config.devices || []).find((d) => d.deviceId === deviceId) || {}).deviceKind === 'mobile';

  const mobileStagingDirFor = (deviceId) => path.join(config.mobileStagingDir, deviceId);

  const deliverTextToMobile = (deviceId, text, { title } = {}) => {
    const dir = mobileStagingDirFor(deviceId);
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const safeTitle = String(title || '').replace(/[\\/:*?"<>|]/g, '_').slice(0, 40);
    const finalPath = path.join(dir, `text-${stamp}${safeTitle ? '-' + safeTitle : ''}.txt`);
    fs.writeFileSync(finalPath, text, 'utf8');
    const latest = path.join(dir, '.inbox-latest.txt');
    fs.writeFileSync(latest, text, 'utf8');
    return { target: 'inbox', savedPath: finalPath, stagedPath: finalPath, bytes: Buffer.byteLength(text, 'utf8'), mobileStaged: true };
  };

  /** 手机接收文件：流式落盘服务端暂存（conflict 策略同 Agent），手机打开页面即可下载 */
  const storeFileForMobile = (req, { deviceId, filename, conflict }) =>
    new Promise((resolve, reject) => {
      const dir = mobileStagingDirFor(deviceId);
      fs.mkdirSync(dir, { recursive: true });
      const safeName = path.basename(filename || 'mobile-file.bin').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') || 'mobile-file.bin';
      let finalPath = path.join(dir, safeName);
      if (conflict !== 'overwrite') {
        const ext = path.extname(safeName);
        const base = path.basename(safeName, ext);
        for (let i = 1; fs.existsSync(finalPath); i++) {
          if (conflict === 'reject') {
            const err = new Error('目标文件已存在且策略为 reject');
            err.code = 'E_EXISTS';
            return reject(err);
          }
          finalPath = path.join(dir, `${base} (${i})${ext}`);
        }
      }
      const hash = crypto.createHash('sha256');
      const ws = fs.createWriteStream(finalPath);
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        hash.update(chunk);
        if (!ws.write(chunk)) req.pause();
        ws.once('drain', () => req.resume());
      });
      req.on('aborted', () => {
        try { fs.rmSync(finalPath, { force: true }); } catch {}
        reject(new Error('上传连接被客户端中断'));
      });
      ws.on('error', reject);
      req.on('end', () => ws.end());
      ws.on('finish', () => {
        resolve({
          finalPath,
          stagedPath: finalPath,
          filename: path.basename(finalPath),
          size,
          sha256: hash.digest('hex'),
          mobileStaged: true,
        });
      });
    });

  const senderSnapshot = (authInfo, deviceLabel) => {
    if (authInfo.guestId) {
      const gname = authInfo.displayName || nameFromSeed(`guest:${authInfo.guestId}`);
      return {
        id: `guest:${authInfo.guestId}`,
        kind: 'user',
        name: gname,
        avatar: (auth.getGuest(authInfo.guestId) || {}).avatar || avatarFor(`guest:${authInfo.guestId}`),
        trust: 'guest',
        displayName: gname,
      };
    }
    if (authInfo.deviceId) {
      const entry = (config.devices || []).find((x) => x.deviceId === authInfo.deviceId) || {};
      return {
        id: `device:${authInfo.deviceId}`,
        kind: 'device',
        // 发送者自己的 label（改名后新消息即跟随；历史消息由前端按设备列表动态解析）
        name: deviceLabel || entry.label || nameFromSeed(`device:${authInfo.deviceId}`),
        avatar: entry.avatar || avatarFor(`device:${authInfo.deviceId}`),
        trust: 'device',
      };
    }
    const who = String(authInfo.actor || 'system');
    const name = who.replace(/^(user|token):/, '');
    return {
      id: who,
      kind: who.startsWith('token:') ? 'bot' : 'user',
      name,
      avatar: avatarFor(who),
      trust: who.startsWith('user:') ? 'verified' : 'token',
    };
  };

  hub.on('device.online', (d) => {
    // 设备一旦成功上线，立即自动作废对应的一次性安装链接
    for (const [tok, sess] of setupSessions) {
      if (sess.deviceId === d.deviceId) {
        setupSessions.delete(tok);
      }
    }
    broadcastSse('device.online', withAvatar(d));
  });
  hub.on('device.offline', (d) => broadcastSse('device.offline', d));

  // 设备小程序清单上报（PRD 12-12-device-apps）：设备上线后自报，服务端缓存，离线也可查看
  hub.on('apps.list', ({ deviceId, data }) => {
    const rec = appsStore.set(deviceId, { apps: data?.apps, invalid: data?.invalid });
    if (!rec) return;
    audit.write({
      action: 'apps.reported',
      deviceId,
      count: rec.apps.length,
      invalidCount: rec.invalid.length,
    });
    broadcastSse('apps.changed', { deviceId, count: rec.apps.length });
  });

  // 被控端本机把文件放进 inbox 时主动上报（direction=inbound，聊天视图自动出现）
  hub.on('inbox.inbound', ({ deviceId, data }) => {
    for (const f of data?.files || []) {
      // 微信式语义：服务端自己刚投递给该设备的文件，不再回显成「设备发来文件」
      // （agent 侧 selfWritten 只是第一道闸，这里按传输记录兜底，改名/重启/旧版 agent 也拦得住）
      const delivered = transfers.wasJustDeliveredToDevice(deviceId, { name: f.name, size: f.size });
      if (delivered) {
        audit.write({
          action: 'inbox.inbound.dedup',
          deviceId,
          filename: f.name,
          transferId: delivered.transferId,
        });
        continue;
      }
      const devEntry = config.devices.find((d) => d.deviceId === deviceId) || {};
      const rec = messageStore.add({
        deviceId,
        kind: 'file',
        direction: 'inbound',
        actor: `device:${deviceId}`,
        sender: {
          id: `device:${deviceId}`,
          kind: 'device',
          name: devEntry.label || nameFromSeed(`device:${deviceId}`),
          avatar: devEntry.avatar || avatarFor(`device:${deviceId}`),
          trust: 'device',
        },
        visibility: 'public',
        status: 'done',
        data: {
          filename: f.name,
          size: f.size || 0,
          finalPath: f.path || null,
          inboundLocal: true,
          transferDirection: 'inbound-local',
          modifiedAt: f.modifiedAt || null,
        },
      });
      pushMessage(rec);
    }
    audit.write({ action: 'inbox.inbound', deviceId, count: (data?.files || []).length });
  });
  transfers.on('transfer.update', (t) => {
    broadcastSse('transfer.update', t);
    // 文件气泡状态与传输终态同步
    const rec = messageStore.findByTransferId(t.transferId);
    if (rec) {
      const statusMap = {
        staging: 'running',
        transferring: 'running',
        ready: 'ready',
        completed: 'done',
        failed: 'error',
        canceled: 'error',
      };
      const updated = messageStore.update(rec.msgId, {
        status: statusMap[t.status] || rec.status,
        data: {
          transferStatus: t.status,
          bytesDone: t.bytesDone,
          bytesTotal: t.bytesTotal,
          size: t.size || rec.data?.size || 0,
          sha256: t.sha256 || rec.data?.sha256 || null,
          finalPath: t.finalPath || rec.data?.finalPath || null,
          errorCode: t.errorCode || null,
          errorMsg: t.errorMsg || null,
        },
      });
      pushMessageUpdate(updated);
    }
  });

  // 短期一次性安装会话（15 分钟自动过期，且设备一上线即作废）
  const setupSessions = new Map(); // setupToken -> { deviceId, deviceToken, label, installBaseDir, expiresAt }
  const setupSweep = setInterval(() => {
    const now = Date.now();
    for (const [tok, sess] of setupSessions) {
      if (now > sess.expiresAt) setupSessions.delete(tok);
    }
  }, 60 * 1000);
  setupSweep.unref();

  const getValidSetupSession = (token) => {
    const sess = setupSessions.get(token);
    if (!sess) return null;
    if (Date.now() > sess.expiresAt) {
      setupSessions.delete(token);
      return null;
    }
    return sess;
  };

  const sseKeepalive = setInterval(() => {
    for (const [res] of sseClients) {
      try {
        res.write(': keepalive\n\n');
      } catch {
        sseClients.delete(res);
      }
    }
  }, 20000);
  sseKeepalive.unref();

  // 基础健康检查（不暴露敏感数据）
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, time: Date.now() });
  });

  // ========== 认证 API（去账号化：仅 device-login / guest / me）==========
  const setSessionCookie = (res, token, maxAgeSec) => {
    res.setHeader(
      'Set-Cookie',
      `${auth.cookieName}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAgeSec}`
    );
  };

  /** 匿名入口共用限流，防止内网暴力猜 webLoginKey */
  const guardAuthRate = (req, res, action) => {
    const ip = auth.getClientIp(req);
    const limit = auth.checkRateLimit(ip, action);
    if (limit.blocked) {
      audit.write({ action: 'auth.rate_limited', ip, scope: action });
      const sec = Number(limit.retryAfterSec) || 0;
      const wait = sec >= 60 ? `${Math.ceil(sec / 60)} 分钟` : `${sec} 秒`;
      res.status(429).json({
        ok: false,
        code: 'E_LIMIT',
        // D-07：锁定与「口令输错」必须说清是两件事，否则用户会怀疑自己记错口令反复试
        msg: `尝试次数过多，已临时锁定，请 ${wait}后再试`,
        retryAfterSec: sec,
      });
      return false;
    }
    return true;
  };

  // ========== 匿名访客（任何内网用户打开网页即可发消息）==========
  app.post('/api/auth/guest', (req, res) => {
    if (!guardAuthRate(req, res, 'guest')) return;
    const policy = auth.guestPolicy;
    if (!policy.enabled) return res.status(403).json({ ok: false, code: 'E_DENY', msg: '访客发送已关闭' });
    const guestId = String(req.body?.guestId || '').trim();
    const name = String(req.body?.name || '').trim();
    try {
      const { token, maxAgeSec, scopes } = auth.createGuestSession(guestId, { name });
      const record = auth.upsertGuest(guestId, {
        name: name || auth.getGuest(guestId)?.name || nameFromSeed(`guest:${guestId}`),
      });
      setSessionCookie(res, token, maxAgeSec);
      audit.write({ action: 'auth.guest_ok', guestId, name: record.name, ip: auth.getClientIp(req) });
      res.json({
        ok: true,
        guestId,
        name: record.name,
        avatar: avatarFor(`guest:${guestId}`),
        scopes,
        maxAgeSec,
        policy: { allowRead: policy.allowRead, maxFileBytes: policy.maxFileBytes },
      });
    } catch (err) {
      // 坏输入计入匿名入口限流：原来只查 checkRateLimit、从不记失败，等于限流空转
      auth.recordLoginFailure(auth.getClientIp(req), 'guest');
      res.status(400).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
    }
  });

  // 访客改名字 / 换头像（设计 08 §4：支持随机换 Emoji 头像与自定义 Emoji）
  app.post('/api/auth/guest/profile', auth.middleware('read'), (req, res) => {
    if (!req.auth.guestId) {
      return res.status(400).json({ ok: false, code: 'E_DENY', msg: '仅访客可调用' });
    }
    const guestId = req.auth.guestId;
    const prev = auth.getGuest(guestId) || {};
    const patch = {};
    const name = String(req.body?.name || '').trim();
    if (name) {
      if (name.length > 24) return res.status(400).json({ ok: false, code: 'E_BAD_REQ', msg: '名字最长 24 字' });
      patch.name = name;
    }
    const action = String(req.body?.action || '').trim();
    if (action === 'randomAvatar') {
      patch.avatar = randomAvatar(prev.avatar || null);
    } else if (req.body && req.body.emoji != null) {
      const emoji = sanitizeAvatarEmoji(req.body.emoji);
      if (!emoji) return res.status(400).json({ ok: false, code: 'E_BAD_REQ', msg: 'emoji 必须是单个 Emoji 字符' });
      patch.avatar = { emoji, bg: String(req.body.bg || prev.avatar?.bg || avatarFor(`guest:${guestId}`).bg) };
    } else if (req.body?.rotateAvatar) {
      // 旧接口兼容：轮换头像
      patch.avatarRound = Date.now();
    }
    const record = auth.upsertGuest(guestId, patch);
    const avatar =
      record.avatar ||
      (record.avatarRound ? rotateAvatar(`guest:${guestId}`, record.avatarRound) : avatarFor(`guest:${guestId}`));
    res.json({ ok: true, guestId, name: record.name, avatar });
  });

  // ========== SSH 免密管理员认证（设计 08 §3.2） ==========

  // ① 发起认证：生成 2 分钟一次性校验码 + 完整 SSH 命令（公开，限流防刷）
  app.post('/api/auth/ssh-challenge', (req, res) => {
    if (!guardAuthRate(req, res, 'ssh-challenge')) return;
    const sa = auth.config.auth.sshAdmin || {};
    const challengeId = crypto.randomUUID();
    const code = genSshCode();
    const now = Date.now();
    const expiresAt = now + 120_000;
    sshChallenges.set(challengeId, { challengeId, code, createdAt: now, expiresAt, status: 'pending' });
    audit.write({ action: 'auth.ssh_challenge_created', challengeId, ip: normalizeIp(req.socket?.remoteAddress) });
    res.json({
      ok: true,
      challengeId,
      code,
      expiresAt,
      ttlSeconds: 120,
      // StrictHostKeyChecking=accept-new：只凭域名连（本机 known_hosts 里通常只有 IP）时
      // BatchMode 会直接报 Host key verification failed。首连自动记账，之后照常校验。
      command: `ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new ${sa.sshUser}@${sa.host} "node ${sa.scriptPath} ${code}"`,
      sshUser: sa.sshUser,
      host: sa.host,
    });
  });

  // ② 终端核销（仅限服务器本机回环 + 内部密钥双保险；approve-admin.js 调用）
  app.post('/api/internal/ssh-approve', (req, res) => {
    const remote = normalizeIp(req.socket?.remoteAddress);
    if (remote !== '127.0.0.1') {
      audit.write({ action: 'auth.ssh_approve_rejected', reason: 'non-loopback', ip: remote });
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '仅允许在服务器本机（回环地址）调用' });
    }
    const provided = String(req.headers['x-internal-secret'] || '').trim();
    if (!provided || !timingSafeEqualHex(provided, internalSecret)) {
      audit.write({ action: 'auth.ssh_approve_rejected', reason: 'bad-secret', ip: remote });
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '内部密钥校验失败' });
    }
    const code = String(req.body?.code || '').trim().toUpperCase();
    if (!code) return res.status(400).json({ ok: false, code: 'E_INTERNAL', msg: '缺少校验码' });
    for (const ch of sshChallenges.values()) {
      if (ch.code === code) {
        if (ch.status !== 'pending' || Date.now() > ch.expiresAt) {
          sshChallenges.delete(ch.challengeId);
          return res.status(410).json({ ok: false, code: 'E_EXPIRED', msg: '校验码已过期或已使用，请重新发起认证' });
        }
        ch.status = 'approved';
        ch.approvedAt = Date.now();
        audit.write({ action: 'auth.ssh_admin_approved', challengeId: ch.challengeId, actor: 'ssh-admin', ip: remote });
        return res.json({ ok: true, challengeId: ch.challengeId, status: 'approved' });
      }
    }
    return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: '校验码无效，请回到浏览器重新发起认证' });
  });

  // ③ 领取管理员会话（前端 1.5s 轮询；approved 即一次性消费并签发 1 年 Cookie）
  app.post('/api/auth/ssh-claim', (req, res) => {
    if (!guardAuthRate(req, res, 'ssh-claim')) return;
    const challengeId = String(req.body?.challengeId || '').trim();
    const ch = sshChallenges.get(challengeId);
    if (!ch) {
      return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: '挑战不存在或已过期，请重新发起认证' });
    }
    if (Date.now() > ch.expiresAt) {
      sshChallenges.delete(challengeId);
      return res.status(410).json({ ok: false, code: 'E_EXPIRED', msg: '校验码已过期，请重新发起认证' });
    }
    if (ch.status !== 'approved') {
      return res.json({ ok: true, status: 'pending', expiresAt: ch.expiresAt });
    }
    // 一次性消费：领取即删除，同 challengeId 不能再次领取
    sshChallenges.delete(challengeId);
    // 当前浏览器若已绑定本机 Agent（有效设备会话），一并保留本机 deviceId
    let deviceId = null;
    const current = auth.authenticateRequest(req, 'read');
    if (current.ok && current.deviceId && (config.devices || []).some((d) => d.deviceId === current.deviceId)) {
      deviceId = current.deviceId;
    }
    const sess = auth.createAdminSession({ deviceId });
    setSessionCookie(res, sess.token, sess.maxAgeSec);
    audit.write({
      action: 'auth.ssh_admin_claimed',
      actor: sess.actor,
      challengeId,
      deviceId,
      ip: normalizeIp(req.socket?.remoteAddress),
    });
    res.json({
      ok: true,
      status: 'approved',
      actor: sess.actor,
      scopes: sess.scopes,
      maxAgeSec: sess.maxAgeSec,
      deviceId,
      isAdmin: true,
    });
  });

  // ③.5 降级：设备会话从管理员退回普通设备（不清 Cookie，只重签一张不带 admin 的）
  // 「本机组件＝管理员」是默认给的能力，但用户想以普通身份运行时得能收回去。
  app.post('/api/auth/demote', (req, res) => {
    const result = auth.authenticateRequest(req, 'read');
    if (!result.ok) return res.status(401).json({ ok: false, code: 'E_AUTH', msg: '会话已失效，请刷新页面' });
    if (!result.deviceId) {
      return res.status(400).json({ ok: false, code: 'E_INTERNAL', msg: '只有设备会话可以降级为普通身份' });
    }
    const sess = auth.createDeviceSession(result.deviceId, { remember: true, admin: false });
    setSessionCookie(res, sess.token, sess.maxAgeSec);
    audit.write({ action: 'auth.demoted', actor: result.actor, deviceId: result.deviceId, scopes: sess.scopes });
    res.json({ ok: true, deviceId: result.deviceId, scopes: sess.scopes, loginMode: 'device', isAdmin: false });
  });

  // ④ 退出管理员身份（清除 Cookie，前端自动回退为本机主人/访客）
  app.post('/api/auth/admin-logout', (req, res) => {
    res.setHeader('Set-Cookie', `${auth.cookieName}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`);
    audit.write({ action: 'auth.admin_logout', actor: req.auth?.actor || 'unknown', ip: normalizeIp(req.socket?.remoteAddress) });
    res.json({ ok: true });
  });

  // ========== 个人公网模式：服务信息（脱敏，门禁页据此决定渲染逻辑）==========
  app.get('/api/server/info', (_req, res) => {
    res.json({
      ok: true,
      serverMode: config.serverMode,
      personal: isPersonal,
      certFingerprintShort: certFingerprint.slice(0, 16).toUpperCase().replace(/(.{4})/g, '$1 ').trim(),
      certSha256: certFingerprint,
      publicBaseUrl: config.publicBaseUrl,
      guestEnabled: auth.guestPolicy.enabled,
      masterConfigured: auth.hasMasterPassphrase(),
      pairing: {
        enabled: isPersonal,
        requestTtlSec: config.pair.requestTtlSec,
        qrTtlSec: config.pair.qrTtlSec,
      },
      // 已不再下发 cloudOrigin（2026-12-08）：它被任何人访问 /api/server/info 都能读到，
      // 等于向无关访客泄露主人云端地址。前端「去我的云端」入口改为按本机 agent 自报的已加入网判断。
      heartbeatSec: config.heartbeatSec,
      versionInfo,
      time: Date.now(),
    });
  });

  // ========== 内部 CA 分发（公开只读、免登录）==========
  // 为什么公开：本机要信任内部 CA 才打得开站点，而这一步天生发生在「还没有任何身份」之前。
  // 只暴露 CA 公钥材料与安装脚本正文，不含 ca.key / 配置 / 令牌 / 目录清单（设计 §2 安全边界）。
  // 刻意不写 audit：无状态变化、无凭据、无副作用，记了只是噪声（见 implement.md 1.3）。
  // Cache-Control一律 no-store：旧 CA 被浏览器/代理缓存会直接制造「装了还是不受信」的坑 3。

  app.get('/ca.crt', (_req, res) => {
    const ca = readCaCert(config);
    if (!ca) {
      return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: '服务端未生成 CA 证书（certs/ca.crt 不存在）' });
    }
    res.setHeader('Content-Type', 'application/x-x509-ca-cert');
    res.setHeader('Cache-Control', 'no-store');
    res.send(ca.pem);
  });

  // 脚本正文与 deploy/ 同源（readScript 直读仓库文件），避免「下载到的脚本和实际部署不一致」
  const sendCaScript = (kind, contentType) => (_req, res) => {
    const text = readScript(kind);
    if (!text) {
      return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: `服务端未提供 install-ca.${kind}（deploy/ 部署不完整）` });
    }
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'no-store');
    res.send(text);
  };
  app.get('/ca/install-ca.ps1', sendCaScript('ps1', 'text/plain; charset=utf-8'));
  app.get('/ca/install-ca.sh', sendCaScript('sh', 'text/x-shellscript; charset=utf-8'));

  // ========== 个人主口令登录（设计 09 §3.2 场景 B 兜底 / 首台认领）==========
  app.post('/api/auth/master-login', (req, res) => {
    if (!guardAuthRate(req, res, 'master-login')) return;
    const ip = auth.getClientIp(req);
    if (!isPersonal) {
      return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: '当前为局域网模式，不支持主口令登录' });
    }
    if (!auth.hasMasterPassphrase()) {
      return res
        .status(409)
        .json({ ok: false, code: 'E_UNCONFIGURED', msg: '服务器尚未设置个人主口令，请先在服务器执行 init-config --mode personal' });
    }
    const passphrase = String(req.body?.passphrase || '');
    if (!passphrase) return res.status(400).json({ ok: false, code: 'E_BAD_REQ', msg: '请输入个人主口令' });
    // 同 IP 连续错 5 次锁 15 分钟（设计 09 §9.2.4；可用 auth.masterLogin 覆盖阈值）
    const lockCfg = config.auth.masterLogin || {};
    const failLimit = Number(lockCfg.limit) || 5;
    const lockMs = Number(lockCfg.lockMs) || 15 * 60 * 1000;
    if (!auth.verifyMasterPassphrase(passphrase)) {
      auth.recordLoginFailure(ip, 'master-login', { limit: failLimit, lockMs });
      audit.write({ action: 'auth.master_login_failed', ip });
      return res.status(401).json({ ok: false, code: 'E_AUTH', msg: '主口令不正确' });
    }
    auth.clearLoginFailure(ip, 'master-login');
    const sess = auth.createMasterSession();
    setSessionCookie(res, sess.token, sess.maxAgeSec);
    audit.write({ action: 'auth.master_login_ok', actor: sess.actor, ip });
    res.json({ ok: true, actor: sess.actor, isMaster: true, isAdmin: true, scopes: sess.scopes, maxAgeSec: sess.maxAgeSec });
  });

  // ========== 6 位码反向审批（新设备敲门 → 旧设备/手机同意）==========

  // ① 新设备敲门（公开 + 严格限流）
  app.post('/api/pair/request', (req, res) => {
    if (!guardAuthRate(req, res, 'pair-request')) return;
    if (!isPersonal) return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: '当前服务未开启个人配对' });
    const deviceName = String(req.body?.deviceName || '').trim();
    const platform = String(req.body?.platform || '').trim();
    const deviceKind = String(req.body?.deviceKind || 'desktop');
    const data = pairing.createRequest({
      deviceName,
      platform,
      deviceKind,
      ip: normalizeIp(req.socket?.remoteAddress),
    });
    res.json({ ok: true, ...data, serverTime: Date.now() });
  });

  // ② 新设备轮询（凭 requestId + pollSecret；获批后一次性换凭证）
  app.get('/api/pair/status/:requestId', (req, res) => {
    if (!guardAuthRate(req, res, 'pair-status')) return;
    try {
      const data = pairing.consumeStatus(req.params.requestId, String(req.query.pollSecret || ''));
      // 获批：给当前浏览器签发 1 年设备会话 Cookie（手机/新电脑直接可用）
      if (data.status === 'approved' && data.deviceId) {
        const sess = auth.createDeviceSession(data.deviceId, { remember: true });
        setSessionCookie(res, sess.token, sess.maxAgeSec);
        audit.write({ action: 'auth.pair_device_login', deviceId: data.deviceId, ip: normalizeIp(req.socket?.remoteAddress) });
        return res.json({ ok: true, ...data, cookieIssued: true, maxAgeSec: sess.maxAgeSec });
      }
      res.json({ ok: true, ...data });
    } catch (err) {
      const status = err.code === 'E_AUTH' ? 401 : err.code === 'E_EXPIRED' ? 410 : err.code === 'E_NOFILE' ? 404 : 400;
      res.status(status).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
    }
  });

  // ③ 主人拉取待审批列表（电脑/手机均可）
  app.get('/api/pair/pending', ownerGuard, (_req, res) => {
    res.json({ ok: true, requests: pairing.listPending(), serverTime: Date.now() });
  });

  // ④ 主人审批
  app.post('/api/pair/:requestId/decide', ownerGuard, (req, res) => {
    try {
      const action = String(req.body?.action || '');
      const deviceKind = String(req.body?.deviceKind || '');
      const data = pairing.decide(req.params.requestId, action, { deviceKind });
      audit.write({ action: 'pair.decide', actor: req.auth.actor, requestId: req.params.requestId, decision: action });
      res.json({ ok: true, ...data });
    } catch (err) {
      const status = err.code === 'E_EXPIRED' ? 410 : err.code === 'E_NOFILE' ? 404 : err.code === 'E_BUSY' ? 409 : 400;
      res.status(status).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
    }
  });

  // ⑤ 生成 5 分钟一次性手机扫码凭证（纯本地 SVG 二维码由前端渲染）
  app.post('/api/pair/qr-create', ownerGuard, (req, res) => {
    if (!isPersonal) return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: '当前服务未开启个人配对' });
    const qr = pairing.createQrToken({ label: String(req.body?.label || '').trim() });
    audit.write({ action: 'pair.qr_created', actor: req.auth.actor });
    res.json({ ok: true, ...qr });
  });

  // ⑥ 手机扫码打开（一次性）：登记 mobile 设备并直接签发会话 Cookie
  app.get('/pair/:token', (req, res) => {
    const token = String(req.params.token || '');
    // 安装页（合体安装脚本说明）与二维码认领共用同一路径前缀，先判断安装 Token
    if (pairing.getInstallToken(token)) {
      return sendPairInstallPage(res, token);
    }
    const isQr = token.startsWith('q-');
    if (!isQr) return res.status(410).type('text/html; charset=utf-8').send(pairExpiredHtml());
    try {
      const curAuth = auth.authenticateRequest(req, 'read');
      const { deviceId } = pairing.claimQrToken(token, {
        existingDeviceId: curAuth.ok ? curAuth.deviceId : null,
      });
      const sess = auth.createDeviceSession(deviceId, { remember: true });
      setSessionCookie(res, sess.token, sess.maxAgeSec);
      audit.write({ action: 'auth.qr_login', deviceId, ip: normalizeIp(req.socket?.remoteAddress) });
      res.setHeader('Cache-Control', 'no-store');
      res.redirect(302, '/');
    } catch (err) {
      res.status(410).type('text/html; charset=utf-8').send(pairExpiredHtml(err.message));
    }
  });

  const pairExpiredHtml = (msg = '') => `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /><title>二维码已失效</title>
<style>body{font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;background:#fbfbfa;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center;color:#1f1f1f}div{max-width:360px;padding:28px;background:#fff;border:1px solid #ebebea;border-radius:14px;text-align:center;font-size:14px;line-height:1.6}h1{font-size:17px;margin:0 0 8px}p{color:#5c5b57;margin:0}</style></head>
<body><div><h1>🔒 二维码已失效</h1><p>${escapeForHtml(msg || '这张二维码已被使用或超过 5 分钟有效期。')}</p></div></body></html>`;

  // ⑦ 合体安装：脚本 + 安装说明页 + bundle
  const installShHandler = (req, res) => {
    const sess = pairing.getInstallToken(req.params.token);
    if (!sess) return res.status(410).type('text/plain').send('# 安装链接已过期或已被使用');
    audit.write({ action: 'pair.installer_downloaded', deviceId: sess.deviceId, platform: 'unix' });
    noStore(res, 'text/plain; charset=utf-8');
    res.send(buildPairInstallSh({ config, sess, installToken: req.params.token }));
  };
  const installPs1Handler = (req, res) => {
    const sess = pairing.getInstallToken(req.params.token);
    if (!sess) return res.status(410).type('text/plain').send('# 安装链接已过期或已被使用');
    audit.write({ action: 'pair.installer_downloaded', deviceId: sess.deviceId, platform: 'windows' });
    noStore(res, 'text/plain; charset=utf-8');
    res.send(buildPairInstallPs1({ config: { ...config, __certSha256: certFingerprint }, sess, installToken: req.params.token }));
  };
  // 双击即装（.cmd 自提权 + 下载 ps1），普通用户不需要开 PowerShell
  const installCmdHandler = (req, res) => {
    const sess = pairing.getInstallToken(req.params.token);
    if (!sess) return res.status(410).type('text/plain').send('rem expired');
    audit.write({ action: 'pair.installer_downloaded', deviceId: sess.deviceId, platform: 'windows-cmd' });
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Disposition', `attachment; filename="AnyDoor-Setup.cmd"`);
    res.send(buildPairInstallCmd({ config, installToken: req.params.token }));
  };
  const bundleHandler = (req, res) => {
    const sess = pairing.getInstallToken(req.params.token);
    if (!sess) return res.status(410).json({ ok: false, code: 'E_EXPIRED', msg: '安装链接已过期或已被使用' });
    try {
      const bundle = buildPairBundle({ config, sess, installToken: req.params.token });
      noStore(res, 'application/json; charset=utf-8');
      res.json(bundle);
    } catch (err) {
      res.status(500).json({ ok: false, code: 'E_INTERNAL', msg: err.message });
    }
  };
  const sendPairInstallPage = (res, token) => {
    const sess = pairing.getInstallToken(token);
    if (!sess) return res.status(410).type('text/html; charset=utf-8').send(pairExpiredHtml('安装链接已过期。'));
    const isWin = /win/i.test(sess.platform || '');
    const cmd = isWin
      ? `curl.exe -fsSk ${config.publicBaseUrl}/pair/${token}/install.ps1 -o "$env:TEMP\\anydoor-install.ps1"; if (Test-Path "$env:TEMP\\anydoor-install.ps1") { powershell -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\\anydoor-install.ps1" }`
      : `curl -fsSk ${config.publicBaseUrl}/pair/${token}/install.sh | sh`;
    noStore(res, 'text/html; charset=utf-8');
    res.send(`<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /><title>接入 LocalLink</title>
<style>body{font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;background:#fbfbfa;margin:0;padding:32px;color:#1f1f1f}.card{max-width:640px;margin:0 auto;background:#fff;border:1px solid #ebebea;border-radius:14px;padding:26px}h1{font-size:19px;margin:0 0 6px}p{color:#5c5b57;font-size:13.5px;line-height:1.6}pre{background:#18181b;color:#e4e4e7;padding:12px 14px;border-radius:9px;overflow:auto;font-size:12.5px;white-space:pre-wrap;word-break:break-all}.badge{display:inline-block;font-size:11px;padding:2px 8px;border-radius:99px;background:#e6f6ec;color:#157a3f}</style></head>
<body><div class="card"><span class="badge">🔒 一次性安装凭证</span><h1>接入「${escapeForHtml(sess.label || '我的云端')}」</h1>
<p>下面一条命令一次装完：后台 Agent（开机自启、默认仅收发）+ locallink Skill + 多环境 CLI 配置，并自动校验服务器证书指纹。</p>
<pre>${escapeForHtml(cmd)}</pre>
<p>Windows 也可直接下载 <a href="/pair/${token}/install.ps1">PowerShell 安装脚本</a>；macOS/Linux 用 <a href="/pair/${token}/install.sh">install.sh</a>。</p>
</div></body></html>`);
  };

  // 运行时安装包下载（绑定一次性配对安装令牌，防公网被刷流量；未缓存返回 404 供脚本自动回退镜像）
  const pairRuntimeHandler = (req, res) => {
    const sess = pairing.getInstallToken(req.params.token);
    if (!sess) return res.status(410).json({ ok: false, code: 'E_EXPIRED', msg: '安装链接已过期或已被使用' });
    return streamRuntimeFile(req, res, config, req.params.file);
  };

  const pairDiagHandler = (req, res) => {
    const sess = pairing.getInstallToken(req.params.token);
    if (!sess) return res.status(410).json({ ok: false, code: 'E_EXPIRED', msg: '安装链接已过期或已被使用' });
    return handleDiagUpload(req, res, {
      source: 'pair',
      deviceId: sess.deviceId,
      label: sess.label || '',
      platform: sess.platform || '',
    });
  };

  app.get('/pair/:token/install.sh', installShHandler);
  app.get('/pair/:token/install.ps1', installPs1Handler);
  app.get('/pair/:token/install.cmd', installCmdHandler);
  app.get('/pair/:token/bundle.json', bundleHandler);
  app.get('/pair/:token/runtime/:file', pairRuntimeHandler);
  app.head('/pair/:token/runtime/:file', pairRuntimeHandler);
  app.post('/pair/:token/diag', pairDiagHandler);

  // ⑧ 已认证浏览器登记/续绑为固定手机身份（无 Agent 的纯 Web/PWA 设备）
  app.post('/api/devices/register-mobile', ownerGuard, (req, res) => {
    if (!isPersonal) return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: '当前服务未开启个人模式' });
    try {
      const data = pairing.registerMobile({
        label: String(req.body?.label || '').trim(),
        existingDeviceId: req.auth.deviceId || null,
        clientId: String(req.body?.clientId || '').trim(),
        knownDeviceId: String(req.body?.knownDeviceId || '').trim(),
      });
      // 首次创建或通过 clientId/knownDeviceId 从主口令会话恢复绑定时，统一签发绑定该手机 deviceId 的 1 年 Cookie
      if (!data.existing || req.auth.deviceId !== data.deviceId) {
        const sess = auth.createDeviceSession(data.deviceId, { remember: true });
        setSessionCookie(res, sess.token, sess.maxAgeSec);
      }
      res.json({
        ok: true,
        deviceId: data.deviceId,
        label: data.label || '',
        deviceToken: data.deviceToken || null,
        deviceKind: 'mobile',
        existing: !!data.existing,
      });
    } catch (err) {
      res.status(400).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
    }
  });

  // 通用退出登录：清 Cookie 即可（个人模式下用于"回到未连接"重新走认领/审批流程）
  app.post('/api/auth/logout', (req, res) => {
    res.setHeader('Set-Cookie', `${auth.cookieName}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`);
    audit.write({
      action: 'auth.logout',
      actor: req.auth?.actor || 'anonymous',
      ip: normalizeIp(req.socket?.remoteAddress),
    });
    res.json({ ok: true });
  });

  // 本机/管理员查看来访者 + 拉黑
  app.get('/api/devices/:deviceId/guests', auth.middleware('read'), (req, res) => {
    const { deviceId } = req.params;
    if (!assertDeviceAccess(req, res, deviceId, 'read')) return;
    if (req.auth.guestId) return res.status(403).json({ ok: false, code: 'E_DENY', msg: '访客无权查看来访列表' });
    const device = config.devices.find((d) => d.deviceId === deviceId) || {};
    const blocked = Array.isArray(device.blockedGuests) ? device.blockedGuests : [];
    res.json({
      ok: true,
      guests: auth.listGuests().map((g) => ({
        ...g,
        avatar: auth.getGuest(g.id)?.avatar || avatarFor(`guest:${g.id}`),
        blocked: blocked.includes(g.id),
      })),
      blocked,
    });
  });

  app.post('/api/devices/:deviceId/guests/block', auth.middleware('read'), (req, res) => {
    const { deviceId } = req.params;
    if (!assertDeviceAccess(req, res, deviceId, 'read')) return;
    if (req.auth.guestId) return res.status(403).json({ ok: false, code: 'E_DENY', msg: '访客无权拉黑' });
    const guestId = String(req.body?.guestId || '').trim();
    const blocked = req.body?.blocked !== false;
    try {
      const list = auth.setGuestBlocked(deviceId, guestId, blocked);
      audit.write({ action: blocked ? 'guest.blocked' : 'guest.unblocked', actor: req.auth.actor, deviceId, guestId });
      res.json({ ok: true, blocked: list });
    } catch (err) {
      res.status(400).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
    }
  });

  // 本机接受/拒绝隔离目录里的访客文件
  app.post('/api/devices/:deviceId/guests/accept', auth.middleware('read'), async (req, res) => {
    const { deviceId } = req.params;
    if (!assertDeviceAccess(req, res, deviceId, 'transfer')) return;
    if (req.auth.guestId) return res.status(403).json({ ok: false, code: 'E_DENY', msg: '访客无权接受文件' });
    const guestId = String(req.body?.guestId || '').trim();
    const filename = String(req.body?.filename || '').trim();
    const action = String(req.body?.action || 'accept');
    if (!guestId || !filename) return res.status(400).json({ ok: false, code: 'E_INTERNAL', msg: '缺少 guestId/filename' });
    // 用相对收件箱的路径，由被控端自己拼绝对路径（避免服务端依赖安装目录约定）
    const from = `guests\\${guestId}\\${filename}`;
    const to = filename;
    try {
      const rpcData =
        action === 'accept'
          ? await hub.sendRpc(deviceId, 'file.move', { from, to, conflict: 'rename' }, 20000)
          : await hub.sendRpc(deviceId, 'file.move', { from, to: '', deleteOnly: true }, 20000);
      audit.write({ action: `guest.file_${action}`, actor: req.auth.actor, deviceId, guestId, filename });
      res.json({ ok: true, ...rpcData });
    } catch (err) {
      const status = err.code === 'E_OFFLINE' ? 503 : err.code === 'E_DENY' ? 403 : 400;
      res.status(status).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
    }
  });

  // ========== 本机自动认领（同源 IP 匹配）==========
  // 背景（2026-12-09 实测）：Chrome 的 Local Network Access 策略会把「https 公网页面
  // 去 fetch http://127.0.0.1:8137/identity」直接拒掉（ERR_FAILED / blocked by CORS
  // “Permission was denied for this request to access the `loopback` address space”）。
  // 于是：本机 Agent 明明在线，网页却拿不到自证 → 被拦到门禁页 → 被迫输入主口令。
  // 兜底：Agent 连服务端时的出口 IP 与浏览器相同，服务端据此就能认出「这台机器」。
  //
  // 安全边界：
  //   · 仅个人模式下默认开启（公司内网模式必须显式 enabled:true）；
  //   · 只允许「此刻在线、且连接 IP 与浏览器 IP 完全相等」的设备，离线不可认领；
  //   · 多个候选时不自作主张，由用户在页面上选；
  //   · 全部写审计（auth.ip_claim_ok / auth.ip_claim_denied），带限流。
  const ipClaimPolicy = () => {
    const cfg = (auth.config.auth && auth.config.auth.ipClaim) || {};
    const personal = config.serverMode === 'personal';
    return {
      enabled: cfg.enabled === true || (personal && cfg.enabled !== false),
      // auto：页面无需点击直接换会话；false（默认）需要用户点一下「就是我」
      auto: cfg.auto === true,
    };
  };

  /** 与浏览器同 IP 且此刻在线的设备（候选清单） */
  const ipClaimCandidates = (req) => {
    const ip = normalizeIp(req.socket?.remoteAddress);
    if (!ip || ip === 'unknown') return { ip, list: [] };
    const list = deviceViewList()
      .filter((d) => d.online && d.remoteIp && normalizeIp(d.remoteIp) === ip)
      .map((d) => ({ deviceId: d.deviceId, label: d.label || '', hostname: d.hostname || '', os: d.os || '' }));
    return { ip, list };
  };

  app.get('/api/auth/ip-claim', (req, res) => {
    const policy = ipClaimPolicy();
    if (!policy.enabled) return res.json({ ok: true, data: { enabled: false, candidates: [] } });
    const { list } = ipClaimCandidates(req);
    res.json({ ok: true, data: { enabled: true, auto: policy.auto, candidates: list } });
  });

  app.post('/api/auth/ip-claim', (req, res) => {
    if (!guardAuthRate(req, res, 'device-login')) return;
    const policy = ipClaimPolicy();
    const ip = normalizeIp(req.socket?.remoteAddress);
    if (!policy.enabled) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '本机自动认领已关闭' });
    }
    const { list } = ipClaimCandidates(req);
    const wanted = String(req.body?.deviceId || '');
    const hit = wanted ? list.find((d) => d.deviceId === wanted) : list.length === 1 ? list[0] : null;
    if (!hit) {
      auth.recordLoginFailure(ip, 'device-login');
      audit.write({ action: 'auth.ip_claim_denied', ip, wanted, candidates: list.map((d) => d.deviceId) });
      return res.status(401).json({
        ok: false,
        code: 'E_AUTH',
        msg: list.length ? '请选择要认领的本机设备' : '这台电脑没有在线的本机组件（先装好本机组件，或用主口令认领）',
        candidates: list,
      });
    }
    const { token, maxAgeSec, scopes, actor } = auth.createDeviceSession(hit.deviceId, { remember: true });
    setSessionCookie(res, token, maxAgeSec);
    audit.write({ action: 'auth.ip_claim_ok', deviceId: hit.deviceId, ip, actor });
    res.json({ ok: true, actor, deviceId: hit.deviceId, label: hit.label, scopes, maxAgeSec, loginMode: 'device' });
  });

  // ========== 设备免登录（每台电脑 = 一个身份）==========
  // 浏览器同机请求 http://127.0.0.1:<identityPort>/identity 拿到 {deviceId, webLoginKey}，
  // 这里校验 key 与设备 WSS 上报的一致，通过就直接发会话 Cookie（无需密码）。
  app.post('/api/auth/device-login', (req, res) => {
    if (!guardAuthRate(req, res, 'device-login')) return;
    const ip = auth.getClientIp(req);
    const { deviceId, key } = req.body || {};
    const policy = auth.deviceLoginPolicy;
    if (!policy.enabled) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '设备免登录已关闭' });
    }
    // 未知 deviceId（多为同机另一个服务端的 Agent）不计入登录失败次数，
    // 否则一台机器上残留几个 Agent 就会把正常设备锁死。
    if (!(config.devices || []).some((d) => d.deviceId === String(deviceId || ''))) {
      audit.write({ action: 'auth.device_login_unknown', deviceId: String(deviceId || ''), ip });
      return res.status(401).json({ ok: false, code: 'E_AUTH', msg: '该设备未登记在本服务端' });
    }
    const expected = hub.getWebLoginKey(String(deviceId || ''));
    const provided = String(key || '');
    if (!expected || !provided || expected.length !== provided.length ||
        !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(provided))) {
      auth.recordLoginFailure(ip, 'device-login');
      audit.write({ action: 'auth.device_login_failed', deviceId: String(deviceId || ''), ip });
      return res.status(401).json({ ok: false, code: 'E_AUTH', msg: '设备凭据无效或设备离线' });
    }
    const dev = config.devices.find((d) => d.deviceId === deviceId);
    const { token, maxAgeSec, scopes, actor } = auth.createDeviceSession(String(deviceId), { remember: true });
    setSessionCookie(res, token, maxAgeSec);
    audit.write({ action: 'auth.device_login_ok', deviceId, label: dev?.label || '', ip, actor });
    res.json({ ok: true, actor, deviceId, label: dev?.label || '', scopes, maxAgeSec, loginMode: 'device' });
  });

  // 设备令牌登录（设计 §15.2 路 B）：给没有 Agent、拿不到 webLoginKey 的机器（CI / 外部项目服务）
  // 一个用 deviceToken 换会话的入口。凭据就是 Agent 连 WSS 用的同一份令牌，不扩大攻击面；
  // 而且只能拿到 DEVICE_SCOPES（read/transfer/exec），拿不到 admin。
  app.post('/api/auth/device-token-login', (req, res) => {
    if (!guardAuthRate(req, res, 'device-token-login')) return;
    const ip = auth.getClientIp(req);
    const deviceId = String(req.body?.deviceId || '').trim();
    const deviceToken = String(req.body?.deviceToken || '').trim();
    const policy = auth.deviceLoginPolicy;
    if (!policy.enabled) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '设备登录已关闭' });
    }
    // 统一失败文案：不区分「设备不存在」与「令牌不对」，避免被用来探测 deviceId
    const entry = deviceId && deviceToken ? auth.verifyDevice(deviceId, deviceToken) : null;
    if (!entry) {
      auth.recordLoginFailure(ip, 'device-token-login');
      audit.write({ action: 'auth.device_token_login_failed', deviceId, ip });
      return res.status(401).json({ ok: false, code: 'E_AUTH', msg: '设备凭据无效' });
    }
    const { token, maxAgeSec, scopes, actor } = auth.createDeviceSession(deviceId, { remember: true });
    setSessionCookie(res, token, maxAgeSec);
    audit.write({ action: 'auth.device_token_login_ok', deviceId, label: entry.label || '', ip, actor });
    res.json({
      ok: true,
      actor,
      deviceId,
      label: entry.label || '',
      scopes,
      maxAgeSec,
      loginMode: 'device',
    });
  });

  app.get('/api/auth/me', (req, res) => {
    const result = auth.authenticateRequest(req, 'read');
    if (!result.ok) {
      return res.status(401).json({
        ok: false,
        authenticated: false,
        deviceLoginEnabled: auth.deviceLoginPolicy.enabled,
        rememberTtlDays: auth.config.auth.rememberTtlDays,
        serverMode: config.serverMode,
        guestEnabled: auth.guestPolicy.enabled,
        masterConfigured: auth.hasMasterPassphrase(),
      });
    }
    const meEntry = result.deviceId ? (config.devices.find((d) => d.deviceId === result.deviceId) || {}) : {};
    res.json({
      ok: true,
      authenticated: true,
      actor: result.actor,
      isAdmin: (result.scopes || []).includes('admin'),
      isMaster: !!result.isMaster,
      isOwner: isOwnerSession(result),
      deviceKind: meEntry.deviceKind || 'desktop',
      serverMode: config.serverMode,
      // 已不再下发 cloudOrigin（2026-12-08）：见 /api/server/info 上方注释
      // 三层身份（设计 08 §2）：admin（SSH 认证）/ device（本机主人）/ guest（未装 Agent）
      loginMode: result.deviceId ? 'device' : result.isAdmin ? 'admin' : 'guest',
      actorKind: result.deviceId ? 'device' : result.isAdmin ? 'admin' : 'guest',
      guestId: result.guestId || null,
      displayName: result.guestId
        ? (auth.getGuest(result.guestId)?.name || nameFromSeed(`guest:${result.guestId}`))
        : null,
      avatar:
        result.guestId
          ? (auth.getGuest(result.guestId)?.avatar || avatarFor(`guest:${result.guestId}`))
          : result.deviceId
            ? (meEntry.avatar || avatarFor(`device:${result.deviceId}`))
            : null,
      deviceId: result.deviceId || null,
      deviceLabel: result.deviceId ? meEntry.label || '' : '',
      deviceLoginEnabled: auth.deviceLoginPolicy.enabled,
      scopes: result.scopes,
      clientIp: normalizeIp(req.socket?.remoteAddress),
      rememberTtlDays: auth.config.auth.rememberTtlDays,
      // 授权摘要（只给计数，列表走 /api/grants/self）：前端据此决定是否渲染入口
      grants: (() => {
        const mine = result.deviceId ? grants.listForDevice(result.deviceId) : null;
        return {
          enforce: grants.enforceMode(),
          outgoingCount: mine ? mine.outgoing.filter((g) => g.active).length : 0,
          incomingCount: mine ? mine.incoming.filter((g) => g.active).length : 0,
          pendingCount: mine
            ? mine.pendingMine.length
            : isOwnerSession(result)
              ? grants.listPending().length
              : 0,
        };
      })(),
      // CLI/AI 凭证：谁能申请（有设备身份即可）、我有几张、有几条在等审批
      tokens: (() => {
        const mine = result.deviceId ? auth.listTokensForDevice(result.deviceId) : [];
        return {
          canRequest: !!result.deviceId,
          canApprove: isOwnerSession(result),
          mineCount: mine.filter((t) => t.status === 'active').length,
          pendingCount: isOwnerSession(result)
            ? tokenRequests.listPending().length
            : result.deviceId
              ? tokenRequests.listForDevice(result.deviceId).length
              : 0,
        };
      })(),
    });
  });

  // ========== 设备授权（Grant）：申请 / 审批 / 吊销 ==========
  // 设计：docs/design/2026-12-08-设备授权-grant.md
  // 一句话：设备即身份；操作别的设备要申请，人批 N 天，到期自动失效，随时可吊销。
  const grantHttpStatus = (code) =>
    ({
      E_NOFILE: 404,
      E_EXISTS: 409,
      E_COOLDOWN: 429,
      E_SELF_APPROVE: 403,
      E_DENY_DEVICE: 400,
      E_SELF: 400,
      E_BAD_REQ: 400,
      E_LIMIT: 400,
      E_NOT_TARGET: 400,
      E_DENY: 403,
    })[code] || 400;

  const grantFail = (res, err) =>
    res.status(grantHttpStatus(err.code)).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });

  /** 申请方：必须持有设备身份（Bearer Token 没有 deviceId，不能申请） */
  app.post('/api/grants/request', auth.middleware('read'), (req, res) => {
    const bound = req.auth?.deviceId;
    if (!bound) {
      return res.status(400).json({
        ok: false,
        code: 'E_DENY_DEVICE',
        msg: '申请授权需要以设备身份发起（当前会话没有绑定设备）。CLI 请先登录设备身份。',
      });
    }
    try {
      const body = req.body || {};
      const targets = Array.isArray(body.targets) && body.targets.length ? body.targets : body.targetDeviceId;
      const data = grants.createRequest({
        granteeDeviceId: bound,
        targetDeviceIds: targets,
        scopes: body.scopes,
        days: body.days,
        reason: body.reason,
        requestedBy: req.auth.actor,
      });
      res.json({ ok: true, data });
    } catch (err) {
      grantFail(res, err);
    }
  });

  /** 免 Cookie 轮询审批结果（CLI 的 grant wait 用它；凭 pollSecret） */
  app.get('/api/grants/status/:requestId', (req, res) => {
    try {
      res.json({ ok: true, data: grants.status(req.params.requestId, req.query.secret) });
    } catch (err) {
      grantFail(res, err);
    }
  });

  /** 本机视角：我给出去的 / 别人给我的 / 我还在等的 */
  app.get('/api/grants/self', auth.middleware('read'), (req, res) => {
    const bound = req.auth?.deviceId;
    if (!bound) {
      return res.status(400).json({ ok: false, code: 'E_DENY_DEVICE', msg: '当前会话没有绑定设备' });
    }
    res.json({ ok: true, data: grants.listForDevice(bound) });
  });

  /** 管理员：全部授权 + 待审批申请 */
  app.get('/api/grants', ownerGuard, (req, res) => {
    res.json({ ok: true, data: grants.listAll({ status: String(req.query.status || 'all') }) });
  });

  /** 管理员：批准 / 拒绝。申请人不能自批（agent 不得自助提权） */
  app.post('/api/grants/:requestId/decide', ownerGuard, (req, res) => {
    try {
      const data = grants.decide(req.params.requestId, {
        action: String(req.body?.action || ''),
        days: req.body?.days,
        scopes: req.body?.scopes,
        note: req.body?.note,
        actor: req.auth.actor,
        approverDeviceId: req.auth.deviceId || null,
      });
      res.json({ ok: true, data });
    } catch (err) {
      grantFail(res, err);
    }
  });

  /** 吊销：admin / 授权方本人 / 目标机主人 三者都有权（目标机主人优先级最高） */
  app.delete('/api/grants/:grantId', auth.middleware('read'), (req, res) => {
    const grant = grants._grantById(String(req.params.grantId || ''));
    if (!grant) return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: '授权不存在' });
    const bound = req.auth?.deviceId;
    const isAdmin = (req.auth.scopes || []).includes('admin') || req.auth.isMaster;
    const isGrantee = !!bound && bound === grant.granteeDeviceId;
    const isTarget = !!bound && bound === grant.targetDeviceId;
    if (!isAdmin && !isGrantee && !isTarget) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '只有管理员、授权方或目标机主人可以吊销' });
    }
    try {
      const data = grants.revoke(grant.grantId, {
        actor: req.auth.actor,
        byRole: isAdmin ? 'admin' : isTarget ? 'target' : 'grantee',
      });
      res.json({ ok: true, data });
    } catch (err) {
      grantFail(res, err);
    }
  });

  // ========== SSE 实时推送 ==========
  app.get('/api/events', auth.middleware('read'), (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    res.write(`event: init\ndata: ${JSON.stringify({ devices: deviceViewList(), transfers: transfers.listTransfers(), clientIp: normalizeIp(req.socket?.remoteAddress) })}\n\n`);
    sseClients.set(res, { auth: req.auth });
    // mobile 设备（无 WS）：以活跃 SSE 连接作为「手机在线」判定
    const mobileDeviceId = req.auth?.deviceId || null;
    if (mobileDeviceId && isMobileDevice(mobileDeviceId)) {
      hub.markMobileSse(mobileDeviceId, +1);
      broadcastSse('device.online', withAvatar(hub.listDevices().find((d) => d.deviceId === mobileDeviceId)));
    }
    req.on('close', () => {
      sseClients.delete(res);
      if (mobileDeviceId && isMobileDevice(mobileDeviceId)) {
        hub.markMobileSse(mobileDeviceId, -1);
        if ((hub.mobileSse.get(mobileDeviceId) || 0) === 0) {
          broadcastSse('device.offline', { deviceId: mobileDeviceId, connId: `mobile-sse-${mobileDeviceId}` });
        }
      }
    });
  });

  // ========== 设备与业务 API ==========

  /**
   * 设备身份只能操作自己那台设备 —— 但 admin 设备会话（本机连服即管理员）
   * 允许跨设备访问（仅非 admin 的受限设备会话才会被限制在自身 deviceId）。
   * 个人模式（设计 09 §3.1）：已通过审批的个人设备同属 Owner，默认可互访。
   */
  /**
   * 跨设备访问判定（唯一入口，40+ 处路由靠它）。
   *
   * 判定顺序：本机 → 管理员 → 授权关闭 → 有效授权 → 403。
   * need 是本次动作：read / transfer / exec。漏传默认 read（安全侧）。
   */
  const assertDeviceAccess = (req, res, deviceId, need = 'read') => {
    const bound = req.auth && req.auth.deviceId;
    if (!bound || bound === deviceId) return true; // 本机
    if ((req.auth.scopes || []).includes('admin')) return true; // 管理员
    if (grants.enforceMode() === 'off') return true; // personal+auto / never：维持现状

    const grant = grants.hasGrant(bound, deviceId, need);
    if (grant) {
      grants.noteUsage(grant, { actor: req.auth.actor, deviceId, need });
      return true;
    }

    const deny = grants.explainDenied(bound, deviceId, need);
    audit.write({ action: 'grant.denied', actor: req.auth.actor, deviceId, need, code: deny.code });
    res.status(403).json({
      ok: false,
      code: deny.code,
      msg: deny.msg,
      hint: { requestUrl: '/api/grants/request', targetDeviceId: deviceId, need, deviceLabel: grants._label(deviceId) },
    });
    return false;
  };

  app.get('/api/devices', auth.middleware('read'), (req, res) => {
    let devices = deviceViewList();
    // 设计 08：所有已登记的设备都能在左栏看到其他在线设备并向其发消息/传文件；
    // 敏感操作（读文件/下载/存储/删除）由各接口的 assertDeviceAccess 另行限制。
    // 访客只见名字/头像/在线/接单状态，不暴露主机名与内网 IP
    if (req.auth.guestId) {
      devices = devices.map((d) => ({
        deviceId: d.deviceId,
        label: d.name,
        name: d.name,
        avatar: d.avatar,
        online: d.online,
        presence: d.presence,
        capabilities: d.capabilities,
      }));
    }
    res.json({ ok: true, devices });
  });

  // ========== 自助安装（打开网页即可装本机组件，管理员不用点「新增设备」）==========
  app.post('/api/devices/self-enroll', (req, res) => {
    if (!guardAuthRate(req, res, 'self-enroll')) return;
    if (auth.config.auth.allowSelfEnroll === false) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '自助安装已关闭，请让管理员生成安装包' });
    }

    // 一台机器只要一个身份：浏览器把本机 Agent 自证（deviceId + webLoginKey）带上来，
    // 如果这台机器已经有连着服务器的 Agent，就拒绝再生成第二个身份（否则同一台机器会出现两个“用户”）
    const knownDeviceId = String(req.body?.deviceId || '').trim();
    const knownKey = String(req.body?.key || '');
    if (knownDeviceId && knownKey) {
      const expected = hub.getWebLoginKey(knownDeviceId);
      if (
        expected &&
        expected.length === knownKey.length &&
        crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(knownKey))
      ) {
        const known = config.devices.find((d) => d.deviceId === knownDeviceId) || {};
        return res.status(409).json({
          ok: false,
          code: 'E_EXISTS',
          msg: `本机已登记为「${known.label || knownDeviceId}」，一台机器只需要一个身份；如需重装，请先在该设备网页上点「移除本机组件」`,
        });
      }
    }

    const deviceId = crypto.randomUUID();
    const label = randomName();
    const deviceToken = crypto.randomBytes(32).toString('hex');
    const setupToken = crypto.randomBytes(24).toString('hex');
    const expiresAt = Date.now() + 15 * 60 * 1000;

    // 「移除本机组件」后装回来：浏览器还拿着这台设备的会话（身份是被保留的），
    // 直接复用同一 deviceId 并轮换 token，不再新建身份、不需要审批、不需要口令。
    // 这样重装后仍是同一台设备：聊天记录、授权、名字、头像全部接上。
    const reuseToken = crypto.randomBytes(32).toString('hex');
    const ownDeviceId = (() => {
      const cur = auth.authenticateRequest(req, 'read');
      if (cur.ok && cur.deviceId) {
        const exists = (config.devices || []).some((d) => d.deviceId === cur.deviceId);
        if (exists) return cur.deviceId;
      }
      // 防连点制造幽灵设备：同一来源 IP 在 60 秒内已有未上线过的 selfEnrolled 待装记录则直接复用
      const reqIp = normalizeIp(req.socket?.remoteAddress);
      const now = Date.now();
      const recentPending = (config.devices || []).find(
        (d) => d.selfEnrolled && !d.lastSeenAt && d.enrollIp === reqIp && now - Number(d.createdAt || 0) < 60_000
      );
      return recentPending ? recentPending.deviceId : null;
    })();
    // 安装目录：用户在网页上自己选（默认 C:\LocalLink），不合法性直接 400
    let installBaseDir;
    try {
      installBaseDir = normalizeInstallDir(req.body?.installBaseDir, DEFAULT_INSTALL_DIR);
    } catch (err) {
      return res.status(400).json({ ok: false, code: 'E_BAD_INSTALL_DIR', msg: err.message });
    }
    // 安装时由目标机器自己弹目录选择框（浏览器拿不到远程磁盘，只能在那台机器上选）
    const pickDir = req.body?.pickDir === true || req.body?.pickDir === 1 || req.body?.pickDir === 'true';
    // 客户端平台决定装什么：Windows 用 .cmd + agent.exe，macOS/Linux 用 install.sh + agent-node 源码
    const rawPlatform = String(req.body?.platform || '').toLowerCase();
    const clientPlatform = ['windows', 'macos', 'linux'].includes(rawPlatform) ? rawPlatform : 'windows';
    const unixPlatform = clientPlatform === 'macos' || clientPlatform === 'linux';
    if (clientPlatform === 'windows' && !fs.existsSync(getAgentExePath())) {
      // 只在 Windows 路径上卡住：macOS/Linux 不需要 exe，不能被这个检查误伤
      return res.status(503).json({
        ok: false,
        code: 'E_NO_AGENT',
        msg: '服务器上缺少 Windows 安装包（agent/bin/AnyDoorAgent.exe）。macOS / Linux 不受影响，请在那台电脑上重新点一次',
      });
    }

    try {
      if (ownDeviceId) {
        // 复用路径：只轮换 token，保留 label / 头像 / 授权 / 历史
        const rawCfg = JSON.parse(fs.readFileSync(config.configPath, 'utf8'));
        const target = (rawCfg.devices || []).find((d) => d.deviceId === ownDeviceId);
        if (target) {
          target.tokenSha256 = sha256Hex(reuseToken);
          target.uninstalledAt = null;
          target.selfEnrolled = true;
          fs.writeFileSync(config.configPath, JSON.stringify(rawCfg, null, 2) + '\n', 'utf8');
        }
        const live = config.devices.find((d) => d.deviceId === ownDeviceId);
        if (live) {
          live.tokenSha256 = sha256Hex(reuseToken);
          live.uninstalledAt = null;
          live.selfEnrolled = true;
        }
      } else {
        const rawCfg = JSON.parse(fs.readFileSync(config.configPath, 'utf8'));
        if (!Array.isArray(rawCfg.devices)) rawCfg.devices = [];
        const entry = {
          deviceId,
          label,
          tokenSha256: sha256Hex(deviceToken),
          selfEnrolled: true,
          enrollIp: normalizeIp(req.socket?.remoteAddress),
          createdAt: Date.now(),
        };
        rawCfg.devices.push(entry);
        fs.writeFileSync(config.configPath, JSON.stringify(rawCfg, null, 2) + '\n', 'utf8');
        config.devices.push(entry);
      }
    } catch (err) {
      return res.status(500).json({ ok: false, code: 'E_INTERNAL', msg: '写入配置失败: ' + err.message });
    }

    // 复用身份时：对外一切用原 deviceId / 原 label，token 用新轮换出来的
    const finalDeviceId = ownDeviceId || deviceId;
    const finalLabel = (config.devices || []).find((d) => d.deviceId === finalDeviceId)?.label || label;
    const finalToken = ownDeviceId ? reuseToken : deviceToken;

    setupSessions.set(setupToken, {
      deviceId: finalDeviceId,
      deviceToken: finalToken,
      label: finalLabel,
      installBaseDir,
      pickDir,
      platform: clientPlatform,
      expiresAt,
    });

    audit.write({
      action: ownDeviceId ? 'device.reenrolled_same_identity' : 'device.self_enrolled',
      deviceId: finalDeviceId,
      label: finalLabel,
      ip: normalizeIp(req.socket?.remoteAddress),
    });
    broadcastSse('device.added', { deviceId: finalDeviceId, label: finalLabel, online: false });

    const { psOneLiner } = buildSingleFileCmd({ config, setupToken, label: finalLabel, pickDir, installBaseDir });
    res.json({
      ok: true,
      deviceId: finalDeviceId,
      label: finalLabel,
      reused: !!ownDeviceId,
      avatar: avatarFor(`device:${finalDeviceId}`),
      expiresAt,
      cmdDownloadUrl: `/setup/${setupToken}/install.cmd`,
      zipDownloadUrl: `/setup/${setupToken}/package.zip`,
      installPageUrl: `/install/${setupToken}`,
      // 加入设备网首选方式：复制一行命令粘贴到终端（不落地任何临时文件）
      psOneLiner: unixPlatform ? '' : psOneLiner,
      installShCmd: unixPlatform
        ? `curl -fsSL --insecure '${config.publicBaseUrl}/setup/${setupToken}/install.sh' | sh`
        : '',
      platform: clientPlatform,
      installBaseDir: unixPlatform ? '' : (installBaseDir === DEFAULT_INSTALL_DIR ? installBaseDir : normalizeInstallDir(installBaseDir)),
    });
  });

  // ========== 合并重复身份（仪器身份稳定配套，仅管理员）==========
  // 同一台仪器因重新部署/换安装目录产生多条记录时，把旧记录的聊天与传输并入要保留的那条。
  // 默认不合并「正在在线」的源记录：那说明它自己又连上来了，合并会拔掉活动会话。
  app.post('/api/devices/:fromId/merge-into/:toId', auth.middleware('admin'), async (req, res) => {
    const fromId = String(req.params.fromId || '');
    const toId = String(req.params.toId || '');
    if (!fromId || !toId || fromId === toId) {
      return res.status(400).json({ ok: false, code: 'E_USAGE', msg: 'merge-into 需要两个不同的 deviceId' });
    }
    const fromEntry = (config.devices || []).find((d) => d.deviceId === fromId);
    const toEntry = (config.devices || []).find((d) => d.deviceId === toId);
    if (!fromEntry || !toEntry) {
      return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: '设备不存在（源或目标）' });
    }
    const force = req.body?.force === true;
    if (hub.isOnline(fromId) && !force) {
      return res.status(409).json({
        ok: false,
        code: 'E_BUSY',
        msg: '源设备当前在线，说明它自己又连上来了；确认无误请传 force:true 再合并',
      });
    }

    const movedMessages = messageStore.reassignDevice(fromId, toId);
    const movedTransfers = transfers.reassignDevice(fromId, toId);

    // 访客拉黑名单取并集（合并后不能把原来拉黑的人放进来）
    const mergedBlocks = Array.from(new Set([...(toEntry.blockedGuests || []), ...(fromEntry.blockedGuests || [])]));
    if (mergedBlocks.length) toEntry.blockedGuests = mergedBlocks;
    // 指纹：目标没有而源有，则继承（保住“这台仪器是谁”的锚点）
    if (!toEntry.fingerprint && fromEntry.fingerprint) {
      toEntry.fingerprint = fromEntry.fingerprint;
      toEntry.fingerprintAt = fromEntry.fingerprintAt || Date.now();
    }
    toEntry.mergedFrom = Array.from(new Set([...(toEntry.mergedFrom || []), fromId]));

    // 删除源记录（含其独立安装凭据）
    const raw = JSON.parse(fs.readFileSync(config.configPath, 'utf8'));
    raw.devices = (raw.devices || []).filter((d) => d.deviceId !== fromId);
    const keep = raw.devices.find((d) => d.deviceId === toId);
    if (keep) Object.assign(keep, toEntry);
    fs.writeFileSync(config.configPath, JSON.stringify(raw, null, 2) + '\n', 'utf8');
    config.devices = config.devices.filter((d) => d.deviceId !== fromId);
    for (const [tok, sess] of setupSessions) {
      if (sess.deviceId === fromId) setupSessions.delete(tok);
    }

    if (hub.isOnline(fromId)) {
      try {
        await hub.sendRpc(fromId, 'system.uninstall', { keepLogs: true }, 5000).catch(() => null);
      } catch {
        // ignore
      }
    }

    audit.write({
      action: 'device.identity_merged',
      actor: req.auth.actor,
      from: fromId,
      to: toId,
      movedMessages,
      movedTransfers,
      force,
    });
    invalidateStorageCache();
    broadcastSse('device.message.merged', { fromDeviceId: fromId, toDeviceId: toId });
    broadcastSse('device.removed', { deviceId: fromId });
    res.json({
      ok: true,
      from: fromId,
      to: toId,
      movedMessages,
      movedTransfers,
      blockedGuests: mergedBlocks.length,
    });
  });

  // ========== 生命周期：暂停 / 恢复 / 彻底移除（只能本机设备会话触发）==========
  // 授权不覆盖这里：能远程卸载本机属于「只有本人能做」的动作（设计 §4.6）
  app.post('/api/devices/:deviceId/lifecycle', auth.middleware('read'), async (req, res) => {
    const { deviceId } = req.params;
    if (!assertDeviceAccess(req, res, deviceId, 'admin')) return;
    const isOwnDevice = isOwnDeviceAuth(req.auth, deviceId);
    if (!isOwnDevice) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '只能在这台机器上操作它自己的组件' });
    }
    const action = String(req.body?.action || '');
    try {
      if (action === 'pause') {
        const data = await hub.sendRpc(deviceId, 'presence.set', { mode: 'paused', ttlMinutes: 0 }, 8000);
        hub.setPresence(deviceId, data?.mode || 'paused', 0);
        broadcastSse('device.presence', { deviceId, presence: 'paused', expiresAt: 0 });
        audit.write({ action: 'device.paused', actor: req.auth.actor, deviceId });
        return res.json({ ok: true, action, presence: 'paused' });
      }
      if (action === 'resume') {
        const data = await hub.sendRpc(deviceId, 'presence.set', { mode: 'receive-only', ttlMinutes: 0 }, 8000);
        hub.setPresence(deviceId, data?.mode || 'receive-only', 0);
        broadcastSse('device.presence', { deviceId, presence: 'receive-only', expiresAt: 0 });
        audit.write({ action: 'device.resumed', actor: req.auth.actor, deviceId });
        return res.json({ ok: true, action, presence: 'receive-only' });
      }
      if (action === 'uninstall') {
        // 「移除本机组件」≠「移除这台设备」。
        // 只停程序、删服务，**保留身份记录**（deviceId + tokenSha256 + 授权 + 历史），
        // 这样装回来时能直接复用同一身份：不需要审批、不需要口令、聊天记录与授权都还在。
        // 真要抹掉一台设备请用「移除设备」（DELETE /api/devices/:id）。
        await hub.sendRpc(deviceId, 'system.uninstall', { keepLogs: req.body?.keepLogs !== false }, 8000).catch(() => null);
        audit.write({ action: 'device.uninstalled', actor: req.auth.actor, deviceId, identityKept: true });
        try {
          const raw = JSON.parse(fs.readFileSync(config.configPath, 'utf8'));
          const target = (raw.devices || []).find((d) => d.deviceId === deviceId);
          if (target) {
            target.uninstalledAt = Date.now();
            fs.writeFileSync(config.configPath, JSON.stringify(raw, null, 2) + '\n', 'utf8');
          }
          const live = config.devices.find((d) => d.deviceId === deviceId);
          if (live) live.uninstalledAt = Date.now();
        } catch (err) {
          audit.write({ action: 'device.uninstall_mark_failed', deviceId, error: String(err.message || err) });
        }
        for (const [tok, sess] of setupSessions) {
          if (sess.deviceId === deviceId) setupSessions.delete(tok);
        }
        broadcastSse('device.offline', { deviceId });
        res.json({ ok: true, action, uninstalling: true, identityKept: true });
        return;
      }
      res.status(400).json({ ok: false, code: 'E_INTERNAL', msg: 'action 只能是 pause / resume / uninstall' });
    } catch (err) {
      const status = err.code === 'E_OFFLINE' ? 503 : err.code === 'E_DENY' ? 403 : 400;
      res.status(status).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
    }
  });

  // 一键新增设备（热生效免重启）：
  // - 默认返回 JSON（含 15 分钟免登录安装短链、单文件 .cmd 下载地址、一行 PowerShell 命令、离线 .zip 下载地址）
  // - 若传 format=zip（兼容直接下载），直接返回 .zip 二进制
  app.post('/api/devices/provision', auth.middleware('admin'), (req, res) => {
    const deviceIdForName = crypto.randomUUID();
    const rawLabel = String(req.body?.label || '').trim();
    // 名字留空 -> 自动生成「形容词+名词」随机名（LocalSend 风格），写入后即固定
    const label = rawLabel || nameFromSeed(deviceIdForName);

    // 无代理身份（设计 §15.2 路 B）：CI / 外部项目服务这类机器装不了 Agent，
    // 只需要一个「设备身份」去申请别人的授权。这里直接回一次明文 deviceToken。
    const agentless = req.body?.agentless === true;
    if (agentless) {
      const deviceId = deviceIdForName;
      const deviceToken = crypto.randomBytes(32).toString('hex');
      const entry = {
        deviceId,
        label,
        tokenSha256: sha256Hex(deviceToken),
        agentless: true,
        deviceKind: 'service',
        // 它只当「申请方」，不能当「目标」：没有 Agent，接不了任何东西
        capabilities: [],
        pairedAt: Date.now(),
      };
      const rawCfg = JSON.parse(fs.readFileSync(config.configPath, 'utf8'));
      if (!Array.isArray(rawCfg.devices)) rawCfg.devices = [];
      rawCfg.devices.push(entry);
      fs.writeFileSync(config.configPath, JSON.stringify(rawCfg, null, 2) + '\n', 'utf8');
      config.devices.push(entry);
      audit.write({ action: 'device.provisioned', actor: req.auth.actor, deviceId, label, agentless: true });
      broadcastSse('device.added', { deviceId, label, online: false, agentless: true });
      return res.json({
        ok: true,
        deviceId,
        label,
        agentless: true,
        // 只在这一个响应里出现明文，服务端只存 sha256
        deviceToken,
        scopes: ['read', 'transfer', 'exec'],
        loginUrl: '/api/auth/device-token-login',
      });
    }

    let installBaseDir;
    try {
      installBaseDir = normalizeInstallDir(req.body?.installBaseDir, DEFAULT_INSTALL_DIR);
    } catch (err) {
      return res.status(400).json({ ok: false, code: 'E_BAD_INSTALL_DIR', msg: err.message });
    }
    // 铁律 3（设计 07）：执行权限不再在安装时勾选，默认 receive-only，
    // 由每台电脑随时在自己网页上切到「可执行命令」（presence=available）
    const wantZipDirect = req.body?.format === 'zip' || req.query.format === 'zip';

    const deviceId = deviceIdForName;
    const deviceToken = crypto.randomBytes(32).toString('hex');
    const tokenSha256 = sha256Hex(deviceToken);
    const setupToken = crypto.randomBytes(24).toString('hex');
    const expiresAt = Date.now() + 15 * 60 * 1000;

    try {
      // 提前校验 agent.exe 与证书存在
      const cmdInfo = buildSingleFileCmd({ config, setupToken, label });

      const rawCfg = JSON.parse(fs.readFileSync(config.configPath, 'utf8'));
      if (!Array.isArray(rawCfg.devices)) rawCfg.devices = [];
      const newEntry = { deviceId, label, tokenSha256 };
      rawCfg.devices.push(newEntry);
      fs.writeFileSync(config.configPath, JSON.stringify(rawCfg, null, 2) + '\n', 'utf8');
      config.devices.push(newEntry);

      setupSessions.set(setupToken, {
        deviceId,
        deviceToken,
        label,
        installBaseDir,
        expiresAt,
      });

      audit.write({
        action: 'device.provisioned',
        actor: req.auth.actor,
        deviceId,
        label,
        installBaseDir,
      });
      broadcastSse('device.added', { deviceId, label, online: false });

      if (wantZipDirect) {
        const pkg = buildAgentInstallZip({ config, deviceId, deviceToken, label, installBaseDir });
        res.setHeader('Content-Type', 'application/zip');
        res.setHeader('X-Device-Id', deviceId);
        res.setHeader(
          'Content-Disposition',
          `attachment; filename*=UTF-8''${encodeURIComponent(pkg.filename)}`
        );
        return res.send(pkg.zipBuffer);
      }

      return res.json({
        ok: true,
        deviceId,
        label,
        installBaseDir,
        expiresAt,
        installPageUrl: `${config.publicBaseUrl}/install/${setupToken}`,
        cmdDownloadUrl: `/setup/${setupToken}/install.cmd`,
        zipDownloadUrl: `/setup/${setupToken}/package.zip`,
        psOneLiner: cmdInfo.psOneLiner,
      });
    } catch (err) {
      res.status(500).json({ ok: false, code: 'E_INTERNAL', msg: err.message });
    }
  });

  // ========== API Token 动态管理与 Skill 分发（admin）==========
  const skillSetupSessions = new Map(); // skillSetupToken -> { name, tokenPlain, scopes, defaultDevice, expiresAt }
  const skillSweep = setInterval(() => {
    const now = Date.now();
    for (const [tok, sess] of skillSetupSessions) {
      if (now > sess.expiresAt) skillSetupSessions.delete(tok);
    }
  }, 60 * 1000);
  skillSweep.unref();

  const getSkillSession = (token) => {
    const sess = skillSetupSessions.get(token);
    if (!sess) return null;
    if (Date.now() > sess.expiresAt) {
      skillSetupSessions.delete(token);
      return null;
    }
    return sess;
  };

  const escapeForHtml = (s) =>
    String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  // ========== CLI/AI 凭证：申请 → 审批 → 签发（人机同权，审批留给人）==========
  //
  // 旧版：只有 admin 能 POST /api/tokens（「签凭证」是特权）→ 只有管理员能用 AI/CLI。
  // 现在：任何已加入的设备都能申请；主人批一次，签发一张「绑定该设备 + 有期限」的凭证，
  //        agent 拿它做事 = 人坐在那台机器前（本机免授权、可开 presence、可收发文件）。
  //        唯一的例外是审批类操作，凭证永远拿不到 admin。

  const tokenFail = (res, err) => {
    const status =
      {
        E_NOFILE: 404,
        E_EXISTS: 409,
        E_COOLDOWN: 429,
        E_SELF_APPROVE: 403,
        E_DENY_DEVICE: 400,
        E_LIMIT: 400,
      }[err.code] || 400;
    res.status(status).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
  };

  /** 批准后生成「一键安装」载荷（15 分钟有效；网页拿它显示命令，CLI 拿明文写配置） */
  const buildTokenInstall = ({ tokenPlaintext, token }) => {
    try {
      assertSkillSourceReady();
    } catch {
      return null; // Skill 源文件缺失不阻断签发：明文仍会交付一次
    }
    const setupToken = crypto.randomBytes(24).toString('hex');
    const expiresAt = Date.now() + 15 * 60 * 1000;
    skillSetupSessions.set(setupToken, {
      name: token.name,
      tokenPlain: tokenPlaintext,
      scopes: token.scopes,
      defaultDevice: '',
      expiresAt,
    });
    try {
      const oneLiners = buildSkillOneLiners({ config, setupToken });
      return {
        skillSetupToken: setupToken,
        expiresAt,
        installPageUrl: `/skill-setup/${setupToken}`,
        psOneLiner: oneLiners.psOneLiner,
        psCommandLine: oneLiners.psCommandLine,
        shOneLiner: oneLiners.shCommandLine,
        zipDownloadUrl: `/skill-setup/${setupToken}/package.zip`,
      };
    } catch {
      return null;
    }
  };

  // ① 任何有设备身份的主体都能申请（不需要 admin）
  app.post('/api/tokens/requests', auth.middleware('read'), (req, res) => {
    const bound = req.auth?.deviceId;
    if (!bound) {
      return res.status(400).json({
        ok: false,
        code: 'E_DENY_DEVICE',
        msg: '这台电脑还没有设备身份：请先在门禁页「申请加入」，主人同意后再来这里申请 CLI 凭证',
      });
    }
    try {
      const data = tokenRequests.create({
        deviceId: bound,
        scopes: req.body?.scopes,
        days: req.body?.days,
        reason: req.body?.reason,
        name: req.body?.name,
        requestedBy: req.auth.actor,
      });
      audit.write({ action: 'token.requested', actor: req.auth.actor, deviceId: bound, requestId: data.requestId });
      res.json({ ok: true, ...data });
    } catch (err) {
      tokenFail(res, err);
    }
  });

  // ② 我自己的凭证 + 待审批申请（非主人也能看自己的）
  app.get('/api/tokens/self', auth.middleware('read'), (req, res) => {
    const bound = req.auth?.deviceId;
    if (!bound) return res.json({ ok: true, tokens: [], requests: [], canRequest: false });
    res.json({
      ok: true,
      canRequest: true,
      tokens: auth.listTokensForDevice(bound),
      requests: tokenRequests.listForDevice(bound),
    });
  });

  // ③ 主人拉取待审批列表
  app.get('/api/tokens/requests/pending', ownerGuard, (_req, res) => {
    res.json({ ok: true, requests: tokenRequests.listPending(), serverTime: Date.now() });
  });

  // ④ 主人审批（申请人不能自批）
  app.post('/api/tokens/requests/:requestId/decide', ownerGuard, (req, res) => {
    try {
      const data = tokenRequests.decide(req.params.requestId, {
        action: String(req.body?.action || ''),
        days: req.body?.days,
        scopes: req.body?.scopes,
        note: req.body?.note,
        actor: req.auth.actor,
        approverDeviceId: req.auth.deviceId || null,
      });
      if (data.status === 'approved') {
        const install = buildTokenInstall(data);
        if (install) tokenRequests.setInstall(data.requestId, install);
      }
      audit.write({
        action: 'token.decide',
        actor: req.auth.actor,
        requestId: req.params.requestId,
        decision: data.status,
      });
      res.json({ ok: true, ...data });
    } catch (err) {
      tokenFail(res, err);
    }
  });

  // ⑤ 申请方轮询（免 Cookie，凭 pollSecret；明文只交付一次）
  app.get('/api/tokens/requests/:requestId/status', (req, res) => {
    try {
      res.json({ ok: true, ...tokenRequests.status(req.params.requestId, String(req.query.secret || '')) });
    } catch (err) {
      const status = err.code === 'E_DENY' ? 403 : err.code === 'E_NOFILE' ? 404 : 400;
      res.status(status).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
    }
  });

  app.get('/api/tokens', ownerGuard, (_req, res) => {
    res.json({ ok: true, tokens: auth.listTokens(), requests: tokenRequests.listPending() });
  });

  const createTokenAndSession = (req, res) => {
    const name = String(req.body?.name || '').trim();
    const rawScopes = Array.isArray(req.body?.scopes) ? req.body.scopes : ['read', 'transfer', 'exec'];
    const defaultDevice = String(req.body?.defaultDevice || '').trim();

    try {
      assertSkillSourceReady();
    } catch (err) {
      return res.status(500).json({ ok: false, code: 'E_INTERNAL', msg: err.message });
    }

    let created;
    try {
      created = auth.createToken({
        name,
        scopes: rawScopes,
        // 人（master/SSH 管理员）自签时可以带 admin；这台接口本身已 ownerGuard
        allowAdmin: !!req.auth.isMaster || (req.auth.scopes || []).includes('admin'),
        boundDeviceId: String(req.body?.boundDeviceId || '').trim(),
        issuedBy: req.auth.actor,
        purpose: '手工签发（管理员）',
      });
    } catch (err) {
      return res.status(err.code === 'E_EXISTS' ? 409 : 400).json({
        ok: false,
        code: err.code || 'E_INTERNAL',
        msg: err.message,
      });
    }

    const skillSetupToken = crypto.randomBytes(24).toString('hex');
    const expiresAt = Date.now() + 15 * 60 * 1000;
    skillSetupSessions.set(skillSetupToken, {
      name: created.entry.name,
      tokenPlain: created.plaintext,
      scopes: created.entry.scopes,
      defaultDevice,
      expiresAt,
    });

    let oneLiners;
    try {
      oneLiners = buildSkillOneLiners({ config, setupToken: skillSetupToken });
    } catch (err) {
      return res.status(500).json({ ok: false, code: 'E_INTERNAL', msg: err.message });
    }

    audit.write({ action: 'token.created', actor: req.auth.actor, name: created.entry.name, scopes: created.entry.scopes });

    res.json({
      ok: true,
      token: created.entry, // 只回显元信息
      tokenPlaintext: created.plaintext, // 仅本次响应出现一次，服务端只存哈希
      skillSetupToken,
      expiresAt,
      installPageUrl: `/skill-setup/${skillSetupToken}`,
      psOneLiner: oneLiners.psOneLiner,
      psCommandLine: oneLiners.psCommandLine,
      shOneLiner: oneLiners.shCommandLine,
      zipDownloadUrl: `/skill-setup/${skillSetupToken}/package.zip`,
    });
  };

  app.post('/api/tokens', ownerGuard, createTokenAndSession);
  app.post('/api/skills/provision', ownerGuard, createTokenAndSession);

  // 吊销：主人可吊销任何一张；设备也能吊销自己名下那张（自己的东西自己收得回）
  app.delete('/api/tokens/:name', auth.middleware('read'), (req, res) => {
    const name = decodeURIComponent(req.params.name);
    const entry = (auth.config.apiTokens || []).find((t) => t.name === name);
    if (!entry) return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: 'Token 不存在' });
    const bound = req.auth?.deviceId;
    const isOwner = isOwnerSession(req.auth);
    const isSelfBound = !!bound && entry.boundDeviceId === bound;
    if (!isOwner && !isSelfBound) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '只能吊销自己设备名下的凭证（或由主人操作）' });
    }
    if (!auth.deleteToken(name)) {
      return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: 'Token 不存在' });
    }
    for (const [tok, sess] of skillSetupSessions) {
      if (sess.name === name) skillSetupSessions.delete(tok);
    }
    audit.write({ action: 'token.deleted', actor: req.auth.actor, name });
    res.json({ ok: true });
  });

  // ========== Skill 免登录分发端点（15 分钟有效的 skillSetupToken）==========
  const noStore = (res, type) => {
    res.setHeader('Content-Type', type);
    res.setHeader('Cache-Control', 'no-store');
  };

  app.get('/skill-setup/:token/install.ps1', (req, res) => {
    const sess = getSkillSession(req.params.token);
    if (!sess) return res.status(410).type('text/plain').send('# skill setup token expired or already used');
    audit.write({ action: 'skill.installer_downloaded', name: sess.name, platform: 'windows' });
    noStore(res, 'text/plain; charset=utf-8');
    res.send(buildSkillInstallPs1({ config, token: sess.tokenPlain, setupToken: req.params.token }));
  });

  app.get('/skill-setup/:token/install.sh', (req, res) => {
    const sess = getSkillSession(req.params.token);
    if (!sess) return res.status(410).type('text/plain').send('# skill setup token expired or already used');
    audit.write({ action: 'skill.installer_downloaded', name: sess.name, platform: 'unix' });
    noStore(res, 'text/plain; charset=utf-8');
    res.send(buildSkillInstallSh({ config, token: sess.tokenPlain, setupToken: req.params.token }));
  });

  app.get('/skill-setup/:token/raw/:file(*)', (req, res) => {
    const sess = getSkillSession(req.params.token);
    if (!sess) return res.status(410).type('text/plain').send('skill setup token expired or already used');
    const rel = String(req.params.file || '').replace(/\\/g, '/');
    try {
      const buf = readSkillRaw(rel);
      noStore(res, 'text/plain; charset=utf-8');
      res.send(buf);
    } catch (err) {
      res.status(404).json({ ok: false, code: 'E_NOFILE', msg: err.message });
    }
  });

  app.get('/skill-setup/:token/package.zip', (req, res) => {
    const sess = getSkillSession(req.params.token);
    if (!sess) return res.status(410).type('text/plain').send('skill setup token expired or already used');
    try {
      const pkg = buildSkillZip({
        config,
        token: sess.tokenPlain,
        setupToken: req.params.token,
        defaultDevice: sess.defaultDevice || '',
      });
      audit.write({ action: 'skill.package_downloaded', name: sess.name });
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(pkg.filename)}`);
      res.send(pkg.zipBuffer);
    } catch (err) {
      res.status(500).json({ ok: false, code: 'E_INTERNAL', msg: err.message });
    }
  });

  app.get('/skill-setup/:token', (req, res) => {
    const sess = getSkillSession(req.params.token);
    if (!sess) return res.status(410).type('text/html; charset=utf-8').send('<h1>安装链接已过期</h1>');
    const one = buildSkillOneLiners({ config, setupToken: req.params.token });
    const scopes = (sess.scopes || []).join(',');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(`<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8" /><title>安装 AnyDoor Skill</title>
<style>body{font-family:-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;background:#f4f6f9;margin:0;padding:32px;color:#1b2430}
.card{max-width:720px;margin:0 auto;background:#fff;border:1px solid #dfe4ec;border-radius:14px;padding:26px}
pre{background:#0f172a;color:#e2e8f0;padding:12px;border-radius:8px;overflow:auto;font-size:12px;white-space:pre-wrap;word-break:break-all}
code{background:#eef2f7;padding:2px 5px;border-radius:4px}.muted{color:#64748b;font-size:13px}</style></head><body>
<div class="card"><h1>安装 AnyDoor Skill</h1>
<p class="muted">Token <code>${escapeForHtml(sess.name)}</code> · scopes <code>${escapeForHtml(scopes)}</code> · 本链接 15 分钟内有效</p>
<h3>Windows（PowerShell）</h3><pre>${escapeForHtml(one.psCommandLine)}</pre>
<h3>macOS / Linux</h3><pre>${escapeForHtml(one.shCommandLine)}</pre>
<p class="muted">安装后自检：<code>node ~/.agents/skills/anydoor/scripts/ad.mjs doctor</code>（旧入口 <code>~/.agents/skills/anydoor/scripts/ll.mjs</code> 等价可用）</p>
<p><a href="/skill-setup/${req.params.token}/package.zip">或下载离线 ZIP 包</a></p>
</div></body></html>`);
  });

  // ========== 网页直装免登录短期端点（15 分钟有效，上线即作废） ==========
  const recordSetupStep = (req, sess, step) => {
    const remoteIp = req.socket?.remoteAddress || 'unknown';
    audit.write({
      action: `setup.${step}`,
      deviceId: sess.deviceId,
      label: sess.label,
      remoteIp,
    });
    broadcastSse('setup.progress', {
      deviceId: sess.deviceId,
      label: sess.label,
      step,
      remoteIp,
      ts: Date.now(),
    });
  };

  app.get('/install/:setupToken', (req, res) => {
    const sess = getValidSetupSession(req.params.setupToken);
    if (!sess) {
      return res
        .status(410)
        .type('text/html; charset=utf-8')
        .send('<h2>该安装链接已失效或设备已上线</h2><p>请在管理端重新点击「+ 新增设备」生成新链接。</p>');
    }
    recordSetupStep(req, sess, 'opened_page');
    const { psOneLiner } = buildSingleFileCmd({
      config,
      setupToken: req.params.setupToken,
      label: sess.label,
      pickDir: sess.pickDir,
      installBaseDir: sess.installBaseDir,
    });
    res
      .type('text/html; charset=utf-8')
      .send(renderInstallPageHtml({
        label: sess.label,
        setupToken: req.params.setupToken,
        psOneLiner,
        installBaseDir: sess.installBaseDir,
        expiresAt: sess.expiresAt,
      }));
  });

  app.get('/setup/:setupToken/install.cmd', (req, res) => {
    const sess = getValidSetupSession(req.params.setupToken);
    if (!sess) return res.status(410).send('Install token expired or already used');
    recordSetupStep(req, sess, 'downloaded_cmd');
    const { filename, cmdBuffer } = buildSingleFileCmd({
      config,
      setupToken: req.params.setupToken,
      label: sess.label,
      pickDir: sess.pickDir,
      installBaseDir: sess.installBaseDir,
    });
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(cmdBuffer);
  });

  app.get('/setup/:setupToken.ps1', (req, res) => {
    const sess = getValidSetupSession(req.params.setupToken);
    if (!sess) return res.status(410).send('# Install token expired or already used');
    recordSetupStep(req, sess, 'fetched_ps1');
    const { scriptBuffer } = buildOnlineInstallPs1({
      config,
      setupToken: req.params.setupToken,
      deviceId: sess.deviceId,
      deviceToken: sess.deviceToken,
      label: sess.label,
      installBaseDir: sess.installBaseDir,
    });
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.send(scriptBuffer);
  });

  // ---------- 跨平台：macOS / Linux 一键加入（不依赖 agent.exe）----------
  // Windows 走 install.cmd + agent.exe；macOS/Linux 走 install.sh + bundle.json。
  // 两者共用同一个 15 分钟一次性 setupToken 与 setupSessions 记录。
  app.get('/setup/:setupToken/bundle.json', (req, res) => {
    const sess = getValidSetupSession(req.params.setupToken);
    if (!sess) return res.status(410).json({ ok: false, code: 'E_EXPIRED', msg: '安装链接已失效，请在网页上重新生成' });
    try {
      res.json(buildAgentNodeBundle({ config, sess }));
    } catch (err) {
      res.status(500).json({ ok: false, code: 'E_INTERNAL', msg: err.message });
    }
  });

  app.get('/setup/:setupToken/install.sh', (req, res) => {
    const sess = getValidSetupSession(req.params.setupToken);
    if (!sess) {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.status(410).send('#!/bin/sh\necho "[AnyDoor] install link expired or already used; regenerate it from the web page" >&2\nexit 1\n');
    }
    recordSetupStep(req, sess, 'fetched_install_sh');
    let script;
    try {
      script = buildAgentNodeInstallSh({ config, setupToken: req.params.setupToken, sess });
    } catch (err) {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.status(500).send(`#!/bin/sh\necho "[AnyDoor] ${String(err.message).replace(/[`$"\\]/g, '')}" >&2\nexit 1\n`);
    }
    res.setHeader('Content-Type', 'text/x-shellscript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(script);
  });

  // 服务端本地缓存的运行时安装包（绑定 15 分钟一次性 setupToken，供缺 Node/缺 .NET 的目标机优先内网下载）
  const setupRuntimeHandler = (req, res) => {
    const sess = getValidSetupSession(req.params.setupToken);
    if (!sess) return res.status(410).json({ ok: false, code: 'E_EXPIRED', msg: '安装链接已失效，请在网页上重新生成' });
    return streamRuntimeFile(req, res, config, req.params.file);
  };
  app.get('/setup/:setupToken/runtime/:file', setupRuntimeHandler);
  app.head('/setup/:setupToken/runtime/:file', setupRuntimeHandler);

  // 安装失败自动回传诊断报告（绑定一次性 setupToken）
  app.post('/setup/:setupToken/diag', (req, res) => {
    const sess = getValidSetupSession(req.params.setupToken);
    if (!sess) return res.status(410).json({ ok: false, code: 'E_EXPIRED', msg: '安装链接已失效，请在网页上重新生成' });
    recordSetupStep(req, sess, 'diag_uploaded');
    return handleDiagUpload(req, res, {
      source: 'setup',
      deviceId: sess.deviceId,
      label: sess.label || '',
    });
  });

  // 离线 ZIP / CA 信任脚本的诊断上报（仅 LAN 模式允许，按 IP 限流 10 次/分钟；personal 模式关闭防匿名滥用）
  app.post('/api/diag/report', (req, res) => {
    if (isPersonal) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '个人模式需通过安装链接令牌上报诊断' });
    }
    const ip = normalizeIp(req.socket?.remoteAddress) || 'unknown';
    const now = Date.now();
    const recent = (diagRateWindow.get(ip) || []).filter((t) => now - t < 60_000);
    if (recent.length >= 10) {
      return res.status(429).json({ ok: false, code: 'E_LIMIT', msg: '诊断上报过于频繁，请 1 分钟后再试', retryAfterSec: 60 });
    }
    recent.push(now);
    diagRateWindow.set(ip, recent);
    return handleDiagUpload(req, res, { source: 'lan-report' });
  });

  // 远程查看已上传的安装/连接诊断报告（禁止匿名访客；支持 API Token / 已认证设备 / 主人）
  app.get('/api/install-diags', auth.middleware('read'), (req, res) => {
    if (req.auth?.guestId) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '访客无权查看安装诊断报告' });
    }
    const limit = Number(req.query?.limit || 20);
    noStore(res, 'application/json; charset=utf-8');
    res.json({ ok: true, items: diagStore.list({ limit }) });
  });

  app.get('/api/install-diags/:id', auth.middleware('read'), (req, res) => {
    if (req.auth?.guestId) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '访客无权查看安装诊断报告' });
    }
    const item = diagStore.get(req.params.id);
    if (!item) {
      return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: '未找到该诊断报告' });
    }
    noStore(res, 'application/json; charset=utf-8');
    res.json({ ok: true, diag: item });
  });

  // ========== 建议与反馈（Web 拖拽/粘贴图片与文件 + CLI 提交/查看/拉附件） ==========
  const actorDisplayLabel = (authInfo) => {
    if (!authInfo) return '';
    if (authInfo.deviceId) {
      const dev = (config.devices || []).find((d) => d.deviceId === authInfo.deviceId);
      if (dev?.label) return dev.label;
    }
    if (authInfo.guestId) {
      const g = auth.getGuest(authInfo.guestId);
      return g?.name || authInfo.displayName || authInfo.guestId || '访客';
    }
    if (authInfo.isMaster) return '主人';
    if (authInfo.tokenName) return `CLI:${authInfo.tokenName}`;
    return authInfo.actor || '';
  };

  const canManageFeedback = (authInfo, fb) => {
    if (!authInfo || !fb) return false;
    if (isOwnerSession(authInfo)) return true;
    if ((authInfo.scopes || []).includes('admin')) return true;
    return Boolean(authInfo.actor && fb.actor && authInfo.actor === fb.actor);
  };

  app.post('/api/feedbacks', auth.middleware('read'), (req, res) => {
    const ip = normalizeIp(req.socket?.remoteAddress) || 'unknown';
    const now = Date.now();
    const recent = (feedbackRateWindow.get(ip) || []).filter((t) => now - t < 10 * 60_000);
    if (recent.length >= 30) {
      return res.status(429).json({ ok: false, code: 'E_LIMIT', msg: '提交建议过于频繁，请稍后再试', retryAfterSec: 60 });
    }
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const fb = feedbackStore.create({
        category: body.category === undefined ? 'suggestion' : body.category,
        title: body.title === undefined ? '' : body.title,
        content: body.content === undefined ? '' : body.content,
        source: body.source === 'cli' ? 'cli' : 'web',
        actor: req.auth.actor || '',
        actorLabel: actorDisplayLabel(req.auth),
        deviceId: req.auth.deviceId || '',
        remoteIp: ip,
        expectAttachments: body.expectAttachments === true,
      });
      recent.push(now);
      feedbackRateWindow.set(ip, recent);
      audit.write({
        action: 'feedback.created',
        feedbackId: fb.id,
        category: fb.category,
        source: fb.source,
        actor: req.auth.actor,
        remoteIp: ip,
      });
      broadcastSse('feedback.created', {
        id: fb.id,
        ts: fb.ts,
        category: fb.category,
        title: fb.title,
        actorLabel: fb.actorLabel,
      });
      noStore(res, 'application/json; charset=utf-8');
      return res.status(201).json({ ok: true, feedback: fb });
    } catch (err) {
      return res.status(err.status || 500).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
    }
  });

  app.post('/api/feedbacks/:id/attachments', auth.middleware('read'), async (req, res) => {
    const existing = feedbackStore.get(req.params.id);
    if (!existing) {
      return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: '未找到该条建议' });
    }
    if (!canManageFeedback(req.auth, existing)) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '只能给本人提交的建议上传附件' });
    }
    let rawName = '';
    const hdr = req.headers['x-filename'];
    if (typeof hdr === 'string' && hdr.trim()) {
      try { rawName = decodeURIComponent(hdr.trim()); } catch { rawName = hdr.trim(); }
    } else if (typeof req.query?.filename === 'string') {
      rawName = req.query.filename;
    }
    const mimeType = String(req.headers['x-content-type'] || req.headers['content-type'] || '');
    // 若客户端直接传 Content-Type: application/json，全局 express.json 可能已消费流，这里兜底转回流
    const bodyStream = req.readableEnded && req.body !== undefined
      ? Readable.from([Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body, null, 2), 'utf8')])
      : req;
    try {
      const { attachment, feedback } = await feedbackStore.addAttachmentFromStream(existing.id, {
        rawName,
        mimeType,
        stream: bodyStream,
      });
      audit.write({
        action: 'feedback.attachment_added',
        feedbackId: existing.id,
        attachmentId: attachment.id,
        filename: attachment.filename,
        size: attachment.size,
        actor: req.auth.actor,
      });
      noStore(res, 'application/json; charset=utf-8');
      return res.status(201).json({ ok: true, attachment, feedback });
    } catch (err) {
      return res.status(err.status || 500).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
    }
  });

  app.get('/api/feedbacks', auth.middleware('read'), (req, res) => {
    const limit = Number(req.query?.limit || 50);
    const status = String(req.query?.status || '').trim();
    const category = String(req.query?.category || '').trim();
    // 访客仅查看自己提交的建议；设备/Token/主人可查看全部
    const actorFilter = req.auth?.guestId ? req.auth.actor : '';
    const items = feedbackStore.list({ limit, status, category, actor: actorFilter });
    noStore(res, 'application/json; charset=utf-8');
    res.json({ ok: true, items });
  });

  app.get('/api/feedbacks/:id', auth.middleware('read'), (req, res) => {
    const item = feedbackStore.get(req.params.id);
    if (!item) {
      return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: '未找到该条建议' });
    }
    if (req.auth?.guestId && item.actor !== req.auth.actor) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '访客只能查看自己提交的建议' });
    }
    noStore(res, 'application/json; charset=utf-8');
    res.json({ ok: true, feedback: item });
  });

  app.get('/api/feedbacks/:id/attachments/:attId', auth.middleware('read'), (req, res) => {
    const resolved = feedbackStore.resolveAttachmentPath(req.params.id, req.params.attId);
    if (!resolved) {
      return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: '附件不存在或已被清理' });
    }
    const { feedback, attachment, filePath } = resolved;
    if (req.auth?.guestId && feedback.actor !== req.auth.actor) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '无权访问他人建议的附件' });
    }
    const wantInline = req.query?.inline === '1' && attachment.safeInline;
    const encoded = encodeURIComponent(attachment.filename);
    res.setHeader('Content-Type', wantInline ? attachment.mimeType : 'application/octet-stream');
    res.setHeader('Content-Length', String(attachment.size));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'");
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.setHeader(
      'Content-Disposition',
      `${wantInline ? 'inline' : 'attachment'}; filename*=UTF-8''${encoded}`
    );
    const rs = fs.createReadStream(filePath);
    rs.on('error', () => {
      if (!res.headersSent) res.status(500).json({ ok: false, code: 'E_INTERNAL', msg: '读取附件失败' });
      else res.destroy();
    });
    rs.pipe(res);
  });

  app.patch('/api/feedbacks/:id', auth.middleware('read'), (req, res) => {
    const existing = feedbackStore.get(req.params.id);
    if (!existing) {
      return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: '未找到该条建议' });
    }
    if (!canManageFeedback(req.auth, existing)) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '仅提交者或管理员可更新建议状态' });
    }
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const updated = feedbackStore.update(existing.id, {
        status: body.status,
        replyNote: body.replyNote,
      });
      audit.write({
        action: 'feedback.updated',
        feedbackId: updated.id,
        status: updated.status,
        actor: req.auth.actor,
      });
      noStore(res, 'application/json; charset=utf-8');
      res.json({ ok: true, feedback: updated });
    } catch (err) {
      return res.status(err.status || 500).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
    }
  });

  app.delete('/api/feedbacks/:id', auth.middleware('read'), (req, res) => {
    const existing = feedbackStore.get(req.params.id);
    if (!existing) {
      return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: '未找到该条建议' });
    }
    if (!canManageFeedback(req.auth, existing)) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '仅提交者或管理员可删除建议' });
    }
    feedbackStore.remove(existing.id);
    audit.write({
      action: 'feedback.deleted',
      feedbackId: existing.id,
      actor: req.auth.actor,
    });
    noStore(res, 'application/json; charset=utf-8');
    res.json({ ok: true, id: existing.id });
  });

  // ========== 被控端自更新（2026-12-09）==========
  // 版本号来自 agent/bin/agent-manifest.json（构建时写入；服务器是 Linux，读不出 PE 版本资源）。
  // 清单与 exe 都不需要鉴权：它们本来就是发给目标机的安装包内容，不含任何凭据。
  const agentBinDir = path.resolve(SERVER_ROOT, '..', 'agent', 'bin');
  const agentManifestPath = path.join(agentBinDir, 'agent-manifest.json');

  app.get('/agent/manifest', (_req, res) => {
    try {
      if (!fs.existsSync(agentManifestPath)) {
        return res.json({ ok: false, code: 'E_NOFILE', msg: '服务器还没上传 agent 构建产物' });
      }
      const m = JSON.parse(fs.readFileSync(agentManifestPath, 'utf8'));
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        ok: true,
        version: String(m.version || ''),
        sha256: String(m.sha256 || ''),
        size: Number(m.size || 0),
        url: '/agent/exe',
        builtAt: m.builtAt || '',
      });
    } catch (err) {
      res.status(500).json({ ok: false, code: 'E_INTERNAL', msg: '读取清单失败: ' + err.message });
    }
  });

  app.get('/agent/exe', (_req, res) => {
    const exePath = getAgentExePath();
    if (!fs.existsSync(exePath)) {
      return res.status(404).send('AnyDoorAgent.exe missing on server (put it at agent/bin/AnyDoorAgent.exe)');
    }
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-store');
    fs.createReadStream(exePath).pipe(res);
  });

  app.get('/setup/:setupToken/agent.exe', (req, res) => {
    const sess = getValidSetupSession(req.params.setupToken);
    if (!sess) return res.status(410).send('Install token expired or already used');
    const exePath = getAgentExePath();
    if (!fs.existsSync(exePath)) {
      return res.status(404).send('AnyDoorAgent.exe missing on server (put it at agent/bin/AnyDoorAgent.exe)');
    }
    recordSetupStep(req, sess, 'downloaded_agent');
    res.setHeader('Content-Type', 'application/octet-stream');
    fs.createReadStream(exePath).pipe(res);
  });

  app.get('/setup/:setupToken/package.zip', (req, res) => {
    const sess = getValidSetupSession(req.params.setupToken);
    if (!sess) return res.status(410).send('Install token expired or already used');
    recordSetupStep(req, sess, 'downloaded_zip');
    const pkg = buildAgentInstallZip({
      config,
      deviceId: sess.deviceId,
      deviceToken: sess.deviceToken,
      label: sess.label,
      installBaseDir: sess.installBaseDir,
    });
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(pkg.filename)}`);
    res.send(pkg.zipBuffer);
  });

  app.delete('/api/devices/:deviceId', auth.middleware('admin'), (req, res) => {
    const { deviceId } = req.params;
    if (hub.isOnline(deviceId)) {
      return res.status(400).json({ ok: false, code: 'E_BUSY', msg: '在线设备不可直接移除，请先停止被控端' });
    }
    const rawCfg = JSON.parse(fs.readFileSync(config.configPath, 'utf8'));
    const before = Array.isArray(rawCfg.devices) ? rawCfg.devices.length : 0;
    rawCfg.devices = (rawCfg.devices || []).filter((d) => d.deviceId !== deviceId);
    config.devices = config.devices.filter((d) => d.deviceId !== deviceId);
    if (rawCfg.devices.length === before) {
      return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: '设备不存在' });
    }
    fs.writeFileSync(config.configPath, JSON.stringify(rawCfg, null, 2) + '\n', 'utf8');
    for (const [tok, sess] of setupSessions) {
      if (sess.deviceId === deviceId) setupSessions.delete(tok);
    }
    // 设备删除时级联清理授权：否则会留下指向不存在设备的「幽灵权限」
    const purgedGrants = grants.purgeForDevice(deviceId);
    // D-11：消息历史一并级联清理（否则 /messages 仍可读到不可达的孤儿数据，越积越多）
    const cleared = messageStore.clearDevice(deviceId);
    const purgedMessages = (cleared?.removed || []).length;
    const purgedStaging = transfers.purgeDeviceStaging(deviceId);
    audit.write({
      action: 'device.removed',
      actor: req.auth.actor,
      deviceId,
      purgedGrants,
      purgedMessages,
      purgedStagingFiles: purgedStaging?.deletedFiles || 0,
    });
    broadcastSse('device.removed', { deviceId });
    res.json({ ok: true, purgedGrants, purgedMessages, purgedStagingFiles: purgedStaging?.deletedFiles || 0 });
  });

  app.post('/api/devices/:deviceId/text', auth.middleware('transfer'), async (req, res) => {
    const { deviceId } = req.params;
    // 设计 08：任何主体（本机主人/管理员/访客）都可向任意在线设备发文本；
    // 删除/读取等敏感操作才限制在「本机或管理员」。
    if (!config.devices.some((d) => d.deviceId === deviceId)) {
      return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: '设备不存在' });
    }
    // 访客被该机器拉黑后一律拒收
    if (req.auth.guestId && auth.isGuestBlocked(deviceId, req.auth.guestId)) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '本机已将你加入黑名单' });
    }
    const { text, target = 'inbox', title } = req.body || {};
    if (typeof text !== 'string') {
      return res.status(400).json({ ok: false, code: 'E_BAD_REQ', msg: 'text 必须为字符串' });
    }
    if (Buffer.byteLength(text, 'utf8') > 1024 * 1024) {
      return res.status(413).json({ ok: false, code: 'E_LIMIT', msg: '单条文本不能超过 1MB' });
    }
    const start = Date.now();
    try {
      // mobile 设备（纯 Web/PWA，无 WS 连接）：写入服务端暂存，手机打开页面即可阅
      const data = isMobileDevice(deviceId)
        ? deliverTextToMobile(deviceId, text, { title })
        : await hub.sendRpc(deviceId, 'text.set', { text, target, title });
      const rec = messageStore.add({
        deviceId,
        kind: 'text',
        direction: 'outbound',
        actor: req.auth.actor,
        sender: senderSnapshot(req.auth),
        visibility: req.auth.guestId ? 'self' : 'public',
        status: 'done',
        data: {
          text,
          target,
          savedPath: data?.savedPath || null,
          stagedPath: data?.stagedPath || null,
          mobileStaged: !!data?.mobileStaged,
          bytes: data?.bytes || Buffer.byteLength(text, 'utf8'),
        },
      });
      pushMessage(rec);
      audit.write({
        action: 'text.set',
        actor: req.auth.actor,
        deviceId,
        target,
        bytes: Buffer.byteLength(text, 'utf8'),
        elapsedMs: Date.now() - start,
        ok: true,
      });
      res.json({ ok: true, data });
    } catch (err) {
      audit.write({
        action: 'text.set',
        actor: req.auth.actor,
        deviceId,
        target,
        ok: false,
        code: err.code || 'E_INTERNAL',
        msg: err.message,
      });
      res.status(err.code === 'E_OFFLINE' ? 503 : 400).json({
        ok: false,
        code: err.code || 'E_INTERNAL',
        msg: err.message,
      });
    }
  });

  app.get('/api/devices/:deviceId/text', auth.middleware('read'), async (req, res) => {
    const { deviceId } = req.params;
    if (req.auth.guestId) return res.status(403).json({ ok: false, code: 'E_DENY', msg: '访客不能读取设备内容' });
    if (!assertDeviceAccess(req, res, deviceId, 'read')) return;
    const target = String(req.query.target || 'inbox');
    try {
      const data = await hub.sendRpc(deviceId, 'text.get', { target });
      res.json({ ok: true, data });
    } catch (err) {
      res.status(err.code === 'E_OFFLINE' ? 503 : 400).json({
        ok: false,
        code: err.code || 'E_INTERNAL',
        msg: err.message,
      });
    }
  });

  // P2 受控远程执行（需 exec scope；浏览器会话 scope=admin 亦可，全量审计）
  // 铁律 3：执行闸门唯一以「本机实时 presence」为准——默认 receive-only，本机网页可随时一键开启
  app.post('/api/devices/:deviceId/exec', auth.middleware('exec'), async (req, res) => {
    const { deviceId } = req.params;
    const { shell = 'powershell', script, timeoutMs = 30000, workDir = '' } = req.body || {};

    // 安全阀红线（设计 09 §3.2 场景 D）：手机设备在协议层永久禁止被远程执行
    const targetEntry = config.devices.find((d) => d.deviceId === deviceId);
    if (
      targetEntry?.deviceKind === 'mobile' ||
      (targetEntry?.deviceKind !== 'mobile' &&
        Array.isArray(targetEntry?.capabilities) &&
        targetEntry.capabilities.length > 0 &&
        !targetEntry.capabilities.includes('exec'))
    ) {
      audit.write({ action: 'exec.blocked', actor: req.auth.actor, deviceId, reason: 'E_UNSUPPORTED_MOBILE' });
      return res.status(403).json({
        ok: false,
        code: 'E_UNSUPPORTED_MOBILE',
        msg: '手机端仅支持收发文本与文件，不支持远程执行命令',
      });
    }

    if (typeof script !== 'string' || !script.trim()) {
      return res.status(400).json({ ok: false, code: 'E_BAD_REQ', msg: 'script 不能为空' });
    }
    if (Buffer.byteLength(script, 'utf8') > 256 * 1024) {
      return res.status(413).json({ ok: false, code: 'E_LIMIT', msg: '脚本超过 256KB 上限' });
    }

    // 设备授权（Grant）：默认不改现有语义——exec 的闸门仍是目标机 presence。
    // 把 grantPolicy.execRequiresGrant 打开（或 enforce=always）后才是「授权 + presence」两道门，缺一不可。
    if (grants.enforceMode() === 'always' || grants.policy.execRequiresGrant) {
      const bound = req.auth?.deviceId;
      if (bound && bound !== deviceId && !(req.auth.scopes || []).includes('admin')) {
        const grant = grants.hasGrant(bound, deviceId, 'exec');
        if (!grant) {
          const deny = grants.explainDenied(bound, deviceId, 'exec');
          audit.write({ action: 'grant.denied', actor: req.auth.actor, deviceId, need: 'exec', code: deny.code });
          return res.status(403).json({
            ok: false,
            code: deny.code,
            msg: deny.msg,
            hint: { requestUrl: '/api/grants/request', targetDeviceId: deviceId, need: 'exec', deviceLabel: grants._label(deviceId) },
          });
        }
        grants.noteUsage(grant, { actor: req.auth.actor, deviceId, need: 'exec' });
      }
    }
    // 铁律 3：执行闸门唯一以「目标设备本机实时 presence」为准——仪器自己在网页上打开
    // 「允许远程」（presence=available）即视为向其他用户开放执行，不再受“本机身份只能
    // 操作本机设备”限制（该限制仍适用于读文件/下载/存储/删除等敏感操作）。
    // 注意：打开 available 本身只有仪器本机可操作（见 presence 接口的 ownerGuard）。
    const presence = hub.getPresence(deviceId);
    if (presence !== 'available') {
      audit.write({ action: 'exec.blocked', actor: req.auth.actor, deviceId, presence });
      return res.status(403).json({
        ok: false,
        code: 'E_UNAVAILABLE',
        msg:
          presence === 'offline'
            ? '设备离线，无法执行命令（可先发文本/文件，等它上线）'
            : '该机器当前为「仅收件」模式：请在它自己的网页上打开「允许远程执行」，或稍等自动回退后再试',
      });
    }

    // 铁律 3 延伸：目标设备本机脚本安全策略（safe / trust），对 Web / CLI / AI 统一强制生效
    // safe（默认）：拦截高危破坏性命令；trust（全信任）：放行全部脚本，仅目标机本机自己能开启
    const execPolicy = targetEntry?.execPolicy === 'trust' ? 'trust' : 'safe';
    const DESTRUCTIVE_EXEC_RE =
      /(^|[\s;&|(`])(rm|del|erase|format|shutdown|reboot|kill|taskkill|mkfs|dd|diskpart|bcdedit|reg\s+(add|delete)|remove-item|stop-computer|restart-computer|rd\s+\/s|rmdir\s+\/s)\b/i;
    if (execPolicy !== 'trust' && DESTRUCTIVE_EXEC_RE.test(script)) {
      audit.write({
        action: 'exec.blocked',
        actor: req.auth.actor,
        deviceId,
        reason: 'E_EXEC_POLICY_SAFE',
        execPolicy,
      });
      return res.status(403).json({
        ok: false,
        code: 'E_DENY',
        msg: '目标设备当前为「🛡️ 安全模式」，已拦截高危破坏性命令；如需执行，请在该设备本机网页上切到「⚡ 全信任」',
      });
    }

    const clampedTimeout = Math.min(Math.max(Number(timeoutMs) || 30000, 1000), 600000);
    const start = Date.now();

    // 先落一条 running 消息，前端立即出现命令卡片（不阻塞等待结果）
    const runningRec = messageStore.add({
      deviceId,
      kind: 'exec',
      direction: 'outbound',
      actor: req.auth.actor,
      sender: senderSnapshot(req.auth, null),
      visibility: 'public',
      status: 'running',
      data: { shell, script, timeoutMs: clampedTimeout, workDir: workDir || '' },
    });
    pushMessage(runningRec);

    try {
      const data = await hub.sendRpc(
        deviceId,
        'exec.run',
        { shell, script, timeoutMs: clampedTimeout, workDir },
        clampedTimeout + 20000
      );
      const doneRec = messageStore.update(runningRec.msgId, {
        status: data?.timedOut ? 'timeout' : data?.exitCode === 0 ? 'done' : 'error',
        data: {
          exitCode: data?.exitCode,
          durationMs: data?.durationMs,
          timedOut: !!data?.timedOut,
          stdout: data?.stdout || '',
          stderr: data?.stderr || '',
          scriptPath: data?.scriptPath || null,
          stdoutBytes: data?.stdoutBytes || 0,
          stderrBytes: data?.stderrBytes || 0,
          stdoutTruncated: !!data?.stdoutTruncated,
          stderrTruncated: !!data?.stderrTruncated,
          wallMs: Date.now() - start,
        },
      });
      pushMessageUpdate(doneRec);
      audit.write({
        action: 'exec.run',
        actor: req.auth.actor,
        deviceId,
        shell,
        workDir: workDir || null,
        script,
        exitCode: data?.exitCode,
        timedOut: data?.timedOut,
        durationMs: data?.durationMs,
        ok: true,
      });
      broadcastSse('exec.done', { deviceId, exitCode: data?.exitCode, durationMs: data?.durationMs });
      res.json({ ok: true, data, wallMs: Date.now() - start });
    } catch (err) {
      audit.write({
        action: 'exec.run',
        actor: req.auth.actor,
        deviceId,
        shell,
        script,
        ok: false,
        code: err.code || 'E_INTERNAL',
        msg: err.message,
      });
      pushMessageUpdate(
        messageStore.update(runningRec.msgId, {
          status: 'error',
          data: { errorCode: err.code || 'E_INTERNAL', errorMsg: err.message, wallMs: Date.now() - start },
        })
      );
      const status =
        err.code === 'E_DENY'
          ? 403
          : err.code === 'E_OFFLINE'
            ? 503
            : err.code === 'E_TIMEOUT'
              ? 504
              : 400;
      res.status(status).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
    }
  });

  // 工具市场与设备主权生命周期路由（Phase 2 + Phase 3 会话路由，独立模块）
  registerAppsMarketplaceRoutes(app, {
    config,
    auth,
    hub,
    appsStore,
    catalog: appsCatalog,
    pluginSessions,
    grants,
    audit,
    broadcastSse,
    assertDeviceAccess,
    isOwnDeviceAuth,
  });

  // ========== 设备小程序：清单与运行（PRD 12-12-device-apps） ==========
  // 铁律同 /exec：闸门以目标机实时 presence 为准；调用方只发 appId + 参数，脚本正文不出设备

  app.get('/api/devices/:deviceId/apps', auth.middleware('read'), async (req, res) => {
    const { deviceId } = req.params;
    if (req.auth.guestId) return res.status(403).json({ ok: false, code: 'E_DENY', msg: '访客不能查看设备内容' });
    if (!assertDeviceAccess(req, res, deviceId, 'read')) return;

    const wantRefresh = String(req.query?.refresh || '') === '1';
    let cached;
    let refreshed;
    if (wantRefresh) {
      const r = await refreshDeviceApps({ deviceId, hub, appsStore, audit, broadcastSse });
      cached = r.rec;
      refreshed = r.refreshed;
    } else {
      cached = appsStore.get(deviceId);
    }

    const online = hub.isOnline(deviceId);
    if (!cached) {
      const data = { deviceId, apps: [], invalid: [], reportedAt: 0, cached: false, online };
      if (wantRefresh) data.refreshed = !!refreshed;
      return res.json({ ok: true, data });
    }
    const data = {
      deviceId,
      apps: cached.apps,
      invalid: cached.invalid,
      reportedAt: cached.reportedAt,
      // 设备当前在线则清单是新鲜的；离线时前端据此标「上次在线」
      cached: !online,
      online,
    };
    if (wantRefresh) data.refreshed = !!refreshed;
    res.json({ ok: true, data });
  });

  app.post('/api/devices/:deviceId/apps/:appId/run', auth.middleware('exec'), async (req, res) => {
    const { deviceId } = req.params;
    const appId = String(req.params.appId || '');
    const { params = {}, timeoutSec } = req.body || {};

    // 1) appId 白名单（与 agent 侧同一套正则，双重校验）
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(appId)) {
      return res.status(400).json({ ok: false, code: 'E_BAD_REQ', msg: 'appId 非法' });
    }
    // 2) 参数体量与结构前置校验（副作用前快速失败）
    if (params !== null && (typeof params !== 'object' || Array.isArray(params))) {
      return res.status(400).json({ ok: false, code: 'E_BAD_REQ', msg: 'params 必须是对象' });
    }
    const paramCount = Object.keys(params || {}).length;
    if (paramCount > 32) {
      return res.status(400).json({ ok: false, code: 'E_BAD_REQ', msg: '参数数量超过 32 上限' });
    }
    if (Buffer.byteLength(JSON.stringify(params || {}), 'utf8') > 64 * 1024) {
      return res.status(413).json({ ok: false, code: 'E_LIMIT', msg: '参数超过 64KB 上限' });
    }

    // 3) 手机设备协议层禁执行
    const targetEntry = config.devices.find((d) => d.deviceId === deviceId);
    if (
      targetEntry?.deviceKind === 'mobile' ||
      (targetEntry?.deviceKind !== 'mobile' &&
        Array.isArray(targetEntry?.capabilities) &&
        targetEntry.capabilities.length > 0 &&
        !targetEntry.capabilities.includes('exec'))
    ) {
      audit.write({ action: 'app.blocked', actor: req.auth.actor, deviceId, appId, reason: 'E_UNSUPPORTED_MOBILE' });
      return res.status(403).json({
        ok: false,
        code: 'E_UNSUPPORTED_MOBILE',
        msg: '手机端仅支持收发文本与文件，不支持运行小程序',
      });
    }

    // 4) 小程序必须在该设备上报的清单里（不存在就不发 RPC，避免无意义往返）
    const cached = appsStore.get(deviceId);
    const target = (cached?.apps || []).find((a) => a.id === appId);
    if (!target) {
      audit.write({ action: 'app.blocked', actor: req.auth.actor, deviceId, appId, reason: 'E_NOT_FOUND' });
      return res.status(404).json({ ok: false, code: 'E_NOT_FOUND', msg: '该设备上没有这个已注册的小程序' });
    }
    if (target.enabled === false) {
      audit.write({ action: 'app.blocked', actor: req.auth.actor, deviceId, appId, reason: 'E_DISABLED' });
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '该插件已被停用，请先在目标设备本机重新启用' });
    }

    // 5) 设备授权（Grant）：与 exec 同策略
    if (grants.enforceMode() === 'always' || grants.policy.execRequiresGrant) {
      const bound = req.auth?.deviceId;
      if (bound && bound !== deviceId && !(req.auth.scopes || []).includes('admin')) {
        const grant = grants.hasGrant(bound, deviceId, 'exec');
        if (!grant) {
          const deny = grants.explainDenied(bound, deviceId, 'exec');
          audit.write({ action: 'grant.denied', actor: req.auth.actor, deviceId, need: 'exec', code: deny.code });
          return res.status(403).json({
            ok: false,
            code: deny.code,
            msg: deny.msg,
            hint: { requestUrl: '/api/grants/request', targetDeviceId: deviceId, need: 'exec', deviceLabel: grants._label(deviceId) },
          });
        }
        grants.noteUsage(grant, { actor: req.auth.actor, deviceId, need: 'exec' });
      }
    }

    // 6) 接单状态闸门（唯一事实源：目标机本机实时 presence）
    const presence = hub.getPresence(deviceId);
    if (presence !== 'available') {
      audit.write({ action: 'app.blocked', actor: req.auth.actor, deviceId, appId, presence });
      return res.status(403).json({
        ok: false,
        code: 'E_UNAVAILABLE',
        msg:
          presence === 'offline'
            ? '设备离线，无法运行小程序（可先发文本/文件，等它上线）'
            : '该机器当前为「仅收件」模式：请在它自己的网页上打开「允许远程执行」，或稍等自动回退后再试',
      });
    }

    // 6.5) 若小程序声明回传产物，补核 transfer 权限并预留一次性上传槽位（Phase 1）
    const wantsArtifact = target.artifacts?.enabled === true;
    if (wantsArtifact && !checkArtifactPermissions({ req, res, deviceId, appId, grants, audit })) {
      return;
    }

    // 7) 超时：调用方可缩短不可延长，上限取 manifest 声明
    const declared = Math.min(Math.max(Number(target.timeoutSec) || 300, 1), 3600);
    // timeoutSec 单位为秒；调用方只能缩短，不能超过 manifest 声明
    const asked = Number(timeoutSec);
    const askedMs = Number.isFinite(asked) && asked > 0 ? Math.round(asked) * 1000 : 0;
    const clampedTimeout = askedMs ? Math.min(Math.max(askedMs, 1000), declared * 1000) : declared * 1000;
    const start = Date.now();

    const effectiveBaseUrl = /:0\/?$/.test(config.publicBaseUrl || '') && req.get('host')
      ? `https://${req.get('host')}`
      : config.publicBaseUrl;
    const reservedArtifact = wantsArtifact
      ? transfers.reserveArtifactUpload({
          deviceId,
          actor: req.auth.actor,
          maxBytes: target.artifacts?.maxBytes,
          baseUrl: effectiveBaseUrl,
        })
      : null;

    const runningRec = messageStore.add({
      deviceId,
      kind: 'exec',
      direction: 'outbound',
      actor: req.auth.actor,
      sender: senderSnapshot(req.auth, null),
      visibility: 'public',
      status: 'running',
      data: { appId, appName: target.name, shell: 'app', script: `[app] ${target.name}`, params: { ...(params || {}) }, timeoutMs: clampedTimeout },
    });
    pushMessage(runningRec);

    try {
      const rpcPayload = { appId, params: params || {}, timeoutMs: clampedTimeout };
      if (reservedArtifact) {
        rpcPayload.artifactUpload = {
          transferId: reservedArtifact.transferId,
          url: reservedArtifact.url,
          maxBytes: reservedArtifact.maxBytes,
        };
      }
      const data = await hub.sendRpc(deviceId, 'app.run', rpcPayload, clampedTimeout + 20000);
      const { artifact, artifactError } = finalizeRunArtifact({
        reserved: reservedArtifact,
        data,
        target,
        deviceId,
        req,
        transfers,
        messageStore,
        senderSnapshot,
        pushMessage,
      });
      const responseData = { ...data };
      if (artifact) responseData.artifact = artifact;
      else delete responseData.artifact;
      if (artifactError) responseData.artifactError = artifactError;

      const doneRec = messageStore.update(runningRec.msgId, {
        status: data?.timedOut ? 'timeout' : data?.exitCode === 0 ? 'done' : 'error',
        data: {
          appId,
          appName: target.name,
          exitCode: data?.exitCode,
          durationMs: data?.durationMs,
          timedOut: !!data?.timedOut,
          stdout: data?.stdout || '',
          stderr: data?.stderr || '',
          stdoutBytes: data?.stdoutBytes || 0,
          stderrBytes: data?.stderrBytes || 0,
          stdoutTruncated: !!data?.stdoutTruncated,
          stderrTruncated: !!data?.stderrTruncated,
          paramsEcho: data?.paramsEcho || null,
          artifact: artifact || null,
          artifactError: artifactError || null,
          wallMs: Date.now() - start,
        },
      });
      pushMessageUpdate(doneRec);
      audit.write({
        action: 'app.run',
        actor: req.auth.actor,
        deviceId,
        appId,
        params: data?.paramsEcho || params || {},
        exitCode: data?.exitCode,
        timedOut: data?.timedOut,
        durationMs: data?.durationMs,
        artifact: artifact ? { transferId: artifact.transferId, filename: artifact.filename, size: artifact.size, sha256: artifact.sha256 } : null,
        artifactError: artifactError || null,
        ok: true,
      });
      broadcastSse('exec.done', { deviceId, exitCode: data?.exitCode, durationMs: data?.durationMs, appId });
      res.json({ ok: true, data: responseData, wallMs: Date.now() - start });
    } catch (err) {
      if (reservedArtifact) transfers.abortArtifactUpload(reservedArtifact.transferId);
      audit.write({
        action: 'app.run',
        actor: req.auth.actor,
        deviceId,
        appId,
        params: params || {},
        ok: false,
        code: err.code || 'E_INTERNAL',
        msg: err.message,
      });
      pushMessageUpdate(
        messageStore.update(runningRec.msgId, {
          status: 'error',
          data: { appId, appName: target.name, errorCode: err.code || 'E_INTERNAL', errorMsg: err.message, wallMs: Date.now() - start },
        })
      );
      const status =
        err.code === 'E_DENY'
          ? 403
          : err.code === 'E_OFFLINE'
            ? 503
            : err.code === 'E_TIMEOUT'
              ? 504
              : 400;
      res.status(status).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
    }
  });

  // 工具市场与设备主权生命周期路由（Phase 2 + Phase 3 会话路由，独立模块）
  registerAppsMarketplaceRoutes(app, {
    config,
    auth,
    hub,
    appsStore,
    catalog: appsCatalog,
    pluginSessions,
    grants,
    audit,
    broadcastSse,
    assertDeviceAccess,
    isOwnDeviceAuth,
  });

  // ========== WoL 唤醒（设计 09 §4.2 模式 B / §6）：同局域网在线节点广播魔术包 ==========
  app.post('/api/devices/:deviceId/wake', auth.middleware('read'), async (req, res) => {
    const { deviceId } = req.params;
    if (!assertDeviceAccess(req, res, deviceId, 'exec')) return;
    try {
      const result = await hub.sendWol(deviceId, {
        broadcastIp: String(req.body?.broadcastIp || '').trim() || undefined,
        port: Number(req.body?.port) || undefined,
      });
      audit.write({
        action: 'device.wake',
        actor: req.auth.actor,
        deviceId,
        via: result.via || [],
        mac: result.mac || '',
        alreadyOnline: !!result.alreadyOnline,
      });
      broadcastSse('device.wake', { deviceId, status: 'waking', via: result.via || [] });
      const waitMs = Math.min(Math.max(Number(req.query.waitMs ?? req.body?.waitMs ?? 0) || 0, 0), 120000);
      if (waitMs > 0) {
        const online = await hub.waitOnline(deviceId, waitMs);
        broadcastSse('device.wake', { deviceId, status: online ? 'online' : 'timeout' });
        return res.json({ ok: true, ...result, online });
      }
      res.json({ ok: true, ...result });
    } catch (err) {
      const status =
        err.code === 'E_NOFILE' ? 404 : err.code === 'E_OFFLINE' ? 503 : err.code === 'E_UNAVAILABLE' ? 409 : 400;
      res.status(status).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
    }
  });

  // 设备改名（admin，或该设备自己的免登录会话）：支持 { action: 'random' } 重掷随机名
  app.post('/api/devices/:deviceId/label', auth.middleware('read'), (req, res) => {
    const { deviceId } = req.params;
    const entry = config.devices.find((d) => d.deviceId === deviceId);
    if (!entry) return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: '设备不存在' });
    const isOwnDevice = isOwnDeviceAuth(req.auth, deviceId);
    if (!isOwnDevice && !(req.auth.scopes || []).includes('admin')) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '需要管理员权限' });
    }
    const action = String(req.body?.action || '');
    let label = String(req.body?.label || '').trim();
    if (action === 'random') label = randomName();
    if (action === 'suggest') label = nameFromSeed(deviceId);
    if (!label) return res.status(400).json({ ok: false, code: 'E_BAD_REQ', msg: 'label 不能为空' });
    if (label.length > 40) return res.status(400).json({ ok: false, code: 'E_BAD_REQ', msg: '名字最长 40 字' });

    // 记录旧名（必须在 label 覆盖之前取）：random/suggest/自定义三条路径共用这段收尾，只改这一处
    const prevLabel = entry.label || '';

    const raw = JSON.parse(fs.readFileSync(config.configPath, 'utf8'));
    const rawEntry = (raw.devices || []).find((d) => d.deviceId === deviceId);
    if (rawEntry) {
      rawEntry.label = label;
      fs.writeFileSync(config.configPath, JSON.stringify(raw, null, 2) + '\n', 'utf8');
    }
    entry.label = label;
    hub.setDeviceLabel(deviceId, label);
    // 改名历史：异步追加，写失败不影响改名主流程（名字是主数据，历史是辅数据）
    labelHistory.append({ deviceId, from: prevLabel, to: label, actor: req.auth.actor });
    audit.write({ action: 'device.renamed', actor: req.auth.actor, deviceId, from: prevLabel, label });
    broadcastSse('device.label', { deviceId, label });
    res.json({ ok: true, deviceId, label });
  });

  // 设备改名历史查询：旧名不再随改名消失（PRD 12-11-label-history）
  app.get('/api/devices/:deviceId/label-history', auth.middleware('read'), (req, res) => {
    const { deviceId } = req.params;
    const entry = config.devices.find((d) => d.deviceId === deviceId);
    if (!entry) return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: '设备不存在' });
    const history = labelHistory.list(deviceId);
    if (req.auth.guestId) return res.status(403).json({ ok: false, code: 'E_DENY', msg: '访客无权查看名字历史' });
    if (!assertDeviceAccess(req, res, deviceId, 'read')) return;
    // limit 非法/缺省回落 50，超上限截到 500（不 500）；先 floor 再判，避免 0.5 落成 0 条
    const limitRaw = Math.floor(Number(req.query.limit));
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 500) : 50;
    res.json({ ok: true, deviceId, history: labelHistory.list(deviceId, { limit }) });
  });

  // 设备 Emoji 头像（设计 08 §4）：本机主人或管理员可一键随机换 / 自定义；持久化并 SSE 广播
  app.post('/api/devices/:deviceId/avatar', auth.middleware('read'), (req, res) => {
    const { deviceId } = req.params;
    if (req.auth.guestId) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '访客不能修改设备头像' });
    }
    const entry = config.devices.find((d) => d.deviceId === deviceId);
    if (!entry) return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: '设备不存在' });
    const isOwnDevice = isOwnDeviceAuth(req.auth, deviceId);
    const isAdmin = (req.auth.scopes || []).includes('admin');
    if (!isOwnDevice && !isAdmin) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '只有本机主人或管理员可以修改设备头像' });
    }
    let avatar;
    const action = String(req.body?.action || '').trim();
    if (action === 'random') {
      avatar = randomAvatar(entry.avatar || null);
    } else {
      const emoji = sanitizeAvatarEmoji(req.body?.emoji);
      if (!emoji) {
        return res.status(400).json({ ok: false, code: 'E_INTERNAL', msg: 'emoji 必须是单个 Emoji 字符' });
      }
      avatar = { emoji, bg: String(req.body?.bg || entry.avatar?.bg || avatarFor(`device:${deviceId}`).bg) };
    }
    entry.avatar = avatar;
    auth._persistConfig();
    audit.write({ action: 'device.avatar', actor: req.auth.actor, deviceId, avatar });
    broadcastSse('device.avatar', { deviceId, avatar });
    res.json({ ok: true, deviceId, avatar });
  });

  // 令牌轮换（设计 §15.2）：设备令牌泄露时这是唯一的补救手段。
  // 换新 deviceToken 后：旧令牌立即失效；并递增 sessionEpoch，连带作废已签发的设备会话。
  app.post('/api/devices/:deviceId/rotate-token', auth.middleware('admin'), (req, res) => {
    const { deviceId } = req.params;
    const entry = (config.devices || []).find((d) => d.deviceId === deviceId);
    if (!entry) return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: '设备不存在' });
    if (hub.isOnline(deviceId)) {
      return res
        .status(400)
        .json({ ok: false, code: 'E_BUSY', msg: '设备在线，请先停止它的被控端再轮换令牌' });
    }
    const deviceToken = crypto.randomBytes(32).toString('hex');
    entry.tokenSha256 = sha256Hex(deviceToken);
    entry.sessionEpoch = (Number(entry.sessionEpoch) || 0) + 1;
    auth._persistConfig();
    audit.write({ action: 'device.token_rotated', actor: req.auth.actor, deviceId, label: entry.label || '' });
    res.json({ ok: true, deviceId, label: entry.label || '', deviceToken });
  });

  // 接单状态：只能由该设备自己的会话开启（机器自己决定），管理员可关闭（安全阀）
  // 接单状态三态（本机自己切换，管理员只能降级）：
  //   paused       = 📤 仅发送（只出不进：自己不收文本/文件/命令，仍可向别人发）
  //   receive-only = 🛡️ 可收发（默认，收发文本/文件，不执行命令）
  //   available    = ⚡ 允许远程（收发 + 可执行命令）
  app.post('/api/devices/:deviceId/presence', auth.middleware('read'), async (req, res) => {
    const { deviceId } = req.params;
    if (!assertDeviceAccess(req, res, deviceId)) return;
    const isOwnDevice = isOwnDeviceAuth(req.auth, deviceId);
    const isAdmin = (req.auth.scopes || []).includes('admin');
    const requested = String(req.body?.mode || 'receive-only');
    // D-02：非法枚举不再静默降级成 receive-only（调用方会误以为已切成功），直接 400
    if (!['available', 'paused', 'receive-only'].includes(requested)) {
      return res.status(400).json({
        ok: false,
        code: 'E_BAD_REQ',
        msg: `mode 只能是 available / paused / receive-only（收到「${requested.slice(0, 30)}」）`,
      });
    }
    const mode = requested;

    if (!isOwnDevice && !isAdmin) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '只有本机可以开启/关闭接单状态' });
    }
    if (mode === 'available' && !isOwnDevice) {
      return res
        .status(403)
        .json({ ok: false, code: 'E_DENY', msg: '「允许远程命令」只能在这台机器上自己开启（管理员只能关闭）' });
    }

    // ttlMinutes=0 表示常驻有效，直到本机主动切回（默认）；正数则为限时自动回退
    const ttlMinutes =
      Number(req.body?.ttlMinutes) >= 0 ? Number(req.body.ttlMinutes) : 0;
    try {
      const data = await hub.sendRpc(deviceId, 'presence.set', { mode, ttlMinutes }, 8000);
      hub.setPresence(deviceId, data?.mode || mode, data?.expiresAt || 0);
      audit.write({
        action: 'device.presence',
        actor: req.auth.actor,
        deviceId,
        mode: data?.mode || mode,
        ttlMinutes,
      });
      broadcastSse('device.presence', { deviceId, presence: data?.mode || mode, expiresAt: data?.expiresAt || 0 });
      res.json({ ok: true, presence: data?.mode || mode, expiresAt: data?.expiresAt || 0 });
    } catch (err) {
      const status = err.code === 'E_OFFLINE' ? 503 : err.code === 'E_DENY' ? 403 : 400;
      res.status(status).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
    }
  });

  // 本机脚本执行安全策略（铁律 3 延伸）：
  //   safe  = 🛡️ 安全（默认：放行常规脚本，服务端拦截删除/关机/杀进程等破坏性命令）
  //   trust = ⚡ 全信任（本机明确放行全部脚本；仅本机自己可开，管理员最多只能替别人降级回 safe）
  app.post('/api/devices/:deviceId/exec-policy', auth.middleware('read'), (req, res) => {
    const { deviceId } = req.params;
    if (!assertDeviceAccess(req, res, deviceId)) return;
    const isOwnDevice = isOwnDeviceAuth(req.auth, deviceId);
    const isAdmin = (req.auth.scopes || []).includes('admin');
    const policy = String(req.body?.policy || '').trim();
    if (!['safe', 'trust'].includes(policy)) {
      return res.status(400).json({
        ok: false,
        code: 'E_BAD_REQ',
        msg: `policy 只能是 safe 或 trust（收到「${policy.slice(0, 30)}」）`,
      });
    }
    if (!isOwnDevice && !isAdmin) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '只有本机可以设置脚本执行安全模式' });
    }
    if (policy === 'trust' && !isOwnDevice) {
      return res.status(403).json({
        ok: false,
        code: 'E_DENY',
        msg: '「⚡ 全信任」只能在这台机器本机上自己开启（管理员只能降级回安全模式）',
      });
    }
    const entry = (config.devices || []).find((d) => d.deviceId === deviceId);
    if (!entry) {
      return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: '设备不存在' });
    }
    entry.execPolicy = policy;
    try {
      auth._persistConfig();
    } catch (err) {
      return res.status(500).json({ ok: false, code: 'E_INTERNAL', msg: '保存脚本安全策略失败' });
    }
    audit.write({
      action: 'device.exec_policy',
      actor: req.auth.actor,
      deviceId,
      policy,
    });
    broadcastSse('device.execPolicy', { deviceId, execPolicy: policy });
    noStore(res, 'application/json; charset=utf-8');
    res.json({ ok: true, deviceId, execPolicy: policy });
  });

  app.get('/api/devices/:deviceId/files', auth.middleware('read'), async (req, res) => {
    const { deviceId } = req.params;
    if (req.auth.guestId) return res.status(403).json({ ok: false, code: 'E_DENY', msg: '访客不能读取设备内容' });
    // 同 text/upload/messages：设备不存在必须 404 E_NOFILE，不能放行到 RPC 层变成 503 E_OFFLINE
    if (!config.devices.some((d) => d.deviceId === deviceId)) {
      return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: '设备不存在' });
    }
    if (!assertDeviceAccess(req, res, deviceId, 'read')) return;
    const dirPath = String(req.query.path || '');
    const pattern = req.query.pattern ? String(req.query.pattern) : undefined;
    const limit = Math.min(Math.max(Number(req.query.limit || 500), 1), 2000);
    try {
      const data = await hub.sendRpc(deviceId, 'file.list', { path: dirPath, pattern, limit });
      // 过滤 Agent 内部文件（最新文本镜像 / 文本落盘 / 传输临时文件）：它们不是「设备上的文件」
      // 放在服务端做，旧版 exe 不重新编译也能生效
      if (Array.isArray(data?.entries)) {
        data.entries = data.entries.filter(
          (e) =>
            e &&
            !String(e.name || '').startsWith('.part.') &&
            e.name !== '.inbox-latest.txt' &&
            !/^text-\d{8}-?\d{0,6}\.txt$/.test(String(e.name || ''))
        );
      }
      res.json({ ok: true, data });
    } catch (err) {
      const status = err.code === 'E_DENY' ? 403 : err.code === 'E_OFFLINE' ? 503 : 400;
      res.status(status).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
    }
  });

  // 浏览起点（盘符/主目录/白名单根/收件箱）：与 /files 同闸门，供文件 Tab「位置」下拉与 CLI roots 使用
  app.get('/api/devices/:deviceId/file-roots', auth.middleware('read'), async (req, res) => {
    const { deviceId } = req.params;
    if (req.auth.guestId) return res.status(403).json({ ok: false, code: 'E_DENY', msg: '访客不能读取设备内容' });
    if (!config.devices.some((d) => d.deviceId === deviceId)) {
      return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: '设备不存在' });
    }
    if (!assertDeviceAccess(req, res, deviceId, 'read')) return;
    try {
      const data = await hub.sendRpc(deviceId, 'file.roots', {}, 8000);
      res.json({ ok: true, data });
    } catch (err) {
      // 旧版 agent 不认识 file.roots：退化为只给收件箱，前端不报错
      if (err.code === 'E_INTERNAL' || /不支持的消息类型/.test(err.message || '')) {
        return res.json({ ok: true, data: { roots: [{ name: '收件箱', path: '' }] } });
      }
      const status = err.code === 'E_DENY' ? 403 : err.code === 'E_OFFLINE' ? 503 : 400;
      res.status(status).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
    }
  });

  // 浏览器/CLI 流式上传到设备（Raw body，零整文件内存缓冲）
  app.post('/api/devices/:deviceId/upload', auth.middleware('transfer'), async (req, res) => {
    const { deviceId } = req.params;
    // 设计 08：设备主人可向其他在线设备传文件（互传体验不断裂）；访客仍强制落到隔离目录
    if (!config.devices.some((d) => d.deviceId === deviceId)) {
      return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: '设备不存在' });
    }
    const decodeHeader = (name, fallback = '') => {
      const val = req.headers[name];
      if (!val) return fallback;
      try {
        return decodeURIComponent(String(val));
      } catch {
        return String(val);
      }
    };
    const filename = decodeHeader('x-filename', 'upload.bin');
    let destPath = decodeHeader('x-dest-path', filename);
    const conflict = decodeHeader('x-conflict', 'rename');

    // 访客上传：忽略客户端 X-Dest-Path，强制落到 guests\<guestId>\ 隔离目录
    const guestPolicy = auth.guestPolicy;
    if (req.auth.guestId) {
      if (auth.isGuestBlocked(deviceId, req.auth.guestId)) {
        return res.status(403).json({ ok: false, code: 'E_DENY', msg: '本机已将你加入黑名单' });
      }
      const contentLength = Number(req.headers['content-length'] || 0);
      if (contentLength > guestPolicy.maxFileBytes) {
        return res.status(413).json({
          ok: false,
          code: 'E_LIMIT',
          msg: `单文件超过访客上限 ${Math.round(guestPolicy.maxFileBytes / 1024 / 1024)}MB`,
        });
      }
      const guestRecord = auth.getGuest(req.auth.guestId) || {};
      const today = new Date().toISOString().slice(0, 10);
      const usedToday = guestRecord.bytesDay === today ? guestRecord.bytesToday || 0 : 0;
      if (usedToday + contentLength > guestPolicy.dailyBytes) {
        return res.status(429).json({ ok: false, code: 'E_LIMIT', msg: '今日发送配额已用完' });
      }
      destPath = `guests\\${req.auth.guestId}\\${String(filename).replace(/[\\/]/g, '_')}`;
    }

    // D-12（B-04 / F-05b）：服务端前置拒绝穿越、绝对路径、盘符、UNC（两种分隔符都拦），
    // 不再把「..\..\x」这类值透传给 agent 当普通文件名。访客 destPath 由服务端拼，只需拦文件名。
    const rejectBadPath = (label, value) => {
      const v = String(value || '').trim();
      if (!v) return null;
      if (v.startsWith('\\\\') || v.startsWith('//')) return `${label}禁止 UNC 路径`;
      if (/^[A-Za-z]:$/.test(v) || /^[A-Za-z]:[\\/]/.test(v)) return `${label}禁止 Windows 盘符路径`;
      if (v.startsWith('/') || v.startsWith('\\')) return `${label}禁止绝对路径`;
      const segs = v.split(/[\\/]+/).filter(Boolean);
      if (segs.some((s) => s === '..' || s === '.')) return `${label}不能包含 . 或 .. 目录段`;
      return null;
    };
    const badPath = rejectBadPath('文件名', filename) || (!req.auth.guestId ? rejectBadPath('目标路径', destPath) : null);
    if (badPath) {
      return res.status(400).json({ ok: false, code: 'E_BAD_REQ', msg: badPath });
    }

    // mobile 设备（纯 Web/PWA）：文件直接落在服务端暂存，手机打开页面即可下载
    if (isMobileDevice(deviceId)) {
      try {
        const stored = await storeFileForMobile(req, { deviceId, filename, conflict });
        const rec = messageStore.add({
          deviceId,
          kind: 'file',
          direction: 'outbound',
          actor: req.auth.actor,
          sender: senderSnapshot(req.auth, null),
          visibility: req.auth.guestId ? 'self' : 'public',
          status: 'done',
          data: {
            transferDirection: 'upload',
            filename: stored.filename,
            stagedPath: stored.stagedPath,
            finalPath: stored.stagedPath,
            size: stored.size,
            sha256: stored.sha256,
            mobileStaged: true,
            downloadUrl: `/api/devices/${deviceId}/messages/__MSGID__/file`,
          },
        });
        if (rec && typeof rec.msgId === 'string' && rec.data) {
          rec.data.downloadUrl = `/api/devices/${deviceId}/messages/${rec.msgId}/file`;
        }
        pushMessage(rec);
        audit.write({
          action: 'file.upload_mobile',
          actor: req.auth.actor,
          deviceId,
          filename: stored.filename,
          size: stored.size,
          sha256: stored.sha256,
        });
        return res.status(202).json({
          ok: true,
          transfer: {
            transferId: `mb-${String(stored.sha256).slice(0, 12)}`,
            filename: stored.filename,
            destPath: stored.stagedPath,
            size: stored.size,
            sha256: stored.sha256,
            status: 'ready',
            mobileStaged: true,
          },
          msgId: rec?.msgId || null,
          mobileStaged: true,
        });
      } catch (err) {
        const status = err.code === 'E_LIMIT' ? 413 : err.code === 'E_EXISTS' ? 409 : 400;
        return res.status(status).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
      }
    }

    try {
      const transfer = await transfers.createUploadFromStream(req, {
        deviceId,
        filename,
        destPath,
        conflict,
        actor: req.auth.actor,
      });
      const rec = messageStore.add({
        deviceId,
        kind: 'file',
        direction: 'outbound',
        actor: req.auth.actor,
        sender: senderSnapshot(req.auth, null),
        visibility: req.auth.guestId ? 'self' : 'public',
        status: 'running',
        data: {
          transferId: transfer.transferId,
          transferDirection: 'upload',
          filename: transfer.filename,
          destPath: transfer.destPath,
          size: transfer.size || 0,
          conflict,
          transferStatus: transfer.status,
        },
      });
      pushMessage(rec);
      if (req.auth.guestId) {
        auth.touchGuestUsage(req.auth.guestId, Number(transfer.size) || 0);
      }
      res.status(202).json({ ok: true, transfer, destPath, msgId: rec.msgId });
    } catch (err) {
      const status =
        err.code === 'E_DENY' ? 403 : err.code === 'E_LIMIT' ? 413 : err.code === 'E_OFFLINE' ? 503 : 400;
      res.status(status).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
    }
  });

  // 浏览器/CLI 流式上传到设备（Raw body，零整文件内存缓冲）
  app.post('/api/devices/:deviceId/download', auth.middleware('transfer'), async (req, res) => {
    const { deviceId } = req.params;
    if (req.auth.guestId) return res.status(403).json({ ok: false, code: 'E_DENY', msg: '访客不能读取设备内容' });
    if (!assertDeviceAccess(req, res, deviceId, 'transfer')) return;
    const { srcPath } = req.body || {};
    try {
      const transfer = await transfers.startDownload({
        deviceId,
        srcPath,
        actor: req.auth.actor,
      });
      const rec = messageStore.add({
        deviceId,
        kind: 'file',
        direction: 'inbound',
        actor: req.auth.actor,
        sender: senderSnapshot(req.auth, null),
        visibility: 'public',
        status: 'running',
        data: {
          transferId: transfer.transferId,
          transferDirection: 'download',
          filename: transfer.filename,
          srcPath: transfer.srcPath,
          size: transfer.size || 0,
          transferStatus: transfer.status,
        },
      });
      pushMessage(rec);
      res.status(202).json({ ok: true, transfer, msgId: rec.msgId });
    } catch (err) {
      const status = err.code === 'E_DENY' ? 403 : err.code === 'E_OFFLINE' ? 503 : 400;
      res.status(status).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
    }
  });

  app.get('/api/devices/:deviceId/messages', auth.middleware('read'), (req, res) => {
    const { deviceId } = req.params;
    // D-11：设备已删除时不给空的 200（否则同一服务端里「不存在」与「没消息」分不清）
    if (!config.devices.some((d) => d.deviceId === deviceId)) {
      return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: '设备不存在' });
    }
    if (!assertDeviceAccess(req, res, deviceId, 'read')) return;
    const limit = Math.min(Math.max(Number(req.query.limit || 100), 1), 500);
    const messages = messageStore.list(deviceId, limit, (m) => !!visibleMessageFor(req.auth, m));
    res.json({
      ok: true,
      messages: messages
        .map((m) => visibleMessageFor(req.auth, m) || m)
        .filter(Boolean)
        .map((m) => (m && m.sender ? { ...m, sender: decorateSender(m.sender) } : m)),
    });
  });

  /**
   * 把消息里「发送时的头像/名字快照」换成当前真源（设备档案 / 访客名录）。
   *
   * 2026-12-08 修复：messageStore 里每个 sender 都是发送那一刻的快照，
   * 用户换头像/改名后，历史消息与参与者名片仍旧显示旧 emoji。
   * 这里统一在读取时覆盖，历史数据不需要重建，也不会因为设备被删而丢快照。
   */
  function decorateSender(sender) {
    if (!sender || !sender.id) return sender;
    const id = String(sender.id);
    if (id.startsWith('device:')) {
      const d = (config.devices || []).find((x) => x.deviceId === id.slice('device:'.length));
      if (!d) return sender;
      return { ...sender, name: d.label || d.name || sender.name, avatar: d.avatar || sender.avatar };
    }
    if (id.startsWith('guest:')) {
      const gid = id.slice('guest:'.length);
      const g = auth.getGuest(gid);
      if (!g) return sender;
      const av = g.avatar || (g.avatarRound ? rotateAvatar(`guest:${gid}`, g.avatarRound) : null);
      return { ...sender, name: g.name || sender.name, avatar: av || sender.avatar };
    }
    return sender;
  }

  // 参与者真实统计（名片数据源）：消息聚合 + 访客名录/设备档案补齐首次出现与最近活跃
  app.get('/api/devices/:deviceId/participants', auth.middleware('read'), (req, res) => {
    const { deviceId } = req.params;
    if (!assertDeviceAccess(req, res, deviceId, 'read')) return;
    const stats = messageStore.senderStats(deviceId, (m) => !!visibleMessageFor(req.auth, m));
    const participants = [];
    for (const s of stats.values()) {
      const out = { ...decorateSender(s) };
      if (s.id.startsWith('guest:')) {
        const g = auth.getGuest(s.id.slice('guest:'.length));
        if (g) {
          if (g.createdAt && g.createdAt < out.firstSeenAt) out.firstSeenAt = g.createdAt;
          if (g.lastActiveAt && g.lastActiveAt > out.lastActiveAt) out.lastActiveAt = g.lastActiveAt;
        }
      } else if (s.id.startsWith('device:')) {
        const d = (config.devices || []).find((x) => x.deviceId === s.id.slice('device:'.length));
        if (d && d.lastSeenAt && d.lastSeenAt > out.lastActiveAt) out.lastActiveAt = d.lastSeenAt;
      }
      participants.push(out);
    }
    res.json({ ok: true, participants });
  });

  // 手机端接收文件下载（服务端暂存；仅本设备会话或主人可下）
  app.get('/api/devices/:deviceId/messages/:msgId/file', auth.middleware('read'), (req, res) => {
    const { deviceId, msgId } = req.params;
    if (!assertDeviceAccess(req, res, deviceId, 'transfer')) return;
    const rec = messageStore.byId.get(String(msgId || ''));
    if (!rec || rec.deviceId !== deviceId) {
      return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: '消息不存在' });
    }
    const staged = rec.data?.stagedPath || null;
    const root = path.resolve(config.mobileStagingDir);
    const target = staged ? path.resolve(staged) : '';
    if (!staged || !target.startsWith(root + path.sep) || !fs.existsSync(target)) {
      return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: '服务端没有保存这个文件' });
    }
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(rec.data?.filename || path.basename(target))}`
    );
    if (rec.data?.sha256) res.setHeader('X-File-Sha256', rec.data.sha256);
    fs.createReadStream(target).pipe(res);
  });

  // ---------- 聊天框数据删除（单条 / 一键清空） ----------

  /** 当前会话有权删除该消息吗：admin 任意；其他会话仅限自己发出的 */
  const canDeleteMessage = (authInfo, msg) => {
    if ((authInfo.scopes || []).includes('admin')) return true;
    const owner = authInfo.guestId
      ? `guest:${authInfo.guestId}`
      : authInfo.deviceId
        ? `device:${authInfo.deviceId}`
        : authInfo.actor;
    return !!(msg.sender && msg.sender.id === owner);
  };

  // 删除单条消息：默认释放服务端暂存（deleteStaging=1），默认不删被控机本地文件（deleteLocal=0）
  app.delete('/api/devices/:deviceId/messages/:msgId', auth.middleware('read'), async (req, res) => {
    const { deviceId } = req.params;
    const msgId = String(req.params.msgId || '');
    if (!assertDeviceAccess(req, res, deviceId, 'transfer')) return;
    const isAdmin = (req.auth.scopes || []).includes('admin');
    const target = messageStore.byId.get(msgId);
    if (!target || target.deviceId !== deviceId) {
      return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: '消息不存在' });
    }
    if (!canDeleteMessage(req.auth, target)) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '无权删除他人消息' });
    }

    const deleteStaging = String(req.query.deleteStaging ?? '1') !== '0';
    // 防误删：只有管理员才允许「同时删除被控机本地文件」，其他会话显式拒绝
    const deleteLocal = String(req.query.deleteLocal ?? '0') === '1';
    if (deleteLocal && !isAdmin) {
      return res.status(403).json({
        ok: false,
        code: 'E_DENY',
        msg: '只有管理员可以同时删除被控机本地文件（默认保留本机文件）',
      });
    }

    messageStore.deleteMessage(deviceId, msgId);

    let freedStagingBytes = 0;
    let stagingProtected = false;
    if (deleteStaging && target.data?.transferId) {
      const r = transfers.deleteStagingByTransferId(target.data.transferId, { force: true });
      freedStagingBytes = r.freedBytes || 0;
      stagingProtected = !!r.protected;
    }

    let localDeleted = false;
    let localWarning = null;
    const localPath = target.data?.finalPath || target.data?.savedPath || null;
    if (deleteLocal) {
      if (!localPath) {
        localWarning = '该消息没有可删除的本机文件路径';
      } else if (!hub.isOnline(deviceId)) {
        localWarning = '设备离线，已保留被控机本地文件';
      } else {
        try {
          await hub.sendRpc(deviceId, 'storage.clean', { scope: 'file', path: localPath }, 10000);
          localDeleted = true;
        } catch (err) {
          localWarning = `本机文件删除失败: ${err.message}`;
        }
      }
    }

    audit.write({
      action: 'message.deleted',
      actor: req.auth.actor,
      deviceId,
      msgId,
      kind: target.kind,
      deleteStaging,
      deleteLocal,
      freedStagingBytes,
      localDeleted,
    });
    invalidateStorageCache();
    broadcastSse('device.message.deleted', { deviceId, msgId });
    res.json({ ok: true, msgId, freedStagingBytes, localDeleted, localWarning, stagingProtected });
  });

  // 一键清空某设备的聊天框（仅 admin），消息库原子 compact 让磁盘占用真实下降
  app.delete('/api/devices/:deviceId/messages', auth.middleware('admin'), async (req, res) => {
    const { deviceId } = req.params;
    const body = req.body || {};
    const deleteStaging = body.deleteStaging !== false;
    const deleteGuestFiles = body.deleteGuestFiles === true;
    const deleteInboxFiles = body.deleteInboxFiles === true;

    const { removed, compact } = messageStore.clearDevice(deviceId);

    let staged = { deletedFiles: 0, freedBytes: 0 };
    if (deleteStaging) staged = transfers.purgeDeviceStaging(deviceId);

    const warnings = [];
    const localCleaned = { deletedFiles: 0, freedBytes: 0 };
    const scopes = [];
    if (deleteGuestFiles) scopes.push('guests');
    if (deleteInboxFiles) scopes.push('inbox');

    if (scopes.length) {
      if (!hub.isOnline(deviceId)) {
        warnings.push('设备离线，未执行被控机本地目录清理');
      } else {
        for (const scope of scopes) {
          try {
            const r = await hub.sendRpc(deviceId, 'storage.clean', { scope }, 30000);
            localCleaned.deletedFiles += Number(r.deletedFiles || 0);
            localCleaned.freedBytes += Number(r.freedBytes || 0);
            if (r.skippedFiles) warnings.push(`本机 ${scope} 跳过 ${r.skippedFiles} 个活跃临时文件`);
          } catch (err) {
            warnings.push(`清理本机 ${scope} 失败: ${err.message}`);
          }
        }
      }
    }

    audit.write({
      action: 'messages.cleared',
      actor: req.auth.actor,
      deviceId,
      deletedMessages: removed.length,
      compactedSavedBytes: compact.savedBytes,
      freedStagingBytes: staged.freedBytes,
      localCleaned,
      warnings,
    });
    invalidateStorageCache();
    broadcastSse('device.messages.cleared', { deviceId, deletedCount: removed.length });
    res.json({
      ok: true,
      deletedMessages: removed.length,
      compactedSavedBytes: compact.savedBytes,
      compactBeforeBytes: compact.beforeBytes,
      compactAfterBytes: compact.afterBytes,
      freedStagingBytes: staged.freedBytes,
      localCleaned,
      warnings,
    });
  });

  // ---------- 双端交互数据占用展示与清理 ----------

  /** 被控端 storage.stat 结果归一化（旧版 Agent 无此 RPC 时平滑降级） */
  const normalizeAgentStorage = (data) => {
    const pick = (v) => ({
      bytes: Number(v && v.bytes) || 0,
      files: Number(v && v.files) || 0,
    });
    const inbox = pick(data && data.inbox);
    const guests = pick(data && data.guests);
    const logs = pick(data && data.logs);
    return {
      inbox,
      guests,
      logs,
      totalBytes: Number(data && data.totalBytes) || inbox.bytes + guests.bytes + logs.bytes,
      driveFreeBytes: Number(data && data.driveFreeBytes) || 0,
      driveTotalBytes: Number(data && data.driveTotalBytes) || 0,
    };
  };

  app.get('/api/devices/:deviceId/storage', auth.middleware('read'), async (req, res) => {
    const { deviceId } = req.params;
    if (req.auth.guestId) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '访客不能查看存储占用' });
    }
    if (!assertDeviceAccess(req, res, deviceId, 'read')) return;

    const msgStats = messageStore.stats();
    const devMsg = msgStats.byDevice[deviceId] || {
      count: 0,
      textCount: 0,
      fileCount: 0,
      execCount: 0,
      estimatedBytes: 0,
    };
    const tStats = transfers.getStorageStats();
    const devStaging = tStats.byDevice[deviceId] || { stagingBytes: 0, reclaimableBytes: 0, fileCount: 0 };

    let agent = { available: false, reason: 'offline' };
    if (hub.isOnline(deviceId)) {
      try {
        const data = await hub.sendRpc(deviceId, 'storage.stat', {}, 5000);
        agent = { available: true, ...normalizeAgentStorage(data) };
      } catch (err) {
        // 旧版 Agent 返回 E_INTERNAL「不支持的消息类型」——不报错，优雅降级
        agent = {
          available: false,
          reason: err.code === 'E_TIMEOUT' ? 'timeout' : 'unsupported',
          msg: err.message,
        };
      }
    }

    res.json({
      ok: true,
      deviceId,
      server: {
        messageCount: devMsg.count,
        messageTextCount: devMsg.textCount,
        messageFileCount: devMsg.fileCount,
        messageExecCount: devMsg.execCount,
        messageBytes: devMsg.estimatedBytes,
        stagingBytes: devStaging.stagingBytes,
        stagingReclaimableBytes: devStaging.reclaimableBytes,
        stagingFileCount: devStaging.fileCount,
      },
      agent,
    });
  });

  app.get('/api/storage/stats', auth.middleware('admin'), (req, res) => {
    const force = String(req.query.refresh || '') === '1';
    const now = Date.now();
    if (!force && storageStatsCache.data && now - storageStatsCache.at < 10000) {
      return res.json({ ...storageStatsCache.data, cached: true });
    }
    const data = collectServerStorageStats();
    storageStatsCache.data = data;
    storageStatsCache.at = now;
    res.json({ ...data, cached: false });
  });

  app.post('/api/storage/cleanup', auth.middleware('admin'), (req, res) => {
    const body = req.body || {};
    try {
      let freedBytes = 0;
      let stagingResult = null;
      let compactResult = null;
      if (body.purgeIdleStaging !== false) {
        stagingResult = transfers.purgeIdleStaging();
        freedBytes += stagingResult.freedBytes || 0;
      }
      if (body.compactMessages !== false) {
        compactResult = messageStore.compact();
        freedBytes += compactResult.savedBytes || 0;
      }
      invalidateStorageCache();
      audit.write({
        action: 'storage.cleanup',
        actor: req.auth.actor,
        freedBytes,
        stagingResult,
        compactResult,
      });
      res.json({ ok: true, freedBytes, staging: stagingResult, messages: compactResult, stats: collectServerStorageStats() });
    } catch (err) {
      res.status(500).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
    }
  });

  app.post('/api/devices/:deviceId/storage/clean', auth.middleware('admin'), async (req, res) => {
    const { deviceId } = req.params;
    const scope = String(req.body?.scope || '');
    if (scope !== 'guests' && scope !== 'inbox') {
      return res.status(400).json({ ok: false, code: 'E_INTERNAL', msg: 'scope 只能是 guests / inbox' });
    }
    if (!assertDeviceAccess(req, res, deviceId)) return;
    try {
      const data = await hub.sendRpc(deviceId, 'storage.clean', { scope }, 30000);
      invalidateStorageCache();
      audit.write({
        action: 'storage.clean_device',
        actor: req.auth.actor,
        deviceId,
        scope,
        deletedFiles: data?.deletedFiles || 0,
        freedBytes: data?.freedBytes || 0,
      });
      res.json({ ok: true, deviceId, scope, result: data });
    } catch (err) {
      const status = err.code === 'E_OFFLINE' ? 503 : err.code === 'E_DENY' ? 403 : 400;
      res.status(status).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
    }
  });

  app.get('/api/transfers', auth.middleware('read'), (_req, res) => {
    res.json({ ok: true, transfers: transfers.listTransfers() });
  });

  app.post('/api/transfers/:transferId/cancel', auth.middleware('transfer'), async (req, res) => {
    if (req.auth.guestId) return res.status(403).json({ ok: false, code: 'E_DENY', msg: '访客不能取消传输任务' });
    try {
      const transfer = await transfers.cancelTransfer(req.params.transferId, req.auth.actor);
      res.json({ ok: true, transfer });
    } catch (err) {
      res.status(404).json({ ok: false, code: err.code || 'E_NOFILE', msg: err.message });
    }
  });

  app.get('/api/transfers/:transferId/file', auth.middleware('read'), (req, res) => {
    const t = transfers.getTransfer(req.params.transferId);
    const downloadable =
      t &&
      ((t.direction === 'download' && t.status === 'ready') ||
        // 上传（我方 → 设备）完成后，服务端暂存里仍是同一份字节：可用于图片预览
        (t.direction === 'upload' && ['completed', 'transferring'].includes(t.status)));
    if (!downloadable || !fs.existsSync(t.stagingPath)) {
      return res.status(404).json({ ok: false, code: 'E_NOFILE', msg: '文件尚未就绪或已过期' });
    }
    const inline = String(req.query.inline || '') === '1';
    const ext = String(t.filename || '').split('.').pop().toLowerCase();
    const isImage = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif'].includes(ext);
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.setHeader(
      'Content-Type',
      inline && isImage ? `image/${ext === 'jpg' ? 'jpeg' : ext}` : 'application/octet-stream'
    );
    res.setHeader(
      'Content-Disposition',
      `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(t.filename)}`
    );
    if (t.sha256) res.setHeader('X-File-Sha256', t.sha256);
    fs.createReadStream(t.stagingPath).pipe(res);
  });

  // ========== 数据面：供 Agent 使用的一次性令牌通道 ==========
  app.get('/transfer/:token', (req, res) => transfers.handleAgentPull(req, res));
  app.put('/transfer/:token', (req, res) => transfers.handleAgentPush(req, res));

  // ========== Web 静态资源 ==========
  const webRoot = path.resolve(SERVER_ROOT, '../web');
  if (fs.existsSync(webRoot)) {
    // 零构建前端没有 hash 文件名：不设 Cache-Control 会导致「服务器已更新、浏览器还在用旧 JS」，
    // 现场表现就是「改了文案但页面还是旧的、要说几次才算」。HTML/JS/CSS 一律 no-cache，每次校验 ETag。
    app.use(
      express.static(webRoot, {
        setHeaders: (res, filePath) => {
          if (/\.(?:html|js|mjs|css|webmanifest|json)$/i.test(filePath)) {
            res.setHeader('Cache-Control', 'no-cache');
          }
        },
      })
    );
  }

  const tlsOptions = {
    cert: fs.readFileSync(config.tls.certPath),
    key: fs.readFileSync(config.tls.keyPath),
    minVersion: 'TLSv1.2',
  };
  const httpsServer = https.createServer(tlsOptions, app);
  httpsServer.keepAliveTimeout = 65000;
  httpsServer.headersTimeout = 66000;
  httpsServer.on('clientError', (_err, socket) => {
    try {
      socket.destroy();
    } catch {
      // ignore
    }
  });
  hub.attachUpgrade(httpsServer, (req, socket, head, url) => pluginSessions.handleUpgrade(req, socket, head, url));

  const shutdown = () => {
    clearInterval(sseKeepalive);
    clearInterval(setupSweep);
    pluginSessions.closeAll();
    transfers.stop();
    hub.closeAll();
    httpsServer.close();
  };

  return { config, app, httpsServer, hub, transfers, messageStore, labelHistory, pairing, grants, tokenRequests, appsStore, appsCatalog, pluginSessions, auth, audit, shutdown };
}

// 直接作为主模块启动
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
if (isMain) {
  const { config, httpsServer, shutdown } = createServerApp();
  httpsServer.listen(config.port, config.host, () => {
    console.log(`[LocalLink Server] HTTPS + WSS listening on https://${config.host}:${config.port}`);
    console.log(`[LocalLink Server] Public Base URL: ${config.publicBaseUrl}`);
  });
  process.on('SIGTERM', () => {
    console.log('[LocalLink Server] 收到 SIGTERM，正在优雅退出...');
    shutdown();
    process.exit(0);
  });
  process.on('SIGINT', () => {
    console.log('[LocalLink Server] 收到 SIGINT，正在优雅退出...');
    shutdown();
    process.exit(0);
  });
}
