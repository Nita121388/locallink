#!/usr/bin/env bash
# =============================================================================
# AnyDoor 被控端加入（在「另一台电脑 / 手机宿主」上执行）
#
# 场景：局域网里已有一台主机跑着 AnyDoor 服务端，把本机接入这个设备网。
#
# 用法：
#   # ① 最省事：主机上 `bash deploy/anydoor.sh add-device` 拿到加入码，复制过来
#   bash deploy/setup-agent.sh --join 'lc1.xxxxx'
#
#   # ② 或者手工传参
#   bash deploy/setup-agent.sh \
#     --url https://192.168.1.108:8100 \
#     --device-id <uuid> --device-token <hex> \
#     --cert-sha256 <64位hex> --label 客厅电脑
#
#   # ③ 常驻（开机自启，免 sudo）
#   bash deploy/setup-agent.sh --join 'lc1.xxx' --service
#
# 产物：
#   ~/.anydoor/agent-node/config.json   多 Profile 配置（旧 ~/.locallink 自动沿用）（已有配置会被合并，不覆盖）
#   ~/.anydoor/inbox/<profile>/         收件箱
# =============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=lib.sh
source "${SCRIPT_DIR}/lib.sh"

JOIN=""
URL=""
DEVICE_ID=""
DEVICE_TOKEN=""
CERT_SHA=""
LABEL=""
PROFILE="default"
AS_SERVICE=0
SKIP_NPM=0
SKIP_PROBE=0
AGENT_DIR="${REPO_ROOT}/agent-node"
# 路径统一（2026-12-08）：新装 ~/.anydoor；若已存在旧装 ~/.locallink 则继续沿用，
# 否则升级后 Agent 会当成全新设备，deviceId 变化导致历史记录变孤儿。
if [[ -f "${HOME}/.locallink/agent-node/config.json" && ! -f "${HOME}/.anydoor/agent-node/config.json" ]]; then
  CONFIG_DIR="${HOME}/.locallink/agent-node"
else
  CONFIG_DIR="${HOME}/.anydoor/agent-node"
fi
CONFIG_PATH="${CONFIG_DIR}/config.json"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --join)         JOIN="$2"; shift 2 ;;
    --url)          URL="$2"; shift 2 ;;
    --device-id)    DEVICE_ID="$2"; shift 2 ;;
    --device-token) DEVICE_TOKEN="$2"; shift 2 ;;
    --cert-sha256)  CERT_SHA="$2"; shift 2 ;;
    --label)        LABEL="$2"; shift 2 ;;
    --profile)      PROFILE="$2"; shift 2 ;;
    --dir)          AGENT_DIR="$2"; shift 2 ;;
    --service)      AS_SERVICE=1; shift ;;
    --skip-npm)     SKIP_NPM=1; shift ;;
    --skip-probe)   SKIP_PROBE=1; shift ;;
    -h|--help)      awk 'NR>1 && /^set -euo/{exit} NR>1 && /^# =+$/{next} NR>1{sub(/^# ?/,""); print}' "$0"; exit 0 ;;
    *) die "未知参数：$1（用 --help 查看用法）" ;;
  esac
done

rule
printf '%s\n' "${C_BOLD}AnyDoor 被控端加入${C_RST}"
rule

# ---------------------------------------------------------------- 1. 环境自检
info "检查运行环境"
require_node
need_cmd openssl
[[ -f "${AGENT_DIR}/src/index.js" ]] || die "找不到 ${AGENT_DIR}/src/index.js（用 --dir 指定 agent-node 目录）"
ok "agent-node 目录：${AGENT_DIR}"

# ---------------------------------------------------------------- 2. 解析凭据
info "解析加入凭据"
if [[ -n "${JOIN}" ]]; then
  JOIN_JSON="$(join_decode "${JOIN}")" || die "加入码解析失败，请确认完整复制（应以 lc1. 开头）"
  URL="$(printf '%s' "${JOIN_JSON}" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).url||""))')"
  DEVICE_ID="$(printf '%s' "${JOIN_JSON}" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).deviceId||""))')"
  DEVICE_TOKEN="$(printf '%s' "${JOIN_JSON}" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).deviceToken||""))')"
  CERT_SHA="$(printf '%s' "${JOIN_JSON}" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).certSha256||""))')"
  if [[ -z "${LABEL}" ]]; then LABEL="$(printf '%s' "${JOIN_JSON}" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).label||""))')"; fi
fi

[[ -n "${URL}" ]] || die "缺服务端地址（--join 或 --url）"
[[ -n "${DEVICE_ID}" ]] || die "缺 deviceId（--join 或 --device-id）"
[[ -n "${DEVICE_TOKEN}" ]] || die "缺 deviceToken（--join 或 --device-token）"
[[ -n "${CERT_SHA}" ]] || die "缺证书指纹（--join 或 --cert-sha256）"
URL="${URL%/}"
if [[ -z "${LABEL}" ]]; then LABEL="$(hostname | tr 'A-Z' 'a-z')"; fi
LABEL="${LABEL//\"/}"
ok "服务端：${URL}"
ok "设备名：${LABEL}（profile=${PROFILE}）"
ok "指纹  ：${CERT_SHA:0:16}…"

# ---------------------------------------------------------------- 3. 连通性自检（在写配置之前先确认能连上）
info "验证能否连上服务端（证书指纹固定校验）"
if [[ "${SKIP_PROBE}" == "1" ]]; then
  ok "跳过连通性自检（--skip-probe）"
