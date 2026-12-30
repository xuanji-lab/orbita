/**
 * 验收矩阵 S4：互联电脑上的 subs.json、parked-comments.json、people.json 坏了。
 * 拒，且说的那句点出是哪一份；修好之后照常；改写这几份时认不出的条目与顶层别的键原样留着。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RemoteSessionEditResult, RemoteSnapshot, RemoteWorkspace } from "../../shared/remote-sessions.ts";
import { ensureHelper, helperCommand, helperStdin } from "./helper-client.ts";
import { RemoteService } from "./service.ts";
import { deleteRemoteSession, renameRemoteSession, sessionEditFailure } from "./session-edit.ts";
import type { SshExecutor } from "./ssh-exec.ts";
import { POSIX_ONLY, makeTestRig, pathThere, waitFor } from "./test-rig.ts";
import { HELPER_WAIT_MS, ME, S1, WS_SHARED, copiesDir, inSync, linkWorkspace, makeScenarioApp, meta, renderedShare, rendererModule, settled, userItem, viewOf } from "./scenario-rig.test-util.ts";

const SAM = "bb".repeat(16);
const WS = "ws-0123456789ab";
const LINK = "lk-0123456789abcdef";
const COPY = "11111111-1111-4111-8111-111111111111";
const PARENT = "44444444-4444-4444-8444-444444444444";
const SUB = "55555555-5555-4555-8555-555555555555";
const ANCHOR = { turn: 1, role: "assistant", text: "x", before: "", after: "" };

interface Reply {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; message: string };
}

interface Box {
  root: string;
  home: string;
  shared: string;
  ws: string;
  exec: SshExecutor;
  run: (cmd: string, args: Record<string, unknown>) => Promise<Reply>;
}

/** 互联电脑 = test-rig 的临时 HOME，助手经 ensureHelper 装上、经 rig 的执行器调（同客户端的路） */
async function withBox(body: (box: Box) => Promise<void>): Promise<void> {
  const rig = await makeTestRig();
  const shared = join(rig.home, ".orbita-shared");
  const ws = join(rig.home, "ws");
  await mkdir(ws, { recursive: true });
  await mkdir(shared, { recursive: true });
  await writeFile(
    join(shared, "people.json"),
    JSON.stringify({
      people: [
        { id: ME, name: "Alex Lin", createdAt: 1, updatedAt: 1 },
        { id: SAM, name: "Sam Lee", createdAt: 1, updatedAt: 1 },
      ],
    }),
  );
  await writeFile(join(shared, "workspaces.json"), JSON.stringify({ workspaces: [{ id: WS, dir: ws, name: "ws", createdBy: { id: ME }, createdAt: 1 }] }));
  try {
    const helper = await ensureHelper(rig.exec, "local");
    const run = async (cmd: string, args: Record<string, unknown>): Promise<Reply> => {
      const result = await rig.exec({ target: "local", command: helperCommand(helper), stdin: helperStdin({ cmd, args }), timeoutMs: HELPER_WAIT_MS });
      return JSON.parse(result.stdout.split("\n").filter((line) => line.trim() !== "").at(-1) ?? "") as Reply;
    };
    await body({ root: rig.root, home: rig.home, shared, ws, exec: rig.exec, run });
  } finally {
    await rig.cleanup();
  }
}

type Messages = { readonly linkedEdit: unknown };

/** 删互联会话没删成时界面那一句（中英） */
async function sessionFailedLines(result: Extract<RemoteSessionEditResult, { ok: false }>): Promise<string[]> {
  const { sessionFailedLine } = await rendererModule<{ sessionFailedLine: (result: Extract<RemoteSessionEditResult, { ok: false }>, computer: string, t: Messages) => string }>("shell/share-text.ts");
  const { en } = await rendererModule<{ en: Messages }>("messages-en.ts");
  const { zh } = await rendererModule<{ zh: Messages }>("messages-zh.ts");
  return [sessionFailedLine(result, "Lab box", en), sessionFailedLine(result, "Lab box", zh)];
}

async function deleteThroughClient(box: Box, sessionId: string): Promise<RemoteSessionEditResult> {
  try {
    await deleteRemoteSession(box.exec, "local", { sessionId, identityId: ME });
    return { ok: true };
  } catch (error) {
    return sessionEditFailure(error);
  }
}

