import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket, type RawData } from "ws";
import type { SessionMeta, SessionRecord } from "../../shared/session.ts";
import type { HostInfo, PairProveResult, PairStartResult } from "../../shared/mobile.ts";
import { MOBILE_CRYPTO, MOBILE_HOST_FEATURES, MOBILE_PATH, MOBILE_PROTOCOL_VERSION } from "../../shared/mobile.ts";
import {
  boxKeyPairFromRaw,
  boxPrivateKeyFromRaw,
  channelKey,
  generateBoxKeyPair,
  helloKey,
  hostProofOf,
  openFrame,
  openPairingBox,
  pairMessage,
  pairProofOf,
  sealFrame,
  sharedSecret,
} from "./crypto.ts";
import type { HostCrypto } from "./host-keys.ts";
import { MobileCatalog } from "./summaries.ts";
import { MobileServer, admitsUnauthenticated } from "./server.ts";
import { MobileStore } from "./store.ts";
import { MobileTails } from "./tails.ts";
import { MobileSearch } from "./search.ts";
import type { TailReadOptions, TailWindow } from "../session/store.ts";
import { ReplyQueue } from "./replies.ts";
import { MobileTasks } from "./tasks.ts";
import { MobileAttachments } from "./attachments.ts";
import { MobileArtifacts } from "./artifacts.ts";
import { MobileUploads } from "./uploads.ts";
import type { SubmitAgentInput } from "../../shared/agent-ipc.ts";
import type { ProviderDto } from "../../shared/provider.ts";

const SESSION = "0199a0aa-6bb0-7cc0-8000-123456789012";
const HOST = boxKeyPairFromRaw(Buffer.from("77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a", "hex"));
const lite = (code: Buffer, salt: Buffer): Promise<Buffer> => Promise.resolve(createHash("sha256").update(code).update(salt).digest());

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      if (address === null || typeof address === "string") {
        reject(new Error("no test port"));
        return;
      }
      const { port } = address;
      probe.close((error) => (error === undefined ? resolve(port) : reject(error)));
    });
  });
}

/** 一个很小的手机客户端：帧先排队，测试按到达顺序取 */
class Phone {
  readonly socket: WebSocket;
  readonly closed: Promise<void>;
  private readonly frames: Record<string, unknown>[] = [];
  private readonly waiting: ((frame: Record<string, unknown>) => void)[] = [];
  private closeResolve: (() => void) | null = null;

  private constructor(socket: WebSocket) {
    this.socket = socket;
    this.closed = new Promise((resolve) => {
      this.closeResolve = resolve;
    });
    socket.on("message", (data: RawData) => {
      const frame = JSON.parse(data.toString()) as Record<string, unknown>;
      const resolve = this.waiting.shift();
      if (resolve === undefined) this.frames.push(frame);
      else resolve(frame);
    });
    socket.on("close", () => this.closeResolve?.());
  }

  static async open(port: number, attempts = 30, headers?: Record<string, string>): Promise<Phone> {
    let lastError: unknown = null;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        return await new Promise<Phone>((resolve, reject) => {
          const socket = new WebSocket(`ws://127.0.0.1:${port}${MOBILE_PATH}`, headers === undefined ? undefined : { headers });
          socket.once("open", () => resolve(new Phone(socket)));
          socket.once("error", reject);
        });
      } catch (cause) {
        lastError = cause;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  /** 给字符串就原样发（测「帧本身不是 JSON」用），给对象就 JSON 序列化 */
  send(frame: object | string): void {
    this.socket.send(typeof frame === "string" ? frame : JSON.stringify(frame));
  }

  next(): Promise<Record<string, unknown>> {
    const queued = this.frames.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("等手机帧超时")), 2_000);
      this.waiting.push((frame) => {
        clearTimeout(timer);
        resolve(frame);
      });
    });
  }

  /** 等一帧，最多 `timeoutMs`；等不到回 null（不断言「不该有帧」，只把已经到的取走） */
  nextWithin(timeoutMs: number): Promise<Record<string, unknown> | null> {
    const queued = this.frames.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const at = this.waiting.indexOf(waiter);
        if (at >= 0) this.waiting.splice(at, 1);
        resolve(null);
      }, timeoutMs);
      const waiter = (frame: Record<string, unknown>): void => {
        clearTimeout(timer);
        resolve(frame);
      };
      this.waiting.push(waiter);
    });
  }

  close(): void {
    this.socket.terminate();
  }
}

const meta: SessionMeta = {
  id: SESSION,
  title: "手机集成测试",
  titleSource: "auto",
  cwd: "/repo",
  workspaceId: "ws",
  providerId: "zai",
  modelId: "glm-5.3",
  thinkingLevel: "medium",
  piSessionFile: "/data/pi-sessions/a.jsonl",
  pinned: false,
  archived: false,
  recentQueries: [],
  stats: null,
  createdAt: 1,
  updatedAt: Date.now(),
  unread: { at: 2, failed: false },
};

/** 列表的补标出口留个观察口：确认只有成功的 `sessions.start` 调了 `noteStarted` */
class NotingCatalog extends MobileCatalog {
  readonly noted: string[] = [];

  override noteStarted(sessionId: string): void {
    this.noted.push(sessionId);
    super.noteStarted(sessionId);
  }
}

let dir = "";
let server: MobileServer | null = null;
const phones: Phone[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "orbita-mobile-server-"));
});
afterEach(async () => {
  for (const phone of phones.splice(0)) phone.close();
  await server?.stop();
  server = null;
  await rm(dir, { recursive: true, force: true });
});

interface Fixture {
  port: number;
  store: MobileStore;
  catalog: MobileCatalog;
  replies: ReplyQueue;
  /** 手机的话真的交给了 agent 的那几条（文本） */
  submitted: string[];
  /** 手机新建任务开的轮（完整输入） */
  started: SubmitAgentInput[];
  /** 测试自己往清单里补的 meta（模拟 settleFirstTurn 延迟落盘） */
  metas: SessionMeta[];
  /** `noteStarted` 被调用的会话 id */
  noted: string[];
  aborted: string[];
  cleared: string[];
  /** 上传暂存（`uploads.*` 用它） */
  uploads: MobileUploads;
}

/** 一行一条记录、一个窗口 8 条（真实实现按字节，这里是它的等价模型） */
function windowModel(records: Map<string, SessionRecord[]>) {
  return async (id: string, options: TailReadOptions): Promise<TailWindow | null> => {
    const all = records.get(id) ?? [];
    const end = options.endByte ?? all.length;
    const start = Math.max(0, end - 8);
    return { records: all.slice(start, end), start, next: start, end: all.length };
  };
}

const userRecord = (id: string, at: number, text: string): SessionRecord => ({ id, role: "user", timestamp: at, content: [{ type: "text", text }] });
const assistantRecord = (id: string, at: number, text: string): SessionRecord => ({
  id,
  role: "assistant",
  timestamp: at,
  status: "complete",
  stopReason: "stop",
  model: { provider: "p", id: "m" },
  content: [{ type: "text", text }],
});

