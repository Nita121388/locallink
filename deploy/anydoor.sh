#!/usr/bin/env bash
# =============================================================================
# AnyDoor 统一部署入口（所有场景一个命令，方便以后复用）
#
#   bash deploy/anydoor.sh lan        [参数...]   # 本机 / 内网某台机器当服务器
#   bash deploy/anydoor.sh agent      [参数...]   # 另一台机器加入这个设备网
#   bash deploy/anydoor.sh cloud      [参数...]   # 公网云服务器（SSH 远程部署）
#   bash deploy/anydoor.sh add-device --label NAME # 在主机上签发一个加入码
#   bash deploy/anydoor.sh show-join               # 重新显示上一次的加入码
#   bash deploy/anydoor.sh status                  # 服务端状态 + 在线设备
#   bash deploy/anydoor.sh stop|start              # 停止 / 启动常驻服务
#
# 示例：
#   bash deploy/anydoor.sh lan --service          # 局域网主机，开机自启
#   bash deploy/anydoor.sh add-device --label 客厅电脑
#   bash deploy/anydoor.sh agent --join 'lc1.xxx' --service
# =============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=lib.sh
source "${SCRIPT_DIR}/lib.sh"

STATE_DIR="${HOME}/.anydoor"
CRED_PATH="${STATE_DIR}/credentials.json"
HOST_PROFILE="${STATE_DIR}/lan-host.json"
SERVER_DIR="${REPO_ROOT}/server"
CONFIG_PATH="${SERVER_DIR}/config.json"

usage() { awk 'NR>1 && /^set -euo/{exit} NR>1 && /^# =+$/{next} NR>1{sub(/^# ?/,""); print}' "$0"; }

