#!/usr/bin/env node
/**
 * 预拉取运行时安装包到服务端本地缓存（server/data/runtime/）
 *
 * 用法：
 *   npm run fetch-runtime -- --list
 *   npm run fetch-runtime -- --platforms win-x64,darwin-arm64,linux-x64
 *   npm run fetch-runtime -- --all
 *   npm run fetch-runtime -- --platforms win-x64,dotnet48 --source official
 *   npm run fetch-runtime -- --dir /path/to/runtime --platforms linux-x64
 *
 * 特性：
 *  - 幂等：已存在且 SHA256 匹配的文件直接跳过；
 *  - 原子落盘：先写 .part，验完 SHA256 再 rename，不留半截脏包；
 *  - 镜像优先（npmmirror → nodejs.org），也支持 --source official。
 */

import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { DEFAULT_RUNTIME_PACKAGES, RUNTIME_NODE_VERSION, sha256File } from '../src/runtimeDistributor.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DIR = path.resolve(__dirname, '..', 'data', 'runtime');

function printHelp() {
  console.log(`AnyDoor 运行时安装包预拉取工具（Node v${RUNTIME_NODE_VERSION} + 可选 .NET 4.8）

用法：
  node server/scripts/fetch-runtime.mjs [选项]

选项：
  --platforms <a,b>    指定要拉取的平台，逗号分隔（默认：win-x64,darwin-arm64,linux-x64）
                       可选值：${Object.keys(DEFAULT_RUNTIME_PACKAGES).join(', ')}
  --all                拉取全部 Node 平台包（不含 dotnet48，需要时可显式加到 --platforms）
  --with-dotnet        额外拉取 Windows 老机 .NET Framework 4.8 离线包（~115 MB）
  --dir <目录>         目标存放目录（默认：${DEFAULT_DIR}）
  --source <mode>      下载源顺序：mirror（默认，镜像优先）| official（官方优先）
  --force              覆盖已存在文件
  --list               仅查看本地已缓存状态，不下载
  -h, --help           显示本帮助
`);
}

function parseArgs(argv) {
  const opts = {
    platforms: null,
    all: false,
    withDotnet: false,
    dir: DEFAULT_DIR,
    source: 'mirror',
    force: false,
    list: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '--list') opts.list = true;
    else if (a === '--all') opts.all = true;
    else if (a === '--with-dotnet') opts.withDotnet = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--platforms') opts.platforms = String(argv[++i] || '').split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--dir') opts.dir = path.resolve(argv[++i] || DEFAULT_DIR);
    else if (a === '--source') opts.source = String(argv[++i] || 'mirror');
    else throw new Error(`未知参数: ${a}`);
  }
  return opts;
}

function fmtSize(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

async function downloadOne(url, partPath) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) {
    throw new Error(`HTTP ${res.status} ${res.statusText}`);
  }
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(partPath));
}

async function ensurePackage(pkg, dir, { source, force }) {
  const dest = path.join(dir, pkg.filename);
  if (!force && fs.existsSync(dest)) {
    const stat = fs.statSync(dest);
    if (stat.size > 0) {
      if (!pkg.sha256) {
        console.log(`  [SKIP] ${pkg.key} 已存在 (${fmtSize(stat.size)})`);
        return;
      }
      const actual = await sha256File(dest);
      if (actual === pkg.sha256) {
        console.log(`  [SKIP] ${pkg.key} 已存在且 SHA256 校验通过 (${fmtSize(stat.size)})`);
        return;
      }
      console.log(`  [WARN] ${pkg.key} 本地文件 SHA256 不匹配，重新下载…`);
    }
  }

  const urls = source === 'official'
    ? [pkg.officialUrl, pkg.mirrorUrl].filter(Boolean)
    : [pkg.mirrorUrl, pkg.officialUrl].filter(Boolean);

  const partPath = `${dest}.part.${process.pid}`;
  let lastErr = null;
  for (const url of urls) {
    try {
      console.log(`  [DOWN] ${pkg.key} <- ${url}`);
      await downloadOne(url, partPath);
      if (pkg.sha256) {
        const actual = await sha256File(partPath);
        if (actual !== pkg.sha256) {
          fs.rmSync(partPath, { force: true });
          throw new Error(`SHA256 不匹配（期望 ${pkg.sha256.slice(0, 16)}…，实际 ${actual.slice(0, 16)}…）`);
        }
      }
      fs.renameSync(partPath, dest);
      const stat = fs.statSync(dest);
      console.log(`  [OK]   ${pkg.key} -> ${pkg.filename} (${fmtSize(stat.size)})`);
      return;
    } catch (err) {
      fs.rmSync(partPath, { force: true });
      lastErr = err;
      console.warn(`  [FAIL] ${url}: ${err.message}`);
    }
  }
  throw new Error(`下载 ${pkg.key} 失败: ${lastErr?.message || '所有源均不可用'}`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  if (opts.list) {
    console.log(`运行时缓存目录: ${opts.dir}\n`);
    for (const [key, pkg] of Object.entries(DEFAULT_RUNTIME_PACKAGES)) {
      const full = path.join(opts.dir, pkg.filename);
      if (fs.existsSync(full)) {
        const stat = fs.statSync(full);
        const ok = pkg.sha256 ? (await sha256File(full)) === pkg.sha256 : true;
        console.log(`  ${ok ? '[OK]  ' : '[BAD] '} ${key.padEnd(13)} ${pkg.filename.padEnd(36)} ${fmtSize(stat.size)}`);
      } else {
        console.log(`  [MISS] ${key.padEnd(13)} ${pkg.filename}`);
      }
    }
    return;
  }

  let keys;
  if (opts.all) {
    keys = Object.keys(DEFAULT_RUNTIME_PACKAGES).filter((k) => DEFAULT_RUNTIME_PACKAGES[k].kind === 'node');
  } else if (opts.platforms && opts.platforms.length) {
    keys = opts.platforms;
  } else {
    keys = ['win-x64', 'darwin-arm64', 'linux-x64'];
  }
  if (opts.withDotnet && !keys.includes('dotnet48')) keys.push('dotnet48');

  for (const k of keys) {
    if (!DEFAULT_RUNTIME_PACKAGES[k]) {
      throw new Error(`未知平台标识: ${k}（可选: ${Object.keys(DEFAULT_RUNTIME_PACKAGES).join(', ')}）`);
    }
  }

  fs.mkdirSync(opts.dir, { recursive: true });
  console.log(`目标目录: ${opts.dir}`);
  console.log(`准备拉取: ${keys.join(', ')}\n`);

  for (const k of keys) {
    await ensurePackage(DEFAULT_RUNTIME_PACKAGES[k], opts.dir, opts);
  }
  console.log('\n完成！客户端安装时检测到缺环境将优先从服务端下载。');
}

main().catch((err) => {
  console.error(`[ERROR] ${err.message}`);
  process.exit(1);
});
