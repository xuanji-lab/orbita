/**
 * 弱网下的连接行为：假时钟 + 假网络，对端用**真的电脑侧信道**（`SecureChannel`）。
 *
 * 复现的弱网（手机 ↔ DERP 中继 ↔ 电脑）：
 * - 下行按字节限速：tail.load 的大应答（线上约 120 KB）要传二十来秒，ping 应答排在它后面
 *   （TCP 队头阻塞）——只认 ping 应答的活性判定会把「慢」误判成「死」，断开重连又重拉大帧，恶性循环；
 * - 下行整体静默（半开连接）：任何帧都到不了——这种才该判死重连；
 * - 每一帧都要好几秒：慢握手不该被握手超时打死。
 *
 * 时钟与网络全部用 `mock.timers` 驱动，测试里的「秒」都是假时钟的秒。
 */
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import type { ClearReply, HelloResult } from "../../../src/shared/mobile.ts";
import { MOBILE_PROTOCOL_VERSION } from "../../../src/shared/mobile.ts";
import { SecureChannel } from "../../../src/main/mobile/channel.ts";
import { boxKeyPairFromRaw, generateBoxKeyPair } from "../../../src/main/mobile/crypto.ts";
import { HostLink, type LinkStatus } from "./link.ts";
import type { Credentials } from "./pair.ts";
import type { SocketFactory, SocketLike } from "./socket.ts";

const HOST_KEYS = generateBoxKeyPair();
const HOST_PRIVATE = boxKeyPairFromRaw(HOST_KEYS.privateRaw).privateKey;
const DEVICE_KEYS = generateBoxKeyPair();

const CREDENTIALS: Credentials = {
  address: "100.64.0.1",
  port: 47620,
  deviceId: "0123456789abcdef0123456789abcdef",
  devicePrivate: Buffer.from(DEVICE_KEYS.privateRaw).toString("base64"),
  hostPublic: Buffer.from(HOST_KEYS.publicRaw).toString("base64"),
  hostName: "测试电脑",
  pairedAt: 0,
};

/** 大应答的明文正文：线上帧 ≈ (90 KB + 开销) × 4/3 ≈ 120 KB，贴满一页 tail.load 的上限 */
const BIG_TEXT = "x".repeat(90 * 1024);

/** 下行方向的网络状况（上行都是小帧，按瞬时到达算） */
interface DownlinkKnobs {
  /** 字节/秒；Infinity = 不限速 */
  rateBps: number;
  /** 每帧额外延迟（慢握手用） */
  extraDelayMs: number;
  /** 下行全丢且不给 close 事件（半开连接） */
  dead: boolean;
}

/** 假的对端：一条连接一个 SecureChannel，只实现握手 + ping + tail.load */
class FakeHost {
  private readonly channel = new SecureChannel(HOST_PRIVATE);
  private readonly net: FakeNetwork;

  constructor(net: FakeNetwork) {
    this.net = net;
  }

  onConnect(): void {
    this.downlink(JSON.stringify(this.channel.hostHello()));
  }

  onUplink(text: string): void {
    let frame: unknown;
    try {
      frame = JSON.parse(text);
    } catch {
      return;
    }
    const record = frame as Record<string, unknown>;
    if (record["type"] === "hello") {
      const body = this.channel.acceptHello(record as never, { id: CREDENTIALS.deviceId, boxPublic: Buffer.from(DEVICE_KEYS.publicRaw) });
      if (body === null) return;
      const reply: ClearReply<HelloResult> = {
        v: MOBILE_PROTOCOL_VERSION,
        id: record["id"] as number,
        ok: true,
        result: { host: { name: "测试电脑", protocol: 1 }, protocol: MOBILE_PROTOCOL_VERSION },
      };
      this.downlink(JSON.stringify(this.channel.sealHandshakeReply(reply, CREDENTIALS.deviceId)));
      return;
    }
    const plain = this.channel.openInbound(record as never);
    if (plain === null) return;
    const request = JSON.parse(plain) as { id: number; method: string };
    if (request.method === "ping") {
      this.downlink(JSON.stringify(this.channel.sealOutbound(JSON.stringify({ id: request.id, ok: true, result: { now: 0 } }))));
      return;
    }
    if (request.method === "tail.load") {
      const result = { entries: [{ id: "e1", text: BIG_TEXT }], hasMore: false, rev: 1 };
      this.downlink(JSON.stringify(this.channel.sealOutbound(JSON.stringify({ id: request.id, ok: true, result }))));
    }
  }

  private downlink(text: string): void {
    this.net.deliverDownlink(text);
  }
}

/** 假网络：下行按限速 + 队头阻塞投递（一帧传完才轮到下一帧），上行瞬时 */
class FakeNetwork {
  private busyUntil = 0;
  private socket: FakePhoneSocket | null = null;

