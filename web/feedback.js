/**
 * 建议与反馈弹窗（Web 手动提建议 + 拖拽 / Ctrl+V 复制粘贴图片与文件）
 *
 * 设计要点：
 *  - 两个标签页：「✏️ 提建议」|「📋 已提交」；
 *  - 支持三种加附件方式：拖拽到虚线区 / 弹窗内任意位置 Ctrl+V 粘贴截图或文件 / 点击文件选择器；
 *  - 弹窗打开期间在捕获阶段拦截带文件的 paste 事件（preventDefault + stopPropagation），
 *    避免背景聊天区的 document 级 paste 监听器把粘贴的截图误发到设备聊天里；
 *  - 零第三方依赖，DOM 全部走 ui.js 的 el() + text（防 XSS），图片预览 URL 关闭时自动 revoke。
 */

import { COPY, copyButton, el, emptyState, fmtBytes, fmtDateTime, pill, segmentedTabs, toast } from './components/ui.js';

const OVERLAY_ID = 'feedback-overlay';
const BODY_ID = 'feedback-body';

const MAX_FILES = 10;
const MAX_FILE_BYTES = 20 * 1024 * 1024;

export const CATEGORIES = [
  { value: 'suggestion', label: '💡 功能建议' },
  { value: 'bug', label: '🐛 问题反馈' },
  { value: 'question', label: '❓ 使用疑问' },
  { value: 'other', label: '📝 其他' },
];

const CATEGORY_MAP = new Map(CATEGORIES.map((c) => [c.value, c.label]));

const IMAGE_MIME_RE = /^image\/(png|jpeg|gif|webp|bmp|avif)$/i;
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|avif)$/i;

function isPreviewableImage(file) {
  return IMAGE_MIME_RE.test(file?.type || '') || IMAGE_EXT_RE.test(file?.name || '');
}

function makePastedFilename(file, index = 0) {
  const existing = String(file?.name || '').trim();
  if (existing && existing.toLowerCase() !== 'image.png' && existing.toLowerCase() !== 'blob') {
    return existing;
  }
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const mime = String(file?.type || '').toLowerCase();
  const ext = mime.includes('jpeg') ? 'jpg'
    : mime.includes('gif') ? 'gif'
    : mime.includes('webp') ? 'webp'
    : mime.includes('png') ? 'png'
    : 'bin';
  const suffix = index > 0 ? `-${index + 1}` : '';
  return `pasted-${ext === 'bin' ? 'file' : 'image'}-${stamp}${suffix}.${ext}`;
}

function buildAiSummary(fb) {
  const lines = [
    `# AnyDoor 建议反馈 ${fb.id}`,
    '',
    `- 分类：${CATEGORY_MAP.get(fb.category) || fb.category}`,
    `- 状态：${fb.status === 'resolved' ? '已处理' : '待处理'}`,
    `- 来源：${fb.source === 'cli' ? 'CLI' : 'Web'} · 提交者：${fb.actorLabel || fb.actor || '-'}`,
    `- 时间：${fmtDateTime(fb.ts)}`,
    `- 标题：${fb.title || '-'}`,
    '',
    '## 内容',
    fb.content || '（无正文）',
  ];
  if (fb.attachments?.length) {
    lines.push('', '## 附件');
    for (const a of fb.attachments) {
      lines.push(`- ${a.filename} (${fmtBytes(a.size)}, id=${a.id})`);
    }
    lines.push('', `拉取附件命令：\`ad.mjs feedback show ${fb.id} --download ./tmp/fb-${fb.id}\``);
  }
  return lines.join('\n');
}

let activeCleanup = null;

/**
 * 打开建议与反馈弹窗。
 * @param {{ apiFetch: Function, me: object, onOpen?: Function, onClose?: Function }} opts
 */
