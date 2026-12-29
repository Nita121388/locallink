import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * 运行时安装包分发器（服务器本地缓存优先 → 公网镜像兜底）
 *
 * 设计目标：
 *  - 内网/隔离网服务器可提前把 Node 22 便携压缩包（及可选 .NET 4.8 离线包）存到
 *    `config.storage.runtimeDir`（默认 `server/data/runtime`，已 gitignore）；
 *  - 目标电脑缺运行环境时，安装脚本优先从当前 AnyDoor 服务端拉取（复用安装链接的
 *    一次性 token，不暴露匿名大文件下载，防公网被刷流量），404 时再自动回退到国内镜像与官方源；
 *  - 所有 Node 便携包均固化官方 SHASUMS256.txt 指纹，客户端下完先验哈希再解压，
 *    且解压到安装目录私用（不改全局 PATH、免 sudo/UAC、不撞已有 Node/nvm）。
 */

export const RUNTIME_NODE_VERSION = '22.18.0';

const MIRROR_BASE = `https://registry.npmmirror.com/-/binary/node/v${RUNTIME_NODE_VERSION}`;
const OFFICIAL_BASE = `https://nodejs.org/dist/v${RUNTIME_NODE_VERSION}`;

// 官方 https://nodejs.org/dist/v22.18.0/SHASUMS256.txt 核验值
export const DEFAULT_RUNTIME_PACKAGES = Object.freeze({
  'win-x64': {
    key: 'win-x64',
    kind: 'node',
    filename: `node-v${RUNTIME_NODE_VERSION}-win-x64.zip`,
    sha256: 'c95d8a7e1c99e669cc08c9f1176e068c1f50847c37908fcb8c35b62482366511',
    mirrorUrl: `${MIRROR_BASE}/node-v${RUNTIME_NODE_VERSION}-win-x64.zip`,
    officialUrl: `${OFFICIAL_BASE}/node-v${RUNTIME_NODE_VERSION}-win-x64.zip`,
  },
  'win-arm64': {
    key: 'win-arm64',
    kind: 'node',
    filename: `node-v${RUNTIME_NODE_VERSION}-win-arm64.zip`,
    sha256: '023afb3d25c4c7d10cb6eb8a64865c347b56d4b07e6690606d021130a9192263',
    mirrorUrl: `${MIRROR_BASE}/node-v${RUNTIME_NODE_VERSION}-win-arm64.zip`,
    officialUrl: `${OFFICIAL_BASE}/node-v${RUNTIME_NODE_VERSION}-win-arm64.zip`,
  },
  'darwin-arm64': {
    key: 'darwin-arm64',
    kind: 'node',
    filename: `node-v${RUNTIME_NODE_VERSION}-darwin-arm64.tar.gz`,
    sha256: '2c12913cba67af77ded8a399df3fd91c2e7f8628c7079da40bb9ff33bf00dfc0',
    mirrorUrl: `${MIRROR_BASE}/node-v${RUNTIME_NODE_VERSION}-darwin-arm64.tar.gz`,
    officialUrl: `${OFFICIAL_BASE}/node-v${RUNTIME_NODE_VERSION}-darwin-arm64.tar.gz`,
  },
  'darwin-x64': {
    key: 'darwin-x64',
    kind: 'node',
    filename: `node-v${RUNTIME_NODE_VERSION}-darwin-x64.tar.gz`,
    sha256: '9c8aa1e5ff5780b38cc1134e2263d84e2f4308eb84c02515e3af33936ca02cdc',
    mirrorUrl: `${MIRROR_BASE}/node-v${RUNTIME_NODE_VERSION}-darwin-x64.tar.gz`,
    officialUrl: `${OFFICIAL_BASE}/node-v${RUNTIME_NODE_VERSION}-darwin-x64.tar.gz`,
  },
  'linux-x64': {
    key: 'linux-x64',
    kind: 'node',
    filename: `node-v${RUNTIME_NODE_VERSION}-linux-x64.tar.gz`,
    sha256: 'a2e703725d8683be86bb5da967bf8272f4518bdaf10f21389e2b2c9eaeae8c8a',
    mirrorUrl: `${MIRROR_BASE}/node-v${RUNTIME_NODE_VERSION}-linux-x64.tar.gz`,
    officialUrl: `${OFFICIAL_BASE}/node-v${RUNTIME_NODE_VERSION}-linux-x64.tar.gz`,
  },
  'linux-arm64': {
    key: 'linux-arm64',
    kind: 'node',
    filename: `node-v${RUNTIME_NODE_VERSION}-linux-arm64.tar.gz`,
    sha256: 'd415eeea90a2fdb60c66dd386b258acbfc4d1fa4720a8df5dea7369fbdbcddee',
    mirrorUrl: `${MIRROR_BASE}/node-v${RUNTIME_NODE_VERSION}-linux-arm64.tar.gz`,
    officialUrl: `${OFFICIAL_BASE}/node-v${RUNTIME_NODE_VERSION}-linux-arm64.tar.gz`,
  },
  dotnet48: {
    key: 'dotnet48',
    kind: 'dotnet',
    filename: 'ndp48-x86-x64-allos-enu.exe',
    // 微软离线包由 Authenticode 签名保护；服务端若已缓存也可通过 runtime.overrides 显式锁定 sha256
    sha256: '',
    mirrorUrl: '',
    officialUrl: 'https://go.microsoft.com/fwlink/?linkid=2088631',
  },
});

