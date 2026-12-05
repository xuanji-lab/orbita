/**
 * 助手脚本（helper.ts 里的 python）的集成测试：把 HELPER_SOURCE 写到临时目录，
 * 用真 python3 跑——与生产里「上传到服务器再跑」是同一份字节，python 写坏了这里当场红。
 *
 * HOME 指向临时目录，里面摆合成的 Claude Code 会话文件、工作区名单、账本、runs/pid；
 * tailscale 用假的可执行文件（PATH 前置）扮演。不碰真服务器的任何东西。
 */
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HELPER_SOURCE } from "./helper.ts";

let root = "";
let home = "";
let helperPath = "";
let fakeBin = "";
const sleepers: ChildProcess[] = [];

before(async () => {
  root = await mkdtemp(join(tmpdir(), "orbita-helper-test-"));
  home = join(root, "home");
  helperPath = join(root, "helper.py");
  fakeBin = join(root, "bin");
  await mkdir(home, { recursive: true });
  await mkdir(fakeBin, { recursive: true });
  await writeFile(helperPath, HELPER_SOURCE, "utf8");
});

after(async () => {
  for (const sleeper of sleepers) sleeper.kill("SIGKILL");
  await rm(root, { recursive: true, force: true });
});

interface HelperReply {
  code: number | null;
  json: { ok: boolean; data?: unknown; error?: { code: string; message: string } } | null;
  raw: string;
}

function runHelper(payload: unknown, env: Record<string, string> = {}): Promise<HelperReply> {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [helperPath, encoded], {
      env: { PATH: `${fakeBin}:/usr/bin:/bin:/opt/homebrew/bin`, HOME: home, ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => {
      const line = stdout.split("\n").filter((l) => l.trim() !== "").at(-1) ?? "";
      let json: HelperReply["json"] = null;
      try {
        json = JSON.parse(line) as HelperReply["json"];
      } catch {
        json = null;
      }
      resolve({ code, json, raw: `${stdout}\n${stderr}` });
    });
  });
}

/** 写一条合成会话文件；lines 是 JSONL 的行对象，mtimeMs 决定「多久没动」 */
async function makeSession(project: string, sid: string, lines: unknown[], mtimeMs: number): Promise<void> {
  const dir = join(home, ".claude", "projects", project);
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${sid}.jsonl`);
  await writeFile(path, lines.map((line) => JSON.stringify(line)).join("\n") + "\n", "utf8");
  const at = new Date(mtimeMs);
  await utimes(path, at, at);
}

/** 原样写会话文件内容（transcript 测试要控制结尾有没有换行） */
async function makeSessionRaw(project: string, sid: string, raw: string): Promise<void> {
  const dir = join(home, ".claude", "projects", project);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${sid}.jsonl`), raw, "utf8");
}

async function writeRegistry(dirs: { id: string; dir: string; name: string }[]): Promise<void> {
  const shared = join(home, ".orbita-shared");
  await mkdir(shared, { recursive: true });
  await writeFile(
    join(shared, "workspaces.json"),
    JSON.stringify({
      workspaces: dirs.map((d) => ({ ...d, createdBy: { id: "me@example.com", name: "Alex Lin" }, createdAt: 1 })),
    }),
    "utf8",
  );
}

const SID_A = "11111111-1111-4111-8111-111111111111";
const SID_B = "22222222-2222-4222-8222-222222222222";
const SID_C = "33333333-3333-4333-8333-333333333333";
const SID_D = "44444444-4444-4444-8444-444444444444";

function userLine(cwd: string, text: string): unknown {
  return { type: "user", message: { role: "user", content: text }, cwd, uuid: "u1", timestamp: "2026-12-01T00:00:00Z" };
}
function assistantText(cwd: string): unknown {
  return {
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text: "说完了" }] },
    cwd,
    uuid: "a1",
    timestamp: "2026-12-01T00:00:10Z",
  };
}

describe("helper whoami", () => {
  test("没有 SSH_CONNECTION / tailscale：自报身份，verified=false", async () => {
    const reply = await runHelper({ cmd: "whoami", args: { name: "Alex", device: "test-mac" } });
    assert.equal(reply.code, 0);
    assert.deepEqual(reply.json, {
      ok: true,
      data: { id: "claimed:Alex", name: "Alex", device: "test-mac", verified: false },
    });
  });

  test("有 tailscale：按 SSH_CONNECTION 的来源 IP 查出 verified 身份", async () => {
    // 假 tailscale：whois --json <ip> 回固定身份（真 tailscale 的输出形状）
    const fake = join(fakeBin, "tailscale");
    await writeFile(
      fake,
      '#!/bin/sh\nprintf \'{"UserProfile":{"LoginName":"me@example.com","DisplayName":"Alex Lin"}}\'\n',
      "utf8",
    );
    await chmod(fake, 0o755);
    const reply = await runHelper(
      { cmd: "whoami", args: { name: "Alex", device: "test-mac" } },
      { SSH_CONNECTION: "100.64.1.5 51234 100.64.0.10 22" },
    );
    assert.equal(reply.code, 0);
    const data = (reply.json as { data: { id: string; name: string; verified: boolean } }).data;
    assert.deepEqual(data, { id: "me@example.com", name: "Alex Lin", device: "test-mac", verified: true });
  });
});

