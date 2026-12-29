import { spawn } from 'node:child_process';
import readline from 'node:readline';

let sessionId = '';
let shellProc = null;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function startShell() {
  if (process.platform === 'win32') {
    shellProc = spawn(
      'powershell.exe',
      [
        '-NoLogo',
        '-NoProfile',
        '-NoExit',
        '-Command',
        '[Console]::InputEncoding=[Text.UTF8Encoding]::new($false); [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $OutputEncoding=[Text.UTF8Encoding]::new($false); Write-Output ("ANYDOOR_TERM_READY " + (Get-Location).Path)',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
    );
  } else {
    const sh = process.env.SHELL || '/bin/sh';
    shellProc = spawn(sh, ['-i'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TERM: 'dumb', LANG: process.env.LANG || 'en_US.UTF-8' },
    });
  }

  shellProc.stdout.on('data', (buf) => {
    send({ type: 'stream.data', sessionId, payload: { kind: 'output', stream: 'stdout', text: buf.toString('utf8') } });
  });
  shellProc.stderr.on('data', (buf) => {
    send({ type: 'stream.data', sessionId, payload: { kind: 'output', stream: 'stderr', text: buf.toString('utf8') } });
  });
  shellProc.on('exit', (code) => {
    send({ type: 'close', sessionId, code: 'OK', reason: `终端进程已退出 (code=${code})` });
    process.exit(0);
  });
}

function cleanup() {
  if (shellProc && !shellProc.killed) {
    try { shellProc.kill('SIGTERM'); } catch {}
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line.replace(/^\uFEFF/, '')); } catch { return; }
  if (msg.type === 'init') {
    sessionId = msg.sessionId || '';
    startShell();
    send({ type: 'ready', meta: { shell: process.platform === 'win32' ? 'powershell' : (process.env.SHELL || 'sh'), platform: process.platform } });
    return;
  }
  if (msg.type === 'stream.data') {
    const p = msg.payload || {};
    if (p.kind === 'input' && typeof p.text === 'string' && shellProc?.stdin?.writable) {
      shellProc.stdin.write(p.text);
    } else if (p.kind === 'interrupt' && shellProc) {
      try {
        if (process.platform === 'win32') {
          shellProc.kill('SIGTERM');
          startShell();
          send({ type: 'stream.data', sessionId, payload: { kind: 'output', stream: 'stderr', text: '\n^C [已重置会话]\n' } });
        } else {
          shellProc.kill('SIGINT');
        }
      } catch {}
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
