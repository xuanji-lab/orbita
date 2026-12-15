#!/bin/sh
# 模板制作前的收尾：只按 /tmp/orbita-run/*.pid 停自己启动的进程（绝不按进程名杀）。
set -eu
for f in /tmp/orbita-run/*.pid; do
  [ -f "$f" ] || continue
  pid="$(cat "$f" 2>/dev/null || true)"
  case "$pid" in
    ""|*[!0-9]*) continue ;;
  esac
  kill -TERM "$pid" 2>/dev/null || true
done
sleep 1
rm -f /tmp/orbita-run/*.pid
# 克隆 profile 的锁不能进快照（Phase 0 实测会让克隆实例的 Chromium 认为 profile 被占用）
rm -rf /tmp/orbita-chrome-profile
rm -rf /tmp/orbita-chrome-*
exit 0
