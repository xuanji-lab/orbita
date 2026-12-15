import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BRIDGE_INFO_FILE,
  COMPUTER_USE_CMD_DIR,
  COMPUTER_USE_DEFAULT_ALLOWED_APPS,
  COMPUTER_USE_DEFAULT_ALLOW_NETWORK,
  safeBrowserSessionId,
  type SandboxStatus,
} from "../../shared/computer-use.ts";
import { parseBridgeInfo, waitForBridgeInfo } from "./bridge-ready.ts";
import { type SandboxProcessInfo } from "./process-list.ts";
import {
  COMPUTER_USE_GUEST_APP_EXE,
  renderWsbXml,
  SandboxController,
  WSB_CAPABILITIES,
  type SandboxDeps,
  type SandboxProcess,
} from "./sandbox.ts";
import { setComputerUseUiLanguage } from "./ui-language.ts";
import type { WsbInstance } from "./wsb-cli.ts";

// ── 假沙箱进程：只实现状态机用到的 on / kill，exit / error 由测试手动发射 ─────────

class FakeSandboxProcess implements SandboxProcess {
  killed = false;
  /** 进程 id（升级杀 `killTreeByPid` 认它） */
  readonly pid = 4242;
  /** 退出码：null = 还在跑（Node 的 ChildProcess 语义）；emitExit 会把它写上 */
  exitCode: number | null = null;
  /** kill() 被调了几次——「升级时是不是真的又打了一次」看它 */
  killCount = 0;
  private readonly exitListeners: Array<(code: number | null) => void> = [];
  private readonly errorListeners: Array<(error: Error) => void> = [];

  on(event: "exit", listener: (code: number | null) => void): void;
  on(event: "error", listener: (error: Error) => void): void;
  on(event: "exit" | "error", listener: ((code: number | null) => void) | ((error: Error) => void)): void {
    if (event === "exit") this.exitListeners.push(listener as (code: number | null) => void);
    else this.errorListeners.push(listener as (error: Error) => void);
  }

  kill(): boolean {
    this.killed = true;
    this.killCount += 1;
    return true;
  }

  emitExit(code: number | null): void {
    this.exitCode = code ?? 0;
    for (const listener of this.exitListeners) listener(code);
  }

  emitError(error: Error): void {
    for (const listener of this.errorListeners) listener(error);
  }
}

// ── 测试脚手架 ──────────────────────────────────────────────────────────

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 轮询到条件成立。**不要用固定 sleep 等状态机**：全量跑时多 worker 并发，50ms 可能在
 * 被测代码挂上定时器之前就用完（2026-10-27：同树连跑 4 次 fail 1/3/0/2，单文件 5/5 全绿）。
 */
async function waitFor<T>(
  read: () => T | null,
  options: number | { timeoutMs?: number; intervalMs?: number; what?: string } = 2_000,
): Promise<T> {
  const timeoutMs = typeof options === "number" ? options : (options.timeoutMs ?? 2_000);
  const intervalMs = typeof options === "number" ? 10 : (options.intervalMs ?? 10);
  const what = typeof options === "number" ? undefined : options.what;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== null) return value;
    if (Date.now() > deadline) throw new Error(`waitFor 超时${what === undefined ? "" : `：${what}`}`);
    await sleep(intervalMs);
  }
}

type BridgeReq = {
  seq: number;
  command: string;
  maxWidth?: number;
  hwnd?: number;
  title?: string;
  maxItems?: number;
  /** 2026-11-14：ref 从位置序号改成带代次的不透明 token（`g12:r3`），见 shared/computer-use.ts */
  ref?: string;
  name?: string;
  /** uia-list 的 diff 参数：只回与这一代相比的变化（缺省 = 全量） */
  since?: number;
  action?: string;
  value?: string;
  timeoutMs?: number;
};
type BridgeAnswer = { resp: Record<string, unknown>; jpg?: Buffer };
/** null = 装死不应答（模拟死桥；req 文件留着不删，与真桥死亡时的现场一致） */
type Responder = (req: BridgeReq) => BridgeAnswer | null;

interface Harness {
  controller: SandboxController;
  dir: string;
  spawned: FakeSandboxProcess[];
  spawnedWsb: string[];
  events: SandboxStatus[];
  /**
   * 模拟桥上线：写 bridge.json 通告 + 启动命令应答器。
   * respond 缺省 = 只答 ping（状态机测试够用）；截图测试传自己的 handler（记得也要答 ping）；
   * respond 传 null = 通告了但命令通道装死（验 ping 超时路径）。
   */
  announceBridge(options?: { delayMs?: number; respond?: Responder | null }): void;
  /** 已应答的请求记录 */
  requests: BridgeReq[];
  /** 控制器写过的日志（收尾链的「痕迹」就在这里面） */
  logs: string[];
  /** close() 后置位，命令应答器循环据此退出（不然 node --test 被永续循环拖着不退出） */
  closed: boolean;
  close(): Promise<void>;
}

async function makeHarness(overrides: Partial<SandboxDeps> = {}): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), "orbita-computer-use-"));
  const harness: Harness = {
    controller: null as unknown as SandboxController,
    dir,
    spawned: [],
    spawnedWsb: [],
    events: [],
    requests: [],
    logs: [],
    closed: false,
    announceBridge: (options = {}) => {
      const delayMs = options.delayMs ?? 30;
      const respond: Responder | null | undefined = options.respond;
      void (async () => {
        await sleep(delayMs);
        const outDir = join(dir, "out");
        // start() 里 out 目录是异步建的，撞 ENOENT 就等下一轮（模拟真实时序抖动）
        for (let attempt = 0; attempt < 50; attempt += 1) {
          try {
            await mkdir(outDir, { recursive: true });
            await writeFile(join(outDir, BRIDGE_INFO_FILE), JSON.stringify({ version: "test", pid: 42 }), "utf8");
            break;
          } catch {
            await sleep(10);
          }
        }
        // respond === null 表示「通告了但命令通道不通」（ping 超时路径）
        if (respond === null) return;
        const handler: Responder = respond ?? ((req) => (req.command === "ping" ? { resp: { ok: true } } : null));
        const cmdDir = join(outDir, COMPUTER_USE_CMD_DIR);
        while (!harness.closed) {
          try {
            const files = (await readdir(cmdDir)).filter((f) => f.endsWith(".req.json")).sort();
            for (const file of files) {
              const baseName = file.slice(0, -".req.json".length);
              const req = JSON.parse(await readFile(join(cmdDir, file), "utf8")) as BridgeReq;
              harness.requests.push(req);
              const answer = handler(req);
              if (answer === null) continue; // 装死：不回 resp、不删 req
              const { resp, jpg } = answer;
              if (jpg !== undefined) await writeFile(join(cmdDir, `${baseName}.jpg`), jpg);
              await writeFile(join(cmdDir, `${baseName}.resp.json`), JSON.stringify(resp), "utf8");
              await rm(join(cmdDir, file), { force: true });
            }
          } catch {
            // 目录还没建 / 同步抖动，下一轮
          }
          await sleep(20);
        }
      })();
    },
    close: async () => {
      harness.closed = true;
      harness.controller.dispose();
      // Windows 上杀软 / 索引器会瞬时锁住新建的 .wsb，rm 偶发 ENOTEMPTY，退避重试几下
      for (let attempt = 0; ; attempt += 1) {
        try {
          await rm(dir, { recursive: true, force: true });
          return;
        } catch (error) {
          if (attempt >= 4) throw error;
          await sleep(50 * (attempt + 1));
        }
      }
    },
  };
  harness.controller = new SandboxController({
    // 状态机测试模拟的是 Windows 环境（bridgeDir / sandboxExePath 都是 C:\…）：平台闸门
    // 要看 win32；平台不对的那条路径单独用 platform: "darwin" 覆写测
    platform: "win32",
    computerUseDir: dir,
    bridgeDir: "C:\\fake\\bridge",
    sandboxExePath: "C:\\Windows\\System32\\WindowsSandbox.exe",
    spawnSandbox: (wsbPath) => {
      const proc = new FakeSandboxProcess();
      harness.spawned.push(proc);
      harness.spawnedWsb.push(wsbPath);
      return proc;
    },
    fileExists: () => true,
    bridgePollIntervalMs: 20,
    onStatus: (status) => harness.events.push(status),
    log: (message) => harness.logs.push(message),
    ...overrides,
  });
  return harness;
}

function requireProc(harness: Harness): FakeSandboxProcess {
  const proc = harness.spawned[0];
  if (proc === undefined) throw new Error("沙箱进程没有被 spawn");
  return proc;
}

const states = (events: SandboxStatus[]): string[] => events.map((event) => event.state);

// ── .wsb 生成 ──────────────────────────────────────────────────────────

/**
 * 准入内置默认（与 shared 同一个源）。断言里不写死 "msedge.exe"：内置默认会随「沙箱浏览器
 * 可配」变（现在是四个浏览器的 exe），写死的话每改一次默认就要在测试里再错一遍。
 */
const DEFAULT_ALLOW_EXE = COMPUTER_USE_DEFAULT_ALLOWED_APPS.join(",");

