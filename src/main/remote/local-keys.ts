/**
 * 只读公钥：只看 ~/.ssh 下 ssh 默认会拿去试的那几个身份的 *.pub，不列目录、不读别的文件。
 * 软链一律不跟（lstat 判 + O_NOFOLLOW 打开 + 打开后再比一次 inode，防判完被换）；~/.ssh 本身是软链时照常进去。
 * 超过 16 KB 的不读；回的是 parsePublicKey 校验后重新拼出的一行。
 *
 * 生成绝不覆盖已有的文件：ssh-keygen 先写进 ~/.ssh 下新建的临时目录，再用硬链接放到默认位置——目标已存在时
 * 硬链接失败（EEXIST），查过之后有人写了同名文件也不会被盖掉；私钥权限是 ssh-keygen 设的，硬链接原样带过去。
 * 参数数组交给 ssh-keygen、不经 shell：Windows 路径与带空格的家目录一样走。
 */
import { constants } from "node:fs";
import { link, lstat, mkdir, mkdtemp, open, rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import { parsePublicKey, type CloudGenerateKeyResult, type CloudPublicKey } from "../../shared/remote-setup.ts";
import { runLocal, type LocalRunner } from "./local-run.ts";

/** ssh_config(5) 的 IdentityFile 默认值，ed25519 优先 */
const DEFAULT_PUBLIC_KEYS = ["id_ed25519.pub", "id_ecdsa.pub", "id_rsa.pub", "id_ed25519_sk.pub", "id_ecdsa_sk.pub"] as const;

const MAX_BYTES = 16 * 1024;

export async function readLocalPublicKeys(home: string): Promise<CloudPublicKey[]> {
  return readPublicKeysIn(join(home, ".ssh"), DEFAULT_PUBLIC_KEYS);
}

export async function readPublicKeysIn(dir: string, files: readonly string[]): Promise<CloudPublicKey[]> {
  const keys: CloudPublicKey[] = [];
  for (const file of files) {
    const text = await readPlainFile(join(dir, file));
    if (text === null) continue;
    const parsed = parsePublicKey(text);
    if (parsed.ok) keys.push({ file, line: parsed.line });
  }
  return keys;
}

async function readPlainFile(path: string): Promise<string | null> {
  try {
    const before = await lstat(path);
    if (!before.isFile() || before.size > MAX_BYTES) return null;
    // Windows 没有 O_NOFOLLOW（常量是 undefined），靠上面的 lstat 与下面的 inode 比对
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const after = await handle.stat();
      if (!after.isFile() || after.ino !== before.ino || after.dev !== before.dev) return null;
      const buffer = Buffer.alloc(MAX_BYTES + 1);
      const { bytesRead } = await handle.read(buffer, 0, MAX_BYTES + 1, 0);
      return bytesRead > MAX_BYTES ? null : buffer.subarray(0, bytesRead).toString("utf8");
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

function isExists(error: unknown): boolean {
  return typeof error === "object" && error !== null && Reflect.get(error, "code") === "EEXIST";
}

async function present(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

export async function generateLocalKey(home: string, run: LocalRunner = runLocal): Promise<CloudGenerateKeyResult> {
  return generateKeyIn(join(home, ".ssh"), run, []);
}

/** extraArgs 接在 ssh-keygen 的参数后面（如 -C 注释） */
export async function generateKeyIn(dir: string, run: LocalRunner, extraArgs: readonly string[]): Promise<CloudGenerateKeyResult> {
  const privatePath = join(dir, "id_ed25519");
  const publicPath = `${privatePath}.pub`;
  if ((await present(privatePath)) || (await present(publicPath))) {
    return { ok: false, failure: "exists", detail: `${privatePath} already exists` };
  }
  try {
    // 只在目录不在时新建（700）；已经在的不改它的权限
    await mkdir(dir, { recursive: true, mode: 0o700 });
  } catch (error) {
    return { ok: false, failure: "failed", detail: error instanceof Error ? error.message : String(error) };
  }
  let work: string;
  try {
    work = await mkdtemp(join(dir, ".orbita-keygen-"));
  } catch (error) {
    return { ok: false, failure: "failed", detail: error instanceof Error ? error.message : String(error) };
  }
  try {
    const fresh = join(work, "id_ed25519");
    const made = await run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", fresh, ...extraArgs], 60_000);
    if (made.code !== 0) {
      return { ok: false, failure: "failed", detail: (made.spawnError ?? made.stderr).trim().slice(0, 300) || `exit ${String(made.code)}` };
    }
    try {
      await link(fresh, privatePath);
    } catch (error) {
      return isExists(error)
        ? { ok: false, failure: "exists", detail: `${privatePath} already exists` }
        : { ok: false, failure: "failed", detail: error instanceof Error ? error.message : String(error) };
    }
    try {
      await link(`${fresh}.pub`, publicPath);
    } catch (error) {
      // 私钥刚放上、公钥那一格被人抢先写了：把刚放上的私钥收回（它是我们的那个文件：同一个 inode），不留半套
      const [mine, placed] = await Promise.all([lstat(fresh), lstat(privatePath)]);
      if (mine.ino === placed.ino && mine.dev === placed.dev) await unlink(privatePath);
      return isExists(error)
        ? { ok: false, failure: "exists", detail: `${publicPath} already exists` }
        : { ok: false, failure: "failed", detail: error instanceof Error ? error.message : String(error) };
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
  const key = (await readPublicKeysIn(dir, ["id_ed25519.pub"]))[0];
  return key === undefined ? { ok: false, failure: "failed", detail: `${publicPath} is not a readable public key` } : { ok: true, key };
}