elif probe_https "${URL}" "${CERT_SHA}" >/dev/null 2>&1; then
  ok "连通正常，证书指纹匹配"
else
  warn "连不上或指纹不匹配"
  hint "1) 确认服务端已启动：在主机上 bash deploy/anydoor.sh status"
  hint "2) 确认两台机器在同一局域网，且主机 IP 没变"
  hint "3) 主机防火墙放行 8100 端口"
  if [[ -t 0 ]]; then
    printf '  仍要继续写入配置吗？[y/N] '
    read -r ans
    [[ "${ans}" == "y" || "${ans}" == "Y" ]] || die "已取消"
  else
    die "已取消（非交互模式）"
  fi
fi

# ---------------------------------------------------------------- 4. 安装依赖
if [[ "${SKIP_NPM}" == "1" ]]; then
  ok "跳过依赖安装（--skip-npm）"
else
  info "安装 agent-node 依赖"
  npm_install_if_needed "${AGENT_DIR}" "node_modules/ws"
fi

# ---------------------------------------------------------------- 5. 写配置（合并，不覆盖已有 Profile）
info "写入 Agent 配置"
mkdir -p "${CONFIG_DIR}"
if [[ -f "${CONFIG_PATH}" ]]; then cp "${CONFIG_PATH}" "${CONFIG_PATH}.bak"; ok "已备份旧配置 → ${CONFIG_PATH}.bak"; fi

PLATFORM="$(node -e 'console.log(process.platform==="darwin"?"macos":process.platform==="win32"?"windows":"linux")')"
node -e '
  const fs=require("fs"),os=require("os"),path=require("path");
  const [cfgPath,profileName,baseUrl,certSha,deviceId,deviceToken,label,platform]=process.argv.slice(1);
  const home=os.homedir();

  // 已有配置：合并。单 profile 老格式自动包成 {defaultProfile,profiles}
  let cfg={defaultProfile:profileName,profiles:{}};
  if (fs.existsSync(cfgPath)) {
    try {
      const old=JSON.parse(fs.readFileSync(cfgPath,"utf8"));
      if (old.profiles && typeof old.profiles==="object") {
        cfg={defaultProfile:old.defaultProfile||profileName,profiles:{...old.profiles}};
      } else if (old.baseUrl||old.serverWssUrl) {
        cfg={defaultProfile:"default",profiles:{default:old}};
      }
    } catch { /* 损坏的旧配置直接重建 */ }
  }

  // 用户只需要关心这一个目录：~/AnyDoor（收到的文件/日志/缓存都在它下面）
  const dataRoot=path.join(home,"AnyDoor");
  const inbox=path.join(dataRoot,"inbox",profileName);
  cfg.profiles[profileName]={
    label,
    baseUrl,
    certSha256:certSha,
    deviceId,
    deviceToken,
    platform,
    lanGroup:"lan",
    powerMode:"battery-friendly",
    presence:"receive-only",
    connectPolicy:"always",
    dataDir:dataRoot,
    inboxDir:inbox,
    allowedRoots:[inbox],
    logsDir:path.join(dataRoot,"logs",profileName),
    cacheDir:path.join(dataRoot,"cache",profileName),
    offlineCache:true,
  };
  cfg.defaultProfile=profileName;

  fs.mkdirSync(inbox,{recursive:true});
  fs.mkdirSync(path.join(dataRoot,"logs",profileName),{recursive:true});
  fs.writeFileSync(cfgPath,JSON.stringify(cfg,null,2)+"\n",{mode:0o600});
  try{fs.chmodSync(cfgPath,0o600);}catch{}
  console.log(Object.keys(cfg.profiles).join(","));
' "${CONFIG_PATH}" "${PROFILE}" "${URL}" "${CERT_SHA}" "${DEVICE_ID}" "${DEVICE_TOKEN}" "${LABEL}" "${PLATFORM}" \
  | { read -r profiles || true; ok "配置已写入：${CONFIG_PATH}"; ok "当前 Profile：${profiles:-${PROFILE}}（默认 ${PROFILE}）"; }

# ---------------------------------------------------------------- 6. 启动
if [[ "${AS_SERVICE}" == "1" ]]; then
  info "注册开机自启常驻"
  SUFFIX=""
  [[ "${PROFILE}" != "default" ]] && SUFFIX="-${PROFILE}"
  service_install_agent "${AGENT_DIR}" "${CONFIG_PATH}" "${SUFFIX}"
  sleep 2
  if probe_https "${URL}" "${CERT_SHA}" >/dev/null 2>&1; then
    ok "服务端可达，Agent 已开始自连"
  fi
  rule
  printf '%s\n' "${C_BOLD}完成${C_RST}"
  printf '%s\n' "  在主机上打开 ${C_CYN}${URL}${C_RST} 即可看到「${LABEL}」"
  printf '%s\n' "  ${C_DIM}日志：tail -f ~/.anydoor/logs/agent${SUFFIX}.log${C_RST}"
  rule
else
  info "前台运行 Agent（Ctrl+C 退出；加 --service 可常驻）"
  rule
  printf '%s\n' "${C_BOLD}完成${C_RST}"
  printf '%s\n' "  在主机上打开 ${C_CYN}${URL}${C_RST} 即可看到「${LABEL}」"
  printf '%s\n' "  ${C_DIM}收件箱：~/.anydoor/inbox/${PROFILE}${C_RST}"
  rule
  exec node "${AGENT_DIR}/src/index.js" --config "${CONFIG_PATH}" --profile "${PROFILE}"
fi
