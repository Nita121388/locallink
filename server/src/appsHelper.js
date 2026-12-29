/**
 * 设备小程序协调器（Phase 1：免重连刷新 + 产物回传收尾）。
 *
 * 独立于 server.js，避免路由入口继续膨胀（遵循 backend/directory-structure.md）。
 */

/**
 * 主动向在线设备请求重新扫描本机 apps 目录并刷新服务端缓存。
 * 设备离线或旧版 Agent 不支持 apps.refresh 时平滑降级返回既有缓存，不报错中断页面。
 */
export async function refreshDeviceApps({
  deviceId,
  hub,
  appsStore,
  audit,
  broadcastSse,
  timeoutMs = 5000,
}) {
  const online = hub.isOnline(deviceId);
  if (!online) {
    return { refreshed: false, online: false, rec: appsStore.get(deviceId) };
  }
  try {
    const res = await hub.sendRpc(deviceId, 'apps.refresh', {}, timeoutMs);
    const rec = appsStore.set(deviceId, { apps: res?.apps, invalid: res?.invalid });
    audit.write({
      action: 'apps.reported',
      actor: 'system:refresh',
      deviceId,
      count: rec.apps.length,
      invalid: rec.invalid.length,
    });
    broadcastSse('apps.changed', { deviceId, count: rec.apps.length });
    return { refreshed: true, online: true, rec };
  } catch (err) {
    // 旧版 Agent 不认识 apps.refresh 或超时：平滑退回缓存，不阻塞展示
    audit.write({
      action: 'apps.refresh_fallback',
      actor: 'system:refresh',
      deviceId,
      code: err?.code || 'E_INTERNAL',
      msg: err?.message || 'refresh failed',
    });
    return { refreshed: false, online: hub.isOnline(deviceId), rec: appsStore.get(deviceId) };
  }
}

/**
 * 运行声明了 artifacts.enabled 的小程序前，补核 transfer 权限与 Grant。
 * 返回 true 表示通过；返回 false 表示已写响应，调用方应立即 return。
 */
export function checkArtifactPermissions({ req, res, deviceId, appId, grants, audit }) {
  const scopes = Array.isArray(req.auth?.scopes) ? req.auth.scopes : [];
  if (!scopes.includes('transfer') && !scopes.includes('admin')) {
    audit.write({ action: 'app.blocked', actor: req.auth?.actor, deviceId, appId, reason: 'E_DENY_TRANSFER' });
    res.status(403).json({
      ok: false,
      code: 'E_DENY',
      msg: '运行带文件回传的小程序需要 transfer 权限',
    });
    return false;
  }
  if (grants.enforceMode() === 'always' || grants.policy.transferRequiresGrant) {
    const bound = req.auth?.deviceId;
    if (bound && bound !== deviceId && !scopes.includes('admin')) {
      const grant = grants.hasGrant(bound, deviceId, 'transfer');
      if (!grant) {
        const deny = grants.explainDenied(bound, deviceId, 'transfer');
        audit.write({ action: 'grant.denied', actor: req.auth?.actor, deviceId, need: 'transfer', code: deny.code });
        res.status(403).json({
          ok: false,
          code: deny.code,
          msg: deny.msg,
          hint: {
            requestUrl: '/api/grants/request',
            targetDeviceId: deviceId,
            need: 'transfer',
            deviceLabel: grants._label(deviceId),
          },
        });
        return false;
      }
      grants.noteUsage(grant, { actor: req.auth?.actor, deviceId, need: 'transfer' });
    }
  }
  return true;
}

/**
 * 小程序运行结束后处理预留的产物上传槽位：
 * - 若成功收到产物：finalize -> 视 sendToChat 自动落一条 kind:'file' 聊天消息并推送；
 * - 若未产生产物或失败：回收槽位与暂存文件，避免令牌与磁盘泄漏。
 */
export function finalizeRunArtifact({
  reserved,
  data,
  target,
  deviceId,
  req,
  transfers,
  messageStore,
  senderSnapshot,
  pushMessage,
}) {
  if (!reserved) return { artifact: null, artifactError: null };
  const reported = data?.artifact;
  if (!reported || reported.transferId !== reserved.transferId) {
    transfers.abortArtifactUpload(reserved.transferId);
    return { artifact: null, artifactError: data?.artifactError || null };
  }

  const fin = transfers.finalizeArtifactUpload(reserved.transferId, {
    filename: reported.filename,
    sha256: reported.sha256,
  });
  if (!fin.ok) {
    return { artifact: null, artifactError: { code: fin.code, msg: fin.msg } };
  }

  const t = fin.transfer;
  let msgId = null;
  if (target?.artifacts?.sendToChat !== false) {
    const fileRec = messageStore.add({
      deviceId,
      kind: 'file',
      direction: 'inbound',
      actor: req.auth.actor,
      sender: senderSnapshot(req.auth, null),
      visibility: 'public',
      status: 'ready',
      data: {
        transferId: t.transferId,
        filename: t.filename,
        size: t.size,
        sha256: t.sha256,
        transferDirection: 'download',
        transferStatus: 'ready',
        appId: target.id,
        appName: target.name,
      },
    });
    pushMessage(fileRec);
    msgId = fileRec.msgId;
  }

  return {
    artifact: {
      transferId: t.transferId,
      filename: t.filename,
      size: t.size,
      sha256: t.sha256,
      msgId,
      sentToChat: target?.artifacts?.sendToChat !== false,
    },
    artifactError: null,
  };
}
