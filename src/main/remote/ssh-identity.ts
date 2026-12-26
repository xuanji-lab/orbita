/**
 * 开发版 ORBITA_DEV_OWN_KEY=1：这个实例用 userData 下自己的一把 ed25519，当另一个人。打包版不认这个开关。
 * 开着时本机起的 ssh 只递这一把（sshIdentityArgs），报给互联电脑、给人看的公钥也是这一把（personPublicKeys）。
 * 钥匙第一次要用时生成，已有的绝不覆盖（generateKeyIn 的硬链接）。
 */
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { CloudGenerateKeyResult, CloudPublicKey } from "../../shared/remote-setup.ts";
import { sshIdentityArgs as identityArgsFor } from "../../shared/remote-ssh-identity.ts";
import { generateKeyIn, generateLocalKey, readLocalPublicKeys, readPublicKeysIn } from "./local-keys.ts";
import { runLocal, type LocalRunner } from "./local-run.ts";

const KEY_DIR = "ssh";
const KEY_FILE = "id_ed25519";
const KEY_COMMENT = "orbita-dev-own-key";

export function ownKeyPathFor(options: { packaged: boolean; env: NodeJS.ProcessEnv; userData: string }): string | null {
  if (options.packaged || options.env["ORBITA_DEV_OWN_KEY"] !== "1") return null;
  return join(options.userData, KEY_DIR, KEY_FILE);
}

let ownKeyPath: string | null = null;
let making: Promise<CloudGenerateKeyResult> | null = null;

/** 进程里只设一次（index.ts 定好 userData 之后）；测试里设回 null */
export function setOwnSshKey(path: string | null): void {
  ownKeyPath = path;
  making = null;
}

export function ownSshKeyPath(): string | null {
  return ownKeyPath;
}

export function sshIdentityArgs(): string[] {
  return identityArgsFor(ownKeyPath);
}

async function readOwn(path: string): Promise<CloudPublicKey | null> {
  return (await readPublicKeysIn(dirname(path), [`${basename(path)}.pub`]))[0] ?? null;
}

/** 并发的几次要用只生成一次；生成失败的下一次再试 */
export async function ensureOwnKey(path: string, run: LocalRunner = runLocal): Promise<CloudGenerateKeyResult> {
  const found = await readOwn(path);
  if (found !== null) return { ok: true, key: found };
  if (making === null) {
    making = generateKeyIn(dirname(path), run, ["-C", KEY_COMMENT]);
    void making.then((made) => {
      if (!made.ok) making = null;
    });
  }
  return making;
}

/** 这个人的公钥：开着开关时只有自己那一把（没有就生成），关着时是 ~/.ssh 下默认身份的 *.pub */
export async function personPublicKeys(home: string = homedir(), run: LocalRunner = runLocal): Promise<CloudPublicKey[]> {
  if (ownKeyPath === null) return readLocalPublicKeys(home);
  const made = await ensureOwnKey(ownKeyPath, run);
  return made.ok ? [made.key] : [];
}

/** 设置页的「生成钥匙」：开着开关时生成的是自己那一把 */
export function generatePersonKey(home: string = homedir()): Promise<CloudGenerateKeyResult> {
  return ownKeyPath === null ? generateLocalKey(home) : ensureOwnKey(ownKeyPath);
}
