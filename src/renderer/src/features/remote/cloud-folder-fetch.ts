import type { CloudComputer, CloudListDirsResult } from "@shared/remote-setup";
import { api } from "../../api";

/** 读失败也回一份（offline），调用方只管按 computer + path 认是不是还是那一层 */
export async function fetchCloudFolder(computer: CloudComputer, path: string | null): Promise<{ path: string | null; listing: CloudListDirsResult }> {
  try {
    const listing = await api.remoteSetup.listDirs({ computerId: computer.id, path });
    return { path: listing.ok ? listing.path : path, listing };
  } catch (cause: unknown) {
    return { path, listing: { ok: false, failure: "offline", detail: cause instanceof Error ? cause.message : String(cause) } };
  }
}
