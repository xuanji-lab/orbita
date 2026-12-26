/**
 * 人自己在中转站上有能 sudo 的账号时，Orbita 备好的那一段：用人的账号登录上去，以 root 跑。
 * 拼进去的每个值都先校验、再按 POSIX 单引号转义；跑两次第二次什么都不改；不碰人自己的账号。
 */
import { isRelayAccount, isRelayPort, parsePublicKey } from "../../../../shared/remote-setup.ts";
import type { Messages } from "../../messages-en.ts";
import { relayKeyOptions, relaySshdSnippet } from "./route-guide.ts";
import { quoteArg, sshSessionCommand, type ShellKind } from "./terminal-command.ts";

type PrepareWords = Messages["cloud"]["relayPrepare"];

function sh(value: string): string {
  return quoteArg(value, "posix") ?? "''";
}

export interface RelayPrepareInput {
  account: string;
  port: number;
  publicKey: string;
}

/** 以 root 跑（sudo bash 文件）；最后一行说做完了，或者卡在哪一步 */
export function relayPrepareScript(input: RelayPrepareInput, words: PrepareWords): string | null {
  const key = parsePublicKey(input.publicKey);
  if (!isRelayAccount(input.account) || !isRelayPort(input.port) || !key.ok) return null;
  const port = String(input.port);
  const keyLine = `${relayKeyOptions(port)} ${key.line}`;
  const blob = key.line.split(" ").slice(0, 2).join(" ");
  const fail = (text: string): string => `fail ${sh(text)}`;
  return [
    "set -u",
    "export LC_ALL=C",
    `ACCOUNT=${sh(input.account)}`,
    `PORT=${port}`,
    `KEYLINE=${sh(keyLine)}`,
    `BLOB=${sh(blob)}`,
    `BLOCK=${sh(relaySshdSnippet(input.account))}`,
    "CONF=/etc/ssh/sshd_config",
    `DROP=/etc/ssh/sshd_config.d/orbita-relay-${input.account}.conf`,
    "fail() { printf '%s\\n' \"$1\"; exit 1; }",
    `[ "$(id -u)" = 0 ] || ${fail(words.failed.root)}`,
    `[ "$ACCOUNT" != "\${SUDO_USER:-}" ] || ${fail(words.failed.same)}`,
    "",
    "if id -u \"$ACCOUNT\" >/dev/null 2>&1; then",
    "  case \"$(getent passwd \"$ACCOUNT\" | cut -d: -f7)\" in",
    "    */nologin|*/false) ;;",
    `    *) ${fail(words.failed.taken(input.account))} ;;`,
    "  esac",
    "else",
    `  useradd -m -s "$(command -v nologin || echo /bin/false)" -p '*' "$ACCOUNT" || ${fail(words.failed.account)}`,
    "fi",
    "",
    "HOME_DIR=$(getent passwd \"$ACCOUNT\" | cut -d: -f6)",
    `[ -n "$HOME_DIR" ] && [ -d "$HOME_DIR" ] || ${fail(words.failed.key)}`,
    `[ -d "$HOME_DIR/.ssh" ] || { mkdir "$HOME_DIR/.ssh" && chmod 700 "$HOME_DIR/.ssh" && chown "$ACCOUNT:" "$HOME_DIR/.ssh"; } || ${fail(words.failed.key)}`,
    "AK=\"$HOME_DIR/.ssh/authorized_keys\"",
    `{ [ -e "$AK" ] || : > "$AK"; } && NEXT=$(mktemp "$AK.XXXXXX") || ${fail(words.failed.key)}`,
    "awk -v blob=\"$BLOB\" -v want=\"$KEYLINE\" 'index($0, \"restrict,port-forwarding,permitlisten=\") == 1 && index($0, \" \" blob) > 0 && $0 != want { next } { print }' \"$AK\" > \"$NEXT\" &&",
    `  { grep -qxF -- "$KEYLINE" "$NEXT" || printf '%s\\n' "$KEYLINE" >> "$NEXT"; } || { rm -f "$NEXT"; ${fail(words.failed.key)}; }`,
    "if cmp -s \"$NEXT\" \"$AK\"; then",
    "  rm -f \"$NEXT\"",
    "else",
    `  chmod 600 "$NEXT" && chown "$ACCOUNT:" "$NEXT" && mv "$NEXT" "$AK" || { rm -f "$NEXT"; ${fail(words.failed.key)}; }`,
    "fi",
    "",
    "CHANGED=",
    "if grep -Eiq '^[[:space:]]*Include[[:space:]]+(/etc/ssh/)?sshd_config\\.d/\\*\\.conf([[:space:]]|$)' \"$CONF\"; then",
    "  if [ \"$(cat \"$DROP\" 2>/dev/null)\" != \"$BLOCK\" ]; then",
    `    printf '%s\\n' "$BLOCK" > "$DROP.new" && mv "$DROP.new" "$DROP" || ${fail(words.failed.sshd)}`,
    "    CHANGED=drop",
    "  fi",
    "elif ! grep -qxF \"# orbita relay: $ACCOUNT\" \"$CONF\"; then",
    `  cp -p "$CONF" "$CONF.orbita-backup" && printf '\\n# orbita relay: %s\\n%s\\n' "$ACCOUNT" "$BLOCK" >> "$CONF" || ${fail(words.failed.sshd)}`,
    "  CHANGED=conf",
    "fi",
    "if [ -n \"$CHANGED\" ]; then",
    "  if ! \"$(command -v sshd || echo /usr/sbin/sshd)\" -t; then",
    "    if [ \"$CHANGED\" = drop ]; then rm -f \"$DROP\"; else mv \"$CONF.orbita-backup\" \"$CONF\"; fi",
    `    ${fail(words.failed.test)}`,
    "  fi",
    `  { systemctl reload ssh || systemctl reload sshd || service ssh reload; } >/dev/null 2>&1 || ${fail(words.failed.reload)}`,
    "fi",
    "",
    "if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q '^Status: active'; then",
    `  ufw status | grep -Eq "^$PORT/tcp[[:space:]]+ALLOW" || ufw allow "$PORT/tcp" >/dev/null || ${fail(words.failed.firewall)}`,
    "fi",
    `printf '%s\\n' ${sh(words.done)}`,
  ].join("\n");
}

function base64Of(text: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/**
 * 终端里那一行：用人自己的账号登录中转站，把这段放进临时文件交给 sudo bash。
 * 走 base64：cmd 包不住换行与双引号；不走管道：脚本里的命令读 stdin 会把后面的脚本吃掉
 */
export function relayPrepareRemote(script: string): string {
  return `f=$(mktemp) && echo ${base64Of(script)} | base64 -d > $f && sudo bash $f; rm -f $f`;
}

export function relayPrepareCommand(login: { account: string; host: string }, sshPort: number, script: string, shell: ShellKind): string | null {
  const address = `${login.account}@${login.host}${sshPort === 22 ? "" : `:${String(sshPort)}`}`;
  return sshSessionCommand(address, shell, relayPrepareRemote(script));
}
