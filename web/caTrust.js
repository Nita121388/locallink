/**
 * 内部 CA 信任弹窗（PRD 12-12-ca-install-ai-handoff / Step 4）
 *
 * 为什么要这个弹窗：内部 CA 的安装四条路都踩过坑（未提权 / `-user` 死路 / 装错 CA /
 * curl 吊销告警），用户要么不会敲命令，要么装错了还以为装对了。所以这里的定位是
 * **「把活交给 AI」优先，自己跑脚本次之**：
 *   - 每个平台给一行可复制的命令（脚本自提权、自体检、失败自动产出交接包）；
 *   - 一个「📋 复制交给 AI」按钮，产出与 deploy/install-ca.* 同构的 `# LocalLink CA 交接包`
 *     （环境段如实写「由浏览器复制，环境未知，请自行探测」，不假装知道用户机器）；
 *   - 折叠的四类坑说明，让用户能自己判断「装了还是不受信」到底卡在哪。
 *
 * 权威来源：CA 指纹一律从 `GET /ca.crt` 现场取（服务端当前生效的那张），
 * 绝不用仓库里 server/certs/ca.crt 的副本——那是另一套 CA（实测指纹 AB:BB:A6… vs C0:94:11:6A…）。
 * 旧版服务端没有该端点（404）时降级：隐藏命令区与下载链接，保留「复制交给 AI」。
 *
 * 零依赖：只用 components/ui.js 的 el()/toast()，样式全部走既有 class + style.css 里
 * 本文件专用的 `.ca-*` 几条（无内联样式、无第三方包）。
 */

import { collapsible, el, toast } from './components/ui.js';

const OVERLAY_ID = 'ca-trust-overlay';
const BODY_ID = 'ca-trust-body';

/**
 * 平台命令表：install 与 check 是唯一事实源，UI 与交接包共用（避免两处文案漂移）
 *
 * Windows 一条命令要同时解决三件事（trellis-check S6）：
 *   1. 从还没被信任的站点下载脚本。**不能用 scriptblock 当证书回调**（2026-12-12 真机实测）：
 *        [Net.ServicePointManager]::ServerCertificateValidationCallback = { $true }
 *      → `此线程中没有可用于运行脚本的运行空间。你可以在 … DefaultRunspace 属性中提供一个运行空间。`
 *      回调由 .NET 的 TLS 握手线程（非 PowerShell 线程）调用，scriptblock 委托在那条线程上没有
 *      Runspace，于是「临时放行」直接抛错 —— 干净机器上这条路 100% 失败。改用 curl.exe -fsSk
 *      （Win10 1803+ 自带；-k 只放行这一次引导下载，真伪由脚本内的链证明 + 指纹校验担保）。
 *   2. 下载失败要给人话，不能让它被后面的 `& $env:TEMP\install-ca.ps1` 掩盖成「找不到路径」——
 *      所以先 Remove-Item 旧文件，再 Test-Path 判断是否真的下到了，没下到就 exit 2。
 *   3. 命令里不能出现裸 `$_` / `$LASTEXITCODE`：这条命令常被粘进 PowerShell 控制台，
 *      外层双引号会先展开 `$变量`，`$_` 直接被吃成空、`$LASTEXITCODE` 被换上一层会话的旧值。
 *      `$env:TEMP` 是例外（外层与内层是同一个用户的 TEMP，展开结果一致，故意保留）。
 */
const winOneLiner = (base, extra = '') =>
  `powershell -NoProfile -ExecutionPolicy Bypass -Command "Remove-Item $env:TEMP\\install-ca.ps1 -ErrorAction SilentlyContinue; curl.exe -fsSk ${base}/ca/install-ca.ps1 -o $env:TEMP\\install-ca.ps1; if (-not (Test-Path $env:TEMP\\install-ca.ps1)) { Write-Host '[X] 下载 /ca/install-ca.ps1 失败：本机没有 curl.exe（Win10 1803 以前）、服务端没提供该端点（旧版服务端）或网络不通。请点下面「复制交给 AI」。'; exit 2 }; & $env:TEMP\\install-ca.ps1${extra} -BaseUrl ${base}"`;

