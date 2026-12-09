import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * 电源策略（设计 09 §4.2 模式 A）
 *  - battery-friendly（默认）：仅传输/执行期间临时防休眠（macOS: caffeinate -i -t；Linux: systemd-inhibit 不可靠则跳过）
 *  - always-on：macOS 插电时 caffeinate -s 常驻；切电池自动释放
 * Agent 自身零唤醒：无任务时 0 轮询、0 高频定时器。
 */
export class PowerManager {
  constructor({ mode = 'battery-friendly', logsDir, log = () => {} }) {
    this.mode = mode;
    this.logsDir = logsDir;
    this.log = log;
    this.transientCount = 0;
    this.transientProc = null;
    this.alwaysOnProc = null;
    this.alwaysOnActive = false;
    this.pollTimer = null;
  }

  isMac() {
    return process.platform === 'darwin';
  }

  _spawnCaffeinate(args) {
    try {
      const proc = spawn('caffeinate', args, { stdio: 'ignore', detached: false });
      proc.once('error', () => {});
      return proc;
    } catch {
      return null;
    }
  }

  /** 仅传输/执行期临时防休眠（不阻止息屏） */
  acquire() {
    this.transientCount += 1;
    if (this.transientCount === 1 && this.isMac() && !this.transientProc) {
      // -i 阻止系统空闲睡眠（不阻屏幕熄灭，-t 60s 自动兜底过期）
      this.transientProc = this._spawnCaffeinate(['-i', '-t', '60']);
    }
  }

  release() {
    this.transientCount = Math.max(0, this.transientCount - 1);
    if (this.transientCount === 0 && this.transientProc) {
      try { this.transientProc.kill(); } catch {}
      this.transientProc = null;
    }
  }

  /**
   * always-on 策略：macOS 插电时启用 caffeinate -s（防系统睡眠，允许屏幕熄灭）；
   * 切电池自动释放。Linux/Windows 由电源计划管理，本类不越权。
   */
  async start() {
    if (this.mode !== 'always-on') return;
    this.pollTimer = setInterval(() => this._refresh(), 30_000);
    if (this.pollTimer.unref) this.pollTimer.unref();
    await this._refresh();
  }

  async _refresh() {
    if (!this.isMac()) return;
    const onA = await this._onAcPower();
    if (onA && !this.alwaysOnActive) {
      this.alwaysOnProc = this._spawnCaffeinate(['-s']);
      this.alwaysOnActive = true;
      this.log('power: 插电态已启用 caffeinate -s（息屏常驻模式）');
    } else if (!onA && this.alwaysOnActive) {
      try { this.alwaysOnProc?.kill(); } catch {}
      this.alwaysOnProc = null;
      this.alwaysOnActive = false;
      this.log('power: 已切电池，释放 caffeinate，恢复系统正常休眠');
    }
  }

  _onAcPower() {
    if (!this.isMac()) return Promise.resolve(false);
    return new Promise((resolve) => {
      execFile('pmset', ['-g', 'ps'], (err, stdout) => {
        if (err) return resolve(true);
        resolve(!/Battery Power/i.test(String(stdout || '')));
      });
    });
  }

  stop() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    try { this.transientProc?.kill(); } catch {}
    try { this.alwaysOnProc?.kill(); } catch {}
    this.transientProc = null;
    this.alwaysOnProc = null;
    this.alwaysOnActive = false;
  }
}

/** 简单日志器（logsDir/agent.log，带时间戳） */
export function createLogger(logsDir) {
  fs.mkdirSync(logsDir, { recursive: true });
  const file = path.join(logsDir, 'agent.log');
  const write = (level, msg) => {
    const line = `[${new Date().toISOString()}] [${level}] ${msg}\n`;
    try {
      fs.appendFileSync(file, line, 'utf8');
    } catch {
      // 只读目录时忽略
    }
    // 2026-12-10 审计修复：父进程管道关闭后（如启动器崩溃/SSH 会话断开）写 stderr 会抛 EPIPE，
    // 若不吞掉会在 uncaughtException 处理器里再次触发，形成 100% CPU 死循环（实测复现）。
    try {
      process.stderr.write(line);
    } catch {
      // EPIPE：无控制台可写（服务态常见），日志仍已落文件
    }
  };
  return {
    info: (m) => write('INFO', m),
    warn: (m) => write('WARN', m),
    error: (m) => write('ERROR', m),
  };
}
