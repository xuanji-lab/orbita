/**
 * Windows 软件机 IPC 四层契约（1 通道常量 → 2 主进程 handler → 3 preload）：
 * probe / destroy 入参洗白、feature 兜底、Viewer 判别联合的打开分支。
 */
import assert from "node:assert/strict";
import { mock } from "node:test";
import test from "node:test";
import {
  WINDOWS_VM_DEFAULT_NAME,
  windowsVmProbeSkeleton,
  type WindowsVmOpResult,
  type WindowsVmProbe,
} from "../../shared/computer-use.ts";

const handlers = new Map<string, (...args: unknown[]) => unknown>();
const invoked: Array<{ channel: string; args: unknown[] }> = [];

mock.module("electron", {
  namedExports: {
    ipcMain: {
      handle: (channel: string, handler: (...args: unknown[]) => unknown) => void handlers.set(channel, handler),
      on: () => undefined,
    },
    ipcRenderer: {
      invoke: async (channel: string, ...args: unknown[]) => {
        invoked.push({ channel, args });
        const handler = handlers.get(channel);
        if (handler === undefined) throw new Error(`no handler for ${channel}`);
        return await handler({}, ...args);
      },
      on: () => undefined,
      removeListener: () => undefined,
    },
    shell: {},
    app: {},
    utilityProcess: {},
    BrowserWindow: {},
    dialog: {},
  },
});

const { computerUseChannels } = await import("../../shared/computer-use.ts");
const { registerComputerUseIpc } = await import("./ipc.ts");
const { computerUseApi } = await import("../../preload/api/computer-use.ts");

const baseController = {
  probe: async () => ({}) as never,
  status: () => ({ state: "off" }) as never,
  start: async () => ({ ok: true }) as never,
  stop: async () => ({ ok: true }) as never,
  screenshot: async () => ({ ok: true }) as never,
};

test("windows-vm probe：通道对得上，preload 原样拿到回执", async () => {
  const probe: WindowsVmProbe = windowsVmProbeSkeleton("win32");
  probe.blockers.push({ code: "appsandbox-missing", facts: { hostJsonPath: "C:\\ProgramData\\AppSandbox\\host.json" } });
  registerComputerUseIpc({ ...baseController, windowsVmProbe: async () => probe } as never);

  assert.ok(handlers.get(computerUseChannels.computerUseWindowsVmProbe) !== undefined);
  const viaPreload = await computerUseApi.windowsVmProbe();
  assert.deepEqual(viaPreload, probe);
  assert.ok(
    invoked.some(
      (entry) =>
        entry.channel === computerUseChannels.computerUseWindowsVmProbe && entry.args.length === 0,
    ),
  );
});

test("windows-vm probe：控制器缺省时回 feature-disabled 诊断回执（不抛）", async () => {
  registerComputerUseIpc(baseController as never);
  const result = await computerUseApi.windowsVmProbe();
  assert.equal(result.ready, false);
  const blocker = result.blockers.find((item) => item.code === "feature-disabled");
  assert.ok(blocker !== undefined);
  assert.equal(blocker.facts["reason"], "not-wired");
});

test("windows-vm destroy：入参非空安全字符串；空 / 非法回 argument-invalid 且不落控制器", async () => {
  const destroyed: string[] = [];
  registerComputerUseIpc({
    ...baseController,
    windowsVmDestroy: async (vmName: string): Promise<WindowsVmOpResult> => {
      destroyed.push(vmName);
      return { ok: true };
    },
  } as never);

  const handler = handlers.get(computerUseChannels.computerUseWindowsVmDestroy);
  assert.ok(handler !== undefined);
  for (const bad of [undefined, null, 42, "", "   ", "../evil", "a/b", "x".repeat(129), {}]) {
    const result = (await handler({}, bad)) as WindowsVmOpResult;
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, "argument-invalid", `input=${String(bad)}`);
  }
  assert.deepEqual(destroyed, []);

  const ok = (await handler({}, "  orbita-windows  ")) as WindowsVmOpResult;
  assert.deepEqual(ok, { ok: true });
  assert.deepEqual(destroyed, ["orbita-windows"]);
});

test("windows-vm destroy：preload 缺省传固定名字；显式名字透传", async () => {
  const destroyed: string[] = [];
  registerComputerUseIpc({
    ...baseController,
    windowsVmDestroy: async (vmName: string): Promise<WindowsVmOpResult> => {
      destroyed.push(vmName);
      return { ok: true };
    },
  } as never);

  await computerUseApi.windowsVmDestroy();
  await computerUseApi.windowsVmDestroy("custom-vm");
  assert.deepEqual(destroyed, [WINDOWS_VM_DEFAULT_NAME, "custom-vm"]);
  assert.ok(
    invoked.some(
      (entry) =>
        entry.channel === computerUseChannels.computerUseWindowsVmDestroy &&
        entry.args[0] === WINDOWS_VM_DEFAULT_NAME,
    ),
  );
});

test("windows-vm destroy：控制器缺省回 feature-disabled；preload 传空串回 argument-invalid", async () => {
  registerComputerUseIpc(baseController as never);
  const disabled = await computerUseApi.windowsVmDestroy();
  assert.equal(disabled.ok, false);
  if (!disabled.ok) assert.equal(disabled.code, "feature-disabled");

  const invalid = await computerUseApi.windowsVmDestroy("");
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.equal(invalid.code, "argument-invalid");
});

test("Viewer 判别联合：url 目标交给内置浏览器；window 目标只触发 onViewerOpened；失败都不触发", async () => {
  const opened: string[] = [];
  const noted: number[] = [];
  let next: unknown = { ok: true, url: "http://127.0.0.1:9/vnc.html?ticket=t", expiresAt: 1 };
  registerComputerUseIpc(
    { ...baseController, openViewer: async () => next as never } as never,
    {
      openViewer: (url: string) => opened.push(url),
      onViewerOpened: () => noted.push(1),
    },
  );

  const urlResult = await computerUseApi.openViewer();
  assert.deepEqual(urlResult, { ok: true, url: "http://127.0.0.1:9/vnc.html?ticket=t", expiresAt: 1 });
  assert.deepEqual(opened, ["http://127.0.0.1:9/vnc.html?ticket=t"]);
  assert.equal(noted.length, 0);

  next = { ok: true, target: "window", expiresAt: 2 };
  const windowResult = await computerUseApi.openViewer();
  assert.deepEqual(windowResult, { ok: true, target: "window", expiresAt: 2 });
  assert.equal(opened.length, 1, "window 目标不能当 URL 交给内置浏览器");
  assert.equal(noted.length, 1);

  next = { ok: false, error: "no_display" };
  const failed = await computerUseApi.openViewer();
  assert.deepEqual(failed, { ok: false, error: "no_display" });
  assert.equal(opened.length, 1);
  assert.equal(noted.length, 1);
});
