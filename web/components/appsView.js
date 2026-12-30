import * as store from '../store.js';
import { COPY, el, fmtBytes, fmtTime, segmentedTabs, toast } from './ui.js';
import { renderExecCard } from './execCard.js';

const ARTIFACT_IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp|avif)$/i;

const CAP_LABELS = {
  'artifacts.upload': '回传文件',
  'desktop.capture': '屏幕采集',
  'desktop.input': '键鼠输入',
  'stream.duplex': '实时流',
  'webrtc.signal': 'WebRTC 直连',
  pty: '交互终端',
  'system.inspect': '系统观测',
};

/**
 * 设备小程序与工具市场视图（PRD 12-12-device-apps + Phase 1/2/3）
 *
 * - 「已安装」：设备已注册/已安装的插件，含参数运行、产物预览、交互式控制台入口及停用/启用/卸载
 * - 「工具市场」：服务端内置插件目录，本机可直接一键安装/更新，跨设备可发起安装申请由目标设备本机审批
 */

let apiRequest = null;
let previewUrlProvider = null;
let saveArtifactHandler = null;
let openPluginUiHandler = null;

export function initAppsView({ api, getPreviewUrl, onSaveArtifact, onOpenPluginUi } = {}) {
  apiRequest = api;
  previewUrlProvider = getPreviewUrl || null;
  saveArtifactHandler = onSaveArtifact || null;
  openPluginUiHandler = onOpenPluginUi || null;
}

const state = {
  deviceId: null,
  tab: 'installed', // 'installed' | 'market'
  autoTabPicked: false,
  data: null, // { apps, invalid, reportedAt, cached, online }
  catalog: null, // { items, isOwnDevice, pendingRequests }
  loading: false,
  busyIds: new Set(),
  formOpen: new Map(), // appId -> { params: {...} }
  running: new Set(), // appId
  runs: [], // 最近运行（内存，最多 6 条）
};

