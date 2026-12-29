/** 工作区还没共享时那张菜单（纯函数，可测）：一句说清传什么，再按互联电脑分组列共享工作区，选中即共享 */
import type { RemoteWorkspace } from "@shared/remote-sessions";
import type { CloudComputer } from "@shared/remote-setup";
import type { Messages } from "../messages-en.ts";
import type { MenuItem } from "./Menu";
import { remoteEmptyLine } from "../features/remote/config-unreadable.ts";

export function workspaceShareItems(
  input: {
    targets: readonly RemoteWorkspace[];
    computers: readonly Pick<CloudComputer, "id" | "name">[];
    busy: boolean;
    note: string | null;
    /** 本机 remote.json 读不出来（快照的 configUnreadable）：没有目标不说「还没有工作区」 */
    configUnreadable?: boolean;
  },
  t: Messages,
  actions: { share: (computer: Pick<CloudComputer, "id" | "name">, cloudWorkspaceId: string) => void; openSettings: () => void },
): MenuItem[] {
  const note: MenuItem[] = input.note === null ? [] : [{ id: "note", label: input.note, fact: true }];
  return [
    { id: "title", label: t.share.title, header: true },
    { id: "fact", label: t.share.fact, fact: true },
    { id: "rule", label: "", rule: true },
    ...pickItems(input, t, actions),
    ...note,
  ];
}

function pickItems(
  input: { targets: readonly RemoteWorkspace[]; computers: readonly Pick<CloudComputer, "id" | "name">[]; busy: boolean; configUnreadable?: boolean },
  t: Messages,
  actions: { share: (computer: Pick<CloudComputer, "id" | "name">, cloudWorkspaceId: string) => void; openSettings: () => void },
): MenuItem[] {
  const { targets } = input;
  if (targets.length === 0) return [{ id: "none", label: remoteEmptyLine(input.configUnreadable === true, t.share.noTargets, t), fact: true }];
  const items: MenuItem[] = [{ id: "pick", label: t.share.pick, header: true }];
  const hosts = [...new Set(targets.map((w) => w.host))];
  for (const host of hosts) {
    const computer = input.computers.find((c) => c.name === host);
    items.push({ id: `h:${host}`, label: host, header: true });
    for (const target of targets.filter((w) => w.host === host)) {
      const offline = target.connection.status === "offline";
      const unnamed = target.me === null;
      items.push({
        id: `w:${target.id}`,
        label: target.name,
        icon: "server",
        hint: offline ? t.share.offline : unnamed ? t.share.needsName : undefined,
        disabled: offline || computer === undefined || input.busy,
        keepOpen: !unnamed,
        onSelect: unnamed ? actions.openSettings : () => computer !== undefined && actions.share(computer, target.id),
      });
    }
  }
  return items;
}