describe("helper list", () => {
  test("名单空 / 没有名单文件：workspaces 是空", async () => {
    const reply = await runHelper({ cmd: "list", args: {} });
    assert.equal(reply.code, 0);
    assert.deepEqual((reply.json as { data: unknown }).data, { workspaces: [] });
  });

  test("归属按会话的 cwd（不靠目录名转义猜），嵌套取最长；标题三级兜底；坏行跳过；非 UUID 跳过", async () => {
    const now = Date.now();
    // 登记的目录得真存在（不存在会带 missing 标记）：在临时 HOME 旁边造真的
    const workDir = join(root, "work");
    const nestedDir = join(workDir, "nested");
    await mkdir(join(nestedDir, "deep"), { recursive: true });
    await mkdir(join(workDir, "other"), { recursive: true });
    await writeRegistry([
      { id: "ws-a", dir: workDir, name: "大目录" },
      { id: "ws-b", dir: nestedDir, name: "嵌套" },
      { id: "ws-c", dir: join(root, "gone"), name: "没了的目录" }, // 故意不建
    ]);
    // 项目目录名是转义出来的，故意与 cwd 对不上：归属必须看 cwd
    await makeSession("-work", SID_A, [
      { type: "queue-operation", operation: "enqueue" }, // 非消息行
      userLine(join(nestedDir, "deep"), "嵌套目录里的会话"),
      { type: "ai-title", aiTitle: "AI 起的名" },
      { type: "custom-title", customTitle: "用户改的名" },
      { type: "broken json 行" },
      assistantText(join(nestedDir, "deep")),
    ], now - 3 * 60 * 60 * 1000);
    await makeSession("-work", SID_B, [userLine(join(workDir, "other"), "大目录的会话"), assistantText(join(workDir, "other"))], now - 30 * 60 * 1000);
    await makeSession("-work", "not-a-uuid", [userLine(workDir, "不是会话文件")], now);
    const reply = await runHelper({ cmd: "list", args: {} });
    assert.equal(reply.code, 0);
    const data = (reply.json as { data: { workspaces: unknown[] } }).data;
    assert.deepEqual(data.workspaces, [
      {
        id: "ws-a",
        dir: workDir,
        name: "大目录",
        missing: false,
        sessions: [
          {
            id: SID_B,
            dir: workDir,
            title: "大目录的会话",
            state: "waiting",
            lastActiveAt: now - 30 * 60 * 1000,
            author: null,
            drivenBy: null,
            lastDrivenBy: null,
          },
        ],
      },
      {
        id: "ws-b",
        dir: nestedDir,
        name: "嵌套",
        missing: false,
        sessions: [
          {
            id: SID_A,
            dir: nestedDir,
            title: "用户改的名", // custom-title 赢过 ai-title
            state: "waiting",
            lastActiveAt: now - 3 * 60 * 60 * 1000,
            author: null,
            drivenBy: null,
            lastDrivenBy: null,
          },
        ],
      },
      { id: "ws-c", dir: join(root, "gone"), name: "没了的目录", missing: true, sessions: [] },
    ]);
  });

  test("状态口径：API 错误收尾 failed；新鲜用户行 running；陈旧用户行 / 正常说完 waiting", async () => {
    const now = Date.now();
    await writeRegistry([{ id: "ws-s", dir: "/states", name: "状态" }]);
    await makeSession("-states", SID_A, [userLine("/states", "问"), { type: "assistant", isApiErrorMessage: true, message: { role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "API Error: 500" }] }, cwd: "/states" }], now - 10 * 60 * 1000);
    await makeSession("-states", SID_B, [userLine("/states", "刚发的话")], now - 30 * 1000);
    await makeSession("-states", SID_C, [userLine("/states", "三天前发的话，没人理")], now - 3 * 24 * 60 * 60 * 1000);
    await makeSession("-states", SID_D, [
      userLine("/states", "问"),
      { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "Bash", input: {} }] }, cwd: "/states" },
    ], now - 20 * 1000);
    const reply = await runHelper({ cmd: "list", args: {} });
    const data = (reply.json as { data: { workspaces: { sessions: { id: string; state: string }[] }[] } }).data;
    const states = new Map(data.workspaces[0]?.sessions.map((s) => [s.id, s.state]));
    assert.equal(states.get(SID_A), "failed");
    assert.equal(states.get(SID_B), "running"); // 用户行 + 2 分钟内
    assert.equal(states.get(SID_C), "waiting"); // 用户行但陈旧（主进程再按 24h 降 idle）
    assert.equal(states.get(SID_D), "running"); // tool_use + 2 分钟内
  });

  test("署名与「最后一轮谁发的」来自账本；活着的回合 = running + drivenBy", async () => {
    const now = Date.now();
    await writeRegistry([{ id: "ws-l", dir: "/ledger", name: "账本" }]);
    await makeSession("-ledger", SID_A, [userLine("/ledger", "问"), assistantText("/ledger")], now - 60 * 1000);
    const shared = join(home, ".orbita-shared");
    const me = { id: "me@example.com", name: "Alex Lin", device: "mac", verified: true };
    const sam = { id: "partner@example.com", name: "Sam Lee", device: "mbp", verified: true };
    await writeFile(
      join(shared, "ledger.jsonl"),
      [
        JSON.stringify({ t: 1, sessionId: SID_A, turnId: "t1", kind: "start", by: me, cwd: "/ledger", title: "问" }),
        JSON.stringify({ t: 2, sessionId: SID_A, turnId: "t2", kind: "turn", by: sam, cwd: "/ledger", title: "问" }),
      ].join("\n") + "\n",
      "utf8",
    );
    // 活着的回合：pid 文件指向一个真活着的进程
    const sleeper = spawn("sleep", ["30"]);
    sleepers.push(sleeper);
    await mkdir(join(shared, "runs", SID_A), { recursive: true });
    await writeFile(join(shared, "runs", SID_A, "t3.pid"), JSON.stringify({ pid: sleeper.pid, turnId: "t3", by: sam }), "utf8");
    const reply = await runHelper({ cmd: "list", args: {} });
    const data = (reply.json as { data: { workspaces: { sessions: Record<string, unknown>[] }[] } }).data;
    const found = data.workspaces[0]?.sessions[0];
    assert.equal(found?.["state"], "running"); // 活着的回合压过文件尾口径
    assert.deepEqual(found?.["author"], me); // 第一个 start = 署名
    assert.deepEqual(found?.["lastDrivenBy"], sam); // 最近一条 turn = 最后一轮谁发的
    assert.deepEqual(found?.["drivenBy"], sam); // pid 文件里的 by = 正在让它干活的人
  });

  test("~/.orbita-shared 权限收紧：775 / 664 的老树，跑一次助手就收成 0700 / 0600", async () => {
    const shared = join(home, ".orbita-shared");
    await mkdir(join(shared, "bin"), { recursive: true });
    await mkdir(join(shared, "runs", SID_A), { recursive: true });
    await writeFile(join(shared, "ledger.jsonl"), "", "utf8");
    await writeFile(join(shared, "runs", SID_A, "t1.ndjson"), "", "utf8");
    // 故意放宽（老版本 umask 落出来的样子）
    await chmod(shared, 0o775);
    await chmod(join(shared, "bin"), 0o775);
    await chmod(join(shared, "runs", SID_A), 0o775);
    await chmod(join(shared, "ledger.jsonl"), 0o664);
    await chmod(join(shared, "runs", SID_A, "t1.ndjson"), 0o664);
    const reply = await runHelper({ cmd: "list", args: {} });
    assert.equal(reply.code, 0);
    assert.equal((await stat(shared)).mode & 0o777, 0o700);
    assert.equal((await stat(join(shared, "bin"))).mode & 0o777, 0o700);
    assert.equal((await stat(join(shared, "runs", SID_A))).mode & 0o777, 0o700);
    assert.equal((await stat(join(shared, "ledger.jsonl"))).mode & 0o777, 0o600);
    assert.equal((await stat(join(shared, "runs", SID_A, "t1.ndjson"))).mode & 0o777, 0o600);
  });

  test("坏调用：非 base64 / 未知命令 → ok:false，退出码 1", async () => {
    const bad = await new Promise<HelperReply>((resolve, reject) => {
      const child = spawn("python3", [helperPath, "!!!not-base64!!!"], { env: { PATH: "/usr/bin:/bin", HOME: home } });
      let stdout = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, json: JSON.parse(stdout) as HelperReply["json"], raw: stdout }));
    });
    assert.equal(bad.code, 1);
    assert.equal(bad.json?.ok, false);
    assert.equal(bad.json?.error?.code, "bad-invocation");
    const unknown = await runHelper({ cmd: "rm-rf", args: {} });
    assert.equal(unknown.code, 1);
    assert.equal(unknown.json?.error?.code, "unknown-command");
  });
});

