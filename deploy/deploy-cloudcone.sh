#!/usr/bin/env bash
# =============================================================================
# LocalLink cloudcone 一键部署脚本（设计 09 §8 阶段 3）
#
# 在个人公网 Linux 服务器（cloudcone）上一键完成：
#   1. 同步代码（server / web / skills / agent-node / deploy）到远端
#   2. 初始化 personal 模式服务端（关闭匿名访客、scrypt 主口令、60s 心跳）
#   3. 生成/复用 TLS 证书并安装 systemd --user 常驻服务
#   4. 在服务器本机安装并启动 agent-node（设备 #1，Linux，免 SSH 自连）
#   5. 安装 locallink Skill + 多环境 CLI 配置到服务器本机
#
# 用法（在本机仓库根目录执行）：
#   bash deploy/deploy-cloudcone.sh                 # 预演（只打印步骤）
#   bash deploy/deploy-cloudcone.sh --apply         # 真正执行
#   MASTER_PASSPHRASE='你的主口令' bash deploy/deploy-cloudcone.sh --apply
#   # SSH 别名与公开地址不同时（例如 ssh 配了 hnode → 203.0.113.10）：
#   bash deploy/deploy-cloudcone.sh --host hnode --public-url https://203.0.113.10:8100 --apply
#   已有 config.json 时重新初始化：FORCE_INIT=1 bash deploy/deploy-cloudcone.sh --apply
#
# 红线：绝不触碰公司内网服务器（192.168.1.100）；脚本会硬校验目标地址。
# =============================================================================
set -euo pipefail

HOST="${LOCALLINK_CLOUD_HOST:-}"   # 必须显式指定：仓库里不再硬编码真实公网地址
                                  # 用法：--host 1.2.3.4 或 LOCALLINK_CLOUD_HOST=1.2.3.4
USER_NAME="root"
PORT="22"
REMOTE_DIR="~/primary/projects/locallink"
APPLY=0
PUBLIC_URL_OVERRIDE=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --host) HOST="$2"; shift 2 ;;
    --user) USER_NAME="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --dir) REMOTE_DIR="$2"; shift 2 ;;
    --apply) APPLY=1; shift ;;
    --public-url) PUBLIC_URL_OVERRIDE="$2"; shift 2 ;;
    -h|--help) sed -n '2,24p' "$0"; exit 0 ;;
    *) echo "未知参数: $1"; exit 1 ;;
  esac
done

if [[ -z "${HOST}" ]]; then
  echo "❌ 请用 --host <服务器地址> 或环境变量 LOCALLINK_CLOUD_HOST=... 指定目标服务器" >&2
  echo "   例：bash deploy/deploy-cloudcone.sh --host 198.51.100.7 --apply" >&2
  exit 1
fi

BASE_URL="${PUBLIC_URL_OVERRIDE:-https://${HOST}:8100}"
# 证书 SAN 必须用真实公网地址（SSH 别名如 hnode 不是 IP，openssl 会拒绝）
PUBLIC_HOST="${BASE_URL#*://}"
PUBLIC_HOST="${PUBLIC_HOST%%:*}"
PUBLIC_HOST="${PUBLIC_HOST%%/*}"
if [[ -z "${PUBLIC_HOST}" ]]; then echo "❌ 无法从 ${BASE_URL} 解析主机名"; exit 1; fi
SSH_CMD=(ssh -p "${PORT}" "${USER_NAME}@${HOST}")
SCP_CMD=(scp -P "${PORT}")

echo "=============================================================="
echo " LocalLink personal 模式一键部署（cloudcone）"
echo " 服务器   : ${USER_NAME}@${HOST}:${PORT}"
echo " 部署目录 : ${REMOTE_DIR}"
echo " 对外地址 : ${BASE_URL}"
echo "=============================================================="

if [[ "${HOST}" == "192.168.1.100" ]]; then
  echo "❌ 目标是公司内网服务器，本脚本仅用于个人公网服务器（cloudcone）。已中止。"
  exit 1
fi

if [[ "${APPLY}" -ne 1 ]]; then
  cat <<'EOF'