describe("renderWsbXml", () => {
  test("XML 转义：路径里的 & < > 引号 / 中文 / 空格都不破坏结构", () => {
    const xml = renderWsbXml({
      bridgeDir: 'C:\\Users\\达 玛 & <同事>\\orbita "dev"\\guest-bridge\\bin',
      outputDir: "C:\\Users\\达 玛\\AppData\\Roaming\\orbita-dev\\computer-use\\out",
    });
    assert.ok(xml.startsWith('<?xml version="1.0" encoding="utf-8"?>'));
    assert.ok(
      xml.includes("<HostFolder>C:\\Users\\达 玛 &amp; &lt;同事&gt;\\orbita &quot;dev&quot;\\guest-bridge\\bin</HostFolder>"),
    );
    // 只读映射桥目录、读写映射输出目录
    const readOnlyParts = xml.split("<ReadOnly>").slice(1);
    assert.deepEqual([readOnlyParts[0]?.split("</")[0], readOnlyParts[1]?.split("</")[0]], ["true", "false"]);
    assert.ok(xml.includes("<Networking>Default</Networking>"));
  });

  test("内存配额：MemoryInMB = 4096，位置在 Networking 之后、MappedFolders 之前", () => {
    // 一个会话一个 Edge（最多 4 个）：guest 空载 0.9–1.2GB + 每个 ~0.4GB，不给配额就会被动杀
    // 进程（现场是「Edge 莫名其妙退出」）。元素顺序按官方 schema：MemoryInMB 在 Networking
    // 之后、MappedFolders 之前——顺序错了 WSB 直接报「配置文件格式错误」。
    const xml = renderWsbXml({ bridgeDir: "C:\\a\\bin", outputDir: "C:\\b\\out" });
    assert.ok(xml.includes("<MemoryInMB>4096</MemoryInMB>"), xml);
    const networkAt = xml.indexOf("<Networking>");
    const memoryAt = xml.indexOf("<MemoryInMB>");
    const foldersAt = xml.indexOf("<MappedFolders>");
    assert.ok(networkAt > 0 && memoryAt > networkAt && foldersAt > memoryAt);
    // 两条映射与它们的 SandboxFolder 不因为多了一个元素而改
    assert.deepEqual(
      mappedFolders(xml).map((folder) => folder.sandbox),
      ["C:\\Users\\WDAGUtilityAccount\\Desktop\\bin", "C:\\Users\\WDAGUtilityAccount\\Desktop\\out"],
    );
  });

  test("LogonCommand：junction 并到协议固定路径，桥只带 --out-dir（文件协议无 token/端口）", () => {
    const xml = renderWsbXml({ bridgeDir: "C:\\some path\\guest-bridge\\bin", outputDir: "C:\\out dir\\out" });
    const command = /<Command>(.+)<\/Command>/s.exec(xml)?.[1] ?? "";
    assert.ok(command.includes("cmd.exe /c &quot;"), "命令应包在 cmd.exe /c 里");
    assert.ok(command.includes("mklink /J C:\\orbita-bridge C:\\Users\\WDAGUtilityAccount\\Desktop\\bin"));
    assert.ok(command.includes("mklink /J C:\\orbita-out C:\\Users\\WDAGUtilityAccount\\Desktop\\out"));
    assert.ok(command.includes("C:\\orbita-bridge\\orbita-guest-bridge.exe --out-dir C:\\orbita-out"));
    // 后端声明（0.16.0）：只有 WSB 允许 CDP 首启失败后带 --no-sandbox 重试
    assert.ok(command.includes("--backend=wsb"), "WSB 的 LogonCommand 必须声明 --backend=wsb");
    assert.ok(command.includes("1&gt; C:\\orbita-out\\bridge.log 2&gt;&amp;1"), "桥的日志应重定向进 out 目录（诊断通道）");
    assert.ok(!command.includes("--token"), "文件协议没有 token");
    assert.ok(!command.includes("--listen-port"), "文件协议没有端口");
    assert.ok(command.includes("&amp;&amp;"), "&& 必须转义成 &amp;&amp;");
    assert.ok(!command.includes("&&"), "不允许裸 && 留在 XML 里");
  });

  // ── 显式 SandboxFolder（2026-10-24 真机：缺它导致 launch 扑空、桥可能没起）─────
  //
  // WSB 对没有 SandboxFolder 的映射按**宿主目录名**派生落点（`...\dist\win-unpacked` →
  // `Desktop\win-unpacked`），与代码假设的 `Desktop\orbita-app` 无关。所以每条映射都必须
  // 写死绝对 guest 路径，且 junction 的目标必须就是同一个落点。

  test("每条映射都有 SandboxFolder，且 junction 目标与它一致", () => {
    const xml = renderWsbXml({ bridgeDir: "C:\\a\\bin", outputDir: "C:\\b\\out", appDir: "C:\\c\\win-unpacked" });
    const folders = mappedFolders(xml);
    assert.equal(folders.length, 3);
    assert.deepEqual(
      folders.map((folder) => folder.sandbox),
      [
        "C:\\Users\\WDAGUtilityAccount\\Desktop\\bin",
        "C:\\Users\\WDAGUtilityAccount\\Desktop\\out",
        "C:\\Users\\WDAGUtilityAccount\\Desktop\\orbita-app",
      ],
    );
    // junction 的目标就是 SandboxFolder（bridge / out 两条）
    const command = /<Command>(.+)<\/Command>/s.exec(xml)?.[1] ?? "";
    assert.ok(command.includes(`mklink /J C:\\orbita-bridge ${folders[0]?.sandbox ?? ""}`));
    assert.ok(command.includes(`mklink /J C:\\orbita-out ${folders[1]?.sandbox ?? ""}`));
  });

  test("落点不随宿主目录名漂移：换名宿主目录，SandboxFolder 不变", () => {
    // 打包产物宿主目录名是 win-unpacked（不是 orbita-app）：缺 SandboxFolder 时 WSB 会落到
    // Desktop\win-unpacked，这里锁住「显式写死」这件事
    const xml = renderWsbXml({ bridgeDir: "C:\\x\\guest-bridge-bin", outputDir: "C:\\y\\cu-out", appDir: "C:\\z\\win-unpacked" });
    assert.deepEqual(
      mappedFolders(xml).map((folder) => folder.sandbox),
      [
        "C:\\Users\\WDAGUtilityAccount\\Desktop\\bin",
        "C:\\Users\\WDAGUtilityAccount\\Desktop\\out",
        "C:\\Users\\WDAGUtilityAccount\\Desktop\\orbita-app",
      ],
    );
  });

  test("bin / out 的 SandboxFolder 与 guest 协议固定路径一致（不然 junction 指着空的）", () => {
    const folders = mappedFolders(renderWsbXml({ bridgeDir: "C:\\a\\whatever", outputDir: "C:\\b\\whatever" }));
    // 协议固定路径是 C:\orbita-bridge / C:\orbita-out，由 LogonCommand 的 junction 并过去；
    // 落点必须在桌面下、末段名分别是 bin / out（junction 命令里写的就是这两个）
    assert.match(folders[0]?.sandbox ?? "", /^C:\\Users\\WDAGUtilityAccount\\Desktop\\bin$/);
    assert.match(folders[1]?.sandbox ?? "", /^C:\\Users\\WDAGUtilityAccount\\Desktop\\out$/);
  });

  // ── 打包产物映射（PR5）───────────────────────────────────────────────
  //
  // 这条映射是可选的：没出包时 .wsb 必须少一条 MappedFolder，而不是写一条指向不存在目录的
  // 映射（那会让整个沙箱起不来）。两种情况都必须是合法 XML，且只在有产物时才多出那一条。

  test("无打包产物：只有两条映射，且不出现 orbita-app / appDir", () => {
    const xml = renderWsbXml({ bridgeDir: "C:\\a\\bin", outputDir: "C:\\b\\out" });
    assert.equal(mappedFolders(xml).length, 2);
    assert.ok(!xml.includes("orbita-app"), "没传 appDir 就不该出现打包产物的映射");
    assert.equal(readOnlyFlags(xml).join(","), "true,false");
    // 少一条映射也不能少 SandboxFolder：桥与 out 仍然必须有显式落点
    assert.deepEqual(
      mappedFolders(xml).map((folder) => folder.sandbox),
      ["C:\\Users\\WDAGUtilityAccount\\Desktop\\bin", "C:\\Users\\WDAGUtilityAccount\\Desktop\\out"],
    );
  });

  test("有打包产物：多一条只读映射，宿主路径转义，LogonCommand 不变", () => {
    const appDir = "C:\\Users\\达 玛 & <dev>\\orbita\\dist\\win-unpacked";
    const xml = renderWsbXml({ bridgeDir: "C:\\a\\bin", outputDir: "C:\\b\\out", appDir });
    const folders = mappedFolders(xml);
    assert.equal(folders.length, 3, "第三条是打包产物映射");
    assert.deepEqual(folders, [
      { host: "C:\\a\\bin", sandbox: "C:\\Users\\WDAGUtilityAccount\\Desktop\\bin", readOnly: "true" },
      { host: "C:\\b\\out", sandbox: "C:\\Users\\WDAGUtilityAccount\\Desktop\\out", readOnly: "false" },
      {
        host: "C:\\Users\\达 玛 &amp; &lt;dev&gt;\\orbita\\dist\\win-unpacked",
        sandbox: "C:\\Users\\WDAGUtilityAccount\\Desktop\\orbita-app",
        readOnly: "true",
      },
    ]);
    // LogonCommand 不因为多一条映射而变（app 映射没有要建的 junction）
    const command = /<Command>(.+)<\/Command>/s.exec(xml)?.[1] ?? "";
    assert.ok(command.includes("mklink /J C:\\orbita-bridge"));
    assert.ok(!command.includes("orbita-app"), "打包产物不进 LogonCommand（没有要建的 junction）");
  });

  test("Xml 合法性：tag 配对、根元素、映射顺序稳定（两种情况都是）", () => {
    for (const appDir of [undefined, "C:\\repo\\dist\\win-unpacked"]) {
      const xml = renderWsbXml({ bridgeDir: "C:\\a\\bin", outputDir: "C:\\b\\out", ...(appDir === undefined ? {} : { appDir }) });
      assertLegalWsb(xml);
    }
  });

  test("COMPUTER_USE_GUEST_APP_EXE 与 app 映射的 SandboxFolder 指向同一目录（同一个常量拼出来）", () => {
    // 曾经两边各写一遍：XML 假设 Desktop\\orbita-app，而缺 SandboxFolder 时 WSB 实际落到
    // Desktop\\win-unpacked，于是 launch 扑空。现在由 SandboxFolder 的目录部分 + 文件名拼出。
    const xml = renderWsbXml({ bridgeDir: "C:\\a\\bin", outputDir: "C:\\b\\out", appDir: "C:\\repo\\dist\\win-unpacked" });
    const appFolder = mappedFolders(xml)[2]?.sandbox ?? "";
    assert.notEqual(appFolder, "", "有产物时必须有 app 的 SandboxFolder");
    assert.equal(`${appFolder}\\orbita.exe`, COMPUTER_USE_GUEST_APP_EXE);
    assert.match(COMPUTER_USE_GUEST_APP_EXE, /^C:\\Users\\WDAGUtilityAccount\\Desktop\\orbita-app\\orbita\.exe$/);
  });

  // ── 出网开关（设置 › 实验功能 › 电脑使用）───────────────────────────
  //
  // 官方 .wsb schema 只定义 Networking 的两个值：Disable / Default。Default 是有意放开的
  // 攻击面（网页自动化需要它），Disable 是给「只让 agent 操作本地桌面」的人收紧用的。

  test("allowNetwork：不传 / true → Default，false → Disable", () => {
    const base = { bridgeDir: "C:\\a\\bin", outputDir: "C:\\b\\out" };
    // 缺省值从 shared 的常量推，不写字面值：三处消费者（渲染层 / effectiveAllowNetwork /
    // 控制器）与它同源，改默认时这条断言跟着变，行为也就跟着变
    const expected = COMPUTER_USE_DEFAULT_ALLOW_NETWORK ? "Default" : "Disable";
    assert.ok(
      renderWsbXml(base).includes(`<Networking>${expected}</Networking>`),
      "不传时必须跟 shared 的缺省常量一致（缺省为开：默认关会让网页自动化看起来坏了）",
    );
    assert.ok(renderWsbXml({ ...base, allowNetwork: true }).includes("<Networking>Default</Networking>"));
    assert.ok(renderWsbXml({ ...base, allowNetwork: false }).includes("<Networking>Disable</Networking>"));
    assert.ok(!renderWsbXml({ ...base, allowNetwork: false }).includes("Default"), "关掉时不能留一个 Default 在文档里");
  });

  test("安全键：vGPU / AudioInput / VideoInput / ProtectedClient / PrinterRedirection / ClipboardRedirection 显式写出", () => {
    const base = { bridgeDir: "C:\\a\\bin", outputDir: "C:\\b\\out" };
    // 不传 = shared 的缺省（两个都是不允许）；视频 / ProtectedClient / 打印机固定写当前平台缺省值
    const defaults = renderWsbXml({ ...base, arch: "x64" });
    assert.ok(defaults.includes("<vGPU>Enable</vGPU>"), defaults);
    assert.ok(defaults.includes("<AudioInput>Disable</AudioInput>"), defaults);
    assert.ok(defaults.includes("<VideoInput>Disable</VideoInput>"), defaults);
    assert.ok(defaults.includes("<ProtectedClient>Disable</ProtectedClient>"), defaults);
    assert.ok(defaults.includes("<PrinterRedirection>Disable</PrinterRedirection>"), defaults);
    assert.ok(defaults.includes("<ClipboardRedirection>Disable</ClipboardRedirection>"), defaults);
    assertLegalWsb(defaults);

    // 打开两个 opt-in：只变这两项
    const opted = renderWsbXml({ ...base, arch: "x64", allowClipboard: true, allowAudioInput: true });
    assert.ok(opted.includes("<ClipboardRedirection>Enable</ClipboardRedirection>"), opted);
    assert.ok(opted.includes("<AudioInput>Enable</AudioInput>"), opted);
    assert.ok(opted.includes("<VideoInput>Disable</VideoInput>"), `视频输入没有开关，始终显式关：${opted}`);

    // Arm64 上 WSB 的 vGPU 缺省是 Disable：显式写的是「当前默认值」，不是无条件 Enable
    assert.ok(renderWsbXml({ ...base, arch: "arm64" }).includes("<vGPU>Disable</vGPU>"));
  });

  test("安全键顺序：vGPU → Networking → AudioInput → VideoInput → ProtectedClient → PrinterRedirection → ClipboardRedirection → MemoryInMB → MappedFolders → LogonCommand", () => {
    const xml = renderWsbXml({ bridgeDir: "C:\\a\\bin", outputDir: "C:\\b\\out", arch: "x64" });
    const order = [
      "<vGPU>",
      "<Networking>",
      "<AudioInput>",
      "<VideoInput>",
      "<ProtectedClient>",
      "<PrinterRedirection>",
      "<ClipboardRedirection>",
      "<MemoryInMB>",
      "<MappedFolders>",
      "<LogonCommand>",
    ];
    let last = -1;
    for (const tag of order) {
      const at = xml.indexOf(tag);
      assert.ok(at > last, `${tag} 应在上一项之后（at ${at}, last ${last}）`);
      last = at;
    }
  });

  test("出网开关不动元素顺序：Networking 仍在 MemoryInMB 之前，且仍是合法 XML", () => {
    // 顺序错了 WSB 直接报「配置文件格式错误」——这是最贵的一种错（起不来才说）
    for (const allowNetwork of [true, false]) {
      const xml = renderWsbXml({ bridgeDir: "C:\\a\\bin", outputDir: "C:\\b\\out", allowNetwork });
      const networkAt = xml.indexOf("<Networking>");
      const memoryAt = xml.indexOf("<MemoryInMB>");
      const foldersAt = xml.indexOf("<MappedFolders>");
      assert.ok(networkAt > 0 && memoryAt > networkAt && foldersAt > memoryAt);
      assert.equal(mappedFolders(xml).length, 2, "开关不该影响映射条数");
      assertLegalWsb(xml);
    }
  });
});

/** 把 .wsb 里的 MappedFolder 抽成 [{host, sandbox, readOnly}]（顺序即文档顺序） */
function mappedFolders(xml: string): Array<{ host: string; sandbox: string; readOnly: string }> {
  const result: Array<{ host: string; sandbox: string; readOnly: string }> = [];
  const pattern =
    /<MappedFolder>\s*<HostFolder>([\s\S]*?)<\/HostFolder>\s*<SandboxFolder>([\s\S]*?)<\/SandboxFolder>\s*<ReadOnly>([^<]*)<\/ReadOnly>\s*<\/MappedFolder>/g;
  for (const match of xml.matchAll(pattern)) {
    result.push({ host: match[1] ?? "", sandbox: match[2] ?? "", readOnly: match[3] ?? "" });
  }
  return result;
}

function readOnlyFlags(xml: string): string[] {
  return mappedFolders(xml).map((folder) => folder.readOnly);
}

/**
 * .wsb 必须是合法 XML，不然 WindowsSandbox.exe 直接报「配置文件格式错误」——
 * 这是最贵的一种错（起不来才说，而且现场是一句报错）。这里只做结构性的检查：
 * 根元素、每个标签都闭合、每个标签名都成对，足以接住「少写一个 </ >」这类错。
 */
function assertLegalWsb(xml: string): void {
  const withoutHeader = xml.replace(/^<\?xml[^>]*\?>\s*/, "");
  assert.ok(withoutHeader.startsWith("<Configuration>"), "根元素应是 Configuration");
  assert.ok(withoutHeader.trimEnd().endsWith("</Configuration>"), "根元素应闭合");
  const stack: string[] = [];
  for (const match of withoutHeader.matchAll(/<(\/?)([A-Za-z][\w.-]*)[^>]*?(\/?)>/g)) {
    const [, closing, name, selfClosing] = match;
    if (selfClosing === "/") continue;
    if (closing === "/") {
      assert.equal(stack.pop(), name, `<${String(name)}> 的闭合标签对不上`);
    } else {
      stack.push(String(name));
    }
  }
  assert.deepEqual(stack, [], "有标签没有闭合");
}

// ── 打包产物映射：start() 侧的「有就映射、没有就不映射」──────────────────//
// renderWsbXml 是纯函数（上面已测）；这里测的是控制器的决定：文件系统上到底有没有产物。
// 关键约束是「没产物也不能影响启动」——映射一个不存在的目录会让整个 .wsb 失败，
// 那等于把「没出包」变成「连看一眼沙箱桌面都不行」。

describe("打包产物映射（appDir）", () => {
  const readWsb = async (harness: Harness): Promise<string> => readFile(join(harness.dir, "session.wsb"), "utf8");

  test("appDir 存在：.wsb 带第三条只读映射，并记日志说出 guest 路径", async () => {
    const appDir = await mkdtemp(join(tmpdir(), "orbita-app-dist-"));
    const harness = await makeHarness({ appDir });
    try {
      const startPromise = harness.controller.start();
      await waitFor(() => harness.spawnedWsb[0] ?? null);
      const xml = await readWsb(harness);
      assert.ok(xml.includes(`<HostFolder>${appDir}</HostFolder>`), "产物目录应被映射进去");
      assert.match(xml, /<ReadOnly>true<\/ReadOnly>/);
      assert.ok(
        harness.logs.some((line) => line.includes("打包产物已只读映射进沙箱")),
        `日志里应有映射记录：\n${harness.logs.join("\n")}`,
      );
      harness.announceBridge();
      assert.deepEqual(await startPromise, { ok: true }, "有产物时启动路径不受影响");
      assert.equal(harness.controller.status().state, "running");
    } finally {
      await harness.close();
      await rm(appDir, { recursive: true, force: true });
    }
  });

  test("appDir 不存在：不写这条映射、不改启动结果，但日志明说没找到产物", async () => {
    // 故意给一个不存在的路径（开发机上没出包就是这个样子）。fileExists 要模拟真磁盘：
    // 只认桥 exe 与 WindowsSandbox.exe 存在，产物目录不存在——默认的 `() => true`
    // 会把这条用例变成「永远存在」，测不到闸门。
    const missingAppDir = join(tmpdir(), "orbita-definitely-not-built-xyz");
    const harness = await makeHarness({
      appDir: missingAppDir,
      fileExists: (path) => path !== missingAppDir,
    });
    try {
      const startPromise = harness.controller.start();
      await waitFor(() => harness.spawnedWsb[0] ?? null);
      const xml = await readWsb(harness);
      assert.ok(!xml.includes("orbita-definitely-not-built-xyz"), "不存在的目录不许进 .wsb");      assert.equal(xml.match(/<MappedFolder>/g)?.length, 2, "只剩桥与 out 两条映射");
      assert.ok(
        harness.logs.some((line) => line.includes("没有找到打包产物") && line.includes("dist:win")),
        `日志里应说清楚下一步：\n${harness.logs.join("\n")}`,
      );
      harness.announceBridge();
      assert.deepEqual(await startPromise, { ok: true }, "没产物不该挡住启动");
    } finally {
      await harness.close();
    }
  });

  test("不传 appDir（主进程的默认用法）：不出这条映射、也不报没产物", async () => {
    const harness = await makeHarness();
    try {
      const startPromise = harness.controller.start();
      await waitFor(() => harness.spawnedWsb[0] ?? null);
      const xml = await readWsb(harness);
      assert.equal(xml.match(/<MappedFolder>/g)?.length, 2);
      assert.ok(!harness.logs.some((line) => line.includes("没有找到打包产物")), "没传就不要碎碎念");
      harness.announceBridge();
      assert.deepEqual(await startPromise, { ok: true });
    } finally {
      await harness.close();
    }
  });
});

