/**
 * 高阶远程桌面独立 Worker（v1.3.0 — 脏矩形增量编码 + 信用流控防 Bufferbloat + 输入优先队列 + 自动清理旧缓存）：
 *
 * 1. 通用 WebRTC 信令通道（plugin.signal）：响应 negotiate / offer / ice，上报局域网与 Tailnet 拓扑；
 * 2. 原生编译型 .NET 桌面采集引擎（零 PowerShell、零 AMSI 误报、原生支持 Session 0 桥接）：
 *    - 静态画面 0 字节跳过（NOCHANGE）；局部变化仅编码脏矩形 JPEG（DELTA，通常 2–8 KB，比全屏小 15–50 倍）；
 *    - 浏览器回传 frame.ack 实现信用流控（最多 2 帧在途），彻底消除跨洋链路 TCP/WS 排队延迟；
 *    - 鼠标/键盘输入优先抢占（pendingInputs > 0 时暂停定时抓帧），输入后 25ms 触发增量补帧；
 *    - 自动清理旧哈希版本的缓存 exe 与临时文件，会话结束释放全部 GDI 句柄与缓冲区。
 */

import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HELPER_CS_PATH = path.join(__dirname, 'win-desktop-helper.cs');

let sessionId = '';
let streamTimer = null;
let postInputTimer = null;
let inFlightCap = false;
let pendingInputs = 0;
let unackedFrames = 0;
let lastFrameSentAt = 0;
let clientSupportsAck = false;
let forceNextKey = true;
let streamCfg = { fps: 0, quality: 60, maxWidth: 1280, delta: true };

let winHelper = null;
let winHelperReady = false;
let winHelperPromise = null;
let winPending = [];
let reqSeq = 0;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function collectNetworkHints() {
  const lanIps = [];
  let tailscaleIp = '';
  try {
    for (const list of Object.values(os.networkInterfaces() || {})) {
      for (const ni of list || []) {
        if (!ni || ni.internal || ni.family !== 'IPv4') continue;
        if (ni.address.startsWith('100.')) tailscaleIp = tailscaleIp || ni.address;
        else lanIps.push(ni.address);
      }
    }
  } catch {}
  return { lanIps: [...new Set(lanIps)].slice(0, 6), tailscaleIp };
}

