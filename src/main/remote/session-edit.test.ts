/**
 * 主进程这一层：按快照先拒不是我的（不调助手）；我的经真助手改名、删除；快照里带不带 sessionEdits 跟着助手走。
 */
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isRemoteDeleteSessionArgs, isRemoteRenameSessionArgs, isRemoteSessionRef, type RemoteSnapshot } from "../../shared/remote-sessions.ts";
import { NO_SYMLINKS } from "../../shared/test-env.test-util.ts";
import { RemoteChatService } from "./chat-service.ts";
import type { RemoteConfig } from "./config.ts";
import { HelperCallError, HelperTransportError } from "./helper-client.ts";
import { deleteRemoteSession, renameRemoteSession, sessionEditFailure } from "./session-edit.ts";
import { syncRemote } from "./source.ts";
import type { SshExecRequest, SshExecResult } from "./ssh-exec.ts";
import { POSIX_ONLY, helperRequestOf, makeTestRig, nameOnRig, testPersonId, type TestRig } from "./test-rig.ts";
import { addRemoteWorkspace } from "./workspaces.ts";

const ME = testPersonId("a");
const SAM = testPersonId("b");
const MINE = "11111111-1111-4111-8111-111111111111";
const SAMS = "22222222-2222-4222-8222-222222222222";
const rigs: TestRig[] = [];

after(async () => {
  for (const rig of rigs) await rig.cleanup();
});

