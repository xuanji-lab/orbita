import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { zh } from "../../messages-zh.ts";
import { en } from "../../messages-en.ts";
import type { RemoteReviewFolder, RemoteReviewListResult } from "../../../../shared/remote-review.ts";
import type { RemoteChatTarget } from "../remote/remote-chat.ts";
import {
  REMOTE_REVIEW_CONTROLS,
  RemoteReviewMemory,
  remoteAbsolutePath,
  remoteDiffNotice,
  remoteFetchDecision,
  remoteKindLetter,
  remoteReviewSections,
  remoteReviewView,
  remoteTurnEnded,
  reviewPanelTargetOf,
  type RemoteReviewTarget,
} from "./remote-review-panel.ts";

const chat = (over: Partial<RemoteChatTarget> = {}): RemoteChatTarget => ({
  host: "gpubox",
  dir: "/srv/gen",
  sessionId: "11111111-1111-4111-8111-111111111111",
  isNew: false,
  title: "t",
  workspaceName: "生成模型",
  me: "me",
  fixture: false,
  ...over,
});

const TARGET: RemoteReviewTarget = { host: "gpubox", dir: "/srv/gen", workspaceName: "生成模型", sessionId: "11111111-1111-4111-8111-111111111111" };

const entry = (path: string) => ({ path, kind: "modified" as const, added: 1, removed: 0, binary: false });
const okFolder = (dir: string, main: boolean, paths: readonly string[] = ["a.txt"]): RemoteReviewFolder => ({
  dir,
  main,
  state: { kind: "ok", entries: paths.map(entry), total: paths.length, truncated: false },
});

describe("面板看哪里", () => {
  test("主对话区是互联电脑上的会话（我的）：看它的工作区；副本照旧说明；本机会话照旧本机面板", () => {
    assert.deepEqual(reviewPanelTargetOf(chat(), null), { kind: "remote", target: TARGET });
    const mirror = chat({ mirror: { linkId: "lk-0123456789abcdef", owner: "Sam", mine: false, readable: true, ownerOnline: true, syncedAt: 1 } });
    assert.equal(reviewPanelTargetOf(mirror, null).kind, "mirror");
    assert.deepEqual(reviewPanelTargetOf(null, null), { kind: "local" });
  });

  test("队友的会话（开在右栏的标签里）：主对话区不是互联电脑上的会话时，看它的工作区，与我的会话看到的一样", () => {
    const teammate = chat({ sessionId: "22222222-2222-4222-8222-222222222222", notMine: { kind: "person", name: "Sam" } });
    const seen = reviewPanelTargetOf(null, teammate);
    assert.equal(seen.kind, "remote");
    assert.deepEqual(seen.kind === "remote" ? { host: seen.target.host, dir: seen.target.dir } : null, { host: "gpubox", dir: "/srv/gen" });
    assert.deepEqual(reviewPanelTargetOf(chat(), teammate), { kind: "remote", target: TARGET });
    const mirrorReading = chat({ mirror: { linkId: "lk-0123456789abcdef", owner: "Sam", mine: false, readable: true, ownerOnline: true, syncedAt: 1 } });
    assert.deepEqual(reviewPanelTargetOf(null, mirrorReading), { kind: "local" });
  });
});

describe("只读", () => {
  test("控件里没有任何会写的：没有暂存、丢弃、提交、还原、在本机打开", () => {
    assert.deepEqual([...REMOTE_REVIEW_CONTROLS].sort(), ["copy-path", "expand", "refresh"]);
    for (const writer of ["stage", "unstage", "discard", "commit", "revert", "restore", "reveal", "open"]) {
      assert.equal((REMOTE_REVIEW_CONTROLS as readonly string[]).includes(writer), false, writer);
    }
  });
});

