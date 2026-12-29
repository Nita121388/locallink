/**
 * 沙箱化插件 UI 槽位与宿主 Bridge（Phase 3 & 4，零构建原生 ESM）。
 *
 * 安全隔离：
 * - 插件 UI 以 <iframe sandbox="allow-scripts" srcdoc="..."> 加载（无 allow-same-origin），
 *   物理隔离主站 Cookie / localStorage / DOM；
 * - 宿主负责建立带认证的 WebSocket (/ws/plugin-session/:sessionId?token=...)，
 *   仅通过 postMessage 转发 stream.data / signal / status / close 帧。
 */

import { el, toast } from './components/ui.js';

let apiRequest = null;
let activeSession = null;

export function initPluginBridge({ api }) {
  apiRequest = api;
}

export function closePluginModal() {
  if (!activeSession) return;
  const cur = activeSession;
  activeSession = null;
  window.removeEventListener('message', cur.onMessage);
  document.removeEventListener('keydown', cur.onKey);
  try {
    if (cur.ws && cur.ws.readyState === 1) {
      cur.ws.send(JSON.stringify({ type: 'close' }));
      cur.ws.close(1000, 'user closed');
    }
  } catch {}
  if (cur.overlay) {
    cur.overlay.remove();
  }
}

export async function openPluginUi({ device, app }) {
  if (!apiRequest || !device || !app) return;
  closePluginModal();

  const isFullscreen = app.ui?.mode === 'fullscreen';
  const overlay = el('div', { class: `plugin-overlay${isFullscreen ? ' fullscreen' : ''}` });
  const shell = el('div', { class: 'plugin-shell' });
  const statusPill = el('span', { class: 'tag', text: '正在连接…' });
  const fullBtn = el('button', {
    class: 'btn btn-ghost small',
    type: 'button',
    text: isFullscreen ? '退出全屏' : '全屏',
    onclick: () => {
      const next = overlay.classList.toggle('fullscreen');
      fullBtn.textContent = next ? '退出全屏' : '全屏';
    },
  });
  const closeBtn = el('button', {
    class: 'btn btn-secondary small',
    type: 'button',
    text: '关闭',
    onclick: closePluginModal,
  });

  const head = el('div', { class: 'plugin-shell-head' }, [
    el('span', { class: 'plugin-shell-title', text: `${app.icon || '🧩'} ${app.name} · ${device.label || device.deviceId}` }),
    statusPill,
    el('div', { class: 'plugin-shell-actions' }, [fullBtn, closeBtn]),
  ]);

  const iframe = el('iframe', {
    class: 'plugin-iframe',
    sandbox: 'allow-scripts',
    referrerpolicy: 'no-referrer',
    title: `${app.name} 沙箱界面`,
  });

  shell.appendChild(head);
  shell.appendChild(iframe);
  overlay.appendChild(shell);
  document.body.appendChild(overlay);

  const cur = { overlay, iframe, ws: null, sessionId: null, onMessage: null, onKey: null };
  activeSession = cur;

  cur.onKey = (e) => {
    if (e.key === 'Escape' && e.shiftKey) closePluginModal();
  };
  document.addEventListener('keydown', cur.onKey);

  const postToPlugin = (msg) => {
    if (cur.iframe?.contentWindow) {
      cur.iframe.contentWindow.postMessage({ __anydoor: 1, ...msg }, '*');
    }
  };

  cur.onMessage = (ev) => {
    if (!activeSession || ev.source !== cur.iframe.contentWindow) return;
    const d = ev.data;
    if (!d || d.__anydoor !== 1 || typeof d.type !== 'string') return;
    if (d.type === 'toast') {
      toast(String(d.message || ''), d.level === 'error' ? 'error' : 'info');
      return;
    }
    if (d.type === 'close') {
      closePluginModal();
      return;
    }
    if (!cur.ws || cur.ws.readyState !== 1) return;
    if (d.type === 'stream.data') {
      cur.ws.send(JSON.stringify({ type: 'stream.data', payload: d.payload }));
    } else if (d.type === 'signal') {
      cur.ws.send(JSON.stringify({ type: 'signal', payload: d.payload }));
    }
  };
  window.addEventListener('message', cur.onMessage);

  try {
    // 1) 宿主代取插件静态 HTML（走同源凭证），再通过 srcdoc 注入 null-origin 沙箱
    const entry = String(app.ui?.entry || 'ui/index.html').replace(/^ui\//, '');
    const htmlRes = await fetch(`/api/apps/catalog/${encodeURIComponent(app.id)}/ui/${entry}`, {
      credentials: 'same-origin',
    });
    if (!htmlRes.ok) throw new Error(`加载插件界面失败 (HTTP ${htmlRes.status})`);
    const html = await htmlRes.text();
    if (activeSession !== cur) return;
    iframe.srcdoc = html;

    // 2) 建立后端隔离插件会话并连上一次性 WS
    const openRes = await apiRequest(
      `/api/devices/${encodeURIComponent(device.deviceId)}/apps/${encodeURIComponent(app.id)}/sessions`,
      { method: 'POST', body: JSON.stringify({ params: {} }) }
    );
    if (activeSession !== cur) return;
    const { sessionId, wsPath, meta } = openRes.data;
    cur.sessionId = sessionId;

    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}${wsPath}`);
    cur.ws = ws;

    ws.onopen = () => {
      statusPill.textContent = '已连接';
      statusPill.className = 'tag tag-artifact';
      postToPlugin({ type: 'session.open', sessionId, device: { deviceId: device.deviceId, label: device.label, platform: device.platform }, meta });
    };
    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'stream.data') postToPlugin({ type: 'stream.data', payload: msg.payload });
      else if (msg.type === 'signal') postToPlugin({ type: 'signal', payload: msg.payload });
      else if (msg.type === 'close') {
        statusPill.textContent = '已断开';
        statusPill.className = 'tag tag-offline';
        postToPlugin({ type: 'close', code: msg.code, reason: msg.reason });
      }
    };
    ws.onclose = () => {
      statusPill.textContent = '已断开';
      statusPill.className = 'tag tag-offline';
      postToPlugin({ type: 'close', code: 'E_CLOSED', reason: '连接已关闭' });
    };
    ws.onerror = () => {
      statusPill.textContent = '连接异常';
      statusPill.className = 'tag tag-offline';
    };
  } catch (err) {
    statusPill.textContent = '启动失败';
    statusPill.className = 'tag tag-offline';
    toast(`启动「${app.name}」失败：${err.message}`, 'error');
  }
}
