/**
 * fixture 的「审查改动」：开发与截图要用到的每一种情况都在（ORBITA_REMOTE_FIXTURE=full）。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { RemoteReviewFixture } from "./fixture-review.ts";

const GEN = { host: "gpubox", dir: "/home/shared/generative-models" };

describe("RemoteReviewFixture（full）", () => {
  test("生成模型：改、增、删、改名、未跟踪、二进制、超过上限各一份；附加的数据集仓库改了一处；不在了的附加文件夹照实报", async () => {
    const listed = await new RemoteReviewFixture("full").list(GEN);
    assert.equal(listed.ok, true);
    if (!listed.ok) return;
    const [main, dataset, gone] = listed.folders;
    assert.equal(main?.state.kind, "ok");
    const entries = main?.state.kind === "ok" ? main.state.entries : [];
    assert.deepEqual(new Set(entries.map((entry) => entry.kind)), new Set(["modified", "added", "deleted", "renamed", "untracked"]));
    assert.ok(entries.some((entry) => entry.binary));
    assert.equal(dataset?.dir, "/home/shared/datasets/cifar10");
    assert.equal(dataset?.state.kind === "ok" ? dataset.state.entries.length : 0, 1);
    assert.equal(gone?.state.kind, "missing");
    const fixture = new RemoteReviewFixture("full");
    const tooLarge = await fixture.diff({ ...GEN, folder: GEN.dir, path: "logs/sweep_seeds.csv" });
    assert.equal(tooLarge.ok ? tooLarge.diff.tooLarge?.exceeded : null, "bytes");
    const binary = await fixture.diff({ ...GEN, folder: GEN.dir, path: "assets/fid_curve.png" });
    assert.equal(binary.ok ? binary.diff.binary : null, true);
    const renamed = await fixture.diff({ ...GEN, folder: GEN.dir, path: "notes/related-work.md", from: "notes/related.md" });
    assert.match(renamed.ok ? (renamed.diff.diff ?? "") : "", /rename from notes\/related\.md/);
    const attached = await fixture.diff({ ...GEN, folder: "/home/shared/datasets/cifar10", path: "labels/split.json" });
    assert.match(attached.ok ? (attached.diff.diff ?? "") : "", /"val": 5000/);
  });

  test("游戏开发不是仓库、论文写作的助手是旧版、labbox 的 orbita 没答完", async () => {
    const fixture = new RemoteReviewFixture("full");
    const game = await fixture.list({ host: "gpubox", dir: "/home/shared/game-dev" });
    assert.equal(game.ok ? game.folders[0]?.state.kind : null, "not-repo");
    const paper = await fixture.list({ host: "gpubox", dir: "/home/shared/paper" });
    assert.equal(paper.ok ? null : paper.failure, "old-helper");
    const slow = await fixture.list({ host: "labbox", dir: "/home/shared/orbita" });
    assert.equal(slow.ok ? slow.folders[0]?.state.kind : null, "timeout");
  });
});
