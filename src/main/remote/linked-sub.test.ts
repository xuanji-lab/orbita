/**
 * 子会话一路走生产同一条命令路径：应用经助手起 Orbita 的一轮（执行器是真的回合引擎，模型是回环上的假服务），
 * 那一轮调 linked_subsession，执行器经同一台电脑上的助手起一条 Claude Code 的会话（假 claude，按计划吐 stream-json）。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readSource } from "../../shared/source-text.test-util.ts";
import { LINKED_SUB_MAX_RUNNING, type LinkedSubAgent } from "../../shared/linked-sub.ts";
import { cannedModel, runnerScript, runnerPackage, testProvider, type Step } from "./agent-test-rig.ts";
import { startAgentTurn } from "./agent-turns.ts";
import { callHelper, ensureHelper, HelperCallError } from "./helper-client.ts";
import { installRunner } from "./runner-install.ts";
import { startTurn, stopTurn } from "./turns.ts";
import { addRemoteWorkspace } from "./workspaces.ts";
import { POSIX_ONLY, installStreamingFakeClaude, makeTestRig, nameOnRig, testPersonId, waitFor, waitTurnEnded, type TestRig } from "./test-rig.ts";

const ME = { identityId: testPersonId("a") };
const SAM = { identityId: testPersonId("b") };
const PARENT = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const PARENT2 = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";

const CLAUDE: LinkedSubAgent = {
  id: "claude-code",
  state: "usable",
  models: [
    { id: "default", levels: ["low", "high"], isDefault: true },
    { id: "opus", levels: ["low", "medium", "high"], isDefault: false },
    { id: "haiku", levels: [], isDefault: false },
  ],
};

interface ListedSession {
  id: string;
  state: string;
  author: { id: string } | null;
  byAgent?: boolean;
  sub?: { parent: string; agent: string; model?: string; effort?: string; state: string; lastLine?: string };
}

async function prepare(rig: TestRig): Promise<{ workDir: string; runner: string; helper: string }> {
  const workDir = join(rig.home, "proj");
  await mkdir(workDir, { recursive: true });
  await nameOnRig(rig, ME.identityId, "Alex");
  await nameOnRig(rig, SAM.identityId, "Sam");
  await addRemoteWorkspace(rig.exec, "local", { dir: workDir, name: "测试工作区", ...ME });
  const installed = await installRunner({ exec: rig.exec, target: "local", source: async () => runnerPackage(runnerScript()), onState: () => undefined });
  assert.ok(installed.ok, JSON.stringify(installed));
  await installStreamingFakeClaude(rig, join(rig.root, "claude-argv.txt"));
  return { workDir, runner: installed.name, helper: await ensureHelper(rig.exec, "local") };
}

async function plan(rig: TestRig, steps: unknown[]): Promise<void> {
  await writeFile(join(rig.home, "fake-plan.json"), JSON.stringify(steps), "utf8");
}

function answerPlan(text: string, sleepSec = 0): unknown[] {
  return [
    { session: { type: "user", message: { role: "user", content: "task" } } },
    { out: { type: "system", subtype: "init" } },
    ...(sleepSec > 0 ? [{ sleep: sleepSec }] : []),
    { session: { type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } } },
    { out: { type: "result", subtype: "success", is_error: false, result: text } },
  ];
}

async function start(rig: TestRig, ctx: { workDir: string; runner: string }, sessionId: string, prompt: string, url: string, subAgents?: LinkedSubAgent[]) {
  return startAgentTurn(rig.exec, "local", {
    dir: ctx.workDir,
    sessionId,
    prompt,
    runner: ctx.runner,
    provider: testProvider(url),
    label: { name: "我的服务", kind: "openai" },
    modelId: "canned-model",
    thinkingLevel: "off",
    ...ME,
    ...(subAgents === undefined ? {} : { subAgents }),
  });
}

async function exists(path: string): Promise<boolean> {
  return readFile(path).then(
    () => true,
    () => false,
  );
}

async function waitEnd(rig: TestRig, sessionId: string, turnId: string): Promise<void> {
  await waitTurnEnded(rig.home, sessionId, turnId, 40_000, `turn ${turnId} ended`);
}

async function listed(rig: TestRig, helper: string): Promise<ListedSession[]> {
  const list = await callHelper<{ workspaces: { sessions: ListedSession[] }[] }>(rig.exec, "local", helper, { cmd: "list", args: {} });
  return list.workspaces.flatMap((workspace) => workspace.sessions);
}

/** 等这条会话先进了名单、再满足 until：「名单里还没有它」从不算满足（找不到时它的状态是 undefined，不是「不在跑」） */
async function waitListed(rig: TestRig, helper: string, sessionId: string, until: (session: ListedSession) => boolean, what: string): Promise<ListedSession> {
  let found: ListedSession | undefined;
  await waitFor(
    async () => {
      found = (await listed(rig, helper)).find((session) => session.id === sessionId);
      return found !== undefined && until(found);
    },
    20_000,
    what,
  );
  if (found === undefined) throw new Error(`not listed: ${sessionId}`);
  return found;
}

