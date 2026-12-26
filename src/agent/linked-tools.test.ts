/**
 * linked_* 的入参检查、发给主进程的请求形状、模型看到的说明里那几条规矩。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createLinkedTools, linkedActionOf, timeoutOf } from "./linked-tools.ts";
import { RequestBroker } from "./request-broker.ts";
import { LINKED_RUN_DEFAULT_TIMEOUT_S, LINKED_TOOL_NAMES, LINKED_WRITE_MAX_BYTES } from "../shared/linked-computer.ts";

describe("入参", () => {
  test("timeoutOf：不给是默认；1..600 的整数原样；越界、小数、字符串都说怎么改，不悄悄改成别的数", () => {
    assert.equal(timeoutOf(undefined), LINKED_RUN_DEFAULT_TIMEOUT_S);
    assert.equal(timeoutOf(1), 1);
    assert.equal(timeoutOf(600), 600);
    for (const bad of [0, 601, 2.5, "30", -1]) assert.throws(() => timeoutOf(bad), /whole number of seconds from 1 to 600/, String(bad));
  });

  test("linked_run：computer 与 command 必填；team、cwd 可选（空白算没给）", () => {
    assert.deepEqual(linkedActionOf("linked_run", { computer: " gpu-box ", command: "ls -la" }), { action: "run", computer: "gpu-box", command: "ls -la", timeoutS: 60 });
    assert.deepEqual(linkedActionOf("linked_run", { computer: "gpu-box", team: "Lab", command: "pwd", cwd: " gen ", timeoutSeconds: 5 }), {
      action: "run",
      computer: "gpu-box",
      team: "Lab",
      command: "pwd",
      timeoutS: 5,
      cwd: "gen",
    });
    assert.deepEqual(linkedActionOf("linked_run", { computer: "gpu-box", command: "ls", team: "  ", cwd: "" }), { action: "run", computer: "gpu-box", command: "ls", timeoutS: 60 });
    assert.throws(() => linkedActionOf("linked_run", { computer: "gpu-box" }), /"command" is required/);
    assert.throws(() => linkedActionOf("linked_run", { command: "ls" }), /"computer" is required/);
    assert.throws(() => linkedActionOf("linked_run", { computer: "gpu-box", command: "   " }), /"command" is required/);
  });

  test("读写：path 必填；写要 content 是字符串（空文件也行）、不超过 1 MB", () => {
    assert.deepEqual(linkedActionOf("linked_read_file", { computer: "gpu-box", path: "README.md", workspace: "gen" }), { action: "read", computer: "gpu-box", path: "README.md", workspace: "gen" });
    assert.deepEqual(linkedActionOf("linked_write_file", { computer: "gpu-box", path: "~/a", content: "" }), { action: "write", computer: "gpu-box", path: "~/a", content: "" });
    assert.throws(() => linkedActionOf("linked_read_file", { computer: "gpu-box" }), /"path" is required/);
    assert.throws(() => linkedActionOf("linked_write_file", { computer: "gpu-box", path: "~/a" }), /"content" is required/);
    assert.throws(() => linkedActionOf("linked_write_file", { computer: "gpu-box", path: "~/a", content: 42 }), /"content" is required/);
    assert.throws(() => linkedActionOf("linked_write_file", { computer: "gpu-box", path: "~/a", content: "x".repeat(LINKED_WRITE_MAX_BYTES + 1) }), /over 1048576 bytes/);
  });

  test("linked_computers：不要入参", () => {
    assert.deepEqual(linkedActionOf("linked_computers", undefined), { action: "list" });
  });
});

describe("工具", () => {
  test("四件，名字与共享名单一致", () => {
    assert.deepEqual(createLinkedTools(new RequestBroker(() => undefined), "s1").map((tool) => tool.name), [...LINKED_TOOL_NAMES]);
  });

  test("linked_run 的说明：只做短的直接动作、长活交 handoff_to_cloud、不 sudo 不要密码、把命令给人在终端里跑", () => {
    const run = createLinkedTools(new RequestBroker(() => undefined), "s1").find((tool) => tool.name === "linked_run");
    const description = run?.description ?? "";
    assert.match(description, /short direct actions/);
    assert.match(description, /handoff_to_cloud/);
    assert.match(description, /no sudo and must never be given a password/);
    assert.match(description, /exact command to run themselves in Orbita's terminal/);
    assert.match(description, /No terminal and no input/);
    assert.match(description, /leave a service running on purpose, start it detached in its own session — setsid/);
    assert.match(description, /plain nohup or & is not enough/);
    assert.match(description, /tell the person what was left running and how to stop it/);
  });

  test("调用：带 sessionId 发 linkedRequest，回执的字给模型；失败的那一句变成工具报错", async () => {
    const sent: Record<string, unknown>[] = [];
    let broker: RequestBroker;
    broker = new RequestBroker((event) => {
      const request = event as Record<string, unknown>;
      sent.push(request);
      const requestId = String(request["requestId"]);
      queueMicrotask(() => broker.resolve(requestId, request["command"] === "boom" ? { ok: false, error: "Can't reach gpu-box right now." } : { ok: true, text: "Exit status 0." }));
    });
    const run = createLinkedTools(broker, "session-7").find((tool) => tool.name === "linked_run");
    assert.ok(run !== undefined);
    const result = await run.execute("call-1", { computer: "gpu-box", command: "ls", timeoutSeconds: 3 }, undefined, undefined, undefined as never);
    assert.deepEqual(result.content, [{ type: "text", text: "Exit status 0." }]);
    assert.equal(sent[0]?.["type"], "linkedRequest");
    assert.equal(sent[0]?.["sessionId"], "session-7");
    assert.equal(sent[0]?.["action"], "run");
    assert.equal(sent[0]?.["timeoutS"], 3);
    await assert.rejects(run.execute("call-2", { computer: "gpu-box", command: "boom" }, undefined, undefined, undefined as never), /Can't reach gpu-box right now\./);
  });

  test("入参不对：不发请求，直接报错", async () => {
    let sent = 0;
    const write = createLinkedTools(new RequestBroker(() => (sent += 1)), "s1").find((tool) => tool.name === "linked_write_file");
    assert.ok(write !== undefined);
    await assert.rejects(write.execute("c", { computer: "gpu-box", path: "~/a" }, undefined, undefined, undefined as never), /"content" is required/);
    assert.equal(sent, 0);
  });
});
