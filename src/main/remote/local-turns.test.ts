import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { RemoteSessionState, RemoteSnapshot } from "../../shared/remote-sessions.ts";
import type { RemoteConfig } from "./config.ts";
import { ENDED_HOLD_MS, LocalTurns, UNLISTED_FORGET_MS } from "./local-turns.ts";
import { RemoteService } from "./service.ts";
import type { SshExecRequest, SshExecResult } from "./ssh-exec.ts";

const ME = "a".repeat(32);
const SAM = "b".repeat(32);
const MINE = "11111111-1111-4111-8111-111111111111";
const THEIRS = "22222222-2222-4222-8222-222222222222";
const REF = { host: "gpubox", dir: "/home/dev/ddpm", sessionId: MINE };

function snapshot(mine: RemoteSessionState, theirs: RemoteSessionState = "waiting"): RemoteSnapshot {
  const session = (id: string, author: string, state: RemoteSessionState) => ({
    host: "gpubox",
    dir: "/home/dev/ddpm",
    id,
    title: id.slice(0, 4),
    author: { id: author, name: author === ME ? "Alex Lin" : "Sam Lee" },
    state,
    lastActiveAt: 1_000,
  });
  return {
    workspaces: [
      {
        id: "ws-ddpm",
        host: "gpubox",
        dir: "/home/dev/ddpm",
        name: "ddpm",
        me: ME,
        connection: { status: "online", syncedAt: 1 },
        sessions: [session(MINE, ME, mine), session(THEIRS, SAM, theirs)],
        notes: { items: [], truncated: false, people: [] },
      },
    ],
  };
}

function stateOf(view: RemoteSnapshot, id: string = MINE): RemoteSessionState | undefined {
  return view.workspaces[0]?.sessions.find((session) => session.id === id)?.state;
}

