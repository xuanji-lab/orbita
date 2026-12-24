/**
 * 本机的 SSH 公钥（设置 › 互联 › 添加 的引导用，2026-12-19）：给「加入别人的互联电脑」那一方看、复制给服务器主人。
 *
 * 只读、只读公钥：
 * - 只看 ~/.ssh 下 ssh 默认会拿去试的那几个身份的 *.pub（ssh_config(5) 的 IdentityFile 默认值），不列目录、
 *   不读别的文件——私钥文件名从不出现在这里；
 * - 文件必须是普通文件：软链一律不跟（lstat 判 + O_NOFOLLOW 打开 + 打开后再比一次 inode，防判完被换），
 *   所以不会顺着软链读到 ~/.ssh 外面去；~/.ssh 本身是软链（有人用 dotfiles 管理）时照常进去；
 * - 超过 16 KB 的不读；内容过 shared 的 parsePublicKey 才回，回的是校验后重新拼出的一行。
 * 家目录由调用方给（ipc.ts 给 os.homedir()），测试给假 HOME。
 *
 * 生成（2026-12-21，generateLocalKey）：本机还没有密钥时，替人做原来引导里让人手动做的那一步——
 * `ssh-keygen -t ed25519`、默认位置、无口令。绝不覆盖、不替换已有的文件：
 * - id_ed25519 或 id_ed25519.pub 已经在（含软链）就什么都不做；
 * - ssh-keygen 先写进 ~/.ssh 下一个新建的临时目录，再用硬链接放到默认位置——硬链接在目标已存在时失败（EEXIST），
 *   查过之后、放之前有人写了同名文件也不会被盖掉；私钥的权限（POSIX 的 600、Windows 的 ACL）是 ssh-keygen 自己设的，
 *   硬链接是同一个文件，原样带过去；
 * - 路径都由 node:path 拼、参数数组交给 ssh-keygen、不经 shell：Windows 的 C:\Users\… 与带空格的家目录一样走。
 */
import { constants } from "node:fs";
import { link, lstat, mkdir, mkdtemp, open, rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import { parsePublicKey, type CloudGenerateKeyResult, type CloudPublicKey } from "../../shared/remote-setup.ts";
import { runLocal, type LocalRunner } from "./local-run.ts";

/** ssh 默认身份的公钥文件，按推荐顺序（ed25519 优先）；至多这么几把 */
const DEFAULT_PUBLIC_KEYS = ["id_ed25519.pub", "id_ecdsa.pub", "id_rsa.pub", "id_ed25519_sk.pub", "id_ecdsa_sk.pub"] as const;

const MAX_BYTES = 16 * 1024;

export async function readLocalPublicKeys(home: string): Promise<CloudPublicKey[]> {
  const dir = join(home, ".ssh");
  const keys: CloudPublicKey[] = [];
  for (const file of DEFAULT_PUBLIC_KEYS) {
    const text = await readPlainFile(join(dir, file));
    if (text === null) continue;
    const parsed = parsePublicKey(text);
    if (parsed.ok) keys.push({ file, line: parsed.line });
  }
  return keys;
}

/** 读一个普通文件（不是软链、不超过上限）；不存在、读不了、不合要求都回 null */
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

/** 生成 ~/.ssh/id_ed25519（无口令）；已有就不动。成功回读出来的公钥 */
export async function generateLocalKey(home: string, run: LocalRunner = runLocal): Promise<CloudGenerateKeyResult> {
  const dir = join(home, ".ssh");
  const privatePath = join(dir, "id_ed25519");
  const publicPath = `${privatePath}.pub`;
  if ((await present(privatePath)) || (await present(publicPath))) {
    return { ok: false, failure: "exists", detail: `${privatePath} already exists` };
  }
  try {
    // 只在 ~/.ssh 不在时新建（700）；已经在的不改它的权限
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
    const made = await run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", fresh], 60_000);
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
  const key = (await readLocalPublicKeys(home)).find((candidate) => candidate.file === "id_ed25519.pub");
  return key === undefined ? { ok: false, failure: "failed", detail: `${publicPath} is not a readable public key` } : { ok: true, key };
}
