import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { SERVER_ROOT } from './config.js';

/**
 * 内部 CA 分发（公开只读的权威来源）
 *
 * 为什么需要这个模块（PRD 12-12-ca-install-ai-handoff）：
 *  - 仓库里的 `server/certs/ca.crt` 是**本地开发/初始化**生成的一份 CA；线上 VPS 部署时
 *    会各生成一份，两套根证书的指纹完全不同（实测 AB:BB:A6… vs C0:94:11:6A…）。
 *    把仓库那份装到用户机器上，浏览器照样报警告——这是「坑 3」。
 *  - 所以要有一个**运行时**入口，把「当前这台服务端实际生效的 CA」交出去：安装脚本与
 *    Web 交接包都从这里取，而不是从仓库快照取。
 *
 * 权威定义：CA 证书就是与 TLS 证书**同目录**的 `ca.crt`（gen-certs.sh / gen-certs.ps1 的
 * 产物布局）。不读配置里的新字段，避免出现「配置说 A、实际签 B」的第二事实源。
 *
 * 安全边界：本模块只读证书**公钥材料**与部署脚本**正文**；不碰 `ca.key`、不列目录、
 * 不返回任何路径清单或配置。
 */

const REPO_ROOT = path.resolve(SERVER_ROOT, '..');

/** 安装脚本种类白名单（同时充当路径穿越闸门：只接受这两个固定值） */
const SCRIPT_KINDS = new Set(['ps1', 'sh']);

const sha256HexOf = (buf) => crypto.createHash('sha256').update(buf).digest('hex').toLowerCase();

/** 与 TLS 证书同目录的 CA 文件路径（部署布局的事实源） */
export function caCertPathOf(config) {
  return path.join(path.dirname(config.tls.certPath), 'ca.crt');
}

/**
 * 读取当前生效的 CA。
 * @returns {{pem: string, sha256: string, subject: string, notAfter: string} | null}
 *          文件缺失、不可读、内容不是证书 → null（调用方回落 404，绝不 500）
 */
export function readCaCert(config) {
  let pem;
  try {
    pem = fs.readFileSync(caCertPathOf(config), 'utf8');
  } catch {
    return null; // ENOENT / EACCES：服务端没生成 CA，或部署不完整
  }
  try {
    const x509 = new crypto.X509Certificate(pem);
    return {
      pem,
      // 小写无冒号 hex：与 deploy/lib.sh 的 cert_fp、agent 的 pinnedCertSha256 同口径，
      // 否则两边大小写/冒号不一致会导致「明明同一个证书却判定不匹配」。
      sha256: sha256HexOf(x509.raw),
      subject: x509.subject,
      notAfter: x509.validTo,
    };
  } catch {
    return null; // PEM 损坏：同样当"没有可分发 CA"处理，让运维看到 404 而不是 500
  }
}

/**
 * 读取部署脚本正文（与服务端同源分发，避免"下载到的脚本和仓库不一致"）。
 * @param {'ps1'|'sh'} kind
 * @returns {string | null}
 */
export function readScript(kind) {
  if (!SCRIPT_KINDS.has(kind)) return null;
  const file = path.join(REPO_ROOT, 'deploy', `install-ca.${kind}`);
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}