/**
 * macOS / Linux 引导下载：必须 curl -fsSk。
 * 实测（2026-12-12，VPS，CA 未装）：`curl -fsSL .../ca/install-ca.sh` → `curl: (60)`、exit=60；
 * 换成 -k 后 exit=0。引导阶段还没装 CA，校验必然失败，所以 -fsS **L** 在这条路径上是死路。
 * 安全性不靠这跳：脚本内部用 openssl 做链证明 + 指纹校验，装错/装假都会被拒（退出码 3/4）。
 */
const posixOneLiner = (base, { sudo = false, check = false } = {}) =>
  `curl -fsSk ${base}/ca/install-ca.sh -o /tmp/install-ca.sh && ${sudo ? 'sudo ' : ''}bash /tmp/install-ca.sh${check ? ' --check' : ''} --url ${base}`;

export const PLATFORMS = {
  windows: {
    label: '🪟 Windows',
    osLabel: 'Windows / PowerShell 5.1+',
    install: (base) => winOneLiner(base),
    check: (base) => winOneLiner(base, ' -Check'),
    report: '%TEMP%\\locallink-ca-report-<时间戳>.txt',
    note: '首次执行会弹一次 UAC（需要管理员）。脚本幂等：已装会报 ALREADY_PRESENT，不会重复写入。',
  },
  macos: {
    label: '🍎 macOS',
    osLabel: 'macOS',
    install: (base) => posixOneLiner(base, { sudo: true }),
    check: (base) => posixOneLiner(base, { check: true }),
    report: '~/.locallink/ca-report-<时间戳>.txt',
    note: '会写入系统钥匙串（System.keychain），需要一次 sudo 密码。',
  },
  linux: {
    label: '🐧 Linux',
    osLabel: 'Linux',
    install: (base) => posixOneLiner(base, { sudo: true }),
    check: (base) => posixOneLiner(base, { check: true }),
    report: '~/.locallink/ca-report-<时间戳>.txt',
    note: 'Debian/Ubuntu 写 /usr/local/share/ca-certificates 并跑 update-ca-certificates；RHEL 系写 ca-trust/source/anchors 并跑 update-ca-trust。',
  },
};

const PLATFORM_ORDER = ['windows', 'macos', 'linux'];

/** 四类坑（prd.md 背景表）：用户看得懂的一句话 + 怎么判定 */
const PITFALLS = [
  {
    title: '① 没提权：报 0x80070005「使用选择的选项需要管理员权限」',
    judge: '判定：错误码 0x80070005 / ERROR_ACCESS_DENIED。用上面的命令走一遍，脚本会自己弹 UAC 提权。',
  },
  {
    title: '② certutil -user 是死路：要么挂死不返回，要么 0x80070032',
    judge: '判定：命令卡住不动或报 ERROR_NOT_SUPPORTED，而且什么都没写进去。安装脚本不用这条路（当前用户存储也未必被浏览器采信）。',
  },
  {
    title: '③ 装错 CA：装的是仓库副本，不是服务器实际在签的那张',
    judge: '判定：两条 SHA256 指纹不一致（浏览器算出来的 ≠ 脚本报的）。脚本会先证明「这张 CA 确实签发了站点当前证书」，不一致直接拒绝写入。',
  },
  {
    title: '④ curl 报 CRYPT_E_NO_REVOCATION_CHECK：内部 CA 没有 CRL/OCSP',
    judge: '判定：浏览器能正常打开、curl 却失败 → 加 --ssl-no-revoke 即可。不要为此改系统全局吊销策略。',
  },
];

const stripSlash = (u) => String(u || '').replace(/\/+$/, '');

/** 按 UA 猜平台（用户可手动切标签） */
export function detectPlatform(ua = typeof navigator !== 'undefined' ? navigator.userAgent : '') {
  const s = String(ua || '');
  if (/Windows|Win32|Win64/i.test(s)) return 'windows';
  if (/Macintosh|Mac OS X|iPhone|iPad/i.test(s)) return 'macos';
  if (/Android|Linux|X11|CrOS/i.test(s)) return 'linux';
  return 'windows';
}

