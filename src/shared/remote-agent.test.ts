import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import {
  agentLogVersion,
  engineOf,
  installPercent,
  isAgentLogHeader,
  isLoopbackUrl,
  isRemoteAgentChoice,
  isRunnerBuild,
  isRunnerInstallUpdate,
  isRunnerPrepareArgs,
  LINKED_AGENT_TOOLS,
  parseRemoteAgentInfo,
  parseRunnerFileName,
  parseRunnerTurnInput,
  parseLinkedPlace,
  ownModelRunsLinked,
  pickerProviderOf,
  remotePickerPlan,
  runnableProviderIds,
  runnerFileName,
  runnersToRemove,
  runnerTargetOfUname,
  runnerCoversOs,
  AGENT_LOG_HEADER,
  type PickerProvider,
} from "./remote-agent.ts";
import type { ProviderDto } from "./provider.ts";
import { currentCloudRef, currentHostName, isRemoteSendArgs } from "./remote-sessions.ts";

const SHA = "a".repeat(64);
const SID = "11111111-2222-4333-8444-555555555555";

describe("runnerTargetOfUname：只认 Linux / macOS 的 x64 与 arm64", () => {
  it("Linux 两种处理器、macOS 两种", () => {
    deepStrictEqual(runnerTargetOfUname("Linux", "x86_64"), { os: "linux", arch: "x64" });
    deepStrictEqual(runnerTargetOfUname("Linux\n", "aarch64\n"), { os: "linux", arch: "arm64" });
    deepStrictEqual(runnerTargetOfUname("Darwin", "arm64"), { os: "darwin", arch: "arm64" });
    deepStrictEqual(runnerTargetOfUname("Darwin", "x86_64"), { os: "darwin", arch: "x64" });
  });
  it("Windows、32 位、别的系统不支持", () => {
    strictEqual(runnerTargetOfUname("MINGW64_NT-10.0", "x86_64"), null);
    strictEqual(runnerTargetOfUname("Linux", "armv7l"), null);
    strictEqual(runnerTargetOfUname("FreeBSD", "amd64"), null);
  });
});

describe("执行器的文件名", () => {
  it("版本、平台、内容哈希前 16 位都在名字里，能读回来", () => {
    const name = runnerFileName({ version: 3, target: { os: "linux", arch: "arm64" }, sha256: "0123456789abcdef" + "f".repeat(48) });
    strictEqual(name, "orbita-runner-v3-linux-arm64-0123456789abcdef");
    deepStrictEqual(parseRunnerFileName(name), { version: 3, target: { os: "linux", arch: "arm64" }, shaPrefix: "0123456789abcdef" });
  });
  it("别的名字不认（含 .part、路径、大写哈希）", () => {
    for (const bad of ["orbita-runner-v1-linux-x64-0123", "orbita-runner-v1-linux-x64-0123456789abcdef.part", "../orbita-runner-v1-linux-x64-0123456789abcdef", "orbita-runner-v1-win32-x64-0123456789abcdef", "orbita-runner-v1-linux-x64-0123456789ABCDEF", "orbita-runner-v0-linux-x64-0123456789abcdef"]) {
      strictEqual(parseRunnerFileName(bad), null, bad);
    }
  });
  it("构建清单的形状", () => {
    ok(isRunnerBuild({ version: 1, target: { os: "linux", arch: "x64" }, sha256: SHA, bytes: 10, gzSha256: SHA, gzBytes: 5 }));
    ok(!isRunnerBuild({ version: 1, target: { os: "win32", arch: "x64" }, sha256: SHA, bytes: 10, gzSha256: SHA, gzBytes: 5 }));
    ok(!isRunnerBuild({ version: 1, target: { os: "linux", arch: "x64" }, sha256: "zz", bytes: 10, gzSha256: SHA, gzBytes: 5 }));
    ok(!isRunnerBuild({ version: 1, target: { os: "linux", arch: "x64" }, sha256: SHA, bytes: 0, gzSha256: SHA, gzBytes: 5 }));
  });
});

describe("runnersToRemove：装好我这份之后删哪些", () => {
  const v = (version: number, sha: string): string => runnerFileName({ version, target: { os: "linux", arch: "x64" }, sha256: sha.repeat(64).slice(0, 64) });
  const mine = v(2, "b");
  it("没有回合在用、版本不高于我的别的份都删", () => {
    deepStrictEqual(runnersToRemove([v(1, "a"), v(2, "c"), mine], mine, new Set()), [v(1, "a"), v(2, "c")]);
  });
  it("还有回合在用的那份留着：那一轮在旧份上跑完", () => {
    deepStrictEqual(runnersToRemove([v(1, "a"), mine], mine, new Set([v(1, "a")])), []);
  });
  it("更新的应用传上来的更高版本留着，认不出的名字不碰", () => {
    deepStrictEqual(runnersToRemove([v(3, "d"), "notes.txt", mine], mine, new Set()), []);
  });
  it("我自己的名字认不出就什么都不删", () => {
    deepStrictEqual(runnersToRemove([v(1, "a")], "garbage", new Set()), []);
  });
});

