import type { CloudComputer, CloudListDirsPurpose, CloudListDirsResult } from "@shared/remote-setup";
import { api } from "../../api";

export async function fetchCloudFolder(
  computer: CloudComputer,
  path: string | null,
  purpose: CloudListDirsPurpose,
): Promise<{ path: string | null; listing: CloudListDirsResult }> {
  try {
    const listing = await api.remoteSetup.listDirs({ computerId: computer.id, path, purpose });
    return { path: listing.ok ? listing.path : path, listing };
  } catch (cause: unknown) {
    return { path, listing: { ok: false, failure: "offline", detail: cause instanceof Error ? cause.message : String(cause) } };
  }
}