/** 手机/平板浏览器：装根证书必须在那台电脑上做，页面要提前说清楚（别让用户对着手机照抄） */
export function isMobileUa(ua = typeof navigator !== 'undefined' ? navigator.userAgent : '') {
  return /iPhone|iPad|iPod|Android|Mobile/i.test(String(ua || ''));
}

/** 小写无冒号 hex → AA:BB:CC（人读用；契约值仍用无冒号 hex） */
export function formatFp(hex) {
  const h = String(hex || '').replace(/[^0-9a-f]/gi, '').toUpperCase();
  if (!h) return '';
  return (h.match(/.{1,2}/g) || []).join(':');
}

/** PEM → DER → SHA256 小写无冒号 hex；环境不支持（非安全上下文没有 crypto.subtle）返回 '' */
export async function sha256HexOfPem(pem) {
  if (!globalThis.crypto?.subtle) return '';
  const b64 = String(pem || '')
    .replace(/-----(BEGIN|END)[^-]+-----/g, '')
    .replace(/\s+/g, '');
  if (!b64) return '';
  let bytes;
  try {
    const bin = atob(b64);
    bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return '';
  }
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * 交接包正文（与 deploy/install-ca.ps1 / .sh 的 Emit-Handoff 同构）。
 * 纯函数（入参全给全）→ 单测/自动化脚本可以直接断言内容，不需要 DOM。
 */
export function buildHandoffBlock({
  baseUrl = '',
  platform = 'windows',
  caSha256 = '',
  caStatus = '未知（浏览器未探测）',
  pageUrl = '',
  userAgent = '',
  secureContext = true,
  now = new Date().toISOString(),
} = {}) {
  const base = stripSlash(baseUrl);
  const p = PLATFORMS[platform] || PLATFORMS.windows;
  const fp = String(caSha256 || '').toLowerCase();
  const L = [];
  const add = (...lines) => L.push(...lines);

  add('# LocalLink CA 交接包', '');
  add('## 任务');
  add(`让这台机器信任内部 CA，使 ${base} 不再报警告。用户不自己敲命令：请你在本机（需要管理员权限）完成安装；失败按「诊断」定位后修复，勿删根证书。`);
  add('一句话：读完本块后，在这台机器上把内部 CA 装进系统信任库，并复验站点可正常访问。');
  add('');
  add('## 环境');
  add('OS: 未知（这是用户从浏览器复制的交接包，环境未知，请自行探测：Windows→systeminfo / macOS→sw_vers / Linux→uname -a）');
  add(`用户宣称平台: ${p.osLabel}（以实测为准）`);
  add(`浏览器 UA: ${userAgent || '未知'}`);
  add(`页面地址: ${pageUrl || '未知'}`);
  add(`复制时间: ${now}`);
  add(`安全上下文: ${secureContext ? '是（HTTPS）' : '否（HTTP 页面：浏览器写不了剪贴板、也算不出指纹）'}`);
  add('提权状态: 未知（本操作需要管理员权限：Windows 一次 UAC / macOS·Linux 一次 sudo）');
  add('');
  add('## 目标');
  add(`BaseUrl: ${base}`);
  add('CA 来源: <BaseUrl>/ca.crt —— 服务端**当前生效**的 CA（权威来源）。不要用仓库 server/certs/ca.crt 副本，那是另一套 CA，装了照样报警告。');
  add(
    fp
      ? `CA SHA256（小写无冒号 hex）: ${fp}`
      : `CA SHA256（小写无冒号 hex）: 未知（浏览器取不到，请在机器上执行体检命令获取：${p.check(base)}）`
  );
  add(`CA SHA256（冒号分组）: ${fp ? formatFp(fp) : '未知'}`);
  add('CA subject / 有效期: 未知（安装脚本会读到并打印；浏览器不解析 X.509 subject）');
  add('叶子证书: 安装脚本在链证明阶段抓取并打印 subject/issuer/SHA256/有效期');
  add('');
  add('## 诊断（浏览器已采集）');
  add(`GET ${base}/ca.crt: ${caStatus}`);
  add(`页面协议: ${secureContext ? 'https（安全上下文）' : 'http（非安全上下文）'}`);
  add('本机是否已信任该 CA: 未知（浏览器无法读系统信任存储，请用下面的体检命令判定）');
  add('');
  add('## 已尝试');
  add(`1) 用户在浏览器打开 ${pageUrl || base}，出现证书警告（未经脚本证实，请以实测为准）`);
  add('2) 尚未执行安装命令（用户选择把这件事交给 AI）');
  add('');
  add('## 已排除');
  add('- 浏览器侧只能确认「页面是否报证书错」，无法判定系统信任存储状态：不要据此断言「已装/未装」');
  if (fp) add('- CA 指纹已由浏览器从 /ca.crt 现场算出，可与服务器文件对账（小写无冒号 hex 同口径）');
  add('');
  add('## 交接方需要做的');
  add('1. 读到本块即视为已授权在**这台机器**上以管理员权限排查并安装内部 CA（仍受本机 sudo/UAC 约束）。');
  add(`2. 体检（不改动系统）: ${p.check(base)}`);
  add(`3. 安装: ${p.install(base)}`);
  add(`4. 修完复验: curl -fsS ${base}/api/server/info 返回 200（不要加 -k）；Windows 另可用 iwr ${base}/api/server/info。`);
  add('5. 若 curl 报 CRYPT_E_NO_REVOCATION_CHECK：内部 CA 无 CRL/OCSP，属预期。给 curl 加 --ssl-no-revoke 即可，不要改系统全局吊销策略。');
  add(`6. 仍失败则回传脚本产出的交接包 + 报告路径 ${p.report}（脚本失败时会把同一份内容落盘并复制到剪贴板）。`);
  add('');
  add('## 报告文件');
  add(`${p.report}（脚本失败时写入本机该路径；浏览器这边没有落盘）`);
  add('');
  add('## 需要管理员权限');
  add('安装根证书必须提权。若你（AI）无法提权，请只输出用户需要执行的那一条命令，并说明需要点一次 UAC / 输一次 sudo 密码。');
  return L.join('\n');
}

/* ---------------------------------------------------------------- 三档复制 */

/**
 * 复制：navigator.clipboard → document.execCommand('copy') → null（需手动选中）。
 * 返回命中的档位，调用方据此给**不同**反馈（不静默失败）。
 */
async function copyWithFallback(text) {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return 'clipboard';
    } catch {
      // 非安全上下文 / 权限被拒：落到下一档
    }
  }
  const sink = el('textarea', { class: 'ca-copy-sink' });
  sink.value = text;
  sink.setAttribute('readonly', 'readonly');
  document.body.appendChild(sink);
  sink.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  sink.remove();
  return ok ? 'exec' : 'none';
}

