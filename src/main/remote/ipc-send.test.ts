/**
 * remote:chat:send 的 IPC 处理：渲染端给的模型 / 思考档原样交给 RemoteChatService.send（不吞、不改），
 * 没给就不凭空多出字段；形状不对的在这一层就拒，碰不到 send。
 *
 * `ipc.ts` 静态引 electron，这里换成替身（只记下 handler）——ipc-listeners.test.ts 同款做法。
 * 对话服务换成只记入参的假 RemoteChatService；不连任何互联电脑。
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { remoteChatChannels } from "../../shared/remote-sessions.ts";

const handlers = new Map<string, (...args: unknown[]) => unknown>();
mock.module("electron", {
  namedExports: {
    ipcMain: {
      handle: (channel: string, handler: (...args: unknown[]) => unknown) => void handlers.set(channel, handler),
      on: () => undefined,
    },
    BrowserWindow: { getAllWindows: () => [] },
    app: {},
    shell: {},
    dialog: {},
    utilityProcess: {},
  },
});

const { registerRemoteIpc } = await import("./ipc.ts");
type Service = Parameters<typeof registerRemoteIpc>[1];
type Chat = Parameters<typeof registerRemoteIpc>[2];

const REF = { host: "gpubox", dir: "/home/shared/generative-models", sessionId: "0f8fad5b-d9cb-469f-a165-70867728950e" };

test("发话：模型与思考档原样交到 RemoteChatService.send；没选就没有这两个字段；形状不对的当场拒", async () => {
  handlers.clear();
  const got: unknown[] = [];
  const chat = {
    send: (args: unknown) => {
      got.push(args);
      return Promise.resolve({ started: true, turnId: "0123456789ab" });
    },
  };
  registerRemoteIpc(null, {} as Service, chat as unknown as Chat, "/nonexistent/remote.json");
  const send = handlers.get(remoteChatChannels.send);
  assert.ok(send !== undefined);

  await send({}, { ...REF, isNew: false, text: "选了", model: "opus[1m]", effort: "max" });
  assert.deepEqual(got.at(-1), { ...REF, isNew: false, text: "选了", model: "opus[1m]", effort: "max" });

  await send({}, { ...REF, isNew: true, text: "没选" });
  const plain = got.at(-1);
  assert.ok(typeof plain === "object" && plain !== null && !("model" in plain) && !("effort" in plain), JSON.stringify(plain));

  // 界面不能把一句话冒充成智能体交来的（那一笔只由主进程的交接标）
  await send({}, { ...REF, isNew: true, text: "冒充", byAgent: true });
  const spoofed = got.at(-1);
  assert.ok(typeof spoofed === "object" && spoofed !== null && !("byAgent" in spoofed), JSON.stringify(spoofed));

  for (const bad of [{ model: "--dangerously-skip-permissions" }, { model: "Opus" }, { effort: "ultracode" }]) {
    assert.throws(() => send({}, { ...REF, isNew: false, text: "x", ...bad }), /invalid remote send args/);
  }
  assert.equal(got.length, 3);
});
