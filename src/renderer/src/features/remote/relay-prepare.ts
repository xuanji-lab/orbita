/**
 * 人自己在中转站上有能 sudo 的账号时，Orbita 备好的那一段：用人的账号登录上去，以 root 跑。
 * 拼进去的每个值都先校验、再按 POSIX 单引号转义；跑两次第二次什么都不改；不碰人自己的账号。
 */
import { isRelayAccount, isRelayPort, parsePublicKey } from "../../../../shared/remote-setup.ts";
import type { Messages } from "../../messages-en.ts";
import { PASSWORD_OFF_FILE, PASSWORD_OFF_PATH, relayKeyOptions, relayPortRefusal, relaySshdSnippet } from "./route-guide.ts";
import { quoteArg, sshSessionCommand, type ShellKind } from "./terminal-command.ts";

type PrepareWords = Messages["cloud"]["relayPrepare"];
type PasswordOffWords = Messages["cloud"]["passwordOff"];

function sh(value: string): string {
  return quoteArg(value, "posix") ?? "''";
}

export interface RelayPrepareInput {
  account: string;
  port: number;
  /** 中转站自己的 ssh 端口：转发端口不能和它相同 */
  sshPort: number;
  publicKey: string;
}

const SSHD = 'SSHD=$(command -v sshd || echo /usr/sbin/sshd)';
const RELOAD = "{ systemctl reload ssh || systemctl reload sshd || service ssh reload; } >/dev/null 2>&1";
/** 文档用的地址（RFC 5737）：代表「从外面来的」，不会撞上谁的 Match 规则 */
const OUTSIDE_ADDR = "203.0.113.1";
/** 建账号时写进备注栏：上一次建了账号、没放上钥匙就停了的，下一次还认得是自己建的 */
const RELAY_ACCOUNT_MARK = "Orbita relay";

/**
 * 要 root 的每一段都以人的账号起头（bash 文件），自己再经 sudo 以 root 重跑一遍：
 * 没有 sudo、不在 sudoers 里、密码不对，都停在这里，最后一行是 failLine 打出来的那一句，不只是 ssh 的「连接关了」
 */
export function sudoSelf(failLine: string): string[] {
  return [
    'if [ "$(id -u)" != 0 ]; then',
    `  [ "\${1:-}" != again ] || ${failLine}`,
    `  command -v sudo >/dev/null 2>&1 && sudo true || ${failLine}`,
    '  exec sudo bash "$0" again',
    "fi",
  ];
}

/**
 * 以人的账号跑（bash 文件），自己再经 sudo 以 root 跑一遍：sudo 不成时还能说一句人看得懂的。
 * 写 ssh 配置前后各取一次别的账号看到的 sshd -T，不一样就说明 Match 没在文件末尾收住，退回去不重载。
 * 最后一行说做完了，或者卡在哪一步
 */
