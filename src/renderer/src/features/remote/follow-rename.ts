/**
 * 设置里给互联电脑改了名：改名前开着的、记下的东西都按名字认电脑，据快照的 renamed 换成现在的名字。
 * 开着的会话不重开（输入框里的字、正在放的执行器那一行都还在），本机记着的草稿、引擎、模型、评论栏开合跟着搬。
 */
import { currentCloudRef, currentHostName } from "../../../../shared/remote-sessions.ts";
import { renameMarginRefs } from "./comments.ts";
import { renameChoiceHosts } from "./remote-choice.ts";
import { renameDraftHosts } from "./remote-draft.ts";
import { renameEchoHosts } from "./remote-echo.ts";
import { renameEngineHosts } from "./remote-engine-pick.ts";
import { renameRunnerMemoryHosts } from "./runner-memory.ts";

type Renamed = Readonly<Record<string, string>> | undefined;

/** 没有要换的原样返回同一个对象：调用方据此不 setState */
export function followRenamedTarget<T extends { host: string; cloudRef?: string }>(renamed: Renamed, target: T): T {
  const host = currentHostName(renamed, target.host);
  const cloudRef = target.cloudRef === undefined ? undefined : currentCloudRef(renamed, target.cloudRef);
  if (host === target.host && cloudRef === target.cloudRef) return target;
  return { ...target, host, ...(cloudRef === undefined ? {} : { cloudRef }) };
}

/** 本机记着的几份都搬一遍；搬过的再搬什么都不写 */
export function migrateRenamedStores(renamed: Renamed): void {
  if (renamed === undefined) return;
  renameDraftHosts(renamed);
  renameEngineHosts(renamed);
  renameChoiceHosts(renamed);
  renameRunnerMemoryHosts(renamed);
  renameMarginRefs(renamed);
  renameEchoHosts(renamed);
}
