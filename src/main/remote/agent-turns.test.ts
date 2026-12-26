/**
 * 用自己的模型跑的回合，经本地 shell 执行器走生产同一条命令路径：执行器是真的回合引擎（node 跑 linked-runner.ts），
 * 模型是本机回环上的假服务（OpenAI 兼容的流式接口），密钥是假的。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { RUNNER_VERSION, runnerFileName, type RunnerBuild, type RunnerTarget } from "../../shared/remote-agent.ts";
import type { ProviderSecrets } from "../../shared/agent-ipc.ts";
import { startAgentTurn } from "./agent-turns.ts";
import { followRequest, parseFollowEvent, type FollowEvent } from "./follow.ts";
import { callHelper, ensureHelper, HelperCallError } from "./helper-client.ts";
import { installRunner, type RunnerPackage } from "./runner-install.ts";
import { startTurn, stopTurn } from "./turns.ts";
import { addRemoteWorkspace } from "./workspaces.ts";
import { installFakeClaude, makeTestRig, nameOnRig, sleep, testPersonId, waitFor, type TestRig } from "./test-rig.ts";

const REPO = resolve(fileURLToPath(import.meta.url), "../../../..");
const ME = { identityId: testPersonId("a") };
const SAM = { identityId: testPersonId("b") };
const KEY = "sk-test-NEVER-ON-DISK-5d1f0c";
const SID = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const SID2 = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";
const LINUX: RunnerTarget = { os: "linux", arch: "x64" };

type Step = { text: string; delayMs?: number } | { tool: { name: string; args: Record<string, unknown> } } | { hold: Promise<void> };

/** 回环上的假模型：每个请求按顺序取一份回答；取完了回一句 ok */
async function cannedModel(replies: Step[][]): Promise<{ url: string; requests: () => number; authorizations: string[]; close: () => Promise<void> }> {
  let served = 0;
  const authorizations: string[] = [];
  const server: Server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      authorizations.push(String(req.headers.authorization ?? ""));
      const steps = replies[served] ?? [{ text: "ok" }];
      served += 1;
      res.writeHead(200, { "content-type": "text/event-stream" });
      const base = { id: "c", object: "chat.completion.chunk", created: 1, model: "canned" };
      const write = (delta: Record<string, unknown>, finish: string | null = null): void => {
        res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      };
      void (async () => {
        let tool = false;
        for (const step of steps) {
          if ("hold" in step) await step.hold;
          else if ("tool" in step) {
            tool = true;
            write({ role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: step.tool.name, arguments: JSON.stringify(step.tool.args) } }] });
          } else {
            if (step.delayMs !== undefined) await sleep(step.delayMs);
            write({ role: "assistant", content: step.text });
          }
        }
        write({}, tool ? "tool_calls" : "stop");
        res.end("data: [DONE]\n\n");
      })();
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${String(port)}/v1`,
    requests: () => served,
    authorizations,
    close: () =>
      new Promise((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

function provider(url: string): ProviderSecrets {
  return { id: "canned", api: "openai-completions", baseUrl: url, apiKey: KEY, models: [{ id: "canned-model", contextWindow: 32000, maxTokens: 4000 }] };
}

/** 假执行器：真的回合引擎，由测试进程自己的 node 跑源码；padding 让压缩包大到要分好几块传 */
function runnerScript(padding = 0): string {
  let filler = "";
  let block = String(padding);
  while (filler.length < padding) {
    block = createHash("sha256").update(block).digest("hex");
    filler += block;
  }
  if (padding > 0) filler = `# ${filler.slice(0, padding)}\n`;
  return `#!/bin/sh\n${filler}exec "${process.execPath}" "${join(REPO, "src", "agent", "linked-runner.ts")}"\n`;
}