describe("摘要里的 agent", () => {
  it("名字与型号读回来；形状不对整个当没有", () => {
    deepStrictEqual(parseRemoteAgentInfo({ provider: { id: "acme-gw", name: " Acme Gateway ", kind: "openrouter" }, modelId: "acme/large-1" }), {
      provider: { id: "acme-gw", name: "Acme Gateway", kind: "openrouter" },
      modelId: "acme/large-1",
    });
    strictEqual(parseRemoteAgentInfo({ provider: { id: "acme", name: "" }, modelId: "m" }), null);
    strictEqual(parseRemoteAgentInfo({ provider: { id: "-x", name: "X" }, modelId: "m" }), null);
    strictEqual(parseRemoteAgentInfo({ provider: { id: "x", name: "X" }, modelId: "has space" }), null);
    strictEqual(parseRemoteAgentInfo("nope"), null);
  });
  it("新助手记的上一轮思考档读回来；老助手没有、或认不得的档都当没有，摘要照旧", () => {
    deepStrictEqual(parseRemoteAgentInfo({ provider: { id: "acme", name: "Acme" }, modelId: "m", thinkingLevel: "max" }), {
      provider: { id: "acme", name: "Acme" },
      modelId: "m",
      thinkingLevel: "max",
    });
    deepStrictEqual(parseRemoteAgentInfo({ provider: { id: "acme", name: "Acme" }, modelId: "m" }), { provider: { id: "acme", name: "Acme" }, modelId: "m" });
    deepStrictEqual(parseRemoteAgentInfo({ provider: { id: "acme", name: "Acme" }, modelId: "m", thinkingLevel: "loud" }), { provider: { id: "acme", name: "Acme" }, modelId: "m" });
  });
  it("引擎：缺 agent 就是 Claude Code", () => {
    strictEqual(engineOf({}), "claude-code");
    strictEqual(engineOf(null), "claude-code");
    strictEqual(engineOf({ agent: { provider: { id: "x", name: "X" }, modelId: "m" } }), "orbita");
  });
});

describe("发话的入参：agent 与 Claude Code 的 model / effort 互斥", () => {
  const base = { host: "lab", dir: "/srv/w", sessionId: SID, isNew: true, text: "hi" };
  const agent = { providerId: "acme", modelId: "acme-large", thinkingLevel: "medium" };
  it("带我的模型", () => {
    ok(isRemoteSendArgs({ ...base, agent }));
    ok(isRemoteAgentChoice(agent));
  });
  it("和 model / effort 一起带不收；形状不对不收", () => {
    ok(!isRemoteSendArgs({ ...base, agent, model: "opus" }));
    ok(!isRemoteSendArgs({ ...base, agent, effort: "high" }));
    ok(!isRemoteSendArgs({ ...base, agent: { ...agent, thinkingLevel: "loud" } }));
    ok(!isRemoteSendArgs({ ...base, agent: { ...agent, providerId: "" } }));
  });
  it("不带 agent 时 Claude Code 照旧", () => {
    ok(isRemoteSendArgs({ ...base, model: "opus", effort: "high" }));
  });
});

