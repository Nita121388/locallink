#!/usr/bin/env bash
# =============================================================================
# AnyDoor 局域网主机部署（本机 / 内网任意一台常开机器当服务器）
#
# 场景：不买公网服务器，用自己电脑或内网一台设备做中心节点，
#       局域网内其他电脑/手机连过来互传文件、发消息、远程执行。
#
# 用法：
#   bash deploy/setup-lan.sh                      # 交互式，全部默认值直接回车即可
#   bash deploy/setup-lan.sh --yes                # 全默认、不提问（CI / 自动化）
#   bash deploy/setup-lan.sh --ip 192.168.1.108   # 手动指定本机局域网 IP
#   bash deploy/setup-lan.sh --port 8100 --mode lan
#   bash deploy/setup-lan.sh                     # 默认：服务端 + 本机也作为一个设备上线
#   bash deploy/setup-lan.sh --no-agent          # 只要服务端，本机不上线（纯中转站）
#   bash deploy/setup-lan.sh --service            # 装成开机自启常驻（launchd / systemd）
#   bash deploy/setup-lan.sh --force              # 重建证书+轮换凭证（原来的设备需重新加入）
#
# 产物：
#   server/certs/                  自签 CA + 服务器证书（SAN 含本机局域网 IP）
#   server/config.json             服务端配置（含 devices 白名单）
#   ~/.anydoor/credentials.json    一次性明文凭证（0600，含 API Token）
#   ~/.anydoor/lan-host.json       主机档案（IP/端口/证书指纹/加入码）
# =============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=lib.sh
source "${SCRIPT_DIR}/lib.sh"

PORT="${LOCALLINK_PORT:-8100}"
MODE="${LOCALLINK_MODE:-lan}"
IP=""
WITH_AGENT=1   # 2026-12-08 默认值改为 1：服务端这台机器自己也作为一个设备上线
               #（页面上就是一个随机名 + emoji 的正常设备，能收发、能开远程，管理员可操作）
AS_SERVICE=0
FORCE=0
ASSUME_YES=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --ip)        IP="$2"; shift 2 ;;
    --port)      PORT="$2"; shift 2 ;;
    --mode)      MODE="$2"; shift 2 ;;
    --with-agent) WITH_AGENT=1; shift ;;
    --no-agent)  WITH_AGENT=0; shift ;;   # 只要服务端、本机不上线（纯中转站）
    --service)   AS_SERVICE=1; shift ;;
    --force)     FORCE=1; shift ;;
    -y|--yes)    ASSUME_YES=1; shift ;;
    -h|--help)   awk 'NR>1 && /^set -euo/{exit} NR>1 && /^# =+$/{next} NR>1{sub(/^# ?/,""); print}' "$0"; exit 0 ;;
    *) die "未知参数：$1（用 --help 查看用法）" ;;
  esac
done

[[ "${MODE}" == "lan" || "${MODE}" == "personal" ]] || die "--mode 只能是 lan 或 personal"
[[ "${PORT}" =~ ^[0-9]+$ ]] || die "--port 必须是数字"

SERVER_DIR="${REPO_ROOT}/server"
STATE_DIR="${HOME}/.anydoor"
CERTS_DIR="${SERVER_DIR}/certs"
CONFIG_PATH="${SERVER_DIR}/config.json"
CRED_PATH="${STATE_DIR}/credentials.json"
HOST_PROFILE="${STATE_DIR}/lan-host.json"

rule
printf '%s\n' "${C_BOLD}AnyDoor 局域网主机部署${C_RST}"
printf '%s\n' "  仓库目录 : ${REPO_ROOT}"
printf '%s\n' "  运行模式 : ${MODE}"
printf '%s\n' "  监听端口 : ${PORT}"
rule

# ---------------------------------------------------------------- 0. 环境自检
info "检查运行环境"
require_node
need_cmd npm
need_cmd openssl "macOS 用 brew install openssl，Linux 用 apt install openssl"
[[ -f "${SERVER_DIR}/src/server.js" ]] || die "找不到 ${SERVER_DIR}/src/server.js，请在仓库内运行本脚本"
ok "目录结构正常"

