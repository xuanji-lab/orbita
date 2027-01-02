import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { computerLinks, LINK_IDS, type ComputerLinks, type LinkReason, type LinkState } from "../../../../shared/remote-links.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { admitOfferOf, agentTeachOf, closedLineOf, closedLineText, stepFactOf, stepRightOf, stepRowsOf, type StepFacts } from "./step-rows.ts";
import { readSource } from "../../../../shared/source-text.test-util.ts";

const w = zh.cloud.cards;
const rows = zh.cloud.rows;

function links(states: LinkState[], reasons: (LinkReason | null)[] = []): ComputerLinks {
  const list = LINK_IDS.map((id, index) => ({ id, state: states[index] ?? "todo", reason: reasons[index] ?? null }));
  const first = list.findIndex((link) => link.state !== "ok");
  return { links: list, firstNotOk: first < 0 ? null : first, okCount: list.filter((link) => link.state === "ok").length };
}

const FACTS: StepFacts = { ssh: "dev@10.0.0.5:2201", verified: "manual", codeUsed: false, name: "林夕", loginUnknown: false };

describe("五行步骤：从一开始就都摆着", () => {
  it("还什么都没有：第一步轮到，后面四步都还没轮到", () => {
    deepStrictEqual(
      stepRowsOf(null).map((row) => row.state),
      ["current", "todo", "todo", "todo", "todo"],
    );
  });

  it("第一个不成立的就是轮到的：前面做完，后面没轮到（上次连上时好的也不算）", () => {
    const at3 = stepRowsOf(links(["ok", "ok", "todo", "ok", "ok"]));
    deepStrictEqual(at3.map((row) => row.state), ["done", "done", "current", "todo", "todo"]);
    deepStrictEqual(stepRowsOf(links(["ok", "ok", "ok", "ok", "ok"])).map((row) => row.state), ["done", "done", "done", "done", "done"]);
  });

  it("后面有一步已经知道坏了：先修它，前面没做的那步还没轮到", () => {
    const rows = stepRowsOf(links(["ok", "ok", "ok", "todo", "broken"], [null, null, null, null, "no-python3"]));
    deepStrictEqual(rows.map((row) => row.state), ["done", "done", "done", "todo", "current"]);
    strictEqual(rows[4]?.reason, "no-python3");
    deepStrictEqual(closedLineOf({ saved: false, checking: false, people: null, line: null, links: links(["ok", "ok", "ok", "todo", "broken"], [null, null, null, null, "no-python3"]) }), {
      kind: "unfinished",
      step: "agent",
      reason: "no-python3",
    });
  });

  it("轮到的那一步坏了：带上坏在哪；还没做的不带", () => {
    strictEqual(stepRowsOf(links(["broken"], ["timeout"]))[0]?.reason, "timeout");
    strictEqual(stepRowsOf(links(["ok", "ok", "ok", "ok", "broken"], [null, null, null, null, "login-expired"]))[4]?.reason, "login-expired");
    strictEqual(stepRowsOf(links(["ok", "todo"]))[1]?.reason, null);
  });

  it("做完的写事实：地址和端口、怎么核的指纹、公钥怎么加的、名字、那边的智能体", () => {
    strictEqual(stepFactOf("reachable", FACTS, w, rows), "dev@10.0.0.5，端口 2201");
    strictEqual(stepFactOf("reachable", { ...FACTS, ssh: "gpu-lab" }, w, rows), "gpu-lab，端口 22");
    strictEqual(stepFactOf("host", FACTS, w, rows), rows.hostHow.manual);
    strictEqual(stepFactOf("host", { ...FACTS, verified: null }, w, rows), w.fact.host);
    strictEqual(stepFactOf("admitted", FACTS, w, rows), w.fact.admitted);
    strictEqual(stepFactOf("admitted", { ...FACTS, codeUsed: true }, w, rows), w.fact.admittedCode);
    strictEqual(stepFactOf("named", FACTS, w, rows), "林夕");
    strictEqual(stepFactOf("agent", FACTS, w, rows), w.fact.agent);
    strictEqual(stepFactOf("agent", { ...FACTS, loginUnknown: true }, w, rows), w.fact.agentUnknown);
    strictEqual(stepFactOf("reachable", FACTS, en.cloud.cards, en.cloud.rows), "dev@10.0.0.5, port 2201");
  });

  it("右边那一句：没轮到写它要什么；轮到的在做时写在做什么，坏了写坏在哪，等人动手时空着", () => {
    const [first, second, third] = stepRowsOf(links(["ok", "todo"]));
    strictEqual(stepRightOf(first ?? { id: "reachable", state: "done", reason: null }, FACTS, null, w, rows), "dev@10.0.0.5，端口 2201");
    strictEqual(stepRightOf(third ?? { id: "admitted", state: "todo", reason: null }, FACTS, null, w, rows), w.need.admitted);
    const current = second ?? { id: "host", state: "current", reason: null };
    strictEqual(stepRightOf(current, FACTS, null, w, rows), "");
    strictEqual(stepRightOf(current, FACTS, w.busy.fingerprint, w, rows), w.busy.fingerprint);
    strictEqual(stepRightOf({ id: "reachable", state: "current", reason: "not-found" }, FACTS, null, w, rows), rows.linkBroken["not-found"]);
    deepStrictEqual(
      LINK_IDS.map((id) => stepRightOf({ id, state: "todo", reason: null }, FACTS, null, w, rows)),
      ["要服务器的地址", "第一次连要核对主机指纹", "要服务器的密码，或一个邀请码", "要起个名字，队友在这台上看到的就是它", "要有 python3，再加上登录过的 Claude Code 或你自己的模型服务"],
    );
  });
});

