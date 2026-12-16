#!/usr/bin/env python3
"""Orbita Linux guest bridge（PR1 最小实现，stdlib only）。

端点（除 /health 外全部要求 `Authorization: Bearer <token>`）：
  GET  /health                  只回 `{ok, bridge}`（不泄漏桌面/路径/能力细节/服务端 banner）
  GET  /screenshot[?maxWidth=N] PNG + 亮度统计（maim；maxWidth 在 guest 里等比缩小）
  POST /input                   点击 / 双击 / 拖拽 / 滚动 / 按键 / 文字（含非 ASCII 时走剪贴板粘贴）
  GET  /clipboard               读剪贴板（xclip，超过 CLIPBOARD_MAX_CHARS 时如实标 truncated）
  POST /clipboard {text,restore} 写剪贴板，可选写回旧值；超过上限明确拒绝，不静默截断
  GET  /windows                 窗口列表（结构化）
  GET  /browser/targets         Chromium CDP target 列表
  POST /browser/act             navigate / insertText / click / key / screenshot / eval
  POST /cdp                     cdp-* 语义命令（宿主 sandbox_* 走这里）
  GET/PUT /files/<path>         会话根内的受限文件传输（realpath 前缀校验）
  POST /exec                    受限诊断命令（只接受 kill -TERM <pid> 这类）

鉴权：启动时生成一个随机 token，写到 /tmp/orbita-run/bridge.token（0600）；宿主用
`msb exec cat` 读它，之后每个请求都带 Authorization。没有 token 的请求一律 401。
token 不是固定值，换一次启动就换一个。

回执纪律：rc=0 只代表命令退出码；像素动作不会冒充「已生效」，回执里带 delivery=unverifiable。
"""

import argparse
import base64
import hmac
import json
import os
import re
import socket
import struct
import subprocess
import sys
import threading
import time
import urllib.request
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, unquote, parse_qsl

DISPLAY = os.environ.get("DISPLAY") or ":99"
SESSION_ROOT = os.environ.get("ORBITA_SESSION_ROOT", "/workspace/session")
CDP_PORT = int(os.environ.get("ORBITA_CDP_PORT", "9222"))
BRIDGE_VERSION = "0.3.1-p1"
os.environ["DISPLAY"] = DISPLAY

# 剪贴板/输入文本的上限：超过就明确拒绝，不静默截断（旧实现 `run()` 把 stdout 截到 8000，
# 回读崩掉一半内容，POST 还会把一次成功的写入报成失败）。
CLIPBOARD_MAX_CHARS = 200_000
# 剪贴板粘贴后等目标应用真正取走内容的时间（再恢复旧剪贴板，见 paste_text）
PASTE_RESTORE_BASE_S = 0.8

BROWSERS = {}
BROWSER_LOCK = threading.Lock()
TOKEN_FILE = os.environ.get("ORBITA_BRIDGE_TOKEN_FILE", "/tmp/orbita-run/bridge.token")


def run(cmd, timeout=20, input_bytes=None, stdout_limit=8000):
    t0 = time.time()
    try:
        p = subprocess.run(cmd, capture_output=True, timeout=timeout, input=input_bytes)
        return {
            "rc": p.returncode,
            "stdout": p.stdout.decode("utf-8", "replace")[:stdout_limit],
            "stderr": p.stderr.decode("utf-8", "replace")[:4000],
            "ms": int((time.time() - t0) * 1000),
        }
    except subprocess.TimeoutExpired:
        return {"rc": 124, "stdout": "", "stderr": "timeout", "ms": int((time.time() - t0) * 1000)}
    except FileNotFoundError as e:
        return {"rc": 127, "stdout": "", "stderr": str(e), "ms": 0}


def sh(script, timeout=30):
    return run(["/bin/sh", "-c", script], timeout=timeout)


def display_probe():
    """轻量确认 X 真的可用：health 不能只证明「HTTP 起来了」。

    为什么：stop→start 恢复时 Xvfb 可能没起来（stale lock）而 bridge 已在响应；
    宿主若把这种 health 当就绪，就会对着死桌面反复截屏。
    优先 xdpyinfo（x11-utils），其次 xdotool getdisplaygeometry（模板自带）；
    两个工具都不存在时只报 unverified、不判死——不能因为缺工具把老模板挡在门外。
    """
    for tool, cmd in (("xdpyinfo", ["xdpyinfo", "-display", DISPLAY]),
                      ("xdotool", ["xdotool", "getdisplaygeometry"])):
        r = run(cmd, timeout=3)
        if r["rc"] == 127:  # 工具没装：换下一个
            continue
        if r["rc"] == 0:
            return {"ok": True, "tool": tool}
        return {"ok": False, "tool": tool, "rc": r["rc"],
                "detail": (r["stderr"] or r["stdout"]).strip()[:200]}
    return {"ok": True, "tool": None, "unverified": True}


def read_png(path):
    """解出 8-bit 非隔行 PNG：(width, height, channels, rows)。

    只支持光栅灰度 / RGB / 灰度+alpha / RGBA（maim 与 Chromium 出的都是这几种）；
    调色板或 16-bit 直接抛 ValueError，由调用方决定退化成「不缩放」。
    """
    with open(path, "rb") as f:
        data = f.read()
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError("not a png")
    pos = 8
    w = h = bitdepth = colortype = None
    idat = b""
    while pos < len(data):
        (ln,) = struct.unpack(">I", data[pos:pos + 4])
        typ = data[pos + 4:pos + 8]
        body = data[pos + 8:pos + 8 + ln]
        pos += 12 + ln
        if typ == b"IHDR":
            w, h, bitdepth, colortype, comp, filt, inter = struct.unpack(">IIBBBBB", body)
            if inter:
                raise ValueError("interlaced png unsupported")
        elif typ == b"IDAT":
            idat += body
        elif typ == b"IEND":
            break
    raw = zlib.decompress(idat)
    if bitdepth != 8:
        raise ValueError("bitdepth %s unsupported" % bitdepth)
    nch = {0: 1, 2: 3, 4: 2, 6: 4}[colortype]
    stride = w * nch
    prev = bytearray(stride)
    rows = []
    p = 0
    for _y in range(h):
        ft = raw[p]
        p += 1
        line = bytearray(raw[p:p + stride])
        p += stride
        if ft == 1:
            for i in range(nch, stride):
                line[i] = (line[i] + line[i - nch]) & 0xFF
        elif ft == 2:
            for i in range(stride):
                line[i] = (line[i] + prev[i]) & 0xFF
        elif ft == 3:
            for i in range(stride):
                a = line[i - nch] if i >= nch else 0
                line[i] = (line[i] + ((a + prev[i]) >> 1)) & 0xFF
        elif ft == 4:
            for i in range(stride):
                a = line[i - nch] if i >= nch else 0
                b = prev[i]
                c = prev[i - nch] if i >= nch else 0
                pa, pb, pc = abs(b - c), abs(a - c), abs(a + b - 2 * c)
                pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                line[i] = (line[i] + pr) & 0xFF
        prev = line
        rows.append(line)
    return w, h, nch, rows


def png_stats(path):
    w, h, nch, rows = read_png(path)
    stride = w * nch
    vals = []
    for line in rows:
        for i in range(0, stride, nch * 4):
            if nch >= 3:
                lum = (line[i] * 299 + line[i + 1] * 587 + line[i + 2] * 114) // 1000
            else:
                lum = line[i]
            vals.append(lum)
    n = max(1, len(vals))
    return w, h, round(sum(vals) / n, 2), round(sum(1 for v in vals if v > 8) / n, 4)


