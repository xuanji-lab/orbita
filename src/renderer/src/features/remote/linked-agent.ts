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

/**
 * 「在终端里装 Claude Code」跑在团队账号下：先用官方安装脚本装（不用 sudo，装到 ~/.local/bin/claude），
 * 再把它打开，人就在同一个终端里登录。最后打出一行标记，卡看到它就自己再查一次。
 * 标记用 $(echo done) 拼：终端回显的命令行里没有完整的标记，只有命令跑完才有
 */
export const CLAUDE_INSTALL_DONE = "orbita-claude-install-done";

export const CLAUDE_INSTALL_URL = "https://claude.ai/install.sh";

function posixWord(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** 只装、不打开：「问璇玑」的智能体经 linked_run 跑的就是这一段（登录要人在终端里自己来） */
export const CLAUDE_INSTALL_ONLY = `curl -fsSL ${CLAUDE_INSTALL_URL} | bash`;

export function claudeInstallRemote(configDir: string | null, home: string | null): string {
  const standard = configDir === null || (home !== null && configDir === `${home.replace(/\/+$/, "")}/.claude`);
  const env = standard ? "" : `CLAUDE_CONFIG_DIR=${posixWord(configDir)} `;
  return `${CLAUDE_INSTALL_ONLY} && ${env}$HOME/.local/bin/claude; echo orbita-claude-install-$(echo done)`;
}

/** 终端输出里有一整行标记：那条命令跑完了 */
export function claudeInstallEnded(output: string): boolean {
  return output
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .split(/\r?\n|\r/)
    .some((line) => line.trim() === CLAUDE_INSTALL_DONE);
}