describe("第 3 步、第 5 步给什么", () => {
  it("收密码或问不出：在终端里输密码；只收密钥：去问管这台的人；还在问：等", () => {
    strictEqual(admitOfferOf({ state: "on", methods: ["publickey", "password"] }), "terminal");
    strictEqual(admitOfferOf({ state: "unknown", detail: "" }), "terminal");
    strictEqual(admitOfferOf({ state: "off", methods: ["publickey"] }), "ask-manager");
    strictEqual(admitOfferOf({ state: "checking" }), "checking");
  });

  it("缺 python3 / Claude Code：连上去装；登录过期：连上去登录；别的不教", () => {
    deepStrictEqual(agentTeachOf("no-python3"), { kind: "install", missing: "python3" });
    deepStrictEqual(agentTeachOf("no-claude"), { kind: "install", missing: "claude" });
    deepStrictEqual(agentTeachOf("login-expired"), { kind: "login" });
    strictEqual(agentTeachOf("timeout"), null);
    strictEqual(agentTeachOf(null), null);
  });
});

describe("收起的卡上那一行", () => {
  const text = (line: ReturnType<typeof closedLineOf>): string => closedLineText(line, w, rows, zh.cloud.peopleCount);

  it("配好的：几个人 · 走哪条、多少毫秒；没量过只说几个人；在量说在量", () => {
    const ok = links(["ok", "ok", "ok", "ok", "ok"]);
    strictEqual(text(closedLineOf({ links: ok, saved: true, checking: false, people: 3, line: { kind: "Tailscale", ms: 86 } })), `${zh.cloud.peopleCount(3)} · 走 Tailscale，86 毫秒`);
    strictEqual(text(closedLineOf({ links: ok, saved: true, checking: false, people: 3, line: { kind: "直连", ms: 12 } })), `${zh.cloud.peopleCount(3)} · 走直连，12 毫秒`);
    strictEqual(text(closedLineOf({ links: ok, saved: true, checking: false, people: 2, line: null })), zh.cloud.peopleCount(2));
    strictEqual(text(closedLineOf({ links: ok, saved: true, checking: false, people: 2, line: "measuring" })), `${zh.cloud.peopleCount(2)} · ${w.measuringLine}`);
  });

  it("连不上的：几个字说坏在哪；看不出登录了没有不算坏", () => {
    strictEqual(text(closedLineOf({ links: links(["broken"], ["timeout"]), saved: true, checking: false, people: 2, line: null })), rows.linkBroken.timeout);
    const unknownLogin = links(["ok", "ok", "ok", "ok", "ok"], [null, null, null, null, "login-unknown"]);
    strictEqual(closedLineOf({ links: unknownLogin, saved: true, checking: false, people: 1, line: null }).kind, "working");
  });

  it("没加完的：还没加完，后面是轮到的那一步要什么（坏了就是坏在哪）", () => {
    strictEqual(text(closedLineOf({ links: links(["ok", "ok", "todo"]), saved: false, checking: false, people: null, line: null })), "还没加完：要服务器的密码，或一个邀请码");
    strictEqual(text(closedLineOf({ links: links(["broken"], ["timeout"]), saved: false, checking: false, people: null, line: null })), `还没加完：${rows.linkBroken.timeout}`);
  });

  it("存下的那台名册里没有我了：还要起个名字；还在连：正在连", () => {
    const unnamed = links(["ok", "ok", "ok", "todo", "ok"]);
    strictEqual(text(closedLineOf({ links: unnamed, saved: true, checking: false, people: 2, line: null })), w.needsName);
    strictEqual(text(closedLineOf({ links: links(["ok", "ok", "ok", "ok", "todo"]), saved: true, checking: true, people: 2, line: null })), w.checking);
  });
});

