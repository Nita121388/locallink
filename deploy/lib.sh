#!/usr/bin/env bash
# =============================================================================
# AnyDoor / LocalLink 部署共享函数库（被 setup-lan.sh / setup-agent.sh 引用）
#
# 只定义函数，不改调用方的 shell 选项。兼容 macOS 自带 bash 3.2 与 Linux bash 5。
# =============================================================================

# ---------------------------------------------------------------- 输出
if [[ -t 1 ]] && [[ "${NO_COLOR:-}" == "" ]]; then
  C_RST=$'\033[0m'; C_DIM=$'\033[2m'; C_BOLD=$'\033[1m'
  C_RED=$'\033[31m'; C_GRN=$'\033[32m'; C_YEL=$'\033[33m'; C_CYN=$'\033[36m'
else
  C_RST=""; C_DIM=""; C_BOLD=""; C_RED=""; C_GRN=""; C_YEL=""; C_CYN=""
fi

info()  { printf '%s\n' "${C_CYN}==>${C_RST} $*"; }
ok()    { printf '%s\n' "${C_GRN}  ✓${C_RST} $*"; }
warn()  { printf '%s\n' "${C_YEL}  !${C_RST} $*" >&2; }
die()   { printf '%s\n' "${C_RED}  ✗ $*${C_RST}" >&2; exit 1; }
hint()  { printf '%s\n' "${C_DIM}    $*${C_RST}"; }
rule()  { printf '%s\n' "${C_DIM}────────────────────────────────────────────────────────────${C_RST}"; }

# ---------------------------------------------------------------- 基础工具
have_cmd() { command -v "$1" >/dev/null 2>&1; }
need_cmd() { have_cmd "$1" || die "缺少命令：$1${2:+（$2）}"; }

node_major() { node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }

require_node() {
  # 优先检测系统 node；若缺失或版本偏低，自动探测已安装的私有运行时（~/.anydoor/runtime/node 或 ~/.locallink/runtime/node）
  local major; major="$(node_major)"
  if ! have_cmd node || [[ "${major:-0}" -lt 22 ]]; then
    local cand
    for cand in "${HOME}/.anydoor/runtime/node/bin" "${HOME}/.locallink/runtime/node/bin"; do
      if [[ -x "${cand}/node" ]]; then
        local pm; pm="$("${cand}/node" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
        if [[ "${pm:-0}" -ge 22 ]]; then
          export PATH="${cand}:${PATH}"
          ok "Node.js $(node -v)（私有运行时：${cand}/node）"
          return 0
        fi
      fi
    done
  fi
  need_cmd node "请先安装 Node.js 22 或更新版本：https://nodejs.org（或使用网页一键安装自动拉取私有运行时）"
  major="$(node_major)"
  if [[ "${major:-0}" -lt 22 ]]; then
    die "Node.js 版本过低（当前 v$(node -v 2>/dev/null | tr -d v)），本项目要求 >= 22"
  fi
  ok "Node.js $(node -v)"
}

npm_install_if_needed() { # $1 = 目录，$2 = 判定依赖是否已就绪的文件/目录
  local dir="$1" probe="$2"
  if [[ -e "${dir}/${probe}" ]]; then
    ok "依赖已存在：${dir}/${probe}"
    return 0
  fi
  info "安装依赖：${dir}"
  ( cd "$dir" && npm install --omit=dev --registry="${NPM_REGISTRY:-https://registry.npmmirror.com}" --no-audit --no-fund )
  ok "依赖安装完成"
}

