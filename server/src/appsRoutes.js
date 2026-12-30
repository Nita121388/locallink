/**
 * 插件市场与设备主权生命周期路由（Phase 2 + Phase 3 UI 静态资源托管）。
 *
 * 设备主权红线（严格对齐 server.js 的 execPolicy）：
 * - 安装 / 审批安装 / 启用（扩权）：仅限目标设备本机（isOwnDeviceAuth），连 admin 也不能替别人静默装；
 * - 停用 / 卸载 / 拒绝申请（收紧安全阀）：目标设备本机或 admin 均可操作；
 * - 跨设备用户想让某台设备装插件：发起安装申请（install-requests），由目标设备本机确认。
 */

import fs from 'node:fs';

const APP_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function formatPluginRpcError(err) {
  const msg = String(err?.message || '');
  if (msg.includes('不支持的消息类型: app.') || msg.includes('不支持的消息类型: apps.')) {
    return {
      status: 409,
      code: 'E_AGENT_OUTDATED',
      msg: '该设备当前运行的 AnyDoorAgent 版本过旧（不支持插件功能），请先在该设备重启 AnyDoorAgent 服务升至新版（>= 0.2.2）后再试',
    };
  }
  const status = err.status || (err.code === 'E_NOT_FOUND' ? 404 : err.code === 'E_OFFLINE' ? 503 : err.code === 'E_SHA' ? 422 : 400);
  return { status, code: err.code || 'E_INTERNAL', msg };
}

function mapPlatform(p) {
  const s = String(p || '').toLowerCase();
  if (s.includes('win')) return 'win32';
  if (s.includes('mac') || s.includes('darwin')) return 'darwin';
  if (s.includes('linux')) return 'linux';
  return '';
}

function effectiveBaseUrl(config, req) {
  if (/:0\/?$/.test(config.publicBaseUrl || '') && req.get('host')) {
    return `https://${req.get('host')}`;
  }
  return config.publicBaseUrl;
}