def write_png(path, w, h, nch, rows):
    """写回 8-bit PNG（filter 0，逐行 zlib）。只给 `png_downscale` 用。"""
    colortype = {1: 0, 2: 4, 3: 2, 4: 6}[nch]
    raw = bytearray()
    for row in rows:
        raw.append(0)
        raw += row

    def chunk(typ, body):
        return (struct.pack(">I", len(body)) + typ + body +
                struct.pack(">I", zlib.crc32(typ + body) & 0xFFFFFFFF))

    ihdr = struct.pack(">IIBBBBB", w, h, 8, colortype, 0, 0, 0)
    data = (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) +
            chunk(b"IDAT", zlib.compress(bytes(raw), 6)) + chunk(b"IEND", b""))
    with open(path, "wb") as f:
        f.write(data)


def png_downscale(path, max_width):
    """把 PNG 等比缩到 `max_width`（最近邻）。

    为什么在 guest 里做：宿主没有图像库（不引新依赖），guest 里也没有 ImageMagick；
    纯 python 逐像素采样一张 1280×800 约 0.5 s，只在模型显式要小图时发生。
    返回 (宽, 高)；不需要缩放 / 格式不支持时返回原尺寸。
    """
    w, h, nch, rows = read_png(path)
    if max_width is None or max_width <= 0 or w <= max_width:
        return w, h
    nw = int(max_width)
    nh = max(1, int(round(h * nw / float(w))))
    xs = [min(w - 1, int(x * w / nw)) * nch for x in range(nw)]
    scaled = []
    for y in range(nh):
        src = rows[min(h - 1, int(y * h / nh))]
        line = bytearray(nw * nch)
        for x, off in enumerate(xs):
            line[x * nch:(x + 1) * nch] = src[off:off + nch]
        scaled.append(line)
    write_png(path, nw, nh, nch, scaled)
    return nw, nh


# ---------- minimal websocket client (CDP) ----------


class WS:
    def __init__(self, url, timeout=15):
        u = urlparse(url)
        self.s = socket.create_connection((u.hostname, u.port or 80), timeout)
        key = base64.b64encode(os.urandom(16)).decode()
        path = u.path + (("?" + u.query) if u.query else "")
        req = (
            "GET %s HTTP/1.1\r\nHost: %s:%s\r\nUpgrade: websocket\r\n"
            "Connection: Upgrade\r\nSec-WebSocket-Key: %s\r\n"
            "Sec-WebSocket-Version: 13\r\n\r\n" % (path, u.hostname, u.port or 80, key)
        )
        self.s.sendall(req.encode())
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = self.s.recv(4096)
            if not chunk:
                raise IOError("ws handshake closed")
            buf += chunk
        if b" 101 " not in buf.split(b"\r\n")[0]:
            raise IOError("ws handshake failed: %s" % buf.split(b"\r\n")[0])

    def send(self, obj):
        payload = json.dumps(obj).encode()
        hdr = bytearray([0x81])
        mask = os.urandom(4)
        n = len(payload)
        if n < 126:
            hdr.append(0x80 | n)
        elif n < 65536:
            hdr.append(0x80 | 126)
            hdr += struct.pack(">H", n)
        else:
            hdr.append(0x80 | 127)
            hdr += struct.pack(">Q", n)
        hdr += mask
        self.s.sendall(bytes(hdr) + bytes(b ^ mask[i % 4] for i, b in enumerate(payload)))

    def _read(self, n):
        buf = b""
        while len(buf) < n:
            chunk = self.s.recv(n - len(buf))
            if not chunk:
                raise IOError("ws closed")
            buf += chunk
        return buf

    def recv(self):
        while True:
            b1, b2 = self._read(2)
            op = b1 & 0x0F
            ln = b2 & 0x7F
            if ln == 126:
                (ln,) = struct.unpack(">H", self._read(2))
            elif ln == 127:
                (ln,) = struct.unpack(">Q", self._read(8))
            data = self._read(ln)
            if op == 1:
                return json.loads(data.decode())
            if op == 8:
                raise IOError("ws close frame")
            if op == 9:
                continue

    def close(self):
        try:
            self.s.close()
        except Exception:
            pass


# ---------- CDP 连接管理 ----------
# objectId 是**会话级**的：`Runtime.evaluate` 拿到的 objectId 只有在同一条 WebSocket 上
# 交给 `DOM.setFileInputFiles` 才有效。旧实现每条命令新开一条 WS，upload 必然报
# `-32000 Could not find object with given id`。这里按 URL 缓存一条连接（同一 URL 加锁
# 串行，避免两个线程的回包互相串号），传输层出错就丢掉缓存重连一次；协议层错误
# （如 -32000）不重连，直接把错误交给调用方。
CONNECTIONS = {}
CONNECTIONS_LOCK = threading.Lock()


class CdpConnection:
    def __init__(self, url, timeout=20):
        self.url = url
        self.ws = WS(url, timeout=timeout)
        self.lock = threading.Lock()
        self.seq = 0
        self.last_used = time.time()

    def command(self, method, params=None, timeout=20):
        with self.lock:
            self.last_used = time.time()
            self.seq += 1
            mid = self.seq
            self.ws.s.settimeout(timeout)
            self.ws.send({"id": mid, "method": method, "params": params or {}})
            deadline = time.time() + timeout
            while time.time() < deadline:
                m = self.ws.recv()
                if m.get("id") != mid:
                    continue  # 事件或别的命令的回包，丢掉
                if "error" in m:
                    raise RuntimeError(str(m["error"]))
                return m.get("result", {})
            raise IOError("cdp timeout: %s" % method)

    def close(self):
        self.ws.close()


def cdp_connection(url, timeout=20):
    with CONNECTIONS_LOCK:
        conn = CONNECTIONS.get(url)
        if conn is None:
            conn = CdpConnection(url, timeout=timeout)
            CONNECTIONS[url] = conn
        return conn


def drop_connection(url, conn):
    with CONNECTIONS_LOCK:
        if CONNECTIONS.get(url) is conn:
            CONNECTIONS.pop(url, None)
    conn.close()


def cdp(ws_url, method, params=None, timeout=20):
    """在**同一条缓存连接**上发一条 CDP 命令（objectId 因此可以跨命令复用）。"""
    conn = cdp_connection(ws_url, timeout)
    if time.time() - conn.last_used > 60:
        # 空闲太久（浏览器可能重启过）：旧 socket 大概率已死，直接换一条，
        # 免得每个用户在长时间停手后第一次操作都白失败一次。
        drop_connection(ws_url, conn)
        conn = cdp_connection(ws_url, timeout)
    try:
        return conn.command(method, params, timeout)
    except RuntimeError:
        raise  # 协议层错误：连接本身没坏，别重连掩盖原因
    except Exception:
        drop_connection(ws_url, conn)
        raise


def cdp_targets(port=None):
    port = port or CDP_PORT
    with urllib.request.urlopen("http://127.0.0.1:%d/json/list" % port, timeout=10) as r:
        return json.loads(r.read().decode())


def page_targets(port=None):
    return [t for t in cdp_targets(port) if t.get("type") == "page"]


# 会话的「当前标签页」。`/json/list` 的**顺序会变**、也没有 focus 字段（验收报告 F3）：
# 旧实现每次命令都拿列表第一个 page，多标签时会把 upload / extract 打到另一个标签上。
# 这里按「显式 switch 记住的 target id → 页面自报 visible 的那个 → 列表第一个」取。
ACTIVE_TARGETS = {}
ACTIVE_LOCK = threading.Lock()
# 每个会话见过哪些 target、按什么顺序（`/json/list` 的顺序会变，模型按 index 切换时不稳）。
TAB_ORDER = {}


