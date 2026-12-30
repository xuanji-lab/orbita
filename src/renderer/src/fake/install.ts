/// <reference types="vite/client" />
/**
 * 在应用模块加载之前装好假 `window.orbita`（fake/main.ts 先 import 这里，再 import 真正的 main.tsx；
 * api.ts 在模块求值时读一次 window.orbita，所以先后不能反）。
 *
 * 场景由 URL 选：`fake.html?scenario=kettu&lang=zh&theme=light`（参数见 scenario.ts 的 parseFakeParams）。
 * 场景 = scenarios/ 下的一个文件，文件名就是 id。
 */
import { createFakeBridge, type FakeBridgeDebug } from "./bridge.ts";
import { parseFakeParams, pickSessions, shiftTimes, type FakeScenario } from "./scenario.ts";

declare global {
  interface Window {
    __fakeBridge?: FakeBridgeDebug;
  }
}

const modules = import.meta.glob("./scenarios/*.ts", { eager: true, import: "default" }) as Record<string, FakeScenario>;
const scenarios = new Map(Object.entries(modules).map(([file, scenario]) => [file.replace(/^.*\/(.+)\.ts$/, "$1"), scenario]));

const params = parseFakeParams(window.location.search);
const found = scenarios.get(params.scenario);
if (found === undefined) {
  throw new Error(`[fake-bridge] 没有场景「${params.scenario}」；有：${[...scenarios.keys()].join(", ")}`);
}
const picked: FakeScenario = { ...found, sessions: pickSessions(found, params.count) };

// 时钟：缺省把数据平移到「此刻」——录像里两分钟前的事，打开时仍是两分钟前
const offset = params.clock === "now" ? Date.now() - picked.recordedAt : 0;
const shifted: FakeScenario = { ...picked, ...shiftTimes({ settings: picked.settings, workspaces: picked.workspaces, sessions: picked.sessions, calls: picked.calls, rightPanelMemory: picked.rightPanelMemory }, picked.recordedAt, offset) };
const settings = {
  ...shifted.settings,
  ...(params.theme !== null ? { theme: params.theme } : {}),
  ...(params.lang !== null ? { language: params.lang } : {}),
};
const { api, debug } = createFakeBridge(
  { ...shifted, settings },
  {
    initialTheme: settings.theme,
    initialLanguage: settings.language ?? null,
    platform: params.platform ?? shifted.platform,
  },
);
window.orbita = api;
window.__fakeBridge = debug;
console.info(`[fake-bridge] 场景 ${picked.id}，时钟 ${params.clock}，${shifted.sessions.length} 条会话`);
