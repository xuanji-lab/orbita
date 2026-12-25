/** 鸿蒙没有能再发布的标志（来源与许可见 design-system/assets/os-marks/LICENSE），画中性的服务器图标 */
import type { CloudOs } from "@shared/remote-setup";

export type OsMarkKind = "linux" | "apple" | "windows" | "other";

const MARKS: Readonly<Record<Exclude<CloudOs, "unknown">, OsMarkKind>> = {
  linux: "linux",
  macos: "apple",
  windows: "windows",
  harmony: "other",
};

export function osMarkOf(os: Exclude<CloudOs, "unknown">): OsMarkKind {
  return MARKS[os];
}

export type RowAvatar = { kind: "pending" } | { kind: "system"; os: Exclude<CloudOs, "unknown"> };

export function rowAvatarOf(os: CloudOs | null): RowAvatar {
  if (os === null || os === "unknown") return { kind: "pending" };
  return { kind: "system", os };
}
