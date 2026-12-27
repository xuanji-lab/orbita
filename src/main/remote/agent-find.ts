/**
 * 探测那一趟 ssh 里顺带看团队账号下有哪些智能体：命令在不在（只看文件可执行，绝不运行它），
 * 执行器放没放过（只列文件名）。都是纯 shell，没有 python3、助手再老也照样回话。
 */
import { CLOUD_AGENT_TOOLS, type CloudAgentTool, type CloudAgentsFound, type InstalledAgentId } from "../../shared/remote-setup.ts";
import { LINKED_AGENT_IDS, parseRunnerFileName, RUNNER_VERSION, type LinkedAgentId } from "../../shared/remote-agent.ts";

export const AGENT_COMMANDS: Readonly<Record<CloudAgentTool, string>> = { codex: "codex", kimi: "kimi", antigravity: "agy" };

/**
 * 找的地方：PATH、~/.local/bin（Codex 与 agy 的安装脚本装到这里）、~/.kimi-code/bin（Kimi 的），
 * npm 的全局前缀（环境变量或 ~/.npmrc 里的 prefix，不运行 npm），再是 Homebrew 的两个目录。
 * Claude Code 按助手起回合时找它的先后（claude_for_run），npm 前缀里的排最后：助手不在那里找，那一份只会是多出来的。
 * 每一份都报（不止第一份），连同真实路径，好按真实路径去重
 */
const NPM_PREFIX =
  'np="${NPM_CONFIG_PREFIX:-${npm_config_prefix:-}}"; ' +
  '[ -n "$np" ] || np=$(sed -n \'s/^[[:space:]]*prefix[[:space:]]*=[[:space:]]*//p\' "$HOME/.npmrc" 2>/dev/null | head -n 1 | tr -d \'"\\r\'); ' +
  'case "$np" in "~/"*) np="$HOME/${np#"~/"}" ;; \'${HOME}/\'*) np="$HOME/${np#\'${HOME}/\'}" ;; \'$HOME/\'*) np="$HOME/${np#\'$HOME/\'}" ;; esac';

/** 文件的修改时刻（秒）放进 $t：GNU 的 stat -c，不行再 BSD / macOS 的 stat -f；都不行是空的 */
const MTIME = (path: string): string => `t=$( (stat -c %Y "${path}" || stat -f %m "${path}") 2>/dev/null | head -n 1 )`;

/** 找过了（一份都没有时也回这一行）：没有它 = 那边没跑到这里，不说「没装」 */
const COPIES_SEEN = "copies:seen";

export const AGENT_FIND =
  `${NPM_PREFIX}; ` +
  `for n in claude ${CLOUD_AGENT_TOOLS.map((tool) => AGENT_COMMANDS[tool]).join(" ")}; do c=$(command -v "$n" 2>/dev/null); case "$c" in /*) ;; *) c="" ;; esac; ` +
  'if [ "$n" = claude ]; then set -- "$HOME/.local/bin/claude" "$c" "$HOME/.claude/local/claude" /opt/homebrew/bin/claude /usr/local/bin/claude ${np:+"$np/bin/claude"}; ' +
  'else set -- "$c" "$HOME/.local/bin/$n" "$HOME/.kimi-code/bin/$n" ${np:+"$np/bin/$n"} "/opt/homebrew/bin/$n" "/usr/local/bin/$n"; fi; ' +
  'for p in "$@"; do ' +
  'if [ -n "$p" ] && [ -f "$p" ] && [ -x "$p" ]; then r=$( (readlink -f "$p" || realpath "$p") 2>/dev/null ); [ -n "$r" ] || r="$p"; ' +
  `${MTIME("$r")}; printf 'copy:%s\\t%s\\t%s\\t%s\\n' "$n" "$r" "$p" "$t"; fi; done; done; echo ${COPIES_SEEN}`;

/** 不用通配符：Mac 默认的 zsh 碰上一个都对不上的通配符会报错，后面的话就不回了 */
export const RUNNER_LIST =
  `d="$HOME/.orbita-shared/runner"; ls -1 "$d" 2>/dev/null | while IFS= read -r f; do case "$f" in orbita-runner-v*) if [ -f "$d/$f" ] && [ -x "$d/$f" ]; then ${MTIME("$d/$f")}; printf 'runner:%s\\t%s\\n' "$f" "$t"; fi ;; esac; done; true`;

const COMMAND_AGENT: Readonly<Record<string, LinkedAgentId>> = { claude: "claude-code", codex: "codex", kimi: "kimi", agy: "antigravity" };

/**
 * copy 行：「copy:命令名\t真实路径\t找到它的路径」，按找的先后。同一个真实路径只留第一次（两个名字指着同一个文件是一份），
 * 不是绝对路径的不收。configuredClaude = 配置里手写的 claude 路径：起回合用的是它，找到了就排第一
 */