async function fixture(options: { metas?: SessionMeta[]; records?: Map<string, SessionRecord[]> } = {}): Promise<Fixture> {
  const port = await freePort();
  const store = new MobileStore(dir);
  await store.setBind({ address: "127.0.0.1", port });
  await store.setEnabled(true);
  const submitted: string[] = [];
  const started: SubmitAgentInput[] = [];
  const aborted: string[] = [];
  const cleared: string[] = [];
  const metas = options.metas ?? [meta];
  const catalog = new NotingCatalog({
    listMetas: async () => metas,
    listWorkspaces: async () => [{ id: "ws", name: "测试工作区" }],
    tailRecords: async () => [],
    tailStat: async () => null,
    phaseOf: () => undefined,
    now: () => Date.now(),
  });
  const tailWindow = windowModel(options.records ?? new Map());
  const tails = new MobileTails({ tailWindow, tailStat: async () => null });
  const search = new MobileSearch({
    listMetas: async () => metas,
    listWorkspaces: async () => [{ id: "ws", name: "测试工作区" }],
    tailWindow,
    now: Date.now,
    log: () => undefined,
  });
  let serverRef: MobileServer | null = null;
  const replies = new ReplyQueue(
    {
      readMeta: async (id) => metas.find((entry) => entry.id === id) ?? null,
      submitTurn: async (input) => {
        submitted.push(input.text);
      },
      isRunning: () => false,
    },
    {
      sent: (reply) => serverRef?.notifyReply("reply.sent", reply.source, { requestId: reply.requestId }),
      failed: (reply, _sessionId, error) => serverRef?.notifyReply("reply.failed", reply.source, { requestId: reply.requestId, error }),
    },
  );
  const uploads = new MobileUploads({ rootDir: join(dir, "mobile-uploads") });
  const hostCrypto: HostCrypto = { privateKey: HOST.privateKey, publicRaw: HOST.publicRaw };
  const providers: ProviderDto[] = [
    {
      id: "zai",
      displayName: "Z.ai",
      endpoint: { baseUrl: "https://example.com", api: "openai-completions" },
      auth: { scheme: "none" },
      models: { declared: [{ id: "glm-5.3" }] },
    },
  ];
  const tasks = new MobileTasks({
    listWorkspaces: async () => [{ id: "ws", name: "测试工作区", path: "/repo" }],
    defaultPath: () => "/home/default",
    listMetas: async () => metas,
    readSettings: async () => ({}),
    listProviders: async () => providers,
    submitTurn: async (input) => {
      started.push(input);
    },
    newId: () => "0199a0aa-6bb0-7cc0-8000-0000000000aa",
    log: () => undefined,
  });
  server = new MobileServer({
    store,
    catalog,
    tails,
    search,
    replies,
    tasks,
    attachments: new MobileAttachments({ attachmentsRoot: (id) => join(dir, `${id}.attachments`) }),
    artifacts: new MobileArtifacts({ workbenchPath: (id) => join(dir, "workbenches", id) }),
    uploads,
    isRunning: () => false,
    abort: async (id) => {
      aborted.push(id);
    },
    setUnread: async (id) => {
      cleared.push(id);
    },
    metaChanged: () => undefined,
    hostName: () => "集成测试电脑",
    now: Date.now,
    derivePinKey: lite,
  });
  serverRef = server;
  await server.start(hostCrypto);
  return { port, store, catalog, replies, submitted, started, metas, noted: catalog.noted, aborted, cleared, uploads };
}

/** 一个已经过了握手的手机会话：能发请求、按序号解开电脑的应答与通知 */
interface Authenticated {
  request(n: number, id: number, method: string, params?: object): void;
  /** 发一帧，密文里放调用方给的原文（测形状不对的请求用） */
  sendRaw(n: number, plaintext: string): void;
  /** 下一帧并解开；等不到回 null */
  next(timeoutMs?: number): Promise<{ frame: Record<string, unknown>; body: Record<string, unknown> } | null>;
}

/** 不走完整配对（上面那条用例付过成本了）：直接登记一台设备，然后 hello 进加密段 */
async function openAuthenticated(port: number, store: MobileStore, pnByte: number): Promise<Authenticated> {
  const phone = await Phone.open(port);
  phones.push(phone);
  return authenticate(phone, store, pnByte);
}

