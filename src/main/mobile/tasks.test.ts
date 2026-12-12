import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { SubmitAgentInput } from "../../shared/agent-ipc.ts";
import { defaultThinkingLevel } from "../../shared/model-defaults.ts";
import type { ProviderDto } from "../../shared/provider.ts";
import { UNASSIGNED_PROVIDER_ID, type SessionMeta } from "../../shared/session.ts";
import type { ThinkingLevel } from "../../shared/thinking.ts";
import type { StagedUpload } from "./uploads.ts";
import { MobileTasks, type MobileTaskDeps, type TaskWorkspace } from "./tasks.ts";

const provider = (id: string, models: readonly string[], disabled = false): ProviderDto => ({
  id,
  displayName: id,
  endpoint: { baseUrl: "https://example.com", api: "openai-completions" },
  auth: { scheme: "none" },
  models: { declared: models.map((modelId) => ({ id: modelId })) },
  ...(disabled ? { disabled: true } : {}),
});

const meta = (over: Partial<SessionMeta> & { id: string }): SessionMeta => ({
  title: over.id,
  titleSource: "auto",
  cwd: "/repo",
  workspaceId: "w1",
  providerId: "p1",
  modelId: "m1",
  thinkingLevel: "high",
  piSessionFile: "/data/a.jsonl",
  pinned: false,
  archived: false,
  recentQueries: [],
  stats: null,
  createdAt: 1,
  updatedAt: 1,
  ...over,
});

const WS: TaskWorkspace[] = [
  { id: "w1", name: "一个工作区", path: "/repo" },
  { id: "w2", name: "另一个", path: "/repo/other" },
];

interface Harness {
  tasks: MobileTasks;
  submitted: SubmitAgentInput[];
  deps: MobileTaskDeps;
}

function harness(over: Partial<MobileTaskDeps> & { metas?: SessionMeta[] } = {}): Harness {
  const submitted: SubmitAgentInput[] = [];
  const deps: MobileTaskDeps = {
    listWorkspaces: async () => WS,
    defaultPath: () => "/home/default",
    listMetas: async () => over.metas ?? [meta({ id: "root", updatedAt: 100 })],
    readSettings: async () => ({}),
    listProviders: async () => [provider("p1", ["m1"]), provider("p2", ["m2"])],
    submitTurn: async (input) => {
      submitted.push(input);
    },
    newId: () => "new-session-id",
    log: () => undefined,
    ...over,
  };
  return { tasks: new MobileTasks(deps), submitted, deps };
}

describe("workspaces.list", () => {
  test("只回 id 与名字，不下发路径", async () => {
    const { tasks } = harness();
    assert.deepEqual(await tasks.listWorkspaces(), {
      workspaces: [
        { id: "w1", name: "一个工作区" },
        { id: "w2", name: "另一个" },
      ],
    });
  });

  test("没有工作区就是空数组（Home 不在里面）", async () => {
    const { tasks } = harness({ listWorkspaces: async () => [] });
    assert.deepEqual(await tasks.listWorkspaces(), { workspaces: [] });
  });
});