export async function openFeedbackDialog({ apiFetch, me = null, onOpen, onClose } = {}) {
  const overlay = document.getElementById(OVERLAY_ID);
  const body = document.getElementById(BODY_ID);
  if (!overlay || !body) return;

  if (activeCleanup) {
    activeCleanup();
    activeCleanup = null;
  }

  const state = {
    tab: 'compose', // compose | list
    category: 'suggestion',
    title: '',
    content: '',
    /** @type {Array<{ key: string, file: File, name: string, isImage: boolean, previewUrl: string }>} */
    pending: [],
    submitting: false,
    submitStage: '',
    items: [],
    loadingList: false,
  };

  function revokeAllPreviews() {
    for (const item of state.pending) {
      if (item.previewUrl) {
        try { URL.revokeObjectURL(item.previewUrl); } catch {}
      }
    }
  }

  function closeSelf() {
    if (activeCleanup) {
      activeCleanup();
      activeCleanup = null;
    }
    if (onClose) onClose(OVERLAY_ID);
    else overlay.classList.add('hidden');
  }

  function addFiles(rawList, { fromPaste = false } = {}) {
    const incoming = Array.from(rawList || []).filter(Boolean);
    if (!incoming.length) return;
    let added = 0;
    for (let i = 0; i < incoming.length; i += 1) {
      const f = incoming[i];
      if (state.pending.length >= MAX_FILES) {
        toast(`单条建议最多添加 ${MAX_FILES} 个附件`, 'error');
        break;
      }
      if (f.size === 0) {
        toast(`已跳过空文件：${f.name || '未命名'}`, 'error');
        continue;
      }
      if (f.size > MAX_FILE_BYTES) {
        toast(`文件过大（上限 20 MB）：${f.name || '未命名'}`, 'error');
        continue;
      }
      const name = fromPaste ? makePastedFilename(f, i) : (f.name || `file-${Date.now()}.bin`);
      const isImage = isPreviewableImage({ name, type: f.type });
      const previewUrl = isImage ? URL.createObjectURL(f) : '';
      state.pending.push({
        key: `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
        file: f,
        name,
        isImage,
        previewUrl,
      });
      added += 1;
    }
    if (added > 0) {
      renderPendingAttachments();
      updateSubmitButton();
      if (fromPaste) toast(`已粘贴 ${added} 个附件`, 'info');
    }
  }

  function removePending(key) {
    const idx = state.pending.findIndex((x) => x.key === key);
    if (idx < 0) return;
    const [removed] = state.pending.splice(idx, 1);
    if (removed?.previewUrl) {
      try { URL.revokeObjectURL(removed.previewUrl); } catch {}
    }
    renderPendingAttachments();
    updateSubmitButton();
  }

  async function loadFeedbacks() {
    state.loadingList = true;
    renderListPane();
    try {
      const res = await apiFetch('/api/feedbacks?limit=50');
      state.items = Array.isArray(res?.items) ? res.items : [];
    } catch (err) {
      toast(`加载建议列表失败：${err.message || err}`, 'error');
    } finally {
      state.loadingList = false;
      renderTabs();
      renderListPane();
    }
  }

  async function submitFeedback() {
    if (state.submitting) return;
    const title = state.title.trim();
    const content = state.content.trim();
    if (!title && !content && state.pending.length === 0) {
      toast('请填写建议内容，或先拖入/粘贴图片与文件', 'error');
      return;
    }
    state.submitting = true;
    state.submitStage = '提交中…';
    updateSubmitButton();
    try {
      const created = await apiFetch('/api/feedbacks', {
        method: 'POST',
        body: JSON.stringify({
          category: state.category,
          title,
          content,
          source: 'web',
          expectAttachments: state.pending.length > 0,
        }),
      });
      const fb = created?.feedback;
      if (!fb?.id) throw new Error('服务端未返回建议编号');

      const total = state.pending.length;
      for (let i = 0; i < total; i += 1) {
        const item = state.pending[i];
        state.submitStage = `上传附件 ${i + 1}/${total}…`;
        updateSubmitButton();
        const resp = await fetch(`/api/feedbacks/${encodeURIComponent(fb.id)}/attachments`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-Content-Type': item.file.type || 'application/octet-stream',
            'X-Filename': encodeURIComponent(item.name),
          },
          body: item.file,
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || data?.ok === false) {
          throw new Error(data?.msg || `上传附件 ${item.name} 失败（HTTP ${resp.status}）`);
        }
      }

      revokeAllPreviews();
      state.title = '';
      state.content = '';
      state.pending = [];
      toast(`建议已提交（${fb.id}）`, 'info');
      state.tab = 'list';
      renderBody();
      await loadFeedbacks();
    } catch (err) {
      toast(`提交失败：${err.message || err}`, 'error');
    } finally {
      state.submitting = false;
      state.submitStage = '';
      updateSubmitButton();
    }
  }

  // ---- DOM 构建 ----
  body.innerHTML = '';
  const tabHost = el('div', { class: 'fb-tabs-host' });
  const composePane = el('div', { class: 'fb-pane' });
  const listPane = el('div', { class: 'fb-pane hidden' });
  body.append(tabHost, composePane, listPane);

  // 提建议表单（只建一次，保留输入焦点与草稿）
  const catRow = el('div', { class: 'fb-cat-row', role: 'radiogroup', 'aria-label': '建议分类' });
  function renderCats() {
    catRow.innerHTML = '';
    for (const c of CATEGORIES) {
      const active = state.category === c.value;
      const btn = el('button', {
        type: 'button',
        class: `fb-cat-btn${active ? ' active' : ''}`,
        text: c.label,
        'data-cat': c.value,
        'aria-pressed': active ? 'true' : 'false',
      });
      btn.onclick = () => {
        state.category = c.value;
        renderCats();
      };
      catRow.appendChild(btn);
    }
  }

  const titleInput = el('input', {
    id: 'fb-title-input',
    class: 'input',
    type: 'text',
    maxlength: '120',
    placeholder: '一句话标题（可选）',
    'aria-label': '建议标题',
  });
  titleInput.oninput = () => {
    state.title = titleInput.value;
    updateSubmitButton();
  };

  const contentInput = el('textarea', {
    id: 'fb-content-input',
    class: 'input fb-textarea',
    rows: '4',
    maxlength: '8000',
    placeholder: '描述你想改进的地方或遇到的问题…（可直接 Ctrl+V 粘贴截图，Ctrl+Enter 快速提交）',
    'aria-label': '建议内容',
  });
  contentInput.oninput = () => {
    state.content = contentInput.value;
    updateSubmitButton();
  };
  contentInput.addEventListener('keydown', (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') {
      ev.preventDefault();
      submitFeedback();
    }
  });

  const fileInput = el('input', {
    id: 'fb-file-input',
    type: 'file',
    multiple: 'multiple',
    class: 'hidden',
    'aria-label': '选择附件文件',
  });
  fileInput.onchange = () => {
    if (fileInput.files?.length) addFiles(fileInput.files, { fromPaste: false });
    fileInput.value = '';
  };

  const dropzone = el('div', {
    id: 'fb-dropzone',
    class: 'fb-dropzone',
    tabindex: '0',
    role: 'button',
    'aria-label': COPY.feedbackDropHint,
  }, [
    el('div', { class: 'fb-dropzone-icon', text: '📎' }),
    el('div', { class: 'fb-dropzone-title', text: COPY.feedbackDropHint }),
    el('div', { class: 'muted small-text', text: `支持多张图片或任意文件 · 单文件上限 20 MB · 最多 ${MAX_FILES} 个` }),
  ]);
  dropzone.onclick = () => fileInput.click();
  dropzone.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      fileInput.click();
    }
  });

  // 拖拽绑定（作用域覆盖整个提建议表单，拖到哪都能接住）
  let dragDepth = 0;
  const hasFiles = (ev) => Array.from(ev.dataTransfer?.types || []).includes('Files');
  const onDragEnter = (ev) => {
    if (!hasFiles(ev)) return;
    ev.preventDefault();
    ev.stopPropagation();
    dragDepth += 1;
    dropzone.classList.add('dragover');
  };
  const onDragOver = (ev) => {
    if (!hasFiles(ev)) return;
    ev.preventDefault();
    ev.stopPropagation();
    ev.dataTransfer.dropEffect = 'copy';
  };
  const onDragLeave = (ev) => {
    if (dragDepth === 0) return;
    ev.preventDefault();
    ev.stopPropagation();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) dropzone.classList.remove('dragover');
  };
  const onDrop = (ev) => {
    if (!hasFiles(ev)) return;
    ev.preventDefault();
    ev.stopPropagation();
    dragDepth = 0;
    dropzone.classList.remove('dragover');
    const files = Array.from(ev.dataTransfer?.files || []);
    if (files.length) addFiles(files, { fromPaste: false });
  };
  composePane.addEventListener('dragenter', onDragEnter);
  composePane.addEventListener('dragover', onDragOver);
  composePane.addEventListener('dragleave', onDragLeave);
  composePane.addEventListener('drop', onDrop);

  // 复制粘贴绑定（捕获阶段：只要弹窗开着且在「提建议」页，拦截含文件的粘贴，不让背景聊天区误发）
  const onCapturePaste = (ev) => {
    if (overlay.classList.contains('hidden')) return;
    if (state.tab !== 'compose') return;
    const items = Array.from(ev.clipboardData?.items || []);
    const files = items
      .filter((it) => it.kind === 'file')
      .map((it) => it.getAsFile())
      .filter(Boolean);
    if (!files.length) return; // 纯文本粘贴走输入框默认行为
    ev.preventDefault();
    ev.stopPropagation();
    addFiles(files, { fromPaste: true });
  };
  document.addEventListener('paste', onCapturePaste, true);

  const pendingMeta = el('div', { class: 'fb-pending-meta muted small-text hidden' });
  const pendingGrid = el('div', { id: 'fb-pending-list', class: 'fb-pending-grid' });

  function renderPendingAttachments() {
    pendingGrid.innerHTML = '';
    if (!state.pending.length) {
      pendingMeta.classList.add('hidden');
      return;
    }
    const totalBytes = state.pending.reduce((s, x) => s + (x.file.size || 0), 0);
    pendingMeta.textContent = `已添加 ${state.pending.length}/${MAX_FILES} 个附件 · 共 ${fmtBytes(totalBytes)}`;
    pendingMeta.classList.remove('hidden');

    for (const item of state.pending) {
      const card = el('div', { class: `fb-att-item${item.isImage ? ' is-img' : ''}`, 'data-att-key': item.key });
      if (item.isImage && item.previewUrl) {
        card.appendChild(el('img', { class: 'fb-att-thumb', src: item.previewUrl, alt: item.name }));
      } else {
        card.appendChild(el('div', { class: 'fb-att-ico', text: '📄' }));
      }
      card.appendChild(el('div', { class: 'fb-att-info' }, [
        el('div', { class: 'fb-att-name', text: item.name, title: item.name }),
        el('div', { class: 'muted small-text', text: fmtBytes(item.file.size) }),
      ]));
      const rmBtn = el('button', {
        type: 'button',
        class: 'fb-att-rm',
        title: `移除 ${item.name}`,
        'aria-label': `移除 ${item.name}`,
        text: '✕',
      });
      rmBtn.onclick = (ev) => {
        ev.stopPropagation();
        removePending(item.key);
      };
      card.appendChild(rmBtn);
      pendingGrid.appendChild(card);
    }
  }

  const submitBtn = el('button', { id: 'btn-fb-submit', class: 'btn btn-primary small', type: 'button', text: '🚀 提交建议' });
  submitBtn.onclick = submitFeedback;
  const cliHint = el('div', {
    class: 'muted small-text fb-cli-hint',
    text: '命令行也可提交：ad.mjs feedback add "建议内容" --file 截图.png',
  });
  const actionRow = el('div', { class: 'fb-action-row' }, [cliHint, submitBtn]);

  function updateSubmitButton() {
    if (state.submitting) {
      submitBtn.disabled = true;
      submitBtn.textContent = state.submitStage || '提交中…';
      return;
    }
    const ready = Boolean(state.title.trim() || state.content.trim() || state.pending.length > 0);
    submitBtn.disabled = !ready;
    submitBtn.textContent = state.pending.length > 0 ? `🚀 提交建议（含 ${state.pending.length} 个附件）` : '🚀 提交建议';
  }

  composePane.append(catRow, titleInput, contentInput, fileInput, dropzone, pendingMeta, pendingGrid, actionRow);

  // ---- 已提交列表 ----
  function renderListPane() {
    listPane.innerHTML = '';
    if (state.loadingList && state.items.length === 0) {
      listPane.appendChild(el('div', { class: 'muted small-text center pad', text: '正在加载建议列表…' }));
      return;
    }
    if (!state.items.length) {
      listPane.appendChild(emptyState('还没有建议记录', COPY.feedbackEmpty));
      return;
    }

    const listWrap = el('div', { class: 'fb-list' });
    for (const fb of state.items) {
      const card = el('div', { class: 'fb-card', 'data-fb-id': fb.id });
      const headLeft = el('div', { class: 'fb-card-head-left' }, [
        el('span', { class: 'fb-cat-tag', text: CATEGORY_MAP.get(fb.category) || fb.category }),
        pill(fb.status === 'resolved' ? '已处理' : '待处理', fb.status === 'resolved' ? 'online' : 'warn'),
        fb.source === 'cli' ? el('span', { class: 'fb-src-tag', text: 'CLI' }) : null,
      ]);
      const headRight = el('span', { class: 'muted small-text', text: `${fb.actorLabel || '用户'} · ${fmtDateTime(fb.ts)}` });
      card.appendChild(el('div', { class: 'fb-card-head' }, [headLeft, headRight]));

      if (fb.title) {
        card.appendChild(el('div', { class: 'fb-card-title', text: fb.title }));
      }
      if (fb.content) {
        card.appendChild(el('div', { class: 'fb-card-content', text: fb.content }));
      }
      if (fb.replyNote) {
        card.appendChild(el('div', { class: 'fb-card-note', text: `回复备注：${fb.replyNote}` }));
      }

      if (fb.attachments?.length) {
        const attBox = el('div', { class: 'fb-card-atts' });
        for (const att of fb.attachments) {
          const dlUrl = `/api/feedbacks/${encodeURIComponent(fb.id)}/attachments/${encodeURIComponent(att.id)}`;
          if (att.safeInline) {
            const imgLink = el('a', {
              class: 'fb-img-link',
              href: `${dlUrl}?inline=1`,
              target: '_blank',
              rel: 'noopener',
              title: `${att.filename}（${fmtBytes(att.size)}）`,
            }, [
              el('img', { class: 'fb-card-thumb', src: `${dlUrl}?inline=1`, alt: att.filename, loading: 'lazy' }),
              el('span', { class: 'fb-img-cap', text: att.filename }),
            ]);
            attBox.appendChild(imgLink);
          } else {
            const fileLink = el('a', {
              class: 'fb-file-chip',
              href: dlUrl,
              download: att.filename,
            }, [
              el('span', { text: '📎' }),
              el('span', { class: 'fb-file-chip-name', text: att.filename }),
              el('span', { class: 'muted small-text', text: fmtBytes(att.size) }),
            ]);
            attBox.appendChild(fileLink);
          }
        }
        card.appendChild(attBox);
      }

      const canManage = Boolean(
        me?.isAdmin ||
        me?.isMaster ||
        (me?.actor && fb.actor && me.actor === fb.actor)
      );
      const foot = el('div', { class: 'fb-card-foot' }, [
        el('span', { class: 'muted small-text mono-text', text: fb.id }),
      ]);
      const btns = el('div', { class: 'fb-card-actions' });
      btns.appendChild(copyButton(() => buildAiSummary(fb), '📋 复制给 AI', 'btn-ghost small'));
      if (canManage) {
        const nextStatus = fb.status === 'resolved' ? 'open' : 'resolved';
        const toggleBtn = el('button', {
          type: 'button',
          class: 'btn-ghost small',
          text: fb.status === 'resolved' ? '重新打开' : '✓ 标记已处理',
        });
        toggleBtn.onclick = async () => {
          try {
            await apiFetch(`/api/feedbacks/${encodeURIComponent(fb.id)}`, {
              method: 'PATCH',
              body: JSON.stringify({ status: nextStatus }),
            });
            toast(nextStatus === 'resolved' ? '已标记为已处理' : '已重新打开', 'info');
            await loadFeedbacks();
          } catch (err) {
            toast(`操作失败：${err.message || err}`, 'error');
          }
        };
        const delBtn = el('button', { type: 'button', class: 'btn-ghost small danger-text', text: '删除' });
        delBtn.onclick = async () => {
          try {
            await apiFetch(`/api/feedbacks/${encodeURIComponent(fb.id)}`, { method: 'DELETE' });
            toast('建议已删除', 'info');
            await loadFeedbacks();
          } catch (err) {
            toast(`删除失败：${err.message || err}`, 'error');
          }
        };
        btns.append(toggleBtn, delBtn);
      }
      foot.appendChild(btns);
      card.appendChild(foot);
      listWrap.appendChild(card);
    }
    listPane.appendChild(listWrap);
  }

  function renderTabs() {
    tabHost.innerHTML = '';
    const countLabel = state.items.length ? ` (${state.items.length})` : '';
    const seg = segmentedTabs(
      [
        { value: 'compose', label: '✏️ 提建议' },
        { value: 'list', label: `📋 已提交${countLabel}` },
      ],
      state.tab,
      (val) => {
        state.tab = val;
        renderBody();
        if (val === 'list') loadFeedbacks();
      }
    );
    tabHost.appendChild(seg);
  }

  function renderBody() {
    renderTabs();
    composePane.classList.toggle('hidden', state.tab !== 'compose');
    listPane.classList.toggle('hidden', state.tab !== 'list');
    titleInput.value = state.title;
    contentInput.value = state.content;
    renderCats();
    renderPendingAttachments();
    updateSubmitButton();
    if (state.tab === 'list') renderListPane();
  }

  // 绑定关闭按钮
  const closeNodes = overlay.querySelectorAll('[data-fb-close="1"]');
  const closeHandlers = [];
  for (const node of closeNodes) {
    const fn = () => closeSelf();
    node.addEventListener('click', fn);
    closeHandlers.push([node, fn]);
  }

  activeCleanup = () => {
    document.removeEventListener('paste', onCapturePaste, true);
    composePane.removeEventListener('dragenter', onDragEnter);
    composePane.removeEventListener('dragover', onDragOver);
    composePane.removeEventListener('dragleave', onDragLeave);
    composePane.removeEventListener('drop', onDrop);
    for (const [node, fn] of closeHandlers) {
      node.removeEventListener('click', fn);
    }
    revokeAllPreviews();
  };

  renderBody();
  if (onOpen) onOpen(OVERLAY_ID);
  else overlay.classList.remove('hidden');
  contentInput.focus();

  // 静默预拉取已有建议条数，让「📋 已提交 (N)」显示准确数量
  loadFeedbacks();
}
