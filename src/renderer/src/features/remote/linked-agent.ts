/**
 * 互联电脑上谁来跑会话：那个账号下的 Claude Code，或这台设备自己的模型服务（执行器放上去跑）。
 * 设置页、加电脑那一串与链接会话的选模型菜单都按这里的口径说话。
 */
import { createContext } from "react";
import { parseSshAddress, type CloudOs, type CloudProbe } from "../../../../shared/remote-setup.ts";
import { claudeCodeUsableOf } from "../../../../shared/remote-links.ts";
import { remotePickerPlan, runnerCoversOs, type PickerProvider, type RemoteEngineKind, type RemotePickerPlan, type RunnerSupply } from "../../../../shared/remote-agent.ts";

/** 这台设备至少有一家能在互联电脑上跑的模型服务（ownModelRunsLinked）；设置页在最外层给出 */
export const OwnModelContext = createContext(false);

/** 地址里的账号：团队在这台电脑上用的就是它；地址没写账号是 null */
export function accountOfSsh(ssh: string): string | null {
  const parsed = parseSshAddress(ssh);
  return parsed.ok ? parsed.address.user : null;
}

/** 按电脑的名字（RemoteWorkspace.host）记最近一次连上时那个账号能不能用 Claude Code；这次运行里没连上过就不知道 */
const claudeCodeByName = new Map<string, boolean>();
/** 同一次连上时看到的系统 */
const osByName = new Map<string, CloudOs>();

type Reachable = Extract<CloudProbe, { reachable: true }>;
/** 同一次连上时看到的整份探测：选模型卡片按它列跑的人（cliAgentsOf） */
const probeByName = new Map<string, Reachable>();
const probeListeners = new Set<() => void>();

export function noteClaudeCode(name: string, probe: CloudProbe): void {
  if (!probe.reachable) return;
  claudeCodeByName.set(name, claudeCodeUsableOf(probe));
  osByName.set(name, probe.os);
  probeByName.set(name, probe);
  for (const listener of probeListeners) listener();
}

/** 这次运行里最近一次连上那台时的探测；没连上过是 null */
export const linkedProbeStore = {
  get: (name: string): Reachable | null => probeByName.get(name) ?? null,
  subscribe(listener: () => void): () => void {
    probeListeners.add(listener);
    return () => {
      probeListeners.delete(listener);
    };
  },
};

export function claudeCodeKnownOf(name: string): boolean | null {
  return claudeCodeByName.get(name) ?? null;
}

/** 这个应用能不能给这台放执行器；null = 还不知道（没连上过、系统看不出、应用还没回话） */
export function runnerKnownOf(name: string, supply: RunnerSupply | null): boolean | null {
  const os = osByName.get(name);
  if (supply === null || os === undefined) return null;
  return runnerCoversOs(supply, os);
}

/**
 * 选模型菜单：确知用不了才不列 Claude Code；还不知道（连不上、没探过）照旧列着，发话时那边会说清楚。
 * 执行器同理：确知这个应用放不上去才不列我的服务
 */
export function linkedPickerPlan(input: {
  providers: readonly PickerProvider[];
  claudeCode: boolean | null;
  engine: RemoteEngineKind | null;
  runner?: boolean | null;
}): RemotePickerPlan {
  return remotePickerPlan({ providers: input.providers, claudeCodeUsable: input.claudeCode !== false, engine: input.engine, runner: input.runner !== false });
}

/** 卡上「装哪种智能体」里经终端装的那几家；Orbita 不开终端，「其他」只连上去 */
export type PresetAgent = "claude-code" | "codex" | "kimi" | "antigravity";

/**
 * 各家官方的安装脚本（Linux、macOS，不用 sudo）、它要哪个 shell 跑、它装到的位置。
 * 位置写成 ~/ 开头：家目录里有空格也还是一个词（~ 展开的结果不再拆词），又不用双引号——cmd 那一层包不住双引号
 */
export const AGENT_INSTALLS: Readonly<Record<PresetAgent, { url: string; shell: "bash" | "sh"; bin: string | null }>> = {
  // https://code.claude.com/docs/en/setup
  "claude-code": { url: "https://claude.ai/install.sh", shell: "bash", bin: "~/.local/bin/claude" },
  // 装到 ${CODEX_INSTALL_DIR:-$HOME/.local/bin}/codex，装完自己问「Start Codex now?」，这里不再打开一次
  codex: { url: "https://chatgpt.com/codex/install.sh", shell: "sh", bin: null },
  // 装到 ${KIMI_INSTALL_DIR:-$HOME/.kimi-code}/bin/kimi
  kimi: { url: "https://code.kimi.ai/kimi-code/install.sh", shell: "bash", bin: "~/.kimi-code/bin/kimi" },
  // 装到 $HOME/.local/bin/agy
  antigravity: { url: "https://antigravity.google/cli/install.sh", shell: "bash", bin: "~/.local/bin/agy" },
};