function packageOf(script: string | Buffer, override: Partial<RunnerBuild> = {}): RunnerPackage {
  const binary = Buffer.isBuffer(script) ? script : Buffer.from(script, "utf8");
  const gz = gzipSync(binary);
  const sha = (data: Buffer): string => createHash("sha256").update(data).digest("hex");
  const build: RunnerBuild = { version: RUNNER_VERSION, target: LINUX, sha256: sha(binary), bytes: binary.length, gzSha256: sha(gz), gzBytes: gz.length, ...override };
  return { build, readGz: async (offset, length) => gz.subarray(offset, offset + length) };
}

async function prepare(rig: TestRig): Promise<string> {
  const workDir = join(rig.root, "proj");
  await mkdir(workDir, { recursive: true });
  await writeFile(join(workDir, "notes.txt"), "line one\n", "utf8");
  await nameOnRig(rig, ME.identityId, "Alex");
  await nameOnRig(rig, SAM.identityId, "Sam");
  await addRemoteWorkspace(rig.exec, "local", { dir: workDir, name: "测试工作区", ...ME });
  return workDir;
}

async function install(rig: TestRig, script = runnerScript()): Promise<string> {
  const result = await installRunner({ exec: rig.exec, target: "local", source: async () => packageOf(script), onState: () => undefined });
  assert.ok(result.ok, JSON.stringify(result));
  return result.name;
}

interface Follower {
  events: FollowEvent[];
  kill: () => void;
  exited: Promise<void>;
}

async function follow(rig: TestRig, sessionId: string, offset: number): Promise<Follower> {
  const helperPath = await ensureHelper(rig.exec, "local");
  const request = followRequest(helperPath, { sessionId, offset, extra: { pollMs: 40, heartbeatSec: 5 } });
  const events: FollowEvent[] = [];
  let resolveExit: () => void = () => undefined;
  const exited = new Promise<void>((done) => (resolveExit = done));
  const stream = rig.stream({
    target: "local",
    command: request.command,
    stdin: request.stdin,
    onLine: (line) => {
      const event = parseFollowEvent(line);
      if (event !== null) events.push(event);
    },
    onExit: () => resolveExit(),
  });
  return { events, kill: () => stream.kill(), exited };
}

function linesOf(events: readonly FollowEvent[]): { lines: string[]; offset: number } {
  const lines: string[] = [];
  let offset = 0;
  for (const event of events) {
    if (event.kind === "hello") offset = event.offset;
    if (event.kind === "lines") {
      assert.equal(event.from, offset, "lines continue exactly where the last batch ended");
      lines.push(...event.lines);
      offset = event.offset;
    }
  }
  return { lines, offset };
}

function turnEnd(events: readonly FollowEvent[]): Extract<FollowEvent, { kind: "turn-end" }> | undefined {
  return events.find((event): event is Extract<FollowEvent, { kind: "turn-end" }> => event.kind === "turn-end");
}

/** 不随次而变的部分：去掉 id 与时间 */
function shape(line: string): unknown {
  const strip = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(strip);
    if (typeof value !== "object" || value === null) return value;
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value)) {
      if (key === "id" || key === "timestamp" || key === "genMs") continue;
      out[key] = strip(inner);
    }
    return out;
  };
  return strip(JSON.parse(line));
}

async function allFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await allFiles(path)));
    else if (entry.isFile()) out.push(path);
  }
  return out;
}

async function assertKeyNowhere(rig: TestRig): Promise<number> {
  const files = await allFiles(rig.root);
  for (const path of files) {
    const data = await readFile(path);
    for (const needle of [KEY, Buffer.from(KEY).toString("base64"), Buffer.from(KEY).toString("hex")]) {
      assert.ok(!data.includes(Buffer.from(needle)), `the key is in ${path}`);
    }
  }
  return files.length;
}

async function agentStart(rig: TestRig, runner: string, workDir: string, sessionId: string, prompt: string, url: string, who = ME) {
  return startAgentTurn(rig.exec, "local", {
    dir: workDir,
    sessionId,
    prompt,
    runner,
    provider: provider(url),
    label: { name: "我的服务", kind: "openai" },
    modelId: "canned-model",
    thinkingLevel: "off",
    ...who,
  });
}

