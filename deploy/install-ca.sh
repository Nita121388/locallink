#!/usr/bin/env bash
#
# LocalLink 内部 CA 一键安装 / 体检（macOS / Linux）
#
# 与 deploy/install-ca.ps1 六阶段同构：
#   1. 平台识别   2. 确定目标站点   3. 取 CA（本地文件 或 GET <url>/ca.crt）
#   4. SHA256 指纹校验（防装错 CA）   5. 链证明（openssl verify -CAfile）
#   6. 写入系统信任存储 + 复验（curl 不带 -k）
#
# 任一阶段失败 → 产出「# LocalLink CA 交接包」（纯文本，无颜色转义）：
#   落盘到 ~/.locallink/ca-report-<ts>.txt，并尝试 pbcopy / wl-copy / xclip / xsel；
#   都不可用时提示手动复制。
#
# 退出码：0 成功/已存在，2 需人工或 AI 介入（含无 sudo / 非交互），3 CA 指纹不匹配，
#         4 CA 未签发当前证书。
#
# 依赖：curl、openssl（系统自带即可，不装新东西）
#
# 用法：
#   bash install-ca.sh --url https://door.break.ccwu.cc
#   bash install-ca.sh --check --url https://door.break.ccwu.cc     # 只体检
#   bash install-ca.sh --url https://host --ca-file ./ca.crt --expected-sha256 <hex>
#
set -uo pipefail

URL=""
CA_FILE=""
EXPECTED=""
CHECK=0
ASSUME_YES=0
REPORT=""
TS="$(date +%Y%m%d-%H%M%S)"
ANCHOR_NAME="locallink-internal-root-ca.crt"
FAIL_CODE=2

LOG=()
EXCLUDED=()
DIAG=()

say() { printf '%s\n' "$*"; }
ok() { printf '  [OK] %s\n' "$*"; }
warn() { printf '  [!] %s\n' "$*"; }
bad() { printf '  [X] %s\n' "$*"; }
stage() { printf '\n%s\n' "$*"; log "== $*"; }
log() { LOG+=("$*"); }
exclude() { EXCLUDED+=("$*"); }
diag() { DIAG+=("$*"); }

usage() {
  cat <<'USAGE'
用法: bash install-ca.sh [选项]

  --url <https://host>        目标站点（必填，脚本从它取 CA 并复验）
  --ca-file <path>            本地已有 CA 文件（离线场景）；仍会与站点 CA 比对
  --expected-sha256 <hex>     强校验 CA 指纹（大小写/冒号都行）
  --check                     只体检：校验指纹、链证明、已装状态，不写入
  --report <path>             交接包落盘路径（默认 ~/.locallink/ca-report-<ts>.txt）
  --yes                       不询问（sudo -n；无免密 sudo 时按无 sudo 处理）
  -h, --help                  本帮助

退出码: 0 成功/已存在 · 2 需人工介入 · 3 CA 指纹不匹配 · 4 CA 未签发当前证书
USAGE
}

while [ $# -gt 0 ]; do
  case "$1" in
    --url) URL="${2:-}"; shift 2 ;;
    --ca-file) CA_FILE="${2:-}"; shift 2 ;;
    --expected-sha256) EXPECTED="${2:-}"; shift 2 ;;
    --report) REPORT="${2:-}"; shift 2 ;;
    --check) CHECK=1; shift ;;
    --yes) ASSUME_YES=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) say "未知参数: $1"; usage; exit 2 ;;
  esac
done

[ -n "$REPORT" ] || REPORT="$HOME/.locallink/ca-report-$TS.txt"

# ---------------------------------------------------------------- 工具

need_cmd() {
  command -v "$1" >/dev/null 2>&1 || fail "缺少命令 $1（本脚本只依赖 curl 与 openssl）" 2
}

sha256_of_cert() { # $1 = cert file
  openssl x509 -in "$1" -noout -fingerprint -sha256 2>/dev/null | sed 's/.*=//; s/://g' | tr 'A-Z' 'a-z'
}

