/**
 * 应用设置的落盘 —— 单个可移植 JSON，原子写（AGENTS.md「本地优先」）。
 * 形状与容错都在 `src/shared/settings.ts`，这里只管读写。
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeJsonAtomic } from "../atomic-write.ts";
import { DEFAULT_SETTINGS, parseSettings, type AppSettings, type SettingsPatch } from "../../shared/settings.ts";

/** myName 只由主进程写（me-names.ts）：改它要连带各台互联电脑一起改，不走 settings:set */
export type StoredPatch = SettingsPatch & { myName?: string };

/** settings:set 收到的补丁是渲染层的：myName 在里面也不认 */
export function withoutMyName(patch: SettingsPatch): SettingsPatch {
  const copy: SettingsPatch & { myName?: unknown } = { ...patch };
  delete copy.myName;
  return copy;
}

export class SettingsStore {
  private readonly filePath: string;
  private cache: AppSettings | null = null;

  constructor(dir: string) {
    this.filePath = join(dir, "settings.json");
  }

  async read(): Promise<AppSettings> {
    if (this.cache !== null) return this.cache;
    try {
      this.cache = parseSettings(JSON.parse(await readFile(this.filePath, "utf8")));
    } catch {
      // 文件不存在或不是 JSON 都退回默认——设置随时可以再选，不值得为此让应用起不来
      this.cache = DEFAULT_SETTINGS;
    }
    return this.cache;
  }

  /**
   * 部分更新：只覆盖传进来的字段，其余保持。返回落盘后的完整设置。
   *
   * 对象值（drawer）做**一层深合并**：渲染层各处只发自己改的那个键
   * （{drawer:{docked}} / {drawer:{open}}），谁后到谁合并，不存在整块覆盖——
   * 渲染层闭包里的旧 settings 拼完整对象会有先后覆盖的竞态（真机冒烟实测：
   * open 先落盘、随后 docked 被旧闭包整块冲掉）。
   */
  async write(patch: StoredPatch): Promise<AppSettings> {
    const current = await this.read();
    const drawer =
      patch.drawer === undefined
        ? current.drawer
        : parseSettings({ theme: current.theme, drawer: { ...current.drawer, ...patch.drawer } })
            .drawer;
    // lastUsed 同款按键合并：只写给了的键，不该把已记的 providerId/modelId 抹掉
    const lastUsed =
      patch.lastUsed === undefined
        ? current.lastUsed
        : { ...current.lastUsed, ...patch.lastUsed };
    // 实验功能同款按键合并：设置页每张卡只发自己那个 id，不该把别的卡刚写的开关抹掉
    const experimentalFeatures =
      patch.experimentalFeatures === undefined
        ? current.experimentalFeatures
        : { ...current.experimentalFeatures, ...patch.experimentalFeatures };
    const features = patch.features === undefined ? current.features : { ...current.features, ...patch.features };
    /**
     * 电脑使用同款按键合并（2026-10 第二项 allowedApps 落地时补上；之前只有 allowNetwork
     * 一项，整对象回写碰不到人）。现在设置页只发 {allowNetwork}，不合并的话手写的
     * allowedApps 会被一次开关点击抹掉——与 drawer 的竞态是同一种错。
     */
    const computerUse =
      patch.computerUse === undefined
        ? current.computerUse
        : { ...current.computerUse, ...patch.computerUse };
    // 模型服务页的界面记忆同款按键合并：切卡片尺寸只发 cardSize，不该把「仅显示已添加」抹掉
    const providersPage =
      patch.providersPage === undefined
        ? current.providersPage
        : { ...current.providersPage, ...patch.providersPage };
    // 插件页的界面记忆同款：切卡片尺寸不该把「仅显示已启用」抹掉
    const pluginsPage =
      patch.pluginsPage === undefined ? current.pluginsPage : { ...current.pluginsPage, ...patch.pluginsPage };
    // 向量设置也是 patch：只改 mode 不该把模型 / 卸载分钟 / 电池偏好冲回默认
    const vector = patch.vector === undefined ? current.vector : { ...current.vector, ...patch.vector };
    // 常驻对话指针与入口选择同款按工作区键合并：一个工作区记下自己的，不该把别的工作区的抹掉
    const orchestraMain =
      patch.orchestraMain === undefined ? current.orchestraMain : { ...current.orchestraMain, ...patch.orchestraMain };
    const orchestraEntry =
      patch.orchestraEntry === undefined ? current.orchestraEntry : { ...current.orchestraEntry, ...patch.orchestraEntry };
    const workspaceAnswerPreferences =
      patch.workspaceAnswerPreferences === undefined
        ? current.workspaceAnswerPreferences
        : { ...current.workspaceAnswerPreferences, ...patch.workspaceAnswerPreferences };
    const next = parseSettings({
      ...current,
      ...patch,
      workspaceAnswerPreferences,
      drawer,
      lastUsed,
      experimentalFeatures,
      features,
      computerUse,
      providersPage,
      pluginsPage,
      vector,
      orchestraMain,
      orchestraEntry,
    });
    await writeJsonAtomic(this.filePath, next);
    this.cache = next;
    return next;
  }
}
