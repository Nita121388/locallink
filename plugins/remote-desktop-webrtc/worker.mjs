/**
 * 高阶远程桌面独立 Worker（Phase 4）：
 *
 * 1. 通用 WebRTC 信令通道（plugin.signal）：
 *    - 响应 negotiate / offer / ice，回报本机网络拓扑（LAN IP / Tailscale 100.x IP）与传输模式；
 *    - 支持后续无缝挂载可选原生 WebRTC 媒体编码器而不改 AnyDoor 核心。
 * 2. 持久化高速桌面采集与输入引擎（零依赖开箱即用）：
 *    - Windows 上仅启动 1 个常驻隐藏 PowerShell Helper（启动时编译一次 DPI/GDI+/Win32 输入 P/Invoke），
 *      后续单帧捕获 ~60-150ms、鼠标/键盘输入 <30ms，支持自动背压与 2/5/10 fps 流式推送；
 *    - macOS / Linux 走系统原生截屏兜底。
 */

import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

let sessionId = '';
let streamTimer = null;
let inFlight = false;
let streamCfg = { fps: 0, quality: 60, maxWidth: 1280 };
let winHelper = null;
let winHelperReady = false;
let winHelperPromise = null;
let winPending = [];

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

// ---------------------------------------------------------------- Windows 常驻高速 Helper
const WIN_HELPER_PS = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class AdRemoteWin32 {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, int dwData, UIntPtr dwExtraInfo);
}
'@
try { [void][AdRemoteWin32]::SetProcessDPIAware() } catch {}
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$jpegEnc = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
[Console]::Out.WriteLine('HELPER_READY')
[Console]::Out.Flush()