describe("helper transcript", () => {
  const SID_T = "55555555-5555-4555-8555-555555555555";
  const SID_OUTSIDE = "66666666-6666-4666-8666-666666666666";
  const SID_MISSING = "77777777-7777-4777-8777-777777777777";

  test("从偏移回完整行（不切半行）、偏移前进、带账本回合；没读完的半行留给下次", async () => {
    const now = Date.now();
    const workDir = join(root, "t-work");
    await mkdir(workDir, { recursive: true });
    await writeRegistry([{ id: "ws-t", dir: workDir, name: "看记录" }]);
    const line1 = JSON.stringify(userLine(workDir, "第一句"));
    const line2 = JSON.stringify(assistantText(workDir));
    // 最后一条故意不写换行（正在写入的半行）
    await makeSessionRaw("-t-work", SID_T, `${line1}\n${line2}\n{"type":"user","message":{"role":"user","content":"写一半`);
    const me = { id: "me@example.com", name: "Alex Lin", device: "mac", verified: true };
    const shared = join(home, ".orbita-shared");
    await mkdir(shared, { recursive: true });
    await writeFile(
      join(shared, "ledger.jsonl"),
      `${JSON.stringify({ t: now - 5000, sessionId: SID_T, turnId: "t1abc1234567", kind: "start", by: me, cwd: workDir, title: "第一句" })}\n`,
      "utf8",
    );
    const first = await runHelper({ cmd: "transcript", args: { sessionId: SID_T, offset: 0 } });
    assert.equal(first.code, 0);
    const data = (first.json as { data: { lines: string[]; offset: number; size: number; live: unknown; turns: unknown[] } }).data;
    assert.deepEqual(data.lines, [line1, line2]); // 半行没回来
    assert.ok(data.offset < data.size); // 半行还在服务器上没读
    assert.equal(data.live, null);
    assert.deepEqual(data.turns, [{ turnId: "t1abc1234567", t: now - 5000, by: me, title: "第一句" }]);
    // 半行补全之后再读：从上次偏移接着来，拿到完整的那条
    const line3 = JSON.stringify(userLine(workDir, "写完了"));
    await makeSessionRaw("-t-work", SID_T, `${line1}\n${line2}\n${line3}\n`);
    const second = await runHelper({ cmd: "transcript", args: { sessionId: SID_T, offset: data.offset } });
    const data2 = (second.json as { data: { lines: string[]; offset: number; size: number } }).data;
    assert.deepEqual(data2.lines, [line3]);
    assert.equal(data2.offset, data2.size);
  });

  test("不属于任何已登记工作区的会话：forbidden；不存在：not-found；活回合带 turnId 与署名", async () => {
    const workDir = join(root, "t-work2");
    await mkdir(workDir, { recursive: true });
    await writeRegistry([{ id: "ws-t2", dir: workDir, name: "看记录2" }]);
    await makeSession("-elsewhere", SID_OUTSIDE, [userLine("/not/registered", "别处的会话")], Date.now());
    const forbidden = await runHelper({ cmd: "transcript", args: { sessionId: SID_OUTSIDE, offset: 0 } });
    assert.equal(forbidden.json?.error?.code, "forbidden");
    const missing = await runHelper({ cmd: "transcript", args: { sessionId: SID_MISSING, offset: 0 } });
    assert.equal(missing.json?.error?.code, "not-found");
    // 活回合：pid 文件指向活着的进程
    await makeSession("-t-work2", SID_T, [userLine(workDir, "在看")], Date.now());
    const sleeper = spawn("sleep", ["30"]);
    sleepers.push(sleeper);
    const sam = { id: "partner@example.com", name: "Sam Lee", device: "mbp", verified: true };
    const shared = join(home, ".orbita-shared");
    await mkdir(join(shared, "runs", SID_T), { recursive: true });
    await writeFile(join(shared, "runs", SID_T, "t9abc1234567.pid"), JSON.stringify({ pid: sleeper.pid, turnId: "t9abc1234567", by: sam }), "utf8");
    const live = await runHelper({ cmd: "transcript", args: { sessionId: SID_T, offset: 0 } });
    const liveData = (live.json as { data: { live: { turnId: string; by: { id: string } } } }).data;
    assert.equal(liveData.live.turnId, "t9abc1234567");
    assert.equal(liveData.live.by.id, sam.id);
  });
});
