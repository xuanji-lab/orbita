import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { RemoteSnapshot } from "../../shared/remote-sessions.ts";
import type { RemoteConfig } from "./config.ts";
import { RemoteService } from "./service.ts";
import type { SshExecRequest, SshExecResult } from "./ssh-exec.ts";

const CONFIG: RemoteConfig = {
  hosts: [{ id: "gpubox", name: "gpubox", ssh: "100.64.0.10", claudeConfigDir: null, claudePath: null }],
  meName: null,
};

function okResult(data: unknown): SshExecResult {
  return { code: 0, stdout: `${JSON.stringify({ ok: true, data })}\n`, stderr: "", timedOut: false, spawnError: null };
}

/** 会数 whoami 次数、list 回固定一条会话的假执行器 */
function makeExec(state: { title: string }): { exec: (request: SshExecRequest) => Promise<SshExecResult>; whoamiCalls: () => number } {
  let whoamiCalls = 0;
  const exec = (request: SshExecRequest): Promise<SshExecResult> => {
    if (request.command.startsWith("test -f") || request.command.startsWith("mkdir -p")) return Promise.resolve(okResult(null));
    if (request.command.startsWith("python3 ")) {
      const encoded = /'([A-Za-z0-9_-]+={0,2})'/.exec(request.command)?.[1] ?? "";
      const payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as { cmd: string };
      if (payload.cmd === "whoami") {
        whoamiCalls += 1;
        // verified: true 才会进缓存——retry 清缓存的断言才有意义
        return Promise.resolve(okResult({ id: "me@example.com", name: "Alex Lin", device: "test-mac", verified: true }));
      }
      return Promise.resolve(
        okResult({
          workspaces: [
            {
              id: "ws-ddpm",
              dir: "/home/dev/ddpm",
              name: "ddpm",
              missing: false,
              sessions: [
                {
                  id: "11111111-1111-4111-8111-111111111111",
                  title: state.title,
                  state: "waiting",
                  lastActiveAt: 1_799_999_000_000, // 固定值：内容指纹不因它变
                  author: null,
                  drivenBy: null,
                  lastDrivenBy: null,
                },
              ],
            },
          ],
        }),
      );
    }
    return Promise.resolve({ code: 2, stdout: "", stderr: "不认识", timedOut: false, spawnError: null });
  };
  return { exec, whoamiCalls: () => whoamiCalls };
}

/** 一个假订阅者：key 当 webContents 用（对象身份），pushed 收它收到的每一份快照 */
function makeSubscriber(): { key: object; pushed: (RemoteSnapshot | null)[]; sink: (snapshot: RemoteSnapshot | null) => void } {
  const pushed: (RemoteSnapshot | null)[] = [];
  return { key: {}, pushed, sink: (snapshot) => pushed.push(snapshot) };
}

