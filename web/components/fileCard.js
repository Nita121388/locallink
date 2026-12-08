/**
 * 文件气泡 / 传输记录卡片（聊天视图与列表视图复用）
 */
import { el, fmtBytes, fmtTime, toast } from './ui.js';

/** 脚注署名：不再把 device:<uuid> / guest:xxx 原样给用户看 */
function fileFootActor(msg, myId = '') {
  // 有发送者身份就按身份判定：CLI / 他人发到这台设备的文件方向也是 outbound，不能都说成「我」
  if (msg.sender?.id && myId) {
    if (msg.sender.id === myId) return '我';
    return msg.sender.name || '对方';
  }
  if (msg.direction === 'outbound') return '我';
  if (msg.sender?.name) return msg.sender.name;
  const actor = String(msg.actor || '');
  if (!actor || actor === 'system') return '系统';
  if (actor.startsWith('device:')) return '对方';
  if (actor.startsWith('guest:')) return '访客';
  return actor;
}

const transferStatusText = {
  staging: '暂存中',
  transferring: '传输中',
  ready: '待下载',
  completed: '已完成',
  failed: '失败',
  canceled: '已取消',
};

/**
 * 文件卡四态（R03 内联状态机）：pending / uploading / done / failed。
 * 符号全库统一：进行中 ⏳、完成 ✓、异常 ⚠、手机暂存 🕘。
 */
function fileState(d, msg) {
  const status = d.transferStatus || msg.status;
  const inbound = d.transferDirection === 'download';
  if (d.mobileStaged) return { cls: 'done', sym: '🕘', label: '已暂存 · 待手机查看' };
  if (status === 'pending') return { cls: 'pending', sym: '⏳', label: '待发送' };
  if (['staging', 'transferring', 'running'].includes(status)) return { cls: 'uploading', sym: '⏳', label: '传输中' };
  if (status === 'failed' || status === 'error') return { cls: 'failed', sym: '⚠', label: '传输失败' };
  if (status === 'canceled') return { cls: 'failed', sym: '⚠', label: '已取消' };
  if (status === 'completed') return { cls: 'done', sym: '✓', label: inbound ? '已完成' : '对方已接收' };
  if (status === 'ready' || status === 'done') {
    return inbound
      ? { cls: 'done', sym: '', label: '待下载' }
      : { cls: 'done', sym: '⬆', label: '已发送' };
  }
  return { cls: 'uploading', sym: '⏳', label: transferStatusText[status] || status };
}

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
const IMAGE_RE = /.(png|jpe?g|gif|webp|bmp|avif|heic)$/i;

/** 图片懒加载缩略图：进入视口才请求，避免一屏多图拖慢；点开可放大 */
function buildThumb(msg, getPreviewUrl) {
  const wrap = el('div', { class: 'file-thumb' });
  const skeleton = el('div', { class: 'file-thumb-skeleton', text: '图片 · 滚动到此处自动加载' });
  wrap.appendChild(skeleton);
  let loaded = false;
  const load = async () => {
    if (loaded) return;
    loaded = true;
    try {
      const url = await getPreviewUrl(msg);
      if (!url) throw new Error('no preview');
      const img = el('img', { class: 'file-thumb-img', alt: msg.data?.filename || '图片' });
      img.src = url;
      img.loading = 'lazy';
      img.decoding = 'async';
      img.onclick = () => openLightbox(url);
      img.onerror = () => {
        skeleton.textContent = '预览加载失败，可点「保存到本机」查看';
      };
      wrap.replaceChild(img, skeleton);
    } catch {
      skeleton.textContent = '预览暂不可用，可保存到本机查看';
    }
  };
  if ('IntersectionObserver' in window) {
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (e.isIntersecting) {
          io.disconnect();
          load();
        }
      }
    }, { rootMargin: '120px' });
    io.observe(wrap);
  } else {
    load();
  }
  return wrap;
}