def ordered_targets(session, targets):
    """按「本会话第一次见到」的顺序排列 target：已存在的标签索引不因列表重排而变。"""
    ids = [t.get("id") for t in targets]
    with ACTIVE_LOCK:
        order = TAB_ORDER.setdefault(session, [])
        order[:] = [item for item in order if item in ids]
        for item in ids:
            if item not in order:
                order.append(item)
        ranked = list(order)
    return sorted(targets, key=lambda t: ranked.index(t.get("id")) if t.get("id") in ranked else len(ranked))


def remember_active(session, target_id):
    if not isinstance(target_id, str) or target_id == "":
        return
    with ACTIVE_LOCK:
        ACTIVE_TARGETS[session] = target_id


def tracked_active(session):
    with ACTIVE_LOCK:
        return ACTIVE_TARGETS.get(session)


def visible_target(targets):
    """哪个 page target 现在是可见的（后台标签 document.visibilityState = hidden）。"""
    for t in targets:
        ws = t.get("webSocketDebuggerUrl")
        if not isinstance(ws, str) or ws == "":
            continue
        try:
            if js_eval(ws, "document.visibilityState") == "visible":
                return t
        except Exception:
            continue
    return None


def browser_ws(port=None):
    """browser-level target 的 WebSocket（`/json/version` 的 webSocketDebuggerUrl）。"""
    port = port or CDP_PORT
    with urllib.request.urlopen("http://127.0.0.1:%d/json/version" % port, timeout=10) as r:
        info = json.loads(r.read().decode())
    url = info.get("webSocketDebuggerUrl")
    if not isinstance(url, str) or url == "":
        raise RuntimeError("/json/version 没有给出 webSocketDebuggerUrl")
    u = urlparse(url)
    # Chromium 常把主机写成 localhost；本机可能先解析到 ::1，而它只监听 127.0.0.1。
    host = u.hostname or "127.0.0.1"
    if host in ("localhost", "0.0.0.0", "::1", "[::1]"):
        host = "127.0.0.1"
    path = u.path + (("?" + u.query) if u.query else "")
    return "ws://%s:%s%s" % (host, u.port or CDP_PORT, path)


def session_browser(session):
    with BROWSER_LOCK:
        entry = BROWSERS.get(session)
        if entry is not None and entry.get("port"):
            try:
                urllib.request.urlopen("http://127.0.0.1:%d/json/version" % entry["port"], timeout=2).read()
                return entry
            except Exception:
                BROWSERS.pop(session, None)
        if session == "default":
            try:
                urllib.request.urlopen("http://127.0.0.1:%d/json/version" % CDP_PORT, timeout=2).read()
                BROWSERS[session] = {"port": CDP_PORT, "managed": False}
                return BROWSERS[session]
            except Exception:
                pass
        return None


def start_browser(session, fields):
    with BROWSER_LOCK:
        browser = fields.get("browser") if isinstance(fields.get("browser"), str) else "chromium"
        if browser in ("edge", "auto", "chrome"):
            browser = "chromium"
        safe = re.sub(r"[^A-Za-z0-9_.-]", "_", session or "default")
        profile = "/tmp/orbita-chrome-%s" % safe
        os.makedirs(profile, exist_ok=True)
        for name in ("SingletonLock", "SingletonSocket", "SingletonCookie"):
            try:
                os.unlink(os.path.join(profile, name))
            except OSError:
                pass
        argc = ["chromium", "--no-sandbox", "--disable-gpu", "--no-first-run",
                "--remote-debugging-port=0", "--user-data-dir=%s" % profile,
                fields.get("url") or "about:blank"]
        proc = subprocess.Popen(argc, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                start_new_session=True)
        port_file = os.path.join(profile, "DevToolsActivePort")
        deadline = time.time() + 20
        port = 0
        while time.time() < deadline:
            try:
                with open(port_file, "r") as f:
                    port = int(f.readline().strip())
                break
            except Exception:
                time.sleep(0.2)
        if port == 0:
            try:
                proc.terminate()
            except Exception:
                pass
            raise RuntimeError("chromium 没有写出 DevToolsActivePort")
        BROWSERS[session] = {"port": port, "managed": True, "pid": proc.pid, "profile": profile}
        return BROWSERS[session]


def stop_browser(session):
    with BROWSER_LOCK:
        entry = BROWSERS.pop(session, None)
    if not entry:
        return {"ok": True, "stopped": False}
    if entry.get("managed") and entry.get("pid"):
        try:
            os.kill(entry["pid"], 15)
        except OSError:
            pass
    return {"ok": True, "stopped": True, "pid": entry.get("pid")}


# ---------- CDP semantic commands ----------


def browser_entry(session):
    entry = session_browser(session)
    if entry is None:
        raise RuntimeError("browser is not running; call cdp-start or sandbox_navigate first")
    return entry


def resolve_target(session):
    """这个会话当前该操作哪个 page target（并把它记下来给后续命令用）。"""
    entry = browser_entry(session)
    targets = page_targets(entry["port"])
    if not targets:
        raise RuntimeError("no page target")
    tracked = tracked_active(session)
    if tracked is not None:
        for t in targets:
            if t.get("id") == tracked:
                return entry, t
    target = visible_target(targets) or targets[0]
    remember_active(session, target.get("id"))
    return entry, target


def page_ws(session):
    entry, target = resolve_target(session)
    return entry, target, target.get("webSocketDebuggerUrl")


def js_eval(ws, expression):
    reply = cdp(ws, "Runtime.evaluate", {"expression": expression, "returnByValue": True})
    return reply.get("result", {}).get("value")


def cdp_nav(session, fields):
    started = time.time()
    entry, _target, ws = page_ws(session)
    url = fields.get("url") or "about:blank"
    timeout_ms = int(fields.get("timeoutMs") or 30000)
    warning = ""
    try:
        cdp(ws, "Page.navigate", {"url": url}, timeout=max(5, timeout_ms / 1000.0))
    except Exception as e:
        warning = "navigate returned: %s" % e
    deadline = time.time() + timeout_ms / 1000.0
    title = ""
    while time.time() < deadline:
        try:
            state = js_eval(ws, "document.readyState")
            title = js_eval(ws, "document.title") or ""
            if state in ("interactive", "complete"):
                break
        except Exception:
            pass
        time.sleep(0.2)
    return {"ok": True, "url": js_eval(ws, "location.href") or url, "title": title,
            "ms": int((time.time() - started) * 1000), "warning": warning}


OBSERVE_JS = r"""
(() => {
  const sel = 'a,button,input,textarea,select,[role=button],[role=link],[role=checkbox],[contenteditable=true]';
  const all = Array.from(document.querySelectorAll(sel));
  const max = %d;
  const els = all.slice(0, max);
  els.forEach((e, i) => e.setAttribute('data-orbita-ref', String(i)));
  const items = els.map((e) => {
    const r = e.getBoundingClientRect();
    const editable = e.tagName === 'INPUT' || e.tagName === 'TEXTAREA' || e.tagName === 'SELECT' || e.isContentEditable;
    const type = (e.type || '').toLowerCase();
    const ac = (e.getAttribute('autocomplete') || '').toLowerCase();
    // 密码框 / 一次性验证码的值一律不读（验收报告 medium：observe 曾把密码回显给模型）。
    const sensitive = type === 'password' || ac.includes('one-time-code');
    const label = sensitive
      ? (e.getAttribute('aria-label') || e.getAttribute('placeholder') || '')
      : (e.getAttribute('aria-label') || e.getAttribute('placeholder') || e.innerText || e.value || '');
    let text = label.trim();
    if (text.length > 80) text = text.slice(0, 80);
    return {
      selector: '[data-orbita-ref="' + e.getAttribute('data-orbita-ref') + '"]',
      tag: e.tagName.toLowerCase() + (e.type ? '[' + e.type + ']' : ''),
      text: text,
      sensitive: sensitive,
      x: Math.round(r.left + r.width / 2),
      y: Math.round(r.top + r.height / 2),
      role: (e.getAttribute('role') || '').toLowerCase(),
      editable: editable
    };
  });
  return {elements: items, total: all.length};
})()
"""


