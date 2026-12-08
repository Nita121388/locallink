import fs from 'node:fs';
import path from 'node:path';
import { X509Certificate } from 'node:crypto';
import { SERVER_ROOT } from './config.js';

/**
 * 跨平台「本机一键加入」安装包（lan 模式 / 自助接入）
 *
 * 目标：网页上点「让这台电脑能收发」时，Windows 走 PowerShell，macOS / Linux 走
 * `curl ... | sh` 一行命令——不需要 git、不需要 npm 全局安装、不需要 sudo。
 *
 * 与 pairPackager.js 的区别：
 *  - pairPackager 是 personal 模式（合体：Agent + Skill + 多环境 CLI，走 /pair/ 一次性 token）
 *  - 本文件是 lan 模式（只装 agent-node，走 /setup/<setupToken>，与 Windows .cmd 共用同一套 token 会话）
 *  - 文件清单是「agent-node 全量」，含 identityStore.js（pairPackager 漏了它，config.js 会 import 失败）
 *
 * 依赖策略：agent-node 只依赖 ws（纯 JS，无原生扩展），安装脚本在目标机 `npm install ws`；
 * npm 不可用时给出手工兜底提示，不会静默失败。
 */

const REPO_ROOT = path.resolve(SERVER_ROOT, '..');

/** agent-node 全量源文件（新增 src 文件时必须同步这里，否则装完启动即报 module not found） */
export const AGENT_NODE_FILES = [
  'agent-node/package.json',
  'agent-node/src/index.js',
  'agent-node/src/config.js',
  'agent-node/src/agent.js',
  'agent-node/src/identity.js',
  'agent-node/src/identityStore.js',
  'agent-node/src/pathGuard.js',
  'agent-node/src/power.js',
  'agent-node/src/wol.js',
  'agent-node/src/cache.js',
  'agent-node/src/tls.js',
];

