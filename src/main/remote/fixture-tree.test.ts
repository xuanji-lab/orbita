/**
 * fixture 的文件树要有验收清单上的每一样：套着的文件夹、Markdown、文本、图、PDF、表格、500 项的文件夹、读不了的文件夹、
 * 指到根外的软链、超过预览上限的文件；老助手那台不认识文件树的命令；挪走了的附加文件夹列不出来。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { REMOTE_FILE_PREVIEW_MAX_BYTES, type RemoteTreeEntry, type RemoteTreeListResult } from "../../shared/remote-files.ts";
import { RemoteTreeFixture } from "./fixture-tree.ts";
import { FileReadError } from "./tree.ts";

const MAIN = "/home/shared/generative-models";
const base = { host: "gpubox", dir: MAIN, root: MAIN };

function entries(result: RemoteTreeListResult): RemoteTreeEntry[] {
  assert.equal(result.ok, true, result.ok ? "" : result.detail);
  return result.ok ? result.entries : [];
}

describe("RemoteTreeFixture", () => {
  const fixture = new RemoteTreeFixture("full");

  test("主文件夹：文件夹在前、点开头的在后；有软链、套接字、读不了的文件夹", async () => {
    const top = entries(await fixture.list({ ...base, path: MAIN, offset: 0, limit: 200 }));
    const names = top.map((entry) => entry.name);
    assert.deepEqual(names.slice(0, 4), ["figures", "notes", "private", "results"]);
    assert.equal(names.at(-1), ".cache");
    assert.equal(top.find((entry) => entry.name === "sam-home")?.kind, "symlink");
    assert.equal(top.find((entry) => entry.name === "tensorboard.sock")?.kind, "other");
    const locked = await fixture.list({ ...base, path: `${MAIN}/private`, offset: 0, limit: 200 });
    assert.equal(locked.ok === false && locked.failure, "denied");
    const escape = await fixture.list({ ...base, path: `${MAIN}/sam-home`, offset: 0, limit: 200 });
    assert.equal(escape.ok === false && escape.failure, "outside");
  });

  test("500 项的文件夹分批；超过预览上限的数据；图、PDF、表格的字节是真的", async () => {
    const runs = await fixture.list({ ...base, path: `${MAIN}/results/runs`, offset: 200, limit: 200 });
    assert.equal(runs.ok && runs.total, 500);
    assert.equal(entries(runs)[0]?.name, "run_200.json");
    const results = entries(await fixture.list({ ...base, path: `${MAIN}/results`, offset: 0, limit: 200 }));
    assert.ok((results.find((entry) => entry.name === "samples_50k.npz")?.size ?? 0) > REMOTE_FILE_PREVIEW_MAX_BYTES);
    const png = await fixture.read({ ...base, path: `${MAIN}/figures/mem_ratio.png` }, 0, 8);
    assert.deepEqual([...png.data], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const pdf = await fixture.read({ ...base, path: `${MAIN}/figures/report.pdf` }, 0, 5);
    assert.equal(pdf.data.toString(), "%PDF-");
    const xlsx = await fixture.read({ ...base, path: `${MAIN}/results/summary.xlsx` }, 0, 2);
    assert.equal(xlsx.data.toString(), "PK");
    const deep = entries(await fixture.list({ ...base, path: `${MAIN}/notes/2026-12/drafts/section5`, offset: 0, limit: 200 }));
    assert.equal(deep[0]?.name, "outline.md");
  });

  test("列出之后被删的那份：打开说不在了，下一次列就没有它", async () => {
    const path = `${MAIN}/notes/vanished.log`;
    assert.equal(entries(await fixture.list({ ...base, path: `${MAIN}/notes`, offset: 0, limit: 200 })).some((entry) => entry.name === "vanished.log"), true);
    await assert.rejects(fixture.read({ ...base, path }, 0, 10), (error: unknown) => error instanceof FileReadError && error.failure === "missing");
    assert.equal(entries(await fixture.list({ ...base, path: `${MAIN}/notes`, offset: 0, limit: 200 })).some((entry) => entry.name === "vanished.log"), false);
  });

  test("附加文件夹：cifar10 列得出，挪走了的 checkpoints-2025 回 missing；名单之外的根回 outside", async () => {
    const cifar = "/home/shared/datasets/cifar10";
    assert.equal(entries(await fixture.list({ ...base, root: cifar, path: cifar, offset: 0, limit: 200 })).some((entry) => entry.name === "labels.csv"), true);
    const moved = await fixture.list({ ...base, root: "/home/shared/checkpoints-2025", path: "/home/shared/checkpoints-2025", offset: 0, limit: 200 });
    assert.equal(moved.ok === false && moved.failure, "missing");
    const other = await fixture.list({ ...base, root: "/etc", path: "/etc", offset: 0, limit: 200 });
    assert.equal(other.ok === false && other.failure, "outside");
  });
});
