import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { RemoteSessionSummary, RemoteWorkspace } from "@shared/remote-sessions";
import { remoteChatTarget, remoteChoosable } from "./remote-chat.ts";
import {
  choiceArgs,
  DEFAULT_CHOICE,
  noteSentChoice,
  remoteChoiceOf,
  sentChoiceOf,
  setRemoteChoice,
  type ChoiceStorage,
} from "./remote-choice.ts";
import { AGENT_FALLBACK_MODELS, LEGACY_AGENT_MODELS } from "../settings/picker-card-model.ts";

function memory(): ChoiceStorage & { raw: () => string | null } {
  const map = new Map<string, string>();
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v), raw: () => map.get("orbita.remote-choice.v1") ?? null };
}

describe("记着的选择", () => {
  test("默认是互联电脑的默认；按互联电脑 + 共享工作区各记各的；改回默认就不占地方", () => {
    const store = memory();
    assert.deepEqual(remoteChoiceOf("gpubox", "/home/shared/a", store), DEFAULT_CHOICE);
    setRemoteChoice("gpubox", "/home/shared/a", { model: "sonnet", effort: "high" }, store);
    assert.deepEqual(remoteChoiceOf("gpubox", "/home/shared/a", store), { model: "sonnet", effort: "high" });
    assert.deepEqual(remoteChoiceOf("gpubox", "/home/shared/b", store), DEFAULT_CHOICE);
    assert.deepEqual(remoteChoiceOf("labbox", "/home/shared/a", store), DEFAULT_CHOICE);
    setRemoteChoice("gpubox", "/home/shared/a", { model: null, effort: "max" }, store);
    assert.deepEqual(remoteChoiceOf("gpubox", "/home/shared/a", store), { model: null, effort: "max" });
    setRemoteChoice("gpubox", "/home/shared/a", DEFAULT_CHOICE, store);
    assert.equal(store.raw(), "{}");
  });

  test("读回来的坏值（手改过 / 旧版本写的）当没选；整份坏了也不崩；没有存储（被禁）照默认", () => {
    const store = memory();
    store.setItem("orbita.remote-choice.v1", JSON.stringify({ [JSON.stringify(["gpubox", "/w"])]: { model: "--yolo", effort: "ultracode" } }));
    assert.deepEqual(remoteChoiceOf("gpubox", "/w", store), DEFAULT_CHOICE);
    store.setItem("orbita.remote-choice.v1", "{not json");
    assert.deepEqual(remoteChoiceOf("gpubox", "/w", store), DEFAULT_CHOICE);
    setRemoteChoice("gpubox", "/w", { model: "opus", effort: null }, store);
    assert.deepEqual(remoteChoiceOf("gpubox", "/w", store), { model: "opus", effort: null });
    assert.deepEqual(remoteChoiceOf("gpubox", "/w", null), DEFAULT_CHOICE);
  });

  test("最多记 100 个工作区，超出的丢最早的", () => {
    const store = memory();
    for (let i = 0; i < 105; i++) setRemoteChoice("gpubox", `/w${String(i)}`, { model: "haiku", effort: null }, store);
    assert.deepEqual(remoteChoiceOf("gpubox", "/w0", store), DEFAULT_CHOICE);
    assert.deepEqual(remoteChoiceOf("gpubox", "/w104", store), { model: "haiku", effort: null });
  });

  test("菜单里的别名都过得了契约的形状；发话入参里默认的不带", () => {
    const aliases = [...AGENT_FALLBACK_MODELS.flatMap((model) => (model.id === null ? [] : [model.id])), ...LEGACY_AGENT_MODELS];
    for (const alias of aliases) assert.deepEqual(choiceArgs({ model: alias, effort: null }), { model: alias });
    assert.deepEqual(choiceArgs(DEFAULT_CHOICE), {});
    assert.deepEqual(choiceArgs({ model: null, effort: "low" }), { effort: "low" });
  });

  test("每一轮发的时候选的是什么：按会话 + 回合记；默认的不记", () => {
    const ref = { host: "gpubox", dir: "/w", sessionId: "0f8fad5b-d9cb-469f-a165-70867728950e" };
    noteSentChoice(ref, "0123456789ab", { model: "fable", effort: "xhigh" });
    noteSentChoice(ref, "bbbbbbbbbbbb", DEFAULT_CHOICE);
    assert.deepEqual(sentChoiceOf(ref, "0123456789ab"), { model: "fable", effort: "xhigh" });
    assert.equal(sentChoiceOf(ref, "bbbbbbbbbbbb"), null);
    assert.equal(sentChoiceOf({ ...ref, sessionId: "1f8fad5b-d9cb-469f-a165-70867728950e" }, "0123456789ab"), null);
  });
});

describe("哪些会话出这两个选择", () => {
  const workspace: RemoteWorkspace = {
    host: "gpubox",
    dir: "/home/shared/generative-models",
    name: "生成模型",
    me: "a".repeat(32),
    connection: { status: "online" },
    sessions: [],
  } as unknown as RemoteWorkspace;
  const row = (over: Partial<RemoteSessionSummary>): RemoteSessionSummary =>
    ({
      id: "0f8fad5b-d9cb-469f-a165-70867728950e",
      host: "gpubox",
      dir: workspace.dir,
      title: "x",
      author: { id: "a".repeat(32), name: "我" },
      state: "idle",
      lastActiveAt: 1,
      ...over,
    }) as RemoteSessionSummary;

  test("我自己的、新开的：出；别人的、未署名的、副本（含我另一台电脑上的）：不出", () => {
    assert.equal(remoteChoosable(remoteChatTarget(workspace, false, row({}))), true);
    assert.equal(remoteChoosable(remoteChatTarget(workspace, false, null)), true);
    assert.equal(remoteChoosable(remoteChatTarget(workspace, false, row({ author: { id: "b".repeat(32), name: "Sam Lee" } }))), false);
    assert.equal(remoteChoosable(remoteChatTarget(workspace, false, row({ author: null }))), false);
    const origin = { linkId: "lk-0123456789abcdef", readable: true, ownerOnline: true, syncedAt: 1 };
    assert.equal(remoteChoosable(remoteChatTarget(workspace, false, row({ origin } as Partial<RemoteSessionSummary>))), false);
    assert.equal(
      remoteChoosable(remoteChatTarget(workspace, false, row({ author: { id: "b".repeat(32), name: "Sam Lee" }, origin } as Partial<RemoteSessionSummary>))),
      false,
    );
  });
});

describe("型号表换成智能体自己报的之后，以前记下的照样认", () => {
  test("best、opusplan、opus[1m] 这些不在任何表里的旧值：读回来原样、发的时候原样带上", () => {
    for (const model of ["best", "opusplan", "opus[1m]", "sonnet[1m]", "claude-opus-4-5-20251101"]) {
      const store = memory();
      store.setItem("orbita.remote-choice.v1", JSON.stringify({ [JSON.stringify(["gpubox", "/w"])]: { model, effort: "high" } }));
      const choice = remoteChoiceOf("gpubox", "/w", store);
      assert.deepEqual(choice, { model, effort: "high" }, model);
      assert.deepEqual(choiceArgs(choice), { model, effort: "high" });
    }
  });
});