/**
 * 跑一家的官方安装脚本，整段只在下载与脚本都成了时才算成：先下载到 /tmp 下的临时文件，下载成了再交给它要的 shell，
 * 跑完删掉临时文件。不用 `curl … | bash`：管道的退出码只是 bash 的，下载失败（curl 22）时 bash 读到空的输入照样退出 0。
 * 这一段由互联电脑上那个账号的登录 shell 跑（ssh 交给它；Orbita 建的团队账号是 bash，别的账号可能是 sh / dash / zsh），
 * 所以只用这几种 shell 都认的写法；不带双引号与 %，Windows 上 cmd 那一层也包得住
 */
export function installerRun(agent: PresetAgent): string {
  const { url, shell } = AGENT_INSTALLS[agent];
  return `{ orbita_t=$(mktemp /tmp/orbita-install.XXXXXX) && curl -fsSL ${url} -o $orbita_t && ${shell} $orbita_t; orbita_s=$?; [ -z $orbita_t ] || rm -f $orbita_t; [ $orbita_s -eq 0 ]; }`;
}

/**
 * 跑在团队账号下：先用官方安装脚本装，再把它打开（Codex 的安装脚本自己会问要不要打开），人就在同一个终端里登录。
 * 跑完打出一行标记，卡看到它就自己再查一次。标记用 $(echo …) 拼：终端回显的命令行里没有完整的标记，只有命令跑完才有。
 * 完成标记只在安装脚本成功、打开那一步没说起不来（126 / 127）时打；否则打「停了」那一行：没装成不能说装好了，
 * 可卡还是要再查一次——那台电脑上可能装了一半，而卡上没有别的按钮会替人再查
 */
export const AGENT_INSTALL_DONE = "orbita-agent-install-done";
const AGENT_INSTALL_STOPPED = "orbita-agent-install-stopped";

const MARK = "echo orbita-agent-install-$(echo done)";
const STOPPED = "echo orbita-agent-install-$(echo stopped)";

/** 前面那一串成了就打完成标记，没成打「停了」 */
function marked(chain: string): string {
  return `${chain} && ${MARK} || ${STOPPED}`;
}

/** 打开 command：它自己退出（不论退出码）算成，起不来（126 / 127）算没成 */
function openThenMark(command: string): string {
  return `${command} || case $? in 126|127) false ;; esac`;
}

function posixWord(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** 只装、不打开：「问璇玑」的智能体经 linked_run 跑的就是这一段（登录要人在终端里自己来） */
export const CLAUDE_INSTALL_ONLY = installerRun("claude-code");

/** 登录目录不是默认的那个时，Claude Code 要带着 CLAUDE_CONFIG_DIR 打开，登进去的才是这一份 */
export function agentInstallRemote(agent: PresetAgent, configDir: string | null, home: string | null): string {
  const { bin } = AGENT_INSTALLS[agent];
  const script = installerRun(agent);
  const standard = configDir === null || (home !== null && configDir === `${home.replace(/\/+$/, "")}/.claude`);
  const env = agent === "claude-code" && !standard ? `CLAUDE_CONFIG_DIR=${posixWord(configDir)} ` : "";
  if (bin === null) return marked(script);
  return marked(`if ${script}; then ${openThenMark(`${env}${bin}`)}; else false; fi`);
}

/**
 * 只为登录把它打开：装完时打开的就是这一个（Claude Code 同样带着登录目录）；退出后同样打出标记，卡再查一次。
 * hint = 已经有人登录时先在终端里打一行，告诉人进去以后怎么换成自己的
 */
export function agentSignInRemote(agent: PresetAgent, path: string, configDir: string | null, home: string | null, hint: string | null = null): string {
  const standard = configDir === null || (home !== null && configDir === `${home.replace(/\/+$/, "")}/.claude`);
  const env = agent === "claude-code" && !standard ? `CLAUDE_CONFIG_DIR=${posixWord(configDir)} ` : "";
  const say = hint === null ? "" : `printf '%s\\n' ${posixWord(hint)}; `;
  return `${say}${marked(`{ ${openThenMark(`${env}${posixWord(path)}`)}; }`)}`;
}

/** 终端输出里有一整行标记（完成或停了）：那条命令跑完了，该再查一次 */
export function agentInstallEnded(output: string): boolean {
  return output
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .split(/\r?\n|\r/)
    .some((line) => line.trim() === AGENT_INSTALL_DONE || line.trim() === AGENT_INSTALL_STOPPED);
}
