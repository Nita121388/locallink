/**
 * 设备侧独立进程插件宿主（Phase 3 & 4：进程隔离 + 崩溃熔断 + 双向流/信令路由）。
 *
 * 核心原则：
 * - 每个 runtime="worker" 插件运行在独立 Node 子进程中，绝不在 Core Agent 进程内执行插件代码；
 * - 宿主与 Worker 之间采用 NDJSON over stdin/stdout 通信，stderr 仅记日志不阻塞主通道；
 * - 若 Worker 崩溃或异常退出，仅关闭该插件会话并上报 E_WORKER_CRASH，Core Agent 100% 保持在线。
 */

import { spawn } from 'node:child_process';
import readline from 'node:readline';

const MAX_CONCURRENT_SESSIONS = 4;
const READY_TIMEOUT_MS = 10000;
const MAX_LINE_BYTES = 1536 * 1024;

function codedError(code, msg) {
  const err = new Error(msg);
  err.code = code;
  return err;
}

export class PluginHost {
  constructor({ sendEvent, log = console }) {
    this.sendEvent = sendEvent; // (type, data) => void
    this.log = log;
    this.sessions = new Map(); // sessionId -> { sessionId, appId, child, closed, ready }
  }

  async openSession({ sessionId, app, params = {} }) {
    if (this.sessions.size >= MAX_CONCURRENT_SESSIONS) {
      throw codedError('E_LIMIT', `本机并发插件会话已达上限（${MAX_CONCURRENT_SESSIONS}）`);
    }
    if (!app || app.runtime !== 'worker') {
      throw codedError('E_BAD_REQ', `插件 ${app?.id || ''} 不是可建立持久会话的 worker 插件`);
    }

    const child = spawn(process.execPath, [app.runPath], {
      cwd: app.dirPath,
      env: {
        ...process.env,
        LL_PLUGIN_ID: app.id,
        LL_PLUGIN_SESSION_ID: sessionId,
        LL_PLUGIN_DIR: app.dirPath,
        PYTHONIOENCODING: 'utf-8',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const rec = {
      sessionId,
      appId: app.id,
      child,
      pid: child.pid,
      closed: false,
      ready: false,
    };
    this.sessions.set(sessionId, rec);

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    child.stderr.on('data', (chunk) => {
      const txt = chunk.toString('utf8').trim();
      if (txt) this.log.warn(`[plugin:${app.id}:${sessionId}] ${txt.slice(0, 400)}`);
    });

    let readyResolve;
    let readyReject;
    const readyPromise = new Promise((resolve, reject) => {
      readyResolve = resolve;
      readyReject = reject;
    });
    const readyTimer = setTimeout(() => {
      if (!rec.ready) {
        this.closeSession(sessionId, 'worker ready timeout');
        readyReject(codedError('E_TIMEOUT', `插件 ${app.id} 启动超时`));
      }
    }, READY_TIMEOUT_MS);

    rl.on('line', (line) => {
      if (!line || rec.closed) return;
      if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
        this.log.warn(`[plugin:${app.id}] 丢弃超长帧 (>1.5MB)`);
        return;
      }
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== 'string') return;
      if (msg.type === 'ready' && !rec.ready) {
        rec.ready = true;
        clearTimeout(readyTimer);
        readyResolve({ sessionId, pid: rec.pid, meta: msg.meta || {} });
        return;
      }
      if (msg.type === 'stream.data') {
        this.sendEvent('plugin.stream.data', { sessionId, payload: msg.payload });
      } else if (msg.type === 'signal') {
        this.sendEvent('plugin.signal', { sessionId, payload: msg.payload });
      } else if (msg.type === 'close') {
        this._finalize(sessionId, msg.code || 'OK', msg.reason || '插件主动结束会话');
      }
    });

    child.on('error', (err) => {
      clearTimeout(readyTimer);
      if (!rec.ready) readyReject(codedError('E_WORKER_CRASH', `插件启动失败: ${err.message}`));
      this._finalize(sessionId, 'E_WORKER_CRASH', `插件进程启动异常: ${err.message}`);
    });

    child.on('exit', (code, signal) => {
      clearTimeout(readyTimer);
      if (!rec.ready) {
        readyReject(codedError('E_WORKER_CRASH', `插件在就绪前退出 (code=${code}, signal=${signal || ''})`));
      }
      if (!rec.closed) {
        const crashed = code !== 0;
        this._finalize(
          sessionId,
          crashed ? 'E_WORKER_CRASH' : 'OK',
          crashed ? `插件进程异常退出 (exit=${code}${signal ? ` signal=${signal}` : ''})，核心服务未受影响` : '插件已正常退出'
        );
      }
    });

    // 发送初始化帧
    this._writeToWorker(rec, {
      type: 'init',
      sessionId,
      appId: app.id,
      params,
      platform: process.platform,
    });

    return readyPromise;
  }

  _writeToWorker(rec, obj) {
    if (!rec || rec.closed || !rec.child?.stdin?.writable) return false;
    try {
      rec.child.stdin.write(JSON.stringify(obj) + '\n');
      return true;
    } catch {
      return false;
    }
  }

  forwardToWorker(sessionId, type, payload) {
    const rec = this.sessions.get(String(sessionId || ''));
    if (!rec || rec.closed) return false;
    return this._writeToWorker(rec, { type, sessionId, payload });
  }

  _finalize(sessionId, code, reason) {
    const rec = this.sessions.get(sessionId);
    if (!rec || rec.closed) return;
    rec.closed = true;
    this.sessions.delete(sessionId);
    try { rec.child.kill('SIGTERM'); } catch {}
    setTimeout(() => {
      try { if (!rec.child.killed) rec.child.kill('SIGKILL'); } catch {}
    }, 1500).unref();
    this.sendEvent('plugin.stream.close', { sessionId, code, reason });
  }

  closeSession(sessionId, reason = 'closed') {
    const rec = this.sessions.get(String(sessionId || ''));
    if (!rec || rec.closed) return false;
    this._writeToWorker(rec, { type: 'close', sessionId, reason });
    rec.closed = true;
    this.sessions.delete(sessionId);
    setTimeout(() => {
      try { rec.child.kill('SIGTERM'); } catch {}
    }, 150).unref();
    return true;
  }

  closeByAppId(appId, reason = 'plugin disabled or uninstalled') {
    for (const rec of [...this.sessions.values()]) {
      if (rec.appId === appId) {
        this._finalize(rec.sessionId, 'E_CLOSED', reason);
      }
    }
  }

  closeAll() {
    for (const id of [...this.sessions.keys()]) {
      this.closeSession(id, 'agent shutdown');
    }
  }
}