def cdp_observe(session, fields):
    _entry, _target, ws = page_ws(session)
    max_elements = int(fields.get("maxElements") or 120)
    data = js_eval(ws, OBSERVE_JS % max_elements) or {}
    body = js_eval(ws, "document.body ? document.body.innerText : ''") or ""
    return {"ok": True, "url": js_eval(ws, "location.href") or "",
            "title": js_eval(ws, "document.title") or "",
            "text": body[:20000], "totalTextLength": len(body),
            "truncated": len(body) > 20000,
            "elements": data.get("elements", []), "total": data.get("total", 0)}


def cdp_click(session, fields):
    _entry, _target, ws = page_ws(session)
    selector = fields.get("selector") or ""
    if not selector:
        raise RuntimeError("selector required")
    data = js_eval(ws, r"""
      (() => {
        const e = document.querySelector(%s);
        if (!e) return null;
        e.scrollIntoView({block: 'center', inline: 'center'});
        const r = e.getBoundingClientRect();
        const type = (e.type || '').toLowerCase();
        const ac = (e.getAttribute('autocomplete') || '').toLowerCase();
        // 密码框 / 一次性验证码：只取可让人认出来的标签，绝不读 value（旧版把 value 原样回给模型）。
        const sensitive = type === 'password' || ac.includes('one-time-code');
        const label = sensitive
          ? (e.getAttribute('aria-label') || e.getAttribute('placeholder') || '')
          : (e.innerText || e.value || '');
        return {x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2),
                tag: e.tagName.toLowerCase() + (e.type ? '[' + type + ']' : ''),
                text: label.trim().slice(0, 80), sensitive: sensitive,
                url: location.href};
      })()
    """ % json.dumps(selector))
    if not data:
        raise RuntimeError("selector not found: %s" % selector)
    x, y = data["x"], data["y"]
    for typ in ("mousePressed", "mouseReleased"):
        cdp(ws, "Input.dispatchMouseEvent", {"type": typ, "x": x, "y": y, "button": "left", "clickCount": 1})
    return dict(data, ok=True)


def cdp_type(session, fields):
    _entry, _target, ws = page_ws(session)
    selector = fields.get("selector") or ""
    text = fields.get("text") or ""
    clear = fields.get("clear") is not False
    if not selector:
        raise RuntimeError("selector required")
    focused = js_eval(ws, r"""
      (() => {
        const e = document.querySelector(%s);
        if (!e) return null;
        const type = (e.type || '').toLowerCase();
        const ac = (e.getAttribute('autocomplete') || '').toLowerCase();
        // 密码框 / 一次性验证码：硬拒（不聚焦、不插入文本）。
        // 沙箱本身没有登录态，凭据只能由用户自己在沙箱窗口里输入。
        if (type === 'password' || ac.includes('one-time-code')) {
          return {blocked: true, type: type || 'password'};
        }
        e.focus();
        if (%s) {
          if ('value' in e) e.value = '';
          else if (e.isContentEditable) e.innerText = '';
        }
        return {blocked: false, tag: e.tagName.toLowerCase()};
      })()
    """ % (json.dumps(selector), "true" if clear else "false"))
    if focused is None:
        raise RuntimeError("selector not found: %s" % selector)
    if focused.get("blocked"):
        raise RuntimeError(
            "拒绝往密码框 / 一次性验证码里打字（type=%s）：凭据只能由用户自己在沙箱窗口里输入；"
            "需要提示用户时用 sandbox_screenshot 说明位置，不要代替用户输入" % focused.get("type"))
    cdp(ws, "Input.insertText", {"text": text})
    submitted = False
    if fields.get("submit") is True:
        for typ in ("keyDown", "keyUp"):
            cdp(ws, "Input.dispatchKeyEvent", {"type": typ, "key": "Enter", "code": "Enter",
                                               "windowsVirtualKeyCode": 13, "nativeVirtualKeyCode": 13})
        submitted = True
    field_chars = js_eval(ws, r"""
      (() => { const e = document.querySelector(%s); return e ? ((e.value !== undefined ? e.value : e.innerText) || '').length : 0; })()
    """ % json.dumps(selector))
    return {"ok": True, "chars": len(text), "fieldChars": field_chars or 0, "submitted": submitted}


def cdp_extract(session, fields):
    _entry, _target, ws = page_ws(session)
    selector = fields.get("selector")
    if selector:
        body = js_eval(ws, r"""
          (() => { const e = document.querySelector(%s); return e ? (e.innerText || e.textContent || '') : ''; })()
        """ % json.dumps(selector)) or ""
        warning = "" if body else "selector matched nothing"
    else:
        body = js_eval(ws, "document.body ? document.body.innerText : ''") or ""
        warning = ""
    total = len(body)
    return {"ok": True, "text": body[:20000], "totalLength": total,
            "truncated": total > 20000, "warning": warning,
            "url": js_eval(ws, "location.href") or "", "title": js_eval(ws, "document.title") or ""}


def cdp_wait(session, fields):
    started = time.time()
    _entry, _target, ws = page_ws(session)
    selector = fields.get("selector")
    if selector is None:
        ms = min(10000, max(0, int(fields.get("ms") or 1000)))
        time.sleep(ms / 1000.0)
        return {"ok": True, "appeared": True, "waitedMs": ms}
    timeout_ms = min(15000, max(250, int(fields.get("timeoutMs") or 8000)))
    deadline = time.time() + timeout_ms / 1000.0
    appeared = False
    while time.time() < deadline:
        try:
            if js_eval(ws, "!!document.querySelector(%s)" % json.dumps(selector)):
                appeared = True
                break
        except Exception:
            pass
        time.sleep(0.2)
    return {"ok": True, "appeared": appeared, "waitedMs": int((time.time() - started) * 1000)}


MASK_STAMP = "data-orbita-mask"

# 截图前的密码框遮罩（等价于 Windows 桥的 CdpShotMask）：在页面里给每个密码 / OTP 字段盖一块
# 不透明 overlay，截完再拆掉。只盖**能继继的帧**（主文档 + 同源 iframe）；跨源 iframe
# 读不到 contentDocument，如实记进 maskMissing，由宿主回执告诉模型「那一块不可信」。
MASK_JS = r"""
(() => {
  const label = %s;
  const STAMP = 'data-orbita-mask';
  const res = {fieldsCovered: 0, framesChecked: 0, framesCovered: 0, missing: []};
  function cover(doc, url) {
    res.framesChecked += 1;
    let nodes = [];
    try {
      nodes = Array.from(doc.querySelectorAll('input[type=password], input[autocomplete]'));
    } catch (e) {
      res.missing.push(String(url) + ' — query failed');
      return;
    }
    const view = doc.defaultView || window;
    let covered = 0;
    for (const el of nodes.slice(0, 40)) {
      const t = (el.getAttribute('type') || '').toLowerCase();
      const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
      if (t !== 'password' && !ac.includes('one-time-code')) continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      if (r.bottom < 0 || r.top > (view.innerHeight || 0)) continue;
      const box = doc.createElement('div');
      box.setAttribute(STAMP, '1');
      box.setAttribute('style', 'position:fixed;left:' + r.left + 'px;top:' + r.top + 'px;width:' +
        r.width + 'px;height:' + r.height + 'px;background:#111;color:#fff;z-index:2147483647;' +
        'pointer-events:none;font:11px/1.4 sans-serif;display:flex;align-items:center;' +
        'justify-content:center;overflow:hidden;');
      box.textContent = label;
      (doc.body || doc.documentElement).appendChild(box);
      covered += 1;
    }
    res.fieldsCovered += covered;
    res.framesCovered += 1;
  }
  try { cover(document, location.href); } catch (e) { res.missing.push('main — ' + e); }
  let frames = [];
  try { frames = Array.from(document.querySelectorAll('iframe')); } catch (e) { frames = []; }
  for (const f of frames.slice(0, 8)) {
    const src = f.src || 'iframe';
    let d = null;
    try { d = f.contentDocument; } catch (e) { d = null; }
    if (!d) { res.missing.push(src + ' — cross-origin (not reachable from the page)'); continue; }
    cover(d, src);
  }
  return res;
})()
"""

