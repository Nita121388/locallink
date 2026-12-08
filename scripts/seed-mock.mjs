#!/usr/bin/env node
/**
 * LocalLink Mock 演示数据播种（零依赖，配合 scripts/run-mock.mjs 使用）
 *
 * 目的：run-mock 起来后只有「1 台设备 + 0 条记录」，看不出产品功能。
 *      本脚本通过真实 API 灌入一批**真实链路产生**的演示数据：
 *      - 双向文本（我方发出 / 被控端 inbox 主动上报）
 *      - 双向文件（上传到设备、设备发来图片，图片可直接预览）
 *      - exec 命令记录（成功 / 失败 / 超时三种状态）
 *      - 收件箱子目录与多类型文件（供「文件列表」表格视图）
 *
 * 用法：
 *   node scripts/seed-mock.mjs                 # 对已运行的 mock（默认 8100）播种
 *   node scripts/seed-mock.mjs --port 8200
 *   node scripts/seed-mock.mjs --reset         # 先清空消息与收件箱再播种
 *
 * 数据全部落在 tmp/mock/ 与 mock 服务端的 data/ 里，不污染仓库。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const MOCK_DIR = path.join(ROOT, 'tmp', 'mock');
const CONFIG_PATH = path.join(MOCK_DIR, 'config.json');

const argv = process.argv.slice(2);
const flagValue = (f, d) => {
  const i = argv.indexOf(f);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};
const PORT = Number(flagValue('--port', process.env.LOCALLINK_PORT || 8100));
const RESET = argv.includes('--reset');
const BASE = `https://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (m) => console.log(`[seed] ${m}`);
const warn = (m) => console.warn(`[seed] ${m}`);

// ---------------------------------------------------------------- 极简 PNG 生成（无第三方依赖）

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
const crc32 = (buf) => {
  let c = -1;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
};
/** 生成一张渐变 PNG（用于演示图片气泡与预览，无需外部素材） */
function makePng(w = 320, h = 200) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: truecolor
  const raw = Buffer.alloc((w * 3 + 1) * h);
  let p = 0;
  for (let y = 0; y < h; y++) {
    raw[p++] = 0; // filter: none
    for (let x = 0; x < w; x++) {
      raw[p++] = Math.round(37 + (x / w) * 120); // R
      raw[p++] = Math.round((y / h) * 140 + 60); // G
      raw[p++] = Math.round(220 - (x / w) * 90); // B
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------- HTTP 小工具

function request(method, urlPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      { hostname: '127.0.0.1', port: PORT, path: urlPath, method, rejectUnauthorized: false, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, json, text });
        });
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

const jsonReq = (method, urlPath, payload, token) =>
  request(method, urlPath, {
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(JSON.stringify(payload)),
    },
    body: JSON.stringify(payload),
  });

/** 上传文件（raw body，服务端流式落盘） */
const uploadFile = (deviceId, filename, buf, destPath, token) =>
  request('POST', `/api/devices/${deviceId}/upload`, {
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/octet-stream',
      'Content-Length': buf.length,
      'x-filename': encodeURIComponent(filename),
      'x-dest-path': encodeURIComponent(destPath || filename),
      'x-conflict': 'rename',
    },
    body: buf,
  });

/**
 * 拿「设备自己的会话」：安全红线是 available 只能该设备本机开启，
 * 所以先问本机 Agent 的 identity 端口要 webLoginKey，再走 device-login 换 Cookie。
 */
async function getDeviceSession() {
  const ports = [8137, 8138, 8139, 8140, 8141];
  for (const port of ports) {
    // 本机 Agent 的 identity 端口是 **HTTP**（仅回环），不是 HTTPS
    const ident = await new Promise((resolve) => {
      const req = http.request(
        { hostname: '127.0.0.1', port, path: '/identity', method: 'GET', timeout: 1500 },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            try {
              resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
            } catch {
              resolve(null);
            }
          });
        }
      );
      req.on('error', () => resolve(null));
      req.on('timeout', () => {
        req.destroy();
        resolve(null);
      });
      req.end();
    });
    if (!ident?.deviceId || !ident?.webLoginKey) continue;
    const res = await new Promise((resolve) => {
      const payload = JSON.stringify({ deviceId: ident.deviceId, key: ident.webLoginKey });
      const req = https.request(
        {
          hostname: '127.0.0.1',
          port: PORT,
          path: '/api/auth/device-login',
          method: 'POST',
          rejectUnauthorized: false,
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
        },
        (r) => {
          const chunks = [];
          r.on('data', (c) => chunks.push(c));
          r.on('end', () => resolve({ status: r.statusCode, cookie: (r.headers['set-cookie'] || [])[0] || '', body: Buffer.concat(chunks).toString('utf8') }));
        }
      );
      req.on('error', () => resolve({ status: 0, cookie: '' }));
      req.write(payload);
      req.end();
    });
    if (res.status === 200 && res.cookie) {
      const cookie = res.cookie.split(';')[0];
      // 确认这台设备就是本 mock 服务端登记的设备
      const me = await request('GET', '/api/auth/me', { headers: { Cookie: cookie } });
      if (me.json?.deviceId) return { cookie, deviceId: me.json.deviceId, port };
    }
  }
  return null;
}