export function relayPrepareScript(input: RelayPrepareInput, words: PrepareWords): string | null {
  const key = parsePublicKey(input.publicKey);
  if (!isRelayAccount(input.account) || !isRelayPort(input.port) || relayPortRefusal(input.port, input.sshPort) !== null || !key.ok) return null;
  const port = String(input.port);
  const keyLine = `${relayKeyOptions(port)} ${key.line}`;
  const blob = key.line.split(" ").slice(0, 2).join(" ");
  const fail = (text: string): string => `fail ${sh(text)}`;
  const undoFail = (text: string): string => `{ undo; ${fail(text)}; }`;
  return [
    "set -u",
    "export LC_ALL=C",
    "fail() { printf '%s\\n' \"$1\"; exit 1; }",
    ...sudoSelf(fail(words.failed.root)),
    `ACCOUNT=${sh(input.account)}`,
    `OTHER=${sh(`orbita-check-${input.account}`)}`,
    `PORT=${port}`,
    `KEYLINE=${sh(keyLine)}`,
    `BLOB=${sh(blob)}`,
    `BLOCK=${sh(relaySshdSnippet(input.account))}`,
    "CONF=/etc/ssh/sshd_config",
    `DROP=/etc/ssh/sshd_config.d/orbita-relay-${input.account}.conf`,
    SSHD,
    `dump() { "$SSHD" -T -C "user=$1,host=x,addr=${OUTSIDE_ADDR}" 2>/dev/null; }`,
    `[ "$ACCOUNT" != "\${SUDO_USER:-}" ] || ${fail(words.failed.same)}`,
    "",
    "NEW=",
    "if id -u \"$ACCOUNT\" >/dev/null 2>&1; then",
    "  case \"$(getent passwd \"$ACCOUNT\" | cut -d: -f7)\" in",
    "    */nologin|*/false) ;;",
    `    *) ${fail(words.failed.taken(input.account))} ;;`,
    "  esac",
    `  [ "$(getent passwd "$ACCOUNT" | cut -d: -f5)" = ${sh(RELAY_ACCOUNT_MARK)} ] ||`,
    "    grep -q '^restrict,port-forwarding,permitlisten=' \"$(getent passwd \"$ACCOUNT\" | cut -d: -f6)/.ssh/authorized_keys\" 2>/dev/null ||",
    `    ${fail(words.failed.taken(input.account))}`,
    "else",
    "  NEW=1",
    "fi",
    "",
    `BEFORE=$(dump "$OTHER") || ${fail(words.failed.scope)}`,
    `SAVED=$(mktemp) || ${fail(words.failed.sshd)}`,
    "trap 'rm -f \"$SAVED\"' EXIT",
    "CHANGED=",
    'undo() { case "$CHANGED" in new) rm -f "$DROP" ;; drop) cat "$SAVED" > "$DROP" ;; conf) cat "$SAVED" > "$CONF" ;; esac; }',
    "if grep -Eiq '^[[:space:]]*Include[[:space:]]+(/etc/ssh/)?sshd_config\\.d/\\*\\.conf([[:space:]]|$)' \"$CONF\"; then",
    "  if [ \"$(cat \"$DROP\" 2>/dev/null)\" != \"$BLOCK\" ]; then",
    `    if [ -e "$DROP" ]; then cp "$DROP" "$SAVED" && CHANGED=drop || ${fail(words.failed.sshd)}; else CHANGED=new; fi`,
    `    printf '%s\\n' "$BLOCK" > "$DROP" || ${undoFail(words.failed.sshd)}`,
    "  fi",
    "elif ! grep -qxF \"# orbita relay: $ACCOUNT\" \"$CONF\"; then",
    `  cp "$CONF" "$SAVED" && CHANGED=conf || ${fail(words.failed.sshd)}`,
    `  printf '\\n# orbita relay: %s\\n%s\\n' "$ACCOUNT" "$BLOCK" >> "$CONF" || ${undoFail(words.failed.sshd)}`,
    "fi",
    `[ -z "$CHANGED" ] || "$SSHD" -t || ${undoFail(words.failed.test)}`,
    `AFTER=$(dump "$OTHER") && MINE=$(dump "$ACCOUNT") || ${undoFail(words.failed.scope)}`,
    '[ "$AFTER" = "$BEFORE" ] &&',
    // OpenSSH 10.4 起 sshd -T 打出来的键是 GatewayPorts 这样的大小写，之前全小写
    "  printf '%s\\n' \"$MINE\" | grep -qix 'gatewayports yes' &&",
    `  printf '%s\\n' "$MINE" | grep -qix 'allowtcpforwarding remote' || ${undoFail(words.failed.scope)}`,
    "",
    `[ -z "$NEW" ] || useradd -m -s "$(command -v nologin || echo /bin/false)" -c ${sh(RELAY_ACCOUNT_MARK)} -p '*' "$ACCOUNT" || ${undoFail(words.failed.account)}`,
    "HOME_DIR=$(getent passwd \"$ACCOUNT\" | cut -d: -f6)",
    `[ -n "$HOME_DIR" ] && [ -d "$HOME_DIR" ] || ${undoFail(words.failed.key)}`,
    `[ -d "$HOME_DIR/.ssh" ] || { mkdir "$HOME_DIR/.ssh" && chmod 700 "$HOME_DIR/.ssh" && chown "$ACCOUNT:" "$HOME_DIR/.ssh"; } || ${undoFail(words.failed.key)}`,
    "AK=\"$HOME_DIR/.ssh/authorized_keys\"",
    `{ [ -e "$AK" ] || : > "$AK"; } && NEXT=$(mktemp "$AK.XXXXXX") || ${undoFail(words.failed.key)}`,
    "awk -v blob=\"$BLOB\" -v want=\"$KEYLINE\" 'index($0, \"restrict,port-forwarding,permitlisten=\") == 1 && index($0, \" \" blob) > 0 && $0 != want { next } { print }' \"$AK\" > \"$NEXT\" &&",
    `  { grep -qxF -- "$KEYLINE" "$NEXT" || printf '%s\\n' "$KEYLINE" >> "$NEXT"; } || { rm -f "$NEXT"; undo; ${fail(words.failed.key)}; }`,
    "if cmp -s \"$NEXT\" \"$AK\"; then",
    "  rm -f \"$NEXT\"",
    "else",
    `  chmod 600 "$NEXT" && chown "$ACCOUNT:" "$NEXT" && mv "$NEXT" "$AK" || { rm -f "$NEXT"; undo; ${fail(words.failed.key)}; }`,
    "fi",
    `[ -z "$CHANGED" ] || ${RELOAD} || ${undoFail(words.failed.reload)}`,
    "",
    "if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q '^Status: active'; then",
    `  ufw status | grep -Eq "^$PORT/tcp[[:space:]]+ALLOW" || ufw allow "$PORT/tcp" >/dev/null || ${fail(words.failed.firewall)}`,
    "fi",
    `printf '%s\\n' ${sh(words.done)}`,
  ].join("\n");
}