describe("sessions.start", () => {
  test("指定工作区：cwd 用工作区的 path，模型与思考档沿用最近一条根会话", async () => {
    const { tasks, submitted } = harness();
    const outcome = await tasks.start({ text: "帮我看下这个仓库", workspaceId: "w2" });
    assert.deepEqual(outcome, { ok: true, sessionId: "new-session-id" });
    assert.equal(submitted.length, 1);
    assert.deepEqual(submitted[0], {
      sessionId: "new-session-id",
      cwd: "/repo/other",
      workspaceId: "w2",
      resume: null,
      providerId: "p1",
      modelId: "m1",
      thinkingLevel: "high",
      text: "帮我看下这个仓库",
    });
  });

  test("不指定工作区：沿用最近一条根会话的 workspaceId + cwd", async () => {
    const metas = [
      meta({ id: "old", updatedAt: 10 }),
      meta({ id: "newer", workspaceId: "w2", cwd: "/repo/other", updatedAt: 20 }),
    ];
    const { tasks, submitted } = harness({ metas });
    assert.equal((await tasks.start({ text: "继续" })).ok, true);
    assert.equal(submitted[0]?.workspaceId, "w2");
    assert.equal(submitted[0]?.cwd, "/repo/other");
  });

  test("最近那条是子会话 / 自动化会话：不算数，退到下一条根会话", async () => {
    const metas = [
      meta({ id: "root", updatedAt: 10 }),
      meta({ id: "child", parentId: "root", workspaceId: "w2", cwd: "/repo/other", updatedAt: 30 }),
      meta({ id: "auto", automationId: "a1", workspaceId: "w2", cwd: "/repo/other", updatedAt: 40 }),
    ];
    const { tasks, submitted } = harness({ metas });
    await tasks.start({ text: "你好" });
    assert.equal(submitted[0]?.workspaceId, "w1");
    assert.equal(submitted[0]?.cwd, "/repo");
    assert.equal(submitted[0]?.thinkingLevel, "high");
  });

  test("一条根会话都没有：Home（workspaceId=null、defaultPath）+ settings.lastUsed + 默认思考档", async () => {
    const { tasks, submitted } = harness({
      metas: [],
      readSettings: async () => ({ lastUsed: { providerId: "p2", modelId: "m2" } }),
    });
    assert.equal((await tasks.start({ text: "第一次用手机" })).ok, true);
    assert.equal(submitted[0]?.workspaceId, null);
    assert.equal(submitted[0]?.cwd, "/home/default");
    assert.equal(submitted[0]?.providerId, "p2");
    assert.equal(submitted[0]?.modelId, "m2");
    assert.equal(submitted[0]?.thinkingLevel, defaultThinkingLevel("m2"));
  });

  test("最近根会话的工作区已删：退回 Home", async () => {
    const { tasks, submitted } = harness({ metas: [meta({ id: "root", workspaceId: "gone", cwd: "/gone" })] });
    await tasks.start({ text: "在吗" });
    assert.equal(submitted[0]?.workspaceId, null);
    assert.equal(submitted[0]?.cwd, "/home/default");
  });

  test("最近根会话的服务商被关了：退到 lastUsed", async () => {
    const { tasks, submitted } = harness({
      readSettings: async () => ({ lastUsed: { providerId: "p2", modelId: "m2" } }),
      listProviders: async () => [provider("p1", ["m1"], true), provider("p2", ["m2"])],
    });
    await tasks.start({ text: "在吗" });
    assert.equal(submitted[0]?.providerId, "p2");
    assert.equal(submitted[0]?.modelId, "m2");
  });

  test("最近根会话的模型已被删：退到 lastUsed", async () => {
    const { tasks, submitted } = harness({
      metas: [meta({ id: "root", modelId: "gone" })],
      readSettings: async () => ({ lastUsed: { providerId: "p2", modelId: "m2" } }),
    });
    await tasks.start({ text: "在吗" });
    assert.equal(submitted[0]?.providerId, "p2");
    assert.equal(submitted[0]?.modelId, "m2");
  });

  test("导入会话的占位服务商不算有模型：仍走 lastUsed", async () => {
    const { tasks, submitted } = harness({
      metas: [meta({ id: "imported", providerId: UNASSIGNED_PROVIDER_ID, modelId: "gpt-4" })],
      readSettings: async () => ({ lastUsed: { providerId: "p1", modelId: "m1" } }),
    });
    await tasks.start({ text: "在吗" });
    assert.equal(submitted[0]?.providerId, "p1");
  });

  test("工作区不存在：not_found，且不开轮", async () => {
    const { tasks, submitted } = harness();
    const outcome = await tasks.start({ text: "你好", workspaceId: "missing" });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok === false ? outcome.code : null, "not_found");
    assert.equal(submitted.length, 0);
  });

  test("没有任何可用模型：unavailable，且不开轮（不猜第一家服务商）", async () => {
    const { tasks, submitted } = harness({ metas: [], readSettings: async () => ({}) });
    const outcome = await tasks.start({ text: "你好" });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok === false ? outcome.code : null, "unavailable");
    assert.equal(submitted.length, 0);
  });

  test("lastUsed 只记了服务商、没有模型：同样 unavailable", async () => {
    const { tasks, submitted } = harness({ metas: [], readSettings: async () => ({ lastUsed: { providerId: "p1" } }) });
    const outcome = await tasks.start({ text: "你好" });
    assert.equal(outcome.ok, false);
    assert.equal(submitted.length, 0);
  });

  test("开轮抛错：回 internal，不假装成功", async () => {
    const { tasks } = harness({
      submitTurn: async () => {
        throw new Error("agent 进程不在");
      },
    });
    const outcome = await tasks.start({ text: "你好" });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok === false ? outcome.code : null, "internal");
  });

  test("思考档类型原样传出（最近根会话那一档）", async () => {
    const levels: ThinkingLevel[] = ["off", "low", "medium", "high"];
    for (const level of levels) {
      const { tasks, submitted } = harness({ metas: [meta({ id: "root", thinkingLevel: level })] });
      await tasks.start({ text: "x" });
      assert.equal(submitted[0]?.thinkingLevel, level);
    }
  });
});