// ---------------------------------------------------------------- 主流程

async function main() {
  if (!fs.existsSync(CONFIG_PATH)) {
    warn(`找不到 mock 配置：${CONFIG_PATH}`);
    warn('先启动 mock：node scripts/run-mock.mjs --no-open');
    process.exit(1);
  }
  const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  const token = cfg.__demoApiToken;
  if (!token) {
    warn('配置里没有 __demoApiToken，无法调用管理 API');
    process.exit(1);
  }

  const health = await request('GET', '/api/health').catch(() => null);
  if (!health || health.status !== 200) {
    warn(`mock 服务端未就绪（${BASE}/api/health）`);
    process.exit(1);
  }

  // 目标设备：config.devices 里登记过的全部设备；在线优先
  const devRes = await request('GET', '/api/devices', { headers: { Authorization: `Bearer ${token}` } });
  const devices = (devRes.json?.devices || []).filter((d) => d.online);
  if (!devices.length) {
    warn('没有在线设备，先确认 mock 的 Agent 已上线');
    process.exit(1);
  }
  const main1 = devices[0];
  const main2 = devices[1] || devices[0];
  log(`在线设备 ${devices.length} 台：${devices.map((d) => d.name || d.label).join(' / ')}`);

  // 幂等：已有足够演示数据就跳过（除非 --force），避免重复启动把收件箱/记录灌成 (1)(2) 副本
  if (!RESET && !argv.includes('--force')) {
    const existing = await request('GET', `/api/devices/${main1.deviceId}/messages?limit=200`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const n = (existing.json?.messages || []).length;
    if (n >= 10) {
      log(`已有 ${n} 条演示记录，跳过播种（要重建请加 --force 或 --reset）`);
      return;
    }
  }

  if (RESET) {
    for (const d of devices) {
      await request('DELETE', `/api/devices/${d.deviceId}/messages`, { headers: { Authorization: `Bearer ${token}` } }).catch(
        () => null
      );
    }
    log('已请求清空历史消息');
  }

  // ① 拿本机设备会话，切「允许远程」（安全红线：available 只能该设备本机开启）
  const self = await getDeviceSession();
  if (self) {
    const r = await request('POST', `/api/devices/${self.deviceId}/presence`, {
      headers: { Cookie: self.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'available', ttlMinutes: 0 }),
    });
    if (r.status === 200) log(`已通过本机会话把 ${self.deviceId.slice(0, 8)} 切到「允许远程」（identity:${self.port}）`);
    else warn(`切换允许远程失败：${r.status} ${r.text.slice(0, 120)}`);
  } else {
    warn('未取到本机设备会话（identity 端口无响应），exec 命令将因「仅收件」被拒');
  }
  await sleep(600);

  // ② 为**每台在线设备**铺满全套数据（否则点到别的设备全是空的）
  //    inbox 目录映射：本机=tmp/mock/agent/inbox，模拟设备=tmp/mock/dev-<i>/inbox
  const extras = Array.isArray(cfg.__demoExtras) ? cfg.__demoExtras : [];
  const inboxOf = (deviceId) => {
    const idx = extras.findIndex((e) => e.deviceId === deviceId);
    return idx >= 0 ? path.join(MOCK_DIR, `dev-${idx}`, 'inbox') : path.join(MOCK_DIR, 'agent', 'inbox');
  };
  const png = makePng(320, 200);
  const seedFiles = (label) => [
    ['产品截图.png', png],
    ['部署说明.md', Buffer.from('# ' + label + ' 部署说明\n\n1. 安装 Agent\n2. 打开网页工作台\n3. 切到「允许远程」\n', 'utf8')],
    ['agent-config.json', Buffer.from(JSON.stringify({ heartbeatSec: 15, maxConcurrentTransfers: 3 }, null, 2), 'utf8')],
    ['日志/运行日志-2026-12-07.log', Buffer.from(Array.from({ length: 40 }, (_, k) => '[12-07 10:' + String(k).padStart(2, '0') + '] heartbeat ok').join('\n'), 'utf8')],
    ['2026-12/日志/巡检报告.csv', Buffer.from('时间,项目,结果\n2026-12-07 09:00,磁盘,通过\n2026-12-07 12:00,网络,通过\n', 'utf8')],
  ];

  // 先落文件（inbox.inbound 靠 agent 的目录监听上报，需要一点时间）
  for (const d of devices) {
    const dir = inboxOf(d.deviceId);
    const label = d.name || d.label || d.deviceId;
    fs.mkdirSync(path.join(dir, '2026-12', '日志'), { recursive: true });
    for (const [rel, buf] of seedFiles(label)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, buf);
    }
  }
  log(`已为 ${devices.length} 台设备各投放 5 个收件箱文件（含子目录）`);
  await sleep(3000); // 等 agent 的 inbox 监听上报

  // 每台设备：文本 → 上传 → 命令 → 下载
  for (let n = 0; n < devices.length; n++) {
    const d = devices[n];
    const dir = inboxOf(d.deviceId);
    const canExec = (d.presence || '') === 'available';

    // ① 文本（两条，第一条本机、第二条第二台说法略不同）
    const texts = n === 0
      ? ['帮我确认一下这台机器的运行环境。', '顺手把昨天的日志打包发我。']
      : ['这台也检查一下在线状态。', '有问题随时在这里说。'];
    for (const t of texts) {
      await jsonReq('POST', `/api/devices/${d.deviceId}/text`, { text: t, target: 'inbox' }, token);
    }

    // ② 我方 → 设备：文件（图片走图片气泡，可直接预览）
    const uploads = [
      [`${n === 0 ? '测试数据' : '配置备份'}.xlsx`, Buffer.from('id,value\n1,42\n2,43\n', 'utf8')],
      [`${n === 0 ? '样例' : '现场'}图片.png`, makePng(240, 160)],
      [`${n === 0 ? '安装包说明' : '交接说明'}.txt`, Buffer.from('给 ' + (d.name || d.label) + ' 的说明\n', 'utf8')],
    ];
    for (const [name, buf] of uploads) {
      const r = await uploadFile(d.deviceId, name, buf, name, token);
      if (r.status >= 400) warn(`上传 ${name} 到 ${d.name || d.label} 失败：${r.status} ${r.text.slice(0, 100)}`);
      await sleep(250); // 给设备留出拉取时间，避免撞上单设备并发上传上限
    }

    // ③ exec：只有「允许远程」的设备才能跑（否则 403 E_UNAVAILABLE，属预期）
    if (canExec) {
      const execs = n === 0
        ? [
            { shell: 'cmd', script: 'whoami' },
            { shell: 'cmd', script: 'hostname' },
            { shell: 'cmd', script: 'systeminfo | findstr /B /C:"OS 名称" /C:"OS Name" /C:"系统类型" /C:"System Type"' },
            { shell: 'cmd', script: 'dir C:\不存在的路径' }, // 预期失败
            { shell: 'powershell', script: 'Get-Process | Sort-Object CPU -Descending | Select-Object -First 5 Name,CPU' },
          ]
        : [
            { shell: 'cmd', script: 'whoami' },
            { shell: 'cmd', script: 'hostname' },
            { shell: 'cmd', script: 'ipconfig | findstr IPv4' },
          ];
      for (const e of execs) {
        const r = await jsonReq('POST', `/api/devices/${d.deviceId}/exec`, { ...e, timeoutMs: 20000 }, token);
        if (r.status >= 400) warn(`exec 失败(${d.name || d.label} / ${e.script})：${r.status} ${r.text.slice(0, 100)}`);
      }
    }

    // ④ 下载（设备 → 我方）：待下载 ×2 + 失败 ×1，让传输记录双向齐全
    const downloads = [
      path.join(dir, '产品截图.png'),
      path.join(dir, '部署说明.md'),
      path.join(dir, '不存在的文件.txt'), // 预期失败
    ];
    for (const srcPath of downloads) {
      const r = await jsonReq('POST', `/api/devices/${d.deviceId}/download`, { srcPath }, token);
      if (r.status >= 400) warn(`下载请求失败(${path.basename(srcPath)})：${r.status} ${r.text.slice(0, 100)}`);
      await sleep(120); // 避免并发上限
    }
  }
  log(`已为 ${devices.length} 台设备各发送 文本 2 / 文件 3 / 下载 3${devices.some((d) => (d.presence || '') === 'available') ? ' / 命令（允许远程的设备）' : ''}`);

  await sleep(1500);
  for (const d of devices) {
    const msgs = await request('GET', `/api/devices/${d.deviceId}/messages?limit=200`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const list = msgs.json?.messages || [];
    log(
      `${(d.name || d.label).padEnd(10)} ${String(list.length).padStart(3)} 条（文本 ${list.filter((m) => m.kind === 'text').length} / 文件 ${list.filter((m) => m.kind === 'file').length} / 命令 ${list.filter((m) => m.kind === 'exec').length}）`
    );
  }
  log(`打开 ${BASE} 查看`);
}

main().catch((err) => {
  console.error('[seed] ✗', err.message);
  process.exit(1);
});