# ---------------------------------------------------------------- 网络
is_ipv4() { [[ "$1" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; }

# 探测本机局域网 IPv4（默认路由所在网卡）。探测失败输出空串并返回 1。
detect_lan_ip() {
  local ip="" iface=""
  if [[ "$(uname -s)" == "Darwin" ]]; then
    iface="$(route -n get default 2>/dev/null | awk '/interface:/{print $2; exit}' || true)"
    if [[ -n "$iface" ]]; then ip="$(ipconfig getifaddr "$iface" 2>/dev/null || true)"; fi
    if [[ -z "$ip" ]]; then ip="$(ipconfig getifaddr en0 2>/dev/null || true)"; fi
    if [[ -z "$ip" ]]; then ip="$(ipconfig getifaddr en1 2>/dev/null || true)"; fi
  else
    ip="$(ip route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src"){print $(i+1); exit}}' || true)"
    if [[ -z "$ip" ]]; then ip="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"; fi
  fi
  [[ -n "$ip" ]] || return 1
  printf '%s' "$ip"
}

# ---------------------------------------------------------------- 证书
cert_fp() { # $1 = server.crt → 小写 hex 指纹（无冒号）
  [[ -f "$1" ]] || return 1
  openssl x509 -in "$1" -noout -fingerprint -sha256 2>/dev/null \
    | sed 's/.*=//; s/://g' | tr 'A-Z' 'a-z'
}

# 证书是否覆盖该 IP 且 30 天内不过期
cert_covers_ip() { # $1 = server.crt，$2 = IP
  local crt="$1" ip="$2"
  [[ -f "$crt" ]] || return 1
  openssl x509 -in "$crt" -noout -checkend 2592000 >/dev/null 2>&1 || return 1
  openssl x509 -in "$crt" -noout -text 2>/dev/null \
    | grep -qE "IP Address:${ip//./\\.}([,[:space:]]|$)" || return 1
  return 0
}

# ---------------------------------------------------------------- JSON 小工具（统一用 node，免装 jq）
json_get() { # $1 = 文件，$2 = 点路径（如 a.b.0.c）
  node -e '
    const fs=require("fs");
    let v=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
    for (const k of process.argv[2].split(".")) { if (v==null) break; v=v[k]; }
    if (v===undefined||v===null) process.exit(1);
    process.stdout.write(typeof v==="object"?JSON.stringify(v):String(v));
  ' "$1" "$2"
}

# 在服务端 config.json 里登记一台设备（只存 token 的 sha256）
add_device() { # $1 = config.json，$2 = deviceId，$3 = label，$4 = deviceToken 明文
  node -e '
    const fs=require("fs"),crypto=require("crypto");
    const [p,id,label,tok]=process.argv.slice(1);
    const cfg=JSON.parse(fs.readFileSync(p,"utf8"));
    cfg.devices=Array.isArray(cfg.devices)?cfg.devices:[];
    cfg.devices=cfg.devices.filter(d=>d.deviceId!==id);
    cfg.devices.push({
      deviceId:id, label, tokenSha256:crypto.createHash("sha256").update(tok,"utf8").digest("hex"),
    });
    fs.writeFileSync(p,JSON.stringify(cfg,null,2)+"\n");
    process.stdout.write(String(cfg.devices.length));
  ' "$1" "$2" "$3" "$4"
}

# 从白名单里移除一条设备记录（返回删除条数）
remove_device() { # $1 = config.json，$2 = deviceId
  node -e '
    const fs=require("fs");
    const [p,id]=process.argv.slice(1);
    const cfg=JSON.parse(fs.readFileSync(p,"utf8"));
    const before=(cfg.devices||[]).length;
    cfg.devices=(cfg.devices||[]).filter(d=>d.deviceId!==id);
    fs.writeFileSync(p,JSON.stringify(cfg,null,2)+"\n");
    process.stdout.write(String(before-cfg.devices.length));
  ' "$1" "$2"
}

# 该 deviceId 是否仍在服务端白名单里
device_in_config() { # $1 = config.json，$2 = deviceId
  node -e '
    const fs=require("fs");
    const cfg=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
    process.exit((cfg.devices||[]).some(d=>d.deviceId===process.argv[2])?0:1);
  ' "$1" "$2"
}