describe("LocalTurns：本机刚知道的回合起止盖在快照上", () => {
  test("发出去被接住：比它旧的同步结果（还说跑完了）不把这一行拨回去；比它新的说了算", () => {
    const turns = new LocalTurns();
    assert.equal(turns.note(REF, "running", "0123456789ab", 100), true);
    assert.equal(stateOf(turns.apply(snapshot("waiting"), null, 100)), "running", "本机知道就先画");
    assert.equal(stateOf(turns.apply(snapshot("waiting"), 90, 120)), "running", "知道之前开始的同步是旧的");
    assert.equal(stateOf(turns.apply(snapshot("running"), 150, 150)), "running");
    assert.equal(turns.size, 0, "新的同步确认了，记着的作废");
    assert.equal(stateOf(turns.apply(snapshot("waiting"), 160, 160)), "waiting", "之后照同步画");
  });

  test("看着它跑完：旧的同步还说在跑不出「跑完后又变蓝」；新的同步说跑完了就交回去", () => {
    const turns = new LocalTurns();
    turns.note(REF, "running", "0123456789ab", 100);
    assert.equal(turns.note(REF, "waiting", "0123456789ab", 200), true);
    assert.equal(stateOf(turns.apply(snapshot("running"), null, 200)), "waiting");
    assert.equal(stateOf(turns.apply(snapshot("running"), 150, 210)), "waiting", "跑完之前开始的同步");
    assert.equal(stateOf(turns.apply(snapshot("waiting"), 220, 220)), "waiting");
    assert.equal(turns.size, 0);
  });

  test("出错收尾同样先画；同一轮结束后迟到的「在跑」不算数", () => {
    const turns = new LocalTurns();
    turns.note(REF, "running", "0123456789ab", 100);
    turns.note(REF, "failed", "0123456789ab", 200);
    assert.equal(turns.note(REF, "running", "0123456789ab", 210), false);
    assert.equal(stateOf(turns.apply(snapshot("running"), 190, 230)), "failed");
    assert.equal(turns.note(REF, "failed", "0123456789ab", 240), false, "同一个结论再报一遍没有变化");
  });

  test("刚结束：新的同步还说在跑时再信本机一会儿（锁晚一拍才放），过了这一会儿照新的画", () => {
    const turns = new LocalTurns();
    turns.note(REF, "waiting", "0123456789ab", 1_000);
    assert.equal(stateOf(turns.apply(snapshot("running"), 1_000 + ENDED_HOLD_MS - 1, 1_000 + ENDED_HOLD_MS)), "waiting");
    assert.equal(stateOf(turns.apply(snapshot("running"), 1_000 + ENDED_HOLD_MS + 1, 1_000 + ENDED_HOLD_MS + 2)), "running");
    assert.equal(turns.size, 0);
  });

  test("只盖我的：别人的、副本都照同步画；还没被列出来的过一阵忘掉", () => {
    const turns = new LocalTurns();
    turns.note({ ...REF, sessionId: THEIRS }, "running", "0123456789ab", 100);
    assert.equal(stateOf(turns.apply(snapshot("waiting", "waiting"), 50, 100), THEIRS), "waiting");
    assert.equal(turns.size, 0);
    const fresh = { ...REF, sessionId: "33333333-3333-4333-8333-333333333333" };
    turns.note(fresh, "running", "0123456789ab", 100);
    turns.apply(snapshot("waiting"), null, 100 + UNLISTED_FORGET_MS - 1);
    assert.equal(turns.size, 1);
    turns.apply(snapshot("waiting"), null, 100 + UNLISTED_FORGET_MS + 1);
    assert.equal(turns.size, 0);
  });

  test("同一个会话 id 的副本（我另一台电脑共享上来的）不盖，只盖互联电脑上那一条", () => {
    const turns = new LocalTurns();
    turns.note(REF, "running", "0123456789ab", 100);
    const view = snapshot("waiting");
    const workspace = view.workspaces[0];
    assert.ok(workspace !== undefined);
    const original = workspace.sessions[0];
    assert.ok(original !== undefined);
    workspace.sessions.push({
      ...original,
      state: "idle",
      origin: { kind: "mirror", linkId: "lk-0123456789abcdef", syncedAt: 1, ownerOnline: true, readable: true },
    });
    const next = turns.apply(view, null, 100);
    const states = next.workspaces[0]?.sessions.filter((session) => session.id === MINE).map((session) => [session.origin === undefined, session.state]);
    assert.deepEqual(states, [[true, "running"], [false, "idle"]]);
  });

  test("没有记着的：原样返回同一个对象（内容指纹不因它变）", () => {
    const turns = new LocalTurns();
    const view = snapshot("waiting");
    assert.equal(turns.apply(view, 1, 1), view);
  });
});

const CONFIG: RemoteConfig = {
  hosts: [{ id: "gpubox", name: "gpubox", ssh: "100.64.0.10", claudeConfigDir: null, claudePath: null, me: { id: ME, name: "Alex Lin" } }],
  links: [],
};

function okResult(data: unknown): SshExecResult {
  return { code: 0, stdout: `${JSON.stringify({ ok: true, data })}\n`, stderr: "", timedOut: false, spawnError: null };
}

/** 互联电脑这边：state 是助手此刻会报的；hold 不为 null 时列表请求挂着，等放行才回（回的是放行那一刻的 state） */
function slowHelper(): { exec: (request: SshExecRequest) => Promise<SshExecResult>; set: (state: RemoteSessionState) => void; hold: () => () => void; asked: () => number } {
  let state: RemoteSessionState = "waiting";
  let gate: Promise<void> | null = null;
  let asked = 0;
  const exec = async (request: SshExecRequest): Promise<SshExecResult> => {
    if (request.command.startsWith("test -f") || request.command.startsWith("mkdir -p")) return okResult(null);
    asked += 1;
    const answer = state;
    if (gate !== null) await gate;
    return okResult({
      me: { id: ME, name: "Alex Lin" },
      workspaces: [
        {
          id: "ws-ddpm",
          dir: "/home/dev/ddpm",
          name: "ddpm",
          missing: false,
          sessions: [{ id: MINE, title: "mine", state: answer, lastActiveAt: 1_799_999_000_000, author: { id: ME, name: "Alex Lin" } }],
        },
      ],
    });
  };
  return {
    exec,
    set: (next) => (state = next),
    hold: () => {
      let release = (): void => undefined;
      gate = new Promise((resolve) => (release = resolve));
      return () => {
        gate = null;
        release();
      };
    },
    asked: () => asked,
  };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await sleep(5);
  assert.ok(check(), "等不到");
}

