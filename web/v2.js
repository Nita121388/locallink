/**
 * LocalLink v2 前端扩展（设计 09 §7 / §9.4）
 *
 * 三份原型融合落地的交互层（仅个人公网模式挂载，局域网模式保持原有界面不变）：
 *  - P1 门禁 / 6 位码敲门页 + 主口令兜底
 *  - P2 顶部实时审批条 + 待审批红点
 *  - P3 「➕ 接入新设备」双 Tab 弹窗（本地 SVG 二维码，真二维码编码器见 qrcode.js）
 *  - P4/P5 环境切换胶囊 + 公司离线只读条（work 数据仅存本机 localStorage，绝不上传公网）
 *  - P6 移动端（<=768px）：底部 4 Tab、审批 ActionSheet、紧急关闭执行安全阀、PWA
 */

import * as store from './store.js';
import { qrSvgFor } from './qrcode.js';

/**
 * 依赖注入：门禁页在登录之前就要用（未认证时 app.js 的 onLoggedIn 还没跑），
 * 所以这里先给一套同语义的兜底实现，登录成功后由 initV2 换成 app.js 的版本。
 */
const fallbackApi = async (url, opts = {}) => {
  const res = await fetch(url, {
    credentials: 'same-origin',
    headers: opts.body ? { 'Content-Type': 'application/json' } : {},
    ...opts,
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  if (!res.ok || json?.ok === false) {
    const err = new Error(json?.msg || `HTTP ${res.status}`);
    err.code = json?.code;
    throw err;
  }
  return json || {};
};
const fallbackToast = (msg, type = 'info') => {
  try {
    const node = document.getElementById('toast');
    if (!node) return;
    node.textContent = msg;
    node.className = `toast show ${type === 'error' ? 'toast-error' : ''}`;
    clearTimeout(fallbackToast._t);
    fallbackToast._t = setTimeout(() => node.classList.remove('show'), 2600);
  } catch {
    // ignore
  }
};
/**
 * 三段式错误文案（R02 文案规则）：<动作>失败：<原因>。<下一步>
 * 与 app.js 的 friendlyError 同名同义，便于后续轮次收敛到公共模块。
 */
function friendlyError(action, err) {
  const raw = err && err.message ? String(err.message) : String(err || '未知错误');
  if (/离线|not online|offline/i.test(raw)) return `${action}失败：对方设备离线，上线后才能接收。可稍后重试`;
  if (/权限|unauthorized|forbidden|403/i.test(raw)) return `${action}失败：当前身份没有权限做这件事。可在 ⚙️ 菜单里认证管理员`;
  if (/超时|timeout/i.test(raw)) return `${action}失败：等待超时，设备可能繁忙。可重试`;
  if (/network|fetch|Failed to fetch|ERR_CONNECTION/i.test(raw)) return `${action}失败：连不上服务器，检查网络后重试`;
  return `${action}失败：${raw}。可稍后重试`;
}

let ctx = { api: fallbackApi, toast: fallbackToast, loadMessages: () => {}, renderAll: () => {}, refreshDevices: () => {}, refreshTokens: () => {} };
const $ = (id) => document.getElementById(id);
const el = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k === 'html') node.innerHTML = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children) if (c) node.appendChild(c);
  return node;
};
const escapeHtml = (s) =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** 复制文本：优先 Clipboard API，失败回退 textarea（老 Safari / 非安全上下文） */
async function copyToClipboard(text) {
  const s = String(text || '');
  try {
    await navigator.clipboard.writeText(s);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = s;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-1000px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }
}

