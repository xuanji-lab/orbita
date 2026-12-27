import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { LinkedPlace } from "../shared/remote-agent.ts";
import { linkedPlaceBlock } from "./linked-place-prompt.ts";

const place: LinkedPlace = {
  computer: "gpubox",
  os: "linux",
  account: "dev",
  home: "/home/dev",
  agents: [
    { id: "claude-code", present: true, path: "/home/dev/.local/bin/claude", loggedIn: true },
    { id: "codex", present: true, path: "/home/dev/.local/bin/codex" },
    { id: "kimi", present: true },
    { id: "antigravity", present: false },
  ],
};

const lines = (text: string): string[] => text.split("\n");

describe("linkedPlaceBlock：互联电脑上那一轮的开头", () => {
  test("电脑、系统、账号、工作文件夹与附加文件夹；不问目录、不要权限", () => {
    const block = linkedPlaceBlock({ place, cwd: "/home/shared/proj", attached: ["/data/sets", "/data/more"] });
    assert.equal(lines(block)[0], "<linked-computer>");
    assert.equal(lines(block)[1], 'You run on the linked computer (互联电脑) "gpubox" (Linux), as the team account "dev", home /home/dev, through Orbita.');
    assert.ok(block.includes("Working folder: /home/shared/proj, this shared workspace's folder, plus its attached folders /data/sets, /data/more."));
    assert.ok(block.includes("never ask the user which directory to use"));
    assert.ok(block.includes("never ask the user to grant permissions"));
  });

  test("四种智能体各一行：路径、Claude Code 登没登录、没装、装了不知道在哪", () => {
    const block = lines(linkedPlaceBlock({ place, cwd: "/w", attached: [] }));
    assert.ok(block.includes("- Claude Code: /home/dev/.local/bin/claude, logged in"));
    assert.ok(block.includes("- Codex: /home/dev/.local/bin/codex"));
    assert.ok(block.includes("- Kimi: installed, path unknown"));
    assert.ok(block.includes("- Antigravity: not installed"));
    const out = lines(linkedPlaceBlock({ place: { ...place, agents: [{ id: "claude-code", present: true, loggedIn: false }] }, cwd: "/w", attached: [] }));
    assert.ok(out.includes("- Claude Code: installed, path unknown, not logged in"));
    assert.ok(out.includes("- Codex: unknown"), "a fact the app does not have is unknown, never invented");
  });

  test("应用什么都没说（老助手）：照样讲文件夹与规矩，电脑与智能体都是 unknown", () => {
    const block = linkedPlaceBlock({ place: null, cwd: "/w", attached: [] });
    assert.ok(block.includes("You run on a linked computer (互联电脑), as its team account, through Orbita."));
    for (const name of ["Claude Code", "Codex", "Kimi", "Antigravity"]) assert.ok(lines(block).includes(`- ${name}: unknown`), name);
    assert.ok(block.includes("Working folder: /w, this shared workspace's folder."));
  });

  test("不装第二份、缺的去哪里装、不能开子会话与交接", () => {
    const block = linkedPlaceBlock({ place, cwd: "/w", attached: [] });
    assert.ok(block.includes("Do not install another copy of anything listed above; when asked to use one, run it at the listed path."));
    assert.ok(block.includes("Settings › Interconnect (设置 › 互联), this computer's card"));
    assert.ok(block.includes("Install it yourself only if the user explicitly asks you to."));
    assert.ok(block.includes("you cannot start sub-sessions or hand-offs; your tools are read, bash, edit, write, grep, find, ls, update_plan, update_goal."));
  });

  test("典型的一台不超过 1200 字符", () => {
    const block = linkedPlaceBlock({ place, cwd: "/home/shared/generative-models", attached: ["/data/imagenet"] });
    assert.ok(block.length <= 1200, String(block.length));
  });
});