MASK_CLEANUP_JS = r"""
(() => {
  let n = 0;
  function strip(doc) {
    try { doc.querySelectorAll('[data-orbita-mask]').forEach((e) => { e.remove(); n += 1; }); } catch (e) {}
  }
  strip(document);
  let frames = [];
  try { frames = Array.from(document.querySelectorAll('iframe')); } catch (e) { frames = []; }
  for (const f of frames) {
    try { if (f.contentDocument) strip(f.contentDocument); } catch (e) {}
  }
  return n;
})()
"""


def cdp_shot(session, fields):
    """页面截图：先遮密码框、再截（可缩），最后拆遮罩。

    回执带 `maskFieldsCovered / maskFramesChecked / maskFramesCovered / maskMissing`；
    遮罩自身抛错时仍然出图，但只给 `maskError`（framesChecked=0），宿主会说「这张图没检查过」。
    """
    _entry, _target, ws = page_ws(session)
    fmt = fields.get("format") or "jpeg"
    if fmt not in ("jpeg", "png"):
        fmt = "jpeg"
    params = {"format": fmt}
    if fmt == "jpeg":
        params["quality"] = 80
    metrics = cdp(ws, "Page.getLayoutMetrics", {})
    viewport = metrics.get("cssVisualViewport") or metrics.get("visualViewport") or {}
    native_w = int(viewport.get("clientWidth") or js_eval(ws, "window.innerWidth") or 1280)
    native_h = int(viewport.get("clientHeight") or js_eval(ws, "window.innerHeight") or 800)
    max_width = fields.get("maxWidth")
    max_width = int(max_width) if isinstance(max_width, (int, float)) else None
    width, height = native_w, native_h
    if max_width is not None and max_width > 0 and native_w > max_width:
        scale = max_width / float(native_w)
        params["clip"] = {"x": 0, "y": 0, "width": native_w, "height": native_h, "scale": scale}
        width = max(1, int(round(native_w * scale)))
        height = max(1, int(round(native_h * scale)))

    label = fields.get("maskLabel")
    if not isinstance(label, str) or label.strip() == "":
        label = "Masked"
    mask = None
    mask_error = None
    try:
        mask = js_eval(ws, MASK_JS % json.dumps(label))
    except Exception as e:
        mask_error = "%s: %s" % (type(e).__name__, e)
    try:
        if mask is not None:
            # 给浏览器一帧把 overlay 真正画上去（不睡的话截图可能拍到未渲染的新 DOM）
            time.sleep(0.15)
        reply = cdp(ws, "Page.captureScreenshot", params, timeout=30)
    finally:
        if mask is not None:
            try:
                js_eval(ws, MASK_CLEANUP_JS)
            except Exception:
                pass
    data = reply.get("data", "")
    resp = {"ok": True, "jpeg_b64": data, "format": fmt,
            "width": width, "height": height,
            "nativeWidth": native_w, "nativeHeight": native_h,
            "url": js_eval(ws, "location.href") or "", "title": js_eval(ws, "document.title") or ""}
    if isinstance(mask, dict):
        missing = mask.get("missing") if isinstance(mask.get("missing"), list) else []
        resp.update({
            "maskFieldsCovered": int(mask.get("fieldsCovered") or 0),
            "maskFramesChecked": int(mask.get("framesChecked") or 0),
            "maskFramesCovered": int(mask.get("framesCovered") or 0),
            "maskMissing": [str(item)[:160] for item in missing[:8]],
            "maskMissingTotal": len(missing),
        })
    elif mask_error is not None:
        resp.update({"maskFieldsCovered": 0, "maskFramesChecked": 0, "maskFramesCovered": 0,
                     "maskMissing": [], "maskMissingTotal": 0, "maskError": mask_error[:200]})
    return resp


def cdp_tabs(session, fields):
    entry = browser_entry(session)
    op = fields.get("op") or "list"
    targets = ordered_targets(session, page_targets(entry["port"]))
    if op == "switch":
        try:
            index = int(fields.get("index") or 0)
        except (TypeError, ValueError):
            index = -1
        if not 0 <= index < len(targets):
            return {"ok": False,
                    "error": "index 越界：现在有 %d 个标签页（0..%d），收到 %r"
                             % (len(targets), max(0, len(targets) - 1), fields.get("index"))}
        cdp(page_ws(session)[2], "Target.activateTarget", {"targetId": targets[index].get("id")})
        remember_active(session, targets[index].get("id"))
        time.sleep(0.2)
        targets = ordered_targets(session, page_targets(entry["port"]))
    elif op != "list":
        return {"ok": False, "error": "unsupported tabs op %r" % op}

    active = None
    probe = visible_target(targets)
    if probe is not None:
        active = probe.get("id")
        remember_active(session, active)
    else:
        active = tracked_active(session)
        if not any(t.get("id") == active for t in targets):
            active = targets[0].get("id") if targets else None
            remember_active(session, active)

    tabs = []
    active_index = None
    for i, t in enumerate(targets):
        is_active = t.get("id") == active
        if is_active:
            active_index = i
        tabs.append({"index": i, "id": t.get("id"), "title": t.get("title", ""),
                     "url": t.get("url", ""), "active": is_active})
    return {"ok": True, "tabs": tabs, "count": len(tabs),
            "active": active_index if active_index is not None else 0,
            "activeId": active, "op": op}


def session_file(rel):
    """把 `/files/*` 风格的相对/绝对路径钉在会话根里（realpath 前缀校验）。"""
    root = os.path.realpath(SESSION_ROOT)
    full = os.path.realpath(os.path.join(root, rel))
    if not (full == root or full.startswith(root + os.sep)):
        raise PermissionError("path escape")
    return full


def cdp_upload(session, fields):
    """宿主已用 PUT /files 把字节放进 upload/；这里让页面里的 <input type=file> 读它。"""
    selector = fields.get("selector") or ""
    path = fields.get("path") or ""
    if path == "":
        raise RuntimeError("path required")
    full = session_file(path)
    if not os.path.isfile(full):
        raise RuntimeError("upload file not found inside the session root")
    _entry, _target, ws = page_ws(session)
    # 同一个 ws 上先取 objectId 再 setFileInputFiles：objectId 不能跨连接。
    node = cdp(ws, "Runtime.evaluate",
               {"expression": "document.querySelector(%s)" % json.dumps(selector)}).get("result") or {}
    object_id = node.get("objectId")
    if not object_id:
        raise RuntimeError("selector not found: %s" % selector)
    cdp(ws, "DOM.setFileInputFiles", {"files": [full], "objectId": object_id})
    names = js_eval(ws, r"""
      (() => { const e = document.querySelector(%s);
               return e && e.files ? Array.from(e.files).map((f) => f.name) : []; })()
    """ % json.dumps(selector)) or []
    if not names:
        # 回执如实：页面没接住文件就不能说成功。
        raise RuntimeError("file input did not accept the file: %s" % full)
    return {"ok": True, "path": full, "files": names,
            "fileName": names[0] if names else os.path.basename(full)}


