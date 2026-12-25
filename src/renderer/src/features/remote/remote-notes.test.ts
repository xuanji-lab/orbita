import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import type { RemoteNote, RemoteWorkspaceNotes } from "@shared/remote-notes";
import type { RemoteSessionSummary, RemoteWorkspace } from "@shared/remote-sessions";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { noteAboutOf, noteSections, notePersonName, noteTaskDraft, openNotesAbout, unseenForMe } from "./remote-notes.ts";

const ME = "a".repeat(32);
const SAM = "b".repeat(32);
const JORDAN = "c".repeat(32);
const person = (id: string, name: string | null = id === ME ? "我" : id === SAM ? "Sam Lee" : "Jordan") => ({ id, name });
let seq = 0;
const note = (over: Partial<RemoteNote> & Pick<RemoteNote, "from" | "to">): RemoteNote => ({
  id: (seq++).toString(16).padStart(16, "0"),
  text: "text",
  at: 1000 - seq,
  about: null,
  state: "open",
  doneBy: null,
  doneAt: null,
  seen: false,
  ...over,
});
const notes = (items: RemoteNote[]): RemoteWorkspaceNotes => ({ items, truncated: false, people: [] });

describe("unseenForMe（侧栏留言数）", () => {
  it("只算写给我或所有人、不是我写的、open、没看过的", () => {
    const items = [
      note({ from: person(SAM), to: person(ME) }), // 算
      note({ from: person(JORDAN), to: "everyone" }), // 算
      note({ from: person(ME), to: "everyone" }), // 我写的给所有人：不算
      note({ from: person(ME), to: person(SAM) }), // 我写给别人：不算
      note({ from: person(SAM), to: person(JORDAN) }), // 别人之间：不算
      note({ from: person(SAM), to: person(ME), seen: true }), // 看过了：不算
      note({ from: person(SAM), to: person(ME), state: "done", doneBy: person(ME), doneAt: 5 }), // 完成了：不算
      note({ from: person(SAM, null), to: "everyone" }), // 被移除的人写的：算
    ];
    strictEqual(unseenForMe(notes(items), ME), 3);
  });
  it("一条都没有是 0", () => {
    strictEqual(unseenForMe(notes([]), ME), 0);
  });
  it("写给我的意见（带锚的留言）同样算；我写给别人的意见不算", () => {
    const anchor = { turn: 37, role: "assistant" as const, text: "走势一致", before: "", after: "" };
    const items = [
      note({ from: person(SAM), to: person(ME), about: "s1", anchor }),
      note({ from: person(ME), to: person(SAM), about: "s2", anchor }),
    ];
    strictEqual(unseenForMe(notes(items), ME), 1);
  });
  it("回复：提醒会话主人与之前在这一串里写过的人；旁人、已完成的串不算", () => {
    const anchor = { turn: 3, role: "assistant" as const, text: "1% 分位", before: "", after: "" };
    const root = note({ from: person(ME), to: person(SAM), about: "s1", anchor, at: 10 });
    const reply = note({ from: person(JORDAN), to: person(SAM), about: "s1", anchor, at: 20, thread: root.id });
    strictEqual(unseenForMe(notes([root, reply]), ME), 1, "我开的串，jordan 回了：算我一条");
    strictEqual(unseenForMe(notes([root, reply]), SAM), 2, "Sam 是会话主人：新开的那条与 jordan 的回复都算");
    strictEqual(unseenForMe(notes([note({ ...root, from: person(SAM), to: person(SAM) }), reply]), ME), 0, "我没在这串里写过");
    const done = { state: "done" as const, doneBy: person(SAM), doneAt: 30 };
    strictEqual(unseenForMe(notes([{ ...root, ...done }, { ...reply, ...done }]), ME), 0);
  });
  it("镜像上的评论另算一串：同 id 的会话不混", () => {
    const anchor = { turn: 1, role: "assistant" as const, text: "表", before: "", after: "" };
    const items = [
      note({ from: person(SAM), to: person(ME), about: "s1", anchor, link: "lk-0123456789abcdef" }),
      note({ from: person(SAM), to: person(ME), about: "s1", anchor }),
    ];
    strictEqual(unseenForMe(notes(items), ME), 2);
  });
});

