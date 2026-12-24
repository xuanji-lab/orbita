import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  buildSshArgs,
  buildSshStreamArgs,
  controlSocketPath,
  defaultControlDir,
  isConnectTimeout,
  offlineReasonOf,
  patientExecutor,
  quotePosix,
  spawnLineStream,
  sshTargetArgs,
  type SshExecRequest,
  type SshExecResult,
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

  test("地址带端口：-p 端口 在 -- 之前，-- 之后是不带端口的 用户@主机；其余参数与不带端口的一样", () => {
    const plain = buildSshArgs("dev@gpubox", "/tmp/x/cm-abc");
    const withPort = buildSshArgs("dev@gpubox:2201", "/tmp/x/cm-abc");
    assert.deepEqual(withPort.slice(-4), ["-p", "2201", "--", "dev@gpubox"]);
    assert.deepEqual(withPort.slice(0, -4), plain.slice(0, -2));
    assert.deepEqual(buildSshArgs("10.0.0.5:2201", null).slice(-4), ["-p", "2201", "--", "10.0.0.5"]);
    assert.ok(!withPort.some((arg) => arg.includes(":2201")), withPort.join(" "));
  });

  test("sshTargetArgs：不带端口与 IPv6 字面量原样；:22 也给 -p 22；不合格的不拆（原样在 -- 之后）", () => {
    assert.deepEqual(sshTargetArgs("dev@gpubox"), ["--", "dev@gpubox"]);
    assert.deepEqual(sshTargetArgs("dev@fe80::1"), ["--", "dev@fe80::1"]);
    assert.deepEqual(sshTargetArgs("gpubox:22"), ["-p", "22", "--", "gpubox"]);
    assert.deepEqual(sshTargetArgs("-oProxyCommand=x"), ["--", "-oProxyCommand=x"]);
  });

  test("没有控制 socket（win32）：不开连接复用", () => {
    const args = buildSshArgs("dev@host", null);
    assert.ok(!args.some((arg) => arg.includes("ControlMaster")));
    assert.deepEqual(args.slice(-2), ["--", "dev@host"]);
  });
});

