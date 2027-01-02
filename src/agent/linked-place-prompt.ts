/**
 * 互联电脑上那一轮的系统提示开头：它在哪台电脑、以哪个账号、在哪个文件夹里干活，那边有哪些命令行智能体。
 * 不说清楚，智能体会自己再装一份已经装好的 Claude Code、问人用哪个目录、要人开权限
 */
import { LINKED_AGENT_IDS, LINKED_AGENT_TOOLS, type LinkedAgentFact, type LinkedAgentId, type LinkedPlace, type LinkedPlaceOs } from "../shared/remote-agent.ts";
import { LINKED_SUB_TOOL, linkedSubToolOn, type LinkedSubEarlier, type RunnerSub } from "../shared/linked-sub.ts";
import { oneLineName, oneLinePath, oneRow } from "../shared/name-chars.ts";

const OS_NAME: Readonly<Record<LinkedPlaceOs, string>> = { linux: "Linux", macos: "macOS", windows: "Windows", harmony: "HarmonyOS", unknown: "system unknown" };

const AGENT_NAME: Readonly<Record<LinkedAgentId, string>> = { "claude-code": "Claude Code", codex: "Codex", kimi: "Kimi", antigravity: "Antigravity" };

function agentLine(fact: LinkedAgentFact | undefined, id: LinkedAgentId): string {
  const name = AGENT_NAME[id];
  if (fact === undefined || fact.present === null) return `- ${name}: unknown`;
  if (!fact.present) return `- ${name}: not installed`;
  const where = fact.path === undefined ? "installed, path unknown" : oneLinePath(fact.path);
  if (id !== "claude-code") return `- ${name}: ${where}`;
  const login = fact.loggedIn === true ? "logged in" : fact.loggedIn === false ? "not logged in" : "login unknown";
  return `- ${name}: ${where}, ${login}`;
}

const EARLIER_STATE: Readonly<Record<LinkedSubEarlier["state"], string>> = {
  running: "still running; its answer does not come back on its own",
  done: "finished after your last turn",
  failed: "failed after your last turn",
  stopped: "was stopped",
};

/** 名单里每条子会话只占一行：最后的回答收成一行再截断（读进来时已截到 4000 字） */
const EARLIER_TEXT_MAX = 4000;

function earlierLine(entry: LinkedSubEarlier): string {
  const who = `${AGENT_NAME[entry.agent]}${entry.model === undefined ? "" : `, ${oneLineName(entry.model)}`}`;
  const title = entry.title === "" ? "" : ` "${oneLineName(entry.title)}"`;
  const text = entry.text === undefined ? "" : ` Its last answer: ${oneRow(entry.text, EARLIER_TEXT_MAX)}`;
  return `- ${entry.sessionId} (${who})${title}: ${EARLIER_STATE[entry.state]}.${text}`;
}

export function linkedPlaceBlock(input: { place: LinkedPlace | null; cwd: string; attached: readonly string[]; sub?: RunnerSub | null }): string {
  const place = input.place;
  const computer = place === null ? "a linked computer (互联电脑)" : `the linked computer (互联电脑) "${oneLineName(place.computer)}"`;
  const system = place === null ? "" : ` (${OS_NAME[place.os]})`;
  const account = place?.account === null || place?.account === undefined ? "its team account" : `the team account "${oneLineName(place.account)}"`;
  const home = place?.home === null || place?.home === undefined ? "" : `, home ${oneLinePath(place.home)}`;
  const attached = input.attached.length === 0 ? "" : `, plus its attached folders ${input.attached.map(oneLinePath).join(", ")}`;
  const sub = linkedSubToolOn(input.sub) ? input.sub : null;
  const head = [
    "<linked-computer>",
    `You run on ${computer}${system}, as ${account}${home}, through Orbita.`,
    `Working folder: ${oneLinePath(input.cwd)}, this shared workspace's folder${attached}. Work there unless the user says otherwise; never ask the user which directory to use.`,
    "Commands and file edits run without asking; never ask the user to grant permissions.",
    "Command-line agents for this account:",
    ...LINKED_AGENT_IDS.map((id) => agentLine(place?.agents.find((fact) => fact.id === id), id)),
  ];
  const missing =
    "If something the user asks for is missing, say so and tell them it is installed from Orbita: Settings › Interconnect (设置 › 互联), this computer's card. " +
    "Install it yourself only if the user explicitly asks you to.";
  if (sub === null) {
    return [
      ...head,
      `Do not install another copy of anything listed above; when asked to use one, run it at the listed path. ${missing}`,
      `From here you cannot start sub-sessions or hand-offs; your tools are ${LINKED_AGENT_TOOLS.join(", ")}.`,
      "</linked-computer>",
    ].join("\n");
  }
  const names = sub.agents.filter((agent) => agent.state !== "not-installed").map((agent) => AGENT_NAME[agent.id]).join(", ");
  return [
    ...head,
    `Do not install another copy of anything listed above. ${missing}`,
    `When the user wants work done by ${names}, or by a model only it offers, give it to ${LINKED_SUB_TOOL} as a sub-session; never run its command yourself. ` +
      "If it is not installed or not signed in, say so and point to Settings › Interconnect (设置 › 互联), this computer's card; never install it or sign in yourself.",
    ...(sub.earlier.length === 0 ? [] : ["Sub-sessions you started earlier:", ...sub.earlier.map(earlierLine)]),
    ...(sub.earlierUnreadable === true
      ? ["The record of the sub-sessions this session started earlier can't be read on this computer, so they are not listed here; some may still be running. Don't assume there are none."]
      : []),
    `From here you cannot start hand-offs; your tools are ${[...LINKED_AGENT_TOOLS, LINKED_SUB_TOOL].join(", ")}.`,
    "</linked-computer>",
  ].join("\n");
}