# ---------------------------------------------------------------- 1. 确定局域网 IP
info "确定本机局域网 IP"
if [[ -z "${IP}" ]]; then
  IP="$(detect_lan_ip || true)"
  if [[ -z "${IP}" ]]; then
    if [[ "${ASSUME_YES}" == "1" ]]; then
      die "无法自动探测局域网 IP，请用 --ip 手动指定"
    fi
    printf '  无法自动探测，请手动输入本机局域网 IP（如 192.168.1.108）：'
    read -r IP
  fi
fi
is_ipv4 "${IP}" || die "IP 格式不对：${IP}（本脚本只支持局域网 IPv4）"
ok "局域网 IP：${IP}"
hint "建议在路由器上给这台机器绑定静态 IP，否则 IP 变动后其他设备需重新加入"
firewall_hint "${PORT}"

BASE_URL="https://${IP}:${PORT}"

# ---------------------------------------------------------------- 2. 安装依赖
info "安装服务端依赖"
npm_install_if_needed "${SERVER_DIR}" "node_modules/express"

# ---------------------------------------------------------------- 3. 证书
info "准备 TLS 证书"
mkdir -p "${CERTS_DIR}"
RECREATED_CERT=0
if [[ "${FORCE}" == "1" ]] || ! cert_covers_ip "${CERTS_DIR}/server.crt" "${IP}"; then
  if [[ -f "${CERTS_DIR}/ca.crt" ]] && [[ "${FORCE}" != "1" ]]; then
    hint "已有 CA 保留，只为新 IP ${IP} 重签服务器证书"
  fi
  bash "${SCRIPT_DIR}/gen-certs.sh" "${CERTS_DIR}" "${IP}" >/dev/null
  RECREATED_CERT=1
  ok "已生成证书（SAN=IP:${IP}）"
else
  ok "复用现有证书（已覆盖 ${IP} 且 30 天内不过期）"
fi
CERT_SHA="$(cert_fp "${CERTS_DIR}/server.crt")" || die "读取证书指纹失败"
ok "证书指纹：${CERT_SHA}"

# ---------------------------------------------------------------- 4. 初始化配置
info "初始化服务端配置"
DEVICE_ID=""; DEVICE_TOKEN=""; API_TOKEN=""; DEVICE_LABEL=""
if [[ -f "${CONFIG_PATH}" && "${FORCE}" != "1" ]]; then
  if [[ -f "${CRED_PATH}" ]]; then
    DEVICE_ID="$(json_get "${CRED_PATH}" deviceId || true)"
    DEVICE_TOKEN="$(json_get "${CRED_PATH}" deviceToken || true)"
    API_TOKEN="$(json_get "${CRED_PATH}" apiToken || true)"
    DEVICE_LABEL="$(json_get "${CRED_PATH}" deviceLabel || true)"
  fi
  if [[ -z "${DEVICE_ID}" ]]; then
    warn "config.json 已存在，但找不到明文凭证记录：${CRED_PATH}"
    hint "直接覆盖会轮换所有设备 Token（已加入的设备全部掉线），所以这里停下。"
    hint "确定要重建：bash deploy/anydoor.sh lan --force"
    hint "想保留现有设备：手工把 deviceId/deviceToken/apiToken 补进 ${CRED_PATH}"
    die "缺少明文凭证，已中止"
  fi
  ok "复用现有 config.json 与凭证"
else
  if [[ -f "${CONFIG_PATH}" && "${FORCE}" == "1" ]]; then
    BACKUP="${CONFIG_PATH}.bak.$(date +%Y%m%d%H%M%S)"
    cp "${CONFIG_PATH}" "${BACKUP}"
    warn "已备份旧配置 → ${BACKUP}"
  fi
  INIT_JSON="$( cd "${SERVER_DIR}" && \
    LOCALLINK_MODE="${MODE}" DEVICE_LABEL="$(hostname | tr 'A-Z' 'a-z')" \
    node scripts/init-config.js --mode "${MODE}" --public-url "${BASE_URL}" --force --json )"
  DEVICE_ID="$(printf '%s' "${INIT_JSON}" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).deviceId||""))')"
  DEVICE_TOKEN="$(printf '%s' "${INIT_JSON}" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).deviceToken||""))')"
  API_TOKEN="$(printf '%s' "${INIT_JSON}" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).apiToken||""))')"
  DEVICE_LABEL="$(printf '%s' "${INIT_JSON}" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).deviceLabel||""))')"
  ok "已生成新配置（模式 ${MODE}）"
fi