function ok(reply: Reply): Record<string, unknown> {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.data ?? {};
}

function refusedNaming(reply: Reply, file: RegExp): void {
  assert.equal(reply.ok, false, `refused (${JSON.stringify(reply)})`);
  assert.match(reply.error?.message ?? "", file, `the refusal names the file (${JSON.stringify(reply.error)})`);
}

async function readJson(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
}

async function agentParent(box: Box): Promise<string> {
  const dir = join(box.shared, "agent", PARENT);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "session.json"), JSON.stringify({ sessionId: PARENT, dir: box.ws, title: "发起会话", createdAt: 1, by: { id: ME } }));
  await writeFile(join(dir, "log.jsonl"), `${JSON.stringify({ orbita: "session-jsonl", version: 1 })}\n`);
  await writeFile(
    join(box.shared, "owners.json"),
    JSON.stringify({
      owners: [
        { sessionId: PARENT, id: ME, at: 1 },
        { sessionId: SUB, id: ME, at: 1, via: "agent" },
      ],
    }),
  );
  return join(dir, "subs.json");
}

const SUB_ENTRY = { sessionId: SUB, agent: "claude-code", title: "子会话", at: 1, turnId: "aaaaaaaaaaaa" };
const FOREIGN_SUB = { sessionId: "66666666-6666-4666-8666-666666666666", agent: "a-newer-agent", title: "新版本建的", at: 2, turnId: "bbbbbbbbbbbb" };

describe("S4 · subs.json 坏了", { skip: POSIX_ONLY }, () => {
  test("S4 · subs.json 坏了 · 删发起会话拒、点出 agent/<id>/subs.json · 修好之后照常删", async () => {
    await withBox(async (box) => {
      const subs = await agentParent(box);
      await writeFile(subs, '{"subs": [');
      for (const call of ["call 1", "call 2"]) {
        const result = await deleteThroughClient(box, PARENT);
        assert.ok(!result.ok && result.failure === "unreadable", `${call}: refused as unreadable (${JSON.stringify(result)})`);
        assert.equal(result.file, `~/.orbita-shared/agent/${PARENT}/subs.json`, `${call}: the result names the file`);
        for (const line of await sessionFailedLines(result)) assert.ok(line.includes(`~/.orbita-shared/agent/${PARENT}/subs.json`), `${call}: the line names the file: ${line}`);
        assert.ok(await pathThere(join(box.shared, "agent", PARENT, "log.jsonl")), `${call}: the parent stays`);
      }
      await writeFile(subs, JSON.stringify({ subs: [SUB_ENTRY] }));
      assert.deepEqual(await deleteThroughClient(box, PARENT), { ok: true }, "deleted once repaired");
      assert.equal(await pathThere(join(box.shared, "agent", PARENT, "log.jsonl")), false, "deleted once repaired");
    });
  });

  test("S4 · subs.json 改写（sub-state 记下已报告）· 认不出的子会话条目与顶层别的键原样留着", async () => {
    await withBox(async (box) => {
      const subs = await agentParent(box);
      await writeFile(subs, JSON.stringify({ v: 1, writtenBy: "a newer helper", subs: [SUB_ENTRY, FOREIGN_SUB, "not-an-object"] }));
      ok(await box.run("sub-state", { identityId: ME, parentId: PARENT, sessionId: SUB, turnId: SUB_ENTRY.turnId }));
      const after = await readJson(subs);
      assert.equal(after["writtenBy"], "a newer helper", `top-level keys stay (${JSON.stringify(after)})`);
      assert.equal(after["v"], 1, "top-level keys stay");
      const entries = after["subs"] as unknown[];
      assert.ok(entries.some((each) => JSON.stringify(each) === JSON.stringify(FOREIGN_SUB)), `an entry this helper does not know stays as it was (${JSON.stringify(entries)})`);
      assert.ok(entries.includes("not-an-object"), "a non-object entry stays");
    });
  });
});