fmt_fp() {
  printf '%s' "$1" | tr 'a-z' 'A-Z' | sed 's/\(..\)/\1:/g; s/:$//'
}

normalize_hex() { printf '%s' "$1" | tr -d ': ' | tr 'A-Z' 'a-z'; }

# 把一段输出的前 5 行记进 LOG（用 here-string，避免管道子 shell 丢日志）
log_lines() {
  local lines line oldIFS
  lines="$(head -n 5)"
  oldIFS="$IFS"
  IFS=$'\n'
  for line in $lines; do log "  | $line"; done
  IFS="$oldIFS"
}

# 跑一条命令：记进「已尝试」，返回真实退出码
attempt() { # $1 = 说明，其余 = 命令
  local label="$1"; shift
  local out code
  out="$("$@" 2>&1)"
  code=$?
  log "\$ $label  (exit=$code)"
  if [ -n "$out" ]; then log_lines <<<"$out"; fi
  return $code
}

fail() { # $1 = 原因，$2 = 退出码
  FAIL_CODE="${2:-2}"
  printf '%s\n' "$1" >&2
  emit_handoff "$FAIL_CODE" "$1"
  exit "$FAIL_CODE"
}

read_report_field() {
  local key="$1"
  local line n="${#DIAG[@]}"
  if [ "$n" -gt 0 ]; then
    for line in "${DIAG[@]}"; do
      case "$line" in
        "$key"*) printf '%s' "${line#*: }"; return 0 ;;
      esac
    done
  fi
  printf '%s' "(未知)"
}

copy_to_clipboard() { # stdin → 剪贴板，成功返回 0
  if command -v pbcopy >/dev/null 2>&1; then pbcopy && return 0; fi
  if command -v wl-copy >/dev/null 2>&1; then wl-copy && return 0; fi
  if command -v xclip >/dev/null 2>&1; then xclip -selection clipboard && return 0; fi
  if command -v xsel >/dev/null 2>&1; then xsel --clipboard --input && return 0; fi
  return 1
}

