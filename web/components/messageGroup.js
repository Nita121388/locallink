/**
 * 消息批量聚合组卡片（命令组 / 文件组 / 图片组）
 *
 * 设计：docs/design/2026-12-10-消息批量聚合组.md §5
 * - 组头：折叠箭头 + 发起人 + 数量 + 时间跨度 + 汇总状态（+ 复制全部命令）
 * - 展开区：逐条渲染现有 execCard / fileCard（由 renderChild 注入，本组件不重复造卡）
 * - 图片组折叠态：九宫格缩略图（1–9 全显；>9 时第 9 格压暗盖 +N）
 * - 折叠状态由调用方（app.js）用内存 Map 记忆，本组件无状态、可重入
 */
import { copyText, el, fmtBytes, fmtTime, toast, COPY } from './ui.js';
import { execGroupStatus, fileGroupStatus } from '../grouping.js';

const KIND_LABEL = { exec: '条命令', file: '个文件', image: '张图片' };
const KIND_ICON = { exec: '⌨', file: '📁', image: '🖼' };

function fmtSpan(fromTs, toTs) {
  const a = fmtTime(fromTs);
  const b = fmtTime(toTs);
  return a === b ? a : `${a} – ${b}`;
}

/** 图片九宫格单格：骨架占位 + 异步取预览（getPreviewUrl 自带缓存，展开后复用） */
function gridThumb(msg, getPreviewUrl, { dimmed = false, overlay = 0 } = {}) {
  const cell = el('div', { class: `group-img-cell${dimmed ? ' dimmed' : ''}` });
  if (overlay > 0) {
    cell.appendChild(el('span', { class: 'group-img-more', text: `+${overlay}` }));
    return cell;
  }
  const ph = el('span', { class: 'group-img-ph', text: '…' });
  cell.appendChild(ph);
  void Promise.resolve(getPreviewUrl?.(msg)).then((url) => {
    if (!url) {
      ph.textContent = '🖼';
      return;
    }
    const img = el('img', { class: 'group-img', alt: msg.data?.filename || '图片' });
    img.src = url;
    img.loading = 'lazy';
    img.decoding = 'async';
    cell.replaceChild(img, ph);
  });
  return cell;
}

/**
 * @param {object} item groupTimeline 的 group 项（type:'group'）
 * @param {object} opts
 * @param {(msg) => HTMLElement} opts.renderChild 单条卡渲染（execCard / fileCard，含各自操作）
 * @param {boolean} opts.collapsed 当前是否折叠
 * @param {() => void} opts.onToggle 点击组头
 * @param {string} opts.senderLabel 组头发起人文案（「我」/「xx 发起」，由 app.js 用 senderOf 算）
 * @param {(msg) => Promise<string|null>} [opts.getPreviewUrl] 图片九宫格预览
 * @returns {HTMLElement} .msg-group
 */
export function renderMessageGroup(item, { renderChild, collapsed, onToggle, senderLabel, getPreviewUrl } = {}) {
  const kind = item.kind;
  const group = el('div', { class: `msg-group ${kind}-group${collapsed ? '' : ' open'}${onToggle ? ' togglable' : ''}` });

  const status = kind === 'exec' ? execGroupStatus(item.msgs) : fileGroupStatus(item.msgs);
  const totalBytes = item.msgs.reduce((n, m) => n + (Number(m.data?.size) || 0), 0);

  const head = el('div', {
    class: `group-head ${status.cls}`,
    role: 'button',
    tabindex: '0',
    'aria-expanded': String(!collapsed),
  });
  head.append(
    el('span', { class: 'group-caret', text: '▶', 'aria-hidden': 'true' }),
    el('span', { class: 'group-icon', text: KIND_ICON[kind] }),
    el('span', { class: 'group-title' }, [
      document.createTextNode(`${senderLabel} · `),
      el('span', { class: 'group-count', text: String(item.msgs.length) }),
      document.createTextNode(` ${KIND_LABEL[kind]}`),
    ]),
    el('span', { class: 'group-meta' }, [
      el('span', { class: 'group-span', text: fmtSpan(item.span.fromTs, item.span.toTs) }),
      kind !== 'exec' && totalBytes > 0 ? el('span', { class: 'group-bytes', text: fmtBytes(totalBytes) }) : null,
      el('span', { class: `group-status ${status.cls}`, text: status.text }),
      kind === 'exec'
        ? el('button', {
            class: 'icon-btn tiny',
            type: 'button',
            title: '复制全部命令',
            'aria-label': '复制全部命令',
            text: '⧉',
            onclick: async (ev) => {
              ev.stopPropagation();
              const text = item.msgs.map((m) => m.data?.script || '').filter(Boolean).join('\n\n');
              const ok = await copyText(text);
              toast(ok ? COPY.copyOk(`${item.msgs.length} 条命令`) : COPY.copyFailed, ok ? 'info' : 'error');
            },
          })
        : null,
    ])
  );
  const toggle = () => onToggle?.();
  head.onclick = toggle;
  head.onkeydown = (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      toggle();
    }
  };
  group.appendChild(head);

  if (!collapsed) {
    const items = el('div', { class: 'group-items' });
    for (const msg of item.msgs) items.appendChild(renderChild(msg));
    group.appendChild(items);
    return group;
  }

  // 折叠态的图片组：九宫格（1–9 全显；>9 时第 9 格盖 +N）
  if (kind === 'image' && typeof getPreviewUrl === 'function') {
    const grid = el('div', { class: 'group-img-grid' });
    const more = item.msgs.length > 9 ? item.msgs.length - 9 : 0;
    const shown = item.msgs.slice(0, 9);
    shown.forEach((msg, i) => {
      const isLast = i === 8 && more > 0;
      grid.appendChild(gridThumb(msg, getPreviewUrl, { dimmed: isLast, overlay: isLast ? more : 0 }));
    });
    group.appendChild(grid);
  }
  return group;
}
