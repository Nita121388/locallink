/**
 * 轻量看屏与操控独立 Worker（Phase 3 + Native C# Session-0 Bridge v1.1）：
 *
 * - Windows 端采用原生编译型 .NET 采集与输入助手（零 PowerShell、零 AMSI 误报、原生支持 Session 0 SYSTEM 服务投递）；
 * - 支持按需抓帧（capture）或限速循环推流（stream: 0.5..3 fps），带自动背压；
 * - 支持归一化坐标 (xNorm, yNorm) 映射的鼠标点击/双击/右键/滚轮与键盘文本输入；
 * - 所有系统交互隔离在本子进程内，崩溃不影响 Core Agent。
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
let capturing = false;
let streamCfg = { fps: 0, quality: 55, maxWidth: 1280 };
let winHelper = null;
let winHelperReady = false;
let winHelperPromise = null;
let winPending = [];
let reqSeq = 0;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function runExec(bin, args, timeout = 12000) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr?.trim() || err.message));
      else resolve({ stdout: stdout || '', stderr: stderr || '' });
    });
  });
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

function pickHelperCacheDir() {
  const isSystem =
    os.tmpdir().toLowerCase().includes('\\windows\\temp') ||
    String(process.env.USERNAME || '').toUpperCase() === 'SYSTEM';
  if (isSystem) {
    const progData = process.env.ProgramData || 'C:\\ProgramData';
    return path.join(progData, 'AnyDoor', 'plugin-cache');
  }
  return path.join(__dirname, '.cache');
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

    const isSystem =
      os.tmpdir().toLowerCase().includes('\\windows\\temp') ||
      String(process.env.USERNAME || '').toUpperCase() === 'SYSTEM';

    const grantAndResolve = () => {
      try {
        for (const name of fs.readdirSync(cacheDir)) {
          if (name !== fileName && name.startsWith('anydoor-desktop-helper-') && name.endsWith('.exe')) {
            try { fs.rmSync(path.join(cacheDir, name), { force: true }); } catch {}
          }
        }
      } catch {}
      if (!isSystem) return resolve(exePath);
      execFile('icacls', [cacheDir, '/grant', '*S-1-5-32-545:(OI)(CI)RX'], { windowsHide: true, timeout: 5000 }, () => {
        resolve(exePath);
      });
    };

    if (fs.existsSync(exePath)) return grantAndResolve();
    const csc = findCscExe();
    if (!csc) return reject(new Error('未找到 .NET Framework 4.x 编译器 (csc.exe)'));
    const tmpExe = `${exePath}.tmp-${process.pid}-${Date.now()}.exe`;
    const args = [
      '/nologo', '/target:exe', '/platform:anycpu', '/optimize+', '/utf8output',
      `/out:${tmpExe}`, '/r:System.dll', '/r:System.Drawing.dll', '/r:System.Windows.Forms.dll',
      HELPER_CS_PATH,
    ];
    execFile(csc, args, { windowsHide: true, timeout: 20000 }, (err, stdout, stderr) => {
      if (err || !fs.existsSync(tmpExe)) {
        try { fs.rmSync(tmpExe, { force: true }); } catch {}
        return reject(new Error(`编译原生看屏引擎失败: ${(stderr || stdout || err?.message || '').trim().slice(0, 240)}`));
      }
      try {
        if (!fs.existsSync(exePath)) fs.renameSync(tmpExe, exePath);
        else fs.rmSync(tmpExe, { force: true });
      } catch {
        try { fs.rmSync(tmpExe, { force: true }); } catch {}
        if (!fs.existsSync(exePath)) return reject(new Error('写入看屏引擎缓存失败'));
      }
      grantAndResolve();
    });
  });
}

function ensureWinHelper() {
  if (winHelper && winHelperReady) return Promise.resolve();
  if (winHelperPromise) return winHelperPromise;
  winHelperPromise = (async () => {
    const exePath = await ensureCompiledWinHelperExe();
    await new Promise((resolve, reject) => {
      const proc = spawn(exePath, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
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
        reject(new Error(`看屏引擎初始化超时: ${errChunks.join('').slice(0, 200)}`));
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
        if (status === 'OK') p.resolve(rest);
        else p.reject(new Error(rest || 'helper error'));
      });

      proc.on('exit', (code) => {
        clearTimeout(timer);
        const wasReady = winHelperReady;
        winHelperReady = false;
        winHelper = null;
        winHelperPromise = null;
        if (!wasReady) reject(new Error(`看屏引擎提前退出 (code=${code}): ${errChunks.join('').slice(0, 200)}`));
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

async function captureFrame({ quality = 55, maxWidth = 1280 } = {}) {
  const q = Math.min(Math.max(Math.round(Number(quality) || 55), 20), 90);
  const mw = Math.min(Math.max(Math.round(Number(maxWidth) || 1280), 480), 1920);
  const startedAt = Date.now();

  if (process.platform === 'win32') {
    const rest = await callWinHelper(`CAP|__ID__|${mw}|${q}`, 12000);
    const parts = rest.split('|');
    return {
      mime: 'image/jpeg',
      width: Number(parts[0]),
      height: Number(parts[1]),
      screenWidth: Number(parts[2]),
      screenHeight: Number(parts[3]),
      dataBase64: parts[4],
      elapsedMs: Date.now() - startedAt,
      ts: Date.now(),
    };
  }

  const out = path.join(os.tmpdir(), `anydoor-lite-${process.pid}-${Date.now()}.jpg`);
  try {
    if (process.platform === 'darwin') {
      await runExec('screencapture', ['-x', '-t', 'jpg', out], 10000);
    } else if (process.env.WAYLAND_DISPLAY) {
      await runExec('grim', ['-t', 'jpeg', '-q', String(q), out], 10000);
    } else {
      await runExec('scrot', ['-q', String(q), out], 10000);
    }
    const buf = fs.readFileSync(out);
    return {
      mime: 'image/jpeg',
      width: 0,
      height: 0,
      dataBase64: buf.toString('base64'),
      elapsedMs: Date.now() - startedAt,
      ts: Date.now(),
    };
  } finally {
    try { fs.rmSync(out, { force: true }); } catch {}
  }
}

async function handleInput(p) {
  const action = String(p.action || '');
  const xNorm = Math.min(Math.max(Number(p.xNorm) || 0, 0), 1);
  const yNorm = Math.min(Math.max(Number(p.yNorm) || 0, 0), 1);
  if (process.platform === 'win32') {
    let arg = '';
    if (action === 'scroll') arg = String(Math.round(Number(p.delta) || 0));
    else if (action === 'text') arg = Buffer.from(String(p.text || ''), 'utf8').toString('base64');
    else if (action === 'key') arg = String(p.text || p.key || '').replace(/[|\r\n]/g, '');
    await callWinHelper(`INP|__ID__|${action}|${xNorm}|${yNorm}|${arg}`, 8000);
    return;
  }
  throw new Error(`当前平台 (${process.platform}) 暂未配置输入注入驱动`);
}

async function pumpFrame() {
  if (capturing) return;
  capturing = true;
  try {
    const frame = await captureFrame(streamCfg);
    send({ type: 'stream.data', sessionId, payload: { kind: 'frame', ...frame } });
  } catch (err) {
    send({ type: 'stream.data', sessionId, payload: { kind: 'error', msg: err.message } });
  } finally {
    capturing = false;
  }
}

function stopLoop() {
  if (streamTimer) {
    clearInterval(streamTimer);
    streamTimer = null;
  }
}

function setLoop(fps) {
  stopLoop();
  const clamped = Math.min(Math.max(Number(fps) || 0, 0), 3);
  streamCfg.fps = clamped;
  if (clamped > 0) {
    pumpFrame();
    streamTimer = setInterval(pumpFrame, Math.round(1000 / clamped));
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
    send({ type: 'ready', meta: { platform: process.platform, mode: 'view-only' } });
    if (process.platform === 'win32') ensureWinHelper().catch(() => {});
    return;
  }
  if (msg.type === 'stream.data') {
    const p = msg.payload || {};
    if (p.kind === 'capture') {
      if (p.quality) streamCfg.quality = p.quality;
      if (p.maxWidth) streamCfg.maxWidth = p.maxWidth;
      await pumpFrame();
    } else if (p.kind === 'stream') {
      if (p.quality) streamCfg.quality = p.quality;
      if (p.maxWidth) streamCfg.maxWidth = p.maxWidth;
      setLoop(p.fps);
    } else if (p.kind === 'stop') {
      stopLoop();
    } else if (p.kind === 'input') {
      try {
        await handleInput(p);
        send({ type: 'stream.data', sessionId, payload: { kind: 'input.ack', action: p.action } });
        setTimeout(pumpFrame, 120);
      } catch (err) {
        send({ type: 'stream.data', sessionId, payload: { kind: 'error', msg: err.message } });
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
