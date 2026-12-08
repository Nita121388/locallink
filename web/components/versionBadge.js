/**
 * 版本身份徽标（右上角）——参考 tabshelf 的 version badge
 *
 * 只回答一个问题：我看到的这份网页/服务端是哪一版、新不新鲜。
 *   v0.1.0·dev·3        （dev=开发版；数字=工作区未提交文件数；stale=服务端代码比仓库旧）
 * 点开看详情：版本 / 提交 / 分支 / 工作区 / 启动时间 / 运行环境，并可一键复制。
 *
 * 数据来自 GET /api/server/info 的 versionInfo（服务端启动时自算，拿不到就降级显示 v?）。
 */
import { el, copyText, toast } from './ui.js';

const fmtAgo = (ts) => {
  if (!ts) return '—';
  const mins = Math.floor((Date.now() - ts) / 60000);
  if (mins < 1) return '刚刚';
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
};

const fmtTime = (ts) => {
  if (!ts) return '—';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

/** 徽标文案 + 提示（纯函数，便于单测） */
export function describeVersion(v) {
  if (!v || !v.version) {
    return { text: 'v?', marks: [], tone: 'normal', title: '版本信息读取失败（服务端未返回 versionInfo）' };
  }
  const marks = [];
  // 徽标只放短标记（分支名太长会撑开顶栏）：非主干分支统一显示 dev，具体分支名放详情里
  if (v.branch && !['master', 'main'].includes(v.branch)) marks.push('dev');
  if (v.dirty) marks.push(String(v.dirty));
  const text = `v${v.version}${marks.length ? '·' + marks.join('·') : ''}`;
  const title = [
    `版本 ${v.version}`,
    v.branch ? `分支 ${v.branch}` : '',
    v.commit ? `提交 ${v.commit}` : '',
    v.dirty ? `工作区有 ${v.dirty} 个未提交改动` : v.dirty === 0 ? '工作区干净' : '',
    `服务端启动于 ${fmtTime(v.startedAt)}`,
  ]
    .filter(Boolean)
    .join(' · ');
  return { text, marks, tone: marks.length ? 'warn' : 'normal', title };
}

/** 一行可复制的版本身份文本 */
export function versionLine(v) {
  if (!v) return 'versionInfo 缺失';
  return [
    `version=${v.version}`,
    v.commit ? `commit=${v.commit}` : 'commit=?',
    v.branch ? `branch=${v.branch}` : 'branch=?',
    v.dirty === null || v.dirty === undefined ? 'dirty=?' : `dirty=${v.dirty}`,
    v.startedAt ? `started=${fmtTime(v.startedAt)}` : '',
    v.node ? `node=${v.node}` : '',
    v.platform ? `platform=${v.platform}` : '',
  ]
    .filter(Boolean)
    .join(' ');
}

/**
 * 挂载徽标到容器。
 * @param {HTMLElement} container 右上角宿主（建议 .settings-wrap 之前）
 * @param {object} versionInfo    /api/server/info 返回的 versionInfo
 */
export function mountVersionBadge(container, versionInfo) {
  if (!container) return null;
  container.innerHTML = '';
  container.className = 'ver-badge';
  const described = describeVersion(versionInfo);

  const btn = el('button', {
    type: 'button',
    class: `ver-btn ${described.tone === 'warn' ? 'is-warn' : ''}`,
    title: described.title,
    'aria-haspopup': 'dialog',
    'aria-expanded': 'false',
    'aria-label': `版本 ${described.text}`,
  });
  btn.append(el('span', { class: 'ver-dot' }), el('span', { class: 'ver-text', text: described.text }));

  const pop = el('div', { class: 'ver-pop hidden', role: 'dialog', 'aria-label': '版本详情' });
  const head = el('div', { class: 'ver-pop-head' });
  const copyBtn = el('button', { type: 'button', class: 'ver-copy', text: '复制版本信息' });
  head.append(el('span', { class: 'ver-pop-title', text: '版本身份' }), copyBtn);
  pop.appendChild(head);

  const rows = el('div', { class: 'ver-rows' });
  const v = versionInfo || {};
  const items = [
    ['版本', v.version || '—'],
    ['提交', v.commit || '（无 git 信息）'],
    ['分支', v.branch || '—'],
    ['工作区', v.dirty === null || v.dirty === undefined ? '未知' : v.dirty ? `${v.dirty} 个未提交改动` : '干净'],
    ['服务端启动', `${fmtTime(v.startedAt)}（${fmtAgo(v.startedAt)}）`],
    ['运行环境', [v.node, v.platform].filter(Boolean).join(' · ') || '—'],
  ];
  for (const [k, val] of items) {
    const row = el('div', { class: 'ver-row' });
    row.append(el('span', { class: 'ver-k', text: k }), el('span', { class: 'ver-v', text: String(val) }));
    rows.appendChild(row);
  }
  pop.appendChild(rows);

  const setOpen = (next) => {
    pop.classList.toggle('hidden', !next);
    btn.setAttribute('aria-expanded', String(next));
  };
  btn.onclick = (ev) => {
    ev.stopPropagation();
    setOpen(pop.classList.contains('hidden'));
  };
  copyBtn.onclick = async (ev) => {
    ev.stopPropagation();
    const ok = await copyText(versionLine(versionInfo));
    copyBtn.textContent = ok ? '已复制 ✓' : '复制失败';
    toast(ok ? '版本信息已复制' : '复制失败，请手动选中', ok ? 'info' : 'error');
    setTimeout(() => {
      copyBtn.textContent = '复制版本信息';
    }, 1500);
  };
  document.addEventListener('mousedown', (e) => {
    if (!pop.classList.contains('hidden') && !container.contains(e.target)) setOpen(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !pop.classList.contains('hidden')) setOpen(false);
  });

  container.append(btn, pop);
  return { described, refresh: (next) => mountVersionBadge(container, next) };
}