export function resetAppsView() {
  state.deviceId = null;
  state.autoTabPicked = false;
  state.data = null;
  state.catalog = null;
  state.busyIds.clear();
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

function visibleParams(app, bag) {
  return (app.params || []).filter((p) => {
    if (!p.showIf) return true;
    return String(bag[p.showIf.id] ?? '') === String(p.showIf.equals);
  });
}

function escapeText(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function load(container, { silent = false, refresh = false } = {}) {
  const dev = store.selectedDevice();
  if (!dev) return;
  if (state.loading) return;
  state.loading = true;
  try {
    const qs = refresh ? '?refresh=1' : '';
    const [appsRes, catRes] = await Promise.all([
      apiRequest(`/api/devices/${encodeURIComponent(dev.deviceId)}/apps${qs}`),
      apiRequest(`/api/apps/catalog?deviceId=${encodeURIComponent(dev.deviceId)}`).catch(() => null),
    ]);
    state.deviceId = dev.deviceId;
    state.data = appsRes.data;
    if (catRes?.ok) state.catalog = catRes.data;
    // 体验纠偏：切到新设备首次加载时，若已安装为 0 且工具市场有插件，自动打开「工具市场」页签；
    // 选定一次后不再因安装/刷新强行把用户拽回另一页签。
    if (!refresh && !state.autoTabPicked) {
      const installedCount = (appsRes.data?.apps || []).length;
      const marketCount = (state.catalog?.items || []).length;
      state.tab = installedCount === 0 && marketCount > 0 ? 'market' : 'installed';
      state.autoTabPicked = true;
    }
    render(container);
    if (refresh && !silent && appsRes.data?.online) {
      toast(appsRes.data.refreshed ? COPY.appRefreshDone : COPY.appRefreshFallback, 'info');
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
  const payload = {};
  for (const p of visibleParams(app, bag)) {
    const v = bag[p.id];
    if (v !== undefined && v !== null && String(v) !== '') payload[p.id] = String(v);
  }
  state.running.add(app.id);
  render(container);
  try {
    const res = await apiRequest(`/api/devices/${encodeURIComponent(dev.deviceId)}/apps/${encodeURIComponent(app.id)}/run`, {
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
    toast(
      `「${app.name}」运行完成${res.data?.exitCode === 0 ? '' : `（退出码 ${res.data?.exitCode}）`}`,
      res.data?.exitCode === 0 ? 'info' : 'error'
    );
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

async function withBusy(container, key, fn) {
  if (state.busyIds.has(key)) return;
  state.busyIds.add(key);
  render(container);
  try {
    await fn();
  } finally {
    state.busyIds.delete(key);
    await load(container, { silent: true });
  }
}

async function installPlugin(container, pluginId, name) {
  const dev = store.selectedDevice();
  if (!dev) return;
  await withBusy(container, `install:${pluginId}`, async () => {
    try {
      await apiRequest(`/api/devices/${encodeURIComponent(dev.deviceId)}/apps/install`, {
        method: 'POST',
        body: JSON.stringify({ pluginId }),
      });
      toast(`「${name}」已安装到本机`, 'info');
    } catch (err) {
      toast(`安装失败：${err.message}`, 'error');
    }
  });
}

async function requestInstallPlugin(container, pluginId, name) {
  const dev = store.selectedDevice();
  if (!dev) return;
  await withBusy(container, `req:${pluginId}`, async () => {
    try {
      await apiRequest(`/api/devices/${encodeURIComponent(dev.deviceId)}/apps/install-requests`, {
        method: 'POST',
        body: JSON.stringify({ pluginId }),
      });
      toast(`已向设备发起「${name}」安装申请，等待该设备本机确认`, 'info');
    } catch (err) {
      toast(`发起申请失败：${err.message}`, 'error');
    }
  });
}

async function resolveInstallRequest(container, requestId, action, name) {
  const dev = store.selectedDevice();
  if (!dev) return;
  await withBusy(container, `req:${requestId}`, async () => {
    try {
      await apiRequest(
        `/api/devices/${encodeURIComponent(dev.deviceId)}/apps/install-requests/${encodeURIComponent(requestId)}/${action}`,
        { method: 'POST', body: JSON.stringify({}) }
      );
      toast(action === 'approve' ? `已同意并安装「${name}」` : `已拒绝「${name}」的安装申请`, 'info');
    } catch (err) {
      toast(`处理申请失败：${err.message}`, 'error');
    }
  });
}

async function togglePluginState(container, app, enabled) {
  const dev = store.selectedDevice();
  if (!dev) return;
  await withBusy(container, `state:${app.id}`, async () => {
    try {
      await apiRequest(`/api/devices/${encodeURIComponent(dev.deviceId)}/apps/${encodeURIComponent(app.id)}/state`, {
        method: 'POST',
        body: JSON.stringify({ enabled }),
      });
      toast(`「${app.name}」已${enabled ? '启用' : '停用'}`, 'info');
    } catch (err) {
      toast(`操作失败：${err.message}`, 'error');
    }
  });
}

async function uninstallPlugin(container, app) {
  const dev = store.selectedDevice();
  if (!dev) return;
  if (!window.confirm(`确认从该设备卸载插件「${app.name}」？\n\n插件目录与配置将被清理，随时可从工具市场重新安装。`)) return;
  await withBusy(container, `rm:${app.id}`, async () => {
    try {
      await apiRequest(`/api/devices/${encodeURIComponent(dev.deviceId)}/apps/${encodeURIComponent(app.id)}`, {
        method: 'DELETE',
      });
      toast(`「${app.name}」已卸载`, 'info');
    } catch (err) {
      toast(`卸载失败：${err.message}`, 'error');
    }
  });
}

function appCard(container, app, devOnline) {
  const disabled = app.enabled === false;
  const isOwn = !!state.catalog?.isOwnDevice;
  const canTighten = isOwn || !!store.state.isAdmin;
  const card = el('div', { class: `app-card${devOnline ? '' : ' offline'}${disabled ? ' disabled-app' : ''}` });
  const head = el('div', { class: 'app-card-head' }, [
    el('span', { class: 'app-card-icon', text: app.icon || '🧩' }),
    el('div', { class: 'app-card-titles' }, [
      el('div', { class: 'app-card-name' }, [
        document.createTextNode(app.name),
        app.version ? el('span', { class: 'tag', text: `v${app.version}` }) : '',
        disabled ? el('span', { class: 'tag tag-offline', text: COPY.appStatusDisabled }) : '',
        app.artifacts?.enabled ? el('span', { class: 'tag tag-artifact', text: COPY.appArtifactBadge }) : '',
        app.ui ? el('span', { class: 'tag tag-artifact', text: '交互界面' }) : '',
        app.confirm ? el('span', { class: 'tag tag-exec', text: '需确认' }) : '',
      ]),
      el('div', { class: 'app-card-desc', text: app.description || '' }),
    ]),
  ]);
  card.appendChild(head);

  const bag = state.formOpen.get(app.id)?.params || defaultsOf(app);
  if (!app.ui) {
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
  }

  const manage = el('div', { class: 'app-card-manage' });
  if (devOnline && disabled && isOwn) {
    manage.appendChild(
      el('button', {
        class: 'btn btn-subtle small app-btn-manage',
        type: 'button',
        text: COPY.appEnableBtn,
        onclick: () => togglePluginState(container, app, true),
      })
    );
  } else if (devOnline && !disabled && canTighten) {
    manage.appendChild(
      el('button', {
        class: 'btn btn-subtle small app-btn-manage',
        type: 'button',
        text: COPY.appDisableBtn,
        onclick: () => togglePluginState(container, app, false),
      })
    );
  }
  if (devOnline && app.managed && canTighten) {
    manage.appendChild(
      el('button', {
        class: 'btn btn-subtle small app-btn-manage app-btn-danger',
        type: 'button',
        text: COPY.appUninstallBtn,
        onclick: () => uninstallPlugin(container, app),
      })
    );
  }

  const actions = el('div', { class: 'app-card-actions' }, [manage]);
  const foot = el('div', { class: 'app-card-foot' }, [
    el('span', {
      class: 'app-card-meta',
      text: app.ui
        ? `独立进程 · ${app.runtime || 'worker'}`
        : `${(app.params || []).length} 个参数 · 超时 ${app.timeoutSec >= 3600 ? app.timeoutSec / 3600 + ' 小时' : app.timeoutSec + ' 秒'}`,
    }),
    actions,
  ]);

  if (app.ui && openPluginUiHandler) {
    const openBtn = el('button', {
      class: 'btn btn-primary small app-btn-primary',
      text: COPY.appOpenUiBtn,
      disabled: !devOnline || disabled ? 'disabled' : null,
      type: 'button',
      onclick: () => {
        if (!devOnline || disabled) return;
        const dev = store.selectedDevice();
        if (dev) openPluginUiHandler({ device: dev, app });
      },
    });
    actions.appendChild(openBtn);
  } else {
    const isRunning = state.running.has(app.id);
    const btn = el('button', {
      class: 'btn btn-primary small app-btn-primary',
      text: isRunning ? '运行中…' : (app.params || []).length ? '运行' : '一键运行',
      disabled: !devOnline || disabled || isRunning ? 'disabled' : null,
      type: 'button',
    });
    btn.onclick = () => {
      if (!devOnline || disabled) return;
      if (!validate(app, bag, card)) return;
      if (app.confirm) {
        const ok = window.confirm(`确认运行「${app.name}」？\n\n它会在目标机器上执行本机脚本，可能改动文件或产物。`);
        if (!ok) return;
      }
      state.formOpen.set(app.id, { params: bag });
      run(container, app, bag);
    };
    actions.appendChild(btn);
  }

  card.appendChild(foot);
  return card;
}

function marketCard(container, item, devOnline, isOwn) {
  const card = el('div', { class: `app-card${devOnline && item.compatible ? '' : ' offline'}` });
  card.appendChild(
    el('div', { class: 'app-card-head' }, [
      el('span', { class: 'app-card-icon', text: item.icon || '🧩' }),
      el('div', { class: 'app-card-titles' }, [
        el('div', { class: 'app-card-name' }, [
          document.createTextNode(item.name),
          el('span', { class: 'tag', text: `v${item.version}` }),
          item.installStatus === 'installed' ? el('span', { class: 'tag tag-artifact', text: '已安装' }) : '',
          item.installStatus === 'disabled' ? el('span', { class: 'tag tag-offline', text: COPY.appStatusDisabled }) : '',
          !item.compatible ? el('span', { class: 'tag tag-offline', text: '平台不兼容' }) : '',
        ]),
        el('div', { class: 'app-card-desc', text: item.description || '' }),
      ]),
    ])
  );

  if (item.capabilities?.length) {
    const caps = el('div', { class: 'app-card-caps' });
    for (const c of item.capabilities) {
      caps.appendChild(el('span', { class: 'tag', text: CAP_LABELS[c] || c }));
    }
    card.appendChild(caps);
  }

  const actions = el('div', { class: 'app-card-actions' });
  const foot = el('div', { class: 'app-card-foot' }, [
    el('span', {
      class: 'app-card-meta',
      text: `${fmtBytes(item.bundleBytes)} · SHA256 ${String(item.bundleSha256 || '').slice(0, 8)}`,
    }),
    actions,
  ]);

  const busy = state.busyIds.has(`install:${item.id}`) || state.busyIds.has(`req:${item.id}`);
  if (isOwn) {
    const label = busy
      ? '处理中…'
      : item.installStatus === 'update_available'
        ? COPY.appUpdateBtn
        : item.installStatus === 'installed'
          ? '重装'
          : COPY.appInstallBtn;
    actions.appendChild(
      el('button', {
        class: `btn ${item.installStatus === 'installed' ? 'btn-secondary' : 'btn-primary'} small app-btn-primary`,
        type: 'button',
        text: label,
        disabled: !devOnline || !item.compatible || busy ? 'disabled' : null,
        onclick: () => installPlugin(container, item.id, item.name),
      })
    );
  } else {
    const hasPending = !!item.pendingRequest;
    actions.appendChild(
      el('button', {
        class: 'btn btn-secondary small app-btn-primary',
        type: 'button',
        text: busy ? '提交中…' : hasPending ? COPY.appRequestPending : COPY.appRequestInstallBtn,
        disabled: !item.compatible || busy || hasPending || item.installStatus === 'installed' ? 'disabled' : null,
        onclick: () => requestInstallPlugin(container, item.id, item.name),
      })
    );
  }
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
    meta.appendChild(
      el('button', {
        class: 'btn btn-secondary small app-artifact-save',
        type: 'button',
        text: COPY.appArtifactSave,
        onclick: () => saveArtifactHandler({ transferId: artifact.transferId, filename: artifact.filename }),
      })
    );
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

async function restartAgent(container) {
  const dev = store.selectedDevice();
  if (!dev) return;
  if (!window.confirm(`确认重启「${dev.label}」的 AnyDoorAgent 服务并检查更新？\n\n连接会短暂断开约 5–10 秒，随后自动重连。`)) return;
  const btn = container.querySelector('#apps-restart-agent');
  if (btn) btn.disabled = true;
  try {
    const res = await apiRequest(`/api/devices/${encodeURIComponent(dev.deviceId)}/agent/restart`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    const d = res?.data || {};
    if (d.restarting === false) {
      toast(d.msg || '当前运行模式不支持自动重启服务', 'info');
    } else {
      toast(d.msg || `已触发「${dev.label}」重启并检查更新，约 8 秒后自动刷新…`, 'info');
      setTimeout(() => load(container, { refresh: true, silent: true }), 9000);
    }
  } catch (err) {
    toast(`重启更新失败：${err.message}`, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function render(container) {
  if (!container) return;
  const dev = store.selectedDevice();
  const data = state.data;
  const tabsHost = container.querySelector('#apps-tabs-host');
  const reqHost = container.querySelector('#apps-requests');
  const meta = container.querySelector('#apps-meta');
  const hint = container.querySelector('#apps-hint');
  const list = container.querySelector('#apps-list');
  const runsWrap = container.querySelector('#apps-runs-wrap');
  const runsBox = container.querySelector('#apps-runs');

  list.innerHTML = '';
  runsBox.innerHTML = '';

  if (tabsHost) {
    tabsHost.innerHTML = '';
    const marketCount = state.catalog?.items?.length || 0;
    const instCount = data?.apps?.length || 0;
    tabsHost.appendChild(
      segmentedTabs(
        [
          { value: 'installed', label: `${COPY.appTabInstalled} (${instCount})` },
          { value: 'market', label: `${COPY.appTabMarket}${marketCount ? ` (${marketCount})` : ''}` },
        ],
        state.tab,
        (next) => {
          if (!next) return;
          state.tab = next;
          state.autoTabPicked = true;
          render(container);
        }
      )
    );
  }

  if (!dev) {
    meta.textContent = '';
    hint.textContent = COPY.pickDevice;
    reqHost?.classList.add('hidden');
    return;
  }

  const online = !!(data?.online ?? dev.online);
  const apps = data?.apps || [];
  const isOwn = !!state.catalog?.isOwnDevice;
  const pendingReqs = state.catalog?.pendingRequests || [];
  const supportsApps = data?.reportedAt > 0 || data?.refreshed === true || apps.length > 0;
  const restartBtn = container.querySelector('#apps-restart-agent');
  if (restartBtn) {
    const canRestart = online && dev.deviceKind !== 'mobile' && (isOwn || !!store.state.isAdmin);
    restartBtn.classList.toggle('hidden', !canRestart);
  }

  // 本机待审批的安装申请横幅（设备主权）
  if (reqHost) {
    reqHost.innerHTML = '';
    if (pendingReqs.length) {
      reqHost.classList.remove('hidden');
      for (const r of pendingReqs) {
        const banner = el('div', { class: 'app-req-banner' }, [
          el('span', {
            text: `📩 ${r.requestedBy} 建议在这台设备安装「${r.pluginName}」(v${r.version})${isOwn ? ' — 请本机确认' : ' — 等待目标设备本机确认'}`,
          }),
        ]);
        const actions = el('div', { class: 'app-req-actions' });
        if (isOwn) {
          actions.appendChild(
            el('button', {
              class: 'btn btn-primary small',
              type: 'button',
              text: '同意并安装',
              disabled: !online ? 'disabled' : null,
              onclick: () => resolveInstallRequest(container, r.requestId, 'approve', r.pluginName),
            })
          );
        }
        if (isOwn || store.state.isAdmin) {
          actions.appendChild(
            el('button', {
              class: 'btn btn-ghost small',
              type: 'button',
              text: '拒绝',
              onclick: () => resolveInstallRequest(container, r.requestId, 'deny', r.pluginName),
            })
          );
        }
        banner.appendChild(actions);
        reqHost.appendChild(banner);
      }
    } else {
      reqHost.classList.add('hidden');
    }
  }

  if (state.tab === 'market') {
    const items = state.catalog?.items || [];
    meta.textContent = isOwn ? '本机模式 · 可直接安装' : '远端视角 · 需由目标设备本机确认安装';
    if (online && !supportsApps) {
      hint.textContent = '⚠️ 该设备当前运行旧版组件，尚未上报插件能力；待其自动更新或升级至新版 Agent（>= 0.2.0）后即可直接安装与运行。';
    } else {
      hint.textContent = items.length
        ? '每个设备独立决定是否安装插件；插件在设备独立沙箱中运行，不影响核心收发功能。'
        : '工具市场暂无可用插件。';
    }
    for (const item of items) list.appendChild(marketCard(container, item, online, isOwn));
    if (runsWrap) runsWrap.classList.add('hidden');
    return;
  }

  if (runsWrap) runsWrap.classList.remove('hidden');
  meta.textContent = apps.length
    ? `${apps.length} 个 · ${online ? '清单实时' : `上次在线 ${data?.reportedAt ? new Date(data.reportedAt).toLocaleString('zh-CN') : '未知'}`}`
    : '';

  if (data?.cached && !online && apps.length) {
    hint.textContent = '设备当前离线，显示的是它上次上报的清单；点运行会被拒绝。';
  } else if (!apps.length) {
    hint.textContent = online && !supportsApps
      ? '⚠️ 该设备当前运行旧版组件（尚未升级插件运行时），请先升级该设备 Agent 后再到「工具市场」安装插件。'
      : '这台设备还没有安装插件：切到「工具市场」挑选安装，或把自定义目录放进本机 apps 目录。';
    if ((state.catalog?.items || []).length > 0) {
      list.appendChild(
        el('div', { class: 'app-card' }, [
          el('div', { class: 'app-card-head' }, [
            el('span', { class: 'app-card-icon', text: '🏪' }),
            el('div', { class: 'app-card-titles' }, [
              el('div', { class: 'app-card-name', text: `工具市场有 ${state.catalog.items.length} 个官方插件可用` }),
              el('div', { class: 'app-card-desc', text: '含一键截图、设备脉搏、远程终端、轻量看屏与高阶远程桌面，可按需安装到本机。' }),
            ]),
          ]),
          el('div', { class: 'app-card-foot' }, [
            el('button', {
              class: 'btn btn-primary small',
              type: 'button',
              text: `去工具市场 (${state.catalog.items.length})`,
              onclick: () => {
                state.tab = 'market';
                state.autoTabPicked = true;
                render(container);
              },
            }),
          ]),
        ])
      );
    }
  } else if (data?.invalid?.length) {
    hint.textContent = `${data.invalid.length} 个目录未能识别（${data.invalid.map((i) => `${i.dir}: ${i.reason}`).join('；')}）`;
  } else {
    hint.textContent = '';
  }

  for (const app of apps) list.appendChild(appCard(container, app, online));

  if (!state.runs.length) {
    runsBox.appendChild(el('div', { class: 'app-runs-empty muted small-text', text: '还没有运行记录，点击插件上的「运行」或「打开控制台」后会在此留痕。' }));
  } else {
    for (const rec of state.runs) runsBox.appendChild(runResultCard(rec));
  }
}

export function mountAppsView() {
  const container = document.getElementById('apps-view');
  if (!container || container.dataset.bound === '1') return;
  container.dataset.bound = '1';
  container.querySelector('#apps-refresh').onclick = () => load(container, { refresh: true });
  const restartBtn = container.querySelector('#apps-restart-agent');
  if (restartBtn) restartBtn.onclick = () => restartAgent(container);
}

export async function renderAppsView() {
  const container = document.getElementById('apps-view');
  if (!container) return;
  const dev = store.selectedDevice();
  if (!dev) return;
  if (state.deviceId !== dev.deviceId) {
    state.data = null;
    state.catalog = null;
    state.autoTabPicked = false;
    state.formOpen.clear();
    state.runs = [];
    await load(container);
    return;
  }
  render(container);
  await load(container, { silent: true });
}

export function onAppsChangedEvent(deviceId) {
  const container = document.getElementById('apps-view');
  if (!container || container.classList.contains('hidden')) return;
  if (store.state.selectedDeviceId === deviceId) {
    load(container, { silent: true });
  }
}
