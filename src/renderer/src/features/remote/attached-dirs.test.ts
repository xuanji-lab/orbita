import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { RemoteSnapshot, RemoteWorkspace } from "@shared/remote-sessions";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { attachBlockText, attachChoiceOf, attachedRowView, attachFailureText, cloudWorkspaceOf, folderName } from "./attached-dirs.ts";
import { cloudFolderItems, childDir, nextHome, parentDir } from "./cloud-folder-menu.ts";

const SAM = { id: "b".repeat(32), name: "Sam Lee" };
const ME = "a".repeat(32);

function workspace(patch: Partial<RemoteWorkspace> = {}): RemoteWorkspace {
  return {
    id: "ws-0123456789ab",
    host: "gpubox",
    dir: "/home/shared/gen",
    name: "生成模型",
    me: ME,
    connection: { status: "online", syncedAt: 1 },
    sessions: [],
    notes: { items: [], truncated: false, people: [] },
    attached: [{ dir: "/srv/data", addedBy: SAM, addedAt: 1 }],
    ...patch,
  };
}

describe("attachChoiceOf：浏览时哪一层不能选", () => {
  test("主文件夹本身、它里面、已经附加的不能选；名字只是前缀相同的兄弟文件夹能选；尾部斜杠不算数", () => {
    const ws = workspace();
    assert.equal(attachChoiceOf("/home/shared/gen", ws), "main");
    assert.equal(attachChoiceOf("/home/shared/gen/", ws), "main");
    assert.equal(attachChoiceOf("/home/shared/gen/src", ws), "inside-main");
    assert.equal(attachChoiceOf("/home/shared/generative", ws), "ok");
    assert.equal(attachChoiceOf("/home/shared", ws), "ok");
    assert.equal(attachChoiceOf("/srv/data", ws), "attached");
    assert.equal(attachChoiceOf("/srv/data/sub", ws), "ok");
    assert.equal(attachChoiceOf("/srv", ws), "ok");
  });

  test("每种不能选都有一句话；能选的没有", () => {
    assert.equal(attachBlockText("ok", en), null);
    for (const choice of ["main", "inside-main", "attached"] as const) {
      assert.ok((attachBlockText(choice, en) ?? "").length > 0);
      assert.ok((attachBlockText(choice, zh) ?? "").length > 0);
    }
    assert.notEqual(attachBlockText("main", zh), attachBlockText("inside-main", zh));
  });
});

describe("attachedRowView：一行写什么", () => {
  test("谁加的：别人写名字、我写「我」、名册里查不到写一句；路径整串写出来", () => {
    assert.deepEqual(attachedRowView({ dir: "/srv/data", addedBy: SAM, addedAt: 1 }, ME, zh), { name: "data", path: "/srv/data", who: "Sam Lee 加的", problem: null });
    assert.equal(attachedRowView({ dir: "/srv/data", addedBy: { id: ME, name: "Alex" }, addedAt: 1 }, ME, zh).who, "我加的");
    assert.equal(attachedRowView({ dir: "/srv/data", addedBy: { id: ME, name: "Alex" }, addedAt: 1 }, null, en).who, "Added by Alex");
    assert.equal(attachedRowView({ dir: "/srv/data", addedBy: null, addedAt: 0 }, ME, zh).who, zh.remoteFolders.addedByUnknown);
  });

  test("坏的一行：原因 + 会话会跳过它；三种原因各不相同", () => {
    const texts = (["missing", "not-directory", "unreadable"] as const).map((problem) => attachedRowView({ dir: "/srv/x", addedBy: SAM, addedAt: 1, problem }, ME, zh).problem);
    assert.equal(new Set(texts).size, 3);
    for (const text of texts) {
      assert.ok(text !== null && text.includes("跳过"), String(text));
    }
    assert.equal(texts[0], "这个文件夹已经不在了。回来之前，会话会跳过它。");
    assert.equal(attachedRowView({ dir: "/srv/x", addedBy: SAM, addedAt: 1, problem: "missing" }, ME, en).problem, "This folder is no longer there. Sessions skip it until it's back.");
  });

  test("folderName：末段；根目录是 /", () => {
    assert.equal(folderName("/srv/data"), "data");
    assert.equal(folderName("/"), "/");
  });
});

describe("attachFailureText：每个失败码一句，互联电脑的名字写进去", () => {
  test("zh / en 都有；需要名字的带上名字", () => {
    for (const failure of ["main-folder", "duplicate", "missing", "not-directory", "unreadable", "offline", "invalid", "not-found", "no-name", "unavailable"] as const) {
      assert.ok(attachFailureText(failure, "gpubox", zh).length > 0, failure);
      assert.ok(attachFailureText(failure, "gpubox", en).length > 0, failure);
    }
    assert.ok(attachFailureText("offline", "gpubox", zh).includes("gpubox"));
    assert.ok(attachFailureText("unavailable", "gpubox", en).includes("gpubox"));
  });
});

