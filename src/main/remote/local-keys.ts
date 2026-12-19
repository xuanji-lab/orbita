/**
 * 本机的 SSH 公钥（设置 › 云电脑 › 添加 的引导用，2026-12-19）：给「加入别人的云电脑」那一方看、复制给服务器主人。
 *
 * 只读、只读公钥：
 * - 只看 ~/.ssh 下 ssh 默认会拿去试的那几个身份的 *.pub（ssh_config(5) 的 IdentityFile 默认值），不列目录、
 *   不读别的文件——私钥文件名从不出现在这里；
 * - 文件必须是普通文件：软链一律不跟（lstat 判 + O_NOFOLLOW 打开 + 打开后再比一次 inode，防判完被换），
 *   所以不会顺着软链读到 ~/.ssh 外面去；~/.ssh 本身是软链（有人用 dotfiles 管理）时照常进去；
 * - 超过 16 KB 的不读；内容过 shared 的 parsePublicKey 才回，回的是校验后重新拼出的一行。
 * 家目录由调用方给（ipc.ts 给 os.homedir()），测试给假 HOME。
 */
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import { parsePublicKey, type CloudPublicKey } from "../../shared/remote-setup.ts";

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
