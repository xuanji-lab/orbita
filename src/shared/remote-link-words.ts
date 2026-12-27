/**
 * 五个环节在卡上说的话（shared/remote-links.ts 的 LinkId / LinkReason → 句子）。
 * 设置页的卡片、「问璇玑」带过去的那张卡、智能体的 linked_computers 读同一张表：卡上怎么说，智能体看到的就是哪一句。
 */
import type { ComputerLinks, LinkId, LinkReason, LinkState } from "./remote-links.ts";

export type BrokenReason = Exclude<LinkReason, "login-unknown">;

export interface LinkWords {
  linkName: Record<LinkId, string>;
  linkState: Record<LinkState, string>;
  linkBroken: Record<BrokenReason, string>;
  todoNamed: string;
  noClaude: (computer: string, account: string | null) => string;
  login: (computer: string) => string;
}

export const LINK_WORDS_EN: LinkWords = {
  linkName: { reachable: "Reachable", host: "It is this computer", admitted: "It knows you", named: "You have a name", agent: "The agent there works" },
  linkState: { ok: "holds", broken: "broken now", todo: "not done yet" },
  linkBroken: {
    timeout: "Can't connect",
    refused: "Can't connect",
    "not-found": "Can't find it",
    unknown: "Can't connect",
    "host-key": "Its host key isn't confirmed yet",
    "host-key-changed": "Its host key changed",
    "no-key": "It doesn't know this computer's key",
    "no-python3": "No python3 there",
    "no-claude": "Claude Code isn't installed there",
    "login-expired": "Claude Code's login there has expired",
  },
  todoNamed: "Pick a name: it's what teammates see for you there.",
  noClaude: (computer: string, account: string | null) =>
    `${account === null ? "This account" : `The team account ${account}`} on ${computer} has no Claude Code; one installed under your own login there doesn't count, the team account needs its own. Pick Claude Code on the card and press "Install"; once it's installed and signed in, this continues by itself. Or set up a provider that works on linked computers in Settings › Providers, and sessions run on your own model.`,
  login: (computer: string) =>
    `Claude Code on ${computer} isn't signed in, or its login expired. Signing in needs a click in a browser that only you can do: open it in the terminal, type /login and follow along; this continues by itself.`,
};

/** 中文里夹的名字：贴着拉丁字母或数字的一侧空一格，贴着汉字的不空（同 messages-zh 的写法） */
function latinGap(text: string, side: "before" | "after"): string {
  const value = `${text}`;
  const edge = side === "after" ? value.slice(-1) : value.slice(0, 1);
  return /[A-Za-z0-9]/.test(edge) ? " " : "";
}

const lead = (name: string): string => `${name}${latinGap(name, "after")}`;

export const LINK_WORDS_ZH: LinkWords = {
  linkName: { reachable: "连得上", host: "是这台", admitted: "它认识你", named: "你有名字", agent: "那边的智能体能用" },
  linkState: { ok: "成立", broken: "现在不成立", todo: "还没做到" },
  linkBroken: {
    timeout: "连不上",
    refused: "连不上",
    "not-found": "找不到它",
    unknown: "连不上",
    "host-key": "还没认过它的主机密钥",
    "host-key-changed": "主机密钥变了",
    "no-key": "它不认识这台电脑的钥匙",
    "no-python3": "那边没有 python3",
    "no-claude": "那边没装 Claude Code",
    "login-expired": "那边的 Claude Code 登录过期了",
  },
  todoNamed: "起个名字：队友在这台上看到的就是它。",
  noClaude: (computer: string, account: string | null) =>
    `${lead(computer)}上的${account === null ? "这个账号" : `团队账号 ${account} `}里没有 Claude Code，你自己的登录下装的不算，团队账号要单独装一份。在卡上选 Claude Code、按「装」，装好、登录，这里会自己接着走；也可以在 设置 › 模型服务 里配一家能在互联电脑上用的服务，会话就用你自己的模型跑。`,
  login: (computer: string) =>
    `${lead(computer)}上的 Claude Code 还没登录，或者登录过期了。登录要在浏览器里点一下，只有你能做：在终端里打开它，输入 /login，照着走，这里会自己接着走。`,
};

/** 卡上为一个不成立的环节说的那一句：缺 Claude Code、登录过期各有整句，别的用短句；看不出登录了没有不算不成立 */
export function brokenLinkSentence(reason: LinkReason, computer: string, account: string | null, words: LinkWords): string | null {
  if (reason === "login-unknown") return null;
  if (reason === "no-claude") return words.noClaude(computer, account);
  if (reason === "login-expired") return words.login(computer);
  return words.linkBroken[reason];
}

/**
 * 第一个没成立的环节与它那一句：不成立的照卡上的句子；还没做到的「你有名字」用卡上的提示，别的还没做到只说「还没做到」。
 * 五个都成立是 null
 */
export function firstLinkSentence(links: ComputerLinks, computer: string, account: string | null, words: LinkWords): { link: LinkId; sentence: string } | null {
  if (links.firstNotOk === null) return null;
  const link = links.links[links.firstNotOk];
  if (link === undefined) return null;
  if (link.state === "broken" && link.reason !== null) {
    const sentence = brokenLinkSentence(link.reason, computer, account, words);
    if (sentence !== null) return { link: link.id, sentence };
  }
  return { link: link.id, sentence: link.id === "named" ? words.todoNamed : words.linkState.todo };
}