/** 生成「贴给 AI agent 就能在本机完成加入」的命令：CLI 路径 / 服务端地址 / 设备名都填好 */
export function agentJoinCommand(kind, { label } = {}) {
  const base = String(location.origin || '').replace(/\/+$/, '');
  const name = String(label || '').trim().replace(/"/g, '');
  const cli = '~/.agents/skills/anydoor/scripts/ad.mjs';
  if (kind === 'status') return `node ${cli} pair status --wait`;
  return `node ${cli} pair request --server ${base}${name ? ` --label "${name}"` : ''} --wait`;
}

const LS_ENV = 'locallink_env';
const LS_WORK_CACHE = 'locallink_work_cache';
const LS_GATE_NAME = 'locallink_gate_name';

export const isPersonal = () => store.state.serverInfo?.personal === true;

/** 移动端视口判定（≤768px）：app.js 与 v2.js 统一用这一处（R5，避免各处 matchMedia 判定分叉） */
const mobileViewportMq = window.matchMedia('(max-width: 767px)');
export const isMobileViewport = () => mobileViewportMq.matches;
/**
 * 谁能看到并执行「审批」：管理员。
 *
 * 「管理员」在本产品里有三种拿到方式，都是同一个人（你）：
 *   1. 本机装了组件 → 免登录的设备会话（个人模式下与服务端 isOwnerSession 等价，即本机主人）；
 *   2. 主口令认领（master）——没装组件时的兜底；
 *   3. SSH 认证（scopes 含 admin）——公司内网运维身份。
 *
 * 不算的：访客、无代理身份（agentless，CI/外部项目签出来的令牌）。
 * 判定必须跟服务端 isOwnerSession 对齐，否则会出现「按钮在但点了 403」。
 *
 * D-09：不再限制 personal——LAN 模式的 SSH 认证管理员同样能看到审批入口
 * （grant/token 审批 API 在 LAN 本就可用；新设备敲门那类是个人模式专属，
 * LAN 下拉不到待办，列表自然为空，不构成误导）。
 */
export const isApprover = () => {
  const me = store.state.me;
  if (!me || !me.authenticated) return false;
  // 只认「真的显示成管理员」的身份：👑 徽标那种（主口令 master 或 SSH 认证 admin）。
  // 普通设备会话只是「这台电脑的持有者」——它也能调审批接口，但界面不给他审批入口，
  // 免得出现「我不是管理员，为什么让我审批」的困惑。要审批先认证管理员（免口令：一条 SSH 命令）。
  return !!(me.isMaster || (me.scopes || []).includes('admin'));
};

export const isOwner = () => {
  const me = store.state.me;
  if (!me) return false;
  if (me.isMaster || me.isOwner) return true;
  return isPersonal() && me.loginMode === 'device';
};

// ================================================================ 服务器信息

export async function loadServerInfo() {
  try {
    const res = await fetch('/api/server/info', { credentials: 'same-origin' });
    const info = await res.json();
    store.state.serverInfo = info;
    return info;
  } catch {
    store.state.serverInfo = {};
    return null;
  }
}

// ================================================================ 门禁页（P1）

function detectOs() {
  const ua = navigator.userAgent;
  if (/iPhone|iPad|iPod|Android|Mobile/i.test(ua)) return { key: 'mobile', icon: '📱', text: '手机' };
  if (/Macintosh|Mac OS X/i.test(ua)) return { key: 'macos', icon: '🍎', text: 'macOS' };
  if (/Windows/i.test(ua)) return { key: 'windows', icon: '🪟', text: 'Windows' };
  if (/Linux|X11|CrOS/i.test(ua)) return { key: 'linux', icon: '🐧', text: 'Linux' };
  return { key: 'desktop', icon: '💻', text: '电脑' };
}

let gateState = null;

export function maybeShowGate(me) {
  if (!isPersonal()) return false;
  if (me && me.authenticated) return false;
  renderGate();
  return true;
}

  // ================================================================ 门禁页（P1，对齐原型 v3）
  const ICO_LOCK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>';
  const ICO_DICE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1" fill="currentColor"/><circle cx="15.5" cy="8.5" r="1" fill="currentColor"/><circle cx="12" cy="12" r="1" fill="currentColor"/><circle cx="8.5" cy="15.5" r="1" fill="currentColor"/><circle cx="15.5" cy="15.5" r="1" fill="currentColor"/></svg>';
  const ICO_CHEVRON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>';
  const ICO_EYE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';

  function renderGate() {
    const os = detectOs();
    const root = $('v2-gate');
    root.innerHTML = '';
    root.classList.remove('hidden');
    document.body.classList.add('v2-gate-mode');

    // —— 随机名字 / 头像
    // 名字池：生活化 + 算法/大模型风味（与服务端 server/src/names.js 保持同一套路）
    const ADJ = ['安静的','好奇的','打盹的','发光的','忙碌的','温柔的','机灵的','慢吞吞的','爱思考的','会飞的','贪吃的','靠谱的',
      '收敛了的','过拟合的','稀疏的','递归的','带梯度的','量化的','端到端的','自适应的'];
    const NOUN = ['柠檬','水獭','海豹','刺猬','猫头鹰','章鱼','企鹅','杯子','灯泡','树懒','陀螺','面包','灯塔','邮筒','沙漏','风筝',
      '三次样条','快速傅里叶','蒙特卡洛','动态规划','梯度下降','卡尔曼滤波','小波变换','拓扑排序','红黑树','哈希表',
      '注意力机制','位置编码','思维链','知识蒸馏','词向量','上下文窗口','多头注意力','专家混合'];

    // 头像：动物/植物 + 数学与算力意象，跟名字的技术味对得上
    const EMOJIS = ['🦊','🐼','🐨','🦉','🐙','🦔','🐧','🦄','🐳','🌵','🍋','🍑','🌰','🪐','🎈','🧩','🛰️','🪁','🎐','🫧',
      '📐','📈','🧮','🧠','⚙️','🔢','🧬','⚛️','🛠️','🔭'];
    const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

    let chosenEmoji = pick(EMOJIS);
    const nameInput = el('input', {
      class: 'g-input',
      type: 'text',
      maxlength: '24',
      placeholder: '输入设备名称',
      value: localStorage.getItem(LS_GATE_NAME) || '',
    });
    if (!nameInput.value) nameInput.value = pick(ADJ) + pick(NOUN);
    // R8 键盘流（ux #18）：输入完回车即申请，不必找鼠标；忽略中文输入法组词回车
    nameInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.isComposing) {
        ev.preventDefault();
        joinBtn?.click();
      }
    });

    const avatarBtn = el('button', {
      class: 'g-avatar',
      type: 'button',
      title: '点击切换头像',
      text: chosenEmoji,
      onclick: () => {
        chosenEmoji = pick(EMOJIS.filter((e) => e !== chosenEmoji));
        avatarBtn.textContent = chosenEmoji;
      },
    });
    const randomBtn = el('button', {
      class: 'g-suffix',
      type: 'button',
      title: '随机生成名称',
      html: ICO_DICE,
    });
    randomBtn.onclick = () => {
      nameInput.value = pick(ADJ) + pick(NOUN);
      chosenEmoji = pick(EMOJIS.filter((e) => e !== chosenEmoji));
      avatarBtn.textContent = chosenEmoji;
      randomBtn.classList.add('spinning');
      setTimeout(() => randomBtn.classList.remove('spinning'), 320);
    };

    // —— 三个步骤容器
    const stepKnock = el('div');
    const stepWait = el('div', { class: 'hidden' });
    const stepDone = el('div', { class: 'hidden' });

    // ① 填写设备名 + 申请加入
    const fieldHeader = el('div', { class: 'g-field-header' });
    fieldHeader.append(
      el('label', { class: 'g-field-label', text: '设备名称' }),
      el('span', { class: 'g-os-tag', title: '自动识别当前系统' }, el('span', { text: os.icon }), el('span', { text: os.text }))
    );
    const deviceRow = el('div', { class: 'g-device-row' });
    const inputWrap = el('div', { class: 'g-input-wrap' });
    inputWrap.append(nameInput, randomBtn);
    deviceRow.append(avatarBtn, inputWrap);
    const joinBtn = el('button', {
      class: 'g-btn g-btn-primary',
      type: 'button',
      text: '申请加入',
      onclick: () => doKnock(),
    });
    // 让本机 AI agent 替你加入：命令里路径/服务端地址/设备名都填好，贴给 Claude/Codex 直接就能跑
    const agentBtn = el('button', {
      class: 'g-btn g-btn-ghost g-agent-btn',
      type: 'button',
      text: '🤖 复制命令，让 AI agent 加入',
      title: '复制后粘给本机的 Claude / Codex，它会替你敲门、等待审批并拿到身份',
      onclick: async () => {
        const ok = await copyToClipboard(agentJoinCommand('knock', { label: nameInput.value.trim() }));
        if (ok) setStatus('命令已复制——粘给本机的 AI 就能完成加入（主人那边批一下就行）');
        else setStatus(`复制失败，手动复制这行：\n${agentJoinCommand('knock', { label: nameInput.value.trim() })}`, true);
      },
    });
    stepKnock.append(fieldHeader, deviceRow, joinBtn, agentBtn);

    // ② 等待审批
    const codeDisplay = el('div', { class: 'g-code-box' });
    const backBtn = el('button', {
      class: 'g-btn g-btn-ghost',
      type: 'button',
      text: '返回修改',
      onclick: () => resetGate(),
    });
    stepWait.append(codeDisplay, backBtn);

    // ③ 主口令认领（折叠）
    const claimPanel = el('div', { class: 'g-claim-panel' });
    const claimInner = el('div', { class: 'g-claim-inner' });
    const claimBox = el('div', { class: 'g-claim-box' });
    const masterInput = el('input', {
      class: 'g-input',
      type: 'password',
      placeholder: '个人主口令',
      autocomplete: 'off',
    });
    const pwdToggle = el('button', {
      class: 'g-suffix',
      type: 'button',
      title: '显示/隐藏口令',
      html: ICO_EYE,
    });
    pwdToggle.onclick = () => {
      masterInput.type = masterInput.type === 'password' ? 'text' : 'password';
    };
    // R8 键盘流：主口令输入完回车即验证
    masterInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.isComposing) {
        ev.preventDefault();
        claimBtn?.click();
      }
    });
    const claimWrap = el('div', { class: 'g-input-wrap' });
    claimWrap.append(masterInput, pwdToggle);
    const claimBtn = el('button', {
      class: 'g-btn g-btn-dark',
      type: 'button',
      text: '验证并激活',
      onclick: () => doClaim(),
    });
    claimBox.append(
      el('p', { class: 'g-claim-desc', text: '首次使用时输入主口令，把这台设备设为管理员。' }),
      claimWrap,
      claimBtn
    );
    claimInner.append(claimBox);

    // —— 免口令路径：能 SSH 登录服务器的人，本来就是主人。
    //   不用口令、不用组件：生成一条命令，在终端回车，浏览器轮询到批准即拿 1 年管理员会话。
    const sshBox = el('div', { class: 'g-ssh-box' });
    const sshCmd = el('pre', { class: 'g-ssh-cmd mono-text hidden' });
    const sshStatus = el('div', { class: 'g-ssh-status' });
    const sshBtn = el('button', {
      class: 'g-btn g-btn-ghost',
      type: 'button',
      text: '🖥️ 能 SSH 登录服务器？用一条命令免口令进入',
    });
    let sshTimer = null;
    sshBtn.onclick = async () => {
      if (sshTimer) {
        clearInterval(sshTimer);
        sshTimer = null;
      }
      sshBtn.disabled = true;
      sshStatus.textContent = '正在生成命令…';
      try {
        const data = await ctx.api('/api/auth/ssh-challenge', { method: 'POST', body: JSON.stringify({}) });
        sshCmd.textContent = data.command;
        sshCmd.classList.remove('hidden');
        sshStatus.textContent = '把上面这条粘到终端回车（2 分钟内有效）';
        try {
          await navigator.clipboard.writeText(data.command);
          sshStatus.textContent = '命令已复制，粘到终端回车即可（2 分钟内有效）';
        } catch {
          // 复制被拦截：用户手选
        }
        const deadline = data.expiresAt;
        sshTimer = setInterval(async () => {
          if (Date.now() > deadline) {
            clearInterval(sshTimer);
            sshTimer = null;
            sshStatus.textContent = '命令已过期，点上面的按钮重新生成';
            return;
          }
          try {
            const r = await ctx.api('/api/auth/ssh-claim', {
              method: 'POST',
              body: JSON.stringify({ challengeId: data.challengeId }),
            });
            if (r?.status === 'approved') {
              clearInterval(sshTimer);
              sshTimer = null;
              sshStatus.textContent = '✅ 已验证，正在进入…';
              setTimeout(() => location.reload(), 600);
            }
          } catch {
            // 还没核销 / 已被消费：下一轮再看
          }
        }, 1500);
      } catch (err) {
        sshStatus.textContent = friendlyError('生成免口令命令', err);
      } finally {
        sshBtn.disabled = false;
      }
    };
    sshBox.append(sshBtn, sshCmd, sshStatus);
    claimInner.append(sshBox);

    claimPanel.append(claimInner);
    // 主口令只是「本机没装组件」（新机器 / 组件坏了）时的兜底：检测到本机组件就把这条收起来，
    // 否则用户会以为非输口令不可。识别失败再露出来，保证还有路可走。
    const claimToggle = el('button', {
      class: 'g-claim-toggle hidden',
      type: 'button',
      'aria-expanded': 'false',
      html: ICO_CHEVRON + '<span>没有装组件？用主口令认领为管理员</span>',
    });
    claimToggle.onclick = () => {
      const open = claimPanel.classList.toggle('open');
      claimToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (open) setTimeout(() => masterInput.focus(), 180);
    };

    let hasSelfCandidate = false;

    /** 口令入口只在「本机没有在线的组件」时出现；有组件就完全不需要口令 */
    function syncClaimVisibility() {
      const hide = hasSelfCandidate;
      claimToggle.classList.toggle('hidden', hide);
      claimPanel.classList.toggle('hidden', hide);
      if (hide) {
        claimPanel.classList.remove('open');
        claimToggle.setAttribute('aria-expanded', 'false');
      }
    }

    // ①.5 本机自动识别（优先于一切手动步骤）
    // 浏览器 Local Network Access 会拦掉页面去读 127.0.0.1:8137 的自证，所以改由服务端看
    // 「哪个在线 Agent 的出口 IP 与本浏览器相同」——本机装了组件时，正常一秒就进去了。
    const selfPanel = el('div', { class: 'g-self-panel hidden' });

    async function trySelfClaim() {
      let info;
      try {
        const r = await fetch('/api/auth/ip-claim', { credentials: 'same-origin' });
        const j = await r.json();
        info = j?.data;
      } catch {
        return false;
      }
      if (!info?.enabled || !info.candidates?.length) return false;
      hasSelfCandidate = true;
      const c = info.candidates.length === 1 ? info.candidates[0] : null;
      if (info.auto && c) return doSelfClaim(c.deviceId, c.label);
      // 让人看一眼再点：同一出口 IP 可能有多台设备（家里/办公室 NAT 下），必须能选。
      selfPanel.innerHTML = '';
      selfPanel.append(
        el('div', { class: 'g-self-title', text: '💻 检测到这台电脑的本机组件' }),
        el('div', { class: 'g-self-list' },
          ...info.candidates.map((d) =>
            el('button', {
              class: 'g-btn g-btn-primary',
              type: 'button',
              text: `用「${d.label || d.deviceId.slice(0, 8)}」进入`,
              onclick: () => doSelfClaim(d.deviceId, d.label),
            })
          )),
        el('div', { class: 'g-self-hint', text: '不需要输主口令：本机组件已连在这个服务端上。' })
      );
      selfPanel.classList.remove('hidden');
      return true;
    }

    async function doSelfClaim(deviceId, label) {
      setStatus('正在用本机身份登录…');
      try {
        await ctx.api('/api/auth/ip-claim', { method: 'POST', body: JSON.stringify({ deviceId }) });
        setStatus(`已识别本机组件「${label || ''}」，正在进入…`);
        setTimeout(() => location.reload(), 600);
        return true;
      } catch (err) {
        setStatus(friendlyError('本机自动登录', err), true);
        return false;
      }
    }

    const statusMsg = el('p', { class: 'g-status' });
    const setStatus = (text, isError) => {
      statusMsg.textContent = text || '';
      statusMsg.className = 'g-status' + (text ? ' show' : '') + (isError ? ' error' : '');
    };

    // —— 卡片骨架
    const card = el('main', { class: 'g-card' });
    const header = el('header', { class: 'g-header' });
    header.append(
      el('div', { class: 'g-brand' }, el('img', { src: 'icon.svg', alt: 'AnyDoor' }), el('span', { text: 'AnyDoor' })),
      el('span', { class: 'g-net', html: ICO_LOCK + '<span>设备网门禁</span>' })
    );
    card.append(
      header,
      el('h1', { class: 'g-title', text: '加入设备网' }),
      selfPanel,
      el('p', { class: 'g-claim-desc', text: '给这台设备起个名字，管理员同意后即可加入，之后就能互相收发文件与文本。' }),
      stepKnock,
      stepWait,
      stepDone,
      el('div', { class: 'g-divider' }),
      claimToggle,
      claimPanel,
      statusMsg
    );
    root.append(card);

    // 进页面先问一句服务端「这台电脑有没有在线的本机组件」：
    //   有 → 只显示「用 XXX 进入」，口令入口彻底不出现（本机能连服务器就已经是身份了）
    //   没有 → 口令入口露出来，作为新机器/组件缺失时的兜底
    trySelfClaim().then(() => syncClaimVisibility());

    let pollTimer = null;
    let countdownTimer = null;

    function resetGate() {
      gateState = null;
      stepKnock.classList.remove('hidden');
      stepWait.classList.add('hidden');
      stepDone.classList.add('hidden');
      codeDisplay.innerHTML = '';
      joinBtn.disabled = false;
      joinBtn.textContent = '申请加入';
      syncClaimVisibility();
      clearInterval(pollTimer);
      clearInterval(countdownTimer);
      setStatus('');
    }

    async function doKnock() {
      const deviceName = nameInput.value.trim();
      if (!deviceName) {
        setStatus('先给这台设备起个名字', true);
        nameInput.focus();
        return;
      }
      localStorage.setItem(LS_GATE_NAME, deviceName);
      joinBtn.disabled = true;
      joinBtn.textContent = '正在敲门…';
      setStatus('');
      try {
        const res = await ctx.api('/api/pair/request', {
          method: 'POST',
          body: JSON.stringify({
            deviceName,
            platform: os.key,
            deviceKind: os.key === 'mobile' ? 'mobile' : 'desktop',
            avatarEmoji: chosenEmoji,
          }),
        });
        gateState = res;
        joinBtn.disabled = false;
        joinBtn.textContent = '申请加入';
        stepKnock.classList.add('hidden');
        stepWait.classList.remove('hidden');
        claimToggle.classList.add('hidden');
        claimPanel.classList.add('hidden');
        claimPanel.classList.remove('open');

        codeDisplay.innerHTML = '';
        const codeEl = el('div', { class: 'g-code6', text: `「${deviceName}」` });
        const countdown = el('div', { class: 'g-countdown' });
        // 不再展示 6 位确认码：审批人看的是「谁在敲门」（名字/平台/IP），本来就不需要口对口核代码。
        // 门禁页这边只等结果；换成「把这步交给 AI」的复制命令，方便人切去 agent 里继续。
        const agentWaitBtn = el('button', {
          class: 'g-btn g-btn-ghost g-agent-btn',
          type: 'button',
          text: '🤖 复制命令，让 AI agent 接手等待',
          title: '粘给本机的 Claude / Codex，它会等到批准并自动拿到设备身份',
          onclick: async () => {
            const ok = await copyToClipboard(agentJoinCommand('status'));
            setStatus(ok ? '命令已复制——粘给本机的 AI，它会等到批准并自动装上身份' : '复制失败，请手动复制', !ok);
          },
        });
        codeDisplay.append(
          el('div', { class: 'g-code-label', text: '等待主人审批 · 在任一已加入的设备上打开网页，点「同意加入」即可' }),
          codeEl,
          countdown,
          agentWaitBtn
        );
        const tick = () => {
          const left = Math.max(0, Math.round((res.expiresAt - Date.now()) / 1000));
          countdown.innerHTML = `<span class="dot dot-green dot-pulse"></span> 有效剩余 <strong>${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}</strong>`;
          if (left <= 0) {
            clearInterval(countdownTimer);
            clearInterval(pollTimer);
            setStatus('这次申请已过期，请重新敲门', true);
            resetGate();
          }
        };
        tick();
        countdownTimer = setInterval(tick, 1000);
        pollTimer = setInterval(poll, 1500);
      } catch (err) {
        joinBtn.disabled = false;
        joinBtn.textContent = '申请加入';
        setStatus(friendlyError('申请加入', err), true);
      }
    }

    async function poll() {
      if (!gateState) return;
      let data;
      try {
        const res = await fetch(`/api/pair/status/${gateState.requestId}?pollSecret=${encodeURIComponent(gateState.pollSecret)}`, {
          credentials: 'same-origin',
        });
        data = await res.json();
      } catch {
        return;
      }
      if (data.status === 'pending') return;
      clearInterval(pollTimer);
      clearInterval(countdownTimer);
      if (data.status === 'rejected') {
        stepWait.classList.add('hidden');
        stepKnock.classList.remove('hidden');
        syncClaimVisibility();
        setStatus('这次请求被拒绝了，可以重新敲门', true);
        return;
      }
      if (data.status === 'approved') {
        stepWait.classList.add('hidden');
        stepDone.classList.remove('hidden');
        claimToggle.classList.add('hidden');
        renderApproved(deviceInstallHint(data));
      }
    }

    async function doClaim() {
      const pass = masterInput.value;
      if (!pass) {
        setStatus('请输入个人主口令', true);
        masterInput.focus();
        return;
      }
      claimBtn.disabled = true;
      claimBtn.textContent = '验证中…';
      setStatus('');
      try {
        await ctx.api('/api/auth/master-login', { method: 'POST', body: JSON.stringify({ passphrase: pass }) });
        claimBtn.textContent = '已激活，正在进入…';
        setStatus('验证通过，这台设备已成为管理员');
        setTimeout(() => location.reload(), 500);
      } catch (err) {
        claimBtn.disabled = false;
        claimBtn.textContent = '验证并激活';
        setStatus(friendlyError('验证主口令', err), true);
        masterInput.focus();
      }
    }

    function deviceInstallHint(data) {
      const origin = location.origin;
      const isWin = os.key === 'windows';
      const isMobile = os.key === 'mobile';
      const tok = (data.install.ps1Url.match(/\/pair\/([^/]+)\//) || [])[1] || '';
      const BS = String.fromCharCode(92);
      return {
        isWin,
        isMobile,
        token: tok,
        cmdFileUrl: tok ? `${origin}/pair/${tok}/install.cmd` : '',
        cmd: isWin
          ? `powershell -NoProfile -ExecutionPolicy Bypass -Command "iwr ${origin}${data.install.ps1Url} -OutFile $env:TEMP${BS}ad.ps1 -UseB; & $env:TEMP${BS}ad.ps1"`
          : `curl -fsSL ${origin}${data.install.shUrl} | sh`,
        deviceId: data.deviceId || '',
      };
    }

    function renderApproved(hint) {
      stepDone.innerHTML = '';
      const success = el('div', { class: 'g-success' });
      success.append(
        el('span', { text: '✅' }),
        el('div', {},
          el('div', { class: 'g-success-title', text: '这台设备已加入这个设备网' }),
          el('div', { class: 'g-success-sub', text: '最后一步：让它常驻后台，才能收发消息与文件。' }))
      );

      if (hint.isMobile) {
        const cardBox = el('div', { class: 'g-claim-box' });
        cardBox.append(
          el('p', { class: 'g-claim-desc', text: '手机端无需安装任何东西：现在就能收发文本与文件、审批新设备。想更顺手可在浏览器菜单里选「添加到主屏幕」。' })
        );
        stepDone.append(success, cardBox, el('button', { class: 'g-btn g-btn-primary', type: 'button', text: '进入设备网', onclick: () => location.reload() }));
        return;
      }

      const statusLine = el('div', { class: 'g-detect waiting' });
      const setDetect = (text, state) => {
        statusLine.className = 'g-detect ' + (state || '');
        statusLine.innerHTML = '';
        statusLine.append(el('span', { class: 'g-detect-dot' }), el('span', { text }));
      };
      setDetect('等待安装…装好后这里会自动变成「已上线」', 'waiting');

      const cmdBox = el('div', { class: 'g-cmd-box' });
      cmdBox.append(el('code', { text: hint.cmd }));
      const actions = el('div', { class: 'g-actions-row' });
      const copyBtn = el('button', {
        class: 'g-btn g-btn-primary',
        type: 'button',
        text: '一键复制安装命令',
        onclick: async () => {
          try {
            await navigator.clipboard.writeText(hint.cmd);
            copyBtn.textContent = '已复制，去终端粘贴';
            setStatus('命令已复制，30 分钟内有效');
            setTimeout(() => (copyBtn.textContent = '一键复制安装命令'), 4000);
          } catch {
            setStatus('复制失败，请手动选择命令文本', true);
          }
        },
      });
      actions.append(copyBtn);
      if (hint.isWin) {
        actions.append(
          el('a', { class: 'g-btn g-btn-ghost', href: hint.cmdFileUrl, download: 'AnyDoor-Setup.cmd', text: '下载双击安装' })
        );
      }

      const stepper = el('div', { class: 'g-stepper' });
      [
        ['1', '验证服务器身份'],
        ['2', '装 Node.js（已装则跳过）'],
        ['3', '装后台服务（开机自启 · 默认可收发）'],
        ['4', '装 AI 跨机工具'],
      ].forEach(([n, t]) => {
        stepper.append(el('div', { class: 'g-step' }, el('b', { text: n + '. ' }), el('span', { text: t })));
      });

      const help = el('details', { class: 'g-claim-toggle' });
      help.append(el('summary', { text: '安装失败？看常见原因' }));
      const ul = el('ul', { class: 'g-claim-desc', style: 'padding-left:18px;margin-top:8px;' });
      [
        '被杀毒软件拦截：允许运行，或暂时关闭实时防护后重试。',
        '公司网络限制：把服务器域名加入白名单，或换手机热点。',
        '提示链接过期：安装链接 30 分钟有效，回上一页重新敲门。',
        '仍然失败：先手动装 Node 22（nodejs.org）再重跑安装包。',
      ].forEach((t) => ul.append(el('li', { text: t })));
      help.append(ul);

      const enter = el('button', {
        class: 'g-btn g-btn-ghost',
        type: 'button',
        text: '进入设备网',
        onclick: () => location.reload(),
        style: 'margin-top:10px',
      });

      stepDone.append(success, statusLine, cmdBox, actions, stepper, help, enter);

      startLocalDetect(hint.deviceId, () => {
        setDetect('已检测到本机服务上线，正在进入…', 'online');
        setTimeout(() => location.reload(), 1400);
      });
    }
  }


/** 轮询 127.0.0.1 identity：命中本机 deviceId 说明后台服务已装好并上线（最多 5 分钟） */
function startLocalDetect(deviceId, onOnline) {
  let tries = 0;
  const timer = setInterval(async () => {
    tries += 1;
    if (tries > 150) return clearInterval(timer);
    for (let port = 8137; port <= 8146; port++) {
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 400);
        const res = await fetch('http://127.0.0.1:' + port + '/identity', { cache: 'no-store', signal: ctrl.signal });
        clearTimeout(t);
        if (!res.ok) continue;
        const id = await res.json();
        if (id && id.deviceId && (!deviceId || id.deviceId === deviceId)) {
          clearInterval(timer);
          onOnline(id);
          return;
        }
      } catch {
        // 该端口没有 Agent
      }
    }
  }, 2000);
  return timer;
}

