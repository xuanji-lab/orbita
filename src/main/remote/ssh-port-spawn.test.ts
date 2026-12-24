/**
 * 带端口的互联电脑（dev@gpubox:2201）：本机为它 spawn 的每一条 ssh 都带 `-p 2201`、目标是不带端口的 dev@gpubox（2026-12-24）。
 *
 * 把 node:child_process 的 spawn 换成只记参数的替身（ssh-exec.ts 与 local-run.ts 都从它 spawn），然后走生产的默认执行器：
 * 设置服务（探测、读主机指纹、邀请同事、列目录、登记工作区）、流式跟读、第一次连的读主机密钥（ssh -G）。
 * 替身一律回「Permission denied」退 255——不连任何机器，只看命令行。
 */
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

const spawned: { file: string; args: string[] }[] = [];

function fakeSpawn(file: string, args: readonly string[]): EventEmitter {
  spawned.push({ file, args: [...args] });
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: () => true,
  });
  // 「助手已经在了」的检查回 0，好让后面的助手调用也 spawn 出来；其余一律连不上
  const helperThere = (args.at(-1) ?? "").startsWith("test -f");
  setTimeout(() => {
    if (!helperThere) child.stderr.write("dev@gpubox: Permission denied (publickey).\n");
    child.stdout.end();
    child.stderr.end();
    child.emit("exit", helperThere ? 0 : 255, null);
    child.emit("close", helperThere ? 0 : 255, null);
  }, 5);
  return child;
}

mock.module("node:child_process", { namedExports: { spawn: fakeSpawn } });

const { CloudSetupService } = await import("./setup-service.ts");
const { createSystemSshStreamer } = await import("./ssh-exec.ts");
const { HostKeyService } = await import("./host-key.ts");

const PUBLIC_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOdmWXbfDXoJ5/sQjM7x1rx4/4bFsVTDDf5UVg2GEU6C dev@laptop";

/** 一条 ssh 的命令行里「端口 + -- + 目标」那一段 */
function tail(args: readonly string[]): string[] {
  const dash = args.indexOf("--");
  return args.slice(Math.max(0, dash - 2), dash + 2);
}

test("带端口的互联电脑：设置服务、流式跟读、读主机密钥的每一条 ssh 都是 -p 2201 -- dev@gpubox，没有一条的参数里还留着 :2201", async () => {
  const root = await mkdtemp(join(tmpdir(), "orbita-port-spawn-"));
  try {
    const configPath = join(root, "config", "remote.json");
    await mkdir(join(root, "config"), { recursive: true });
    await writeFile(configPath, JSON.stringify({ hosts: [{ id: "gpubox", name: "gpubox", ssh: "dev@gpubox:2201" }] }), "utf8");
    const setup = new CloudSetupService({ configPath, requestSidebarSync: () => undefined });

    await setup.probe({ id: "gpubox" });
    await setup.probe({ draft: { name: "gpubox", ssh: "dev@gpubox:2201", claudeConfigDir: null } });
    await setup.hostFingerprints("gpubox");
    await setup.authorizeKey({ computerId: "gpubox", key: PUBLIC_KEY });
    await setup.listDirs({ computerId: "gpubox", path: null });
    await setup.addWorkspace({ computerId: "gpubox", dir: "/home/dev/project", name: "project" });

    const streamed = new Promise<void>((resolve) => {
      createSystemSshStreamer({ controlDir: null })({ target: "dev@gpubox:2201", command: "true", onLine: () => undefined, onExit: () => resolve() });
    });
    await streamed;

    await new HostKeyService({ home: root, tempRoot: root }).scan("dev@gpubox:2201");

    const ssh = spawned.filter((call) => call.file === "ssh");
    assert.ok(ssh.length >= 5, `只 spawn 了 ${String(ssh.length)} 条 ssh`);
    assert.ok(
      ssh.some((call) => call.args[0] === "-G"),
      "读主机密钥没走到 ssh -G",
    );
    // 助手的调用（读主机指纹、邀请同事、列目录、登记工作区）也走到了 spawn
    assert.ok(
      ssh.filter((call) => (call.args.at(-1) ?? "").includes("helper")).length >= 4,
      ssh.map((call) => call.args.at(-1)).join("\n"),
    );
    for (const call of ssh) {
      assert.deepEqual(tail(call.args), ["-p", "2201", "--", "dev@gpubox"], call.args.join(" "));
      assert.ok(!call.args.some((arg) => arg.includes("gpubox:2201")), `参数里还留着端口：${call.args.join(" ")}`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("不带端口的互联电脑：命令行同以前，没有 -p", async () => {
  spawned.length = 0;
  const root = await mkdtemp(join(tmpdir(), "orbita-port-spawn-"));
  try {
    const configPath = join(root, "remote.json");
    await writeFile(configPath, JSON.stringify({ hosts: [{ id: "gpubox", name: "gpubox", ssh: "dev@gpubox" }] }), "utf8");
    const setup = new CloudSetupService({ configPath, requestSidebarSync: () => undefined });
    await setup.probe({ id: "gpubox" });
    await new HostKeyService({ home: root, tempRoot: root }).scan("dev@gpubox");
    const ssh = spawned.filter((call) => call.file === "ssh");
    assert.ok(ssh.length >= 2);
    for (const call of ssh) {
      assert.ok(!call.args.includes("-p"), call.args.join(" "));
      assert.equal(call.args[call.args.indexOf("--") + 1], "dev@gpubox");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
