/**
 * 整区拖拽 + Ctrl+V 粘贴文件
 *
 * 用法：bindDropAndPaste(targetEl, files => {...})
 * - 拖入时给 targetEl 加 .dragover 类（CSS 画虚线高亮），
 *   并对最近的 .workspace 加 .drag-active（驱动全屏拖拽遮罩）
 * - 粘贴仅拦截「带文件的粘贴」，不影响文本粘贴
 */
export function bindDropAndPaste(target, onFiles, { pasteTarget = document } = {}) {
  if (!target) return () => {};

  const zone = target.closest?.('.workspace') || null;
  const setOverlay = (on) => {
    if (!zone) return;
    zone.classList.toggle('drag-active', on);
  };

  let depth = 0;
  const onDragEnter = (ev) => {
    if (!hasFiles(ev)) return;
    ev.preventDefault();
    depth += 1;
    target.classList.add('dragover');
    setOverlay(true);
  };
  const onDragOver = (ev) => {
    if (!hasFiles(ev)) return;
    ev.preventDefault();
    ev.dataTransfer.dropEffect = 'copy';
  };
  const onDragLeave = (ev) => {
    if (depth === 0) return;
    ev.preventDefault();
    depth = Math.max(0, depth - 1);
    if (depth === 0) {
      target.classList.remove('dragover');
      setOverlay(false);
    }
  };
  const onDrop = (ev) => {
    if (!hasFiles(ev)) return;
    ev.preventDefault();
    depth = 0;
    target.classList.remove('dragover');
    setOverlay(false);
    const files = Array.from(ev.dataTransfer.files || []);
    if (files.length) onFiles(files);
  };
  const onPaste = (ev) => {
    if (ev.defaultPrevented) return;
    const items = Array.from(ev.clipboardData?.items || []);
    const files = items
      .filter((i) => i.kind === 'file')
      .map((i) => i.getAsFile())
      .filter(Boolean);
    if (!files.length) return; // 纯文本粘贴交给浏览器默认行为
    ev.preventDefault();
    onFiles(files);
  };

  // 多个区域（聊天区、文件区）都绑定时会重复注册 document 级 paste，导致一次粘贴发送多次
  const pasteBound = pasteTarget && !pasteTarget.__llPasteBound;
  if (pasteBound) pasteTarget.__llPasteBound = true;

  target.addEventListener('dragenter', onDragEnter);
  target.addEventListener('dragover', onDragOver);
  target.addEventListener('dragleave', onDragLeave);
  target.addEventListener('drop', onDrop);
  if (pasteBound) pasteTarget.addEventListener('paste', onPaste);

  return () => {
    target.removeEventListener('dragenter', onDragEnter);
    target.removeEventListener('dragover', onDragOver);
    target.removeEventListener('dragleave', onDragLeave);
    target.removeEventListener('drop', onDrop);
    if (pasteBound) pasteTarget.removeEventListener('paste', onPaste);
  };
}

function hasFiles(ev) {
  const types = ev.dataTransfer?.types;
  if (!types) return false;
  return Array.from(types).includes('Files');
}
