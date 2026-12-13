#!/bin/sh
# Orbita Linux 桌面的启动脚本（模板内 /opt/orbita/start-desktop.sh）。
# 只按自己写的 PID 文件收尾，绝不按进程名杀。
set -eu

export DISPLAY="${DISPLAY:-:99}"
export ORBITA_SESSION_ROOT="${ORBITA_SESSION_ROOT:-/workspace/session}"
mkdir -p "$ORBITA_SESSION_ROOT/upload" "$ORBITA_SESSION_ROOT/downloads"
mkdir -p /tmp/orbita-run

# 显示锁必须在动 pid 文件之前清：live 锁时本脚本要原样退出，不能顺手删掉在跑那套的
# pid 文件（那是 stop-desktop.sh 停进程的唯一依据）。
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
. "$SCRIPT_DIR/x-display.sh"
command -v orbita_clear_stale_x >/dev/null 2>&1 || {
  echo "缺少 $SCRIPT_DIR/x-display.sh（它必须与本脚本同目录）" >&2
  exit 1
}
orbita_clear_stale_x "$DISPLAY"

# 上一轮（同一台实例 stop/start）的 PID 文件与桥 token 先清掉：进程已随 VM 停止消失，
# token 若留着，宿主可能在新桥写好之前读到旧值（health 会 401，启动被误判为失败）。
rm -f /tmp/orbita-run/*.pid /tmp/orbita-run/bridge.token

start() {
  name="$1"
  shift
  "$@" >"/tmp/orbita-run/$name.log" 2>&1 &
  echo $! >"/tmp/orbita-run/$name.pid"
}

# Xvfb
start xvfb Xvfb "$DISPLAY" -screen 0 1280x800x24 -nolisten tcp
sleep 1
# openbox
start openbox openbox
sleep 0.5

# Chromium：先清掉模板里可能残留的 Singleton*（Phase 0 的克隆 profile 锁）
rm -rf /tmp/orbita-chrome-profile
mkdir -p /tmp/orbita-chrome-profile
start chromium chromium \
  --no-sandbox --disable-gpu --disable-dev-shm-usage --no-first-run \
  --remote-debugging-port=9222 \
  --user-data-dir=/tmp/orbita-chrome-profile \
  about:blank
sleep 2

# Viewer：x11vnc + websockify/noVNC（guest 内，宿主经 msb -p 6080 转发）
start x11vnc x11vnc -display "$DISPLAY" -forever -shared -nopw -rfbport 5900 -quiet
sleep 0.5
if [ -d /usr/share/novnc ]; then
  start websockify websockify --web=/usr/share/novnc 6080 127.0.0.1:5900
else
  echo "noVNC is not installed at /usr/share/novnc" >&2
fi

# bridge 最后起（它依赖 X 与 Chromium）。
start bridge python3 /opt/orbita/bridge.py --port 15311 --host 0.0.0.0
sleep 0.5

echo "desktop started (DISPLAY=$DISPLAY)"