CMD="${1:-}"
[[ $# -gt 0 ]] && shift || true

case "${CMD}" in
  lan)
    exec bash "${SCRIPT_DIR}/setup-lan.sh" "$@"
    ;;
  agent)
    exec bash "${SCRIPT_DIR}/setup-agent.sh" "$@"
    ;;
  cloud)
    [[ -f "${SCRIPT_DIR}/deploy-cloudcone.sh" ]] || die "找不到 deploy-cloudcone.sh"
    exec bash "${SCRIPT_DIR}/deploy-cloudcone.sh" "$@"
    ;;
  add-device)
    LABEL=""; SELF=0
    while [[ $# -gt 0 ]]; do
      case "$1" in
        --label) LABEL="$2"; shift 2 ;;
        --self)  SELF=1; shift ;;
        *) die "未知参数：$1" ;;
      esac
    done
    [[ -f "${CONFIG_PATH}" ]] || die "本机还没部署服务端，先运行：bash deploy/anydoor.sh lan"
    [[ -f "${CRED_PATH}" ]] || die "缺少 ${CRED_PATH}，请重新运行 bash deploy/anydoor.sh lan --force"
    BASE_URL="$(json_get "${CRED_PATH}" baseUrl)" || die "凭证文件不完整"
    CERT_SHA="$(json_get "${CRED_PATH}" certSha256)" || die "凭证文件不完整"

    if [[ "${SELF}" == "1" ]]; then
      DEVICE_ID="$(json_get "${CRED_PATH}" deviceId 2>/dev/null || true)"
      if [[ -n "${DEVICE_ID}" ]] && device_in_config "${CONFIG_PATH}" "${DEVICE_ID}"; then
        # 首台设备占位记录仍在（setup-lan --with-agent 场景）：复用它，不新增条目
        DEVICE_TOKEN="$(json_get "${CRED_PATH}" deviceToken)"
        if [[ -z "${LABEL}" ]]; then LABEL="$(hostname | tr 'A-Z' 'a-z')"; fi
        ok "复用本机已登记的设备凭据（不新增条目）"
      else
        # 占位记录已被 setup-lan 清理：为本机正式创建一条设备记录
        if [[ -z "${LABEL}" ]]; then LABEL="$(hostname | tr 'A-Z' 'a-z')"; fi
        info "为本机登记一条正式设备记录"
        DEVICE_ID="$(node -e 'console.log(crypto.randomUUID())')"
        DEVICE_TOKEN="$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))')"
        N="$(add_device "${CONFIG_PATH}" "${DEVICE_ID}" "${LABEL}" "${DEVICE_TOKEN}")"
        node -e '
          const fs=require("fs");const [p,id,tok,label]=process.argv.slice(1);
          const c=JSON.parse(fs.readFileSync(p,"utf8"));
          c.deviceId=id; c.deviceToken=tok; c.deviceLabel=label; delete c.deviceRetired;
          fs.writeFileSync(p,JSON.stringify(c,null,2)+"\n",{mode:0o600});
        ' "${CRED_PATH}" "${DEVICE_ID}" "${DEVICE_TOKEN}" "${LABEL}"
        ok "已登记「${LABEL}」（当前共 ${N} 台设备）"
        if ! restart_server; then
          warn "无法自动重启服务端，请手动重启后再让本机 Agent 连接"
        fi
      fi
    else
      [[ -n "${LABEL}" ]] || die "请用 --label 指定设备名，如 --label 客厅电脑"
      DEVICE_ID="$(node -e 'console.log(crypto.randomUUID())')"
      DEVICE_TOKEN="$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))')"
      info "登记新设备到服务端白名单"
      N="$(add_device "${CONFIG_PATH}" "${DEVICE_ID}" "${LABEL}" "${DEVICE_TOKEN}")"
      ok "已登记「${LABEL}」（当前共 ${N} 台设备）"
      info "重启服务端以加载新设备"
      if ! restart_server; then
        warn "无法自动重启，请手动重启服务端进程后再让新设备连接"
      fi
    fi

    JOIN_JSON="$(node -e 'console.log(JSON.stringify({v:1,url:process.argv[1],deviceId:process.argv[2],deviceToken:process.argv[3],certSha256:process.argv[4],label:process.argv[5]}))' \
      "${BASE_URL}" "${DEVICE_ID}" "${DEVICE_TOKEN}" "${CERT_SHA}" "${LABEL}")"
    JOIN_CODE="$(join_encode "${JOIN_JSON}")"
    rule
    printf '%s\n' "${C_BOLD}加入码（设备：${LABEL}）${C_RST}"
    printf '%s\n' ""
    printf '%s\n' "  ${C_CYN}${JOIN_CODE}${C_RST}"
    printf '%s\n' ""
    printf '%s\n' "  ${C_BOLD}在目标机器上执行：${C_RST}"
    printf '%s\n' "    bash deploy/setup-agent.sh --join '${JOIN_CODE}'"
    printf '%s\n' ""
    printf '%s\n' "  ${C_DIM}加入码含明文 Token，等同密码，请勿外传；泄露了就重新 add-device。${C_RST}"
    rule
    ;;

  show-join)
    [[ -f "${HOST_PROFILE}" ]] || die "还没有主机档案，先运行：bash deploy/anydoor.sh lan"
    printf '%s\n' "服务端 : $(json_get "${HOST_PROFILE}" baseUrl)"
    printf '%s\n' "证书   : $(json_get "${HOST_PROFILE}" certSha256)"
    printf '%s\n' ""
    printf '%s\n' "${C_BOLD}主机自身加入码（--self 用）${C_RST}"
    printf '%s\n' "  $(json_get "${HOST_PROFILE}" joinCode)"
    printf '%s\n' ""
    printf '%s\n' "${C_DIM}给别的设备签发新加入码：bash deploy/anydoor.sh add-device --label 设备名${C_RST}"
    ;;

  status)
    [[ -f "${CRED_PATH}" ]] || die "还没有部署记录，先运行：bash deploy/anydoor.sh lan"
    BASE_URL="$(json_get "${CRED_PATH}" baseUrl)"
    CERT_SHA="$(json_get "${CRED_PATH}" certSha256)"
    API_TOKEN="$(json_get "${CRED_PATH}" apiToken || true)"
    rule
    printf '%s\n' "${C_BOLD}AnyDoor 状态${C_RST}"
    printf '%s\n' "  服务端 : ${BASE_URL}"
    rule
    if probe_https "${BASE_URL}" "${CERT_SHA}" >/dev/null 2>&1; then
      ok "服务端在线，证书指纹匹配"
    else
      warn "服务端不可达（或指纹已变化）"
      hint "启动：bash deploy/anydoor.sh start    查看日志：tail -f ~/.anydoor/logs/server.log"
      exit 1
    fi
    if [[ -n "${API_TOKEN}" ]]; then
      node -e '
        const https=require("https"),crypto=require("crypto");
        const [base,fp,tok]=process.argv.slice(1);
        const u=new URL("/api/devices",base.replace(/\/*$/,"")+"/");
        const req=https.request({hostname:u.hostname,port:u.port||443,path:u.pathname,
          headers:{Authorization:"Bearer "+tok},rejectUnauthorized:false,agent:false,timeout:8000},res=>{
          let s="";res.on("data",d=>s+=d);
          res.on("end",()=>{
            if(res.statusCode!==200){console.log(`  ! 读取设备列表失败：HTTP ${res.statusCode}`);process.exit(0);}
            try{
              const list=(JSON.parse(s).devices)||[];
              console.log(`  设备 ${list.length} 台：`);
              for(const d of list) console.log(`    ${d.online?"● 在线":"○ 离线"}  ${d.label||d.deviceId}  (${d.platform||"?"})`);
            }catch(e){console.log("  ! 响应解析失败");}
          });
        });
        req.on("error",()=>console.log("  ! 读取设备列表失败"));
        req.end();
      ' "${BASE_URL}" "${CERT_SHA}" "${API_TOKEN}" || true
    fi
    rule
    ;;

  start|stop|restart)
    if [[ "$(uname -s)" == "Darwin" ]]; then
      PLIST="${HOME}/Library/LaunchAgents/com.anydoor.server.plist"
      [[ -f "${PLIST}" ]] || die "没有常驻服务，先运行：bash deploy/anydoor.sh lan --service"
      case "${CMD}" in
        start)   launchctl load -w "${PLIST}" && ok "已启动" ;;
        stop)    launchctl unload -w "${PLIST}" && ok "已停止" ;;
        restart) launchctl unload -w "${PLIST}" >/dev/null 2>&1 || true
                 launchctl load -w "${PLIST}" && ok "已重启" ;;
      esac
    else
      UNIT="${HOME}/.config/systemd/user/anydoor-server.service"
      [[ -f "${UNIT}" ]] || die "没有常驻服务，先运行：bash deploy/anydoor.sh lan --service"
      case "${CMD}" in
        start)   systemctl --user start anydoor-server && ok "已启动" ;;
        stop)    systemctl --user stop anydoor-server && ok "已停止" ;;
        restart) systemctl --user restart anydoor-server && ok "已重启" ;;
      esac
    fi
    ;;

  ""|-h|--help|help)
    usage
    ;;

  *)
    die "未知子命令：${CMD}（用 --help 查看用法）"
    ;;
esac