export function registerAppsMarketplaceRoutes(
  app,
  {
    config,
    auth,
    hub,
    appsStore,
    catalog,
    pluginSessions,
    grants,
    audit,
    broadcastSse,
    assertDeviceAccess,
    isOwnDeviceAuth,
  }
) {
  // 1) 市场目录（可带 ?deviceId= 标注该设备的安装/更新/待审批状态）
  app.get('/api/apps/catalog', auth.middleware('read'), (req, res) => {
    if (req.auth.guestId) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '访客不能浏览工具市场' });
    }
    const deviceId = String(req.query?.deviceId || '').trim();
    const category = String(req.query?.category || '').trim();
    let devPlatform = '';
    let installedMap = new Map();
    let pendingMap = new Map();
    let isOwnDevice = false;

    if (deviceId) {
      if (!assertDeviceAccess(req, res, deviceId, 'read')) return;
      const entry = (config.devices || []).find((d) => d.deviceId === deviceId);
      devPlatform = mapPlatform(entry?.platform);
      const cached = appsStore.get(deviceId);
      for (const a of cached?.apps || []) installedMap.set(a.id, a);
      for (const r of catalog.listRequests(deviceId, { onlyPending: true })) {
        pendingMap.set(r.pluginId, r);
      }
      isOwnDevice = isOwnDeviceAuth(req.auth, deviceId);
    }

    const items = catalog.list({ platform: devPlatform, category }).map((item) => {
      const inst = installedMap.get(item.id) || null;
      const pending = pendingMap.get(item.id) || null;
      let installStatus = 'not_installed';
      if (inst) {
        if (inst.enabled === false) installStatus = 'disabled';
        else if (inst.bundleSha256 && inst.bundleSha256 !== item.bundleSha256) installStatus = 'update_available';
        else if (inst.version && inst.version !== item.version) installStatus = 'update_available';
        else installStatus = 'installed';
      }
      return {
        ...item,
        installStatus,
        installedVersion: inst?.version || null,
        pendingRequest: pending ? { requestId: pending.requestId, requestedBy: pending.requestedBy, createdAt: pending.createdAt } : null,
      };
    });

    res.json({
      ok: true,
      data: {
        items,
        deviceId: deviceId || null,
        isOwnDevice,
        pendingRequests: deviceId ? catalog.listRequests(deviceId, { onlyPending: true }) : [],
      },
    });
  });

  // 2) 一次性插件包下载通道（供 Agent 拉包，不要求 Agent 持有 apiToken）
  app.get('/api/apps/catalog/:pluginId/bundle/:token', (req, res) => {
    const pluginId = String(req.params.pluginId || '').trim();
    const token = String(req.params.token || '').trim();
    if (!APP_ID_RE.test(pluginId)) {
      return res.status(400).json({ ok: false, code: 'E_BAD_REQ', msg: 'pluginId 非法' });
    }
    const valid = catalog.consumeBundleToken(token, pluginId);
    if (!valid) {
      return res.status(401).json({ ok: false, code: 'E_AUTH', msg: '下载令牌无效或已过期' });
    }
    const item = catalog.get(pluginId);
    if (!item) {
      return res.status(404).json({ ok: false, code: 'E_NOT_FOUND', msg: '插件不存在' });
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('X-Plugin-Sha256', item.bundleSha256);
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).send(item.bundleBuf);
  });

  // 3) 沙箱插件静态 UI 资源托管（Phase 3/4 使用，带严格 CSP 防泄露主站凭证）
  app.get('/api/apps/catalog/:pluginId/ui/*', auth.middleware('read'), (req, res) => {
    if (req.auth.guestId) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '访客不能访问插件界面' });
    }
    const pluginId = String(req.params.pluginId || '').trim();
    const relPath = String(req.params[0] || 'index.html');
    if (!APP_ID_RE.test(pluginId)) {
      return res.status(400).json({ ok: false, code: 'E_BAD_REQ', msg: 'pluginId 非法' });
    }
    const asset = catalog.resolveUiAsset(pluginId, relPath);
    if (!asset) {
      return res.status(404).json({ ok: false, code: 'E_NOT_FOUND', msg: '插件界面资源不存在' });
    }
    res.setHeader('Content-Type', asset.mime);
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self' blob: data:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'none'; object-src 'none'"
    );
    fs.createReadStream(asset.full).pipe(res);
  });

  async function executeInstallOnDevice({ deviceId, pluginId, req }) {
    const item = catalog.get(pluginId);
    if (!item) {
      const err = new Error('市场里没有这个插件');
      err.code = 'E_NOT_FOUND';
      err.status = 404;
      throw err;
    }
    if (!hub.isOnline(deviceId)) {
      const err = new Error('目标设备当前离线，无法安装插件');
      err.code = 'E_OFFLINE';
      err.status = 503;
      throw err;
    }
    const token = catalog.issueBundleToken(pluginId, deviceId);
    const origin = String(effectiveBaseUrl(config, req) || '').replace(/\/+$/, '');
    const bundleUrl = `${origin}/api/apps/catalog/${encodeURIComponent(pluginId)}/bundle/${encodeURIComponent(token)}`;
    const data = await hub.sendRpc(
      deviceId,
      'app.install',
      {
        pluginId,
        version: item.meta.version,
        expectedSha256: item.bundleSha256,
        bundleUrl,
      },
      45000
    );
    const rec = appsStore.set(deviceId, { apps: data?.apps, invalid: data?.invalid });
    broadcastSse('apps.changed', { deviceId, count: rec.apps.length });
    return { item, data, rec };
  }

  // 4) 本机直接安装/更新插件（严格设备主权：连 admin 也不能直接替别人装）
  app.post('/api/devices/:deviceId/apps/install', auth.middleware('read'), async (req, res) => {
    const { deviceId } = req.params;
    if (req.auth.guestId) return res.status(403).json({ ok: false, code: 'E_DENY', msg: '访客不能安装插件' });
    if (!assertDeviceAccess(req, res, deviceId, 'read')) return;

    const pluginId = String(req.body?.pluginId || '').trim();
    if (!APP_ID_RE.test(pluginId)) {
      return res.status(400).json({ ok: false, code: 'E_BAD_REQ', msg: 'pluginId 非法' });
    }
    if (!isOwnDeviceAuth(req.auth, deviceId)) {
      audit.write({ action: 'app.install_blocked', actor: req.auth.actor, deviceId, pluginId, reason: 'NOT_OWN_DEVICE' });
      return res.status(403).json({
        ok: false,
        code: 'E_DENY',
        msg: '安装或更新插件只能由目标设备本机操作；如需远程建议安装，请使用「申请安装」由该设备本机确认',
      });
    }

    try {
      const { item, data } = await executeInstallOnDevice({ deviceId, pluginId, req });
      audit.write({
        action: 'app.install',
        actor: req.auth.actor,
        deviceId,
        pluginId,
        version: item.meta.version,
        sha256: item.bundleSha256,
        ok: true,
      });
      res.json({ ok: true, data: { plugin: data?.plugin, apps: data?.apps || [] } });
    } catch (err) {
      audit.write({
        action: 'app.install',
        actor: req.auth.actor,
        deviceId,
        pluginId,
        ok: false,
        code: err.code || 'E_INTERNAL',
        msg: err.message,
      });
      const formatted = formatPluginRpcError(err);
      res.status(formatted.status).json({ ok: false, code: formatted.code, msg: formatted.msg });
    }
  });

  // 5) 跨设备安装申请（任何有 read 权限且可访问该设备的调用方可申请，由目标设备本机审批）
  app.post('/api/devices/:deviceId/apps/install-requests', auth.middleware('read'), (req, res) => {
    const { deviceId } = req.params;
    if (req.auth.guestId) return res.status(403).json({ ok: false, code: 'E_DENY', msg: '访客不能申请安装插件' });
    if (!assertDeviceAccess(req, res, deviceId, 'read')) return;

    const pluginId = String(req.body?.pluginId || '').trim();
    const note = String(req.body?.note || '').trim();
    if (!APP_ID_RE.test(pluginId)) {
      return res.status(400).json({ ok: false, code: 'E_BAD_REQ', msg: 'pluginId 非法' });
    }
    if (note.length > 200) {
      return res.status(400).json({ ok: false, code: 'E_BAD_REQ', msg: '备注超过 200 字上限' });
    }

    const r = catalog.createInstallRequest({
      deviceId,
      pluginId,
      requestedBy: req.auth.actor,
      note,
    });
    if (!r.ok) return res.status(r.status).json({ ok: false, code: r.code, msg: r.msg });

    audit.write({
      action: 'app.install_request',
      actor: req.auth.actor,
      deviceId,
      pluginId,
      requestId: r.request.requestId,
    });
    broadcastSse('apps.request', { deviceId, request: r.request });
    res.status(r.deduped ? 200 : 201).json({ ok: true, data: { request: r.request, deduped: r.deduped } });
  });

  app.get('/api/devices/:deviceId/apps/install-requests', auth.middleware('read'), (req, res) => {
    const { deviceId } = req.params;
    if (req.auth.guestId) return res.status(403).json({ ok: false, code: 'E_DENY', msg: '访客不能查看安装申请' });
    if (!assertDeviceAccess(req, res, deviceId, 'read')) return;
    res.json({
      ok: true,
      data: {
        requests: catalog.listRequests(deviceId, { onlyPending: String(req.query?.all || '') !== '1' }),
        isOwnDevice: isOwnDeviceAuth(req.auth, deviceId),
      },
    });
  });

  // 6) 本机批准安装申请（严格仅限目标设备本机）
  app.post('/api/devices/:deviceId/apps/install-requests/:requestId/approve', auth.middleware('read'), async (req, res) => {
    const { deviceId, requestId } = req.params;
    if (req.auth.guestId) return res.status(403).json({ ok: false, code: 'E_DENY', msg: '访客不能审批' });
    if (!assertDeviceAccess(req, res, deviceId, 'read')) return;
    if (!isOwnDeviceAuth(req.auth, deviceId)) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '只能由目标设备本机批准插件安装申请' });
    }
    const reqRec = catalog.getRequest(requestId);
    if (!reqRec || reqRec.deviceId !== deviceId) {
      return res.status(404).json({ ok: false, code: 'E_NOT_FOUND', msg: '安装申请不存在' });
    }
    if (reqRec.status !== 'pending') {
      return res.status(409).json({ ok: false, code: 'E_STATUS', msg: `申请当前状态为 ${reqRec.status}，无法重复审批` });
    }

    try {
      const { data } = await executeInstallOnDevice({ deviceId, pluginId: reqRec.pluginId, req });
      const resolved = catalog.resolveRequest(requestId, 'approved', req.auth.actor);
      audit.write({
        action: 'app.install_approved',
        actor: req.auth.actor,
        deviceId,
        pluginId: reqRec.pluginId,
        requestId,
      });
      broadcastSse('apps.request', { deviceId, request: resolved });
      res.json({ ok: true, data: { request: resolved, plugin: data?.plugin, apps: data?.apps || [] } });
    } catch (err) {
      const formatted = formatPluginRpcError(err);
      res.status(formatted.status).json({ ok: false, code: formatted.code, msg: formatted.msg });
    }
  });

  // 7) 拒绝安装申请（目标设备本机或 admin）
  app.post('/api/devices/:deviceId/apps/install-requests/:requestId/deny', auth.middleware('read'), (req, res) => {
    const { deviceId, requestId } = req.params;
    if (req.auth.guestId) return res.status(403).json({ ok: false, code: 'E_DENY', msg: '访客不能拒绝申请' });
    if (!assertDeviceAccess(req, res, deviceId, 'read')) return;
    const isOwn = isOwnDeviceAuth(req.auth, deviceId);
    const isAdmin = (req.auth.scopes || []).includes('admin');
    if (!isOwn && !isAdmin) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '只有本机或管理员可以拒绝安装申请' });
    }
    const reqRec = catalog.getRequest(requestId);
    if (!reqRec || reqRec.deviceId !== deviceId) {
      return res.status(404).json({ ok: false, code: 'E_NOT_FOUND', msg: '安装申请不存在' });
    }
    if (reqRec.status !== 'pending') {
      return res.status(409).json({ ok: false, code: 'E_STATUS', msg: `申请已处于 ${reqRec.status} 状态` });
    }
    const resolved = catalog.resolveRequest(requestId, 'denied', req.auth.actor);
    audit.write({ action: 'app.install_denied', actor: req.auth.actor, deviceId, pluginId: reqRec.pluginId, requestId });
    broadcastSse('apps.request', { deviceId, request: resolved });
    res.json({ ok: true, data: { request: resolved } });
  });

  // 8) 启用 / 停用插件（启用=扩权，仅本机；停用=安全阀，本机或 admin）
  app.post('/api/devices/:deviceId/apps/:appId/state', auth.middleware('read'), async (req, res) => {
    const { deviceId, appId } = req.params;
    if (req.auth.guestId) return res.status(403).json({ ok: false, code: 'E_DENY', msg: '访客不能修改插件状态' });
    if (!assertDeviceAccess(req, res, deviceId, 'read')) return;
    if (!APP_ID_RE.test(appId)) {
      return res.status(400).json({ ok: false, code: 'E_BAD_REQ', msg: 'appId 非法' });
    }
    if (typeof req.body?.enabled !== 'boolean') {
      return res.status(400).json({ ok: false, code: 'E_BAD_REQ', msg: 'enabled 必须是布尔值' });
    }
    const enabled = req.body.enabled;
    const isOwn = isOwnDeviceAuth(req.auth, deviceId);
    const isAdmin = (req.auth.scopes || []).includes('admin');
    if (enabled && !isOwn) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '重新启用插件仅限目标设备本机操作' });
    }
    if (!enabled && !isOwn && !isAdmin) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '只有本机或管理员可以停用插件' });
    }
    if (!hub.isOnline(deviceId)) {
      return res.status(503).json({ ok: false, code: 'E_OFFLINE', msg: '目标设备当前离线' });
    }
    try {
      const data = await hub.sendRpc(deviceId, 'app.setState', { pluginId: appId, enabled }, 15000);
      const rec = appsStore.set(deviceId, { apps: data?.apps, invalid: data?.invalid });
      broadcastSse('apps.changed', { deviceId, count: rec.apps.length });
      audit.write({ action: enabled ? 'app.enable' : 'app.disable', actor: req.auth.actor, deviceId, appId });
      res.json({ ok: true, data: { plugin: data?.plugin, apps: data?.apps || [] } });
    } catch (err) {
      const formatted = formatPluginRpcError(err);
      res.status(formatted.status).json({ ok: false, code: formatted.code, msg: formatted.msg });
    }
  });

  // 9) 卸载插件（收紧安全阀：本机或 admin）
  app.delete('/api/devices/:deviceId/apps/:appId', auth.middleware('read'), async (req, res) => {
    const { deviceId, appId } = req.params;
    if (req.auth.guestId) return res.status(403).json({ ok: false, code: 'E_DENY', msg: '访客不能卸载插件' });
    if (!assertDeviceAccess(req, res, deviceId, 'read')) return;
    if (!APP_ID_RE.test(appId)) {
      return res.status(400).json({ ok: false, code: 'E_BAD_REQ', msg: 'appId 非法' });
    }
    const isOwn = isOwnDeviceAuth(req.auth, deviceId);
    const isAdmin = (req.auth.scopes || []).includes('admin');
    if (!isOwn && !isAdmin) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '只有本机或管理员可以卸载插件' });
    }
    if (!hub.isOnline(deviceId)) {
      return res.status(503).json({ ok: false, code: 'E_OFFLINE', msg: '目标设备当前离线' });
    }
    try {
      const data = await hub.sendRpc(deviceId, 'app.uninstall', { pluginId: appId }, 15000);
      const rec = appsStore.set(deviceId, { apps: data?.apps, invalid: data?.invalid });
      broadcastSse('apps.changed', { deviceId, count: rec.apps.length });
      audit.write({ action: 'app.uninstall', actor: req.auth.actor, deviceId, appId });
      res.json({ ok: true, data: { uninstalled: appId, apps: data?.apps || [] } });
    } catch (err) {
      const formatted = formatPluginRpcError(err);
      res.status(formatted.status).json({ ok: false, code: formatted.code, msg: formatted.msg });
    }
  });

  // 10) 建立交互式插件会话（Phase 3 plugin.stream + Phase 4 plugin.signal）
  if (pluginSessions) {
    app.post('/api/devices/:deviceId/apps/:appId/sessions', auth.middleware('exec'), async (req, res) => {
      const { deviceId } = req.params;
      const appId = String(req.params.appId || '').trim();
      if (req.auth.guestId) {
        return res.status(403).json({ ok: false, code: 'E_DENY', msg: '访客不能启动插件会话' });
      }
      if (!APP_ID_RE.test(appId)) {
        return res.status(400).json({ ok: false, code: 'E_BAD_REQ', msg: 'appId 非法' });
      }
      const targetEntry = (config.devices || []).find((d) => d.deviceId === deviceId);
      if (
        targetEntry?.deviceKind === 'mobile' ||
        (targetEntry?.deviceKind !== 'mobile' &&
          Array.isArray(targetEntry?.capabilities) &&
          targetEntry.capabilities.length > 0 &&
          !targetEntry.capabilities.includes('exec'))
      ) {
        return res.status(403).json({ ok: false, code: 'E_UNSUPPORTED_MOBILE', msg: '手机端不支持交互式插件会话' });
      }
      const cached = appsStore.get(deviceId);
      const target = (cached?.apps || []).find((a) => a.id === appId);
      if (!target) {
        return res.status(404).json({ ok: false, code: 'E_NOT_FOUND', msg: '该设备未安装此插件' });
      }
      if (target.enabled === false) {
        return res.status(403).json({ ok: false, code: 'E_DENY', msg: '该插件已被停用，请先在目标设备本机启用' });
      }
      if (target.runtime !== 'worker') {
        return res.status(400).json({ ok: false, code: 'E_BAD_REQ', msg: '该插件不是交互式 worker 插件' });
      }
      if (grants && (grants.enforceMode() === 'always' || grants.policy.execRequiresGrant)) {
        const bound = req.auth?.deviceId;
        if (bound && bound !== deviceId && !(req.auth.scopes || []).includes('admin')) {
          const grant = grants.hasGrant(bound, deviceId, 'exec');
          if (!grant) {
            const deny = grants.explainDenied(bound, deviceId, 'exec');
            return res.status(403).json({ ok: false, code: deny.code, msg: deny.msg });
          }
          grants.noteUsage(grant, { actor: req.auth.actor, deviceId, need: 'exec' });
        }
      }
      const presence = hub.getPresence(deviceId);
      if (presence !== 'available') {
        return res.status(403).json({
          ok: false,
          code: 'E_UNAVAILABLE',
          msg: presence === 'offline' ? '目标设备离线' : '目标设备当前为「仅收件」模式，未开启允许执行',
        });
      }
      try {
        const opened = await pluginSessions.openSession({
          deviceId,
          appId,
          actor: req.auth.actor,
          params: req.body?.params && typeof req.body.params === 'object' ? req.body.params : {},
        });
        res.status(201).json({ ok: true, data: opened });
      } catch (err) {
        const status = err.status || (err.code === 'E_LIMIT' ? 429 : err.code === 'E_OFFLINE' ? 503 : err.code === 'E_DENY' ? 403 : 500);
        res.status(status).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
      }
    });

    app.delete('/api/devices/:deviceId/apps/:appId/sessions/:sessionId', auth.middleware('read'), (req, res) => {
      const closed = pluginSessions.closeSession(req.params.sessionId, 'client api delete');
      res.json({ ok: true, closed });
    });
  }

  // 11) 远程重启设备 AnyDoorAgent 服务并触发自更新（支持本机或管理员；兼容 0.1.0 旧版在「允许远程」态下走安全降级）
  app.post('/api/devices/:deviceId/agent/restart', auth.middleware('read'), async (req, res) => {
    const { deviceId } = req.params;
    if (req.auth.guestId) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '访客不能重启设备服务' });
    }
    if (!assertDeviceAccess(req, res, deviceId, 'read')) return;
    const isOwn = isOwnDeviceAuth(req.auth, deviceId);
    const isAdmin = (req.auth.scopes || []).includes('admin');
    if (!isOwn && !isAdmin) {
      return res.status(403).json({ ok: false, code: 'E_DENY', msg: '只有该设备本机或管理员可以重启服务' });
    }
    const entry = (config.devices || []).find((d) => d.deviceId === deviceId);
    if (entry?.deviceKind === 'mobile') {
      return res.status(403).json({ ok: false, code: 'E_UNSUPPORTED_MOBILE', msg: '手机端没有后台服务可重启' });
    }
    if (!hub.isOnline(deviceId)) {
      return res.status(503).json({ ok: false, code: 'E_OFFLINE', msg: '目标设备当前离线，无法重启服务' });
    }

    try {
      const data = await hub.sendRpc(deviceId, 'agent.restart', {}, 10000);
      audit.write({ action: 'agent.restart', actor: req.auth.actor, deviceId, mode: data?.mode || 'native', restarting: data?.restarting !== false });
      return res.json({ ok: true, data });
    } catch (err) {
      const rawMsg = String(err?.message || '');
      if (!rawMsg.includes('不支持的消息类型: agent.restart')) {
        return res.status(err.code === 'E_OFFLINE' ? 503 : 400).json({ ok: false, code: err.code || 'E_INTERNAL', msg: rawMsg });
      }
      // 兼容旧版 0.1.0.0：若为 Windows 且已开启「允许远程」，用固定字面量命令安全调度重启服务
      const plat = mapPlatform(entry?.platform);
      if (plat === 'win32' && hub.getPresence(deviceId) === 'available') {
        try {
          const psScript = [
            "$svc = Get-Service -Name 'AnyDoorAgent' -ErrorAction SilentlyContinue",
            "if (-not $svc) { Write-Output 'NO_SERVICE'; exit 0 }",
            "$cmd = 'cmd.exe /c ping -n 3 127.0.0.1 >nul & sc.exe stop AnyDoorAgent >nul 2>&1 & ping -n 3 127.0.0.1 >nul & sc.exe start AnyDoorAgent >nul 2>&1'",
            "Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd } | Out-Null",
            "Write-Output 'RESTART_SCHEDULED'",
          ].join('; ');
          const execRes = await hub.sendRpc(deviceId, 'exec.run', { shell: 'powershell', script: psScript, timeoutMs: 15000 }, 20000);
          const out = String(execRes?.stdout || '');
          if (out.includes('NO_SERVICE')) {
            return res.json({
              ok: true,
              data: { restarting: false, mode: 'console', msg: '未检测到 AnyDoorAgent Windows 服务（可能为用户态/控制台运行），请在本机手动更新或重启' },
            });
          }
          audit.write({ action: 'agent.restart', actor: req.auth.actor, deviceId, mode: 'legacy-exec-fallback', restarting: true });
          return res.json({
            ok: true,
            data: { restarting: true, mode: 'legacy-service', msg: '已通过兼容通道调度重启 AnyDoorAgent 服务，约 5–10 秒后自动升级并重连' },
          });
        } catch (execErr) {
          return res.status(400).json({ ok: false, code: execErr.code || 'E_INTERNAL', msg: `兼容重启失败：${execErr.message}` });
        }
      }
      return res.status(409).json({
        ok: false,
        code: 'E_AGENT_OUTDATED',
        msg: '该设备当前为旧版 0.1.0（未内置远程重启）；请先开启该设备的「允许远程」再点重试，或在该设备运行一次 Restart-Service AnyDoorAgent',
      });
    }
  });
}
