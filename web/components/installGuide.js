/**
 * 右侧「AI Skill 安装引导」侧栏
 *
 * 三步：① 生成连接凭证 → ② 本机安装命令 → ③ 对当前设备怎么用（可复制示例提问）
 * 全部按钮式表达，避免长段说明文字。
 */
import * as store from '../store.js';
import { COPY, copyButton, copyText, el, escapeHtml, fmtDateTime, toast } from './ui.js';

const PROMPT_TEMPLATES = [
  (label) => `用 locallink skill 看一下 ${label} 是否在线，并列出 capabilities`,
  (label) => `把 ${label} 上的 C:\\primary\\project\\locallink\\logs 里今天的日志拉下来`,
  (label) => `在 ${label} 上跑一句 hostname & whoami（用 --shell cmd）`,
  (label) => `给 ${label} 发一条文本：今晚 8 点前不要关机`,
  (label) => `把本地 ./config.json 上传到 ${label} 的 inbox 里`,
];

export function createInstallGuide({ api, refreshTokens }) {
  const root = el('div', { class: 'guide' });

  // ---------- Step 1 ----------
  const step1 = el('section', { class: 'guide-step' });
  const nameInput = el('input', { type: 'text', id: 'skill-token-name', placeholder: 'token 名称，如 alice-pc', value: '' });
  const scopesWrap = el('div', { class: 'scope-row' });
  const scopeDefs = [
    ['read', '读', true],
    ['transfer', '传文件', true],
    ['exec', '执行', true],
  ];
  const scopeBoxes = {};
  for (const [value, label, checked] of scopeDefs) {
    const box = el('input', { type: 'checkbox', value });
    box.checked = checked;
    scopeBoxes[value] = box;
    scopesWrap.appendChild(el('label', { class: 'chip-check' }, [box, el('span', { text: label })]));
  }
  const genBtn = el('button', { class: 'btn-primary full', type: 'button', text: '生成 Token 并出安装命令' });
  step1.append(
    el('div', { class: 'guide-step-head' }, [el('span', { class: 'step-no', text: '1' }), el('h3', { text: '生成连接凭证' })]),
    nameInput,
    scopesWrap,
    genBtn
  );

  // ---------- Step 2 ----------
  const step2 = el('section', { class: 'guide-step hidden' });
  const platTabs = el('div', { class: 'segmented small' });
  const cmdBox = el('pre', { class: 'guide-cmd mono-text' });
  const copyCmdBtn = el('button', { class: 'btn-ghost small', type: 'button', text: '复制命令' });
  const zipLink = el('a', { class: 'btn-ghost small', href: '#', text: '下载 ZIP' });
  const expiry = el('div', { class: 'muted small-text' });
  let platform = 'win';

  const renderCmd = () => {
    const skill = store.state.skill;
    if (!skill) return;
    cmdBox.textContent = platform === 'win' ? skill.psOneLiner : skill.shOneLiner;
  };
  for (const [value, label] of [
    ['win', 'Windows'],
    ['unix', 'macOS / Linux'],
  ]) {
    const b = el('button', { type: 'button', class: value === platform ? 'active' : '', text: label });
    b.onclick = () => {
      platform = value;
      [...platTabs.children].forEach((c) => c.classList.toggle('active', c === b));
      renderCmd();
    };
    platTabs.appendChild(b);
  }
  copyCmdBtn.onclick = async () => {
    const skill = store.state.skill;
    if (!skill) return;
    toast((await copyText(platform === 'win' ? skill.psOneLiner : skill.shOneLiner)) ? COPY.copyOk('安装命令') : COPY.copyFailed, 'info');
  };
  step2.append(
    el('div', { class: 'guide-step-head' }, [el('span', { class: 'step-no', text: '2' }), el('h3', { text: '本机安装命令' })]),
    platTabs,
    cmdBox,
    el('div', { class: 'guide-row' }, [copyCmdBtn, zipLink]),
    expiry
  );

  // ---------- Step 3 ----------
  const step3 = el('section', { class: 'guide-step' });
  const promptList = el('div', { class: 'prompt-list' });
  step3.append(
    el('div', { class: 'guide-step-head' }, [el('span', { class: 'step-no', text: '3' }), el('h3', { text: '对这台设备怎么用' })]),
    promptList
  );

  // ---------- 已有 Token ----------
  const tokenSection = el('section', { class: 'guide-step' });
  const tokenList = el('div', { class: 'token-list' });
  tokenSection.append(
    el('div', { class: 'guide-step-head' }, [el('span', { class: 'step-no muted', text: '·' }), el('h3', { text: '已发放的 Token' })]),
    tokenList
  );

  root.append(step1, step2, step3, tokenSection);

  const refreshStep3 = () => {
    promptList.innerHTML = '';
    const dev = store.selectedDevice();
    const label = dev?.label || '<设备名>';
    for (const tpl of PROMPT_TEMPLATES) {
      const text = tpl(label);
      const item = el('button', { class: 'prompt-item', type: 'button' });
      item.append(el('span', { class: 'prompt-text', text }), el('span', { class: 'prompt-copy', text: '复制' }));
      item.onclick = async () => {
        toast((await copyText(text)) ? `${COPY.copyOk('示例')}，粘给本地 Agent 即可` : COPY.copyFailed, 'info');
      };
      promptList.appendChild(item);
    }
  };

  const renderSkill = () => {
    const skill = store.state.skill;
    if (!skill) {
      step2.classList.add('hidden');
      return;
    }
    step2.classList.remove('hidden');
    renderCmd();
    zipLink.href = skill.zipDownloadUrl;
    const mins = Math.max(0, Math.ceil((skill.expiresAt - Date.now()) / 60000));
    expiry.textContent = `链接 ${mins} 分钟内有效（过期请重新生成）`;
  };

  const renderTokens = () => {
    tokenList.innerHTML = '';
    const tokens = store.state.tokens || [];
    if (!tokens.length) {
      tokenList.appendChild(el('div', { class: 'muted small-text', text: '还没有发放过 Token' }));
      return;
    }
    for (const t of tokens) {
      const row = el('div', { class: 'token-row' });
      row.append(
        el('span', { class: 'token-name', text: t.name }),
        el('span', { class: 'muted small-text', text: (t.scopes || []).join(',') }),
        el('span', { class: 'muted small-text', text: t.createdAt ? fmtDateTime(t.createdAt) : '' })
      );
      const del = el('button', { class: 'icon-btn', type: 'button', title: '删除该 Token', text: '✕' });
      del.onclick = async () => {
        if (!window.confirm(`删除 Token「${t.name}」？已安装的 CLI 会立即失效。`)) return;
        try {
          await api(`/api/tokens/${encodeURIComponent(t.name)}`, { method: 'DELETE' });
          toast('已删除', 'info');
          refreshTokens?.();
        } catch (err) {
          toast(`删除 Token 失败：${err.message || '未知错误'}。可重试，或检查服务器是否在线`, 'error');
        }
      };
      row.appendChild(del);
      tokenList.appendChild(row);
    }
  };

  genBtn.onclick = async () => {
    const label = nameInput.value.trim() || `skill-${Math.random().toString(36).slice(2, 6)}`;
    const scopes = Object.entries(scopeBoxes)
      .filter(([, box]) => box.checked)
      .map(([k]) => k);
    if (!scopes.length) return toast('至少勾选一个权限', 'error');
    genBtn.disabled = true;
    genBtn.textContent = COPY.generating;
    try {
      const data = await api('/api/skills/provision', {
        method: 'POST',
        body: JSON.stringify({ name: label, scopes, defaultDevice: store.selectedDevice()?.label || '' }),
      });
      store.setSkill(data);
      nameInput.value = '';
      toast('Token 已生成，复制下方命令到本机执行', 'info');
      refreshTokens?.();
    } catch (err) {
      toast(`生成 Token 失败：${err.message || '未知错误'}。可重试，或检查服务器是否在线`, 'error');
    } finally {
      genBtn.disabled = false;
      genBtn.textContent = '生成 Token 并出安装命令';
    }
  };

  store.on('skill', renderSkill);
  store.on('tokens', renderTokens);
  store.on('selected', refreshStep3);
  store.on('devices', refreshStep3);

  renderSkill();
  renderTokens();
  refreshStep3();
  return root;
}