function makeService(overrides: {
  config?: RemoteConfig | null;
  exec?: (request: SshExecRequest) => Promise<SshExecResult>;
  intervalMs?: number;
  heartbeatMs?: number;
  loadConfig?: () => Promise<RemoteConfig | null>;
}): RemoteService {
  return new RemoteService({
    configPath: "/nonexistent/remote.json",
    exec: overrides.exec ?? makeExec({ title: "会话" }).exec,
    hostname: "test-mac",
    intervalMs: overrides.intervalMs ?? 30,
    heartbeatMs: overrides.heartbeatMs ?? 60_000,
    loadConfig: overrides.loadConfig ?? (() => Promise.resolve(overrides.config === undefined ? CONFIG : overrides.config)),
  });
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("RemoteService", () => {
  test("没配置：list 回 null；订阅者收到一份 null（结束「读取中」）", async () => {
    const service = makeService({ config: null });
    assert.equal(await service.list(), null);
    const sub = makeSubscriber();
    service.subscribe(sub.key, sub.sink);
    await sleep(40);
    assert.deepEqual(sub.pushed, [null]);
    service.stop();
  });

  test("第一次 list 现同步；之后 list 直接回最近快照（不再同步）", async () => {
    const exec = makeExec({ title: "会话" });
    const service = makeService({ exec: exec.exec });
    const first = await service.list();
    assert.equal(first?.workspaces.length, 1);
    assert.equal(exec.whoamiCalls(), 1);
    const second = await service.list();
    assert.equal(exec.whoamiCalls(), 1); // 没再同步
    assert.equal(second?.workspaces[0]?.sessions[0]?.title, "会话");
    service.stop();
  });

  test("订阅期间按间隔同步、变了才推；退订后不再推", async () => {
    const state = { title: "第一版" };
    const service = makeService({ exec: makeExec(state).exec, intervalMs: 25 });
    const sub = makeSubscriber();
    service.subscribe(sub.key, sub.sink);
    await sleep(60);
    assert.ok(sub.pushed.length >= 1, "订阅后立刻同步推了一份");
    const after = sub.pushed.length;
    await sleep(80); // 内容没变：不再推
    assert.equal(sub.pushed.length, after);
    state.title = "第二版";
    await sleep(80); // 变了：推新快照
    assert.ok(sub.pushed.length > after);
    assert.equal(sub.pushed.at(-1)?.workspaces[0]?.sessions[0]?.title, "第二版");
    service.unsubscribe(sub.key);
    const stopped = sub.pushed.length;
    state.title = "第三版";
    await sleep(80);
    assert.equal(sub.pushed.length, stopped); // 退订后不轮询不推
    assert.equal(service.subscriberCount, 0);
    service.stop();
  });

  test("重复订阅同一个 key：不重复计数，但立刻再推一份当前快照（页面重载的场景）", async () => {
    const service = makeService({ intervalMs: 25 });
    const sub = makeSubscriber();
    service.subscribe(sub.key, sub.sink);
    await sleep(50); // 第一次同步完成，拿到一份
    assert.equal(sub.pushed.length, 1);
    assert.equal(service.subscriberCount, 1);
    service.subscribe(sub.key, sub.sink); // 同一个 key 再来：不新开订阅
    assert.equal(service.subscriberCount, 1);
    assert.equal(sub.pushed.length, 2); // 但当前快照立刻又推了一份
    assert.equal(sub.pushed.at(-1)?.workspaces[0]?.name, "ddpm");
    service.stop();
  });

  test("已同步后新订阅者加入：立刻只推给它，不打扰老订阅者；两个订阅者都收变更", async () => {
    const state = { title: "第一版" };
    const service = makeService({ exec: makeExec(state).exec, intervalMs: 25 });
    const a = makeSubscriber();
    service.subscribe(a.key, a.sink);
    await sleep(50);
    const aAfterFirst = a.pushed.length;
    const b = makeSubscriber();
    service.subscribe(b.key, b.sink);
    assert.equal(b.pushed.length, 1); // 即时拿到当前快照
    assert.equal(b.pushed[0]?.workspaces[0]?.sessions[0]?.title, "第一版");
    assert.equal(a.pushed.length, aAfterFirst); // 只推给新订阅者，没广播
    assert.equal(service.subscriberCount, 2);
    state.title = "第二版";
    await sleep(80);
    assert.equal(a.pushed.at(-1)?.workspaces[0]?.sessions[0]?.title, "第二版"); // 两个都收到变更
    assert.equal(b.pushed.at(-1)?.workspaces[0]?.sessions[0]?.title, "第二版");
    service.stop();
  });

  test("订阅者销毁（页面重载 / 崩溃）：计数归零、停止轮询", async () => {
    const state = { title: "第一版" };
    const service = makeService({ exec: makeExec(state).exec, intervalMs: 25 });
    const a = makeSubscriber();
    const b = makeSubscriber();
    service.subscribe(a.key, a.sink);
    service.subscribe(b.key, b.sink);
    await sleep(50);
    service.unsubscribe(a.key); // a 的 sender destroyed，ipc 层代为退订
    assert.equal(service.subscriberCount, 1);
    service.unsubscribe(b.key);
    assert.equal(service.subscriberCount, 0);
    const bAfter = b.pushed.length;
    state.title = "第二版";
    await sleep(80); // 没有订阅者：不轮询、不推
    assert.equal(b.pushed.length, bAfter);
    service.stop();
  });

  test("retry 立刻同步并重查身份（清 whoami 缓存）", async () => {
    const exec = makeExec({ title: "会话" });
    const service = makeService({ exec: exec.exec });
    await service.list();
    assert.equal(exec.whoamiCalls(), 1);
    await service.list(); // verified 身份已缓存，不再查
    assert.equal(exec.whoamiCalls(), 1);
    const snapshot = await service.retry({ host: "gpubox", dir: "/home/dev/ddpm" });
    assert.equal(exec.whoamiCalls(), 2); // retry 清了缓存：重新同步 + 重查身份
    assert.equal(snapshot?.workspaces[0]?.connection.status, "online");
    service.stop();
  });

  test("内容长时间没变：按心跳间隔补推一次（刷新「上次同步」显示）", async () => {
    const service = makeService({ intervalMs: 20, heartbeatMs: 70 });
    const sub = makeSubscriber();
    service.subscribe(sub.key, sub.sink);
    await sleep(160);
    service.stop();
    assert.ok(sub.pushed.length >= 2, `心跳该补推：${sub.pushed.length}`);
    assert.ok(sub.pushed.length <= 5, `心跳不该变成每次都推：${sub.pushed.length}`);
  });

  test("配置文件被删：推一次 null，list 回 null；配置回来时快照照推", async () => {
    let config: RemoteConfig | null = CONFIG;
    const service = makeService({ loadConfig: () => Promise.resolve(config), intervalMs: 25 });
    const sub = makeSubscriber();
    service.subscribe(sub.key, sub.sink);
    await sleep(50);
    assert.equal(sub.pushed.length, 1);
    config = null;
    await sleep(60);
    assert.deepEqual(sub.pushed.at(-1), null);
    assert.equal(await service.list(), null);
    config = CONFIG; // 配置回来：内容指纹从 null 重建，照推
    await sleep(60);
    assert.equal(sub.pushed.at(-1)?.workspaces[0]?.name, "ddpm");
    service.stop();
  });
});