预演完成（加 --apply 真正执行）：
  1. rsync 同步 server/ web/ skills/ agent-node/ deploy/ 到远端部署目录
  2. 远端 npm install + gen-certs.sh + init-config --mode personal（关闭匿名访客 / 主口令 / 60s 心跳）
  3. systemd --user 启动 locallink-server
  4. 远端安装 agent-node（设备 #1 = 服务器自身，systemd --user 常驻）
  5. 远端安装 locallink Skill + 多环境 CLI 配置
EOF
  exit 0
fi

# ---------------------------------------------------------------- 前置检查
if ! command -v rsync >/dev/null 2>&1 && ! command -v tar >/dev/null 2>&1; then
  echo "❌ 本机既没有 rsync 也没有 tar，无法同步代码"; exit 1
fi
"${SSH_CMD[@]}" "node -v" | grep -qE 'v(2[2-9]|[3-9][0-9])\.' || {
  echo "❌ 远端 Node 版本需 >= 22（请先在服务器安装 Node.js 22+）"
  exit 1
}

# 主口令走独立临时文件传输，彻底避开 shell 引号问题（本地与远端都要清理）
LOCAL_MASTER_FILE=""
if [[ -n "${MASTER_PASSPHRASE:-}" ]]; then
  mkdir -p ./tmp
  LOCAL_MASTER_FILE="./tmp/.ll-master-$$"
  printf '%s' "${MASTER_PASSPHRASE}" > "${LOCAL_MASTER_FILE}"
  chmod 600 "${LOCAL_MASTER_FILE}"
fi
cleanup_local() {
  [[ -n "${LOCAL_MASTER_FILE}" ]] && rm -f "${LOCAL_MASTER_FILE}"
}
trap cleanup_local EXIT

echo "==> [1/5] 同步代码"
# agent/bin/AnyDoorAgent.exe 被 .gitignore 忽略、又不在其他同步目录里：
# 漏拷它会让网页在线安装在 [3/6] 直接吃 404（2026-12-08 实障）。这里显式带上。
"${SSH_CMD[@]}" "mkdir -p ${REMOTE_DIR}/server ${REMOTE_DIR}/web ${REMOTE_DIR}/skills ${REMOTE_DIR}/agent-node ${REMOTE_DIR}/deploy ${REMOTE_DIR}/agent/bin"
if [ -f ./agent/bin/AnyDoorAgent.exe ]; then
  "${SCP_CMD[@]}" ./agent/bin/AnyDoorAgent.exe "${USER_NAME}@${HOST}:${REMOTE_DIR}/agent/bin/AnyDoorAgent.exe"
  echo "    agent.exe 已同步（网页在线安装需要它）"
else
  echo "    ⚠️ 本机缺 agent/bin/AnyDoorAgent.exe：部署后网页在线安装会在下载 agent.exe 时 404"
  echo "       先在本机构建：powershell -File agent/build.ps1"
fi
if command -v rsync >/dev/null 2>&1; then
  rsync -az --delete --exclude node_modules --exclude certs --exclude config.json --exclude data --exclude logs \
    -e "ssh -p ${PORT}" ./server/ "${USER_NAME}@${HOST}:${REMOTE_DIR}/server/"
  rsync -az --delete -e "ssh -p ${PORT}" ./web/ "${USER_NAME}@${HOST}:${REMOTE_DIR}/web/"
  rsync -az --delete -e "ssh -p ${PORT}" ./skills/ "${USER_NAME}@${HOST}:${REMOTE_DIR}/skills/"
  rsync -az --delete --exclude node_modules -e "ssh -p ${PORT}" ./agent-node/ "${USER_NAME}@${HOST}:${REMOTE_DIR}/agent-node/"
  rsync -az --delete -e "ssh -p ${PORT}" ./deploy/ "${USER_NAME}@${HOST}:${REMOTE_DIR}/deploy/"
else
  # 无 rsync（Windows Git Bash 常见）：tar over ssh。
  # 先清掉代码目录（保留 config.json / certs / data / logs / node_modules），再解包，等价于 --delete。
  echo "    本机无 rsync，改用 tar over ssh"
  "${SSH_CMD[@]}" "cd ${REMOTE_DIR} && rm -rf server/src server/scripts web skills agent-node/src agent-node/install deploy && mkdir -p server web skills agent-node deploy"
  tar -czf - \
      --exclude=node_modules --exclude=certs --exclude=config.json --exclude=data --exclude=logs \
      server web skills agent-node deploy \
    | "${SSH_CMD[@]}" "tar -xzf - -C ${REMOTE_DIR}"