async function readSubs(rig: TestRig, parent: string): Promise<{ sessionId: string; turnId: string }[]> {
  const raw = JSON.parse(await readFile(join(rig.home, ".orbita-shared", "agent", parent, "subs.json"), "utf8")) as { subs: { sessionId: string; turnId: string }[] };
  return raw.subs;
}

function toolNamesOf(body: string | undefined): string[] {
  const parsed = JSON.parse(body ?? "{}") as { tools?: { function?: { name?: string } }[] };
  return (parsed.tools ?? []).map((tool) => tool.function?.name ?? "");
}

function systemOf(body: string | undefined): string {
  const parsed = JSON.parse(body ?? "{}") as { messages?: { role: string; content: unknown }[] };
  const system = parsed.messages?.find((message) => message.role === "system" || message.role === "developer");
  return typeof system?.content === "string" ? system.content : JSON.stringify(system?.content ?? "");
}

const call = (args: Record<string, unknown>): Step[] => [{ tool: { name: "linked_subsession", args } }];

describe("子会话：Orbita 在互联电脑上的一轮交给那边的 Claude Code", { skip: POSIX_ONLY }, () => {
  test("起一条、等它这一轮结束、它最后的回答作为工具结果回到发起会话；子会话署发起会话主人的名、记作智能体开的，带着发起会话与型号", async () => {
    const rig = await makeTestRig();
    const model = await cannedModel([call({ task: "把 README 翻成英文", model: "opus", thinking: "high" }), [{ text: "收到" }]]);
    try {
      const ctx = await prepare(rig);
      await plan(rig, answerPlan("子会话的回答：已翻好"));
      const parent = await start(rig, ctx, PARENT, "让服务器上的 Claude Code 用 opus 翻 README", model.url, [CLAUDE]);
      assert.ok(parent.started);
      await waitEnd(rig, PARENT, parent.turnId);
      assert.ok(toolNamesOf(model.bodies[0]).includes("linked_subsession"), "the tool is offered");
      assert.ok(model.bodies[1]?.includes("子会话的回答：已翻好"), "the sub-session's final answer came back as the tool result");
      const argv = await readFile(join(rig.root, "claude-argv.txt"), "utf8");
      assert.match(argv, /--model opus/);
      assert.match(argv, /--effort high/);
      assert.match(argv, /--permission-mode bypassPermissions/);
      const sessions = await listed(rig, ctx.helper);
      const sub = sessions.find((session) => session.sub !== undefined);
      assert.ok(sub !== undefined, JSON.stringify(sessions));
      assert.equal(sub.author?.id, ME.identityId, "signed with the parent's author");
      assert.equal(sub.byAgent, true, "marked as started by an agent");
      assert.deepEqual(sub.sub, { parent: PARENT, agent: "claude-code", model: "opus", effort: "high", state: "done", lastLine: "子会话的回答：已翻好" });
      const log = await readFile(join(rig.home, ".orbita-shared", "agent", PARENT, "log.jsonl"), "utf8");
      assert.ok(log.includes(sub.id) && log.includes(`"linkedSub":{"sessionId":"${sub.id}"`), "the parent's transcript carries the card that opens the sub-session");
    } finally {
      await model.close();
      await rig.cleanup();
    }
  });

  test("老助手 / 老应用（不转交 subAgents）：没有这件工具，提示词照旧说不能开子会话；装着但登录不能用：工具在，调了当场拒、不起任何东西", async () => {
    const rig = await makeTestRig();
    const model = await cannedModel([[{ text: "好" }], call({ task: "x" }), [{ text: "好" }]]);
    try {
      const ctx = await prepare(rig);
      await plan(rig, answerPlan("不该跑"));
      const old = await start(rig, ctx, PARENT, "说点什么", model.url);
      assert.ok(old.started);
      await waitEnd(rig, PARENT, old.turnId);
      assert.ok(!toolNamesOf(model.bodies[0]).includes("linked_subsession"));
      assert.ok(systemOf(model.bodies[0]).includes("From here you cannot start sub-sessions or hand-offs"));

      const expired = await start(rig, ctx, PARENT2, "用 Claude Code", model.url, [{ ...CLAUDE, state: "not-signed-in" }]);
      assert.ok(expired.started);
      await waitEnd(rig, PARENT2, expired.turnId);
      assert.ok(toolNamesOf(model.bodies[1]).includes("linked_subsession"));
      assert.match(model.bodies[2] ?? "", /sign-in on this computer is not usable/);
      assert.equal(await exists(join(rig.root, "claude-argv.txt")), false, "Claude Code never ran");
      assert.equal(await exists(join(rig.home, ".orbita-shared", "agent", PARENT2, "subs.json")), false);
    } finally {
      await model.close();
      await rig.cleanup();
    }
  });

  test("停发起会话这一轮：它在等的子会话一起停，记作 stopped；下一轮开头被告知", async () => {
    const rig = await makeTestRig();
    const model = await cannedModel([call({ task: "跑很久" }), [{ text: "下一轮" }]]);
    try {
      const ctx = await prepare(rig);
      await plan(rig, answerPlan("不会到这里", 60));
      const parent = await start(rig, ctx, PARENT, "交出去", model.url, [CLAUDE]);
      assert.ok(parent.started);
      let child: ListedSession | undefined;
      await waitFor(async () => {
        child = (await listed(rig, ctx.helper)).find((session) => session.sub?.state === "running");
        return child !== undefined;
      }, 30_000, "the sub-session is running");
      const stopped = await stopTurn(rig.exec, "local", { sessionId: PARENT, turnId: parent.turnId, ...ME });
      assert.equal(stopped.stopped, true);
      await waitEnd(rig, PARENT, parent.turnId);
      const after = (await listed(rig, ctx.helper)).find((session) => session.id === child?.id);
      assert.equal(after?.sub?.state, "stopped");
      assert.equal(await exists(join(rig.home, ".orbita-shared", "runs", child?.id ?? "?", `${(await readSubs(rig, PARENT))[0]?.turnId ?? "?"}.pid`)), false, "the sub-session's turn is gone");
      const next = await start(rig, ctx, PARENT, "刚才那个呢", model.url, [CLAUDE]);
      assert.ok(next.started);
      await waitEnd(rig, PARENT, next.turnId);
      const system = systemOf(model.bodies.at(-1));
      assert.ok(system.includes(`- ${child?.id ?? "?"} (Claude Code) "跑很久": was stopped.`), system);
    } finally {
      await model.close();
      await rig.cleanup();
    }
  });

  test("同一条发起会话至多十条同时在跑：第十一条当场拒（limit），不起；子会话只能从发起会话在跑的一轮里起；用户停了的子会话智能体不能再接着", async () => {
    const rig = await makeTestRig();
    let release: () => void = () => undefined;
    let release2: () => void = () => undefined;
    const held = new Promise<void>((done) => (release = done));
    const held2 = new Promise<void>((done) => (release2 = done));
    const model = await cannedModel([[{ text: "等着" }, { hold: held }], [{ text: "再等" }, { hold: held2 }]]);
    try {
      const ctx = await prepare(rig);
      await plan(rig, answerPlan("慢", 30));
      const subStart = (args: Record<string, unknown>) => callHelper<{ sessionId: string; turnId: string }>(rig.exec, "local", ctx.helper, { cmd: "sub-start", args: { parentId: PARENT, agent: "claude-code", task: "t", ...args } });
      const idle = await start(rig, ctx, PARENT, "起", model.url, [CLAUDE]);
      assert.ok(idle.started);
      await waitFor(async () => model.requests() >= 1, 20_000, "parent turn is live");
      const started = [];
      for (let index = 0; index < LINKED_SUB_MAX_RUNNING; index += 1) started.push(await subStart({}));
      assert.equal(started.length, 10, "the tenth starts");
      await assert.rejects(subStart({}), (error: unknown) => error instanceof HelperCallError && error.code === "limit" && /^助手报错（limit）：10 sub-sessions of this session are already running/.test(error.message));
      const subs = JSON.parse(await readFile(join(rig.home, ".orbita-shared", "agent", PARENT, "subs.json"), "utf8")) as { subs: unknown[] };
      assert.equal(subs.subs.length, 10, "the refused one left nothing behind");
      await assert.rejects(subStart({ continue: started[0]?.sessionId }), (error: unknown) => error instanceof HelperCallError && error.code === "busy");
      await stopTurn(rig.exec, "local", { sessionId: PARENT, turnId: idle.turnId, ...ME });
      release();
      await waitEnd(rig, PARENT, idle.turnId);
      const states = (await listed(rig, ctx.helper)).filter((session) => session.sub !== undefined).map((session) => session.sub?.state);
      assert.deepEqual(states, Array.from({ length: 10 }, () => "stopped"), "stopping the parent stopped all ten");
      await assert.rejects(subStart({}), (error: unknown) => error instanceof HelperCallError && error.code === "not-running");
      const again = await start(rig, ctx, PARENT, "再起", model.url, [CLAUDE]);
      assert.ok(again.started);
      await waitFor(async () => model.requests() >= 2, 20_000, "second parent turn is live");
      await assert.rejects(
        subStart({ continue: started[0]?.sessionId }),
        (error: unknown) => error instanceof HelperCallError && error.code === "stopped",
        "a sub-session the user stopped is not continued by the agent (same as a hand-off)",
      );
      release2();
      await waitEnd(rig, PARENT, again.turnId);
    } finally {
      release();
      release2();
      await model.close();
      await rig.cleanup();
    }
  });
  test("发起会话这一轮因别的缘故结束（不是停）：子会话接着跑，下一轮被告知还在跑；跑完之后的下一轮带上它最后的回答，只说一次；主人亲手接着聊那一栏跟着走、队友不能接；登录已过期：当场拒（no-login）", async () => {
    const rig = await makeTestRig();
    let release: () => void = () => undefined;
    const held = new Promise<void>((done) => (release = done));
    const model = await cannedModel([[{ text: "等着" }, { hold: held }], [{ text: "第二轮" }], [{ text: "第三轮" }], [{ text: "第四轮" }]]);
    try {
      const ctx = await prepare(rig);
      await plan(rig, answerPlan("后来跑完了", 3));
      const first = await start(rig, ctx, PARENT, "起", model.url, [CLAUDE]);
      assert.ok(first.started);
      await waitFor(async () => model.requests() >= 1, 20_000, "parent turn is live");
      const sub = await callHelper<{ sessionId: string; turnId: string }>(rig.exec, "local", ctx.helper, { cmd: "sub-start", args: { parentId: PARENT, agent: "claude-code", task: "慢活", model: "haiku" } });
      release();
      await waitEnd(rig, PARENT, first.turnId);
      // 子会话的会话文件可能还没写出来：等它进了名单再看它的状态
      const still = await waitListed(rig, ctx.helper, sub.sessionId, () => true, "the sub-session shows up in the list");
      assert.equal(still.sub?.state, "running", "the sub-session outlives the parent's turn");
      const second = await start(rig, ctx, PARENT, "怎样了", model.url, [CLAUDE]);
      assert.ok(second.started);
      await waitEnd(rig, PARENT, second.turnId);
      assert.ok(systemOf(model.bodies[1]).includes(`- ${sub.sessionId} (Claude Code, haiku) "慢活": still running`), systemOf(model.bodies[1]));
      await waitListed(rig, ctx.helper, sub.sessionId, (session) => session.sub?.state === "done", "the sub-session finished");
      const third = await start(rig, ctx, PARENT, "现在呢", model.url, [CLAUDE]);
      assert.ok(third.started);
      await waitEnd(rig, PARENT, third.turnId);
      assert.ok(systemOf(model.bodies[2]).includes("finished after your last turn. Its last answer: 后来跑完了"), systemOf(model.bodies[2]));
      const fourth = await start(rig, ctx, PARENT, "再问", model.url, [CLAUDE]);
      assert.ok(fourth.started);
      await waitEnd(rig, PARENT, fourth.turnId);
      assert.ok(!systemOf(model.bodies[3]).includes(sub.sessionId), "told once");

      await plan(rig, answerPlan("亲手接着聊的回答"));
      const byHand = await startTurn(rig.exec, "local", { dir: ctx.workDir, sessionId: sub.sessionId, prompt: "再补一句", resume: true, ...ME });
      assert.ok(byHand.started);
      await waitListed(rig, ctx.helper, sub.sessionId, (session) => session.sub?.lastLine === "亲手接着聊的回答", "the column follows the turn the owner started by hand");
      await assert.rejects(
        startTurn(rig.exec, "local", { dir: ctx.workDir, sessionId: sub.sessionId, prompt: "队友想接", resume: true, identityId: SAM.identityId }),
        (error: unknown) => error instanceof HelperCallError && error.code === "not-owner",
        "only the signed owner (the parent's author) continues it by hand",
      );

      await mkdir(join(rig.home, ".claude"), { recursive: true });
      await writeFile(join(rig.home, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "fake", expiresAt: 1 } }), "utf8");
      const held2 = new Promise<void>((done) => (release = done));
      const model2 = await cannedModel([[{ text: "等着" }, { hold: held2 }]]);
      try {
        const fifth = await start(rig, ctx, PARENT2, "起", model2.url, [CLAUDE]);
        assert.ok(fifth.started);
        await waitFor(async () => model2.requests() >= 1, 20_000, "parent turn is live");
        await assert.rejects(
          callHelper(rig.exec, "local", ctx.helper, { cmd: "sub-start", args: { parentId: PARENT2, agent: "claude-code", task: "t" } }),
          (error: unknown) => error instanceof HelperCallError && error.code === "no-login",
        );
        assert.equal(await exists(join(rig.home, ".orbita-shared", "agent", PARENT2, "subs.json")), false);
        release();
        await waitEnd(rig, PARENT2, fifth.turnId);
      } finally {
        await model2.close();
      }
    } finally {
      release();
      await model.close();
      await rig.cleanup();
    }
  });
  test("助手只认对的请求：发起会话得是 Orbita 在这台上跑的、有署名的主人；只认登记过的智能体；接着的得是这条发起会话起的；查状态得是最近那一轮；出错的结果按失败报", async () => {
    const rig = await makeTestRig();
    let release: () => void = () => undefined;
    const held = new Promise<void>((done) => (release = done));
    const model = await cannedModel([[{ text: "等着" }, { hold: held }]]);
    try {
      const ctx = await prepare(rig);
      // 子会话的会话文件晚一秒才出现：这一秒里它不在名单上，等「不在跑」不能把它当成已经结束
      await plan(rig, [
        { sleep: 1 },
        { session: { type: "user", message: { role: "user", content: "task" } } },
        { out: { type: "result", subtype: "error_during_execution", is_error: true, result: "Credit balance is too low" } },
      ]);
      const call = (cmd: string, args: Record<string, unknown>) => callHelper<{ sessionId: string; turnId: string; state?: string; done?: boolean }>(rig.exec, "local", ctx.helper, { cmd, args });
      const code = (want: string) => (error: unknown) => error instanceof HelperCallError && error.code === want;
      const parent = await start(rig, ctx, PARENT, "起", model.url, [CLAUDE]);
      assert.ok(parent.started);
      await waitFor(async () => model.requests() >= 1, 20_000, "parent turn is live");
      await assert.rejects(call("sub-start", { parentId: PARENT2, agent: "claude-code", task: "t" }), code("not-found"), "not a session Orbita runs here");
      await assert.rejects(call("sub-start", { parentId: PARENT, agent: "codex", task: "t" }), code("invalid"), "only listed agents");
      await assert.rejects(call("sub-start", { parentId: PARENT, agent: "claude-code", task: "t", continue: "cccccccc-3333-4333-8333-cccccccccccc" }), code("not-found"), "continue only what this parent started");
      assert.equal(await exists(join(rig.root, "claude-argv.txt")), false, "none of these started anything");

      const sub = await call("sub-start", { parentId: PARENT, agent: "claude-code", task: "会出错的活" });
      await waitListed(rig, ctx.helper, sub.sessionId, (session) => session.sub !== undefined && session.sub.state !== "running", "the sub-session ended");
      await assert.rejects(call("sub-state", { parentId: PARENT, sessionId: sub.sessionId, turnId: "000000000000" }), code("invalid"), "only its latest turn");
      const state = await call("sub-state", { parentId: PARENT, sessionId: sub.sessionId, turnId: sub.turnId });
      assert.equal(state.state, "failed", "an error result is a failure, not done");
      assert.equal((await listed(rig, ctx.helper)).find((session) => session.id === sub.sessionId)?.sub?.state, "failed");

      const shared = join(rig.home, ".orbita-shared");
      const drop = async (file: string, keep: (line: string) => boolean) => {
        const text = await readFile(join(shared, file), "utf8").catch(() => "");
        await writeFile(join(shared, file), text.split("\n").filter(keep).join("\n"), "utf8");
      };
      await drop("ledger.jsonl", (line) => !line.includes(PARENT));
      const owners = JSON.parse(await readFile(join(shared, "owners.json"), "utf8")) as { owners: { sessionId: string }[] };
      await writeFile(join(shared, "owners.json"), JSON.stringify({ owners: owners.owners.filter((entry) => entry.sessionId !== PARENT) }), "utf8");
      await assert.rejects(call("sub-start", { parentId: PARENT, agent: "claude-code", task: "t" }), code("not-owner"), "a parent nobody signed starts no sub-session");
      release();
      await waitEnd(rig, PARENT, parent.turnId);
    } finally {
      release();
      await model.close();
      await rig.cleanup();
    }
  });
  test("删发起会话：子会话还在跑就拒（running）；停了之后子会话连同记录一起进 deleted/、列表里没了，恢复时一起回来；子会话自己不能单独删（invalid）", async () => {
    const rig = await makeTestRig();
    let release: () => void = () => undefined;
    const held = new Promise<void>((done) => (release = done));
    const model = await cannedModel([[{ text: "等着" }, { hold: held }]]);
    try {
      const ctx = await prepare(rig);
      await plan(rig, answerPlan("不会到这里", 60));
      const call = <T>(cmd: string, args: Record<string, unknown>) => callHelper<T>(rig.exec, "local", ctx.helper, { cmd, args });
      const code = (want: string) => (error: unknown) => error instanceof HelperCallError && error.code === want;
      const parent = await start(rig, ctx, PARENT, "起", model.url, [CLAUDE]);
      assert.ok(parent.started);
      await waitFor(async () => model.requests() >= 1, 20_000, "parent turn is live");
      const sub = await call<{ sessionId: string; turnId: string }>("sub-start", { parentId: PARENT, agent: "claude-code", task: "慢活" });
      release();
      await waitEnd(rig, PARENT, parent.turnId);
      const subFile = join(rig.home, ".claude", "projects", "-proj", `${sub.sessionId}.jsonl`);
      await waitFor(() => exists(subFile), 10_000, "the sub-session wrote its file");

      await assert.rejects(call("session-delete", { sessionId: PARENT, ...ME }), code("running"), "a sub-session still runs: stop it first");
      await assert.rejects(call("session-delete", { sessionId: sub.sessionId, ...ME }), code("invalid"), "a sub-session is not deleted on its own");
      assert.ok(await exists(join(rig.home, ".orbita-shared", "agent", PARENT, "subs.json")));

      const stopped = await stopTurn(rig.exec, "local", { sessionId: sub.sessionId, turnId: sub.turnId, ...ME });
      assert.equal(stopped.stopped, true);
      await call("session-delete", { sessionId: PARENT, ...ME });
      const ids = (await listed(rig, ctx.helper)).map((session) => session.id);
      assert.ok(!ids.includes(PARENT) && !ids.includes(sub.sessionId), JSON.stringify(ids));
      for (const gone of [subFile, join(rig.home, ".orbita-shared", "runs", sub.sessionId), join(rig.home, ".orbita-shared", "agent", PARENT)]) {
        assert.equal(await exists(gone).then((there) => there || readdir(gone).then(() => true, () => false)), false, gone);
      }

      await call("session-restore", { sessionId: PARENT, ...ME });
      const back = await listed(rig, ctx.helper);
      assert.ok(back.some((session) => session.id === PARENT));
      assert.equal(back.find((session) => session.id === sub.sessionId)?.sub?.state, "stopped", "the sub-session is back with its record");
      assert.ok(await exists(subFile));
    } finally {
      release();
      await model.close();
      await rig.cleanup();
    }
  });
});

test("守门：子会话的测试不拿「还没出现」当「已经结束」——等结束走 waitTurnEnded、等名单里的状态走 waitListed", () => {
  const absentPid = /waitFor\(\s*async \(\) => !\(await exists\([^)]*\.pid/;
  const absentState = /waitFor\(\s*async \(\) => \(await listed\(/;
  for (const file of ["./linked-sub.test.ts", "./linked-sub-index.test.ts"]) {
    const source = readSource(new URL(file, import.meta.url));
    const lines = source.split("\n");
    assert.deepEqual(lines.filter((line) => absentPid.test(line)), [], `${file}：只等 pid 不在，回合还没写出 pid 时当场放行`);
    assert.deepEqual(lines.filter((line) => absentState.test(line)), [], `${file}：名单里找不到时 ?.sub?.state 是 undefined，会被当成满足`);
  }
  const call = ["await wait", "For(async () => "].join("");
  assert.match(`${call}!(await exists(join(runs, \`\${t}.pid\`))), 1, "x");`, absentPid);
  assert.match(`${call}(await listed(rig, h)).find((s) => s.id === id)?.sub?.state !== "running", 1, "x");`, absentState);
});