describe("RemoteService：我的这一轮不等同步", () => {
  test("发出去被接住立刻推「在跑」；慢线路上更早开始的同步回来不拨回；接着补一次同步、它说了算", async () => {
    const helper = slowHelper();
    const service = new RemoteService({ configPath: "/nonexistent/remote.json", exec: helper.exec, intervalMs: 60_000, heartbeatMs: 60_000, loadConfig: () => Promise.resolve(CONFIG) });
    const pushed: (RemoteSnapshot | null)[] = [];
    service.observe((next) => pushed.push(next));
    try {
      await service.sync();
      assert.equal(stateOf(service.currentSnapshot ?? { workspaces: [] }), "waiting");

      const release = helper.hold();
      const asked = helper.asked();
      const slow = service.sync();
      await until(() => helper.asked() > asked);
      await sleep(5);
      const before = pushed.length;
      service.noteTurn(REF, "running", "0123456789ab");
      assert.equal(pushed.length, before + 1, "不等同步就推");
      assert.equal(stateOf(pushed.at(-1) ?? { workspaces: [] }), "running");
      const again = service.syncSoon();
      helper.set("running");
      release();
      await slow;
      assert.equal(stateOf(service.currentSnapshot ?? { workspaces: [] }), "running", "知道之前就开始的那次同步回来，不拨回");
      await again;
      assert.ok(pushed.every((view, i) => i <= before || stateOf(view ?? { workspaces: [] }) === "running"), "没有一推闪回去");
      assert.equal(stateOf(service.currentSnapshot ?? { workspaces: [] }), "running");

      const releaseEnd = helper.hold();
      const askedEnd = helper.asked();
      const stale = service.sync();
      await until(() => helper.asked() > askedEnd);
      await sleep(5);
      service.noteTurn(REF, "waiting", "0123456789ab");
      assert.equal(stateOf(pushed.at(-1) ?? { workspaces: [] }), "waiting", "跑完立刻推");
      const afterEnd = pushed.length;
      helper.set("waiting");
      releaseEnd();
      await stale;
      assert.equal(stateOf(service.currentSnapshot ?? { workspaces: [] }), "waiting", "跑完之前开始的同步还说在跑，不变蓝");
      assert.ok(pushed.slice(afterEnd).every((view) => stateOf(view ?? { workspaces: [] }) === "waiting"));

      await sleep(5);
      await service.sync();
      assert.equal(stateOf(service.currentSnapshot ?? { workspaces: [] }), "waiting");
    } finally {
      service.stop();
    }
  });

  test("syncSoon：没有在飞的就立刻同步；有在飞的，等它落定再同步一次（不并进那一次）", async () => {
    const helper = slowHelper();
    const service = new RemoteService({ configPath: "/nonexistent/remote.json", exec: helper.exec, intervalMs: 60_000, heartbeatMs: 60_000, loadConfig: () => Promise.resolve(CONFIG) });
    try {
      await service.syncSoon();
      assert.equal(helper.asked(), 1);
      const release = helper.hold();
      const first = service.sync();
      await until(() => helper.asked() === 2);
      const joined = service.sync();
      const soon = service.syncSoon();
      const soonAgain = service.syncSoon();
      release();
      await Promise.all([first, joined]);
      assert.equal(helper.asked(), 2, "sync 照旧并进在飞的那次");
      await Promise.all([soon, soonAgain]);
      assert.equal(helper.asked(), 3, "syncSoon 在它之后补一次，两次请求并成一次");
    } finally {
      service.stop();
    }
  });
});
