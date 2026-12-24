/**
 * fixture 里演交接的每个状态（ORBITA_REMOTE_FIXTURE，开发与验收用）：做完 / 卡住 / 登录失效 / 没结果就结束 / 在跑时停 /
 * 连不上再连回来 / 重启后不认识的回合当作「不在时做完了」。真 HandoffService + 真 fixture 互联电脑，时间用假时钟。
 * 单独一个文件（单独一个进程）：fixture 的「断开」时间段是模块里的状态
 */
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChannelEvent } from "../../shared/agent-ipc.ts";
import type { SessionMeta } from "../../shared/session.ts";
import { ChannelStore } from "../channel/store.ts";
import { RemoteChatFixture, setFixtureOfflineWindow } from "../remote/fixture.ts";
import { fixtureHandoffCloud } from "./cloud.ts";
import { HandoffService } from "./service.ts";
import { HandoffStore } from "./store.ts";

const PARENT = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const START = Date.UTC(2026, 11, 21, 8, 0, 0);

let dir = "";
let events: ChannelEvent[] = [];

function meta(): SessionMeta {
  return {
    id: PARENT,
    title: "论文复现",
    titleSource: "derived",
    stats: null,
    cwd: "/repo",
    workspaceId: null,
    providerId: "p",
    modelId: "m",
    thinkingLevel: "medium",
    piSessionFile: null,
    pinned: false,
    archived: false,
    recentQueries: [],
    createdAt: 1,
    updatedAt: 1,
  };
}

function service(chat: RemoteChatFixture): HandoffService {
  return new HandoffService({
    store: new HandoffStore(join(dir, "handoffs-fixture.json")),
    cloud: fixtureHandoffCloud("full", chat),
    channels: new ChannelStore(join(dir, "channels")),
    sessions: { readMeta: (id) => Promise.resolve(id === PARENT ? meta() : null), recordPath: (id) => join(dir, `${id}.jsonl`) },
    broadcastChannel: (event) => events.push(event),
    broadcast: () => undefined,
  });
}

const kinds = (): string[] =>
  events.flatMap((event) => (event.type === "message" && event.message.from === "child" ? [event.message.kind] : []));

async function start(svc: HandoffService, brief: string): Promise<string> {
  const outcome = await svc.handle(PARENT, { action: "start", workspace: "生成模型", title: brief.slice(0, 20), brief });
  assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.error);
  return outcome.ok && outcome.card !== null ? outcome.card.handoffId : "";
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "orbita-handoff-fixture-"));
  events = [];
  mock.timers.enable({ apis: ["Date"], now: START });
});
afterEach(async () => {
  mock.timers.reset();
  setFixtureOfflineWindow(null);
  await rm(dir, { recursive: true, force: true });
});

describe("fixture 里的交接", () => {
  it("做完 / 卡住 / 登录失效 / 没结果：约 20 秒后各自交回；之前一直在跑", async () => {
    const svc = service(new RemoteChatFixture("full"));
    await start(svc, "跑三个 seed");
    await start(svc, "清洗标注 fixture-blocked");
    await start(svc, "画图 fixture-auth");
    assert.equal(await svc.checkAll(true), true);
    assert.deepEqual(kinds(), []);
    const views = await svc.views(PARENT);
    assert.ok(views.every((view) => view.state === "running" && view.fixture === true));
    mock.timers.tick(21_000);
    await svc.checkAll(true);
    assert.deepEqual(kinds(), ["done", "question", "failed"]);
    const crash = await start(svc, "整理 fixture-crash");
    mock.timers.tick(21_000);
    await svc.checkAll(true);
    assert.equal(kinds()[3], "failed");
    assert.equal((await svc.views(PARENT)).find((view) => view.id === crash)?.failure?.code, "failed");
  });

  it("fixture-long 一直在跑，停下之后状态 stopped、不交回", async () => {
    const svc = service(new RemoteChatFixture("full"));
    const id = await start(svc, "长任务 fixture-long");
    mock.timers.tick(5 * 60_000);
    await svc.checkAll(true);
    assert.equal((await svc.views(PARENT))[0]?.state, "running");
    const stopped = await svc.handle(PARENT, { action: "stop", handoffId: id });
    assert.equal(stopped.ok, true);
    await svc.checkAll(true);
    assert.equal((await svc.views(PARENT))[0]?.state, "stopped");
    assert.deepEqual(kinds(), []);
  });

  it("连不上（ORBITA_REMOTE_FIXTURE_OFFLINE 的窗口）：照记着的状态、记下从何时起；连回来接着收", async () => {
    const svc = service(new RemoteChatFixture("full"));
    await start(svc, "跑三个 seed");
    setFixtureOfflineWindow({ from: START + 5_000, until: START + 60_000 });
    mock.timers.tick(30_000);
    await svc.checkAll(true);
    const view = (await svc.views(PARENT))[0];
    assert.equal(view?.state, "running");
    assert.equal(view?.unreachableSince, START + 30_000);
    assert.deepEqual(kinds(), []);
    mock.timers.tick(40_000);
    await svc.checkAll(true);
    assert.equal((await svc.views(PARENT))[0]?.unreachableSince, null);
    assert.deepEqual(kinds(), ["done"]);
  });

  it("重启（fixture 的内存没了、交接的账还在）：没交回的当作不在时做完了，交回一条", async () => {
    const first = service(new RemoteChatFixture("full"));
    await start(first, "跑三个 seed fixture-long");
    const restarted = service(new RemoteChatFixture("full"));
    assert.equal(await restarted.checkAll(true), false);
    assert.deepEqual(kinds(), ["done"]);
    assert.equal((await restarted.pending()).length, 1);
  });

  it("续卡住的那条：同一条 fixture 会话再跑一轮、到点做完", async () => {
    const svc = service(new RemoteChatFixture("full"));
    const id = await start(svc, "清洗标注 fixture-blocked");
    mock.timers.tick(21_000);
    await svc.checkAll(true);
    assert.equal((await svc.views(PARENT))[0]?.state, "blocked");
    const replied = await svc.reply(PARENT, id, "用 v2", "user");
    assert.equal(replied.ok, true);
    mock.timers.tick(21_000);
    await svc.checkAll(true);
    assert.deepEqual(kinds(), ["question", "done"]);
  });
});
