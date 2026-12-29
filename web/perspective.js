/**
 * 统一的「你 / 我 / 文件收发」观看者视角规则（纯函数，无 DOM 依赖，便于单测）
 *
 * 设计目标（2026-12-29）：
 *   彻底拆分「谁在看屏幕（Viewer）」与「谁对哪台设备做了什么（Actor -> Target）」，
 *   避免把相对于设备的 outbound/inbound 混同成「我发的 / 对方已接收」。
 *
 * 两条核心产品规则：
 *   1. 身份严格对齐（1A）：只有当前网页身份（sender.id === myId）归为「我」居右；
 *      CLI/AI（如 token:skill-fwca）、访客、其他设备统一居左并展示真实身份，
 *      文本 / 文件 / 图片 / 命令 / 聚合组完全一致，同一发件人不再左右横跳。
 *   2. 拉取/下载符合接收直觉（2A）：从他人设备 X 下载/拉取的文件排在左侧（来自 X），
 *      在接收方本机页面看到别人发来的文件时显示「本机已接收」而非「对方已接收」，
 *      设备本地放入收件箱（inbound-local）正确识别为来件并支持直接下载保存。
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-/i;

/**
 * 规范化发件人对象（兼容旧消息只有 actor 没有 sender 的情况）
 */
export function normalizeSender(msg, senderOverride = null) {
  if (senderOverride && typeof senderOverride === 'object') return senderOverride;
  if (msg?.sender && typeof msg.sender === 'object') return msg.sender;
  const actor = String(msg?.actor || 'system');
  const isToken = actor.startsWith('token:');
  const isDevice = actor.startsWith('device:');
  const isGuest = actor.startsWith('guest:');
  const isUser = actor.startsWith('user:') || actor.startsWith('admin:');
  return {
    id: actor,
    kind: isToken ? 'bot' : isDevice ? 'device' : 'user',
    name: actor.replace(/^(device|guest|token|user|admin):/, ''),
    avatar: null,
    trust: isGuest ? 'guest' : isDevice ? 'device' : isToken ? 'token' : isUser ? 'verified' : 'system',
  };
}

/** 当前观看者是否就是这条消息的发送者（严格 ID 匹配，不混入 CLI Token / 访客） */
export function isMineSender(sender, myId = '') {
  return Boolean(myId && sender?.id && String(sender.id) === String(myId));
}

/** 身份角色短标签（供气泡头部、参与者条、脚注复用） */
export function senderRoleTag(sender) {
  if (!sender) return '系统';
  if (sender.trust === 'guest' || String(sender.id || '').startsWith('guest:')) return '访客';
  if (sender.trust === 'token' || sender.kind === 'bot' || String(sender.id || '').startsWith('token:')) return 'CLI';
  if (sender.trust === 'device' || sender.kind === 'device' || String(sender.id || '').startsWith('device:')) return '设备';
  if (sender.trust === 'verified' || String(sender.id || '').startsWith('admin:')) return '管理员';
  return '系统';
}

/** 是否为 CLI / AI 自动化凭证发件人 */
export function isCliSender(sender) {
  return senderRoleTag(sender) === 'CLI';
}

/**
 * 统一称谓：当前人叫「我」，他人显示干净名称（屏蔽裸 UUID / g-xxx）。
 * @param {object} sender
 * @param {{ myId?: string, deviceId?: string, deviceName?: string, isSelfRoom?: boolean }} ctx
 */
export function senderDisplayLabel(sender, ctx = {}) {
  const s = sender || {};
  if (isMineSender(s, ctx.myId)) return '我';
  const name = String(s.name || '').trim();
  if (name && !UUID_RE.test(name) && !/^g-/.test(name)) return name;
  const id = String(s.id || '');
  if (ctx.deviceId && id === `device:${ctx.deviceId}`) {
    return ctx.isSelfRoom ? '本机' : ctx.deviceName || '目标设备';
  }
  if (id.startsWith('guest:')) return '访客';
  if (!id || id === 'system') return '系统';
  return ctx.deviceName || '对方';
}

/**
 * 识别文件消息的真实流向类型：
 *   - 'inbound-local'：目标设备本机把文件放进收件箱后主动上行通知
 *   - 'download'     ：从目标设备拉取/下载出来的文件
 *   - 'upload'       ：发送/上传到目标设备的文件（含手机端暂存）
 */
