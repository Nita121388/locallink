/**
 * 右侧「AI / CLI 工具」侧栏（2026-12-09 改版）
 *
 * 设计目标：agent 使用便捷 —— 任何一台设备都能申请，主人批了就能用。
 * 所以这里不再是「管理员发 Token 的工厂」，而是两个角色共用的一个入口：
 *
 *   普通设备（有 deviceId）：
 *     ① 申请凭证（填动作范围 / 天数 / 理由）→ ② 等待审批（显示校验码，3 秒轮询）
 *     → 获批后在同一位置给出安装命令 + 对这台设备怎么用
 *
 *   主人（带 👑 管理员徽标的身份）：
 *     抽屉里不再放审批与台账（那是管理面板的事）：审批走「🔔 待审批 / 审批 Tab」，
 *     台账走 ⚙️「授权管理」。抽屉只给设备看自己的申请与安装。
 *
 * 审批动作永远留给人：agent 拿到的凭证不含 admin，也不能自己批自己。
 */
import * as store from '../store.js';
import { COPY, copyButton, copyText, el, fmtDateTime, toast } from './ui.js';

const PROMPT_TEMPLATES = [
  (label) => `用 locallink skill 看一下 ${label} 是否在线，并列出 capabilities`,
  (label) => `把 ${label} 上的 C:\\primary\\project\\locallink\\logs 里今天的日志拉下来`,
  (label) => `在 ${label} 上跑一句 hostname & whoami（用 --shell cmd）`,
  (label) => `给 ${label} 发一条文本：今晚 8 点前不要关机`,
  (label) => `把本地 ./config.json 上传到 ${label} 的 inbox 里`,
];

const SCOPE_DEFS = [
  ['read', '读取', true],
  ['transfer', '传文件', true],
  ['exec', '执行', true],
];
const SCOPE_NAMES = { read: '读取', transfer: '传文件', exec: '执行', admin: '管理员' };
const scopeNames = (scopes) => (scopes || []).map((s) => SCOPE_NAMES[s] || s).join(' · ') || '（无）';

const fmtRemaining = (ms) => {
  if (!ms) return '';
  const sec = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  if (d) return `剩 ${d} 天 ${h} 小时`;
  const m = Math.max(1, Math.floor(sec / 60));
  return `剩 ${h} 小时 ${m} 分`;
};

