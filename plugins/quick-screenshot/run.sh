#!/usr/bin/env sh
set -eu

if [ -z "${LL_ARTIFACT_DIR:-}" ]; then
  echo "缺少 LL_ARTIFACT_DIR 环境变量" >&2
  exit 2
fi
mkdir -p "$LL_ARTIFACT_DIR"

FMT="${LL_APP_FORMAT:-png}"
if [ "$FMT" != "jpg" ]; then FMT="png"; fi
STAMP="$(date +%Y%m%d-%H%M%S)"
OUT="$LL_ARTIFACT_DIR/screenshot-$STAMP.$FMT"
OS="$(uname -s)"

if [ "$OS" = "Darwin" ]; then
  if [ "$FMT" = "jpg" ]; then
    screencapture -x -t jpg "$OUT"
  else
    screencapture -x -t png "$OUT"
  fi
  if [ ! -s "$OUT" ]; then
    echo "macOS 截屏未生成文件：请确认已在「系统设置 → 隐私与安全性 → 屏幕录制」中授权" >&2
    exit 3
  fi
  SIZE="$(wc -c < "$OUT" | tr -d ' ')"
  echo "CAPTURED|$(basename "$OUT")|macOS|${SIZE} bytes"
  exit 0
fi

# Linux：探测图形会话与可用截屏工具
if [ -n "${WAYLAND_DISPLAY:-}" ] && command -v grim >/dev/null 2>&1; then
  if [ "$FMT" = "jpg" ]; then grim -t jpeg "$OUT"; else grim "$OUT"; fi
elif [ -n "${DISPLAY:-}" ] && command -v scrot >/dev/null 2>&1; then
  scrot "$OUT"
elif [ -n "${DISPLAY:-}" ] && command -v import >/dev/null 2>&1; then
  import -window root "$OUT"
elif [ -n "${DISPLAY:-}" ] && command -v gnome-screenshot >/dev/null 2>&1; then
  gnome-screenshot -f "$OUT"
else
  echo "当前 Linux 设备无活动图形会话（DISPLAY/WAYLAND_DISPLAY 为空）或缺少截屏工具（grim/scrot/import/gnome-screenshot）" >&2
  exit 4
fi

if [ ! -s "$OUT" ]; then
  echo "截屏失败：输出文件为空" >&2
  exit 5
fi
SIZE="$(wc -c < "$OUT" | tr -d ' ')"
echo "CAPTURED|$(basename "$OUT")|Linux|${SIZE} bytes"
