import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  buildSshArgs,
  buildSshStreamArgs,
  controlSocketPath,
  defaultControlDir,
  offlineReasonOf,
  quotePosix,
  spawnLineStream,
  type SshStreamExit,
} from "./ssh-exec.ts";

describe("buildSshArgs", () => {
  test("非交互 + 超时 + 连接复用 + 目标在 -- 之后", () => {
    assert.deepEqual(buildSshArgs("100.64.0.10", "/tmp/x/cm-abc"), [
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=8",
      "-T",
      "-o",
      "ControlMaster=auto",
      "-o",
      "ControlPath=/tmp/x/cm-abc",
      "-o",
      "ControlPersist=60",
      "--",
      "100.64.0.10",
    ]);
  });

  test("没有控制 socket（win32）：不开连接复用", () => {
    const args = buildSshArgs("dev@host", null);
    assert.ok(!args.some((arg) => arg.includes("ControlMaster")));
    assert.deepEqual(args.slice(-2), ["--", "dev@host"]);
  });
});

describe("quotePosix", () => {
  test("普通字符串只加引号", () => {
    assert.equal(quotePosix("abc-DEF_123="), "'abc-DEF_123='");
  });
  test("单引号与元字符被驯服", () => {
    assert.equal(quotePosix("a'b"), "'a'\\''b'");
    assert.equal(quotePosix("$(rm -rf ~); `id`"), "'$(rm -rf ~); `id`'");
  });
});

describe("defaultControlDir", () => {
  test("Windows 自带的 OpenSSH 不支持 ControlMaster：不给控制目录（参数里也不会出现那三个选项）", () => {
    assert.equal(defaultControlDir("win32"), null);
    assert.equal(buildSshArgs("host", null).includes("ControlMaster=auto"), false);
  });
  test("macOS / Linux 给 tmpdir 下的短目录", () => {
    assert.ok(defaultControlDir("darwin")?.includes("orbita-ssh-"));
    assert.ok(defaultControlDir("linux")?.includes("orbita-ssh-"));
  });
});

describe("controlSocketPath", () => {
  test("同一目标同一路径，不同目标不同路径，且够短", () => {
    const a = controlSocketPath("100.64.0.10", "/tmp/orbita-ssh-501");
    assert.equal(a, controlSocketPath("100.64.0.10", "/tmp/orbita-ssh-501"));
    assert.notEqual(a, controlSocketPath("dev@100.64.0.10", "/tmp/orbita-ssh-501"));
    assert.ok(a.length < 86, `socket 路径要远低于 macOS 的 104 上限：${a.length}`);
  });
});

describe("offlineReasonOf", () => {
  const base = { timedOut: false, stderr: "", spawnError: null };
  test("看门狗杀了 = timeout", () => {
    assert.equal(offlineReasonOf({ ...base, timedOut: true }), "timeout");
  });
  test("认证失败 = auth", () => {
    assert.equal(offlineReasonOf({ ...base, stderr: "dev@host: Permission denied (publickey)." }), "auth");
    assert.equal(offlineReasonOf({ ...base, stderr: "Host key verification failed." }), "auth");
  });
  test("拒绝 = refused", () => {
    assert.equal(offlineReasonOf({ ...base, stderr: "ssh: connect to host 100.64.0.10 port 22: Connection refused" }), "refused");
  });
  test("超时文本 = timeout", () => {
    assert.equal(offlineReasonOf({ ...base, stderr: "ssh: connect to host x port 22: Operation timed out" }), "timeout");
  });
  test("本机没有 ssh 二进制 = unknown（不是网络问题）", () => {
    assert.equal(offlineReasonOf({ ...base, spawnError: "spawn ssh ENOENT" }), "unknown");
  });
  test("其他 = unknown", () => {
    assert.equal(offlineReasonOf({ ...base, stderr: "ssh: Could not resolve hostname x: nodename nor servname" }), "unknown");
  });
});

describe("流式执行器", () => {
  test("流式参数在一次性参数前加 ServerAlive；win32（controlPath null）同样不带 ControlMaster", () => {
    const args = buildSshStreamArgs("host", null);
    assert.deepEqual(args.slice(0, 4), ["-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3"]);
    assert.ok(!args.some((arg) => arg.startsWith("ControlMaster")));
    assert.deepEqual(args.slice(-2), ["--", "host"]);
  });

  test("spawnLineStream：跨块的半行攒到换行再给、CRLF 去掉、空行跳过；kill 后 onExit 恰好一次且标 killed", async () => {
    const lines: string[] = [];
    const exits: SshStreamExit[] = [];
    const script = "process.stdout.write('a'); setTimeout(() => process.stdout.write('b\\r\\n\\nc\\n'), 50); setInterval(() => {}, 1000);";
    const handle = spawnLineStream(process.execPath, ["-e", script], {}, { onLine: (line) => lines.push(line), onExit: (exit) => exits.push(exit) });
    const deadline = Date.now() + 5000;
    while (lines.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(lines, ["ab", "c"]);
    handle.kill();
    handle.kill();
    while (exits.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(exits.length, 1);
    assert.equal(exits[0]?.killed, true);
  });

  test("spawn 不到（没有这个程序）：onExit 带 spawnError", async () => {
    const exits: SshStreamExit[] = [];
    spawnLineStream("/nonexistent/orbita-no-such-ssh", [], {}, { onLine: () => undefined, onExit: (exit) => exits.push(exit) });
    const deadline = Date.now() + 3000;
    while (exits.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(exits.length, 1);
    assert.ok(exits[0]?.spawnError !== null);
  });
});