function openLightbox(url) {
  const box = document.getElementById('v2-lightbox');
  const img = document.getElementById('v2-lightbox-img');
  if (!box || !img) return;
  img.src = url;
  box.classList.remove('hidden');
  // Esc 关闭：用命名监听器，关闭时移除，避免覆盖别处的 document.onkeydown（且不再泄漏监听器）
  const onKey = (e) => {
    if (e.key === 'Escape') close();
  };
  const close = () => {
    box.classList.add('hidden');
    img.src = '';
    document.removeEventListener('keydown', onKey);
  };
  document.addEventListener('keydown', onKey);
  box.onclick = close;
  const btn = document.getElementById('v2-lightbox-close');
  if (btn) btn.onclick = close;
}


/** 微信式图片气泡：图为主，文件名/大小做脚注；未加载完显示占位，点击放大 */
function renderImageBubble(msg, { onSave, onDelete, getPreviewUrl }) {
  const d = msg.data || {};
  const status = d.transferStatus || msg.status;
  // 手机/服务端暂存的消息只有 msg.status（done），没有 transferStatus
  const done = ['completed', 'ready', 'done'].includes(status);
  const failed = status === 'failed' || status === 'error';
  const fig = el('figure', { class: 'img-bubble' });
  const slot = el('div', { class: 'img-bubble-slot' });
  slot.append(el('div', { class: 'img-bubble-skeleton', text: failed ? '发送失败' : '加载预览…' }));
  fig.appendChild(slot);

  const cap = el('figcaption', { class: 'img-bubble-cap' });
  cap.append(
    el('span', { class: 'img-bubble-name', text: d.filename || '图片', title: d.finalPath || d.destPath || '' }),
    el('span', { class: 'img-bubble-size muted', text: fmtBytes(d.size) })
  );
  const actions = el('div', { class: 'img-bubble-actions' });
  if (onSave) {
    const save = el('button', { class: 'img-bubble-btn', type: 'button', title: '保存到本机', text: '⬇' });
    save.onclick = (ev) => {
      ev.stopPropagation();
      onSave(d);
    };
    actions.appendChild(save);
  }
  if (onDelete) {
    const del = el('button', { class: 'img-bubble-btn', type: 'button', title: '删除这条消息', text: '🗑' });
    del.onclick = (ev) => {
      ev.stopPropagation();
      onDelete(msg);
    };
    actions.appendChild(del);
  }
  cap.appendChild(actions);
  fig.appendChild(cap);

  if (d.isDemo) {
    slot.firstChild.textContent = '演示数据 · 无实体文件';
  } else if (done && typeof getPreviewUrl === 'function') {
    let loaded = false;
    const load = async () => {
      if (loaded) return;
      loaded = true;
      try {
        const url = await getPreviewUrl(msg);
        if (!url) throw new Error('no preview');
        const img = el('img', { class: 'img-bubble-img', alt: d.filename || '图片' });
        img.src = url;
        img.loading = 'lazy';
        img.decoding = 'async';
        img.onload = () => slot.classList.add('ready');
        img.onclick = () => openLightbox(url);
        slot.replaceChild(img, slot.firstChild);
      } catch {
        slot.firstChild.textContent = '预览不可用（可保存到本机查看）';
      }
    };
    // 滚动到可见时加载；同时留一个兜底定时器（某些滚动容器/无头环境下 IO 不触发）
    let io = null;
    if ('IntersectionObserver' in window) {
      io = new IntersectionObserver((entries) => {
        for (const e of entries) {
          if (e.isIntersecting) {
            io.disconnect();
            load();
          }
        }
      }, { rootMargin: '150px' });
      io.observe(slot);
    }
    setTimeout(() => {
      try { io?.disconnect(); } catch {}
      load();
    }, 900);
  }
  return fig;
}