function findCscExe() {
  const winDir = process.env.SystemRoot || 'C:\\Windows';
  const candidates = [
    path.join(winDir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(winDir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function isSystemContext() {
  return (
    os.tmpdir().toLowerCase().includes('\\windows\\temp') ||
    String(process.env.USERNAME || '').toUpperCase() === 'SYSTEM'
  );
}

function pickHelperCacheDir() {
  if (isSystemContext()) {
    const progData = process.env.ProgramData || 'C:\\ProgramData';
    return path.join(progData, 'AnyDoor', 'plugin-cache');
  }
  return path.join(__dirname, '.cache');
}

/** 清理历史旧版本编译产物与半成品临时文件，不影响当前正在使用的缓存 */
function pruneStaleHelperCache(cacheDir, keepName) {
  try {
    for (const name of fs.readdirSync(cacheDir)) {
      if (name === keepName) continue;
      if (name.startsWith('anydoor-desktop-helper-') && name.endsWith('.exe')) {
        try { fs.rmSync(path.join(cacheDir, name), { force: true }); } catch {}
      }
    }
  } catch {}
}

function ensureCompiledWinHelperExe() {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(HELPER_CS_PATH)) {
      return reject(new Error('插件缺少 win-desktop-helper.cs'));
    }
    const csBuf = fs.readFileSync(HELPER_CS_PATH);
    const hash = crypto.createHash('sha256').update(csBuf).digest('hex').slice(0, 12);
    const cacheDir = pickHelperCacheDir();
    fs.mkdirSync(cacheDir, { recursive: true });
    const fileName = `anydoor-desktop-helper-${hash}.exe`;
    const exePath = path.join(cacheDir, fileName);

    const finish = () => {
      pruneStaleHelperCache(cacheDir, fileName);
      if (!isSystemContext()) return resolve(exePath);
      execFile('icacls', [cacheDir, '/grant', '*S-1-5-32-545:(OI)(CI)RX'], { windowsHide: true, timeout: 5000 }, () => {
        resolve(exePath);
      });
    };

    if (fs.existsSync(exePath)) return finish();

    const csc = findCscExe();
    if (!csc) {
      return reject(new Error('未找到 .NET Framework 4.x 编译器 (csc.exe)，无法初始化原生桌面采集引擎'));
    }
    const tmpExe = `${exePath}.tmp-${process.pid}-${Date.now()}.exe`;
    const args = [
      '/nologo', '/target:exe', '/platform:anycpu', '/optimize+', '/utf8output',
      `/out:${tmpExe}`, '/r:System.dll', '/r:System.Drawing.dll', '/r:System.Windows.Forms.dll',
      HELPER_CS_PATH,
    ];
    execFile(csc, args, { windowsHide: true, timeout: 20000 }, (err, stdout, stderr) => {
      if (err || !fs.existsSync(tmpExe)) {
        try { fs.rmSync(tmpExe, { force: true }); } catch {}
        return reject(new Error(`编译原生桌面采集引擎失败: ${(stderr || stdout || err?.message || '').trim().slice(0, 240)}`));
      }
      try {
        if (!fs.existsSync(exePath)) fs.renameSync(tmpExe, exePath);
        else fs.rmSync(tmpExe, { force: true });
      } catch {
        try { fs.rmSync(tmpExe, { force: true }); } catch {}
        if (!fs.existsSync(exePath)) return reject(new Error('写入桌面采集引擎缓存失败'));
      }
      finish();
    });
  });
}

// ---------------------------------------------------------------- Windows 原生常驻高速 Helper
function ensureWinHelper() {
  if (winHelper && winHelperReady) return Promise.resolve();
  if (winHelperPromise) return winHelperPromise;
  winHelperPromise = (async () => {
    const exePath = await ensureCompiledWinHelperExe();
    await new Promise((resolve, reject) => {
      const proc = spawn(exePath, [], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      winHelper = { proc, exePath };
      const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
      const errChunks = [];
      proc.stderr.on('data', (d) => {
        const s = d.toString('utf8');
        errChunks.push(s);
        process.stderr.write(s);
      });
      const timer = setTimeout(() => {
        winHelperPromise = null;
        reject(new Error(`桌面采集引擎初始化超时: ${errChunks.join('').slice(0, 200)}`));
      }, 15000);

      rl.on('line', (line) => {
        if (line === 'HELPER_READY' && !winHelperReady) {
          winHelperReady = true;
          clearTimeout(timer);
          resolve();
          return;
        }
        const sep1 = line.indexOf('|');
        const sep2 = sep1 > 0 ? line.indexOf('|', sep1 + 1) : -1;
        if (sep1 < 0 || sep2 < 0) return;
        const status = line.slice(0, sep1);
        const reqId = line.slice(sep1 + 1, sep2);
        const rest = line.slice(sep2 + 1);
        const idx = winPending.findIndex((p) => p.reqId === reqId);
        if (idx < 0) return;
        const p = winPending.splice(idx, 1)[0];
        clearTimeout(p.timer);
        if (status === 'OK' || status === 'DELTA' || status === 'NOCHANGE') {
          p.resolve({ status, rest });
        } else {
          p.reject(new Error(rest || 'helper error'));
        }
      });

      proc.on('exit', (code) => {
        clearTimeout(timer);
        const wasReady = winHelperReady;
        winHelperReady = false;
        winHelper = null;
        winHelperPromise = null;
        if (!wasReady) reject(new Error(`桌面采集引擎提前退出 (code=${code}): ${errChunks.join('').slice(0, 200)}`));
        for (const p of winPending.splice(0)) {
          clearTimeout(p.timer);
          p.reject(new Error('helper exited'));
        }
      });
    });
  })().catch((err) => {
    winHelperPromise = null;
    throw err;
  });
  return winHelperPromise;
}

async function callWinHelper(cmdLine, timeoutMs = 10000) {
  await ensureWinHelper();
  const reqId = `r${++reqSeq}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const idx = winPending.findIndex((p) => p.reqId === reqId);
      if (idx >= 0) winPending.splice(idx, 1);
      reject(new Error('helper command timeout'));
    }, timeoutMs);
    winPending.push({ reqId, resolve, reject, timer });
    winHelper.proc.stdin.write(cmdLine.replace('__ID__', reqId) + '\n');
  });
}

function execSimple(bin, args, timeout = 10000) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout, windowsHide: true }, (err) => (err ? reject(err) : resolve()));
  });
}

async function captureFrame({ quality = 60, maxWidth = 1280, useDelta = false, forceKey = true } = {}) {
  const q = Math.min(Math.max(Math.round(Number(quality) || 60), 20), 92);
  const mw = Math.min(Math.max(Math.round(Number(maxWidth) || 1280), 480), 1920);
  const startedAt = Date.now();

  if (process.platform === 'win32') {
    const cmd = useDelta ? `CAPD|__ID__|${mw}|${q}|${forceKey ? 1 : 0}` : `CAP|__ID__|${mw}|${q}`;
    const { status, rest } = await callWinHelper(cmd, 12000);
    if (status === 'NOCHANGE') {
      return null;
    }
    if (status === 'DELTA') {
      const parts = rest.split('|');
      return {
        mime: 'image/jpeg',
        partial: true,
        width: Number(parts[0]),
        height: Number(parts[1]),
        screenWidth: Number(parts[2]),
        screenHeight: Number(parts[3]),
        x: Number(parts[4]),
        y: Number(parts[5]),
        w: Number(parts[6]),
        h: Number(parts[7]),
        dataBase64: parts[8],
        elapsedMs: Date.now() - startedAt,
        transport: 'persistent-stream',
        ts: Date.now(),
      };
    }
    const parts = rest.split('|');
    return {
      mime: 'image/jpeg',
      partial: false,
      width: Number(parts[0]),
      height: Number(parts[1]),
      screenWidth: Number(parts[2]),
      screenHeight: Number(parts[3]),
      dataBase64: parts[4],
      elapsedMs: Date.now() - startedAt,
      transport: 'persistent-stream',
      ts: Date.now(),
    };
  }

  const out = path.join(os.tmpdir(), `anydoor-rd-${process.pid}-${Date.now()}.jpg`);
  try {
    if (process.platform === 'darwin') await execSimple('screencapture', ['-x', '-t', 'jpg', out]);
    else if (process.env.WAYLAND_DISPLAY) await execSimple('grim', ['-t', 'jpeg', '-q', String(q), out]);
    else await execSimple('scrot', ['-q', String(q), out]);
    const buf = fs.readFileSync(out);
    return {
      mime: 'image/jpeg',
      partial: false,
      width: 0,
      height: 0,
      dataBase64: buf.toString('base64'),
      elapsedMs: Date.now() - startedAt,
      transport: 'persistent-stream',
      ts: Date.now(),
    };
  } finally {
    try { fs.rmSync(out, { force: true }); } catch {}
  }
}

async function injectInput(p) {
  const act = String(p.action || '');
  const xn = Math.min(Math.max(Number(p.xNorm) || 0, 0), 1);
  const yn = Math.min(Math.max(Number(p.yNorm) || 0, 0), 1);
  if (process.platform === 'win32') {
    let arg = '';
    if (act === 'scroll') arg = String(Math.round(Number(p.delta) || 0));
    else if (act === 'text') arg = Buffer.from(String(p.text || ''), 'utf8').toString('base64');
    else if (act === 'key') arg = String(p.key || '').replace(/[|\r\n]/g, '');
    await callWinHelper(`INP|__ID__|${act}|${xn}|${yn}|${arg}`, 6000);
    return;
  }
  throw new Error(`当前平台 (${process.platform}) 暂未配置输入注入驱动`);
}

async function pumpFrame({ isSingleCapture = false } = {}) {
  if (inFlightCap) return;
  // 输入优先：有待处理的鼠标/键盘输入时让路，绝不让输入排在截屏后面
  if (!isSingleCapture && pendingInputs > 0) return;
  // 信用流控：最多 2 帧在途，防止跨洋链路 TCP/WS bufferbloat 堆积秒级延迟
  if (!isSingleCapture && clientSupportsAck && unackedFrames >= 2 && Date.now() - lastFrameSentAt < 1500) {
    return;
  }

  inFlightCap = true;
  try {
    const useDelta = !isSingleCapture && streamCfg.delta !== false;
    const fk = isSingleCapture || forceNextKey;
    const frame = await captureFrame({
      quality: streamCfg.quality,
      maxWidth: streamCfg.maxWidth,
      useDelta,
      forceKey: fk,
    });
    if (frame) {
      forceNextKey = false;
      if (!isSingleCapture) {
        unackedFrames = Math.min(unackedFrames + 1, 4);
        lastFrameSentAt = Date.now();
      }
      send({ type: 'stream.data', sessionId, payload: { kind: 'frame', ...frame } });
    }
  } catch (err) {
    send({ type: 'stream.data', sessionId, payload: { kind: 'error', msg: err.message } });
  } finally {
    inFlightCap = false;
  }
}

function scheduleFastDelta(delayMs = 25) {
  if (postInputTimer) clearTimeout(postInputTimer);
  postInputTimer = setTimeout(() => {
    postInputTimer = null;
    pumpFrame({ isSingleCapture: false });
  }, delayMs);
}

function stopLoop() {
  if (streamTimer) {
    clearInterval(streamTimer);
    streamTimer = null;
  }
  if (postInputTimer) {
    clearTimeout(postInputTimer);
    postInputTimer = null;
  }
}

function setLoop(fps) {
  stopLoop();
  const clamped = Math.min(Math.max(Number(fps) || 0, 0), 20);
  streamCfg.fps = clamped;
  if (clamped > 0) {
    pumpFrame({ isSingleCapture: false });
    streamTimer = setInterval(() => pumpFrame({ isSingleCapture: false }), Math.round(1000 / clamped));
  }
}

function cleanup() {
  stopLoop();
  if (winHelper) {
    try { winHelper.proc.stdin.write('QUIT|0\n'); } catch {}
    try { winHelper.proc.kill('SIGTERM'); } catch {}
    winHelper = null;
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  let msg;
  try { msg = JSON.parse(line.replace(/^\uFEFF/, '')); } catch { return; }

  if (msg.type === 'init') {
    sessionId = msg.sessionId || '';
    const net = collectNetworkHints();
    send({
      type: 'ready',
      meta: {
        platform: process.platform,
        webrtcSignalingReady: true,
        nativeWebrtcAdapter: !!process.env.ANYDOOR_WEBRTC_ADAPTER,
        fallbackTransport: 'persistent-stream',
        deltaSupported: true,
        ...net,
      },
    });
    if (process.platform === 'win32') {
      ensureWinHelper().catch(() => {});
    }
    return;
  }

  if (msg.type === 'signal') {
    const p = msg.payload || {};
    const net = collectNetworkHints();
    if (p.kind === 'negotiate') {
      send({
        type: 'signal',
        sessionId,
        payload: {
          kind: 'capabilities',
          webrtcSignalingReady: true,
          nativeWebrtcAdapter: !!process.env.ANYDOOR_WEBRTC_ADAPTER,
          recommendedTransport: process.env.ANYDOOR_WEBRTC_ADAPTER ? 'webrtc-p2p' : 'persistent-stream',
          deltaSupported: true,
          ...net,
        },
      });
    } else if (p.kind === 'offer') {
      send({
        type: 'signal',
        sessionId,
        payload: {
          kind: 'answer',
          accepted: false,
          fallback: 'persistent-stream',
          reason: '当前节点采用原生脏矩形增量流（无变化 0 字节，局部变化 2-8KB）',
          echoOfferType: p.type || 'offer',
          ...net,
        },
      });
    } else if (p.kind === 'ice') {
      send({
        type: 'signal',
        sessionId,
        payload: { kind: 'ice.ack', candidateReceived: !!p.candidate },
      });
    }
    return;
  }

  if (msg.type === 'stream.data') {
    const p = msg.payload || {};
    if (p.kind === 'frame.ack') {
      clientSupportsAck = true;
      unackedFrames = Math.max(0, unackedFrames - 1);
      // 收到 ACK 后若有积压需求立即按需推进，减少空闲等待
      if (streamCfg.fps > 0 && unackedFrames === 0 && !inFlightCap && pendingInputs === 0) {
        if (Date.now() - lastFrameSentAt >= Math.round(1000 / streamCfg.fps)) {
          pumpFrame({ isSingleCapture: false });
        }
      }
      return;
    }
    if (p.kind === 'keyframe') {
      forceNextKey = true;
      return;
    }
    if (p.kind === 'capture') {
      if (p.quality) streamCfg.quality = p.quality;
      if (p.maxWidth) streamCfg.maxWidth = p.maxWidth;
      await pumpFrame({ isSingleCapture: true });
    } else if (p.kind === 'stream') {
      if (p.quality) streamCfg.quality = p.quality;
      if (p.maxWidth) streamCfg.maxWidth = p.maxWidth;
      if (typeof p.delta === 'boolean') streamCfg.delta = p.delta;
      forceNextKey = true;
      unackedFrames = 0;
      setLoop(p.fps);
    } else if (p.kind === 'stop') {
      stopLoop();
    } else if (p.kind === 'input') {
      pendingInputs++;
      try {
        await injectInput(p);
        send({ type: 'stream.data', sessionId, payload: { kind: 'input.ack', action: p.action } });
        // 输入后迅速抓一帧增量，保证点击/打字反馈毫秒级可见
        scheduleFastDelta(p.action === 'move' ? 16 : 30);
      } catch (err) {
        send({ type: 'stream.data', sessionId, payload: { kind: 'error', msg: err.message } });
      } finally {
        pendingInputs = Math.max(0, pendingInputs - 1);
      }
    }
    return;
  }

  if (msg.type === 'close') {
    cleanup();
    process.exit(0);
  }
});

process.on('SIGTERM', () => { cleanup(); process.exit(0); });
process.on('SIGINT', () => { cleanup(); process.exit(0); });