export function fileDirectionOf(msg) {
  const d = msg?.data || {};
  if (d.transferDirection === 'inbound-local' || d.inboundLocal) return 'inbound-local';
  if (d.transferDirection === 'download') return 'download';
  if (d.transferDirection === 'upload' || d.mobileStaged) return 'upload';
  if (msg?.direction === 'inbound') return 'download';
  return 'upload';
}

/**
 * 统一决定消息在时间线里的左右位置：'right'（我方）| 'left'（非我方 / 来件）
 *
 * - exec / text：严格按 isMineSender
 * - file:
 *   - download：看他人设备 X 时排左侧（2A：文件来自 X）；看本机时按发起人决定
 *   - inbound-local：看本机时排右侧（本机放入），看他人设备 X 时排左侧（X 放入）
 *   - upload：严格按 isMineSender（1A：CLI/他人/访客上传排左侧）
 */
export function messageSide(msg, senderOverride, ctx = {}) {
  const sender = normalizeSender(msg, senderOverride);
  const mine = isMineSender(sender, ctx.myId);
  if (msg?.kind === 'file') {
    const dir = fileDirectionOf(msg);
    if (dir === 'download') {
      if (!ctx.isSelfRoom) return 'left';
      return mine ? 'right' : 'left';
    }
    if (dir === 'inbound-local') {
      return ctx.isSelfRoom ? 'right' : 'left';
    }
    return mine ? 'right' : 'left';
  }
  return mine ? 'right' : 'left';
}

/** 命令卡片视角描述：保证头部与脚注称谓完全一致，绝不出现「头上 skill-fwca、脚下 我」 */
export function describeExecPerspective(msg, senderOverride, ctx = {}) {
  const sender = normalizeSender(msg, senderOverride);
  const mine = isMineSender(sender, ctx.myId);
  const side = messageSide(msg, sender, ctx);
  const actorName = senderDisplayLabel(sender, ctx);
  const roleTag = senderRoleTag(sender);
  const ownerText = mine ? '我' : `${actorName} 发起`;
  const footActor = mine ? '我' : isCliSender(sender) ? `${actorName} (CLI)` : actorName;
  return { side, mine, actorName, roleTag, ownerText, footActor };
}

/**
 * 文件 / 图片卡片视角描述：图标、状态文案、落盘说明、署名、保存动作类型。
 *
 * saveAction:
 *   - null                              不显示保存按钮
 *   - { type: 'mobile', label }         走 /api/devices/:deviceId/messages/:msgId/file
 *   - { type: 'transfer', label }       走 /api/transfers/:transferId/file
 *   - { type: 'pull-remote', label }    走 POST /api/devices/:deviceId/download 拉取并保存
 */
