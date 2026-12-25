/** 本机一侧算「这条会话产出了哪些文件」（localOutputs）与对账上传（syncSessionFiles），不经助手 */
import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MIRROR_FILE_MAX_BYTES } from "../../shared/cloud-mirror.ts";
import { emptyStatusDigestState, type StatusDigestState } from "../../shared/status-digest.ts";
import type { SessionMeta } from "../../shared/session.ts";
import { localOutputs, outputIdOf, syncSessionFiles, type FilesSyncCall, type LocalOutput } from "./mirror-files.ts";

const S = "11111111-1111-4111-8111-111111111111";
const KID = "22222222-2222-4222-8222-222222222222";

let root = "";
let work = "";
let outside = "";
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "orbita-mirror-files-")));
  work = join(root, "work");
  outside = join(root, "outside");
  await mkdir(work, { recursive: true });
  await mkdir(outside, { recursive: true });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function meta(id: string, title: string, patch: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    title,
    titleSource: "derived",
    stats: null,
    cwd: work,
    providerId: "p",
    modelId: "m",
    thinkingLevel: "medium",
    createdAt: 1,
    updatedAt: 1,
    workspaceId: null,
    piSessionFile: null,
    pinned: false,
    archived: false,
    recentQueries: [],
    ...patch,
  };
}

function digest(patch: Partial<StatusDigestState["outputs"]>): StatusDigestState {
  const state = emptyStatusDigestState();
  return { ...state, outputs: { ...state.outputs, ...patch } };
}

describe("localOutputs：与状态卡「产出」同一个口径", () => {
  test("自己的与子会话的（by = 子会话标题）；看板不算；只认落在根里的普通文件——外面的、软链出去的、目录、不在了的都不算", async () => {
    await writeFile(join(work, "report.md"), "报告");
    await writeFile(join(work, "chart.png"), "png");
    await writeFile(join(outside, "secret.md"), "私密");
    await symlink(join(outside, "secret.md"), join(work, "link.md"));
    await mkdir(join(work, "folder.md"));
    const own = digest({ docs: [join(work, "report.md"), join(outside, "secret.md"), join(work, "link.md"), join(work, "folder.md"), join(work, "gone.md")], boards: [["board:看板", { title: "看板", at: 1, plugin: null, boardCall: null } as never]] });
    const kid = digest({ edited: ["chart.png"] });
    const out = await localOutputs(
      {
        digests: async () => ({ [S]: own, [KID]: kid }),
        children: async () => [meta(KID, "画图的子会话", { parentId: S })],
        roots: async () => [work],
      },
      meta(S, "主"),
    );
    assert.deepEqual(
      out.map((file) => [file.name, file.kind, file.by]).sort(),
      [
        ["chart.png", "image", "画图的子会话"],
        ["report.md", "doc", null],
      ],
    );
    const report = out.find((file) => file.name === "report.md");
    assert.equal(report?.id, outputIdOf(join(work, "report.md")));
    assert.equal(report?.size, Buffer.byteLength("报告"));
  });

  test("没有摘要（没跑过）/ 没有产出 → 空，不去算根", async () => {
    let asked = 0;
    const out = await localOutputs({ digests: async () => ({ [S]: null }), children: async () => [], roots: async () => (asked++, [work]) }, meta(S, "主"));
    assert.deepEqual(out, []);
    assert.equal(asked, 0);
  });
});

