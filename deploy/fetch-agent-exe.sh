#!/usr/bin/env bash
# =============================================================================
# 从 GitHub Release / CI artifact 取回 Windows 被控端 AnyDoorAgent.exe
#
# 为什么需要：LocalLinkAgent.exe / AnyDoorAgent.exe 是 C# 编译产物，
# 不进 git（.gitignore 忽略 agent/bin/），只能在 Windows 上由 csc.exe 生成。
# CI（.github/workflows/build-agent-windows.yml）每次构建都会产出它，
# 这个脚本负责把它拉到本地 agent/bin/，否则 Windows 端「加入设备」永远 503。
#
# 用法：
#   bash deploy/fetch-agent-exe.sh                 # 取最新 Release 附件
#   bash deploy/fetch-agent-exe.sh --tag v1.2.0    # 取指定 Release
#   bash deploy/fetch-agent-exe.sh --from-ci       # 取最近一次 CI artifact（需 gh 登录）
#   bash deploy/fetch-agent-exe.sh --file <path>   # 从本地文件拷入（手工编译后）
# =============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
DEST_DIR="${REPO_ROOT}/agent/bin"
REPO_SLUG="${ANYDOOR_REPO:-Nita121388/locallink}"
EXE_NAME="AnyDoorAgent.exe"      # 改名后；找不到时回退旧名
LEGACY_NAME="LocalLinkAgent.exe"

MODE="release"; TAG=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --tag) TAG="$2"; shift 2 ;;
    --from-ci) MODE="ci"; shift ;;
    --file) MODE="file"; SRC_FILE="$2"; shift 2 ;;
    -h|--help) sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知参数: $1" >&2; exit 1 ;;
  esac
done

mkdir -p "$DEST_DIR"

if [[ "${MODE}" == "file" ]]; then
  [[ -f "${SRC_FILE}" ]] || { echo "找不到文件: ${SRC_FILE}" >&2; exit 1; }
  cp "${SRC_FILE}" "${DEST_DIR}/${EXE_NAME}"
  echo "✓ 已拷入: ${DEST_DIR}/${EXE_NAME} ($(wc -c < "${DEST_DIR}/${EXE_NAME}") bytes)"
  exit 0
fi

command -v gh >/dev/null 2>&1 || { echo "需要 gh CLI：brew install gh && gh auth login" >&2; exit 1; }

if [[ "${MODE}" == "ci" ]]; then
  echo "==> 从最近一次成功的 CI 构建下载 artifact"
  RUN_ID="$(gh run list --repo "${REPO_SLUG}" --workflow build-agent-windows --status success --limit 1 --json databaseId --jq '.[0].databaseId')"
  [[ -n "${RUN_ID}" ]] || { echo "没找到成功的构建记录" >&2; exit 1; }
  echo "    run: ${RUN_ID}"
  TMP="$(mktemp -d)"
  gh run download "${RUN_ID}" --repo "${REPO_SLUG}" --name LocalLinkAgent-exe --dir "${TMP}"
  FOUND="$(find "${TMP}" -name '*.exe' | head -1)"
  [[ -n "${FOUND}" ]] || { echo "artifact 里没有 exe" >&2; rm -rf "${TMP}"; exit 1; }
  mv "${FOUND}" "${DEST_DIR}/${EXE_NAME}"
  rm -rf "${TMP}"
else
  echo "==> 从 GitHub Release 下载 ${EXE_NAME}"
  if [[ -n "${TAG}" ]]; then
    gh release download "${TAG}" --repo "${REPO_SLUG}" --pattern '*.exe' --dir "${DEST_DIR}" --clobber
  else
    gh release download --repo "${REPO_SLUG}" --pattern '*.exe' --dir "${DEST_DIR}" --clobber
  fi
  # Release 里可能还是旧名
  if [[ ! -f "${DEST_DIR}/${EXE_NAME}" && -f "${DEST_DIR}/${LEGACY_NAME}" ]]; then
    mv "${DEST_DIR}/${LEGACY_NAME}" "${DEST_DIR}/${EXE_NAME}"
  fi
fi

[[ -f "${DEST_DIR}/${EXE_NAME}" ]] || { echo "下载后仍找不到 ${EXE_NAME}" >&2; exit 1; }
SIZE="$(wc -c < "${DEST_DIR}/${EXE_NAME}" | tr -d ' ')"
if [[ "${SIZE}" -lt 10000 ]]; then
  echo "产物异常偏小（${SIZE} bytes），可能不是真正的 exe" >&2
  exit 1
fi
echo "✓ 完成: ${DEST_DIR}/${EXE_NAME} (${SIZE} bytes)"
if command -v shasum >/dev/null 2>&1; then
  echo "  SHA256: $(shasum -a 256 "${DEST_DIR}/${EXE_NAME}" | awk '{print $1}')"
fi