def cdp_download(session, fields):
    """点一个下载链接，等文件落进 downloads/<label>/，回文件名清单（宿主再逐个 GET 走）。

    `Browser.setDownloadBehavior` 必须发给 **browser-level** target：发在 page target 上会被
    接受但不生效（实测文件落 guest 的 /root/Downloads，downloadPath 为空）。downloadPath 是
    `session_file()` 校验过的 realpath，所以一定在会话根内、一定是绝对路径。
    """
    selector = fields.get("selector") or ""
    target = fields.get("dir") or ""
    if target == "":
        raise RuntimeError("dir required")
    full = session_file(target)
    os.makedirs(full, exist_ok=True)
    entry, _target, ws = page_ws(session)
    wait_ms = int(fields.get("timeoutMs") or 30000)
    wait_s = min(30.0, max(1.0, wait_ms / 1000.0))
    cdp(browser_ws(entry["port"]), "Browser.setDownloadBehavior",
        {"behavior": "allow", "downloadPath": full, "eventsEnabled": True}, timeout=15)
    before = set(os.listdir(full))
    started = time.time()
    if selector != "":
        clicked = js_eval(ws, r"""
          (() => { const e = document.querySelector(%s); if (!e) return false; e.click(); return true; })()
        """ % json.dumps(selector))
        if clicked is not True:
            raise RuntimeError("selector not found: %s" % selector)
    deadline = started + wait_s
    files = []
    stable = {}
    while time.time() < deadline:
        current = {}
        for name in os.listdir(full):
            if name in before or name.endswith(".crdownload"):
                continue
            path = os.path.join(full, name)
            if os.path.isfile(path):
                current[name] = os.path.getsize(path)
        if current:
            files = sorted(current)
            if current == stable and all(size > 0 for size in current.values()):
                break
            stable = current
        time.sleep(0.4)
    return {"ok": True, "dir": full, "downloadPath": full, "files": files,
            "waitedMs": int((time.time() - started) * 1000),
            "timedOut": len(files) == 0}


def cdp_command(session, command, fields):
    if command == "cdp-start":
        entry = session_browser(session) or start_browser(session, fields)
        return {"ok": True, "running": True, "browser": "chromium", "port": entry["port"]}
    if command == "cdp-stop":
        return stop_browser(session)
    if command == "cdp-status":
        entry = session_browser(session)
        if entry is None:
            return {"ok": True, "running": False, "sessions": []}
        targets = [t for t in cdp_targets(entry["port"]) if t.get("type") == "page"]
        return {"ok": True, "running": True, "port": entry["port"],
                "sessions": [{"session": session, "running": True, "port": entry["port"]}],
                "targets": [{"id": t.get("id"), "title": t.get("title", ""), "url": t.get("url", "")}
                            for t in targets]}
    if command == "cdp-nav":
        return cdp_nav(session, fields)
    if command == "cdp-observe":
        return cdp_observe(session, fields)
    if command == "cdp-click":
        return cdp_click(session, fields)
    if command == "cdp-type":
        return cdp_type(session, fields)
    if command == "cdp-extract":
        return cdp_extract(session, fields)
    if command == "cdp-wait":
        return cdp_wait(session, fields)
    if command == "cdp-shot":
        return cdp_shot(session, fields)
    if command == "cdp-tabs":
        return cdp_tabs(session, fields)
    if command == "cdp-upload":
        return cdp_upload(session, fields)
    if command == "cdp-download":
        return cdp_download(session, fields)
    return {"ok": False, "error": "unknown cdp command: %s" % command}


# ---------- HTTP ----------


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    # 不回默认的 `BaseHTTP/0.6 Python/3.x` banner（验收报告 low：/health 不该泄漏服务端版本）
    server_version = "orbita-bridge"
    sys_version = ""

    def version_string(self):
        return self.server_version

    def log_message(self, fmt, *a):
        sys.stderr.write("[bridge] %s\n" % (fmt % a))

    def _json(self, obj, code=200, close=False):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        if close:
            self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(n) if n else b""

    def _drain_body(self):
        """把不准备消费的请求体读掉丢弃。

        keep-alive 下拒绝一个带体的请求（如 PUT 路径逃逸）却不读体，剩下的字节会被
        当成下一个请求的起始行，同一条连接上的下一个请求直接变成 501。
        """
        n = int(self.headers.get("Content-Length") or 0)
        while n > 0:
            chunk = self.rfile.read(min(65536, n))
            if not chunk:
                break
            n -= len(chunk)

    def _authorized(self):
        expected = getattr(self.server, "token", "")
        header = self.headers.get("Authorization") or ""
        if expected == "" or not header.startswith("Bearer "):
            return False
        return hmac.compare_digest(header[len("Bearer "):].strip(), expected)

    def _unauthorized(self):
        # 401 时不读请求体：keep-alive 下没读掉的字节会让下一个请求解错（501）。
        # 直接关连接，让客户端重连。
        self.close_connection = True
        return self._json({"ok": False, "error": "unauthorized"}, 401, close=True)

    def do_GET(self):
        u = urlparse(self.path)
        p = u.path
        if p == "/health":
            # 唯一不需要 token 的端点：只回「桥起来了没有」与版本。
            # 不带宽屏信息（工具名 / rc / 路径）：验收报告 low 发现。
            probe = display_probe()
            status = 200 if probe["ok"] else 503
            return self._json({"ok": probe["ok"], "bridge": BRIDGE_VERSION}, status)
        if not self._authorized():
            return self._unauthorized()
        try:
            if p == "/screenshot":
                tmp = "/tmp/orbita-shot.png"
                r = run(["maim", "-u", "--format=png", tmp], timeout=30)
                if r["rc"] != 0 or not os.path.exists(tmp):
                    return self._json({"ok": False, "error": "maim failed", "detail": r}, 500)
                # 先算亮度统计（原生分辨率），再按 maxWidth 缩小要交出去的字节：
                # 模型看到的尺寸变小、坐标仍按 nativeWidth/Height 换算。
                w, h, mean, ratio = png_stats(tmp)
                payload_w, payload_h = w, h
                query = dict(parse_qsl(u.query))
                max_width = query.get("maxWidth")
                if isinstance(max_width, str) and max_width.isdigit() and int(max_width) > 0:
                    try:
                        payload_w, payload_h = png_downscale(tmp, int(max_width))
                    except Exception as e:
                        sys.stderr.write("[bridge] 截图缩放失败（按原尺寸回）：%s\n" % e)
                b64 = base64.b64encode(open(tmp, "rb").read()).decode()
                return self._json({"ok": True, "width": payload_w, "height": payload_h,
                                   "nativeWidth": w, "nativeHeight": h,
                                   "mean_luma": mean, "nonblack_ratio": ratio,
                                   "png_b64": b64, "maim": r})
            if p == "/clipboard":
                # 不再用 run() 的 8000 字符 cap：那会把完整写入报成失败（验收报告 LOW-2）。
                r = run(["xclip", "-selection", "clipboard", "-o"], timeout=10,
                        stdout_limit=CLIPBOARD_MAX_CHARS + 1)
                text = r["stdout"]
                truncated = len(text) > CLIPBOARD_MAX_CHARS
                return self._json({"ok": r["rc"] == 0, "text": text[:CLIPBOARD_MAX_CHARS],
                                   "totalLength": len(text), "truncated": truncated,
                                   "probe": {k: r[k] for k in ("rc", "ms")}})
            if p == "/windows":
                return self._json({"ok": True, "windows": list_windows()})
            if p == "/browser/targets":
                return self._json({"ok": True, "targets": cdp_targets()})
            if p.startswith("/files/"):
                rel = unquote(p[len("/files/"):])
                full = os.path.realpath(os.path.join(SESSION_ROOT, rel))
                root = os.path.realpath(SESSION_ROOT)
                if not (full == root or full.startswith(root + os.sep)):
                    return self._json({"ok": False, "error": "path escape"}, 403)
                if not os.path.isfile(full):
                    return self._json({"ok": False, "error": "not found"}, 404)
                data = open(full, "rb").read()
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return
            return self._json({"ok": False, "error": "unknown endpoint", "path": p}, 404)
        except Exception as e:
            return self._json({"ok": False, "error": "%s: %s" % (type(e).__name__, e)}, 500)

    def do_PUT(self):
        if not self._authorized():
            return self._unauthorized()
        u = urlparse(self.path)
        if not u.path.startswith("/files/"):
            self._drain_body()
            return self._json({"ok": False, "error": "unknown endpoint"}, 404)
        rel = unquote(u.path[len("/files/"):])
        root = os.path.realpath(SESSION_ROOT)
        full = os.path.realpath(os.path.join(root, rel))
        if not (full == root or full.startswith(root + os.sep)):
            self._drain_body()
            return self._json({"ok": False, "error": "path escape"}, 403)
        data = self._body()
        os.makedirs(os.path.dirname(full), exist_ok=True)
        with open(full, "wb") as f:
            f.write(data)
        return self._json({"ok": True, "path": rel, "bytes": len(data)})

    def do_POST(self):
        if not self._authorized():
            return self._unauthorized()
        u = urlparse(self.path)
        p = u.path
        try:
            payload = json.loads(self._body() or b"{}")
        except Exception:
            payload = {}
        try:
            if p == "/input":
                return self._json(handle_input(payload))
            if p == "/clipboard":
                return self._json(handle_clipboard(payload))
            if p == "/browser/act":
                return self._json(handle_browser_act(payload))
            if p == "/cdp":
                command = payload.get("command") or ""
                fields = payload.get("fields") if isinstance(payload.get("fields"), dict) else {}
                session = fields.get("session") if isinstance(fields.get("session"), str) else "default"
                return self._json(cdp_command(session, command, fields))
            if p == "/exec":
                return self._json(handle_exec(payload))
            return self._json({"ok": False, "error": "unknown endpoint", "path": p}, 404)
        except Exception as e:
            return self._json({"ok": False, "error": "%s: %s" % (type(e).__name__, e)}, 500)