describe("remotePickerPlan：链接会话的模型菜单列什么", () => {
  const p = (id: string, scheme: PickerProvider["scheme"], baseUrl = "https://api.example.test/v1", extra: Partial<PickerProvider> = {}): PickerProvider => ({
    id,
    scheme,
    baseUrl,
    enabled: true,
    usable: true,
    ...extra,
  });
  const providers = [p("keyed", "api_key"), p("from-env", "env"), p("sub", "oauth"), p("local", "none", "http://127.0.0.1:11434/v1"), p("off", "api_key", undefined, { enabled: false }), p("nokey", "api_key", undefined, { usable: false })];
  it("新开的：Claude Code 能用就有那一项；钥匙型的服务都列；订阅与指着本机的不列并说是哪种", () => {
    deepStrictEqual(remotePickerPlan({ providers, claudeCodeUsable: true, engine: null }), {
      claudeCode: true,
      providerIds: ["keyed", "from-env"],
      withheld: "both",
      lockedTo: null,
    });
  });
  it("只有订阅被拿掉时说订阅；什么都没拿掉不说", () => {
    strictEqual(remotePickerPlan({ providers: [p("a", "api_key"), p("s", "oauth")], claudeCodeUsable: false, engine: null }).withheld, "subscription");
    strictEqual(remotePickerPlan({ providers: [p("a", "api_key")], claudeCodeUsable: false, engine: null }).withheld, null);
    strictEqual(remotePickerPlan({ providers: [p("l", "none", "http://localhost:8080")], claudeCodeUsable: false, engine: null }).withheld, "local");
  });
  it("Claude Code 开的会话只给 Claude Code；只有我的模型本来能选时才说一句", () => {
    deepStrictEqual(remotePickerPlan({ providers, claudeCodeUsable: true, engine: "claude-code" }), { claudeCode: true, providerIds: [], withheld: null, lockedTo: "claude-code" });
    strictEqual(remotePickerPlan({ providers: [p("s", "oauth")], claudeCodeUsable: true, engine: "claude-code" }).lockedTo, null);
  });
  it("我的模型开的会话只给我的模型；Claude Code 本来能用才说一句", () => {
    deepStrictEqual(remotePickerPlan({ providers, claudeCodeUsable: true, engine: "orbita" }), { claudeCode: false, providerIds: ["keyed", "from-env"], withheld: "both", lockedTo: "orbita" });
    strictEqual(remotePickerPlan({ providers, claudeCodeUsable: false, engine: "orbita" }).lockedTo, null);
  });
  it("确知没有执行器：我的服务一家都不列，说是没有执行器；本来就一家都列不了时不说", () => {
    deepStrictEqual(remotePickerPlan({ providers, claudeCodeUsable: true, engine: null, runner: false }), {
      claudeCode: true,
      providerIds: [],
      withheld: "no-runner",
      lockedTo: null,
    });
    strictEqual(remotePickerPlan({ providers: [p("s", "oauth")], claudeCodeUsable: true, engine: null, runner: false }).withheld, "subscription");
    deepStrictEqual(remotePickerPlan({ providers, claudeCodeUsable: true, engine: null, runner: true }).providerIds, ["keyed", "from-env"]);
  });
  it("ownModelRunsLinked：与菜单同一个口径，订阅、回环、关着、没配好的都不算", () => {
    strictEqual(ownModelRunsLinked(providers), true);
    strictEqual(ownModelRunsLinked([p("sub", "oauth"), p("local", "none", "http://127.0.0.1:11434/v1"), p("off", "api_key", undefined, { enabled: false }), p("nokey", "api_key", undefined, { usable: false })]), false);
    strictEqual(ownModelRunsLinked([]), false);
    strictEqual(ownModelRunsLinked([p("env", "env")]), true);
  });
  it("runnableProviderIds：同 ownModelRunsLinked 的口径，按传进来的顺序", () => {
    deepStrictEqual(runnableProviderIds(providers), ["keyed", "from-env"]);
    deepStrictEqual(runnableProviderIds([p("b", "env"), p("a", "api_key")]), ["b", "a"]);
  });
  it("pickerProviderOf：没钥匙、没声明模型、关着的不算配好", () => {
    const dto = (auth: ProviderDto["auth"], extra: Partial<ProviderDto> = {}): ProviderDto => ({
      id: "x",
      displayName: "X",
      endpoint: { baseUrl: "https://api.example.test/v1", api: "openai-completions" },
      auth,
      models: { declared: [{ id: "m" }] },
      ...extra,
    });
    const keyed = dto({ scheme: "api_key", hasSecret: true, masked: null });
    deepStrictEqual(pickerProviderOf(keyed), { id: "x", scheme: "api_key", baseUrl: "https://api.example.test/v1", enabled: true, usable: true });
    strictEqual(pickerProviderOf(dto({ scheme: "api_key", hasSecret: false, masked: null })).usable, false);
    strictEqual(pickerProviderOf({ ...keyed, models: { declared: [] } }).usable, false);
    strictEqual(pickerProviderOf({ ...keyed, disabled: true }).enabled, false);
  });
  it("回环地址", () => {
    for (const url of ["http://localhost:1/v1", "http://127.0.0.1", "http://127.9.9.9:80", "http://[::1]:8080", "http://0.0.0.0", "http://api.localhost"]) ok(isLoopbackUrl(url), url);
    for (const url of ["https://api.example.test", "http://10.0.0.5:8000", "http://192.168.1.2", "not a url"]) ok(!isLoopbackUrl(url), url);
  });
});

