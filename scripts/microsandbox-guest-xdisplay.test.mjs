/**
 * guest 侧 X 显示锁清理（scripts/microsandbox/guest/x-display.sh）的可执行回归。
 *
 * 为什么要有：stop→ensure 恢复被 `/tmp/.X99-lock` 卡死的根因只有真跑 shell 才看得见；
 * 这里 source 的是 start/stop **共用的同一份**函数，构造三种现场：
 *   - 死 PID 的 stale lock + socket → 清理后脚本能继续（等同 Xvfb 能起来）；
 *   - 活 PID 的 lock → 明确失败（exit 1），lock/socket 原样保留；
 *   - 无锁的残留 socket / 空锁 → 只删残留，不误伤。
 * 另外用源码顺序钉住「X 锁清理必须在删 pid 文件之前」（否则 live 时会毁掉在跑那套的 pid）。
 *
 * 本机没有 sh 时 skip（Windows 上用 Git Bash 的 sh）。
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GUEST = path.join(HERE, "microsandbox", "guest");
const X_DISPLAY = path.join(GUEST, "x-display.sh").replaceAll("\\", "/");

function findShell() {
  for (const candidate of [process.env["ORBITA_SH"], "sh", "bash"]) {
    if (candidate === undefined || candidate === "") continue;
    try {
      const out = execFileSync(candidate, ["-c", "echo ok"], { encoding: "utf8", timeout: 5000 });
      if (out.trim() === "ok") return candidate;
    } catch {
      // 换下一个候选
    }
  }
  return null;
}

const shell = findShell();
const maybe = shell === null ? describe.skip : describe;

function posix(value) {
  return value.replaceAll("\\", "/");
}

function sandbox() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "orbita-xlock-"));
  const locks = path.join(dir, "locks");
  const socks = path.join(dir, "X11-unix");
  mkdirSync(locks, { recursive: true });
  mkdirSync(socks, { recursive: true });
  const lock = path.join(locks, ".X99-lock");
  const socket = path.join(socks, "X99");
  return {
    dir,
    lock,
    socket,
    run: (script) => {
      const result = spawnSync(shell ?? "sh", ["-c", script], {
        encoding: "utf8",
        env: {
          ...process.env,
          ORBITA_X_LOCK_DIR: posix(locks),
          ORBITA_X_SOCK_DIR: posix(socks),
        },
        timeout: 20_000,
      });
      return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

maybe("guest X 锁清理（x-display.sh）", () => {
  it("死 PID 的 stale lock + socket：清理后脚本能继续（等同 Xvfb 能起来）", () => {
    const s = sandbox();
    try {
      writeFileSync(s.lock, "999999999\n", "utf8");
      writeFileSync(s.socket, "", "utf8");
      const result = s.run(`set -eu
. "${X_DISPLAY}"
orbita_clear_stale_x :99
# 清理后假装 Xvfb 成功启动：以它的方式建 socket
: > "${posix(s.socket)}"
echo STARTED
`);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /STARTED/);
      assert.match(result.stderr, /清理上一轮残留的 X 锁/);
      assert.equal(existsSync(s.lock), false, "死 PID 的锁必须删掉");
    } finally {
      s.cleanup();
    }
  });

  it("活 PID 的 lock：明确失败（exit 1），lock 与 socket 都不动", () => {
    const s = sandbox();
    try {
      writeFileSync(s.socket, "", "utf8");
      const result = s.run(`set -eu
sleep 30 &
live=$!
trap 'kill "$live" 2>/dev/null || true' EXIT
echo "$live" > "${posix(s.lock)}"
. "${X_DISPLAY}"
orbita_clear_stale_x :99
echo SHOULD-NOT-REACH
`);
      assert.equal(result.status, 1, "活锁必须让脚本以非 0 退出");
      assert.doesNotMatch(result.stdout, /SHOULD-NOT-REACH/);
      assert.match(result.stderr, /已有 Xvfb 在运行/);
      assert.equal(existsSync(s.lock), true, "活 PID 的锁不能被误删");
      assert.equal(existsSync(s.socket), true, "socket 也不能被误删");
    } finally {
      s.cleanup();
    }
  });

  it("无锁的残留 socket：删 socket、正常返回", () => {
    const s = sandbox();
    try {
      writeFileSync(s.socket, "", "utf8");
      const result = s.run(`set -eu
. "${X_DISPLAY}"
orbita_clear_stale_x :99
echo AFTER
`);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /AFTER/);
      assert.match(result.stderr, /没有对应锁/);
      assert.equal(existsSync(s.socket), false);
    } finally {
      s.cleanup();
    }
  });

  it("空锁 / 非数字锁：当残留删掉，不拿它去 kill", () => {
    for (const body of ["", "not-a-pid\n"]) {
      const s = sandbox();
      try {
        writeFileSync(s.lock, body, "utf8");
        const result = s.run(`set -eu
. "${X_DISPLAY}"
orbita_clear_stale_x :99
echo AFTER
`);
        assert.equal(result.status, 0, `${JSON.stringify(body)} -> ${result.stderr}`);
        assert.match(result.stdout, /AFTER/);
        assert.equal(existsSync(s.lock), false);
      } finally {
        s.cleanup();
      }
    }
  });

  it("start/stop 脚本共用这份清理，且 start 在删 pid 文件之前先清锁", () => {
    const start = readFileSync(path.join(GUEST, "start-desktop.sh"), "utf8");
    const stop = readFileSync(path.join(GUEST, "stop-desktop.sh"), "utf8");
    assert.match(start, /x-display\.sh/);
    assert.match(stop, /x-display\.sh/);
    const guard = start.indexOf("orbita_clear_stale_x");
    const removePids = start.indexOf("rm -f /tmp/orbita-run/*.pid");
    assert.ok(guard > 0 && removePids > guard, "X 锁清理必须排在删 pid 文件之前");
    assert.match(stop, /orbita_clear_stale_x/);
  });
});
