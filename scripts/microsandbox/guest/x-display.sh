#!/bin/sh
# X 显示锁 / socket 的清理（start-desktop.sh 与 stop-desktop.sh 共用，也供宿主 selftest 直接 source）。
#
# 为什么要有它：`msb stop` 是硬停，VM 里的 Xvfb 来不及删 `/tmp/.X99-lock`；下一轮恢复时
# Xvfb 会报 "Server is already active for display 99"，桌面永远起不来——首图重试也救不了
# （它等的是 maim，跟 X 起不来是两回事）。
#
# 规则（与验收断言一致）：
#   - lock 里的 PID 还活着且确实是 Xvfb → 真有一台 X 在跑：明确失败（exit 1），绝不起第二套；
#   - PID 已不在、lock 内容不是数字、或 PID 被别的进程复用（/proc 里不是 Xvfb）
#     → 上一轮残留：删掉 lock 与 socket；
#   - 没有 lock 但有 socket → Xvfb 先建 lock 再建 socket，无锁的 socket 一定是残留，删。
#
# 环境变量 ORBITA_X_LOCK_DIR / ORBITA_X_SOCK_DIR 只给宿主 selftest 改落点
# （缺省 /tmp 与 /tmp/.X11-unix，与 X 自己的约定一致）；ORBITA_PROC_DIR 同样只给 selftest
# （缺省 /proc，用来构造「PID 活着但不是 Xvfb」的现场）。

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

# 锁里的 PID 真的属于一台 Xvfb 吗？
#
# 只看 kill -0 不够：硬停后 PID 会被系统的下一个进程复用，而锁还在——那时锁里那串数字
# 指向一台毫不相干的程序，kill -0 说「活着」，于是我们拒绝启动第二套，而实际根本没有 X。
# 桌面就永远起不来，只能人工清锁（2026-12-13 验收记录的 medium）。
#
# 判据：/proc/<pid>/comm 是 Xvfb（内核会把 comm 截到 15 字符，比较前缀即可）；读不到再
# 看 cmdline 里有没有 Xvfb。**没有 /proc 的宿主（非 Linux 上的 selftest）只能信 kill -0**：
# 拿不准时按「活」处理，宁可拒绝也不杀别人的 X。
orbita_pid_is_xvfb() {
  pid="$1"
  proc_root="${ORBITA_PROC_DIR:-/proc}"
  if [ ! -d "$proc_root/$pid" ]; then
    return 0
  fi
  if [ -r "$proc_root/$pid/comm" ]; then
    comm="$(tr -d '[:space:]' <"$proc_root/$pid/comm" 2>/dev/null || true)"
    case "$comm" in
      Xvfb*) return 0 ;;
    esac
    if [ -r "$proc_root/$pid/cmdline" ]; then
      cmd="$(tr '\000' ' ' <"$proc_root/$pid/cmdline" 2>/dev/null || true)"
      case "$cmd" in
        *Xvfb*) return 0 ;;
      esac
    fi
    return 1
  fi
  return 0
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
      if orbita_pid_is_xvfb "$pid"; then
        echo "X display ${display} 已有 Xvfb 在运行（PID ${pid}），拒绝启动第二套" >&2
        exit 1
      fi
      # PID 还活着但不是 Xvfb：内核把这串号给了别的进程，锁是上一轮的残留。
      echo "清理上一轮残留的 X 锁：${lock}（PID ${pid} 被其它进程复用，不是 Xvfb）" >&2
      rm -f "$lock" "$sock"
      return 0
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
