/**
 * support 分流的端到端行为（主进程服务层，不碰真实网络）。
 *
 * macOS 分两档，分界线是签名要求稳不稳定：用固定证书签的包走和 Windows 同一条下载 / 安装
 * 链路（下载、下完、退出安装都要真的发生）；ad-hoc 的包即使直接调用 download / install，
 * 服务层也不会发起下载或退出安装——它装不上，不该让用户点了「重启安装」再失败。
 * 签名判定在构造时已定下（这里直接传结果，不去调 codesign；判定本身见 mac-signature.test.ts），
 * dev 不接线。
 */
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { mock } from "node:test";

const calls: string[] = [];
const listeners = new Map<string, (...args: never[]) => void>();

const autoUpdater = {
  logger: null as unknown,
  autoDownload: true,
  autoInstallOnAppQuit: true,
  on(event: string, listener: (...args: never[]) => void) {
    listeners.set(event, listener);
    return this;
  },
  setFeedURL(options: { owner: string; repo: string }) {
    calls.push(`feed:${options.owner}/${options.repo}`);
  },
  checkForUpdates: async () => {
    calls.push("check");
  },
  downloadUpdate: async () => {
    calls.push("download");
  },
  quitAndInstall: (..._args: unknown[]) => {
    calls.push("install");
  },
};

class CancellationToken {
  cancel(): void {
    calls.push("cancel");
  }
}

mock.module("electron-updater", { namedExports: { autoUpdater, CancellationToken } });
mock.module("./resilient-executor.ts", { namedExports: { installResilientDownload: () => undefined } });

const { Updater } = await import("./service.ts");

function emit(event: string, payload: unknown): void {
  const listener = listeners.get(event);
  assert.ok(listener !== undefined, `${event} 已注册`);
  listener(payload as never);
}

function available(version: string): void {
  emit("update-available", {
    version,
    files: [{ size: 123_456 }],
    releaseNotes: "[icon:download] 新版本说明",
  });
}

function github(): never {
  return { rateLimit: () => ({}) } as never;
}

/** 每个用例从一张空的调用账开始（autoUpdater 替身是全文件共用的一份） */
beforeEach(() => {
  calls.length = 0;
});

/** install() 把 quitAndInstall 推到 setImmediate 上：让出一拍它才会发生 */
function nextTick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

test("macOS + 固定证书签名：和 Windows 同一条链路，下载、下完、退出安装都真的发生", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });

  const mac = new Updater({ packaged: true, platform: "darwin", macSignature: "stable", version: "0.1.20", beforeInstall: () => calls.push("before-install"), github: github() });
  // 构造完就是定论：第一份快照不会先给一个错的档位、之后才改口
  assert.equal(mac.snapshot().support, "supported");
  await mac.start();
  assert.equal(mac.snapshot().support, "supported");
  assert.deepEqual(calls, ["feed:xuanji-lab/orbita"]);
  assert.equal(autoUpdater.autoDownload, false);
  assert.equal(autoUpdater.autoInstallOnAppQuit, false);

  await mac.check();
  available("0.1.21");
  assert.equal(mac.snapshot().state.kind, "available");
  await mac.download();
  assert.deepEqual(calls, ["feed:xuanji-lab/orbita", "check", "download"]);
  assert.equal(mac.snapshot().state.kind, "downloading");

  // 还没下完就点安装是空操作；下完之后那一下才退出安装
  mac.install();
  await nextTick();
  assert.equal(calls.includes("install"), false, "没下完不安装");
  emit("update-downloaded", { version: "0.1.21" });
  assert.equal(mac.snapshot().state.kind, "downloaded");
  mac.install();
  await nextTick();
  // 先收掉 agent 进程，再退出安装（两个动作之间不夹别的）
  assert.deepEqual(calls, ["feed:xuanji-lab/orbita", "check", "download", "before-install", "install"]);
});

test("macOS + ad-hoc 签名：只检查与提醒，download / install 直接调用也不发生", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });

  const mac = new Updater({ packaged: true, platform: "darwin", macSignature: "adhoc", version: "0.1.20", beforeInstall: () => calls.push("before-install"), github: github() });
  assert.equal(mac.snapshot().support, "notify-only");
  await mac.start();
  assert.equal(mac.snapshot().support, "notify-only");

  await mac.check();
  available("0.1.21");
  assert.equal(mac.snapshot().state.kind, "available");
  await mac.download();
  mac.install();
  await nextTick();
  assert.deepEqual(calls, ["feed:xuanji-lab/orbita", "check"], "Mac ad-hoc 包只检查和提醒，不下载、不退出安装");
  assert.equal(mac.snapshot().state.kind, "available");
});

test("Windows：不看签名，原有下载路径照常", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });

  const win = new Updater({ packaged: true, platform: "win32", macSignature: "adhoc", version: "0.1.20", beforeInstall: () => calls.push("before-install"), github: github() });
  await win.start();
  assert.equal(win.snapshot().support, "supported");
  available("0.1.21");
  await win.download();
  assert.deepEqual(calls, ["feed:xuanji-lab/orbita", "download"]);
  assert.equal(win.snapshot().state.kind, "downloading");
});

test("dev：不接线，签名给的是 stable 也不接线", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });

  const dev = new Updater({ packaged: false, platform: "darwin", macSignature: "stable", version: "0.1.20", beforeInstall: () => calls.push("before-install"), github: github() });
  await dev.start();
  await dev.check();
  await dev.download();
  dev.install();
  await nextTick();
  assert.deepEqual(calls, []);
  assert.equal(dev.snapshot().support, "unpackaged");
});