// ── 出网开关：控制器在 start() 读一次、写进 .wsb ─────────────────────────
//
// renderWsbXml 是纯函数（上面已测）；这里测控制器真的把设置读进来、并且**只在启动时**
// 读一次——运行中改设置不影响已经在跑的 VM（.wsb 早已交给 WSB）。
describe("沙箱出网开关（allowNetwork）", () => {
  const readWsb = async (harness: Harness): Promise<string> => readFile(join(harness.dir, "session.wsb"), "utf8");

  test("不注入 getter（主进程之外的调用方 / 测试默认）= shared 的缺省常量", async () => {
    const harness = await makeHarness();
    try {
      const startPromise = harness.controller.start();
      await waitFor(() => harness.spawnedWsb[0] ?? null);
      const expected = COMPUTER_USE_DEFAULT_ALLOW_NETWORK ? "Default" : "Disable";
      assert.ok((await readWsb(harness)).includes(`<Networking>${expected}</Networking>`));
      harness.announceBridge();
      assert.deepEqual(await startPromise, { ok: true });
    } finally {
      await harness.close();
    }
  });

  test("getter 返回 false → Disable，启动照常成功（断网不影响沙箱自身起得来）", async () => {
    const harness = await makeHarness({ allowNetwork: async () => false });
    try {
      const startPromise = harness.controller.start();
      await waitFor(() => harness.spawnedWsb[0] ?? null);
      assert.ok((await readWsb(harness)).includes("<Networking>Disable</Networking>"));
      harness.announceBridge();
      assert.deepEqual(await startPromise, { ok: true }, "关掉出网不该挡住启动路径");
      assert.equal(harness.controller.status().state, "running");
    } finally {
      await harness.close();
    }
  });

  test("每次启动各读一次：改了设置，下一局才生效", async () => {
    let allow = false;
    const harness = await makeHarness({ allowNetwork: () => allow });
    try {
      const first = harness.controller.start();
      await waitFor(() => harness.spawnedWsb[0] ?? null);
      assert.ok((await readWsb(harness)).includes("<Networking>Disable</Networking>"));
      harness.announceBridge();
      assert.deepEqual(await first, { ok: true });

      // 运行中改设置：这一局的 .wsb 不该被重写（没有「自动重启」这回事）
      allow = true;
      assert.ok((await readWsb(harness)).includes("<Networking>Disable</Networking>"), "运行中不许改 .wsb");

      await harness.controller.stop();
      // 「宣布 off 必须有退出证据」：假进程手动发 exit（与其它 stop 用例同一个写法）
      requireProc(harness).emitExit(0);
      assert.equal(harness.controller.status().state, "off");

      const second = harness.controller.start();
      await waitFor(() => harness.spawnedWsb[1] ?? null);
      assert.ok((await readWsb(harness)).includes("<Networking>Default</Networking>"), "下一局读新值");
      harness.announceBridge();
      assert.deepEqual(await second, { ok: true });
    } finally {
      await harness.close();
    }
  });

  test("读设置抛错：按缺省启动并留日志，不把沙箱挡在门外", async () => {
    const harness = await makeHarness({
      allowNetwork: () => {
        throw new Error("settings.json 读不动");
      },
    });
    try {
      const startPromise = harness.controller.start();
      await waitFor(() => harness.spawnedWsb[0] ?? null);
      const expected = COMPUTER_USE_DEFAULT_ALLOW_NETWORK ? "Default" : "Disable";
      assert.ok((await readWsb(harness)).includes(`<Networking>${expected}</Networking>`));
      assert.ok(
        harness.logs.some((line) => line.includes("读出网开关失败")),
        `日志里应留下原因：\n${harness.logs.join("\n")}`,
      );
      harness.announceBridge();
      assert.deepEqual(await startPromise, { ok: true });
    } finally {
      await harness.close();
    }
  });

  test("getter 悬挂：到了上限就按缺省启动，状态机不会永远停在 starting", async () => {
    // 读设置在启动路径上、且在 deadline 建立之前：没有上限的话状态机就卡死在 starting，
    // 而 UI 那边 start 的 promise 也永远不 resolve。上限把它变成「最差 2 秒后照常启动」。
    const harness = await makeHarness({
      allowNetwork: () => new Promise<boolean>(() => undefined),
      allowNetworkTimeoutMs: 30,
    });
    try {
      const startedAt = Date.now();
      const startPromise = harness.controller.start();
      await waitFor(() => harness.spawnedWsb[0] ?? null);
      assert.ok(Date.now() - startedAt < 2_000, "上限 30ms 时不该等满 2 秒");
      const expected = COMPUTER_USE_DEFAULT_ALLOW_NETWORK ? "Default" : "Disable";
      assert.ok((await readWsb(harness)).includes(`<Networking>${expected}</Networking>`));
      assert.ok(
        harness.logs.some((line) => line.includes("超过 30ms 没有返回")),
        `日志里应说明是按缺省放行的：\n${harness.logs.join("\n")}`,
      );
      harness.announceBridge();
      assert.deepEqual(await startPromise, { ok: true }, "悬挂不该把启动卡死");
      assert.equal(harness.controller.status().state, "running");
    } finally {
      await harness.close();
    }
  });
});

// ── 剪贴板 / 麦克风：与出网同一读法（start() 读一次、缺省关）──────────────────
describe("沙箱剪贴板 / 麦克风开关（allowClipboard / allowAudioInput）", () => {
  const readWsb = async (harness: Harness): Promise<string> => readFile(join(harness.dir, "session.wsb"), "utf8");

  test("不注入 getter = shared 的缺省（两个都关）", async () => {
    const harness = await makeHarness();
    try {
      const startPromise = harness.controller.start();
      await waitFor(() => harness.spawnedWsb[0] ?? null);
      const xml = await readWsb(harness);
      assert.ok(xml.includes("<ClipboardRedirection>Disable</ClipboardRedirection>"), xml);
      assert.ok(xml.includes("<AudioInput>Disable</AudioInput>"), xml);
      harness.announceBridge();
      assert.deepEqual(await startPromise, { ok: true });
    } finally {
      await harness.close();
    }
  });

  test("getter 返回 true → 显式 Enable；启动照常成功", async () => {
    const harness = await makeHarness({ allowClipboard: async () => true, allowAudioInput: async () => true });
    try {
      const startPromise = harness.controller.start();
      await waitFor(() => harness.spawnedWsb[0] ?? null);
      const xml = await readWsb(harness);
      assert.ok(xml.includes("<ClipboardRedirection>Enable</ClipboardRedirection>"), xml);
      assert.ok(xml.includes("<AudioInput>Enable</AudioInput>"), xml);
      harness.announceBridge();
      assert.deepEqual(await startPromise, { ok: true });
    } finally {
      await harness.close();
    }
  });

  test("读设置抛错：按安全缺省（关）启动，并留日志", async () => {
    const harness = await makeHarness({
      allowClipboard: () => {
        throw new Error("settings.json 读不动");
      },
    });
    try {
      const startPromise = harness.controller.start();
      await waitFor(() => harness.spawnedWsb[0] ?? null);
      assert.ok((await readWsb(harness)).includes("<ClipboardRedirection>Disable</ClipboardRedirection>"));
      assert.ok(
        harness.logs.some((line) => line.includes("读剪贴板开关失败")),
        `日志里应留下原因：\n${harness.logs.join("\n")}`,
      );
      harness.announceBridge();
      assert.deepEqual(await startPromise, { ok: true });
    } finally {
      await harness.close();
    }
  });
});

// ── bridge.json 通告解析 ────────────────────────────────────────────────