async function linkWithReferredComment(box: Box): Promise<void> {
  ok(await box.run("mirror-link", { identityId: ME, linkId: LINK, cloudWorkspaceId: WS }));
  const sessions = join(box.shared, "mirrors", LINK, "sessions");
  await writeFile(join(sessions, `${COPY}.meta.json`), JSON.stringify({ sessionId: COPY, generation: 1, bytes: 0, title: "副本", referred: true }));
  ok(await box.run("comment-post", { identityId: SAM, workspaceId: WS, about: COPY, link: LINK, text: "这里看看", anchor: ANCHOR }));
}

describe("S4 · parked-comments.json 坏了", { skip: POSIX_ONLY }, () => {
  test("S4 · parked-comments.json 改写（停止共享挪开引用副本上的评论）· 认不出的条目与顶层别的键原样留着", async () => {
    await withBox(async (box) => {
      await linkWithReferredComment(box);
      const parked = join(box.shared, "parked-comments.json");
      const foreign = { id: "n-from-a-newer-helper", kind: "something-new", owner: ME, parkedAt: Date.now() };
      await writeFile(parked, JSON.stringify({ v: 1, writtenBy: "a newer helper", notes: [foreign] }));
      ok(await box.run("mirror-unlink", { identityId: ME, linkId: LINK }));
      const after = await readJson(parked);
      assert.equal(after["writtenBy"], "a newer helper", `top-level keys stay (${JSON.stringify(after)})`);
      const notes = after["notes"] as unknown[];
      assert.ok(notes.some((each) => JSON.stringify(each) === JSON.stringify(foreign)), `an entry this helper does not know stays as it was (${JSON.stringify(notes)})`);
      assert.ok(notes.some((each) => typeof each === "object" && each !== null && Reflect.get(each, "about") === COPY), "the comment on the referred copy was parked");
    });
  });

  test("S4 · parked-comments.json 坏了、停止共享 · 第一次、第二次：副本留着，那一行点出这份文件、说副本还没删、不说过一会儿再试 · 修好之后在普通重试里删掉", async () => {
    const app = await makeScenarioApp({ tuning: { slowRetryMs: 400 } });
    try {
      await app.store.ensureSession(meta(S1, WS_SHARED, app.work));
      await app.store.record(S1, userItem("共享着的一条"));
      const linkId = await linkWorkspace(app, WS_SHARED);
      await waitFor(async () => inSync(app, linkId, S1), HELPER_WAIT_MS, "uploaded");
      await settled(app, linkId, "normal");
      const parked = join(app.rig.home, ".orbita-shared", "parked-comments.json");
      await writeFile(parked, "{坏了");
      const linkFile = join(copiesDir(app, linkId), "link.json");
      const lines: { en: string; zh: string }[] = [];
      for (const call of ["call 1", "call 2"]) {
        const result = await app.mirror.unlink({ localWorkspaceId: WS_SHARED });
        assert.equal(result.ok && result.deleted, false, `${call}: not reported as deleted (${JSON.stringify(result)})`);
        assert.ok(await pathThere(linkFile), `${call}: the copy is still on the linked computer`);
        const view = viewOf(app, linkId);
        assert.ok(view !== undefined, `${call}: the link is still listed`);
        assert.equal(view.state, "pending-unlink", `${call}: ${JSON.stringify(view)}`);
        assert.ok(view.failure?.reason === "damaged" && view.failure.file === "parked-comments.json", `${call}: the view names the file (${JSON.stringify(view.failure)})`);
        const rendered = await renderedShare(view);
        lines.push({ en: rendered.en.state, zh: rendered.zh.state });
      }
      await writeFile(parked, JSON.stringify({ v: 1, notes: [] }));
      await waitFor(async () => !(await pathThere(linkFile)), HELPER_WAIT_MS, "the withdrawal completes within the ordinary retry");
      for (const { en, zh } of lines) {
        for (const line of [en, zh]) {
          assert.ok(line.includes("~/.orbita-shared/parked-comments.json"), `the line names the file: ${line}`);
          assert.doesNotMatch(line, /tries again later|过一会儿再试/, `no promise of a retry the user can't see: ${line}`);
        }
        assert.match(en, /isn't deleted yet/, `the line says the copy is still there: ${en}`);
        assert.match(zh, /还没删/, `the line says the copy is still there: ${zh}`);
      }
    } finally {
      await app.cleanup();
    }
  });
});

describe("S4 · people.json 坏了", { skip: POSIX_ONLY }, () => {
  test("S4 · people.json 坏了 · team-get 拒、点出 people.json；第二次一样 · 修好之后照常", async () => {
    await withBox(async (box) => {
      const people = join(box.shared, "people.json");
      const good = await readFile(people, "utf8");
      await writeFile(people, '{"people": [');
      for (const call of ["call 1", "call 2"]) {
        refusedNaming(await box.run("team-get", { identityId: ME }), /people\.json/);
        assert.equal(await readFile(people, "utf8"), '{"people": [', `${call}: left as it is`);
      }
      await writeFile(people, good);
      ok(await box.run("team-get", { identityId: ME }));
    });
  });

  test("S4 · people.json 经 team_locked 改写（team-get 迁移）· 认不出的条目与顶层别的键原样留着", async () => {
    await withBox(async (box) => {
      const people = join(box.shared, "people.json");
      const foreign = { id: "someone-from-a-newer-helper", label: "kept" };
      await writeFile(
        people,
        JSON.stringify({
          writtenBy: "a newer helper",
          people: [{ id: ME, name: "Alex Lin", createdAt: 1, updatedAt: 1, route: { kept: true } }, { id: SAM, name: "Sam Lee", createdAt: 1, updatedAt: 1 }, foreign, "not-an-object"],
        }),
      );
      ok(await box.run("team-get", { identityId: ME, seedName: "game" }));
      const after = await readJson(people);
      assert.equal(after["writtenBy"], "a newer helper", `top-level keys stay (${JSON.stringify(after)})`);
      const entries = after["people"] as unknown[];
      assert.ok(entries.some((each) => JSON.stringify(each) === JSON.stringify(foreign)), `an entry this helper does not know stays (${JSON.stringify(entries)})`);
      assert.ok(entries.includes("not-an-object"), "a non-object entry stays");
      const mine = entries.find((each): each is Record<string, unknown> => typeof each === "object" && each !== null && Reflect.get(each, "id") === ME);
      assert.deepEqual(mine?.["route"], { kept: true }, "an unknown key on a known entry stays");
    });
  });
});

/** 权限位挡不住这个进程读（root、Windows）时的跳过原因：下面那几格靠 chmod 000 让那台电脑上的一份读不出来 */
function probeDeniedReads(): string | false {
  const dir = mkdtempSync(join(tmpdir(), "orbita-deny-probe-"));
  try {
    const file = join(dir, "f");
    writeFileSync(file, "x");
    chmodSync(file, 0o000);
    try {
      readFileSync(file);
      return "chmod 000 挡不住这个进程读（root，或没有 POSIX 权限位）";
    } catch {
      return false;
    }
  } finally {
    chmodSync(join(dir, "f"), 0o600);
    rmSync(dir, { recursive: true, force: true });
  }
}

const NO_DENIED_READS = POSIX_ONLY === false ? probeDeniedReads() : POSIX_ONLY;

const CLAUDE_SID = "77777777-7777-4777-8777-777777777777";
const OTHER_SID = "88888888-8888-4888-8888-888888888888";
const PROJECT = "-ws";

interface ClaudeBox {
  box: Box;
  projects: string;
  file: string;
  /** 写进那份会话文件的字节：弄坏又放开之后它得一字不差地还在原处 */
  written: string;
  service: RemoteService;
}

/** 互联电脑上 ws 里两条 Claude Code 会话（都是我开的），本机配着这台；设置页 / 侧栏那份快照经 RemoteService 同步 */
async function withClaudeSessions(body: (claude: ClaudeBox) => Promise<void>): Promise<void> {
  await withBox(async (box) => {
    const projects = join(box.home, ".claude", "projects");
    const folder = join(projects, PROJECT);
    await mkdir(folder, { recursive: true });
    const turn = (text: string): string =>
      [
        { type: "user", cwd: box.ws, message: { role: "user", content: text } },
        { type: "assistant", cwd: box.ws, message: { role: "assistant", content: [{ type: "text", text: "做完了" }] } },
      ]
        .map((line) => `${JSON.stringify(line)}\n`)
        .join("");
    // 停在回答上、一小时前写的：不是有人正在终端里跑着的那种（那种删不了）
    const anHourAgo = new Date(Date.now() - 3_600_000);
    for (const [sid, text] of [
      [CLAUDE_SID, "把实验跑一遍"],
      [OTHER_SID, "另一条"],
    ] as const) {
      await writeFile(join(folder, `${sid}.jsonl`), turn(text));
      await utimes(join(folder, `${sid}.jsonl`), anHourAgo, anHourAgo);
    }
    await writeFile(
      join(box.shared, "owners.json"),
      JSON.stringify({
        owners: [
          { sessionId: CLAUDE_SID, id: ME, at: 1 },
          { sessionId: OTHER_SID, id: ME, at: 1 },
        ],
      }),
    );
    const configPath = join(box.root, "config", "remote.json");
    await mkdir(join(box.root, "config"), { recursive: true });
    await writeFile(configPath, JSON.stringify({ hosts: [{ id: "cloud-1", name: "Lab box", ssh: "dev@example.com", me: { id: ME, name: "Alex Lin" } }] }));
    const service = new RemoteService({ configPath, exec: box.exec, intervalMs: 60_000, heartbeatMs: 60_000 });
    try {
      await body({ box, projects, file: join(folder, `${CLAUDE_SID}.jsonl`), written: turn("把实验跑一遍"), service });
    } finally {
      service.stop();
      await chmod(projects, 0o700).catch(() => undefined);
      await chmod(join(folder, `${CLAUDE_SID}.jsonl`), 0o600).catch(() => undefined);
    }
  });
}

type GroupMessages = { readonly remote: unknown };

/** 侧栏那台电脑组头下的那一句（中英）；没有读不出的记录是 null */
async function recordsLines(workspace: RemoteWorkspace): Promise<(string | null)[]> {
  const { recordsLine } = await rendererModule<{ recordsLine: (workspace: RemoteWorkspace, t: GroupMessages) => string | null }>("shell/remote-groups.ts");
  const { en } = await rendererModule<{ en: GroupMessages }>("messages-en.ts");
  const { zh } = await rendererModule<{ zh: GroupMessages }>("messages-zh.ts");
  return [recordsLine(workspace, en), recordsLine(workspace, zh)];
}

async function listed(claude: ClaudeBox): Promise<RemoteWorkspace> {
  const snapshot: RemoteSnapshot | null = await claude.service.sync();
  const workspace = snapshot?.workspaces.find((each) => each.dir === claude.box.ws);
  assert.ok(workspace !== undefined, `the workspace is listed (${JSON.stringify(snapshot)})`);
  return workspace;
}

async function renameThroughClient(box: Box, sessionId: string, title: string): Promise<RemoteSessionEditResult> {
  try {
    await renameRemoteSession(box.exec, "local", { sessionId, title, identityId: ME });
    return { ok: true };
  } catch (error) {
    return sessionEditFailure(error);
  }
}

/**
 * 删、改名都被拒：不是「没有这条」，那一句（中英）点出 shown、不说是 Orbita 的记录；没写标题、没挪进 deleted/。
 * 会话文件还在不在原处这时问不了（它或它上面那一层正读不出来）：放开之后由 untouchedAfter 逐字节比
 */
async function editsRefusedNaming(claude: ClaudeBox, call: string, shown: string): Promise<void> {
  const { box } = claude;
  for (const [what, result] of [
    ["delete", await deleteThroughClient(box, CLAUDE_SID)],
    ["rename", await renameThroughClient(box, CLAUDE_SID, "新名字")],
  ] as const) {
    assert.equal(result.ok, false, `${call} ${what}: refused (${JSON.stringify(result)})`);
    if (result.ok) continue;
    assert.notEqual(result.failure, "missing", `${call} ${what}: not answered "not found" (${JSON.stringify(result)})`);
    assert.equal(result.failure, "unreadable", `${call} ${what}: answered "there but cannot be read" (${JSON.stringify(result)})`);
    for (const line of await sessionFailedLines(result)) {
      assert.ok(line.includes(shown), `${call} ${what}: the line names ${shown}: ${line}`);
      assert.ok(!line.includes("~/.orbita-shared/~"), `${call} ${what}: a Claude Code path is not shown under ~/.orbita-shared: ${line}`);
      assert.doesNotMatch(line, /Orbita/, `${call} ${what}: a Claude Code file is not called an Orbita record: ${line}`);
    }
  }
  assert.equal(await pathThere(join(box.shared, "titles.json")), false, `${call}: no title was written`);
  assert.deepEqual(await readdir(join(box.shared, "deleted")).catch(() => [] as string[]), [], `${call}: nothing was moved to deleted/`);
}

/** 放开之后：那份会话文件一字不差地在原处 */
async function untouchedAfter(claude: ClaudeBox): Promise<void> {
  assert.equal(await readFile(claude.file, "utf8"), claude.written, "the session file is where it was, byte for byte");
}

async function editsWorkAgain(claude: ClaudeBox): Promise<void> {
  assert.deepEqual(await renameThroughClient(claude.box, CLAUDE_SID, "新名字"), { ok: true }, "readable again: rename works");
  assert.deepEqual(await deleteThroughClient(claude.box, CLAUDE_SID), { ok: true }, "readable again: delete works");
  assert.equal(await pathThere(claude.file), false, "readable again: the session file was moved away");
}

describe("S4 · 互联电脑上 Claude Code 的会话记录读不出来（R6-C5 / R6-C1）", { skip: NO_DENIED_READS }, () => {
  test("S4 · 一条会话的文件读不出 · 列表点出那份文件、另一条照列；删、改名第一次第二次都说读不出（不说没有这条）、什么都没动 · 读得出了照常", async () => {
    await withClaudeSessions(async (claude) => {
      const shown = `~/.claude/projects/${PROJECT}/${CLAUDE_SID}.jsonl`;
      const before = await listed(claude);
      assert.deepEqual(before.sessions.map((session) => session.id).sort(), [CLAUDE_SID, OTHER_SID], "normal: both are listed");
      assert.deepEqual(await recordsLines(before), [null, null], "normal: no line about unreadable records");
      await chmod(claude.file, 0o000);
      for (const call of ["call 1", "call 2"]) {
        const workspace = await listed(claude);
        assert.ok((workspace.recordsUnreadable ?? []).includes(shown), `${call}: the listing names ${shown} (${JSON.stringify(workspace.recordsUnreadable)})`);
        for (const line of await recordsLines(workspace)) assert.ok(line?.includes(shown) === true, `${call}: the line names the file: ${String(line)}`);
        assert.ok(workspace.sessions.some((session) => session.id === OTHER_SID), `${call}: the other session is still listed`);
        await editsRefusedNaming(claude, call, shown);
      }
      await chmod(claude.file, 0o600);
      await untouchedAfter(claude);
      const after = await listed(claude);
      assert.equal(after.recordsUnreadable, undefined, "readable again: nothing named");
      assert.deepEqual(after.sessions.map((session) => session.id).sort(), [CLAUDE_SID, OTHER_SID], "readable again: both are listed");
      await editsWorkAgain(claude);
    });
  });

  test("S4 · ~/.claude/projects 本身列不出 · 列表点出它；删、改名第一次第二次都拒、那一句点出 ~/.claude/projects、不说是 Orbita 的记录 · 读得出了照常", async () => {
    await withClaudeSessions(async (claude) => {
      const shown = "~/.claude/projects";
      await chmod(claude.projects, 0o000);
      for (const call of ["call 1", "call 2"]) {
        const workspace = await listed(claude);
        assert.ok((workspace.recordsUnreadable ?? []).includes(shown), `${call}: the listing names ${shown} (${JSON.stringify(workspace.recordsUnreadable)})`);
        for (const line of await recordsLines(workspace)) assert.ok(line?.includes(shown) === true, `${call}: the line names it: ${String(line)}`);
        await editsRefusedNaming(claude, call, shown);
      }
      await chmod(claude.projects, 0o700);
      await untouchedAfter(claude);
      const after = await listed(claude);
      assert.equal(after.recordsUnreadable, undefined, "readable again: nothing named");
      await editsWorkAgain(claude);
    });
  });
});
