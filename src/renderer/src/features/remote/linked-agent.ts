/**
 * 互联电脑上谁来跑会话：那个账号下的 Claude Code，或这台设备自己的模型服务（执行器放上去跑）。
 * 设置页、加电脑那一串与链接会话的选模型菜单都按这里的口径说话。
 */
import { createContext, type ReactNode } from "react";
import { parseSshAddress, type CloudOs, type CloudProbe } from "../../../../shared/remote-setup.ts";
import { claudeCodeUsableOf } from "../../../../shared/remote-links.ts";
import { remotePickerPlan, runnerCoversOs, type PickerProvider, type RemoteEngineKind, type RemotePickerPlan, type RunnerSupply } from "../../../../shared/remote-agent.ts";
import type { MenuItem } from "../../shell/Menu";
import { menuSections } from "../../shell/menu-items.ts";
import type { Messages } from "../../messages-en.ts";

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

export function noteClaudeCode(name: string, probe: CloudProbe): void {
  if (!probe.reachable) return;
  claudeCodeByName.set(name, claudeCodeUsableOf(probe));
  osByName.set(name, probe.os);
}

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

/** 会话定了引擎之后 plan 只留那一边，另一边连组头一起不出 */
export function linkedEngineMenu(input: {
  plan: RemotePickerPlan;
  host: string;
  words: Pick<Messages["remoteAgent"], "claudeCode" | "sectionThere" | "sectionMine">;
  claudeCodeChecked: boolean;
  onClaudeCode: () => void;
  claudeCodeAvatar: ReactNode;
  mine: readonly MenuItem[];
}): { there: MenuItem[]; mine: MenuItem[] } {
  const section = (id: string, title: string, items: readonly MenuItem[]) =>
    menuSections([{ id, title, items }]).map((item) => (item.header === true ? { ...item, headerNote: true } : item));
  return {
    there: section(
      "section:there",
      input.words.sectionThere(input.host),
      input.plan.claudeCode
        ? [{ id: "claude-code", label: input.words.claudeCode, avatar: input.claudeCodeAvatar, checked: input.claudeCodeChecked, onSelect: input.onClaudeCode }]
        : [],
    ),
    mine: section("section:mine", input.words.sectionMine, input.plan.providerIds.length === 0 ? [] : input.mine),
  };
}

/**
 * 引擎那一格是不是菜单：能选的多于一项，或有一句要说明为什么少了东西（withheld）。
 * 否则只是个标记，和电脑那一格一样画
 */
export function engineIsMenu(plan: RemotePickerPlan, models: number): boolean {
  return (plan.claudeCode ? 1 : 0) + (plan.providerIds.length === 0 ? 0 : models) > 1 || plan.withheld !== null;
}

/** 卡上「装哪种智能体」里经终端装的那几家；Orbita 不开终端，「其他」只连上去 */
export type PresetAgent = "claude-code" | "codex" | "kimi" | "antigravity";

/** 各家官方的一行安装（Linux、macOS，不用 sudo）与它装到的位置 */
export const AGENT_INSTALLS: Readonly<Record<PresetAgent, { script: string; bin: string | null }>> = {
  // https://code.claude.com/docs/en/setup
  "claude-code": { script: "curl -fsSL https://claude.ai/install.sh | bash", bin: "$HOME/.local/bin/claude" },
  // https://chatgpt.com/codex/install.sh：装到 ${CODEX_INSTALL_DIR:-$HOME/.local/bin}/codex，装完自己问「Start Codex now?」，这里不再打开一次
  codex: { script: "curl -fsSL https://chatgpt.com/codex/install.sh | sh", bin: null },
  // https://code.kimi.ai/kimi-code/install.sh：装到 ${KIMI_INSTALL_DIR:-$HOME/.kimi-code}/bin/kimi
  kimi: { script: "curl -fsSL https://code.kimi.ai/kimi-code/install.sh | bash", bin: "$HOME/.kimi-code/bin/kimi" },
  // https://antigravity.google/cli/install.sh：装到 $HOME/.local/bin/agy
  antigravity: { script: "curl -fsSL https://antigravity.google/cli/install.sh | bash", bin: "$HOME/.local/bin/agy" },
};

/**
 * 跑在团队账号下：先用官方安装脚本装，再把它打开（Codex 的安装脚本自己会问要不要打开），人就在同一个终端里登录。最后打出一行标记，卡看到它就自己再查一次。
 * 标记用 $(echo done) 拼：终端回显的命令行里没有完整的标记，只有命令跑完才有
 */
export const AGENT_INSTALL_DONE = "orbita-agent-install-done";

function posixWord(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** 只装、不打开：「问璇玑」的智能体经 linked_run 跑的就是这一段（登录要人在终端里自己来） */
export const CLAUDE_INSTALL_ONLY = AGENT_INSTALLS["claude-code"].script;

/** 登录目录不是默认的那个时，Claude Code 要带着 CLAUDE_CONFIG_DIR 打开，登进去的才是这一份 */
export function agentInstallRemote(agent: PresetAgent, configDir: string | null, home: string | null): string {
  const { script, bin } = AGENT_INSTALLS[agent];
  const standard = configDir === null || (home !== null && configDir === `${home.replace(/\/+$/, "")}/.claude`);
  const env = agent === "claude-code" && !standard ? `CLAUDE_CONFIG_DIR=${posixWord(configDir)} ` : "";
  const open = bin === null ? "" : ` && ${env}${bin}`;
  return `${script}${open}; echo orbita-agent-install-$(echo done)`;
}

/**
 * 只为登录把它打开：装完时打开的就是这一个（Claude Code 同样带着登录目录）；退出后同样打出标记，卡再查一次。
 * hint = 已经有人登录时先在终端里打一行，告诉人进去以后怎么换成自己的
 */
export function agentSignInRemote(agent: PresetAgent, path: string, configDir: string | null, home: string | null, hint: string | null = null): string {
  const standard = configDir === null || (home !== null && configDir === `${home.replace(/\/+$/, "")}/.claude`);
  const env = agent === "claude-code" && !standard ? `CLAUDE_CONFIG_DIR=${posixWord(configDir)} ` : "";
  const say = hint === null ? "" : `printf '%s\\n' ${posixWord(hint)}; `;
  return `${say}${env}${posixWord(path)}; echo orbita-agent-install-$(echo done)`;
}

/** 终端输出里有一整行标记：那条命令跑完了 */
export function agentInstallEnded(output: string): boolean {
  return output
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .split(/\r?\n|\r/)
    .some((line) => line.trim() === AGENT_INSTALL_DONE);
}