# ---------------------------------------------------------------- 加入码（跨机器传递一组凭据）
# 明文串：lc1.<base64url(JSON)>，JSON = {v,url,deviceId,deviceToken,certSha256,label}
join_encode() { # $1 = JSON 字符串
  node -e '
    const o=JSON.parse(process.argv[1]);
    if(!o.url||!o.deviceId||!o.deviceToken) throw new Error("加入码缺少必要字段");
    process.stdout.write("lc1."+Buffer.from(JSON.stringify(o),"utf8").toString("base64url"));
  ' "$1"
}

join_decode() { # $1 = 加入码 → 输出 JSON
  node -e '
    const s=String(process.argv[1]||"").trim();
    if(!s.startsWith("lc1.")) throw new Error("加入码应以 lc1. 开头");
    process.stdout.write(Buffer.from(s.slice(4),"base64url").toString("utf8"));
  ' "$1"
}

# ---------------------------------------------------------------- HTTPS 自检（证书指纹固定，绝不降低全局校验）
probe_https() { # $1 = baseUrl，$2 = certSha256
  node -e '
    const https=require("https"),crypto=require("crypto");
    const [base,fp]=process.argv.slice(1);
    const u=new URL("/api/health",base.replace(/\/*$/,"")+"/");
    const req=https.request({
      hostname:u.hostname,port:u.port||443,path:u.pathname,method:"GET",
      rejectUnauthorized:false,agent:false,timeout:8000,
    },res=>{
      const cert=res.socket.getPeerCertificate(true);
      const real=cert&&cert.raw?crypto.createHash("sha256").update(cert.raw).digest("hex"):"";
      if(fp && real!==String(fp).toLowerCase()){
        console.error(`证书指纹不匹配（期望 ${fp.slice(0,16)}…，实际 ${real.slice(0,16)}…）`);
        process.exit(3);
      }
      let n=0; res.on("data",d=>{n+=d.length;});
      res.on("end",()=>{ if(res.statusCode>=200&&res.statusCode<400&&n>0){console.log("ok");process.exit(0);} 
        console.error(`HTTP ${res.statusCode}`); process.exit(4); });
    });
    req.on("timeout",()=>{req.destroy(new Error("连接超时"));});
    req.on("error",e=>{console.error(e.message);process.exit(2);});
    req.end();
  ' "$1" "${2:-}"
}

# ---------------------------------------------------------------- 常驻服务
# macOS launchd / Linux systemd --user，均免 sudo
service_install_server() { # $1 = server 目录，$2 = 端口，$3 = 配置路径
  local dir="$1" port="$2" cfg="$3" node_bin; node_bin="$(command -v node)"
  if [[ "$(uname -s)" == "Darwin" ]]; then
    local plist="$HOME/Library/LaunchAgents/com.anydoor.server.plist"
    mkdir -p "$(dirname "$plist")"
    cat > "$plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.anydoor.server</string>
  <key>ProgramArguments</key><array>
    <string>${node_bin}</string><string>${dir}/src/server.js</string>
  </array>
  <key>WorkingDirectory</key><string>${dir}</string>
  <key>EnvironmentVariables</key><dict>
    <key>LOCALLINK_CONFIG</key><string>${cfg}</string>
    <key>LOCALLINK_PORT</key><string>${port}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${HOME}/.anydoor/logs/server.log</string>
  <key>StandardErrorPath</key><string>${HOME}/.anydoor/logs/server.err.log</string>
</dict></plist>
EOF
    mkdir -p "$HOME/.anydoor/logs"
    launchctl unload "$plist" >/dev/null 2>&1 || true
    launchctl load -w "$plist"
    ok "已注册 launchd 常驻：com.anydoor.server"
    hint "查看日志：tail -f ~/.anydoor/logs/server.log"
    hint "停止服务：launchctl unload -w $plist"
  else
    local unit="$HOME/.config/systemd/user/anydoor-server.service"
    mkdir -p "$(dirname "$unit")"
    cat > "$unit" <<EOF
[Unit]
Description=AnyDoor LocalLink Server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${dir}
Environment=LOCALLINK_CONFIG=${cfg}
Environment=LOCALLINK_PORT=${port}
ExecStart=${node_bin} ${dir}/src/server.js
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
EOF
    systemctl --user daemon-reload
    systemctl --user enable --now anydoor-server.service
    loginctl enable-linger "$USER" >/dev/null 2>&1 || true
    ok "已注册 systemd 常驻：anydoor-server"
    hint "查看日志：journalctl --user -u anydoor-server -f"
    hint "停止服务：systemctl --user disable --now anydoor-server"
  fi
}

service_install_agent() { # $1 = agent-node 目录，$2 = 配置路径，$3 = 标签后缀
  local dir="$1" cfg="$2" suffix="$3" node_bin; node_bin="$(command -v node)"
  if [[ "$(uname -s)" == "Darwin" ]]; then
    local plist="$HOME/Library/LaunchAgents/com.anydoor.agent${suffix}.plist"
    mkdir -p "$(dirname "$plist")" "$HOME/.anydoor/logs"
    cat > "$plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.anydoor.agent${suffix}</string>
  <key>ProgramArguments</key><array>
    <string>${node_bin}</string><string>${dir}/src/index.js</string>
    <string>--config</string><string>${cfg}</string>
  </array>
  <key>WorkingDirectory</key><string>${dir}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>${HOME}/.anydoor/logs/agent${suffix}.log</string>
  <key>StandardErrorPath</key><string>${HOME}/.anydoor/logs/agent${suffix}.err.log</string>
</dict></plist>
EOF
    launchctl unload "$plist" >/dev/null 2>&1 || true
    launchctl load -w "$plist"
    ok "已注册 launchd 常驻：com.anydoor.agent${suffix}"
    hint "查看日志：tail -f ~/.anydoor/logs/agent${suffix}.log"
  else
    local unit="$HOME/.config/systemd/user/anydoor-agent.service"
    mkdir -p "$(dirname "$unit")"
    cat > "$unit" <<EOF
[Unit]
Description=AnyDoor LocalLink Agent Node
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${dir}
ExecStart=${node_bin} ${dir}/src/index.js --config ${cfg}
Restart=always
RestartSec=5
Nice=10

[Install]
WantedBy=default.target
EOF
    systemctl --user daemon-reload
    systemctl --user enable --now anydoor-agent.service
    loginctl enable-linger "$USER" >/dev/null 2>&1 || true
    ok "已注册 systemd 常驻：anydoor-agent"
    hint "查看日志：journalctl --user -u anydoor-agent -f"
  fi
}

# ---------------------------------------------------------------- 重启已注册的服务端
# 返回 0 = 已重启；1 = 没有常驻服务（需手动重启）
restart_server() {
  if [[ "$(uname -s)" == "Darwin" ]]; then
    local plist="$HOME/Library/LaunchAgents/com.anydoor.server.plist"
    [[ -f "$plist" ]] || return 1
    launchctl unload "$plist" >/dev/null 2>&1 || true
    launchctl load -w "$plist" >/dev/null 2>&1 || return 1
    ok "服务端已重启（launchd）"
  else
    local unit="$HOME/.config/systemd/user/anydoor-server.service"
    [[ -f "$unit" ]] || return 1
    systemctl --user restart anydoor-server >/dev/null 2>&1 || return 1
    ok "服务端已重启（systemd）"
  fi
  return 0
}

# ---------------------------------------------------------------- 防火墙提示
firewall_hint() { # $1 = 端口
  if [[ "$(uname -s)" == "Darwin" ]]; then
    hint "若其他设备连不上：系统设置 → 网络 → 防火墙 → 允许 node 接受传入连接"
  elif have_cmd ufw; then
    hint "若其他设备连不上：sudo ufw allow $1/tcp"
  elif have_cmd firewall-cmd; then
    hint "若其他设备连不上：sudo firewall-cmd --add-port=$1/tcp --permanent && sudo firewall-cmd --reload"
  fi
}
