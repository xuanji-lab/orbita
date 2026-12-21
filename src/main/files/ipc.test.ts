/**
 * `fs:write-xlsx` 的主进程路由：office 存在时（即使 sessionId 为 null）也必须经过
 * OfficeService.saveGridEdits 的文件队列，与 agent 的 edit_office 互斥；office 不存在
 * 时保持直接走 worker 的原行为。
 *
 * `files/ipc.ts` 静态引 electron，node --test 里只能换成替身（只记 handler）；xlsx / pptx
 * 的 worker 入口也换成可控的假实现——这里验的是路由与队列时序，不是真写盘。
 */
import { describe, test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ipcChannels } from "../../shared/agent-ipc.ts";
import type { XlsxCellEdit, XlsxFingerprint, XlsxPreview, XlsxWriteResult } from "../../shared/xlsx.ts";
import type { PptxPreview } from "../../shared/pptx.ts";
import type { OfficeRunner, OfficeRunResult } from "../office/cli.ts";
import { OfficeService } from "../office/service.ts";
import { SessionStore } from "../session/store.ts";
import { WorkspaceStore } from "../workspace/store.ts";
import { MediaTokens } from "./media-stream.ts";

const handlers = new Map<string, (...args: unknown[]) => unknown>();
mock.module("electron", {
  namedExports: {
    ipcMain: {
      handle: (channel: string, handler: (...args: unknown[]) => unknown) => void handlers.set(channel, handler),
      on: () => undefined,
    },
    BrowserWindow: {},
    dialog: {},
    shell: {},
    session: {},
  },
});

type WriteArgs = { path: string; edits: readonly XlsxCellEdit[]; expected: XlsxFingerprint | undefined };
let writeHandler: (args: WriteArgs) => Promise<XlsxWriteResult> = async () => {
  throw new Error("unexpected write");
};

mock.module("../xlsx/service.ts", {
  namedExports: {
    readXlsxInWorker: async (_path: string, _sheet: number, _timeoutMs?: number): Promise<XlsxPreview> => {
      throw new Error("unused in files/ipc test");
    },
    writeXlsxInWorker: async (
      path: string,
      edits: readonly XlsxCellEdit[],
      expected?: XlsxFingerprint,
    ): Promise<XlsxWriteResult> => writeHandler({ path, edits, expected }),
  },
});
mock.module("../pptx/service.ts", {
  namedExports: {
    readPptxInWorker: async (): Promise<PptxPreview> => {
      throw new Error("unused in files/ipc test");
    },
  },
});

const { registerFilesIpc } = await import("./ipc.ts");

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

let dir = "";
let workspaces: WorkspaceStore;
let sessions: SessionStore;
let home = "";
let file = "";
let bin = "";
let backupRoot = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "orbita-files-ipc-"));
  workspaces = new WorkspaceStore(dir, join(dir, "Orbita"));
  sessions = new SessionStore(join(dir, "sessions"), join(dir, "workbenches"));
  await workspaces.ensureHome();
  home = workspaces.defaultPath();
  file = join(home, "book.xlsx");
  await writeFile(file, "ORIGINAL");
  bin = join(dir, "officecli.exe");
  await writeFile(bin, "");
  backupRoot = join(dir, "backups");
  writeHandler = async () => ({ kind: "ok", cells: 1, size: 10, modifiedAt: 99 });
});
afterEach(async () => {
  handlers.clear();
  await rm(dir, { recursive: true, force: true });
});

/** 假 OfficeCLI：--version 成功；batch 的写批次记下时序并短暂停留 */
function slowRunner(order: string[]): OfficeRunner {
  const run: OfficeRunner = async (_bin, argv, opts): Promise<OfficeRunResult> => {
    const done = (code: number, stdout: string): OfficeRunResult => ({
      code,
      stdout,
      stderr: code === 0 ? "" : "failed",
      elapsedMs: 1,
      timedOut: false,
    });
    if (argv[0] === "--version") return done(0, "1.0.158\n");
    if (argv[0] === "batch") {
      const items = JSON.parse(opts.stdin ?? "[]") as { command: string; path?: string; type?: string }[];
      if (items.every((item) => item.command === "get")) {
        return done(
          0,
          JSON.stringify({
            success: true,
            data: {
              results: items.map((item, index) => ({
                index,
                success: true,
                output: { results: [{ path: item.path, text: "1" }] },
              })),
            },
          }),
        );
      }
      order.push("agent-start");
      await sleep(20);
      order.push("agent-end");
      return done(
        0,
        JSON.stringify({
          success: true,
          data: {
            results: items.map((item, index) => ({
              index,
              success: true,
              output: { path: item.path ?? "/Sheet1/B2", text: "Updated" },
            })),
          },
        }),
      );
    }
    return done(2, "");
  };
  return run;
}

