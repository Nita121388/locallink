/**
 * 整区拖拽 + Ctrl+V 粘贴文件
 *
 * 用法：bindDropAndPaste(targetEl, files => {...})
 * - 拖入时给 targetEl 加 .dragover 类（CSS 画虚线高亮）
 * - 粘贴仅拦截「带文件的粘贴」，不影响文本粘贴
 */
export function bindDropAndPaste(target, onFiles, { pasteTarget = document } = {}) {
  if (!target) return () => {};

  let depth = 0;
  const onDragEnter = (ev) => {
    if (!hasFiles(ev)) return;
    ev.preventDefault();
    depth += 1;
    target.classList.add('dragover');
  };
  const onDragOver = (ev) => {
    if (!hasFiles(ev)) return;
    ev.preventDefault();
    ev.dataTransfer.dropEffect = 'copy';
  };
  const onDragLeave = (ev) => {
    if (!hasFiles(ev)) return;
    depth = Math.max(0, depth - 1);
    if (depth === 0) target.classList.remove('dragover');
  };
  const onDrop = (ev) => {
    if (!hasFiles(ev)) return;
    ev.preventDefault();
    depth = 0;
    target.classList.remove('dragover');
    const files = Array.from(ev.dataTransfer.files || []);
    if (files.length) onFiles(files);
  };
  const onPaste = (ev) => {
    const items = Array.from(ev.clipboardData?.items || []);
    const files = items
      .filter((i) => i.kind === 'file')
      .map((i) => i.getAsFile())
      .filter(Boolean);
    if (!files.length) return; // 纯文本粘贴交给浏览器默认行为
    ev.preventDefault();
    onFiles(files);
  };

  target.addEventListener('dragenter', onDragEnter);
  target.addEventListener('dragover', onDragOver);
  target.addEventListener('dragleave', onDragLeave);
  target.addEventListener('drop', onDrop);
  pasteTarget.addEventListener('paste', onPaste);

  return () => {
    target.removeEventListener('dragenter', onDragEnter);
    target.removeEventListener('dragover', onDragOver);
    target.removeEventListener('dragleave', onDragLeave);
    target.removeEventListener('drop', onDrop);
    pasteTarget.removeEventListener('paste', onPaste);
  };
}

function hasFiles(ev) {
  const types = ev.dataTransfer?.types;
  if (!types) return false;
  return Array.from(types).includes('Files');
}