emit_handoff() { # $1 = 退出码，$2 = 原因
  local code="$1" reason="$2"
  local report
  report="$(
    {
      printf '%s\n' "# LocalLink CA 交接包"
      printf '\n%s\n' "## 任务"
      printf '让这台机器信任内部 CA，使 %s 不再报警告。安装失败请按「诊断」定位后修复，勿删根证书。\n' "$(read_report_field BaseUrl)"
      printf '\n%s\n' "## 环境"
      printf 'OS: %s\n' "$(read_report_field OS)"
      printf '架构: %s / shell: %s\n' "$(read_report_field Arch)" "${SHELL:-未知}"
      printf '提权状态: %s / 用户: %s / 主机名: %s\n' "$(read_report_field Admin)" "$(id -un 2>/dev/null || echo 未知)" "$(uname -n 2>/dev/null || echo 未知)"
      printf '时间: %s  模式: %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$([ "$CHECK" -eq 1 ] && echo 'Check（只体检不安装）' || echo '安装')"
      printf '\n%s\n' "## 目标"
      printf 'BaseUrl: %s\n' "$(read_report_field BaseUrl)"
      printf '叶子证书: %s\n' "$(read_report_field Leaf)"
      printf 'CA: %s\n' "$(read_report_field Ca)"
      printf '\n%s\n' "## 诊断（脚本已采集）"
      printf '已安装判定: %s\n' "$(read_report_field Installed)"
      printf '链证明(openssl verify -CAfile): %s\n' "$(read_report_field Chain)"
      printf 'HTTPS 实测 curl(默认): %s\n' "$(read_report_field Curl)"
      printf 'HTTPS 实测 curl(-k 仅定位用): %s\n' "$(read_report_field CurlInsecure)"
      printf '\n%s\n' "## 已尝试"
      if [ ${#LOG[@]} -eq 0 ]; then printf '(无)\n'; else printf '%s\n' "${LOG[@]}"; fi
      printf '\n%s\n' "## 已排除"
      if [ ${#EXCLUDED[@]} -eq 0 ]; then printf '(无)\n'; else printf -- '- %s\n' "${EXCLUDED[@]}"; fi
      printf '\n%s\n' "## 交接方需要做的"
      printf '1. 读到本块即视为已授权在**这台机器**上以 root 排查（macOS / Linux）。\n'
      # 取 CA 必须自取式：本脚本退出时 trap 会删掉自己的临时目录，任何指向临时文件的路径
      # 在交接包里都是死路径（trellis-check B1 实测）。指纹写死进来，AI 可据此对账。
      printf '2. 重新取 CA（权威来源，别用仓库/旧副本）: curl -fsSk %s/ca.crt -o ca.pem（期望 SHA256: %s）\n' "$(read_report_field BaseUrl)" "$(read_report_field CaFp)"
      printf '3. 先复跑（只体检，会重新做链证明与 HTTPS 实测）: bash install-ca.sh --check --url %s --expected-sha256 %s\n' "$(read_report_field BaseUrl)" "$(read_report_field CaFp)"
      printf '4. 修完复验: curl -fsS %s/api/server/info 返回 200（不要加 -k）。\n' "$(read_report_field BaseUrl)"
      printf '5. 仍失败则回传本块 + 报告路径 %s（本块已在该文件里）。\n' "$REPORT"
      printf '\n%s\n' "## 报告文件"
      printf '%s\n' "$REPORT"
    }
  )"

  mkdir -p "$(dirname "$REPORT")" 2>/dev/null
  if printf '%s\n' "$report" >"$REPORT" 2>/dev/null; then
    WROTE_REPORT=1
  else
    WROTE_REPORT=0
  fi

  local copied=0
  if printf '%s\n' "$report" | copy_to_clipboard; then copied=1; fi

  printf '\n%s\n' "========================================="
  bad "未完成（$reason），退出码 $code"
  printf '%s\n' "========================================="
  printf '\n%s\n\n' "$report"
  printf '%s\n' "========================================="
  if [ "$copied" -eq 1 ]; then
    say "已把上面的交接包复制到剪贴板。请直接粘贴给 AI，并说明「帮我在这台机器上装好内部 CA」。"
  else
    say "剪贴板不可用：请手动选中上面整段（从 # LocalLink CA 交接包 开始）复制给 AI。"
  fi
  if [ "${WROTE_REPORT:-0}" -eq 1 ]; then
    say "报告文件：$REPORT"
  else
    say "报告文件写入失败：请直接用上面的文本交接。"
  fi
  printf '%s\n' "========================================="
}

# ---------------------------------------------------------------- 1. 平台

stage "[1/6] 环境检查"
OS="$(uname -s 2>/dev/null || echo unknown)"
ARCH="$(uname -m 2>/dev/null || echo unknown)"
DISTRO=""
if [ -r /etc/os-release ]; then
  DISTRO="$(. /etc/os-release 2>/dev/null; printf '%s' "${ID:-}")"
fi
need_cmd curl
need_cmd openssl
ok "$OS $ARCH${DISTRO:+ / $DISTRO}"
diag "OS: $OS $ARCH${DISTRO:+ ($DISTRO)}"
diag "Arch: $ARCH"

# ---------------------------------------------------------------- 2. 站点

stage "[2/6] 目标站点"
if [ -z "$URL" ] && [ -n "${LOCALLINK_CA_URL:-}" ]; then URL="$LOCALLINK_CA_URL"; fi
[ -n "$URL" ] || fail "缺少 --url（例：--url https://door.break.ccwu.cc）" 2
URL="${URL%/}"
case "$URL" in
  https://*) : ;;
  http://*)
    # 明文 HTTP 不需要也不应该装 CA；直接说清楚，避免用户以为装完就好了
    fail "--url 是 http://（明文），不需要安装 CA；请改用 https:// 站点地址" 2
    ;;
  *) fail "--url 必须以 http(s):// 开头：$URL" 2 ;;
esac
HOSTPORT="${URL#*://}"
HOSTPORT="${HOSTPORT%%/*}"
HOST="${HOSTPORT%%:*}"
PORT="443"
case "$HOSTPORT" in
  *:*) PORT="${HOSTPORT##*:}" ;;
esac
diag "BaseUrl: $URL"
ok "$URL (host=$HOST port=$PORT)"

if [ -n "$CA_FILE" ] && [ ! -f "$CA_FILE" ]; then
  fail "找不到 CA 文件：$CA_FILE" 2
fi

WORKDIR="$(mktemp -d "${TMPDIR:-/tmp}/locallink-ca.XXXXXX")" || fail "无法创建临时目录" 2
trap 'rm -rf "$WORKDIR"' EXIT

# ---------------------------------------------------------------- 3. 取 CA

stage "[3/6] 获取 CA 证书"
REMOTE_CA="$WORKDIR/remote-ca.pem"
HAVE_REMOTE=0
if attempt "GET $URL/ca.crt → $REMOTE_CA" curl -fsSk --max-time 20 -o "$REMOTE_CA" "$URL/ca.crt"; then
  if openssl x509 -in "$REMOTE_CA" -noout >/dev/null 2>&1; then
    HAVE_REMOTE=1
  else
    warn "服务端 /ca.crt 返回的内容不是有效证书（部署可能不完整）"
  fi
else
  warn "从服务端取 CA 失败（$URL/ca.crt），退出码非 0"
fi

if [ -n "$CA_FILE" ]; then
  cp "$CA_FILE" "$WORKDIR/target-ca.pem" 2>/dev/null || fail "读取 CA 文件失败：$CA_FILE" 2
  ok "CA 来源：本地文件 $CA_FILE"
  log "CA 来源：本地文件 $CA_FILE"
  if [ "$HAVE_REMOTE" -eq 1 ]; then
    local_sha="$(sha256_of_cert "$WORKDIR/target-ca.pem")"
    remote_sha="$(sha256_of_cert "$REMOTE_CA")"
    if [ -n "$local_sha" ] && [ "$local_sha" != "$remote_sha" ]; then
      exclude "CA 来源核对：本地文件 $local_sha ≠ 服务端 $remote_sha"
      fail "传入的 CA 文件不是这台服务端正在用的 CA（本地 $(fmt_fp "$local_sha") vs 服务端 $(fmt_fp "$remote_sha")），已拒绝写入" 3
    fi
    exclude "CA 来源核对：本地文件指纹与服务端 /ca.crt 一致"
  fi
else
  [ "$HAVE_REMOTE" -eq 1 ] || fail "既没有 --ca-file，也取不到 $URL/ca.crt" 2
  cp "$REMOTE_CA" "$WORKDIR/target-ca.pem"
  attempt "openssl x509 -in $REMOTE_CA -out target-ca.pem" openssl x509 -in "$REMOTE_CA" -out "$WORKDIR/target-ca.pem"
  ok "CA 来源：$URL/ca.crt"
  log "CA 来源：$URL/ca.crt"
fi

CA_PEM="$WORKDIR/target-ca.pem"
openssl x509 -in "$CA_PEM" -noout >/dev/null 2>&1 || fail "CA 文件不是有效的 X.509 证书" 2
CA_SHA="$(sha256_of_cert "$CA_PEM")"
CA_SUBJ="$(openssl x509 -in "$CA_PEM" -noout -subject 2>/dev/null | sed 's/^subject=//')"
CA_END="$(openssl x509 -in "$CA_PEM" -noout -enddate 2>/dev/null | sed 's/^notAfter=//')"
[ -n "$CA_SHA" ] || fail "无法计算 CA 指纹（openssl 异常）" 2
ok "CA: $CA_SUBJ"
ok "CA SHA256: $(fmt_fp "$CA_SHA")"
ok "CA 有效期至: $CA_END"
diag "Ca: $CA_SUBJ | SHA256=$(fmt_fp "$CA_SHA") | 有效期至 $CA_END"
diag "CaFp: $(fmt_fp "$CA_SHA")"

# ---------------------------------------------------------------- 4. 指纹

stage "[4/6] 指纹校验（防空 / 装错 CA）"
EXP_NORM="$(normalize_hex "$EXPECTED")"
if [ -n "$EXP_NORM" ]; then
  if [ "$EXP_NORM" != "$CA_SHA" ]; then
    exclude "指纹闸门：期望 $EXP_NORM，实际 $CA_SHA"
    fail "CA 指纹不匹配（期望 $(fmt_fp "$EXP_NORM")，实际 $(fmt_fp "$CA_SHA")），已拒绝写入" 3
  fi
  ok "与期望指纹一致"
  exclude "CA 指纹与交接包给的期望值一致"
else
  say "  未提供 --expected-sha256，跳过期望值比对（仍会做链证明）"
fi

# ---------------------------------------------------------------- 5. 链证明

stage "[5/6] 链证明：这份 CA 是否真的签发了当前站点证书"
SCLIENT="$WORKDIR/sclient.txt"
if ! attempt "openssl s_client -connect $HOST:$PORT -servername $HOST" \
  sh -c "openssl s_client -connect '$HOST:$PORT' -servername '$HOST' -showcerts </dev/null >'$SCLIENT' 2>/dev/null"; then
  exclude "抓不到站点证书（端口/网络/SNI 问题）"
  fail "抓不到站点证书（$HOST:$PORT），无法证明 CA 与站点匹配" 2
fi

LEAF_PEM="$WORKDIR/leaf.pem"
UNTRUSTED="$WORKDIR/untrusted.pem"
awk '/-----BEGIN CERTIFICATE-----/{n++} n==1' "$SCLIENT" >"$LEAF_PEM"
awk '/-----BEGIN CERTIFICATE-----/{n++} n>=2' "$SCLIENT" >"$UNTRUSTED"
if ! openssl x509 -in "$LEAF_PEM" -noout >/dev/null 2>&1; then
  exclude "站点未提供可解析的叶子证书"
  fail "站点的证书无法解析（$HOST:$PORT）" 2
fi
LEAF_SUBJ="$(openssl x509 -in "$LEAF_PEM" -noout -subject 2>/dev/null | sed 's/^subject=//')"
LEAF_ISSUER="$(openssl x509 -in "$LEAF_PEM" -noout -issuer 2>/dev/null | sed 's/^issuer=//')"
LEAF_END="$(openssl x509 -in "$LEAF_PEM" -noout -enddate 2>/dev/null | sed 's/^notAfter=//')"
diag "Leaf: subject=$LEAF_SUBJ | issuer=$LEAF_ISSUER | 有效期至 $LEAF_END"
say "  叶子证书: $LEAF_SUBJ"
say "  签发者:   $LEAF_ISSUER"

if [ -s "$UNTRUSTED" ]; then
  VERIFY_OUT="$(openssl verify -CAfile "$CA_PEM" -untrusted "$UNTRUSTED" "$LEAF_PEM" 2>&1)"
else
  VERIFY_OUT="$(openssl verify -CAfile "$CA_PEM" "$LEAF_PEM" 2>&1)"
fi
VERIFY_CODE=$?
log "\$ openssl verify -CAfile ca.pem [-untrusted chain] leaf.pem  (exit=$VERIFY_CODE)"
if [ -n "$VERIFY_OUT" ]; then log_lines <<<"$VERIFY_OUT"; fi
if [ "$VERIFY_CODE" -ne 0 ]; then
  diag "Chain: 失败（exit=$VERIFY_CODE） $(printf '%s' "$VERIFY_OUT" | head -n 1)"
  exclude "链证明失败：openssl verify 退出码 $VERIFY_CODE"
  if [ "$LEAF_ISSUER" != "$CA_SUBJ" ]; then
    exclude "叶子签发者（$LEAF_ISSUER）与待装 CA 主题（$CA_SUBJ）不同 → 装错了 CA"
  else
    exclude "主题相同但签名不匹配：同名不同钥（两套 CA 用了同一个 CN），必须以指纹为准"
  fi
  fail "这份 CA 没有签发当前站点证书（openssl verify 失败），已拒绝写入" 4
fi
ok "链证明通过（openssl verify -CAfile）"
diag "Chain: 通过（openssl verify -CAfile 成功）"
exclude "CA 与当前站点匹配：链证明通过"

# ---------------------------------------------------------------- 6. 写入 / 幂等

stage "[6/6] 写入系统信任存储"
IS_ROOT=0
[ "$(id -u 2>/dev/null || echo 1)" = "0" ] && IS_ROOT=1
diag "Admin: $([ "$IS_ROOT" -eq 1 ] && echo '是（root）' || echo '否（非 root）')"

ANCHOR_DEB="/usr/local/share/ca-certificates/$ANCHOR_NAME"
ANCHOR_RHEL="/etc/pki/ca-trust/source/anchors/$ANCHOR_NAME"
INSTALLED_KIND=""
INSTALLED=0

case "$OS" in
  Darwin)
    INSTALLED_KIND="macOS 钥匙串"
    if command -v security >/dev/null 2>&1; then
      CA_SHA1="$(openssl x509 -in "$CA_PEM" -noout -fingerprint -sha1 2>/dev/null | sed 's/.*=//; s/://g' | tr 'a-z' 'A-Z')"
      KEYCHAIN_OUT="$(security find-certificate -a -Z -c "LocalLink Internal Root CA" /Library/Keychains/System.keychain 2>/dev/null || true)"
      case "$KEYCHAIN_OUT" in
        *"$CA_SHA1"*) INSTALLED=1 ;;
      esac
    fi
    ;;
  Linux)
    if [ -f "$ANCHOR_DEB" ]; then
      INSTALLED_KIND="Debian/Ubuntu ($ANCHOR_DEB)"
      [ "$(sha256_of_cert "$ANCHOR_DEB")" = "$CA_SHA" ] && INSTALLED=1
    elif [ -f "$ANCHOR_RHEL" ]; then
      INSTALLED_KIND="RHEL 系 ($ANCHOR_RHEL)"
      [ "$(sha256_of_cert "$ANCHOR_RHEL")" = "$CA_SHA" ] && INSTALLED=1
    elif command -v update-ca-certificates >/dev/null 2>&1; then
      INSTALLED_KIND="Debian/Ubuntu (未安装)"
    elif command -v update-ca-trust >/dev/null 2>&1; then
      INSTALLED_KIND="RHEL 系 (未安装)"
    else
      INSTALLED_KIND="未知发行版"
    fi
    ;;
  MINGW*|MSYS*|CYGWIN*)
    INSTALLED_KIND="Windows（Git Bash / MSYS）——应改用 install-ca.ps1"
    ;;
  *)
    INSTALLED_KIND="未支持的系统"
    ;;