/** 给一条刚连上、还没发过东西的连接配上身份：登记一台设备，等 host.hello，发 hello，等握手应答 */
async function authenticate(phone: Phone, store: MobileStore, pnByte: number): Promise<Authenticated> {
  const device = generateBoxKeyPair();
  const deviceId = pnByte.toString(16).padStart(2, "0").repeat(16);
  await store.addDevice({ id: deviceId, name: "已配对", boxPublic: device.publicRaw.toString("base64"), pairedAt: 1, lastSeenAt: null });
  const hostHello = await phone.next();
  const nonce = Buffer.from(hostHello["nonce"] as string, "base64");
  const shared = sharedSecret(boxPrivateKeyFromRaw(device.privateRaw), HOST.publicRaw);
  const kh = helloKey(shared, nonce);
  const pn = Buffer.alloc(32, pnByte);
  phone.send({ v: 1, type: "hello", id: 1, d: deviceId, n: 1, ct: sealFrame(kh, "deviceToHost", 1, deviceId, JSON.stringify({ pn: pn.toString("base64") })).ct });
  // 契约：收到握手应答再发数据帧
  await phone.next();
  const key = channelKey(shared, nonce, pn, deviceId);
  const sendRaw = (n: number, plaintext: string): void => {
    phone.send({ v: 1, n, ct: sealFrame(key, "deviceToHost", n, deviceId, plaintext).ct });
  };
  return {
    sendRaw,
    request: (n, id, method, params) => {
      sendRaw(n, JSON.stringify({ id, method, ...(params === undefined ? {} : { params }) }));
    },
    next: async (timeoutMs = 2_000) => {
      const frame = await phone.nextWithin(timeoutMs);
      if (frame === null) return null;
      const plaintext = openFrame(key, "hostToDevice", frame["n"] as number, deviceId, Buffer.from(frame["ct"] as string, "base64"));
      assert.ok(plaintext);
      return { frame, body: JSON.parse(plaintext) as Record<string, unknown> };
    },
  };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("手机服务：真 WebSocket 走整条协议", () => {
  test("配对 → 双向确认 → hello → 四个口；重放与撤销都断开", async () => {
    const { port, store, submitted, aborted, cleared } = await fixture();
    const book = server?.pairingBook();
    assert.ok(book);
    const offer = await book.create();
    const phone = await Phone.open(port);
    phones.push(phone);
    const hostHello = await phone.next();
    assert.equal(hostHello["type"], "host.hello");
    const nonce = Buffer.from(hostHello["nonce"] as string, "base64");
    assert.equal(nonce.length, 32);

    phone.send({ v: 1, type: "pair.start", id: 1 });
    const startReply = await phone.next();
    assert.equal(startReply["ok"], true);
    const wire = startReply["result"] as PairStartResult;
    assert.equal(wire.offerId, offer.offerId);
    const seed = await openPairingBox(Buffer.from(wire.box, "base64"), Buffer.from(wire.salt, "base64"), Buffer.from(wire.iv, "base64"), offer.code, lite);
    assert.ok(seed);
    const device = generateBoxKeyPair();
    const message = pairMessage({
      offerId: wire.offerId,
      salt: Buffer.from(wire.salt, "base64"),
      iv: Buffer.from(wire.iv, "base64"),
      box: Buffer.from(wire.box, "base64"),
      hostBoxPublic: Buffer.from(wire.hostBoxPublic, "base64"),
      deviceBoxPublic: device.publicRaw,
      deviceName: "集成测试 Pixel",
    });
    phone.send({
      v: 1,
      type: "pair.prove",
      id: 2,
      params: { offerId: wire.offerId, deviceBoxPublic: device.publicRaw.toString("base64"), deviceName: "集成测试 Pixel", proof: pairProofOf(seed, message).toString("base64") },
    });
    const proveReply = await phone.next();
    assert.equal(proveReply["ok"], true);
    const paired = proveReply["result"] as PairProveResult;
    assert.equal((paired.host as HostInfo).name, "集成测试电脑");
    // 能力位：配对完成就知道电脑支不支持这些只读加法（旧手机忽略多余字段）
    assert.deepEqual((paired.host as HostInfo).features, [...MOBILE_HOST_FEATURES]);
    assert.equal(paired.hostProof, hostProofOf(seed, message, paired.deviceId).toString("base64"));

    const shared = sharedSecret(boxPrivateKeyFromRaw(device.privateRaw), HOST.publicRaw);
    const kh = helloKey(shared, nonce);
    const pn = Buffer.alloc(32, 7);
    phone.send({
      v: 1,
      type: "hello",
      id: 3,
      d: paired.deviceId,
      n: 1,
      ct: sealFrame(kh, "deviceToHost", 1, paired.deviceId, JSON.stringify({ pn: pn.toString("base64"), name: "集成测试 Pixel" })).ct,
    });
    const handshake = await phone.next();
    assert.equal(handshake["d"], paired.deviceId);
    const helloPlain = openFrame(kh, "hostToDevice", 1, paired.deviceId, Buffer.from(handshake["ct"] as string, "base64"));
    assert.ok(helloPlain);
    const helloBody = JSON.parse(helloPlain) as { ok: boolean; result: { host: HostInfo } };
    assert.equal(helloBody.ok, true);
    // 每次重连以握手为准：host.features 也在 hello 的应答里
    assert.deepEqual(helloBody.result.host.features, [...MOBILE_HOST_FEATURES]);
    const key = channelKey(shared, nonce, pn, paired.deviceId);

    const request = (n: number, id: number, method: string, params?: object): void => {
      const body = JSON.stringify({ id, method, ...(params === undefined ? {} : { params }) });
      phone.send({ v: 1, n, ct: sealFrame(key, "deviceToHost", n, paired.deviceId, body).ct });
    };
    const response = async (): Promise<{ frame: Record<string, unknown>; body: Record<string, unknown> }> => {
      const frame = await phone.next();
      const plaintext = openFrame(key, "hostToDevice", frame["n"] as number, paired.deviceId, Buffer.from(frame["ct"] as string, "base64"));
      assert.ok(plaintext);
      return { frame, body: JSON.parse(plaintext) as Record<string, unknown> };
    };

    request(1, 10, "ping");
    const pong = await response();
    assert.equal(pong.body["ok"], true);
    assert.equal(typeof (pong.body["result"] as { now: number }).now, "number");

    request(2, 11, "sessions.list");
    const list = await response();
    const listed = (list.body["result"] as { sessions: { id: string; title: string; workspaceName: string }[] }).sessions;
    assert.deepEqual(listed.map((session) => [session.id, session.title, session.workspaceName]), [[SESSION, "手机集成测试", "测试工作区"]]);

    request(3, 12, "reply", { sessionId: SESSION, text: "从手机回一句", requestId: "phone-r1" });
    const queued = await response();
    assert.deepEqual(queued.body["result"], { queued: false, position: 0 });
    const sent = await response();
    assert.equal(sent.body["event"], "reply.sent");
    assert.deepEqual(sent.body["params"], { requestId: "phone-r1" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(submitted, ["从手机回一句"]);

    // 断线重发同一个 requestId：回上次的排队结果，不重复开一轮
    request(4, 13, "reply", { sessionId: SESSION, text: "从手机回一句", requestId: "phone-r1" });
    const duplicate = await response();
    assert.deepEqual(duplicate.body["result"], { queued: false, position: 0 });
    assert.deepEqual(submitted, ["从手机回一句"]);

    request(5, 14, "stop", { sessionId: SESSION });
    const stopped = await response();
    assert.equal(stopped.body["ok"], true);
    assert.deepEqual(aborted, [SESSION]);

    request(6, 15, "unread.clear", { sessionId: SESSION });
    assert.equal((await response()).body["ok"], true);
    assert.deepEqual(cleared, [SESSION]);

    request(7, 16, "tail.load", { sessionId: SESSION });
    const tail = await response();
    assert.deepEqual(tail.body["result"], { entries: [], hasMore: false, rev: 0 });

    await server?.revokeDevice(paired.deviceId);
    await phone.closed;
    assert.equal(await store.device(paired.deviceId), null);
    assert.equal(server?.isConnected(paired.deviceId), false);

    // 撤销之后即使用新 nonce 重新算一个密码学上正确的 hello，设备表没记录也认不了
    const returning = await Phone.open(port);
    phones.push(returning);
    const secondHostHello = await returning.next();
    const secondNonce = Buffer.from(secondHostHello["nonce"] as string, "base64");
    const secondKh = helloKey(shared, secondNonce);
    returning.send({
      v: MOBILE_PROTOCOL_VERSION,
      type: "hello",
      id: 20,
      d: paired.deviceId,
      n: 1,
      ct: sealFrame(secondKh, "deviceToHost", 1, paired.deviceId, JSON.stringify({ pn: Buffer.alloc(32, 8).toString("base64") })).ct,
    });
    await returning.closed;
  });

  test("旧序号重放：直接断连，不再执行一次方法", async () => {
    const { port, store } = await fixture();
    // 完整配对再录一帧的成本上面已经付过；这里用一条真实设备记录，只走 hello 与数据段
    const device = generateBoxKeyPair();
    const deviceId = "0123456789abcdef0123456789abcdef";
    await store.addDevice({ id: deviceId, name: "已配对", boxPublic: device.publicRaw.toString("base64"), pairedAt: 1, lastSeenAt: null });
    const phone = await Phone.open(port);
    phones.push(phone);
    const hostHello = await phone.next();
    const nonce = Buffer.from(hostHello["nonce"] as string, "base64");
    const shared = sharedSecret(boxPrivateKeyFromRaw(device.privateRaw), HOST.publicRaw);
    const kh = helloKey(shared, nonce);
    const pn = Buffer.alloc(32, 3);
    phone.send({ v: 1, type: "hello", id: 1, d: deviceId, n: 1, ct: sealFrame(kh, "deviceToHost", 1, deviceId, JSON.stringify({ pn: pn.toString("base64") })).ct });
    await phone.next();
    const key = channelKey(shared, nonce, pn, deviceId);
    const ping = { v: 1, n: 1, ct: sealFrame(key, "deviceToHost", 1, deviceId, '{"id":1,"method":"ping"}').ct };
    phone.send(ping);
    await phone.next();
    phone.send(ping);
    await phone.closed;
  });

  test("绑定的地址已经不在本机：start 返回时 listening=false，原因立即可见", async () => {
    const { port, store } = await fixture();
    await store.setBind({ address: "192.0.2.1", port });
    await server?.start({ privateKey: HOST.privateKey, publicRaw: HOST.publicRaw });
    const settings = await server?.settings([]);
    assert.equal(settings?.listening, false);
    assert.equal(settings?.message, "这个地址现在不在本机上");
  });

  test("浏览器 Origin 的握手被拒； enabled=false 不起监听", async () => {
    const { port } = await fixture();
    await assert.rejects(
      new Promise((resolve, reject) => {
        const socket = new WebSocket(`ws://127.0.0.1:${port}${MOBILE_PATH}`, { headers: { Origin: "https://evil.example" } });
        socket.once("open", resolve);
        socket.once("error", reject);
      }),
      /403/,
    );
    await server?.stop();
    const disabledStore = new MobileStore(dir);
    await disabledStore.setEnabled(false);
    await disabledStore.setBind({ address: "127.0.0.1", port });
    const disabled = new MobileServer({
      store: disabledStore,
      catalog: new MobileCatalog({ listMetas: async () => [], listWorkspaces: async () => [], tailRecords: async () => [], tailStat: async () => null, phaseOf: () => undefined, now: Date.now }),
      tails: new MobileTails({ tailWindow: async () => null, tailStat: async () => null }),
      search: new MobileSearch({ listMetas: async () => [], listWorkspaces: async () => [], tailWindow: async () => null, now: Date.now }),
      replies: new ReplyQueue({ readMeta: async () => null, submitTurn: async () => undefined, isRunning: () => false }, { sent: () => undefined, failed: () => undefined }),
      tasks: new MobileTasks({
        listWorkspaces: async () => [],
        defaultPath: () => "/home/default",
        listMetas: async () => [],
        readSettings: async () => ({}),
        listProviders: async () => [],
        submitTurn: async () => undefined,
      }),
      attachments: new MobileAttachments({ attachmentsRoot: (id) => join(dir, `${id}.attachments`) }),
      artifacts: new MobileArtifacts({ workbenchPath: (id) => join(dir, "workbenches", id) }),
      uploads: new MobileUploads({ rootDir: join(dir, "mobile-uploads-disabled") }),
      isRunning: () => false,
      abort: async () => undefined,
      setUnread: async () => undefined,
      metaChanged: () => undefined,
      hostName: () => "x",
      now: Date.now,
    });
    server = disabled;
    await disabled.start({ privateKey: HOST.privateKey, publicRaw: HOST.publicRaw });
    assert.equal((await disabled.settings([])).listening, false);
    await assert.rejects(Phone.open(port));
  });
});

describe("准入：四个口只认清单，增量刷新也只认根会话", () => {
  const CHILD = "0199a0aa-6bb0-7cc0-8000-0000000000a1";
  const AUTOMATION = "0199a0aa-6bb0-7cc0-8000-0000000000a2";

  test("子会话与自动化会话各出一个事件之后，tail.load / stop / unread.clear / reply 照样 not_found，观看者收不到它们", async () => {
    const child: SessionMeta = { ...meta, id: CHILD, title: "子会话", parentId: SESSION };
    const automation: SessionMeta = { ...meta, id: AUTOMATION, title: "自动化新开的", automationId: "auto-1" };
    const fx = await fixture({ metas: [meta, child, automation] });
    const session = await openAuthenticated(fx.port, fx.store, 3);

    session.request(1, 1, "sessions.list");
    const list = await session.next();
    assert.deepEqual((list?.body["result"] as { sessions: { id: string }[] }).sessions.map((entry) => entry.id), [SESSION]);
    assert.deepEqual([...fx.catalog.snapshotIds()], [SESSION]);
    session.request(2, 2, "sessions.watch");
    assert.equal((await session.next())?.body["ok"], true);

    // 两条不该点的会话各出一个带 sessionId 的事件：以前增量刷新只查「没归档 + 30 天内」，它们就进了准入集合
    fx.catalog.onAgentEvent({ type: "title", sessionId: CHILD, title: "子会话的新标题" });
    fx.catalog.onAgentEvent({ type: "title", sessionId: AUTOMATION, title: "自动化的新标题" });
    await sleep(600);
    assert.deepEqual([...fx.catalog.snapshotIds()], [SESSION], "增量刷新之后准入集合没有变");

    // 观看清单的手机只收到「第一次全量」（只有根会话），没有那两条
    for (let i = 0; i < 4; i += 1) {
      const pushed = await session.next(200);
      if (pushed === null) break;
      assert.equal(pushed.body["event"], "sessions.changed");
      const payload = pushed.body["params"] as { sessions: { id: string }[]; removed: string[] };
      assert.deepEqual(payload.sessions.map((entry) => entry.id), [SESSION]);
      assert.deepEqual(payload.removed, []);
    }
    assert.equal(await session.next(100), null, "之后没有别的推送");

    // 四个口逐个点它们
    let seq = 3;
    const expectNotFound = async (method: string, params: object): Promise<void> => {
      const id = seq;
      session.request(seq, seq, method, params);
      seq += 1;
      const reply = await session.next();
      assert.equal(reply?.body["id"], id, method);
      assert.equal(reply?.body["ok"], false, `${method} 不该放行`);
      assert.equal((reply?.body["error"] as { code: string }).code, "not_found", method);
    };
    for (const id of [CHILD, AUTOMATION]) {
      await expectNotFound("tail.load", { sessionId: id });
      await expectNotFound("stop", { sessionId: id });
      await expectNotFound("unread.clear", { sessionId: id });
      await expectNotFound("reply", { sessionId: id, text: "从手机塞进去的一句话", requestId: `sneak-${id}` });
      await expectNotFound("attachments.list", { sessionId: id });
      await expectNotFound("attachments.chunk", { sessionId: id, name: "x.png", offset: 0, length: 16 });
      await expectNotFound("artifacts.list", { sessionId: id });
      await expectNotFound("artifacts.chunk", { sessionId: id, name: "plan.md", offset: 0, length: 16 });
    }
    await sleep(50);
    assert.deepEqual(fx.submitted, [], "一句话都没交给 agent");
    assert.deepEqual(fx.aborted, []);
    assert.deepEqual(fx.cleared, []);

    // 根会话出了事件：照常留在准入集合里，口还点得动（tail.load 每秒两次的额度上面用掉了，换一个不限速的口）
    fx.catalog.onAgentEvent({ type: "title", sessionId: SESSION, title: "手机集成测试" });
    await sleep(600);
    assert.deepEqual([...fx.catalog.snapshotIds()], [SESSION]);
    session.request(seq, seq, "unread.clear", { sessionId: SESSION });
    assert.equal((await session.next())?.body["ok"], true);
    assert.deepEqual(fx.cleared, [SESSION]);
  });
});

describe("附件：只看本会话目录，非图片不读", () => {
  test("目录不存在是空列表；列图 + 分片读图；非图片回 unavailable", async () => {
    const fx = await fixture();
    const session = await openAuthenticated(fx.port, fx.store, 4);

    // 先拉一次清单：准入集合从 sessions.list 建起来（与其他口一致）
    session.request(1, 1, "sessions.list");
    assert.equal((await session.next())?.body["ok"], true);

    session.request(2, 2, "attachments.list", { sessionId: SESSION });
    const empty = await session.next();
    assert.equal(empty?.body["ok"], true);
    assert.deepEqual(empty?.body["result"], { attachments: [], truncated: false });

    const root = join(dir, `${SESSION}.attachments`);
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "shot.png"), Buffer.alloc(1024, 7));
    await writeFile(join(root, "notes.txt"), "hello");

    session.request(3, 3, "attachments.list", { sessionId: SESSION });
    const listed = await session.next();
    assert.equal(listed?.body["ok"], true);
    const result = listed?.body["result"] as { attachments: { name: string; kind: string; mime: string | null }[]; truncated: boolean };
    assert.equal(result.truncated, false);
    assert.deepEqual(result.attachments.map((entry) => [entry.name, entry.kind, entry.mime]), [
      ["notes.txt", "file", null],
      ["shot.png", "image", "image/png"],
    ]);

    session.request(4, 4, "attachments.chunk", { sessionId: SESSION, name: "shot.png", offset: 0, length: 1024 });
    const chunk = await session.next();
    assert.equal(chunk?.body["ok"], true);
    const chunkResult = chunk?.body["result"] as { mime: string; size: number; bytes: string; eof: boolean };
    assert.equal(chunkResult.mime, "image/png");
    assert.equal(chunkResult.size, 1024);
    assert.equal(chunkResult.eof, true);
    assert.equal(Buffer.from(chunkResult.bytes, "base64").length, 1024);

    session.request(5, 5, "attachments.chunk", { sessionId: SESSION, name: "notes.txt", offset: 0, length: 16 });
    const text = await session.next();
    assert.equal(text?.body["ok"], false);
    assert.equal((text?.body["error"] as { code: string }).code, "unavailable");
  });
});

describe("产物：只读会话工作台，分片下载任意文件", () => {
  test("空是空列表；列文本产物 + 分片下载；越界与超长取到正确错误", async () => {
    // 新能力位随 hello 广告出去，旧手机不认识就忽略
    assert.ok(MOBILE_HOST_FEATURES.includes("session.artifacts"));
    const fx = await fixture();
    const session = await openAuthenticated(fx.port, fx.store, 6);

    // 先拉一次清单：准入集合从 sessions.list 建起来（与其它口一致）
    session.request(1, 1, "sessions.list");
    assert.equal((await session.next())?.body["ok"], true);

    session.request(2, 2, "artifacts.list", { sessionId: SESSION });
    const empty = await session.next();
    assert.equal(empty?.body["ok"], true);
    assert.deepEqual(empty?.body["result"], { artifacts: [], truncated: false });

    const root = join(dir, "workbenches", SESSION);
    await mkdir(join(root, "plans"), { recursive: true });
    const body = Buffer.from("0123456789abcdef");
    await writeFile(join(root, "report.md"), body);
    await writeFile(join(root, "plans", "plan.md"), "# 计划\n");

    session.request(3, 3, "artifacts.list", { sessionId: SESSION });
    const listed = await session.next();
    assert.equal(listed?.body["ok"], true);
    const result = listed?.body["result"] as { artifacts: { name: string; displayName: string; kind: string; mime: string | null; size: number }[]; truncated: boolean };
    assert.equal(result.truncated, false);
    assert.deepEqual(
      result.artifacts.map((entry) => [entry.name, entry.displayName, entry.kind, entry.mime, entry.size]),
      [
        ["plans/plan.md", "plan.md", "text", "text/markdown", 9],
        ["report.md", "report.md", "text", "text/markdown", 16],
      ],
    );
    // 不下发绝对路径
    for (const entry of result.artifacts) assert.ok(!entry.name.includes(dir), entry.name);

    session.request(4, 4, "artifacts.chunk", { sessionId: SESSION, name: "report.md", offset: 0, length: 8 });
    const first = await session.next();
    assert.equal(first?.body["ok"], true);
    const firstResult = first?.body["result"] as { name: string; mime: string; size: number; offset: number; bytes: string; eof: boolean };
    assert.deepEqual(
      { name: firstResult.name, mime: firstResult.mime, size: firstResult.size, offset: firstResult.offset, eof: firstResult.eof },
      { name: "report.md", mime: "text/markdown", size: 16, offset: 0, eof: false },
    );
    assert.deepEqual(Buffer.from(firstResult.bytes, "base64"), body.subarray(0, 8));

    // offset 越界夹到末尾；一片读完 eof = true
    session.request(5, 5, "artifacts.chunk", { sessionId: SESSION, name: "report.md", offset: 8, length: 1024 });
    const rest = await session.next();
    assert.equal(rest?.body["ok"], true);
    const restResult = rest?.body["result"] as { offset: number; bytes: string; eof: boolean };
    assert.equal(restResult.offset, 8);
    assert.equal(restResult.eof, true);
    assert.deepEqual(Buffer.from(restResult.bytes, "base64"), body.subarray(8));

    // 路径穿越在入站就拒
    session.request(6, 6, "artifacts.chunk", { sessionId: SESSION, name: "../report.md", offset: 0, length: 8 });
    const escape = await session.next();
    assert.equal(escape?.body["ok"], false);
    assert.equal((escape?.body["error"] as { code: string }).code, "bad_request");

    // 一片超过 64 KiB：too_large（入站拦，不进核心也不占限速）
    session.request(7, 7, "artifacts.chunk", { sessionId: SESSION, name: "report.md", offset: 0, length: 65_537 });
    const tooBig = await session.next();
    assert.equal(tooBig?.body["ok"], false);
    assert.equal((tooBig?.body["error"] as { code: string }).code, "too_large");
  });
});

describe("未认证的连接：全局最多 8 条，同一个来源地址最多占 2 条", () => {
  test("同一地址的第三条空连接被 503 挡在 HTTP 握手；过了握手的、关掉了的不再占名额", async () => {
    const { port, store } = await fixture();
    const first = await Phone.open(port);
    phones.push(first);
    const second = await Phone.open(port);
    phones.push(second);
    await second.next(); // host.hello 到了，连接已经记进表
    // 第三、第四条：不重试（Phone.open 默认会重试，名额放出来它就连上了）
    await assert.rejects(Phone.open(port, 1), /503/);
    await assert.rejects(Phone.open(port, 1), /503/);

    // 第一条过了握手，成了已认证设备：不再占未认证名额，第三条空连接进得来
    await authenticate(first, store, 5);
    const third = await Phone.open(port);
    phones.push(third);
    await third.next();
    await assert.rejects(Phone.open(port, 1), /503/);

    // 关掉一条没认证的：名额放出来
    second.close();
    await second.closed;
    const fourth = await Phone.open(port);
    phones.push(fourth);
    await fourth.next();
  });

  test("判据本身：同一地址的第三条被拒时别的地址还有名额；全局 8 条满了谁都进不来", () => {
    const peers = ["10.0.0.1", "10.0.0.1", "10.0.0.2", "10.0.0.2", "10.0.0.3", "10.0.0.3", "10.0.0.4", "10.0.0.4"];
    assert.equal(MOBILE_CRYPTO.maxUnauthenticatedConnections, 8);
    assert.equal(admitsUnauthenticated([], "10.0.0.9"), true);
    assert.equal(admitsUnauthenticated(peers.slice(0, 6), "10.0.0.1"), false, "同一地址已经有两条");
    assert.equal(admitsUnauthenticated(peers.slice(0, 6), "10.0.0.9"), true, "别的地址还有名额");
    assert.equal(admitsUnauthenticated(peers, "10.0.0.9"), false, "全局 8 条满了");
  });
});


describe("握手的 Origin：只有原生客户端能带非空 Origin 进来", () => {
  // 鸿蒙实测带的 Origin：@ohos.net.webSocket 强制携带，清不掉
  const ORIGIN = "http://10.253.103.202";

  /** 不重试：被拒就是被拒，重试只会把「403」拖成别的错 */
  const handshake = (port: number, headers?: Record<string, string>): Promise<Phone> => Phone.open(port, 1, headers);

  test("非空 Origin、没有 x-orbita-client：403（原有关门不变）", async () => {
    const { port } = await fixture();
    await assert.rejects(handshake(port, { Origin: ORIGIN }), /403/);
    await assert.rejects(handshake(port, { Origin: "https://evil.example" }), /403/);
  });

  test("非空 Origin + 别的头值：403——放行的依据只有 harmony 这一个精确值", async () => {
    const { port } = await fixture();
    // 浏览器也能带自定义握手头（例如 fetch/XHR 的预检头），所以「有头就放」等于放开全部 Origin；
    // 这几个反例就是把「只认 harmony」钉死的证据
    await assert.rejects(handshake(port, { Origin: ORIGIN, "x-orbita-client": "other" }), /403/);
    await assert.rejects(handshake(port, { Origin: ORIGIN, "x-orbita-client": "Harmony" }), /403/);
    await assert.rejects(handshake(port, { Origin: ORIGIN, "x-orbita-client": "harmony2" }), /403/);
    await assert.rejects(handshake(port, { Origin: ORIGIN, "x-orbita-client": "" }), /403/);
  });

  test("非空 Origin + x-orbita-client: harmony：握手成功，直接收到 host.hello，协议照常起步", async () => {
    const { port } = await fixture();
    const phone = await handshake(port, { Origin: ORIGIN, "x-orbita-client": "harmony" });
    phones.push(phone);
    const hello = await phone.next();
    assert.equal(hello["type"], "host.hello");
    assert.equal(hello["v"], MOBILE_PROTOCOL_VERSION);
    assert.equal(typeof hello["nonce"], "string");
    assert.equal(Buffer.from(hello["nonce"] as string, "base64").length, MOBILE_CRYPTO.nonceBytes);
  });

  test("没有 Origin：不带任何头仍然连得上（回归）", async () => {
    const { port } = await fixture();
    const phone = await Phone.open(port);
    phones.push(phone);
    const hello = await phone.next();
    assert.equal(hello["type"], "host.hello");
  });

  test("空串 Origin + harmony：仍按「没有 Origin」放行", async () => {
    const { port } = await fixture();
    const phone = await handshake(port, { Origin: "", "x-orbita-client": "harmony" });
    phones.push(phone);
    assert.equal((await phone.next())["type"], "host.hello");
  });
});

describe("契约备注：形状不对的请求带回自己的 id；hello 之后要等握手应答", () => {
  test("形状不对的请求，应答带请求自己的 id（空文本、多带字段、未知方法）；读不出 id 才是 0，连接不断", async () => {
    const { port, store } = await fixture();
    const session = await openAuthenticated(port, store, 6);
    const cases: [string, string, number][] = [
      ["空文本的 reply", JSON.stringify({ id: 41, method: "reply", params: { sessionId: SESSION, text: "   ", requestId: "r" } }), 41],
      ["多带字段", JSON.stringify({ id: 42, method: "ping", params: {}, extra: 1 }), 42],
      ["未知方法", JSON.stringify({ id: 43, method: "nope" }), 43],
      ["请求是个数组（读不出 id）", JSON.stringify([44]), 0],
      ["id 是数字串（读不出 id）", JSON.stringify({ id: "45", method: "ping" }), 0],
      ["id 超出范围（读不出 id）", JSON.stringify({ id: 0x80000000, method: "ping" }), 0],
      ["密文里不是 JSON（读不出 id）", "{not json", 0],
    ];
    let n = 1;
    for (const [label, plaintext, expected] of cases) {
      session.sendRaw(n, plaintext);
      n += 1;
      const reply = await session.next();
      assert.equal(reply?.body["id"], expected, label);
      assert.equal(reply?.body["ok"], false, label);
    }
    // 连接没断：之后一个正常请求照常应答
    session.request(n, 99, "ping");
    assert.equal((await session.next())?.body["id"], 99);

    // 明文段（还没认出设备）：形状不对的 pair.start 也是先回一句带 id 的错误再断
    const stranger = await Phone.open(port);
    phones.push(stranger);
    await stranger.next();
    stranger.send({ v: 1, type: "pair.start", id: 51, params: {}, surprise: true });
    const refused = await stranger.next();
    assert.equal(refused["id"], 51);
    assert.equal(refused["ok"], false);
    await stranger.closed;
    // 帧本身不是 JSON：只能回 0
    const another = await Phone.open(port);
    phones.push(another);
    await another.next();
    another.send("{not json");
    assert.equal((await another.next())["id"], 0);
  });

  test("hello 与第一个数据帧同拍发出：这条连接被断开（契约：收到握手应答再发数据帧）", async () => {
    // 这条用例是给 mobile.ts 里那句契约说明把关的：电脑这头以后要是能容错了，同步改那句话
    const { port, store } = await fixture();
    const device = generateBoxKeyPair();
    const deviceId = "cd".repeat(16);
    await store.addDevice({ id: deviceId, name: "已配对", boxPublic: device.publicRaw.toString("base64"), pairedAt: 1, lastSeenAt: null });
    const phone = await Phone.open(port);
    phones.push(phone);
    const hostHello = await phone.next();
    const nonce = Buffer.from(hostHello["nonce"] as string, "base64");
    const shared = sharedSecret(boxPrivateKeyFromRaw(device.privateRaw), HOST.publicRaw);
    const pn = Buffer.alloc(32, 6);
    // 不等握手应答，同一拍把 hello 和第一个数据帧都发出去
    phone.send({ v: 1, type: "hello", id: 1, d: deviceId, n: 1, ct: sealFrame(helloKey(shared, nonce), "deviceToHost", 1, deviceId, JSON.stringify({ pn: pn.toString("base64") })).ct });
    phone.send({ v: 1, n: 1, ct: sealFrame(channelKey(shared, nonce, pn, deviceId), "deviceToHost", 1, deviceId, '{"id":1,"method":"ping"}').ct });
    const outcome = await Promise.race([phone.closed.then(() => "closed"), sleep(2_000).then(() => "still-open")]);
    assert.equal(outcome, "closed");
    assert.equal(server?.isConnected(deviceId), false);
  });
});

/** 发一个请求并等它自己的应答：先到的 reply.sent / reply.failed 通知跳过 */
async function ask(session: Authenticated, seq: { n: number }, method: string, params?: object): Promise<Record<string, unknown>> {
  seq.n += 1;
  const id = seq.n;
  session.request(seq.n, id, method, params);
  for (let i = 0; i < 12; i += 1) {
    const frame = await session.next();
    assert.ok(frame !== null, `${method} 等应答超时`);
    if (frame.body["id"] === id) return frame.body;
  }
  throw new Error(`${method} 没等到 id=${id} 的应答`);
}

describe("reply.cancel 与 tail.anchor", () => {
  test("排队项撤回、重复撤回、在飞 conflict、跨设备 unauthorized、墓碑阻止同 id 重放、dispose unavailable", async () => {
    const fx = await fixture();
    const a = await openAuthenticated(fx.port, fx.store, 3);
    const b = await openAuthenticated(fx.port, fx.store, 10);
    const seqA = { n: 0 };
    const seqB = { n: 0 };

    // 准入清单先得拉一次（catalog 的 snapshotIds 由 sessions.list 建）
    await ask(a, seqA, "sessions.list");

    // 会话不在清单里：与 reply / tail.load / stop 同一道准入
    const unknown = await ask(a, seqA, "reply.cancel", { sessionId: "0199a0aa-6bb0-7cc0-8000-999999999999", requestId: "x" });
    assert.equal(unknown["ok"], false);
    assert.equal((unknown["error"] as { code: string }).code, "not_found");

    // A 回一句（空闲直发，停在飞槽里），再回一句排队；B 也排一句
    const first = await ask(a, seqA, "reply", { sessionId: SESSION, text: "第一条", requestId: "a-r1" });
    assert.deepEqual(first["result"], { queued: false, position: 0 });
    const second = await ask(a, seqA, "reply", { sessionId: SESSION, text: "第二条", requestId: "a-r2" });
    assert.deepEqual(second["result"], { queued: true, position: 1 });
    const other = await ask(b, seqB, "reply", { sessionId: SESSION, text: "另一台的", requestId: "b-r1" });
    assert.deepEqual(other["result"], { queued: true, position: 2 });

    // 只撤自己的：A 撤 B 的那条 → unauthorized
    const foreign = await ask(a, seqA, "reply.cancel", { sessionId: SESSION, requestId: "b-r1" });
    assert.equal(foreign["ok"], false);
    assert.equal((foreign["error"] as { code: string }).code, "unauthorized");

    // 排队的那一条撤得掉；重复撤回回 {cancelled:false}，都不是错误
    const cancelled = await ask(a, seqA, "reply.cancel", { sessionId: SESSION, requestId: "a-r2" });
    assert.deepEqual(cancelled["result"], { cancelled: true });
    const again = await ask(a, seqA, "reply.cancel", { sessionId: SESSION, requestId: "a-r2" });
    assert.deepEqual(again["result"], { cancelled: false });

    // 已经交给 agent 的那一条撤不回
    const inFlight = await ask(a, seqA, "reply.cancel", { sessionId: SESSION, requestId: "a-r1" });
    assert.equal(inFlight["ok"], false);
    assert.equal((inFlight["error"] as { code: string }).code, "conflict");

    // 墓碑：同一 requestId 再 reply 回 conflict，不重新排队；换新 id 正常排队（排在 B 那条之后）
    const replay = await ask(a, seqA, "reply", { sessionId: SESSION, text: "第二条", requestId: "a-r2" });
    assert.equal(replay["ok"], false);
    assert.equal((replay["error"] as { code: string }).code, "conflict");
    await sleep(10);
    assert.deepEqual(fx.submitted, ["第一条"], "撤回的那条和重放的都没交给 agent");

    const fresh = await ask(a, seqA, "reply", { sessionId: SESSION, text: "第三条", requestId: "a-r3" });
    assert.deepEqual(fresh["result"], { queued: true, position: 2 });

    // B 自己撤得掉
    const bOwn = await ask(b, seqB, "reply.cancel", { sessionId: SESSION, requestId: "b-r1" });
    assert.deepEqual(bOwn["result"], { cancelled: true });

    // 主机退出（队列已 dispose）：unavailable
    fx.replies.cancelAll({ code: "unavailable", message: "电脑要退出了" });
    const disposed = await ask(a, seqA, "reply.cancel", { sessionId: SESSION, requestId: "a-r3" });
    assert.equal(disposed["ok"], false);
    assert.equal((disposed["error"] as { code: string }).code, "unavailable");
  });

  test("tail.load 的 anchor 找不到回 not_found；before 与 anchor 同时给在 wire 层就拒（带回请求自己的 id）", async () => {
    const fx = await fixture();
    const session = await openAuthenticated(fx.port, fx.store, 7);
    // 准入清单先拉一次（catalog 的 snapshotIds 由 sessions.list 建）
    session.request(1, 100, "sessions.list");
    assert.equal((await session.next())?.body["ok"], true);

    // 桩里的 tailWindow 恒为空：任何锚点都找不到
    session.request(2, 1, "tail.load", { sessionId: SESSION, anchor: "missing" });
    const missed = await session.next();
    assert.equal(missed?.body["id"], 1);
    assert.equal(missed?.body["ok"], false);
    assert.equal((missed?.body["error"] as { code: string }).code, "not_found");
    assert.match((missed?.body["error"] as { message: string }).message, /不在最近可读范围/);

    session.request(3, 2, "tail.load", { sessionId: SESSION, before: "a", anchor: "b" });
    const both = await session.next();
    assert.equal(both?.body["id"], 2);
    assert.equal(both?.body["ok"], false);
    assert.equal((both?.body["error"] as { code: string }).code, "bad_request");

    // 连接不断：普通尾页照常（tail.load 每秒两次的额度上面用掉了，等一秒再问）
    await sleep(1_050);
    session.request(4, 3, "tail.load", { sessionId: SESSION });
    const plain = await session.next();
    assert.deepEqual(plain?.body["result"], { entries: [], hasMore: false, rev: 0 });
  });
});

describe("sessions.search 走整条协议", () => {
  const OTHER = "0199a0aa-6bb0-7cc0-8000-0000000000b1";

  test("标题命中 + 正文命中 + 分页；应答只带片段，不塞整份转录", async () => {
    const at = Date.now();
    const fx = await fixture({
      metas: [
        { ...meta, title: "协议 设计", updatedAt: at },
        { ...meta, id: OTHER, title: "协议 别的会话", updatedAt: at - 1_000 },
      ],
      records: new Map<string, SessionRecord[]>([
        [SESSION, [userRecord("u1", at - 3, "协议 的正文"), assistantRecord("a1", at - 2, "讲协议的答复")]],
        [OTHER, [assistantRecord("b1", at - 1_000, `协议 ${"甲".repeat(30_000)} 秘密尾巴`)]],
      ]),
    });
    const phone = await openAuthenticated(fx.port, fx.store, 3);
    const seq = { n: 0 };

    const first = await ask(phone, seq, "sessions.search", { query: "协议", limit: 1 });
    assert.equal(first["ok"], true);
    const page1 = first["result"] as {
      hits: { sessionId: string; titleMatch: boolean; matches: { entryId: string; snippet: string }[]; partial: boolean }[];
      cursor: string | null;
      truncated: boolean;
      partialSessions: number;
    };
    assert.deepEqual(page1.hits.map((hit) => hit.sessionId), [SESSION]);
    assert.equal(page1.hits[0]?.titleMatch, true);
    assert.deepEqual(page1.hits[0]?.matches.map((match) => match.entryId), ["a1", "u1"]);
    assert.equal(page1.truncated, false);
    assert.equal(page1.partialSessions, 0);
    assert.ok(page1.cursor !== null);

    const second = await ask(phone, seq, "sessions.search", { query: "协议", limit: 1, cursor: page1.cursor });
    assert.equal(second["ok"], true);
    const page2 = second["result"] as typeof page1;
    assert.deepEqual(page2.hits.map((hit) => hit.sessionId), [OTHER]);
    assert.equal(page2.cursor, null);
    const snippet = page2.hits[0]?.matches[0]?.snippet ?? "";
    assert.ok(snippet.includes("协议"));
    assert.equal([...snippet].length <= 160, true);
    // 应答里只有片段：30 KB 的正文没有被塞进这一帧
    const plaintext = JSON.stringify(second);
    assert.equal(plaintext.includes("秘密尾巴"), false);
    assert.ok(plaintext.length < 4_000, `应答 ${plaintext.length} 字节，超了`);
  });

  test("限速：每设备每分钟 6 次，第 7 次 busy；单字查询在 wire 层就拒", async () => {
    const fx = await fixture();
    const phone = await openAuthenticated(fx.port, fx.store, 3);
    const seq = { n: 0 };
    const oneChar = await ask(phone, seq, "sessions.search", { query: "协" });
    assert.equal(oneChar["ok"], false);
    assert.equal((oneChar["error"] as { code: string }).code, "bad_request");
    for (let i = 0; i < 6; i += 1) {
      const reply = await ask(phone, seq, "sessions.search", { query: `协议${i}` });
      assert.equal(reply["ok"], true, `第 ${i + 1} 次搜索`);
    }
    const seventh = await ask(phone, seq, "sessions.search", { query: "协议" });
    assert.equal(seventh["ok"], false);
    assert.equal((seventh["error"] as { code: string }).code, "busy");
  });
});

describe("新建任务走整条协议", () => {
  test("workspaces.list 只给 id 与名字；sessions.start 按默认工作区与模型开根会话，同一 requestId 重发不重复建", async () => {
    const fx = await fixture();
    const phone = await openAuthenticated(fx.port, fx.store, 5);
    const seq = { n: 0 };

    const list = await ask(phone, seq, "workspaces.list");
    assert.deepEqual(list["result"], { workspaces: [{ id: "ws", name: "测试工作区" }] });

    const first = await ask(phone, seq, "sessions.start", { text: "第一句话\n第二行", requestId: "s-1" });
    assert.deepEqual(first["result"], { sessionId: "0199a0aa-6bb0-7cc0-8000-0000000000aa" });
    assert.equal(fx.started.length, 1);
    const input = fx.started[0];
    assert.equal(input?.cwd, "/repo");
    assert.equal(input?.workspaceId, "ws");
    assert.equal(input?.resume, null);
    assert.equal(input?.providerId, "zai");
    assert.equal(input?.modelId, "glm-5.3");
    assert.equal(input?.thinkingLevel, "medium");
    assert.equal(input?.text, "第一句话\n第二行");

    // 断线重发同一个 requestId：回同一个 sessionId，不再开第二轮
    const again = await ask(phone, seq, "sessions.start", { text: "第一句话\n第二行", requestId: "s-1" });
    assert.deepEqual(again["result"], first["result"]);
    assert.equal(fx.started.length, 1);

    // 工作区不在了：not_found，不开轮
    const missing = await ask(phone, seq, "sessions.start", { text: "你好", requestId: "s-2", workspaceId: "nope" });
    assert.equal(missing["ok"], false);
    assert.equal((missing["error"] as { code: string }).code, "not_found");
    assert.equal(fx.started.length, 1);
  });

  test("限速：每设备每分钟 6 条，第 7 条 busy", async () => {
    const fx = await fixture();
    const phone = await openAuthenticated(fx.port, fx.store, 7);
    const seq = { n: 0 };
    for (let i = 0; i < 6; i += 1) {
      const reply = await ask(phone, seq, "sessions.start", { text: `第 ${i + 1} 条`, requestId: `r-${i}` });
      assert.equal(reply["ok"], true, `第 ${i + 1} 条`);
    }
    const seventh = await ask(phone, seq, "sessions.start", { text: "第七条", requestId: "r-6" });
    assert.equal(seventh["ok"], false);
    assert.equal((seventh["error"] as { code: string }).code, "busy");
    assert.equal(fx.started.length, 6);
  });
});

describe("首轮带附件：uploads.create → uploads.chunk → sessions.start(uploadIds)", () => {
  test("图片与文件都进 submitTurn；成功后暂存丢弃；claim 失败 not_found 不开轮", async () => {
    // 能力位就是 host advertise 的那一份：新方法在场时手机才显示「添加附件」
    assert.ok(MOBILE_HOST_FEATURES.includes("attachments.upload"));
    const fx = await fixture();
    const phone = await openAuthenticated(fx.port, fx.store, 9);
    const seq = { n: 0 };

    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const image = await ask(phone, seq, "uploads.create", { name: "shot.png", mime: "image/png", size: png.length });
    assert.equal(image["ok"], true);
    const imageId = (image["result"] as { uploadId: string }).uploadId;
    assert.match(imageId, /^[0-9a-f]{32}$/);
    const imageChunk = await ask(phone, seq, "uploads.chunk", { uploadId: imageId, offset: 0, bytes: png.toString("base64") });
    assert.deepEqual(imageChunk["result"], { received: png.length });

    const fileId = ((await ask(phone, seq, "uploads.create", { name: "notes.txt", mime: "text/plain", size: 5 }))["result"] as { uploadId: string }).uploadId;
    const fileChunk = await ask(phone, seq, "uploads.chunk", { uploadId: fileId, offset: 0, bytes: Buffer.from("hello").toString("base64") });
    assert.deepEqual(fileChunk["result"], { received: 5 });

    // 正文为空也行：只发附件同样是一句完整的话
    const started = await ask(phone, seq, "sessions.start", { text: "", requestId: "up-1", uploadIds: [imageId, fileId] });
    assert.equal(started["ok"], true);
    assert.equal(fx.started.length, 1);
    const input = fx.started[0];
    assert.equal(input?.text, "");
    assert.deepEqual(input?.images, [{ type: "image", data: png.toString("base64"), mimeType: "image/png" }]);
    assert.deepEqual(input?.files, [
      { path: join(dir, "mobile-uploads", fileId, "notes.txt"), name: "notes.txt", kind: "file", origin: "external" },
    ]);
    // 开轮成功之后暂存丢掉
    assert.equal(fx.uploads.pendingCount, 0);

    // 不存在的 uploadId：claim 失败 not_found，不开轮、不落去重表
    const missing = await ask(phone, seq, "sessions.start", { text: "你好", requestId: "up-2", uploadIds: ["0".repeat(32)] });
    assert.equal(missing["ok"], false);
    assert.equal((missing["error"] as { code: string }).code, "not_found");
    assert.equal(fx.started.length, 1);
  });

  test("没传完 / 跨设备的上传不能 claim：bad_request / not_found", async () => {
    const fx = await fixture();
    const phone = await openAuthenticated(fx.port, fx.store, 11);
    const other = await openAuthenticated(fx.port, fx.store, 12);
    const seq = { n: 0 };
    const otherSeq = { n: 0 };

    const created = await ask(phone, seq, "uploads.create", { name: "a.bin", mime: "application/octet-stream", size: 4 });
    const id = (created["result"] as { uploadId: string }).uploadId;
    await ask(phone, seq, "uploads.chunk", { uploadId: id, offset: 0, bytes: Buffer.from("ab").toString("base64") });

    const incomplete = await ask(phone, seq, "sessions.start", { text: "x", requestId: "u-1", uploadIds: [id] });
    assert.equal(incomplete["ok"], false);
    assert.equal((incomplete["error"] as { code: string }).code, "bad_request");

    const foreign = await ask(other, otherSeq, "sessions.start", { text: "x", requestId: "u-2", uploadIds: [id] });
    assert.equal(foreign["ok"], false);
    assert.equal((foreign["error"] as { code: string }).code, "not_found");
    assert.equal(fx.started.length, 0);
  });
});
