#!/usr/bin/env sh
set -u
FILTER="${LL_APP_FILTER:-}"
OS="$(uname -s)"

echo "=== 系统概览 ==="
echo "主机: $(hostname) | 系统: $OS $(uname -m)"
uptime 2>/dev/null || true

echo ""
echo "=== 磁盘占用 ==="
df -h / 2>/dev/null | tail -n +2 || true

echo ""
if [ -n "$FILTER" ]; then
  echo "=== 匹配进程 ($FILTER) ==="
  ps aux 2>/dev/null | grep -i "$FILTER" | grep -v grep | head -n 20 || echo "  (无匹配进程)"
else
  echo "=== 内存占用 Top 10 进程 ==="
  if [ "$OS" = "Darwin" ]; then
    ps -eo pid,pmem,rss,comm -m 2>/dev/null | head -n 11 || true
  else
    ps -eo pid,pmem,rss,comm --sort=-rss 2>/dev/null | head -n 11 || true
  fi
fi

echo ""
echo "=== 活跃监听端口 ==="
if command -v ss >/dev/null 2>&1; then
  if [ -n "$FILTER" ]; then
    ss -tlnp 2>/dev/null | grep -i "$FILTER" | head -n 15 || echo "  (无匹配端口)"
  else
    ss -tlnp 2>/dev/null | head -n 16 || true
  fi
elif command -v lsof >/dev/null 2>&1; then
  if [ -n "$FILTER" ]; then
    lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | grep -i "$FILTER" | head -n 15 || echo "  (无匹配端口)"
  else
    lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | head -n 16 || true
  fi
fi