esac
diag "Installed: $INSTALLED_KIND（已装=$INSTALLED）"

# curl 只读探测（只发 GET，不写任何东西）：给交接包提供「是不是信任问题」的证据
probe_https() {
  CURL_PLAIN="$(curl -fsS --max-time 20 -o /dev/null -w '%{http_code}' "$URL/api/server/info" 2>&1)"
  CURL_PLAIN_CODE=$?
  CURL_INSECURE="$(curl -fsSk --max-time 20 -o /dev/null -w '%{http_code}' "$URL/api/server/info" 2>&1)"
  CURL_INSECURE_CODE=$?
  log "\$ curl -fsS $URL/api/server/info  (exit=$CURL_PLAIN_CODE, http=$CURL_PLAIN)"
  log "\$ curl -fsSk $URL/api/server/info  (exit=$CURL_INSECURE_CODE, http=$CURL_INSECURE)"
  # 报告是给 AI 读的纯文本块：把 curl 的多行报错压成一行，避免字段被拆散
  diag "Curl: exit=$CURL_PLAIN_CODE http=$(printf '%s' "$CURL_PLAIN" | tr '\n\r\t' '   ')"
  diag "CurlInsecure: exit=$CURL_INSECURE_CODE http=$(printf '%s' "$CURL_INSECURE" | tr '\n\r\t' '   ')"
}

