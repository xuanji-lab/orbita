import { createContext } from "react";
import type { Messages } from "../../messages-en.ts";

/** 本机 remote.json 在却读不出来（快照的 configUnreadable）：设置页那一支没有快照，由 App 经它递下去 */
export const RemoteConfigUnreadableContext = createContext(false);

/** remote.json 读不出来时那一句：加入、加电脑被拒时也是它 */
export function configUnreadableLine(t: Messages): string {
  return t.remote.configUnreadable;
}

/** 那几处「还没有……」：读不出来时空着不等于没有，换成上面那一句 */
export function remoteEmptyLine(unreadable: boolean, empty: string, t: Messages): string {
  return unreadable ? configUnreadableLine(t) : empty;
}