function formatCode(code6) {
  const s = String(code6 || '');
  return s.length === 6 ? `${s.slice(0, 3)} ${s.slice(3)}` : s;
}


/** 兜底屏：既要说明发生了什么，也要给出可点的下一步（绝不留空白页） */
export function showRecoveryScreen({ title = '暂时没能连上', desc = '', actions = [] } = {}) {
  const root = $('v2-gate');
  if (!root) return;
  root.innerHTML = '';
  root.classList.remove('hidden');
  document.body.classList.add('v2-gate-mode');

  const card = el('div', { class: 'gate-card' });
  card.append(
    el('div', { class: 'gate-logo-row' },
      el('div', { class: 'gate-brand' }, el('img', { src: 'icon.svg', class: 'gate-logo-img', alt: 'AnyDoor' }), el('span', { class: 'gate-brand-name', text: 'AnyDoor' })),
      el('span', { class: 'gate-badge', text: '🔒 设备网门禁' })
    ),
    el('h1', { class: 'gate-title', text: title }),
    desc ? el('p', { class: 'gate-desc', text: desc }) : null
  );
  const row = el('div', { class: 'gate-actions-row' });
  for (const a of actions) {
    row.append(
      el('button', {
        class: `btn ${a.primary ? 'btn-primary' : 'btn-secondary'} btn-lg`,
        type: 'button',
        text: a.label,
        onclick: a.onClick,
      })
    );
  }
  card.append(row);
  root.append(el('div', { class: 'gate-wrap' }, card));
}

