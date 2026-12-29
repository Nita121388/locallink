import * as store from '../store.js';
import { COPY, el, fmtBytes, fmtTime, toast } from './ui.js';
import { renderExecCard } from './execCard.js';

const ARTIFACT_IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp|avif)$/i;

/**
 * 设备小程序视图（PRD 12-12-device-apps + Phase 1 产物回传与免重连刷新）
 *
 * 数据来源：GET /api/devices/:id/apps[?refresh=1]（设备上线自报或主动重扫清单）
 * 运行：POST /api/devices/:id/apps/:appId/run（只发 appId + 参数，脚本正文不出设备）
 *
 * 参数表单从 manifest 声明渲染，前端不含任何业务字段的硬编码。
 */

// 依赖注入：由 app.js 传入，避免组件反向导入（循环依赖）
let apiRequest = null;
let previewUrlProvider = null;
let saveArtifactHandler = null;
export function initAppsView({ api, getPreviewUrl, onSaveArtifact } = {}) {
  apiRequest = api;
  previewUrlProvider = getPreviewUrl || null;
  saveArtifactHandler = onSaveArtifact || null;
}

const state = {
  deviceId: null,
  data: null, // { apps, invalid, reportedAt, cached, online }
  loading: false,
  formOpen: new Map(), // appId -> { params: {...}, confirm: false }
  running: new Set(), // appId
  runs: [], // 最近运行（内存，最多 6 条）
};

export function resetAppsView() {
  state.deviceId = null;
  state.data = null;
  state.formOpen.clear();
  state.running.clear();
  state.runs = [];
}

function defaultsOf(app) {
  const bag = {};
  for (const p of app.params || []) {
    bag[p.id] = p.default != null ? p.default : '';
  }
  return bag;
}

/** 按 showIf 过滤当前应显示的参数 */
function visibleParams(app, bag) {
  return (app.params || []).filter((p) => {
    if (!p.showIf) return true;
    return String(bag[p.showIf.id] ?? '') === String(p.showIf.equals);
  });
}

async function load(container, { silent = false, refresh = false } = {}) {
  const dev = store.selectedDevice();
  if (!dev) return;
  if (state.loading) return;
  state.loading = true;
  try {
    const qs = refresh ? '?refresh=1' : '';
    const res = await apiRequest(`/api/devices/${encodeURIComponent(dev.deviceId)}/apps${qs}`);
    state.deviceId = dev.deviceId;
    state.data = res.data;
    render(container);
    if (refresh && !silent && res.data?.online) {
      toast(res.data.refreshed ? COPY.appRefreshDone : COPY.appRefreshFallback, 'info');
    }
  } catch (err) {
    if (!silent) toast(`读取小程序清单失败：${err.message}`, 'error');
    state.data = { apps: [], invalid: [], reportedAt: 0, cached: false, online: !!dev.online };
    render(container);
  } finally {
    state.loading = false;
  }
}

function fieldNode(param, bag, onChange) {
  const wrap = el('div', { class: 'app-field' }, [
    el('label', {
      class: 'app-field-label',
      html: `${escapeText(param.label)}${param.required ? ' <span class="app-req">*</span>' : ''}`,
    }),
  ]);
  if (param.type === 'choice') {
    const sel = el('select', { class: 'app-input' });
    for (const opt of param.options || []) {
      sel.appendChild(el('option', { value: opt, text: opt, selected: bag[param.id] === opt ? 'selected' : null }));
    }
    sel.onchange = () => {
      bag[param.id] = sel.value;
      onChange();
    };
    wrap.appendChild(sel);
  } else {
    const input = el('input', {
      class: 'app-input',
      type: param.type === 'secret' ? 'password' : 'text',
      value: bag[param.id] ?? '',
      placeholder: param.placeholder || '',
      autocomplete: param.type === 'secret' ? 'new-password' : 'off',
    });
    input.setAttribute('data-param', param.id);
    input.oninput = () => {
      bag[param.id] = input.value;
    };
    wrap.appendChild(input);
  }
  if (param.hint) wrap.appendChild(el('div', { class: 'app-field-hint', text: param.hint }));
  return wrap;
}