describe("放执行器的进度", () => {
  it("只有上传时有百分比；传完之前不显示 100", () => {
    strictEqual(installPercent({ phase: "uploading", sent: 0, total: 100 }), 0);
    strictEqual(installPercent({ phase: "uploading", sent: 42, total: 100 }), 42);
    strictEqual(installPercent({ phase: "uploading", sent: 999, total: 1000 }), 99);
    strictEqual(installPercent({ phase: "uploading", sent: 1000, total: 1000 }), 100);
    strictEqual(installPercent({ phase: "verifying" }), null);
    strictEqual(installPercent({ phase: "uploading", sent: 5, total: 0 }), null);
  });
  it("推送载荷的形状", () => {
    ok(isRunnerInstallUpdate({ host: "lab", state: { phase: "ready" } }));
    ok(!isRunnerInstallUpdate({ host: "", state: { phase: "ready" } }));
    ok(!isRunnerInstallUpdate({ host: "lab", state: { phase: "done" } }));
    ok(isRunnerInstallUpdate({ host: "lab", state: { phase: "local" } }));
  });
});

describe("runnerCoversOs：这个应用能不能给那种系统放执行器", () => {
  it("打包的只认随包带的；macOS 没带就是不能；系统不知道时说不准，一份都没带时不能", () => {
    const bundled = { kind: "bundled" as const, targets: ["linux-x64", "linux-arm64"] };
    strictEqual(runnerCoversOs(bundled, "linux"), true);
    strictEqual(runnerCoversOs(bundled, "macos"), false);
    strictEqual(runnerCoversOs(bundled, "windows"), false);
    strictEqual(runnerCoversOs(bundled, "unknown"), null);
    strictEqual(runnerCoversOs({ kind: "bundled", targets: [] }, "linux"), false);
    strictEqual(runnerCoversOs({ kind: "bundled", targets: [] }, "unknown"), false);
  });
  it("从源码跑的现做：Linux 与 macOS 能，Windows 不能", () => {
    strictEqual(runnerCoversOs({ kind: "builds" }, "linux"), true);
    strictEqual(runnerCoversOs({ kind: "builds" }, "macos"), true);
    strictEqual(runnerCoversOs({ kind: "builds" }, "windows"), false);
    strictEqual(runnerCoversOs({ kind: "builds" }, "unknown"), null);
  });
});

describe("改名之后：旧名字跟到新名字", () => {
  const renamed = { "old-box": "lab", "a/b": "slash" };
  it("电脑名", () => {
    strictEqual(currentHostName(renamed, "old-box"), "lab");
    strictEqual(currentHostName(renamed, "lab"), "lab");
    strictEqual(currentHostName(undefined, "x"), "x");
    strictEqual(currentHostName(renamed, "toString"), "toString");
  });
  it("cloud: 引用只换电脑那一段；名字里有 / 的按整段旧名比", () => {
    strictEqual(currentCloudRef(renamed, "cloud:old-box/ws-1/s-1"), "cloud:lab/ws-1/s-1");
    strictEqual(currentCloudRef(renamed, "cloud:a/b/ws-1/s-1"), "cloud:slash/ws-1/s-1");
    strictEqual(currentCloudRef(renamed, "cloud:lab/ws-1/s-1"), "cloud:lab/ws-1/s-1");
    strictEqual(currentCloudRef(undefined, "cloud:old-box/ws/s"), "cloud:old-box/ws/s");
  });
});

