/**
 * 通用 UI 原子组件（原生 DOM，无框架）
 */

export const escapeHtml = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

export const $ = (id) => document.getElementById(id);

/**
 * 全库统一文案（R2 copy-map 集中化，R7 落地）。
 * 新增/修改用户可见文案前先查 docs/polish/research/copy-map.md，避免再造重复。
 */
export const COPY = {
  pickDevice: '请先在左侧选择一台设备',
  readonlySend: '当前是缓存快照，发送不了：切回实时设备网后再发',
  emptyTransfers: '还没有传输记录：发文件后会在这里显示进度和结果',
  generating: '生成中…',
  copyFailed: '复制失败：请手动选中文本复制',
  copyOk: (what = '') => (what ? `${what}已复制` : '已复制'),
  feedbackTitle: '💡 提建议与反馈',
  feedbackDropHint: '拖拽图片/文件到这里，或直接 Ctrl+V 粘贴截图，或点此选择文件',
  feedbackEmpty: '还没有提交过建议：欢迎随时吐槽、提想法，支持直接粘贴截图或拖入日志/文件',
  appArtifactBadge: '回传文件',
  appArtifactSentToChat: '已同步到聊天',
  appArtifactSave: '保存到本机',
  appArtifactPreviewLoading: '正在加载预览…',
  appArtifactPreviewFailed: '预览暂不可用，可点击保存到本机',
  appRefreshDone: '已重新扫描本机小程序清单',
  appRefreshFallback: '设备暂不支持实时重扫，已展示最近缓存清单',
  appTabInstalled: '已安装',
  appTabMarket: '工具市场',
  appStatusDisabled: '已停用',
  appInstallBtn: '安装到本机',
  appUpdateBtn: '更新插件',
  appRequestInstallBtn: '申请安装',
  appRequestPending: '已申请（待本机确认）',
  appDisableBtn: '停用',
  appEnableBtn: '启用',
  appUninstallBtn: '卸载',
  appOpenUiBtn: '打开控制台',
};

export function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k === 'html') node.innerHTML = v;
    else if (k.startsWith('data-')) node.setAttribute(k, v);
    else if (k === 'onclick' || k === 'onsubmit' || k === 'oninput' || k === 'onchange') node[k] = v;
    else node.setAttribute(k, v);
  }
  for (const c of [].concat(children)) {
    if (c == null) continue;
    node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
  }
  return node;
}

export function fmtBytes(n) {
  const num = Number(n) || 0;
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  if (num < 1024 * 1024 * 1024) return `${(num / 1024 / 1024).toFixed(1)} MB`;
  return `${(num / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function fmtTime(ts) {
  if (!ts) return '';
  return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function fmtDateTime(ts) {
  if (!ts) return '';
  return new Date(ts).toLocaleString('zh-CN', { hour12: false });
}

export function fmtAgo(ts) {
  if (!ts) return '';
  const diff = Math.max(0, Date.now() - ts);
  if (diff < 60_000) return `${Math.floor(diff / 1000)}s 前`;
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)}m 前`;
  if (diff < 86400_000) return `${Math.floor(diff / 3600_000)}h 前`;
  return `${Math.floor(diff / 86400_000)}d 前`;
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // 退化方案（http/无权限时）
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    ta.remove();
    return ok;
  }
}

let toastTimer = null;
export function toast(message, type = 'info') {
  let node = document.getElementById('toast');
  if (!node) {
    node = el('div', { id: 'toast', class: 'toast hidden' });
    document.body.appendChild(node);
  }
  node.textContent = message;
  node.className = `toast ${type}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.add('hidden'), 2600);
}

/** 复制按钮：点击后短暂显示「已复制」 */
export function copyButton(getText, label = '复制', className = 'btn-ghost small') {
  const btn = el('button', { class: className, type: 'button', text: label });
  btn.onclick = async (ev) => {
    ev.stopPropagation();
    const text = typeof getText === 'function' ? await getText() : getText;
    const ok = await copyText(text ?? '');
    const prev = btn.textContent;
    btn.textContent = ok ? COPY.copyOk() : COPY.copyFailed;
    setTimeout(() => {
      btn.textContent = prev;
    }, 1200);
    return ok;
  };
  return btn;
}

/** 分段控件（💬 聊天视图 | 📋 列表视图） */
export function segmentedTabs(items, activeValue, onChange, className = 'segmented') {
  const wrap = el('div', { class: className });
  for (const item of items) {
    const btn = el('button', {
      type: 'button',
      class: item.value === activeValue ? 'active' : '',
      text: item.label,
      'data-value': item.value,
    });
    btn.onclick = () => onChange(item.value);
    wrap.appendChild(btn);
  }
  return wrap;
}

export function pill(text, kind = 'offline') {
  return el('span', { class: `pill ${kind}`, text });
}

export function emptyState(title, detail) {
  return el('div', { class: 'empty-state' }, [el('h3', { text: title }), detail ? el('p', { class: 'muted small-text', text: detail }) : null]);
}

export function collapsible(summaryText, contentNode, open = false) {
  const wrap = el('details', { class: 'collapsible' });
  if (open) wrap.setAttribute('open', '');
  const summary = el('summary', { text: summaryText });
  wrap.appendChild(summary);
  wrap.appendChild(contentNode);
  return wrap;
}
