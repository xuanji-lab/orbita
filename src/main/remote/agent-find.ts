/**
 * 探测那一趟 ssh 里顺带看团队账号下有哪些智能体：命令在不在（只看文件可执行，绝不运行它），
 * 执行器放没放过（只列文件名）。都是纯 shell，没有 python3、助手再老也照样回话。
 */
import { CLOUD_AGENT_TOOLS, type CloudAgentTool, type CloudAgentsFound } from "../../shared/remote-setup.ts";
import { parseRunnerFileName, RUNNER_VERSION } from "../../shared/remote-agent.ts";

export const AGENT_COMMANDS: Readonly<Record<CloudAgentTool, string>> = { codex: "codex", kimi: "kimi", antigravity: "agy" };

/**
 * 找的地方：PATH、~/.local/bin（Codex 与 agy 的安装脚本装到这里）、~/.kimi-code/bin（Kimi 的），
 * npm 的全局前缀（环境变量或 ~/.npmrc 里的 prefix，不运行 npm），再是 Homebrew 的两个目录
 */
const NPM_PREFIX =
  'np="${NPM_CONFIG_PREFIX:-${npm_config_prefix:-}}"; ' +
  '[ -n "$np" ] || np=$(sed -n \'s/^[[:space:]]*prefix[[:space:]]*=[[:space:]]*//p\' "$HOME/.npmrc" 2>/dev/null | head -n 1 | tr -d \'"\\r\'); ' +
  'case "$np" in "~/"*) np="$HOME/${np#"~/"}" ;; \'${HOME}/\'*) np="$HOME/${np#\'${HOME}/\'}" ;; \'$HOME/\'*) np="$HOME/${np#\'$HOME/\'}" ;; esac';

export const AGENT_FIND =
  `${NPM_PREFIX}; ` +
  `for n in ${CLOUD_AGENT_TOOLS.map((tool) => AGENT_COMMANDS[tool]).join(" ")}; do c=$(command -v "$n" 2>/dev/null); ` +
  'for p in "$c" "$HOME/.local/bin/$n" "$HOME/.kimi-code/bin/$n" ${np:+"$np/bin/$n"} "/opt/homebrew/bin/$n" "/usr/local/bin/$n"; do ' +
  'if [ -n "$p" ] && [ -f "$p" ] && [ -x "$p" ]; then echo "tool:$n:$p"; break; fi; done; done; true';

/** 不用通配符：Mac 默认的 zsh 碰上一个都对不上的通配符会报错，后面的话就不回了 */
export const RUNNER_LIST =
  'd="$HOME/.orbita-shared/runner"; ls -1 "$d" 2>/dev/null | while IFS= read -r f; do case "$f" in orbita-runner-v*) if [ -f "$d/$f" ] && [ -x "$d/$f" ]; then echo "runner:$f"; fi ;; esac; done; true';

/**
 * own = 这个应用自己那几份执行器的文件名（同名即同内容）；还不知道（开发时还没做过）就退到「有当前版本的一份」
 */
export function agentsFoundOf(lines: readonly string[], own: readonly string[] | null): CloudAgentsFound {
  const found = new Map<string, string | null>();
  for (const line of lines) {
    if (!line.startsWith("tool:")) continue;
    const rest = line.slice(5).trim();
    const colon = rest.indexOf(":");
    const name = colon < 0 ? rest : rest.slice(0, colon);
    const path = colon < 0 ? "" : rest.slice(colon + 1);
    if (!found.has(name)) found.set(name, path.startsWith("/") ? path : null);
  }
  const tools = CLOUD_AGENT_TOOLS.filter((tool) => found.has(AGENT_COMMANDS[tool]));
  const paths: Partial<Record<CloudAgentTool, string>> = {};
  for (const tool of tools) {
    const path = found.get(AGENT_COMMANDS[tool]);
    if (typeof path === "string") paths[tool] = path;
  }
  const runners = lines.filter((line) => line.startsWith("runner:")).map((line) => line.slice(7).trim());
  const runner =
    own !== null && own.length > 0
      ? runners.some((name) => own.includes(name))
      : runners.some((name) => parseRunnerFileName(name)?.version === RUNNER_VERSION);
  return { tools, runner, ...(Object.keys(paths).length === 0 ? {} : { paths }) };
}