describe("sessions.start 带上传", () => {
  const uploads: StagedUpload[] = [
    { name: "shot.png", mime: "image/png", size: 3, kind: "image", path: "/staging/1/data", data: "AAEC" },
    { name: "notes.txt", mime: "text/plain", size: 5, kind: "file", path: "/staging/2/data" },
  ];

  test("图片进 images（base64 + mime）；文件进 files（external 引用，指向暂存路径）", async () => {
    const { tasks, submitted } = harness();
    const outcome = await tasks.start({ text: "看这两个", uploads });
    assert.deepEqual(outcome, { ok: true, sessionId: "new-session-id" });
    assert.deepEqual(submitted[0]?.images, [{ type: "image", data: "AAEC", mimeType: "image/png" }]);
    assert.deepEqual(submitted[0]?.files, [
      { path: "/staging/2/data", name: "notes.txt", kind: "file", origin: "external" },
    ]);
    assert.equal(submitted[0]?.text, "看这两个");
  });

  test("正文为空时照常开轮（首句只有附件）", async () => {
    const { tasks, submitted } = harness();
    const outcome = await tasks.start({ text: "", uploads });
    assert.equal(outcome.ok, true);
    assert.equal(submitted[0]?.text, "");
    assert.equal(submitted[0]?.images?.length, 1);
  });

  test("只有图片不产 files；只有文件不产 images；不带 uploads 时两个字段都不出现", async () => {
    const imageHarness = harness();
    await imageHarness.tasks.start({ text: "", uploads: [uploads[0] as StagedUpload] });
    assert.equal(imageHarness.submitted[0]?.files, undefined);

    const fileHarness = harness();
    await fileHarness.tasks.start({ text: "", uploads: [uploads[1] as StagedUpload] });
    assert.equal(fileHarness.submitted[0]?.images, undefined);
    assert.equal(fileHarness.submitted[0]?.files?.length, 1);

    const none = harness();
    await none.tasks.start({ text: "纯文字" });
    assert.equal("images" in (none.submitted[0] ?? {}), false);
    assert.equal("files" in (none.submitted[0] ?? {}), false);
  });

  test("正文为空且没有上传：核心也拒（bad_request），不开轮", async () => {
    const { tasks, submitted } = harness();
    const outcome = await tasks.start({ text: "" });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok === false ? outcome.code : null, "bad_request");
    assert.equal(submitted.length, 0);
    // 空数组等同于没带
    assert.equal((await tasks.start({ text: "", uploads: [] })).ok, false);
    assert.equal(submitted.length, 0);
  });

  test("claim 出来的图片若没有 data（异常形状），退回成文件引用而不丢附件", async () => {
    const { tasks, submitted } = harness();
    const broken: StagedUpload = { name: "shot.png", mime: "image/png", size: 3, kind: "image", path: "/staging/3/data" };
    await tasks.start({ text: "", uploads: [broken] });
    assert.equal(submitted[0]?.images, undefined);
    assert.deepEqual(submitted[0]?.files, [{ path: "/staging/3/data", name: "shot.png", kind: "file", origin: "external" }]);
  });
});