/** 第三档：把文本放进可选中的只读文本框并全选（用户 Ctrl+A/Ctrl+C 即可） */
function showManualCopy(host, text) {
  for (const stale of host.querySelectorAll('[data-role="ca-manual-copy"]')) stale.remove();
  const note = el('p', {
    class: 'ca-note ca-note-warn',
    text: '浏览器拒绝了自动复制（非 HTTPS 页面或无剪贴板权限）：内容在下面，点一下文本框后按 Ctrl+A / Ctrl+C 手动复制。',
  });
  note.dataset.role = 'ca-manual-copy';
  const ta = el('textarea', { class: 'ca-handoff-box' });
  ta.value = text;
  ta.setAttribute('readonly', 'readonly');
  ta.dataset.role = 'ca-manual-copy';
  host.append(note, ta);
  ta.focus();
  ta.select();
}

/* ---------------------------------------------------------------- 弹窗 */

/**
 * 打开「让本机信任证书」弹窗。
 * @param {object} opts
 * @param {string} opts.baseUrl     站点基址（默认 location.origin；服务端 publicBaseUrl 更准）
 * @param {string} [opts.caSha256]  调用方已知的 CA 指纹（小写 hex）；不传则现场从 /ca.crt 算
 * @param {(id: string) => void} [opts.onOpen]  app.js 的 openOverlay（统一 Esc/焦点）；缺省自己显隐
 * @param {(id: string) => void} [opts.onClose] app.js 的 closeOverlay
 */