describe("cloudWorkspaceOf：文件面板看哪个共享工作区", () => {
  const snapshot: RemoteSnapshot = { workspaces: [workspace(), workspace({ id: "ws-111111111111", dir: "/home/shared/old", attached: undefined })] };
  test("互联电脑上的会话：给它的工作区（老助手的也给，面板说一句）；镜像会话、没开会话、快照没到、找不到：null", () => {
    assert.equal(cloudWorkspaceOf(snapshot, { host: "gpubox", dir: "/home/shared/gen" })?.id, "ws-0123456789ab");
    assert.equal(cloudWorkspaceOf(snapshot, { host: "gpubox", dir: "/home/shared/old" })?.attached, undefined);
    assert.equal(cloudWorkspaceOf(snapshot, { host: "gpubox", dir: "/home/shared/old" })?.id, "ws-111111111111");
    assert.equal(cloudWorkspaceOf(snapshot, { host: "gpubox", dir: "/home/shared/gen", mirror: { owner: "Sam" } }), null);
    assert.equal(cloudWorkspaceOf(snapshot, { host: "other", dir: "/home/shared/gen" }), null);
    assert.equal(cloudWorkspaceOf(snapshot, null), null);
    assert.equal(cloudWorkspaceOf("loading", { host: "gpubox", dir: "/home/shared/gen" }), null);
    assert.equal(cloudWorkspaceOf(null, { host: "gpubox", dir: "/home/shared/gen" }), null);
  });
});

