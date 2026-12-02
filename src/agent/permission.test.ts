import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { createToolCallGate, trialGuardFromEnv, type ToolCallLike, type TrialGuard } from "./permission.ts";
import { COMMAND_TIMEOUT_DEFAULT_SECONDS } from "../shared/permission.ts";

function event(toolName: string, input: Record<string, unknown> = {}): ToolCallLike {
  return { toolCallId: "c1", toolName, input };
}

describe("createToolCallGate（只留放行）", () => {
  test("写文件、命令与自定义工具都直接放行，没有审批回调", () => {
    const gate = createToolCallGate();
    assert.deepEqual(gate(event("write", { path: "a.ts", content: "x" })), {});
    assert.deepEqual(gate(event("bash", { command: "ls" })), {});
    assert.deepEqual(gate(event("mcp__demo__write", { value: 1 })), {});
  });

  test("旧档不再参与判定：同一个闸门没有 mode 入参，普通写入不会因旧 meta 改变", () => {
    const gate = createToolCallGate([], "/repo");
    assert.deepEqual(gate(event("edit", { path: "src/a.ts", oldText: "a", newText: "b" })), {});
  });

  test("子会话写父会话的工作台不被路径保护误拦", () => {
    const gate = createToolCallGate(["/userData/sessions", "/userData/pi-sessions"], "/repo");
    const write = gate(
      event("write", { path: "/userData/workbenches/parent-1/subsessions/abcd1234-report/report.md", content: "x" }),
    );
    assert.deepEqual(write, {});
    const blocked = gate(event("write", { path: "/userData/sessions/parent-1.jsonl", content: "x" }));
    assert.equal(blocked.block, true);
  });

  test("受保护路径的拒绝语不提权限档", () => {
    const gate = createToolCallGate(["/userData/sessions"], "/repo");
    const result = gate(event("write", { path: "/userData/sessions/a.jsonl", content: "x" }));
    assert.equal(result.block, true);
    assert.doesNotMatch(result.reason ?? "", /permission mode|Plan mode|manual|skip/i);
  });
});

/** 命令超时兜底仍与权限档无关：所有放行调用都先经过它。 */
describe("命令超时兜底（经 createToolCallGate）", () => {
  function clampedTimeout(toolName: string, timeout: unknown): unknown {
    const gate = createToolCallGate();
    const input: Record<string, unknown> = { command: "bun run test" };
    if (timeout !== undefined) input["timeout"] = timeout;
    gate({ toolCallId: "c1", toolName, input });
    return input["timeout"];
  }

  test("填了但太小 → 抬到下限 600 秒", () => {
    assert.equal(clampedTimeout("bash", 60), 600);
    assert.equal(clampedTimeout("bash", 30), 600);
    assert.equal(clampedTimeout("bash", 1), 600);
    assert.equal(clampedTimeout("bash", 599), 600);
    assert.equal(clampedTimeout("powershell", 10), 600);
  });

  test("不填 → 补默认上限 1 小时", () => {
    assert.equal(clampedTimeout("bash", undefined), COMMAND_TIMEOUT_DEFAULT_SECONDS);
    assert.equal(COMMAND_TIMEOUT_DEFAULT_SECONDS, 3600);
    assert.equal(clampedTimeout("powershell", undefined), COMMAND_TIMEOUT_DEFAULT_SECONDS);
  });

  test("填得比下限大就尊重模型自己的判断", () => {
    assert.equal(clampedTimeout("bash", 600), 600);
    assert.equal(clampedTimeout("bash", 900), 900);
    assert.equal(clampedTimeout("bash", 120000), 120000);
  });

  test("非法值不在这里修：工具自己会报 Invalid timeout", () => {
    assert.equal(clampedTimeout("bash", 0), 0);
    assert.equal(clampedTimeout("bash", -5), -5);
    assert.equal(clampedTimeout("bash", Number.NaN), Number.NaN);
    assert.equal(clampedTimeout("bash", "60"), "60");
    assert.equal(clampedTimeout("bash", null), null);
  });

  test("只动命令类工具：read 与 MCP 的同名字段不碰", () => {
    assert.equal(clampedTimeout("read", 5), 5);
    assert.equal(clampedTimeout("mcp__fs__read", 5), 5);
  });

  test("受保护路径拦住的那条早退也先抬", () => {
    const gate = createToolCallGate(["/secrets"], "/work");
    const e = event("bash", { command: "cat /secrets/a.json", timeout: 30 });
    const result = gate(e);
    assert.equal(result.block, true);
    assert.equal(e.input["timeout"], 600);
  });
});

