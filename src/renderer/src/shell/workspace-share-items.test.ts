import { deepStrictEqual, equal, ok } from "node:assert/strict";
import { describe, it } from "node:test";
import type { RemoteSnapshot, RemoteWorkspace } from "@shared/remote-sessions";
import { en } from "../messages-en.ts";
import { zh } from "../messages-zh.ts";
import type { Messages } from "../messages-en.ts";
import { workspaceShareItems } from "./workspace-share-items.ts";

function cloudWs(over: Partial<RemoteWorkspace>): RemoteWorkspace {
  return {
    id: "ws-000000000001",
    host: "gpubox",
    dir: "/srv/a",
    name: "generative-models",
    sessions: [],
    connection: { status: "ok" },
    me: { id: "aa".repeat(16), name: "Alex" },
    ...over,
  } as RemoteWorkspace;
}

const SNAPSHOT: RemoteSnapshot = {
  workspaces: [
    cloudWs({ id: "ws-000000000001", host: "gpubox", name: "generative-models" }),
    cloudWs({ id: "ws-000000000002", host: "studio", name: "thesis", connection: { status: "offline" } as RemoteWorkspace["connection"] }),
    cloudWs({ id: "ws-000000000003", host: "gpubox", name: "paper-figures" }),
    cloudWs({ id: "ws-000000000004", host: "studio", name: "unnamed-here", me: null }),
  ],
};
const COMPUTERS = [
  { id: "c-gpu", name: "gpubox" },
  { id: "c-studio", name: "studio" },
];

const calls: string[] = [];
const actions = {
  share: (computer: { id: string }, cloudWorkspaceId: string) => {
    calls.push(`share ${computer.id} ${cloudWorkspaceId}`);
  },
  openSettings: () => {
    calls.push("settings");
  },
};

const menu = (over: { targets?: readonly RemoteWorkspace[]; busy?: boolean; note?: string | null } = {}, t: Messages = zh) =>
  workspaceShareItems({ targets: over.targets ?? SNAPSHOT.workspaces, computers: COMPUTERS, busy: over.busy ?? false, note: over.note ?? null }, t, actions);

describe("工作区的共享菜单：一句话，再选工作区", () => {
  it("标题、恰好一行事实，然后「选一个工作区」与按互联电脑分组的目标", () => {
    const items = menu();
    deepStrictEqual(
      items.map((item) => item.id),
      ["title", "fact", "rule", "pick", "h:gpubox", "w:ws-000000000001", "w:ws-000000000003", "h:studio", "w:ws-000000000002", "w:ws-000000000004"],
    );
    equal(items.filter((item) => item.fact === true).length, 1);
    equal(items[0]?.label, zh.share.title);
    equal(items[1]?.label, "这个工作区里的对话，现在的和以后的，连同它们的产物，都传一份只读副本：工作区里别的文件不过去，队友也不能在那边接着做。");
    equal(items[3]?.label, "选一个工作区");
    equal(menu({}, en)[1]?.label, "A read-only copy of every conversation in this workspace, now and later, goes over with its outputs: other files in the workspace stay here, and teammates can't carry on with them there.");
  });

  it("「先起名」「连不上」照旧：连不上的灰着，没起名的去设置", () => {
    calls.length = 0;
    const items = menu();
    const offline = items.find((item) => item.id === "w:ws-000000000002");
    equal(offline?.hint, zh.share.offline);
    equal(offline?.disabled, true);
    const unnamed = items.find((item) => item.id === "w:ws-000000000004");
    equal(unnamed?.hint, zh.share.needsName);
    equal(unnamed?.keepOpen, false);
    unnamed?.onSelect?.();
    const ready = items.find((item) => item.id === "w:ws-000000000003");
    equal(ready?.hint, undefined);
    equal(ready?.disabled, false);
    ready?.onSelect?.();
    deepStrictEqual(calls, ["settings", "share c-gpu ws-000000000003"]);
  });

  it("正在共享：目标都灰着；失败的那一句在最后", () => {
    const items = menu({ busy: true, note: zh.share.failed.offline("gpubox") });
    ok(items.filter((item) => item.id.startsWith("w:")).every((item) => item.disabled === true));
    equal(items.at(-1)?.label, zh.share.failed.offline("gpubox"));
    equal(items.at(-1)?.fact, true);
  });

  it("那台电脑设置里还没取到：那一项点不了", () => {
    const items = workspaceShareItems({ targets: SNAPSHOT.workspaces, computers: [], busy: false, note: null }, zh, actions);
    equal(items.find((item) => item.id === "w:ws-000000000001")?.disabled, true);
  });

  it("还没有共享工作区：那一句代替「选一个工作区」", () => {
    const items = menu({ targets: [] });
    deepStrictEqual(items.map((item) => item.id), ["title", "fact", "rule", "none"]);
    equal(items[3]?.label, zh.share.noTargets);
  });

  it("本机 remote.json 读不出来：同一处换成那一句（中英），读得出来时还是原来那句", () => {
    for (const t of [zh, en]) {
      const items = workspaceShareItems({ targets: [], computers: COMPUTERS, busy: false, note: null, configUnreadable: true }, t, actions);
      equal(items.find((item) => item.id === "none")?.label, t.remote.configUnreadable);
      equal(items.find((item) => item.id === "none")?.fact, true);
    }
    equal(workspaceShareItems({ targets: [], computers: COMPUTERS, busy: false, note: null, configUnreadable: false }, en, actions).find((item) => item.id === "none")?.label, en.share.noTargets);
  });
});
