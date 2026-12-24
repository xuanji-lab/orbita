/**
 * 四个系统都画同一个中性的服务器图标：Apple、Microsoft、Huawei 的标志是商标，不凭记忆画一份进仓库。
 * 有了正经来源的标志（按 design-system/assets 的规矩登记来源与许可），换掉对应那一项的 icon 即可。
 */
import type { CloudOs } from "@shared/remote-setup";
import type { IconName } from "../../shell/Icon";

const OS_ICONS: Readonly<Record<CloudOs, IconName>> = {
  linux: "server",
  macos: "server",
  windows: "server",
  harmony: "server",
  unknown: "server",
};

/** 调用方总把系统名（t.cloud.os）写在提示与无障碍标签里：图标是中性的时候只有它说得清 */
export function osIconOf(os: CloudOs): IconName {
  return OS_ICONS[os];
}
