#!/bin/sh
# 收尾：只按 /tmp/orbita-run/*.pid 停自己启动的进程（绝不按进程名杀）；
# 停完把 X 的 lock/socket 一起清掉，别让它们进快照或留给下一轮。
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
. "$SCRIPT_DIR/x-display.sh"
export DISPLAY="${DISPLAY:-:99}"

xvfb_pid="$(tr -d '[:space:]' < /tmp/orbita-run/xvfb.pid 2>/dev/null || true)"
case "$xvfb_pid" in
  "" | *[!0-9]*) xvfb_pid="" ;;
esac

for f in /tmp/orbita-run/*.pid; do
  [ -f "$f" ] || continue
  pid="$(cat "$f" 2>/dev/null || true)"
  case "$pid" in
    ""|*[!0-9]*) continue ;;
  esac
  kill -TERM "$pid" 2>/dev/null || true
done
sleep 1

# Xvfb 没在 1s 内退出（SIGTERM 被忽略 / 卡在 IO）就 KILL：不能把一台活着的 X 留在快照里。
if [ -n "$xvfb_pid" ] && kill -0 "$xvfb_pid" 2>/dev/null; then
  kill -KILL "$xvfb_pid" 2>/dev/null || true
  sleep 0.5
fi

rm -f /tmp/orbita-run/*.pid

# 正常停止后补清锁/socket。放子 shell 里跑：万一锁的 PID 还活着，函数会 exit 1，
# 不能让它把后面的 profile 清理一起打断（真正拒绝起第二套 X 是 start 那边的事）。
# 硬停 VM 时本脚本根本不会跑，那种情况由下次 start 的 stale 清理兜底。
( orbita_clear_stale_x "$DISPLAY" ) ||
  echo "Xvfb 仍在运行，保留 X 锁与 socket（下次 start 会拒绝起第二套）" >&2

# 克隆 profile 的锁不能进快照（Phase 0 实测会让克隆实例的 Chromium 认为 profile 被占用）
rm -rf /tmp/orbita-chrome-profile
rm -rf /tmp/orbita-chrome-*
exit 0