if [ "$INSTALLED" -eq 1 ]; then
  ok "系统信任存储里已有该 CA，无需重复写入"
  exclude "已安装：$INSTALLED_KIND 中存在同指纹证书"
elif [ "$CHECK" -eq 1 ]; then
  # -Check 也要把「现在 curl 到底通不通」记进交接包，否则 AI 只能靠猜
  probe_https
  diag "Installed: $INSTALLED_KIND（已装=0，--check 未写入）"
  fail "尚未安装该 CA（--check 模式，未做任何写入）" 2
else
  # 打印给用户/AI 手动执行的那一行必须是「自取式」：本脚本退出时 trap 会删掉 $WORKDIR，
  # 打印 `sudo <命令> $CA_PEM` 等于给一条指向已删除文件的死命令（trellis-check B1）。
  # 所以 MANUAL_* 版本自带 curl 取 CA，落到固定的 /tmp 路径，与脚本生命周期无关。
  MANUAL_CA="/tmp/locallink-ca.pem"
  FETCH_CA="curl -fsSk $URL/ca.crt -o $MANUAL_CA"

  if [ "$OS" = "Darwin" ]; then
    INSTALL_CMD="security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain \"$CA_PEM\""
    SUDO_CMD=(security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "$CA_PEM")
    MANUAL_CMD="$FETCH_CA && sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain $MANUAL_CA"
  elif [ "$OS" = "Linux" ] && command -v update-ca-certificates >/dev/null 2>&1; then
    INSTALL_CMD="install -m 644 \"$CA_PEM\" $ANCHOR_DEB && update-ca-certificates"
    SUDO_CMD=(sh -c "install -m 644 '$CA_PEM' '$ANCHOR_DEB' && update-ca-certificates")
    MANUAL_CMD="$FETCH_CA && sudo install -m 644 $MANUAL_CA $ANCHOR_DEB && sudo update-ca-certificates"
  elif [ "$OS" = "Linux" ] && command -v update-ca-trust >/dev/null 2>&1; then
    INSTALL_CMD="install -m 644 \"$CA_PEM\" $ANCHOR_RHEL && update-ca-trust extract"
    SUDO_CMD=(sh -c "install -m 644 '$CA_PEM' '$ANCHOR_RHEL' && update-ca-trust extract")
    MANUAL_CMD="$FETCH_CA && sudo install -m 644 $MANUAL_CA $ANCHOR_RHEL && sudo update-ca-trust extract"
  elif [ "$OS" = "Darwin" ] || [ "$OS" = "Linux" ]; then
    fail "系统里既没有 update-ca-certificates 也没有 update-ca-trust（$DISTRO），请把交接包给 AI" 2
  else
    # Windows 上的 Git Bash 路径：这个脚本不该在 Windows 上装证书
    fail "检测到 $OS；Windows 请改用 install-ca.ps1（同样支持 -BaseUrl / -CaFile / -Check）" 2
  fi

  if [ "$IS_ROOT" -eq 1 ]; then
    if ! attempt "$INSTALL_CMD" "${SUDO_CMD[@]}"; then
      fail "写入信任存储失败（root 权限执行仍失败）" 2
    fi
  elif [ ! -t 0 ]; then
    # 非交互：不猜密码、不挂起，直接把要执行的单行命令交给用户/AI。
    # 这条命令自带 curl 取 CA（$MANUAL_CMD），不能是 `sudo $INSTALL_CMD`——那指向已删除的临时文件。
    say ""
    say "需要 root 权限，但当前不是交互式终端。请手动执行下面这一行（或把本块交给 AI）："
    say ""
    say "  $MANUAL_CMD"
    say ""
    say "装完可复验（只体检，不改系统）："
    say "  bash install-ca.sh --check --url $URL --expected-sha256 $(fmt_fp "$CA_SHA")"
    say ""
    exclude "未提权：非交互终端，脚本没有尝试 sudo"
    exclude "待执行命令：$MANUAL_CMD（自带 curl 取 CA，不依赖脚本临时目录）"
    fail "需要 root 权限，但当前不是交互式终端（请执行上面那行 sudo 命令，或把交接包交给 AI）" 2
  elif [ "$ASSUME_YES" -eq 1 ] && sudo -n true >/dev/null 2>&1; then
    if ! attempt "sudo -n $INSTALL_CMD" sudo -n "${SUDO_CMD[@]}"; then
      fail "sudo -n 执行失败（可能没有免密 sudo 权限）" 2
    fi
  else
    say "  即将执行（会提示输入密码）：sudo $INSTALL_CMD"
    if ! attempt "sudo $INSTALL_CMD" sudo "${SUDO_CMD[@]}"; then
      exclude "sudo 被拒绝或失败（密码错误 / 用户取消 / 无 sudo 权限）"
      fail "提权执行失败（sudo 被拒绝或失败），未写入任何东西" 2
    fi
  fi
  ok "已写入信任存储"
  exclude "写入信任存储成功：$INSTALLED_KIND"
