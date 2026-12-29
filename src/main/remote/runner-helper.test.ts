/**
 * 助手里执行器上传、核对与回合收尾的每一道关，直接对临时 home 调真的助手脚本；
 * 以及客户端上传循环在回执原地打转时一定会停。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, stat } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { join } from "node:path";
import { RUNNER_VERSION, runnerFileName } from "../../shared/remote-agent.ts";
import { runnerPackage, runnerScript, testProvider } from "./agent-test-rig.ts";
import { startAgentTurn } from "./agent-turns.ts";
import { callHelper, ensureHelper, HelperCallError } from "./helper-client.ts";
import { installRunner } from "./runner-install.ts";
import { stopTurn } from "./turns.ts";
import { addRemoteWorkspace } from "./workspaces.ts";
import { POSIX_ONLY, makeTestRig, nameOnRig, testPersonId, waitFor, type TestRig } from "./test-rig.ts";

const ME = { identityId: testPersonId("a") };
const SID = "cccccccc-3333-4333-8333-cccccccccccc";

const sha = (data: Buffer): string => createHash("sha256").update(data).digest("hex");
const runnerName = (hex: string): string => `orbita-runner-v${String(RUNNER_VERSION)}-linux-x64-${hex.slice(0, 16)}`;

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function runnerFiles(rig: TestRig): Promise<string[]> {
  const dir = join(rig.home, ".orbita-shared", "runner");
  return (await readdir(dir).catch(() => [])).filter((name) => !name.endsWith(".lock")).sort();
}

async function put(rig: TestRig, helper: string, name: string, offset: number, total: number, chunk: Buffer): Promise<{ installed: boolean; partBytes: number }> {
  return callHelper(rig.exec, "local", helper, { cmd: "runner-put", args: { name, offset, total } }, 30_000, chunk.toString("base64"));
}

async function commit(rig: TestRig, helper: string, args: { name: string; sha256: string; gzSha256: string; total: number }): Promise<unknown> {
  return callHelper(rig.exec, "local", helper, { cmd: "runner-commit", args });
}

function codeIs(code: string): (error: unknown) => boolean {
  return (error: unknown) => {
    assert.ok(error instanceof HelperCallError, String(error));
    assert.equal(error.code, code, error.message);
    return true;
  };
}

describe("助手：执行器上传与核对", { skip: POSIX_ONLY }, () => {
  test("runner-put 只接在现有长度之后：错位的、跳空的、超出总长的一段都不写，回现有长度", async () => {
    const rig = await makeTestRig();
    try {
      const helper = await ensureHelper(rig.exec, "local");
      const name = runnerName("a".repeat(64));
      const part = join(rig.home, ".orbita-shared", "runner", `${name}.gz.part`);
      const data = Buffer.from("0123456789abcdefghij");
      assert.deepEqual(await put(rig, helper, name, 0, 20, data.subarray(0, 10)), { installed: false, partBytes: 10 });
      assert.deepEqual(await put(rig, helper, name, 5, 20, data.subarray(5, 15)), { installed: false, partBytes: 10 }, "overlapping chunk");
      assert.deepEqual(await put(rig, helper, name, 0, 20, data.subarray(0, 10)), { installed: false, partBytes: 10 }, "repeated chunk");
      assert.deepEqual(await put(rig, helper, name, 15, 20, data.subarray(15, 20)), { installed: false, partBytes: 10 }, "gap");
      assert.deepEqual(await put(rig, helper, name, 10, 12, data.subarray(10, 20)), { installed: false, partBytes: 10 }, "past the total");
      assert.deepEqual((await readFile(part)).toString(), "0123456789");
      assert.deepEqual(await put(rig, helper, name, 10, 20, data.subarray(10, 20)), { installed: false, partBytes: 20 });
      assert.deepEqual(await readFile(part), data);
      assert.deepEqual(await put(rig, helper, name, 0, 8, data.subarray(0, 8)), { installed: false, partBytes: 8 }, "a part longer than the file is dropped");
    } finally {
      await rig.cleanup();
    }
  });

  test("runner-commit：压缩包能解开但 sha256 不对，删掉坏的那份，最终名下没有文件", async () => {
    const rig = await makeTestRig();
    try {
      const helper = await ensureHelper(rig.exec, "local");
      const pkg = runnerPackage(runnerScript(500));
      const name = runnerFileName(pkg.build);
      const gz = await pkg.readGz(0, pkg.build.gzBytes);
      await put(rig, helper, name, 0, gz.length, gz);
      await assert.rejects(commit(rig, helper, { name, sha256: pkg.build.sha256, gzSha256: "0".repeat(64), total: gz.length }), codeIs("checksum"));
      assert.deepEqual(await runnerFiles(rig), []);
    } finally {
      await rig.cleanup();
    }
  });

  test("runner-commit：解开后的执行器 sha256 不对，两份都删，最终名下没有文件", async () => {
    const rig = await makeTestRig();
    try {
      const helper = await ensureHelper(rig.exec, "local");
      const gz = gzipSync(Buffer.from("#!/bin/sh\necho hi\n"));
      const claimed = "b".repeat(64);
      const name = runnerName(claimed);
      await put(rig, helper, name, 0, gz.length, gz);
      await assert.rejects(commit(rig, helper, { name, sha256: claimed, gzSha256: sha(gz), total: gz.length }), codeIs("checksum"));
      assert.deepEqual(await runnerFiles(rig), []);
    } finally {
      await rig.cleanup();
    }
  });

  test("runner-commit：名字里的 16 位不是 sha256 的开头，直接拒，什么都不装", async () => {
    const rig = await makeTestRig();
    try {
      const helper = await ensureHelper(rig.exec, "local");
      const binary = Buffer.from("#!/bin/sh\necho hi\n");
      const gz = gzipSync(binary);
      const name = runnerName("c".repeat(64));
      await put(rig, helper, name, 0, gz.length, gz);
      await assert.rejects(commit(rig, helper, { name, sha256: sha(binary), gzSha256: sha(gz), total: gz.length }), codeIs("invalid"));
      assert.equal(await exists(join(rig.home, ".orbita-shared", "runner", name)), false);
    } finally {
      await rig.cleanup();
    }
  });

  test("runner-commit：只传了一半，回 incomplete，已传的留着等续传，最终名下没有文件", async () => {
    const rig = await makeTestRig();
    try {
      const helper = await ensureHelper(rig.exec, "local");
      const pkg = runnerPackage(runnerScript(3000));
      const name = runnerFileName(pkg.build);
      const half = Math.floor(pkg.build.gzBytes / 2);
      await put(rig, helper, name, 0, pkg.build.gzBytes, await pkg.readGz(0, half));
      await assert.rejects(commit(rig, helper, { name, sha256: pkg.build.sha256, gzSha256: pkg.build.gzSha256, total: pkg.build.gzBytes }), codeIs("incomplete"));
      assert.deepEqual(await runnerFiles(rig), [`${name}.gz.part`]);
      assert.equal((await readFile(join(rig.home, ".orbita-shared", "runner", `${name}.gz.part`))).length, half);
    } finally {
      await rig.cleanup();
    }
  });
});

describe("客户端上传循环：回执原地打转也会停", { skip: POSIX_ONLY }, () => {
  const replying = (rig: TestRig, partBytes: (offset: number, n: number) => number): { exec: typeof rig.exec; puts: () => number } => {
    let n = 0;
    const exec: typeof rig.exec = async (request) => {
      const stdin = request.stdin ?? "";
      if (!stdin.startsWith('{"cmd":"runner-put"')) return rig.exec(request);
      n += 1;
      const offset = Number(/"offset":(\d+)/.exec(stdin)?.[1] ?? 0);
      return { code: 0, stdout: `${JSON.stringify({ ok: true, data: { installed: false, partBytes: partBytes(offset, n) } })}\n`, stderr: "", timedOut: false, spawnError: null };
    };
    return { exec, puts: () => n };
  };

  for (const [label, reply] of [
    ["一直回 0", () => 0],
    ["越过总长（错位的一段也被接下了）", (offset: number) => offset + 5000],
    ["进一步退一步", (_offset: number, n: number) => (n % 2 === 1 ? 600 : 300)],
  ] as const) {
    test(label, async () => {
      const rig = await makeTestRig();
      try {
        const pkg = runnerPackage(runnerScript(3000));
        const fake = replying(rig, reply);
        const result = await installRunner({ exec: fake.exec, target: "local", source: async () => pkg, chunkBytes: 512, onState: () => undefined });
        assert.equal(result.ok ? null : result.failure, "upload");
        assert.ok(fake.puts() <= Math.ceil(pkg.build.gzBytes / 512) * 3 + 8, `bounded: ${String(fake.puts())} puts`);
      } finally {
        await rig.cleanup();
      }
    });
  }
});

describe("助手：开回合与收尾", { skip: POSIX_ONLY }, () => {
  async function prepare(rig: TestRig): Promise<string> {
    const workDir = join(rig.home, "proj");
    await mkdir(workDir, { recursive: true });
    await nameOnRig(rig, ME.identityId, "Alex");
    await addRemoteWorkspace(rig.exec, "local", { dir: workDir, name: "测试工作区", ...ME });
    return workDir;
  }

  const start = (rig: TestRig, runner: string, dir: string, requestId?: string) =>
    startAgentTurn(rig.exec, "local", {
      ...(requestId === undefined ? {} : { requestId }),
      dir,
      sessionId: SID,
      prompt: "x",
      runner,
      provider: testProvider("http://127.0.0.1:9/v1"),
      label: { name: "我的服务", kind: "openai" },
      modelId: "canned-model",
      thinkingLevel: "off",
      ...ME,
    });

  test("agent-start：不在任何共享工作区里的目录拒，什么都不留", async () => {
    const rig = await makeTestRig();
    try {
      await prepare(rig);
      const outside = join(rig.root, "elsewhere");
      await mkdir(outside, { recursive: true });
      const installed = await installRunner({ exec: rig.exec, target: "local", source: async () => runnerPackage(runnerScript()), onState: () => undefined });
      assert.ok(installed.ok);
      await assert.rejects(start(rig, installed.name, outside), codeIs("unknown-workspace"));
      assert.equal(await exists(join(rig.home, ".orbita-shared", "agent", SID)), false);
    } finally {
      await rig.cleanup();
    }
  });

  test("agent-start 带来的请求 id 记进账本的 start 行，turn-starts 原样回给认这一笔的交接", async () => {
    const rig = await makeTestRig();
    try {
      const workDir = await prepare(rig);
      const installed = await installRunner({ exec: rig.exec, target: "local", source: async () => runnerPackage("#!/bin/sh\ncat > /dev/null\n"), onState: () => undefined });
      assert.ok(installed.ok);
      const request = "5e5e5e5e-0000-4000-8000-0000000000a1";
      const started = await start(rig, installed.name, workDir, request);
      assert.ok(started.started);
      const ledger = join(rig.home, ".orbita-shared", "ledger.jsonl");
      const entries = async (): Promise<{ kind?: string; turnId?: string; requestId?: string }[]> =>
        (await readFile(ledger, "utf8").catch(() => "")).split("\n").filter((line) => line.trim() !== "").map((line) => JSON.parse(line) as { kind?: string });
      await waitFor(async () => (await entries()).some((entry) => entry.kind === "turn"), 20_000, "turn ended");
      assert.equal((await entries()).find((entry) => entry.kind === "start")?.requestId, request);
      const helper = await ensureHelper(rig.exec, "local");
      const answer = (await callHelper(rig.exec, "local", helper, { cmd: "turn-starts", args: { sessionId: SID } })) as { turns: { turnId: string; requestId?: string }[]; requestIds?: boolean };
      assert.equal(answer.requestIds, true);
      assert.deepEqual(answer.turns.map((turn) => [turn.turnId, turn.requestId]), [[started.turnId, request]]);
    } finally {
      await rig.cleanup();
    }
  });

  test("--run-agent：有意停下的回合不算执行器崩了，即使执行器是被信号杀掉的", async () => {
    const rig = await makeTestRig();
    try {
      const workDir = await prepare(rig);
      const installed = await installRunner({ exec: rig.exec, target: "local", source: async () => runnerPackage("#!/bin/sh\nexec sleep 30\n"), onState: () => undefined });
      assert.ok(installed.ok);
      const started = await start(rig, installed.name, workDir);
      assert.ok(started.started);
      const runs = join(rig.home, ".orbita-shared", "runs", SID);
      await waitFor(async () => exists(join(runs, `${started.turnId}.pid`)), 20_000, "turn running");
      const stopped = await stopTurn(rig.exec, "local", { sessionId: SID, turnId: started.turnId, ...ME });
      assert.equal(stopped.stopped, true);
      await waitFor(async () => !(await exists(join(runs, `${started.turnId}.pid`))), 20_000, "turn ended");
      const events = (await readFile(join(runs, `${started.turnId}.ndjson`), "utf8")).trim().split("\n");
      const last = JSON.parse(events.at(-1) ?? "{}") as { type?: string; is_error?: boolean; result?: string };
      assert.deepEqual([last.type, last.is_error, last.result], ["result", false, ""]);
      const done = JSON.parse(await readFile(join(rig.home, ".orbita-shared", "agent", SID, "last.json"), "utf8")) as { ok: boolean };
      assert.equal(done.ok, true);
    } finally {
      await rig.cleanup();
    }
  });
});
