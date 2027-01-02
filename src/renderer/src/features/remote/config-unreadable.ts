import { createContext } from "react";
import type { CloudNameResult, CloudProbe, CloudSettings } from "../../../../shared/remote-setup.ts";
import type { Messages } from "../../messages-en.ts";

/** 本机 remote.json 在却读不出来（快照的 configUnreadable）：设置页那一支没有快照，由 App 经它递下去 */
export const RemoteConfigUnreadableContext = createContext(false);

/** remote.json 读不出来时那一句：加入、加电脑被拒时也是它 */
export function configUnreadableLine(t: Messages): string {
  return t.remote.configUnreadable;
}

/** 主进程因为 remote.json 读不出来、什么都没发的那一次探测：说上面那一句，不当成连不上 */
export function probeRefused(probe: CloudProbe): boolean {
  return !probe.reachable && probe.configUnreadable === true;
}

/** 被拒的探测说的那一句；别的探测（连得上、连不上）照各自的说法：null */
export function probeRefusedLine(probe: CloudProbe, t: Messages): string | null {
  return probeRefused(probe) ? configUnreadableLine(t) : null;
}

/** 那几处「还没有……」：读不出来时空着不等于没有，换成上面那一句 */
export function remoteEmptyLine(unreadable: boolean, empty: string, t: Messages): string {
  return unreadable ? configUnreadableLine(t) : empty;
}

/** 起名、认领、起名添加没成的那一句（名字被占另有一句）：remote.json 读不出来时同上面那一句 */
export function nameFailedLine(failure: Exclude<Extract<CloudNameResult, { ok: false }>["failure"], "taken">, computer: string, t: Messages): string {
  return failure === "config-damaged" ? configUnreadableLine(t) : t.cloud.identityFailed[failure](computer);
}

/** 设置页说不说那一句：快照（侧栏的轮询）说读不出来，或设置这一次读到的就读不出来（快照还没到时也说） */
export function settingsUnreadable(snapshotSays: boolean, settings: CloudSettings): boolean {
  return snapshotSays || settings.configUnreadable === true;
}
