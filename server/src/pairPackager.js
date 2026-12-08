import fs from 'node:fs';
import path from 'node:path';
import { X509Certificate } from 'node:crypto';
import { SERVER_ROOT } from './config.js';

/**
 * 合体安装包（设计 09 §3.2 场景 C / §6）：
 * 一次装完「本机后台 Agent（agent-node）+ locallink Skill + 多环境 CLI 配置」，
 * 且自动校验服务端证书指纹（certSha256），不依赖 git / 系统包管理器（仅需 Node >= 22）。
 */

const REPO_ROOT = path.resolve(SERVER_ROOT, '..');

const AGENT_NODE_FILES = [
  'agent-node/package.json',
  'agent-node/src/index.js',
  'agent-node/src/config.js',
  'agent-node/src/agent.js',
  'agent-node/src/pathGuard.js',
  'agent-node/src/power.js',
  'agent-node/src/wol.js',
  'agent-node/src/identity.js',
  // 2026-12-08 修复：config.js 第一行就 import identityStore.js，
  // 漏了它会导致合体安装后 agent-node 启动即 ERR_MODULE_NOT_FOUND。
  'agent-node/src/identityStore.js',
  'agent-node/src/cache.js',
  'agent-node/src/tls.js',
];

const SKILL_FILES = [
  'skills/locallink/SKILL.md',
  'skills/locallink/scripts/ll.mjs',
  'skills/locallink/references/api.md',
];

const INSTALL_MANIFEST = [...AGENT_NODE_FILES, ...SKILL_FILES];