async function setUp(): Promise<{ rig: TestRig; chat: RemoteChatService; dir: string; sync: () => Promise<RemoteSnapshot>; syncs: () => number }> {
  const rig = await makeTestRig();
  rigs.push(rig);
  const dir = join(rig.home, "proj");
  await mkdir(dir, { recursive: true });
  await nameOnRig(rig, ME, "Alex");
  await nameOnRig(rig, SAM, "Sam");
  await addRemoteWorkspace(rig.exec, "local", { dir, name: "proj", identityId: ME });
  const cwd = await realpath(dir);
  const projects = join(rig.home, ".claude", "projects", "-proj");
  await mkdir(projects, { recursive: true });
  for (const [sid, text] of [
    [MINE, "我的那条"],
    [SAMS, "Sam 的那条"],
  ] as const) {
    const lines = [
      { type: "user", message: { role: "user", content: text }, cwd, uuid: "u1" },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "好" }] }, cwd, uuid: "a1" },
    ];
    await writeFile(join(projects, `${sid}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
  }
  await writeFile(
    join(rig.home, ".orbita-shared", "owners.json"),
    JSON.stringify({ owners: [{ sessionId: MINE, id: ME, at: 1 }, { sessionId: SAMS, id: SAM, at: 1 }] }),
  );
  const config: RemoteConfig = { hosts: [{ id: "local", name: "box", ssh: "local", claudeConfigDir: null, claudePath: null, me: { id: ME, name: "Alex" } }], links: [] };
  let snapshot: RemoteSnapshot | null = null;
  const sync = async (): Promise<RemoteSnapshot> => {
    snapshot = await syncRemote(rig.exec, { config, now: Date.now(), previous: snapshot });
    return snapshot;
  };
  let syncs = 0;
  const chat = new RemoteChatService({
    exec: rig.exec,
    loadConfig: () => Promise.resolve(config),
    getSnapshot: () => snapshot,
    requestSidebarSync: () => {
      syncs += 1;
    },
  });
  await sync();
  return { rig, chat, dir: cwd, sync, syncs: () => syncs };
}

const titleOf = (snapshot: RemoteSnapshot, id: string): string | undefined => snapshot.workspaces.flatMap((w) => w.sessions).find((s) => s.id === id)?.title;

describe("改名、删除我开的互联会话", () => {
  test("新助手的快照带 sessionEdits；改名后下一份快照用新标题、要了一次同步；空名回到自动的标题", { skip: POSIX_ONLY }, async () => {
    const { chat, dir, sync, syncs } = await setUp();
    const first = await sync();
    assert.equal(first.workspaces[0]?.sessionEdits, true);
    assert.deepEqual(await chat.renameSession({ host: "box", dir, sessionId: MINE, title: "新的名字" }), { ok: true });
    assert.equal(syncs(), 1);
    assert.equal(titleOf(await sync(), MINE), "新的名字");
    assert.deepEqual(await chat.renameSession({ host: "box", dir, sessionId: MINE, title: "" }), { ok: true });
    assert.equal(titleOf(await sync(), MINE), "我的那条");
  });

  test("快照里是别人的、是镜像：不调助手就拒", { skip: POSIX_ONLY }, async () => {
    const { rig, chat, dir } = await setUp();
    const calls = rig.calls();
    const sams = await chat.renameSession({ host: "box", dir, sessionId: SAMS, title: "x" });
    assert.equal(sams.ok ? null : sams.failure, "read-only");
    const deleted = await chat.deleteSession({ host: "box", dir, sessionId: SAMS });
    assert.equal(deleted.ok ? null : deleted.failure, "read-only");
    const mirror = await chat.deleteSession({ host: "box", dir, sessionId: MINE, mirror: { linkId: "l".repeat(32) } });
    assert.equal(mirror.ok ? null : mirror.failure, "read-only");
    assert.equal(rig.calls(), calls);
  });

  test("删掉之后快照里没有它，开着它的读到「不在了」", { skip: POSIX_ONLY }, async () => {
    const { chat, dir, sync } = await setUp();
    assert.deepEqual(await chat.deleteSession({ host: "box", dir, sessionId: MINE }), { ok: true });
    assert.equal(titleOf(await sync(), MINE), undefined);
    const read = await chat.read({ host: "box", dir, sessionId: MINE });
    assert.equal(read.ok ? null : read.failure, "missing");
  });

  test("助手的错误码翻成契约里的失败", () => {
    const code = (c: string): string => {
      const result = sessionEditFailure(new HelperCallError(c, "x"));
      return result.failure;
    };
    assert.equal(code("not-owner"), "read-only");
    assert.equal(code("running"), "running");
    assert.equal(code("not-found"), "missing");
    assert.equal(code("unreadable-file"), "unreadable");
    assert.equal(code("unknown-command"), "old-helper");
    assert.equal(sessionEditFailure(new HelperTransportError("timeout", "t")).failure, "offline");
  });

  test("读不出的那份：结果里是给人看的那条路径，~/.orbita-shared 下的与 ~/.claude 下的一样；说不出是哪份时不带", () => {
    const fileOf = (message: string): string | undefined => {
      const result = sessionEditFailure(new HelperCallError("unreadable-file", message));
      assert.equal(result.failure, "unreadable");
      return result.file;
    };
    assert.equal(fileOf("~/.claude/projects exists but could not be read; it was left as it is"), "~/.claude/projects");
    assert.equal(fileOf(`~/.claude/projects/-srv-ws/${MINE}.jsonl exists but could not be read; it was left as it is`), `~/.claude/projects/-srv-ws/${MINE}.jsonl`);
    assert.equal(fileOf(`~/.orbita-shared/agent/${MINE}/subs.json exists but could not be read; it was left as it is`), `~/.orbita-shared/agent/${MINE}/subs.json`);
    assert.equal(fileOf("~/.orbita-shared/agent/ exists but could not be read; it was left as it is"), "~/.orbita-shared/agent/");
    assert.equal(fileOf("subs.json: Permission denied"), undefined);
    assert.equal(fileOf("~/.claude/../.ssh/id exists but could not be read; it was left as it is"), undefined);
  });
});

describe("Claude Code 的会话记录读不出：删、改名点名那份，不回「不在了」", () => {
  async function refusedTwice(chat: RemoteChatService, dir: string, file: string): Promise<void> {
    for (const round of [1, 2]) {
      for (const result of [await chat.deleteSession({ host: "box", dir, sessionId: MINE }), await chat.renameSession({ host: "box", dir, sessionId: MINE, title: "x" })]) {
        assert.deepEqual(result.ok ? null : { failure: result.failure, file: result.file }, { failure: "unreadable", file }, `call ${String(round)}`);
      }
    }
  }

  test("~/.claude/projects 是悬空软链：点名 ~/.claude/projects", { skip: POSIX_ONLY || NO_SYMLINKS }, async () => {
    const { rig, chat, dir } = await setUp();
    const projects = join(rig.home, ".claude", "projects");
    await rename(projects, `${projects}.saved`);
    await symlink(join(rig.home, "nowhere"), projects);
    await refusedTwice(chat, dir, "~/.claude/projects");
  });

  test("一份会话文件是悬空软链：删、改名点名它；同步出的快照在那台的工作区上带着它，会话照样在快照里没被当成没了", { skip: POSIX_ONLY || NO_SYMLINKS }, async () => {
    const { rig, chat, dir, sync } = await setUp();
    const file = join(rig.home, ".claude", "projects", "-proj", `${MINE}.jsonl`);
    await rename(file, `${file}.saved`);
    await symlink(join(rig.home, "nowhere.jsonl"), file);
    await refusedTwice(chat, dir, `~/.claude/projects/-proj/${MINE}.jsonl`);
    for (const round of [1, 2]) {
      const snapshot = await sync();
      assert.deepEqual(snapshot.workspaces[0]?.recordsUnreadable, [`~/.claude/projects/-proj/${MINE}.jsonl`], `sync ${String(round)}`);
    }
    await rm(file);
    await rename(`${file}.saved`, file);
    assert.equal((await sync()).workspaces[0]?.recordsUnreadable, undefined);
    assert.deepEqual(await chat.renameSession({ host: "box", dir, sessionId: MINE, title: "好了" }), { ok: true });
  });
});

describe("发给助手之前", () => {
  test("标题去掉首尾空白再发；会话 id 不是 UUID 时一次都不连", { skip: POSIX_ONLY }, async () => {
    const { rig } = await setUp();
    const sent: Record<string, unknown>[] = [];
    let calls = 0;
    const exec = (request: SshExecRequest): Promise<SshExecResult> => {
      calls += 1;
      const payload = helperRequestOf(request);
      if (payload !== null) sent.push({ cmd: payload.cmd, ...payload.args });
      return rig.exec(request);
    };
    await renameRemoteSession(exec, "local", { sessionId: MINE, title: "  新的名字 \n", identityId: ME });
    assert.deepEqual(sent.filter((each) => each["cmd"] === "session-rename").map((each) => each["title"]), ["新的名字"]);
    const before = calls;
    for (const bad of ["../x", "", MINE.toUpperCase().replace(/-/g, "")]) {
      await assert.rejects(renameRemoteSession(exec, "local", { sessionId: bad, title: "x", identityId: ME }), (error: unknown) => error instanceof HelperCallError && error.code === "invalid");
      await assert.rejects(deleteRemoteSession(exec, "local", { sessionId: bad, identityId: ME }), (error: unknown) => error instanceof HelperCallError && error.code === "invalid");
    }
    assert.equal(calls, before, "不合法的 id 不连互联电脑");
  });

  test("入参带着镜像的（我本机会话的只读副本）：改名、删除都不收", () => {
    const ref = { host: "box", dir: "/w", sessionId: MINE };
    assert.equal(isRemoteDeleteSessionArgs(ref), true);
    assert.equal(isRemoteRenameSessionArgs({ ...ref, title: "x" }), true);
    const mirror = { linkId: "lk-0123456789abcdef" };
    assert.equal(isRemoteSessionRef({ ...ref, mirror }), true, "带着镜像本身是合法的会话引用");
    assert.equal(isRemoteDeleteSessionArgs({ ...ref, mirror }), false);
    assert.equal(isRemoteRenameSessionArgs({ ...ref, title: "x", mirror }), false);
  });
});

test("老助手：list 不回 sessionEdits，快照里也没有（菜单就不出改名、删除）", async () => {
  const ok = (data: unknown): SshExecResult => ({ code: 0, stdout: `${JSON.stringify({ ok: true, data })}\n`, stderr: "", timedOut: false, spawnError: null });
  const exec = (request: SshExecRequest): Promise<SshExecResult> => {
    if (helperRequestOf(request)?.cmd === "list") {
      return Promise.resolve(ok({ me: { id: ME, name: "Alex" }, workspaces: [{ id: "ws-000000000001", dir: "/w", name: "w", sessions: [] }] }));
    }
    return Promise.resolve(ok(null));
  };
  const config: RemoteConfig = { hosts: [{ id: "h", name: "box", ssh: "box", claudeConfigDir: null, claudePath: null, me: { id: ME, name: "Alex" } }], links: [] };
  const snapshot = await syncRemote(exec, { config, now: Date.now(), previous: null });
  assert.equal(snapshot.workspaces.length, 1);
  assert.equal(snapshot.workspaces[0]?.sessionEdits, undefined);
});
