/**
 * support 分流的端到端行为（主进程服务层，不碰真实网络）。
 *
 * 关键不是界面上有没有「下载」按钮，而是 macOS 即使直接调用 download/install，
 * 服务层也不会发起下载或退出安装；Windows 原有下载路径不受影响，dev 不接线。
 */
import test from "node:test";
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

test("macOS 只检查与提醒，Windows 仍可下载，dev 不接线", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });

  // macOS：允许检查并进入 available，但 download/install 直接调用也不许发生。
  const mac = new Updater({ packaged: true, platform: "darwin", version: "0.1.20", beforeInstall: () => calls.push("before-install"), github: github() });
  await mac.start();
  assert.equal(mac.snapshot().support, "notify-only");
  assert.deepEqual(calls, ["feed:xuanji-lab/orbita"]);
  assert.equal(autoUpdater.autoDownload, false);
  assert.equal(autoUpdater.autoInstallOnAppQuit, false);

  await mac.check();
  available("0.1.21");
  assert.equal(mac.snapshot().state.kind, "available");
  await mac.download();
  mac.install();
  assert.deepEqual(calls, ["feed:xuanji-lab/orbita", "check"], "Mac 只检查和提醒，不下载、不退出安装");
  assert.equal(mac.snapshot().state.kind, "available");

  // Windows：同一个 available 状态下，原有下载路径仍然可以发起。
  calls.length = 0;
  const win = new Updater({ packaged: true, platform: "win32", version: "0.1.20", beforeInstall: () => calls.push("before-install"), github: github() });
  await win.start();
  available("0.1.21");
  await win.download();
  assert.deepEqual(calls, ["feed:xuanji-lab/orbita", "download"]);
  assert.equal(win.snapshot().state.kind, "downloading");

  // dev：start/check/download/install 都不接线，也不会设置 feed。
  calls.length = 0;
  const dev = new Updater({ packaged: false, platform: "darwin", version: "0.1.20", beforeInstall: () => calls.push("before-install"), github: github() });
  await dev.start();
  await dev.check();
  await dev.download();
  dev.install();
  assert.deepEqual(calls, []);
  assert.equal(dev.snapshot().support, "unpackaged");
});
