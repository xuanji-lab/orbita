import { deepStrictEqual, doesNotMatch, match } from "node:assert/strict";
import { describe, test } from "node:test";
import { en } from "./messages-en.ts";
import { zh } from "./messages-zh.ts";
import { failMessage, failTextCarrier, technicalDetail } from "./fail-message.ts";
import { UI_FAILURE_PREFIX, uiFailurePayload } from "../../shared/failure.ts";

/**
 * 主进程失败 → 界面文案的三条规则（2026-12-02 验收）：
 * 1. 结构化失败（原因码 + 事实）→ 按 code 查 messages 拼句；
 * 2. 不含 CJK 的技术英文 → 原样显示（剥掉 Electron 的 reject 包装）；
 * 3. 含 CJK / 认不出 → 通用文案，原文只进 console（运行时网）。
 */
describe("failMessage —— 主进程失败的唯一出口", () => {
  test("结构化失败：zh 逐字不变、en 新写", () => {
    deepStrictEqual(failMessage({ code: "attach-missing", path: "D:\gone" }, zh, "zh"), "附加目录不存在：D:\gone");
    deepStrictEqual(failMessage({ code: "attach-not-directory", path: "D:\file.txt" }, zh, "zh"), "附加目录不是文件夹：D:\file.txt");
    deepStrictEqual(failMessage({ code: "workspace-missing", workspaceId: "w-1" }, zh, "zh"), "工作区不存在：w-1");
    deepStrictEqual(failMessage({ code: "attach-missing", path: "D:\gone" }, en, "en"), "The folder no longer exists: D:\gone");
    deepStrictEqual(failMessage({ code: "workspace-missing", workspaceId: "w-1" }, en, "en"), "That workspace no longer exists: w-1");
  });

  test("跨 IPC 的结构化失败：前缀 + JSON 活在 message 里，仍按 code 拼句", () => {
    // Electron 的 invoke 拒绝只保留 message，所以 UiFailureError 把码装进 message；
    // renderer 拿到的是套了 "Error invoking remote method …" 包装的同一行
    const wrapped = new Error(
      `Error invoking remote method 'terminal:create': Error: ${UI_FAILURE_PREFIX}{"code":"terminal-start-timeout"}`,
    );
    deepStrictEqual(failMessage(wrapped, zh, "zh"), "终端启动超时");
    deepStrictEqual(failMessage(wrapped, en, "en"), "The terminal did not start in time");
    // 参数一起过 IPC
    const withParam = new Error(`${UI_FAILURE_PREFIX}{"code":"attach-missing","path":"D:\gone"}`);
    deepStrictEqual(failMessage(withParam, en, "en"), "The folder no longer exists: D:\gone");
    // 前缀后不是合法 JSON / 码不认识：当普通文本，不猜
    deepStrictEqual(failMessage(new Error(`${UI_FAILURE_PREFIX}not-json`), en, "en"), `${UI_FAILURE_PREFIX}not-json`);
  });

  test("字符串载体（结果对象的 error / 候选位的 reason）：码与参数原样过去，zh 逐字不变", () => {
    // 只靠 `error: string` 报错的通道（星系设计 / 生成形象 / 子智能体档案）把码装进字符串字段。
    // 这里的每一句都是 2026-12-03 之前由主进程直接写的中文，逐字对照。
    deepStrictEqual(failMessage(uiFailurePayload({ code: "avatar-instruction-too-long", max: 1000 }), zh, "zh"), "修改要求最多 1000 字");
    deepStrictEqual(
      failMessage(uiFailurePayload({ code: "avatar-candidate-gone", file: "candidates/r1-s1-a1.png" }), zh, "zh"),
      "候选图不见了：candidates/r1-s1-a1.png",
    );
    deepStrictEqual(
      failMessage(uiFailurePayload({ code: "avatar-slot-ended", reason: "interrupted" }), zh, "zh"),
      "上次没出完（应用退出或中断了），这一位没交图",
    );
    deepStrictEqual(
      failMessage(uiFailurePayload({ code: "sub-agent-capacity", solar: 0.3, capacity: 3, count: 3 }), zh, "zh"),
      "这颗主星（0.3 M☉）最多带 3 颗行星，现在已经有 3 颗，子智能体尚未创建。先删掉一颗，或在星系设计里把主星调重（主星越重带得越多，1.0 M☉ 最多 8 颗）。",
    );
    deepStrictEqual(
      failMessage(uiFailurePayload({ code: "sub-agent-mass-cap-unknown", value: 5, cap: 4, percent: 10, floor: 0.1833, max: 4 }), zh, "zh"),
      "massEarth 5 M⊕ 越过了上限 4 M⊕：行星质量不能超过主星的 10%（主星 未知，按 0.1833 M⊕），也不超过 4 M⊕。",
    );
    deepStrictEqual(failMessage(uiFailurePayload({ code: "planet-plugin-missing" }), zh, "zh"), "没装插件「行星造物」（planet-forge）：出图走它的技能与脚本，装上后再试");
    deepStrictEqual(
      failMessage(uiFailurePayload({ code: "sub-agent-name-taken", name: "鹵箴", id: "rec" }), zh, "zh"),
      "已经有一个叫「鹵箴」的子智能体（id rec），换个名字，或用 update 改它。",
    );
    deepStrictEqual(
      failMessage(uiFailurePayload({ code: "avatar-model-provider-off", modelId: "kimi-for-coding", providerName: "Kimi Code" }), zh, "zh"),
      "出图用的模型 kimi-for-coding 所在的服务商「Kimi Code」已关闭。到设置 › 模型服务打开它，或在形象一节的模型菜单里换一个。",
    );
    deepStrictEqual(failMessage(uiFailurePayload({ code: "avatar-slot-ended", reason: "cancelled" }), zh, "zh"), "你停下了，这一位没交图");
    deepStrictEqual(failMessage(uiFailurePayload({ code: "avatar-no-plan" }), zh, "zh"), "智能体没有跑插件的 plan，这一组没有开始出图");
    deepStrictEqual(failMessage(uiFailurePayload({ code: "planet-plugin-missing" }), en, "en"), en.failures.planetPluginMissing);
  });

  test("failTextCarrier：不是载体就原样返回（插件 / git 的原话不能被通用句盖掉）", () => {
    deepStrictEqual(failTextCarrier("插件原话：模型不在线", zh), "插件原话：模型不在线");
    deepStrictEqual(failTextCarrier(uiFailurePayload({ code: "avatar-slot-exhausted" }), zh), "所有后端都试过了");
  });

  test("从主进程搬进 zh 表的句子逐字不变（2026-12-03 结算的小模块）", () => {
    const cases: [string, string][] = [
      [uiFailurePayload({ code: "focus-workspace-missing", workspaceId: "w-1" }), "工作区 w-1 不存在（可能刚被移除）"],
      [uiFailurePayload({ code: "xlsx-read-timeout", seconds: 30 }), "解析超时（30 秒），这个工作簿可能太大了"],
      [uiFailurePayload({ code: "xlsx-write-timeout", seconds: 30 }), "保存超时（30 秒），这个工作簿可能太大了"],
      [uiFailurePayload({ code: "xlsx-worker-mismatch" }), "xlsx worker 的回执与请求对不上（读 / 写混了）"],
      [uiFailurePayload({ code: "skill-not-found", slug: "alpha" }), "skill 不存在：alpha"],
      [uiFailurePayload({ code: "workspace-name-invalid", name: "a/b", reason: "slash" }), "「a/b」不能用作工作区名字：不能含 /（会建出嵌套目录）"],
      [uiFailurePayload({ code: "workspace-name-invalid", name: "阶段一: 重构", reason: "invalid-char", char: ":" }), "「阶段一: 重构」不能用作工作区名字：Windows 上不能含 :"],
      [uiFailurePayload({ code: "memory-not-running" }), "记忆服务没在跑（先拉起或稍后再试）"],
      [uiFailurePayload({ code: "memory-stopped" }), "记忆服务停了"],
      [uiFailurePayload({ code: "memory-download-interrupted" }), "记忆服务中途退出，下载已中断"],
      [uiFailurePayload({ code: "memory-history-chore-streak" }), "家务活模型连续几段提取都失败了（限额或密钥问题？），已暂停；失败的段留着，下次启动会重试"],
    ];
    for (const [payload, expected] of cases) deepStrictEqual(failMessage(payload, zh, "zh"), expected);
  });

  test("登录失效（agent-login-expired）：zh 与迁移前的句子逐字相同、en 不露中文", () => {
    const payload = uiFailurePayload({ code: "agent-login-expired", provider: "Claude", detail: "HTTP 401" });
    // 与 2026-12-03 之前 main/agent/ipc.ts 里那句逐字相同（包括全角括号与「设置 › 模型服务」）
    deepStrictEqual(failMessage(payload, zh, "zh"), "Claude 登录已失效，请到设置 › 模型服务里重新登录（HTTP 401）");
    deepStrictEqual(
      failMessage(payload, en, "en"),
      "Your Claude sign-in has expired · sign in again under Settings › Providers (HTTP 401)",
    );
    // 真到界面时 message 还套着 Electron 的包装（invoke 的 reject 只保留 message）
    const wrapped = new Error(`Error invoking remote method 'agent:submit': Error: ${payload}`);
    deepStrictEqual(failMessage(wrapped, en, "en"), en.failures.agentLoginExpired("Claude", "HTTP 401"));
  });

  test("技术英文原样显示（剥掉 IPC 包装），不误判成失败码", () => {    deepStrictEqual(failMessage(new Error("HTTP 404: latest.yml not found"), zh, "zh"), "HTTP 404: latest.yml not found");
    deepStrictEqual(
      failMessage(new Error("Error invoking remote method 'fs:read': Error: ENOENT: no such file"), en, "en"),
      "ENOENT: no such file",
    );
    // Node 的 fs 错误也带 code，不能被当成我们的原因码
    const enoent = Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
    deepStrictEqual(failMessage(enoent, zh, "zh"), "ENOENT: no such file");
  });

  test("含 CJK：通用文案 + 原文只进 console（英文界面的运行时网）", (t) => {
    const logged = t.mock.method(console, "error", () => undefined);
    deepStrictEqual(failMessage(new Error("工作区不存在：x"), zh, "zh"), "操作失败");
    deepStrictEqual(failMessage(new Error("工作区不存在：x"), en, "en"), "Something went wrong");
    deepStrictEqual(failMessage("中文", en, "en"), "Something went wrong");
    match(String(logged.mock.calls[0]?.arguments[0] ?? ""), /\[i18n\]/);
    match(String(logged.mock.calls[0]?.arguments[0] ?? ""), /工作区不存在/);
  });

  test("空消息 / 非 Error：通用文案", () => {
    deepStrictEqual(failMessage(new Error("   "), zh, "zh"), "操作失败");
    deepStrictEqual(failMessage(undefined, en, "en"), "Something went wrong");
  });

  test("technicalDetail：无 CJK 原样、含 CJK 丢弃并记日志", (t) => {
    const logged = t.mock.method(console, "error", () => undefined);
    deepStrictEqual(technicalDetail("HTTP 403: rate limit", "en", "updater"), "HTTP 403: rate limit");
    deepStrictEqual(technicalDetail("更新包是 0 字节。", "en", "updater"), null);
    doesNotMatch(String(logged.mock.calls[0]?.arguments[0] ?? ""), /^$/);
    match(String(logged.mock.calls[0]?.arguments[0] ?? ""), /updater/);
  });
});