describe("体验包：正式版数据目录只读（trialStableRefusal）", () => {
  const HOME = "/Users/me";
  const STABLE = `${HOME}/Library/Application Support/orbita`;
  const TRIAL = `${HOME}/Library/Application Support/orbita-trial`;
  const guard: TrialGuard = { stableDir: STABLE, trialDir: TRIAL, home: HOME };
  const gate = createToolCallGate([], "/work", undefined, guard);
  const call = (toolName: string, input: Record<string, unknown>): ToolCallLike => ({ toolCallId: "c", toolName, input });

  test("环境变量缺一个就不启用", () => {
    assert.equal(trialGuardFromEnv({}, HOME), null);
    assert.equal(trialGuardFromEnv({ ORBITA_TRIAL_STABLE_DIR: STABLE }, HOME), null);
    assert.deepEqual(trialGuardFromEnv({ ORBITA_TRIAL_STABLE_DIR: STABLE, ORBITA_TRIAL_DATA_DIR: TRIAL }, HOME), guard);
  });

  test("write / edit：正式版里哪儿都写不进，拒绝语给出体验版里的同一路径", () => {
    const r = gate(call("write", { path: `${STABLE}/workbenches/w1/report.md`, content: "x" }));
    assert.equal(r.block, true);
    assert.match(r.reason ?? "", /trial build/);
    assert.ok((r.reason ?? "").includes(`"${TRIAL}/workbenches/w1/report.md"`));
    assert.equal(gate(call("edit", { path: `${STABLE}/skills/x/SKILL.md`, edits: [] })).block, true);
    assert.equal(gate(call("write", { path: "~/Library/Application Support/Orbita/settings.json", content: "x" })).block, true);
  });

  test("write / edit：体验版自己的目录与别处照常", () => {
    assert.deepEqual(gate(call("write", { path: `${TRIAL}/workbenches/w1/report.md`, content: "x" })), {});
    assert.deepEqual(gate(call("write", { path: "/work/a.md", content: "x" })), {});
  });

  test("bash：提到会话 / 工作台 / 设置就拒，~ 与 $HOME 与转义空格都认", () => {
    for (const command of [
      `cat > "${STABLE}/workbenches/w1/a.md"`,
      "rm ~/Library/Application\\ Support/orbita/sessions/s1.jsonl",
      'echo x >> "$HOME/Library/Application Support/orbita/settings.json"',
      `ls "${STABLE}"`,
      `sqlite3 "${STABLE.toUpperCase()}/durable/a.db"`,
    ]) {
      const r = gate(call("bash", { command }));
      assert.equal(r.block, true, command);
      assert.ok((r.reason ?? "").includes(TRIAL), command);
    }
  });

  test("bash：skills/ 与 skill-links/ 里的脚本照常能跑，体验版目录照常", () => {
    for (const command of [
      `python3 "${STABLE}/skills/orbita-pr-acceptance/scripts/instance-data.py" seed acc --with-providers`,
      'bash "$HOME/Library/Application Support/orbita/skills/x/scripts/run.sh"',
      `ls "${STABLE}/skill-links/global"`,
      `ls "${TRIAL}/workbenches"`,
    ]) {
      assert.deepEqual(gate(call("bash", { command })), {}, command);
    }
  });

  test("没有 guard（正式版、开发版）：一律不拦", () => {
    const plain = createToolCallGate([], "/work", undefined, null);
    assert.deepEqual(plain(call("write", { path: `${STABLE}/workbenches/w1/a.md`, content: "x" })), {});
  });
});
