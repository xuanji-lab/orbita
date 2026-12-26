/** 删除只动名单条目，绝不碰目录本身。 */
import { callHelper, ensureHelper, HelperCallError } from "./helper-client.ts";
import type { SshExecutor } from "./ssh-exec.ts";
import { requirePosixDir } from "./validate.ts";

export interface RemoteWorkspaceEntry {
  id: string;
  dir: string;
  name: string;
  /** 登记它的人在这台互联电脑上的身份 id（名字在名册里，不在名单里存第二份） */
  createdBy: string | null;
  createdAt: number;
}

function parseEntry(raw: unknown): RemoteWorkspaceEntry | null {
  if (typeof raw !== "object" || raw === null) return null;
  const id = Reflect.get(raw, "id");
  const dir = Reflect.get(raw, "dir");
  const name = Reflect.get(raw, "name");
  if (typeof id !== "string" || id === "" || typeof dir !== "string" || typeof name !== "string") return null;
  const createdByRaw = Reflect.get(raw, "createdBy");
  const createdById = typeof createdByRaw === "object" && createdByRaw !== null ? Reflect.get(createdByRaw, "id") : null;
  const createdBy = typeof createdById === "string" && createdById !== "" ? createdById : null;
  const createdAt = Reflect.get(raw, "createdAt");
  return { id, dir, name, createdBy, createdAt: typeof createdAt === "number" ? createdAt : 0 };
}

/**
 * 登记一个共享工作区。同一目录（按 realpath）重复登记会吃 HelperCallError("duplicate")；
 * identityId 不在互联电脑的名册里（还没起名）吃 HelperCallError("no-identity")。
 */
export async function addRemoteWorkspace(
  exec: SshExecutor,
  target: string,
  args: { dir: string; name: string; identityId: string },
): Promise<RemoteWorkspaceEntry> {
  const name = args.name.trim();
  if (name === "" || name.length > 80) throw new HelperCallError("invalid", "工作区名字空或超长");
  const dir = requirePosixDir(args.dir, "dir");
  const helperPath = await ensureHelper(exec, target);
  const data = await callHelper<unknown>(exec, target, helperPath, {
    cmd: "workspace-add",
    args: { dir, name, identityId: args.identityId },
  });
  const entry = parseEntry(data);
  if (entry === null) throw new Error("unexpected workspace-add result shape");
  return entry;
}

/** 按 id，或按目录（{ dir }，界面只知道快照里的目录）。不在名单里吃 HelperCallError("not-found") */
export async function removeRemoteWorkspace(exec: SshExecutor, target: string, which: string | { dir: string }): Promise<void> {
  const args =
    typeof which === "string"
      ? { id: which.trim() }
      : { dir: requirePosixDir(which.dir, "dir") };
  if ("id" in args && args.id === "") throw new HelperCallError("invalid", "id must not be empty");
  const helperPath = await ensureHelper(exec, target);
  await callHelper<unknown>(exec, target, helperPath, { cmd: "workspace-remove", args });
}

/**
 * 列服务器上某个目录的子目录（新建流程的选目录用）；不跟软链跳出、隐藏目录不列、条数封顶。
 * path 为 null = 登录用户的家目录（助手在服务器上展开）。entries 带「已登记成共享工作区」标记。
 * 目录不在吃 HelperCallError("missing")，没权限吃 HelperCallError("permission")
 */
export async function listRemoteDirs(
  exec: SshExecutor,
  target: string,
  path: string | null,
): Promise<{ path: string; dirs: string[]; entries: { name: string; registered: boolean }[]; truncated: boolean }> {
  const dir = path === null ? null : requirePosixDir(path, "path");
  const helperPath = await ensureHelper(exec, target);
  const data = await callHelper<unknown>(exec, target, helperPath, {
    cmd: "dirs",
    args: dir === null ? {} : { path: dir },
  });
  if (typeof data !== "object" || data === null) throw new Error("unexpected dirs result shape");
  const rawDirs = Reflect.get(data, "dirs");
  const dirs = Array.isArray(rawDirs) ? rawDirs.filter((entry): entry is string => typeof entry === "string") : [];
  const rawEntries = Reflect.get(data, "entries");
  const entries: { name: string; registered: boolean }[] = [];
  for (const raw of Array.isArray(rawEntries) ? rawEntries : []) {
    if (typeof raw !== "object" || raw === null) continue;
    const name = Reflect.get(raw, "name");
    if (typeof name === "string") entries.push({ name, registered: Reflect.get(raw, "registered") === true });
  }
  const resolved = Reflect.get(data, "path");
  return {
    path: typeof resolved === "string" ? resolved : (dir ?? ""),
    dirs,
    entries: entries.length === dirs.length ? entries : dirs.map((name) => ({ name, registered: false })),
    truncated: Reflect.get(data, "truncated") === true,
  };
}

/**
 * 给共享工作区附加一个文件夹（全队一份）。助手在互联电脑上 realpath 之后再比、再存；被拒吃 HelperCallError：
 * main-folder / duplicate / missing / not-directory / unreadable / invalid（满了）/ not-found（工作区不在名单里）/
 * no-identity（还没起名）/ unknown-command（助手太旧）
 */
export async function attachRemoteDir(
  exec: SshExecutor,
  target: string,
  args: { workspaceId: string; dir: string; identityId: string },
): Promise<void> {
  const dir = requirePosixDir(args.dir, "dir");
  const helperPath = await ensureHelper(exec, target);
  await callHelper<unknown>(exec, target, helperPath, {
    cmd: "workspace-attach",
    args: { workspaceId: args.workspaceId, dir, identityId: args.identityId },
  });
}

/** 只动名单；已经不在名单里回 false（不报错）。工作区不在名单里吃 HelperCallError("not-found") */
export async function detachRemoteDir(exec: SshExecutor, target: string, args: { workspaceId: string; dir: string }): Promise<boolean> {
  const dir = requirePosixDir(args.dir, "dir");
  const helperPath = await ensureHelper(exec, target);
  const data = await callHelper<unknown>(exec, target, helperPath, { cmd: "workspace-detach", args: { workspaceId: args.workspaceId, dir } });
  return typeof data === "object" && data !== null && Reflect.get(data, "removed") === true;
}
