/**
 * 消息批量聚合（纯渲染层）
 *
 * 设计：docs/design/2026-12-10-消息批量聚合组.md
 * PRD：.trellis/tasks/12-10-ui-batch-groups/prd.md
 *
 * 职责：把时间序消息数组折叠成渲染项序列，renderTimeline 按序消费——
 *   { type: 'single', msg }                                    单条，走原 renderMessage
 *   { type: 'group', kind, msgs, span }                        组（msgs.length >= 2）
 *
 * 约束：
 * - 不碰 DOM、不读全局状态（纯函数，可用 node 单测：tests/grouping-test.mjs）
 * - 发起人身份解析依赖 app 侧 senderOf（要读设备列表真源），通过 senderKey 注入
 * - 输入必须是完整消息数组（含会被 UI 过滤的项）：
 *   判界不能被隐藏消息缝合（文本/系统消息隔断的命令不得进同一组）
 */

/** 相邻消息间隔阈值：同设备同发起人同方向同类消息，间隔 ≤ 该值才可并入同组 */
export const GROUP_GAP_MS = 3000;

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|svg|avif|heic)$/i;

/**
 * 消息归类：'exec' | 'file' | 'image' | null（text 等不参与聚合）
 * 图片 = file 的子类（mime 或扩展名判定），文件组与图片组互不合并。
 */
export function groupClassOf(msg) {
  if (!msg) return null;
  if (msg.kind === 'exec') return 'exec';
  if (msg.kind === 'file') {
    const d = msg.data || {};
    if (/^image\//i.test(String(d.mime || '')) || IMAGE_EXT_RE.test(String(d.filename || ''))) return 'image';
    return 'file';
  }
  return null;
}

/**
 * 分组主函数（唯一正确性来源）。
 *
 * 边界规则（设计 §4，全部满足才可并入当前组，否则切组）：
 *   1. deviceId 相同  2. senderKey 相同  3. direction 相同
 *   4. groupClassOf 同类（exec/file/image 互斥）
 *   5. 与组内上一条间隔 ≤ gapMs（逐对比较，不是首尾跨度）
 *   6. 中间不允许夹杂任何其它消息（输入含被过滤项，天然保证）
 * 成组后仍需条数 ≥ 2，否则降级为 single（单条消息视觉零变化）。
 *
 * @param {Array} messages 时间序（旧 -> 新）完整消息数组
 * @param {{gapMs?: number, senderKey?: (msg) => string}} opts
 * @returns {Array<{type:'single',msg}|{type:'group',kind:string,msgs:Array,span:object}>}
 */
export function groupTimeline(messages, { gapMs = GROUP_GAP_MS, senderKey = defaultSenderKey } = {}) {
  const items = [];
  let g = null; // 当前待闭合组 { kind, deviceId, sender, direction, msgs }
  const closeGroup = () => {
    if (!g) return;
    if (g.msgs.length >= 2) {
      items.push({
        type: 'group',
        kind: g.kind,
        msgs: g.msgs,
        span: { fromTs: g.msgs[0].ts, toTs: g.msgs[g.msgs.length - 1].ts },
      });
    } else {
      for (const m of g.msgs) items.push({ type: 'single', msg: m });
    }
    g = null;
  };
  for (const msg of messages) {
    const kind = groupClassOf(msg);
    const joinable =
      !!g &&
      kind !== null &&
      kind === g.kind &&
      msg.deviceId === g.deviceId &&
      msg.direction === g.direction &&
      senderKey(msg) === g.sender &&
      msg.ts - g.msgs[g.msgs.length - 1].ts <= gapMs;
    if (!joinable) {
      closeGroup();
      if (kind === null) {
        // text/system 等：既不成组也不并组，但参与判界（closeGroup 已切开）
        items.push({ type: 'single', msg });
      } else {
        g = { kind, deviceId: msg.deviceId, sender: senderKey(msg), direction: msg.direction, msgs: [msg] };
      }
    } else {
      g.msgs.push(msg);
    }
  }
  closeGroup();
  return items;
}

function defaultSenderKey(msg) {
  return String(msg?.sender?.id || msg?.actor || 'system');
}

/**
 * 命令组汇总状态（与 execCard.statusOf 同源的优先级）：
 * 运行中 > 失败（error/timeout）> 成功。
 */
export function execGroupStatus(msgs) {
  let running = 0;
  let failed = 0;
  let done = 0;
  for (const m of msgs) {
    const d = m.data || {};
    if (m.status === 'running') running++;
    else if (m.status === 'error' || m.status === 'timeout' || d.timedOut) failed++;
    else done++;
  }
  if (running) return { cls: 'run', text: `⏳ 运行中 ${running}`, running: true };
  if (failed) return { cls: 'bad', text: `❌ 失败 ${failed} / 成功 ${done}`, running: false };
  return { cls: 'ok', text: `✅ 成功 ${done}`, running: false };
}

/**
 * 文件/图片组汇总状态（与 fileCard.fileState 同源的状态分桶）。
 */
export function fileGroupStatus(msgs) {
  let transferring = 0;
  let failed = 0;
  let done = 0;
  for (const m of msgs) {
    const d = m.data || {};
    const status = d.transferStatus || m.status;
    if (status === 'failed' || status === 'error' || status === 'canceled') failed++;
    else if (['staging', 'transferring', 'running', 'pending'].includes(status)) transferring++;
    else done++;
  }
  if (transferring) return { cls: 'run', text: `⏳ 传输中 ${transferring} · ${done} 就绪`, transferring: true };
  if (failed) return { cls: 'bad', text: `⚠ ${failed} 未完成`, transferring: false };
  return { cls: 'ok', text: `✅ ${done} 项`, transferring: false };
}