export function createInstallGuide({ api, toast: toastFn, refreshTokens, refreshMyTokens, refreshAiPanel }) {
  const say = toastFn || toast;
  const root = el('div', { class: 'guide' });

  /**
   * 「管理员」（👑 徽标的那种：主口令 / SSH 认证）—— 只有它能看全局台账、批别人的申请。
   * 不用 store.state.isOwner：个人模式下每台已审批设备都会算 owner，会把别人的台账也摊开。
   */
  const canManage = () => {
    const me = store.state.me;
    return !!(me && (me.isMaster || (me.scopes || []).includes('admin')));
  };

  // ================================================================ 申请态（设备）

  const applySection = el('section', { class: 'guide-step' });
  const applyForm = el('div', { class: 'guide-form' });
  const scopesWrap = el('div', { class: 'scope-row' });
  const scopeBoxes = {};
  for (const [value, label, checked] of SCOPE_DEFS) {
    const box = el('input', { type: 'checkbox', value });
    box.checked = checked;
    scopeBoxes[value] = box;
    scopesWrap.appendChild(el('label', { class: 'chip-check' }, [box, el('span', { text: label })]));
  }
  const daysInput = el('input', { type: 'number', min: '1', max: '90', placeholder: '有效天数，如 30', value: '30' });
  const reasonInput = el('input', { type: 'text', placeholder: '理由：你要用 agent 做什么（审批人看这句）' });
  const applyBtn = el('button', { class: 'btn-primary full', type: 'button', text: '申请 AI / CLI 凭证' });
  applyForm.append(
    el('label', { class: 'guide-field-label', text: '允许它做什么' }),
    scopesWrap,
    el('label', { class: 'guide-field-label', text: '用多少天' }),
    daysInput,
    el('label', { class: 'guide-field-label', text: '为什么需要' }),
    reasonInput,
    applyBtn
  );

  const waitingBox = el('div', { class: 'guide-wait hidden' });
  const pendingNotice = el('div', { class: 'guide-note hidden' });

  applySection.append(
    el('div', { class: 'guide-step-head' }, [el('span', { class: 'step-no', text: '1' }), el('h3', { text: '申请凭证' })]),
    pendingNotice,
    applyForm,
    waitingBox
  );

  // ================================================================ 安装 / 使用（获批后）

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
    say((await copyText(platform === 'win' ? skill.psOneLiner : skill.shOneLiner)) ? COPY.copyOk('安装命令') : COPY.copyFailed, 'info');
  };
  step2.append(
    el('div', { class: 'guide-step-head' }, [el('span', { class: 'step-no', text: '2' }), el('h3', { text: '在本机安装 Skill' })]),
    platTabs,
    cmdBox,
    el('div', { class: 'guide-row' }, [copyCmdBtn, zipLink]),
    expiry
  );

  const step3 = el('section', { class: 'guide-step' });
  const promptList = el('div', { class: 'prompt-list' });
  step3.append(
    el('div', { class: 'guide-step-head' }, [el('span', { class: 'step-no', text: '3' }), el('h3', { text: '对这台设备怎么用' })]),
    promptList
  );

  // ================================================================ 主人：待审批 + 台账

  const approveSection = el('section', { class: 'guide-step hidden' });
  const approveList = el('div', { class: 'token-list' });
  approveSection.append(
    el('div', { class: 'guide-step-head' }, [el('span', { class: 'step-no', text: '⏳' }), el('h3', { text: '待审批的凭证申请' })]),
    approveList
  );

  const ledgerSection = el('section', { class: 'guide-step' });
  const ledgerList = el('div', { class: 'token-list' });
  const ledgerTitle = el('h3', { text: '已发放的凭证' });
  ledgerSection.append(
    el('div', { class: 'guide-step-head' }, [el('span', { class: 'step-no muted', text: '·' }), ledgerTitle]),
    ledgerList
  );

  root.append(applySection, step2, step3, approveSection, ledgerSection);

  // ---------------------------------------------------------------- 渲染

  const refreshStep3 = () => {
    promptList.innerHTML = '';
    const dev = store.selectedDevice();
    const label = dev?.label || store.state.me?.deviceLabel || '<设备名>';
    for (const tpl of PROMPT_TEMPLATES) {
      const text = tpl(label);
      const item = el('button', { class: 'prompt-item', type: 'button' });
      item.append(el('span', { class: 'prompt-text', text }), el('span', { class: 'prompt-copy', text: '复制' }));
      item.onclick = async () => {
        say((await copyText(text)) ? `${COPY.copyOk('示例')}，粘给本地 Agent 即可` : COPY.copyFailed, 'info');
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
    expiry.textContent = `链接 ${mins} 分钟内有效（过期请重新申请）`;
  };

  const tokenRow = (t, { own } = {}) => {
    const row = el('div', { class: 'token-row' });
    const meta = [scopeNames(t.scopes)];
    if (t.boundDeviceLabel) meta.push(`绑定 ${t.boundDeviceLabel}`);
    meta.push(t.expiresAt ? `到期 ${fmtDateTime(t.expiresAt)}` : '长期');
    if (t.status === 'expired') meta.push('已到期');
    if (t.lastUsedAt) meta.push(`最近 ${fmtDateTime(t.lastUsedAt)}`);
    row.append(
      el('span', { class: 'token-name', text: t.name }),
      el('span', { class: 'muted small-text', text: meta.join(' · ') })
    );
    const del = el('button', { class: 'icon-btn', type: 'button', title: '吊销该凭证', text: '✕' });
    del.onclick = async () => {
      if (!window.confirm(`吊销凭证「${t.name}」？已安装的 CLI 会立即失效。`)) return;
      try {
        await api(`/api/tokens/${encodeURIComponent(t.name)}`, { method: 'DELETE' });
        say('已吊销', 'info');
        refreshAiPanel?.();
      } catch (err) {
        say(`吊销失败：${err.message || '未知错误'}`, 'error');
      }
    };
    row.appendChild(del);
    return row;
  };

  const renderLedger = () => {
    ledgerList.innerHTML = '';
    // 台账只给管理员（👑）看：普通设备看别人的凭证（尤其 admin 范围）是泄露，一律不渲染。
    const isAdmin = canManage();
    const tokens = isAdmin ? store.state.tokens || [] : store.state.myTokens || [];
    // 普通设备：自己一张凭证也没有就整块隐藏（空态文案没意义）
    if (!isAdmin && !tokens.length) {
      ledgerSection.classList.add('hidden');
      return;
    }
    ledgerSection.classList.remove('hidden');
    ledgerTitle.textContent = isAdmin ? '已发放的凭证' : '我的凭证';
    if (!tokens.length) {
      ledgerList.appendChild(el('div', { class: 'muted small-text', text: '还没有发放过凭证' }));
      return;
    }
    for (const t of tokens) ledgerList.appendChild(tokenRow(t));
  };

  const renderApprovals = () => {
    const reqs = store.state.tokenRequests || [];
    // 审批已集中在「🔔 待审批 / 审批 Tab」；抽屉里只在真的有待办时给一个指路，空态不占位
    if (!canManage() || !reqs.length) {
      approveSection.classList.add('hidden');
      approveList.innerHTML = '';
      return;
    }
    approveSection.classList.remove('hidden');
    approveList.innerHTML = '';
    for (const req of reqs) {
      const card = el('div', { class: 'token-row', style: 'flex-direction:column;align-items:stretch;gap:6px;' });
      card.append(
        el('div', { class: 'token-name', text: `${req.deviceLabel} 申请 ${scopeNames(req.scopes)}` }),
        el('div', { class: 'muted small-text', text: `${req.days} 天 · 校验码 ${req.code6} · ${req.reason}` })
      );
      const actions = el('div', { class: 'guide-row' });
      const reject = el('button', { class: 'btn-ghost small', type: 'button', text: '拒绝' });
      reject.onclick = async () => {
        const note = (window.prompt('拒绝理由（必填，对方能看到）：') || '').trim();
        if (!note) return;
        try {
          await api(`/api/tokens/requests/${encodeURIComponent(req.requestId)}/decide`, {
            method: 'POST',
            body: JSON.stringify({ action: 'reject', note }),
          });
          say('已拒绝', 'info');
          refreshAiPanel?.();
        } catch (err) {
          say(`拒绝失败：${err.message || '未知错误'}`, 'error');
        }
      };
      const approve = el('button', { class: 'btn-primary small', type: 'button', text: '批准' });
      approve.onclick = async () => {
        try {
          await api(`/api/tokens/requests/${encodeURIComponent(req.requestId)}/decide`, {
            method: 'POST',
            body: JSON.stringify({ action: 'approve', days: req.days }),
          });
          say(`已批准「${req.deviceLabel}」的凭证（${req.days} 天）`, 'info');
          refreshAiPanel?.();
        } catch (err) {
          say(`批准失败：${err.message || '未知错误'}`, 'error');
        }
      };
      actions.append(reject, approve);
      card.appendChild(actions);
      approveList.appendChild(card);
    }
  };

  /** 申请态：没有待审批申请时显示表单，有则显示等待卡片 */
  const renderApplyState = () => {
    const canRequest = !!store.state.me?.deviceId;
    applySection.classList.toggle('hidden', !canRequest && !canManage());
    if (!canRequest) {
      // 管理员但当前会话没绑定设备：不需要申请（可直接在别的设备上申请，或走 CLI）
      applyForm.classList.add('hidden');
      pendingNotice.classList.remove('hidden');
      pendingNotice.textContent = canManage()
        ? '当前会话没有绑定设备，不需要申请凭证；用装了本机的设备打开网页即可申请。'
        : '这台电脑还没有设备身份：请先在门禁页「申请加入」，主人同意后再来申请。';
      return;
    }
    const mine = store.state.myTokenRequests || [];
    const pending = mine[0];
    if (pending) {
      lastPendingId = pending.requestId;
      applyForm.classList.add('hidden');
      pendingNotice.classList.add('hidden');
      waitingBox.classList.remove('hidden');
      waitingBox.innerHTML = '';
      waitingBox.append(
        el('div', { class: 'guide-wait-title', text: '⏳ 已提交，等待主人审批' }),
        el('div', { class: 'muted small-text', text: `${scopeNames(pending.scopes)} · ${pending.days} 天 · 校验码 ${pending.code6}` }),
        el('div', { class: 'muted small-text', text: '批下来后这里会自动出现安装命令，不用刷新。' })
      );
      ensurePolling(pending.requestId);
    } else {
      // 竞态修复（2026-12-10，browser-check 逼出）：SSE token.decided 几乎总比轮询 tick 先到
      // （审批一发生 SSE 立即广播，而轮询间隔 3s），待办清空时轮询已被 stopPolling 掉，
      // 安装命令就永远不会出现——与「批下来后自动出现，不用刷新」的承诺矛盾。
      // 这里用手里的 pollSecret 补拉一次结果（含 install），只补一次。
      const lostId = lastPendingId;
      const secret = lostId ? pollSecrets.get(lostId) : '';
      if (lostId && secret && !store.state.skill) {
        lastPendingId = '';
        pollSecrets.delete(lostId);
        api(`/api/tokens/requests/${encodeURIComponent(lostId)}/status?secret=${encodeURIComponent(secret)}`)
          .then((data) => {
            if (data?.status === 'approved') return applyApproved(data);
            if (data?.status === 'rejected') say(`凭证申请被拒：${data.note || '未说明理由'}`, 'error');
          })
          .catch(() => {});
      }
      applyForm.classList.remove('hidden');
      pendingNotice.classList.add('hidden');
      waitingBox.classList.add('hidden');
      // 没在等审批就不轮询（见 polling 段落）
      stopPolling();
    }
  };

  // ---------------------------------------------------------------- 轮询（申请 → 获批）
  //
  // pollSecret 只在创建申请那一条响应里出现（服务端不存列表下发），
  // 所以这里用内存 Map 缓存：刷新页面丢了 secret 就退化为「等申请从待审批列表消失」，
  // 届时靠 SSE token.decided 或再次进入抽屉时重拉 self 拿结果。

  const pollSecrets = new Map(); // requestId -> pollSecret
  let pollTimer = null;
  let pollRequestId = '';
  let lastPendingId = ''; // 最近一次在等的申请（SSE 抢跑时用它补拉结果）

  const stopPolling = () => {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = null;
    pollRequestId = '';
  };

  const applyApproved = async (data) => {
    if (data.install) {
      store.setSkill({ ...data.install, token: data.token || null });
    }
    say(`✅ 凭证已获批：${data.token?.name || ''}（${scopeNames(data.token?.scopes)}）`, 'info');
    stopPolling();
    await refreshAiPanel?.();
  };

  const ensurePolling = (requestId) => {
    if (pollRequestId === requestId && pollTimer) return;
    stopPolling();
    pollRequestId = requestId;
    const tick = async () => {
      pollTimer = null;
      try {
        const secret = pollSecrets.get(requestId);
        if (secret) {
          const data = await api(
            `/api/tokens/requests/${encodeURIComponent(requestId)}/status?secret=${encodeURIComponent(secret)}`
          );
          if (data.status === 'approved') {
            await applyApproved(data);
            return;
          }
          if (data.status === 'rejected') {
            say(`凭证申请被拒：${data.note || '未说明理由'}`, 'error');
            stopPolling();
            await refreshAiPanel?.();
            return;
          }
        } else {
          // 没有 secret（刷新过页面）：只能看这条申请还在不在待审批列表里
          await refreshMyTokens?.();
          const still = (store.state.myTokenRequests || []).some((r) => r.requestId === requestId);
          if (!still) {
            say('申请已有结果，请查看下方凭证列表', 'info');
            stopPolling();
            await refreshAiPanel?.();
            return;
          }
        }
      } catch {
        /* 网络抖动：继续等 */
      }
      pollTimer = setTimeout(tick, secretExists(requestId) ? 3000 : 5000);
    };
    const secretExists = (id) => pollSecrets.has(id);
    pollTimer = setTimeout(tick, 1500);
  };

  // ---------------------------------------------------------------- 申请提交

  applyBtn.onclick = async () => {
    const scopes = Object.entries(scopeBoxes)
      .filter(([, box]) => box.checked)
      .map(([k]) => k);
    if (!scopes.length) return say('至少选一个动作', 'error');
    const reason = reasonInput.value.trim();
    if (!reason) return say('请填写理由（审批人要据此判断）', 'error');
    const days = Number(daysInput.value) || 30;
    applyBtn.disabled = true;
    applyBtn.textContent = COPY.generating;
    try {
      const data = await api('/api/tokens/requests', {
        method: 'POST',
        body: JSON.stringify({ scopes, days, reason }),
      });
      // 记下 pollSecret（只在这条响应里出现一次，用于轮询结果）
      pollSecrets.set(data.requestId, data.pollSecret);
      store.setMyTokenRequests([
        ...(store.state.myTokenRequests || []).filter((r) => r.requestId !== data.requestId),
        { requestId: data.requestId, scopes, days, code6: data.code6, expiresAt: data.expiresAt },
      ]);
      say(`已提交申请，校验码 ${data.code6}（主人批准后这里会出现安装命令）`, 'info');
      renderApplyState();
    } catch (err) {
      say(`申请失败：${err.message || '未知错误'}`, 'error');
    } finally {
      applyBtn.disabled = false;
      applyBtn.textContent = '申请 AI / CLI 凭证';
    }
  };

  // ---------------------------------------------------------------- 事件

  store.on('skill', renderSkill);
  store.on('tokens', () => {
    renderLedger();
    renderApprovals();
    renderApplyState();
  });
  store.on('selected', refreshStep3);
  store.on('devices', refreshStep3);

  renderSkill();
  renderLedger();
  renderApprovals();
  renderApplyState();
  refreshStep3();
  return root;
}