/** 门禁页（未认证时的正常入口）；若服务端信息都拿不到，退化为兜底屏 */
export function ensureGate(me, reason) {
  if (maybeShowGate(me)) return true;
  const info = store.state.serverInfo || {};
  const known = Object.prototype.hasOwnProperty.call(info, 'personal');
  if (!known) {
    showRecoveryScreen({
      title: '暂时没能连上这台服务器',
      desc: reason || '可能刚在重启，或当前网络到不了它。点「重新连接」重试即可。',
      actions: [
        { label: '重新连接', primary: true, onClick: () => location.reload() },
      ],
    });
    return true;
  }
  return false;
}

// ================================================================ 环境切换（P4/P5）

let env = null; // 'personal' | 'work'

export function currentEnv() {
  return env;
}

/** work 环境快照：仅在局域网模式（公司服）页面里写入本机 localStorage，绝不经过任何网络 */
let workCacheTimer = null;
export function saveWorkCache() {
  if (isPersonal()) return; // 红线：个人云端页面不写公司缓存，也绝不上传
  if (workCacheTimer) return;
  workCacheTimer = setTimeout(() => {
    workCacheTimer = null;
    writeWorkCacheNow();
  }, 800);
}

function writeWorkCacheNow() {
  const devices = store.state.devices.map((d) => ({
    deviceId: d.deviceId,
    label: d.label || d.name,
    avatar: d.avatar,
    platform: d.platform,
    hostname: d.hostname,
    presence: d.presence,
    online: !!d.online,
    status: d.status,
  }));
  const messages = {};
  for (const [deviceId, list] of store.state.messages.entries()) {
    messages[deviceId] = list.slice(-120);
  }
  try {
    localStorage.setItem(
      cacheKeyFor(normalizeOrigin(location.origin)),
      JSON.stringify({ updatedAt: Date.now(), devices, messages })
    );
  } catch {
    // 容量不足时静默放弃（离线缓存尽力而为）
  }
}

// 环境（设备网）清单：成员资格唯一来自本机 agent 自报，不再预置、不再读服务端配置
const LS_ENV_META = 'locallink_env_meta'; // 只存显示名/图标（用户可改名），不含成员资格
const LS_ENVS_LEGACY = 'locallink_envs'; // 旧版自己编的清单，仅用于一次性迁移