function escapeText(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function validate(app, bag, host) {
  const missing = visibleParams(app, bag).filter((p) => p.required && !String(bag[p.id] ?? '').trim());
  host.querySelectorAll('.app-input').forEach((n) => n.classList.remove('invalid'));
  if (!missing.length) return true;
  for (const p of missing) {
    const node = host.querySelector(`[data-param="${p.id}"]`);
    if (node) node.classList.add('invalid');
  }
  toast(`请填写：${missing.map((p) => p.label).join('、')}`, 'error');
  return false;
}

async function run(container, app, bag) {
  const dev = store.selectedDevice();
  if (!dev) return;
  // 只发送当前可见的参数：条件隐藏的项不传，空值不传
  const payload = {};
  for (const p of visibleParams(app, bag)) {
    const v = bag[p.id];
    if (v !== undefined && v !== null && String(v) !== '') payload[p.id] = String(v);
  }
  state.running.add(app.id);
  render(container);
  try {
    const res = await apiRequest(`/api/devices/${dev.deviceId}/apps/${encodeURIComponent(app.id)}/run`, {
      method: 'POST',
      body: JSON.stringify({ params: payload }),
    });
    state.runs.unshift({
      id: `${app.id}-${Date.now()}`,
      app,
      params: payload,
      data: res.data,
      at: Date.now(),
    });
    state.runs = state.runs.slice(0, 6);
    toast(`「${app.name}」运行完成${res.data?.exitCode === 0 ? '' : `（退出码 ${res.data?.exitCode}）`}`, res.data?.exitCode === 0 ? 'info' : 'error');
  } catch (err) {
    state.runs.unshift({
      id: `${app.id}-${Date.now()}`,
      app,
      params: payload,
      error: { code: err.code || 'E_INTERNAL', msg: err.message },
      at: Date.now(),
    });
    state.runs = state.runs.slice(0, 6);
    toast(`「${app.name}」运行失败：${err.message}`, 'error');
  } finally {
    state.running.delete(app.id);
    render(container);
  }
}

function appCard(container, app, devOnline) {
  const card = el('div', { class: `app-card${devOnline ? '' : ' offline'}` });
  const head = el('div', { class: 'app-card-head' }, [
    el('span', { class: 'app-card-icon', text: app.icon || '🧩' }),
    el('div', { class: 'app-card-titles' }, [
      el('div', { class: 'app-card-name' }, [
        document.createTextNode(app.name),
        app.version ? el('span', { class: 'tag', text: `v${app.version}` }) : '',
        app.artifacts?.enabled ? el('span', { class: 'tag tag-artifact', text: COPY.appArtifactBadge }) : '',
        app.confirm ? el('span', { class: 'tag tag-exec', text: '需确认' }) : '',
      ]),
      el('div', { class: 'app-card-desc', text: app.description || '' }),
    ]),
  ]);
  card.appendChild(head);

  // 参数直接亮在卡片里，不藏在「运行」后面
  const bag = state.formOpen.get(app.id)?.params || defaultsOf(app);
  const form = el('div', { class: 'app-card-form' });
  for (const p of visibleParams(app, bag)) {
    form.appendChild(
      fieldNode(p, bag, () => {
        state.formOpen.set(app.id, { params: bag });
        render(container);
      })
    );
  }
  if (form.children.length) card.appendChild(form);
  else card.appendChild(el('div', { class: 'app-card-noparam', text: '无参数' }));

  const foot = el('div', { class: 'app-card-foot' }, [
    el('span', {
      class: 'app-card-meta',
      text: `${(app.params || []).length} 个参数 · 超时 ${app.timeoutSec >= 3600 ? app.timeoutSec / 3600 + ' 小时' : app.timeoutSec + ' 秒'}`,
    }),
  ]);
  const isRunning = state.running.has(app.id);
  const btn = el('button', {
    class: 'btn btn-primary small',
    text: isRunning ? '运行中…' : (app.params || []).length ? '运行' : '一键运行',
    disabled: !devOnline || isRunning ? 'disabled' : null,
    type: 'button',
  });
  btn.onclick = () => {
    if (!devOnline) return;
    if (!validate(app, bag, card)) return;
    if (app.confirm) {
      const ok = window.confirm(`确认运行「${app.name}」？\n\n它会在目标机器上执行本机脚本，可能改动文件或产物。`);
      if (!ok) return;
    }
    state.formOpen.set(app.id, { params: bag });
    run(container, app, bag);
  };
  foot.appendChild(btn);
  card.appendChild(foot);
  return card;
}

function openArtifactLightbox(url) {
  const box = document.getElementById('v2-lightbox');
  const img = document.getElementById('v2-lightbox-img');
  if (!box || !img) return;
  img.src = url;
  box.classList.remove('hidden');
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

function renderArtifactBox(artifact, deviceId) {
  const box = el('div', { class: 'app-artifact-box' });
  const isImage = ARTIFACT_IMAGE_RE.test(artifact.filename || '');

  if (isImage && previewUrlProvider && artifact.transferId) {
    const thumbWrap = el('div', { class: 'app-artifact-preview' });
    const placeholder = el('div', { class: 'muted small-text', text: COPY.appArtifactPreviewLoading });
    thumbWrap.appendChild(placeholder);
    box.appendChild(thumbWrap);
    const fakeMsg = {
      msgId: artifact.msgId || `art-${artifact.transferId}`,
      deviceId,
      kind: 'file',
      data: { transferId: artifact.transferId, filename: artifact.filename },
    };
    previewUrlProvider(fakeMsg)
      .then((url) => {
        if (!url) throw new Error('no url');
        const img = el('img', { class: 'app-artifact-img', alt: artifact.filename || '产物图片' });
        img.src = url;
        img.onclick = () => openArtifactLightbox(url);
        img.onerror = () => {
          placeholder.textContent = COPY.appArtifactPreviewFailed;
          if (img.parentNode === thumbWrap) thumbWrap.replaceChild(placeholder, img);
        };
        thumbWrap.replaceChild(img, placeholder);
      })
      .catch(() => {
        placeholder.textContent = COPY.appArtifactPreviewFailed;
      });
  }

  const meta = el('div', { class: 'app-artifact-meta' }, [
    el('span', { class: 'app-artifact-name', text: `${isImage ? '🖼️' : '📎'} ${artifact.filename || 'artifact'}` }),
    el('span', { class: 'muted small-text', text: fmtBytes(artifact.size || 0) }),
    artifact.sentToChat ? el('span', { class: 'tag', text: COPY.appArtifactSentToChat }) : '',
  ]);
  if (saveArtifactHandler && artifact.transferId) {
    const saveBtn = el('button', {
      class: 'btn btn-secondary small app-artifact-save',
      type: 'button',
      text: COPY.appArtifactSave,
      onclick: () => saveArtifactHandler({ transferId: artifact.transferId, filename: artifact.filename }),
    });
    meta.appendChild(saveBtn);
  }
  box.appendChild(meta);
  return box;
}

function runResultCard(rec) {
  if (rec.error) {
    const box = el('div', { class: 'app-run-card error' });
    box.appendChild(
      el('div', { class: 'app-run-head' }, [
        el('span', { class: 'app-run-icon', text: '✗' }),
        el('span', { class: 'app-run-name', text: rec.app.name }),
        el('span', { class: 'tag tag-offline', text: rec.error.code }),
        el('span', { class: 'app-run-time', text: fmtTime(rec.at) }),
      ])
    );
    box.appendChild(el('pre', { class: 'app-run-pre', text: rec.error.msg }));
    return box;
  }
  // 复用聊天里的 exec 卡片：数据结构一致，不重复实现渲染
  const msg = {
    msgId: rec.id,
    kind: 'exec',
    ts: rec.at,
    status: rec.data?.timedOut ? 'timeout' : rec.data?.exitCode === 0 ? 'done' : 'error',
    data: {
      shell: 'app',
      script: rec.app.name,
      appId: rec.app.id,
      appName: rec.app.name,
      exitCode: rec.data?.exitCode,
      durationMs: rec.data?.durationMs,
      timedOut: !!rec.data?.timedOut,
      stdout: rec.data?.stdout || '',
      stderr: rec.data?.stderr || '',
      stdoutTruncated: !!rec.data?.stdoutTruncated,
      stderrTruncated: !!rec.data?.stderrTruncated,
      paramsEcho: rec.data?.paramsEcho || rec.params,
    },
  };
  const wrap = el('div', { class: 'app-run-card' });
  if (Object.keys(rec.params || {}).length) {
    wrap.appendChild(
      el('div', {
        class: 'app-run-params mono-text',
        text: Object.entries(rec.params).map(([k, v]) => `${k}=${v}`).join('  '),
      })
    );
  }
  if (rec.data?.artifact) {
    wrap.appendChild(renderArtifactBox(rec.data.artifact, state.deviceId));
  } else if (rec.data?.artifactError) {
    wrap.appendChild(
      el('div', {
        class: 'app-artifact-err small-text',
        text: `产物回传未完成：${rec.data.artifactError.msg || rec.data.artifactError.code || '未知原因'}`,
      })
    );
  }
  wrap.appendChild(renderExecCard(msg, { compact: true }));
  return wrap;
}

function render(container) {
  if (!container) return;
  const dev = store.selectedDevice();
  const data = state.data;
  container.querySelector('#apps-list').innerHTML = '';
  container.querySelector('#apps-runs').innerHTML = '';

  const meta = container.querySelector('#apps-meta');
  const hint = container.querySelector('#apps-hint');
  const list = container.querySelector('#apps-list');
  const runsBox = container.querySelector('#apps-runs');

  if (!dev) {
    meta.textContent = '';
    hint.textContent = '先选择一台设备。';
    return;
  }

  const online = !!(data?.online ?? dev.online);
  const apps = data?.apps || [];
  meta.textContent = apps.length
    ? `${apps.length} 个 · ${online ? '清单实时' : `上次在线 ${data?.reportedAt ? new Date(data.reportedAt).toLocaleString('zh-CN') : '未知'}`}`
    : '';

  if (data?.cached && !online && apps.length) {
    hint.textContent = '设备当前离线，显示的是它上次上报的清单；点运行会被拒绝。';
  } else if (!apps.length) {
    hint.textContent = `这台设备还没有注册小程序：把带 manifest.json 和 run.ps1 的目录放进它的 apps 目录，重连后自动出现。`;
  } else if (data?.invalid?.length) {
    hint.textContent = `${data.invalid.length} 个目录未能识别（${data.invalid.map((i) => `${i.dir}: ${i.reason}`).join('；')}）`;
  } else {
    hint.textContent = '';
  }

  for (const app of apps) list.appendChild(appCard(container, app, online));

  if (!state.runs.length) {
    runsBox.appendChild(el('div', { class: 'muted small-text', text: '还没有运行记录。' }));
  } else {
    for (const rec of state.runs) runsBox.appendChild(runResultCard(rec));
  }
}

/** 挂载一次：切换设备或点刷新时重新拉取（手动点刷新触发设备重扫） */
export function mountAppsView() {
  const container = document.getElementById('apps-view');
  if (!container || container.dataset.bound === '1') return;
  container.dataset.bound = '1';
  container.querySelector('#apps-refresh').onclick = () => load(container, { refresh: true });
}

export async function renderAppsView() {
  const container = document.getElementById('apps-view');
  if (!container) return;
  const dev = store.selectedDevice();
  if (!dev) return;
  if (state.deviceId !== dev.deviceId) {
    state.data = null;
    state.formOpen.clear();
    state.runs = [];
    await load(container);
    return;
  }
  render(container);
  // 每次进入都静默刷新一次：设备可能刚上线，清单变了
  await load(container, { silent: true });
}