# 保证 host 监听全网卡（局域网其他设备才连得上）
node -e '
  const fs=require("fs");const p=process.argv[1];
  const c=JSON.parse(fs.readFileSync(p,"utf8"));
  let changed=false;
  if(c.host!=="0.0.0.0"){c.host="0.0.0.0";changed=true;}
  if(c.publicBaseUrl!==process.argv[2]){c.publicBaseUrl=process.argv[2];changed=true;}
  if(changed){fs.writeFileSync(p,JSON.stringify(c,null,2)+"\n");}
  process.stdout.write(changed?"updated":"same");
' "${CONFIG_PATH}" "${BASE_URL}" | grep -q updated && ok "已修正监听地址为 0.0.0.0:${PORT}" || true

# ---------------------------------------------------------------- 5. 准备「加入码」
info "处理首台设备占位记录"
# 语义（2026-12-08）：内网模式下服务端只是中转站，不是被控目标。
# init-config 为兼容个人公网模式会预建一条 devices[0]「首台设备」；
# lan 部署若不装本机 Agent，这条记录永远不会有人连，页面上就是一台
# 永远「离线」的幽灵设备（label 还是服务端主机名，platform 却写死 windows）。
# 所以：不装本机 Agent 时直接删掉；装（--with-agent）时保留并复用它。
if [[ "${WITH_AGENT}" != "1" ]]; then
  REMOVED="$(remove_device "${CONFIG_PATH}" "${DEVICE_ID}")"
  if [[ "${REMOVED}" == "1" ]]; then
    ok "已移除首台设备占位记录（内网模式下服务端本身不是设备）"
    hint "想让这台电脑也能收发：bash deploy/anydoor.sh add-device --label <名字>"
  fi
  # 凭据里保留 label / apiToken，但清掉已失效的设备凭据，避免 show-join 给出死码
  if [[ -f "${CRED_PATH}" ]]; then
    node -e '
      const fs=require("fs");const p=process.argv[1];
      const c=JSON.parse(fs.readFileSync(p,"utf8"));
      c.deviceId=""; c.deviceToken=""; c.deviceRetired=true;
      fs.writeFileSync(p,JSON.stringify(c,null,2)+"\n",{mode:0o600});
    ' "${CRED_PATH}"
  fi
else
  ok "保留首台设备记录（本机将作为设备上线）"
fi

info "准备其他设备的加入码"
HOST_DEVICE_ID="${DEVICE_ID}"
HOST_DEVICE_TOKEN="${DEVICE_TOKEN}"
HOST_DEVICE_LABEL="$(hostname | tr 'A-Z' 'a-z')"
if [[ "${WITH_AGENT}" == "1" && -f "${CRED_PATH}" ]]; then
  HOST_DEVICE_ID="$(json_get "${CRED_PATH}" deviceId || printf '%s' "${DEVICE_ID}")"
  HOST_DEVICE_TOKEN="$(json_get "${CRED_PATH}" deviceToken || printf '%s' "${DEVICE_TOKEN}")"
fi

mkdir -p "${STATE_DIR}/logs"
chmod 700 "${STATE_DIR}" 2>/dev/null || true
cat > "${CRED_PATH}" <<EOF
{
  "deviceId": "${DEVICE_ID}",
  "deviceToken": "${DEVICE_TOKEN}",
  "deviceLabel": "${DEVICE_LABEL}",
  "apiToken": "${API_TOKEN}",
  "baseUrl": "${BASE_URL}",
  "certSha256": "${CERT_SHA}",
  "savedAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
EOF
chmod 600 "${CRED_PATH}"

# 主机自己的设备凭据（--with-agent 时使用；否则仅记录，不注册额外设备）
JOIN_JSON="$(cat <<EOF
{"v":1,"url":"${BASE_URL}","deviceId":"${DEVICE_ID}","deviceToken":"${DEVICE_TOKEN}","certSha256":"${CERT_SHA}","label":"${DEVICE_LABEL}"}
EOF
)"
JOIN_CODE="$(join_encode "${JOIN_JSON}")"