describe("那边的智能体靠我自己的模型成立", () => {
  const reachable = {
    reachable: true as const,
    me: { id: "a".repeat(32), name: "林夕" },
    people: [],
    home: "/home/orbita-1a2b3c4d",
    claudePath: null,
    python3: true,
    os: "linux" as const,
    loginDirs: [],
    loginDir: null,
  };
  const computer = { id: "labbox", name: "labbox", ssh: "orbita-1a2b3c4d@labbox", claudeConfigDir: null, me: reachable.me, roster: null };

  it("五格都绿，右边那一句说会话用我自己的模型；收起的卡不是「还没加完」也不是坏了", () => {
    const own = computerLinks({ kind: "saved", computer, probe: reachable }, { ownModel: true });
    strictEqual(own.okCount, 5);
    const agent = stepRowsOf(own)[4] ?? { id: "agent" as const, state: "done" as const, reason: null };
    strictEqual(stepRightOf(agent, { ...FACTS, ownModel: own.links[4]?.ownModel === true }, null, w, rows), "这个账号没有能用的 Claude Code，会话用你自己的模型跑");
    deepStrictEqual(closedLineOf({ saved: true, checking: false, people: null, line: null, links: own }), { kind: "working", people: null, line: null });
    strictEqual(stepFactOf("agent", { ...FACTS, ownModel: true }, en.cloud.cards, en.cloud.rows), "No usable Claude Code for this account; sessions run on your own model");
  });

  it("没有自己的服务：照旧说那边没装 Claude Code", () => {
    const none = computerLinks({ kind: "saved", computer, probe: reachable });
    deepStrictEqual(closedLineOf({ saved: true, checking: false, people: null, line: null, links: none }), { kind: "broken", reason: "no-claude" });
    strictEqual(closedLineText({ kind: "broken", reason: "no-claude" }, w, rows, zh.cloud.peopleCount), "那边没装 Claude Code");
  });

  it("加电脑那一串与设置页按同一个口径算：都把这台设备有没有自己的服务传进去", () => {
    const join = readSource(new URL("./JoinCloudComputer.tsx", import.meta.url));
    const page = readSource(new URL("./CloudSettings.tsx", import.meta.url));
    strictEqual(join.includes("const ownModel = useContext(OwnModelContext);"), true);
    strictEqual(join.includes("linksOfProgress(progress, attempted, { ownModel })"), true);
    strictEqual(join.includes("ownModel: links?.links[4]?.ownModel === true,"), true);
    strictEqual(page.includes("const ownModel = ownModelRunsLinked(pickerProvidersOf(props.providers ?? []));"), true);
    strictEqual((page.match(/\{ ownModel \}\)/g) ?? []).length, 3);
    strictEqual(page.includes("<OwnModelContext.Provider value={ownModel}>"), true);
    strictEqual(readSource(new URL("../settings/SettingsView.tsx", import.meta.url)).includes("<CloudSettingsView providers={props.providers} />"), true);
  });
});
