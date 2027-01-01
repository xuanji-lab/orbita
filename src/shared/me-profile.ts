/**
 * 设置 › 通用 › 「我」：一个名字、一张图（图走 remote-pictures.ts，这里只管名字）。
 * 名字存在本机 settings.json 的 myName；只发给我加入过的互联电脑，用的是那边早就有的 name-set。
 */
import { isPersonName } from "./remote-setup.ts";

/**
 * 跟着「我」的名字改、还没改成的那台：
 * - waiting：连不上，下次连上再改；
 * - taken：那边已经有人叫这个名字，那台还叫原来的；
 * - failed：那边的助手没存下（不是连不上），那台还叫原来的。
 */
export type MeRenameState = "waiting" | "taken" | "failed";

export interface MeRenameView {
  computerId: string;
  computerName: string;
  state: MeRenameState;
  /** 那台眼下还叫的名字 */
  kept: string;
}

export interface MeProfile {
  /** null = 还没有（没起过名、也没有一台互联电脑上有名字） */
  name: string | null;
  /** 只列没跟上的；全都跟上了是空的 */
  renames: MeRenameView[];
}

export interface MeSetNameArgs {
  name: string;
}

/** 本机存下就是成功；各台互联电脑在后台改，结果经 changed 推来。config-damaged：本机 remote.json 在却读不出来，名字与跟着改的那几台都没记 */
export type MeSetNameResult = { ok: true; profile: MeProfile } | { ok: false; failure: "invalid" | "config-damaged"; detail: string };

export const meProfileChannels = {
  get: "me-profile:get",
  setName: "me-profile:set-name",
} as const;

export const meProfilePushChannels = {
  /** 载荷是整份 MeProfile，推给所有窗口 */
  changed: "me-profile:changed",
} as const;

export function isMeSetNameArgs(value: unknown): value is MeSetNameArgs {
  return typeof value === "object" && value !== null && isPersonName(Reflect.get(value, "name"));
}
