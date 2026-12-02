/**
 * 璇玑自写的基底系统提示与它读的资源（项目说明、技能、settings.json）。
 * 在一个空的 pi 配置目录下跑（PI_CODING_AGENT_DIR 指向临时目录），不读用户真实的 ~/.pi。
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBasePrompt, loadoutOrder, loadPiResources, loadProjectContextFiles, readPiSettings } from "./kernel-prompt.ts";
import { ENABLED_BUILTIN_TOOLS } from "./permission.ts";
import { RequestBroker } from "./request-broker.ts";
import { createTurnTools, turnToolFlags, type TurnInput } from "./turn-tools.ts";

let root = "";
const previousAgentDir = process.env["PI_CODING_AGENT_DIR"];
before(async () => {
  root = await mkdtemp(join(tmpdir(), "orbita-kernel-prompt-"));
  await mkdir(join(root, "agent"), { recursive: true });
  process.env["PI_CODING_AGENT_DIR"] = join(root, "agent");
});
after(async () => {
  if (previousAgentDir === undefined) delete process.env["PI_CODING_AGENT_DIR"];
  else process.env["PI_CODING_AGENT_DIR"] = previousAgentDir;
  await rm(root, { recursive: true, force: true });
});

function command(cwd: string, skillsDir: string): TurnInput {
  return {
    type: "submit",
    sessionId: "s1",
    text: "hi",
    cwd,
    workspaceId: null,
    provider: { id: "p", api: "openai-completions", baseUrl: "http://127.0.0.1:1", apiKey: "k" } as Extract<TurnInput, { type: "submit" }>["provider"],
    modelId: "m",
    thinkingLevel: "off",
    piSessionDir: join(cwd, ".pi"),
    attachmentsDir: join(cwd, ".att"),
    protectedPaths: [],
    skillsDirs: [skillsDir],
    mcpServers: {},
    sessionMemory: true,
    automationTools: true,
  };
}

describe("kernel-prompt：基底与旧内核（pi-coding-agent 0.84.3）的 buildSystemPrompt 同字", () => {
  it("身份句、Available tools、Guidelines（含删三个搜索工具配套的两行）、项目说明、技能索引、cwd 与旧内核同字", async () => {
    const cwd = join(root, "ws");
    const skillsDir = join(root, "skills");
    await mkdir(join(skillsDir, "demo"), { recursive: true });
    await writeFile(join(skillsDir, "demo", "SKILL.md"), "---\nname: demo\ndescription: >-\n  演示技能，\n  测提示词用\n---\n正文\n");
    await mkdir(join(skillsDir, "hidden"), { recursive: true });
    await writeFile(join(skillsDir, "hidden", "SKILL.md"), "---\nname: hidden\ndescription: 只能点名\ndisable-model-invocation: true\n---\n");
    await mkdir(join(skillsDir, "nodesc"), { recursive: true });
    await writeFile(join(skillsDir, "nodesc", "SKILL.md"), "---\nname: nodesc\n---\n");
    await mkdir(cwd, { recursive: true });
    await writeFile(join(root, "AGENTS.md"), "外层说明\n");
    await writeFile(join(cwd, "AGENTS.md"), "\ufeff# 项目说明\n先跑测试再提交。\n");
    const turn = command(cwd, skillsDir);
    const custom = createTurnTools({
      command: turn,
      flags: turnToolFlags(turn),
      broker: new RequestBroker(() => undefined),
      mcpTools: [],
      planOptions: { planFirst: false, branch: () => [], state: { stopping: false } },
      branch: () => [],
      attachedImages: () => [],
      memoryTurn: () => 1,
      replyLang: () => undefined,
    });
    const resources = await loadPiResources({ cwd, skillsDirs: [skillsDir], resolveShellPath: () => undefined });
    const order = loadoutOrder([], [...ENABLED_BUILTIN_TOOLS, ...custom.map((definition) => definition.name)]);
    const prompt = resources.basePrompt(order, custom);

    assert.ok(prompt.startsWith("You are an expert coding assistant operating inside pi, a coding agent harness."));
    assert.match(prompt, /\n\nAvailable tools:\n- bash: Execute bash commands \(ls, grep, find, etc\.\)\n- edit: Make precise file edits/);
    assert.match(prompt, /^- read: Read file contents$/m);
    assert.match(prompt, /^- write: Create or overwrite files$/m);
    assert.match(prompt, /^- update_plan: /m, "璇玑自己工具的简介照旧");
    assert.doesNotMatch(prompt, /^- (grep|find|ls): /m);
    assert.match(prompt, /\n\nIn addition to the tools above, you may have access to other custom tools depending on the project\.\n\nGuidelines:\n- Use bash for file operations like ls, rg, find\n- You can inspect PI_\* environment variables/);
    assert.match(prompt, /^- Search with rg \(file contents\) and fd \(file names\)\. Do not run `grep -r` or `find` over a whole directory/m);
    assert.match(prompt, /^- Use read to examine files instead of cat or sed\.$/m);
    assert.match(prompt, /^- Be concise in your responses$/m, "adaptSystemPrompt 之前是 pi 的原句");
    assert.doesNotMatch(prompt, /Pi documentation/);
    // 项目说明：pi 的头，外层在前、BOM 去掉
    assert.match(prompt, /\n\n<project_context>\n\nProject-specific instructions and guidelines:\n\n<project_instructions path="/);
    assert.ok(prompt.indexOf("外层说明") < prompt.indexOf("先跑测试再提交"));
    assert.match(prompt, /<project_instructions path="[^"]+AGENTS\.md">\n# 项目说明/);
    // 技能：pi 的三句头；多行 YAML 描述读得出；disable-model-invocation 不进索引；没有描述的不算技能
    assert.match(prompt, /<\/project_context>\n\n\nThe following skills provide specialized instructions for specific tasks\.\nUse the read tool to load a skill's file/);
    assert.match(prompt, /<description>演示技能， 测提示词用<\/description>/);
    assert.doesNotMatch(prompt, /<name>hidden<\/name>|<name>nodesc<\/name>/);
    assert.ok(prompt.endsWith(`</available_skills>\nCurrent working directory: ${cwd.replace(/\\/g, "/")}`));
    assert.deepEqual(resources.skills.map((skill) => skill.name), ["demo", "hidden"]);
  });

  it("没有 read 时不出技能索引；没有 bash 时不出 bash 那几条；一个工具都没有是 (none)", () => {
    const base = { cwd: "/w", definitions: [], contextFiles: [], skills: [{ name: "s", description: "d", filePath: "/s/SKILL.md", hidden: false }] };
    const bashOnly = buildBasePrompt({ ...base, selectedTools: ["bash"] });
    assert.doesNotMatch(bashOnly, /available_skills/);
    assert.match(bashOnly, /- Use bash for file operations like ls, rg, find/);
    const readOnly = buildBasePrompt({ ...base, selectedTools: ["read"] });
    assert.doesNotMatch(readOnly, /rg \(file contents\)|PI_\*|file operations/);
    assert.match(readOnly, /<available_skills>/);
    const none = buildBasePrompt({ ...base, selectedTools: [] });
    assert.match(none, /Available tools:\n\(none\)\n/);
    assert.ok(none.endsWith("\nCurrent working directory: /w"));
  });

  it("嵌在主仓里的 worktree 不重复读主仓的 AGENTS.md；兄弟 worktree 照常向上找", async () => {
    const main = join(root, "repo");
    const wt = join(main, ".worktrees", "x");
    await mkdir(join(main, ".git", "worktrees", "x"), { recursive: true });
    await writeFile(join(main, ".git", "worktrees", "x", "commondir"), "../..\n");
    await mkdir(wt, { recursive: true });
    await writeFile(join(wt, ".git"), `gitdir: ${join(main, ".git", "worktrees", "x")}\n`);
    await writeFile(join(main, "AGENTS.md"), "主仓说明\n");
    await writeFile(join(wt, "AGENTS.md"), "worktree 说明\n");
    const files = loadProjectContextFiles(wt).map((file) => file.content);
    assert.ok(files.includes("worktree 说明\n"));
    assert.ok(!files.includes("主仓说明\n"), "主仓那份被 worktree 自己那份遮住");
    const plain = loadProjectContextFiles(join(main, "sub-not-worktree"));
    assert.ok(plain.some((file) => file.content === "主仓说明\n"));
  });

  it("settings.json 只读用到的几项，坏文件按缺省", async () => {
    const dir = join(root, "settings-agent");
    await mkdir(dir, { recursive: true });
    assert.equal(readPiSettings(dir).autoResizeImages, true, "没有文件：缺省");
    await writeFile(join(dir, "settings.json"), "{ 坏");
    assert.equal(readPiSettings(dir).retry.maxRetryDelayMs, 60_000);
    await writeFile(join(dir, "settings.json"), JSON.stringify({ images: { autoResize: false }, shellCommandPrefix: "set -e", httpIdleTimeoutMs: "disabled", retry: { provider: { maxRetries: 2 } }, enableInstallTelemetry: false }));
    const settings = readPiSettings(dir);
    assert.equal(settings.autoResizeImages, false);
    assert.equal(settings.shellCommandPrefix, "set -e");
    assert.equal(settings.httpIdleTimeoutMs, 0);
    assert.equal(settings.retry.maxRetries, 2);
    assert.equal(settings.enableInstallTelemetry, false);
  });

  it("loadoutOrder：已在的保持原位，新出现的接在后面，消失的去掉", () => {
    assert.deepEqual(loadoutOrder(["b", "x", "a"], ["a", "b", "c"]), ["b", "a", "c"]);
    assert.deepEqual(loadoutOrder([], ["a", "b"]), ["a", "b"]);
  });
});