fi
if [[ -n "${LOCAL_MASTER_FILE}" ]]; then
  "${SCP_CMD[@]}" "${LOCAL_MASTER_FILE}" "${USER_NAME}@${HOST}:/tmp/.ll-master"
  "${SSH_CMD[@]}" "chmod 600 /tmp/.ll-master"
fi

echo "==> [2/5] 安装依赖 + 初始化 personal 配置"
"${SSH_CMD[@]}" bash -s <<REMOTE
set -euo pipefail
FORCE_INIT="${FORCE_INIT:-0}"
cd ${REMOTE_DIR}/server
npm install --omit=dev --no-audit --no-fund --registry=https://registry.npmmirror.com
if [ ! -f certs/server.crt ]; then
  bash ../deploy/gen-certs.sh ./certs ${PUBLIC_HOST}
fi
CERT_SHA=\$(openssl x509 -in certs/server.crt -noout -fingerprint -sha256 | sed 's/.*=//' | tr -d ':' | tr 'A-F' 'a-f')
echo "证书指纹: \${CERT_SHA}"
NEED_INIT=1
if [ -f config.json ] && [ "\${FORCE_INIT:-0}" != "1" ]; then
  # 断点续跑：已有配置且上次的凭证存档还在 → 复用，不轮换 Token
  if [ -f /tmp/locallink-cred.json ] && [ -f /tmp/locallink-cert.txt ]; then
    NEED_INIT=0
    echo "检测到已有 config.json 与凭证存档，续跑（不轮换 Token）"
  else
    echo "❌ 服务器上已有 config.json，但拿不到设备 #1 Token 的明文（凭证存档已删除）。"
    echo "   如需重新初始化（轮换主口令与全部设备 Token）：FORCE_INIT=1 bash deploy/deploy-cloudcone.sh --apply"
    rm -f /tmp/.ll-master
    exit 1
  fi
fi

if [ "\$NEED_INIT" = "1" ]; then
  MASTER_ARG=""
  if [ -f /tmp/.ll-master ]; then MASTER_ARG="\$(cat /tmp/.ll-master)"; fi
  CRED_JSON=\$(MASTER_PASSPHRASE="\${MASTER_ARG}" node scripts/init-config.js --mode personal --public-url ${BASE_URL} --json --force)
  printf '%s\n' "\$CRED_JSON" > /tmp/locallink-cred.json
  echo "\$CERT_SHA" > /tmp/locallink-cert.txt
  rm -f /tmp/.ll-master
  echo "已生成主口令与设备 #1 凭证（临时存放在 /tmp，部署完成后请保存并删除）"
fi
REMOTE

echo "==> [3/5] 安装 systemd --user 服务端常驻"
"${SSH_CMD[@]}" bash -s <<'REMOTE'
set -euo pipefail
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
mkdir -p ~/.config/systemd/user
cp ~/primary/projects/locallink/deploy/locallink-server.service ~/.config/systemd/user/
sed -i "s#%h#${HOME}#g" ~/.config/systemd/user/locallink-server.service
# node 可能装在 /usr/local/bin（官方 tarball）而非 /usr/bin：按实际路径改写 ExecStart
NODE_BIN="$(command -v node)"
sed -i "s#^ExecStart=.*#ExecStart=${NODE_BIN} src/server.js#" ~/.config/systemd/user/locallink-server.service
grep -E '^ExecStart=' ~/.config/systemd/user/locallink-server.service
systemctl --user daemon-reload
systemctl --user enable --now locallink-server
loginctl enable-linger "$USER" >/dev/null 2>&1 || true
sleep 2
systemctl --user is-active locallink-server || { journalctl --user -u locallink-server -n 40; exit 1; }
echo "服务端已启动"
REMOTE