export function describeFilePerspective(msg, senderOverride, ctx = {}) {
  const d = msg?.data || {};
  const sender = normalizeSender(msg, senderOverride);
  const dir = fileDirectionOf(msg);
  const status = d.transferStatus || msg?.status || 'done';
  const mine = isMineSender(sender, ctx.myId);
  const side = messageSide(msg, sender, ctx);
  const actorName = senderDisplayLabel(sender, ctx);
  const roleTag = senderRoleTag(sender);
  const isSelfRoom = Boolean(ctx.isSelfRoom);
  const targetName = isSelfRoom ? '本机' : String(ctx.deviceName || '目标设备');

  const footActor =
    dir === 'inbound-local'
      ? isSelfRoom
        ? '本机'
        : targetName
      : mine
        ? '我'
        : isCliSender(sender)
          ? `${actorName} (CLI)`
          : actorName;

  // 1) 设备本地放入 inbox（inbound-local）
  if (dir === 'inbound-local') {
    const icon = isSelfRoom ? '📤' : '⬇';
    const state = isSelfRoom
      ? { cls: 'done', sym: '📤', label: '本机放入收件箱' }
      : { cls: 'done', sym: '📥', label: `${targetName} 放入收件箱` };
    const saveAction =
      !isSelfRoom && !ctx.isGuest && d.filename
        ? { type: 'pull-remote', label: '保存到本机' }
        : null;
    return { side, mine, dir, icon, state, actorName, roleTag, footActor, targetName, saveAction };
  }

  // 2) 从目标设备拉取/下载（download）
  if (dir === 'download') {
    const icon = isSelfRoom ? '📤' : '⬇';
    let state;
    if (status === 'pending' || ['staging', 'transferring', 'running'].includes(status)) {
      state = {
        cls: 'uploading',
        sym: '⏳',
        label: isSelfRoom ? `正在被 ${actorName} 拉取` : `正在从 ${targetName} 拉取`,
      };
    } else if (status === 'failed' || status === 'error') {
      state = { cls: 'failed', sym: '⚠', label: '拉取失败' };
    } else if (status === 'canceled') {
      state = { cls: 'failed', sym: '⚠', label: '已取消' };
    } else if (status === 'ready') {
      state = isSelfRoom
        ? { cls: 'done', sym: '📤', label: mine ? '本机已就绪 · 待保存' : `被 ${actorName} 拉取（待保存）` }
        : { cls: 'done', sym: '⬇', label: mine ? `待保存到本机 · 来自 ${targetName}` : `由 ${actorName} 从 ${targetName} 拉取` };
    } else {
      state = isSelfRoom
        ? { cls: 'done', sym: '✓', label: mine ? '本机已导出' : `已被 ${actorName} 拉取` }
        : { cls: 'done', sym: '✓', label: mine ? `已从 ${targetName} 拉取` : `由 ${actorName} 从 ${targetName} 拉取` };
    }
    const saveAction =
      status === 'ready' && d.transferId
        ? { type: 'transfer', label: '保存到本机' }
        : null;
    return { side, mine, dir, icon, state, actorName, roleTag, footActor, targetName, saveAction };
  }

  // 3) 上传到目标设备（upload / mobileStaged）
  const icon = isSelfRoom && !mine ? '⬇' : '⬆';
  let state;
  if (d.mobileStaged) {
    state = {
      cls: 'done',
      sym: '🕘',
      label: isSelfRoom ? '本机待查收（服务端暂存）' : `已暂存 · 待 ${targetName} 查看`,
    };
  } else if (status === 'pending') {
    state = { cls: 'pending', sym: '⏳', label: '待发送' };
  } else if (['staging', 'transferring', 'running'].includes(status)) {
    state = {
      cls: 'uploading',
      sym: '⏳',
      label: isSelfRoom && !mine ? '本机接收中' : `发往 ${targetName} 中`,
    };
  } else if (status === 'failed' || status === 'error') {
    state = { cls: 'failed', sym: '⚠', label: '传输失败' };
  } else if (status === 'canceled') {
    state = { cls: 'failed', sym: '⚠', label: '已取消' };
  } else if (status === 'completed' || status === 'done') {
    state = {
      cls: 'done',
      sym: '✓',
      label: isSelfRoom ? '本机已接收' : `${targetName} 已接收`,
    };
  } else if (status === 'ready') {
    state = {
      cls: 'done',
      sym: icon,
      label: isSelfRoom ? '待本机接收' : `已发往 ${targetName}`,
    };
  } else {
    state = { cls: 'uploading', sym: '⏳', label: String(status || '处理中') };
  }

  let saveAction = null;
  if (d.mobileStaged && msg?.msgId) {
    saveAction = { type: 'mobile', label: '保存到本机' };
  } else if (d.transferId && ['completed', 'transferring'].includes(status) && !isSelfRoom && !ctx.isGuest && !mine) {
    // 旁观他人/CLI 发给目标机的文件时，若服务端暂存仍在，允许直接保存副本
    saveAction = { type: 'transfer', label: '保存副本' };
  }

  return { side, mine, dir, icon, state, actorName, roleTag, footActor, targetName, saveAction };
}

/** 聚合组标题的发起人文案（统一与单条卡片一致） */
export function describeGroupSender(item, senderOverride, ctx = {}) {
  const first = item?.msgs?.[0];
  const sender = normalizeSender(first, senderOverride);
  const mine = isMineSender(sender, ctx.myId);
  const actorName = senderDisplayLabel(sender, ctx);
  const targetName = ctx.isSelfRoom ? '本机' : String(ctx.deviceName || '目标设备');

  if (item?.kind === 'exec') {
    return mine ? '我' : `${actorName} 发起`;
  }
  const dir = fileDirectionOf(first);
  if (dir === 'inbound-local') {
    return ctx.isSelfRoom ? '本机放入' : `${targetName} 放入`;
  }
  if (dir === 'download') {
    if (ctx.isSelfRoom) return mine ? '我导出' : `${actorName} 拉取`;
    return mine ? `我从 ${targetName} 拉取` : `${actorName} 从 ${targetName} 拉取`;
  }
  return mine ? '我发送' : `${actorName} 发送`;
}