  readonly knobs: DownlinkKnobs;

  constructor(knobs: DownlinkKnobs) {
    this.knobs = knobs;
  }

  readonly factory: SocketFactory = () => {
    const socket = new FakePhoneSocket(this);
    this.socket = socket;
    const host = new FakeHost(this);
    this.host = host;
    // 真 WebSocket 的 onopen 总是异步的
    setTimeout(() => {
      socket.readyState = 1;
      socket.onopen?.({});
      host.onConnect();
    }, 0);
    return socket;
  };

  uplink(text: string): void {
    this.host?.onUplink(text);
  }

  private host: FakeHost | null = null;

  deliverDownlink(text: string): void {
    if (this.knobs.dead) return; // 半开：帧丢了，连接看起来还在
    const now = Date.now();
    const bytes = text.length;
    const duration = this.knobs.rateBps === Infinity ? 0 : (bytes / this.knobs.rateBps) * 1000;
    const start = Math.max(now, this.busyUntil);
    const at = start + duration + this.knobs.extraDelayMs;
    this.busyUntil = at;
    const socket = this.socket;
    setTimeout(() => socket?.deliver(text), Math.max(0, at - now));
  }
}

class FakePhoneSocket implements SocketLike {
  readyState = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  private closed = false;
  private readonly net: FakeNetwork;

  constructor(net: FakeNetwork) {
    this.net = net;
  }

  send(data: string): void {
    this.net.uplink(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }

  deliver(text: string): void {
    if (this.closed) return;
    this.onmessage?.({ data: text });
  }
}

/** 推进假时钟并排空微任务（setImmediate 不在 mock 名单里，用它让 promise 链跑完）。
 *  切成 50 毫秒的小片：一次 tick 一大段会把「帧到达 → promise 续体 → 发下一帧」的因果链压垮
 * （续体只在 tick 返回后跑）；50 毫秒的失真相对 10 秒以上的窗口可以忽略 */
async function run(ms: number): Promise<void> {
  let left = ms;
  while (left > 0) {
    const slice = Math.min(50, left);
    mock.timers.tick(slice);
    await new Promise<void>((resolve) => setImmediate(resolve));
    left -= slice;
  }
  await new Promise<void>((resolve) => setImmediate(resolve));
}

interface Rig {
  link: HostLink;
  net: FakeNetwork;
  statuses: LinkStatus[];
}

function makeRig(knobs: DownlinkKnobs): Rig {
  const net = new FakeNetwork(knobs);
  const statuses: LinkStatus[] = [];
  const link = new HostLink({
    credentials: CREDENTIALS,
    socketFactory: net.factory,
    deviceName: null,
    now: () => Date.now(),
    onStatus: (status) => statuses.push(status),
    onNotification: () => {},
    onOpen: () => {},
  });
  return { link, net, statuses };
}

describe("弱网下的 HostLink", () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000_000 });
  });
  afterEach(() => {
    mock.timers.reset();
  });

  test("大帧在途（约 120 KB、20 秒传完）时 ping 应答排在它后面：不许判死断开", async () => {
    const rig = makeRig({ rateBps: 6_000, extraDelayMs: 0, dead: false });
    rig.link.start();
    await run(2_000);
    assert.equal(rig.link.status.kind, "open", "先连上");

    // 连上约 22 秒后要一页尾部：应答是大帧，要传约 20 秒；25 秒时的 ping 应答排在它后面
    await run(20_000);
    const tail = rig.link.request("tail.load", { sessionId: "s" });
    await run(26_000);

    assert.equal(rig.link.status.kind, "open", "大帧在途期间不许断开（慢不是死）");
    const page = (await tail) as { entries: unknown[] };
    assert.equal(page.entries.length, 1, "大帧最终送到了");
    rig.link.stop();
  });

  test("下行彻底静默（半开连接）：仍然判死、断开重连", async () => {
    const rig = makeRig({ rateBps: Infinity, extraDelayMs: 0, dead: false });
    rig.link.start();
    await run(2_000);
    assert.equal(rig.link.status.kind, "open");
    rig.net.knobs.dead = true;

    await run(45_000);
    assert.equal(rig.link.status.kind, "open", "静默不到一分钟时还在容忍窗内");
    await run(50_000);
    assert.notEqual(rig.link.status.kind, "open", "持续静默要判死并进入重连");
    rig.link.stop();
  });

  test("慢握手：每一帧都要 12 秒，仍能连上", async () => {
    const rig = makeRig({ rateBps: Infinity, extraDelayMs: 12_000, dead: false });
    rig.link.start();
    await run(30_000);
    assert.equal(rig.link.status.kind, "open", "慢网络不该被握手超时打死");
    rig.link.stop();
  });
});