describe("noteSections", () => {
  const toMe = note({ from: person(SAM), to: person(ME), about: "s1" });
  const toAll = note({ from: person(JORDAN), to: "everyone" });
  const fromMe = note({ from: person(ME), to: person(SAM), about: "s1" });
  const others = note({ from: person(SAM), to: person(JORDAN) });
  const done = note({ from: person(SAM), to: person(ME), state: "done", doneBy: person(ME), doneAt: 5 });
  it("顺序固定：给我的、给所有人的、我写的、别人之间的、已完成的；空节不出", () => {
    const sections = noteSections([done, others, fromMe, toAll, toMe], ME, null);
    deepStrictEqual(
      sections.map((s) => [s.key, s.notes.map((n) => n.id)]),
      [
        ["to-me", [toMe.id]],
        ["to-everyone", [toAll.id]],
        ["from-me", [fromMe.id]],
        ["others", [others.id]],
        ["done", [done.id]],
      ],
    );
    deepStrictEqual(
      noteSections([toAll], ME, null).map((s) => s.key),
      ["to-everyone"],
    );
  });
  it("about 过滤只留关于那条会话的", () => {
    deepStrictEqual(
      noteSections([done, others, fromMe, toAll, toMe], ME, "s1").map((s) => [s.key, s.notes.length]),
      [
        ["to-me", 1],
        ["from-me", 1],
      ],
    );
    deepStrictEqual(noteSections([toMe], ME, "other"), []);
  });
  it("openNotesAbout 只数 open 的", () => {
    const doneAbout = note({ from: person(SAM), to: person(ME), about: "s1", state: "done", doneBy: person(ME), doneAt: 5 });
    strictEqual(openNotesAbout(notes([toMe, fromMe, doneAbout, toAll]), "s1"), 2);
  });
});

describe("notePersonName / noteTaskDraft", () => {
  it("我、起了名的人、不在名册里的人（同「未署名」，绝不显示 id）", () => {
    strictEqual(notePersonName(person(ME), ME, en), en.remote.me);
    strictEqual(notePersonName(person(SAM), ME, zh), "Sam Lee");
    strictEqual(notePersonName({ id: SAM, name: null }, ME, en), en.remote.unsigned);
    strictEqual(notePersonName({ id: SAM, name: null }, ME, zh), zh.remote.unsigned);
  });
  it("开任务的预填：有关于的会话时带上标题，否则就是原文", () => {
    const n = note({ from: person(SAM), to: person(ME), text: "看一下第三张图\n颜色不对" });
    strictEqual(noteTaskDraft(n, null, en), n.text);
    const withTitle = noteTaskDraft(n, "训练曲线", zh);
    strictEqual(withTitle.includes(n.text), true);
    strictEqual(withTitle.includes("训练曲线"), true);
  });
});

describe("noteAboutOf（留言关于的会话在哪：主人那边自己共享上去的会话不在快照里）", () => {
  const cloud: RemoteSessionSummary = { host: "gpubox", dir: "/srv/gen", id: "cloud-1", title: "云上的", author: { id: ME, name: "我" }, state: "idle", lastActiveAt: 1 };
  const local = [
    { id: "local-1", title: "本机共享上去的" },
    { id: "local-archived", title: "归档了的本机会话" },
  ];
  it("快照里有 = cloud（含我自己的云端会话）；快照里没有、本机有（含归档的）= local；都没有 = null", () => {
    deepStrictEqual(noteAboutOf("cloud-1", [cloud], local), { kind: "cloud", session: cloud });
    deepStrictEqual(noteAboutOf("local-1", [cloud], local), { kind: "local", session: local[0] });
    deepStrictEqual(noteAboutOf("local-archived", [cloud], local), { kind: "local", session: local[1] });
    strictEqual(noteAboutOf("gone", [cloud], local), null);
  });
  it("同一个 id 两边都有时按快照（互联电脑上的那份）", () => {
    deepStrictEqual(noteAboutOf("cloud-1", [cloud], [{ id: "cloud-1", title: "x" }])?.kind, "cloud");
  });
});
