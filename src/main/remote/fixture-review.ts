/**
 * fixture 的「审查改动」（ORBITA_REMOTE_FIXTURE 开着时 remote:review-* 走这里，绝不连真的互联电脑）：
 *
 * - gpubox「生成模型」：改、增、删、改名、未跟踪各有，一份二进制改动、一份超过正文上限的改动；
 *   附加的数据集文件夹自己是个仓库，改了一处；另一个附加文件夹已经不在了（界面略去）。
 * - gpubox「游戏开发」：不是 git 仓库。
 * - gpubox「论文写作」：当成那边的助手是旧版、不认识这两条命令（真的助手按主机分新旧；这里借一个看得见会话的工作区演）。
 * - labbox「orbita」：仓库太大，时限里没答完。
 * 连不上的主机照 fixtureHostOffline 说连不上。
 */
import { REMOTE_REVIEW_MAX_FILES, type RemoteReviewDiffArgs, type RemoteReviewDiffResult, type RemoteReviewEntry, type RemoteReviewFolder, type RemoteReviewListResult } from "../../shared/remote-review.ts";
import type { RemoteWorkspaceRef } from "../../shared/remote-sessions.ts";
import { reviewDiffError, type ReviewDiff } from "../../shared/review.ts";
import { fixtureHostOffline, remoteFixture, type RemoteFixtureScene } from "./fixture.ts";
import { parseRemoteReviewDiff, type RemoteReviewSource } from "./review.ts";

const GENERATIVE = "/home/shared/generative-models";
const DATASET = "/home/shared/datasets/cifar10";
const GAME = "/home/shared/game-dev";
const PAPER = "/home/shared/paper";
const ORBITA = "/home/shared/orbita";
const SLOW_MS = 350;

interface FixtureFile {
  entry: RemoteReviewEntry;
  /** null = 二进制；字符串 = unified diff；"too-large" = 超过上限 */
  diff: string | null | "too-large";
}

function patch(path: string, hunks: readonly string[], from?: string): string {
  const head =
    from === undefined
      ? [`diff --git a/${path} b/${path}`, "index 3f2a1c9..8b7e0d4 100644", `--- a/${path}`, `+++ b/${path}`]
      : [`diff --git a/${from} b/${path}`, "similarity index 88%", `rename from ${from}`, `rename to ${path}`, "index 51c0e2a..a94d3f7 100644", `--- a/${from}`, `+++ b/${path}`];
  return [...head, ...hunks].join("\n");
}

function created(path: string, lines: readonly string[], untracked = false): string {
  return [
    `diff --git a/${path} b/${path}`,
    "new file mode 100644",
    ...(untracked ? [] : ["index 0000000..c41d2e8"]),
    "--- /dev/null",
    `+++ b/${path}`,
    `@@ -0,0 +1,${String(lines.length)} @@`,
    ...lines.map((line) => `+${line}`),
  ].join("\n");
}

function removed(path: string, lines: readonly string[]): string {
  return [`diff --git a/${path} b/${path}`, "deleted file mode 100644", "index 7d1e0b3..0000000", `--- a/${path}`, "+++ /dev/null", `@@ -1,${String(lines.length)} +0,0 @@`, ...lines.map((line) => `-${line}`)].join("\n");
}

const DPM_SOLVER = [
  '"""DPM-Solver++（二阶多步）采样器。"""',
  "import torch",
  "",
  "",
  "class DPMSolverPP:",
  "    def __init__(self, model, schedule, steps=20):",
  "        self.model = model",
  "        self.schedule = schedule",
  "        self.steps = steps",
  "",
  "    def timesteps(self):",
  "        return torch.linspace(1.0, 1e-3, self.steps + 1)",
  "",
  "    @torch.no_grad()",
  "    def sample(self, x):",
  "        prev = None",
  "        ts = self.timesteps()",
  "        for i in range(self.steps):",
  "            eps = self.model(x, ts[i])",
  "            x0 = self.schedule.predict_x0(x, eps, ts[i])",
  "            if prev is None:",
  "                x = self.schedule.first_order(x, x0, ts[i], ts[i + 1])",
  "            else:",
  "                x = self.schedule.second_order(x, x0, prev, ts[i - 1], ts[i], ts[i + 1])",
  "            prev = x0",
  "        return x",
];

const OLD_DDIM = [
  "sampler: ddim",
  "steps: 50",
  "eta: 0.0",
  "guidance: 1.0",
  "clip_denoised: true",
  "seed: 1234",
  "batch: 64",
  "log_every: 10",
];

const PLOT_FID = [
  "import json",
  "import matplotlib.pyplot as plt",
  "",
  'runs = json.load(open("logs/fid.json"))',
  "steps = [run['steps'] for run in runs]",
  "fid = [run['fid'] for run in runs]",
  "plt.plot(steps, fid, marker='o')",
  "plt.xlabel('采样步数')",
  "plt.ylabel('FID（1 万张）')",
  "plt.savefig('assets/fid_curve.png', dpi=200)",
];

function entry(path: string, kind: RemoteReviewEntry["kind"], added: number, removedLines: number, extra: Partial<RemoteReviewEntry> = {}): RemoteReviewEntry {
  return { path, kind, added, removed: removedLines, binary: false, ...extra };
}

