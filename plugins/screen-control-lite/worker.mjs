/**
 * 轻量看屏与操控独立 Worker（Phase 3：443 全网必通，独立进程隔离）。
 *
 * - 支持按需抓帧（capture）或限速循环推流（stream: 0.5..3 fps），带自动背压（上一帧未完不并发叠帧）；
 * - 支持归一化坐标 (xNorm, yNorm) 映射的鼠标点击/双击/右键/滚轮与键盘文本输入；
 * - 所有系统交互隔离在本子进程内，崩溃不影响 Core Agent。
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

let sessionId = '';
let streamTimer = null;
let capturing = false;
let streamCfg = { fps: 0, quality: 55, maxWidth: 1280 };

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

async function captureFrame({ quality = 55, maxWidth = 1280 } = {}) {
  const q = Math.min(Math.max(Math.round(Number(quality) || 55), 20), 90);
  const mw = Math.min(Math.max(Math.round(Number(maxWidth) || 1280), 480), 1920);
  const startedAt = Date.now();

  if (process.platform === 'win32') {
    const ps = `
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class DpiLite { [DllImport("user32.dll")] public static extern bool SetProcessDPIAware(); }' -ErrorAction SilentlyContinue
try { [void][DpiLite]::SetProcessDPIAware() } catch {}
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
$bmp = New-Object System.Drawing.Bitmap($vs.Width, $vs.Height)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($vs.Left, $vs.Top, 0, 0, $bmp.Size)
$g.Dispose()
$tw = $vs.Width; $th = $vs.Height
if ($tw -gt ${mw}) {
  $scale = ${mw} / [double]$tw
  $tw = ${mw}; $th = [int][math]::Round($th * $scale)
  $resized = New-Object System.Drawing.Bitmap($tw, $th)
  $rg = [System.Drawing.Graphics]::FromImage($resized)
  $rg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::Bilinear
  $rg.DrawImage($bmp, 0, 0, $tw, $th)
  $rg.Dispose(); $bmp.Dispose(); $bmp = $resized
}
$ms = New-Object System.IO.MemoryStream
$enc = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
$ep = New-Object System.Drawing.Imaging.EncoderParameters(1)
$ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]${q})
$bmp.Save($ms, $enc, $ep)
$bmp.Dispose()
$b64 = [Convert]::ToBase64String($ms.ToArray())
$ms.Dispose()
Write-Output ("FRAME|" + $tw + "|" + $th + "|" + $vs.Width + "|" + $vs.Height + "|" + $b64)
`;
    const { stdout } = await runExec('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], 15000);
    const line = stdout.split(/\r?\n/).find((l) => l.startsWith('FRAME|'));
    if (!line) throw new Error('未能抓到桌面画面（可能处于锁屏或无交互桌面）');
    const parts = line.split('|');
    return {
      mime: 'image/jpeg',
      width: Number(parts[1]),
      height: Number(parts[2]),
      screenWidth: Number(parts[3]),
      screenHeight: Number(parts[4]),
      dataBase64: parts[5],
      elapsedMs: Date.now() - startedAt,
      ts: Date.now(),
    };
  }

  // macOS / Linux 抓帧到临时 JPEG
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
    const safeText = String(p.text || '').replace(/['\r\n]/g, ' ');
    const delta = Math.round(Number(p.delta) || 0);
    const ps = `
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class AnyDoorInput { [DllImport("user32.dll")] public static extern bool SetProcessDPIAware(); [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y); [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, int dwData, UIntPtr dwExtraInfo); }' -ErrorAction SilentlyContinue
try { [void][AnyDoorInput]::SetProcessDPIAware() } catch {}
Add-Type -AssemblyName System.Windows.Forms
$vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
$x = [int]($vs.Left + [math]::Round($vs.Width * ${xNorm}))
$y = [int]($vs.Top + [math]::Round($vs.Height * ${yNorm}))
switch ('${action}') {
  'click'    { [AnyDoorInput]::SetCursorPos($x, $y) | Out-Null; [AnyDoorInput]::mouse_event(0x02,0,0,0,[UIntPtr]::Zero); [AnyDoorInput]::mouse_event(0x04,0,0,0,[UIntPtr]::Zero) }
  'dblclick' { [AnyDoorInput]::SetCursorPos($x, $y) | Out-Null; 1..2 | ForEach-Object { [AnyDoorInput]::mouse_event(0x02,0,0,0,[UIntPtr]::Zero); [AnyDoorInput]::mouse_event(0x04,0,0,0,[UIntPtr]::Zero) } }
  'rclick'   { [AnyDoorInput]::SetCursorPos($x, $y) | Out-Null; [AnyDoorInput]::mouse_event(0x08,0,0,0,[UIntPtr]::Zero); [AnyDoorInput]::mouse_event(0x10,0,0,0,[UIntPtr]::Zero) }
  'scroll'   { [AnyDoorInput]::SetCursorPos($x, $y) | Out-Null; [AnyDoorInput]::mouse_event(0x0800,0,0,${delta},[UIntPtr]::Zero) }
  'text'     { [System.Windows.Forms.SendKeys]::SendWait('${safeText}') }
  'key'      { [System.Windows.Forms.SendKeys]::SendWait('${safeText}') }
}
`;
    await runExec('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], 8000);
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

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'init') {
    sessionId = msg.sessionId || '';
    send({ type: 'ready', meta: { platform: process.platform, mode: 'view-only' } });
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
        setTimeout(pumpFrame, 180);
      } catch (err) {
        send({ type: 'stream.data', sessionId, payload: { kind: 'error', msg: err.message } });
      }
    }
    return;
  }
  if (msg.type === 'close') {
    stopLoop();
    process.exit(0);
  }
});

process.on('SIGTERM', () => { stopLoop(); process.exit(0); });
