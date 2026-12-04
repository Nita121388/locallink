/**
 * Codex / AGY 风格命令执行卡片（独立卡片，不互相覆盖）
 *
 * 默认展开规则：运行中 / 失败 / 超时 -> 展开；历史成功 -> 折叠。
 * 动作：复制命令、复制输出、重跑、折叠切换。
 */
import { copyText, el, escapeHtml, fmtBytes, fmtTime, toast } from './ui.js';

function statusOf(msg) {
  const d = msg.data || {};
  if (msg.status === 'running') return { icon: '⏳', cls: 'running', text: '运行中' };
  if (msg.status === 'timeout' || d.timedOut) return { icon: '⏱', cls: 'timeout', text: '超时' };
  if (msg.status === 'error') return { icon: '❌', cls: 'error', text: '失败' };
  if (msg.status === 'done') return { icon: '✅', cls: 'done', text: '成功' };
  return { icon: '•', cls: 'unknown', text: msg.status || '' };
}

const shellLabel = (shell) => (String(shell).toLowerCase() === 'cmd' ? 'CMD' : 'PS');

function firstLine(script, max = 96) {
  const s = String(script || '').replace(/\r/g, '');
  const line = s.split('\n').find((l) => l.trim()) || '';
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

export function renderExecCard(msg, { onRerun, onDelete, compact = false } = {}) {
  const d = msg.data || {};
  const status = statusOf(msg);
  const exit = d.exitCode;
  const shouldOpen =
    status.cls === 'running' ? true : status.cls === 'done' ? false : true; // 失败/超时默认展开

  const card = el('div', {
    class: `exec-card ${status.cls}${compact ? ' compact' : ''}`,
    'data-msgid': msg.msgId,
  });

  const head = el('div', { class: 'exec-head' });
  const icon = el('span', { class: 'exec-icon', text: status.icon });
  const shell = el('span', { class: `pill shell ${shellLabel(d.shell).toLowerCase()}`, text: shellLabel(d.shell) });
  const summary = el('span', {
    class: 'exec-summary',
    text: firstLine(d.script),
    title: String(d.script || ''),
  });

  const metaParts = [];
  if (d.durationMs != null) metaParts.push(`${d.durationMs}ms`);
  if (exit != null) metaParts.push(`exit ${exit}`);
  if (d.timedOut) metaParts.push('已强杀');
  const meta = el('span', { class: 'exec-meta', text: metaParts.join(' · ') });

  const actions = el('div', { class: 'exec-actions' });
  const copyCmd = el('button', { class: 'icon-btn', type: 'button', title: '复制命令', text: '⧉' });
  copyCmd.onclick = async (ev) => {
    ev.stopPropagation();
    toast((await copyText(d.script || '')) ? '命令已复制' : '复制失败', 'info');
  };
  const copyOut = el('button', { class: 'icon-btn', type: 'button', title: '复制输出', text: '⤓' });
  copyOut.onclick = async (ev) => {
    ev.stopPropagation();
    const text = [d.stdout, d.stderr].filter(Boolean).join('\n');
    toast((await copyText(text)) ? '输出已复制' : '复制失败', 'info');
  };
  const rerun = el('button', { class: 'icon-btn', type: 'button', title: '重跑', text: '↻' });
  rerun.onclick = (ev) => {
    ev.stopPropagation();
    onRerun?.({
      shell: d.shell || 'cmd',
      script: d.script || '',
      timeoutMs: d.timeoutMs || 30000,
      workDir: d.workDir || '',
    });
  };
  const toggle = el('button', { class: 'icon-btn', type: 'button', title: '展开/折叠', text: shouldOpen ? '▾' : '▸' });

  if (onDelete) {
    const delBtn = el('button', { class: 'icon-btn', type: 'button', title: '删除这条命令记录', text: '🗑' });
    delBtn.onclick = (ev) => {
      ev.stopPropagation();
      onDelete(msg);
    };
    actions.append(copyCmd, copyOut, rerun, toggle, delBtn);
  } else {
    actions.append(copyCmd, copyOut, rerun, toggle);
  }
  head.append(icon, shell, summary, meta, actions);
  card.appendChild(head);

  const body = el('div', { class: `exec-body${shouldOpen ? '' : ' hidden'}` });
  if (d.script && String(d.script).includes('\n')) {
    body.appendChild(el('div', { class: 'exec-section-label', text: '脚本' }));
    body.appendChild(el('pre', { class: 'exec-script mono-text', text: d.script }));
  }
  const infoBits = [];
  if (d.workDir) infoBits.push(`workDir=${d.workDir}`);
  if (d.scriptPath) infoBits.push(`script=${d.scriptPath}`);
  if (d.stdoutTruncated) infoBits.push('stdout 已截断');
  if (d.stderrTruncated) infoBits.push('stderr 已截断');
  if (infoBits.length) body.appendChild(el('div', { class: 'exec-inforow muted small-text', text: infoBits.join('  ·  ') }));

  if (d.errorMsg) body.appendChild(el('pre', { class: 'exec-stderr mono-text', text: `${d.errorCode || 'E_ERROR'}: ${d.errorMsg}` }));
  if (status.cls === 'running') body.appendChild(el('div', { class: 'exec-running muted small-text', text: '执行中…（长脚本可点右上 ↻ 重跑或等待超时）' }));
  if (d.stdout) {
    body.appendChild(el('div', { class: 'exec-section-label', text: `stdout · ${fmtBytes(d.stdoutBytes || d.stdout.length)}` }));
    body.appendChild(el('pre', { class: 'exec-stdout mono-text', text: d.stdout }));
  }
  if (d.stderr) {
    body.appendChild(el('div', { class: 'exec-section-label', text: 'stderr' }));
    body.appendChild(el('pre', { class: 'exec-stderr mono-text', text: d.stderr }));
  }
  if (!d.stdout && !d.stderr && !d.errorMsg && status.cls !== 'running') {
    body.appendChild(el('div', { class: 'muted small-text', text: '（无输出）' }));
  }
  body.appendChild(el('div', { class: 'exec-foot muted small-text', text: `${fmtTime(msg.ts)} · ${msg.actor || ''}` }));
  card.appendChild(body);

  toggle.onclick = (ev) => {
    ev.stopPropagation();
    const hidden = body.classList.toggle('hidden');
    toggle.textContent = hidden ? '▸' : '▾';
  };
  head.onclick = () => toggle.click();

  return card;
}

export function execMessageToCard(container, msg, opts) {
  container.appendChild(renderExecCard(msg, opts));
}

export function isExecMessage(msg) {
  return msg.kind === 'exec';
}

export { escapeHtml };