async function waitEnd(rig: TestRig, sessionId: string, turnId: string): Promise<void> {
  const pid = join(rig.home, ".orbita-shared", "runs", sessionId, `${turnId}.pid`);
  const started = join(rig.home, ".orbita-shared", "runs", sessionId, `${turnId}.started`);
  await waitFor(async () => (await exists(started)) && !(await exists(pid)), 20_000, "turn ended");
}

async function exists(path: string): Promise<boolean> {
  try {
    await readFile(path);
    return true;
  } catch {
    return false;
  }
}

describe("执行器上传（经 SshExecutor 的接缝）", () => {
  test("断在半路：下一次从互联电脑上已有的长度续传；回执丢了也不重复写；传完核对 sha256 才可执行", async () => {
    const rig = await makeTestRig();
    try {
      const pkg = packageOf(runnerScript(6000));
      assert.ok(pkg.build.gzBytes > 3000, "the package spans several chunks");
      let puts = 0;
      const dropping = (mode: "before" | "after", at: number): typeof rig.exec => async (request) => {
        const isPut = (request.stdin ?? "").startsWith('{"cmd":"runner-put"');
        if (isPut) puts += 1;
        if (isPut && puts === at && mode === "before") return { code: 255, stdout: "", stderr: "Connection reset", timedOut: false, spawnError: null };
        const result = await rig.exec(request);
        if (isPut && puts === at && mode === "after") return { code: 255, stdout: "", stderr: "Connection reset", timedOut: false, spawnError: null };
        return result;
      };
      const states: string[] = [];
      const first = await installRunner({ exec: dropping("before", 2), target: "local", source: async () => pkg, chunkBytes: 1024, onState: (s) => states.push(s.phase === "uploading" ? `up:${String(s.sent)}` : s.phase) });
      assert.deepEqual(first.ok ? null : first.failure, "offline");
      assert.deepEqual(states.slice(0, 3), ["preparing", "up:0", "up:1024"]);
      assert.equal(states.at(-1), "failed");
      const name = runnerFileName(pkg.build);
      const part = join(rig.home, ".orbita-shared", "runner", `${name}.gz.part`);
      assert.equal((await readFile(part)).length, 1024);
      puts = 0;
      const resumed: string[] = [];
      const second = await installRunner({ exec: dropping("after", 1), target: "local", source: async () => pkg, chunkBytes: 1024, onState: (s) => resumed.push(s.phase === "uploading" ? `up:${String(s.sent)}` : s.phase) });
      assert.equal(second.ok ? null : second.failure, "offline");
      assert.equal(resumed[1], "up:1024", "resumes from what the computer already has");
      assert.equal((await readFile(part)).length, 2048, "the chunk whose reply was lost did land");
      puts = 0;
      const third = await installRunner({ exec: rig.exec, target: "local", source: async () => pkg, chunkBytes: 1024, onState: () => undefined });
      assert.ok(third.ok);
      const installed = join(rig.home, ".orbita-shared", "runner", name);
      assert.equal(createHash("sha256").update(await readFile(installed)).digest("hex"), pkg.build.sha256);
      assert.equal(await exists(part), false);
      const again: string[] = [];
      await installRunner({ exec: rig.exec, target: "local", source: async () => pkg, onState: (s) => again.push(s.phase) });
      assert.deepEqual(again, ["preparing", "ready"], "already there: nothing is sent");
    } finally {
      await rig.cleanup();
    }
  });

  test("压缩包被换了：核对不过，坏的那份删掉，句子是 checksum；下一次从头传", async () => {
    const rig = await makeTestRig();
    try {
      const good = packageOf(runnerScript(2000));
      const bad: RunnerPackage = { build: good.build, readGz: async (offset, length) => Buffer.alloc(length, offset === 0 ? 0x1f : 0x41) };
      const failed = await installRunner({ exec: rig.exec, target: "local", source: async () => bad, chunkBytes: 512, onState: () => undefined });
      assert.equal(failed.ok ? null : failed.failure, "checksum");
      const dir = join(rig.home, ".orbita-shared", "runner");
      assert.deepEqual((await readdir(dir)).filter((name) => !name.endsWith(".lock")), []);
      const fixed = await installRunner({ exec: rig.exec, target: "local", source: async () => good, chunkBytes: 512, onState: () => undefined });
      assert.ok(fixed.ok);
    } finally {
      await rig.cleanup();
    }
  });

  test("两个人同时往没有执行器的电脑上传同一份：都成功，文件完好", async () => {
    const rig = await makeTestRig();
    try {
      const pkg = packageOf(runnerScript(9000));
      const run = () => installRunner({ exec: rig.exec, target: "local", source: async () => pkg, chunkBytes: 700, onState: () => undefined });
      const [a, b] = await Promise.all([run(), run()]);
      assert.ok(a.ok && b.ok);
      const installed = join(rig.home, ".orbita-shared", "runner", runnerFileName(pkg.build));
      assert.equal(createHash("sha256").update(await readFile(installed)).digest("hex"), pkg.build.sha256);
    } finally {
      await rig.cleanup();
    }
  });

  test("更新：新的一份放在旧的旁边；没人用的旧份删掉，正在跑的那份与更高版本的留着；不支持的系统直接说", async () => {
    const rig = await makeTestRig();
    try {
      const dir = join(rig.home, ".orbita-shared", "runner");
      const oldName = await install(rig, runnerScript(10));
      const busyName = await install(rig, runnerScript(20));
      assert.deepEqual((await readdir(dir)).filter((n) => n.startsWith("orbita-runner") && !n.includes(".")), [busyName], "the unused older one is gone");
      assert.notEqual(oldName, busyName);
      const runs = join(rig.home, ".orbita-shared", "runs", SID);
      await mkdir(runs, { recursive: true });
      await writeFile(join(runs, "0123456789ab.pid"), JSON.stringify({ pid: process.pid, runner: busyName }), "utf8");
      const newer = `orbita-runner-v${String(RUNNER_VERSION + 1)}-linux-x64-${"e".repeat(16)}`;
      await writeFile(join(dir, newer), "#!/bin/sh\n", { mode: 0o700 });
      const mine = await install(rig, runnerScript(30));
      const left = (await readdir(dir)).filter((n) => n.startsWith("orbita-runner") && !n.includes(".")).sort();
      assert.deepEqual(left, [busyName, mine, newer].sort());
      const helperPath = await ensureHelper(rig.exec, "local");
      const odd = async () => ({ code: 0, stdout: '{"ok":true,"data":{"system":"Windows","machine":"AMD64"}}\n', stderr: "", timedOut: false, spawnError: null });
      const exec: typeof rig.exec = (request) => ((request.stdin ?? "").includes('"runner-state"') ? odd() : rig.exec(request));
      const refused = await installRunner({ exec, target: "local", source: async () => packageOf("x"), onState: () => undefined });
      assert.equal(refused.ok ? null : refused.failure, "unsupported-platform");
      assert.ok(helperPath.includes("helper-"));
    } finally {
      await rig.cleanup();
    }
  });
});

