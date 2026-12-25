/**
 * 公钥按电脑的别名记，不按地址：这台的每条线路核的都是同一组钥。文件只由本机写，ssh 从不往里加；用户的 ~/.ssh/known_hosts 不碰。
 */
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { parsePublicKey } from "../../shared/remote-setup.ts";
import { writeTextAtomic } from "../atomic-write.ts";
import { sshConfigPath, sshFingerprint } from "./host-key.ts";

export function lineAlias(computerId: string): string {
  return `orbita-line-${computerId}`;
}

export function hostKeyLine(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const parsed = parsePublicKey(value);
  if (!parsed.ok) return null;
  const [type = "", body = ""] = parsed.line.split(" ");
  return `${type} ${body}`;
}

export function hostKeyFingerprint(line: string): string {
  return sshFingerprint(line.split(" ")[1] ?? "");
}

/** 路径放不进 ssh 配置值时退成一个从没记过的别名：照样严格检查，连不上 */
export function pinnedSshOptions(file: string, computerId: string, platform: NodeJS.Platform = process.platform): string[] {
  const path = sshConfigPath(file, platform);
  if (path === null) return ["-o", "StrictHostKeyChecking=yes", "-o", `HostKeyAlias=${lineAlias(computerId)}-unpinnable`, "-o", "UpdateHostKeys=no"];
  return [
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    `HostKeyAlias=${lineAlias(computerId)}`,
    "-o",
    `UserKnownHostsFile=${path}`,
    "-o",
    "UpdateHostKeys=no",
    "-o",
    "CheckHostIP=no",
  ];
}

export function knownHostsText(computerId: string, keys: readonly string[]): string {
  return keys.map((key) => `${lineAlias(computerId)} ${key}\n`).join("");
}

export class LinePins {
  private readonly dir: string;
  private readonly platform: NodeJS.Platform;

  constructor(options: { dir: string; platform?: NodeJS.Platform }) {
    this.dir = options.dir;
    this.platform = options.platform ?? process.platform;
  }

  file(computerId: string): string {
    return join(this.dir, `${computerId}.known_hosts`);
  }

  options(computerId: string): string[] {
    return pinnedSshOptions(this.file(computerId), computerId, this.platform);
  }

  async write(computerId: string, keys: readonly string[]): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await writeTextAtomic(this.file(computerId), knownHostsText(computerId, keys), { mode: 0o600 });
  }

  async read(computerId: string): Promise<string> {
    try {
      return await readFile(this.file(computerId), "utf8");
    } catch {
      return "";
    }
  }

  async remove(computerId: string): Promise<void> {
    await rm(this.file(computerId), { force: true });
  }

  async withTemporary<T>(alias: string, key: string, run: (options: string[]) => Promise<T>): Promise<T> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const file = join(this.dir, `${alias}.known_hosts`);
    await writeTextAtomic(file, knownHostsText(alias, [key]), { mode: 0o600 });
    try {
      return await run(pinnedSshOptions(file, alias, this.platform));
    } finally {
      await rm(file, { force: true });
    }
  }
}
