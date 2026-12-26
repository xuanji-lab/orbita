/**
 * 开发版的「自己一把钥匙」（ORBITA_DEV_OWN_KEY=1）：同一台电脑上的第二个实例当另一个人。
 * 主进程起的每一个 ssh 与交给终端的每一条 ssh 命令，身份那一段都从 sshIdentityArgs 来：
 * 没开时是空的，参数与命令与不认这个开关时一字不差。
 *
 * -i 而不是 -o IdentityFile=：参数数组不经 ssh 的配置行分词，带空格的路径（macOS 的 Application Support）原样可用。
 * 只关掉默认身份与 agent；known_hosts 与 ~/.ssh/config 的别名照用。
 */
export function sshIdentityArgs(ownKeyPath: string | null): string[] {
  if (ownKeyPath === null) return [];
  return ["-i", ownKeyPath, "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none"];
}

/** 主进程建窗口时塞进 additionalArguments，preload 同步读出 */
export const OWN_SSH_KEY_ARG = "--orbita-own-ssh-key=";

export function readOwnSshKeyArg(argv: readonly string[]): string | null {
  const arg = argv.find((entry) => entry.startsWith(OWN_SSH_KEY_ARG));
  if (arg === undefined) return null;
  const value = arg.slice(OWN_SSH_KEY_ARG.length);
  return value === "" || /[\r\n\0]/.test(value) ? null : value;
}