describe("parseRunnerTurnInput：执行器只收形状对的一轮", () => {
  const input = {
    sessionId: SID,
    turnId: "0123456789ab",
    text: "do it",
    cwd: "/srv/w",
    attached: ["/srv/extra"],
    workspaceName: "W",
    provider: { id: "acme", api: "openai-completions", baseUrl: "https://api.example.test/v1", apiKey: "sk-test", models: [{ id: "m1" }] },
    modelId: "m1",
    thinkingLevel: "off",
    piSessionDir: "/home/u/.orbita-shared/agent/x/pi",
    attachmentsDir: "/home/u/.orbita-shared/agent/x/attachments",
    logPath: "/home/u/.orbita-shared/agent/x/log.jsonl",
    eventsPath: "/home/u/.orbita-shared/runs/x/0123456789ab.ndjson",
    protectedPaths: ["/home/u/.orbita-shared/agent/x"],
  };
  it("全的读回来", () => {
    const parsed = parseRunnerTurnInput(input);
    ok(parsed !== null);
    strictEqual(parsed.provider.apiKey, "sk-test");
    strictEqual(parsed.piSessionFile, undefined);
  });
  it("相对路径、坏的回合 id、空的话、不认识的思考档都不收", () => {
    strictEqual(parseRunnerTurnInput({ ...input, cwd: "srv/w" }), null);
    strictEqual(parseRunnerTurnInput({ ...input, turnId: "XYZ" }), null);
    strictEqual(parseRunnerTurnInput({ ...input, text: "  " }), null);
    strictEqual(parseRunnerTurnInput({ ...input, thinkingLevel: "loud" }), null);
    strictEqual(parseRunnerTurnInput({ ...input, attached: ["rel"] }), null);
    strictEqual(parseRunnerTurnInput({ ...input, provider: { ...input.provider, headers: { a: 1 } } }), null);
  });
  it("子会话那一笔：老助手不带就没有；带了照形状读；坏的当没有、这一轮照起", () => {
    strictEqual(parseRunnerTurnInput(input)?.sub, undefined);
    const sub = { python: "/usr/bin/python3", helper: "/home/u/.orbita-shared/helper-x.py", agents: [{ id: "claude-code", state: "usable", models: [] }], earlier: [] };
    deepStrictEqual(parseRunnerTurnInput({ ...input, sub })?.sub, sub);
    const broken = parseRunnerTurnInput({ ...input, sub: { python: "python3" } });
    ok(broken !== null);
    strictEqual(broken.sub, undefined);
  });
  const place = {
    computer: "labbox",
    os: "linux",
    account: "team",
    home: "/home/team",
    agents: [
      { id: "claude-code", present: true, path: "/home/team/.local/bin/claude", loggedIn: true },
      { id: "codex", present: false },
      { id: "kimi", present: null },
    ],
  };
  it("带着 place 的读回来；没有 place 的照样起（老助手不转交）", () => {
    deepStrictEqual(parseRunnerTurnInput({ ...input, place })?.place, place);
    strictEqual(parseRunnerTurnInput(input)?.place, undefined);
  });
  it("place 坏了只丢 place，这一轮照样收", () => {
    const parsed = parseRunnerTurnInput({ ...input, place: { computer: "", agents: [] } });
    ok(parsed !== null);
    strictEqual(parsed.place, undefined);
  });
});

describe("parseLinkedPlace：经助手转手的那台电脑", () => {
  it("不认识的智能体、坏的路径与登录值丢掉，系统认不出算 unknown", () => {
    deepStrictEqual(
      parseLinkedPlace({
        computer: "labbox",
        os: "beos",
        account: 7,
        home: "home/team",
        agents: [
          { id: "claude-code", present: true, path: "claude", loggedIn: "yes" },
          { id: "vim", present: true },
          { id: "codex", present: "maybe" },
          { id: "claude-code", present: false },
        ],
      }),
      { computer: "labbox", os: "unknown", account: null, home: null, agents: [{ id: "claude-code", present: true }] },
    );
  });
  it("没有名字或没有智能体那一栏的不收", () => {
    strictEqual(parseLinkedPlace({ os: "linux", agents: [] }), null);
    strictEqual(parseLinkedPlace({ computer: "labbox", os: "linux" }), null);
    strictEqual(parseLinkedPlace(null), null);
  });
});

describe("转录头一行", () => {
  it("认得出、读得出版本；Claude Code 的行不是", () => {
    const line = JSON.stringify(AGENT_LOG_HEADER);
    ok(isAgentLogHeader(line));
    strictEqual(agentLogVersion(line), 1);
    ok(!isAgentLogHeader('{"type":"user","message":{"content":"orbita"}}'));
    strictEqual(agentLogVersion("{bad"), null);
  });
});

describe("给模型的工具", () => {
  it("只有不依赖桌面应用的那些", () => {
    deepStrictEqual([...LINKED_AGENT_TOOLS], ["read", "bash", "edit", "write", "grep", "find", "ls", "update_plan", "update_goal"]);
  });
});

describe("现在就放执行器的请求", () => {
  it("要地址与名字，空的、太长的、缺一样的都不收", () => {
    strictEqual(isRunnerPrepareArgs({ ssh: "dev@labbox", name: "labbox" }), true);
    strictEqual(isRunnerPrepareArgs({ ssh: " ", name: "labbox" }), false);
    strictEqual(isRunnerPrepareArgs({ ssh: "dev@labbox", name: "" }), false);
    strictEqual(isRunnerPrepareArgs({ ssh: "dev@labbox" }), false);
    strictEqual(isRunnerPrepareArgs({ ssh: `dev@${"a".repeat(600)}`, name: "labbox" }), false);
    strictEqual(isRunnerPrepareArgs({ ssh: "dev@labbox", name: "x".repeat(81) }), false);
    strictEqual(isRunnerPrepareArgs(null), false);
  });
});