describe("用自己的模型跑的回合（真回合引擎 + 回环上的假模型）", () => {
  test("断开跟随、再接上：转录完整、按序、不重；与不断开的一轮一样；密钥不在任何留下的文件里", async () => {
    const rig = await makeTestRig();
    const slow: Step[] = Array.from({ length: 12 }, (_, i) => ({ text: `片段${String(i)} `, delayMs: 120 }));
    const model = await cannedModel([[{ tool: { name: "bash", args: { command: "echo hi-from-bash" } } }], slow, [{ tool: { name: "bash", args: { command: "echo hi-from-bash" } } }], slow]);
    try {
      const workDir = await prepare(rig);
      const runner = await install(rig);
      const started = await agentStart(rig, runner, workDir, SID, "说点什么", model.url);
      assert.ok(started.started);
      const first = await follow(rig, SID, 0);
      await waitFor(async () => first.events.filter((e) => e.kind === "delta").length >= 3, 20_000, "some deltas");
      first.kill();
      await first.exited;
      const cut = linesOf(first.events);
      assert.ok(cut.lines.length >= 3, "header, prompt and the tool call were already read");
      await sleep(400);
      const second = await follow(rig, SID, cut.offset);
      await waitFor(async () => turnEnd(second.events) !== undefined, 20_000, "turn end after reattach");
      second.kill();
      await second.exited;
      const rest = linesOf(second.events);
      const joined = [...cut.lines, ...rest.lines];
      const onDisk = (await readFile(join(rig.home, ".orbita-shared", "agent", SID, "log.jsonl"), "utf8")).trim().split("\n");
      assert.deepEqual(joined, onDisk, "complete, in order, no duplicates");
      assert.deepEqual(JSON.parse(onDisk[0] ?? ""), { orbita: "session-jsonl", version: 1 });
      const ended = turnEnd(second.events);
      assert.equal(ended?.result?.isError, false);
      await waitEnd(rig, SID, started.turnId);

      const whole = await agentStart(rig, runner, workDir, SID2, "说点什么", model.url);
      assert.ok(whole.started);
      const straight = await follow(rig, SID2, 0);
      await waitFor(async () => turnEnd(straight.events) !== undefined, 20_000, "uninterrupted turn end");
      straight.kill();
      await straight.exited;
      assert.deepEqual(linesOf(straight.events).lines.map(shape), joined.map(shape), "the same transcript as an uninterrupted run");
      const texts = joined.map((line) => JSON.stringify(shape(line)));
      assert.ok(texts.some((text) => text.includes("hi-from-bash")), "the bash tool ran in the workspace");
      assert.ok(model.authorizations.every((header) => header === `Bearer ${KEY}`), "the key reached the model");
      await waitEnd(rig, SID2, whole.turnId);
      const scanned = await assertKeyNowhere(rig);
      assert.ok(scanned > 10);
    } finally {
      await model.close();
      await rig.cleanup();
    }
  });

  test("续一轮：同一会话第二句接着上一轮的本子；密钥每一轮重新经 stdin 交来", async () => {
    const rig = await makeTestRig();
    const model = await cannedModel([[{ text: "第一句的回答" }], [{ text: "第二句的回答" }]]);
    try {
      const workDir = await prepare(rig);
      const runner = await install(rig);
      const one = await agentStart(rig, runner, workDir, SID, "第一句", model.url);
      assert.ok(one.started);
      await waitEnd(rig, SID, one.turnId);
      const two = await agentStart(rig, runner, workDir, SID, "第二句", model.url);
      assert.ok(two.started);
      await waitEnd(rig, SID, two.turnId);
      const log = (await readFile(join(rig.home, ".orbita-shared", "agent", SID, "log.jsonl"), "utf8")).trim().split("\n").slice(1);
      const roles = log.map((line) => (JSON.parse(line) as { role: string }).role);
      assert.deepEqual(roles, ["user", "assistant", "user", "assistant"]);
      assert.ok(log[3]?.includes("第二句的回答"));
      const pi = await readdir(join(rig.home, ".orbita-shared", "agent", SID, "pi"), { recursive: true });
      assert.equal(pi.filter((name) => String(name).endsWith(".jsonl")).length, 1, "one pi book, continued");
      const helperPath = await ensureHelper(rig.exec, "local");
      const list = await callHelper<{ workspaces: { sessions: { id: string; state: string; author: unknown; agent?: unknown }[] }[] }>(rig.exec, "local", helperPath, { cmd: "list", args: {} });
      const item = list.workspaces.flatMap((workspace) => workspace.sessions).find((session) => session.id === SID);
      assert.equal(item?.state, "waiting");
      assert.deepEqual(item?.agent, { provider: { name: "我的服务", kind: "openai", id: "canned" }, modelId: "canned-model" });
      assert.ok(JSON.stringify(item?.author).includes(ME.identityId));
      await assertKeyNowhere(rig);
    } finally {
      await model.close();
      await rig.cleanup();
    }
  });

  test("停：执行器收到停止，半截回答照常落下，回合正常结束；会话可以接着说", async () => {
    const rig = await makeTestRig();
    let release: () => void = () => undefined;
    const held = new Promise<void>((done) => (release = done));
    const model = await cannedModel([[{ text: "开头" }, { hold: held }, { text: "不会到这里" }], [{ text: "停之后的回答" }]]);
    try {
      const workDir = await prepare(rig);
      const runner = await install(rig);
      const started = await agentStart(rig, runner, workDir, SID, "说很长", model.url);
      assert.ok(started.started);
      await waitFor(async () => model.requests() >= 1, 20_000, "model asked");
      await sleep(300);
      const pids = JSON.parse(await readFile(join(rig.home, ".orbita-shared", "runs", SID, `${started.turnId}.pid`), "utf8")) as { pid: number; runnerPid: number };
      for (const pid of [pids.pid, pids.runnerPid]) {
        for (const view of ["cmdline", "environ"]) {
          const data = await readFile(`/proc/${String(pid)}/${view}`).catch(() => null);
          if (data !== null) assert.ok(!data.includes(Buffer.from(KEY)), `the key is in /proc/${String(pid)}/${view}`);
        }
      }
      const stopped = await stopTurn(rig.exec, "local", { sessionId: SID, turnId: started.turnId, ...ME });
      assert.equal(stopped.stopped, true);
      await waitEnd(rig, SID, started.turnId);
      release();
      const events = (await readFile(join(rig.home, ".orbita-shared", "runs", SID, `${started.turnId}.ndjson`), "utf8")).trim().split("\n");
      const last = JSON.parse(events.at(-1) ?? "{}") as { type: string; is_error: boolean };
      assert.deepEqual([last.type, last.is_error], ["result", false]);
      const next = await agentStart(rig, runner, workDir, SID, "再来", model.url);
      assert.ok(next.started);
      await waitEnd(rig, SID, next.turnId);
      const log = await readFile(join(rig.home, ".orbita-shared", "agent", SID, "log.jsonl"), "utf8");
      assert.ok(log.includes("停之后的回答"));
    } finally {
      release();
      await model.close();
      await rig.cleanup();
    }
  });

  test("执行器死了：回合以失败收尾，原因可读（runner: …）；列表里是 failed；会话还能接着说", async () => {
    const rig = await makeTestRig();
    let release: () => void = () => undefined;
    const held = new Promise<void>((done) => (release = done));
    const model = await cannedModel([[{ text: "开头" }, { hold: held }], [{ text: "活过来了" }]]);
    try {
      const workDir = await prepare(rig);
      const runner = await install(rig);
      const started = await agentStart(rig, runner, workDir, SID, "说", model.url);
      assert.ok(started.started);
      await waitFor(async () => model.requests() >= 1, 20_000, "model asked");
      const pid = JSON.parse(await readFile(join(rig.home, ".orbita-shared", "runs", SID, `${started.turnId}.pid`), "utf8")) as { runnerPid: number };
      process.kill(pid.runnerPid, "SIGKILL");
      await waitEnd(rig, SID, started.turnId);
      release();
      const events = (await readFile(join(rig.home, ".orbita-shared", "runs", SID, `${started.turnId}.ndjson`), "utf8")).trim().split("\n");
      const last = JSON.parse(events.at(-1) ?? "{}") as { is_error: boolean; result: string };
      assert.equal(last.is_error, true);
      assert.equal(last.result, "runner: the runner stopped unexpectedly (killed by signal 9)");
      const helperPath = await ensureHelper(rig.exec, "local");
      const list = await callHelper<{ workspaces: { sessions: { id: string; state: string }[] }[] }>(rig.exec, "local", helperPath, { cmd: "list", args: {} });
      assert.equal(list.workspaces.flatMap((workspace) => workspace.sessions).find((session) => session.id === SID)?.state, "failed");
      const next = await agentStart(rig, runner, workDir, SID, "再来", model.url);
      assert.ok(next.started);
      await waitEnd(rig, SID, next.turnId);
      assert.ok((await readFile(join(rig.home, ".orbita-shared", "agent", SID, "log.jsonl"), "utf8")).includes("活过来了"));
      await assertKeyNowhere(rig);
    } finally {
      release();
      await model.close();
      await rig.cleanup();
    }
  });

  test("引擎在第一句定下：Claude Code 的会话不能换成自己的模型，自己的模型的会话也不能交给 Claude Code；队友不能替我说；没装执行器先说", async () => {
    const rig = await makeTestRig({ FAKE_CLAUDE_SLEEP: "0" });
    const model = await cannedModel([[{ text: "好" }]]);
    try {
      const workDir = await prepare(rig);
      const claudePath = await installFakeClaude(rig, join(rig.root, "record.txt"));
      const missing = `orbita-runner-v${String(RUNNER_VERSION)}-linux-x64-${"0".repeat(16)}`;
      await assert.rejects(agentStart(rig, missing, workDir, SID, "x", model.url), (error: unknown) => error instanceof HelperCallError && error.code === "no-runner");
      const runner = await install(rig);
      const cc = await startTurn(rig.exec, "local", { dir: workDir, sessionId: SID, prompt: "Claude Code 开的", claudePath, ...ME });
      assert.ok(cc.started);
      await sleep(500);
      await assert.rejects(agentStart(rig, runner, workDir, SID, "换引擎", model.url), (error: unknown) => error instanceof HelperCallError && error.code === "engine");
      const mine = await agentStart(rig, runner, workDir, SID2, "我的模型开的", model.url);
      assert.ok(mine.started);
      await waitEnd(rig, SID2, mine.turnId);
      await assert.rejects(
        startTurn(rig.exec, "local", { dir: workDir, sessionId: SID2, prompt: "换引擎", resume: true, claudePath, ...ME }),
        (error: unknown) => error instanceof HelperCallError && error.code === "engine",
      );
      await assert.rejects(agentStart(rig, runner, workDir, SID2, "替他说", model.url, SAM), (error: unknown) => error instanceof HelperCallError && error.code === "not-owner");
    } finally {
      await model.close();
      await rig.cleanup();
    }
  });
});