while (($line = [Console]::In.ReadLine()) -ne $null) {
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  $parts = $line.Split('|', 6)
  $op = $parts[0]
  $reqId = $parts[1]
  try {
    if ($op -eq 'CAP') {
      $mw = [int]$parts[2]
      $q = [long]$parts[3]
      $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
      $bmp = New-Object System.Drawing.Bitmap($vs.Width, $vs.Height)
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      $g.CopyFromScreen($vs.Left, $vs.Top, 0, 0, $bmp.Size)
      $g.Dispose()
      $tw = $vs.Width; $th = $vs.Height
      if ($tw -gt $mw) {
        $scale = $mw / [double]$tw
        $tw = $mw; $th = [int][math]::Round($th * $scale)
        $resized = New-Object System.Drawing.Bitmap($tw, $th)
        $rg = [System.Drawing.Graphics]::FromImage($resized)
        $rg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::Bilinear
        $rg.DrawImage($bmp, 0, 0, $tw, $th)
        $rg.Dispose(); $bmp.Dispose(); $bmp = $resized
      }
      $ms = New-Object System.IO.MemoryStream
      $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)
      $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, $q)
      $bmp.Save($ms, $jpegEnc, $ep)
      $bmp.Dispose()
      $b64 = [Convert]::ToBase64String($ms.ToArray())
      $ms.Dispose()
      [Console]::Out.WriteLine("OK|$reqId|$tw|$th|$($vs.Width)|$($vs.Height)|$b64")
      [Console]::Out.Flush()
    } elseif ($op -eq 'INP') {
      $act = $parts[2]
      $xn = [double]$parts[3]
      $yn = [double]$parts[4]
      $arg = if ($parts.Length -gt 5) { $parts[5] } else { '' }
      $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
      $x = [int]($vs.Left + [math]::Round($vs.Width * $xn))
      $y = [int]($vs.Top + [math]::Round($vs.Height * $yn))
      switch ($act) {
        'move'     { [void][AdRemoteWin32]::SetCursorPos($x, $y) }
        'click'    { [void][AdRemoteWin32]::SetCursorPos($x, $y); [AdRemoteWin32]::mouse_event(0x02,0,0,0,[UIntPtr]::Zero); [AdRemoteWin32]::mouse_event(0x04,0,0,0,[UIntPtr]::Zero) }
        'dblclick' { [void][AdRemoteWin32]::SetCursorPos($x, $y); 1..2 | ForEach-Object { [AdRemoteWin32]::mouse_event(0x02,0,0,0,[UIntPtr]::Zero); [AdRemoteWin32]::mouse_event(0x04,0,0,0,[UIntPtr]::Zero) } }
        'rclick'   { [void][AdRemoteWin32]::SetCursorPos($x, $y); [AdRemoteWin32]::mouse_event(0x08,0,0,0,[UIntPtr]::Zero); [AdRemoteWin32]::mouse_event(0x10,0,0,0,[UIntPtr]::Zero) }
        'scroll'   { [void][AdRemoteWin32]::SetCursorPos($x, $y); [AdRemoteWin32]::mouse_event(0x0800,0,0,[int]$arg,[UIntPtr]::Zero) }
        'text'     { $txt = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($arg)); [System.Windows.Forms.SendKeys]::SendWait($txt) }
        'key'      { [System.Windows.Forms.SendKeys]::SendWait($arg) }
      }
      [Console]::Out.WriteLine("OK|$reqId|INP_DONE")
      [Console]::Out.Flush()
    } elseif ($op -eq 'QUIT') {
      break
    }
  } catch {
    $msg = ($_.Exception.Message -replace '[\\r\\n|]', ' ')
    [Console]::Out.WriteLine("ERR|$reqId|$msg")
    [Console]::Out.Flush()
  }
}
`;

function ensureWinHelper() {
  if (winHelper && winHelperReady) return Promise.resolve();
  if (winHelperPromise) return winHelperPromise;
  winHelperPromise = new Promise((resolve, reject) => {
    const tmpScript = path.join(os.tmpdir(), `anydoor-rd-helper-${process.pid}-${Date.now()}.ps1`);
    fs.writeFileSync(tmpScript, WIN_HELPER_PS, 'utf8');
    const proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', tmpScript], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    winHelper = { proc, tmpScript };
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
      if (status === 'OK') p.resolve(rest);
      else p.reject(new Error(rest || 'helper error'));
    });

    proc.on('exit', (code) => {
      clearTimeout(timer);
      const wasReady = winHelperReady;
      winHelperReady = false;
      winHelper = null;
      winHelperPromise = null;
      try { fs.rmSync(tmpScript, { force: true }); } catch {}
      if (!wasReady) reject(new Error(`桌面采集引擎提前退出 (code=${code}): ${errChunks.join('').slice(0, 200)}`));
      for (const p of winPending.splice(0)) {
        clearTimeout(p.timer);
        p.reject(new Error('helper exited'));
      }
    });
  });
  return winHelperPromise;
}

let reqSeq = 0;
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

async function captureFrame({ quality = 60, maxWidth = 1280 } = {}) {
  const q = Math.min(Math.max(Math.round(Number(quality) || 60), 20), 92);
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

async function pumpFrame() {
  if (inFlight) return;
  inFlight = true;
  try {
    const frame = await captureFrame(streamCfg);
    send({ type: 'stream.data', sessionId, payload: { kind: 'frame', ...frame } });
  } catch (err) {
    send({ type: 'stream.data', sessionId, payload: { kind: 'error', msg: err.message } });
  } finally {
    inFlight = false;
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
  const clamped = Math.min(Math.max(Number(fps) || 0, 0), 10);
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
    try { fs.rmSync(winHelper.tmpScript, { force: true }); } catch {}
    winHelper = null;
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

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
        ...net,
      },
    });
    if (process.platform === 'win32') {
      ensureWinHelper().catch(() => {});
    }
    return;
  }

  // 通用 WebRTC 信令协商通道（plugin.signal）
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
          ...net,
        },
      });
    } else if (p.kind === 'offer') {
      // 完整透传协商语义：无原生编码器时明确告知走持久化低延迟流回退，不假装 P2P
      send({
        type: 'signal',
        sessionId,
        payload: {
          kind: 'answer',
          accepted: false,
          fallback: 'persistent-stream',
          reason: '当前节点未安装原生 WebRTC 编码扩展，已自动切换至常驻低延迟帧流模式',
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
        await injectInput(p);
        send({ type: 'stream.data', sessionId, payload: { kind: 'input.ack', action: p.action } });
        if (streamCfg.fps === 0) setTimeout(pumpFrame, 80);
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