export function renderFileCard(msg, { onSave, onDelete, onCancel, onRetry, onRemove, getPreviewUrl, myId = '' } = {}) {
  const d = msg.data || {};
  // 预览来源：手机暂存直取 / transfer 暂存 / 演示数据。
  // 没有来源（如被控端 inbox 主动上行、只有 finalPath）时不渲染图片气泡，
  // 否则微信式图片框会永远停在「加载预览…」的空框上。
  const hasPreviewSource = !!(d.transferId || d.mobileStaged || d.isDemo);
  // 图片：像微信那样直接显示图片本身，而不是"文件行"
  if (IMAGE_RE.test(d.filename || '') && typeof getPreviewUrl === 'function' && hasPreviewSource) {
    return renderImageBubble(msg, { onSave, onDelete, getPreviewUrl });
  }
  const inbound = d.transferDirection === 'download';
  const status = d.transferStatus || msg.status;
  const pct = progressOf(d);
  const st = fileState(d, msg);
  const done = st.cls === 'done';

  const card = el('div', { class: `file-card ${st.cls}` });
  const head = el('div', { class: 'file-head' });
  head.append(
    el('span', { class: 'file-icon', text: inbound ? '⬇' : '⬆' }),
    el('span', { class: 'file-name', text: d.filename || '(未命名)', title: d.finalPath || d.destPath || d.srcPath || '' }),
    el('span', { class: 'file-size muted small-text', text: fmtBytes(d.size) })
  );
  const actions = el('div', { class: 'file-actions' });
  if (inbound && status === 'ready') {
    const save = el('button', { class: 'btn-ghost small', type: 'button', text: '保存到本机' });
    save.onclick = () => onSave?.(d);
    actions.appendChild(save);
  }
  if (st.cls === 'uploading' && onCancel) {
    const cancel = el('button', { class: 'btn-ghost small danger-text', type: 'button', text: '取消' });
    cancel.onclick = (ev) => {
      ev.stopPropagation();
      onCancel(msg, d);
    };
    actions.appendChild(cancel);
  }
  if (st.cls === 'pending' && onRemove) {
    const remove = el('button', { class: 'icon-btn tiny', type: 'button', title: '从待发送列表移除', text: '✕' });
    remove.onclick = (ev) => {
      ev.stopPropagation();
      onRemove(msg, d);
    };
    actions.appendChild(remove);
  }
  if (st.cls === 'failed' && onRetry) {
    const retry = el('button', { class: 'retry-btn', type: 'button', text: '重试' });
    retry.onclick = (ev) => {
      ev.stopPropagation();
      onRetry(msg, d);
    };
    actions.appendChild(retry);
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

  // 图片文件：直接给缩略图（懒加载 + 点击放大），不必先下载
  if (IMAGE_RE.test(d.filename || '') && typeof getPreviewUrl === 'function' && hasPreviewSource) {
    card.appendChild(buildThumb(msg, getPreviewUrl));
  }

  if (st.cls === 'uploading' || st.cls === 'failed') {
    const bar = el('div', { class: 'progress-track small' });
    const fill = el('div', { class: `progress-fill${st.cls === 'failed' ? ' error' : ''}` });
    fill.style.width = `${pct}%`;
    bar.appendChild(fill);
    card.appendChild(bar);
  }

  const metaBits = [`${st.sym ? `${st.sym} ` : ''}${st.label}`];
  if (st.cls === 'uploading' && pct) metaBits.push(`${pct}%`);
  if (d.errorMsg) metaBits.push(`${d.errorCode || 'E_ERROR'}: ${d.errorMsg}`);
  if (d.finalPath) metaBits.push(d.finalPath);
  card.appendChild(el('div', { class: 'file-meta muted small-text', text: metaBits.filter(Boolean).join(' · ') }));
  card.appendChild(el('div', { class: 'file-foot muted small-text', text: `${fmtTime(msg.ts)} · ${fileFootActor(msg, myId)}` }));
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
    const save = el('button', { class: 'btn-ghost small', type: 'button', text: '保存' });
    save.onclick = () => onSave?.(t);
    actions.appendChild(save);
  }
  if (['staging', 'transferring', 'pending'].includes(t.status)) {
    const cancel = el('button', { class: 'btn-ghost small danger-text', type: 'button', text: '取消' });
    cancel.onclick = async () => {
      const ok = await onCancel?.(t);
      toast(ok ? '已请求取消' : '取消失败', ok ? 'info' : 'error');
    };
    actions.appendChild(cancel);
  }
  row.appendChild(actions);
  return row;
}