describe("留在互联电脑上的文件", () => {
  test("执行器是 0700、名字带内容哈希；会话目录与回合文件都是只给自己的权限", async () => {
    const rig = await makeTestRig();
    const model = await cannedModel([[{ text: "好" }]]);
    try {
      const workDir = await prepare(rig);
      const runner = await install(rig);
      const started = await agentStart(rig, runner, workDir, SID, "x", model.url);
      assert.ok(started.started);
      await waitEnd(rig, SID, started.turnId);
      const mode = async (path: string): Promise<number> => (await stat(path)).mode & 0o777;
      assert.equal(await mode(join(rig.home, ".orbita-shared", "runner", runner)), 0o700);
      assert.equal(await mode(join(rig.home, ".orbita-shared", "agent", SID)), 0o700);
      for (const name of ["session.json", "log.jsonl", "last.json"]) assert.equal(await mode(join(rig.home, ".orbita-shared", "agent", SID, name)), 0o600, name);
      const session = JSON.parse(await readFile(join(rig.home, ".orbita-shared", "agent", SID, "session.json"), "utf8")) as Record<string, unknown>;
      assert.deepEqual(Object.keys(session).sort(), ["agent", "by", "createdAt", "dir", "sessionId", "title"]);
    } finally {
      await model.close();
      await rig.cleanup();
    }
  });
});
