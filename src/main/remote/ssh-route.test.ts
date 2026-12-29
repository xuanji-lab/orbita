import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { lineCheckSshArgs, lineTestArgs, testLine } from "./line-check.ts";
import { pinnedSshOptions } from "./line-pins.ts";
import { controlSocketPath, createSystemSshExecutor, createSystemSshStreamer, routedSocketKey } from "./ssh-exec.ts";
import { POSIX_ONLY } from "./test-rig.ts";

/** 假 ssh 是一段 sh 脚本：Windows 上 spawn("ssh") 找的是 ssh.exe，起不了它 */
const FAKE_SSH_RUNS = POSIX_ONLY;

const PINNED = pinnedSshOptions("/var/lib/orbita/remote-lines/c1.known_hosts", "c1", "linux");

describe("ssh 执行器按本机选的线路连", () => {
  let dir = "";
  let path = "";

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "orbita-ssh-route-"));
    await writeFile(join(dir, "ssh"), "#!/bin/sh\nprintf '%s\\n' \"$@\"\n");
    await chmod(join(dir, "ssh"), 0o755);
    path = process.env["PATH"] ?? "";
    process.env["PATH"] = `${dir}${delimiter}${path}`;
  });

  after(async () => {
    process.env["PATH"] = path;
    await rm(dir, { recursive: true, force: true });
  });

  test("换过的：连的是那条线路的地址、带核这台主机公钥的选项（排在最前）、连接复用按那条线路的地址算", { skip: FAKE_SSH_RUNS }, async () => {
    const control = join(dir, "cm");
    const exec = createSystemSshExecutor({
      controlDir: control,
      route: (target) => (target === "dev@relay.example.net:2223" ? { target: "dev@labbox.example.ts.net", options: PINNED } : { target, options: [] }),
    });
    const routed = (await exec({ target: "dev@relay.example.net:2223", command: "true", timeoutMs: 10_000 })).stdout.trim().split("\n");
    assert.deepEqual(routed.slice(0, PINNED.length), PINNED);
    assert.ok(routed.includes("dev@labbox.example.ts.net"), routed.join(" "));
    assert.ok(!routed.some((arg) => arg.includes("relay.example.net")), routed.join(" "));
    assert.ok(routed.includes(`ControlPath=${controlSocketPath(routedSocketKey("dev@labbox.example.ts.net", PINNED), control)}`), routed.join(" "));
    assert.notEqual(controlSocketPath(routedSocketKey("dev@labbox.example.ts.net", PINNED), control), controlSocketPath("dev@labbox.example.ts.net", control));
    const plain = (await exec({ target: "dev@gpubox", command: "true", timeoutMs: 10_000 })).stdout.trim().split("\n");
    assert.ok(plain.includes("dev@gpubox"));
    assert.ok(!plain.some((arg) => arg.startsWith("HostKeyAlias=")), plain.join(" "));
  });

  test("长连接（对话的 follow 等）也一样：连换过的地址、带核这台主机公钥的选项", { skip: FAKE_SSH_RUNS }, async () => {
    const control = join(dir, "cm-stream");
    const streamer = createSystemSshStreamer({
      controlDir: control,
      route: (target) => (target === "dev@relay.example.net:2223" ? { target: "dev@labbox.example.ts.net", options: PINNED } : { target, options: [] }),
    });
    const args: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("stream did not exit")), 10_000);
      streamer({
        target: "dev@relay.example.net:2223",
        command: "true",
        onLine: (line) => args.push(line),
        onExit: () => {
          clearTimeout(timer);
          resolve();
        },
      });
    });
    assert.deepEqual(args.slice(0, PINNED.length), PINNED);
    assert.ok(args.includes("dev@labbox.example.ts.net"), args.join(" "));
    assert.ok(!args.some((arg) => arg.includes("relay.example.net")), args.join(" "));
    assert.ok(args.includes(`ControlPath=${controlSocketPath(routedSocketKey("dev@labbox.example.ts.net", PINNED), control)}`), args.join(" "));
  });

  test("连一次试试（换线前）：新开连接、不复用、严格核主机密钥；登录进去（不是 255）才算连上", async () => {
    const target = { ssh: "dev@labbox", host: "labbox", kind: "direct" as const, options: PINNED };
    const args = lineTestArgs(target);
    assert.deepEqual(args.slice(0, 6), ["-o", "StrictHostKeyChecking=yes", "-o", "ControlMaster=no", "-o", "ControlPath=none"]);
    assert.deepEqual(args.slice(6, 6 + PINNED.length), PINNED);
    assert.equal(args.at(-1), "true");
    const run = (code: number | null, timedOut = false) => () => Promise.resolve({ code, stdout: "", stderr: code === 255 ? "Host key verification failed." : "", timedOut, spawnError: null });
    assert.deepEqual(await testLine(run(0), target), { ok: true });
    assert.deepEqual(await testLine(run(1), target), { ok: true });
    assert.equal((await testLine(run(255), target)).ok, false);
    assert.equal((await testLine(run(null, true), target, 50)).ok, false);
  });

  test("量线路：带上这条的选项", () => {
    const args = lineCheckSshArgs("dev@labbox", null, "python3 -", PINNED);
    assert.deepEqual(args.slice(0, 2), ["-o", "StrictHostKeyChecking=yes"]);
    assert.deepEqual(args.slice(2, 2 + PINNED.length), PINNED);
  });

  test("公钥文件路径放不进 ssh 配置值：退成一个哪里都没记过的别名，照样严格检查", () => {
    const options = pinnedSshOptions('/tmp/bad"path/c1.known_hosts', "c1", "linux");
    assert.ok(options.includes("StrictHostKeyChecking=yes"));
    assert.ok(options.includes("HostKeyAlias=orbita-line-c1-unpinnable"));
    assert.ok(!options.some((option) => option.startsWith("UserKnownHostsFile=")));
  });
});
