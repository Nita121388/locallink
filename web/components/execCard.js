/**
 * Codex / AGY 风格命令执行卡片（独立卡片，不互相覆盖）
 *
 * 折叠规则（G6 安全优先）：所有输出默认折叠（运行中仅显示状态行）；
 * 输出里命中敏感模式（token/密码/密钥）的行显示时打码，需点「👁」才看原文。
 * 动作：复制命令、复制输出、重跑（执行中禁用）、折叠切换。
 */
import { COPY, copyText, el, escapeHtml, fmtTime, toast } from './ui.js';

// 敏感输出打码（G6：命令输出里常见 token/密码/密钥，默认不可见）
const SENSITIVE_LINE = /(token|passw|secret|api[_-]?key)/i;
const maskLine = (line) => {
  const m = line.match(/^([^:=]{0,48}[:=])\s*(.+)$/);
  return m ? `${m[1]} ***` : '***（敏感内容已隐藏）';
};

/** 输出区署名：不再把 device:<uuid> / guest:xxx 原样给用户看 */
function actorLabel(msg) {
  if (msg.direction === 'outbound') return '我';
  if (msg.sender?.name) return msg.sender.name;
  const actor = String(msg.actor || '');
  if (!actor || actor === 'system') return '系统';
  if (actor.startsWith('device:')) return '对方';
  if (actor.startsWith('guest:')) return '访客';
  return actor;
}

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
  // G6：输出一律默认折叠（运行中保留展开以便看到状态行，但没有输出内容）
  const shouldOpen = status.cls === 'running';

  const outputLines = [d.stdout, d.stderr].filter(Boolean).join('\n').split(/\r?\n/).filter((l) => l !== '').length;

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
  if (outputLines) metaParts.push(`输出 ${outputLines} 行`); // 折叠时也能看到有没有输出、有多少
  const meta = el('span', { class: 'exec-meta', text: metaParts.join(' · ') });

  const actions = el('div', { class: 'exec-actions' });
  const copyCmd = el('button', { class: 'icon-btn', type: 'button', title: '复制命令', text: '⧉' });
  copyCmd.onclick = async (ev) => {
    ev.stopPropagation();
    toast((await copyText(d.script || '')) ? COPY.copyOk('命令') : COPY.copyFailed, 'info');
  };
  const copyOut = el('button', { class: 'icon-btn', type: 'button', title: '复制输出', text: '⤓' });
  copyOut.onclick = async (ev) => {
    ev.stopPropagation();
    const text = [d.stdout, d.stderr].filter(Boolean).join('\n');
    toast((await copyText(text)) ? COPY.copyOk('输出') : COPY.copyFailed, 'info');
  };
  const rerun = el('button', { class: 'icon-btn', type: 'button', title: '重跑', text: '↻' });
  // G3：执行中的命令不可重跑（避免并发重复执行高危命令）
  if (status.cls === 'running') {
    rerun.disabled = true;
    rerun.title = '执行中，不能重跑';
    rerun.style.opacity = '0.4';
    rerun.style.cursor = 'not-allowed';
  }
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
  if (status.cls === 'running') body.appendChild(el('div', { class: 'exec-running muted small-text', text: '执行中…（等待结果，超时将自动结束）' }));

  // 输出渲染（带敏感打码 + 行数；G6：默认折叠，由头部 ▸ 展开）
  const appendOutput = (label, raw, cls) => {
    const lines = String(raw).split(/\r?\n/);
    const hasSensitive = lines.some((l) => SENSITIVE_LINE.test(l));
    const shown = hasSensitive ? lines.map(maskLine).join('\n') : raw;
    const head = el('div', { class: 'exec-section-label' });
    head.append(el('span', { text: `${label} · ${lines.filter((l) => l !== '').length} 行` }));
    if (hasSensitive) {
      const reveal = el('button', { class: 'icon-btn tiny', type: 'button', title: '显示原文（可能含敏感信息）', text: '👁', 'aria-label': '显示原文' });
      reveal.onclick = (ev) => {
        ev.stopPropagation();
        pre.textContent = raw;
        reveal.remove();
      };
      head.append(el('span', { class: 'muted small-text', text: '已隐藏疑似密钥/密码' }), reveal);
    }
    const pre = el('pre', { class: `${cls} mono-text`, text: shown });
    body.append(head, pre);
  };
  if (d.stdout) appendOutput('stdout', d.stdout, 'exec-stdout');
  if (d.stderr) appendOutput('stderr', d.stderr, 'exec-stderr');
  if (!d.stdout && !d.stderr && !d.errorMsg && status.cls !== 'running') {
    body.appendChild(el('div', { class: 'muted small-text', text: '（无输出）' }));
  }
  body.appendChild(el('div', { class: 'exec-foot muted small-text', text: `${fmtTime(msg.ts)} · ${actorLabel(msg)}` }));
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
