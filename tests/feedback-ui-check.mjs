/**
 * 建议与反馈 Web UI 真实浏览器验收（拖拽图片/文件 + Ctrl+V 粘贴截图 + 提交预览 + 移动端适配）
 *
 * 覆盖：
 *  1. 顶栏「💡 提建议」与 ⚙️ 菜单「💡 提建议与反馈」入口均存在；
 *  2. 打开弹窗后，通过真实 DragEvent(DataTransfer) 拖入 1 张 PNG + 1 个 TXT 文件，预览区正确展示缩略图与文件名；
 *  3. 在弹窗内触发真实 ClipboardEvent('paste') 粘贴 PNG 截图：
 *     - 附件自动追加到建议草稿，命名为 pasted-image-*.png；
 *     - 背景聊天区不误发文件（验证捕获拦截隔离）；
 *  4. 移除 1 个待上传附件后提交，自动切到「📋 已提交」，渲染文字内容、内联图片缩略图与文件下载芯片；
 *  5. 移动端 390×844 视口无横向溢出，分类按钮触控高度 >= 44px；按 Esc 关闭弹窗。
 */

import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServerApp } from '../server/src/server.js';
import { sha256Hex } from '../server/src/auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const CHROME_CANDIDATES = process.env.CHROME_PATH
  ? [process.env.CHROME_PATH]
  : [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/usr/bin/google-chrome',
      '/usr/bin/chromium',
      path.join(process.env.LOCALAPPDATA || '', 'ms-playwright', 'chromium-1255', 'chrome-win64', 'chrome.exe'),
    ];
const CHROME = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
if (!CHROME) {
  console.log('[SKIP] 未找到 Chrome/Chromium（可用 CHROME_PATH 指定）');
  process.exit(0);
}

const CDP_PORT = Number(process.env.FB_UI_CDP_PORT || 19500 + Math.floor(Math.random() * 400));
const WORK = path.join(ROOT, 'tmp', 'feedback-ui-check');
fs.rmSync(WORK, { recursive: true, force: true });
fs.mkdirSync(WORK, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0;
let fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) {
    pass += 1;
    console.log(`  [OK] ${name}`);
  } else {
    fail += 1;
    console.log(`  [FAIL] ${name}${detail ? ` -- ${String(detail).slice(0, 600)}` : ''}`);
  }
};

function genCert(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const keyPath = path.join(dir, 'server.key');
  const certPath = path.join(dir, 'server.crt');
  const cnfPath = path.join(dir, 'openssl.cnf');
  fs.writeFileSync(cnfPath, '[req]\ndistinguished_name=dn\nx509_extensions=v3\nprompt=no\n[dn]\nCN=127.0.0.1\n[v3]\nsubjectAltName=IP:127.0.0.1,DNS:localhost\n');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-config', cnfPath, '-keyout', keyPath, '-out', certPath, '-days', '2'], { stdio: 'pipe' });
  return { keyPath, certPath };
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve);
      this.ws.addEventListener('error', reject);
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  }
  async send(method, params = {}) {
    await this.ready;
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'JS exception');
    }
    return r.result?.value;
  }
  close() {
    try { this.ws.close(); } catch {}
  }
}

