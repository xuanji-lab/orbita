/**
 * 能力页上的「互联」那一行与 设置 › 功能 的互联卡是同一个开关：列表里它的范围照功能卡显示，
 * 功能卡关着时它照样列出来（停用），别的功能关着的内置插件不列；它自己的范围不能经插件那条路改（没有第二份状态）。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mock } from "node:test";
import { ipcChannels } from "../../shared/agent-ipc.ts";
import { pluginViewId, type PluginListResult, type PluginScope, type PluginView } from "../../shared/plugin.ts";
import type { FeatureId } from "../../shared/settings.ts";

const handlers = new Map<string, (...args: unknown[]) => unknown>();
mock.module("electron", {
  namedExports: {
    ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => void handlers.set(channel, handler), on: () => undefined },
    shell: {},
    BrowserWindow: { fromWebContents: () => null, getAllWindows: () => [] },
    dialog: {},
  },
});
const { registerPluginIpc } = await import("./ipc.ts");

const view = (name: string, scope: PluginScope): PluginView => ({ id: pluginViewId("plugin", name), name, scope }) as unknown as PluginView;

let off: FeatureId[] = [];
let asked: readonly string[] = [];
const scopes: [string, PluginScope][] = [];
registerPluginIpc({
  plugins: {
    listViews: (without: readonly string[] = []) => {
      asked = without;
      return Promise.resolve([view("interconnect", { kind: "workspaces", ids: ["ws-a"] }), view("browser", { kind: "global" })].filter((each) => !without.includes(each.name)));
    },
    setScope: (name: string, scope: PluginScope) => {
      scopes.push([name, scope]);
      return Promise.resolve();
    },
  } as never,
  panels: {} as never,
  skills: { list: () => Promise.resolve([]), storeRoot: () => "" } as never,
  mcp: { read: () => Promise.resolve({}) } as never,
  workspaces: { list: () => Promise.resolve([]) } as never,
  reloadMcp: () => Promise.resolve(),
  agentRequests: {} as never,
  listDrafts: () => Promise.resolve([]),
  featuresOff: () => Promise.resolve(off),
});

const call = <T>(channel: string, ...args: unknown[]): Promise<T> => {
  const handler = handlers.get(channel);
  assert.ok(handler !== undefined, channel);
  return Promise.resolve(handler({ sender: { id: 1 } }, ...args)) as Promise<T>;
};

const scopeOf = (result: PluginListResult, name: string): PluginScope | undefined => result.plugins.find((each) => each.id === pluginViewId("plugin", name))?.scope;

describe("能力页上的互联：范围就是功能卡", () => {
  test("功能卡开着：所有工作区（存着的「只在某些工作区」不算数）；关着：照样列、显示停用；别的功能关着的不列", async () => {
    off = [];
    assert.deepEqual(scopeOf(await call<PluginListResult>(ipcChannels.pluginList), "interconnect"), { kind: "global" });
    off = ["interconnect", "browser"];
    const listed = await call<PluginListResult>(ipcChannels.pluginList);
    assert.deepEqual(asked, ["browser"]);
    assert.deepEqual(scopeOf(listed, "interconnect"), { kind: "off" });
    assert.equal(scopeOf(listed, "browser"), undefined);
  });

  test("经插件那条路改它的范围：拒，什么都不写；别的插件照常写", async () => {
    await assert.rejects(call(ipcChannels.pluginSetScope, pluginViewId("plugin", "interconnect"), { kind: "off" }), /Settings › Features/);
    await call(ipcChannels.pluginSetScope, pluginViewId("plugin", "browser"), { kind: "off" });
    assert.deepEqual(scopes, [["browser", { kind: "off" }]]);
  });
});
