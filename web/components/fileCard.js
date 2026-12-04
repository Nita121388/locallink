/**
 * 文件气泡 / 传输记录卡片（聊天视图与列表视图复用）
 */
import { el, fmtBytes, fmtTime, toast } from './ui.js';

const statusText = {
  running: '传输中',
  ready: '待下载',
  done: '已完成',
  error: '失败',
};
const transferStatusText = {
  staging: '暂存中',
  transferring: '传输中',
  ready: '待下载',
  completed: '已完成',
  failed: '失败',
  canceled: '已取消',
};

function progressOf(d) {
  const total = Number(d.bytesTotal || d.size || 0);
  const done = Number(d.bytesDone || 0);
  if (!total) return 0;
  return Math.min(100, Math.round((done / total) * 100));
}

/**
 * @param msg 消息记录（kind === 'file'）
 * @param opts.onSave 下载到本机（入向文件 ready 时可用）
 * @param opts.onDelete 删除这条文件消息（聊天记录 + 可选暂存/本地文件）
 */
export function renderFileCard(msg, { onSave, onDelete } = {}) {
  const d = msg.data || {};
  const inbound = d.transferDirection === 'download';
  const status = d.transferStatus || msg.status;
  const pct = progressOf(d);
  const done = ['completed', 'ready'].includes(status);

  const card = el('div', { class: `file-card ${done ? 'done' : status === 'failed' ? 'error' : 'running'}` });
  const head = el('div', { class: 'file-head' });
  head.append(
    el('span', { class: 'file-icon', text: inbound ? '⬇' : '⬆' }),
    el('span', { class: 'file-name', text: d.filename || '(未命名)', title: d.finalPath || d.destPath || d.srcPath || '' }),
    el('span', { class: 'file-size muted small-text', text: fmtBytes(d.size) })
  );
  const actions = el('div', { class: 'file-actions' });
  if (inbound && status === 'ready') {
    const save = el('button', { class: 'btn ghost small', type: 'button', text: '保存到本机' });
    save.onclick = () => onSave?.(d);
    actions.appendChild(save);
  }
  if (onDelete) {
    const del = el('button', { class: 'icon-btn tiny', type: 'button', title: '删除这条文件消息', text: '🗑' });
    del.onclick = (ev) => {
      ev.stopPropagation();
      onDelete(msg);
    };
    actions.appendChild(del);
  }
  head.appendChild(actions);
  card.appendChild(head);

  const bar = el('div', { class: 'progress-track small' });
  const fill = el('div', { class: `progress-fill${status === 'failed' ? ' error' : ''}` });
  fill.style.width = `${done ? 100 : pct}%`;
  bar.appendChild(fill);
  if (!done) card.appendChild(bar);

  const metaBits = [transferStatusText[status] || statusText[msg.status] || status];
  if (!done && pct) metaBits.push(`${pct}%`);
  if (d.errorMsg) metaBits.push(`${d.errorCode || 'E_ERROR'}: ${d.errorMsg}`);
  if (d.finalPath) metaBits.push(d.finalPath);
  card.appendChild(el('div', { class: 'file-meta muted small-text', text: metaBits.filter(Boolean).join(' · ') }));
  card.appendChild(el('div', { class: 'file-foot muted small-text', text: `${fmtTime(msg.ts)} · ${msg.actor || ''}` }));
  return card;
}

/** 列表视图里的传输记录行 */
export function renderTransferRow(t, { onSave, onCancel }) {
  const row = el('div', { class: 'transfer-row' });
  row.appendChild(
    el('div', { class: 'transfer-main' }, [
      el('span', { class: 'file-icon', text: t.direction === 'download' ? '⬇' : '⬆' }),
      el('span', { class: 'file-name', text: t.filename, title: t.finalPath || t.destPath || t.srcPath || '' }),
      el('span', { class: 'muted small-text', text: fmtBytes(t.size) }),
    ])
  );
  const pct = t.bytesTotal ? Math.min(100, Math.round((t.bytesDone / t.bytesTotal) * 100)) : 0;
  const meta = el('div', { class: 'transfer-meta muted small-text' });
  meta.textContent = [
    transferStatusText[t.status] || t.status,
    t.status === 'transferring' ? `${pct}%` : '',
    t.errorMsg ? `${t.errorCode}: ${t.errorMsg}` : '',
    fmtTime(t.createdAt),
  ]
    .filter(Boolean)
    .join(' · ');
  row.appendChild(meta);

  const actions = el('div', { class: 'transfer-actions' });
  if (t.direction === 'download' && t.status === 'ready') {
    const save = el('button', { class: 'btn ghost small', type: 'button', text: '保存' });
    save.onclick = () => onSave?.(t);
    actions.appendChild(save);
  }
  if (['staging', 'transferring', 'pending'].includes(t.status)) {
    const cancel = el('button', { class: 'btn ghost small danger-text', type: 'button', text: '取消' });
    cancel.onclick = async () => {
      const ok = await onCancel?.(t);
      toast(ok ? '已请求取消' : '取消失败', ok ? 'info' : 'error');
    };
    actions.appendChild(cancel);
  }
  row.appendChild(actions);
  return row;
}