function normalizeOrigin(url) {
  const s = String(url || '').trim();
  if (!/^https?:\/\//i.test(s)) return '';
  try {
    return new URL(s).origin;
  } catch {
    return '';
  }
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function _defaultPort(u) {
  return u.port || (u.protocol === 'https:' ? '443' : '80');
}

/**
 * 判断两个 origin 是不是「同一个设备网」。
 *
 * 2026-12-08 修复：以前是字符串全等比较，于是同一台服务端用两种入口访问时会被
 * 当成两个网——例如服务端 publicBaseUrl=https://192.168.1.108:8100，
 * 浏览器却从 https://127.0.0.1:8100 打开，左上角就冒出一个毫无意义的
 * 「🏢 去 192.168.1.108:8100 ↗」按钮（点过去还是同一个服务端）。
 *
 * 判据：端口相同，且其中一方是本机回环地址 → 视为同一个部署的不同入口。
 * 真正不同的设备网（公网 103.x、别人的服务器）端口或回环条件不满足，仍会显示。
 */
export function sameNetOrigin(a, b) {
  const na = normalizeOrigin(a);
  const nb = normalizeOrigin(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  // 首选判据：agent 自报的 baseUrl 是否就是「当前这个服务端」
  const pub = normalizeOrigin(store.state.serverInfo?.publicBaseUrl);
  if (pub) {
    if (na === pub) return true;
    // 当前页就是服务端本机（live === publicBaseUrl），而 agent 用回环地址写的 baseUrl
    try {
      if (nb === pub && LOOPBACK_HOSTS.has(new URL(na).hostname)) return true;
    } catch {
      /* ignore */
    }
    return false;
  }
  // 兜底（旧服务端没有 publicBaseUrl）：同端口 + 一方是本机回环
  try {
    const ua = new URL(na);
    const ub = new URL(nb);
    if (_defaultPort(ua) !== _defaultPort(ub)) return false;
    return LOOPBACK_HOSTS.has(ua.hostname) || LOOPBACK_HOSTS.has(ub.hostname);
  } catch {
    return false;
  }
}

const PRIVATE_HOST_RE = /^(localhost|127\.\d|10\.\d|192\.168\.\d|172\.(1[6-9]|2\d|3[01])\.\d|\[?::1\]?)/i;
function isPrivateOrigin(origin) {
  try {
    return PRIVATE_HOST_RE.test(new URL(origin).hostname);
  } catch {
    return false;
  }
}

function readEnvMeta() {
  try {
    const raw = JSON.parse(localStorage.getItem(LS_ENV_META) || 'null');
    if (raw && typeof raw === 'object') return raw;
  } catch {
    // 配置损坏当作没有
  }
  return {};
}

function writeEnvMeta(meta) {
  try {
    localStorage.setItem(LS_ENV_META, JSON.stringify(meta));
  } catch {
    // ignore
  }
}

/** 一个设备网在本机的显示名/图标（没改过就用默认：内网 🏢 / 公网 ☁️ + 域名） */
export function netDisplay(origin) {
  const meta = readEnvMeta()[origin] || {};
  let host = origin;
  try {
    host = new URL(origin).host;
  } catch {
    // 保持原字符串
  }
  return {
    icon: meta.icon || (isPrivateOrigin(origin) ? '🏢' : '☁️'),
    label: meta.label || host,
  };
}

/**
 * 本机「已加入设备网」清单（按 origin 去重）。两类证据合起来算：
 *
 *   1. 本机 Agent 自报 { profile, baseUrl }（新 agent 支持；每加入一个网就多一条）；
 *   2. **当前页面已经用本机设备身份登录**（loopback 自证成功的 deviceId）。
 *      这条是 2026-12-09 补的：老 agent 不自报 profile/baseUrl，只看第 1 条就永远只有一个网，
 *      于是另一边上只出现一个“跳转按钮”，下拉框永远不出现。
 *      用本机设备身份登录成功，本身就是「这台机器加入了这个网」的铁证，不是猜。
 *
 * 两条都没有（没跑 Agent / 只是访客）→ 不编，入口隐藏。
 */
export function joinedNets() {
  const agents = Array.isArray(store.state.localAgents) ? store.state.localAgents : [];
  const map = new Map();
  for (const a of agents) {
    const origin = normalizeOrigin(a && a.baseUrl);
    if (!origin) continue;
    const prev = map.get(origin) || { origin, profiles: [], deviceIds: [], ports: [] };
    const profile = String((a && a.profile) || '');
    if (profile && !prev.profiles.includes(profile)) prev.profiles.push(profile);
    if (a.deviceId && !prev.deviceIds.includes(a.deviceId)) prev.deviceIds.push(a.deviceId);
    if (a.identityPort && !prev.ports.includes(a.identityPort)) prev.ports.push(a.identityPort);
    map.set(origin, prev);
  }

  const live = normalizeOrigin(location.origin);
  const loopbackId = store.state.loopbackDeviceId || '';
  const hasLive = [...map.keys()].some((o) => sameNetOrigin(o, live));
  if (live && loopbackId && !hasLive) {
    const me = store.state.agentIdentity || {};
    map.set(live, {
      origin: live,
      profiles: me.profile ? [String(me.profile)] : [],
      deviceIds: [loopbackId],
      ports: me.identityPort ? [me.identityPort] : [],
    });
  }

  return [...map.values()].sort((a, b) =>
    sameNetOrigin(a.origin, live) ? -1 : sameNetOrigin(b.origin, live) ? 1 : a.origin.localeCompare(b.origin)
  );
}

/** 每个设备网一份本机快照（按 origin 分键，切网不串） */
function cacheKeyFor(origin) {
  return origin ? `locallink_cache_${origin}` : 'locallink_cache_unknown';
}

/**
 * 旧版状态迁移（只跑一次，跑完就删旧键）：
 *  - 旧 `locallink_envs` 里自编的清单 → 只继承显示名/图标到 LS_ENV_META（成员资格不再继承）；
 *  - 旧固定键 `locallink_work_cache` → 搬到它那个 origin 名下（否则切网后旧快照会丢）；
 *  - 旧 env id（'personal'/'work'）→ 新 id（origin）。
 */
function migrateLegacyEnvState() {
  let legacy = null;
  try {
    legacy = JSON.parse(localStorage.getItem(LS_ENVS_LEGACY) || 'null');
  } catch {
    legacy = null;
  }
  if (Array.isArray(legacy) && legacy.length) {
    const meta = readEnvMeta();
    for (const item of legacy) {
      const origin = normalizeOrigin(item && item.origin);
      if (!origin || meta[origin]) continue;
      meta[origin] = { icon: item.icon || '', label: item.label || '' };
    }
    writeEnvMeta(meta);
    try {
      const legacyWorkOrigin = normalizeOrigin((legacy.find((e) => e && e.id === 'work') || {}).origin);
      const raw = localStorage.getItem(LS_WORK_CACHE);
      if (legacyWorkOrigin && raw && !localStorage.getItem(cacheKeyFor(legacyWorkOrigin))) {
        localStorage.setItem(cacheKeyFor(legacyWorkOrigin), raw);
      }
      const savedEnv = localStorage.getItem(LS_ENV);
      const hit = legacy.find((e) => e && e.id === savedEnv);
      if (hit) localStorage.setItem(LS_ENV, normalizeOrigin(hit.origin) || '');
    } catch {
      // ignore
    }
    try {
      localStorage.removeItem(LS_ENVS_LEGACY);
    } catch {
      // ignore
    }
  }
  try {
    localStorage.removeItem(LS_WORK_CACHE);
  } catch {
    // ignore
  }
}

/** 给某个设备网改名/换图标（只改本机显示，不影响网本身、不影响成员资格） */
function renameNet(origin) {
  const { icon, label } = netDisplay(origin);
  const next = window.prompt('这个设备网在本机的显示名（可加 emoji，例如「☁️ 我的云端」）', `${icon} ${label}`.trim());
  if (next === null) return false;
  const m = next.match(/^(\p{Extended_Pictographic}\uFE0F?)\s*(.*)$/u);
  const meta = readEnvMeta();
  meta[origin] = {
    icon: m ? m[1] : icon,
    label: m ? m[2].trim() || label : next.trim() || label,
  };
  writeEnvMeta(meta);
  return true;
}

/** 移动端「我的」面板里的设备网下拉：同样只列本机真加入过的网 */
function renderMobileEnvSelect() {
  const sel = $('v2-mobile-env');
  if (!sel) return;
  const field = sel.closest('label') || sel;
  const nets = joinedNets();
  sel.innerHTML = '';
  for (const net of nets) {
    const { icon, label } = netDisplay(net.origin);
    sel.append(el('option', { value: net.origin, text: `${icon} ${label}` }));
  }
  sel.value = env || normalizeOrigin(location.origin);
  field.classList.toggle('hidden', nets.length < 2);
}

/**
 * 设备网入口（两种模式共用）：只列本机「真加入过」的网。
 *  - 成员资格只看本机 Agent 自报（不预置、不猜、不读 config.cloudOrigin）；
 *  - 本机加入过 >1 个网 → 一视同仁出下拉（内网页与公网页同款，2026-12-09 改）；
 *  - 选中别的网 = 直接打开那个网址（跨 origin 读不到对方 localStorage，页内假切已废弃）；
 *  - 只加入当前这一个网 → 整块隐藏。
 */
function mountEnvBox() {
  const host = $('v2-env-switch');
  if (!host || host.dataset.bound === '1') return;
  host.dataset.bound = '1';
  migrateLegacyEnvState();
  host.innerHTML = '';

  const render = () => {
    const live = normalizeOrigin(location.origin);
    const nets = joinedNets();
    const others = nets.filter((n) => !sameNetOrigin(n.origin, live));
    host.innerHTML = '';

    if (!nets.length || !others.length) {
      host.classList.add('hidden');
      if (env && !sameNetOrigin(env, live)) setEnv(live, { silent: true });
      renderMobileEnvSelect();
      return;
    }

    // 只加入过 1 个别的网：一个跳转按钮就够（下拉只有一项没有意义）
    if (nets.length === 1) {
      const net = others[0];
      const { icon, label } = netDisplay(net.origin);
      host.append(
        el('button', {
          class: 'env-cloud-jump',
          type: 'button',
          title: `打开 ${net.origin}（本机已加入这个设备网${net.profiles.length ? '：' + net.profiles.join(' / ') : ''}）`,
          text: `${icon} 去 ${label} ↗`,
          onclick: () => {
            window.location.href = net.origin;
          },
        })
      );
      host.classList.remove('hidden');
      renderMobileEnvSelect();
      return;
    }

    const current = live;
    const select = el('select', { class: 'env-select', title: '切换设备网（只列本机真加入过的网，选中即打开该网址）' });
    for (const net of nets) {
      const { icon, label } = netDisplay(net.origin);
      const opt = el('option', { value: net.origin, text: `${icon} ${label}` });
      if (sameNetOrigin(net.origin, current)) opt.selected = true;
      select.append(opt);
    }
    select.onchange = () => goNet(select.value);
    const dot = el('span', { class: 'dot dot-green', title: '实时连接' });
    const editBtn = el('button', {
      class: 'env-edit',
      type: 'button',
      title: '给这个设备网改名 / 换图标（只改本机显示）',
      text: '✎',
      onclick: () => {
        if (renameNet(current)) {
          render();
          ctx.toast('已保存（只改本机显示，不影响设备网本身）', 'info');
        }
      },
    });
    host.append(dot, select, editBtn);
    host.classList.remove('hidden');
    renderMobileEnvSelect();
  };

  store.on('devices', render);
  store.on('localAgents', render); // 本机 agent 清单可能页面起来之后才探测到 / 刚装好
  const back = $('v2-offline-back');
  if (back) {
    // 按钮写“切回 <实时那个网的名字>”：以前写死“我的设备网”，在别人/公司服上也这么写就是胡说
    const { icon, label } = netDisplay(normalizeOrigin(location.origin));
    back.textContent = `切回 ${icon} ${label}`;
    back.onclick = () => setEnv(normalizeOrigin(location.origin));
  }

  const live = normalizeOrigin(location.origin);
  setEnv(live, { silent: true });
  render();
}

/** 选中别的设备网 = 直接打开那个网址：跨 origin 读不到对方数据，页内假切已废弃 */
function goNet(origin) {
  const target = normalizeOrigin(origin);
  const live = normalizeOrigin(location.origin);
  if (!target || sameNetOrigin(target, live)) {
    setEnv(live);
    return;
  }
  window.location.href = target;
}

function readEnvCache(id) {
  if (!id) return null;
  try {
    return JSON.parse(localStorage.getItem(cacheKeyFor(id)) || 'null');
  } catch {
    return null;
  }
}

/** 离开实时环境前把当前数据留在内存，切回来原样恢复（不重新请求、不闪） */
let liveSnapshot = null;

function takeLiveSnapshot() {
  liveSnapshot = {
    devices: store.state.devices.slice(),
    messages: new Map(store.state.messages),
    selectedDeviceId: store.state.selectedDeviceId,
  };
}

function restoreLiveSnapshot() {
  if (!liveSnapshot) return false;
  store.setDevices(liveSnapshot.devices);
  for (const [deviceId, list] of liveSnapshot.messages.entries()) store.setMessages(deviceId, list);
  if (liveSnapshot.selectedDeviceId) store.selectDevice(liveSnapshot.selectedDeviceId);
  liveSnapshot = null;
  return true;
}

function setOfflineStrip(visible, text) {
  const strip = $('v2-offline-strip');
  if (!strip) return;
  const label = strip.querySelector('.offline-strip-inner span');
  if (label && text) label.innerHTML = text;
  strip.classList.toggle('visible', !!visible);
}

function setEnv(next, { silent = false } = {}) {
  const live = normalizeOrigin(location.origin);
  const target = normalizeOrigin(next) || live;
  if (env === target) return;
  if (env === live && !liveSnapshot) takeLiveSnapshot();
  env = target;
  store.state.envId = target;
  try {
    localStorage.setItem(LS_ENV, target);
  } catch {
    // ignore
  }

  if (target === live) {
    store.state.readonly = false;
    if (!restoreLiveSnapshot()) ctx.refreshDevices?.();
    setOfflineStrip(false);
    ctx.renderAll?.();
  } else {
    const cache = readEnvCache(target);
    store.state.readonly = true;
    if (cache && Array.isArray(cache.devices) && cache.devices.length) {
      store.setDevices(
        cache.devices.map((d) => ({ ...d, online: false, status: 'cached', cached: true }))
      );
      for (const [deviceId, list] of Object.entries(cache.messages || {})) {
        store.setMessages(deviceId, list);
      }
      const when = new Date(cache.updatedAt || Date.now()).toLocaleString('zh-CN', { hour12: false });
      setOfflineStrip(
        true,
        `📴 <strong>离线只读</strong> · 本机缓存（${when}）· 数据未上传公网`
      );
    } else {
      store.setDevices([]);
      const where = target.replace(/^https?:\/\//, '') || '这个设备网的服务器';
      setOfflineStrip(
        true,
        `📴 <strong>还没有这个网的缓存</strong> · 在能访问 ${where} 的网络里打开一次就有了`
      );
    }
    ctx.renderAll?.();
  }
  store.emit('devices');
  if (!silent) ctx.toast(target === live ? '已切换到实时连接' : '已切换到本机缓存（只读）', 'info');
}

const fmtSize = (n) => {
  if (!n) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
};

// ================================================================ 实时审批（P2）
// 两个待办源（设计 2026-12-08-设备授权-grant.md §15.9）：
//   1. 新设备敲门（pair.request，已有）
//   2. 操作授权申请（grant.request，新增）——同一待办列表合并展示，手机上只做「批 / 不批」

const GRANT_SCOPE_NAMES = { read: '读取', transfer: '传文件', exec: '执行' };
const scopeNames = (scopes) => (scopes || []).map((s) => GRANT_SCOPE_NAMES[s] || s).join(' · ') || '（无）';

let pendingRequests = [];
let grantReqs = [];
let tokenReqs = [];
let pendingPollTimer = null;

export async function refreshPending({ quiet = true } = {}) {
  // 先按当前身份把「审批入口」的显隐刷一次，再决定要不要拉待办；
  // 否则非管理员/管理员的切换会导致铃铛一直停在 HTML 里的初始 hidden 状态。
  renderApprovalUi();
  if (!isApprover()) return;
  const jobs = [
    ctx
      .api('/api/pair/pending')
      .then((data) => {
        pendingRequests = data.requests || [];
      })
      .catch(() => {}),
    ctx
      .api('/api/grants?status=all')
      .then((res) => {
        grantReqs = res?.data?.requests || res?.requests || [];
      })
      .catch(() => {
        grantReqs = [];
      }),
    // CLI/AI 凭证申请：与上面两类待办合并展示（同一屏两三个“批 / 不批”按钮）
    ctx
      .api('/api/tokens/requests/pending')
      .then((res) => {
        tokenReqs = res?.requests || [];
      })
      .catch(() => {
        tokenReqs = [];
      }),
  ];
  await Promise.allSettled(jobs);
  renderApprovalUi();
}

function renderApprovalUi() {
  const strip = $('v2-approval-strip');
  const total = pendingRequests.length + grantReqs.length + tokenReqs.length;
  const badge = $('v2-approval-badge');
  const bell = $('v2-approval-bell');
  bell?.classList.toggle('hidden', !isApprover());
  badge?.classList.toggle('hidden', total === 0);
  if (badge) badge.textContent = String(total);
  const mobileBadge = $('v2-approve-badge');
  if (mobileBadge) mobileBadge.classList.toggle('visible', total > 0);

  strip.innerHTML = '';
  strip.classList.toggle(
    'visible',
    !!pendingRequests.length && currentEnv() === normalizeOrigin(location.origin)
  );
  for (const req of pendingRequests) {
    const row = el('div', { class: 'approval-row' });
    const info = el('div', { class: 'approval-info' });
    info.append(
      el('span', { class: 'approval-icon', text: '🔔' }),
      el('div', {}, el('div', { class: 'approval-title', text: `新设备敲门：${platformIcon(req.platform)} ${req.deviceName}` }), el('div', { class: 'approval-sub', text: `${platformLabel(req.platform)} · 来源 ${req.ip || '未知'}${req.deviceKind === 'mobile' ? ' · 📱 手机' : ''}` }))
    );
    // 不再给审批人看 6 位确认码：凭证只有敲门那边（requestId + pollSecret）能领，
    // 审批人判断「是不是我要放的那台」靠设备名/平台/IP 就够，对代码徒增噪音。
    const actions = el('div', { class: 'approval-actions' });
    actions.append(
      el('button', { class: 'btn btn-danger-soft small', text: '❌ 拒绝加入', onclick: () => decide(req, 'reject') }),
      el('button', { class: 'btn btn-success small', text: '✅ 同意加入', onclick: () => decide(req, 'approve') })
    );
    row.append(info, actions);
    strip.append(row);
  }
  renderMobileApprovals();
}

async function decide(req, action) {
  try {
    await ctx.api(`/api/pair/${encodeURIComponent(req.requestId)}/decide`, {
      method: 'POST',
      body: JSON.stringify({ action }),
    });
    ctx.toast(action === 'approve' ? `已同意「${req.deviceName}」加入，它在门禁页就能看到一键安装命令` : `已拒绝「${req.deviceName}」`, 'info');
    refreshPending();
  } catch (err) {
    ctx.toast(friendlyError(action === 'approve' ? '同意加入' : '拒绝加入', err), 'error');
    refreshPending();
  }
}

/** 手机端审批 Tab 内容：新设备敲门 + 操作授权申请 + CLI/AI 凭证申请三类待办合并（§15.9） */
function renderMobileApprovals() {
  const gbox = $('v2-grant-approve-list');
  const box = $('v2-approve-list');  if (gbox) {
    gbox.innerHTML = '';
    if (grantReqs.length) {
      gbox.append(el('div', { class: 'muted small-text', style: 'padding:0 12px 8px;', text: '🎫 操作授权申请' }));
    }
    for (const req of grantReqs) {
      const card = el('div', { class: 'approve-card' });
      card.append(
        el('div', { class: 'approve-card-title', text: `${req.granteeLabel} → ${req.targetLabel}` }),
        el('div', { class: 'approve-card-sub', text: `${scopeNames(req.scopes)} · 申请 ${req.days} 天${req.reason ? ` · ${req.reason}` : ''}` }),
        el('div', { class: 'approve-card-code mono-text', text: formatCode(req.code6) }),
        el('div', { class: 'approve-card-actions' },
          el('button', { class: 'btn btn-danger-soft', text: '❌ 拒绝', onclick: () => decideGrantReq(req, 'reject') }),
          el('button', { class: 'btn btn-success', text: '✅ 批准', onclick: () => decideGrantReq(req, 'approve') }))
      );
      gbox.append(card);
    }
    if (tokenReqs.length) {
      gbox.append(el('div', { class: 'muted small-text', style: 'padding:8px 12px 8px;', text: '🤖 AI / CLI 凭证申请' }));
    }
    for (const req of tokenReqs) {
      const card = el('div', { class: 'approve-card' });
      card.append(
        el('div', { class: 'approve-card-title', text: `${req.deviceLabel} 申请 AI/CLI` }),
        el('div', { class: 'approve-card-sub', text: `${scopeNames(req.scopes)} · ${req.days} 天${req.reason ? ` · ${req.reason}` : ''}` }),
        el('div', { class: 'approve-card-code mono-text', text: formatCode(req.code6) }),
        el('div', { class: 'approve-card-actions' },
          el('button', { class: 'btn btn-danger-soft', text: '❌ 拒绝', onclick: () => decideTokenReq(req, 'reject') }),
          el('button', { class: 'btn btn-success', text: '✅ 批准', onclick: () => decideTokenReq(req, 'approve') }))
      );
      gbox.append(card);
    }
  }
  if (!box) return;
  box.innerHTML = '';
  if (!pendingRequests.length && !grantReqs.length && !tokenReqs.length) {
    box.append(
      el('div', { class: 'muted small-text pad', text: '没有待审批的新设备' }),
      el('div', { class: 'muted small-text', style: 'padding:0 12px 12px;', text: '新设备在门禁页点「申请加入」、Agent 发起操作授权、或某台机器申请 AI/CLI 凭证后，会实时出现在这里，顶栏 🔔 也会亮红点。' })
    );
    return;
  }
  if (pendingRequests.length) {
    box.append(el('div', { class: 'muted small-text', style: 'padding:0 12px 8px;', text: '🔔 新设备敲门' }));
  }
  for (const req of pendingRequests) {
    const card = el('div', { class: 'approve-card' });
    card.append(
      el('div', { class: 'approve-card-title', text: `${platformIcon(req.platform)} ${req.deviceName}` }),
      el('div', { class: 'approve-card-sub', text: `${platformLabel(req.platform)} · ${req.ip || '未知 IP'}${req.deviceKind === 'mobile' ? ' · 📱' : ''}` }),
      el('div', { class: 'approve-card-actions' },
        el('button', { class: 'btn btn-danger-soft', text: '❌ 拒绝加入', onclick: () => decide(req, 'reject') }),
        el('button', { class: 'btn btn-success', text: '✅ 同意加入', onclick: () => decide(req, 'approve') }))
    );
    box.append(card);
  }
}

/** 手机上只做「批 / 不批」（§15.9：不显示改天数，快速决策） */
async function decideGrantReq(req, action) {
  let note = '';
  if (action === 'reject') {
    note = (window.prompt(`拒绝「${req.granteeLabel} → ${req.targetLabel}」的理由（必填，对方能看到）：`) || '').trim();
    if (!note) return; // 取消/空理由：不处理，留在待办里
  }
  try {
    await ctx.api(`/api/grants/${encodeURIComponent(req.requestId)}/decide`, {
      method: 'POST',
      body: JSON.stringify(action === 'approve' ? { action, days: req.days } : { action, note }),
    });
    ctx.toast(action === 'approve' ? `已批准「${req.granteeLabel} → ${req.targetLabel}」的授权（${req.days} 天）` : `已拒绝「${req.granteeLabel}」的授权申请`, 'info');
  } catch (err) {
    ctx.toast(friendlyError(action === 'approve' ? '批准授权' : '拒绝授权', err), 'error');
  }
  refreshPending();
}

/** CLI/AI 凭证申请的批 / 不批（批准后自动签发绑定该设备的凭证） */
async function decideTokenReq(req, action) {
  let note = '';
  if (action === 'reject') {
    note = (window.prompt(`拒绝「${req.deviceLabel}」的 AI/CLI 凭证申请，理由（必填，对方能看到）：`) || '').trim();
    if (!note) return;
  }
  try {
    await ctx.api(`/api/tokens/requests/${encodeURIComponent(req.requestId)}/decide`, {
      method: 'POST',
      body: JSON.stringify(action === 'approve' ? { action, days: req.days } : { action, note }),
    });
    ctx.toast(
      action === 'approve'
        ? `已批准「${req.deviceLabel}」的 AI/CLI 凭证（${req.days} 天），对方会自动拿到安装命令`
        : `已拒绝「${req.deviceLabel}」的凭证申请`,
      'info'
    );
  } catch (err) {
    ctx.toast(friendlyError(action === 'approve' ? '批准凭证' : '拒绝凭证', err), 'error');
  }
  refreshPending();
}

// ================================================================ 接入新设备弹窗（P3）

let qrTimer = null;

function mountAddDevice() {
  // 「接入新设备」只保留左侧栏的 ＋（原型做法），顶栏不再重复
  const sidebarBtn = $('v2-sidebar-add');
  if (!sidebarBtn) return;
  sidebarBtn.classList.toggle('hidden', !isPersonal() || !isOwner());
  sidebarBtn.onclick = openAddDeviceModal;
}

function openAddDeviceModal() {
  const overlay = $('v2-add-device-overlay');
  const trigger = document.activeElement;
  overlay.classList.remove('hidden');
  overlay._restoreFocus = () => { if (trigger && document.contains(trigger)) trigger.focus(); };
  renderAddDeviceModal('desktop');
  overlay.querySelector('button:not(.hidden), input:not(.hidden)')?.focus();
}

function closeAddDeviceModal() {
  const overlay = $('v2-add-device-overlay');
  overlay.classList.add('hidden');
  overlay._restoreFocus?.();
  clearInterval(qrTimer);
  qrTimer = null;
}

function renderAddDeviceModal(tab) {
  const box = $('v2-add-device-body');
  const title = $('v2-add-device-title');
  box.innerHTML = '';
  title.textContent = tab === 'desktop' ? '💻 接入电脑（Windows / macOS / Linux）' : '📱 接入手机（扫码即连）';

  const tabs = el('div', { class: 'modal-tabs' });
  tabs.append(
    el('button', { class: `modal-tab${tab === 'desktop' ? ' active' : ''}`, text: '💻 接入电脑', onclick: () => renderAddDeviceModal('desktop') }),
    el('button', { class: `modal-tab${tab === 'mobile' ? ' active' : ''}`, text: '📱 接入手机', onclick: renderAddDeviceModal.bind(null, 'mobile') })
  );
  box.append(tabs);

  if (tab === 'desktop') {
    const step1 = el('div', { class: 'pair-card' });
    const urlRow = el('div', { class: 'pair-url-row' });
    const url = location.origin;
    const urlText = el('code', { text: url });
    const copyUrl = el('button', {
      class: 'btn btn-secondary small',
      text: '复制网址',
      onclick: async () => {
        await navigator.clipboard.writeText(url).catch(() => {});
        ctx.toast('已复制敲门网址，发给新电脑浏览器打开即可', 'info');
      },
    });
    urlRow.append(urlText, copyUrl);
    step1.append(
      el('div', { class: 'pair-card-title' }, el('span', { text: '方式一：新电脑打开网址敲门（最省事）' }), el('span', { class: 'tag tag-online', text: '推荐' })),
      el('div', { class: 'muted small-text', text: '新电脑浏览器输入下面地址 → 点「申请加入」（或把页上那行命令复制给 AI，让它代劳）→ 你在这里点「同意」即可。' }),
      urlRow
    );
    const step2 = el('div', { class: 'pair-card' });
    step2.append(
      el('div', { class: 'pair-card-title' }, el('span', { text: '方式二：同意后自动生成安装命令' })),
      el('div', { class: 'muted small-text', text: '新电脑敲门前无需任何准备；你点「同意」后，它的门禁页会自动出现一条命令，一次装完后台服务和 AI 跨机工具。' })
    );
    box.append(step1, step2);
  } else {
    const panel = el('div', { class: 'qr-panel' });
    const qrBox = el('div', { class: 'qr-box' });
    const meta = el('div', { class: 'qr-meta' });
    panel.append(qrBox, meta);
    box.append(panel);
    createQr(qrBox, meta);
  }
}

async function createQr(qrBox, meta) {
  clearInterval(qrTimer);
  qrBox.innerHTML = '<div class="qr-loading">生成中…</div>';
  meta.innerHTML = '';
  try {
    const data = await ctx.api('/api/pair/qr-create', { method: 'POST', body: JSON.stringify({ label: '手机' }) });
    qrBox.innerHTML = qrSvgFor(data.url, { quietIcon: true });
    const countdown = el('div', { class: 'gate-countdown' });
    const refreshBtn = el('button', {
      class: 'btn btn-secondary small',
      text: '🔄 刷新二维码',
      onclick: () => createQr(qrBox, meta),
    });
    meta.append(
      countdown,
      el('div', { class: 'qr-lead', text: '用手机相机扫码，直接连入这个设备网' }),
      el('div', { class: 'qr-badges' },
        el('span', { class: 'tag tag-online', text: '扫码即连' }),
        el('span', { class: 'tag tag-safe', text: '免装 App' }),
        el('span', { class: 'tag tag-exec', text: '自动禁用远程命令' })),
      el('div', { class: 'muted small-text', text: '手机端仅用于收发文本、图片/文件及随时审批新电脑，不可被任何设备远程执行命令。' }),
      refreshBtn
    );
    const tick = () => {
      const left = Math.max(0, Math.round((data.expiresAt - Date.now()) / 1000));
      countdown.innerHTML = `<span class="dot dot-green dot-pulse"></span> 二维码有效剩余 <strong class="mono-text">${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}</strong>`;
      if (left <= 0) {
        clearInterval(qrTimer);
        qrBox.innerHTML = '<div class="qr-expired">二维码已过期</div>';
      }
    };
    tick();
    qrTimer = setInterval(tick, 1000);
  } catch (err) {
    qrBox.innerHTML = `<div class="qr-expired">${escapeHtml(friendlyError('生成二维码', err))}</div>`;
    meta.innerHTML = '';
    meta.append(el('button', { class: 'btn btn-secondary small', type: 'button', text: '🔄 重新生成', onclick: () => createQr(qrBox, meta) }));
  }
}

// ================================================================ 设备平台微标 / 唤醒

export function platformIcon(platform) {
  const p = String(platform || '').toLowerCase();
  if (p === 'macos' || p === 'mac') return '🍎';
  if (p === 'linux') return '🐧';
  if (p === 'windows') return '🪟';
  if (p === 'mobile' || p === 'ios' || p === 'android') return '📱';
  return '💻';
}

export function platformLabel(platform) {
  const p = String(platform || '').toLowerCase();
  if (p === 'macos') return 'macOS';
  if (p === 'linux') return 'Linux';
  if (p === 'windows') return 'Windows';
  if (p === 'mobile' || p === 'ios' || p === 'android') return '手机';
  return '';
}

/** 设备行补充：平台微标 + 状态标签（📴 缓存快照 / 💤 休眠可唤醒 / 📱 手机·可收发） */
export function decorateDeviceRow(dev, topNode) {
  // 多设备网时设备行带归属网徽标（R4：单网不显示，避免噪音）；当前列表即当前网，如实标注。
  // 设备网清单只来自本机 agent 自报的「已加入网」，不再读 localStorage 预置。
  try {
    const nets = joinedNets();
    if (nets.length > 1) {
      const current = currentEnv() || normalizeOrigin(location.origin);
      const { icon, label } = netDisplay(current);
      if (icon) {
        topNode.insertBefore(
          el('span', { class: 'micro-tag micro-net', text: icon, title: `设备网：${label}` }),
          topNode.firstChild
        );
      }
    }
  } catch {
    // 读不到设备网清单就不显示（宁缺勿假）
  }
  // 离线只读（缓存快照）：优先说明「这是本机快照，当前不在该网」，不叠加实时平台/休眠标签，
  // 避免出现「本机 + 离线」这种自相矛盾的呈现（G8）
  if (dev.cached) {
    topNode.insertBefore(
      el('span', {
        class: 'micro-tag micro-cached',
        text: '📴 缓存快照',
        title: '离线只读：正在看本机缓存的数据，当前不在该设备网',
      }),
      topNode.firstChild
    );
    return;
  }
  if (dev.deviceKind === 'mobile') {
    const nameText = String(dev.label || dev.name || '');
    const mobileIcon = /手机|phone|iphone|ipad|android/i.test(nameText) ? '📱' : '📱 手机';
    topNode.insertBefore(el('span', { class: 'micro-tag micro-mobile', text: mobileIcon, title: '手机设备' }), topNode.firstChild);
    topNode.append(el('span', { class: 'tag tag-safe', text: '可收发' }));
    return;
  }
  const p = platformIcon(dev.platform);
  if (p && p !== '💻') {
    topNode.insertBefore(el('span', { class: 'micro-tag', text: p, title: platformLabel(dev.platform) }), topNode.firstChild);
  }
  if (!dev.online && dev.status === 'sleep-wakeable') {
    topNode.append(el('span', { class: 'tag tag-exec', text: '💤 休眠可唤醒' }));
  }
}

/** 工作区头部：休眠设备的「⚡ 一键唤醒」 */
export async function wakeDevice(deviceId) {
  try {
    ctx.toast('⚡ 正在唤醒设备，预计 3–8 秒…', 'info');
    const res = await ctx.api(`/api/devices/${encodeURIComponent(deviceId)}/wake?waitMs=15000`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    if (res.alreadyOnline) {
      ctx.toast('设备已在线，无需唤醒', 'info');
    } else if (res.online) {
      ctx.toast('唤醒成功，设备已上线', 'info');
    } else {
      ctx.toast('已发送唤醒包，但设备还没上线；请确认它所在的局域网有常开设备', 'error');
    }
    ctx.refreshDevices?.();
  } catch (err) {
    ctx.toast(friendlyError('唤醒设备', err), 'error');
  }
}

export function showWakeButton(dev) {
  return isPersonal() && !dev?.online && dev?.status === 'sleep-wakeable';
}

// ================================================================ SSE 事件接入

export function handleSseEvent(name, payload) {
  if (!isPersonal()) return;
  if (name === 'pair.request' || name === 'pair.decided') {
    refreshPending();
    if (name === 'pair.request') {
      ctx.toast(`🔔 新设备 ${payload.deviceName} 敲门，等你同意`, 'info');
    }
  }
  if (name === 'grant.request' || name === 'grant.decided' || name === 'grant.revoked') {
    refreshPending();
    if (name === 'grant.request' && payload?.targetLabel) {
      ctx.toast(`🎫 ${payload.granteeLabel || '某设备'} 申请操作「${payload.targetLabel}」，待审批`, 'info');
    }
  }
  if (name === 'device.wake') {
    if (payload.status === 'online') ctx.toast('⚡ 设备已唤醒并上线', 'info');
    else if (payload.status === 'waking') ctx.toast('⚡ 唤醒包已发送…', 'info');
  }
  if (name === 'device.added') {
    ctx.refreshDevices?.();
  }
}

// app.js 转发的授权事件（document 事件，避免反向依赖）：徽标与待办列表实时更新
document.addEventListener('locallink:grants', () => {
  if (isApprover()) refreshPending();
});

// CLI/AI 凭证申请事件：同一待办列表实时刷新
document.addEventListener('locallink:tokens', () => {
  if (isApprover()) refreshPending();
});

// ================================================================ 移动端（P6）

function mountMobileNav() {
  if (document.body.dataset.v2MobileBound === '1') return;
  document.body.dataset.v2MobileBound = '1';
  const mq = mobileViewportMq; // 统一判定：见 isMobileViewport
  const bar = $('v2-tabbar');

  // 公司内网模式没有「审批」概念：隐藏审批 Tab，Tab 栏三等分（否则手机端没有设备/聊天入口）
  const approveTab = bar?.querySelector('[data-mtab="approve"]');
  const approver = isApprover();
  if (approveTab) approveTab.classList.toggle('hidden', !approver);
  if (bar) bar.style.gridTemplateColumns = approver ? '' : 'repeat(3, 1fr)';
  // 「我的」面板里，环境切换与「登记为手机」都是个人模式专属
  const meLabel = $('v2-m-me')?.querySelector('label');
  if (meLabel) meLabel.classList.toggle('hidden', !isPersonal());
  $('v2-register-mobile')?.classList.toggle('hidden', !isPersonal());

  const setTab = (name) => {
    document.body.dataset.mtab = name;
    bar?.querySelectorAll('[data-mtab]').forEach((b) => b.classList.toggle('active', b.dataset.mtab === name));
    if (name === 'approve') refreshPending();
    if (name === 'devices') ctx.refreshDevices?.();
  };
  const apply = () => {
    // 两种模式都要生效：内网手机端如果只在个人模式启用 v2-mobile，会完全没有导航（P0）
    const mobile = mq.matches;
    document.body.classList.toggle('v2-mobile', mobile);
    if (mobile && !document.body.dataset.mtab) document.body.dataset.mtab = 'chat';
  };
  mq.addEventListener?.('change', apply);
  apply();
  if (!bar) return;
  bar.querySelectorAll('[data-mtab]').forEach((btn) => {
    btn.addEventListener('click', () => setTab(btn.dataset.mtab));
  });
  // 移动端「设备」页只用来挑设备：点了设备行自动切到聊天页
  $('device-list')?.addEventListener('click', () => {
    if (document.body.classList.contains('v2-mobile') && document.body.dataset.mtab === 'devices') setTab('chat');
  });
  const closeExec = $('v2-emergency-exec-off');
  if (closeExec) {
    closeExec.addEventListener('click', async () => {
      const own = store.state.devices.find((d) => store.isLocalDevice(d));
      if (!own) return ctx.toast('这台电脑还没接入设备网，没有可关闭的远程执行权限', 'error');
      try {
        await ctx.api(`/api/devices/${encodeURIComponent(own.deviceId)}/presence`, {
          method: 'POST',
          body: JSON.stringify({ mode: 'receive-only', ttlMinutes: 0 }),
        });
        ctx.toast('已紧急关闭本机的远程执行权限（可收发）', 'info');
        ctx.refreshDevices?.();
      } catch (err) {
        ctx.toast(friendlyError('关闭远程执行', err), 'error');
      }
    });
  }
  const MOBILE_CLIENT_KEY = 'anydoor_mobile_client_id';
  const MOBILE_DEVICE_KEY = 'anydoor_mobile_device_id';
  const getOrCreateMobileClientId = () => {
    try {
      let cid = localStorage.getItem(MOBILE_CLIENT_KEY);
      if (!cid || !/^mob-[a-z0-9]{8,48}$/i.test(cid)) {
        cid = 'mob-' + (crypto.randomUUID ? crypto.randomUUID().replace(/-/g, '') : (Date.now().toString(36) + Math.random().toString(36).slice(2, 12)));
        localStorage.setItem(MOBILE_CLIENT_KEY, cid);
      }
      return cid;
    } catch {
      return '';
    }
  };
  const syncMobileIdentityUi = () => {
    const regMobile = $('v2-register-mobile');
    const me = store.state.me || {};
    const myDev = me.deviceId ? (store.state.devices || []).find((d) => d.deviceId === me.deviceId) : null;
    if (myDev && myDev.deviceKind === 'mobile') {
      try { localStorage.setItem(MOBILE_DEVICE_KEY, myDev.deviceId); } catch {}
      if (regMobile) {
        regMobile.textContent = `✅ 本机已绑定手机身份：${myDev.label || '我的手机'}`;
        regMobile.disabled = true;
      }
      return;
    }
    if (regMobile) {
      regMobile.textContent = '📱 把本浏览器登记为手机设备（可收发）';
      regMobile.disabled = false;
    }
    // 手机浏览器若因 Cookie 清理后重新用主口令登录（owner:master 无 deviceId），
    // 自动按 localStorage 记忆的固定手机身份静默续绑，不再漂移成新设备。
    if (isPersonal() && isMobileViewport() && me.authenticated && !me.deviceId && !document.body.dataset.mobileRebindTried) {
      let remembered = '';
      try { remembered = localStorage.getItem(MOBILE_DEVICE_KEY) || ''; } catch {}
      const stillExists = remembered && (store.state.devices || []).some((d) => d.deviceId === remembered && d.deviceKind === 'mobile');
      if (stillExists) {
        document.body.dataset.mobileRebindTried = '1';
        ctx.api('/api/devices/register-mobile', {
          method: 'POST',
          body: JSON.stringify({ clientId: getOrCreateMobileClientId(), knownDeviceId: remembered }),
        }).then(() => {
          location.reload();
        }).catch(() => {});
      }
    }
  };
  store.on('devices', syncMobileIdentityUi);
  syncMobileIdentityUi();

  const regMobile = $('v2-register-mobile');
  if (regMobile) {
    regMobile.addEventListener('click', async () => {
      try {
        let remembered = '';
        try { remembered = localStorage.getItem(MOBILE_DEVICE_KEY) || ''; } catch {}
        const res = await ctx.api('/api/devices/register-mobile', {
          method: 'POST',
          body: JSON.stringify({
            label: '我的手机',
            clientId: getOrCreateMobileClientId(),
            knownDeviceId: remembered,
          }),
        });
        if (res?.deviceId) {
          try { localStorage.setItem(MOBILE_DEVICE_KEY, res.deviceId); } catch {}
        }
        ctx.toast(res?.existing ? `已恢复固定手机身份（${res.label || '我的手机'}）` : '已把本浏览器登记为手机设备（可收发）', 'info');
        location.reload();
      } catch (err) {
        ctx.toast(friendlyError('登记手机设备', err), 'error');
      }
    });
  }
  const envSel = $('v2-mobile-env');
  if (envSel) {
    envSel.addEventListener('change', () => goNet(envSel.value));
    store.on('devices', () => {
      envSel.value = currentEnv() || normalizeOrigin(location.origin);
    });
  }
}

// ================================================================ 初始化


/** 输入框高度：上方整条拖拽条控制（上下拖动），高度记在本机 */
function mountComposerResize() {
  const handle = $('composer-resize');
  const ta = $('composer-text');
  if (!handle || !ta || handle.dataset.bound === '1') return;
  handle.dataset.bound = '1';
  const LS_KEY = 'locallink_composer_h';
  const minH = () => (isMobileViewport() ? 44 : 38);
  const maxH = () => Math.round(window.innerHeight * (isMobileViewport() ? 0.34 : 0.42));

  const saved = Number(localStorage.getItem(LS_KEY) || 0);
  if (saved > 0) ta.style.height = `${Math.min(Math.max(saved, minH()), maxH())}px`;

  let startY = 0;
  let startH = 0;
  let dragging = false;

  const onMove = (ev) => {
    if (!dragging) return;
    const y = ev.touches ? ev.touches[0].clientY : ev.clientY;
    // 往上拖 → 变高
    const next = Math.min(Math.max(startH + (startY - y), minH()), maxH());
    ta.style.height = `${next}px`;
    ev.preventDefault();
  };
  const onUp = () => {
    if (!dragging) return;
    dragging = false;
    handle.classList.remove('dragging');
    try {
      localStorage.setItem(LS_KEY, String(Math.round(ta.getBoundingClientRect().height)));
    } catch {
      // ignore
    }
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('touchmove', onMove);
    window.removeEventListener('touchend', onUp);
  };
  const onDown = (ev) => {
    dragging = true;
    handle.classList.add('dragging');
    startY = ev.touches ? ev.touches[0].clientY : ev.clientY;
    startH = ta.getBoundingClientRect().height;
    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('touchmove', onMove, { passive: false });
    window.addEventListener('touchend', onUp);
    ev.preventDefault();
  };
  handle.addEventListener('pointerdown', onDown);
  handle.addEventListener('touchstart', onDown, { passive: false });
  // 双击恢复默认高度
  handle.addEventListener('dblclick', () => {
    ta.style.height = '';
    try {
      localStorage.removeItem(LS_KEY);
    } catch {
      // ignore
    }
  });
}


/** 个人模式：主人认领 / 退出 / 回到未连接（方便完整走一遍流程与自测） */
function mountOwnerActions() {
  const disconnect = $('v2-btn-disconnect');
  if (!disconnect || disconnect.dataset.bound === '1') return;
  disconnect.dataset.bound = '1';

  if (disconnect) {
    disconnect.onclick = async () => {
      if (!window.confirm('断开后本浏览器会回到门禁页（可重新走认领/审批流程）。设备本身不受影响，继续运行。')) return;
      try {
        await ctx.api('/api/auth/logout', { method: 'POST', body: JSON.stringify({}) });
      } catch {
        // 即使服务端调用失败也清本地
      }
      try {
        localStorage.removeItem('locallink_env');
      } catch {}
      ctx.toast('已断开本机连接，正在返回门禁页…', 'info');
      setTimeout(() => location.reload(), 500);
    };
  }

  // 只有「断开本机连接」需要绑定；身份区的显隐已由 app.js 的 renderSettingsMenu 统一处理
}

// ================================================================ 设备网入口（见上方 mountEnvBox）

/**
 * 已下线：「🏠 去我的云端」不再由服务端 config.cloudOrigin 驱动。
 * 那个地址是被人手填进 config.json 的，于是连一台从没加入过该网的机器也会挂着指路牌，
 * 把主人的私人云端地址泄露给内网所有访问者（2026-12-08 实跳 door.break.ccwu.cc 的现场）。
 * 现在统一交给 mountEnvBox：只有本机 agent 真自报过那个网，才会出现入口。
 */

export function initV2(appCtx) {
  mountComposerResize(); // 两种模式都要能调整输入框高度
  ctx = appCtx;
  if (!isPersonal()) {
    // 局域网模式：只挂「公司快照写入本机缓存」（离线只读数据源）+ 设备网入口，界面其余保持原样；
    // 但移动端底部导航两种模式都要挂（否则内网手机端没有任何设备/聊天入口）
    store.on('devices', saveWorkCache);
    store.on('messages', saveWorkCache);
    mountEnvBox();
    mountMobileNav();
    refreshPending();
    pendingPollTimer = setInterval(refreshPending, 20000);
    if (pendingPollTimer.unref) pendingPollTimer.unref();
    return;
  }
  mountEnvBox();
  mountAddDevice();
  mountOwnerActions();
  mountMobileNav();
  refreshPending();
  pendingPollTimer = setInterval(refreshPending, 20000);
  if (pendingPollTimer.unref) pendingPollTimer.unref();
  const closeBtn = $('v2-add-device-close');
  if (closeBtn) closeBtn.onclick = closeAddDeviceModal;
  $('v2-add-device-overlay')?.addEventListener('click', (e) => {
    if (e.target === $('v2-add-device-overlay')) closeAddDeviceModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeAddDeviceModal();
  });
}

export function stopV2() {
  clearInterval(pendingPollTimer);
  clearInterval(qrTimer);
}
