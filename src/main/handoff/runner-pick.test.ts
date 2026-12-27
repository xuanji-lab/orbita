import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { HandoffRunner } from "../../shared/handoff.ts";
import type { ProviderDto } from "../../shared/provider.ts";
import { matchOwnModel, pickHandoffRunner, type LinkedClaudeCode, type RunnerPickInput } from "./runner-pick.ts";

function provider(id: string, models: string[], patch: Partial<ProviderDto> = {}): ProviderDto {
  return {
    id,
    displayName: id.toUpperCase(),
    endpoint: { baseUrl: `https://${id}.example.test/v1`, api: "openai-completions" },
    auth: { scheme: "api_key", hasSecret: true, masked: "sk-…abcd" },
    models: { declared: models.map((model) => ({ id: model, thinkingLevels: ["low", "medium", "high"] })) },
    ...patch,
  };
}

const ANTHROPIC = provider("anthropic", ["claude-sonnet-4-5", "claude-opus-4-1", "claude-opus-4-5", "claude-haiku-4-5"]);
const ROUTER = provider("router", ["anthropic/claude-opus-4-5-20251101", "deepseek-chat"]);
const DEEPSEEK = provider("deepseek", ["deepseek-chat", "deepseek-reasoner"]);
const CASED = provider("cased", ["claude-opus-4-5", "Opus", "GLM-4.6-Air"]);
const SUBSCRIPTION = provider("sub", ["claude-opus-9"], { auth: { scheme: "oauth", loggedIn: true, account: null } });

function input(patch: Partial<RunnerPickInput>): RunnerPickInput {
  return {
    host: "gpubox",
    claudeCode: "usable",
    providers: [DEEPSEEK],
    parent: { providerId: "deepseek", modelId: "deepseek-chat", thinkingLevel: "medium" },
    remembered: null,
    elsewhere: [],
    ...patch,
  };
}

type Expect = { runner: "claude-code"; model?: string; reason: string } | { runner: "own"; model: string; reason: string } | { refuse: RegExp };

interface Row {
  name: string;
  runner?: HandoffRunner;
  model?: string;
  claudeCode: LinkedClaudeCode | null;
  providers: ProviderDto[] | null;
  elsewhere?: string[];
  expect: Expect;
}