describe("syncSessionFiles：变了的才传", () => {
  const sha = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

  async function local(name: string, data: string | null, size?: number): Promise<LocalOutput> {
    const path = join(work, name);
    await writeFile(path, data ?? "");
    if (size !== undefined) await truncate(path, size);
    return { id: outputIdOf(path), name, kind: "doc", size: size ?? Buffer.byteLength(data ?? ""), mtime: 100, by: null, path };
  }

  function recorder() {
    const calls: { cmd: string; args: Record<string, unknown>; body?: string }[] = [];
    const call = (async (cmd: string, args: Record<string, unknown>, body?: string) => {
      calls.push({ cmd, args, ...(body === undefined ? {} : { body }) });
      if (cmd === "mirror-file-put") return { done: true, partBytes: args["size"] };
      return { files: args["files"] };
    }) as FilesSyncCall;
    return { calls, call };
  }

  test("第一次：小的传内容（sha256 对得上）、超过上限的只进清单；同样的再对一次账：一次调用都没有", async () => {
    const small = await local("a.md", "第一版");
    const big = await local("b.mp4", null, MIRROR_FILE_MAX_BYTES + 1);
    const first = recorder();
    const result = await syncSessionFiles({ sessionId: S, local: [small, big], cloud: undefined, call: first.call, budget: 1e9 });
    assert.deepEqual(first.calls.map((entry) => entry.cmd), ["mirror-file-put", "mirror-files-set"]);
    assert.equal(first.calls[0]?.args["sha256"], sha("第一版"));
    assert.equal(Buffer.from(first.calls[0]?.body ?? "", "base64").toString("utf8"), "第一版");
    assert.deepEqual(result.index?.files.map((file) => [file.name, file.sha256 === null]), [
      ["a.md", false],
      ["b.mp4", true],
    ]);
    const second = recorder();
    await syncSessionFiles({ sessionId: S, local: [small, big], cloud: result.index ?? undefined, call: second.call, budget: 1e9 });
    assert.deepEqual(second.calls, []);
  });

  test("内容一样、只是改了修改时刻：重算 sha256 发现一样，不重传内容，只换清单", async () => {
    const small = await local("a.md", "同样");
    const first = recorder();
    const { index } = await syncSessionFiles({ sessionId: S, local: [small], cloud: undefined, call: first.call, budget: 1e9 });
    const touched = { ...small, mtime: 200 };
    const second = recorder();
    await syncSessionFiles({ sessionId: S, local: [touched], cloud: index ?? undefined, call: second.call, budget: 1e9 });
    assert.deepEqual(second.calls.map((entry) => entry.cmd), ["mirror-files-set"]);
  });

  test("大小没变、内容改了（修改时刻变了）：重算出新的 sha256，重传内容", async () => {
    const small = await local("a.md", "甲版");
    const first = recorder();
    const { index } = await syncSessionFiles({ sessionId: S, local: [small], cloud: undefined, call: first.call, budget: 1e9 });
    await writeFile(small.path, "乙版");
    const edited = { ...small, mtime: 200 };
    const second = recorder();
    const result = await syncSessionFiles({ sessionId: S, local: [edited], cloud: index ?? undefined, call: second.call, budget: 1e9 });
    assert.deepEqual(second.calls.map((entry) => entry.cmd), ["mirror-file-put", "mirror-files-set"]);
    assert.equal(second.calls[0]?.args["sha256"], sha("乙版"));
    assert.equal(result.index?.files[0]?.sha256, sha("乙版"));
  });

  test("这一轮的字节预算用完：后面的不传，清单不提交（下一轮接着来）", async () => {
    const one = await local("one.md", "x".repeat(100));
    const two = await local("two.md", "y".repeat(100));
    const { calls, call } = recorder();
    const result = await syncSessionFiles({ sessionId: S, local: [one, two], cloud: undefined, call, budget: 150 });
    assert.equal(result.index, null);
    assert.deepEqual(calls.map((entry) => entry.cmd), ["mirror-file-put"]);
  });

  test("本机那一份读的途中变了（大小对不上）：这一份这一轮跳过，不进清单", async () => {
    const small = await local("a.md", "原来的");
    await writeFile(small.path, "变长了很多很多");
    const { calls, call } = recorder();
    const result = await syncSessionFiles({ sessionId: S, local: [small], cloud: undefined, call, budget: 1e9 });
    assert.deepEqual(calls.map((entry) => entry.cmd), []);
    assert.deepEqual(result.index?.files, []);
  });
});