describe("parseBridgeInfo / waitForBridgeInfo", () => {
  test("parse：完整通告通过；半截 / 坏 JSON / 缺 version 都回 null", () => {
    assert.deepEqual(parseBridgeInfo('{"version":"0.1.0","pid":1234}'), { version: "0.1.0", pid: 1234 });
    assert.deepEqual(parseBridgeInfo('{"version":"0.1.0"}'), { version: "0.1.0", pid: 0 });
    assert.equal(parseBridgeInfo('{"version":""}'), null);
    assert.equal(parseBridgeInfo('{"pid":42}'), null);
    assert.equal(parseBridgeInfo('{"version":"0.1'), null);
    assert.equal(parseBridgeInfo("not json"), null);
    assert.equal(parseBridgeInfo(""), null);
  });

  test("wait：文件先坏后好——坏文件不当致命，继续等到好通告", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-bridge-ready-"));
    try {
      await writeFile(join(dir, BRIDGE_INFO_FILE), '{"version":"0.1', "utf8"); // 半截
      const waitPromise = waitForBridgeInfo(dir, { timeoutMs: 2_000, intervalMs: 20 });
      await sleep(60);
      await writeFile(join(dir, BRIDGE_INFO_FILE), '{"version":"0.1.0","pid":7}', "utf8");
      const info = await waitPromise;
      assert.equal(info?.version, "0.1.0");
      assert.equal(info?.pid, 7);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("wait：超时抛人话；取消 resolve null", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-bridge-ready-"));
    try {
      await assert.rejects(waitForBridgeInfo(dir, { timeoutMs: 60, intervalMs: 10 }), /没等到 guest 桥就绪/);
      const cancelled = await waitForBridgeInfo(dir, { timeoutMs: 5_000, intervalMs: 10, isCancelled: () => true });
      assert.equal(cancelled, null);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// ── 状态机 ─────────────────────────────────────────────────────────────

describe("沙箱状态机（假进程 + 真 bridge.json 通告）", () => {
  test("start → starting；桥通告后 → running", async () => {
    const harness = await makeHarness();
    try {
      const startPromise = harness.controller.start();
      await waitFor(() => harness.spawnedWsb[0] ?? null); // start() 内部异步：mkdir → 清旧文件 → 写 wsb → spawn
      assert.match(harness.spawnedWsb[0] ?? "", /session\.wsb$/);
      harness.announceBridge();

      assert.deepEqual(await startPromise, { ok: true });
      const running = harness.controller.status();
      assert.equal(running.state, "running");
      if (running.state === "running") {
        assert.equal(running.bridgeVersion, "test");
        assert.ok(running.startedAt > 0);
      }
      assert.deepEqual(states(harness.events), ["starting", "running"]);
      // running 期间重复 start 被拒
      assert.deepEqual(await harness.controller.start(), { ok: false, error: "沙箱已经在运行" });
    } finally {
      await harness.close();
    }
  });

  test("上一局残留的 bridge.json 会被清掉——不许捡到死人通告", async () => {    const harness = await makeHarness();
    try {
      // 预埋一份上一局的死通告
      await mkdir(join(harness.dir, "out"), { recursive: true });
      await writeFile(join(harness.dir, "out", BRIDGE_INFO_FILE), '{"version":"old","pid":1}', "utf8");
      const startPromise = harness.controller.start();
      // 等 start() 真的跑到 spawn（在此之前它还在异步建目录 / 清旧文件），不靠固定 sleep
      await waitFor(() => harness.spawnedWsb[0] ?? null, { what: "start() 跑到 spawn" });
      // 死通告应已被删除；此时不 announce 就不会就绪——状态应停在 starting
      assert.equal(harness.controller.status().state, "starting");
      harness.announceBridge();
      assert.deepEqual(await startPromise, { ok: true });
      assert.equal(harness.controller.status().state, "running");
    } finally {
      await harness.close();
    }
  });

  test("启动失败后就留下 VM：stop 不再直接抹成 off，而是先确认进程退出", async () => {
    // 启动超时只杀掉启动器，VM 可能已经起来（Server / RemoteSession）——直接从 error 转 off
    // 就是又一个「UI 干凈、VM 还活着」（同 2026-10-27 的泄漏类）。
    let alive: SandboxProcessInfo[] = [];
    const closed: number[] = [];
    const harness = await makeHarness({
      readyTimeoutMs: 150,
      stopObserveIntervalMs: 10,
      gracefulCloseMs: 200,
      listSandboxProcesses: () => alive,
      closeSandboxWindow: (pid) => {
        closed.push(pid);
        alive = []; // 关窗后整条链自己退
      },
    });
    try {
      const result = await harness.controller.start();
      assert.equal(result.ok, false);
      assert.equal(harness.controller.status().state, "error");
      // 启动失败之后才出现 VM 进程（真机就是这样：launcher 先退，VM 后起）
      alive = [
        { image: "WindowsSandboxServer.exe", pid: 7100 },
        { image: "WindowsSandboxRemoteSession.exe", pid: 7101 },
      ];
      assert.deepEqual(await harness.controller.stop(), { ok: true, settled: false });
      assert.equal(harness.controller.status().state, "stopping", "有进程可观测时不许直接 off");
      await waitFor(() => (harness.controller.status().state === "off" ? true : null), 2_000);
      assert.deepEqual(closed, [7101], "去关 RemoteSession 的窗，而不是抹掉状态了事");
    } finally {
      await harness.close();
    }
  });

  test("等不到桥通告 → 超时 error，沙箱进程被杀；stop 从 error 复位回 off", async () => {
    const harness = await makeHarness({ readyTimeoutMs: 150 });
    try {
      const result = await harness.controller.start();
      assert.equal(result.ok, false);
      assert.ok(result.ok === false && /没等到 guest 桥就绪/.test(result.error));
      assert.equal(harness.controller.status().state, "error");
      assert.ok(requireProc(harness).killed, "超时后应杀掉沙箱进程");
      assert.deepEqual(await harness.controller.stop(), { ok: true, settled: true });
      assert.deepEqual(harness.controller.status(), { state: "off" });
    } finally {
      await harness.close();
    }
  });

  test("通告到了但命令通道不通（ping 无应答）→ error，消息指向 ping（映射文件夹开机热身期的护栏）", async () => {
    const harness = await makeHarness({ readyTimeoutMs: 400 });
    try {
      const startPromise = harness.controller.start();
      harness.announceBridge({ respond: null }); // 只通告，不应答任何命令
      const result = await startPromise;
      assert.equal(result.ok, false);
      assert.ok(result.ok === false && /ping/.test(result.error));
      assert.equal(harness.controller.status().state, "error");
    } finally {
      await harness.close();
    }
  });

  test("ping 阶段中途 stop → start() 拿「已取消」", async () => {
    const harness = await makeHarness({ readyTimeoutMs: 30_000 });
    try {
      const startPromise = harness.controller.start();
      harness.announceBridge({ respond: null }); // ping 永远不会应答，停在握手阶段
      // 等 ping 的 req 真的落盘（= 通告已消费、进入握手），不靠固定 sleep。
      // 注意不能等 harness.requests：respond === null 时那个应答器直接不启动，没人读文件。
      await waitFor(
        () =>
          existsSync(join(harness.dir, "out", COMPUTER_USE_CMD_DIR, "cmd-000001.req.json"))
            ? true
            : null,
        { timeoutMs: 5_000, what: "ping 落盘" },
      );
      const stopPromise = harness.controller.stop();
      const result = await startPromise;
      assert.equal(result.ok, false);
      assert.ok(result.ok === false && /已取消/.test(result.error));
      assert.deepEqual(await stopPromise, { ok: true, settled: false });
      requireProc(harness).emitExit(0);
      await waitFor(() => (harness.controller.status().state === "off" ? true : null));
    } finally {
      await harness.close();
    }
  });

  test("stop：running → stopping（杀进程）→ exit → off", async () => {
    const harness = await makeHarness();
    try {
      const startPromise = harness.controller.start();
      harness.announceBridge();
      await startPromise;
      assert.deepEqual(await harness.controller.stop(), { ok: true, settled: false });
      assert.equal(harness.controller.status().state, "stopping");
      assert.ok(requireProc(harness).killed);
      requireProc(harness).emitExit(0);
      assert.deepEqual(harness.controller.status(), { state: "off" });
      assert.deepEqual(states(harness.events), ["starting", "running", "stopping", "off"]);
    } finally {
      await harness.close();
    }
  });

  test("用户自己关掉沙箱窗口：running 期间 exit → 直接 off，不报错", async () => {
    const harness = await makeHarness();
    try {
      const startPromise = harness.controller.start();
      harness.announceBridge();
      await startPromise;
      requireProc(harness).emitExit(null);
      assert.deepEqual(harness.controller.status(), { state: "off" });
    } finally {
      await harness.close();
    }
  });

  test("沙箱窗口在桥就绪前被关掉 → error 并把真实原因结给 start()（不吞成「已取消」）", async () => {
    const harness = await makeHarness();
    try {
      const startPromise = harness.controller.start();
      await waitFor(() => harness.spawned[0] ?? null, { what: "start() 跑到 spawn" });
      requireProc(harness).emitExit(1);
      const result = await startPromise;
      assert.equal(result.ok, false);
      assert.ok(result.ok === false && /就绪前就关闭/.test(result.error));
      assert.equal(harness.controller.status().state, "error");
    } finally {
      await harness.close();
    }
  });

  test("启动中途 stop：start() 立刻拿到「已取消」，exit 后收尾为 off", async () => {
    const harness = await makeHarness();
    try {
      const startPromise = harness.controller.start();
      await waitFor(() => harness.spawned[0] ?? null, { what: "start() 跑到 spawn" });
      const stopPromise = harness.controller.stop();
      const result = await startPromise;
      assert.equal(result.ok, false);
      assert.ok(result.ok === false && /已取消/.test(result.error));
      assert.deepEqual(await stopPromise, { ok: true, settled: false });
      requireProc(harness).emitExit(0);
      await waitFor(() => (harness.controller.status().state === "off" ? true : null));
      assert.ok(requireProc(harness).killed);
    } finally {
      await harness.close();
    }
  });

  test("guest 桥 exe 不存在 → 不 spawn、给明确错误、状态停在 off", async () => {
    const harness = await makeHarness({ fileExists: () => false });
    try {
      const result = await harness.controller.start();
      assert.equal(result.ok, false);
      assert.ok(result.ok === false && /guest 桥不存在/.test(result.error));
      assert.deepEqual(harness.spawned, []);
      assert.deepEqual(harness.controller.status(), { state: "off" });
    } finally {
      await harness.close();
    }
  });

  test("spawn 失败（error 事件）→ error 态，错误进状态，进程不残留", async () => {
    const harness = await makeHarness();
    try {
      const startPromise = harness.controller.start();
      await waitFor(() => harness.spawned[0] ?? null, { what: "start() 跑到 spawn" });
      requireProc(harness).emitError(new Error("ENOENT"));
      const result = await startPromise;
      assert.equal(result.ok, false);
      assert.ok(result.ok === false && /启动失败/.test(result.error));
      assert.equal(harness.controller.status().state, "error");
      // error 之后再来的 exit 不改状态（failLocal 已收口）
      requireProc(harness).emitExit(1);
      assert.equal(harness.controller.status().state, "error");
    } finally {
      await harness.close();
    }
  });
});

// ── 截图（renderer 手动「看一眼」）─────────────────────────────────────────

describe("手动截图", () => {
  test("不在 running → 直接拒绝", async () => {
    const harness = await makeHarness();
    try {
      const result = await harness.controller.screenshot();
      assert.equal(result.ok, false);
      assert.ok(result.ok === false && /没有在运行/.test(result.error));
    } finally {
      await harness.close();
    }
  });

  test("running 时经文件协议截图：base64 / 原始尺寸 / maxWidth 传递都对，文件清干净", async () => {
    const harness = await makeHarness();
    const jpegBytes = Buffer.from([0xff, 0xd8, 0x01, 0x02]);
    try {
      const startPromise = harness.controller.start();
      harness.announceBridge({
        respond: (req) =>
          req.command === "ping"
            ? { resp: { ok: true } }
            : {
                resp: {
                  ok: true,
                  nativeWidth: 2560,
                  nativeHeight: 1440,
                  width: req.maxWidth ?? 1280,
                  height: 720,
                  jpeg: `cmd-${String(req.seq).padStart(6, "0")}.jpg`,
                },
                jpg: jpegBytes,
              },
      });
      assert.deepEqual(await startPromise, { ok: true });

      const shot = await harness.controller.screenshot(640);
      assert.equal(shot.ok, true);
      if (shot.ok) {
        assert.equal(shot.jpegBase64, jpegBytes.toString("base64"));
        assert.equal(shot.width, 640, "回图尺寸（模型看到的像素）要回给调用方：坐标换算靠它");
        assert.equal(shot.height, 720);
        assert.equal(shot.nativeWidth, 2560);
        assert.equal(shot.nativeHeight, 1440);
        assert.ok(Math.abs(shot.takenAt - Date.now()) < 5_000);
      }
      const shots = harness.requests.filter((r) => r.command === "screenshot");
      assert.equal(shots[0]?.maxWidth, 640);

      // 非法 maxWidth 落回默认 1280（桥侧看到的请求字段）
      await harness.controller.screenshot(Number.NaN);
      const shotsAfter = harness.requests.filter((r) => r.command === "screenshot");
      assert.equal(shotsAfter[1]?.maxWidth, 1280);

      // 清理纪律：cmd 目录不许残留 req/resp/jpg
      const left = await readdir(join(harness.dir, "out", COMPUTER_USE_CMD_DIR));
      assert.deepEqual(left, [], `应清理干净，实际残留：${left.join(", ")}`);
    } finally {
      await harness.close();
    }
  });

  test("桥死了不回 → 超时错误原话带出", async () => {
    const harness = await makeHarness({ guestTimeoutMs: 300 });
    try {
      const startPromise = harness.controller.start();
      harness.announceBridge(); // 默认应答器只答 ping；截图无人应答
      await startPromise;
      const shot = await harness.controller.screenshot(1280);
      assert.equal(shot.ok, false);
      assert.ok(shot.ok === false && /没有响应/.test(shot.error));
    } finally {
      await harness.close();
    }
  });

  test("桥回错误响应（截图失败）→ 错误原话带出", async () => {
    const harness = await makeHarness();
    try {
      const startPromise = harness.controller.start();
      harness.announceBridge({
        respond: (req) =>
          req.command === "ping" ? { resp: { ok: true } } : { resp: { ok: false, error: "截图失败：桌面会话没就绪" } },
      });
      await startPromise;
      const shot = await harness.controller.screenshot(1280);
      assert.equal(shot.ok, false);
      assert.ok(shot.ok === false && /桌面会话没就绪/.test(shot.error));
    } finally {
      await harness.close();
    }
  });
});



// ── 按窗口截图（win-shot / win-list，桥 0.9.0）──────────────────────────────

describe("按窗口截图", () => {
  test("不在 running → 直接拒绝（两条新命令都不例外）", async () => {
    const harness = await makeHarness();
    try {
      const shot = await harness.controller.windowShot({ hwnd: 1 });
      assert.equal(shot.ok, false);
      assert.ok(shot.ok === false && /没有在运行/.test(shot.error));
      const list = await harness.controller.listWindows();
      assert.equal(list.ok, false);
      assert.ok(list.ok === false && /没有在运行/.test(list.error));
    } finally {
      await harness.close();
    }
  });

  test("win-shot 经文件协议：hwnd / maxWidth 原样下发，回图与窗口几何一起回来，文件清干净", async () => {
    const harness = await makeHarness();
    const jpegBytes = Buffer.from([0xff, 0xd8, 0x03, 0x04]);
    try {
      const startPromise = harness.controller.start();
      harness.announceBridge({
        respond: (req) =>
          req.command === "ping"
            ? { resp: { ok: true } }
            : {
                resp: {
                  ok: true,
                  hwnd: req.hwnd ?? 9999,
                  title: "Edge - 新建标签页",
                  restoredFromMinimized: true,
                  nativeWidth: 1600,
                  nativeHeight: 900,
                  width: 640,
                  height: 360,
                  jpeg: `cmd-${String(req.seq).padStart(6, "0")}.jpg`,
                },
                jpg: jpegBytes,
              },
      });
      assert.deepEqual(await startPromise, { ok: true });

      const shot = await harness.controller.windowShot({ hwnd: 4321, maxWidth: 640 });
      assert.equal(shot.ok, true);
      if (shot.ok) {
        assert.equal(shot.jpegBase64, jpegBytes.toString("base64"));
        assert.equal(shot.width, 640);
        assert.equal(shot.height, 360);
        // 窗口自己的物理尺寸（不是屏幕尺寸）：工具层要靠它提醒「坐标不能用于点击」
        assert.equal(shot.nativeWidth, 1600);
        assert.equal(shot.nativeHeight, 900);
        assert.equal(shot.hwnd, 4321);
        assert.equal(shot.title, "Edge - 新建标签页");
        assert.equal(shot.restoredFromMinimized, true);
      }
      const shots = harness.requests.filter((r) => r.command === "win-shot");
      assert.equal(shots[0]?.hwnd, 4321, "hwnd 要原样到桥");
      assert.equal(shots[0]?.maxWidth, 640);

      // 按标题：title 走到桥，maxWidth 落回默认 1280
      await harness.controller.windowShot({ title: " 记事本 ", hwnd: undefined });
      const byTitle = harness.requests.filter((r) => r.command === "win-shot")[1];
      assert.equal(byTitle?.title, "记事本", "标题两端空白要去掉，否则永远不会命中");
      assert.equal(byTitle?.maxWidth, 1280);
      assert.equal(byTitle?.hwnd, undefined, "没给 hwnd 就不该编一个 0 出来");

      const left = await readdir(join(harness.dir, "out", COMPUTER_USE_CMD_DIR));
      assert.deepEqual(left, [], `应清理干净，实际残留：${left.join(", ")}`);
    } finally {
      await harness.close();
    }
  });

  test("win-shot 拍不到：桥那句人话原样带出（宿主不改写成「没有响应」之类）", async () => {
    const harness = await makeHarness();
    const human = "这个窗口拍不到（可能被最小化后无法恢复 / 显卡合成方式不支持按窗口截取）——改用整桌面截图或 computer_screenshot";
    try {
      const startPromise = harness.controller.start();
      harness.announceBridge({
        respond: (req) => (req.command === "ping" ? { resp: { ok: true } } : { resp: { ok: false, error: human } }),
      });
      await startPromise;
      const shot = await harness.controller.windowShot({ hwnd: 9 });
      assert.deepEqual(shot, { ok: false, error: human });
    } finally {
      await harness.close();
    }
  });

  test("win-list：windows 数组按契约解析（缺字段的条目跳过，不让半个窗口流出去）", async () => {
    const harness = await makeHarness();
    try {
      const startPromise = harness.controller.start();
      harness.announceBridge({
        respond: (req) =>
          req.command === "ping"
            ? { resp: { ok: true } }
            : {
                resp: {
                  ok: true,
                  windows: [
                    {
                      hwnd: 11,
                      title: "Edge",
                      process: "msedge",
                      className: "Chrome_WidgetWin_1",
                      x: 10,
                      y: 20,
                      w: 800,
                      h: 600,
                      minimized: false,
                      visible: true,
                    },
                    { hwnd: 12, title: "记事本", process: "", className: "Notepad", x: 0, y: 0, w: 400, h: 300, minimized: true, visible: true },
                    { title: "没有 hwnd 的半条记录" },
                  ],
                },
              },
      });
      await startPromise;
      const list = await harness.controller.listWindows();
      assert.equal(list.ok, true);
      if (list.ok) {
        assert.equal(list.windows.length, 2);
        assert.deepEqual(list.windows[1], {
          hwnd: 12,
          title: "记事本",
          process: "",
          className: "Notepad",
          x: 0,
          y: 0,
          w: 400,
          h: 300,
          minimized: true,
          visible: true,
        });
      }
      const listRequests = harness.requests.filter((r) => r.command === "win-list");
      assert.equal(listRequests.length, 1);
    } finally {
      await harness.close();
    }
  });
});

// ── UIA 车道（uia-list / uia-act，桥 0.10.0）──────────────────────
//
// 控制器这一层只是字段搬运：选项 → 桥认的字段名、回执 → 带 ok 的联合类型。搬错一个字段
// 名字（action / perform、title / window）桥就不认识，模型拿到一句全指向别处的话。

describe("UIA 车道", () => {
  test("不在 running → 两条命令都直接拒绝（不白等 45 秒）", async () => {
    const harness = await makeHarness();
    try {
      const list = await harness.controller.uiaList({ hwnd: 1 });
      assert.equal(list.ok, false);
      assert.ok(list.ok === false && /没有在运行/.test(list.error));
      const act = await harness.controller.uiaAct({ hwnd: 1, ref: "g1:r1", perform: "invoke" });
      assert.equal(act.ok, false);
      assert.ok(act.ok === false && /没有在运行/.test(act.error));
    } finally {
      await harness.close();
    }
  });

  test("uia-list 经文件协议：hwnd / maxItems 原样下发，标题去空白，回执按契约带回", async () => {
    const harness = await makeHarness();
    try {
      const startPromise = harness.controller.start();
      harness.announceBridge({
        respond: (req) =>
          req.command === "ping"
            ? { resp: { ok: true } }
            : {
                resp: {
                  ok: true,
                  hwnd: 4321,
                  generation: 2,
                  mode: "full",
                  window: { title: "记事本", className: "Notepad" },
                  items: [
                    {
                      ref: "g2:r1",
                      stableId: "rt:2a.10.1",
                      name: "文本编辑器",
                      controlType: "document",
                      automationId: "15",
                      className: "Edit",
                      x: 10,
                      y: 40,
                      w: 700,
                      h: 500,
                      patterns: ["value"],
                      enabled: true,
                      offscreen: false,
                    },
                  ],
                  removed: [],
                  unchanged: 0,
                  truncated: false,
                },
              },
      });
      await startPromise;

      const byHwnd = await harness.controller.uiaList({ hwnd: 4321, maxItems: 60 });
      assert.equal(byHwnd.ok, true);
      if (byHwnd.ok) {
        assert.equal(byHwnd.hwnd, 4321);
        assert.equal(byHwnd.generation, 2, "代次要带回来：下一次带 since 就传它");
        assert.equal(byHwnd.items[0]?.controlType, "document");
        assert.deepEqual(byHwnd.items[0]?.patterns, ["value"]);
        assert.equal(byHwnd.truncated, false);
      }
      const requests = harness.requests.filter((r) => r.command === "uia-list");
      assert.equal(requests[0]?.hwnd, 4321);
      assert.equal(requests[0]?.maxItems, 60);
      assert.equal(requests[0]?.title, undefined, "没给 title 就不该编一个空串出来");
      assert.equal(requests[0]?.since, undefined, "没给 since 就不该下发它（缺省 = 全量）");

      await harness.controller.uiaList({ title: " 记事 ", since: 2 });
      const byTitle = harness.requests.filter((r) => r.command === "uia-list")[1];
      assert.equal(byTitle?.title, "记事", "标题两端空白要去掉，否则永远匹配不上");
      assert.equal(byTitle?.hwnd, undefined);
      assert.equal(byTitle?.maxItems, undefined, "没给 maxItems 就吃桥的缺省值");
      assert.equal(byTitle?.since, 2, "since 原样搬到桥的字段上");
    } finally {
      await harness.close();
    }
  });

  test("uia-act：perform → action、ref / name / value / timeoutMs 原样下发；autoSetFocus 的降级原因带回", async () => {
    const harness = await makeHarness();
    try {
      const startPromise = harness.controller.start();
      harness.announceBridge({
        respond: (req) =>
          req.command === "ping"
            ? { resp: { ok: true } }
            : {
                resp: {
                  ok: true,
                  hwnd: req.hwnd ?? 9,
                  action: req.action ?? "setValue",
                  usedPattern: "value",
                  name: "搜索",
                  controlType: "edit",
                  autoSetFocus: false,
                  autoSetFocusWarning: "AutoSetFocus 关不掉——可能抢焦点",
                  elapsedMs: 17,
                },
              },
      });
      await startPromise;

      const reply = await harness.controller.uiaAct({
        hwnd: 9,
        perform: "setValue",
        name: "搜索",
        value: "orbita",
        timeoutMs: 1500,
      });
      assert.equal(reply.ok, true);
      if (reply.ok) {
        assert.equal(reply.action, "setValue");
        assert.equal(reply.usedPattern, "value");
        assert.equal(reply.autoSetFocus, false);
        assert.match(reply.autoSetFocusWarning ?? "", /可能抢焦点/);
        assert.equal(reply.elapsedMs, 17);
      }
      const request = harness.requests.find((r) => r.command === "uia-act");
      assert.equal(request?.action, "setValue", "契约里的 perform 在桥上叫 action");
      assert.equal(request?.hwnd, 9);
      assert.equal(request?.name, "搜索");
      assert.equal(request?.value, "orbita");
      assert.equal(request?.timeoutMs, 1500);
      assert.equal(request?.ref, undefined);
    } finally {
      await harness.close();
    }
  });

  test("uia-act 失败：桥的人话原样带出（不支持模式时点名它支持什么）", async () => {
    const harness = await makeHarness();
    const human = "这个控件不支持 invoke（edit，它支持：value）——改用 computer_click / computer_type 的像素路径";
    try {
      const startPromise = harness.controller.start();
      harness.announceBridge({
        respond: (req) => (req.command === "ping" ? { resp: { ok: true } } : { resp: { ok: false, error: human } }),
      });
      await startPromise;
      // 桥回了 ok:false = 确定的拒绝：没带 delivery 也要补 refused（老桥 / 自带拒绝），
      // 否则模型会把「动作没发生」当成「说不定成了」，先白白截图一轮
      assert.deepEqual(await harness.controller.uiaAct({ hwnd: 1, ref: "g1:r3", perform: "invoke" }), {
        ok: false,
        error: human,
        delivery: "refused",
      });
    } finally {
      await harness.close();
    }
  });

  test("uia-act 密码框拒绝：宿主回执保留 errorCode=password-field 与 refused", async () => {
    const harness = await makeHarness();
    try {
      const startPromise = harness.controller.start();
      harness.announceBridge({
        respond: (req) =>
          req.command === "ping"
            ? { resp: { ok: true } }
            : {
                resp: {
                  ok: false,
                  delivery: "refused",
                  errorCode: "password-field",
                  error: "request denied",
                },
              },
      });
      await startPromise;
      const reply = await harness.controller.uiaAct({
        hwnd: 1,
        ref: "g1:r1",
        perform: "setValue",
        value: "hunter2",
      });
      assert.equal(reply.ok, false);
      if (reply.ok) return;
      assert.equal(reply.delivery, "refused");
      assert.equal(reply.errorCode, "password-field");
      assert.match(reply.error, /密码框|password field/);
      assert.doesNotMatch(reply.error, /request denied/);
    } finally {
      await harness.close();
    }
  });

  test("uia-act 普通失败：宿主回执不新增假 errorCode", async () => {
    const harness = await makeHarness();
    const human = "这个控件不支持 invoke（edit，它支持：value）——改用 computer_click / computer_type 的像素路径";
    try {
      const startPromise = harness.controller.start();
      harness.announceBridge({
        respond: (req) => (req.command === "ping" ? { resp: { ok: true } } : { resp: { ok: false, error: human } }),
      });
      await startPromise;
      const reply = await harness.controller.uiaAct({ hwnd: 1, ref: "g1:r1", perform: "invoke" });
      assert.equal(reply.ok, false);
      if (reply.ok) return;
      assert.equal("errorCode" in reply, false);
    } finally {
      await harness.close();
    }
  });

  test("uia-act 拒绝：桥自己给了档位就原样带出（不覆盖）", async () => {
    const harness = await makeHarness();
    try {
      const startPromise = harness.controller.start();
      harness.announceBridge({
        respond: (req) =>
          req.command === "ping"
            ? { resp: { ok: true } }
            : { resp: { ok: false, error: "参数不合法", delivery: "refused" } },
      });
      await startPromise;
      assert.deepEqual(await harness.controller.uiaAct({ hwnd: 1, perform: "invoke" }), {
        ok: false,
        error: "参数不合法",
        delivery: "refused",
      });
    } finally {
      await harness.close();
    }
  });

  test("uia-act 超时：不带任何档位（那时不知道模式调用有没有落下）", async () => {
    const harness = await makeHarness({ guestTimeoutMs: 150 });
    try {
      const startPromise = harness.controller.start();
      // ping 正常答，uia-act 装死：现场与「桥卡在目标进程上」一致（req 留着不回）
      harness.announceBridge({
        respond: (req) => (req.command === "ping" ? { resp: { ok: true } } : null),
      });
      await startPromise;
      const reply = await harness.controller.uiaAct({ hwnd: 1, perform: "invoke" });
      assert.equal(reply.ok, false);
      if (reply.ok) return;
      assert.match(reply.error, /超时/);
      assert.equal("delivery" in reply, false, "超时不能断言 refused：动作可能已经生效");
    } finally {
      await harness.close();
    }
  });

  test("uia-act 响应畸形（桥说 ok 但缺字段）：也不带档位——那是「不知道」，不是拒绝", async () => {
    const harness = await makeHarness();
    try {
      const startPromise = harness.controller.start();
      harness.announceBridge({
        respond: (req) => (req.command === "ping" ? { resp: { ok: true } } : { resp: { ok: true } }),
      });
      await startPromise;
      const reply = await harness.controller.uiaAct({ hwnd: 1, perform: "invoke" });
      assert.equal(reply.ok, false);
      if (reply.ok) return;
      assert.match(reply.error, /缺 hwnd/);
      assert.equal("delivery" in reply, false);
    } finally {
      await harness.close();
    }
  });
});

// ── 平台闸门 ──
//
// （历史：这里曾有「junction 末段名带空格 / cmd 特殊字符就拦住」的闸门——映射落点靠宿主
// 目录名派生时才有必要。现在落点由 .wsb 的 <SandboxFolder> 写死，宿主路径不再进命令串，
// 该闸门与它的测试一并删掉：它能拦的只剩下「连接了不存在的坏路径」这类误报。）

// ── stop 的收尾链：宣布 off 必须有退出证据（2026-10-14 真机咬两次）──────────
//
// 原来的 3 秒兜底定时器直接宣布 off，而 taskkill 可能没杀成 / 只杀掉了 launcher：
// UI 显示「未启动」，宿主却留着 ~2GB 的孤儿 VM（第二次得按 PID 手动清）。
// 现在：kill → 等退出（exit 事件 / exitCode 轮询，二者取先到）→ 还没退就升级一次
// 按 PID 杀进程树 → 再等一个窗口仍不退才 off，并留下「进程可能未退出」的痕迹。

describe("平台闸门", () => {
  test("start：非 win32 → 只报平台那一条，不 spawn、不落 .wsb、状态停在 off（macOS 验收）", async () => {
    const harness = await makeHarness({ platform: "darwin" });
    try {
      const result = await harness.controller.start();
      assert.equal(result.ok, false);
      // 文案与 probe 的 platformGuidance 同源：macOS 上要给出路（浏览器档照常能用），
      // 不是一句「只在 Windows 上可用」把人堵回去
      assert.ok(result.ok === false && result.error.includes("macOS"), result.ok ? "" : result.error);
      assert.ok(result.ok === false && result.error.includes("browser_navigate"), result.ok ? "" : result.error);
      // 不能报「先运行 bun run build:bridge」那类误导文案
      assert.ok(result.ok === false && !result.error.includes("build:bridge"), result.ok ? "" : result.error);
      assert.deepEqual(harness.spawned, [], "平台不对，不该起沙箱进程");
      assert.equal(existsSync(join(harness.dir, "session.wsb")), false, "不该落 .wsb");
      assert.deepEqual(harness.controller.status(), { state: "off" });
    } finally {
      await harness.close();
    }
  });
});

describe("stop 的收尾链", () => {
  /** 起一局并进入 running（三例共用） */
  const startRunning = async (harness: Harness): Promise<FakeSandboxProcess> => {
    const startPromise = harness.controller.start();
    harness.announceBridge();
    assert.deepEqual(await startPromise, { ok: true });
    return requireProc(harness);
  };

  test("① 正常退出：退出事件即确认，off；兜底与升级都不发生", async () => {
    const escalated: number[] = [];
    const harness = await makeHarness({
      killTreeByPid: (pid) => escalated.push(pid),
      killFallbackMs: 30,
      killEscalationMs: 30,
    });
    try {
      const proc = await startRunning(harness);
      assert.deepEqual(await harness.controller.stop(), { ok: true, settled: false });
      assert.equal(harness.controller.status().state, "stopping", "stop() 回执只说这次调用，状态听推送");
      assert.equal(proc.killCount, 1, "第一次 kill 照常发");

      proc.emitExit(0);
      assert.deepEqual(harness.controller.status(), { state: "off" });
      // 两个窗口都过完之后也不许再有杀动作（定时器该被清掉）
      await sleep(150);
      assert.deepEqual(escalated, [], "确认退出之后不许升级杀");
      assert.equal(proc.killCount, 1);
      assert.deepEqual(harness.logs.filter((line) => /升级/.test(line)), []);
    } finally {
      await harness.close();
    }
  });

  test("② 永不退出：升级一次按 PID 杀进程树；仍不退才 off，且留下痕迹（不静默）", async () => {
    const escalated: number[] = [];
    const harness = await makeHarness({
      killTreeByPid: (pid) => escalated.push(pid),
      killFallbackMs: 30,
      killEscalationMs: 40,
    });
    try {
      const proc = await startRunning(harness);
      await harness.controller.stop();
      // 兜底窗口（30ms）→ 升级 → 升级窗口（40ms）→ off
      await waitFor(() => (harness.controller.status().state === "off" ? true : null), 2_000);
      assert.deepEqual(escalated, [4242], "兜底窗口到点应按 PID 升级杀一次");
      assert.ok(harness.logs.some((line) => /升级/.test(line)), harness.logs.join("\n"));
      assert.ok(harness.logs.some((line) => /仍未退出/.test(line)), harness.logs.join("\n"));
      assert.ok(harness.logs.some((line) => /手动结束/.test(line)), "痕迹要带上「怎么收拾」");
      assert.equal(proc.killCount, 1, "升级走的是 killTreeByPid，不再调 child.kill()");
      // 收尾之后不再有新的杀动作
      await sleep(100);
      assert.equal(escalated.length, 1);
    } finally {
      await harness.close();
    }
  });

  test("③ 没接升级杀（无 pid / 无注入点）→ 退回再调一次 child.kill()", async () => {
    const harness = await makeHarness({ killFallbackMs: 30, killEscalationMs: 30 });
    try {
      const proc = await startRunning(harness);
      await harness.controller.stop();
      await waitFor(() => (proc.killCount >= 2 ? true : null), 2_000);
      assert.equal(proc.killCount, 2, "第一次 kill + 升级时再调一次");
    } finally {
      await harness.close();
    }
  });
});

// ── 2026-10-23 Windows 更新后的新沙箱架构 ─────────────────────────────────
//
// 真机取证（秒级采样）：`WindowsSandbox.exe` 只是启动器——spawn 后 **0 秒就以 code 0 退出**，
// 把 VM 交给 `WindowsSandboxServer`（`WindowsSandboxClient` 时代结束）。旧代码把「child 退出」
// 当成「窗口被用户关了」，于是三处一起坏：
//   ① starting 阶段明明起得来的沙箱被判 error；
//   ② running 阶段再也没有「用户关窗」信号（这条不在本组测试的范围内）；
//   ③ stop 时 child 已经是 null → 没有 PID 可杀 → 留下 ~2.5GB 的 VM。
// 对策：① 启动器 code 0 / null 只记一笔、继续等桥；③ 启动前记沙箱侧进程基线，stop 时按
// 「现在有、基线里没有」的差集收，收尾仍要有退出证据（沿用 2026-10-14 的纪律）。

describe("新沙箱架构：启动器退出与基线差集收尾", () => {
  test("① starting 阶段启动器 exit 0 → 不失败，桥随后就绪 → running", async () => {
    const harness = await makeHarness({ listSandboxProcesses: () => [] });
    try {
      const startPromise = harness.controller.start();
      await waitFor(() => harness.spawned[0] ?? null);
      // 新架构的现实：启动器 0 秒退出，桥还在正常启动
      requireProc(harness).emitExit(0);
      await waitFor(() => (harness.logs.some((line) => /启动器已退出/.test(line)) ? true : null), {
        what: "启动器退出被记账",
      });
      assert.equal(harness.controller.status().state, "starting", "启动器退出不该被当成窗口被关");
      assert.ok(
        harness.logs.some((line) => /启动器已退出/.test(line)),
        `应留下一笔「启动器退出、由 Server 接管」的日志：${harness.logs.join(" | ")}`,
      );

      harness.announceBridge();
      assert.deepEqual(await startPromise, { ok: true });
      assert.equal(harness.controller.status().state, "running");
    } finally {
      await harness.close();
    }
  });

  test("②b running 阶段启动器退出但 VM 进程仍在 → 不宣布 off，转收尾链", async () => {
    let processes: Array<{ image: string; pid: number }> = [];
    const harness = await makeHarness({
      listSandboxProcesses: () => processes,
      requestGuestShutdown: async () => {},
      stopSettleMs: 60,
      stopObserveIntervalMs: 10,
      guestShutdownMs: 80,
      stopTotalTimeoutMs: 2_000,
      killFallbackMs: 60,
      killEscalationMs: 60,
      gracefulCloseMs: 60,
    });
    try {
      const startPromise = harness.controller.start();
      await waitFor(() => harness.spawned[0] ?? null);
      harness.announceBridge();
      assert.deepEqual(await startPromise, { ok: true });
      assert.equal(harness.controller.status().state, "running");

      // 桥已 running，启动器这时才退出（新架构里它随时可能退），而 VM 进程还在。
      processes = [{ image: "vmmemWindowsSandbox", pid: 501 }];
      requireProc(harness).emitExit(0);
      await waitFor(() => (harness.controller.status().state === "stopping" ? true : null), {
        what: "running 阶段的启动器退出应转入收尾链，而不是直接 off",
      });
      assert.notEqual(harness.controller.status().state, "off", "VM 进程还在时不允许宣布 off");

      // VM 真的退出之后才允许 off。
      processes = [];
      await waitFor(() => (harness.controller.status().state === "off" ? true : null), 3_000);
      assert.equal(harness.controller.status().state, "off");
    } finally {
      await harness.close();
    }
  });

  test("② starting 阶段启动器 exit 非 0 → 仍是真失败（原话带出）", async () => {
    const harness = await makeHarness({ listSandboxProcesses: () => [] });
    try {
      const startPromise = harness.controller.start();
      await waitFor(() => harness.spawned[0] ?? null, { what: "start() 跑到 spawn" });
      requireProc(harness).emitExit(3);
      const result = await startPromise;
      assert.equal(result.ok, false);
      assert.ok(result.ok === false && /就绪前就关闭了（exit code 3）/.test(result.error), result.ok ? "" : result.error);
      assert.equal(harness.controller.status().state, "error");
    } finally {
      await harness.close();
    }
  });

  test("③ stop 且 child 已为 null：只杀基线之外的新 PID，全部消失才 off", async () => {
    // 基线 = 别人的沙箱 / 上一局的残留；这只沙箱起来后多出 4100 / 4101
    let alive: SandboxProcessInfo[] = [{ image: "vmwp.exe", pid: 1000 }];
    const killed: number[] = [];
    const harness = await makeHarness({
      killFallbackMs: 60,
      killEscalationMs: 60,
      listSandboxProcesses: () => alive,
      killTreeByPid: (pid) => {
        killed.push(pid);
        alive = alive.filter((current) => current.pid !== pid);
      },
    });
    try {
      const startPromise = harness.controller.start();
      await waitFor(() => harness.spawned[0] ?? null);
      // 启动器把 VM 拉起来之后，沙箱侧才出现这两个
      alive = [
        { image: "vmwp.exe", pid: 1000 },
        { image: "WindowsSandboxServer.exe", pid: 4100 },
        { image: "WindowsSandboxRemoteSessi", pid: 4101 },
      ];
      requireProc(harness).emitExit(0); // 新架构：启动器立刻走了，于是 stop 时 child 为 null
      harness.announceBridge();
      assert.deepEqual(await startPromise, { ok: true });

      assert.deepEqual(await harness.controller.stop(), { ok: true, settled: false });
      await waitFor(() => (harness.controller.status().state === "off" ? true : null));
      assert.deepEqual(killed, [4100, 4101], "只杀我们这只沙箱新起的两个，基线里的 1000 不许碰");
      assert.deepEqual(harness.controller.status(), { state: "off" });
    } finally {
      await harness.close();
    }
  });

  test("④ stop 且 PID 一直不消失：升级再杀一次 → 到预算转 error，不假装 off", async () => {
    let alive: SandboxProcessInfo[] = [{ image: "vmwp.exe", pid: 1000 }];
    const killed: number[] = [];
    const harness = await makeHarness({
      killFallbackMs: 40,
      killEscalationMs: 40,
      stopObserveIntervalMs: 10,
      stopTotalTimeoutMs: 400,
      listSandboxProcesses: () => alive, // 装死：taskkill 打不动
      killTreeByPid: (pid) => killed.push(pid),
    });
    try {
      const startPromise = harness.controller.start();
      await waitFor(() => harness.spawned[0] ?? null);
      alive = [
        { image: "vmwp.exe", pid: 1000 },
        { image: "WindowsSandboxServer.exe", pid: 4100 },
      ];
      requireProc(harness).emitExit(0);
      harness.announceBridge();
      assert.deepEqual(await startPromise, { ok: true });

      await harness.controller.stop();
      await waitFor(() => (harness.controller.status().state === "error" ? true : null), 3_000);
      assert.deepEqual(killed, [4100, 4100], "兜底窗口没消失 → 升级再杀一次");
      assert.ok(
        harness.logs.some((line) => /可能未退出/.test(line)),
        `收尾要留痕，不能静默：${harness.logs.join(" | ")}`,
      );
      const status = harness.controller.status();
      assert.equal(status.state, "error", "VM 还在就不许宣布 off（UI 干净、机器里留着 3~6GB）");
      assert.ok(status.state === "error" && /4100/.test(status.message), status.state === "error" ? status.message : "");
      assert.ok(status.state === "error" && /任务管理器/.test(status.message), "错误里要给一句能照做的清理指引");
    } finally {
      await harness.close();
    }
  });

  test("⑤ race：stop 时一只都没看到，VM 200ms 后才出现 → 不许宣布 off，随后收干净才 off", async () => {
    // 2026-10-27 真机泄漏的时序：启动器 exit 0 → stop() 时基线差集为空 → VM 随后起来。
    let alive: SandboxProcessInfo[] = [];
    const killed: number[] = [];
    const harness = await makeHarness({
      stopSettleMs: 2_000,
      stopObserveIntervalMs: 20,
      gracefulCloseMs: 200,
      killFallbackMs: 200,
      killEscalationMs: 200,
      stopTotalTimeoutMs: 3_000,
      listSandboxProcesses: () => alive,
      closeSandboxWindow: () => {
        // 关窗后整条链自己退（真机 9~12s，这里立刻模拟）
        alive = [];
      },
      killTreeByPid: (pid) => {
        killed.push(pid);
        alive = alive.filter((process) => process.pid !== pid);
      },
    });
    try {
      const startPromise = harness.controller.start();
      await waitFor(() => harness.spawned[0] ?? null);
      requireProc(harness).emitExit(0); // 启动器走了，此时还没有任何沙箱侧进程
      harness.announceBridge();
      assert.deepEqual(await startPromise, { ok: true });

      await harness.controller.stop();
      // stop() 刚回来时差集还是空的：绝不能在 VM 出现前就宣布 off
      await sleep(100);
      assert.equal(harness.controller.status().state, "stopping", "空列表不能当即结论（这就是泄漏的入口）");

      // VM 现在才起来
      alive = [
        { image: "WindowsSandboxServer.exe", pid: 5100 },
        { image: "WindowsSandboxRemoteSession.exe", pid: 5101 },
        { image: "vmwp.exe", pid: 5102 },
        { image: "vmmemWindowsSandbox", pid: 5103 },
      ];
      await waitFor(() => (harness.controller.status().state === "off" ? true : null), 3_000);
      assert.deepEqual(killed, [], "有 RemoteSession 就走优雅关窗，不强杀");
      assert.ok(
        harness.logs.some((line) => /关闭沙箱窗口（pid 5101/.test(line)),
        `要认出来晚到的 VM 并去关它的窗口：${harness.logs.join(" | ")}`,
      );
    } finally {
      await harness.close();
    }
  });

  test("⑥ 观察窗口真的是空的：连续几轮 + 看满窗口之后才 off（不是第一次就 off）", async () => {
    const harness = await makeHarness({
      stopSettleMs: 150,
      stopObserveIntervalMs: 20,
      listSandboxProcesses: () => [], // 一直没有进程
    });
    try {
      const startPromise = harness.controller.start();
      await waitFor(() => harness.spawned[0] ?? null);
      requireProc(harness).emitExit(0);
      harness.announceBridge();
      assert.deepEqual(await startPromise, { ok: true });

      await harness.controller.stop();
      await sleep(80);
      assert.equal(harness.controller.status().state, "stopping", "窗口没看满不许 off");
      await waitFor(() => (harness.controller.status().state === "off" ? true : null), 2_000);
    } finally {
      await harness.close();
    }
  });

  test("⑦ vmmemWindowsSandbox 只观测不杀：只剩它时等它消失，不向它发 taskkill", async () => {
    let alive: SandboxProcessInfo[] = [{ image: "vmwp.exe", pid: 1000 }];
    const killed: number[] = [];
    const harness = await makeHarness({
      stopObserveIntervalMs: 10,
      killFallbackMs: 40,
      killEscalationMs: 40,
      stopTotalTimeoutMs: 600,
      listSandboxProcesses: () => alive,
      killTreeByPid: (pid) => {
        killed.push(pid);
        alive = alive.filter((process) => process.pid !== pid);
      },
    });
    try {
      const startPromise = harness.controller.start();
      await waitFor(() => harness.spawned[0] ?? null);
      alive = [
        { image: "vmwp.exe", pid: 1000 },
        { image: "vmwp.exe", pid: 6100 },
        { image: "vmmemWindowsSandbox", pid: 6101 },
      ];
      requireProc(harness).emitExit(0);
      harness.announceBridge();
      assert.deepEqual(await startPromise, { ok: true });

      await harness.controller.stop();
      // 只剩 VM 内存进程：不该对它 taskkill，要接着等
      await sleep(120);
      assert.deepEqual(killed, [6100], "只杀可杀的（vmwp），vmmem 不碰");
      assert.equal(harness.controller.status().state, "stopping", "VM 内存进程还在 = VM 还没关，接着等");
      alive = [{ image: "vmwp.exe", pid: 1000 }]; // VM 自己收尾了
      await waitFor(() => (harness.controller.status().state === "off" ? true : null), 2_000);
    } finally {
      await harness.close();
    }
  });
});

// ── 优雅关窗（2026-10-23 真机验收补的一层）─────────────────────────────────
//
// 强杀能杀掉 Server / RemoteSession，**但 VM 不退**：vmwp.exe + vmmemWindowsSandbox
// （3.4GB）继续占着，vmwp 自己 taskkill 还是拒绝访问。等于「关窗但泄漏 VM」。
// 正确收尾是关掉 RemoteSession 的窗口（等价用户点 X）**并替他按下沙箱自己的确认框**：
// 只发 WM_CLOSE 会停在「Are you sure…? [Ok] [Cancel]」上没人按，真机 9~12 秒是把 Ok 按下去
// 之后的数字。所以 stopOrphans 的第一级是优雅关窗（含确认），强杀只是退路。

describe("graceful close：先关窗，关不掉才强杀", () => {
  /** 起一局，启动器 0 秒退出，沙箱侧出现 Server + RemoteSession + vmwp 三个进程 */
  const startNewArch = async (
    harness: Harness,
    onSpawned: () => void,
  ): Promise<void> => {
    const startPromise = harness.controller.start();
    await waitFor(() => harness.spawned[0] ?? null);
    onSpawned();
    requireProc(harness).emitExit(0);
    harness.announceBridge();
    assert.deepEqual(await startPromise, { ok: true });
  };

  test("① 有 RemoteSession：先关窗（含确认框 Ok），PID 优雅消失后不再强杀", async () => {
    const closed: number[] = [];
    const killed: number[] = [];
    let alive: SandboxProcessInfo[] = [{ image: "vmwp.exe", pid: 1000 }];
    const harness = await makeHarness({
      killFallbackMs: 60,
      killEscalationMs: 60,
      gracefulCloseMs: 200,
      listSandboxProcesses: () => alive,
      closeSandboxWindow: (pid) => {
        closed.push(pid);
        // 真机语义：关窗后整条链自己退（这里立刻模拟，省时间）
        alive = [{ image: "vmwp.exe", pid: 1000 }];
      },
      killTreeByPid: (pid) => killed.push(pid),
    });
    try {
      await startNewArch(harness, () => {
        alive = [
          { image: "vmwp.exe", pid: 1000 },
          { image: "WindowsSandboxServer.exe", pid: 4200 },
          { image: "WindowsSandboxRemoteSession.exe", pid: 4300 },
        ];
      });

      assert.deepEqual(await harness.controller.stop(), { ok: true, settled: false });
      await waitFor(() => (harness.controller.status().state === "off" ? true : null));
      assert.deepEqual(closed, [4300], "关窗只发给 RemoteSession（窗口进程），不发 Server / vmwp");
      assert.deepEqual(killed, [], "优雅关窗生效后不许再强杀——强杀会把 VM 留给宿主");
      assert.ok(harness.logs.some((line) => /关闭沙箱窗口/.test(line)), harness.logs.join(" | "));
    } finally {
      await harness.close();
    }
  });

  test("② 关了窗但 PID 不消失 → 退回强杀升级链，最后转 error（不假装 off）", async () => {
    const closed: number[] = [];
    const killed: number[] = [];
    let alive: SandboxProcessInfo[] = [{ image: "vmwp.exe", pid: 1000 }];
    const harness = await makeHarness({
      killFallbackMs: 40,
      killEscalationMs: 40,
      gracefulCloseMs: 40,
      stopObserveIntervalMs: 10,
      stopTotalTimeoutMs: 400,
      listSandboxProcesses: () => alive, // 装死：窗口不理会关窗确认，taskkill 也打不动
      closeSandboxWindow: (pid) => {
        closed.push(pid);
      },
      killTreeByPid: (pid) => killed.push(pid),
    });
    try {
      await startNewArch(harness, () => {
        alive = [
          { image: "vmwp.exe", pid: 1000 },
          { image: "WindowsSandboxRemoteSession.exe", pid: 4300 },
        ];
      });

      await harness.controller.stop();
      await waitFor(() => (harness.controller.status().state === "error" ? true : null), 3_000);
      assert.deepEqual(closed, [4300]);
      assert.deepEqual(killed, [4300, 4300], "优雅关闭没生效 → 兜底强杀 + 升级再杀一次");
      assert.ok(harness.logs.some((line) => /退回强杀/.test(line)), harness.logs.join(" | "));
      assert.ok(harness.logs.some((line) => /可能未退出/.test(line)), "最终仍要留痕，不静默");
    } finally {
      await harness.close();
    }
  });
});

// ── guest 关机：关沙箱的首选路径（2026-11-13）─────────────────────────────────
//
// 为什么加了这一级：真机诊断三次，关窗脚本 19–33 秒里 PowerShell 启动 2.9–7 秒、
// `Add-Type System.Windows.Forms` 9.4–18.8 秒，而真正的关窗动作只要 8 毫秒；机器忙时
// PowerShell 启动还要 20–29 秒。于是 45 秒预算必然穿 → 脚本被杀 → 强杀 → 漏 3.4GB 孤儿 VM。
// guest 自己 shutdown 实测：命令↔回执 29ms、整条链 19.3 秒清空、不弹确认框。
// 这一组盯三件事：**首选**、**刚起就关走另一套预算**、**失败才轮到关窗**。

describe("guest 关机：首选路径", () => {
  const startNewArch = async (harness: Harness, onSpawned: () => void): Promise<void> => {
    const startPromise = harness.controller.start();
    await waitFor(() => harness.spawned[0] ?? null);
    onSpawned();
    requireProc(harness).emitExit(0);
    harness.announceBridge();
    assert.deepEqual(await startPromise, { ok: true });
  };

  test("① 桥在跑：先让 guest 自己关机，进程清零后不关窗、不强杀", async () => {
    const requested: string[] = [];
    const closed: number[] = [];
    const killed: number[] = [];
    let alive: SandboxProcessInfo[] = [];
    const harness = await makeHarness({
      stopObserveIntervalMs: 10,
      stopSettleMs: 30,
      listSandboxProcesses: () => alive,
      requestGuestShutdown: async (outDir) => {
        requested.push(outDir);
        // 真机语义：shutdown 之后整条链自己退（实测 19.3 秒；这里立刻模拟）
        alive = [];
      },
      closeSandboxWindow: (pid) => {
        closed.push(pid);
      },
      killTreeByPid: (pid) => killed.push(pid),
    });
    try {
      await startNewArch(harness, () => {
        alive = [
          { image: "vmwp.exe", pid: 1000 },
          { image: "WindowsSandboxServer.exe", pid: 4200 },
          { image: "WindowsSandboxRemoteSession.exe", pid: 4300 },
        ];
      });

      await harness.controller.stop();
      await waitFor(() => (harness.controller.status().state === "off" ? true : null));
      assert.equal(requested.length, 1, "stop 要先请求 guest 关机");
      assert.ok(requested[0]?.endsWith("out") === true, `请求要带 out 目录（关机请求文件住在那）：${String(requested[0])}`);
      assert.deepEqual(closed, [], "guest 关机生效后不许再关窗（那要付 PowerShell + Add-Type 的 20~30 秒）");
      assert.deepEqual(killed, [], "更不许强杀——强杀会把 VM 留给宿主");
      assert.ok(harness.logs.some((line) => /让 guest 自己关机/.test(line)), harness.logs.join(" | "));
    } finally {
      await harness.close();
    }
  });

  test("② guest 关机没生效 → 退到关窗，关窗也没生效 → 才强杀（顺序不许反）", async () => {
    const order: string[] = [];
    const closed: number[] = [];
    const killed: number[] = [];
    let alive: SandboxProcessInfo[] = [];
    const harness = await makeHarness({
      stopObserveIntervalMs: 10,
      stopSettleMs: 30,
      guestShutdownMs: 40,
      gracefulCloseMs: 40,
      killFallbackMs: 40,
      killEscalationMs: 40,
      stopTotalTimeoutMs: 2_000,
      listSandboxProcesses: () => alive,
      requestGuestShutdown: async () => {
        order.push("guest");
      },
      closeSandboxWindow: (pid) => {
        order.push("close");
        closed.push(pid);
      },
      killTreeByPid: (pid) => {
        order.push("kill");
        killed.push(pid);
      },
    });
    try {
      await startNewArch(harness, () => {
        alive = [
          { image: "vmwp.exe", pid: 1000 },
          { image: "WindowsSandboxRemoteSession.exe", pid: 4300 },
        ];
      });

      await harness.controller.stop();
      await waitFor(() => (harness.controller.status().state === "error" ? true : null), 5_000);
      assert.equal(order[0], "guest", "第一级必须是 guest 关机");
      assert.equal(order[1], "close", "第二级才是关窗脚本");
      assert.ok(order.includes("kill"), "两级都不成才强杀");
      assert.deepEqual(closed, [4300], "关窗只发给 RemoteSession（窗口进程）");
      assert.ok(harness.logs.some((line) => /guest 关机 .* 没等到沙箱退出/.test(line)), harness.logs.join(" | "));
      assert.ok(harness.logs.some((line) => /1–2 分钟内退干净/.test(line)), "最后的报错要诚实且可照做");
    } finally {
      await harness.close();
    }
  });

  test("③ 刚起就关：用 boot 预算（命令通道还没通，等的是桥登入），不因短预算提前强杀", async () => {
    const requested: string[] = [];
    const killed: number[] = [];
    const closed: number[] = [];
    let alive: SandboxProcessInfo[] = [];
    const harness = await makeHarness({
      stopObserveIntervalMs: 10,
      stopSettleMs: 30,
      // 运行中那一档故意给得很短：如果代码错用了它，这一局就会掉进强杀
      guestShutdownMs: 20,
      guestBootShutdownMs: 600,
      listSandboxProcesses: () => alive,
      requestGuestShutdown: async (outDir) => {
        requested.push(outDir);
        // 桥登入需要时间：模拟 150ms 后 VM 自己退（比 guestShutdownMs 长、比 boot 短）
        setTimeout(() => {
          alive = [];
        }, 150);
      },
      // 刚起就关时窗口可能还关得掉：这条分支两条路并行跑（谁先清空算谁的），
      // 所以这里记下调用，不再要求「绝不关窗」。
      closeSandboxWindow: (pid) => {
        closed.push(pid);
      },
      killTreeByPid: (pid) => killed.push(pid),
    });
    try {
      const startPromise = harness.controller.start();
      await waitFor(() => harness.spawned[0] ?? null);
      alive = [
        { image: "vmwp.exe", pid: 1000 },
        { image: "WindowsSandboxRemoteSession.exe", pid: 4300 },
      ];

      assert.deepEqual(await harness.controller.stop(), { ok: true, settled: false });
      // 新架构：启动器在 starting 阶段秒退。**必须在 stop 之后再发**——它走 onChildExit
      // 也会触发收尾链，这一下正好验「每局只起一条链」（日志里不能出现两遍「让 guest 自己关机」）。
      requireProc(harness).emitExit(0);
      await waitFor(() => (harness.controller.status().state === "off" ? true : null), 3_000);
      await Promise.race([startPromise, sleep(50)]);
      assert.equal(requested.length, 1, "一次 stop 只许请求一次 guest 关机（启动器退出不该再起一条链）");
      assert.equal(
        harness.logs.filter((line) => /让 guest 自己关机/.test(line)).length,
        1,
        "收尾链只能有一条：stop() 与 onChildExit 都会走到这里",
      );
      assert.deepEqual(closed, [4300], "刚起就关时关窗脚本并行跑一份（窗口这时可能还关得掉）");
      assert.deepEqual(killed, [], "boot 预算内自己退完了，不许强杀");
      assert.ok(
        harness.logs.some((line) => /shutdown\.request/.test(line)),
        "刚起就关要说明走的是 shutdown.request（命令通道还没通）",
      );
    } finally {
      await harness.close();
    }
  });

  test("④ start() 先清掉上一局遗留的 shutdown.request（否则新沙箱一登入就被自己关掉）", async () => {
    const harness = await makeHarness();
    try {
      // 上一局停在 starting 时点了停止：请求文件落下，但桥没来得及登入
      const outDir = join(harness.dir, "out");
      await mkdir(outDir, { recursive: true });
      await writeFile(join(outDir, "shutdown.request"), "2026-11-13T00:00:00.000Z", "utf8");

      const startPromise = harness.controller.start();
      await waitFor(() => harness.spawned[0] ?? null);
      requireProc(harness).emitExit(0);
      harness.announceBridge();
      assert.deepEqual(await startPromise, { ok: true });
      assert.equal(existsSync(join(outDir, "shutdown.request")), false, "开新局必须先把上一局的关机请求清掉");
    } finally {
      await harness.close();
    }
  });
});

// ── agent 工具的 guest 命令下发（PR2：click / type / key / scroll）────────────

describe("guest 命令下发", () => {
  /**
   * 把桥看到的请求收窄成 Record，断言字段用。sentAt 是内部时间戳（每次不同），
   * 这里剥掉；它本身由下面那条 every 断言统一检查。
   */
  const fieldsOf = (harness: Harness, index: number): Record<string, unknown> => {
    const rest = { ...(harness.requests[index] as unknown as Record<string, unknown>) };
    delete rest.sentAt;
    // commandId（命令幂等，0.18.0）是每条内部请求都盖的，形状见下一条断言
    delete rest.commandId;
    return rest;
  };

  test("不在 running → 直接拒绝（消息里带“去哪儿启动”），一个 req 都不落盘", async () => {
    const harness = await makeHarness();
    try {
      const result = await harness.controller.guestCommand("click", { x: 1, y: 2 });
      assert.equal(result.ok, false);
      assert.ok(result.ok === false && /没有在运行/.test(result.error));
      assert.ok(result.ok === false && /设置 › 电脑使用/.test(result.error));
      assert.deepEqual(harness.requests, [], "闸门在写文件之前，不该有任何请求");
    } finally {
      await harness.close();
    }
  });

  test("running 时经文件协议下发：命令名与字段原样到桥，req/resp 清干净", async () => {
    const harness = await makeHarness();
    try {
      const startPromise = harness.controller.start();
      // 所有命令都答 ok（含 ping）；默认应答器只答 ping，装死会让 click 等到超时
      harness.announceBridge({ respond: () => ({ resp: { ok: true } }) });
      await startPromise;

      assert.deepEqual(
        await harness.controller.guestCommand("click", { x: 100, y: 200, button: "right", double: true }),
        { ok: true, resp: { ok: true } },
      );
      assert.deepEqual(
        await harness.controller.guestCommand("type", { text: "你好" }),
        { ok: true, resp: { ok: true } },
      );
      assert.deepEqual(await harness.controller.guestCommand("key", { key: "alt+f4" }), { ok: true, resp: { ok: true } });
      assert.deepEqual(await harness.controller.guestCommand("scroll", { x: 5, y: 6, deltaY: -120 }), {
        ok: true,
        resp: { ok: true },
      });

      const commands = harness.requests.slice(1).map((req) => req.command);
      assert.deepEqual(commands, ["click", "type", "key", "scroll"]);
      // 内部字段：每条命令都盖发出时刻（桥用它给取消标记判新旧）
      assert.ok(
        harness.requests.every((req) => typeof (req as unknown as Record<string, unknown>)["sentAt"] === "number"),
        "每条 guest 命令都应带 sentAt",
      );
      // 命令幂等（0.18.0）：每条内部请求都带一个宿主生成的 commandId（模型工具契约里没有它）
      assert.ok(
        harness.requests.every((req) => {
          const id = (req as unknown as Record<string, unknown>)["commandId"];
          return typeof id === "string" && id.startsWith("cid-");
        }),
        "每条 guest 命令都应带 commandId",
      );
      // 序号从 1 起：start() 把上一局的序号归零，桥的快路径（直探 cmd-000001）第一条即命中
      assert.deepEqual(harness.requests.map((req) => req.seq), [1, 2, 3, 4, 5]);
      // 点击 / 滚动多一个准入白名单字段（应用级准入，0.11.0）；没注入 getter 时是内置默认
      assert.deepEqual(fieldsOf(harness, 1), {
        seq: 2,
        command: "click",
        x: 100,
        y: 200,
        button: "right",
        double: true,
        allowExe: DEFAULT_ALLOW_EXE,
      });
      // type / key 没有目标坐标（打到前台焦点），不带准入字段
      assert.deepEqual(fieldsOf(harness, 2), { seq: 3, command: "type", text: "你好" });
      assert.deepEqual(fieldsOf(harness, 3), { seq: 4, command: "key", key: "alt+f4" });
      assert.deepEqual(fieldsOf(harness, 4), {
        seq: 5,
        command: "scroll",
        x: 5,
        y: 6,
        deltaY: -120,
        allowExe: DEFAULT_ALLOW_EXE,
      });

      const left = await readdir(join(harness.dir, "out", COMPUTER_USE_CMD_DIR));
      assert.deepEqual(left, [], `应清理干净，实际残留：${left.join(", ")}`);
    } finally {
      await harness.close();
    }
  });

  test("让路回执（桥 0.11.0）：yielded / waitedMs 原样带到 agent 工具层，其它命令的回执形状不变", async () => {
    const harness = await makeHarness();
    try {
      const startPromise = harness.controller.start();
      harness.announceBridge({
        respond: (req) => {
          if (req.command === "ping") return { resp: { ok: true } };
          // 只有 click 的那一次被推迟：其余命令的回执里没有这两个字段
          if (req.command === "click") return { resp: { ok: true, yielded: true, waitedMs: 850 } };
          if (req.command === "type") return { resp: { ok: true, yielded: true } };
          if (req.command === "key") return { resp: { ok: true, yielded: "yes", waitedMs: "900" } };
          return { resp: { ok: true, waitedMs: 500 } };
        },
      });
      await startPromise;

      assert.deepEqual(await harness.controller.guestCommand("click", { x: 1, y: 2 }), {
        ok: true,
        resp: { ok: true, yielded: true, waitedMs: 850 },
        yielded: true,
        waitedMs: 850,
      });
      // 桥只给 yielded、没给 waitedMs：回执也不编一个 0 出来（“没数据”和“等了 0ms”不是一件事）
      assert.deepEqual(await harness.controller.guestCommand("type", { text: "x" }), {
        ok: true,
        resp: { ok: true, yielded: true },
        yielded: true,
      });
      // 形状守卫：不是字面 true / 不是数字就不当让路（回执退回改前的形状）
      assert.deepEqual(await harness.controller.guestCommand("key", { key: "enter" }), {
        ok: true,
        resp: { ok: true, yielded: "yes", waitedMs: "900" },
      });
      // waitedMs 孤零零出现（没有 yielded）也不当让路
      assert.deepEqual(await harness.controller.guestCommand("scroll", { x: 1, y: 2, deltaY: 1 }), {
        ok: true,
        resp: { ok: true, waitedMs: 500 },
      });
    } finally {
      await harness.close();
    }
  });

  test("桥回错误响应（不认识的键名）→ 原话带出", async () => {
    const harness = await makeHarness();
    try {
      const startPromise = harness.controller.start();
      harness.announceBridge({
        respond: (req) =>
          req.command === "ping"
            ? { resp: { ok: true } }
            : { resp: { ok: false, error: "不认识的按键名：hyper" } },
      });
      await startPromise;
      const result = await harness.controller.guestCommand("key", { key: "hyper+x" });
      assert.deepEqual(result, { ok: false, error: "不认识的按键名：hyper" });
    } finally {
      await harness.close();
    }
  });

  test("桥明确拒绝时把回执的 delivery 带出去（老桥的 failed 归一为 refused = 确定没发出去）", async () => {
    const harness = await makeHarness();
    try {
      const startPromise = harness.controller.start();
      harness.announceBridge({
        respond: (req) =>
          req.command === "ping"
            ? { resp: { ok: true } }
            : { resp: { ok: false, error: "click 需要整数 x 与 y（沙箱物理像素）", delivery: "failed" } },
      });
      await startPromise;
      assert.deepEqual(await harness.controller.guestCommand("click", { x: 1, y: 2 }), {
        ok: false,
        error: "click 需要整数 x 与 y（沙箱物理像素）",
        delivery: "refused",
      });
    } finally {
      await harness.close();
    }
  });

  test("准入白名单：设置里的 allowedApps 追加在内置默认之后下发；读失败退回默认", async () => {
    const harness = await makeHarness({ allowedApps: () => ["notepad.exe", "C:\\Tools\\calc.exe"] });
    try {
      const startPromise = harness.controller.start();
      harness.announceBridge({ respond: () => ({ resp: { ok: true } }) });
      await startPromise;
      await harness.controller.guestCommand("click", { x: 1, y: 2 });
      assert.deepEqual(
        (fieldsOf(harness, 1) as Record<string, unknown>)["allowExe"],
        `${DEFAULT_ALLOW_EXE},notepad.exe,calc.exe`,
        "内置默认在前、用户项规范化后追加",
      );
    } finally {
      await harness.close();
    }

    const broken = await makeHarness({
      allowedApps: () => {
        throw new Error("settings 读不动");
      },
    });
    try {
      const startPromise = broken.controller.start();
      broken.announceBridge({ respond: () => ({ resp: { ok: true } }) });
      await startPromise;
      await broken.controller.guestCommand("click", { x: 1, y: 2 });
      assert.equal((fieldsOf(broken, 1) as Record<string, unknown>)["allowExe"], DEFAULT_ALLOW_EXE);
      assert.ok(broken.logs.some((line) => /准入白名单/.test(line)), "读失败要留一行痕，不静默");
    } finally {
      await broken.close();
    }
  });

  test("回执里的准入信息抬上来：bypassed + targetExe 原样进工具回执；老桥没有字段就照旧", async () => {
    const harness = await makeHarness();
    try {
      const startPromise = harness.controller.start();
      harness.announceBridge({
        respond: (req) =>
          req.command === "ping"
            ? { resp: { ok: true } }
            : { resp: { ok: true, admission: "bypassed", targetExe: "notepad.exe", targetPid: 400 } },
      });
      await startPromise;
      assert.deepEqual(await harness.controller.guestCommand("click", { x: 1, y: 2 }), {
        ok: true,
        resp: { ok: true, admission: "bypassed", targetExe: "notepad.exe", targetPid: 400 },
        admission: { admission: "bypassed", targetExe: "notepad.exe", targetPid: 400 },
      });
      // 不认识的 verdict（以后桥加了新值）：当作没有，不让它流进 UI
      const weird = await harness.controller.guestCommand("click", { x: 3, y: 4 });
      assert.equal(weird.ok, true);
    } finally {
      await harness.close();
    }
  });

  test("桥死了不回 → 超时错误原话带出", async () => {
    const harness = await makeHarness({ guestTimeoutMs: 300 });
    try {
      const startPromise = harness.controller.start();
      harness.announceBridge(); // 默认应答器只答 ping
      await startPromise;
      const result = await harness.controller.guestCommand("click", { x: 1, y: 2 });
      assert.equal(result.ok, false);
      assert.ok(result.ok === false && /没有响应/.test(result.error));
    } finally {
      await harness.close();
    }
  });
});

/**
 * 能力声明里的 evidence（证据级别）——**必须与实现同源**。
 * 这个后端有 UIA（uia-list / uia-act 就在用），所以它真的能读回控件值；
 * 声明成别的（比如 window / none）会让工具层把本来能确认的动作降级、或反过来伪造确认。
 */
describe("能力声明：证据级别与实现同源（L2 / WSB）", () => {
  test("有 UIA 控件树 ⇒ evidence 必须是 value", () => {
    assert.equal(WSB_CAPABILITIES.uia, true, "WSB 有 UIA（uia-list / uia-act 在用）");
    assert.equal(WSB_CAPABILITIES.evidence, "value");
    // provider.ts 的一致性规则：uia ⇒ value；否则 windows ⇒ window；否则 none
    const implied = WSB_CAPABILITIES.uia ? "value" : WSB_CAPABILITIES.windows ? "window" : "none";
    assert.equal(WSB_CAPABILITIES.evidence, implied, "声明得比实现高就是伪造证据");
  });
});

// ── 双语：车道闸门的拒绝文案跟界面语言走（2026-11-28）──────────────────────

describe("车道闸门文案：双语", () => {
  test("英文界面下「没有在运行」那句是英文，中文界面下是中文原文", async () => {
    setComputerUseUiLanguage("en");
    const english = await makeHarness();
    try {
      const shot = await english.controller.screenshot();
      assert.equal(shot.ok, false);
      const message = shot.ok === false ? shot.error : "";
      assert.doesNotMatch(message, /[一-鿿]/);
      // 英文句子要能指路（设置页的位置在两种语言里都得说清）
      assert.match(message, /Settings/);
    } finally {
      await english.close();
    }

    setComputerUseUiLanguage("zh");
    const chinese = await makeHarness();
    try {
      const shot = await chinese.controller.screenshot();
      assert.ok(shot.ok === false && /没有在运行/.test(shot.error));
    } finally {
      await chinese.close();
    }
  });
});

// ── 桥端取消标记（0.17.0）────────────────────────────────────────────────

describe("取消标记：路径安全与会话归一化", () => {
  test("cancelGuest 把标记写进 out/cancel/<安全化会话 id>.json", async () => {
    const harness = await makeHarness();
    try {
      await harness.controller.cancelGuest("..\\evil/中文会话");
      const cancelDir = join(harness.dir, "out", "cancel");
      const files = await readdir(cancelDir);
      const expected = `${safeBrowserSessionId("..\\evil/中文会话")}.json`;
      assert.deepEqual(files, [expected]);
      assert.doesNotMatch(expected, /[\/]|\.\./);
      // 标记带毫秒 cancelledAt：桥用它和请求的 sentAt 比，判断是这一轮取消还是旧标记
      const marker = JSON.parse(await readFile(join(cancelDir, expected), "utf8")) as { cancelledAt?: unknown };
      assert.equal(typeof marker.cancelledAt, "number");

      // 同一个会话重复取消是幂等的：覆盖同一个文件，不新增
      await harness.controller.cancelGuest("..\\evil/中文会话");
      assert.deepEqual(await readdir(cancelDir), [expected]);
    } finally {
      await harness.close();
    }
  });
});

// ── Windows Sandbox CLI（24H2+，PR3 可靠性）──────────────────────────────
//
// CLI 是**可选的更准信息源**：能 list 就用它认「有没有别的沙箱 / 哪只是我们的」，
// 停的时候只按记录到的 id 发 wsb stop；探测不到 / 旧版 / 命令失败任何时候都回退到
// 现有的 .wsb + tasklist + PID 收尾。这里用假 CLI（不真起 wsb.exe / 沙箱）。

function fakeWsbCli(options: {
  available?: boolean;
  commands?: Array<"list" | "stop" | "connect" | "share" | "exec">;
  listAnswers?: WsbInstance[][];
  /** 动态 list（优先于 listAnswers）：模拟「实例一直没退」等时序 */
  listFn?: () => WsbInstance[];
  failList?: boolean;
} = {}) {
  const calls: string[] = [];
  const answers = [...(options.listAnswers ?? [])];
  const port = {
    probe: async () => ({
      available: options.available ?? true,
      version: "10.0.26100.1",
      commands: options.commands ?? (["list", "stop", "connect", "share", "exec"] as const).slice(),
      reason: null,
    }),
    supports: (command: string) =>
      (options.commands ?? ["list", "stop", "connect", "share", "exec"]).includes(command as never),
    list: async (): Promise<WsbInstance[]> => {
      calls.push("list");
      if (options.failList === true) throw new Error("wsb list 失败：0x80070005");
      if (options.listFn !== undefined) return options.listFn();
      const next = answers.shift();
      return next ?? [];
    },
    stop: async (id: string): Promise<void> => {
      calls.push(`stop:${id}`);
    },
    connect: async (id: string): Promise<void> => {
      calls.push(`connect:${id}`);
    },
    share: async (id: string, path: string, options?: { sandboxPath?: string; allowWrite?: boolean }): Promise<void> => {
      calls.push(`share:${id}:${path}:${options?.sandboxPath ?? ""}:${options?.allowWrite === true ? "w" : "r"}`);
    },
    exec: async (
      id: string,
      command: string,
      runAs: "ExistingLogin" | "System",
      options?: { workingDirectory?: string },
    ): Promise<{ stdout: string; stderr: string }> => {
      calls.push(`exec:${id}:${runAs}:${options?.workingDirectory ?? ""}:${command}`);
      return { stdout: "", stderr: "" };
    },
  };
  return { port, calls };
}

describe("B5：Server 残留不挡重启 / 真实实例仍拒绝 / stop 不假 off", () => {
  test("Server-only 残留（wsb list 无实例）→ 放行启动", async () => {
    const alive: SandboxProcessInfo[] = [{ image: "WindowsSandboxServer.exe", pid: 900 }];
    const cli = fakeWsbCli({ listAnswers: [[], [{ id: "wsb-mine" }]] });
    const harness = await makeHarness({
      wsbCli: cli.port,
      listSandboxProcesses: () => alive,
    });
    try {
      const startPromise = harness.controller.start();
      await waitFor(() => harness.spawnedWsb[0] ?? null, { timeoutMs: 10_000, what: "start() 跑到 spawn" });
      harness.announceBridge();
      assert.deepEqual(await startPromise, { ok: true });
      assert.equal(harness.controller.status().state, "running");
      assert.ok(
        harness.logs.some((line) => line.includes("WindowsSandboxServer") && line.includes("broker")),
        `应记录 Server 只是 broker 残留：${harness.logs.join(" | ")}`,
      );
    } finally {
      await harness.close();
    }
  });

  test("没有 CLI 时 Server-only 残留也放行（退化为只认 RemoteSession）", async () => {
    const alive: SandboxProcessInfo[] = [{ image: "WindowsSandboxServer.exe", pid: 901 }];
    const harness = await makeHarness({ listSandboxProcesses: () => alive });
    try {
      const startPromise = harness.controller.start();
      await waitFor(() => harness.spawnedWsb[0] ?? null, { timeoutMs: 10_000, what: "start() 跑到 spawn" });
      harness.announceBridge();
      assert.deepEqual(await startPromise, { ok: true });
      assert.equal(harness.controller.status().state, "running");
    } finally {
      await harness.close();
    }
  });

  test("真实实例：wsb list 非空 → 拒绝且不 spawn；错误不把 Server 当另一只沙箱", async () => {
    const alive: SandboxProcessInfo[] = [
      { image: "WindowsSandboxServer.exe", pid: 902 },
      { image: "WindowsSandboxRemoteSession.exe", pid: 903 },
    ];
    const cli = fakeWsbCli({ listAnswers: [[{ id: "wsb-real" }]] });
    const harness = await makeHarness({
      wsbCli: cli.port,
      listSandboxProcesses: () => alive,
    });
    try {
      const result = await harness.controller.start();
      assert.equal(result.ok, false);
      assert.match(result.ok === false ? result.error : "", /wsb-real/);
      assert.doesNotMatch(result.ok === false ? result.error : "", /WindowsSandboxServer/);
      assert.equal(harness.spawned.length, 0);
    } finally {
      await harness.close();
    }
  });

  test("无 CLI 时 RemoteSession 仍视为真实运行实例 → 拒绝", async () => {
    const alive: SandboxProcessInfo[] = [
      { image: "WindowsSandboxServer.exe", pid: 904 },
      { image: "WindowsSandboxRemoteSession.exe", pid: 905 },
    ];
    const harness = await makeHarness({ listSandboxProcesses: () => alive });
    try {
      const result = await harness.controller.start();
      assert.equal(result.ok, false);
      assert.match(result.ok === false ? result.error : "", /WindowsSandboxRemoteSession/);
      assert.equal(harness.spawned.length, 0);
    } finally {
      await harness.close();
    }
  });

  test("stop 未收尾不假 off：进程差集已空但 wsb list 仍有实例 → 停在 stopping，超时转 error", async () => {
    let alive: SandboxProcessInfo[] = [];
    let liveInstances: WsbInstance[] = [];
    const cli = fakeWsbCli({
      // 启动前为空；启动成功后记为这只；停止收尾期间一直报告它未退
      listFn: () => liveInstances,
    });
    const harness = await makeHarness({
      wsbCli: cli.port,
      stopSettleMs: 50,
      stopObserveIntervalMs: 10,
      killFallbackMs: 20,
      killEscalationMs: 20,
      stopTotalTimeoutMs: 250,
      listSandboxProcesses: () => alive,
      killTreeByPid: (pid) => {
        alive = alive.filter((process) => process.pid !== pid);
      },
    });
    try {
      const startPromise = harness.controller.start();
      await waitFor(() => harness.spawned[0] ?? null, { timeoutMs: 10_000, what: "start() 跑到 spawn" });
      alive = [
        { image: "WindowsSandboxServer.exe", pid: 910 },
        { image: "WindowsSandboxRemoteSession.exe", pid: 911 },
      ];
      requireProc(harness).emitExit(0);
      harness.announceBridge();
      assert.deepEqual(await startPromise, { ok: true });
      liveInstances = [{ id: "wsb-stuck" }];

      const stopped = await harness.controller.stop();
      assert.deepEqual(stopped, { ok: true, settled: false });
      assert.equal(harness.controller.status().state, "stopping", "未确认前不许 off");
      await waitFor(() => (harness.controller.status().state === "error" ? true : null), 10_000);
      const status = harness.controller.status();
      assert.equal(status.state, "error");
      assert.ok(status.state === "error" && status.message.includes("wsb-stuck"), status.state === "error" ? status.message : "");
    } finally {
      await harness.close();
    }
  });

  test("快速重启：stop→off 后 Server 仍在、wsb list 为空 → 立即 start 成功", async () => {
    let alive: SandboxProcessInfo[] = [{ image: "WindowsSandboxServer.exe", pid: 920 }];
    const cli = fakeWsbCli({ listAnswers: [[], [{ id: "wsb-first" }]] });
    const harness = await makeHarness({
      wsbCli: cli.port,
      stopSettleMs: 100,
      stopObserveIntervalMs: 10,
      killFallbackMs: 30,
      killEscalationMs: 30,
      stopTotalTimeoutMs: 1_000,
      listSandboxProcesses: () => alive,
      killTreeByPid: (pid) => {
        alive = alive.filter((process) => process.pid !== pid);
      },
    });
    try {
      const first = harness.controller.start();
      await waitFor(() => harness.spawned[0] ?? null, { timeoutMs: 10_000, what: "start() 跑到 spawn" });
      alive.push({ image: "WindowsSandboxRemoteSession.exe", pid: 921 });
      requireProc(harness).emitExit(0);
      harness.announceBridge();
      assert.deepEqual(await first, { ok: true });

      assert.deepEqual(await harness.controller.stop(), { ok: true, settled: false });
      await waitFor(() => (harness.controller.status().state === "off" ? true : null), 10_000);
      assert.equal(harness.controller.status().state, "off");
      assert.deepEqual(alive.map((process) => process.pid), [920], "Server broker 残留仍在，但已无真实实例");
      assert.deepEqual(await harness.controller.stop(), { ok: true, settled: true });

      const second = harness.controller.start();
      await waitFor(() => harness.spawned[1] ?? null, { timeoutMs: 10_000, what: "立即重启 spawn 第二只" });
      harness.announceBridge();
      assert.deepEqual(await second, { ok: true });
      assert.equal(harness.controller.status().state, "running");
      assert.equal(harness.spawned.length, 2);
    } finally {
      await harness.close();
    }
  });
});

describe("Windows Sandbox CLI 集成（假 CLI，不真起沙箱）", () => {
  test("启动前 CLI list 看到别的实例 → 直接拒，不 spawn（比 tasklist 更准）", async () => {
    const cli = fakeWsbCli({ listAnswers: [[{ id: "wsb-other", name: "other sandbox" }]] });
    const harness = await makeHarness({ wsbCli: cli.port });
    try {
      const result = await harness.controller.start();
      assert.equal(result.ok, false);
      assert.match(result.ok === false ? result.error : "", /other sandbox/);
      assert.equal(harness.spawned.length, 0, "有别的沙箱在时不该 spawn");
      assert.deepEqual(cli.calls, ["list"]);
    } finally {
      await harness.close();
    }
  });

  test("启动记录唯一实例的 id，停止只按这个 id 发 wsb stop", async () => {
    // 两次 list：启动前为空；启动成功后恰好一只（我们自己的）
    const cli = fakeWsbCli({ listAnswers: [[], [{ id: "wsb-mine" }]] });
    const harness = await makeHarness({ wsbCli: cli.port });
    try {
      harness.announceBridge();
      const result = await harness.controller.start();
      assert.equal(result.ok, true, result.ok === false ? result.error : "");
      assert.deepEqual(cli.calls, ["list", "list"]);

      const proc = requireProc(harness);
      const stopped = await harness.controller.stop();
      assert.equal(stopped.ok, true);
      assert.equal(stopped.ok && stopped.settled, false);
      assert.ok(cli.calls.includes("stop:wsb-mine"), `应按记录的 id 停：${cli.calls.join(",")}`);
      // CLI 之后仍走原有收尾链：进程被 kill（off 要等退出证据，由既有的 stop 链负责）
      assert.equal(proc.killCount > 0, true);
    } finally {
      await harness.close();
    }
  });

  test("CLI list 失败 → 回退 tasklist；启动照常（旧路径不受影响）", async () => {
    const cli = fakeWsbCli({ failList: true });
    const harness = await makeHarness({ wsbCli: cli.port });
    try {
      harness.announceBridge();
      const result = await harness.controller.start();
      assert.equal(result.ok, true, result.ok === false ? result.error : "");
      assert.equal(harness.spawned.length, 1);
      assert.ok(harness.logs.some((line) => line.includes("CLI list 失败")), harness.logs.join("\n"));
    } finally {
      await harness.close();
    }
  });

  test("CLI 探测不可用 → 完全走旧路径（不执行 list / stop）", async () => {
    const cli = fakeWsbCli({ available: false });
    const harness = await makeHarness({ wsbCli: cli.port });
    try {
      harness.announceBridge();
      const result = await harness.controller.start();
      assert.equal(result.ok, true, result.ok === false ? result.error : "");
      await harness.controller.stop();
      assert.equal(cli.calls.includes("stop:undefined"), false);
      assert.ok(harness.logs.some((line) => line.includes("CLI 未启用")), harness.logs.join("\n"));
    } finally {
      await harness.close();
    }
  });
});