const SAFE_FILENAME_RE = /^[a-zA-Z0-9._-]{1,120}$/;

/** 合并默认清单与可选的 config.runtime.overrides（供运维升级版本或测试注入轻量包） */
export function getRuntimePackages(config) {
  const overrides = config?.runtime?.overrides && typeof config.runtime.overrides === 'object'
    ? config.runtime.overrides
    : null;
  if (!overrides) return DEFAULT_RUNTIME_PACKAGES;

  const merged = {};
  for (const [key, def] of Object.entries(DEFAULT_RUNTIME_PACKAGES)) {
    const ov = overrides[key];
    if (!ov || typeof ov !== 'object') {
      merged[key] = def;
      continue;
    }
    const filename = typeof ov.filename === 'string' && SAFE_FILENAME_RE.test(ov.filename)
      ? ov.filename
      : def.filename;
    merged[key] = {
      ...def,
      filename,
      sha256: typeof ov.sha256 === 'string' ? ov.sha256.trim().toLowerCase() : def.sha256,
      mirrorUrl: typeof ov.mirrorUrl === 'string' ? ov.mirrorUrl : def.mirrorUrl,
      officialUrl: typeof ov.officialUrl === 'string' ? ov.officialUrl : def.officialUrl,
    };
  }
  return merged;
}

export function runtimeDirOf(config) {
  return config?.storage?.runtimeDir || '';
}

/**
 * 白名单解析服务端已缓存的运行时文件。
 * 文件名不在清单中、或磁盘文件不存在时一律返回 null（绝不拼接任意路径，防路径穿越）。
 */
export function resolveRuntimeFile(config, filename) {
  const name = String(filename || '');
  if (!SAFE_FILENAME_RE.test(name) || name.includes('..')) return null;

  const packages = getRuntimePackages(config);
  const pkg = Object.values(packages).find((p) => p.filename === name);
  if (!pkg) return null;

  const dir = runtimeDirOf(config);
  if (!dir) return null;

  const filePath = path.resolve(dir, pkg.filename);
  const dirPrefix = path.resolve(dir) + path.sep;
  if (!filePath.startsWith(dirPrefix)) return null;

  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size <= 0) return null;

  return { pkg, filePath, size: stat.size };
}

/** 查询当前服务端磁盘上已缓存的运行时包清单 */
export function listCachedRuntimes(config) {
  const packages = getRuntimePackages(config);
  const out = {};
  for (const [key, pkg] of Object.entries(packages)) {
    const found = resolveRuntimeFile(config, pkg.filename);
    out[key] = {
      key,
      kind: pkg.kind,
      filename: pkg.filename,
      sha256: pkg.sha256,
      cached: Boolean(found),
      size: found ? found.size : 0,
    };
  }
  return out;
}

/** 计算文件 SHA256（流式，适合几十 MB 大文件） */
export function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const rs = fs.createReadStream(filePath);
    rs.on('data', (chunk) => hash.update(chunk));
    rs.on('error', reject);
    rs.on('end', () => resolve(hash.digest('hex').toLowerCase()));
  });
}

/**
 * 流式响应运行时安装包下载（供 /setup/:token/runtime/:file 和 /pair/:token/runtime/:file 复用）。
 * 未缓存或文件名不在白名单 → 404 E_NOFILE，安装脚本据此自动回退公网镜像。
 */
export function streamRuntimeFile(req, res, config, filename) {
  const resolved = resolveRuntimeFile(config, filename);
  if (!resolved) {
    return res.status(404).json({
      ok: false,
      code: 'E_NOFILE',
      msg: '服务端未缓存该运行时安装包（客户端将自动回退公网镜像）',
    });
  }

  const { pkg, filePath, size } = resolved;
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Length', String(size));
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Disposition', `attachment; filename="${pkg.filename}"`);
  if (pkg.sha256) {
    res.setHeader('X-Content-SHA256', pkg.sha256);
  }

  if (req.method === 'HEAD') {
    return res.status(200).end();
  }

  const rs = fs.createReadStream(filePath);
  rs.on('error', (err) => {
    if (!res.headersSent) {
      res.status(500).json({ ok: false, code: 'E_INTERNAL', msg: '读取运行时安装包失败' });
    } else {
      res.destroy(err);
    }
  });
  req.on('close', () => {
    if (!res.writableEnded) rs.destroy();
  });
  rs.pipe(res);
}