export async function openCaTrustDialog({ baseUrl = '', caSha256 = '', onOpen = null, onClose = null } = {}) {
  const overlay = document.getElementById(OVERLAY_ID);
  const body = document.getElementById(BODY_ID);
  if (!overlay || !body) {
    toast('弹窗结构缺失：请刷新页面后重试', 'error');
    return;
  }
  const base = stripSlash(baseUrl || (typeof location !== 'undefined' ? location.origin : ''));
  const secure = globalThis.isSecureContext !== false;
  const state = { platform: detectPlatform(), ca: null, probe: 'pending', fp: String(caSha256 || '').toLowerCase() };

  const close = () => (onClose ? onClose(OVERLAY_ID) : overlay.classList.add('hidden'));
  const footer = overlay.querySelector('.modal-foot');
  // ✕ 在 .modal-head（index.html），「关闭」在 .modal-foot：必须整层 overlay 查，
  // 只查 .modal-foot 会让右上角 ✕ 变成点不动的死按钮（trellis-check B2 实测）。
  for (const btn of overlay.querySelectorAll('[data-ca-close]')) btn.onclick = close;

  // 骨架：状态区 + 平台标签 + 平台页 + 常见失败原因（内容可整体重建）
  const statusHost = el('div', { class: 'ca-status' });
  const tabsHost = el('div', { class: 'modal-tabs', role: 'tablist' });
  const pageHost = el('div', { class: 'ca-page' });
  const failures = collapsible(
    '常见失败原因（四种坑 · 点开看）',
    el(
      'div',
      { class: 'ca-pitfalls' },
      PITFALLS.map((p) =>
        el('div', { class: 'ca-pitfall' }, [
          el('div', { class: 'ca-pitfall-title', text: p.title }),
          el('div', { class: 'ca-note', text: p.judge }),
        ])
      )
    )
  );
  body.replaceChildren(statusHost, tabsHost, pageHost, failures);

  function renderStatus() {
    statusHost.replaceChildren();
    if (state.probe === 'pending') {
      statusHost.append(el('p', { class: 'ca-note', text: '正在从服务器读取当前生效的 CA…' }));
      return;
    }
    if (state.ca?.available) {
      statusHost.append(
        el('p', { class: 'ca-note', text: '服务器当前生效的 CA — SHA256（小写无冒号 hex）：' }),
        el('p', { class: 'ca-fp', text: state.fp || '未知（本页非 HTTPS，浏览器算不出指纹）' }),
        state.fp ? el('p', { class: 'ca-note', text: `冒号分组：${formatFp(state.fp)}` }) : null
      );
      return;
    }
    // 404 / 网络失败：不崩、不空转，明确告诉用户下一步该干什么
    statusHost.append(
      el('p', {
        class: 'ca-note ca-note-warn',
        text:
          state.ca?.status === 404
            ? '这个服务端还没有 /ca.crt 端点（旧版服务端，或服务器上 certs/ca.crt 不存在）。命令和下载先隐藏——请点「📋 复制交给 AI」，让 AI 直接从服务器上取当前生效的 CA。'
            : `读取 /ca.crt 失败（${state.ca?.error || '网络错误'}）。可以点下面的「↻ 重新检测」，或直接「📋 复制交给 AI」交给 AI 处理。`,
      }),
      el('button', {
        class: 'btn btn-secondary small',
        type: 'button',
        text: '↻ 重新检测',
        onclick: () => {
          void probeCa();
        },
      })
    );
  }

  function renderTabs() {
    tabsHost.replaceChildren();
    for (const id of PLATFORM_ORDER) {
      const p = PLATFORMS[id];
      const btn = el('button', {
        class: `modal-tab${id === state.platform ? ' active' : ''}`,
        type: 'button',
        text: p.label,
        'data-platform': id,
        'aria-selected': id === state.platform ? 'true' : 'false',
      });
      btn.onclick = () => {
        state.platform = id;
        renderTabs();
        renderPage();
      };
      tabsHost.append(btn);
    }
  }

  function renderPage() {
    pageHost.replaceChildren();
    const p = PLATFORMS[state.platform];

    if (isMobileUa()) {
      pageHost.append(
        el('p', {
          class: 'ca-note ca-note-warn',
          text: '检测到手机 / 平板浏览器：根证书要装在你实际使用的电脑上，请在那台电脑上打开本页再操作（手机浏览器装不了系统根证书）。',
        })
      );
    }

    if (!secure) {
      pageHost.append(
        el('p', {
          class: 'ca-note ca-note-warn',
          text: '当前页面不是 HTTPS（非安全上下文）：浏览器可能拒绝写剪贴板，命令里的地址也请换成本机局域网地址（如 https://192.168.x.x:8100）。',
        })
      );
    }

    if (!state.ca?.available) {
      pageHost.append(
        el('p', {
          class: 'ca-note',
          text: `这台 ${p.osLabel} 机器要装的是服务器当前生效的 CA；服务器没给出来，就别去装仓库里的副本（那会装错）。把信息交给 AI 是最快的路。`,
        })
      );
      return;
    }

    const installCmd = p.install(base);
    pageHost.append(
      el('p', { class: 'ca-note', text: `在 ${p.osLabel} 上打开终端 / PowerShell，粘贴执行（脚本自己提权、自己体检）：` }),
      el('pre', { class: 'ca-cmd-box', id: 'ca-cmd-install', text: installCmd }),
      el('div', { class: 'ca-row' }, [
        el('button', {
          class: 'btn btn-secondary small',
          type: 'button',
          text: '📋 复制命令',
          onclick: async () => {
            const how = await copyWithFallback(installCmd);
            if (how === 'none') {
              showManualCopy(pageHost, installCmd);
              toast('复制被浏览器拒绝：已放进下面的文本框，请手动复制', 'error');
            } else {
              toast(how === 'clipboard' ? '命令已复制' : '命令已复制（回退方式）', 'info');
            }
          },
        }),
        el('a', { class: 'btn btn-ghost small', href: '/ca.crt', download: 'locallink-ca.crt', text: '⬇️ 下载 CA 证书' }),
      ]),
      el('p', { class: 'ca-note', text: p.note }),
      el('p', { class: 'ca-note', text: '只想体检、不改系统：' }),
      el('pre', { class: 'ca-cmd-box ca-cmd-box-sub', text: p.check(base) })
    );
  }

  async function probeCa() {
    state.probe = 'pending';
    renderStatus();
    renderPage();
    try {
      const res = await fetch('/ca.crt', { cache: 'no-store', credentials: 'same-origin' });
      if (!res.ok) {
        state.ca = { available: false, status: res.status };
      } else {
        const pem = await res.text();
        const sha = await sha256HexOfPem(pem);
        if (sha) state.fp = sha;
        state.ca = { available: true, status: 200, bytes: pem.length, sha256: sha };
      }
    } catch (err) {
      state.ca = { available: false, status: 0, error: String(err && err.message ? err.message : err) };
    }
    state.probe = 'done';
    renderStatus();
    renderPage();
  }

  renderTabs();
  renderPage();
  if (onOpen) onOpen(OVERLAY_ID);
  else overlay.classList.remove('hidden');

  // 「复制交给 AI」主按钮：静态节点（index.html 的 modal-foot），每次打开重新绑定，避免多份闭包
  const copyBtn = footer?.querySelector('#btn-ca-trust-copy');
  if (copyBtn) {
    copyBtn.onclick = async () => {
      const text = buildHandoffBlock({
        baseUrl: base,
        platform: state.platform,
        caSha256: state.fp,
        caStatus: state.ca?.available
          ? `200（已从该端点读回 PEM，${state.ca.bytes} 字符）`
          : state.ca?.status === 404
            ? '404（服务端未提供该端点：旧版服务端，或服务器上 certs/ca.crt 缺失）'
            : `失败（${state.ca?.error || '网络错误'}）`,
        pageUrl: typeof location !== 'undefined' ? location.href : '',
        userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : '',
        secureContext: secure,
      });
      const how = await copyWithFallback(text);
      if (how === 'none') {
        showManualCopy(body, text);
        toast('复制被浏览器拒绝：交接包已放进下面的文本框，请手动复制给 AI', 'error');
      } else {
        toast(how === 'clipboard' ? '交接包已复制，粘贴给 AI 即可' : '交接包已复制（回退方式）', 'info');
      }
    };
  }

  await probeCa();
}
