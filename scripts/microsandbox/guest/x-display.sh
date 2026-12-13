#!/bin/sh
# X 显示锁 / socket 的清理（start-desktop.sh 与 stop-desktop.sh 共用，也供宿主 selftest 直接 source）。
#
# 为什么要有它：`msb stop` 是硬停，VM 里的 Xvfb 来不及删 `/tmp/.X99-lock`；下一轮恢复时
# Xvfb 会报 "Server is already active for display 99"，桌面永远起不来——首图重试也救不了
# （它等的是 maim，跟 X 起不来是两回事）。
#
# 规则（与验收断言一致）：
#   - lock 里的 PID 还活着 → 真有一台 X 在跑：明确失败（exit 1），绝不起第二套；
#   - PID 已不在（或 lock 内容不是数字）→ 上一轮残留：删掉 lock 与 socket；
#   - 没有 lock 但有 socket → Xvfb 先建 lock 再建 socket，无锁的 socket 一定是残留，删。
#
# 环境变量 ORBITA_X_LOCK_DIR / ORBITA_X_SOCK_DIR 只给宿主 selftest 改落点
# （缺省 /tmp 与 /tmp/.X11-unix，与 X 自己的约定一致）。

# ":99" / ":99.0" → 99
orbita_x_display_number() {
  d="${1#:}"
  printf '%s' "${d%%.*}"
}

orbita_x_lock_path() {
  printf '%s/.X%s-lock' "${ORBITA_X_LOCK_DIR:-/tmp}" "$(orbita_x_display_number "$1")"
}

orbita_x_socket_path() {
  printf '%s/X%s' "${ORBITA_X_SOCK_DIR:-/tmp/.X11-unix}" "$(orbita_x_display_number "$1")"
}

orbita_clear_stale_x() {
  display="$1"
  lock="$(orbita_x_lock_path "$display")"
  sock="$(orbita_x_socket_path "$display")"
  if [ -e "$lock" ]; then
    # 真实 lock 可能带空白/换行；只留下数字再判断
    pid="$(tr -d '[:space:]' <"$lock" 2>/dev/null || true)"
    case "$pid" in
      "" | *[!0-9]*) pid="" ;;
    esac
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      echo "X display ${display} 已有 Xvfb 在运行（PID ${pid}），拒绝启动第二套" >&2
      exit 1
    fi
    echo "清理上一轮残留的 X 锁：${lock}（PID ${pid:-unknown} 已不在）" >&2
    rm -f "$lock" "$sock"
    return 0
  fi
  if [ -e "$sock" ]; then
    echo "清理上一轮残留的 X socket：${sock}（没有对应锁）" >&2
    rm -f "$sock"
  fi
  return 0
}