def list_windows():
    ids = sh("xdotool search --onlyvisible --name '.*' 2>/dev/null").get("stdout", "").split()
    windows = []
    for wid in ids:
        if not wid.isdigit():
            continue
        title = sh("xdotool getwindowname %s 2>/dev/null" % wid).get("stdout", "").strip()
        geom = sh("xdotool getwindowgeometry --shell %s 2>/dev/null" % wid).get("stdout", "")
        values = {}
        for line in geom.splitlines():
            if "=" in line:
                k, v = line.split("=", 1)
                values[k.strip()] = v.strip()
        try:
            windows.append({
                "id": int(wid), "title": title,
                "x": int(values.get("X", 0)), "y": int(values.get("Y", 0)),
                "w": int(values.get("WIDTH", 0)), "h": int(values.get("HEIGHT", 0)),
                "process": "", "class": "", "minimized": False, "visible": True,
            })
        except ValueError:
            continue
    return windows


SCREEN_CACHE = {"size": None, "at": 0.0}


def screen_size():
    """屏幕几何（xdotool getdisplaygeometry）。`ORBITA_SCREEN_SIZE=1280x800` 可覆盖（测试用）。"""
    override = os.environ.get("ORBITA_SCREEN_SIZE", "").strip()
    m = re.fullmatch(r"(\d{1,5})x(\d{1,5})", override)
    if m:
        return int(m.group(1)), int(m.group(2))
    now = time.time()
    cached = SCREEN_CACHE["size"]
    if cached is not None and now - SCREEN_CACHE["at"] < 10:
        return cached
    r = run(["xdotool", "getdisplaygeometry"], timeout=5)
    parts = r.get("stdout", "").split()
    if r["rc"] == 0 and len(parts) >= 2 and parts[0].isdigit() and parts[1].isdigit():
        size = (int(parts[0]), int(parts[1]))
        SCREEN_CACHE["size"] = size
        SCREEN_CACHE["at"] = now
        return size
    return None


def bounds_error(action, points):
    """坐标越界就拒（不钳位）：xdotool 会把越界坐标钳到 (0,0)，若回 ok 就是假成功。"""
    size = screen_size()
    if size is None:
        return None
    w, h = size
    for x, y in points:
        if x < 0 or y < 0 or x >= w or y >= h:
            return {"ok": False, "action": action,
                    "error": "坐标越界：屏幕是 %dx%d，收到 (%d, %d)" % (w, h, x, y),
                    "screen": {"width": w, "height": h}}
    return None


def handle_input(a):
    act = a.get("action")
    try:
        if act == "click":
            x, y = int(a.get("x", 0)), int(a.get("y", 0))
            out = bounds_error("click", [(x, y)])
            if out is not None:
                return out
            button = int(a.get("button", 1))
            r = run(["xdotool", "mousemove", str(x), str(y)])
            r2 = run(["xdotool", "click", str(button)], timeout=20)
            return {"ok": r["rc"] == 0 and r2["rc"] == 0, "action": "click",
                    "delivery": "unverifiable", "probe": [r, r2],
                    "cursor": run(["xdotool", "getmouselocation"]).get("stdout", "")}
        if act == "dblclick":
            x, y = int(a.get("x", 0)), int(a.get("y", 0))
            out = bounds_error("dblclick", [(x, y)])
            if out is not None:
                return out
            button = int(a.get("button", 1))
            r = run(["xdotool", "mousemove", str(x), str(y)])
            r2 = run(["xdotool", "click", "--repeat", "2", "--delay", "60", str(button)], timeout=20)
            return {"ok": r["rc"] == 0 and r2["rc"] == 0, "action": "dblclick",
                    "delivery": "unverifiable", "probe": [r, r2],
                    "cursor": run(["xdotool", "getmouselocation"]).get("stdout", "")}
        if act == "drag":
            x1, y1 = int(a.get("x1", 0)), int(a.get("y1", 0))
            x2, y2 = int(a.get("x2", 0)), int(a.get("y2", 0))
            out = bounds_error("drag", [(x1, y1), (x2, y2)])
            if out is not None:
                return out
            button = int(a.get("button", 1))
            r1 = run(["xdotool", "mousemove", str(x1), str(y1)])
            r2 = run(["xdotool", "mousedown", str(button)])
            moves = []
            steps = 12
            for i in range(1, steps + 1):
                moves.append(run(["xdotool", "mousemove",
                                  str(int(x1 + (x2 - x1) * i / steps)),
                                  str(int(y1 + (y2 - y1) * i / steps))], timeout=10))
            r3 = run(["xdotool", "mouseup", str(button)])
            return {"ok": all(r["rc"] == 0 for r in [r1, r2, r3]),
                    "action": "drag", "delivery": "unverifiable",
                    "steps": steps, "probe": [r1, r2, r3] + moves,
                    "cursor": run(["xdotool", "getmouselocation"]).get("stdout", "")}
        if act == "scroll":
            x, y = int(a.get("x", 640)), int(a.get("y", 400))
            out = bounds_error("scroll", [(x, y)])
            if out is not None:
                return out
            delta = int(a.get("deltaY", -1))
            clicks = max(1, abs(int(a.get("clicks", delta or 3))))
            button = "4" if delta < 0 else "5"
            r1 = run(["xdotool", "mousemove", str(x), str(y)])
            r2 = run(["xdotool", "click", "--repeat", str(clicks), "--delay", "20", button], timeout=30)
            return {"ok": r1["rc"] == 0 and r2["rc"] == 0, "action": "scroll",
                    "delivery": "unverifiable", "notches": clicks, "probe": [r1, r2]}
        if act == "key":
            key = a.get("key") or ""
            if key == "":
                return {"ok": False, "error": "key 为空"}
            r = run(["xdotool", "key", "--clearmodifiers", key], timeout=20)
            return {"ok": r["rc"] == 0, "action": "key", "delivery": "unverifiable", "probe": r}
        if act == "type":
            text = a.get("text") or ""
            if text == "":
                return {"ok": False, "error": "text 为空"}
            if len(text) > CLIPBOARD_MAX_CHARS:
                return {"ok": False, "action": "type",
                        "error": "text 太长：%d 字符（上限 %d），已拒绝（不截断）"
                                 % (len(text), CLIPBOARD_MAX_CHARS)}
            if any(ord(ch) > 127 for ch in text):
                # 非 ASCII 一律走剪贴板：xdotool 的 Unicode keysym 重映射有竞态，
                # 真机实测多字中文会随机丢字（验收报告 HIGH）且仍回 ok:true。
                return type_via_clipboard(text)
            r = run(["xdotool", "type", "--clearmodifiers", "--delay", "12", "--", text], timeout=60)
            return {"ok": r["rc"] == 0, "action": "type", "chars": len(text), "method": "xdotool",
                    "delivery": "unverifiable", "probe": r}
        if act == "move":
            x, y = int(a.get("x", 0)), int(a.get("y", 0))
            out = bounds_error("move", [(x, y)])
            if out is not None:
                return out
            r = run(["xdotool", "mousemove", str(x), str(y)])
            return {"ok": r["rc"] == 0, "action": "move", "probe": r,
                    "cursor": run(["xdotool", "getmouselocation"]).get("stdout", "")}
        return {"ok": False, "error": "unsupported action %r" % act}
    except Exception as e:
        return {"ok": False, "error": "%s: %s" % (type(e).__name__, e)}