export function agentCopiesOf(lines: readonly string[], configuredClaude: string | null = null): Partial<Record<LinkedAgentId, string[]>> {
  const copies: Partial<Record<LinkedAgentId, { real: string; path: string }[]>> = {};
  for (const line of lines) {
    if (!line.startsWith("copy:")) continue;
    const [name, real, path] = line.slice(5).replace(/\r$/, "").split("\t");
    const id = name === undefined ? undefined : COMMAND_AGENT[name];
    if (id === undefined || path === undefined || !path.startsWith("/")) continue;
    const key = real !== undefined && real.startsWith("/") ? real : path;
    const list = (copies[id] ??= []);
    if (!list.some((entry) => entry.real === key)) list.push({ real: key, path });
  }
  const result: Partial<Record<LinkedAgentId, string[]>> = {};
  for (const id of LINKED_AGENT_IDS) {
    const list = copies[id] ?? [];
    if (id === "claude-code" && configuredClaude !== null) {
      const at = list.findIndex((entry) => entry.path === configuredClaude || entry.real === configuredClaude);
      if (at > 0) list.unshift(...list.splice(at, 1));
    }
    result[id] = list.map((entry) => entry.path);
  }
  return result;
}

/**
 * own = 这个应用自己那几份执行器的文件名（同名即同内容）；还不知道（开发时还没做过）就退到「有当前版本的一份」。
 * 旧的说法「tool:命令名[:路径]」也认（只有名字 = 在，不知道路径）
 */
export function agentsFoundOf(lines: readonly string[], own: readonly string[] | null, configuredClaude: string | null = null): CloudAgentsFound {
  const found = new Map<string, string | null>();
  for (const line of lines) {
    if (!line.startsWith("tool:")) continue;
    const rest = line.slice(5).trim();
    const colon = rest.indexOf(":");
    const name = colon < 0 ? rest : rest.slice(0, colon);
    const path = colon < 0 ? "" : rest.slice(colon + 1);
    if (!found.has(name)) found.set(name, path.startsWith("/") ? path : null);
  }
  const copies = agentCopiesOf(lines, configuredClaude);
  const sawCopies = lines.some((line) => line.trim() === COPIES_SEEN);
  for (const tool of CLOUD_AGENT_TOOLS) {
    const first = copies[tool]?.[0];
    if (first !== undefined && !found.has(AGENT_COMMANDS[tool])) found.set(AGENT_COMMANDS[tool], first);
  }
  const tools = CLOUD_AGENT_TOOLS.filter((tool) => found.has(AGENT_COMMANDS[tool]));
  const paths: Partial<Record<CloudAgentTool, string>> = {};
  for (const tool of tools) {
    const path = found.get(AGENT_COMMANDS[tool]);
    if (typeof path === "string") paths[tool] = path;
  }
  const runners = lines
    .filter((line) => line.startsWith("runner:"))
    .map((line) => {
      const [name = "", at = ""] = line.slice(7).replace(/\r$/, "").split("\t");
      return { name: name.trim(), at: secondsToMs(at) };
    });
  const mine = (name: string): boolean =>
    own !== null && own.length > 0 ? own.includes(name) : parseRunnerFileName(name)?.version === RUNNER_VERSION;
  const runner = runners.some((entry) => mine(entry.name));
  const runnerOther = !runner && runners.some((entry) => parseRunnerFileName(entry.name) !== null);
  const installedAt = installedAtOf(lines);
  const runnerAt = earliest(runners.filter((entry) => parseRunnerFileName(entry.name) !== null).map((entry) => entry.at));
  if (runnerAt !== null && (runner || runnerOther)) installedAt.orbita = runnerAt;
  return {
    tools,
    runner,
    ...(Object.keys(paths).length === 0 ? {} : { paths }),
    ...(sawCopies ? { copies } : {}),
    ...(runnerOther ? { runnerOther } : {}),
    ...(Object.keys(installedAt).length === 0 ? {} : { installedAt }),
  };
}

function secondsToMs(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d{1,12}$/.test(trimmed)) return null;
  return Number(trimmed) * 1000;
}

function earliest(times: readonly (number | null)[]): number | null {
  const known = times.filter((at): at is number => at !== null);
  return known.length === 0 ? null : Math.min(...known);
}

/** 每个命令行智能体：找到的几份里最早的修改时刻（旧的探测不带时刻，就不知道） */
export function installedAtOf(lines: readonly string[]): Partial<Record<InstalledAgentId, number>> {
  const times = new Map<LinkedAgentId, (number | null)[]>();
  for (const line of lines) {
    if (!line.startsWith("copy:")) continue;
    const [name, , path, at] = line.slice(5).replace(/\r$/, "").split("\t");
    const id = name === undefined ? undefined : COMMAND_AGENT[name];
    if (id === undefined || path === undefined || !path.startsWith("/")) continue;
    const list = times.get(id) ?? [];
    list.push(secondsToMs(at ?? ""));
    times.set(id, list);
  }
  const result: Partial<Record<InstalledAgentId, number>> = {};
  for (const [id, list] of times) {
    const at = earliest(list);
    if (at !== null) result[id] = at;
  }
  return result;
}