describe("什么时候重拉", () => {
  test("这条会话的回合结束（跑着 / 等着 → 停下 / 失败）才算", () => {
    assert.equal(remoteTurnEnded("running", "idle"), true);
    assert.equal(remoteTurnEnded("waiting", "failed"), true);
    assert.equal(remoteTurnEnded("running", "running"), false);
    assert.equal(remoteTurnEnded("idle", "idle"), false);
    assert.equal(remoteTurnEnded(null, "idle"), false);
    assert.equal(remoteTurnEnded("idle", "running"), false);
    assert.equal(remoteTurnEnded("running", null), false);
  });

  test("窗口藏着时不问，欠着", () => {
    assert.equal(remoteFetchDecision(true), "owe");
    assert.equal(remoteFetchDecision(false), "ask");
  });

  test("上次看到的按主机 + 工作区记，只记成功的", () => {
    const memory = new RemoteReviewMemory();
    const ok: RemoteReviewListResult = { ok: true, folders: [okFolder("/srv/gen", true)] };
    memory.remember(TARGET, ok);
    memory.remember(TARGET, { ok: false, failure: "offline", detail: "x" });
    assert.equal(memory.get({ host: "gpubox", dir: "/srv/gen" }), ok);
    assert.equal(memory.get({ host: "labbox", dir: "/srv/gen" }), null);
    assert.equal(memory.get({ host: "gpubox", dir: "/srv/other" }), null);
  });
});

describe("分节", () => {
  test("只有主文件夹：一节，不标名字", () => {
    const sections = remoteReviewSections([okFolder("/srv/gen", true)]);
    assert.deepEqual(sections.map((section) => section.label), [null]);
  });

  test("附加文件夹是仓库才成一节，按文件夹名标；不是仓库、不在了、没有 git 的略去", () => {
    const sections = remoteReviewSections([
      okFolder("/srv/gen", true),
      okFolder("/data/cifar10", false),
      { dir: "/data/plain", main: false, state: { kind: "not-repo" } },
      { dir: "/data/gone", main: false, state: { kind: "missing" } },
      { dir: "/data/nogit", main: false, state: { kind: "no-git" } },
      { dir: "/data/slow/", main: false, state: { kind: "timeout" } },
    ]);
    assert.deepEqual(
      sections.map((section) => [section.dir, section.label]),
      [
        ["/srv/gen", "gen"],
        ["/data/cifar10", "cifar10"],
        ["/data/slow/", "slow"],
      ],
    );
  });
});