/**
 * 互联电脑上第 1 步：以人自己的登录起头，经 sudo 以 root 跑。写之前、写之后各取一次外面来的连接看到的 sshd -T：
 * 不一样就是 Match 没在文件末尾收住；本机来的还收密码就是文件没被读到。两样都退回去、不重载
 */
export function passwordOffScript(words: PasswordOffWords): string {
  const fail = (text: string): string => `fail ${sh(text)}`;
  const undoFail = (text: string): string => `{ undo; ${fail(text)}; }`;
  return [
    "set -u",
    "export LC_ALL=C",
    "fail() { printf '%s\\n' \"$1\"; exit 1; }",
    ...sudoSelf(fail(words.failed.root)),
    `DROP=${PASSWORD_OFF_PATH}`,
    `FILE=${sh(PASSWORD_OFF_FILE)}`,
    SSHD,
    'dump() { "$SSHD" -T -C "user=orbita-check,host=x,addr=$1" 2>/dev/null; }',
    `BEFORE=$(dump ${OUTSIDE_ADDR}) || ${fail(words.failed.scope)}`,
    `SAVED=$(mktemp) || ${fail(words.failed.write)}`,
    "trap 'rm -f \"$SAVED\"' EXIT",
    "HAD=",
    `if [ -e "$DROP" ]; then cp "$DROP" "$SAVED" && HAD=1 || ${fail(words.failed.write)}; fi`,
    'undo() { if [ -n "$HAD" ]; then cat "$SAVED" > "$DROP"; else rm -f "$DROP"; fi; }',
    `printf '%s' "$FILE" > "$DROP" || ${undoFail(words.failed.write)}`,
    `"$SSHD" -t || ${undoFail(words.failed.test)}`,
    `AFTER=$(dump ${OUTSIDE_ADDR}) && LOOP=$(dump 127.0.0.1) || ${undoFail(words.failed.scope)}`,
    '[ "$AFTER" = "$BEFORE" ] &&',
    // 同上：新旧两种大小写都认
    "  printf '%s\\n' \"$LOOP\" | grep -qix 'passwordauthentication no' &&",
    `  printf '%s\\n' "$LOOP" | grep -qix 'kbdinteractiveauthentication no' || ${undoFail(words.failed.scope)}`,
    `${RELOAD} || ${fail(words.failed.reload)}`,
    `printf '%s\\n' ${sh(words.done)}`,
  ].join("\n");
}

function base64Of(text: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/**
 * 终端里那一行：用人自己的账号登录中转站，把这段放进临时文件交给 bash。
 * 走 base64：cmd 包不住换行与双引号；不走管道：脚本里的命令读 stdin 会把后面的脚本吃掉
 */
export function relayPrepareRemote(script: string): string {
  return `f=$(mktemp) && echo ${base64Of(script)} | base64 -d > $f && bash $f; rm -f $f`;
}

export function passwordOffRemote(words: PasswordOffWords): string {
  return relayPrepareRemote(passwordOffScript(words));
}

export function relayPrepareCommand(login: { account: string; host: string }, sshPort: number, script: string, shell: ShellKind): string | null {
  const address = `${login.account}@${login.host}${sshPort === 22 ? "" : `:${String(sshPort)}`}`;
  return sshSessionCommand(address, shell, relayPrepareRemote(script));
}