fi

# ---------------------------------------------------------------- 复验

stage "[复验] 真实 HTTPS（不带 -k）"
probe_https

if [ "$CURL_PLAIN_CODE" -eq 0 ]; then
  ok "curl 校验通过（HTTP $CURL_PLAIN）"
else
  warn "curl 未通过（exit=$CURL_PLAIN）；-k 结果：exit=$CURL_INSECURE_CODE http=$CURL_INSECURE"
  if [ "$CURL_INSECURE_CODE" -eq 0 ]; then
    exclude "带 -k 能通、不带 -k 不通 → 仍是信任问题（证书链路未被系统采信）"
    fail "证书已写入，但 curl 仍不信任该站点（-k 可通），请把交接包给 AI 继续排查" 2
  fi
  fail "HTTPS 实测失败：连 -k 也不通，疑似网络/服务端问题，而非证书" 2
fi

say ""
say "========================================="
say "结果：$([ "$INSTALLED" -eq 1 ] && echo ALREADY_PRESENT || echo ADDED)"
say "CA：$CA_SUBJ"
say "指纹 SHA256：$(fmt_fp "$CA_SHA")"
say "有效期至：$CA_END"
say "========================================="
say ""
if [ "$OS" = "Linux" ]; then
  say "提示：curl 走 OpenSSL，一般不检查内部 CA 的吊销状态；若在某台机器上仍报吊销错误，"
  say "      说明那台是 Windows（Schannel），需要 --ssl-no-revoke。"
else
  say "提示：macOS 上 curl 用 LibreSSL，通常不受吊销状态影响。"
fi
say ""
say "如需卸载（撤销信任）："
case "$OS" in
  Darwin) say "  sudo security delete-certificate -Z $(openssl x509 -in "$CA_PEM" -noout -fingerprint -sha1 2>/dev/null | sed 's/.*=//; s/://g') /Library/Keychains/System.keychain" ;;
  Linux) say "  sudo rm -f $ANCHOR_DEB $ANCHOR_RHEL && sudo update-ca-certificates || sudo update-ca-trust extract" ;;
esac
exit 0