describe("cloudFolderItems：新建与附加共用的浏览菜单", () => {
  const computer = { id: "c1", name: "gpubox", ssh: "dev@gpubox", claudeConfigDir: null, me: { id: ME, name: "Alex" }, roster: null };
  const listing = {
    ok: true as const,
    path: "/home/shared",
    dirs: [
      { name: "gen", registered: true },
      { name: "data", registered: false },
    ],
    truncated: false,
  };
  const noop = { open: () => undefined, choose: () => undefined };

  test("新建：已登记的灰掉、不能进；附加：照样能进，右边注一句", () => {
    const created = cloudFolderItems({ computer, path: "/home/shared", listing }, en, { ...noop, registered: "blocked", purpose: "workspace" });
    const gen = created.find((item) => item.id === "dir:gen");
    assert.equal(gen?.disabled, true);
    assert.equal(gen?.onSelect, undefined);
    const opened: string[] = [];
    const attaching = cloudFolderItems({ computer, path: "/home/shared", listing }, en, { open: (path) => opened.push(path ?? "~"), choose: () => undefined, registered: "noted", purpose: "attach" });
    const gen2 = attaching.find((item) => item.id === "dir:gen");
    assert.notEqual(gen2?.disabled, true);
    assert.equal(gen2?.hint, en.cloud.registered);
    gen2?.onSelect?.();
    assert.deepEqual(opened, ["/home/shared/gen"]);
  });

  test("「就用这个文件夹」：能选时选的是当前这一层；不能选时灰掉、右边写为什么", () => {
    const chosen: string[] = [];
    const ok = cloudFolderItems({ computer, path: "/home/shared", listing }, en, { open: () => undefined, choose: (here) => chosen.push(here), registered: "noted", purpose: "attach", chooseBlock: () => null });
    ok.find((item) => item.id === "choose")?.onSelect?.();
    assert.deepEqual(chosen, ["/home/shared"]);
    const blocked = cloudFolderItems({ computer, path: "/home/shared", listing }, en, { ...noop, registered: "noted", purpose: "attach", chooseBlock: () => "nope" });
    const choose = blocked.find((item) => item.id === "choose");
    assert.equal(choose?.disabled, true);
    assert.equal(choose?.hint, "nope");
    assert.equal(choose?.onSelect, undefined);
  });

  test("附加时子文件夹本身选不了的，右边先注上为什么（比「已共享」优先）；照样能进", () => {
    const items = cloudFolderItems({ computer, path: "/home/shared", listing }, en, {
      ...noop,
      registered: "noted", purpose: "attach",
      chooseBlock: (here) => (here === "/home/shared/gen" ? "own folder" : here === "/home/shared/data" ? "attached" : null),
    });
    assert.equal(items.find((item) => item.id === "dir:gen")?.hint, "own folder");
    assert.equal(items.find((item) => item.id === "dir:data")?.hint, "attached");
    assert.ok(items.find((item) => item.id === "dir:data")?.onSelect !== undefined);
  });

  test("读着、读不了、根目录没有「上一级」", () => {
    assert.ok(cloudFolderItems({ computer, path: null, listing: null }, en, { ...noop, registered: "noted", purpose: "attach" }).some((item) => item.id === "loading"));
    const failed = cloudFolderItems({ computer, path: "/root", listing: { ok: false, failure: "permission", detail: "x" } }, en, { ...noop, registered: "noted", purpose: "attach" });
    assert.ok(failed.some((item) => item.id === "failed"));
    assert.ok(failed.some((item) => item.id === "up"));
    const root = cloudFolderItems({ computer, path: "/", listing: { ...listing, path: "/" } }, en, { ...noop, registered: "noted", purpose: "attach" });
    assert.ok(!root.some((item) => item.id === "up"));
  });

  test("到了家目录（选文件夹的顶）没有「上一级」；往下一层才有；顶从读回来的 home 拿，也认 view 里记着的", () => {
    const atHome = cloudFolderItems({ computer, path: null, listing: { ...listing, path: "/home/dev", home: "/home/dev" } }, en, { ...noop, registered: "blocked", purpose: "workspace" });
    assert.ok(!atHome.some((item) => item.id === "up"));
    const below = cloudFolderItems({ computer, path: "/home/dev/work", listing: { ...listing, path: "/home/dev/work", home: "/home/dev" } }, en, { ...noop, registered: "blocked", purpose: "workspace" });
    assert.ok(below.some((item) => item.id === "up"));
    const remembered = cloudFolderItems({ computer, path: "/home/dev", listing: { ...listing, path: "/home/dev" }, home: "/home/dev" }, en, { ...noop, registered: "blocked", purpose: "workspace" });
    assert.ok(!remembered.some((item) => item.id === "up"));
  });

  test("附加文件夹不以家目录为顶：在家目录也有「上一级」，能一直往上，家目录外面照样列", () => {
    const opened: (string | null)[] = [];
    const atHome = cloudFolderItems(
      { computer, path: "/home/dev", listing: { ...listing, path: "/home/dev", home: "/home/dev" }, home: "/home/dev" },
      en,
      { open: (path) => opened.push(path), choose: () => undefined, registered: "noted", purpose: "attach" },
    );
    atHome.find((item) => item.id === "up")?.onSelect?.();
    assert.deepEqual(opened, ["/home"]);
    const above = cloudFolderItems({ computer, path: "/data", listing: { ...listing, path: "/data", home: "/home/dev" } }, en, { ...noop, registered: "noted", purpose: "attach" });
    assert.ok(above.some((item) => item.id === "choose" && item.disabled !== true));
    assert.ok(above.some((item) => item.id === "up"));
    assert.ok(!above.some((item) => item.id === "new-folder"));
  });

  test("家目录外面被拒：一句人话（中英各一句）+「回到家目录」，没有「上一级」", () => {
    const opened: (string | null)[] = [];
    for (const t of [en, zh]) {
      const items = cloudFolderItems({ computer, path: "/home/shared", listing: { ok: false, failure: "outside-home", detail: "x" } }, t, {
        open: (path) => opened.push(path),
        choose: () => undefined,
        registered: "noted", purpose: "attach",
      });
      const failed = items.find((item) => item.id === "failed");
      assert.equal(failed?.label, t.cloud.dirsFailed["outside-home"]("gpubox"));
      assert.ok(!items.some((item) => item.id === "up"));
      items.find((item) => item.id === "home")?.onSelect?.();
    }
    assert.deepEqual(opened, [null, null]);
    assert.notEqual(en.cloud.dirsFailed["outside-home"]("gpubox"), zh.cloud.dirsFailed["outside-home"]("gpubox"));
  });

  test("「新建文件夹」一行只在给了 newFolder 时出现，建在当前这一层", () => {
    const here: string[] = [];
    const without = cloudFolderItems({ computer, path: "/home/shared", listing }, en, { ...noop, registered: "blocked", purpose: "workspace" });
    assert.ok(!without.some((item) => item.id === "new-folder"));
    const withRow = cloudFolderItems({ computer, path: "/home/shared", listing }, en, { ...noop, registered: "blocked", purpose: "workspace", newFolder: (dir) => here.push(dir) });
    const row = withRow.find((item) => item.id === "new-folder");
    assert.equal(row?.label, en.cloud.newFolder);
    row?.onSelect?.();
    assert.deepEqual(here, ["/home/shared"]);
  });

  test("nextHome：新助手回 home 就用它；老助手不回，以从家目录读回来的那次为准；读失败不动", () => {
    assert.equal(nextHome(null, "/home/dev/x", { ...listing, path: "/home/dev/x", home: "/home/dev" }), "/home/dev");
    assert.equal(nextHome(null, null, { ...listing, path: "/home/dev" }), "/home/dev");
    assert.equal(nextHome("/home/dev", "/home/dev/x", { ...listing, path: "/home/dev/x" }), "/home/dev");
    assert.equal(nextHome(null, "/home/dev/x", { ...listing, path: "/home/dev/x" }), null);
    assert.equal(nextHome("/home/dev", "/srv", { ok: false, failure: "outside-home", detail: "x" }), "/home/dev");
  });

  test("parentDir / childDir", () => {
    assert.equal(parentDir("/home/shared/gen"), "/home/shared");
    assert.equal(parentDir("/home"), "/");
    assert.equal(childDir("/", "srv"), "/srv");
    assert.equal(childDir("/srv", "data"), "/srv/data");
  });
});