describe("人手点的连接：多等一会儿连上、超时再试一次、整段不超过 45 秒", () => {
  const BANNER = "Connection timed out during banner exchange\nConnection to 192.0.2.7 port 22 timed out";
  const answer = (stderr: string, code: number | null = 255, timedOut = false): SshExecResult => ({ code, stdout: "", stderr, timedOut, spawnError: null });
  const success: SshExecResult = { code: 0, stdout: "home:/home/dev\n", stderr: "", timedOut: false, spawnError: null };

  /** 按顺序回 answers 的执行器；记下每一次的请求。可选：每次调用把假时钟往前拨 tick 毫秒 */
  function scripted(answers: SshExecResult[], clock?: { t: number; tick: number }) {
    const requests: SshExecRequest[] = [];
    const exec = (request: SshExecRequest): Promise<SshExecResult> => {
      requests.push(request);
      if (clock !== undefined) clock.t += clock.tick;
      return Promise.resolve(answers[requests.length - 1] ?? success);
    };
    return { exec, requests };
  }

  test("后台的连接不变：不给 connectTimeoutS 就是 8 秒；给了才换", () => {
    assert.ok(buildSshArgs("dev@host", null).includes("ConnectTimeout=8"));
    assert.ok(buildSshArgs("dev@host", null, 15).includes("ConnectTimeout=15"));
    assert.ok(buildSshStreamArgs("dev@host", null).includes("ConnectTimeout=8"));
  });

  test("一次超时（版本串交换没等到）：自动再试一次，第二次通了就回第二次；两次都是 15 秒连接、看门狗多给 7 秒", async () => {
    const { exec, requests } = scripted([answer(BANNER), success]);
    const result = await patientExecutor(exec)({ target: "dev@slow", command: "true", timeoutMs: 20_000 });
    assert.deepEqual(result, success);
    assert.equal(requests.length, 2);
    for (const request of requests) {
      assert.equal(request.connectTimeoutS, 15);
      assert.equal(request.timeoutMs, 27_000);
      assert.equal(request.command, "true");
    }
  });

  test("两次都超时：只试两次，回最后那次的原话", async () => {
    const { exec, requests } = scripted([answer(BANNER), answer("ssh: connect to host slow port 22: Connection timed out")]);
    const result = await patientExecutor(exec)({ target: "dev@slow", command: "true", timeoutMs: 20_000 });
    assert.equal(requests.length, 2);
    assert.equal(result.stderr, "ssh: connect to host slow port 22: Connection timed out");
  });

  test("不是超时的不重试：认证、第一次连、钥变了、找不到、拒绝、没有 ssh、连上了的远端命令失败", async () => {
    const once = [
      answer("dev@x: Permission denied (publickey)."),
      answer("No ED25519 host key is known for x and you have requested strict checking.\nHost key verification failed."),
      answer("@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\nHost key verification failed."),
      answer("ssh: Could not resolve hostname x: Name or service not known"),
      answer("ssh: connect to host x port 22: Connection refused"),
      { code: null, stdout: "", stderr: "", timedOut: false, spawnError: "spawn ssh ENOENT" },
      // 连上了、远端的命令自己说了 timeout：不是 ssh 的连接失败
      answer("curl: (28) Operation timed out", 28),
    ];
    for (const first of once) {
      const { exec, requests } = scripted([first, success]);
      const result = await patientExecutor(exec)({ target: "x", command: "true", timeoutMs: 20_000 });
      assert.equal(requests.length, 1, first.stderr || String(first.spawnError));
      assert.deepEqual(result, first);
    }
  });

  test("看门狗到点杀掉的也算超时、会再试；最后还是被杀的，原话前面补一句「Orbita 等了多少秒」", async () => {
    const { exec, requests } = scripted([answer("", null, true), answer("", null, true)]);
    const result = await patientExecutor(exec)({ target: "x", command: "true", timeoutMs: 20_000 });
    assert.equal(requests.length, 2);
    assert.equal(result.timedOut, true);
    assert.equal(result.stderr, "Orbita stopped waiting after 27 s");
  });

  test("整段共用 45 秒：第二次的看门狗不超过剩下的；剩不到 5 秒就不再试；用完了的后续命令直接回超时", async () => {
    const clock = { t: 0, tick: 30_000 };
    const { exec, requests } = scripted([answer(BANNER), success], clock);
    const run = patientExecutor(exec, () => clock.t);
    await run({ target: "x", command: "first", timeoutMs: 20_000 });
    // 第一次花了 30 秒（假时钟），第二次的看门狗 = 剩下的 15 秒
    assert.deepEqual(
      requests.map((request) => request.timeoutMs),
      [27_000, 15_000],
    );
    // 又过了 30 秒：期限已过，后面的命令不再发 ssh
    const late = await run({ target: "x", command: "second", timeoutMs: 15_000 });
    assert.equal(requests.length, 2);
    assert.equal(late.timedOut, true);
    assert.match(late.stderr, /^Orbita stopped waiting after 45 s/);

    const tight = { t: 0, tick: 41_000 };
    const short = scripted([answer(BANNER), success], tight);
    const result = await patientExecutor(short.exec, () => tight.t)({ target: "x", command: "true", timeoutMs: 20_000 });
    assert.equal(short.requests.length, 1);
    assert.equal(result.stderr, BANNER);
  });

  test("isConnectTimeout：ssh 没连成且原因是超时才算", () => {
    assert.equal(isConnectTimeout(answer(BANNER)), true);
    assert.equal(isConnectTimeout(answer("ssh: connect to host x port 22: Operation timed out")), true);
    assert.equal(isConnectTimeout(answer("ssh: connect to host x port 22: No route to host")), true);
    assert.equal(isConnectTimeout(answer("", null, true)), true);
    assert.equal(isConnectTimeout(answer("Host key verification failed.")), false);
    assert.equal(isConnectTimeout(answer("timed out", 1)), false);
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
    // 只差端口的两台不共用一条连接
    assert.notEqual(controlSocketPath("dev@100.64.0.10", "/tmp/orbita-ssh-501"), controlSocketPath("dev@100.64.0.10:2201", "/tmp/orbita-ssh-501"));
    assert.notEqual(controlSocketPath("dev@100.64.0.10:2201", "/tmp/orbita-ssh-501"), controlSocketPath("dev@100.64.0.10:2202", "/tmp/orbita-ssh-501"));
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
    assert.deepEqual(buildSshStreamArgs("dev@host:2201", null).slice(-4), ["-p", "2201", "--", "dev@host"]);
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