function officeWith(order: string[]): OfficeService {
  return new OfficeService({
    configuredPath: async () => undefined,
    candidatesFor: () => [{ path: bin, source: "settings" }],
    backupDir: async (sessionId) => join(backupRoot, sessionId),
    run: slowRunner(order),
    now: () => 1_700_000_000_000,
  });
}

function writeXlsxHandler(): (event: unknown, req: unknown) => unknown {
  const handler = handlers.get(ipcChannels.fsWriteXlsx);
  assert.ok(handler !== undefined, "fs:write-xlsx handler 未注册");
  return handler;
}

const SESSION = "11111111-2222-3333-4444-555555555555";
const baseReq = () => ({
  sessionId: null,
  workspaceId: null,
  root: home,
  dir: file,
  edits: [{ sheet: "Sheet1", row: 2, col: 2, value: 7, before: "1" }] as XlsxCellEdit[],
});

describe("fs:write-xlsx 路由", () => {
  test("office 存在 + sessionId=null：仍走文件队列，不越过正在进行的 agent 编辑（反向：不被 agent 编辑越过）", async () => {
    const order: string[] = [];
    let releaseGrid: () => void = () => undefined;
    const gridGate = new Promise<void>((resolve) => {
      releaseGrid = resolve;
    });
    let markGridStarted: () => void = () => undefined;
    const gridStarted = new Promise<void>((resolve) => {
      markGridStarted = resolve;
    });
    let markAgentStarted: () => void = () => undefined;
    const agentStarted = new Promise<void>((resolve) => {
      markAgentStarted = resolve;
    });
    const slow = slowRunner(order);
    const observing: OfficeRunner = async (b, argv, opts) => {
      if (argv[0] === "batch" && opts.stdin?.includes('"set"') === true) markAgentStarted();
      return slow(b, argv, opts);
    };
    const queuedOffice = new OfficeService({
      configuredPath: async () => undefined,
      candidatesFor: () => [{ path: bin, source: "settings" }],
      backupDir: async (sessionId) => join(backupRoot, sessionId),
      run: observing,
      now: () => 1_700_000_000_000,
    });
    writeHandler = async () => {
      order.push("grid-start");
      markGridStarted();
      await gridGate;
      order.push("grid-end");
      return { kind: "ok", cells: 1, size: 10, modifiedAt: 99 };
    };
    registerFilesIpc(workspaces, sessions, async () => undefined, new MediaTokens(), queuedOffice);

    const write = writeXlsxHandler()(null, baseReq());
    await gridStarted;
    // 网格写还卡在 worker 里：agent 对同一份文件的编辑必须排在它后面
    const edited = queuedOffice.edit(SESSION, file, [{ op: "set", path: "/Sheet1/B2", props: { value: 99 } }]);
    const agentRace = await Promise.race([
      agentStarted.then(() => "agent-started" as const),
      sleep(60).then(() => "timeout" as const),
    ]);
    assert.equal(agentRace, "timeout", "null session 的网格写持队列时，agent 编辑不能插进来");
    releaseGrid();
    const result = (await write) as XlsxWriteResult;
    const outcome = await edited;
    assert.equal(result.kind, "ok");
    assert.equal(outcome.ok, true);
    assert.deepEqual(order, ["grid-start", "grid-end", "agent-start", "agent-end"], "网格写与 agent 编辑严格串行");

    // null session 不建备份、不记账；备份目录里只有 agent 编辑那一份
    const changes = await queuedOffice.changesOf(SESSION, file);
    assert.deepEqual(
      changes.items.map((item) => item.path),
      ["/Sheet1/B2"],
      "null session 的网格改动不进批次账",
    );
    assert.notEqual(changes.backup, null);
  });

  test("office 存在 + sessionId 非 null：网格保存仍记入会话批次账", async () => {
    const order: string[] = [];
    const office = officeWith(order);
    registerFilesIpc(workspaces, sessions, async () => undefined, new MediaTokens(), office);
    const req = baseReq();
    const result = (await writeXlsxHandler()(null, { ...req, sessionId: SESSION })) as XlsxWriteResult;
    assert.equal(result.kind, "ok");
    const changes = await office.changesOf(SESSION, file);
    assert.deepEqual(
      changes.items.map((item) => item.path),
      ["/Sheet1/B2"],
    );
    assert.notEqual(changes.backup, null);
  });

  test("office 不存在：保持原行为，直接调用 worker 写回", async () => {
    const calls: WriteArgs[] = [];
    writeHandler = async (args) => {
      calls.push(args);
      return { kind: "ok", cells: args.edits.length, size: 12, modifiedAt: 5 };
    };
    registerFilesIpc(workspaces, sessions, async () => undefined, new MediaTokens());
    const req = baseReq();
    const result = (await writeXlsxHandler()(null, req)) as XlsxWriteResult;
    assert.equal(result.kind, "ok");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.path, file);
    assert.equal(calls[0]?.edits.length, 1);
  });
});
