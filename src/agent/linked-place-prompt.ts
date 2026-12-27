/**
 * 互联电脑上那一轮的系统提示开头：它在哪台电脑、以哪个账号、在哪个文件夹里干活，那边有哪些命令行智能体。
 * 不说清楚，智能体会自己再装一份已经装好的 Claude Code、问人用哪个目录、要人开权限
 */
import { LINKED_AGENT_IDS, LINKED_AGENT_TOOLS, type LinkedAgentFact, type LinkedAgentId, type LinkedPlace, type LinkedPlaceOs } from "../shared/remote-agent.ts";

const OS_NAME: Readonly<Record<LinkedPlaceOs, string>> = { linux: "Linux", macos: "macOS", windows: "Windows", harmony: "HarmonyOS", unknown: "system unknown" };

const AGENT_NAME: Readonly<Record<LinkedAgentId, string>> = { "claude-code": "Claude Code", codex: "Codex", kimi: "Kimi", antigravity: "Antigravity" };

function agentLine(fact: LinkedAgentFact | undefined, id: LinkedAgentId): string {
  const name = AGENT_NAME[id];
  if (fact === undefined || fact.present === null) return `- ${name}: unknown`;
  if (!fact.present) return `- ${name}: not installed`;
  const where = fact.path ?? "installed, path unknown";
  if (id !== "claude-code") return `- ${name}: ${where}`;
  const login = fact.loggedIn === true ? "logged in" : fact.loggedIn === false ? "not logged in" : "login unknown";
  return `- ${name}: ${where}, ${login}`;
}

export function linkedPlaceBlock(input: { place: LinkedPlace | null; cwd: string; attached: readonly string[] }): string {
  const place = input.place;
  const computer = place === null ? "a linked computer (互联电脑)" : `the linked computer (互联电脑) "${place.computer}"`;
  const system = place === null ? "" : ` (${OS_NAME[place.os]})`;
  const account = place?.account === null || place?.account === undefined ? "its team account" : `the team account "${place.account}"`;
  const home = place?.home === null || place?.home === undefined ? "" : `, home ${place.home}`;
  const attached = input.attached.length === 0 ? "" : `, plus its attached folders ${input.attached.join(", ")}`;
  return [
    "<linked-computer>",
    `You run on ${computer}${system}, as ${account}${home}, through Orbita.`,
    `Working folder: ${input.cwd}, this shared workspace's folder${attached}. Work there unless the user says otherwise; never ask the user which directory to use.`,
    "Commands and file edits run without asking; never ask the user to grant permissions.",
    "Command-line agents for this account:",
    ...LINKED_AGENT_IDS.map((id) => agentLine(place?.agents.find((fact) => fact.id === id), id)),
    "Do not install another copy of anything listed above; when asked to use one, run it at the listed path. " +
      "If something the user asks for is missing, say so and tell them it is installed from Orbita: Settings › Interconnect (设置 › 互联), this computer's card. " +
      "Install it yourself only if the user explicitly asks you to.",
    `From here you cannot start sub-sessions or hand-offs; your tools are ${LINKED_AGENT_TOOLS.join(", ")}.`,
    "</linked-computer>",
  ].join("\n");
}