echo "==> [4/5] 安装 agent-node（服务器自身 = 设备 #1）"
"${SSH_CMD[@]}" bash -s <<'REMOTE'
set -euo pipefail
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
REMOTE_DIR="$HOME/primary/projects/locallink"
cd "${REMOTE_DIR}/agent-node"
npm install --omit=dev --no-audit --no-fund --registry=https://registry.npmmirror.com
node - <<'NODE'
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cred = JSON.parse(fs.readFileSync('/tmp/locallink-cred.json', 'utf8'));
const certSha256 = fs.readFileSync('/tmp/locallink-cert.txt', 'utf8').trim();
const cfg = {
  profiles: {
    personal: {
      label: '我的云端',
      baseUrl: cred.publicBaseUrl,
      certSha256,
      deviceId: cred.deviceId,
      deviceToken: cred.deviceToken,
      platform: 'linux',
      lanGroup: 'cloudcone',
      powerMode: 'always-on',
      presence: 'receive-only',
      inboxDir: '~/.locallink/inbox/personal',
      allowedRoots: ['~/.locallink/inbox/personal', '~/.locallink/share'],
      logsDir: '~/.locallink/logs',
      cacheDir: '~/.locallink/cache/personal',
      offlineCache: true,
      connectPolicy: 'always',
    },
  },
  defaultProfile: 'personal',
};
const target = path.join(os.homedir(), '.locallink', 'agent-node', 'config.json');
fs.mkdirSync(path.dirname(target), { recursive: true });
fs.writeFileSync(target, JSON.stringify(cfg, null, 2), { mode: 0o600 });
console.log('agent-node 配置已写入 ' + target);
NODE
mkdir -p ~/.config/systemd/user
sed "s#__INSTALL_ROOT__#${REMOTE_DIR}#g; s#%h#${HOME}#g" \
  ${REMOTE_DIR}/agent-node/install/locallink-agent.service \
  > ~/.config/systemd/user/locallink-agent.service
systemctl --user daemon-reload
systemctl --user enable --now locallink-agent || { journalctl --user -u locallink-agent -n 40; exit 1; }
sleep 2
systemctl --user is-active locallink-agent && echo "agent-node 已启动"
REMOTE

echo "==> [5/5] 安装 locallink Skill + 多环境 CLI 配置"
"${SSH_CMD[@]}" bash -s <<'REMOTE'
set -euo pipefail
node - <<'NODE'
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cred = JSON.parse(fs.readFileSync('/tmp/locallink-cred.json', 'utf8'));
const certSha256 = fs.readFileSync('/tmp/locallink-cert.txt', 'utf8').trim();
const repo = path.join(os.homedir(), 'primary', 'projects', 'locallink');
const skillDir = path.join(os.homedir(), '.agents', 'skills', 'locallink');
fs.rmSync(skillDir, { recursive: true, force: true });
fs.mkdirSync(skillDir, { recursive: true });
fs.cpSync(path.join(repo, 'skills', 'locallink'), skillDir, { recursive: true });
for (const d of [path.join(os.homedir(), '.codex', 'skills'), path.join(os.homedir(), '.claude', 'skills')]) {
  fs.mkdirSync(d, { recursive: true });
  try { fs.symlinkSync(skillDir, path.join(d, 'locallink'), 'dir'); } catch {}
}
const cli = {
  defaultProfile: 'personal',
  profiles: {
    personal: {
      label: '我的云端',
      baseUrl: cred.publicBaseUrl,
      certSha256,
      token: cred.apiToken,
      defaultDevice: cred.deviceId,
      offlineCache: true,
      connectPolicy: 'always',
      cacheDir: path.join(os.homedir(), '.locallink', 'cache', 'personal'),
    },
  },
};
const cliPath = path.join(os.homedir(), '.locallink', 'config.json');
fs.mkdirSync(path.dirname(cliPath), { recursive: true });
fs.writeFileSync(cliPath, JSON.stringify(cli, null, 2), { mode: 0o600 });
console.log('Skill + CLI 配置已写入 ' + cliPath);
NODE
REMOTE

echo ""
echo "=============================================================="
echo " ✅ cloudcone 部署完成"
echo " 1) 打开 ${BASE_URL}，用主口令完成第一台设备认领"
echo " 2) 其他电脑：门禁页 6 位码敲门；手机：「➕ 接入新设备」扫码"
echo " 3) 立即保存并删除服务器上的临时明文凭证："
echo "    ssh ${USER_NAME}@${HOST} 'cat /tmp/locallink-cred.json; rm -f /tmp/locallink-cred.json /tmp/locallink-cert.txt'"
echo " 红线核对：匿名访客已关闭；公司内网服务器未被触碰。"
echo "=============================================================="