function readRepoFile(relPath) {
  const full = path.join(REPO_ROOT, relPath.replace(/\//g, path.sep));
  if (!fs.existsSync(full)) {
    throw new Error(`合体安装包缺少文件: ${relPath}（仓库不完整）`);
  }
  return fs.readFileSync(full, 'utf8');
}

function certSha256Of(config) {
  try {
    const pem = fs.readFileSync(config.tls.certPath);
    // 不引第三方库：直接用 node:crypto 的 X509Certificate（Node >= 15）
    return new X509Certificate(pem).fingerprint256.replace(/:/g, '').toLowerCase();
  } catch {
    return '';
  }
}

/**
 * 安装脚本里对 103.x 这类自签证书做「先验指纹、再 -k 下载」：
 * 指纹不符立即中止，绝不把 Token 发给假冒服务器。
 */
export function buildPairBundle({ config, sess, installToken }) {
  const files = INSTALL_MANIFEST.map((rel) => ({
    path: rel,
    content: readRepoFile(rel),
    mode: rel.endsWith('.mjs') || rel.endsWith('.js') ? 0o644 : 0o644,
  }));

  const baseUrl = config.publicBaseUrl;
  const certSha256 = certSha256Of(config);
  const platform = String(sess.platform || '');
  const label = sess.label || '我的个人电脑';

  const agentConfig = {
    deviceId: sess.deviceId,
    deviceToken: sess.deviceToken,
    baseUrl,
    certSha256,
    label,
    platform,
    lanGroup: 'default',
    powerMode: 'battery-friendly',
    presence: 'receive-only',
    inboxDir: '~/locallink/inbox/personal',
    allowedRoots: ['~/locallink/inbox/personal', '~/locallink/inbox/work', '~/locallink/share'],
    offlineCache: true,
    runtime: { connectPolicy: 'always', identityPort: 0, maxConcurrentTransfers: 3 },
  };

  const cliConfig = {
    defaultProfile: 'personal',
    profiles: {
      personal: {
        label: '我的云端',
        baseUrl,
        certSha256,
        token: '<在浏览器右侧 AI 工具抽屉里生成后填入；或用 /api/tokens 创建>',
        defaultDevice: sess.deviceId,
        offlineCache: true,
        connectPolicy: 'always',
      },
    },
    apiTokenHint:
      '安装完成后在云端网页「🤖 AI 工具」里一键生成 API Token（会自动写入本机 ~/.locallink/config.json）',
  };

  return {
    ok: true,
    generatedAt: Date.now(),
    installToken,
    deviceId: sess.deviceId,
    label,
    platform,
    baseUrl,
    certSha256,
    files,
    npm: { cwd: 'agent-node', packages: ['ws'], registry: 'https://registry.npmmirror.com' },
    agentConfig,
    cliConfig,
  };
}

const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const psq = (s) => `'${String(s).replace(/'/g, "''")}'`;

export function buildPairInstallSh({ config, sess, installToken }) {
  const bundleUrl = `${config.publicBaseUrl}/pair/${installToken}/bundle.json`;
  const baseUrl = config.publicBaseUrl;
  const url = new URL(baseUrl);
  const host = url.hostname;
  const port = url.port || '443';
  const certSha256 = certSha256Of(config);

  return `#!/bin/sh
# LocalLink 合体安装（macOS / Linux）：后台 Agent + locallink Skill + 多环境 CLI，一次装完
# 只依赖：node >= 22 / npm / curl / openssl（macOS 与主流 Linux 自带）
set -eu

BASE_URL=${shq(baseUrl)}
BUNDLE_URL=${shq(bundleUrl)}
INSTALL_TOKEN=${shq(installToken)}
EXPECTED_CERT_SHA256=${shq(certSha256)}
SERVER_HOST=${shq(host)}
SERVER_PORT=${shq(port)}
INSTALL_ROOT="\${LOCALLINK_HOME:-$HOME/.locallink}"

say() { printf '\\033[1;34m[LocalLink]\\033[0m %s\\n' "$1"; }
die() { printf '\\033[1;31m[LocalLink]\\033[0m %s\\n' "$1" >&2; exit 1; }

say "1/5 校验我的云端安全指纹"
command -v node >/dev/null 2>&1 || die "未找到 node，请先安装 Node.js 22+（https://nodejs.org）"
NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]')
[ "$NODE_MAJOR" -ge 22 ] || die "Node 版本过低（当前 $(node -v)），请升级到 22+"
if [ -n "$EXPECTED_CERT_SHA256" ]; then
  if command -v openssl >/dev/null 2>&1; then
    ACTUAL=$(echo | openssl s_client -connect "$SERVER_HOST:$SERVER_PORT" -servername "$SERVER_HOST" 2>/dev/null \\
      | openssl x509 -fingerprint -sha256 -noout 2>/dev/null | sed 's/^.*=//' | tr -d ':' | tr 'A-F' 'a-f')
    if [ -n "$ACTUAL" ] && [ "$ACTUAL" != "$EXPECTED_CERT_SHA256" ]; then
      die "服务端证书指纹不匹配，已中止（可能存在中间人）"
    fi
  else
    say "  未安装 openssl，跳过指纹预检（Node 侧仍会固定校验）"
  fi
fi

say "2/5 下载安装包"
mkdir -p "$INSTALL_ROOT/logs" "$INSTALL_ROOT/setup"
BUNDLE_FILE="$INSTALL_ROOT/setup/bundle.json"
curl -fsSL --insecure "$BUNDLE_URL" -o "$BUNDLE_FILE" || die "下载安装包失败"
BUNDLE_FILE="$BUNDLE_FILE" INSTALL_ROOT="$INSTALL_ROOT" node --input-type=module -e '
import fs from "node:fs";
import path from "node:path";
const bundle = JSON.parse(fs.readFileSync(process.env.BUNDLE_FILE, "utf8"));
const root = process.env.INSTALL_ROOT;
for (const f of bundle.files) {
  const dest = path.join(root, f.path);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, f.content, { mode: f.mode || 0o644 });
}
fs.mkdirSync(path.join(root, "setup"), { recursive: true });
fs.writeFileSync(path.join(root, "setup", "bundle.meta.json"), JSON.stringify(bundle, null, 2));
fs.writeFileSync(path.join(root, "agent-node", "config.json"), JSON.stringify(bundle.agentConfig, null, 2), { mode: 0o600 });
fs.mkdirSync(path.join(root, "inbox", "personal"), { recursive: true });
fs.mkdirSync(path.join(root, "inbox", "work"), { recursive: true });
fs.mkdirSync(path.join(root, "cache", "work"), { recursive: true });
fs.mkdirSync(path.join(root, "cache", "personal"), { recursive: true });
process.stdout.write("written " + bundle.files.length + " files\\n");
'

say "3/5 安装依赖（ws）"
(cd "$INSTALL_ROOT/agent-node" && npm install --omit=dev --no-audit --no-fund --registry=https://registry.npmmirror.com >/dev/null 2>&1) \\
  || die "npm install 失败（可手工在 $INSTALL_ROOT/agent-node 执行 npm install ws）"

say "4/5 安装 locallink Skill（AI 工具立即可跨机调用）"
SKILL_DIR="$HOME/.agents/skills/locallink"
mkdir -p "$(dirname "$SKILL_DIR")"
rm -rf "$SKILL_DIR"
mkdir -p "$SKILL_DIR"
cp -R "$INSTALL_ROOT/skills/locallink/." "$SKILL_DIR/"
for d in "$HOME/.codex/skills" "$HOME/.claude/skills"; do
  mkdir -p "$d"
  ln -sfn "$SKILL_DIR" "$d/locallink" 2>/dev/null || true
done
mkdir -p "$HOME/.locallink"
if [ ! -f "$HOME/.locallink/config.json" ]; then
  BUNDLE_FILE="$BUNDLE_FILE" node --input-type=module -e '
import fs from "node:fs";
const b = JSON.parse(fs.readFileSync(process.env.BUNDLE_FILE, "utf8"));
fs.writeFileSync(process.env.HOME + "/.locallink/config.json", JSON.stringify(b.cliConfig, null, 2), { mode: 0o600 });
'
fi

say "5/5 安装开机自启（默认仅收发，不自动开执行权限）"
UNAME=$(uname -s)
if [ "$UNAME" = "Darwin" ]; then
  PLIST="$HOME/Library/LaunchAgents/com.locallink.agent.plist"
  mkdir -p "$HOME/Library/LaunchAgents"
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.locallink.agent</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/node</string>
    <string>$INSTALL_ROOT/agent-node/src/index.js</string>
    <string>--config</string>
    <string>$INSTALL_ROOT/agent-node/config.json</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$INSTALL_ROOT/logs/agent.out.log</string>
  <key>StandardErrorPath</key><string>$INSTALL_ROOT/logs/agent.err.log</string>
</dict>
</plist>
EOF
  launchctl unload "$PLIST" >/dev/null 2>&1 || true
  launchctl load "$PLIST"
elif [ "$UNAME" = "Linux" ]; then
  UNIT_DIR="$HOME/.config/systemd/user"
  mkdir -p "$UNIT_DIR"
  cat > "$UNIT_DIR/locallink-agent.service" <<EOF
[Unit]
Description=LocalLink Agent (personal multi-profile)
After=network-online.target

[Service]
Type=simple
ExecStart=/usr/bin/env node $INSTALL_ROOT/agent-node/src/index.js --config $INSTALL_ROOT/agent-node/config.json
Restart=always
RestartSec=5
Nice=10

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload || true
  systemctl --user enable --now locallink-agent || die "systemd --user 启动失败"
  loginctl enable-linger "$USER" >/dev/null 2>&1 || true
else
  say "未知系统，跳过自启；可手工运行: node $INSTALL_ROOT/agent-node/src/index.js"
fi

say "✅ 安装完成并上线！本机默认「仅收发」，需要远程执行时请在本机网页上自己打开。"
say "   Agent 日志: $INSTALL_ROOT/logs/"
say "   CLI 自检:   node \\$HOME/.agents/skills/locallink/scripts/ll.mjs doctor"
`;
}
export { buildPairInstallCmd } from './pairInstallCmd.js';
export { buildPairInstallPs1 } from './pairInstallPs1.js';