cat > "${HOST_PROFILE}" <<EOF
{
  "baseUrl": "${BASE_URL}",
  "port": ${PORT},
  "lanIp": "${IP}",
  "mode": "${MODE}",
  "certSha256": "${CERT_SHA}",
  "joinCode": "${JOIN_CODE}",
  "savedAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
EOF
chmod 600 "${HOST_PROFILE}"
ok "主机档案：${HOST_PROFILE}"

# ---------------------------------------------------------------- 6. 本机也加入（可选）
if [[ "${WITH_AGENT}" == "1" ]]; then
  info "把本机也注册为设备"
  AGENT_DIR="${REPO_ROOT}/agent-node"
  npm_install_if_needed "${AGENT_DIR}" "node_modules/ws"
  AGENT_EXTRA=(--skip-probe)
  if [[ "${AS_SERVICE}" == "1" ]]; then AGENT_EXTRA+=(--service); fi
  # 不传 --label：沿用加入码里的随机名（和服务端 devices[0] 完全一致）。
  # 传 hostname 会让 Agent 上线时把设备名覆盖成「某人的 MacBook」，破坏统一命名。
  bash "${SCRIPT_DIR}/setup-agent.sh" --join "${JOIN_CODE}" --profile home \
    --skip-npm "${AGENT_EXTRA[@]}"
  ok "本机 Agent 已配置（设备名沿用服务端随机名）"
fi

# ---------------------------------------------------------------- 7. 启动服务
info "启动服务端"
if [[ "${AS_SERVICE}" == "1" ]]; then
  service_install_server "${SERVER_DIR}" "${PORT}" "${CONFIG_PATH}"
  sleep 2
else
  # 前台运行前先检查端口占用
  if have_cmd lsof && lsof -nP -iTCP:"${PORT}" -sTCP:LISTEN >/dev/null 2>&1; then
    die "端口 ${PORT} 已被占用，请换端口：--port 8200"
  fi
  ok "下面进入前台运行（Ctrl+C 退出）"
fi

if [[ "${AS_SERVICE}" == "1" ]]; then
  if probe_https "${BASE_URL}" "${CERT_SHA}" >/dev/null 2>&1; then
    ok "服务端已就绪：${BASE_URL}"
  else
    warn "服务端暂未响应，查看日志：tail -f ~/.anydoor/logs/server.log"
  fi
else
  ( sleep 2
    if probe_https "${BASE_URL}" "${CERT_SHA}" >/dev/null 2>&1; then
      printf '\n%s\n' "${C_GRN}  ✓ 服务端自检通过${C_RST}"
    else
      printf '\n%s\n' "${C_YEL}  ! 自检未通过，请检查上面的启动日志${C_RST}"
    fi
  ) &
  exec env LOCALLINK_CONFIG="${CONFIG_PATH}" LOCALLINK_PORT="${PORT}" LOCALLINK_HOST="0.0.0.0" \
    node "${SERVER_DIR}/src/server.js"
fi

# ---------------------------------------------------------------- 8. 使用指南
rule
printf '%s\n' "${C_BOLD}部署完成${C_RST}"
printf '%s\n' "  网页工作台 : ${C_CYN}${BASE_URL}${C_RST}"
printf '%s\n' "  证书警告   : 首次打开点「高级 → 继续前往」即可（自签证书属正常现象）"
printf '%s\n' ""
printf '%s\n' "  ${C_BOLD}添加另一台电脑 / 手机（分两步）${C_RST}"
printf '%s\n' "    ${C_DIM}① 在${C_RST}这台主机${C_DIM}上签发加入码：${C_RST}"
printf '%s\n' "       bash deploy/anydoor.sh add-device --label 客厅电脑"
printf '%s\n' "    ${C_DIM}② 把打印出的加入码拿到目标机器上执行：${C_RST}"
printf '%s\n' "       bash deploy/setup-agent.sh --join '<加入码>'"
if [[ "${WITH_AGENT}" != "1" ]]; then
  printf '%s\n' ""
  printf '%s\n' "  ${C_DIM}想让这台主机自己也被管理（可被自己远程传文件/执行）？${C_RST}"
  printf '%s\n' "  ${C_DIM}  bash deploy/anydoor.sh add-device --label 主机名 --self${C_RST}"
fi
if [[ "${RECREATED_CERT}" == "1" ]]; then
  printf '%s\n' ""
  printf '%s\n' "  ${C_YEL}注意：本次重新签发了证书${C_RST}"
  printf '%s\n' "  之前加入过的设备证书指纹已失效，需用上面的加入码重新执行 setup-agent.sh"
fi
rule