describe("每种情况说哪一句", () => {
  const view = (result: RemoteReviewListResult | null, cached: RemoteReviewListResult | null = null) => remoteReviewView(result, cached, TARGET, zh);

  test("还没回过：读取中；回过的先画上次的", () => {
    assert.equal(view(null).kind, "loading");
    const cached: RemoteReviewListResult = { ok: true, folders: [okFolder("/srv/gen", true)] };
    assert.equal(view(null, cached).kind, "list");
  });

  test("不是仓库、没有 git、太大没答完、文件夹不在了、老助手：各一句", () => {
    const main = (state: RemoteReviewFolder["state"]): RemoteReviewListResult => ({ ok: true, folders: [{ dir: "/srv/gen", main: true, state }] });
    assert.deepEqual(view(main({ kind: "not-repo" })), { kind: "sentence", text: zh.remoteReview.notRepo("生成模型"), tone: "muted" });
    assert.deepEqual(view(main({ kind: "no-git" })), { kind: "sentence", text: zh.remoteReview.noGit("gpubox"), tone: "muted" });
    assert.deepEqual(view(main({ kind: "timeout" })), { kind: "sentence", text: zh.remoteReview.timeout("gpubox", 20), tone: "muted" });
    assert.deepEqual(view(main({ kind: "missing" })), { kind: "sentence", text: zh.remoteReview.missing("gpubox"), tone: "muted" });
    assert.deepEqual(view({ ok: false, failure: "old-helper", detail: "unknown cmd" }), { kind: "sentence", text: zh.remoteReview.oldHelper("gpubox"), tone: "muted", detail: "unknown cmd" });
    assert.equal(view({ ok: false, failure: "offline", detail: "" }).kind, "sentence");
    const unsafe = view(main({ kind: "error", code: "unsafe", message: "detected dubious ownership" }));
    assert.deepEqual(unsafe, { kind: "sentence", text: zh.remoteReview.unsafe("gpubox"), tone: "danger", detail: "detected dubious ownership" });
  });

  test("每一句都是一句：中文以句号收尾、英文以句点收尾，不带换行", () => {
    for (const table of [zh, en]) {
      const words = table.remoteReview;
      const sentences = [
        words.notRepo("生成模型"),
        words.noGit("gpubox"),
        words.timeout("gpubox", 20),
        words.missing("gpubox"),
        words.oldHelper("gpubox"),
        words.unsafe("gpubox"),
        words.oldGit("gpubox"),
        words.offline("gpubox"),
        words.unreadable("gpubox"),
        words.binary,
      ];
      for (const text of sentences) {
        assert.doesNotMatch(text, /\n/);
        assert.match(text, /[。.]$/);
      }
    }
  });

  test("主文件夹不是仓库、附加的仓库有改动：照列附加的那节，主文件夹那节说一句", () => {
    const result: RemoteReviewListResult = { ok: true, folders: [{ dir: "/srv/gen", main: true, state: { kind: "not-repo" } }, okFolder("/data/cifar10", false)] };
    const shown = view(result);
    assert.equal(shown.kind, "list");
    assert.deepEqual(shown.kind === "list" ? shown.sections.map((section) => section.state.kind) : null, ["not-repo", "ok"]);
  });

  test("仓库都没有改动：空态；连不上而手里有上次的：照画上次的并说连不上", () => {
    const empty: RemoteReviewListResult = { ok: true, folders: [okFolder("/srv/gen", true, [])] };
    assert.deepEqual(view(empty), { kind: "empty", hint: zh.remoteReview.noChangesHint("gpubox") });
    const cached: RemoteReviewListResult = { ok: true, folders: [okFolder("/srv/gen", true)] };
    const stale = view({ ok: false, failure: "offline", detail: "" }, cached);
    assert.equal(stale.kind, "list");
    assert.equal(stale.kind === "list" ? stale.stale : null, zh.remoteReview.offlineStale("gpubox"));
  });
});

describe("行与正文", () => {
  test("状态字母与 git 的写法一致", () => {
    assert.deepEqual(
      (["modified", "added", "deleted", "renamed", "untracked"] as const).map(remoteKindLetter),
      ["M", "A", "D", "R", "U"],
    );
  });

  test("二进制与太大各一句话，没有外部打开的出口；有正文交给 DiffBody", () => {
    assert.deepEqual(remoteDiffNotice({ diff: null, binary: true, restored: false }, zh), { kind: "notice", text: zh.remoteReview.binary, tone: "muted" });
    assert.deepEqual(remoteDiffNotice({ diff: null, binary: false, restored: false, tooLarge: { exceeded: "bytes", message: "" } }, zh), {
      kind: "notice",
      text: zh.review.tooLarge("bytes"),
      tone: "muted",
    });
    assert.equal(remoteDiffNotice({ diff: null, binary: false, restored: false, error: { reason: "outside-workspace", message: "" } }, zh)?.tone, "danger");
    assert.equal(remoteDiffNotice({ diff: "@@ -1 +1 @@\n-a\n+b", binary: false, restored: false }, zh), null);
    assert.equal(remoteDiffNotice({ diff: null, binary: false, restored: true }, zh)?.text, zh.remoteReview.unchanged);
  });

  test("悬停与复制用互联电脑上的绝对路径", () => {
    assert.equal(remoteAbsolutePath("/srv/gen/", "a/b.txt"), "/srv/gen/a/b.txt");
    assert.equal(remoteAbsolutePath("/srv/gen", "b.txt"), "/srv/gen/b.txt");
  });
});