const ROWS: Row[] = [
  { name: "1 点名 Claude Code、能用：就是它，带上型号", runner: "claude-code", model: "sonnet", claudeCode: "usable", providers: [ANTHROPIC], expect: { runner: "claude-code", model: "sonnet", reason: "named" } },
  { name: "1 点名 Claude Code、不知道：照样交给它（那边会说）", runner: "claude-code", claudeCode: null, providers: [DEEPSEEK], expect: { runner: "claude-code", reason: "named" } },
  { name: "1 点名 Claude Code、用不了：拒，点名别的电脑", runner: "claude-code", claudeCode: "missing", providers: [DEEPSEEK], elsewhere: ["labbox"], expect: { refuse: /asked for Claude Code.*not installed, or its login expired.*usable for the team account on "labbox"/ } },
  { name: "1 点名我的服务、有对得上的型号：它", runner: "own", model: "opus", claudeCode: "usable", providers: [ANTHROPIC], expect: { runner: "own", model: "claude-opus-4-5", reason: "named" } },
  { name: "1 点名我的服务、对不上：拒，列出那边能用的型号", runner: "own", model: "gpt-9", claudeCode: "usable", providers: [DEEPSEEK], expect: { refuse: /asked for their own model service.*matching "gpt-9".*"deepseek-chat", "deepseek-reasoner"/ } },
  { name: "1 点名我的服务、没点型号：发起会话用的那个", runner: "own", claudeCode: "usable", providers: [DEEPSEEK], expect: { runner: "own", model: "deepseek-chat", reason: "named" } },
  { name: "1 点名我的服务、一家都带不去：拒", runner: "own", claudeCode: "usable", providers: [SUBSCRIPTION], expect: { refuse: /asked for their own model service, but none of their model services can run on "gpubox"/ } },
  { name: "2 点了型号、我的服务里一字不差：我的服务", model: "deepseek-reasoner", claudeCode: "usable", providers: [DEEPSEEK], expect: { runner: "own", model: "deepseek-reasoner", reason: "model" } },
  { name: "2 点了别名 opus：先于 Claude Code，取最新的", model: "opus", claudeCode: "usable", providers: [ANTHROPIC], expect: { runner: "own", model: "claude-opus-4-5", reason: "model" } },
  { name: "2 别名不看订阅登录那家（带不去）", model: "opus", claudeCode: "usable", providers: [SUBSCRIPTION, ANTHROPIC], expect: { runner: "own", model: "claude-opus-4-5", reason: "model" } },
  { name: "2 一字不差不分大小写，先于别名：id 带大写的 Opus 被点成 opus，就是它，不取别名会挑的最新那个", model: "opus", claudeCode: "usable", providers: [CASED], expect: { runner: "own", model: "Opus", reason: "model" } },
  { name: "2 带大写的 id 被点成全小写的完整 id：一字不差", model: "glm-4.6-air", claudeCode: "missing", providers: [CASED], expect: { runner: "own", model: "GLM-4.6-Air", reason: "model" } },
  { name: "2 型号两头有空格：按去掉空格之后对", model: "  opus ", claudeCode: "usable", providers: [ANTHROPIC], expect: { runner: "own", model: "claude-opus-4-5", reason: "model" } },
  { name: "4 型号是空串：同没点，发起会话的型号先", model: "", claudeCode: "usable", providers: [DEEPSEEK], expect: { runner: "own", model: "deepseek-chat", reason: "session" } },
  { name: "4 型号全是空格：同没点", model: "   ", claudeCode: "usable", providers: [DEEPSEEK], expect: { runner: "own", model: "deepseek-chat", reason: "session" } },
  { name: "4 型号是空格、我的服务带不去：Claude Code 不带 --model", model: "   ", claudeCode: "usable", providers: [SUBSCRIPTION], expect: { runner: "claude-code", reason: "fallback" } },
  { name: "3 点了型号、我的服务里没有、Claude Code 能用：Claude Code 带 --model", model: "opus", claudeCode: "usable", providers: [DEEPSEEK], expect: { runner: "claude-code", model: "opus", reason: "model" } },
  { name: "3 型号对不上、Claude Code 用不了：拒", model: "opus", claudeCode: "missing", providers: [DEEPSEEK], elsewhere: ["labbox", "gpubox"], expect: { refuse: /matching "opus", and Claude Code can't be used.*on "labbox";/ } },
  { name: "4 没点型号：我的服务、发起会话的型号，Claude Code 能用也先它", claudeCode: "usable", providers: [DEEPSEEK], expect: { runner: "own", model: "deepseek-chat", reason: "session" } },
  { name: "4 没点型号、我的服务一家都带不去：Claude Code", claudeCode: "usable", providers: [SUBSCRIPTION], expect: { runner: "claude-code", reason: "fallback" } },
  { name: "4 这个应用不带我的服务去交接：Claude Code", claudeCode: "usable", providers: null, expect: { runner: "claude-code", reason: "fallback" } },
  { name: "5 都不行：拒，说缺什么，点名别的电脑", claudeCode: "missing", providers: [SUBSCRIPTION], elsewhere: ["labbox"], expect: { refuse: /none of the user's model services can run on "gpubox".*Claude Code can't be used.*set up one of the two\. Claude Code is usable for the team account on "labbox"/ } },
  { name: "5 都不行、别的电脑也没有：不点名", claudeCode: "missing", providers: [], expect: { refuse: /set up one of the two\.$/ } },
  { name: "没有 python3：哪种都起不来", claudeCode: "no-python3", providers: [DEEPSEEK], model: "deepseek-chat", expect: { refuse: /has no python3/ } },
];

describe("pickHandoffRunner：谁来跑一条交接", () => {
  for (const row of ROWS) {
    it(row.name, () => {
      const picked = pickHandoffRunner(
        input({
          claudeCode: row.claudeCode,
          providers: row.providers,
          ...(row.runner === undefined ? {} : { runner: row.runner }),
          ...(row.model === undefined ? {} : { model: row.model }),
          elsewhere: row.elsewhere ?? [],
        }),
      );
      if ("refuse" in row.expect) {
        assert.equal(picked.ok, false, JSON.stringify(picked));
        if (!picked.ok) assert.match(picked.error, row.expect.refuse);
        return;
      }
      assert.equal(picked.ok, true, picked.ok ? "" : picked.error);
      if (!picked.ok) return;
      assert.equal(picked.runner, row.expect.runner);
      assert.equal(picked.reason, row.expect.reason);
      if (picked.runner === "own") assert.equal(picked.agent.choice.modelId, row.expect.model);
      else assert.equal(picked.model, row.expect.runner === "claude-code" ? row.expect.model : undefined);
    });
  }

  it("记着的选择仍在第 4 步里起作用：发起会话那家带不去时用它", () => {
    const picked = pickHandoffRunner(
      input({
        providers: [SUBSCRIPTION, DEEPSEEK],
        parent: { providerId: "sub", modelId: "claude-opus-9", thinkingLevel: "high" },
        remembered: { providerId: "deepseek", modelId: "deepseek-reasoner", thinkingLevel: "low" },
      }),
    );
    assert.ok(picked.ok && picked.runner === "own");
    assert.deepEqual(picked.agent.choice, { providerId: "deepseek", modelId: "deepseek-reasoner", thinkingLevel: "low" });
  });
});

describe("matchOwnModel：型号怎么对", () => {
  const thinking = "high" as const;
  it("一字不差（不分大小写）先于别名；按菜单顺序取第一个", () => {
    assert.equal(matchOwnModel([ROUTER, DEEPSEEK], "deepseek-chat", thinking)?.choice.providerId, "router");
    assert.equal(matchOwnModel([DEEPSEEK], "DeepSeek-Chat", thinking)?.choice.modelId, "deepseek-chat");
  });
  it("别名对上 id 里含这个词的，按 id 里的版本数字取最新；一样新按菜单先后", () => {
    assert.equal(matchOwnModel([ANTHROPIC], "opus", thinking)?.choice.modelId, "claude-opus-4-5");
    assert.equal(matchOwnModel([ANTHROPIC], "Sonnet", thinking)?.choice.modelId, "claude-sonnet-4-5");
    assert.equal(matchOwnModel([ROUTER, ANTHROPIC], "opus", thinking)?.choice.modelId, "anthropic/claude-opus-4-5-20251101");
    const twins = [provider("a", ["x-haiku-3"]), provider("b", ["y-haiku-3"])];
    assert.equal(matchOwnModel(twins, "haiku", thinking)?.choice.providerId, "a");
  });
  it("不是四个别名之一、也不一字不差：对不上；别名 fable 一样认", () => {
    assert.equal(matchOwnModel([ANTHROPIC], "claude-opus", thinking), null);
    assert.equal(matchOwnModel([ANTHROPIC], "op", thinking), null);
    assert.equal(matchOwnModel([provider("p", ["fable-2", "fable-10"])], "fable", thinking)?.choice.modelId, "fable-10");
  });
  it("思考档夹进那个型号的支持集", () => {
    const narrow = provider("n", ["claude-opus-4-5"]);
    narrow.models.declared = [{ id: "claude-opus-4-5", thinkingLevels: ["low"] }];
    assert.equal(matchOwnModel([narrow], "opus", "high")?.choice.thinkingLevel, "low");
  });
});