async function main() {
  const { keyPath, certPath } = genCert(path.join(WORK, 'certs'));
  const cfgPath = path.join(WORK, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    serverMode: 'lan',
    host: '127.0.0.1',
    port: 0,
    publicBaseUrl: 'https://127.0.0.1:0',
    tls: { certPath, keyPath },
    storage: {
      stagingDir: path.join(WORK, 'data', 'staging'),
      logsDir: path.join(WORK, 'logs'),
      historyFile: path.join(WORK, 'data', 'transfers.jsonl'),
      messagesFile: path.join(WORK, 'data', 'messages.jsonl'),
      labelHistoryFile: path.join(WORK, 'data', 'label-history.jsonl'),
      appsFile: path.join(WORK, 'data', 'apps.json'),
      diagFile: path.join(WORK, 'data', 'install-diags.jsonl'),
      feedbackFile: path.join(WORK, 'data', 'feedbacks.jsonl'),
      feedbackFilesDir: path.join(WORK, 'data', 'feedback-files'),
      runtimeDir: path.join(WORK, 'data', 'runtime'),
    },
    apiTokens: [{ name: 'ui-admin', tokenSha256: sha256Hex('ui-tok'), scopes: ['read', 'transfer', 'exec', 'admin'] }],
    devices: [],
  }, null, 2));

  const ctx = createServerApp(cfgPath);
  const srv = https.createServer({ key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) }, ctx.app);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const baseUrl = `https://127.0.0.1:${port}`;
  ctx.config.publicBaseUrl = baseUrl;

  const userDataDir = path.join(WORK, 'chrome-profile');
  const chrome = spawn(CHROME, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--ignore-certificate-errors',
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${userDataDir}`,
    '--window-size=1280,900',
    'about:blank',
  ], { stdio: 'ignore' });

  let cdp = null;
  try {
    let target = null;
    for (let i = 0; i < 40; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`);
        const list = await res.json();
        target = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (target) break;
      } catch {}
      await sleep(200);
    }
    if (!target) throw new Error('Chrome CDP 未就绪');

    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.navigate', { url: baseUrl });
    await sleep(1400);

    // 1. 入口检查
    const entries = await cdp.eval(`(() => ({
      topBtn: !!document.getElementById('btn-feedback'),
      menuBtn: !!document.getElementById('btn-feedback-menu'),
      overlayHidden: document.getElementById('feedback-overlay')?.classList.contains('hidden')
    }))()`);
    check('顶栏与设置菜单均有提建议入口', entries.topBtn && entries.menuBtn && entries.overlayHidden, JSON.stringify(entries));

    // 2. 点击打开弹窗
    await cdp.eval(`document.getElementById('btn-feedback').click()`);
    await sleep(500);
    const opened = await cdp.eval(`(() => ({
      visible: !document.getElementById('feedback-overlay').classList.contains('hidden'),
      hasDropzone: !!document.getElementById('fb-dropzone'),
      hasTextarea: !!document.getElementById('fb-content-input'),
    }))()`);
    check('点击「💡 提建议」打开弹窗并渲染拖拽区与输入框', opened.visible && opened.hasDropzone && opened.hasTextarea, JSON.stringify(opened));

    // 3. 模拟拖拽图片 + 普通文件到 .fb-dropzone
    const dragResult = await cdp.eval(`(() => {
      const pngBytes = new Uint8Array([
        0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0x00,0x00,0x00,0x0d,0x49,0x48,0x44,0x52,
        0x00,0x00,0x00,0x01,0x00,0x00,0x00,0x01,0x08,0x06,0x00,0x00,0x00,0x1f,0x15,0xc4,
        0x89,0x00,0x00,0x00,0x0d,0x49,0x44,0x41,0x54,0x78,0x9c,0x63,0x60,0xf8,0xcf,0x00,
        0x00,0x00,0x02,0x01,0x01,0xe2,0x21,0xbc,0x33,0x00,0x00,0x00,0x00,0x49,0x45,0x4e,
        0x44,0xae,0x42,0x60,0x82
      ]);
      const f1 = new File([pngBytes], 'drag-shot.png', { type: 'image/png' });
      const f2 = new File(['hello log line\\n'], 'error.log', { type: 'text/plain' });
      const dt = new DataTransfer();
      dt.items.add(f1);
      dt.items.add(f2);
      const dz = document.getElementById('fb-dropzone');
      dz.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }));
      const highlighted = dz.classList.contains('dragover');
      dz.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
      const items = Array.from(document.querySelectorAll('#fb-pending-list .fb-att-item'));
      return {
        highlighted,
        count: items.length,
        names: items.map((n) => n.querySelector('.fb-att-name')?.textContent),
        thumbCount: document.querySelectorAll('#fb-pending-list img.fb-att-thumb').length,
      };
    })()`);
    check('拖拽图片与文件触发高亮并渲染缩略图与文件名',
      dragResult.highlighted && dragResult.count === 2 && dragResult.thumbCount === 1 &&
      dragResult.names.includes('drag-shot.png') && dragResult.names.includes('error.log'),
      JSON.stringify(dragResult));

    // 4. 模拟 Ctrl+V 粘贴截图（并验证背景聊天区不拦截误发）
    const pasteResult = await cdp.eval(`(() => {
      let leakedToWorkspace = false;
      const wsSpy = (ev) => { if (!ev.defaultPrevented) leakedToWorkspace = true; };
      document.addEventListener('paste', wsSpy);
      const pngBytes = new Uint8Array([
        0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0x00,0x00,0x00,0x0d,0x49,0x48,0x44,0x52,
        0x00,0x00,0x00,0x01,0x00,0x00,0x00,0x01,0x08,0x06,0x00,0x00,0x00,0x1f,0x15,0xc4,
        0x89,0x00,0x00,0x00,0x0d,0x49,0x44,0x41,0x54,0x78,0x9c,0x63,0x60,0xf8,0xcf,0x00,
        0x00,0x00,0x02,0x01,0x01,0xe2,0x21,0xbc,0x33,0x00,0x00,0x00,0x00,0x49,0x45,0x4e,
        0x44,0xae,0x42,0x60,0x82
      ]);
      const dt = new DataTransfer();
      dt.items.add(new File([pngBytes], 'image.png', { type: 'image/png' }));
      const ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
      document.getElementById('fb-content-input').dispatchEvent(ev);
      document.removeEventListener('paste', wsSpy);
      const names = Array.from(document.querySelectorAll('#fb-pending-list .fb-att-name')).map((n) => n.textContent);
      return {
        leakedToWorkspace,
        count: names.length,
        hasPastedName: names.some((n) => /^pasted-image-.*\.png$/.test(n)),
        names,
      };
    })()`);
    check('弹窗内 Ctrl+V 粘贴截图自动命名并隔离背景聊天区',
      !pasteResult.leakedToWorkspace && pasteResult.count === 3 && pasteResult.hasPastedName,
      JSON.stringify(pasteResult));

    // 5. 移除 1 个附件 + 填写标题正文 + 提交
    await cdp.eval(`(() => {
      document.querySelector('#fb-pending-list .fb-att-rm').click();
      const title = document.getElementById('fb-title-input');
      title.value = 'UI 自动化建议';
      title.dispatchEvent(new Event('input', { bubbles: true }));
      const ta = document.getElementById('fb-content-input');
      ta.value = '拖拽和粘贴截图都很好用';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('btn-fb-submit').click();
    })()`);
    await sleep(900);

    const submitted = await cdp.eval(`(() => {
      const card = document.querySelector('.fb-card');
      if (!card) return { found: false };
      return {
        found: true,
        title: card.querySelector('.fb-card-title')?.textContent,
        content: card.querySelector('.fb-card-content')?.textContent,
        imgCount: card.querySelectorAll('img.fb-card-thumb').length,
        fileChipCount: card.querySelectorAll('a.fb-file-chip').length,
      };
    })()`);
    check('提交后自动切到「已提交」并展示正文、图片缩略图与文件下载链接',
      submitted.found &&
      submitted.title === 'UI 自动化建议' &&
      submitted.content === '拖拽和粘贴截图都很好用' &&
      submitted.imgCount === 1 &&
      submitted.fileChipCount === 1,
      JSON.stringify(submitted));

    // 6. 移动端 390×844 视口检查
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await sleep(200);
    await cdp.eval(`document.querySelector('.fb-tabs-host button[data-value="compose"]').click()`);
    await sleep(200);
    const mobile = await cdp.eval(`(() => {
      const modal = document.querySelector('#feedback-overlay .fb-modal');
      const rect = modal.getBoundingClientRect();
      const catBtn = document.querySelector('.fb-cat-btn');
      const catH = catBtn ? catBtn.getBoundingClientRect().height : 0;
      return {
        overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        modalFits: rect.width <= window.innerWidth + 1,
        catH,
      };
    })()`);
    check('移动端 390×844 视口不溢出且分类按钮触控高度 >= 44px',
      !mobile.overflow && mobile.modalFits && mobile.catH >= 44,
      JSON.stringify(mobile));

    // 7. Esc 关闭弹窗
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await sleep(200);
    const closedByEsc = await cdp.eval(`document.getElementById('feedback-overlay').classList.contains('hidden')`);
    check('按 Esc 可关闭建议弹窗', closedByEsc === true);
  } finally {
    if (cdp) cdp.close();
    try { chrome.kill('SIGKILL'); } catch {}
    await new Promise((r) => srv.close(r));
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  if (fail > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