function readRepoFile(relPath) {
  const full = path.join(REPO_ROOT, relPath.replace(/\//g, path.sep));
  if (!fs.existsSync(full)) throw new Error(`安装包缺少文件: ${relPath}（仓库不完整）`);
  return fs.readFileSync(full, 'utf8');
}

function certSha256Of(config) {
  try {
    return new X509Certificate(fs.readFileSync(config.tls.certPath)).fingerprint256.replace(/:/g, '').toLowerCase();
  } catch {
    return '';
  }
}

/**
 * 生成安装清单（JSON）：源文件内容 + 设备凭据。
 * 设备路径相关字段（inbox / logs / cache）不在这里定，由目标机安装脚本按实际安装目录生成。
 */
export function buildAgentNodeBundle({ config, sess }) {
  const files = AGENT_NODE_FILES.map((rel) => ({
    path: rel,
    content: readRepoFile(rel),
    mode: 0o644,
  }));

  return {
    ok: true,
    kind: 'agent-node',
    generatedAt: Date.now(),
    label: sess.label || '',
    baseUrl: config.publicBaseUrl,
    certSha256: certSha256Of(config),
    files,
    // 目标机安装脚本据此生成 agent-node/config.json
    device: {
      deviceId: sess.deviceId,
      deviceToken: sess.deviceToken,
      baseUrl: config.publicBaseUrl,
      certSha256: certSha256Of(config),
      label: sess.label || '',
    },
    npm: { cwd: 'agent-node', packages: ['ws'], registry: 'https://registry.npmmirror.com' },
  };
}

const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/**
 * 生成 macOS / Linux 安装脚本。
 * 用法（网页上一行命令）：curl -fsSL --insecure '<url>' | sh
 * 可选参数：--dir <安装目录>、--no-service（不装开机自启）
 */
export function buildAgentNodeInstallSh({ config, setupToken, sess }) {
  const bundleUrl = `${config.publicBaseUrl}/setup/${setupToken}/bundle.json`;
  const baseUrl = config.publicBaseUrl;
  const u = new URL(baseUrl);
  const host = u.hostname;
  const port = u.port || '443';
  const certSha256 = certSha256Of(config);
  const label = String(sess.label || '').replace(/["`$\\]/g, '');

  return `#!/bin/sh
# AnyDoor 本机组件安装（macOS / Linux）
# 设备: ${label}
# 只依赖: node >= 22 / npm / curl（openssl 可选，用于安装前校验证书指纹）
set -eu

BASE_URL=${shq(baseUrl)}
BUNDLE_URL=${shq(bundleUrl)}
EXPECTED_CERT_SHA256=${shq(certSha256)}
SERVER_HOST=${shq(host)}
SERVER_PORT=${shq(port)}
LABEL=${shq(label)}

INSTALL_ROOT="\${LOCALLINK_HOME:-$HOME/.locallink}"
INSTALL_SERVICE=1

while [ $# -gt 0 ]; do
  case "$1" in
    --dir) INSTALL_ROOT="$2"; shift 2 ;;
    --no-service) INSTALL_SERVICE=0; shift ;;
    -h|--help)
      echo "用法: curl -fsSL '$BASE_URL/setup/.../install.sh' | sh -s -- [--dir <目录>] [--no-service]"
      exit 0 ;;
    *) shift ;;
  esac
done

say() { printf '\\033[1;34m[AnyDoor]\\033[0m %s\\n' "$1"; }
ok()  { printf '\\033[1;32m  ✓\\033[0m %s\\n' "$1"; }
die() { printf '\\033[1;31m  ✗ %s\\033[0m\\n' "$1" >&2; exit 1; }

say "1/5 检查运行环境"
command -v node >/dev/null 2>&1 || die "未找到 node，请先安装 Node.js 22+（https://nodejs.org）"
NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]')
[ "$NODE_MAJOR" -ge 22 ] || die "Node 版本过低（当前 $(node -v)），请升级到 22+"
ok "Node $(node -v)"

if [ -n "$EXPECTED_CERT_SHA256" ] && command -v openssl >/dev/null 2>&1; then
  say "2/5 校验证书指纹（防中间人）"
  ACTUAL=$(echo | openssl s_client -connect "$SERVER_HOST:$SERVER_PORT" -servername "$SERVER_HOST" 2>/dev/null \\
    | openssl x509 -fingerprint -sha256 -noout 2>/dev/null | sed 's/^.*=//' | tr -d ':' | tr 'A-F' 'a-f')
  if [ -n "$ACTUAL" ] && [ "$ACTUAL" != "$EXPECTED_CERT_SHA256" ]; then
    die "服务端证书指纹不匹配（期望 \${EXPECTED_CERT_SHA256%????????????????*}, 实际 \${ACTUAL%????????????????*}）"
  fi
  ok "指纹匹配"
else
  say "2/5 跳过指纹预检（未安装 openssl；Node 侧仍会固定校验）"
fi

say "3/5 下载并释放文件到 $INSTALL_ROOT"
mkdir -p "$INSTALL_ROOT/logs" "$INSTALL_ROOT/setup"
BUNDLE_FILE="$INSTALL_ROOT/setup/bundle.json"
curl -fsSL --insecure "$BUNDLE_URL" -o "$BUNDLE_FILE" || die "下载安装包失败（检查两台机器是否同网段、端口是否放行）"
INSTALL_ROOT="$INSTALL_ROOT" BUNDLE_FILE="$BUNDLE_FILE" node --input-type=module -e '
import fs from "node:fs";
import path from "node:path";
const bundle = JSON.parse(fs.readFileSync(process.env.BUNDLE_FILE, "utf8"));
const root = path.resolve(process.env.INSTALL_ROOT);
for (const f of bundle.files) {
  const dest = path.join(root, f.path);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, f.content, { mode: f.mode || 0o644 });
}
const inbox = path.join(root, "inbox");
const cfg = {
  ...bundle.device,
  lanGroup: "lan",
  powerMode: "battery-friendly",
  presence: "receive-only",
  connectPolicy: "always",
  identityPort: 0,
  inboxDir: inbox,
  allowedRoots: [inbox],
  logsDir: path.join(root, "logs"),
  cacheDir: path.join(root, "cache"),
  offlineCache: true,
};
fs.mkdirSync(inbox, { recursive: true });
fs.mkdirSync(path.join(root, "cache"), { recursive: true });
fs.writeFileSync(path.join(root, "agent-node", "config.json"), JSON.stringify(cfg, null, 2), { mode: 0o600 });
try { fs.chmodSync(path.join(root, "agent-node", "config.json"), 0o600); } catch {}
process.stdout.write("  written " + bundle.files.length + " files\\n");
'
ok "文件就位"

say "4/5 安装依赖（ws）"
if command -v npm >/dev/null 2>&1; then
  (cd "$INSTALL_ROOT/agent-node" && npm install --omit=dev --no-audit --no-fund \\
      --registry="\${NPM_REGISTRY:-https://registry.npmmirror.com}" >/dev/null 2>&1) \\
    || die "npm install 失败，请手工执行: cd $INSTALL_ROOT/agent-node && npm install ws"
  ok "依赖安装完成"
else
  die "未找到 npm（随 Node.js 一起安装）"
fi

say "5/5 启动 Agent"
NODE_BIN=$(command -v node)
UNAME=$(uname -s)

if [ "$INSTALL_SERVICE" = "1" ]; then
  if [ "$UNAME" = "Darwin" ]; then
    PLIST="$HOME/Library/LaunchAgents/com.anydoor.agent.plist"
    mkdir -p "$HOME/Library/LaunchAgents"
    cat > "$PLIST" <<PLISTEOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.anydoor.agent</string>
  <key>ProgramArguments</key><array>
    <string>$NODE_BIN</string>
    <string>$INSTALL_ROOT/agent-node/src/index.js</string>
    <string>--config</string>
    <string>$INSTALL_ROOT/agent-node/config.json</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$INSTALL_ROOT/logs/agent.out.log</string>
  <key>StandardErrorPath</key><string>$INSTALL_ROOT/logs/agent.err.log</string>
</dict></plist>
PLISTEOF
    launchctl unload "$PLIST" >/dev/null 2>&1 || true
    launchctl load -w "$PLIST" || die "launchd 加载失败"
    ok "已注册开机自启：com.anydoor.agent"
  elif [ "$UNAME" = "Linux" ]; then
    UNIT_DIR="$HOME/.config/systemd/user"
    mkdir -p "$UNIT_DIR"
    cat > "$UNIT_DIR/anydoor-agent.service" <<UNITEOF
[Unit]
Description=AnyDoor LocalLink Agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=$NODE_BIN $INSTALL_ROOT/agent-node/src/index.js --config $INSTALL_ROOT/agent-node/config.json
Restart=always
RestartSec=5
Nice=10

[Install]
WantedBy=default.target
UNITEOF
    systemctl --user daemon-reload || true
    systemctl --user enable --now anydoor-agent.service || die "systemd --user 启动失败"
    loginctl enable-linger "$USER" >/dev/null 2>&1 || true
    ok "已注册开机自启：anydoor-agent"
  else
    ok "未知系统，跳过自启"
    say "手动启动：node $INSTALL_ROOT/agent-node/src/index.js --config $INSTALL_ROOT/agent-node/config.json"
  fi
else
  ok "已跳过开机自启（--no-service）"
  say "手动启动：node $INSTALL_ROOT/agent-node/src/index.js --config $INSTALL_ROOT/agent-node/config.json"
fi

echo ""
printf '\\033[1;32m  ✓ 安装完成\\033[0m\\n'
echo "    设备名 : $LABEL"
echo "    回网页刷新即可看到这台电脑上线"
echo "    日志   : $INSTALL_ROOT/logs/"
echo "    卸载   : rm -rf $INSTALL_ROOT 并删除 launchd/systemd 项"
`;
}