const MAIN_FILES: readonly FixtureFile[] = [
  {
    entry: entry("train.py", "modified", 3, 2),
    diff: patch("train.py", [
      "@@ -14,9 +14,10 @@ from samplers import ddim",
      " ",
      " def evaluate(model, loader, cfg):",
      "     model.eval()",
      "-    sampler = ddim.DDIMSampler(model, steps=50)",
      "-    images = sampler.sample(cfg.n_eval)",
      "+    sampler = DPMSolverPP(model, cfg.schedule, steps=cfg.steps)",
      "+    images = sampler.sample(torch.randn(cfg.n_eval, 3, 32, 32))",
      "+    log_fid(images, cfg)",
      "     return fid(images, loader)",
      " ",
      " ",
    ]),
  },
  { entry: entry("samplers/dpm_solver.py", "added", DPM_SOLVER.length, 0), diff: created("samplers/dpm_solver.py", DPM_SOLVER) },
  { entry: entry("configs/old_ddim.yaml", "deleted", 0, OLD_DDIM.length), diff: removed("configs/old_ddim.yaml", OLD_DDIM) },
  {
    entry: entry("notes/related-work.md", "renamed", 2, 1, { from: "notes/related.md" }),
    diff: patch(
      "notes/related-work.md",
      ["@@ -1,4 +1,5 @@", "-# 相关工作", "+# 相关工作（采样器）", "+", " - DDIM：确定性采样，50 步", " - DPM-Solver++：二阶多步，20 步可比 DDIM 50 步", " - 一致性模型：一步出图，质量差一截"],
      "notes/related.md",
    ),
  },
  { entry: entry("scripts/plot_fid.py", "untracked", PLOT_FID.length, 0), diff: created("scripts/plot_fid.py", PLOT_FID, true) },
  { entry: entry("assets/fid_curve.png", "modified", 0, 0, { binary: true }), diff: null },
  { entry: entry("logs/sweep_seeds.csv", "modified", 9200, 8800), diff: "too-large" },
];

const DATASET_FILES: readonly FixtureFile[] = [
  {
    entry: entry("labels/split.json", "modified", 2, 1),
    diff: patch("labels/split.json", ["@@ -1,5 +1,6 @@", " {", '-  "train": 50000,', '+  "train": 45000,', '+  "val": 5000,', '   "test": 10000,', '   "seed": 0', " }"]),
  },
];

function ok(dir: string, main: boolean, files: readonly FixtureFile[]): RemoteReviewFolder {
  const entries = files.map((file) => file.entry).slice(0, REMOTE_REVIEW_MAX_FILES);
  return { dir, main, state: { kind: "ok", entries, total: files.length, truncated: false } };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class RemoteReviewFixture implements RemoteReviewSource {
  private readonly scene: RemoteFixtureScene;

  constructor(scene: RemoteFixtureScene) {
    this.scene = scene;
  }

  private offline(ref: RemoteWorkspaceRef): boolean {
    return fixtureHostOffline(this.scene, ref.host, Date.now());
  }

  private known(ref: RemoteWorkspaceRef): { attached: readonly string[] } | null {
    const workspace = remoteFixture(this.scene, Date.now()).workspaces.find((candidate) => candidate.host === ref.host && candidate.dir === ref.dir);
    return workspace === undefined ? null : { attached: (workspace.attached ?? []).map((item) => item.dir) };
  }

  async list(ref: RemoteWorkspaceRef): Promise<RemoteReviewListResult> {
    await sleep(SLOW_MS);
    if (this.offline(ref)) return { ok: false, failure: "offline", detail: "fixture: host offline" };
    const workspace = this.known(ref);
    if (workspace === null) return { ok: false, failure: "missing", detail: "fixture: no such workspace" };
    if (ref.dir === PAPER) return { ok: false, failure: "old-helper", detail: "unknown-command: unknown cmd: review-state" };
    if (ref.dir === GAME) return { ok: true, folders: [{ dir: GAME, main: true, state: { kind: "not-repo" } }], fixture: true };
    if (ref.dir === ORBITA) return { ok: true, folders: [{ dir: ORBITA, main: true, state: { kind: "timeout" } }], fixture: true };
    if (ref.dir !== GENERATIVE) return { ok: true, folders: [{ dir: ref.dir, main: true, state: { kind: "not-repo" } }], fixture: true };
    const attached = workspace.attached.map((dir): RemoteReviewFolder => (dir === DATASET ? ok(dir, false, DATASET_FILES) : { dir, main: false, state: { kind: "missing" } }));
    return { ok: true, folders: [ok(GENERATIVE, true, MAIN_FILES), ...attached], fixture: true };
  }

  async diff(args: RemoteReviewDiffArgs): Promise<RemoteReviewDiffResult> {
    await sleep(SLOW_MS / 2);
    if (this.offline(args)) return { ok: false, failure: "offline", detail: "fixture: host offline" };
    if (args.dir === PAPER) return { ok: false, failure: "old-helper", detail: "unknown-command: unknown cmd: review-diff" };
    const files = args.dir === GENERATIVE && args.folder === GENERATIVE ? MAIN_FILES : args.dir === GENERATIVE && args.folder === DATASET ? DATASET_FILES : null;
    const file = files?.find((candidate) => candidate.entry.path === args.path) ?? null;
    if (file === null) return { ok: true, diff: reviewDiffError("outside-workspace", "fixture: not a listed file") };
    return { ok: true, diff: fixtureDiff(file) };
  }
}

function fixtureDiff(file: FixtureFile): ReviewDiff {
  if (file.diff === "too-large") return parseRemoteReviewDiff({ diff: null, binary: false, tooLarge: true });
  if (file.diff === null) return parseRemoteReviewDiff({ diff: null, binary: true });
  return parseRemoteReviewDiff({ diff: file.diff, binary: false });
}
