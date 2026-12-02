#!/usr/bin/env python3
"""
体验包的数据副本：把正式版的数据目录克隆一份给体验包用（只在 trial/*-pack 分支上，不进 main）。

    python3 scripts/trial-data-copy.py                 # 正式版 → ~/Library/Application Support/orbita-trial
    python3 scripts/trial-data-copy.py --src A --dst B # 演练：任意两个目录
    python3 scripts/trial-data-copy.py --dry-run       # 只说要做什么，不动盘

做什么：
1. 源目录**只读**：只用 `cp -Rc`（APFS 克隆，clonefile(2)）读它，不改、不删、不加锁、不停正式版。
   正式版开着也能跑——复制的是某一刻的快照：正在写的那条会话可能缺最后几行，正在写的 SQLite
   （记忆、Chromium 自己的库）可能停在两次写之间；体验包读到半截行会跳过，不影响别的会话。
2. 目标已存在：先挪成 `<dst>.old-<时间>`（不删），再克隆新的一份。体验包正开着就拒绝。
3. 克隆完在**副本里**改这些（每个 JSON 都是临时文件 + rename 的原子写）：
   - automations.json：所有「在排期」（active）的自动化改成「暂停」（paused，与应用里点「暂停」同一组字段：
     nextRunAt=null、去掉 pendingDelivery）——不然两个应用会各触发一遍，重复发消息、重复花钱；
   - mobile.json：手机监听 enabled=false——不然两边抢同一个地址端口；
   - settings.json：主题换一个和正式版不同的（浅 → 石墨深色，深 → 浅色），automationKeepAwake=false；
   - outbox.json：清空（那是正式版此刻还没落账的发送，不该在体验包里放回输入框）；
   - 删 Chromium 的单实例锁 SingletonLock / SingletonSocket / SingletonCookie 与 DevToolsActivePort——
     它们指向正式版的进程，留着体验包一启动就会把自己「交给」正式版然后退出；
   - secrets.json：浏览器登录的订阅（OAuth）凭据拿掉，体验包里重新登录一次——两边共用一个 refresh token
     各自续期，可能让正式版掉登录（--keep-oauth 可保留）；API key 不动；
   - sessions/*.meta.json：piSessionFile（旧内核本子的绝对路径）从正式版改指副本——不然新内核迁移时读的是正式版
     还在续写的那本，正式版一续写体验包就会按原件重迁、盖掉体验包里新开的轮；
   - 指向源目录里的符号链接（skill-links/ 下的技能链接）改指副本里的同一位置——不然体验包改技能会改到正式版；
   - 写一份 .trial-copy.json 记下快照时间、源、改了什么。
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HOME = Path.home()
DEFAULT_SRC = HOME / "Library/Application Support/orbita"
DEFAULT_DST = HOME / "Library/Application Support/orbita-trial"
CHROMIUM_LOCKS = ("SingletonLock", "SingletonSocket", "SingletonCookie", "DevToolsActivePort")


def log(msg: str) -> None:
    print(f"[trial-data-copy] {msg}", flush=True)


def free_bytes(path: Path) -> int:
    st = os.statvfs(path)
    return st.f_bavail * st.f_frsize


def atomic_write_json(path: Path, value: object) -> None:
    mode = path.stat().st_mode & 0o777 if path.exists() else 0o644
    fd, tmp = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=path.parent)
    try:
        os.fchmod(fd, mode)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(value, f, ensure_ascii=False, indent=2)
            f.write("\n")
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except FileNotFoundError:
            pass
        raise


def read_json(path: Path) -> object | None:
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        return None


def lock_owner_alive(dst: Path) -> int | None:
    """体验包开着吗：Chromium 的 SingletonLock 是指向 `<主机名>-<pid>` 的符号链接"""
    lock = dst / "SingletonLock"
    try:
        target = os.readlink(lock)
    except OSError:
        return None
    pid_text = target.rsplit("-", 1)[-1]
    if not pid_text.isdigit():
        return None
    pid = int(pid_text)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return None
    except PermissionError:
        return pid
    return pid


def pause_automations(dst: Path, now_ms: int, changes: list[str]) -> None:
    path = dst / "automations.json"
    data = read_json(path)
    if not isinstance(data, dict) or not isinstance(data.get("automations"), list):
        changes.append("automations.json：没有或读不懂，跳过")
        return
    paused = []
    for item in data["automations"]:
        if isinstance(item, dict) and item.get("status") == "active":
            item["status"] = "paused"
            item["nextRunAt"] = None
            item.pop("pendingDelivery", None)
            item["updatedAt"] = now_ms
            paused.append(str(item.get("title", item.get("id"))))
    if paused:
        atomic_write_json(path, data)
    statuses: dict[str, int] = {}
    for item in data["automations"]:
        if isinstance(item, dict):
            key = str(item.get("status"))
            statuses[key] = statuses.get(key, 0) + 1
    changes.append(f"automations.json：{len(paused)} 条 active → paused（{'、'.join(paused) or '无'}）；改后各状态 {statuses}")


def disable_mobile(dst: Path, changes: list[str]) -> None:
    path = dst / "mobile.json"
    data = read_json(path)
    if not isinstance(data, dict):
        changes.append("mobile.json：没有，跳过")
        return
    was = data.get("enabled")
    data["enabled"] = False
    atomic_write_json(path, data)
    changes.append(f"mobile.json：enabled {was} → False（配对的设备记录保留）")


def retheme(dst: Path, changes: list[str]) -> None:
    path = dst / "settings.json"
    data = read_json(path)
    if not isinstance(data, dict):
        changes.append("settings.json：没有，跳过（体验包按默认设置起）")
        return
    old = data.get("theme", "system")
    new = "light" if old in ("graphite", "black", "dark") else "graphite"
    data["theme"] = new
    keep = data.get("automationKeepAwake")
    data["automationKeepAwake"] = False
    atomic_write_json(path, data)
    changes.append(f"settings.json：theme {old} → {new}；automationKeepAwake {keep} → False")


def clear_outbox(dst: Path, changes: list[str]) -> None:
    path = dst / "outbox.json"
    data = read_json(path)
    if not isinstance(data, dict):
        changes.append("outbox.json：没有，跳过")
        return
    n = len(data.get("entries") or [])
    data["entries"] = []
    atomic_write_json(path, data)
    changes.append(f"outbox.json：清掉 {n} 条正式版未落账的发送")


def drop_oauth_credentials(dst: Path, changes: list[str]) -> None:
    """
    浏览器登录的订阅（Claude / Codex / Copilot 等，auth.scheme == "oauth"）的凭据从副本里拿掉，体验包里重新登录一次。
    理由：这类凭据带 refresh token，访问令牌过期时谁先续期谁拿到新的一对（实现见 provider/store.ts 的
    resolveOauthCredential，测试里 rt-1 续期后换成 rt-2）；两个应用拿着同一个 refresh token 各自续期，
    服务端若轮换作废旧 token，输的那边（可能是正式版）就掉登录。各登各的 = 两份独立授权，互不影响。
    API key 不受影响，原样能用。secrets.json 里的值是密文，这里只删条目、不解密。
    """
    providers = read_json(dst / "providers.json")
    secrets_path = dst / "secrets.json"
    secrets = read_json(secrets_path)
    if not isinstance(providers, dict) or not isinstance(secrets, dict):
        changes.append("secrets.json：没有服务商或密钥文件，跳过")
        return
    dropped = []
    for p in providers.get("providers") or []:
        auth = p.get("auth") if isinstance(p, dict) else None
        if not isinstance(auth, dict) or auth.get("scheme") != "oauth":
            continue
        account = (auth.get("secretRef") or {}).get("account")
        if isinstance(account, str) and account in secrets:
            del secrets[account]
            dropped.append(str(p.get("id")))
    if dropped:
        atomic_write_json(secrets_path, secrets)
    changes.append(f"secrets.json：拿掉浏览器登录订阅的凭据 {'、'.join(dropped) or '无'}（体验包里重新登录一次；API key 不动）")


def repoint_session_metas(src: Path, dst: Path, changes: list[str]) -> None:
    """
    每条会话的 meta 里记着旧内核本子的绝对路径（piSessionFile → 正式版的 pi-sessions/）。不改的话，体验包的
    新内核第一次开这条会话时会去读**正式版**那本（只读，但它还在被正式版续写）；正式版之后每续写一次，
    指纹就变，体验包会把库里那条会话按原件重迁（agent/kernel.ts 的 openIn）——体验包里新开的轮会被
    正式版的历史盖掉。改指副本里的同一本：快照里的那本不会再变，只迁一次。
    """
    src_s, n, bad = str(src), 0, 0
    sessions = dst / "sessions"
    if not sessions.is_dir():
        changes.append("sessions/*.meta.json：没有会话，跳过")
        return
    for meta in sessions.glob("*.meta.json"):
        try:
            data = read_json(meta)
        except (json.JSONDecodeError, UnicodeDecodeError):
            bad += 1
            continue
        if not isinstance(data, dict):
            continue
        value = data.get("piSessionFile")
        if isinstance(value, str) and value.startswith(src_s + os.sep):
            data["piSessionFile"] = str(dst) + value[len(src_s):]
            atomic_write_json(meta, data)
            n += 1
    changes.append(f"sessions/*.meta.json：{n} 条的 piSessionFile 从正式版 pi-sessions/ 改指副本" + (f"（{bad} 条读不懂，没动）" if bad else ""))


def drop_chromium_locks(dst: Path, changes: list[str]) -> None:
    gone = []
    for name in CHROMIUM_LOCKS:
        p = dst / name
        if p.is_symlink() or p.exists():
            p.unlink()
            gone.append(name)
    changes.append(f"删 Chromium 单实例锁：{'、'.join(gone) or '无'}")


def retarget_symlinks(src: Path, dst: Path, changes: list[str]) -> None:
    src_s, n = str(src), 0
    for root, dirs, files in os.walk(dst):
        for name in dirs + files:
            p = Path(root) / name
            if not p.is_symlink():
                continue
            target = os.readlink(p)
            if target == src_s or target.startswith(src_s + os.sep):
                new_target = str(dst) + target[len(src_s):]
                p.unlink()
                os.symlink(new_target, p)
                n += 1
    changes.append(f"符号链接：{n} 条从源目录改指副本")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--src", type=Path, default=DEFAULT_SRC)
    ap.add_argument("--dst", type=Path, default=DEFAULT_DST)
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--keep-oauth", action="store_true", help="保留浏览器登录订阅的凭据（有让正式版掉登录的风险，见 drop_oauth_credentials）")
    args = ap.parse_args()
    src, dst = args.src.expanduser().resolve(), args.dst.expanduser().absolute()

    if not src.is_dir():
        log(f"源目录不存在：{src}")
        return 2
    if dst == src or str(dst).startswith(str(src) + os.sep) or str(src).startswith(str(dst) + os.sep):
        log("源与目标不能相同或互相包含")
        return 2
    dst.parent.mkdir(parents=True, exist_ok=True)
    if os.stat(src).st_dev != os.stat(dst.parent).st_dev:
        log("源与目标不在同一个卷上，APFS 克隆用不了（会变成整份复制）。停下。")
        return 2
    pid = lock_owner_alive(dst) if dst.exists() else None
    if pid is not None:
        log(f"体验包正开着（PID {pid} 拿着 {dst}/SingletonLock）。先退出体验包再重取快照。")
        return 3

    stamp = time.strftime("%Y%m%d-%H%M%S")
    old = dst.with_name(f"{dst.name}.old-{stamp}") if dst.exists() else None
    log(f"源（只读）：{src}")
    log(f"目标：{dst}" + (f"（旧副本先挪到 {old.name}）" if old else ""))
    if args.dry_run:
        log("--dry-run：到此为止")
        return 0

    if old is not None:
        dst.rename(old)
    before = free_bytes(dst.parent)
    t0 = time.time()
    staging = dst.with_name(f"{dst.name}.partial-{stamp}")
    # cp -c 走 clonefile(2)：同卷 APFS 上只记元数据、不复制数据块；-R 递归，-P 不跟随符号链接
    subprocess.run(["/bin/cp", "-Rc", "-P", str(src), str(staging)], check=True)
    staging.rename(dst)
    elapsed = time.time() - t0
    after = free_bytes(dst.parent)
    log(f"克隆完成：{elapsed:.1f} s，卷余量 {before / 1e9:.2f} GB → {after / 1e9:.2f} GB（差 {(before - after) / 1e6:.1f} MB）")

    changes: list[str] = []
    now_ms = int(time.time() * 1000)
    drop_chromium_locks(dst, changes)
    pause_automations(dst, now_ms, changes)
    disable_mobile(dst, changes)
    retheme(dst, changes)
    clear_outbox(dst, changes)
    if args.keep_oauth:
        changes.append("secrets.json：--keep-oauth，浏览器登录订阅的凭据原样保留")
    else:
        drop_oauth_credentials(dst, changes)
    retarget_symlinks(src, dst, changes)
    repoint_session_metas(src, dst, changes)
    marker = {
        "snapshotAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "source": str(src),
        "previousCopy": str(old) if old else None,
        "cloneSeconds": round(elapsed, 1),
        "freeBytesBefore": before,
        "freeBytesAfter": after,
        "changes": changes,
    }
    atomic_write_json(dst / ".trial-copy.json", marker)
    changes.append(".trial-copy.json：新写，记下本次快照")
    for line in changes:
        log("  " + line)
    if old is not None:
        log(f"旧副本留在 {old}，确认不要了再自己删（rm -rf）。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