def clipboard_write(text):
    with open("/tmp/orbita-clip.txt", "w", encoding="utf-8") as f:
        f.write(text)
    subprocess.Popen(["/bin/sh", "-c",
                      "setsid xclip -selection clipboard -i < /tmp/orbita-clip.txt >/dev/null 2>&1"],
                     start_new_session=True)
    time.sleep(0.6)


def clipboard_read():
    return run(["xclip", "-selection", "clipboard", "-o"], timeout=10,
               stdout_limit=CLIPBOARD_MAX_CHARS + 1)


def type_via_clipboard(text):
    """非 ASCII 文本：写剪贴板 → Ctrl+V → 等应用取走 → 恢复旧剪贴板。

    实测（真机验收）：剪贴板 + Ctrl+V 8/8 字字不差；`xdotool type` 多字中文只有 ~68%。
    xdotool 仍保留作兜底（剪贴板写不回去时），但回执里 `method` 如实写是哪条路。
    """
    before = clipboard_read()
    had_before = before.get("rc") == 0
    previous = before.get("stdout", "") if had_before else ""
    clipboard_write(text)
    back = clipboard_read()
    if back.get("rc") != 0 or back.get("stdout") != text:
        r = run(["xdotool", "type", "--clearmodifiers", "--delay", "80", "--", text], timeout=120)
        return {"ok": r["rc"] == 0, "action": "type", "chars": len(text), "method": "xdotool",
                "methodFallbackFrom": "clipboard",
                "clipboard": {"ok": False, "readbackChars": len(back.get("stdout", ""))},
                "delivery": "unverifiable", "probe": r}
    r = run(["xdotool", "key", "--clearmodifiers", "ctrl+v"], timeout=30)
    # 粘上之后才能恢复：太早写回旧值，目标应用读到的就不是这段文本了。
    time.sleep(min(3.0, PASTE_RESTORE_BASE_S + len(text) / 200.0))
    restored = False
    try:
        clipboard_write(previous if had_before else "")
        restored = True
    except Exception:
        restored = False
    return {"ok": r["rc"] == 0, "action": "type", "chars": len(text), "method": "clipboard",
            "restored": restored, "delivery": "unverifiable", "probe": r}


def handle_clipboard(payload):
    if "text" not in payload:
        return {"ok": False, "error": "text required"}
    text = str(payload.get("text") or "")
    if len(text) > CLIPBOARD_MAX_CHARS:
        # 超限就明说，不静默截断（不是把前半段写进去然后回 ok）。
        return {"ok": False, "chars": len(text), "max": CLIPBOARD_MAX_CHARS,
                "error": "剪贴板文本太长：%d 字符（上限 %d），已拒绝" % (len(text), CLIPBOARD_MAX_CHARS)}
    previous = clipboard_read().get("stdout", "")
    clipboard_write(text)
    back = clipboard_read()
    restored = None
    if payload.get("restore") is True:
        clipboard_write(previous)
        restored = clipboard_read().get("stdout", "")
    return {"ok": back.get("rc") == 0 and back.get("stdout") == text,
            "chars": len(text), "previous": previous, "readback": back.get("stdout", ""),
            "restored": restored}


def handle_browser_act(a):
    act = a.get("action")
    session = a.get("session") if isinstance(a.get("session"), str) else "default"
    try:
        if act == "navigate":
            return cdp_nav(session, {"url": a.get("url"), "timeoutMs": a.get("timeoutMs")})
        if act == "insertText":
            return cdp_type(session, {"selector": a.get("selector") or "body", "text": a.get("text") or "",
                                      "clear": False})
        if act == "type":
            return cdp_type(session, {"selector": a.get("selector") or "body", "text": a.get("text") or "",
                                      "clear": True})
        if act == "click":
            return cdp_click(session, {"selector": a.get("selector") or "body"})
        if act == "screenshot":
            return cdp_shot(session, {"format": a.get("format") or "png"})
        if act == "eval":
            _entry, _target, ws = page_ws(session)
            return {"ok": True, "result": js_eval(ws, a.get("expression") or "1")}
        return {"ok": False, "error": "unsupported action %r" % act}
    except Exception as e:
        return {"ok": False, "error": "%s: %s" % (type(e).__name__, e)}


def handle_exec(payload):
    argv = payload.get("argv")
    if not isinstance(argv, list) or len(argv) < 3 or argv[:2] != ["/bin/sh", "-c"]:
        return {"ok": False, "error": "only /bin/sh -c is accepted"}
    script = str(argv[2])
    # PID 1 是 guest 的 init / 桌面栈入口：杀掉它等于把整台沙箱弄死（验收报告 low）。
    m = re.fullmatch(r"kill -TERM ([2-9]|[1-9][0-9]+)", script.strip())
    if not m:
        return {"ok": False, "error": "only 'kill -TERM <pid>' with pid >= 2 is accepted"}
    r = run(["/bin/sh", "-c", script], timeout=10)
    return {"ok": r["rc"] == 0, "probe": r}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=15311)
    ap.add_argument("--host", default="0.0.0.0")
    args = ap.parse_args()
    os.makedirs(SESSION_ROOT, exist_ok=True)
    os.makedirs(os.path.join(SESSION_ROOT, "upload"), exist_ok=True)
    os.makedirs(os.path.join(SESSION_ROOT, "downloads"), exist_ok=True)
    token = base64.urlsafe_b64encode(os.urandom(32)).decode().rstrip("=")
    os.makedirs(os.path.dirname(TOKEN_FILE), exist_ok=True)
    previous_umask = os.umask(0o077)
    try:
        with open(TOKEN_FILE, "w") as f:
            f.write(token)
    finally:
        os.umask(previous_umask)
    srv = ThreadingHTTPServer((args.host, args.port), Handler)
    srv.token = token
    print("bridge listening on %s:%d (DISPLAY=%s, cdp=%d, auth=on)" % (args.host, args.port, DISPLAY, CDP_PORT),
          flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
